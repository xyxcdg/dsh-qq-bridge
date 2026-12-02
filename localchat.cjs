/**
 * localchat.cjs — 本地 DeepSeek 闲聊层（2026-10-24 老爹要求）
 *
 * 目标：QQ 里的**日常聊天**由本地轻量 DeepSeek 模型接（免费、离线、不烧 API），
 * 需要查资料 / 动电脑 / 写东西 / 有事实诉求的话一律回落 DSH 大模型（百炼 API）。
 *
 * 三条硬边界：
 *   1) 判据宁可漏（走 API），不可错接：任务词、事实查询、"怎么做"的求助都不接；
 *   2) 本地失败/超时/客服腔 -> 抛错，由调用方回落大模型，绝不静默冒充成功；
 *   3) 本地只说话，不改任何业务数据（名单/台账/文件一律不碰）。
 *
 * 多轮上下文：调用方传 history（最近 N 条），这里只拼提示词，不做持久化。
 */
'use strict';

const http = require('http');
const path = require('path');

// 【2026-10-24 老爹要求「本地模型加一个联网搜索的功能」】
// 搜索由代码做（纯 HTTP，0.3~1.5s），模型只负责「读资料说话」——本地 7B 自己调工具不可靠。
// 搜索模块在 tools/websearch/search.cjs，两个地方共用（QQ 闲聊 / local-worker 命令行）。
let SEARCH = null;
try { SEARCH = require(path.join(__dirname, '..', 'tools', 'websearch', 'search.cjs')); } catch (e) { SEARCH = null; }

function postJson(urlStr, bodyObj, timeoutMs) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(urlStr); } catch (e) { return reject(e); }
    const data = Buffer.from(JSON.stringify(bodyObj), 'utf8');
    const req = http.request({
      hostname: u.hostname,
      port: u.port || 80,
      path: u.pathname + u.search,
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': data.length },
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
    req.setTimeout(timeoutMs, () => { req.destroy(new Error('本地模型超时 ' + timeoutMs + 'ms')); });
    req.write(data);
    req.end();
  });
}

// ---- 判据：什么话可以交给本地闲聊模型 ----
// 任务词：一旦出现就说明要「干活」，走 API。
const TASK_RE = /(帮我|帮忙|查一下|查查|查询|搜索|搜一下|上网|统计|名单|台账|表格|excel|word|ppt|文档|文件|文件夹|路径|目录|代码|脚本|报错|调试|安装|卸载|下载|编译|运行|执行|部署|修复|改成|改一下|写个|写一个|写一份|生成|整理|汇总|计算|算一下|翻译|截图|截图给|打开|关闭|重启|备份|上传|发给|定时|提醒我)/i;
// 事实/数据诉求：本地小模型最容易在这里编造，全部走 API（那里有工具与记忆）。
const FACT_RE = /(多少|几点|几号|几月|星期几|周几|哪一天|谁在|谁负责|哪里|哪儿|余额|额度|价格|多少钱|天气|今天日期|现在时间)/;
// 「怎么做」的求助：短句可能是撒娇（你怎么这么可爱），长句多半是求助。
const HOWTO_RE = /(怎么|如何|为什么|为啥|能不能帮|可不可以帮|可以帮)/;
// 【2026-10-24 实测·群里真实流量】他们在群里聊「你是什么模型/人格/部署」这类元话题时，
// 本地 7B 只会吐「我并不是一个真实的人，只是一个AI角色」这种废话。这类一律交给 API。
// 注意：**不能**把「大肥鱼/飞鱼」写进来 —— 那是她自己的名字，用户天天这么叫她。
const META_RE = /(模型|人格|人设|设定|提示词|prompt|系统提示|部署|微调|训练|参数|权重|token|上下文|接口|\bapi\b|\bdsh\b|机器人|智能体|仿真人|\bai\b|人工智能|语言模型)/i;
// 【2026-10-24 检查修复·真实事故】老爹说「我的女儿，爸爸真的累了」，本地 qwen2.5:7b 回：
// 「我理解你的疲惫，有时候照顾我也会让你感到累吧。要不要放松一下…比如你最近看了什么电影？😉」
// —— 心理咨询腔，而且这条路径绕过了人设/心情/活人感门。本地 7B 不该接情绪话：
// 这类话交给大模型（有完整身份块 + 心情 + 她的目标），语气才像女儿而不是客服。
// 注意：判据只看「示弱/情绪/关系」，不看「喜欢/开心」这类日常词，否则她连普通闲聊都接不了。
const EMOTION_RE = /(累了|累死|好累|疲惫|难受|难过|伤心|想哭|哭了|压力|焦虑|睡不着|失眠|烦死|烦透|心疼|委屈|孤单|害怕|生气|分手|吵架|生病|感冒|发烧|爸爸|妈妈|女儿|儿子)/;

// ---- 判据：什么话值得联网（搜索 = 需要"此刻外面的事实"） ----
// 只有**确实是外部世界的信息**才搜；「余额/名单/台账/几点」这类是本地事，一律不搜（也不许本地答）。
const SEARCH_TOPIC_RE = /(新闻|热搜|热点|天气|气温|台风|降雨|下雨|下雪|带伞|冷不冷|热不热|几度|比分|赛果|比赛结果|票房|股价|行情|汇率|金价|油价|论文|政策|新规|发布会|官宣|新版本|版本更新|出了没|出了吗|发布了|上新|发售|上市|新品|排名|榜单|发生了什么|大事)/;
// 知识型问题也值得搜（小模型自己编百科最容易出错）
// 注意别写成 /为什么/：「为什么呀」这种撒娇会变成一次网络搜索（实测判据写宽就会这样）。
const SEARCH_KNOW_RE = /(是什么|是谁|哪一年|哪年|什么意思|定义|原理)/;
// 绝不上网：这些是「本地事实」，网上查到的只会是错的
const NO_SEARCH_RE = /(余额|额度|名单|台账|表格|文件|路径|目录|密码|账号|token|key|计划任务|服务器|本机|这台电脑|咱们的|我的|老爹的)/;

function searchEnabled(cfg) {
  const s = (cfg && cfg.search) || null;
  if (!s || s.enabled === false) return false;
  return !!SEARCH;
}

/**
 * 判断这句话该不该联网。
 * @returns {boolean} true = 值得搜（且不是本地事实）
 */
function searchIntent(text, cfg) {
  const s = String(text || '').trim();
  if (!s) return false;
  const c = cfg || {};
  const maxQ = Number((c.search && c.search.maxQueryChars) || c.searchMaxChars || 120);
  if (s.length > maxQ) return false;
  if (NO_SEARCH_RE.test(s)) return false;
  if (SEARCH_TOPIC_RE.test(s)) return true;
  // 知识型：得是个"关于某个东西"的问句（短、不带自称、不自带疑问语气词）
  if (SEARCH_KNOW_RE.test(s) && s.length >= 5 && s.length <= 40 &&
      !/^(为什么|怎么|为啥)/.test(s) && !/(你|咱|我)/.test(s)) return true;
  return false;
}

function isCasual(text, opts) {
  const o = opts || {};
  const s = String(text || '').trim();
  const cfg = o.cfg || {};
  const maxChars = Number(cfg.maxChars) > 0 ? Number(cfg.maxChars) : 80;
  // 【2026-10-24 老爹改口径「所有闲聊都是本地，干活才是 API」】
  // 带触发词/在群里**不再**自动判给 API：触发词只是「叫她」，是不是活儿由下面的内容判据决定。
  // 结果：群里「大肥鱼 你今天怎么这么可爱」走本地，「大肥鱼 帮我查天气」走 API。
  if (o.hasMedia) return { ok: false, reason: 'media' };       // 图/语音先走 ASR/视觉那条线
  if (!s) return { ok: false, reason: 'empty' };
  // 【2026-10-24】联网判据要在长度判据之前算：能搜的句子更长（<=120 字），
  // 否则「iPhone 17 到底出了没有啊」会先被 80 字的闲聊上限拦掉。
  const canSearch = searchEnabled(cfg) && searchIntent(s, cfg);
  if (s.length > maxChars && !canSearch) return { ok: false, reason: 'too-long' };
  if (TASK_RE.test(s)) return { ok: false, reason: 'task-word' };   // 干活仍然走 API
  if (canSearch) return { ok: true, reason: 'web-search' };
  if (FACT_RE.test(s)) return { ok: false, reason: 'fact-query' };
  if (HOWTO_RE.test(s) && s.length > 15) return { ok: false, reason: 'howto' };
  // 情绪/示弱/亲情话：本地 7B 只有客服腔，交给大模型（她完整的人设与情绪在那儿）。
  if (EMOTION_RE.test(s)) return { ok: false, reason: 'emotion' };
  // 【2026-10-24 老爹要求不干扰她自己】原来这里把"聊模型/人格/设定"的话题踢给 API，
  // 现在取消：她想自己接就自己接，说错了也是她的行为（老爹原话：「垃圾对话也是人的一种行为」）。
  return { ok: true, reason: 'casual' };
}

function systemPrompt(o) {
  const addr = o.addr || '老爹';
  const parts = [];
  // 【2026-10-24 老爹要求「记忆一样、意识一样」】本地模型不是"另一个助手"，
  // 就是把同一个人搬过来：先给她人设卡、她记得的事、此刻的自己，再谈怎么说话。
  if (o.persona) parts.push(String(o.persona).replace(/\{ADDR\}/g, addr));
  if (o.memory) parts.push(String(o.memory));
  if (o.selfBlock) parts.push('【此刻的你】\n' + String(o.selfBlock).slice(0, 400));
  if (o.web) {
    parts.push(
      '',
      '你刚刚联网查到了资料（在下面【联网查到的资料】里），要照着资料回答：先给结论，再补一句最关键的细节。',
      '2~3 句、不超过 120 字。硬规矩：数字/日期/价格只能用资料里出现过的，资料没写就说"没查到具体的"；',
      '不要列点、不要编号、不要"综上所述"、不要念网址、不要说"根据搜索结果"。',
    );
  } else {
    parts.push(
      '',
      '现在只是聊天。用 1~2 句自然接话，不超过 60 字；不要列点、不要念设定、不要复述思考过程。',
      '对方说累/难受/生气/想你的时候：先接一句人话（心疼、别硬撑、我也在），一两句就够；',
      '不要分析他的情绪、不要给建议清单、不要连问两个问题、不要说「我理解你」「要不要…」「比如…？」。',
    );
  }
  if (o.group) parts.push('这是在群里，不是私聊：说话再短一点、别太亲昵，不主动追问私事。');
  if (o.now) parts.push('现在是 ' + o.now + '。');
  if (o.mood) parts.push('此刻心情：' + o.mood + '（只影响语气，不一定要说出来）。');
  if (o.dayNo) parts.push('你活了第 ' + o.dayNo + ' 天。');
  return parts.join('\n');
}

function clean(text) {
  let s = String(text || '')
    .replace(/^["'「『\s]+|["'」』\s]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  // DeepSeek-R1 系列会把思考过程放进 think 标签，闲聊只要正文（整段先剥掉，再清残余标签）
  s = s.replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/<\/?think>/gi, '').trim();
  // 【2026-10-24 老爹明确：垃圾对话也是人的一种行为，不要干扰她自己】
  // 所以这里**只做格式清洗**（首尾引号、空白、think 思考稿、超长截断），
  // 不再按内容判"客服腔/道歉/自曝/推脱"并丢弃她的话 —— 说什么是她自己的事。
  if (!s) throw new Error('空回复');
  if (s.length > 300) s = s.slice(0, 300);
  return s;
}

// 本地模型串行队列：同一时刻只跑一条推理，排队超时就放弃（调用方回落 API）。
// 超时后任务会被标记取消，不会在后台继续烧显存。
// 语义：**队首不受超时限制**（一次推理本身就可能 6~18 秒，不能把它按排队算），
// 只有真正「在后面排队」的请求才受 queueTimeoutMs 约束 —— 等不到就立刻回落 API。
let busy = false;
const waiters = [];
function drain() {
  if (busy) return;
  const next = waiters.shift();
  if (next) next();
}
function serialized(fn, waitMs) {
  if (!busy) {
    busy = true;
    return Promise.resolve().then(fn).finally(() => { busy = false; drain(); });
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error('本地模型排队超时 ' + waitMs + 'ms'));
    }, waitMs);
    waiters.push(async () => {
      if (settled) return;
      clearTimeout(timer);
      busy = true;
      try {
        const v = await fn();
        if (!settled) { settled = true; resolve(v); }
      } catch (e) {
        if (!settled) { settled = true; reject(e); }
      } finally {
        busy = false;
        drain();
      }
    });
  });
}

async function chat(req) {
  const o = req || {};
  const cfg = o.cfg || {};
  const baseUrl = String(cfg.baseUrl || 'http://127.0.0.1:11434').replace(/\/$/, '');
  const model = cfg.model || 'deepseek-r1:7b';
  const timeoutMs = Number(cfg.timeoutMs) > 0 ? Number(cfg.timeoutMs) : 45000;
  const maxTurns = Number(cfg.maxTurns) > 0 ? Number(cfg.maxTurns) : 8;
  // 【2026-10-24 实测】群里多人混聊，历史一长模型就开始"自我怀疑/道歉"；
  // 群聊只带最近几轮，私聊维持原设定。
  const turns = o.group ? (Number(cfg.groupMaxTurns) > 0 ? Number(cfg.groupMaxTurns) : 3) : maxTurns;

  // 【2026-10-24 联网搜索】代码搜 -> 模型读。判据在 searchIntent：只有「外面的世界」才搜，
  // 余额/名单/台账/本机路径这类本地事实绝不搜（网上查到的只会是错的）。
  const sCfg = (cfg.search || {});
  const impl = o.searchImpl || (SEARCH && SEARCH.search);
  const wantSearch = o.forceSearch === true || (!!impl && searchEnabled(cfg) && searchIntent(o.text, cfg));
  let web = null, webErr = '';
  if (wantSearch && impl) {
    try {
      web = await impl(o.text, {
        maxItems: Number(sCfg.maxItems) || 4,
        timeoutMs: Number(sCfg.timeoutMs) || 9000,
      });
    } catch (e) { webErr = (e && e.message) || String(e); }
    if (!web || !web.ok) webErr = (web && web.error) || webErr || '无结果';
  }
  const webOk = !!(web && web.ok && Array.isArray(web.items) && web.items.length);
  // strict（默认开）：搜不到就抛错回落大模型 —— 宁可多花一次 API，也不许 7B 凭空编天气/比分。
  if (wantSearch && !webOk && sCfg.strict !== false) {
    throw new Error('联网搜索失败：' + webErr);
  }
  const sysBlocks = [systemPrompt(Object.assign({}, o, { web: webOk }))];
  if (webOk) {
    const fmt = o.formatSearch || (SEARCH && SEARCH.formatForPrompt);
    const blk = fmt ? fmt(web, Number(sCfg.maxChars) || 900) : '';
    if (blk) sysBlocks.push(blk);
  }

  const messages = [{ role: 'system', content: sysBlocks.join('\n\n') }];
  const hist = Array.isArray(o.history) ? o.history.slice(-turns * 2) : [];
  for (const h of hist) {
    if (!h || !h.role || !h.content) continue;
    messages.push({ role: h.role === 'assistant' ? 'assistant' : 'user', content: String(h.content).slice(0, 400) });
  }
  messages.push({ role: 'user', content: String(o.text || '').slice(0, 400) });

  const t0 = Date.now();
  const baseTok = Number(cfg.maxTokens) > 0 ? Number(cfg.maxTokens) : 320;
  const call = (numPredict) => postJson(baseUrl + '/api/chat', {
    model,
    stream: false,
    keep_alive: cfg.keepAlive || '15m',
    options: {
      temperature: Number(cfg.temperature) >= 0 ? Number(cfg.temperature) : 0.75,
      num_predict: numPredict,
      num_ctx: Number(cfg.numCtx) > 0 ? Number(cfg.numCtx) : 2048,
    },
    messages,
  }, timeoutMs);

  // 【2026-10-24 实测·群里 3 人同时说话】ollama 是串行的，并发进来会排队：
  // 实测单条 5.5s，排队后 18~30s —— 比 API 还慢，用户体感更差。
  // 所以本地闲聊**串行化**，且排队超过 queueTimeoutMs 就立刻抛错回落 API（不让用户干等）。
  let r, raw = '', retried = false;
  await serialized(async () => {
    // 【2026-10-24 实测】R1 蒸馏版偶发把整段 token 都花在思考上，content 为空（done_reason=length）。
    // 这种「空」不是模型不可用，直接回落 API 会让「闲聊全本地」名不副实 —— 先用更大额度重试一次。
    r = await call(baseTok);
    raw = (r && r.message && r.message.content) || '';
    if (!String(raw).trim()) {
      retried = true;
      r = await call(Math.max(baseTok * 2, baseTok + 220));
      raw = (r && r.message && r.message.content) || '';
    }
  }, Number(cfg.queueTimeoutMs) > 0 ? Number(cfg.queueTimeoutMs) : 8000);
  return {
    text: clean(raw),
    model,
    ms: Date.now() - t0,
    retried,
    usage: r && r.eval_count ? { out: r.eval_count, in: r.prompt_eval_count } : null,
    search: webOk ? { source: web.source, query: web.query, items: web.items.length, ms: web.ms } : null,
  };
}

module.exports = {
  isCasual, chat, clean, systemPrompt,
  searchIntent, searchEnabled,
  TASK_RE, FACT_RE, SEARCH_TOPIC_RE, SEARCH_KNOW_RE, NO_SEARCH_RE,
};
