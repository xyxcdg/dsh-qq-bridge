'use strict';
/*
 * dept-watch.cjs —— 部门情况实时抓取（独立观察者，零改动 bridge.js）
 *
 * 设计（老爹 2026-11-04「以后部门有情况一定要实时抓取」「闲聊就不要了，简要进行汇报就行」）：
 *   - 抓取：tail qq-bridge/activity/raw/*.jsonl（bridge 的 recordActivity 已在写），全量增量读，
 *           不碰 bridge 一行代码，可独立重启/回滚。
 *   - 分级：classify.cjs 纯函数把每条消息分 key / watch / chat / drop。
 *           key   -> 落 signals + 汇总推送给老爹（简要，一句话一条）
 *           watch -> 只落 signals（备查），不推
 *           chat  -> 丢弃，只计数（证明"抓到了但按规则静音"）
 *   - 推送：40s 聚合窗口，msgId 去重，每日上限 12 条，23:00-08:00 静默只落不推；
 *           ws 未连/发送失败 -> 落 state/pending.jsonl，连上后补发。
 *   - 存活：心跳 logs/dept-watch-heartbeat.json 每 60s（含 idle），单实例锁，
 *           ensure-dept-watch.ps1 据"心跳新鲜 + pid 是活 node"判活。
 *
 * 零硬编码路径：全部由 __dirname 推导。行为参数在 dept-watch.config.json。
 */

const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');
const { classify, shortName } = require('./classify.cjs');

const ROOT = __dirname;                       // .../qq-bridge/dept-watch
const BRIDGE = path.resolve(ROOT, '..');      // .../qq-bridge
const CONFIG_PATH = process.env.DSH_DEPT_WATCH_CONFIG || path.join(ROOT, 'dept-watch.config.json');

function loadConfig() {
  const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  return {
    onebotWs: raw.onebotWs || 'ws://127.0.0.1:3001',
    onebotToken: raw.onebotToken || '',
    pushTo: Number(raw.pushTo),
    selfQQ: String(raw.selfQQ || ''),
    groups: raw.groups || {},
    activityRawDir: raw.activityRawDir || path.join(BRIDGE, 'activity', 'raw'),
    signalsDir: raw.signalsDir || path.join(ROOT, 'signals'),
    stateDir: raw.stateDir || path.join(ROOT, 'state'),
    logsDir: raw.logsDir || path.join(ROOT, 'logs'),
    logFile: raw.logFile || path.join(ROOT, 'logs', 'dept-watch.log'),
    heartbeatFile: raw.heartbeatFile || path.join(ROOT, 'logs', 'dept-watch-heartbeat.json'),
    lockFile: raw.lockFile || path.join(ROOT, 'logs', '.dept-watch.lock'),
    pendingFile: raw.pendingFile || path.join(ROOT, 'state', 'pending-push.jsonl'),
    watchStateFile: raw.watchStateFile || path.join(ROOT, 'state', 'watch-state.json'),
    aggregateWindowMs: Number(raw.aggregateWindowMs || 40000),
    dedupWindowMs: Number(raw.dedupWindowMs || 600000),
    maxPushPerDay: Number(raw.maxPushPerDay || 12),
    quietHours: Array.isArray(raw.quietHours) ? raw.quietHours : [23, 8],
    heartbeatIntervalMs: Number(raw.heartbeatIntervalMs || 60000),
    scanIntervalMs: Number(raw.scanIntervalMs || 2000),
    pushOnStartup: raw.pushOnStartup !== false,
    pushEnabled: raw.pushEnabled !== false,
    startupNoticeMinIntervalMs: Number(raw.startupNoticeMinIntervalMs || 21600000)
  };
}

const CFG = loadConfig();

// ---------- 基础设施 ----------
for (const d of [CFG.signalsDir, CFG.stateDir, CFG.logsDir]) {
  fs.mkdirSync(d, { recursive: true });
}

function ts() { return new Date().toISOString(); }
function dayKey(d) {
  d = d || new Date();
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}
function log(level, msg) {
  const line = '[' + ts() + '] [' + level + '] ' + msg;
  try { fs.appendFileSync(CFG.logFile, line + '\n'); } catch (_) {}
  if (level === 'ERROR' || level === 'WARN') console.error(line); else console.log(line);
}

// 单实例锁（避免计划任务与手动并发双开抢会话）
function acquireLock() {
  try {
    const prev = fs.existsSync(CFG.lockFile) ? fs.readFileSync(CFG.lockFile, 'utf8') : '';
    if (prev) {
      const oldPid = parseInt(prev, 10);
      if (oldPid && oldPid !== process.pid) {
        try { process.kill(oldPid, 0); /* 还活着 */
          const st = fs.statSync(CFG.lockFile);
          if (Date.now() - st.mtimeMs < 120000) {
            log('ERROR', 'another instance alive pid=' + oldPid + ', exit');
            return false;
          }
        } catch (_) { /* 旧 pid 已死，抢占 */ }
      }
    }
    fs.writeFileSync(CFG.lockFile, String(process.pid));
    return true;
  } catch (e) { log('WARN', 'lock error: ' + e.message); return true; }
}
function releaseLock() {
  try { if (fs.existsSync(CFG.lockFile) && fs.readFileSync(CFG.lockFile, 'utf8').trim() === String(process.pid)) fs.unlinkSync(CFG.lockFile); } catch (_) {}
}

// ---------- 运行态 ----------
const PROC_START = Date.now();
const stats = {
  eventsToday: 0, keyToday: 0, watchToday: 0, chatSkippedToday: 0,
  pushesToday: 0, suppressedQuiet: 0, suppressedCapped: 0, suppressedDedup: 0,
  lastEventAt: null, lastPushAt: null, lastStartupNotice: 0, day: dayKey()
};
let connected = false;
let firstScanDone = false;
let offsets = {};           // relFile -> byte offset
let partial = {};           // relFile -> 残留半行
let pushedSet = new Map();  // msgId -> epoch(ms)
let lastStartupNotice = 0;

function resetDailyIfNeeded() {
  const d = dayKey();
  if (stats.day !== d) {
    stats.eventsToday = 0; stats.keyToday = 0; stats.watchToday = 0; stats.chatSkippedToday = 0;
    stats.pushesToday = 0; stats.suppressedQuiet = 0; stats.suppressedCapped = 0; stats.suppressedDedup = 0;
    stats.day = d;
    saveState();
  }
}

function isQuiet(d) {
  const h = (d || new Date()).getHours();
  const [a, b] = CFG.quietHours;
  if (a === b) return false;
  if (a < b) return h >= a && h < b;
  return h >= a || h < b; // 跨零点，如 23-8
}

// ---------- 状态持久化 ----------
function loadState() {
  try {
    if (fs.existsSync(CFG.watchStateFile)) {
      const s = JSON.parse(fs.readFileSync(CFG.watchStateFile, 'utf8'));
      offsets = s.offsets || {};
      const now = Date.now();
      const dd = s.pushed || {};
      for (const [k, v] of Object.entries(dd)) {
        if (typeof v === 'number' && now - v < CFG.dedupWindowMs) pushedSet.set(k, v);
      }
      if (s.stats && s.stats.day === dayKey()) Object.assign(stats, s.stats);
    }
  } catch (e) { log('WARN', 'loadState: ' + e.message); }
}
function saveState() {
  try {
    const pushed = {};
    const now = Date.now();
    for (const [k, v] of pushedSet) { if (now - v < CFG.dedupWindowMs) pushed[k] = v; }
    const out = { offsets, pushed, stats, savedAt: ts() };
    fs.writeFileSync(CFG.watchStateFile, JSON.stringify(out));
  } catch (e) { log('WARN', 'saveState: ' + e.message); }
}

// ---------- signals 落盘 ----------
function writeSignal(rec, tier, reasons) {
  try {
    const d = new Date(rec.t || Date.now());
    const f = path.join(CFG.signalsDir, dayKey(d) + '.jsonl');
    const groupName = CFG.groups[String(rec.group)] || String(rec.group);
    const line = JSON.stringify({
      t: rec.t || ts(), group: rec.group, groupName, user: rec.user,
      name: shortName(rec.name), role: rec.role, msgId: rec.msgId, tier,
      reasons: reasons || [], text: rec.text || ''
    }) + '\n';
    fs.appendFileSync(f, line);
  } catch (e) { log('WARN', 'writeSignal: ' + e.message); }
}

// ---------- ws 推送通道 ----------
let ws = null;
let wsReady = false;
let echoSeq = 0;
const pendingAcks = new Map(); // echo -> {resolve, timer}
let pushAgg = [];
let aggTimer = null;
let reconnectTimer = null;
let reconnectDelay = 1000;

function connectWs() {
  try {
    ws = new WebSocket(CFG.onebotWs, CFG.onebotToken ? { headers: { Authorization: 'Bearer ' + CFG.onebotToken } } : {});
  } catch (e) { log('ERROR', 'ws create: ' + e.message); scheduleReconnect(); return; }

  ws.on('open', () => {
    wsReady = true; connected = true; reconnectDelay = 1000;
    log('INFO', 'ws connected ' + CFG.onebotWs);
    flushPending();
  });
  ws.on('message', (buf) => {
    let m; try { m = JSON.parse(buf.toString()); } catch (_) { return; }
    if (m && m.echo && pendingAcks.has(m.echo)) {
      const { resolve, timer } = pendingAcks.get(m.echo);
      clearTimeout(timer); pendingAcks.delete(m.echo);
      const ok = m.status === 'ok' || m.retcode === 0;
      resolve(ok ? m : null);
    }
  });
  ws.on('close', () => { wsReady = false; connected = false; log('WARN', 'ws closed'); scheduleReconnect(); });
  ws.on('error', (e) => { wsReady = false; connected = false; log('WARN', 'ws error: ' + e.message); try { ws.terminate(); } catch (_) {} });
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectWs();
    reconnectDelay = Math.min(Math.round(reconnectDelay * 1.5), 3000); // 本地环回，短退避
  }, reconnectDelay);
}

function callApi(action, params, timeoutMs) {
  return new Promise((resolve) => {
    if (!wsReady || !ws) { resolve(null); return; }
    const echo = 'dw-' + (++echoSeq) + '-' + Date.now();
    const timer = setTimeout(() => { pendingAcks.delete(echo); resolve(null); }, timeoutMs || 15000);
    pendingAcks.set(echo, { resolve, timer });
    try { ws.send(JSON.stringify({ action, params, echo })); }
    catch (e) { clearTimeout(timer); pendingAcks.delete(echo); resolve(null); }
  });
}

async function sendPrivate(text) {
  if (CFG.pushEnabled === false) { log('INFO', '[push-disabled] suppress: ' + String(text).slice(0, 60).replace(/\n/g, ' ')); return true; }
  const r = await callApi('send_msg', { message_type: 'private', user_id: CFG.pushTo, message: String(text) });
  if (r && (r.status === 'ok' || r.retcode === 0)) return true;
  return false;
}

function enqueuePending(text) {
  try { fs.appendFileSync(CFG.pendingFile, JSON.stringify({ t: ts(), text }) + '\n'); log('WARN', 'push queued to pending'); }
  catch (e) { log('ERROR', 'pending write: ' + e.message); }
}
async function flushPending() {
  try {
    if (!fs.existsSync(CFG.pendingFile)) return;
    const lines = fs.readFileSync(CFG.pendingFile, 'utf8').split('\n').filter(Boolean);
    if (!lines.length) return;
    const remain = [];
    for (const ln of lines) {
      let o; try { o = JSON.parse(ln); } catch (_) { continue; }
      const ok = await sendPrivate(o.text);
      if (!ok) { remain.push(ln); }
      else { stats.lastPushAt = ts(); }
      await new Promise(r => setTimeout(r, 300));
    }
    fs.writeFileSync(CFG.pendingFile, remain.length ? remain.join('\n') + '\n' : '');
    log('INFO', 'flushPending done, remain=' + remain.length);
  } catch (e) { log('WARN', 'flushPending: ' + e.message); }
}

// ---------- 聚合推送 ----------
function scheduleAggFlush() {
  if (aggTimer) return;
  aggTimer = setTimeout(() => { aggTimer = null; doAggFlush(); }, CFG.aggregateWindowMs);
}
async function doAggFlush() {
  if (!pushAgg.length) return;
  const batch = pushAgg; pushAgg = [];

  if (CFG.pushEnabled === false) { stats.suppressedCapped += batch.length; log('INFO', '[push-disabled] suppress ' + batch.length + ' key events (signals already written)'); saveState(); return; }
  if (isQuiet()) { stats.suppressedQuiet += batch.length; log('INFO', 'quiet hours, suppress ' + batch.length); saveState(); return; }
  if (stats.pushesToday >= CFG.maxPushPerDay) { stats.suppressedCapped += batch.length; log('WARN', 'daily cap reached, suppress ' + batch.length); saveState(); return; }

  // 组装简要文案
  const byGroup = {};
  for (const it of batch) { (byGroup[it.groupName] = byGroup[it.groupName] || []).push(it); }
  const parts = [];
  for (const [gn, items] of Object.entries(byGroup)) {
    if (items.length === 1) {
      const it = items[0];
      parts.push('【' + gn + '】' + it.hm + ' ' + it.name + '：' + it.text);
    } else {
      const lines = items.slice(0, 8).map(it => '· ' + it.hm + ' ' + it.name + '：' + it.text);
      parts.push('【部门提醒·' + gn + '】' + items.length + ' 条\n' + lines.join('\n'));
    }
  }
  const text = parts.join('\n');

  const ok = await sendPrivate(text);
  if (ok) {
    stats.pushesToday += 1; stats.lastPushAt = ts();
    const now = Date.now();
    for (const it of batch) pushedSet.set(it.msgId, now);
    log('INFO', 'pushed ' + batch.length + ' key events (msgId kept for dedup)');
  } else {
    enqueuePending(text);
    log('WARN', 'push failed, queued ' + batch.length);
  }
  saveState();
}

function handleKeyPush(rec) {
  const msgId = String(rec.msgId || ('noid-' + Date.now() + '-' + Math.random()));
  if (pushedSet.has(msgId)) { stats.suppressedDedup++; return; }
  const d = new Date(rec.t || Date.now());
  const p = (n) => String(n).padStart(2, '0');
  pushAgg.push({
    msgId, groupName: CFG.groups[String(rec.group)] || String(rec.group),
    hm: p(d.getHours()) + ':' + p(d.getMinutes()),
    name: shortName(rec.name),
    text: String(rec.text || '').slice(0, 80) || '[文件/卡片]'
  });
  scheduleAggFlush();
}

// ---------- 增量读取 ----------
function listRawFiles() {
  try {
    return fs.readdirSync(CFG.activityRawDir).filter(f => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).sort();
  } catch (e) { log('WARN', 'readdir raw: ' + e.message); return []; }
}

function processLine(rec) {
  if (!rec || typeof rec !== 'object') return;
  // 只处理关注群（bridge 已按 activityGroups 归档，这里再兜一层）
  if (CFG.groups && Object.keys(CFG.groups).length && !(String(rec.group) in CFG.groups)) return;
  resetDailyIfNeeded();
  stats.eventsToday++; stats.lastEventAt = ts();

  const cls = classify(rec, CFG.selfQQ);
  if (cls.tier === 'drop') return;
  if (cls.tier === 'chat') { stats.chatSkippedToday++; return; }
  if (cls.tier === 'watch') { stats.watchToday++; writeSignal(rec, 'watch', cls.reasons); return; }
  // key
  stats.keyToday++;
  writeSignal(rec, 'key', cls.reasons);
  handleKeyPush(rec);
}

function scanOnce() {
  const files = listRawFiles();
  for (const f of files) {
    const full = path.join(CFG.activityRawDir, f);
    let size;
    try { size = fs.statSync(full).size; } catch (_) { continue; }
    let off;
    if (f in offsets) {
      off = offsets[f];
    } else {
      // 第一次见这个文件
      if (!firstScanDone) off = size;   // 进程首次启动：历史文件 seek 末尾，不回溯
      else off = 0;                     // 启动后新出现的文件（跨天）：从 0 读
    }
    if (off > size) off = 0;             // 文件被截断/轮转
    if (size > off) {
      try {
        const fd = fs.openSync(full, 'r');
        const len = size - off;
        const buf = Buffer.allocUnsafe(len);
        fs.readSync(fd, buf, 0, len, off);
        fs.closeSync(fd);
        let chunk = (partial[f] || '') + buf.toString('utf8');
        const lines = chunk.split('\n');
        partial[f] = lines.pop() || '';   // 最后不完整行留到下次
        for (const ln of lines) {
          const s = ln.trim(); if (!s) continue;
          let rec; try { rec = JSON.parse(s); } catch (_) { continue; }
          try { processLine(rec); } catch (e) { log('WARN', 'processLine: ' + e.message); }
        }
      } catch (e) { log('WARN', 'read ' + f + ': ' + e.message); continue; }
    }
    offsets[f] = size;
  }
  firstScanDone = true;
}

// ---------- 心跳 ----------
function writeHeartbeat() {
  try {
    const hb = {
      pid: process.pid, ts: ts(), procStart: new Date(PROC_START).toISOString(),
      connected, wsReady, firstScanDone,
      stats: Object.assign({}, stats),
      rawDir: CFG.activityRawDir, rawFiles: listRawFiles().length,
      uptimeSec: Math.round((Date.now() - PROC_START) / 1000)
    };
    fs.writeFileSync(CFG.heartbeatFile, JSON.stringify(hb));
  } catch (e) { log('WARN', 'heartbeat: ' + e.message); }
}

// ---------- 启动提示 ----------
async function maybeStartupNotice() {
  if (CFG.pushEnabled === false) { log('INFO', 'push disabled, skip startup notice'); return; }
  if (!CFG.pushOnStartup) return;
  // 节流必须跨进程持久化（stats 随 state 落盘），否则守护每次重启都会再发一条
  const last = stats.lastStartupNotice || 0;
  if (Date.now() - last < CFG.startupNoticeMinIntervalMs) {
    log('INFO', 'startup notice throttled (last ' + Math.round((Date.now() - last) / 60000) + 'm ago)');
    return;
  }
  stats.lastStartupNotice = Date.now();
  saveState();
  const msg = '【部门实时抓取】已上线，正在盯 ' + Object.values(CFG.groups).join('、') +
    ' 两个群，有情况简要汇报，闲聊不打扰。';
  // 等 ws 就绪
  const trySend = async () => {
    for (let i = 0; i < 20; i++) {
      if (wsReady) { const ok = await sendPrivate(msg); log('INFO', 'startup notice ' + (ok ? 'sent' : 'failed')); if (ok) return; }
      await new Promise(r => setTimeout(r, 1000));
    }
    enqueuePending(msg);
  };
  trySend();
}

// ---------- 主流程 ----------
function main() {
  if (!acquireLock()) { process.exit(0); }
  log('INFO', 'dept-watch starting pid=' + process.pid + ' raw=' + CFG.activityRawDir);
  loadState();

  connectWs();

  // 首次扫描 + 定时扫描
  setTimeout(() => { try { scanOnce(); } catch (e) { log('ERROR', 'first scan: ' + e.message); } }, 500);
  const scanTimer = setInterval(() => {
    try { scanOnce(); } catch (e) { log('ERROR', 'scan: ' + e.message); }
  }, CFG.scanIntervalMs);

  // fs.watch 兜底触发（防抖）
  let watchDebounce = null;
  try {
    fs.watch(CFG.activityRawDir, () => {
      if (watchDebounce) return;
      watchDebounce = setTimeout(() => { watchDebounce = null; try { scanOnce(); } catch (_) {} }, 200);
    });
  } catch (e) { log('WARN', 'fs.watch: ' + e.message); }

  // 心跳
  writeHeartbeat();
  const hbTimer = setInterval(writeHeartbeat, CFG.heartbeatIntervalMs);

  // 每 5 分钟存一次状态
  const saveTimer = setInterval(saveState, 300000);

  maybeStartupNotice();

  // 收尾
  const shutdown = (sig) => {
    log('INFO', 'shutdown by ' + sig);
    try { saveState(); } catch (_) {}
    clearInterval(scanTimer); clearInterval(hbTimer); clearInterval(saveTimer);
    try { if (ws) ws.close(); } catch (_) {}
    releaseLock();
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  // 防未捕获异常导致整端退出（外部资源类异常继续服务）
  process.on('uncaughtException', (e) => { log('ERROR', 'uncaught: ' + (e && e.stack || e)); });
  process.on('unhandledRejection', (e) => { log('ERROR', 'unhandled: ' + (e && e.stack || e)); });
}

main();
