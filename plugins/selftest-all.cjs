#!/usr/bin/env node
'use strict';
/**
 * 全部能力插件 · 一条命令全量自检（v2 · 清单驱动）
 *   node plugins/selftest-all.cjs
 * 判据：①目录集合 == manifest 集合；②每个插件装载成功（health.ok）；
 *       ③lib 有导出、script 有 run() 且入口存在；④事件总线可用且单个监听器异常不影响其他监听器。
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const REG = require('./index.js');

const results = [];
function chk(name, fn) { try { fn(); results.push({ name, ok: true }); } catch (e) { results.push({ name, ok: false, err: e && e.message }); } }

const dirs = fs.readdirSync(__dirname, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
const reg = REG.list().slice().sort();
chk('目录集合 == manifest 集合', () => assert.deepStrictEqual(dirs, reg, '目录: ' + dirs.join(',') + ' / manifest: ' + reg.join(',')));

const health = REG.health();
chk('插件内核健康（无装载失败/无缺失依赖）', () => assert.strictEqual(health.ok, true, JSON.stringify(health.plugins.filter((p) => !p.ok))));
chk('health 总数 == manifest 总数', () => assert.strictEqual(health.total, reg.length));

for (const p of health.plugins) {
  if (p.kind === 'script') {
    chk('script ' + p.id + ' 有 run() 且入口存在', () => {
      const m = REG.map[p.id];
      assert.ok(m && typeof m.run === 'function', 'run 缺失');
      assert.ok(m.entry && fs.existsSync(m.entry), '入口不存在: ' + m.entry);
    });
  } else {
    chk('lib ' + p.id + ' 有导出', () => {
      const m = REG.map[p.id];
      assert.ok(m !== undefined && m !== null, '导出为空');
    });
  }
}

chk('清单 manifest() 与 health() 顺序/数量一致', () => {
  const m = REG.manifest();
  assert.strictEqual(m.length, health.total);
  assert.deepStrictEqual(m.map((x) => x.id), health.plugins.map((x) => x.id));
});

chk('事件总线：on/emit/off 正常', () => {
  const hits = [];
  const off = REG.on('selftest:ping', (payload) => hits.push(payload));
  const r = REG.emit('selftest:ping', { n: 1 });
  assert.strictEqual(r.delivered, 1);
  assert.deepStrictEqual(hits, [{ n: 1 }]);
  off();
  REG.emit('selftest:ping', { n: 2 });
  assert.strictEqual(hits.length, 1);
});

chk('事件总线：单个监听器抛错被隔离，其他监听器照常收到', () => {
  let good = 0;
  const offBad = REG.on('selftest:boom', () => { throw new Error('listener boom'); });
  const offGood = REG.on('selftest:boom', () => { good++; });
  const r = REG.emit('selftest:boom', {});
  offBad(); offGood();
  assert.strictEqual(r.delivered, 1);
  assert.strictEqual(r.failed, 1);
  assert.strictEqual(good, 1);
});

const fail = results.filter((r) => !r.ok);
for (const r of results) console.log('  [' + (r.ok ? 'OK  ' : 'FAIL') + '] ' + r.name + (r.ok ? '' : ' → ' + r.err));
console.log('\n' + (fail.length ? 'FAIL - ' + fail.length + ' / ' + results.length : 'PASS - ' + results.length + ' checks  (插件 ' + health.total + ' 个，内核 v' + REG.runtime.schema + ')'));
process.exit(fail.length ? 1 : 0);
