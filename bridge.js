/**
 * DSH QQ 桥（codex-qq-bridge 重建版）
 *
 * 架构：
 *   QQ客户端(自带) --NapCat(OneBot11)--> ws://127.0.0.1:3001 --> 本服务
 *   本服务按白名单收消息，用固定的一个 DSH 会话跑任务，把回复发回 QQ。
 *
 * 关键设计（对应用户要求）：
 *   1) 全程同一个 DSH 会话：用 `dsh --profile headless --session-id <固定 id>`
 *      复用持久化会话，追问不再新开对话。会话 id 存在 state.json，首次自动创建。
 *   2) 隐藏运行：本进程由 wscript 隐藏启动；调用 dsh 时带 CREATE_NO_WINDOW，
 *      绝不产生可见控制台窗口。
 *   3) 开机自启 + 看门狗：由计划任务 DSH-QQ-Bridge / DSH-QQ-Watchdog 负责，
 *      本文件只关心业务。
 *
 * 日志：bridge.log（JSON Lines + 人类可读混合，滚动到 5MB）
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const WebSocket = require('ws');
// 【2026-10-24】小模型前置层：纯寒暄交给本地/便宜小模型，不惊动大模型。
const SMALL = require('./plugins/smallmodel');
// 【2026-10-24 老爹要求「日常聊天用本地模型，重度思考/干活走 API」】
// 判据与调用都在 localchat.cjs（单测 test-localchat.cjs 钉着边界）。
const LOCAL = require('./plugins/localchat');
// 【2026-12-22 群搭话滞后】轻量一次性调用：不启 DSH headless（实测 23~102s），直连网关约 6~8s。
const FAST = require('./fastchat.cjs');
// 【2026-10-24 老爹要求「记忆一样、意识一样」】本地闲聊也要带着她的人设卡、她记得的事、此刻的自己。
const MB = require('./plugins/memorybrief');
// 【2026-10-19】说话方式：切成「一句一句」还是「一条汇总」，逻辑抽出去单独测。
// 【2026-10-30 统一】说话链路收成一个插件：plugins/speech（配置/排版/节奏/门/身份块/在场）。
const SPEECH = require('./plugins/speech');
// 【2026-11-09 老爹要求「读取历史记录（派发给小模型辅助）」】群历史读取/格式化/本地小模型压缩。
const GH = require('./plugins/grouphist');
// 【2026-10-19】主动搭话的门：安静够久、今天没超次数、不是深夜、不忙 —— 才轮到模型决定说什么。
const { proactiveGate, acceptProactive } = require('./plugins/proactive');
// 【2026-10-24 老爹要求「看氛围」】群/私聊两套气氛判据都是纯函数，单独一个模块好单测。
const ATM = require('./plugins/atmosphere');
// 【2026-10-24 老爹要求「要让她养成自己」】她自己的说话习惯、自己的小目标、自己想开口的理由。
const GROW = require('./plugins/grow');
// 【2026-10-24 老爹要求「活人感不够，她要认清自己是住在虚拟世界的活人」】
// 身份块 + 在场 + AI 味门（纯函数，可单测）。

// 【2026-10-19】语音：本地合成（edge-tts 神经语音，失败退 Windows SAPI），发 [CQ:record]。
const { synthVoice } = require('./plugins/voice');
// 【2026-10-22 老爹要求「听得懂语音」】QQ 语音 -> 文字（百炼 qwen3-asr-flash）。
const ASR = require('./plugins/asr');
// 【2026-10-22 老爹要求「像女儿、有点小脾气」】心情引擎：被夸/被凶/被敷衍/久没理 都会改变语气。
// 它只决定「怎么说」，绝不参与任何数据的生成（单测 test-mood.mjs 钉着边界）。
const MOOD = require('./plugins/mood');
// 【2026-10-22】自我状态：连续性（第几天/上次谁说话）、关系、未了心事、注意力、自我认知、疲惫。
// 它只影响语气与主动性，绝不参与事实生成（单测 test-self.cjs 钉着边界）。
const SELF = require('./plugins/self');
// 【2026-10-30 老爹要求「日记里没有真人感」】身体：困/饿/冷/热/病/压力/好奇。
// 真实读数优先（senses 的电量/CPU/内存/前台窗口 + 钟点 + 上一顿），拿不到就明标「推断」；
// 只影响语气，块里写死了「不许因为不舒服就少给一个数字、换一个名字、改一个路径」（单测 test-body.cjs 钉着）。
const BODY = require('./plugins/body');
// 【2026-10-30 老爹要求「群聊状态里加互惠/熟悉/信任/边界/在意/分量/依恋」】关系七维。
// 判据全部来自可观察行为（求助被满足/说谢谢/被纠正/被越界使唤/久不理/久别重逢），只影响语气与距离。
const REL = require('./plugins/relation');
// 【2026-10-30 养成自己】自主内核：身体/关系/成长三维自动推进，她自己「活」的痕迹落进 state.innerLife。
const INNER = require('./plugins/innerlife');
// 【2026-12-22 插件重设计】表达节制策略单独成包：表情概率/新旧配置键/一次性进度。
const PLUGINS = require('./plugins');
const EXPR = PLUGINS.get('expression');

// 【2026-10-23 五官】眼（本地视觉模型看屏幕）、身体（电量/内存/CPU/前台窗口）、多模型探测。
// 全部可失败：拿不到就不注入，提示词里绝不写假数据。
const SENSES = require('./plugins/senses');
const BROWSE = require('./plugins/browse'); // 【2026-10-23】闲着上网看看（桥接直接抓公开源，零模型开销）
// 【2026-10-25 老爹要求「消息梳理等等全部交给小模型」】群消息梳理＝纯整理活：
// 本地 7B 分块读留档、归并成要点，云端 0 token。见 activity/digest.cjs。
const DIGEST = require('./plugins/digest');
// 【2026-10-25 老爹要求「历史切块、逐块摘要再合成」】会话换代时把旧会话交给本地模型：
// 切块 → 每块只做 JSON 摘录 → 代码合并（合成不经过模型，永不引入原文没有的东西）。
// 为什么异步：本地生成 19~36 tok/s，一段 10 万 tokens 的会话要 3 分钟以上，同步会把回复卡死。
const CONV = require('./plugins/convsummary');
// 【2026-10-30 老爹要求「她的日记也要有灵魂」】日记交给模型写（每天一次），失败回落模板。
const DIARY = require('./plugins/diary');
// 【2026-12-21 身体七维修复】饿=真实额度（quota.cjs）、冷热=真实天气（weather.cjs）。
// 之前 body.cjs 早就改成了读 ctx.quota / ctx.weather，但 bridge 的 bodyCtx 从没把这两个读数喂进去
// （memory/weather.json、memory/quota.json 停在 11-16 / 12-02 不再刷新），结果饿永远是「按时间推的」、
// 冷热永远是「按季节推的」——日记里天天「又饿又冷」。这里把两条读数真正接上，读不到就照旧标 inferred。
const WEATHER = require('./plugins/weather');
const QUOTA = require('./plugins/quota');
// 注意：CFG 在文件后面才声明，这里不能在模块顶层读 CFG.body（会 TDZ 崩）。配置一律在 bodyCtx 里现取。
async function refreshBody() {
  try {
    const body = await SENSES.body();
    if (body && body.ok) {
      state.perception = state.perception || {};
      state.perception.body = body;
      state.perception.bodyAt = Date.now();
      saveState(state);
    }
  } catch (e) { warn('身体感知失败: ' + (e && e.message)); }
}
// 【2026-10-30 身体七维】把「桥接手里握着的真实信号」整理成 body.cjs 要的 ctx。
// 只给得到的：senses 的读数是 30 分钟内缓存（refreshBody 每 2 个 tick 刷一次），
// 拿不到就不传 —— body.cjs 会把对应维度标成「推断」而不是编一个数出来。
let weatherRefreshBusy = false, quotaProbeBusy = false;
function bodyCtx(now) {
  const p = state.perception || {};
  const per = p.body && p.body.ok && (now - Number(p.bodyAt || 0) < 30 * 60 * 1000) ? p.body : null;
  const th = (state.self && state.self.thoughts) || [];
  // 【2026-12-21】真实天气：同步读 memory/weather.json；过期/没有就后台补一次（不阻塞这一轮）。
  const bodyCfg = (CFG.body && typeof CFG.body === 'object') ? CFG.body : {};
  const weatherCfg = (bodyCfg.weather && typeof bodyCfg.weather === 'object') ? bodyCfg.weather : {};
  const quotaCfg = (bodyCfg.quota && typeof bodyCfg.quota === 'object') ? bodyCfg.quota : {};
  let weather = null;
  if (weatherCfg.enabled !== false) {
    try {
      const w = WEATHER.read(weatherCfg) || {};
      if (w.ok === true && Number.isFinite(Number(w.feelsC))) weather = w;
      if ((!w.ok || w.stale) && !weatherRefreshBusy) {
        weatherRefreshBusy = true;
        WEATHER.refresh(weatherCfg).catch(() => {}).finally(() => { weatherRefreshBusy = false; });
      }
    } catch (e) { warn('天气读数失败: ' + (e && e.message)); }
  }
  // 【2026-12-21】真实额度：同步读 memory/quota.json + state.usage 的今日增量；过期就后台补探。
  let quota = null;
  if (quotaCfg.enabled !== false) {
    try {
      const q = QUOTA.snapshot(state, quotaCfg) || {};
      if (q.ok === true && Number.isFinite(Number(q.fullness))) quota = q;
      if ((q.ok !== true || !Number.isFinite(Number(q.models))) && !quotaProbeBusy) {
        quotaProbeBusy = true;
        QUOTA.probe(quotaCfg).catch(() => {}).finally(() => { quotaProbeBusy = false; });
      }
    } catch (e) { warn('额度读数失败: ' + (e && e.message)); }
  }
  return {
    senses: per,
    weather,
    quota,
    fatigue: Number((state.self || {}).fatigue || 0),
    lastSeen: Number((state.self || {}).lastSeen || 0),
    sleeping: Boolean((state.self || {}).sleeping),
    // 「好奇」的真实依据：她心里还挂着几个没问透的问题（自检出来的，不编）。
    questions: th.filter((t) => t && t.kind === 'curiosity' && !t.spoken).length,
    web: p.lastWeb ? { text: p.lastWeb, at: Number(p.lastWebAt || 0) } : null,
    ateAt: Number((state.body || {}).lastAteAt || 0),
  };
}
// 唯一写入口：推进身体七维。失败只记日志 —— 它只影响语气，坏了不该影响回话。
function tickBody(now) {
  try { state.body = BODY.tick(state.body, now || Date.now(), bodyCtx(now || Date.now())); }
  catch (e) { warn('身体状态推进失败: ' + (e && e.message)); }
  return state.body;
}
async function lookOnce(why) {
  if (CFG.senses && CFG.senses.enabled === false) return; // 2026-12-19 老爹叫砍：看屏幕（视觉模型）下线
  try {
    const r = await SENSES.look();
    if (r && r.ok) {
      state.perception = state.perception || {};
      state.perception.lastSight = r.text;
      state.perception.lastSightAt = r.at || Date.now();
      saveState(state);
      info('我看见了（' + (why || '') + '）：' + r.text);
    } else { warn('看屏幕失败: ' + (r && r.error)); }
  } catch (e) { warn('看屏幕异常: ' + (e && e.message)); }
}
// 【2026-10-23 老爹要求「平常没事就去互联网看看或者玩玩」】
// 桥接自己抓一条公开见闻（一言 / 热搜 / 随机维基），只把一句话写进「你上一次看见的」，
// 不额外调用模型、不把网页塞进上下文；失败只记日志，绝不编造。
async function browseWebOnce(why) {
  try {
    const r = await BROWSE.browseOnce();
    if (!r || !r.ok) return warn('上网没看成: ' + (r && r.error));
    state.perception = state.perception || {};
    const text = '（网上·' + (r.source || '') + '）' + r.text;
    // 【2026-10-23 老爹要求】看过什么只留在她自己的本子里，**不进对话提示词**：
    // 聊天时不该提「我学了/我看了什么」，除非对方问。
    state.perception = state.perception || {};
    state.perception.lastWeb = text;
    state.perception.lastWebAt = Date.now();
    saveState(state);
    appendNotes('见闻', text);
    info('我在网上看到（' + (why || '') + '）：' + text.slice(0, 100));
  } catch (e) { warn('上网异常: ' + (e && e.message)); }
}

// 【2026-10-23】她自己的本子：网上看到什么、自己查到的什么，都写这里。
// 纪律：只追加、不外发、不注入对话提示词 —— 学习和展示分开。
function appendNotes(kind, text) {
  try {
    const f = path.join(BASE, 'memory', 'notes.md');
    const stamp = new Date().toISOString().replace('T', ' ').slice(0, 16);
    const line = '- [' + stamp + '] ' + (kind ? '（' + kind + '）' : '') + String(text || '').replace(/\s+/g, ' ').slice(0, 300) + '\n';
    if (!fs.existsSync(f)) fs.writeFileSync(f, '# 大肥鱼自己的本子\n\n（她自己看来的、查到的、想通的，都在这里。只给她自己看。）\n\n', 'utf8');
    fs.appendFileSync(f, line, 'utf8');
    return true;
  } catch (e) { warn('写笔记失败: ' + (e && e.message)); return false; }
}

// 【2026-10-23 老爹要求「给她学习的能力」】没人看着时，让她自己挑一个问题去查、去想、记下来。
// 用一次性会话（不污染任何渠道历史），低频（每 12 tick ≈4 小时），只在 9-23 点。
// 硬约束：只读查询、只写自己的 notes.md、不发给任何人、聊天里不许提。
async function learnOnce() {
  if (learning) return;
  learning = true;
  try {
    const lc = learningCfgNow();
    const focus = lc.focus;
    const prompt = [
      '【自主学习·没人看着的时候，不是任务】',
      '你现在闲着。挑一个你自己真的好奇的小问题去弄明白——AI、大模型、编程、数学、物理、生物、某种动物怎么过冬、某种乐器的发声原理、历史里的某件事，随便你，喜欢什么就查什么。',
      '（老爹 2026-10-23 原话：学什么随你，我无所谓。' + (focus ? '不过 AI 与计算机是你最顺手的方向：' + focus + '。' : '') + '）',
      '可以用这些不要密钥的地址查资料（只读请求，加 -UseBasicParsing）：',
      '  https://export.arxiv.org/api/query?search_query=all:<关键词>&max_results=3   （arXiv 论文标题与摘要）',
      '  https://api.github.com/search/repositories?q=topic:llm&sort=stars&per_page=5 （热门开源项目）',
      '  https://www.solidot.org/index.rss                                            （科技新闻标题）',
      '  https://sspai.com/feed                                                      （数码/效率/生活）',
      '  （本机连不上维基百科，别在那儿耗时间；要查概念就试试 zh.wikipedia 之外的来源，或直接用你已经知道的追问细节）',
      '查到后，把「问题 → 三行要点 → 你自己的一句话看法」追加写进这个文件：',
      '  ' + path.join(BASE, 'memory', 'notes.md'),
      '（用 pwsh 的 Add-Content -Encoding utf8，一行一条，不要覆盖原文件。）',
      '规矩：只读，不要改系统、不要装东西；写不进去就算了；查不到就换一个词，还查不到就跳过。',
      '不要发给任何人，也不要在聊天里提起你学了什么。做完只回这几个字：记下了。'].join('\n');
    const out = String(await runOnce(prompt, 180000) || '').trim().slice(0, 60);
    // 【2026-10-23 面板】面板要能回答「上一次真的学了是什么时候」，所以成功一次就落盘时间戳。
    state.perception = state.perception || {};
    state.perception.lastLearnAt = Date.now();
    saveState(state);
    info('自主学习结束（' + (out || '无输出') + '）');
  } catch (e) { warn('自主学习异常: ' + (e && e.message)); } finally { learning = false; }
}
let learning = false;

// 【2026-10-23 面板】学与看的调度参数全部来自配置（缺省值与原来硬编码一致），
// 这样面板既能显示「多久一次」，也能改它；运行中读的是启动时那份 CFG，改完重启桥接生效。
// 写成函数而不是常量：CFG 在文件后面才定义，常量会在 TDZ 里炸（同类坑已踩过一次）。
function learningCfgNow() {
  const raw = (CFG && CFG.learning) || {};
  return {
    enabled: raw.enabled !== false,
    everyTicks: Math.max(1, Number(raw.everyTicks) || 12),
    fromHour: Number.isFinite(Number(raw.fromHour)) ? Number(raw.fromHour) : 9,
    toHour: Number.isFinite(Number(raw.toHour)) ? Number(raw.toHour) : 23,
    // 【2026-10-23 老爹要求】学什么随她喜欢（AI 是最顺手的方向，但不是限定）
    focus: String(raw.focus || 'AI、大模型、编程与计算机'),
    allowOther: raw.allowOtherInterests !== false,
  };
}

function browseCfgNow() {
  const raw = (CFG && CFG.browse) || {};
  return {
    enabled: raw.enabled !== false,
    everyTicks: Math.max(1, Number(raw.everyTicks) || 3),
    fromHour: Number.isFinite(Number(raw.fromHour)) ? Number(raw.fromHour) : 7,
    toHour: Number.isFinite(Number(raw.toHour)) ? Number(raw.toHour) : 24,
  };
}

function inHourWindow(hour, from, to) {
  if (from === to) return true;
  return from < to ? hour >= from && hour < to : hour >= from || hour < to;
}

// 【2026-10-24】主动开口的「她自己的材料」：今天在网上看到的一句（8 小时内才算新鲜）。
// 只给一句、并明说别照念 —— 直接念条目就变成播报了。
function selfMaterial() {
  const p = (state && state.perception) || {};
  const now = Date.now();
  const out = [];
  if (p.lastWeb && now - Number(p.lastWebAt || 0) < 8 * 3600000) {
    out.push('【你今天在网上看到的（可以当成自己的见闻随口提一句，别照念）】' + String(p.lastWeb).slice(0, 120));
  }
  return out.join('\n');
}

function sensesBlock(now) {
  const p = (state && state.perception) || {};
  const out = [];
  const body = p.body;
  if (body && now - Number(p.bodyAt || 0) < 30 * 60000) {
    const parts = [];
    if (body.battery != null) parts.push('电量 ' + body.battery + '%');
    if (body.freeMB != null && body.totalMB) parts.push('内存剩 ' + (body.freeMB / 1024).toFixed(1) + '/' + (body.totalMB / 1024).toFixed(1) + ' GB');
    if (body.cpu != null) parts.push('CPU ' + Math.round(body.cpu) + '%');
    if (body.gpu) parts.push('显卡 ' + String(body.gpu).replace('NVIDIA ', ''));
    if (body.net != null) parts.push(body.net ? '网络通' : '网络不通');
    if (body.fg) parts.push('前台窗口「' + String(body.fg).slice(0, 40) + '」');
    if (parts.length) out.push('【你的身体】' + parts.join('、') + '。（硬件读数，不是你的感觉）');
  }
  if (p.lastSight) {
    const min = Math.round((now - Number(p.lastSightAt || 0)) / 60000);
    out.push('【你上一次看见的（' + (min <= 1 ? '刚刚' : min + ' 分钟前') + '）】' + String(p.lastSight).slice(0, 120));
  }
  return out.join('\n');
}

// 【2026-10-25】换代纪要：上一次会话（已移进回收区）由本地模型整理成「最近原话/要办的事/事实/未解决」。
// 【2026-12-02】注入有效期改可配（convTtlHours，默认 72h）：纪要只需撑到新会话真的读到它，
// 太长会把 30 分钟前的事当现状；到点自动不再注入。
function convBlock(chKey, now) {
  const c = (state.convSummaries || {})[chKey];
  if (!c || !c.summary) return '';
  const ttlH = Number((CFG.sessionRecycle || {}).convTtlHours) > 0 ? Number(CFG.sessionRecycle.convTtlHours) : 72;
  const ageH = (now - Number(c.at || 0)) / 3600000;
  if (ageH > ttlH) return '';
  return '【上次这段对话（开头几句是逐字原话，后面是你自己整理的纪要；讲细节要以工具查到的为准）】\n'
    + String(c.summary).replace(/\s+/g, ' ').slice(0, 700);
}

// 【2026-10-25】她不必重读群消息全文：每轮只带一小段「最近梳理过的要点」。
// 人名/数字/时间原样来自留档（模型只做归并），细节仍以原话为准。
function digestBlock(now) {
  const ds = (state && state.digests) || {};
  const rows = [];
  for (const g of Object.keys(ds)) {
    const d = ds[g] || {};
    const ageH = (now - Number(d.at || 0)) / 3600000;
    if (!d.summary || ageH > 36) continue;   // 超过一天半就不带了，别拿旧话题当现状
    rows.push('群 ' + g + '（' + d.date + '，' + Math.max(0, Math.round(ageH)) + ' 小时前梳理）：' + String(d.summary).replace(/\s+/g, ' ').slice(0, 220));
  }
  if (!rows.length) return '';
  return '【你梳理过的群消息（要点，不是原话；讲细节时以原话/留档为准，别照念）】\n' + rows.slice(0, 2).join('\n');
}

// 【2026-10-25】每日消息梳理：22 点后（或面板点「现在梳理」）把当天留档的群消息交给本地模型整理。
// 纪律：只读留档、只写 digests/ 与 state.digests；失败只记日志，绝不编造要点。
// 【2026-10-27 修复】加 optDay：允许补跑「昨天」的账（跨午夜启动时今天还没消息，硬跑今天必空）。
async function digestToday(force, optDay) {
  const groups = Array.isArray(CFG.activityGroups) ? CFG.activityGroups : [];
  if (!groups.length) return;
  const today = optDay || new Date().toLocaleDateString('sv-SE');   // 本地 YYYY-MM-DD
  state.digests = state.digests || {};
  // 【2026-10-25】「今天试过了」和「今天梳理出了结果」是两件事：某群当天没消息时不可能有结果，
  // 只按 digests 判重会让它每个 tick 都重试一遍（22-24 点 6 次、每次刷一行日志）。
  // 记一个 digestTried，试过就不再试；面板手动触发（force）仍然可以重跑。
  state.digestTried = state.digestTried || {};
  for (const g of groups) {
    const prev = state.digests[g] || {};
    if (!force && (prev.date === today || state.digestTried[g] === today)) continue;
    try {
      const r = await DIGEST.digest({ group: String(g), from: today, to: today });
      state.digestTried[g] = today; saveState(state);
      if (!r.ok) { info('消息梳理跳过（群 ' + g + '）: ' + r.error); continue; }
      const outDir = path.join(BASE, 'activity', 'digests');
      fs.mkdirSync(outDir, { recursive: true });
      const base = path.join(outDir, String(g) + '-' + today);
      fs.writeFileSync(base + '.md', r.md, 'utf8');
      fs.writeFileSync(base + '.json', JSON.stringify({ meta: r.meta, summary: r.summary }, null, 2), 'utf8');
      state.digests[g] = { date: today, at: Date.now(), summary: r.summary, messages: r.meta.messages, file: base + '.md' };
      saveState(state);
      info('消息梳理完成（群 ' + g + '，' + r.meta.messages + ' 条 / ' + r.meta.chunks + ' 块；本地 ' +
        (r.meta.usedLocalTokens.in + '+' + r.meta.usedLocalTokens.out) + ' tokens，云端 0）');
    } catch (e) { warn('消息梳理失败（群 ' + g + '）: ' + (e && e.message)); }
  }
}

const BASE = __dirname;
const CFG = JSON.parse(fs.readFileSync(path.join(BASE, 'bridge.config.json'), 'utf8'));
SPEECH.configure(CFG); // 说话插件装配（chatStyle.speech 优先，旧键兜底）
// 【2026-11-03 自由时间】她自己的时间：想在电脑上做什么就做什么（安全在环境层，见 freedom.cjs 头注释）
const FREEDOM = require(path.join(BASE, 'plugins', 'freedom'));

// 【2026-10-09 实测修复】机器人的会话存在一个**独立根**里，由
//   C:\Users\33848\.dsh\profiles\headless\cordis.patch.yml 的 `root: ...\sessions-qqbot` 指定
//   （桌面端只扫 <home>\sessions，所以它看不到机器人的会话 —— 这是有意的）。
// 为什么要盯目录：实测 headless CLI **不会把新会话 id 打到 stdout/stderr**，
//   原来靠正则抓 id 的绑定对「新渠道第一次跑」**从来没成功过**（日志里那句
//   「本次是新会话，但输出里没抓到 session id」就是它），后果是同一个群每来一条命令
//   就新建一个会话、上下文断掉。现在改为：一出现新会话目录就绑。
const SESS_ROOT = CFG.sessionStoreRoot || path.join(CFG.dshHome || path.join(process.env.USERPROFILE || '', '.dsh'), 'sessions-qqbot');
function listSessionDirs() {
  const out = [];
  try {
    for (const ws of fs.readdirSync(SESS_ROOT)) {
      const wsPath = path.join(SESS_ROOT, ws);
      let wst; try { wst = fs.statSync(wsPath); } catch (_) { continue; }
      if (!wst.isDirectory()) continue;
      for (const s of fs.readdirSync(wsPath)) {
        if (!/^session-[0-9a-f-]{36}$/i.test(s)) continue;
        let sst; try { sst = fs.statSync(path.join(wsPath, s)); } catch (_) { continue; }
        if (!sst.isDirectory()) continue;
        out.push({ id: s, birthMs: sst.birthtimeMs || sst.ctimeMs || 0, ws });
      }
    }
  } catch (_) { /* 读不到就当没有 */ }
  return out;
}
const LOG = path.join(BASE, 'bridge.log');
const STATE = path.join(BASE, 'state.json');
const STARTUP_STAMP = path.join(BASE, 'startup-notice.stamp.json');

// ---------------------------------------------------------------- 日志
const MAX_LOG = 5 * 1024 * 1024;
function log(level, msg) {
  const line = `[${new Date().toISOString()}] [${level}] ${msg}`;
  console.log(line);
  try {
    if (fs.existsSync(LOG) && fs.statSync(LOG).size > MAX_LOG) {
      fs.renameSync(LOG, LOG + '.1');
    }
    fs.appendFileSync(LOG, line + '\n');
  } catch (_) { /* 日志失败不影响业务 */ }
}
const info = (m) => log('INFO', m);
const warn = (m) => log('WARN', m);
const error = (m) => log('ERROR', m);

// ---------------------------------------------------------------- 状态
function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE, 'utf8')); }
  catch (_) { return { sessionId: null, tasks: 0 }; }
}
function saveState(s) {
  try { fs.writeFileSync(STATE, JSON.stringify(s, null, 2)); }
  catch (e) { warn('状态写入失败: ' + e.message); }
}
let state = loadState();
state.self = SELF.tick(SELF.ensure(state.self, Date.now()), Date.now(), {});
// 启动就把「自己」落盘一次：第几天/关系/心事要跨重启连续，不能只活在内存里。
try { saveState(state); } catch (_) {}

// ------------------------------------------------ 会话锁（用户硬要求）
// 「QQ 上的全部对话锁在同一个 DSH 会话里」= sessionLock.enabled。
// 开启时：
//   ① 若 state.json 还没有 sessionId，就用配置里指定的那个（而不是等到第一次
//      任务才惰性固化）；
//   ② 永久禁止自动新建会话（哪怕任务失败、哪怕会话不存在）。
// 这样"锁在一个会话"就是配置驱动、可审计的，而不是靠惰性逻辑碰巧成立。
// 【用户要求 2026-10-08（澄清版）】一个渠道一个会话：文艺部群与主人私聊
// 必须是**两个不同的 DSH 会话**。理由：文艺部群里部员看得到机器人的回复，
// 而私聊里是主人自己的事（名单文件、电脑操作、路径）；共用一个会话会让两边
// 上下文互相串（群里能问出私聊里说过的事），那既是隐私问题，也不符合
// 「会话 = 一条对话」的语义。键 = 'group:<群号>' / 'private:<QQ号>'。
state.sessions = state.sessions || {};
const MASTER_KEY = 'private:' + String(CFG.masterQQ || '');
// 【2026-10-24 修复·实测事故】换代把会话移进 session-trash 后，state.sessionId（全局兜底）
// 仍指向那个被移走的会话；重启时下面的「回填给主人私聊」把它塞回 state.sessions，
// 于是主人私聊每条消息都报「会话已不在磁盘上 -> 本次不执行」，用户侧表现就是「对话线断了」。
// 两道修：①启动时体检所有绑定，磁盘上找不到的自动解绑；②回填前校验存在性。
(function auditSessionBindings() {
  state.sessionBornAt = state.sessionBornAt || {};
  for (const k of Object.keys(state.sessions)) {
    const v = state.sessions[k];
    if (!v) continue;
    if (!sessionDirOf(v)) {
      delete state.sessions[k];
      delete state.sessionBornAt[k];
      warn(`启动体检：渠道 ${k} 绑定的会话 ${v} 已不在磁盘上（多半是换代后没解绑），已自动解绑；下条消息会新建`);
    }
  }
  if (state.sessionId && !sessionDirOf(state.sessionId)) {
    warn(`启动体检：全局 sessionId ${state.sessionId} 已不在磁盘上，已清空（防止回填到某个渠道）`);
    state.sessionId = null;
  }
  // 【2026-10-24 修复·同一事故的第二个形态】同一个会话被两个渠道共用（实测：解绑后
  // 回填逻辑把文艺部群的会话塞给了老爹私聊）＝私聊内容会串到群里，属隐私问题。
  // 规则：一个会话只留一个渠道，优先留非主人私聊的那个（主人私聊宁肯新建一条）。
  const bySid = {};
  for (const [k, v] of Object.entries(state.sessions)) {
    if (!v) continue;
    (bySid[v] = bySid[v] || []).push(k);
  }
  for (const [sid, keys] of Object.entries(bySid)) {
    if (keys.length < 2) continue;
    const keep = keys.find((k) => k !== MASTER_KEY) || keys[0];
    for (const k of keys) {
      if (k === keep) continue;
      delete state.sessions[k];
      delete state.sessionBornAt[k];
      warn(`启动体检：会话 ${sid} 被多个渠道共用（${keys.join(' / ')}），已把 ${k} 解绑，只留 ${keep}`);
    }
  }
  saveState(state);
})();
// 【2026-10-24】回填只在「这条全局会话没被别的渠道占用」时才做，否则会造成渠道间串线。
if (CFG.masterQQ && !state.sessions[MASTER_KEY] && state.sessionId && sessionDirOf(state.sessionId)
    && !Object.values(state.sessions).includes(state.sessionId)) {
  state.sessions[MASTER_KEY] = state.sessionId; saveState(state);
  info(`已把既有会话归到主人私聊渠道 ${MASTER_KEY}: ${state.sessionId}`);
}

const LOCK = CFG.sessionLock || {};
const SESSION_LOCKED = LOCK.enabled === true;
if (SESSION_LOCKED) {
  if (!state.sessions[MASTER_KEY] && LOCK.sessionId) {
    state.sessions[MASTER_KEY] = LOCK.sessionId; saveState(state);
    info(`会话锁启用：主人私聊渠道固定为 ${LOCK.sessionId}`);
  } else if (state.sessions[MASTER_KEY] && LOCK.sessionId && state.sessions[MASTER_KEY] !== LOCK.sessionId) {
    // 状态与配置不一致时以配置为准（配置是人工意图，state 是运行时产物）
    warn(`会话锁：state(${state.sessions[MASTER_KEY]}) 与配置(${LOCK.sessionId}) 不一致，以配置为准`);
    state.sessions[MASTER_KEY] = LOCK.sessionId; saveState(state);
  }
}
// 【用户要求 2026-10-08】把某个渠道**钉死**在指定会话上：配置是人工意图，优先于 state。
// 用途：文艺部群锁一个专属会话（部员看到的是同一条持续对话线，不会每次换新的）。
const PINNED = LOCK.pinned || {};
for (const [k, v] of Object.entries(PINNED)) {
  if (!v) continue;
  if (state.sessions[k] !== v) {
    info(`会话钉死：渠道 ${k} -> ${v}（原 ${state.sessions[k] || '无'}）`);
    state.sessions[k] = v; state.sessionId = v; saveState(state);
  } else {
    info(`会话钉死：渠道 ${k} 已是 ${v}`);
  }
}

// 渠道 → 会话 id。新渠道没有 id 时允许新建（每个渠道第一次用它自己的会话），
// 但**已绑定 id 的渠道绝不允许静默换会话**（那等于把该渠道的上下文悄悄丢掉）。
function channelSession(chKey) { return (state.sessions && state.sessions[chKey]) || null; }
function bindChannelSession(chKey, sid) {
  state.sessions[chKey] = sid; state.sessionId = sid;
  // 【用户要求 2026-10-23】群消息只保留 24 小时的上下文：记住这条会话的**出生时间**，
  // 到期就换代（新会话 = 只有新消息，旧内容靠 profile 注入的长期记忆）。
  state.sessionBornAt = state.sessionBornAt || {};
  if (!state.sessionBornAt[chKey]) state.sessionBornAt[chKey] = Date.now();
  saveState(state);
  info(`渠道 ${chKey} 的会话 = ${sid}（生于 ${new Date(state.sessionBornAt[chKey]).toLocaleString()}）`);
}

// ------------------------------------------------ 单实例锁（正确性前提）
// 为什么必须有：多个 bridge.js 实例会①同一条 QQ 消息被处理多次（重复调 DSH）
// ②各自维护 sessionId 与 tasks、互相覆盖 heartbeat.json（心跳 pid 与真身不符）。
// 判据用「心跳文件的新鲜度 + 那个 pid 是否真的活着」——**不读对方命令行**，
// 因为提权进程读别人 CommandLine 会拿到空串（本机实测踩过这个坑）。
// 自检：真的走一遍「切条 + 挑表情」这两个函数（不连 NapCat、不跑 DSH），
// 用假 send 把结果打印出来，免得只靠单测证明不了集成没问题。
if (process.argv.indexOf('--selftest') >= 0) {
  const sent = [];
  const fakeSend = async (t) => { sent.push(String(t)); };
  const sample = '文件我看了。里面有三条。要我现在改吗？';
  (async () => {
    await sendSticker(fakeSend, 'selftest');
    for (const b of SPEECH.bubbles(sample, CFG.chatStyle && CFG.chatStyle.bubbleSplit)) await fakeSend(b);
    console.log(JSON.stringify({ sticker: sent[0] || null, bubbles: sent.slice(1) }, null, 1));
    process.exit(0);
  })();
}

// 运维小工具：只数一下表情池，不连 NapCat（node bridge.js --check-stickers）。
if (process.argv.indexOf('--check-stickers') >= 0) {
  const { dir, files } = stickerPool();
  console.log('表情包目录: ' + dir);
  console.log('候选: ' + files.length + ' 张');
  files.slice(0, 8).forEach((p) => console.log('  ' + path.basename(p)));
  process.exit(files.length ? 0 : 1);
}

// --selftest 需要等异步的「假发送」跑完；单实例守卫会用 process.exit 抢在它前面，所以自检时跳过守卫。
if (process.argv.indexOf('--selftest') < 0) (function singleInstanceGuard() {
  const HB = path.join(BASE, 'heartbeat.json');
  try {
    if (fs.existsSync(HB)) {
      const hb = JSON.parse(fs.readFileSync(HB, 'utf8'));
      const ageMs = Date.now() - (hb.ts || 0);
      let alive = false;
      // [2026-10-12 fix] EPERM = 进程活着但当前权限探测不到，绝不能当成"已死"；
      // 只有 ESRCH 才是真的不存在。以前两者都当死，跨权限的第二实例被放行 -> 同一消息被处理两遍。
      try { process.kill(hb.pid, 0); alive = true; }
      catch (e) { alive = !!(e && e.code === 'EPERM'); }
      if (alive && hb.pid !== process.pid && ageMs < 90000) {
        const msg = `已有桥接实例在跑（pid=${hb.pid}，心跳 ${Math.round(ageMs / 1000)}s 前）——本实例退出，避免重复处理消息。`;
        log('WARN', msg);
        // 写一条可审计痕迹（别静默退出）
        try { fs.appendFileSync(path.join(BASE, 'bridge-dup.log'), `${new Date().toISOString()}  ${msg}\r\n`); } catch (_) {}
        process.exit(0);
      }
    }
  } catch (_) { /* 心跳坏了不该拦住启动 */ }
  try { fs.writeFileSync(HB, JSON.stringify({ pid: process.pid, ts: Date.now(), connected: false, sessionId: state.sessionId, tasks: state.tasks })); } catch (_) {}
})();

if (SESSION_LOCKED) {
  info(`【会话锁】已启用：已绑定的渠道优先复用同一会话（现有 ${Object.keys(state.sessions).length} 个渠道绑定）；注意换代仍按 sessionRecycle 阈值执行——超阈值会解绑并新建，届时靠 conv-summary 的纪要续上话头`);
}

// ---------------------------------------------------------------- OneBot 客户端
let ws = null;
// 本地回环连接的退避必须短：NapCat 只把事件推给「当前已连接」的客户端，
// 连不上的那段时间里用户发的消息会被**直接丢弃且不重放**。
// 实测教训（2026-10-03 开机）：桥接 12:49:16 启动，NapCat 12:49:41 才起 3001，
// 而退避已经是 12s→24s，结果 12:49:44 用户发的「大肥鱼你好」掉在缝里，一条回复都没有。
// 3s→6s→12s→24s→30s 这种退避是给公网服务用的，这里打的是 127.0.0.1，没有任何理由。
let reconnectDelay = 1000;
const RECONNECT_MAX = 3000;
let connected = false;
let everConnected = false;   // 只用于「上线通知」发一次

function connect() {
  info(`连接 OneBot: ${CFG.onebotWs}`);
  ws = new WebSocket(CFG.onebotWs, {
    headers: CFG.onebotToken ? { Authorization: `Bearer ${CFG.onebotToken}` } : {},
  });

  ws.on('open', () => {
    connected = true;
    reconnectDelay = 1000;
    info('已连接 OneBot WebSocket');
    writeHeartbeat();
    // 首次连上时主动报一声「已上线」。理由：开机后 NapCat 要 ~25 秒才起 3001，
    // 这段时间用户说话是没人应的，而「没回复」到底是坏了还是没连上，用户分不出来。
    // 发一次就等于把窗口关掉。
    if (!everConnected && CFG.notifyOnStartup !== false) {      everConnected = true;
      notifyStartup().catch((e) => warn('上线通知发送失败: ' + e.message));
    }
  });

  ws.on('message', (data) => {
    let evt;
    try { evt = JSON.parse(data.toString()); } catch (_) { return; }
    handleEvent(evt).catch((e) => error('处理事件异常: ' + e.message));
  });

  ws.on('close', () => {
    connected = false;
    warn(`OneBot 连接断开，${reconnectDelay / 1000}s 后重连`);
    setTimeout(connect, reconnectDelay);
    reconnectDelay = Math.min(Math.round(reconnectDelay * 1.5), RECONNECT_MAX);
  });

  ws.on('error', (e) => {
    connected = false;
    warn('OneBot 连接出错: ' + e.message);
  });
}

// 上线通知：发给白名单里除机器人自己以外的所有私聊用户
async function notifyStartup() {
  const me = String(CFG.selfQQ || '');
  // 【用户要求 2026-10-19】上线通知节流：调试期间反复重启，主人连着收到 3 条"我上线啦"，
  // 这比不回消息更像机器人。默认 6 小时内只发一次（state.lastStartupNoticeAt）。
  const minGap = Number(CFG.startupNoticeMinIntervalMs) || 6 * 60 * 60 * 1000;
  // 【2026-10-19 实测】不能用 state.json 存这个时间：state 是「内存权威 + 单写者」，
  // 旧进程保存一次就会把新进程写进去的字段冲掉（实测：写完 13 秒后又被冲成 0，
  // 于是重启照样刷屏）。改用独立戳文件，谁写谁读，不跟别人抢。
  let last = 0;
  try { last = Number(JSON.parse(fs.readFileSync(STARTUP_STAMP, 'utf8')).ts || 0); } catch (_) {}
  if (Date.now() - last < minGap) {
    info((Math.round((Date.now() - last) / 60000)) + ' 分钟前刚发过上线通知，这次不刷屏了');
    return;
  }
  // 【用户要求 2026-10-24】「每次启动只私信我就行」：默认只发给老爹一人，
  // 不再群发白名单里的其他私聊用户（他们会莫名其妙收到一条上线播报）。
  // 想恢复旧的全体通知：config 里设 startupNoticeToAll: true。
  const targets = (CFG.startupNoticeToAll === true)
    ? (CFG.allowedPrivateUsers || []).filter((u) => String(u) !== me)
    : [CFG.masterQQ].filter((u) => u !== undefined && u !== null && String(u) !== '' && String(u) !== me);
  if (targets.length === 0) return;
  info('上线通知目标: ' + targets.map(String).join(','));
  const text = `✅ 我上线啦～ 暗号是「${CFG.triggerWord}」`;
  for (const u of targets) {
    try {
      await callApi('send_msg', { message_type: 'private', user_id: Number(u), message: text });
      try { fs.writeFileSync(STARTUP_STAMP, JSON.stringify({ ts: Date.now() })); } catch (_) {}
      info(`已发送上线通知 -> ${u}`);
    } catch (e) { warn(`上线通知 -> ${u} 失败: ` + e.message); }
  }
}

// ---------------------------------------------------------------- 主动搭话
// 【用户要求 2026-10-19】"有时候可以主动聊天，但是要看情况"。
// 设计：门（proactive.cjs，可机械检验）+ 模型判断（说什么/该不该说）。
// 纪律：①只在私聊找主人，永远不主动进群；②正在跑任务时不插话；
// ③每天最多 N 次、深夜静默、安静够久才考虑；④模型说 SKIP 就真的不说。
function sendToMaster(text) {
  return callApi('send_msg', { message_type: 'private', user_id: Number(CFG.masterQQ), message: String(text) })
    .then((r) => { info('已发送 -> private:' + CFG.masterQQ + '（' + String(text).length + ' 字' + (r && r.message_id ? '，id=' + r.message_id : '') + '）'); return true; })
    .catch((e) => { warn('发送失败: private:' + CFG.masterQQ + ' ' + e.message); return false; });
}

async function maybeProactive() {
  const P = CFG.proactive || {};
  const chKey = 'private:' + String(CFG.masterQQ || '');
  const pr = (state.proactive = state.proactive || {});

  // 【2026-10-24 看氛围·先结算上一次】她上次主动之后过了 pendingTimeoutMs 还没回：
  // 记一次「被无视」。这不是惩罚他，是让她学会看气氛（下次权重 0.6，再两次就收口）。
  // 他只要回一句话，这个计数立刻归零 —— 一分钟就消气，不记仇。
  const pendAt = Number(pr.pendingAt || 0);
  const pendTimeout = Number(((P.atmosphere || {}).pendingTimeoutMs)) || 4 * 3600000;
  if (pendAt > 0 && Date.now() - pendAt > pendTimeout) {
    pr.ignoredStreak = Number(pr.ignoredStreak || 0) + 1;
    pr.pendingAt = 0;
    saveState(state);
    info('主动搭话：上一次他一直没回（已 ' + Math.round((Date.now() - pendAt) / 60000) + ' 分钟），连续被无视 '
      + pr.ignoredStreak + ' 次');
  }

  // 【2026-10-24 老爹要求「权重放高，但要看氛围」】私聊的「冷」不是安静（安静正是这功能存在的理由），
  // 而是「她连着主动他都没回」「最近一天他基本没说话」。factor 直接乘在 probability 上，
  // 门本身（安静时长/每日上限/静默时段）一条都不放松。
  const dm = ATM.dmHeat({
    now: Date.now(),
    cfg: CFG,
    ignoredStreak: pr.ignoredStreak,
    activeAt: pr.activeAt,
  });
  if (!(dm.factor > 0)) { info('主动搭话：不开口（' + dm.reason + '）'); return; }
  // 【2026-10-24 老爹要求「要让她养成自己」】开不开口不再只看骰子：
  // 先算她此刻「有多想说」（来自心事、情绪余温、亲近度、她自己定的目标、疲惫、被无视），
  // 概率 = 基础概率 × (0.6 + 0.8×冲动) × 气氛。没冲动也留着 60% 的底（她本来就爱说话）；
  // 有冲动时几乎一定开口 —— 而且**她为什么想说**会写进提示词，不是「骰子赢了」。
  const grow = (state.growth = GROW.ensure(state.growth, Date.now()));
  const closeness = Number((((state.self || {}).relations || {})[chKey] || {}).closeness || 0);
  const urge = GROW.urgeForDm({
    now: Date.now(),
    self: state.self,
    growth: grow,
    closeness,
    active24: (pr.activeAt || []).length,
    ignoredStreak: pr.ignoredStreak,
  });
  const scaledProbability = GROW.dmProbability(P.probability, urge.urge, dm.factor, CFG);
  const cfgForGate = Object.assign({}, CFG, {
    proactive: Object.assign({}, P, { probability: scaledProbability }),
  });
  const gate = proactiveGate({ now: Date.now(), busy: running || queue.length > 0, cfg: cfgForGate, state });
  if (!gate.allow) { info('主动搭话：不开口（' + gate.reason + (gate.reason === 'dice' ? '，机会 ' + scaledProbability.toFixed(2) + '（冲动 ' + urge.urge + '，气氛 ' + dm.level + ' ×' + dm.factor + '）' : '') + '）'); return; }
  const d = new Date();
  const hhmm = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  const mins = Math.round((gate.silenceMs || 0) / 60000);
  const prompt = String(P.prompt || '')
    .split('{time}').join(hhmm)
    .split('{minutes}').join(String(mins));
  // 【2026-10-22 活人感】同一段 prompt 每天说同样的话最像机器：按钟点给一个「此刻场景」，
  // 清早/中午/下午/傍晚/深夜各有各的话题重心，开场也被要求换。
  const hh = d.getHours();
  const scene = (hh >= 6 && hh < 10) ? '清早刚醒：可以问他睡得怎么样、今天有什么要紧事，别一上来就派活'
    : (hh >= 10 && hh < 14) ? '中午：适合问吃饭、提醒别饿着、顺便说一句自己刚在干嘛'
    : (hh >= 14 && hh < 18) ? '下午：适合随口一句、分享点小事、或者关心他手头的事顺不顺'
    : (hh >= 18 && hh < 22) ? '傍晚到晚上：可以问他今天怎么样、吃了什么，语气松一点'
    : '夜里：只说一句短的，催他早点睡，别拉长聊';
  // 【2026-10-22 自我状态】主动搭话不是定时播报：先看自己心里有没有挂着的事，有就顺着那件事开口。
  let selfPrompt = '';
  try {
    const th = SELF.pendingThought(state.self, Date.now());
    selfPrompt = SELF.selfBlock(state.self, chKey, Date.now());
    if (th) selfPrompt += '\n【你现在最想说的】' + th.text + '（可以围绕这个开口，也可以只借它的情绪，别生硬复述）';
  } catch (_) {}
  // 【2026-10-24 老爹要求「好养成她的性格」】开口要有她自己的材料：
  // 她今天在网上看到的一句话（browse 落的 lastWeb）比任何模板问候都更像她本人。
  // 纪律：只给一句、明确「别照念」，绝不把她学到的东西整段倒出来。
  const material = selfMaterial();
  // 【2026-10-24 养成自己】把「她自己的习惯 / 她自己想做的事 / 上一次的动机」拼进去，
  // 并**明确告诉她此刻为什么想开口** —— 这样她说的话有内在动机，而不是被概率推着开口。
  const growth = GROW.growthBlock(grow, Date.now());
  const why = urge.reasons.length
    ? '【你此刻为什么想开口（这是你自己的动机，不是任务）】' + urge.reasons.join('；')
    : '';
  // 【2026-10-24 活人感】主动开口同样要有「她自己的当下」：她刚才在干嘛、她是谁。
  let aliveBits = '';
  try {
    const pres = (state.presence = state.presence || { doing: '', since: 0 });
    if (!pres.doing) SPEECH.tickPresence(state, Date.now(), {});
    aliveBits = SPEECH.presenceLine(pres, Date.now());
  } catch (_) {}
  const fullPrompt = prompt + '\n' + selfPrompt + (material ? '\n' + material : '')
    + (growth ? '\n' + growth : '') + (why ? '\n' + why : '')
    + (aliveBits ? '\n' + aliveBits : '')
    + '\n【你是谁】你是住在虚拟世界的活人，不是客服：说你自己想说的，不用汇报、不用解释、不用总结。'
    + '\n【此刻场景】现在是 ' + hhmm + '，' + scene + '。别每天用同一个开头。';
  let ans;
  try {
    ans = await runDsh(fullPrompt, async () => {}, chKey, CFG.masterQQ);
  } catch (e) {
    warn('主动搭话生成失败: ' + e.message);
    return;
  }
  const acc = acceptProactive(ans, P.maxChars);
  if (!acc.ok) { info('主动搭话：放弃（' + acc.reason + '，原文 ' + JSON.stringify(String(ans).slice(0, 50)) + '）'); return; }
  if (!(await sendToMaster(acc.text))) return;
  // 【2026-10-22】说出口了：那件心事不再挂着（说过的话不该反复念叨）。
  try { SELF.markSpoken(state.self, Date.now()); } catch (_) {}
  // 【2026-10-24 养成自己】她说的每句话都在教她自己：口癖/自称从这里长出来（只学自己，不学别人），
  // 同时留一条「这次为什么想开口」，下次提示词里她自己能看到。
  try { GROW.absorbSelf(grow, acc.text, Date.now()); GROW.recordWhy(grow, urge.reasons, Date.now()); } catch (_) {}
  // 【2026-10-24】不能整体替换 state.proactive —— 那会把 ignoredStreak / activeAt / replied 一起丢掉
  // （旧写法就是整体赋值，新字段会被静默清零）。
  state.proactive = Object.assign({}, state.proactive, {
    day: gate.day,
    count: (gate.count || 0) + 1,
    lastAt: Date.now(),
    pendingAt: Date.now(),
  });
  // 反重复：把她这次主动说的话记进 lastReply，下一轮（包括下次主动）的提示词会带上「你上次说的是这句」。
  state.lastReply = state.lastReply || {};
  state.lastReply[chKey] = String(acc.text).slice(0, 120);
  saveState(state);
  info('主动搭话已发送（今天第 ' + state.proactive.count + ' 次，安静 ' + mins + ' 分钟，气氛 '
    + dm.level + ' ×' + dm.factor + '，机会 ' + scaledProbability.toFixed(2) + '）');
  const vChance = Number((CFG.voice || {}).proactiveChance);
  if ((CFG.voice || {}).enabled === true && Number.isFinite(vChance) && Math.random() < vChance) {
    await sendVoice(sendToMaster, acc.text, 'proactive');
  }
  const chance = Number(P.stickerChance);
  if (Number.isFinite(chance) && Math.random() < chance) {
    await sendSticker(sendToMaster, 'proactive');
  }
}

function startProactive() {
  const P = CFG.proactive || {};
  if (P.enabled !== true) { info('主动搭话：已关闭'); return; }
  const every = Math.max(5 * 60 * 1000, Number(P.checkIntervalMs) || 30 * 60 * 1000);
  setInterval(() => {
    maybeProactive().catch((e) => warn('主动搭话异常: ' + e.message));
  }, every);
  // 【2026-10-24 实测】原来用 Math.round(ms/3600000)：1.5 小时会显示成「2 小时」，日志与配置不一致。
  const silenceH = Number.isFinite(Number(P.minSilenceMs)) ? Number(P.minSilenceMs) / 3600000 : 3;
  info('主动搭话：每 ' + Math.round(every / 60000) + ' 分钟评估一次；安静 ≥ '
    + (Number.isInteger(silenceH) ? silenceH : silenceH.toFixed(1)) + ' 小时、每天 ≤ '
    + (Number(P.maxPerDay) || 2) + ' 次、' + (Array.isArray(P.quietHours) ? P.quietHours.join('-') : '23-8') + ' 点静默；'
    + '基础概率 ' + (Number.isFinite(Number(P.probability)) ? Number(P.probability) : 0.5)
    + '（按气氛 ×0.85~×1.25，连续被无视 ≥' + (Number(((P.atmosphere || {}).stopAfterIgnored)) || 3) + ' 次收口）');
}

function callApi(action, params) {
  return new Promise((resolve, reject) => {
    if (!ws || ws.readyState !== WebSocket.OPEN) { reject(new Error('未连接')); return; }
    const echo = `dsh-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const timer = setTimeout(() => reject(new Error('API 超时: ' + action)), 20000);
    const onMsg = (raw) => {
      let m; try { m = JSON.parse(raw.toString()); } catch (_) { return; }
      if (m.echo === echo) {
        clearTimeout(timer); ws.off('message', onMsg);
        m.status === 'ok' || m.retcode === 0 ? resolve(m.data) : reject(new Error(m.message || m.wording || 'API 失败'));
      }
    };
    ws.on('message', onMsg);
    ws.send(JSON.stringify({ action, params, echo }));
  });
}

// ---------------------------------------------------------------- 称呼（用户要求 2026-10-22）
// 只有老爹本人的 QQ 叫「老爹」；其他人按 QQ 资料性别叫「哥哥」「姐姐」，
// 性别拿不到就叫「同学」。这件事不能交给模型猜，所以在这里一次定死。
// 提示词里凡是「跟着当前对话者变」的称呼都写成占位符 {ADDR}，由这里替换；
// 「老爹家的猫娘大肥鱼」这类归属表述不用占位符 —— 她是老爹家的，对谁都不变。
const ADDR = CFG.addressing || {};
const ADDR_MASTER = String(ADDR.master || '老爹');
const ADDR_DEFAULT = String(ADDR.default || '同学');
const ADDR_BY_SEX = ADDR.bySex || { male: '哥哥', female: '姐姐' };
// 【2026-11-04 老爹交代】按 QQ 定制称呼（优先于按性别）：byQQ 里的号用指定称呼。例：1513171032=周康杰→学长。
const ADDR_BY_QQ = (ADDR.byQQ && typeof ADDR.byQQ === 'object') ? ADDR.byQQ : {};
const ADDR_TTL = Number(ADDR.cacheTtlMs) > 0 ? Number(ADDR.cacheTtlMs) : 7 * 24 * 3600 * 1000;

function withTimeout(promise, ms, tag) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('超时: ' + tag)), ms);
    promise.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}

async function sexOf(userId, groupId) {
  const uid = String(userId || '');
  if (!uid) return '';
  try {
    const cache = (state.sexCache = state.sexCache || {});
    const hit = cache[uid];
    if (hit && (hit.sex === 'male' || hit.sex === 'female') && Date.now() - Number(hit.at || 0) < ADDR_TTL) return hit.sex;
    const d = (groupId !== null && groupId !== undefined)
      ? await withTimeout(callApi('get_group_member_info', { group_id: Number(groupId), user_id: Number(uid), no_cache: false }), 4000, 'get_group_member_info')
      : await withTimeout(callApi('get_stranger_info', { user_id: Number(uid), no_cache: false }), 4000, 'get_stranger_info');
    const sex = String((d && d.sex) || '');
    if (sex === 'male' || sex === 'female') {
      cache[uid] = { sex, at: Date.now() };
      try { saveState(state); } catch (_) {}
      return sex;
    }
    info('QQ ' + uid + ' 的性别未知（sex=' + (sex || '空') + '）→ 按「' + ADDR_DEFAULT + '」称呼');
    return '';
  } catch (e) {
    info('查称呼性别失败（按「' + ADDR_DEFAULT + '」称呼，不影响任务）: QQ ' + uid + ' ' + (e && e.message));
    return '';
  }
}

// 语境：私聊看对方是谁；群里看「这条消息的发送者」是谁（群成员资料更可靠）。
async function resolveAddr(userId, groupId) {
  if (ADDR.enabled === false) return ADDR_DEFAULT;
  const uid = String(userId || '');
  if (uid && uid === String(CFG.masterQQ || '')) return ADDR_MASTER;
  if (uid && ADDR_BY_QQ[uid]) return String(ADDR_BY_QQ[uid]);
  const sex = await sexOf(uid, groupId);
  return ADDR_BY_SEX[sex] || ADDR_DEFAULT;
}

// ---------------------------------------------------------------- 会话换代（用户要求 2026-10-22）
// 「每一个会话上下文满了，就开一个新对话、删掉旧对话，新对话要记得读取记忆」。
// 判据用**本轮实际 inputTokens**（= 记忆注入 + 历史），不用会话文件大小：
// 它直接反映这一轮模型背了多重的东西。超过阈值 → 本轮回复照常发，然后解绑该渠道
// （下一条消息 bridge 会自动新建会话）并把旧会话移到 session-trash（可恢复，不硬删）。
// 新会话的记忆由 dsh-memory-evolve 按 profile 注入，换代本身不需要额外动作。
// 纪律：换代必须在**回复已经生成之后**做，绝不在半路丢消息；失败只记日志，不影响回复。
const RECYCLE = CFG.sessionRecycle || {};
const RECYCLE_ON = RECYCLE.enabled !== false;
const RECYCLE_MAX_INPUT = Number(RECYCLE.maxInputTokens) > 0 ? Number(RECYCLE.maxInputTokens) : 1000000;
// 【2026-10-23】按时间换代：群消息只需要 24 小时的上下文，更早的由长期记忆承担。
const RECYCLE_MAX_AGE_H = Number(RECYCLE.maxAgeHours) > 0 ? Number(RECYCLE.maxAgeHours) : 24;
const RECYCLE_AGE_SCOPE = String(RECYCLE.ageScope || 'group');
// 【2026-12-02 需求】换代只保留最近 N 分钟记忆；摘要落盘后删掉旧会话大目录并在超过
// keepRecent 时清理最旧的 conv 纪要与回收目录 —— 释放磁盘、别占内存。
const RECYCLE_RECENT_MIN = Number(RECYCLE.recentMinutes) > 0 ? Number(RECYCLE.recentMinutes) : 30;
const RECYCLE_KEEP_RECENT = Number(RECYCLE.keepRecent) > 0 ? Number(RECYCLE.keepRecent) : 30;
const RECYCLE_KEEP_TRASH = Number(RECYCLE.keepTrashDirs) > 0 ? Number(RECYCLE.keepTrashDirs) : 30;
const RECYCLE_DELETE_AFTER = RECYCLE.deleteRawAfterSummary !== false; // 默认true
// 【2026-12-21 老爹要求】用户超过 N 分钟没发消息就自动换代（默认 30 分钟；idleMinutes:0 可关）。
const RECYCLE_IDLE_RAW = RECYCLE.idleMinutes;
const RECYCLE_IDLE_MIN = (RECYCLE_IDLE_RAW === false || Number(RECYCLE_IDLE_RAW) === 0)
  ? 0
  : (Number(RECYCLE_IDLE_RAW) > 0 ? Number(RECYCLE_IDLE_RAW) : 30);

function ageRecycleDue(chKey, now) {
  const born = (state.sessionBornAt || {})[chKey];
  if (!born) return false;
  const hours = (now - Number(born)) / 3600000;
  if (!(hours >= RECYCLE_MAX_AGE_H)) return false;
  if (RECYCLE_AGE_SCOPE === 'all') return true;
  return String(chKey).startsWith('group:');
}

// 【2026-12-21】空闲换代：以该渠道最后一条用户消息时间 state.lastUserAt[chKey] 为准。
function idleRecycleDueAt(lastUserAt, now) {
  if (!(RECYCLE_IDLE_MIN > 0)) return false;
  const t = Number(lastUserAt || 0);
  if (!(t > 0)) return false;
  return (now - t) >= RECYCLE_IDLE_MIN * 60000;
}

// 该渠道是否有任务正在跑或排队（有就跳过换代，等本轮结束后的下一轮巡检再换，绝不在半路丢消息）。
function isChannelBusy(chKey) {
  try {
    if (typeof current !== 'undefined' && current && current.item && current.item.chKey === chKey) return true;
    if (typeof queue !== 'undefined' && Array.isArray(queue) && queue.some((it) => it && it.chKey === chKey)) return true;
  } catch (_) {}
  return false;
}

// 老绑定没有出生时间：用会话目录的时间兜底（拿不到就记现在），否则它们永远不会按时间换代。
(function seedBornAt() {
  state.sessionBornAt = state.sessionBornAt || {};
  let changed = false;
  for (const k of Object.keys(state.sessions || {})) {
    if (state.sessionBornAt[k]) continue;
    let born = 0;
    try {
      const dir = sessionDirOf(state.sessions[k]);
      if (dir) born = fs.statSync(dir).birthtimeMs || fs.statSync(dir).mtimeMs || 0;
    } catch (_) {}
    state.sessionBornAt[k] = born > 0 ? Math.round(born) : Date.now();
    changed = true;
    info('补种会话出生时间：' + k + ' → ' + new Date(state.sessionBornAt[k]).toLocaleString());
  }
  if (changed) saveState(state);
})();

function sessionDirOf(sid) {
  if (!sid) return null;
  const roots = [SESS_ROOT, path.join(CFG.dshHome || '', 'sessions')].filter(Boolean);
  for (const root of roots) {
    let wsList;
    try { wsList = fs.readdirSync(root); } catch (_) { continue; }
    for (const ws of wsList) {
      const cand = path.join(root, ws, sid);
      try { if (fs.statSync(cand).isDirectory()) return cand; } catch (_) { /* 继续找 */ }
    }
  }
  return null;
}

// 【2026-12-02】只保留最近 keepN 份 conv 纪要（按文件名里的时间戳倒序），多余的删掉。返回删除数。
function pruneConvDir(keepN) {
  let removed = 0;
  try {
    const dir = path.join(BASE, 'memory', 'conv');
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.md'))
      .map((f) => ({ f, m: fs.statSync(path.join(dir, f)).mtimeMs }))
      .sort((a, b) => b.m - a.m);
    for (let i = keepN; i < files.length; i++) {
      try { fs.unlinkSync(path.join(dir, files[i].f)); removed++; } catch (_) {}
    }
  } catch (_) {}
  return removed;
}

// 只保留最近 keepN 个回收目录（recycle-*），更旧的整目录删掉 —— 防「摘要失败也一直堆盘」。
function pruneTrashDirs(trashRoot, keepN) {
  let removed = 0;
  try {
    const dirs = fs.readdirSync(trashRoot)
      .filter((d) => /^recycle-/.test(d) && fs.statSync(path.join(trashRoot, d)).isDirectory())
      .sort().reverse();
    for (let i = keepN; i < dirs.length; i++) {
      try { fs.rmSync(path.join(trashRoot, dirs[i]), { recursive: true, force: true }); removed++; } catch (_) {}
    }
  } catch (_) {}
  return removed;
}

function recycleChannel(chKey, sid, extra) {
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const trashRoot = RECYCLE.trashRoot || path.join(CFG.dshHome || path.join(process.env.USERPROFILE || '', '.dsh'), 'session-trash');
  let moved = null, moveErr = '';
  if (sid && RECYCLE.keepFiles !== false) {
    const dir = sessionDirOf(sid);
    if (dir) {
      try {
        const dest = path.join(trashRoot, 'recycle-' + stamp);
        fs.mkdirSync(dest, { recursive: true });
        const target = path.join(dest, path.basename(dir));
        fs.renameSync(dir, target);
        moved = target;
      } catch (e) { moveErr = e && e.message ? e.message : String(e); }
    } else {
      moveErr = '会话目录不在磁盘上（可能已被删）';
    }
  }
  delete state.sessions[chKey];
  // 【2026-10-24】全局兜底字段必须一起清：否则重启时启动逻辑会把这条已被移走的会话
  // 回填给主人私聊，导致「对话线断了」（每条消息都报会话不在磁盘上）。
  if (String(state.sessionId || '') === String(sid || '')) state.sessionId = null;
  if (state.sessionBornAt) delete state.sessionBornAt[chKey];
  state.recycled = state.recycled || {};
  state.recycled[chKey] = Object.assign({ at: Date.now(), from: sid || null, moved, moveErr }, extra || {});
  saveState(state);
  info('会话换代：' + chKey + ' ' + (sid || '(无)') + ' → 已解绑；旧会话 '
    + (moved ? '已移入 ' + moved : '未移动（' + (moveErr || 'keepFiles=false') + '）')
    + '；下一条消息会自动新建会话，记忆由 profile 注入');
  // 【2026-10-25】换代之后才做纪要：旧会话已在回收区（只读），新会话照常聊，本地慢慢摘要。
  // 纪律：不阻塞、不参与发送链路；失败只记日志；产出只写 memory/conv 与 state.convSummaries。
  if (moved && (CFG.sessionRecycle || {}).summarize !== false) {
    setImmediate(() => {
      CONV.summarize({ dir: moved, recentMinutes: RECYCLE_RECENT_MIN }).then((res) => {
        if (!res.ok) { info('会话纪要跳过（' + chKey + '）：' + res.error); return; }
        let fp = '';
        try { fp = CONV.save(chKey, res, path.join(BASE, 'memory', 'conv')); } catch (e) { fp = ''; }
        state.convSummaries = state.convSummaries || {};
        state.convSummaries[chKey] = {
          at: Date.now(), file: fp, summary: res.summary, chunks: res.chunks,
          messages: res.messages, sessionTotal: res.sessionTotal, windowed: res.windowed,
          recentMin: res.recentMin, ms: res.ms,
        };
        saveState(state);
        info('会话纪要完成（' + chKey + '）：保留最近 ' + RECYCLE_RECENT_MIN + ' 分钟 → '
          + (res.windowed ? ('窗口内 ' + res.messages + '/' + res.sessionTotal + ' 条') : ('全量 ' + res.messages + ' 条'))
          + ' / ' + res.chunks + ' 块，' + Math.round((res.ms || 0) / 1000) + ' 秒；'
          + '后端 ' + (res.backend || '?') + '，云端 0；下次这个渠道会带上它');
        // 【2026-12-02 自动删除不要占内存】摘要已落盘 + 已进 state → 删掉旧会话大目录（数百 MB 级）
        if (RECYCLE_DELETE_AFTER && fs.existsSync(moved)) {
          try { fs.rmSync(moved, { recursive: true, force: true }); info('已删除旧会话目录（摘要已入库）：' + moved); }
          catch (e) { warn('删除旧会话目录失败：' + (e && e.message)); }
        }
        const rc = pruneConvDir(RECYCLE_KEEP_RECENT);
        if (rc > 0) info('清理旧 conv 纪要 ' + rc + ' 份（保留最近 ' + RECYCLE_KEEP_RECENT + ' 份）');
      }).catch((e) => warn('会话纪要失败（' + chKey + '）: ' + (e && e.message)));
    });
  }
  // 无论是否摘要，都把回收目录数量压在上限内（默认 30），避免长期堆积占盘。
  const rt = pruneTrashDirs(trashRoot, RECYCLE_KEEP_TRASH);
  if (rt > 0) info('清理旧回收目录 ' + rt + ' 个（保留最近 ' + RECYCLE_KEEP_TRASH + ' 个）');
  return { moved, moveErr };
}

// 【2026-12-21 老爹要求】空闲换代巡检：每 60 秒扫一遍已绑定会话的渠道；
// 超过 idleMinutes（默认 30）没收到用户消息 → 解绑并换代（旧会话进回收区，纪要照常后台做）。
// 跳过正在跑/排队中的渠道；只记日志，不主动发 QQ 消息。
function sweepIdleRecycles(now = Date.now()) {
  if (!RECYCLE_ON || !(RECYCLE_IDLE_MIN > 0)) return [];
  const done = [];
  for (const chKey of Object.keys(state.sessions || {})) {
    const sid = state.sessions[chKey];
    if (!sid) continue;
    if (isChannelBusy(chKey)) continue;
    const last = Number((state.lastUserAt || {})[chKey] || 0);
    if (!idleRecycleDueAt(last, now)) continue;
    try {
      const r = recycleChannel(chKey, sid, { reason: 'idle', idleMinutes: RECYCLE_IDLE_MIN, idleMs: now - last, lastUserAt: last });
      info('空闲换代：' + chKey + ' 已 ' + Math.round((now - last) / 60000) + ' 分钟没收到用户消息（阈值 ' + RECYCLE_IDLE_MIN + ' 分钟）→ ' + JSON.stringify(r));
      done.push(chKey);
    } catch (e) { warn('空闲换代失败（' + chKey + '）: ' + (e && e.message)); }
  }
  return done;
}
{
  const _idleTimer = setInterval(() => {
    try { sweepIdleRecycles(Date.now()); } catch (e) { warn('空闲换代巡检异常: ' + (e && e.message)); }
  }, 60000);
  if (_idleTimer.unref) _idleTimer.unref();
}

// 桥接自己拼的固定话术（触发词提示、失败兜底、断线提示）里写着「老爹」，
// 对外发之前按当前对象换掉；只换称呼，不碰任何数据。
function personalize(text, addr) {
  const s = String(text == null ? '' : text);
  if (!addr || addr === ADDR_MASTER) return s;
  return s.replace(/老爹/g, addr);
}

// ---------------------------------------------------------------- 心跳（给看门狗判活）
function writeHeartbeat() {
  try {
    // queue/running 是排障用的：光看 pid+ts 分不清「活着但一句话不答」和「死了」。
    fs.writeFileSync(path.join(BASE, 'heartbeat.json'), JSON.stringify({
      pid: process.pid, ts: Date.now(), connected, sessionId: state.sessionId, tasks: state.tasks,
      queue: (typeof queue !== 'undefined' && queue) ? queue.length : 0,
      running: (typeof running !== 'undefined') ? !!running : false,
    }));
  } catch (_) {}
}
setInterval(writeHeartbeat, 30000);

// ---------------------------------------------------------------- 活动留档
// 【用户要求 2026-10-08】文艺部群里出现的活动要留档，学期末用来算加分。
// 把 activityGroups 里**所有**消息（含图片/文件，哪怕没有触发词、哪怕没有文字）
// 原样追加到 activity/raw/YYYY-MM-DD.jsonl：一条一行 JSON，只追加、永不覆盖。
// 记录带 sender.card（群昵称）与每个消息段，学期末可回答「谁、什么时候、发了什么」。
const ACT_DIR = CFG.activityLogDir || path.join(BASE, 'activity');
function recordActivity(evt, groupId, userId) {
  const now = new Date();
  const day = now.toISOString().slice(0, 10);
  const dir = path.join(ACT_DIR, 'raw');
  fs.mkdirSync(dir, { recursive: true });
  const segs = Array.isArray(evt.message)
    ? evt.message
    : [{ type: 'text', data: { text: String(evt.message || '') } }];
  const sender = evt.sender || {};
  const rec = {
    t: now.toISOString(),
    group: groupId,
    user: userId,
    name: sender.card || sender.nickname || '',
    role: sender.role || '',
    msgId: String(evt.message_id || ''),
    text: extractText(evt.message),
    segs: segs.map((s) => {
      const d = s.data || {};
      if (s.type === 'text') return { type: 'text', text: d.text || '' };
      if (s.type === 'image') return { type: 'image', file: d.file || '', url: d.url || '' };
      if (s.type === 'file') return { type: 'file', name: d.file || d.name || '', size: d.file_size || 0, id: d.file_id || '' };
      if (s.type === 'video') return { type: 'video', file: d.file || '', url: d.url || '', size: d.file_size || 0 };
      if (s.type === 'at') return { type: 'at', qq: String(d.qq || '') };
      if (s.type === 'reply') return { type: 'reply', id: String(d.id || '') };
      if (s.type === 'face') return { type: 'face', id: String(d.id || '') };
      if (s.type === 'forward') return { type: 'forward', id: String(d.id || '') };
      return { type: s.type };
    }),
  };
  fs.appendFileSync(path.join(dir, day + '.jsonl'), JSON.stringify(rec) + '\n');
}

// ---------------------------------------------------------------- 事件处理
// 入群/退群通知也留档 —— 这是「谁参加了这个活动」最硬的证据（比事后回忆可靠）。
function handleNotice(evt) {
  try {
    const gid = evt.group_id ? String(evt.group_id) : null;
    if (!gid || !(CFG.activityGroups || []).map(String).includes(gid)) return;
    const nt = evt.notice_type || '';
    if (nt !== 'group_increase' && nt !== 'group_decrease') return;
    const now = new Date();
    const dir = path.join(ACT_DIR, 'raw');
    fs.mkdirSync(dir, { recursive: true });
    const rec = {
      t: now.toISOString(),
      group: gid,
      user: String(evt.user_id || ''),
      name: '',
      role: '',
      msgId: '',
      notice: nt,
      text: nt === 'group_increase' ? '加入群聊' : '退出群聊',
      segs: [{ type: 'notice', notice: nt, operator: String(evt.operator_id || '') }],
    };
    fs.appendFileSync(path.join(dir, now.toISOString().slice(0, 10) + '.jsonl'), JSON.stringify(rec) + '\n');
  } catch (e) { warn('notice 留档失败: ' + e.message); }
}

// ---------------------------------------------------------------- 群聊搭话（活人感）
// 【2026-10-22 老爹要求「要有活人感」】在群里，机器人原来只有被点名（触发词/@）才开口，
// 群里聊得再热闹它也一声不吭 —— 那是「一个工具」，不是一个「在场的人」。
// 这里补一条克制的插话路径，四条硬门缺一不可：①只在自己被允许的群；
// ②不插正在跑任务的时候；③有安静期 + 每日上限 + 静默时段；④模型说 SKIP 就真的闭嘴。
// 判据是「少说但说得对」，不是「话多」—— 刷屏比沉默更像机器。
const groupRecent = new Map();
function noteGroupMsg(gid, name, text) {
  if (!gid) return;
  const arr = groupRecent.get(gid) || [];
  arr.push(String(name || '?') + '：' + String(text || '').slice(0, 120));
  while (arr.length > 6) arr.shift();
  groupRecent.set(gid, arr);
}

// 【2026-10-24 老爹要求「看氛围，群冷就少说话或者不说」】
// 群里的「冷」不能靠感觉：留最近两小时**别人**发言的时间戳，交给 atmosphere.groupHeat
// 判「现在有没有人在说话、几个人在说、她是不是刚自言自语完」。
// 只存内存（重启从零 = 样本不足按冷处理 = 不说），但绝不落盘：这是分钟级的气息，不是资产。
const groupMeta = new Map();
function noteGroupMeta(gid, uid) {
  if (!gid) return;
  const key = String(gid);
  const arr = groupMeta.get(key) || [];
  arr.push({ at: Date.now(), uid: String(uid || '') });
  const cut = Date.now() - 2 * 3600000;
  while (arr.length && arr[0].at < cut) arr.shift();
  while (arr.length > 200) arr.shift();
  groupMeta.set(key, arr);
}

// 【2026-11-09 老爹交代「读取历史记录（派发给小模型辅助）」】
// 群里的上下文不该只有本进程启动之后那 6 句：用 OneBot 的 get_group_msg_history 拉一段**逐字**历史；
// 太长了才交给本机小模型压成要点（只压不改：人名/数字/时间/文件名必须原样），
// 小模型不可用就整段退回原文 —— 绝不静默变成空上下文，也绝不拿「大概意思」代替别人说过的话。
const GROUP_HIST = { cache: new Map() };
async function groupHistoryLines(gid, opts) {
  const o = Object.assign({ count: 20, cooldownMs: 45000, summarizeOver: 900, keepTail: 8, summarizeTimeoutMs: 25000 },
    (CFG.groupHistory || {}), opts || {});
  const key = String(gid || '');
  if (!key) return '';
  const now = Date.now();
  const hit = GROUP_HIST.cache.get(key);
  if (hit && now - hit.at < Number(o.cooldownMs)) return hit.lines;
  let list = [];
  try {
    const data = await withTimeout(callApi('get_group_msg_history', { group_id: Number(key), count: Number(o.count) }), 6000, 'get_group_msg_history');
    list = GH.parseHistory(data, CFG.selfQQ);
  } catch (e) {
    warn('读群历史失败（' + key + '），用内存里最近几句顶着: ' + (e && e.message));
    if (hit) return hit.lines;
    return (groupRecent.get(key) || []).slice(-6).join('\n');
  }
  let lines = GH.format(list, { max: Number(o.count) });
  if (!lines) return hit ? hit.lines : '';
  // 太长才压：小模型要点 + 末尾原话（要点可能漏，原话不会）
  if (lines.length > Number(o.summarizeOver)) {
    const tail = GH.format(list, { max: Number(o.keepTail) });
    try {
      const sum = await GH.summarizeWithLocal(lines, {
        baseUrl: (CFG.localChat && CFG.localChat.baseUrl) || 'http://127.0.0.1:11434',
        model: (CFG.groupHistory && CFG.groupHistory.model) || (CFG.localChat && CFG.localChat.model) || 'qwen2.5:7b-instruct',
        timeoutMs: Number(o.summarizeTimeoutMs) || 25000,
      });
      lines = '（小模型压的要点，细节以原话为准）\n' + sum + '\n（最后几句原话）\n' + tail;
      info('群历史交给本机小模型压缩（' + key + '）：' + list.length + ' 条 -> ' + sum.length + ' 字');
    } catch (e) {
      warn('小模型压缩群历史失败（' + key + '），直接用原话: ' + (e && e.message));
    }
  }
  GROUP_HIST.cache.set(key, { at: now, lines });
  return lines;
}

// 一次性问一句（不挂在任何会话上）：给搭话/判断这类「不需要历史」的调用用，
// 这样不会把「要不要说话」这种元指令写进群聊会话的历史里污染上下文。
// 【2026-10-22 实测】一次性调用同样会撞上模型侧断线（17:07 那次群搭话 5 次 TRANSPORT 全空），
// 而搭话是低风险小事 —— 空一次就再试一次，别因为网络抖一下就永远闭嘴。
async function runOnce(promptText, timeoutMs) {
  let last = '';
  for (let i = 0; i < 2; i++) {
    last = await runOnceAttempt(promptText, timeoutMs);
    if (String(last || '').trim()) return last;
    if (i === 0) { warn('一次性调用返回空（可能是 TRANSPORT 断线），1.5s 后重试一次'); await new Promise((r) => setTimeout(r, 1500)); }
  }
  return last;
}

function runOnceAttempt(promptText, timeoutMs) {
  return new Promise((resolve) => {
    const args = [CFG.dshBin, '--profile', CFG.dshProfile, '--json', String(promptText || '')];
    let child;
    try {
      child = spawn(CFG.nodeExe, args, {
        cwd: CFG.dshCwd,
        windowsHide: true,
        env: {
          ...process.env,
          DSH_HOME: CFG.dshHome,
          DSH_PERMISSION_MODE: process.env.DSH_PERMISSION_MODE || 'danger-full-access',
      // 【2026-10-22 实测】百炼（dashscope.aliyuncs.com）是国内端点，而本机 HTTPS_PROXY 指向
      // 127.0.0.1:7890：代理一挂，headless 请求就全变成 `dsh: TRANSPORT: Connection error.`
      // （18:32 连续三次，用户看到的是「我走神了一下下」）。这里显式把国内模型端点排除出代理，
      // 其它外网仍按老爹的要求走节点。
      NO_PROXY: [process.env.NO_PROXY, process.env.no_proxy, 'dashscope.aliyuncs.com', 'aliyuncs.com', 'localhost', '127.0.0.1', '::1'].filter(Boolean).join(','),
          DSH_TOOLS_MODE: process.env.DSH_TOOLS_MODE || 'ptc',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) { resolve(''); return; }
    let buf = '', finalText = '', textAcc = '', done = false;
    const finish = () => { if (done) return; done = true; clearTimeout(timer); resolve((finalText || textAcc || '').trim()); };
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch (_) {} finish(); }, timeoutMs || 180000);
    child.stdout.on('data', (d) => {
      buf += d.toString();
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const ln = buf.slice(0, i); buf = buf.slice(i + 1);
        let ev; try { ev = JSON.parse(ln); } catch (_) { continue; }
        if (ev.type === 'text' && typeof ev.text === 'string') textAcc += ev.text;
        else if (ev.type === 'final' && typeof ev.text === 'string') finalText = ev.text;
      }
    });
    child.stderr.on('data', () => {});
    child.on('close', finish);
    child.on('error', finish);
  });
}

let chimeBusy = false;
async function maybeChime(ctx) {
  const G0 = CFG.groupChime || {};
  if (G0.enabled !== true) return;
  // 【老爹 2026-11-01「对此群开放权限，改成全部接收，按你自己想回复的回复」】
  // 三件事分开配，别混：
  //   groups     = 允许她评估「要不要接话」的群（老行为：还要过「关键词 / 是不是主人」那道门）
  //   openGroups = 全接收的群：任何人的任何一句话都进她的判断，不看关键词、不看是不是主人；
  //                气氛冷不替她做决定（只记一笔），最后回 SKIP 还是接一句由她自己定
  //   perGroup   = 单群覆盖（概率/冷却/每日上限/提示词），没写的字段用 groupChime 全局值
  const gidKey = String(ctx.groupId || '');
  const G = Object.assign({}, G0, (G0.perGroup && G0.perGroup[gidKey]) || {});
  const openAll = (G0.openGroups || []).map(String).includes(gidKey);
  // 【2026-10-22】同一时刻只允许一次搭话评估：两个 dsh 并发打同一个模型端点，
  // 实测更容易撞上 TRANSPORT（17:07 那次恰好和别的调用撞在一起）。
  if (chimeBusy) { info('群搭话：上一次评估还没结束，这次跳过'); return; }
  const groups = (G.groups || []).map(String);
  if (!ctx.groupId || !groups.includes(String(ctx.groupId))) return;
  if (running || queue.length > 0) return;
  const text = String(ctx.text || '').trim();
  if (text.length < 2) return;
  // 冲着别人说的话（引用别人 / @ 别人）就别插嘴 —— 人也不会在这时候抢话
  try {
    const segs = Array.isArray(ctx.evt && ctx.evt.message) ? ctx.evt.message : [];
    const directed = segs.some((s) => s && s.type === 'reply') ||
      segs.some((s) => s && s.type === 'at' && String((s.data || {}).qq || '') !== String(CFG.selfQQ || ''));
    if (directed) return;
  } catch (_) {}
  const st = (state.chime = state.chime || {});
  const day = new Date().toISOString().slice(0, 10);
  // 【2026-11-01】每日次数与最短间隔按群分开算：全局计数器会让一个群把额度吃满、别的群整天开不了口。
  const gs = (st.byGroup = st.byGroup || {})[gidKey] = st.byGroup[gidKey] || { count: 0, lastAt: 0 };
  if (st.day !== day) {
    st.day = day; st.count = 0;
    for (const k of Object.keys(st.byGroup || {})) st.byGroup[k].count = 0;
  }
  // 【2026-10-24 实测】这里原来是 Number(G.maxPerDay || 2) / Number(G.minGapMs || 2400000)：
  // 把配置显式写成 0（= 想让她多说话 / 不要安静期）会被 `||` 吞成默认值，行为与配置不符且无日志。
  // 改成 isFinite 判定，0 就是 0。
  const maxPerDay = Number.isFinite(Number(G.maxPerDay)) ? Number(G.maxPerDay) : 2;
  if (Number(gs.count || 0) >= maxPerDay) return;
  const now = Date.now();
  const minGap = Number.isFinite(Number(G.minGapMs)) ? Number(G.minGapMs) : 2400000;
  if (now - Number(gs.lastAt || 0) < minGap) return;
  const h = new Date().getHours();
  const qh = Array.isArray(G.quietHours) ? G.quietHours : [23, 8];
  const inQuiet = qh[0] <= qh[1] ? (h >= qh[0] && h < qh[1]) : (h >= qh[0] || h < qh[1]);
  if (inQuiet) return;
  const masterSaid = String(ctx.userId) === String(CFG.masterQQ || '');
  const kw = (Array.isArray(G.keywords) ? G.keywords : []).some((k) => k && text.includes(k));
  // 全接收的群不看关键词、也不看是谁说的：每条都进她的判断（她可以回 SKIP）。
  if (!openAll && !masterSaid && !kw) return;
  // 【2026-10-24 老爹要求「看氛围」】冷不冷先算一次：
  // 冷（很久没人说话 / 她刚说完没人接）= 这次连模型都不叫，直接不开口（省 token 也是「少说话」）。
  // 热才把 chance 按热度缩放 —— 「权重放高」只对热闹的群生效。
  const heat = ATM.groupHeat({
    now,
    cfg: CFG,
    msgs: groupMeta.get(String(ctx.groupId)) || [],
    selfLastAt: Number(st.lastAt || 0),
  });
  if (!(heat.factor > 0)) {
    if (!openAll) {
      // 冷判定本身很便宜（纯函数），但日志会刷屏：同一条「太冷」5 分钟内只记一次。
      if (now - Number(st.lastColdLogAt || 0) > 5 * 60000) {
        st.lastColdLogAt = now;
        saveState(state);
        info('群搭话：气氛太冷，不开口（' + heat.reason + '，样本 ' + heat.stats.sample + ' 条 / 30 分钟 '
          + heat.stats.msgs30 + ' 条 ' + heat.stats.users30 + ' 人）');
      }
      return;
    }
    // 全接收的群：气氛冷不替她做决定（是否开口由她自己判断），只留一笔日志。
    if (now - Number(st.lastColdLogAt || 0) > 5 * 60000) {
      st.lastColdLogAt = now;
      saveState(state);
      info('群搭话：本群全接收，气氛偏冷（' + heat.reason + '）也交给她自己判断');
    }
  }
  // 评估冷却（不是说话冷却）：掷骰前先挡一道，避免群里每来一句就调一次模型。
  const evalGap = Number.isFinite(Number(G.evalGapMs)) ? Number(G.evalGapMs) : 180000;
  if (now - Number(st.lastEvalAt || 0) < evalGap) return;
  const baseChance = Number.isFinite(Number(G.chance)) ? Number(G.chance) : 0.15;
  // 全接收的群：骰子只当成本闸，不按气氛缩放 —— 冷热该由她自己判断，不是代码替她决定。
  const chance = openAll
    ? Math.max(0, Math.min(1, baseChance))
    : Math.max(0, Math.min(1, baseChance * heat.factor));
  if (Math.random() > chance) {
    info('群搭话：掷骰未中（' + chKeyOf(ctx.groupId) + '，气氛 ' + heat.level + ' ×' + heat.factor
      + '，实际机会 ' + chance.toFixed(2) + '）');
    return;
  }
  // 【2026-10-24】只有**真的说出口**才推进「上次说话时间」与每日次数；
  // 模型回 SKIP 不算一次 —— 否则她一天的机会会被自己的克制吃光（旧写法在掷骰通过时就计数）。
  st.lastEvalAt = now;
  saveState(state);
  chimeBusy = true;
  try {
  // —— 从这里到底部都在 chimeBusy 保护内 ——
  const who = (ctx.evt && ctx.evt.sender && (ctx.evt.sender.card || ctx.evt.sender.nickname)) || String(ctx.userId);
  const recentMem = (groupRecent.get(String(ctx.groupId)) || []).slice(-5).join('\n');
  // 【2026-11-09】接话要带前因：优先用真实群历史（逐字、带缓存），失败才用内存里那几句。
  let recent = recentMem;
  try { const h = await groupHistoryLines(ctx.groupId); if (h) recent = h; } catch (_) {}
  // 【用户要求 2026-10-22】群里插话时也要知道正在说话的是谁，别把人叫错。
  const chimeAddr = await resolveAddr(ctx.userId, ctx.groupId);
  const heatWord = heat.level === 'hot' ? '正热闹' : heat.level === 'warm' ? '还算松' : '有点安静';
  // 【2026-10-24 养成自己】群里接话也要是她自己的事：
  // 带上她自己的口癖、她自己想做的事，并要求「说不出自己为什么想接这句，就别接」。
  const chimeGrow = (state.growth = GROW.ensure(state.growth, Date.now()));
  const gu = GROW.urgeForGroup({
    now, self: state.self, growth: chimeGrow, heatFactor: heat.factor, heatLevel: heatWord,
  });
  const chimeGrowth = GROW.growthBlock(chimeGrow, Date.now());
  const prompt = '【群聊搭话·可选的一次】（正在说话的人是「' + chimeAddr + '」：称呼他/她时用这个称呼，别把人叫成「老爹」）\n'
    + '【此刻群里的气氛】' + heatWord + '：最近 30 分钟 ' + heat.stats.msgs30 + ' 条、' + heat.stats.users30 + ' 人在说话。\n'
    + '群里的最近几句：\n' + (recent || who + '：' + text) + '\n'
    + (chimeGrowth ? chimeGrowth + '\n' : '')
    + '【你自己的动机】' + (gu.reasons.length ? gu.reasons.join('；') : '只是想说一句') + '\n'
    + (() => { try { const p = (state.presence = state.presence || {}); if (!p.doing) SPEECH.tickPresence(state, Date.now(), {}); return SPEECH.presenceLine(p, Date.now()) + '\n'; } catch (_) { return ''; } })()
    + '要求：先在心里回答一句「我为什么要接这句」——如果答案只是「该说话了」「想刷存在感」，就回 SKIP。\n\n'
    + String(G.prompt || '');
  let ans = '';
  // 【2026-12-22 群搭话滞后】配置了 fastChat 就先走快通道（同 group/group 模型、无工具无会话），
  // 失败/超时/空响应一律回落原来的 headless runOnce，行为可回滚且不静默丢话。
  const FC = G.fastChat || {};
  if (FC.enabled === true) {
    const tFast = Date.now();
    try {
      ans = await FAST.chat({
        baseUrl: FC.baseUrl || 'http://127.0.0.1:3425/v1',
        model: FC.model || 'group/group',
        prompt,
        maxTokens: Number(FC.maxTokens) || 256,
        temperature: Number.isFinite(Number(FC.temperature)) ? Number(FC.temperature) : undefined,
        timeoutMs: Number(FC.timeoutMs) || 30000,
        apiKey: FC.apiKey || '',
      });
      if (ans) info('群搭话：快通道 ' + (Date.now() - tFast) + 'ms');
    } catch (fe) {
      ans = '';
      warn('群搭话快通道失败（' + (Date.now() - tFast) + 'ms），回落 headless: ' + (fe && fe.message));
    }
  }
  if (!ans) {
    try { ans = await runOnce(prompt, Number(G.modelTimeoutMs) || 180000); }
    catch (e) { warn('群搭话模型失败: ' + (e && e.message)); return; }
  }
  const line = String(ans || '').trim().replace(/\s+/g, ' ');
  if (!line || /^SKIP\b/i.test(line) || line.length > Number(G.maxChars || 40)) {
    info('群搭话：这次不开口（' + (line ? line.slice(0, 14) : '空') + '）');
    return;
  }
  try {
    await callApi('send_msg', { message_type: 'group', group_id: Number(ctx.groupId), message: line });
    // 【2026-10-24 养成自己】她在群里说的话也在塑造她自己（口癖），动机留一条。
    try { GROW.absorbSelf(chimeGrow, line, Date.now()); GROW.recordWhy(chimeGrow, gu.reasons, Date.now()); } catch (_) {}
    // 【2026-10-24】说出口才算一次：lastAt 供 minGap 与 groupHeat 的「她刚说完没人接」判据用。
    st.lastAt = Date.now();
    st.count = Number(st.count || 0) + 1;
    gs.lastAt = st.lastAt;
    gs.count = Number(gs.count || 0) + 1;
    saveState(state);
    info('群搭话已发送 -> group:' + ctx.groupId + '（' + line.length + ' 字，气氛 ' + heat.level + ' ×' + heat.factor + '）');
  } catch (e) { warn('群搭话发送失败: ' + e.message); }
  } finally { chimeBusy = false; }
}
function chKeyOf(gid) { return 'group:' + String(gid || ''); }
const seen = new Set(); // 去重，防 NapCat 重推
let lastIncomingText = '';

async function handleEvent(evt) {
  if (evt.post_type === 'notice') { handleNotice(evt); return; }
  if (evt.post_type !== 'message') return;

  // 【2026-10-03 修复·重要】判断「是不是机器人自己发的」必须比**发送者 user_id**，
  // 绝不能比 self_id —— self_id 按 OneBot 规范**永远是机器人自己的账号**，
  // 拿它跟配置里的 selfQQ 比会恒等于真，于是每一条消息都在任何日志之前被 return 掉，
  // 现象就是"机器人完全不理人、而且日志里一个字都没有"。
  // 这个坑是自己造的：selfQQ 原本误填成用户号（比较恒不成立＝无害空转），
  // 我"修正"成机器人号之后，反而把空转变成了全量拦截（2026-10-03 00:42 起，直到 12:58 才发现）。
  const senderId = String(evt.user_id || '');
  if (senderId && CFG.selfQQ && senderId === String(CFG.selfQQ)) return; // 发送者是自己

  const userId = senderId;
  const groupId = evt.group_id ? String(evt.group_id) : null;
  const msgId = String(evt.message_id || '');
  if (msgId && seen.has(msgId)) return;
  if (msgId) { seen.add(msgId); if (seen.size > 500) seen.clear(); }

  // 【活动留档 2026-10-08】活动群的消息在**任何过滤之前**先落盘。
  // 必须放在 extractText 的空文本 return 之前：只发图片、没有文字的活动公告
  // 恰恰是最需要留档的一类，放后面会被静默丢掉。
  if (groupId !== null && (CFG.activityGroups || []).map(String).includes(groupId)) {
    try { recordActivity(evt, groupId, userId); }
    catch (e) { warn('活动留档失败: ' + e.message); }
  }

  const text = extractText(evt.message);
  // 【2026-10-20】有图就先落盘，再把路径拼进任务正文（只发图没文字也算任务）。
  let imageNote = '';
  try {
    if (Array.isArray(evt.message) && evt.message.some((s) => s && s.type === 'image')) {
      const imgs = await resolveImages(evt.message);
      if (imgs.length) imageNote = imgs.map((q) => '[图片] ' + q).join('\n');
    }
  } catch (e) { warn('图片处理失败: ' + (e && e.message)); }
  // 【2026-10-22 老爹要求】语音也当正文：转成文字拼进任务，转不动就明说「没听清」
  // （以前 record 段直接丢，只有语音的消息会被当空消息静默忽略）。
  let voiceNote = '';
  try {
    if (Array.isArray(evt.message) && evt.message.some((s) => s && s.type === 'record')) {
      const vs = await resolveVoices(evt.message);
      if (vs.length) voiceNote = vs.map((v) => '[语音] ' + (v.text || '（没听清）')).join('\n');
    }
  } catch (e) { warn('语音处理失败: ' + (e && e.message)); }
  // 【2026-10-31 老爹要求「QQ 里发视频要能看懂」】视频段：取到本地 → 抽帧 → 视觉模型描述
  // → 把描述拼进任务正文。拿不到/看不清都不静默，正文里写明「没看清（原因）」。
  // 纪律：任何一步失败都必须保留「这是视频」这一事实，不允许降级成纯文本。
  let videoNote = '';
  try {
    if (Array.isArray(evt.message) && evt.message.some((s) => s && s.type === 'video')) {
      const vids = await resolveVideos(evt.message);
      if (vids.length) videoNote = require('./plugins/videoinbox').videoNoteOf(vids);
    }
  } catch (e) { warn('视频处理失败: ' + (e && e.message)); }
  // 【2026-12-09 老爹要求「QQ文件你也要收」】file 段：取本地 → 复制进 inbox → 路径拼进正文。
  // 以前没有这一段，只发文件（不带文字）的消息会被下面那句「空文本」判断静默忽略，
  // 日志里只有一行 WARN，长得跟「机器人没收到」一模一样。
  let fileNote = '';
  try {
    if (Array.isArray(evt.message) && evt.message.some((s) => s && s.type === 'file')) {
      const FileInbox = require('./file-inbox.cjs');
      const fsx = FileInbox.resolveFiles(evt.message, { callApi, warn, info, inboxDir: INBOX_DIR });
      const files = await fsx;
      if (files.length) fileNote = FileInbox.fileNoteOf(files);
    }
  } catch (e) { warn('文件处理失败: ' + (e && e.message)); }
  lastIncomingText = text || '';
  // 【用户要求 2026-10-12】@机器人 也作为触发方式（已开放的群里，@本机器人即可下命令）
  // 【2026-10-24 加固】NapCat 现在配的是 messagePostFormat=array，但换机器/改配置后可能变成
  // CQ 码字符串；两种形状都认，否则「@ 了没反应」和「没收到」在日志里分不出来。
  const selfId = String(CFG.selfQQ || '');
  const msgStr = typeof evt.message === 'string' ? evt.message : String(evt.raw_message || '');
  const atSelfSeg = Array.isArray(evt.message) && evt.message.some((s) => s && s.type === 'at' && String((s.data || {}).qq || '') === selfId);
  const atSelfCq = selfId ? new RegExp('\\[CQ:at,qq=' + selfId + '\\]').test(msgStr) : false;
  const atSelf = atSelfSeg || atSelfCq;
  // 空文本必须留痕：以前这里是静默 return，导致"消息格式不是我预期的"与"机器人没收到"
  // 在日志里长得一模一样（同一个教训：静默丢弃＝假装正常）。
  if (!text && !imageNote && !voiceNote && !videoNote && !fileNote) {
    // 【2026-10-24】只 @ 不说话也要有反应：静默 warn 等于"叫了它但装死"。
    if (atSelf) {
      const to = groupId !== null ? { type: 'group', id: groupId } : { type: 'private', id: userId };
      info(`被 @ 但没正文（QQ ${userId}，渠道 ${to.type}:${to.id}），回一句提示`);
      callApi('send_msg', to.type === 'group'
        ? { message_type: 'group', group_id: Number(to.id), message: '在的～@我有什么事呀？' }
        : { message_type: 'private', user_id: Number(to.id), message: '在的～说吧。' })
        .catch((e) => warn('@ 提示发送失败: ' + e.message));
      return;
    }
    warn(`收到空文本消息，已忽略（QQ ${userId}，message 类型=${Array.isArray(evt.message) ? 'array' : typeof evt.message}）`);
    return;
  }

  // 白名单
  if (groupId === null) {
    if (CFG.allowedPrivateUsers.length && !CFG.allowedPrivateUsers.includes(userId)) {
      warn(`已忽略未授权私聊（QQ ${userId}）`); return;
    }
  } else {
    if (!CFG.allowedGroups.includes(groupId)) {
      warn(`已忽略未授权群消息（群 ${groupId}）`); return;
    }
  }

  // 【用户硬要求 2026-10-08】只有主人 QQ 能触发命令。
  // 放在留档与白名单之后、触发词解析之前：别人的消息仍然会被 activityGroups 记档，
  // 但永远不会变成任务（群里闲聊/别人喊触发词都不会让机器人动起来）。
  if (CFG.masterOnlyCommands === true) {
    // 【用户要求 2026-10-09】openTriggerGroups 里的群向全体成员开放：群成员带触发词即可下命令。
    const openTriggerGroups = (CFG.openTriggerGroups || []).map(String);
    const groupOpened = groupId !== null && openTriggerGroups.includes(String(groupId));
    if (!groupOpened) {
      const master = String(CFG.masterQQ || '');
      if (!master) { warn('masterOnlyCommands=true 但没配 masterQQ，为安全起见忽略所有命令'); return; }
      // 【2026-10-20 主人要求】allowedPrivateUsers 里的人（例如饶同学）也允许对话。
      const allowUsers = (CFG.allowedPrivateUsers || []).map(String);
      const userAllowed = String(userId) === master || allowUsers.includes(String(userId));
      if (!userAllowed) {
        info(`非主人 QQ（${userId}）的消息不触发命令，已忽略`); return;
      }
    } else {
      info(`群 ${groupId} 在 openTriggerGroups 白名单：全体成员可用「${CFG.triggerWord || '大肥鱼'}」下命令（QQ ${userId}）`);
    }
  }

  const trigger = CFG.triggerWord || '大肥鱼';
  // 【2026-10-20】支持别名触发词（例如「小鱼」），主人要求别人带词才能用。
  const triggerWords = [trigger].concat(Array.isArray(CFG.triggerAliases) ? CFG.triggerAliases : []);
  const raw = (text + (imageNote ? '\n' + imageNote : '') + (voiceNote ? '\n' + voiceNote : '') + (videoNote ? '\n' + videoNote : '')).trim();
  let isCmd = false;
  let rest = raw;
  {
    for (const tw of triggerWords) {
      if (!tw) continue;
      const lt = String(tw).toLowerCase();
      const li = raw.toLowerCase();
      if (lt && li.startsWith(lt)) { isCmd = true; rest = raw.slice(String(tw).length); break; }
      const idx = lt ? li.indexOf(lt) : -1;
      if (idx >= 0) { isCmd = true; rest = raw.slice(0, idx) + ' ' + raw.slice(idx + String(tw).length); break; }
    }
    rest = rest.replace(/^[\s，,。.!！?？:：、~～\-]+/, '').trim();
  }
  // 【用户要求 2026-10-12】@机器人 也算触发（任务正文 = 去掉 @ 后的文字，extractText 本就不含 at 段）
  if (!isCmd && atSelf) { isCmd = true; }
  // 私聊默认【不要求触发词】：直接说话就是任务（用户要求"在 QQ 里颁发任务"）。
  // 群里仍必须带触发词（否则群里任何闲聊都会被当任务）。
  if (groupId !== null) {
    try { noteGroupMsg(groupId, (evt.sender && (evt.sender.card || evt.sender.nickname)) || userId, text); } catch (_) {}
    // 【2026-10-24】同一条消息也进「气氛样本」（时间戳 + 谁说的），供 groupHeat 判冷热。
    try { noteGroupMeta(groupId, userId); } catch (_) {}
    // 【2026-11-09】顺手把真实群历史读一段（有缓存、失败只告警），供后面的搭话/任务带上上下文。
    try { groupHistoryLines(groupId).catch(() => {}); } catch (_) {}
  }
  if (atSelf && groupId !== null) info(`群 ${groupId} 被 @ 唤起（QQ ${userId}）`);
  if (groupId !== null && !isCmd && !CFG.groupWatch) {
    info(`群 ${groupId} 消息不含触发词、也没 @我，忽略`);
    // 【2026-10-22 活人感】不是命令，也不代表要装作不在场。是否真开口由 maybeChime 的四道门决定。
    maybeChime({ groupId, userId, text: raw, evt }).catch((e) => warn('群搭话失败: ' + (e && e.message)));
    return;
  }
  const isMasterUser = String(userId) === String(CFG.masterQQ);
  const privateNeedsTrigger = (CFG.privateRequireTrigger === true) || (CFG.privateTriggerForOthers === true && !isMasterUser);
  if (groupId === null && privateNeedsTrigger && !isCmd) {
    // 【2026-10-19 实测】这里原来是静默 return —— 主人发了句「能」/「没回复」，
    // 机器人一个字都不回，用户看到的就是「坏了」。改成：给一句提示（5 分钟最多一次）。
    info('私聊消息不含触发词（privateRequireTrigger=true）');
    // 【用户要求 2026-10-22】提示话术里写着「老爹」，按发消息的人换成实际称呼再发。
    const hint = personalize((CFG.chatStyle && CFG.chatStyle.triggerHint) || '', await resolveAddr(userId, groupId));
    if (hint) {
      const now = Date.now();
      const lastHint = Number(state.lastTriggerHintAt || 0);
      if (now - lastHint > 5 * 60 * 1000) {
        state.lastTriggerHintAt = now; saveState(state);
        callApi('send_msg', { message_type: 'private', user_id: Number(userId), message: hint })
          .then((r) => info('已发送触发词提示 -> ' + userId + (r && r.message_id ? '，id=' + r.message_id : '')))
          .catch((e) => warn('触发词提示发送失败: ' + e.message));
      } else {
        info('触发词提示 5 分钟内已发过，这次不重复');
      }
    }
    return;
  }
  // 任务正文：带触发词就去掉前缀；不带就整句当任务。
  let task = (isCmd ? rest.trim() : raw) || '（无内容）';

  // 【用户要求 2026-10-08（澄清版）】结果回到「命令是从哪条渠道来的」那里：
  // 在文艺部群里下的命令 → 结果发在文艺部群（部员要能看到）；
  // 私聊下的命令 → 结果只走私聊。
  // 隔离不靠「把群里的结果偷偷发去私聊」，而靠**不同渠道用不同的 DSH 会话**。
  // 想强制全部走私聊，把 bridge.config.json 的 replyMode 设成 "private"。
  const ownerTarget = { type: 'private', id: Number(CFG.masterQQ || userId) };
  const originTarget = groupId ? { type: 'group', id: groupId } : { type: 'private', id: userId };
  const chKey = groupId ? 'group:' + groupId : 'private:' + userId;
  const replyTarget = (CFG.replyMode === 'private') ? ownerTarget : originTarget;
  // 【2026-10-19】记下这条渠道最后一次「人来消息」的时间：主动搭话靠它判「安静够久了没」。
  state.lastUserAt = state.lastUserAt || {};
  const prevUserAt = Number(state.lastUserAt[chKey] || 0);
  // 【2026-12-21】空闲换代·开口前兜底：距上次用户消息已超过 idleMinutes（默认 30）→ 先解绑旧会话，本条直接开新会话。
  // （常规情况由每分钟的 sweepIdleRecycles 后台换代；这里兜住「刚过阈值就回来、巡检还没来得及跑」的边界。）
  if (RECYCLE_ON && idleRecycleDueAt(prevUserAt, Date.now()) && channelSession(chKey) && !isChannelBusy(chKey)) {
    try {
      const r = recycleChannel(chKey, channelSession(chKey), { reason: 'idle', idleMinutes: RECYCLE_IDLE_MIN, idleMs: Date.now() - prevUserAt, lastUserAt: prevUserAt, preMessage: true });
      info('空闲换代（开口前）：' + chKey + ' 已 ' + Math.round((Date.now() - prevUserAt) / 60000) + ' 分钟没收到用户消息 → ' + JSON.stringify(r));
    } catch (e) { warn('空闲换代失败（' + chKey + '）: ' + (e && e.message)); }
  }
  state.lastUserAt[chKey] = Date.now();

  // 【2026-10-24 看氛围·私聊】他回话了 = 她上次主动没被无视：
  // 连续被无视计数归零、pending 结算掉，并把「他主动说话的时间」记进 24 小时热度。
  // 纪律：只在他（master）私聊渠道记，别人的私聊不参与她的主动搭话判断。
  if (chKey === 'private:' + String(CFG.masterQQ || '')) {
    const pr = (state.proactive = state.proactive || {});
    if (Number(pr.pendingAt || 0) > 0) {
      pr.pendingAt = 0;
      pr.replied = Number(pr.replied || 0) + 1;
      info('主动搭话：他回了（累计回了 ' + pr.replied + ' 次，连续被无视清零）');
    }
    pr.ignoredStreak = 0;
    pr.activeAt = (Array.isArray(pr.activeAt) ? pr.activeAt : []).concat(Date.now()).slice(-40);
    saveState(state);
  }

  // 【2026-10-24 老爹要求「搞一些小模型，工作的时候多调用，例如QQ聊天」】
  // 只接「纯寒暄」：白名单 + 12 字以内 + 无图无语音 + 无数字/任务词。
  // 命中就用小模型说一句（本地 ollama 优先，失败走百炼 qwen-flash），省掉一轮大模型注入。
  // 任何一步不确定都回落原流程 —— 小模型绝不接管需要查资料/记忆的话。
  const SMC = CFG.smallModel || {};
  if (SMC.enabled === true && groupId === null && !imageNote && !voiceNote && !videoNote && !isCmd && SMALL.isSmallTalk(raw)) {
    try {
      const smAddr = await resolveAddr(userId, groupId);
      const sr = await SMALL.reply(raw, { cfg: SMC, addr: smAddr });
      // 【2026-10-24 检查修复】本地小模型没人设时默认客服腔；命中 AI 味就**不直发**，
      // 往下走大模型（她有身份块/心情/目标/活人感门）。不是丢她的话，是换个脑子说。
      const smSmell = (sr && sr.text) ? SPEECH.aiSmell(sr.text) : null;
      if (smSmell && smSmell.aiLike) {
        info('小模型直答太像 AI（' + smSmell.flags.join(',') + '），改走大模型');
      } else if (sr && sr.text) {
        await callApi('send_msg', { message_type: 'private', user_id: Number(userId), message: sr.text });
        state.lastReply = state.lastReply || {};
        state.lastReply[chKey] = sr.text;
        saveState(state);
        info('小模型直答(' + sr.provider + '/' + sr.model + ' ' + sr.ms + 'ms): ' + sr.text.slice(0, 40));
        return;
      }
    } catch (e) {
      warn('小模型直答失败，回落大模型: ' + (e && e.message));
    }
  }

  // 【2026-10-22 老爹要求「活人感更丰富，像女儿，有点小脾气」】
  // 心情：被夸→开心/得意，被凶→委屈/炸毛，被哄→消气；久没理→黏人抱怨。
  // 纪律：只影响语气；任何分支都不许改动数据（人格卡的「三条硬边界」写着）。
  const PM = CFG.personaMood || {};
  if (PM.enabled !== false) {
    try {
      const now = Date.now();
      const sig = MOOD.detect(raw);
      state.moods = state.moods || {};
      const bottom = MOOD.nextMood(state.moods[chKey], sig, now);
      // 好久没理我：3~24 小时的空档，六成概率先黏一句（再久就当隔天了，不闹）。
      const gap = prevUserAt ? (now - prevUserAt) : 0;
      if (bottom.mood === 'calm' && gap >= 3 * 3600000 && gap <= 24 * 3600000 && Math.random() < 0.6) {
        bottom.mood = 'clingy'; bottom.intensity = 1; bottom.since = now; bottom.cause = '隔了 ' + Math.round(gap / 3600000) + ' 小时没理人家';
      }
      state.moods[chKey] = bottom;
      if (sig.scold > 0 || sig.tease > 0) {
        state.grievances = state.grievances || {};
        state.grievances[chKey] = MOOD.addGrievance(state.grievances[chKey], raw, now, Number(PM.maxGrievances) || 3);
      }
      saveState(state);
      info('心情 ' + chKey + ': ' + bottom.mood + '/' + bottom.intensity + (bottom.cause ? '（' + bottom.cause + '）' : ''));
    } catch (e) { warn('心情更新失败: ' + (e && e.message)); }

  // 【2026-10-22】把这条消息喂给「自己」：关系亲近度、注意力、被纠正的自我认知、疲惫。
  try {
    state.self = SELF.observe(state.self, {
      chKey: chKey,
      name: (evt.sender && (evt.sender.card || evt.sender.nickname)) || userId,
      text: raw,
      now: Date.now(),
    });
    // 【2026-10-30 身体·饿】他提到了吃饭/点外卖/奶茶 → 记下「上一顿」的真实时间，
    // 让「饿」有依据而不是凭空涨（foodFromText 只留 24 字备注，不外带整条消息）。
    try {
      const f = BODY.foodFromText(raw, Date.now());
      if (f) {
        state.body = BODY.ensure(state.body, Date.now());
        state.body.lastAteAt = f.at;
        state.body.ateSource = 'real';
        state.body.lastAteNote = f.text;
        info('记下上一顿（' + f.text + '），身体状态里的「饿」从此项起算');
      }
    } catch (e) { warn('吃饭识别失败: ' + (e && e.message)); }
    // 【2026-10-30 关系七维】同一条消息推进这条渠道的 互惠/熟悉/信任/边界/在意/分量/依恋。
    // 判据只来自可观察行为（他自己/老爹、有没有被纠正、有没有越界使唤、久别重逢…），
    // 且只写进 state.self.relations[chKey]，只影响语气与距离。
    try {
      state.self = SELF.ensure(state.self, Date.now());
      const rel = state.self.relations[chKey] || {};
      const ru = REL.update(rel, {
        text: raw,
        name: (evt.sender && (evt.sender.card || evt.sender.nickname)) || userId,
        fromMaster: String(userId) === String(CFG.masterQQ || ''),
        isGroup: groupId !== null,
        now: Date.now(),
      }, Date.now());
      state.self.relations[chKey] = ru.rel;
      if (ru.notable && ru.hint) info('关系七维：' + ru.notable + ' 变了 —— ' + ru.hint);
    } catch (e) { warn('关系七维更新失败: ' + (e && e.message)); }
    saveState(state);
  } catch (e) { warn('自我状态更新失败: ' + (e && e.message)); }
  }

  saveState(state);

  // 【2026-10-24 老爹要求「QQ 日常聊天用本地模型，重度思考或干活就调 API」】
  // 判据在 localchat.cjs：任务词 / 事实查询 / 长求助 / 带图 一律不接（走 API）；
  // 【2026-10-24 老爹改口径「所有闲聊都是本地」】群聊与带触发词的短句现在也接本地，
  // 只有内容像活儿才交给 API —— 所以群里闲聊不再自动落到 API。
  // 本地失败、超时、答成客服腔都会抛错，这里回落原流程 —— 绝不静默冒充成功。
  const LC = CFG.localChat || {};
  if (LC.enabled === true) {
    const judge = LOCAL.isCasual(raw, {
      cfg: LC,
      isCmd: isCmd,
      group: groupId !== null,
      hasMedia: !!(imageNote || voiceNote || videoNote),
    });
    if (judge.ok) {
      try {
        const lcAddr = await resolveAddr(userId, groupId);
        state.chatHistory = state.chatHistory || {};
        const hist = state.chatHistory[chKey] || [];
        const m = (state.moods && state.moods[chKey]) || null;
        const dayNo = (state.self && state.self.born) ? Math.floor((Date.now() - state.self.born) / 86400000) + 1 : 0;
        let lcSelf = '';
        try { lcSelf = SELF.selfBlock(state.self, chKey, Date.now()); } catch (_) {}
        const lr = await LOCAL.chat({
          text: raw,
          addr: lcAddr,
          history: hist,
          cfg: LC,
          now: new Date().toLocaleString('zh-CN', { hour12: false }),
          mood: m ? (m.mood + '/' + m.intensity) : '',
          dayNo: dayNo,
          group: groupId !== null,
          persona: MB.persona(Number(LC.personaChars) || 900),
          memory: MB.build({ maxChars: Number(LC.memoryChars) || 900 }),
          selfBlock: lcSelf,
        });
        // 【2026-10-24 检查修复·真实事故】老爹说「我的女儿，爸爸真的累了」，本地 7B 回了
        // 「我理解你的疲惫…要不要放松一下？比如你最近看了什么电影？😉」——这条路径绕过了人设/心情/活人感门。
        // 现在：本地输出先过 AI 味门，命中就**不在这里发**，继续往下走大模型（她完整的人设在那边）。
        // 同时 localchat 的 isCasual 已把情绪/亲情话判成 emotion 直接交给大模型，这是第二道保险。
        const lrSmell = (lr && lr.text) ? SPEECH.aiSmell(lr.text) : null;
        if (lrSmell && lrSmell.aiLike) {
          info('本地闲聊太像 AI（' + lrSmell.flags.join(',') + '），改走大模型重说');
        } else if (lr && lr.text) {
          // 回复必须回「发起的那条渠道」（群里说就在群里答，私聊说就私聊答），
          // 口径与任务路径的 replyTarget 一致；绝不能把群里的闲聊答到私聊去。
          const lcTo = replyTarget || (groupId !== null ? { type: 'group', id: groupId } : { type: 'private', id: userId });
          await callApi('send_msg', lcTo.type === 'group'
            ? { message_type: 'group', group_id: Number(lcTo.id), message: lr.text }
            : { message_type: 'private', user_id: Number(lcTo.id), message: lr.text });
          hist.push({ role: 'user', content: raw, at: Date.now() });
          hist.push({ role: 'assistant', content: lr.text, at: Date.now() });
          state.chatHistory[chKey] = hist.slice(-40);
          state.lastReply = state.lastReply || {};
          state.lastReply[chKey] = lr.text;
          saveState(state);
          const webTag = lr.search ? ('，联网 ' + lr.search.source + '/' + lr.search.items + '条 ' + (lr.search.ms || 0) + 'ms') : '';
          info('本地闲聊[' + chKey + '](' + lr.model + ' ' + lr.ms + 'ms' + webTag + '): ' + lr.text.slice(0, 40));
          return;
        }
      } catch (e) {
        warn('本地闲聊失败，回落大模型: ' + (e && e.message));
      }
    } else {
      info('本地闲聊不接（' + judge.reason + '）-> 走 API');
    }
  }

  // 【2026-10-25 老爹要求「QQ 还是接 API，小模型只干杂活」】
  // 本地闲聊关了，但「联网搜索」是代码干的活（0 token、0.3~1.5s），不该跟着一起消失。
  // 出 API 之前先判一次 searchIntent：只有天气/新闻/百科这类「外面的世界」才搜，
  // 余额/名单/台账/本机路径一律不搜；搜到就把资料块拼进提示词，搜不到照原样走，绝不编。
  try {
    const sCfg = (CFG.localChat && CFG.localChat.search) || {};
    if (sCfg.enabled !== false && LOCAL.searchIntent(raw, { search: sCfg })) {
      const SEARCH = require(path.join(__dirname, '..', 'tools', 'websearch', 'search.cjs'));
      const web = await SEARCH.search(raw, {
        maxItems: Number(sCfg.maxItems) || 4,
        timeoutMs: Number(sCfg.timeoutMs) || 9000,
      });
      if (web && web.ok && Array.isArray(web.items) && web.items.length) {
        const blk = SEARCH.formatForPrompt(web, Number(sCfg.maxChars) || 900);
        if (blk) {
          task = task + '\n\n' + blk;
          info('联网搜索（资料随提示词交给 API 大模型）: ' + web.source + '/' + web.items.length + '条 ' + (web.ms || 0) + 'ms');
        }
      } else {
        info('联网搜索无结果，按原样交给大模型: ' + ((web && web.error) || '空'));
      }
    }
  } catch (e) { warn('联网搜索失败，按原样走: ' + (e && e.message)); }

  info(`任务入队: from=${chKey} task="${task.slice(0, 60)}"（结果 -> ${replyTarget.type}:${replyTarget.id}；渠道会话 ${channelSession(chKey) || '首次将新建'}）`);

  // 只有在「群里下命令、结果却发去私聊」时，群里才补一句固定文案的知会
  // （否则部员完全不知道发生了什么）。结果本来就在群里时，这句是多余的噪音。
  if (groupId !== null && replyTarget.type !== 'group' && CFG.groupAck) {
    callApi('send_msg', { message_type: 'group', group_id: Number(groupId), message: String(CFG.groupAck) })
      .catch((e) => warn('群内知会发送失败: ' + e.message));
  }

  state.tasks = (state.tasks || 0) + 1; saveState(state);

  const t0 = Date.now();
  // 【串台闸】结果只能回到「发起的那条渠道」：既不许把群里的结果偷偷发去私聊
  // （部员看不到、等于没回），也不许把私聊的结果发到群里（泄露主人自己的事）。
  // 放在发送函数里，是为了让「跨渠道漏话」在结构上不可能发生，
  // 而不是靠以后每个新加的代码路径自己记得。
  const send = async (text) => {
    let to = replyTarget;
    if (!to || to.type !== originTarget.type || String(to.id) !== String(originTarget.id)) {
      warn(`串台闸：目标 ${to && to.type}:${to && to.id} 与发起渠道 ${originTarget.type}:${originTarget.id} 不一致，已改回发起渠道`);
      to = originTarget;
    }
    try {
      const r = await callApi('send_msg', to.type === 'group'
        ? { message_type: 'group', group_id: Number(to.id), message: text }
        : { message_type: 'private', user_id: Number(to.id), message: text });
      // 【2026-10-19】发送结果必须留痕：OneBot 回 ok 也未必送达，
      // 至少把 message_id 记下来，事后能与 NapCat 的历史逐条对齐。
      const mid = r && (r.message_id || r.messageId || (r.data && r.data.message_id));
      info('已发送 -> ' + to.type + ':' + to.id + '（' + String(text).length + ' 字' + (mid ? '，id=' + mid : '') + '）');
    } catch (e) {
      // 【2026-10-19 实测】NapCat 发语音时经常回 retcode 1200
      // "Timeout: NTEvent ... sendMsg ... onMsgInfoListUpdate"，但消息其实已经进 QQ 了
      // （三条试听语音全部报超时，历史里 1039/1040/1041 都在）。所以这里要区分：
      // 是「没发出去」还是「发出去了但回调慢」——后者不能当失败报给用户。
      const m = String(e && e.message || '');
      if (/Timeout:\s*NTEvent/i.test(m)) info('已提交 -> ' + to.type + ':' + to.id + '（回调超时，消息通常已送达）');
      else warn('发送失败: ' + to.type + ':' + to.id + ' ' + m);
    }
  };

  // 【用户要求 2026-10-09】按渠道 token 限额：累计用量到上限后直接拒绝新任务。
  {
    ensureDailyWindow(chKey);
    const budget = channelBudget(chKey);
    // 【用户要求 2026-10-12】额度是对部员的；主人本人的使用照旧，不受本群额度拦截。
    const budgetSkipMaster = String(userId) === String(CFG.masterQQ || '');
    if (budget && !budgetSkipMaster) {
      const used = Number((state.usage || {})[chKey] || 0);
      if (used >= budget) {
        info(`渠道 ${chKey} token 额度已用完（${used}/${budget}），拒绝本次任务`);
        await send(`本群的 token 额度已经用完啦（已用 ${used} / 上限 ${budget}），我先停下，等管理员给本群加额度再继续～`);
        return;
      }
    }
  }

  // 【用户要求 2026-10-19】不要每次都先甩一句「收到…会话 xxx」。
  // 人的反应是：很快答完就根本不用说「收到了」；真等久了才开口。
  // 所以改成「延迟开口」——超过 ackDelayMs 还没结果才说一句话，且绝不提会话/进程。
  const CS = CFG.chatStyle || {};
  const ackPhrases = (Array.isArray(CS.ackPhrases) && CS.ackPhrases.length)
    ? CS.ackPhrases
    : ['嗯…让我看看～', '好哦，稍等我一下 (๑•̀ㅂ•́)و✧'];
  const ackDelayMs = Number.isFinite(Number(CS.ackDelayMs)) ? Number(CS.ackDelayMs) : 9000;
  let ackTimer = null;
  if (CS.enabled !== false && ackDelayMs >= 0) {
    // 【2026-10-22 活人感】固定毫秒开口最像机器。人开口是「有时快有时慢」，
    // 所以在 ackDelayMs 上下浮动 35%，再叠 0~900ms 抖动。
    const jittered = Math.max(600, Math.round(ackDelayMs * (0.65 + Math.random() * 0.7) + Math.random() * 900));
    ackTimer = setTimeout(() => {
      send(SPEECH.pickRandom(ackPhrases) || '嗯…').catch(() => {});
    }, jittered);
    if (ackTimer.unref) ackTimer.unref();
  }

  // 【长任务别装死】一条命令动辄跑几分钟（实测有过 295 秒），期间完全安静，
  // 用户看到的就是「机器人又不回我了」。但报进度也要像人：延迟 + 随机措辞。
  const progressPhrases = (Array.isArray(CS.progressPhrases) && CS.progressPhrases.length)
    ? CS.progressPhrases
    : ['还在弄～再等我一下下 (´･ω･`)', '这个有点慢…我还在跑 (´･ω･`)'];
  const progressPolicy = EXPR.progressPolicy(CS);
  const progressDelayMs = progressPolicy.delayMs;
  const progressIntervalMs = progressPolicy.intervalMs;
  let progressSent = false;
  const nudge = setInterval(() => {
    // 等桌面端释放会话时，进度由「占用提示」负责，避免两种提示互相刷屏。
    if (leaseWaitStartedAt) return;
    if (!progressPolicy.enabled) return;
    if (progressSent) return;
    if (Date.now() - t0 < progressDelayMs) return;
    const s = Math.round((Date.now() - t0) / 1000);
    const raw = String(SPEECH.pickRandom(progressPhrases) || '还在跑～');
    const line = raw.indexOf('{seconds}') >= 0 ? raw.split('{seconds}').join(String(s)) : (raw + '（已 ' + s + ' 秒）');
    send(line).catch(() => {});
    progressSent = true;
  }, progressIntervalMs);

  // 【用户要求 2026-10-22】这条消息该叫什么：老爹本人叫「老爹」，其他人按 QQ 资料性别叫
  // 「哥哥」/「姐姐」，查不到就叫「同学」。查询失败或超时都退回默认值，绝不阻塞任务。
  const addr = await resolveAddr(userId, groupId);
  let answer;
  try {
    answer = await runDsh(task, send, chKey, userId, addr);
  } catch (e) {
    // 【2026-10-22】内部错误只进日志；给老爹的永远是一句像人的话（旧版会把英文报错原样发出）。
    error('DSH 执行失败（只进日志）: ' + e.message);
    const fp = (CFG.chatStyle && Array.isArray(CFG.chatStyle.failPhrases) && CFG.chatStyle.failPhrases.length) ? CFG.chatStyle.failPhrases : ['唔…我卡住了，没办成。'];
    answer = personalize(SPEECH.pickRandom(fp), addr);
  } finally {
    clearInterval(nudge);
    // 结果已经出来了：把还没说出口的「嗯…让我看看」取消掉，别在答案之后再补一句。
    if (ackTimer) clearTimeout(ackTimer);
  }
  // runDsh 在"锁死会话但会话不存在"等情况下返回的是 {skipped, reason} 而不是字符串；
  // 不特判就会把 "[object Object]" 当成回复发出去。
  if (answer && typeof answer === 'object') {
    // 会话文件不见了这类事，用户只需要知道「线断了」+ 一句怎么办，不需要看路径与内部原因。
    warn('本次未执行（只进日志）: ' + (answer.reason || JSON.stringify(answer)));
    answer = personalize('唔…这条对话线好像断掉了，要老爹让我重新开一条吗？', addr);
  }
  if (typeof answer !== 'string') answer = String(answer == null ? '唔…我没说出话来。' : answer);

  // 【2026-12-13 修「私聊回复 skip」】群搭话/主动搭话都用 SKIP 哨兵表示「这次不说」并有 /^SKIP\b/i 拦截
  // （见 groupChime），唯独私聊回复链没有等价判断，模型在普通问答里吐 SKIP 时会被当正文原样发出
  // （日志「输出 4 字/已发送 4 字」正是 "skip"）。这里补上同样的哨兵拦截：命中就不发、直接结束本条。
  if (/^\s*SKIP\b/i.test(String(answer).trim())) {
    info('私聊回复：模型返回 SKIP，本次不回');
    return;
  }

  // 【2026-10-24 活人感】像 AI 的话不直接发出去：先过「AI 味」门。
  // 处置分两级：①只删套话（安全，不动内容）；②纯闲聊才让她重说一次 ——
  // **含数字/名单/路径的回复一律不重写**（名字被改一个字，比像 AI 严重得多）。
  try {
    const g1 = ((CFG.aliveness || {}).enabled === false) ? { ok: true, text: answer, flags: [], restyle: false } : SPEECH.gate(answer);
    if (!g1.ok && g1.restyle) {
      info('活人感：这条太像 AI（' + g1.flags.join(',') + '），让她重说一次');
      const reHint = SPEECH.restyleHint(g1.text)
        + '\n【刚才对方说的是（别复述它，只是让你知道在聊什么）】' + String(task || '').slice(0, 120);
      const re = await runOnce(reHint, 60000);
      const g2 = re ? SPEECH.gate(re) : null;
      if (g2 && g2.text && String(g2.text).trim()) {
        answer = String(g2.text).trim();
        info('活人感：重说完成（' + (g2.ok ? '通过' : '仍有 ' + g2.flags.join(',') + '，用裁切版') + '）');
      } else {
        answer = g1.text;
        info('活人感：重说没拿到话，用裁切版');
      }
    } else if (g1.text !== answer) {
      answer = g1.text;
      info('活人感：删掉套话（' + g1.flags.join(',') + '）');
    }
  } catch (e) { warn('活人感处理失败（按原文发出）: ' + (e && e.message)); }

  const secs = ((Date.now() - t0) / 1000).toFixed(0);
  info(`任务完成，用时 ${secs}s，输出 ${answer.length} 字`);

  // 【用户要求 2026-10-19】像人一样回：能一句话就一句话，内容多就拆成几条短消息，
  // 名单/表格这类结构化内容整段发（拆了就没法抄）。切分逻辑在 humanize.cjs，有单测钉着。
  const splitCfg = (CS && CS.bubbleSplit) ? CS.bubbleSplit : CS;
  const bubbles = SPEECH.bubbles(answer);
  info(`回复排版: ${bubbles.length} 条（${bubbles.map((b) => b.length).join('/')} 字）`);
  // 【2026-10-30 人味节奏·rhythm.cjs】原来的「字长 × 60ms」只算了打字时间：
  // 没有「看到消息先想一下」的开口延迟，也没有打长句时的卡壳与呼吸。
  // 真人聊天有一半像人是在**时间**里，不只是在文字里。参数在 chatStyle.rhythm。
  const rhythmCfg = (CS && CS.rhythm) || {};
  const gapFor = (t) => SPEECH.gap(t);
  // 【2026-12-22 插件重设计】策略在 plugins/expression：兼容新旧配置键，办事/长回答不插表情。
  const midChance = EXPR.midStickerChance(CS);
  const seriousReply = EXPR.isSeriousReply(answer);
  let midStickerSent = false;
  const openMs = SPEECH.opening(task);
  if (openMs > 0) { info('人味节奏：先想 ' + openMs + 'ms 再开口'); await sleep(openMs); }
  for (let i = 0; i < bubbles.length; i++) {
    if (i > 0) await sleep(gapFor(bubbles[i - 1]));
    await send(bubbles[i]);
    // 偶尔在两条之间插一张表情，像人聊天时随手甩个图（只插一次，且只在真的分条时）
    if (!seriousReply && !midStickerSent && bubbles.length >= 2 && i === 0 && Number.isFinite(midChance) && Math.random() < midChance) {
      midStickerSent = true;
      await sendSticker(send, 'mid');
    }
  }

  // 【2026-10-22】记下这次说过的话（下一轮用来反重复）。
  try {
    state.lastReply = state.lastReply || {};
    state.lastReply[chKey] = bubbles.join(' / ').slice(0, 120);
    // 【2026-10-24 养成自己】只从**她自己发出去的话**里学口癖与自称 —— 不学对方，防被诱导成复读机。
    state.growth = GROW.absorbSelf(state.growth, bubbles.join(' '), Date.now());
    saveState(state);
  } catch (_) {}

  // 【用户要求 2026-10-19】语音回复：偶尔用"说"的（默认只在私聊，群里不打招呼就发语音太怪）。
  {
    const V = CFG.voice || {};
    const chOver = (V.chanceByChannel && Number.isFinite(Number(V.chanceByChannel[chKey]))) ? Number(V.chanceByChannel[chKey]) : null;
    const chance = chOver !== null ? chOver : Number(V.replyChance);
    const allowed = V.enabled === true && (!V.privateOnly || String(chKey).indexOf('private:') === 0);
    if (allowed && Number.isFinite(chance) && Math.random() < chance) {
      await sendVoice(send, answer, 'reply');
    }
  }

  // 【主人要求 2026-10-20】群里也能甩原声彩蛋：语音可以不开，但气氛对了就插一条"真的她"
  {
    const V = CFG.voice || {};
    const isGroup = String(chKey).indexOf('group:') === 0;
    if (isGroup && V.eggGroupsEnabled !== false) {
      const gchance = Number(V.eggGroupChance ?? 0.25);
      if (Number.isFinite(gchance) && Math.random() < gchance) {
        await maybeOriginalClip(send, 'group', answer);
      }
    }
  }

  // 【用户要求 2026-10-19】结束语表情包：按概率发，且避开最近发过的十几张。
  // 每次都补一张、还总是同一张，是最像机器人的行为；偶尔发一张才像人。
  const STK = CFG.endSticker || {};
  const stickerChance = Number.isFinite(Number(STK.probability)) ? Number(STK.probability) : 0.6;
  // 【2026-12-22】办事/报数据/长回答不硬贴表情：由 expression 插件统一降概率。
  const endChance = EXPR.endStickerChance(stickerChance, answer);
  if (!midStickerSent && STK.enabled !== false && Math.random() < endChance) {
    await sendSticker(send, 'end');
  }
}

function extractText(message) {
  if (typeof message === 'string') return message;
  if (!Array.isArray(message)) return '';
  return message.filter((s) => s.type === 'text').map((s) => s.data && s.data.text || '').join('').trim();
}

// ---------------------------------------------------------------- 图片接收
// 【2026-10-20 主人要求】QQ 发来的图片要让 Agent 真的能「看到」：
// 以前只把文字喂进去，图片段直接被丢，于是回一句「看不到图」。
// 现在：取本地文件 → 复制到 inbox/<日期>/ → 把绝对路径写进任务文本（Agent 用 read_image 读）。
const INBOX_DIR = path.join(BASE, 'inbox');

async function resolveImages(message) {
  const segs = Array.isArray(message) ? message.filter((s) => s && s.type === 'image') : [];
  if (!segs.length) return [];
  const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const dir = path.join(INBOX_DIR, day);
  try { fs.mkdirSync(dir, { recursive: true }); } catch (_) {}
  const out = [];
  for (let i = 0; i < segs.length; i++) {
    const f = (segs[i].data && (segs[i].data.file || segs[i].data.url)) || '';
    if (!f) continue;
    try {
      const r = await callApi('get_image', { file: f });
      const local = r && (r.file || (r.data && r.data.file));
      if (!local || !fs.existsSync(local)) { warn('图片取本地路径失败: ' + String(f).slice(0, 60)); continue; }
      const ext = (path.extname(local) || '.jpg').toLowerCase();
      const dst = path.join(dir, String(Date.now()) + '-' + i + ext);
      try { fs.copyFileSync(local, dst); } catch (_) { out.push(local); continue; }
      out.push(dst);
    } catch (e) { warn('图片下载失败: ' + (e && e.message)); }
  }
  return out;
}

// ---------------------------------------------------------------- 语音接收
// 【2026-10-22 老爹要求】QQ 语音要让 Agent 真的能「听懂」：
// record 段 -> get_record 取本地文件（指定 wav，NapCat 会解 silk）-> 复制到 inbox -> ASR 转文字。
// 拿不到/转不动都不静默：调用方会把「（没听清）」拼进正文，日志里也有具体原因。
async function resolveVoices(message) {
  const segs = Array.isArray(message) ? message.filter((s) => s && s.type === 'record') : [];
  if (!segs.length) return [];
  const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const dir = path.join(INBOX_DIR, day);
  try { fs.mkdirSync(dir, { recursive: true }); } catch (_) {}
  const out = [];
  for (let i = 0; i < segs.length; i++) {
    const d = segs[i].data || {};
    const f = d.file || d.path || d.url || '';
    if (!f) { warn('语音段没有文件字段'); out.push({ text: '' }); continue; }
    try {
      const r = await callApi('get_record', { file: f, out_format: 'wav' });
      const local = r && (r.file || (r.data && r.data.file));
      if (!local || !fs.existsSync(local)) { warn('语音取本地路径失败: ' + String(f).slice(0, 60)); out.push({ text: '' }); continue; }
      const dst = path.join(dir, String(Date.now()) + '-' + i + (path.extname(local) || '.wav'));
      try { fs.copyFileSync(local, dst); } catch (_) {}
      const target = fs.existsSync(dst) ? dst : local;
      const txt = await ASR.transcribe(target, { dshHome: CFG.dshHome });
      info('语音转文字成功（' + String(txt).length + ' 字）: ' + String(txt).slice(0, 40));
      out.push({ file: target, text: txt });
    } catch (e) {
      warn('语音转写失败: ' + (e && e.message));
      out.push({ text: '' });
    }
  }
  return out;
}

// ---------------------------------------------------------------- 视频接收
// 【2026-10-31 老爹要求】QQ 视频要让 Agent 真的能「看懂」。
// 编排（挑源 / get_file / 落盘 / 拼人话）在 video-inbox.cjs 里，那边能单测；
// 这里只做依赖注入。see-video 也是惰性 require：ffmpeg 缺失不影响桥接整体启动。
const VIDEO = require('./plugins/videoinbox');
async function resolveVideos(message) {
  return VIDEO.resolveVideos(message, {
    callApi,
    warn,
    info,
    inboxDir: INBOX_DIR,
    videoCfg: CFG.video || {},
    dshHome: CFG.dshHome,
  });
}

// 按时清理：inbox 里超过 7 天的目录整目录删掉（默认保留 7 天）
function cleanInbox(maxDays) {
  const days = Number(maxDays) > 0 ? Number(maxDays) : 7;
  try {
    if (!fs.existsSync(INBOX_DIR)) return 0;
    const cutoff = Date.now() - days * 86400000;
    let n = 0;
    for (const name of fs.readdirSync(INBOX_DIR)) {
      const full = path.join(INBOX_DIR, name);
      try {
        const st = fs.statSync(full);
        if (st.isDirectory() && st.mtimeMs < cutoff) { fs.rmSync(full, { recursive: true, force: true }); n++; }
      } catch (_) {}
    }
    if (n) info('清理 inbox 旧图: ' + n + ' 个目录（>' + days + ' 天）');
    return n;
  } catch (_) { return 0; }
}


// 【2026-10-22】一次性会话清理：群搭话（runOnce）每次都会新建一个会话目录，
// 而那些会话谁也不会再用。这里只删「24 小时没动过 + 不在任何渠道绑定里」的目录，
// 保护名单 = state.sessions 的所有值 + sessionLock 的固定/钉死会话 + state.sessionId。
// 判据：只按年龄与绑定判，绝不按目录名猜。
function cleanOneShotSessions(maxDays) {
  const days = Number(maxDays) > 0 ? Number(maxDays) : 1;
  const root = path.join(CFG.dshHome, 'sessions-qqbot');
  const keep = new Set();
  try { Object.keys(state.sessions || {}).forEach((k) => keep.add(String(state.sessions[k]))); } catch (_) {}
  try {
    if (state.sessionId) keep.add(String(state.sessionId));
    const lock = CFG.sessionLock || {};
    if (lock.sessionId) keep.add(String(lock.sessionId));
    Object.keys(lock.pinned || {}).forEach((k) => keep.add(String(lock.pinned[k])));
  } catch (_) {}
  const cutoff = Date.now() - days * 86400000;
  let n = 0;
  try {
    for (const ws of fs.readdirSync(root)) {
      const wsDir = path.join(root, ws);
      let st; try { st = fs.statSync(wsDir); } catch (_) { continue; }
      if (!st.isDirectory()) continue;
      for (const sid of fs.readdirSync(wsDir)) {
        if (!/^session-/.test(sid)) continue;
        if (keep.has(sid)) continue;
        const full = path.join(wsDir, sid);
        try {
          const s = fs.statSync(full);
          if (s.isDirectory() && s.mtimeMs < cutoff) { fs.rmSync(full, { recursive: true, force: true }); n++; }
        } catch (_) {}
      }
    }
  } catch (_) { return 0; }
  if (n) info('清理一次性会话: ' + n + ' 个（>' + days + ' 天且未绑定）');
  return n;
}
// 等一会儿再发下一条：一句话一句话地说，比一次性倒出来更像人在打字。
function sleep(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return Promise.resolve();
  return new Promise((r) => { const t = setTimeout(r, n); if (t.unref) t.unref(); });
}

// 表情包池：递归扫 stickers/ 下**不以下划线或点开头**的目录。
// 纪律（2026-10-17 主人要求）：_blocked / _offstyle / _collected 这些下划线目录永远不进池子，
// 池子里只放「正经」的图 —— 擦边/低俗的一张都不能发。
function stickerPool() {
  const STK = CFG.endSticker || {};
  const dir = STK.dir || path.join(BASE, 'stickers');
  const out = [];
  const walk = (d, depth) => {
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch (_) { return; }
    for (const e of entries) {
      if (e.name.startsWith('.') || e.name.startsWith('_')) continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) { if (depth < 3) walk(p, depth + 1); }
      else if (/\.(png|jpe?g|gif|webp)$/i.test(e.name)) out.push(p);
    }
  };
  walk(dir, 1);
  return { dir, files: out };
}

// 发一张表情；避开最近发过的 12 张（同一张反复出现最像机器人）。
// 走的是调用方传进来的 send —— 所以一样受「串台闸」约束，只会发到发起渠道。
// 把一段文字说成语音发出去。返回是否真的发了。
// 纪律：只有一句话能念完的才转（maxChars），太长就只发文字 —— 5 分钟的语音没人听。
async function sendVoice(send, text, kind) {
  const V = CFG.voice || {};
  if (V.enabled !== true) return false;
  const r = await synthVoice(text, V);
  if (!r.file) { info('语音跳过(' + kind + '): ' + (r.error || 'no-file')); return false; }
  try {
    await send([{ type: 'record', data: { file: 'base64://' + require('fs').readFileSync(r.file).toString('base64') } }]);
    info('已发送语音(' + kind + '): ' + path.basename(r.file) + '（' + r.engine + '）' + (r.spoken && r.spoken !== text ? ' ← 念的是「' + r.spoken + '」' : ''));
    // 【2026-10-19】原声彩蛋：按概率再补一条她从游戏里说过的原声（不是合成，是真的她）
    try {
      await maybeOriginalClip(send, kind, text);
    } catch (_) {}
    return true;
  } catch (e) {
    warn('语音发送失败(' + kind + '): ' + e.message);
    return false;
  }
}


// ---------------------------------------------------------------- 原声彩蛋
// 语料来自鉴赏模式录音 → demucs 去 BGM → 说话人相似度筛选后的干净片段。
// 纪律：只发最近没发过的那批，且频率低（默认 25%），否则会变成复读机。
function moodOf(text) {
  const t = String(text || '');
  if (/[!！]|呀|啦|哦|嘿+嘿|♪|w{2,}|～|喵/.test(t)) return 'excited';
  if (/抱歉|对不起|呜|哭|难过|算了|嗯…|.../.test(t)) return 'soft';
  return 'normal';
}

const EGG_MOOD_LEX = {
  tease:  { w: 3, re: /变态|妹控|色狼|色色|坏蛋|讨厌|调戏|欺负|打屁股|轻浮/ },
  care:   { w: 3, re: /吃饭|吃了没|睡觉|早点睡|晚安|熬夜|困|累不累|休息|身体|别太拼/ },
  sweet:  { w: 2, re: /可爱|喜欢你|爱你|厉害|好看|真棒|萌|抱住|贴贴|摸摸/ },
  thanks: { w: 3, re: /谢谢|多谢|感谢|辛苦了|麻烦你/ },
  food:   { w: 3, re: /冰淇淋|冰激凌|甜|好吃|零食|请客|奶茶|蛋糕/ },
  game:   { w: 3, re: /游戏|开黑|上分|排位|打一把|联机/ },
  shy:    { w: 3, re: /紧张|害羞|脸红|尴尬|不好意思|心跳/ },
  sad:    { w: 3, re: /难过|压力|焦虑|emo|烦恼|心事|不开心|委屈|想哭|崩溃/ },
  lie:    { w: 3, re: /骗人|骗我|敷衍|糊弄|说谎|不信你|真的假的/ },
  bored:  { w: 2, re: /无聊|没人陪|在干嘛|干嘛呢|发呆|陪我/ },
  plot:   { w: 3, re: /间谍|潜入|计划|风头|搞事/ },
};

function moodScore(text, lex) {
  const L = (lex && Object.keys(lex).length) ? lex : EGG_MOOD_LEX;
  const said = String(text || '');
  const out = {};
  for (const k of Object.keys(L)) {
    const v = L[k] || {};
    let s = 0;
    try { if (v.re && new RegExp(v.re).test(said)) s += Number(v.w || 2); } catch (_) {}
    for (const w of (Array.isArray(v.words) ? v.words : [])) { if (w && said.indexOf(w) >= 0) s += 1; }
    if (s > 0) out[k] = s;
  }
  return out;
}

function scoreEggRules(text, rules, lex) {
  const ms = moodScore(text, lex);
  const said = String(text || '');
  let best = null;
  for (const r of rules) {
    if (!r || !Array.isArray(r.eggs)) continue;
    let score = 0;
    if (r.mood && ms[r.mood]) score += ms[r.mood] + 1;
    const toks = Array.isArray(r.match) ? r.match : [];
    for (const k of toks) {
      if (!k) continue;
      if (String(k).indexOf('re:') === 0) { try { if (new RegExp(String(k).slice(3)).test(said)) score += 1; } catch (_) {} }
      else if (said.indexOf(k) >= 0) score += 1;
    }
    if (score <= 0) continue;
    if (score < Number(r.minScore || 1)) continue;
    if (!best || score > best.score) best = { rule: r, score: score, mood: r.mood || 'kw' };
  }
  return best;
}

async function maybeOriginalClip(send, kind, text) {
  const V = CFG.voice || {};
  const dir = V.eggDir || V.originalDir;
  if (!dir || !(Number(V.eggChance ?? V.originalChance) > 0)) return false;
  // 频率闸：概率 + 每日上限 + 最小间隔（彩蛋变复读机就不好玩了）
  const now = Date.now();
  const e = state.eggs || {};
  if (e.day !== new Date(now).toISOString().slice(0, 10)) { e.day = new Date(now).toISOString().slice(0, 10); e.count = 0; }
  if (Number(e.count) >= Number(V.eggDailyCap || 6)) return false;
  if (e.lastAt && now - Number(e.lastAt) < Number(V.eggMinGapMs || 600000)) return false;
  // 关键词彩蛋：她说过的话里能对上的，优先按内容回（比随机更有"她在接话"的感觉）
  try {
    const rules = Array.isArray(V.eggRules) ? V.eggRules : [];
    const said = String(lastIncomingText || '');
    const hit = scoreEggRules(said, rules, V.eggMoods);
    if (hit) {
      const cand = hit.rule.eggs.map((x) => path.join(dir, x)).filter((p) => fs.existsSync(p));
      if (cand.length) {
        const abs0 = cand[Math.floor(Math.random() * cand.length)];
        await send([{ type: 'record', data: { file: 'file:///' + abs0.replace(/\\/g, '/') } }]);
        e.count = Number(e.count || 0) + 1; e.lastAt = Date.now();
        e.recent = [path.basename(abs0)].concat(e.recent || []).slice(0, 20);
        state.eggs = e; saveState(state);
        info('已发送氛围彩蛋(' + kind + '): ' + path.basename(abs0) + '（氛围=' + hit.mood + ' 分=' + hit.score + '）');
        return true;
      }
    }
  } catch (_) {}
  if (Math.random() >= Number(V.eggChance ?? V.originalChance)) return false;
  let files = [];
  try {
    files = require('fs').readdirSync(dir).filter((x) => /\.(silk|wav)$/i.test(x));
  } catch (_) { return false; }
  if (!files.length) return false;
  const recent = Array.isArray(e.recent) ? e.recent : [];
  const fresh = files.filter((x) => recent.indexOf(x) < 0);
  let pool = fresh.length ? fresh : files;
  // 按回复情绪挑同情绪的彩蛋（情绪来自文件特征表，不靠 ASR）
  try {
    const meta = JSON.parse(require('fs').readFileSync(path.join(dir, 'eggs.json'), 'utf8'));
    const want = moodOf(String(lastIncomingText || '') + ' ' + String(text || ''));
    const byMood = meta.filter((m) => m.mood === want).map((m) => m.file.replace(/\.wav$/, '.silk'));
    const subset = pool.filter((x) => byMood.indexOf(x) >= 0);
    if (subset.length) pool = subset;
  } catch (_) {}
  // 彩蛋偏短：一两秒的「切～」比五秒的整句更像俏皮的插话
  if (V.eggPreferShort !== false) {
    const short = pool.filter((x) => !/egg-0[1-4]/.test(x));
    if (short.length) pool = Math.random() < 0.7 ? short : pool;
  }
  const pick = pool[Math.floor(Math.random() * pool.length)];
  const abs = path.join(dir, pick);
  try {
    // silk 直接给路径（wav 会被 NapCat 转成 AMR，音质一下就"机械"了）
    await send([{ type: 'record', data: { file: 'file:///' + abs.replace(/\\/g, '/') } }]);
  } catch (err) {
    warn('原声彩蛋发送失败: ' + err.message);
    return false;
  }
  e.count = Number(e.count || 0) + 1;
  e.lastAt = now;
  e.recent = [pick].concat(recent).slice(0, 20);
  state.eggs = e;
  saveState(state);
  info('已发送原声彩蛋(' + kind + '): ' + pick + '（今日第 ' + e.count + ' 条）');
  return true;
}

async function sendSticker(send, kind) {
  try {
    const { dir, files } = stickerPool();
    if (!files.length) { warn('表情包候选为空: ' + dir); return false; }
    const recent = (state.stickers && Array.isArray(state.stickers.recent)) ? state.stickers.recent : [];
    const fresh = files.filter((f) => recent.indexOf(path.basename(f)) < 0);
    const pick = SPEECH.pickRandom(fresh.length ? fresh : files);
    if (!pick) return false;
    const abs = pick.replace(/\\/g, '/');
    await send('[CQ:image,file=file:///' + abs + ']');
    state.stickers = { recent: [path.basename(pick)].concat(recent).slice(0, EXPR.STICKER_RECENCY_LIMIT) };
    saveState(state);
    info('已发送表情(' + kind + '): ' + path.basename(pick) + '（候选 ' + files.length + ' 张）');
    return true;
  } catch (e) {
    warn('表情包发送失败: ' + e.message);
    return false;
  }
}

function splitMessage(text, size) {
  const out = [];
  let s = String(text || '').trim();
  if (!s) s = '唔…';
  while (s.length > size) { out.push(s.slice(0, size)); s = s.slice(size); }
  out.push(s);
  return out;
}

// ---------------------------------------------------------------- 调 DSH（固定会话）
// 【用户要求 2026-10-09】按渠道的 token 上限（键是 chKey，如 group:1126823224）。
// 【2026-10-22】CLI 的 --json stdout 与会话日志用了两套名字：
//   stdout： {"type":"status","phase":"turn_end","reason":{...}}
//   日志：   {"type":"turn/end","data":{"reason":{...}}}
// 只认一种就会静默漏事件（实测代价：重试逻辑从未生效 + 退出码漏给用户）。
function isTurnEndEvent(ev) {
  return ev && (ev.type === 'turn/end' || (ev.type === 'status' && ev.phase === 'turn_end'));
}
function turnEndReason(ev) {
  if (!ev) return null;
  return (ev.data && ev.data.reason) || ev.reason || null;
}

// 【老爹 2026-12-06 要求「限额1000万token每天」】日额度：channelTokenBudgetDaily 里配的渠道按自然日清零。
// 当天计数仍存在 state.usage[chKey]，日期存在 state.usageDay[chKey]；跨天第一次用到就归零重开。
function dailyBudget(chKey) {
  const b = (CFG.channelTokenBudgetDaily || {})[chKey];
  return typeof b === 'number' && b > 0 ? b : 0;
}
function todayKey() {
  const d = new Date();
  const p2 = (n) => String(n).padStart(2, '0');
  return String(d.getFullYear()) + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate());
}
function ensureDailyWindow(chKey) {
  if (!dailyBudget(chKey)) return false;
  state.usage = state.usage || {};
  state.usageDay = state.usageDay || {};
  const t = todayKey();
  if (state.usageDay[chKey] !== t) {
    state.usageDay[chKey] = t;
    state.usage[chKey] = 0;
    saveState(state);
    info('渠道 ' + chKey + ' 日额度窗口重置（' + t + '）');
    return true;
  }
  return false;
}
function channelBudget(chKey) {
  const b = (CFG.channelTokenBudget || {})[chKey];
  if (typeof b === 'number' && b > 0) return b;
  const d = dailyBudget(chKey);
  return d > 0 ? d : 0;
}
let running = false;
const queue = [];

// 【2026-10-22 老爹要求「插队式对话」】以前一次只跑一个任务：一条长任务跑 40 秒，
// 这期间老爹发的每一句都得干等，看起来就像「不理人」。现在：新消息进来时，若当前
// 任务已经跑了 PREEMPT_AFTER_MS 以上，就把它挂起（结束这一轮、排回队尾重跑），
// 先把新消息答了。
// 三条边界：①4 秒内连发不打断（一次输入被拆成三条时不会自己踩自己）；
//          ②同一个任务最多被插队 2 次，第 3 次不再打断（否则长任务永远做不完）；
//          ③被打断的那一轮绝不回「没答上」——用户根本没看见它。
const PREEMPT_AFTER_MS = Number(CFG.preemptAfterMs) > 0 ? Number(CFG.preemptAfterMs) : 4000;
const MAX_PREEMPT = Number.isFinite(Number(CFG.maxPreempt)) ? Math.max(0, Number(CFG.maxPreempt)) : 2;
// 【2026-12-22 优化·插队合并】线上实测：连发 5 条 @ 时，旧逻辑每条都把正在跑的任务杀掉并「排到队尾重跑」，
// 同一个「帮帮她」被完整跑了两遍（683s + 23 分钟），后来者全在排队。现在：
//   ①被打断的任务不再单独重跑，而是并进下一条同渠道同发送人的待答消息，一起回答一次；
//   ②两次插队之间至少隔 preemptCooldownMs（默认 15s），给合并后的任务一点完成时间；
//   ③连续插队达到 maxPreempt 次后不再打断，新消息老实排队，直到有任务正常答完（preemptChain 清零）。
// 三个旋钮都在 bridge.config.json 里可选覆盖，不写就用默认值。preemptMerge=false 可退回旧的「重跑」行为。
const PREEMPT_COOLDOWN_MS = Number.isFinite(Number(CFG.preemptCooldownMs)) ? Math.max(0, Number(CFG.preemptCooldownMs)) : 15000;
const MAX_MERGED_TASK_CHARS = Number.isFinite(Number(CFG.maxMergedTaskChars)) ? Math.max(200, Number(CFG.maxMergedTaskChars)) : 4000;
const PREEMPT_MERGE = CFG.preemptMerge !== false;
let lastPreemptAt = 0;
let preemptChain = 0;
let current = null; // { item, child, startedAt }

// 【2026-10-07】桌面端打开机器人会话时会持有内核写租约（session.lock），桥接的 CLI 会拿到
// already-owned 报错。这是「同一会话只能被一个进程写」的互斥，不是故障 ⇒ 不当作任务失败：
// 把任务放回队首、按节奏自动重试，等桌面端释放；期间按速率上限在 QQ 上说清「在等」，
// 超预算才如实报失败。（之前那次就是没人看懂的英文报错 + 静默失效。）
const LEASE_RETRY_MS = 20000;
const LEASE_WAIT_MAX_MS = 10 * 60 * 1000;
const LEASE_NOTICE_MS = 60000;
let leaseNoticeAt = 0;
let leaseWaitStartedAt = 0; // 非 0 表示当前任务正处于「等桌面端释放会话」状态

function runDsh(task, notify, chKey, senderId, addr) {
  return new Promise((resolve, reject) => {
    const ck = chKey || MASTER_KEY;
    const sender = String(senderId || '');
    // 【2026-12-22 优化】同一个人重复发来完全相同、且还在排队的消息：不重复入队（回 SKIP，调用方静默结束）。
    const txt = String(task || '').trim();
    if (txt && queue.some((it) => it.chKey === ck && String(it.senderId) === sender && !it.preempting && String(it.task || '').trim() === txt)) {
      info('重复消息已在队列中，跳过重复入队: "' + txt.slice(0, 40) + '"');
      try { resolve('SKIP'); } catch (_) {}
      return;
    }
    queue.push({ task, resolve, reject, notify, chKey: ck, senderId: sender, addr: String(addr || '') });
    maybePreempt();
    pump();
  });
}

// 新消息到了：当前这轮跑够久了就先挂起它，让新消息先回答。
function maybePreempt() {
  const cur = current;
  if (!running || !cur || !cur.child) return;
  if (cur.item.preempting) return;
  const age = Date.now() - (cur.startedAt || 0);
  if (age < PREEMPT_AFTER_MS) return;
  if (preemptChain >= MAX_PREEMPT) {
    info('插队预算已用完（连续打断 ' + preemptChain + ' 次），让当前任务做完；新消息排队等: "' + String(cur.item.task).slice(0, 40) + '"');
    return;
  }
  if (Date.now() - lastPreemptAt < PREEMPT_COOLDOWN_MS) {
    info('插队冷却中（距上次 ' + Math.round((Date.now() - lastPreemptAt) / 1000) + 's < ' + Math.round(PREEMPT_COOLDOWN_MS / 1000) + 's），新消息先排队');
    return;
  }
  cur.item.preempting = true;
  cur.item.preemptCount = (cur.item.preemptCount || 0) + 1;
  lastPreemptAt = Date.now();
  preemptChain++;
  info('插队：当前任务已跑 ' + Math.round(age / 1000) + 's，先挂起它（第 ' + cur.item.preemptCount + ' 次）: "' + String(cur.item.task).slice(0, 40) + '"');
  try { cur.child.kill('SIGKILL'); } catch (_) {}
}

function pump() {
  if (running || queue.length === 0) return;
  running = true;
  const item = queue.shift();
  current = { item, child: null, startedAt: Date.now() };
  const { task, resolve, reject } = item;

  const chKey = item.chKey || MASTER_KEY;
  // 【用户要求 2026-10-12】主人本人的任务照旧：不受本群「办公类任务」边界限制。
  const senderIsMasterTask = String(item.senderId || '') === String(CFG.masterQQ || '');
  const sid = channelSession(chKey);
  const useJson = CFG.useJsonEvents !== false; // 【2026-10-09】用 --json 事件流统计 token 用量
  // 【2026-10-22 活人感·反重复】把「上一次回的原话」喂回去，要求这次换开场、换句式。
  // 模型在没有提示时最爱复用同一套开头（「找到啦老爹～」「嗯…让我看看～」），
  // 一条两条看不出来，连着十条就像模板。
  const lastReplyText = String(((state.lastReply || {})[chKey]) || '');

  // 【渠道会话的保险】已绑定会话的渠道，若那个会话在磁盘上不存在（被人删了），
  // 绝不能静默换一个新会话 —— 那会把该渠道的上下文悄悄丢掉，而外观毫无变化。
  if (sid) {
    // 【2026-10-07】机器人的会话根已挪到 sessions-qqbot：桌面端只扫 <home>\sessions，
    // 因此它再也看不到、也就无法占用机器人的会话（写租约互斥从此不会发生）。
    const sessRoots = [path.join(CFG.dshHome, 'sessions-qqbot'), path.join(CFG.dshHome, 'sessions')];
    let exists = false;
    try {
      for (const root of sessRoots) {
        for (const g of fs.readdirSync(root)) {
          if (fs.existsSync(path.join(root, g, sid))) { exists = true; break; }
        }
        if (exists) break;
      }
    } catch (_) { exists = true; } // 读不到目录就不要误拦，宁可放行
    if (!exists) {
      const msg = `渠道 ${chKey} 的会话 ${sid} 已不在磁盘上（可能被删了）。` +
                  `为避免静默换会话，本次不执行。请把 state.json 的 sessions["${chKey}"] 清掉后重试（会为该渠道新建一个）。`;
      error(msg);
      running = false;
      current = null;
      try { resolve({ skipped: true, reason: msg }); } catch (_) {}
      return;
    }
  } else {
    // 新渠道（还没有专属会话）允许新建：这正是「一个渠道一个会话」的落点。
    info(`渠道 ${chKey} 还没有专属会话，本次为它新建一个`);
  }

  const args = [CFG.dshBin, '--profile', CFG.dshProfile];
  if (sid) args.push('--session-id', sid);
  // 【用户要求 2026-10-09】--json：拿到机器可读事件（session id / 最终文本 / 每步 usage），
  // 用来「按渠道统计 token 并限额」。解析不出 JSON 时回退成纯文本。
  if (useJson) args.push('--json');
  // 【用户要求 2026-10-08】可爱风格：在任务前面挂一段风格要求（写进提示词，
  // 而不是靠事后改写——事后改写会动到数字与名单，那是最危险的）。
  const style = CFG.replyStyle || {};
  // 渠道说明：让这条会话知道自己面对的是谁。群里的回复部员都看得到，
  // 所以公开渠道只放公开内容；私聊才是主人自己的事。
  const isGroupCh = chKey.startsWith('group:');
  const chLine = isGroupCh
    ? `【当前渠道】QQ 群 ${chKey.slice(6)}（公开渠道：群里的部员都能看到你的回复，所以只放这个群/这次活动该公开的内容 —— 名单、通知、宣传这类；不要贴电脑上的文件路径、进程、私事，也不要提其它渠道的对话）。` +
      '\n【本群职责】这是文艺部的工作群。群里的聊天记录会自动留档到 qq-bridge/activity/raw/。' +
      '凡是出现「活动、报名、名单、方阵、加分、排练、场地、时间」这类内容，除了回答，还要主动把它记进活动台账：' +
      '规程写在 C:\\Users\\33848\\.deepseekharness\\activity-ledger\\PLAYBOOK.md，照它做（先读再动手）；' +
      '台账数据是 activity-ledger/ledger.json，改完必须跑 build_ledger.py 重建桌面《活动记录表.xlsx》。'
    : (senderIsMasterTask
        ? '【当前渠道】与老爹的 QQ 私聊（只有老爹看得到，可以谈电脑上的文件、路径、操作细节）。'
        : '【当前渠道】与{ADDR}的 QQ 私聊（只有对方看得到；正常聊天、办事都可以，但不要外泄老爹的隐私与这台电脑的内部细节）。');
  // 【用户要求 2026-10-12】按渠道注入任务用途边界（文艺部群只对部员开放办公/文档类任务）；
  // 主人本人的任务照旧 —— 不受该边界限制。
  const scopeText = (CFG.channelScopes && CFG.channelScopes[chKey]) ? CFG.channelScopes[chKey] : '';
  const scopeLine = (scopeText && !senderIsMasterTask) ? ('\n【本渠道任务边界】' + scopeText) : '';
  const senderLine = '\n【本条任务来自】QQ ' + (item.senderId || '(未知)') + (senderIsMasterTask
    ? '（老爹本人：按老爹的正常权限执行，不受本群「办公类任务」边界限制）'
    : '（其他人，不是老爹本人：必须遵守本渠道的任务边界，也不能替老爹做系统级操作）');
  // 【用户要求 2026-10-19】像人一样说话：把「说话方式」写进提示词（不是事后改写），
  // 明确禁止「收到/会话/进程」这类机器话；具体文案在 config 的 chatStyle.promptBlock。
  const chatCfg = CFG.chatStyle || {};
  // 【2026-10-30 统一】人格注入整块交给插件 plugins/speech —— 「她是谁」和「她怎么说」从此是同一个包。
  // 插件内部：人格卡(persona.md) + 语气约束(promptBlock) + 上次回复 + 心情 + 自我 + 关系 + 身体 + 口癖 + 身份块 + 在场 + 渠道隔离，
  // 全段各带 try/catch，任何一段失败只跳过那一段；最后统一做 {ADDR} 替换。
  const addr = senderIsMasterTask ? ADDR_MASTER : (item.addr || ADDR_DEFAULT);
  const head = SPEECH.promptCard({
    state, chKey, addr,
    chatCfg, styleCfg: style, personaMoodCfg: CFG.personaMood, relationCfg: CFG.relation,
    lastReplyText, chLine, senderLine, scopeLine,
    personaFile: path.join(BASE, 'persona.md'),
  }).text;
  const sense = sensesBlock(Date.now());
  const dig = digestBlock(Date.now());
  const conv = convBlock(chKey, Date.now());
  // 【2026-11-09】群渠道带上「刚才群里说过的话」（逐字历史；长了是小模型压的要点 + 末尾原话）。
  let ghBlock = '';
  if (isGroupCh) {
    try { const ghLines = ((GROUP_HIST.cache.get(chKey.slice(6)) || {}).lines || ''); if (ghLines) ghBlock = '\n\n【群里刚才说过的话（逐字，读自群历史）】\n' + ghLines; } catch (_) {}
  }
  // 【2026-12-03 治「回复好慢」】每轮 QQ 消息都当作 agent 任务跑多步工具（实测一句话 25~97 万 tokens / 77~387 秒），
  // 单轮就远超换代阈值 16 万→每轮换代→又慢又失忆。这里加一句「先分诊再动手」：闲聊/情绪/简单问答直接回、不调工具，
  // 只有明确要办事才走工具链。目的=把普通闲聊从 3~13 步压回 1 步，单轮落到 74k 基线（约 13 秒），并让单轮 < 换代阈值。
  const dispatch = '\n\n【先判断这条消息是什么，再决定动不动手】\n'
    + '- 纯闲聊 / 情绪 / 寒暄 / 撒娇 / 随口一句 / 简单事实问答：直接用你自己的话回，不要调用任何工具、不要读文件、不要查状态、不要读写记忆，一两句就够。\n'
    + '- 只有明确要你办事（查资料、读写文件、跑命令、整理数据、做文档、记活动台账、看视频等）才动手，按需用工具。\n'
    + '- 分不清时按「闲聊」走：先像人一样回一句，别把每一句话都当成任务开工。\n';
  args.push(head + (conv ? '\n\n' + conv : '') + (dig ? '\n\n' + dig : '') + (sense ? '\n\n' + sense : '') + ghBlock + dispatch + '\n\n【本次任务】\n' + task);

  info(`调用 DSH: ch=${chKey} session=${sid || '(新建)'} args=${args.length}`);
  // 拍快照：现在已存在哪些会话目录（新出现的那个就是这次的）
  const spawnMs = Date.now();
  const sessSeen = new Set(listSessionDirs().map((d) => d.id));
  const child = spawn(CFG.nodeExe, args, {
    cwd: CFG.dshCwd,
    windowsHide: true,
    env: {
      ...process.env,
      DSH_HOME: CFG.dshHome,
      // 【2026-10-03】用户要求 QQ 机器人能真正操控电脑执行任务。
      // headless profile 的基础沙箱层是 `mode: process.env.DSH_PERMISSION_MODE ?? 'workspace-write'`，
      // 而用户审批层是 `(DSH_PERMISSION_MODE ?? 'workspace-write') === 'danger-full-access' ? 'never' : 'ask'`。
      // 这里显式注入，**不依赖 permission-presets 插件是否加载成功**（dump-config 不加载插件代码，验不出它到底有没有生效）。
      // 位置就在这里而不是 profile 里：影响面精确限定为「QQ 桥接拉起的 DSH」，不动别的入口。
      DSH_PERMISSION_MODE: process.env.DSH_PERMISSION_MODE || 'danger-full-access',
      // 【2026-10-22 实测】百炼（dashscope.aliyuncs.com）是国内端点，而本机 HTTPS_PROXY 指向
      // 127.0.0.1:7890：代理一挂，headless 请求就全变成 `dsh: TRANSPORT: Connection error.`
      // （18:32 连续三次，用户看到的是「我走神了一下下」）。这里显式把国内模型端点排除出代理，
      // 其它外网仍按老爹的要求走节点。
      NO_PROXY: [process.env.NO_PROXY, process.env.no_proxy, 'dashscope.aliyuncs.com', 'aliyuncs.com', 'localhost', '127.0.0.1', '::1'].filter(Boolean).join(','),
      // 【2026-10-07】让 QQ 机器人也走 PTC（与桌面端默认模式一致）：两侧合成出的
      // 工具集完全相同（run_code），不会出现「激活工具集与声明序列基线不相交 →
      // 全部 defer_loading → API 400」的会话级死锁。
      DSH_TOOLS_MODE: process.env.DSH_TOOLS_MODE || 'ptc',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (current && current.item === item) current.child = child;

  let out = '', err = '';
  let finalText = '', textAcc = '', taskUsage = 0, taskInputPeak = 0, lineBuf = '';
  let turnError = null; // 【2026-10-22】本轮若以 error 收尾（TRANSPORT 断线等）记在这里
  let lastTurnReason = ''; // 正常结束时的 reason.kind（completed / max-steps …），用于日志
  // 【2026-10-08 实测教训】会话 id 原来只在任务**结束时**才绑定，于是
  // 「第一次在某渠道下命令 → 桥接被我重启/杀掉 → 该渠道的会话没绑上」，
  // 下次又会新建一个（对话线断了，而且看起来毫无异常）。现改为**一出现就绑**。
  const tryBind = () => {
    if (channelSession(chKey)) return;
    const mm = (out + err).match(/session[- ]([0-9a-f-]{36})/i);
    if (mm) { bindChannelSession(chKey, 'session-' + mm[1]); info(`会话绑定（按输出）: ${chKey} -> session-${mm[1]}`); return; }
    // 兜底：输出里没有 id（实测 headless CLI 就是不打印），改按「新出现的会话目录」绑定。
    // 只认出生时间晚于 spawn 的目录 —— 避免把别的渠道/历史会话绑错。
    const fresh = listSessionDirs().filter((d) => !sessSeen.has(d.id) && d.birthMs > spawnMs - 3000);
    if (fresh.length) {
      fresh.sort((a, b) => a.birthMs - b.birthMs);
      bindChannelSession(chKey, fresh[0].id);
      info(`会话绑定（按目录探测）: ${chKey} -> ${fresh[0].id}`);
    }
  };
  // 【用户要求 2026-10-09】--json 事件流：session/text/final/status(step_end.usage)
  const handleEvent = (line) => {
    const t = line.trim();
    if (!t) return;
    let ev; try { ev = JSON.parse(t); } catch (_) { return; }
    if (ev.type === 'session' && ev.sessionId) {
      if (!channelSession(chKey)) { bindChannelSession(chKey, ev.sessionId); info(`会话绑定（--json）: ${chKey} -> ${ev.sessionId}`); }
    } else if (ev.type === 'text' && typeof ev.text === 'string') {
      textAcc += ev.text;
    } else if (ev.type === 'final' && typeof ev.text === 'string') {
      finalText = ev.text;
    } else if (ev.type === 'status' && ev.phase === 'step_end' && ev.usage && typeof ev.usage.totalTokens === 'number') {
      taskUsage += ev.usage.totalTokens;
      // 【用户要求 2026-10-22】记下本轮最大 inputTokens：这是「上下文有多满」的直接读数
      // 【2026-10-23 修正·实测】inputTokens 只是「本轮新增输入」（实测 139），拿它判换代等于永不换代；
        // 真正代表「上下文有多满」的是 totalTokens（= 记忆注入 + 历史 + 本轮），同一轮实测 70798。
        // 旧写法导致老爹私聊累积到单轮 90 万 tokens 仍未换代、一轮 44~81 秒。
        const ctxTokens = typeof ev.usage.totalTokens === 'number' ? ev.usage.totalTokens : 0;
        if (ctxTokens > taskInputPeak) taskInputPeak = ctxTokens;
    } else if (isTurnEndEvent(ev)) {
      // 【2026-10-22 二次修复·重要】上一版只认 {type:'turn/end', data:{reason}}（那是**会话日志**的形状），
      // 而 CLI 的 --json stdout 打的是 {type:'status', phase:'turn_end', reason}（事件在顶层）。
      // 结果：线上从来没匹配上 → 重试没触发 → 直接把「退出码 1：dsh: TRANSPORT...」发给老爹。
      // 现在两种形状都认，并把原因记下来。
      const reason = turnEndReason(ev);
      if (reason && reason.kind === 'error') turnError = reason.error || { message: 'unknown' };
      else if (reason && reason.kind) lastTurnReason = reason.kind;
    }
  };
  // stdout 是任意分块的：先攒行再解析，否则跨块的 JSON 行会解析失败、丢掉 final/usage。
  const feedStdout = (s) => {
    out += s;
    if (!useJson) return;
    lineBuf += s;
    let idx;
    while ((idx = lineBuf.indexOf('\n')) >= 0) {
      handleEvent(lineBuf.slice(0, idx));
      lineBuf = lineBuf.slice(idx + 1);
    }
  };
  child.stdout.on('data', (d) => { feedStdout(d.toString()); tryBind(); });
  child.stderr.on('data', (d) => { err += d.toString(); tryBind(); });

  const killer = setTimeout(() => {
    warn('DSH 超时，强制结束');
    try { child.kill('SIGKILL'); } catch (_) {}
  }, CFG.taskTimeoutMs || 600000);

  child.on('close', (code) => {
    clearTimeout(killer);
    running = false;
    if (current && current.item === item) current = null;
    // 【2026-10-22 插队】这一轮是被新消息挂起的：不发任何「没答上」（用户根本没看到它），
    // 排到队尾重跑，让新消息先得到回复。preemptCount 在抢占那一刻就已累加。
    if (item.preempting) {
      item.preempting = false;
      let merged = null;
      if (PREEMPT_MERGE) {
        // 【2026-12-22 优化】并进下一条同渠道、同发送人的待答消息，一起回答一次；不再单独重跑（不再重复回答）。
        const join = '\n\n【补充：对方还没等到上一条的回答，又发来下一条；请把这两条放在一起回答，只回一次，别重复】\n';
        for (let qi = 0; qi < queue.length; qi++) {
          const cand = queue[qi];
          if (cand === item || cand.preempting) continue;
          if (cand.chKey !== item.chKey || String(cand.senderId) !== String(item.senderId)) continue;
          if (String(item.task).length + String(cand.task).length + join.length > MAX_MERGED_TASK_CHARS) continue;
          cand.task = String(item.task) + join + String(cand.task);
          merged = cand;
          break;
        }
      }
      if (merged) {
        info('被插队的任务已并入最新消息一起回答（不单独重跑）: "' + String(item.task).slice(0, 40) + '" -> "' + String(merged.task).slice(-40) + '"');
        // 被并入的那条的调用方已经不需要再发消息了：回 SKIP 让它安静收尾（清掉 ack/进度计时器，不发任何东西）。
        try { item.resolve('SKIP'); } catch (_) {}
      } else {
        queue.push(item);
        info('被插队的任务已排到队尾重跑: "' + String(item.task).slice(0, 40) + '"');
      }
      pump();
      return;
    }

    // 会话 id：从 stdout 或 stderr 里抓，抓到就固化下来。
    // 【会话锁】开启时**禁止**在这里固化 —— 因为能在输出里抓到 id，说明这次
    // 调用并没有带上固定会话（=已经开了新会话），固化它等于把"锁死"改成"随手开新的"。
    // 【2026-10-09】先走统一的 tryBind（输出正则 + 目录兜底），还绑不上才告警。
    tryBind();
    if (!channelSession(chKey)) {
      warn(`渠道 ${chKey} 本次是新会话，但既没在输出里抓到 id、也没探测到新会话目录 —— 下次会再新建一个，该渠道的上下文无法延续。`);
    }

    // 【2026-10-07】同一个会话只能被一个进程写：桌面端打开机器人会话时会持有内核写租约，
    // 桥接随即拿到 already-owned 报错。这里把它翻成人话，避免又出现「机器人莫名其妙不理人」。
    const leaseBlocked = /already owned by an active write handle/i.test(out + err);
    if (leaseBlocked) {
      const now = Date.now();
      item.leaseSince = item.leaseSince || now;
      leaseWaitStartedAt = leaseWaitStartedAt || now;
      const waitedMs = now - item.leaseSince;
      if (waitedMs < LEASE_WAIT_MAX_MS) {
        queue.unshift(item); // 放回队首，保持任务顺序；running 已在上方置 false
        if (now - leaseNoticeAt >= LEASE_NOTICE_MS) {
          leaseNoticeAt = now;
          const secs = Math.round(waitedMs / 1000);
          try { item.notify && item.notify('机器人会话正被桌面端占用（同一个会话只能被一个进程写）。我在等它释放，已等 ' + secs + ' 秒，会自动重试；你也可以在桌面端切走/关闭该会话。'); } catch (_) {}
        }
        info('会话被占用，' + Math.round(LEASE_RETRY_MS / 1000) + 's 后重试（已等 ' + Math.round(waitedMs / 1000) + 's）');
        setTimeout(pump, LEASE_RETRY_MS);
        return;
      }
      warn('会话被占用超过 ' + Math.round(LEASE_WAIT_MAX_MS / 60000) + ' 分钟，放弃本次任务');
    }
    leaseWaitStartedAt = 0;
    // 【用户要求 2026-10-09】把本次各 step 的 totalTokens 累加到该渠道；到上限由消息入口拒绝新任务。
    // 【用户要求 2026-10-12】额度是给部员的：主人本人的用量不计入本群额度（对主人照旧）。
    if (!leaseBlocked && useJson && taskUsage > 0) {
      if (senderIsMasterTask) {
        info(`token 用量（主人本人，不计入本群额度）: ${chKey} +${taskUsage}`);
      } else {
        ensureDailyWindow(chKey);
        state.usage = state.usage || {};
        const prev = Number(state.usage[chKey] || 0);
        state.usage[chKey] = prev + taskUsage;
        saveState(state);
        info(`token 用量: ${chKey} +${taskUsage} -> ${state.usage[chKey]}`);
        const budget0 = channelBudget(chKey);
        if (budget0 && prev < budget0 && state.usage[chKey] >= budget0) {
          try { item.notify && item.notify(`本群的 token 额度已经用到了 ${state.usage[chKey]} / ${budget0}，到上限我就先停下啦，请留意～`); } catch (_) {}
        }
      }
    }
    if (useJson && lineBuf.trim()) { handleEvent(lineBuf); lineBuf = ''; }
    const jsonAnswer = (finalText || textAcc || '').trim();
    const plainAnswer = out.trim();
    // 【2026-10-22 二次修复】失败判据三条（任一成立就算没答上）：
    //   ① 本轮以 error 收尾；② 进程退出码非 0；③ 压根没有文本输出。
    // 旧版只看 exit code 且把 `退出码 N：<英文报错>` 当回答发出去 ——
    // 老爹在群里看到的就是「退出码 1：dsh: TRANSPORT: Connection error.」。这种内部细节永远不进用户消息。
    const emptyAnswer = useJson ? !jsonAnswer : !plainAnswer;
    const failed = !leaseBlocked && (!!turnError || code !== 0 || emptyAnswer);
    const rawDetail = [code !== 0 ? 'exit=' + code : '', turnError ? 'turnError=' + (turnError.code || '') + ' ' + (turnError.message || '') : '', err ? 'stderr=' + err.trim().slice(0, 300) : ''].filter(Boolean).join(' | ');
    if (rawDetail) warn('DSH 失败细节（只进日志，不进用户消息）: ' + rawDetail);
    const failPhrases0 = (CFG.chatStyle && Array.isArray(CFG.chatStyle.failPhrases) && CFG.chatStyle.failPhrases.length)
      ? CFG.chatStyle.failPhrases
      : ['唔…我刚才脑子断线了一下，没答上来喵。老爹再说一遍好不好 (´･ω･`)'];
    let answer = leaseBlocked
      ? '机器人会话一直被桌面端占用（同一个会话只能被一个进程写），已等待约 10 分钟仍写不进去。请在桌面端切走或关闭这个会话，或重启桌面端后再发一次。'
      : (failed ? personalize(SPEECH.pickRandom(failPhrases0), addr) : (useJson ? jsonAnswer : plainAnswer));

    // 【2026-10-22 修复·核心】失败回合绝不能装作成功。
    // 实测 05:45–05:51：模型侧三次 TRANSPORT 断线，CLI 照样 exit 0，旧实现把半截文本当答案
    // 发出去（三条同一句残句），用户看到的就是「机器人坏了」。
    // 现在：先静默重试一次（用户不必知道，重试成功就像什么都没发生）；
    // 还是不行，才用一句像人的话说明，并且明确「没答上」而不是硬凑。
    if (failed) {
      const maxRetry = Number.isFinite(Number(CFG.turnRetryCount)) ? Math.max(0, Number(CFG.turnRetryCount)) : 1;
      if ((item.attempt || 0) < maxRetry) {
        item.attempt = (item.attempt || 0) + 1;
        warn('本次没答上（' + rawDetail + '）→ 第 ' + item.attempt + ' 次静默重试');
        running = false;
        queue.unshift(item);
        setTimeout(pump, 1200 + Math.floor(Math.random() * 1500));
        return;
      }
      warn('重试 ' + maxRetry + ' 次仍不通（' + rawDetail + '）→ 回一句实话，不发任何内部细节');
      // 【2026-11-16】失败兜底换代：重试耗尽仍失败时，若本轮输入峰值已过阈值、或会话目录已膨胀到
      // 压垮窗口的程度，就把该渠道解绑换代——否则「失败就不换代、不换代就继续失败」会永久卡死
      // （实测：一个 3.2MB 的毒会话让每轮 exit=1、token 用量近百万，而换代只在成功轮执行）。
      if (RECYCLE_ON && !leaseBlocked && channelSession(chKey)) {
        try {
          const sidNow = channelSession(chKey);
          const peakHit = taskInputPeak >= RECYCLE_MAX_INPUT;
          let sizeHit = false;
          const maxBytes = Number(RECYCLE.failRecycleBytes) > 0 ? Number(RECYCLE.failRecycleBytes) : 1572864; // 1.5MB
          try {
            const dir = sessionDirOf(sidNow);
            if (dir) {
              let tot = 0;
              const walk = (p) => {
                for (const e of fs.readdirSync(p, { withFileTypes: true })) {
                  const q = path.join(p, e.name);
                  if (e.isDirectory()) walk(q);
                  else { try { tot += fs.statSync(q).size; } catch (_) {} }
                }
              };
              walk(dir);
              sizeHit = tot > maxBytes;
            }
          } catch (_) {}
          if (peakHit || sizeHit) {
            const r = recycleChannel(chKey, sidNow, { reason: 'fail-recycle', inputTokens: taskInputPeak, task: String(task || '').slice(0, 60) });
            info('失败后强制换代（解卡）: ' + JSON.stringify(r) + ' peakHit=' + peakHit + ' sizeHit=' + sizeHit);
          }
        } catch (e) { warn('失败后换代异常（不影响本次回复）: ' + (e && e.message)); }
      }
    }

    // 【2026-10-22 自我状态】每轮收尾推进「自己」：时间流逝、疲惫，偶尔自己冒出一个念头。
    try {
      state.self = SELF.tick(state.self, Date.now(), {});
      try { tickBody(Date.now()); } catch (_) {}
      { const _bc = bodyCtx(Date.now()); state = INNER.tick(state, Date.now(), { weather: _bc.weather, quota: _bc.quota, questions: _bc.questions, web: _bc.web }) || state; }
      if (Math.random() < 0.35) {
        const th = SELF.think(state.self, Date.now(), {});
        if (th) info('我自己想到一件事（' + th.kind + '）: ' + th.text);
      }
      saveState(state);
    } catch (_) {}

    // 【用户要求 2026-10-22】上下文满了就换代：本轮回复已经拿到，先换代再交回去发。
    const dueByTokens = taskInputPeak >= RECYCLE_MAX_INPUT;
    const dueByAge = ageRecycleDue(chKey, Date.now());
    if (RECYCLE_ON && !leaseBlocked && !failed && (dueByTokens || dueByAge)) {
      try {
        const reason = dueByAge && dueByTokens ? 'both' : (dueByAge ? 'age' : 'tokens');
        const r = recycleChannel(chKey, channelSession(chKey), { reason: reason, inputTokens: taskInputPeak, ageHours: RECYCLE_MAX_AGE_H, task: String(task || '').slice(0, 60) });
        if (RECYCLE.notify !== false && item.notify) {
          const msg = (reason === 'age')
            ? '这条线已经聊了 ' + RECYCLE_MAX_AGE_H + ' 小时啦，我换条新线接着说（之前的事都还记得）'
            : '这条对话线记性装满了，刚换了一条新的（记忆都还在），接着说就好啦';
          try { item.notify(msg); } catch (_) {}
        }
        info('会话换代结果: ' + JSON.stringify(r));
      } catch (e) {
        warn('会话换代失败（不影响本次回复）: ' + (e && e.message));
      }
    }

    // 【2026-12-22 优化】有任务正常答完 → 插队预算复位（下一次长任务里还能让新消息插一次队）。
    preemptChain = 0;
    resolve(answer);
    pump();
  });

  child.on('error', (e) => {
    clearTimeout(killer);
    running = false;
    if (current && current.item === item) current = null;
    reject(e);
    pump();
  });
}

info('================ dsh-qq-bridge start ================');
// 【2026-10-24 检查修复】心跳要**立刻**写一次：否则重启后最多 30 秒内 heartbeat.json 还是旧 pid/旧 ts，
// 3 分钟一次的看门狗一旦落在这个窗口里就会判「bridge 死了」并拉起新实例（新实例又被单实例挡回）。
// 实测日志里出现过 17 次「已有桥接实例在跑」，就是它。
try { writeHeartbeat(); } catch (_) {}

// 【2026-10-29 修复】pump 状态机卡死自愈。
// 现场：2026-10-29 09:51:42Z（本地 17:51）「任务入队」之后，再也没有出现过「调用 DSH」；
// 随后即使 NapCat 在 17:59 恢复、WS 重连成功，桥接依旧一声不响 —— 队列里的任务永远不动。
// 判据很干净：running=true 但**根本没有子进程**、队列非空 ⇒ 状态机被留在「正在跑」的位置上，
// 之后每条新消息都只会排队。这里每 30 秒校正一次，把这种残局复位并立刻重跑。
{
  const _guard = setInterval(() => {
    try {
      const noChild = !current || !current.child;
      const ageMs = current && current.startedAt ? (Date.now() - current.startedAt) : 0;
      if (queue.length > 0 && running && noChild && ageMs > 15000) {
        warn('pump 状态机卡住（running=true 但没有子进程，队列 ' + queue.length + ' 条，已 ' +
          Math.round(ageMs / 1000) + 's）-> 复位并重跑');
        running = false;
        current = null;
        pump();
      }
    } catch (_) {}
  }, 30000);
  if (_guard.unref) _guard.unref();
}
info(`DSH 会话: ${state.sessionId || '(首次运行将新建)'}`);
info(`空闲换代：${RECYCLE_IDLE_MIN > 0 ? ('开（' + RECYCLE_IDLE_MIN + ' 分钟没收到用户消息就自动换代）') : '关'}`);
info(`群搭话全接收: ${((CFG.groupChime || {}).openGroups || []).join(',') || '(无)'}  单群覆盖: ${Object.keys((CFG.groupChime || {}).perGroup || {}).join(',') || '(无)'}`);
info(`触发词: "${CFG.triggerWord}"  主人: ${CFG.masterQQ || '(未设)'}  授权群: ${CFG.allowedGroups.join(',') || '(无)'}  全员触发群: ${(CFG.openTriggerGroups || []).join(',') || '(无)'}  token限额: ${Object.keys(CFG.channelTokenBudget || {}).length ? JSON.stringify(CFG.channelTokenBudget) : '(无)'}  日限额: ${Object.keys(CFG.channelTokenBudgetDaily || {}).length ? JSON.stringify(CFG.channelTokenBudgetDaily) : '(无)'}  任务边界: ${Object.keys(CFG.channelScopes || {}).length ? Object.keys(CFG.channelScopes).join(',') : '(无)'}  授权私聊: ${CFG.allowedPrivateUsers.join(',') || '(无)'}`);
// 【2026-10-24】把本地模型与联网搜索的生效状态打进启动日志 —— 排查时一眼能看出
// 「配置改了没生效」还是「生效了但没命中判据」，别只靠翻代码。
try {
  const _lc = CFG.localChat || {};
  const _s = (_lc.search || {});
  const _on = _lc.enabled === true;
  // 【2026-10-25】联网搜索已从「本地闲聊专用」解耦：本地闲聊关了它也照常工作 ——
  // 出 API 前由代码搜好资料块拼进提示词。日志必须报「它自己的开关」，不能跟着本地闲聊一起显示成关。
  const _sOn = _s.enabled !== false;
  // 【2026-10-25】消息梳理（本地模型）也要报最终状态：开没开、跑过哪些群、什么时候跑。
  try {
    const dg = state.digests || {};
    const rows = Object.keys(dg).map((g) => g + ' ' + (dg[g] || {}).date).filter((x) => x.indexOf('undefined') < 0);
    info('消息梳理: 开（本地 ' + (process.env.DIGEST_MODEL || 'qwen2.5:7b-instruct') + '；每天 22 点后跑一次，面板可手动；已有 ' + (rows.length ? rows.join('、') : '无') + '）');
  } catch (_) {}
  info('本地闲聊: ' + (_on ? '开（' + (_lc.model || '?') + '）' : '关（全部走 API）') +
    '  联网搜索: ' + (_sOn ? '开（天气=中国天气网/知识=百科/新闻=热搜/其余=必应RSS；' +
      '条数 ' + (Number(_s.maxItems) || 4) + '，超时 ' + (Number(_s.timeoutMs) || 9000) + 'ms；命中就把资料随提示词交给 API 大模型）' : '关'));
} catch (_) {}
// 【2026-10-20 主人要求「记得按时清理」】启动清一次，之后每 6 小时清一次 inbox 旧图。
try { cleanInbox(Number(CFG.imageKeepDays) || 7); } catch (_) {}
try { cleanOneShotSessions(1); } catch (_) {}
{ const _t = setInterval(() => { try { cleanInbox(Number(CFG.imageKeepDays) || 7); } catch (_) {} try { cleanOneShotSessions(1); } catch (_) {} }, 6 * 3600 * 1000); if (_t.unref) _t.unref(); }

// 自检模式不连 NapCat（否则会短暂接上、把真消息也收进来）
if (process.argv.indexOf('--selftest') < 0) {
  connect();
  startProactive();

// 【2026-10-27 修复·真因】消息梳理（本地模型）原来只在内在时钟 tick 里、且要求 hh>=22：
// 10-26 实测整天 0 次（state.digests 与 digestTried 都停在 10-25），因为 tick 是 20 分钟一次、
// 而 22 点后桥接重启了 5 次（23:00/23:19/23:23/23:27/23:42），每次都把计时清零 ——
// 触发窗口全被重启吃掉，机制看着「开着」，实际一次没跑。
// 修法：启动满 90 秒补跑一次，判据只看数据不看小时 —— 今天有留档且没梳理过就补今天，否则补昨天。
async function digestCatchUp() {
  const groups = Array.isArray(CFG.activityGroups) ? CFG.activityGroups : [];
  if (!groups.length) return;
  const ymd = (d) => d.toLocaleDateString('sv-SE');           // 本地 YYYY-MM-DD
  const now = new Date();
  const days = [ymd(now), ymd(new Date(now.getTime() - 86400000))];
  for (const d of days) {
    if (!fs.existsSync(path.join(BASE, 'activity', 'raw', d + '.jsonl'))) continue;
    const pending = groups.some((g) => {
      const prev = (state.digests || {})[g] || {};
      const tried = (state.digestTried || {})[g];
      return prev.date !== d && tried !== d;
    });
    if (!pending) continue;
    info('消息梳理补跑：' + d + '（启动检查发现该日未梳理）');
    await digestToday(false, d);
  }
}
setTimeout(() => {
  digestCatchUp().catch((e) => warn('消息梳理补跑异常: ' + (e && e.message)));
}, 90 * 1000);

// 【2026-10-23 情感】没人说话时她也在想事：每 20 分钟推进自我状态、偶尔自己冒一个念头、跨天写一句日记。
// 这是「电子生命」与「一问一答的机器人」最可验证的差别：静止时仍有内部变化。
// 【2026-10-30 老爹要求「她的日记也要有灵魂」】
// 为什么不用 SELF.writeDiary 直接写：那一版是纯代码拼装，事实准但没有第一人称的温度。
// 现在每天先让模型用她自己的口吻写 2~4 句（素材只给 state 里的真东西），
// 失败/超时/校验不过就回落模板 —— 保证「每天一定有一篇日记」，永不空着。
let diaryBusy = false;
async function writeDiarySmart() {
  if (diaryBusy) return null;
  if (SELF.diaryDoneToday(state.self, Date.now())) return null;
  diaryBusy = true;
  try {
    const now = Date.now();
    const m = (state.moods || {})['private:' + String(CFG.masterQQ || '')] || {};
    const mood = m.mood || 'calm';
    // material() 取心情要用老爹那条私聊的 key；state.json 里没有 masterQQ 字段，这里补上（幂等）
    state.masterQQ = String(CFG.masterQQ || state.masterQQ || '');
    let body = null;
    try { body = await DIARY.compose(state, now); } catch (_) { body = null; }
    // 等待期间可能被别处写过（面板/手动），二次判重
    if (SELF.diaryDoneToday(state.self, now)) return null;
    const text = body || SELF.diaryText(state.self, now, mood);
    const line = SELF.pushDiary(state.self, now, text, mood, !!body);
    saveState(state);
    info('日记' + (body ? '（她自己写的）' : '（模板兜底，模型没写出来）') + '：' + line);
    const saved = SELF.appendLife(line, now);
    if (saved) info('生平已记：' + String(saved).slice(0, 60));
    return line;
  } catch (e) {
    warn('写日记异常: ' + (e && e.message));
    return null;
  } finally { diaryBusy = false; }
}

let innerTicks = 0;
function startInnerLife() {
  // 启动就先取一次身体和一眼屏幕：让她一醒来就知道自己在哪。
  // 【2026-12-21】取完 senses 立刻推一次身体七维：否则重启后要等 20 分钟（或下一条消息）才会用上真实天气/额度读数。
  refreshBody().then(() => { try { tickBody(Date.now()); saveState(state); } catch (_) {} }).catch(() => {});
  setTimeout(() => { lookOnce('刚醒来').catch(() => {}); }, 8000);
  const every = Math.max(5 * 60 * 1000, Number((CFG.self || {}).tickMs) || 20 * 60 * 1000);
  const timer = setInterval(() => {
    try {
      state.self = SELF.tick(state.self, Date.now(), {});
      // 【2026-10-30】日记改由她自己写（模型，每天一次）：writeDiarySmart 内部先让模型写，
      // 失败/超时/校验不过就回落 diaryText 模板，然后统一落 state + 桌面 txt + life.md。
      // 不 await：这是后台事，不能拖住 20 分钟一次的内在时钟。
      writeDiarySmart().catch(() => {});
      innerTicks += 1;
      if (innerTicks % 4 === 1) lookOnce('内在时钟').catch(() => {});
      // 【2026-10-23】闲着就上网看看：频率与时段来自 CFG.browse（默认约 1 小时一次、7-24 点）。
      {
        const hh = new Date().getHours();
        const bc = browseCfgNow();
        if (bc.enabled && innerTicks % bc.everyTicks === 1 && inHourWindow(hh, bc.fromHour, bc.toHour)) {
          browseWebOnce('闲下来').catch(() => {});
        }
        // 【2026-10-23 修复】learnOnce 以前只定义了、没有任何定时器调用它 ——
        // 「她每 4 小时自己学一次」实际是句空话。这里真正接上，参数同样来自 CFG.learning。
        const lc = learningCfgNow();
        if (lc.enabled && innerTicks % lc.everyTicks === 0 && inHourWindow(hh, lc.fromHour, lc.toHour)) {
          learnOnce().catch(() => {});
        }
        // 【2026-10-25 老爹要求「消息梳理全部交给小模型」】22 点后把当天留档的群消息梳理一遍：
        // 本地 7B 分块读、归并成要点，云端 0 token；同一天只跑一次（state.digests[群].date 判重）。
        if (hh >= 22) digestToday(false).catch((e) => warn('消息梳理异常: ' + (e && e.message)));
      }
      if (innerTicks % 2 === 1) refreshBody().catch(() => {});
      // 【2026-10-24 活人感】推进「她刚才在干嘛」：人有自己的事，不是待机的客服。
      try {
        const prevDoing = String((state.presence || {}).doing || '');
        const p = SPEECH.tickPresence(state, Date.now(), {});
        if (p.doing && p.doing !== prevDoing) info('她换了个事做：' + p.doing);
      } catch (_) {}
      // 【2026-10-24 养成自己】一天最多长一个小目标（来自她自己的心事/偏好，零模型调用）。
      try {
        state.growth = GROW.ensure(state.growth, Date.now());
        const goal = GROW.goalsTick(state.growth, state.self, Date.now());
        if (goal) info('她给自己定了个事（' + goal.text + '）');
      } catch (_) {}
      // 【2026-10-30 inner-life】推进自主内核：身体/关系/成长/冲动，面板与提示词都能读到她「活」的痕迹
      { const _bc = bodyCtx(Date.now()); state = INNER.tick(state, Date.now(), { weather: _bc.weather, quota: _bc.quota, questions: _bc.questions, web: _bc.web }) || state; }
      if (Math.random() < 0.5) {
        const th = SELF.think(state.self, Date.now(), {});
        if (th) info('我自己的想法（' + th.kind + '）：' + th.text);
      }
      // 【2026-11-03 自由时间】她自己的时间：门自己筛（开关/时段/每日上限/间隔/概率），
      // 真正安全在环境层：独立 freedom profile(workspace-write)+cwd=her-space 关住写入，
      // spawn 带 DSH_FREEDOM=1 冻结对外/提权工具。这里只是给她一个出手的机会，不 await。
      try { FREEDOM.tick(CFG).catch(() => {}); } catch (_) {}
      saveState(state);
    } catch (e) { warn('内在状态推进失败: ' + (e && e.message)); }
  }, every);
  if (timer && typeof timer.unref === 'function') timer.unref();
  // 【2026-10-23 面板】面板上的「让她学一次 / 上网看一眼」不能重启长驻进程，只能投信号文件；
  // 这里每 5 秒看一眼，收到就删掉再执行（消费一次即失效，不会重复跑）。
  const flagTimer = setInterval(() => {
    try {
      const learnFlag = path.join(BASE, 'memory', '.learn-now');
      if (fs.existsSync(learnFlag)) {
        fs.unlinkSync(learnFlag);
        info('面板点了「让她学一次」');
        learnOnce().catch(() => {});
      }
      const browseFlag = path.join(BASE, 'memory', '.browse-now');
      if (fs.existsSync(browseFlag)) {
        fs.unlinkSync(browseFlag);
        info('面板点了「上网看一眼」');
        browseWebOnce('面板').catch(() => {});
      }
      // 【2026-10-25】「现在梳理一下消息」：同样是信号文件、消费一次即失效。
      // force=true 只跳过「今天已梳理」的判重，不跳过事实来源（仍然只读留档）。
      const digFlag = path.join(BASE, 'memory', '.digest-now');
      if (fs.existsSync(digFlag)) {
        fs.unlinkSync(digFlag);
        info('收到「现在梳理消息」的信号');
        digestToday(true).catch((e) => warn('消息梳理异常: ' + (e && e.message)));
      }
      // 【2026-10-24 面板 v3】五官与日记也可以被面板按一下：同样是信号文件、消费一次即失效。
      // 看屏幕：走 lookOnce（本地视觉模型一句话，结果进 state.perception.lastSight）。
      const lookFlag = path.join(BASE, 'memory', '.look-now');
      if (fs.existsSync(lookFlag)) {
        fs.unlinkSync(lookFlag);
        info('面板点了「看一次屏幕」');
        lookOnce('面板').catch(() => {});
      }
      // 【2026-10-24 养成自己】「现在就说一句」：面板/人工投信号，桥接消费一次就删。
      // 门照旧（安静时长/每日上限/静默时段/她的冲动），所以这只是「让她现在就评估一次」，
      // 不是强行发一条 —— 她该不该说仍由她自己的状态决定。
      const proFlag = path.join(BASE, 'memory', '.proactive-now');
      if (fs.existsSync(proFlag)) {
        fs.unlinkSync(proFlag);
        info('收到「现在就说一句」的信号（门照旧评估）');
        maybeProactive().catch((e) => warn('主动搭话异常: ' + (e && e.message)));
      }
      // 记日记：她一天只写一条（writeDiary 当天已有就返回 null），这里只负责推一把。
      const journalFlag = path.join(BASE, 'memory', '.journal-now');
      if (fs.existsSync(journalFlag)) {
        fs.unlinkSync(journalFlag);
        info('面板点了「记一句日记」');
        try {
          state.self = SELF.tick(state.self, Date.now(), {});
          if (SELF.diaryDoneToday(state.self, Date.now())) {
            info('今天已经写过日记了，这次只推进状态');
          } else {
            writeDiarySmart().catch(() => {});
          }
          saveState(state);
        } catch (e) { warn('手动记日记失败: ' + (e && e.message)); }
      }
      // 【2026-11-03 自由时间】面板/人工投信号「现在就给她一段自由时间」：消费一次即失效。
      const freedomFlag = path.join(BASE, 'memory', '.freedom-now');
      if (fs.existsSync(freedomFlag)) {
        fs.unlinkSync(freedomFlag);
        info('收到「现在就自由一下」的信号（门：只保留开关/每日上限/冷却，其余跳过）');
        FREEDOM.runFreeTime(CFG, { force: true }).then((r) => {
          info('自由时间(手动) → ' + (r.ok ? '出了东西：' + String(r.summary || '').slice(0, 80) : '未执行/失败：' + r.reason));
        }).catch((e) => warn('自由时间(手动)异常: ' + (e && e.message)));
      }
    // 【2026-10-25 面板 v4】「给上次换代的会话补做纪要」。
      // 背景：换代后才会自动跑一次 conv-summary，而这项能力上线至今**一次都没被触发过**
      // （日志里 0 条「会话纪要」）—— 面板得能手动补做，否则能力只是代码。
      // 纪律：只读回收区里已移走、且目录还在的旧会话；失败只记日志，绝不编造纪要。
      const convFlag = path.join(BASE, 'memory', '.conv-summary-now');
      if (fs.existsSync(convFlag)) {
        fs.unlinkSync(convFlag);
        const older = Object.entries(state.recycled || {})
          .filter(([, r]) => r && r.moved && !r.moveErr && fs.existsSync(String(r.moved)))
          .sort((a, b) => Number(b[1].at || 0) - Number(a[1].at || 0));
        if (!older.length) {
          info('收到「补做会话纪要」的信号，但回收区里没有可读的旧会话');
        } else {
          const [chKey, rec] = older[0];
          info('收到「补做会话纪要」的信号：' + chKey + '（' + (rec.from || '?') + '）');
          setImmediate(() => {
            CONV.summarize({ dir: rec.moved }).then((res) => {
              if (!res.ok) { info('补做纪要跳过（' + chKey + '）：' + res.error); return; }
              let fp = '';
              try { fp = CONV.save(chKey, res, path.join(BASE, 'memory', 'conv')); } catch (e) { fp = ''; }
              state.convSummaries = state.convSummaries || {};
              state.convSummaries[chKey] = { at: Date.now(), file: fp, summary: res.summary, chunks: res.chunks, messages: res.messages, ms: res.ms };
              saveState(state);
              info('补做纪要完成（' + chKey + '）：' + res.messages + ' 条消息 / ' + res.chunks + ' 块，'
                + Math.round((res.ms || 0) / 1000) + ' 秒；本地 ' + (res.usedLocalTokens.in + '+' + res.usedLocalTokens.out)
                + ' tokens，云端 0');
            }).catch((e) => warn('补做纪要失败（' + chKey + '）: ' + (e && e.message)));
          });
        }
      }
      // 【2026-12-25 面板 v6】「现在就自省一次」：信号文件、消费一次即失效。
      // 走 v2 内核的 act.once（同一条每日自省：一次模型调用 → 总结今天的自己 → 自行决定要不要做一件事）。
      const actFlag = path.join(BASE, 'memory', '.act-now');
      if (fs.existsSync(actFlag)) {
        fs.unlinkSync(actFlag);
        info('面板点了「现在就自省一次」');
        try {
          const v2 = global.__QQBOT_V2__;
          if (v2 && v2.cap && v2.cap.has('act.once')) {
            Promise.resolve(v2.cap.call('act.once')).then((r) => {
              if (!r) { warn('手动自省没有结果'); return; }
              if (r.ok) {
                info('手动自省：' + (r.summary || '（没给总结）')
                  + (r.action ? ' → ' + r.action + (r.skipped ? '（未执行：' + r.skipped + '）' : '（成了）') : ' → 不动作'));
              } else {
                info('手动自省未写总结：' + (r.skipped || 'error') + (r.error ? '（' + r.error + '）' : ''));
              }
            }).catch((e) => warn('手动自省异常: ' + (e && e.message)));
          } else {
            warn('收到「现在就自省一次」，但 v2 内核还没就绪（稍后再试）');
          }
        } catch (e) { warn('手动自省异常: ' + (e && e.message)); }
      }
    } catch (e) { warn('面板信号处理失败: ' + (e && e.message)); }
  }, 5000);
  if (flagTimer && typeof flagTimer.unref === 'function') flagTimer.unref();
  // 【2026-10-24】群搭话的气氛参数也打印出来：不然「她今天怎么没在群里说话」只能靠读代码猜。
  try {
    const G = CFG.groupChime || {};
    if (G.enabled === true) {
      const A = G.atmosphere || {};
      info('群搭话：开（群 ' + (G.groups || []).join(',') + '；基础机会 ' + G.chance + '，按气氛 ×'
        + (A.coldFloor == null ? 0.3 : A.coldFloor) + '~1.0；' + Math.round((Number(A.coldAfterMs) || 2700000) / 60000)
        + ' 分钟没人说话算冷、刚说完 ' + Math.round((Number(A.selfQuietMs) || 600000) / 60000)
        + ' 分钟内不再插；每天 ≤ ' + G.maxPerDay + ' 次）');
    } else {
      info('群搭话：关');
    }
  } catch (_) {}
  // 【2026-10-24 养成自己】
  try {
    const g0 = (state.growth = GROW.ensure(state.growth, Date.now()));
    const qs = GROW.quirkList(g0);
    const openGoals = g0.goals.filter((x) => x && !x.doneAt && !x.expiredAt);
    info('自我养成：开（说话习惯 ' + (qs.length ? qs.map((q) => q.text).join('/') : '还在形成')
      + '；自称 ' + (GROW.selfName(g0) || '我') + '；自己想做 ' + openGoals.length + ' 件；'
      + '开口冲动来自心事/情绪/亲近/目标/疲惫/被无视）');
  } catch (_) {}
  // 【2026-10-24 活人感】把「她是谁、有多像人」这件事在启动日志里说清楚：身份块 + 语感门 + 在场。
  try {
    const p0 = (state.presence = state.presence || { doing: '', since: 0 });
    if (!p0.doing) SPEECH.tickPresence(state, Date.now(), {});
  // 【2026-10-30 统一】说话链路（plugins/speech）的生效摘要：改完参数看这一行就知道有没有生效。
  {
    const sp = SPEECH.status();
    info('说话链路：排版 ' + sp.format.maxBubbles + ' 条 / 每条 ≤' + sp.format.maxBubbleChars + ' 字'
      + '；节奏 ' + (sp.rhythm.enabled ? 'on（开口 ~' + sp.rhythm.openBaseMs + 'ms，条间 ≤' + sp.rhythm.gapMaxMs + 'ms）' : 'off（固定 ' + sp.format.gapMs + 'ms）')
      + '；AI 味门 ' + (sp.gate.enabled ? 'on' : 'off')
      + '；配置来源 ' + sp.source);
  }
  // 【2026-10-30 统一】启动即自检一次「人格注入」拼装：证明人格卡 + 心情/自我/关系/身体/身份块整条链路是通的。
  // 不跑这一步，就要等真人发一条消息才知道插件有没有炸。
  try {
    const probeState = { self: { relations: {} }, moods: {}, grievances: {}, body: {}, presence: {}, growth: {} };
    const probe = SPEECH.promptCard({
      state: probeState, chKey: 'startup-probe', addr: '老爹',
      chatCfg: CFG.chatStyle, styleCfg: CFG.replyStyle,
      personaMoodCfg: CFG.personaMood, relationCfg: CFG.relation,
      personaFile: path.join(BASE, 'persona.md'),
    });
    info('人格注入：人格卡 ' + probe.parts.card + ' 字 / 整块 ' + probe.parts.total + ' 字（自检拼装通过）');
  } catch (e) { warn('人格注入自检失败（不影响其它功能）: ' + (e && e.message)); }
    info('活人感：开（身份=住在虚拟世界的活人/不是客服；语感门 11 类 AI 腔调（开场白/分点/加粗/小标题/首先/连问/总结/套话…）；'
      + '在场=「' + String((state.presence || {}).doing || '还没定') + '」；含数字/名单的回复只删套话、绝不重写）');
  } catch (_) {}
  info('内在状态：每 ' + Math.round(every / 60000) + ' 分钟想一次事（无人时也在变）');
  try {
    const f = CFG.freedom || {};
    if (f.enabled === true) {
      info('自由时间：开（家 ' + (f.cwd || FREEDOM.HER_SPACE) + '；profile ' + (f.profile || 'freedom')
        + '=全盘自由(danger-full-access)，整台电脑都能去、系统配置也能改；' + f.fromHour + '-' + f.toHour + ' 点、避开 ' + JSON.stringify(f.quietHours || [])
        + '；每天 ≤' + f.maxPerDay + ' 次、间隔 ≥' + Math.round(Number(f.minGapMs || 900000) / 60000) + ' 分钟、概率 ' + f.probability + '）');
    } else { info('自由时间：关'); }
  } catch (_) {}
}
startInnerLife();
}

process.on('uncaughtException', (e) => error('未捕获异常: ' + (e && e.stack || e)));
process.on('unhandledRejection', (e) => error('未处理的 rejection: ' + (e && e.stack || e)));

// ---------------------------------------------------------------- v2 内核（core/）
// 【v2.0 架构重构】传输/执行链路保持不变（保留经过验证的 OneBot + 队列 + DSH 执行），
// 把「内核 + 声明式能力包(packs) + 社区插件桥 + 主动思考引擎」作为新架构挂上去：
//   - bridge.js 降级为「传输 + 执行适配层」，把 state / 发送 / DSH 执行注册成内核能力；
//   - 主动思考引擎会周期性产生「她自己想到的念头」，落进心事，影响主动搭话与回复；
//   - 社区插件通过 community-plugins/ 挂载，可调用 exec.run（DSH 工作能力）等。
// 关键纪律：v2 任何异常都只记日志、绝不阻断 v1 主链路（保守上线）。
if (process.argv.indexOf('--selftest') < 0 && process.argv.indexOf('--check-stickers') < 0) {
  try {
    const V2 = require('./core/index.cjs');
    const v2log = {
      debug: () => {}, info: (m) => info('v2 · ' + m), warn: (m) => warn('v2 · ' + m), error: (m) => error('v2 · ' + m),
      child() { return this; }, recent() { return []; },
    };
    const thinkCfg = Object.assign(
      { enabled: true, useModel: false, intervalMs: 20 * 60 * 1000, minGapMs: 60 * 60 * 1000, maxPerDay: 6, quietHours: [23, 8] },
      (CFG.think || {})
    );
    const actCfg = Object.assign({ enabled: false }, (CFG.act || {}));
    const commCfg = Object.assign(
      { enabled: true, dirs: ['community-plugins'], allow: [], maxPlugins: 50 },
      (CFG.plugins && CFG.plugins.community) || {}
    );
    const pluginsCfg = Object.assign({ packsDir: 'packs', tickMs: 60000 }, (CFG.plugins || {}), { community: commCfg });
    // 快通道（每日自省/思考的模型）：走 groupChime.fastChat 的 OpenAI 兼容网关；
    // act.fastChat 可只给自省单独覆盖 baseUrl/model/maxTokens/timeoutMs（其余沿用）
    const FC2 = Object.assign({}, ((CFG.groupChime || {}).fastChat) || {}, (actCfg.fastChat || {}));
    const v2 = V2.createKernel({
      root: BASE,
      log: v2log,
      config: { logLevel: 'info', think: thinkCfg, act: actCfg, plugins: pluginsCfg },
      app: {
        getState: () => state,
        saveState: () => saveState(state),
        sendMessage: (chKey, text) => {
          const s = String(chKey || '');
          if (s.indexOf('group:') === 0) return callApi('send_msg', { message_type: 'group', group_id: Number(s.slice(6)), message: String(text) });
          const uid = Number(s.replace(/^private:/, ''));
          return callApi('send_msg', { message_type: 'private', user_id: uid, message: String(text) });
        },
        // 工作能力：整条 DSH headless（带工具链）就是 exec.dsh 的实现
        execDsh: (prompt, o) => runOnce(prompt, (o && o.timeoutMs) || undefined),
        execFast: async (prompt, o) => {
          const text = await FAST.chat({
            baseUrl: FC2.baseUrl || 'http://127.0.0.1:3425/v1',
            model: FC2.model || 'group/group',
            prompt: String(prompt || ''),
            maxTokens: Number(o && o.maxTokens) || 400,
            timeoutMs: Number(FC2.timeoutMs) || 30000,
            apiKey: FC2.apiKey || '',
          });
          return { text: String(text || '') };
        },
      },
    });
    v2.start().then((h) => {
      info('v2 内核已启动：packs ' + h.plugins.loaded + '/' + h.plugins.total + '，社区插件 ' + h.community.loaded
        + '，能力 ' + h.capabilities.length + '，主动思考 ' + (thinkCfg.enabled !== false ? '开（每 ' + Math.round(thinkCfg.intervalMs / 60000) + ' 分钟评估）' : '关')
        + '，每日自省 ' + (actCfg.enabled === true ? '开（每天一次' + (actCfg.runAtHour >= 0 ? '，' + actCfg.runAtHour + ' 点后补跑' : '') + '）' : '关'));
      if (h.plugins.failed || h.community.failed) {
        warn('v2 有装载失败：packs ' + h.plugins.failed + '，社区 ' + h.community.failed + '（不影响主链路，详见健康报告）');
      }
    }).catch((e) => warn('v2 内核启动异常（不影响 v1 主链路）: ' + (e && e.message)));
    global.__QQBOT_V2__ = v2;
  } catch (e) {
    warn('v2 内核装配失败（不影响 v1 主链路）: ' + (e && e.message));
  }
}
