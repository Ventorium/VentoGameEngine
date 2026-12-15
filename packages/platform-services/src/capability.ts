/**
 * 服务层 Capability 模型。
 *
 * ## 语义
 *
 * Capability 描述的是**当前 Platform + Channel 组合**下某个服务/子能力是否可用
 * （ADR-0012 §3：一个运行实例 = 一个 Platform + 一个 Channel；AGENTS.md 红线 14）。
 * 它**不是**"平台能力清单"，也不是"接口是否存在"的同义词——
 * 接口永远存在（类型层），能力可以不存在（运行时如实报错）。
 *
 * ## 与 `packages/platform/src/types.ts` 的关系
 *
 * 平台适配层的 `PlatformCapabilities` 用 `readonly xxx: boolean` 表达运行时基础设施能力，
 * 结构是「扁平 readonly 记录，每个子能力一个条目」。本文件**沿用同一结构与命名风格**，
 * 唯一区别是值类型从 `boolean` 升级为判别联合 `Capability`：
 *
 * - 平台层不需要回答"为什么不可用"（基础设施要么有要么没有）；
 * - 服务层必须回答（红线 14 要求缺失时返回明确错误码，红线 22 要求渠道差异只由
 *   Capability 表达——业务拿不到渠道名，就只能靠 Capability 里的机器可读原因做决策）。
 *
 * 因此 `isCapabilityAvailable(c)` 与平台层的 `c === true` 语义等价，
 * 不存在"第二套能力模型"。
 *
 * ## 硬规则
 *
 * 1. **不得为了接口统一而伪造能力**（红线 14）：渠道没有的能力就是 `unavailable`，
 *    对应服务方法**不得存在**（类型上是可选方法），调用方必须先检查。
 * 2. **不得静默降级**：只有在适配层内部已完成降级、且降级后的行为对业务仍然成立时，
 *    才允许声明 `degraded`，并必须写明 `fallback`。
 * 3. **专属能力必须显式 opt-in**（ADR-0009 §1 第 2 层）：只有某平台/渠道才有的能力
 *    声明为 `opt-in`，业务必须显式引用 `extension` 并在项目 `services/` 目录登记。
 */

/** 服务名。用于错误归属、Capability 聚合与工具链静态检查。 */
export type ServiceName =
  | 'account'
  | 'ads'
  | 'commerce'
  | 'update'
  | 'remote-assets'
  | 'compliance'
  | 'social'
  | 'analytics'
  | 'gameplay-state';

/** 全部服务名常量表。顺序与 `ServiceName` 定义一致，供工具链枚举。 */
export const SERVICE_NAMES = [
  'account',
  'ads',
  'commerce',
  'update',
  'remote-assets',
  'compliance',
  'social',
  'analytics',
  'gameplay-state',
] as const satisfies readonly ServiceName[];

/**
 * 能力不可用 / 降级的机器可读原因。
 *
 * 业务按这些值分支，**不按渠道名分支**（红线 22）。
 * 枚举值刻意保持与平台无关：同一个原因可以出现在任何 Platform + Channel 组合上。
 */
export type CapabilityUnavailableReason =
  /** 当前组合确实不具备该能力。 */
  | 'NOT_SUPPORTED'
  /** 需要显式 opt-in 的专属扩展能力，能力本身存在但未启用。 */
  | 'REQUIRES_OPT_IN'
  /** 数据必须在隔离上下文处理，当前上下文（例如主域）读不到。 */
  | 'REQUIRES_ISOLATED_CONTEXT'
  /** 需要平台/渠道审核或开通后才能使用（例如广告流量主、支付权限）。 */
  | 'REQUIRES_PLATFORM_APPROVAL'
  /** 需要服务端配合（换发会话、服务端校验、服务端发货）。 */
  | 'REQUIRES_SERVER'
  /** 当前运行实例没有注入该服务的实现。 */
  | 'SERVICE_NOT_PROVIDED'
  /** 环境不可用（SDK 未加载、域名被锁、处于禁用环境）——应在适配层消化，不应泄漏到业务。 */
  | 'ENVIRONMENT_DISABLED'
  /** 原因未知。实现应当尽量避免使用；出现即说明适配层缺少核验。 */
  | 'UNKNOWN';

/** 能力完全可用。 */
export interface CapabilityAvailable {
  readonly status: 'available';
}

/** 能力不可用。必须给出机器可读原因。 */
export interface CapabilityUnavailable {
  readonly status: 'unavailable';
  readonly reason: CapabilityUnavailableReason;
  /** 面向人/AI 的补充说明（诊断用），不参与分支判断。 */
  readonly detail?: string;
}

/**
 * 能力降级可用。
 *
 * 只在"降级后的行为对业务仍然成立"时使用。`fallback` 必须写明降级后的实际行为，
 * 让业务能判断是否接受。**禁止**用 `degraded` 掩盖"其实做不到"。
 */
export interface CapabilityDegraded {
  readonly status: 'degraded';
  readonly reason: CapabilityUnavailableReason;
  /** 降级后的实际行为描述（机器可读标识或简短说明）。 */
  readonly fallback: string;
  readonly detail?: string;
}

/**
 * 能力存在但属于专属扩展，必须显式 opt-in。
 *
 * `extension` 是扩展键（`platform.extensions.*` / `channel.extensions.*` 的路径），
 * 业务使用前必须先做能力检查，并在项目 `services/` 目录登记使用点。
 */
export interface CapabilityOptIn {
  readonly status: 'opt-in';
  readonly extension: string;
  readonly detail?: string;
}

/** 单个子能力的可用性。 */
export type Capability =
  | CapabilityAvailable
  | CapabilityUnavailable
  | CapabilityDegraded
  | CapabilityOptIn;

/**
 * 类型守卫：能力是否完全可用。
 *
 * 纯函数、无副作用、不伪造能力——只读 `status`，不做任何探测或降级。
 * 等价于平台适配层 `PlatformCapabilities` 里的 `capability === true`。
 */
export function isCapabilityAvailable(capability: Capability): capability is CapabilityAvailable {
  return capability.status === 'available';
}
