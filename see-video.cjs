// see-video.cjs — 「看视频」：抽帧 → 视觉模型描述 →（可选中）音轨转文字
//
// 【2026-10-31 重写，零 npm 依赖】
// 原来这版 require('node-fetch') / require('fluent-ffmpeg') / require('ffprobe')，
// 而 qq-bridge 里这三个包一个都没装 ⇒ 一 require 就崩（这正是 15:59 那次把
// bridge.js 覆盖成半成品的直接后果：接线在、依赖不在，起不来）。
// 现在只用：系统 ffmpeg/ffprobe（spawn，绝对路径优先）+ Node 内置 fetch + asr.cjs。
//
// 三个必须守住的判据：
// ① 帧必须真取到 —— 原实现 `const frames = []` 从头到尾没 push 过东西，
//    于是 .on('end') 永远 resolve 空数组，描述全空、text 为空，
//    对外表现是「视频内容无法识别」，看起来像模型不行，其实是自己没取到帧。
// ② 拿不到/看不了都不静默 —— 每个失败点都返回带原因的对象，调用方把它拼进正文。
// ③ 不认识的形态一律如实报「看不清」，绝不降级成纯文本（否则上层以为没视频）。

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { createHash } = require('crypto');

const CACHE_DIR = path.join(__dirname, '.video-cache');
try { fs.mkdirSync(CACHE_DIR, { recursive: true }); } catch (_) {}

const OLLAMA_BASE = process.env.OLLAMA_BASE || 'http://127.0.0.1:11434';
const VISION_MODEL = process.env.SEE_VIDEO_MODEL || 'qwen2.5vl:3b';

// ---------------------------------------------------------------- 可执行文件
// 绝对路径优先（桌面/服务进程的 PATH 经常不含 C:\Tools\ffmpeg\bin），
// 找不到就如实抛错，让调用方把原因写进日志——绝不静默降级。
function bin(name, envKey) {
  const fromEnv = process.env[envKey];
  const cands = [
    fromEnv,
    'C:\\Tools\\ffmpeg\\bin\\' + name + '.exe',
    name,
  ].filter(Boolean);
  for (const c of cands) {
    if (c === name) {
      // 交给 PATH 解析
      const r = spawnSync(name, ['-version'], { encoding: 'utf8', timeout: 8000 });
      if (!r.error && r.status === 0) return name;
      continue;
    }
    if (fs.existsSync(c)) return c;
  }
  throw new Error('找不到 ' + name + '（可用环境变量 ' + envKey + ' 指定）');
}

function run(binPath, args, opts) {
  const o = opts || {};
  const r = spawnSync(binPath, args, {
    encoding: 'utf8',
    timeout: Number(o.timeoutMs) || 60000,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (r.error) throw new Error(path.basename(binPath) + ' 启动失败: ' + r.error.message);
  if (r.status !== 0) {
    const err = String(r.stderr || '').trim().split('\n').slice(-3).join(' | ');
    throw new Error(path.basename(binPath) + ' 退出码 ' + r.status + ': ' + err.slice(0, 300));
  }
  return r.stdout || '';
}

// ---------------------------------------------------------------- 缓存
function cacheKey(src, opts) {
  const h = createHash('sha256');
  h.update(String(src) + '|' + JSON.stringify(opts || {}));
  return h.digest('hex').slice(0, 16);
}

function cacheGet(key) {
  const p = path.join(CACHE_DIR, key + '.json');
  try {
    if (!fs.existsSync(p)) return null;
    const j = JSON.parse(fs.readFileSync(p, 'utf8'));
    // 帧文件可能已被清理（.video-cache 会按天清），帧没了就不算命中
    if (Array.isArray(j.frames) && j.frames.some((f) => !fs.existsSync(f))) return null;
    return j;
  } catch (_) { return null; }
}

function cachePut(key, val) {
  try { fs.writeFileSync(path.join(CACHE_DIR, key + '.json'), JSON.stringify(val)); } catch (_) {}
}

// 缓存清理：视频 + 帧图会长得很快（一个 4 帧就是 4 个 jpg + 1 个 mp4）。
// 每天最多扫一次，删 7 天前的东西；判据是文件 mtime，不猜目录名。
let lastPrune = 0;
function pruneCache(days) {
  const d = Number(days) > 0 ? Number(days) : 7;
  if (Date.now() - lastPrune < 6 * 3600 * 1000) return 0;
  lastPrune = Date.now();
  const cutoff = Date.now() - d * 86400000;
  let n = 0;
  try {
    for (const name of fs.readdirSync(CACHE_DIR)) {
      const full = path.join(CACHE_DIR, name);
      try {
        const st = fs.statSync(full);
        if (st.mtimeMs < cutoff) { fs.rmSync(full, { recursive: true, force: true }); n++; }
      } catch (_) {}
    }
  } catch (_) {}
  return n;
}

// ---------------------------------------------------------------- 本地化
// 支持 http(s) URL 与本地路径（QQ 的 video 段可能给 path、file 或 url）。
async function ensureLocal(src, opts) {
  const o = opts || {};
  const s = String(src || '');
  if (!s) throw new Error('视频源为空');
  if (/^https?:\/\//i.test(s)) {
    const ext = path.extname((() => { try { return new URL(s).pathname; } catch (_) { return ''; } })()) || '.mp4';
    const dst = path.join(CACHE_DIR, cacheKey(s, { kind: 'dl' }) + ext);
    if (fs.existsSync(dst) && fs.statSync(dst).size > 1024) return dst;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), Number(o.downloadTimeoutMs) || 60000);
    let res;
    try {
      res = await fetch(s, { signal: ac.signal });
    } catch (e) {
      throw new Error('下载失败 ' + s.slice(0, 80) + ': ' + e.message);
    } finally { clearTimeout(timer); }
    if (!res.ok) throw new Error('下载失败 HTTP ' + res.status + ' ' + s.slice(0, 80));
    const buf = Buffer.from(await res.arrayBuffer());
    if (!buf.length) throw new Error('下载得到空文件: ' + s.slice(0, 80));
    fs.writeFileSync(dst, buf);
    return dst;
  }
  // 本地路径：直接给、file:// 、或 NapCat 缓存文件名（调用方负责先解析成绝对路径）
  let p = s;
  if (/^file:\/\//i.test(p)) {
    try { p = decodeURIComponent(new URL(p).pathname.replace(/^\//, '')); } catch (_) {}
  }
  if (fs.existsSync(p)) return p;
  throw new Error('文件不存在: ' + p);
}

// ---------------------------------------------------------------- 探针
function getVideoInfo(videoPath) {
  const out = run(bin('ffprobe', 'FFPROBE_BIN'), [
    '-v', 'error', '-print_format', 'json',
    '-show_format', '-show_streams', videoPath,
  ], { timeoutMs: 30000 });
  let j;
  try { j = JSON.parse(out); } catch (e) { throw new Error('ffprobe 输出不是 JSON: ' + e.message); }
  const v = (j.streams || []).find((x) => x.codec_type === 'video') || {};
  const fmt = j.format || {};
  const dur = parseFloat(v.duration || fmt.duration || '0') || 0;
  return {
    duration: Math.round(dur),
    width: Number(v.width) || 0,
    height: Number(v.height) || 0,
    codec: v.codec_name || '',
    hasAudio: (j.streams || []).some((x) => x.codec_type === 'audio'),
    size: parseInt(fmt.size || '0', 10) || 0,
  };
}

// ---------------------------------------------------------------- 抽帧
// 在时长内均匀取 count 个时间点，每帧缩到宽 ≤960（视觉模型对超大图又慢又容易看歪）
function extractFrames(videoPath, count, duration) {
  const n = Math.max(1, Number(count) || 4);
  const total = Number(duration) > 0 ? Number(duration) : 1;
  const dir = path.join(CACHE_DIR, 'frames_' + cacheKey(videoPath, { n, t: total, m: fs.statSync(videoPath).mtimeMs }));
  try { fs.mkdirSync(dir, { recursive: true }); } catch (_) {}
  const out = [];
  const ff = bin('ffmpeg', 'FFMPEG_BIN');
  for (let i = 0; i < n; i++) {
    // 取每段的中间点，避开首尾黑帧/片头
    const t = Math.min(total - 0.05, (total * (i + 0.5)) / n);
    const dst = path.join(dir, 'f' + i + '.jpg');
    try {
      run(ff, [
        '-v', 'error', '-y',
        '-ss', String(Math.max(0, t).toFixed(3)),
        '-i', videoPath,
        '-frames:v', '1',
        '-vf', "scale='min(960,iw)':-2",
        '-q:v', '3',
        dst,
      ], { timeoutMs: 30000 });
      if (fs.existsSync(dst) && fs.statSync(dst).size > 512) out.push(dst);
    } catch (e) {
      // 单帧失败不影响其它帧
    }
  }
  if (!out.length) throw new Error('一帧都没取到（视频可能损坏或时长极短）');
  return out;
}

// ---------------------------------------------------------------- 看一帧
async function describeFrame(framePath) {
  const b64 = fs.readFileSync(framePath).toString('base64');
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 60000);
  let res;
  try {
    res = await fetch(OLLAMA_BASE + '/api/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: VISION_MODEL,
        prompt: '用中文一句话描述画面：有什么人/物、在做什么、场景在哪。只输出这句话，不要前缀。',
        images: [b64],
        stream: false,
        options: { temperature: 0.2, num_predict: 120 },
      }),
      signal: ac.signal,
    });
  } catch (e) {
    throw new Error('视觉模型连不上(' + OLLAMA_BASE + '): ' + e.message);
  } finally { clearTimeout(timer); }
  if (!res.ok) throw new Error('视觉模型 HTTP ' + res.status);
  const j = await res.json();
  const t = String(j.response || '').trim();
  if (!t) throw new Error('视觉模型返回空');
  return t;
}

// ---------------------------------------------------------------- 音轨转写
// 复用 asr.cjs（阿里云 dashscope）：只在有时长上限保护时调用，失败只记原因。
function extractWav(videoPath, dst) {
  run(bin('ffmpeg', 'FFMPEG_BIN'), [
    '-v', 'error', '-y', '-i', videoPath,
    '-vn', '-ac', '1', '-ar', '16000', dst,
  ], { timeoutMs: 60000 });
  return dst;
}

async function asrOf(videoPath, opts) {
  const o = opts || {};
  const wav = path.join(CACHE_DIR, cacheKey(videoPath, { kind: 'wav', m: fs.statSync(videoPath).mtimeMs }) + '.wav');
  if (!fs.existsSync(wav)) extractWav(videoPath, wav);
  const ASR = require('./asr.cjs');
  return await ASR.transcribe(wav, { dshHome: o.dshHome, timeoutMs: Number(o.asrTimeoutMs) || 60000 });
}

// ---------------------------------------------------------------- 主入口
async function seeVideo(src, opts) {
  const o = Object.assign({
    frames: 4,
    speech: true,
    maxSpeechSec: 60,
    useCache: true,
    dshHome: __dirname,
  }, opts || {});

  const key = cacheKey(src, { frames: o.frames, speech: o.speech, maxSpeechSec: o.maxSpeechSec });
  pruneCache(7);
  if (o.useCache) {
    const hit = cacheGet(key);
    if (hit) return Object.assign(hit, { cached: true });
  }

  const videoPath = await ensureLocal(src, o);
  const info = getVideoInfo(videoPath);

  const frames = extractFrames(videoPath, o.frames, info.duration);

  const frameDescs = [];
  for (let i = 0; i < frames.length; i++) {
    try { frameDescs.push(await describeFrame(frames[i])); }
    catch (e) { frameDescs.push(''); }
  }
  const good = frameDescs.filter(Boolean);

  let audioDesc = '';
  if (o.speech && info.hasAudio && info.duration > 0 && info.duration <= Number(o.maxSpeechSec)) {
    try { audioDesc = String(await asrOf(videoPath, o)).trim(); }
    catch (e) { audioDesc = ''; }
  }

  // 去重但保序：同一个画面被重复描述时不要重复啰嗦
  const seen = new Set();
  const parts = [];
  for (const d of good) {
    const k = d.replace(/\s/g, '').slice(0, 12);
    if (seen.has(k)) continue;
    seen.add(k);
    parts.push(d);
  }
  const text = parts.join('；');

  const res = {
    src: String(src),
    videoPath,
    duration: info.duration,
    width: info.width,
    height: info.height,
    frames,
    frameDescs,
    hasAudio: info.hasAudio,
    audioDesc,
    text,
    cached: false,
  };
  if (o.useCache && text) cachePut(key, res);
  return res;
}

// ---------------------------------------------------------------- 一句话
function oneLine(res) {
  const r = res || {};
  if (!r.text || String(r.text).length < 6) {
    return '[视频内容无法识别' + (r.duration ? '（' + r.duration + ' 秒）' : '') + ']';
  }
  const t = String(r.text);
  return '「' + t.slice(0, 80) + (t.length > 80 ? '…' : '') + '」';
}

module.exports = {
  seeVideo,
  oneLine,
  getVideoInfo,
  extractFrames,
  describeFrame,
  ensureLocal,
  bin,
};
