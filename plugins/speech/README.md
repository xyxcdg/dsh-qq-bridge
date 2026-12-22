# dafeiyu-speech · 大肥鱼人格与说话插件

> 一个目录、一个入口、一段配置、一条命令自检。
> **「她是谁」和「她怎么说」现在是同一个包** —— 人格卡、心情、自我、关系、身体、口癖、身份块、在场、排版、节奏、AI 味门，全在这里。

## 它管什么

**上半：她是谁（人格注入）**

| 环节 | 方法 | 内容 |
|---|---|---|
| ⑧ 人格注入 | `promptCard(ctx)` | 一次拼出整块提示词：`persona.md` 人格卡 + 语气硬约束 + 上次回复 + 心情 + 自我 + 关系七维 + 身体七维 + 口癖 + 身份块 + 在场 + 渠道隔离，最后统一 `{ADDR}` 替换 |
| — | `persona(file)` | 单读人格卡（带 mtime 缓存，改 mdl 不用重启就能下一轮生效） |

**下半：她怎么说（说话链路）**

| 环节 | 方法 | 底层实现（没换，老代码照旧） |
|---|---|---|
| ① 开口节奏 | `opening(text)` | `../../rhythm.cjs` |
| ② 拆成几条 | `bubbles(answer)` | `../../humanize.cjs`（名单/表格永不拆） |
| ③ 条间节奏 | `gap(prev)` | `../../rhythm.cjs` |
| ④ AI 味门 | `gate(text)` / `aiSmell(text)` / `restyleHint(text)` | `../../aliveness.cjs`（含数据回复绝不重写） |
| ⑤ 身份块 | `identityBlock()` | `../../aliveness.cjs` |
| ⑥ 在场感 | `presenceLine()` / `tickPresence()` | `../../aliveness.cjs` |
| ⑦ 附加物 | `extras()` | 配置（表情/语音概率） |

**纪律：这里只做装配，不重写算法。** 底层模块各有单测、在线上跑了几个月，换门面不换实现，风险最小。
真正算数的状态机（`mood/self/relation/body/grow`）仍在 bridge 目录 —— 它们改 state，不在"纯文本拼装"的收口范围内。

## 配置只在一处

```yaml
chatStyle:
  speech:
    enabled: true
    format:  { maxBubbles: 5, maxBubbleChars: 60, minTotalChars: 10, gapMs: 650, hardLimit: 1800 }
    rhythm:  { enabled: true, openBaseMs: 900, typeMsPerChar: 62, gapMaxMs: 6000, ... }
    gate:    { enabled: true }      # 同时管身份块要不要进提示词
    extras:  { midStickerChance: 0.12, endStickerProbability: 0.6 }
```

旧位置（`chatStyle.bubbleSplit` / `chatStyle.rhythm` / 顶层 `aliveness.enabled`）**仍然能读**（兜底），
所以历史配置不会因为统一而失效。跑一次 `--migrate` 搬进 `speech` 并删掉旧键。

## 一条命令自检（24 项）

```powershell
cd C:\Users\33848\.deepseekharness\qq-bridge

node plugins/speech/selftest.cjs            # 24 项全绿才算好
node plugins/speech/selftest.cjs --bench    # 附带打印节奏分布
node plugins/speech/selftest.cjs --migrate  # 旧键 → chatStyle.speech（幂等，先备份）
node plugins/speech/selftest.cjs --json     # 机器可读
```

钉住的是**行为和语义**，不是字符串：

- **说话**：一句话只发一条 / 三句拆三条且拼回去一字不差 / 学号名单（A2611 张伟）、序号名单、短行清单都不拆 / 含电话·时间·学号的回复过完门一字不改 / 关掉节奏→开口 0ms / 问得越长想得越久
- **人格**：整块能拼出来且含 `persona.md` 内容 / `{ADDR}` 全部替换成实际称呼 / 只读 state 不改关键字段 / 关掉门时身份块不进提示词

## 启动时打这两行

```
说话链路：排版 5 条 / 每条 ≤60 字；节奏 on（开口 ~900ms，条间 ≤6000ms）；AI 味门 on；配置来源 chatStyle.speech
人格注入：人格卡 2946 字 / 整块 5242 字（自检拼装通过）
```

第二行是**启动自检拼装**：不这么做，就要等真人发一条消息才知道插件有没有炸。改完参数重启，看这两行就知道生效没有。

## 回滚

| 想回到 | 怎么做 |
|---|---|
| 旧行为（固定 650ms、一条 260 字） | `chatStyle.speech.enabled = false` |
| 只关节奏 | `chatStyle.speech.rhythm.enabled = false` |
| 只关门 / 身份块 | `chatStyle.speech.gate.enabled = false` |
| 整个插件不接 | `bridge.js.bak-speech-*` 覆盖回去 |
| 人格注入回到 bridge 里 | `bridge.js.bak-promptcard-*` 覆盖回去 |

## 已知边界

- 改配置**必须重启桥接**（配置只在启动时读）；改 `persona.md` **不用**（mtime 缓存会自己刷新）。
- 写配置用 node，别用 PowerShell 5.1 的 `Set-Content -Encoding UTF8`（会写 BOM，`JSON.parse` 直接崩）。
- 这个包不进 DSH profile —— 它是 qq-bridge 的内部插件，不是 DSH 插件。
- `promptCard` 是纯函数，唯一的例外是 `GROW.ensure` 会补默认值、`state.presence` 会补空壳（沿用原实现）。
