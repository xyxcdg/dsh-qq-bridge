# qq-bridge 内部能力插件（v2）

> 这不是 DSH 桌面端插件，不进入 profile；它是 `qq-bridge` 自己的**能力插件包**。
> 一个能力一个目录、一个入口、一份 `package.json`、一条自检；统一由 `manifest.json` 声明。

## 结构

```
plugins/
  manifest.json      # 唯一注册表：id / kind / module / package / description / requires
  runtime.cjs        # 内核：装载、依赖检查、故障隔离、health()、事件总线
  index.js           # 门面：map / get / list / manifest / health / on / off / emit
  selftest-all.cjs   # 一条命令全量自检
  <id>/
    index.js         # lib：导出模块；script：导出 { entry, run }
    package.json
    selftest.cjs
```

## 设计要点（为什么要重做）

旧版 `plugins/index.js` 是手写 `require` 表，且 `selftest-all.cjs` 又维护一份 LIB/SCRIPT 数组；新增或改名一个插件要改三处，且任何一个 `require` 抛错会让整个桥接起不来。v2 把职责拆开：

1. **声明**只放在 `manifest.json`：目录和清单不一致，自检直接红。
2. **装载**只在 `runtime.cjs`：单个插件坏掉只标 `ok:false` + `error`，`health()` 能看见，不拖垮其他能力。
3. **兼容**：`bridge.js` 仍可 `require('./plugins/speech')`；旧的 `map/get/list/manifest` 全部保留。
4. **可观测**：`require('./plugins').health()` 返回 `{ ok, total, loaded, failed, plugins, eventErrors }`。
5. **事件总线**：`on(event, fn)` 返回注销函数；`emit(event, payload)` 返回投递/失败计数；监听器抛错只记进 `eventErrors`，不影响其他监听器。
6. **依赖声明**：插件可写 `requires: ["mood","self"]`；清单校验时检查存在性/自依赖，运行时把依赖失败标为 `degraded`。

## 新增一个能力

1. 建 `plugins/<id>/index.js`（lib 导出对象/函数；独立入口导出 `{ entry, run }`，require 时不得有副作用）。
2. 在 `manifest.json` 的 `plugins` 增加一条。
3. 运行 `node plugins/selftest-all.cjs`，必须 `PASS`；再跑对应 `selftest.cjs`。

## 本次新增：expression（表达节制）

纯策略、无 IO，从 `bridge.js` 抽出：

- `isSeriousReply(text)`：长回答、多行、含数字/路径/链接/代码块 → 视为办事回答。
- `endStickerChance(base, text)`：办事回答只保留基础概率的 15%，其余照旧。
- `midStickerChance(chatStyle)`：兼容新键 `speech.extras.midStickerChance` 与旧键 `stickerMidChance`；缺失返回 0。
- `progressPolicy(chatStyle)`：返回 `{ enabled, delayMs, intervalMs, once:true }`；`bridge.js` 用它做「长任务超过 60 秒只说一次」。
- `STICKER_RECENCY_LIMIT = 20`：最近 20 张表情不重复。

## 自检命令

```
node plugins/expression/selftest.cjs
node plugins/selftest-all.cjs
```
