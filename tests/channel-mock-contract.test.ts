/**
 * `@ventogame/channel-mock` 运行渠道同组广告契约测试套件（正例）。
 *
 * 共享契约套件来自 `@ventogame/channel-contract`（`packages/channel-contract/src/index.ts`）。
 * 配置样本来自 `services/ads.json` 形状，并通过 agent-sdk 的 `parseAdsConfig`
 * （`specs/ads.schema.json` + 跨字段规则）实际解析，确保 Mock 渠道与项目声明数据同源。
 */

import { describe, expect, test } from 'bun:test';
import { fileURLToPath } from 'node:url';

import { parseAdsConfig, ADS_SCHEMA_ID } from '../packages/agent-sdk/src/ads';
import { SchemaRegistry } from '../packages/agent-sdk/src/schema';
import {
  MockAdsService,
  createMockAdsService,
  type MockAdsConfig,
  type MockBannerScriptStep,
  type MockPreloadScriptStep,
  type MockShowScriptStep,
} from '../packages/channel-mock/src/index';
import {
  runAdsContractSuite,
  type AdsContractBannerStep,
  type AdsContractDriver,
  type AdsContractPreloadStep,
  type AdsContractShowStep,
} from '../packages/channel-contract/src/index';

const SPECS_DIR = fileURLToPath(new URL('../specs/', import.meta.url));

/** 有效 `services/ads.json` 样本（覆盖三类型、两种 grant 策略、frequencyCap）。 */
export const SAMPLE_ADS_JSON = JSON.stringify(
  {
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
  },
  null,
  2,
) + '\n';

const registry = await SchemaRegistry.load(SPECS_DIR);
const parsedSample = parseAdsConfig(registry, SAMPLE_ADS_JSON);
if (!parsedSample.ok) {
  throw new Error(`样本 services/ads.json 无法通过 ads Schema：${JSON.stringify(parsedSample.errors)}`);
}
const ADS_CONFIG = parsedSample.value;

function toMockShowStep(step: AdsContractShowStep): MockShowScriptStep {
  switch (step.outcome) {
    case 'viewed':
      return {
        outcome: 'viewed',
        ...(step.token === undefined ? {} : { token: step.token }),
        ...(step.receipt === undefined ? {} : { receipt: step.receipt }),
        ...(step.platformCode === undefined ? {} : { platformCode: step.platformCode }),
        ...(step.platformMessage === undefined ? {} : { platformMessage: step.platformMessage }),
      };
    case 'dismissed':
      return {
        outcome: 'dismissed',
        ...(step.platformCode === undefined ? {} : { platformCode: step.platformCode }),
        ...(step.platformMessage === undefined ? {} : { platformMessage: step.platformMessage }),
      };
    case 'not_shown':
      return {
        outcome: 'not_shown',
        reason: step.reason,
        ...(step.platformCode === undefined ? {} : { platformCode: step.platformCode }),
        ...(step.platformMessage === undefined ? {} : { platformMessage: step.platformMessage }),
      };
    case 'error':
      return {
        outcome: 'error',
        error: {
          code: step.code,
          ...(step.message === undefined ? {} : { message: step.message }),
          ...(step.hint === undefined ? {} : { hint: step.hint }),
          ...(step.platformCode === undefined ? {} : { platformCode: step.platformCode }),
          ...(step.platformMessage === undefined ? {} : { platformMessage: step.platformMessage }),
        },
        ...(step.platformCode === undefined ? {} : { platformCode: step.platformCode }),
        ...(step.platformMessage === undefined ? {} : { platformMessage: step.platformMessage }),
      };
  }
}

function toMockPreloadStep(step: AdsContractPreloadStep): MockPreloadScriptStep {
  if (step.ok) {
    return { ok: true };
  }
  return {
    ok: false,
    error: {
      code: step.code,
      ...(step.message === undefined ? {} : { message: step.message }),
      ...(step.hint === undefined ? {} : { hint: step.hint }),
    },
  };
}

function toMockBannerStep(step: AdsContractBannerStep): MockBannerScriptStep {
  if (step.ok) {
    return { ok: true, ...(step.handleId === undefined ? {} : { handleId: step.handleId }) };
  }
  return {
    ok: false,
    error: {
      code: step.code,
      ...(step.message === undefined ? {} : { message: step.message }),
      ...(step.hint === undefined ? {} : { hint: step.hint }),
    },
  };
}

function createMockDriver(): AdsContractDriver {
  return {
    scriptShow: (service, placementId, step) => {
      (service as MockAdsService).enqueueResult(placementId, toMockShowStep(step));
    },
    scriptPreload: (service, placementId, step) => {
      (service as MockAdsService).enqueuePreload(placementId, toMockPreloadStep(step));
    },
    scriptBanner: (service, placementId, step) => {
      (service as MockAdsService).enqueueBannerResult(placementId, toMockBannerStep(step));
    },
    setReady: (service, placementId, ready) => {
      (service as MockAdsService).setPlacementReady(placementId, ready);
    },
    getShowCount: (service, placementId) =>
      (service as MockAdsService).history.filter(
        (call) =>
          call.placementId === placementId &&
          call.shown &&
          (call.method === 'showRewarded' || call.method === 'showInterstitial'),
      ).length,
  };
}

describe('services/ads.json 契约样本', () => {
  test('样本通过 ads Schema 解析，并与 platform-services 声明形状一致', () => {
    expect(ADS_CONFIG.version).toBe(1);
    expect(ADS_CONFIG.placements.map((placement) => placement.id)).toEqual([
      'battle.revive',
      'shop-bonus',
      'stage-clear-interstitial',
      'lobby-banner',
    ]);
    expect(registry.has(ADS_SCHEMA_ID)).toBe(true);
  });
});

const baseConfig: MockAdsConfig = ADS_CONFIG;

runAdsContractSuite({
  describeName: 'channel-mock 契约（默认能力：rewarded/interstitial/banner 可用，serverVerifiedReward 不可用）',
  config: baseConfig,
  createService: () => createMockAdsService({ config: baseConfig }),
  driver: createMockDriver(),
});

runAdsContractSuite({
  describeName: 'channel-mock 契约（禁用 banner；启用 server-verified 模拟与 confirm UI 能力）',
  config: baseConfig,
  createService: () =>
    createMockAdsService({
      config: baseConfig,
      caps: { banner: false, serverVerifiedReward: true, rewardConfirmUi: true },
    }),
  driver: createMockDriver(),
});
