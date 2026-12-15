/**
 * compliance 服务接口（合规展示与状态透传）。
 *
 * ## 硬规则
 *
 * 1. **不得在客户端判定实名认证 / 防沉迷 / 适龄 / 可付费**（AGENTS.md 红线 13）。
 *    判定权威在平台或服务端，引擎只做**展示与状态透传**。
 *    因此本接口**没有** `isMinor()` / `canPay()` / `isOvertime()` 之类的方法，
 *    `ComplianceStatus` 的每个字段都是平台/服务端给出的原样状态，不是引擎的结论。
 * 2. 客户端判定可被绕过，也不可信；把判定搬进客户端既是技术错误也是合规风险。
 * 3. 若业务需要"剩余游戏时长"提示，只读平台/服务端状态，
 *    **不自行累计计时作为判定依据**。
 * 4. 隐私政策 / 用户协议同意状态是客户端可存的（本地状态），因此由本服务管理。
 * 5. 不得假设平台提供这些能力：方法可选，能力由 `caps` 如实表达（红线 14）。
 */

import type { Capability } from './capability';
import type { Unsubscribe } from './common';
import type { ServiceResult } from './errors';

/** 合规展示类型。纯展示，不做判定。 */
export type ComplianceNoticeKind = 'health' | 'age-rating';

/** 同意项类型。 */
export type ConsentKind = 'privacy' | 'terms';

/**
 * 平台 / 服务端给出的单项合规状态。
 *
 * **原样透传**：引擎不解释、不推导、不组合这些值。
 * `unknown` 表示平台未提供该状态，**业务不得把 `unknown` 当作"通过"**。
 */
export type ComplianceState =
  /** 平台未提供该状态。 */
  | 'unknown'
  /** 平台明确表示当前不需要该项（例如未开通付费时的实名要求）。 */
  | 'not-required'
  /** 尚未完成。 */
  | 'pending'
  /** 平台判定通过。 */
  | 'passed'
  /** 平台判定受限（例如超出游戏时长、年龄段限制）。 */
  | 'restricted';

/** 状态来源。 */
export type ComplianceStatusSource =
  /** 平台直接给出。 */
  | 'platform'
  /** 业务服务端给出。 */
  | 'server'
  /** 无权威来源。此时业务不得据此做任何判定。 */
  | 'unknown';

/**
 * 合规状态。
 *
 * 只用于展示与流程分支（例如是否需要引导玩家去完成实名），
 * **不得作为"可付费""是否未成年"的判定依据**——那需要平台或服务端的独立权威接口。
 */
export interface ComplianceStatus {
  readonly source: ComplianceStatusSource;
  readonly realName: ComplianceState;
  readonly ageRating: ComplianceState;
  readonly playtime: ComplianceState;
  /** 平台原始负载，原样透传，供诊断。业务不得依赖其内部结构。 */
  readonly raw?: Readonly<Record<string, unknown>>;
}

/** 同意状态。 */
export type ConsentState = { readonly granted: true } | { readonly granted: false };

/** 请求同意的结果。 */
export type ConsentResult =
  | { readonly granted: true }
  | { readonly granted: false; readonly reason: 'user-declined' };

/** compliance 服务能力。 */
export interface ComplianceCapabilities {
  /** 是否能展示健康游戏忠告 / 适龄提示。 */
  readonly notice: Capability;
  /** 平台是否提供实名状态。 */
  readonly realName: Capability;
  /** 平台是否提供适龄状态。 */
  readonly ageRating: Capability;
  /** 平台是否提供防沉迷（游戏时长）状态。 */
  readonly playtimeLimit: Capability;
  /** 是否能管理隐私 / 协议同意状态。 */
  readonly consent: Capability;
}

/**
 * compliance 服务。
 *
 * 所有方法可选。整个服务未提供时由 `registry.ts` 的 `ServiceRef` 表达。
 */
export interface ComplianceService {
  readonly caps: ComplianceCapabilities;

  /** 展示健康游戏忠告 / 适龄提示。**纯展示，不做判定。** */
  showNotice?(kind: ComplianceNoticeKind): Promise<ServiceResult<void>>;

  /** 读取平台 / 服务端给出的状态，原样透传，不做二次判定。 */
  getStatus?(): Promise<ServiceResult<ComplianceStatus>>;

  /** 状态变更通知。 */
  onStatusChange?(callback: (status: ComplianceStatus) => void): Unsubscribe;

  /**
   * 读取隐私政策 / 用户协议同意状态（客户端可存）。
   *
   * 与文档 §3.6 的同步 `boolean` 签名不同：这里返回 `Promise<ServiceResult<...>>`，
   * 因为"能力不可用"必须走错误码而不是悄悄返回 `false`（红线 14）。
   */
  hasConsent?(kind: ConsentKind): Promise<ServiceResult<ConsentState>>;

  /** 请求玩家同意隐私政策 / 用户协议。 */
  requestConsent?(kind: ConsentKind): Promise<ServiceResult<ConsentResult>>;
}
