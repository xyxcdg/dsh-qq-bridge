/**
 * Data layer of @local/qqbot-panel (host side) — v3.
 *
 * Everything here is read from the QQ bridge's own files and sockets; nothing
 * is invented. Split out of index.js so the same code can be exercised by
 * `node verify-data.mjs` before restarting the Harness — the panel's numbers
 * then have a test that does not depend on restarting the app.
 *
 * v3 (2026-10-24) adds the capabilities the bridge actually grew since v2, so
 * the panel stops showing a stale picture of the bot:
 *   · 五官 senses  —— 身体读数（电量/内存/CPU/显卡/网络/前台窗口）+ 上一次看见（本地视觉模型）
 *   · 本地闲聊/联网搜索 —— ollama 在线与模型清单、搜索开关、最近一次真实搜索日志
 *   · 语音/听语音 —— 引擎、概率、彩蛋规则条数、最近一条语音日志
 *   · 内在时钟 —— tick 间隔、上次 tick、学习/上网的窗口与间隔
 *   · 活动留档 —— 留档群、今天多少条、多少人在说话
 *   · 自愈 —— 连败计数、最近一次重启/通知的落盘时间
 *   · 记忆摘要 —— memory-brief.md 的体量与开头（她每轮真的会读这段）
 *
 * 三条硬纪律（沿用 v2）：
 *   1) decide-by-evidence：端口在监听 ≠ 能对话；状态一律取探针与文件证据。
 *   2) 缺东西就说缺：探针失败返回 {ok:false,...}，绝不补假数据。
 *   3) 危险动作（重启/杀进程）必须排在判据之后，且失败要有话说。
 */
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { spawn, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));

export const PROBE_TTL_MS = 20000;
const OLLAMA_TTL_MS = 60000;
const TAIL_BYTES = 96 * 1024;
const DAY_MS = 86400000;
const NAPCAT_LOG =
  process.env.QQ_NAPCAT_LOG ||
  path.join(process.env.USERPROFILE || process.env.HOME || '', 'Documents', 'qqbot', 'napcat-node', 'napcat-console.log');
const OLLAMA_BASE = process.env.QQ_OLLAMA || 'http://127.0.0.1:11434';

function firstExistingDir(candidates) {
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      if (fs.statSync(candidate).isDirectory()) return candidate;
    } catch {
      /* keep looking */
    }
  }
  return undefined;
}

function firstExistingFile(candidates) {
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      /* keep looking */
    }
  }
  return undefined;
}

export function resolveBridgeDir() {
  const home = process.env.USERPROFILE || process.env.HOME || '';
  return firstExistingDir([
    process.env.QQ_BRIDGE_DIR,
    MODULE_DIR,
    home ? path.join(home, '.deepseekharness', 'qq-bridge') : '',
  ]);
}

export const BRIDGE_DIR = resolveBridgeDir();
const CFG_PATH = BRIDGE_DIR ? path.join(BRIDGE_DIR, 'bridge.config.json') : undefined;
const STATE_PATH = BRIDGE_DIR ? path.join(BRIDGE_DIR, 'state.json') : undefined;
const HB_PATH = BRIDGE_DIR ? path.join(BRIDGE_DIR, 'heartbeat.json') : undefined;
const MEM_DIR = BRIDGE_DIR ? path.join(BRIDGE_DIR, 'memory') : undefined;
const LOG_PATH = BRIDGE_DIR ? path.join(BRIDGE_DIR, 'bridge.log') : undefined;

/** 搜索模块与桥接共用一份（tools/websearch/search.cjs），面板只是另开一个进程调它。 */
export const SEARCH_SCRIPT = firstExistingFile([
  BRIDGE_DIR ? path.join(BRIDGE_DIR, '..', 'tools', 'websearch', 'search.cjs') : '',
  BRIDGE_DIR ? path.join(BRIDGE_DIR, '..', '..', 'tools', 'websearch', 'search.cjs') : '',
]);

export function readJson(file, fallback) {
  if (!file) return fallback;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

export function readText(file) {
  if (!file) return '';
  try {
    return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  } catch {
    return '';
  }
}

export function tailFile(file, lines) {
  if (!file) return [];
  try {
    const stat = fs.statSync(file);
    const length = Math.min(stat.size, TAIL_BYTES);
    if (length <= 0) return [];
    const fd = fs.openSync(file, 'r');
    try {
      const buffer = Buffer.alloc(length);
      fs.readSync(fd, buffer, 0, length, stat.size - length);
      return buffer
        .toString('utf8')
        .split(/\r?\n/)
        .filter(Boolean)
        .slice(-lines);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return [];
  }
}

/**
 * 在日志尾部找最近 N 行匹配 —— 面板要回答「上一次真的跑过是什么时候」。
 * 只在最后 96KB 里找（bridge.log 已经 3MB+，全量读会把每次刷新都拖慢）。
 */
export function logFind(file, re, limit = 1) {
  const lines = tailFile(file, 4000);
  const hit = [];
  for (let i = lines.length - 1; i >= 0 && hit.length < limit; i -= 1) {
    if (re.test(lines[i])) hit.push(lines[i].trim().slice(0, 220));
  }
  return hit;
}

export function isAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM = 进程活着但令牌更高（提权桥接），算活着 —— 否则面板会把活的报成死的。
    return Boolean(error && error.code === 'EPERM');
  }
}

export function probePort(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const finish = (value) => {
      try {
        socket.destroy();
      } catch {
        /* ignore */
      }
      resolve(value);
    };
    socket.setTimeout(700);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

/** Electron's execPath run as plain node: the bridge scripts are CJS and need `ws`. */
export function spawnNode(script, args = []) {
  return spawn(process.execPath, [script, ...args], {
    cwd: BRIDGE_DIR,
    windowsHide: true,
    detached: true,
    stdio: 'ignore',
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  });
}

export function runNodeOnce(script, timeoutMs) {
  return new Promise((resolve) => {
    let output = '';
    let child;
    try {
      child = spawn(process.execPath, [script], {
        cwd: BRIDGE_DIR,
        windowsHide: true,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      });
    } catch (error) {
      resolve({ ok: false, error: String(error && error.message) });
      return;
    }
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
      resolve({ ok: false, error: 'probe timeout' });
    }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      output += chunk.toString();
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ ok: false, error: String(error && error.message) });
    });
    child.on('close', () => {
      clearTimeout(timer);
      const last = output.trim().split(/\r?\n/).filter(Boolean).pop();
      try {
        resolve(JSON.parse(last));
      } catch {
        resolve({
          ok: false,
          error: last ? 'probe parse fail: ' + last.slice(0, 120) : 'probe produced no output',
        });
      }
    });
  });
}

/* ------------------------------------------------------------------ 账号探针 */

const probeCache = { at: 0, value: null, inflight: null };

export async function probeAccount() {
  const fresh = probeCache.value && Date.now() - probeCache.at < PROBE_TTL_MS;
  if (fresh) return probeCache.value;
  if (probeCache.inflight) return probeCache.inflight;
  const script = BRIDGE_DIR ? path.join(BRIDGE_DIR, 'qq-probe.cjs') : undefined;
  if (!script || !fs.existsSync(script)) {
    return { ok: false, error: 'qq-probe.cjs 不存在', state: 'unknown' };
  }
  probeCache.inflight = runNodeOnce(script, 9000).then((raw) => {
    const value = normalizeProbe(raw);
    probeCache.at = Date.now();
    probeCache.value = value;
    probeCache.inflight = null;
    return value;
  });
  return probeCache.inflight;
}

export function normalizeProbe(raw) {
  const value = raw || {};
  if (!value.ok) {
    return { ok: false, state: 'offline', error: String(value.error || 'probe failed') };
  }
  return {
    ok: true,
    state: value.online === false ? 'offline' : 'online',
    userId: String(value.userId || ''),
    nickname: String(value.nickname || ''),
    good: value.good !== false,
    halfLogin: Boolean(value.halfLogin),
  };
}

/* ------------------------------------------------------------ 本地 ollama 探针 */

const ollamaCache = { at: 0, value: null, inflight: null };

function httpGetJson(url, timeoutMs) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      resolve(value);
    };
    let target;
    try {
      target = new URL(url);
    } catch {
      return finish({ ok: false, error: 'bad url' });
    }
    const req = http.request(
      {
        hostname: target.hostname,
        port: target.port || 80,
        path: target.pathname + target.search,
        method: 'GET',
        timeout: timeoutMs,
      },
      (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          raw += chunk;
          if (raw.length > 400000) {
            req.destroy();
            finish({ ok: false, error: 'response too large' });
          }
        });
        res.on('end', () => {
          if (res.statusCode !== 200) return finish({ ok: false, error: 'HTTP ' + res.statusCode });
          try {
            finish({ ok: true, json: JSON.parse(raw) });
          } catch {
            finish({ ok: false, error: 'bad json' });
          }
        });
      },
    );
    req.on('timeout', () => {
      req.destroy();
      finish({ ok: false, error: 'timeout' });
    });
    req.on('error', (error) => finish({ ok: false, error: String((error && error.message) || error) }));
    req.end();
  });
}

/** 按名字归角色（和 local-llm-mcp / localchat 的判据一致：含 vl → 视觉，含 r1/reason → 推理）。 */
export function roleOfModel(name) {
  const n = String(name || '').toLowerCase();
  if (/vl|vision|llava|minicpm-v/.test(n)) return 'vision';
  if (/r1|reason|qwq|think/.test(n)) return 'reason';
  return 'general';
}

export async function probeOllama() {
  if (ollamaCache.value && Date.now() - ollamaCache.at < OLLAMA_TTL_MS) return ollamaCache.value;
  if (ollamaCache.inflight) return ollamaCache.inflight;
  ollamaCache.inflight = httpGetJson(OLLAMA_BASE + '/api/tags', 1500).then((raw) => {
    const list = raw.ok && raw.json && Array.isArray(raw.json.models) ? raw.json.models : null;
    const value = list
      ? {
          ok: true,
          base: OLLAMA_BASE,
          models: list
            .map((m) => ({
              name: String(m.name || ''),
              sizeMB: Math.round(Number(m.size || 0) / 1048576),
              role: roleOfModel(m.name),
            }))
            .filter((m) => m.name),
        }
      : { ok: false, base: OLLAMA_BASE, models: [], error: String(raw.error || 'no models') };
    ollamaCache.at = Date.now();
    ollamaCache.value = value;
    ollamaCache.inflight = null;
    return value;
  });
  return ollamaCache.inflight;
}

/* ------------------------------------------------------- 她的本子 / 生平 / 日记 */

/** notes.md 的结构：`## 标题` 是她自己查来的一篇；`- [时间] （见闻）…` 是流水。 */
export function readNotesView() {
  const file = MEM_DIR ? path.join(MEM_DIR, 'notes.md') : '';
  const out = { path: file, exists: false, entries: 0, articles: [], tail: [] };
  try {
    if (!file || !fs.existsSync(file)) return out;
    out.exists = true;
    const lines = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/);
    out.entries = lines.filter((line) => /^- \[/.test(line.trim())).length;
    out.articles = lines
      .filter((line) => /^##\s+/.test(line.trim()))
      .map((line) => line.replace(/^##\s+/, '').trim())
      .slice(-3);
    out.tail = lines.map((line) => line.trim()).filter(Boolean).slice(-6);
  } catch {
    /* a missing file is a state, not an error */
  }
  return out;
}

export function readLifeView() {
  const file = MEM_DIR ? path.join(MEM_DIR, 'life.md') : '';
  const out = { path: file, exists: false, lines: 0, tail: [] };
  try {
    if (!file || !fs.existsSync(file)) return out;
    out.exists = true;
    const lines = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/).filter((l) => l.trim());
    out.lines = lines.length;
    out.tail = lines.slice(-3);
  } catch {
    /* ignore */
  }
  return out;
}

export function readDesktopDiary() {
  const p = path.join(process.env.USERPROFILE || process.env.HOME || '', 'Desktop', '大肥鱼的日记.txt');
  const out = { path: p, exists: false, size: 0, tail: [] };
  try {
    if (fs.existsSync(p)) {
      out.exists = true;
      out.size = fs.statSync(p).size;
      out.tail = fs
        .readFileSync(p, 'utf8')
        .replace(/^\uFEFF/, '')
        .split(/\r?\n/)
        .filter((l) => l.trim().startsWith('- '))
        .slice(-3)
        .map((l) => l.trim());
    }
  } catch {
    /* ignore */
  }
  return out;
}

/** 每轮真的会注入给她的记忆摘要（memorybrief.cjs 生成的 memory-brief.md）。 */
export function readMemoryBrief() {
  const file = BRIDGE_DIR ? path.join(BRIDGE_DIR, 'memory-brief.md') : '';
  const text = readText(file);
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  return {
    path: file,
    exists: Boolean(text),
    chars: text.length,
    bullets: lines.filter((l) => /^-\s+/.test(l.trim())).length,
    head: lines.slice(1, 3),
  };
}

/* ------------------------------------------------------------------- 五官 */

export function readSensesView(config, state) {
  const now = Date.now();
  const p = (state && state.perception) || {};
  const bodyAt = Number(p.bodyAt || 0);
  const sightAt = Number(p.lastSightAt || 0);
  const sight = String(p.lastSight || '');
  // 视觉模型偶尔会吐一整行 @ 或空——面板要如实标出来，而不是把它当好使。
  const junk = !sight || sight.length < 6 || /^[@#*\\/\s._-]+$/.test(sight);
  return {
    body: p.body || null,
    bodyAgeMin: bodyAt ? Math.round((now - bodyAt) / 60000) : null,
    sight,
    sightAgeMin: sightAt ? Math.round((now - sightAt) / 60000) : null,
    sightJunk: junk,
    sightLogTail: logFind(LOG_PATH, /我看见了/, 2),
    seeScript: Boolean(BRIDGE_DIR && fs.existsSync(path.join(BRIDGE_DIR, 'see.ps1'))),
    visionModel: process.env.QQ_VLM || String((config && config.smallModel && config.smallModel.ollamaModel) || 'qwen2.5vl:3b'),
    lastLookSignal: Boolean(MEM_DIR && fs.existsSync(path.join(MEM_DIR, '.look-now'))),
  };
}

/* --------------------------------------------------- 本地闲聊 / 联网搜索 */

export function readLocalChatView(config) {
  const lc = (config && config.localChat) || {};
  const s = lc.search || {};
  return {
    enabled: lc.enabled === true,
    model: String(lc.model || ''),
    baseUrl: String(lc.baseUrl || OLLAMA_BASE),
    maxChars: Number(lc.maxChars || 0) || null,
    maxTokens: Number(lc.maxTokens || 0) || null,
    timeoutMs: Number(lc.timeoutMs || 0) || null,
    keepAlive: String(lc.keepAlive || ''),
    search: {
      enabled: s.enabled !== false,
      maxItems: Number(s.maxItems || 4),
      timeoutMs: Number(s.timeoutMs || 9000),
      strict: s.strict !== false,
      script: SEARCH_SCRIPT || '',
    },
    lastChat: logFind(LOG_PATH, /本地闲聊\[|本地闲聊:/, 2),
    lastSearch: logFind(LOG_PATH, /联网(搜索)?[\s:：]|搜到|web-search/i, 2),
  };
}

/** 面板上「试搜一次」：宿主直接跑同一个 search.cjs，不经过桥接、不用模型。 */
export function runSearch(query, maxItems) {
  return new Promise((resolve) => {
    const q = String(query || '').trim();
    if (!q) return resolve({ ok: false, error: '查询词是空的' });
    if (!SEARCH_SCRIPT) return resolve({ ok: false, error: '找不到 tools/websearch/search.cjs' });
    const n = Math.max(1, Math.min(8, Number(maxItems) || 4));
    let out = '';
    let err = '';
    let child;
    try {
      child = spawn(process.execPath, [SEARCH_SCRIPT, q, '--json', '--n', String(n)], {
        cwd: path.dirname(SEARCH_SCRIPT),
        windowsHide: true,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      });
    } catch (error) {
      return resolve({ ok: false, error: String((error && error.message) || error) });
    }
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
      resolve({ ok: false, error: '搜索超时（25s）' });
    }, 25000);
    child.stdout.on('data', (chunk) => {
      out += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      err += chunk.toString();
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ ok: false, error: String((error && error.message) || error) });
    });
    child.on('close', () => {
      clearTimeout(timer);
      const start = out.indexOf('{');
      const end = out.lastIndexOf('}');
      let parsed;
      try {
        parsed = JSON.parse(start >= 0 && end > start ? out.slice(start, end + 1) : out);
      } catch {
        return resolve({ ok: false, error: (err || out || '搜索没有输出').trim().slice(0, 200) });
      }
      resolve(parsed);
    });
  });
}

/* ------------------------------------------------------------------- 语音 */

export function readVoiceView(config) {
  const v = (config && config.voice) || {};
  const eggs = Array.isArray(v.eggRules) ? v.eggRules : [];
  return {
    enabled: v.enabled !== false,
    engine: String(v.engine || 'auto'),
    replyChance: Number(v.replyChance || 0),
    proactiveChance: Number(v.proactiveChance || 0),
    privateOnly: v.privateOnly !== false,
    maxChars: Number(v.maxChars || 0) || null,
    format: String(v.format || ''),
    eggRules: eggs.length,
    eggGroupsEnabled: Boolean(v.eggGroupsEnabled),
    eggDailyCap: Number(v.eggDailyCap || 0) || null,
    asrAvailable: Boolean(BRIDGE_DIR && fs.existsSync(path.join(BRIDGE_DIR, 'asr.cjs'))),
    lastVoice: logFind(LOG_PATH, /语音|silk|amr/i, 2),
  };
}

/* --------------------------------------------------------------- 内在时钟 */

function learningCfg(config) {
  const raw = (config && config.learning) || {};
  return {
    enabled: raw.enabled !== false,
    everyTicks: Math.max(1, Number(raw.everyTicks) || 12),
    fromHour: Number.isFinite(Number(raw.fromHour)) ? Number(raw.fromHour) : 9,
    toHour: Number.isFinite(Number(raw.toHour)) ? Number(raw.toHour) : 23,
    focus: String(raw.focus || ''),
    allowOther: raw.allowOtherInterests !== false,
  };
}

function browseCfg(config) {
  const raw = (config && config.browse) || {};
  return {
    enabled: raw.enabled !== false,
    everyTicks: Math.max(1, Number(raw.everyTicks) || 3),
    fromHour: Number.isFinite(Number(raw.fromHour)) ? Number(raw.fromHour) : 7,
    toHour: Number.isFinite(Number(raw.toHour)) ? Number(raw.toHour) : 24,
  };
}

function tickMsOf(config) {
  const self = (config && config.self) || {};
  return Math.max(5 * 60 * 1000, Number(self.tickMs) || 20 * 60 * 1000);
}

/**
 * 内在时钟：她「没人说话时也在变」的那条定时器。
 * 诚实说明边界：下一次精确时刻算不出来（tick 用计数取模 + 时段门），
 * 所以面板给的是「间隔 + 上次 + 窗口」，不给假倒计时。
 */
export function readInnerClockView(config, state) {
  const now = Date.now();
  const tickMs = tickMsOf(config);
  const tickMin = Math.round(tickMs / 60000);
  const lastTick = Number(((state && state.self) || {}).lastTick || 0);
  const sinceTick = lastTick ? Math.round((now - lastTick) / 60000) : null;
  const learn = learningCfg(config);
  const browse = browseCfg(config);
  return {
    tickMinutes: tickMin,
    lastTickAt: lastTick,
    sinceTickMinutes: sinceTick,
    // 两个周期都没动 = 定时器可能没跑（进程重启后会重置，所以用 3 倍容差判「可疑」）
    staleTick: sinceTick != null && sinceTick > tickMin * 3,
    turns: Number(((state && state.self) || {}).turns || 0),
    learn: {
      enabled: learn.enabled,
      everyMinutes: Math.round((learn.everyTicks * tickMs) / 60000),
      window: learn.fromHour + '–' + learn.toHour + ' 点',
    },
    browse: {
      enabled: browse.enabled,
      everyMinutes: Math.round((browse.everyTicks * tickMs) / 60000),
      window: browse.fromHour + '–' + browse.toHour + ' 点',
    },
    lookEveryMinutes: Math.round((4 * tickMs) / 60000),
  };
}

/* --------------------------------------------------------------- 活动留档 */

export function readActivityView(config) {
  const groups = ((config && config.activityGroups) || []).map(String);
  const baseDir = BRIDGE_DIR
    ? path.isAbsolute(String((config && config.activityLogDir) || ''))
      ? String(config.activityLogDir)
      : path.join(BRIDGE_DIR, String((config && config.activityLogDir) || 'activity'))
    : '';
  const day = new Date();
  const key = day.getFullYear() + '-' + String(day.getMonth() + 1).padStart(2, '0') + '-' + String(day.getDate()).padStart(2, '0');
  const file = baseDir ? path.join(baseDir, 'raw', key + '.jsonl') : '';
  const out = { groups, dir: baseDir, day: key, exists: false, today: 0, speakers: 0, byGroup: {}, lastText: '', lastMinutesAgo: null };
  const text = readText(file);
  if (!text) return out;
  out.exists = true;
  const speakers = new Set();
  let last = 0;
  let lastText = '';
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    out.today += 1;
    const g = String(row.group || '');
    if (g) out.byGroup[g] = (out.byGroup[g] || 0) + 1;
    if (row.user) speakers.add(String(row.user));
    const t = Date.parse(row.t || '');
    if (!Number.isNaN(t) && t >= last) {
      last = t;
      lastText = String(row.text || '').slice(0, 80);
    }
  }
  out.speakers = speakers.size;
  out.lastText = lastText;
  out.lastMinutesAgo = last ? Math.round((Date.now() - last) / 60000) : null;
  return out;
}

/* ------------------------------------------------------------------- 自愈 */

export function readSelfhealView() {
  const stamp = (name) => {
    const file = BRIDGE_DIR ? path.join(BRIDGE_DIR, name) : '';
    try {
      return file && fs.existsSync(file) ? fs.statSync(file).mtimeMs : null;
    } catch {
      return null;
    }
  };
  const fails = Number(String(readText(BRIDGE_DIR ? path.join(BRIDGE_DIR, 'selfheal-fails.txt') : '')).trim() || 0);
  return {
    fails: Number.isFinite(fails) ? fails : 0,
    lastRestartAt: stamp('selfheal-restart.stamp'),
    lastNotifyAt: stamp('selfheal-notify.stamp'),
    napcatRestartAt: stamp('watchdog-napcat.stamp'),
    cooldown: BRIDGE_DIR ? fs.existsSync(path.join(BRIDGE_DIR, 'selfheal-hardcool.stamp')) : false,
    tail: tailFile(BRIDGE_DIR ? path.join(BRIDGE_DIR, 'selfheal.log') : '', 12),
  };
}

/* ------------------------------------------------- 换代 / 纪要 / 群梳理 */
/**
 * 这三个视图对应桥接 2026-10-25 才长出来的能力，v3 面板完全看不见：
 *   · recycled        —— 会话换代史（为什么换、换代时上下文多大、旧会话移到哪）
 *   · convSummaries   —— 换代后用本地 7B 给旧会话做的纪要（conv-summary.cjs）
 *   · digests         —— 群消息梳理（activity/digest.cjs，本地 7B 归并）
 *
 * 铁律照旧：没跑过就说「还没跑过」，绝不把「配置开着」显示成「已经工作」。
 */

export function readRecycleView(state) {
  const now = Date.now();
  const rows = Object.entries((state && state.recycled) || {}).map(([channel, r]) => {
    const x = r || {};
    const at = Number(x.at || 0);
    return {
      channel,
      at,
      minutesAgo: at ? Math.max(0, Math.round((now - at) / 60000)) : null,
      hoursAgo: at ? Math.round((now - at) / 3600000) : null,
      reason: String(x.reason || ''),
      // 字段名是历史上的 inputTokens，实际写进去的是 usage.totalTokens 的峰值（bridge.js: taskInputPeak）。
      // 面板要说人话，所以对外叫「当时上下文」。
      ctxTokens: Number(x.inputTokens || 0),
      ageHours: Number(x.ageHours || 0),
      from: String(x.from || ''),
      moved: String(x.moved || ''),
      moveErr: String(x.moveErr || ''),
      task: String(x.task || ''),
    };
  });
  rows.sort((a, b) => b.at - a.at);
  return { count: rows.length, last: rows[0] || null, rows: rows.slice(0, 6) };
}

export function readConvSummaryView(state) {
  const now = Date.now();
  const rows = Object.entries((state && state.convSummaries) || {}).map(([channel, r]) => {
    const x = r || {};
    const at = Number(x.at || 0);
    return {
      channel,
      at,
      minutesAgo: at ? Math.max(0, Math.round((now - at) / 60000)) : null,
      chunks: Number(x.chunks || 0),
      messages: Number(x.messages || 0),
      truncated: Boolean(x.truncated),
      file: String(x.file || ''),
      fileExists: Boolean(x.file && fs.existsSync(x.file)),
      summary: String(x.summary || ''),
    };
  });
  rows.sort((a, b) => b.at - a.at);
  return { count: rows.length, last: rows[0] || null, rows: rows.slice(0, 4) };
}

export function readDigestView(state) {
  const now = Date.now();
  const d = (state && state.digests) || {};
  const today = localDay(now);
  const rows = Object.keys(d).map((group) => {
    const x = d[group] || {};
    const at = Number(x.at || 0);
    return {
      group,
      date: String(x.date || ''),
      at,
      hoursAgo: at ? Math.round((now - at) / 3600000) : null,
      messages: Number(x.messages || 0),
      file: String(x.file || ''),
      fileExists: Boolean(x.file && fs.existsSync(x.file)),
      summary: String(x.summary || ''),
    };
  });
  rows.sort((a, b) => b.at - a.at);
  const groups = Object.keys((state && state.digestTried) || {});
  return {
    count: rows.length,
    today,
    includesToday: rows.some((r) => r.date === today),
    triedGroups: groups,
    rows: rows.slice(0, 4),
  };
}

/* ------------------------------------------------------ 每日自省行动器（v6） */
/**
 * 每日自省（core/act.cjs，v2.1）：模型每天一次先「总结今天的自己」，再自行决定
 * 要不要做一件具体的事（找表情包 / 改口癖 / 从社区货架装或卸插件）；不循环、可不动作。
 * 这里只读 state.act 与 config.act，没跑过就如实说没跑过。
 */
export function readActView(config, state) {
  const now = Date.now();
  const cfg = (config && config.act) || {};
  const a = (state && state.act) || {};
  const today = localDay(now);
  const rows = (a.summaries || [])
    .filter(Boolean)
    .map((s) => {
      const at = Number(s.at || 0);
      return {
        at,
        day: String(s.day || ''),
        minutesAgo: at ? Math.max(0, Math.round((now - at) / 60000)) : null,
        summary: String(s.summary || ''),
        action: s.action ? String(s.action) : null,
        reason: String(s.reason || ''),
      };
    })
    .sort((x, y) => y.at - x.at);
  const todayRow = rows.find((r) => r.day === today) || null;
  const history = (a.history || [])
    .filter(Boolean)
    .slice(-6)
    .map((x) => ({
      at: Number(x.at || 0),
      minutesAgo: x.at ? Math.max(0, Math.round((now - Number(x.at)) / 60000)) : null,
      kind: String(x.kind || ''),
      ok: Boolean(x.ok),
    }))
    .reverse();
  const listPlugins = (dir) => {
    try {
      return fs
        .readdirSync(dir)
        .filter((f) => /\.(c?js|mjs)$/i.test(f))
        .map((f) => f.replace(/\.(c?js|mjs)$/i, ''))
        .sort();
    } catch {
      return [];
    }
  };
  const shelf = BRIDGE_DIR ? listPlugins(path.join(BRIDGE_DIR, 'community-shelf')) : [];
  const installed = BRIDGE_DIR ? listPlugins(path.join(BRIDGE_DIR, 'community-plugins')) : [];
  const runAtHour = Number.isFinite(Number(cfg.runAtHour)) ? Number(cfg.runAtHour) : -1;
  const lastSummaryAt = Number(a.lastSummaryAt || 0);
  return {
    enabled: cfg.enabled === true,
    runAtHour,
    intervalMs: Number(cfg.intervalMs || 86400000),
    maxPerDay: Number(cfg.maxPerDay || 1),
    quietHours: Array.isArray(cfg.quietHours) ? cfg.quietHours.map(Number) : [23, 8],
    // 实际用的模型：act.fastChat 覆盖优先，否则沿用 groupChime.fastChat
    model: String(
      ((cfg.fastChat || {}).model) ||
        (((config && config.groupChime && config.groupChime.fastChat) || {}).model) ||
        '',
    ),
    count: Number(a.count || 0),
    dayKey: String(a.dayKey || ''),
    lastSummaryAt,
    lastSummaryMinutesAgo: lastSummaryAt ? Math.max(0, Math.round((now - lastSummaryAt) / 60000)) : null,
    lastSummaryDay: String(a.lastSummaryDay || ''),
    summarizedToday: String(a.lastSummaryDay || '') === today,
    today,
    todaySummary: todayRow,
    summaries: rows.slice(0, 6),
    summaryCount: rows.length,
    history,
    shelf,
    installed,
    lastLog: logFind(LOG_PATH, /每日自省/, 2),
  };
}

/** 本地 YYYY-MM-DD（不能用 toISOString：UTC 会让「今天」在早上 8 点前错一天）。 */
export function localDay(ms) {
  const d = new Date(ms || Date.now());
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}

/* -------------------------------------------------------------- 状态总览 */

export async function buildStatus() {
  const now = Date.now();
  const config = readJson(CFG_PATH, {});
  const state = readJson(STATE_PATH, {});
  const heartbeat = readJson(HB_PATH, {});
  const [account, onebot, webui, ollama] = await Promise.all([
    probeAccount(),
    probePort(3001),
    probePort(6099),
    probeOllama(),
  ]);

  const self = state.self || {};
  const perception = state.perception || {};
  const moods = state.moods || {};
  let mood = 'calm';
  let moodAt = 0;
  let moodCause = '';
  for (const key of Object.keys(moods)) {
    const entry = moods[key] || {};
    if (Number(entry.since || 0) >= moodAt) {
      moodAt = Number(entry.since || 0);
      mood = entry.mood || 'calm';
      moodCause = entry.cause || '';
    }
  }

  // 【v4】渠道不再只看「现在有绑定的」：换代之后 state.sessions 里那个键会被删掉，
  // 于是老爹私聊 / 两个大群会从面板上凭空消失（现象：面板只剩 4 个渠道，而 usage 里有 6~8 个）。
  // 正解是把 usage / bornAt / lastUserAt / recycled 的键并进来，并标明 bound（现在有没有会话）。
  const sessions = state.sessions || {};
  const usage = state.usage || {};
  const bornMap = state.sessionBornAt || {};
  const lastUserMap = state.lastUserAt || {};
  const recycledMap = state.recycled || {};
  const channelKeys = new Set([
    ...Object.keys(sessions),
    ...Object.keys(usage),
    ...Object.keys(bornMap),
    ...Object.keys(lastUserMap),
    ...Object.keys(recycledMap),
  ]);
  const channels = [...channelKeys].map((channel) => {
    const rec = recycledMap[channel] || {};
    return {
      channel,
      sessionId: String(sessions[channel] || ''),
      bound: Boolean(sessions[channel]),
      tokens: Number(usage[channel] || 0),
      lastUserAt: Number(lastUserMap[channel] || 0),
      bornAt: Number(bornMap[channel] || 0),
      recycledAt: Number(rec.at || 0),
      recycledReason: String(rec.reason || ''),
      ctxTokens: Number(rec.inputTokens || 0),
    };
  });
  channels.sort((a, b) => b.tokens - a.tokens);

  const learn = learningCfg(config);
  const browse = browseCfg(config);
  const notes = readNotesView();
  const lastLearnAt = Number(perception.lastLearnAt || 0);
  const lastWebAt = Number(perception.lastWebAt || 0);
  const tickMs = tickMsOf(config);
  const localChat = readLocalChatView(config);
  const senses = readSensesView(config, state);

  return {
    ok: true,
    now,
    version: 6,
    bridgeDir: BRIDGE_DIR || '',
    account: { ...account, ageSec: probeCache.at ? Math.round((now - probeCache.at) / 1000) : null },
    bridge: {
      pid: Number(heartbeat.pid || 0) || null,
      alive: isAlive(heartbeat.pid),
      connected: Boolean(heartbeat.connected),
      heartbeatAgeSec: heartbeat.ts ? Math.round((now - Number(heartbeat.ts)) / 1000) : null,
      tasks: Number(heartbeat.tasks || state.tasks || 0),
      channels,
      sessionLocked: Boolean(config.sessionLock && config.sessionLock.enabled),
    },
    ports: { onebot, webui },
    self: {
      day: self.born ? Math.floor((now - Number(self.born)) / DAY_MS) + 1 : 1,
      turns: Number(self.turns || 0),
      fatigue: Math.round(Number(self.fatigue || 0)),
      mood,
      moodCause,
      sleeping: Boolean(self.sleeping),
      lastSeenMinutesAgo: self.lastSeen ? Math.round((now - Number(self.lastSeen)) / 60000) : null,
      attention: (self.attention && self.attention.focus) || '',
      thoughts: (self.thoughts || [])
        .filter((item) => item && !item.spoken)
        .map((item) => String(item.text || '')),
      habits: (self.habits || []).map((item) => String((item && item.text) || '')).filter(Boolean),
      relations: self.relations || {},
      likes: (self.likes || []).slice(-4).map((x) => (typeof x === 'string' ? x : String(x.text || ''))),
      dislikes: (self.dislikes || []).slice(-4).map((x) => (typeof x === 'string' ? x : String(x.text || ''))),
      events: (self.events || []).slice(-4).map((e) => ({
        kind: String(e.kind || ''),
        text: String(e.text || ''),
        minutesAgo: Math.max(0, Math.round((now - Number(e.at || 0)) / 60000)),
      })),
      diary: (self.diary || []).slice(-3).map((d) => String(d.text || '')),
      stats: self.stats || {},
    },
    // 她自己的能力：学与看。面板要能说清「开着 / 关着 / 上次什么时候真的跑过」。
    learning: {
      ...learn,
      tickMinutes: Math.round(tickMs / 60000),
      everyMinutes: Math.round((learn.everyTicks * tickMs) / 60000),
      lastAt: lastLearnAt,
      lastMinutesAgo: lastLearnAt ? Math.round((now - lastLearnAt) / 60000) : null,
      articles: notes.articles,
      lastLog: logFind(LOG_PATH, /自主学习(结束|异常)/, 1),
    },
    browse: {
      ...browse,
      everyMinutes: Math.round((browse.everyTicks * tickMs) / 60000),
      lastAt: lastWebAt,
      lastMinutesAgo: lastWebAt ? Math.round((now - lastWebAt) / 60000) : null,
      lastText: String(perception.lastWeb || ''),
      lastLog: logFind(LOG_PATH, /我在网上看到|上网没看成/, 1),
    },
    senses,
    ollama,
    localChat,
    voice: readVoiceView(config),
    innerClock: readInnerClockView(config, state),
    activity: readActivityView(config),
    memory: { notes, life: readLifeView(), brief: readMemoryBrief() },
    diary: readDesktopDiary(),
    selfheal: readSelfhealView(),
    // v4：换代 / 对话纪要 / 群消息梳理（桥接 2026-10-25 新增的三件事）
    recycle: readRecycleView(state),
    convSummaries: readConvSummaryView(state),
    digests: readDigestView(state),
    act: readActView(config, state),
    body: state.body || {},
    innerLife: state.innerLife || {},
    growth: state.growth || {},
    douyin: state.douyin || {},
    auth: {
      granted: Object.values(config.channelScopes || {}).some((v) => /完全放权/.test(String(v))),
      privateUsers: (config.allowedPrivateUsers || []).length,
      groups: (config.allowedGroups || []).length,
      privateNeedsTrigger: Boolean(config.privateRequireTrigger || config.privateTriggerForOthers),
      groupScope: String((config.channelScopes || {})['group:1129208356'] || '').slice(0, 60),
      docs: 'qq-bridge\\DOCS\\大肥鱼QQ机器人-全面总览.docx',
    },
    logs: {
      bridge: tailFile(LOG_PATH, 60),
      selfheal: tailFile(BRIDGE_DIR ? path.join(BRIDGE_DIR, 'selfheal.log') : '', 30),
      napcat: tailFile(NAPCAT_LOG, 30),
    },
  };
}

/* ------------------------------------------------------------------ 配置 */

export function readConfigView() {
  const config = readJson(CFG_PATH, {});
  const learn = learningCfg(config);
  const browse = browseCfg(config);
  const chat = (config && config.chatStyle) || {};
  const lc = (config && config.localChat) || {};
  const search = lc.search || {};
  const voice = (config && config.voice) || {};
  const selfCfg = (config && config.self) || {};
  return {
    ok: true,
    config: {
      triggerWord: config.triggerWord || '',
      replyMode: config.replyMode || 'channel',
      maxInputTokens: Number((config.sessionRecycle && config.sessionRecycle.maxInputTokens) || 1000000),
      maxAgeHours: Number((config.sessionRecycle && config.sessionRecycle.maxAgeHours) || 24),
      ageScope: (config.sessionRecycle && config.sessionRecycle.ageScope) || 'group',
      recycleNotify: Boolean(config.sessionRecycle && config.sessionRecycle.notify),
      // 换代之后要不要用本地 7B 给旧会话做纪要（bridge.js 判的是 sessionRecycle.summarize !== false）
      convSummaryEnabled: !(config.sessionRecycle && config.sessionRecycle.summarize === false),
      privateRequireTrigger: Boolean(config.privateRequireTrigger),
      privateTriggerForOthers: Boolean(config.privateTriggerForOthers),
      allowedPrivateUsers: Array.isArray(config.allowedPrivateUsers)
        ? config.allowedPrivateUsers.map(String)
        : [],
      allowedGroups: Array.isArray(config.allowedGroups) ? config.allowedGroups.map(String) : [],
      proactiveEnabled: Boolean(config.proactive && config.proactive.enabled),
      groupChimeEnabled: Boolean(config.groupChime && config.groupChime.enabled),
      personaMoodEnabled: Boolean(config.personaMood && config.personaMood.enabled),
      voiceEnabled: Boolean(voice.enabled !== false),
      addrMaster: (config.addressing && config.addressing.master) || '老爹',
      addrDefault: (config.addressing && config.addressing.default) || '同学',
      // 她自己的能力（学 / 看）
      learningEnabled: learn.enabled,
      learningEveryTicks: learn.everyTicks,
      learningFromHour: learn.fromHour,
      learningToHour: learn.toHour,
      browseEnabled: browse.enabled,
      browseEveryTicks: browse.everyTicks,
      browseFromHour: browse.fromHour,
      browseToHour: browse.toHour,
      // 本地模型 / 联网搜索（2026-10-24 新增的能力，v2 面板完全看不到）
      localChatEnabled: lc.enabled === true,
      localChatModel: String(lc.model || ''),
      searchEnabled: search.enabled !== false,
      searchMaxItems: Number(search.maxItems || 4),
      // 内在时钟（她多久想一次事）
      selfTickMinutes: Math.round(Math.max(5 * 60 * 1000, Number(selfCfg.tickMs) || 20 * 60 * 1000) / 60000),
      // 语音
      voiceEngine: String(voice.engine || 'auto'),
      voicePrivateOnly: voice.privateOnly !== false,
      // 话术开关：回执与进度播报（老爹 2026-10-23 要求全关，只给答案）
      ackEnabled: Number(chat.ackDelayMs) >= 0,
      progressEnabled: Number(chat.progressDelayMs) >= 0 && Number(chat.progressDelayMs) < 86400000,
      // 每日自省行动器（v2.1 / core/act.cjs）
      actEnabled: Boolean(config.act && config.act.enabled),
      actRunAtHour: Number.isFinite(Number(config.act && config.act.runAtHour)) ? Number(config.act.runAtHour) : -1,
      actMaxPerDay: Number((config.act && config.act.maxPerDay) || 1),
      actModel: String((((config.act || {}).fastChat || {}).model) || ''),
    },
  };
}

function clampNumber(value, lo, hi) {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.max(lo, Math.min(hi, n));
}

const VOICE_ENGINES = ['auto', 'chattts', 'edge', 'sapi', 'gptsovits'];

export function saveConfigView(body) {
  const config = readJson(CFG_PATH, null);
  if (!config) throw new Error('bridge.config.json 读不出来，拒绝写入');
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const backup = CFG_PATH + '.bak-panel-' + stamp;
  fs.copyFileSync(CFG_PATH, backup);

  if (typeof body.triggerWord === 'string' && body.triggerWord.trim()) config.triggerWord = body.triggerWord.trim();
  if (body.replyMode === 'channel' || body.replyMode === 'private') config.replyMode = body.replyMode;

  config.sessionRecycle = config.sessionRecycle || {};
  const maxInputTokens = clampNumber(body.maxInputTokens, 10000, 1000000);
  if (maxInputTokens != null) config.sessionRecycle.maxInputTokens = Math.round(maxInputTokens);
  const maxAgeHours = clampNumber(body.maxAgeHours, 1, 720);
  if (maxAgeHours != null) config.sessionRecycle.maxAgeHours = Math.round(maxAgeHours);
  if (body.ageScope === 'group' || body.ageScope === 'all') config.sessionRecycle.ageScope = body.ageScope;
  if (typeof body.recycleNotify === 'boolean') config.sessionRecycle.notify = body.recycleNotify;

  config.proactive = config.proactive || {};
  config.proactive.enabled = Boolean(body.proactiveEnabled);
  config.groupChime = config.groupChime || {};
  config.groupChime.enabled = Boolean(body.groupChimeEnabled);
  config.personaMood = config.personaMood || {};
  config.personaMood.enabled = Boolean(body.personaMoodEnabled);
  config.voice = config.voice || {};
  config.voice.enabled = Boolean(body.voiceEnabled);
  config.addressing = config.addressing || {};
  if (typeof body.addrMaster === 'string' && body.addrMaster.trim()) config.addressing.master = body.addrMaster.trim();
  if (typeof body.addrDefault === 'string' && body.addrDefault.trim()) config.addressing.default = body.addrDefault.trim();

  // 她自己的能力：学与看
  config.learning = config.learning || {};
  if (typeof body.learningEnabled === 'boolean') config.learning.enabled = body.learningEnabled;
  const learnEvery = clampNumber(body.learningEveryTicks, 1, 96);
  if (learnEvery != null) config.learning.everyTicks = Math.round(learnEvery);
  const learnFrom = clampNumber(body.learningFromHour, 0, 23);
  if (learnFrom != null) config.learning.fromHour = Math.round(learnFrom);
  const learnTo = clampNumber(body.learningToHour, 0, 24);
  if (learnTo != null) config.learning.toHour = Math.round(learnTo);

  config.browse = config.browse || {};
  if (typeof body.browseEnabled === 'boolean') config.browse.enabled = body.browseEnabled;
  const browseEvery = clampNumber(body.browseEveryTicks, 1, 96);
  if (browseEvery != null) config.browse.everyTicks = Math.round(browseEvery);
  const browseFrom = clampNumber(body.browseFromHour, 0, 23);
  if (browseFrom != null) config.browse.fromHour = Math.round(browseFrom);
  const browseTo = clampNumber(body.browseToHour, 0, 24);
  if (browseTo != null) config.browse.toHour = Math.round(browseTo);

  // 本地闲聊 / 联网搜索（键名与 localchat.cjs 读的完全一致）
  config.localChat = config.localChat || {};
  if (typeof body.localChatEnabled === 'boolean') config.localChat.enabled = body.localChatEnabled;
  if (typeof body.localChatModel === 'string' && body.localChatModel.trim()) {
    config.localChat.model = body.localChatModel.trim();
  }
  config.localChat.search = config.localChat.search || {};
  if (typeof body.searchEnabled === 'boolean') config.localChat.search.enabled = body.searchEnabled;
  const searchItems = clampNumber(body.searchMaxItems, 1, 8);
  if (searchItems != null) config.localChat.search.maxItems = Math.round(searchItems);

  // 内在时钟间隔（self.cjs 的 tickMs；5 分钟是最小值，和桥接里的夹取一致）
  config.self = config.self || {};
  const tickMinutes = clampNumber(body.selfTickMinutes, 5, 240);
  if (tickMinutes != null) config.self.tickMs = Math.round(tickMinutes) * 60000;

  // 语音引擎与「只在私聊发语音」
  if (VOICE_ENGINES.includes(body.voiceEngine)) config.voice.engine = body.voiceEngine;
  if (typeof body.voicePrivateOnly === 'boolean') config.voice.privateOnly = body.voicePrivateOnly;

  // 话术开关：回执（ackDelayMs<0 即不开口）与进度播报（progressDelayMs 极大即不播报）
  config.chatStyle = config.chatStyle || {};
  if (typeof body.ackEnabled === 'boolean') {
    const current = Number(config.chatStyle.ackDelayMs);
    config.chatStyle.ackDelayMs = body.ackEnabled ? (current >= 0 ? current : 1200) : -1;
  }
  if (typeof body.progressEnabled === 'boolean') {
    const current = Number(config.chatStyle.progressDelayMs);
    config.chatStyle.progressDelayMs = body.progressEnabled
      ? current >= 0 && current < 86400000
        ? current
        : 120000
      : 86400000;
  }

  // 每日自省行动器（键名与 core/act.cjs 读的完全一致；act.fastChat 可单独覆盖模型）
  config.act = config.act || {};
  if (typeof body.actEnabled === 'boolean') config.act.enabled = body.actEnabled;
  const actHour = clampNumber(body.actRunAtHour, -1, 23);
  if (actHour != null) config.act.runAtHour = Math.round(actHour);
  const actMax = clampNumber(body.actMaxPerDay, 1, 5);
  if (actMax != null) config.act.maxPerDay = Math.round(actMax);
  if (typeof body.actModel === 'string') {
    const m = body.actModel.trim();
    if (m) {
      config.act.fastChat = config.act.fastChat || {};
      config.act.fastChat.model = m;
    } else if (config.act.fastChat) {
      delete config.act.fastChat.model;
    }
  }

  fs.writeFileSync(CFG_PATH, JSON.stringify(config, null, 2), 'utf8');
  return { ok: true, message: '已保存，备份 ' + path.basename(backup) + '。点「重启桥接」后生效。' };
}

/* ------------------------------------------------------------------ 动作 */

export function execFileAsync(file, args) {
  return new Promise((resolve) => {
    execFile(file, args, { windowsHide: true }, (error) => {
      resolve(error ? String(error.message) : '');
    });
  });
}

/** 长驻进程不接受面板直接调用 —— 只能投信号文件（桥接每 5 秒消费一次）。 */
function dropSignal(name) {
  const flag = path.join(BRIDGE_DIR, 'memory', name);
  try {
    fs.mkdirSync(path.dirname(flag), { recursive: true });
    fs.writeFileSync(flag, String(Date.now()), 'utf8');
    return { ok: true, flag };
  } catch (error) {
    return { ok: false, message: '写信号文件失败：' + String((error && error.message) || error) };
  }
}

export async function runAction(action, payload) {
  if (!BRIDGE_DIR) return { ok: false, message: '找不到 qq-bridge 目录' };
  const body = payload || {};

  if (action === 'restart-bridge') {
    const heartbeat = readJson(HB_PATH, {});
    let killNote = '旧进程已结束';
    if (heartbeat.pid && isAlive(heartbeat.pid)) {
      try {
        process.kill(heartbeat.pid);
      } catch (error) {
        killNote =
          '旧进程未能结束（' +
          String((error && error.code) || error) +
          '，可能需要提权）；若它还在，新实例会被单实例逻辑挡住';
      }
    }
    const failure = await execFileAsync('schtasks', ['/Run', '/TN', 'CodexQQBridge']);
    if (failure) return { ok: false, message: '触发计划任务失败：' + failure };
    return { ok: true, message: '已触发 CodexQQBridge（' + killNote + '）。约 5 秒后看心跳与账号状态。' };
  }

  if (action === 'run-selfheal') {
    const script = path.join(BRIDGE_DIR, 'qq-selfheal.ps1');
    if (!fs.existsSync(script)) return { ok: false, message: 'qq-selfheal.ps1 不存在' };
    const child = spawn('pwsh', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script], {
      windowsHide: true,
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
    return { ok: true, message: '自愈已触发，进度看「自愈日志」' };
  }

  if (action === 'notify-all') {
    const script = path.join(BRIDGE_DIR, 'qq-notify-all.cjs');
    if (!fs.existsSync(script)) return { ok: false, message: 'qq-notify-all.cjs 不存在' };
    spawnNode(script, ['--force']).unref();
    return { ok: true, message: '已触发全渠道通知（看 OneBot 与 NapCat 日志确认送达）' };
  }

  // 让她立刻做一次（桥接的内在时钟每 5 秒看一次信号文件；长驻进程不能被面板重启，只能投信号）。
  if (action === 'learn-now' || action === 'browse-now' || action === 'look-now' || action === 'journal-now' || action === 'conv-summary-now' || action === 'digest-now') {
    const name = {
      'learn-now': '.learn-now',
      'browse-now': '.browse-now',
      'look-now': '.look-now',
      'journal-now': '.journal-now',
      'conv-summary-now': '.conv-summary-now',
      'digest-now': '.digest-now',
    }[action];
    const note = {
      'learn-now': '已通知她学一次（最多 5 秒内接单，结果看 bridge.log 的「自主学习」）',
      'browse-now': '已通知她上网看一眼（结果看 bridge.log 的「我在网上看到」）',
      'look-now': '已通知她看一次屏幕（本地视觉模型约 10-20 秒，结果看「我看见了」与上方卡片）',
      'journal-now': '已通知她记日记（她一天只写一条：今天写过就不会重复，只会推进状态；结果看 bridge.log 的「日记：」）',
      'conv-summary-now': '已通知桥接给「最近一次换代」的旧会话补做纪要（本地 7B 分块摘要，可能要几分钟；结果看 bridge.log 的「补做纪要」与上面这张卡）',
      'digest-now': '已通知她梳理今天的群消息（本地 7B 分块归并，约 1-2 分钟；结果看 activity/digests 与「换代与纪要」卡片）',
    }[action];
    const dropped = dropSignal(name);
    if (!dropped.ok) return dropped;
    return { ok: true, message: note };
  }

  // 试搜一次：宿主直接跑同一个 search.cjs（不经过桥接、不用模型），验证联网搜索活着。
  if (action === 'search-now') {
    const query = String(body.query || body.q || '').trim();
    const n = Number(body.maxItems) || 4;
    const r = await runSearch(query, n);
    if (!r || r.ok === false) {
      return { ok: false, message: '搜索失败：' + String((r && r.error) || '未知原因'), result: r || null };
    }
    return {
      ok: true,
      message: '搜到 ' + (r.items ? r.items.length : 0) + ' 条（' + (r.source || '?') + '，' + (r.ms || 0) + 'ms）',
      result: r,
    };
  }

  // 每日自省：投信号文件，桥接（v2 内核）每 5 秒消费一次 → 真的跑一次模型自省
  if (action === 'act-now') {
    const dropped = dropSignal('.act-now');
    if (!dropped.ok) return dropped;
    return {
      ok: true,
      message: '已通知她自省一次（模型先总结今天，再自行决定要不要做一件事；最多 5 秒内接单，结果看 bridge.log 的「每日自省」）',
    };
  }

  if (action === 'douyin-login') {
    const dropped = dropSignal('.douyin-login-now');
    if (!dropped.ok) return dropped;
    return { ok: true, message: '已触发抖音登录态检查' };
  }
  if (action === 'douyin-browse') {
    const dropped = dropSignal('.douyin-browse-now');
    if (!dropped.ok) return dropped;
    return { ok: true, message: '已触发刷一条视频' };
  }
  if (action === 'douyin-profile') {
    const dropped = dropSignal('.douyin-profile-now');
    if (!dropped.ok) return dropped;
    return { ok: true, message: '已触发改个人简介' };
  }
  return { ok: false, message: '未知操作：' + action };
}
