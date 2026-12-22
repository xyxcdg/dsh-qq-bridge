'use strict';
// 2026-12-22 自主优化：主动搭话的呼吸与晚间留量。
const assert = require('assert');
const { proactiveGate } = require('./proactive.cjs');
const now = new Date('2026-12-22T14:00:00+08:00').getTime();
const cfg = { masterQQ: 3384853894, proactive: { enabled: true, maxPerDay: 4, probability: 0.55, minSilenceMs: 2 * 3600 * 1000, minGapMs: 2.5 * 3600 * 1000, reserveEvening: true, quietHours: [23, 8], atmosphere: { stopAfterIgnored: 2 } } };
function state(over) {
  return Object.assign({ lastUserAt: { 'private:3384853894': now - 4 * 3600 * 1000 }, proactive: { day: '2026-12-22', count: 0 } }, over || {});
}
function gate(o) { return proactiveGate(Object.assign({ now, hour: 14, cfg, state: state(), rand: () => 0 }, o || {})); }
let pass = 0;
const t = (n, fn) => { try { fn(); console.log('  ok   ' + n); pass++; } catch (e) { console.log('  FAIL ' + n + ' -> ' + e.message); process.exitCode = 1; } };

t('正常条件允许', () => assert.strictEqual(gate({}).allow, true));
t('刚主动过 30 分钟：不看“他多久没说话”，直接 cooldown', () => {
  const st = state(); st.proactive.lastAt = now - 30 * 60 * 1000;
  assert.strictEqual(gate({ state: st }).reason, 'cooldown');
});
t('距上次主动 2.6 小时：放行', () => {
  const st = state(); st.proactive.lastAt = now - 2.6 * 3600 * 1000;
  assert.strictEqual(gate({ state: st }).allow, true);
});
t('18 点前不许把 4 次额度用完：已发 3 次 → evening-reserve', () => {
  const st = state(); st.proactive.count = 3;
  assert.strictEqual(gate({ state: st, hour: 14 }).reason, 'evening-reserve');
});
t('18 点后留量释放：第 4 次可发', () => {
  const st = state(); st.proactive.count = 3;
  assert.strictEqual(gate({ state: st, hour: 20 }).allow, true);
});
t('第 5 次到顶：daily-cap', () => {
  const st = state(); st.proactive.count = 4;
  assert.strictEqual(gate({ state: st, hour: 20 }).reason, 'daily-cap');
});
t('默认关闭 reserveEvening 时行为不变（兼容旧配置）', () => {
  const c = JSON.parse(JSON.stringify(cfg)); c.proactive.reserveEvening = false;
  const st = state(); st.proactive.count = 3;
  assert.strictEqual(gate({ cfg: c, state: st, hour: 14 }).allow, true);
});
console.log(pass + ' checks passed');
