#!/usr/bin/env node
'use strict';
/** convsummary 自检：门面必须与源模块是同一实例（行为零变化）。 */
const assert = require('assert');
const mod = require('./index.js');
const orig = require('../../conv-summary.cjs');
assert.strictEqual(mod, orig, '门面必须与源模块是同一实例');
const t = typeof mod;
assert(t === 'function' || (t === 'object' && mod !== null), '导出为空');
console.log('PASS convsummary  (' + t + ')');
