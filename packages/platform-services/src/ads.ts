/**
 * ads 服务接口（广告）。
 *
 * ## 硬规则
 *
 * 1. **结果必须是四态**（AGENTS.md 红线 18 / ADR-0012 §6.1）：
 *    `viewed` / `dismissed` / `not_shown` / `error`。**禁止压成 boolean。**
 *    广告位 API 是控制反转模型——调用只声明"这里可能展示广告"，是否展示由平台决定，
 *    "没有广告可投"是**常态**，因此 `not_shown` 是一等结果，不是异常。
 *    把"未展示"压成 `false` 会让它与"玩家提前关闭"混淆，而这两者对业务的意义完全不同
 *    （前者可以立刻再试，后者要冷却）。
 * 2. **渠道通用生命周期语义不属于本服务**（红线 20）：
 *    `gameplayStart/Stop`、`loadingStart/Stop`、`happytime` 是渠道生命周期语义，
 *    在 `gameplay-state.ts`。本接口**不得**出现它们。
 * 3. **点位必须数据化声明**：业务只能引用项目 `services/ads.json` 里声明过的点位，
 *    禁止随手 `show()`。
 * 4. **接口里不出现任何渠道名**（红线 22），渠道差异全部由 `AdsCapabilities` 表达。
 * 5. **不得假设"调 show() 之后平台会帮我暂停游戏"**——广告态由引擎实现且必须幂等。
 *    本切片只落接口，不实现广告态，也不在主循环插任何钩子（红线 24 / ADR-0013 §3）。
 * 6. **高价值奖励不得无服务端校验发放**（红线 19）：`AdRewardGrant` 明确区分
 *    "仅客户端回调"与"必须服务端校验"，业务不得把前者用于付费货币 / 跨账号资产。
 */

import type { Capability } from './capability';
import type { ServiceError, ServiceResult } from './errors';

/** 广告点位类型。 */
export type AdPlacementType = 'rewarded' | 'interstitial' | 'banner';

/**
 * 奖励发放策略。
 *
 * 判别联合而非 boolean：这两种情形对业务的约束强度完全不同，
 * 压成 `requiresServerVerification: boolean` 会让调用方忽略"必须服务端校验"的强制性。
 */
export type AdRewardGrantPolicy =
  /** 只有客户端回调确认。**不得用于高价值奖励**（付费货币、跨账号资产）。 */
  | { readonly policy: 'client-acknowledged' }
  /** 必须由服务端校验通过后才能发放。 */
  | { readonly policy: 'server-verification-required' };

/** 点位奖励声明。服务层不解释 `kind` 的业务含义（禁止把业务语义写进服务层）。 */
export interface AdRewardDeclaration {
  /** 奖励标识（业务语义，例如"复活一次"）。服务层只透传。 */
  readonly kind: string;
  readonly grant: AdRewardGrantPolicy;
}

/**
 * 单点位频次上限声明。
 *
 * **声明即约束**：数值来自项目 `services/ads.json`，由 P4/P5 的实现强制执行。
 * 本切片只落形状，不实现风控（ADR-0013 §1）。
 */
export interface AdFrequencyCap {
  /** 单次会话内最多展示次数。 */
  readonly maxPerSession?: number;
  /** 两次展示的最小间隔（毫秒）。 */
  readonly minIntervalMs?: number;
  /** 自然日内最多展示次数。 */
  readonly maxPerDay?: number;
}

/** 广告点位声明（项目数据 `services/ads.json` 的元素形状）。 */
export interface AdPlacementDeclaration {
  /** 点位 ID。业务调用 `showXxx` 时只能引用已声明的 ID。 */
  readonly id: string;
  readonly type: AdPlacementType;
  /**
   * 触发时机描述（业务语义，例如"战斗失败后"）。
   * 供 AI Agent 与评审审查变现结构，服务层不解释、不据此做任何判断。
   */
  readonly trigger: string;
  /** 激励类点位必填；横幅 / 插屏通常省略。 */
  readonly reward?: AdRewardDeclaration;
  readonly frequencyCap?: AdFrequencyCap;
}

/**
 * `not_shown` 的机器可读原因。
 *
 * **注意**：`not_shown` 走结果通道而非错误通道。平台明确报错（拉取失败、SDK 抛错）
 * 属于 `error` + `ServiceError`；平台只是"这次没展示"属于 `not_shown` + 本枚举。
 */
export type AdNotShownReason =
  /** 没有广告可投（无填充）。控制反转模型下的常态。 */
  | 'no-fill'
  /** 广告尚未加载完成。 */
  | 'not-ready'
  /** 触发项目声明的频次上限。 */
  | 'frequency-capped'
  /** 启动短时间内被平台拦截。 */
  | 'startup-blocked'
  /** 点位被项目配置禁用。 */
  | 'placement-disabled'
  /** 玩家在奖励确认弹窗上选择了拒绝。 */
  | 'confirm-declined'
  /** 原因未知。实现应尽量避免。 */
  | 'unknown';

/**
 * 奖励发放凭据。
 *
 * 三态而不是 boolean：客户端拿到的东西可信度不同，业务必须按此分支。
 */
export type AdRewardGrant =
  /**
   * 只有客户端回调。**不得用于高价值奖励**（红线 19）。
   */
  | { readonly verification: 'client-only'; readonly placementId: string }
  /**
   * 客户端拿到 `token`，必须交业务服务端校验通过后才能发放。
   * 服务层不实现风控，也不代替服务端判定。
   */
  | { readonly verification: 'server-required'; readonly placementId: string; readonly token: string }
  /**
   * 渠道/服务端已完成校验，可凭 `receipt` 发放。
   * 当前已核验的渠道中该能力均不可用（见 `AdsCapabilities.serverVerifiedReward`）。
   */
  | { readonly verification: 'server-verified'; readonly placementId: string; readonly receipt: string };

/** 四态结果的公共字段。 */
export interface AdResultBase {
  readonly placementId: string;
  /** 平台原始返回码。必须保留，不丢诊断信息。 */
  readonly platformCode?: number | string;
  readonly platformMessage?: string;
}

/** 广告被完整观看。唯一可以进入奖励发放流程的状态。 */
export interface AdViewedResult extends AdResultBase {
  readonly outcome: 'viewed';
  readonly reward: AdRewardGrant;
}

/** 玩家提前关闭。业务通常需要冷却。 */
export interface AdDismissedResult extends AdResultBase {
  readonly outcome: 'dismissed';
}

/** 本次没有展示广告。控制反转模型下的常态，业务可以立刻再试。 */
export interface AdNotShownResult extends AdResultBase {
  readonly outcome: 'not_shown';
  readonly reason: AdNotShownReason;
}

/** 广告流程出错（拉取失败、SDK 抛错、能力不可用）。 */
export interface AdErrorResult extends AdResultBase {
  readonly outcome: 'error';
  readonly error: ServiceError;
}

/**
 * 广告结果：四态判别联合。
 *
 * **禁止**把它压成 boolean，也**禁止**在 `viewed` 之外的状态上提供"是否发放奖励"的布尔字段——
 * 那会让 `dismissed` 与 `not_shown` 重新变得无法区分。
 */
export type AdResult = AdViewedResult | AdDismissedResult | AdNotShownResult | AdErrorResult;

/** 广告四态取值。 */
export type AdOutcome = AdResult['outcome'];

/** 奖励确认弹窗的上下文。 */
export interface RewardConfirmContext {
  readonly placementId: string;
  readonly reward: AdRewardDeclaration;
}

/** 玩家在奖励确认弹窗上的选择。 */
export type RewardConfirmDecision = 'confirmed' | 'declined';

/**
 * 奖励确认弹窗回调（控制反转）。
 *
 * 部分渠道把"是否向玩家展示奖励提示"交给游戏，游戏必须自己渲染提示，
 * 玩家确认后才真正展示广告。引擎不实现该 UI，由业务提供。
 * 返回 `'declined'` 时实现必须返回 `not_shown` + `confirm-declined`，**不得**展示广告。
 */
export type RewardConfirmUi = (context: RewardConfirmContext) => Promise<RewardConfirmDecision>;

/** 激励广告展示选项。 */
export interface ShowRewardedOptions {
  readonly confirm?: RewardConfirmUi;
}

/** 横幅位置（逻辑像素）。字段与平台适配层的屏幕信息同一坐标系。 */
export interface AdBannerRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** 横幅句柄。横幅实例由实现管理，业务只持有句柄，不持有平台对象。 */
export interface BannerHandle {
  readonly id: string;
}

/** ads 服务能力。 */
export interface AdsCapabilities {
  readonly rewarded: Capability;
  readonly interstitial: Capability;
  readonly banner: Capability;
  /**
   * 是否有服务端奖励校验。
   *
   * 当前已核验的渠道中**全部不可用**（Web 侧所有渠道都只有客户端回调）。
   * 为 `unavailable` 时，高价值奖励必须走业务自建服务端校验（红线 19）。
   */
  readonly serverVerifiedReward: Capability;
  /** 是否需要引擎自己渲染奖励确认弹窗（控制反转渠道）。 */
  readonly rewardConfirmUi: Capability;
}

/**
 * ads 服务。
 *
 * 所有展示方法可选：`caps` 声明为不可用的广告类型**不得存在方法**，
 * 调用方必须先做能力检查。整个服务未提供时由 `registry.ts` 的 `ServiceRef` 表达。
 *
 * 展示方法返回 `Promise<AdResult>`（四态）而不是 `ServiceResult`：
 * `error` 已经是四态之一，重复包一层会让"没展示"与"出错"再次混淆。
 * 实现仍然不得 throw——能力不可用等情形一律表达为
 * `{ outcome: 'error', error: { code: 'CAPABILITY_UNAVAILABLE', ... } }`。
 */
export interface AdsService {
  readonly caps: AdsCapabilities;

  /** 项目已声明的点位。服务存在时必须可读——这是"禁止随手 show()"的数据依据。 */
  listPlacements(): readonly AdPlacementDeclaration[];

  /** 预加载点位。失败返回 `AD_NOT_READY` / `AD_PLACEMENT_UNKNOWN` 等错误码。 */
  preload?(placementId: string): Promise<ServiceResult<void>>;

  /** 展示激励广告。`placementId` 必须来自 `listPlacements()`。 */
  showRewarded?(placementId: string, options?: ShowRewardedOptions): Promise<AdResult>;

  /** 展示插屏广告。 */
  showInterstitial?(placementId: string): Promise<AdResult>;

  /** 展示横幅。返回句柄供 `hideBanner` 使用。 */
  showBanner?(placementId: string, rect: AdBannerRect): Promise<ServiceResult<BannerHandle>>;

  /** 隐藏横幅。 */
  hideBanner?(handle: BannerHandle): Promise<ServiceResult<void>>;
}
