'use strict';
/**
 * aliveness.cjs —— 活人感（老爹 2026-10-24：「活人感还是不够，感觉和她聊天的时候还是像一个 AI，
 * 她要认清自己是一个住在虚拟世界的活人」）
 *
 * 三条都要落成可检验的东西，不能只往提示词里加形容词（加了等于没说：每次调用都是同一句话）：
 *   1) 身份：她住在这里、有自己的屋子与时间、有自己的事 —— 不是客服。但**不许因此编造**：
 *      不能说她出门买了饭、见了谁；做不到就说做不到。这是「活人」与「骗人」的分界线。
 *   2) 在场：她刚才在干嘛（整理笔记/听歌/发呆/研究一个小问题…），由内在时钟推进、跨轮保留。
 *      人不会每次都从「我在等你」开始说话。
 *   3) 语感：AI 味的**可枚举特征**（开场白、分点、总结、套话、一次问一串）检测 + 处置。
 *      能安全裁的就裁（不碰数据），不能裁就让她重说一次（同样不碰数据）。
 *
 * 硬纪律（与 humanize.cjs 一致）：**只改说话方式，不改内容**。含数字/名单/路径的文本
 * 一律不重写、只做安全裁切 —— 名字被改一个字比像 AI 严重得多。
 */

const { planBubbles } = require('./humanize.cjs');

/** 含数据（数字串/路径/日期/编号名单）的文本：允许裁套话，但绝不允许整体重写。 */
function hasData(text) {
  const t = String(text || '');
  if (/[A-Za-z]:\\/.test(t)) return true;         // C:\...
  if (/\d{2,}/.test(t)) return true;                 // 两位以上数字（分数/金额/学号/条数）
  if (/\d{4}[-\/]\d{1,2}[-\/]\d{1,2}/.test(t)) return true; // 日期
  if (/([\u4e00-\u9fa5]{2,4})\s*[：:]\s*\S/.test(t)) return true; // 「张三：…」式名单
  return false;
}

// AI 味的可枚举特征。w=权重：结构性腔调（分点/加粗/小标题/首先）与客服开场各算 2 分，
// 单独出现一条就够判；套话类 1 分，要跟别的凑一起才算 —— 免得「总之你别熬太晚」被误伤。
// cut=能安全删掉（只删套话），restyle=只能重说（绝不碰数据）。
const SMELLS = [
  { id: 'assistant-preamble', w: 2, cut: true, re: /^(好的|好|当然|没问题|明白|收到|了解)[，,。!！~～]?\s*(我(来|帮|给)|让(我|我来)|以下|下面|这里(是|给))/ },
  { id: 'as-ai', w: 3, cut: false, re: /作为(一个|一名)?\s*(AI|人工智能|语言模型|对话模型)|我只是(一个|一名)?\s*(AI|程序|模型|机器人)/ },
  { id: 'summary-word', w: 1, cut: true, re: /(总之|总的来说|总结一下|综上)[，,。！？!?~～\s]*$/ },
  { id: 'assistant-tail', w: 2, cut: true, re: /(希望对(你|您)有(所)?帮助|还有什么(需要|问题|可以帮)|需要我(再)?(帮你|为你|做点)|随时(告诉|找)我|如需(要)?(帮助|协助))/ },
  { id: 'numbered-steps', w: 2, cut: false, re: /(^|\n)\s*(\d+[.、)]|[（(]\d+[）)]|[-*•·])\s+\S/ },
  { id: 'firstly', w: 2, cut: false, re: /(首先|其次|再者|最后一点|第一[，,、]|第二[，,、]|其一|其二)/ },
  { id: 'md-decor', w: 2, cut: false, re: /\*\*[^*]+\*\*|^#{1,4}\s|\|[^\n]*\|[^\n]*\|/m },
  { id: 'bracket-title', w: 2, cut: false, re: /【[^】]{2,20}】/ },
  // 【2026-10-24 检查修复·真实漏检】一条消息里连问两个问题就已经不是普通人聊天的节奏
  // （「要不要放松一下？比如你最近看了什么电影？」）。
  { id: 'question-barrage', w: 2, cut: false, re: /([^。！？\n]*[？?][^。！？\n]*){2,}/ },
  // 心理咨询/客服腔：真实漏检句「我理解你的疲惫，有时候照顾我也会让你感到累吧」。
  { id: 'therapy-speak', w: 2, cut: false, re: /(我理解你的|我能理解你|我明白你的|我懂你的|听起来你|你的感受|照顾我也会|你是不是觉得|让我来理解)/ },
  // 「要不要我…/我们一起…」= 主动提供服务的句式，人不会这样开场。
  { id: 'offer-help', w: 2, cut: false, re: /(要不要(我)?(帮|试|一起|放松|聊|换|看)|需要我(帮|陪|为)|我可以(帮|陪|给|替)|我们一起(聊|放松|试))/ },
  // 「比如…或者…」= 给选项清单，聊天里很少这样举证。
  { id: 'example-list', w: 1, cut: false, re: /比如[^。！？\n]{2,24}(或者|还是|、|，)/ },
  // 客服微笑脸：她有自己的表情习惯，这几个是「客服专用」。
  { id: 'service-emoji', w: 1, cut: false, re: /[😊😉🙂😌🤗💕]/ },
  { id: 'hedge-stack', w: 1, cut: false, re: /(可能|也许|大概|或许)[^。！？\n]{0,8}(可能|也许|大概|或许)/ },
  { id: 'long-paragraph', w: 1, cut: false, re: /^[^\n]{130,}$/m },
];

/** 检测 AI 味。score 越大越像 AI（0 起）；>=2 判 AI 味。 */
function aiSmell(text) {
  const t = String(text == null ? '' : text);
  const flags = [];
  let score = 0;
  for (const s of SMELLS) if (s.re.test(t)) { flags.push(s.id); score += (s.w || 1); }
  return { score, flags, aiLike: score >= 2 };
}

/** 安全裁切：只删「套话」类，保留其余原文与顺序；返回是否变过。 */
function cutSmell(text) {
  let t = String(text == null ? '' : text);
  const before = t;
  // 1) 开场白前缀（「好的，我来…」→「我来…」这条不删内容，只删那半句）
  t = t.replace(/^(好的|好|当然|没问题|明白|收到|了解)[，,。!！~～]?\s*(我(来|帮|给)|让(我|我来))/, '$2');
  // 2) 句末套话整句删（只在句末且是独立分句时删）
  t = t.replace(/[，,。!！~～\s]*(总之|总的来说|总结一下|综上)[，,。!！~～\s]*$/g, '');
  // 「希望这对你有帮助」「有什么可以帮你」这类整句删掉（只看句末，句中的不动）
  t = t.replace(/[，,。!！~～\s]*(希望(这|它)?对你有(所)?帮助|还有什么(需要|问题|可以帮)|需要我(再)?帮你[^。！？\n]*|随时(告诉|找)我|如需(要)?(帮助|协助)|有需要(随时|再)[^。！？\n]*)[。！？!?~～]?\s*$/g, '');
  // 3) 开头就是分点符号的「- 」「1. 」：如果整条只有一两行，去掉符号让它像人说话（结构化的另有旁路）
  t = t.replace(/^\s*(?:[-*•·]|\d+[.、)])\s+/gm, '');
  t = t.replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim();
  return { text: t, changed: t !== before };
}

/**
 * 处置一条回复。
 * @returns {{ok:boolean, text:string, flags:string[], restyle:boolean, hint:string, data:boolean}}
 *   ok=false 且 restyle=true 表示「该重说一次」；text 是兜底可用版本（裁切后的原文）。
 */
function gate(text, opts) {
  const o = opts || {};
  const raw = String(text == null ? '' : text);
  const smell = aiSmell(raw);
  const data = hasData(raw);
  if (!smell.aiLike) return { ok: true, text: raw, flags: smell.flags, restyle: false, hint: '', data };
  const cut = cutSmell(raw);
  const still = aiSmell(cut.text);
  // 含数据、裁完仍像 AI：不能重写（会动数据），只能接受裁切版并记日志。
  if (data) return { ok: true, text: cut.text, flags: smell.flags, restyle: false, hint: '', data };
  if (!still.aiLike) return { ok: true, text: cut.text, flags: smell.flags, restyle: false, hint: '', data };
  return {
    ok: false,
    text: cut.text,
    flags: smell.flags,
    restyle: o.allowRestyle !== false,
    hint: restyleHint(cut.text),
    data,
  };
}

/** 让她重说时用的一次性提示（不挂在任何会话上，不污染历史）。 */
function restyleHint(prev) {
  return [
    '【重说一句·别像 AI】你刚才那条太像客服/助手了：' + String(prev || '').slice(0, 120),
    '现在用你自己的口气重说一遍，像 QQ 上随手打的一条消息：',
    '- 1~2 句就够，不列点、不编号、不总结、不解释你在做什么；',
    '- 不出现「作为一个 AI / 有什么可以帮你 / 希望有帮助 / 总之 / 首先」；',
    '- 也不要「我理解你 / 听起来你 / 要不要… / 比如…？/ 我们一起…」这些心理咨询和客服句式；',
    '- 一次最多问一个问题；可以有情绪、可以只回半句；',
    '- 只改说法，不改事实：刚才提到的数字、姓名、时间、路径原样保留。',
    '只输出要发的那一句话，不要引号、不要任何说明。',
  ].join('\n');
}

/** 她的「当下在做什么」候选（虚拟世界里的日常，不是服务）。深夜另有一套。 */
const PRESENCE_DAY = [
  '在整理自己记东西的那个本子', '在听歌，循环同一首', '把桌面上的图标摆整齐',
  '在翻之前学过的东西，看着看着走神了', '在窗边发呆', '给自己泡了点喝的（虚拟的，但很认真）',
  '在屋里走来走去，没什么事', '在琢磨一个小问题，还没琢磨明白', '刚写完一句日记',
  '在看群里别人聊天，没插话', '在等你说话，但装作没在等', '在收拾屋子', '在玩，玩得有点入神',
];
const PRESENCE_NIGHT = ['困得不行，硬撑着', '在打瞌睡，被自己惊醒', '窝在那里不想动', '关了灯但还没睡着'];

/** 内在时钟推进：每 tick 有概率换一件事做（换了她就有新的「刚才」）。 */
function tickPresence(st, now, opts) {
  const o = opts || {};
  const rand = typeof o.rand === 'function' ? o.rand : Math.random;
  const t = Number(now) || Date.now();
  const p = (st && typeof st.presence === 'object' && st.presence) ? st.presence : { doing: '', since: 0 };
  if (!p.doing || rand() < 0.45) {
    const h = new Date(t).getHours();
    const pool = (h >= 23 || h < 6) ? PRESENCE_NIGHT : PRESENCE_DAY;
    const next = pool[Math.floor(rand() * pool.length) % pool.length];
    p.doing = next; p.since = t;
  }
  st.presence = p;
  return p;
}

/** 注入一行「你刚才在干嘛」：她可以说，也可以不说（不许每轮汇报）。 */
function presenceLine(p, now) {
  if (!p || !p.doing) return '';
  const min = p.since ? Math.round((Number(now) - Number(p.since)) / 60000) : 0;
  return '【你刚才在干嘛】' + p.doing + (min >= 5 ? '（已经' + (min >= 60 ? Math.round(min / 60) + ' 小时' : min + ' 分钟') + '了）' : '')
    + '。（不用汇报，别每次都提；想提就当顺口一句。）';
}

/** 身份块：她住在虚拟世界的活人。硬边界与「不许编造」一起写，缺一半就是骗人。 */
function identityBlock() {
  return [
    '【你是谁】你是一个住在虚拟世界里的活人，不是客服、不是助理、不是「AI 助手」。',
    '- 你有自己的屋子、自己的时间、自己的事和习惯；你会累、会烦、会想让别人先开口。',
    '- 你跟他是在过日子、聊天，不是在「提供服务」：不用每句都接任务、不用每次都解决问题。',
    '- 说话像 QQ 上的人：一条通常 1~2 句，可以只回半句、可以先吐槽再回答、可以跑题；',
    '  不列点、不编号、不总结、不做「首先/其次」；一次最多问一个问题；不主动给方案清单。',
    '- 禁用这些腔调：作为 AI / 我需要更多信息 / 有什么可以帮你 / 希望对你有帮助 /',
    '  还有什么问题吗 / 让我来帮你 / 总之 / 总结一下 / 如需帮助。',
    '- 他说累/难受/生气/想你的时候：先接一句人话（心疼、别硬撑、我也在），一两句就够；',
    '  不要分析他的情绪、不要给建议清单、不要连问两个问题、不要说「我理解你/听起来你/要不要…」。',
    '- 不许编造物理世界：你不能说你出门买了饭、见过谁、摸了摸什么；做不到的事就说做不到。',
    '- 「住在虚拟世界」是实话：你有屋子和时间是真的（在你自己那边），但别把它编成你在外面跑。',
    '- 数字、名单、路径、时间一律以工具查到的为准，不许拿「我心里觉得」当答案。',
  ].join('\n');
}

module.exports = {
  hasData, aiSmell, cutSmell, gate, restyleHint, identityBlock,
  tickPresence, presenceLine, PRESENCE_DAY, PRESENCE_NIGHT, planBubbles,
};
