/**
 * `@ventogame/platform-services` — 平台服务**接口层**。
 *
 * ## 当前阶段：只落类型，不落实现（ADR-0013）
 *
 * 本包在 P0–P3 **只交付**：
 *
 * - 各服务的 TypeScript 接口；
 * - Capability 类型（描述当前 Platform + Channel 组合的能力，如实表达缺失）；
 * - 统一错误码与 `ServiceResult` 判别联合。
 *
 * **不包含**：任何渠道适配器、任何 `createXxxService()` 工厂、任何默认实现或 mock。
 * 实现推迟到 P4（第一个真实渠道）与 P5（按项目声明的 `targets` 逐个实现）。
 *
 * ## 依赖方向
 *
 * 本包**不依赖** `@ventogame/core`（AGENTS.md 红线 2：Runtime Core 不得依赖 Platform Services，
 * 依赖方向单向向下）。与 core / platform 共享的概念（`Unsubscribe`、`Progress`、
 * 错误结构）以**结构兼容**的方式在本包内重新声明。
 *
 * ## 导出约定
 *
 * 运行时导出**只有**常量表（`SERVICE_NAMES` / `SERVICE_ERROR_CODES`）与
 * 两个纯类型守卫（`isCapabilityAvailable` / `isServiceProvided`）。
 * 其余全部是类型导出。任何新增的运行时导出都应先问：它是不是在偷偷提供实现？
 */

export type { ServiceProgress, Unsubscribe } from './common';

export type {
  Capability,
  CapabilityAvailable,
  CapabilityDegraded,
  CapabilityOptIn,
  CapabilityUnavailable,
  CapabilityUnavailableReason,
  ServiceName,
} from './capability';
export { isCapabilityAvailable, SERVICE_NAMES } from './capability';

export type { ServiceError, ServiceErrorCode, ServiceResult } from './errors';
export { SERVICE_ERROR_CODES } from './errors';

export type {
  AccountAuthMethod,
  AccountCapabilities,
  AccountProfile,
  AccountService,
  AccountSessionState,
  AuthSession,
  LoginRequest,
} from './account';

export type {
  AdBannerRect,
  AdDismissedResult,
  AdErrorResult,
  AdFrequencyCap,
  AdNotShownReason,
  AdNotShownResult,
  AdOutcome,
  AdPlacementDeclaration,
  AdPlacementType,
  AdResult,
  AdResultBase,
  AdRewardDeclaration,
  AdRewardGrant,
  AdRewardGrantPolicy,
  AdsCapabilities,
  AdsService,
  AdViewedResult,
  BannerHandle,
  RewardConfirmContext,
  RewardConfirmDecision,
  RewardConfirmUi,
  ShowRewardedOptions,
} from './ads';

export type {
  CommerceCapabilities,
  CommerceService,
  OrderFulfillment,
  OrderStatus,
  ProductInfo,
  PurchaseRequest,
  PurchaseResult,
} from './commerce';

export type {
  UpdateApplyResult,
  UpdateCapabilities,
  UpdateInfo,
  UpdateService,
  UpdateStrategy,
} from './update';

export type {
  FetchPackOptions,
  PackFileEntry,
  PackManifest,
  PackPresence,
  PackResult,
  RemoteAssetCapabilities,
  RemoteAssetService,
  StorageBudget,
} from './remote-assets';

export type {
  ComplianceCapabilities,
  ComplianceNoticeKind,
  ComplianceService,
  ComplianceState,
  ComplianceStatus,
  ComplianceStatusSource,
  ConsentKind,
  ConsentResult,
  ConsentState,
} from './compliance';

export type {
  LeaderboardEntry,
  SharePayload,
  ShareResult,
  SocialCapabilities,
  SocialService,
} from './social';

export type {
  AnalyticsCapabilities,
  AnalyticsEventBase,
  AnalyticsEventProps,
  AnalyticsService,
  BusinessAnalyticsEvent,
  ErrorReport,
  PerformanceMetrics,
  RequiredAnalyticsEvent,
} from './analytics';

export type { GameplayStateCapabilities, GameplayStateService } from './gameplay-state';

export type {
  PlatformServices,
  ServiceAbsent,
  ServiceCapabilities,
  ServiceMap,
  ServiceProvided,
  ServiceRef,
} from './registry';
export { isServiceProvided } from './registry';
