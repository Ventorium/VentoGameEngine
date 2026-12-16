/**
 * platform-services 类型层测试。
 *
 * 本切片**没有任何运行时实现**（ADR-0013），所以测试分两类：
 *
 * 1. **类型层断言**：写在 `typeLevelAssertions()` 里，由 `bun run typecheck` 强制。
 *    该函数**永不调用**——`@ts-expect-error` 只是给 tsc 看的，运行时不需要执行。
 *    （`bun test` 不做类型检查，所以这些断言的真正守门人是 typecheck。）
 * 2. **少量运行时断言**：导出符号存在性、**不存在任何实现工厂 / 默认实现**、
 *    错误码常量表内容、源码中不出现渠道名。
 */

import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import * as services from '../packages/platform-services/src/index';
import type {
  AdResult,
  AdsService,
  Capability,
  CommerceService,
  ComplianceService,
  ServiceErrorCode,
  ServiceRef,
  SocialService,
  UpdateService,
} from '../packages/platform-services/src/index';

// ─────────────────────────────────────────────────────────────
// 类型层断言（由 `bun run typecheck` 强制，运行时永不执行）
// ─────────────────────────────────────────────────────────────

declare const adResult: AdResult;
declare const ads: AdsService;
declare const commerce: CommerceService;
declare const compliance: ComplianceService;
declare const social: SocialService;
declare const update: UpdateService;
declare const adsRef: ServiceRef<AdsService>;

/**
 * 类型层负例 / 正例集合。**不要调用它**——它存在的唯一目的是让 tsc 检查这些行。
 *
 * 导出（而不是局部函数）是为了满足 `noUnusedLocals`。
 */
export function typeLevelAssertions(): void {
  // ── 红线 18：广告结果不得被压成 boolean ──
  // @ts-expect-error 广告四态结果不得被当作 boolean 使用
  const asBoolean: boolean = adResult;
  void asBoolean;

  // @ts-expect-error 四态结果上不存在"是否发放奖励"的布尔字段
  const rewardFlag: boolean = adResult.rewarded;
  void rewardFlag;

  // @ts-expect-error outcome 是四态字符串，不得与 boolean 比较
  const comparedWithBoolean: boolean = adResult.outcome === true;
  void comparedWithBoolean;

  // @ts-expect-error boolean 不是合法的广告结果
  const fromBoolean: AdResult = true;
  void fromBoolean;

  // ── 红线 18：not_shown 是一等结果，且必须带原因 ──
  const notShown: AdResult = { outcome: 'not_shown', placementId: 'revive', reason: 'no-fill' };
  void notShown;

  // @ts-expect-error not_shown 必须给出机器可读原因
  const missingReason: AdResult = { outcome: 'not_shown', placementId: 'revive' };
  void missingReason;

  // ── 红线 14：缺失能力不得有可用方法（未做能力检查即调用是类型错误）──
  // @ts-expect-error 未做能力检查直接调用可选的广告方法
  ads.showRewarded('revive');

  // ── 红线 20：渠道通用生命周期语义不属于广告服务 ──
  // @ts-expect-error gameplayStart 属于 gameplay-state 服务，不属于 AdsService
  ads.gameplayStart();
  // @ts-expect-error loadingStop 属于 gameplay-state 服务，不属于 AdsService
  ads.loadingStop();
  // @ts-expect-error happytime 属于 gameplay-state 服务，不属于 AdsService
  ads.happytime();

  // ── 红线 22：接口签名里不得出现渠道名 ──
  // @ts-expect-error 广告服务不接受渠道名参数
  ads.showRewarded?.('revive', { channel: 'poki' });

  // ── 红线 13：客户端不得判定可付费 / 实名 / 防沉迷 / 适龄 ──
  // @ts-expect-error 客户端不得判定可付费
  commerce.canPay();
  // @ts-expect-error 客户端不得判定实名 / 防沉迷 / 适龄
  compliance.isMinor();

  // ── 关系链数据不得假设主域可读 ──
  // @ts-expect-error SocialService 不提供主域关系链读取方法
  social.getFriends();

  // ── 不得暗示存在代码热更 ──
  // @ts-expect-error 不存在代码热更策略
  update.apply?.('hot');

  // ── 错误码必须是受控集合 ──
  // @ts-expect-error 未知错误码不得通过
  const unknownCode: ServiceErrorCode = 'AD_SHOWN';
  void unknownCode;

  // ── 未注入的服务不得被当成可用 ──
  // @ts-expect-error 未检查 provided 时不存在 service 字段（杜绝假装可用的空实现）
  adsRef.service;
}

// ─────────────────────────────────────────────────────────────
// 运行时断言
// ─────────────────────────────────────────────────────────────

/** 允许存在的运行时导出：常量表 + 纯类型守卫。 */
const ALLOWED_RUNTIME_EXPORTS = [
  'SERVICE_ERROR_CODES',
  'SERVICE_NAMES',
  'isCapabilityAvailable',
  'isServiceProvided',
];

/** 明确禁止出现的实现工厂 / 默认实现 / mock 名称。 */
const FORBIDDEN_EXPORTS = [
  'createAdsService',
  'createAccountService',
  'createCommerceService',
  'createUpdateService',
  'createRemoteAssetService',
  'createComplianceService',
  'createSocialService',
  'createAnalyticsService',
  'createGameplayStateService',
  'createPlatformServices',
  'createServiceRegistry',
  'defaultAdsService',
  'mockChannel',
  'MockAdsService',
  'NoopAdsService',
];

/** 源码中不得出现的渠道名 / 平台专有 API 形态（红线 1、22）。 */
const FORBIDDEN_SOURCE_PATTERNS: readonly { readonly label: string; readonly pattern: RegExp }[] = [
  {
    label: '渠道名',
    pattern:
      /\b(wechat|douyin|poki|crazygames|gamedistribution|yandex|playgama|adsense|admob|u8sdk|miracle|qtt|adgo)\b/i,
  },
  { label: '平台专有 API 形态', pattern: /\bwx\.|\btt\./ },
];

const SRC_DIR = join(import.meta.dir, '..', 'packages', 'platform-services', 'src');

describe('platform-services 导出面', () => {
  test('运行时导出只有常量表与纯类型守卫，没有任何实现', () => {
    expect(Object.keys(services).sort()).toEqual([...ALLOWED_RUNTIME_EXPORTS].sort());
  });

  test('不存在任何实现工厂 / 默认实现 / mock 导出', () => {
    for (const name of FORBIDDEN_EXPORTS) {
      expect(name in services).toBe(false);
    }
  });

  test('类型守卫是函数', () => {
    expect(typeof services.isCapabilityAvailable).toBe('function');
    expect(typeof services.isServiceProvided).toBe('function');
  });
});

describe('统一错误码常量表', () => {
  test('覆盖能力不可用 / 用户取消 / 平台拒绝 / 网络失败 / 需服务端校验 / 参数非法 / 平台原始错误透传', () => {
    const required: readonly ServiceErrorCode[] = [
      'CAPABILITY_UNAVAILABLE',
      'SERVICE_NOT_PROVIDED',
      'USER_CANCELLED',
      'PLATFORM_REJECTED',
      'NETWORK_FAILED',
      'SERVER_VERIFICATION_REQUIRED',
      'INVALID_ARGUMENT',
      'PLATFORM_ERROR',
    ];
    for (const code of required) {
      expect(services.SERVICE_ERROR_CODES).toContain(code);
    }
  });

  test('覆盖文档 §4 的服务错误码', () => {
    const documented: readonly ServiceErrorCode[] = [
      'CAPABILITY_UNAVAILABLE',
      'SERVICE_NOT_READY',
      'AD_NOT_READY',
      'AD_PLACEMENT_UNKNOWN',
      'AD_FREQUENCY_CAPPED',
      'AD_REWARD_UNVERIFIED',
      'CHANNEL_DISABLED',
      'AUTH_FAILED',
      'SESSION_EXPIRED',
      'PAY_FAILED',
      'ORDER_PENDING',
      'UPDATE_REQUIRED',
      'PACK_NOT_FOUND',
      'PACK_CHECKSUM_MISMATCH',
      'PACK_STORAGE_BUDGET_EXCEEDED',
      'CONSENT_REQUIRED',
    ];
    for (const code of documented) {
      expect(services.SERVICE_ERROR_CODES).toContain(code);
    }
  });

  test('没有重复项', () => {
    expect(new Set(services.SERVICE_ERROR_CODES).size).toBe(services.SERVICE_ERROR_CODES.length);
  });
});

describe('服务名常量表', () => {
  test('覆盖 ADR-0013 列出的全部服务', () => {
    expect([...services.SERVICE_NAMES]).toEqual([
      'account',
      'ads',
      'commerce',
      'update',
      'remote-assets',
      'compliance',
      'social',
      'analytics',
      'gameplay-state',
    ]);
  });
});

describe('Capability / ServiceRef 类型守卫', () => {
  test('isCapabilityAvailable 只在 status === available 时为 true', () => {
    const available: Capability = { status: 'available' };
    const unavailable: Capability = { status: 'unavailable', reason: 'NOT_SUPPORTED' };
    const degraded: Capability = { status: 'degraded', reason: 'NOT_SUPPORTED', fallback: 'skip' };
    const optIn: Capability = { status: 'opt-in', extension: 'channel.extensions.example' };

    expect(services.isCapabilityAvailable(available)).toBe(true);
    expect(services.isCapabilityAvailable(unavailable)).toBe(false);
    expect(services.isCapabilityAvailable(degraded)).toBe(false);
    expect(services.isCapabilityAvailable(optIn)).toBe(false);
  });

  test('isServiceProvided 区分已注入与未注入', () => {
    const absent: ServiceRef<AdsService> = { provided: false, reason: 'SERVICE_NOT_PROVIDED' };
    expect(services.isServiceProvided(absent)).toBe(false);
    // 未注入时没有 service 字段——不提供假装可用的空实现
    expect('service' in absent).toBe(false);
  });
});

describe('广告四态结果', () => {
  /** 穷尽式分支：四态缺一即编译失败（`never` 赋值）。 */
  function describeOutcome(result: AdResult): string {
    switch (result.outcome) {
      case 'viewed':
        return result.reward.verification;
      case 'dismissed':
        return 'dismissed';
      case 'not_shown':
        return result.reason;
      case 'error':
        return result.error.code;
      default: {
        const exhaustive: never = result;
        return exhaustive;
      }
    }
  }

  test('viewed / dismissed / not_shown / error 四态齐备且互不混淆', () => {
    expect(describeOutcome({ outcome: 'viewed', placementId: 'revive', reward: { verification: 'client-only', placementId: 'revive' } })).toBe(
      'client-only',
    );
    expect(describeOutcome({ outcome: 'dismissed', placementId: 'revive' })).toBe('dismissed');
    expect(describeOutcome({ outcome: 'not_shown', placementId: 'revive', reason: 'no-fill' })).toBe('no-fill');
    expect(
      describeOutcome({
        outcome: 'error',
        placementId: 'revive',
        error: { code: 'CAPABILITY_UNAVAILABLE', service: 'ads', message: 'no rewarded ads' },
      }),
    ).toBe('CAPABILITY_UNAVAILABLE');
  });
});

describe('源码约束（红线 1 / 22）', () => {
  test('接口源码中不出现渠道名与平台专有 API 形态', () => {
    const files = readdirSync(SRC_DIR).filter((name) => name.endsWith('.ts'));
    expect(files.length).toBeGreaterThan(0);

    for (const file of files) {
      const source = readFileSync(join(SRC_DIR, file), 'utf8');
      for (const { label, pattern } of FORBIDDEN_SOURCE_PATTERNS) {
        const match = pattern.exec(source);
        expect({ file, label, matched: match?.[0] ?? null }).toEqual({ file, label, matched: null });
      }
    }
  });
});
