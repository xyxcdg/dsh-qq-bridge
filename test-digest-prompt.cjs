'use strict';
/**
 * test-digest-prompt.cjs —— 「消息梳理」到底有没有进提示词？
 *
 * 纯工具单测证明 digest 能跑；这个证明**接线对**：真 bridge + 真 state + stub DSH，
 * 断言群里来消息时她那一段提示词里真的带着「梳理过的群消息要点」，
 * 并且过期的梳理（>36h）不会被她当成现状。
 */
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');

const SRC = __dirname;
const DIR = path.join(SRC, 'tmp', 'digest-prompt');
const PORT = 4029;
const MASTER = '3384853894';
const GROUP_KEEP = '1129208356';
const GROUP_STALE = '999999001';

function setup() {
  fs.rmSync(DIR, { recursive: true, force: true });
  fs.mkdirSync(path.join(DIR, 'sessions'), { recursive: true });
  fs.mkdirSync(path.join(DIR, 'memory'), { recursive: true });
  require('./test-sandbox-deps.cjs').copyDeps(SRC, DIR);
  fs.copyFileSync(path.join(SRC, 'tmp', 'stub-dsh-grow.cjs'), path.join(DIR, 'stub-dsh.cjs'));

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
  cfg.activityGroups = [GROUP_KEEP];
  fs.writeFileSync(path.join(DIR, 'bridge.config.json'), JSON.stringify(cfg, null, 2), 'utf8');

  const now = Date.now();
  const state = {
    sessions: {},
    digests: {
      [GROUP_KEEP]: {
        date: '2026-10-25',
        at: now - 3600000,
        summary: '【在聊什么】讨论优惠券。【关键事实】\n- 300块相当于60块官方API',
        messages: 53,
        file: 'x.md',
      },
      [GROUP_STALE]: {
        date: '2026-10-23',
        at: now - 60 * 3600000,   // 超过 36 小时：不该再被当成现状带进去
        summary: 'STALE_MARKER_过期的梳理不该出现',
        messages: 9,
        file: 'y.md',
      },
    },
  };
  fs.writeFileSync(path.join(DIR, 'state.json'), JSON.stringify(state, null, 2), 'utf8');
}

function run() {
  return new Promise((resolve) => {
    const server = new WebSocket.Server({ port: PORT });
    server.on('connection', (ws) => {
      ws.on('message', (raw) => {
        let m; try { m = JSON.parse(raw.toString()); } catch (_) { return; }
        const p = m.params || {};
        let data = {};
        if (m.action === 'get_group_member_info') data = { user_id: p.user_id, sex: 'male', nickname: 'tester' };
        else if (m.action === 'get_stranger_info') data = { user_id: p.user_id, sex: 'male', nickname: 'tester' };
        else if (m.action === 'get_login_info') data = { user_id: 2659580483, nickname: '蓝色大肥鱼' };
        else if (m.action === 'send_msg') data = { message_id: 'g1' };
        ws.send(JSON.stringify({ status: 'ok', retcode: 0, data, echo: m.echo }));
      });
      // 【2026-10-25 修】第一次写这个测试时把注入挂在 get_login_info 的应答上，
      // 而 bridge 根本不会主动调它 ⇒ 一条消息都没发进去，四个断言全红，看起来像接线坏了。
      // 判据：连接一建立就注入（不依赖对方先调什么）。
      setTimeout(() => {
        try {
          ws.send(JSON.stringify({
            post_type: 'message', message_type: 'group', self_id: 2659580483,
            group_id: Number(GROUP_KEEP), user_id: Number(MASTER),
            sender: { user_id: Number(MASTER), nickname: 'tester', card: 'tester', role: 'owner' },
            message_id: 1, raw_message: '大肥鱼 今天群里聊了啥',
            message: [{ type: 'text', data: { text: '大肥鱼 今天群里聊了啥' } }],
          }));
        } catch (_) {}
      }, 1200);
    });
    const bridge = spawn(process.execPath, [path.join(DIR, 'bridge.js')], { cwd: DIR, stdio: ['ignore', 'pipe', 'pipe'] });
    let log = '';
    bridge.stdout.on('data', (d) => { log += d.toString(); });
    bridge.stderr.on('data', (d) => { log += d.toString(); });
    setTimeout(() => {
      try { bridge.kill('SIGKILL'); } catch (_) {}
      try { server.close(); } catch (_) {}
      let prompt = '';
      try { prompt = fs.readFileSync(path.join(DIR, 'prompt.log'), 'utf8'); } catch (_) {}
      resolve({ log, prompt });
    }, 14000);
  });
}

(async () => {
  setup();
  const { log, prompt } = await run();
  const checks = {
    '真的调了一次 DSH（stub 收到提示词）': prompt.length > 0,
    '提示词里有「你梳理过的群消息」': prompt.includes('你梳理过的群消息'),
    '带着梳理出来的关键事实（原样）': prompt.includes('300块相当于60块官方API'),
    '标明是哪个群': prompt.includes(GROUP_KEEP),
    '写明要点不是原话（不许照念）': prompt.includes('不是原话'),
    '过期的梳理（>36h）没有被带进来': !prompt.includes('STALE_MARKER'),
    '日志里任务正常入队': /任务入队/.test(log),
  };
  let bad = 0;
  for (const [k, v] of Object.entries(checks)) { console.log((v ? '[OK] ' : '[FAIL] ') + k); if (!v) bad++; }
  if (bad) {
    console.log('--- prompt digest section ---');
    const i = prompt.indexOf('你梳理过的群消息');
    console.log(i >= 0 ? prompt.slice(i - 40, i + 500) : '(not found)');
    console.log('--- log tail ---\n' + log.slice(-1200));
  }
  process.exit(bad ? 1 : 0);
})();
