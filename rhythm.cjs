'use strict';
/**
 * 人味节奏（rhythm）—— 纯函数，无 IO，可被 test-rhythm.cjs 直接钉住。
 *
 * 为什么单独成文件：
 *   「像不像人」在 QQ 上有一大半不在文字里，而在**时间**里。
 *   真人收到消息 → 想一下 → 开始打字 → 打一会儿 → 发出去 → 喘口气 → 接着打。
 *   机器人是：0 毫秒回，四条间隔一模一样的 650ms，每条长度也差不多。
 *   这一模块只负责回答两个问题：
 *     ① 第一条之前该「想」多久（planOpening）
 *     ② 上一条与下一条之间该隔多久（planGap）
 *   它不改一个字，也不决定发什么 —— 只给毫秒数。
 *
 * 三条硬纪律：
 *   1) 只产出时间，绝不碰文本内容（数字/姓名/路径一个字符都不涉及）。
 *   2) 必须可预测地落在 [min, max] 内 —— 不许出现「十条卡 30 秒」那种。
 *   3) 关掉（enabled:false）时返回 0 与旧行为一致，方便一键回滚。
 *
 * 真人速度基线（中文，手机/键盘混合）：
 *   想一下 0.8~2.5s；打字 2.5~5 字/秒（≈200~400ms/3字，即 60~130ms/字）；
 *   一条与一条之间除了打字时间，还有「咽口水」级别的空档 0.15~0.5s；
 *   打长句时偶发卡壳 0.9~1.8s（想词）。
 */

const DEFAULTS = {
  enabled: true,
  openBaseMs: 900,          // 看到消息到手指落下（基础）
  openPerHearCharMs: 11,    // 对方说得越长，多想一点
  openMaxMs: 3500,
  typeMsPerChar: 62,        // 打字速度：≈16 字/秒的 1/1（62ms/字 ≈ 16 字/秒，偏快但不假）
  typeJitter: 0.35,         // 每次速度的浮动（真人手速不均匀）
  breathMs: 180,            // 条与条之间的「吸口气」
  longTailChars: 40,        // 超过这个字数算长句
  longTailMs: 260,          // 长句打完还要收个尾
  stallChance: 0.08,        // 打长句时卡壳的概率
  stallMinMs: 900,
  stallMaxMs: 1800,
  gapMinMs: 300,
  gapMaxMs: 4200,
};

function num(v, d) {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
}

function clamp(v, lo, hi) {
  if (!Number.isFinite(v)) return lo;
  return Math.min(hi, Math.max(lo, Math.round(v)));
}

function cfgOf(cfg) {
  const c = cfg || {};
  return {
    enabled: c.enabled !== false,
    openBaseMs: clamp(num(c.openBaseMs, DEFAULTS.openBaseMs), 0, 20000),
    openPerHearCharMs: clamp(num(c.openPerHearCharMs, DEFAULTS.openPerHearCharMs), 0, 200),
    openMaxMs: clamp(num(c.openMaxMs, DEFAULTS.openMaxMs), 0, 30000),
    typeMsPerChar: clamp(num(c.typeMsPerChar, DEFAULTS.typeMsPerChar), 10, 400),
    typeJitter: Math.min(0.9, Math.max(0, num(c.typeJitter, DEFAULTS.typeJitter))),
    breathMs: clamp(num(c.breathMs, DEFAULTS.breathMs), 0, 3000),
    longTailChars: clamp(num(c.longTailChars, DEFAULTS.longTailChars), 0, 500),
    longTailMs: clamp(num(c.longTailMs, DEFAULTS.longTailMs), 0, 5000),
    stallChance: Math.min(1, Math.max(0, num(c.stallChance, DEFAULTS.stallChance))),
    stallMinMs: clamp(num(c.stallMinMs, DEFAULTS.stallMinMs), 0, 10000),
    stallMaxMs: clamp(num(c.stallMaxMs, DEFAULTS.stallMaxMs), 0, 15000),
    gapMinMs: clamp(num(c.gapMinMs, DEFAULTS.gapMinMs), 0, 10000),
    gapMaxMs: clamp(num(c.gapMaxMs, DEFAULTS.gapMaxMs), 0, 30000),
  };
}

function randOf(fn) {
  return typeof fn === 'function' ? fn : Math.random;
}

/**
 * 第一条之前的「想了想」。
 * 对方打得越多，她越要多看一眼；极短消息（「在？」）几乎立刻回。
 * @param {{heardChars?:number, urgent?:boolean, cfg?:object, rand?:function}} o
 * @returns {number} 毫秒
 */
function planOpening(o) {
  const opt = o || {};
  const c = cfgOf(opt.cfg);
  if (!c.enabled) return 0;
  const heard = clamp(num(opt.heardChars, 0), 0, 400);
  const r = randOf(opt.rand);
  // 长消息按「多读一遍」加权，但不是线性 —— 人不会因为对方说了 200 字就等 2 分钟。
  const perChar = c.openPerHearCharMs * Math.min(heard, 120);
  const base = c.openBaseMs + perChar;
  // 手抖 ±22%：真人不会每次都精确 1.2 秒。
  const jittered = base * (0.78 + r() * 0.44);
  let ms = clamp(jittered, 250, c.openMaxMs);
  // 急事（被人连问、带问号 + 感叹号）反而更快，拟人上叫「秒回」。
  if (opt.urgent) ms = clamp(ms * 0.55, 180, c.openMaxMs);
  return ms;
}

/**
 * 上一条与下一条之间该隔多久。
 * 组成：打字时间（上一句多长） + 吸口气 + 长句收尾 + 偶发卡壳。
 * @param {{prevText?:string, nextText?:string, cfg?:object, rand?:function}} o
 * @returns {number} 毫秒
 */
function planGap(o) {
  const opt = o || {};
  const c = cfgOf(opt.cfg);
  if (!c.enabled) return 0;
  const prev = String(opt.prevText == null ? '' : opt.prevText);
  const next = String(opt.nextText == null ? '' : opt.nextText);
  const r = randOf(opt.rand);

  // 打字时间：按上一条的长度算（她打完上一条才可能开始下一条）。
  const typeMs = prev.length * c.typeMsPerChar * (1 - c.typeJitter + r() * c.typeJitter * 2);
  const breath = c.breathMs * (0.55 + r() * 0.9);
  const longTail = prev.length > c.longTailChars ? c.longTailMs * (0.45 + r() * 0.85) : 0;
  let stall = 0;
  // 卡壳只在真的在打长句时出现，且概率低 —— 高概率会变成「这机器人怎么老卡」。
  if (prev.length >= 24 && r() < c.stallChance) {
    stall = c.stallMinMs + r() * Math.max(0, c.stallMaxMs - c.stallMinMs);
  }
  // 下一句特别短（「嗯」「对呀」）时，人会回得更快一点。
  const shortNext = next.length > 0 && next.length <= 6 ? 0.72 : 1;
  const ms = (typeMs + breath + longTail + stall) * shortNext;
  return clamp(ms, c.gapMinMs, c.gapMaxMs);
}

/**
 * 把一条长消息在逗号处二次切开 —— 真人打长句时经常「先发半句，再补下半句」。
 * 只切不改：join 回去必须等于原文（测试里钉着）。
 * @param {string} text
 * @param {{enabled?:boolean, minChars?:number, splitAt?:number}} [cfg]
 * @returns {string[]}
 */
function splitLong(text, cfg) {
  const c = cfg || {};
  if (c.enabled !== true) return [String(text == null ? '' : text)];
  const t = String(text == null ? '' : text);
  const minChars = clamp(num(c.minChars, 46), 20, 400);
  if (t.length < minChars) return [t];
  // 只在逗号/分号处切，且切口要落在后半段，避免把一句话劈开头。
  const at = clamp(num(c.splitAt, Math.round(t.length * 0.58)), 12, t.length - 8);
  const window = t.slice(0, at + 12);
  let cut = -1;
  for (let i = window.length - 1; i >= Math.max(8, at - 16); i--) {
    if ('，,；;'.includes(window[i])) { cut = i; break; }
  }
  if (cut < 0) return [t];
  // 切口就在标点之后，两侧原样切片（不 trim）：这样 a + b === t 必然成立，
  // 「一个字都不动」是这条路径唯一需要守的纪律。
  const a = t.slice(0, cut + 1);
  const b = t.slice(cut + 1);
  if (!a.trim() || !b.trim()) return [t];
  if (a + b !== t) return [t];
  return [a, b];
}

module.exports = {
  DEFAULTS,
  cfgOf,
  planOpening,
  planGap,
  splitLong,
};
