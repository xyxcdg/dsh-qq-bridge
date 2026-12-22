'use strict';
/**
 * test-grow-prompt.cjs —— 「她自己养成自己」到底有没有进提示词？
 *
 * 纯函数单测证明算法对，这个证明**接线对**：真 bridge 进程 + 真配置文件 + stub DSH，
 * 断言她主动搭话时给你的那段提示词里，真的带着她自己的习惯/她自己的目标/她自己想开口的理由。
 * 触发方式用生产里就有的「现在就说一句」信号文件（memory/.proactive-now），不改桥接逻辑。
 */
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');

const SRC = __dirname;
const DIR = path.join(SRC, 'tmp', 'grow-prompt');
const PORT = 4027;
const MASTER = '3384853894';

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
  cfg.voice = Object.assign({}, cfg.voice, { enabled: false, proactiveChance: 0 });
  cfg.endSticker = Object.assign({}, cfg.endSticker, { enabled: false });
  cfg.groupChime = Object.assign({}, cfg.groupChime, { enabled: false });
  cfg.chatStyle = Object.assign({}, cfg.chatStyle, { ackDelayMs: 600000, progressDelayMs: 600000 });
  // 被测：门全部放开（这是生产里「安静够久 + 掷骰中」的那一刻），只看提示词里有没有她自己的东西。
  cfg.proactive = Object.assign({}, cfg.proactive, {
    enabled: true,
    minSilenceMs: 0,
    maxPerDay: 9,
    quietHours: [0, 0],
    checkIntervalMs: 300000,
    probability: 1,
    stickerChance: 0,
  });
  fs.writeFileSync(path.join(DIR, 'bridge.config.json'), JSON.stringify(cfg, null, 2), 'utf8');

  // 她的状态：有心事、关系熟、被夸过（冲动会很高）；growth 里有口癖与目标。
  const now = Date.now();
  const state = {
    sessions: {},
    self: {
      born: now - 3 * 86400000,
      turns: 42,
      fatigue: 10,
      thoughts: [{ at: now - 3600000, kind: 'curiosity', text: '想问他今天排练累不累', spoken: false }],
      events: [{ at: now - 1800000, kind: 'praise', text: '真乖', ch: 'private:' + MASTER }],
      relations: { ['private:' + MASTER]: { closeness: 72, impression: '对我挺好', lastAt: now - 3600000, msgs: 12 } },
      likes: ['煮泡面的方法'], dislikes: [], habits: [], diary: [], stats: { days: 3, corrections: 0 }, attention: { focus: '', at: 0 },
    },
    growth: {
      born: now - 3 * 86400000,
      quirks: [{ text: '喵', n: 7, lastAt: now }, { text: '好耶', n: 4, lastAt: now }],
      goals: [{ at: now - 7200000, text: '想弄明白向量是什么', doneAt: 0, expiredAt: 0 }],
      mirror: [], nameStats: { '本喵': 5 }, stats: { lines: 12, learned: 12 },
    },
    lastUserAt: { ['private:' + MASTER]: now - 2 * 3600000 },
    proactive: { day: new Date(now).toISOString().slice(0, 10), count: 0, lastAt: 0 },
  };
  fs.writeFileSync(path.join(DIR, 'state.json'), JSON.stringify(state, null, 2), 'utf8');
  // 生产同款信号：让桥接在 5 秒内评估一次主动搭话
  fs.writeFileSync(path.join(DIR, 'memory', '.proactive-now'), String(now), 'utf8');
  for (const f of ['bridge.log', 'prompt.log']) { try { fs.unlinkSync(path.join(DIR, f)); } catch (_) {} }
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
          data = { message_id: 'g' + got.length };
        } else if (m.action === 'get_stranger_info') data = { user_id: p.user_id, sex: 'male', nickname: 'tester' };
        else if (m.action === 'get_group_member_info') data = { user_id: p.user_id, sex: 'male', nickname: 'tester' };
        else if (m.action === 'get_group_member_list') data = [];
        ws.send(JSON.stringify({ status: 'ok', retcode: 0, data, echo: m.echo }));
      });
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
      resolve({ log, got, prompt });
    }, 13000);
  });
}

(async () => {
  setup();
  const { log, got, prompt } = await run();
  const checks = {
    '她真的开口了（fake OneBot 收到 1 条私聊）': got.length === 1,
    '提示词里有「你此刻为什么想开口」': prompt.includes('你此刻为什么想开口'),
    '动机来自她自己的状态（心事/亲近/被夸之一）': /心里还挂着|挺熟|被夸过/.test(prompt),
    '提示词里有「你自己想做的事」': prompt.includes('你自己想做的事'),
    '提示词里有「你自己的说话习惯」（口癖/自称）': prompt.includes('你自己的说话习惯') && prompt.includes('本喵'),
    '提示词里有她的处境（第几天/处境块）': prompt.includes('你的处境'),
    '边界写进提示词：以工具为准': prompt.includes('以工具查到的为准'),
    '日志显示冲动与气氛参与了决策': /主动搭话已发送（.*冲动/.test(log) || /机会 \d+\.\d+（冲动/.test(log) || /冲动/.test(log),
  };
  let bad = 0;
  for (const [k, v] of Object.entries(checks)) { console.log((v ? '[OK] ' : '[FAIL] ') + k); if (!v) bad++; }
  if (bad) {
    console.log('--- got ---\n' + JSON.stringify(got));
    console.log('--- prompt tail ---\n' + prompt.slice(-1800));
    console.log('--- log tail ---\n' + log.slice(-1200));
  }
  process.exit(bad ? 1 : 0);
})();
