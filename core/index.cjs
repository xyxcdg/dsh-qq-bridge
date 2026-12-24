'use strict';
/**
 * core/index.cjs —— v2 内核统一出口
 * require('./core') 拿到 createKernel 及各子工厂，供 bridge.js / v2 入口 / 单测使用。
 */
const { createKernel, VERSION, API } = require('./kernel.cjs');
const { createLog } = require('./log.cjs');
const { createBus } = require('./bus.cjs');
const { createScheduler } = require('./scheduler.cjs');
const { createStore } = require('./store.cjs');
const { createCapabilities } = require('./capabilities.cjs');
const { createPluginHost } = require('./plugin-host.cjs');
const { createCommunityHost } = require('./community.cjs');
const { createThinkEngine } = require('./think.cjs');
const { createLlmActor } = require('./act.cjs');

module.exports = {
  createKernel, VERSION, API,
  createLog, createBus, createScheduler, createStore, createCapabilities,
  createPluginHost, createCommunityHost, createThinkEngine, createLlmActor,
};
