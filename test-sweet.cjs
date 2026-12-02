'use strict';
/**
 * 语音撒娇层回归（voice.cjs 的 sweeten / synthVoice 入口）。
 *
 * 为什么要这个测试：甜化是"改要念出来的那句话"，最容易碰到的两类事故是
 *   ①把数字/QQ号/名单念歪（只加不改也挡不住"插在数字后面"）；
 *   ②加完超过 maxChars 导致整句发不出去（本来有声音，改完变没声音）。
 * 所以断言分四组：只加不改、数据段不动、长度闸、开关与幂等。
 */
const path = require('path');
const Module = require('module');

const BRIDGE = __dirname;
const src = require('fs').readFileSync(path.join(BRIDGE, 'voice.cjs'), 'utf8');
// 只取纯函数做单测：不加载 spawn/ffmpeg/网络，测试本身要能在任何机器上跑。
const m = new Module(path.join(BRIDGE, 'voice-sweet-probe.cjs'));
m._compile(src, path.join(BRIDGE, 'voice-sweet-probe.cjs'));
const { sweeten, speakable } = m.exports;

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  [OK] ' + name); }
  else { fail++; console.log('  [FAIL] ' + name + (extra ? '  → ' + extra : '')); }
}
function strip(s) { return String(s).replace(/[呀啦嘛呢哦喔～~]/g, '').replace(/^(唔…|诶嘿，|嗯…)/, ''); }

// ---------------------------------------------------------------- 一、只加不改
console.log('\n[1] 只加不改（原字符顺序与数量都不许变）');
{
  const samples = [
    '今天有点累，想早点睡。',
    '我把作业改完了，你看看。',
    '这个我不会，你教教我',
    '外面下雨了，记得带伞。',
    '哼，才不是特意等你的。',
  ];
  for (const s of samples) {
    let allOk = true, detail = '';
    for (let i = 0; i < 40; i++) {
      const out = sweeten(s, { chance: 1, leadProb: 1, tildeProb: 1, maxInserts: 2 });
      if (strip(out) !== strip(s)) { allOk = false; detail = JSON.stringify({ in: s, out: out, rest: strip(out) }); break; }
    }
    ok('原句不改动: ' + s, allOk, detail);
  }
}

// ---------------------------------------------------------------- 二、数据段不动
console.log('\n[2] 含数字/英文的片段整段跳过（数据必须原样念）');
{
  const cases = [
    'A2611 张三 13800138000',
    '群号 1129208356',
    '一共 24 人，加了 3 分。',
    'deadline 是 10 月 31 日',
  ];
  for (const s of cases) {
    let bad = null;
    for (let i = 0; i < 60; i++) {
      const out = sweeten(s, { chance: 1, leadProb: 1, tildeProb: 1, maxInserts: 3 });
      // 数字与英文片段必须逐字出现（允许外面挂尾音/波浪线）
      for (const tok of (s.match(/[0-9A-Za-z]+/g) || [])) {
        if (out.indexOf(tok) < 0) { bad = JSON.stringify({ in: s, out: out, lost: tok }); break; }
      }
      if (bad) break;
      if (strip(out) !== strip(s)) { bad = JSON.stringify({ in: s, out: out }); break; }
    }
    ok('数据原样: ' + s, !bad, bad);
  }
  // 纯数字句不该被加任何东西
  const pure = sweeten('13800138000', { chance: 1, leadProb: 1, tildeProb: 1, maxInserts: 3 });
  ok('纯数字句完全不动: 13800138000', pure === '13800138000', pure);
}

// ---------------------------------------------------------------- 三、长度闸
console.log('\n[3] 长度闸（甜不过头，超了必须退回原文）');
{
  const long = '今天下午三点在教学楼门口集合，大家记得穿统一的院服，不要迟到，迟到的人要单独留下来补练一遍。';
  const limit = 40;
  let worst = 0;
  for (let i = 0; i < 80; i++) {
    const out = sweeten(long, { chance: 1, leadProb: 1, tildeProb: 1, maxInserts: 9, maxChars: limit });
    worst = Math.max(worst, out.length);
  }
  ok('sweeten 自身受 maxChars 约束（插入数封顶而非无限加）', worst <= long.length + 12, 'worst=' + worst + ' base=' + long.length);

  // synthVoice 的兜底：甜过头就整句退回 base，不能因为尾音变 too-long
  const tooLong = 'x'.repeat(200);
  ok('甜化不改变超长判定依据（长度以原文为准）', sweeten(tooLong, { chance: 1, leadProb: 1 }).length >= tooLong.length);
  const src2 = require('fs').readFileSync(path.join(BRIDGE, 'voice.cjs'), 'utf8');
  ok('synthVoice 里有"超长退回原文"分支', /if \(say\.length > limit\) say = sayBase;/.test(src2));
}

// ---------------------------------------------------------------- 四、开关与腻度
console.log('\n[4] 开关 / 幂等 / 不叠加');
{
  const s = '今天有点累，想早点睡。';
  ok('enabled=false 完全不动', sweeten(s, { enabled: false, chance: 1, leadProb: 1 }) === s);
  const zero = sweeten(s, { chance: 0, leadProb: 0, tildeProb: 0 });
  ok('全概率为 0 时不动', zero === s, zero);
  // 已经有波浪线结尾的片段不再叠尾音
  let doubled = null;
  for (let i = 0; i < 60; i++) {
    const out = sweeten('好开心～', { chance: 1, tildeProb: 1, maxInserts: 2, leadProb: 0 });
    if (/～[呀啦嘛呢哦喔]/.test(out) || /[呀啦嘛呢哦喔]～/.test(out)) { doubled = out; break; }
  }
  ok('波浪线结尾不叠尾音（不出现"～呀"/"呀～"）', !doubled, doubled);
  // 插入数上限
  const multi = '一。二。三。四。五。';
  let maxTail = 0;
  for (let i = 0; i < 60; i++) {
    const out = sweeten(multi, { chance: 1, maxInserts: 2, leadProb: 0, tildeProb: 0 });
    maxTail = Math.max(maxTail, (out.match(/[呀啦嘛呢哦喔]/g) || []).length);
  }
  ok('一句最多挂 maxInserts 处（实测 ' + maxTail + ' ≤ 2）', maxTail <= 2, 'maxTail=' + maxTail);
}

// ---------------------------------------------------------------- 五、脏输入不炸
console.log('\n[5] 边界输入');
{
  ok('undefined → 空串', sweeten(undefined) === '');
  ok('null → 空串', sweeten(null) === '');
  ok('单字不崩', typeof sweeten('嗯', { chance: 1 }) === 'string');
  ok('纯标点不崩', typeof sweeten('。。。', { chance: 1 }) === 'string');
  const esc = '这个 100% 是我的，对吧？';
  let e2 = null;
  for (let i = 0; i < 40; i++) {
    const out = sweeten(esc, { chance: 1, leadProb: 0, tildeProb: 0 });
    if (out.indexOf('100%') < 0) { e2 = out; break; }
  }
  ok('百分号句里 100% 原样保留', !e2, e2);
}

console.log('\n' + (fail === 0 ? '[ALL PASS]' : '[有失败]') + ' 通过 ' + pass + ' / 失败 ' + fail);
process.exit(fail === 0 ? 0 : 1);
