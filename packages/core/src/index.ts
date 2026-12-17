export { EventBus } from './event';
export type { EventHandler, Unsubscribe } from './event';

export { consoleSink, Logger } from './logger';
export type { LoggerOptions, LogLevel, LogRecord, LogSink } from './logger';

export { assertArgument, EngineError, isEngineError } from './errors';
export type { EngineErrorCode, EngineErrorOptions } from './errors';

export { DisposableStore, toDisposable } from './disposable';
export type { Disposable } from './disposable';

export { SystemClock, VirtualClock } from './clock';
export type { Clock } from './clock';

export { DirtySet } from './dirty';

export {
  MAT2D_LEN,
  mat2dFromTRS,
  mat2dIdentity,
  mat2dMultiply,
  mat2dTransformPoint,
  vec3,
} from './math';
export type { Vec3 } from './math';

export { REWARD_DAY_MS, RewardGuard } from './reward-guard';
export type {
  ConsumeGrantOptions,
  IssueTokenOptions,
  ReceiptVerificationContext,
  ReceiptVerifier,
  RewardCheckAllowed,
  RewardCheckCap,
  RewardCheckDenied,
  RewardCheckResult,
  RewardFrequencyCap,
  RewardGrantInput,
  RewardGrantPolicy,
  RewardGrantRecord,
  RewardGrantResult,
  RewardGuardOptions,
  RewardPlacementStats,
  RewardPolicy,
  RewardToken,
  RewardVerification,
} from './reward-guard';

export { Scheduler } from './scheduler';
export type {
  PhaseReport,
  ScheduledTask,
  SchedulerOptions,
  SchedulerPhase,
  TaskContext,
  TaskHandle,
  TaskOptions,
} from './scheduler';
