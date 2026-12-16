# `@ventogame/engine`

主循环、场景管理与生命周期。P4 商业化运行时基础只提供**引擎侧语义**，不依赖
`@ventogame/platform-services`，也不实现任何渠道适配器或真实广告 API。

## AdState（幂等广告态）

`Engine` 通过 `enterAdState()` / `exitAdState()` 暴露广告态，内部委托给可独立使用的
`AdState` 控制器（`packages/engine/src/ad-state.ts`）。

| 维度 | 语义 |
|---|---|
| `state`（`created / running / paused / stopped`） | 保持逻辑运行态不变（广告态是正交的 `adActive`） |
| `adActive` / `inputShielded` | `enterAdState()` 后为 `true`，`exitAdState()` 后为 `false`；重复调用幂等 |
| 帧调度 | 进入时 `cancelFrame()`，广告态期间不步进 fixed/frame、不渲染、不计帧、不累积帧请求；`step()` 为空操作 |
| 退出恢复 | 仅当 `state === 'running'` 且平台可见（`autoLifecycle` 开启时）才恢复帧请求与 `gameplayStart`；进入前或广告期间 `pause()/stop()` 的，退出后保持不运行 |
| 输入屏蔽 | 调用注入的 `inputShield`（结构兼容 `InputState`：`setSuspended(suspended)` 或 `suspend()+resume()`）；`InputState` 挂起时忽略全部输入并清空状态/边沿 |
| 静音 | 有效静音 = `adActive || (autoLifecycle && !visible)`；通过注入的 `audioMute`（`(muted) => void` 或 `{ setMuted(muted) }`）通知 |
| 平台 onHide/onShow | 隐藏时暂停（若 running）并静音；显示时若仍在广告态不得恢复主循环/声音，广告退出且可见才恢复 |
| `stop()` | 取消帧调度与 `resumeOnShow`；不擅自解除广告态的屏蔽/静音（由 `exitAdState()` 或 `dispose()` 清理） |
| `dispose()` | 强制退出广告态并撤销已应用的输入屏蔽与静音 |
| 事件 | `events.on('adStateChanged', ({ active, previous }) => ...)`，只在真实状态切换时触发；监听器抛错被隔离 |
| 钩子异常 | `inputShield` / `audioMute` 抛错被捕获、记 `warn` 日志，不中断广告态切换 |

> **平台音频没有全局静音 API**：引擎只维护静音状态并调用注入钩子，不伪造平台能力。
> 真实音频管理器（统一设置 active 播放器音量或挂起）由调用方接入，当前未验证真机行为。

`autoLifecycle: false` 时，`onHide/onShow` 只更新 `visible`，不暂停、不静音、不阻断帧调度。

## 渠道生命周期上报（`gameplayState`）

`EngineOptions.gameplayState` 接受结构兼容 `GameplayStateService` 的对象（方法全部可选，
同步 `void`；允许额外带 `caps` 字段），Engine 不 import `platform-services`。

自动调用点（只在状态真实变化时调用一次，全部 try/catch 隔离并记 `warn`）：

- `start()` / `resume()` 进入真正可玩（`running && !adActive && 可见`）→ `gameplayStart()`
- `pause()` / `stop()` / `enterAdState()` / `onHide` 离开可玩 → `gameplayStop()`
- `exitAdState()` / `onShow` 恢复到真正可玩 → `gameplayStart()`
- 广告期间 `pause()` / `resume()` / `stop()` 不产生额外的误报

显式入口（Engine 不拥有加载阶段，调用点由业务/场景加载流程约定）：

- `engine.reportLoadingStart()` / `engine.reportLoadingStop()`：成对幂等（重复 start 不重复、未 start 的 stop 不调用）
- `engine.notifyHappyTime()`：每次显式调用转发 `happyTime()`

`gameplayStart/Stop` 是渠道通用生命周期语义，不是广告 API；`gameplayState` 与
`AdsService` 完全独立。

## 与 `RewardGuard` 配合

奖励风控在 `@ventogame/core` 的 `RewardGuard`（纯核心、时钟注入、确定性）：

- 频次上限：`check(placementId, now?)` / `recordView(placementId, now?)` / `resetSession()` / `getStats(...)`
  （UTC 自然日、`minIntervalMs` 等号允许、时钟回拨按 `clock-regression` 拒绝不崩溃）
- 幂等发放：`issueToken` / `registerGrantToken` / `grant` / `consumeGrant`
  （重复 token 返回首次记录不双发；`server-verification-required` 点位必须 `server-verified` + 非空 `receipt`，
  否则 `CAPABILITY_UNAVAILABLE` 且不消费 token）
- 客户端自动生成的 token 只是幂等键，不是安全凭据。
