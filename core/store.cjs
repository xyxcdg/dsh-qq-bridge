'use strict';
/**
 * core/store.cjs —— 原子状态存储
 * -------------------------------------------------------------------------
 * v2 里所有持久状态（会话映射、自我状态、额度、换代纪要）走这里，
 * 替换 bridge.js 里散落的 fs.writeFileSync(state, ...)。
 * 关键纪律（来自 v1 踩过的坑）：
 *  - 原子写：先写临时文件再 rename，避免写一半被读坏；
 *  - 启动读到坏 JSON 时**先备份**再落默认值，绝不把坏数据当正常数据静默吞掉；
 *  - 只序列化可安全 JSON 的值，函数/undefined 会被剔除。
 */

const fs = require('fs');
const path = require('path');
const { parseJson, isObj } = require('./util.cjs');

function createStore(opts) {
  const o = opts || {};
  const file = o.file || path.join(process.cwd(), 'state.json');
  const defaults = isObj(o.defaults) ? o.defaults : {};
  const backupOnCorrupt = o.backupOnCorrupt !== false;
  let cache = null;
  let loadedAt = 0;
  let dirty = false;

  function backup(file, reason) {
    try {
      if (!backupOnCorrupt || !fs.existsSync(file)) return;
      const ts = new Date().toISOString().replace(/[:.]/g, '-');
      const bak = file + '.bak-' + reason + '-' + ts;
      fs.copyFileSync(file, bak);
      return bak;
    } catch (_) { return null; }
  }

  function load() {
    if (cache) return cache;
    let data = defaults;
    try {
      if (fs.existsSync(file)) {
        const raw = fs.readFileSync(file, 'utf8');
        const parsed = parseJson(raw, null);
        if (isObj(parsed)) data = mergeDeep(defaults, parsed);
        else { backup(file, 'corrupt'); }
      }
    } catch (e) {
      backup(file, 'read-error');
      data = defaults;
    }
    cache = data;
    loadedAt = Date.now();
    return data;
  }

  function mergeDeep(a, b) {
    const out = { ...a };
    for (const k of Object.keys(b)) {
      if (isObj(b[k]) && isObj(out[k])) out[k] = mergeDeep(out[k], b[k]);
      else out[k] = b[k];
    }
    return out;
  }

  function get() { return load(); }

  function save(next) {
    if (isObj(next)) cache = next;
    const obj = isObj(cache) ? cache : defaults;
    try {
      const tmp = file + '.tmp-' + process.pid + '-' + Date.now();
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
      fs.renameSync(tmp, file);
      dirty = false;
      return true;
    } catch (e) {
      try { fs.unlinkSync(file + '.tmp-' + process.pid + '-' + Date.now()); } catch (_) {}
      throw e;
    }
  }

  /** 改一小段：取当前 → 改 → 落盘。传 patch 对象做浅合并（深层用 mergeDeep）。 */
  function patch(fn) {
    const cur = load();
    let next = cur;
    if (typeof fn === 'function') next = fn(cur) || cur;
    else if (isObj(fn)) next = mergeDeep(cur, fn);
    save(next);
    return next;
  }

  return { file, load, get, save, patch, isLoaded: () => loadedAt > 0, markDirty: () => { dirty = true; } };
}

module.exports = { createStore };
