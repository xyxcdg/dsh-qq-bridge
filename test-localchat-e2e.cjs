'use strict';
/**
 * 本地闲聊端到端测试（2026-10-24 老爹要求「日常聊天用本地模型，重活走 API」）
 *
 * 做法：沙箱复制 bridge.js + 假 OneBot(ws 3998) + 假 DSH（真被调用就写 prompt-N.txt），
 * 注入两类消息，断言：
 *   1) 闲聊（「今天好累啊」）真的由本地模型回（send_msg 内容是本地模型的输出，日志有「本地闲聊」），
 *      且 DSH **一次都没被 spawn**（prompt-count.txt 不存在）—— 这才叫省了 API；
 *   2) 活儿（「帮我查一下明天的天气」）被判定不接，走 DSH（prompt-1.txt 出现，日志「本地闲聊不接」）。
 *
 * 跑法：cd qq-bridge && node test-localchat-e2e.cjs   （需要本机 ollama 与已拉好的模型）
 */
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');

const SRC = __dirname;
const DIR = path.join(SRC, 'tmp', 'localchat-e2e');
const PORT = 3998;
const USER = 3384853894;

function setup() {
  fs.rmSync(DIR, { recursive: true, force: true });
  fs.mkdirSync(path.join(DIR, 'sessions'), { recursive: true });
  require('./test-sandbox-deps.cjs').copyDeps(SRC, DIR);
  fs.copyFileSync(path.join(SRC, 'tmp', 'stub-dsh-addressing.cjs'), path.join(DIR, 'stub-dsh.cjs'));
  const cfg = JSON.parse(fs.readFileSync(path.join(SRC, 'bridge.config.json'), 'utf8'));
  cfg.onebotWs = 'ws://127.0.0.1:' + PORT;
  cfg.notifyOnStartup = false;
  cfg.sessionLock = { enabled: false };
  cfg.dshBin = path.join(DIR, 'stub-dsh.cjs');
  cfg.nodeExe = process.execPath;
  cfg.dshCwd = DIR;
  cfg.dshHome = DIR;
  cfg.sessionStoreRoot = path.join(DIR, 'sessions');
  cfg.turnRetryCount = 0;
  cfg.sessionRecycle = Object.assign({}, cfg.sessionRecycle, { enabled: false });
  cfg.proactive = Object.assign({}, cfg.proactive, { enabled: false });
  cfg.voice = Object.assign({}, cfg.voice, { enabled: false, eggChance: 0, originalChance: 0 });
  cfg.endSticker = Object.assign({}, cfg.endSticker, { enabled: false });
  cfg.groupChime = Object.assign({}, cfg.groupChime, { enabled: false });
  cfg.chatStyle = Object.assign({}, cfg.chatStyle, { ackDelayMs: 600000, progressDelayMs: 600000 });
  cfg.smallModel = Object.assign({}, cfg.smallModel, { enabled: false });   // 只测本地闲聊层
  cfg.senses = Object.assign({}, cfg.senses, { enabled: false });           // 别让看屏幕的视觉模型抢显存/干扰计时
  cfg.localChat = Object.assign({}, cfg.localChat, {
    enabled: true,
    timeoutMs: 120000,
    numCtx: 2048,     // 太小会把 system+历史+思考一起截断，导致「空回复」假红
    maxTokens: 320,
  });
  fs.writeFileSync(path.join(DIR, 'bridge.config.json'), JSON.stringify(cfg, null, 2), 'utf8');
  try { fs.unlinkSync(path.join(DIR, 'state.json')); } catch (_) {}
  for (const f of fs.readdirSync(DIR)) if (/^prompt-(\d+)\.(txt|json)$/.test(f) || f === 'prompt-count.txt') { try { fs.unlinkSync(path.join(DIR, f)); } catch (_) {} }
}

const GROUP = 1129208356;
const MSGS = [
  { text: '今天好累啊，刚下课' },                                  // 私聊闲聊 -> 本地
  { text: '帮我查一下明天的天气' },                                // 私聊活儿 -> API
  { text: '大肥鱼 你今天怎么这么可爱呀', group: GROUP },           // 群里闲聊 -> 本地（且必须答在群里）
  // 【2026-10-24 联网搜索】真搜真答：这条必须自己上网（天气），且仍不惊动 DSH。
  { text: '九江天气怎么样' },
];

function main() {
  setup();
  return new Promise((resolve) => {
    const replies = [];
    let promptCountAfterLocal = null;
    const server = new WebSocket.Server({ port: PORT });
    server.on('connection', (ws) => {
      ws.on('message', (raw) => {
        let m; try { m = JSON.parse(raw.toString()); } catch (_) { return; }
        const p = m.params || {};
        let data = {};
        if (m.action === 'send_msg') {
          replies.push({ type: p.message_type, to: p.message_type === 'group' ? p.group_id : p.user_id, text: p.message });
          data = { message_id: 'x' };
        }
        else if (m.action === 'get_stranger_info') data = { user_id: p.user_id, sex: 'male', nickname: 'n' };
        else if (m.action === 'get_group_member_info') data = { user_id: p.user_id, sex: 'male', nickname: 'n', card: 'c' };
        else if (m.action === 'get_group_member_list') data = [];
        ws.send(JSON.stringify({ status: 'ok', retcode: 0, data, echo: m.echo }));
      });
      let i = 0;
      const readCount = () => { try { return parseInt(fs.readFileSync(path.join(DIR, 'prompt-count.txt'), 'utf8'), 10) || 0; } catch (_) { return 0; } };
      const next = () => {
        if (i >= MSGS.length) return setTimeout(finish, 40000);
        // 发第二条（活儿）之前采样：此时指针必须仍是 0，才能证明「闲聊没惊动 DSH」
        if (i === 1) promptCountAfterLocal = readCount();
        const msg = MSGS[i++];
        const evt = {
          post_type: 'message', message_type: msg.group ? 'group' : 'private',
          self_id: 2659580483, user_id: USER, message_id: 'lc-' + Date.now() + '-' + i,
          raw_message: msg.text, message: [{ type: 'text', data: { text: msg.text } }],
          sender: { user_id: USER, nickname: 'tester', card: 'tester' },
        };
        if (msg.group) evt.group_id = msg.group;
        ws.send(JSON.stringify(evt));
        setTimeout(next, i >= MSGS.length ? 0 : 26000);
      };
      setTimeout(next, 1500);
    });

    const bridge = spawn(process.execPath, [path.join(DIR, 'bridge.js')], { cwd: DIR, stdio: ['ignore', 'pipe', 'pipe'] });
    let log = '';
    bridge.stdout.on('data', (d) => { log += d.toString(); });
    bridge.stderr.on('data', (d) => { log += d.toString(); });
    const started = Date.now();

    function finish() {
      try { bridge.kill(); } catch (_) {}
      try { server.close(); } catch (_) {}
      let promptCount = 0;
      try { promptCount = parseInt(fs.readFileSync(path.join(DIR, 'prompt-count.txt'), 'utf8'), 10) || 0; } catch (_) {}
      const bLog = (() => { try { return fs.readFileSync(path.join(DIR, 'bridge.log'), 'utf8'); } catch (_) { return log; } })();
      let pass = 0, fail = 0;
      const ok = (n, c, extra) => { if (c) { pass++; console.log('[OK] ' + n + (extra ? '  ' + extra : '')); } else { fail++; console.log('[FAIL] ' + n + (extra ? '  ' + extra : '')); } };

      const localLine = /本地闲聊\[/.test(bLog);
      const skipLine = /本地闲聊不接（task-word）/.test(bLog);
      const localReply = replies.find((r) => r.text && !/收到喵/.test(r.text));
      const apiReply = replies.find((r) => r.text === '收到喵');

      ok('闲聊走了本地模型（日志有「本地闲聊(」）', localLine);
      ok('闲聊没有惊动 DSH（闲聊后、活儿前的 prompt-count 仍为 0）', promptCountAfterLocal === 0, 'afterLocal=' + promptCountAfterLocal);
      ok('闲聊的回复已发出（不是空）', !!localReply, localReply ? JSON.stringify(localReply.text).slice(0, 80) : '');
      ok('活儿被判不接（日志有「本地闲聊不接（task-word）」）', skipLine);
      ok('活儿确实走了 DSH', promptCount >= 1 && !!apiReply, 'promptCount=' + promptCount + ' apiReply=' + !!apiReply);
      const groupLocal = /本地闲聊\[group:/.test(bLog);
      const groupReply = replies.find((r) => r.type === 'group');
      ok('群里闲聊也走本地（日志有 本地闲聊[group:）', groupLocal);
      ok('群里闲聊的回复发在群里（不是私聊）', !!groupReply && String(groupReply.to) === String(GROUP),
        groupReply ? groupReply.type + ':' + groupReply.to : 'no group reply');
      // 【2026-10-24 联网搜索】第四条：真搜真答
      const webLine = /联网 (weather\.com\.cn|baike|baidu-hot|bing-rss|wttr\.in|open-meteo|search)/.test(bLog);
      const webReply = replies.find((r) => r.text && /℃|多云|晴|雨|气温/.test(r.text));
      ok('联网问答命中搜索（日志有「联网 …/N条」）', webLine);
      ok('联网回答带具体天气（℃/多云/晴…）', !!webReply, webReply ? JSON.stringify(webReply.text).slice(0, 90) : '');
      ok('群里闲聊没惊动 DSH（第三条前仍是 1 次）', promptCount === 1, 'promptCount=' + promptCount);
      ok('三条都没出现「本地闲聊失败」（空回复重试兜住了）', !/本地闲聊失败/.test(bLog));
      ok('联网问答也没惊动 DSH', promptCount === 1, 'promptCount=' + promptCount);
      ok('耗时在可接受范围（<220s）', (Date.now() - started) < 220000, ((Date.now() - started) / 1000).toFixed(1) + 's');
      console.log('---');
      console.log(pass + ' 通过 / ' + fail + ' 失败');
      if (fail) {
        console.log('--- bridge.log 尾部 ---');
        console.log(bLog.split('\n').slice(-25).join('\n'));
      }
      process.exit(fail ? 1 : 0);
    }
  });
}

main();
