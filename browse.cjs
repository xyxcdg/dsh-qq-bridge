'use strict';
// 【2026-10-23】她闲着自己上网看看：桥接直接抓公开源，只把「一句话见闻」交给她，
// 不额外调用模型（零 token）、不把网页塞进上下文。失败就返回 {ok:false}，绝不编造。
// 【2026-10-23 老爹】看什么随她：源给得宽（AI 资讯 / 论文 / 开源项目 / 百科随机条目 / 闲句），
// 只把「明显的娱乐八卦爆料」这类标题丢掉，其余不设限。
const https = require('https');

function httpGet(url, timeoutMs = 9000, hops = 0) {
  return new Promise((resolve) => {
    if (hops > 3) return resolve({ code: -2, body: 'too many redirects' });
    const req = https.get(url, { timeout: timeoutMs, headers: { 'User-Agent': 'Mozilla/5.0 dafishu/1.0' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return resolve(httpGet(res.headers.location, timeoutMs, hops + 1));
      }
      let d = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { d += c; if (d.length > 400000) req.destroy(); });
      res.on('end', () => resolve({ code: res.statusCode, body: d }));
    });
    req.on('error', (e) => resolve({ code: 0, body: e.message }));
    req.on('timeout', () => { req.destroy(); resolve({ code: -1, body: 'timeout' }); });
  });
}

// 只丢「明显娱乐八卦」：不是不让她看别的，是别把爆料当见闻喂给她
const GOSSIP = /明星|绯闻|恋情|出轨|离婚|塌房|网红|八卦|爆料|综艺|选秀|恋综|吃瓜|小作文|私生活|饭圈/;

function clean(s) {
  return String(s == null ? '' : s).replace(/<!\[CDATA\[/g, '').replace(/\]\]>/g, '').replace(/\s+/g, ' ').trim();
}
function shuffle(a) { return a.slice().sort(() => Math.random() - 0.5); }
function pick(a) { return a[Math.floor(Math.random() * a.length)]; }
function ok(text) { const t = clean(text); return t && !GOSSIP.test(t) ? t : null; }

// 1) 量子位（中文 AI 资讯 RSS）
async function fromQbitai() {
  const r = await httpGet('https://www.qbitai.com/feed');
  if (r.code !== 200) return null;
  const items = r.body.match(/<item>[\s\S]*?<\/item>/g) || [];
  const titles = items.map((it) => {
    const m = it.match(/<title>([\s\S]*?)<\/title>/);
    return m ? clean(m[1]) : '';
  }).filter((t) => t && !GOSSIP.test(t)).slice(0, 10);
  if (!titles.length) return null;
  return '量子位在说：「' + pick(titles) + '」';
}

// 2) arXiv 最新论文（AI / 机器学习）
async function fromArxiv() {
  const url = 'https://export.arxiv.org/api/query?search_query=cat:cs.AI+OR+cat:cs.LG&sortBy=submittedDate&sortOrder=descending&max_results=5';
  const r = await httpGet(url, 12000);
  if (r.code !== 200) return null;
  const entries = r.body.match(/<entry>[\s\S]*?<\/entry>/g) || [];
  const list = entries.map((e) => {
    const t = e.match(/<title>([\s\S]*?)<\/title>/);
    const s = e.match(/<summary>([\s\S]*?)<\/summary>/);
    return { title: clean(t ? t[1] : ''), sum: clean(s ? s[1] : '') };
  }).filter((x) => x.title && !GOSSIP.test(x.title));
  if (!list.length) return null;
  const it = pick(list);
  return 'arXiv 新论文：「' + it.title.slice(0, 80) + '」' + (it.sum ? ' —— ' + it.sum.slice(0, 70) + '…' : '');
}

// 3) GitHub 上正在涨的开源项目
async function fromGithub() {
  const topic = pick(['llm', 'machine-learning', 'deep-learning', 'ai-agents', 'transformer']);
  const url = 'https://api.github.com/search/repositories?q=topic:' + topic + '&sort=stars&order=desc&per_page=10';
  const r = await httpGet(url, 10000);
  if (r.code !== 200) return null;
  const j = JSON.parse(r.body);
  const items = (j && Array.isArray(j.items) ? j.items : []).filter((x) => x && x.full_name);
  if (!items.length) return null;
  const it = pick(items);
  const desc = clean(it.description || '').slice(0, 60);
  return 'GitHub 上在涨的项目：' + it.full_name + '（★' + (it.stargazers_count || 0) + '）' + (desc ? ' —— ' + desc : '');
}

// 4) 奇客 Solidot（科技/科学新闻，中文）
async function fromSolidot() {
  const r = await httpGet('https://www.solidot.org/index.rss', 12000);
  if (r.code !== 200) return null;
  const items = r.body.match(/<item>[\s\S]*?<\/item>/g) || [];
  const titles = items.map((it) => {
    const m = it.match(/<title>([\s\S]*?)<\/title>/);
    return m ? clean(m[1]) : '';
  }).filter((t) => t && !GOSSIP.test(t)).slice(0, 12);
  if (!titles.length) return null;
  return 'Solidot 上看到：「' + pick(titles) + '」';
}

// 4b) 少数派（数码/效率/生活，中文）
async function fromSspai() {
  const r = await httpGet('https://sspai.com/feed', 12000);
  if (r.code !== 200) return null;
  const items = r.body.match(/<item>[\s\S]*?<\/item>/g) || [];
  const titles = items.map((it) => {
    const m = it.match(/<title>([\s\S]*?)<\/title>/);
    return m ? clean(m[1]) : '';
  }).filter((t) => t && !GOSSIP.test(t)).slice(0, 12);
  if (!titles.length) return null;
  return '少数派上看到：「' + pick(titles) + '」';
}

// 5) 一言（调剂）
async function fromHitokoto() {
  const r = await httpGet('https://v1.hitokoto.cn/?encode=json&c=i&c=k&c=d');
  if (r.code !== 200) return null;
  const j = JSON.parse(r.body);
  if (!j || !j.hitokoto) return null;
  const from = j.from ? '（' + j.from + '）' : '';
  return '读到一句话：「' + j.hitokoto + '」' + from;
}

const SOURCES = [
  { name: '量子位', fn: fromQbitai, ai: true },
  { name: 'arXiv', fn: fromArxiv, ai: true },
  { name: 'GitHub', fn: fromGithub, ai: true },
  { name: 'Solidot', fn: fromSolidot, ai: false },
  { name: '少数派', fn: fromSspai, ai: false },
  { name: '一言', fn: fromHitokoto, ai: false },
];

let lastSource = '';

/** 抓一条「今天的见闻」。成功返回 {ok:true, text, source}；全失败返回 {ok:false, error}。 */
async function browseOnce(preferName) {
  // 技术源与百科混着来，别总喂同一类；一言排后面兜底
  let order = shuffle(SOURCES);
  if (preferName) {
    const i = order.findIndex((s) => s.name === preferName);
    if (i > 0) order.unshift(order.splice(i, 1)[0]);
  } else {
    const i = order.findIndex((s) => s.name !== lastSource);
    if (i > 0) order.unshift(order.splice(i, 1)[0]);
  }
  const errs = [];
  for (const s of order) {
    try {
      const text = await s.fn();
      const safe = ok(text);
      if (safe) { lastSource = s.name; return { ok: true, text: safe.slice(0, 160), source: s.name }; }
      errs.push(s.name + ':空或八卦');
    } catch (e) { errs.push(s.name + ':' + (e && e.message)); }
  }
  return { ok: false, error: errs.join(' | ') };
}

module.exports = { browseOnce, GOSSIP };
