'use strict';
// 群搭话快通道（fastchat.cjs）：不启动 DSH、直接请求 OpenAI 兼容 /chat/completions。
const assert = require('assert');
const http = require('http');
const FC = require('./fastchat.cjs');

let pass = 0;
const t = async (name, fn) => {
  try { await fn(); console.log('  ok   ' + name); pass++; }
  catch (e) { console.log('  FAIL ' + name + ' -> ' + e.message); process.exitCode = 1; }
};

(async () => {
  await t('endpointUrl 补 /chat/completions 且去尾斜杠', () => {
    assert.strictEqual(FC.endpointUrl('http://127.0.0.1:3425/v1/'), 'http://127.0.0.1:3425/v1/chat/completions');
    assert.strictEqual(FC.endpointUrl('http://x/v1/chat/completions'), 'http://x/v1/chat/completions');
    assert.throws(() => FC.endpointUrl(''));
  });
  await t('buildBody：prompt/model/max_tokens/temperature', () => {
    const b = FC.buildBody({ model: 'group/group', prompt: '只回 SKIP', maxTokens: 64, temperature: 0.2 });
    assert.strictEqual(b.model, 'group/group');
    assert.strictEqual(b.max_tokens, 64);
    assert.strictEqual(b.temperature, 0.2);
    assert.strictEqual(b.stream, false);
    assert.deepStrictEqual(b.messages, [{ role: 'user', content: '只回 SKIP' }]);
  });
  await t('contentFromResponse：字符串与分段 content', () => {
    assert.strictEqual(FC.contentFromResponse({ choices: [{ message: { content: '好' } }] }), '好');
    assert.strictEqual(FC.contentFromResponse({ choices: [{ message: { content: [{ text: 'a' }, { text: 'b' }] } }] }), 'ab');
    assert.strictEqual(FC.contentFromResponse({}), '');
  });
  await t('chat：真实 HTTP 往返与请求体', async () => {
    let got = null;
    const srv = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        got = { url: req.url, body: JSON.parse(Buffer.concat(chunks).toString('utf8')), auth: req.headers.authorization || '' };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: '  嗯，好呀  ' } }] }));
      });
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    try {
      const port = srv.address().port;
      const out = await FC.chat({ baseUrl: `http://127.0.0.1:${port}/v1`, model: 'group/group', prompt: 'hi', maxTokens: 32, timeoutMs: 3000 });
      assert.strictEqual(out, '嗯，好呀');
      assert.strictEqual(got.url, '/v1/chat/completions');
      assert.strictEqual(got.body.model, 'group/group');
      assert.strictEqual(got.body.messages[0].content, 'hi');
      assert.strictEqual(got.body.max_tokens, 32);
    } finally { srv.close(); }
  });
  await t('chat：HTTP 错误 reject', async () => {
    const srv = http.createServer((req, res) => { res.writeHead(500); res.end('boom'); });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    try {
      await assert.rejects(() => FC.chat({ baseUrl: `http://127.0.0.1:${srv.address().port}/v1`, model: 'm', prompt: 'hi', timeoutMs: 3000 }), /HTTP 500/);
    } finally { srv.close(); }
  });
  await t('chat：空 content reject（让调用方回落）', async () => {
    const srv = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"choices":[{"message":{"content":""}}]}'); });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    try {
      await assert.rejects(() => FC.chat({ baseUrl: `http://127.0.0.1:${srv.address().port}/v1`, model: 'm', prompt: 'hi', timeoutMs: 3000 }), /没有 choices/);
    } finally { srv.close(); }
  });
  console.log(pass + ' checks passed');
})();
