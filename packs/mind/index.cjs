'use strict';
/**
 * packs/mind —— v2 心智能力包
 * -------------------------------------------------------------------------
 * 把「她是谁、此刻什么心情、和谁什么关系、身体怎样、在养成什么、心里挂着什么」
 * 收敛成可调用的能力，供内核（主动思考）与其它插件复用。
 * 底层全部复用根目录已验证的叶子模块（mood/relation/body/grow/inner-life/self），
 * 不重写它们——这就是「保留有效的」在插件层的体现。
 */

const MOOD = require('../../mood.cjs');
const REL = require('../../relation.cjs');
const BODY = require('../../body.cjs');
const GROW = require('../../grow.cjs');
const SELF = require('../../self.cjs');
const { oneLine, hourOf, num } = require('../../core/util.cjs');

function safe(fn, fallback) { try { const r = fn(); return r == null ? fallback : r; } catch (_) { return fallback; } }

/**
 * 主动思考的「材料」：内核 think 引擎调用它得到此刻可想的候选与状态。
 * 与 v1 规则死板不同：这里把「未说出口的心事 / 活得久的关系 / 没完成的目标 / 钟点」
 * 都摊开给思考引擎挑，引擎再决定要不要真想、交给模型说人话。
 */
function ponder(state, now) {
  const s = state || {};
  const t = Number(now || Date.now());
  const hour = hourOf(t);
  const candidates = [];

  // 1) 心里挂着、没说出口的心事（好奇/牵挂/计划）
  const ths = safe(() => (s.self && s.self.thoughts) || [], []);
  for (const th of ths) {
    if (!th || th.spoken || !th.text) continue;
    if (th.kind === 'curiosity' || th.kind === 'worry' || th.kind === 'plan') {
      candidates.push({ kind: th.kind, text: '还没弄明白的「' + oneLine(th.text, 22) + '」' });
    }
  }

  // 2) 关系：久没露面但不算陌生的人
  const rels = safe(() => (s.self && s.self.relations) || {}, {});
  for (const k of Object.keys(rels)) {
    const r = rels[k] || {};
    const idleH = r.lastAt ? (t - r.lastAt) / 3600000 : 0;
    if (idleH > 20 && num(r.closeness, 0) >= 40) candidates.push({ kind: 'worry', text: '一个老朋友好久没动静了，不知道怎么样了' });
  }

  // 3) 目标：还没完成的小目标
  const goals = safe(() => (s.growth && s.growth.goals || []).filter((g) => g && !g.doneAt && !g.expiredAt), []);
  for (const g of goals.slice(0, 2)) candidates.push({ kind: 'plan', text: '自己给自己定的「' + oneLine(g.text, 20) + '」还惦记着' });

  // 4) 钟点：深夜/清晨各给一个方向
  if (hour >= 22 || hour < 6) candidates.push({ kind: 'plan', text: '这么晚了，想着要不要提醒他早点睡' });
  else if (hour >= 6 && hour < 10) candidates.push({ kind: 'curiosity', text: '新的一天，不知道会碰到什么新鲜事' });

  const closeness = safe(() => {
    const keys = Object.keys(rels);
    if (!keys.length) return 50;
    return Math.round(keys.reduce((a, k) => a + num(rels[k].closeness, 0), 0) / keys.length);
  }, 50);

  const mood = safe(() => (s.mood && (s.mood.current || s.mood.name)) || '', '');
  const curiosity = ths.filter((x) => x && x.kind === 'curiosity' && !x.spoken).length;

  return {
    candidates, closeness, mood, hour, curiosity, goals,
    ignored: num(s.proactive && s.proactive.ignoredStreak, 0),
  };
}

/** 把一句「自己想到的念头」落进心事（自发、跨轮保留），供回复与主动搭话使用。 */
function noteThought(state, text, kind) {
  const s = state || {};
  const clean = oneLine(text, 80);
  if (!clean) return false;
  s.self = s.self || {};
  s.self.thoughts = Array.isArray(s.self.thoughts) ? s.self.thoughts : [];
  if (s.self.thoughts.some((t) => t && !t.spoken && oneLine(t.text, 80) === clean)) return false;
  s.self.thoughts.push({ at: Date.now(), kind: kind || 'thought', text: clean, spoken: false, src: 'mind' });
  if (s.self.thoughts.length > 8) s.self.thoughts = s.self.thoughts.slice(-8);
  return true;
}

/** 提示词块（给需要完整「她此刻」的地方用；bridge 自己拼 prompt 时可直接复用）。 */
function promptBlocks(state, chKey, now) {
  const s = state || {};
  const t = Number(now || Date.now());
  const out = {};
  out.mood = safe(() => (s.mood ? MOOD.moodBlock(s.mood, t) : ''), '');
  out.growth = safe(() => (s.growth ? GROW.growthBlock(s.growth, t) : ''), '');
  out.innerBody = safe(() => (s.body ? BODY.summary ? BODY.summary(s.body) : '' : ''), '');
  out.relation = safe(() => (s.self && s.self.relations && chKey ? REL.summary ? REL.summary(s.self.relations, chKey, t) : '' : ''), '');
  return out;
}

module.exports = {
  id: 'mind',
  setup(ctx) {
    return {
      capabilities: {
        'ponder': ponder,
        'noteThought': noteThought,
        'promptBlocks': promptBlocks,
      },
    };
  },
  // 供无内核时直接 require 使用
  ponder, noteThought, promptBlocks,
};
