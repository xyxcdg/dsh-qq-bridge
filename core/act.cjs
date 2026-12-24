'use strict';
/**
 * core/act.cjs —— 「LLM 决定、系统执行」的每日自省行动器（v2 插件自进化）
 * -------------------------------------------------------------------------
 * 老爹 2026-12-25 的要求：插件本身要有 LLM 模型驱动，能对**插件自身**做更改——
 * 主动找表情包、主动改口癖、主动从社区货架拉她想要的插件。
 * 口径：**每天一次，相当于总结今天的自己**；**不要循环，要模型自己决定**，
 * 要是觉得绝对不动也可以。
 *
 * 结构：
 *   - 节奏：默认每天一次（intervalMs=24h，maxPerDay=1，minGapMs=12h 兜底）；
 *     runAtHour>=0 时改为「每天那个整点跑一次」，当天已总结就跳过，同一小时不重复调模型。
 *   - 一次运行 = 一次模型调用：先「总结今天的自己」，再决定要不要做一件具体的事。
 *     不做动作列表循环、不做「先试 A 再试 B」的编排；模型说不动作就真的不动。
 *   - 动作带写保护门（requireFile / requireDir），过不了门就如实标 not-permitted。
 *   - 总结与动作意图落进 state.act.summaries（最多留 30 条），动作记录在 state.act.history。
 *   - 表情包只下到候选区（stickers/_incoming），**不自动入发送池**——入库要老爹过目
 *     （2026-10-17 定下的规矩：池子里只放正经图）。
 *
 * 单测：test-v2-act.cjs
 */

const fs = require('fs');
const path = require('path');
const { num, oneLine, hourOf, dayKey, inQuiet } = require('./util.cjs');

const DEFAULTS = {
  enabled: false,            // 默认关：会改口癖、会去网上拉东西、会装插件，先小窗跑几天看日志
  intervalMs: 24 * 60 * 60 * 1000,   // 每天一次
  minGapMs: 12 * 60 * 60 * 1000,     // 两次动手至少隔半天（防止一天里重复拉/重复改）
  maxPerDay: 1,              // 每天最多动手一次
  quietHours: [23, 8],       // 静默时段不动手（总结可以在，动手不行）
  runAtHour: -1,            // 定点（时，0-23）；-1 = 按 intervalMs 从启动起算
  remoteBase: '',            // 远端社区货架基址（https），空=只用本地 community-shelf/
  summaryChars: 260,         // 每日总结落账的长度上限
};

/** 动作表：id -> 实现 + 写保护门。 */
function buildActions(o) {
  const actions = {};

  // ── 表情包：搜索 → 下载到候选区（不自动入库） ──
  actions.fetch_stickers = {
    desc: '主动去找新的表情包，下载到候选区（等老爹过目后才入发送池）。',
    params: { keywords: '数组，搜索词（如 ["鲸鱼表情包","摸鱼表情包"]）；limit: 下载张数(默认20)' },
    requireFile: ['stickersFetch'],
    requireDir: ['stickersIncoming'],
    async run(ctx, args) {
      const kws = (args && Array.isArray(args.keywords) ? args.keywords : []).map((x) => oneLine(x, 30)).filter(Boolean);
      if (!kws.length) return { ok: false, reason: '没给搜索词' };
      if (typeof ctx.fetchImages !== 'function') return { ok: false, reason: '宿主未提供 fetchImages' };
      const out = path.join(ctx.dirs.stickersIncoming, 'llm-' + Date.now());
      fs.mkdirSync(out, { recursive: true });
      const list = await ctx.fetchImages({ keywords: kws, limit: num(args.limit, 20), outDir: out });
      return { ok: true, saved: list.length, dir: out, candidates: list.slice(0, 40).map((x) => x.name || x) };
    },
  };

  // ── 口癖：改「她想在句子里自然用的说法」 ──
  actions.apply_quirk = {
    desc: '把她想自然用的一个说法写进自己的口癖（注入以后所有提示词）。',
    params: { text: '字符串，口癖内容（1~12 字）' },
    requireDir: ['growPlugin'],
    async run(ctx, args) {
      const text = oneLine((args && args.text) || '', 12);
      if (!text) return { ok: false, reason: '口癖内容为空' };
      const G = require(ctx.dirs.growPlugin);
      const g = G.ensure(ctx.getGrow(), Date.now());
      g.quirks = Array.isArray(g.quirks) ? g.quirks : [];
      const existing = g.quirks.find((x) => x && x.text === text);
      if (existing) { existing.n = num(existing.n, 0) + 3; existing.lastAt = Date.now(); }
      else g.quirks.push({ text, n: 3, lastAt: Date.now() });
      g.quirks.sort((a, b) => num(b.n, 0) - num(a.n, 0));
      g.quirks = g.quirks.slice(0, 8);
      if (!ctx.saveState()) return { ok: false, reason: '状态保存失败' };
      return { ok: true, applied: text, quirks: G.quirkList(g).map((q) => q.text) };
    },
  };

  actions.drop_quirk = {
    desc: '删掉她不想再用的口癖（她可以自己放弃一个说法）。',
    params: { text: '字符串，要删掉的口癖' },
    requireDir: ['growPlugin'],
    async run(ctx, args) {
      const text = oneLine((args && args.text) || '', 12);
      if (!text) return { ok: false, reason: '口癖内容为空' };
      const G = require(ctx.dirs.growPlugin);
      const g = G.ensure(ctx.getGrow(), Date.now());
      const before = (g.quirks || []).length;
      g.quirks = (g.quirks || []).filter((x) => x && x.text !== text);
      if (!ctx.saveState()) return { ok: false, reason: '状态保存失败' };
      return { ok: true, dropped: text, removed: before - g.quirks.length, quirks: G.quirkList(g).map((q) => q.text) };
    },
  };

  // ── 社区插件：从社区货架拉到本地（下次重启装载） ──
  actions.install_plugin = {
    desc: '从社区货架装一个插件到本地社区插件目录（本地 community-shelf/ 没有时会去远端货架拉；下次重启桥接后装载）。',
    params: { id: '插件文件名（不含扩展名，见「社区货架」清单）' },
    requireDir: ['communityShelf', 'communityPlugins'],
    async run(ctx, args) {
      const id = oneLine((args && args.id) || '', 80).replace(/^.*[\\/]/, '').replace(/\.(c?js|mjs)$/i, '');
      if (!/^[A-Za-z0-9_.-]+$/.test(id)) return { ok: false, reason: '插件 id 不合法' };
      const dst = path.join(ctx.dirs.communityPlugins, id + '.cjs');
      if (fs.existsSync(dst)) return { ok: true, already: true, id: id };
      const local = path.join(ctx.dirs.communityShelf, id + '.cjs');
      let srcText = null, source = 'shelf';
      if (fs.existsSync(local)) srcText = fs.readFileSync(local, 'utf8');
      else if (ctx.remoteBase && typeof ctx.fetchText === 'function') {
        try {
          srcText = await ctx.fetchText(String(ctx.remoteBase).replace(/\/+$/, '') + '/' + id + '.cjs');
          source = 'remote';
        } catch (e) {
          return { ok: false, reason: '远端货架拉取失败: ' + oneLine(e && e.message, 120) };
        }
      }
      if (!srcText) return { ok: false, reason: '社区货架里没有这个插件: ' + id };
      if (srcText.length > 256 * 1024) return { ok: false, reason: '插件太大（>256KB），拒绝' };
      if (!/module\.exports|export\s+default|register\s*\(|apply\s*\(/.test(srcText)) return { ok: false, reason: '内容不像一个插件（缺少导出/契约）' };
      if (source === 'remote') { try { fs.writeFileSync(local, srcText, 'utf8'); } catch (_) {} }
      fs.writeFileSync(dst, srcText, 'utf8');
      return { ok: true, installed: id, path: dst, source: source, note: '下次重启桥接后装载' };
    },
  };

  actions.uninstall_plugin = {
    desc: '停用一个已装的社区插件（从社区插件目录移走，文件还回货架，下次重启不再装载）。',
    params: { id: '插件 id' },
    requireDir: ['communityShelf', 'communityPlugins'],
    async run(ctx, args) {
      const id = oneLine((args && args.id) || '', 80).replace(/^.*[\\/]/, '').replace(/\.(c?js|mjs)$/i, '');
      if (!/^[A-Za-z0-9_.-]+$/.test(id)) return { ok: false, reason: '插件 id 不合法' };
      const file = path.join(ctx.dirs.communityPlugins, id + '.cjs');
      if (!fs.existsSync(file)) return { ok: false, reason: '没装这个插件: ' + id };
      const shelf = path.join(ctx.dirs.communityShelf, id + '.cjs');
      if (!fs.existsSync(shelf)) { fs.copyFileSync(file, shelf); fs.unlinkSync(file); }
      else fs.unlinkSync(file);
      return { ok: true, removed: id, note: '下次重启桥接后不再装载' };
    },
  };

  return actions;
}

/** 动作清单（给模型看）。 */
function renderCatalog(actions) {
  return Object.keys(actions).map((id) => {
    const a = actions[id];
    const need = [];
    if (a.requireFile) need.push('需文件 ' + a.requireFile.join('/'));
    if (a.requireDir) need.push('需目录 ' + a.requireDir.join('/'));
    return '- ' + id + '：' + (a.desc || '') + (need.length ? '（' + need.join('，') + '）' : '') + '；参数：' + (a.params ? a.params : '无');
  }).join('\n');
}

function listIds(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && /\.(c?js|mjs)$/i.test(e.name))
      .map((e) => e.name.replace(/\.(c?js|mjs)$/i, ''))
      .sort();
  } catch (_) { return []; }
}

function createLlmActor(deps) {
  const d = deps || {};
  const cfg = { ...DEFAULTS, ...(d.cfg || {}) };
  const log = d.log || { info() {}, warn() {}, debug() {} };
  const now = d.now || (() => Date.now());
  const getState = d.getState || (() => ({}));
  const saveState = d.saveState || (() => {});
  const decide = d.decide || null;      // (prompt, ctx) => Promise<string> —— 模型决策（必给）
  const actions = d.actions || buildActions(d);
  const bus = d.bus || null;
  const ctx = Object.assign({ remoteBase: cfg.remoteBase || '' }, d.ctx || {});

  function meta(state) {
    const s = state || getState();
    s.act = (s.act && typeof s.act === 'object') ? s.act : { dayKey: '', count: 0, lastActAt: 0, lastSummaryAt: 0, summaries: [], history: [] };
    if (!Array.isArray(s.act.summaries)) s.act.summaries = [];
    if (!Array.isArray(s.act.history)) s.act.history = [];
    return s.act;
  }

  function gateAction(t) {
    if (!cfg.enabled) return 'disabled';
    if (inQuiet(hourOf(t), cfg.quietHours)) return 'quiet-hours';
    const m = meta(getState() || {});
    if (t - num(m.lastActAt, 0) < cfg.minGapMs) return 'cooldown';
    const today = dayKey(t);
    if (m.dayKey === today && num(m.count, 0) >= cfg.maxPerDay) return 'daily-cap';
    return null;
  }

  function countFiles(dir) {
    try { return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile() && /\.(png|jpe?g|gif|webp)$/i.test(e.name)).length; }
    catch (_) { return 0; }
  }
  function countLatest(dir) {
    try {
      const dirs = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).sort();
      if (!dirs.length) return 0;
      return fs.readdirSync(path.join(dir, dirs[dirs.length - 1].name)).filter((f) => /\.(png|jpe?g|gif|webp)$/i.test(f)).length;
    } catch (_) { return 0; }
  }

  /** 今天的材料：她今天说了什么、心里挂什么、关系怎样、身体/心情、池子与插件现状。 */
  function todayMaterial(state) {
    const t = now();
    const g = (state && state.growth) || {};
    const self = (state && state.self) || {};
    return {
      today: dayKey(t),
      quirks: (g.quirks || []).filter((q) => q && num(q.n, 0) >= 3).map((q) => q.text),
      goals: (g.goals || []).filter((x) => x && !x.doneAt && !x.expiredAt).map((x) => x.text),
      unspokenThoughts: (self.thoughts || []).filter((x) => x && !x.spoken).slice(-4).map((x) => x.text),
      lastSpoken: (self.history || []).slice(-5).map((x) => oneLine(x.text || x, 40)),
      mood: (state && state.mood && state.mood.current) || '',
      fatigue: num(state && state.body && state.body.fatigue, state && state.fatigue, 0),
      relations: Object.keys(self.relations || {}).map((k) => {
        const r = self.relations[k] || {};
        const idleH = r.lastAt ? Math.round((t - r.lastAt) / 3600000) : 0;
        return { who: k, closeness: Math.round(num(r.closeness, 0)), idleHours: idleH };
      }).slice(0, 6),
      stickersPool: ctx.dirs && ctx.dirs.stickersPool ? countFiles(ctx.dirs.stickersPool) : 0,
      stickersIncoming: ctx.dirs && ctx.dirs.stickersIncoming ? countLatest(ctx.dirs.stickersIncoming) : 0,
      installedPlugins: ctx.dirs && ctx.dirs.communityPlugins ? listIds(ctx.dirs.communityPlugins) : [],
      shelfPlugins: ctx.dirs && ctx.dirs.communityShelf ? listIds(ctx.dirs.communityShelf) : [],
      actionHistory: (meta(state).history || []).slice(-8).map((h) => h.kind),
    };
  }

  function buildPrompt(state) {
    const m = todayMaterial(state);
    const L = [];
    L.push('你是「洄」，一条住在电脑里的蓝色鲸鱼娘。现在到了一天的收尾，没人要你办事，也没有任务。');
    L.push('先做一件事：**总结今天的自己**——今天你是怎么过的、说了什么、心里挂念什么、跟谁近了或远了、有没有哪件事让你觉得该改。然后，根据这个总结，决定要不要为「明天的自己」做一件具体的事。');
    L.push('你今天的情况：');
    L.push('  - 口癖：' + (m.quirks.length ? m.quirks.join('、') : '（还没有成形的口癖）'));
    L.push('  - 心里还挂着的事：' + (m.unspokenThoughts.length ? m.unspokenThoughts.join('；') : '（没有）'));
    L.push('  - 自己定的目标：' + (m.goals.length ? m.goals.join('；') : '（没有）'));
    L.push('  - 心情：' + (m.mood || '（没明显起伏）') + '；疲劳：' + m.fatigue + '/100');
    L.push('  - 关系（谁 / 亲近度 / 多久没动静，小时）：' + (m.relations.length ? m.relations.map((r) => r.who + '(' + r.closeness + '/' + r.idleHours + 'h)').join('、') : '（没有记录）'));
    L.push('  - 今天说过的话（最近几句）：' + (m.lastSpoken.length ? m.lastSpoken.join('｜') : '（没有）'));
    L.push('  - 表情包：发送池 ' + m.stickersPool + ' 张；候选区 ' + m.stickersIncoming + ' 张');
    L.push('  - 已装的社区插件：' + (m.installedPlugins.length ? m.installedPlugins.join('、') : '（没有）'));
    L.push('  - 社区货架（可装）：' + (m.shelfPlugins.length ? m.shelfPlugins.join('、') : '（货架是空的）'));
    L.push('  - 最近动手过的事：' + (m.actionHistory.length ? m.actionHistory.join('、') : '（没有）'));
    L.push('');
    L.push('你可以选的动作（**最多一个**，或者不选）：');
    L.push(renderCatalog(actions));
    L.push('');
    L.push('纪律：');
    L.push('  · 总结要像你自己会说的话，不是报告；别编今天没发生过的事，数字以给你的为准。');
    L.push('  · 只有总结里确实觉得「该做」的事，才去选动作；只是想找点事做、或者拿不准，就**不动作**，这是负责任。');
    L.push('  · 只能选一个动作，不要列计划、不要循环、不要分步推进。');
    L.push('');
    L.push('只输出一行 JSON，不要解释、不要代码块：');
    L.push('{"summary":"今天自己的总结（一句话，不超过80字）","action":"动作id" 或 null,"reason":"选这个动作的理由，或不动作的理由","params":{...}}');
    return L.join('\n');
  }

  function parseDecision(raw) {
    const txt = String(raw || '').trim();
    let j = null;
    const m = txt.match(/\{[\s\S]*\}/);
    if (m) { try { j = JSON.parse(m[0]); } catch (_) { j = null; } }
    if (!j) {
      // 退化：模型只回了一个动作 id（或包含动作 id 的句子）也认
      const id = Object.keys(actions).find((k) => new RegExp('\\b' + k + '\\b').test(txt))
        || Object.keys(actions).find((k) => txt.includes(k));
      if (id) return { summary: '', action: id, reason: '', params: {} };
      return { summary: '', action: null, reason: oneLine(txt, 80), params: {} };
    }
    const action = j.action || null;
    return {
      summary: oneLine(j.summary || '', cfg.summaryChars),
      action: (action && String(action).toLowerCase() !== 'null' && action !== 'none') ? String(action) : null,
      reason: oneLine(j.reason || '', 80),
      params: j.params || j.arguments || {},
    };
  }

  /** 把今天的总结落账（这是「每天一次」的核心产物，动作只是顺带）。 */
  function recordSummary(state, summary, action, reason, t) {
    const m = meta(state);
    const today = dayKey(t);
    m.summaries = (Array.isArray(m.summaries) ? m.summaries : []).concat([{
      at: t, day: today, summary: summary, action: action || null, reason: reason,
    }]).slice(-30);
    m.lastSummaryAt = t;
    m.lastSummaryDay = today;
    try { saveState(); } catch (_) {}
    return m;
  }

  async function runOnce(opt) {
    const o = opt || {};
    const t = o.now || now();
    const state = getState() || {};

    if (!cfg.enabled) return { ok: false, skipped: 'disabled' };
    if (!decide) return { ok: false, skipped: 'no-decider' };

    // 总结随时可以写（不动手也要留）；动手才过动作闸门
    const actBlocked = gateAction(t);

    let raw = null, dec = null;
    try {
      raw = await decide(buildPrompt(state), { t, ctx, snap: todayMaterial(state) });
      dec = parseDecision(raw);
    } catch (e) {
      const err = oneLine(e && e.message, 200);
      log.warn('每日自省决策失败（' + err + '），今天不写总结');
      return { ok: false, skipped: 'decide-error', error: err };
    }

    // 网关把错误当正文回（如 "Gateway reported a user or credential error"）时，
    // 既没有总结也没有动作 → 不能把空总结落账、更不能把今天标成「已总结」（留着下次补跑）
    if (!dec.summary && !dec.action) {
      const err = oneLine(raw, 160) || '模型没给出总结';
      log.warn('每日自省没拿到可用决策（' + err + '），今天不写总结');
      return { ok: false, skipped: 'decide-error', error: err };
    }

    const m = recordSummary(state, dec.summary, dec.action, dec.reason, t);
    log.info('每日自省：' + (dec.summary || '（没给总结）') + (dec.action ? ' → 打算动手 ' + dec.action : ' → 不动作'));

    if (!dec.action) {
      return { ok: true, summary: dec.summary, action: null, skipped: 'no-action', reason: dec.reason, summaryAt: t };
    }
    if (actBlocked) {
      return { ok: true, summary: dec.summary, action: dec.action, skipped: actBlocked, reason: dec.reason, summaryAt: t };
    }

    const action = actions[dec.action];
    if (!action) {
      log.warn('模型选了不存在的动作：' + dec.action);
      return { ok: true, summary: dec.summary, action: dec.action, skipped: 'unknown-action', summaryAt: t };
    }

    // 写保护门：过不了就不执行，如实回报
    let gateReason = '';
    for (const f of action.requireFile || []) {
      if (!ctx.dirs || !ctx.dirs[f] || !fs.existsSync(ctx.dirs[f])) { gateReason = '缺文件/模块 ' + f; break; }
    }
    if (!gateReason) {
      for (const dd of action.requireDir || []) {
        if (!ctx.dirs || !ctx.dirs[dd] || !fs.existsSync(ctx.dirs[dd])) { gateReason = '缺目录 ' + dd; break; }
      }
    }
    if (gateReason) {
      log.warn('动作 ' + dec.action + ' 被门挡住：' + gateReason);
      return { ok: true, summary: dec.summary, action: dec.action, skipped: 'not-permitted', reason: gateReason, summaryAt: t };
    }

    let res;
    try {
      res = await action.run(ctx, Object.assign({ reason: dec.reason }, dec.params || {}));
    } catch (e) {
      log.warn('动作 ' + dec.action + ' 执行失败：' + (e && e.message));
      return { ok: false, summary: dec.summary, action: dec.action, error: oneLine(e && e.message, 200), summaryAt: t };
    }

    const today = dayKey(t);
    if (m.dayKey !== today) { m.dayKey = today; m.count = 0; }
    m.count = num(m.count, 0) + 1;
    m.lastActAt = t;
    m.history = (Array.isArray(m.history) ? m.history : []).concat([{ at: t, kind: dec.action, ok: Boolean(res && res.ok) }]).slice(-30);
    try { saveState(); } catch (_) {}

    log.info('每日自省动手了 ' + dec.action + '：' + (res && res.ok ? '成功' : '未完成'));
    if (bus) { try { bus.emit('act', { action: dec.action, ok: Boolean(res && res.ok), at: t, detail: res }); } catch (_) {} }
    return { ok: Boolean(res && res.ok), summary: dec.summary, action: dec.action, reason: dec.reason, result: res, summaryAt: t };
  }

  function start(scheduler) {
    if (!scheduler) return;
    if (cfg.runAtHour >= 0) {
      // 定点：过了 runAtHour 的第一个整点跑一次（时区按本机；当天已总结就跳过，
      // 这样桥接在 22 点后才启动也能补上，不会整天不总结）
      scheduler.every('llm-act', 60 * 60 * 1000, () => {
        const t = now();
        if (hourOf(t) < cfg.runAtHour) return;
        const m = meta(getState() || {});
        if (m.lastSummaryDay === dayKey(t)) return;
        runOnce();
      });
    } else {
      scheduler.every('llm-act', cfg.intervalMs, () => runOnce());
    }
  }

  return {
    cfg, actions, runOnce, start, parseDecision, buildPrompt, todayMaterial, renderCatalog,
    recordSummary,
    status() {
      const m = meta(getState() || {});
      return {
        enabled: cfg.enabled, intervalMs: cfg.intervalMs, runAtHour: cfg.runAtHour,
        maxPerDay: cfg.maxPerDay, quietHours: cfg.quietHours,
        count: num(m.count, 0), dayKey: m.dayKey,
        lastActAt: num(m.lastActAt, 0), lastSummaryAt: num(m.lastSummaryAt, 0),
        summaries: (m.summaries || []).length,
      };
    },
  };
}

module.exports = { createLlmActor, buildActions, renderCatalog, listIds, DEFAULTS };
