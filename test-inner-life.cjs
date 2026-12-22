'use strict';
const assert = require('assert');
const IL = require('./inner-life.cjs');

const DAY = 86400000;
const now = 1793300000000;

function baseState() {
  return {
    self: {
      born: now - 30 * DAY,
      turns: 398,
      fatigue: 10,
      thoughts: [{ at: now - 3600000, kind: 'curiosity', text: '为什么电脑用不了', spoken: false }],
      relations: {
        'private:3384853894': { closeness: 90, impression: '对我挺好', lastAt: now - 3600000, msgs: 281, reciprocity: 70, familiarity: 60, trust: 80, boundary: 80, caring: 70, weight: 80, attachment: 80 },
        'group:1129208356': { closeness: 31, impression: '没正经说过几句', lastAt: now - 2 * DAY, msgs: 1, reciprocity: 30, familiarity: 25, trust: 50, boundary: 62, caring: 40, weight: 32, attachment: 30 },
      },
    },
    body: { sleepy: 0, hungry: 0, cold: 0, hot: 0, sick: 0, pressure: 0, curious: 0, lastAteAt: now - 2 * 3600000 },
    growth: { born: now - 30 * DAY, quirks: [], goals: [], mirror: [], stats: { lines: 0, learned: 0 }, nameStats: {} },
    lastUserAt: { 'private:3384853894': now - 3600000 },
    proactive: { ignoredStreak: 0 },
    perception: { body: { ok: true, cpu: 21, freeMB: 2000, fg: 'test', net: true, battery: 100 }, lastWeb: '（网上）test', lastWebAt: now - 7200000 },
  };
}

let pass = 0;
function ok(name, fn) { try { fn(); pass++; console.log('  ✓ ' + name); } catch (e) { console.error('  ✗ ' + name + ': ' + e.message); process.exitCode = 1; } }

console.log('test-inner-life.cjs');

ok('ensureInnerLife 初始化', () => {
  const o = {};
  IL.ensureInnerLife(o);
  assert.ok(o.innerLife && typeof o.innerLife === 'object');
});

ok('tick 不破坏现有字段', () => {
  const s = baseState();
  const out = IL.tick(s, now);
  assert.strictEqual(out.self.turns, 398);
  assert.ok(out.body);
  assert.ok(out.growth);
});

ok('tick 推进身体七维', () => {
  let s = baseState();
  s = IL.tick(s, now);
  assert.ok(Number.isFinite(s.body.sleepy));
  assert.ok(Number.isFinite(s.body.hungry));
  assert.ok(Number.isFinite(s.body.curious));
});

ok('tick 产出 bodyLine 短语', () => {
  let s = baseState();
  s.body.lastAteAt = now - 10 * 3600000; // 10 小时没吃 → hungry 推到 60+
  s.body.curiosity = 60;
  s = IL.tick(s, now);
  assert.ok(s.innerLife.bodyLine.includes('饿'));
});

ok('tick 关系七维回中（老爹渠道信任不往下掉太多）', () => {
  let s = baseState();
  s = IL.tick(s, now);
  const r = s.self.relations['private:3384853894'];
  assert.ok(r.trust >= 75);
});

ok('tick 久不联系的群关系向中性回中', () => {
  let s = baseState();
  s.self.relations['group:1129208356'].trust = 90;
  s.self.relations['group:1129208356'].lastAt = now - 30 * DAY;
  s = IL.tick(s, now);
  const r = s.self.relations['group:1129208356'];
  assert.ok(r.trust < 90);
});

ok('tick 计算主动冲动 urge 含理由', () => {
  let s = baseState();
  s = IL.tick(s, now);
  assert.ok(typeof s.innerLife.urge.dm === 'number');
  assert.ok(Array.isArray(s.innerLife.urge.dmReasons));
});

ok('tick 落 activeGoal', () => {
  let s = baseState();
  s.growth.goals = [{ at: now - 3600000, text: '想弄明白电脑为什么用不了', doneAt: 0, expiredAt: 0 }];
  s = IL.tick(s, now);
  assert.ok(s.innerLife.activeGoal && s.innerLife.activeGoal.text.includes('电脑'));
});

ok('bodySummary 低值返回还行', () => {
  assert.strictEqual(IL.bodySummary({ sleepy: 0, hungry: 0, cold: 0, hot: 0, sick: 0, pressure: 0, curious: 0 }), '状态还行');
});

ok('relationSummary 含 daysSince', () => {
  const out = IL.relationSummary(baseState().self.relations, null, now);
  assert.ok(out['private:3384853894'].daysSince !== null);
  assert.ok(out['private:3384853894'].dims.trust >= 0);
});

console.log('pass ' + pass + ' / 10 用例');
