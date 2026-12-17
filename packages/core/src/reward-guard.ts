/**
 * 奖励风控核心（纯核心、确定性、无平台依赖）。
 *
 * 对应 ADR-0012 §6.4：奖励风控归引擎。本模块提供两块可复用能力：
 *
 * 1. **频次上限**（与 `AdFrequencyCap` 结构兼容：`maxPerSession` / `maxPerDay` /
 *    `minIntervalMs`），按 UTC 自然日计数，时钟完全由调用方注入；
 * 2. **幂等发放 token**（防止广告回调重复 / 重试 / 网络重放导致的双发），并强制
 *    高价值奖励必须走服务端校验（与 `AdRewardGrantPolicy` 结构兼容）。
 *
 * 约束：
 * - 不依赖任何其他包 / 平台 / DOM / 第三方库；不读取系统时钟、不使用随机数；
 * - 所有参数校验失败抛 `EngineError`（`INVALID_ARGUMENT` / `NOT_FOUND` /
 *   `DUPLICATE_ID` / `CAPABILITY_UNAVAILABLE`），不抛原生异常类型；
 * - 非法配置**不修改任何状态**（原子校验）。
 *
 * 说明：本模块自动生成的 token 只是**幂等键**，不是安全凭据，不能用于鉴权或防伪。
 * `server-verified` 发放不信任调用方自报的 `verification` / `receipt`：必须注入
 * `verifyReceipt` 验签端口（由持有服务端密钥的上层实现），验签通过才发放；未注入
 * 端口或验签失败一律 fail closed（红线 19）。
 */

import { EngineError } from './errors';

/** 一个 UTC 自然日的毫秒数（用于 `dayKey = Math.floor(now / REWARD_DAY_MS)`）。 */
export const REWARD_DAY_MS = 86_400_000;

/**
 * 奖励发放策略。与 `platform-services` 的 `AdRewardGrantPolicy` 判别联合**结构兼容**，
 * 本包不依赖 `platform-services`，因此在此重新声明。
 */
export type RewardGrantPolicy =
  | { readonly policy: 'client-acknowledged' }
  | { readonly policy: 'server-verification-required' };

/** 单点位频次上限。与 `AdFrequencyCap` 结构兼容。 */
export interface RewardFrequencyCap {
  /** 单次会话内最多展示次数（非负整数）。 */
  readonly maxPerSession?: number;
  /** 自然日（UTC）内最多展示次数（非负整数）。 */
  readonly maxPerDay?: number;
  /** 两次展示的最小间隔（毫秒，非负整数）。`now - lastShown < minIntervalMs` 拒绝，等号允许。 */
  readonly minIntervalMs?: number;
}

/** 单点位风控策略。 */
export interface RewardPolicy extends RewardFrequencyCap {
  /**
   * 奖励发放策略；缺省视为 `client-acknowledged`。
   * 高价值奖励（付费货币、跨账号资产）必须声明 `server-verification-required`。
   */
  readonly grantPolicy?: RewardGrantPolicy;
}

/** 验签上下文：让上层可绑定 token / placement / payload 校验 receipt，防重放与串位。 */
export interface ReceiptVerificationContext {
  readonly receipt: string;
  readonly token: string;
  readonly placementId: string;
  readonly payload?: unknown;
}

/**
 * 服务端凭据验签端口。由持有服务端密钥 / 校验能力的上层注入；本模块只调用并信任其
 * 布尔结论，不自行解析 receipt。实现必须：
 * - 在服务端或通过可信通道校验 receipt 的签名 / 有效期 / 一次性状态；
 * - 对任何无法确证的凭据返回 `false`（fail closed），不得仅凭非空字符串返回 `true`。
 * 验签函数抛错按发放失败处理（`INTERNAL`），不消费 token。
 */
export type ReceiptVerifier = (context: ReceiptVerificationContext) => boolean;

export interface RewardGuardOptions {
  /**
   * 毫秒时间源（返回非负有限数）。不注入时，所有需要时间的 API 必须显式传 `now` 参数；
   * 两者都没有会抛 `INVALID_ARGUMENT`。
   */
  readonly now?: () => number;
  /** 初始点位策略；任一非法时构造原子失败，不创建部分状态。 */
  readonly placements?: Readonly<Record<string, RewardPolicy>>;
  /**
   * `server-verified` 凭据验签端口。未注入时任何 `server-verified` 发放都 fail closed
   * （`CAPABILITY_UNAVAILABLE`），客户端自报的 verification / 任意 receipt 均无法通过。
   */
  readonly verifyReceipt?: ReceiptVerifier;
}

/** `allowed: false` 时触发的限制类型。 */
export type RewardCheckCap = 'maxPerSession' | 'maxPerDay' | 'minIntervalMs' | 'clock-regression';

/** 频次检查通过（`recorded` 表示本次是否已计入一次展示）。 */
export interface RewardCheckAllowed {
  readonly allowed: true;
  readonly recorded: boolean;
  readonly placementId: string;
  readonly now: number;
  readonly dayKey: number;
  readonly sessionCount: number;
  readonly dayCount: number;
  readonly lastShownMs: number | null;
  /** 会话内剩余次数；未声明 `maxPerSession` 时为 null。 */
  readonly remainingSession: number | null;
  /** 当日剩余次数；未声明 `maxPerDay` 时为 null。 */
  readonly remainingDay: number | null;
}

/** 频次检查拒绝（`recorded` 恒为 false，且不会修改计数）。 */
export interface RewardCheckDenied {
  readonly allowed: false;
  readonly recorded: false;
  readonly placementId: string;
  readonly now: number;
  readonly dayKey: number;
  readonly sessionCount: number;
  readonly dayCount: number;
  readonly lastShownMs: number | null;
  readonly reason: 'frequency-capped';
  readonly cap: RewardCheckCap;
  /** 触发限制的阈值；`clock-regression` 时为 null。 */
  readonly limit: number | null;
  /** 当前计数 / 间隔；`clock-regression` 时为 null。 */
  readonly current: number | null;
  /** 下次可用的绝对时间戳（毫秒）；需要 `resetSession()` 或无时间解时为 null。 */
  readonly nextAvailableAtMs: number | null;
  /** 距离下次可用的毫秒数；无法用时间表达时为 null。 */
  readonly retryAfterMs: number | null;
}

export type RewardCheckResult = RewardCheckAllowed | RewardCheckDenied;

export interface RewardPlacementStats {
  readonly placementId: string;
  readonly policy: RewardPolicy;
  readonly sessionCount: number;
  /** 最近一次记录的 UTC 日序号；尚未记录时为 null。 */
  readonly dayKey: number | null;
  readonly dayCount: number;
  readonly lastShownMs: number | null;
  readonly totalViews: number;
  readonly issuedTokens: number;
  readonly grantedTokens: number;
}

export interface IssueTokenOptions {
  /** 显式指定 token；省略时确定性生成 `rg-<placementId>-<seq>`。 */
  readonly token?: string;
}

export interface RewardToken {
  readonly token: string;
  readonly placementId: string;
}

/** 奖励凭据校验级别（与 `AdRewardGrant` 的 `verification` 三态一致）。 */
export type RewardVerification = 'client-only' | 'server-required' | 'server-verified';

/**
 * 发放输入。字段与 `AdRewardGrant` 结构兼容（`placementId` 可选，若提供必须与参数一致）。
 * `payload` 应为可序列化的普通数据；重复调用时用于结构等价比较（不参与发放）。
 */
export interface RewardGrantInput {
  readonly verification: RewardVerification;
  /** `server-verified` 必填：非空凭据。 */
  readonly receipt?: string;
  /** 可选：若提供必须与 `token` 参数一致。 */
  readonly token?: string;
  /** 可选：若提供必须与 `placementId` 参数一致。 */
  readonly placementId?: string;
  /** 业务自定义可序列化负载，用于重复回调一致性比对。 */
  readonly payload?: unknown;
  /** 毫秒时间（未注入时钟时必须提供）。 */
  readonly now?: number;
}

/** 已发放记录（首次发放时冻结记录，重复调用返回同一记录）。 */
export interface RewardGrantRecord {
  readonly token: string;
  readonly placementId: string;
  readonly verification: RewardVerification;
  readonly receipt?: string;
  readonly payload?: unknown;
  readonly grantedAtMs: number;
}

export type RewardGrantResult =
  | {
      readonly status: 'granted';
      readonly first: true;
      readonly placementId: string;
      readonly record: RewardGrantRecord;
    }
  | {
      readonly status: 'duplicate';
      readonly first: false;
      readonly placementId: string;
      readonly record: RewardGrantRecord;
      /** 重复调用的 `payload` 与首次记录是否结构等价。 */
      readonly payloadMatched: boolean;
    };

export interface ConsumeGrantOptions {
  readonly placementId?: string;
  readonly payload?: unknown;
  /** 缺省 `'client-only'`。 */
  readonly verification?: RewardVerification;
  readonly receipt?: string;
  readonly now?: number;
}

interface PlacementState {
  policy: RewardPolicy;
  sessionCount: number;
  dayKey: number | null;
  dayCount: number;
  lastShownMs: number | null;
  totalViews: number;
}

interface TokenState {
  readonly token: string;
  readonly placementId: string;
  consumed: boolean;
  record: RewardGrantRecord | null;
}

interface Evaluation {
  readonly placementId: string;
  readonly state: PlacementState;
  readonly now: number;
  readonly dayKey: number;
  readonly dayCount: number;
  readonly denied: RewardCheckDenied | null;
}

const PLACEMENT_ID_HINT = '传入 configurePlacement 注册过的非空 placement ID';
const NOW_HINT = '构造 RewardGuard 时注入 now: () => number，或在调用时传入毫秒时间参数 now';

function invalidArgument(
  message: string,
  details: Readonly<Record<string, unknown>>,
  hint: string,
): EngineError {
  return new EngineError('INVALID_ARGUMENT', message, { details, hint });
}

function validatePlacementId(id: unknown, path = 'placementId'): string {
  if (typeof id !== 'string' || id.trim().length === 0) {
    throw invalidArgument(
      'placementId must be a non-empty string',
      { path, placementId: id },
      PLACEMENT_ID_HINT,
    );
  }
  return id;
}

function validateNonNegativeInteger(value: unknown, field: string, path: string): number | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    !Number.isSafeInteger(value) ||
    value < 0
  ) {
    throw invalidArgument(
      `${field} must be a non-negative safe integer`,
      { path, field, value },
      `修正 ${path} 为非负整数（毫秒 / 次数），或省略该字段`,
    );
  }
  return value === 0 ? 0 : value;
}

function validateGrantPolicy(value: unknown, path: string): RewardGrantPolicy | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'object' || value === null) {
    throw invalidArgument(
      'grantPolicy must be { policy: "client-acknowledged" | "server-verification-required" }',
      { path, value },
      '使用与 AdRewardGrantPolicy 相同的判别联合形状',
    );
  }
  const policy = (value as Record<string, unknown>).policy;
  if (policy !== 'client-acknowledged' && policy !== 'server-verification-required') {
    throw invalidArgument(
      `unsupported grantPolicy.policy: ${String(policy)}`,
      { path: `${path}.policy`, policy },
      'grantPolicy.policy 只能是 client-acknowledged 或 server-verification-required',
    );
  }
  return policy === 'client-acknowledged'
    ? { policy: 'client-acknowledged' }
    : { policy: 'server-verification-required' };
}

function validatePolicy(raw: unknown, path: string): RewardPolicy {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw invalidArgument(
      'placement policy must be an object',
      { path, value: raw },
      '传入 { maxPerSession?, maxPerDay?, minIntervalMs?, grantPolicy? }',
    );
  }
  const record = raw as Record<string, unknown>;
  const maxPerSession = validateNonNegativeInteger(
    record.maxPerSession,
    'maxPerSession',
    `${path}.maxPerSession`,
  );
  const maxPerDay = validateNonNegativeInteger(record.maxPerDay, 'maxPerDay', `${path}.maxPerDay`);
  const minIntervalMs = validateNonNegativeInteger(
    record.minIntervalMs,
    'minIntervalMs',
    `${path}.minIntervalMs`,
  );
  const grantPolicy = validateGrantPolicy(record.grantPolicy, `${path}.grantPolicy`);

  const normalized: {
    maxPerSession?: number;
    maxPerDay?: number;
    minIntervalMs?: number;
    grantPolicy?: RewardGrantPolicy;
  } = {};
  if (maxPerSession !== undefined) normalized.maxPerSession = maxPerSession;
  if (maxPerDay !== undefined) normalized.maxPerDay = maxPerDay;
  if (minIntervalMs !== undefined) normalized.minIntervalMs = minIntervalMs;
  if (grantPolicy !== undefined) normalized.grantPolicy = grantPolicy;
  return normalized;
}

function validateNow(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw invalidArgument(
      'now must be a finite non-negative number (milliseconds)',
      { path: 'now', value },
      NOW_HINT,
    );
  }
  return value === 0 ? 0 : value;
}

function validateToken(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw invalidArgument(
      'token must be a non-empty string',
      { path: 'token', token: value },
      '通过 issueToken / registerGrantToken 登记非空幂等 token',
    );
  }
  return value;
}

function validateVerification(value: unknown, path: string): RewardVerification {
  if (value !== 'client-only' && value !== 'server-required' && value !== 'server-verified') {
    throw invalidArgument(
      'verification must be client-only | server-required | server-verified',
      { path, verification: value },
      '传入与 AdRewardGrant.verification 一致的三态之一',
    );
  }
  return value;
}

function validateReceipt(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw invalidArgument(
      'server-verified grant requires a non-empty receipt',
      { path: 'grant.receipt', receipt: value },
      '服务端校验通过后返回的 receipt 必须是非空字符串',
    );
  }
  return value;
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a === 'number' && typeof b === 'number' && Number.isNaN(a) && Number.isNaN(b)) {
    return true;
  }
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  for (const key of leftKeys) {
    if (!Object.prototype.hasOwnProperty.call(right, key)) return false;
    if (!deepEqual(left[key], right[key])) return false;
  }
  return true;
}

function copyPolicy(policy: RewardPolicy): RewardPolicy {
  const copy: {
    maxPerSession?: number;
    maxPerDay?: number;
    minIntervalMs?: number;
    grantPolicy?: RewardGrantPolicy;
  } = {};
  if (policy.maxPerSession !== undefined) copy.maxPerSession = policy.maxPerSession;
  if (policy.maxPerDay !== undefined) copy.maxPerDay = policy.maxPerDay;
  if (policy.minIntervalMs !== undefined) copy.minIntervalMs = policy.minIntervalMs;
  if (policy.grantPolicy !== undefined) {
    copy.grantPolicy =
      policy.grantPolicy.policy === 'client-acknowledged'
        ? { policy: 'client-acknowledged' }
        : { policy: 'server-verification-required' };
  }
  return copy;
}

/**
 * 确定性奖励风控器：单点位频次上限 + 幂等发放 token + 高价值奖励服务端校验强制。
 *
 * 语义约定（测试与实现共同遵循）：
 * - 时间完全由构造参数 `now` 或调用参数 `now` 提供；按 UTC 日切分
 *   `dayKey = Math.floor(now / REWARD_DAY_MS)`；
 * - `check()` 只读；`recordView()` 原子：先检查，拒绝时不计数，通过时才更新
 *   session / day / lastShown / totalViews；
 * - `minIntervalMs` 边界：`now - lastShown < minIntervalMs` 拒绝，等号允许；
 * - 时钟回拨（`now < lastShown`）不崩溃、不清空计数，按 `frequency-capped` +
 *   `cap: 'clock-regression'` 拒绝，直到时间回到 `>= lastShown`；
 * - `resetSession()` 只重置会话计数，不影响当日计数与 `lastShown`；
 * - 同一 placement 的计数独立；修改策略不清空既有计数（防止通过重配绕过上限）。
 */
export class RewardGuard {
  private readonly clock: (() => number) | undefined;
  private readonly verifyReceipt: ReceiptVerifier | undefined;
  private readonly placements = new Map<string, PlacementState>();
  private readonly tokens = new Map<string, TokenState>();
  private nextTokenSeq = 1;

  constructor(options: RewardGuardOptions = {}) {
    if (typeof options !== 'object' || options === null) {
      throw invalidArgument('RewardGuard options must be an object', { path: 'options' }, '传入 { now?, placements?, verifyReceipt? }');
    }
    if (options.now !== undefined && typeof options.now !== 'function') {
      throw invalidArgument('options.now must be a function returning milliseconds', { path: 'now', value: typeof options.now }, NOW_HINT);
    }
    if (options.verifyReceipt !== undefined && typeof options.verifyReceipt !== 'function') {
      throw invalidArgument(
        'options.verifyReceipt must be a function returning boolean',
        { path: 'verifyReceipt', value: typeof options.verifyReceipt },
        '注入 (context) => boolean 的服务端验签端口；不可信实现应返回 false',
      );
    }
    this.clock = options.now;
    this.verifyReceipt = options.verifyReceipt;

    const placements = options.placements;
    if (placements !== undefined) {
      if (typeof placements !== 'object' || placements === null || Array.isArray(placements)) {
        throw invalidArgument('options.placements must be a plain record of placement policies', { path: 'placements' }, '传入 { [placementId]: RewardPolicy }');
      }
      // 先全部校验，再统一写入：任一非法时构造失败且不产生部分状态。
      const validated: Array<{ readonly id: string; readonly policy: RewardPolicy }> = [];
      for (const [rawId, rawPolicy] of Object.entries(placements)) {
        const id = validatePlacementId(rawId, `placements.${rawId}`);
        const policy = validatePolicy(rawPolicy, `placements.${rawId}`);
        validated.push({ id, policy });
      }
      for (const entry of validated) {
        this.placements.set(entry.id, {
          policy: entry.policy,
          sessionCount: 0,
          dayKey: null,
          dayCount: 0,
          lastShownMs: null,
          totalViews: 0,
        });
      }
    }
  }

  /**
   * 注册或更新点位策略。策略更新保留既有计数（防止重配绕过上限）。
   * 非法 id / 策略抛 `INVALID_ARGUMENT`，不修改状态。
   */
  configurePlacement(placementId: string, policy: RewardPolicy): void {
    const id = validatePlacementId(placementId);
    const normalized = validatePolicy(policy, `placements.${id}`);
    const existing = this.placements.get(id);
    if (existing) {
      existing.policy = normalized;
      return;
    }
    this.placements.set(id, {
      policy: normalized,
      sessionCount: 0,
      dayKey: null,
      dayCount: 0,
      lastShownMs: null,
      totalViews: 0,
    });
  }

  /** 只读检查当前是否允许展示；不修改任何状态。未知 placement 抛 `NOT_FOUND`。 */
  check(placementId: string, now?: number): RewardCheckResult {
    const id = validatePlacementId(placementId);
    const evaluation = this.evaluate(id, now);
    if (evaluation.denied) return evaluation.denied;
    return this.allowedResult(evaluation, false);
  }

  /**
   * 原子记录一次展示：先检查，拒绝时不计数并返回拒绝结果；通过时更新
   * session / day / lastShown / totalViews 并返回 `recorded: true`。
   */
  recordView(placementId: string, now?: number): RewardCheckResult {
    const id = validatePlacementId(placementId);
    const evaluation = this.evaluate(id, now);
    if (evaluation.denied) return evaluation.denied;

    const state = evaluation.state;
    state.sessionCount += 1;
    if (state.dayKey === evaluation.dayKey) {
      state.dayCount += 1;
    } else {
      state.dayKey = evaluation.dayKey;
      state.dayCount = 1;
    }
    state.lastShownMs = evaluation.now;
    state.totalViews += 1;

    const recorded: Evaluation = {
      placementId: id,
      state,
      now: evaluation.now,
      dayKey: evaluation.dayKey,
      dayCount: state.dayCount,
      denied: null,
    };
    return this.allowedResult(recorded, true);
  }

  /** 重置所有点位的会话计数（不影响当日计数与 `lastShown`）。 */
  resetSession(): void {
    for (const state of this.placements.values()) {
      state.sessionCount = 0;
    }
  }

  /** 读取点位计数与策略快照；未知 placement 抛 `NOT_FOUND`。 */
  getStats(placementId: string): RewardPlacementStats {
    const id = validatePlacementId(placementId);
    const state = this.requirePlacement(id);
    let issuedTokens = 0;
    let grantedTokens = 0;
    for (const entry of this.tokens.values()) {
      if (entry.placementId !== id) continue;
      issuedTokens += 1;
      if (entry.consumed) grantedTokens += 1;
    }
    return {
      placementId: id,
      policy: copyPolicy(state.policy),
      sessionCount: state.sessionCount,
      dayKey: state.dayKey,
      dayCount: state.dayCount,
      lastShownMs: state.lastShownMs,
      totalViews: state.totalViews,
      issuedTokens,
      grantedTokens,
    };
  }

  /**
   * 为点位登记一个新的幂等 token。
   * 省略 `options.token` 时确定性生成 `rg-<placementId>-<seq>`（seq 从 1 单调递增）。
   * 显式 token 必须非空且未被登记；重复登记抛 `DUPLICATE_ID`。
   */
  issueToken(placementId: string, options: IssueTokenOptions = {}): RewardToken {
    const id = validatePlacementId(placementId);
    this.requirePlacement(id);
    if (options.token !== undefined) {
      return this.registerGrantToken(options.token, id);
    }
    let token: string;
    do {
      token = `rg-${id}-${this.nextTokenSeq}`;
      this.nextTokenSeq += 1;
    } while (this.tokens.has(token));
    this.tokens.set(token, { token, placementId: id, consumed: false, record: null });
    return { token, placementId: id };
  }

  /**
   * 显式登记 token（适配器 / 业务准备发放时调用）。校验非空、placement 存在且 token 未登记。
   */
  registerGrantToken(token: string, placementId: string): RewardToken {
    const normalizedToken = validateToken(token);
    const id = validatePlacementId(placementId);
    this.requirePlacement(id);
    if (this.tokens.has(normalizedToken)) {
      throw new EngineError('DUPLICATE_ID', `grant token already registered: ${normalizedToken}`, {
        details: { path: 'token', token: normalizedToken, placementId: id },
        hint: '每个幂等 token 只能登记一次；重复回调请直接用原 token 消费',
      });
    }
    this.tokens.set(normalizedToken, {
      token: normalizedToken,
      placementId: id,
      consumed: false,
      record: null,
    });
    return { token: normalizedToken, placementId: id };
  }

  /**
   * 消费 token：首次调用返回 `status: 'granted'` 并记录；之后重复调用返回
   * `status: 'duplicate'`（不重复发放，返回首次记录）；未知 token 抛 `NOT_FOUND`。
   *
   * - 点位策略为 `server-verification-required` 时，只有 `verification: 'server-verified'`
   *   且带非空 `receipt` 才允许首次发放，否则抛 `CAPABILITY_UNAVAILABLE`（未消费 token）；
   * - `payload` 不一致不会二次发放，返回原记录并标记 `payloadMatched: false`；
   * - 已消费 token 的重复调用先于策略校验返回 duplicate（保持幂等、不因重试报错）。
   */
  consumeGrant(token: string, options: ConsumeGrantOptions = {}): RewardGrantResult {
    const normalizedToken = validateToken(token);
    const entry = this.tokens.get(normalizedToken);
    if (entry === undefined) {
      throw new EngineError('NOT_FOUND', `grant token not registered: ${normalizedToken}`, {
        details: { path: 'token', token: normalizedToken },
        hint: '先调用 issueToken / registerGrantToken 登记 token',
      });
    }
    if (options.placementId !== undefined) {
      const expected = validatePlacementId(options.placementId);
      if (expected !== entry.placementId) {
        throw invalidArgument(
          `token belongs to placement "${entry.placementId}", not "${expected}"`,
          { path: 'placementId', token: normalizedToken, expected: entry.placementId, actual: expected },
          '传入与 token 登记时一致的 placementId',
        );
      }
    }

    if (entry.consumed && entry.record !== null) {
      return {
        status: 'duplicate',
        first: false,
        placementId: entry.placementId,
        record: entry.record,
        payloadMatched: deepEqual(entry.record.payload, options.payload),
      };
    }

    const verification = validateVerification(options.verification ?? 'client-only', 'grant.verification');
    const state = this.requirePlacement(entry.placementId);
    const requiresServer = state.policy.grantPolicy?.policy === 'server-verification-required';
    if (requiresServer && verification !== 'server-verified') {
      throw new EngineError(
        'CAPABILITY_UNAVAILABLE',
        `placement "${entry.placementId}" requires server-verified reward grant`,
        {
          details: {
            path: 'grant.verification',
            placementId: entry.placementId,
            token: normalizedToken,
            requiredPolicy: 'server-verification-required',
            providedVerification: verification,
          },
          hint: '高价值奖励必须由服务端校验通过后凭 server-verified receipt 发放；客户端回调不足',
        },
      );
    }
    const receipt = verification === 'server-verified' ? validateReceipt(options.receipt) : undefined;

    // 红线 19：任何 server-verified 发放都必须经注入的验签端口确证。
    // 调用方自报的 verification / 任意非空 receipt 都不能自证；未注入端口或验签失败 fail closed。
    // 验签在任何状态写入前完成，失败不消费 token。
    if (verification === 'server-verified') {
      if (this.verifyReceipt === undefined) {
        throw new EngineError(
          'CAPABILITY_UNAVAILABLE',
          'server-verified reward grant requires an injected verifyReceipt verifier',
          {
            details: {
              path: 'options.verifyReceipt',
              placementId: entry.placementId,
              token: normalizedToken,
            },
            hint: '构造 RewardGuard 时注入持有服务端密钥的 verifyReceipt 端口；客户端不能自证高价值奖励',
          },
        );
      }
      let verified: boolean;
      try {
        verified = this.verifyReceipt({
          receipt: receipt!,
          token: normalizedToken,
          placementId: entry.placementId,
          ...(options.payload === undefined ? {} : { payload: options.payload }),
        });
      } catch (err) {
        throw new EngineError('INTERNAL', 'injected verifyReceipt verifier threw', {
          cause: err,
          details: { path: 'options.verifyReceipt', placementId: entry.placementId, token: normalizedToken },
        });
      }
      if (verified !== true) {
        throw new EngineError(
          'CAPABILITY_UNAVAILABLE',
          'server-verified receipt failed verification',
          {
            details: {
              path: 'grant.receipt',
              placementId: entry.placementId,
              token: normalizedToken,
            },
            hint: 'receipt 未通过服务端验签（签名/有效期/一次性校验失败）；不得发放高价值奖励',
          },
        );
      }
    }
    const grantedAtMs = this.resolveNow(options.now);

    const record: RewardGrantRecord = {
      token: normalizedToken,
      placementId: entry.placementId,
      verification,
      ...(receipt === undefined ? {} : { receipt }),
      ...(options.payload === undefined ? {} : { payload: options.payload }),
      grantedAtMs,
    };
    entry.consumed = true;
    entry.record = record;
    return {
      status: 'granted',
      first: true,
      placementId: entry.placementId,
      record,
    };
  }

  /**
   * 按点位策略校验并幂等发放奖励（`consumeGrant` 的带 placement 校验入口）。
   * 字段与 `AdRewardGrant` 结构兼容；高价值点位（`server-verification-required`）
   * 必须传 `verification: 'server-verified'` + 非空 `receipt`。
   */
  grant(placementId: string, token: string, grant: RewardGrantInput): RewardGrantResult {
    const id = validatePlacementId(placementId);
    this.requirePlacement(id);
    const normalizedToken = validateToken(token);
    const entry = this.tokens.get(normalizedToken);
    if (entry === undefined) {
      throw new EngineError('NOT_FOUND', `grant token not registered: ${normalizedToken}`, {
        details: { path: 'token', token: normalizedToken, placementId: id },
        hint: '先调用 issueToken / registerGrantToken 登记 token',
      });
    }
    if (entry.placementId !== id) {
      throw invalidArgument(
        `token belongs to placement "${entry.placementId}", not "${id}"`,
        { path: 'placementId', token: normalizedToken, expected: entry.placementId, actual: id },
        '使用该 token 登记时对应的 placement 发放',
      );
    }
    if (typeof grant !== 'object' || grant === null) {
      throw invalidArgument(
        'grant must be an object with verification',
        { path: 'grant', value: grant },
        '传入 { verification, receipt?, payload? }（与 AdRewardGrant 结构兼容）',
      );
    }
    if (grant.placementId !== undefined && grant.placementId !== id) {
      throw invalidArgument(
        `grant.placementId "${String(grant.placementId)}" does not match "${id}"`,
        { path: 'grant.placementId', placementId: id, grantPlacementId: grant.placementId, token: normalizedToken },
        'grant.placementId 与参数 placementId 保持一致',
      );
    }
    if (grant.token !== undefined && grant.token !== normalizedToken) {
      throw invalidArgument(
        'grant.token does not match the token argument',
        { path: 'grant.token', token: normalizedToken, grantToken: grant.token },
        'grant.token 与参数 token 保持一致',
      );
    }
    validateVerification(grant.verification, 'grant.verification');
    return this.consumeGrant(normalizedToken, {
      placementId: id,
      payload: grant.payload,
      verification: grant.verification,
      ...(grant.receipt === undefined ? {} : { receipt: grant.receipt }),
      ...(grant.now === undefined ? {} : { now: grant.now }),
    });
  }

  private requirePlacement(placementId: string): PlacementState {
    const state = this.placements.get(placementId);
    if (state === undefined) {
      throw new EngineError('NOT_FOUND', `reward placement not configured: ${placementId}`, {
        details: { placementId, path: 'placementId' },
        hint: '先调用 configurePlacement(id, policy) 或在构造 options.placements 中声明',
      });
    }
    return state;
  }

  private resolveNow(nowArg?: number): number {
    if (nowArg !== undefined) return validateNow(nowArg);
    if (this.clock === undefined) {
      throw invalidArgument(
        'no clock available for RewardGuard',
        { path: 'now' },
        NOW_HINT,
      );
    }
    let value: unknown;
    try {
      value = this.clock();
    } catch (err) {
      throw new EngineError('INTERNAL', 'injected RewardGuard clock threw', {
        cause: err,
        details: { path: 'now' },
      });
    }
    return validateNow(value);
  }

  private evaluate(placementId: string, nowArg?: number): Evaluation {
    const state = this.requirePlacement(placementId);
    const now = this.resolveNow(nowArg);
    const dayKey = Math.floor(now / REWARD_DAY_MS);
    const policy = state.policy;
    const sessionCount = state.sessionCount;
    const dayCount = state.dayKey === dayKey ? state.dayCount : 0;

    const denied = (
      cap: RewardCheckCap,
      current: number | null,
      limit: number | null,
      nextAvailableAtMs: number | null,
      retryAfterMs: number | null,
    ): Evaluation => ({
      placementId,
      state,
      now,
      dayKey,
      dayCount,
      denied: {
        allowed: false,
        recorded: false,
        placementId,
        now,
        dayKey,
        sessionCount,
        dayCount,
        lastShownMs: state.lastShownMs,
        reason: 'frequency-capped',
        cap,
        current,
        limit,
        nextAvailableAtMs,
        retryAfterMs,
      },
    });

    if (policy.maxPerSession !== undefined && sessionCount >= policy.maxPerSession) {
      return denied('maxPerSession', sessionCount, policy.maxPerSession, null, null);
    }

    if (state.lastShownMs !== null && now < state.lastShownMs) {
      const next =
        policy.minIntervalMs === undefined
          ? state.lastShownMs
          : state.lastShownMs + policy.minIntervalMs;
      return denied('clock-regression', null, null, next, Math.max(0, next - now));
    }

    if (policy.maxPerDay !== undefined && dayCount >= policy.maxPerDay) {
      const next = (dayKey + 1) * REWARD_DAY_MS;
      return denied('maxPerDay', dayCount, policy.maxPerDay, next, Math.max(0, next - now));
    }

    if (
      policy.minIntervalMs !== undefined &&
      state.lastShownMs !== null &&
      now - state.lastShownMs < policy.minIntervalMs
    ) {
      const next = state.lastShownMs + policy.minIntervalMs;
      return denied(
        'minIntervalMs',
        now - state.lastShownMs,
        policy.minIntervalMs,
        next,
        Math.max(0, next - now),
      );
    }

    return { placementId, state, now, dayKey, dayCount, denied: null };
  }

  private allowedResult(evaluation: Evaluation, recorded: boolean): RewardCheckAllowed {
    const state = evaluation.state;
    const policy = state.policy;
    const sessionCount = state.sessionCount;
    const dayCount = recorded ? state.dayCount : evaluation.dayCount;
    return {
      allowed: true,
      recorded,
      placementId: evaluation.placementId,
      now: evaluation.now,
      dayKey: evaluation.dayKey,
      sessionCount,
      dayCount,
      lastShownMs: state.lastShownMs,
      remainingSession:
        policy.maxPerSession === undefined ? null : Math.max(0, policy.maxPerSession - sessionCount),
      remainingDay:
        policy.maxPerDay === undefined ? null : Math.max(0, policy.maxPerDay - dayCount),
    };
  }
}
