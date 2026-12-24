'use strict';
/**
 * 社区插件示例 · hello（原生契约）
 * -------------------------------------------------------------------------
 * 这是给第三方看的最小模板：写好这个文件丢进 community-plugins/ 就会被内核装载。
 * 能力用法：
 *   ctx.cap('exec.run')      调用宿主执行能力（如派一条 DSH 任务）
 *   ctx.cap('mind.noteThought')  往她的心事里塞一句自己想到的念头
 *   ctx.on('think', fn)      监听主动思考事件
 *   ctx.registerCap(name,fn) 注册自己的新能力，供别的插件用
 *   ctx.setInterval(ms, fn)  命名定时器，随内核生命周期启停
 * 纪律：不要在 loader 阶段就发消息/联网；重活放到事件或定时器里，且自己 try/catch。
 */

module.exports = {
  id: 'hello',
  config: { enabled: true },

  // 原生契约：register(ctx) 在装载时被调用一次
  register(ctx) {
    ctx.logger.info('社区插件 hello 已挂载；当前可用执行器：' + JSON.stringify(
      ctx.hasCap('exec.dsh') ? { dsh: true } : { dsh: false }
    ));

    // 注册一个能力，别的插件可以 ctx.cap('community.hello') 调用
    ctx.registerCap('community.hello', (who) => 'hello, ' + (who || 'world') + '（from 社区插件）');

    // 监听主动思考：只记日志，不打扰任何人
    ctx.on('think', (p) => {
      ctx.logger.debug('她刚主动想了想：' + (p && p.text));
    });

    // 演示定时器：每 6 小时往心事里放一句「自己想到的」（低频、可控、可关）
    if (this.config.enabled) {
      ctx.setInterval(6 * 3600 * 1000, () => {
        try {
          if (ctx.hasCap('mind.noteThought')) {
            const st = ctx.state();
            ctx.cap('mind.noteThought')(st, '社区插件提醒我：要记得照顾好自己', 'idle');
          }
        } catch (e) { ctx.logger.warn('hello 定时器出错: ' + e.message); }
      }, 'gentle-note');
    }
  },
};
