'use strict';
/**
 * core/plugin-host.cjs —— v2 声明式插件内核（schema 3）
 * -------------------------------------------------------------------------
 * 与 v1 的 plugins/runtime.cjs 的区别（为什么是「重新设计」）：
 *  1) 插件从「一个模块 = 一堆函数」升级为**有生命周期的包**：
 *     setup(ctx) 可选返回 { capabilities } 自动注册；tick(ctx)/dispose(ctx) 可选。
 *  2) 引入**能力注册表**（ctx.cap）与**钩子**（ctx.hook / host.runHooks）：
 *     插件之间不再互相 require，而是通过命名能力与钩子协作，可替换、可测试。
 *  3) 传入的 ctx 携带 log/bus/scheduler/state/app，插件拿到的是同一套内核设施。
 *  4) 单个插件 setup 抛错只标 health=failed，绝不影响其它插件与主流程。
 * manifest.json（schema 3）是唯一真源；entry 指向模块文件。
 */

const fs = require('fs');
const path = require('path');

const SCHEMA = 3;
const KINDS = new Set(['capability', 'pack', 'mind', 'speech', 'executor', 'channel', 'service', 'community']);

function loadManifest(file) {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (raw.schema !== SCHEMA) throw new Error('插件清单 schema 必须是 ' + SCHEMA + '，实际 ' + raw.schema);
  if (!Array.isArray(raw.plugins) || !raw.plugins.length) throw new Error('插件清单为空');
  const seen = new Set();
  for (const p of raw.plugins) {
    if (!p || typeof p.id !== 'string' || !/^[a-z][a-z0-9_.-]*$/.test(p.id)) throw new Error('非法插件 id: ' + JSON.stringify(p && p.id));
    if (seen.has(p.id)) throw new Error('插件 id 重复: ' + p.id);
    seen.add(p.id);
    if (!KINDS.has(p.kind)) throw new Error('插件 ' + p.id + ' 的 kind 非法: ' + p.kind);
    if (typeof p.entry !== 'string' || !p.entry) throw new Error('插件 ' + p.id + ' 缺 entry');
    if (p.requires != null && !Array.isArray(p.requires)) throw new Error('插件 ' + p.id + ' requires 必须是数组');
  }
  for (const p of raw.plugins) {
    for (const dep of (p.requires || [])) {
      if (dep === p.id) throw new Error('插件 ' + p.id + ' 依赖自己');
      if (!seen.has(dep)) throw new Error('插件 ' + p.id + ' 依赖不存在的 ' + dep);
    }
  }
  return raw;
}

/**
 * @param {object} o
 * @param {string} o.root 插件清单所在目录
 * @param {object} o.manifest 已解析清单（或传 manifestPath）
 * @param {object} o.services { log, bus, scheduler, state, cap, app }
 */
function createPluginHost(o) {
  const opts = o || {};
  const root = opts.root || __dirname;
  const svc = opts.services || {};
  const log = (svc.log || { info() {}, warn() {}, error() {}, child() { return this; } });
  const manifest = opts.manifest || loadManifest(path.join(root, opts.manifestPath || 'manifest.json'));
  const loaded = new Map();       // id -> { rec, mod }
  const hooks = new Map();        // hookName -> fn[]
  const hookErrors = [];

  function makeCtx(item) {
    const id = item.id;
    const pLog = log.child ? log.child('pack:' + id) : log;
    const ctx = {
      id,
      kind: item.kind,
      config: item.config || {},
      log: pLog,
      bus: svc.bus,
      scheduler: svc.scheduler,
      state: svc.state,
      app: svc.app || {},
      cap: svc.cap,
      /** 注册一个钩子监听（返回值不强制）。 */
      hook(name, fn) {
        if (typeof name !== 'string' || typeof fn !== 'function') throw new Error('hook(name, fn) 参数错误');
        if (!hooks.has(name)) hooks.set(name, []);
        hooks.get(name).push({ id, fn });
        return () => {
          const arr = hooks.get(name) || [];
          const i = arr.findIndex((h) => h.fn === fn);
          if (i >= 0) arr.splice(i, 1);
        };
      },
      /** 便捷：按名称取一个能力调用器。 */
      use(name) {
        if (!svc.cap || !svc.cap.has(name)) return null;
        return (...args) => svc.cap.call(name, ...args);
      },
      /** 触发一个钩子（插件内部也可用）。 */
      fire: (name, payload) => runHooks(name, payload),
    };
    return ctx;
  }

  function runHooks(name, payload) {
    const arr = hooks.get(name);
    if (!arr || !arr.length) return payload;
    let cur = payload;
    for (const h of arr) {
      try {
        const r = h.fn(cur);
        if (r !== undefined && r !== null) cur = r;
      } catch (e) {
        hookErrors.push({ hook: name, plugin: h.id, at: Date.now(), error: String((e && e.message) || e) });
        if (hookErrors.length > 50) hookErrors.shift();
        log.warn('钩子 ' + name + ' 的监听(' + h.id + ')抛错: ' + (e && e.message));
      }
    }
    return cur;
  }

  function loadOne(item) {
    const rec = { id: item.id, kind: item.kind, entry: item.entry, ok: false, error: '', caps: [] };
    let mod = null;
    try {
      const abs = path.resolve(root, item.entry);
      mod = require(abs);
      if (!mod) throw new Error('模块为空');
      const ctx = makeCtx(item);
      let ret = null;
      if (typeof mod.setup === 'function') ret = mod.setup(ctx);
      else if (typeof mod === 'function') ret = mod(ctx);
      else if (mod && typeof mod === 'object') ret = mod; // 纯对象：直接把导出当能力集合
      // setup 可返回 capabilities 映射，自动注册
      const caps = (ret && ret.capabilities) || (mod && mod.capabilities) || null;
      if (caps && svc.cap) {
        for (const cname of Object.keys(caps)) {
          const full = cname.indexOf('.') >= 0 ? cname : (item.id + '.' + cname);
          if (typeof caps[cname] !== 'function') continue;
          if (!svc.cap.has(full)) { svc.cap.register(full, caps[cname], { plugin: item.id }); rec.caps.push(full); }
        }
      }
      rec.ok = true;
      loaded.set(item.id, { rec, mod, ctx });
    } catch (e) {
      rec.error = String((e && e.stack) || (e && e.message) || e).split('\n')[0];
      loaded.set(item.id, { rec, mod: null, ctx: null });
      log.warn('插件装载失败 ' + item.id + ': ' + rec.error);
    }
    return rec;
  }

  function load() {
    // 依赖拓扑：先装无依赖/被依赖的。简单做法：多轮直到稳定。
    const items = manifest.plugins.slice();
    const done = new Set();
    let guard = 0;
    while (done.size < items.length && guard++ < items.length + 2) {
      for (const item of items) {
        if (done.has(item.id)) continue;
        const deps = item.requires || [];
        if (deps.every((d) => done.has(d))) { loadOne(item); done.add(item.id); }
      }
    }
    // 剩余（依赖环/缺失）也尝试装，标依赖问题
    for (const item of items) if (!done.has(item.id)) { loadOne(item); done.add(item.id); }
    // 依赖健康复核
    for (const item of manifest.plugins) {
      const r = loaded.get(item.id);
      if (!r || !r.rec.ok) continue;
      const bad = (item.requires || []).filter((d) => { const x = loaded.get(d); return !x || !x.rec.ok; });
      if (bad.length) { r.rec.ok = false; r.rec.error = '依赖失败/缺失: ' + bad.join(', '); }
    }
    return health();
  }

  function get(id) { const r = loaded.get(id); return r && r.rec.ok ? r.mod : null; }

  function health() {
    const plugins = manifest.plugins.map((p) => {
      const r = loaded.get(p.id);
      return { id: p.id, kind: p.kind, ok: Boolean(r && r.rec.ok), error: (r && r.rec.error) || '', caps: (r && r.rec.caps) || [] };
    });
    const failed = plugins.filter((p) => !p.ok);
    return { ok: failed.length === 0, total: plugins.length, loaded: plugins.length - failed.length, failed: failed.length, plugins, hookErrors: hookErrors.slice(-10) };
  }

  function tickAll() {
    for (const [, r] of loaded) {
      if (!r.rec.ok || !r.mod || typeof r.mod.tick !== 'function') continue;
      try { const v = r.mod.tick(r.ctx); if (v && typeof v.catch === 'function') v.catch((e) => log.warn('插件 tick 异常 ' + r.rec.id + ': ' + (e && e.message))); }
      catch (e) { log.warn('插件 tick 异常 ' + r.rec.id + ': ' + (e && e.message)); }
    }
  }

  function dispose() {
    for (const [, r] of loaded) {
      if (r.rec.ok && r.mod && typeof r.mod.dispose === 'function') { try { r.mod.dispose(r.ctx); } catch (_) {} }
    }
    hooks.clear();
  }

  return { schema: SCHEMA, root, manifest, load, get, health, runHooks, tickAll, dispose, hooks: () => Array.from(hooks.keys()) };
}

module.exports = { SCHEMA, KINDS, loadManifest, createPluginHost };
