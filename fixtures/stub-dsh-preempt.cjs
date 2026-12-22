'use strict';
// preempt 专用假 DSH（2026-12-22 插队合并版）：只按【本次任务】那一段判。
//   慢任务            → 8s 后回「慢答」（被插队时会被杀，正常情况下不应单独发出）
//   慢任务 + 快问题   → 说明两条已合并进同一次调用 → 3s 后回「合答」
//   追问              → 0.2s 后回「追问答」
//   其它              → 0.2s 后回「快答」
const prompt = String(process.argv[process.argv.length - 1] || '');
const m = prompt.match(/【本次任务】([\s\S]*)$/);
const body = m ? m[1] : prompt;
const hasSlow = body.includes('慢任务');
const hasFast = body.includes('快问题');
const hasFollow = body.includes('追问');
let text = '快答';
let delay = 200;
if (hasSlow && hasFast) { text = '合答'; delay = 3000; }
else if (hasSlow) { text = '慢答'; delay = 8000; }
else if (hasFollow) { text = '追问答'; delay = 200; }
process.stdout.write(JSON.stringify({ type: 'session', sessionId: 'session-44444444-4444-4444-4444-444444444444', cwd: __dirname }) + '\n');
setTimeout(() => {
  process.stdout.write(JSON.stringify({ type: 'final', text }) + '\n');
  process.exit(0);
}, delay);
