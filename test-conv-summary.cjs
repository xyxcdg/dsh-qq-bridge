'use strict';
/**
 * test-conv-summary.cjs —— 换代纪要真的跑起来了吗？
 *
 * 证明三件事（都是「接线」而不是「算法」）：
 *   1) 换届时旧会话被移到回收区（只是移动，不删）；
 *   2) 本地模型事后把旧会话切成块摘要，结果落进 state.convSummaries 与 memory/conv/；
 *   3) 下一次这个渠道的提示词里带着这段纪要（且写明「不是原话」）。
 */
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');

const SRC = __dirname;
const DIR = path.join(SRC, 'tmp', 'conv-summary-test');
const PORT = 4031;
const MASTER = '3384853894';
const GROUP = '1129208356';
const SID = 'session-test-conv';
const REAL_SESSION = 'C:/Users/33848/.dsh/sessions-qqbot/--C-Users-33848-.deepseekharness--/session-e712da45-6e3e-4e5d-9f66-bdf5fbbd3e02';

function setup() {
  fs.rmSync(DIR, { recursive: true, force: true });
  const sessDir = path.join(DIR, 'sessions', 'ws1', SID);
  fs.mkdirSync(sessDir, { recursive: true });
  fs.mkdirSync(path.join(DIR, 'memory'), { recursive: true });
  require('./test-sandbox-deps.cjs').copyDeps(SRC, DIR);
  fs.copyFileSync(path.join(SRC, 'tmp', 'stub-dsh-grow.cjs'), path.join(DIR, 'stub-dsh.cjs'));

  // 造一个「真的有内容」的旧会话：拷一份真实会话进来，摘要才有东西可摘
  const src = path.join(REAL_SESSION, 'session.v4.jsonl.zstd');
  if (!fs.existsSync(src)) throw new Error('找不到真实会话样本: ' + src);
  fs.copyFileSync(src, path.join(sessDir, 'session.v4.jsonl.zstd'));

  const cfg = JSON.parse(fs.readFileSync(path.join(SRC, 'bridge.config.json'), 'utf8'));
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
  cfg.smallModel = Object.assign({}, cfg.smallModel, { enabled: false });
  cfg.voice = Object.assign({}, cfg.voice, { enabled: false, proactiveChance: 0 });
  cfg.endSticker = Object.assign({}, cfg.endSticker, { enabled: false });
  cfg.groupChime = Object.assign({}, cfg.groupChime, { enabled: false });
  cfg.chatStyle = Object.assign({}, cfg.chatStyle, { ackDelayMs: 600000, progressDelayMs: 600000 });
  cfg.activityGroups = [];
  // 按「年龄」换代：maxAgeHours 极小 → 这条消息回复完立刻换代（不依赖 stub 报 usage）
  cfg.sessionRecycle = Object.assign({}, cfg.sessionRecycle, {
    enabled: true, maxAgeHours: 0.001, ageScope: 'all', notify: false, keepFiles: true,
    summarize: true, trashRoot: path.join(DIR, 'trash'),
  });
  fs.writeFileSync(path.join(DIR, 'bridge.config.json'), JSON.stringify(cfg, null, 2), 'utf8');

  const now = Date.now();
  const state = {
    sessions: { ['group:' + GROUP]: SID },
    sessionBornAt: { ['group:' + GROUP]: now - 2 * 3600000 },
    self: { born: now - 86400000, turns: 3, relations: {}, thoughts: [], habits: [] },
  };
  fs.writeFileSync(path.join(DIR, 'state.json'), JSON.stringify(state, null, 2), 'utf8');
}

function run() {
  return new Promise((resolve) => {
    const server = new WebSocket.Server({ port: PORT });
    const sent = [];
    let injected = false;
    server.on('connection', (ws) => {
      ws.on('message', (raw) => {
        let m; try { m = JSON.parse(raw.toString()); } catch (_) { return; }
        const p = m.params || {};
        let data = {};
        if (m.action === 'send_msg') {
          const t = Array.isArray(p.message) ? p.message.map((x) => (x && x.data && x.data.text) || '').join('') : String(p.message || '');
          sent.push({ type: p.message_type, text: t });
          data = { message_id: 'g' + sent.length };
        } else if (m.action === 'get_group_member_info') data = { user_id: p.user_id, sex: 'male', nickname: 'tester' };
        else if (m.action === 'get_stranger_info') data = { user_id: p.user_id, sex: 'male', nickname: 'tester' };
        ws.send(JSON.stringify({ status: 'ok', retcode: 0, data, echo: m.echo }));
      });
      if (!injected) {
        injected = true;
        setTimeout(() => {
          try {
            ws.send(JSON.stringify({
              post_type: 'message', message_type: 'group', self_id: 2659580483,
              group_id: Number(GROUP), user_id: Number(MASTER),
              sender: { user_id: Number(MASTER), nickname: 'tester', card: 'tester', role: 'owner' },
              message_id: 1, raw_message: '大肥鱼 在吗',
              message: [{ type: 'text', data: { text: '大肥鱼 在吗' } }],
            }));
          } catch (_) {}
        }, 1200);
        // 第二轮：换代已经发生，看新会话的提示词里有没有纪要
        setTimeout(() => {
          try {
            ws.send(JSON.stringify({
              post_type: 'message', message_type: 'group', self_id: 2659580483,
              group_id: Number(GROUP), user_id: Number(MASTER),
              sender: { user_id: Number(MASTER), nickname: 'tester', card: 'tester', role: 'owner' },
              message_id: 2, raw_message: '大肥鱼 我们刚才聊到哪了',
              message: [{ type: 'text', data: { text: '大肥鱼 我们刚才聊到哪了' } }],
            }));
          } catch (_) {}
        }, 16000);
      }
    });
    const bridge = spawn(process.execPath, [path.join(DIR, 'bridge.js')], { cwd: DIR, stdio: ['ignore', 'pipe', 'pipe'] });
    let log = '';
    bridge.stdout.on('data', (d) => { log += d.toString(); });
    bridge.stderr.on('data', (d) => { log += d.toString(); });
    setTimeout(() => {
      try { bridge.kill('SIGKILL'); } catch (_) {}
      try { server.close(); } catch (_) {}
      let prompts = '';
      try { prompts = fs.readFileSync(path.join(DIR, 'prompt.log'), 'utf8'); } catch (_) {}
      let state = {};
      try { state = JSON.parse(fs.readFileSync(path.join(DIR, 'state.json'), 'utf8')); } catch (_) {}
      let convFiles = [];
      try { convFiles = fs.readdirSync(path.join(DIR, 'memory', 'conv')); } catch (_) {}
      resolve({ log, sent, prompts, state, convFiles });
    }, 34000);
  });
}

(async () => {
  setup();
  const { log, sent, prompts, state, convFiles } = await run();
  const cs = (state.convSummaries || {})['group:' + GROUP] || {};
  const checks = {
    '换代发生了（日志有「会话换代」）': /会话换代/.test(log),
    '旧会话被移进回收区而不是删掉': /已移入/.test(log) && fs.existsSync(path.join(DIR, 'trash')),
    '本地模型跑完了纪要（日志有「会话纪要完成」）': /会话纪要完成/.test(log),
    '纪要写进了 state.convSummaries': !!(cs.summary && cs.summary.length > 5),
    '纪要文件落盘（memory/conv/）': convFiles.length > 0,
    '第二轮提示词带上了纪要': prompts.includes('上次这段对话'),
    '提示词明写「不是原话」': prompts.includes('不是原话'),
    '消息照常发出去了（换代没吞回复）': sent.filter((x) => x.type === 'group').length >= 2,
  };
  let bad = 0;
  for (const [k, v] of Object.entries(checks)) { console.log((v ? '[OK] ' : '[FAIL] ') + k); if (!v) bad++; }
  if (bad) {
    console.log('--- summary ---\n' + (cs.summary || '(none)'));
    console.log('--- log tail ---\n' + log.slice(-2000));
  }
  process.exit(bad ? 1 : 0);
})();
