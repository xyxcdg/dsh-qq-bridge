#!/usr/bin/env node
'use strict';
/**
 * 说话链路自检 —— 一条命令跑完所有验收。
 *
 *   node plugins/speech/selftest.cjs            # 全量自检（必须 PASS）
 *   node plugins/speech/selftest.cjs --bench    # 额外打印节奏分布
 *   node plugins/speech/selftest.cjs --migrate  # 把旧键（bubbleSplit/rhythm/aliveness）搬进 chatStyle.speech
 *   node plugins/speech/selftest.cjs --json     # 机器可读
 *
 * 退出码：0 全绿；非 0 有红项（失败项逐条打印）。
 */

const fs = require('fs');
const path = require('path');
const SPEECH = require('./index.js');
const CFGC = require('./config.js');

const ROOT = path.resolve(__dirname, '..', '..');
const CFG_PATH = path.join(ROOT, 'bridge.config.json');
const args = process.argv.slice(2);
const bench = args.includes('--bench');
const wantJson = args.includes('--json');

const results = [];
function check(name, fn) {
  try {
    const r = fn();
    if (r === false) throw new Error('返回 false');
    results.push({ name, ok: true });
  } catch (e) {
    results.push({ name, ok: false, err: e && e.message });
  }
}
function eq(actual, expect, what) {
  if (actual !== expect) throw new Error(`${what || '值'} 期望 ${JSON.stringify(expect)}，实际 ${JSON.stringify(actual)}`);
}
function inRange(v, lo, hi, what) {
  if (!(v >= lo && v <= hi)) throw new Error(`${what || '值'} ${v} 不在 [${lo}, ${hi}]`);
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg || '断言失败');
}

// ---------------------------------------------------------------- --migrate
if (args.includes('--migrate')) {
  const raw = fs.readFileSync(CFG_PATH, 'utf8').replace(/^\uFEFF/, '');
  const root = JSON.parse(raw);
  const before = CFGC.normalize(root);
  const migrated = CFGC.migrate(root);
  fs.writeFileSync(CFG_PATH + '.bak-speech-' + Date.now(), raw, 'utf8');
  fs.writeFileSync(CFG_PATH, JSON.stringify(migrated, null, 2), 'utf8');

  // node 回读 + 行为等价（迁移前后归一化结果必须一致）
  const back = JSON.parse(fs.readFileSync(CFG_PATH, 'utf8'));
  const after = CFGC.normalize(back);
  const same = JSON.stringify({ ...before, source: 0 }) === JSON.stringify({ ...after, source: 0 });
  console.log('MIGRATE ' + (same ? 'OK（迁移前后归一化结果一致）' : '差异！迁移前后不一致，请检查'));
  console.log('  source: ' + before.source + ' → ' + after.source);
  console.log('  format: ' + JSON.stringify(after.format));
  console.log('  rhythm: ' + JSON.stringify({ enabled: after.rhythm.enabled, gapMaxMs: after.rhythm.gapMaxMs }));
  console.log('  gate: ' + JSON.stringify(after.gate));
  process.exit(same ? 0 : 1);
}

// ---------------------------------------------------------------- 载入真配置
const rawCfg = fs.readFileSync(CFG_PATH, 'utf8').replace(/^\uFEFF/, '');
const root = JSON.parse(rawCfg);          // 唯一判据：node 能解析
SPEECH.configure(root);
const st = SPEECH.status();

// ---------------------------------------------------------------- 1. 配置
check('配置能归一化且标出来源', () => {
  assert(st && st.format && st.rhythm && st.gate, '归一化结果缺字段');
  assert(st.source === 'chatStyle.speech' || st.source === 'legacy', 'source 异常: ' + st.source);
});
check('排版参数落在合理区间', () => {
  inRange(st.format.maxBubbles, 1, 8, 'maxBubbles');
  inRange(st.format.maxBubbleChars, 20, 400, 'maxBubbleChars');
  inRange(st.format.minTotalChars, 0, 100, 'minTotalChars');
});
check('节奏参数落在合理区间', () => {
  inRange(st.rhythm.typeMsPerChar, 10, 400, 'typeMsPerChar');
  inRange(st.rhythm.gapMinMs, 0, st.rhythm.gapMaxMs, 'gapMinMs');
  inRange(st.rhythm.gapMaxMs, 500, 30000, 'gapMaxMs');
});

// ---------------------------------------------------------------- 2. 排版
check('一句话只发一条', () => {
  eq(SPEECH.bubbles('在的呀～').length, 1);
});
check('三句话拆三条且一字不改', () => {
  const t = '三点半集合。穿校服外面套工友服。记得带学生证。';
  const b = SPEECH.bubbles(t);
  eq(b.length, 3, '条数');
  eq(b.join(''), t, '拼回去');
});
check('学号名单不拆（A2611 张伟 这种）', () => {
  const t = 'A2611 张伟\nA2612 李娜\nA2621 王强\nA2622 陈静';
  eq(SPEECH.bubbles(t).length, 1, '条数');
});
check('序号名单不拆', () => {
  eq(SPEECH.bubbles('1. 张伟\n2. 李娜\n3. 王强').length, 1, '条数');
});
check('短行清单不拆', () => {
  eq(SPEECH.bubbles('张伟\n李娜\n王强\n陈静').length, 1, '条数');
});
check('超长单条按上限切且不丢字', () => {
  const t = '嗯'.repeat(1200);
  const b = SPEECH.bubbles(t);
  assert(b.length >= 2, '应被切成多条');
  eq(b.join('').length, 1200, '总字数');
});
check('空文本给占位而不是空消息', () => {
  const b = SPEECH.bubbles('');
  assert(b.length === 1 && b[0].length > 0, '空文本应给占位');
});
check('条数不超过 maxBubbles', () => {
  const t = Array.from({ length: 30 }, (_, i) => '这是第' + (i + 1) + '句话。').join('');
  assert(SPEECH.bubbles(t).length <= st.format.maxBubbles, '超过上限');
});

// ---------------------------------------------------------------- 3. 节奏
check('开口前会等（不秒回）', () => {
  const v = SPEECH.opening('今天下午那个会在哪开呀');
  inRange(v, 200, st.rhythm.openMaxMs + 1, 'opening');
});
check('问得越长想得越久', () => {
  const a = SPEECH.opening('在？');
  const b = SPEECH.opening('我想问一下明天闭幕式方阵的集合时间还有要穿什么衣服之前群里说的我没太看清');
  assert(b > a, `长问 ${b}ms 应该 > 短问 ${a}ms`);
});
check('条与条间隔在区间内', () => {
  for (let i = 0; i < 50; i++) {
    const v = SPEECH.gap('这是一条十二个字左右的消息');
    inRange(v, st.rhythm.gapMinMs, st.rhythm.gapMaxMs, 'gap');
  }
});
check('长句间隔比短句久', () => {
  const short = SPEECH.gap('在的');
  const long = SPEECH.gap('出来了，A2611 张伟、A2612 李娜、A2621 王强，一共三个人都进群了');
  assert(long > short, `长句 ${long}ms 应 > 短句 ${short}ms`);
});
check('关掉节奏就回到固定间隔', () => {
  SPEECH.configure({ chatStyle: { speech: { ...st, enabled: true, rhythm: { ...st.rhythm, enabled: false } } } });
  eq(SPEECH.opening('随便说点啥'), 0, 'opening');
  eq(SPEECH.gap('随便说点啥'), st.format.gapMs, 'gap 应回落 gapMs');
  SPEECH.configure(root);   // 还原
});

// ---------------------------------------------------------------- 4. AI 味门
check('含数字/名单的回复不被改写', () => {
  const t = 'A2611 张伟 13700000000，明天 15:30 在体育馆东门集合。';
  const g = SPEECH.gate(t);
  assert(g.text.includes('13700000000'), '电话丢了');
  assert(g.text.includes('15:30'), '时间丢了');
  assert(g.text.includes('A2611'), '学号丢了');
});
check('门关掉时原样返回', () => {
  SPEECH.configure({ chatStyle: { speech: { ...st, gate: { enabled: false } } } });
  const t = '好的，希望对您有帮助！';
  eq(SPEECH.gate(t).text, t, '文本');
  eq(SPEECH.identityBlock(), '', '身份块应关');
  SPEECH.configure(root);
});
check('AI 味能闻出来（只闻不拦）', () => {
  const sm = SPEECH.aiSmell('好的，希望对您有帮助！另外请注意以下几点：');
  assert(sm && typeof sm.score === 'number', 'aiSmell 应返回 {score, flags, aiLike}');
  assert(sm.aiLike === true, 'score=' + sm.score + ' 应判为像 AI');
  assert(Array.isArray(sm.flags) && sm.flags.length > 0, '应命中至少一个标签');
  // 干净的人话不该被判 AI
  const clean = SPEECH.aiSmell('三点半东门集合，记得带学生证');
  assert(clean && clean.aiLike === false, '正常通知被误判成 AI');
});
check('身份块开着有内容', () => {
  SPEECH.configure(root);
  const b = SPEECH.identityBlock();
  assert(b && b.length > 20, '身份块为空');
});

// ---------------------------------------------------------------- 5. 附加物
check('附加物参数可读', () => {
  const e = SPEECH.extras();
  inRange(e.midStickerChance, 0, 1, 'midStickerChance');
  inRange(e.endStickerProbability, 0, 1, 'endStickerProbability');
});

// ---------------------------------------------------------------- 5b. 搜索 & 表情（统一访问口）
check('搜索偏好读得到（ask 当场查 / browse 闲时看）', () => {
  const sp = SPEECH.searchPrefs();
  assert(typeof sp.ask.enabled === 'boolean', 'ask.enabled 缺失');
  inRange(sp.ask.maxItems, 1, 20, 'ask.maxItems');
  inRange(sp.ask.timeoutMs, 1000, 60000, 'ask.timeoutMs');
  assert(typeof sp.browse.enabled === 'boolean', 'browse.enabled 缺失');
  inRange(sp.browse.everyTicks, 1, 100, 'browse.everyTicks');
  inRange(sp.browse.fromHour, 0, 24, 'browse.fromHour');
});
check('表情策略读得到且概率合法', () => {
  const s2 = SPEECH.stickerPrefs();
  inRange(s2.endProbability, 0, 1, 'endProbability');
  inRange(s2.midChance, 0, 1, 'midChance');
  inRange(s2.avoidRecent, 0, 100, 'avoidRecent');
  assert(s2.dir && s2.dir.length > 0, '表情目录为空');
});

// ---------------------------------------------------------------- 6. 人格注入（promptCard）
check('人格注入块能拼出来且含人格卡', () => {
  const s = {
    self: { born: Date.now() - 8 * 86400000, turns: 10, relations: {} },
    moods: {}, grievances: {}, body: {}, presence: {}, growth: {},
  };
  const r = SPEECH.promptCard({
    state: s, chKey: 'group:1', addr: '老爹',
    chatCfg: {}, styleCfg: {}, lastReplyText: '上次说的那句话',
    chLine: '【渠道】群 1\n',
  });
  assert(typeof r.text === 'string' && r.text.length > 200, '拼出来太短');
  assert(/大肥鱼/.test(r.text), 'persona.md 的人格卡没进来');
  assert(!r.text.includes('{ADDR}'), '{ADDR} 没被替换');
  assert(r.text.includes('老爹'), '称呼没替换成老爹');
  assert(r.parts.card > 100, '人格卡段太短：' + r.parts.card);
  assert(r.parts.talk === 0 || r.parts.talk > 0, 'parts.talk 缺失');
});
check('人格注入只读 state（不改关键字段）', () => {
  const s = { self: { relations: {}, turns: 7 }, moods: {}, grievances: {}, body: {}, presence: {}, growth: {}, tasks: 123 };
  const before = s.tasks + '|' + s.self.turns;
  SPEECH.promptCard({ state: s, chKey: 'private:1', addr: '姐姐', chatCfg: {} });
  assert(before === (s.tasks + '|' + s.self.turns), 'state 被改动了');
});
check('关掉门时身份块不进提示词', () => {
  const s = { self: { relations: {} }, moods: {}, grievances: {}, body: {}, presence: {}, growth: {} };
  const saved = JSON.parse(JSON.stringify(st));
  SPEECH.configure({ chatStyle: { speech: { ...saved, gate: { enabled: false } } } });
  const r = SPEECH.promptCard({ state: s, chKey: 'x', addr: '老爹', chatCfg: {} });
  assert(r.parts.alive === 0, '门关了身份块还在：' + r.parts.alive);
  SPEECH.configure(root);
});

// ---------------------------------------------------------------- 6. bench
if (bench) {
  const pct = (a) => {
    const s = a.slice().sort((x, y) => x - y);
    return { min: s[0], p50: s[Math.floor(s.length / 2)], p90: s[Math.floor(s.length * 0.9)], max: s[s.length - 1] };
  };
  console.log('\n===== 节奏分布（每项 300 抽样）=====');
  const scenes = [
    ['短问「在？」', '在？', '在的呀'],
    ['普通问句', '今天下午那个会在哪开呀', '在四食堂二楼，三点开始'],
    ['长问题', '我想问一下明天闭幕式方阵的集合时间还有要穿什么衣服之前群里说的我没太看清', '三点半在体育馆东门集合'],
    ['长回答（会卡壳）', '名单出来了吗', '出来了，A2611 张伟、A2612 李娜、A2621 王强、A2622 陈静，一共四个人都进群了'],
  ];
  for (const [k, heard, prev] of scenes) {
    const o = [], g = [];
    for (let i = 0; i < 300; i++) { o.push(SPEECH.opening(heard)); g.push(SPEECH.gap(prev)); }
    const a = pct(o), b = pct(g);
    console.log(`【${k}】开口 ${a.min}~${a.max}ms(p50 ${a.p50})  条间 ${b.min}~${b.max}ms(p50 ${b.p50})`);
  }
  const hand = [];
  for (let i = 0; i < 300; i++) {
    hand.push(SPEECH.opening('今天下午那个会在哪开呀') + SPEECH.gap('在四食堂二楼，三点开始') + SPEECH.gap('记得带学生证'));
  }
  const h = pct(hand);
  console.log(`【到手感】12 字问 + 回 3 条：${h.min}~${h.max}ms(p50 ${h.p50})`);
  console.log('（旧行为：立刻回 + 每条固定 ' + st.format.gapMs + 'ms ≈ 1300ms）');
}

// ---------------------------------------------------------------- 汇总
const pass = results.filter((r) => r.ok).length;
const fail = results.filter((r) => !r.ok);

if (wantJson) {
  console.log(JSON.stringify({ pass, total: results.length, fail, status: st }, null, 2));
} else {
  console.log('\n===== 说话链路自检 =====');
  console.log('配置来源: ' + st.source + ' | 排版 ' + st.format.maxBubbles + '条/' + st.format.maxBubbleChars + '字 | 节奏 ' + (st.rhythm.enabled ? 'on(gapMax ' + st.rhythm.gapMaxMs + 'ms)' : 'off') + ' | 门 ' + (st.gate.enabled ? 'on' : 'off'));
  for (const r of results) {
    console.log('  [' + (r.ok ? 'OK  ' : 'FAIL') + '] ' + r.name + (r.ok ? '' : ' → ' + r.err));
  }
  console.log('\n' + (fail.length ? 'FAIL - ' + fail.length + ' / ' + results.length : 'PASS - ' + pass + ' checks'));
}
process.exit(fail.length ? 1 : 0);
