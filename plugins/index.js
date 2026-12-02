'use strict';
/**
 * qq-bridge 内部能力插件 · 统一注册表
 * =====================================
 * bridge.js 的能力全部从这里取：每个能力一个插件包（目录一个、入口一个、配置一段、自检一条）。
 * speech 是既有插件；其余为 2026-12 插件化收拢。lib 插件导出与源模块同一实例（行为零变化）；
 * script 插件为独立入口，门面惰性，require 不触发运行。
 */
const map = {
  speech: require('./speech'),
  smallmodel: require('./smallmodel'),
  localchat: require('./localchat'),
  memorybrief: require('./memorybrief'),
  grouphist: require('./grouphist'),
  proactive: require('./proactive'),
  atmosphere: require('./atmosphere'),
  grow: require('./grow'),
  voice: require('./voice'),
  asr: require('./asr'),
  mood: require('./mood'),
  self: require('./self'),
  body: require('./body'),
  relation: require('./relation'),
  innerlife: require('./innerlife'),
  senses: require('./senses'),
  browse: require('./browse'),
  digest: require('./digest'),
  convsummary: require('./convsummary'),
  diary: require('./diary'),
  freedom: require('./freedom'),
  videoinbox: require('./videoinbox'),
  seevideo: require('./seevideo'),
  weather: require('./weather'),
  quota: require('./quota'),
  humanize: require('./humanize'),
  rhythm: require('./rhythm'),
  aliveness: require('./aliveness'),
  panelserver: require('./panelserver'),
  mcpqqbot: require('./mcpqqbot'),
  journalauto: require('./journalauto'),
};

module.exports = {
  map,
  get(id) { return map[id]; },
  list() { return Object.keys(map); },
  manifest() {
    return Object.keys(map).map((id) => {
      const m = map[id];
      if (m && typeof m.run === 'function' && m.entry) return { id, kind: 'script', entry: m.entry };
      return { id, kind: 'lib' };
    });
  },
};
