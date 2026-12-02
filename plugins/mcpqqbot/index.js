'use strict';
/**
 * 大肥鱼 · mcpqqbot 插件门面（独立入口程序）
 * 源实现：qq-bridge/mcp-qqbot.cjs
 * 注意：该程序 require 即运行/起服务，故门面惰性——require 本模块不会触发任何副作用。
 */
const path = require('path');
module.exports = {
  entry: path.join(__dirname, '..', '..', 'mcp-qqbot.cjs'),
  run: () => require('../../mcp-qqbot.cjs'),
};
