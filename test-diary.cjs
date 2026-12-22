'use strict';
/**
 * test-diary.cjs —— 她写日记的两道闸（2026-10-30）
 *  ① clean：什么算「能落盘的日记」（AI 腔/条目体/超长/裸号码/路径 全拒；本喵→我）
 *  ② material：素材只能来自 state，且**号码先脱敏**（日记不该对着一串号码写心事）
 * 不联网：模型那一段靠 diary.cjs 的 compose()，这里只钉纯函数，避免回归依赖网关。
 */
const path = require('path');
const D = require('./diary.cjs');

let bad = 0;
const ok = (name, cond, extra) => {
  if (cond) console.log('[OK] ' + name);
  else { console.log('[FAIL] ' + name + (extra ? ' :: ' + extra : '')); bad++; }
};

// ---------- clean：该过的过
const good = '屋里走来走去，没什么事，身上冷，也不太舒服。第一位老朋友好几天没出现了，不知道怎么样了。';
ok('正常日记能过', D.clean(good) === good, JSON.stringify(D.clean(good)));
ok('去掉「日记：」前缀', D.clean('日记：今天有点累，但还想笑。') === '今天有点累，但还想笑。', JSON.stringify(D.clean('日记：今天有点累，但还想笑。')));
ok('去掉整段外包的引号', D.clean('「今天有点累，想趴一会儿。」') === '今天有点累，想趴一会儿。');
ok('本喵 → 我（日记不自称本喵）', !/本喵/.test(String(D.clean('本喵今天有点困，本喵想睡了。'))));

// ---------- clean：该拒的拒
const rej = [
  ['太短（没写出来）', '好。'],
  ['超长（跑题）', '我'.repeat(220)],
  ['AI 腔', '作为AI，我今天学到了很多，希望对你有帮助。'],
  ['总结腔', '总的来说，今天过得很充实。'],
  ['条目体', '1、起床。2、吃饭。'],
  ['markdown', '**今天**很累 ## 日记'],
  ['报告体', '今天发生了很多事，心情：sulky'],
  ['裸 QQ 号', '第一位老朋友 2889328590 很久没来了。'],
  ['裸长数字', '我数了 1234567 次。'],
  ['本地路径泄露', '我看了一眼 D:\\qq-bridge\\state.json。'],
  ['内网地址', '网关在 127.0.0.1 上。'],
];
for (const [name, text] of rej) ok('拒绝：' + name, D.clean(text) === null, JSON.stringify(D.clean(text)));

// ---------- material：只来自 state + 号码脱敏
const now = Date.now();
const DAY = 86400000;
const state = {
  masterQQ: '3384853894',
  body: { cold: 40, sick: 48, curious: 60 },
  presence: { doing: '在屋里走来走去' },
  moods: { 'private:3384853894': { mood: 'sulky' } },
  self: {
    born: now - 9 * DAY,
    diary: [{ day: 'y', text: 'x', at: now - DAY }],
    events: [{ at: now - 1000, kind: 'praise', text: '大肥鱼你真可爱' }],
    thoughts: [{ at: now - 900, kind: 'worry', text: '2889328590 已经 7 天没出现了，不知道怎么样' }],
    attention: { focus: '我快没token喂你了', at: now - 800 },
    relations: { 'private:2889328590': { msgs: 12, lastAt: now - 700, impression: '小鱼，为什么弄不了' } },
  },
};
const mat = D.material(state, now);
ok('素材含天数与时间', /第 10 天/.test(mat) && /\d{2}:\d{2}/.test(mat), mat.slice(0, 60));
ok('素材含身体读数', /【身体】.*冷 40/.test(mat), mat);
ok('素材含被人夸过的原话', /大肥鱼你真可爱/.test(mat), mat);
ok('素材含最后听到的一句话', /我快没token喂你了/.test(mat), mat);
ok('素材含在场', /在屋里走来走去/.test(mat), mat);
ok('素材含心情', /sulky/.test(mat), mat);
ok('素材里 5 位以上号码被脱敏', !/\d{5,}/.test(mat), mat);
ok('脱敏后仍能区分两个不同的人', /第(一|二)位老朋友/.test(mat), mat);

// ---------- 提示词：号码这条硬规矩必须写死
ok('系统提示里写死「不许出现任何一串号码」', /不许出现任何一串号码/.test(D.SYSTEM), D.SYSTEM.slice(-160));
ok('系统提示里禁条目体/总结', /不写条目体/.test(D.SYSTEM));

console.log(bad ? ('失败 ' + bad + ' 条') : '全部通过');
process.exit(bad ? 1 : 0);
