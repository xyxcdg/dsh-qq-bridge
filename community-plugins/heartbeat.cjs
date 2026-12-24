'use strict';
/**
 * 社区插件示例 · heartbeat（cordis 兼容外观 apply 契约）
 * -------------------------------------------------------------------------
 * 有些按 DSH/Cordis 风格写的插件导出的是 { name, apply(ctx, config) }。
 * 本桥的社区宿主能识别这种外观，并提供一个「cordis 子集」的 ctx：
 *   logger / on / emit / setInterval / setTimeout / get / service / inject
 * 注意：这只是子集；如果插件真的调用了 DSH 宿主独有的 API，setup 会抛错，
 *       宿主会把它标成 failed 并给出原因，绝不会假装成功。
 */

module.exports = {
  name: 'heartbeat',
  apply(ctx, config) {
    const ms = (config && Number(config.intervalMs)) || 30 * 60 * 1000;
    ctx.logger.info('社区插件 heartbeat 已挂载（apply 契约）');
    ctx.setInterval(ms, () => {
      try { ctx.emit('community.heartbeat', { at: Date.now() }); }
      catch (e) { ctx.logger.warn('heartbeat 出错: ' + e.message); }
    }, 'beat');
  },
};
