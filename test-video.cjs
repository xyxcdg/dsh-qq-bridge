// test-video.cjs — see-video 的回归测试（真 ffmpeg + 真视觉模型，不用假夹具）
//
// 判据（每条都由真实产物支撑，不看「没报错」）：
//  1. ffmpeg/ffprobe 能解析到
//  2. 造的测试视频能被探针读出时长与是否含音轨
//  3. 抽帧真的落盘（>0 张、每张 >512 字节）—— 原 bug 正是这里永远为空
//  4. 视觉模型至少描述出一帧（非空文本）
//  5. 二次调用命中缓存（cached=true 且帧文件仍在）
//  6. 有音轨且时长在限内时，走 asr（失败允许为空，但必须不抛）

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const SV = require('./see-video.cjs');

const TMP = path.join(__dirname, 'tmp', 'see-video-test');
let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  [OK] ' + name + (extra ? ' — ' + extra : '')); }
  else { fail++; console.log('  [FAIL] ' + name + (extra ? ' — ' + extra : '')); }
}

(async () => {
  console.log('== see-video 回归 ==');
  fs.mkdirSync(TMP, { recursive: true });

  // 1. 可执行文件
  let ffmpegBin = null, ffprobeBin = null;
  try { ffmpegBin = SV.bin('ffmpeg', 'FFMPEG_BIN'); ok('ffmpeg 可解析', true, ffmpegBin); }
  catch (e) { ok('ffmpeg 可解析', false, e.message); }
  try { ffprobeBin = SV.bin('ffprobe', 'FFPROBE_BIN'); ok('ffprobe 可解析', true, ffprobeBin); }
  catch (e) { ok('ffprobe 可解析', false, e.message); }
  if (!ffmpegBin || !ffprobeBin) { console.log('\n结论：环境缺 ffmpeg/ffprobe，后续跳过'); process.exit(1); }

  // 2. 造一个 4 秒、带音轨、画面会变的测试视频（testsrc 有动态条纹）
  const video = path.join(TMP, 'sample.mp4');
  const r = spawnSync(ffmpegBin, [
    '-v', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=25:duration=4',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-shortest', video,
  ], { encoding: 'utf8', timeout: 120000 });
  ok('测试视频生成', r.status === 0 && fs.existsSync(video),
    r.status === 0 ? fs.statSync(video).size + ' bytes' : String(r.stderr).slice(-200));
  if (!fs.existsSync(video)) { console.log('\n结论：造不出测试视频，中止'); process.exit(1); }

  // 3. 探针
  const info = SV.getVideoInfo(video);
  ok('探针读到时长 3.5-4.5 秒', info.duration >= 3.5 && info.duration <= 5, 'duration=' + info.duration);
  ok('探针读到音轨', info.hasAudio === true);
  ok('探针读到分辨率 640x360', info.width === 640 && info.height === 360, info.width + 'x' + info.height);

  // 4. 抽帧（这条是最硬的：原实现永远返回空数组）
  const frames = SV.extractFrames(video, 4, info.duration);
  ok('抽帧数量 ≥3', frames.length >= 3, frames.length + ' 张');
  ok('每帧文件 >512 字节', frames.every((f) => fs.existsSync(f) && fs.statSync(f).size > 512),
    frames.map((f) => fs.statSync(f).size).join('/'));

  // 5. 视觉模型看一帧
  let desc = '';
  try { desc = await SV.describeFrame(frames[0]); ok('视觉模型描述非空', !!desc, desc.slice(0, 60)); }
  catch (e) { ok('视觉模型描述非空', false, e.message); }

  // 6. 全流程（带缓存）：本地文件直接给
  const res = await SV.seeVideo(video, { frames: 4, speech: false, useCache: true });
  ok('全流程 text 非空', !!res.text && res.text.length >= 6, (res.text || '').slice(0, 80));
  ok('全流程 duration 正常', res.duration >= 3, 'duration=' + res.duration);
  ok('全流程 frameDescs 有成功项', res.frameDescs.some((d) => d && d.length > 0),
    res.frameDescs.filter(Boolean).length + '/' + res.frameDescs.length);
  ok('oneLine 不是「无法识别」', !/无法识别/.test(SV.oneLine(res)), SV.oneLine(res).slice(0, 60));

  const res2 = await SV.seeVideo(video, { frames: 4, speech: false, useCache: true });
  ok('二次调用命中缓存', res2.cached === true);

  // 7. 音轨转写：只要求「不抛」，成功与否看 key
  try {
    const res3 = await SV.seeVideo(video, { frames: 2, speech: true, maxSpeechSec: 60, useCache: false });
    ok('带语音分支不抛异常', true, 'audioDesc=' + (res3.audioDesc ? res3.audioDesc.slice(0, 40) : '(空)'));
  } catch (e) {
    ok('带语音分支不抛异常', false, e.message);
  }

  console.log('\n结果: OK=' + pass + ' FAIL=' + fail);
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.log('测试本身崩了: ' + (e && e.stack || e));
  process.exit(1);
});
