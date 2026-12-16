/**
 * `@ventogame/channel-wechat` — 微信小游戏流量主广告渠道适配器。
 *
 * 纯 TypeScript；仅依赖 `@ventogame/platform-services`；不访问全局 `wx` / DOM / Node /
 * 计时器 / 随机 / wall clock。SDK 通过 `options.sdk` 注入（结构接口）。
 */

export { WeChatAdsService, createWeChatAdsService } from './ads';
export {
  WeChatChannelConfigError,
  assertValidWeChatAdsOptions,
  validateWeChatAdsConfig,
  validateWeChatAdsOptions,
} from './config';
export {
  classifySdkFailureCode,
  describeWeChatErrorCode,
  failServiceResult,
  makeAdErrorResult,
  makeNotShownResult,
  makeWeChatServiceError,
  mapInterstitialShowFailure,
  mapRewardedShowFailure,
  mapServiceFailure,
  mergeSdkError,
  normalizeSdkError,
  okVoidResult,
  serviceErrorFromInfo,
} from './errors';
export type { WeChatSdkErrorInfo } from './errors';
export type {
  WeChatAdError,
  WeChatAdSdk,
  WeChatAdsConfig,
  WeChatAdsServiceOptions,
  WeChatBannerAd,
  WeChatBannerAdOptions,
  WeChatBannerResizeResult,
  WeChatBannerStyle,
  WeChatBannerStyleOverride,
  WeChatConfigIssue,
  WeChatInterstitialAd,
  WeChatInterstitialAdOptions,
  WeChatRewardedCloseResult,
  WeChatRewardedLoadResult,
  WeChatRewardedVideoAd,
  WeChatRewardedVideoAdOptions,
  WeChatServerSideVerificationData,
} from './types';
