'use strict';
/**
 * core/util.cjs —— v2 内核公共工具（纯函数，零 IO，可单测）
 * -------------------------------------------------------------------------
 * 目标：内核各模块共用同一套「安全取值 / 归一 / 时间」逻辑，
 * 避免在各处重新写一遍判断，也让单测能直接对纯函数断言。
 */

function isObj(v) { return v && typeof v === 'object' && !Array.isArray(v); }

/** 安全深合并：只把 b 里存在的键覆盖进 a，数组整体替换，不递归数组。 */
function merge(a, b) {
  if (!isObj(a)) return b;
  if (!isObj(b)) return a;
  const out = { ...a };
  for (const k of Object.keys(b)) {
    if (isObj(b[k]) && isObj(out[k])) out[k] = merge(out[k], b[k]);
    else out[k] = b[k];
  }
  return out;
}

function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

function clamp01(v) { return clamp(Number(v) || 0, 0, 1); }

/** 取一个数字，非法就回落默认值。 */
function num(v, d) { const n = Number(v); return Number.isFinite(n) ? n : d; }

/** 安全解析 JSON，失败返回默认。 */
function parseJson(raw, fallback) {
  try { return JSON.parse(raw); } catch (_) { return fallback; }
}

/** 把任意值压成一行干净字符串（去多余空白、截断）。 */
function oneLine(v, max) {
  return String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max || 200);
}

/** ISO 时间戳（本地语义，不经过 CRT 的坑：这里用 Date + toISOString 即 UTC，调用方按需转）。 */
function iso(now) { return new Date(now || Date.now()).toISOString(); }

/** 本地日期键 YYYY-MM-DD（本地时区）。 */
function dayKey(now) {
  const d = new Date(now || Date.now());
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}

/** 本地小时（0-23）。 */
function hourOf(now) { return new Date(now || Date.now()).getHours(); }

/** 判断某个小时是否落在 [from,to) 窗口（跨午夜写成 [23,8]）。 */
function inHourWindow(hour, from, to) {
  if (!Number.isFinite(from) || !Number.isFinite(to)) return true;
  if (from === to) return true;
  return from < to ? hour >= from && hour < to : hour >= from || hour < to;
}

/** 判断某个小时是否在「静默时段」内（from===to 表示没有静默时段）。语义与 inHourWindow 相反。 */
function inQuiet(hour, quiet) {
  const q = Array.isArray(quiet) && quiet.length === 2 ? quiet : [23, 8];
  const from = Number(q[0]);
  const to = Number(q[1]);
  if (!Number.isFinite(from) || !Number.isFinite(to)) return false;
  if (from === to) return false;
  return from < to ? (hour >= from && hour < to) : (hour >= from || hour < to);
}

/** 浅防抖/节流用的「是否还在冷却内」。 */
function within(now, lastAt, ms) { return (now - Number(lastAt || 0)) < ms; }

module.exports = {
  isObj, merge, clamp, clamp01, num, parseJson, oneLine,
  iso, dayKey, hourOf, inHourWindow, inQuiet, within,
};
