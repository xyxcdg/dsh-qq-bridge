'use strict';
/**
 * test-diary-e2e.cjs —— 「她写日记」的整条链路（2026-10-30）
 *
 * 需要联网（本机 Magpie 3425），所以不进默认套件，手动跑：node test-diary-e2e.cjs
 *
 * 验的是**串联**，也是这一段最容易出错的地方：
 *   模型写 → clean → pushDiary（加「第 N 天」前缀 + 写 state + 写桌面 txt）→ appendLife（写 life.md）
 *   → 下一轮 selfBlock 里能读到她写的那句 → 当天不会重复写
 */
const fs = require('fs');
const path = require('path');

const DIR = path.join(__dirname, 'tmp', 'diary-e2e');
fs.rmSync(DIR, { recursive: true, force: true });
fs.mkdirSync(DIR, { recursive: true });
process.env.QQ_SELF_LIFE = path.join(DIR, 'life.md');
process.env.QQ_SELF_DIARY = path.join(DIR, 'diary.txt');

const SELF = require('./self.cjs');
const D = require('./diary.cjs');

let bad = 0;
const ok = (name, cond, extra) => {
  if (cond) console.log('[OK] ' + name);
  else { console.log('[FAIL] ' + name + (extra ? ' :: ' + String(extra).slice(0, 300) : '')); bad++; }
};

(async () => {
  const DAY = 86400000;
  const now = Date.now();
  const st = SELF.ensure({}, now - 2 * DAY);
  st.turns = 432;
  st.events = [{ at: now - 1000, kind: 'praise', text: '大肥鱼你真可爱' }];
  st.thoughts = [{ at: now - 900, kind: 'worry', text: '那位老朋友好些天没来了', spoken: false }];
  st.attention = { focus: '早点睡', at: now - 800 };
  st.relations = {
    'private:3384853894': { msgs: 333, lastAt: now - 700, closeness: 90, impression: '对我挺好' },
  };
  const state = {
    self: st,
    masterQQ: '3384853894',
    body: { cold: 40, sick: 45, curious: 60 },
    presence: { doing: '在屋里走来走去' },
    moods: { 'private:3384853894': { mood: 'sulky' } },
  };

  // ① 素材里没有裸号码、有真实字段
  const mat = D.material(state, now);
  ok('素材不含裸号码', !/\d{5,}/.test(mat), mat);

  // ② 模型写
  const body = await D.compose(state, now);
  ok('模型写出了正文（不为 null）', !!body, body);
  ok('正文不像模板（不含「回过 N 次话」）', !/回过\s*\d+\s*次话/.test(String(body)), body);

  // ③ 落盘
  const text = body || SELF.diaryText(st, now, 'sulky');
  const line = SELF.pushDiary(st, now, text, 'sulky', !!body);
  ok('落盘带「第 N 天 — 」前缀', /^第 \d+ 天 — /.test(line), line);
  ok('state.diary 里有这条', (st.diary || []).some((d) => d.text === line), JSON.stringify(st.diary));

  // ④ life.md（bridge 里由 appendLife 写）
  SELF.appendLife(line, now);
  const life = SELF.recentLife(4);
  ok('life.md 追加成功', life.some((l) => l.indexOf(line.slice(0, 20)) >= 0), JSON.stringify(life));

  // ⑤ 桌面 txt（沙箱路径）
  const txt = fs.existsSync(process.env.QQ_SELF_DIARY) ? fs.readFileSync(process.env.QQ_SELF_DIARY, 'utf8') : '';
  ok('桌面 txt 追加成功', txt.indexOf(line.slice(0, 12)) >= 0, txt.slice(0, 160));

  // ⑥ 下一轮自我注入里能看到她写的那句
  const block = String(SELF.selfBlock(st, 'private:3384853894', now + 1000));
  ok('自我注入能看到今天这篇', block.indexOf(line.slice(0, 10)) >= 0, block.slice(-320));

  // ⑦ 当天不会写第二篇
  ok('当天不会重复写', SELF.diaryDoneToday(st, now + 1000) === true);

  console.log('');
  console.log('她写的这一篇：');
  console.log('  ' + line);
  console.log('');
  console.log(bad ? ('失败 ' + bad + ' 条') : '全部通过');
  process.exit(bad ? 1 : 0);
})();
