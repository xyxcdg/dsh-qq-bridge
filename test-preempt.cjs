'use strict';
// 插队（preempt）回归（2026-12-22 插队合并版）：
//   1) 慢任务跑到 >preemptAfterMs 时来新消息 → 旧进程被杀，旧任务【并进】新消息一起回答一次（不再单独重跑/重复回答）。
//   2) 冷却期内（默认 15s）再来一条追问 → 不打断正在跑的合并任务，排队；合并任务答完后它再单独答。
//   3) 队列里已有完全相同的待答消息 → 跳到重复入队（只答一次）。
// 用隔离目录 tmp/preempt-test + 假 DSH 跑真 bridge.js 源码，不碰配置/会话/日志。
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');

const SRC = __dirname;
const DIR = path.join(SRC, 'tmp', 'preempt-test');
const PORT = 4023;

function setup() {
  fs.mkdirSync(path.join(DIR, 'sessions'), { recursive: true });
  require('./test-sandbox-deps.cjs').copyDeps(SRC, DIR);
  // bridge.js 会 require ./plugins/*（插件本身又 require 根下模块）；沙箱不整棵带上就会一启动 MODULE_NOT_FOUND。
  for (const d of ['plugins', 'activity', 'tools']) {
    const from = path.join(SRC, d);
    if (fs.existsSync(from)) fs.cpSync(from, path.join(DIR, d), { recursive: true });
  }
  for (const f of fs.readdirSync(SRC)) {
    if (/\.(c?js)$/.test(f)) fs.copyFileSync(path.join(SRC, f), path.join(DIR, f));
  }
  fs.copyFileSync(path.join(SRC, 'fixtures', 'stub-dsh-preempt.cjs'), path.join(DIR, 'stub-dsh.cjs'));
  // 仓库里没有私有的 bridge.config.json（gitignore）；优先用本地真实配置，没有就用脱敏示例。
  const cfgFile = fs.existsSync(path.join(SRC, 'bridge.config.json')) ? path.join(SRC, 'bridge.config.json') : path.join(SRC, 'bridge.config.example.json');
  const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
  cfg.onebotWs = 'ws://127.0.0.1:' + PORT;
  cfg.notifyOnStartup = false;
  cfg.sessionLock = { enabled: false };
  cfg.dshBin = path.join(DIR, 'stub-dsh.cjs');
  cfg.nodeExe = process.execPath;
  cfg.dshCwd = DIR;
  cfg.dshHome = DIR;
  cfg.sessionStoreRoot = path.join(DIR, 'sessions');
  cfg.turnRetryCount = 0;
  cfg.localChat = Object.assign({}, cfg.localChat, { enabled: false });
  cfg.preemptAfterMs = 1000;
  cfg.maxPreempt = 2;
  cfg.preemptCooldownMs = 15000;
  cfg.preemptMerge = true;
  cfg.privateTriggerForOthers = true;
  cfg.proactive = Object.assign({}, cfg.proactive, { enabled: false });
  cfg.voice = Object.assign({}, cfg.voice, { enabled: false, eggChance: 0, originalChance: 0 });
  cfg.endSticker = Object.assign({}, cfg.endSticker, { enabled: false });
  cfg.groupChime = Object.assign({}, cfg.groupChime, { enabled: false });
  cfg.chatStyle = Object.assign({}, cfg.chatStyle, { ackDelayMs: 600000, progressDelayMs: 600000 });
  cfg.sessionRecycle = { enabled: true, maxInputTokens: 1e9, maxAgeHours: 24, ageScope: 'group', notify: true };
  fs.writeFileSync(path.join(DIR, 'bridge.config.json'), JSON.stringify(cfg, null, 2), 'utf8');
  for (const f of ['state.json', 'bridge.log']) { try { fs.unlinkSync(path.join(DIR, f)); } catch (_) {} }
}

function run() {
  return new Promise((resolve) => {
    const got = [];
    const server = new WebSocket.Server({ port: PORT });
    server.on('connection', (ws) => {
      ws.on('message', (raw) => {
        let m; try { m = JSON.parse(raw.toString()); } catch (_) { return; }
        const p = m.params || {};
        let data = {};
        if (m.action === 'send_msg') {
          const t = Array.isArray(p.message) ? p.message.map((x) => (x && x.data && x.data.text) || '').join('') : String(p.message || '');
          if (/合答/.test(t)) got.push('MERGED');
          else if (/追问答/.test(t)) got.push('BURST');
          else if (/慢答/.test(t)) got.push('SLOW');
          else if (/快答/.test(t)) got.push('FAST');
          data = { message_id: 'x' };
        } else if (m.action === 'get_stranger_info') data = { user_id: p.user_id, sex: 'male', nickname: 'n' };
        else if (m.action === 'get_group_member_list') data = [];
        ws.send(JSON.stringify({ status: 'ok', retcode: 0, data, echo: m.echo }));
      });
      const cfgNow = JSON.parse(fs.readFileSync(path.join(DIR, 'bridge.config.json'), 'utf8'));
      const selfId = cfgNow.selfQQ || 10001;
      const userId = cfgNow.masterQQ || 10002;
      const send = (text, id) => ws.send(JSON.stringify({
        post_type: 'message', message_type: 'private', self_id: selfId,
        user_id: userId, message_id: 'pre-' + id, raw_message: text,
        message: [{ type: 'text', data: { text } }],
        sender: { user_id: userId, nickname: 'tester' },
      }));
      setTimeout(() => send('慢任务：数到二十', 1), 1500);
      setTimeout(() => send('快问题：现在几点了', 2), 3500);
      setTimeout(() => send('追问：那明天呢', 3), 5000);
      setTimeout(() => send('追问：那明天呢', 4), 5300);
    });
    const bridge = spawn(process.execPath, [path.join(DIR, 'bridge.js')], { cwd: DIR, stdio: ['ignore', 'pipe', 'pipe'] });
    let log = '';
    bridge.stdout.on('data', (d) => { log += d.toString(); });
    bridge.stderr.on('data', (d) => { log += d.toString(); });
    setTimeout(() => {
      try { bridge.kill('SIGKILL'); } catch (_) {}
      try { server.close(); } catch (_) {}
      resolve({ log, got });
    }, 22000);
  });
}

(async () => {
  setup();
  const { log, got } = await run();
  let preemptLog = '';
  try { preemptLog = fs.readFileSync(path.join(DIR, 'bridge.log'), 'utf8'); } catch (_) {}
  const allLog = log + '\n' + preemptLog;
  const checks = {
    '只发出两条回复：合并答 + 追问答（顺序对）': JSON.stringify(got) === JSON.stringify(['MERGED', 'BURST']),
    '没有单独重跑出「慢答」「快答」': !got.includes('SLOW') && !got.includes('FAST'),
    // bridge.log 只算文件：stdout 与日志文件各有一份，用 allLog 会把同一条数成两次。
    '只插队打断了一次': (preemptLog.match(/插队：当前任务已跑/g) || []).length === 1,
    '日志有「并入最新消息一起回答」': /并入最新消息一起回答/.test(allLog),
    '没有「已排到队尾重跑」旧行为': !/被插队的任务已排到队尾重跑/.test(allLog),
    '冷却期内追问没有打断当前任务': /插队冷却中/.test(allLog),
    '重复的待答消息被跳过入队': /重复消息已在队列中/.test(allLog),
  };
  let bad = 0;
  for (const [k, v] of Object.entries(checks)) { console.log((v ? '[OK] ' : '[FAIL] ') + k); if (!v) bad++; }
  console.log('收到的回复: ' + got.join(' -> '));
  if (bad) console.log('--- log tail ---\n' + allLog.slice(-2500));
  process.exit(bad ? 1 : 0);
})();
