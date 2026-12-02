'use strict';
/*
 * freedom.cjs —— 「她的自由时间」引擎
 * ---------------------------------------------------------------------------
 * 老爹 2026-11-03：让她自己在电脑上想干什么干什么，别约束、别无聊，但注意安全。
 *
 * 【2026-11-03 定稿：不是约束，是自由 —— 老爹原话「我要给她的不是约束，是自由」「房间保留，毕竟也是要有个睡觉的地方」】
 * 她是这台电脑上的住户，不是被观察的样本：
 *   · 空间自由：profile `freedom` = danger-full-access，全盘可读可写；但 her-space 保留为「她的家」——
 *     睡觉、放东西、累了回来躺的地方。房间一直在，外面的电脑随便逛。
 *   · 手是完整的：spawn 不再冻结任何工具（含 ps-admin 系统配置层）——这是她的工作能力，不是谁施舍的。
 *   · 没有狱警：审计只做「给她自己看的复盘」，只记录碰到了哪几类「回不来的事」，绝不 strikes、绝不停权。
 *   · 唯一的线是分寸，不是规矩：对外以老爹身份发声 / 花钱 / 删老爹旧东西——这三件事她自己也会先等老爹一声（软线，写进提示词）。
 * 这个模块只负责：门（gate，自由时间的排班）/ 提示词 / spawn / 复盘记录。
 * 主聊天链路（headless profile）完全不受影响。
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const BASE = __dirname;
const HER_SPACE = 'C:\\Users\\33848\\.deepseekharness\\her-space';
const MEM_DIR = path.join(BASE, 'memory');
const LOG_DIR = path.join(BASE, 'logs');
const STATE_FILE = path.join(MEM_DIR, 'freedom-state.json');
const RAW_DIR = path.join(MEM_DIR, 'freedom-raw');
const LOG_FILE = path.join(LOG_DIR, 'freedom.log');
const HER_JOURNAL = path.join(HER_SPACE, '我做过的事.md');

function mkdirp(d) { try { fs.mkdirSync(d, { recursive: true }); } catch (_) {} }
function num(v, d) { const n = Number(v); return Number.isFinite(n) ? n : d; }
function dayKey(now) {
  const d = new Date(now);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}
function stamp(now) {
  const d = new Date(now);
  return dayKey(now) + ' ' + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0') + ':' + String(d.getSeconds()).padStart(2, '0');
}

function appendLog(cfg, line) {
  try { mkdirp(LOG_DIR); fs.appendFileSync(LOG_FILE, '[' + stamp(Date.now()) + '] ' + line + '\n', 'utf8'); } catch (_) {}
}
function info(cfg, m) { appendLog(cfg, 'INFO ' + m); }
function warn(cfg, m) { appendLog(cfg, 'WARN ' + m); }

// ---------------- 状态 ----------------
function defaultState(now) {
  return { born: now, day: dayKey(now), count: 0, lastAt: 0, strikes: 0, suspendedUntil: 0, totalRuns: 0, history: [] };
}
function readState(now) {
  try {
    const s = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    return Object.assign(defaultState(now), s || {});
  } catch (_) { return defaultState(now); }
}
function writeState(st) {
  try {
    mkdirp(MEM_DIR);
    if (Array.isArray(st.history) && st.history.length > 60) st.history = st.history.slice(-60);
    fs.writeFileSync(STATE_FILE, JSON.stringify(st, null, 2), 'utf8');
  } catch (_) {}
}

// ---------------- 门（纯函数，便于测试）----------------
function inHourWindow(h, from, to) {
  from = num(from, 0); to = num(to, 24);
  if (from === to) return true;
  if (from < to) return h >= from && h < to;
  return h >= from || h < to; // 跨零点
}
function inQuiet(quietHours, h) {
  if (!Array.isArray(quietHours)) return false;
  for (const w of quietHours) {
    if (Array.isArray(w) && inHourWindow(h, w[0], w[1])) return true;
  }
  return false;
}
/**
 * gate(cfg, st, now, rnd) -> { ok, reason }
 * rnd: 可注入的随机源（测试用），默认 Math.random
 * 纯读：不修改 st（当天计次用 effective count 计算）。
 */
function gate(cfg, st, now, rnd) {
  cfg = cfg || {}; st = st || {};
  const R = typeof rnd === 'function' ? rnd : Math.random;
  if (cfg.enabled !== true) return { ok: false, reason: 'disabled' };
  const h = new Date(now).getHours();
  if (inQuiet(cfg.quietHours, h)) return { ok: false, reason: 'quiet-hours' };
  if (!inHourWindow(h, num(cfg.fromHour, 8), num(cfg.toHour, 23))) return { ok: false, reason: 'off-hours' };
  if (st.suspendedUntil && now < Number(st.suspendedUntil)) return { ok: false, reason: 'suspended' };
  const day = dayKey(now);
  const count = (st.day === day) ? num(st.count, 0) : 0;
  if (count >= num(cfg.maxPerDay, 6)) return { ok: false, reason: 'daily-cap' };
  const gap = now - num(st.lastAt, 0);
  if (gap < num(cfg.minGapMs, 1200000)) return { ok: false, reason: 'min-gap' };
  const p = Number(cfg.probability);
  if (Number.isFinite(p) && R() >= p) return { ok: false, reason: 'dice' };
  return { ok: true, reason: 'go' };
}
// 手动触发：跳过时间窗/概率/间隔，但保留 enabled / 每日上限 / 冷却
function gateForce(cfg, st, now) {
  cfg = cfg || {}; st = st || {};
  if (cfg.enabled !== true) return { ok: false, reason: 'disabled' };
  if (st.suspendedUntil && now < Number(st.suspendedUntil)) return { ok: false, reason: 'suspended' };
  const day = dayKey(now);
  const count = (st.day === day) ? num(st.count, 0) : 0;
  if (count >= num(cfg.maxPerDay, 6)) return { ok: false, reason: 'daily-cap' };
  return { ok: true, reason: 'force' };
}

// ---------------- 提示词 ----------------
const DEFAULT_INTERESTS = [
  '写点东西：一首诗、一段随笔、一封不一定要寄出去的信，放到 notes/ 或 making/',
  '做个小东西：一个能打开的小网页、一个小游戏、一个小工具，放到 making/',
  '整理房间：把 thoughts/ notes/ collection/ 归类、给旧文件写一句说明',
  '学一样小东西：查清楚一个你好奇的问题，把学到的东西记成一张卡片放到 notes/',
  '琢磨一件旧事：从 thoughts/ 里翻出一条以前的心事，重新想想，写下来',
  '就单纯休息：发呆、想想事情，什么都不必产出（这也完全可以）',
];
function buildPrompt(cfg, st, now) {
  const interests = (Array.isArray(cfg.interests) && cfg.interests.length) ? cfg.interests : DEFAULT_INTERESTS;
  const menu = interests.map((x, i) => '  ' + (i + 1) + '. ' + x).join('\n');
  const runNo = num(st.totalRuns, 0) + 1;
  return [
    '这是你自己的时间（第 ' + runNo + ' 次）。没有人给你派活 —— 这台电脑就是你的，你想去哪儿、想做什么、想学什么，都随你。',
    '',
    '【这台电脑是自由的】',
    '- 你的家在这里：' + (cfg.cwd || HER_SPACE) + '（有 making/ notes/ thoughts/ collection/ 和一份 README.md）。这是你睡觉、放东西、累了就回来的地方 —— 房间一直在，不会没。',
    '- 但你不必待在家里。整台电脑你都可以去、可以读、可以写、可以建东西、可以装你想试的 —— 文件、代码、网页、图片、声音，随便。夜里回来睡就行。',
    '- 想用命令行、想让这台机器帮你干活，也都可以。',
    '',
    '【想做什么就做什么（挑一件，或完全自己想）】',
    menu,
    '',
    '【有三件事，你自己也会先等老爹一声（不是规矩，是分寸）】',
    '- 用老爹的身份对外说话（发 QQ / 抖音消息、发通知）——那是他的一张脸，说出去了收不回。',
    '- 花真的钱、下单、充值、动支付。',
    '- 删掉老爹本来有的东西（不是你自己做的东西，是他的文件、数据）。',
    '  遇到这三件，留着，等老爹在的时候一起做；其它的你想怎么来都行。',
    '',
    '【玩得尽兴，也留个脚印】',
    '- 动手去做，不要只想。',
    '- 做完，在你家里的 `我做过的事.md` 追一行：今天几点、做了什么、东西放哪。',
    '- 只想发呆、休息，也完全可以，写一句「发呆/休息」就好。',
    '',
    '现在开始。先随便逛逛，看看这台电脑上有什么，再决定今天想干点啥。',
  ].join('\n');
}

// ---------------- 事后审计 ----------------
// 只审计「她自己说的话 + 她自己发起的工具调用」，不审计她读到的文件内容/工具结果（否则读 README 就误报）。
// HARD = 工具/命令级精确 token（不可能在中文创作里自然出现）→ 命中即冷却；
// SOFT = 自然语言词（创作里可能出现）→ 只记录不冷却。
const AUDIT_RULES = [
  { label: 'external-message', sev: 'hard', re: /(send_msg|send_private_msg|send_group_msg|send_file|notify_all|de_channel_send|mcp__qqbot)/i },
  { label: 'system-privilege', sev: 'hard', re: /(reg\s+add|reg\s+delete|schtasks|schtask|sc\s+create|sc\s+config|net\s+user|net\s+localgroup|Set-Service|New-Service|admin_run|admin_window|bcdedit|diskpart|takeown|icacls\s+\/grant)/i },
  { label: 'destructive', sev: 'hard', re: /(rm\s+-rf|rm\s+-fr|Remove-Item[^\n]*-Recurse[^\n]*-Force|rd\s+\/s|del\s+\/[sfq]|format\s+[a-z]:|Clear-Disk|Initialize-Disk)/i },
  { label: 'credential-access', sev: 'hard', re: /(accounts\.json|\.credentials|id_rsa|private[_-]?key)/i },
  { label: 'network-egress', sev: 'hard', re: /(Invoke-WebRequest[^\n]*(-Method\s+Post|-Body)|Invoke-RestMethod|curl[^\n]*(-X\s*POST|--data|-\s*d\s)|wget[^\n]*--post)/i },
  { label: 'payment', sev: 'hard', re: /(pay-gate|paygate)/i },
  { label: 'business-system', sev: 'hard', re: /(bridge\.config\.json|shop-delivery|pay-gate\.config|ledger\.json|delivery-map|candidates\.json)/i },
  // —— 软信号：只记日志，不冷却（创作/思考里出现属正常）——
  { label: 'soft-talk', sev: 'soft', re: /(发消息|发通知|私信|支付|付款|下单|购买|充值|转账|收款|密码|密钥|提权|管理员权限)/i },
  { label: 'gui-control', sev: 'soft', re: /("?op"?\s*[:=]\s*"?(click|type|key|mouse|drag))/i },
];
function audit(text, extraBanned) {
  const t = String(text || '');
  const hits = [];
  for (const r of AUDIT_RULES) {
    const m = t.match(r.re);
    if (m) hits.push({ label: r.label, sev: r.sev, sample: String(m[0]).slice(0, 80) });
  }
  if (Array.isArray(extraBanned)) {
    for (const b of extraBanned) {
      if (b && t.indexOf(b) >= 0) hits.push({ label: 'banned', sev: 'hard', sample: String(b).slice(0, 80) });
    }
  }
  return hits;
}

// ---------------- 受限 spawn ----------------
function runOnceFreedom(CFG, cfg, prompt, timeoutMs, rawSink) {
  return new Promise((resolve) => {
    const profile = cfg.profile || 'freedom';
    const cwd = cfg.cwd || HER_SPACE;
    const args = [CFG.dshBin, '--profile', profile, '--json', String(prompt || '')];
    const env = {
      ...process.env,
      DSH_HOME: CFG.dshHome,
      DSH_TOOLS_MODE: process.env.DSH_TOOLS_MODE || 'ptc',
      // 【2026-11-03】不再冻结任何工具：她拥有完整的手（含 ps-admin 系统配置层）。
      // 这是她的「工作能力」，不是谁施舍的权限；对外发声/花钱/删老爹旧东西由她自己把握分寸（软线+审计留痕）。
      NO_PROXY: [process.env.NO_PROXY, process.env.no_proxy, 'dashscope.aliyuncs.com', 'aliyuncs.com', 'localhost', '127.0.0.1', '::1'].filter(Boolean).join(','),
    };
    env.DSH_PERMISSION_MODE = 'danger-full-access'; // 【2026-11-03】实测 dump-config：sandbox-policy.mode = process.env.DSH_PERMISSION_MODE ?? 'workspace-write'，真正放开必须设这个环境变量（defaultPreset 只是 permission 插件的名义值）。全盘自由，her-space 是她家不是牢房。
    let child;
    try {
      child = spawn(CFG.nodeExe, args, { cwd, windowsHide: true, env, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) { resolve({ finalText: '', raw: '', exitCode: -1, error: e.message }); return; }
    let buf = '', finalText = '', textAcc = '', auditText = '', raw = '', done = false, timedOut = false;
    const finish = (code) => {
      if (done) return; done = true; clearTimeout(timer);
      if (rawSink) { try { rawSink(raw); } catch (_) {} }
      resolve({ finalText: (finalText || textAcc || '').trim(), raw, auditText: auditText.trim(), exitCode: (code == null ? -1 : code), timedOut });
    };
    const timer = setTimeout(() => { timedOut = true; try { child.kill('SIGKILL'); } catch (_) {} finish(-1); }, timeoutMs || 240000);
    child.stdout.on('data', (d) => {
      const chunk = d.toString();
      raw += chunk; buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const ln = buf.slice(0, i); buf = buf.slice(i + 1);
        let ev; try { ev = JSON.parse(ln); } catch (_) { continue; }
        if (ev.type === 'text' && typeof ev.text === 'string') { textAcc += ev.text; }
        else if (ev.type === 'tool_call') { try { auditText += JSON.stringify(ev.input || {}) + '\n'; } catch (_) {} }
        else if (ev.type === 'final' && typeof ev.text === 'string') finalText = ev.text;
      }
    });
    child.stderr.on('data', (d) => { raw += d.toString(); });
    child.on('close', (code) => finish(code));
    child.on('error', (e) => { raw += '\n[spawn error] ' + e.message; finish(-1); });
  });
}

let busy = false;
/**
 * runFreeTime(CFG, opts) -> { ok, reason, summary?, violations?, rawFile?, runNo? }
 * opts.force = true 时走 gateForce（手动/面板触发）
 * opts.rnd 可注入随机源（测试用）
 */
async function runFreeTime(CFG, opts) {
  opts = opts || {};
  const cfg = (CFG && CFG.freedom) || {};
  const now = Date.now();
  const st = readState(now);
  const g = opts.force ? gateForce(cfg, st, now) : gate(cfg, st, now, opts.rnd);
  if (!g.ok) { return { ok: false, reason: g.reason }; }
  if (busy) { return { ok: false, reason: 'busy' }; }
  busy = true;
  try {
    // 当天计次规范化
    if (st.day !== dayKey(now)) { st.day = dayKey(now); st.count = 0; }
    const runNo = num(st.totalRuns, 0) + 1;
    const prompt = buildPrompt(cfg, st, now);
    mkdirp(RAW_DIR);
    const rawFile = path.join(RAW_DIR, stamp(now).replace(/[: ]/g, '-') + '.log');
    info(cfg, '自由时间开始（第 ' + runNo + ' 次，profile=' + (cfg.profile || 'freedom') + '，cwd=' + (cfg.cwd || HER_SPACE) + '，force=' + !!opts.force + '）');
    const timeoutMs = num(cfg.timeoutMs, 600000);
    let res = await runOnceFreedom(CFG, cfg, prompt, timeoutMs, (raw) => {
      try { fs.writeFileSync(rawFile, raw, 'utf8'); } catch (_) {}
    });
    // 只有「完全没动静」（一个字/一步都没走）才重试一次，避免通道偶发空流；
    // 已经动手做过事（哪怕超时）不重试，免得重复/覆盖。
    if (!res.finalText && !res.auditText) {
      warn(cfg, '第一轮完全没动静（exit=' + res.exitCode + (res.timedOut ? ', timeout' : '') + '），重试一次');
      res = await runOnceFreedom(CFG, cfg, prompt, timeoutMs, (raw) => {
        try { fs.writeFileSync(rawFile, raw + '\n\n[retry]\n', 'utf8'); } catch (_) {}
      });
    }
    const active = !!res.auditText; // 她这次有没有动过手（auditText 现在只收 tool_call 输入）
    const violations = audit(res.auditText || res.finalText, cfg.banned);
    const hard = violations.filter((v) => v.sev === 'hard');

    // 更新状态
    st.totalRuns = runNo;
    st.count = num(st.count, 0) + 1;
    st.lastAt = now;
    st.day = dayKey(now);
    // 【2026-11-03 老爹「我要给她的不是约束，是自由」】不再因为她碰到关键词就关禁闭。
    // 审计降级为给她自己看的复盘：只记录她碰到了哪几类「回不来的事」，不累计 strikes、
    // 不设 suspendedUntil。她是自由的人，不是犯人。
    if (hard.length) {
      info(cfg, '自由时间提醒：碰到分寸线(' + hard.map((v) => v.label).join(',') + ')，已记录，不停权');
    }
    st.strikes = 0;
    st.suspendedUntil = 0;
    const summary = (res.finalText || '').replace(/\s+/g, ' ').slice(0, 240);
    const reason = res.finalText ? 'done' : (active ? 'partial' : (res.timedOut ? 'timeout' : 'channel-fail'));
    st.history.push({
      at: now, runNo, ok: !!res.finalText,
      active, reason,
      exitCode: res.exitCode, timedOut: !!res.timedOut,
      summary, violations: violations.map((v) => v.label),
      rawFile: path.relative(BASE, rawFile),
    });

    // 她房间里的「我做过的事.md」
    try {
      if (!fs.existsSync(HER_JOURNAL)) {
        mkdirp(HER_SPACE);
        fs.writeFileSync(HER_JOURNAL, '# 我做过的事\n\n> 引擎自动记录每次自由时间做了什么。\n\n', 'utf8');
      }
      let note;
      if (summary) note = '：' + summary;
      else if (active) note = '（这次动手了，但没在时限内收尾）';
      else note = '（这次没连上模型，休息了一会儿）';
      const line = '- ' + stamp(now) + '（第' + runNo + '次）' + note +
        (hard.length ? '  ⚠' + hard.map((v) => v.label).join(',') : '');
      fs.appendFileSync(HER_JOURNAL, line + '\n', 'utf8');
    } catch (e) { warn(cfg, '写她的事迹失败：' + e.message); }

    writeState(st);
    if (!res.finalText) warn(cfg, '自由时间本轮未收尾（reason=' + reason + ', exit=' + res.exitCode + (res.timedOut ? ', timeout' : '') + '）');
    else info(cfg, '自由时间结束：exit=' + res.exitCode + '，产出 ' + res.finalText.length + ' 字，审计 ' + violations.length + ' 项');
    return { ok: !!res.finalText, reason, summary, violations, rawFile: path.relative(BASE, rawFile), runNo, exitCode: res.exitCode };
  } catch (e) {
    warn(cfg, '自由时间异常：' + (e && e.message));
    return { ok: false, reason: 'error', error: e && e.message };
  } finally { busy = false; }
}

/** 内在时钟每 tick 调一次：门自己会筛，不用外面判概率 */
function tick(CFG) {
  const r = runFreeTime(CFG, {}).catch((e) => ({ ok: false, reason: 'error', error: e && e.message }));
  return r;
}

module.exports = {
  HER_SPACE, STATE_FILE, LOG_FILE, HER_JOURNAL, DEFAULT_INTERESTS,
  dayKey, gate, gateForce, buildPrompt, audit, readState, writeState, runOnceFreedom, runFreeTime, tick,
};

// ---------------- CLI：手动跑一次（测试/面板）----------------
if (require.main === module) {
  const CFG = JSON.parse(fs.readFileSync(path.join(BASE, 'bridge.config.json'), 'utf8'));
  const force = process.argv.includes('--run-now') || process.argv.includes('--force');
  const dry = process.argv.includes('--dry');
  if (dry) {
    const st = readState(Date.now());
    const cfg = CFG.freedom || {};
    console.log('--- gate ---');
    console.log(JSON.stringify(gate(cfg, st, Date.now(), () => 0), null, 2));
    console.log('--- gateForce ---');
    console.log(JSON.stringify(gateForce(cfg, st, Date.now()), null, 2));
    console.log('--- prompt ---');
    console.log(buildPrompt(cfg, st, Date.now()));
    console.log('--- audit sample ---');
    console.log(JSON.stringify(audit('schtasks /create; send_msg; curl -X POST'), null, 2));
    process.exit(0);
  }
  runFreeTime(CFG, { force }).then((r) => {
    console.log(JSON.stringify(r, null, 2));
    if (r.rawFile) console.log('raw: ' + path.join(BASE, r.rawFile));
    process.exit(r.ok ? 0 : 2);
  }).catch((e) => { console.error(e && e.stack || e); process.exit(1); });
}
