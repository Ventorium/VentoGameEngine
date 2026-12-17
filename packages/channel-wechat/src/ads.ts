/**
 * `WeChatAdsService` —— 微信小游戏流量主广告渠道适配器（注入式 SDK 边界）。
 *
 * ## 设计要点
 * - **不访问全局 `wx` / `tt` / `window` / `document`**：所有平台调用都经过构造时注入的
 *   `WeChatAdSdk` 结构接口（测试注入伪造 SDK）；
 * - 仅依赖 `@ventogame/platform-services` 的类型 / 纯守卫；无 DOM / Node / 计时器 / 随机 /
 *   wall clock；Promise 回调由平台事件驱动（**不实现超时**，平台不回调则 Promise 保持 pending）；
 * - 广告四态 `viewed` / `dismissed` / `not_shown` / `error` 完整保留，绝不压成 boolean；
 *   所有服务方法**绝不 throw**，SDK 同步抛错也归一为合法 `error` 结果并保留平台原始字段；
 * - 能力如实：`createRewardedVideoAd` / `createInterstitialAd` / `createBannerAd` 缺失时
 *   对应类型 `unavailable` 且方法不存在；`serverVerifiedReward` 永远 `unavailable`
 *   （微信只有客户端 `onClose(res.isEnded)` 回调；`setServerSideVerificationData` 仅向开发者
 *   服务端透传自定义字段，客户端拿不到校验回执）→ **永不返回 `server-verified`**；
 * - 高价值奖励（`server-verification-required`）在构造期强制要求 `tokenProvider`；
 *   watched 后返回 `{ verification: 'server-required', token }` 由业务服务端校验；
 *   token 签发失败返回 `error: AD_REWARD_UNVERIFIED`，不伪造 token / 奖励；
 * - 激励视频按 `adUnitId` 缓存（小游戏端全局单例），每个实例注册**一次**持久
 *   `onClose` / `onError` 监听并分发当前 pending；`dispose()` 移除监听并销毁实例/横幅。
 *   并发调用同一广告单元返回 `error: AD_NOT_READY`，不重复注册监听。
 */

import {
  isCapabilityAvailable,
  type AdBannerRect,
  type AdDismissedResult,
  type AdErrorResult,
  type AdPlacementDeclaration,
  type AdResult,
  type AdsCapabilities,
  type AdsService,
  type AdViewedResult,
  type BannerHandle,
  type Capability,
  type RewardConfirmContext,
  type RewardConfirmUi,
  type ServiceError,
  type ServiceResult,
  type ShowRewardedOptions,
} from '@ventogame/platform-services';

import {
  assertValidWeChatAdsOptions,
  isFiniteNumber,
} from './config';
import {
  classifySdkFailureCode,
  makeAdErrorResult,
  makeNotShownResult,
  makeWeChatServiceError,
  mapInterstitialShowFailure,
  mapRewardedShowFailure,
  mapServiceFailure,
  mergeSdkError,
  normalizeSdkError,
  okVoidResult,
  failServiceResult,
  serviceErrorFromInfo,
  type WeChatSdkErrorInfo,
} from './errors';
import type {
  WeChatAdSdk,
  WeChatAdsServiceOptions,
  WeChatBannerAd,
  WeChatBannerResizeResult,
  WeChatBannerStyleOverride,
  WeChatInterstitialAd,
  WeChatRewardedCloseResult,
  WeChatRewardedVideoAd,
} from './types';
import {
  clonePlain,
  describeUnknownError,
  freezeDeep,
  isPlainObject,
} from './util';

interface RewardedPending {
  readonly placement: AdPlacementDeclaration;
  phase: 'opening' | 'showing';
  retried: boolean;
  settled: boolean;
  readonly resolve: (result: AdResult) => void;
}

interface RewardedSlot {
  readonly placement: AdPlacementDeclaration;
  readonly adUnitId: string;
  readonly ad: WeChatRewardedVideoAd;
  readonly handleClose: (res?: WeChatRewardedCloseResult) => void;
  readonly handleError: (res: unknown) => void;
  pending?: RewardedPending;
  lastError?: WeChatSdkErrorInfo;
}

interface InterstitialSlot {
  readonly placement: AdPlacementDeclaration;
  readonly adUnitId: string;
  readonly ad: WeChatInterstitialAd;
  readonly handleError: (res: unknown) => void;
  lastError?: WeChatSdkErrorInfo;
  busy: boolean;
}

interface ActiveBannerRecord {
  id: string;
  readonly placementId: string;
  readonly ad: WeChatBannerAd;
  readonly rect: AdBannerRect;
  errorHandler?: (res: unknown) => void;
  resizeHandler?: (res: WeChatBannerResizeResult) => void;
  lastError?: WeChatSdkErrorInfo;
  actualSize?: { readonly width: number; readonly height: number };
}

type SlotResult<TSlot> =
  | { readonly ok: true; readonly slot: TSlot }
  | { readonly ok: false; readonly error: ServiceError };

const REWARD_CONFIRM_UI_CAPABILITY: Capability = {
  status: 'unavailable',
  reason: 'NOT_SUPPORTED',
  detail: '当前渠道的广告组件由平台原生渲染，不要求引擎自绘奖励确认弹窗；显式传入 options.confirm 时仍尊重控制反转',
};

const SERVER_VERIFIED_REWARD_CAPABILITY: Capability = {
  status: 'unavailable',
  reason: 'REQUIRES_SERVER',
  detail:
    '当前渠道仅提供客户端 onClose(res.isEnded) 回调；服务端验证仅向开发者服务端回调，客户端拿不到校验回执，不提供 server-verified 奖励',
};

function adErrorFromServiceError(placementId: string, error: ServiceError): AdErrorResult {
  return {
    outcome: 'error',
    placementId,
    error,
    ...(error.platformCode === undefined ? {} : { platformCode: error.platformCode }),
    ...(error.platformMessage === undefined ? {} : { platformMessage: error.platformMessage }),
  };
}

function channelDisabledError(): ServiceError {
  return makeWeChatServiceError('CHANNEL_DISABLED', '广告适配器已 dispose，不可继续调用', {
    hint: 'dispose 后实例不可复用；需要时重新创建适配器',
  });
}

function channelDisabledAdResult(placementId: string): AdErrorResult {
  return adErrorFromServiceError(placementId, channelDisabledError());
}

function safeCall(fn: (() => void) | undefined): void {
  if (fn === undefined) {
    return;
  }
  try {
    fn();
  } catch {
    // 清理路径 best effort：销毁/解绑监听抛错不应影响调用方，也不应阻止其余清理。
  }
}

export class WeChatAdsService implements AdsService {
  readonly caps: AdsCapabilities;

  private readonly sdk: WeChatAdSdk;
  private readonly placements: readonly AdPlacementDeclaration[];
  private readonly placementMap: ReadonlyMap<string, AdPlacementDeclaration>;
  private readonly adUnitIds: ReadonlyMap<string, string>;
  private readonly tokenProvider: ((placementId: string) => string) | undefined;
  private readonly bannerStyle: Readonly<WeChatBannerStyleOverride> | undefined;
  private readonly bannerIdGenerator: (sequence: number) => string;

  private readonly rewardedSlots = new Map<string, RewardedSlot>();
  private readonly interstitialSlots = new Map<string, InterstitialSlot>();
  private readonly activeBanners = new Map<string, ActiveBannerRecord>();
  private bannerCounter = 0;
  private disposed = false;
  /** dispose 递增，用于作废 await 挂起期间发起的异步展示流程（generation 校验）。 */
  private generation = 0;

  declare preload?: (placementId: string) => Promise<ServiceResult<void>>;
  declare showRewarded?: (placementId: string, options?: ShowRewardedOptions) => Promise<AdResult>;
  declare showInterstitial?: (placementId: string) => Promise<AdResult>;
  declare showBanner?: (placementId: string, rect: AdBannerRect) => Promise<ServiceResult<BannerHandle>>;
  declare hideBanner?: (handle: BannerHandle) => Promise<ServiceResult<void>>;

  constructor(options: WeChatAdsServiceOptions) {
    assertValidWeChatAdsOptions(options);

    this.sdk = options.sdk;
    this.placements = freezeDeep(clonePlain(options.config.placements));
    const placementMap = new Map<string, AdPlacementDeclaration>();
    for (const placement of this.placements) {
      placementMap.set(placement.id, placement);
    }
    this.placementMap = placementMap;

    const adUnitIds = new Map<string, string>();
    for (const placement of this.placements) {
      const adUnitId = options.adUnitIds[placement.id];
      if (typeof adUnitId === 'string') {
        adUnitIds.set(placement.id, adUnitId);
      }
    }
    this.adUnitIds = adUnitIds;
    this.tokenProvider = options.tokenProvider;
    this.bannerStyle =
      options.bannerStyle === undefined ? undefined : freezeDeep(clonePlain(options.bannerStyle));
    this.bannerIdGenerator = options.bannerIdGenerator ?? ((sequence: number) => `wx-banner-${sequence}`);

    const hasRewardedFactory = typeof options.sdk.createRewardedVideoAd === 'function';
    const hasInterstitialFactory = typeof options.sdk.createInterstitialAd === 'function';
    const hasBannerFactory = typeof options.sdk.createBannerAd === 'function';

    const rewardedCap: Capability = hasRewardedFactory
      ? { status: 'available' }
      : {
          status: 'unavailable',
          reason: 'NOT_SUPPORTED',
          detail: '注入的广告 SDK 未提供 createRewardedVideoAd',
        };
    const interstitialCap: Capability = hasInterstitialFactory
      ? { status: 'available' }
      : {
          status: 'unavailable',
          reason: 'NOT_SUPPORTED',
          detail: '注入的广告 SDK 未提供 createInterstitialAd',
        };
    const bannerCap: Capability = hasBannerFactory
      ? { status: 'available' }
      : {
          status: 'unavailable',
          reason: 'NOT_SUPPORTED',
          detail: '注入的广告 SDK 未提供 createBannerAd',
        };

    this.caps = freezeDeep<AdsCapabilities>({
      rewarded: rewardedCap,
      interstitial: interstitialCap,
      banner: bannerCap,
      serverVerifiedReward: SERVER_VERIFIED_REWARD_CAPABILITY,
      rewardConfirmUi: REWARD_CONFIRM_UI_CAPABILITY,
    });

    const rewardedAvailable = isCapabilityAvailable(this.caps.rewarded);
    const interstitialAvailable = isCapabilityAvailable(this.caps.interstitial);
    const bannerAvailable = isCapabilityAvailable(this.caps.banner);

    // 能力不可用 = 方法不存在（接口规则）。
    // preload 只对支持 load() 的激励视频 / 插屏开放（BannerAd 没有 load 方法，创建即拉取）。
    if (rewardedAvailable || interstitialAvailable) {
      this.preload = (placementId: string): Promise<ServiceResult<void>> => this.executePreload(placementId);
    }
    if (rewardedAvailable) {
      this.showRewarded = (placementId: string, showOptions?: ShowRewardedOptions): Promise<AdResult> =>
        this.executeShowRewarded(placementId, showOptions);
    }
    if (interstitialAvailable) {
      this.showInterstitial = (placementId: string): Promise<AdResult> =>
        this.executeShowInterstitial(placementId);
    }
    if (bannerAvailable) {
      this.showBanner = (placementId: string, rect: AdBannerRect): Promise<ServiceResult<BannerHandle>> =>
        this.executeShowBanner(placementId, rect);
      this.hideBanner = (handle: BannerHandle): Promise<ServiceResult<void>> => this.executeHideBanner(handle);
    }
  }

  /** 项目已声明点位（返回深拷贝，修改返回值不影响内部状态）。 */
  listPlacements(): readonly AdPlacementDeclaration[] {
    return clonePlain(this.placements);
  }

  /** 查询横幅 `onResize` 上报的实际尺寸（测试/诊断辅助，不属于 `AdsService`）。 */
  getBannerActualSize(handleId: string): { readonly width: number; readonly height: number } | undefined {
    const record = this.activeBanners.get(handleId);
    if (record?.actualSize === undefined) {
      return undefined;
    }
    return { width: record.actualSize.width, height: record.actualSize.height };
  }

  /**
   * 清理全部缓存实例、监听器与横幅（幂等；不属于 `AdsService`）。
   * dispose 后所有服务方法返回 `error: CHANNEL_DISABLED`，不再调用 SDK。
   */
  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    // 作废所有 await 挂起中的展示流程：它们恢复后会因 generation 不匹配而 fail closed。
    this.generation += 1;

    for (const slot of this.rewardedSlots.values()) {
      const pending = slot.pending;
      if (pending !== undefined && !pending.settled) {
        pending.resolve(channelDisabledAdResult(pending.placement.id));
      }
      slot.pending = undefined;
      this.teardownRewardedSlot(slot);
    }
    this.rewardedSlots.clear();

    for (const slot of this.interstitialSlots.values()) {
      this.teardownInterstitialSlot(slot);
    }
    this.interstitialSlots.clear();

    for (const record of this.activeBanners.values()) {
      this.teardownBannerInstance(record, true);
    }
    this.activeBanners.clear();
  }

  // ── 内部：监听器与实例生命周期 ──

  private teardownRewardedSlot(slot: RewardedSlot): void {
    safeCall(() => slot.ad.offClose?.(slot.handleClose));
    safeCall(() => slot.ad.offError?.(slot.handleError));
    safeCall(() => slot.ad.destroy?.());
  }

  private teardownInterstitialSlot(slot: InterstitialSlot): void {
    safeCall(() => slot.ad.offError?.(slot.handleError));
    safeCall(() => slot.ad.destroy?.());
  }

  /** 移除监听并销毁横幅实例；返回首个清理错误（若 hide=true 且 hide 抛错等）。 */
  private teardownBannerInstance(record: ActiveBannerRecord, hide: boolean): { readonly failed: boolean; readonly error?: unknown } {
    let failed = false;
    let firstError: unknown;
    const run = (fn: () => void): void => {
      try {
        fn();
      } catch (error) {
        if (!failed) {
          failed = true;
          firstError = error;
        }
      }
    };
    if (hide) {
      run(() => record.ad.hide());
    }
    const errorHandler = record.errorHandler;
    if (errorHandler !== undefined) {
      run(() => record.ad.offError?.(errorHandler));
    }
    const resizeHandler = record.resizeHandler;
    if (resizeHandler !== undefined) {
      run(() => record.ad.offResize?.(resizeHandler));
    }
    run(() => record.ad.destroy());
    return failed ? { failed: true, error: firstError } : { failed: false };
  }

  private getOrCreateRewardedSlot(placement: AdPlacementDeclaration, adUnitId: string): SlotResult<RewardedSlot> {
    const existing = this.rewardedSlots.get(adUnitId);
    if (existing !== undefined) {
      return { ok: true, slot: existing };
    }
    const factory = this.sdk.createRewardedVideoAd;
    if (typeof factory !== 'function') {
      return {
        ok: false,
        error: makeWeChatServiceError('CAPABILITY_UNAVAILABLE', '注入的广告 SDK 未提供 createRewardedVideoAd', {
          hint: '先检查 caps.rewarded 是否 available',
        }),
      };
    }
    let ad: WeChatRewardedVideoAd;
    try {
      ad = factory.call(this.sdk, { adUnitId });
    } catch (error) {
      const info = normalizeSdkError(error);
      return {
        ok: false,
        error: serviceErrorFromInfo(
          classifySdkFailureCode(info),
          `创建激励视频广告实例失败：${info?.errMsg ?? describeUnknownError(error)}`,
          info,
        ),
      };
    }
    if (
      ad === null ||
      typeof ad !== 'object' ||
      typeof ad.show !== 'function' ||
      typeof ad.load !== 'function' ||
      typeof ad.onClose !== 'function' ||
      typeof ad.onError !== 'function'
    ) {
      return {
        ok: false,
        error: makeWeChatServiceError(
          'PLATFORM_ERROR',
          'SDK 返回的激励视频广告实例缺少必要方法（show / load / onClose / onError）',
          { hint: '检查注入的 SDK 是否符合 WeChatAdSdk 结构接口' },
        ),
      };
    }
    const slot: RewardedSlot = {
      placement,
      adUnitId,
      ad,
      handleClose: (res?: WeChatRewardedCloseResult): void => {
        this.handleRewardedClose(slot, res);
      },
      handleError: (res: unknown): void => {
        this.handleRewardedError(slot, res);
      },
    };
    try {
      ad.onClose(slot.handleClose);
      ad.onError(slot.handleError);
    } catch (error) {
      const info = normalizeSdkError(error);
      safeCall(() => ad.offClose?.(slot.handleClose));
      safeCall(() => ad.offError?.(slot.handleError));
      return {
        ok: false,
        error: serviceErrorFromInfo(
          classifySdkFailureCode(info),
          `注册激励视频广告监听失败：${info?.errMsg ?? describeUnknownError(error)}`,
          info,
        ),
      };
    }
    this.rewardedSlots.set(adUnitId, slot);
    return { ok: true, slot };
  }

  private getOrCreateInterstitialSlot(placement: AdPlacementDeclaration, adUnitId: string): SlotResult<InterstitialSlot> {
    const existing = this.interstitialSlots.get(adUnitId);
    if (existing !== undefined) {
      return { ok: true, slot: existing };
    }
    const factory = this.sdk.createInterstitialAd;
    if (typeof factory !== 'function') {
      return {
        ok: false,
        error: makeWeChatServiceError('CAPABILITY_UNAVAILABLE', '注入的广告 SDK 未提供 createInterstitialAd', {
          hint: '先检查 caps.interstitial 是否 available',
        }),
      };
    }
    let ad: WeChatInterstitialAd;
    try {
      // 官方 API 参考 `wx.createInterstitialAd` 仅接受 `adUnitId`。
      ad = factory.call(this.sdk, { adUnitId });
    } catch (error) {
      const info = normalizeSdkError(error);
      return {
        ok: false,
        error: serviceErrorFromInfo(
          classifySdkFailureCode(info),
          `创建插屏广告实例失败：${info?.errMsg ?? describeUnknownError(error)}`,
          info,
        ),
      };
    }
    if (ad === null || typeof ad !== 'object' || typeof ad.show !== 'function' || typeof ad.onError !== 'function') {
      return {
        ok: false,
        error: makeWeChatServiceError(
          'PLATFORM_ERROR',
          'SDK 返回的插屏广告实例缺少必要方法（show / onError）',
          { hint: '检查注入的 SDK 是否符合 WeChatAdSdk 结构接口' },
        ),
      };
    }
    const slot: InterstitialSlot = {
      placement,
      adUnitId,
      ad,
      busy: false,
      handleError: (res: unknown): void => {
        const info = normalizeSdkError(res);
        if (info !== undefined) {
          slot.lastError = info;
        }
      },
    };
    try {
      ad.onError(slot.handleError);
    } catch (error) {
      const info = normalizeSdkError(error);
      safeCall(() => ad.offError?.(slot.handleError));
      return {
        ok: false,
        error: serviceErrorFromInfo(
          classifySdkFailureCode(info),
          `注册插屏广告监听失败：${info?.errMsg ?? describeUnknownError(error)}`,
          info,
        ),
      };
    }
    this.interstitialSlots.set(adUnitId, slot);
    return { ok: true, slot };
  }

  // ── 内部：激励视频 ──

  private async executeShowRewarded(placementId: string, options?: ShowRewardedOptions): Promise<AdResult> {
    try {
      if (this.disposed) {
        return channelDisabledAdResult(typeof placementId === 'string' ? placementId : '');
      }
      if (typeof placementId !== 'string' || placementId.length === 0) {
        return makeAdErrorResult(
          typeof placementId === 'string' ? placementId : '',
          'INVALID_ARGUMENT',
          'placementId 必须是非空字符串',
          { hint: '传入 listPlacements() 中声明的点位 id' },
        );
      }
      const placement = this.placementMap.get(placementId);
      if (placement === undefined) {
        return makeAdErrorResult(
          placementId,
          'AD_PLACEMENT_UNKNOWN',
          `广告点位 "${placementId}" 未在配置中声明`,
          { hint: '只能引用 listPlacements() 中声明的点位（services/ads.json）；禁止业务随手 show()' },
        );
      }
      if (placement.type !== 'rewarded') {
        return makeAdErrorResult(
          placementId,
          'INVALID_ARGUMENT',
          `点位 "${placementId}" 的类型是 ${placement.type}，不能调用 showRewarded`,
          { hint: 'rewarded 点位用 showRewarded，interstitial 点位用 showInterstitial，banner 点位用 showBanner' },
        );
      }
      if (!isCapabilityAvailable(this.caps.rewarded) || typeof this.sdk.createRewardedVideoAd !== 'function') {
        return makeAdErrorResult(placementId, 'CAPABILITY_UNAVAILABLE', '当前渠道能力不提供激励视频广告', {
          hint: '先检查 caps.rewarded 是否 available',
        });
      }
      const adUnitId = this.adUnitIds.get(placementId);
      if (adUnitId === undefined) {
        return makeAdErrorResult(placementId, 'INTERNAL', `点位 "${placementId}" 缺少 adUnitId 映射（构造校验应已拦截）`, {
          hint: '检查 adUnitIds 配置',
        });
      }
      const existing = this.rewardedSlots.get(adUnitId);
      if (existing?.pending !== undefined) {
        return makeAdErrorResult(placementId, 'AD_NOT_READY', '该广告单元已有激励视频展示流程进行中', {
          hint: '广告单例不能并发展示；等待 onClose / onError 后再调用',
        });
      }

      // 奖励确认弹窗（控制反转）：在创建/展示广告之前调用；拒绝时不得展示广告。
      // 记录 generation：确认弹窗可能长时间挂起，期间若 dispose() 则不得再创建/展示广告。
      const generationAtShow = this.generation;
      if (options !== undefined) {
        const confirmResult = await this.runRewardedConfirm(placement, options);
        if (confirmResult !== undefined) {
          return confirmResult;
        }
        // dispose 可能在 await 期间发生：重检 disposed + generation，fail closed。
        if (this.disposed || this.generation !== generationAtShow) {
          return channelDisabledAdResult(placementId);
        }
      }

      const slotResult = this.getOrCreateRewardedSlot(placement, adUnitId);
      if (!slotResult.ok) {
        return adErrorFromServiceError(placementId, slotResult.error);
      }
      const slot = slotResult.slot;
      if (slot.pending !== undefined) {
        return makeAdErrorResult(placementId, 'AD_NOT_READY', '该广告单元已有激励视频展示流程进行中', {
          hint: '广告单例不能并发展示；等待 onClose / onError 后再调用',
        });
      }
      return await this.beginRewardedShow(slot, placement);
    } catch (error) {
      return makeAdErrorResult(
        typeof placementId === 'string' ? placementId : '',
        'INTERNAL',
        `微信渠道内部错误：${describeUnknownError(error)}`,
        { hint: '这是适配器缺陷；请附调用上下文上报' },
      );
    }
  }

  private async runRewardedConfirm(
    placement: AdPlacementDeclaration,
    options: ShowRewardedOptions,
  ): Promise<AdResult | undefined> {
    if (!isPlainObject(options)) {
      return makeAdErrorResult(placement.id, 'INVALID_ARGUMENT', 'showRewarded options 必须是对象', {
        hint: 'options 只支持 { confirm?: RewardConfirmUi }',
      });
    }
    const rawConfirm = options['confirm'];
    if (rawConfirm === undefined) {
      return undefined;
    }
    if (typeof rawConfirm !== 'function') {
      return makeAdErrorResult(placement.id, 'INVALID_ARGUMENT', 'options.confirm 必须是函数', {
        hint: 'RewardConfirmUi: (context) => Promise<"confirmed" | "declined">',
      });
    }
    const rewardDeclaration = placement.reward;
    if (rewardDeclaration === undefined) {
      return makeAdErrorResult(
        placement.id,
        'INTERNAL',
        `rewarded 点位 "${placement.id}" 缺少 reward 声明（构造校验应已拦截）`,
        { hint: '检查 services/ads.json 中的 rewarded 点位声明' },
      );
    }
    const confirm = rawConfirm as RewardConfirmUi;
    const context: RewardConfirmContext = {
      placementId: placement.id,
      reward: clonePlain(rewardDeclaration),
    };
    let decision: unknown;
    try {
      decision = await confirm(context);
    } catch (error) {
      return makeAdErrorResult(
        placement.id,
        'INTERNAL',
        `奖励确认回调抛出异常：${describeUnknownError(error)}`,
        { hint: 'confirm 回调不应抛错；请捕获 UI 异常并返回 declined' },
      );
    }
    if (decision === 'declined') {
      return makeNotShownResult(placement.id, 'confirm-declined');
    }
    if (decision !== 'confirmed') {
      return makeAdErrorResult(
        placement.id,
        'INVALID_ARGUMENT',
        `奖励确认回调返回了非法值：${String(decision)}`,
        { hint: 'RewardConfirmUi 只能返回 "confirmed" 或 "declined"' },
      );
    }
    return undefined;
  }

  private beginRewardedShow(slot: RewardedSlot, placement: AdPlacementDeclaration): Promise<AdResult> {
    return new Promise<AdResult>((resolvePromise) => {
      const pending: RewardedPending = {
        placement,
        phase: 'opening',
        retried: false,
        settled: false,
        resolve: (result: AdResult): void => {
          if (pending.settled) {
            return;
          }
          pending.settled = true;
          if (slot.pending === pending) {
            slot.pending = undefined;
          }
          resolvePromise(result);
        },
      };
      slot.pending = pending;
      slot.lastError = undefined;

      const ad = slot.ad;
      const attemptShow = (isRetry: boolean): void => {
        let showPromise: Promise<void>;
        try {
          showPromise = Promise.resolve(ad.show());
        } catch (error) {
          this.handleRewardedShowRejection(slot, pending, error, isRetry);
          return;
        }
        showPromise.then(
          () => {
            if (pending.settled) {
              return;
            }
            pending.phase = 'showing';
          },
          (error: unknown) => {
            if (pending.settled) {
              return;
            }
            this.handleRewardedShowRejection(slot, pending, error, isRetry);
          },
        );
      };
      attemptShow(false);
    });
  }

  private handleRewardedShowRejection(
    slot: RewardedSlot,
    pending: RewardedPending,
    error: unknown,
    isRetry: boolean,
  ): void {
    if (pending.settled) {
      return;
    }
    const primary = normalizeSdkError(error);
    const info = mergeSdkError(primary, slot.lastError);
    if (isRetry) {
      pending.resolve(mapRewardedShowFailure(pending.placement.id, info));
      return;
    }

    // 官方推荐模式：show() reject 后尝试 load() 再 show() 一次（基础库文档「拉取失败，重新拉取」）。
    pending.retried = true;
    const ad = slot.ad;
    if (typeof ad.load !== 'function') {
      pending.resolve(mapRewardedShowFailure(pending.placement.id, info));
      return;
    }
    let loadPromise: Promise<void>;
    try {
      loadPromise = Promise.resolve(ad.load());
    } catch (loadError) {
      const loadInfo = mergeSdkError(normalizeSdkError(loadError), slot.lastError ?? info);
      pending.resolve(mapRewardedShowFailure(pending.placement.id, loadInfo));
      return;
    }
    loadPromise.then(
      () => {
        if (pending.settled) {
          return;
        }
        slot.lastError = undefined;
        let retryShow: Promise<void>;
        try {
          retryShow = Promise.resolve(ad.show());
        } catch (retryError) {
          const retryInfo = mergeSdkError(normalizeSdkError(retryError), slot.lastError ?? info);
          pending.resolve(mapRewardedShowFailure(pending.placement.id, retryInfo));
          return;
        }
        retryShow.then(
          () => {
            if (pending.settled) {
              return;
            }
            pending.phase = 'showing';
          },
          (retryError: unknown) => {
            if (pending.settled) {
              return;
            }
            const retryInfo = mergeSdkError(normalizeSdkError(retryError), slot.lastError ?? info);
            pending.resolve(mapRewardedShowFailure(pending.placement.id, retryInfo));
          },
        );
      },
      (loadError: unknown) => {
        if (pending.settled) {
          return;
        }
        const loadInfo = mergeSdkError(normalizeSdkError(loadError), slot.lastError ?? info);
        pending.resolve(mapRewardedShowFailure(pending.placement.id, loadInfo));
      },
    );
  }

  private handleRewardedError(slot: RewardedSlot, res: unknown): void {
    const info = normalizeSdkError(res);
    if (info !== undefined) {
      slot.lastError = info;
    }
    const pending = slot.pending;
    if (pending !== undefined && !pending.settled && pending.phase === 'showing') {
      pending.resolve(mapRewardedShowFailure(pending.placement.id, mergeSdkError(info, slot.lastError)));
    }
  }

  private handleRewardedClose(slot: RewardedSlot, res?: WeChatRewardedCloseResult): void {
    const pending = slot.pending;
    if (pending === undefined || pending.settled) {
      return;
    }
    // 保守判定：仅 `res?.isEnded === true` 视为完整观看。
    // 官方文档提示基础库 < 2.1.0 的 onClose 无参数且可认为已看完；为避免无服务端校验时
    // 误发奖励（红线 19），本适配器将 `isEnded !== true`（false / undefined）统一判为 dismissed。
    if (res?.isEnded === true) {
      pending.resolve(this.buildRewardedViewedResult(pending.placement));
      return;
    }
    const dismissed: AdDismissedResult = {
      outcome: 'dismissed',
      placementId: pending.placement.id,
    };
    pending.resolve(dismissed);
  }

  private buildRewardedViewedResult(placement: AdPlacementDeclaration): AdResult {
    const declaration = placement.reward;
    if (declaration === undefined) {
      return makeAdErrorResult(
        placement.id,
        'INTERNAL',
        `rewarded 点位 "${placement.id}" 缺少 reward 声明（构造校验应已拦截）`,
        { hint: '检查 services/ads.json 中的 rewarded 点位声明' },
      );
    }
    if (declaration.grant.policy === 'client-acknowledged') {
      const viewed: AdViewedResult = {
        outcome: 'viewed',
        placementId: placement.id,
        reward: { verification: 'client-only', placementId: placement.id },
      };
      return viewed;
    }
    // server-verification-required：只签发 server-required token（由业务服务端校验）；
    // 永远不返回 server-verified（本渠道无客户端可验证的服务端回执）。
    if (this.tokenProvider === undefined) {
      return makeAdErrorResult(
        placement.id,
        'AD_REWARD_UNVERIFIED',
        `点位 "${placement.id}" 需要 server-required token，但未注入 tokenProvider`,
        { hint: '构造时必须为 server-verification-required 点位注入 tokenProvider' },
      );
    }
    let token: unknown;
    try {
      token = this.tokenProvider(placement.id);
    } catch (error) {
      return makeAdErrorResult(
        placement.id,
        'AD_REWARD_UNVERIFIED',
        `tokenProvider 为点位 "${placement.id}" 抛出异常：${describeUnknownError(error)}`,
        { hint: 'tokenProvider 不应抛错；失败时返回 error 且不发放奖励（不伪造 token/奖励）' },
      );
    }
    if (typeof token !== 'string' || token.trim().length === 0) {
      return makeAdErrorResult(
        placement.id,
        'AD_REWARD_UNVERIFIED',
        `tokenProvider 为点位 "${placement.id}" 返回了空 token`,
        { hint: 'tokenProvider 必须返回非空字符串；失败时返回 error 且不发放奖励（不伪造 token/奖励）' },
      );
    }
    const viewed: AdViewedResult = {
      outcome: 'viewed',
      placementId: placement.id,
      reward: { verification: 'server-required', placementId: placement.id, token },
    };
    return viewed;
  }

  // ── 内部：插屏 ──

  private async executeShowInterstitial(placementId: string): Promise<AdResult> {
    try {
      if (this.disposed) {
        return channelDisabledAdResult(typeof placementId === 'string' ? placementId : '');
      }
      if (typeof placementId !== 'string' || placementId.length === 0) {
        return makeAdErrorResult(
          typeof placementId === 'string' ? placementId : '',
          'INVALID_ARGUMENT',
          'placementId 必须是非空字符串',
          { hint: '传入 listPlacements() 中声明的点位 id' },
        );
      }
      const placement = this.placementMap.get(placementId);
      if (placement === undefined) {
        return makeAdErrorResult(
          placementId,
          'AD_PLACEMENT_UNKNOWN',
          `广告点位 "${placementId}" 未在配置中声明`,
          { hint: '只能引用 listPlacements() 中声明的点位（services/ads.json）' },
        );
      }
      if (placement.type !== 'interstitial') {
        return makeAdErrorResult(
          placementId,
          'INVALID_ARGUMENT',
          `点位 "${placementId}" 的类型是 ${placement.type}，不能调用 showInterstitial`,
          { hint: '只有 interstitial 点位可以调用 showInterstitial' },
        );
      }
      if (!isCapabilityAvailable(this.caps.interstitial) || typeof this.sdk.createInterstitialAd !== 'function') {
        return makeAdErrorResult(placementId, 'CAPABILITY_UNAVAILABLE', '当前渠道能力不提供插屏广告', {
          hint: '先检查 caps.interstitial 是否 available',
        });
      }
      const adUnitId = this.adUnitIds.get(placementId);
      if (adUnitId === undefined) {
        return makeAdErrorResult(placementId, 'INTERNAL', `点位 "${placementId}" 缺少 adUnitId 映射（构造校验应已拦截）`, {
          hint: '检查 adUnitIds 配置',
        });
      }
      const existing = this.interstitialSlots.get(adUnitId);
      if (existing?.busy === true) {
        return makeAdErrorResult(placementId, 'AD_NOT_READY', '该插屏广告单元已有展示流程进行中', {
          hint: '插屏广告不能并发展示；等待本次展示结束',
        });
      }
      const slotResult = this.getOrCreateInterstitialSlot(placement, adUnitId);
      if (!slotResult.ok) {
        return adErrorFromServiceError(placementId, slotResult.error);
      }
      const slot = slotResult.slot;
      if (slot.busy) {
        return makeAdErrorResult(placementId, 'AD_NOT_READY', '该插屏广告单元已有展示流程进行中', {
          hint: '插屏广告不能并发展示；等待本次展示结束',
        });
      }
      slot.busy = true;
      slot.lastError = undefined;
      try {
        let showFailed = false;
        let showError: unknown;
        try {
          await Promise.resolve(slot.ad.show());
        } catch (error) {
          showFailed = true;
          showError = error;
        }
        if (showFailed || slot.lastError !== undefined) {
          const info = mergeSdkError(normalizeSdkError(showError), slot.lastError);
          return mapInterstitialShowFailure(placementId, info);
        }
        if (this.disposed) {
          return channelDisabledAdResult(placementId);
        }
        // 插屏无奖励声明，且平台 onClose 无结果参数（无法区分是否完整观看）：
        // show() resolve 即表示广告已展示成功，返回 viewed + client-only（不产生任何奖励语义）。
        const viewed: AdViewedResult = {
          outcome: 'viewed',
          placementId,
          reward: { verification: 'client-only', placementId },
        };
        return viewed;
      } finally {
        slot.busy = false;
      }
    } catch (error) {
      return makeAdErrorResult(
        typeof placementId === 'string' ? placementId : '',
        'INTERNAL',
        `微信渠道内部错误：${describeUnknownError(error)}`,
        { hint: '这是适配器缺陷；请附调用上下文上报' },
      );
    }
  }

  // ── 内部：preload ──

  private async executePreload(placementId: string): Promise<ServiceResult<void>> {
    try {
      if (this.disposed) {
        return failServiceResult(channelDisabledError());
      }
      if (typeof placementId !== 'string' || placementId.length === 0) {
        return failServiceResult(
          makeWeChatServiceError('INVALID_ARGUMENT', 'placementId 必须是非空字符串', {
            hint: '传入 listPlacements() 中声明的点位 id',
          }),
        );
      }
      const placement = this.placementMap.get(placementId);
      if (placement === undefined) {
        return failServiceResult(
          makeWeChatServiceError('AD_PLACEMENT_UNKNOWN', `广告点位 "${placementId}" 未在配置中声明`, {
            hint: '只能预加载 listPlacements() 中声明的点位',
          }),
        );
      }
      if (placement.type === 'banner') {
        return failServiceResult(
          makeWeChatServiceError('INVALID_ARGUMENT', `banner 点位 "${placementId}" 不支持预加载`, {
            hint: 'BannerAd 创建后自动拉取，无 load() 方法；请直接 showBanner',
          }),
        );
      }
      const adUnitId = this.adUnitIds.get(placementId);
      if (adUnitId === undefined) {
        return failServiceResult(
          makeWeChatServiceError('INTERNAL', `点位 "${placementId}" 缺少 adUnitId 映射（构造校验应已拦截）`),
        );
      }

      if (placement.type === 'rewarded') {
        if (!isCapabilityAvailable(this.caps.rewarded) || typeof this.sdk.createRewardedVideoAd !== 'function') {
          return failServiceResult(
            makeWeChatServiceError('CAPABILITY_UNAVAILABLE', '当前渠道能力不提供激励视频广告', {
              hint: '先检查 caps.rewarded 是否 available',
            }),
          );
        }
        const slotResult = this.getOrCreateRewardedSlot(placement, adUnitId);
        if (!slotResult.ok) {
          return failServiceResult(slotResult.error);
        }
        const slot = slotResult.slot;
        slot.lastError = undefined;
        try {
          await Promise.resolve(slot.ad.load());
        } catch (error) {
          const info = mergeSdkError(normalizeSdkError(error), slot.lastError);
          return mapServiceFailure(info, '预加载失败');
        }
        if (this.disposed) {
          return failServiceResult(channelDisabledError());
        }
        return okVoidResult();
      }

      if (!isCapabilityAvailable(this.caps.interstitial) || typeof this.sdk.createInterstitialAd !== 'function') {
        return failServiceResult(
          makeWeChatServiceError('CAPABILITY_UNAVAILABLE', '当前渠道能力不提供插屏广告', {
            hint: '先检查 caps.interstitial 是否 available',
          }),
        );
      }
      const slotResult = this.getOrCreateInterstitialSlot(placement, adUnitId);
      if (!slotResult.ok) {
        return failServiceResult(slotResult.error);
      }
      const slot = slotResult.slot;
      if (typeof slot.ad.load !== 'function') {
        return failServiceResult(
          makeWeChatServiceError('CAPABILITY_UNAVAILABLE', '当前插屏广告实例不支持 load()', {
            hint: 'InterstitialAd.load() 需要基础库 2.8.0+；可检查 SDK 版本或直接 showInterstitial',
          }),
        );
      }
      slot.lastError = undefined;
      try {
        await Promise.resolve(slot.ad.load());
      } catch (error) {
        const info = mergeSdkError(normalizeSdkError(error), slot.lastError);
        return mapServiceFailure(info, '预加载失败');
      }
      if (this.disposed) {
        return failServiceResult(channelDisabledError());
      }
      return okVoidResult();
    } catch (error) {
      return failServiceResult(
        makeWeChatServiceError('INTERNAL', `微信渠道内部错误：${describeUnknownError(error)}`, {
          hint: '这是适配器缺陷；请附调用上下文上报',
        }),
      );
    }
  }

  // ── 内部：横幅 ──

  private resolveBannerStyle(rect: AdBannerRect): {
    readonly left: number;
    readonly top: number;
    readonly width: number;
    readonly height: number;
  } {
    const override = this.bannerStyle;
    return {
      left: override?.left ?? rect.x,
      top: override?.top ?? rect.y,
      width: override?.width ?? rect.width,
      height: override?.height ?? rect.height,
    };
  }

  private async executeShowBanner(
    placementId: string,
    rect: AdBannerRect,
  ): Promise<ServiceResult<BannerHandle>> {
    try {
      if (this.disposed) {
        return failServiceResult(channelDisabledError());
      }
      if (typeof placementId !== 'string' || placementId.length === 0) {
        return failServiceResult(
          makeWeChatServiceError('INVALID_ARGUMENT', 'placementId 必须是非空字符串', {
            hint: '传入 listPlacements() 中声明的点位 id',
          }),
        );
      }
      const placement = this.placementMap.get(placementId);
      if (placement === undefined) {
        return failServiceResult(
          makeWeChatServiceError('AD_PLACEMENT_UNKNOWN', `广告点位 "${placementId}" 未在配置中声明`, {
            hint: '只能引用 listPlacements() 中声明的点位',
          }),
        );
      }
      if (placement.type !== 'banner') {
        return failServiceResult(
          makeWeChatServiceError('INVALID_ARGUMENT', `点位 "${placementId}" 的类型是 ${placement.type}，不能调用 showBanner`, {
            hint: '只有 banner 点位可以调用 showBanner',
          }),
        );
      }
      if (!isCapabilityAvailable(this.caps.banner) || typeof this.sdk.createBannerAd !== 'function') {
        return failServiceResult(
          makeWeChatServiceError('CAPABILITY_UNAVAILABLE', '当前渠道能力不提供横幅广告', {
            hint: '先检查 caps.banner 是否 available',
          }),
        );
      }
      if (!isPlainObject(rect)) {
        return failServiceResult(
          makeWeChatServiceError('INVALID_ARGUMENT', 'rect 必须是 { x, y, width, height } 对象', {
            hint: '坐标为逻辑像素，宽高必须 > 0 且为有限数字',
          }),
        );
      }
      const x = rect['x'];
      const y = rect['y'];
      const width = rect['width'];
      const height = rect['height'];
      if (
        !isFiniteNumber(x) ||
        !isFiniteNumber(y) ||
        !isFiniteNumber(width) ||
        width <= 0 ||
        !isFiniteNumber(height) ||
        height <= 0
      ) {
        return failServiceResult(
          makeWeChatServiceError(
            'INVALID_ARGUMENT',
            'rect 非法：x / y 必须是有限数字，width / height 必须是 > 0 的有限数字',
            { hint: '坐标为逻辑像素' },
          ),
        );
      }
      const adUnitId = this.adUnitIds.get(placementId);
      if (adUnitId === undefined) {
        return failServiceResult(
          makeWeChatServiceError('INTERNAL', `点位 "${placementId}" 缺少 adUnitId 映射（构造校验应已拦截）`),
        );
      }
      const style = this.resolveBannerStyle(rect);

      let ad: WeChatBannerAd;
      try {
        ad = this.sdk.createBannerAd({ adUnitId, style });
      } catch (error) {
        return mapServiceFailure(normalizeSdkError(error), '横幅展示失败');
      }
      if (
        ad === null ||
        typeof ad !== 'object' ||
        typeof ad.show !== 'function' ||
        typeof ad.hide !== 'function' ||
        typeof ad.destroy !== 'function'
      ) {
        return failServiceResult(
          makeWeChatServiceError(
            'PLATFORM_ERROR',
            'SDK 返回的 Banner 广告实例缺少必要方法（show / hide / destroy）',
            { hint: '检查注入的 SDK 是否符合 WeChatAdSdk 结构接口' },
          ),
        );
      }

      const record: ActiveBannerRecord = {
        id: '',
        placementId,
        ad,
        rect: clonePlain(rect),
      };
      const errorHandler = (res: unknown): void => {
        const info = normalizeSdkError(res);
        if (info !== undefined) {
          record.lastError = info;
        }
      };
      record.errorHandler = errorHandler;
      if (typeof ad.onResize === 'function') {
        const resizeHandler = (res: WeChatBannerResizeResult): void => {
          if (isFiniteNumber(res.width) && isFiniteNumber(res.height)) {
            record.actualSize = { width: res.width, height: res.height };
          }
        };
        record.resizeHandler = resizeHandler;
        try {
          ad.onResize(resizeHandler);
        } catch (error) {
          this.teardownBannerInstance(record, false);
          return mapServiceFailure(normalizeSdkError(error), '横幅展示失败');
        }
      }
      try {
        if (typeof ad.onError === 'function') {
          ad.onError(errorHandler);
        }
      } catch (error) {
        this.teardownBannerInstance(record, false);
        return mapServiceFailure(normalizeSdkError(error), '横幅展示失败');
      }

      let showFailed = false;
      let showError: unknown;
      try {
        await Promise.resolve(ad.show());
      } catch (error) {
        showFailed = true;
        showError = error;
      }
      if (showFailed || record.lastError !== undefined) {
        const info = mergeSdkError(normalizeSdkError(showError), record.lastError);
        this.teardownBannerInstance(record, false);
        return mapServiceFailure(info, '横幅展示失败');
      }
      if (this.disposed) {
        this.teardownBannerInstance(record, false);
        return failServiceResult(channelDisabledError());
      }

      this.bannerCounter += 1;
      const generated = this.bannerIdGenerator(this.bannerCounter);
      const id = typeof generated === 'string' ? generated : '';
      if (id.length === 0) {
        this.teardownBannerInstance(record, false);
        return failServiceResult(
          makeWeChatServiceError('INTERNAL', 'bannerIdGenerator 返回了空句柄 id', {
            hint: 'bannerIdGenerator 必须返回非空字符串',
          }),
        );
      }
      if (this.activeBanners.has(id)) {
        this.teardownBannerInstance(record, false);
        return failServiceResult(
          makeWeChatServiceError('INVALID_ARGUMENT', `横幅句柄 id "${id}" 已处于显示状态`, {
            hint: '避免复用仍在显示中的句柄 id',
          }),
        );
      }
      record.id = id;
      this.activeBanners.set(id, record);
      return { ok: true, value: { id } };
    } catch (error) {
      return failServiceResult(
        makeWeChatServiceError('INTERNAL', `微信渠道内部错误：${describeUnknownError(error)}`, {
          hint: '这是适配器缺陷；请附调用上下文上报',
        }),
      );
    }
  }

  private async executeHideBanner(handle: BannerHandle): Promise<ServiceResult<void>> {
    try {
      if (this.disposed) {
        return failServiceResult(channelDisabledError());
      }
      if (!isPlainObject(handle) || typeof handle['id'] !== 'string' || handle['id'].length === 0) {
        return failServiceResult(
          makeWeChatServiceError('INVALID_ARGUMENT', '横幅句柄非法：需要 { id: 非空字符串 }', {
            hint: '传入 showBanner 成功返回的 BannerHandle',
          }),
        );
      }
      const handleId = handle['id'];
      const record = this.activeBanners.get(handleId);
      if (record === undefined) {
        return failServiceResult(
          makeWeChatServiceError('INVALID_ARGUMENT', `未知或已隐藏的横幅句柄 "${handleId}"`, {
            hint: '只能隐藏 showBanner 成功返回且尚未隐藏的句柄；重复隐藏会返回此错误',
          }),
        );
      }
      this.activeBanners.delete(handleId);
      const cleanup = this.teardownBannerInstance(record, true);
      if (cleanup.failed) {
        const info = normalizeSdkError(cleanup.error);
        return failServiceResult(
          serviceErrorFromInfo(
            'PLATFORM_ERROR',
            `隐藏/销毁横幅失败：${info?.errMsg ?? describeUnknownError(cleanup.error)}`,
            info,
          ),
        );
      }
      return okVoidResult();
    } catch (error) {
      return failServiceResult(
        makeWeChatServiceError('INTERNAL', `微信渠道内部错误：${describeUnknownError(error)}`, {
          hint: '这是适配器缺陷；请附调用上下文上报',
        }),
      );
    }
  }
}

export function createWeChatAdsService(options: WeChatAdsServiceOptions): WeChatAdsService {
  return new WeChatAdsService(options);
}
