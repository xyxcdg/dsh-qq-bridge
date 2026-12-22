'use strict';
/**
 * test-atmosphere-e2e.cjs —— 群氛围门在**真实 bridge 进程**里生效吗？
 *
 * 纯函数单测证明「算法对」，这个证明「接线对」：冷的时候到底有没有叫模型、
 * 有没有真的闭嘴。判据全部取自沙箱产物（fake OneBot 收到的消息、stub 的调用记录、bridge 日志），
 * 不读桥接自己的说法。
 */
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');

const SRC = __dirname;
const DIR = path.join(SRC, 'tmp', 'atmosphere-e2e');
const PORT = 4026;
const GROUP = '1126823224';

function setup() {
  fs.rmSync(DIR, { recursive: true, force: true });
  fs.mkdirSync(path.join(DIR, 'sessions'), { recursive: true });
  require('./test-sandbox-deps.cjs').copyDeps(SRC, DIR);
  fs.copyFileSync(path.join(SRC, 'tmp', 'stub-dsh-atmosphere.cjs'), path.join(DIR, 'stub-dsh.cjs'));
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
  cfg.voice = Object.assign({}, cfg.voice, { enabled: false, eggChance: 0, originalChance: 0 });
  cfg.endSticker = Object.assign({}, cfg.endSticker, { enabled: false });
  cfg.chatStyle = Object.assign({}, cfg.chatStyle, { ackDelayMs: 600000, progressDelayMs: 600000 });
  cfg.groupWatch = false;
  cfg.allowedGroups = Array.from(new Set([...(cfg.allowedGroups || []).map(String), GROUP]));
  // 被测：群搭话「看氛围」。chance=1 保证只要不被气氛挡住就一定评估；
  // evalGap/minGap 归零，让「她刚说完」这条气氛判据成为唯一能挡住第二次的东西。
  cfg.groupChime = Object.assign({}, cfg.groupChime, {
    enabled: true,
    groups: [GROUP],
    chance: 1,
    maxPerDay: 99,
    minGapMs: 1,   // 非零：验证「0 被 || 吞掉」的坑已修（设 0 也应当等于 0），这里用 1ms 只为可读
    evalGapMs: 1,
    quietHours: [0, 0],
    modelTimeoutMs: 20000,
    // coldFloor=1 ⇒ 热度系数恒为 1，chance=1 才是「必中」；否则 61% 命中会让测试随机红。
    atmosphere: { windowMs: 3600000, coldAfterMs: 2700000, targetMsgs30: 6, targetUsers: 3, coldFloor: 1, selfQuietMs: 600000 },
  });
  fs.writeFileSync(path.join(DIR, 'bridge.config.json'), JSON.stringify(cfg, null, 2), 'utf8');
  for (const f of ['state.json', 'bridge.log', 'calls.log']) { try { fs.unlinkSync(path.join(DIR, f)); } catch (_) {} }
}

function run() {
  return new Promise((resolve) => {
    const sent = [];
    const server = new WebSocket.Server({ port: PORT });
    server.on('connection', (ws) => {
      ws.on('message', (raw) => {
        let m; try { m = JSON.parse(raw.toString()); } catch (_) { return; }
        const p = m.params || {};
        let data = {};
        if (m.action === 'send_msg') {
          const t = Array.isArray(p.message) ? p.message.map((x) => (x && x.data && x.data.text) || '').join('') : String(p.message || '');
          if (p.message_type === 'group') sent.push(t);
          data = { message_id: 'm' + sent.length };
        } else if (m.action === 'get_group_member_info') data = { user_id: p.user_id, sex: 'male', nickname: 'tester' };
        else if (m.action === 'get_stranger_info') data = { user_id: p.user_id, sex: 'male', nickname: 'tester' };
        else if (m.action === 'get_group_member_list') data = [];
        ws.send(JSON.stringify({ status: 'ok', retcode: 0, data, echo: m.echo }));
      });
      const send = (text, id) => ws.send(JSON.stringify({
        post_type: 'message', message_type: 'group', self_id: 2659580483,
        user_id: 3384853894, group_id: Number(GROUP), message_id: 'atm-' + id, raw_message: text,
        message: [{ type: 'text', data: { text } }],
        sender: { user_id: 3384853894, nickname: 'tester', card: 'tester' },
      }));
      setTimeout(() => send('今天排练几点集合', 1), 1500);
      // 第二条 2 秒后再来：她刚说完（< selfQuietMs 10 分钟）→ 气氛层必须挡住，连模型都不该叫
      setTimeout(() => send('排练名单出来了吗', 2), 5000);
    });
    const bridge = spawn(process.execPath, [path.join(DIR, 'bridge.js')], { cwd: DIR, stdio: ['ignore', 'pipe', 'pipe'] });
    let log = '';
    bridge.stdout.on('data', (d) => { log += d.toString(); });
    bridge.stderr.on('data', (d) => { log += d.toString(); });
    setTimeout(() => {
      try { bridge.kill('SIGKILL'); } catch (_) {}
      try { server.close(); } catch (_) {}
      let calls = [];
      try { calls = fs.readFileSync(path.join(DIR, 'calls.log'), 'utf8').trim().split('\n').filter(Boolean); } catch (_) {}
      resolve({ log, sent, calls });
    }, 16000);
  });
}

(async () => {
  setup();
  const { log, sent, calls } = await run();
  const chimeCalls = calls.filter((c) => c === 'CHIME').length;
  const checks = {
    '热群第一条：真的开口了（fake OneBot 收到 1 条群消息）': sent.length === 1,
    '第一条走的是群搭话模型（calls.log 有 1 次 CHIME）': chimeCalls === 1,
    '她刚说完的第二次：气氛层挡住（日志 just-talked）': /气氛太冷，不开口（just-talked/.test(log),
    '被挡住时没有多叫一次模型（仍是 1 次 CHIME）': chimeCalls === 1,
    '没有第二条群消息被发出去': sent.length === 1,
  };
  let bad = 0;
  for (const [k, v] of Object.entries(checks)) { console.log((v ? '[OK] ' : '[FAIL] ') + k); if (!v) bad++; }
  console.log('发送: ' + JSON.stringify(sent) + ' / 调用: ' + JSON.stringify(calls));
  if (bad) console.log('--- log tail ---\n' + log.slice(-2000));
  process.exit(bad ? 1 : 0);
})();
