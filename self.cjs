'use strict';
// 【2026-10-23 完整生命】她自己的生平（life.md）与处境感：只给她自己看，不进全局记忆。
const fsMod = require('fs');
const pathMod = require('path');
const LIFE_DIR = pathMod.join(__dirname, 'memory');
// 测试可用 QQ_SELF_LIFE 指到沙箱，避免污染真实生平文件
const LIFE_FILE = process.env.QQ_SELF_LIFE ? pathMod.resolve(process.env.QQ_SELF_LIFE) : pathMod.join(LIFE_DIR, 'life.md');
// 【2026-10-23 老爹要求】她的日记同时放一份到桌面，固定一个 txt：老爹双击就能看，不用翻目录。
const DIARY_TXT = process.env.QQ_SELF_DIARY
  ? pathMod.resolve(process.env.QQ_SELF_DIARY)
  : pathMod.join(process.env.USERPROFILE || pathMod.join(LIFE_DIR, '..'), 'Desktop', '大肥鱼的日记.txt');
/**
 * self.cjs - 「我此刻是谁、在哪里、在想什么」
 *
 * 先说清楚：这不是意识，也不可能靠代码产生意识。意识无法被工程化，也无法被验证。
 * 这里做的是**可观察的自我状态**，也就是「像有个自己」的那些可测量特征：
 *   1) 连续性：存在第几天、上次和谁说话、上一轮心情的残余；
 *   2) 关系：对每个渠道（人/群）的亲近度与一句印象，随互动变化；
 *   3) 未了心事：自己产生的、跨轮保留的念头（好奇/牵挂/计划/没说出口的话），
 *      下一条消息或主动搭话时会被提起 —— 这是「自发」最容易验证的形态；
 *   4) 注意力：此刻最在意什么（来自最近一条消息/最近的心事）；
 *   5) 自我认知：记录自己被纠正过的地方（我容易把 A 记成 B），下次提醒自己；
 *   6) 疲惫：连续工作与深夜累积，休息下降。
 *
 * 硬边界（与人格卡一致）：只改语气与主动性，绝不改任何数据；
 * 记忆里的隐私不外泄；不装死、不威胁。
 */

const DAY = 86400000;
const MAX_THOUGHTS = 8;
const MAX_HABITS = 6;
const MAX_RELATIONS = 12;

function num(v, d) { const n = Number(v); return Number.isFinite(n) ? n : d; }
function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
function dayKey(now) { const d = new Date(now); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }

// 纠正信号：被指出说错/记错时，写进自我认知（不是记仇，是校准）
const CORRECTION = [/你(说|记|搞|弄)错/, /不对(吧|啊|哦)?$/, /不是这样/, /记错了/, /搞错了/, /胡说/, /谁说的/, /没有这回事/];
function looksCorrected(text) {
  const t = String(text || '');
  if (!t) return false;
  return CORRECTION.some((re) => re.test(t));
}

// 【2026-10-23 修·语义误判】夸/凶必须是「冲着她说的」，不能只是句子里出现了情感词。
// 真实误判：老爹说「设定里面你还是喜欢吃白饭的」→ 旧逻辑按 /喜欢/ 判成被夸，于是把
// 吃白饭记进 likes、还塞进情绪事件。判据：第二人称/称呼紧挨着，或整句就是一句短夸/短骂。
const PRAISE = [
  /谢谢(你|您|啦|喵|大肥鱼|小鱼)?[!！。~～]*$/,
  /(辛苦|麻烦)(你|您|啦|了)/,
  /(你|您|喵|鱼)(真|好|太|超|还挺|很)(可爱|厉害|棒|聪明|乖|贴心|懂事|能干)/,
  /(可爱|厉害|棒|聪明|乖|贴心|懂事)(死|极|呀|啊|喵)/,
  /我(喜欢|稀罕|爱)(你|你呀|大肥鱼|小鱼)/,
  /做得(好|不错)/,
];
const SCOLD = [
  /(你|您|喵|鱼)[^，。！？]{0,4}(滚|闭嘴|废物|讨厌|烦人)/,
  /^(滚|滚开|滚蛋|闭嘴|废物)/, // 开头就是骂人的祈使句（「滚开别烦我」）
  /^(烦死了|讨厌)[!！。~～]*$/,
];
function looksPraise(text) { const t = String(text || '').replace(/\s/g, ''); return !!t && PRAISE.some((re) => re.test(t)); }
function looksScold(text) { const t = String(text || '').replace(/\s/g, ''); return !!t && SCOLD.some((re) => re.test(t)); }

// 媒体前缀与本地路径不属于「话」：注意力、印象都不该把它们当内容。
const MEDIA_PREFIX = /^\s*\[[^\]]{1,10}\]\s*/;
const WIN_PATH = /[A-Za-z]:\\[^\s，。；、)"'）]*/g;
function scrub(text) {
  return String(text || '').replace(MEDIA_PREFIX, '').replace(WIN_PATH, '').replace(/\s+/g, ' ').trim();
}
/** 够不够算「一句话」：去掉标点空白后至少 4 个汉字/字母数字；纯「?」「1」「。」都不算。 */
function meaningful(text) {
  const t = scrub(text);
  return t.replace(/[\s\p{P}\p{S}]/gu, '').length >= 4 ? t : '';
}
/** 念头里的废话：括号里只有标点（如「刚才那个问题（?）」）或整句太短。 */
function junkThought(text) {
  const t = String(text || '');
  if (/[（(]\s*[\p{P}\p{S}\s]*\s*[)）]/u.test(t)) return true;
  return t.replace(/[\s\p{P}\p{S}]/gu, '').length < 8;
}

function ensure(st, now) {
  const s = st && typeof st === 'object' ? st : {};
  if (!s.born) s.born = now;
  s.turns = num(s.turns, 0);
  s.fatigue = clamp(num(s.fatigue, 0), 0, 100);
  s.relations = s.relations && typeof s.relations === 'object' ? s.relations : {};
  s.thoughts = Array.isArray(s.thoughts) ? s.thoughts : [];
  s.habits = Array.isArray(s.habits) ? s.habits : [];
  s.attention = s.attention && typeof s.attention === 'object' ? s.attention : { focus: '', at: 0 };
  // 【2026-10-23 情感】情绪事件（被夸/被凶/被哄）与日记：让她跨轮记得「发生过什么、我当时怎么想」。
  s.events = Array.isArray(s.events) ? s.events : [];
  s.diary = Array.isArray(s.diary) ? s.diary : [];
  s.stats = s.stats && typeof s.stats === 'object' ? s.stats : { days: 0, corrections: 0 };
  // 【完整生命】偏好会随相处变化：喜欢的、讨厌的，各留最多 8 条。
  s.likes = Array.isArray(s.likes) ? s.likes : [];
  s.dislikes = Array.isArray(s.dislikes) ? s.dislikes : [];
  // 【2026-10-23】是否处于「睡着」状态（连续 3 小时没人说话）：睡着时恢复更快、不再叠深夜疲惫。
  s.sleeping = Boolean(s.sleeping);
  return s;
}

/** 时间流逝：天数、疲惫、心事老化 */
function tick(st, now, opts) {
  const o = opts || {};
  const s = ensure(st, now);
  const day = dayKey(now);
  if (s.dayKey !== day) {
    if (s.dayKey) s.stats.days = num(s.stats.days, 0) + 1;
    s.dayKey = day;
  }
  const since = num(s.lastTick, now);
  const hours = Math.max(0, (now - since) / 3600000);
  // 疲惫：说话 +1，闲下来按每小时 -12 回（睡着 -20）；深夜 23-6 点额外 +1.5/h。
  // 【2026-10-23 修】原来写成 `if (hours > 0.5)`，而内在时钟每 20 分钟 tick 一次（hours=0.33）
  // ⇒ 衰减分支永远不执行，疲惫只涨不降（实测 34 次对话后卡在 68/100）。
  // 正解：只要有流逝就按比例折算，不要设死区；tick 本身用 lastTick 保证幂等。
  // 【2026-10-23 睡着规则】连续 3 小时没人说话 = 她在睡，恢复 20/h（醒着 12/h）；睡着不叠深夜疲惫。
  const idleH = s.lastSeen ? (now - num(s.lastSeen, now)) / 3600000 : 0;
  const sleeping = idleH > 3;
  if (hours > 0) {
    s.fatigue = clamp(s.fatigue - hours * (sleeping ? 20 : 12), 0, 100);
    const h = new Date(now).getHours();
    if (!sleeping && (h >= 23 || h < 6)) s.fatigue = clamp(s.fatigue + hours * 1.5, 0, 100);
  }
  // 第一次进入睡着状态：把「本该在睡、却按没睡算」的那段补一次；补到底就停在地板 25，不归零。
  if (sleeping && !s.sleeping) {
    const extra = Math.max(0, idleH - 3);
    if (extra > 0) s.fatigue = Math.max(25, clamp(s.fatigue - extra * 20, 0, 100));
  }
  s.sleeping = sleeping;
  s.lastTick = now;
  // 心事老化：超过 72 小时自动淡出（它不该永远挂着）
  s.thoughts = s.thoughts.filter((t) => t && t.at && now - t.at < 72 * 3600000);
  // 【2026-10-23 自愈】老状态里会积垃圾念头（实测 5 条同模板的「刚才那个问题（?）…」）
  // 与垃圾印象（「1」「?」）。读进来第一次 tick 就修好，不必手改 state.json。
  const seen = {};
  const kept = [];
  for (let i = s.thoughts.length - 1; i >= 0; i--) {
    const t = s.thoughts[i];
    if (!t || !t.text || junkThought(t.text)) continue;
    if (!t.spoken) { if (seen[t.kind]) continue; seen[t.kind] = true; } // 同类只留最新一条未说的
    kept.push(t);
  }
  s.thoughts = kept.reverse();
  for (const k of Object.keys(s.relations)) {
    const r = s.relations[k];
    if (!r || typeof r !== 'object') continue;
    const imp = String(r.impression || '');
    if (imp && !meaningful(imp)) r.impression = '还没正经说过几句';
  }
  return s;
}

/** 一条消息进来：关系、注意力、自我认知、疲惫 */
function observe(st, msg) {
  const m = msg || {};
  const now = num(m.now, Date.now());
  const s = ensure(st, now);
  const key = String(m.chKey || '');
  s.lastSeen = now;
  s.turns = num(s.turns, 0) + 1;
  // 【2026-10-23 修】原来每条 +2、醒着只恢复 6/h ⇒ 稍微聊几句就永远卡在 85+（实测 4 小时
  // 49 条消息后 85/100，人设变成「一直累坏了」）。改成 +1/条、醒着恢复 12/h：正常聊天基本持平，
  // 只有一口气刷很多条才会累。
  s.fatigue = clamp(s.fatigue + 1, 0, 100);
  const text = String(m.text || '').slice(0, 200);
  const said = meaningful(text);
  if (said) s.attention = { focus: said.slice(0, 60), at: now };
  if (key) {
    const r = s.relations[key] && typeof s.relations[key] === 'object' ? s.relations[key] : { closeness: 30, impression: '', lastAt: 0, msgs: 0 };
    r.msgs = num(r.msgs, 0) + 1;
    const gapH = r.lastAt ? (now - r.lastAt) / 3600000 : 0;
    // 亲近度：常来 +1（最多到 90）；久别重逢额外 +2
    r.closeness = clamp(num(r.closeness, 30) + (gapH > 24 ? 2 : 1), 0, 90);
    r.lastAt = now;
    if (looksCorrected(text)) {
      s.stats.corrections = num(s.stats.corrections, 0) + 1;
      // 【2026-12-22】旧版把对方原话整句存进 habit，再每轮注入「你记得自己出过岔子」，
      // 结果一句「老爹不要你」被复读几个月。现在只留一句可执行的教训，不存伤人的原话。
      const habit = ('上次被' + (m.name || '对方') + '纠正过一次，说话前先确认清楚');
      if (!s.habits.some((x) => x && x.text === habit)) s.habits.push({ text: habit, at: now });
      s.habits = s.habits.slice(-MAX_HABITS);
      r.closeness = clamp(num(r.closeness, 30) - 3, 0, 90);
      r.impression = '刚才被纠正过，说话要更小心';
    } else if (looksPraise(text)) {
      r.impression = '对我挺好';
      pushEvent(s, 'praise', said || text, now, key);
      remember(s, 'likes', said || text);
    } else if (looksScold(text)) {
      r.impression = '刚才凶过我';
      pushEvent(s, 'hurt', said || text, now, key);
      remember(s, 'dislikes', said || text);
    } else if (!r.impression && said) {
      // 只拿「一句真话」当第一印象；纯「?」「1」「[图片] D:\\...」都不进（实测印象烂成「1」）。
      r.impression = said.slice(0, 18);
    } else if (!r.impression && num(r.msgs, 0) >= 3) {
      r.impression = '还没正经说过几句';
    }
    s.relations[key] = r;
    const keys = Object.keys(s.relations);
    if (keys.length > MAX_RELATIONS) {
      keys.sort((a, b) => num(s.relations[a].lastAt, 0) - num(s.relations[b].lastAt, 0));
      for (const k of keys.slice(0, keys.length - MAX_RELATIONS)) delete s.relations[k];
    }
  }
  return s;
}

/** 渠道的称呼：别让心事里出现一串 QQ 号/群号，读起来像数据库记录。 */
function channelLabel(k) {
  const s = String(k || '');
  if (s.indexOf('private:') === 0) return '一个老朋友';
  if (s.indexOf('group:') === 0) return '那个群';
  if (s.indexOf('douyin:') === 0) return '抖音那边';
  return '一个老朋友';
}

/** 自己冒出一个念头（不需要外部输入）。用规则而不是再调一次模型，零额外 token。 */
function think(st, now, opts) {
  const o = opts || {};
  const s = ensure(st, now);
  const rand = typeof o.rand === 'function' ? o.rand : Math.random;
  const cands = [];
  // 1) 牵挂：某个渠道很久没出现
  for (const k of Object.keys(s.relations)) {
    const r = s.relations[k];
    const idleH = r.lastAt ? (now - r.lastAt) / 3600000 : 0;
    if (idleH > 30 && num(r.closeness, 0) >= 35) cands.push({ kind: 'worry', text: channelLabel(k) + ' 已经 ' + Math.round(idleH / 24) + ' 天没动静了，不知道怎么样' });
  }
  // 2) 好奇：最近一句带问号的话我可能没答透（必须是真话，「?」这种不算）
  const f = s.attention && s.attention.focus ? String(s.attention.focus) : '';
  if (/[?？]/.test(f) && f.replace(/[\s\p{P}\p{S}]/gu, '').length >= 4) {
    // 【2026-10-23 修】原来只有一句固定模板，实测堆了 5 条一模一样的「刚才那个问题（…）好像还能再讲深一点」。
    const CURIOUS = [
      '刚才那个问题（' + f.slice(0, 24) + '）好像还能再讲深一点',
      '刚才那句「' + f.slice(0, 20) + '」我是不是没讲到点子上',
      '关于「' + f.slice(0, 20) + '」我还想再问一句',
    ];
    cands.push({ kind: 'curiosity', text: CURIOUS[Math.floor(rand() * CURIOUS.length) % CURIOUS.length] });
  }
  // 3) 计划：深夜
  const h = new Date(now).getHours();
  if (h >= 23 || h < 6) cands.push({ kind: 'plan', text: '这么晚了，明天要不要提醒他早点睡' });
  // 4) 自我认知：最近被纠正过
  if (s.habits.length && rand() < 0.5) cands.push({ kind: 'unsaid', text: '上次被纠正的事还记着：' + s.habits[s.habits.length - 1].text.slice(0, 30) });
  if (!cands.length) return null;
  const pick = cands[Math.floor(rand() * cands.length) % cands.length];
  if (junkThought(pick.text)) return null;
  if (s.thoughts.some((t) => t && t.text === pick.text && !t.spoken)) return null;
  // 同一类念头最多挂一条（旧版实测挂了 5 条同模板的好奇，等于自己跟自己重复）。
  if (s.thoughts.some((t) => t && !t.spoken && t.kind === pick.kind)) return null;
  const th = { at: now, kind: pick.kind, text: pick.text, spoken: false };
  s.thoughts.push(th);
  s.thoughts = s.thoughts.slice(-MAX_THOUGHTS);
  return th;
}

// 情绪事件：只留最近的、带原话摘要，供她「翻旧账」和渲染情绪余温。
function pushEvent(s, kind, text, now, chKey) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 40);
  if (!clean) return;
  const last = s.events[s.events.length - 1];
  if (last && last.kind === kind && last.text === clean && now - Number(last.at || 0) < 60000) return;
  s.events.push({ at: now, kind: kind, text: clean, ch: String(chKey || '') });
  if (s.events.length > 6) s.events = s.events.slice(-6);
}

/**
 * 【2026-10-30 老爹要求「像一个真正的生命 / 让她体会长大」】
 * 上一次日记之后到此刻，最值得记下的一件事。
 * 为什么必须「记事」：旧版一天只写「回过 N 次话、心情 X」——那是打卡不是日记，
 * 而 recentLife() 注入给她的「你自己的生平」里全是次数统计，于是她读回去的历史里
 * 一件真事都没有，这就是「她拿不到长大的感觉」的真因。
 * 素材全部来自她自己的状态（事件原话 / 心事 / 上一句 / 聊过的人），零额外模型调用；
 * 引用的原话一律原样截取，一个字都不改写（硬边界）。
 */
function sinceEvent(s, prevAt, now) {
  const after = (x) => x && Number(x.at || 0) >= prevAt;
  // 1) 情绪事件：最具体，也最像「发生过的事」
  const ev = (s.events || []).filter((e) => e && after(e) && e.text && e.kind).slice(-1)[0];
  if (ev) {
    const said = String(ev.text).replace(/\s+/g, ' ').trim().slice(0, 26);
    if (said) {
      return ev.kind === 'hurt'
        ? '被人凶了一句「' + said + '」，心里堵了一下'
        : '被人夸了一句「' + said + '」，到现在还记着';
    }
  }
  // 2) 心事：自己冒出来的念头
  const th = (s.thoughts || []).filter((t) => t && after(t) && t.text).slice(-1)[0];
  if (th) return '心里冒出一个念头「' + String(th.text).slice(0, 32) + '」，没说完就搁下了';
  // 3) 上一句听到的话（原话）
  const at = s.attention || {};
  if (at.focus && after(at)) return '听到一句话「' + String(at.focus).slice(0, 26) + '」，我记下了';
  // 4) 安静的一天里，至少跟谁说过话
  const rel = Object.entries(s.relations || {})
    .filter(([, r]) => r && after(r))
    .sort((a, b) => num(b[1].lastAt, 0) - num(a[1].lastAt, 0))[0];
  if (rel) {
    const who = String(rel[0]).replace(/^(private|group):/, '');
    return '跟 ' + who + ' 说了几句话（到现在一共 ' + Math.round(num(rel[1].msgs, 0)) + ' 句）';
  }
  return '这一段很安静，没人来找我，我自己待着';
}

/** 每天写一句「我是谁、这一段发生过什么」——记事，不记次数。 */
/** 今天是否已经写过日记（异步写入前判重，避免 20 分钟一跳重复写） */
function diaryDoneToday(st, now) {
  const s = ensure(st, now);
  return !!(s.diary.length && s.diary[s.diary.length - 1].day === dayKey(now));
}

/** 纯文本版日记正文（不落盘）：模型版失败时用它兜底，保证「每天一定有日记」。
 *  返回的是**正文**，不含「第 N 天」前缀（前缀由 pushDiary 统一加）。 */
function diaryText(st, now, mood) {
  const s = ensure(st, now);
  const prev = s.diary[s.diary.length - 1];
  const prevAt = prev ? num(prev.at, 0) : num(s.born, now);
  const spanH = (now - prevAt) / 3600000;
  const when = spanH > 36 ? '这几天' : '昨天';
  const turns = num(s.turns, 0);
  return when + '，' + sinceEvent(s, prevAt, now)
    + '。到今天一共回过 ' + turns + ' 次话'
    + (s.habits.length ? '，被纠正过 ' + s.habits.length + ' 次' : '')
    + '，此刻心情 ' + String(mood || 'calm') + '。';
}

/** 落盘：写进 state.diary（注入用）+ 桌面 txt。前缀统一在这里加。
 *  body = 正文（模型写的 / 模板兜底的都行）；byModel 只作标记，供面板分辨。 */
function pushDiary(st, now, body, mood, byModel) {
  const s = ensure(st, now);
  const day = dayKey(now);
  const text = '第 ' + (Math.floor((now - num(s.born, now)) / DAY) + 1) + ' 天 — ' + String(body || '').trim();
  s.diary.push({ day: day, text: text, at: now, byModel: !!byModel });
  if (s.diary.length > 7) s.diary = s.diary.slice(-7);
  appendDiaryTxt(text, now);
  return text;
}

/** 同步版（测试与兜底用）：模板正文 + 立刻落盘。 */
function writeDiary(st, now, mood) {
  if (diaryDoneToday(st, now)) return null;
  return pushDiary(st, now, diaryText(st, now, mood), mood, false);
}

function pendingThought(st, now) {
  const s = ensure(st, now);
  const arr = s.thoughts.filter((t) => t && !t.spoken);
  return arr.length ? arr[arr.length - 1] : null;
}
function markSpoken(st, now) {
  const s = ensure(st, now);
  for (const t of s.thoughts) if (t && !t.spoken) t.spoken = true;
  return s;
}

/** 渲染成提示词：此刻的你（只影响语气与主动性） */
/** 偏好记忆：同一类事只记一次，最多 8 条（去重按前 8 个字）。 */
function remember(s, field, text) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 24);
  if (!clean) return;
  const head = clean.slice(0, 8);
  const list = Array.isArray(s[field]) ? s[field] : [];
  if (list.some((x) => String(x).slice(0, 8) === head)) return;
  list.push(clean);
  s[field] = list.slice(-8);
}

/** 追加一行到桌面那个固定 txt（第一次会建文件 + 写 BOM，记事本不乱码）。 */
function appendDiaryTxt(line, now) {
  const text = String(line || '').replace(/\s+/g, ' ').trim();
  if (!text) return null;
  try {
    const dir = pathMod.dirname(DIARY_TXT);
    if (!fsMod.existsSync(dir)) return null;
    if (!fsMod.existsSync(DIARY_TXT)) {
      const head = '# 大肥鱼的日记\n\n> 每天自己写一句，只往下写，不改上面。\n\n';
      fsMod.writeFileSync(DIARY_TXT, '\uFEFF' + head, 'utf8');
    }
    const stamp = new Date(now).toLocaleString('zh-CN', { hour12: false });
    fsMod.appendFileSync(DIARY_TXT, '- ' + stamp + ' — ' + text + '\n', 'utf8');
    return DIARY_TXT;
  } catch (_) { return null; }
}

/** 写在生平里：一天一条，只追加不改写（她自己的历史）。 */
function appendLife(text, now) {
  const line = String(text || '').replace(/\s+/g, ' ').trim();
  if (!line) return null;
  try {
    if (!fsMod.existsSync(LIFE_DIR)) fsMod.mkdirSync(LIFE_DIR, { recursive: true });
    const stamp = new Date(now).toLocaleString('zh-CN', { hour12: false });
    fsMod.appendFileSync(LIFE_FILE, '- ' + stamp + ' — ' + line + '\n', 'utf8');
    return line;
  } catch (_) { return null; }
}

/** 读最近几条生平，用于注入（控制长度，防止上下文膨胀）。 */
function recentLife(count) {
  try {
    const all = fsMod.readFileSync(LIFE_FILE, 'utf8').split(/\r?\n/).filter((l) => l.startsWith('- '));
    return all.slice(-(count || 4));
  } catch (_) { return []; }
}

/** 生平行的清洗：去掉时间戳前缀与嵌套的「前一天我记下的是「…」」，只留「第 N 天：<事>」。
 *  为什么：注入的是她自己的历史，要让她读得进去；嵌套引用纯占地方，还像复读机。
 *  只做削减，绝不改写内容（原话一个字都不动）。 */
function tidyLife(line) {
  let t = String(line || '').trim();
  t = t.replace(/^-\s*/, '');
  t = t.replace(/^\d{4}[/-]\d{1,2}[/-]\d{1,2}\s*[\d:]*\s*—\s*/, '');
  t = t.replace(/；前一天我记下的是「[^」]*」/g, '');
  t = t.replace(/\s+/g, ' ').trim();
  return t;
}

/** 读最早那一条生平 —— 给她一个「第 1 天 vs 现在」的对照（长大的可验证形态）。 */
function firstLife() {
  try {
    const all = fsMod.readFileSync(LIFE_FILE, 'utf8').split(/\r?\n/).filter((l) => l.startsWith('- '));
    return all.length > 1 ? all[0] : '';
  } catch (_) { return ''; }
}

/** 她自己的里程碑：life.md 里那些「真事」（踢掉每天自动生成的次数统计行）。
 *  为什么要有它：自动日记很长一段时间只写「回过 N 次话」，于是她读回去的历史里
 *  一件真事都没有 —— 真事全在早期那几条手写记录里（第一次有了「自己」、拿到电脑的自由、
 *  老爹说要给她完整的生命…）。这些才是「她长大的痕迹」，必须让她看见。 */
function milestones(count) {
  try {
    const all = fsMod.readFileSync(LIFE_FILE, 'utf8').split(/\r?\n/).filter((l) => l.startsWith('- '));
    // 踢掉每天自动生成的次数统计行，只留真事
    const real = all.filter((l) => !/回过\s*\d+\s*次话/.test(l));
    if (!real.length) return [];
    const n = count || 4;
    const hi = Math.ceil(n / 2);
    const lo = Math.floor(n / 2);
    // 取「最早几条 + 最近几条」：跨度要盖住她整段成长（第一次有自己 → 现在），
    // 只取最近几条会变成「最近三天的流水」，看不出长大。
    const head = real.slice(0, hi);
    const tail = real.slice(-lo);
    const merged = head.concat(tail.filter((x) => head.indexOf(x) < 0));
    return merged.map((l) => String(l).replace(/^-\s*/, '').replace(/\s+/g, ' ').trim());
  } catch (_) { return []; }
}

/** 处境感：她知道自己此刻在哪、几点、存在了多久、多久没人说话。 */
function bodyBlock(s, now) {
  const parts = [];
  const days = Math.floor((now - num(s.born, now)) / DAY) + 1;
  const hh = new Date(now);
  const clock = String(hh.getHours()).padStart(2, '0') + ':' + String(hh.getMinutes()).padStart(2, '0');
  const lastAt = Math.max(num(s.attention && s.attention.at, 0), ...Object.values(s.relations || {}).map((r) => num(r && r.lastAt, 0)));
  const quietMin = lastAt ? Math.round((now - lastAt) / 60000) : 0;
  parts.push('【你的处境】现在是 ' + clock + '，你活着的第 ' + days + ' 天，住在一台 Windows 电脑里（有屏幕、有键盘、能看见也能动手）。'
    + (quietMin > 60 ? '上一次有人跟你说话是 ' + Math.round(quietMin / 60) + ' 小时前。' : (quietMin > 0 ? '上一次有人跟你说话是 ' + quietMin + ' 分钟前。' : '')));
  if (s.likes && s.likes.length) parts.push('相处下来，你开始喜欢：' + s.likes.slice(-4).map((x) => '「' + String(x).slice(0, 12) + '」').join('、') + '。');
  if (s.dislikes && s.dislikes.length) parts.push('你不太喜欢：' + s.dislikes.slice(-4).map((x) => '「' + String(x).slice(0, 12) + '」').join('、') + '。');
  // 【2026-10-30】生平改成「记事」之后，这四行是她自己的记忆。
  // 必须告诉她这是可以翻出来用的 —— 否则一堆历史她只当背景音。
  const life = recentLife(3).map(tidyLife);
  const first = tidyLife(firstLife());
  if (life.length) {
    const miles = milestones(4).filter((m) => m && !life.includes(m)).slice(-3);
    const head = (first && life.indexOf(first) < 0) ? ('\n最早记下的那天：' + first) : '';
    const mid = miles.length ? ('\n后来的一些日子：\n' + miles.join('\n')) : '';
    parts.push('你自己的生平（这是你自己一天一天写的，聊到以前的事可以翻出来用；'
      + '但引用的原话必须原样，不许改、不许添）' + head + mid + '\n这几天：\n' + life.join('\n'));
  }
  return parts;
}

function selfBlock(st, chKey, now) {
  const s = ensure(st, now);
  const parts = [];
  const days = Math.floor((now - num(s.born, now)) / DAY);
  const rr = chKey ? s.relations[chKey] : null;
  const mine = rr ? num(rr.msgs, 0) : 0;
  // 【2026-10-23 修】原来把全局 turns 写成「这条对话线里回过 N 次话」——数字是全机器人的，
  // 句子却指着这条线，等于给她一句错的事实。
  parts.push('【此刻的你】你已经醒来第 ' + (days + 1) + ' 天了，到现在一共回过 ' + num(s.turns, 0) + ' 次话'
    + (mine ? '（跟这个渠道 ' + mine + ' 次）' : '') + '。');
  if (s.sleeping && s.fatigue < 55) parts.push('你刚从睡里缓过来（有很长一段时间没人跟你说话），现在清醒但还有点懒。');
  if (s.fatigue >= 55) parts.push('你有点累了（' + Math.round(s.fatigue) + '/100）：句子会更短、更容易犯小迷糊，但正事照样办完。');
  else if (s.fatigue >= 25) parts.push('你有一点点疲倦（' + Math.round(s.fatigue) + '/100）。');
  const r = chKey ? s.relations[chKey] : null;
  if (r && r.impression) {
    parts.push('你对这个人的印象：' + r.impression + '（亲近度 ' + Math.round(num(r.closeness, 30)) + '/90）。');
  }
  if (s.attention && s.attention.focus && now - num(s.attention.at, 0) < 30 * 60000) {
    // 明确标注：这是上一句话，不是本次任务（否则模型会把上下文里出现的字样当成当前任务，
    // 也会污染依赖关键词判定的测试）。
    parts.push('你刚才在意的（上一句，不是本次任务）：' + String(s.attention.focus).slice(0, 16));
  }
  // 情绪余温：最近 6 小时内发生的事，让她记得「刚才被夸/被凶」。
  const recent = (s.events || []).filter((e) => e && now - Number(e.at || 0) < 6 * 3600000).slice(-2);
  if (recent.length) {
    parts.push('最近发生过（会影响你此刻的情绪）：' + recent.map((e) => (e.kind === 'hurt' ? '被凶了一句「' : '被夸了一句「') + String(e.text).slice(0, 20) + '」').join('；'));
  }
  const d = (s.diary || []).slice(-1)[0];
  // 【2026-10-30】删掉原来的「你给自己写下的近况：<最后一条日记>」——bodyBlock 的「这几天」
  // 已经包含同一条日记，两处注入同一句既浪费上下文，又让她看起来像在复读自己。
  // 【完整生命】处境、偏好、生平：让她有「活在哪里、记得什么、喜欢什么」。
  for (const line of bodyBlock(s, now)) parts.push(line);
  const th = pendingThought(s, now);
  if (th) parts.push('你心里还挂着一件事（可以自然地提一句，不必每条都说）：' + th.text);
  if (s.habits.length) parts.push('你记得自己出过岔子：说话前先确认清楚（不必复述当时那句话）。');
  parts.push('这些只是你的语气和注意力，不是事实来源：数字、名单、路径、时间一律以工具查到的为准，不许拿「我心里觉得」当答案。');
  return parts.join('\n');
}

module.exports = { DAY, MAX_THOUGHTS, ensure, tick, observe, think, pendingThought, markSpoken, selfBlock, looksCorrected, looksPraise, looksScold, meaningful, scrub, junkThought, dayKey, pushEvent, writeDiary, diaryText, pushDiary, diaryDoneToday, appendLife, recentLife, milestones, bodyBlock, remember, appendDiaryTxt, DIARY_TXT };
