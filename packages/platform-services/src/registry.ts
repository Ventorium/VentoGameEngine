/**
 * 服务注入类型（业务如何拿到服务）。
 *
 * ## 设计要点
 *
 * 1. **业务显式注入，Runtime Core 不依赖服务层**（ADR-0009 §4、AGENTS.md 红线 2）：
 *    本包只导出类型，**不提供任何工厂函数、默认实现或 mock**。
 *    运行时由 P4/P5 的渠道适配器构造 `PlatformServices` 并注入业务。
 * 2. **必须能表达"某服务未提供"，而不是提供一个假装可用的空实现**（红线 14）：
 *    每个服务位是 `ServiceRef<T>` 判别联合——`provided: false` 时**没有 `service` 字段**，
 *    调用方不检查就拿不到服务（类型错误），因此不可能"不小心用了一个空实现"。
 * 3. `ServiceCapabilities` 与 `ServiceRef` 是两个不同的问题，不要混用：
 *    - `capabilities` 描述**当前 Platform + Channel 组合**下每个子能力是否可用（静态事实）；
 *    - `ServiceRef` 描述**本次运行实例是否注入了该服务的实现**（装配事实）。
 *    两者可以不一致（例如组合声明支持横幅，但当前构建没注入适配器），
 *    此时 `ServiceRef` 给出 `SERVICE_NOT_PROVIDED`。
 *
 * ## 与 `packages/platform/src/types.ts` 的关系
 *
 * `docs/architecture/02-platform-adapter.md` §3 声明 `PlatformCapabilities.services: ServiceCapabilities`。
 * 本文件导出的 `ServiceCapabilities` 就是那个类型；平台适配层后续引用即可，
 * 本切片不修改 `packages/platform`。
 */

import type { AccountCapabilities, AccountService } from './account';
import type { AdsCapabilities, AdsService } from './ads';
import type { AnalyticsCapabilities, AnalyticsService } from './analytics';
import type { CapabilityUnavailableReason } from './capability';
import type { CommerceCapabilities, CommerceService } from './commerce';
import type { ComplianceCapabilities, ComplianceService } from './compliance';
import type { GameplayStateCapabilities, GameplayStateService } from './gameplay-state';
import type { RemoteAssetCapabilities, RemoteAssetService } from './remote-assets';
import type { SocialCapabilities, SocialService } from './social';
import type { UpdateCapabilities, UpdateService } from './update';

/** 服务名到服务接口的映射。供工具链按名字取类型。 */
export interface ServiceMap {
  readonly account: AccountService;
  readonly ads: AdsService;
  readonly commerce: CommerceService;
  readonly update: UpdateService;
  readonly 'remote-assets': RemoteAssetService;
  readonly compliance: ComplianceService;
  readonly social: SocialService;
  readonly analytics: AnalyticsService;
  readonly 'gameplay-state': GameplayStateService;
}

/** 已注入的服务。 */
export interface ServiceProvided<TService> {
  readonly provided: true;
  readonly service: TService;
}

/**
 * 未注入的服务。
 *
 * **没有 `service` 字段**：不检查 `provided` 就取服务是类型错误，
 * 从类型上杜绝"拿到一个假装可用的空实现"。
 */
export interface ServiceAbsent {
  readonly provided: false;
  readonly reason: CapabilityUnavailableReason;
  readonly detail?: string;
}

/** 服务引用：已注入或未注入。 */
export type ServiceRef<TService> = ServiceProvided<TService> | ServiceAbsent;

/**
 * 类型守卫：服务是否已注入。
 *
 * 纯函数、无副作用、不伪造能力——只读 `provided`。
 */
export function isServiceProvided<TService>(
  ref: ServiceRef<TService>,
): ref is ServiceProvided<TService> {
  return ref.provided;
}

/**
 * 当前 Platform + Channel 组合下的服务能力。
 *
 * 结构沿用 `packages/platform/src/types.ts` 的 `PlatformCapabilities` 风格：
 * 扁平 readonly 记录，每个服务一个条目，每个子能力一个 `Capability`。
 */
export interface ServiceCapabilities {
  readonly account: AccountCapabilities;
  readonly ads: AdsCapabilities;
  readonly commerce: CommerceCapabilities;
  readonly update: UpdateCapabilities;
  readonly 'remote-assets': RemoteAssetCapabilities;
  readonly compliance: ComplianceCapabilities;
  readonly social: SocialCapabilities;
  readonly analytics: AnalyticsCapabilities;
  readonly 'gameplay-state': GameplayStateCapabilities;
}

/**
 * 注入业务的服务集合。
 *
 * **本包不提供构造它的工厂**——由渠道适配器（P4/P5）构造后显式注入业务。
 */
export interface PlatformServices {
  /** 当前组合的能力声明。 */
  readonly capabilities: ServiceCapabilities;

  readonly account: ServiceRef<AccountService>;
  readonly ads: ServiceRef<AdsService>;
  readonly commerce: ServiceRef<CommerceService>;
  readonly update: ServiceRef<UpdateService>;
  readonly 'remote-assets': ServiceRef<RemoteAssetService>;
  readonly compliance: ServiceRef<ComplianceService>;
  readonly social: ServiceRef<SocialService>;
  readonly analytics: ServiceRef<AnalyticsService>;
  readonly 'gameplay-state': ServiceRef<GameplayStateService>;
}
