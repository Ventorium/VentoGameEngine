/**
 * `@ventogame/channel-mock` Mock 渠道适配器专属测试：
 * - 构造期配置校验（未知类型 / 重复 id / reward 约束 / frequencyCap / 未知字段）；
 * - 能力如实 + 方法存在性；四态脚本化（viewed / dismissed / not_shown / error）；
 * - confirm 控制反转（declined / confirmed / throw / 非法返回值）；
 * - preload / not-ready、banner 句柄、历史记录、确定性；
 * - 最小 GameplayStateService 记录调用。
 */

import { describe, expect, test } from 'bun:test';

import {
  MockAdsService,
  MockChannelConfigError,
  MOCK_SERVICE_ERROR_CODES,
  createMockAdsService,
  createMockGameplayStateService,
  validateMockAdsConfig,
  validateMockAdsOptions,
  validateMockGameplayStateOptions,
  type MockAdsConfig,
  type MockAdsServiceOptions,
  type MockBannerScriptStep,
  type MockShowScriptStep,
} from '../packages/channel-mock/src/index';

function validConfig(): MockAdsConfig {
  return {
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
}

function makeService(overrides: Partial<MockAdsServiceOptions> = {}): MockAdsService {
  return createMockAdsService({ config: validConfig(), ...overrides });
}

function expectConfigIssue(config: unknown, pathFragment: string, messageFragment?: string): void {
  const issues = validateMockAdsConfig(config);
  expect(issues.length).toBeGreaterThan(0);
  const match = issues.find(
    (issue) =>
      issue.path.includes(pathFragment) &&
      (messageFragment === undefined || issue.message.includes(messageFragment)),
  );
  expect(match).toBeDefined();
  expect(() => new MockAdsService({ config: config as MockAdsConfig })).toThrow(MockChannelConfigError);
}

describe('构造期配置校验（明确失败，不静默）', () => {
  test('有效配置通过校验', () => {
    expect(validateMockAdsConfig(validConfig())).toEqual([]);
    expect(validateMockAdsOptions({ config: validConfig() })).toEqual([]);
    expect(
      validateMockAdsOptions({
        config: validConfig(),
        script: {
          show: {
            'battle.revive': [
              { outcome: 'viewed', token: 't', receipt: 'r', platformCode: 1 },
              { outcome: 'not_shown', reason: 'no-fill' },
              { outcome: 'error', error: { code: 'AD_NOT_READY', message: 'm', hint: 'h' } },
            ],
          },
          preload: { 'battle.revive': [{ ok: false, error: { code: 'AD_NOT_READY' } }] },
          banner: { 'lobby-banner': [{ ok: true, handleId: 'h' }, { ok: false, error: { code: 'AD_NOT_READY' } }] },
          defaultShow: { outcome: 'dismissed' },
          initiallyNotReady: ['shop-bonus'],
        },
      }),
    ).toEqual([]);
  });

  test('根结构 / 版本 / 未知字段', () => {
    expectConfigIssue(null, '');
    expectConfigIssue({ version: 1 }, '/placements');
    expectConfigIssue({ version: 1, placements: 'nope' }, '/placements');
    expectConfigIssue({ version: 2, placements: [] }, '/version');
    expectConfigIssue({ version: 1, placements: [], extra: 1 }, '/extra');
  });

  test('未知类型 / 空 id / 非法 id / 缺失 trigger / 重复 id', () => {
    expectConfigIssue(
      { version: 1, placements: [{ id: 'ok', type: 'video', trigger: 't' }] },
      '/placements/0/type',
    );
    expectConfigIssue(
      { version: 1, placements: [{ id: '', type: 'banner', trigger: 't' }] },
      '/placements/0/id',
    );
    expectConfigIssue(
      { version: 1, placements: [{ id: 'Bad.Id', type: 'banner', trigger: 't' }] },
      '/placements/0/id',
    );
    expectConfigIssue(
      { version: 1, placements: [{ id: 'ok', type: 'banner', trigger: '' }] },
      '/placements/0/trigger',
    );
    expectConfigIssue(
      { version: 1, placements: [{ id: 'ok', type: 'banner', trigger: 't', surprise: 1 }] },
      '/placements/0/surprise',
    );
    const duplicateIssues = validateMockAdsConfig({
      version: 1,
      placements: [
        { id: 'dup', type: 'interstitial', trigger: 'a' },
        { id: 'dup', type: 'banner', trigger: 'b' },
      ],
    });
    const duplicate = duplicateIssues.find((issue) => issue.path === '/placements/1/id');
    expect(duplicate?.message).toContain('重复');
    expect(duplicate?.message).toContain('/placements/0');
  });

  test('reward 约束：rewarded 必填、非 rewarded 禁止、grant 形状与策略', () => {
    expectConfigIssue(
      { version: 1, placements: [{ id: 'r', type: 'rewarded', trigger: 't' }] },
      '/placements/0/reward',
      'rewarded',
    );
    expectConfigIssue(
      {
        version: 1,
        placements: [
          { id: 'i', type: 'interstitial', trigger: 't', reward: { kind: 'k', grant: { policy: 'client-acknowledged' } } },
        ],
      },
      '/placements/0/reward',
      'interstitial',
    );
    expectConfigIssue(
      {
        version: 1,
        placements: [{ id: 'b', type: 'banner', trigger: 't', reward: { kind: 'k', grant: { policy: 'client-acknowledged' } } }],
      },
      '/placements/0/reward',
      'banner',
    );
    expectConfigIssue(
      { version: 1, placements: [{ id: 'r', type: 'rewarded', trigger: 't', reward: { kind: '', grant: { policy: 'client-acknowledged' } } }] },
      '/placements/0/reward/kind',
    );
    expectConfigIssue(
      { version: 1, placements: [{ id: 'r', type: 'rewarded', trigger: 't', reward: { kind: 'k' } }] },
      '/placements/0/reward/grant',
    );
    expectConfigIssue(
      { version: 1, placements: [{ id: 'r', type: 'rewarded', trigger: 't', reward: { kind: 'k', grant: { policy: 'nope' } } }] },
      '/placements/0/reward/grant/policy',
    );
    expectConfigIssue(
      { version: 1, placements: [{ id: 'r', type: 'rewarded', trigger: 't', reward: { kind: 'k', grant: { policy: 'client-acknowledged', extra: 1 } } }] },
      '/placements/0/reward/grant/extra',
    );
  });

  test('frequencyCap：非负整数、至少一个字段、未知字段拒绝', () => {
    expectConfigIssue(
      { version: 1, placements: [{ id: 'p', type: 'interstitial', trigger: 't', frequencyCap: {} }] },
      '/placements/0/frequencyCap',
      '至少',
    );
    expectConfigIssue(
      { version: 1, placements: [{ id: 'p', type: 'interstitial', trigger: 't', frequencyCap: { maxPerDay: -1 } }] },
      '/placements/0/frequencyCap/maxPerDay',
    );
    expectConfigIssue(
      { version: 1, placements: [{ id: 'p', type: 'interstitial', trigger: 't', frequencyCap: { minIntervalMs: 1.5 } }] },
      '/placements/0/frequencyCap/minIntervalMs',
    );
    expectConfigIssue(
      { version: 1, placements: [{ id: 'p', type: 'interstitial', trigger: 't', frequencyCap: { maxPerDay: 0, extra: 1 } }] },
      '/placements/0/frequencyCap/extra',
    );
    expect(
      validateMockAdsConfig({
        version: 1,
        placements: [{ id: 'p', type: 'interstitial', trigger: 't', frequencyCap: { maxPerSession: 0, maxPerDay: 1 } }],
      }),
    ).toEqual([]);
  });

  test('options 校验：caps / script / generators / 未知字段', () => {
    const invalidOptions: unknown[] = [
      null,
      { config: validConfig(), caps: { banner: 'nope' } },
      { config: validConfig(), caps: { unknown: true } },
      { config: validConfig(), caps: { rewarded: { status: 'wrong' } } },
      { config: validConfig(), caps: { rewarded: { status: 'unavailable', reason: 'NOPE' } } },
      { config: validConfig(), caps: { rewarded: { status: 'degraded', reason: 'NOT_SUPPORTED' } } },
      { config: validConfig(), caps: { rewarded: { status: 'opt-in' } } },
      { config: validConfig(), script: { show: { unknown: [{ outcome: 'viewed' }] } } },
      { config: validConfig(), script: { show: { 'battle.revive': 'nope' } } },
      { config: validConfig(), script: { show: { 'battle.revive': [{ outcome: 'weird' }] } } },
      { config: validConfig(), script: { show: { 'battle.revive': [{ outcome: 'not_shown', reason: 'bogus' }] } } },
      { config: validConfig(), script: { show: { 'battle.revive': [{ outcome: 'error', error: { code: 'AD_LOAD_FAILED' } }] } } },
      { config: validConfig(), script: { show: { 'battle.revive': [{ outcome: 'viewed', platformCode: {} }] } } },
      { config: validConfig(), script: { preload: { 'battle.revive': [{ ok: false, error: { code: 'NOPE' } }] } } },
      { config: validConfig(), script: { banner: { 'lobby-banner': [{ ok: true, handleId: '' }] } } },
      { config: validConfig(), defaultResult: { outcome: 'viewed', token: 9 } },
      { config: validConfig(), script: { unknownKey: 1 } },
      { config: validConfig(), script: { initiallyNotReady: ['missing'] } },
      { config: validConfig(), defaultResult: { outcome: 'weird' } },
      { config: validConfig(), tokenGenerator: 'nope' },
      { config: validConfig(), bannerIdGenerator: 1 },
      { config: validConfig(), extraOption: true },
    ];
    for (const options of invalidOptions) {
      expect(validateMockAdsOptions(options).length).toBeGreaterThan(0);
      expect(() => new MockAdsService(options as MockAdsServiceOptions)).toThrow(MockChannelConfigError);
    }
    const error = (() => {
      try {
        new MockAdsService({ config: validConfig(), tokenGenerator: 'nope' as unknown as () => string });
      } catch (caught) {
        return caught;
      }
      return undefined;
    })();
    expect(error).toBeInstanceOf(MockChannelConfigError);
    expect((error as MockChannelConfigError).code).toBe('INVALID_ARGUMENT');
    expect((error as MockChannelConfigError).issues.some((issue) => issue.path === '/tokenGenerator')).toBe(true);
  });
});

describe('能力如实与方法存在性', () => {
  test('默认能力：三种广告类型可用；serverVerifiedReward / rewardConfirmUi 默认不可用', () => {
    const service = makeService();
    expect(service.caps.rewarded).toEqual({ status: 'available' });
    expect(service.caps.interstitial).toEqual({ status: 'available' });
    expect(service.caps.banner).toEqual({ status: 'available' });
    expect(service.caps.serverVerifiedReward.status).toBe('unavailable');
    if (service.caps.serverVerifiedReward.status === 'unavailable') {
      expect(service.caps.serverVerifiedReward.reason).toBe('REQUIRES_SERVER');
    }
    expect(service.caps.rewardConfirmUi.status).toBe('unavailable');
    expect(typeof service.showRewarded).toBe('function');
    expect(typeof service.showInterstitial).toBe('function');
    expect(typeof service.showBanner).toBe('function');
    expect(typeof service.hideBanner).toBe('function');
    expect(typeof service.preload).toBe('function');
  });

  test('覆写禁用能力时对应方法必须不存在（JS 可测）', () => {
    const noRewarded = makeService({ caps: { rewarded: false } });
    expect(noRewarded.caps.rewarded).toEqual({ status: 'unavailable', reason: 'NOT_SUPPORTED' });
    expect(noRewarded.showRewarded).toBeUndefined();
    expect('showRewarded' in noRewarded).toBe(false);
    expect(typeof noRewarded.showInterstitial).toBe('function');
    expect(typeof noRewarded.showBanner).toBe('function');
    expect(typeof noRewarded.preload).toBe('function');

    const noBanner = makeService({ caps: { banner: false } });
    expect(noBanner.showBanner).toBeUndefined();
    expect(noBanner.hideBanner).toBeUndefined();
    expect(noBanner.caps.banner).toEqual({ status: 'unavailable', reason: 'NOT_SUPPORTED' });

    const none = makeService({ caps: { rewarded: false, interstitial: false, banner: false } });
    expect(none.showRewarded).toBeUndefined();
    expect(none.showInterstitial).toBeUndefined();
    expect(none.showBanner).toBeUndefined();
    expect(none.hideBanner).toBeUndefined();
    expect(none.preload).toBeUndefined();
    // listPlacements 仍可读（服务存在时必须是数据依据）
    expect(none.listPlacements()).toHaveLength(4);
  });

  test('Capability 对象覆写、非法覆写与深拷贝隔离', () => {
    const bannerCap = { status: 'unavailable' as const, reason: 'REQUIRES_PLATFORM_APPROVAL' as const, detail: '审核中' };
    const service = makeService({ caps: { banner: bannerCap, serverVerifiedReward: true, rewardConfirmUi: true } });
    expect(service.caps.banner).toEqual(bannerCap);
    expect(service.showBanner).toBeUndefined();
    expect(service.caps.serverVerifiedReward).toEqual({ status: 'available' });
    expect(service.caps.rewardConfirmUi).toEqual({ status: 'available' });

    // 篡改传入对象不影响内部 caps（已深拷贝并冻结）
    (bannerCap as { reason: string }).reason = 'NOT_SUPPORTED';
    expect(service.caps.banner.status).toBe('unavailable');
    if (service.caps.banner.status === 'unavailable') {
      expect(service.caps.banner.reason).toBe('REQUIRES_PLATFORM_APPROVAL');
    }
    expect(Object.isFrozen(service.caps)).toBe(true);
    expect(Object.isFrozen(service.caps.rewarded)).toBe(true);

    const degraded = makeService({
      caps: { rewarded: { status: 'degraded', reason: 'NOT_SUPPORTED', fallback: 'noop' } },
    });
    expect(degraded.caps.rewarded.status).toBe('degraded');
    expect(degraded.showRewarded).toBeUndefined();
  });
});

describe('listPlacements 深拷贝与声明保真', () => {
  test('顺序与字段一致；修改返回值不影响内部与后续调用', () => {
    const config = validConfig();
    const service = makeService({ config });
    const listed = service.listPlacements();
    expect(listed).toEqual(config.placements);

    (listed as unknown as { id: string }[]).push({ id: 'injected' });
    (listed[0] as unknown as { id: string }).id = 'tampered';
    (listed[0]?.reward as unknown as { kind: string }).kind = 'tampered';
    (listed[0]?.frequencyCap as unknown as { maxPerDay: number }).maxPerDay = 999;

    expect(service.listPlacements()).toEqual(config.placements);
    // 内部声明仍按原 id 工作；被篡改的 id 不存在
    expect(service.showRewarded?.('battle.revive')).resolves.toMatchObject({ placementId: 'battle.revive' });
    expect(service.showRewarded?.('tampered')).resolves.toMatchObject({ outcome: 'error' });
  });

  test('同一声明两次读取相互独立（不同对象引用）', () => {
    const service = makeService();
    const first = service.listPlacements();
    const second = service.listPlacements();
    expect(first).toEqual(second);
    expect(first).not.toBe(second);
    expect(first[0]).not.toBe(second[0]);
  });
});

describe('奖励与四态脚本化（rewarded / interstitial）', () => {
  test('默认结果：未脚本时返回 not_shown + no-fill（不是 boolean、不 throw）', async () => {
    const service = makeService();
    const result = await service.showRewarded!('battle.revive');
    expect(result).toEqual({ outcome: 'not_shown', placementId: 'battle.revive', reason: 'no-fill' });
    const last = service.history.at(-1);
    expect(last).toMatchObject({
      method: 'showRewarded',
      placementId: 'battle.revive',
      outcome: 'not_shown',
      reason: 'no-fill',
      shown: false,
      consumedScriptStep: false,
    });
  });

  test('client-acknowledged：viewed 返回 client-only，不出现 token / receipt；platformCode 保留', async () => {
    const service = makeService();
    service.enqueueResult('battle.revive', {
      outcome: 'viewed',
      platformCode: 77,
      platformMessage: 'viewed ok',
    });
    const result = await service.showRewarded!('battle.revive');
    expect(result).toEqual({
      outcome: 'viewed',
      placementId: 'battle.revive',
      reward: { verification: 'client-only', placementId: 'battle.revive' },
      platformCode: 77,
      platformMessage: 'viewed ok',
    });
    expect('rewarded' in result).toBe(false);
    const lastCall = service.history.at(-1);
    expect(lastCall).toMatchObject({
      outcome: 'viewed',
      shown: true,
      consumedScriptStep: true,
    });
    expect(lastCall !== undefined && 'ok' in lastCall).toBe(false);
  });

  test('dismissed / not_shown / error 三态字段结构；dismissed 不携带 reward', async () => {
    const service = makeService();
    service.enqueueResult('battle.revive', [
      { outcome: 'dismissed', platformCode: 1001, platformMessage: 'early close' },
      { outcome: 'not_shown', reason: 'frequency-capped', platformCode: 1002 },
      {
        outcome: 'error',
        error: {
          code: 'AD_NOT_READY',
          message: 'rewarded not loaded',
          hint: 'call preload first',
          details: { placementId: 'battle.revive' },
          platformCode: 1004,
          platformMessage: 'not ready on platform',
        },
        platformCode: 1004,
        platformMessage: 'not ready on platform',
      },
    ]);

    const dismissed = await service.showRewarded!('battle.revive');
    expect(dismissed).toEqual({
      outcome: 'dismissed',
      placementId: 'battle.revive',
      platformCode: 1001,
      platformMessage: 'early close',
    });
    expect('reward' in dismissed).toBe(false);

    const notShown = await service.showRewarded!('battle.revive');
    expect(notShown).toEqual({
      outcome: 'not_shown',
      placementId: 'battle.revive',
      reason: 'frequency-capped',
      platformCode: 1002,
    });

    const errored = await service.showRewarded!('battle.revive');
    expect(errored).toMatchObject({
      outcome: 'error',
      placementId: 'battle.revive',
      error: {
        code: 'AD_NOT_READY',
        service: 'ads',
        message: 'rewarded not loaded',
        hint: 'call preload first',
        details: { placementId: 'battle.revive' },
        platformCode: 1004,
        platformMessage: 'not ready on platform',
      },
      platformCode: 1004,
      platformMessage: 'not ready on platform',
    });
    if (errored.outcome === 'error') {
      expect(MOCK_SERVICE_ERROR_CODES.has(errored.error.code)).toBe(true);
    }
  });

  test('脚本 FIFO 顺序、pendingScriptCount、耗尽后回落默认结果', async () => {
    const service = makeService();
    service.enqueueResult('battle.revive', [{ outcome: 'dismissed' }, { outcome: 'viewed' }]);
    expect(service.pendingScriptCount('battle.revive')).toBe(2);
    expect((await service.showRewarded!('battle.revive')).outcome).toBe('dismissed');
    expect(service.pendingScriptCount('battle.revive')).toBe(1);
    expect((await service.showRewarded!('battle.revive')).outcome).toBe('viewed');
    expect(service.pendingScriptCount('battle.revive')).toBe(0);
    expect(await service.showRewarded!('battle.revive')).toEqual({
      outcome: 'not_shown',
      placementId: 'battle.revive',
      reason: 'no-fill',
    });
  });

  test('setDefaultResult / clearScript / 入队时深拷贝隔离', async () => {
    const service = makeService();
    const step: MockShowScriptStep = { outcome: 'dismissed', platformCode: 5 };
    service.enqueueResult('battle.revive', step);
    (step as { platformCode?: number }).platformCode = 99;
    expect(await service.showRewarded!('battle.revive')).toEqual({
      outcome: 'dismissed',
      placementId: 'battle.revive',
      platformCode: 5,
    });

    service.setDefaultResult({ outcome: 'not_shown', reason: 'unknown' });
    expect(await service.showRewarded!('battle.revive')).toMatchObject({
      outcome: 'not_shown',
      reason: 'unknown',
    });
    service.clearScript();
    expect(await service.showRewarded!('battle.revive')).toMatchObject({
      outcome: 'not_shown',
      reason: 'no-fill',
    });
  });

  test('server-verification-required：确定性 token（mock-token-<id>-<n>）与自定义生成器', async () => {
    const service = makeService();
    service.enqueueResult('shop-bonus', [{ outcome: 'viewed' }, { outcome: 'viewed' }]);
    const first = await service.showRewarded!('shop-bonus');
    const second = await service.showRewarded!('shop-bonus');
    expect(first).toEqual({
      outcome: 'viewed',
      placementId: 'shop-bonus',
      reward: { verification: 'server-required', placementId: 'shop-bonus', token: 'mock-token-shop-bonus-1' },
    });
    expect(second).toEqual({
      outcome: 'viewed',
      placementId: 'shop-bonus',
      reward: { verification: 'server-required', placementId: 'shop-bonus', token: 'mock-token-shop-bonus-2' },
    });

    const custom = makeService({ tokenGenerator: (placementId, sequence) => `tok:${placementId}:${sequence}` });
    custom.enqueueResult('shop-bonus', { outcome: 'viewed' });
    expect(await custom.showRewarded!('shop-bonus')).toMatchObject({
      reward: { verification: 'server-required', token: 'tok:shop-bonus:1' },
    });

    const explicit = makeService();
    explicit.enqueueResult('shop-bonus', { outcome: 'viewed', token: 'explicit-token' });
    expect(await explicit.showRewarded!('shop-bonus')).toMatchObject({
      reward: { verification: 'server-required', token: 'explicit-token' },
    });

    const brokenGenerator = makeService({ tokenGenerator: () => '' });
    brokenGenerator.enqueueResult('shop-bonus', { outcome: 'viewed' });
    const broken = await brokenGenerator.showRewarded!('shop-bonus');
    expect(broken.outcome).toBe('error');
    if (broken.outcome === 'error') {
      expect(broken.error.code).toBe('INTERNAL');
      expect(broken.error.message).toContain('tokenGenerator');
    }
  });

  test('server-verified 仅在能力可用 + 显式 receipt 时出现；默认永不伪造', async () => {
    // 默认可能力不可用：即使脚本给 receipt 也只返回 server-required token
    const defaultService = makeService();
    defaultService.enqueueResult('shop-bonus', { outcome: 'viewed', receipt: 'fake-receipt' });
    const defaultResult = await defaultService.showRewarded!('shop-bonus');
    expect(defaultResult).toMatchObject({
      outcome: 'viewed',
      reward: { verification: 'server-required', placementId: 'shop-bonus', token: 'mock-token-shop-bonus-1' },
    });
    expect('receipt' in (defaultResult as { reward: object }).reward).toBe(false);

    // 显式启用 serverVerifiedReward 能力 + 脚本 receipt → server-verified（Mock 专用模拟，非真实服务端）
    const verified = makeService({ caps: { serverVerifiedReward: true } });
    verified.enqueueResult('shop-bonus', [
      { outcome: 'viewed', receipt: 'mock-receipt-1' },
      { outcome: 'viewed' },
    ]);
    expect(await verified.showRewarded!('shop-bonus')).toEqual({
      outcome: 'viewed',
      placementId: 'shop-bonus',
      reward: { verification: 'server-verified', placementId: 'shop-bonus', receipt: 'mock-receipt-1' },
    });
    // 能力可用但脚本未给 receipt：不得自己伪造 server-verified
    expect(await verified.showRewarded!('shop-bonus')).toMatchObject({
      outcome: 'viewed',
      reward: { verification: 'server-required', token: 'mock-token-shop-bonus-1' },
    });

    // client-acknowledged 策略优先：即使能力可用 + 脚本 receipt 也不得变成 server-verified
    const client = makeService({ caps: { serverVerifiedReward: true } });
    client.enqueueResult('battle.revive', { outcome: 'viewed', receipt: 'ignored' });
    expect(await client.showRewarded!('battle.revive')).toMatchObject({
      reward: { verification: 'client-only' },
    });
  });

  test('插屏：viewed 返回 client-only（无奖励声明）；四态与错误码可用', async () => {
    const service = makeService();
    service.enqueueResult('stage-clear-interstitial', [
      { outcome: 'viewed', platformCode: 2000 },
      { outcome: 'dismissed' },
      { outcome: 'not_shown', reason: 'startup-blocked' },
      { outcome: 'error', error: { code: 'PLATFORM_ERROR', message: 'sdk threw' } },
    ]);
    expect(await service.showInterstitial!('stage-clear-interstitial')).toEqual({
      outcome: 'viewed',
      placementId: 'stage-clear-interstitial',
      reward: { verification: 'client-only', placementId: 'stage-clear-interstitial' },
      platformCode: 2000,
    });
    expect((await service.showInterstitial!('stage-clear-interstitial')).outcome).toBe('dismissed');
    expect(await service.showInterstitial!('stage-clear-interstitial')).toEqual({
      outcome: 'not_shown',
      placementId: 'stage-clear-interstitial',
      reason: 'startup-blocked',
    });
    expect(await service.showInterstitial!('stage-clear-interstitial')).toMatchObject({
      outcome: 'error',
      error: { code: 'PLATFORM_ERROR', message: 'sdk threw' },
    });
  });

  test('未知点位 / 空 id / 非字符串 / 点位类型不匹配：返回 error，不 throw', async () => {
    const service = makeService();
    const unknown = await service.showRewarded!('__missing__');
    expect(unknown).toMatchObject({
      outcome: 'error',
      error: { code: 'AD_PLACEMENT_UNKNOWN', service: 'ads' },
    });
    expect(await service.showRewarded!('')).toMatchObject({
      outcome: 'error',
      error: { code: 'INVALID_ARGUMENT' },
    });
    expect(await service.showRewarded!(null as unknown as string)).toMatchObject({
      outcome: 'error',
      error: { code: 'INVALID_ARGUMENT' },
    });
    expect(await service.showRewarded!('stage-clear-interstitial')).toMatchObject({
      outcome: 'error',
      error: { code: 'INVALID_ARGUMENT' },
    });
    expect(await service.showInterstitial!('battle.revive')).toMatchObject({
      outcome: 'error',
      error: { code: 'INVALID_ARGUMENT' },
    });
    expect(await service.showInterstitial!('__missing__')).toMatchObject({
      outcome: 'error',
      error: { code: 'AD_PLACEMENT_UNKNOWN' },
    });
  });

  test('畸形脚本 / 非法错误码 / 非法 reason / 非法 platform 字段：resolve 为 error，不 throw', async () => {
    const service = makeService();
    const cases: unknown[] = [
      null,
      { outcome: 'weird' },
      { outcome: 'not_shown', reason: 'bogus' },
      { outcome: 'error' },
      { outcome: 'error', error: { code: 'AD_LOAD_FAILED' } },
      { outcome: 'error', error: { code: 'AD_NOT_READY', message: 123 } },
      { outcome: 'viewed', platformCode: { bad: true } },
      { outcome: 'viewed', platformMessage: 42 },
      { outcome: 'viewed', token: 9 },
      { outcome: 'viewed', receipt: 9 },
    ];
    for (const step of cases) {
      service.enqueueResult('battle.revive', step as MockShowScriptStep);
      const result = await service.showRewarded!('battle.revive');
      expect(result.outcome).toBe('error');
      if (result.outcome === 'error') {
        expect(MOCK_SERVICE_ERROR_CODES.has(result.error.code)).toBe(true);
        expect(result.error.service).toBe('ads');
        expect(result.error.message.length).toBeGreaterThan(0);
        if (result.error.hint !== undefined) {
          expect(result.error.hint.length).toBeGreaterThan(0);
        }
      }
      const last = service.history.at(-1);
      expect(last?.consumedScriptStep).toBe(true);
      expect(last?.shown).toBe(false);
    }
    // error 消息类型错误时回退为合法 ServiceError
    service.enqueueResult('battle.revive', { outcome: 'error', error: { code: 'NOT_A_REAL_CODE' } } as unknown as MockShowScriptStep);
    const fallback = await service.showRewarded!('battle.revive');
    expect(fallback).toMatchObject({
      outcome: 'error',
      error: { code: 'INVALID_ARGUMENT', service: 'ads' },
    });

    // 后续正常脚本仍可按序工作
    service.enqueueResult('battle.revive', { outcome: 'viewed' });
    expect((await service.showRewarded!('battle.revive')).outcome).toBe('viewed');
  });
});

describe('奖励确认弹窗（RewardConfirmUi 控制反转）', () => {
  test('declined → not_shown + confirm-declined，不消耗脚本、不展示；上下文为深拷贝', async () => {
    const service = makeService();
    service.enqueueResult('battle.revive', { outcome: 'viewed' });
    let seenContext: { placementId: string; reward: { kind: string; grant: { policy: string } } } | undefined;
    const declined = await service.showRewarded!('battle.revive', {
      confirm: async (context) => {
        // 在篡改前记录传入上下文快照
        seenContext = JSON.parse(JSON.stringify(context)) as typeof seenContext;
        // 篡改传给业务 UI 的上下文不应影响内部声明
        (context.reward as unknown as { kind: string }).kind = 'tampered';
        return 'declined';
      },
    });
    expect(seenContext).toEqual({
      placementId: 'battle.revive',
      reward: { kind: 'revive', grant: { policy: 'client-acknowledged' } },
    });
    expect(declined).toEqual({
      outcome: 'not_shown',
      placementId: 'battle.revive',
      reason: 'confirm-declined',
    });
    expect('reward' in declined).toBe(false);
    expect(service.pendingScriptCount('battle.revive')).toBe(1);
    expect(service.history.at(-1)).toMatchObject({
      method: 'showRewarded',
      outcome: 'not_shown',
      reason: 'confirm-declined',
      shown: false,
      consumedScriptStep: false,
      confirmDecision: 'declined',
    });
    expect(service.listPlacements()[0]?.reward?.kind).toBe('revive');

    // 下一次不带 confirm 的调用拿到未被消耗的 viewed
    const next = await service.showRewarded!('battle.revive');
    expect(next.outcome).toBe('viewed');
  });

  test('confirmed → 继续按脚本展示；无 confirm 时 confirmDecision 缺省', async () => {
    const service = makeService();
    service.enqueueResult('battle.revive', { outcome: 'viewed' });
    const confirmed = await service.showRewarded!('battle.revive', {
      confirm: async () => 'confirmed',
    });
    expect(confirmed.outcome).toBe('viewed');
    expect(service.history.at(-1)?.confirmDecision).toBe('confirmed');

    const plain = await service.showRewarded!('battle.revive');
    expect(plain.outcome).toBe('not_shown');
    expect(service.history.at(-1)?.confirmDecision).toBeUndefined();
  });

  test('confirm 抛错 → error + 统一 ServiceError（INTERNAL），不消耗脚本、不 throw', async () => {
    const service = makeService();
    service.enqueueResult('battle.revive', { outcome: 'viewed' });
    const result = await service.showRewarded!('battle.revive', {
      confirm: async () => {
        throw new Error('confirm boom');
      },
    });
    expect(result.outcome).toBe('error');
    if (result.outcome === 'error') {
      expect(result.error.code).toBe('INTERNAL');
      expect(result.error.service).toBe('ads');
      expect(result.error.message).toContain('confirm boom');
      expect(result.error.hint?.length ?? 0).toBeGreaterThan(0);
    }
    expect(service.pendingScriptCount('battle.revive')).toBe(1);
    expect(service.history.at(-1)).toMatchObject({
      outcome: 'error',
      shown: false,
      consumedScriptStep: false,
      confirmDecision: 'threw',
    });
    expect((await service.showRewarded!('battle.revive')).outcome).toBe('viewed');
  });

  test('confirm 返回非法值 / 非函数 confirm / 非法 options：error INVALID_ARGUMENT，不 throw', async () => {
    const service = makeService();
    service.enqueueResult('battle.revive', { outcome: 'viewed' });
    const invalid = await service.showRewarded!('battle.revive', {
      confirm: (async () => 'yes') as unknown as () => Promise<'confirmed' | 'declined'>,
    });
    expect(invalid).toMatchObject({ outcome: 'error', error: { code: 'INVALID_ARGUMENT' } });
    expect(service.pendingScriptCount('battle.revive')).toBe(1);
    expect(service.history.at(-1)?.confirmDecision).toBe('invalid');

    const nonFunction = await service.showRewarded!('battle.revive', {
      confirm: true as unknown as () => Promise<'confirmed' | 'declined'>,
    });
    expect(nonFunction).toMatchObject({ outcome: 'error', error: { code: 'INVALID_ARGUMENT' } });
    expect(service.pendingScriptCount('battle.revive')).toBe(1);

    const badOptions = await service.showRewarded!('battle.revive', null as unknown as undefined);
    expect(badOptions).toMatchObject({ outcome: 'error', error: { code: 'INVALID_ARGUMENT' } });
    expect(service.pendingScriptCount('battle.revive')).toBe(1);
  });

  test('即使 rewardConfirmUi 能力不可用，显式传入 confirm 仍会被调用', async () => {
    const service = makeService();
    expect(service.caps.rewardConfirmUi.status).toBe('unavailable');
    service.enqueueResult('battle.revive', { outcome: 'viewed' });
    const result = await service.showRewarded!('battle.revive', {
      confirm: async () => 'declined',
    });
    expect(result).toMatchObject({ outcome: 'not_shown', reason: 'confirm-declined' });
  });
});

describe('preload 与就绪状态', () => {
  test('默认就绪；setPlacementReady(false) → not_shown not-ready 且不消耗脚本；preload 后恢复', async () => {
    const service = makeService();
    expect(service.isPlacementReady('battle.revive')).toBe(true);
    expect(service.setPlacementReady('battle.revive', false)).toBe(true);
    expect(service.setPlacementReady('__missing__', false)).toBe(false);
    expect(service.isPlacementReady('battle.revive')).toBe(false);

    service.enqueueResult('battle.revive', { outcome: 'viewed', platformCode: 300 });
    const blocked = await service.showRewarded!('battle.revive');
    expect(blocked).toEqual({ outcome: 'not_shown', placementId: 'battle.revive', reason: 'not-ready' });
    expect(service.pendingScriptCount('battle.revive')).toBe(1);
    expect(service.history.at(-1)).toMatchObject({
      outcome: 'not_shown',
      reason: 'not-ready',
      shown: false,
      consumedScriptStep: false,
    });

    const preloaded = await service.preload!('battle.revive');
    expect(preloaded).toEqual({ ok: true, value: undefined });
    expect(service.isPlacementReady('battle.revive')).toBe(true);
    const shown = await service.showRewarded!('battle.revive');
    expect(shown).toMatchObject({ outcome: 'viewed', platformCode: 300 });
  });

  test('initiallyNotReady 选项；preload 未知点位 / 非法 id / 非法脚本 / 脚本失败与成功', async () => {
    const service = makeService({ script: { initiallyNotReady: ['shop-bonus'] } });
    expect(service.isPlacementReady('shop-bonus')).toBe(false);
    expect(service.isPlacementReady('battle.revive')).toBe(true);
    expect(await service.showRewarded!('shop-bonus')).toEqual({
      outcome: 'not_shown',
      placementId: 'shop-bonus',
      reason: 'not-ready',
    });

    expect(await service.preload!('__missing__')).toMatchObject({
      ok: false,
      error: { code: 'AD_PLACEMENT_UNKNOWN' },
    });
    expect(await service.preload!('')).toMatchObject({
      ok: false,
      error: { code: 'INVALID_ARGUMENT' },
    });
    expect(await service.preload!(42 as unknown as string)).toMatchObject({
      ok: false,
      error: { code: 'INVALID_ARGUMENT' },
    });

    // 失败脚本：返回合法 ServiceError，保持未就绪
    service.enqueuePreload('shop-bonus', {
      ok: false,
      error: { code: 'AD_NOT_READY', message: 'preload failed', hint: 'retry' },
    });
    const failed = await service.preload!('shop-bonus');
    expect(failed).toMatchObject({
      ok: false,
      error: { code: 'AD_NOT_READY', service: 'ads', message: 'preload failed', hint: 'retry' },
    });
    expect(service.isPlacementReady('shop-bonus')).toBe(false);
    expect(service.history.at(-1)).toMatchObject({
      method: 'preload',
      ok: false,
      errorCode: 'AD_NOT_READY',
      consumedScriptStep: true,
    });

    // 非法脚本：error INVALID_ARGUMENT，不 throw
    service.enqueuePreload('shop-bonus', null as unknown as { ok: true });
    expect(await service.preload!('shop-bonus')).toMatchObject({
      ok: false,
      error: { code: 'INVALID_ARGUMENT' },
    });
    expect(service.isPlacementReady('shop-bonus')).toBe(false);

    // 成功脚本：就绪
    service.enqueuePreload('shop-bonus', { ok: true });
    expect(await service.preload!('shop-bonus')).toEqual({ ok: true, value: undefined });
    expect(service.isPlacementReady('shop-bonus')).toBe(true);
    expect(service.history.at(-1)).toMatchObject({
      method: 'preload',
      ok: true,
      consumedScriptStep: true,
    });
  });
});

describe('横幅 showBanner / hideBanner', () => {
  const rect = { x: 0, y: 0, width: 320, height: 50 };

  test('确定性句柄 mock-banner-<n>；隐藏成功；隐藏未知/重复句柄返回 INVALID_ARGUMENT', async () => {
    const service = makeService();
    const first = await service.showBanner!('lobby-banner', rect);
    expect(first).toEqual({ ok: true, value: { id: 'mock-banner-1' } });
    const second = await service.showBanner!('lobby-banner', rect);
    expect(second).toEqual({ ok: true, value: { id: 'mock-banner-2' } });
    expect(service.history.at(-1)).toMatchObject({
      method: 'showBanner',
      placementId: 'lobby-banner',
      handleId: 'mock-banner-2',
      ok: true,
      shown: true,
    });

    const hidden = await service.hideBanner!({ id: 'mock-banner-1' });
    expect(hidden).toEqual({ ok: true, value: undefined });
    expect(service.history.at(-1)).toMatchObject({
      method: 'hideBanner',
      handleId: 'mock-banner-1',
      ok: true,
      shown: false,
    });

    // 重复隐藏明确返回错误（不是幂等成功）
    expect(await service.hideBanner!({ id: 'mock-banner-1' })).toMatchObject({
      ok: false,
      error: { code: 'INVALID_ARGUMENT' },
    });
    expect(await service.hideBanner!({ id: 'unknown' })).toMatchObject({
      ok: false,
      error: { code: 'INVALID_ARGUMENT' },
    });
    expect(await service.hideBanner!(null as unknown as { id: string })).toMatchObject({
      ok: false,
      error: { code: 'INVALID_ARGUMENT' },
    });
    expect(await service.hideBanner!({} as unknown as { id: string })).toMatchObject({
      ok: false,
      error: { code: 'INVALID_ARGUMENT' },
    });
  });

  test('rect 校验（非正宽高 / 非有限数字 / 缺失字段）与未知/类型错误点位；不消耗计数器', async () => {
    const service = makeService();
    const invalidRects: unknown[] = [
      null,
      {},
      { x: 0, y: 0, width: 0, height: 50 },
      { x: 0, y: 0, width: 320, height: -1 },
      { x: Number.NaN, y: 0, width: 320, height: 50 },
      { x: 0, y: Number.POSITIVE_INFINITY, width: 320, height: 50 },
      { x: 0, y: 0, width: '320', height: 50 },
    ];
    for (const badRect of invalidRects) {
      const result = await service.showBanner!('lobby-banner', badRect as typeof rect);
      expect(result).toMatchObject({ ok: false, error: { code: 'INVALID_ARGUMENT' } });
    }
    expect(await service.showBanner!('__missing__', rect)).toMatchObject({
      ok: false,
      error: { code: 'AD_PLACEMENT_UNKNOWN' },
    });
    expect(await service.showBanner!('battle.revive', rect)).toMatchObject({
      ok: false,
      error: { code: 'INVALID_ARGUMENT' },
    });
    expect(await service.showBanner!('', rect)).toMatchObject({
      ok: false,
      error: { code: 'INVALID_ARGUMENT' },
    });
    // 以上失败均未创建横幅，因此第一次成功仍是 mock-banner-1
    expect(await service.showBanner!('lobby-banner', rect)).toEqual({
      ok: true,
      value: { id: 'mock-banner-1' },
    });
  });

  test('脚本化横幅结果（失败 / 显式 handleId / 重复活跃句柄 / 非法 handleId）与自定义生成器', async () => {
    const service = makeService();
    service.enqueueBannerResult('lobby-banner', [
      { ok: false, error: { code: 'AD_NOT_READY', message: 'no banner' } },
      { ok: true, handleId: 'custom-handle' },
      { ok: true, handleId: 'duplicate-handle' },
      { ok: true, handleId: 'duplicate-handle' },
      { ok: true, handleId: '' },
    ]);
    expect(await service.showBanner!('lobby-banner', rect)).toMatchObject({
      ok: false,
      error: { code: 'AD_NOT_READY', message: 'no banner' },
    });
    expect(await service.showBanner!('lobby-banner', rect)).toEqual({
      ok: true,
      value: { id: 'custom-handle' },
    });
    expect(await service.showBanner!('lobby-banner', rect)).toEqual({
      ok: true,
      value: { id: 'duplicate-handle' },
    });
    expect(await service.showBanner!('lobby-banner', rect)).toMatchObject({
      ok: false,
      error: { code: 'INVALID_ARGUMENT' },
    });
    expect(await service.showBanner!('lobby-banner', rect)).toMatchObject({
      ok: false,
      error: { code: 'INVALID_ARGUMENT' },
    });

    // 隐藏后可复用句柄 id
    expect(await service.hideBanner!({ id: 'duplicate-handle' })).toEqual({ ok: true, value: undefined });
    service.enqueueBannerResult('lobby-banner', { ok: true, handleId: 'duplicate-handle' });
    expect(await service.showBanner!('lobby-banner', rect)).toEqual({
      ok: true,
      value: { id: 'duplicate-handle' },
    });

    // 非法脚本步骤
    service.enqueueBannerResult('lobby-banner', 'nope' as unknown as MockBannerScriptStep);
    expect(await service.showBanner!('lobby-banner', rect)).toMatchObject({
      ok: false,
      error: { code: 'INVALID_ARGUMENT' },
    });

    const custom = makeService({ bannerIdGenerator: (sequence) => `bn-${sequence}` });
    expect(await custom.showBanner!('lobby-banner', rect)).toEqual({ ok: true, value: { id: 'bn-1' } });
    const broken = makeService({ bannerIdGenerator: () => '' });
    expect(await broken.showBanner!('lobby-banner', rect)).toMatchObject({
      ok: false,
      error: { code: 'INTERNAL' },
    });
  });
});

describe('历史记录、确定性与无隐藏状态', () => {
  test('history / calls 为只读副本；seq 单调；clearHistory 重置', async () => {
    const service = makeService();
    service.enqueueResult('battle.revive', { outcome: 'viewed' });
    await service.preload!('battle.revive');
    await service.showRewarded!('battle.revive');
    await service.showBanner!('lobby-banner', { x: 0, y: 0, width: 320, height: 50 });

    const history = service.history;
    expect(service.calls).toEqual(history);
    expect(history.map((call) => call.seq)).toEqual([1, 2, 3]);
    expect(history.map((call) => call.method)).toEqual(['preload', 'showRewarded', 'showBanner']);
    expect(Object.isFrozen(history[0])).toBe(true);

    // 修改返回的历史数组不影响内部
    (history as unknown as unknown[]).push({ seq: 99 });
    expect(service.history).toHaveLength(3);

    service.clearHistory();
    expect(service.history).toEqual([]);
    await service.preload!('battle.revive');
    expect(service.history[0]?.seq).toBe(1);
  });

  test('确定性：两个全新服务在相同配置 + 相同脚本下产生完全一致的结果与历史', async () => {
    const script = {
      show: {
        'battle.revive': [
          { outcome: 'viewed' as const },
          { outcome: 'dismissed' as const },
          { outcome: 'not_shown' as const, reason: 'no-fill' as const },
          { outcome: 'error' as const, error: { code: 'AD_NOT_READY' as const, message: 'not loaded' } },
        ],
        'shop-bonus': [{ outcome: 'viewed' as const }, { outcome: 'viewed' as const }],
      },
    };
    const run = async () => {
      const service = makeService({ script });
      const results = [];
      results.push(await service.showRewarded!('battle.revive'));
      results.push(await service.showRewarded!('battle.revive'));
      results.push(await service.showRewarded!('battle.revive'));
      results.push(await service.showRewarded!('battle.revive'));
      results.push(await service.showRewarded!('shop-bonus'));
      results.push(await service.showRewarded!('shop-bonus'));
      return { results, history: service.history };
    };
    const first = await run();
    const second = await run();
    expect(second).toEqual(first);
    expect(first.results[4]).toMatchObject({
      reward: { verification: 'server-required', token: 'mock-token-shop-bonus-1' },
    });
    expect(first.results[5]).toMatchObject({
      reward: { verification: 'server-required', token: 'mock-token-shop-bonus-2' },
    });
  });
});

describe('MockGameplayStateService（最小记录实现）', () => {
  test('默认能力全可用；记录调用顺序 / 次数；幂等不抛错', () => {
    const service = createMockGameplayStateService();
    expect(service.caps.loading).toEqual({ status: 'available' });
    expect(service.caps.gameplay).toEqual({ status: 'available' });
    expect(service.caps.happyTime).toEqual({ status: 'available' });
    expect(typeof service.loadingStart).toBe('function');
    expect(typeof service.loadingStop).toBe('function');
    expect(typeof service.gameplayStart).toBe('function');
    expect(typeof service.gameplayStop).toBe('function');
    expect(typeof service.happyTime).toBe('function');

    service.loadingStart?.();
    service.loadingStop?.();
    service.gameplayStart?.();
    service.gameplayStart?.(); // 幂等：重复调用不抛错，按调用记录
    service.gameplayStop?.();
    service.happyTime?.();

    expect(service.history.map((call) => call.method)).toEqual([
      'loadingStart',
      'loadingStop',
      'gameplayStart',
      'gameplayStart',
      'gameplayStop',
      'happyTime',
    ]);
    expect(service.history.map((call) => call.seq)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(service.calls).toEqual(service.history);
    expect(service.callCount()).toBe(6);
    expect(service.callCount('gameplayStart')).toBe(2);
    expect(service.callCount('happyTime')).toBe(1);
    expect(Object.isFrozen(service.history[0])).toBe(true);

    service.clearHistory();
    expect(service.history).toEqual([]);
    expect(service.callCount()).toBe(0);
  });

  test('能力覆写：不可用能力对应方法不存在；非法覆写抛 MockChannelConfigError', () => {
    const service = createMockGameplayStateService({
      caps: { loading: false, happyTime: { status: 'unavailable', reason: 'NOT_SUPPORTED', detail: 'no' } },
    });
    expect(service.caps.loading).toEqual({ status: 'unavailable', reason: 'NOT_SUPPORTED' });
    expect(service.caps.happyTime).toEqual({
      status: 'unavailable',
      reason: 'NOT_SUPPORTED',
      detail: 'no',
    });
    expect(service.caps.gameplay).toEqual({ status: 'available' });
    expect(service.loadingStart).toBeUndefined();
    expect(service.loadingStop).toBeUndefined();
    expect(service.happyTime).toBeUndefined();
    expect(typeof service.gameplayStart).toBe('function');
    service.gameplayStart?.();
    expect(service.history).toHaveLength(1);

    const none = createMockGameplayStateService({
      caps: { loading: false, gameplay: false, happyTime: false },
    });
    expect(none.loadingStart).toBeUndefined();
    expect(none.gameplayStart).toBeUndefined();
    expect(none.happyTime).toBeUndefined();

    expect(validateMockGameplayStateOptions({ caps: { loading: 'yes' } }).length).toBeGreaterThan(0);
    expect(validateMockGameplayStateOptions({ caps: { unknown: false } }).length).toBeGreaterThan(0);
    expect(() =>
      createMockGameplayStateService({ caps: { loading: 'yes' as unknown as boolean } }),
    ).toThrow(MockChannelConfigError);
    expect(() =>
      createMockGameplayStateService({ caps: { unknown: false } as unknown as Record<string, never> }),
    ).toThrow(MockChannelConfigError);

    // 类型守卫：MockGameplayStateService 可作为 GameplayStateService 使用
    const asInterface: import('../packages/platform-services/src/index').GameplayStateService = service;
    expect(asInterface.caps).toBe(service.caps);
  });
});
