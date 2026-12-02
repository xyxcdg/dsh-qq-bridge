'use strict';
/**
 * body.cjs —— 她的身体（2026-10-30）
 *
 * 老爹原话：「qq机器人的日记里面可以看出并没有真人感，身体部分加：困，饿，冷，热，病，压力，好奇。」
 *
 * 七维（各 0..100，跨轮活在 state.body 里）：
 *   sleepy   困   ← 钟点（深夜/午后）+ 连续多久没输入（senses.idleSec）+ 连续清醒时长 + self.fatigue
 *   hungry   饿   ← **额度**（2026-10-31 老爹口径：饿对应的是额度）。bridge 喂 ctx.quota
 *                    （本机模型网关还能用到多少通道 + 今天吃掉多少 token，见 quota.cjs）；
 *                    拿不到额度读数才退回「距上次吃东西的时长」，并明标推断。
 *   cold     冷   ← **真实天气**（2026-10-31 老爹口径：冷热对应的是天气）。bridge 喂 ctx.weather
 *                    （open-meteo 体感温度，见 weather.cjs）；拿不到才退回季节+钟点推断。
 *   hot      热   ← 同 cold，体感温度高的一侧
 *   sick     病   ← 低概率事件；疲惫高 / 熬夜累计时概率升高；持续 3~8 小时后自愈
 *   pressure 压力 ← CPU / 内存余量 / 前台是不是在干活 / 未答透的问题堆积
 *   curious  好奇 ← 最近见闻（state.perception.lastWeb）+ 未答透的问题
 *
 * 硬纪律（与 self.cjs / mood.cjs / aliveness.cjs 一致）：
 *   1) 纯函数 + 零新依赖：只 require 内置模块（weather.cjs 也只取它的纯映射函数 coldHot，
 *      不读文件、不发请求）；本模块自己不读文件、不读网络、不自己取时间（now 必须传进来）。
 *   2) 可失败：任何读数拿不到就跳过对应那一维，**绝不编造读数**。没有温度传感器就在注入块里
 *      如实标「推断」；没记到「上顿什么时候吃的」也标出来，不假设一个数。
 *   3) 病 / 不适只影响语气，绝不改任何事实（数字 / 名单 / 路径 / 时间）—— 这条写进 bodyLine 文本里。
 *   4) 随机源走 ctx.rand（默认 Math.random），单测可以钉死；读操作（persist:false）**不会**掷出新的病。
 *
 * 与既有模块的关系：本模块只**读** self.fatigue / self.lastSeen / self.sleeping / self.attention
 * 当输入（通过 ctx 传），自己不写别人的状态；state.body 由调用方持有与保存。
 */

const DIMS = ['sleepy', 'hungry', 'cold', 'hot', 'sick', 'pressure', 'curious'];
const LABEL = { sleepy: '困', hungry: '饿', cold: '冷', hot: '热', sick: '病', pressure: '压力', curious: '好奇' };

// 只取纯映射函数（把体感温度换成冷/热强度）；weather.cjs 的读盘与网络部分本模块不碰。
let _WX = null;
function coldHotOf(w) {
  try { if (!_WX) _WX = require('./weather.cjs'); return _WX.coldHot(w); } catch (_) { return null; }
}

const HOUR = 3600000;
const DAY = 86400000;

/** 注入块里超过这个强度才算「明显」，低于它的不写（免得每轮都在喊难受）。 */
const SHOW = 30;
/** 注入块上限：2 行 / 240 字符；日记那句上限 90 字符。 */
const MAX_LINE = 240;
const MAX_CLAUSE = 90;
/** 病程（小时）。 */
const SICK_MIN_H = 3;
const SICK_MAX_H = 8;

const FOOD_RE = /(吃(饭|了|过|点|的|啥|什么)|干饭|蹭饭|食堂|外卖|泡面|面条|米饭|白饭|零食|夜宵|早饭|午饭|晚饭|水果|蛋糕|火锅|烧烤|奶茶|喝(水|茶|奶)|饿了|饱了)/;
const WORK_FG_RE = /(visual studio|\bcode\b|vim|emacs|pycharm|idea|终端|powershell|cmd|terminal|node|python|sql|docker)/i;
const ACTIVE_FG_RE = /(game|游戏|原神|崩坏|steam|obs|剪映|jianying|premiere|达芬奇|davinci|blender|unity|渲染|导出|直播|chrome|msedge|edge|firefox|bilibili|抖音)/i;
const CALM_FG_RE = /(notepad|记事本|写字板|照片|计算器|设置|settings|音乐|网易云|spotify|potplayer|vlc)/i;

function num(v, d) { const n = Number(v); return Number.isFinite(n) ? n : d; }
function clamp(v, lo, hi) { const n = Number(v); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : lo; }
function r0(v) { return Math.round(clamp(v, 0, 100)); }
function anyObj(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }
function dayKey(now) {
  const d = new Date(now);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

/** 未答透的问题数：数字 / {count|n} / 数组 三种形状都认。 */
function countQuestions(v) {
  if (Array.isArray(v)) return v.filter((x) => x != null).length;
  if (anyObj(v)) return Math.max(0, Math.round(num(v.count, num(v.n, 0))));
  return Math.max(0, Math.round(num(v, 0)));
}

/**
 * 纯函数：从一段聊天文本里认「她 / 对方刚吃了东西」。
 * 命中返回 { at, text }，否则 null。bridge 每收到一条消息调一次，命中就把 at 喂进 ctx.ateAt。
 * 只在需要时截 24 字作为来源备注，不把整条消息存进身体状态。
 */
function foodFromText(text, now) {
  const t = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
  if (!t || t.length > 200) return null;
  if (!FOOD_RE.test(t)) return null;
  return { at: num(now, Date.now()), text: t.slice(0, 24) };
}

/**
 * 兼容旧状态 / 空状态：不崩、不编造。
 * 注意：**不**从别处「迁移」数值过来（历史上 6 值迁移把一天蒸发的坑踩过）——
 * 缺什么就填默认，并如实记录来源。
 */
function ensure(body, now) {
  const t = num(now, Date.now());
  const b = anyObj(body) ? body : {};
  for (const d of DIMS) {
    const v = Number(b[d]);
    if (!Number.isFinite(v)) b[d] = (d === 'hungry') ? 20 : (d === 'curious' ? 30 : 0);
    b[d] = r0(b[d]);
  }
  if (!Number.isFinite(Number(b.lastTick))) b.lastTick = t;
  if (b.lastAteAt != null && !Number.isFinite(Number(b.lastAteAt))) b.lastAteAt = null;
  if (typeof b.ateSource !== 'string') b.ateSource = '';
  if (typeof b.tempSource !== 'string') b.tempSource = 'inferred';
  if (typeof b.hungrySource !== 'string') b.hungrySource = b.lastAteAt ? 'real' : 'inferred';
  if (typeof b.sickSince !== 'string') b.sickSince = '';
  if (b.sickUntil != null && !Number.isFinite(Number(b.sickUntil))) b.sickUntil = null;
  if (!anyObj(b.readings)) b.readings = {};
  if (!anyObj(b.notes)) b.notes = {};
  delete b.hasTempSensor;               // 本机没有，永远不写「有」——别让旧字段骗人
  // tempSource 由 tick 每轮按「有没有拿到真实天气」重写；这里只兜底一个合法值，不覆盖已有读数。
  if (typeof b.tempSource !== 'string') b.tempSource = 'inferred';
  return b;
}

/** 病：低概率事件，疲惫高 / 熬夜多 / 压力大时概率升高。 */
function sickChance(fatigue, nightHours, pressure) {
  let p = 0.004;
  if (fatigue >= 85) p += 0.30; else if (fatigue >= 70) p += 0.15; else if (fatigue >= 55) p += 0.06;
  p += clamp(nightHours, 0, 8) * 0.02;
  if (pressure >= 70) p += 0.05;
  return clamp(p, 0, 0.45);
}

/**
 * 推进身体状态（就地改传入对象并返回它）。
 * @param {object} body  state.body（旧状态 / 空 / null 都能接）
 * @param {number} now
 * @param {object} [ctx]
 *   senses    senses.cjs body() 的结果；拿不到就传 null 或 {ok:false}
 *   fatigue   self.fatigue（0..100）
 *   lastSeen  上次有人跟她说话的 ms（算「连续清醒多久」）
 *   sleeping  self.sleeping（睡着时不再叠困）
 *   questions 未答透的问题（数 / {count} / 数组）
 *   web       最近见闻：{ text, at } 或字符串
 *   ateAt     上次吃东西的 ms（bridge 优先喂这个）
 *   ateSource 'real' | 'inferred'（缺省 real）
 *   rand      0..1 随机源，默认 Math.random
 *   persist   false = 只读快照：不写任何跨轮字段，也**不掷新的病**
 */
function tick(body, now, ctx) {
  const c = anyObj(ctx) ? ctx : {};
  const t = num(now, Date.now());
  const b = ensure(body, t);
  const persist = c.persist !== false;
  const rand = typeof c.rand === 'function' ? c.rand : Math.random;
  const dtH = clamp((t - num(b.lastTick, t)) / HOUR, 0, 72);

  const senses = anyObj(c.senses) ? c.senses : null;
  const snsOk = !!(senses && senses.ok === true);
  const fg = snsOk && senses.fg ? String(senses.fg) : '';
  const cpu = snsOk ? (Number.isFinite(Number(senses.cpu)) ? clamp(Number(senses.cpu), 0, 100) : null) : null;
  const idleSec = snsOk ? (Number.isFinite(Number(senses.idleSec)) ? Math.max(0, Number(senses.idleSec)) : null) : null;
  const freeMB = snsOk ? Number(senses.freeMB) : NaN;
  const totalMB = snsOk ? Number(senses.totalMB) : NaN;

  const fatigue = clamp(num(c.fatigue, 0), 0, 100);
  const sleeping = !!c.sleeping;
  const qs = countQuestions(c.questions);
  const d = new Date(t);
  const hour = d.getHours();
  const month = d.getMonth() + 1;
  const night = hour >= 23 || hour < 6;

  // ── 饿（饭 = 额度，2026-10-31 老爹口径）─────────────────────────────────
  const quota = anyObj(c.quota) && c.quota.ok === true ? c.quota : null;
  let quotaFull = quota && Number.isFinite(Number(quota.fullness)) ? clamp(Number(quota.fullness), 0, 100) : null;
  // 【2026-10-31】bodyLine/bodyState 这类只读快照会用空 ctx 重算（它们不拿外部读数）。
  // 若不沿用，会把刚写进去的「真实额度」降级成推断 —— 那就等于把读数丢了。2 小时内沿用。
  if (quotaFull == null && b.hungrySource === 'quota' && Number.isFinite(Number(b.quotaFullness))
      && Number.isFinite(Number(b.quotaAt)) && (t - Number(b.quotaAt)) < 2 * HOUR) {
    quotaFull = clamp(Number(b.quotaFullness), 0, 100);
  }
  let ateAt = null, ateSource = '';
  if (Number.isFinite(Number(c.ateAt))) {
    ateAt = Number(c.ateAt);
    ateSource = String(c.ateSource || 'real');
    if (persist) { b.lastAteAt = ateAt; b.ateSource = ateSource; }
  } else if (Number.isFinite(Number(b.lastAteAt))) {
    ateAt = Number(b.lastAteAt);
    ateSource = b.ateSource === 'inferred' ? 'inferred' : 'real';
  }
  if (quotaFull != null) {
    // 主业是额度：额度见底 = 饿；额度充足 = 饱。时间只做小修正（最多 +18），当不了主因。
    let hung = 100 - quotaFull;
    if (ateAt != null) hung += Math.min(18, Math.max(0, (t - ateAt) / HOUR - 1) * 1.5);
    b.hungry = r0(hung);
    b.hungrySource = 'quota';
    b.quotaFullness = Math.round(quotaFull);
    b.quotaModels = (quota && Number.isFinite(Number(quota.models)))
      ? Number(quota.models)
      : (Number.isFinite(Number(b.quotaModels)) ? Number(b.quotaModels) : null);
    if (persist || !Number.isFinite(Number(b.quotaAt))) b.quotaAt = t;
    if (ateAt != null) b.ateHours = Math.round(Math.max(0, (t - ateAt) / HOUR) * 10) / 10;
  } else if (ateAt != null) {
    const sinceH = Math.max(0, (t - ateAt) / HOUR);
    const base = Math.max(0, sinceH - 1);                         // 前 1 小时是消化期
    let hung = 0;
    if (base <= 4) hung = base * 6;                               // 0~4h：+6/h → 24
    else if (base <= 8) hung = 24 + (base - 4) * 9;              // 4~8h：+9/h → 60
    else hung = 60 + (base - 8) * 12;                            // 8h+：+12/h → 12h≈96
    if (idleSec != null) hung += Math.min(12, idleSec / 900);     // 长时间没输入更容易注意到肚子空
    b.hungry = r0(hung);                                          // 喂过证据：可到 100
    b.ateHours = Math.round(sinceH * 10) / 10;
    b.hungrySource = ateSource === 'inferred' ? 'inferred' : 'real';
  } else {
    if (dtH > 0) b.hungry = r0(num(b.hungry, 20) + dtH * 4.5);     // 没记到：按时间推进，如实标 inferred
    if ((hour >= 11 && hour <= 13) || (hour >= 17 && hour <= 20)) b.hungry = r0(b.hungry + 2);
    b.hungry = Math.min(b.hungry, 96);                             // 没证据就不到顶
    b.hungrySource = 'inferred';
  }

  // ── 困 ────────────────────────────────────────────────────────────────
  let sleepy = 0;
  if (hour >= 23 || hour < 2) sleepy += 62;
  else if (hour >= 2 && hour < 6) sleepy += 78;
  else if (hour >= 6 && hour < 8) sleepy += 40;
  else if (hour >= 13 && hour < 15) sleepy += 28;
  else if (hour >= 21) sleepy += 30;
  if (idleSec != null) sleepy += clamp(idleSec / 3600 * 4, 0, 28);
  const awakeH = Number.isFinite(Number(c.lastSeen)) ? clamp((t - Number(c.lastSeen)) / HOUR, 0, 24) : 0;
  sleepy += Math.max(0, awakeH - 6) * 2;
  sleepy += Math.max(0, fatigue - 60) * 0.25;
  b.sleepy = r0(sleeping ? sleepy * 0.45 : sleepy);
  b.awakeHours = Math.round(awakeH * 10) / 10;

  // ── 冷 / 热（天气优先；拿不到才按季节/钟点推断）────────────────────────
  // 2026-10-31 老爹口径：「冷热对应的是天气」。有真实体感温度就用它当主因，
  // 前台窗口/CPU 只做小修正（她对着屏幕久了也会闷）。拿不到天气才退回旧推断并明标 inferred。
  const wxFromCtx = anyObj(c.weather) && c.weather.ok !== false && Number.isFinite(Number(c.weather.feelsC)) ? c.weather : null;
  // 同上的「沿用」：只读快照（空 ctx）重算时，别把上一次的真实天气降级成季节推断。3 小时内沿用。
  const wxCarry = (!wxFromCtx && b.tempSource === 'weather' && Number.isFinite(Number(b.feelsC))
    && Number.isFinite(Number(b.weatherAt)) && (t - Number(b.weatherAt)) < 3 * HOUR)
    ? { ok: true, feelsC: Number(b.feelsC), humidity: Number(b.weatherHumidity), code: Number(b.weatherCode),
        desc: String(b.weatherDesc || ''), place: String(b.weatherPlace || ''), at: Number(b.weatherAt), carried: true }
    : null;
  const wx = wxFromCtx || wxCarry;
  if (wx) {
    const ch = coldHotOf(wx) || { cold: 0, hot: 0 };
    let cold = Number(ch.cold) || 0;
    let hot = Number(ch.hot) || 0;
    if (snsOk) {
      if (ACTIVE_FG_RE.test(fg)) hot += 6;
      else if (WORK_FG_RE.test(fg)) hot += 4;
      if (cpu != null && cpu >= 70) hot += 4;
    }
    b.cold = r0(cold);
    b.hot = r0(hot);
    b.tempSource = 'weather';
    b.weatherAt = Number(wx.at || 0) || Number(b.weatherAt) || t;
    b.feelsC = Number(wx.feelsC);
    b.weatherDesc = String(wx.desc || '');
    b.weatherPlace = String(wx.place || '');
    if (Number.isFinite(Number(wx.humidity))) b.weatherHumidity = Number(wx.humidity);
    if (Number.isFinite(Number(wx.code))) b.weatherCode = Number(wx.code);
  } else {
    let cold = ((month <= 2 || month >= 11) ? 38 : (month === 3 || month === 10) ? 20 : 6)
      + ((hour >= 22 || hour < 6) ? 16 : 0);
    let hot = ((month >= 6 && month <= 8) ? 42 : (month === 5 || month === 9) ? 22 : 4)
      + ((hour >= 11 && hour < 16) ? 14 : 0);
    if (snsOk) {
      if (ACTIVE_FG_RE.test(fg)) hot += 18;
      else if (WORK_FG_RE.test(fg)) { hot += 10; cold -= 4; }
      else if (CALM_FG_RE.test(fg)) { hot -= 2; cold -= 2; }
      if (cpu != null) { if (cpu >= 70) hot += 10; else if (cpu >= 40) hot += 5; else if (cpu <= 5) cold += 4; }
      if (senses.net === false) cold += 8;
      if (idleSec != null && idleSec > 1800) cold += 6;
    }
    b.cold = r0(cold);
    b.hot = r0(hot);
    b.tempSource = 'inferred';
    b.feelsC = null;
    b.weatherDesc = '';
  }

  // ── 压力 ──────────────────────────────────────────────────────────────
  const busy = snsOk ? (WORK_FG_RE.test(fg) || ACTIVE_FG_RE.test(fg)) : false;
  let pres = 8;
  if (cpu != null) { if (cpu >= 85) pres += 25; else if (cpu >= 60) pres += 18; else if (cpu >= 35) pres += 9; }
  if (Number.isFinite(freeMB) && Number.isFinite(totalMB) && totalMB > 0) {
    const fp = freeMB / totalMB;
    if (fp <= 0.08) pres += 18; else if (fp <= 0.15) pres += 12; else if (fp <= 0.25) pres += 6;
  }
  if (busy) pres += 8;
  pres += clamp(qs, 0, 6) * 4;
  pres += Math.max(0, fatigue - 70) * 0.2;
  // 上一轮的压力按时间衰减（2 小时掉一半），但不会因为「连续调用两次」被清掉。
  pres = Math.max(pres, num(b.pressure, 0) * Math.pow(0.5, dtH / 2));
  b.pressure = r0(Math.min(pres, 100));
  b.busy = busy;

  // ── 好奇 ──────────────────────────────────────────────────────────────
  const web = anyObj(c.web) ? c.web : (typeof c.web === 'string' && c.web ? { text: c.web, at: t } : null);
  let curiosity = 30;
  if (web && web.text) {
    const freshH = Math.max(0, (t - num(web.at, t)) / HOUR);
    curiosity += freshH <= 4 ? 22 : (freshH <= 24 ? 12 : 4);
  }
  curiosity += clamp(qs, 0, 6) * 6;
  if (snsOk) curiosity += 4;
  curiosity = Math.max(curiosity, num(b.curious, 30) * Math.pow(0.98, dtH));
  b.curious = r0(curiosity);

  // ── 病 ────────────────────────────────────────────────────────────────
  const nightH = (b.nightKey === dayKey(t) ? num(b.nightHours, 0) : 0) + (night && !sleeping ? dtH : 0);
  if (persist) { b.nightKey = dayKey(t); b.nightHours = clamp(nightH, 0, 24); }
  if (num(b.sick, 0) > 0) {
    const until = Number(b.sickUntil);
    if (Number.isFinite(until) && t >= until) {            // 自愈
      b.sick = 0; b.sickUntil = null; b.sickSince = '';
      if (persist) b.notes.recoveredAt = t;
    } else {
      if (!Number.isFinite(until) && persist) b.sickUntil = t + (SICK_MIN_H + 3) * HOUR;  // 旧状态没写病程：补一个
      b.sick = r0(Math.min(Math.max(num(b.sick, 45), 42), 62));
    }
  } else if (persist) {
    const p = sickChance(fatigue, nightH, b.pressure);
    if (rand() < p) {
      b.sick = 44;
      b.sickSince = new Date(t).toISOString().slice(0, 16);
      b.sickUntil = t + (SICK_MIN_H + rand() * (SICK_MAX_H - SICK_MIN_H)) * HOUR;
    } else {
      b.sick = 0;
      b.sickUntil = null;
      b.sickSince = '';
    }
  }

  if (persist) {
    b.lastTick = t;
    b.readAt = t;
    b.readings = { senses: snsOk, temp: b.tempSource === 'weather', ate: ateAt != null, questions: qs, fg: fg ? fg.slice(0, 40) : '' };
  }
  return b;
}

/**
 * 纯读：拿一份**不改传入对象**的身体快照（persist:false ⇒ 不掷病、不写 lastTick）。
 * 判据来源同 tick，多轮重复调用不会把状态清零。
 */
function getBody(body, now, ctx) {
  const c = anyObj(ctx) ? ctx : {};
  const t = num(now, Date.now());
  const src = anyObj(body) ? body : {};
  const copy = {};
  for (const k of Object.keys(src)) copy[k] = src[k];
  return tick(copy, t, Object.assign({}, c, { persist: false }));
}

/** 七维快照 + 来源标注（面板 / 面板 API 用）。纯。 */
function bodyState(body, now) {
  const t = num(now, Date.now());
  const b = getBody(body, t, {});
  const out = { at: t, sick: b.sick > 0 };
  for (const dim of DIMS) out[dim] = b[dim];
  out.busy = !!b.busy;
  out.source = {
    ate: b.hungrySource || 'inferred',
    temp: b.tempSource || 'inferred',
    senses: !!(b.readings && b.readings.senses),
  };
  out.weather = b.tempSource === 'weather'
    ? { place: b.weatherPlace || '', feelsC: b.feelsC, desc: b.weatherDesc || '', at: b.weatherAt || 0 }
    : null;
  out.quota = b.hungrySource === 'quota'
    ? { fullness: b.quotaFullness, models: b.quotaModels }
    : null;
  return out;
}

function lv(v, mid, high) { return v >= 72 ? high : mid; }

/**
 * 注入块：≤2 行、纯、无状态。只有超过 SHOW 的维度才写；拿不到读数的那一维不写、也不编。
 * 末行固定写明「只影响语气、不许改事实」——这是这门玩笑的边界线。
 */
function bodyLine(body, now) {
  let b;
  try { b = getBody(body, num(now, Date.now()), {}); } catch (_) { b = ensure({}, now); }
  const hurts = [];
  if (b.sleepy >= SHOW) hurts.push(lv(b.sleepy, '有点困', '困得厉害'));
  if (b.hungry >= SHOW) hurts.push(lv(b.hungry, '肚子空', '饿得慌'));
  if (b.sick > 0) hurts.push(b.sick >= 52 ? '有点难受，像要感冒' : '有点不舒服');
  if (b.hot >= SHOW && b.hot >= b.cold) hurts.push(lv(b.hot, '有点热', '热得难受'));
  else if (b.cold >= SHOW) hurts.push(lv(b.cold, '有点凉', '冷得手脚冰'));
  if (b.pressure >= 52) hurts.push(lv(b.pressure, '有点压着', '绷得紧'));
  if (!hurts.length) return '';
  const notes = [];
  if (b.tempSource === 'inferred') notes.push('冷热没拿到天气，是按季节/钟点推的');
  if (b.hungrySource === 'inferred') notes.push('没拿到额度读数，饿是按时间推的');
  if (b.curious >= 52 && hurts.length < 3) hurts.push('有点好奇');
  const out = '【你的身体】' + hurts.join('、') + '。'
    + '\n只影响语气，不能当理由：不许因为不舒服就少给一个数字、换一个名字、改一个路径或漏一件事。'
    + (notes.length ? '（' + notes.join('；') + '——这几项是推断，不是读数。）' : '');
  return out.length <= MAX_LINE ? out : out.slice(0, MAX_LINE);
}

/** 一句口语化中文，给日记拼装用。纯，单行，≤ MAX_CLAUSE 字。例：「今天有点困，肚子也空空的」 */
function bodyDiaryClause(body, now) {
  const t = num(now, Date.now());
  let b;
  try { b = getBody(body, t, {}); } catch (_) { b = ensure({}, t); }
  const bits = [];
  if (b.sick > 0) bits.push(b.sick >= 52 ? '身上有点发沉，像要感冒' : '有点不太舒服');
  if (b.sleepy >= 72) bits.push('困得眼睛睁不开');
  else if (b.sleepy >= 42) bits.push('有点困');
  if (b.hungry >= 72) bits.push('肚子饿得咕咕叫');
  else if (b.hungry >= 42) bits.push('肚子也空空的');
  if (b.hot >= 52 && b.hot >= b.cold) bits.push('热得有点烦');
  else if (b.cold >= 52) bits.push('手脚有点凉');
  if (b.pressure >= 66) bits.push('心里有点紧');
  if (b.curious >= 66) bits.push('老想找点新鲜事看看');
  if (!bits.length) return '今天身体还好，没什么不舒服的';
  return ('今天' + bits.slice(0, 3).join('，')).replace(/\s+/g, '').slice(0, MAX_CLAUSE);
}

/** 面板一行摘要。 */
function bodyBrief(body, now) {
  const s = bodyState(body, now);
  return DIMS.map((d) => LABEL[d] + ' ' + s[d]).join(' / ');
}

module.exports = {
  DIMS, LABEL, SHOW, MAX_LINE, MAX_CLAUSE, SICK_MIN_H, SICK_MAX_H, DAY, HOUR, FOOD_RE,
  ensure, tick, getBody, bodyState, bodyLine, bodyDiaryClause, bodyBrief,
  foodFromText, countQuestions, sickChance, dayKey, clamp, r0,
};
