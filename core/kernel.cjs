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
const { createLlmActor } = require('./act.cjs');

const VERSION = '2.1.0';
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

  // —— 每日自省行动器（LLM 决定、系统执行）——
  const actCfg = config.act || {};
  const actDirs = {
    stickersPool: path.join(root, 'stickers', 'memes', 'web'),
    stickersIncoming: path.join(root, 'stickers', '_incoming'),
    communityShelf: path.join(root, 'community-shelf'),
    communityPlugins: commDirs[0] || path.join(root, 'community-plugins'),
    growPlugin: path.join(root, 'grow.cjs'),
    stickersFetch: path.join(root, 'stickers-fetch.cjs'),
  };
  const act = createLlmActor({
    log: log.child ? log.child('act') : log,
    cfg: actCfg,
    bus,
    getState: () => stateSvc.get(),
    saveState: () => stateSvc.save(),
    decide: pickDecider(app, cap),
    ctx: {
      dirs: actDirs,
      remoteBase: actCfg.remoteBase || '',
      saveState: () => { try { stateSvc.save(); return true; } catch (_) { return false; } },
      getGrow: () => {
        const st = stateSvc.get() || {};
        if (!st.growth || typeof st.growth !== 'object') st.growth = {};
        return st.growth;
      },
      fetchImages: async (o2) => {
        const mod = require(actDirs.stickersFetch);
        if (!mod || typeof mod.fetchImages !== 'function') throw new Error('stickers-fetch.cjs 未导出 fetchImages');
        return mod.fetchImages(o2);
      },
      fetchText: typeof app.fetchText === 'function' ? app.fetchText : defaultFetchText,
    },
  });
  cap.register('act.once', (opt) => act.runOnce(opt));
  cap.register('act.status', () => act.status());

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
    // 每日自省行动器（默认关；开着才排）
    if (actCfg.enabled === true) act.start(scheduler);
    booted = true;
    bus.emit('kernel.ready', { version: VERSION, plugins: lastPluginHealth && lastPluginHealth.loaded });
    log.info('内核就绪 v' + VERSION + '：packs ' + (lastPluginHealth ? lastPluginHealth.loaded + '/' + lastPluginHealth.total : '?')
      + '，社区插件 ' + (lastCommunityHealth ? (lastCommunityHealth.loaded || 0) : 0) + '，能力 ' + cap.size()
      + '，think ' + (thinkCfg.enabled !== false ? 'on' : 'off') + '，act ' + (actCfg.enabled === true ? 'on' : 'off'));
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
      act: act.status(),
      capabilities: cap.list().map((c) => c.name),
      scheduler: scheduler.list(),
    };
  }

  return { VERSION, API, log, bus, scheduler, store, cap, state: stateSvc, pluginHost, community, think, act, boot, start, stop, health };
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

/** 选一个「每日自省决策」函数：优先 app.actDecide，其次 exec.fast（模型输出一行 JSON）。 */
function pickDecider(app, cap) {
  if (typeof app.actDecide === 'function') return (p, c) => app.actDecide(p, c);
  if (cap.has('exec.fast')) {
    return async (p) => {
      const out = await cap.call('exec.fast', p, { maxTokens: 400, maxChars: 400, purpose: 'act' });
      return out && out.text ? out.text : (typeof out === 'string' ? out : '');
    };
  }
  return null;
}

/** 拉远端货架文本（显式 agent 绕开环境代理；只收文本，上限 512KB）。 */
function defaultFetchText(url, opt) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(String(url)); } catch (e) { reject(e); return; }
    const lib = u.protocol === 'https:' ? require('https') : require('http');
    const req = lib.get(u, {
      timeout: (opt && opt.timeoutMs) || 15000,
      agent: new lib.Agent({ keepAlive: false }),
      headers: { 'User-Agent': 'qq-bridge-v2' },
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        defaultFetchText(new URL(res.headers.location, u).toString(), opt).then(resolve, reject);
        return;
      }
      if (res.statusCode !== 200) { res.resume(); reject(new Error('HTTP ' + res.statusCode)); return; }
      const chunks = []; let size = 0;
      res.on('data', (d) => { size += d.length; if (size <= 512 * 1024) chunks.push(d); });
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

module.exports = { createKernel, VERSION, API };
