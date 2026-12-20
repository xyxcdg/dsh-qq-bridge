'use strict';
/**
 * panel-server.cjs - 大肥鱼控制台（独立小服务，不依赖 DSH 重启）
 *   GET  /               可视化面板（panel.html）
 *   GET  /api/status     账号 / 桥接 / 自我状态 / 身体与关系 / 记忆 / 日志 汇总
 *   GET  /api/config     可改配置的当前值（扁平视图）
 *   POST /api/config     白名单修改（写前备份，改后需重启桥接）
 *   POST /api/action     restart-bridge | run-selfheal | notify-all | learn-now | browse-now |
 *                        look-now | journal-now | conv-summary-now | digest-now | search-now | douyin-*
 *
 * 数据层与 DSH 面板插件共用同一份 panel-data.mjs：探针、读文件、绝不编造状态。
 * 只监听 127.0.0.1；写操作要求 X-QQBot: 1（挡掉别的网页顺手 POST）。
 */
const http = require('http');
const fs = require('fs');
const path = require('path');

const BASE = __dirname;
const PORT = Number(process.env.QQBOT_PANEL_PORT) || 8123;
const dataPromise = import('./panel-data.mjs');

function sendJson(res, code, payload) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(payload));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk.toString();
      if (raw.length > 200000) {
        reject(new Error('body too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

async function handle(req, res) {
  const url = (req.url || '/').split('?')[0];
  const method = req.method || 'GET';

  if (method === 'GET' && (url === '/' || url === '/index.html')) {
    try {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(fs.readFileSync(path.join(BASE, 'panel.html')));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('panel.html 读不出来: ' + e.message);
    }
    return;
  }

  const data = await dataPromise;

  if (method === 'GET' && url === '/api/status') {
    sendJson(res, 200, await data.buildStatus());
    return;
  }
  if (method === 'GET' && url === '/api/config') {
    sendJson(res, 200, data.readConfigView());
    return;
  }
  if (method === 'POST' && (url === '/api/config' || url === '/api/action')) {
    // 同源但仍旧设防：普通 HTML 表单跨站发不出自定义头。
    if (req.headers['x-qqbot'] !== '1') {
      sendJson(res, 403, { ok: false, message: '缺少 X-QQBot 头（防跨站写入）' });
      return;
    }
    let body;
    try {
      body = await readBody(req);
    } catch (e) {
      sendJson(res, 400, { ok: false, message: 'bad json: ' + String((e && e.message) || e) });
      return;
    }
    try {
      if (url === '/api/config') sendJson(res, 200, data.saveConfigView(body));
      else sendJson(res, 200, await data.runAction(String(body.action || ''), body));
    } catch (e) {
      sendJson(res, 500, { ok: false, message: String((e && e.message) || e) });
    }
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('not found');
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((e) => {
    try { sendJson(res, 500, { ok: false, message: String((e && e.message) || e) }); } catch (_) { /* response gone */ }
  });
});

server.listen(PORT, '127.0.0.1', () => {
  const line = '[' + new Date().toISOString() + '] panel listening http://127.0.0.1:' + PORT + '/';
  console.log(line);
  try { fs.appendFileSync(path.join(BASE, 'panel.log'), line + '\n'); } catch (_) { /* log is optional */ }
});
