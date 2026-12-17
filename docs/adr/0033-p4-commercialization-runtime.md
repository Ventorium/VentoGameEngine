# ADR-0033：P4 商业化运行时落地（AdState、奖励风控、广告 Schema、Mock 与首个真实渠道）

- 状态：已生效（P4 阶段实现；真机/服务端校验仍未验证）
- 日期：2026-12-16
- 相关：[08-platform-services.md](../architecture/08-platform-services.md)、[ADR-0012](0012-distribution-channel.md)、[ADR-0013](0013-commercialization-interface-only.md)、[ADR-0030](0030-p3-environment-system.md)

## 背景

ADR-0013 把商业化实现推迟到 P4：P0–P3 只有接口/Capability/错误码。P4 主循环（Engine/GameLoop）已存在并有测试覆盖，需落地首个渠道 + Mock（同一组契约测试）、数据化广告点位（`services/ads.json`）、Engage 商业化钩子（幂等 AdState、`gameplayStart/Stop` 上报、奖励风控）。

## 决策

### 1. `services/ads.json` Schema 与项目校验

- 新增 `specs/ads.schema.json`（根 `VentoAds`: `version: 1` + `placements`）；placement 字段 `id`（pattern）、`type`（`rewarded|interstitial|banner`）、`trigger`、可选 `reward`（`kind` + `grant.policy` 判别联合）、可选 `frequencyCap`（非负整数且至少一个字段）；`additionalProperties:false`。因仓库 JSON Schema 子集不支持 `if/then`，跨字段约束（`rewarded` 必须声明 reward，`interstitial/banner` 不得声明等）由运行时 `validateAdsConfig` 强制；重复 id 报 `ID_CONFLICT`，版本过高 `VERSION_MISMATCH`。
- `bun run gen:schema-types` 生成 `packages/agent-sdk/src/generated/ads.ts`（`VentoAds` 等；产物提交、`check:schema-types` 通过）；`packages/agent-sdk/src/ads/` 导出 `parseAdsConfig`/`validateAdsConfig`；agent-sdk 项目布局/校验把 `services/ads.json` 分类为 `ads` Schema 并实际校验（其他 `services/*.json` 仍无 Schema 条件跳过并给出准确原因）；`services-schema` 检查状态更新为 implemented；`ad-placement-refs` 业务脚本引用扫描仍未实现（跳过原因更新）。
- 测试 `tests/ads-schema.test.ts` 21 项 + agent-sdk 既有测试更新；`services/ads.json` 规范化 JSON。

### 2. 共享广告契约测试套件与渠道适配器

- **`@ventogame/channel-contract`**（仅测试/验收工具包，依赖 `@ventogame/platform-services` + `bun:test`；主运行包不依赖它）：从 `channel-mock` 迁移并泛化 `runAdsContractSuite`，Mock 保留 `@ventogame/channel-mock/contract` 兼容重导出。契约覆盖：`listPlacements` 与配置一致且不可变、caps 合法与方法存在性一致（不可用方法不得存在）、四态结构（`viewed` 必带 reward、`dismissed/not_shown` 不得带 reward、`not_shown` 合法 reason、`error` 合法 ServiceError、禁止任何 boolean 压缩）、奖励 grant 与 policy 一致（`server-verified` 仅 cap 可用且 server-verification-required）、未知/类型不匹配点位处理、confirm 控制反转（declined→not_shown confirm-declined 且不展示；confirmed 继续；抛错→error）、platform 字段保留、preload/banner/hide 语义；driver 可脚本化四态/confirm/preload/banner 并支持平台能力差异声明（不跳过通用不变量）。契约测试自身用正反例验证断言能检测违约。
- **`@ventogame/channel-mock`**（`createMockAdsService`/`MockAdsService`、`createMockGameplayStateService`）：配置来自解析后的 placements（不读文件）；能力如实（方法按能力条件挂载；`serverVerifiedReward` 默认 unavailable+REQUIRES_SERVER；`rewardConfirmUi` 默认 unavailable+NOT_SUPPORTED）；四态通过 `script.show/preload/banner` 与 `enqueueResult/enqueuePreload/enqueueBannerResult` 脚本化 FIFO、默认 `not_shown no-fill`；`confirm` 在消耗脚本/展示前调用；`viewed` 按 policy 返回 `client-only` 或 `server-required` token（`mock-token-...`；仅 cap 可用且显式 receipt 才 `server-verified`，注明模拟非真实服务端）；preload/not-ready、横幅确定性句柄/隐藏、`history` 记录；方法绝不 throw；确定性无 wall clock/随机。
- **`@ventogame/channel-wechat`**（首个真实渠道适配器，注入式 SDK 边界）：
  - 包依赖仅 `@ventogame/platform-services`；不访问全局 `wx`/DOM/Node，只调用构造注入的 `WeChatAdSdk`（`createRewardedVideoAd?`/`createInterstitialAd?`/`createBannerAd?`）；配置 `{ sdk, config:{placements}, adUnitIds, tokenProvider?, bannerStyle?, bannerIdGenerator? }`；严格校验 placements、`adUnitIds` 覆盖全部点位且不重复、存在 `server-verification-required` 点位时必须提供 `tokenProvider`（否则早失败）。
  - 能力如实：对应 SDK 工厂缺失 → 该类型 cap `unavailable + NOT_SUPPORTED` 且方法不存在；`serverVerifiedReward` 恒 unavailable+REQUIRES_SERVER（仅客户端回调）；`rewardConfirmUi` 恒 unavailable（但显式传入 `options.confirm` 仍尊重控制反转）。
  - 激励视频：小游戏全局单例按 adUnitId 缓存，每个实例只注册一次持久 `onClose/onError` 分发当前 pending；`show()` reject 时按官方模式 `load()` 再 `show()` 一次；仅 `res?.isEnded === true` → `viewed`（false/undefined → `dismissed`，保守不发奖）；`client-acknowledged` → `client-only`；`server-verification-required` → 只返回 `server-required` + `tokenProvider(placementId)` 非空 token，失败/空/异常 → `error: AD_REWARD_UNVERIFIED`，永不返回 `server-verified`；同广告单元并发 → `error: AD_NOT_READY`；确认回调/未知点位/类型不匹配不展示。
  - 插屏：`createInterstitialAd({adUnitId})` 按 adUnitId 缓存并注册一次 `onError`；`show()` resolve → `viewed + client-only`（无参数 `onClose`，无法区分 dismissed）；错误码映射以镜像为准：`2001` → `not_shown startup-blocked`，`2002/2003` → `not_shown frequency-capped`，`1004` → `not_shown no-fill`，其余分类保留 `platformCode/platformMessage`。
  - 横幅：每次 `showBanner` 创建新实例（`createBannerAd`），`onResize` 记录实际尺寸；成功返回确定性句柄；失败清理监听并 `destroy()`；`hideBanner` 未知/重复句柄 `INVALID_ARGUMENT`，成功 hide+解绑+destroy；`preload` 对 banner 点位 `INVALID_ARGUMENT`（无 load），rewarded/interstitial 调 `load()`；`dispose()` 幂等清理 pending/缓存/监听/横幅，之后方法返回 `CHANNEL_DISABLED`。
  - 方法绝不 throw（同步异常也归一为合法结果/ServiceError，保留平台字段）；所有 `ServiceError.code` 来自 `SERVICE_ERROR_CODES`。
  - 平台事实以本地镜像 `docs/vendor/wechat-minigame/`（`_manifest.json` 抓取 2026-12-15，读取核验 2026-12-16）为准，纠正了此前 `docs/platform/wechat-minigame.md` §9.1 的几处错误（插屏参数/实例语义、启动拦截 2001、1004 含义、1004 兜底分享页、setServerSideVerificationData 仅服务端透传、Banner 停止维护提示），已同步更新平台文档；镜像会过期，真机前需回官方复核。
  - **未验证**：伪造 SDK 等级 1，未在微信开发者工具/真机/真实流量主广告位验证；错误码映射来自镜像；无超时（平台不回调则 Promise pending，不引入 timers/wall clock）；插屏 `dismissed` 不可达；激励 `res===undefined` 保守 dismissed；未接 `createCustomAd`；高价值奖励服务端校验由业务实现。

### 3. 引擎商业化钩子（主循环，不依赖 Platform Services）

- **AdState（`packages/engine/src/ad-state.ts` + `Engine`）**：广告态是正交于引擎状态（created/running/paused/stopped）的 `adActive`：
  - `enterAdState()` 幂等：进入时取消帧请求/挂起 scheduler 与渲染（广告期间 fixed/frame/render 均不运行、待处理帧请求 0）、`inputShielded=true`、`audioMuted=true`（实际静音 = `adActive || (autoLifecycle && !visible)`，只在有效值变化时调用注入钩子一次）、调用 `gameplayStop`（若此前在游玩）。
  - `exitAdState()` 幂等：仅当 `state==='running' && !adActive && 可见` 才恢复帧请求/`gameplayStart`；进入前已 paused/created/stopped 或广告期间 pause/stop 不自动运行；平台 onHide/onShow 与广告叠加：onShow 仍在广告态不恢复帧/声音/上报，广告退出且可见才恢复；`stop()` 不擅自解除广告屏蔽/静音；`dispose()` 撤销已应用屏蔽/静音。
  - `EngineOptions` 新增可选 `inputShield`（`setSuspended` 或 `suspend/resume` 结构接口，兼容真实 `InputState`）、`audioMute`（`(muted)=>void` 或 `{setMuted}`）、`gameplayState`（结构兼容 `GameplayStateService` 的可选方法，可带额外 caps）；钩子抛错隔离不破坏状态；新增事件 `adStateChanged`（仅真实切换触发）。**Engine 不 import `@ventogame/platform-services`**（静态测试证明）。
  - `InputState` 新增 `suspend()/resume()/setSuspended()/suspended`：挂起期间忽略全部输入事件，进入挂起清空状态/边沿/缓冲/滚轮；恢复后旧按键/指针不产生陈旧 pressed/released；`reset()` 保留挂起标志；既有行为兼容。
  - 平台音频无全局静音 API：Engine 只维护 `audioMuted` 并调用注入钩子，不伪造平台能力；真实音频管理器/静音音量控制待接入。
- **gameplay-state 上报点**：`start()/resume()` 进入真正可玩 → `gameplayStart()`；`pause()/stop()/enterAdState()/onHide` 离开可玩 → `gameplayStop()`（仅此前在游玩时一次，不重复误报）；广告/平台可见性叠加只在恢复到可玩时 `gameplayStart()`；`reportLoadingStart()/reportLoadingStop()` 幂等显式入口（Engine 不拥有加载阶段，不自动插未知位置）；`notifyHappyTime()` 转发一次；所有 sink 调用 try/catch 隔离。
- **奖励风控 `RewardGuard`（`@ventogame/core`，纯核心、无平台依赖）**：
  - 构造 `{ now?: () => number, placements?: Record<string, RewardPolicy> }`；不注入 now 时需 API 显式传 `now`；严禁 `Date.now`/`performance.now`/随机；UTC 日 `Math.floor(now/86400000)`；全面校验 policy（负数/非整数/NaN/Infinity/非法 grantPolicy → `INVALID_ARGUMENT` 带 path/hint），配置失败不改状态。
  - `check/recordView(placementId, now?)`：原子检查 `maxPerSession`/`maxPerDay`/`minIntervalMs`（`now-lastShown < minInterval` 拒绝，等号允许；同毫秒在 minInterval>0 拒绝）；拒绝返回 `{allowed:false, reason:'frequency-capped', cap, limit, current, nextAvailableAtMs, retryAfterMs}` 不计数；时钟回拨拒绝 `cap:'clock-regression'` 不清空计数；`resetSession` 只清会话计数；多 placement 独立；`getStats`。
  - 幂等 token：`issueToken`（缺省确定性 `rg-<placementId>-<seq>`，仅幂等键不是安全凭据）/`registerGrantToken`/`grant`/`consumeGrant`；首次发放记录，重复返回 `status:'duplicate', first:false, record, payloadMatched` 不双发；未知 token `NOT_FOUND`；重复登记 `DUPLICATE_ID`；高价值策略 `server-verification-required` 收到 `client-only`/`server-required` 拒绝 `CAPABILITY_UNAVAILABLE` 且不消费 token，仅 `server-verified` + 非空 receipt 可发放；拒绝后可修正重试；已消费 token 重复回调仍幂等 duplicate。
  - 限制：无 `exportState/importState`；告警/埋点由调用方接入；不替代真实服务端签名/防重放服务。

### 4. 集成验收示例（等级 1）

- `examples/commercial-headless/`：真实读取并校验 `services/ads.json`（4 点位：rewarded client-acknowledged + frequencyCap、rewarded server-verification-required、interstitial、banner），经 `@ventogame/agent-sdk` `SchemaRegistry` + `parseAdsConfig` 解析后构造 Mock 服务、`RewardGuard`、真实 `Engine`（Headless 平台 + 假帧调度/虚拟时钟）+ fake inputShield/audioMute/gameplayState sink + `@ventogame/rpg` 金币账本。
  - 四态实际触发并按 `outcome` 穷尽处理（7 个流程：viewed×4、dismissed×1、not_shown×1、error×1，含 platformCode 1004）；广告期间 `framesDuringAd=0/fixedStepsDuringAd=0/renderCallsDuringAd=0/pendingFrameRequestsWhileAd=0`，退出后恢复；重复 enter/exit 幂等；`gameplayStateCalls` 精确 `loadingStart→loadingStop→gameplayStart→(gameplayStop→gameplayStart)×7` + 一次 happyTime；`inputShielded/audioMuted` true→false；频控 `minIntervalMs`/`maxPerSession` 拒绝不发奖；重复发放 duplicate 余额 `10→110→210` 只加一次；server-verification-required 未服务端校验被拒（`CAPABILITY_UNAVAILABLE`，不伪造 receipt）；dismissed/not_shown/error 不变；20/20 自检；两次 `--json` 字节一致（sha256 `13f3775b...`，33701 bytes）。
  - `tests/p4-commercial-acceptance.test.ts` 22 项/650 断言 + Engine AdState/paused/stop 组合与异常隔离；`tests/channel-*` 144 项（含 Mock 与 WeChat 各两套共享契约）；全量测试通过。
  - **证据等级 1**：Mock 渠道 + 假帧调度 + 虚拟时钟 + fake 钩子，非真实浏览器/真实广告 SDK/真机；不包含真实奖励确认 UI/真实音频静音/真实输入硬件。

## 实现修正（2026-12-17）

- `RewardGuard` 的 `server-verified` 分支不再信任调用方自报的 receipt：新增必需注入的 `verifyReceipt(context)` 验签端口；未注入、返回非 `true` 或抛错均 `CAPABILITY_UNAVAILABLE` / `INTERNAL` fail closed，且在任何 token 消费前完成。任意非空字符串不能发放高价值奖励（对齐 AGENTS §19）。
- `@ventogame/channel-wechat` 激励广告在 `await runRewardedConfirm(...)` 挂起期间可发生 `dispose()`：新增 `generation` 计数，await 后重检 disposed/generation，作废挂起流程，避免继续创建/展示广告并泄漏监听器。

## 后果与待办

- P4 两条广告验收（点位全部来自 `services/ads.json`；广告期间主循环挂起恢复）在 Headless 集成层面满足；Mock 与 WeChat 适配器通过同一 `runAdsContractSuite`；WeChat 真实 SDK/真机验证、其他渠道（P5）、真实服务端奖励校验、真实音频静音管理器、真实 UI 仍待做。
- `docs/platform/wechat-minigame.md` 已按镜像更新事实与核验日期；镜像过期后需回官方复核。
