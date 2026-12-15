/**
 * analytics 服务接口（埋点 / 错误上报 / 性能上报）。
 *
 * ## 硬规则
 *
 * 1. **必须区分"渠道/平台强制要求的上报"与"业务埋点"**（`docs/architecture/08-platform-services.md` §3.8、§3.9）：
 *    - `reportRequired`：渠道/平台强制要求，缺失会导致审核不通过或数据缺失，
 *      业务**不得**决定是否上报，也不应为它写业务语义；
 *    - `track`：业务埋点，事件名与属性应来自项目声明，不允许散落的魔法字符串。
 *    两者用**不同的方法 + 不同的类型**表达，避免业务把强制上报当成可选埋点。
 * 2. **埋点失败不得影响游戏逻辑**：所有方法同步返回 `void`，不 throw、不返回结果。
 *    需要"确保送达"的场景不属于埋点，应由业务自己设计可靠通道。
 * 3. 事件名与属性应来自项目声明（便于审查）。
 * 4. 接口里不出现任何渠道名（红线 22）。
 *
 * ## 为什么方法返回 `void` 而不是 `Promise`
 *
 * 文档 §3.8 明确埋点是 fire-and-forget：等待结果会引入背压，
 * 而"失败不影响游戏逻辑"意味着返回错误码也没有意义（业务不会处理）。
 * 这与其它服务"返回判别联合"的规则不同，是**有意为之**，此处显式说明以免被误改。
 */

import type { Capability } from './capability';

/** 事件属性。值必须是 JSON 可序列化的原始类型。 */
export type AnalyticsEventProps = Readonly<Record<string, string | number | boolean | null>>;

/** 事件基础形状。 */
export interface AnalyticsEventBase {
  /** 事件名。应来自项目声明，不允许魔法字符串。 */
  readonly name: string;
  readonly props?: AnalyticsEventProps;
}

/** 业务埋点事件。由业务决定是否上报。 */
export interface BusinessAnalyticsEvent extends AnalyticsEventBase {
  readonly kind: 'business';
}

/**
 * 渠道 / 平台强制要求的上报事件。
 *
 * 业务**不得**决定是否上报，也不得为它附加业务语义。
 * 与 `gameplay-state.ts` 的区别：那里是玩法状态语义（加载中 / 游玩中 / 欢乐时刻），
 * 这里是渠道合规要求的上报事件。
 */
export interface RequiredAnalyticsEvent extends AnalyticsEventBase {
  readonly kind: 'channel-required';
}

/**
 * 错误上报负载。
 *
 * 结构与 `packages/core/src/errors.ts` 的 `EngineError` 对齐（`code` / `details` / `hint`），
 * 因此可以直接传入 `EngineError` 实例——服务层不依赖 core，但结构兼容。
 */
export interface ErrorReport {
  readonly code: string;
  readonly message: string;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly hint?: string;
  readonly cause?: unknown;
}

/** 性能指标。 */
export interface PerformanceMetrics {
  readonly name: string;
  readonly value: number;
  readonly unit: 'ms' | 'bytes' | 'count' | 'ratio';
}

/** analytics 服务能力。 */
export interface AnalyticsCapabilities {
  /** 是否支持业务埋点。 */
  readonly track: Capability;
  /** 是否支持渠道强制上报。 */
  readonly requiredReport: Capability;
  /** 是否支持错误上报。 */
  readonly errorReport: Capability;
  /** 是否支持性能上报。 */
  readonly performanceReport: Capability;
}

/**
 * analytics 服务。
 *
 * 方法同步返回 `void`（fire-and-forget，见文件头说明）。
 * 能力不可用时实现必须静默丢弃，**不得** throw——埋点失败不得影响游戏逻辑。
 * 整个服务未提供时由 `registry.ts` 的 `ServiceRef` 表达。
 */
export interface AnalyticsService {
  readonly caps: AnalyticsCapabilities;

  /** 业务埋点。 */
  track(event: BusinessAnalyticsEvent): void;

  /** 渠道 / 平台强制要求的上报。 */
  reportRequired(event: RequiredAnalyticsEvent): void;

  /** 错误上报。 */
  reportError(error: ErrorReport): void;

  /** 性能上报。 */
  reportPerformance(metrics: PerformanceMetrics): void;
}
