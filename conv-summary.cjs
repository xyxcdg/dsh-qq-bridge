// conv-summary.cjs —— 把一整段会话「切块 → 逐块摘要 → 合成」
//
// 为什么异步：实测本地 7B 生成只有 19~36 tok/s（prefill 1374~3313 tok/s）。
// 一段 10 万 tokens 的会话，同步摘要要 3 分钟以上 —— 放在回复链路里会把人卡死。
// 所以它只在**会话换代之后**跑：旧会话已经移进回收区，新会话照常聊，摘要慢慢补。
//
// 产出：给新会话一段「上次聊到的」（≤600 字），细节仍以工具/留档为准。
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const zlib = require('zlib');
const http = require('http');

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
// 【2026-12-02 修「换代记忆其实没进记忆」】原来只走 ollama:11434，而该服务已停 →
// 摘要静默失败 → 换代后新会话什么都读不到。改为优先走本机 Magpie 网关（OpenAI 兼容、免 key、
// 0 云端 token，实测 deepseek-v4.1-flash 可用），ollama 作兜底。BACKEND=auto|openai|ollama。
const BASE = process.env.OLLAMA_BASE || 'http://127.0.0.1:11434';
const MODEL = process.env.SUMMARY_MODEL || 'qwen2.5:7b-instruct';
const OPENAI_BASE = process.env.SUMMARY_OPENAI_BASE || 'http://127.0.0.1:3425/v1';
const OPENAI_MODEL = process.env.SUMMARY_OPENAI_MODEL || 'deepseek-v4.1-flash';
const BACKEND = String(process.env.SUMMARY_BACKEND || 'auto').toLowerCase();
const CHUNK_CHARS = Number(process.env.SUMMARY_CHUNK_CHARS) || 9000;
const MAX_CHUNKS = Number(process.env.SUMMARY_MAX_CHUNKS) || 40;
// 30 分钟窗口：换代时只保留最近 N 分钟内的对话；0/负数=不限（退回旧行为）
const RECENT_MINUTES = Number(process.env.SUMMARY_RECENT_MINUTES) || 30;

function decodeFrames(buf) {
  const starts = []; let i = 0;
  while ((i = buf.indexOf(MAGIC, i)) !== -1) { starts.push(i); i += 4; }
  let text = '';
  for (let k = 0; k < starts.length; k++) {
    const s = starts[k], e = k + 1 < starts.length ? starts[k + 1] : buf.length;
    try { text += zlib.zstdDecompressSync(buf.subarray(s, e)).toString('utf8'); } catch (_) {}
  }
  return text;
}

// 从会话目录里抽出「人说了什么 / 她回了什么」，别的（工具调用、usage、标题）都不要
function readSessionMessages(dir) {
  const fp = path.join(dir, 'session.v4.jsonl.zstd');
  if (!fs.existsSync(fp)) return { ok: false, error: '会话文件不存在: ' + fp };
  const evs = decodeFrames(fs.readFileSync(fp)).split('\n').filter(Boolean)
    .map((l) => { try { return JSON.parse(l); } catch (_) { return null; } }).filter(Boolean);
  // 【2026-10-25 实测修正】会话里的 assistant/message 混着 reasoning（思考稿）与 tool-call，
  // 直接拼 content 会把「The user's task is…」「需要先写记忆」当成她说过的话；
  // user/message 又混着整段注入（runtime context + 长期记忆 + 渠道规则），
  // 所以：回复只取 type=text，用户侧优先取「【本次任务】」之后的部分，注入块直接丢掉。
  const out = [];
  const items = [];   // {t:事件时间(ms), line:'对方：…'} —— 供 30 分钟窗口过滤用
  const textsOf = (c) => {
    if (typeof c === 'string') return [c];
    if (!Array.isArray(c)) return [];
    return c.filter((x) => x && x.type === 'text' && typeof x.text === 'string').map((x) => x.text);
  };
  const cleanUser = (t) => {
    // 技能目录/工具声明这类注入块整段删掉（它们不是对方说的话，混进摘要会污染事实）
    let s = t.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, ' ').trim();
    const i = s.indexOf('【本次任务】');
    if (i >= 0) return s.slice(i + 6).trim();
    if (/Current runtime context|## 长期记忆|【回复风格|【当前渠道|【本渠道任务边界|<available_skills>/.test(s)) return '';
    return s.trim();
  };
  for (const e of evs) {
    const t = e && e.type;
    if (t !== 'user/message' && t !== 'assistant/message') continue;
    // 【2026-10-25 实测修正】两种事件的结构不一样：
    //   assistant/message: { turn, step, message:{ role, content:[...] }, usage }
    //   user/message:      { content:[...], source:{kind:'user'}, role:'user', id }
    // 只认 data.message.content 会把**对方说的每一句话全丢掉**，摘要就变成她的独白，
    // 而模型只能从她自己的回话里反推对方说了什么（看起来像幻觉，其实是缺料）。
    const c = (e.data && e.data.message && e.data.message.content) || (e.data && e.data.content);
    const parts = textsOf(c).map((x) => (t === 'user/message' ? cleanUser(x) : x));
    const text = parts.filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const line = (t === 'user/message' ? '对方：' : '我：') + text.slice(0, 600);
    out.push(line);
    const ts = Number(e && e.time) || 0;
    if (ts > 0) items.push({ t: ts, line });
  }
  return { ok: true, messages: out, items };
}

function postJson(urlStr, body, timeoutMs) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const data = Buffer.from(JSON.stringify(body), 'utf8');
    const req = http.request({ hostname: u.hostname, port: u.port || 80, path: u.pathname, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': data.length }, timeout: timeoutMs || 300000 },
      (res) => { let b = ''; res.setEncoding('utf8'); res.on('data', (d) => { b += d; }); res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { reject(new Error('bad json: ' + b.slice(0, 160))); } }); });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.write(data); req.end();
  });
}

async function askOpenAI(system, user, maxTokens, json) {
  const body = {
    model: OPENAI_MODEL, stream: false, temperature: 0.1, max_tokens: maxTokens || 260,
    messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
  };
  if (json) body.response_format = { type: 'json_object' };
  const r = await postJson(OPENAI_BASE.replace(/\/$/, '') + '/chat/completions', body, 60000);
  const txt = (r && r.choices && r.choices[0] && r.choices[0].message && r.choices[0].message.content) || '';
  return { text: String(txt).trim(), inTok: (r && r.usage && r.usage.prompt_tokens) || 0, outTok: (r && r.usage && r.usage.completion_tokens) || 0 };
}

async function askOllama(system, user, maxTokens, json) {
  const body = {
    model: MODEL, stream: false, keep_alive: '10m',
    options: { temperature: 0.1, num_ctx: 32768, num_predict: maxTokens || 260 },
    messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
  };
  // 【2026-10-25】format:json 让 ollama 强制合法 JSON —— 这一条把「7B 自由发挥编故事」按住了一半。
  if (json) body.format = 'json';
  const r = await postJson(BASE.replace(/\/$/, '') + '/api/chat', body);
  return { text: ((r && r.message && r.message.content) || '').trim(), inTok: r.prompt_eval_count || 0, outTok: r.eval_count || 0 };
}

// 后端选择：auto=先 OpenAI(Magpie) 失败再 ollama；openai/ollama=强制。缓存「哪个活」以免每块都先失败一次。
let _backend = BACKEND === 'ollama' ? 'ollama' : (BACKEND === 'openai' ? 'openai' : null);
async function ask(system, user, maxTokens, json) {
  if (_backend === 'ollama') return askOllama(system, user, maxTokens, json);
  if (_backend === 'openai') return askOpenAI(system, user, maxTokens, json);
  // auto 首探：先 openai，探通即锁定；失败落回 ollama 并锁定
  try { const r = await askOpenAI(system, user, maxTokens, json); _backend = 'openai'; return r; }
  catch (e) { _backend = 'ollama'; return askOllama(system, user, maxTokens, json); }
}

function chunkLines(lines, limit) {
  const chunks = []; let cur = [], size = 0;
  for (const ln of lines) {
    const n = ln.length + 1;
    if (size + n > limit && cur.length) { chunks.push(cur); cur = []; size = 0; }
    cur.push(ln); size += n;
  }
  if (cur.length) chunks.push(cur);
  return chunks;
}

// 【2026-10-25 实测修正·重要】第一版让 7B「写一段纪要」，它给一段猫娘闲聊编出了
// 「迎新晚会记得把摄影曝光调高一档」——原文里一个字都没有。小模型做**摘要**必然编，
// 所以改成「只做摘录、只输出 JSON、由代码拼装」：模型没有自由发挥的空间。
const SYS_CHUNK = [
  '从下面的对话里摘录三类东西，只输出 JSON，不要任何解释：',
  '{"asks":["对方要求做、或我答应要做的事（要点，不超过25字）"],',
  ' "facts":["对话里明确出现过的数字/时间/地点/人名/结论（原样抄）"],',
  ' "open":["还没解决、或对方没回复的问题（不超过25字）"]}',
  '铁律：只摘录，不许推测、不许补充、不许写建议或「记得……」；',
  '一句话在原文里找不到就绝对不要写进去；某一类没有就给空数组 []。',
].join('\n');

/**
 * @param {{dir:string, chunkChars?:number, maxChunks?:number}} opts
 */
async function summarize(opts) {
  const o = opts || {};
  const t0 = Date.now();
  const r = readSessionMessages(o.dir);
  if (!r.ok) return { ok: false, error: r.error };
  if (!r.messages.length) return { ok: false, error: '会话里没有可摘要的对话', empty: true };

  // 【2026-12-02 需求】换代只保留最近 N 分钟（默认30）内的记忆：按事件时间戳裁窗口，
  // 以「会话最后一条消息的时间」为锚，而不是以墙钟 —— 换代时旧会话可能早已停更。
  const recentMin = (o.recentMinutes != null && o.recentMinutes !== '') ? Number(o.recentMinutes) : RECENT_MINUTES;
  const sessionTotal = r.messages.length;
  let lines = r.messages, windowed = false;
  if (recentMin > 0 && r.items && r.items.length) {
    const maxT = r.items[r.items.length - 1].t;   // items 按事件顺序，最后一条最新
    const cutoff = maxT - recentMin * 60 * 1000;
    const kept = r.items.filter((x) => x.t >= cutoff);
    if (kept.length && kept.length < r.items.length) {
      lines = kept.map((x) => x.line); windowed = true;
    }
  }
  const chunkChars = Number(o.chunkChars) || CHUNK_CHARS;
  let chunks = chunkLines(lines, chunkChars);
  let truncated = false;
  const maxChunks = Number(o.maxChunks) || MAX_CHUNKS;
  if (chunks.length > maxChunks) {
    const keep = chunks.slice(-maxChunks);
    truncated = true;
    lines = [].concat.apply([], keep);
    chunks = keep;
  }

  const buckets = { asks: [], facts: [], open: [] };
  let inTok = 0, outTok = 0, badJson = 0;
  for (let i = 0; i < chunks.length; i++) {
    const body = chunks[i].join('\n');
    const r1 = await ask(SYS_CHUNK, '第 ' + (i + 1) + '/' + chunks.length + ' 段对话：\n' + body, 260, true);
    inTok += r1.inTok; outTok += r1.outTok;
    let j = null;
    try { j = JSON.parse(r1.text); } catch (_) { badJson++; continue; }
    for (const k of ['asks', 'facts', 'open']) {
      const arr = Array.isArray(j && j[k]) ? j[k] : [];
      for (const x of arr) {
        const s = String(x || '').replace(/\s+/g, ' ').trim();
        if (s && s.length <= 80) buckets[k].push(s);
      }
    }
  }
  // 合成 = 去重 + 截断（代码做，不经过模型）：这样「合成」永远不会引入原文没有的东西
  const dedup = (arr, max) => {
    const seen = new Set(); const out = [];
    for (const s of arr) {
      const key = s.slice(0, 12);
      if (seen.has(key)) continue;
      seen.add(key); out.push(s);
      if (out.length >= max) break;
    }
    return out;
  };
  const asks = dedup(buckets.asks, 6);
  const facts = dedup(buckets.facts, 8);
  const open = dedup(buckets.open, 5);
  // 【2026-11-04 修「换代后她忘了刚才聊什么 ⇒ 只剩人格卡重演 ⇒ AI 味」】
  // 「要办的事/事实」这类抽取会把语气和上下文全丢掉；原话零幻觉，最能保住「刚才聊到哪」。
  // 只取最后 10 条、每条截 46 字，整块压到 430 字内 —— bridge.js 只把前 700 字喂回模型，必须排在最前。
  const recentRaw = (lines || []).slice(-10)
    .map((s) => String(s).replace(/\s+/g, ' ').trim().slice(0, 46))
    .filter(Boolean);
  const recentBlock = recentRaw.length ? ('最近原话（逐字）：' + recentRaw.join(' / ')).slice(0, 430) : '';
  const outLines = [];
  if (recentBlock) outLines.push(recentBlock);
  if (asks.length) outLines.push('要办的事：' + asks.join('；'));
  if (facts.length) outLines.push('确认的事实：' + facts.join('；'));
  if (open.length) outLines.push('还没解决：' + open.join('；'));
  const summary = outLines.length ? outLines.join('\n') : '这段基本是闲聊，没有待办、没有新事实。';
  return {
    ok: true, ms: Date.now() - t0, chunks: chunks.length, truncated, badJson,
    messages: lines.length, sessionTotal, windowed, recentMin,
    summary: summary.slice(0, 900),
    counts: { asks: asks.length, facts: facts.length, open: open.length },
    usedLocalTokens: { in: inTok, out: outTok }, cloudTokens: 0, model: (_backend === 'ollama' ? MODEL : OPENAI_MODEL), backend: _backend,
  };
}

/** 把纪要落盘（memory/conv/<channel>-<stamp>.md），返回路径 */
function save(chKey, res, baseDir) {
  const dir = path.join(baseDir || path.join(__dirname, 'memory', 'conv'));
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const name = String(chKey).replace(/[^a-zA-Z0-9_-]/g, '_') + '-' + stamp + '.md';
  const fp = path.join(dir, name);
  fs.writeFileSync(fp, '# 会话纪要 ' + chKey + ' · ' + new Date().toLocaleString('zh-CN', { hour12: false }) + '\n\n'
    + (res.summary || '(空)') + '\n\n---\n本地 ' + (res.usedLocalTokens ? res.usedLocalTokens.in + '+' + res.usedLocalTokens.out : '?')
    + ' tokens；' + (res.chunks || 0) + ' 块；' + Math.round((res.ms || 0) / 1000) + ' 秒；云端 0 token。\n', 'utf8');
  return fp;
}

module.exports = { summarize, readSessionMessages, save, decodeFrames, MODEL };

// ---- CLI：node conv-summary.cjs <会话目录> [--json] ----
if (require.main === module) {
  (async () => {
    const a = process.argv.slice(2);
    const dir = a.find((x) => !x.startsWith('--'));
    if (!dir) { console.log('用法：node conv-summary.cjs <会话目录> [--json]'); process.exit(2); }
    const res = await summarize({ dir });
    if (process.argv.includes('--json')) console.log(JSON.stringify(res, null, 2));
    else console.log(res.ok ? res.summary : '[失败] ' + res.error);
    process.exit(res.ok ? 0 : 1);
  })().catch((e) => { console.log('[异常] ' + e.message); process.exit(1); });
}
