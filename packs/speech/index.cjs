'use strict';
/**
 * packs/speech —— v2 说话能力包
 * -------------------------------------------------------------------------
 * 把「怎么说才像人」收成 speech.* 能力。底层复用 plugins/speech（已装配配置）、
 * humanize（拆条纯函数）、aliveness（AI 味门）。内核与社区插件都可通过能力调用，
 * 不必各自 require 一堆模块。
 */

const SPEECH = require('../../plugins/speech');
const HUMANIZE = require('../../humanize.cjs');
const ALIVE = require('../../aliveness.cjs');

function safe(fn, fallback) { try { const r = fn(); return r == null ? fallback : r; } catch (_) { return fallback; } }

module.exports = {
  id: 'speech',
  setup(ctx) {
    // 允许内核/app 传入配置来装配说话链路（与 v1 bridge.js 里 SPEECH.configure(CFG) 等价）
    if (ctx && ctx.app && ctx.app.config) { try { SPEECH.configure(ctx.app.config); } catch (_) {} }
    return {
      capabilities: {
        'bubbles': (text, opts) => safe(() => SPEECH.bubbles(text, opts), [String(text || '')]),
        'gate': (text) => safe(() => SPEECH.gate(text), { ok: true, text: String(text || ''), restyle: false }),
        'gap': (prev) => safe(() => SPEECH.gap(prev), 0),
        'opening': (task) => safe(() => SPEECH.opening(task), 0),
        'identityBlock': () => safe(() => SPEECH.identityBlock(), ''),
        'pickRandom': (list) => safe(() => SPEECH.pickRandom(list), (list && list[0]) || ''),
        'planBubbles': (answer, opts) => safe(() => HUMANIZE.planBubbles ? HUMANIZE.planBubbles(answer, opts) : SPEECH.bubbles(answer, opts), [{ type: 'text', text: String(answer || '') }]),
        'aiSmell': (text) => safe(() => ALIVE.aiSmell(text), null),
      },
    };
  },
};
