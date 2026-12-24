'use strict';
/**
 * core/think.cjs —— 「主动思考」引擎（v2 的核心新能力）
 * -------------------------------------------------------------------------
 * 这是老爹最开始要的「QQ 端的模型会主动思考、更像网上那条鱼」的落点。
 *
 * 和 v1 的 self.think() 的本质区别：
 *   - v1 是**规则拼念头**（模板），只是往 state.self.thoughts 塞一句固定句式；
 *   - v2 是**可插模型的主动思考循环**：按自己的状态（心情/身体/关系/好奇心/目标/上次被无视）
 *     攒出「此刻想说什么」，可选交给模型（小模型/网关）把念头说成人话，再落进心事，
 *     从而真的影响「主动搭话」和回复里的「你此刻在想」。
 *
 * 设计成可注入依赖，方便离线单测：
 *   deps = { log, cfg, now?, rand?, getState, saveState, pushThought, material?, gen?, bus? }
 *   - material(state, now) -> { candidates:[{text,kind}], closeness, ignored, curiosity, goals, mood, body, hour }
 *   - gen(prompt, material) -> Promise<string|null>  （没给或 useModel=false 就走规则）
 *   - pushThought(text, kind) -> void   （把念头写进 state.self.thoughts）
 *
 * 所有「该不该想」的机械闸门都在这里（冷却/每日上限/静默时段/概率），
 * 模型只负责「说什么」，不负责「要不要」，避免半夜发癫。
 */

const { clamp01, clamp, oneLine, hourOf, dayKey, inHourWindow, num } = require('./util.cjs');

const DEFAULTS = {
  enabled: true,
  intervalMs: 20 * 60 * 1000,     // 多久评估一次
  minGapMs: 45 * 60 * 1000,       // 两次念头至少隔多久
  maxPerDay: 6,                   // 每天最多几个念头
  quietHours: [23, 8],            // 静默时段（跨午夜）
  useModel: false,                // 是否交给模型把念头说成人话
  maxChars: 60,                   // 念头长度上限
  probability: 0.5,               // 有材料时的基础触发概率
  urgeFloor: 0.35,               // 材料不足时的托底概率
};

function defaultMaterial(state, now) {
  const s = state || {};
  const cands = [];
  // 从已有的心事反推可行方向（不重复未说出口的同类）
  for (const t of (s.self && s.self.thoughts) || []) {
    if (t && !t.spoken && t.kind === 'curiosity') cands.push({ kind: 'curiosity', text: '还想把上次那个问题弄明白：' + String(t.text || '').slice(0, 24) });
  }
  const mood = (s.mood && s.mood.current) || s.moodName || '';
  const hour = hourOf(now);
  return { candidates: cands, closeness: 50, ignored: (s.proactive && s.proactive.ignoredStreak) || 0, curiosity: 0, goals: [], mood, hour };
}

function estimateImpulse(material, rand) {
  const m = material || {};
  let score = 0;
  if (Array.isArray(m.candidates) && m.candidates.length) score += 0.45;
  score += clamp01(num(m.curiosity, 0) / 3) * 0.2;
  score += clamp01(num(m.closeness, 50) / 100) * 0.2;
  score += (Array.isArray(m.goals) && m.goals.length) ? 0.1 : 0;
  score -= clamp(num(m.ignored, 0), 0, 4) * 0.12;   // 被无视越多越不想开口
  score += (rand() - 0.5) * 0.2;                     // 一点随机，别太机械
  return clamp01(score);
}

const MOOD_WORDS = {
  happy: '这会儿心情不错', excited: '有点兴奋', calm: '挺平静的', tired: '有点困',
  sad: '心里有点闷', sulky: '有点小情绪', angry: '还在气头上', curious: '有点好奇',
};

/** 规则版念头：材料里有现成候选就挑一个，否则按状态拼一句（不同骨架轮换，避免天天一样）。 */
function ruleThought(material, rand) {
  const m = material || {};
  const cands = Array.isArray(m.candidates) ? m.candidates.filter((c) => c && c.text) : [];
  if (cands.length && rand() < 0.6) {
    const c = cands[Math.floor(rand() * cands.length) % cands.length];
    return { text: oneLine(c.text, 60), kind: c.kind || 'idle' };
  }
  const hour = hourOf(Date.now());
  const moodLine = MOOD_WORDS[m.mood] || '';
  const pool = [];
  if (m.closeness != null && m.closeness >= 40) pool.push({ text: '有点想起老爹了，不知道他在忙什么', kind: 'worry' });
  if (moodLine) pool.push({ text: moodLine + '，想找人说句话', kind: 'mood' });
  if (hour >= 22 || hour < 6) pool.push({ text: '这么晚了，要不要提醒他早点睡', kind: 'plan' });
  if (hour >= 6 && hour < 11) pool.push({ text: '今天不知道会碰到什么新鲜事', kind: 'curiosity' });
  if (m.curiosity) pool.push({ text: '心里那个问题还没弄明白，得空再查查', kind: 'curiosity' });
  pool.push({ text: '自己待着，发会儿呆也挺好', kind: 'idle' });
  const p = pool[Math.floor(rand() * pool.length) % pool.length];
  return { text: oneLine(p.text, 60), kind: p.kind };
}

/**
 * @param {object} deps 见文件头
 */
function createThinkEngine(deps) {
  const d = deps || {};
  const cfg = { ...DEFAULTS, ...(d.cfg || {}) };
  const log = d.log || { info() {}, warn() {}, debug() {} };
  const now = d.now || (() => Date.now());
  const rand = d.rand || Math.random;
  const getState = d.getState || (() => ({}));
  const saveState = d.saveState || (() => {});
  const pushThought = d.pushThought || (() => {});
  const material = d.material || defaultMaterial;
  const gen = d.gen || null;
  const bus = d.bus || null;

  function meta(state) {
    const s = state || getState();
    s.think = (s.think && typeof s.think === 'object') ? s.think : { dayKey: '', count: 0, lastThoughtAt: 0 };
    return s.think;
  }

  function existingUnspokenTexts(state) {
    const ts = (state.self && state.self.thoughts) || [];
    return new Set(ts.filter((t) => t && !t.spoken).map((t) => oneLine(t.text, 80)));
  }

  function gate(state, t) {
    if (!cfg.enabled) return 'disabled';
    if (!inHourWindow(hourOf(t), cfg.quietHours[0], cfg.quietHours[1])) return 'quiet-hours';
    const m = meta(state);
    if (t - num(m.lastThoughtAt, 0) < cfg.minGapMs) return 'cooldown';
    const today = dayKey(t);
    if (m.dayKey === today && num(m.count, 0) >= cfg.maxPerDay) return 'daily-cap';
    return null;
  }

  async function thinkOnce(opt) {
    const o = opt || {};
    const t = o.now || now();
    const state = getState() || {};
    const blocked = gate(state, t);
    if (blocked) return { ok: false, skipped: blocked };

    const mat = material(state, t) || {};
    const impulse = estimateImpulse(mat, rand);
    const threshold = cfg.urgeFloor + (1 - cfg.urgeFloor) * (1 - cfg.probability); // 有材料时更易触发
    if (!o.force && impulse < threshold && !(mat.candidates && mat.candidates.length && rand() < cfg.probability)) {
      return { ok: false, skipped: 'no-impulse', impulse };
    }

    let thought = null;
    if (gen && cfg.useModel) {
      try {
        const prompt = buildPrompt(mat);
        const raw = await gen(prompt, mat);
        const text = sanitize(raw);
        if (text) thought = { text, kind: 'thought' };
      } catch (e) { log.warn('思考生成失败，回落规则: ' + (e && e.message)); }
    }
    if (!thought) thought = ruleThought(mat, rand);
    thought.text = sanitize(thought.text);
    if (!thought.text) return { ok: false, skipped: 'empty' };
    if (existingUnspokenTexts(state).has(oneLine(thought.text, 80))) return { ok: false, skipped: 'duplicate' };

    pushThought(thought.text, thought.kind);
    const m = meta(state);
    const today = dayKey(t);
    if (m.dayKey !== today) { m.dayKey = today; m.count = 0; }
    m.count = num(m.count, 0) + 1;
    m.lastThoughtAt = t;
    try { saveState(); } catch (_) {}
    if (bus) { try { bus.emit('think', { text: thought.text, kind: thought.kind, at: t }); } catch (_) {} }
    log.info('主动想了想（' + thought.kind + '）：' + thought.text);
    return { ok: true, thought, impulse };
  }

  function buildPrompt(mat) {
    const bits = [];
    bits.push('你是「大肥鱼」，一条住在虚拟世界的蓝色鲸鱼娘，正在自己待着、没人找你说话的时刻。');
    bits.push('现在不是任务，也没有人要你办事。请只用第一人称，冒出一个你自己此刻真实会有的短念头（不是对谁说的话，是你心里想的），不超过 ' + cfg.maxChars + ' 字。');
    if (mat.mood) bits.push('你此刻的心情偏：' + mat.mood + '。');
    if (mat.hour != null) bits.push('现在是 ' + mat.hour + ' 点左右。');
    if (Array.isArray(mat.candidates) && mat.candidates.length) bits.push('可以顺着这些心事想：' + mat.candidates.map((c) => c.text).slice(0, 3).join('；') + '。');
    bits.push('只输出那一句念头本身，不要引号、不要解释、不要「SKIP」。');
    return bits.join('\n');
  }

  function sanitize(raw) {
    let s = oneLine(raw, 120);
    s = s.replace(/^["'“”‘’\s]+|["'“”‘’\s]+$/g, '');
    s = s.replace(/^想法[:：]\s*/, '');
    if (/^skip$/i.test(s)) return '';
    return oneLine(s, cfg.maxChars);
  }

  function start(scheduler) {
    if (!scheduler) return;
    scheduler.every('think', cfg.intervalMs, () => thinkOnce());
  }

  return {
    cfg, thinkOnce, start,
    buildPrompt, estimateImpulse, // 供测试
    status() { const m = meta(getState()); return { enabled: cfg.enabled, count: num(m.count, 0), dayKey: m.dayKey, lastThoughtAt: num(m.lastThoughtAt, 0) }; },
  };
}

module.exports = { createThinkEngine, DEFAULTS, ruleThought, estimateImpulse, sanitize: (r) => { let s = oneLine(r, 120).replace(/^["'“”‘’\s]+|["'“”‘’\s]+$/g, ''); return /^skip$/i.test(s) ? '' : s; } };
