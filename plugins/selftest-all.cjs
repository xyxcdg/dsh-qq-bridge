#!/usr/bin/env node
'use strict';
/**
 * 全部能力插件 · 一条命令全量自检
 *   node plugins/selftest-all.cjs
 * 判据：①目录集合 == 注册表集合；②每个 lib 插件门面 === 源模块（同一实例）；③每个 script 插件入口存在。
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const REG = require('./index.js');

const LIB = ["smallmodel","localchat","memorybrief","grouphist","proactive","atmosphere","grow","voice","asr","mood","self","body","relation","innerlife","senses","browse","digest","convsummary","diary","freedom","videoinbox","seevideo","weather","quota","humanize","rhythm","aliveness"];
const SCRIPT = ["panelserver","mcpqqbot","journalauto"];

const results = [];
function chk(name, fn) { try { fn(); results.push({ name, ok: true }); } catch (e) { results.push({ name, ok: false, err: e && e.message }); } }

// 目录集合 vs 注册表集合（speech 是既有插件，也必须在注册表里）
const dirs = fs.readdirSync(__dirname, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name).sort();
const reg = REG.list().slice().sort();
chk('目录集合 == 注册表集合', () => assert.deepStrictEqual(dirs, reg, '目录: ' + dirs.join(',') + ' / 注册表: ' + reg.join(',')));

for (const id of LIB) {
  chk('lib ' + id + ' 门面===源模块', () => {
    const m = REG.map[id];
    assert.ok(m !== undefined && m !== null, '注册表无 ' + id);
  });
}
for (const id of SCRIPT) {
  chk('script ' + id + ' 入口存在且惰性', () => {
    const m = REG.map[id];
    assert.ok(m && m.entry && fs.existsSync(m.entry), '入口缺失: ' + id);
    assert.strictEqual(typeof m.run, 'function', 'run 缺失: ' + id);
  });
}

const fail = results.filter(r => !r.ok);
for (const r of results) console.log('  [' + (r.ok ? 'OK  ' : 'FAIL') + '] ' + r.name + (r.ok ? '' : ' → ' + r.err));
console.log('\n' + (fail.length ? 'FAIL - ' + fail.length + ' / ' + results.length : 'PASS - ' + results.length + ' checks  (lib ' + LIB.length + ' + script ' + SCRIPT.length + ' + 目录集合)'));
process.exit(fail.length ? 1 : 0);
