# Changelog

## 2.1.1

**面板 v6：每日自省上屏（看今日总结 / 改开关、时间点、模型 / 手动自省一次）。**

- **控制台（@local/qqbot-panel 宿主半 + 客户端半，仓库 `panel-data.mjs` 同步）**：
  - 「她自己」页签新增「每日自省（自己决定要不要动）」卡片：开关、调度（每天 `runAtHour` 点后 / 每 N 小时）、模型、今天是否已总结、最近一次总结、今天的总结、最近每日总结、最近动手、社区货架与已装社区插件、日志里的「每日自省」行；底部按钮「现在就自省一次」。
  - 配置页「能力开关」加「每日自省」，另加「每日自省时间点」（-1=按间隔，0–23=每天那个整点后补跑）与「每日自省模型」（空=沿用 `groupChime.fastChat`）——写 `config.act.enabled/runAtHour/fastChat.model`，写前备份，改完重启桥接生效。
  - 状态版本 `version: 6`（旧宿主半没重启时前端按 v5 兜底显示 `—`，不报错）；`verify-data` 78 项、`verify-route` 23 项、`verify-client` 七页签渲染全过。
- **`bridge.js`**：面板信号 `.act-now`（`memory/.act-now`，消费一次即失效）→ 调 v2 内核能力 `act.once`，`bridge.log` 记「手动自省：<总结> → <动作>/不动作」。
- 宿主半（`index.js` / `lib/data.js`）不热加载：改完需重启 DSH 桌面端才换版；客户端半 `client.js` 刷新即换版。
- 回滚：还原 `bridge.js`、`panel-data.mjs` 到 2.1.0，插件还原 `.bak-act-*` 备份并重启 DSH。

## 2.1.0

**插件自进化：每日自省行动器（LLM 决定、系统执行）。**

- **新增 `core/act.cjs`（`createLlmActor`）**：每天一次（`runAtHour` 定点补跑或 `intervalMs`，`maxPerDay:1`、`minGapMs:12h` 兜底）调一次模型——先把「今天的总结」写进 `state.act.summaries`（留 30 条，含 `lastSummaryDay`，桥接晚启动当天补跑不重复调模型），再由模型自行决定要不要为明天做**一件**具体的事；**不循环、不编排**，`action:null` 就是不动。模型只输出一行 JSON（`summary/action/reason/params`）。
- **动作表（均带写保护门 `requireFile`/`requireDir`）**：`fetch_stickers`（`stickers-fetch.cjs` 新导出 `fetchImages({keywords,limit,outDir})`，只下到 `stickers/_incoming/llm-<ts>`，**不自动入发送池**——沿用 2026-10-17 规矩）、`apply_quirk` / `drop_quirk`（写 `state.growth.quirks`，`n:3` 即生效）、`install_plugin`（本地 `community-shelf/` 或 `act.remoteBase` 远端货架 → `community-plugins/`，下次重启装载）、`uninstall_plugin`（移回货架）。`skipped` 取值：`disabled / no-decider / decide-error / no-action / quiet-hours / cooldown / daily-cap / not-permitted / unknown-action`。
- **社区货架 `community-shelf/`**：不进自动装载；放示例 `clock.cjs`、`act-journal.cjs`（监听 `act` 事件记心事）与 README。
- **内核接线**：`core/kernel.cjs` 装配 `act`，注册能力 `act.once` / `act.status`，`health()` 增加 `act`，`boot()` 仅在 `act.enabled===true` 时排程；`bridge.js` v2 引导块传入 `CFG.act` 与 `plugins.community`，并注入 `execFast`（走 `groupChime.fastChat` 网关，`fastchat.cjs`；`act.fastChat` 可单独覆盖 `baseUrl/model/maxTokens/timeoutMs`）供 act/think 的模型调用。
- **修复 `core/think.cjs` 静默时段语义反转**：原 `!inHourWindow(hour, 23, 8)` 在 8–23 点跳过、23–8 点反而运行；新增 `util.inQuiet(hour, quiet)`（`from===to`=无静默时段），think 与 act 统一使用。
- **测试**：新增 `test-v2-act.cjs`（26 项：闸门/每日一次/静默/不动作/写保护/口癖/装-卸插件/远端货架/定点补跑）；`test-v2-kernel.cjs` 加 act 能力装配断言（27 项）；`npm test` / `npm run test:v2` 纳入。
- **配置**：`bridge.config.example.json` 新增 `act` 段（默认 `enabled:false`，含 `_act_note`）。
- 回滚：`package.json` 还原 2.0.0、`bridge.js` 还原 v2 引导块、删 `core/act.cjs`、`community-shelf/`、`test-v2-act.cjs`；live 上把 `act.enabled` 改 `false` 重启即停。

## 2.0.0

**架构重构：内核化 + 声明式能力包 + 社区插件桥 + 主动思考引擎。**
传输/执行链路（OneBot 连接、串行队列、DSH headless 执行、会话换代、语音/图/视频）保持不变——那是经过线上验证的部分；被重写的是**上层架构**。

- **新内核 `core/`**：`config`(隐含) / `log` / `store`(原子写+坏 JSON 备份) / `bus`(错误隔离+通配) / `scheduler`(命名定时器,unload 安全) / `capabilities`(命名能力注册表,拒绝静默覆盖) / `plugin-host`(schema3) / `community`(社区插件桥) / `think`(主动思考引擎) / `kernel`(装配)。
- **插件系统重设计（schema 3）**：插件从「一个模块=一堆函数」升级为有生命周期的包——`setup(ctx)` 可返回能力映射自动注册，支持 `tick/dispose`；引入**能力注册表**（`cap.call('speech.bubbles')`）与**钩子**（`runHooks`）。单个插件失败只标 failed，不影响其它插件与主链路。
- **新能力包 `packs/`**：`mind`（心情/关系/身体/成长/内在 → 提示词块、`mind.ponder` 思考材料、`mind.noteThought` 念头落账）、`speech`（拆条/节奏/AI 味门，暴露 `speech.*`）、`exec`（`exec.describe`/`exec.run`，把 DSH 工作能力与快通道统一出入口）。
- **社区插件桥 `community-plugins/`**：支持 4 种契约（register / setup / apply(cordis 外观) / 函数导出），提供 cordis 子集 ctx（logger/on/emit/setInterval/get/service/inject）。第三方插件可调 `exec.run('dsh', …)` 派完整 agent 任务、`mind.noteThought` 塞念头、`send.message` 发消息。附 `hello`（原生契约）与 `heartbeat`（apply 契约）两个示例 + README。
- **主动思考引擎 `core/think.cjs`（老爹本轮的核心诉求）**：周期性（默认每 20 分钟评估）按自身状态（心事/关系/目标/钟点/被无视）攒「此刻想说什么」，可选用模型把念头说成人话，落进 `state.self.thoughts`，从而真的影响**主动搭话**与**回复里的「心事」**。所有机械闸门（冷却/每日上限/静默时段/概率）在内核，模型只负责「说什么」，避免半夜发癫。默认 `useModel:false`（规则版，零额外模型开销），可在 `bridge.config.json` 的 `think` 段开启。
- **bridge.js 降级为传输/执行适配层**：把 `state / sendMessage / execDsh` 注册成内核能力；内核启动失败只记日志、绝不阻断 v1 主链路。
- **测试**：新增 `test-v2-kernel.cjs`（26 项：util/store/bus/scheduler/cap/plugin-host/community/think/kernel 装配）与 `test-v2-think.cjs`（10 项：闸门/模型/回落/去重），并入 `npm test`；`npm run v2:selftest` 独立验证内核。
- **配置**：`bridge.config.example.json` 新增 `think` 与 `plugins` 段说明。
- 回滚：把 `package.json` 还原 1.4.2、`bridge.js` 去掉文件末尾 v2 引导块、删除 `core/ packs/ community-plugins/ v2/` 与两个 v2 测试即可回到 1.4.2 行为。

## 1.4.2

- **群搭话快通道**：群聊搭话不再每次启动 headless DSH 进程，改由 `fastchat.cjs` 直连 OpenAI 兼容网关（`groupChime.fastChat`，同 `group/group` 模型）；实测同一问句 headless 耗时 23~102 秒、直连约 6~8 秒。配置 `fastChat.enabled=false` 即回退原链路。
- 快通道失败/超时/空响应自动回落原 `runOnce`，不静默丢话；新增 `test-fastchat.cjs` 6 项测试并纳入 `npm test`。

## 1.4.1

- **人格清理**：`persona.md` 删除两处旧食物设定——饥饿时不再先想起它，只保留「会忍不住问『{ADDR}吃了吗』」；「小执念」列表移除该项，其余（被叫闺女、讨厌被叫胖、讨厌早起、喜欢尾巴被夸）不变。live 的 `memory-brief.md` 与 `state.json` 中的残留同步清理，人格卡、记忆摘要和「上次回复」都不再注入该食物。
- 测试：插件清单自检 38 项仍全绿。

## 1.4.0

插件内核 v2 + 人格表达调优：把 QQ 端的「语气、表情、主动、思考」从零散参数收成可自检的能力插件。

- **插件重设计**：新增 `plugins/manifest.json`（唯一注册表，32 个能力插件）与 `plugins/runtime.cjs`（装载/依赖校验/故障隔离/`health()`/事件总线 `on/off/emit`）；`plugins/index.js` 改为清单驱动并兼容旧 `map/get/list/manifest`；`plugins/selftest-all.cjs` 改为清单驱动（38 项检查）。
- **新增 `plugins/expression`**：纯策略包——办事长回答自动降表情概率到 15%、分条中途表情兼容新旧配置键、最近 20 张不重复、长任务进度提示一次性（60 秒只说一次，不再每 90 秒刷）。`bridge.js` 通过插件内核取用。
- **语气**：`replyStyle.promptPrefix` 去重缩短（213 字）；口癖只注入最多 2 条并排除 `唔/欸/呜` 等填充词；删掉被反复注入的旧伤原话，改成「说话前先确认清楚」；小怨气每次最多 1 条且不鼓励翻旧账；state 清掉 17 条旧怨气。
- **主动搭话**：每天 6→4 次、两次主动至少隔 2.5 小时、18 点前最多用 3 次（给晚上留一次）、连续被无视 2 次收口、基础概率 0.55；主动思考不再吐 QQ/群号（改「那个群」「一个老朋友」），在场动作去掉「在等你说话但装作没在等」。
- **配置示例修复**：`allowedPrivateUsers`/`allowedGroups`/`openTriggerGroups` 改为字符串数组（桥接按字符串比较，示例用数字会让新用户直接忽略消息）；同步新默认值、新话术。
- **测试**：新增 `test-proactive-tune.cjs`（7 项）、`plugins/expression/selftest.cjs`；更新 `test-grow.cjs`、`test-self.cjs`、`test-humanize.cjs`、`test-sandbox-deps.cjs`；`npm test` 全绿。
- 同步 live 历史差异：`file-inbox.cjs`、`inner-life.cjs`、`mcp-qqbot.cjs`、`panel-*`、`voice/*`、`dept-watch/*` 等。
- 回滚：还原 `bridge.js`、`proactive.cjs`、`grow.cjs`、`self.cjs`、`mood.cjs`、`aliveness.cjs`、`plugins/` 与 `bridge.config.example.json` 到 1.3.4。

## 1.3.4

修 QQ 端「越催越慢、同一句答两遍」：插队不再把被打断的任务排回队尾单独重跑。

- `bridge.js`：被打断的任务改为并入下一条同渠道、同发送人的待答消息，一起回答一次；被并入的原调用以 `SKIP` 哨兵安静收尾（不重复发消息、及时清掉等待/进度计时器）。找不到可并入的消息（队列空 / 不同人 / 不同渠道 / 超长）才退回旧的队尾重跑。
- `bridge.js`：新增 `preemptCooldownMs`（默认 `15000` ms，两次插队的最短间隔）；`maxPreempt`（默认 `2`）改为「连续插队预算」，有任务正常答完即清零；队列中已有同人同渠道的完全相同待答消息时跳过重复入队；普通问答收到 `SKIP` 不再把 "SKIP" 当正文发给用户。
- 新增可调项 `maxMergedTaskChars`（默认 `4000`）与 `preemptMerge`（默认 `true`，填 `false` 可退回旧的「重跑」行为）；`bridge.config.example.json` / `docs/configuration.md` 同步说明。
- 新增 `test-preempt-budget.cjs`，更新 `test-preempt.cjs` 与 `fixtures/stub-dsh-preempt.cjs`：覆盖合并回答、不再重复回答、冷却期、预算上限、重复入队（7/7 + 5/5 通过），并接入 `npm test`。
- 回滚：还原 `bridge.js`、`bridge.config.example.json`、`docs/configuration.md`、`package.json`、`package-lock.json`、`CHANGELOG.md`、`test-preempt.cjs`、`fixtures/stub-dsh-preempt.cjs` 到 1.3.3，删除 `test-preempt-budget.cjs`。

## 1.3.3

新增空闲换代：用户半小时没发消息，自动换一条新会话。

- `bridge.js`：新增 `sessionRecycle.idleMinutes`（默认 `30`，`0` 关闭）。以 `state.lastUserAt[渠道]`（该渠道最后一条用户消息的时间）为准，每分钟巡检一次；超过阈值且该渠道没有正在跑/排队的任务时，解绑并走原有换代流程（旧会话进回收区，纪要照常后台做），只记日志不主动发 QQ 消息。另在收到新消息时做一次「开口前」兜底：距上次用户消息已超阈值则先换代再执行本条。
- `bridge.config.example.json` / `docs/configuration.md`：补 `idleMinutes` 示例与说明。
- 回滚：还原 `bridge.js`、`bridge.config.example.json`、`docs/configuration.md`、`CHANGELOG.md`、`package.json` 到 1.3.2。

## 1.3.2

会话换代阈值默认提到 1M tokens，并放开面板 / MCP 的保存上限。

- `bridge.config.example.json` / `bridge.js`：`sessionRecycle.maxInputTokens` 示例值与代码兜底默认值 250000 → 1000000（1M）。
- `panel-data.mjs` / `mcp-qqbot.cjs`：读取兜底默认值同步为 1000000；保存上限 900000 → 1000000（下限仍 10000）。
- `docs/configuration.md`：补 `sessionRecycle.maxInputTokens` 说明。
- 回滚：把上述文件还原到 1.3.1。

## 1.3.1

修身体七维：饿重新跟真实额度走、冷热重新跟真实天气走（之前一直走的是时间/季节推断）。

- `bridge.js`：`bodyCtx()` 现在同步读 `memory/weather.json`（`weather.cjs`）与 `quota.snapshot(state)`（`quota.cjs`），把 `weather` / `quota` 喂给 `body.cjs`；缓存过期或缺失时后台补拉（不阻塞回复）；读不到时照旧不传，`body.cjs` 会如实标「推断」。两处 `INNER.tick()` 调用带上当轮真实读数；启动取完 senses 立刻 `tickBody()` 并落盘。
- `inner-life.cjs`：`tick(st, now, ext)` 支持外部读数透传——之前每 20 分钟的内在时钟用空 ctx 重算，会把真实天气/额度冲回推断；不传 `ext` 时行为不变。
- `quota.cjs`：`fullness()` 先判 `models == null`（原来 `Number(null) === 0` 会被当成 0 条通道 → 假饿 100），没有模型读数时回落到 token 兜底。
- 新增 `test-body-wiring.cjs`（离线回归）并接入 `npm test`；`test-body.cjs` / `test-body-signals.cjs` / `test-inner-life.cjs` 全过。
- 回滚：还原 `bridge.js`、`inner-life.cjs`、`quota.cjs` 到 1.3.0，删除 `test-body-wiring.cjs`。

## 1.3.0

大肥鱼控制台改版（独立浏览器面板与 DSH 插件对齐）。

- `panel.html`：换成与 DSH 插件同款的设计——跟随系统浅色/深色主题，标题旁状态胶囊按真实探测显示，七个页签（总览 / 对话 / 状态与关系 / 她自己 / 记忆 / 日志 / 实时流），配置分区（基础 / 会话换代 / 能力开关 / 说话方式 / 节奏与参数），动作回显真实 `ok` 失败，日志清理 ANSI 控制码。
- 新增 `panel-data.mjs`：从 DSH 面板插件共用的数据层（探针、读文件、绝不编造状态），路径改为可移植（优先 `QQ_BRIDGE_DIR`，其次脚本所在目录），不再写死用户名。
- `panel-server.cjs`：改为调用 `panel-data.mjs` 的 `buildStatus/readConfigView/saveConfigView/runAction`，`/api/config` 返回 `{ok:true, config:{...}}`，新增 `search-now` 等动作。
- 回滚：还原 `panel.html`、`panel-server.cjs` 到 1.2.2 版本，删除 `panel-data.mjs`。

## 1.2.2

修「回复好慢」：闲聊不再被当成任务跑工具链。

- `bridge.js` 在任务正文前新增「先分诊再动手」指令：纯闲聊 / 情绪 / 寒暄 / 简单问答直接用她自己的话回，不调用任何工具、不读写文件与记忆；只有明确要办事才动手；分不清按闲聊走
- 效果：普通闲聊从多步工具链（单轮 26~97 万 tokens / 77~387 秒）压回 1 步基线（约 7.5 万 tokens / 13~20 秒），单轮不再冲过会话换代阈值，顺带缓解「每轮换代、记不住上一句」
- 回滚：删除该 `dispatch` 块即可恢复原行为

## 1.2.1

说话链路可一键关掉「拟人停顿」（示例默认关闭）。

- `speech.rhythm.enabled=false` + `speech.format.gapMs=0` 即彻底去掉两处故意的人工等待（开口前的「先想一下」停顿 + 每条之间的间隔），其余人味设置（拆条排版、AI 味门、表情）不受影响
- `bridge.config.example.json` 示例默认改为 `gapMs: 0` 并在 `chatStyle` 补 `rhythm.enabled: false`，从示例起步的人拿到就是无拟人停顿
- 回滚：`rhythm.enabled=true` + `format.gapMs=650`（旧行为固定 650ms）

## 1.2.0

能力插件化 + 能力之间联动，消除「人机感」。

- 全部能力收进 `plugins/`：每个能力是一个内部插件包（`index.js` 薄门面转出原实现 + 自带 README/测试），`bridge.js` 只依赖薄门面，能力可独立启停
- 三层联动（`plugins/speech/persona.js`）：亲近度 + 6 维关系合成统一的 `bond`，同一份 bond 同时驱动「说话语气 / 自我状态 / 关系称谓」，距离分档统一为 82/58/26（很亲近 / 亲近但有保留 / 半熟 / 还生分），不再出现「语气说半熟、称谓说亲近」的割裂
- 新增能力模块：`aliveness`（在场感）、`atmosphere`（看氛围）、`body`（身体读数）、`grouphist`（群历史逐字读取）、`conv-summary`（换代保留近 30 分钟记忆）、`inner-life` / `diary` / `grow` / `freedom` / `relation` / `rhythm` / `quota` / `memorybrief` / `smallmodel` / `browse` / `see-video` / `video-inbox` / `weather` / `localchat`
- 会话换代改为「只摘要最近 30 分钟」→ 存纪要 → 清空旧目录，新会话按纪要续接，避免换代后记忆清零、越来越像 AI
- 新增 20+ 回归测试（persona / relation / body / aliveness / atmosphere / diary / grow / inner-life / localchat / see-video / video-inbox / conv-summary 等）
- 卫生：仓库内所有真实 QQ 号 / 群号 / 手机号 / 令牌替换为占位，脚本内绝对路径改为 `$PSScriptRoot` / `$env:USERPROFILE` / 基于 `__file__` 派生，换机可用

## 1.1.0

把线上跑了三周的那一版整理开源。

- 自我状态（`self.cjs`）：第几天、回过几次话、对每个渠道的亲近度与印象、未了心事、被纠正过的习惯、疲惫值；全部落盘跨重启，越界只改语气
- 心情引擎（`mood.cjs`）：被夸/被凶/被哄/被调戏/被使唤 → 心情与强度，3 小时衰减、深夜叠「困」
- 五官（`senses.cjs`）：本地视觉模型看屏幕（缩图后只回一句描述）、身体读数缓存注入；拿不到就不注入
- 语音：edge-tts → ChatTTS → GPT-SoVITS → SAPI 的降级链，可转 amr/silk；语音转文字（百炼 ASR）
- 称呼三档（`addressing`）：主人 / 哥哥姐姐 / 同学，按 QQ 资料性别解析并缓存
- 插队（`preemptAfterMs`）：新消息先答，慢任务回队尾重跑
- 会话换代：按 `totalTokens` 或会话年龄解绑重建（`sessionRecycle`）
- 群聊搭话（`groupChime`）、按渠道任务边界与 token 限额
- 本地控制台（`panel-server.cjs`）、MCP server（`mcp-qqbot.cjs`）、账号自愈（`qq-selfheal.ps1` + `qq-probe.cjs`）
- 11 个回归测试，含真起假 OneBot/假 DSH 断言「真正发出去的提示词」
- 所有路径/凭据改为配置或环境变量；仓库不含任何真实 QQ 号、群号、会话与素材

## 1.0.0

首个开源版本。

- OneBot v11 接入（NapCat），单实例锁 + 心跳 + 断线快速重连
- 渠道级会话隔离；会话消失时报错而不是静默换新
- 触发词（出现即算）、@ 机器人、私聊可选免触发
- 主人专用命令 + 开放群白名单 + 消息去重
- 回复排版：短答一句、长答拆条、名单/表格不拆（`humanize.cjs`）
- 延迟开口与进度播报；失败兜底只说人话
- 表情包（按概率、避开最近 12 张）与语音（edge-tts → SAPI）
- 主动搭话门（安静时长/每日上限/静默时段/忙碌/掷骰，`proactive.cjs`）
- 活动群全量留档（JSONL，只追加）
- 按渠道 token 限额与任务边界（`channelScopes` / `channelContext`）
- Windows 计划任务安装/卸载 + 看门狗脚本
- 四个回归测试（`npm test`）
