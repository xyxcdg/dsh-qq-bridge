// test-video-inbox.cjs — 验证「QQ 视频段 → 看懂 → 拼进正文」这条编排（不用真 QQ 消息）
//
// 用真实的测试视频 + 假的 callApi（模拟 NapCat 的 get_file），所以能覆盖：
//   1. video 段直接给本地 path          → ok，描述非空，文件落进 inbox/<日期>/
//   2. video 段只给缓存名 + get_file 解开 → ok（这是 NapCat 最常见的形态）
//   3. video 段什么都没有                → ok:false 且带人话原因（不抛）
//   4. video 段给了不存在的文件          → ok:false 且带人话原因（不抛）
//   5. 非视频消息                        → 返回空数组（不许误伤普通消息）
//   6. videoNoteOf 的两种分支文案        → 成功带时长/文件路径，失败写「没看清（原因）」

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const VI = require('./video-inbox.cjs');

const TMP = path.join(__dirname, 'tmp', 'see-video-test');
const INBOX = path.join(__dirname, 'tmp', 'video-inbox-test');
let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  [OK] ' + name + (extra ? ' — ' + extra : '')); }
  else { fail++; console.log('  [FAIL] ' + name + (extra ? ' — ' + extra : '')); }
}

(async () => {
  console.log('== video-inbox 编排回归 ==');
  fs.mkdirSync(TMP, { recursive: true });
  fs.mkdirSync(INBOX, { recursive: true });

  const video = path.join(TMP, 'sample.mp4');
  if (!fs.existsSync(video)) {
    const ff = 'C:\\Tools\\ffmpeg\\bin\\ffmpeg.exe';
    if (!fs.existsSync(ff)) { console.log('缺 ffmpeg，跳过'); process.exit(1); }
    spawnSync(ff, ['-v', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=25:duration=4',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-shortest', video], { timeout: 120000 });
  }
  ok('测试视频就位', fs.existsSync(video), video);

  const logs = [];
  const deps = {
    warn: (m) => logs.push('WARN ' + m),
    info: (m) => logs.push('INFO ' + m),
    inboxDir: INBOX,
    videoCfg: { frames: 3, speech: false },
    dshHome: 'C:\\Users\\33848\\.dsh',
  };

  // 1. 直接给本地 path
  const r1 = await VI.resolveVideos([{ type: 'video', data: { path: video } }], deps);
  ok('本地 path：返回 1 条', r1.length === 1);
  ok('本地 path：ok=true', r1[0] && r1[0].ok === true, r1[0] && r1[0].error);
  ok('本地 path：描述非空', !!(r1[0] && r1[0].describe && r1[0].describe.length > 6),
    r1[0] && String(r1[0].describe).slice(0, 60));
  ok('本地 path：文件已复制进 inbox', !!(r1[0] && r1[0].videoPath && r1[0].videoPath.startsWith(INBOX)),
    r1[0] && r1[0].videoPath);
  ok('本地 path：带时长', !!(r1[0] && r1[0].duration >= 3), r1[0] && ('duration=' + r1[0].duration));

  // 2. 只给缓存名，靠 get_file 解开
  const fakeApi = async (action, params) => {
    if (action === 'get_file' && params && params.file === 'NAP-CACHE-NAME.mp4') return { file: video };
    return null;
  };
  const r2 = await VI.resolveVideos([{ type: 'video', data: { file: 'NAP-CACHE-NAME.mp4' } }],
    Object.assign({}, deps, { callApi: fakeApi }));
  ok('get_file 解开缓存名：ok=true', r2[0] && r2[0].ok === true, r2[0] && r2[0].error);

  // 3. 什么源都没有
  const r3 = await VI.resolveVideos([{ type: 'video', data: {} }], deps);
  ok('无源：ok=false', r3[0] && r3[0].ok === false);
  ok('无源：原因是人话', !!(r3[0] && /文件地址/.test(r3[0].error || '')), r3[0] && r3[0].error);

  // 4. 文件不存在
  const r4 = await VI.resolveVideos([{ type: 'video', data: { path: path.join(TMP, 'nope-12345.mp4') } }], deps);
  ok('坏文件：ok=false 且不抛', r4[0] && r4[0].ok === false);
  ok('坏文件：原因非空', !!(r4[0] && r4[0].error), r4[0] && String(r4[0].error).slice(0, 60));

  // 5. 非视频消息
  const r5 = await VI.resolveVideos([
    { type: 'text', data: { text: '你好' } },
    { type: 'image', data: { file: 'a.jpg' } },
  ], deps);
  ok('非视频消息：返回空数组', Array.isArray(r5) && r5.length === 0);

  // 6. videoNoteOf 文案
  const noteOk = VI.videoNoteOf([{ ok: true, describe: '「一只猫在键盘上走」', videoPath: 'C:\\x\\a.mp4', duration: 7, hasAudio: true }]);
  ok('note 成功分支含时长与声音', /7 秒/.test(noteOk) && /有声音/.test(noteOk), noteOk.replace(/\n/g, ' ⏎ '));
  ok('note 成功分支含文件路径', /\[视频文件\]/.test(noteOk));
  const noteBad = VI.videoNoteOf([{ ok: false, error: '下载失败 HTTP 403' }]);
  ok('note 失败分支写「没看清」+原因', /没看清/.test(noteBad) && /403/.test(noteBad), noteBad);
  ok('note 空输入返回空串', VI.videoNoteOf([]) === '');

  console.log('\n结果: OK=' + pass + ' FAIL=' + fail);
  if (logs.length) console.log('（模块日志 ' + logs.length + ' 条，样例：' + logs[0].slice(0, 80) + '）');
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.log('测试本身崩了: ' + (e && e.stack || e));
  process.exit(1);
});
