'use strict';
/**
 * test-grow.cjs —— 「她自己养成自己」纯函数单测
 * 每条断言对应线上真会发生的场景：她会学到口癖、会忘、会被无视而收着点、会自己长出小目标。
 */
const assert = require('assert');
const G = require('./grow.cjs');

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ok   ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + ' -> ' + e.message); }
}

const H = 3600000;
const now = Date.UTC(2026, 9, 24, 12, 0, 0);
const cfg = { proactive: { growth: { urgeFloor: 0.6, urgeSpan: 0.8 } } };

console.log('[习惯吸收]');
t('空状态能初始化，不炸', () => {
  const g = G.ensure(null, now);
  assert.deepStrictEqual(g.quirks, []);
  assert.deepStrictEqual(g.goals, []);
  assert.strictEqual(g.born, now);
});
t('同一个说法说满 3 次才算她的口癖', () => {
  let g = G.absorbSelf(null, '好耶，今天也行', now);
  g = G.absorbSelf(g, '好耶！', now);
  assert.strictEqual(G.quirkList(g).length, 0, '两次还不算');
  g = G.absorbSelf(g, '好耶好耶', now);
  assert.ok(G.quirkList(g).some((q) => q.text === '好耶'));
});
t('口癖最多 2 条（用得最多的在前；唔/欸 等填充词不算）', () => {
  let g = null;
  for (let i = 0; i < 5; i++) g = G.absorbSelf(g && g.quirks ? g : g, '喵 呜 嘿嘿 好耶 才不要 哼 唔 欸', now);
  assert.ok(G.quirkList(g).length <= 2, 'got ' + G.quirkList(g).length);
  assert.ok(!G.quirkList(g).some((q) => q.text === '唔' || q.text === '欸'));
});
t('自称统计够 3 次才生效', () => {
  let g = G.absorbSelf(null, '本喵知道了', now);
  assert.strictEqual(G.selfName(g), '', '一次不算');
  g = G.absorbSelf(g, '本喵去办', now);
  g = G.absorbSelf(g, '本喵在的', now);
  assert.strictEqual(G.selfName(g), '本喵');
});
t('quirkLine 带口癖与自称，并写明不改事实', () => {
  let g = null;
  for (let i = 0; i < 3; i++) g = G.absorbSelf(g, '本喵好耶～', now);
  const line = G.quirkLine(g);
  assert.ok(line.includes('好耶') && line.includes('本喵'), line);
  assert.ok(line.includes('不影响任何事实'), line);
});
t('空习惯时 quirkLine 返回空串（不硬塞一句废话）', () => {
  assert.strictEqual(G.quirkLine(G.ensure(null, now)), '');
});

console.log('[私聊冲动]');
t('什么都没有时只有「今天没怎么聊」那一点点', () => {
  const u = G.urgeForDm({ now, self: {}, growth: null, active24: 0 });
  assert.strictEqual(u.urge, 0.15);
});
t('有心事 + 亲近 + 被夸：冲动明显变高', () => {
  const self = {
    thoughts: [{ text: '想问他今天排练累不累', spoken: false }],
    events: [{ kind: 'praise', text: '真乖', at: now - 1 * H }],
    fatigue: 10,
  };
  const u = G.urgeForDm({ now, self, growth: null, closeness: 70, active24: 3 });
  assert.ok(u.urge >= 0.6, 'urge=' + u.urge);
  assert.ok(u.reasons.some((r) => r.includes('心里还挂着')));
  assert.ok(u.reasons.some((r) => r.includes('挺熟')));
});
t('太累会降冲动，理由是「只想说一句短的」', () => {
  const self = { fatigue: 70, thoughts: [{ text: '想问问他', spoken: false }] };
  const u = G.urgeForDm({ now, self, growth: null, active24: 2 });
  assert.ok(u.reasons.some((r) => r.includes('有点累')), JSON.stringify(u.reasons));
});
t('连续被无视会压下去（两次就差不多不想说了）', () => {
  const base = G.urgeForDm({ now, self: {}, growth: null, active24: 0, ignoredStreak: 0 }).urge;
  const shy = G.urgeForDm({ now, self: {}, growth: null, active24: 0, ignoredStreak: 2 }).urge;
  assert.ok(shy < base, 'shy=' + shy + ' base=' + base);
  assert.strictEqual(shy, 0, '0.15 - 0.5 夹到 0');
});
t('urge 永远夹在 [0,1]', () => {
  const u = G.urgeForDm({
    now,
    self: { thoughts: [{ text: 'x', spoken: false }], events: [{ kind: 'praise', at: now, text: 'y' }], fatigue: 0 },
    growth: null,
    closeness: 90,
    active24: 9,
  });
  assert.ok(u.urge <= 1 && u.urge >= 0);
});

console.log('[概率]');
t('没冲动：0.75 × 0.6 = 0.45（还是爱说话，但不硬凑）', () => {
  assert.strictEqual(G.dmProbability(0.75, 0, 1, cfg), 0.45);
});
t('有冲动：夹到 1', () => {
  assert.strictEqual(G.dmProbability(0.75, 1, 1, cfg), 1);
});
t('气氛差（被无视）会乘下去：0.75×0.6×0.35', () => {
  assert.ok(Math.abs(G.dmProbability(0.75, 0, 0.35, cfg) - 0.1575) < 2e-3);
});
t('缺配置用默认 floor/span，不炸', () => {
  assert.ok(G.dmProbability(0.5, 0.5, 1, {}) > 0);
});

console.log('[群冲动 + 目标]');
t('群氛围 0 且自己没事 = 0（不硬插）', () => {
  const u = G.urgeForGroup({ now, self: {}, growth: null, heatFactor: 0 });
  assert.strictEqual(u.urge, 0);
});
t('群氛围热 + 自己有目标 = 更高', () => {
  let g = G.ensure(null, now);
  g.goals.push({ at: now, text: '想弄明白向量是什么', doneAt: 0, expiredAt: 0 });
  const u = G.urgeForGroup({ now, self: {}, growth: g, heatFactor: 0.5, heatLevel: 'warm' });
  assert.ok(u.urge > 0.5);
  assert.ok(u.reasons.some((r) => r.includes('你自己在琢磨')));
});
t('小目标一天最多长一条，第二次返回 null', () => {
  const self = { thoughts: [{ text: '想问他为什么熬夜', spoken: false }] };
  const g1 = G.ensure(null, now);
  const got = G.goalsTick(g1, self, now);
  assert.ok(got && got.text.includes('想弄明白'));
  assert.strictEqual(G.goalsTick(g1, self, now), null, '同一天不再长');
});
t('目标超过 72 小时自动过期（不删，标 expired）', () => {
  const g = G.ensure({ goals: [{ at: now - 80 * H, text: '想弄明白某件事', doneAt: 0, expiredAt: 0 }] }, now);
  assert.ok(g.goals[0].expiredAt > 0);
  const open = g.goals.filter((x) => !x.doneAt && !x.expiredAt);
  assert.strictEqual(open.length, 0);
});
t('她自己想做的事不会变成「你答应过的」：注入里明写不许这么说', () => {
  const g = G.ensure(null, now);
  g.goals.push({ at: now, text: '想学会调音', doneAt: 0, expiredAt: 0 });
  const block = G.growthBlock(g, now);
  assert.ok(block.includes('不许说成'), block);
  assert.ok(block.includes('以工具查到的为准'));
});
t('recordWhy 只留最近 10 条，且进块里', () => {
  const g = G.ensure(null, now);
  for (let i = 0; i < 12; i++) G.recordWhy(g, ['理由' + i], now + i);
  assert.strictEqual(g.mirror.length, 10);
  assert.ok(G.growthBlock(g, now).includes('理由11'));
});

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
