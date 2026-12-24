'use strict';
/**
 * core/capabilities.cjs —— 能力注册表
 * -------------------------------------------------------------------------
 * v2 插件系统的「函数出口」：插件把可复用的函数注册成命名能力，
 * 其它插件 / 内核 / 社区插件通过 cap.call('speech.bubbles', text) 调用。
 *  - 能力名用点分命名空间（'speech.compose'、'mind.noteThought'）；
 *  - 注册时校验覆盖，重复注册报错（避免悄悄换实现导致「改了没生效」）；
 *  - 调用时若能力不存在，抛带清晰信息的错（调用方据此降级，绝不静默返回 undefined）。
 * 这是「工作能力不落」的载体：DSH 执行、发送、状态读写都注册成能力，
 * 社区插件也能用，但用不到就按缺能力降级。
 */

function createCapabilities(opts) {
  const o = opts || {};
  const caps = new Map();
  const log = o.log || { debug() {}, warn() {} };

  function register(name, fn, meta) {
    if (typeof name !== 'string' || !name) throw new Error('能力名必须是非空字符串');
    if (typeof fn !== 'function') throw new Error('能力 ' + name + ' 必须是函数');
    if (caps.has(name)) throw new Error('能力已存在，拒绝静默覆盖: ' + name + '（请先 unregister 或改名）');
    caps.set(name, { fn, meta: meta || {} });
    return true;
  }

  function unregister(name) { return caps.delete(name); }

  function has(name) { return caps.has(name); }

  function call(name, ...args) {
    const c = caps.get(name);
    if (!c) throw new Error('能力不存在: ' + name);
    return c.fn(...args);
  }

  function list() {
    return Array.from(caps.entries()).map(([name, c]) => ({ name, meta: c.meta }));
  }

  return { register, unregister, has, call, list, size: () => caps.size };
}

module.exports = { createCapabilities };
