'use strict';
/**
 * test-atmosphere.cjs —— 「看气氛」纯函数单测
 *
 * 为什么要有它：群里的「冷」是最容易被写错的一类判据（把「没人说话」写成「消息少」、
 * 把「她刚说完没人接」漏掉都会让机器人变成刷屏怪）；私聊的「冷」更像是反的（安静才是机会）。
 * 这里每条断言都对应一个线上会真的发生的场景。
 */
const assert = require('assert');
const { groupHeat, dmHeat } = require('./atmosphere.cjs');

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ok   ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + ' -> ' + e.message); }
}

const MIN = 60000;
const now = Date.UTC(2026, 9, 24, 12, 0, 0);
const cfg = { groupChime: { atmosphere: { windowMs: 60 * MIN, coldAfterMs: 45 * MIN, targetMsgs30: 6, targetUsers: 3, coldFloor: 0.3, selfQuietMs: 10 * MIN } }, proactive: { atmosphere: { stopAfterIgnored: 3 } } };
const at = (minAgo) => now - minAgo * MIN;

console.log('[groupHeat]');
t('没样本 = 冷（刚重启/今天没人说话，别乱说）', () => {
  const r = groupHeat({ now, cfg, msgs: [], selfLastAt: 0 });
  assert.strictEqual(r.factor, 0);
  assert.strictEqual(r.reason, 'no-sample');
});
t('最后一条消息 46 分钟前 = 冷', () => {
  const r = groupHeat({ now, cfg, msgs: [{ at: at(46), uid: 'a' }], selfLastAt: 0 });
  assert.strictEqual(r.factor, 0);
  assert.ok(/^silent-/.test(r.reason), r.reason);
});
t('很热闹（30 分钟 8 条、4 个人）= hot 且 factor=1', () => {
  const msgs = [];
  for (let i = 0; i < 8; i++) msgs.push({ at: at(i * 3), uid: ['a', 'b', 'c', 'd'][i % 4] });
  const r = groupHeat({ now, cfg, msgs, selfLastAt: 0 });
  assert.strictEqual(r.level, 'hot');
  assert.strictEqual(r.factor, 1);
  assert.strictEqual(r.stats.users30, 4);
});
t('一般热闹（30 分钟 3 条、2 人）= 非 cold，factor 落在 (0,1)', () => {
  const msgs = [{ at: at(2), uid: 'a' }, { at: at(6), uid: 'b' }, { at: at(11), uid: 'a' }];
  const r = groupHeat({ now, cfg, msgs, selfLastAt: 0 });
  assert.notStrictEqual(r.factor, 0);
  assert.ok(r.factor > 0 && r.factor < 1, 'factor=' + r.factor);
});
t('她刚说完 3 分钟、群里又有人说话 = 冷（just-talked，防连发）', () => {
  const msgs = [{ at: at(20), uid: 'a' }, { at: at(18), uid: 'b' }, { at: at(1), uid: 'c' }];
  const r = groupHeat({ now, cfg, msgs, selfLastAt: at(3) });
  assert.strictEqual(r.factor, 0);
  assert.strictEqual(r.reason, 'just-talked');
});
t('她 15 分钟前说完（超过 selfQuietMs）、群还是热的 = 可以再评估', () => {
  const msgs = [{ at: at(12), uid: 'a' }, { at: at(9), uid: 'b' }, { at: at(3), uid: 'c' }];
  const r = groupHeat({ now, cfg, msgs, selfLastAt: at(15) });
  assert.notStrictEqual(r.factor, 0);
});
t('同一个人 10 分钟内连发 3 条 = 独白，不插嘴', () => {
  const msgs = [{ at: at(8), uid: 'a' }, { at: at(5), uid: 'a' }, { at: at(2), uid: 'a' }];
  const r = groupHeat({ now, cfg, msgs, selfLastAt: 0 });
  assert.strictEqual(r.factor, 0);
  assert.strictEqual(r.reason, 'monologue-3');
});
t('三个人各说一条不算独白', () => {
  const msgs = [{ at: at(8), uid: 'a' }, { at: at(5), uid: 'b' }, { at: at(2), uid: 'c' }];
  const r = groupHeat({ now, cfg, msgs, selfLastAt: 0 });
  assert.notStrictEqual(r.factor, 0);
});
t('窗口外的老消息不算样本', () => {
  const msgs = [{ at: at(90), uid: 'a' }, { at: at(70), uid: 'b' }];
  const r = groupHeat({ now, cfg, msgs, selfLastAt: 0 });
  assert.strictEqual(r.factor, 0);
  assert.strictEqual(r.reason, 'no-sample');
});
t('脏样本（无时间戳/未来时间）被丢弃，不炸', () => {
  const msgs = [{ at: 0, uid: 'a' }, { uid: 'b' }, null, { at: now + 5 * MIN, uid: 'c' }];
  const r = groupHeat({ now, cfg, msgs, selfLastAt: 0 });
  assert.strictEqual(r.stats.sample, 0);
  assert.strictEqual(r.factor, 0);
});

console.log('[dmHeat]');
t('今天他还没说话 = quiet 略降（0.85），但不是闭嘴', () => {
  const r = dmHeat({ now, cfg, ignoredStreak: 0, activeAt: [] });
  assert.strictEqual(r.level, 'quiet');
  assert.strictEqual(r.factor, 0.85);
});
t('今天他主动说了 3 次 = warm 1.25（气氛好，多说点）', () => {
  const r = dmHeat({ now, cfg, ignoredStreak: 0, activeAt: [at(30), at(120), at(400)] });
  assert.strictEqual(r.level, 'warm');
  assert.strictEqual(r.factor, 1.25);
});
t('连续被无视 1 次 = 0.6（收着点）', () => {
  const r = dmHeat({ now, cfg, ignoredStreak: 1, activeAt: [] });
  assert.strictEqual(r.factor, 0.51);   // 0.6 * 0.85
  assert.strictEqual(r.level, 'shy');
});
t('连续被无视 2 次 = 0.35', () => {
  const r = dmHeat({ now, cfg, ignoredStreak: 2, activeAt: [at(60), at(120), at(300)] });
  assert.ok(Math.abs(r.factor - 0.4375) < 1e-3, 'factor=' + r.factor); // 0.35*1.25，保留 3 位小数
});
t('连续被无视 3 次 = 闭嘴（factor 0），不是永久记仇：他回一次 streak 归零后恢复', () => {
  const r = dmHeat({ now, cfg, ignoredStreak: 3, activeAt: [at(10), at(60), at(120)] });
  assert.strictEqual(r.factor, 0);
  assert.strictEqual(r.reason, 'ignored-3');
  const r2 = dmHeat({ now, cfg, ignoredStreak: 0, activeAt: [at(10), at(60), at(120)] });
  assert.ok(r2.factor > 1, '恢复正常');
});
t('超过 24 小时的活动记录不算「最近热」', () => {
  const r = dmHeat({ now, cfg, ignoredStreak: 0, activeAt: [now - 30 * 3600000, now - 40 * 3600000] });
  assert.strictEqual(r.stats.active24, 0);
  assert.strictEqual(r.level, 'quiet');
});
t('缺配置/空参数不炸，用默认值', () => {
  const r = dmHeat({ now });
  assert.ok(r.factor > 0);
  const g = groupHeat({ now });
  assert.strictEqual(g.factor, 0);
});

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
