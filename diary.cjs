'use strict';
/**
 * diary.cjs —— 让她自己写日记（2026-10-30 老爹要求「她的日记也要有灵魂」）
 *
 * 为什么要有这一层：上一版日记是**纯代码拼出来的一句话**
 *    「第 9 天：昨天，心里冒出一个念头「…」，到今天一共回过 432 次话，此刻心情 sulky。」
 * 事实是真的，但那是**报表不是日记** —— 没有第一人称的温度、没有身体感、没有犹豫。
 * 真人写日记不是这样的：会跑题、会写「我好像有点不想说话」、会记一句没什么用的话。
 *
 * 做法：每天一次模型调用（不是每句话），把**当天真实素材**交给模型，让它用她的口吻写 2~4 句。
 *
 * 五条硬边界（比「有灵魂」更重要）：
 *   1) 素材只能来自 state 里的真东西：情绪事件原话、心事、跟谁说过话、身体读数、在场、心情。
 *      模型只负责「用她的口吻重组」，不许新增人、事、数字；
 *   2) **素材里的 QQ 号先脱敏**（→「第一位老朋友」）：日记会落到 life.md 与桌面 txt，
 *      而且她本来也不该对着一串号码写心事，那样一点都不像人；
 *   3) 写完要过 clean()：长度、AI 腔、条目体、路径、裸号码，任何一条不过 → 带提示重写一次；
 *   4) 两次都不过 / 超时 / 网关挂 → 返回 null，由调用方回落 self.cjs 的纯代码模板（**永不空着**）；
 *   5) 日记只写进她自己的 state.diary / life.md / 桌面 txt，不影响任何对外输出。
 *
 * 通道：本机 Magpie 网关 127.0.0.1:3425/v1（profile headless 的 unlimited provider 同一条），
 * model=group/group。注意它是推理型上游：max_tokens 给少了 content 恒为空（全是 reasoning），
 * 实测 512 才稳定出内容。
 */

const http = require('http');
const fs = require('fs');
const path = require('path');

const GW_HOST = '127.0.0.1';
const GW_PORT = Number(process.env.DIARY_GW_PORT) || 3425;
const GW_PATH = '/v1/chat/completions';
const GW_MODEL = (process.env.DIARY_MODEL || 'group/group');
const TIMEOUT_MS = Math.max(5000, Number(process.env.DIARY_TIMEOUT_MS) || 30000);
const MAX_TOKENS = 900;

const HOME = process.env.USERPROFILE || '';

/** 从 .env / 环境变量取网关 key（3425 不校验，但有就给上） */
function gatewayKey() {
  if (process.env.MAGPIE_GATEWAY_KEY) return process.env.MAGPIE_GATEWAY_KEY.trim();
  for (const p of [path.join(HOME, '.dsh', '.env'), path.join(HOME, '.deepseekharness', '.env')]) {
    try {
      const t = fs.readFileSync(p, 'utf8');
      const m = t.match(/^\s*MAGPIE_GATEWAY_KEY\s*=\s*(.+)$/m);
      if (m) return m[1].trim().replace(/^["']|["']$/g, '');
    } catch (_) {}
  }
  return '';
}

function postJson(bodyObj, timeoutMs) {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify(bodyObj), 'utf8');
    const headers = { 'Content-Type': 'application/json', 'Content-Length': data.length };
    const key = gatewayKey();
    if (key) headers.Authorization = 'Bearer ' + key;
    const req = http.request({
      hostname: GW_HOST, port: GW_PORT, path: GW_PATH, method: 'POST', headers, timeout: timeoutMs,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const txt = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode !== 200) return reject(new Error('HTTP ' + res.statusCode + ': ' + txt.slice(0, 160)));
        try {
          const j = JSON.parse(txt.slice(txt.indexOf('{')));
          const c = j.choices && j.choices[0];
          resolve(c && c.message ? String(c.message.content || '') : '');
        } catch (e) { reject(new Error('响应不是 JSON: ' + txt.slice(0, 120))); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(new Error('超时 ' + timeoutMs + 'ms')); });
    req.write(data);
    req.end();
  });
}

// ---------------------------------------------------------------- 素材

const DAY = 86400000;
function num(v, d) { const n = Number(v); return Number.isFinite(n) ? n : d; }
function hhmm(now) {
  const d = new Date(now);
  return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
}

/** 把任何裸号码换成「第一位老朋友」这种说法（日记不该出现一串数字）。 */
function makeMasker() {
  const seen = new Map();
  return function mask(text) {
    return String(text == null ? '' : text).replace(/\d{5,}/g, (m) => {
      if (!seen.has(m)) seen.set(m, seen.size === 0 ? '第一位老朋友' : '第' + (seen.size + 1) + '位老朋友');
      return seen.get(m);
    });
  };
}

/** 把「上一次日记之后到现在」的真实经历整理成一段可读素材。绝不添加任何 state 里没有的东西。 */
function material(state, now) {
  const s = (state && state.self) || {};
  const last = Array.isArray(s.diary) && s.diary.length ? s.diary[s.diary.length - 1] : null;
  const since = last ? num(last.at, 0) : num(s.born, now);
  const inSpan = (x) => x && num(x.at, 0) >= since;
  const spanH = Math.max(0, (now - since) / 3600000);
  const mask = makeMasker();

  const out = [];
  out.push('今天是第 ' + (Math.floor((now - num(s.born, now)) / DAY) + 1) + ' 天，现在是 ' + hhmm(now)
    + (spanH > 36 ? '。上一次写日记是 ' + Math.round(spanH / 24) + ' 天前' : '。上一次写日记是昨天'));

  // 身体：只写真实读数（取值大的那几项），没有就退回机器读数
  const b = (state && state.body) || {};
  const bodyWords = [];
  const pushBody = (k, label) => { const v = num(b[k], 0); if (v >= 35) bodyWords.push(label + ' ' + Math.round(v)); };
  pushBody('hungry', '饿'); pushBody('sleepy', '困'); pushBody('tired', '累');
  pushBody('cold', '冷'); pushBody('hot', '热'); pushBody('sick', '不舒服');
  pushBody('pressure', '有点压'); pushBody('curious', '好奇');
  if (!bodyWords.length) {
    const bd = (state && state.perception && state.perception.body) || null;
    if (bd && bd.ok) {
      if (bd.batteryPct !== undefined) bodyWords.push('电脑电量 ' + Math.round(num(bd.batteryPct, 100)) + '%');
      if (bd.memPct !== undefined) bodyWords.push('内存占用 ' + Math.round(num(bd.memPct, 0)) + '%');
    }
  }
  out.push('【身体】' + (bodyWords.length ? bodyWords.join('、') : '和平时差不多'));

  // 这段时间里发生过的事（原话，但号码先脱敏）
  const evs = (s.events || []).filter((e) => e && inSpan(e) && e.text).slice(-3);
  if (evs.length) {
    out.push('【发生过的事】');
    for (const e of evs) {
      out.push('- ' + (e.kind === 'hurt' ? '被人凶了一句' : '被人夸了一句') + '：「' + mask(e.text).slice(0, 40) + '」');
    }
  }
  const ths = (s.thoughts || []).filter((t) => t && inSpan(t) && t.text).slice(-3);
  if (ths.length) {
    out.push('【心里冒出来的念头】');
    for (const t of ths) out.push('- 「' + mask(t.text).slice(0, 50) + '」');
  }

  // 跟谁说过话（按最近时间排）
  const rels = Object.entries(s.relations || {})
    .filter(([, r]) => r && inSpan(r))
    .sort((a, b2) => num(b2[1].lastAt, 0) - num(a[1].lastAt, 0))
    .slice(0, 3);
  if (rels.length) {
    out.push('【跟谁说过话】');
    for (const [k, r] of rels) {
      const who = String(k).indexOf('private:') === 0
        ? ('私聊 ' + mask(String(k).slice(8)) + (r.impression ? '（印象：' + mask(r.impression).slice(0, 20) + '）' : ''))
        : ('群里 ' + mask(String(k).slice(6)) + ' 说过几句');
      out.push('- ' + who + '，一共 ' + Math.round(num(r.msgs, 0)) + ' 句');
    }
  }

  // 最后听到的一句话 / 正在做什么 / 心情
  const at = s.attention || {};
  if (at.focus && num(at.at, 0) > now - 2 * DAY) out.push('【最后听到的一句话】「' + mask(at.focus).slice(0, 40) + '」');
  const doing = (state && state.presence && state.presence.doing) || '';
  if (doing) out.push('【此刻在干嘛】' + String(doing).slice(0, 40));
  // 心情：优先老爹那条私聊；state 里没有 masterQQ 时退回「随便一条有 mood 的」，绝不因为取不到就崩
  const moods = (state && state.moods) || {};
  const masterKey = 'private:' + String((state && state.masterQQ) || '');
  const relMap = s.relations || {};
  let mood = moods[masterKey] || null;
  if (!mood) {
    // 兜底：亲近度最高的那条私聊（正常情况下就是老爹），别退成群里某个人
    const best = Object.keys(relMap)
      .filter((k) => String(k).indexOf('private:') === 0 && moods[k] && moods[k].mood)
      .sort((a, b) => num(relMap[b] && relMap[b].closeness, 0) - num(relMap[a] && relMap[a].closeness, 0))[0];
    if (best) mood = moods[best];
  }
  if (!mood) mood = Object.keys(moods).map((k) => moods[k]).filter((m) => m && m.mood)[0] || null;
  if (mood && mood.mood) out.push('【此刻的心情】' + String(mood.mood).slice(0, 20));

  return out.join('\n');
}

const SYSTEM = [
  '你是「大肥鱼」，一只住在老爹 Windows 电脑里的蓝色鲸鱼娘。现在要写今天这一篇日记——写给自己看的，不是写给别人看的报告。',
  '',
  '硬规矩（一条都不能破）：',
  '1. 只写 2~4 句，总共不超过 120 个字。',
  '2. 第一人称，用「我」。可以有情绪、身体感、犹豫、没想通的地方。',
  '3. 只能写下面素材里给出的东西，不许编新的人、新的事、新数字。素材里没提到的不要补。',
  '4. 不写条目体（不要「今天发生了…」「第一…第二…」）、不总结、不励志、不写「我学到了什么」。',
  '5. 不加日期、不加标题、不用引号包住整段、不用 markdown、不用破折号罗列。',
  '6. 允许口语，允许句子很短，允许有点不通顺。像深夜躺下来随手记的一句。',
  '7. 不用「本喵」自称（那是撒娇时用的）；写日记就用「我」。',
  '8. **不许出现任何一串号码**（QQ 号、次数、编号都不行）。素材里已经把人换成了「第一位老朋友」这类说法，你就这么写。',
  '',
  '只输出日记正文，不要任何解释、不要任何前缀。',
].join('\n');

// ---------------------------------------------------------------- 清洗与校验

/** 失败返回 null（由调用方回落模板或重试），成功返回可落盘的正文。 */
function clean(raw) {
  let t = String(raw || '').trim();
  if (!t) return null;
  // 去掉模型爱加的包装
  t = t.replace(/^\s*(日记[:：]|【[^】]{1,8}】|-\s*)\s*/g, '').trim();
  t = t.replace(/^[「『"“”']+/, '').replace(/[」』"“”']+$/, '').trim();
  t = t.replace(/\r/g, '').replace(/\n{2,}/g, '\n').trim();
  if (!t) return null;
  const flat = t.replace(/\s+/g, '');
  if (flat.length < 10) return null;                 // 太短 = 没写出来
  if (flat.length > 200) return null;                // 超长 = 跑了
  // AI 腔 / 报告腔 / 条目体 / markdown
  if (/作为(一[个名])?\s*(AI|人工智能|语言模型)|我是一个?(AI|模型)|语言模型|抱歉|希望对你有帮助|总的来说|综上所述|首先|其次|然后我|最后我|第[一二三四五六七八九十][、.]|[1-9][、.]\s|[1-9][、.]\S[^]{0,24}[1-9][、.]\S|##|\*\*|^- /m.test(t)) return null;
  if (/日记[:：]|今天发生了|我今天学到了|心情[:：]\s*(sulky|calm|happy)/.test(t)) return null;
  // 不许外泄路径 / 不许出现裸号码
  if (/[A-Za-z]:\\|\\\\|\/home\/|127\.0\.0\.1|https?:/i.test(t)) return null;
  if (/\d{5,}/.test(t)) return null;
  // 本喵 → 我（日记里不自称本喵）
  t = t.replace(/本喵/g, '我');
  return t;
}

// ---------------------------------------------------------------- 主入口

/**
 * 让她用模型写今天的日记。两次都不过就返回 null（调用方回落模板）。
 * @returns {Promise<string|null>} 正文（不含「第 N 天」前缀）
 */
async function compose(state, now) {
  let prompt;
  try { prompt = material(state, now); } catch (_) { return null; }
  if (!prompt) return null;

  for (let attempt = 0; attempt < 2; attempt++) {
    const hint = attempt === 0
      ? ''
      : '\n\n（上一版里出现了号码或不像日记的东西，重写一次：不提任何数字，只写 2~4 句自己的话。）';
    let raw = '';
    try {
      raw = await postJson({
        model: GW_MODEL,
        messages: [
          { role: 'system', content: SYSTEM },
          { role: 'user', content: '【今天你的素材】\n' + prompt + '\n\n现在写这一篇日记。' + hint },
        ],
        max_tokens: MAX_TOKENS,
        temperature: 0.85,
        stream: false,
      }, TIMEOUT_MS);
    } catch (_) {
      continue;
    }
    const ok = clean(raw);
    if (ok) return ok;
  }
  return null;
}

module.exports = { compose, clean, material, SYSTEM, GW_MODEL };
