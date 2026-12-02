'use strict';
/**
 * test-localchat-search.cjs — 钉住「本地模型联网搜索」的三条线：
 *   1) 什么话该搜（天气/新闻/百科），什么话绝不能搜（余额/名单/本机路径）；
 *   2) 搜到了：资料块真的进了模型请求，且回答里带着来源信息；
 *   3) 搜不到：默认抛错回落大模型，绝不硬答（strict:false 才允许不带资料继续）。
 * 用 stub ollama（本地 http）代替真模型，避免依赖 ollama 在跑；搜索用注入的假实现，不碰网络。
 */
const http = require('http');
const L = require('./localchat.cjs');

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('[OK] ' + name + (extra ? '  ' + extra : '')); }
  else { fail++; console.log('[FAIL] ' + name + (extra ? '  ' + extra : '')); }
}

// ---------- 1) 判据 ----------
const cfg = { maxChars: 80, search: { enabled: true } };
const mustSearch = ['九江天气怎么样', '最近有什么新闻', '量子纠缠是什么', 'iPhone 17 出了吗', '今天有什么热点'];
for (const t of mustSearch) ok('该搜: ' + t, L.searchIntent(t, cfg) === true);
const mustNot = ['余额还有多少', '文艺部名单整理一下', '为什么呀', '你今天怎么这么可爱', '我的文件放哪了', '晚安啦'];
for (const t of mustNot) ok('不该搜: ' + t, L.searchIntent(t, cfg) === false);

ok('isCasual 放行联网问句', L.isCasual('九江天气怎么样', { cfg }).reason === 'web-search');
ok('本地事实仍走 API', !L.isCasual('余额还有多少', { cfg }).ok);
ok('干活仍走 API（任务词优先）', !L.isCasual('帮我查一下明天的天气', { cfg }).ok);
ok('关掉搜索开关就回落原判据', L.isCasual('九江天气怎么样', { cfg: { maxChars: 80, search: { enabled: false } } }).ok === false);

// ---------- 2/3) chat() 与 stub ollama ----------
let lastBody = null;
const server = http.createServer((req, res) => {
  let b = '';
  req.on('data', (c) => { b += c; });
  req.on('end', () => {
    try { lastBody = JSON.parse(b); } catch (_) { lastBody = null; }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ message: { content: '九江今天多云，24 度左右，挺舒服的' }, eval_count: 18, prompt_eval_count: 640 }));
  });
});

function fakeSearch(items) {
  const calls = [];
  const fn = async (q) => { calls.push(q); return { ok: !!items, query: q, source: 'fake', ms: 5, items: items || [], error: items ? '' : 'boom' }; };
  fn.calls = calls;
  return fn;
}

const FAKE_ITEMS = [
  { title: '九江天气预报（weather.com.cn）', site: 'weather.com.cn', snippet: '10/24 周六 多云 24℃/17℃' },
  { title: '九江一周天气（tianmao）', site: 'tianmao.cn', snippet: '未来一周多云为主' },
];

(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const base = { baseUrl: 'http://127.0.0.1:' + port, model: 'stub', timeoutMs: 5000, search: { enabled: true } };

  // 搜到了
  const f1 = fakeSearch(FAKE_ITEMS);
  const r1 = await L.chat({ text: '九江天气怎么样', cfg: base, searchImpl: f1 });
  const sys1 = lastBody && lastBody.messages[0] && lastBody.messages[0].content;
  ok('搜到了会调用搜索', f1.calls.length === 1, JSON.stringify(f1.calls));
  ok('资料块进了模型请求', /【联网查到的资料】/.test(String(sys1)) && /九江天气预报/.test(String(sys1)));
  ok('联网时回答口径变成"按资料答"', /数字\/日期\/价格只能用资料里出现过的/.test(String(sys1)) && /不要列点/.test(String(sys1)));
  ok('回答正常返回', !!r1.text, r1.text);
  ok('返回里带来源信息', r1.search && r1.search.source === 'fake' && r1.search.items === 2, JSON.stringify(r1.search));

  // 不该搜的就不搜
  const f2 = fakeSearch(FAKE_ITEMS);
  const r2 = await L.chat({ text: '我刚刚去跑步了', cfg: base, searchImpl: f2 });
  ok('闲聊不触发搜索', f2.calls.length === 0);
  ok('闲聊请求里没有资料块', !/【联网查到的资料】/.test(String(lastBody.messages[0].content)));
  ok('闲聊仍返回', !!r2.text);

  // 搜失败 -> strict 抛错（回落 API）
  const f3 = fakeSearch(null);
  let threw = '';
  try { await L.chat({ text: '九江天气怎么样', cfg: base, searchImpl: f3 }); } catch (e) { threw = e.message; }
  ok('搜失败默认抛错（回落大模型）', /联网搜索失败/.test(threw), threw);

  // strict:false -> 允许不带资料继续
  const f4 = fakeSearch(null);
  const r4 = await L.chat({ text: '九江天气怎么样', cfg: Object.assign({}, base, { search: { enabled: true, strict: false } }), searchImpl: f4 });
  ok('strict:false 时不抛错', !!r4.text);
  ok('strict:false 时没有资料块', !/【联网查到的资料】/.test(String(lastBody.messages[0].content)));

  server.close();
  console.log('---');
  console.log(pass + ' 通过 / ' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('测试崩了: ' + e.stack); process.exit(2); });
