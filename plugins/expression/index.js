'use strict';
/**
 * expression —— 说话的「表达节制」策略插件
 * --------------------------------------
 * 从 bridge.js 里抽出来的纯策略（无 IO、可单测）：
 *  - 办事/报数据/长回答时，表情包概率大幅降低；分条中途不插表情；
 *  - 读取 midStickerChance 时兼容新旧配置键（speech.extras.midStickerChance / 旧 stickerMidChance）；
 *  - 长任务进度提示：延迟 + 一次性（由 bridge.js 用 once=true 实现，防刷屏）；
 *  - 表情去重窗口：最近 N 张不重复。
 */
const STICKER_RECENCY_LIMIT = 20;
const SERIOUS_END_STICKER_FACTOR = 0.15;

function isSeriousReply(text) {
  const s = String(text == null ? '' : text);
  if (!s) return false;
  if (s.length >= 80) return true;
  if ((s.match(/\n/g) || []).length >= 2) return true;
  if (/\d{3,}/.test(s)) return true;
  if (/https?:\/\/|[A-Za-z]:\\|```/.test(s)) return true;
  return false;
}

function midStickerChance(chatStyle) {
  const cs = chatStyle || {};
  const ext = cs.speech && cs.speech.extras;
  const raw = (ext && ext.midStickerChance != null) ? ext.midStickerChance : cs.stickerMidChance;
  const n = Number(raw);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
}

function endStickerChance(base, text) {
  const b = Number.isFinite(Number(base)) ? Number(base) : 0.6;
  const clamped = Math.max(0, Math.min(1, b));
  return isSeriousReply(text) ? clamped * SERIOUS_END_STICKER_FACTOR : clamped;
}

function progressPolicy(chatStyle) {
  const cs = chatStyle || {};
  const delay = Number.isFinite(Number(cs.progressDelayMs)) ? Number(cs.progressDelayMs) : 75000;
  const interval = Math.max(30000, Number(cs.progressIntervalMs) || 90000);
  return { enabled: cs.enabled !== false && delay >= 0, delayMs: delay, intervalMs: interval, once: true };
}

module.exports = { STICKER_RECENCY_LIMIT, SERIOUS_END_STICKER_FACTOR, isSeriousReply, midStickerChance, endStickerChance, progressPolicy };
