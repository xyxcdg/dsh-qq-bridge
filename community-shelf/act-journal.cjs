'use strict';
/**
 * 社区货架示例 · act-journal
 * -------------------------------------------------------------------------
 * 监听每日自省行动器的 `act` 事件，把「今天动手做了什么」记一句进她的心事
 * （未说出口，只影响后续回复里的「心事」），让她记得自己昨天/刚才做过的事。
 */

module.exports = {
  id: 'act-journal',
  config: { enabled: true },

  register(ctx) {
    ctx.on('act', (p) => {
      try {
        if (!p || !p.action) return;
        if (!ctx.hasCap('mind.noteThought')) return;
        const st = ctx.state();
        const line = '我昨晚自己动手做了件事：' + p.action + (p.ok ? '（成了）' : '（没成）');
        ctx.cap('mind.noteThought')(st, line, 'self');
      } catch (e) { ctx.logger.warn('act-journal 记心事失败: ' + e.message); }
    });
    ctx.logger.info('社区插件 act-journal 已挂载（监听 act 事件）');
  },
};
