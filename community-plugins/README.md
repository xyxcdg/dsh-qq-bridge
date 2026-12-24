# community-plugins —— v2 社区插件目录

把第三方插件丢进这个目录（或配置 `plugins.community.dirs` 指向别处），
内核启动时会自动装载。**单个插件失败只影响它自己**（标 failed + 原因），不会拖垮桥接。

## 支持的契约（自动识别，任一即可）

| 契约 | 导出形状 | 何时调用 |
| --- | --- | --- |
| 原生（推荐） | `module.exports = { id, config?, register(ctx) }` | 装载时调 `register(ctx)` |
| 函数式 | `module.exports = function (ctx) { ... }` | 装载时调用 |
| setup 式 | `module.exports = { id, setup(ctx) }` | 装载时调 `setup(ctx)` |
| cordis 外观 | `module.exports = { name, apply(ctx, config) }` | 装载时调 `apply(ctx, config)`（ctx 是 cordis 子集） |

> cordis 外观只提供 `logger / on / emit / setInterval / setTimeout / get / service / inject`
> 这些**子集**。真正依赖 DSH 宿主全部 API 的插件会在 setup 抛错 → 被标 failed，不会假装加载成功。

## ctx 提供什么（原生/函数式/setup）

```js
ctx.id               // 插件 id
ctx.logger           // 带模块名的日志器：debug/info/warn/error
ctx.config           // 你在导出里声明的 config（或默认值）
ctx.on(ev, fn)       // 订阅内核事件总线：ctx.on('think', p => ...)
ctx.off(ev, fn)
ctx.emit(ev, payload)
ctx.setInterval(ms, fn, name?)   // 命名定时器，随内核启停，自动 unref
ctx.setTimeout(ms, fn, name?)
ctx.cap(name)        // 取一个宿主能力的调用器：ctx.cap('exec.run')(...)
ctx.hasCap(name)     // 探测能力是否存在（先探再用，别硬调）
ctx.registerCap(name, fn)        // 注册你自己的新能力
ctx.state()          // 只读取当前状态（会话、自我、心情…）
ctx.fire(hook, payload)          // 触发内核钩子
ctx.send(channelKey, text)       // 若宿主注册了 send.message 能力则可用
```

## 常用宿主能力

| 能力名 | 作用 |
| --- | --- |
| `exec.run(mode, prompt, opts)` | 派一条任务：`mode='dsh'` 走 DSH headless（完整工具链，干重活），`'fast'` 走网关快通道，`'auto'` 自动 |
| `exec.describe()` | 报告当前可用的执行器（dsh/fast） |
| `mind.ponder` / `mind.noteThought` | 读「她想什么」的材料 / 往她心事里塞一句自己想到的 |
| `speech.bubbles` / `speech.gate` | 把文本拆成「像人说的几条」/ 过 AI 味门 |
| `send.message(chKey, text)` | 往某个渠道发一条消息（若 bridge 注入了发送能力） |
| `think.once()` / `think.status()` | 立刻触发一次主动思考 / 看思考状态 |

## 纪律

- 装载阶段（register/setup/apply）**不要**发消息、联网或跑长任务；放到事件或定时器里，并自己 try/catch。
- 重活一律走 `exec.run('dsh', ...)`，不要自己 spawn 进程。
- 不写密钥、不外发隐私（同桥接本身的安全纪律）。
