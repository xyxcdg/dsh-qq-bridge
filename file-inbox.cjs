'use strict';
// ---------------------------------------------------------------- 文件接收
// 【2026-12-09 老爹要求「QQ文件你也要收」】
// 背景：bridge.js 的消息链路只处理 image / record / video 三种段，'
// 只发文件（不带文字）的消息会落到「收到空文本消息，已忽略」——
// 日志里是 WARN 不是 ERROR，外观完全像「机器人没收到」。
// 实测 2026-12-09 老爹连发三次简历文件，日志里三次空文本忽略，一次都没落盘。
//
// 本模块职责（只做「把文件落到本地并给出路径」，不做业务判断）：
//   1. 从 file 段挑出可用来源：data.path > data.file > data.url（NapCat 三种形态都见过）
//   2. 取不到就用 get_file（缓存名形态，例如 8f3a...amr 这种没有扩展名/不在磁盘的）
//   3. 复制进 inbox/<YYYYMMDD>/<ts>-<i>-<原文件名>，原文件不动
//   4. 返回 {file, name, size, ok} —— 调用方把路径拼进任务正文
// 纪律：任何一步失败都必须保留「这是一个文件」这个事实（name 照样返回），
// 不允许降级成「什么都没有」——那正是这次故障的形态。

const fs = require('fs');
const path = require('path');

function pickFileSource(seg) {
  const d = (seg && seg.data) || {};
  const name = String(d.file_name || d.name || d.file || '').trim();
  const cands = [d.path, d.file, d.url];
  for (const c of cands) {
    if (!c) continue;
    const s = String(c);
    const isUrl = /^https?:\/\//i.test(s);
    if (!isUrl && fs.existsSync(s)) return { source: s, kind: 'local', name };
    if (isUrl) return { source: s, kind: 'url', name };
    if (s) return { source: s, kind: 'raw', name }; // 缓存名/文件名，交给 get_file
  }
  return { source: '', kind: 'none', name };
}

function safeName(name, fallback) {
  const base = String(name || fallback || 'file').replace(/[\\/:*?"<>|\r\n]/g, '_').trim();
  return base || 'file';
}

async function resolveFiles(message, opts) {
  const o = opts || {};
  const callApi = o.callApi;
  const warn = o.warn || (() => {});
  const info = o.info || (() => {});
  const inboxDir = o.inboxDir || path.join(process.cwd(), 'inbox');
  const segs = Array.isArray(message) ? message.filter((s) => s && s.type === 'file') : [];
  if (!segs.length) return [];

  const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const dir = path.join(inboxDir, day);
  try { fs.mkdirSync(dir, { recursive: true }); } catch (_) {}

  const out = [];
  for (let i = 0; i < segs.length; i++) {
    const d = (segs[i] && segs[i].data) || {};
    const picked = pickFileSource(segs[i]);
    const orig = safeName(picked.name, 'file-' + i);
    const declaredSize = Number(d.file_size || d.size || 0) || 0;
    let local = '';

    if (picked.kind === 'local') {
      local = picked.source;
    } else if (picked.kind !== 'none' && typeof callApi === 'function') {
      // get_file 的入参形态在 NapCat 里是 {file, file_id}；把能给的都给上，
      // 它按其中任一能解析的走（实测传缓存名 file 即可）。
      const arg = { file: picked.source };
      if (d.file_id) arg.file_id = String(d.file_id);
      try {
        const r = await callApi('get_file', arg);
        const got = r && (r.file || r.file_name || (r.data && (r.data.file || r.data.file_name)));
        if (got && fs.existsSync(got)) local = got;
        else if (got) warn('文件取本地路径失败（返回不可用）: ' + String(got).slice(0, 80));
      } catch (e) {
        warn('文件 get_file 失败: ' + (e && e.message));
      }
    }

    // 兜底：get_file 只给了名字/相对路径时，试着在 NapCat 的缓存目录里按名字找
    if (!local && picked.source && !/^https?:/i.test(picked.source)) {
      const guess = path.join(process.env.NAPCAT_TMP || '', String(picked.source));
      if (fs.existsSync(guess)) local = guess;
    }

    if (!local || !fs.existsSync(local)) {
      // 保留事实：这是文件，只是没落地 —— 调用方必须把这一句写进正文
      warn('文件未落地: name=' + orig + ' size=' + declaredSize + ' kind=' + picked.kind);
      out.push({ ok: false, name: orig, size: declaredSize, file: '' });
      continue;
    }

    const ext = path.extname(local) || path.extname(orig) || '';
    const dst = path.join(dir, String(Date.now()) + '-' + i + '-' + safeName(path.basename(orig, path.extname(orig)), 'file') + ext);
    try {
      fs.copyFileSync(local, dst);
    } catch (e) {
      warn('文件复制失败（改用原路径）: ' + (e && e.message));
      out.push({ ok: true, name: orig, size: declaredSize, file: local });
      continue;
    }
    let size = declaredSize;
    try { size = fs.statSync(dst).size; } catch (_) {}
    info('文件已落地: ' + dst + '（' + size + ' B，原名 ' + orig + '）');
    out.push({ ok: true, name: orig, size, file: dst });
  }
  return out;
}

// 拼进任务正文的那几行。失败的也写，写明「没拿到」而不是装作没这事。
function fileNoteOf(files) {
  if (!Array.isArray(files) || !files.length) return '';
  return files.map((f) => {
    if (!f || !f.file) return '[文件] ' + (f.name || '(未知)') + '（没拿到，路径不可用）';
    return '[文件] ' + f.file + '（原名 ' + f.name + '，' + f.size + ' 字节）';
  }).join('\n');
}

module.exports = { resolveFiles, fileNoteOf, pickFileSource };
