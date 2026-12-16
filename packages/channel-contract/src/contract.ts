/**
 * 共享广告渠道契约测试套件（Mock 渠道与真实渠道适配器共用同一组不变量）。
 *
 * 用法：
 * ```ts
 * import { runAdsContractSuite } from '@ventogame/channel-contract';
 *
 * runAdsContractSuite({
 *   describeName: 'my-channel ads 契约',
 *   config: { version: 1, placements: [...] }, // services/ads.json 解析结果
 *   createService: () => createMyAdsService({ ... }),
 *   // 可选：脚本化驱动。Mock 直接映射到 enqueue* / setPlacementReady；
 *   // 真实渠道用伪造 SDK 驱动同一脚本语义。不提供 driver 时跳过脚本化用例，
 *   // 通用不变量（结构 / 方法存在性 / 不 throw / 能力一致 / 非法参数）仍会执行。
 *   driver: {
 *     scriptShow: ..., scriptPreload: ..., scriptBanner: ..., setReady: ..., getShowCount: ...,
 *     // 可选：声明测试替身能如实表达的语义（真实平台回调本身无法区分某些结果时）
 *     support: { ... },
 *     expectedPlatformFields: ...,
 *   },
 * });
 * ```
 *
 * 本包只用于测试 / 验收（依赖 `bun:test`），**不得进入运行包**。
 * 依赖方向：仅 `@ventogame/platform-services`（类型契约）+ `bun:test`（测试工具）；
 * 不含 engine / core / DOM / Node / 随机 / wall clock / 计时器。
 */

import { beforeEach, describe, expect, test } from 'bun:test';

import {
  SERVICE_ERROR_CODES,
  isCapabilityAvailable,
  type AdNotShownReason,
  type AdOutcome,
  type AdPlacementDeclaration,
  type AdResult,
  type AdsCapabilities,
  type AdsService,
  type BannerHandle,
  type Capability,
  type RewardConfirmDecision,
  type ServiceError,
  type ServiceErrorCode,
  type ServiceResult,
} from '@ventogame/platform-services';

/** `not_shown` 合法原因全集（与 platform-services 的 `AdNotShownReason` 一致）。 */
export const ADS_CONTRACT_NOT_SHOWN_REASONS: readonly AdNotShownReason[] = [
  'no-fill',
  'not-ready',
  'frequency-capped',
  'startup-blocked',
  'placement-disabled',
  'confirm-declined',
  'unknown',
];

/** 广告四态全集。 */
export const ADS_CONTRACT_SHOW_OUTCOMES: readonly AdOutcome[] = ['viewed', 'dismissed', 'not_shown', 'error'];

const SERVICE_ERROR_CODE_SET: ReadonlySet<string> = new Set<string>(SERVICE_ERROR_CODES);
const CAPABILITY_STATUSES: readonly string[] = ['available', 'unavailable', 'degraded', 'opt-in'];
const SHOW_OUTCOMES: readonly string[] = ['viewed', 'dismissed', 'not_shown', 'error'];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function cloneJson<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => cloneJson(item)) as T;
  }
  if (isPlainObject(value)) {
    const output: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      const child = value[key];
      if (child !== undefined) {
        output[key] = cloneJson(child);
      }
    }
    return output as T;
  }
  return value;
}

export interface AdsContractConfig {
  readonly version?: number;
  readonly placements: readonly AdPlacementDeclaration[];
}

export type AdsContractShowStep =
  | {
      readonly outcome: 'viewed';
      readonly token?: string;
      readonly receipt?: string;
      readonly platformCode?: number | string;
      readonly platformMessage?: string;
    }
  | { readonly outcome: 'dismissed'; readonly platformCode?: number | string; readonly platformMessage?: string }
  | {
      readonly outcome: 'not_shown';
      readonly reason: AdNotShownReason;
      readonly platformCode?: number | string;
      readonly platformMessage?: string;
    }
  | {
      readonly outcome: 'error';
      readonly code: ServiceErrorCode;
      readonly message?: string;
      readonly hint?: string;
      readonly platformCode?: number | string;
      readonly platformMessage?: string;
    };

export type AdsContractPreloadStep =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: ServiceErrorCode; readonly message?: string; readonly hint?: string };

export type AdsContractBannerStep =
  | { readonly ok: true; readonly handleId?: string }
  | { readonly ok: false; readonly code: ServiceErrorCode; readonly message?: string; readonly hint?: string };

/** 期望在结果顶层（以及 error 四态内）保留的平台原始字段。 */
export interface AdsContractExpectedPlatformFields {
  readonly platformCode?: number | string;
  readonly platformMessage?: string;
}

/**
 * 脚本驱动能如实表达的语义声明（可选）。
 *
 * 真实渠道的平台回调本身可能无法区分某些四态（例如插屏广告关闭没有 `isEnded`，
 * 无法区分 viewed / dismissed），成功关闭回调也不携带平台错误码。此时驱动可显式缩小
 * 脚本化覆盖范围；这**不会**跳过通用不变量（无 driver 也会执行的结构 / 能力 / 非法参数用例）。
 * 缺省值均表示 Mock 风格的「全量支持」。
 */
export interface AdsContractDriverSupport {
  /** 可脚本化的 outcome；缺省四种全部。 */
  readonly scriptedOutcomes?: {
    readonly rewarded?: readonly AdOutcome[];
    readonly interstitial?: readonly AdOutcome[];
  };
  /** 可注入并在结果中保留 `platformCode` / `platformMessage` 的 outcome；缺省四种全部。 */
  readonly platformFieldOutcomes?: {
    readonly rewarded?: readonly AdOutcome[];
    readonly interstitial?: readonly AdOutcome[];
  };
  /**
   * 是否支持「未就绪 → not_shown + not-ready → preload 成功后恢复」的脚本语义。
   * 缺省 `true`（Mock 行为）；真实渠道若平台不区分未就绪状态可声明 `false`。
   */
  readonly preloadNotReadyFlow?: boolean;
  /**
   * 脚本化错误是否原样透传 `code` / `message` / `hint` 到 `ServiceError`。
   * 缺省 `true`（Mock 直接注入）；真实渠道按平台错误码映射时声明 `false`（仍校验 `code`
   * 与合法 `ServiceError` 结构，以及 `platformCode` / `platformMessage`）。
   */
  readonly scriptedErrorPassThrough?: boolean;
}

/**
 * 脚本化驱动（可选）：Mock 渠道直接映射到 `enqueue*` / `setPlacementReady`；
 * 真实渠道可在测试环境用伪造 SDK 实现同一语义。驱动函数自行实现语义映射。
 */
export interface AdsContractDriver {
  readonly reset?: () => void | Promise<void>;
  readonly scriptShow?: (
    service: AdsService,
    placementId: string,
    step: AdsContractShowStep,
  ) => void | Promise<void>;
  readonly scriptPreload?: (
    service: AdsService,
    placementId: string,
    step: AdsContractPreloadStep,
  ) => void | Promise<void>;
  readonly scriptBanner?: (
    service: AdsService,
    placementId: string,
    step: AdsContractBannerStep,
  ) => void | Promise<void>;
  readonly setReady?: (service: AdsService, placementId: string, ready: boolean) => void;
  readonly getShowCount?: (service: AdsService, placementId: string) => number;
  /** 驱动能如实表达的脚本语义声明（可选；缺省全量支持）。 */
  readonly support?: AdsContractDriverSupport;
  /**
   * 可选：覆盖对脚本步骤 `platformCode` / `platformMessage` 的期望值。
   *
   * 真实渠道的平台原始错误码由平台决定（例如「无合适的广告」固定为 1004、
   * 插屏启动期拦截固定为 2001），无法注入任意脚本码。驱动在把脚本步骤翻译为伪造
   * SDK 事件时，通过此钩子声明实际应被适配器保留的原生平台字段；未提供时按脚本步骤
   * 上的字段原样断言（Mock 行为）。
   */
  readonly expectedPlatformFields?: (
    service: AdsService,
    placementId: string,
    step: AdsContractShowStep,
  ) => AdsContractExpectedPlatformFields | undefined;
}

export interface AdsContractOptions {
  readonly describeName?: string;
  /** `services/ads.json` 声明（顺序与内容参与断言）。 */
  readonly config: AdsContractConfig;
  readonly createService: () => AdsService | Promise<AdsService>;
  readonly driver?: AdsContractDriver;
}

export function assertValidCapability(capability: unknown): asserts capability is Capability {
  expect(isPlainObject(capability)).toBe(true);
  if (!isPlainObject(capability)) {
    return;
  }
  const status = capability['status'];
  expect(CAPABILITY_STATUSES.includes(String(status))).toBe(true);
  if (capability['detail'] !== undefined) {
    expect(typeof capability['detail']).toBe('string');
  }
  if (status === 'unavailable' || status === 'degraded') {
    expect(typeof capability['reason']).toBe('string');
    expect((capability['reason'] as string).length).toBeGreaterThan(0);
  }
  if (status === 'degraded') {
    expect(typeof capability['fallback']).toBe('string');
    expect((capability['fallback'] as string).length).toBeGreaterThan(0);
  }
  if (status === 'opt-in') {
    expect(typeof capability['extension']).toBe('string');
    expect((capability['extension'] as string).length).toBeGreaterThan(0);
  }
}

export function assertValidServiceError(error: unknown): asserts error is ServiceError {
  expect(isPlainObject(error)).toBe(true);
  if (!isPlainObject(error)) {
    return;
  }
  expect(typeof error['code']).toBe('string');
  expect(SERVICE_ERROR_CODE_SET.has(String(error['code']))).toBe(true);
  expect(error['service']).toBe('ads');
  expect(typeof error['message']).toBe('string');
  expect((error['message'] as string).length).toBeGreaterThan(0);
  if (error['hint'] !== undefined) {
    expect(typeof error['hint']).toBe('string');
  }
  if (error['details'] !== undefined) {
    expect(isPlainObject(error['details'])).toBe(true);
  }
  if (error['platformCode'] !== undefined) {
    expect(['number', 'string']).toContain(typeof error['platformCode']);
  }
  if (error['platformMessage'] !== undefined) {
    expect(typeof error['platformMessage']).toBe('string');
  }
}

/** 断言四态结果结构合法、reward 与点位声明策略一致、不出现 boolean 压缩出口。 */
export function assertValidAdResult(
  result: unknown,
  placement: AdPlacementDeclaration | undefined,
  caps: AdsCapabilities,
): void {
  expect(isPlainObject(result)).toBe(true);
  if (!isPlainObject(result)) {
    return;
  }
  const outcome = result['outcome'];
  expect(SHOW_OUTCOMES.includes(String(outcome))).toBe(true);
  expect(typeof result['placementId']).toBe('string');
  if (placement !== undefined) {
    expect(result['placementId']).toBe(placement.id);
  }
  // 四态不得压成 boolean：顶层不允许任何 boolean 字段（尤其 `rewarded`）。
  expect(Object.prototype.hasOwnProperty.call(result, 'rewarded')).toBe(false);
  for (const [key, value] of Object.entries(result)) {
    expect(typeof value, `四态结果顶层字段 "${key}" 不得是 boolean`).not.toBe('boolean');
  }
  if (result['platformCode'] !== undefined) {
    expect(['number', 'string']).toContain(typeof result['platformCode']);
  }
  if (result['platformMessage'] !== undefined) {
    expect(typeof result['platformMessage']).toBe('string');
  }
  const placementId = result['placementId'];

  if (outcome === 'viewed') {
    expect(Object.prototype.hasOwnProperty.call(result, 'reason')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(result, 'error')).toBe(false);
    const reward = result['reward'];
    expect(isPlainObject(reward)).toBe(true);
    if (!isPlainObject(reward)) {
      return;
    }
    expect(reward['placementId']).toBe(placementId);
    const verification = reward['verification'];
    expect(['client-only', 'server-required', 'server-verified'].includes(String(verification))).toBe(true);
    if (verification === 'client-only') {
      expect(Object.keys(reward).sort()).toEqual(['placementId', 'verification']);
    } else if (verification === 'server-required') {
      expect(typeof reward['token']).toBe('string');
      expect((reward['token'] as string).length).toBeGreaterThan(0);
      expect(Object.keys(reward).sort()).toEqual(['placementId', 'token', 'verification']);
    } else if (verification === 'server-verified') {
      expect(typeof reward['receipt']).toBe('string');
      expect((reward['receipt'] as string).length).toBeGreaterThan(0);
      expect(Object.keys(reward).sort()).toEqual(['placementId', 'receipt', 'verification']);
      // 能力不可用时不得返回 server-verified
      expect(isCapabilityAvailable(caps.serverVerifiedReward)).toBe(true);
      expect(placement?.type).toBe('rewarded');
      expect(placement?.reward?.grant.policy).toBe('server-verification-required');
    }

    if (placement?.type === 'rewarded' && placement.reward !== undefined) {
      if (placement.reward.grant.policy === 'client-acknowledged') {
        // client-acknowledged 点位不得返回 server-verified / server-required
        expect(verification).toBe('client-only');
      } else if (isCapabilityAvailable(caps.serverVerifiedReward)) {
        expect(['server-required', 'server-verified'].includes(String(verification))).toBe(true);
      } else {
        // server-verification-required 且渠道无服务端校验：只能是 server-required（带 token）
        expect(verification).toBe('server-required');
      }
    } else if (placement !== undefined) {
      // 非 rewarded 点位（插屏）没有奖励声明：不得伪造 server-required / server-verified
      expect(verification).toBe('client-only');
    }
  } else if (outcome === 'dismissed') {
    expect(Object.prototype.hasOwnProperty.call(result, 'reward')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(result, 'reason')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(result, 'error')).toBe(false);
  } else if (outcome === 'not_shown') {
    expect(ADS_CONTRACT_NOT_SHOWN_REASONS.includes(result['reason'] as AdNotShownReason)).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(result, 'reward')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(result, 'error')).toBe(false);
  } else if (outcome === 'error') {
    expect(Object.prototype.hasOwnProperty.call(result, 'reward')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(result, 'reason')).toBe(false);
    assertValidServiceError(result['error']);
  }
}

export function assertValidVoidResult(result: unknown): asserts result is ServiceResult<void> {
  expect(isPlainObject(result)).toBe(true);
  if (!isPlainObject(result)) {
    return;
  }
  expect(typeof result['ok']).toBe('boolean');
  if (result['ok'] === true) {
    expect(result['value']).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(result, 'error')).toBe(false);
  } else {
    expect(Object.prototype.hasOwnProperty.call(result, 'value')).toBe(false);
    assertValidServiceError(result['error']);
  }
}

export function assertValidBannerResult(result: unknown): void {
  expect(isPlainObject(result)).toBe(true);
  if (!isPlainObject(result)) {
    return;
  }
  expect(typeof result['ok']).toBe('boolean');
  if (result['ok'] === true) {
    expect(Object.prototype.hasOwnProperty.call(result, 'error')).toBe(false);
    const handle = result['value'];
    expect(isPlainObject(handle)).toBe(true);
    if (isPlainObject(handle)) {
      expect(Object.keys(handle)).toEqual(['id']);
      expect(typeof handle['id']).toBe('string');
      expect((handle['id'] as string).length).toBeGreaterThan(0);
    }
  } else {
    expect(Object.prototype.hasOwnProperty.call(result, 'value')).toBe(false);
    assertValidServiceError(result['error']);
  }
}

const RECT = { x: 0, y: 0, width: 320, height: 50 } as const;

function supportedOutcomes(
  driver: AdsContractDriver | undefined,
  type: 'rewarded' | 'interstitial',
): readonly AdOutcome[] {
  return driver?.support?.scriptedOutcomes?.[type] ?? ADS_CONTRACT_SHOW_OUTCOMES;
}

function supportsPlatformFields(
  driver: AdsContractDriver | undefined,
  type: 'rewarded' | 'interstitial',
  outcome: AdOutcome,
): boolean {
  const supported = driver?.support?.platformFieldOutcomes?.[type] ?? ADS_CONTRACT_SHOW_OUTCOMES;
  return supported.includes(outcome);
}

function scriptedShowStep(
  type: 'rewarded' | 'interstitial',
  outcome: AdOutcome,
  withPlatformFields: boolean,
): AdsContractShowStep {
  if (type === 'rewarded') {
    switch (outcome) {
      case 'viewed':
        return {
          outcome: 'viewed',
          ...(withPlatformFields ? { platformCode: 1000, platformMessage: 'viewed-msg' } : {}),
        };
      case 'dismissed':
        return {
          outcome: 'dismissed',
          ...(withPlatformFields ? { platformCode: 1001, platformMessage: 'dismissed-msg' } : {}),
        };
      case 'not_shown':
        return {
          outcome: 'not_shown',
          reason: 'no-fill',
          ...(withPlatformFields ? { platformCode: 1002, platformMessage: 'no-fill-msg' } : {}),
        };
      case 'error':
        return {
          outcome: 'error',
          code: 'PLATFORM_ERROR',
          message: 'scripted channel failure',
          hint: 'scripted error hint',
          ...(withPlatformFields ? { platformCode: 1004, platformMessage: 'platform not ready' } : {}),
        };
    }
  }
  switch (outcome) {
    case 'viewed':
      return {
        outcome: 'viewed',
        ...(withPlatformFields ? { platformCode: 2000, platformMessage: 'interstitial-viewed' } : {}),
      };
    case 'dismissed':
      return {
        outcome: 'dismissed',
        ...(withPlatformFields ? { platformCode: 2001, platformMessage: 'interstitial-dismissed' } : {}),
      };
    case 'not_shown':
      return {
        outcome: 'not_shown',
        reason: 'startup-blocked',
        ...(withPlatformFields ? { platformCode: 2002, platformMessage: 'startup blocked' } : {}),
      };
    case 'error':
      return {
        outcome: 'error',
        code: 'PLATFORM_ERROR',
        message: 'sdk threw',
        hint: 'retry later',
        ...(withPlatformFields ? { platformCode: 2003, platformMessage: 'interstitial-failed' } : {}),
      };
  }
}

function stepPlatformFields(step: AdsContractShowStep): AdsContractExpectedPlatformFields {
  const fields: { platformCode?: number | string; platformMessage?: string } = {};
  if (step.platformCode !== undefined) {
    fields.platformCode = step.platformCode;
  }
  if (step.platformMessage !== undefined) {
    fields.platformMessage = step.platformMessage;
  }
  return fields;
}

function assertStepPlatformFields(
  driver: AdsContractDriver | undefined,
  service: AdsService,
  placementId: string,
  step: AdsContractShowStep,
  result: AdResult,
): void {
  let expected: AdsContractExpectedPlatformFields | undefined;
  if (driver?.expectedPlatformFields !== undefined) {
    expected = driver.expectedPlatformFields(service, placementId, step);
  } else {
    expected = stepPlatformFields(step);
  }
  if (expected === undefined) {
    return;
  }
  if (expected.platformCode !== undefined) {
    expect(result.platformCode).toBe(expected.platformCode);
  }
  if (expected.platformMessage !== undefined) {
    expect(result.platformMessage).toBe(expected.platformMessage);
  }
  if (result.outcome === 'error') {
    if (expected.platformCode !== undefined) {
      expect(result.error.platformCode ?? result.platformCode).toBe(expected.platformCode);
    }
    if (expected.platformMessage !== undefined) {
      expect(result.error.platformMessage ?? result.platformMessage).toBe(expected.platformMessage);
    }
  }
}

function assertStepError(
  result: AdResult,
  step: AdsContractShowStep & { readonly outcome: 'error' },
  passThrough: boolean,
): void {
  expect(result.outcome).toBe('error');
  if (result.outcome !== 'error') {
    return;
  }
  expect(result.error.code).toBe(step.code);
  if (passThrough) {
    if (step.message !== undefined) {
      expect(result.error.message).toBe(step.message);
    }
    if (step.hint !== undefined) {
      expect(result.error.hint).toBe(step.hint);
    }
  }
}

export function runAdsContractSuite(options: AdsContractOptions): void {
  const suiteName = options.describeName ?? 'ads 渠道契约';
  const configPlacements: readonly AdPlacementDeclaration[] = cloneJson(options.config.placements);
  const rewardedPlacements = configPlacements.filter((placement) => placement.type === 'rewarded');
  const interstitialPlacements = configPlacements.filter((placement) => placement.type === 'interstitial');
  const bannerPlacements = configPlacements.filter((placement) => placement.type === 'banner');
  const driver = options.driver;
  const passThrough = driver?.support?.scriptedErrorPassThrough !== false;

  describe(suiteName, () => {
    let service: AdsService;

    beforeEach(async () => {
      if (driver?.reset !== undefined) {
        await driver.reset();
      }
      service = await options.createService();
    });

    test('listPlacements() 与配置声明一致，返回值修改不影响内部状态', () => {
      const listed = service.listPlacements();
      expect(listed).toEqual(configPlacements);
      expect(listed.length).toBe(configPlacements.length);
      for (const [index, placement] of listed.entries()) {
        const expected = configPlacements[index];
        if (expected !== undefined) {
          expect(Object.keys(placement).sort()).toEqual(Object.keys(expected).sort());
        }
      }

      // 尝试篡改返回值（数组 / 顶层字段 / 嵌套字段）；若实现冻结则允许抛错，但内部状态必须不变。
      try {
        (listed as unknown as AdPlacementDeclaration[]).push({
          id: 'injected',
          type: 'banner',
          trigger: 'injected',
        });
      } catch {
        // 冻结数组：预期行为
      }
      try {
        const first = listed[0];
        if (first !== undefined) {
          (first as unknown as { id: string }).id = '__mutated__';
        }
      } catch {
        // 冻结对象：预期行为
      }
      try {
        const first = listed[0];
        if (first?.reward !== undefined) {
          (first.reward as unknown as { kind: string }).kind = '__mutated__';
        }
      } catch {
        // 冻结对象：预期行为
      }
      try {
        const first = listed[0];
        if (first?.frequencyCap !== undefined) {
          (first.frequencyCap as unknown as { maxPerDay: number }).maxPerDay = 999_999;
        }
      } catch {
        // 冻结对象：预期行为
      }

      expect(service.listPlacements()).toEqual(configPlacements);
    });

    test('caps 合法，且展示方法存在性与能力可用性一致', () => {
      const caps = service.caps;
      expect(Object.keys(caps).sort()).toEqual([
        'banner',
        'interstitial',
        'rewardConfirmUi',
        'rewarded',
        'serverVerifiedReward',
      ]);
      assertValidCapability(caps.rewarded);
      assertValidCapability(caps.interstitial);
      assertValidCapability(caps.banner);
      assertValidCapability(caps.serverVerifiedReward);
      assertValidCapability(caps.rewardConfirmUi);
      expect(typeof service.listPlacements).toBe('function');

      const checkMethod = (capability: Capability, method: unknown): void => {
        if (capability.status === 'available') {
          expect(typeof method).toBe('function');
        } else if (capability.status === 'unavailable') {
          expect(method).toBeUndefined();
        } else {
          expect(method === undefined || typeof method === 'function').toBe(true);
        }
      };
      checkMethod(caps.rewarded, service.showRewarded);
      checkMethod(caps.interstitial, service.showInterstitial);
      checkMethod(caps.banner, service.showBanner);
      checkMethod(caps.banner, service.hideBanner);
      if (service.preload !== undefined) {
        expect(typeof service.preload).toBe('function');
      }
    });

    test('展示结果始终是合法四态；未知点位 → AD_PLACEMENT_UNKNOWN；点位类型不匹配 → error；非法参数不展示；绝不 throw', async () => {
      const caps = service.caps;

      for (const placement of configPlacements) {
        if (
          placement.type === 'rewarded' &&
          isCapabilityAvailable(caps.rewarded) &&
          service.showRewarded !== undefined
        ) {
          const result = await service.showRewarded(placement.id);
          assertValidAdResult(result, placement, caps);
        }
        if (
          placement.type === 'interstitial' &&
          isCapabilityAvailable(caps.interstitial) &&
          service.showInterstitial !== undefined
        ) {
          const result = await service.showInterstitial(placement.id);
          assertValidAdResult(result, placement, caps);
        }
        if (
          placement.type === 'banner' &&
          isCapabilityAvailable(caps.banner) &&
          service.showBanner !== undefined
        ) {
          const result = await service.showBanner(placement.id, RECT);
          assertValidBannerResult(result);
          if (isPlainObject(result) && result['ok'] === true && service.hideBanner !== undefined) {
            const hidden = await service.hideBanner(result['value'] as BannerHandle);
            assertValidVoidResult(hidden);
            expect(isPlainObject(hidden) && hidden['ok']).toBe(true);
          }
        }
      }

      if (service.showRewarded !== undefined) {
        const unknown = await service.showRewarded('__missing_placement__');
        assertValidAdResult(unknown, undefined, caps);
        expect(unknown.outcome).toBe('error');
        if (unknown.outcome === 'error') {
          expect(unknown.error.code).toBe('AD_PLACEMENT_UNKNOWN');
        }
        const emptyPlacement = await service.showRewarded('');
        assertValidAdResult(emptyPlacement, undefined, caps);
        expect(emptyPlacement.outcome).toBe('error');
        if (emptyPlacement.outcome === 'error') {
          expect(emptyPlacement.error.code).toBe('INVALID_ARGUMENT');
        }
        const nonStringPlacement = await service.showRewarded(undefined as unknown as string);
        assertValidAdResult(nonStringPlacement, undefined, caps);
        expect(nonStringPlacement.outcome).toBe('error');
        if (nonStringPlacement.outcome === 'error') {
          expect(nonStringPlacement.error.code).toBe('INVALID_ARGUMENT');
        }
        for (const placement of [...interstitialPlacements, ...bannerPlacements]) {
          const beforeCount = driver?.getShowCount?.(service, placement.id);
          const wrongType = await service.showRewarded(placement.id);
          assertValidAdResult(wrongType, placement, caps);
          expect(wrongType.outcome).toBe('error');
          if (wrongType.outcome === 'error') {
            expect(wrongType.error.code).toBe('INVALID_ARGUMENT');
          }
          if (beforeCount !== undefined && driver?.getShowCount !== undefined) {
            expect(driver.getShowCount(service, placement.id)).toBe(beforeCount);
          }
        }
      }

      if (service.showInterstitial !== undefined) {
        const unknown = await service.showInterstitial('__missing_placement__');
        assertValidAdResult(unknown, undefined, caps);
        expect(unknown.outcome).toBe('error');
        if (unknown.outcome === 'error') {
          expect(unknown.error.code).toBe('AD_PLACEMENT_UNKNOWN');
        }
        const emptyPlacement = await service.showInterstitial('');
        assertValidAdResult(emptyPlacement, undefined, caps);
        expect(emptyPlacement.outcome).toBe('error');
        if (emptyPlacement.outcome === 'error') {
          expect(emptyPlacement.error.code).toBe('INVALID_ARGUMENT');
        }
        for (const placement of [...rewardedPlacements, ...bannerPlacements]) {
          const beforeCount = driver?.getShowCount?.(service, placement.id);
          const wrongType = await service.showInterstitial(placement.id);
          assertValidAdResult(wrongType, placement, caps);
          expect(wrongType.outcome).toBe('error');
          if (wrongType.outcome === 'error') {
            expect(wrongType.error.code).toBe('INVALID_ARGUMENT');
          }
          if (beforeCount !== undefined && driver?.getShowCount !== undefined) {
            expect(driver.getShowCount(service, placement.id)).toBe(beforeCount);
          }
        }
      }

      if (service.showBanner !== undefined) {
        const unknown = await service.showBanner('__missing_placement__', RECT);
        assertValidBannerResult(unknown);
        expect(isPlainObject(unknown) && unknown['ok']).toBe(false);
        if (isPlainObject(unknown) && unknown['ok'] === false) {
          expect((unknown['error'] as ServiceError).code).toBe('AD_PLACEMENT_UNKNOWN');
        }
        const emptyPlacement = await service.showBanner('', RECT);
        assertValidBannerResult(emptyPlacement);
        expect(isPlainObject(emptyPlacement) && emptyPlacement['ok']).toBe(false);
        if (isPlainObject(emptyPlacement) && emptyPlacement['ok'] === false) {
          expect((emptyPlacement['error'] as ServiceError).code).toBe('INVALID_ARGUMENT');
        }
        for (const placement of [...rewardedPlacements, ...interstitialPlacements]) {
          const beforeCount = driver?.getShowCount?.(service, placement.id);
          const wrongType = await service.showBanner(placement.id, RECT);
          assertValidBannerResult(wrongType);
          expect(isPlainObject(wrongType) && wrongType['ok']).toBe(false);
          if (isPlainObject(wrongType) && wrongType['ok'] === false) {
            expect((wrongType['error'] as ServiceError).code).toBe('INVALID_ARGUMENT');
          }
          if (beforeCount !== undefined && driver?.getShowCount !== undefined) {
            expect(driver.getShowCount(service, placement.id)).toBe(beforeCount);
          }
        }
        const invalidBannerPlacement = bannerPlacements[0];
        if (invalidBannerPlacement !== undefined) {
          const invalidRects: unknown[] = [
            null,
            { x: 0, y: 0, width: 0, height: 50 },
            { x: 0, y: 0, width: Number.NaN, height: 50 },
            { x: 0, y: 0, width: 320 },
          ];
          for (const invalidRect of invalidRects) {
            const result = await service.showBanner(
              invalidBannerPlacement.id,
              invalidRect as { x: number; y: number; width: number; height: number },
            );
            assertValidBannerResult(result);
            expect(isPlainObject(result) && result['ok']).toBe(false);
            if (isPlainObject(result) && result['ok'] === false) {
              expect((result['error'] as ServiceError).code).toBe('INVALID_ARGUMENT');
            }
          }
        }
      }

      if (service.hideBanner !== undefined) {
        const unknownHandle = await service.hideBanner({ id: '__missing_handle__' });
        assertValidVoidResult(unknownHandle);
        expect(isPlainObject(unknownHandle) && unknownHandle['ok']).toBe(false);
        if (isPlainObject(unknownHandle) && unknownHandle['ok'] === false) {
          expect((unknownHandle['error'] as ServiceError).code).toBe('INVALID_ARGUMENT');
        }
        const invalidHandle = await service.hideBanner({ id: '' });
        assertValidVoidResult(invalidHandle);
        expect(isPlainObject(invalidHandle) && invalidHandle['ok']).toBe(false);
        if (isPlainObject(invalidHandle) && invalidHandle['ok'] === false) {
          expect((invalidHandle['error'] as ServiceError).code).toBe('INVALID_ARGUMENT');
        }
      }

      if (service.preload !== undefined) {
        const unknown = await service.preload('__missing_placement__');
        assertValidVoidResult(unknown);
        expect(isPlainObject(unknown) && unknown['ok']).toBe(false);
        if (isPlainObject(unknown) && unknown['ok'] === false) {
          expect((unknown['error'] as ServiceError).code).toBe('AD_PLACEMENT_UNKNOWN');
        }
        const emptyPlacement = await service.preload('');
        assertValidVoidResult(emptyPlacement);
        expect(isPlainObject(emptyPlacement) && emptyPlacement['ok']).toBe(false);
        if (isPlainObject(emptyPlacement) && emptyPlacement['ok'] === false) {
          expect((emptyPlacement['error'] as ServiceError).code).toBe('INVALID_ARGUMENT');
        }
      }
    });

    test('confirm 拒绝 → not_shown + confirm-declined，不消耗脚本、不展示', async () => {
      if (!isCapabilityAvailable(service.caps.rewarded) || service.showRewarded === undefined) {
        return;
      }
      const target = rewardedPlacements[0];
      if (target === undefined) {
        return;
      }

      const supportsViewedPlatform = supportsPlatformFields(driver, 'rewarded', 'viewed');
      let scripted = false;
      if (driver?.scriptShow !== undefined) {
        await driver.scriptShow(service, target.id, {
          outcome: 'viewed',
          ...(supportsViewedPlatform ? { platformCode: 200, platformMessage: 'confirm-viewed' } : {}),
        });
        scripted = true;
      }
      const beforeCount = driver?.getShowCount?.(service, target.id);

      const declined = await service.showRewarded(target.id, {
        confirm: async (): Promise<RewardConfirmDecision> => 'declined',
      });
      assertValidAdResult(declined, target, service.caps);
      expect(declined.outcome).toBe('not_shown');
      if (declined.outcome === 'not_shown') {
        expect(declined.reason).toBe('confirm-declined');
      }
      expect(Object.prototype.hasOwnProperty.call(declined, 'reward')).toBe(false);

      if (beforeCount !== undefined && driver?.getShowCount !== undefined) {
        expect(driver.getShowCount(service, target.id)).toBe(beforeCount);
      }

      if (scripted && driver?.scriptShow !== undefined) {
        // 拒绝不得消耗脚本项：下一次调用应拿到先前入队的 viewed
        const next = await service.showRewarded(target.id);
        assertValidAdResult(next, target, service.caps);
        expect(next.outcome).toBe('viewed');
        if (supportsViewedPlatform) {
          expect(next.platformCode).toBe(200);
          expect(next.platformMessage).toBe('confirm-viewed');
        }
      }
    });

    test('confirm 确认后继续展示（按脚本或默认）', async () => {
      if (!isCapabilityAvailable(service.caps.rewarded) || service.showRewarded === undefined) {
        return;
      }
      const target = rewardedPlacements[0];
      if (target === undefined) {
        return;
      }
      if (driver?.scriptShow !== undefined) {
        await driver.scriptShow(service, target.id, { outcome: 'viewed' });
      }
      const result = await service.showRewarded(target.id, {
        confirm: async (): Promise<RewardConfirmDecision> => 'confirmed',
      });
      assertValidAdResult(result, target, service.caps);
      if (driver?.scriptShow !== undefined) {
        expect(result.outcome).toBe('viewed');
      }
    });

    test('confirm 抛错 → 绝不 throw，返回合法 error 四态', async () => {
      if (!isCapabilityAvailable(service.caps.rewarded) || service.showRewarded === undefined) {
        return;
      }
      const target = rewardedPlacements[0];
      if (target === undefined) {
        return;
      }
      const result = await service.showRewarded(target.id, {
        confirm: async (): Promise<RewardConfirmDecision> => {
          throw new Error('confirm boom');
        },
      });
      assertValidAdResult(result, target, service.caps);
      expect(result.outcome).toBe('error');
      if (result.outcome === 'error') {
        assertValidServiceError(result.error);
      }
    });

    test('脚本化四态按队列顺序返回，platformCode/platformMessage 保留，耗尽后仍返回合法四态', async () => {
      if (driver?.scriptShow === undefined) {
        return;
      }
      const caps = service.caps;

      if (
        isCapabilityAvailable(caps.rewarded) &&
        service.showRewarded !== undefined &&
        rewardedPlacements[0] !== undefined
      ) {
        const target = rewardedPlacements[0];
        const outcomes = supportedOutcomes(driver, 'rewarded');
        const steps: AdsContractShowStep[] = outcomes.map((outcome) =>
          scriptedShowStep('rewarded', outcome, supportsPlatformFields(driver, 'rewarded', outcome)),
        );
        for (const step of steps) {
          await driver.scriptShow(service, target.id, step);
        }
        for (const step of steps) {
          const result = await service.showRewarded(target.id);
          assertValidAdResult(result, target, caps);
          expect(result.outcome).toBe(step.outcome);
          if (step.outcome === 'not_shown' && result.outcome === 'not_shown') {
            expect(result.reason).toBe(step.reason);
          }
          if (step.outcome === 'error') {
            assertStepError(result, step, passThrough);
          }
          if (supportsPlatformFields(driver, 'rewarded', step.outcome)) {
            assertStepPlatformFields(driver, service, target.id, step, result);
          }
        }

        // 脚本耗尽 → 默认结果仍必须是合法四态，且重复调用不 throw
        const defaultA = await service.showRewarded(target.id);
        const defaultB = await service.showRewarded(target.id);
        assertValidAdResult(defaultA, target, caps);
        assertValidAdResult(defaultB, target, caps);
      }

      if (
        isCapabilityAvailable(caps.interstitial) &&
        service.showInterstitial !== undefined &&
        interstitialPlacements[0] !== undefined
      ) {
        const target = interstitialPlacements[0];
        const outcomes = supportedOutcomes(driver, 'interstitial');
        const steps: AdsContractShowStep[] = outcomes.map((outcome) =>
          scriptedShowStep('interstitial', outcome, supportsPlatformFields(driver, 'interstitial', outcome)),
        );
        for (const step of steps) {
          await driver.scriptShow(service, target.id, step);
        }
        for (const step of steps) {
          const result = await service.showInterstitial(target.id);
          assertValidAdResult(result, target, caps);
          expect(result.outcome).toBe(step.outcome);
          if (step.outcome === 'not_shown' && result.outcome === 'not_shown') {
            expect(result.reason).toBe(step.reason);
          }
          if (step.outcome === 'error') {
            assertStepError(result, step, passThrough);
          }
          if (supportsPlatformFields(driver, 'interstitial', step.outcome)) {
            assertStepPlatformFields(driver, service, target.id, step, result);
          }
        }
        const defaultA = await service.showInterstitial(target.id);
        const defaultB = await service.showInterstitial(target.id);
        assertValidAdResult(defaultA, target, caps);
        assertValidAdResult(defaultB, target, caps);
      }
    });

    test('serverVerifiedReward 不可用时，即使脚本给 receipt 也绝不返回 server-verified', async () => {
      if (
        driver?.scriptShow === undefined ||
        isCapabilityAvailable(service.caps.serverVerifiedReward) ||
        !isCapabilityAvailable(service.caps.rewarded) ||
        service.showRewarded === undefined
      ) {
        return;
      }
      const target = rewardedPlacements.find(
        (placement) => placement.reward?.grant.policy === 'server-verification-required',
      );
      if (target === undefined) {
        return;
      }
      await driver.scriptShow(service, target.id, { outcome: 'viewed', receipt: 'fake-receipt' });
      const result = await service.showRewarded(target.id);
      assertValidAdResult(result, target, service.caps);
      if (result.outcome === 'viewed') {
        expect(result.reward.verification).not.toBe('server-verified');
      }
    });

    test('preload / not-ready：未就绪时展示返回 not_shown not-ready 且不消耗脚本；preload 成功后恢复', async () => {
      if (service.preload === undefined) {
        return;
      }
      if (driver?.support?.preloadNotReadyFlow === false) {
        return;
      }
      if (driver?.setReady === undefined || driver?.scriptShow === undefined) {
        return;
      }

      let target: AdPlacementDeclaration | undefined;
      let show: ((id: string) => Promise<AdResult>) | undefined;
      if (
        isCapabilityAvailable(service.caps.rewarded) &&
        service.showRewarded !== undefined &&
        rewardedPlacements[0] !== undefined
      ) {
        target = rewardedPlacements[0];
        const showRewarded = service.showRewarded;
        show = (id: string) => showRewarded(id);
      } else if (
        isCapabilityAvailable(service.caps.interstitial) &&
        service.showInterstitial !== undefined &&
        interstitialPlacements[0] !== undefined
      ) {
        target = interstitialPlacements[0];
        const showInterstitial = service.showInterstitial;
        show = (id: string) => showInterstitial(id);
      }
      if (target === undefined || show === undefined) {
        return;
      }

      driver.setReady(service, target.id, false);
      await driver.scriptShow(service, target.id, { outcome: 'viewed', platformCode: 300 });

      const blocked = await show(target.id);
      assertValidAdResult(blocked, target, service.caps);
      expect(blocked.outcome).toBe('not_shown');
      if (blocked.outcome === 'not_shown') {
        expect(blocked.reason).toBe('not-ready');
      }

      const preloaded = await service.preload(target.id);
      assertValidVoidResult(preloaded);
      if (isPlainObject(preloaded) && preloaded['ok'] === true) {
        const after = await show(target.id);
        assertValidAdResult(after, target, service.caps);
        expect(after.outcome).toBe('viewed');
        expect(after.platformCode).toBe(300);
      }
    });

    test('脚本化 preload 结果按队列顺序返回', async () => {
      if (service.preload === undefined || driver?.scriptPreload === undefined) {
        return;
      }
      const target = configPlacements[0];
      if (target === undefined) {
        return;
      }
      await driver.scriptPreload(service, target.id, {
        ok: false,
        code: 'AD_NOT_READY',
        message: 'preload failed',
      });
      const failed = await service.preload(target.id);
      assertValidVoidResult(failed);
      expect(isPlainObject(failed) && failed['ok']).toBe(false);
      if (isPlainObject(failed) && failed['ok'] === false) {
        const error = failed['error'] as ServiceError;
        expect(error.code).toBe('AD_NOT_READY');
        if (passThrough) {
          expect(error.message).toBe('preload failed');
        }
      }

      await driver.scriptPreload(service, target.id, { ok: true });
      const succeeded = await service.preload(target.id);
      assertValidVoidResult(succeeded);
      expect(isPlainObject(succeeded) && succeeded['ok']).toBe(true);
    });

    test('横幅脚本化结果与隐藏语义（合法句柄 / 失败结果）', async () => {
      if (service.showBanner === undefined || service.hideBanner === undefined) {
        return;
      }
      if (driver?.scriptBanner === undefined || bannerPlacements[0] === undefined) {
        return;
      }
      const target = bannerPlacements[0];

      await driver.scriptBanner(service, target.id, { ok: true });
      const shown = await service.showBanner(target.id, RECT);
      assertValidBannerResult(shown);
      expect(isPlainObject(shown) && shown['ok']).toBe(true);
      if (isPlainObject(shown) && shown['ok'] === true) {
        const handle = shown['value'] as BannerHandle;
        const hidden = await service.hideBanner(handle);
        assertValidVoidResult(hidden);
        expect(isPlainObject(hidden) && hidden['ok']).toBe(true);
      }

      await driver.scriptBanner(service, target.id, {
        ok: false,
        code: 'AD_NOT_READY',
        message: 'banner failed',
      });
      const failed = await service.showBanner(target.id, RECT);
      assertValidBannerResult(failed);
      expect(isPlainObject(failed) && failed['ok']).toBe(false);
      if (isPlainObject(failed) && failed['ok'] === false) {
        const error = failed['error'] as ServiceError;
        expect(error.code).toBe('AD_NOT_READY');
        if (passThrough) {
          expect(error.message).toBe('banner failed');
        }
      }
    });
  });
}
