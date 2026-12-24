'use strict';
/**
 * test-v2-kernel.cjs —— v2 内核离线自检（零外部依赖：不连 QQ、不启 DSH）
 * 覆盖：util/store/bus/scheduler/capabilities/plugin-host/community/think/kernel 装配。
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('ok - ' + name); }
  else { fail++; console.error('FAIL - ' + name + (extra !== undefined ? ' :: ' + JSON.stringify(extra) : '')); }
}

const ROOT = __dirname;
const silentLog = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };

(async () => {
  // ---------- util ----------
  const U = require('./core/util.cjs');
  ok('clamp01 夹取', U.clamp01(1.4) === 1 && U.clamp01(-1) === 0 && U.clamp01(0.5) === 0.5);
  ok('inHourWindow 跨午夜', U.inHourWindow(2, 23, 8) === true && U.inHourWindow(12, 23, 8) === false);
  ok('oneLine 压行截断', U.oneLine('  a\n b\t c ', 100) === 'a b c');

  // ---------- store ----------
  const { createStore } = require('./core/store.cjs');
  const tmp = path.join(os.tmpdir(), 'v2store-' + process.pid + '.json');
  try { fs.unlinkSync(tmp); } catch (_) {}
  const store = createStore({ file: tmp, defaults: { a: 1, nested: { x: 1 } } });
  ok('store 默认值', store.get().a === 1);
  store.patch({ nested: { x: 2 }, b: 3 });
  const store2 = createStore({ file: tmp, defaults: { a: 1, nested: { x: 1 } } });
  ok('store 落盘+深合并', store2.get().nested.x === 2 && store2.get().b === 3);
  fs.writeFileSync(tmp, '{bad json', 'utf8');
  const store3 = createStore({ file: tmp, defaults: { a: 9 } });
  ok('store 坏 JSON 回落默认且备份', store3.get().a === 9 && fs.readdirSync(os.tmpdir()).some((f) => f.startsWith(path.basename(tmp) + '.bak-')));
  try { fs.unlinkSync(tmp); } catch (_) {}

  // ---------- bus ----------
  const { createBus } = require('./core/bus.cjs');
  const bus = createBus();
  let got = 0;
  bus.on('e', () => { got++; });
  bus.on('e', () => { throw new Error('boom'); }); // 应被隔离
  let wild = 0; bus.on('*', () => { wild++; });
  const r = bus.emit('e', { v: 1 });
  ok('bus 送达+错误隔离', got === 1 && r.delivered === 2 && r.failed === 1 && wild === 1);

  // ---------- scheduler ----------
  const { createScheduler } = require('./core/scheduler.cjs');
  const sch = createScheduler({ log: silentLog });
  sch.every('t1', 100000, () => {});
  ok('scheduler 注册与列举', sch.list().some((x) => x.name === 't1') && sch.active() === 1);
  sch.clearAll();
  ok('scheduler 清空', sch.active() === 0);

  // ---------- capabilities ----------
  const { createCapabilities } = require('./core/capabilities.cjs');
  const cap = createCapabilities({ log: silentLog });
  cap.register('demo.add', (a, b) => a + b);
  ok('cap 调用', cap.call('demo.add', 2, 3) === 5 && cap.has('demo.add'));
  let dupErr = false; try { cap.register('demo.add', () => 0); } catch (_) { dupErr = true; }
  ok('cap 拒绝重复注册', dupErr);
  let missErr = false; try { cap.call('nope.x'); } catch (_) { missErr = true; }
  ok('cap 缺能力报错', missErr);

  // ---------- plugin-host ----------
  const { createPluginHost } = require('./core/plugin-host.cjs');
  const cap2 = createCapabilities({ log: silentLog });
  const bus2 = createBus();
  const sch2 = createScheduler({ log: silentLog });
  const state2 = { get: () => ({}), save: () => {} };
  const host = createPluginHost({ root: path.join(ROOT, 'packs'), services: { log: silentLog, bus: bus2, scheduler: sch2, state: state2, cap: cap2, app: {} } });
  const ph = host.load();
  ok('packs 全部装载', ph.failed === 0, ph.plugins.filter((p) => !p.ok));
  ok('packs 注册 mind.ponder', cap2.has('mind.ponder'));
  ok('packs 注册 speech.bubbles', cap2.has('speech.bubbles'));
  ok('packs 注册 exec.describe', cap2.has('exec.describe'));
  ok('exec.describe 报告 dsh=false（无注入）', cap2.call('exec.describe').dsh === false);

  // ---------- community ----------
  const { createCommunityHost } = require('./core/community.cjs');
  const cap3 = createCapabilities({ log: silentLog });
  const comm = createCommunityHost({ dirs: [path.join(ROOT, 'community-plugins')], log: silentLog, services: { bus: createBus(), scheduler: createScheduler({ log: silentLog }), state: { get: () => ({}), save() {} }, cap: cap3, app: {} }, runHooks: (h, p) => p });
  const ch = await comm.load();
  ok('社区插件全部装载', ch.failed === 0 && ch.loaded >= 2, ch.plugins);
  ok('社区插件注册了能力 community.hello', cap3.has('community.hello'));
  ok('community.hello 可调用', String(cap3.call('community.hello', 'x')).indexOf('hello') === 0);

  // ---------- kernel 装配（mock app，不启 DSH/QQ）----------
  const { createKernel } = require('./core/kernel.cjs');
  let mockState = { self: { thoughts: [] } };
  const kernel = createKernel({
    root: ROOT,
    config: { logLevel: 'error', think: { enabled: false }, plugins: { packsDir: 'packs', community: { dirs: ['community-plugins'] } } },
    app: {
      getState: () => mockState,
      saveState: () => {},
      sendMessage: () => ({ ok: true }),
      execDsh: async (p) => ({ text: 'dsh:' + String(p).slice(0, 8) }),
    },
  });
  const kh = await kernel.start();
  ok('kernel 健康', kh.ok === true, kh);
  ok('kernel exec.dsh 能力已注册', kernel.cap.has('exec.dsh'));
  ok('kernel exec.run 走 dsh', (await kernel.cap.call('exec.run', 'dsh', 'hi')).text.indexOf('dsh:') === 0);
  ok('kernel think 可用', kernel.cap.has('think.once'));
  ok('kernel act 装配可用', kernel.cap.has('act.once') && kernel.cap.has('act.status') && Boolean(kernel.health().act), kernel.health().act);
  kernel.stop();

  // ---------- think 引擎（force + 规则）----------
  const { createThinkEngine } = require('./core/think.cjs');
  const st = { self: { thoughts: [] }, think: null };
  const tk = createThinkEngine({
    log: silentLog, cfg: { enabled: true, useModel: false, quietHours: [0, 0], minGapMs: 0, maxPerDay: 99 },
    getState: () => st, saveState: () => {}, pushThought: (text, kind) => { st.self.thoughts.push({ text, kind, spoken: false }); },
    material: () => ({ candidates: [{ text: '有点想知道老爹在干嘛', kind: 'worry' }], closeness: 60, hour: 15 }),
    rand: () => 0.1,
  });
  const tr = await tk.thinkOnce({ force: true });
  ok('think 产出一个念头', tr.ok && st.self.thoughts.length === 1, tr);
  const tr2 = await tk.thinkOnce({ force: true });
  ok('think 去重不重复塞', tr2.ok === false && st.self.thoughts.length === 1, tr2);

  console.log('\n[test-v2-kernel] ' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => { console.error('测试异常:', e); process.exit(1); });
