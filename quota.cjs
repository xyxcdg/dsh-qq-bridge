'use strict';
/**
 * quota.cjs —— 她的「饿」来自真实额度（2026-10-31）
 *
 * 老爹原话：「饿对应的是额度。」
 * 她的饭就是能被调用的模型额度：本机模型网关里**当前能跑通的模型有多少**，
 * 加上今天已经吃掉的 token 量。额度枯竭 → 饿；额度充足且刚吃过 → 不饿。
 *
 * 三条纪律：
 *   1) **只认读数**：拿不到网关清单就 ok:false，body.cjs 退回旧的时间推断并明标推断。
 *   2) **不阻塞**：探网关是异步的；snapshot() 同步读缓存 + 读 state.usage。
 *   3) **不写别人的状态**：本模块只读 state.usage，不写。
 */

const fs = require('fs');
const path = require('path');
const http = require('http');

const BASE = __dirname;
const CACHE = path.join(BASE, 'memory', 'quota.json');
const USAGE_FILE = path.join(BASE, 'memory', 'quota-usage.json');

const DEFAULTS = {
  baseUrl: 'http://127.0.0.1:3425',   // Magpie 本机网关（无需 key）
  timeoutMs: 4000,
  ttlMs: 10 * 60 * 1000,
  /** 「够吃」的模型数：>= 这个数就算额度充足 */
  plentyModels: 30,
  /** 拿不到模型清单时，用它把 token 用量归一到 0..1（实测量级参考值，不是真实日额度） */
  fullDayTokens: 60000000,
};

function cfg(c) {
  const o = c || {};
  return {
    baseUrl: String(o.baseUrl || DEFAULTS.baseUrl).replace(/\/+$/, ''),
    timeoutMs: Number(o.timeoutMs) > 0 ? Number(o.timeoutMs) : DEFAULTS.timeoutMs,
    ttlMs: Number(o.ttlMs) > 0 ? Number(o.ttlMs) : DEFAULTS.ttlMs,
    plentyModels: Number(o.plentyModels) > 0 ? Number(o.plentyModels) : DEFAULTS.plentyModels,
    fullDayTokens: Number(o.fullDayTokens) > 0 ? Number(o.fullDayTokens) : DEFAULTS.fullDayTokens,
  };
}

function todayKey(now) {
  const d = new Date(Number(now) || Date.now());
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

function httpGetJson(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      if (res.statusCode !== 200) { res.resume(); return reject(new Error('http ' + res.statusCode)); }
      const chunks = [];
      res.on('data', (d) => chunks.push(d));
      res.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (e) { reject(e); } });
    });
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')));
  });
}

/** 异步探网关：能列出多少模型。失败不抛。 */
async function probe(c) {
  const o = cfg(c);
  let j;
  try { j = await httpGetJson(o.baseUrl + '/v1/models', o.timeoutMs); } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
  const list = Array.isArray(j && j.data) ? j.data : [];
  if (!list.length) return { ok: false, error: 'empty-model-list' };
  const out = { ok: true, at: Date.now(), models: list.length, baseUrl: o.baseUrl, sample: list.slice(0, 3).map((m) => m && m.id).filter(Boolean) };
  try { fs.mkdirSync(path.dirname(CACHE), { recursive: true }); fs.writeFileSync(CACHE, JSON.stringify(out, null, 2), 'utf8'); } catch (_) {}
  return out;
}

/** 同步读网关缓存（不含调用方 state）。 */
function readCache(c) {
  const o = cfg(c);
  let raw = null;
  try { raw = JSON.parse(fs.readFileSync(CACHE, 'utf8')); } catch (_) { return { ok: false, error: 'no-cache' }; }
  if (!raw || !Number.isFinite(Number(raw.models))) return { ok: false, error: 'bad-cache' };
  const age = Date.now() - Number(raw.at || 0);
  return { ok: true, models: Number(raw.models), at: Number(raw.at || 0), ageMs: age, stale: age > o.ttlMs, baseUrl: raw.baseUrl };
}

/** state.usage 各渠道累计 → 数字（只读）。 */
function usedTokens(state) {
  const u = (state && state.usage) || {};
  let sum = 0;
  for (const k of Object.keys(u)) { const n = Number(u[k]); if (Number.isFinite(n) && n > 0) sum += n; }
  return sum;
}

/**
 * 额度充裕度 0..100（越高=越有余粮 ⇒ 越不饿）。
 *
 * 【2026-11-02 修正】原来 models 与 tokens 各占一半，结果「今天吃了 7951 万 token」
 * 把充裕度硬压到 50 → 饿 68，而网关实际有 465 条通道可用。错在概念：
 *   **吃得越多 ≠ 越饿**。token 用量只有在「知道日额度上限」时才能换算成剩多少，
 * 而本机（Magpie 聚合网关）根本不暴露日额度，fullDayTokens=200 万只是拍的数，
 * 与真实量级差 40 倍 ⇒ 那一半永远是 0 分，等于常驻「饿」。
 * 所以：饿的主因只认 models（真能调用多少条通道）；token 只在拿不到 models 时
 * 作为唯一信号兜底（按 fullDayTokens 归一），并如实标在 source 里。
 */
function fullness(p) {
  const o = cfg(p);
  // 【2026-12-21 修复】models 为 null（缓存还没拉到时）Number(null)===0 会被当成「0 条通道」→ fullness 0 → 饿 100。
  // 必须先判 null/undefined，没有模型读数就走下面的 token 兜底。
  if (p && p.models != null && Number.isFinite(Number(p.models))) {
    const ratio = Math.max(0, Math.min(1, Number(p.models) / o.plentyModels));
    return { fullness: Math.round(ratio * 100), source: 'models' };
  }
  if (p && Number.isFinite(Number(p.usedToday))) {
    const used = Math.max(0, Math.min(1, Number(p.usedToday) / o.fullDayTokens));
    return { fullness: Math.round((1 - used) * 100), source: 'tokens' };
  }
  return { fullness: null, source: '' };
}

/** 今日增量：state.usage 是**累计**不是当日，所以用「跨日基线」把自己算回今天。 */
function dailyUsage(state, now, file) {
  const F = file || USAGE_FILE;
  const total = usedTokens(state);
  const d = todayKey(now);
  let f = null;
  try { f = JSON.parse(fs.readFileSync(F, 'utf8')); } catch (_) {}
  // 跨日、或累计变小（state 被重置/删过 usage）、或没记录 → 重新立基线
  if (!f || f.day !== d || total < Number(f.base || 0)) {
    f = { day: d, base: total, at: Date.now() };
    try { fs.mkdirSync(path.dirname(F), { recursive: true }); fs.writeFileSync(F, JSON.stringify(f, null, 2), 'utf8'); } catch (_) {}
  }
  return { total, today: Math.max(0, total - Number(f.base || 0)), day: d, base: Number(f.base || 0) };
}

/** 给 body.cjs 用的同步快照：ok 表示拿到真实额度读数（模型清单或 token 账）。 */
function snapshot(state, c) {
  const o = cfg(c);
  const cache = readCache(o);
  const du = dailyUsage(state, Date.now());
  const hasUsed = du.today > 0 || du.total > 0;
  if (cache.ok && cache.stale) probe(o).catch(() => {});     // 过期就在后台补一次
  const models = cache.ok ? cache.models : null;
  if (models == null && !hasUsed) return { ok: false, error: cache.error || 'no-signal' };
  const f = fullness({ models, usedToday: du.today, ...o });
  return {
    ok: true,
    models,
    usedToday: du.today,
    usedTotal: du.total,
    fullness: f.fullness,
    source: f.source,
    at: cache.ok ? cache.at : 0,
    stale: cache.ok ? cache.stale : true,
  };
}

module.exports = { DEFAULTS, CACHE, USAGE_FILE, cfg, probe, readCache, usedTokens, dailyUsage, fullness, snapshot, todayKey };
