# 08 — 平台服务（Platform Services）

> 状态：已生效 ｜ 更新日期：2026-12-15
> 对应决策：[ADR-0009](../adr/0009-platform-services-layer.md)、[ADR-0012](../adr/0012-distribution-channel.md)、**[ADR-0013](../adr/0013-commercialization-interface-only.md)**
> 关联：[02-platform-adapter.md](02-platform-adapter.md)、[04-asset-lifecycle.md](04-asset-lifecycle.md)、[platform/](../platform/)、[platform/web-advertising.md](../platform/web-advertising.md)

## 0. 当前实施阶段：只落接口，不落实现

> **本层在 P0–P3 只交付 TypeScript 接口 + Capability 类型 + 统一错误码，不实现任何渠道适配器。**
> 实现推迟到 P4（第一个真实渠道）与 P5（按项目声明的 `targets` 逐个实现）。见 [ADR-0013](../adr/0013-commercialization-interface-only.md)。

具体含义：

| 现在做 | 现在不做 |
|---|---|
| `AdsService` / `AccountService` / `CommerceService` / `UpdateService` / `ComplianceService` / `SocialService` / `AnalyticsService` / `GameplayStateService` 的**类型定义** | 任何渠道适配器（微信 / 抖音 / AdSense / Poki / CrazyGames / 国内聚合…） |
| `ServiceCapabilities` 类型与统一错误码表 | `mock` 渠道（推迟至 P4，与第一个真实渠道共用契约测试） |
| 接口语义约束（四态广告结果、Capability 如实表达、接口内不出现渠道名） | 广告态 AdState、奖励风控基础设施 |
| — | 在主循环 / 场景切换 / 生命周期里插入任何商业化调用点 |

**为什么现在还要写接口**：接口设计便宜且不可逆——一旦被业务代码依赖，改动成本随时间指数上升；实现可以随时补，不影响已有调用方。反过来（先实现再抽象）会让每个渠道长成不同的形状。

**为什么现在不插钩子**：AdState、`gameplayStart/Stop` 的正确位置取决于主循环最终形态，而主循环还没写。先插桩等于把未验证的假设固化进核心。P4 接入时主循环已有真实测试覆盖，改造是可验证的。

> 本文档其余章节描述的是**最终形态的接口契约**，是设计依据，不是当前实现清单。文中所有"必须实现"的表述，实际实施时机以 [roadmap.md](../roadmap.md) 为准。

## 1. 为什么单独一层

[02-platform-adapter.md](02-platform-adapter.md) 管的是**运行时基础设施**（图形、网络、文件、存储、音频、输入、生命周期、帧调度）。但能上线的游戏还需要一整层**商业化与平台级业务能力**：广告、账号、支付、更新、合规、远程资源、社交、埋点。

这一层有三个特点，决定了它必须独立成层：

1. **语义通用，实现差异极大。** "展示激励视频并返回是否看完"在微信、抖音、Poki、CrazyGames、AdSense 都有，但 API 形态、谁负责暂停、奖励回调可信度全都不同。
2. **接口必须早定，实现可以晚补。** 广告点位是玩法结构的一部分；更新策略决定资源包设计；账号体系决定存档结构。接口一旦被业务依赖，改动成本随时间指数上升。**所以接口在 P0 就要定好，但实现推迟到 P4/P5**（[ADR-0013](../adr/0013-commercialization-interface-only.md)）。
3. **合规相关，错了就是违规。** 实名、防沉迷、适龄的判定权威不在客户端。

### 1.1 关键修正：服务按「渠道」适配，不只按「平台」

初版把服务实现按运行平台（browser / wechat / douyin / …）划分。核验 Web 端广告能力后发现这是错的：**同一个 `browser` 平台下有十几种广告/账号/存储实现**（Poki、CrazyGames、GameDistribution、Yandex、AdSense、国内聚合 SDK…），而这些差异是**发行渠道**造成的，不是运行平台造成的。

因此服务层的适配器按 **Channel（发行渠道）** 划分，Platform 只负责运行时基础设施。两个维度正交，详见 [ADR-0012](../adr/0012-distribution-channel.md)。

> 一个运行实例 = **一个 Platform + 一个 Channel**。小游戏平台的渠道就是平台自己（微信流量主广告是平台内置能力），但接口仍是统一的 Channel 接口。

## 2. 分层

```text
业务 / RPG Framework
        │
        ▼
┌───────────────────────────────────────────────┐
│ Platform Services（语义统一，Capability 表达缺失）│
│ ads · account · commerce · update ·           │
│ remote-assets · compliance · social ·         │
│ analytics · gameplay-state                    │
└──────────┬────────────────────────┬───────────┘
           │                        │
┌──────────▼─────────┐   ┌──────────▼─────────┐
│ Channel Adapter    │   │ Platform Adapter   │
│ 商业化能力          │   │ 运行时基础设施      │
│ poki / crazygames /│   │ browser / wechat / │
│ adsense / admob /  │   │ douyin / headless  │
│ u8sdk / mock …     │   │                    │
└──────────┬─────────┘   └──────────┬─────────┘
           │                        │
┌──────────▼─────────┐   ┌──────────▼─────────┐
│ Channel Extensions │   │ Platform Extensions│
│ 渠道专属，显式 opt-in│   │ 平台专属，显式 opt-in│
└────────────────────┘   └────────────────────┘
```

### 2.1 通用层（Universal）

- 业务代码**只依赖这一层**。
- 每个服务暴露 Capability；**能力缺失必须返回明确错误码，禁止静默降级或假成功**。
- **不为了接口统一而伪造平台不具备的能力。** 某个渠道没有横幅广告，`ads.showBanner()` 就返回 `CAPABILITY_UNAVAILABLE`。
- **但"没有平台广告"不等于"没有广告"。** Web 端有十几条广告路径，见 [platform/web-advertising.md](../platform/web-advertising.md)。Capability 表达的是"**当前 Platform + Channel 组合**下有没有这个能力"。

### 2.2 专属层（Extensions）

- 只有某平台/某渠道有的能力，类型上就限定来源：`platform.extensions.wechat.openDataContext` / `channel.extensions.crazygames.hasAdblock`。
- 使用前必须做能力检查。
- **使用点必须登记在项目 `services/` 目录**，`vento validate` 做静态检查，防止专属 API 散落。

## 3. 服务清单

### 3.1 account（账号）

```ts
export interface AccountService {
  readonly caps: { login: boolean; thirdParty: boolean; profile: boolean };
  login(provider?: string): Promise<AuthResult>;   // 返回会话令牌，不返回平台原始 code
  checkSession(): Promise<boolean>;
  logout(): Promise<void>;
  getProfile(): Promise<UserProfile | null>;
}
```

| 平台 / 渠道 | 实现要点 |
|---|---|
| 微信小游戏 | `wx.login()` 拿 `code` → **服务端**换 session；不要在客户端持有长期凭证 |
| 抖音小游戏 | `tt.login()` / `tt.checkSession()`；`tt.getUserProfile()` **只能在 tap 事件回调中调用**，每次都会弹授权窗 |
| Web（自有站点） | 需自建账号体系 + OAuth（引擎只留接口，不实现） |
| Web（门户渠道） | 门户自带账号：CrazyGames `user` 模块、Yandex `player`（含云存档 `getData`/`setData`，**不提供**社交分享/邀请/成就）、Y8 云存档需登录否则回退本地 |
| Android | 渠道账号 / 自建账号 |

**规则：** 引擎不实现账号后端，只做登录流程封装与会话状态管理。第三方登录（微信/QQ/Apple/Google 等）通过 `provider` 参数抽象，具体 provider 列表由项目配置。**门户渠道的账号能力按 Channel 适配，不按 Platform 适配。**

### 3.1.1 存储会被渠道接管

`StoragePlatform` 的实现必须能按 **Channel** 替换，而不只是按 Platform：

- Playgama Bridge 明确**禁用 `localStorage`**，要求走 `bridge.storage`。
- CrazyGames 提供 data 模块，官方建议不用 `localStorage`。
- Yandex 提供云存档（`player.getData/setData`），可作为跨设备存档后端。

**因此存档系统的抽象必须允许"本地存储"与"渠道云存档"两种后端**，且项目要能声明用哪个。见 [02-platform-adapter.md](02-platform-adapter.md) 的 `StoragePlatform`。

### 3.2 ads（广告）

```ts
/** 广告结果必须是四态。"未展示"在控制反转模型下是常态，不能当异常。 */
export type AdOutcome = 'viewed' | 'dismissed' | 'not_shown' | 'error';

export interface AdsService {
  readonly caps: {
    rewarded: boolean;
    interstitial: boolean;
    banner: boolean;
    preroll: boolean;
    /** 是否有服务端奖励校验（Web 侧全部为 false） */
    serverVerifiedReward: boolean;
  };
  /** placementId 必须来自项目 services/ads.json 的声明 */
  showRewarded(placementId: string, options?: { confirm?: RewardConfirmUi }): Promise<AdResult>;
  showInterstitial(placementId: string): Promise<AdResult>;
  showBanner(placementId: string, rect: Rect): Promise<BannerHandle>;
  hideBanner(handle: BannerHandle): Promise<void>;
  preload(placementId: string): Promise<void>;
}

export interface AdResult {
  outcome: AdOutcome;
  /** 是否应当发放奖励。只有 outcome === 'viewed' 时为 true。 */
  rewarded: boolean;
  platformCode?: number | string;
  platformMessage?: string;
}
```

**为什么返回值不是 `boolean`：** Google Ad Placement API 是控制反转模型——`adBreak()` 只声明"这里可能展示广告"，是否展示由平台决定，且**没有广告时除 `adBreakDone()` 外所有回调都不调用**。把"未展示"压成 `false` 会让它和"玩家提前关闭"混淆，而这两者对业务的意义不同（前者可以立刻再试一次，后者要冷却）。

**已核验的平台/渠道事实（2026-12-15）：**

| 项 | 微信小游戏 | 抖音小游戏 | Web（AdSense / 门户） |
|---|---|---|---|
| 激励视频 | `wx.createRewardedVideoAd({ adUnitId })`，**小游戏端全局单例** | `tt.createRewardedVideoAd({ adUnitId })`，**全局单例**，基础库 1.3.0+ | AdSense `adBreak({type:'reward'})`；Poki `rewardedBreak()`；CrazyGames `ad.requestAd('rewarded')`；GD `gdsdk.showAd('rewarded')`；Yandex `ysdk.adv.showRewardedVideo()` |
| 再得广告（多例） | `multiton` 参数 | `multiton` + `multitonRewardMsg`（**每个文案 ≤ 7 字**）+ `multitonRewardTimes`（**1–4**），仅安卓抖音/极速版，基础库 2.74.0+ | — |
| 横幅 | `wx.createBannerAd`，**每次调用返回新实例**；按设定宽度等比缩放，实际尺寸由 `onResize` 给出 | 待核验 | CrazyGames `banner.requestBanner`（同尺寸最多 2 个）；Yandex sticky banner；GameMonetize `showBanner`；国内聚合（U8 / Miracle / qtt / Adgo） |
| 插屏 | `wx.createInterstitialAd`，支持 `isRewarded` 激励插屏（`rewardLabel` / `rewardAmount`）；**启动短时间内 `show()` 会被拦截**（reject + `onError`，errCode 1004） | 待核验 | AdSense `adBreak({type:'start'})` / `preroll`；Poki `commercialBreak()`；CrazyGames `midgame`；GD **强制** pre-roll + mid-roll |
| **谁负责暂停** | **平台强制**暂停 JS 与渲染 | 同左 | **各不相同**：AdSense / Poki / CrazyGames 要**游戏自己**暂停+静音；GameDistribution / YouTube Playables **平台主动**暂停；Yandex 部分接管 |
| 奖励发放依据 | `onClose(res.isEnded)` | 同左 | AdSense `adViewed()`；Poki Promise\<boolean\>；CrazyGames `adFinished`；Yandex `onRewarded`——**全部只有客户端回调** |
| 服务端奖励校验 | ❌ | ❌ | ❌（穿山甲原生 SDK 有，但 Web 拿不到） |
| 生命周期副作用 | — | iOS 播放/关闭会触发 `onShow` / `onHide`，**安卓不触发** | — |
| 朝向 | — | 激励视频目前仅支持竖屏，**横屏游戏展示时会先切竖屏** | — |
| 环境 / 域名锁 | — | — | CrazyGames `local` / `crazygames` / `disabled`（**非门户域名调用抛错**）+ 自动 sitelock；Yandex 仅框架内生效；AdSense 需已获批账号 + 真实域名 |
| 前提 | 需开通流量主 | 需开通流量主 | AdSense **申请制** + 已获批 AdSense 账号；门户需通过各自审核 |

**硬规则：**

1. **广告点位必须数据化声明**（`services/ads.json`）：点位 ID、类型、触发时机、奖励定义、频次上限。业务代码禁止随手 `show()`，必须引用已声明点位。
2. **引擎自己实现"广告态"（AdState）**：暂停逻辑步进、静音、屏蔽输入。**必须幂等**——要能承受"平台已经把我暂停了"的叠加（微信/抖音平台强制暂停；GameDistribution 平台主动暂停；AdSense/Poki/CrazyGames 反而要求游戏自己暂停）。**绝不能假设"调 show() 之后平台会帮我停"。**
3. **奖励确认弹窗归引擎**：AdSense 的 `beforeReward(showAdFn)` 把"是否向玩家展示奖励提示"交给游戏，游戏必须自己渲染提示，玩家确认后才 `showAdFn()`。统一接口通过 `options.confirm` 暴露这一步。
4. **奖励风控归引擎**：Web 侧所有渠道都只有客户端回调，必须有**单点位频次上限 + 幂等 token + 异常发放告警**。高价值奖励（付费货币、跨账号资产）必须走服务端校验；Web 端做不到就不要设计这类奖励。
5. **必须注册 `onError` / 处理 `not_shown`**：广告拉取失败、频次限制、启动期拦截、无广告可投都要有明确处理，不允许广告失败导致游戏卡死。
6. **必须处理朝向临时变化**（抖音横屏切竖屏）与安全区变化。
7. **环境/域名锁必须在适配层消化**（CrazyGames 三态 + sitelock、Yandex 框架内生效），不能泄漏到业务代码。
8. **Headless / 本地开发必须走 `mock` 渠道**，且可脚本化返回四种 outcome——否则 AI Agent 无法验证任何带广告的玩法（[ADR-0006](../adr/0006-headless-logic-simulation.md)、[ADR-0012](../adr/0012-distribution-channel.md) §5）。

> Web 端广告的完整调研（三类来源、API 面、政策约束、逐渠道对比）见 [platform/web-advertising.md](../platform/web-advertising.md)。

### 3.3 commerce（支付）

```ts
export interface CommerceService {
  readonly caps: { pay: boolean };
  pay(order: OrderSpec): Promise<PayResult>;
  queryOrder(orderId: string): Promise<OrderStatus>;
}
```

- 微信小游戏开通虚拟支付需完成中宣部实名认证系统接入（渠道绑定 + 信息同步，平台配置，**无需接口开发**）。
- Web / Android 需自接支付渠道，引擎只留接口。
- **订单状态以服务端为准**，客户端支付成功回调不作为发货依据。

### 3.4 update（更新）

```ts
export interface UpdateService {
  readonly caps: { platformUpdate: boolean; forceRestart: boolean };
  check(): Promise<UpdateInfo>;              // { hasUpdate, version, priority, stalenessDays? }
  apply(strategy: 'immediate' | 'flexible'): Promise<void>;
  onReady(cb: () => void): Unsubscribe;
  onFailed(cb: (err: unknown) => void): Unsubscribe;
}
```

**已核验的平台事实（2026-12-15）：**

| 平台 | 机制 | 要点 |
|---|---|---|
| 微信小游戏 | `wx.getUpdateManager()` | 后台发布后**无法立刻影响所有用户**，最差 24h 内下发；未启动时定时检查；冷启动时**异步下载新版本，同时用本地旧包启动**（新版本下次冷启动才生效）。强制更新靠 `onCheckForUpdate` → `onUpdateReady` → `applyUpdate()`（重启）。开发者工具可模拟更新，**真机无法调试**；开发版/体验版无版本概念 |
| Android（Google Play） | Play In-App Updates（`com.google.android.play:app-update:2.1.0`） | `IMMEDIATE`（全屏进度条，用户确认后下载安装，可后台继续）/ `FLEXIBLE`（后台下载，前台提示完成）；`updatePriority()` 0–5（≥4 视为高优先级）；`clientVersionStalenessDays()`；`onResume` 需检查 `DEVELOPER_TRIGGERED_UPDATE_IN_PROGRESS` 与 `DOWNLOADED` 状态 |
| Android（其他渠道） | 自建 | 待定 |
| Web | 无平台机制 | 刷新即最新；可用 Service Worker 管理缓存版本 |

**三档更新模型（策略写在 `services/update.json`）：**

| 档 | 手段 | 可用性 |
|---|---|---|
| 整包更新 | 平台更新机制 | 微信 / Play / Web 刷新 |
| 分包 / 远程资源增量 | CDN 资源包 + manifest + 校验和 + 原子替换 | 全平台 |
| 代码热更 | — | **小游戏不可行**（代码变更走版本审核） |

> **不要设计依赖代码热更的方案。** 小游戏的迭代节奏必须按版本审核规划。

### 3.5 remote-assets（远程资源 / 按需加载）

```ts
export interface RemoteAssetService {
  readonly caps: { remotePack: boolean; resume: boolean };
  fetchPack(packId: string, onProgress?: (p: Progress) => void): Promise<PackResult>;
  hasPack(packId: string): Promise<boolean>;
  evictPack(packId: string): Promise<void>;
  readonly budget: StorageBudget;   // 本地缓存配额与已用
}
```

**核心设计：远程资源包就是 Asset Group。** 走 [04-asset-lifecycle.md](04-asset-lifecycle.md) 同一套生命周期（引用计数、LRU、内存预算、显式释放），不另起缓存逻辑。

必须满足：

- **manifest** 带引擎版本 + 资源版本 + 每文件校验和；版本不匹配则拒绝加载并回退本地。
- **下载 → 校验 → 临时文件 → 原子替换**，失败可回滚。禁止"下载一半算成功"。
- 支持断点续传（Capability 表达）。
- 纳入 Storage Budget：微信小游戏本地缓存 + 用户文件合计 **200MB**（可申请提升至 1G）。
- **不允许无限制预加载**（沿用需求 §6.6 第 10 条）。

**为什么必须做：** 微信小游戏主包 ≤ 4MB、整包 ≤ 30MB；抖音整包 ≤ 20MB（不分包 ≤ 16MB，待核验）。包体限制决定了大量资源必须远程化 + 按需加载。

### 3.6 compliance（合规）

```ts
export interface ComplianceService {
  readonly caps: { ageRating: boolean; realName: boolean; playtimeLimit: boolean };
  /** 展示健康游戏忠告 / 适龄提示。纯展示，不做判定。 */
  showNotice(kind: 'health' | 'age-rating'): Promise<void>;
  /** 读取平台给出的状态，原样透传。不做二次判定。 */
  getStatus(): Promise<ComplianceStatus>;
  onStatusChange(cb: (s: ComplianceStatus) => void): Unsubscribe;
  /** 隐私政策 / 用户协议同意状态（客户端可存） */
  hasConsent(kind: 'privacy' | 'terms'): boolean;
  requestConsent(kind: 'privacy' | 'terms'): Promise<boolean>;
}
```

**硬规则：判定权威在平台或服务端，引擎只做展示与状态透传。**

- **禁止在客户端判定**"是否未成年""是否超时""是否可付费"。客户端判定可被绕过，且不是权威来源。
- 微信现状（核验 2026-12-15）：小游戏已全面接入腾讯健康系统，平台统一实现实名认证与防沉迷（22:00–8:00 禁登；法定节假日 ≤ 3h/日，其他时间 ≤ 1.5h/日；付费限额按年龄段），**开发者无需接入**。不开通虚拟支付时平台已统一协助接入中宣部实名系统；开通虚拟支付则需完成渠道绑定与信息同步。
- 引擎提供**合规展示组件**（健康游戏忠告、适龄提示、隐私同意弹窗），由项目决定何时展示。
- 若业务需要"剩余游戏时长"提示，只读平台/服务端状态，**不自行累计计时作为判定依据**。

### 3.7 social（社交）

```ts
export interface SocialService {
  readonly caps: { share: boolean; leaderboard: boolean; friends: boolean };
  share(payload: SharePayload): Promise<ShareResult>;
  getLeaderboard(id: string): Promise<LeaderboardEntry[]>;
}
```

- **微信关系链数据必须在开放数据域**（`openDataContext`）中处理，主域读不到好友数据。
- 开放数据域目录**不能设为分包，也不能置于某个分包下**（已核验）。
- 开放数据域产物需要合成到主画布（`sharedCanvas`），这会与 RenderTarget 体系交互——设计时注意：它是**平台原生画布叠加层**，不走引擎 RenderGraph。
- 抖音的社交能力需核验。

### 3.8 analytics（埋点）

```ts
export interface AnalyticsService {
  readonly caps: { track: boolean; errorReport: boolean };
  track(event: string, props?: Record<string, unknown>): void;
  reportError(err: EngineError): void;
  reportPerformance(metrics: PerfMetrics): void;
}
```

- 事件名与属性应来自项目声明（便于审查），不允许散落的魔法字符串。
- 埋点失败不得影响游戏逻辑。

### 3.9 gameplay-state（渠道生命周期上报）

**这不是广告 API**，而是发行渠道要求的通用生命周期语义。多个 Web 门户强制要求，缺失会导致审核不通过或广告不填充。

```ts
export interface GameplayStateService {
  readonly caps: { loading: boolean; gameplay: boolean; happyTime: boolean };
  /** 包住加载画面。Yandex / YouTube Playables 要求"可玩时必须调 loadingStop"。 */
  loadingStart(): void;
  loadingStop(): void;
  /** 玩家正在游玩（关卡开始、取消暂停） */
  gameplayStart(): void;
  /** 玩家不在游玩（关卡结束、Game Over、暂停、退出到菜单） */
  gameplayStop(): void;
  /** 通关等欢乐时刻，供渠道做数据分析 */
  happyTime(): void;
}
```

| 渠道 | 要求 |
|---|---|
| Poki | `gameLoadingFinished()`、`gameplayStart()` / `gameplayStop()`（影响广告时机判定） |
| Yandex | `loadingStart/Stop`（**必须**）、`GameplayAPI`（gameplayStart/Stop） |
| CrazyGames | `loadingStart/Stop`、`gameplayStart/Stop`、`happytime` |
| YouTube Playables | `loadingStop` 必须；平台接管暂停与静音 |
| 微信 / 抖音 | 无（平台自己管生命周期） |

**硬规则：**

1. 必须**幂等且不抛错**——渠道 SDK 可能未加载、处于 `disabled` 环境、或调用抛错（CrazyGames 非门户域名会抛错）。
2. 调用点应集中在**主循环/场景切换的少数几个位置**，不允许业务代码到处调。
3. `gameplayStart/Stop` 的语义边界要在项目里统一约定（什么算"在游玩"），否则渠道的广告时机判定会乱。

## 4. 统一错误模型

服务层错误必须跨平台统一，否则业务要写平台分支。

```json
{
  "ok": false,
  "errors": [
    {
      "code": "AD_NOT_READY",
      "service": "ads",
      "placementId": "revive",
      "message": "rewarded video not loaded",
      "hint": "call ads.preload('revive') before showing",
      "platformCode": 1004,
      "platformMessage": "..."
    }
  ]
}
```

统一错误码（补充 [06-agent-api.md](06-agent-api.md) §2.2）：

| 错误码 | 含义 |
|---|---|
| `CAPABILITY_UNAVAILABLE` | 当前 **Platform + Channel** 组合不支持该能力 |
| `SERVICE_NOT_READY` | 服务未初始化或依赖未就绪（如广告未加载） |
| `AD_NOT_READY` | 广告未加载完成 / 被频次限制 / 启动期拦截 |
| `AD_PLACEMENT_UNKNOWN` | 点位未在项目里声明 |
| `AD_FREQUENCY_CAPPED` | 触发项目声明的单点位频次上限 |
| `AD_REWARD_UNVERIFIED` | 需要服务端校验的奖励未通过校验 |
| `CHANNEL_DISABLED` | 渠道 SDK 未加载 / 处于 disabled 环境 / 域名被锁（必须在适配层消化，不应泄漏到业务） |
| `AUTH_FAILED` / `SESSION_EXPIRED` | 登录失败 / 会话过期 |
| `PAY_FAILED` / `ORDER_PENDING` | 支付失败 / 订单待确认 |
| `UPDATE_REQUIRED` | 版本过旧，需强制更新 |
| `PACK_NOT_FOUND` / `PACK_CHECKSUM_MISMATCH` | 资源包缺失 / 校验失败 |
| `CONSENT_REQUIRED` | 未获得隐私/协议同意 |

> **注意：`not_shown`（没有广告可投）不是错误。** 它是 `AdResult.outcome` 的一个正常取值，不走错误通道。把它做成错误码会导致业务把"暂时没广告"当成故障处理。

**规则：平台原始错误码必须保留在 `platformCode` 字段**，不丢失诊断信息。

## 5. 主循环与服务的协作

> **实施推迟至 P4。** 当前阶段不在主循环 / 场景切换 / 生命周期里插入任何商业化调用点（[ADR-0013](../adr/0013-commercialization-interface-only.md) §3）。下表是 P4 接入时要落地的目标形态。

服务会影响主循环，必须显式建模：

| 事件 | 引擎行为 |
|---|---|
| 广告展示 | 进入**广告态（AdState）**：暂停逻辑步进、静音、屏蔽输入。**由引擎实现且幂等**——平台可能已经暂停了游戏（微信/抖音强制、GD 主动），也可能要求游戏自己暂停（AdSense/Poki/CrazyGames）。结束后恢复 |
| 渠道生命周期上报 | `gameplayStart/Stop`、`loadingStart/Stop`、`happytime` 在主循环与场景切换的固定位置调用，失败不抛错 |
| 平台 onHide | 暂停主循环、暂停音频、保存必要状态 |
| 平台 onShow | 恢复主循环；iOS 高性能模式需重建 WebAudioContext（适配层内部处理） |
| 强制更新 | 保存状态 → `applyUpdate()` 重启 |
| 远程包下载 | 走 Preload Scheduler，不阻塞渲染；下载完成后再切换资源组 |
| 内存告警 | 触发 Memory Budget 压力响应（见 [04](04-asset-lifecycle.md)） |

**回合制游戏尤其受益：** 等待玩家操作时本就可以降低更新频率，广告/更新/下载期间可以进一步降频。

## 6. 项目侧配置

```text
services/
├── ads.json        点位声明：{ id, type, trigger, reward, frequencyCap }
├── update.json     更新策略：最低版本、是否强制、资源包版本
├── account.json    登录方式与 provider 列表
├── compliance.json 合规展示配置（健康游戏忠告、适龄提示、隐私同意）
└── gameplay.json   渠道生命周期上报的语义边界（什么算"在游玩"）
```

项目清单 `vento.project.json` 的 `services` 字段声明依赖的服务，**`channels` 字段声明每个目标平台用哪个发行渠道**：

```json
{
  "targets": {
    "web":     { "platform": "browser",        "channel": "adsense" },
    "poki":    { "platform": "browser",        "channel": "poki" },
    "wechat":  { "platform": "wechat",         "channel": "wechat" },
    "android": { "platform": "android-webview","channel": "admob-webview" }
  }
}
```

`vento build --platform X --channel Y` 校验该组合是否已实现、该平台是否满足服务依赖，**缺失则报错并列出可用组合**（不静默产出跑不通的包）。

> **构建产物可能需要按渠道生成变体**：CrazyGames 只接受压缩构建（brotli/gzip）且自动 sitelock；AdSense 要求 AdSense 代码与游戏在同一个 HTML document（iframe 嵌入时代码要在 iframe 内，且 iframe 需 `allow="autoplay"`）；各门户要求注入各自的 SDK script tag。**"一个 Web 包打天下"不成立。**

## 7. 禁止事项

- 禁止业务代码直接调用 `wx.*` / `tt.*` / `document.*` / 门户 SDK 全局对象（除登记过的 Extensions）。
- 禁止伪造平台/渠道不具备的能力（Capability 必须如实）。
- 禁止在客户端判定实名 / 防沉迷 / 适龄 / 可付费。
- 禁止在业务代码里直接 `show()` 广告（必须走服务 + 已声明点位）。
- **禁止假设"调 show() 之后平台会帮我暂停游戏"**——广告态必须由引擎实现且幂等。
- **禁止把广告结果压成 boolean**——必须保留 `not_shown` 与 `dismissed` 的区别。
- **禁止在无服务端校验的情况下发放高价值奖励**（付费货币、跨账号资产）。
- **禁止把 `gameplayStart/Stop`、`loadingStart/Stop` 塞进 `AdsService`**——它们是渠道生命周期语义，不是广告 API。
- 禁止以客户端支付回调作为发货依据。
- 禁止依赖代码热更。
- 禁止远程资源包绕过 Asset Manager 另起缓存。
- 禁止把 RPG 业务语义写进服务层（例如"看广告复活"是业务，不是服务）。
- 禁止 Runtime Core 依赖 Platform Services（依赖方向向下）。
- **禁止把渠道专属逻辑泄漏到业务代码**（域名锁、环境三态、SDK 未加载等必须在适配层消化）。

## 8. 待验证项

- 微信小游戏广告 API 的完整限制（每日次数、层级、尺寸、完整错误码表）。
- 抖音小游戏的 update / 插屏 / 横幅 / 社交 API。
- 抖音小游戏 WebGPU 支持情况。
- 微信开放数据域与引擎 RenderGraph 的叠加方式（`sharedCanvas` 合成）。
- Android 非 Google Play 渠道的更新方案。
- **各 Web 门户的审核规范具体条款**（广告位、加载体积、输入、SDK 调用、域名锁），需逐渠道核验后写入 `docs/platform/`。
- **国内聚合 H5 SDK（U8SDK / Miracle / qttGame / Adgo）的资质、结算与合规性**——都是第三方，必须逐一审查。
- Android WebView + GMA SDK 注册路径的实测（`data-admob-interstitial-slot` / `data-admob-rewarded-slot` 在 WebView 内是否正常生效）。
- Playgama Bridge 是否可作为 Web 渠道层的现成基础（需评估许可证与依赖范围）。
