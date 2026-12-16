/**
 * 服务层统一错误模型。
 *
 * ## 为什么单独一套
 *
 * 服务层错误必须跨平台/跨渠道统一，否则业务只能写渠道分支（`docs/architecture/08-platform-services.md` §4）。
 * 同时 `platform-services` **不依赖 Runtime Core**（AGENTS.md 红线 2），
 * 所以这里不 import `@ventogame/core` 的 `EngineError`，而是声明**结构对齐**的
 * `ServiceError`：`code` + `details` + `hint` 三件套与 `EngineErrorOptions` 一致，
 * 业务/日志/Agent 侧可以用同一套处理逻辑。
 *
 * ## 硬规则
 *
 * 1. **平台原始错误码必须保留**在 `platformCode` / `platformMessage`，不丢诊断信息。
 * 2. **能力缺失必须返回 `CAPABILITY_UNAVAILABLE`**，禁止静默降级或假成功（红线 14）。
 * 3. **`not_shown`（没有广告可投）不是错误**，它是广告四态结果之一，不走错误通道
 *    （见 `ads.ts` 与 `docs/architecture/08-platform-services.md` §4 末尾的说明）。
 * 4. 服务方法**不 throw** 表示预期内失败——统一返回 `ServiceResult<T>` 判别联合，
 *    避免"boolean / throw 混用"导致业务漏处理。
 */

import type { ServiceName } from './capability';

/**
 * 服务层错误码。跨平台、跨渠道统一。
 *
 * 与 `docs/architecture/08-platform-services.md` §4 的错误码表一致，
 * 并补齐该表未覆盖但接口形状必须表达的几种情形（用户取消、平台拒绝、网络失败、
 * 需服务端校验、参数非法、平台原始错误透传）。
 */
export type ServiceErrorCode =
  // ── 通用 ──
  /** 当前 Platform + Channel 组合不具备该能力。 */
  | 'CAPABILITY_UNAVAILABLE'
  /** 当前运行实例没有注入该服务的实现。 */
  | 'SERVICE_NOT_PROVIDED'
  /** 服务未初始化或依赖未就绪。 */
  | 'SERVICE_NOT_READY'
  /** 参数非法（点位 ID 为空、rect 越界等）。 */
  | 'INVALID_ARGUMENT'
  /** 用户主动取消（登录授权、支付、分享）。 */
  | 'USER_CANCELLED'
  /** 平台/渠道明确拒绝（未开通、审核未通过、策略拦截）。 */
  | 'PLATFORM_REJECTED'
  /** 网络失败（请求超时、离线）。 */
  | 'NETWORK_FAILED'
  /** 该操作必须由服务端完成校验/发货，客户端不得自行判定。 */
  | 'SERVER_VERIFICATION_REQUIRED'
  /** 平台返回了未归类的错误；原始码在 `platformCode` / `platformMessage`。 */
  | 'PLATFORM_ERROR'
  /** 服务层内部错误（出现即为 bug）。 */
  | 'INTERNAL'

  // ── ads ──
  /** 广告未加载完成 / 被频次限制 / 启动期拦截。 */
  | 'AD_NOT_READY'
  /** 点位未在项目里声明。 */
  | 'AD_PLACEMENT_UNKNOWN'
  /** 触发项目声明的单点位频次上限。 */
  | 'AD_FREQUENCY_CAPPED'
  /** 需要服务端校验的奖励未通过校验。 */
  | 'AD_REWARD_UNVERIFIED'

  // ── account ──
  /** 登录失败。 */
  | 'AUTH_FAILED'
  /** 会话过期。 */
  | 'SESSION_EXPIRED'

  // ── commerce ──
  /** 支付失败。 */
  | 'PAY_FAILED'
  /** 订单待服务端确认。 */
  | 'ORDER_PENDING'

  // ── update ──
  /** 版本过旧，需强制更新。 */
  | 'UPDATE_REQUIRED'

  // ── remote-assets ──
  /** 资源包缺失。 */
  | 'PACK_NOT_FOUND'
  /** 资源包校验和失败。 */
  | 'PACK_CHECKSUM_MISMATCH'
  /** 资源包 manifest 的引擎版本 / 资源版本与当前不匹配，必须拒绝加载并回退本地。 */
  | 'PACK_VERSION_MISMATCH'
  /** 资源包安装会超出本地 Storage Budget，必须在下载前拒绝。 */
  | 'PACK_STORAGE_BUDGET_EXCEEDED'

  // ── compliance ──
  /** 未获得隐私政策 / 用户协议同意。 */
  | 'CONSENT_REQUIRED'

  // ── 渠道环境 ──
  /**
   * 渠道 SDK 未加载 / 处于禁用环境 / 域名被锁。
   *
   * 按 `docs/architecture/08-platform-services.md` §4，这类问题**应在适配层消化**，
   * 不应泄漏到业务；保留该错误码是为了诊断与兜底，业务不应针对它写分支。
   */
  | 'CHANNEL_DISABLED';

/** 全部服务层错误码常量表。顺序与 `ServiceErrorCode` 定义一致。 */
export const SERVICE_ERROR_CODES = [
  'CAPABILITY_UNAVAILABLE',
  'SERVICE_NOT_PROVIDED',
  'SERVICE_NOT_READY',
  'INVALID_ARGUMENT',
  'USER_CANCELLED',
  'PLATFORM_REJECTED',
  'NETWORK_FAILED',
  'SERVER_VERIFICATION_REQUIRED',
  'PLATFORM_ERROR',
  'INTERNAL',
  'AD_NOT_READY',
  'AD_PLACEMENT_UNKNOWN',
  'AD_FREQUENCY_CAPPED',
  'AD_REWARD_UNVERIFIED',
  'AUTH_FAILED',
  'SESSION_EXPIRED',
  'PAY_FAILED',
  'ORDER_PENDING',
  'UPDATE_REQUIRED',
  'PACK_NOT_FOUND',
  'PACK_CHECKSUM_MISMATCH',
  'PACK_VERSION_MISMATCH',
  'PACK_STORAGE_BUDGET_EXCEEDED',
  'CONSENT_REQUIRED',
  'CHANNEL_DISABLED',
] as const satisfies readonly ServiceErrorCode[];

/**
 * 服务层错误。
 *
 * 结构与 `packages/core/src/errors.ts` 的 `EngineError` 对齐（`code` / `details` / `hint`），
 * 但**是纯数据而非 Error 实例**——服务层在 P0–P3 只落类型，不提供构造与抛出逻辑。
 */
export interface ServiceError {
  /** 机器可读错误码。业务按 code 分支，不按错误类型或平台原始错误分支。 */
  readonly code: ServiceErrorCode;
  /** 错误归属的服务。 */
  readonly service: ServiceName;
  /** 面向人/AI 的描述。 */
  readonly message: string;
  /** 可操作的修复提示。 */
  readonly hint?: string;
  /** 结构化上下文，供 AI 与日志诊断。 */
  readonly details?: Readonly<Record<string, unknown>>;
  /** 平台/渠道原始错误码。**必须保留**，不丢失诊断信息。 */
  readonly platformCode?: number | string;
  /** 平台/渠道原始错误信息。 */
  readonly platformMessage?: string;
}

/**
 * 服务方法统一返回的判别联合。
 *
 * **为什么不用 throw**：服务层的能力缺失是常态（红线 14），
 * 用 throw 会让"缺失"与"bug"混在一起，业务容易漏处理。
 * 判别联合强制调用方显式处理失败分支。
 */
export type ServiceResult<TValue> =
  | { readonly ok: true; readonly value: TValue }
  | { readonly ok: false; readonly error: ServiceError };
