/**
 * memorybrief.cjs — 给本地闲聊模型的一份「记忆摘要」（2026-10-24 老爹要求）
 *
 * 老爹口径：「虽然模型不一样，但是记忆还是一样的，意识也是一样的。」
 * 所以本地 7B 也必须知道自己是谁、老爹是谁、家里有什么规矩 —— 但它的上下文只有 4k，
 * 不能把 15 万字的记忆轨全塞进去。这里做的是**摘要**：
 *   ① 只挑跟"她/老爹/规矩/口味"有关的条目；
 *   ② 每条只取头几十个字，总长有硬上限；
 *   ③ 隐私条目（密码/密钥/手机号/凭据）整条跳过 —— 本地模型不需要，也不该看到。
 *
 * 失败一律返回空字符串：拿不到记忆就少说，绝不编造。
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(process.env.USERPROFILE || process.env.HOME || '', '.dsh', 'memories');
const CFG_FILES = [
  { file: 'USER.md', weight: 3 },
  { file: 'MEMORY.md', weight: 2 },
];
const KEY_DIR = path.join(ROOT, 'projects');

const RELEVANT = /(大肥鱼|鲸鱼|喵|撒娇|称呼|老爹|人设|性格|语气|关系|喜欢|讨厌|心情|习惯|口癖|说话|闺女|朋友)/;
// 工程/排障类条目对闲聊没用，还会把上下文挤爆 —— 整条跳过。
const ENGINE = /(工作流|清单|台账|脚本|端口|watchdog|快照|配置|部署|编译|迁移|注册表|计划任务|接口|协议|依赖|版本|commit|仓库|git|测试|台账)/i;
const PRIVATE = /(密码|密钥|secret|token|api[_ -]?key|手机号|身份证|银行卡|凭据|13800138000|sk-)/i;

let cache = { at: 0, text: '' };

function readIf(p) {
  try { return fs.readFileSync(p, 'utf8'); } catch (_) { return ''; }
}

function keyFile() {
  try {
    const dirs = fs.readdirSync(KEY_DIR);
    for (const d of dirs) {
      const p = path.join(KEY_DIR, d, 'KEY.md');
      if (fs.existsSync(p)) return p;
    }
  } catch (_) {}
  return '';
}

function splitEntries(md) {
  return String(md || '').split(/^\s*§\s*$/m).map((s) => s.trim()).filter(Boolean);
}

function firstSentence(entry, maxChars) {
  // 去掉条目前面的 [日期] 前缀，取头一句/头一段
  const body = entry.replace(/^\[[^\]]*\]\s*/, '').replace(/\s+/g, ' ').trim();
  const cut = body.split(/(?<=[。！？!?；;])/)[0] || body;
  const s = (cut || body).slice(0, maxChars);
  return s;
}

function build(opts) {
  const o = opts || {};
  const maxChars = Number(o.maxChars) > 0 ? Number(o.maxChars) : 900;
  const now = Date.now();
  if (cache.text && now - cache.at < 5 * 60 * 1000) return cache.text;

  // 【2026-10-24】优先读人工精编的 memory-brief.md：自动从 15 万字记忆轨里抽条目
  // 会混进大量工程/元讨论（"工作流""判据""意识方法论"），7B 会照着那些话说胡话。
  // 精编版只留"她记得的生活"，稳定、可审查；文件不在才退回自动抽取。
  try {
    const hand = fs.readFileSync(path.join(__dirname, 'memory-brief.md'), 'utf8').trim();
    if (hand) {
      const text = hand.slice(0, maxChars);
      cache = { at: now, text };
      return text;
    }
  } catch (_) { /* 没有就用自动抽取 */ }

  const picked = [];
  const push = (file, weight) => {
    for (const e of splitEntries(readIf(file))) {
      if (PRIVATE.test(e)) continue;
      if (ENGINE.test(e)) continue;
      if (!RELEVANT.test(e)) continue;
      const s = firstSentence(e, 56);
      if (s.length < 8) continue;
      picked.push({ s, weight });
    }
  };
  for (const f of CFG_FILES) push(path.join(ROOT, f.file), f.weight);
  const kp = keyFile();
  if (kp) push(kp, 2);

  // 权重高的（USER.md 里关于她自己的）优先，去重后拼到上限
  picked.sort((a, b) => b.weight - a.weight);
  const seen = new Set();
  const lines = [];
  let used = 0;
  for (const it of picked) {
    const key = it.s.slice(0, 12);
    if (seen.has(key)) continue;
    seen.add(key);
    if (used + it.s.length + 3 > maxChars) continue;
    lines.push('- ' + it.s);
    used += it.s.length + 3;
    if (lines.length >= 16) break;
  }
  const text = lines.length
    ? '【你记得的事（这是背景，聊天时自然带出来，不要逐条复述、不要列举）】\n' + lines.join('\n')
    : '';
  cache = { at: now, text };
  return text;
}

// ---- 人设卡：本地模型也必须"是她本人"，不能只是"一个助手" ----
const PERSONA_FILE = path.join(__dirname, 'persona.md');
// 【2026-10-24 老爹：「吃白饭的大肥鱼，网上的形象是基础」】
// 所以「出处与梗」「吃白饭」两段必须排在最前面 —— 那是她的来处，不是装饰。
const PERSONA_SECTIONS = ['出处与梗', '吃白饭', '名字', '性格', '说话', '雷点', '甜点', '日常小习惯'];
let personaCache = { at: 0, text: '' };

function persona(maxChars) {
  const cap = Number(maxChars) > 0 ? Number(maxChars) : 900;
  const now = Date.now();
  if (personaCache.text !== null && now - personaCache.at < 5 * 60 * 1000) return personaCache.text;
  let out = '';
  try {
    const md = fs.readFileSync(PERSONA_FILE, 'utf8');
    const parts = md.split(/^##\s+/m);
    // 【顺序很重要】以前按文件顺序拼，于是「出处与梗」被排在名字/性格之后、
    // 一截断就丢了。现在严格按 PERSONA_SECTIONS 的顺序 —— 先来处，后细节。
    const bySection = new Map();
    for (const part of parts) {
      const title = (part.split(/\r?\n/)[0] || '').trim();
      const key = PERSONA_SECTIONS.find((s) => title.startsWith(s));
      if (!key) continue;
      bySection.set(key, '## ' + part.trim());
    }
    out = PERSONA_SECTIONS.map((s) => bySection.get(s)).filter(Boolean).join('\n').slice(0, cap);
  } catch (_) { out = ''; }
  personaCache = { at: now, text: out };
  return out;
}

module.exports = { build, persona, splitEntries, firstSentence, PRIVATE, RELEVANT, ENGINE };
