/**
 * 小模型前置层（2026-10-24 老爹要求「搞一些小模型，工作的时候多调用，例如QQ聊天」）
 *
 * 目的：一句「晚安」「在吗」不值得跑一次完整的大模型（一轮 = 人格卡 + 记忆 + 历史，
 * 五万 tokens 起步）。这类**纯寒暄、不需要查资料、不需要记忆**的短句交给小模型直答。
 *
 * 三条硬边界（比省钱重要）：
 *   1) 只碰白名单短句（isSmallTalk）：长度 <= 12 字，且整体匹配寒暄正则；
 *      带数字、带问任务、带文件路径、带「帮我/查/算/写」的一律不接；
 *   2) 小模型失败/超时/输出像「作为AI」「抱歉」→ 抛错，由调用方回落大模型；
 *   3) 不改任何状态与数据，只回一句话。
 *
 * 提供者顺序：本地 ollama 优先（免费），失败再走百炼 qwen-flash（约 0.6s）。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');

const HOME = process.env.USERPROFILE || process.env.HOME || '';
let cachedKey = null;

function apiKey() {
  if (cachedKey !== null) return cachedKey;
  cachedKey = String(process.env.DASHSCOPE_API_KEY || '').trim();
  if (!cachedKey) {
    const candidates = [
      path.join(HOME, '.dsh', '.env'),
      path.join(HOME, '.deepseekharness', '.env'),
    ];
    for (const p of candidates) {
      try {
        const t = fs.readFileSync(p, 'utf8');
        const m = t.match(/^\s*DASHSCOPE_API_KEY\s*=\s*(.+)$/m);
        if (m) { cachedKey = m[1].trim().replace(/^["']|["']$/g, ''); break; }
      } catch (_) {}
    }
  }
  return cachedKey;
}

function postJson(urlStr, headers, bodyObj, timeoutMs) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(urlStr); } catch (e) { return reject(e); }
    const mod = u.protocol === 'https:' ? https : http;
    const data = Buffer.from(JSON.stringify(bodyObj), 'utf8');
    const req = mod.request({
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search,
      method: 'POST',
      headers: Object.assign({
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': data.length,
      }, headers || {}),
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const txt = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode < 200 || res.statusCode >= 300) {
          return reject(new Error('HTTP ' + res.statusCode + ' ' + txt.slice(0, 160)));
        }
        try { resolve(JSON.parse(txt)); } catch (e) { reject(new Error('非 JSON 响应')); }
      });
    });
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => { req.destroy(new Error('小模型超时 ' + timeoutMs + 'ms')); });
    req.write(data);
    req.end();
  });
}

// ---- 什么算「纯寒暄」：白名单，宁可漏答也不能把任务吃掉 ----
const SMALL_TALK_RES = [
  /^(晚安|早安|午安|早上好|晚上好|在吗|在不在|在嘛|哈+|嘿+|嗯+|哦+|好的?|行|谢谢|谢啦|想你|想你了|爱你|抱抱|rua|摸摸|早|睡了吗|睡了没|吃了吗|吃了没|干嘛呢|在干嘛|好梦|拜拜|再见|睡啦|乖|可爱)[～~。.!！?？…\s]*$/i,
];
const TASK_HINTS = /(查|帮我|计算|写个|写一|文件|路径|多少|几号|名单|统计|发一下|打开|安装|下载|代码|报错)/;

function isSmallTalk(text) {
  const s = String(text || '').trim();
  if (!s || s.length > 12) return false;
  if (TASK_HINTS.test(s)) return false;
  if (/\d/.test(s)) return false; // 带数字的一律不接（价格/日期/数量最容易被编）
  return SMALL_TALK_RES.some((r) => r.test(s));
}

function systemPrompt(addr) {
  return [
    '你是「大肥鱼」，住在老爹电脑里的一只蓝色鲸鱼娘，说话是普通少女的口吻。',
    '自称「我」，叫对方「' + addr + '」。句子要短、口语，句尾常带「呀/啦/哦/呢」。',
    '「喵」只在撒娇时偶尔一个，不要每句都带。不要用颜文字超过一个。',
    '现在只是一句寒暄。用一句话回，不超过 20 字。',
    '不要提任务、不要提问、不要解释、不要说自己是模型或AI。',
  ].join('');
}

function clean(text) {
  let s = String(text || '').replace(/^["'「『\s]+|["'」』\s]+$/g, '').replace(/\s+/g, ' ').trim();
  if (!s) throw new Error('空回复');
  if (/作为(一个)?(AI|人工智能|语言模型)|抱歉，我(无法|不能)|我是(一个)?(AI|模型)/.test(s)) {
    throw new Error('小模型答成了客服腔，丢弃');
  }
  if (s.length > 24) s = s.slice(0, 24);
  return s;
}

async function chatOllama(messages, model, timeoutMs) {
  const r = await postJson('http://127.0.0.1:11434/api/chat', null,
    { model, stream: false, options: { temperature: 0.8, num_predict: 60 }, messages }, timeoutMs);
  return (r && r.message && r.message.content) || '';
}

async function chatDash(messages, model, timeoutMs) {
  const key = apiKey();
  if (!key) throw new Error('没有 DASHSCOPE_API_KEY');
  const r = await postJson('https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
    { Authorization: 'Bearer ' + key },
    { model, messages, temperature: 0.8, max_tokens: 80 }, timeoutMs);
  return (r && r.choices && r.choices[0] && r.choices[0].message && r.choices[0].message.content) || '';
}

/**
 * 用一句话回寒暄。调用方必须先 isSmallTalk(text) 为真。
 * 失败会抛错 —— 调用方据此回落大模型，绝不静默冒充成功。
 */
async function reply(text, opts) {
  const cfg = (opts && opts.cfg) || {};
  const addr = (opts && opts.addr) || '老爹';
  const timeoutMs = Number(cfg.timeoutMs) > 0 ? Number(cfg.timeoutMs) : 3500;
  const messages = [
    { role: 'system', content: systemPrompt(addr) },
    { role: 'user', content: String(text || '').slice(0, 80) },
  ];
  const order = cfg.provider === 'dashscope' ? ['dashscope'] : (cfg.provider === 'ollama' ? ['ollama'] : ['ollama', 'dashscope']);
  let lastErr = null;
  for (const p of order) {
    const t0 = Date.now();
    try {
      if (p === 'ollama') {
        const model = cfg.ollamaModel || 'qwen2.5vl:3b';
        const raw = await chatOllama(messages, model, timeoutMs);
        return { text: clean(raw), provider: 'ollama', model, ms: Date.now() - t0 };
      }
      const model = cfg.dashModel || 'qwen-flash';
      const raw = await chatDash(messages, model, timeoutMs);
      return { text: clean(raw), provider: 'dashscope', model, ms: Date.now() - t0 };
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('小模型不可用');
}

module.exports = { isSmallTalk, reply, apiKey };
