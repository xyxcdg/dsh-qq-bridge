# community-shelf —— 社区插件「货架」

这是每日自省行动器（`core/act.cjs`）的**候选货架**：放在这里的 `.cjs` 插件不会被内核自动装载，
只有当模型在每日自省里决定 `install_plugin` 时，才会被复制到 `community-plugins/`（下次重启后生效）。

## 怎么用

- **装**：模型选 `install_plugin { id: "clock" }` → 从本目录复制到 `community-plugins/clock.cjs`，重启桥接后装载。
- **卸**：模型选 `uninstall_plugin { id: "clock" }` → 文件移回本目录，重启后不再装载。
- **远端货架**：`bridge.config.json` 的 `act.remoteBase` 配了 https 基址时，本地没有的 `id` 会去
  `<remoteBase>/<id>.cjs` 拉取并缓存回本目录（`fetchText` 只收文本，上限 256KB）。

## 货架上有什么

| id | 作用 | 依赖 |
| --- | --- | --- |
| `clock.cjs` | 注册 `community.clock` 能力，返回本机当前时间 | 无 |
| `act-journal.cjs` | 监听 `act` 事件，把「今天自己动手做了什么」记进心事 | `mind.noteThought`（可选，没有就跳过） |

## 写一个上架插件

契约与 `community-plugins/README.md` 一致（`register(ctx)` 最常用）。纪律：

1. 装载阶段不联网、不发消息、不跑长任务；重活放事件/定时器里并自己 try/catch。
2. 不写密钥、不外发隐私。
3. 模型只会按**文件名（不含扩展名）**选，所以文件名就是插件 id。
