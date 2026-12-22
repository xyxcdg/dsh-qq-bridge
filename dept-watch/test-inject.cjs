'use strict';
// test-inject.cjs —— 端到端隔离注入回归（真跑 dept-watch.cjs，但全部落在临时目录、ws 指向死端口）
// 验证：key -> 落 signals + 进待发队列；watch -> 只落 signals；chat -> 丢弃。
// 绝不碰生产 signals、绝不真发 QQ。
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const NODE = process.execPath;
const MAIN = path.join(__dirname, 'dept-watch.cjs');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'deptwatch-inject-'));
const rawDir = path.join(tmp, 'raw');
const signalsDir = path.join(tmp, 'signals');
const stateDir = path.join(tmp, 'state');
const logsDir = path.join(tmp, 'logs');
for (const d of [rawDir, signalsDir, stateDir, logsDir]) fs.mkdirSync(d, { recursive: true });

const cfg = {
  onebotWs: 'ws://127.0.0.1:59999',   // 死端口：连不上 -> 推送走 pending，不真发
  onebotToken: 'x',
  pushTo: 3384853894,
  selfQQ: '2659580483',
  groups: { '1129208356': '文艺部' },
  aggregateWindowMs: 600,
  dedupWindowMs: 60000,
  maxPushPerDay: 12,
  quietHours: [0, 0],                 // a===b -> 永不在静默
  heartbeatIntervalMs: 500,
  scanIntervalMs: 250,
  pushOnStartup: false,
  startupNoticeMinIntervalMs: 1,
  activityRawDir: rawDir,
  signalsDir, stateDir, logsDir,
  logFile: path.join(logsDir, 'dept-watch.log'),
  heartbeatFile: path.join(logsDir, 'dept-watch-heartbeat.json'),
  lockFile: path.join(logsDir, '.dept-watch.lock'),
  pendingFile: path.join(stateDir, 'pending-push.jsonl'),
  watchStateFile: path.join(stateDir, 'watch-state.json')
};
const cfgPath = path.join(tmp, 'cfg.json');
fs.writeFileSync(cfgPath, JSON.stringify(cfg));

const today = (() => { const d = new Date(); const p = n => String(n).padStart(2, '0'); return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()); })();
const rawFile = path.join(rawDir, today + '.jsonl');

let pass = 0, fail = 0;
const eq = (n, g, w) => { if (g === w) pass++; else { fail++; console.log('FAIL ' + n + ': got=' + JSON.stringify(g) + ' want=' + JSON.stringify(w)); } };
const ok = (n, c) => { if (c) pass++; else { fail++; console.log('FAIL ' + n); } };

function line(o) { return JSON.stringify(Object.assign({ t: new Date().toISOString(), group: '1129208356', role: 'member', name: 'A2621张三' }, o)) + '\n'; }

const child = spawn(NODE, [MAIN], { env: Object.assign({}, process.env, { DSH_DEPT_WATCH_CONFIG: cfgPath }), stdio: ['ignore', 'pipe', 'pipe'] });
let childOut = '';
child.stdout.on('data', d => childOut += d.toString());
child.stderr.on('data', d => childOut += d.toString());

setTimeout(() => {
  // 首扫完成后再喂数据
  fs.appendFileSync(rawFile, line({ user: '111', msgId: 'm1', text: '通知：明晚七点学院楼开会，请各位务必到场', segs: [{ type: 'text', text: '通知：明晚七点学院楼开会，请各位务必到场' }] }));
  fs.appendFileSync(rawFile, line({ user: '222', msgId: 'm2', text: '收到', segs: [{ type: 'text', text: '收到' }] }));
  fs.appendFileSync(rawFile, line({ user: '333', msgId: 'm3', text: '今天中午食堂的饭感觉比以前好吃了一点哈哈哈', segs: [{ type: 'text', text: '今天中午食堂的饭感觉比以前好吃了一点哈哈哈' }] }));
}, 1200);

setTimeout(() => {
  // 断言 signals
  const sigFile = path.join(signalsDir, today + '.jsonl');
  const sigs = fs.existsSync(sigFile) ? fs.readFileSync(sigFile, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
  const tiers = sigs.map(s => s.tier).sort();
  eq('signals 条数(key+watch=2)', sigs.length, 2);
  eq('signals 无 chat', sigs.some(s => s.tier === 'chat'), false);
  eq('signals 含 key', sigs.some(s => s.tier === 'key' && s.msgId === 'm1'), true);
  eq('signals 含 watch', sigs.some(s => s.tier === 'watch' && s.msgId === 'm3'), true);
  eq('signals 不含 m2(chat)', sigs.some(s => s.msgId === 'm2'), false);

  // 断言 pending 推送（key 因 ws 死 -> 排队）
  const pend = path.join(stateDir, 'pending-push.jsonl');
  const ptxt = fs.existsSync(pend) ? fs.readFileSync(pend, 'utf8') : '';
  ok('pending 有推送内容', ptxt.length > 0);
  ok('pending 含开会内容', ptxt.indexOf('开会') >= 0);
  ok('pending 不含"收到"闲聊', ptxt.indexOf('好的收到') < 0 && !/"收到"/.test(ptxt));
  ok('pending 不含食堂闲聊', ptxt.indexOf('食堂') < 0);

  // 断言心跳
  const hb = path.join(logsDir, 'dept-watch-heartbeat.json');
  ok('心跳存在', fs.existsSync(hb));
  if (fs.existsSync(hb)) {
    const h = JSON.parse(fs.readFileSync(hb, 'utf8'));
    ok('心跳 pid 是子进程', h.pid === child.pid);
    eq('心跳 eventsToday=3', h.stats.eventsToday, 3);
    eq('心跳 keyToday=1', h.stats.keyToday, 1);
    eq('心跳 chatSkippedToday=1', h.stats.chatSkippedToday, 1);
    eq('心跳 watchToday=1', h.stats.watchToday, 1);
  }

  try { child.kill(); } catch (_) {}
  setTimeout(() => {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
    console.log((fail === 0 ? 'PASS' : 'FAIL') + ' ' + pass + '/' + (pass + fail));
    if (fail) { console.log('--- child out ---\n' + childOut.slice(-2000)); }
    process.exit(fail === 0 ? 0 : 1);
  }, 400);
}, 4000);
