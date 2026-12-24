'use strict';
/**
 * packs/executor —— v2 执行器门面
 * -------------------------------------------------------------------------
 * 「工作能力不落」的显式落点：
 *   - DSH headless（带工具：读写文件/跑命令/操作电脑/查资料）＝核心里最重的能力，
 *     由 bridge 作为 app.execDsh 注入，注册成能力 'exec.dsh'；
 *   - 网关快通道（闲聊/群搭话的低延迟直连）＝ app.execFast，能力 'exec.fast'。
 * 本包把这两个统一成 exec.describe / exec.run，让任何插件（含社区插件）都能
 * 「派一整条 agent 任务出去」而不用关心底层是 DSH 还是快通道。
 */

module.exports = {
  id: 'executor',
  setup(ctx) {
    const cap = ctx.cap;
    const has = (n) => cap && cap.has(n);
    return {
      capabilities: {
        /** 报告当前有哪些执行能力可用（面板/自检/社区插件先探再用）。 */
        'describe': () => ({
          dsh: has('exec.dsh'),
          fast: has('exec.fast'),
          note: has('exec.dsh')
            ? 'DSH headless：带完整工具链（读写/命令/电脑/搜索），是干重活的正路'
            : '未注入 exec.dsh —— 工作能力不可用，请检查 bridge 适配器',
        }),
        /**
         * 统一执行入口：mode = 'dsh' | 'fast' | 'auto'
         * auto：给了图片/长任务语义时走 dsh，纯闲聊走 fast；拿不准默认 dsh（工作优先）。
         */
        'run': async (mode, prompt, opts) => {
          const m = mode || 'auto';
          if (m === 'fast' && has('exec.fast')) return cap.call('exec.fast', prompt, opts);
          if (m === 'dsh' && has('exec.dsh')) return cap.call('exec.dsh', prompt, opts);
          if (m === 'auto') {
            if (has('exec.dsh')) return cap.call('exec.dsh', prompt, opts);
            if (has('exec.fast')) return cap.call('exec.fast', prompt, opts);
          }
          throw new Error('没有可用的执行能力（exec.dsh / exec.fast 都未注册）');
        },
      },
    };
  },
};
