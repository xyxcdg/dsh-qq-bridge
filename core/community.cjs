'use strict';
/**
 * core/community.cjs —— 社区插件桥（v2「允许搭载社区插件融合」的落点）
 * -------------------------------------------------------------------------
 * 目的：让第三方写的插件能挂到 QQ 桥的内核上，复用它的能力（发消息、跑 DSH、
 * 调度、事件、状态），而不用改桥接本体。
 *
 * 支持的契约（自动识别，任一即可）：
 *   1) 原生契约（推荐）：  module.exports = { id, config?, register(ctx) }
 *   2) 函数式：            module.exports = function (ctx) { ... }
 *   3) setup 式：          module.exports = { id, setup(ctx) }
 *   4) cordis 兼容外观：   module.exports = { name, apply(ctx, config) }  —— 只提供
 *      cordis 风格 ctx 的一个子集（logger/on/emit/setInterval/service/inject/get）。
 *      **注意**：这不是完整的 cordis 运行时；真正依赖 DSH 宿主全部 API 的插件会在
 *      setup 里抛错 → 这里如实标 skipped + reason，绝不假装加载成功。
 *
 * ctx（社区插件拿到的）提供：
 *   id, logger, config,
 *   on(event, fn) / off / emit(event, payload),      // 事件总线
 *   setInterval(ms, fn, name?) / setTimeout(ms, fn, name?),  // 命名调度，随内核生命周期
 *   cap(name) -> (...args)=>...      // 调宿主能力（如 'exec.dsh'、'send.message'、'mind.noteThought'）
 *   hasCap(name), registerCap(name, fn)   // 注册自己的新能力
 *   state() 只读取状态, fire(hook, payload) 触发钩子
 *   send(channelKey, text) 若宿主注册了发送能力则可用
 *
 * 纪律：单个插件加载失败只标 failed + reason，不影响其它插件；扫描目录/白名单可配。
 */

const fs = require('fs');
const path = require('path');

function detectContract(mod) {
  if (!mod) return 'empty';
  if (typeof mod === 'function') return 'function';
  if (typeof mod.register === 'function') return 'register';
  if (typeof mod.setup === 'function') return 'setup';
  if (typeof mod.apply === 'function') return 'apply';
  return 'unknown';
}

function createCommunityHost(o) {
  const opts = o || {};
  const dirs = (opts.dirs || []).filter(Boolean);
  const allow = Array.isArray(opts.allow) && opts.allow.length ? opts.allow : null;
  const log = opts.log || { info() {}, warn() {}, child() { return this; } };
  const svc = opts.services || {};
  const maxPlugins = Number.isFinite(Number(opts.maxPlugins)) ? Number(opts.maxPlugins) : 50;
  const records = [];   // { id, path, contract, ok, error, reason }

  function makeCtx(id, config) {
    const cLog = log.child ? log.child('community:' + id) : log;
    let n = 0;
    const ctx = {
      id,
      name: id,
      config: config || {},
      logger: cLog,
      on: (ev, fn) => (svc.bus ? svc.bus.on(ev, fn) : () => {}),
      off: (ev, fn) => (svc.bus ? svc.bus.off(ev, fn) : false),
      emit: (ev, p) => (svc.bus ? svc.bus.emit(ev, p) : { delivered: 0 }),
      setInterval: (ms, fn, name) => (svc.scheduler ? svc.scheduler.every(id + ':' + (name || ('t' + (++n))), ms, fn) : null),
      setTimeout: (ms, fn, name) => (svc.scheduler ? svc.scheduler.after(id + ':' + (name || ('o' + (++n))), ms, fn) : null),
      // cordis 风格别名
      service: (name) => ({ call: (...a) => (svc.cap ? svc.cap.call(name, ...a) : undefined) }),
      inject: () => {},
      get: (name) => (svc.cap && svc.cap.has(name) ? (...a) => svc.cap.call(name, ...a) : undefined),
      cap: (name) => {
        if (!svc.cap || !svc.cap.has(name)) return (..._a) => { throw new Error('能力不存在: ' + name); };
        return (...a) => svc.cap.call(name, ...a);
      },
      hasCap: (name) => Boolean(svc.cap && svc.cap.has(name)),
      registerCap: (name, fn) => { if (svc.cap && !svc.cap.has(name)) svc.cap.register(name, fn, { community: id }); },
      state: () => (svc.state ? svc.state.get() : {}),
      fire: (hook, payload) => (opts.runHooks ? opts.runHooks(hook, payload) : payload),
      send: (channelKey, text) => { if (svc.cap && svc.cap.has('send.message')) return svc.cap.call('send.message', channelKey, text); throw new Error('宿主未提供 send.message 能力'); },
    };
    return ctx;
  }

  function fileId(file) {
    return path.basename(file).replace(/\.(c?js|mjs)$/i, '');
  }

  async function loadOne(file) {
    const id = fileId(file);
    if (allow && !allow.includes(id) && !allow.includes(path.basename(file))) {
      records.push({ id, path: file, contract: '-', ok: false, skipped: true, reason: 'not-in-allow' });
      return;
    }
    let mod = null;
    try {
      if (/\.mjs$/i.test(file)) {
        // ESM 用动态 import（异步）——保持与 CJS 内核可共存
        mod = await import(require('url').pathToFileURL(file).href);
        if (mod && mod.default && typeof mod.default === 'object') mod = { ...mod.default, ...mod };
      } else {
        delete require.cache[require.resolve(file)];
        mod = require(file);
      }
    } catch (e) {
      records.push({ id, path: file, contract: '?', ok: false, error: String((e && e.message) || e) });
      log.warn('社区插件 require 失败 ' + id + ': ' + (e && e.message));
      return;
    }
    const contract = detectContract(mod);
    const config = (mod && (mod.config || mod.defaults)) || {};
    const ctx = makeCtx(id, config);
    try {
      if (contract === 'function') { const r = mod(ctx); if (r && typeof r.then === 'function') await r; }
      else if (contract === 'register') { const r = mod.register(ctx); if (r && typeof r.then === 'function') await r; }
      else if (contract === 'setup') { const r = mod.setup(ctx); if (r && typeof r.then === 'function') await r; }
      else if (contract === 'apply') { const r = mod.apply(ctx, config); if (r && typeof r.then === 'function') await r; }
      else { throw new Error('未知插件契约（需要 register/setup/apply/函数导出之一）'); }
      records.push({ id, path: file, contract, ok: true });
      log.info('社区插件已装载 ' + id + '（契约 ' + contract + '）');
    } catch (e) {
      records.push({ id, path: file, contract, ok: false, error: String((e && e.stack) || (e && e.message) || e).split('\n')[0] });
      log.warn('社区插件 setup 失败 ' + id + ': ' + (e && e.message));
    }
  }

  function listFiles(dir) {
    const out = [];
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return out; }
    for (const ent of ents) {
      const full = path.join(dir, ent.name);
      if (ent.name.startsWith('.') || ent.name === 'node_modules' || ent.name === 'README.md') continue;
      if (ent.isFile() && /\.(c?js|mjs)$/i.test(ent.name)) out.push(full);
      else if (ent.isDirectory()) {
        // 目录包：优先 index.* / package.json main
        let pkgMain = null;
        try { const pkg = JSON.parse(fs.readFileSync(path.join(full, 'package.json'), 'utf8')); pkgMain = pkg.main; } catch (_) {}
        const cand = [pkgMain, 'index.cjs', 'index.js', 'index.mjs'].map((x) => x && path.join(full, x)).filter((x) => x && fs.existsSync(x));
        if (cand.length) out.push(cand[0]);
      }
    }
    return out;
  }

  async function load() {
    records.length = 0;
    let count = 0;
    for (const dir of dirs) {
      for (const file of listFiles(dir)) {
        if (count >= maxPlugins) { log.warn('社区插件数量超过上限 ' + maxPlugins + '，后续跳过'); break; }
        await loadOne(file);
        count++;
      }
    }
    return health();
  }

  function health() {
    const ok = records.filter((r) => r.ok).length;
    const failed = records.filter((r) => !r.ok && !r.skipped).length;
    const skipped = records.filter((r) => r.skipped).length;
    return { ok: failed === 0, total: records.length, loaded: ok, failed, skipped, plugins: records.slice() };
  }

  return { dirs, load, health, records: () => records.slice() };
}

module.exports = { createCommunityHost, detectContract };
