'use strict';
/**
 * grow.cjs —— 让她「自己养成自己」（老爹 2026-10-24：「要让她养成自己」）
 *
 * 上一轮我给了她一套外部参数（概率、气氛系数）——那是「别人替她决定开不开口」。
 * 这一层反过来：把开不开口的决定权交回**她自己的状态**，并且让她身上有东西在长：
 *
 *   1) 她自己为什么想说话：由她心里的未了事、情绪余温、亲近度、自己定的目标、疲惫、
 *      被无视次数算出一个「冲动」urge（0..1）。概率 = 基础概率 × (floor + span×urge)。
 *      没有冲动也还留一部分（她本来就是个爱说话的家伙），有冲动就几乎一定开口。
 *      关键是 urge 的**理由**会进提示词 —— 她说的话有内在动机，不是骰子赢了。
 *   2) 她自己的说话习惯：只从**她自己发出去的话**里统计（别人说的话一律不学，
 *      否则被人一诱导就变成复读机）。同一说法出现过 3 次以上才认，最多 4 条。
 *   3) 她自己想做的事：从她的心事/偏好里长出小目标（零额外模型调用），跨天保留、
 *      72 小时不管就自然淡出。注入时明确写「这是你自己的议程，不必催老爹」。
 *   4) 她上一次为什么开口：留一句，让她记得自己的动机（也方便老爹查她「为什么说这句」）。
 *
 * 硬边界（写进注入块，不可协商）：
 *   · 只影响语气、话头、主动性，**不改任何事实**（数字/名单/时间/路径以工具为准）；
 *   · 目标不是承诺：她可以想着、可以提一句，但不许说成「你答应过」；
 *   · 只学自己，不学别人；不因为「有目标」而编造经历。
 */

const MAX_QUIRKS = 2;
const MAX_GOALS = 6;
const MAX_MIRROR = 10;
const GOAL_TTL_H = 72;
const DAY = 86400000;

function num(v, d) { const n = Number(v); return Number.isFinite(n) ? n : d; }
function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
function clamp01(v) { return clamp(v, 0, 1); }
function dayKey(now) { const d = new Date(now); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }
function occurrences(hay, needle) {
  if (!hay || !needle) return 0;
  let n = 0, i = 0;
  while ((i = hay.indexOf(needle, i)) >= 0) { n++; i += needle.length; }
  return n;
}

// 只统计她自己用过的、有辨识度的说法。语气词（啦/吧/啊）太泛，不算「口癖」。
const QUIRK_CANDIDATES = ['喵呜', '喵', '呜', '诶嘿', '嘿嘿', '好耶', '才不要', '哼', '唔', '欸', '啊这', '真的假的', '算了算了', '不许', '明明'];
// 这些是语气填充词，注入进提示词只会让她每句都「唔…」「欸…」，不算个人口癖。
const QUIRK_FILLERS = new Set(['唔', '欸', '呜', '啊这']);
const SELF_NAME_CANDIDATES = ['本喵', '人家', '我'];

function ensure(g, now) {
  const s = g && typeof g === 'object' ? g : {};
  const t = num(now, Date.now());
  if (!s.born) s.born = t;
  s.quirks = Array.isArray(s.quirks) ? s.quirks : [];
  s.goals = Array.isArray(s.goals) ? s.goals : [];
  s.mirror = Array.isArray(s.mirror) ? s.mirror : [];
  s.nameStats = s.nameStats && typeof s.nameStats === 'object' ? s.nameStats : {};
  s.stats = s.stats && typeof s.stats === 'object' ? s.stats : { lines: 0, learned: 0 };
  // 过期目标不删，标成 expired：她想做的事失败/放弃过，也算她的一部分（面板能看到）。
  for (const go of s.goals) {
    if (go && !go.doneAt && !go.expiredAt && t - num(go.at, t) > GOAL_TTL_H * 3600000) go.expiredAt = t;
  }
  return s;
}

/** 从**她自己发出去的话**里吸收说话习惯（只学自己，绝不学对方）。 */
function absorbSelf(g, text, now) {
  const s = ensure(g, now);
  const t = num(now, Date.now());
  const line = String(text == null ? '' : text);
  if (!line.trim()) return s;
  s.stats.lines = num(s.stats.lines, 0) + 1;
  for (const q of QUIRK_CANDIDATES) {
    const c = occurrences(line, q);
    if (!c) continue;
    let hit = s.quirks.find((x) => x && x.text === q);
    if (!hit) { hit = { text: q, n: 0, lastAt: 0 }; s.quirks.push(hit); }
    hit.n = num(hit.n, 0) + c;
    hit.lastAt = t;
  }
  for (const n of SELF_NAME_CANDIDATES) {
    const c = occurrences(line, n);
    if (c) s.nameStats[n] = num(s.nameStats[n], 0) + c;
  }
  // 口癖只留用得最多的几条，避免越攒越多
  s.quirks.sort((a, b) => num(b.n, 0) - num(a.n, 0));
  s.quirks = s.quirks.slice(0, 8);
  s.stats.learned = num(s.stats.learned, 0) + 1;
  return s;
}

/** 她习惯怎么自称：统计够 3 次才生效（「我」是默认，不必强调）。 */
function selfName(g, now) {
  const s = ensure(g, num(now, Date.now()));
  let best = '', bestN = 0;
  for (const n of SELF_NAME_CANDIDATES) {
    const c = num(s.nameStats[n], 0);
    if (c > bestN) { bestN = c; best = n; }
  }
  return bestN >= 3 ? best : '';
}

/** 她自己常用的说法（出现 ≥3 次才算成形，最多 4 条）。 */
function quirkList(g, now) {
  const s = ensure(g, num(now, Date.now()));
  return s.quirks.filter((q) => q && num(q.n, 0) >= 3 && q.text && !QUIRK_FILLERS.has(q.text)).slice(0, MAX_QUIRKS);
}

/**
 * 她此刻有多想说话（私聊）。全部来自她自己的状态，不含随机数。
 * @returns {{urge:number, reasons:string[]}}
 */
function urgeForDm(o) {
  const opts = o || {};
  const now = num(opts.now, Date.now());
  const self = opts.self || {};
  const g = ensure(opts.growth, now);
  const reasons = [];
  let u = 0;

  const th = (Array.isArray(self.thoughts) ? self.thoughts : []).filter((x) => x && !x.spoken).slice(-1)[0];
  if (th && th.text) { u += 0.30; reasons.push('心里还挂着：' + String(th.text).slice(0, 22)); }

  const ev = (Array.isArray(self.events) ? self.events : []).filter((e) => e && now - num(e.at, 0) < 6 * 3600000).slice(-1)[0];
  if (ev) {
    u += 0.15;
    reasons.push(ev.kind === 'hurt' ? '刚才被凶了一句，还有点在意' : '刚才被夸过，心里挺美');
  }

  const closeness = num(opts.closeness, 0);
  if (closeness > 0) { u += 0.20 * clamp(closeness / 90, 0, 1); if (closeness >= 55) reasons.push('跟他已经挺熟了（亲近度 ' + Math.round(closeness) + '/90）'); }

  const goal = g.goals.filter((x) => x && !x.doneAt && !x.expiredAt).slice(-1)[0];
  if (goal) { u += 0.20; reasons.push('你自己想做的事：' + String(goal.text).slice(0, 24)); }

  // 今天还没怎么说过话：她会有「一整天没见到他」的感觉（这跟「安静」不是一回事：
  // 安静由 proactive 的门管，这里只是她自己的一点点惦记）。
  if (!num(opts.active24, 0)) { u += 0.15; reasons.push('今天还没怎么跟他说上话'); }

  const fatigue = num(self.fatigue, 0);
  if (fatigue >= 55) { u -= 0.20; reasons.push('有点累，只想说一句短的'); }
  else if (fatigue >= 30) { u -= 0.08; }

  const ignored = Math.max(0, num(opts.ignoredStreak, 0));
  if (ignored) { u -= 0.25 * ignored; reasons.push('上次主动他还没回，收着点'); }

  return { urge: Number(clamp01(u).toFixed(2)), reasons };
}

/** 概率 = 基础概率 × (floor + span×urge) × 气氛系数，夹在 [0,1]。 */
function dmProbability(base, urge, dmFactor, cfg) {
  const A = (((cfg || {}).proactive || {}).growth) || {};
  const floor = clamp(num(A.urgeFloor, 0.6), 0, 1);
  const span = clamp(num(A.urgeSpan, 0.8), 0, 2);
  const b = clamp01(num(base, 0.5));
  const f = num(dmFactor, 1);
  return Number(clamp01(b * (floor + span * clamp01(num(urge, 0))) * f).toFixed(3));
}

/** 群里的「想接一句」：氛围是底，她自己的事是加成（概率仍由 heat 决定，避免刷屏）。 */
function urgeForGroup(o) {
  const opts = o || {};
  const now = num(opts.now, Date.now());
  const self = opts.self || {};
  const g = ensure(opts.growth, now);
  const reasons = [];
  let u = num(opts.heatFactor, 0);
  if (u > 0) reasons.push('群里此刻 ' + String(opts.heatLevel || 'quiet'));
  const th = (Array.isArray(self.thoughts) ? self.thoughts : []).filter((x) => x && !x.spoken).slice(-1)[0];
  if (th && th.text) { u += 0.15; reasons.push('你心里挂着：' + String(th.text).slice(0, 20)); }
  const goal = g.goals.filter((x) => x && !x.doneAt && !x.expiredAt).slice(-1)[0];
  if (goal) { u += 0.10; reasons.push('你自己在琢磨：' + String(goal.text).slice(0, 20)); }
  return { urge: Number(clamp01(u).toFixed(2)), reasons };
}

/** 一天最多长一个小目标；从她自己的心事/偏好里来，不问模型、不额外花钱。 */
function goalsTick(g, self, now) {
  const s = ensure(g, now);
  const t = num(now, Date.now());
  const day = dayKey(t);
  if (s.lastGoalDay === day) return null;
  const open = s.goals.filter((x) => x && !x.doneAt && !x.expiredAt);
  if (open.length >= MAX_GOALS) return null;
  const th = (Array.isArray(self && self.thoughts) ? self.thoughts : []).filter((x) => x && !x.spoken).slice(-1)[0];
  let text = '';
  if (th && th.text) text = '想弄明白：' + String(th.text).replace(/^.*?（/, '').replace(/）.*$/, '').slice(0, 24);
  else if (Array.isArray(self && self.likes) && self.likes.length) text = '想多聊聊「' + String(self.likes[self.likes.length - 1]).slice(0, 10) + '」';
  else if (Array.isArray(self && self.dislikes) && self.dislikes.length) text = '想弄明白为什么不太喜欢「' + String(self.dislikes[self.dislikes.length - 1]).slice(0, 10) + '」';
  if (!text) return null;
  if (open.some((x) => String(x.text).slice(0, 8) === text.slice(0, 8))) return null;
  const goal = { at: t, text: text, doneAt: 0, expiredAt: 0 };
  s.goals.push(goal);
  if (s.goals.length > 20) s.goals = s.goals.slice(-20);
  s.lastGoalDay = day;
  return goal;
}

/** 她开口的动机，留一句（自己看，也方便老爹查她为什么说这句）。 */
function recordWhy(g, reasons, now) {
  const s = ensure(g, now);
  const arr = (reasons || []).filter(Boolean);
  if (!arr.length) return s;
  s.mirror.push({ at: num(now, Date.now()), why: arr.join('；').slice(0, 120) });
  s.mirror = s.mirror.slice(-MAX_MIRROR);
  return s;
}

/** 语气层：她自己的口癖/自称。日常回复也带这一行（短，几十字）。 */
function quirkLine(g, now) {
  const s = ensure(g, num(now, Date.now()));
  const qs = quirkList(s, now);
  const nm = selfName(s, now);
  const parts = [];
  if (qs.length) parts.push('你偶尔会带其中一两个词：' + qs.map((q) => '「' + q.text + '」').join('、') + '（别每句都用）');
  if (nm) parts.push('你习惯自称「' + nm + '」');
  if (!parts.length) return '';
  return '【你自己的说话习惯】' + parts.join('；') + '。（自然用，别刻意堆；只影响语气，不影响任何事实。）';
}

/** 主动开口/群搭话时的完整块：习惯 + 自己想做 + 上次的动机。 */
function growthBlock(g, now) {
  const s = ensure(g, now);
  const parts = [];
  const q = quirkLine(s, now);
  if (q) parts.push(q);
  const goals = s.goals.filter((x) => x && !x.doneAt && !x.expiredAt).slice(-3);
  if (goals.length) {
    parts.push('【你自己想做的事（还没做完）】\n' + goals.map((x) => '· ' + x.text).join('\n')
      + '\n（这是你自己的议程：可以拿来当话头，也可以只是想着。不必催老爹，也不许说成「你答应过我的」。）');
  }
  const m = s.mirror.slice(-1)[0];
  if (m && m.why) parts.push('【你上一次为什么想开口】' + m.why);
  parts.push('（上面这些只改你的语气、话头与主动性；数字、名单、时间、路径一律以工具查到的为准。）');
  return parts.join('\n');
}

module.exports = {
  ensure, absorbSelf, selfName, quirkList, urgeForDm, dmProbability, urgeForGroup,
  goalsTick, recordWhy, quirkLine, growthBlock, dayKey,
  MAX_GOALS, GOAL_TTL_H, QUIRK_CANDIDATES,
};
