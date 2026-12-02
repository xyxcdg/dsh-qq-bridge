'use strict';
/**
 * 人格注入（原 bridge.js L2280-2346 的一整段）。
 *
 * 为什么搬进来：这段是「她是谁」的全部文本来源 —— 人格卡、语气硬约束、心情、自我状态、
 * 关系、身体、口癖、身份块、在场、渠道隔离。以前埋在 bridge.js 的 800 行函数里，
 * 改一个字的措辞都要翻半屏，而且和第 ④⑤⑥ 环（排版/节奏/门）分居两处。
 *
 * 三条纪律（沿用原实现，不许打折）：
 *  1) **纯函数**：只读 state，不写 state。任何一段失败都只跳过那一段，绝不拖垮整块。
 *  2) 每一段都用自己的 try/catch —— 心情挂了还有自我，自我挂了还有身份块。
 *  3) 最后统一做 {ADDR} 替换；数字/名单/路径一律以工具查到的为准（这条写在 selfBlock 里）。
 *
 * 【2026-12-02 联动层】老爹要求「设计能力之间的相关联动，不然人机感太强」。
 * 真因（实测）：心情/自我/关系/身体/口癖 各自是独立的"仪表盘"，被平铺拼进提示词，
 * 彼此零因果 —— 模型看到一排互不相干的读数，只能逐块照念，所以像 AI。
 * 本版加三样东西把它们「拧成一股」：
 *   ① computeBond()：把 closeness(0..90) 与关系七维融成一个统一亲疏 bond(0..100)，
 *      消除「亲近度 90/90」却判「半熟/还不熟」的自相矛盾（同一个亲疏，两处叙事）。
 *   ② toneSegment()：把 身体×心情×关系×精力 融合成一段「状态怎么影响你说话」的行为指令，
 *      明确写"别把数字念出来、用它决定语气长度脾气"，让多块状态变成一个语气而不是一堆读数。
 *   ③ selfSegment(bond)：selfBlock 的亲近度显示也走同一个 bond，selfBlock 与 relationLine 同源。
 */

const fs = require('fs');
const path = require('path');

// 这些还是 bridge 目录下的状态模块（它们是状态机，不属于"说话/人格"插件的收口范围）
const BRIDGE_DIR = path.resolve(__dirname, '..', '..');
function lazy(name) {
  try { return require(path.join(BRIDGE_DIR, name)); } catch (_) { return null; }
}
const MOOD = lazy('mood.cjs');
const SELF = lazy('self.cjs');
const REL = lazy('relation.cjs');
const BODY = lazy('body.cjs');
const GROW = lazy('grow.cjs');

function num(v, d) { const n = Number(v); return Number.isFinite(n) ? n : d; }
function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

// ---------------------------------------------------------------- 人格卡（persona.md）
let _cardCache = { mtime: 0, text: '' };
/** 读 persona.md。带 mtime 缓存：改完文件不用重启桥接也能在下一轮生效。 */
function personaCard(file) {
  try {
    const pf = file || path.join(BRIDGE_DIR, 'persona.md');
    const st = fs.statSync(pf);
    if (st.mtimeMs !== _cardCache.mtime) {
      _cardCache = { mtime: st.mtimeMs, text: '\n' + fs.readFileSync(pf, 'utf8').trim() + '\n' };
    }
    return _cardCache.text;
  } catch (_) {
    return '';
  }
}

// ---------------------------------------------------------------- 联动①：统一亲疏 bond
/**
 * 把「closeness(0..90，按来往累计)」与「关系七维(事件驱动)」融成一个 0..100 的统一亲疏。
 * 来历：实测某群 closeness=90/90，而 relationLine 因七维中性判「半熟、还不熟」——
 * 同一段关系出现两套互相打架的结论，这是最刺眼的人机感来源。此处取 0.6×closeness + 0.4×七维均值。
 * @returns {{closeness90:number, closenessN:number, dimAvg:(number|null), bond:number}|null}
 */
function computeBond(state, chKey) {
  const rel = state && state.self && state.self.relations ? state.self.relations[chKey] : null;
  if (!rel) return null;
  const close90 = clamp(num(rel.closeness, 30), 0, 90);
  const closeN = close90 / 90 * 100;
  let dimAvg = null;
  try {
    if (REL && REL.dims) {
      const d = REL.dims(rel);
      const keys = ['reciprocity', 'familiarity', 'trust', 'caring', 'weight', 'attachment'];
      let s = 0;
      for (const k of keys) s += num(d[k], 0);
      dimAvg = s / keys.length;
    }
  } catch (_) {}
  const blended = dimAvg == null ? closeN : (0.6 * closeN + 0.4 * dimAvg);
  return {
    closeness90: close90,
    closenessN: Math.round(closeN),
    dimAvg: dimAvg == null ? null : Math.round(dimAvg),
    bond: Math.round(clamp(blended, 0, 100)),
  };
}

// ---------------------------------------------------------------- 各段
function talkSegment(chatCfg) {
  const c = chatCfg || {};
  return (c.enabled !== false && c.promptBlock) ? ('\n' + c.promptBlock) : '';
}

function lastReplySegment(lastReplyText) {
  return lastReplyText
    ? ('\n【你上一次回的原话】' + String(lastReplyText).slice(0, 80)
       + '\n（这次别用同样的开场和句式，别复述同一句话；像接着聊下去，不像套模板。）')
    : '';
}

function moodSegment(cfg, state, chKey) {
  const PM = cfg || {};
  if (PM.enabled === false || !MOOD) return '';
  let out = '';
  try {
    const nowMs = Date.now();
    out += MOOD.moodBlock((state.moods || {})[chKey], nowMs, {
      timeOfDay: MOOD.timeOfDayMood(nowMs, PM.quietHours),
    });
    out += MOOD.grievanceBlock((state.grievances || {})[chKey], nowMs);
  } catch (_) {}
  return out;
}

function selfSegment(cfg, state, chKey, bond) {
  let out = '';
  // 自我状态：第几天、累不累、对这个人的印象、心里挂着的事、上次出过的岔子
  try {
    if (SELF) {
      // 联动：selfBlock 里显示的「亲近度 X/90」也走同一个 bond，避免和 relationLine 各说各话
      let selfView = state.self;
      try {
        if (bond && state.self && state.self.relations && state.self.relations[chKey]) {
          const rel = state.self.relations[chKey];
          const unified90 = Math.round(bond.bond * 0.9); // 回到 0..90 秤上显示
          const relClone = Object.assign({}, rel, { closeness: unified90 });
          const relationsClone = Object.assign({}, state.self.relations);
          relationsClone[chKey] = relClone;
          selfView = Object.assign({}, state.self, { relations: relationsClone });
        }
      } catch (_) {}
      out = '\n' + SELF.selfBlock(selfView, chKey, Date.now()) + '\n';
    }
  } catch (_) {}
  // 关系七维：只给语气与距离的提示（数值不是事实来源）；把统一 bond 传进去校正档位
  try {
    if (REL && ((cfg && cfg.relation) || {}).enabled !== false) {
      const rel = state.self ? state.self.relations[chKey] : null;
      const rl = REL.relationLine(rel, Date.now(), { bond: bond ? bond.bond : null });
      if (rl) out += rl + '\n';
    }
  } catch (_) {}
  // 口癖与自称：只来自她自己的输出，所以会越来越像她自己
  try {
    if (GROW) {
      state.growth = GROW.ensure(state.growth, Date.now());
      const q = GROW.quirkLine(state.growth);
      if (q) out += q + '\n';
    }
  } catch (_) {}
  return out;
}

function bodySegment(state) {
  try {
    if (!BODY) return '';
    const bc = BODY.bodyLine(state.body, Date.now());
    return bc ? ('\n' + bc + '\n') : '';
  } catch (_) { return ''; }
}

// ---------------------------------------------------------------- 联动②：状态→说话方式 合成器
/**
 * 把 身体×心情×关系×精力 融成一段「这些状态怎么影响你说话」的行为指令。
 * 关键：不是再列一排读数，而是给"怎么说话"的结论（长度/耐心/温度/距离），
 * 并显式禁止把数字念出来、显式声明「不改事实」。这是把多块仪表盘拧成一个语气的枢纽。
 */
function toneSegment(state, chKey, bond) {
  try {
    const now = Date.now();
    let b = {};
    try { if (BODY && BODY.getBody) b = BODY.getBody(state.body, now, {}) || {}; } catch (_) {}
    const sleepy = clamp(num(b.sleepy, 0), 0, 100);
    const hungry = clamp(num(b.hungry, 0), 0, 100);
    const pressure = clamp(num(b.pressure, 0), 0, 100);
    const sick = num(b.sick, 0);
    const cold = clamp(num(b.cold, 0), 0, 100);
    const hot = clamp(num(b.hot, 0), 0, 100);
    const curious = clamp(num(b.curious, 0), 0, 100);

    const m = (state.moods || {})[chKey] || {};
    const mood = m.mood || 'calm';

    const lines = [];

    // 1) 身体/精力 → 句子长度与耐心
    const drained = sleepy >= 45 || hungry >= 45 || pressure >= 55;
    const unwell = sick >= 1 || cold >= 55 || hot >= 55;
    if (drained) {
      lines.push('身体（累/饿/被事压着）→ 句子短、少解释，能一句话说完就别拆三段；不硬撑热情，但该办的事一个字都不许漏');
    } else if (unwell) {
      lines.push('身体不太舒服 → 懒得多说、语气更软一点，话可以短，但别拿身体当不干活的由头');
    } else if (curious >= 45 && sleepy < 25 && hungry < 35) {
      lines.push('精神足、又好奇 → 可以多问一句、主动接半句，别只答不问');
    }

    // 2) 心情 → 温度与脾气
    if (mood === 'sulky' || mood === 'grumpy') {
      lines.push('心情有点赌气/低气压 → 话里可以带一点小脾气，别主动热络、别硬凑');
    } else if (mood === 'happy' || mood === 'proud') {
      lines.push('心情不错 → 语气轻快，可以撒个娇、开个小玩笑');
    } else if (mood === 'clingy') {
      lines.push('有点黏人 → 想凑话、想多说两句');
    } else if (mood === 'sleepy') {
      lines.push('犯困 → 黏、懒、句子更短');
    }

    // 3) 关系 → 距离与称呼（档位与 relationLine 同一套切点 82/58/26，同一 bond 只出一个距离故事）
    const bd = bond ? bond.bond : null;
    if (bd != null) {
      if (bd >= 82) lines.push('跟他很亲近 → 不必客套，直说，可以干脆说「不行」，偶尔撒个娇或翻个小旧账都行');
      else if (bd >= 58) lines.push('跟他亲近但有保留 → 自然亲近、可以直给，也守点分寸，别一下太满');
      else if (bd >= 26) lines.push('跟他半熟 → 自然，但守住分寸，别太自来熟');
      else lines.push('跟他还生 → 客气，先把来意讲清楚，别主动加码');
    }

    // 4) 合成规则（真正把上面几块串起来的那句）
    if (bd != null && bd >= 82 && (drained || unwell)) {
      lines.push('合成：关系虽近、但这会儿没力气寒暄 → 可以短、可以直给，亲近不减，只是话少');
    } else if (bd != null && bd < 58 && (mood === 'happy' || mood === 'proud')) {
      lines.push('合成：心情虽好、但还不算近 → 收着点，别借着高兴就越界');
    }

    // 末尾纪律：状态只改语气，不改事实
    lines.push('以上全是此刻的体感/心情/关系，只决定「你怎么说」，不改任何事实；这些数字自己心里有数就行，别念出来。数字、名单、路径、时间一律以工具查到的为准。');

    return '\n【状态怎么影响你说话】（不是让你念出来，是把身体/心情/关系/说话的劲儿拧成同一个语气）\n'
      + lines.map((s) => '- ' + s).join('\n') + '\n';
  } catch (_) { return ''; }
}

function aliveSegment(gateOn, state, sp) {
  if (!gateOn) return '';
  try {
    const pres = (state.presence = state.presence || { doing: '', since: 0 });
    const line = sp.presenceLine(pres, Date.now());
    return '\n' + sp.identityBlock() + '\n' + (line ? line + '\n' : '');
  } catch (_) { return ''; }
}

// ---------------------------------------------------------------- 主入口
/**
 * 拼出这一轮的「她是谁」整块提示词。
 * @param {object} ctx
 *   ctx.state           她的 state（**只读**，唯一的例外是 GROW.ensure 会补默认值 / presence 补空壳）
 *   ctx.chKey           渠道键
 *   ctx.addr            称呼（老爹 / 哥哥 / 姐姐 / 同学）
 *   ctx.chatCfg         CFG.chatStyle
 *   ctx.styleCfg        CFG.replyStyle
 *   ctx.personaMoodCfg  CFG.personaMood
 *   ctx.relationCfg     CFG.relation
 *   ctx.lastReplyText   上一次回复的原文
 *   ctx.chLine / ctx.senderLine / ctx.scopeLine   渠道、发送者、范围（外面拼好的行）
 *   ctx.personaFile     人格卡路径（默认 <bridge>/persona.md）
 *   ctx.speaker         插件门面（提供 identityBlock / presenceLine / status）
 * @returns {{text:string, parts:object}}
 */
function buildPromptCard(ctx) {
  const c = ctx || {};
  const state = c.state || {};
  const sp = c.speaker;
  const chatCfg = c.chatCfg || {};
  const styleCfg = c.styleCfg || {};
  const addr = String(c.addr || '');

  // 联动：先算出统一亲疏，喂给 selfBlock 的亲近度显示 + relationLine 的档位 + tone 的距离
  const bond = computeBond(state, c.chKey);

  const talk = talkSegment(chatCfg);
  const lastReply = lastReplySegment(c.lastReplyText);
  const mood = moodSegment(c.personaMoodCfg, state, c.chKey);
  const self = selfSegment({ relation: c.relationCfg }, state, c.chKey, bond);
  const body = bodySegment(state);
  const tone = toneSegment(state, c.chKey, bond); // 联动合成：把前面几块拧成一句"怎么说话"
  const gateOn = sp && sp.status ? sp.status().gate.enabled : true;
  const alive = aliveSegment(gateOn, state, sp || {});
  const card = personaCard(c.personaFile);

  // 顺序有意：talk/lastReply → 心情 → 自我 → 身体 → 【合成语气】→ 在场 → 隔离 → 人格卡。
  // 合成语气紧跟它合成的那几块之后、又在人格卡之前，给模型一个"先读状态、再看结论"的落点。
  const head =
    (styleCfg.enabled && styleCfg.promptPrefix ? styleCfg.promptPrefix + '\n' : '')
    + (c.chLine || '') + (c.senderLine || '') + (c.scopeLine || '')
    + talk + lastReply + mood + self + body + tone + alive
    + '\n【渠道隔离】本渠道是与其它渠道彼此独立的会话，不要引用其它渠道里的对话内容。'
    + card;

  const text = head
    .replace(/\{ADDR\}/g, addr)
    // 兼容旧写法：若某段文案还硬写着「称呼对方「老爹」」，也只换这一处称呼
    .replace(/称呼对方「老爹」/g, '称呼对方「' + addr + '」');

  return {
    text,
    parts: {
      style: styleCfg.promptPrefix ? styleCfg.promptPrefix.length : 0,
      talk: talk.length,
      lastReply: lastReply.length,
      mood: mood.length,
      self: self.length,
      body: body.length,
      tone: tone.length,
      alive: alive.length,
      card: card.length,
      total: text.length,
    },
  };
}

module.exports = { buildPromptCard, personaCard, computeBond };
