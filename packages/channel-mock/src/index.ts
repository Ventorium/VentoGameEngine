/**
 * `@ventogame/channel-mock` — Mock 渠道适配器（纯 TS，无网络 / 无平台 API / 无第三方依赖）。
 *
 * 仅用于 Headless / 本地开发 / AI Agent 验收与测试；不是真实渠道实现，也不代表平台能力。
 * 契约测试套件从子路径 `@ventogame/channel-mock/contract`（或 `./src/contract`）导入，
 * 主入口不依赖 `bun:test`。
 */

export { MockAdsService, createMockAdsService } from './ads';
export {
  MOCK_GAMEPLAY_DEFAULT_CAPS,
  MockGameplayStateService,
  createMockGameplayStateService,
} from './gameplay-state';
export {
  MockChannelConfigError,
  assertValidAdsOptions,
  assertValidGameplayOptions,
  isAdNotShownReasonValue,
  validateMockAdsConfig,
  validateMockAdsOptions,
  validateMockGameplayStateOptions,
} from './config';
export { validateCapabilityInput } from './capability';
export { MOCK_SERVICE_ERROR_CODES, isServiceErrorCode } from './errors';
export type { MockAdErrorInput, NormalizedMockError } from './errors';
export type {
  MockAdCall,
  MockAdMethod,
  MockAdPlatformFields,
  MockAdsCapabilityOverrides,
  MockAdsConfig,
  MockAdsScript,
  MockAdsServiceOptions,
  MockBannerScriptStep,
  MockCapabilityInput,
  MockConfigIssue,
  MockGameplayStateCall,
  MockGameplayStateCapabilityOverrides,
  MockGameplayStateMethod,
  MockGameplayStateOptions,
  MockPreloadScriptStep,
  MockShowScriptStep,
} from './types';
