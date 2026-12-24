'use strict';
/**
 * core/bus.cjs —— 事件总线
 * -------------------------------------------------------------------------
 * v2 的解耦核心：能力/插件之间不互相直接调用，统一走事件。
 *  - on/off/emit，支持 `*` 通配监听；
 *  - 每个监听器抛错都被隔离（记入 errorLog），不影响其它监听器，也影响不发者；
 *  - 单测可直接断言 delivered/failed。
 */

function createBus(opts) {
  const o = opts || {};
  const listeners = new Map();
  const errors = [];

  function on(event, fn) {
    if (typeof event !== 'string' || typeof fn !== 'function') throw new TypeError('on(event, fn) 需要字符串与函数');
    if (!listeners.has(event)) listeners.set(event, []);
    listeners.get(event).push(fn);
    return () => off(event, fn);
  }

  function off(event, fn) {
    const arr = listeners.get(event);
    if (!arr) return false;
    const i = arr.indexOf(fn);
    if (i >= 0) arr.splice(i, 1);
    return true;
  }

  function emit(event, payload) {
    const targets = [];
    const direct = listeners.get(event);
    if (direct) targets.push(...direct);
    const wild = listeners.get('*');
    if (wild) targets.push(...wild);
    if (!targets.length) return { event, delivered: 0, failed: 0 };
    let delivered = 0, failed = 0;
    for (const fn of targets) {
      try { fn(payload, event); delivered++; }
      catch (e) { failed++; errors.push({ event, at: Date.now(), error: String((e && e.message) || e) }); if (errors.length > 100) errors.shift(); }
    }
    return { event, delivered, failed };
  }

  return {
    on, off, emit,
    errors: () => errors.slice(-20),
    events: () => Array.from(listeners.keys()),
  };
}

module.exports = { createBus };
