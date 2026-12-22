/**
 * fastchat.cjs — 一次性轻量模型调用（给「要不要接一句」这种只需一句判断的场景）
 *
 * 为什么：群搭话原来每次 spawn 一整个 DSH headless 进程（实测 23~102 秒），
 * 消息在等模型的时候早就聊过去了。这里直接 POST OpenAI 兼容的 /chat/completions，
 * 同样的 group/group 模型实测 6~8 秒。
 *
 * 纪律：
 *   1) 只返回模型文本，不挂会话、不带工具；
 *   2) 任何异常（网络/HTTP/非 JSON/空响应/超时）都 reject，由调用方回落原链路，不静默吞掉；
 *   3) 不把 apiKey 写进日志；不读取环境代理。
 */
'use strict';

const http = require('http');
const https = require('https');

function endpointUrl(baseUrl) {
  const base = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!base) throw new Error('fastChat baseUrl 为空');
  return /\/chat\/completions$/i.test(base) ? base : base + '/chat/completions';
}

function buildBody(opts) {
  const o = opts || {};
  const body = {
    model: String(o.model || '').trim(),
    messages: Array.isArray(o.messages) ? o.messages : [{ role: 'user', content: String(o.prompt || '') }],
    stream: false,
  };
  if (Number.isFinite(Number(o.maxTokens)) && Number(o.maxTokens) > 0) body.max_tokens = Math.floor(Number(o.maxTokens));
  if (Number.isFinite(Number(o.temperature))) body.temperature = Number(o.temperature);
  return body;
}

function contentFromResponse(j) {
  if (!j || !Array.isArray(j.choices) || !j.choices[0]) return '';
  const m = j.choices[0].message;
  if (m && typeof m.content === 'string') return m.content;
  if (m && Array.isArray(m.content)) {
    return m.content.map((x) => (x && typeof x.text === 'string' ? x.text : '')).join('');
  }
  return '';
}

function chat(opts) {
  const o = opts || {};
  return new Promise((resolve, reject) => {
    let url;
    try { url = new URL(endpointUrl(o.baseUrl)); } catch (e) { reject(e); return; }
    const body = buildBody(o);
    if (!body.model) { reject(new Error('fastChat model 为空')); return; }
    const data = Buffer.from(JSON.stringify(body), 'utf8');
    const headers = {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': data.length,
    };
    if (o.apiKey) headers.Authorization = 'Bearer ' + o.apiKey;
    const lib = url.protocol === 'https:' ? https : http;
    const req = lib.request({
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port || undefined,
      path: url.pathname + url.search,
      method: 'POST',
      headers,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const txt = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode < 200 || res.statusCode >= 300) {
          reject(new Error('HTTP ' + res.statusCode + ' ' + txt.slice(0, 180)));
          return;
        }
        let j;
        try { j = JSON.parse(txt); } catch (_) { reject(new Error('响应不是 JSON')); return; }
        const content = contentFromResponse(j);
        if (!content && content !== 0) { reject(new Error('响应没有 choices[0].message.content')); return; }
        resolve(String(content).trim());
      });
    });
    const timeoutMs = Number(o.timeoutMs) > 0 ? Number(o.timeoutMs) : 30000;
    req.setTimeout(timeoutMs, () => req.destroy(new Error('fastChat 超时 ' + timeoutMs + 'ms')));
    req.on('error', reject);
    req.end(data);
  });
}

module.exports = { endpointUrl, buildBody, contentFromResponse, chat };
