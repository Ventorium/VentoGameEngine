/**
 * `MockAdsService` —— 可脚本化返回四态广告结果（viewed / dismissed / not_shown / error）的
 * Mock 渠道适配器。
 *
 * 设计要点：
 * - 只依赖 `@ventogame/platform-services` 的类型与纯类型守卫；不依赖 Runtime / DOM / Node / 第三方库；
 * - 无网络、无真实广告 SDK、无 wall clock / 随机 / 计时器；token 与横幅句柄由确定性计数器生成；
 * - 所有展示方法**绝不 throw**：能力不可用通过「方法不存在」表达，非法参数 / 未知点位 /
 *   脚本耗尽 / 脚本非法 / confirm 异常都 resolve 为合法四态或合法 `ServiceResult`；
 * - 能力如实：默认 `serverVerifiedReward` 不可用（不伪造服务端校验），可用显式覆写 + 显式
 *   receipt 脚本模拟，并在文档标明非真实服务端；`caps` 不可用的方法在实例上**不存在**；
 * - 点位声明来自 `config.placements`（`services/ads.json` 形状），构造时深拷贝并冻结，
 *   `listPlacements()` 返回深拷贝，外部修改不会影响内部状态。
 */

import {
  isCapabilityAvailable,
  type AdBannerRect,
  type AdDismissedResult,
  type AdErrorResult,
  type AdNotShownReason,
  type AdNotShownResult,
  type AdOutcome,
  type AdPlacementDeclaration,
  type AdResult,
  type AdsCapabilities,
  type AdsService,
  type AdViewedResult,
  type BannerHandle,
  type RewardConfirmContext,
  type RewardConfirmUi,
  type ServiceError,
  type ServiceErrorCode,
  type ServiceResult,
  type ShowRewardedOptions,
} from '@ventogame/platform-services';

import { resolveCapability } from './capability';
import { assertValidAdsOptions, isAdNotShownReasonValue } from './config';
import { makeMockServiceError, normalizeMockServiceError } from './errors';
import type {
  MockAdCall,
  MockAdMethod,
  MockAdsServiceOptions,
  MockBannerScriptStep,
  MockPreloadScriptStep,
  MockShowScriptStep,
} from './types';
import { clonePlain, describeError, freezeDeep, isPlainObject, readNonEmptyString } from './util';

const DEFAULT_ADS_CAPS: AdsCapabilities = {
  rewarded: { status: 'available' },
  interstitial: { status: 'available' },
  banner: { status: 'available' },
  serverVerifiedReward: {
    status: 'unavailable',
    reason: 'REQUIRES_SERVER',
    detail: 'Mock 渠道不联网、不提供服务端奖励校验；默认不伪造 server-verified 奖励',
  },
  rewardConfirmUi: {
    status: 'unavailable',
    reason: 'NOT_SUPPORTED',
    detail: 'Mock 渠道默认不要求引擎渲染奖励确认弹窗；调用方显式传入 options.confirm 时仍会调用',
  },
};

const DEFAULT_SHOW_STEP: MockShowScriptStep = { outcome: 'not_shown', reason: 'no-fill' };

type MutableCall = {
  method: MockAdMethod;
  placementId?: string;
  handleId?: string;
  outcome?: AdOutcome;
  reason?: AdNotShownReason;
  ok?: boolean;
  errorCode?: ServiceErrorCode;
  shown: boolean;
  consumedScriptStep: boolean;
  confirmDecision?: MockAdCall['confirmDecision'];
};

function platformSpread(fields: {
  readonly platformCode?: number | string;
  readonly platformMessage?: string;
}): { readonly platformCode?: number | string; readonly platformMessage?: string } {
  return {
    ...(fields.platformCode === undefined ? {} : { platformCode: fields.platformCode }),
    ...(fields.platformMessage === undefined ? {} : { platformMessage: fields.platformMessage }),
  };
}

function readPlatformFields(
  step: Record<string, unknown>,
): { readonly ok: true; readonly fields: { platformCode?: number | string; platformMessage?: string } } | { readonly ok: false; readonly message: string } {
  const fields: { platformCode?: number | string; platformMessage?: string } = {};
  if (step['platformCode'] !== undefined) {
    const value = step['platformCode'];
    if (!((typeof value === 'number' && Number.isFinite(value)) || typeof value === 'string')) {
      return { ok: false, message: 'platformCode 必须是 number 或 string' };
    }
    fields.platformCode = value;
  }
  if (step['platformMessage'] !== undefined) {
    if (typeof step['platformMessage'] !== 'string') {
      return { ok: false, message: 'platformMessage 必须是 string' };
    }
    fields.platformMessage = step['platformMessage'];
  }
  return { ok: true, fields };
}

function makeErrorResult(
  placementId: string,
  code: ServiceErrorCode,
  message: string,
  hint?: string,
  platformFields: { readonly platformCode?: number | string; readonly platformMessage?: string } = {},
): AdErrorResult {
  const error = makeMockServiceError(code, message, {
    ...(hint === undefined ? {} : { hint }),
    ...platformSpread(platformFields),
  });
  return {
    outcome: 'error',
    placementId,
    error,
    ...platformSpread(platformFields),
  };
}

function okResult<T>(value: T): ServiceResult<T> {
  return { ok: true, value };
}

function failResult<T>(error: ServiceError): ServiceResult<T> {
  return { ok: false, error };
}

export class MockAdsService implements AdsService {
  readonly caps: AdsCapabilities;

  private readonly placements: readonly AdPlacementDeclaration[];
  private readonly placementMap: ReadonlyMap<string, AdPlacementDeclaration>;

  private readonly showQueues = new Map<string, MockShowScriptStep[]>();
  private readonly preloadQueues = new Map<string, MockPreloadScriptStep[]>();
  private readonly bannerQueues = new Map<string, MockBannerScriptStep[]>();
  private defaultShow: MockShowScriptStep;

  private readonly readiness = new Map<string, boolean>();
  private readonly tokenCounters = new Map<string, number>();
  private bannerCounter = 0;
  private readonly activeBanners = new Map<string, { readonly placementId: string; readonly rect: AdBannerRect }>();

  private readonly callRecords: MockAdCall[] = [];
  private callSeq = 0;

  private readonly tokenGenerator: (placementId: string, sequence: number) => string;
  private readonly bannerIdGenerator: (sequence: number) => string;

  declare preload?: (placementId: string) => Promise<ServiceResult<void>>;
  declare showRewarded?: (placementId: string, options?: ShowRewardedOptions) => Promise<AdResult>;
  declare showInterstitial?: (placementId: string) => Promise<AdResult>;
  declare showBanner?: (placementId: string, rect: AdBannerRect) => Promise<ServiceResult<BannerHandle>>;
  declare hideBanner?: (handle: BannerHandle) => Promise<ServiceResult<void>>;

  constructor(options: MockAdsServiceOptions) {
    assertValidAdsOptions(options);

    const frozenPlacements = freezeDeep(clonePlain(options.config.placements));
    this.placements = frozenPlacements;
    const placementMap = new Map<string, AdPlacementDeclaration>();
    for (const placement of frozenPlacements) {
      placementMap.set(placement.id, placement);
    }
    this.placementMap = placementMap;

    this.caps = freezeDeep<AdsCapabilities>({
      rewarded: resolveCapability(options.caps?.rewarded, DEFAULT_ADS_CAPS.rewarded),
      interstitial: resolveCapability(options.caps?.interstitial, DEFAULT_ADS_CAPS.interstitial),
      banner: resolveCapability(options.caps?.banner, DEFAULT_ADS_CAPS.banner),
      serverVerifiedReward: resolveCapability(options.caps?.serverVerifiedReward, DEFAULT_ADS_CAPS.serverVerifiedReward),
      rewardConfirmUi: resolveCapability(options.caps?.rewardConfirmUi, DEFAULT_ADS_CAPS.rewardConfirmUi),
    });

    const script = options.script;
    if (script?.show !== undefined) {
      for (const [placementId, steps] of Object.entries(script.show)) {
        this.showQueues.set(
          placementId,
          steps.map((step) => clonePlain(step)),
        );
      }
    }
    if (script?.preload !== undefined) {
      for (const [placementId, steps] of Object.entries(script.preload)) {
        this.preloadQueues.set(
          placementId,
          steps.map((step) => clonePlain(step)),
        );
      }
    }
    if (script?.banner !== undefined) {
      for (const [placementId, steps] of Object.entries(script.banner)) {
        this.bannerQueues.set(
          placementId,
          steps.map((step) => clonePlain(step)),
        );
      }
    }
    this.defaultShow = clonePlain(options.defaultResult ?? script?.defaultShow ?? DEFAULT_SHOW_STEP);

    const notReady = new Set<string>(script?.initiallyNotReady ?? []);
    for (const placement of frozenPlacements) {
      this.readiness.set(placement.id, !notReady.has(placement.id));
    }

    this.tokenGenerator =
      options.tokenGenerator ?? ((placementId: string, sequence: number) => `mock-token-${placementId}-${sequence}`);
    this.bannerIdGenerator = options.bannerIdGenerator ?? ((sequence: number) => `mock-banner-${sequence}`);

    const rewardedAvailable = isCapabilityAvailable(this.caps.rewarded);
    const interstitialAvailable = isCapabilityAvailable(this.caps.interstitial);
    const bannerAvailable = isCapabilityAvailable(this.caps.banner);

    // 能力不可用 = 方法不存在（接口规则，见 08-platform-services.md §9.3）。
    if (rewardedAvailable || interstitialAvailable || bannerAvailable) {
      this.preload = (placementId: string): Promise<ServiceResult<void>> => this.executePreload(placementId);
    }
    if (rewardedAvailable) {
      this.showRewarded = (placementId: string, showOptions?: ShowRewardedOptions): Promise<AdResult> =>
        this.executeShow('showRewarded', placementId, 'rewarded', showOptions);
    }
    if (interstitialAvailable) {
      this.showInterstitial = (placementId: string): Promise<AdResult> =>
        this.executeShow('showInterstitial', placementId, 'interstitial');
    }
    if (bannerAvailable) {
      this.showBanner = (placementId: string, rect: AdBannerRect): Promise<ServiceResult<BannerHandle>> =>
        this.executeShowBanner(placementId, rect);
      this.hideBanner = (handle: BannerHandle): Promise<ServiceResult<void>> => this.executeHideBanner(handle);
    }
  }

  listPlacements(): readonly AdPlacementDeclaration[] {
    // 深拷贝：返回对象是只读类型，运行期也禁止通过它改内部声明。
    return clonePlain(this.placements);
  }

  // ── 脚本化控制（测试辅助，不属于 AdsService 接口） ──

  enqueueResult(placementId: string, result: MockShowScriptStep | readonly MockShowScriptStep[]): void {
    if (typeof placementId !== 'string' || placementId.length === 0) {
      return;
    }
    const steps: readonly MockShowScriptStep[] = Array.isArray(result) ? result : [result];
    let queue = this.showQueues.get(placementId);
    if (queue === undefined) {
      queue = [];
      this.showQueues.set(placementId, queue);
    }
    for (const step of steps) {
      queue.push(clonePlain(step));
    }
  }

  enqueuePreload(placementId: string, result: MockPreloadScriptStep | readonly MockPreloadScriptStep[]): void {
    if (typeof placementId !== 'string' || placementId.length === 0) {
      return;
    }
    const steps: readonly MockPreloadScriptStep[] = Array.isArray(result) ? result : [result];
    let queue = this.preloadQueues.get(placementId);
    if (queue === undefined) {
      queue = [];
      this.preloadQueues.set(placementId, queue);
    }
    for (const step of steps) {
      queue.push(clonePlain(step));
    }
  }

  enqueueBannerResult(placementId: string, result: MockBannerScriptStep | readonly MockBannerScriptStep[]): void {
    if (typeof placementId !== 'string' || placementId.length === 0) {
      return;
    }
    const steps: readonly MockBannerScriptStep[] = Array.isArray(result) ? result : [result];
    let queue = this.bannerQueues.get(placementId);
    if (queue === undefined) {
      queue = [];
      this.bannerQueues.set(placementId, queue);
    }
    for (const step of steps) {
      queue.push(clonePlain(step));
    }
  }

  setDefaultResult(result: MockShowScriptStep): void {
    if (result === undefined) {
      return;
    }
    this.defaultShow = clonePlain(result);
  }

  setPlacementReady(placementId: string, ready: boolean): boolean {
    if (typeof placementId !== 'string' || !this.placementMap.has(placementId)) {
      return false;
    }
    this.readiness.set(placementId, ready === true);
    return true;
  }

  isPlacementReady(placementId: string): boolean {
    return this.placementMap.has(placementId) && this.readiness.get(placementId) === true;
  }

  pendingScriptCount(placementId: string, kind: 'show' | 'preload' | 'banner' = 'show'): number {
    if (kind === 'preload') {
      return this.preloadQueues.get(placementId)?.length ?? 0;
    }
    if (kind === 'banner') {
      return this.bannerQueues.get(placementId)?.length ?? 0;
    }
    return this.showQueues.get(placementId)?.length ?? 0;
  }

  clearScript(): void {
    this.showQueues.clear();
    this.preloadQueues.clear();
    this.bannerQueues.clear();
    this.defaultShow = clonePlain(DEFAULT_SHOW_STEP);
  }

  clearHistory(): void {
    this.callRecords.length = 0;
    this.callSeq = 0;
  }

  get history(): readonly MockAdCall[] {
    return [...this.callRecords];
  }

  get calls(): readonly MockAdCall[] {
    return [...this.callRecords];
  }

  // ── 内部实现 ──

  private pushCall(record: MutableCall): void {
    this.callSeq += 1;
    const call: MockAdCall = {
      seq: this.callSeq,
      method: record.method,
      ...(record.placementId === undefined ? {} : { placementId: record.placementId }),
      ...(record.handleId === undefined ? {} : { handleId: record.handleId }),
      ...(record.outcome === undefined ? {} : { outcome: record.outcome }),
      ...(record.reason === undefined ? {} : { reason: record.reason }),
      ...(record.ok === undefined ? {} : { ok: record.ok }),
      ...(record.errorCode === undefined ? {} : { errorCode: record.errorCode }),
      shown: record.shown,
      consumedScriptStep: record.consumedScriptStep,
      ...(record.confirmDecision === undefined ? {} : { confirmDecision: record.confirmDecision }),
    };
    this.callRecords.push(Object.freeze(call));
  }

  private finishShow(record: MutableCall, result: AdResult): AdResult {
    record.outcome = result.outcome;
    if (result.outcome === 'not_shown') {
      record.reason = result.reason;
    }
    if (result.outcome === 'error') {
      record.errorCode = result.error.code;
    }
    record.shown = result.outcome === 'viewed' || result.outcome === 'dismissed';
    this.pushCall(record);
    return result;
  }

  private finishServiceResult<T>(record: MutableCall, result: ServiceResult<T>): ServiceResult<T> {
    record.ok = result.ok;
    if (!result.ok) {
      record.errorCode = result.error.code;
    }
    record.shown = record.method === 'showBanner' && result.ok;
    this.pushCall(record);
    return result;
  }

  private popShowStep(placementId: string): MockShowScriptStep | undefined {
    const queue = this.showQueues.get(placementId);
    if (queue === undefined || queue.length === 0) {
      return undefined;
    }
    const step = queue.shift();
    if (queue.length === 0) {
      this.showQueues.delete(placementId);
    }
    return step;
  }

  private popPreloadStep(placementId: string): MockPreloadScriptStep | undefined {
    const queue = this.preloadQueues.get(placementId);
    if (queue === undefined || queue.length === 0) {
      return undefined;
    }
    const step = queue.shift();
    if (queue.length === 0) {
      this.preloadQueues.delete(placementId);
    }
    return step;
  }

  private popBannerStep(placementId: string): MockBannerScriptStep | undefined {
    const queue = this.bannerQueues.get(placementId);
    if (queue === undefined || queue.length === 0) {
      return undefined;
    }
    const step = queue.shift();
    if (queue.length === 0) {
      this.bannerQueues.delete(placementId);
    }
    return step;
  }

  private async executeShow(
    method: 'showRewarded' | 'showInterstitial',
    placementId: string,
    expectedType: 'rewarded' | 'interstitial',
    options?: ShowRewardedOptions,
  ): Promise<AdResult> {
    const rawPlacementId: unknown = placementId;
    const recordPlacementId = typeof rawPlacementId === 'string' ? rawPlacementId : undefined;
    const record: MutableCall = {
      method,
      ...(recordPlacementId === undefined ? {} : { placementId: recordPlacementId }),
      shown: false,
      consumedScriptStep: false,
    };

    try {
      if (typeof placementId !== 'string' || placementId.length === 0) {
        return this.finishShow(
          record,
          makeErrorResult('', 'INVALID_ARGUMENT', 'placementId 必须是非空字符串', '传入 listPlacements() 中声明的点位 id'),
        );
      }

      const placement = this.placementMap.get(placementId);
      if (placement === undefined) {
        return this.finishShow(
          record,
          makeErrorResult(
            placementId,
            'AD_PLACEMENT_UNKNOWN',
            `广告点位 "${placementId}" 未在配置中声明`,
            '只能引用 listPlacements() 中声明的点位（services/ads.json）；禁止业务随手 show()',
          ),
        );
      }
      if (placement.type !== expectedType) {
        return this.finishShow(
          record,
          makeErrorResult(
            placementId,
            'INVALID_ARGUMENT',
            `点位 "${placementId}" 的类型是 ${placement.type}，不能调用 ${method}`,
            'rewarded 点位用 showRewarded，interstitial 点位用 showInterstitial，banner 点位用 showBanner',
          ),
        );
      }

      if (this.readiness.get(placementId) === false) {
        const notReady: AdNotShownResult = { outcome: 'not_shown', placementId, reason: 'not-ready' };
        return this.finishShow(record, notReady);
      }

      // 奖励确认弹窗（控制反转）：在消耗脚本 / 展示之前调用；拒绝时不得展示广告。
      if (method === 'showRewarded' && options !== undefined) {
        if (!isPlainObject(options)) {
          return this.finishShow(
            record,
            makeErrorResult(placementId, 'INVALID_ARGUMENT', 'showRewarded options 必须是对象', 'options 只支持 { confirm?: RewardConfirmUi }'),
          );
        }
        const rawConfirm = options['confirm'];
        if (rawConfirm !== undefined && typeof rawConfirm !== 'function') {
          return this.finishShow(
            record,
            makeErrorResult(placementId, 'INVALID_ARGUMENT', 'options.confirm 必须是函数', 'RewardConfirmUi: (context) => Promise<"confirmed" | "declined">'),
          );
        }
        if (rawConfirm !== undefined) {
          const rewardDeclaration = placement.reward;
          if (rewardDeclaration === undefined) {
            return this.finishShow(
              record,
              makeErrorResult(
                placementId,
                'INTERNAL',
                `rewarded 点位 "${placementId}" 缺少 reward 声明（构造校验应已拦截）`,
                '检查 services/ads.json 中的 rewarded 点位声明',
              ),
            );
          }
          const confirm = rawConfirm as RewardConfirmUi;
          const context: RewardConfirmContext = {
            placementId,
            reward: clonePlain(rewardDeclaration),
          };
          let decision: unknown;
          try {
            decision = await confirm(context);
          } catch (error) {
            record.confirmDecision = 'threw';
            return this.finishShow(
              record,
              makeErrorResult(
                placementId,
                'INTERNAL',
                `奖励确认回调抛出异常：${describeError(error)}`,
                'confirm 回调不应抛错；请捕获 UI 异常并返回 declined',
              ),
            );
          }
          if (decision === 'declined') {
            record.confirmDecision = 'declined';
            const declined: AdNotShownResult = {
              outcome: 'not_shown',
              placementId,
              reason: 'confirm-declined',
            };
            return this.finishShow(record, declined);
          }
          if (decision !== 'confirmed') {
            record.confirmDecision = 'invalid';
            return this.finishShow(
              record,
              makeErrorResult(
                placementId,
                'INVALID_ARGUMENT',
                `奖励确认回调返回了非法值：${String(decision)}`,
                'RewardConfirmUi 只能返回 "confirmed" 或 "declined"',
              ),
            );
          }
          record.confirmDecision = 'confirmed';
        }
      }

      const scripted = this.popShowStep(placementId);
      record.consumedScriptStep = scripted !== undefined;
      // 注意不能用 ??：脚本里显式入队的 null 也是脚本步骤（畸形步骤应报错，而不是回落默认）。
      const step: unknown = scripted === undefined ? this.defaultShow : scripted;
      const result = this.materializeShow(placement, step, placementId);
      return this.finishShow(record, result);
    } catch (error) {
      return this.finishShow(
        record,
        makeErrorResult(
          typeof placementId === 'string' ? placementId : '',
          'INTERNAL',
          `Mock 渠道内部错误：${describeError(error)}`,
          '这是 Mock 适配器缺陷；请附调用上下文上报',
        ),
      );
    }
  }

  private materializeShow(placement: AdPlacementDeclaration, step: unknown, placementId: string): AdResult {
    if (!isPlainObject(step)) {
      return makeErrorResult(
        placementId,
        'INVALID_ARGUMENT',
        '脚本化的展示结果必须是对象',
        '检查 enqueueResult / script.show 的步骤形状',
      );
    }
    const outcome = step['outcome'];
    if (typeof outcome !== 'string') {
      return makeErrorResult(placementId, 'INVALID_ARGUMENT', '脚本化的展示结果缺少 outcome', 'outcome 只能是 viewed / dismissed / not_shown / error');
    }
    const platformResult = readPlatformFields(step);
    if (!platformResult.ok) {
      return makeErrorResult(placementId, 'INVALID_ARGUMENT', `脚本化步骤非法：${platformResult.message}`, 'platformCode 只能是 number/string，platformMessage 只能是 string');
    }
    const fields = platformSpread(platformResult.fields);

    switch (outcome) {
      case 'viewed': {
        if (step['token'] !== undefined && typeof step['token'] !== 'string') {
          return makeErrorResult(placementId, 'INVALID_ARGUMENT', '脚本化 token 必须是字符串', '省略 token 时由确定性计数器生成');
        }
        if (step['receipt'] !== undefined && typeof step['receipt'] !== 'string') {
          return makeErrorResult(placementId, 'INVALID_ARGUMENT', '脚本化 receipt 必须是字符串', 'receipt 仅在 serverVerifiedReward 能力可用时生效');
        }
        if (placement.type === 'rewarded') {
          const declaration = placement.reward;
          if (declaration === undefined) {
            return makeErrorResult(
              placementId,
              'INTERNAL',
              `rewarded 点位 "${placementId}" 缺少 reward 声明（构造校验应已拦截）`,
              '检查 services/ads.json 中的 rewarded 点位声明',
            );
          }
          const policy = declaration.grant.policy;
          if (policy === 'client-acknowledged') {
            const result: AdViewedResult = {
              outcome: 'viewed',
              placementId,
              reward: { verification: 'client-only', placementId },
              ...fields,
            };
            return result;
          }
          const receipt = readNonEmptyString(step['receipt']);
          if (receipt !== undefined && isCapabilityAvailable(this.caps.serverVerifiedReward)) {
            const result: AdViewedResult = {
              outcome: 'viewed',
              placementId,
              reward: { verification: 'server-verified', placementId, receipt },
              ...fields,
            };
            return result;
          }
          const sequence = (this.tokenCounters.get(placementId) ?? 0) + 1;
          this.tokenCounters.set(placementId, sequence);
          const explicitToken = readNonEmptyString(step['token']);
          const generated = explicitToken ?? this.tokenGenerator(placementId, sequence);
          const token = typeof generated === 'string' ? generated : '';
          if (token.length === 0) {
            return makeErrorResult(
              placementId,
              'INTERNAL',
              `tokenGenerator 为点位 "${placementId}" 返回了空 token`,
              'tokenGenerator 必须返回非空字符串',
            );
          }
          const result: AdViewedResult = {
            outcome: 'viewed',
            placementId,
            reward: { verification: 'server-required', placementId, token },
            ...fields,
          };
          return result;
        }
        // interstitial：没有奖励声明；AdViewedResult 的 reward 结构填 client-only（不发放任何奖励语义）。
        const result: AdViewedResult = {
          outcome: 'viewed',
          placementId,
          reward: { verification: 'client-only', placementId },
          ...fields,
        };
        return result;
      }
      case 'dismissed': {
        const result: AdDismissedResult = { outcome: 'dismissed', placementId, ...fields };
        return result;
      }
      case 'not_shown': {
        const reason = step['reason'];
        if (!isAdNotShownReasonValue(reason)) {
          return makeErrorResult(
            placementId,
            'INVALID_ARGUMENT',
            `脚本化 not_shown 的 reason 非法：${String(reason)}`,
            '合法值：no-fill / not-ready / frequency-capped / startup-blocked / placement-disabled / confirm-declined / unknown',
          );
        }
        const result: AdNotShownResult = { outcome: 'not_shown', placementId, reason, ...fields };
        return result;
      }
      case 'error': {
        const normalized = normalizeMockServiceError(step['error'], 'Mock 渠道脚本化错误');
        const platformCode = fields.platformCode ?? normalized.platformCode;
        const platformMessage = fields.platformMessage ?? normalized.platformMessage;
        const error: ServiceError = {
          ...normalized.error,
          ...(platformCode === undefined ? {} : { platformCode }),
          ...(platformMessage === undefined ? {} : { platformMessage }),
        };
        const result: AdErrorResult = {
          outcome: 'error',
          placementId,
          error,
          ...platformSpread({ platformCode, platformMessage }),
        };
        return result;
      }
      default:
        return makeErrorResult(
          placementId,
          'INVALID_ARGUMENT',
          `未知的脚本化 outcome：${outcome}`,
          'outcome 只能是 viewed / dismissed / not_shown / error',
        );
    }
  }

  private async executePreload(placementId: string): Promise<ServiceResult<void>> {
    const rawPlacementId: unknown = placementId;
    const record: MutableCall = {
      method: 'preload',
      ...(typeof rawPlacementId === 'string' ? { placementId: rawPlacementId } : {}),
      shown: false,
      consumedScriptStep: false,
    };

    try {
      if (typeof placementId !== 'string' || placementId.length === 0) {
        return this.finishServiceResult(
          record,
          failResult<void>(makeMockServiceError('INVALID_ARGUMENT', 'placementId 必须是非空字符串', { hint: '传入 listPlacements() 中声明的点位 id' })),
        );
      }
      if (!this.placementMap.has(placementId)) {
        return this.finishServiceResult(
          record,
          failResult<void>(
            makeMockServiceError('AD_PLACEMENT_UNKNOWN', `广告点位 "${placementId}" 未在配置中声明`, {
              hint: '只能预加载 listPlacements() 中声明的点位',
            }),
          ),
        );
      }

      const step: unknown = this.popPreloadStep(placementId);
      record.consumedScriptStep = step !== undefined;
      if (step === undefined) {
        this.readiness.set(placementId, true);
        return this.finishServiceResult(record, okResult<void>(undefined));
      }
      if (!isPlainObject(step) || typeof step['ok'] !== 'boolean') {
        return this.finishServiceResult(
          record,
          failResult<void>(
            makeMockServiceError('INVALID_ARGUMENT', '脚本化 preload 结果必须是 { ok: boolean, ... }', {
              hint: '检查 enqueuePreload / script.preload 的步骤形状',
            }),
          ),
        );
      }
      if (step['ok'] === true) {
        this.readiness.set(placementId, true);
        return this.finishServiceResult(record, okResult<void>(undefined));
      }
      const normalized = normalizeMockServiceError(step['error'], 'Mock 渠道 preload 失败');
      this.readiness.set(placementId, false);
      return this.finishServiceResult(record, failResult<void>(normalized.error));
    } catch (error) {
      return this.finishServiceResult(
        record,
        failResult<void>(
          makeMockServiceError('INTERNAL', `Mock 渠道内部错误：${describeError(error)}`, {
            hint: '这是 Mock 适配器缺陷；请附调用上下文上报',
          }),
        ),
      );
    }
  }

  private async executeShowBanner(placementId: string, rect: AdBannerRect): Promise<ServiceResult<BannerHandle>> {
    const rawPlacementId: unknown = placementId;
    const record: MutableCall = {
      method: 'showBanner',
      ...(typeof rawPlacementId === 'string' ? { placementId: rawPlacementId } : {}),
      shown: false,
      consumedScriptStep: false,
    };

    try {
      if (typeof placementId !== 'string' || placementId.length === 0) {
        return this.finishServiceResult(
          record,
          failResult<BannerHandle>(makeMockServiceError('INVALID_ARGUMENT', 'placementId 必须是非空字符串', { hint: '传入 listPlacements() 中声明的点位 id' })),
        );
      }
      const placement = this.placementMap.get(placementId);
      if (placement === undefined) {
        return this.finishServiceResult(
          record,
          failResult<BannerHandle>(
            makeMockServiceError('AD_PLACEMENT_UNKNOWN', `广告点位 "${placementId}" 未在配置中声明`, {
              hint: '只能引用 listPlacements() 中声明的点位',
            }),
          ),
        );
      }
      if (placement.type !== 'banner') {
        return this.finishServiceResult(
          record,
          failResult<BannerHandle>(
            makeMockServiceError('INVALID_ARGUMENT', `点位 "${placementId}" 的类型是 ${placement.type}，不能调用 showBanner`, {
              hint: '只有 banner 点位可以调用 showBanner',
            }),
          ),
        );
      }
      if (!isPlainObject(rect)) {
        return this.finishServiceResult(
          record,
          failResult<BannerHandle>(makeMockServiceError('INVALID_ARGUMENT', 'rect 必须是 { x, y, width, height } 对象', { hint: '坐标为逻辑像素，宽高必须 > 0 且为有限数字' })),
        );
      }
      const x = rect['x'];
      const y = rect['y'];
      const width = rect['width'];
      const height = rect['height'];
      if (
        typeof x !== 'number' ||
        !Number.isFinite(x) ||
        typeof y !== 'number' ||
        !Number.isFinite(y) ||
        typeof width !== 'number' ||
        !Number.isFinite(width) ||
        width <= 0 ||
        typeof height !== 'number' ||
        !Number.isFinite(height) ||
        height <= 0
      ) {
        return this.finishServiceResult(
          record,
          failResult<BannerHandle>(makeMockServiceError('INVALID_ARGUMENT', 'rect 非法：x / y 必须是有限数字，width / height 必须是 > 0 的有限数字', { hint: '坐标为逻辑像素' })),
        );
      }

      const step: unknown = this.popBannerStep(placementId);
      record.consumedScriptStep = step !== undefined;
      let explicitHandleId: string | undefined;

      if (step !== undefined) {
        if (!isPlainObject(step) || typeof step['ok'] !== 'boolean') {
          return this.finishServiceResult(
            record,
            failResult<BannerHandle>(
              makeMockServiceError('INVALID_ARGUMENT', '脚本化 banner 结果必须是 { ok: boolean, ... }', {
                hint: '检查 enqueueBannerResult / script.banner 的步骤形状',
              }),
            ),
          );
        }
        if (step['ok'] === false) {
          const normalized = normalizeMockServiceError(step['error'], 'Mock 渠道横幅展示失败');
          return this.finishServiceResult(record, failResult<BannerHandle>(normalized.error));
        }
        if (step['handleId'] !== undefined) {
          if (typeof step['handleId'] !== 'string' || step['handleId'].length === 0) {
            return this.finishServiceResult(
              record,
              failResult<BannerHandle>(makeMockServiceError('INVALID_ARGUMENT', '脚本化 handleId 必须是非空字符串', { hint: '省略 handleId 时由确定性计数器生成 mock-banner-<n>' })),
            );
          }
          explicitHandleId = step['handleId'];
        }
      }

      let handleId = explicitHandleId;
      if (handleId === undefined) {
        this.bannerCounter += 1;
        const generated = this.bannerIdGenerator(this.bannerCounter);
        const value = typeof generated === 'string' ? generated : '';
        if (value.length === 0) {
          return this.finishServiceResult(
            record,
            failResult<BannerHandle>(makeMockServiceError('INTERNAL', 'bannerIdGenerator 返回了空句柄 id', { hint: 'bannerIdGenerator 必须返回非空字符串' })),
          );
        }
        handleId = value;
      }
      if (this.activeBanners.has(handleId)) {
        return this.finishServiceResult(
          record,
          failResult<BannerHandle>(makeMockServiceError('INVALID_ARGUMENT', `横幅句柄 id "${handleId}" 已处于显示状态`, { hint: '避免复用仍在显示中的句柄 id' })),
        );
      }
      this.activeBanners.set(handleId, { placementId, rect: clonePlain(rect) });
      record.handleId = handleId;
      return this.finishServiceResult(record, okResult<BannerHandle>({ id: handleId }));
    } catch (error) {
      return this.finishServiceResult(
        record,
        failResult<BannerHandle>(
          makeMockServiceError('INTERNAL', `Mock 渠道内部错误：${describeError(error)}`, {
            hint: '这是 Mock 适配器缺陷；请附调用上下文上报',
          }),
        ),
      );
    }
  }

  private async executeHideBanner(handle: BannerHandle): Promise<ServiceResult<void>> {
    const record: MutableCall = {
      method: 'hideBanner',
      shown: false,
      consumedScriptStep: false,
    };
    try {
      if (!isPlainObject(handle) || typeof handle['id'] !== 'string' || handle['id'].length === 0) {
        return this.finishServiceResult(
          record,
          failResult<void>(makeMockServiceError('INVALID_ARGUMENT', '横幅句柄非法：需要 { id: 非空字符串 }', { hint: '传入 showBanner 成功返回的 BannerHandle' })),
        );
      }
      const handleId = handle['id'];
      record.handleId = handleId;
      if (!this.activeBanners.has(handleId)) {
        return this.finishServiceResult(
          record,
          failResult<void>(
            makeMockServiceError('INVALID_ARGUMENT', `未知或已隐藏的横幅句柄 "${handleId}"`, {
              hint: '只能隐藏 showBanner 成功返回且尚未隐藏的句柄；重复隐藏会返回此错误',
            }),
          ),
        );
      }
      this.activeBanners.delete(handleId);
      return this.finishServiceResult(record, okResult<void>(undefined));
    } catch (error) {
      return this.finishServiceResult(
        record,
        failResult<void>(
          makeMockServiceError('INTERNAL', `Mock 渠道内部错误：${describeError(error)}`, {
            hint: '这是 Mock 适配器缺陷；请附调用上下文上报',
          }),
        ),
      );
    }
  }
}

export function createMockAdsService(options: MockAdsServiceOptions): MockAdsService {
  return new MockAdsService(options);
}
