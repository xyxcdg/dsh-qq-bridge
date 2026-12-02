// test-see-video.cjs — 兼容旧入口，真正的回归在 test-video.cjs
//
// 【2026-10-31 重写】原来这一版用 './test-sample.mp4'（仓库里根本不存在）加两条假链接
// （v.douyin.com/iSxYzAaB / BV1xx411c7mD），判据只是「没抛异常」——
// 于是「文件不存在」「链接无效」全部被打印成 ❌ 之后继续往下走，
// 跑完看起来像做完了，实际一条真判据都没有。
//
// 真正的覆盖在 test-video.cjs：真 ffmpeg 造片 → 真探针 → 真抽帧断言（原实现永远取不到帧）
// → 真视觉模型描述 → 缓存命中 → 语音分支不抛。这里直接跑它，保持旧命令仍可用。
require('./test-video.cjs');
