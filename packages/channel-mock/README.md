# @ventogame/channel-mock

Mock 渠道适配器：`AdsService` 的四态结果可脚本化，附最小 `GameplayStateService` 调用记录与可复用的渠道广告契约测试套件。

> 纯 TypeScript，无网络、无真实广告 SDK、无 DOM / Node 运行时依赖、无 wall clock / 随机 / 计时器。
> 仅用于 Headless / 本地开发 / 测试 / AI Agent 验收；**不代表任何真实渠道能力，也不能作为真机或真实变现验收**。

## 职责

- 实现 `@ventogame/platform-services` 的 `AdsService` 接口：`listPlacements()`、`caps`、`preload?`、`showRewarded?`、`showInterstitial?`、`showBanner?`、`hideBanner?`。
- 把广告展示结果建模为 **四态** `viewed` / `dismissed` / `not_shown` / `error`（`AdResult`），绝不压成 `boolean`。
- 校验 `services/ads.json` 形状的配置（与 `specs/ads.schema.json` 规则一致）：点位类型、reward 策略、frequencyCap、重复 id、未知字段；非法配置在构造期抛出 `MockChannelConfigError`（不是静默忽略）。
- 能力诚实：**能力不可用 = 方法在实例上不存在**；默认 `serverVerifiedReward` / `rewardConfirmUi` 不可用，绝不伪造服务端校验。
- 测试脚本：按点位入队展示 / preload / 横幅结果，验证调用顺序、四态、confirm 拒绝、preload 未就绪、横幅句柄等。
- 提供 `MockGameplayStateService`：记录 `loadingStart/Stop`、`gameplayStart/Stop`、`happyTime` 调用顺序与次数，用于断言渠道生命周期上报契约。
- 契约测试套件已迁移到独立测试包 `@ventogame/channel-contract`（`runAdsContractSuite`）；本包仍通过 `@ventogame/channel-mock/contract` 子路径兼容重导出，既有测试 / 消费方可继续使用，新代码请直接使用共享包。

## 非目标

- 不实现任何真实渠道 SDK / 域名锁 / 环境三态 / 渠道账号或登录逻辑（红线 21）。
- 不发起网络请求、不校验真实服务端收据、不发放真实奖励。
- 不定义广告业务策略（频控、生命周期钩子、奖励防重复发放等由上层 / 后续切片负责）。
- 不接入 Engine / 主循环 / 场景切换 / AdState（红线 24；P4 只交付 Mock 渠道 + 契约，不插桩核心循环）。
- 不实现完整 `GameplayStateService` 的渠道语义，只做可断言的“无副作用记录器”。
- 不包含真实渠道名或渠道分支（红线 22）；渠道差异一律由 `Capability` 表达。

## 安装与导入

当前切片未修改根 `tsconfig.json` / 根 `package.json`：本包测试与其它本切片测试通过相对路径导入（`packages/channel-mock/src/index.ts`、`packages/channel-mock/src/contract.ts`）。接入 workspace 消费方时，由协调者统一在根配置 / 依赖声明中加入 `@ventogame/channel-mock`（workspace 依赖）；包自身 `package.json` 仅声明 `@ventogame/platform-services`。

```ts
import { createMockAdsService, createMockGameplayStateService } from '@ventogame/channel-mock';

// 配置形状与 services/ads.json（经 specs/ads.schema.json 解析）一致
const ads = createMockAdsService({
  config: {
    version: 1,
    placements: [
      {
        id: 'battle.revive',
        type: 'rewarded',
        trigger: '战斗失败后复活一次',
        reward: { kind: 'revive', grant: { policy: 'client-acknowledged' } },
      },
      {
        id: 'lobby-banner',
        type: 'banner',
        trigger: '大厅底部常驻',
      },
    ],
  },
  // 可选脚本（也可用 enqueueResult / enqueuePreload / enqueueBannerResult 运行时入队）
  script: {
    show: {
      'battle.revive': [
        { outcome: 'viewed', platformCode: 1000, platformMessage: 'viewed' },
        { outcome: 'dismissed', platformCode: 1001 },
        { outcome: 'not_shown', reason: 'no-fill' },
        {
          outcome: 'error',
          error: { code: 'AD_NOT_READY', message: 'not loaded', hint: 'call preload first' },
        },
      ],
    },
  },
});

const result = await ads.showRewarded!('battle.revive');
// result.outcome === 'viewed' | 'dismissed' | 'not_shown' | 'error'
// 绝不返回 { rewarded: boolean }；也绝不 throw（未知点位 / 非法参数 / 畸形脚本都 resolve 为 error 四态）

const gameplayState = createMockGameplayStateService();
gameplayState.gameplayStart?.(); // 记录到 history，可断言顺序 / 次数
```

## 对外 API

### `createMockAdsService(options)` / `MockAdsService implements AdsService`

- `options.config: MockAdsConfig`（必填）：`{ version?: 1, placements: AdPlacementDeclaration[] }`；构造时深拷贝并冻结。
- `options.caps?: MockAdsCapabilityOverrides`：`rewarded` / `interstitial` / `banner` / `serverVerifiedReward` / `rewardConfirmUi`，支持 `boolean` 或完整 `Capability` 对象。
  - 默认：`rewarded` / `interstitial` / `banner` = `{ status: 'available' }`；
  - 默认：`serverVerifiedReward` = `{ status: 'unavailable', reason: 'REQUIRES_SERVER', ... }`；
  - 默认：`rewardConfirmUi` = `{ status: 'unavailable', reason: 'NOT_SUPPORTED', ... }`。
- `options.script?: MockAdsScript`：初始脚本队列 `{ show?, preload?, banner?, defaultShow?, initiallyNotReady? }`。
- `options.defaultResult?: MockShowScriptStep`：脚本耗尽后的默认展示结果，缺省 `{ outcome: 'not_shown', reason: 'no-fill' }`。
- `options.tokenGenerator?: (placementId: string, sequence: number) => string`：默认 `mock-token-<placementId>-<n>`。
- `options.bannerIdGenerator?: (sequence: number) => string`：默认 `mock-banner-<n>`。

接口能力（`AdsService`）：
- `listPlacements(): readonly AdPlacementDeclaration[]`：返回深拷贝，外部修改不影响内部声明。
- `caps: AdsCapabilities`：冻结对象；能力不可用时对应展示方法**不存在**（`undefined`，可用 `in` / `typeof` 断言）。
- `preload?(placementId)`：仅当 `rewarded` / `interstitial` / `banner` 至少一个可用时存在。
- `showRewarded?(placementId, options?)`、`showInterstitial?(placementId)`：四态结果；未知点位返回 `error: AD_PLACEMENT_UNKNOWN`；点位类型不匹配返回 `error: INVALID_ARGUMENT`。
- `showBanner?(placementId, rect)`、`hideBanner?(handle)`：`ServiceResult<BannerHandle>` / `ServiceResult<void>`；`rect` 校验逻辑像素且 `width/height > 0`；隐藏未知或已隐藏句柄返回 `error: INVALID_ARGUMENT`（非幂等成功）。

测试辅助控制面（不属于 `AdsService` 接口）：
- `enqueueResult(placementId, step | steps[])`、`enqueuePreload(...)`、`enqueueBannerResult(...)`：FIFO 队列，入队深拷贝。
- `setDefaultResult(step)`、`clearScript()`、`pendingScriptCount(placementId, kind?)`。
- `setPlacementReady(placementId, ready)`（未知点位返回 `false`）、`isPlacementReady(placementId)`。
- `history` / `calls`：只读（冻结记录）调用日志副本：`{ seq, method, placementId?, handleId?, outcome?, reason?, ok?, errorCode?, shown, consumedScriptStep, confirmDecision? }`。
- `clearHistory()`：清空日志并重置 `seq`。

### 脚本步骤（`MockShowScriptStep` 等）

- `{ outcome: 'viewed', token?, receipt?, platformCode?, platformMessage? }`
  - `rewarded` + `client-acknowledged` → `reward: { verification: 'client-only', placementId }`；
  - `rewarded` + `server-verification-required` → 默认 `server-required` + 确定性 `token`；
    仅当 `caps.serverVerifiedReward` 可用且步骤显式提供非空 `receipt` 时返回 `server-verified`（**Mock 模拟，非真实服务端校验**）；
  - `interstitial` → `client-only`（无奖励声明）。
- `{ outcome: 'dismissed', platformCode?, platformMessage? }`
- `{ outcome: 'not_shown', reason, platformCode?, platformMessage? }`，`reason` 只能是 `no-fill` / `not-ready` / `frequency-capped` / `startup-blocked` / `placement-disabled` / `confirm-declined` / `unknown`。
- `{ outcome: 'error', error: { code, message?, hint?, details?, platformCode?, platformMessage? }, platformCode?, platformMessage? }`：`code` 必须来自 `SERVICE_ERROR_CODES`；缺失或非法错误码 / 畸形步骤统一 resolve 为 `INVALID_ARGUMENT` 的 `ServiceError`，绝不抛出。
- `preload` 步骤：`{ ok: true } | { ok: false, error }`；失败返回合法 `ServiceError` 并保持未就绪，成功或默认（无脚本）设为就绪。
- `banner` 步骤：`{ ok: true, handleId? } | { ok: false, error }`；显式 `handleId` 必须非空且不得与仍在显示的句柄重复。

### 奖励确认弹窗（`RewardConfirmUi` 控制反转）

- 仅 `showRewarded(placementId, { confirm })`：若传入 `confirm`，在消耗脚本 / 展示**之前**调用，上下文为深拷贝 `{ placementId, reward }`。
- `declined` → `{ outcome: 'not_shown', reason: 'confirm-declined' }`，不展示、不消耗脚本、`history.shown === false`。
- `confirmed` → 继续正常展示流程。
- 回调抛错 → `error: INTERNAL`（`history.confirmDecision === 'threw'`），不消耗脚本，绝不向调用方抛出。
- 返回值非 `confirmed` / `declined` 或 `confirm` 非函数 → `error: INVALID_ARGUMENT`，不消耗脚本。
- 默认 `caps.rewardConfirmUi` 为不可用（Mock 不要求引擎渲染确认 UI），但**显式传入 `confirm` 时仍会调用**；`rewardConfirmUi` 仅作为能力元数据，不得让业务跳过确认调用。

### `createMockGameplayStateService(options?)` / `MockGameplayStateService implements GameplayStateService`

- `caps`：`loading` / `gameplay` / `happyTime`，默认均 `{ status: 'available' }`，可通过 `boolean` 或 `Capability` 覆写；不可用能力对应方法不存在。
- 方法同步 `void`、幂等、不抛错；调用记录于 `history` / `calls`（`{ seq, method }`），提供 `callCount(method?)`、`clearHistory()`。
- 独立于 `AdsService`；本切片不接 Engine / 主循环 / 场景切换。

## 契约测试

共享套件位于独立测试包 `@ventogame/channel-contract`（本包 `@ventogame/channel-mock/contract` 子路径保留兼容重导出；不进入主入口，主入口保持零测试依赖）：

```ts
import { runAdsContractSuite } from '@ventogame/channel-contract';
// 兼容旧导入：import { runAdsContractSuite } from '@ventogame/channel-mock/contract';

runAdsContractSuite({
  describeName: 'my-channel ads 契约',
  config: parsedAdsConfig, // agent-sdk parseAdsConfig 解析 services/ads.json 的结果
  createService: () => createMyAdsService(...),
  driver: {
    scriptShow: (service, placementId, step) => { /* 映射到测试替身 */ },
    scriptPreload: (service, placementId, step) => { /* ... */ },
    scriptBanner: (service, placementId, step) => { /* ... */ },
    setReady: (service, placementId, ready) => { /* ... */ },
    getShowCount: (service, placementId) => 0,
  },
});
```

套件覆盖：
- `listPlacements()` 与配置声明一致、返回副本修改不影响内部；
- `caps` 结构合法，方法存在性与能力一致（`available` → 函数；`unavailable` → 不存在）；
- 展示结果合法四态、无 `rewarded` boolean、reward 与点位策略 / `serverVerifiedReward` 能力一致；未知点位 → `AD_PLACEMENT_UNKNOWN`；点位类型不匹配 → `error`；不 throw；
- confirm 拒绝不消耗脚本 / 不展示、确认继续、抛错 resolve 为 error；
- 脚本化四态按队列顺序、`platformCode`/`platformMessage` 保留、耗尽后仍为合法四态；
- `serverVerifiedReward` 不可用时即使脚本给 `receipt` 也永不返回 `server-verified`；
- preload / 未就绪、脚本化 preload 结果、横幅脚本与隐藏语义。

不提供 `driver` 时，脚本化用例会跳过，但通用不变量仍执行。本切片 `tests/channel-mock-contract.test.ts` 用 `services/ads.json` 形状样本经 agent-sdk `parseAdsConfig` 解析后，分别以默认能力与 `{ banner: false, serverVerifiedReward: true, rewardConfirmUi: true }` 运行两遍套件。

## 证据等级与已知限制

- **证据等级**：纯逻辑 / Fake / 模拟器级。已通过 `bun test` 与 `tsc --noEmit`；**未**在真实渠道 SDK、真实广告位、真实网络或真机上验证；模拟器通过 ≠ 真机通过（红线 9）。
- 无网络、无真实 SDK、无服务端校验：`server-verified` 仅由显式 `caps.serverVerifiedReward` + 脚本 `receipt` 模拟，不得用于判断真实奖励发放资格（红线 19）。
- 不模拟真实频控 / 冷却 / 启动保护 / 平台广告原生渲染暂停 JS；`frequencyCap` 仅作为配置声明校验与保真，本 Mock 不自动拦截（需要脚本 `not_shown` reason `frequency-capped` 模拟）。
- `rewardConfirmUi` 默认不可用仅表达“Mock 不提供 UI”，显式 `confirm` 仍会被调用；真实渠道是否支持确认 UI 以其 `Capability` 为准。
- `format` / 场景引用扫描 / `services-schema` 的其他服务文件未覆盖（见 `docs/adr/ADR-0013` 后置项）。
- 未接入 `AdState` / 奖励防重复 / 输入 / 引擎主循环（由并行切片负责）；未修改根配置、根依赖与文档/ADR。

## 架构红线映射

| 约束 | 本包做法 |
|---|---|
| 红线 18：广告结果不得压成 boolean | 所有展示方法返回 `AdResult` 四态 `viewed`/`dismissed`/`not_shown`/`error`；测试显式断言无 `rewarded: boolean` |
| 红线 19：无服务端校验不得发高价值奖励 | 默认 `serverVerifiedReward` 不可用；脚本 `receipt` 在能力不可用时仍返回 `server-required` token，绝不伪造 `server-verified`；文档明确 Mock 不代表真实发放资格 |
| 红线 20：生命周期语义不塞进广告服务 | `MockGameplayStateService` 独立于 `MockAdsService`；`AdsService` 无 `gameplayStart/Stop` / `loadingStart/Stop` / `happytime` |
| 红线 21：渠道专属逻辑留在 Channel Adapter | 本包即 Mock 渠道适配器；未知点位 / 类型错误 / 能力缺失在适配器内归一为 `ServiceError` 与 `not_shown`，不漏到业务 |
| 红线 22：业务 / 渲染器不出现渠道名 | 本包源码 / package.json / README 不含真实渠道名；渠道差异只经 `Capability` 表达；静态边界测试校验 |
| 红线 14：不伪造能力 | 能力不可用 = 方法不存在；默认 `serverVerifiedReward` / `rewardConfirmUi` 如实为 `unavailable` 并附 `reason`；无真实 SDK / 网络 |
| ADR-0012：商业化按发行渠道划分 | Mock 渠道适配器只实现 `AdsService` / 最小 `GameplayStateService` 的渠道侧语义；不按运行平台分支 |
| ADR-0013：P0–P3 只落接口，P4 才落 Mock / 渠道实现 | 本包仅 Mock 渠道（无真实 SDK、无真实渠道名）；不接入主循环 / 场景切换 / AdState；真实渠道与引擎插桩留待后续切片 |
