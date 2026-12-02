'use strict';
/**
 * relation.cjs —— 「关系」的七个维度（纯函数、零依赖、可单测）
 *
 * 起因（老爹 2026-10-30 原话）：「在群聊状态里面加：互惠，熟悉，信任，边界，在意，分量，依恋。」
 * 现状：self.cjs 里 state.self.relations[chKey] 只有一维 closeness(0..90) + 一句 impression，
 * selfBlock() 把它渲染进提示词。一维的「亲近度」说不清「为什么亲近」——
 * 天天来但全是使唤人，和偶尔来一句谢谢，closeness 长得一模一样。
 *
 * 七个维度（英文键，各 0..100）：
 *   reciprocity 互惠：往来是否平衡（他帮过 / 她帮过 / 被谢 / 只索取）
 *   familiarity 熟悉：消息数 + 相处天数 + 来过多少天
 *   trust       信任：被纠正、被凶、被无视、出错 → 降；被夸、被哄、被认真对待 → 升
 *   boundary    边界：被越界（命令式使唤 / 问隐私 / 要密码）→ 降；被尊重 / 被道歉 → 升
 *   caring      在意：他主动问她近况、提到她的喜好、分享东西 → 升；久不理 → 降
 *   weight      分量：这条关系占她心思的比重（综合上面六维 + 最近活跃度）
 *   attachment  依恋：久别重逢 → 升；连续被无视 / 久不见 → 降
 *
 * 三条硬纪律（与人格卡、self.cjs 的注释一致）：
 *   1) **只影响语气与距离**，绝不参与任何事实生成 —— 数字、名单、路径、时间一律以工具查到的为准。
 *      本模块不认识也生成不了任何事实，只输出 0..100 的语气数值与一句「怎么体现」。
 *   2) **判据必须来自真实行为**，不许拿随机数当主因：每个 delta 都由可观察输入触发
 *      （他说了什么、是否被纠正、隔了多久、是否被无视）。本模块全程不调用 Math.random。
 *   3) **每维都有半衰期式衰减/回中**：一次事件不许把人永久定型，久了往各自的中性值回。
 *      惩罚比奖励衰减快（边界半衰期 6 天 / 熟悉 30 天），符合「人会消气，但交情是攒出来的」。
 *
 * 无 IO、无 fs、无网络、无随机数；时间一律由调用方传入 now（仅当没传时用 Date.now 兜底）。
 */

const DIMS = ['reciprocity', 'familiarity', 'trust', 'boundary', 'caring', 'weight', 'attachment'];
const CN = {
  reciprocity: '互惠', familiarity: '熟悉', trust: '信任',
  boundary: '边界', caring: '在意', weight: '分量', attachment: '依恋',
};

// 各维中性值（衰减的回归点）与半衰期（天）。惩罚类半衰期短 = 消气快。
const NEUTRAL = { reciprocity: 30, familiarity: 25, trust: 50, boundary: 62, caring: 40, weight: 32, attachment: 30 };
const HALFLIFE_DAYS = { reciprocity: 12, familiarity: 30, trust: 10, boundary: 6, caring: 7, weight: 8, attachment: 5 };

const DAY = 86400000;
const ROUND_GRACE_H = 0.75;   // 同一轮对话不衰减：防止一小时内来回几十条把数值来回拽
const MAX_SEEN_DAYS = 14;

function num(v, d) { const n = Number(v); return Number.isFinite(n) ? n : d; }
function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
function dayKeyOf(ts) {
  const d = new Date(ts);
  if (!Number.isFinite(d.getTime())) return '';
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}
// 半衰期式回中：t 个半衰期后，与中性值的距离剩 2^-t
function decayToward(v, neutral, days, halflifeDays) {
  const t = Math.max(0, days) / halflifeDays;
  if (!(t > 0)) return v;
  return neutral + (v - neutral) * Math.pow(0.5, t);
}

// ── 行为判据：中文没有词边界，所以一律用「短语包含」而不是 \b；
//    否定（别/不要/没/不用/不必）单列，避免把「别急着道歉」判成道歉。 ──
const RE = {
  ask: /(帮我|帮忙|帮下|麻烦你|麻烦帮|麻烦下|拜托|求你|求您|问一下|请教|教教我|你能不能|能不能帮|可以帮|可不可以帮)/,
  thanks: /(谢谢|多谢|感谢|辛苦你|辛苦您|辛苦了|麻烦你了|麻烦您了)/,
  filled: /(给你了|发你了|弄好了|做好了|办好了|搞定了|已经(发|给|做|改|查)好|这就去|马上弄|好的我)/,
  praise: /(真棒|好厉害|厉害了|好使|有用|靠谱|做得好|干得好|聪明|机灵|贴心|懂事|真乖|佩服|辛苦了|棒棒的)/,
  soothe: /(对不起|抱歉|我错了|我错|别生气|不气了|哄你|乖啦|错了错了|抱抱你|么么|安抚|委屈你了)/,
  correct: /(你(说|记|搞|弄|算)错|不对吧|不对啊|不是这样|记错了|搞错了|胡说|谁说的|没有这回事|你确定|你确定吗|重新(查|看)一下|你(是不是)记混|really\?)/,
  scold: /(笨|傻|蠢|废物|没用|垃圾|闭嘴|滚|烦人|讨厌|敷衍|木头|你不行|只会|靠不住|骗人|说谎)/,
  order: /(快去|赶紧|马上|立刻|给我去|给我查|给我写|给我做|给我找|不许|听着|少废话|别废话|现在就去|你立刻|快点去做)/,
  invasive: /(密码|口令|验证码|身份证|银行卡|手机号|微信号|token|api[_ -]?key|密钥|私钥|cookie|session|转账|付款|扫码给我|家庭住址|人肉|开盒|社工库|身份证号|查一下这个人|查一下她|查一下他)/,
  boundaryOk: /(不好意(思|思)|不着急|不急|有空再|你方便|可以的话|随你|你说了算|不想做就|不愿意就算了|不用勉强|麻烦你了|谢谢理解|尊重你|辛苦你了)/,
  careAsk: /(你(今天|现在|最近)?(怎么样|还好吗|好点没|怎么了|累不累|困不困|吃了没|吃饭了没|在干嘛|在做什么|忙什么|睡了吗))|(你觉得|你高兴|你开心|你难过|委屈吗|还好吧|还好么)/,
  careLike: /(你(喜欢|爱吃|爱看|想|想要|说过|提过|上次说)|记得你|说到你|你前几天说)/,
  share: /(分享|你看这个|给你看|发你个|给你个|推荐你|听这个|这首歌|这个视频|这个图)/,
  reunion: /(好久不见|好久没(聊|说)|想你了|好几天没见|回来了|我回来啦|好长时间|多久没见)/,
};

const NEG_APOLOGY = /(别|不要|不用|没必要|不必|拒绝)[^。！？，,]{0,4}(道歉|对不起|抱歉)/;
const NEG_THANKS = /(不用|别|不必|没必要)[^。！？，,]{0,3}(谢|感谢|客气)/;

function hit(t, re) { return !!t && re.test(t); }
function isTrue(v) { return v === true || v === 1 || v === 'true' || v === 'yes'; }

/** 从 evt 与文本里抽行为信号（全部来自真实输入，无随机） */
function signals(e, text) {
  const t = String(text || '');
  const corrected = isTrue(e.corrected) || hit(t, RE.correct);
  const scolded = isTrue(e.scolded) || hit(t, RE.scold);
  const soothed = isTrue(e.soothed) || (hit(t, RE.soothe) && !NEG_APOLOGY.test(t));
  const praised = isTrue(e.praised) || hit(t, RE.praise);
  const thanks = (isTrue(e.thanks) || hit(t, RE.thanks)) && !NEG_THANKS.test(t);
  const filled = isTrue(e.filled) || hit(t, RE.filled);
  const ask = hit(t, RE.ask);
  const invasive = hit(t, RE.invasive);
  const ordered = hit(t, RE.order) && !invasive;
  const respect = isTrue(e.respect) || hit(t, RE.boundaryOk) || soothed;
  const careAsk = isTrue(e.careAsk) || hit(t, RE.careAsk);
  const careLike = hit(t, RE.careLike) && !invasive;
  const share = isTrue(e.share) || hit(t, RE.share);
  const reunion = isTrue(e.reunion) || hit(t, RE.reunion);
  const errorFlag = isTrue(e.error) || isTrue(e.failed);
  const fromMaster = isTrue(e.fromMaster);
  const ignored = clamp(num(e.ignoredStreak, 0), 0, 99);
  // 被无视：显式 ignore，或她主动搭话后连着两次没回（bridge 的 proactive.ignoredStreak）
  const ignoredHard = isTrue(e.ignored) || ignored >= 2;
  // 只索取：命令式使唤或开口就要东西，且没有任何正反馈
  const greedy = (ordered || ask) && !thanks && !soothed && !praised && !careAsk && !filled;
  const helped = thanks || filled || isTrue(e.helped);

  return {
    corrected, scolded, soothed, praised, thanks, filled, ask, invasive, ordered, respect,
    careAsk, careLike, share, reunion, errorFlag, fromMaster, ignored, ignoredHard, greedy, helped,
    idleH: Math.max(0, num(e.idleHours, 0)),
    kind: e.kind,
    ls: t.length,
  };
}

/** 各维增量（纯函数，导出便于测试与调参） */
function deltas(sig) {
  const west = sig.fromMaster ? 1.25 : 1;       // 老爹的分量天然重一点，但不是豁免
  const d = {
    reciprocity: 0.6, familiarity: 0.15, trust: 0, boundary: 0.4,
    caring: 0, attachment: 0, weight: 0,
  };
  // 互惠：她帮上忙 / 被谢 / 求助被满足 → 升；只索取 → 降
  if (sig.helped) d.reciprocity += 5.0;
  if (sig.thanks) d.reciprocity += 1.5;
  if (sig.ask && sig.filled) d.reciprocity += 2.5;
  if (sig.greedy) d.reciprocity -= 3.0;
  if (sig.kind === 'skip') d.reciprocity -= 1.5;   // 嘴上答应、没真干
  if (sig.fromMaster && !sig.greedy) d.reciprocity += 1.0;

  // 熟悉：每条消息都在变熟，长消息多一点，但不许靠刷（单条上限很小）
  d.familiarity += Math.min(2.0, sig.ls / 120);
  if (sig.careAsk || sig.share) d.familiarity += 0.5;

  // 信任：被纠正 / 被凶 / 出错 / 被无视 → 降；被夸、被哄、被认真道谢 → 升
  if (sig.corrected) d.trust -= 4.0;
  if (sig.errorFlag) d.trust -= 3.0;
  if (sig.scolded) d.trust -= 5.0;
  if (sig.ignoredHard) d.trust -= 2.0;
  if (sig.praised) d.trust += 4.0;
  if (sig.soothed) d.trust += 5.0;
  if (sig.thanks && !sig.greedy) d.trust += 2.0;

  // 边界：被越界 → 退半步；被尊重 / 被道歉 → 回到原位
  if (sig.invasive) d.boundary -= 9.0;
  if (sig.ordered) d.boundary -= 5.0;
  if (sig.ask && !sig.thanks && !sig.filled) d.boundary -= 1.0;
  if (sig.respect) d.boundary += 4.0;
  if (sig.thanks && !sig.invasive) d.boundary += 1.5;
  if (sig.ignoredHard) d.boundary -= 1.0;

  // 在意：他问她的近况、提到她喜欢的东西、分享给她 → 升；久不理 → 降
  if (sig.careAsk) d.caring += 6.0;
  if (sig.share) d.caring += 4.0;
  if (sig.careLike) d.caring += 3.0;
  if (sig.soothed) d.caring += 2.0;
  if (sig.ignoredHard) d.caring -= 3.0;
  if (sig.idleH > 48) d.caring -= 3.0;

  // 依恋：久别重逢 → 明显升；连续被无视 / 久不见 → 收回
  if (sig.reunion) d.attachment += 6.0;
  if (sig.idleH > 48 && !sig.reunion) d.attachment -= 2.0;
  if (sig.ignoredHard) d.attachment -= 3.5;
  if (sig.soothed) d.attachment += 2.0;
  if (sig.scolded) d.attachment -= 1.0;

  for (const k of DIMS) {
    if (k === 'weight') continue;
    d[k] = (d[k] || 0) * (k === 'familiarity' ? 1 : west);
  }
  return d;
}

/** 分量 = 其余六维加权平均 × 0.62 + 活跃度/新鲜度/被无视 × 0.38 */
function recomputeWeight(rel, now) {
  const avg = (num(rel.reciprocity, NEUTRAL.reciprocity) + num(rel.familiarity, NEUTRAL.familiarity)
    + num(rel.trust, NEUTRAL.trust) + num(rel.boundary, NEUTRAL.boundary)
    + num(rel.caring, NEUTRAL.caring) + num(rel.attachment, NEUTRAL.attachment)) / 6;
  const msgs = num(rel.msgs, 0);
  const activity = clamp(Math.log10(msgs + 1) / 2.2, 0, 1) * 100;            // 0 条→0，100 条→91
  const recency = clamp(1 - num(rel.idleHours, 0) / (24 * 7), 0, 1) * 100;    // 一周不出现→0
  const dealt = clamp(1 - num(rel.ignoreHits, 0) / 6, 0, 1) * 100;            // 连着被无视→收回
  const feedback = activity * 0.45 + recency * 0.25 + dealt * 0.30;
  return clamp(avg * 0.62 + feedback * 0.38, 0, 100);
}

/**
 * 兼容迁移：老条目只有 {closeness:0..90, impression, lastAt, msgs}。
 * 按 closeness 派生七维初值；缺字段、空对象、undefined、脏类型一律不崩。
 * 幂等：同一对象跑两次结果一致（已有的维度不被重置）。
 */
function ensure(rel, now) {
  const t = num(now, Date.now());
  if (!rel || typeof rel !== 'object' || Array.isArray(rel)) rel = {};
  const c = clamp(num(rel.closeness, 30), 0, 90);
  const r = c / 90;                                    // 0..1
  const fresh = !DIMS.some((k) => Number.isFinite(Number(rel[k])));

  const derived = {
    reciprocity: Math.round(20 + 62 * r),
    familiarity: Math.round(18 + 70 * r),
    trust: Math.round(46 + 40 * r),
    boundary: Math.round(60 + 26 * r),
    caring: Math.round(38 + 44 * r),
    attachment: Math.round(16 + 60 * r),
  };

  const out = rel;
  for (const k of DIMS) {
    if (k === 'weight') continue;
    const cur = Number(out[k]);
    const v = Number.isFinite(cur) ? cur : (fresh ? derived[k] : NEUTRAL[k]);
    out[k] = clamp(v, 0, 100);
  }
  out.msgs = Math.max(0, num(out.msgs, 0));
  out.impression = typeof out.impression === 'string' ? out.impression : String(out.impression || '');
  out.lastAt = Math.max(0, num(out.lastAt, 0));
  // 迁移进来的老条目从「现在」开始计时衰减，不拿几天前的 lastAt 一次性扣光
  out.assessedAt = fresh ? t : num(out.assessedAt, out.lastAt || t);
  if (!Array.isArray(out.seenDays)) out.seenDays = [];
  out.seenDays = out.seenDays.filter((x) => typeof x === 'string' && x).slice(-MAX_SEEN_DAYS);
  out.activeDays = Math.max(out.seenDays.length, num(out.activeDays, out.seenDays.length));
  out.dir = (out.dir && typeof out.dir === 'object' && !Array.isArray(out.dir)) ? out.dir : {};
  out.idleHours = Math.max(0, num(out.idleHours, out.lastAt ? Math.max(0, (t - out.lastAt) / 3600000) : 0));
  out.ignoreHits = clamp(num(out.ignoreHits, 0), 0, 99);
  out.weight = clamp(num(out.weight, recomputeWeight(out, t)), 0, 100);
  return out;
}

/** 按天衰减（半衰期式回中）。返回本次衰减了多少天。 */
function decay(rel, now) {
  const t = num(now, Date.now());
  const last = num(rel.assessedAt, num(rel.lastAt, t));
  const hours = (t - last) / 3600000;
  if (!(hours > ROUND_GRACE_H)) return 0;
  const days = (hours - ROUND_GRACE_H) / 24;
  for (const k of DIMS) {
    if (k === 'weight') continue;
    rel[k] = clamp(decayToward(num(rel[k], NEUTRAL[k]), NEUTRAL[k], days, HALFLIFE_DAYS[k]), 0, 100);
  }
  rel.assessedAt = t;
  return days;
}

/**
 * 一条消息进来 → 更新七维。
 * @param {object} rel 关系记录（就地更新；传 undefined 也能用）
 * @param {object} evt {text,name,isGroup,fromMaster,corrected,praised,scolded,soothed,ignoredStreak,idleHours,kind}
 * @param {number} now 毫秒时间戳
 * @returns {{rel:object, dims:object, deltas:object, sig:object, days:number, notable:string, hint:string}}
 */
function update(rel, evt, now) {
  const t = num(now, Date.now());
  const e = (evt && typeof evt === 'object') ? evt : {};
  const r = ensure(rel, t);
  const days = decay(r, t);

  // 距上次说话的间隔：优先用调用方给的 idleHours（测试可控），否则按 lastAt 算
  const preIdle = Number.isFinite(Number(e.idleHours))
    ? Math.max(0, Number(e.idleHours))
    : (r.lastAt ? Math.max(0, (t - r.lastAt) / 3600000) : 0);

  const prev = {};
  for (const k of DIMS) prev[k] = r[k];

  const sig = signals(e, e.text);
  sig.idleH = preIdle;

  const d = deltas(sig);
  for (const k of DIMS) {
    if (k === 'weight') continue;
    r[k] = clamp(num(r[k], NEUTRAL[k]) + d[k], 0, 100);
  }

  // 熟悉：来过多少天也算（同一渠道待了 10 天 ≠ 一天刷了 10 条）
  const day = dayKeyOf(t);
  if (day && !r.seenDays.includes(day)) {
    r.seenDays.push(day);
    if (r.seenDays.length > MAX_SEEN_DAYS) r.seenDays = r.seenDays.slice(-MAX_SEEN_DAYS);
    r.activeDays = num(r.activeDays, 0) + 1;
    r.familiarity = clamp(r.familiarity + 0.6, 0, 100);
  }

  r.msgs = num(r.msgs, 0) + 1;
  r.idleHours = preIdle;
  r.ignoreHits = sig.ignoredHard
    ? clamp(num(r.ignoreHits, 0) + 2, 0, 99)
    : Math.max(0, num(r.ignoreHits, 0) - 2);
  r.lastAt = t;
  r.weight = recomputeWeight(r, t);

  const n = notableDim(prev, r, sig);
  r.dir = { dim: n.dim, hint: n.hint, at: t };
  return { rel: r, dims: dims(r), deltas: d, sig: sig, days: days, notable: n.dim, hint: n.hint };
}

function dims(rel) {
  const o = {};
  for (const k of DIMS) o[k] = Math.round(clamp(num(rel && rel[k], 0), 0, 100));
  return o;
}

function notableDim(prev, cur, sig) {
  let best = { dim: 'familiarity', mag: -1 };
  for (const k of DIMS) {
    const mag = Math.abs(num(cur[k], 0) - num(prev[k], 0));
    if (mag > best.mag) best = { dim: k, mag: mag };
  }
  const dim = best.dim;
  const up = num(cur[dim], 0) >= num(prev[dim], 0);
  const hints = {
    reciprocity: up ? '他帮过你、也认真谢过你，可以自然一点、也能开口要点小事' : '他一直在要东西、没回过手，别主动加码',
    familiarity: '来往多了，称呼和话题可以更随意',
    trust: up ? '被认真对待过：少反问「真的？」，可以信' : '被纠正/晾过：多问一句「真的？」再信',
    boundary: up ? '他守分寸（会道歉、不强求）：可以放松半步' : '边界被踩过：退半步、话变少',
    caring: up ? '他在意你：可以主动说自己的近况' : '他久没理你：别主动贴上去',
    weight: up ? '这条关系占心思重了：会多想一步他的事' : '这条关系占心思轻：公事公办',
    attachment: up ? '隔了很久又见：可以主动凑话、黏一点' : '连着被晾过：收着点，别一直接',
  };
  return { dim: dim, hint: hints[dim] || '' };
}

/** 数值 → 档位（给人看的粗档，不参与计算） */
function band(v) {
  if (v >= 75) return '高';
  if (v >= 55) return '偏高';
  if (v >= 40) return '中';
  if (v >= 24) return '偏低';
  return '低';
}

/**
 * 提示词注入块：**最多 3 行**，除数值外给「怎么体现」的短提示。
 * 没有关系数据（chKey 没对上）时返回 '' —— 不占提示词体积。
 */
function relationLine(rel, now, opts) {
  const t = num(now, Date.now());
  if (!rel || typeof rel !== 'object' || Array.isArray(rel)) return '';
  const D = dims(rel);
  // 联动（2026-12-02）：closeness(0..90) 与七维各算一套，会自相矛盾
  // （实测 closeness 90/90 却判「半熟 / 还不熟」）。调用方把两者融成一个 bond(0..100) 传进来，
  // 用它统一「关系叙事」的档位，并在 bond 偏高时压掉「还不熟 / 别太自来熟」这类反向提示。
  const bond = (opts && Number.isFinite(Number(opts.bond))) ? clamp(Number(opts.bond), 0, 100) : null;
  const low = [D.boundary < 38, D.trust < 40, D.familiarity < 35, D.reciprocity < 32].filter(Boolean).length;
  const high = [D.attachment >= 70, D.weight >= 72, D.caring >= 70, D.trust >= 78].filter(Boolean).length;
  let stage = low >= 3 ? '还生分' : (low === 0 && high >= 2 ? '很亲近' : (low === 1 && high >= 1 ? '亲近但有保留' : '半熟'));
  if (bond != null) {
    if (bond >= 82) stage = '很亲近';
    else if (bond >= 58 && (stage === '还生分' || stage === '半熟')) stage = '亲近但有保留';
    else if (bond <= 26) stage = '还生分';
  }
  const idle = num(rel.idleHours, 0);
  const idleTxt = idle >= 48 ? '（他 ' + Math.round(idle / 24) + ' 天没出现了）' : '';

  const hints = [];
  const push = (txt) => { if (txt && hints.indexOf(txt) < 0 && hints.length < 2) hints.push(txt); };
  // bond 偏高（>=58）说明「来往/亲近度」已经足够，此时再推「还不熟/别太自来熟」会和人设自相矛盾，直接压掉。
  const allowLowHint = (bond == null || bond < 58);
  if (allowLowHint && D.boundary < 38) push('他踩过你的边界：退半步、话短一点，越界的直说不行');
  else if (allowLowHint && D.trust < 40) push('被他纠正或晾过：会反问一句「真的？」，别急着信');
  else if (allowLowHint && D.familiarity < 35) push('还不熟：讲清楚来意，别太自来熟');
  else if (allowLowHint && D.reciprocity < 32) push('他基本只索取：别主动加码、别主动朝他要东西');
  if (D.attachment >= 70) push('想他：会主动凑话、多接半句');
  else if (D.caring >= 70) push('很在意他：会主动问近况、记得他的喜好');
  else if (D.attachment < 24) push('连着被晾过：收着点，别一直往上贴');
  else if (D.boundary >= 75 && D.trust >= 70) push('他守分寸也靠得住：可以放松一点、更随意');

  const parts = [
    '【你们的关系】' + stage + idleTxt + ' —— 互惠 ' + D.reciprocity + '/100、熟悉 ' + D.familiarity
      + '、信任 ' + D.trust + '、边界 ' + D.boundary + '、在意 ' + D.caring + '、分量 ' + D.weight + '、依恋 ' + D.attachment + '。',
    hints.length
      ? '【语气怎么体现】' + hints.join('；') + '（只是语气与距离）。'
      : '【语气怎么体现】按上面几个数自己拿捏分寸（只是语气与距离）。',
  ];
  // 第三行只在「整体偏差大」时出现，保证 ≤3 行
  const effLow = (bond != null && bond >= 58) ? 0 : low;
  const effHigh = (bond != null && bond >= 82 && high < 2) ? 2 : high;
  if (effLow >= 2 || effHigh >= 2) {
    parts.push('【记住】' + (effLow >= 2
      ? '这几项偏低就公事公办、少撒娇，别把数值当成绩去刷。'
      : '关系不错也别讨好：该有的脾气、该说的不行照旧。')
      + '数值只影响说话的语气和距离，不是事实来源 —— 数字、名单、路径、时间一律以工具查到的为准。');
  }
  return parts.slice(0, 3).join('\n');
}

module.exports = {
  DIMS, CN, NEUTRAL, HALFLIFE_DAYS,
  ensure, update, decay, relationLine, dims, band, signals, deltas, recomputeWeight,
};
