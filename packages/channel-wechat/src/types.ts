/**
 * `@ventogame/channel-wechat` 公共类型：配置、注入式 SDK 边界与校验问题。
 *
 * 设计约束：
 * - **不依赖全局 `wx` / `tt` / `window` / `document`**：SDK 一律由调用方通过
 *   `options.sdk` 显式注入（结构接口），测试时注入伪造 SDK；
 * - SDK 结构按本地官方镜像 `docs/vendor/wechat-minigame/minigame/dev/api/ad/`
 *   核验（快照 2026-12-15，见 README「平台事实来源」）；
 * - 构造配置校验失败抛 `WeChatChannelConfigError`；服务方法本身绝不 throw。
 */

import type { AdPlacementDeclaration } from '@ventogame/platform-services';

/** SDK 回调 / Promise reject 携带的错误对象形状（`RewardedVideoAd.onError` 等）。 */
export interface WeChatAdError {
  /** 官方错误码（基础库 2.2.2+ 在 onError 中提供；无错误码时省略）。 */
  readonly errCode?: number;
  /** 平台原始错误信息。 */
  readonly errMsg?: string;
}

/** `RewardedVideoAd.onLoad` 参数（基础库 3.7.7+ 的 1004 兜底分享页标识）。 */
export interface WeChatRewardedLoadResult {
  readonly useFallbackSharePage?: boolean;
}

/** `RewardedVideoAd.onClose` 参数（基础库 2.1.0+ 起提供 `isEnded`）。 */
export interface WeChatRewardedCloseResult {
  /** 视频是否在用户完整观看的情况下被关闭。 */
  readonly isEnded?: boolean;
}

/** `RewardedVideoAd.setServerSideVerificationData` 参数（基础库 3.10.3+）。 */
export interface WeChatServerSideVerificationData {
  readonly userId?: string;
  readonly rewardItem?: string;
  readonly rewardAmount?: number;
  readonly customData?: string;
}

/** 激励视频广告实例（小游戏端 `wx.createRewardedVideoAd` 为全局单例）。 */
export interface WeChatRewardedVideoAd {
  show(): Promise<void>;
  load(): Promise<void>;
  onLoad?(listener: (res?: WeChatRewardedLoadResult) => void): void;
  offLoad?(listener: (res?: WeChatRewardedLoadResult) => void): void;
  onError(listener: (res: WeChatAdError) => void): void;
  offError?(listener: (res: WeChatAdError) => void): void;
  onClose(listener: (res?: WeChatRewardedCloseResult) => void): void;
  offClose?(listener: (res?: WeChatRewardedCloseResult) => void): void;
  destroy?(): void;
  setServerSideVerificationData?(data: WeChatServerSideVerificationData): void;
}

/** 插屏广告实例（官方 API 参考：每次 `createInterstitialAd` 都返回全新实例）。 */
export interface WeChatInterstitialAd {
  show(): Promise<void>;
  load?(): Promise<void>;
  onLoad?(listener: () => void): void;
  offLoad?(listener: () => void): void;
  onError(listener: (res: WeChatAdError) => void): void;
  offError?(listener: (res: WeChatAdError) => void): void;
  onClose?(listener: () => void): void;
  offClose?(listener: () => void): void;
  destroy?(): void;
}

/** Banner 样式（官方 `wx.createBannerAd` 的 `style`，逻辑像素）。 */
export interface WeChatBannerStyle {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

/** `BannerAd.onResize` 参数（缩放后的实际尺寸）。 */
export interface WeChatBannerResizeResult {
  readonly width: number;
  readonly height: number;
}

/** Banner 广告实例（官方 API 参考：每次创建都返回全新实例）。 */
export interface WeChatBannerAd {
  readonly style?: WeChatBannerStyle & {
    readonly realWidth?: number;
    readonly realHeight?: number;
  };
  show(): Promise<void>;
  hide(): void;
  destroy(): void;
  onResize?(listener: (res: WeChatBannerResizeResult) => void): void;
  offResize?(listener: (res: WeChatBannerResizeResult) => void): void;
  onLoad?(listener: () => void): void;
  offLoad?(listener: () => void): void;
  onError(listener: (res: WeChatAdError) => void): void;
  offError?(listener: (res: WeChatAdError) => void): void;
}

/** `createRewardedVideoAd` 参数（省略 `multiton`，保持小游戏端全局单例语义）。 */
export interface WeChatRewardedVideoAdOptions {
  readonly adUnitId: string;
  readonly multiton?: boolean;
  readonly disableFallbackSharePage?: boolean;
}

/** `createInterstitialAd` 参数（官方 API 参考仅声明 `adUnitId`）。 */
export interface WeChatInterstitialAdOptions {
  readonly adUnitId: string;
}

/** `createBannerAd` 参数。 */
export interface WeChatBannerAdOptions {
  readonly adUnitId: string;
  readonly style: WeChatBannerStyle;
}

/**
 * 注入式微信广告 SDK 边界（结构接口，不依赖全局 `wx`）。
 *
 * 工厂函数均为可选：缺少某工厂函数时，对应广告类型能力如实声明为 `unavailable`，
 * 且 `AdsService` 上对应方法不存在（红线 14：不伪造能力）。
 */
export interface WeChatAdSdk {
  readonly createRewardedVideoAd?: (options: WeChatRewardedVideoAdOptions) => WeChatRewardedVideoAd;
  readonly createInterstitialAd?: (options: WeChatInterstitialAdOptions) => WeChatInterstitialAd;
  readonly createBannerAd?: (options: WeChatBannerAdOptions) => WeChatBannerAd;
}

/** 广告点位配置（`services/ads.json` 解析结果形状；适配器不读文件系统）。 */
export interface WeChatAdsConfig {
  readonly $schema?: string;
  readonly version?: 1;
  readonly placements: readonly AdPlacementDeclaration[];
}

/** 可选 Banner 样式覆盖：未提供的字段使用 `showBanner(placementId, rect)` 的 rect。 */
export interface WeChatBannerStyleOverride {
  readonly left?: number;
  readonly top?: number;
  readonly width?: number;
  readonly height?: number;
}

export interface WeChatAdsServiceOptions {
  /** 注入式 SDK（测试时传伪造 SDK；生产由平台装配层传入真实的 `wx` 广告子集）。 */
  readonly sdk: WeChatAdSdk;
  /** 点位声明（`services/ads.json` 的 `{ version?: 1, placements }`）。 */
  readonly config: WeChatAdsConfig;
  /**
   * 点位 → 平台广告位 ID 的显式映射。
   *
   * `services/ads.json` 是渠道无关的通用 Schema，不含平台广告位 ID；因此由适配器
   * 构造方显式注入。必须覆盖 `config.placements` 中的**全部**点位（非空字符串），
   * 不允许未知 key，也不允许重复广告位 ID（激励视频为全局单例，重复映射会产生歧义）。
   */
  readonly adUnitIds: Readonly<Record<string, string>>;
  /**
   * `server-verification-required` 点位的客户端凭据签发器。
   *
   * 若配置中存在 `server-verification-required` 点位则必填；返回非空字符串作为
   * `reward.token`（`verification: 'server-required'`），由业务服务端校验。
    * adapter **永不**在客户端返回 `server-verified`。
   */
  readonly tokenProvider?: (placementId: string) => string;
  /** 可选 Banner 样式覆盖（与 rect 合并，覆盖字段优先）。 */
  readonly bannerStyle?: WeChatBannerStyleOverride;
  /** 确定性横幅句柄生成器（缺省 `wx-banner-<n>`）。 */
  readonly bannerIdGenerator?: (sequence: number) => string;
}

/** 构造期配置问题（JSON Pointer 风格路径）。 */
export interface WeChatConfigIssue {
  readonly path: string;
  readonly message: string;
  readonly hint?: string;
}
