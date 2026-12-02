'use strict';
/**
 * 说话链路的配置：**单一真源 + 向后兼容**。
 *
 * 之前参数散在三处：chatStyle.bubbleSplit（排版）、chatStyle.rhythm（节奏）、
 * 顶层 aliveness.enabled（AI 味门）。改一个要翻三个地方，还会互相打架。
 *
 * 现在：优先读 chatStyle.speech（新位置，一段管完），读不到就兜底到旧键 ——
 * 所以**旧配置照样能跑**，不会因为统一而炸。跑 `node selftest.cjs --migrate`
 * 可以把旧键一次性搬进 speech 再删掉旧键。
 */

const DEFAULTS = {
  enabled: true,
  format: {
    // 对齐 persona.md「说话」段：口语、短句、能一句答完就一句
    maxBubbles: 5,        // 最多几条
    maxBubbleChars: 60,   // 每条字数上限（260 是作文，不是 QQ）
    minTotalChars: 10,    // 短于这个就一条发
    gapMs: 650,           // 旧行为的固定间隔（只在 rhythm.enabled=false 时用）
    hardLimit: 1800,      // 单条硬上限
  },
  rhythm: {
    enabled: true,
    openBaseMs: 900,
    openPerHearCharMs: 11,
    openMaxMs: 3500,
    typeMsPerChar: 62,
    typeJitter: 0.35,
    breathMs: 180,
    longTailChars: 40,
    longTailMs: 260,
    stallChance: 0.08,
    stallMinMs: 900,
    stallMaxMs: 1800,
    gapMinMs: 300,
    gapMaxMs: 6000,
  },
  gate: {
    // AI 味门：只删套话是安全的；含数字/名单/路径的回复绝不重写
    enabled: true,
  },
  extras: {
    midStickerChance: 0.12,   // 条与条之间插一张表情的概率
    endStickerProbability: 0.6,
  },
};

const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
const bool = (v, d) => (v === undefined || v === null ? d : v !== false);

/** 旧键 → 新结构（只用来兜底，不改磁盘） */
function fromLegacy(root) {
  const cs = (root && root.chatStyle) || {};
  const out = {};
  // 排版：chatStyle.bubbleSplit
  if (cs.bubbleSplit && typeof cs.bubbleSplit === 'object') {
    const b = cs.bubbleSplit;
    out.format = {
      maxBubbles: num(b.maxBubbles, DEFAULTS.format.maxBubbles),
      maxBubbleChars: num(b.maxBubbleChars, DEFAULTS.format.maxBubbleChars),
      minTotalChars: num(b.minTotalChars, DEFAULTS.format.minTotalChars),
      gapMs: num(b.gapMs, DEFAULTS.format.gapMs),
      hardLimit: num(b.hardLimit, DEFAULTS.format.hardLimit),
    };
  }
  // 节奏：chatStyle.rhythm
  if (cs.rhythm && typeof cs.rhythm === 'object') {
    out.rhythm = { ...DEFAULTS.rhythm, ...cs.rhythm };
  }
  // 门：顶层 aliveness.enabled
  if (root && root.aliveness && root.aliveness.enabled !== undefined) {
    out.gate = { enabled: root.aliveness.enabled !== false };
  }
  // 附加物
  if (cs.stickerMidChance !== undefined || (root && root.endSticker)) {
    out.extras = {
      midStickerChance: num(cs.stickerMidChance, DEFAULTS.extras.midStickerChance),
      endStickerProbability: num(
        (root && root.endSticker && root.endSticker.probability),
        DEFAULTS.extras.endStickerProbability
      ),
    };
  }
  return out;
}

/** 把根配置归一化成 { enabled, format, rhythm, gate, extras } */
function normalize(root) {
  const cs = (root && root.chatStyle) || {};
  const legacy = fromLegacy(root);
  const speech = (cs.speech && typeof cs.speech === 'object') ? cs.speech : {};
  const pick = (k) => (speech[k] !== undefined ? speech[k] : legacy[k]) || {};

  return {
    enabled: bool(speech.enabled, DEFAULTS.enabled),
    source: speech.format || speech.rhythm || speech.gate ? 'chatStyle.speech' : 'legacy',
    format: { ...DEFAULTS.format, ...pick('format') },
    rhythm: { ...DEFAULTS.rhythm, ...pick('rhythm') },
    gate: { ...DEFAULTS.gate, ...pick('gate') },
    extras: { ...DEFAULTS.extras, ...pick('extras') },
  };
}

/** 旧键搬进 speech（给 selftest --migrate 用；返回新的 root，不落盘） */
function migrate(root) {
  const r = JSON.parse(JSON.stringify(root || {}));
  r.chatStyle = r.chatStyle || {};
  const legacy = fromLegacy(r);
  r.chatStyle.speech = {
    _note: '说话链路（plugins/speech）。这一段是全链路唯一真源：format=排版、rhythm=节奏、gate=AI味门、extras=附加物。改完必须重启桥接。',
    enabled: true,
    format: { ...DEFAULTS.format, ...(legacy.format || {}) },
    rhythm: { ...DEFAULTS.rhythm, ...(legacy.rhythm || {}) },
    gate: { ...DEFAULTS.gate, ...(legacy.gate || {}) },
    extras: { ...DEFAULTS.extras, ...(legacy.extras || {}) },
  };
  delete r.chatStyle.bubbleSplit;
  delete r.chatStyle.rhythm;
  delete r.chatStyle.stickerMidChance;
  delete r.aliveness;          // 门开关已并入 speech.gate
  return r;
}

module.exports = { DEFAULTS, normalize, migrate, fromLegacy };
