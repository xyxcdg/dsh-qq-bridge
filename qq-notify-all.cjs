'use strict';
// qq-notify-all.cjs - notify about a self-heal (NapCat relaunch).
// 用法: node qq-notify-all.cjs [--force] [--reason=selfheal] [--all] [--dry]
//   默认（2026-10-24 老爹要求「每次启动只私信我就行」）：只私信 masterQQ 一个人。
//   想恢复旧行为（群 + 所有授权用户）：加 --all。
//   只想看会发给谁、不真发：加 --dry。
// 节流：没有 --force 时，6 小时内只发一次（自愈成功后自动通知用）。
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');
const BASE = __dirname;
const CFG = JSON.parse(fs.readFileSync(path.join(BASE, 'bridge.config.json'), 'utf8'));
const STAMP = path.join(BASE, 'selfheal-notify.stamp');
const args = process.argv.slice(2);
const force = args.indexOf('--force') >= 0;
const sendAll = args.indexOf('--all') >= 0;
const dry = args.indexOf('--dry') >= 0;
const reasonArg = args.find(function (a) { return a.indexOf('--reason=') === 0; }) || '';
const reason = reasonArg ? reasonArg.slice(9) : 'manual';

const master = CFG.masterQQ ? [String(CFG.masterQQ)] : [];
const groups = sendAll ? (CFG.allowedGroups || []).map(String) : [];
const users = sendAll ? (CFG.allowedPrivateUsers || []).map(String) : master;

const TEXT_GROUP = [
  '本喵回来啦～（刚被老爹修好了喵）',
  '以后本喵会自己盯着自己：账号掉线会自己重登，对话线装满了会自己换一条新的（记忆都还在的说）。',
  '刚才那段时间不理人，是账号掉线了，对不起喵 (´･ω･`)',
].join('\n');
const TEXT_MASTER = [
  '本喵回来啦～（刚被老爹修好了喵）',
  '账号刚才掉线了，现在是重新登录过的。',
  '以后本喵会自己盯着自己：掉线自己重登，对话线装满了自己换新的（记忆都还在）。',
].join('\n');
const TEXT_USER = [
  '本喵修好啦喵～',
  '之前一直不回你，是账号掉线了（不是不想理你）。',
  '现在本喵会自己盯着自己：掉线自己重登；对话线装满了会自己换新的，但记忆都还在。',
].join('\n');

const plan = [];
for (const g of groups) plan.push({ to: 'group:' + g, type: 'group', id: g, text: TEXT_GROUP });
for (const u of users) {
  const isMaster = master.indexOf(String(u)) >= 0;
  plan.push({ to: 'private:' + u, type: 'private', id: u, text: isMaster ? TEXT_MASTER : TEXT_USER });
}

if (dry) {
  console.log(JSON.stringify({ dry: true, mode: sendAll ? 'all' : 'master-only', reason: reason, plan: plan.map(function (x) { return x.to; }) }, null, 1));
  process.exit(0);
}
if (plan.length === 0) { console.log('skip: no target'); process.exit(0); }

if (!force) {
  try {
    const ageMin = (Date.now() - fs.statSync(STAMP).mtimeMs) / 60000;
    if (ageMin < 360) { console.log('skip: notified ' + Math.round(ageMin) + ' min ago'); process.exit(0); }
  } catch (_) {}
}

const ws = new WebSocket('ws://127.0.0.1:3001', { headers: { Authorization: 'Bearer dsh-qq-bridge-2026' } });
const call = function (action, params) {
  return new Promise(function (res, rej) {
    const echo = 'n-' + Math.random().toString(36).slice(2, 8);
    const h = function (raw) { let m; try { m = JSON.parse(raw.toString()); } catch (_) { return; } if (m.echo === echo) { ws.off('message', h); res(m); } };
    ws.on('message', h);
    ws.send(JSON.stringify({ action: action, params: params, echo: echo }));
    setTimeout(function () { rej(new Error('timeout ' + action)); }, 12000);
  });
};
const sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
ws.on('open', async function () {
  const res = [];
  for (const item of plan) {
    try {
      const params = item.type === 'group'
        ? { message_type: 'group', group_id: Number(item.id), message: item.text }
        : { message_type: 'private', user_id: Number(item.id), message: item.text };
      const r = await call('send_msg', params);
      res.push({ to: item.to, ok: r.status === 'ok' || r.retcode === 0, mid: (r.data && r.data.message_id) || '' });
    } catch (e) { res.push({ to: item.to, ok: false, err: e.message }); }
    await sleep(1200);
  }
  console.log(JSON.stringify({ mode: sendAll ? 'all' : 'master-only', reason: reason, total: res.length, ok: res.filter(function (x) { return x.ok; }).length, res: res }, null, 1));
  if (res.some(function (x) { return x.ok; })) { try { fs.writeFileSync(STAMP, new Date().toISOString()); } catch (_) {} }
  ws.close();
  process.exit(0);
});
ws.on('error', function (e) { console.log('WS ERROR ' + e.message); process.exit(1); });
