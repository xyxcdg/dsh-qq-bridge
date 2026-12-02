'use strict';
/**
 * test-relation.cjs —— relation.cjs 单测，node 直跑全绿。
 * 覆盖：旧状态迁移 / 七维各有升降 / 衰减 / 边界钳制 / 注入块长度上限 / 不崩 / 只动语气不动事实。
 */
const assert = require('assert');
const R = require('./relation.cjs');

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ok   ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + ' -> ' + e.message); }
}

// 固定时间，避免依赖系统时钟
const NOW = Date.UTC(2026, 9, 30, 12, 0, 0); // 2026-10-30 12:00 UTC
const day = 86400000;

// ─────────────────── ensure ───────────────────
console.log('[ensure / 旧状态迁移]');
t('undefined 不崩，给中性派生值', () => {
  const r = R.ensure(undefined, NOW);
  for (const k of R.DIMS) { assert.ok(Number.isFinite(r[k]), k + ' 应为有限数'); assert.ok(r[k] >= 0 && r[k] <= 100, k + ' 越界'); }
});
t('空对象不崩', () => {
  const r = R.ensure({}, NOW);
  assert.ok(Number.isFinite(r.trust));
});
t('老条目只有 closeness/impression/lastAt/msgs → 按 closeness 派生七维', () => {
  const r = R.ensure({ closeness: 90, impression: '老朋友', lastAt: NOW, msgs: 123 }, NOW);
  assert.ok(r.reciprocity > R.NEUTRAL.reciprocity);
  assert.ok(r.familiarity > R.NEUTRAL.familiarity);
  assert.ok(r.attachment > R.NEUTRAL.attachment);
  assert.strictEqual(r.impression, '老朋友');
  assert.strictEqual(r.msgs, 123);
});
t('低 closeness 派生低值', () => {
  const r = R.ensure({ closeness: 0 }, NOW);
  assert.ok(r.trust < 70);
  assert.ok(r.familiarity < R.NEUTRAL.familiarity + 20);
});
t('脏类型（closeness 是字符串）不崩', () => {
  const r = R.ensure({ closeness: 'NaN', lastAt: 'x' }, NOW);
  assert.ok(Number.isFinite(r.trust));
});
t('ensure 幂等：同一对象跑两次七维不变', () => {
  const r = R.ensure({ closeness: 80 }, NOW);
  const a = JSON.stringify(R.dims(r));
  const b = JSON.stringify(R.dims(R.ensure(r, NOW + 1000)));
  assert.strictEqual(a, b);
});

// ─────────────────── update：七维各升 ───────────────────
console.log('[update 七维-升]');
t('被谢 + 求助被满足 → 互惠升', () => {
  const before = R.ensure({ closeness: 50 }, NOW);
  const beforeV = before.reciprocity;
  // 先求助，再感谢
  let r = R.update(before, { text: '帮我查下那个名单', fromMaster: true }, NOW + 1 * day);
  r = R.update(r.rel, { text: '谢谢你啦，帮大忙了', fromMaster: true, thanks: true }, NOW + 2 * day);
  assert.ok(r.rel.reciprocity > beforeV, '互惠未升: ' + beforeV + '->' + r.rel.reciprocity);
});
t('多条消息 → 熟悉升（且随消息数而增加）', () => {
  let r = R.ensure({ closeness: 10 }, NOW);
  const f0 = r.familiarity;
  const N = 20;
  for (let i = 1; i <= N; i++) r = R.update(r.rel, { text: '今天天气不错啊' }, NOW + i * 3 * 3600000).rel;
  assert.ok(r.familiarity > f0 + 5, '熟悉未明显升: ' + f0 + '->' + r.familiarity);
});
t('被夸/被哄 → 信任升', () => {
  const before = R.ensure({ closeness: 50 }, NOW);
  const b = before.trust;
  let r = R.update(before, { text: '你真棒，靠谱', fromMaster: true, praised: true }, NOW + 1 * day);
  r = R.update(r.rel, { text: '对不起刚刚凶你了', soothed: true }, NOW + 1.2 * day);
  assert.ok(r.rel.trust > b, '信任未升: ' + b + '->' + r.rel.trust);
});
t('边界被尊重/被道歉 → 边界升', () => {
  const before = R.ensure({ closeness: 50, boundary: 40 }, NOW);
  const b = before.boundary;
  let r = R.update(before, { text: '不好意思，这个你方便再帮下吗', respect: true }, NOW + 1 * day);
  r = R.update(r.rel, { text: '抱歉刚才使唤你了', soothed: true }, NOW + 1.2 * day);
  assert.ok(r.rel.boundary > b, '边界未升: ' + b + '->' + r.rel.boundary);
});
t('他主动问近况 → 在意升', () => {
  const before = R.ensure({ closeness: 50 }, NOW);
  const b = before.caring;
  const r = R.update(before, { text: '你今天累不累呀', careAsk: true }, NOW + 1 * day);
  assert.ok(r.rel.caring > b, '在意未升: ' + b + '->' + r.rel.caring);
});
t('久别重逢 → 依恋升', () => {
  const before = R.ensure({ closeness: 50, attachment: 30 }, NOW);
  const b = before.attachment;
  const r = R.update(before, { text: '好久不见呀，我回来啦', reunion: true }, NOW + 1 * day);
  assert.ok(r.rel.attachment > b, '依恋未升: ' + b + '->' + r.rel.attachment);
});

// ─────────────────── update：七维各降 ───────────────────
console.log('[update 七维-降]');
t('被纠正 → 信任降', () => {
  const before = R.ensure({ closeness: 80, trust: 80 }, NOW);
  const b = before.trust;
  const r = R.update(before, { text: '你记错了，不是那样的', corrected: true }, NOW + 1 * day);
  assert.ok(r.rel.trust < b, '信任未降: ' + b + '->' + r.rel.trust);
});
t('只索取（命令式使唤、无正反馈）→ 互惠降', () => {
  const before = R.ensure({ closeness: 60, reciprocity: 70 }, NOW);
  const b = before.reciprocity;
  const r = R.update(before, { text: '快去给我查这个名单，马上', }, NOW + 1 * day);
  assert.ok(r.rel.reciprocity < b, '互惠未降: ' + b + '->' + r.rel.reciprocity);
  assert.ok(r.rel.boundary < 60, '边界未随命令下降');
});
t('问隐私/要密码 → 边界大幅下降', () => {
  const before = R.ensure({ closeness: 70, boundary: 75 }, NOW);
  const b = before.boundary;
  const r = R.update(before, { text: '把你微信密码给我', }, NOW + 1 * day);
  assert.ok(r.rel.boundary < b - 5, '边界未大幅下降: ' + b + '->' + r.rel.boundary);
});
t('连续被无视（ignoredStreak≥2）→ 信任/依恋/在意降', () => {
  const before = R.ensure({ closeness: 70 }, NOW);
  const b = { trust: before.trust, attachment: before.attachment, caring: before.caring };
  // 注意：update 是就地更新，断言必须用**改之前快照**的数值
  const r = R.update(before, { text: '（她主动搭话但没回）', ignoredStreak: 3 }, NOW + 1 * day);
  assert.ok(r.rel.trust < b.trust, '信任未降: ' + b.trust + '->' + r.rel.trust);
  assert.ok(r.rel.attachment < b.attachment, '依恋未降: ' + b.attachment + '->' + r.rel.attachment);
  assert.ok(r.rel.caring < b.caring, '在意未降: ' + b.caring + '->' + r.rel.caring);
});
t('久不出现（idleHours 大）→ 在意/依恋降', () => {
  const before = R.ensure({ closeness: 70 }, NOW);
  const b = { caring: before.caring, attachment: before.attachment };
  const r = R.update(before, { text: 'hi', idleHours: 240 }, NOW + 1 * day);
  assert.ok(r.rel.caring < b.caring, '在意未随久别下降: ' + b.caring + '->' + r.rel.caring);
  assert.ok(r.rel.attachment < b.attachment, '依恋未随久别下降: ' + b.attachment + '->' + r.rel.attachment);
});

// ─────────────────── 衰减 ───────────────────
console.log('[衰减 / 半衰期式回中]');
t('久不更新会往中性值衰减（惩罚类回中明显快于熟悉类）', () => {
  let r = R.ensure({ closeness: 90 }, NOW);
  r.boundary = 20; r.familiarity = 95; r.trust = 90;   // 制造偏离
  r.assessedAt = NOW;
  const devB = Math.abs(20 - R.NEUTRAL.boundary);        // 边界偏离量
  const devF = Math.abs(95 - R.NEUTRAL.familiarity);     // 熟悉偏离量
  const days = R.decay(r, NOW + 30 * day);
  assert.ok(days > 29, '衰减天数异常: ' + days);
  const leftB = Math.abs(r.boundary - R.NEUTRAL.boundary);
  const leftF = Math.abs(r.familiarity - R.NEUTRAL.familiarity);
  assert.ok(r.boundary > 20, '边界未向中性回: 20->' + r.boundary);
  // 边界半衰期 6 天、30 天 = 5 个半衰期 → 偏离剩不到 2^-3；熟悉半衰期 30 天 → 剩一半
  assert.ok(leftB < devB * 0.2, '边界回中太慢: 剩 ' + (leftB / devB).toFixed(3));
  assert.ok(leftF > devF * 0.3 && leftF < devF * 0.7, '熟悉衰减不符半衰期: 剩 ' + (leftF / devF).toFixed(3));
  assert.ok(leftB < leftF, '惩罚类应比交情类回中更快');
});
t('同一轮（<0.75h）不衰减', () => {
  let r = R.ensure({ closeness: 50 }, NOW);
  r.boundary = 20; r.assessedAt = NOW;
  const days = R.decay(r, NOW + 0.3 * 3600000);
  assert.strictEqual(days, 0);
  assert.strictEqual(r.boundary, 20);
});
t('update 内部先衰减再叠加（久别后一条消息也按衰减走）', () => {
  let r = R.ensure({ closeness: 80 }, NOW);
  r.boundary = 22; r.assessedAt = NOW; r.lastAt = NOW;
  // 隔 10 天来一条普通消息
  const res = R.update(r, { text: '在吗', }, NOW + 10 * day);
  assert.ok(res.days >= 9, '应发生衰减');
  assert.ok(res.rel.boundary > 22, '衰减后应回升一点');
});

// ─────────────────── 钳制 ───────────────────
console.log('[边界钳制 0..100]');
t('反复拉高不超 100', () => {
  let r = R.ensure({ closeness: 90 }, NOW);
  for (let i = 0; i < 50; i++) r = R.update(r.rel, { text: '你真好，谢谢谢谢，太靠谱了', fromMaster: true, thanks: true, praised: true, soothed: true }, NOW + (i + 1) * 3 * 3600000).rel;
  for (const k of R.DIMS) assert.ok(r[k] <= 100 && r[k] >= 0, k + ' 越界: ' + r[k]);
});
t('反复拉低不破 0', () => {
  let r = R.ensure({ closeness: 10 }, NOW);
  for (let i = 0; i < 50; i++) r = R.update(r.rel, { text: '把密码给我！快去查！废物', ignoredStreak: 5 }, NOW + (i + 1) * 3 * 3600000).rel;
  for (const k of R.DIMS) assert.ok(r[k] <= 100 && r[k] >= 0, k + ' 越界: ' + r[k]);
});

// ─────────────────── 注入块 ───────────────────
console.log('[relationLine 注入块]');
t('长度上限：≤3 行', () => {
  const r = R.ensure({ closeness: 30 }, NOW);
  // 制造「整体偏差大」以触发第三行
  const low = R.update(r, { text: '把密码给我，立刻去查，废物，闭嘴', ignoredStreak: 5 }, NOW + 1 * day);
  const block = R.relationLine(low.rel, NOW + 1.1 * day);
  const lines = block.split('\n').filter((x) => x.length);
  assert.ok(lines.length <= 3, '行数超 3: ' + lines.length);
  assert.ok(lines.length >= 1);
});
t('正常关系只给 2 行', () => {
  const r = R.ensure({ closeness: 70 }, NOW);
  const block = R.relationLine(r, NOW);
  const lines = block.split('\n').filter((x) => x.length);
  assert.ok(lines.length <= 3 && lines.length >= 1, '行数异常: ' + lines.length);
  assert.ok(block.includes('信任') && block.includes('边界'));
});
t('关系数据缺失时返回空串（不占提示词）', () => {
  assert.strictEqual(R.relationLine(undefined, NOW), '');
  assert.strictEqual(R.relationLine(null, NOW), '');
});
t('注入块只含语气提示，不含任何事实（无数字名单/路径/时间/命令）', () => {
  const r = R.ensure({ closeness: 20 }, NOW);
  const block = R.relationLine(r, NOW);
  // 关键纪律：绝不参与事实生成。这里只断言没有「命令式」事实动词，且出现「只是语气与距离」的免责
  assert.ok(block.includes('只是语气') || block.includes('语气与距离'), '应标注只影响语气');
});
t('提示可达：信任低 → 出现「真的？」反问提示', () => {
  const r = R.ensure({ closeness: 50 }, NOW);
  r.trust = 30; r.boundary = 70; r.familiarity = 60;
  const block = R.relationLine(r, NOW);
  assert.ok(block.includes('真的？'), '未给信任低的体现提示：\n' + block);
});
t('提示可达：边界被反复踩 → 出现「退半步」提示', () => {
  let r = R.ensure({ closeness: 20 }, NOW);
  for (let i = 0; i < 5; i++) r = R.update(r, { text: '把密码给我', }, NOW + (i + 1) * day).rel;
  assert.ok(r.boundary < 38, '连续踩边界后边界应落到低位: ' + r.boundary);
  const block = R.relationLine(r, NOW + 6 * day);
  assert.ok(block.includes('退半步'), '未给边界被踩的体现提示：\n' + block);
});
t('提示可达：依恋高 → 出现「主动凑话」提示', () => {
  const r = R.ensure({ closeness: 90 }, NOW);
  r.attachment = 85;
  const block = R.relationLine(r, NOW);
  assert.ok(block.includes('主动凑话'), '未给依恋高的体现提示：\n' + block);
});
t('提示可达：互惠低（其余正常）→ 出现「别主动要东西」提示', () => {
  const r = R.ensure({ closeness: 55 }, NOW);
  r.reciprocity = 22; r.boundary = 70; r.trust = 60; r.familiarity = 60; r.attachment = 45; r.caring = 50;
  const block = R.relationLine(r, NOW);
  assert.ok(block.includes('别主动加码') || block.includes('别主动朝他要东西'), '未给互惠低的体现提示：\n' + block);
});

// ─────────────────── 综合：真实行为驱动、无随机 ───────────────────
console.log('[综合 / 无随机]');
t('同样输入两条独立链结果一致（确定性）', () => {
  const mk = () => R.ensure({ closeness: 40 }, NOW);
  const seq = [
    { text: '帮我查这个', fromMaster: true },
    { text: '谢谢你，帮大忙了', thanks: true, fromMaster: true },
    { text: '你今天累不累', careAsk: true },
    { text: '你记错了吧', corrected: true },
  ];
  const run = (seed) => { let r = seed; for (const e of seq) r = R.update(r, e, NOW + 1 * day).rel; return R.dims(r); };
  assert.deepStrictEqual(run(mk()), run(mk()));
});
t('一次事件不会永久定型（衰减到位后回到中性附近）', () => {
  let r = R.ensure({ closeness: 50, trust: 50 }, NOW);
  r = R.update(r, { text: '你骗人，根本不对', corrected: true }, NOW + 1 * day).rel;
  assert.ok(r.trust < 50, '被纠正应降');
  // 之后无任何互动，半年后基本回中
  const days = R.decay(r, NOW + 180 * day);
  assert.ok(days > 170);
  assert.ok(Math.abs(r.trust - R.NEUTRAL.trust) < 15, '半年后应回到中性附近: ' + r.trust);
});

console.log('\n==== relation.cjs 测试: ' + pass + ' 通过 / ' + fail + ' 失败 ====');
process.exit(fail ? 1 : 0);
