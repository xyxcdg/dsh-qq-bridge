#!/usr/bin/env node
'use strict';
const assert = require('assert');
const E = require('./index.js');

assert.strictEqual(E.isSeriousReply('今天吃什么呀'), false);
assert.strictEqual(E.isSeriousReply('这件事要分 3 步，先把配置文件 C:\\x.yaml 改好，再重启，再验证'), true);
assert.strictEqual(E.isSeriousReply('第一行\n第二行\n第三行'), true);
assert.strictEqual(E.isSeriousReply('看看这里 https://example.com/a'), true);
assert.strictEqual(E.isSeriousReply('好哦'), false);
assert.strictEqual(E.isSeriousReply(''), false);

assert.strictEqual(E.midStickerChance({ speech: { extras: { midStickerChance: 0.06 } } }), 0.06);
assert.strictEqual(E.midStickerChance({ stickerMidChance: 0.12 }), 0.12);
assert.strictEqual(E.midStickerChance({}), 0);
assert.strictEqual(E.midStickerChance({ speech: { extras: { midStickerChance: 2 } } }), 1);

assert.strictEqual(E.endStickerChance(0.3, '好哦'), 0.3);
assert.ok(Math.abs(E.endStickerChance(0.3, '已完成：共 128 条记录，详见 C:\\out.xlsx') - 0.045) < 1e-9);
assert.strictEqual(E.endStickerChance(undefined, '好哦'), 0.6);

const p = E.progressPolicy({ progressDelayMs: 60000, progressIntervalMs: 60000 });
assert.deepStrictEqual(p, { enabled: true, delayMs: 60000, intervalMs: 60000, once: true });
assert.strictEqual(E.progressPolicy({ progressDelayMs: -1 }).enabled, false);
assert.strictEqual(E.progressPolicy({}).delayMs, 75000);
assert.strictEqual(E.STICKER_RECENCY_LIMIT, 20);
console.log('PASS expression  (' + Object.keys(E).length + ' exports)');
