#!/usr/bin/env node
'use strict';
/** journalauto 自检：独立入口，只验入口文件存在 + run 可用，绝不触发运行。 */
const assert = require('assert');
const fs = require('fs');
const mod = require('./index.js');
assert.ok(mod && mod.entry, 'entry 缺失');
assert.ok(fs.existsSync(mod.entry), '入口文件不存在: ' + mod.entry);
assert.strictEqual(typeof mod.run, 'function', 'run 缺失');
console.log('PASS journalauto  (script entry ok)');
