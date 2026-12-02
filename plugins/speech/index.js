'use strict';
/**
 * 大肥鱼 · 说话链路插件（唯一门面）
 * =================================
 * 把「她怎么说出一句话」的六个环节收成一个入口，bridge.js 只认这一个：
 *
 *   configure(CFG)        装配配置（chatStyle.speech 优先，旧键兜底）
 *   opening(heardText)    ① 开口前「想多久」
 *   bubbles(answer)       ② 排成几条（名单/表格永不拆）
 *   gap(prevText)         ③ 条与条隔多久
 *   gate(text)            ④ AI 味门（含数据的回复不重写）
 *   restyleHint(text)     ④ 让她重说时的提示词
 *   aiSmell(text)         ④ 只闻不拦（日志用）
 *   identityBlock()       ⑤ 身份块（每轮提示词）
 *   presence / tickPresence ⑥ 在场感（同一套 aliveness，转调）
 *   extras()              ⑦ 表情/语音概率
 *   status()              给面板/自检看的当前生效值
 *
 * 纪律：**这里只做装配，不重写实现。** 真正算数的还是 humanize/rhythm/aliveness
 * 三个老模块 —— 它们各自有单测、在线上跑了很久。换门面不换算法，风险最小。
 */

const HUMANIZE = require('../../humanize.cjs');
const RHYTHM = require('../../rhythm.cjs');
const ALIVE = require('../../aliveness.cjs');
const CFG = require('./config.js');

let _cfg = null;
let _root = null;

/** 装配。传整个 CFG（根配置），门面自己找 chatStyle.speech / 旧键。 */
function configure(rootCfg) {
  _root = rootCfg || null;
  _cfg = CFG.normalize(rootCfg);
  return _cfg;
}

function current() {
  if (!_cfg) _cfg = CFG.normalize(_root || {});
  return _cfg;
}

// ---------------------------------------------------------------- ① 节奏·开口
/** @returns {number} 毫秒。关掉时返回 0（等于旧行为：立刻回）。 */
function opening(heardText, opts) {
  const c = current();
  if (!c.enabled || !c.rhythm.enabled) return 0;
  return RHYTHM.planOpening({
    heardChars: String(heardText == null ? '' : heardText).length,
    cfg: c.rhythm,
    urgent: !!(opts && opts.urgent),
  });
}

/** @returns {number} 毫秒。关掉时返回旧行为的固定间隔。 */
function gap(prevText) {
  const c = current();
  if (!c.enabled || !c.rhythm.enabled) {
    return Number.isFinite(c.format.gapMs) ? c.format.gapMs : 650;
  }
  return RHYTHM.planGap({ prevText, nextText: '', cfg: c.rhythm });
}

// ---------------------------------------------------------------- ② 排版
/** @returns {string[]} 要依次发出的消息。 */
function bubbles(answer) {
  const c = current();
  if (!c.enabled) return HUMANIZE.planBubbles(answer, { enabled: false });
  return HUMANIZE.planBubbles(answer, c.format);
}

/** @returns {string[]} 长句二次切（默认不启用，留给以后） */
function splitLong(text) {
  const c = current();
  return RHYTHM.splitLong(text, c.format);
}

// ---------------------------------------------------------------- ④ AI 味门
/** @returns {{ok:boolean,text:string,flags:string[],restyle:boolean}} */
function gate(text) {
  const c = current();
  if (!c.enabled || !c.gate.enabled) return { ok: true, text: String(text == null ? '' : text), flags: [], restyle: false };
  return ALIVE.gate(text);
}

function restyleHint(prev) {
  return ALIVE.restyleHint(prev);
}

/** 只闻不拦：透传 aliveness.aiSmell 的原契约 —— 返回 { score, flags, aiLike }。 */
function aiSmell(text) {
  return ALIVE.aiSmell(text);
}

// ---------------------------------------------------------------- ⑤ 身份块
function identityBlock() {
  const c = current();
  if (!c.enabled || !c.gate.enabled) return '';
  return ALIVE.identityBlock();
}

// ---------------------------------------------------------------- ⑥ 在场感（转调）
function presenceLine(p, now) {
  return ALIVE.presenceLine(p, now);
}
function tickPresence(state, now, opts) {
  return ALIVE.tickPresence(state, now, opts);
}

// ---------------------------------------------------------------- ⑦ 附加物
function extras() {
  return current().extras;
}

// ---------------------------------------------------------------- 工具
function pickRandom(list, rand) {
  return HUMANIZE.pickRandom(list, rand);
}

/** 当前生效值（给面板 / 自检 / 日志） */
function status() {
  const c = current();
  return {
    source: c.source,
    enabled: c.enabled,
    format: c.format,
    rhythm: c.rhythm,
    gate: c.gate,
    extras: c.extras,
  };
}

// ---------------------------------------------------------------- ⑨ 搜索 & 表情（统一访问口）
/**
 * 联网搜索的两条链路（配置真源仍在根配置，这里只做**统一访问口**）：
 *  - ask   ：用户问天气/知识/新闻时当场查
 *  - browse：她自己闲时看一眼（browse.cjs，6 个源，写 memory/notes.md，不进对话）
 */
function searchPrefs() {
  const r = _root || {};
  const s = ((r.chatStyle || {}).speech || {}).search || {};
  const b = r.browse || {};
  return {
    ask: {
      enabled: s.askEnabled !== undefined ? s.askEnabled !== false : true,
      maxItems: Number(s.maxItems) > 0 ? Number(s.maxItems) : 4,
      timeoutMs: Number(s.timeoutMs) > 0 ? Number(s.timeoutMs) : 9000,
    },
    browse: {
      enabled: b.enabled !== false,
      everyTicks: Number(b.everyTicks) > 0 ? Number(b.everyTicks) : 3,
      fromHour: Number.isFinite(Number(b.fromHour)) ? Number(b.fromHour) : 7,
      toHour: Number.isFinite(Number(b.toHour)) ? Number(b.toHour) : 24,
    },
  };
}

/** 表情包策略（真源仍是 endSticker / speech.extras，这里统一访问）。 */
function stickerPrefs() {
  const r = _root || {};
  const stk = r.endSticker || {};
  const ex = current().extras;
  return {
    enabled: stk.enabled !== false,
    dir: stk.dir || '',
    endProbability: Number.isFinite(Number(stk.probability)) ? Number(stk.probability) : ex.endStickerProbability,
    midChance: Number.isFinite(Number(ex.midStickerChance)) ? Number(ex.midStickerChance) : 0.12,
    avoidRecent: Number(stk.avoidRecent) > 0 ? Number(stk.avoidRecent) : 12,
  };
}

// ---------------------------------------------------------------- ⑧ 人格注入（promptCard）
/**
 * 拼出这一轮的「她是谁」整块提示词：人格卡 + 语气约束 + 心情 + 自我 + 关系 + 身体 + 口癖 + 身份块 + 在场 + 渠道隔离。
 * 纯函数（只读 state），任何一段失败只跳过那一段。
 * @param {object} ctx 见 persona.js 的 buildPromptCard
 * @returns {{text:string, parts:object}}
 */
function promptCard(ctx) {
  return require('./persona.js').buildPromptCard({ ...(ctx || {}), speaker: module.exports });
}

/** 单读人格卡（persona.md），带 mtime 缓存 */
function persona(file) {
  return require('./persona.js').personaCard(file);
}

module.exports = {
  configure,
  status,
  // 说话
  opening,
  gap,
  bubbles,
  splitLong,
  // 门
  gate,
  restyleHint,
  aiSmell,
  identityBlock,
  // 在场
  presenceLine,
  tickPresence,
  // 人格
  promptCard,
  persona,
  // 搜索 / 表情
  searchPrefs,
  stickerPrefs,
  // 其他
  extras,
  pickRandom,
  // 直接暴露老模块，方便极端情况下绕过（不建议业务代码用）
  _legacy: { HUMANIZE, RHYTHM, ALIVE, CFG },
};
