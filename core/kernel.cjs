'use strict';
/**
 * core/kernel.cjs —— v2 应用内核（装配一切）
 * -------------------------------------------------------------------------
 * 把 log / bus / scheduler / store / capabilities / plugin-host / community / think
 * 组装成一个可启动、可停止、可自检的内核。bridge.js 只负责把自己「降级」为
 * 传输 + 执行适配层，把一份 app 适配器交给内核；内核再加载 packs 与社区插件。
 *
 * app 适配器（可选，缺省用安全回落）：
 *   getState() / saveState()   —— 复用桥接已有的 state/saveState
 *   sendMessage(chKey, text)   —— 把消息发出去（注册成 cap 'send.message'）
 *   execDsh(prompt, opts)      —— 跑 DSH headless（cap 'exec.dsh'，工作能力）
 *   execFast(prompt, opts)     —— 网关快通道（cap 'exec.fast'）
 *   pushThought(text, kind)    —— 把念头写进其心事
 *   thinkGen(prompt, mat)      —— 生成念头（没给就退回规则）
 *   logSink(line)              —— 接管日志输出
 */

const path = require('path');
const { createLog } = require('./log.cjs');
const { createBus } = require('./bus.cjs');
const { createScheduler } = require('./scheduler.cjs');
const { createStore } = require('./store.cjs');
const { createCapabilities } = require('./capabilities.cjs');
const { createPluginHost } = require('./plugin-host.cjs');
const { createCommunityHost } = require('./community.cjs');
const { createThinkEngine } = require('./think.cjs');

const VERSION = '2.0.0';
const API = 3;

function createKernel(opts) {
  const o = opts || {};
  const root = o.root || process.cwd();
  const config = o.config || {};
  const app = o.app || {};

  const log = o.log || createLog({ level: config.logLevel || 'info', name: 'v2', sink: typeof app.logSink === 'function' ? app.logSink : undefined });
  const bus = createBus();
  const scheduler = createScheduler({ log });
  const store = createStore({ file: config.stateFile || app.stateFile || path.join(root, 'state.json'), defaults: {} });
  const cap = createCapabilities({ log });

  const stateSvc = {
    get: typeof app.getState === 'function' ? app.getState : () => store.get(),
    save: typeof app.saveState === 'function' ? app.saveState : () => { try { store.save(); } catch (e) { log.warn('state 保存失败: ' + (e && e.message)); } },
    store,
  };

  // —— 核心能力（工作能力的入口都注册成能力，社区插件也能用）——
  cap.register('core.version', () => ({ version: VERSION, api: API }));
  cap.register('core.log', (level, msg) => { const f = log[level] || log.info; f(msg); });
  cap.register('core.state.get', () => stateSvc.get());
  cap.register('core.bus.emit', (ev, payload) => bus.emit(ev, payload));
  cap.register('core.scheduler.list', () => scheduler.list());
  if (typeof app.sendMessage === 'function') cap.register('send.message', (chKey, text) => app.sendMessage(chKey, text));
  if (typeof app.execDsh === 'function') cap.register('exec.dsh', (prompt, o2) => app.execDsh(prompt, o2));
  if (typeof app.execFast === 'function') cap.register('exec.fast', (prompt, o2) => app.execFast(prompt, o2));

  // —— 插件主机（packs/）——
  const pluginCfg = config.plugins || {};
  const packsDir = path.resolve(root, pluginCfg.packsDir || 'packs');
  const pluginHost = createPluginHost({
    root: packsDir,
    manifestPath: pluginCfg.manifest || 'manifest.json',
    services: { log, bus, scheduler, state: stateSvc, cap, app },
  });

  // —— 社区插件桥 ——
  const commCfg = pluginCfg.community || {};
  const commDirs = Array.isArray(commCfg.dirs) && commCfg.dirs.length
    ? commCfg.dirs.map((d) => path.resolve(root, d))
    : [path.join(root, 'community-plugins')];
  const community = createCommunityHost({
    dirs: commDirs,
    allow: commCfg.allow,
    maxPlugins: commCfg.maxPlugins,
    log,
    services: { bus, scheduler, state: stateSvc, cap, app },
    runHooks: (h, p) => pluginHost.runHooks(h, p),
  });

  // —— 主动思考引擎 ——
  function defaultPushThought(text, kind) {
    const st = stateSvc.get() || {};
    st.self = st.self || {};
    st.self.thoughts = Array.isArray(st.self.thoughts) ? st.self.thoughts : [];
    st.self.thoughts.push({ at: Date.now(), kind: kind || 'thought', text: String(text || '').slice(0, 80), spoken: false, src: 'think' });
    const MAX = 8;
    if (st.self.thoughts.length > MAX) st.self.thoughts = st.self.thoughts.slice(-MAX);
    try { stateSvc.save(); } catch (_) {}
  }
  const thinkCfg = config.think || {};
  const think = createThinkEngine({
    log: log.child ? log.child('think') : log,
    bus,
    cfg: thinkCfg,
    getState: () => stateSvc.get(),
    saveState: () => stateSvc.save(),
    pushThought: typeof app.pushThought === 'function' ? app.pushThought : defaultPushThought,
    material: (s, t) => (cap.has('mind.ponder') ? cap.call('mind.ponder', s, t) : undefined),
    gen: pickGen(app, cap),
  });
  cap.register('think.once', (opt) => think.thinkOnce(opt));
  cap.register('think.status', () => think.status());

  let booted = false;
  let lastPluginHealth = null;
  let lastCommunityHealth = null;

  async function boot() {
    if (booted) return health();
    lastPluginHealth = pluginHost.load();
    try { lastCommunityHealth = await community.load(); }
    catch (e) { lastCommunityHealth = { ok: false, error: String((e && e.message) || e) }; log.warn('社区插件加载异常: ' + (e && e.message)); }
    // 插件 tick（可选）
    const tickMs = Number(pluginCfg.tickMs) > 0 ? Number(pluginCfg.tickMs) : 60000;
    scheduler.every('plugin-tick', tickMs, () => pluginHost.tickAll());
    // 主动思考循环
    if (thinkCfg.enabled !== false) think.start(scheduler);
    booted = true;
    bus.emit('kernel.ready', { version: VERSION, plugins: lastPluginHealth && lastPluginHealth.loaded });
    log.info('内核就绪 v' + VERSION + '：packs ' + (lastPluginHealth ? lastPluginHealth.loaded + '/' + lastPluginHealth.total : '?')
      + '，社区插件 ' + (lastCommunityHealth ? (lastCommunityHealth.loaded || 0) : 0) + '，能力 ' + cap.size() + '，think ' + (thinkCfg.enabled !== false ? 'on' : 'off'));
    return health();
  }

  function start() { return boot(); }

  function stop() {
    scheduler.clearAll();
    try { pluginHost.dispose(); } catch (_) {}
    booted = false;
    log.info('内核已停止');
  }

  function health() {
    const ph = pluginHost.health();
    const ch = community.health();
    return {
      ok: ph.ok && (ch.failed === 0),
      version: VERSION, api: API, booted,
      plugins: ph,
      community: ch,
      think: think.status(),
      capabilities: cap.list().map((c) => c.name),
      scheduler: scheduler.list(),
    };
  }

  return { VERSION, API, log, bus, scheduler, store, cap, state: stateSvc, pluginHost, community, think, boot, start, stop, health };
}

/** 选一个「生成念头」的函数：优先 app.thinkGen，其次 exec.fast（仅当 useModel 打开）。 */
function pickGen(app, cap) {
  if (typeof app.thinkGen === 'function') return (p, m) => app.thinkGen(p, m);
  if (cap.has('exec.fast')) {
    return async (p) => {
      const out = await cap.call('exec.fast', p, { maxChars: 80, purpose: 'think' });
      return out && out.text ? out.text : (typeof out === 'string' ? out : null);
    };
  }
  return null;
}

module.exports = { createKernel, VERSION, API };
