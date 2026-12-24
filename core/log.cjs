'use strict';
/**
 * core/log.cjs —— v2 结构化日志
 * -------------------------------------------------------------------------
 * 内核统一持有一条日志器：带级别、模块名、ISO 时间，行尾人类可读；
 * 保留最近 N 条到内存环形缓冲（health/自检直接看），可注入 sink（单测用内存 sink）。
 * 纪律：日志绝不写密钥；只记事实。
 */

const { iso } = require('./util.cjs');

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

/**
 * @param {{name?:string, level?:string, sink?:Function, ringMax?:number, ring?:Array}} opts
 * ring 可注入外部共享缓冲，供顶层 logger 与 child 共用一个 recent()。
 */
function createLog(opts) {
  const o = opts || {};
  const level = LEVELS[o.level] ? LEVELS[o.level] : LEVELS.info;
  const ring = o.ring || [];
  const ringMax = Number.isFinite(Number(o.ringMax)) ? Number(o.ringMax) : 300;
  const sink = typeof o.sink === 'function' ? o.sink : (line) => { try { process.stdout.write(line + '\n'); } catch (_) {} };
  const name = o.name || 'core';

  function emit(lvl, msg, extra) {
    if (LEVELS[lvl] < level) return;
    let line = '[' + iso(Date.now()) + '] [' + lvl.toUpperCase() + '] ' + (name ? name + ': ' : '') + String(msg == null ? '' : msg);
    if (extra != null) { try { line += ' ' + JSON.stringify(extra); } catch (_) { line += ' [extra]'; } }
    ring.push({ at: Date.now(), level: lvl, name, msg: String(msg == null ? '' : msg) });
    if (ring.length > ringMax) ring.shift();
    try { sink(line); } catch (_) {}
  }

  const logger = {
    name,
    level: o.level || 'info',
    debug: (m, x) => emit('debug', m, x),
    info: (m, x) => emit('info', m, x),
    warn: (m, x) => emit('warn', m, x),
    error: (m, x) => emit('error', m, x),
    recent: (n) => ring.slice(-(n || 20)),
    child(childName) {
      return createLog({ name: name ? name + ':' + childName : childName, level: o.level, sink, ringMax, ring });
    },
  };
  return logger;
}

module.exports = { createLog, LEVELS };
