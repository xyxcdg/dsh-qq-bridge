'use strict';
/**
 * core/scheduler.cjs —— 定时调度（带命名与生命周期）
 * -------------------------------------------------------------------------
 * v2 把 bridge.js 里散落的 setInterval 收进内核：统一命名、可清除、可 unref、
 * 启动/停止有生命周期，避免「忘了清导致进程挂不住」的隐患。
 */

function createScheduler(opts) {
  const o = opts || {};
  const timers = new Map();
  const log = o.log || { debug() {}, warn() {} };

  function every(name, ms, fn, opt) {
    const o2 = opt || {};
    clear(name);
    const id = setInterval(() => {
      try { const r = fn(); if (r && typeof r.catch === 'function') r.catch((e) => log.warn('定时任务 ' + name + ' 异常: ' + (e && e.message))); }
      catch (e) { log.warn('定时任务 ' + name + ' 异常: ' + (e && e.message)); }
    }, Math.max(1, Number(ms) || 1000));
    if (id.unref) id.unref();
    timers.set(name, { id, ms: Number(ms) || 0, fn: o2.fnLabel || name });
    return id;
  }

  function after(name, ms, fn) {
    clear(name);
    const id = setTimeout(() => { try { const r = fn(); if (r && typeof r.catch === 'function') r.catch((e) => log.warn('延时任务 ' + name + ' 异常: ' + (e && e.message))); } catch (e) { log.warn('延时任务 ' + name + ' 异常: ' + (e && e.message)); } }, Math.max(1, Number(ms) || 0));
    if (id.unref) id.unref();
    timers.set(name, { id, ms: Number(ms) || 0, once: true, fn });
    return id;
  }

  function clear(name) {
    const t = timers.get(name);
    if (t) { clearInterval(t.id); clearTimeout(t.id); timers.delete(name); return true; }
    return false;
  }

  function clearAll() { for (const [, t] of timers) { clearInterval(t.id); clearTimeout(t.id); } timers.clear(); }

  function list() {
    return Array.from(timers.keys()).map((name) => { const t = timers.get(name); return { name, ms: t.ms, once: Boolean(t.once) }; });
  }

  return { every, after, clear, clearAll, list, active: () => timers.size };
}

module.exports = { createScheduler };
