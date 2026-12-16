# @ventogame/channel-wechat

微信小游戏流量主渠道适配器：以**注入式 SDK 边界**实现 `@ventogame/platform-services` 的
`AdsService`（四态结果 `viewed` / `dismissed` / `not_shown` / `error`）。

> 纯 TypeScript；仅依赖 `@ventogame/platform-services`；无 DOM / Node / 全局 `wx` / 全局 `tt` /
> `window` / `document` / 计时器 / 随机 / wall clock / 网络。
> SDK 由调用方通过 `options.sdk` 显式注入；测试注入伪造 SDK（证据等级 1：伪造 SDK / 逻辑级，
> **未**在微信开发者工具真机、真实广告位、真实流量主 SDK 上验证；模拟器 / 伪造 SDK 通过 ≠ 真机通过，红线 9）。

## 职责

- 实现 `AdsService`：`caps`、`listPlacements()`、`preload?`、`showRewarded?`、
  `showInterstitial?`、`showBanner?`、`hideBanner?`，所有服务方法**绝不 throw**；
- 渠道专属逻辑（全局单例缓存、官方 `show().catch(() => load().then(() => show()))` 重试、
  平台错误码映射、监听器生命周期、横幅 `onResize`、`dispose()`）全部收敛在本适配器；
- 能力如实：SDK 缺少某工厂函数 → 对应类型 `unavailable` 且对应方法不存在；
  `serverVerifiedReward` / `rewardConfirmUi` 如实声明为 `unavailable`；
- 高价值奖励（`server-verification-required`）只返回 `server-required` + `token`
  （由注入的 `tokenProvider` 签发，交业务服务端校验），**永不返回 `server-verified`**（红线 19）；
- 广告四态绝不压成 boolean（红线 18）；生命周期语义不进入广告服务（红线 20）；
- 不修改 / 不依赖业务、Engine、Core、Agent SDK、渲染器；渠道差异只通过 `AdsService` /
  `Capability` 向业务表达（红线 22）。

## 非目标

- 不直接访问全局 `wx` / `tt`：源码不出现 `wx.create*` 或 `globalThis.wx`，全部通过注入的
  `WeChatAdSdk` 结构接口调用；
- 不读取 `services/ads.json` 文件、不依赖文件系统；`config` 由调用方传入解析后的
  `AdPlacementDeclaration[]`；
- 不把平台广告位 ID 塞进通用 `services/ads.json` Schema：由 `options.adUnitIds` 显式映射；
- 不实现服务端校验、不签发 / 验证服务端回执、不调用
  `RewardedVideoAd.setServerSideVerificationData`（需要业务 userId / reward 业务语义，且该 API
  只是向开发者服务端透传自定义字段，客户端仍拿不到校验回执）；
- 不实现业务频次风控（`frequencyCap` 仅作为声明保真；平台侧频次拦截映射为 `not_shown`）；
- 不实现超时（无 `setTimeout` / wall clock）：平台既不 `onClose` 也不 `onError` 时 Promise
  保持 pending，这是平台行为而非引擎伪造；
- 不接入 Engine 主循环 / 场景切换 / AdState（红线 24）；不实现 `GameplayStateService`；
- 不覆盖 `wx.createCustomAd`（原生模板广告）等其它广告形态；`createBannerAd` 在基础库 3.5.5+
  官方标注"停止维护，建议使用 `wx.createCustomAd`"（见下方平台事实与已知限制）。

## 安装与导入

当前切片不修改根 `tsconfig.json` / 根 `package.json`：测试通过相对路径导入
（`packages/channel-wechat/src/index.ts`）；接入 workspace 消费方时由协调者补充根 paths /
workspace dependency。

```ts
import { createWeChatAdsService, type WeChatAdSdk } from '@ventogame/channel-wechat';

// 由平台装配层把真实 wx 的广告子集适配成 WeChatAdSdk（本适配器不碰全局 wx）
const sdk: WeChatAdSdk = {
  createRewardedVideoAd: (options) => wx.createRewardedVideoAd(options),
  createInterstitialAd: (options) => wx.createInterstitialAd(options),
  createBannerAd: (options) => wx.createBannerAd(options),
};

const ads = createWeChatAdsService({
  sdk,
  config: parsedAdsJson, // { version: 1, placements: AdPlacementDeclaration[] }
  adUnitIds: {
    'battle.revive': 'adunit-xxxxxxxx',
    'shop-bonus': 'adunit-yyyyyyyy',
    'stage-clear-interstitial': 'adunit-zzzzzzzz',
    'lobby-banner': 'adunit-bbbbbbbb',
  },
  tokenProvider: (placementId) => issueServerTicket(placementId), // server-verification-required 点位必填
});

const result = await ads.showRewarded!('battle.revive');
// result.outcome === 'viewed' | 'dismissed' | 'not_shown' | 'error'

// 资源释放（不属于 AdsService；幂等）
ads.dispose();
```

## SDK 注入边界（`WeChatAdSdk`）

源码只调用注入的 `sdk` 对象。结构接口（详见 `src/types.ts`）：

- `createRewardedVideoAd?({ adUnitId, multiton?, disableFallbackSharePage? })` → `WeChatRewardedVideoAd`
  - 方法：`show(): Promise<void>`、`load(): Promise<void>`、`onClose(listener)`、`onError(listener)`、
    `offClose?`、`offError?`、`destroy?()`、`onLoad?` / `offLoad?`、`setServerSideVerificationData?`
  - 小游戏端为**全局单例**（同 `adUnitId` 复用同一实例，`multiton` 默认 false）；适配器省略
    `multiton`、按 `adUnitId` 缓存实例、只注册一次持久监听；
- `createInterstitialAd?({ adUnitId })` → `WeChatInterstitialAd`
  - 方法：`show(): Promise<void>`、`load?(): Promise<void>`（2.8.0+）、`onError(listener)`、
    `offError?`、`onLoad?`/`onClose?`/`offLoad?`/`offClose?`、`destroy?()`
  - **官方 API 参考只接受 `adUnitId`**，每次调用返回**全新实例**（不是单例；镜像中**没有**
    `isRewarded` / `rewardLabel` / `rewardAmount` 参数）。适配器按 `adUnitId` 缓存一个实例用于
    `preload`/`show`，`dispose()` 销毁；
- `createBannerAd?({ adUnitId, style: { left, top, width, height } })` → `WeChatBannerAd`
  - 方法：`show(): Promise<void>`、`hide()`、`destroy()`、`onResize(listener)`、`offResize?`、
    `onError(listener)`、`offError?`、`onLoad?` / `offLoad?`
  - 每次调用返回**全新实例**；适配器每次 `showBanner` 创建新实例、`hideBanner` 时
    `hide()` + 解绑监听 + `destroy()`；
- 工厂函数均为可选：缺失某工厂 → 对应 `caps.<type>` 为
  `{ status: 'unavailable', reason: 'NOT_SUPPORTED', detail: ... }`，且对应展示方法在实例上
  **不存在**（`undefined`）。

## 构造选项与校验（`createWeChatAdsService(options)`）

构造期配置错误抛 `WeChatChannelConfigError`（`code: 'INVALID_ARGUMENT'`、`issues: { path, message, hint? }[]`）；
服务方法本身不 throw。

- `sdk: WeChatAdSdk`（必填）：只允许三个工厂方法 key；存在时必须为函数；
- `config: { $schema?, version?: 1, placements: AdPlacementDeclaration[] }`（必填）：校验规则与
  `specs/ads.schema.json` + agent-sdk 跨字段规则一致（点位 id 唯一 / 命名、rewarded 必填 reward、
  interstitial / banner 不得声明 reward、frequencyCap 非负整数且至少一个字段、未知字段拒绝）；
- `adUnitIds: Record<placementId, adUnitId>`（必填，严格）：
  - 必须覆盖 `config.placements` 中的**全部**点位（非空、非纯空白字符串）；
  - 不允许未知 key（点位未声明）；
  - 不允许两个点位映射到同一个 `adUnitId`（激励视频全局单例，重复映射会产生实例 / 回调歧义）；
- `tokenProvider?: (placementId: string) => string`：配置中存在任意
  `server-verification-required` 点位时**必填**（构造期早失败）；运行时返回非空字符串（`trim`
  后非空）；抛错 / 非字符串 / 空字符串 → `error: AD_REWARD_UNVERIFIED`，不伪造 token / 奖励；
- `bannerStyle?: { left?, top?, width?, height? }`：可选样式覆盖（与 `showBanner` 的 `rect` 合并，
  覆盖字段优先）；数字有限，`width` / `height` > 0；
- `bannerIdGenerator?: (sequence: number) => string`：确定性句柄生成器，缺省 `wx-banner-<n>`。

## 能力（`caps`）

| 能力 | 取值 | 说明 |
|---|---|---|
| `rewarded` | SDK 有 `createRewardedVideoAd` 函数 → `available`；否则 `unavailable + NOT_SUPPORTED` | 缺失时 `showRewarded` 不存在 |
| `interstitial` | SDK 有 `createInterstitialAd` 函数 → `available`；否则 `unavailable + NOT_SUPPORTED` | 缺失时 `showInterstitial` 不存在 |
| `banner` | SDK 有 `createBannerAd` 函数 → `available`；否则 `unavailable + NOT_SUPPORTED` | 缺失时 `showBanner` / `hideBanner` 不存在 |
| `serverVerifiedReward` | 恒为 `unavailable + REQUIRES_SERVER` | 微信小游戏只有客户端 `onClose(res.isEnded)` 回调；`setServerSideVerificationData`（基础库 3.10.3+）只是向开发者服务端透传自定义字段，客户端拿不到服务端校验回执。**永不返回 `server-verified`** |
| `rewardConfirmUi` | 恒为 `unavailable + NOT_SUPPORTED` | 微信广告组件由平台原生渲染，不要求引擎自绘确认 UI；但若业务显式传入 `options.confirm`，适配器仍尊重控制反转（`declined` → `not_shown + confirm-declined` 且不展示广告；抛错 → `error: INTERNAL`） |

`preload?` 仅当 `rewarded` 或 `interstitial` 至少一个可用时存在（`BannerAd` 没有 `load()`，
`preload(bannerPlacementId)` 返回 `INVALID_ARGUMENT`）。

`caps` 与 `listPlacements()` 结果均深拷贝 / 冻结内部声明：修改 `listPlacements()` 返回值不影响内部状态。

## 方法与结果映射

### `showRewarded(placementId, options?)`

1. 参数校验：非字符串 / 空串 → `error: INVALID_ARGUMENT`；未知点位 → `error: AD_PLACEMENT_UNKNOWN`；
   非 rewarded 类型 → `error: INVALID_ARGUMENT`；
2. 并发：同一广告单元已有 pending → `error: AD_NOT_READY`（不重复注册监听）；
3. `options.confirm`（若提供）：在创建 / 展示广告前调用：
   - `declined` → `{ outcome: 'not_shown', reason: 'confirm-declined' }`，不调用 SDK；
   - 抛错 → `error: INTERNAL`，不调用 SDK；非法返回值 / 非函数 / options 非对象 → `error: INVALID_ARGUMENT`；
4. 获取 / 创建按 `adUnitId` 缓存的全局单例，注册一次持久 `onClose` / `onError`；
5. `ad.show()`：
   - resolve → 等待 `onClose(res)`；
   - reject → 按官方推荐模式尝试一次 `ad.load()` 再 `ad.show()`；再次失败 → 映射错误（见下表）；
   - 同步 throw → 归一为 `error: PLATFORM_ERROR`（绝不向调用方 throw）；
6. `onClose(res)`：
   - `res?.isEnded === true` → `viewed`：
     - `client-acknowledged` → `reward: { verification: 'client-only', placementId }`；
     - `server-verification-required` → `reward: { verification: 'server-required', placementId, token }`
       （`token` 来自 `tokenProvider`；失败 → `error: AD_REWARD_UNVERIFIED`）；
     - **永不** `server-verified`；
   - `isEnded === false` 或 `res === undefined` → `dismissed`（无 `reward`）；
     - 注：镜像文档说明基础库 < 2.1.0 的 `onClose` 无参数且"可以认为用户已经看完了"；
       本适配器出于红线 19 保守处理，只认 `res?.isEnded === true`，其余一律 `dismissed`；
   - 展示期间（`show()` 已 resolve）收到 `onError` → 按错误映射返回 `not_shown` / `error` 并清空 pending。

### `showInterstitial(placementId)`

1. 校验同前（类型不匹配 → `error: INVALID_ARGUMENT`）；并发同一广告单元 → `error: AD_NOT_READY`；
2. 获取 / 创建按 `adUnitId` 缓存的插屏实例，调用 `show()`：
   - resolve → `{ outcome: 'viewed', placementId, reward: { verification: 'client-only', placementId } }`。
     插屏没有奖励声明（通用 Schema 不允许），`client-only` 不产生任何奖励语义；
     官方 `InterstitialAd.onClose` 回调没有结果参数，无法区分是否完整观看，因此适配器在
     `show()` resolve（广告已显示）时返回，**不等待** `onClose`；
   - reject → 见错误映射表；同步 throw → 归一为 error 结果。

### `showBanner(placementId, rect)` / `hideBanner(handle)`

- 校验：类型不匹配 / 空串 → `INVALID_ARGUMENT`；未知点位 → `AD_PLACEMENT_UNKNOWN`；
  `rect` 需 `x/y` 有限数字、`width/height > 0` 有限数字，否则 `INVALID_ARGUMENT`；
- `showBanner` 每次调用 `createBannerAd({ adUnitId, style })`（新实例；`style` 由 `rect` 与
  `bannerStyle` 覆盖合并），注册 `onResize`（记录实际尺寸，可用 `getBannerActualSize(handleId)` 查询）
  与 `onError`，等待 `show()` resolve；
  - 成功 → `{ ok: true, value: { id } }`（`handle` 仅含 `id`，不泄平台对象；缺省 `wx-banner-<n>`，确定性递增）；
  - 失败 → `{ ok: false, error }`，并解绑监听 + `destroy()`；
- `hideBanner(handle)`：未知 / 已隐藏 / 非法句柄 → `INVALID_ARGUMENT`（非幂等成功）；
  成功 → 调用 `hide()`、解绑 `onResize`/`onError`、`destroy()`，返回 `{ ok: true, value: undefined }`；
  `hide()` 抛错仍会完成清理并返回 `{ ok: false, error: PLATFORM_ERROR }`。

### `preload(placementId)`

- 未知点位 → `AD_PLACEMENT_UNKNOWN`；空串 → `INVALID_ARGUMENT`；
- `banner` 点位 → `INVALID_ARGUMENT`（Banner 无 `load()`，创建即拉取）；
- `rewarded`：调用缓存实例 `load()`；`interstitial`：调用实例 `load()`（缺失 → `CAPABILITY_UNAVAILABLE`）；
- 能力不可用 → `CAPABILITY_UNAVAILABLE`；失败映射见下表（1004 → `AD_NOT_READY` 并保留 `platformCode: 1004`）。

### `listPlacements()`

返回配置声明的深拷贝（顺序 / 字段与 `config.placements` 一致）；修改返回值不影响内部状态。

### `dispose()`（非 `AdsService` 接口）

幂等清理：对 pending 激励视频 resolve `error: CHANNEL_DISABLED`；对缓存实例调用
`offClose` / `offError` / `destroy`；对活动横幅 `hide()` + 解绑监听 + `destroy()`；清空缓存。
`dispose()` 后所有服务方法返回 `error: CHANNEL_DISABLED`，不再调用 SDK。
若插屏 `show()` Promise 在 `dispose()` 时仍 pending，则在其 settle 后返回
`error: CHANNEL_DISABLED`（不伪造超时取消）。

## 错误码映射（保留 `platformCode` / `platformMessage`）

错误对象的 `platformCode` / `platformMessage` 同时保留在顶层 `AdResult` 与 `error: ServiceError` 内。

| 平台 `errCode` | 来源 | 映射 |
|---|---|---|
| 1004 | `RewardedVideoAd.onError` / `InterstitialAd.onError` / `BannerAd.onError` / `show()` reject（"无合适的广告"） | 激励视频 / 插屏展示 → `not_shown + no-fill`（保留 1004）；`preload` / `showBanner`（`ServiceResult` 无 `not_shown`）→ `error: AD_NOT_READY`（保留 1004） |
| 1002 / 1005 / 1006 / 1007 / 1008 | 各 `onError`（广告单元无效 / 审核中 / 被驳回 / 被封禁 / 已关闭） | `error: PLATFORM_REJECTED` |
| 1000 / 1001 / 1003 / 其它未知码 | 各 `onError`（后端失败 / 参数错误 / 内部错误） | `error: PLATFORM_ERROR` |
| 2001 | `InterstitialAd.show()` reject（"小程序启动一定时间内不允许展示插屏广告"） | `not_shown + startup-blocked`（保留 2001） |
| 2002 / 2003 | `InterstitialAd.show()` reject（间隔不足 / 正在播放其它广告） | `not_shown + frequency-capped`（保留 2002/2003） |
| 2004 / 2005 | `InterstitialAd.show()` reject（渲染失败 / 调用异常） | `error: PLATFORM_ERROR` |
| 无 `errCode` / 同步 throw | SDK 异常 | `error: PLATFORM_ERROR`（`platformMessage` 取错误信息） |

`not_shown` 走结果通道（不是错误）；`confirmed` 之外的 `confirm` 异常 / 非法值 → `error`。
`AD_PLACEMENT_UNKNOWN` / `INVALID_ARGUMENT` / `CAPABILITY_UNAVAILABLE` / `AD_NOT_READY`（并发） /
`AD_REWARD_UNVERIFIED` / `CHANNEL_DISABLED` 均在适配器内生成合法 `ServiceError`。

**与 `docs/platform/wechat-minigame.md` §9.1 的差异（待主文档按官方站点复核更新）**：

| 平台事实 | `docs/platform/wechat-minigame.md` §9.1 现状 | 本地镜像（`docs/vendor/wechat-minigame/`，抓取 2026-12-15） |
|---|---|---|
| 插屏创建参数与单例语义 | `createInterstitialAd({ adUnitId, isRewarded, rewardLabel, rewardAmount })`；"普通插屏与激励插屏是两个独立单例" | `minigame/dev/api/ad/wx.createInterstitialAd.md`：仅 `adUnitId`；每次调用返回**全新实例**；镜像中未出现 `isRewarded`/`rewardLabel`/`rewardAmount` |
| 插屏启动期拦截错误码 | "errCode 1004" | `minigame/dev/api/ad/InterstitialAd.show.md`：2001 = 小游戏启动一定时间内不允许展示插屏广告；1004 出现在 `*Ad.onError.md`（无合适的广告），不是 2001 |
| 激励错误码 1004 | 文档未列细节 | `RewardedVideoAd.onError.md`：1004 = 无合适的广告（正常情形）；基础库 3.7.7+ 有 1004 兜底分享页（`rewarded-video-ad.md`：此时 `onError` 不触发、`onLoad` 带 `{ useFallbackSharePage: true }`） |

适配器实现以本地镜像 API 参考为准；本 README 与测试记录均标注待回官方站点复核。

## 监听器与实例生命周期

- 激励视频：每个 `adUnitId` 创建一次实例，创建时注册**一次**持久 `onClose` / `onError`，
  用 `slot.pending` 分发当前展示；多次展示不会累积监听器；`dispose()` 用同一 handler 引用调用
  `offClose` / `offError` 后 `destroy()`；
- 插屏：每个 `adUnitId` 缓存一次实例并注册一次 `onError`（记录最近错误作为 reject 兜底信息），
  `dispose()` 调用 `offError` / `destroy()`；
- 横幅：每次 `showBanner` 一个实例；`hideBanner` / 展示失败 / `dispose()` 都会解绑
  `onResize` / `onError` 并 `destroy()`（官方推荐：废弃 `BannerAd` 必须 `destroy()` 释放监听器，
  否则积累会产生性能问题）；
- 并发：同一 `adUnitId` 激励视频 / 插屏同时只允许一个展示流程，第二个调用返回
  `error: AD_NOT_READY`；不同 `adUnitId` 可并发（各自独立 pending）；
- 跨展示顺序：`onClose` / `onError` 到达时清空 pending；后续展示重新设置 pending；旧事件的
  迟到回调在无 pending 时被忽略。

## 契约测试

使用独立测试包 `@ventogame/channel-contract` 的同一套 `runAdsContractSuite`（见
`tests/channel-wechat.test.ts`），通过伪造 SDK 驱动实现 `AdsContractDriver`：

- 通用不变量与 Mock 完全相同（listPlacements / caps / 四态结构 / 不 throw / 未知点位 /
  类型不匹配 / 非法参数不展示 / reward 策略 / confirm 控制反转 / platformCode 保留）；
- 脚本化 `support` 如实声明微信平台语义边界：
  - `scriptedOutcomes.interstitial = ['viewed', 'not_shown', 'error']`：插屏无 `isEnded`，
    平台无法区分 `dismissed`；
  - `platformFieldOutcomes`：成功 `onClose` 无平台码，仅 `not_shown` / `error` 注入
    `platformCode` / `platformMessage`；通过 `expectedPlatformFields` 断言原生码
    （1004 / 1003 / 2001 / 2004）；
  - `preloadNotReadyFlow: false`：微信没有文档化的"未就绪"独立回调/错误码，适配器遵循官方
    「show reject → load → show」重试模式；该流程由微信专属测试覆盖；
  - `scriptedErrorPassThrough: false`：真实渠道按平台错误码映射，不透传脚本 message/hint，
    但必须保留 `platformCode` / `platformMessage` 与合法 `ServiceError.code`；
- 额外运行一套 SDK 缺少 `createBannerAd` 的契约：验证 `banner` 能力 `unavailable` 且
  `showBanner` / `hideBanner` 不存在。

微信专属测试（`tests/channel-wechat.test.ts`）覆盖：构造校验（config / adUnitIds / tokenProvider /
bannerStyle / sdk）、全局单例缓存与监听器只注册一次、四态与 `isEnded` 保守判定、show reject →
load+show 重试、错误码映射与 `platformCode`/`platformMessage` 保留、confirm、server-required token
与 tokenProvider 失败、并发 `AD_NOT_READY`、插屏 2001/2002/2003/2004/2005 与只传 `adUnitId`、
横幅创建/实际尺寸/隐藏销毁、preload、`dispose()` 与幂等；`tests/channel-wechat-boundary.test.ts`
静态检查依赖 / 导入 / 禁止 API / 无全局 `wx`。

## 平台事实来源与核验日期

- 本地官方文档镜像：`docs/vendor/wechat-minigame/`（`_manifest.json` 抓取时间
  **2026-12-15T03:15:18.570Z**，共 1849 页；读取核验日期 2026-12-16）：
  - `minigame/dev/guide/open-ability/ad/rewarded-video-ad.md`
  - `minigame/dev/guide/open-ability/ad/banner-ad.md`
  - `minigame/dev/guide/open-ability/ad/interstitialAd-ad.md`
  - `minigame/dev/api/ad/wx.createRewardedVideoAd.md` / `wx.createBannerAd.md` / `wx.createInterstitialAd.md`
  - `minigame/dev/api/ad/RewardedVideoAd.{show,load,onClose,onError,offClose,offError,destroy,setServerSideVerificationData}.md`
  - `minigame/dev/api/ad/InterstitialAd.{show,load,onClose,onError,offClose,offError,destroy}.md`
  - `minigame/dev/api/ad/BannerAd.{show,hide,destroy,onResize,onError,offError}.md`
  - `minigame/dev/guide/security/antiadcheat.md`
- 项目既有结论：`docs/platform/wechat-minigame.md` §9.1 / §12（其中插屏参数与 1004 两处与镜像
  不一致，见上表；**待回官方站点复核后由协调者更新文档**）。
- 核验范围：以上 API 签名 / 错误码表 / 单例与实例语义来自镜像快照；**未**联网复核官方站点
  （镜像会过期）；广告每日次数、竞价 / 分层、真实错误码全集、广告期间 JS 暂停与恢复行为未逐项
  重新核验。

## 证据等级与已知限制

- **证据等级 1（伪造 SDK / 纯逻辑）**：`bun test` + `tsc --noEmit` 通过；**未**在微信开发者工具 /
  真机 / 真实广告位 / 真实流量主 SDK 上运行；**未**验证真实 `isEnded` 行为、真实 1004/2001 错误、
  真实广告展示期间主循环暂停与恢复、真实每日频次限制。
- 无超时：不引入计时器 / wall clock；平台既不 `onClose` 也不 `onError` 时 Promise 保持 pending。
- `res === undefined` 保守判 `dismissed`（与官方对 <2.1.0 的说明不同，出于红线 19 选择不发放奖励）。
- 插屏 `show()` resolve 即返回 `viewed`，不等待 `onClose`；`dismissed` 对插屏不可达。
- 激励视频 `onError` 的 1004 兜底分享页（基础库 3.7.7+）未做专门处理（`onLoad` 带
  `useFallbackSharePage` 时不会触发 `onError`）；如需支持应另立切片调用 `onLoad` 并根据业务决定结果。
- `createBannerAd` 在基础库 3.5.5+ 官方标注停止维护，建议 `wx.createCustomAd`；本适配器按现有
  `AdsService` 横幅契约实现 `createBannerAd`，未接 `CustomAd`。
- 未接 `RewardedVideoAd.setServerSideVerificationData`（需业务身份与奖励语义，且不是客户端校验）。
- 未实现业务频次风控（`frequencyCap` 声明校验但不拦截）；未接入 Engine / AdState / 主循环。
- 未修改根配置 / 文档 / ADR；根 `tsconfig.json` 与 `package.json` 需由协调者补充新包路径 / 依赖。

## 架构红线映射

| 约束 | 本包做法 |
|---|---|
| 红线 14：不伪造能力 | SDK 工厂缺失 → cap `unavailable` + 方法不存在；`serverVerifiedReward` / `rewardConfirmUi` 如实 `unavailable`；不伪造 token / receipt |
| 红线 17：商业化按渠道划分 | 本包即微信渠道适配器；按 `Channel` 而非运行平台划分 |
| 红线 18：广告四态不得压 boolean | `AdResult` 四态判别联合；顶层无 boolean；`dismissed`/`not_shown` 不带 `reward` |
| 红线 19：无服务端校验不得发高价值奖励 | `serverVerifiedReward` 恒不可用；`server-verification-required` 只发 `server-required` + `tokenProvider` token；失败返回 `AD_REWARD_UNVERIFIED`；永不 `server-verified` |
| 红线 20：生命周期不塞进广告服务 | 只实现 `AdsService`；无 `gameplayStart/Stop` / `loadingStart/Stop` / `happytime` |
| 红线 21：渠道专属逻辑留在 Channel Adapter | 单例缓存、重试、错误码映射、监听器、横幅销毁全部在本包内消化 |
| 红线 22：业务 / 渲染器不出现渠道名 | 渠道名只出现在本适配器包 / README / 测试；`caps` detail 文案保持渠道中性 |
| 红线 9：模拟器 ≠ 真机 | README / 测试明确证据等级 1，伪造 SDK 通过不等于真机通过 |
| ADR-0012 / ADR-0013 | 渠道适配器注入业务；不修改 Engine / 主循环 / 场景切换 / AdState |
