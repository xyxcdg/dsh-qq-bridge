# dept-watch — 部门情况实时抓取

盯 qq-bridge 的 `activity/raw/*.jsonl`（bridge 已对 `activityGroups` 群全量留档），
把群消息按重要度分三档处理，**关键情况实时简要推送到老爹私聊 QQ，闲聊只记不推**。

独立进程，零修改 bridge.js；打补丁只碰本目录，可单独重启/回滚。

## 分层规则（classify.cjs 纯函数，21 项单测）

| 档位 | 判据 | 处理 |
|------|------|------|
| `key` | 命中部门关键词（通知/安排/时间/地点/截止/开会/报名/接龙/统计/提交/文件/名单/任务/分工/值班/彩排/汇报/加分/志愿/学院/主席/部长/@全体…）、@全体、强类型消息段（文件/json卡片/视频/语音/合并转发）、入群/退群事件 | 写 signals + **推送**（简brief，聚合~40s） |
| `watch` | 较长但无关键词（>=10 字） | 只写 signals（备查），不推 |
| `chat` | 短闲聊（<=9 字、无关键词） | 丢弃（计数 chatSkippedToday，证明"抓到但闭嘴"） |
| `drop` | 自己发的 / 无法解析 | 忽略 |

## 推送纪律（不打扰）

> **总开关 `pushEnabled`（`dept-watch.config.json`）**：`false` = 完全关闭向 QQ 的推送（聚合简报 / 待发补发 / 上线通知全静音），**抓取与 `signals/` 留档照常**；默认 `true`。改后需重启 dept-watch（config 只在启动时读）。当前设为 `false`（2026-12-09 老爹要求：关汇报、后台默认抓取）。

- 聚合窗口 ~40s，一条一类，多类合并成一条简报：`【群名】HH:MM 姓名：内容`
- 按 msgId 去重（10 分钟窗口）
- 每日上限 12 条
- 静默时段 23:00–08:00（只记不推）
- 发送失败 → `state/pending-push.jsonl` 断线重连后补发
- **上线通知节流跨进程持久化**（`stats.lastStartupNotice` 落 state），守护重启不会反复打扰

## 文件

| 文件 | 作用 |
|------|------|
| `dept-watch.config.json` | 配置（ws/token/推送对象/群白名单/各阈值） |
| `classify.cjs` | 纯分类函数（可单测） |
| `dept-watch.cjs` | 主进程（tail raw → 分类 → signals/推送） |
| `run-dept-watch.cmd` | 启动 node 的入口（解析 node 路径，日志进 logs） |
| `ensure-dept-watch.ps1` | 守护：判活（心跳<90s 且 pid 是活 node）→ 死了用 WMI 拉起；单实例锁 |
| `dept-watch-watch.vbs` | 隐藏外壳（wscript 样式0）拉起 ensure 脚本 |
| `register-task.ps1` | 注册计划任务 DSH-DeptWatch（登录自启 + 每5分钟自愈） |
| `test-classify.cjs` | 分类单测 21 项 |
| `test-inject.cjs` | 端到端注入 15 项（临时目录隔离，不碰生产） |

运行期产物：`signals/YYYY-MM-DD.jsonl`（key+watch）、`state/watch-state.json`（offset/去重/统计）、`logs/dept-watch-heartbeat.json`（存活心跳）、`logs/dept-watch-run.log`（运行日志）。

## 运行 / 守护

- 计划任务 `DSH-DeptWatch`：登录自启 + 每 5 分钟触发一次 `dept-watch-watch.vbs` → `ensure-dept-watch.ps1` → 判活/拉起。
- 手动拉起：`powershell -NoProfile -ExecutionPolicy Bypass -File ensure-dept-watch.ps1`
- 触发一次自愈验证：`Start-ScheduledTask -TaskName DSH-DeptWatch`

## 验证判据（只认终态）

1. 进程真的在：`Get-CimInstance Win32_Process -Filter "Name='node.exe'"` 命令行含 `dept-watch.cjs`
2. 心跳新鲜：`logs/dept-watch-heartbeat.json` 的 `ts` 距今 <90s，`pid` 与上面一致
3. 已连 ws：`logs/dept-watch-run.log` 有 `ws connected ws://127.0.0.1:3001`
4. 进入增量监控：心跳 `firstScanDone=true`
5. 真实消息到达后：`signals/YYYY-MM-DD.jsonl` 新增行；`key` 类触发推送（老爹 QQ）

## 回滚

- 停用：禁用计划任务 `Disable-ScheduledTask -TaskName DSH-DeptWatch`；杀 node dept-watch 进程
- 全撤：删本目录即可（未改 bridge.js，不影响留档与桥接）
