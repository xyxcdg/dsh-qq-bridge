/**
 * grouphist.cjs — 群聊历史读入（2026-11-09 老爹要求「读取历史记录（派发给小模型辅助）」）
 *
 * 背景：桥接以前只看得到「本进程启动之后」收到的群消息（groupRecent 只留 6 条内存），
 * 而且没被 @ / 没带触发词的话连评估都进不去。人在聊天时是带着前因的，
 * 她只拿到最后一句话，接话就只能是随口的。
 *
 * 三条硬边界：
 *   1) 只读、只格式化，不改任何业务数据（名单/台账一律不碰）；
 *   2) 逐字保留发言人与正文（姓名/数字一个字符都不能改），小模型只做「压缩」不做「改写」；
 *   3) 任何一步失败都退回「原样列表」，绝不静默变成空上下文。
 */
'use strict';

const MAX_LINE = 90;      // 单条消息保留的字数（够看意思，又不把上下文撑爆）

function cleanText(s) {
  return String(s == null ? '' : s).replace(/\r/g, '').replace(/\s+/g, ' ').trim();
}

/** 把 OneBot 的 message 段数组/字符串压成一句话（图片、语音、文件都留个标记，不丢「有东西」这个事实）。 */
function segsToText(message, rawMessage) {
  if (Array.isArray(message)) {
    const parts = [];
    for (const s of message) {
      if (!s || !s.type) continue;
      if (s.type === 'text') parts.push(cleanText((s.data || {}).text));
      else if (s.type === 'image') parts.push('[图片]');
      else if (s.type === 'record') parts.push('[语音]');
      else if (s.type === 'video') parts.push('[视频]');
      else if (s.type === 'file') parts.push('[文件 ' + cleanText((s.data || {}).file || (s.data || {}).name || '') + ']');
      else if (s.type === 'at') parts.push('@' + cleanText((s.data || {}).qq));
      else if (s.type === 'reply') parts.push('[回复]');
      else if (s.type === 'face') parts.push('');
      else parts.push('[' + s.type + ']');
    }
    return cleanText(parts.join(''));
  }
  return cleanText(rawMessage || message || '');
}

/** get_group_msg_history 的一批 messages -> [{ at, name, uid, text }]（旧的在前）。 */
function parseHistory(data, selfQQ) {
  const arr = (data && (data.messages || data)) || [];
  if (!Array.isArray(arr)) return [];
  const out = [];
  for (const m of arr) {
    if (!m) continue;
    const sender = m.sender || {};
    const uid = String(sender.user_id || m.user_id || '');
    if (selfQQ && uid && uid === String(selfQQ)) continue;   // 她自己的话不进上下文，免得自我模仿
    const name = cleanText(sender.card || sender.nickname || uid || '?');
    const text = segsToText(m.message, m.raw_message);
    if (!text) continue;
    const at = Number(m.time ? m.time * 1000 : 0) || 0;
    out.push({ at, name, uid, text });
  }
  out.sort((a, b) => (a.at || 0) - (b.at || 0));
  return out;
}

/** 原样列表（小模型不可用时的兜底，也是喂给它的原文）。 */
function format(list, opts) {
  const o = opts || {};
  const max = Number(o.max) > 0 ? Number(o.max) : 20;
  const line = Number(o.maxLine) > 0 ? Number(o.maxLine) : MAX_LINE;
  const rows = (Array.isArray(list) ? list : []).slice(-max);
  return rows.map((r) => {
    const t = String(r.text || '');
    return String(r.name || '?') + '：' + (t.length > line ? t.slice(0, line) + '…' : t);
  }).join('\n');
}


// ---- 小模型压缩（老爹 2026-11-09「读取历史记录（派发给小模型辅助）」） ----
// 硬边界：只压缩、不改写；数字/时间/姓名必须原样；失败就退回原文，绝不返回空。
function postJson(urlStr, bodyObj, timeoutMs) {
  const http = require('http');
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(urlStr); } catch (e) { return reject(e); }
    const data = Buffer.from(JSON.stringify(bodyObj), 'utf8');
    const req = http.request({
      hostname: u.hostname, port: u.port || 80, path: u.pathname, method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': data.length },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const txt = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode < 200 || res.statusCode >= 300) return reject(new Error('HTTP ' + res.statusCode));
        try { resolve(JSON.parse(txt)); } catch (e) { reject(new Error('非 JSON')); }
      });
    });
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => req.destroy(new Error('本地模型超时')));
    req.write(data); req.end();
  });
}

async function summarizeWithLocal(text, opts) {
  const o = opts || {};
  const base = String(o.baseUrl || 'http://127.0.0.1:11434').replace(/\/$/, '');
  const model = o.model || 'qwen2.5:7b-instruct';
  const prompt = '下面是一段 QQ 群聊记录（一行一条，格式"名字：内容"）。请按时间顺序压成不超过 6 行要点，'
    + '写清"谁在说什么事/在问什么"。要求：人名、数字、时间、文件名、链接必须原样照抄，一个字都不许改；'
    + '不许推测、不许补全、不许编；没有内容的寒暄可以合并成一行。只输出要点，不要解释。\n\n' + text;
  const r = await postJson(base + '/api/generate', {
    model, prompt, stream: false,
    options: { temperature: 0.2, num_predict: Number(o.maxTokens) || 320, num_ctx: Number(o.numCtx) || 4096 },
  }, Number(o.timeoutMs) || 20000);
  const out = cleanText((r && r.response) || '');
  if (!out) throw new Error('本地模型空输出');
  return out;
}

module.exports = { segsToText, parseHistory, format, cleanText, summarizeWithLocal };