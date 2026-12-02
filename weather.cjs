'use strict';
/**
 * weather.cjs —— 她真实的「冷 / 热」（2026-10-31）
 *
 * 老爹原话：「身体指标要根据情况来，比如饿对应的是额度，冷热对应的是天气。」
 *
 * 以前 cold/hot 是按「季节 + 钟点 + 前台窗口」推的（本机没有温度传感器）。
 * 现在改成**真实天气**：open-meteo 免费接口（无需 key），默认九江（29.705, 116.001）。
 *
 * 三条纪律：
 *   1) **可失败**：拉不到就返回 ok:false，body.cjs 会退回旧推断并明标「推断」，绝不编温度。
 *   2) **不阻塞**：refresh() 是异步的，由桥接在旁边刷；read() 是同步读缓存，给提示词用。
 *   3) **缓存落盘**：memory/weather.json，TTL 默认 30 分钟；重启进程不用等一次网络。
 *
 * 纯函数 coldHot() 单独导出，单测可以钉死映射而不用联网。
 */

const fs = require('fs');
const path = require('path');
const https = require('https');

const BASE = __dirname;
const CACHE = path.join(BASE, 'memory', 'weather.json');

const DEFAULTS = {
  lat: 29.705,          // 九江学院
  lon: 116.001,
  place: '九江',
  ttlMs: 30 * 60 * 1000,
  timeoutMs: 8000,
};

function cfg(c) {
  const o = c || {};
  return {
    lat: Number.isFinite(Number(o.lat)) ? Number(o.lat) : DEFAULTS.lat,
    lon: Number.isFinite(Number(o.lon)) ? Number(o.lon) : DEFAULTS.lon,
    place: String(o.place || DEFAULTS.place),
    ttlMs: Number(o.ttlMs) > 0 ? Number(o.ttlMs) : DEFAULTS.ttlMs,
    timeoutMs: Number(o.timeoutMs) > 0 ? Number(o.timeoutMs) : DEFAULTS.timeoutMs,
  };
}

/** WMO weather code → 一句中文（够用就行，不追求全）。 */
function describe(code) {
  const c = Number(code);
  if (c === 0) return '晴';
  if (c === 1) return '晴间少云';
  if (c === 2) return '多云';
  if (c === 3) return '阴';
  if (c === 45 || c === 48) return '雾';
  if (c >= 51 && c <= 57) return '毛毛雨';
  if (c >= 61 && c <= 67) return '下雨';
  if (c >= 71 && c <= 77) return '下雪';
  if (c >= 80 && c <= 82) return '阵雨';
  if (c === 85 || c === 86) return '阵雪';
  if (c >= 95) return '雷雨';
  return '天气不明';
}

function isWet(code) { const c = Number(code); return (c >= 51 && c <= 67) || (c >= 80 && c <= 82) || c >= 95; }
function isSnow(code) { const c = Number(code); return (c >= 71 && c <= 77) || c === 85 || c === 86; }

/**
 * 纯函数：真实天气 → 冷/热两个 0..100 的强度。
 * 判据是**体感温度**（apparent_temperature），湿度/风雨做修正。
 * @param {{feelsC:number, humidity?:number, code?:number}} w
 * @returns {{cold:number, hot:number}}
 */
function coldHot(w) {
  const t = Number(w && w.feelsC);
  if (!Number.isFinite(t)) return { cold: 0, hot: 0 };
  let cold = 0, hot = 0;
  if (t >= 34) hot = 96;
  else if (t >= 30) hot = 78 + (t - 30) * 4.5;
  else if (t >= 27) hot = 52 + (t - 27) * 8.7;
  else if (t >= 23) hot = 26 + (t - 23) * 6.5;
  else if (t >= 18) hot = Math.max(0, (t - 18) * 5);          // 18~23 微热
  else if (t >= 14) cold = (18 - t) * 7;                       // 14~18 微凉
  else if (t >= 8) cold = 30 + (14 - t) * 5;                   // 8~14 凉
  else if (t >= 0) cold = 62 + (8 - t) * 4;                    // 0~8 冷
  else cold = 96;
  const hum = Number(w && w.humidity);
  if (hot > 0 && Number.isFinite(hum) && hum >= 75) hot += 5;  // 回南天/梅雨：闷热
  if (isWet(w && w.code)) cold += 6;                            // 湿冷更难受
  if (isSnow(w && w.code)) cold += 12;
  const clamp = (v) => Math.max(0, Math.min(100, Math.round(v)));
  return { cold: clamp(cold), hot: clamp(hot) };
}

/** 同步读缓存。过期也返回（带 stale 标记），绝不编。 */
function read(c) {
  const o = cfg(c);
  let raw = null;
  try { raw = JSON.parse(fs.readFileSync(CACHE, 'utf8')); } catch (_) { return { ok: false, error: 'no-cache' }; }
  if (!raw || !Number.isFinite(Number(raw.feelsC))) return { ok: false, error: 'bad-cache' };
  const age = Date.now() - Number(raw.at || 0);
  return {
    ok: true,
    place: raw.place || o.place,
    tempC: Number(raw.tempC),
    feelsC: Number(raw.feelsC),
    humidity: Number(raw.humidity),
    code: Number(raw.code),
    desc: raw.desc || describe(raw.code),
    at: Number(raw.at || 0),
    ageMs: age,
    stale: age > o.ttlMs,
    source: 'open-meteo',
  };
}

function httpGetJson(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, (res) => {
      if (res.statusCode !== 200) { res.resume(); return reject(new Error('http ' + res.statusCode)); }
      const chunks = [];
      res.on('data', (d) => chunks.push(d));
      res.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (e) { reject(e); } });
    });
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')));
  });
}

/** 异步拉一次并落盘。失败不抛（返回 {ok:false}）。 */
async function refresh(c) {
  const o = cfg(c);
  const url = 'https://api.open-meteo.com/v1/forecast?latitude=' + o.lat + '&longitude=' + o.lon
    + '&current=temperature_2m,apparent_temperature,relative_humidity_2m,weather_code&timezone=Asia%2FShanghai';
  let j;
  try { j = await httpGetJson(url, o.timeoutMs); } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
  const cur = j && j.current;
  if (!cur || !Number.isFinite(Number(cur.temperature_2m))) return { ok: false, error: 'no-current' };
  const out = {
    at: Date.now(),
    place: o.place,
    lat: o.lat, lon: o.lon,
    tempC: Number(cur.temperature_2m),
    feelsC: Number.isFinite(Number(cur.apparent_temperature)) ? Number(cur.apparent_temperature) : Number(cur.temperature_2m),
    humidity: Number(cur.relative_humidity_2m),
    code: Number(cur.weather_code),
    desc: describe(cur.weather_code),
    source: 'open-meteo',
    observedAt: cur.time || '',
  };
  try { fs.mkdirSync(path.dirname(CACHE), { recursive: true }); fs.writeFileSync(CACHE, JSON.stringify(out, null, 2), 'utf8'); } catch (_) {}
  return { ok: true, weather: out };
}

/** 需要时才刷（不阻塞调用方）：返回当前缓存 + 触发一次后台刷新。 */
function ensureFresh(c) {
  const o = cfg(c);
  const cur = read(o);
  if (cur.ok && !cur.stale) return cur;
  refresh(o).catch(() => {});
  return cur;
}

/** 注入块里用的一句话（只在她真的觉得冷/热时才有意义，调用方自己判断阈值）。 */
function phrase(w) {
  if (!w || w.ok === false || !Number.isFinite(Number(w.tempC))) return '';
  return (w.place || '') + ' ' + Math.round(w.tempC) + '℃（体感 ' + Math.round(w.feelsC) + '℃）' + (w.desc || '');
}

module.exports = { DEFAULTS, CACHE, cfg, describe, coldHot, read, refresh, ensureFresh, phrase, isWet, isSnow };
