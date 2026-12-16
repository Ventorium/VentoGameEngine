# @ventogame/channel-contract

渠道广告共享契约测试包：`runAdsContractSuite` 及四态 / Capability / ServiceError 断言辅助，
Mock 渠道与真实渠道适配器运行同一组不变量。

> **仅用于测试 / 验收（依赖 `bun:test`），不进入运行包。**
> 依赖方向：仅 `@ventogame/platform-services`（类型契约）+ `bun:test`（测试工具）；
> 不含 engine / core / DOM / Node / 随机 / wall clock / 计时器 / 网络。

## 职责

- 提供 `runAdsContractSuite(options)`：注册一组 `bun:test` 用例，对任意 `AdsService` 实现
  验证广告渠道契约；
- 导出类型与断言函数：`AdsContractDriver`、`AdsContractShowStep`、`AdsContractPreloadStep`、
  `AdsContractBannerStep`、`AdsContractDriverSupport`、`assertValidAdResult`、
  `assertValidVoidResult`、`assertValidBannerResult`、`assertValidServiceError`、
  `assertValidCapability`；
- 通过可选的脚本化 `driver` 驱动四态（viewed / dismissed / not_shown / error）、confirm、
  preload、横幅脚本；真实渠道用伪造 SDK 实现同一脚本语义。

## 非目标

- 不是运行时依赖，不提供任何 `AdsService` 实现；
- 不启动真实 SDK / 网络 / 广告位 / 真机；不证明任何渠道的真实变现能力；
- 不替代渠道专属测试（错误码映射、监听器清理、SDK 边界等由对应适配器测试覆盖）。

## 安装与导入

当前切片不修改根 `tsconfig.json` / 根 `package.json`；包内测试通过相对路径导入
`packages/channel-contract/src/index.ts`。接入 workspace 消费方时由协调者在根配置补充
`@ventogame/channel-contract` 路径 / dependency。

```ts
import { runAdsContractSuite } from '@ventogame/channel-contract';
// 或子路径
import { runAdsContractSuite } from '@ventogame/channel-contract/contract';

runAdsContractSuite({
  describeName: 'my-channel ads 契约',
  config: parsedAdsConfig, // services/ads.json 经 specs/ads.schema.json 解析的结果
  createService: () => createMyAdsService(...),
  driver: {
    reset: () => { /* 重置伪造 SDK / 脚本 */ },
    scriptShow: (service, placementId, step) => { /* 驱动伪造 SDK 下一次展示行为 */ },
    scriptPreload: (service, placementId, step) => { /* ... */ },
    scriptBanner: (service, placementId, step) => { /* ... */ },
    setReady: (service, placementId, ready) => { /* ... */ },
    getShowCount: (service, placementId) => { /* 统计实际展示次数 */ },
    // 可选：真实平台回调无法表达的语义声明（不会跳过通用不变量）
    support: {
      scriptedOutcomes: { interstitial: ['viewed', 'not_shown', 'error'] },
      platformFieldOutcomes: { rewarded: ['not_shown', 'error'], interstitial: ['not_shown', 'error'] },
      preloadNotReadyFlow: false,
      scriptedErrorPassThrough: false,
    },
    // 可选：原生平台码与脚本码不同时声明实际应保留的平台字段
    expectedPlatformFields: (service, placementId, step) => undefined,
  },
});
```

## 契约覆盖

无论是否提供 `driver`，以下通用不变量都会执行：

1. `listPlacements()` 与 `config.placements` 完全一致（顺序 / 字段），返回数组 / 对象可被篡改但不影响内部状态；
2. `caps` 五个条目（`rewarded` / `interstitial` / `banner` / `serverVerifiedReward` /
   `rewardConfirmUi`）结构合法；方法存在性与能力一致：`available` 必须是函数，
   `unavailable` 必须为 `undefined`；
3. 每个可用展示方法永不 throw，结果始终是合法四态 / `ServiceResult`；
   四态结构为判别联合：`viewed` 必带 `reward`，`dismissed` / `not_shown` 不得带 `reward`，
   `not_shown` 只允许合法 `reason`，`error` 必须含合法 `ServiceError.code`（来自
   `SERVICE_ERROR_CODES` 且 `service === 'ads'`）；顶层不得出现任何 boolean 字段
   （红线 18：不得压成 boolean）；
4. 未知点位 → `AD_PLACEMENT_UNKNOWN`；点位类型不匹配 / 空字符串 / 非字符串 / 非法矩形 /
   非法句柄 → `INVALID_ARGUMENT`；非法点位不得展示（`getShowCount` 不变）、不得发 reward；
5. reward grant 策略与点位声明一致：
   - `client-acknowledged` → `client-only`；
   - `server-verification-required` → 若 `caps.serverVerifiedReward` 不可用，只能返回
     `server-required` 且带非空 `token`；绝不返回 `server-verified`；
   - `server-verified` 仅在 `caps.serverVerifiedReward` 可用且点位为
     `server-verification-required` 时允许；
   - 非 rewarded 点位（插屏）的 `viewed.reward` 只能是 `client-only`；
6. confirm 控制反转（若提供 `options.confirm`）：`declined` → `not_shown + confirm-declined`
   且不展示、不消耗脚本；`confirmed` 继续；抛错 → 合法 `error` 四态、绝不 throw；
   `caps.rewardConfirmUi` 不可用不代表可以忽略 `confirm` 回调；
7. `platformCode` / `platformMessage` 若提供必须保留（顶层与 `error` 内均校验）。

提供 `driver` 时额外验证：

- 脚本化四态按 FIFO 顺序返回，`platformCode` / `platformMessage` 保留（可按 `support` 缩小可表达范围），
  脚本耗尽后仍返回合法四态；
- `serverVerifiedReward` 不可用时即使脚本提供 `receipt` 也绝不返回 `server-verified`；
- preload 未就绪 → `not_shown + not-ready` 且不消耗脚本；preload 后恢复（可按
  `support.preloadNotReadyFlow: false` 声明平台不区分未就绪）；
- 脚本化 preload 成功 / 失败；横幅脚本成功 / 失败与隐藏语义。

`packages/channel-mock/src/contract.ts` 保留 `@ventogame/channel-mock/contract` 子路径兼容重导出。

## 证据等级与限制

- **证据等级**：测试工具级。套件本身通过 Mock 与真实渠道的伪造 SDK 运行验证；
  `tests/channel-contract.test.ts` 对断言函数做正反例自检（违反契约的结果会被拒）。
- 真实渠道平台回调无法表达的语义需在 `driver.support` 中诚实声明（例如插屏关闭回调无
  `isEnded`，无法区分 viewed / dismissed）；**不得**用它跳过通用不变量。
- 不模拟真实广告位、频次、服务端校验、广告原生渲染暂停 JS；模拟器 / 伪造 SDK 通过 ≠ 真机通过。
- 未修改根配置 / 文档 / ADR。
