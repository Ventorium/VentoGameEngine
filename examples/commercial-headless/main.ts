/**
 * P4 商业化 Headless 全流程示例（证据等级 1）。
 *
 * 用真实 `services/ads.json` 声明（经 `@ventogame/agent-sdk` 的 `parseAdsConfig` +
 * Schema registry 校验）、`@ventogame/channel-mock` 四态广告与 `MockGameplayStateService`、
 * `@ventogame/core` 的 `RewardGuard` 奖励风控、真实 `Engine`（`HeadlessPlatform` 假帧调度 +
 * `AdState` 挂起/恢复）与 `@ventogame/rpg` 角色金币状态串成确定性流程。
 *
 * 运行：
 *   bun run examples/commercial-headless/main.ts           # 人类可读摘要
 *   bun run examples/commercial-headless/main.ts --json    # 确定性 JSON
 *   bun run examples/commercial-headless/main.ts --help    # 用法
 *
 * 约束：
 * - 无真实广告 SDK / 无真实渠道 / 无真实服务端 / 无真实 UI 或音频 / 无网络；
 * - 不读取系统时钟、不使用随机数、不使用定时器或帧动画 API；时间只由
 *   `HeadlessPlatform` 的虚拟时钟与显式 `advance`/`pump` 推进；
 * - 广告结果保留四态（viewed / dismissed / not_shown / error），绝不压成 boolean；
 * - 高价值点位（server-verification-required）在示例中只演示"未服务端校验不得发放"的
 *   拒绝路径，不伪造服务端 receipt。
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { parseAdsConfig } from '../../packages/agent-sdk/src/ads';
import { SchemaRegistry } from '../../packages/agent-sdk/src/schema';
import {
  createMockAdsService,
  createMockGameplayStateService,
} from '../../packages/channel-mock/src/index';
import type { MockAdCall, MockShowScriptStep } from '../../packages/channel-mock/src/index';
import { REWARD_DAY_MS, RewardGuard, isEngineError } from '../../packages/core/src/index';
import type {
  RewardCheckCap,
  RewardCheckResult,
  RewardGrantResult,
  RewardPolicy,
} from '../../packages/core/src/index';
import { Engine } from '../../packages/engine/src/index';
import type { EngineState } from '../../packages/engine/src/index';
import { HeadlessPlatform } from '../../packages/platform/src/index';
import type {
  AdNotShownReason,
  AdOutcome,
  AdPlacementDeclaration,
  AdPlacementType,
  AdResult,
  AdRewardGrant,
  AdRewardGrantPolicy,
  AdsCapabilities,
  ServiceErrorCode,
} from '../../packages/platform-services/src/index';
import { changeGold, createCharacter, createWuxiaSampleDefs } from '../../packages/rpg/src/index';
import type { CharacterState } from '../../packages/rpg/src/index';

const ADS_SOURCE_LABEL = 'examples/commercial-headless/services/ads.json';
const ADS_CONFIG_URL = new URL('./services/ads.json', import.meta.url);
const SPECS_DIR_URL = new URL('../../specs/', import.meta.url);

const FRAME_DELTA_MS = 16;
const FIXED_STEP_MS = 16;
const PRE_AD_FRAMES = 3;
const DURING_AD_FRAMES = 4;
const POST_AD_FRAMES = 3;
/** 确定性起始时间：UTC 第 20000 天的正午，避免示例跨越自然日边界。 */
const START_CLOCK_MS = REWARD_DAY_MS * 20_000 + 12 * 60 * 60 * 1000;
/** Mock 的 `platformCode` 沿用 1004 等平台原始码仅作诊断演示，不连接任何真实平台。 */
const NOOP_SINK = { write(): void {} };

export interface CommercialExampleArgs {
  readonly json: boolean;
  readonly help: boolean;
}

export interface LoopCounters {
  readonly frames: number;
  readonly fixedSteps: number;
  readonly renderCalls: number;
}

export interface RewardGrantStepView {
  readonly status: RewardGrantResult['status'];
  readonly first: boolean;
  readonly token: string;
  readonly tokenSource: 'reward-guard-issueToken' | 'mock-reward-token';
  readonly verification: AdRewardGrant['verification'];
  readonly payloadMatched?: boolean;
}

export interface DuplicateGrantView {
  readonly status: 'duplicate';
  readonly first: false;
  readonly payloadMatched: boolean;
  readonly token: string;
}

export interface OutcomeGrantBlock {
  readonly reason: 'server-verification-required' | 'verification-policy-mismatch' | 'frequency-capped';
  readonly errorCode?: string;
  readonly message?: string;
}

export interface RewardApplicationView {
  readonly rewardKind: string;
  readonly goldDelta: number;
  readonly reviveTokensDelta: number;
  readonly goldAfter: number;
  readonly reviveTokensAfter: number;
}

export interface OutcomeRecord {
  readonly seq: number;
  readonly placementId: string;
  readonly placementType: AdPlacementType;
  readonly showMethod: 'showRewarded' | 'showInterstitial';
  readonly outcome: AdOutcome;
  readonly platformCode?: number | string;
  readonly platformMessage?: string;
  readonly reason?: AdNotShownReason;
  readonly errorCode?: ServiceErrorCode;
  readonly errorMessage?: string;
  readonly errorHint?: string;
  readonly rewardVerification?: AdRewardGrant['verification'];
  readonly rewardPolicy?: AdRewardGrantPolicy['policy'];
  readonly rewardKind?: string;
  readonly rewardToken?: string;
  readonly rewardGrant?: RewardGrantStepView;
  readonly duplicateGrant?: DuplicateGrantView;
  readonly rewardBlocked?: OutcomeGrantBlock;
  readonly rewardApplied?: RewardApplicationView;
  readonly ledgerGoldBefore: number;
  readonly ledgerGoldAfter: number;
  readonly ledgerGoldAfterFirstGrant?: number;
  readonly ledgerReviveTokensBefore: number;
  readonly ledgerReviveTokensAfter: number;
  readonly ledgerReviveTokensAfterFirstGrant?: number;
}

export interface FrequencyCheckRecord {
  readonly seq: number;
  readonly placementId: string;
  readonly phase: 'pre-show' | 'post-view';
  readonly allowed: boolean;
  readonly recorded: boolean;
  readonly nowMs: number;
  readonly dayKey: number;
  readonly sessionCount: number;
  readonly dayCount: number;
  readonly remainingSession?: number | null;
  readonly remainingDay?: number | null;
  readonly reason?: 'frequency-capped';
  readonly cap?: RewardCheckCap;
  readonly limit?: number | null;
  readonly current?: number | null;
  readonly retryAfterMs?: number | null;
  readonly nextAvailableAtMs?: number | null;
}

export interface RewardGrantView {
  readonly seq: number;
  readonly placementId: string;
  readonly rewardKind: string;
  readonly grantPolicy: AdRewardGrantPolicy['policy'];
  readonly verification: AdRewardGrant['verification'];
  readonly token?: string;
  readonly tokenSource: 'reward-guard-issueToken' | 'mock-reward-token';
  readonly status: 'granted' | 'duplicate' | 'blocked-server-verification';
  readonly first?: boolean;
  readonly payloadMatched?: boolean;
  readonly errorCode?: string;
  readonly message?: string;
  readonly goldBefore: number;
  readonly goldAfter: number;
  readonly reviveTokensBefore: number;
  readonly reviveTokensAfter: number;
}

export interface AdStateChangedView {
  readonly active: boolean;
  readonly previous: boolean;
}

export interface AdSessionMetrics {
  readonly seq: number;
  readonly placementId: string;
  readonly placementType: AdPlacementType;
  readonly showMethod: 'showRewarded' | 'showInterstitial';
  readonly framesBeforeAd: number;
  readonly framesDuringAd: number;
  readonly framesAfterAd: number;
  readonly fixedStepsBeforeAd: number;
  readonly fixedStepsDuringAd: number;
  readonly fixedStepsAfterAd: number;
  readonly renderCallsBeforeAd: number;
  readonly renderCallsDuringAd: number;
  readonly renderCallsAfterAd: number;
  readonly absoluteBeforeAd: LoopCounters;
  readonly absoluteAfterAd: LoopCounters;
  readonly adActiveSequence: readonly boolean[];
  readonly inputShieldedSequence: readonly boolean[];
  readonly audioMutedSequence: readonly boolean[];
  readonly adStateChangedEvents: readonly AdStateChangedView[];
  readonly inputShieldCalls: readonly boolean[];
  readonly audioMuteCalls: readonly boolean[];
  readonly pendingFrameRequestsWhileAd: number;
  readonly pendingFrameRequestAfterExit: number;
  readonly engineStateBeforeAd: EngineState;
  readonly engineStateDuringAd: EngineState;
  readonly engineStateAfterExit: EngineState;
}

export interface AdStateMetrics {
  readonly sessions: readonly AdSessionMetrics[];
  readonly framesBeforeAd: number;
  readonly framesDuringAd: number;
  readonly framesAfterAd: number;
  readonly fixedStepsBeforeAd: number;
  readonly fixedStepsDuringAd: number;
  readonly fixedStepsAfterAd: number;
  readonly renderCallsBeforeAd: number;
  readonly renderCallsDuringAd: number;
  readonly renderCallsAfterAd: number;
  readonly adActiveSequence: readonly boolean[];
  readonly inputShieldedSequence: readonly boolean[];
  readonly audioMutedSequence: readonly boolean[];
  readonly inputShieldCalls: readonly boolean[];
  readonly audioMuteCalls: readonly boolean[];
  readonly adStateChangedEvents: readonly AdStateChangedView[];
  readonly final: {
    readonly engineState: EngineState;
    readonly adActive: boolean;
    readonly inputShielded: boolean;
    readonly audioMuted: boolean;
    readonly gameplayReported: boolean;
    readonly pendingFrameRequests: number;
    readonly stats: {
      readonly frames: number;
      readonly fixedSteps: number;
      readonly timeMs: number;
      readonly droppedFixedSteps: number;
    };
  };
}

export interface BannerFlowResult {
  readonly placementId: string;
  readonly placementType: 'banner';
  readonly rect: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
  readonly show: {
    readonly ok: boolean;
    readonly handleId?: string;
    readonly errorCode?: ServiceErrorCode;
    readonly errorMessage?: string;
  };
  readonly hide: {
    readonly ok: boolean;
    readonly skipped?: boolean;
    readonly errorCode?: ServiceErrorCode;
    readonly errorMessage?: string;
  };
  readonly ledgerGoldDuringBanner: number;
}

export interface MockServiceSummary {
  readonly implementation: 'MockAdsService';
  readonly capabilities: AdsCapabilities;
  readonly listedPlacementIds: readonly string[];
  readonly callCount: number;
  readonly calls: readonly MockAdCall[];
}

export interface RewardLedgerView {
  readonly balanceStart: number;
  readonly afterViewed: number;
  readonly afterDuplicate: number;
  readonly afterDismissed: number;
  readonly afterNotShown: number;
  readonly afterServerVerificationBlocked: number;
  readonly afterInterstitialViewed: number;
  readonly afterError: number;
  readonly afterSecondViewed: number;
  readonly afterSecondDuplicate: number;
  readonly afterMinIntervalBlocked: number;
  readonly afterMaxPerSessionBlocked: number;
  readonly frequencyBlocked: number;
  readonly balanceFinal: number;
  readonly reviveTokensStart: number;
  readonly reviveTokensAfterViewed: number;
  readonly reviveTokensAfterSecondViewed: number;
  readonly reviveTokensFinal: number;
  readonly grantedRewardKinds: readonly string[];
  readonly grantedRewardCount: number;
}

export interface CommercialScenarioSummary {
  readonly adFlows: number;
  readonly outcomes: {
    readonly viewed: number;
    readonly dismissed: number;
    readonly notShown: number;
    readonly error: number;
  };
  readonly frequencyChecks: number;
  readonly frequencyDenied: number;
  readonly grantsGranted: number;
  readonly grantsDuplicate: number;
  readonly serverVerificationBlocked: number;
  readonly goldStart: number;
  readonly goldFinal: number;
  readonly reviveTokensFinal: number;
  readonly framesBeforeAd: number;
  readonly framesDuringAd: number;
  readonly framesAfterAd: number;
  readonly fixedStepsDuringAd: number;
  readonly renderCallsDuringAd: number;
  readonly checksPassed: number;
  readonly checksTotal: number;
}

export interface CommercialScenarioResult {
  readonly scenario: 'commercial-headless';
  readonly evidenceLevel: 1;
  readonly evidenceNote: string;
  readonly adsConfig: {
    readonly source: string;
    readonly version: 1;
    readonly count: number;
    readonly placements: readonly AdPlacementDeclaration[];
  };
  readonly mockService: MockServiceSummary;
  readonly outcomes: readonly OutcomeRecord[];
  readonly frequencyChecks: readonly FrequencyCheckRecord[];
  readonly rewardGrants: readonly RewardGrantView[];
  readonly adState: AdStateMetrics;
  readonly gameplayStateCalls: readonly string[];
  readonly rewardLedger: RewardLedgerView;
  readonly banner: BannerFlowResult;
  readonly rpgCharacter: {
    readonly source: 'createWuxiaSampleDefs + createCharacter + changeGold';
    readonly id: string;
    readonly goldStart: number;
    readonly goldFinal: number;
    readonly reviveTokensStart: number;
    readonly reviveTokensFinal: number;
  };
  readonly checks: Readonly<Record<string, boolean>>;
  readonly summary: CommercialScenarioSummary;
}

export function arraysEqual(a: readonly unknown[], b: readonly unknown[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function emptyTotals(): {
  framesBeforeAd: number;
  framesDuringAd: number;
  framesAfterAd: number;
  fixedStepsBeforeAd: number;
  fixedStepsDuringAd: number;
  fixedStepsAfterAd: number;
  renderCallsBeforeAd: number;
  renderCallsDuringAd: number;
  renderCallsAfterAd: number;
} {
  return {
    framesBeforeAd: 0,
    framesDuringAd: 0,
    framesAfterAd: 0,
    fixedStepsBeforeAd: 0,
    fixedStepsDuringAd: 0,
    fixedStepsAfterAd: 0,
    renderCallsBeforeAd: 0,
    renderCallsDuringAd: 0,
    renderCallsAfterAd: 0,
  };
}

/**
 * 运行完整商业化 Headless 场景。
 *
 * 所有点位声明都来自 `examples/commercial-headless/services/ads.json`，经 agent-sdk
 * 的 `parseAdsConfig` + `specs/ads.schema.json` 真实校验；任何点位或流程引用未知 ID
 * 都会明确失败（抛错 → 入口退出码 1）。
 */
export async function runScenario(): Promise<CommercialScenarioResult> {
  // ── 1. 读取并校验 services/ads.json（真实 Schema + 跨字段规则，不手工解析） ──
  const adsText = readFileSync(fileURLToPath(ADS_CONFIG_URL), 'utf8');
  const registry = await SchemaRegistry.load(fileURLToPath(SPECS_DIR_URL));
  const parsed = parseAdsConfig(registry, adsText, ADS_SOURCE_LABEL);
  if (!parsed.ok) {
    const detail = parsed.errors
      .map(
        (issue) =>
          `${issue.code}${issue.pointer === undefined ? '' : ` ${issue.pointer}`}: ${issue.message}${
            issue.hint === undefined ? '' : ` (${issue.hint})`
          }`,
      )
      .join(' | ');
    throw new Error(`services/ads.json 校验失败：${detail}`);
  }
  const adsConfig = parsed.value;
  const placementMap = new Map(adsConfig.placements.map((placement) => [placement.id, placement] as const));
  const requirePlacement = (id: string): AdPlacementDeclaration => {
    const placement = placementMap.get(id);
    if (placement === undefined) {
      throw new Error(`未知广告点位 "${id}"：只能引用 ${ADS_SOURCE_LABEL} 中声明的点位`);
    }
    return placement;
  };

  const battleRevive = requirePlacement('battle-revive');
  const shopGoldPack = requirePlacement('shop-gold-pack');
  const betweenWaves = requirePlacement('between-waves');
  const shopBanner = requirePlacement('shop-banner');
  if (battleRevive.type !== 'rewarded' || shopGoldPack.type !== 'rewarded') {
    throw new Error('点位类型不符合示例流程：battle-revive / shop-gold-pack 必须是 rewarded');
  }
  if (betweenWaves.type !== 'interstitial') {
    throw new Error('点位类型不符合示例流程：between-waves 必须是 interstitial');
  }
  if (shopBanner.type !== 'banner') {
    throw new Error('点位类型不符合示例流程：shop-banner 必须是 banner');
  }

  // ── 2. Mock 渠道：点位来自解析结果；四态脚本化（FIFO） ──
  const showScript: Readonly<Record<string, readonly MockShowScriptStep[]>> = {
    [battleRevive.id]: [
      { outcome: 'viewed', platformCode: 1001, platformMessage: 'rewarded video completed' },
      { outcome: 'dismissed', platformCode: 1002, platformMessage: 'user closed before completion' },
      { outcome: 'viewed', platformCode: 1003, platformMessage: 'rewarded video completed' },
    ],
    [shopGoldPack.id]: [
      {
        outcome: 'error',
        error: {
          code: 'AD_NOT_READY',
          message: 'rewarded video is not ready',
          hint: 'call preload() and retry after fill',
          platformCode: 1004,
          platformMessage: 'startup blocked',
        },
      },
      { outcome: 'viewed', platformCode: 2001, platformMessage: 'rewarded video completed; server verification pending' },
    ],
    [betweenWaves.id]: [
      { outcome: 'not_shown', reason: 'no-fill' },
      { outcome: 'viewed', platformCode: 3001, platformMessage: 'interstitial viewed' },
    ],
  };

  const service = createMockAdsService({
    config: { version: adsConfig.version, placements: adsConfig.placements },
    script: {
      show: showScript,
      banner: { [shopBanner.id]: [{ ok: true }] },
    },
  });

  // ── 3. RewardGuard 策略映射：只从 ads.json 声明读取 type / reward / frequencyCap ──
  const guardPolicies: Record<string, RewardPolicy> = {};
  for (const placement of adsConfig.placements) {
    if (placement.frequencyCap === undefined && placement.reward === undefined) continue;
    const cap = placement.frequencyCap;
    guardPolicies[placement.id] = {
      ...(cap?.maxPerSession === undefined ? {} : { maxPerSession: cap.maxPerSession }),
      ...(cap?.minIntervalMs === undefined ? {} : { minIntervalMs: cap.minIntervalMs }),
      ...(cap?.maxPerDay === undefined ? {} : { maxPerDay: cap.maxPerDay }),
      ...(placement.reward === undefined ? {} : { grantPolicy: placement.reward.grant }),
    };
  }
  const guardPlacementIds = new Set(Object.keys(guardPolicies));

  // ── 4. Headless 平台 + 真实 Engine（假帧调度、注入钩子、gameplayState sink） ──
  const platform = new HeadlessPlatform({
    frameDeltaMs: FRAME_DELTA_MS,
    clockStartMs: START_CLOCK_MS,
  });
  const clock = platform.clock;
  const guard = new RewardGuard({ now: () => clock.now(), placements: guardPolicies });
  const gameplayState = createMockGameplayStateService();

  let renderCalls = 0;
  const inputShieldCalls: boolean[] = [];
  const audioMuteCalls: boolean[] = [];
  const adStateChangedEvents: AdStateChangedView[] = [];

  const engine = new Engine({
    platform,
    logSink: NOOP_SINK,
    loop: { fixedStepMs: FIXED_STEP_MS },
    renderer: {
      render(): void {
        renderCalls += 1;
      },
    },
    inputShield: {
      setSuspended(suspended: boolean): void {
        inputShieldCalls.push(suspended);
      },
    },
    audioMute: (muted: boolean): void => {
      audioMuteCalls.push(muted);
    },
    gameplayState,
  });
  engine.events.on('adStateChanged', (event) => {
    adStateChangedEvents.push({ active: event.active, previous: event.previous });
  });

  // ── 5. 奖励账本：与 @ventogame/rpg 角色金币状态整合（业务映射 reward.kind） ──
  const sampleDefs = createWuxiaSampleDefs();
  let hero: CharacterState = createCharacter(sampleDefs.player, sampleDefs.items);
  const goldStart = hero.gold;
  const reviveTokensStart = 0;
  let reviveTokens = reviveTokensStart;
  const grantedKinds: string[] = [];
  /** 业务奖励数值映射（声明只描述 kind / policy；数值由业务决定，不进服务层）。 */
  const REWARD_GOLD_BY_KIND: Readonly<Record<string, number>> = {
    revive: 100,
    'gold-pack': 250,
  };

  function applyRewardKind(kind: string): RewardApplicationView {
    const goldDelta = REWARD_GOLD_BY_KIND[kind];
    if (goldDelta === undefined) {
      throw new Error(`奖励 kind "${kind}" 未在示例业务映射中声明`);
    }
    hero = changeGold(hero, goldDelta);
    const reviveTokensDelta = kind === 'revive' ? 1 : 0;
    reviveTokens += reviveTokensDelta;
    grantedKinds.push(kind);
    return {
      rewardKind: kind,
      goldDelta,
      reviveTokensDelta,
      goldAfter: hero.gold,
      reviveTokensAfter: reviveTokens,
    };
  }

  // ── 6. 场景记录容器 ──
  const outcomes: OutcomeRecord[] = [];
  const frequencyChecks: FrequencyCheckRecord[] = [];
  const rewardGrants: RewardGrantView[] = [];
  const adSessions: AdSessionMetrics[] = [];
  const globalAdActiveSequence: boolean[] = [];
  const globalInputShieldedSequence: boolean[] = [];
  const globalAudioMutedSequence: boolean[] = [];

  function recordFrequency(phase: 'pre-show' | 'post-view', result: RewardCheckResult): FrequencyCheckRecord {
    const base = {
      seq: frequencyChecks.length + 1,
      placementId: result.placementId,
      phase,
      allowed: result.allowed,
      recorded: result.recorded,
      nowMs: result.now,
      dayKey: result.dayKey,
      sessionCount: result.sessionCount,
      dayCount: result.dayCount,
    };
    const record: FrequencyCheckRecord = result.allowed
      ? {
          ...base,
          remainingSession: result.remainingSession,
          remainingDay: result.remainingDay,
        }
      : {
          ...base,
          reason: result.reason,
          cap: result.cap,
          limit: result.limit,
          current: result.current,
          retryAfterMs: result.retryAfterMs,
          nextAvailableAtMs: result.nextAvailableAtMs,
        };
    frequencyChecks.push(record);
    return record;
  }

  function preShowCheck(placementId: string): FrequencyCheckRecord {
    return recordFrequency('pre-show', guard.check(placementId));
  }

  function pushOutcome(record: OutcomeRecord): OutcomeRecord {
    outcomes.push(record);
    return record;
  }

  function showMethodFor(placement: AdPlacementDeclaration): 'showRewarded' | 'showInterstitial' {
    if (placement.type === 'rewarded') return 'showRewarded';
    if (placement.type === 'interstitial') return 'showInterstitial';
    throw new Error(`点位 "${placement.id}" 类型为 ${placement.type}，不能按四态广告展示`);
  }

  async function showAd(placement: AdPlacementDeclaration): Promise<AdResult> {
    if (placement.type === 'rewarded') {
      const fn = service.showRewarded;
      if (fn === undefined) throw new Error(`MockAdsService.showRewarded 不可用（点位 ${placement.id}）`);
      return fn.call(service, placement.id);
    }
    if (placement.type === 'interstitial') {
      const fn = service.showInterstitial;
      if (fn === undefined) throw new Error(`MockAdsService.showInterstitial 不可用（点位 ${placement.id}）`);
      return fn.call(service, placement.id);
    }
    throw new Error(`点位 "${placement.id}" 类型为 ${placement.type}，不能按四态广告展示`);
  }

  function recordOutcome(
    placement: AdPlacementDeclaration,
    method: 'showRewarded' | 'showInterstitial',
    result: AdResult,
  ): OutcomeRecord {
    const goldBefore = hero.gold;
    const reviveBefore = reviveTokens;
    const base = {
      seq: outcomes.length + 1,
      placementId: result.placementId,
      placementType: placement.type,
      showMethod: method,
      ...(result.platformCode === undefined ? {} : { platformCode: result.platformCode }),
      ...(result.platformMessage === undefined ? {} : { platformMessage: result.platformMessage }),
    };
    const unchangedLedger = {
      ledgerGoldBefore: goldBefore,
      ledgerGoldAfter: hero.gold,
      ledgerReviveTokensBefore: reviveBefore,
      ledgerReviveTokensAfter: reviveTokens,
    };

    switch (result.outcome) {
      case 'dismissed':
        return pushOutcome({
          ...base,
          outcome: 'dismissed',
          ...unchangedLedger,
        });

      case 'not_shown':
        return pushOutcome({
          ...base,
          outcome: 'not_shown',
          reason: result.reason,
          ...unchangedLedger,
        });

      case 'error':
        return pushOutcome({
          ...base,
          outcome: 'error',
          errorCode: result.error.code,
          errorMessage: result.error.message,
          ...(result.error.hint === undefined ? {} : { errorHint: result.error.hint }),
          ...(result.platformCode === undefined && result.error.platformCode !== undefined
            ? { platformCode: result.error.platformCode }
            : {}),
          ...(result.platformMessage === undefined && result.error.platformMessage !== undefined
            ? { platformMessage: result.error.platformMessage }
            : {}),
          ...unchangedLedger,
        });

      case 'viewed': {
        const reward = result.reward;
        const postView = guardPlacementIds.has(placement.id) ? guard.recordView(placement.id) : null;
        if (postView !== null) recordFrequency('post-view', postView);

        const viewedBase = {
          ...base,
          outcome: 'viewed' as const,
          rewardVerification: reward.verification,
          ...(placement.reward === undefined
            ? {}
            : {
                rewardPolicy: placement.reward.grant.policy,
                rewardKind: placement.reward.kind,
              }),
          ...(reward.verification === 'server-required' ? { rewardToken: reward.token } : {}),
        };

        if (postView !== null && !postView.allowed) {
          return pushOutcome({
            ...viewedBase,
            rewardBlocked: { reason: 'frequency-capped', errorCode: 'AD_FREQUENCY_CAPPED' },
            ...unchangedLedger,
          });
        }

        if (placement.type !== 'rewarded') {
          // 插屏 viewed：没有 reward 声明，不进入发放流程。
          return pushOutcome({
            ...viewedBase,
            ...unchangedLedger,
          });
        }

        const rewardDeclaration = placement.reward;
        if (rewardDeclaration === undefined) {
          return pushOutcome({
            ...viewedBase,
            rewardBlocked: {
              reason: 'verification-policy-mismatch',
              message: 'rewarded 点位缺少 reward 声明',
            },
            ...unchangedLedger,
          });
        }
        const declaredPolicy = rewardDeclaration.grant.policy;
        const payloadKind = rewardDeclaration.kind;

        switch (reward.verification) {
          case 'client-only': {
            if (declaredPolicy !== 'client-acknowledged') {
              return pushOutcome({
                ...viewedBase,
                rewardBlocked: {
                  reason: 'verification-policy-mismatch',
                  message: `点位声明 ${declaredPolicy}，但 Mock 返回 client-only`,
                },
                ...unchangedLedger,
              });
            }

            // client-only 没有服务端 token：由 RewardGuard.issueToken 生成客户端幂等键
            // （只是幂等键，不是安全凭据；高价值奖励不得走此路径）。
            const issued = guard.issueToken(placement.id);
            const payload = { rewardKind: payloadKind, placementId: placement.id };
            const firstGrant = guard.grant(placement.id, issued.token, { ...reward, payload });
            let applied: RewardApplicationView | undefined;
            if (firstGrant.status === 'granted' && firstGrant.first) {
              applied = applyRewardKind(payloadKind);
            }
            const goldAfterFirstGrant = hero.gold;
            const reviveAfterFirstGrant = reviveTokens;

            // 模拟重复回调 / 重试：同一 token 再次发放必须是 duplicate，不得二次加钱。
            const duplicate = guard.grant(placement.id, issued.token, { ...reward, payload });
            const duplicateGrant: DuplicateGrantView | undefined =
              duplicate.status === 'duplicate'
                ? {
                    status: 'duplicate',
                    first: false,
                    payloadMatched: duplicate.payloadMatched,
                    token: issued.token,
                  }
                : undefined;

            const grantView: RewardGrantStepView = {
              status: firstGrant.status,
              first: firstGrant.first,
              token: issued.token,
              tokenSource: 'reward-guard-issueToken',
              verification: reward.verification,
            };
            rewardGrants.push({
              seq: rewardGrants.length + 1,
              placementId: placement.id,
              rewardKind: payloadKind,
              grantPolicy: declaredPolicy,
              verification: reward.verification,
              token: issued.token,
              tokenSource: 'reward-guard-issueToken',
              status: firstGrant.status,
              first: firstGrant.first,
              goldBefore,
              goldAfter: hero.gold,
              reviveTokensBefore: reviveBefore,
              reviveTokensAfter: reviveTokens,
            });
            if (duplicateGrant !== undefined) {
              rewardGrants.push({
                seq: rewardGrants.length + 1,
                placementId: placement.id,
                rewardKind: payloadKind,
                grantPolicy: declaredPolicy,
                verification: reward.verification,
                token: issued.token,
                tokenSource: 'reward-guard-issueToken',
                status: 'duplicate',
                first: false,
                payloadMatched: duplicateGrant.payloadMatched,
                goldBefore: hero.gold,
                goldAfter: hero.gold,
                reviveTokensBefore: reviveTokens,
                reviveTokensAfter: reviveTokens,
              });
            }

            return pushOutcome({
              ...viewedBase,
              rewardGrant: grantView,
              ...(duplicateGrant === undefined ? {} : { duplicateGrant }),
              ...(applied === undefined ? {} : { rewardApplied: applied }),
              ledgerGoldBefore: goldBefore,
              ledgerGoldAfter: hero.gold,
              ledgerGoldAfterFirstGrant: goldAfterFirstGrant,
              ledgerReviveTokensBefore: reviveBefore,
              ledgerReviveTokensAfter: reviveTokens,
              ledgerReviveTokensAfterFirstGrant: reviveAfterFirstGrant,
            });
          }

          case 'server-required': {
            if (declaredPolicy !== 'server-verification-required') {
              return pushOutcome({
                ...viewedBase,
                rewardBlocked: {
                  reason: 'verification-policy-mismatch',
                  message: `点位声明 ${declaredPolicy}，但 Mock 返回 server-required`,
                },
                ...unchangedLedger,
              });
            }

            // 高价值点位：Mock 返回 server-required token；真实业务必须交服务端校验后
            // 凭 server-verified receipt 发放。示例刻意不伪造 receipt，只验证风控拒绝路径。
            const token = reward.token;
            guard.registerGrantToken(token, placement.id);
            let blocked: OutcomeGrantBlock;
            try {
              const attempt = guard.grant(placement.id, token, {
                ...reward,
                payload: { rewardKind: payloadKind, placementId: placement.id },
              });
              blocked = {
                reason: 'server-verification-required',
                errorCode: 'AD_REWARD_UNVERIFIED',
                message: `未预期的 grant 状态 ${attempt.status}：无 server-verified receipt 不得发放`,
              };
            } catch (error) {
              if (!isEngineError(error)) throw error;
              blocked = {
                reason: 'server-verification-required',
                errorCode: error.code,
                message: error.message,
              };
            }

            rewardGrants.push({
              seq: rewardGrants.length + 1,
              placementId: placement.id,
              rewardKind: payloadKind,
              grantPolicy: declaredPolicy,
              verification: reward.verification,
              token,
              tokenSource: 'mock-reward-token',
              status: 'blocked-server-verification',
              ...(blocked.errorCode === undefined ? {} : { errorCode: blocked.errorCode }),
              ...(blocked.message === undefined ? {} : { message: blocked.message }),
              goldBefore,
              goldAfter: hero.gold,
              reviveTokensBefore: reviveBefore,
              reviveTokensAfter: reviveTokens,
            });

            return pushOutcome({
              ...viewedBase,
              rewardBlocked: blocked,
              ...unchangedLedger,
            });
          }

          case 'server-verified': {
            // 默认 Mock 能力 serverVerifiedReward 不可用；即使出现 receipt 也不在示例中伪造服务端。
            const blocked: OutcomeGrantBlock = {
              reason: 'server-verification-required',
              errorCode: 'CAPABILITY_UNAVAILABLE',
              message: 'server-verified receipt 需要真实服务端校验；示例不伪造 receipt',
            };
            return pushOutcome({
              ...viewedBase,
              rewardBlocked: blocked,
              ...unchangedLedger,
            });
          }
        }
        // 所有三态已在上面穷举返回；走到这里说明联合类型扩展后未更新处理分支。
        throw new Error('unreachable reward verification state');
      }
    }
  }

  function counters(): LoopCounters {
    return {
      frames: engine.loop.frameCount,
      fixedSteps: engine.stats.fixedSteps,
      renderCalls,
    };
  }

  async function runAdFlow(placement: AdPlacementDeclaration): Promise<OutcomeRecord> {
    if (guardPlacementIds.has(placement.id)) {
      const pre = preShowCheck(placement.id);
      if (!pre.allowed) {
        throw new Error(
          `点位 "${placement.id}" 频次检查未通过（${pre.cap ?? pre.reason}），不应进入广告展示`,
        );
      }
    }

    if (engine.state !== 'running') {
      throw new Error(`点位 "${placement.id}" 广告流程要求引擎处于 running，当前为 ${engine.state}`);
    }

    const method = showMethodFor(placement);
    const preStart = counters();
    platform.pump(PRE_AD_FRAMES);
    const beforeAbsolute = counters();

    const localAdActive: boolean[] = [];
    const localInputShielded: boolean[] = [];
    const localAudioMuted: boolean[] = [];
    const eventStart = adStateChangedEvents.length;
    const shieldStart = inputShieldCalls.length;
    const muteStart = audioMuteCalls.length;

    const sample = (): void => {
      const adActive = engine.adActive;
      const inputShielded = engine.inputShielded;
      const audioMuted = engine.audioMuted;
      localAdActive.push(adActive);
      localInputShielded.push(inputShielded);
      localAudioMuted.push(audioMuted);
      globalAdActiveSequence.push(adActive);
      globalInputShieldedSequence.push(inputShielded);
      globalAudioMutedSequence.push(audioMuted);
    };

    sample();
    const engineStateBeforeAd = engine.state;
    engine.enterAdState();
    sample();
    engine.enterAdState(); // 幂等重复调用：钩子 / 事件不得重复
    sample();
    const pendingFrameRequestsWhileAd = platform.frame.pendingCount;

    // 广告期间：平台帧泵与手动 step 都不得推进帧 / 固定步 / 渲染。
    platform.pump(DURING_AD_FRAMES);
    engine.step(clock.now());
    const duringAbsolute = counters();
    const engineStateDuringAd = engine.state;

    let result: AdResult;
    try {
      result = await showAd(placement);
    } catch (error) {
      engine.exitAdState();
      engine.exitAdState();
      throw error;
    }
    sample();

    engine.exitAdState();
    sample();
    engine.exitAdState(); // 幂等重复调用
    sample();
    const pendingFrameRequestAfterExit = platform.frame.pendingCount;
    const engineStateAfterExit = engine.state;

    platform.pump(POST_AD_FRAMES);
    const afterAbsolute = counters();

    const session: AdSessionMetrics = {
      seq: adSessions.length + 1,
      placementId: placement.id,
      placementType: placement.type,
      showMethod: method,
      framesBeforeAd: beforeAbsolute.frames - preStart.frames,
      framesDuringAd: duringAbsolute.frames - beforeAbsolute.frames,
      framesAfterAd: afterAbsolute.frames - beforeAbsolute.frames,
      fixedStepsBeforeAd: beforeAbsolute.fixedSteps - preStart.fixedSteps,
      fixedStepsDuringAd: duringAbsolute.fixedSteps - beforeAbsolute.fixedSteps,
      fixedStepsAfterAd: afterAbsolute.fixedSteps - beforeAbsolute.fixedSteps,
      renderCallsBeforeAd: beforeAbsolute.renderCalls - preStart.renderCalls,
      renderCallsDuringAd: duringAbsolute.renderCalls - beforeAbsolute.renderCalls,
      renderCallsAfterAd: afterAbsolute.renderCalls - beforeAbsolute.renderCalls,
      absoluteBeforeAd: beforeAbsolute,
      absoluteAfterAd: afterAbsolute,
      adActiveSequence: [...localAdActive],
      inputShieldedSequence: [...localInputShielded],
      audioMutedSequence: [...localAudioMuted],
      adStateChangedEvents: adStateChangedEvents.slice(eventStart),
      inputShieldCalls: inputShieldCalls.slice(shieldStart),
      audioMuteCalls: audioMuteCalls.slice(muteStart),
      pendingFrameRequestsWhileAd,
      pendingFrameRequestAfterExit,
      engineStateBeforeAd,
      engineStateDuringAd,
      engineStateAfterExit,
    };
    adSessions.push(session);
    return recordOutcome(placement, method, result);
  }

  // ── 7. 场景脚本：loading → start → 多次广告挂起/恢复 → 奖励风控 ──
  engine.reportLoadingStart();
  engine.reportLoadingStop();
  engine.start();

  let afterViewed = goldStart;
  let afterDuplicate = goldStart;
  let afterDismissed = goldStart;
  let afterNotShown = goldStart;
  let afterServerVerificationBlocked = goldStart;
  let afterInterstitialViewed = goldStart;
  let afterError = goldStart;
  let afterSecondViewed = goldStart;
  let afterSecondDuplicate = goldStart;
  let afterMinIntervalBlocked = goldStart;
  let afterMaxPerSessionBlocked = goldStart;
  let reviveTokensAfterViewed = reviveTokensStart;
  let reviveTokensAfterSecondViewed = reviveTokensStart;

  // Flow 1: viewed（client-acknowledged）→ 频控记录 + 发放 + 重复回调幂等。
  await runAdFlow(battleRevive);
  afterViewed = hero.gold;
  afterDuplicate = hero.gold;
  reviveTokensAfterViewed = reviveTokens;
  engine.notifyHappyTime();

  // 频控：minIntervalMs 未到 → check 拒绝，跳过广告（不调用服务、不发奖）。
  platform.clock.advance(5_000);
  preShowCheck(battleRevive.id);
  afterMinIntervalBlocked = hero.gold;
  platform.clock.advance(30_000);

  // Flow 2: dismissed（提前关闭）→ 不发奖、不计入频次。
  await runAdFlow(battleRevive);
  afterDismissed = hero.gold;

  // Flow 3: not_shown（no-fill）→ 不是错误、不发奖、不计入频次。
  await runAdFlow(betweenWaves);
  afterNotShown = hero.gold;

  // Flow 4: error（AD_NOT_READY + platformCode 1004）→ 不发奖。
  await runAdFlow(shopGoldPack);
  afterError = hero.gold;

  // Flow 5: viewed（server-verification-required）→ 未服务端校验，RewardGuard 拒绝发放。
  await runAdFlow(shopGoldPack);
  afterServerVerificationBlocked = hero.gold;

  // Flow 6: 插屏 viewed（无 reward 声明）→ 记录频次但不发奖。
  await runAdFlow(betweenWaves);
  afterInterstitialViewed = hero.gold;

  // Flow 7: 第二次 viewed（client-acknowledged）→ 达到 maxPerSession=2，再发放一次。
  await runAdFlow(battleRevive);
  afterSecondViewed = hero.gold;
  afterSecondDuplicate = hero.gold;
  reviveTokensAfterSecondViewed = reviveTokens;

  // 频控：达到 maxPerSession=2 → 即使推进时钟仍拒绝（check 只读，不展示广告）。
  platform.clock.advance(30_000);
  preShowCheck(battleRevive.id);
  afterMaxPerSessionBlocked = hero.gold;
  const frequencyBlocked = hero.gold;

  // ── 8. 横幅：showBanner / hideBanner 不进入广告态（非全屏，不挂起主循环） ──
  const showBanner = service.showBanner;
  const hideBanner = service.hideBanner;
  if (showBanner === undefined || hideBanner === undefined) {
    throw new Error('MockAdsService 横幅能力不可用');
  }
  const bannerRect = { x: 0, y: 0, width: 320, height: 50 };
  const showBannerResult = await showBanner.call(service, shopBanner.id, bannerRect);
  let bannerShow: BannerFlowResult['show'];
  let bannerHide: BannerFlowResult['hide'];
  if (showBannerResult.ok) {
    const handle = showBannerResult.value;
    bannerShow = { ok: true, handleId: handle.id };
    const hideResult = await hideBanner.call(service, handle);
    bannerHide = hideResult.ok
      ? { ok: true }
      : { ok: false, errorCode: hideResult.error.code, errorMessage: hideResult.error.message };
  } else {
    bannerShow = {
      ok: false,
      errorCode: showBannerResult.error.code,
      errorMessage: showBannerResult.error.message,
    };
    bannerHide = { ok: false, skipped: true };
  }
  const banner: BannerFlowResult = {
    placementId: shopBanner.id,
    placementType: 'banner',
    rect: bannerRect,
    show: bannerShow,
    hide: bannerHide,
    ledgerGoldDuringBanner: hero.gold,
  };

  // ── 9. 快照与清理 ──
  const finalStats = engine.stats;
  const finalEngine: AdStateMetrics['final'] = {
    engineState: engine.state,
    adActive: engine.adActive,
    inputShielded: engine.inputShielded,
    audioMuted: engine.audioMuted,
    gameplayReported: engine.gameplayReported,
    pendingFrameRequests: platform.frame.pendingCount,
    stats: {
      frames: finalStats.frames,
      fixedSteps: finalStats.fixedSteps,
      timeMs: finalStats.timeMs,
      droppedFixedSteps: finalStats.droppedFixedSteps,
    },
  };
  const gameplayStateCalls = gameplayState.calls.map((call) => call.method);
  engine.dispose();
  const pendingAfterDispose = platform.frame.pendingCount;
  const engineStateAfterDispose = engine.state;

  const totals = adSessions.reduce((acc, session) => ({
    framesBeforeAd: acc.framesBeforeAd + session.framesBeforeAd,
    framesDuringAd: acc.framesDuringAd + session.framesDuringAd,
    framesAfterAd: acc.framesAfterAd + session.framesAfterAd,
    fixedStepsBeforeAd: acc.fixedStepsBeforeAd + session.fixedStepsBeforeAd,
    fixedStepsDuringAd: acc.fixedStepsDuringAd + session.fixedStepsDuringAd,
    fixedStepsAfterAd: acc.fixedStepsAfterAd + session.fixedStepsAfterAd,
    renderCallsBeforeAd: acc.renderCallsBeforeAd + session.renderCallsBeforeAd,
    renderCallsDuringAd: acc.renderCallsDuringAd + session.renderCallsDuringAd,
    renderCallsAfterAd: acc.renderCallsAfterAd + session.renderCallsAfterAd,
  }), emptyTotals());

  const adState: AdStateMetrics = {
    sessions: adSessions,
    ...totals,
    adActiveSequence: globalAdActiveSequence,
    inputShieldedSequence: globalInputShieldedSequence,
    audioMutedSequence: globalAudioMutedSequence,
    inputShieldCalls,
    audioMuteCalls,
    adStateChangedEvents,
    final: finalEngine,
  };

  const mockService: MockServiceSummary = {
    implementation: 'MockAdsService',
    capabilities: service.caps,
    listedPlacementIds: service.listPlacements().map((placement) => placement.id),
    callCount: service.calls.length,
    calls: service.calls,
  };

  const rewardLedger: RewardLedgerView = {
    balanceStart: goldStart,
    afterViewed,
    afterDuplicate,
    afterDismissed,
    afterNotShown,
    afterServerVerificationBlocked,
    afterInterstitialViewed,
    afterError,
    afterSecondViewed,
    afterSecondDuplicate,
    afterMinIntervalBlocked,
    afterMaxPerSessionBlocked,
    frequencyBlocked,
    balanceFinal: hero.gold,
    reviveTokensStart,
    reviveTokensAfterViewed,
    reviveTokensAfterSecondViewed,
    reviveTokensFinal: reviveTokens,
    grantedRewardKinds: [...grantedKinds],
    grantedRewardCount: grantedKinds.length,
  };

  // ── 10. 验收断言（任何一条不成立都让示例以退出码 1 失败，不输出假通过） ──
  const checks: Record<string, boolean> = {};
  const declaredIds = adsConfig.placements.map((placement) => placement.id);
  const declaredIdSet = new Set(declaredIds);
  const listedIds = mockService.listedPlacementIds;
  const outcomeIds = outcomes.map((outcome) => outcome.placementId);
  const outcomeCounts = { viewed: 0, dismissed: 0, not_shown: 0, error: 0 };
  for (const outcome of outcomes) outcomeCounts[outcome.outcome] += 1;
  const viewedOutcomes = outcomes.filter((outcome) => outcome.outcome === 'viewed');
  const nonViewedOutcomes = outcomes.filter((outcome) => outcome.outcome !== 'viewed');
  const grantedEntries = rewardGrants.filter((entry) => entry.status === 'granted');
  const duplicateEntries = rewardGrants.filter((entry) => entry.status === 'duplicate');
  const blockedServerEntries = rewardGrants.filter(
    (entry) => entry.status === 'blocked-server-verification',
  );
  const deniedFrequency = frequencyChecks.filter((entry) => !entry.allowed);
  const postViewChecks = frequencyChecks.filter((entry) => entry.phase === 'post-view');
  const serverBlockedOutcomes = outcomes.filter(
    (outcome) => outcome.rewardBlocked?.reason === 'server-verification-required',
  );
  const shopGoldStats = guard.getStats(shopGoldPack.id);
  const showCallCount = service.calls.filter(
    (call) => call.method === 'showRewarded' || call.method === 'showInterstitial',
  ).length;
  const bannerShowCalls = service.calls.filter((call) => call.method === 'showBanner').length;
  const bannerHideCalls = service.calls.filter((call) => call.method === 'hideBanner').length;
  const expectedSequence = [false, true, true, true, false, false];

  checks['adsConfigValidated'] = true;
  checks['placementsFromConfig'] =
    outcomeIds.every((id) => declaredIdSet.has(id)) &&
    adSessions.every((session) => declaredIdSet.has(session.placementId)) &&
    arraysEqual(listedIds, declaredIds);

  checks['outcomesFollowScript'] =
    arraysEqual(outcomes.map((outcome) => outcome.outcome), [
      'viewed',
      'dismissed',
      'not_shown',
      'error',
      'viewed',
      'viewed',
      'viewed',
    ]) &&
    arraysEqual(outcomeIds, [
      battleRevive.id,
      battleRevive.id,
      betweenWaves.id,
      shopGoldPack.id,
      shopGoldPack.id,
      betweenWaves.id,
      battleRevive.id,
    ]) &&
    arraysEqual(adSessions.map((session) => session.placementId), outcomeIds);

  checks['allFourOutcomesObserved'] =
    outcomeCounts.viewed > 0 &&
    outcomeCounts.dismissed > 0 &&
    outcomeCounts.not_shown > 0 &&
    outcomeCounts.error > 0 &&
    new Set(outcomes.map((outcome) => outcome.outcome)).size === 4;

  checks['viewedRewardsMatchPolicy'] =
    viewedOutcomes.every((outcome) => {
      const placement = placementMap.get(outcome.placementId);
      if (placement === undefined) return false;
      if (placement.type === 'interstitial') {
        return (
          placement.reward === undefined &&
          outcome.rewardPolicy === undefined &&
          outcome.rewardGrant === undefined &&
          outcome.rewardApplied === undefined
        );
      }
      if (placement.type !== 'rewarded' || placement.reward === undefined) return false;
      if (outcome.rewardPolicy !== placement.reward.grant.policy) return false;
      if (placement.reward.grant.policy === 'client-acknowledged') {
        return outcome.rewardVerification === 'client-only';
      }
      return outcome.rewardVerification === 'server-required' || outcome.rewardVerification === 'server-verified';
    }) &&
    nonViewedOutcomes.every(
      (outcome) =>
        outcome.rewardVerification === undefined &&
        outcome.rewardGrant === undefined &&
        outcome.rewardApplied === undefined &&
        outcome.duplicateGrant === undefined,
    );

  checks['adLoopSuspended'] =
    totals.framesDuringAd === 0 &&
    totals.fixedStepsDuringAd === 0 &&
    totals.renderCallsDuringAd === 0 &&
    adSessions.every(
      (session) =>
        session.framesDuringAd === 0 &&
        session.fixedStepsDuringAd === 0 &&
        session.renderCallsDuringAd === 0 &&
        session.pendingFrameRequestsWhileAd === 0,
    );

  checks['adLoopResumed'] =
    totals.framesAfterAd > 0 &&
    totals.fixedStepsAfterAd > 0 &&
    totals.renderCallsAfterAd > 0 &&
    adSessions.every(
      (session) =>
        session.framesAfterAd === POST_AD_FRAMES &&
        session.fixedStepsAfterAd > 0 &&
        session.renderCallsAfterAd === POST_AD_FRAMES &&
        session.pendingFrameRequestAfterExit === 1,
    );

  checks['adStateSequences'] =
    adSessions.length === 7 &&
    globalAdActiveSequence.includes(true) &&
    globalAdActiveSequence.includes(false) &&
    globalInputShieldedSequence.includes(true) &&
    globalInputShieldedSequence.includes(false) &&
    globalAudioMutedSequence.includes(true) &&
    globalAudioMutedSequence.includes(false) &&
    adSessions.every(
      (session) =>
        arraysEqual(session.adActiveSequence, expectedSequence) &&
        arraysEqual(session.inputShieldedSequence, expectedSequence) &&
        arraysEqual(session.audioMutedSequence, expectedSequence) &&
        session.engineStateBeforeAd === 'running' &&
        session.engineStateDuringAd === 'running' &&
        session.engineStateAfterExit === 'running',
    );

  checks['enterExitIdempotent'] =
    inputShieldCalls.length === adSessions.length * 2 &&
    audioMuteCalls.length === adSessions.length * 2 &&
    adStateChangedEvents.length === adSessions.length * 2 &&
    inputShieldCalls.every((value, index) => value === (index % 2 === 0)) &&
    audioMuteCalls.every((value, index) => value === (index % 2 === 0)) &&
    adStateChangedEvents.every(
      (event, index) => event.active === (index % 2 === 0) && event.previous === (index % 2 === 1),
    ) &&
    adSessions.every(
      (session) =>
        session.inputShieldCalls.length === 2 &&
        session.audioMuteCalls.length === 2 &&
        session.adStateChangedEvents.length === 2,
    );

  const expectedGameplayCalls: string[] = ['loadingStart', 'loadingStop', 'gameplayStart'];
  adSessions.forEach((_, index) => {
    expectedGameplayCalls.push('gameplayStop', 'gameplayStart');
    if (index === 0) expectedGameplayCalls.push('happyTime');
  });
  checks['gameplayStateSequence'] =
    arraysEqual(gameplayStateCalls, expectedGameplayCalls) &&
    gameplayStateCalls.every((call, index) => index === 0 || call !== gameplayStateCalls[index - 1]);

  checks['frequencyCapsEnforced'] =
    deniedFrequency.length === 2 &&
    deniedFrequency.some((entry) => entry.cap === 'minIntervalMs') &&
    deniedFrequency.some((entry) => entry.cap === 'maxPerSession') &&
    deniedFrequency.every((entry) => entry.reason === 'frequency-capped' && entry.recorded === false) &&
    postViewChecks.length === viewedOutcomes.length &&
    postViewChecks.every((entry) => entry.allowed && entry.recorded) &&
    showCallCount === outcomes.length;

  checks['idempotentRewardGrant'] =
    grantedEntries.length === 2 &&
    duplicateEntries.length === 2 &&
    grantedEntries.every(
      (entry) =>
        entry.status === 'granted' &&
        entry.first === true &&
        entry.rewardKind === 'revive' &&
        entry.tokenSource === 'reward-guard-issueToken',
    ) &&
    duplicateEntries.every(
      (entry) =>
        entry.first === false &&
        entry.payloadMatched === true &&
        entry.tokenSource === 'reward-guard-issueToken',
    ) &&
    outcomes.filter((outcome) => outcome.duplicateGrant !== undefined).length === 2 &&
    outcomes
      .filter((outcome) => outcome.duplicateGrant !== undefined)
      .every(
        (outcome) =>
          outcome.duplicateGrant?.status === 'duplicate' &&
          outcome.duplicateGrant.first === false &&
          outcome.duplicateGrant.payloadMatched === true &&
          outcome.ledgerGoldAfterFirstGrant === outcome.ledgerGoldAfter &&
          outcome.rewardApplied?.goldAfter === outcome.ledgerGoldAfterFirstGrant,
      ) &&
    afterViewed === goldStart + 100 &&
    afterDuplicate === afterViewed &&
    afterSecondViewed === goldStart + 200 &&
    afterSecondDuplicate === afterSecondViewed &&
    hero.gold === goldStart + 200 &&
    reviveTokensAfterViewed === 1 &&
    reviveTokensAfterSecondViewed === 2 &&
    reviveTokens === 2 &&
    grantedKinds.length === 2 &&
    grantedKinds.every((kind) => kind === 'revive');

  checks['serverVerificationBlocked'] =
    serverBlockedOutcomes.length === 1 &&
    blockedServerEntries.length === 1 &&
    serverBlockedOutcomes[0]?.rewardBlocked?.errorCode === 'CAPABILITY_UNAVAILABLE' &&
    serverBlockedOutcomes[0]?.placementId === shopGoldPack.id &&
    serverBlockedOutcomes[0]?.rewardVerification === 'server-required' &&
    serverBlockedOutcomes[0]?.rewardPolicy === 'server-verification-required' &&
    serverBlockedOutcomes[0]?.rewardApplied === undefined &&
    serverBlockedOutcomes[0]?.rewardGrant === undefined &&
    serverBlockedOutcomes[0]?.ledgerGoldAfter === serverBlockedOutcomes[0]?.ledgerGoldBefore &&
    serverBlockedOutcomes[0]?.ledgerGoldAfter === afterError &&
    shopGoldStats.grantedTokens === 0 &&
    afterServerVerificationBlocked === afterViewed &&
    blockedServerEntries[0]?.tokenSource === 'mock-reward-token' &&
    blockedServerEntries[0]?.verification === 'server-required';

  checks['nonViewedOutcomesNeverReward'] =
    nonViewedOutcomes.length === 3 &&
    afterDismissed === afterViewed &&
    afterNotShown === afterViewed &&
    afterError === afterViewed &&
    afterInterstitialViewed === afterViewed &&
    outcomes.find((outcome) => outcome.outcome === 'dismissed')?.platformCode === 1002 &&
    outcomes.find((outcome) => outcome.outcome === 'not_shown')?.reason === 'no-fill' &&
    outcomes.find((outcome) => outcome.outcome === 'error')?.errorCode === 'AD_NOT_READY' &&
    outcomes.find((outcome) => outcome.outcome === 'error')?.platformCode === 1004;

  checks['frequencyBlockedNeverReward'] =
    afterMinIntervalBlocked === afterViewed &&
    afterMaxPerSessionBlocked === afterSecondViewed &&
    frequencyBlocked === afterSecondViewed &&
    deniedFrequency.every((entry) => entry.recorded === false) &&
    showCallCount === outcomes.length;

  checks['bannerFlowHandled'] =
    banner.placementType === 'banner' &&
    banner.show.ok &&
    banner.show.handleId === 'mock-banner-1' &&
    banner.hide.ok &&
    banner.ledgerGoldDuringBanner === hero.gold &&
    bannerShowCalls === 1 &&
    bannerHideCalls === 1;

  checks['mockCapabilitiesHonest'] =
    service.caps.rewarded.status === 'available' &&
    service.caps.interstitial.status === 'available' &&
    service.caps.banner.status === 'available' &&
    service.caps.serverVerifiedReward.status === 'unavailable';

  checks['rpgLedgerIntegrated'] =
    hero.id === 'hero' &&
    goldStart === 10 &&
    hero.gold === 210 &&
    reviveTokensStart === 0 &&
    reviveTokens === 2;

  checks['engineRestoredAfterAds'] =
    finalEngine.engineState === 'running' &&
    finalEngine.adActive === false &&
    finalEngine.inputShielded === false &&
    finalEngine.audioMuted === false &&
    finalEngine.gameplayReported === true &&
    finalEngine.pendingFrameRequests === 1;

  checks['disposeCleanup'] = pendingAfterDispose === 0 && engineStateAfterDispose === 'stopped';

  const failedChecks = Object.entries(checks)
    .filter(([, value]) => !value)
    .map(([key]) => key);
  if (failedChecks.length > 0) {
    throw new Error(`场景自检失败：${failedChecks.join(', ')}`);
  }

  const checksPassed = Object.values(checks).filter((value) => value).length;
  const checksTotal = Object.keys(checks).length;

  return {
    scenario: 'commercial-headless',
    evidenceLevel: 1,
    evidenceNote:
      'Headless level 1: MockAdsService + fake frame scheduling + VirtualClock; not a real ad SDK, real channel, server, UI, audio, or device',
    adsConfig: {
      source: ADS_SOURCE_LABEL,
      version: adsConfig.version,
      count: adsConfig.placements.length,
      placements: adsConfig.placements,
    },
    mockService,
    outcomes,
    frequencyChecks,
    rewardGrants,
    adState,
    gameplayStateCalls,
    rewardLedger,
    banner,
    rpgCharacter: {
      source: 'createWuxiaSampleDefs + createCharacter + changeGold',
      id: hero.id,
      goldStart,
      goldFinal: hero.gold,
      reviveTokensStart,
      reviveTokensFinal: reviveTokens,
    },
    checks,
    summary: {
      adFlows: adSessions.length,
      outcomes: {
        viewed: outcomeCounts.viewed,
        dismissed: outcomeCounts.dismissed,
        notShown: outcomeCounts.not_shown,
        error: outcomeCounts.error,
      },
      frequencyChecks: frequencyChecks.length,
      frequencyDenied: deniedFrequency.length,
      grantsGranted: grantedEntries.length,
      grantsDuplicate: duplicateEntries.length,
      serverVerificationBlocked: blockedServerEntries.length,
      goldStart,
      goldFinal: hero.gold,
      reviveTokensFinal: reviveTokens,
      framesBeforeAd: totals.framesBeforeAd,
      framesDuringAd: totals.framesDuringAd,
      framesAfterAd: totals.framesAfterAd,
      fixedStepsDuringAd: totals.fixedStepsDuringAd,
      renderCallsDuringAd: totals.renderCallsDuringAd,
      checksPassed,
      checksTotal,
    },
  };
}

export function parseExampleArgs(argv: readonly string[]): CommercialExampleArgs {
  let json = false;
  let help = false;
  for (const arg of argv) {
    if (arg === '--json') {
      json = true;
    } else if (arg === '--help' || arg === '-h') {
      help = true;
    } else {
      throw new Error(`unknown option: ${arg}`);
    }
  }
  return { json, help };
}

export function formatSummary(result: CommercialScenarioResult): string {
  const lines: string[] = [];
  lines.push('Commercial Headless Scenario (evidence level 1)');
  lines.push(
    `ads config: ${result.adsConfig.source} version=${result.adsConfig.version} placements=${result.adsConfig.count} [${result.adsConfig.placements
      .map((placement) => `${placement.id}:${placement.type}`)
      .join(', ')}]`,
  );
  lines.push(
    `outcomes (${result.outcomes.length}): viewed=${result.summary.outcomes.viewed} dismissed=${result.summary.outcomes.dismissed} notShown=${result.summary.outcomes.notShown} error=${result.summary.outcomes.error}`,
  );
  for (const outcome of result.outcomes) {
    let detail = '';
    if (outcome.outcome === 'not_shown') {
      detail = `reason=${outcome.reason ?? 'unknown'}`;
    } else if (outcome.outcome === 'error') {
      detail = `errorCode=${outcome.errorCode ?? 'unknown'}${
        outcome.platformCode === undefined ? '' : ` platformCode=${String(outcome.platformCode)}`
      }`;
    } else if (outcome.rewardVerification !== undefined) {
      detail = `verification=${outcome.rewardVerification}${
        outcome.rewardPolicy === undefined ? '' : ` policy=${outcome.rewardPolicy}`
      }`;
    }
    let reward = '';
    if (outcome.rewardApplied !== undefined) {
      reward = ` reward=${outcome.rewardApplied.rewardKind}(+${outcome.rewardApplied.goldDelta} gold)`;
    } else if (outcome.rewardBlocked !== undefined) {
      reward = ` blocked=${outcome.rewardBlocked.reason}${
        outcome.rewardBlocked.errorCode === undefined ? '' : `(${outcome.rewardBlocked.errorCode})`
      }`;
    }
    const duplicate = outcome.duplicateGrant === undefined ? '' : ` duplicate=${outcome.duplicateGrant.status}`;
    lines.push(
      `  #${outcome.seq} ${outcome.placementId} (${outcome.placementType}) ${outcome.outcome}${
        detail === '' ? '' : ` ${detail}`
      }${reward}${duplicate} gold=${outcome.ledgerGoldBefore}->${outcome.ledgerGoldAfter}`,
    );
  }
  lines.push(
    `ad state: sessions=${result.adState.sessions.length} framesBeforeAd=${result.adState.framesBeforeAd} framesDuringAd=${result.adState.framesDuringAd} framesAfterAd=${result.adState.framesAfterAd} fixedStepsDuringAd=${result.adState.fixedStepsDuringAd} renderCallsDuringAd=${result.adState.renderCallsDuringAd}`,
  );
  lines.push(
    `frequency: checks=${result.frequencyChecks.length} denied=${result.summary.frequencyDenied} [${result.frequencyChecks
      .map(
        (entry) =>
          `${entry.phase}:${entry.placementId}:${entry.allowed ? 'allowed' : (entry.cap ?? entry.reason ?? 'denied')}`,
      )
      .join(', ')}]`,
  );
  lines.push(`gameplay state: ${result.gameplayStateCalls.join(' -> ')}`);
  lines.push(
    `reward ledger: start=${result.rewardLedger.balanceStart} afterViewed=${result.rewardLedger.afterViewed} afterDuplicate=${result.rewardLedger.afterDuplicate} afterDismissed=${result.rewardLedger.afterDismissed} afterNotShown=${result.rewardLedger.afterNotShown} afterError=${result.rewardLedger.afterError} afterSecondViewed=${result.rewardLedger.afterSecondViewed} frequencyBlocked=${result.rewardLedger.frequencyBlocked} final=${result.rewardLedger.balanceFinal} reviveTokens=${result.rewardLedger.reviveTokensFinal}`,
  );
  lines.push(
    `banner: ${result.banner.placementId} show=${result.banner.show.ok} handle=${result.banner.show.handleId ?? 'none'} hide=${result.banner.hide.ok}`,
  );
  lines.push(`checks: ${result.summary.checksPassed}/${result.summary.checksTotal} passed`);
  return lines.join('\n');
}

export const HELP_TEXT = [
  'Commercial Headless Scenario (P4 vertical slice)',
  '',
  'Usage:',
  '  bun run examples/commercial-headless/main.ts [--json] [--help]',
  '',
  'Options:',
  '  --json   Print deterministic structured JSON to stdout',
  '  --help   Show this help text',
].join('\n');

if (import.meta.main) {
  try {
    const args = parseExampleArgs(process.argv.slice(2));
    if (args.help) {
      console.log(HELP_TEXT);
    } else {
      const result = await runScenario();
      if (args.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(formatSummary(result));
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`commercial-headless failed: ${message}`);
    process.exitCode = 1;
  }
}
