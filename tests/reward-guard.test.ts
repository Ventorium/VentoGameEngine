/**
 * 奖励风控核心（@ventogame/core RewardGuard）测试。
 *
 * 覆盖：频次上限（session / UTC 日 / 最小间隔 / 时钟回拨）、原子 recordView、
 * 幂等 token 与重复发放保护、高价值奖励服务端校验强制、确定性，以及纯核心静态边界。
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as ts from 'typescript';

import {
  EngineError,
  REWARD_DAY_MS,
  RewardGuard,
  type ReceiptVerificationContext,
  type RewardCheckDenied,
  type RewardPolicy,
} from '../packages/core/src/index';

function captureError(fn: () => unknown): EngineError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(EngineError);
    return err as EngineError;
  }
  throw new Error('expected function to throw');
}

function expectInvalid(fn: () => unknown, path?: string): EngineError {
  const err = captureError(fn);
  expect(err.code).toBe('INVALID_ARGUMENT');
  expect(err.hint).toBeDefined();
  if (path !== undefined) {
    expect(err.details?.path).toBe(path);
  }
  return err;
}

function denied(result: ReturnType<RewardGuard['check']>): RewardCheckDenied {
  expect(result.allowed).toBe(false);
  return result as RewardCheckDenied;
}

describe('RewardGuard 配置与校验', () => {
  test('构造函数注册多个 placement，check / recordView 使用注入时钟', () => {
    let now = 1_000;
    const guard = new RewardGuard({
      now: () => now,
      placements: {
        revive: { maxPerSession: 2, maxPerDay: 3, minIntervalMs: 500 },
        double: { maxPerSession: 1 },
      },
    });

    expect(guard.check('revive')).toMatchObject({
      allowed: true,
      recorded: false,
      placementId: 'revive',
      now: 1_000,
      sessionCount: 0,
      dayCount: 0,
    });
    expect(guard.recordView('revive')).toMatchObject({
      allowed: true,
      recorded: true,
      sessionCount: 1,
      dayCount: 1,
      lastShownMs: 1_000,
      remainingSession: 1,
      remainingDay: 2,
    });
    expect(guard.recordView('double')).toMatchObject({ allowed: true, recorded: true, sessionCount: 1 });
    // 与 revive 独立
    expect(guard.getStats('revive')).toMatchObject({ sessionCount: 1, dayCount: 1, totalViews: 1 });
    now = 2_000;
    expect(guard.check('double')).toMatchObject({
      allowed: false,
      reason: 'frequency-capped',
      cap: 'maxPerSession',
      limit: 1,
      current: 1,
    });
  });

  test('非法 placement / 非法 policy 抛 INVALID_ARGUMENT（带 path/hint）且不修改状态', () => {
    // 构造时任一非法 → 整体失败
    const badPolicies: Array<[Record<string, unknown>, string]> = [
      [{ maxPerSession: -1 }, 'placements.a.maxPerSession'],
      [{ maxPerSession: 1.5 }, 'placements.a.maxPerSession'],
      [{ maxPerSession: Number.NaN }, 'placements.a.maxPerSession'],
      [{ maxPerDay: Number.POSITIVE_INFINITY }, 'placements.a.maxPerDay'],
      [{ minIntervalMs: -10 }, 'placements.a.minIntervalMs'],
      [{ minIntervalMs: 2.2 }, 'placements.a.minIntervalMs'],
      [{ grantPolicy: { policy: 'trust-me' } }, 'placements.a.grantPolicy.policy'],
      [null as unknown as Record<string, unknown>, 'placements.a'],
    ];
    for (const [policy, path] of badPolicies) {
      expectInvalid(() => new RewardGuard({ placements: { a: policy as RewardPolicy } }), path);
      expectInvalid(
        () => new RewardGuard({ placements: { a: {} as RewardPolicy, b: policy as RewardPolicy } }),
        path === 'placements.a' ? 'placements.b' : path.replace('.a.', '.b.'),
      );
    }
    expectInvalid(() => new RewardGuard({ now: 123 as unknown as () => number }), 'now');

    const guard = new RewardGuard({ now: () => 0 });
    expectInvalid(() => guard.configurePlacement('', {}), 'placementId');
    expectInvalid(() => guard.configurePlacement('  ', {}), 'placementId');
    expectInvalid(() => guard.configurePlacement('revive', { maxPerSession: -1 }), 'placements.revive.maxPerSession');
    expectInvalid(() => guard.configurePlacement('revive', { maxPerDay: 1.1 }), 'placements.revive.maxPerDay');
    expectInvalid(() => guard.configurePlacement('revive', { minIntervalMs: Number.NaN }), 'placements.revive.minIntervalMs');
    // 失败配置不产生 placement
    expect(captureError(() => guard.check('revive')).code).toBe('NOT_FOUND');
  });

  test('非法策略更新不破坏既有计数', () => {
    let now = 100;
    const guard = new RewardGuard({
      now: () => now,
      placements: { revive: { maxPerSession: 2, minIntervalMs: 10 } },
    });
    guard.recordView('revive');
    now = 120;
    expectInvalid(() => guard.configurePlacement('revive', { maxPerSession: -5 }), 'placements.revive.maxPerSession');
    expect(guard.getStats('revive')).toMatchObject({ sessionCount: 1, lastShownMs: 100 });

    // 合法更新保留计数
    guard.configurePlacement('revive', { maxPerSession: 1, minIntervalMs: 10 });
    expect(denied(guard.check('revive')).cap).toBe('maxPerSession');
  });

  test('时钟缺失 / 非法时间抛 INVALID_ARGUMENT；注入时钟抛错映射为 INTERNAL', () => {
    const noClock = new RewardGuard({ placements: { revive: {} } });
    expectInvalid(() => noClock.check('revive'), 'now');
    expectInvalid(() => noClock.recordView('revive'), 'now');
    // 显式 now 参数可用
    expect(noClock.check('revive', 5)).toMatchObject({ allowed: true, now: 5 });
    expect(noClock.recordView('revive', 5)).toMatchObject({ allowed: true, recorded: true });

    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY, '5']) {
      expectInvalid(() => noClock.check('revive', bad as number), 'now');
    }

    let value = -10;
    const badClock = new RewardGuard({ now: () => value, placements: { revive: {} } });
    expectInvalid(() => badClock.check('revive'), 'now');
    value = Number.NaN;
    expectInvalid(() => badClock.check('revive'), 'now');

    const throwing = new RewardGuard({
      now: () => {
        throw new Error('clock exploded');
      },
      placements: { revive: {} },
    });
    const err = captureError(() => throwing.check('revive'));
    expect(err.code).toBe('INTERNAL');
    expect(err.cause).toBeInstanceOf(Error);
  });

  test('未知 placement 抛 NOT_FOUND（带 hint）', () => {
    const guard = new RewardGuard({ now: () => 0 });
    for (const fn of [
      () => guard.check('missing'),
      () => guard.recordView('missing'),
      () => guard.getStats('missing'),
      () => guard.issueToken('missing'),
      () => guard.registerGrantToken('tok', 'missing'),
    ]) {
      const err = captureError(fn);
      expect(err.code).toBe('NOT_FOUND');
      expect(err.hint).toBeDefined();
      expect(err.details?.placementId).toBe('missing');
    }
  });
});

describe('RewardGuard 频次上限', () => {
  test('maxPerSession：check 只读、recordView 原子计数、resetSession 重置', () => {
    let now = 0;
    let calls = 0;
    const guard = new RewardGuard({
      now: () => {
        calls += 1;
        return now;
      },
      placements: { revive: { maxPerSession: 2 } },
    });

    // check 多次不计数
    expect(guard.check('revive')).toMatchObject({ allowed: true, sessionCount: 0, remainingSession: 2 });
    expect(guard.check('revive')).toMatchObject({ allowed: true, sessionCount: 0 });
    expect(calls).toBe(2);

    expect(guard.recordView('revive')).toMatchObject({ allowed: true, recorded: true, sessionCount: 1, remainingSession: 1 });
    expect(guard.recordView('revive')).toMatchObject({ allowed: true, recorded: true, sessionCount: 2, remainingSession: 0 });

    const block = denied(guard.recordView('revive'));
    expect(block).toMatchObject({
      reason: 'frequency-capped',
      cap: 'maxPerSession',
      current: 2,
      limit: 2,
      sessionCount: 2,
      nextAvailableAtMs: null,
      retryAfterMs: null,
    });
    expect(block.recorded).toBe(false);
    // 拒绝不计数
    expect(guard.getStats('revive')).toMatchObject({ sessionCount: 2, totalViews: 2 });

    guard.resetSession();
    expect(guard.check('revive')).toMatchObject({ allowed: true, sessionCount: 0, remainingSession: 2 });
    expect(guard.recordView('revive')).toMatchObject({ allowed: true, recorded: true, sessionCount: 1 });
  });

  test('maxPerDay 按 UTC 日切分并测试边界（REWARD_DAY_MS - 1 / REWARD_DAY_MS）', () => {
    const guard = new RewardGuard({
      placements: { revive: { maxPerDay: 1 } },
    });
    const day0End = REWARD_DAY_MS - 1;
    const day1Start = REWARD_DAY_MS;

    expect(guard.recordView('revive', day0End)).toMatchObject({ allowed: true, dayKey: 0, dayCount: 1 });
    const sameDay = denied(guard.recordView('revive', day0End));
    expect(sameDay).toMatchObject({
      cap: 'maxPerDay',
      current: 1,
      limit: 1,
      dayKey: 0,
      dayCount: 1,
      nextAvailableAtMs: REWARD_DAY_MS,
      retryAfterMs: 1,
    });

    // 跨日：新的一天计数归零并允许
    expect(guard.recordView('revive', day1Start)).toMatchObject({
      allowed: true,
      dayKey: 1,
      dayCount: 1,
      sessionCount: 2,
    });
    const nextDay = denied(guard.check('revive', day1Start + 500));
    expect(nextDay).toMatchObject({
      cap: 'maxPerDay',
      dayKey: 1,
      dayCount: 1,
      nextAvailableAtMs: 2 * REWARD_DAY_MS,
      retryAfterMs: 2 * REWARD_DAY_MS - (day1Start + 500),
    });
    expect(guard.recordView('revive', 2 * REWARD_DAY_MS)).toMatchObject({
      allowed: true,
      dayKey: 2,
      dayCount: 1,
    });
  });

  test('maxPerDay 与 maxPerSession 同时存在时各自触发正确 cap', () => {
    const guard = new RewardGuard({
      placements: { revive: { maxPerSession: 2, maxPerDay: 3 } },
    });
    // 当天累计 3 次（期间用 resetSession 避免先撞 session 上限）
    expect(guard.recordView('revive', 0)).toMatchObject({ allowed: true, sessionCount: 1, dayCount: 1 });
    guard.resetSession();
    expect(guard.recordView('revive', 1)).toMatchObject({ allowed: true, sessionCount: 1, dayCount: 2 });
    guard.resetSession();
    expect(guard.recordView('revive', 2)).toMatchObject({ allowed: true, sessionCount: 1, dayCount: 3 });
    expect(denied(guard.check('revive', 3)).cap).toBe('maxPerDay');
    // resetSession 不能绕过当日上限
    guard.resetSession();
    expect(denied(guard.check('revive', 4)).cap).toBe('maxPerDay');
    // 次日新的一天：day 计数归零，允许；但 session 上限仍独立生效
    expect(guard.recordView('revive', REWARD_DAY_MS)).toMatchObject({
      allowed: true,
      sessionCount: 1,
      dayCount: 1,
    });
    expect(guard.recordView('revive', REWARD_DAY_MS + 1)).toMatchObject({
      allowed: true,
      sessionCount: 2,
      dayCount: 2,
    });
    const capped = denied(guard.check('revive', REWARD_DAY_MS + 2));
    expect(capped.cap).toBe('maxPerSession');
    expect(capped.sessionCount).toBe(2);
  });

  test('minIntervalMs：小于间隔拒绝，等号允许，同毫秒重复拒绝', () => {
    const guard = new RewardGuard({
      placements: { revive: { minIntervalMs: 500 } },
    });
    expect(guard.recordView('revive', 1_000)).toMatchObject({ allowed: true, lastShownMs: 1_000 });

    const before = denied(guard.check('revive', 1_499));
    expect(before).toMatchObject({
      cap: 'minIntervalMs',
      current: 499,
      limit: 500,
      nextAvailableAtMs: 1_500,
      retryAfterMs: 1,
      lastShownMs: 1_000,
    });
    expect(guard.recordView('revive', 1_499)).toMatchObject({ allowed: false, recorded: false });
    expect(guard.getStats('revive')).toMatchObject({ sessionCount: 1, totalViews: 1 });

    // 等号边界允许
    expect(guard.check('revive', 1_500)).toMatchObject({ allowed: true });
    expect(guard.recordView('revive', 1_500)).toMatchObject({ allowed: true, recorded: true, lastShownMs: 1_500 });

    // 同毫秒重复被拒（0 < 500）
    expect(denied(guard.check('revive', 1_500))).toMatchObject({
      cap: 'minIntervalMs',
      current: 0,
      nextAvailableAtMs: 2_000,
      retryAfterMs: 500,
    });

    // minIntervalMs = 0 允许同毫秒
    const zero = new RewardGuard({
      now: () => 42,
      placements: { revive: { minIntervalMs: 0 } },
    });
    expect(zero.recordView('revive')).toMatchObject({ allowed: true });
    expect(zero.recordView('revive')).toMatchObject({ allowed: true });
  });

  test('时钟回拨不崩溃、不清空计数，按 clock-regression 拒绝', () => {
    const guard = new RewardGuard({
      placements: { revive: { maxPerSession: 5, minIntervalMs: 100 } },
    });
    expect(guard.recordView('revive', 2_000)).toMatchObject({ allowed: true });
    guard.recordView('revive', 2_100);

    const regressed = denied(guard.check('revive', 1_000));
    expect(regressed).toMatchObject({
      reason: 'frequency-capped',
      cap: 'clock-regression',
      current: null,
      limit: null,
      sessionCount: 2,
      dayCount: 2,
      lastShownMs: 2_100,
      nextAvailableAtMs: 2_200,
      retryAfterMs: 1_200,
    });
    expect(guard.recordView('revive', 1_000)).toMatchObject({ allowed: false, recorded: false });
    expect(guard.getStats('revive')).toMatchObject({
      sessionCount: 2,
      totalViews: 2,
      lastShownMs: 2_100,
      dayCount: 2,
    });

    // 时间回到 lastShown 之后按正常规则：2_200 等号允许
    expect(guard.check('revive', 2_199)).toMatchObject({ cap: 'minIntervalMs', allowed: false });
    expect(guard.recordView('revive', 2_200)).toMatchObject({ allowed: true, sessionCount: 3 });

    // 无 minInterval 时回拨在 lastShown 恢复即可
    const plain = new RewardGuard({ placements: { p: {} } });
    plain.recordView('p', 5_000);
    expect(denied(plain.check('p', 4_999))).toMatchObject({
      cap: 'clock-regression',
      nextAvailableAtMs: 5_000,
      retryAfterMs: 1,
    });
    expect(plain.check('p', 5_000)).toMatchObject({ allowed: true });
  });

  test('多个 placement 独立、getStats 返回快照、策略更新保留计数', () => {
    const guard = new RewardGuard({
      now: () => 1_000,
      placements: {
        a: { maxPerSession: 1, grantPolicy: { policy: 'client-acknowledged' } },
        b: { maxPerSession: 2, minIntervalMs: 50 },
      },
    });
    guard.recordView('a');
    guard.recordView('b');
    expect(denied(guard.check('a')).cap).toBe('maxPerSession');
    expect(guard.check('b')).toMatchObject({ allowed: false, cap: 'minIntervalMs' });

    const stats = guard.getStats('a');
    expect(stats).toMatchObject({
      placementId: 'a',
      sessionCount: 1,
      dayCount: 1,
      lastShownMs: 1_000,
      totalViews: 1,
      issuedTokens: 0,
      grantedTokens: 0,
    });
    expect(stats.policy).toEqual({
      maxPerSession: 1,
      grantPolicy: { policy: 'client-acknowledged' },
    });
    // 修改返回的快照不影响内部策略
    (stats.policy as { maxPerSession?: number }).maxPerSession = 99;
    expect(guard.getStats('a').policy.maxPerSession).toBe(1);
  });

  test('确定性：相同输入序列在两次运行中结果一致', () => {
    const run = () => {
      const guard = new RewardGuard({
        placements: { p: { maxPerSession: 3, maxPerDay: 4, minIntervalMs: 100 } },
      });
      const results = [
        guard.check('p', 0),
        guard.recordView('p', 0),
        guard.check('p', 50),
        guard.recordView('p', 100),
        guard.resetSession(),
        guard.recordView('p', 200),
        guard.check('p', 250),
        guard.recordView('p', REWARD_DAY_MS),
        guard.getStats('p'),
      ];
      return JSON.stringify(results);
    };
    expect(run()).toBe(run());
  });
});

describe('RewardGuard 幂等 token 与发放', () => {
  test('issueToken 确定性生成、支持显式 token、重复抛 DUPLICATE_ID', () => {
    const guard = new RewardGuard({ now: () => 10, placements: { revive: {}, other: {} } });

    expect(guard.issueToken('revive')).toEqual({ token: 'rg-revive-1', placementId: 'revive' });
    expect(guard.issueToken('revive')).toEqual({ token: 'rg-revive-2', placementId: 'revive' });
    expect(guard.issueToken('other', { token: 'custom-1' })).toEqual({
      token: 'custom-1',
      placementId: 'other',
    });

    const dup = captureError(() => guard.issueToken('revive', { token: 'custom-1' }));
    expect(dup.code).toBe('DUPLICATE_ID');
    expect(dup.details?.token).toBe('custom-1');
    expect(dup.hint).toBeDefined();

    expectInvalid(() => guard.issueToken('revive', { token: '' }), 'token');
    expectInvalid(() => guard.issueToken('revive', { token: '   ' }), 'token');

    const reg = guard.registerGrantToken('manual-token', 'revive');
    expect(reg).toEqual({ token: 'manual-token', placementId: 'revive' });
    expect(captureError(() => guard.registerGrantToken('manual-token', 'revive')).code).toBe('DUPLICATE_ID');
    expectInvalid(() => guard.registerGrantToken('  ', 'revive'), 'token');
    expect(guard.getStats('revive')).toMatchObject({ issuedTokens: 3, grantedTokens: 0 });
  });

  test('自动 token 跳过已显式占用的编号', () => {
    const guard = new RewardGuard({ now: () => 0, placements: { p: {} } });
    guard.issueToken('p', { token: 'rg-p-1' });
    expect(guard.issueToken('p')).toEqual({ token: 'rg-p-2', placementId: 'p' });
  });

  test('consumeGrant：首次 granted，重复 duplicate 不重复发放，payload 不一致仍幂等', () => {
    const guard = new RewardGuard({
      now: () => 123,
      placements: { revive: { grantPolicy: { policy: 'client-acknowledged' } } },
    });
    const { token } = guard.issueToken('revive');

    const first = guard.consumeGrant(token, { payload: { level: 3, source: 'ad' } });
    expect(first.status).toBe('granted');
    expect(first.first).toBe(true);
    if (first.status !== 'granted') throw new Error('unreachable');
    expect(first.placementId).toBe('revive');
    expect(first.record).toEqual({
      token,
      placementId: 'revive',
      verification: 'client-only',
      payload: { level: 3, source: 'ad' },
      grantedAtMs: 123,
    });

    const repeat = guard.consumeGrant(token, { payload: { source: 'ad', level: 3 } });
    expect(repeat.status).toBe('duplicate');
    expect(repeat.first).toBe(false);
    if (repeat.status !== 'duplicate') throw new Error('unreachable');
    expect(repeat.record).toBe(first.record);
    expect(repeat.payloadMatched).toBe(true);

    const conflict = guard.consumeGrant(token, { payload: { level: 99 } });
    expect(conflict.status).toBe('duplicate');
    if (conflict.status !== 'duplicate') throw new Error('unreachable');
    expect(conflict.payloadMatched).toBe(false);
    expect(conflict.record).toBe(first.record);
    expect(guard.getStats('revive')).toMatchObject({ issuedTokens: 1, grantedTokens: 1 });
  });

  test('未知 token NOT_FOUND、placement 不匹配 INVALID_ARGUMENT、契约错误为 EngineError', () => {
    const guard = new RewardGuard({ now: () => 0, placements: { revive: {}, other: {} } });
    const { token } = guard.issueToken('revive');

    const unknown = captureError(() => guard.consumeGrant('does-not-exist'));
    expect(unknown.code).toBe('NOT_FOUND');
    expect(unknown.details?.token).toBe('does-not-exist');
    expect(unknown.hint).toBeDefined();

    expectInvalid(() => guard.consumeGrant(token, { placementId: 'other' }), 'placementId');
    expectInvalid(() => guard.grant('other', token, { verification: 'client-only' }), 'placementId');
    expect(captureError(() => guard.grant('revive', 'missing', { verification: 'client-only' })).code).toBe(
      'NOT_FOUND',
    );
    expectInvalid(() => guard.consumeGrant(token, { verification: 'bogus' as 'client-only' }), 'grant.verification');
    expectInvalid(() => guard.consumeGrant('', {}), 'token');

    // 失败不消费 token
    expect(guard.consumeGrant(token, { placementId: 'revive' }).status).toBe('granted');
  });

  test('grant：AdRewardGrant 形状兼容、placementId/token 一致性校验', () => {
    const guard = new RewardGuard({ now: () => 7, placements: { revive: {} } });
    const { token } = guard.issueToken('revive');
    const result = guard.grant('revive', token, {
      verification: 'client-only',
      placementId: 'revive',
      token,
      payload: 'revive-1',
    });
    expect(result.status).toBe('granted');
    if (result.status !== 'granted') throw new Error('unreachable');
    expect(result.record).toEqual({
      token,
      placementId: 'revive',
      verification: 'client-only',
      payload: 'revive-1',
      grantedAtMs: 7,
    });

    const dup = guard.grant('revive', token, {
      verification: 'client-only',
      placementId: 'revive',
      payload: 'revive-1',
    });
    expect(dup.status).toBe('duplicate');
    if (dup.status === 'duplicate') expect(dup.payloadMatched).toBe(true);

    const other = guard.issueToken('revive');
    expectInvalid(
      () => guard.grant('revive', other.token, { verification: 'client-only', placementId: 'other' }),
      'grant.placementId',
    );
    expectInvalid(
      () => guard.grant('revive', other.token, { verification: 'client-only', token: 'nope' }),
      'grant.token',
    );
    expectInvalid(
      () => guard.grant('revive', other.token, { verification: 'nope' as 'client-only' }),
      'grant.verification',
    );
  });

  test('高价值奖励：server-verification-required 拒绝未服务端校验的发放', () => {
    // 红线 19：验签端口由持有服务端密钥的上层注入；仅认特定 receipt。
    const guard = new RewardGuard({
      now: () => 100,
      verifyReceipt: ({ receipt }) => receipt === 'server-receipt-1',
      placements: {
        high: { grantPolicy: { policy: 'server-verification-required' } },
        low: { grantPolicy: { policy: 'client-acknowledged' } },
      },
    });

    const tokenA = guard.issueToken('high').token;
    for (const verification of ['client-only', 'server-required'] as const) {
      const err = captureError(() => guard.grant('high', tokenA, { verification }));
      expect(err.code).toBe('CAPABILITY_UNAVAILABLE');
      expect(err.details).toMatchObject({
        placementId: 'high',
        requiredPolicy: 'server-verification-required',
        providedVerification: verification,
      });
      expect(err.hint).toBeDefined();
    }
    // 拒绝不消费 token
    expect(guard.getStats('high').grantedTokens).toBe(0);

    // server-verified 缺少 receipt → INVALID_ARGUMENT
    expectInvalid(() => guard.grant('high', tokenA, { verification: 'server-verified' }), 'grant.receipt');
    expectInvalid(
      () => guard.grant('high', tokenA, { verification: 'server-verified', receipt: '' }),
      'grant.receipt',
    );
    expect(guard.getStats('high').grantedTokens).toBe(0);

    // 带 receipt 才允许发放
    const granted = guard.grant('high', tokenA, {
      verification: 'server-verified',
      receipt: 'server-receipt-1',
      payload: { coins: 100 },
    });
    expect(granted.status).toBe('granted');
    if (granted.status !== 'granted') throw new Error('unreachable');
    expect(granted.record).toMatchObject({
      token: tokenA,
      placementId: 'high',
      verification: 'server-verified',
      receipt: 'server-receipt-1',
      grantedAtMs: 100,
    });
    expect(guard.getStats('high')).toMatchObject({ issuedTokens: 1, grantedTokens: 1 });

    // 重复回调（即使这次只有 client-only / payload 不同）不双发，仍幂等返回原记录
    const replay = guard.grant('high', tokenA, {
      verification: 'client-only',
      payload: { coins: 999 },
    });
    expect(replay.status).toBe('duplicate');
    if (replay.status !== 'duplicate') throw new Error('unreachable');
    expect(replay.record).toBe(granted.record);
    expect(replay.payloadMatched).toBe(false);

    // 低价值点位仍允许 client-only
    const lowToken = guard.issueToken('low').token;
    expect(guard.grant('low', lowToken, { verification: 'client-only' }).status).toBe('granted');
  });

  test('红线 19：server-verified 不可客户端自证——未注入验签端口一律 fail closed', () => {
    const noVerifier = new RewardGuard({
      now: () => 100,
      placements: { high: { grantPolicy: { policy: 'server-verification-required' } } },
    });
    const token = noVerifier.issueToken('high').token;
    const err = captureError(() =>
      noVerifier.grant('high', token, { verification: 'server-verified', receipt: 'any-nonempty-string' }),
    );
    expect(err.code).toBe('CAPABILITY_UNAVAILABLE');
    expect(err.details).toMatchObject({ path: 'options.verifyReceipt' });
    expect(noVerifier.getStats('high').grantedTokens).toBe(0);

    // 低价值点位也不能靠自报 server-verified + 任意 receipt 绕过验签端口
    const low = new RewardGuard({ now: () => 100, placements: { low: {} } });
    const lowToken = low.issueToken('low').token;
    const lowErr = captureError(() =>
      low.grant('low', lowToken, { verification: 'server-verified', receipt: 'forged' }),
    );
    expect(lowErr.code).toBe('CAPABILITY_UNAVAILABLE');
    expect(low.getStats('low').grantedTokens).toBe(0);
  });

  test('红线 19：验签失败 / 抛错不消费 token，验签通过才可发放', () => {
    let mode: 'accept' | 'reject' | 'throw' = 'reject';
    const seen: ReceiptVerificationContext[] = [];
    const guard = new RewardGuard({
      now: () => 100,
      verifyReceipt: (ctx) => {
        seen.push(ctx);
        if (mode === 'throw') throw new Error('verifier down');
        return mode === 'accept';
      },
      placements: { high: { grantPolicy: { policy: 'server-verification-required' } } },
    });

    const token = guard.issueToken('high').token;
    const bad = captureError(() =>
      guard.grant('high', token, { verification: 'server-verified', receipt: 'bad', payload: { coins: 5 } }),
    );
    expect(bad.code).toBe('CAPABILITY_UNAVAILABLE');
    expect(bad.details).toMatchObject({ path: 'grant.receipt' });
    expect(guard.getStats('high').grantedTokens).toBe(0);
    // 验签上下文绑定 token / placement / payload，供上层防重放与串位
    expect(seen[0]).toMatchObject({ receipt: 'bad', token, placementId: 'high', payload: { coins: 5 } });

    mode = 'throw';
    const thrown = captureError(() =>
      guard.grant('high', token, { verification: 'server-verified', receipt: 'x' }),
    );
    expect(thrown.code).toBe('INTERNAL');
    expect(guard.getStats('high').grantedTokens).toBe(0);

    mode = 'accept';
    expect(
      guard.grant('high', token, { verification: 'server-verified', receipt: 'valid' }).status,
    ).toBe('granted');
    expect(guard.getStats('high').grantedTokens).toBe(1);
  });

  test('options.verifyReceipt 非函数 → INVALID_ARGUMENT', () => {
    expectInvalid(
      () => new RewardGuard({ verifyReceipt: 'yes' as never }),
      'verifyReceipt',
    );
  });

  test('未注入时钟时 grant / consumeGrant 需要 now 参数', () => {
    const guard = new RewardGuard({ placements: { revive: {} } });
    const first = guard.issueToken('revive').token;
    expectInvalid(() => guard.grant('revive', first, { verification: 'client-only' }), 'now');
    expect(guard.grant('revive', first, { verification: 'client-only', now: 42 }).status).toBe('granted');

    const second = guard.issueToken('revive').token;
    expectInvalid(() => guard.consumeGrant(second), 'now');
    expect(guard.consumeGrant(second, { now: 43 }).status).toBe('granted');
  });
});

describe('RewardGuard 纯核心静态边界', () => {
  const filePath = resolve(import.meta.dir, '..', 'packages', 'core', 'src', 'reward-guard.ts');

  test('只导入 ./errors，无平台 / DOM / 时钟 / 随机 / 第三方 / 渠道名', () => {
    const source = readFileSync(filePath, 'utf8');
    const sourceFile = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

    const specifiers: string[] = [];
    const bannedIdentifiers = new Set(['window', 'document', 'navigator', 'localStorage', 'fetch']);
    const foundBanned: string[] = [];

    const visit = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        specifiers.push(node.moduleSpecifier.text);
      }
      if (ts.isIdentifier(node) && bannedIdentifiers.has(node.text)) {
        foundBanned.push(node.text);
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);

    expect(specifiers).toEqual(['./errors']);
    expect(foundBanned).toEqual([]);
    expect(source).not.toMatch(/Date\.now|performance\.now|Math\.random|new Date\(/);
    expect(source).not.toContain('@ventogame/');
    const lower = source.toLowerCase();
    for (const channel of ['wechat', 'douyin', 'poki', 'adsense', 'crazygames', 'gamedistribution', 'yandex']) {
      expect(lower).not.toContain(channel);
    }
  });
});
