# v2 架构（v2.0 → v2.1）

> 传输/执行链路沿用线上验证过的实现（OneBot、串行队列、DSH headless、会话换代、语音/图/视频）。
> 被重写的是**上层架构**：内核化 + 声明式能力包 + 社区插件桥 + 主动思考引擎。

## 1. 为什么要这么改

v1 的问题是「一个 196KB 的 bridge.js 把准入/队列/会话/发送/人格/心情/语音/… 全揉在一起，
插件只是一张手写 require 表」。想加一个能力要动主文件；想接第三方插件无接口；想让它「自己会想」只能靠模板拼念头。
v2 把**能力**抽成可注册、可调用、可替换的命名能力，把**插件**升级为有生命周期的声明式包，
并引入一个独立的**主动思考引擎**，让「活着」这件事从模板升级为「有材料 → 该不该想 → 用什么口气想」。

## 2. 分层

```
bridge.js（传输+执行适配层，保留 v1 已验证实现）
   │  app = { getState, saveState, sendMessage, execDsh }
   ▼
core/kernel（内核装配）
   ├── core/log        结构化日志 + 环形缓冲
   ├── core/store      原子状态存储（temp+rename，坏 JSON 备份回落）
   ├── core/bus        事件总线（错误隔离、通配）
   ├── core/scheduler  命名定时器（生命周期、unref）
   ├── core/capabilities 命名能力注册表（拒绝静默覆盖）
   ├── core/plugin-host  schema3 插件主机（setup/tick/dispose、钩子）
   ├── core/community    社区插件桥（4 种契约 + cordis 子集 ctx）
   ├── core/think        主动思考引擎（闸门在内核，模型只说内容）
   ├── core/act          每日自省行动器（每天一次：总结今天的自己 + 自行决定做不做事）
        │
        ├── packs/          内置能力包：mind / speech / exec
        ├── community-plugins/  第三方插件示例：hello / heartbeat
        └── community-shelf/    社区插件货架（模型可决定装/卸，不进自动装载）
```

## 3. 能力（capabilities）是 v2 的「函数总线」

插件不互相 require，而是把函数注册成 `命名.能力`，其它方 `cap.call(name, ...args)`：

| 能力 | 来自 | 作用 |
| --- | --- | --- |
| `exec.dsh` | bridge 注入 | DSH headless（完整工具链，干重活）——工作能力本体 |
| `exec.fast` | bridge 注入（可选） | 网关快通道（低延迟闲聊） |
| `send.message` | bridge 注入 | 往某渠道发一条消息 |
| `mind.ponder` | packs/mind | 给思考引擎的「此刻材料」（心事/关系/目标/钟点） |
| `mind.noteThought` | packs/mind | 把一句自己想到的念头落进心事 |
| `mind.promptBlocks` | packs/mind | 心情/关系/身体/成长/内在的提示词块 |
| `speech.bubbles` / `speech.gate` / `speech.planBubbles` | packs/speech | 拆条 / AI 味门 / 排版 |
| `exec.describe` / `exec.run` | packs/exec | 报名可用执行器 / 统一派任务 |
| `think.once` / `think.status` | core/kernel | 立刻想一次 / 思考状态 |
| `act.once` / `act.status` | core/kernel | 立刻跑一次每日自省 / 自省状态 |

纪律：**重复注册直接报错**（防止「改了实现没生效」的静默覆盖）；缺能力调用抛清晰错误（调用方据此降级）。

## 4. 插件包契约（schema 3）

`packs/manifest.json` 是唯一真源：

```json
{ "schema": 3, "plugins": [ { "id": "mind", "kind": "mind", "entry": "mind/index.cjs", "requires": [] } ] }
```

每个 `entry` 模块导出：

```js
module.exports = {
  id: 'mind',
  setup(ctx) {
    // ctx: { id, config, log, bus, scheduler, state, app, cap, hook, use, fire }
    return { capabilities: { ponder, noteThought } }; // 自动注册为 mind.ponder / mind.noteThought
  },
  tick(ctx) {},      // 可选：被内核每 tickMs 调用
  dispose(ctx) {},   // 可选：停止时清理
};
```

`setup` 抛错 → 只把该插件标 failed（health 可见），不影响其它插件与主链路。

## 5. 社区插件契约

见 [community-plugins/README.md](../community-plugins/README.md)。支持 `register / setup / apply(cordis 外观) / 函数导出`，
ctx 提供 `logger/on/off/emit/setInterval/setTimeout/get/service/inject/cap/hasCap/registerCap/state/fire/send`。
`apply` 契约只给 cordis 子集，真依赖 DSH 全宿主 API 的插件会在 setup 抛错 → 如实标 failed，不假装成功。

## 6. 主动思考引擎（think）

```
loop(每 intervalMs 评估)
  → 闸门：enabled? 静默时段? 冷却 minGapMs? 每日上限 maxPerDay?  → 不合格就跳过
  → material = mind.ponder(state)  （心事/关系/目标/钟点/被无视）
  → impulse = 估一个「现在有多想说」；低于阈值就跳过
  → 说什么：useModel ? 模型(exec.fast/thinkGen) : 规则模板
  → sanitize + 去重（不重复未说出口的同句）
  → pushThought → state.self.thoughts（src=think, spoken=false）
  → emit 'think'
```

落进 `state.self.thoughts` 后：`SELF.selfBlock` 会把它渲染进回复提示词的「心事」；
主动搭话的 `urge` 也会把「有未说出口的心事」计入。于是「想」真的会影响「说」。
机械闸门全在内核，模型只负责「怎么说」，从结构上避免半夜发癫 / 刷屏。

## 7. 失败姿态

| 场景 | 行为 |
| --- | --- |
| 单个 pack setup 抛错 | 只标 failed，health 可见，其它 pack + 主链路照常 |
| 社区插件 setup 抛错 | 标 failed + reason，不假装加载 |
| 某个能力不存在 | `cap.call` 抛清晰错误，调用方降级，绝不返回 undefined 静默继续 |
| 内核启动整体异常 | 只记日志，绝不阻断 v1 主链路（bridge 里 try/catch 包住） |
| store 读到坏 JSON | 先备份 `.bak-corrupt-*`，再回落默认，绝不把坏数据当正常数据 |

## 8. 每日自省行动器（act，v2.1）

老爹 2026-12-25 的要求：插件本身要有 **LLM 模型驱动**，能对插件自身做更改（找表情包、改口癖、从社区货架装插件）；
**每天一次，相当于总结今天的自己**；**不要循环，要模型自己决定**，觉得不该动也可以不动。

```
loop(每天一次：runAtHour 定点补跑 / intervalMs)
  → 闸门：enabled? 静默时段 quietHours? 冷却 minGapMs? 每日上限 maxPerDay?  → 不合格跳过（但总结照写）
  → 一次模型调用（exec.fast / app.actDecide）：给今天的材料
      （口癖/心事/目标/心情/疲劳/关系/最近说过的话/表情池/货架与已装插件/动手历史）
  → 模型只回一行 JSON：{ summary, action, reason, params }
  → 先落账「今天的总结」→ state.act.summaries（留 30 条，含 lastSummaryDay）
  → action=null 就真的不动作（skipped: no-action）
  → action 命中动作表且过写保护门（requireFile / requireDir）才执行
  → 动作记录进 state.act.history，计数 dayKey/count/lastActAt；emit 'act'
```

动作表（最多一个，不循环、不编排）：

| 动作 | 作用 | 写保护门 |
| --- | --- | --- |
| `fetch_stickers` | 调 `stickers-fetch.cjs` 的 `fetchImages` 下载到 `stickers/_incoming/llm-<ts>` | 需文件 `stickersFetch`、目录 `stickersIncoming` |
| `apply_quirk` / `drop_quirk` | 改 `state.growth.quirks`（写入 `n:3` 即生效） | 需文件 `growPlugin` |
| `install_plugin` | 从 `community-shelf/<id>.cjs`（或 `act.remoteBase` 远端货架）复制到 `community-plugins/` | 需目录 `communityShelf` / `communityPlugins` |
| `uninstall_plugin` | 从 `community-plugins/` 移回货架 | 同上 |

边界：表情包只下到候选区，**不自动入发送池**（2026-10-17 规矩：池子里只放正经图，要老爹过目）；
装/卸插件只改文件，**下次重启桥接后才装载**；`skipped` 取值
`disabled / no-decider / decide-error / no-action / quiet-hours / cooldown / daily-cap / not-permitted / unknown-action`。
默认 `enabled:false`（会改口癖、会联网、会装插件，先小窗看日志）。

> 顺带修正：`core/think.cjs` 的静默时段判断此前写成 `!inHourWindow(hour, 23, 8)`，语义反了
> （8–23 点跳过、23–8 点反而运行；live 日志 02:27「主动想了想」即因此）。v2.1 新增 `util.inQuiet(hour, quiet)`
> （`from===to` 表示没有静默时段），think 与 act 统一用它。

## 9. 自检与回滚

- 离线自检：`npm run test:v2`（kernel 27 项 + think 10 项 + act 26 项）；独立内核：`npm run v2:selftest`。
- 全量：`npm test`（含 v1 原有测试）。
- 回滚到 2.0.0：`package.json` 还原 2.0.0、`bridge.js` 还原 v2 引导块（去掉 actCfg/execFast）、删 `core/act.cjs`、`community-shelf/`、`test-v2-act.cjs`。
- 回滚到 1.4.2：`package.json` 还原、删 bridge.js 末尾 v2 引导块、删 `core/ packs/ community-plugins/ community-shelf/ v2/ test-v2-*`。
