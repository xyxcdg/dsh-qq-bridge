'use strict';
/**
 * inner-life.cjs —— 「她自己养成自己」的自主内核（2026-10-30）
 *
 * 老爹原话：「我要的是她养成自己的人格和灵魂，甚至是生命，一直以来都是我干预她」
 *
 * 三条硬边界（不可协商）：
 *   1. 只影响语气、话头、主动性、**不改任何事实**（数字/名单/时间/路径以工具为准）；
 *   2. 内容来自她自己的状态（身体七维、关系七维、心事、目标、说话习惯），不含随机数；
 *   3. 全部落盘到 state.json，面板能读、提示词能注入，她自己「活」的痕迹可回读。
 *
 * 每 tick 做的事（全部纯函数式，由调用方保存 state）：
 *   - 推进身体七维（BODY.tick）；
 *   - 推进关系七维（REL.decay/回中）；
 *   - 推进成长（GROW.ensure + 口癖吸收 + 目标自然淡出）；
 *   - 计算「她此刻有多想主动说话」+ 理由（GROW.urgeForDm / urgeForGroup）；
 *   - 把「她自己想做的事/想说的话」落进 state.innerLife，供面板与提示词读取。
 *
 * 零 fs / 零网络 / 零随机数；时间由调用方传入 now。
 */

const BODY = require('./body.cjs');
const REL = require('./relation.cjs');
const GROW = require('./grow.cjs');

const DAY = 86400000;
const HOUR = 3600000;

// 各关系渠道对应的「缺省中性值」：不同渠道回中到不同基点，体现「每段关系不一样」。
const REL_CHANNEL_NEUTRAL = {
  'private:3384853894': { reciprocity: 60, familiarity: 55, trust: 70, boundary: 75, caring: 60, weight: 70, attachment: 75 },
  'default':            { reciprocity: 30, familiarity: 25, trust: 50, boundary: 62, caring: 40, weight: 32, attachment: 30 },
};

function channelNeutral(chKey) {
  return REL_CHANNEL_NEUTRAL[chKey] || REL_CHANNEL_NEUTRAL.default;
}

function ensureInnerLife(st) {
  const s = st && typeof st === 'object' ? st : {};
  if (!s.innerLife || typeof s.innerLife !== 'object') {
    s.innerLife = {
      lastTickAt: 0,
      thoughts: [],
      reasons: [],
      activeGoal: null,
      bodyLine: '',
      relationSummary: {},
      urge: { dm: 0, group:0 },
      lastActiveAt: 0,
    };
  }
  return s.innerLife;
}

/** 把身体七维浓缩成一句面板能看的话。 */
function bodySummary(body) {
  if (!body) return '（身体状态还没开始跑）';
  const parts = [];
  const show = (key, label, v) => {
    const n = Number(v || 0);
    if (n >= 40) parts.push(label + n);
  };
  show('sleepy', '困', body.sleepy);
  show('hungry', '饿', body.hungry);
  show('cold', '冷', body.cold);
  show('hot', '热', body.hot);
  show('sick', '病', body.sick);
  show('pressure', '压', body.pressure);
  show('curious', '好', body.curious);
  if (!parts.length) return '状态还行';
  return '『' + parts.join('、') + '』';
}

function relationSummary(relations, chKey, now) {
  const out = {};
  const keys = Object.keys(relations || {});
  for (const k of keys) {
    const r = relations[k] || {};
    const neu = channelNeutral(k);
    const dims = {};
    for (const d of ['reciprocity', 'familiarity', 'trust', 'boundary', 'caring', 'weight', 'attachment']) {
      dims[d] = Number(r[d] || 0);
    }
    out[k] = {
      closeness: Number(r.closeness || 0),
      impression: r.impression || '',
      lastAt: Number(r.lastAt || 0),
      daysSince: now ? Math.round((now - Number(r.lastAt || 0)) / DAY) : null,
      dims: dims,
      neutral: neu,
    };
  }
  return out;
}

function tick(st, now, ext) {
  const t = Number(now || Date.now());
  const s = st && typeof st === 'object' ? JSON.parse(JSON.stringify(st)) : {};
  const il = ensureInnerLife(s);
  il.lastTickAt = t;

  // ── 1. 身体七维推进 ──
  // 【2026-12-21 修复】以前这里永远只喂 senses/fatigue/lastSeen，不喂真实天气与额度读数，
  // 每 20 分钟一次的内在时钟会把 bridge 刚写进去的「饿=额度、冷热=天气」冲回季节/时间推断。
  // 现在调用方（bridge.js）把当轮真实读数放进 ext.quota / ext.weather 传进来；没传就不带，body.cjs 照旧标 inferred。
  const e = ext && typeof ext === 'object' ? ext : {};
  const ctx = {
    senses: s.perception && s.perception.body ? s.perception.body : null,
    fatigue: Number((s.self || {}).fatigue || 0),
    lastSeen: Number((s.self || {}).lastSeen || 0),
    sleeping: Boolean((s.self || {}).sleeping),
    questions: e.questions != null ? e.questions : 0,
    web: e.web || null,
    ateAt: Number((s.body || {}).lastAteAt || 0),
  };
  if (e.weather && e.weather.ok === true) ctx.weather = e.weather;
  if (e.quota && e.quota.ok === true) ctx.quota = e.quota;
  try {
    s.body = BODY.tick(s.body, t, ctx);
  } catch (_) {}
  il.bodyLine = bodySummary(s.body);

  // ── 2. 关系七维推进（只做回中/衰减，不写入具体数字，具体数字由 REL.update 在收到消息时写） ──
  try {
    const rels = s.self && s.self.relations;
    for (const k of Object.keys(rels || {})) {
      const r = rels[k];
      if (!r) continue;
      const neu = channelNeutral(k);
      for (const d of ['reciprocity', 'familiarity', 'trust', 'boundary', 'caring', 'weight', 'attachment']) {
        const cur = Number(r[d] || neu[d] || 50);
        const target = neu[d] || 50;
        // 半衰期衰减：1 天约相当一个半衰期（relation.cjs 里 HALFLIFE_DAYS 已定义，这里简化再走一次）
        const hl = { reciprocity: 12, familiarity: 30, trust: 10, boundary: 6, caring: 7, weight: 8, attachment: 5 }[d] || 10;
        const days = Math.max(0, (t - Number(r.lastAt || t)) / DAY);
        const moved = target + (cur - target) * Math.pow(0.5, days / hl);
        r[d] = Math.round(clamp01x(moved, 0, 100) * 100) / 100;
      }
    }
  } catch (_) {}
  il.relationSummary = relationSummary(s.self && s.self.relations, null, t);

  // ── 3. 成长推进（口癖吸收、目标淡出） ──
  try {
    s.growth = GROW.ensure(s.growth, t);
    GROW.goalsTick(s.growth, s.self, t); // 天数变了才长新目标
  } catch (_) {}

  // ── 4. 「她此刻有多想主动说话」+ 理由（私聊老爹为主，群里次之） ──
  const dm = tryUrgeDm(s, t);
  const gp = tryUrgeGroup(s, t);
  il.urge = { dm: dm.urge, group: gp.urge, dmReasons: dm.reasons, groupReasons: gp.reasons };

  // ── 5. 把「她自己想做的事」落进 activeGoal ──
  const open = (s.growth && s.growth.goals || []).filter((x) => x && !x.doneAt && !x.expiredAt).slice(-1)[0];
  il.activeGoal = open ? { text: open.text, at: open.at, expired: Boolean(open.expiredAt) } : null;

  // 她上一次「活过」的时间：收到过消息、或主动想开口冲动高
  const lastUser = s.lastUserAt ? Math.max(...Object.values(s.lastUserAt).map(Number)) : 0;
  il.lastActiveAt = Math.max(lastUser, il.lastActiveAt || 0);

  return s;
}

function clamp01x(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

function tryUrgeDm(s, t) {
  try {
    const self = s.self || {};
    const chKey = 'private:3384853894';
    const closeness = (self.relations && self.relations[chKey] && self.relations[chKey].closeness) || 0;
    const ignored = (s.proactive && s.proactive.ignoredStreak) || 0;
    const active24 = Number(s.lastUserAt && s.lastUserAt[chKey]) && (t - Number(s.lastUserAt[chKey]) < 24 * HOUR) ? 1 : 0;
    return GROW.urgeForDm({ now: t, self: self, growth: s.growth, closeness: closeness, ignoredStreak: ignored, active24: active24 });
  } catch (_) { return { urge: 0, reasons: [] }; }
}

function tryUrgeGroup(s, t) {
  try {
    const self = s.self || {};
    const chKey = 'group:1129208356';
    const closeness = (self.relations && self.relations[chKey] && self.relations[chKey].closeness) || 0;
    return GROW.urgeForGroup({ now: t, self: self, growth: s.growth, heatFactor: 0, heatLevel: 'quiet' });
  } catch (_) { return { urge: 0, reasons: [] }; }
}

module.exports = { tick, ensureInnerLife, bodySummary, relationSummary };
