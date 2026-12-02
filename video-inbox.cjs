// video-inbox.cjs — QQ 视频段的「落地 + 看懂」编排层（可单测）
//
// 【2026-10-31】从 bridge.js 里抽出来：原来这段编排和 QQ 事件循环搅在一起，
// 想验证「视频段能不能被看懂」只能真发一条 QQ 视频消息，等于没法验收。
// 抽成模块后，测试只要造一个 OneBot 形态的 evt + 一个假的 callApi 就能跑全流程。
//
// 职责边界（谁负责什么，写清楚免得两头维护）：
//   · 这里：挑源（path/file/url）→ get_file 解析 NapCat 缓存名 → 调 see-video → 复制进 inbox → 拼一句人话
//   · see-video.cjs：纯媒体处理（探针 / 抽帧 / 视觉模型 / 音轨转写 / 缓存）
//   · bridge.js：只负责把它挂到消息链路上（videoNote）
//
// 三条不许破的纪律：
//  ① 失败保留「这是视频」这个事实，返回 ok:false + 人话原因，绝不返回空字符串让上层当纯文本；
//  ② 任何一步失败都不抛到调用方之外（调用方 catch 只做日志兜底）；
//  ③ 依赖注入（callApi/warn/info/seeVideo），这样测试能替换成假的，生产用真的。

const fs = require('fs');
const path = require('path');

// 从 OneBot v11 的 video 段里挑一个可用的源：
// path（NapCat 本地缓存）> file（可能是缓存名）> url
function pickVideoSource(d) {
  const data = d || {};
  const cands = [data.path, data.file, data.url].filter((x) => x && typeof x === 'string');
  for (const c of cands) {
    if (fs.existsSync(c)) return { kind: 'local', value: c };
    if (/^https?:\/\//i.test(c)) return { kind: 'url', value: c };
  }
  return cands.length ? { kind: 'raw', value: cands[0] } : null;
}

function extOf(p, fallback) {
  const e = path.extname(String(p || '')).toLowerCase();
  return e && e.length <= 6 ? e : (fallback || '.mp4');
}

// deps: { callApi, warn, info, inboxDir, videoCfg, dshHome, seeVideo(可选，测试注入) }
async function resolveVideos(message, deps) {
  const d = deps || {};
  const warn = typeof d.warn === 'function' ? d.warn : () => {};
  const info = typeof d.info === 'function' ? d.info : () => {};
  const callApi = typeof d.callApi === 'function' ? d.callApi : async () => null;
  const cfg = d.videoCfg || {};
  const inboxDir = d.inboxDir || path.join(__dirname, 'inbox');

  const segs = Array.isArray(message) ? message.filter((s) => s && s.type === 'video') : [];
  if (!segs.length) return [];

  let SV = d.seeVideo || null;
  if (!SV) SV = require('./see-video.cjs');

  const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const dir = path.join(inboxDir, day);
  try { fs.mkdirSync(dir, { recursive: true }); } catch (_) {}

  const out = [];
  for (let i = 0; i < segs.length; i++) {
    const data = (segs[i] && segs[i].data) || {};
    try {
      const pick = pickVideoSource(data);
      if (!pick) { out.push({ ok: false, error: '消息里没有文件地址' }); continue; }
      let src = pick.value;

      // NapCat 的 video 段常常只给一个缓存文件名：先用 get_file 换成真实路径。
      // get_file 不存在/失败都不算致命 —— 有些版本直接给 path。
      if (pick.kind === 'raw') {
        try {
          const gf = await callApi('get_file', { file: src });
          const real = gf && (gf.file || (gf.data && gf.data.file));
          if (real && fs.existsSync(real)) src = real;
        } catch (e) { warn('视频 get_file 失败: ' + (e && e.message)); }
      }

      const res = await SV.seeVideo(src, {
        frames: Number(cfg.frames) > 0 ? Number(cfg.frames) : 4,
        speech: cfg.speech !== false,
        maxSpeechSec: Number(cfg.maxSpeechSec) > 0 ? Number(cfg.maxSpeechSec) : 60,
        useCache: true,
        dshHome: d.dshHome || __dirname,
      });

      // 留一份到 inbox（Agent 想自己再看一眼时有绝对路径可用）
      let kept = res.videoPath;
      try {
        if (kept && fs.existsSync(kept) && path.dirname(kept) !== dir) {
          const dst = path.join(dir, Date.now() + '-' + i + extOf(kept));
          fs.copyFileSync(kept, dst);
          kept = dst;
        }
      } catch (_) {}

      const describe = (SV.oneLine ? SV.oneLine(res) : '') +
        (res.audioDesc ? ' 声音里说：' + String(res.audioDesc).slice(0, 120) : '');

      if (res.text) {
        info('视频看懂: ' + res.duration + 's / 帧 ' + (res.frames ? res.frames.length : 0) + ' / ' + String(res.text).slice(0, 40));
      } else {
        warn('视频看清了但没描述出来: ' + String(src).slice(0, 60));
      }

      out.push({
        ok: !!res.text,
        describe,
        videoPath: kept,
        duration: res.duration,
        hasAudio: !!res.hasAudio,
        error: res.text ? '' : '画面没描述出来',
      });
    } catch (e) {
      warn('视频看不懂: ' + (e && e.message));
      out.push({ ok: false, error: (e && e.message) || '处理失败' });
    }
  }
  return out;
}

// 把 resolveVideos 的结果拼成任务正文里的那一段
function videoNoteOf(vids) {
  if (!Array.isArray(vids) || !vids.length) return '';
  return vids.map((v) => {
    if (v && v.ok) {
      const meta = v.duration ? '（' + v.duration + ' 秒' + (v.hasAudio ? '，有声音' : '') + '）' : '';
      return '[视频] ' + meta + v.describe + (v.videoPath ? '\n[视频文件] ' + v.videoPath : '');
    }
    return '[视频] 没看清（' + ((v && v.error) || '未知原因') + '）';
  }).join('\n');
}

module.exports = { pickVideoSource, resolveVideos, videoNoteOf };
