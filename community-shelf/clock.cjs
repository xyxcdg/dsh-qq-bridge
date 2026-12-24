'use strict';
/**
 * 社区货架示例 · clock
 * -------------------------------------------------------------------------
 * 轻量插件：注册 community.clock 能力，返回本机当前时间与日期。
 * 零副作用、零依赖，适合作为「从货架装一个」的第一颗试金石。
 */

module.exports = {
  id: 'clock',
  config: { enabled: true },

  register(ctx) {
    ctx.registerCap('community.clock', () => {
      const d = new Date();
      const p = (n) => String(n).padStart(2, '0');
      return {
        iso: d.toISOString(),
        local: d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
          + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds()),
        hour: d.getHours(),
      };
    });
    ctx.logger.info('社区插件 clock 已挂载');
  },
};
