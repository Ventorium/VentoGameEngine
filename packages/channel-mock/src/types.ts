/**
 * `@ventogame/channel-mock` 的公开类型。
 */

import type {
  AdNotShownReason,
  AdPlacementDeclaration,
  Capability,
  ServiceErrorCode,
} from '@ventogame/platform-services';

import type { MockAdErrorInput } from './errors';

/** 配置校验问题（构造 Mock 渠道失败时通过 `MockChannelConfigError.issues` 暴露）。 */
export interface MockConfigIssue {
  /** JSON Pointer 风格的位置（如 `/placements/0/id`、`/caps/banner`）。 */
  readonly path: string;
  readonly message: string;
  readonly hint?: string;
}

/** 能力覆写输入：boolean 简写或完整 `Capability`。 */
export type MockCapabilityInput = Capability | boolean;

export interface MockAdsCapabilityOverrides {
  readonly rewarded?: MockCapabilityInput;
  readonly interstitial?: MockCapabilityInput;
  readonly banner?: MockCapabilityInput;
  readonly serverVerifiedReward?: MockCapabilityInput;
  readonly rewardConfirmUi?: MockCapabilityInput;
}

export interface MockAdPlatformFields {
  readonly platformCode?: number | string;
  readonly platformMessage?: string;
}

/** 脚本化展示结果（showRewarded / showInterstitial 共用）。 */
export type MockShowScriptStep =
  | ({
      readonly outcome: 'viewed';
      /** 显式 token（仅 server-verification-required 点位生效；缺省用确定性计数器生成）。 */
      readonly token?: string;
      /** 显式 receipt（仅在 `serverVerifiedReward` 能力可用时生效，绝不伪造）。 */
      readonly receipt?: string;
    } & MockAdPlatformFields)
  | ({ readonly outcome: 'dismissed' } & MockAdPlatformFields)
  | ({ readonly outcome: 'not_shown'; readonly reason: AdNotShownReason } & MockAdPlatformFields)
  | ({ readonly outcome: 'error'; readonly error: MockAdErrorInput } & MockAdPlatformFields);

/** 脚本化 preload 结果。 */
export type MockPreloadScriptStep =
  | { readonly ok: true }
  | { readonly ok: false; readonly error: MockAdErrorInput };

/** 脚本化 showBanner 结果。 */
export type MockBannerScriptStep =
  | { readonly ok: true; readonly handleId?: string }
  | { readonly ok: false; readonly error: MockAdErrorInput };

/** 配置输入：接受 `services/ads.json` / agent-sdk `parseAdsConfig` 的结构。 */
export interface MockAdsConfig {
  readonly $schema?: string;
  readonly version?: 1;
  readonly placements: readonly AdPlacementDeclaration[];
}

/** 初始化脚本（也可在运行期通过 enqueue* 方法追加入队）。 */
export interface MockAdsScript {
  /** 按点位 id 预设展示结果队列（FIFO）。 */
  readonly show?: Readonly<Record<string, readonly MockShowScriptStep[]>>;
  /** 按点位 id 预设 preload 结果队列（FIFO）。 */
  readonly preload?: Readonly<Record<string, readonly MockPreloadScriptStep[]>>;
  /** 按点位 id 预设 showBanner 结果队列（FIFO）。 */
  readonly banner?: Readonly<Record<string, readonly MockBannerScriptStep[]>>;
  /** 队列耗尽后的默认展示结果（缺省 `not_shown` + `no-fill`）。 */
  readonly defaultShow?: MockShowScriptStep;
  /** 初始未就绪的点位 id（`preload` 成功后变为就绪）。 */
  readonly initiallyNotReady?: readonly string[];
}

export interface MockAdsServiceOptions {
  readonly config: MockAdsConfig;
  readonly caps?: MockAdsCapabilityOverrides;
  readonly script?: MockAdsScript;
  /** 覆盖 `script.defaultShow` 的默认展示结果。 */
  readonly defaultResult?: MockShowScriptStep;
  /** 确定性 token 生成器（缺省 `mock-token-<placementId>-<n>`）。 */
  readonly tokenGenerator?: (placementId: string, sequence: number) => string;
  /** 确定性横幅句柄生成器（缺省 `mock-banner-<n>`）。 */
  readonly bannerIdGenerator?: (sequence: number) => string;
}

export type MockAdMethod = 'preload' | 'showRewarded' | 'showInterstitial' | 'showBanner' | 'hideBanner';

/** 调用日志记录（只读，供测试断言；它不是业务接口的一部分）。 */
export interface MockAdCall {
  readonly seq: number;
  readonly method: MockAdMethod;
  readonly placementId?: string;
  readonly handleId?: string;
  /** 展示方法（showRewarded / showInterstitial）的四态结果。 */
  readonly outcome?: 'viewed' | 'dismissed' | 'not_shown' | 'error';
  readonly reason?: AdNotShownReason;
  /** ServiceResult 方法（preload / showBanner / hideBanner）是否成功。 */
  readonly ok?: boolean;
  readonly errorCode?: ServiceErrorCode;
  /** 是否实际发生展示（viewed / dismissed，或横幅 showBanner 成功）。 */
  readonly shown: boolean;
  /** 是否消耗了一条脚本队列项。 */
  readonly consumedScriptStep: boolean;
  readonly confirmDecision?: 'confirmed' | 'declined' | 'threw' | 'invalid';
}

export interface MockGameplayStateCapabilityOverrides {
  readonly loading?: MockCapabilityInput;
  readonly gameplay?: MockCapabilityInput;
  readonly happyTime?: MockCapabilityInput;
}

export interface MockGameplayStateOptions {
  readonly caps?: MockGameplayStateCapabilityOverrides;
}

export type MockGameplayStateMethod =
  | 'loadingStart'
  | 'loadingStop'
  | 'gameplayStart'
  | 'gameplayStop'
  | 'happyTime';

export interface MockGameplayStateCall {
  readonly seq: number;
  readonly method: MockGameplayStateMethod;
}
