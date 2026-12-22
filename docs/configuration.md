# 配置说明

把 `bridge.config.example.json` 复制成 `bridge.config.json`。带 `_note` 的键只是注释，删掉不影响运行。
配置文件路径可用环境变量 `QQ_BOT_CONFIG` 指定；改完必须重启桥接（只在启动时读一次）。

## 连接

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `onebotWs` | `ws://127.0.0.1:3001` | NapCat 的 OneBot WebSocket 地址 |
| `onebotToken` | 空 | 有就发 `Authorization: Bearer <token>` |

## 身份与准入

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `selfQQ` | 必填 | 机器人自己的号（用于丢弃自己发的消息、识别 @） |
| `masterQQ` | 必填 | 主人号；额度豁免、主动搭话对象、默认回复目标 |
| `triggerWord` | `喵喵` | 群里必须带；匹配语义是「出现即算」，不要求词边界（中文没有词边界） |
| `allowedPrivateUsers` | `[]` | 允许私聊的 QQ（空 = 不允许任何人） |
| `allowedGroups` | `[]` | 允许的群 |
| `masterOnlyCommands` | `true` | 只有 `masterQQ` 能下命令；其他人仅留档 |
| `openTriggerGroups` | `[]` | 向全体成员开放的群（仍需带触发词） |
| `privateRequireTrigger` | `true` | 私聊是否也必须带触发词 |
| `replyMode` | `channel` | `channel`=结果回发起渠道；`private`=一律私聊主人 |
| `groupAck` | 空 | 结果不回群时，在群里补的一句固定知会（不要放任务内容） |

## 会话

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `sessionLock.enabled` | `false` | 开启后永不自动新建会话 |
| `sessionLock.sessionId` | 空 | 默认渠道固定会话 |
| `sessionLock.pinned` | `{}` | 按渠道钉死，如 `{"group:100000001": "session-..."}` |
| `taskTimeoutMs` | `900000` | 单任务超时（毫秒） |
| `channelTokenBudget` | `{}` | 按渠道累计 token 上限，如 `{"group:100000001": 200000}` |
| `channelScopes` | `{}` | 按渠道注入任务边界（只对非主人生效） |
| `channelContext` | `{}` | 按渠道注入「本群职责」说明 |

## 人格与说话方式

| 键 | 说明 |
| --- | --- |
| `replyStyle.promptPrefix` | 风格要求，拼在提示词最前面。**只改语气，事实与数字必须原样** |
| `replyStyle.signature` | 尾注（可选） |
| `chatStyle.ackDelayMs` | 超过多久还没结果才说第一句（默认 9000ms） |
| `chatStyle.ackPhrases` / `progressPhrases` | 随机话术，支持 `{seconds}` 占位 |
| `chatStyle.progressDelayMs` / `progressIntervalMs` | 长任务进度提示：延迟多少毫秒后说、多久检查一次；`bridge.js` 现在**整条任务最多只说一次**（60 秒一次，不刷屏） |
| `chatStyle.bubbleSplit` | 拆条参数：`maxBubbles` / `maxBubbleChars` / `minTotalChars` / `gapMs` / `hardLimit` |
| `chatStyle.promptBlock` | 「像人一样说话」的硬规则（禁止机器话、别又拆又总结） |

## 表情 / 语音 / 主动搭话

| 键 | 说明 |
| --- | --- |
| `endSticker.dir` / `probability` | 表情池目录（相对路径按桥接目录解析）与发送概率；办事/长回答由 `plugins/expression` 自动降为 15% 概率，最近 20 张不重复 |
| `chatStyle.speech.extras.midStickerChance` | 分条中途插表情概率（兼容旧键 `chatStyle.stickerMidChance`）；办事回答不插 |
| `voice.enabled` / `engine` | `auto` = edge-tts 失败退 Windows SAPI |
| `voice.pythonExe` | 带 `edge-tts` 的解释器；留空走 PATH |
| `voice.privateOnly` | 只在私聊发语音 |
| `proactive.enabled` | 主动搭话总开关（默认 `false`，建议先观察再开） |
| `proactive.minSilenceMs` / `maxPerDay` / `quietHours` / `probability` | 门控参数；示例：安静 ≥2 小时、每天 ≤4 次、基础概率 0.55 |
| `proactive.minGapMs` / `reserveEvening` | 两次主动搭话之间至少隔多久（示例 2.5 小时）；18 点前最多用掉 `maxPerDay-1` 次，给晚上留一次 |
| `proactive.atmosphere.stopAfterIgnored` | 连续被无视几次当天收口（示例 2） |
| `proactive.growth.urgeFloor` / `urgeSpan` | 开口冲动换算概率的底与增益（示例 0.5 / 0.6） |

## 能力插件（v2）

`plugins/index.js` 由 `plugins/manifest.json` 声明全部内部能力插件，`plugins/runtime.cjs` 负责装载、依赖检查、故障隔离、健康报告 `health()` 与事件总线 `on/emit`。详见 `plugins/README.md`。

| 键 | 说明 |
| --- | --- |
| `plugins/expression` | 纯策略：`isSeriousReply`、`endStickerChance`、`midStickerChance`、`progressPolicy`、最近表情去重窗口 |
| `node plugins/selftest-all.cjs` | 一条命令校验目录==清单、32 个插件装载、script 入口、事件总线隔离 |

## DSH

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `dshBin` | 必填 | `.../@deepseek-ai/dsh/lib/bin.js` |
| `dshHome` | `$DSH_HOME` 或 `~/.dsh` | DSH 的 home |
| `dshCwd` | 启动目录 | 任务的默认工作目录 |
| `dshProfile` | `headless` | 用的 profile |
| `nodeExe` | 当前 node | 调 DSH 用的解释器 |
| `useJsonEvents` | `true` | 用 `--json` 事件流（token 统计、会话 id 绑定都依赖它） |

## 环境变量

| 变量 | 作用 |
| --- | --- |
| `QQ_BOT_CONFIG` | 配置文件路径 |
| `QQ_BOT_DSH_BIN` | 覆盖 `dshBin` |
| `QQ_BOT_NODE` | 覆盖 `nodeExe` |
| `QQ_BOT_CWD` | 覆盖 `dshCwd` |
| `QQ_BOT_PYTHON` | 覆盖语音用的 python |
| `QQ_BOT_STICKER_KEYWORDS` | 抓表情时的默认关键词（逗号分隔） |
| `DSH_PERMISSION_MODE` / `DSH_TOOLS_MODE` | 透传给 DSH（默认 `danger-full-access` / `ptc`） |
| `QQ_BOT_DSH_BIN` / `QQ_BOT_NODE` / `QQ_BOT_CWD` | 覆盖对应的路径配置 |
| `QQ_BOT_GSV_ROOT` | GPT-SoVITS 安装目录（留空=不用） |
| `QQ_BOT_FFMPEG` | ffmpeg 绝对路径（语音转码 / ASR） |
| `QQ_BOT_NAPCAT_LOG` | NapCat 控制台日志路径（面板展示用） |
| `QQ_BOT_NAPCAT_VBS` | NapCat 隐藏启动脚本（自愈脚本用） |
| `QQ_BOT_ROOT` | 自愈脚本的项目根（默认按脚本位置推断） |

## v1.1 新增

| 键 | 说明 |
| --- | --- |
| `triggerAliases` | 触发词别名（逗号分隔） |
| `privateTriggerForOthers` | 只对非主人生效的「私聊必须带触发词」 |
| `addressing.master/default/bySex` | 称呼三档；只在 `enabled` 且有 QQ 资料时生效 |
| `personaMood` | 心情引擎开关、静默时段、最多记几条「委屈」 |
| `self` | 自我状态（一般留空对象，运行时写入 `state.json`） |
| `groupChime` | 群聊搭话：`groups` 白名单、`chance`、`minGapMs`、`maxPerDay`、`quietHours`、`keywords`；可选 `fastChat`（`enabled`/`baseUrl`/`model`/`maxTokens`/`timeoutMs`）走直连网关快通道，失败回落 headless |
| `sessionRecycle.maxAgeHours / ageScope` | 按年龄换代；`ageScope=group` 时只对群生效 |
| `sessionRecycle.maxInputTokens` | 换代阈值：本轮上下文 `totalTokens` 峰值达到它即换代；默认 `1000000`（1M），面板 / MCP 可调范围 `10000-1000000` |
| `sessionRecycle.idleMinutes` | 空闲换代：距该渠道最后一条用户消息超过多少分钟就自动换代（每分钟巡检一次，任务进行中/排队中的渠道等本轮结束再换）；默认 `30`，填 `0` 关闭 |
| `preemptAfterMs / maxPreempt` | 插队阈值与连续插队预算：任务跑过 `preemptAfterMs` 才可被新消息打断；连续打断达到 `maxPreempt` 次后不再打断，直到有任务正常答完。被打断的任务会并入下一条同渠道同发送人的待答消息，一起回答一次（不再单独重跑） |
| `preemptCooldownMs` | 两次插队的最短间隔（毫秒），默认 `15000`；冷却期内新消息只排队、不打断当前任务。填 `0` 关闭冷却（仍受 `maxPreempt` 限制） |
| `maxMergedTaskChars / preemptMerge` | 合并后任务正文的长度上限（默认 `4000`，超长则退回队尾重跑）与开关（默认 `true`；填 `false` 退回旧的「被打断 → 排到队尾重跑」行为） |
| `turnRetryCount` | 模型传输失败时的静默重试次数 |
| `imageKeepDays` | 历史图片清理天数 |
