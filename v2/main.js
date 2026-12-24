'use strict';
/**
 * v2/main.js —— v2 内核独立入口（演示 + 自检）
 * -------------------------------------------------------------------------
 * 真实接 QQ 仍走 bridge.js（它内部启动内核）；这里用于：
 *   node v2/main.js --selftest   一次性自检：装内核 → 载 packs/社区插件 → 打印健康 → 退出码
 *   node v2/main.js              独立常驻（仅演示，不含 OneBot 传输）
 */
const path = require('path');
const { createKernel } = require('../core/index.cjs');

async function main() {
  const selftest = process.argv.includes('--selftest');
  const root = path.resolve(__dirname, '..');
  let state = { self: { thoughts: [] } };
  const kernel = createKernel({
    root,
    config: {
      logLevel: selftest ? 'warn' : 'info',
      think: { enabled: false },        // 独立演示不跑思考循环，避免无谓模型调用
      plugins: { packsDir: 'packs', community: { dirs: ['community-plugins'] } },
    },
    app: {
      getState: () => state,
      saveState: () => {},
      sendMessage: () => ({ ok: true }),
      // 独立模式没有 DSH：exec.dsh 不注入，exec.describe 会如实显示 dsh=false
    },
  });

  const h = await kernel.start();
  if (selftest) {
    const summary = {
      ok: h.ok, version: h.version,
      packs: { total: h.plugins.total, loaded: h.plugins.loaded, failed: h.plugins.failed },
      packsFailed: h.plugins.plugins.filter((p) => !p.ok).map((p) => ({ id: p.id, error: p.error })),
      community: { total: h.community.total, loaded: h.community.loaded, failed: h.community.failed },
      communityPlugins: h.community.plugins.map((p) => ({ id: p.id, ok: p.ok, contract: p.contract, error: p.error })),
      capabilities: h.capabilities,
      think: h.think,
    };
    console.log(JSON.stringify(summary, null, 2));
    kernel.stop();
    process.exit(h.ok ? 0 : 1);
  }

  // 独立常驻演示
  setInterval(() => {}, 60000);
  console.log('v2 内核独立运行中（仅演示；接 QQ 请用 node bridge.js）。Ctrl+C 退出。');
  console.log(JSON.stringify({ packs: h.plugins.loaded + '/' + h.plugins.total, community: h.community.loaded, caps: h.capabilities.length }, null, 2));
}

main().catch((e) => { console.error(e && e.stack || e); process.exit(1); });
