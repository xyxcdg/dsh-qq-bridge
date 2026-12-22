'use strict';
/**
 * test-aliveness-e2e.cjs —— 「像 AI 就重说」在真实 bridge 里真的会发生吗？
 * 判据全部取自沙箱产物：fake OneBot 收到的字、stub 的两次调用、bridge.log 的处置行。
 */
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');

const SRC = __dirname;
const DIR = path.join(SRC, 'tmp', 'aliveness-e2e');
const PORT = 4028;
const MASTER = '3384853894';

function setup() {
  fs.rmSync(DIR, { recursive: true, force: true });
  fs.mkdirSync(path.join(DIR, 'sessions'), { recursive: true });
  fs.mkdirSync(path.join(DIR, 'memory'), { recursive: true });
  require('./test-sandbox-deps.cjs').copyDeps(SRC, DIR);
  fs.copyFileSync(path.join(SRC, 'tmp', 'stub-dsh-alive.cjs'), path.join(DIR, 'stub-dsh.cjs'));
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
  cfg.proactive = Object.assign({}, cfg.proactive, { enabled: false });
  cfg.groupChime = Object.assign({}, cfg.groupChime, { enabled: false });
  cfg.voice = Object.assign({}, cfg.voice, { enabled: false });
  cfg.endSticker = Object.assign({}, cfg.endSticker, { enabled: false });
  cfg.chatStyle = Object.assign({}, cfg.chatStyle, { ackDelayMs: 600000, progressDelayMs: 600000 });
  cfg.privateRequireTrigger = false;
  cfg.privateTriggerForOthers = false;
  fs.writeFileSync(path.join(DIR, 'bridge.config.json'), JSON.stringify(cfg, null, 2), 'utf8');
  for (const f of ['bridge.log', 'calls.log', 'prompt.log']) { try { fs.unlinkSync(path.join(DIR, f)); } catch (_) {} }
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
          if (p.message_type === 'private') got.push(t);
          data = { message_id: 'a' + got.length };
        } else if (m.action === 'get_stranger_info') data = { user_id: p.user_id, sex: 'male', nickname: 'tester' };
        else if (m.action === 'get_group_member_info') data = { user_id: p.user_id, sex: 'male', nickname: 'tester' };
        else if (m.action === 'get_group_member_list') data = [];
        ws.send(JSON.stringify({ status: 'ok', retcode: 0, data, echo: m.echo }));
      });
      setTimeout(() => ws.send(JSON.stringify({
        post_type: 'message', message_type: 'private', self_id: 2659580483,
        user_id: Number(MASTER), message_id: 'alive-1', raw_message: '帮我看看这事',
        message: [{ type: 'text', data: { text: '帮我看看这事' } }],
        sender: { user_id: Number(MASTER), nickname: 'tester' },
      })), 2000);
    });
    const bridge = spawn(process.execPath, [path.join(DIR, 'bridge.js')], { cwd: DIR, stdio: ['ignore', 'pipe', 'pipe'] });
    let log = '';
    bridge.stdout.on('data', (d) => { log += d.toString(); });
    bridge.stderr.on('data', (d) => { log += d.toString(); });
    setTimeout(() => {
      try { bridge.kill('SIGKILL'); } catch (_) {}
      try { server.close(); } catch (_) {}
      const read = (f) => { try { return fs.readFileSync(path.join(DIR, f), 'utf8'); } catch (_) { return ''; } };
      resolve({ log, got, calls: read('calls.log'), prompt: read('prompt.log') });
    }, 18000);
  });
}

(async () => {
  setup();
  const { log, got, calls, prompt } = await run();
  const joined = got.join(' | ');
  const checks = {
    '第一遍确实说了 AI 味的话（stub 被调用一次）': /FIRST/.test(calls),
    '被要求重说了一次（stub 收到 RESTYLE）': /RESTYLE/.test(calls),
    '日志里有「这条太像 AI」与「重说完成」': /这条太像 AI/.test(log) && /重说完成/.test(log),
    '最终发出去的是人话（不含「希望/首先/总之」）': got.length > 0 && !/希望|首先|总之/.test(joined),
    '最终发出去的是重说那句': joined.includes('我在听歌'),
    '提示词里有身份块（住在虚拟世界的活人）': prompt.includes('住在虚拟世界'),
    '提示词里有在场（你刚才在干嘛）': prompt.includes('你刚才在干嘛'),
    '提示词里写明不许编造物理世界': prompt.includes('不许编造物理世界'),
  };
  let bad = 0;
  for (const [k, v] of Object.entries(checks)) { console.log((v ? '[OK] ' : '[FAIL] ') + k); if (!v) bad++; }
  if (bad) {
    console.log('--- got ---\n' + JSON.stringify(got));
    console.log('--- calls ---\n' + calls);
    console.log('--- log tail ---\n' + log.slice(-1600));
  }
  process.exit(bad ? 1 : 0);
})();
