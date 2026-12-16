# 商业化 Headless 全流程示例（P4 垂直切片）

基于真实 `services/ads.json` 声明、`@ventogame/channel-mock` 四态广告、`@ventogame/core` 的
`RewardGuard` 奖励风控、真实 `Engine`（Headless 假帧调度 + 幂等 `AdState`）、`gameplayState`
生命周期上报与 `@ventogame/rpg` 角色金币状态串成的**确定性** Headless 示例。

> **证据等级：1（Headless / Mock）**。不是浏览器验证，不是真实渠道验证，更不是真机验证。
> 没有真实广告 SDK、真实广告填充、真实服务端、真实 UI、真实音频或网络。

## 运行

```bash
export PATH="$HOME/.bun/bin:$HOME/.cargo/bin:$PATH"

# 人类可读摘要
bun run examples/commercial-headless/main.ts

# 确定性 JSON（两次运行的 stdout 字节级一致；stdout 仅 JSON，诊断走 stderr）
bun run examples/commercial-headless/main.ts --json

# 用法
bun run examples/commercial-headless/main.ts --help
```

- 退出码：成功 `0`；`ads.json` 校验失败、场景自检失败或未知参数时 `1`（stderr 输出诊断）。
- 仅支持 `--json`、`--help`（`-h`）；其他参数会被拒绝。
- 示例入口允许使用宿主 `node:fs` / `node:url` 读取声明文件与 `specs/`；其余逻辑不使用系统时钟、
  随机数、计时器、帧动画 API 或网络。
- 示例输出不包含绝对路径、用户名或终端 ANSI 转义。

## 文件

- `services/ads.json`：规范化 JSON 点位声明（`version: 1`），符合 `specs/ads.schema.json`。
  示例在运行时通过 `@ventogame/agent-sdk` 的 `parseAdsConfig` + `SchemaRegistry.load(specs/)`
  真实校验，不手工解析；任何未知点位 ID 都会被明确拒绝。
- `main.ts`：导出 `runScenario()`、`formatSummary(result)`、`parseExampleArgs(argv)`、`HELP_TEXT`
  与结果类型；仅在 `import.meta.main` 时读取命令行并输出。
- `README.md`：本文件。

## 点位声明（全部来自 `services/ads.json`）

| 点位 ID | 类型 | 奖励 / 发放策略 | 频次上限 | 用途 |
|---|---|---|---|---|
| `battle-revive` | `rewarded` | `revive` / `client-acknowledged` | `maxPerSession: 2`、`minIntervalMs: 30000`、`maxPerDay: 10` | 激励视频四态 + 奖励发放 + 幂等 + 频控 |
| `shop-gold-pack` | `rewarded` | `gold-pack` / `server-verification-required` | `maxPerSession: 2`、`maxPerDay: 5` | 高价值奖励：未服务端校验拒绝发放 |
| `between-waves` | `interstitial` | 无 | `maxPerSession: 3`、`minIntervalMs: 60000`、`maxPerDay: 20` | 插屏四态（`not_shown` / `viewed`） |
| `shop-banner` | `banner` | 无 | 无 | `showBanner` / `hideBanner` 句柄流程 |

全部点位由解析后的声明构造 `createMockAdsService({ config, script })`，业务代码只通过
`requirePlacement(id)` 查找已声明点位；脚本队列的键也由已声明点位 ID 构造。

## 流程

1. **声明校验**：读取 `services/ads.json`，走 agent-sdk `parseAdsConfig`（含 Schema 与跨字段规则）；
   失败则 stderr 诊断并退出码 `1`。
2. **装配**：
   - `MockAdsService`：四态广告结果按脚本队列 FIFO 触发，默认能力 `serverVerifiedReward` 不可用；
   - `RewardGuard`：点位策略完全由声明映射（`frequencyCap` + `reward.grant.policy`），注入
     `HeadlessPlatform` 的虚拟时钟（`now: () => clock.now()`），不读系统时钟；
   - `Engine`：`HeadlessPlatform` 假帧调度（`frameDeltaMs=16`、固定步 `16ms`）、渲染回调计数、
     `inputShield` / `audioMute` 钩子、`MockGameplayStateService` 作为 `gameplayState` sink；
   - 奖励账本：用 `@ventogame/rpg` 的 `createWuxiaSampleDefs` + `createCharacter` 初始化角色
     （初始金币 10），发放时用 `changeGold` 更新金币，并记录复活道具计数。
3. **加载与启动上报**：`reportLoadingStart()` → `reportLoadingStop()` → `start()`（`gameplayStart`）。
4. **每次广告流程**（共 7 次）：
   - 展示前 `RewardGuard.check()` 检查频控；
   - 进入广告态 `engine.enterAdState()` 并**重复调用一次**验证幂等；断言 `adActive` /
     `inputShielded` / `audioMuted` 均为 `true`；
   - 广告期间用假帧调度 `pump(4)` + 手动 `engine.step(now)` 验证主循环挂起：
     `framesDuringAd === 0`、`fixedStepsDuringAd === 0`、`renderCallsDuringAd === 0`、待处理帧请求为 0；
   - 调用 `MockAdsService` 的 `showRewarded` / `showInterstitial`，用穷尽 `switch (outcome)`
     保留四态（不压 boolean，不把 `not_shown` 当错误）；
   - 退出广告态 `engine.exitAdState()` 并**重复调用一次**验证幂等；恢复后 `pump(3)` 验证帧数、
     固定步、渲染调用与 `gameplayStart` 恢复；
   - 记录每个会话的计数与状态序列；`gameplayStop` / `gameplayStart` 每次广告只各上报一次。
5. **四态脚本顺序**：`battle-revive` viewed → dismissed → `between-waves` not_shown（`no-fill`）→
   `shop-gold-pack` error（`AD_NOT_READY`，`platformCode: 1004`）→ `shop-gold-pack` viewed
   （`server-required`）→ `between-waves` viewed（插屏无奖励）→ `battle-revive` 第二次 viewed。
6. **奖励与风控**：
   - **仅 `viewed` 进入奖励流程**；插屏无 `reward` 声明，不发奖；
   - **client-acknowledged**（`battle-revive`）：`RewardGuard.issueToken` 生成客户端幂等键 →
     `grant({ verification: 'client-only', payload })` → 成功发放（金币 +100、复活道具 +1）→
     用同一 token 再调用一次模拟重复回调/重试 → 返回 `status: 'duplicate'`、`first: false`，
     余额不变；
   - **server-verification-required**（`shop-gold-pack`）：Mock 返回
     `{ verification: 'server-required', token }`；示例登记 token 后尝试
     `grant({ verification: 'server-required' })`，`RewardGuard` 抛
     `CAPABILITY_UNAVAILABLE`，记录 `blocked=server-verification-required`，**不发放奖励**。
     示例**不伪造服务端 receipt**；真实服务端校验通过后才应传 `server-verified` + `receipt`；
   - **频控**：第一次 `viewed` 后推进 5 秒（小于 `minIntervalMs: 30000`）→ `check` 返回
     `allowed: false, reason: 'frequency-capped', cap: 'minIntervalMs'`，跳过广告且不调服务；
     推进 30 秒后允许；完成 2 次 `viewed` 后再推进 30 秒 → `check` 仍因 `maxPerSession: 2`
     拒绝，不发放；
   - `dismissed` / `not_shown` / `error` 均不发放、不记录展示次数；`error` 保留 `errorCode` 与
     `platformCode`（1004）。
7. **横幅**：`showBanner('shop-banner', { x: 0, y: 0, width: 320, height: 50 })` → 句柄
   `mock-banner-1` → `hideBanner`；横幅不进入全屏广告态、不挂起主循环。
8. **输出**：`--json` 输出包含 `scenario`、`evidenceLevel`、`adsConfig`、`mockService`、
   `outcomes`、`frequencyChecks`、`rewardGrants`、`adState`、`gameplayStateCalls`、
   `rewardLedger`、`banner`、`rpgCharacter`、`checks`、`summary`。

## 输出关键字段

- `adsConfig`：`source`（相对路径）、`version`、`count`、`placements`（解析后的声明）。
- `mockService`：`implementation: 'MockAdsService'`、如实的 `capabilities`、
  `listedPlacementIds`（与声明顺序一致）、`calls`（调用历史）。
- `outcomes[]`：`placementId` / `placementType` / `showMethod` / `outcome`，以及
  `reason`（`not_shown`）、`errorCode` / `platformCode`（`error`）、`rewardVerification` /
  `rewardPolicy` / `rewardGrant` / `duplicateGrant` / `rewardBlocked` / `rewardApplied`（`viewed`）。
- `frequencyChecks[]`：`phase`（`pre-show` / `post-view`）、`allowed`、`recorded`、拒绝时的
  `reason` / `cap` / `limit` / `current` / `retryAfterMs` / `nextAvailableAtMs`。
- `rewardGrants[]`：`granted` / `duplicate` / `blocked-server-verification` 三类记录与金额快照。
- `adState`：聚合计数 `framesBeforeAd` / `framesDuringAd` / `framesAfterAd`、
  `fixedStepsBeforeAd` / `fixedStepsDuringAd` / `fixedStepsAfterAd`、
  `renderCallsBeforeAd` / `renderCallsDuringAd` / `renderCallsAfterAd`（按 7 个会话求和；
  因此 `framesDuringAd === 0`、`fixedStepsDuringAd === 0`、`renderCallsDuringAd === 0`），
  状态采样序列 `adActiveSequence` / `inputShieldedSequence` / `audioMutedSequence`，
  钩子调用序列 `inputShieldCalls` / `audioMuteCalls`，`adStateChangedEvents`，逐会话 `sessions[]`
  与退出前 `final` 快照。
- `gameplayStateCalls`：`loadingStart → loadingStop → gameplayStart → (gameplayStop → gameplayStart)
  × 7`，首次奖励后插入一次 `happyTime`；重复 `enterAdState` / `exitAdState` 不产生重复上报。
- `rewardLedger`：`balanceStart: 10`、`afterViewed: 110`、`afterDuplicate: 110`（重复发放不再加钱）、
  `afterDismissed` / `afterNotShown` / `afterError` / `afterServerVerificationBlocked` /
  `afterInterstitialViewed` 均为 110、`afterSecondViewed: 210`、`afterSecondDuplicate: 210`、
  `afterMinIntervalBlocked: 110`、`afterMaxPerSessionBlocked: 210`、`frequencyBlocked: 210`、
  `balanceFinal: 210`，复活道具 `0 → 1 → 2`。
- `checks`：场景内部自检（20 项）全部为 `true`；任一失败会让示例退出码为 1。

## P4 验收映射

| P4 验收要求 | 示例与测试对应 |
|---|---|
| 广告点位全部来自 `services/ads.json` 声明 | 示例用 `parseAdsConfig` + `SchemaRegistry` 读取并校验 `services/ads.json`；全部点位通过 `requirePlacement` 查找；`mockService.listedPlacementIds` 与声明顺序一致；未知 ID 明确拒绝；验收测试直接重新校验文件并断言结果中的点位都是已声明 ID |
| 广告期间主循环正确挂起与恢复 | 7 次广告流程均验证 `adActive` / `inputShielded` / `audioMuted` = `true → false`、广告期间帧/固定步/渲染不推进且无待处理帧请求、退出后恢复推进；重复 `enterAdState` / `exitAdState` 幂等；`gameplayState` 上报 `gameplayStart → gameplayStop → gameplayStart` 无重复；验收测试另覆盖"广告前已暂停/广告期间暂停或停止，退出后不自动恢复" |
| `mock` 渠道四种 outcome 均可脚本化触发 | `MockAdsService` 脚本队列依次产生 `viewed` / `dismissed` / `not_shown` / `error`，每态保留独立字段与处理分支；`viewed` 的 `client-only` 与 `server-required` 与声明策略一致；`not_shown` 不走错误通道；`error` 保留 `ServiceError.code` 与 `platformCode`；验收测试断言四态均出现且未被压成 boolean |

> `mock` 渠道与真实渠道共用同一组契约测试（仓库已有 `tests/channel-mock-contract.test.ts`
> 运行 `runAdsContractSuite`）；本示例不重复该套件，只验证本示例的端到端集成。

## 证据等级与限制

- **等级 1（Headless / fake）**：全部运行在 Bun 进程内，使用 `HeadlessPlatform` 虚拟时钟与
  手动 `pump` 假帧调度、`MockAdsService` 脚本、注入的 `inputShield` / `audioMute` 钩子与
  `MockGameplayStateService`。**不是浏览器验证，不是真实渠道验证，不是真机验证**。
- `MockAdsService` 不是真实广告实现：不联网、不请求广告填充、不渲染广告、不读取平台 SDK；
  真实渠道适配器由并行任务实现，未经真机验证。
- `server-verification-required` 点位只验证"未服务端校验不得发放"的拒绝路径；示例没有真实业务
  服务端，也不伪造 `server-verified` receipt。真实服务端校验、回调签名与重放防护待接入。
- 没有真实 UI（奖励确认弹窗仅由 Mock 接口支持，本示例未使用确认弹窗 UI）、没有真实音频静音
  实现（只验证注入钩子被幂等调用）、没有真实输入硬件（`inputShield` 为结构兼容的记录器）。
- 频次上限由示例中的 `RewardGuard` 按声明强制执行；`AdsService` 本身只声明不执行。
- 奖励数值（`revive` → +100 金币 +1 复活道具）是示例业务映射；声明只描述 `kind` / `grant` /
  `frequencyCap`。`gold-pack` 的业务映射仅作占位，因服务端校验未接入而不会被发放。
- 横幅仅演示 Mock 句柄返回值与隐藏调用，不代表真实横幅渲染、尺寸回调或安全区适配。
- 该示例未接入根 `package.json` 的脚本别名；可直接用 `bun run examples/commercial-headless/main.ts`
  运行，或在后续由协调方添加 `example:commercial`。

## 验收测试

`tests/p4-commercial-acceptance.test.ts` 覆盖：

- 子进程运行 `--json` 退出码 0、stderr 为空、两次 stdout 字节级一致、无绝对路径 / 用户名 /
  ANSI、纯 JSON stdout；`--help` 退出 0；未知参数退出 1；
- 用 agent-sdk 重新加载 `specs/` 并校验 `examples/commercial-headless/services/ads.json`
  （Schema + 跨字段规则 + 规范化 JSON）；
- 示例 JSON 中的声明、点位、四态结果、奖励策略一致性、主循环挂起/恢复、幂等 enter/exit、
  `gameplayState` 序列、频控、幂等 token、server-verification 拒绝、未 viewed 不发奖、
  RPG 金币账本与静态边界；
- 独立用真实 `Engine` 验证"广告前已暂停 / 广告期间暂停或停止，退出后不自动恢复"以及
  异常 sink/钩子不打断生命周期。
