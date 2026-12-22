'use strict';
/**
 * qq-bridge 内部能力插件内核（v2）
 * ---------------------------------
 * 设计目标：把「插件」从一张手写的 require 表，升级为可声明、可诊断、可容错的运行时。
 *  - manifest.json 是唯一注册表（id/kind/module/description）；
 *  - 启动时逐个装载，单个插件 require 失败只把它标成 error，不拖垮整个桥接；
 *  - 提供 health() 给自检/面板看：总插件数、已装载、失败项、缺失依赖；
 *  - 提供最小事件总线 on/off/emit，任何监听器抛错都隔离在自己的事件里。
 * 纪律：保持旧 index.js 的 map/get/list/manifest 兼容，不改变 bridge.js 里各模块的导出形状。
 */
const fs = require('fs');
const path = require('path');

const SCHEMA = 2;
const KINDS = new Set(['lib', 'script']);

function loadManifest(root, manifestPath) {
  const p = manifestPath || path.join(root, 'manifest.json');
  const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
  if (raw.schema !== SCHEMA) throw new Error('unsupported plugin manifest schema: ' + raw.schema);
  if (!Array.isArray(raw.plugins) || !raw.plugins.length) throw new Error('plugin manifest has no plugins');
  const seen = new Set();
  for (const item of raw.plugins) {
    if (!item || typeof item.id !== 'string' || !/^[a-z][a-z0-9_-]*$/.test(item.id)) throw new Error('invalid plugin id: ' + JSON.stringify(item && item.id));
    if (seen.has(item.id)) throw new Error('duplicate plugin id: ' + item.id);
    seen.add(item.id);
    if (!KINDS.has(item.kind)) throw new Error('invalid plugin kind for ' + item.id + ': ' + item.kind);
    if (typeof item.module !== 'string' || !item.module) throw new Error('plugin missing module: ' + item.id);
    if (item.requires != null && !Array.isArray(item.requires)) throw new Error('plugin requires must be an array: ' + item.id);
  }
  for (const item of raw.plugins) {
    for (const dep of (item.requires || [])) {
      if (dep === item.id) throw new Error('plugin depends on itself: ' + item.id);
      if (!seen.has(dep)) throw new Error('plugin ' + item.id + ' requires missing plugin: ' + dep);
    }
  }
  return raw;
}

function createRuntime(opts) {
  const options = opts || {};
  const root = options.root || __dirname;
  const manifestData = options.manifest || loadManifest(root, options.manifestPath);
  const map = Object.create(null);
  const meta = new Map();
  const listeners = new Map();
  const eventErrors = [];

  for (const item of manifestData.plugins) {
    const rec = { id: item.id, kind: item.kind, description: item.description || '', requires: item.requires || [], ok: false, error: '', modulePath: item.module, entry: '' };
    let mod = null;
    try {
      const abs = path.resolve(root, item.module);
      mod = require(abs);
      if (!mod || (typeof mod !== 'object' && typeof mod !== 'function')) throw new Error('module export is empty');
      if (item.kind === 'script') {
        if (typeof mod.run !== 'function') throw new Error('script plugin missing run()');
        if (!mod.entry && typeof item.entry === 'string') mod.entry = path.resolve(root, item.entry);
        if (!mod.entry) throw new Error('script plugin missing entry');
        rec.entry = mod.entry;
      }
      rec.ok = true;
      map[item.id] = mod;
    } catch (e) {
      rec.error = String((e && e.message) || e);
      map[item.id] = null;
    }
    meta.set(item.id, rec);
  }

  // 依赖健康检查：插件自身装载成功但依赖缺失/失败时，健康报告标 degraded（不强行卸载，保留已有行为）。
  for (const rec of meta.values()) {
    if (!rec.ok) continue;
    const bad = rec.requires.filter((dep) => { const d = meta.get(dep); return !d || !d.ok; });
    if (bad.length) { rec.ok = false; rec.error = 'missing or failed dependencies: ' + bad.join(', '); }
  }

  function get(id) { return map[id] || null; }
  function list() { return manifestData.plugins.map((p) => p.id); }
  function manifest() {
    return manifestData.plugins.map((p) => {
      const m = map[p.id];
      if (p.kind === 'script' && m && typeof m.run === 'function') return { id: p.id, kind: 'script', entry: m.entry };
      return { id: p.id, kind: p.kind };
    });
  }
  function health() {
    const plugins = [];
    for (const p of manifestData.plugins) {
      const rec = meta.get(p.id);
      plugins.push({ id: rec.id, kind: rec.kind, ok: rec.ok, error: rec.error || '', entry: rec.entry || '' });
    }
    const failed = plugins.filter((p) => !p.ok);
    return { ok: failed.length === 0, total: plugins.length, loaded: plugins.length - failed.length, failed: failed.length, plugins, eventErrors: eventErrors.slice(-10) };
  }
  function on(event, fn) {
    if (typeof event !== 'string' || typeof fn !== 'function') throw new TypeError('on(event, fn) requires string and function');
    if (!listeners.has(event)) listeners.set(event, new Set());
    listeners.get(event).add(fn);
    return () => off(event, fn);
  }
  function off(event, fn) {
    const set = listeners.get(event);
    if (set) set.delete(fn);
    return !!set;
  }
  function emit(event, payload) {
    const set = listeners.get(event);
    if (!set) return { event, delivered: 0, failed: 0 };
    let delivered = 0, failed = 0;
    for (const fn of Array.from(set)) {
      try { fn(payload, event); delivered++; } catch (e) { failed++; eventErrors.push({ event, at: Date.now(), error: String((e && e.message) || e) }); if (eventErrors.length > 50) eventErrors.shift(); }
    }
    return { event, delivered, failed };
  }

  return { schema: SCHEMA, root, manifestData, map, meta, get, list, manifest, health, on, off, emit };
}

module.exports = { SCHEMA, KINDS, loadManifest, createRuntime };
