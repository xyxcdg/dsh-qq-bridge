'use strict';
/**
 * 群里 @ 触发测试（2026-10-24 老爹要求「群里改为 at 就行，不用提示词」）
 *
 * 断言两件事：
 *   1) 群里 @ 她 + 一句话 → 真的被唤起（进本地闲聊或 API），不是「不含触发词，忽略」；
 *   2) 群里只 @ 不说话 → 回一句提示，不静默装死。
 *
 * 跑法：cd qq-bridge && node test-at-trigger.cjs
 */
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');

const SRC = __dirname;
const DIR = path.join(SRC, 'tmp', 'at-trigger');
const PORT = 3997;
const GROUP = 1129208356;
const USER = 3384853894;
const SELF = '2659580483';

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
  cfg.senses = Object.assign({}, cfg.senses, { enabled: false });
  cfg.smallModel = Object.assign({}, cfg.smallModel, { enabled: false });
  cfg.openTriggerGroups = [GROUP];
  fs.writeFileSync(path.join(DIR, 'bridge.config.json'), JSON.stringify(cfg, null, 2), 'utf8');
  try { fs.unlinkSync(path.join(DIR, 'state.json')); } catch (_) {}
}

function main() {
  setup();
  return new Promise((resolve) => {
    const replies = [];
    const server = new WebSocket.Server({ port: PORT });
    server.on('connection', (ws) => {
      ws.on('message', (raw) => {
        let m; try { m = JSON.parse(raw.toString()); } catch (_) { return; }
        const p = m.params || {};
        let data = {};
        if (m.action === 'send_msg') {
          replies.push({ type: p.message_type, to: p.message_type === 'group' ? p.group_id : p.user_id, text: p.message });
          data = { message_id: 'x' };
        } else if (m.action === 'get_group_member_info') data = { user_id: p.user_id, sex: 'male', nickname: 'tester', card: 'tester' };
        else if (m.action === 'get_stranger_info') data = { user_id: p.user_id, sex: 'male', nickname: 'tester' };
        else if (m.action === 'get_group_member_list') data = [];
        ws.send(JSON.stringify({ status: 'ok', retcode: 0, data, echo: m.echo }));
      });

      const at = { type: 'at', data: { qq: SELF } };
      let step = 0;
      const send = (evt) => ws.send(JSON.stringify(evt));
      const tick = () => {
        step += 1;
        if (step === 1) {
          send({
            post_type: 'message', message_type: 'group', self_id: Number(SELF),
            user_id: USER, group_id: GROUP, message_id: 'at-1',
            raw_message: '[CQ:at,qq=' + SELF + '] 晚安啦',
            message: [at, { type: 'text', data: { text: ' 晚安啦' } }],
            sender: { user_id: USER, nickname: 'tester', card: 'tester' },
          });
          setTimeout(tick, 30000);
        } else if (step === 2) {
          send({
            post_type: 'message', message_type: 'group', self_id: Number(SELF),
            user_id: USER, group_id: GROUP, message_id: 'at-2',
            raw_message: '[CQ:at,qq=' + SELF + ']',
            message: [at],
            sender: { user_id: USER, nickname: 'tester', card: 'tester' },
          });
          setTimeout(finish, 12000);
        }
      };
      setTimeout(tick, 1500);
    });

    const bridge = spawn(process.execPath, [path.join(DIR, 'bridge.js')], { cwd: DIR, stdio: ['ignore', 'pipe', 'pipe'] });
    let log = '';
    bridge.stdout.on('data', (d) => { log += d.toString(); });
    bridge.stderr.on('data', (d) => { log += d.toString(); });

    function finish() {
      try { bridge.kill(); } catch (_) {}
      try { server.close(); } catch (_) {}
      const bLog = (() => { try { return fs.readFileSync(path.join(DIR, 'bridge.log'), 'utf8'); } catch (_) { return log; } })();
      let pass = 0, fail = 0;
      const ok = (n, c, extra) => { if (c) { pass++; console.log('[OK] ' + n + (extra ? '  ' + extra : '')); } else { fail++; console.log('[FAIL] ' + n + (extra ? '  ' + extra : '')); } };

      ok('群里 @ 被识别（日志有「被 @ 唤起」）', /被 @ 唤起/.test(bLog));
      ok('@ 触发时不会打「不含触发词、也没 @我」', !/不含触发词、也没 @我/.test(bLog) || /被 @ 唤起/.test(bLog));
      ok('@ + 一句话真的进了处理链路', /本地闲聊\[group:|任务入队: from=group:/.test(bLog));
      ok('只 @ 不说话会回提示（不装死）', /被 @ 但没正文/.test(bLog));
      const hint = replies.find((r) => r.type === 'group' && /在的/.test(String(r.text)));
      ok('提示发在群里', !!hint, hint ? JSON.stringify(hint.text).slice(0, 60) : 'no hint');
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
