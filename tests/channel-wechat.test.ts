/**
 * `@ventogame/channel-wechat` 测试：
 * - 伪造 SDK（符合 `WeChatAdSdk` 结构接口）驱动真实适配器逻辑；
 * - 构造校验 / 能力与方法存在性 / 四态与错误映射 / confirm / tokenProvider /
 *   单例缓存与监听器生命周期 / 并发 / preload / 横幅 / dispose；
 * - 与 Mock 运行同一套 `@ventogame/channel-contract` 的 `runAdsContractSuite`。
 *
 * 证据等级 1（伪造 SDK / 纯逻辑）：不代表真机或真实流量主 SDK 验证通过。
 */

import { describe, expect, test } from 'bun:test';

import {
  runAdsContractSuite,
  type AdsContractBannerStep,
  type AdsContractDriver,
  type AdsContractExpectedPlatformFields,
  type AdsContractPreloadStep,
  type AdsContractShowStep,
} from '../packages/channel-contract/src/index';
import {
  WeChatAdsService,
  WeChatChannelConfigError,
  createWeChatAdsService,
  validateWeChatAdsConfig,
  validateWeChatAdsOptions,
  type WeChatAdError,
  type WeChatAdSdk,
  type WeChatAdsConfig,
  type WeChatAdsServiceOptions,
  type WeChatBannerAd,
  type WeChatBannerAdOptions,
  type WeChatBannerResizeResult,
  type WeChatBannerStyle,
  type WeChatInterstitialAd,
  type WeChatInterstitialAdOptions,
  type WeChatRewardedCloseResult,
  type WeChatRewardedVideoAd,
  type WeChatRewardedVideoAdOptions,
} from '../packages/channel-wechat/src/index';
import type {
  AdNotShownReason,
  AdPlacementDeclaration,
  AdResult,
  ServiceErrorCode,
} from '../packages/platform-services/src/index';

// ────────────────────────────────────────────────────────────────────────────
// 配置样本与广告位映射
// ────────────────────────────────────────────────────────────────────────────

const SAMPLE_CONFIG: WeChatAdsConfig = {
  version: 1,
  placements: [
    {
      id: 'battle.revive',
      type: 'rewarded',
      trigger: '战斗失败后复活一次',
      reward: { kind: 'revive', grant: { policy: 'client-acknowledged' } },
      frequencyCap: { maxPerSession: 2, minIntervalMs: 30_000, maxPerDay: 10 },
    },
    {
      id: 'shop-bonus',
      type: 'rewarded',
      trigger: '商店领取额外奖励',
      reward: { kind: 'gold-pack', grant: { policy: 'server-verification-required' } },
    },
    {
      id: 'stage-clear-interstitial',
      type: 'interstitial',
      trigger: '关卡结算后',
      frequencyCap: { maxPerDay: 5 },
    },
    {
      id: 'lobby-banner',
      type: 'banner',
      trigger: '大厅底部常驻',
    },
  ],
};

const AD_UNIT_IDS: Readonly<Record<string, string>> = {
  'battle.revive': 'adunit-revive',
  'shop-bonus': 'adunit-bonus',
  'stage-clear-interstitial': 'adunit-interstitial',
  'lobby-banner': 'adunit-banner',
};

const PLACEMENT_AD_UNIT: Readonly<Record<string, string>> = AD_UNIT_IDS;
const PLACEMENT_TYPE: Readonly<Record<string, 'rewarded' | 'interstitial' | 'banner'>> = {
  'battle.revive': 'rewarded',
  'shop-bonus': 'rewarded',
  'stage-clear-interstitial': 'interstitial',
  'lobby-banner': 'banner',
};

// ────────────────────────────────────────────────────────────────────────────
// 伪造 SDK
// ────────────────────────────────────────────────────────────────────────────

type LoadBehavior =
  | { readonly type: 'resolve' }
  | { readonly type: 'reject'; readonly error?: unknown; readonly syncThrow?: boolean };

type RewardedShowBehavior =
  | { readonly type: 'close'; readonly isEnded?: boolean; readonly closeSync?: boolean }
  | { readonly type: 'manual' }
  | { readonly type: 'reject'; readonly error?: unknown; readonly emitError?: boolean; readonly syncThrow?: boolean };

type InterstitialShowBehavior =
  | { readonly type: 'resolve' }
  | { readonly type: 'hold' }
  | { readonly type: 'reject'; readonly error?: unknown; readonly emitError?: boolean; readonly syncThrow?: boolean };

type BannerShowBehavior =
  | { readonly type: 'resolve' }
  | { readonly type: 'reject'; readonly error?: unknown; readonly emitError?: boolean; readonly syncThrow?: boolean };

function dequeue<T>(queues: Map<string, T[]>, key: string): T | undefined {
  const queue = queues.get(key);
  if (queue === undefined || queue.length === 0) {
    return undefined;
  }
  const item = queue.shift();
  if (queue.length === 0) {
    queues.delete(key);
  }
  return item;
}

function enqueue<T>(queues: Map<string, T[]>, key: string, items: readonly T[]): void {
  let queue = queues.get(key);
  if (queue === undefined) {
    queue = [];
    queues.set(key, queue);
  }
  queue.push(...items);
}

function toAdError(error: unknown): WeChatAdError {
  if (typeof error === 'object' && error !== null) {
    const record = error as Record<string, unknown>;
    return {
      ...(typeof record['errCode'] === 'number' ? { errCode: record['errCode'] } : {}),
      ...(typeof record['errMsg'] === 'string' ? { errMsg: record['errMsg'] } : {}),
    };
  }
  return { errMsg: String(error) };
}

class FakeRewardedAd implements WeChatRewardedVideoAd {
  readonly adUnitId: string;
  showCallCount = 0;
  loadCallCount = 0;
  onCloseRegistrations = 0;
  onErrorRegistrations = 0;
  offCloseCalls = 0;
  offErrorCalls = 0;
  destroyCalls = 0;
  readonly serverSideVerificationCalls: unknown[] = [];
  private readonly sdk: FakeWeChatAdSdk;
  private readonly closeListeners: Array<(res?: WeChatRewardedCloseResult) => void> = [];
  private readonly errorListeners: Array<(res: WeChatAdError) => void> = [];

  constructor(sdk: FakeWeChatAdSdk, adUnitId: string) {
    this.sdk = sdk;
    this.adUnitId = adUnitId;
  }

  show(): Promise<void> {
    this.showCallCount += 1;
    this.sdk.recordShow(this.adUnitId);
    const behavior = dequeue(this.sdk.rewardedShowQueues, this.adUnitId) ?? {
      type: 'close' as const,
      isEnded: true,
    };
    if (behavior.type === 'manual') {
      return Promise.resolve();
    }
    if (behavior.type === 'reject') {
      const error = behavior.error ?? { errCode: 1004, errMsg: 'no suitable ad' };
      if (behavior.syncThrow === true) {
        throw error;
      }
      if (behavior.emitError === true) {
        this.emitError(toAdError(error));
      }
      return Promise.reject(error);
    }
    if (behavior.closeSync === true) {
      this.emitClose({ isEnded: behavior.isEnded });
      return Promise.resolve();
    }
    const resolved = Promise.resolve();
    resolved.then(() => {
      this.emitClose({ isEnded: behavior.isEnded });
    });
    return resolved;
  }

  load(): Promise<void> {
    this.loadCallCount += 1;
    const behavior = dequeue(this.sdk.rewardedLoadQueues, this.adUnitId) ?? { type: 'resolve' as const };
    if (behavior.type === 'reject') {
      const error = behavior.error ?? { errCode: 1004, errMsg: 'no suitable ad' };
      if (behavior.syncThrow === true) {
        throw error;
      }
      return Promise.reject(error);
    }
    return Promise.resolve();
  }

  onClose(listener: (res?: WeChatRewardedCloseResult) => void): void {
    this.onCloseRegistrations += 1;
    this.closeListeners.push(listener);
  }

  offClose(listener: (res?: WeChatRewardedCloseResult) => void): void {
    this.offCloseCalls += 1;
    const index = this.closeListeners.indexOf(listener);
    if (index >= 0) {
      this.closeListeners.splice(index, 1);
    }
  }

  onError(listener: (res: WeChatAdError) => void): void {
    this.onErrorRegistrations += 1;
    this.errorListeners.push(listener);
  }

  offError(listener: (res: WeChatAdError) => void): void {
    this.offErrorCalls += 1;
    const index = this.errorListeners.indexOf(listener);
    if (index >= 0) {
      this.errorListeners.splice(index, 1);
    }
  }

  destroy(): void {
    this.destroyCalls += 1;
  }

  setServerSideVerificationData(data: unknown): void {
    this.serverSideVerificationCalls.push(data);
  }

  emitClose(res?: WeChatRewardedCloseResult): void {
    for (const listener of [...this.closeListeners]) {
      listener(res);
    }
  }

  emitError(res: WeChatAdError): void {
    for (const listener of [...this.errorListeners]) {
      listener(res);
    }
  }

  get closeListenerCount(): number {
    return this.closeListeners.length;
  }

  get errorListenerCount(): number {
    return this.errorListeners.length;
  }
}

class FakeInterstitialAd implements WeChatInterstitialAd {
  readonly adUnitId: string;
  showCallCount = 0;
  loadCallCount = 0;
  onErrorRegistrations = 0;
  offErrorCalls = 0;
  destroyCalls = 0;
  private readonly sdk: FakeWeChatAdSdk;
  private readonly errorListeners: Array<(res: WeChatAdError) => void> = [];
  private pendingShow?: { readonly resolve: () => void; readonly reject: (error?: unknown) => void };

  constructor(sdk: FakeWeChatAdSdk, adUnitId: string) {
    this.sdk = sdk;
    this.adUnitId = adUnitId;
  }

  show(): Promise<void> {
    this.showCallCount += 1;
    this.sdk.recordShow(this.adUnitId);
    const behavior = dequeue(this.sdk.interstitialShowQueues, this.adUnitId) ?? { type: 'resolve' as const };
    if (behavior.type === 'hold') {
      return new Promise<void>((resolve, reject) => {
        this.pendingShow = { resolve, reject };
      });
    }
    if (behavior.type === 'reject') {
      const error = behavior.error ?? { errCode: 2004, errMsg: 'render failed' };
      if (behavior.syncThrow === true) {
        throw error;
      }
      if (behavior.emitError === true) {
        this.emitError(toAdError(error));
      }
      return Promise.reject(error);
    }
    return Promise.resolve();
  }

  load(): Promise<void> {
    this.loadCallCount += 1;
    const behavior = dequeue(this.sdk.interstitialLoadQueues, this.adUnitId) ?? { type: 'resolve' as const };
    if (behavior.type === 'reject') {
      const error = behavior.error ?? { errCode: 1004, errMsg: 'no suitable ad' };
      if (behavior.syncThrow === true) {
        throw error;
      }
      return Promise.reject(error);
    }
    return Promise.resolve();
  }

  onError(listener: (res: WeChatAdError) => void): void {
    this.onErrorRegistrations += 1;
    this.errorListeners.push(listener);
  }

  offError(listener: (res: WeChatAdError) => void): void {
    this.offErrorCalls += 1;
    const index = this.errorListeners.indexOf(listener);
    if (index >= 0) {
      this.errorListeners.splice(index, 1);
    }
  }

  destroy(): void {
    this.destroyCalls += 1;
  }

  emitError(res: WeChatAdError): void {
    for (const listener of [...this.errorListeners]) {
      listener(res);
    }
  }

  resolveShow(): void {
    const pending = this.pendingShow;
    this.pendingShow = undefined;
    pending?.resolve();
  }

  rejectShow(error?: unknown): void {
    const pending = this.pendingShow;
    this.pendingShow = undefined;
    pending?.reject(error);
  }

  get errorListenerCount(): number {
    return this.errorListeners.length;
  }
}

class FakeBannerAd implements WeChatBannerAd {
  readonly adUnitId: string;
  readonly style: WeChatBannerStyle;
  showCallCount = 0;
  hideCalls = 0;
  destroyCalls = 0;
  onErrorRegistrations = 0;
  offErrorCalls = 0;
  offResizeCalls = 0;
  hideError?: unknown;
  destroyError?: unknown;
  private readonly sdk: FakeWeChatAdSdk;
  private readonly errorListeners: Array<(res: WeChatAdError) => void> = [];
  private readonly resizeListeners: Array<(res: WeChatBannerResizeResult) => void> = [];

  constructor(sdk: FakeWeChatAdSdk, options: WeChatBannerAdOptions) {
    this.sdk = sdk;
    this.adUnitId = options.adUnitId;
    this.style = options.style;
  }

  show(): Promise<void> {
    this.showCallCount += 1;
    this.sdk.recordShow(this.adUnitId);
    const behavior = dequeue(this.sdk.bannerShowQueues, this.adUnitId) ?? { type: 'resolve' as const };
    if (behavior.type === 'reject') {
      const error = behavior.error ?? { errCode: 1004, errMsg: 'no suitable ad' };
      if (behavior.syncThrow === true) {
        throw error;
      }
      if (behavior.emitError === true) {
        this.emitError(toAdError(error));
      }
      return Promise.reject(error);
    }
    return Promise.resolve();
  }

  hide(): void {
    this.hideCalls += 1;
    if (this.hideError !== undefined) {
      throw this.hideError;
    }
  }

  destroy(): void {
    this.destroyCalls += 1;
    if (this.destroyError !== undefined) {
      throw this.destroyError;
    }
  }

  onError(listener: (res: WeChatAdError) => void): void {
    this.onErrorRegistrations += 1;
    this.errorListeners.push(listener);
  }

  offError(listener: (res: WeChatAdError) => void): void {
    this.offErrorCalls += 1;
    const index = this.errorListeners.indexOf(listener);
    if (index >= 0) {
      this.errorListeners.splice(index, 1);
    }
  }

  onResize(listener: (res: WeChatBannerResizeResult) => void): void {
    this.resizeListeners.push(listener);
  }

  offResize(listener: (res: WeChatBannerResizeResult) => void): void {
    this.offResizeCalls += 1;
    const index = this.resizeListeners.indexOf(listener);
    if (index >= 0) {
      this.resizeListeners.splice(index, 1);
    }
  }

  emitError(res: WeChatAdError): void {
    for (const listener of [...this.errorListeners]) {
      listener(res);
    }
  }

  emitResize(res: WeChatBannerResizeResult): void {
    for (const listener of [...this.resizeListeners]) {
      listener(res);
    }
  }

  get errorListenerCount(): number {
    return this.errorListeners.length;
  }

  get resizeListenerCount(): number {
    return this.resizeListeners.length;
  }
}

class FakeWeChatAdSdk implements WeChatAdSdk {
  createRewardedVideoAd?: (options: WeChatRewardedVideoAdOptions) => WeChatRewardedVideoAd;
  createInterstitialAd?: (options: WeChatInterstitialAdOptions) => WeChatInterstitialAd;
  createBannerAd?: (options: WeChatBannerAdOptions) => WeChatBannerAd;

  readonly rewardedCreateOptions: WeChatRewardedVideoAdOptions[] = [];
  readonly interstitialCreateOptions: WeChatInterstitialAdOptions[] = [];
  readonly bannerCreateOptions: WeChatBannerAdOptions[] = [];
  readonly rewardedInstances = new Map<string, FakeRewardedAd>();
  readonly interstitialInstances = new Map<string, FakeInterstitialAd[]>();
  readonly bannerInstances = new Map<string, FakeBannerAd[]>();

  readonly rewardedShowQueues = new Map<string, RewardedShowBehavior[]>();
  readonly rewardedLoadQueues = new Map<string, LoadBehavior[]>();
  readonly interstitialShowQueues = new Map<string, InterstitialShowBehavior[]>();
  readonly interstitialLoadQueues = new Map<string, LoadBehavior[]>();
  readonly bannerShowQueues = new Map<string, BannerShowBehavior[]>();

  private readonly showCounts = new Map<string, number>();

  constructor(config: { readonly omit?: readonly ('rewarded' | 'interstitial' | 'banner')[] } = {}) {
    const omit = new Set(config.omit ?? []);
    if (!omit.has('rewarded')) {
      this.createRewardedVideoAd = (options: WeChatRewardedVideoAdOptions): WeChatRewardedVideoAd => {
        this.rewardedCreateOptions.push({ ...options });
        let ad = this.rewardedInstances.get(options.adUnitId);
        if (ad === undefined) {
          ad = new FakeRewardedAd(this, options.adUnitId);
          this.rewardedInstances.set(options.adUnitId, ad);
        }
        return ad;
      };
    }
    if (!omit.has('interstitial')) {
      this.createInterstitialAd = (options: WeChatInterstitialAdOptions): WeChatInterstitialAd => {
        this.interstitialCreateOptions.push({ ...options });
        const ad = new FakeInterstitialAd(this, options.adUnitId);
        const list = this.interstitialInstances.get(options.adUnitId) ?? [];
        list.push(ad);
        this.interstitialInstances.set(options.adUnitId, list);
        return ad;
      };
    }
    if (!omit.has('banner')) {
      this.createBannerAd = (options: WeChatBannerAdOptions): WeChatBannerAd => {
        this.bannerCreateOptions.push({ ...options, style: { ...options.style } });
        const ad = new FakeBannerAd(this, options);
        const list = this.bannerInstances.get(options.adUnitId) ?? [];
        list.push(ad);
        this.bannerInstances.set(options.adUnitId, list);
        return ad;
      };
    }
  }

  reset(): void {
    this.rewardedCreateOptions.length = 0;
    this.interstitialCreateOptions.length = 0;
    this.bannerCreateOptions.length = 0;
    this.rewardedInstances.clear();
    this.interstitialInstances.clear();
    this.bannerInstances.clear();
    this.rewardedShowQueues.clear();
    this.rewardedLoadQueues.clear();
    this.interstitialShowQueues.clear();
    this.interstitialLoadQueues.clear();
    this.bannerShowQueues.clear();
    this.showCounts.clear();
  }

  recordShow(adUnitId: string): void {
    this.showCounts.set(adUnitId, (this.showCounts.get(adUnitId) ?? 0) + 1);
  }

  showCount(adUnitId: string | undefined): number {
    if (adUnitId === undefined) {
      return 0;
    }
    return this.showCounts.get(adUnitId) ?? 0;
  }

  pushRewardedShow(adUnitId: string, ...behaviors: RewardedShowBehavior[]): void {
    enqueue(this.rewardedShowQueues, adUnitId, behaviors);
  }

  pushRewardedLoad(adUnitId: string, ...behaviors: LoadBehavior[]): void {
    enqueue(this.rewardedLoadQueues, adUnitId, behaviors);
  }

  pushInterstitialShow(adUnitId: string, ...behaviors: InterstitialShowBehavior[]): void {
    enqueue(this.interstitialShowQueues, adUnitId, behaviors);
  }

  pushInterstitialLoad(adUnitId: string, ...behaviors: LoadBehavior[]): void {
    enqueue(this.interstitialLoadQueues, adUnitId, behaviors);
  }

  pushBannerShow(adUnitId: string, ...behaviors: BannerShowBehavior[]): void {
    enqueue(this.bannerShowQueues, adUnitId, behaviors);
  }

  rewarded(adUnitId: string): FakeRewardedAd {
    const ad = this.rewardedInstances.get(adUnitId);
    if (ad === undefined) {
      throw new Error(`伪造 SDK：未创建激励视频实例 ${adUnitId}`);
    }
    return ad;
  }

  interstitial(adUnitId: string): FakeInterstitialAd {
    const list = this.interstitialInstances.get(adUnitId);
    const ad = list?.[list.length - 1];
    if (ad === undefined) {
      throw new Error(`伪造 SDK：未创建插屏实例 ${adUnitId}`);
    }
    return ad;
  }

  banner(adUnitId: string): FakeBannerAd {
    const list = this.bannerInstances.get(adUnitId);
    const ad = list?.[list.length - 1];
    if (ad === undefined) {
      throw new Error(`伪造 SDK：未创建横幅实例 ${adUnitId}`);
    }
    return ad;
  }
}

function makeService(
  sdk: FakeWeChatAdSdk,
  overrides: Partial<WeChatAdsServiceOptions> = {},
): WeChatAdsService {
  return createWeChatAdsService({
    sdk,
    config: SAMPLE_CONFIG,
    adUnitIds: AD_UNIT_IDS,
    tokenProvider: (placementId) => `wx-token-${placementId}`,
    ...overrides,
  });
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

function expectServiceErrorCode(result: AdResult, code: ServiceErrorCode): Extract<AdResult, { outcome: 'error' }> {
  expect(result.outcome).toBe('error');
  if (result.outcome !== 'error') {
    throw new Error(`期望 error 结果，实际 ${result.outcome}`);
  }
  expect(result.error.code).toBe(code);
  expect(result.error.service).toBe('ads');
  expect(result.error.message.length).toBeGreaterThan(0);
  return result;
}

// ────────────────────────────────────────────────────────────────────────────
// 共享契约测试：WeChat 适配器（完整 SDK + 缺少 createBannerAd 的 SDK）
// ────────────────────────────────────────────────────────────────────────────

function scriptedErrCodeForShow(
  placementType: 'rewarded' | 'interstitial',
  code: ServiceErrorCode,
): number {
  if (placementType === 'rewarded') {
    if (code === 'PLATFORM_REJECTED') {
      return 1005;
    }
    return 1003;
  }
  if (code === 'PLATFORM_REJECTED') {
    return 1005;
  }
  return 2004;
}

function scriptedErrCodeForLoadOrBanner(code: ServiceErrorCode): number {
  if (code === 'AD_NOT_READY') {
    return 1004;
  }
  if (code === 'PLATFORM_REJECTED') {
    return 1005;
  }
  return 1003;
}

function scriptedNotShownErrCode(type: 'rewarded' | 'interstitial', reason: string): number | undefined {
  if (reason === 'no-fill') {
    return 1004;
  }
  if (type === 'interstitial') {
    if (reason === 'startup-blocked') {
      return 2001;
    }
    if (reason === 'frequency-capped') {
      return 2002;
    }
  }
  return undefined;
}

function createWeChatContractDriver(sdk: FakeWeChatAdSdk): AdsContractDriver {
  const adUnitOf = (placementId: string): string => {
    const adUnitId = PLACEMENT_AD_UNIT[placementId];
    if (adUnitId === undefined) {
      throw new Error(`未知点位 ${placementId}`);
    }
    return adUnitId;
  };

  return {
    reset: () => {
      sdk.reset();
    },
    scriptShow: (_service, placementId, step: AdsContractShowStep) => {
      const type = PLACEMENT_TYPE[placementId];
      if (type === undefined) {
        throw new Error(`未知点位 ${placementId}`);
      }
      const adUnitId = adUnitOf(placementId);
      if (type === 'rewarded') {
        if (step.outcome === 'viewed') {
          sdk.pushRewardedShow(adUnitId, { type: 'close', isEnded: true });
          return;
        }
        if (step.outcome === 'dismissed') {
          sdk.pushRewardedShow(adUnitId, { type: 'close', isEnded: false });
          return;
        }
        if (step.outcome === 'not_shown') {
          const errCode = scriptedNotShownErrCode('rewarded', step.reason);
          if (errCode === undefined) {
            throw new Error(`伪造 SDK 不支持 rewarded 脚本化 not_shown reason=${step.reason}`);
          }
          const error = { errCode, errMsg: step.platformMessage ?? 'no suitable ad' };
          sdk.pushRewardedShow(adUnitId, { type: 'reject', error });
          sdk.pushRewardedLoad(adUnitId, { type: 'reject', error });
          return;
        }
        const errCode = scriptedErrCodeForShow('rewarded', step.code);
        const error = { errCode, errMsg: step.platformMessage ?? 'platform error' };
        sdk.pushRewardedShow(adUnitId, { type: 'reject', error });
        sdk.pushRewardedLoad(adUnitId, { type: 'reject', error });
        return;
      }
      if (type === 'interstitial') {
        if (step.outcome === 'viewed') {
          sdk.pushInterstitialShow(adUnitId, { type: 'resolve' });
          return;
        }
        if (step.outcome === 'dismissed') {
          throw new Error('伪造 SDK 不支持 interstitial 脚本化 dismissed（平台无 isEnded，无法区分）');
        }
        if (step.outcome === 'not_shown') {
          const errCode = scriptedNotShownErrCode('interstitial', step.reason);
          if (errCode === undefined) {
            throw new Error(`伪造 SDK 不支持 interstitial 脚本化 not_shown reason=${step.reason}`);
          }
          sdk.pushInterstitialShow(adUnitId, {
            type: 'reject',
            error: { errCode, errMsg: step.platformMessage ?? 'startup blocked' },
          });
          return;
        }
        const errCode = scriptedErrCodeForShow('interstitial', step.code);
        sdk.pushInterstitialShow(adUnitId, {
          type: 'reject',
          error: { errCode, errMsg: step.platformMessage ?? 'interstitial error' },
        });
        return;
      }
      throw new Error('scriptShow 只用于 rewarded / interstitial 点位');
    },
    scriptPreload: (_service, placementId, step: AdsContractPreloadStep) => {
      const type = PLACEMENT_TYPE[placementId];
      if (type === undefined || type === 'banner') {
        throw new Error(`伪造 SDK 不支持对 ${placementId} 脚本化 preload`);
      }
      const adUnitId = adUnitOf(placementId);
      const behavior: LoadBehavior = step.ok
        ? { type: 'resolve' }
        : {
            type: 'reject',
            error: {
              errCode: scriptedErrCodeForLoadOrBanner(step.code),
              errMsg: step.message ?? 'preload failed',
            },
          };
      if (type === 'rewarded') {
        sdk.pushRewardedLoad(adUnitId, behavior);
      } else {
        sdk.pushInterstitialLoad(adUnitId, behavior);
      }
    },
    scriptBanner: (_service, placementId, step: AdsContractBannerStep) => {
      const type = PLACEMENT_TYPE[placementId];
      if (type !== 'banner') {
        throw new Error('scriptBanner 只用于 banner 点位');
      }
      const adUnitId = adUnitOf(placementId);
      if (step.ok) {
        sdk.pushBannerShow(adUnitId, { type: 'resolve' });
        return;
      }
      sdk.pushBannerShow(adUnitId, {
        type: 'reject',
        error: {
          errCode: scriptedErrCodeForLoadOrBanner(step.code),
          errMsg: step.message ?? 'banner failed',
        },
      });
    },
    setReady: () => {
      throw new Error('微信伪造 SDK 不支持 Mock 的 not-ready 脚本语义（见 support.preloadNotReadyFlow=false）');
    },
    getShowCount: (_service, placementId) => sdk.showCount(PLACEMENT_AD_UNIT[placementId]),
    support: {
      scriptedOutcomes: {
        interstitial: ['viewed', 'not_shown', 'error'],
      },
      platformFieldOutcomes: {
        rewarded: ['not_shown', 'error'],
        interstitial: ['not_shown', 'error'],
      },
      preloadNotReadyFlow: false,
      scriptedErrorPassThrough: false,
    },
    expectedPlatformFields: (_service, placementId, step): AdsContractExpectedPlatformFields | undefined => {
      const type = PLACEMENT_TYPE[placementId];
      if (type === undefined) {
        return undefined;
      }
      if (step.outcome === 'not_shown' && type !== 'banner') {
        const errCode = scriptedNotShownErrCode(type, step.reason);
        if (errCode === undefined) {
          return undefined;
        }
        return {
          platformCode: errCode,
          ...(step.platformMessage === undefined ? {} : { platformMessage: step.platformMessage }),
        };
      }
      if (step.outcome === 'error' && type !== 'banner') {
        const errCode = scriptedErrCodeForShow(type, step.code);
        return {
          platformCode: errCode,
          ...(step.platformMessage === undefined ? {} : { platformMessage: step.platformMessage }),
        };
      }
      return undefined;
    },
  };
}

{
  const sdk = new FakeWeChatAdSdk();
  runAdsContractSuite({
    describeName: 'channel-wechat 契约（注入完整伪造 SDK：rewarded/interstitial/banner 可用，serverVerifiedReward / rewardConfirmUi 不可用）',
    config: SAMPLE_CONFIG,
    createService: () => makeService(sdk),
    driver: createWeChatContractDriver(sdk),
  });
}

{
  const sdkNoBanner = new FakeWeChatAdSdk({ omit: ['banner'] });
  runAdsContractSuite({
    describeName: 'channel-wechat 契约（注入 SDK 缺少 createBannerAd：banner 不可用且方法不存在）',
    config: SAMPLE_CONFIG,
    createService: () => makeService(sdkNoBanner),
    driver: createWeChatContractDriver(sdkNoBanner),
  });
}

// ────────────────────────────────────────────────────────────────────────────
// 构造期配置校验
// ────────────────────────────────────────────────────────────────────────────

describe('构造期配置校验（明确失败，不静默）', () => {
  const validSdk = (): FakeWeChatAdSdk => new FakeWeChatAdSdk();

  test('有效配置通过校验；未知字段 / 版本 / 点位约束与通用 Schema 一致', () => {
    expect(validateWeChatAdsConfig(SAMPLE_CONFIG)).toEqual([]);
    expect(
      validateWeChatAdsOptions({
        sdk: validSdk(),
        config: SAMPLE_CONFIG,
        adUnitIds: AD_UNIT_IDS,
        tokenProvider: () => 't',
      }),
    ).toEqual([]);

    const invalidCases: Array<[unknown, string]> = [
      [null, ''],
      [{ version: 1 }, '/placements'],
      [{ version: 2, placements: [] }, '/version'],
      [{ version: 1, placements: [], extra: 1 }, '/extra'],
      [{ version: 1, placements: [{ id: 'ok', type: 'video', trigger: 't' }] }, '/placements/0/type'],
      [{ version: 1, placements: [{ id: 'Bad.Id', type: 'banner', trigger: 't' }] }, '/placements/0/id'],
      [{ version: 1, placements: [{ id: 'ok', type: 'banner', trigger: '' }] }, '/placements/0/trigger'],
      [{ version: 1, placements: [{ id: 'ok', type: 'rewarded', trigger: 't' }] }, '/placements/0/reward'],
      [{ version: 1, placements: [{ id: 'ok', type: 'banner', trigger: 't', reward: { kind: 'x', grant: { policy: 'client-acknowledged' } } }] }, '/placements/0/reward'],
      [
        {
          version: 1,
          placements: [
            { id: 'dup', type: 'banner', trigger: 't' },
            { id: 'dup', type: 'banner', trigger: 't' },
          ],
        },
        '/placements/1/id',
      ],
      [{ version: 1, placements: [{ id: 'ok', type: 'banner', trigger: 't', frequencyCap: {} }] }, '/placements/0/frequencyCap'],
      [{ version: 1, placements: [{ id: 'ok', type: 'banner', trigger: 't', frequencyCap: { maxPerDay: -1 } }] }, '/placements/0/frequencyCap/maxPerDay'],
      [{ version: 1, placements: [{ id: 'ok', type: 'rewarded', trigger: 't', reward: { kind: 'x', grant: { policy: 'magic' } } }] }, '/placements/0/reward/grant/policy'],
    ];
    for (const [config, fragment] of invalidCases) {
      const issues = validateWeChatAdsConfig(config);
      expect(issues.length).toBeGreaterThan(0);
      expect(issues.some((issue) => issue.path.includes(fragment))).toBe(true);
    }
  });

  test('sdk 边界校验：非对象 / 工厂非函数 / 未知方法拒绝', () => {
    expect(validateWeChatAdsOptions({ config: SAMPLE_CONFIG, adUnitIds: AD_UNIT_IDS, tokenProvider: () => 't' }))
      .toEqual([expect.objectContaining({ path: '/sdk' })]);
    const badSdk = validateWeChatAdsOptions({
      sdk: { createBannerAd: 'nope' },
      config: SAMPLE_CONFIG,
      adUnitIds: AD_UNIT_IDS,
      tokenProvider: () => 't',
    });
    expect(badSdk.some((issue) => issue.path === '/sdk/createBannerAd')).toBe(true);
    // 结构接口允许注入对象带额外字段（真实 wx 门面可能挂有其它方法），但三个已知工厂必须为函数
    const extraSdk = validateWeChatAdsOptions({
      sdk: { ...validSdk(), createCustomAd: () => ({}) },
      config: SAMPLE_CONFIG,
      adUnitIds: AD_UNIT_IDS,
      tokenProvider: () => 't',
    });
    expect(extraSdk).toEqual([]);
  });

  test('adUnitIds 严格校验：缺失 / 未知 key / 空值 / 重复广告位 ID', () => {
    const base = { sdk: validSdk(), config: SAMPLE_CONFIG, tokenProvider: () => 't' };
    const missing = validateWeChatAdsOptions({
      ...base,
      adUnitIds: { 'battle.revive': 'a', 'shop-bonus': 'b', 'stage-clear-interstitial': 'c' },
    });
    expect(missing.some((issue) => issue.path === '/adUnitIds/lobby-banner')).toBe(true);

    const unknown = validateWeChatAdsOptions({
      ...base,
      adUnitIds: { ...AD_UNIT_IDS, ghost: 'x' },
    });
    expect(unknown.some((issue) => issue.path === '/adUnitIds/ghost')).toBe(true);

    const empty = validateWeChatAdsOptions({
      ...base,
      adUnitIds: { ...AD_UNIT_IDS, 'lobby-banner': '   ' },
    });
    expect(empty.some((issue) => issue.path === '/adUnitIds/lobby-banner')).toBe(true);

    const duplicate = validateWeChatAdsOptions({
      ...base,
      adUnitIds: { ...AD_UNIT_IDS, 'lobby-banner': AD_UNIT_IDS['battle.revive'] },
    });
    expect(duplicate.some((issue) => issue.path === '/adUnitIds/lobby-banner' && issue.message.includes('重复'))).toBe(true);

    const notObject = validateWeChatAdsOptions({ ...base, adUnitIds: 'nope' });
    expect(notObject.some((issue) => issue.path === '/adUnitIds')).toBe(true);
  });

  test('server-verification-required 点位必须注入 tokenProvider；bannerStyle / bannerIdGenerator 校验', () => {
    const sdk = validSdk();
    const noToken = validateWeChatAdsOptions({ sdk, config: SAMPLE_CONFIG, adUnitIds: AD_UNIT_IDS });
    expect(noToken.some((issue) => issue.path === '/tokenProvider')).toBe(true);

    // 配置不含 server-verification-required 时可省略 tokenProvider
    const clientOnlyConfig: WeChatAdsConfig = {
      version: 1,
      placements: [
        {
          id: 'battle.revive',
          type: 'rewarded',
          trigger: '复活',
          reward: { kind: 'revive', grant: { policy: 'client-acknowledged' } },
        },
      ],
    };
    expect(
      validateWeChatAdsOptions({ sdk, config: clientOnlyConfig, adUnitIds: { 'battle.revive': 'adunit-x' } }),
    ).toEqual([]);
    expect(() =>
      createWeChatAdsService({
        sdk,
        config: SAMPLE_CONFIG,
        adUnitIds: AD_UNIT_IDS,
      }),
    ).toThrow(WeChatChannelConfigError);

    const badStyle = validateWeChatAdsOptions({
      sdk,
      config: SAMPLE_CONFIG,
      adUnitIds: AD_UNIT_IDS,
      tokenProvider: () => 't',
      bannerStyle: { left: Number.NaN, width: 0, extra: 1 },
    });
    expect(badStyle.some((issue) => issue.path === '/bannerStyle/left')).toBe(true);
    expect(badStyle.some((issue) => issue.path === '/bannerStyle/width')).toBe(true);
    expect(badStyle.some((issue) => issue.path === '/bannerStyle/extra')).toBe(true);

    const badGenerator = validateWeChatAdsOptions({
      sdk,
      config: SAMPLE_CONFIG,
      adUnitIds: AD_UNIT_IDS,
      tokenProvider: () => 't',
      bannerIdGenerator: 'nope',
    });
    expect(badGenerator.some((issue) => issue.path === '/bannerIdGenerator')).toBe(true);

    try {
      createWeChatAdsService({
        sdk,
        config: SAMPLE_CONFIG,
        adUnitIds: AD_UNIT_IDS,
        tokenProvider: () => 't',
        bannerStyle: { width: -1 },
      });
      throw new Error('应当抛出 WeChatChannelConfigError');
    } catch (error) {
      expect(error).toBeInstanceOf(WeChatChannelConfigError);
      if (error instanceof WeChatChannelConfigError) {
        expect(error.code).toBe('INVALID_ARGUMENT');
        expect(error.issues.length).toBeGreaterThan(0);
      }
    }
  });
});

// ────────────────────────────────────────────────────────────────────────────
// 能力、方法存在性、listPlacements
// ────────────────────────────────────────────────────────────────────────────

describe('能力如实与点位声明', () => {
  test('完整 SDK：三类型可用；serverVerifiedReward / rewardConfirmUi 不可用；方法存在', () => {
    const sdk = new FakeWeChatAdSdk();
    const service = makeService(sdk);
    expect(service.caps.rewarded).toEqual({ status: 'available' });
    expect(service.caps.interstitial).toEqual({ status: 'available' });
    expect(service.caps.banner).toEqual({ status: 'available' });
    expect(service.caps.serverVerifiedReward.status).toBe('unavailable');
    if (service.caps.serverVerifiedReward.status === 'unavailable') {
      expect(service.caps.serverVerifiedReward.reason).toBe('REQUIRES_SERVER');
    }
    expect(service.caps.rewardConfirmUi.status).toBe('unavailable');
    if (service.caps.rewardConfirmUi.status === 'unavailable') {
      expect(service.caps.rewardConfirmUi.reason).toBe('NOT_SUPPORTED');
    }
    expect(Object.isFrozen(service.caps)).toBe(true);
    expect(typeof service.preload).toBe('function');
    expect(typeof service.showRewarded).toBe('function');
    expect(typeof service.showInterstitial).toBe('function');
    expect(typeof service.showBanner).toBe('function');
    expect(typeof service.hideBanner).toBe('function');
  });

  test('SDK 缺少某工厂函数 → 对应能力 unavailable 且方法不存在（不伪造能力）', () => {
    const noBanner = makeService(new FakeWeChatAdSdk({ omit: ['banner'] }));
    expect(noBanner.caps.banner.status).toBe('unavailable');
    expect(noBanner.showBanner).toBeUndefined();
    expect(noBanner.hideBanner).toBeUndefined();
    expect(typeof noBanner.showRewarded).toBe('function');

    const noInterstitial = makeService(new FakeWeChatAdSdk({ omit: ['interstitial'] }));
    expect(noInterstitial.caps.interstitial.status).toBe('unavailable');
    expect(noInterstitial.showInterstitial).toBeUndefined();
    expect(typeof noInterstitial.preload).toBe('function');

    const onlyBanner = makeService(new FakeWeChatAdSdk({ omit: ['rewarded', 'interstitial'] }));
    expect(onlyBanner.caps.rewarded.status).toBe('unavailable');
    expect(onlyBanner.caps.interstitial.status).toBe('unavailable');
    expect(onlyBanner.showRewarded).toBeUndefined();
    expect(onlyBanner.showInterstitial).toBeUndefined();
    expect(onlyBanner.preload).toBeUndefined();
    expect(typeof onlyBanner.showBanner).toBe('function');

    const allMissing = makeService(new FakeWeChatAdSdk({ omit: ['rewarded', 'interstitial', 'banner'] }));
    expect(allMissing.showRewarded).toBeUndefined();
    expect(allMissing.showInterstitial).toBeUndefined();
    expect(allMissing.showBanner).toBeUndefined();
    expect(allMissing.hideBanner).toBeUndefined();
    expect(allMissing.preload).toBeUndefined();
  });

  test('listPlacements() 与配置一致且修改返回值不影响内部状态', () => {
    const sdk = new FakeWeChatAdSdk();
    const service = makeService(sdk);
    const listed = service.listPlacements();
    expect(listed).toEqual(SAMPLE_CONFIG.placements);
    expect(listed).not.toBe(SAMPLE_CONFIG.placements);
    try {
      (listed as unknown as AdPlacementDeclaration[]).push({ id: 'x', type: 'banner', trigger: 'x' });
      (listed[0] as unknown as { id: string }).id = '__mutated__';
      const first = listed[0];
      if (first?.reward !== undefined) {
        (first.reward as unknown as { kind: string }).kind = '__mutated__';
      }
    } catch {
      // 冻结实现也允许
    }
    expect(service.listPlacements()).toEqual(SAMPLE_CONFIG.placements);
  });
});

// ────────────────────────────────────────────────────────────────────────────
// 激励视频
// ────────────────────────────────────────────────────────────────────────────

describe('激励视频（全局单例缓存 + 四态 + 错误映射）', () => {
  test('同一 adUnitId 复用全局单例：只创建一次、监听器只注册一次，多次展示不累积', async () => {
    const sdk = new FakeWeChatAdSdk();
    const service = makeService(sdk);
    const adUnitId = AD_UNIT_IDS['battle.revive']!;
    sdk.pushRewardedShow(
      adUnitId,
      { type: 'close', isEnded: true },
      { type: 'close', isEnded: false },
      { type: 'close', isEnded: true },
    );

    const r1 = await service.showRewarded!('battle.revive');
    const r2 = await service.showRewarded!('battle.revive');
    const r3 = await service.showRewarded!('battle.revive');
    expect(r1.outcome).toBe('viewed');
    expect(r2.outcome).toBe('dismissed');
    expect(r3.outcome).toBe('viewed');

    const ad = sdk.rewarded(adUnitId);
    expect(sdk.rewardedCreateOptions.length).toBe(1);
    expect(sdk.rewardedCreateOptions[0]).toEqual({ adUnitId });
    expect(ad.showCallCount).toBe(3);
    expect(ad.onCloseRegistrations).toBe(1);
    expect(ad.onErrorRegistrations).toBe(1);
    expect(ad.closeListenerCount).toBe(1);
    expect(ad.errorListenerCount).toBe(1);
    expect(ad.offCloseCalls).toBe(0);
    expect(ad.offErrorCalls).toBe(0);
  });

  test('client-acknowledged：isEnded=true → viewed/client-only；无平台码；tokenProvider 不调用', async () => {
    const sdk = new FakeWeChatAdSdk();
    const tokenCalls: string[] = [];
    const service = makeService(sdk, {
      tokenProvider: (id) => {
        tokenCalls.push(id);
        return `token-${id}`;
      },
    });
    const adUnitId = AD_UNIT_IDS['battle.revive']!;
    sdk.pushRewardedShow(adUnitId, { type: 'close', isEnded: true });
    const result = await service.showRewarded!('battle.revive');
    expect(result.outcome).toBe('viewed');
    if (result.outcome === 'viewed') {
      expect(result.reward).toEqual({ verification: 'client-only', placementId: 'battle.revive' });
      expect(Object.keys(result.reward).sort()).toEqual(['placementId', 'verification']);
    }
    expect(tokenCalls).toEqual([]);
    expect(result.platformCode).toBeUndefined();
  });

  test('保守判定：isEnded=false / res=undefined → dismissed，不带 reward', async () => {
    const sdk = new FakeWeChatAdSdk();
    const service = makeService(sdk);
    const adUnitId = AD_UNIT_IDS['battle.revive']!;
    sdk.pushRewardedShow(adUnitId, { type: 'close', isEnded: false }, { type: 'manual' });

    const dismissed = await service.showRewarded!('battle.revive');
    expect(dismissed.outcome).toBe('dismissed');
    expect(Object.prototype.hasOwnProperty.call(dismissed, 'reward')).toBe(false);

    const pending = service.showRewarded!('battle.revive');
    await flushMicrotasks();
    sdk.rewarded(adUnitId).emitClose(undefined);
    const undefinedResult = await pending;
    expect(undefinedResult.outcome).toBe('dismissed');
    expect(Object.prototype.hasOwnProperty.call(undefinedResult, 'reward')).toBe(false);
  });

  test('show 同步 emit onClose 也不丢结果（closeSync）', async () => {
    const sdk = new FakeWeChatAdSdk();
    const service = makeService(sdk);
    sdk.pushRewardedShow(AD_UNIT_IDS['battle.revive']!, { type: 'close', isEnded: true, closeSync: true });
    const result = await service.showRewarded!('battle.revive');
    expect(result.outcome).toBe('viewed');
  });

  test('server-verification-required：viewed → server-required + tokenProvider token；永不 server-verified；不调用 setServerSideVerificationData', async () => {
    const sdk = new FakeWeChatAdSdk();
    const tokenCalls: string[] = [];
    const service = makeService(sdk, {
      tokenProvider: (placementId) => {
        tokenCalls.push(placementId);
        return `ticket-${placementId}`;
      },
    });
    const adUnitId = AD_UNIT_IDS['shop-bonus']!;
    sdk.pushRewardedShow(adUnitId, { type: 'close', isEnded: true });
    const result = await service.showRewarded!('shop-bonus');
    expect(result.outcome).toBe('viewed');
    if (result.outcome === 'viewed') {
      expect(result.reward).toEqual({
        verification: 'server-required',
        placementId: 'shop-bonus',
        token: 'ticket-shop-bonus',
      });
      expect(result.reward.verification).not.toBe('server-verified');
    }
    expect(tokenCalls).toEqual(['shop-bonus']);
    expect(sdk.rewarded(adUnitId).serverSideVerificationCalls).toEqual([]);
  });

  test('tokenProvider 抛错 / 空串 / 纯空白 → error AD_REWARD_UNVERIFIED，不伪造 token / 奖励、不 throw', async () => {
    const cases: Array<(id: string) => string> = [
      () => {
        throw new Error('ticket service down');
      },
      () => '',
      () => '   ',
      () => undefined as unknown as string,
    ];
    for (const tokenProvider of cases) {
      const sdk = new FakeWeChatAdSdk();
      const service = makeService(sdk, { tokenProvider });
      sdk.pushRewardedShow(AD_UNIT_IDS['shop-bonus']!, { type: 'close', isEnded: true });
      const result = await service.showRewarded!('shop-bonus');
      const errored = expectServiceErrorCode(result, 'AD_REWARD_UNVERIFIED');
      expect(Object.prototype.hasOwnProperty.call(result, 'reward')).toBe(false);
      expect(errored.error.message.length).toBeGreaterThan(0);
    }
  });

  test('show reject → 按官方模式 load() 后重试一次 show()，成功则继续等 onClose', async () => {
    const sdk = new FakeWeChatAdSdk();
    const service = makeService(sdk);
    const adUnitId = AD_UNIT_IDS['battle.revive']!;
    sdk.pushRewardedShow(
      adUnitId,
      { type: 'reject', error: { errCode: 1000, errMsg: 'backend failed' } },
      { type: 'close', isEnded: true },
    );
    sdk.pushRewardedLoad(adUnitId, { type: 'resolve' });
    const result = await service.showRewarded!('battle.revive');
    expect(result.outcome).toBe('viewed');
    const ad = sdk.rewarded(adUnitId);
    expect(ad.showCallCount).toBe(2);
    expect(ad.loadCallCount).toBe(1);
  });

  test('show reject 且重试 load reject 1004 → not_shown no-fill，保留 platformCode/platformMessage', async () => {
    const sdk = new FakeWeChatAdSdk();
    const service = makeService(sdk);
    const adUnitId = AD_UNIT_IDS['battle.revive']!;
    const error = { errCode: 1004, errMsg: 'no suitable ad' };
    sdk.pushRewardedShow(adUnitId, { type: 'reject', error });
    sdk.pushRewardedLoad(adUnitId, { type: 'reject', error });
    const result = await service.showRewarded!('battle.revive');
    expect(result.outcome).toBe('not_shown');
    if (result.outcome === 'not_shown') {
      expect(result.reason).toBe('no-fill');
      expect(result.platformCode).toBe(1004);
      expect(result.platformMessage).toBe('no suitable ad');
    }
    expect(Object.prototype.hasOwnProperty.call(result, 'reward')).toBe(false);
  });

  test('show reject 两次 → 错误映射（1000/1003 → PLATFORM_ERROR；1002/1005–1008 → PLATFORM_REJECTED），保留平台字段', async () => {
    const expectations: Array<[number, ServiceErrorCode]> = [
      [1000, 'PLATFORM_ERROR'],
      [1001, 'PLATFORM_ERROR'],
      [1002, 'PLATFORM_REJECTED'],
      [1003, 'PLATFORM_ERROR'],
      [1005, 'PLATFORM_REJECTED'],
      [1006, 'PLATFORM_REJECTED'],
      [1007, 'PLATFORM_REJECTED'],
      [1008, 'PLATFORM_REJECTED'],
    ];
    for (const [errCode, expectedCode] of expectations) {
      const sdk = new FakeWeChatAdSdk();
      const service = makeService(sdk);
      const adUnitId = AD_UNIT_IDS['battle.revive']!;
      const error = { errCode, errMsg: `err-${errCode}` };
      sdk.pushRewardedShow(adUnitId, { type: 'reject', error }, { type: 'reject', error });
      sdk.pushRewardedLoad(adUnitId, { type: 'resolve' });
      const result = await service.showRewarded!('battle.revive');
      const errored = expectServiceErrorCode(result, expectedCode);
      expect(errored.platformCode).toBe(errCode);
      expect(errored.platformMessage).toBe(`err-${errCode}`);
      expect(errored.error.platformCode).toBe(errCode);
      expect(errored.error.platformMessage).toBe(`err-${errCode}`);
      expect(sdk.rewarded(adUnitId).showCallCount).toBe(2);
      expect(sdk.rewarded(adUnitId).loadCallCount).toBe(1);
    }
  });

  test('展示期间 onError：1004 → not_shown no-fill；1003 → PLATFORM_ERROR；1005 → PLATFORM_REJECTED', async () => {
    const cases: Array<[number, 'not_shown' | 'error', ServiceErrorCode?]> = [
      [1004, 'not_shown'],
      [1003, 'error', 'PLATFORM_ERROR'],
      [1005, 'error', 'PLATFORM_REJECTED'],
    ];
    for (const [errCode, outcome, expectedCode] of cases) {
      const sdk = new FakeWeChatAdSdk();
      const service = makeService(sdk);
      const adUnitId = AD_UNIT_IDS['battle.revive']!;
      sdk.pushRewardedShow(adUnitId, { type: 'manual' });
      const pending = service.showRewarded!('battle.revive');
      await flushMicrotasks();
      sdk.rewarded(adUnitId).emitError({ errCode, errMsg: `display-${errCode}` });
      const result = await pending;
      expect(result.outcome).toBe(outcome);
      expect(result.platformCode).toBe(errCode);
      expect(result.platformMessage).toBe(`display-${errCode}`);
      if (outcome === 'not_shown' && result.outcome === 'not_shown') {
        expect(result.reason).toBe('no-fill');
      }
      if (expectedCode !== undefined) {
        expectServiceErrorCode(result, expectedCode);
      }
    }
  });

  test('同步 throw / 无 errCode 错误 / 工厂抛错 / 畸形实例都归一为合法 error，绝不 throw', async () => {
    const sdk = new FakeWeChatAdSdk();
    const service = makeService(sdk);
    const adUnitId = AD_UNIT_IDS['battle.revive']!;
    sdk.pushRewardedShow(adUnitId, { type: 'reject', error: { errCode: 1003, errMsg: 'sync boom' }, syncThrow: true });
    sdk.pushRewardedLoad(adUnitId, { type: 'reject', error: { errCode: 1003, errMsg: 'load boom' } });
    const syncResult = await service.showRewarded!('battle.revive');
    expectServiceErrorCode(syncResult, 'PLATFORM_ERROR');
    expect(syncResult.platformCode).toBe(1003);

    // 无 errCode 的 Error → PLATFORM_ERROR + platformMessage
    sdk.pushRewardedShow(adUnitId, { type: 'reject', error: new Error('plain failure') });
    sdk.pushRewardedLoad(adUnitId, { type: 'reject', error: new Error('plain load failure') });
    const plainResult = await service.showRewarded!('battle.revive');
    expectServiceErrorCode(plainResult, 'PLATFORM_ERROR');
    expect(plainResult.platformMessage).toContain('failure');

    // 工厂同步抛错
    const throwingSdk: WeChatAdSdk = {
      createRewardedVideoAd: () => {
        throw { errCode: 1002, errMsg: 'invalid ad unit' };
      },
    };
    const throwingService = makeService(throwingSdk as unknown as FakeWeChatAdSdk);
    const factoryResult = await throwingService.showRewarded!('battle.revive');
    expectServiceErrorCode(factoryResult, 'PLATFORM_REJECTED');
    expect(factoryResult.platformCode).toBe(1002);
    expect(factoryResult.platformMessage).toBe('invalid ad unit');

    // 畸形实例（缺 onClose）
    const malformedSdk: WeChatAdSdk = {
      createRewardedVideoAd: () =>
        ({
          show: () => Promise.resolve(),
          load: () => Promise.resolve(),
          onError: () => undefined,
        }) as unknown as WeChatRewardedVideoAd,
    };
    const malformedService = makeService(malformedSdk as unknown as FakeWeChatAdSdk);
    const malformedResult = await malformedService.showRewarded!('battle.revive');
    expectServiceErrorCode(malformedResult, 'PLATFORM_ERROR');
  });

  test('未知点位 / 类型不匹配 / 空串 / 非字符串 → 合法 error，且不调用 SDK', async () => {
    const sdk = new FakeWeChatAdSdk();
    const service = makeService(sdk);

    const unknown = await service.showRewarded!('__missing__');
    expectServiceErrorCode(unknown, 'AD_PLACEMENT_UNKNOWN');

    const wrongType = await service.showRewarded!('stage-clear-interstitial');
    expectServiceErrorCode(wrongType, 'INVALID_ARGUMENT');
    const wrongBanner = await service.showRewarded!('lobby-banner');
    expectServiceErrorCode(wrongBanner, 'INVALID_ARGUMENT');

    const empty = await service.showRewarded!('');
    expectServiceErrorCode(empty, 'INVALID_ARGUMENT');
    expect(empty.placementId).toBe('');

    const nonString = await service.showRewarded!(undefined as unknown as string);
    expectServiceErrorCode(nonString, 'INVALID_ARGUMENT');

    expect(sdk.rewardedCreateOptions).toEqual([]);
    expect(sdk.showCount(AD_UNIT_IDS['battle.revive'])).toBe(0);
  });

  test('并发：同一广告单元第二次调用 → error AD_NOT_READY 且不重复展示；关闭后恢复', async () => {
    const sdk = new FakeWeChatAdSdk();
    const service = makeService(sdk);
    const adUnitId = AD_UNIT_IDS['battle.revive']!;
    sdk.pushRewardedShow(adUnitId, { type: 'manual' }, { type: 'close', isEnded: true });
    const first = service.showRewarded!('battle.revive');
    await flushMicrotasks();

    const second = await service.showRewarded!('battle.revive');
    expectServiceErrorCode(second, 'AD_NOT_READY');
    expect(sdk.rewarded(adUnitId).showCallCount).toBe(1);
    expect(sdk.rewarded(adUnitId).onCloseRegistrations).toBe(1);

    sdk.rewarded(adUnitId).emitClose({ isEnded: true });
    const firstResult = await first;
    expect(firstResult.outcome).toBe('viewed');

    const third = await service.showRewarded!('battle.revive');
    expect(third.outcome).toBe('viewed');
    expect(sdk.rewarded(adUnitId).showCallCount).toBe(2);
  });

  test('不同广告位可并发，各自 pending 互不干扰', async () => {
    const sdk = new FakeWeChatAdSdk();
    const service = makeService(sdk);
    const reviveUnit = AD_UNIT_IDS['battle.revive']!;
    const bonusUnit = AD_UNIT_IDS['shop-bonus']!;
    sdk.pushRewardedShow(reviveUnit, { type: 'manual' });
    sdk.pushRewardedShow(bonusUnit, { type: 'manual' });

    const p1 = service.showRewarded!('battle.revive');
    const p2 = service.showRewarded!('shop-bonus');
    await flushMicrotasks();
    sdk.rewarded(bonusUnit).emitClose({ isEnded: false });
    sdk.rewarded(reviveUnit).emitClose({ isEnded: true });
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.outcome).toBe('viewed');
    expect(r2.outcome).toBe('dismissed');
  });

  test('confirm 控制反转：declined 不展示不创建实例；confirmed 继续；异常/非法值/非函数 → error；不伪造语义', async () => {
    const sdk = new FakeWeChatAdSdk();
    const service = makeService(sdk);
    const adUnitId = AD_UNIT_IDS['battle.revive']!;

    const declined = await service.showRewarded!('battle.revive', {
      confirm: async () => 'declined',
    });
    expect(declined.outcome).toBe('not_shown');
    if (declined.outcome === 'not_shown') {
      expect(declined.reason).toBe('confirm-declined');
    }
    expect(sdk.rewardedInstances.size).toBe(0);
    expect(sdk.showCount(adUnitId)).toBe(0);

    sdk.pushRewardedShow(adUnitId, { type: 'close', isEnded: true });
    let seenContextJson = '';
    const confirmed = await service.showRewarded!('battle.revive', {
      confirm: async (context) => {
        seenContextJson = JSON.stringify(context);
        (context.reward as unknown as { kind: string }).kind = '__mutated__';
        return 'confirmed';
      },
    });
    expect(JSON.parse(seenContextJson)).toEqual({
      placementId: 'battle.revive',
      reward: { kind: 'revive', grant: { policy: 'client-acknowledged' } },
    });
    expect(confirmed.outcome).toBe('viewed');
    // confirm context 是拷贝，不污染内部声明
    expect(service.listPlacements()[0]?.reward?.kind).toBe('revive');

    const beforeThrows = sdk.showCount(adUnitId);
    const thrown = await service.showRewarded!('battle.revive', {
      confirm: async () => {
        throw new Error('ui crash');
      },
    });
    expectServiceErrorCode(thrown, 'INTERNAL');
    expect(sdk.showCount(adUnitId)).toBe(beforeThrows);

    const invalidValue = await service.showRewarded!('battle.revive', {
      confirm: async () => 'maybe' as unknown as 'confirmed',
    });
    expectServiceErrorCode(invalidValue, 'INVALID_ARGUMENT');

    const nonFunction = await service.showRewarded!('battle.revive', {
      confirm: 'nope' as unknown as () => Promise<'confirmed'>,
    });
    expectServiceErrorCode(nonFunction, 'INVALID_ARGUMENT');

    const badOptions = await service.showRewarded!('battle.revive', 'nope' as unknown as { confirm?: never });
    expectServiceErrorCode(badOptions, 'INVALID_ARGUMENT');
  });
});

// ────────────────────────────────────────────────────────────────────────────
// 插屏
// ────────────────────────────────────────────────────────────────────────────

describe('插屏（createInterstitialAd 仅传 adUnitId；2001–2005 / 1004 映射）', () => {
  test('创建参数只包含 adUnitId；show resolve → viewed/client-only（无奖励语义）', async () => {
    const sdk = new FakeWeChatAdSdk();
    const service = makeService(sdk);
    const result = await service.showInterstitial!('stage-clear-interstitial');
    expect(result.outcome).toBe('viewed');
    if (result.outcome === 'viewed') {
      expect(result.reward).toEqual({ verification: 'client-only', placementId: 'stage-clear-interstitial' });
    }
    expect(sdk.interstitialCreateOptions).toEqual([{ adUnitId: AD_UNIT_IDS['stage-clear-interstitial']! }]);
    expect(Object.keys(sdk.interstitialCreateOptions[0]!)).toEqual(['adUnitId']);
    const ad = sdk.interstitial(AD_UNIT_IDS['stage-clear-interstitial']!);
    expect(ad.onErrorRegistrations).toBe(1);
    expect(ad.showCallCount).toBe(1);
  });

  test('错误码映射：2001 → startup-blocked；2002/2003 → frequency-capped；1004 → no-fill；保留 platformCode/Message', async () => {
    const cases: Array<[number, 'not_shown', AdNotShownReason]> = [
      [2001, 'not_shown', 'startup-blocked'],
      [2002, 'not_shown', 'frequency-capped'],
      [2003, 'not_shown', 'frequency-capped'],
      [1004, 'not_shown', 'no-fill'],
    ];
    for (const [errCode, outcome, reason] of cases) {
      const sdk = new FakeWeChatAdSdk();
      const service = makeService(sdk);
      const adUnitId = AD_UNIT_IDS['stage-clear-interstitial']!;
      sdk.pushInterstitialShow(adUnitId, {
        type: 'reject',
        error: { errCode, errMsg: `interstitial-${errCode}` },
        emitError: true,
      });
      const result = await service.showInterstitial!('stage-clear-interstitial');
      expect(result.outcome).toBe(outcome);
      if (result.outcome === 'not_shown') {
        expect(result.reason).toBe(reason);
      }
      expect(result.platformCode).toBe(errCode);
      expect(result.platformMessage).toBe(`interstitial-${errCode}`);
    }
  });

  test('错误码映射：2004/2005/1000/1003 → PLATFORM_ERROR；1002/1005–1008 → PLATFORM_REJECTED', async () => {
    const cases: Array<[number, ServiceErrorCode]> = [
      [2004, 'PLATFORM_ERROR'],
      [2005, 'PLATFORM_ERROR'],
      [1000, 'PLATFORM_ERROR'],
      [1003, 'PLATFORM_ERROR'],
      [1002, 'PLATFORM_REJECTED'],
      [1005, 'PLATFORM_REJECTED'],
      [1008, 'PLATFORM_REJECTED'],
    ];
    for (const [errCode, expectedCode] of cases) {
      const sdk = new FakeWeChatAdSdk();
      const service = makeService(sdk);
      const adUnitId = AD_UNIT_IDS['stage-clear-interstitial']!;
      sdk.pushInterstitialShow(adUnitId, {
        type: 'reject',
        error: { errCode, errMsg: `interstitial-${errCode}` },
        emitError: true,
      });
      const result = await service.showInterstitial!('stage-clear-interstitial');
      const errored = expectServiceErrorCode(result, expectedCode);
      expect(errored.platformCode).toBe(errCode);
      expect(errored.error.platformCode).toBe(errCode);
      expect(errored.error.platformMessage).toBe(`interstitial-${errCode}`);
    }
  });

  test('同步 throw → 合法 error，不 throw；并发展示 → AD_NOT_READY；hold 释放后恢复', async () => {
    const sdk = new FakeWeChatAdSdk();
    const service = makeService(sdk);
    const adUnitId = AD_UNIT_IDS['stage-clear-interstitial']!;

    sdk.pushInterstitialShow(adUnitId, {
      type: 'reject',
      error: { errCode: 2004, errMsg: 'sync render failed' },
      syncThrow: true,
    });
    const syncResult = await service.showInterstitial!('stage-clear-interstitial');
    expectServiceErrorCode(syncResult, 'PLATFORM_ERROR');
    expect(syncResult.platformCode).toBe(2004);

    sdk.pushInterstitialShow(adUnitId, { type: 'hold' });
    const held = service.showInterstitial!('stage-clear-interstitial');
    await flushMicrotasks();
    const concurrent = await service.showInterstitial!('stage-clear-interstitial');
    expectServiceErrorCode(concurrent, 'AD_NOT_READY');
    expect(sdk.interstitial(adUnitId).showCallCount).toBe(2);
    sdk.interstitial(adUnitId).resolveShow();
    const heldResult = await held;
    expect(heldResult.outcome).toBe('viewed');

    // rejectShow 路径
    sdk.pushInterstitialShow(adUnitId, { type: 'hold' });
    const heldReject = service.showInterstitial!('stage-clear-interstitial');
    await flushMicrotasks();
    sdk.interstitial(adUnitId).rejectShow({ errCode: 2002, errMsg: 'too soon' });
    const rejectResult = await heldReject;
    expect(rejectResult.outcome).toBe('not_shown');
    if (rejectResult.outcome === 'not_shown') {
      expect(rejectResult.reason).toBe('frequency-capped');
    }
  });

  test('未知点位 / 类型不匹配 / 空串 → 合法 error，不创建实例', async () => {
    const sdk = new FakeWeChatAdSdk();
    const service = makeService(sdk);
    expectServiceErrorCode(await service.showInterstitial!('__missing__'), 'AD_PLACEMENT_UNKNOWN');
    expectServiceErrorCode(await service.showInterstitial!('battle.revive'), 'INVALID_ARGUMENT');
    expectServiceErrorCode(await service.showInterstitial!(''), 'INVALID_ARGUMENT');
    expect(sdk.interstitialCreateOptions).toEqual([]);
  });

  test('插屏实例缓存复用；dispose 后销毁并解绑 onError；缺 load() 时 preload 返回 CAPABILITY_UNAVAILABLE', async () => {
    const sdk = new FakeWeChatAdSdk();
    const service = makeService(sdk);
    const adUnitId = AD_UNIT_IDS['stage-clear-interstitial']!;
    await service.showInterstitial!('stage-clear-interstitial');
    await service.showInterstitial!('stage-clear-interstitial');
    expect(sdk.interstitialCreateOptions.length).toBe(1);
    expect(sdk.interstitial(adUnitId).onErrorRegistrations).toBe(1);
    service.dispose();
    expect(sdk.interstitial(adUnitId).offErrorCalls).toBe(1);
    expect(sdk.interstitial(adUnitId).destroyCalls).toBe(1);

    const minimalSdk: WeChatAdSdk = {
      createInterstitialAd: () =>
        ({
          show: () => Promise.resolve(),
          onError: () => undefined,
        }) as unknown as WeChatInterstitialAd,
    };
    const config: WeChatAdsConfig = {
      version: 1,
      placements: [{ id: 'stage-clear', type: 'interstitial', trigger: '结算' }],
    };
    const minimalService = createWeChatAdsService({
      sdk: minimalSdk,
      config,
      adUnitIds: { 'stage-clear': 'adunit-interstitial' },
    });
    const preloadResult = await minimalService.preload!('stage-clear');
    expect(preloadResult.ok).toBe(false);
    if (!preloadResult.ok) {
      expect(preloadResult.error.code).toBe('CAPABILITY_UNAVAILABLE');
    }
  });
});

// ────────────────────────────────────────────────────────────────────────────
// 横幅
// ────────────────────────────────────────────────────────────────────────────

describe('横幅（每次新实例 + onResize + hide/destroy + 错误映射）', () => {
  test('showBanner 传 { adUnitId, style } 映射 rect；bannerStyle 覆盖；句柄仅含 id 且确定性递增', async () => {
    const sdk = new FakeWeChatAdSdk();
    const service = makeService(sdk, { bannerStyle: { left: 5, width: 400 } });
    const first = await service.showBanner!('lobby-banner', { x: 10, y: 20, width: 320, height: 50 });
    expect(first.ok).toBe(true);
    if (first.ok) {
      expect(first.value).toEqual({ id: 'wx-banner-1' });
      expect(Object.keys(first.value)).toEqual(['id']);
    }
    expect(sdk.bannerCreateOptions[0]).toEqual({
      adUnitId: AD_UNIT_IDS['lobby-banner']!,
      style: { left: 5, top: 20, width: 400, height: 50 },
    });
    const second = await service.showBanner!('lobby-banner', { x: 0, y: 0, width: 300, height: 60 });
    expect(second.ok).toBe(true);
    if (second.ok) {
      expect(second.value).toEqual({ id: 'wx-banner-2' });
    }
    expect(sdk.bannerCreateOptions.length).toBe(2);
    expect(sdk.bannerCreateOptions[1]?.style).toEqual({ left: 5, top: 0, width: 400, height: 60 });
    expect(sdk.bannerInstances.get(AD_UNIT_IDS['lobby-banner']!)?.length).toBe(2);
  });

  test('onResize 实际尺寸可查询；hideBanner 解绑监听 + hide + destroy；重复 / 未知句柄 → INVALID_ARGUMENT', async () => {
    const sdk = new FakeWeChatAdSdk();
    const service = makeService(sdk);
    const shown = await service.showBanner!('lobby-banner', { x: 0, y: 0, width: 320, height: 50 });
    expect(shown.ok).toBe(true);
    if (!shown.ok) {
      return;
    }
    const ad = sdk.banner(AD_UNIT_IDS['lobby-banner']!);
    expect(ad.onErrorRegistrations).toBe(1);
    expect(ad.resizeListenerCount).toBe(1);
    ad.emitResize({ width: 300, height: 120 });
    expect(service.getBannerActualSize(shown.value.id)).toEqual({ width: 300, height: 120 });

    const hidden = await service.hideBanner!(shown.value);
    expect(hidden.ok).toBe(true);
    expect(ad.hideCalls).toBe(1);
    expect(ad.destroyCalls).toBe(1);
    expect(ad.offErrorCalls).toBe(1);
    expect(ad.offResizeCalls).toBe(1);
    expect(ad.errorListenerCount).toBe(0);
    expect(ad.resizeListenerCount).toBe(0);
    expect(service.getBannerActualSize(shown.value.id)).toBeUndefined();

    const secondHide = await service.hideBanner!(shown.value);
    expect(secondHide.ok).toBe(false);
    if (!secondHide.ok) {
      expect(secondHide.error.code).toBe('INVALID_ARGUMENT');
    }
    const unknownHide = await service.hideBanner!({ id: '__missing__' });
    expect(unknownHide.ok).toBe(false);
    if (!unknownHide.ok) {
      expect(unknownHide.error.code).toBe('INVALID_ARGUMENT');
    }
    const invalidHandle = await service.hideBanner!({ id: '' });
    expect(invalidHandle.ok).toBe(false);
    if (!invalidHandle.ok) {
      expect(invalidHandle.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  test('show 失败（1004 → AD_NOT_READY；1005 → PLATFORM_REJECTED；200?）保留 platformCode/Message 并清理实例', async () => {
    const cases: Array<[number, ServiceErrorCode]> = [
      [1004, 'AD_NOT_READY'],
      [1005, 'PLATFORM_REJECTED'],
      [1006, 'PLATFORM_REJECTED'],
      [1000, 'PLATFORM_ERROR'],
      [1003, 'PLATFORM_ERROR'],
    ];
    for (const [errCode, expectedCode] of cases) {
      const sdk = new FakeWeChatAdSdk();
      const service = makeService(sdk);
      sdk.pushBannerShow(AD_UNIT_IDS['lobby-banner']!, {
        type: 'reject',
        error: { errCode, errMsg: `banner-${errCode}` },
        emitError: true,
      });
      const result = await service.showBanner!('lobby-banner', { x: 0, y: 0, width: 320, height: 50 });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe(expectedCode);
        expect(result.error.platformCode).toBe(errCode);
        expect(result.error.platformMessage).toBe(`banner-${errCode}`);
      }
      const ad = sdk.banner(AD_UNIT_IDS['lobby-banner']!);
      expect(ad.destroyCalls).toBe(1);
      expect(ad.offErrorCalls).toBe(1);
      expect(ad.offResizeCalls).toBe(1);
    }
  });

  test('无效 rect / 类型不匹配 / 未知点位 / 同步 throw / 工厂抛错都返回合法失败结果，不 throw', async () => {
    const sdk = new FakeWeChatAdSdk();
    const service = makeService(sdk);
    const badRects: unknown[] = [
      null,
      { x: 0, y: 0, width: 0, height: 50 },
      { x: 0, y: 0, width: 320, height: 0 },
      { x: 0, y: Number.NaN, width: 320, height: 50 },
      { x: 0, y: 0, width: 320 },
    ];
    for (const rect of badRects) {
      const result = await service.showBanner!('lobby-banner', rect as { x: number; y: number; width: number; height: number });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe('INVALID_ARGUMENT');
      }
    }
    const wrongType = await service.showBanner!('battle.revive', { x: 0, y: 0, width: 320, height: 50 });
    expect(wrongType.ok).toBe(false);
    if (!wrongType.ok) {
      expect(wrongType.error.code).toBe('INVALID_ARGUMENT');
    }
    const unknown = await service.showBanner!('__missing__', { x: 0, y: 0, width: 320, height: 50 });
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) {
      expect(unknown.error.code).toBe('AD_PLACEMENT_UNKNOWN');
    }
    expect(sdk.bannerCreateOptions).toEqual([]);

    sdk.pushBannerShow(AD_UNIT_IDS['lobby-banner']!, {
      type: 'reject',
      error: { errCode: 1003, errMsg: 'sync banner fail' },
      syncThrow: true,
    });
    const syncResult = await service.showBanner!('lobby-banner', { x: 0, y: 0, width: 320, height: 50 });
    expect(syncResult.ok).toBe(false);
    if (!syncResult.ok) {
      expect(syncResult.error.code).toBe('PLATFORM_ERROR');
      expect(syncResult.error.platformCode).toBe(1003);
    }

    const throwingSdk: WeChatAdSdk = {
      createBannerAd: () => {
        throw { errCode: 1007, errMsg: 'banner banned' };
      },
    };
    const throwingService = makeService(throwingSdk as unknown as FakeWeChatAdSdk);
    const factoryResult = await throwingService.showBanner!('lobby-banner', { x: 0, y: 0, width: 320, height: 50 });
    expect(factoryResult.ok).toBe(false);
    if (!factoryResult.ok) {
      expect(factoryResult.error.code).toBe('PLATFORM_REJECTED');
      expect(factoryResult.error.platformCode).toBe(1007);
    }
  });

  test('hideBanner / destroy 抛错仍完成清理并返回 PLATFORM_ERROR，句柄已移除', async () => {
    const sdk = new FakeWeChatAdSdk();
    const service = makeService(sdk);
    const shown = await service.showBanner!('lobby-banner', { x: 0, y: 0, width: 320, height: 50 });
    expect(shown.ok).toBe(true);
    if (!shown.ok) {
      return;
    }
    const ad = sdk.banner(AD_UNIT_IDS['lobby-banner']!);
    ad.hideError = new Error('hide exploded');
    const hidden = await service.hideBanner!(shown.value);
    expect(hidden.ok).toBe(false);
    if (!hidden.ok) {
      expect(hidden.error.code).toBe('PLATFORM_ERROR');
      expect(hidden.error.platformMessage).toBe('hide exploded');
    }
    expect(ad.hideCalls).toBe(1);
    expect(ad.destroyCalls).toBe(1);
    expect(ad.offErrorCalls).toBe(1);
    expect(ad.offResizeCalls).toBe(1);
    const again = await service.hideBanner!(shown.value);
    expect(again.ok).toBe(false);
    if (!again.ok) {
      expect(again.error.code).toBe('INVALID_ARGUMENT');
    }
  });
});

// ────────────────────────────────────────────────────────────────────────────
// preload / dispose / 全局边界
// ────────────────────────────────────────────────────────────────────────────

describe('preload', () => {
  test('rewarded：调用 load()，成功 ok；失败 1004 → AD_NOT_READY 保留 platformCode/Message；后续可恢复', async () => {
    const sdk = new FakeWeChatAdSdk();
    const service = makeService(sdk);
    const adUnitId = AD_UNIT_IDS['battle.revive']!;

    const ok = await service.preload!('battle.revive');
    expect(ok).toEqual({ ok: true, value: undefined });
    expect(sdk.rewarded(adUnitId).loadCallCount).toBe(1);

    sdk.pushRewardedLoad(adUnitId, { type: 'reject', error: { errCode: 1004, errMsg: 'no ad to preload' } });
    const failed = await service.preload!('battle.revive');
    expect(failed.ok).toBe(false);
    if (!failed.ok) {
      expect(failed.error.code).toBe('AD_NOT_READY');
      expect(failed.error.platformCode).toBe(1004);
      expect(failed.error.platformMessage).toBe('no ad to preload');
    }

    sdk.pushRewardedLoad(adUnitId, { type: 'resolve' });
    const recovered = await service.preload!('battle.revive');
    expect(recovered.ok).toBe(true);
  });

  test('interstitial：load() 成功/失败；同步 throw 归一为 error', async () => {
    const sdk = new FakeWeChatAdSdk();
    const service = makeService(sdk);
    const adUnitId = AD_UNIT_IDS['stage-clear-interstitial']!;
    const ok = await service.preload!('stage-clear-interstitial');
    expect(ok.ok).toBe(true);
    expect(sdk.interstitial(adUnitId).loadCallCount).toBe(1);

    sdk.pushInterstitialLoad(adUnitId, { type: 'reject', error: { errCode: 1003, errMsg: 'load explode' } });
    const failed = await service.preload!('stage-clear-interstitial');
    expect(failed.ok).toBe(false);
    if (!failed.ok) {
      expect(failed.error.code).toBe('PLATFORM_ERROR');
      expect(failed.error.platformCode).toBe(1003);
    }

    sdk.pushInterstitialLoad(adUnitId, { type: 'reject', error: { errCode: 1004, errMsg: 'no fill sync' }, syncThrow: true });
    const syncFailed = await service.preload!('stage-clear-interstitial');
    expect(syncFailed.ok).toBe(false);
    if (!syncFailed.ok) {
      expect(syncFailed.error.code).toBe('AD_NOT_READY');
      expect(syncFailed.error.platformCode).toBe(1004);
    }
  });

  test('banner 点位预加载 → INVALID_ARGUMENT（无 load）；未知 → AD_PLACEMENT_UNKNOWN；空串 → INVALID_ARGUMENT；能力不可用 → CAPABILITY_UNAVAILABLE', async () => {
    const sdk = new FakeWeChatAdSdk();
    const service = makeService(sdk);
    const bannerPreload = await service.preload!('lobby-banner');
    expect(bannerPreload.ok).toBe(false);
    if (!bannerPreload.ok) {
      expect(bannerPreload.error.code).toBe('INVALID_ARGUMENT');
    }
    const unknown = await service.preload!('__missing__');
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) {
      expect(unknown.error.code).toBe('AD_PLACEMENT_UNKNOWN');
    }
    const empty = await service.preload!('');
    expect(empty.ok).toBe(false);
    if (!empty.ok) {
      expect(empty.error.code).toBe('INVALID_ARGUMENT');
    }
    expect(sdk.rewardedCreateOptions).toEqual([]);

    const noRewarded = makeService(new FakeWeChatAdSdk({ omit: ['rewarded'] }));
    const unavailable = await noRewarded.preload!('battle.revive');
    expect(unavailable.ok).toBe(false);
    if (!unavailable.ok) {
      expect(unavailable.error.code).toBe('CAPABILITY_UNAVAILABLE');
    }
  });
});

describe('dispose（清理监听器 / 实例 / 横幅；幂等；之后返回 CHANNEL_DISABLED）', () => {
  test('dispose 清理全部资源，pending 展示返回 error CHANNEL_DISABLED；二次调用不重复清理', async () => {
    const sdk = new FakeWeChatAdSdk();
    const service = makeService(sdk);
    const reviveUnit = AD_UNIT_IDS['battle.revive']!;
    const interstitialUnit = AD_UNIT_IDS['stage-clear-interstitial']!;
    const bannerUnit = AD_UNIT_IDS['lobby-banner']!;

    sdk.pushRewardedShow(reviveUnit, { type: 'manual' });
    const pendingShow = service.showRewarded!('battle.revive');
    await flushMicrotasks();
    await service.preload!('stage-clear-interstitial');
    const bannerResult = await service.showBanner!('lobby-banner', { x: 0, y: 0, width: 320, height: 50 });
    expect(bannerResult.ok).toBe(true);

    service.dispose();
    const pendingResult = await pendingShow;
    expectServiceErrorCode(pendingResult, 'CHANNEL_DISABLED');

    const rewardedAd = sdk.rewarded(reviveUnit);
    expect(rewardedAd.offCloseCalls).toBe(1);
    expect(rewardedAd.offErrorCalls).toBe(1);
    expect(rewardedAd.destroyCalls).toBe(1);
    expect(rewardedAd.closeListenerCount).toBe(0);
    expect(rewardedAd.errorListenerCount).toBe(0);

    const interstitialAd = sdk.interstitial(interstitialUnit);
    expect(interstitialAd.offErrorCalls).toBe(1);
    expect(interstitialAd.destroyCalls).toBe(1);

    const bannerAd = sdk.banner(bannerUnit);
    expect(bannerAd.hideCalls).toBe(1);
    expect(bannerAd.destroyCalls).toBe(1);
    expect(bannerAd.offErrorCalls).toBe(1);
    expect(bannerAd.offResizeCalls).toBe(1);

    service.dispose();
    expect(rewardedAd.offCloseCalls).toBe(1);
    expect(rewardedAd.destroyCalls).toBe(1);
    expect(interstitialAd.destroyCalls).toBe(1);
    expect(bannerAd.destroyCalls).toBe(1);

    const createRewardedCount = sdk.rewardedCreateOptions.length;
    const createInterstitialCount = sdk.interstitialCreateOptions.length;
    const createBannerCount = sdk.bannerCreateOptions.length;

    expectServiceErrorCode(await service.showRewarded!('battle.revive'), 'CHANNEL_DISABLED');
    expectServiceErrorCode(await service.showInterstitial!('stage-clear-interstitial'), 'CHANNEL_DISABLED');
    const postPreload = await service.preload!('battle.revive');
    expect(postPreload.ok).toBe(false);
    if (!postPreload.ok) {
      expect(postPreload.error.code).toBe('CHANNEL_DISABLED');
    }
    const postBanner = await service.showBanner!('lobby-banner', { x: 0, y: 0, width: 320, height: 50 });
    expect(postBanner.ok).toBe(false);
    if (!postBanner.ok) {
      expect(postBanner.error.code).toBe('CHANNEL_DISABLED');
    }
    const postHide = await service.hideBanner!({ id: 'wx-banner-1' });
    expect(postHide.ok).toBe(false);
    if (!postHide.ok) {
      expect(postHide.error.code).toBe('CHANNEL_DISABLED');
    }
    expect(sdk.rewardedCreateOptions.length).toBe(createRewardedCount);
    expect(sdk.interstitialCreateOptions.length).toBe(createInterstitialCount);
    expect(sdk.bannerCreateOptions.length).toBe(createBannerCount);
  });

  test('confirm 弹窗挂起期间 dispose：恢复后不创建实例、不展示广告（generation 作废）', async () => {
    const sdk = new FakeWeChatAdSdk();
    const service = makeService(sdk);
    const adUnitId = AD_UNIT_IDS['battle.revive']!;

    // confirm 挂起：用一个外部可 resolve 的 promise 模拟长时间等待的用户确认弹窗。
    let releaseConfirm!: () => void;
    const confirmGate = new Promise<void>((resolve) => {
      releaseConfirm = resolve;
    });
    const pending = service.showRewarded!('battle.revive', {
      confirm: async () => {
        await confirmGate;
        return 'confirmed';
      },
    });
    // 让 showRewarded 跑过初始校验、进入 await confirm
    await flushMicrotasks();
    const createdBeforeDispose = sdk.rewardedCreateOptions.length;
    expect(createdBeforeDispose).toBe(0); // confirm 之前不得创建实例

    // 确认弹窗仍待决时 dispose
    service.dispose();
    releaseConfirm();
    const result = await pending;

    expectServiceErrorCode(result, 'CHANNEL_DISABLED');
    // dispose + confirm 恢复后，不得再创建广告实例、不得展示
    expect(sdk.rewardedCreateOptions.length).toBe(createdBeforeDispose);
    expect(sdk.showCount(adUnitId)).toBe(0);
  });
});
