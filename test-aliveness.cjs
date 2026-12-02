'use strict';
/**
 * test-aliveness.cjs —— 活人感（AI 味检测 / 安全裁切 / 在场 / 身份块）单测
 * 每条断言对应线上真会发生的一句：像客服的、像 AI 的、带数据的（绝不能重写）。
 */
const assert = require('assert');
const A = require('./aliveness.cjs');

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ok   ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + ' -> ' + e.message); }
}

console.log('[AI 味识别]');
t('客服开场 + 首先其次 + 总结套话 = AI 味', () => {
  const r = A.aiSmell('好的，我来帮你整理一下。首先看名单，其次看时间。总之希望对你有帮助。');
  assert.ok(r.aiLike);
  assert.ok(r.flags.includes('assistant-preamble'));
  assert.ok(r.flags.includes('firstly'));
  assert.ok(r.flags.includes('assistant-tail'));
});
t('「作为一个 AI」立刻判 AI（单条即可）', () => {
  const r = A.aiSmell('作为一个 AI，我不能确定这件事。');
  assert.ok(r.aiLike && r.flags.includes('as-ai'));
});
t('分点列表 = 结构化输出', () => {
  assert.ok(A.aiSmell('1. 先写作业\n2. 再吃饭\n3. 最后睡觉').aiLike);
});
t('markdown 加粗/标题 = 不是聊天口语', () => {
  assert.ok(A.aiSmell('**重点**：明天要交。').aiLike);
});
t('【小标题】= 报告腔', () => {
  assert.ok(A.aiSmell('【结论】明天不用来了。').aiLike);
});
t('一句话里连问三句 = 问卷腔', () => {
  assert.ok(A.aiSmell('你在干嘛？吃了吗？今天忙不忙？').aiLike);
});
t('人话短句：一条都不命中', () => {
  for (const s of ['欸，你今天怎么这么晚才回我', '不想动，等会儿再说', '那我也在楼下等你们', '喵，刚在听歌', '我先去洗个碗']) {
    const r = A.aiSmell(s);
    assert.ok(!r.aiLike, '被误判: ' + s + ' ' + JSON.stringify(r.flags));
  }
});
t('正常的「总之」只出现一次不算（要两条特征）', () => {
  const r = A.aiSmell('总之你别熬太晚。');
  assert.ok(!r.aiLike, JSON.stringify(r.flags));
});

console.log('[安全裁切与处置]');
t('纯闲聊的 AI 味 → 要求重说（restyle=true）', () => {
  const g = A.gate('好的，我来帮你。首先看这个，其次看那个。总之希望有帮助。');
  assert.strictEqual(g.ok, false);
  assert.ok(g.restyle);
  assert.ok(g.hint.includes('别像 AI'));
});
t('裁切能去掉开场白与句末套话，保留正文', () => {
  const c = A.cutSmell('好的，我来整理。名单在桌上。希望这对你有帮助。');
  assert.ok(!c.text.startsWith('好的，我来'));
  assert.ok(c.text.includes('名单在桌上'));
  assert.ok(!c.text.includes('希望'));
});
t('带数据的 AI 味：只裁切、绝不重说（名单不能动）', () => {
  const g = A.gate('好的，我来整理。A2621 张三：13800138000，明天 18:30 集合。希望这对你有帮助。');
  assert.strictEqual(g.ok, true, '不许进入重说分支');
  assert.strictEqual(g.restyle, false);
  assert.ok(g.text.includes('A2621 张三：13800138000'));
  assert.ok(g.text.includes('18:30'));
  assert.ok(!g.text.includes('希望'));
});
t('hasData：数字/路径/名单/日期都能认出来', () => {
  assert.ok(A.hasData('共 56 人'));
  assert.ok(A.hasData('C:\\资料\\名单.xlsx'));
  assert.ok(A.hasData('张三：13800138000'));
  assert.ok(A.hasData('2026-10-24 开会'));
  assert.ok(!A.hasData('今天有点困'));
});
t('人话原样放行，文本一个字不改', () => {
  const s = '我刚在整理东西，你说。';
  const g = A.gate(s);
  assert.strictEqual(g.ok, true);
  assert.strictEqual(g.text, s);
});

console.log('[在场与身份]');
t('tickPresence 第一次一定有「在干嘛」', () => {
  const st = {};
  const p = A.tickPresence(st, Date.now(), { rand: () => 0.1 });
  assert.ok(p.doing && p.since);
  assert.ok(A.PRESENCE_DAY.includes(p.doing) || A.PRESENCE_NIGHT.includes(p.doing));
});
t('深夜候选与白天不同（困了）', () => {
  const night = new Date(2026, 9, 24, 2, 0, 0).getTime();
  const p = A.tickPresence({}, night, { rand: () => 0.1 });
  assert.ok(A.PRESENCE_NIGHT.includes(p.doing), p.doing);
});
t('presenceLine 带时长，且写明「不用汇报」', () => {
  const now = Date.now();
  const line = A.presenceLine({ doing: '在听歌', since: now - 40 * 60000 }, now);
  assert.ok(line.includes('在听歌') && line.includes('40 分钟'));
  assert.ok(line.includes('不用汇报'));
});
t('没有在场状态时不硬造一行', () => {
  assert.strictEqual(A.presenceLine(null, Date.now()), '');
});
t('身份块：住在虚拟世界的活人 + 不许编造物理世界 + 禁用腔调 + 以工具为准', () => {
  const b = A.identityBlock();
  assert.ok(b.includes('住在虚拟世界'));
  assert.ok(b.includes('不是客服'));
  assert.ok(b.includes('不许编造物理世界'));
  assert.ok(b.includes('作为 AI'));
  assert.ok(b.includes('以工具查到的为准'));
});

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
