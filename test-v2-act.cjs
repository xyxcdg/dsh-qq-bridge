'use strict';
/**
 * test-v2-act.cjs —— core/act.cjs（每日自省行动器）单测
 * 钉住的关键行为：
 *   1) 每天一次：maxPerDay=1，同日第二次动手被 daily-cap 挡；
 *   2) 模型自己决定：每次运行只有一次决策调用；模型说不动作就真的不动；
 *   3) 写保护门：缺文件/缺目录时如实标 not-permitted，绝不偷偷放宽；
 *   4) 总结落账：即使不动作，今天的总结也写进 state.act.summaries；
 *   5) 动作：改口癖、从社区货架装/卸插件（本地+远端货架）；
 *   6) 定时：runAtHour 过了点且当天未总结才跑，同一天不重复调模型。
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createLlmActor, buildActions, renderCatalog, listIds } = require('./core/act.cjs');

let passed = 0, failed = 0;
const tests = [];
function t(name, fn) { tests.push({ name, fn }); }

function sandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-act-'));
  const dirs = {
    root,
    stickersPool: path.join(root, 'stickers', 'memes', 'web'),
    stickersIncoming: path.join(root, 'stickers', '_incoming'),
    communityShelf: path.join(root, 'community-shelf'),
    communityPlugins: path.join(root, 'community-plugins'),
    growPlugin: path.join(root, 'grow.cjs'),
    stickersFetch: path.join(root, 'stickers-fetch.cjs'),
  };
  fs.mkdirSync(dirs.stickersPool, { recursive: true });
  fs.mkdirSync(dirs.stickersIncoming, { recursive: true });
  fs.mkdirSync(dirs.communityShelf, { recursive: true });
  fs.mkdirSync(dirs.communityPlugins, { recursive: true });
  // grow.cjs：极简替身（ensure / quirkList）
  fs.writeFileSync(dirs.growPlugin, [
    "'use strict';",
    "module.exports = {",
    "  ensure(g, now) { const s = g && typeof g === 'object' ? g : {}; s.quirks = Array.isArray(s.quirks) ? s.quirks : []; s.goals = Array.isArray(s.goals) ? s.goals : []; return s; },",
    "  quirkList(g) { return (g.quirks || []).filter((q) => q && Number(q.n) >= 3).slice(0, 4).map((q) => q.text); },",
    "};",
  ].join('\n'));
  fs.writeFileSync(dirs.stickersFetch, [
    "'use strict';",
    "module.exports = { listIncoming() { return { dir: null, files: [] }; }, async fetchImages() { return []; } };",
  ].join('\n'));
  return { root, dirs };
}

function makeCtx(sb, extra) {
  return Object.assign({
    dirs: sb.dirs,
    getGrow: () => (sb.state.growth || {}),
    saveState: () => { sb.saved = (sb.saved || 0) + 1; return true; },
    config: () => ({ plugins: { allow: sb.allow || [] } }),
    hasCap: () => true,
    fetchImages: async (o) => [{ name: 'a.png', path: path.join(o.outDir, 'a.png') }],
  }, extra || {});
}

// ── 默认配置 / 动作清单 ──
t('动作清单里有 5 个动作，且都带文件/目录门', () => {
  const a = buildActions({});
  const ids = Object.keys(a).sort();
  assert.deepStrictEqual(ids, ['apply_quirk', 'drop_quirk', 'fetch_stickers', 'install_plugin', 'uninstall_plugin'].sort());
  for (const id of ids) {
    const act = a[id];
    const hasGate = (act.requireFile && act.requireFile.length) || (act.requireDir && act.requireDir.length);
    assert.ok(hasGate, id + ' 没有门');
    assert.strictEqual(typeof act.run, 'function', id + ' 没有 run');
  }
});

t('renderCatalog 列出每个动作与其门', () => {
  const txt = renderCatalog(buildActions({}));
  for (const id of Object.keys(buildActions({}))) assert.ok(txt.includes(id), '缺 ' + id);
  assert.ok(txt.includes('需文件') && txt.includes('需目录'), '没写文件/目录门');
});

t('listIds 列出目录里的插件 id', () => {
  const sb = sandbox();
  fs.writeFileSync(path.join(sb.dirs.communityShelf, 'alpha.cjs'), 'module.exports={};');
  fs.writeFileSync(path.join(sb.dirs.communityShelf, 'beta.cjs'), 'module.exports={};');
  fs.writeFileSync(path.join(sb.dirs.communityShelf, 'README.md'), '# r');
  assert.deepStrictEqual(listIds(sb.dirs.communityShelf), ['alpha', 'beta']);
});

// ── 决策解析 ──
t('parseDecision：标准 JSON', () => {
  const actor = createLlmActor({});
  const dec = actor.parseDecision('{"summary":"今天挺好","action":"apply_quirk","reason":"想换说法","params":{"text":"好耶"}}');
  assert.strictEqual(dec.action, 'apply_quirk');
  assert.strictEqual(dec.summary, '今天挺好');
  assert.deepStrictEqual(dec.params, { text: '好耶' });
});

t('parseDecision：action 为 null / none / 空串 都算不动作', () => {
  const actor = createLlmActor({});
  assert.strictEqual(actor.parseDecision('{"summary":"s","action":null,"reason":"不想动"}').action, null);
  assert.strictEqual(actor.parseDecision('{"summary":"s","action":"none","reason":"r"}').action, null);
  assert.strictEqual(actor.parseDecision('{"summary":"s","action":"","reason":"r"}').action, null);
});

t('parseDecision：退化纯文本只认动作 id', () => {
  const actor = createLlmActor({});
  const dec = actor.parseDecision('我想改口癖，选 apply_quirk');
  assert.strictEqual(dec.action, 'apply_quirk');
});

t('parseDecision：无 JSON 也无动作 id → 不动作', () => {
  const actor = createLlmActor({});
  const dec = actor.parseDecision('今天什么都没想干');
  assert.strictEqual(dec.action, null);
});

// ── 每日一次 / 闸门 ──
function newActor(sb, decide, cfgOverride) {
  const cfg = Object.assign({ enabled: true, intervalMs: 86400000, minGapMs: 1, maxPerDay: 1, quietHours: [23, 8] }, cfgOverride || {});
  const calls = { n: 0, prompt: null };
  const dec = async (prompt) => { calls.n++; calls.prompt = prompt; return decide(prompt); };
  const actor = createLlmActor({
    cfg, log: { info() {}, warn() {}, debug() {} },
    getState: () => sb.state, saveState: () => { sb.saved = (sb.saved || 0) + 1; },
    decide: dec, ctx: makeCtx(sb),
  });
  return { actor, calls };
}

t('每天一次：maxPerDay=1，第二次同日动手被闸门挡住', async () => {
  const sb = sandbox(); sb.state = { act: { dayKey: '', count: 0, lastActAt: 0 } };
  const { actor, calls } = newActor(sb, () => '{"summary":"s","action":"apply_quirk","reason":"r","params":{"text":"好耶"}}');
  const r1 = await actor.runOnce({ now: Date.parse('2026-12-25T10:00:00+08:00') });
  assert.strictEqual(r1.action, 'apply_quirk');
  assert.strictEqual(r1.ok, true);
  assert.strictEqual(calls.n, 1, '只应有一次模型调用');
  const r2 = await actor.runOnce({ now: Date.parse('2026-12-25T10:05:00+08:00') });
  assert.strictEqual(r2.skipped, 'daily-cap', '同日第二次应被 daily-cap 挡');
  assert.strictEqual(calls.n, 2, '总结仍会问模型，但动作被挡');
});

t('静默时段只写总结、不动手', async () => {
  const sb = sandbox(); sb.state = {};
  const { actor } = newActor(sb, () => '{"summary":"深夜了","action":"apply_quirk","reason":"r","params":{"text":"好耶"}}');
  const r = await actor.runOnce({ now: Date.parse('2026-12-25T03:00:00+08:00') });
  assert.strictEqual(r.skipped, 'quiet-hours');
  assert.strictEqual(r.action, 'apply_quirk', '总结与动作意图仍记录');
  assert.ok((sb.state.growth && sb.state.growth.quirks || []).every((q) => q.text !== '好耶'), '静默时段不该真改口癖');
});

t('enabled=false 时不动也不写', async () => {
  const sb = sandbox(); sb.state = {};
  const { actor, calls } = newActor(sb, () => '{"summary":"s","action":null,"reason":"r"}', { enabled: false });
  const r = await actor.runOnce({ now: Date.parse('2026-12-25T10:00:00+08:00') });
  assert.strictEqual(r.skipped, 'disabled');
  assert.strictEqual(calls.n, 0, '关了就不该调模型');
});

t('模型决定不动作：只写总结，不调任何动作', async () => {
  const sb = sandbox(); sb.state = {};
  const { actor, calls } = newActor(sb, () => '{"summary":"今天挺平静，不用动","action":null,"reason":"没什么要改的"}');
  const r = await actor.runOnce({ now: Date.parse('2026-12-25T10:00:00+08:00') });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.skipped, 'no-action');
  assert.strictEqual(r.summary, '今天挺平静，不用动');
  assert.strictEqual(calls.n, 1, '只有一次模型调用（没有循环）');
  assert.strictEqual(sb.state.act.summaries.length, 1, '总结落账');
  assert.strictEqual(sb.state.act.count, 0, '没动手就不计次数');
});

// ── 动作门 ──
t('动作门：缺目录 communityShelf 时 install_plugin 不执行', async () => {
  const sb = sandbox(); sb.state = {};
  const ctx = makeCtx(sb, { dirs: Object.assign({}, sb.dirs, { communityShelf: path.join(sb.dirs.root, 'no-shelf') }) });
  const a = createLlmActor({
    cfg: { enabled: true, minGapMs: 1, maxPerDay: 1, quietHours: [23, 8] },
    log: { info() {}, warn() {}, debug() {} },
    getState: () => sb.state, saveState: () => {},
    decide: async () => '{"summary":"s","action":"install_plugin","reason":"r","params":{"id":"hello"}}',
    ctx,
  });
  const r = await a.runOnce({ now: Date.parse('2026-12-25T10:00:00+08:00') });
  assert.strictEqual(r.skipped, 'not-permitted');
  assert.ok(r.reason.includes('communityShelf'), 'reason 应说明缺目录');
});

t('动作门：缺文件时 fetch_stickers 不执行', async () => {
  const sb = sandbox(); sb.state = {};
  const ctx = makeCtx(sb, { dirs: Object.assign({}, sb.dirs, { stickersFetch: path.join(sb.dirs.root, 'nope.cjs') }) });
  const a = createLlmActor({
    cfg: { enabled: true, minGapMs: 1, maxPerDay: 1, quietHours: [23, 8] },
    log: { info() {}, warn() {}, debug() {} },
    getState: () => sb.state, saveState: () => {},
    decide: async () => '{"summary":"s","action":"fetch_stickers","reason":"r","params":{"keywords":["鲸鱼"]}}',
    ctx,
  });
  const r = await a.runOnce({ now: Date.parse('2026-12-25T10:00:00+08:00') });
  assert.strictEqual(r.skipped, 'not-permitted');
  assert.ok(r.reason.includes('stickersFetch'), 'reason 应说明缺文件');
});

t('动作门：缺文件 growPlugin 时 apply_quirk 不执行', async () => {
  const sb = sandbox(); sb.state = {};
  const ctx = makeCtx(sb, { dirs: Object.assign({}, sb.dirs, { growPlugin: path.join(sb.dirs.root, 'no-grow.cjs') }) });
  const a = createLlmActor({
    cfg: { enabled: true, minGapMs: 1, maxPerDay: 1, quietHours: [23, 8] },
    log: { info() {}, warn() {}, debug() {} },
    getState: () => sb.state, saveState: () => {},
    decide: async () => '{"summary":"s","action":"apply_quirk","reason":"r","params":{"text":"好耶"}}',
    ctx,
  });
  const r = await a.runOnce({ now: Date.parse('2026-12-25T10:00:00+08:00') });
  assert.strictEqual(r.skipped, 'not-permitted');
});

t('动作门通过时 apply_quirk 真的写进 state.growth.quirks', async () => {
  const sb = sandbox(); sb.state = { growth: {} };
  const a = createLlmActor({
    cfg: { enabled: true, minGapMs: 1, maxPerDay: 1, quietHours: [23, 8] },
    log: { info() {}, warn() {}, debug() {} },
    getState: () => sb.state, saveState: () => { sb.saved = (sb.saved || 0) + 1; },
    decide: async () => '{"summary":"s","action":"apply_quirk","reason":"想换个说法","params":{"text":"好耶"}}',
    ctx: makeCtx(sb),
  });
  const r = await a.runOnce({ now: Date.parse('2026-12-25T10:00:00+08:00') });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.action, 'apply_quirk');
  assert.ok((sb.state.growth.quirks || []).some((q) => q.text === '好耶'), '口癖应写进 growth');
  assert.strictEqual(sb.state.act.count, 1);
});

t('install_plugin 从本地货架复制到 community-plugins', async () => {
  const sb = sandbox(); sb.state = {};
  fs.writeFileSync(path.join(sb.dirs.communityShelf, 'quote.cjs'), "'use strict'; module.exports = { id: 'quote', register(ctx) {} };");
  const a = createLlmActor({
    cfg: { enabled: true, minGapMs: 1, maxPerDay: 1, quietHours: [23, 8] },
    log: { info() {}, warn() {}, debug() {} },
    getState: () => sb.state, saveState: () => {},
    decide: async () => '{"summary":"s","action":"install_plugin","reason":"想要随机短句","params":{"id":"quote"}}',
    ctx: makeCtx(sb),
  });
  const r = await a.runOnce({ now: Date.parse('2026-12-25T10:00:00+08:00') });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.result.installed, 'quote');
  assert.strictEqual(r.result.source, 'shelf');
  assert.ok(fs.existsSync(path.join(sb.dirs.communityPlugins, 'quote.cjs')));
});

t('install_plugin 已装过返回 already，不重复写', async () => {
  const sb = sandbox(); sb.state = {};
  const dst = path.join(sb.dirs.communityPlugins, 'quote.cjs');
  fs.writeFileSync(dst, 'old');
  const a = createLlmActor({
    cfg: { enabled: true, minGapMs: 1, maxPerDay: 1, quietHours: [23, 8] },
    log: { info() {}, warn() {}, debug() {} },
    getState: () => sb.state, saveState: () => {},
    decide: async () => '{"summary":"s","action":"install_plugin","reason":"r","params":{"id":"quote"}}',
    ctx: makeCtx(sb),
  });
  const r = await a.runOnce({ now: Date.parse('2026-12-25T10:00:00+08:00') });
  assert.strictEqual(r.result.already, true);
  assert.strictEqual(fs.readFileSync(dst, 'utf8'), 'old');
});

t('install_plugin 本地没有时从远端货架拉取', async () => {
  const sb = sandbox(); sb.state = {};
  const a = createLlmActor({
    cfg: { enabled: true, minGapMs: 1, maxPerDay: 1, quietHours: [23, 8], remoteBase: 'https://example.invalid/shelf/' },
    log: { info() {}, warn() {}, debug() {} },
    getState: () => sb.state, saveState: () => {},
    decide: async () => '{"summary":"s","action":"install_plugin","reason":"r","params":{"id":"clock"}}',
    ctx: makeCtx(sb, { fetchText: async (url) => { assert.ok(url.endsWith('/clock.cjs')); return "'use strict'; module.exports = { id: 'clock', register() {} };"; } }),
  });
  const r = await a.runOnce({ now: Date.parse('2026-12-25T10:00:00+08:00') });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.result.source, 'remote');
  assert.ok(fs.existsSync(path.join(sb.dirs.communityPlugins, 'clock.cjs')));
  assert.ok(fs.existsSync(path.join(sb.dirs.communityShelf, 'clock.cjs')), '远端拉到的应落本地货架缓存');
});

t('uninstall_plugin 把已装插件移回货架', async () => {
  const sb = sandbox(); sb.state = {};
  fs.writeFileSync(path.join(sb.dirs.communityPlugins, 'quote.cjs'), 'x');
  const a = createLlmActor({
    cfg: { enabled: true, minGapMs: 1, maxPerDay: 1, quietHours: [23, 8] },
    log: { info() {}, warn() {}, debug() {} },
    getState: () => sb.state, saveState: () => {},
    decide: async () => '{"summary":"s","action":"uninstall_plugin","reason":"r","params":{"id":"quote"}}',
    ctx: makeCtx(sb),
  });
  const r = await a.runOnce({ now: Date.parse('2026-12-25T10:00:00+08:00') });
  assert.strictEqual(r.ok, true);
  assert.ok(!fs.existsSync(path.join(sb.dirs.communityPlugins, 'quote.cjs')));
  assert.ok(fs.existsSync(path.join(sb.dirs.communityShelf, 'quote.cjs')));
});

t('模型选了不存在的动作 → unknown-action，不抛错', async () => {
  const sb = sandbox(); sb.state = {};
  const { actor } = newActor(sb, () => '{"summary":"s","action":"fly_to_moon","reason":"r"}');
  const r = await actor.runOnce({ now: Date.parse('2026-12-25T10:00:00+08:00') });
  assert.strictEqual(r.skipped, 'unknown-action');
});

t('决策抛错 → 如实回报且不写总结', async () => {
  const sb = sandbox(); sb.state = {};
  const a = createLlmActor({
    cfg: { enabled: true, minGapMs: 1, maxPerDay: 1, quietHours: [23, 8] },
    log: { info() {}, warn() {}, debug() {} },
    getState: () => sb.state, saveState: () => {},
    decide: async () => { throw new Error('网关 502'); },
    ctx: makeCtx(sb),
  });
  const r = await a.runOnce({ now: Date.parse('2026-12-25T10:00:00+08:00') });
  assert.strictEqual(r.skipped, 'decide-error');
  assert.ok(r.error.includes('502'));
  assert.strictEqual((sb.state.act && sb.state.act.summaries || []).length, 0, '决策失败不该写总结');
});

t('模型回错误文本（空总结且无动作）→ decide-error，不写空总结', async () => {
  const sb = sandbox(); sb.state = {};
  const { actor } = newActor(sb, () => 'Gateway reported a user or credential error');
  const r = await actor.runOnce({ now: Date.parse('2026-12-25T10:00:00+08:00') });
  assert.strictEqual(r.skipped, 'decide-error');
  assert.strictEqual((sb.state.act && sb.state.act.summaries || []).length, 0, '空总结不该落账');
  assert.ok(!sb.state.act.lastSummaryDay, '不该把今天标成已总结');
});

t('prompt 里包含「总结今天的自己」的指令与全部现状字段', async () => {
  const sb = sandbox(); sb.state = {
    growth: { quirks: [{ text: '喵', n: 9 }], goals: [{ text: '学做菜', doneAt: 0 }] },
    self: { thoughts: [{ text: '想他了', spoken: false }], relations: { '1': { closeness: 70, lastAt: Date.now() - 5 * 3600000 } } },
    mood: { current: 'happy' },
  };
  fs.writeFileSync(path.join(sb.dirs.communityShelf, 'quote.cjs'), 'module.exports={};');
  const { actor, calls } = newActor(sb, () => '{"summary":"s","action":null,"reason":"r"}');
  await actor.runOnce({ now: Date.parse('2026-12-25T10:00:00+08:00') });
  const p = calls.prompt;
  assert.ok(p.includes('总结今天的自己'), '缺总结指令');
  assert.ok(p.includes('喵'), '缺口癖');
  assert.ok(p.includes('学做菜'), '缺目标');
  assert.ok(p.includes('想他了'), '缺心事');
  assert.ok(p.includes('最多一个'), '缺单动作纪律');
  assert.ok(p.includes('社区货架'), '缺社区货架段');
  assert.ok(p.includes('quote'), '缺货架插件清单');
});

t('无 decide 时直接 no-decider，不调用模型', async () => {
  const sb = sandbox(); sb.state = {};
  const a = createLlmActor({ cfg: { enabled: true }, getState: () => sb.state, saveState: () => {}, ctx: makeCtx(sb) });
  const r = await a.runOnce({ now: Date.parse('2026-12-25T10:00:00+08:00') });
  assert.strictEqual(r.skipped, 'no-decider');
});

t('status 反映配置与当日次数', async () => {
  const sb = sandbox(); sb.state = {};
  const { actor } = newActor(sb, () => '{"summary":"s","action":null,"reason":"r"}');
  const st = actor.status();
  assert.strictEqual(st.enabled, true);
  assert.strictEqual(st.maxPerDay, 1);
  assert.strictEqual(st.intervalMs, 86400000, '默认每天一次');
  assert.strictEqual(st.summaries, 0);
});

t('runAtHour：过了点且当天未总结才跑，同一天不重复调模型', async () => {
  const sb = sandbox(); sb.state = {};
  let nowTs = Date.parse('2026-12-25T21:00:00+08:00');
  let calls = 0;
  const actor = createLlmActor({
    cfg: { enabled: true, runAtHour: 22, minGapMs: 1, maxPerDay: 1, quietHours: [23, 8] },
    log: { info() {}, warn() {}, debug() {} },
    now: () => nowTs,
    getState: () => sb.state, saveState: () => {},
    decide: async () => { calls++; return '{"summary":"今天还行","action":null,"reason":"不用动"}'; },
    ctx: makeCtx(sb),
  });
  let tick = null;
  actor.start({ every(name, ms, fn) { tick = fn; } });
  assert.strictEqual(typeof tick, 'function');
  tick();
  await new Promise((r) => setTimeout(r, 10));
  assert.strictEqual(calls, 0, '21 点不该跑');
  nowTs = Date.parse('2026-12-25T22:30:00+08:00');
  tick();
  await new Promise((r) => setTimeout(r, 10));
  assert.strictEqual(calls, 1, '过了 22 点应跑一次');
  nowTs = Date.parse('2026-12-25T23:30:00+08:00');
  tick();
  await new Promise((r) => setTimeout(r, 10));
  assert.strictEqual(calls, 1, '同一天已总结不再调模型');
});

(async () => {
  for (const { name, fn } of tests) {
    try { await fn(); passed++; console.log('  ok  ' + name); }
    catch (e) { failed++; console.log('  FAIL ' + name + ' :: ' + (e && e.message)); }
  }
  console.log('\n' + passed + ' 通过 / ' + failed + ' 失败');
  process.exit(failed ? 1 : 0);
})();
