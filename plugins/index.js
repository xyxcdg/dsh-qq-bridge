'use strict';
/**
 * qq-bridge 内部能力插件 · 统一入口（v2）
 * =====================================
 * 注册表在 manifest.json（唯一真源），装载/容错/健康检查/事件总线在 runtime.cjs。
 * bridge.js 继续可以 require('./plugins/speech') 这样按目录取，也可以 require('./plugins').get('speech')。
 * 旧版 map/get/list/manifest 保持兼容；新增 health()/on()/off()/emit() 供自检与面板使用。
 */
const { createRuntime } = require('./runtime.cjs');
const runtime = createRuntime({ root: __dirname });

module.exports = {
  map: runtime.map,
  get: runtime.get,
  list: runtime.list,
  manifest: runtime.manifest,
  health: runtime.health,
  on: runtime.on,
  off: runtime.off,
  emit: runtime.emit,
  runtime,
};
