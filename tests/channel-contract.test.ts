/**
 * `@ventogame/channel-contract` 测试工具包自检：
 * - 断言辅助函数正例通过、反例被检出（违反契约的结果必须被拒绝）；
 * - 静态边界：只依赖 `@ventogame/platform-services` + `bun:test`，无运行时/引擎/DOM/Node/
 *   随机/墙钟/计时器依赖；测试工具包不得进入运行包；
 * - `@ventogame/channel-mock/contract` 兼容重导出指向同一共享实现。
 */

import { describe, expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ADS_CONTRACT_NOT_SHOWN_REASONS,
  ADS_CONTRACT_SHOW_OUTCOMES,
  assertValidAdResult,
  assertValidBannerResult,
  assertValidCapability,
  assertValidServiceError,
  assertValidVoidResult,
  runAdsContractSuite as sharedRunAdsContractSuite,
} from '../packages/channel-contract/src/index';
import {
  runAdsContractSuite as legacyRunAdsContractSuite,
} from '../packages/channel-mock/src/contract';
import type {
  AdPlacementDeclaration,
  AdsCapabilities,
  Capability,
  ServiceError,
} from '../packages/platform-services/src/index';

const CONTRACT_DIR = fileURLToPath(new URL('../packages/channel-contract/', import.meta.url));
const SRC_DIR = join(CONTRACT_DIR, 'src');

function caps(overrides: Partial<AdsCapabilities> = {}): AdsCapabilities {
  return {
    rewarded: { status: 'available' },
    interstitial: { status: 'available' },
    banner: { status: 'available' },
    serverVerifiedReward: { status: 'unavailable', reason: 'REQUIRES_SERVER' },
    rewardConfirmUi: { status: 'unavailable', reason: 'NOT_SUPPORTED' },
    ...overrides,
  };
}

const CLIENT_PLACEMENT: AdPlacementDeclaration = {
  id: 'battle.revive',
  type: 'rewarded',
  trigger: '复活',
  reward: { kind: 'revive', grant: { policy: 'client-acknowledged' } },
};

const SERVER_PLACEMENT: AdPlacementDeclaration = {
  id: 'shop-bonus',
  type: 'rewarded',
  trigger: '商店奖励',
  reward: { kind: 'gold', grant: { policy: 'server-verification-required' } },
};

const INTERSTITIAL_PLACEMENT: AdPlacementDeclaration = {
  id: 'stage-clear',
  type: 'interstitial',
  trigger: '结算',
};

describe('契约断言正例（合法结构必须通过）', () => {
  test('Capability 四种状态', () => {
    const values: Capability[] = [
      { status: 'available' },
      { status: 'unavailable', reason: 'NOT_SUPPORTED' },
      { status: 'degraded', reason: 'UNKNOWN', fallback: 'client-only' },
      { status: 'opt-in', extension: 'channel.extensions.foo' },
    ];
    for (const value of values) {
      expect(() => assertValidCapability(value)).not.toThrow();
    }
  });

  test('ServiceError 合法结构', () => {
    const error: ServiceError = {
      code: 'AD_NOT_READY',
      service: 'ads',
      message: 'not ready',
      hint: 'preload first',
      details: { placementId: 'x' },
      platformCode: 1004,
      platformMessage: 'no ad',
    };
    expect(() => assertValidServiceError(error)).not.toThrow();
  });

  test('四态合法结构（viewed / dismissed / not_shown / error）', () => {
    const c = caps();
    expect(() =>
      assertValidAdResult(
        { outcome: 'viewed', placementId: 'battle.revive', reward: { verification: 'client-only', placementId: 'battle.revive' } },
        CLIENT_PLACEMENT,
        c,
      ),
    ).not.toThrow();
    expect(() =>
      assertValidAdResult(
        {
          outcome: 'viewed',
          placementId: 'shop-bonus',
          reward: { verification: 'server-required', placementId: 'shop-bonus', token: 'tok' },
          platformCode: 1000,
          platformMessage: 'ok',
        },
        SERVER_PLACEMENT,
        c,
      ),
    ).not.toThrow();
    expect(() =>
      assertValidAdResult(
        {
          outcome: 'viewed',
          placementId: 'shop-bonus',
          reward: { verification: 'server-verified', placementId: 'shop-bonus', receipt: 'rcpt' },
        },
        SERVER_PLACEMENT,
        caps({ serverVerifiedReward: { status: 'available' } }),
      ),
    ).not.toThrow();
    expect(() =>
      assertValidAdResult(
        { outcome: 'viewed', placementId: 'stage-clear', reward: { verification: 'client-only', placementId: 'stage-clear' } },
        INTERSTITIAL_PLACEMENT,
        c,
      ),
    ).not.toThrow();
    expect(() => assertValidAdResult({ outcome: 'dismissed', placementId: 'battle.revive' }, CLIENT_PLACEMENT, c)).not.toThrow();
    expect(() =>
      assertValidAdResult({ outcome: 'not_shown', placementId: 'battle.revive', reason: 'no-fill', platformCode: 1004 }, CLIENT_PLACEMENT, c),
    ).not.toThrow();
    expect(() =>
      assertValidAdResult(
        {
          outcome: 'error',
          placementId: 'battle.revive',
          error: { code: 'PLATFORM_ERROR', service: 'ads', message: 'boom' },
          platformCode: 1003,
        },
        CLIENT_PLACEMENT,
        c,
      ),
    ).not.toThrow();
  });

  test('ServiceResult / BannerResult 合法结构', () => {
    expect(() => assertValidVoidResult({ ok: true, value: undefined })).not.toThrow();
    expect(() =>
      assertValidVoidResult({ ok: false, error: { code: 'INVALID_ARGUMENT', service: 'ads', message: 'bad' } }),
    ).not.toThrow();
    expect(() => assertValidBannerResult({ ok: true, value: { id: 'wx-banner-1' } })).not.toThrow();
    expect(() =>
      assertValidBannerResult({ ok: false, error: { code: 'AD_NOT_READY', service: 'ads', message: 'not ready' } }),
    ).not.toThrow();
  });
});

describe('契约断言反例（违反契约必须被检出）', () => {
  test('Capability 非法（缺 reason / fallback / extension）', () => {
    expect(() => assertValidCapability({ status: 'unavailable' })).toThrow();
    expect(() => assertValidCapability({ status: 'degraded', reason: 'UNKNOWN' })).toThrow();
    expect(() => assertValidCapability({ status: 'opt-in' })).toThrow();
    expect(() => assertValidCapability({ status: 'weird' })).toThrow();
  });

  test('ServiceError 非法（错误码不在允许集合 / service 非 ads / message 为空）', () => {
    expect(() => assertValidServiceError({ code: 'NOT_A_CODE', service: 'ads', message: 'x' })).toThrow();
    expect(() => assertValidServiceError({ code: 'INTERNAL', service: 'account', message: 'x' })).toThrow();
    expect(() => assertValidServiceError({ code: 'INTERNAL', service: 'ads', message: '' })).toThrow();
    expect(() => assertValidServiceError('nope')).toThrow();
  });

  test('四态非法结构 / boolean 压缩 / 错误 reward 策略', () => {
    const c = caps();
    // 顶层 boolean 字段（把结果压成 boolean）
    expect(() =>
      assertValidAdResult(
        { outcome: 'viewed', placementId: 'battle.revive', rewarded: true, reward: { verification: 'client-only', placementId: 'battle.revive' } },
        CLIENT_PLACEMENT,
        c,
      ),
    ).toThrow();
    // viewed 缺 reward
    expect(() => assertValidAdResult({ outcome: 'viewed', placementId: 'battle.revive' }, CLIENT_PLACEMENT, c)).toThrow();
    // viewed 带 reason / error
    expect(() =>
      assertValidAdResult(
        { outcome: 'viewed', placementId: 'battle.revive', reason: 'no-fill', reward: { verification: 'client-only', placementId: 'battle.revive' } },
        CLIENT_PLACEMENT,
        c,
      ),
    ).toThrow();
    // dismissed 带 reward
    expect(() =>
      assertValidAdResult(
        { outcome: 'dismissed', placementId: 'battle.revive', reward: { verification: 'client-only', placementId: 'battle.revive' } },
        CLIENT_PLACEMENT,
        c,
      ),
    ).toThrow();
    // not_shown 非法 reason / 带 reward
    expect(() => assertValidAdResult({ outcome: 'not_shown', placementId: 'battle.revive', reason: 'nope' }, CLIENT_PLACEMENT, c)).toThrow();
    expect(() =>
      assertValidAdResult(
        { outcome: 'not_shown', placementId: 'battle.revive', reason: 'no-fill', reward: { verification: 'client-only', placementId: 'battle.revive' } },
        CLIENT_PLACEMENT,
        c,
      ),
    ).toThrow();
    // error 缺 error / 非法 code
    expect(() => assertValidAdResult({ outcome: 'error', placementId: 'battle.revive' }, CLIENT_PLACEMENT, c)).toThrow();
    expect(() =>
      assertValidAdResult(
        { outcome: 'error', placementId: 'battle.revive', error: { code: 'NOPE', service: 'ads', message: 'x' } },
        CLIENT_PLACEMENT,
        c,
      ),
    ).toThrow();
    // 未知 outcome
    expect(() => assertValidAdResult({ outcome: 'maybe', placementId: 'battle.revive' }, CLIENT_PLACEMENT, c)).toThrow();
    // placementId 与声明的点位不一致
    expect(() =>
      assertValidAdResult({ outcome: 'dismissed', placementId: 'other' }, CLIENT_PLACEMENT, c),
    ).toThrow();
  });

  test('reward grant 策略 / server-verified 能力诚实校验', () => {
    const noServerCap = caps();
    const serverCap = caps({ serverVerifiedReward: { status: 'available' } });
    // 能力不可用时返回 server-verified
    expect(() =>
      assertValidAdResult(
        {
          outcome: 'viewed',
          placementId: 'shop-bonus',
          reward: { verification: 'server-verified', placementId: 'shop-bonus', receipt: 'fake' },
        },
        SERVER_PLACEMENT,
        noServerCap,
      ),
    ).toThrow();
    // client-acknowledged 点位返回 server-required
    expect(() =>
      assertValidAdResult(
        {
          outcome: 'viewed',
          placementId: 'battle.revive',
          reward: { verification: 'server-required', placementId: 'battle.revive', token: 'tok' },
        },
        CLIENT_PLACEMENT,
        noServerCap,
      ),
    ).toThrow();
    // server-verification-required 点位返回 client-only
    expect(() =>
      assertValidAdResult(
        {
          outcome: 'viewed',
          placementId: 'shop-bonus',
          reward: { verification: 'client-only', placementId: 'shop-bonus' },
        },
        SERVER_PLACEMENT,
        noServerCap,
      ),
    ).toThrow();
    // server-verified 用于 client-acknowledged 点位（即使能力可用）
    expect(() =>
      assertValidAdResult(
        {
          outcome: 'viewed',
          placementId: 'battle.revive',
          reward: { verification: 'server-verified', placementId: 'battle.revive', receipt: 'rcpt' },
        },
        CLIENT_PLACEMENT,
        serverCap,
      ),
    ).toThrow();
    // server-required 缺 token / 空 token
    expect(() =>
      assertValidAdResult(
        {
          outcome: 'viewed',
          placementId: 'shop-bonus',
          reward: { verification: 'server-required', placementId: 'shop-bonus', token: '' },
        },
        SERVER_PLACEMENT,
        noServerCap,
      ),
    ).toThrow();
    // 插屏返回 server-required / server-verified
    expect(() =>
      assertValidAdResult(
        {
          outcome: 'viewed',
          placementId: 'stage-clear',
          reward: { verification: 'server-required', placementId: 'stage-clear', token: 't' },
        },
        INTERSTITIAL_PLACEMENT,
        serverCap,
      ),
    ).toThrow();
  });

  test('ServiceResult / BannerResult 非法结构', () => {
    expect(() => assertValidVoidResult({ ok: true, value: 'unexpected' })).toThrow();
    expect(() => assertValidVoidResult({ ok: false })).toThrow();
    expect(() => assertValidVoidResult({ ok: 'true' })).toThrow();
    expect(() => assertValidBannerResult({ ok: true, value: { id: 'a', extra: 1 } })).toThrow();
    expect(() => assertValidBannerResult({ ok: true, value: { id: '' } })).toThrow();
    expect(() => assertValidBannerResult({ ok: false, value: { id: 'a' } })).toThrow();
  });

  test('契约常量与 platform-services 枚举一致', () => {
    expect(ADS_CONTRACT_SHOW_OUTCOMES).toEqual(['viewed', 'dismissed', 'not_shown', 'error']);
    expect(ADS_CONTRACT_NOT_SHOWN_REASONS).toEqual([
      'no-fill',
      'not-ready',
      'frequency-capped',
      'startup-blocked',
      'placement-disabled',
      'confirm-declined',
      'unknown',
    ]);
  });
});

describe('兼容重导出与静态边界', () => {
  test('@ventogame/channel-mock/contract 重导出同一共享实现', () => {
    expect(legacyRunAdsContractSuite).toBe(sharedRunAdsContractSuite);
  });

  test('package.json 仅依赖 @ventogame/platform-services，无 dev/peer 依赖', () => {
    const pkg = JSON.parse(readFileSync(join(CONTRACT_DIR, 'package.json'), 'utf8')) as Record<string, unknown>;
    expect(pkg['name']).toBe('@ventogame/channel-contract');
    expect(pkg['private']).toBe(true);
    expect(pkg['type']).toBe('module');
    expect(Object.keys(pkg['dependencies'] as Record<string, unknown>)).toEqual([
      '@ventogame/platform-services',
    ]);
    expect(pkg['devDependencies']).toBeUndefined();
    expect(pkg['peerDependencies']).toBeUndefined();
    const exportsField = pkg['exports'] as Record<string, unknown>;
    expect(exportsField['.']).toBe('./src/index.ts');
    expect(exportsField['./contract']).toBe('./src/contract.ts');
  });

  test('源码只导入相对路径 / platform-services / bun:test；不依赖 engine/core/DOM/Node/计时器/随机', () => {
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir)) {
        const full = join(dir, entry);
        if (statSync(full).isDirectory()) {
          walk(full);
        } else if (entry.endsWith('.ts')) {
          files.push(full);
        }
      }
    };
    walk(SRC_DIR);
    const relFiles = files.map((file) => relative(SRC_DIR, file).split(sep).join('/'));
    expect(relFiles).toContain('index.ts');
    expect(relFiles).toContain('contract.ts');
    expect(existsSync(join(CONTRACT_DIR, 'README.md'))).toBe(true);

    const forbidden: readonly [string, RegExp][] = [
      ['Date', /\bDate\b/],
      ['Math.random', /\bMath\.random\b/],
      ['setTimeout', /\bsetTimeout\b/],
      ['setInterval', /\bsetInterval\b/],
      ['setImmediate', /\bsetImmediate\b/],
      ['requestAnimationFrame', /\brequestAnimationFrame\b/],
      ['performance.now', /\bperformance\.now\b/],
      ['fetch(', /\bfetch\s*\(/],
      ['XMLHttpRequest', /\bXMLHttpRequest\b/],
      ['localStorage', /\blocalStorage\b/],
      ['document.', /\bdocument\./],
      ['window.', /\bwindow\./],
      ['globalThis', /\bglobalThis\b/],
      ['process', /\bprocess\./],
    ];

    for (const file of files) {
      const rel = relative(SRC_DIR, file).split(sep).join('/');
      const source = readFileSync(file, 'utf8');
      const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
      const fromPattern = /\bfrom\s+['"]([^'"]+)['"]/g;
      const sideEffectPattern = /\bimport\s+['"]([^'"]+)['"]/g;
      for (const pattern of [fromPattern, sideEffectPattern]) {
        for (const match of code.matchAll(pattern)) {
          const specifier = match[1];
          if (specifier === undefined || specifier.startsWith('./') || specifier.startsWith('../')) {
            continue;
          }
          expect(
            specifier === '@ventogame/platform-services' || specifier === 'bun:test',
            `${rel} 导入了不允许的模块：${specifier}`,
          ).toBe(true);
        }
      }
      expect(code.includes('packages/engine'), `${rel} 不得依赖 engine`).toBe(false);
      expect(code.includes('packages/core'), `${rel} 不得依赖 core`).toBe(false);
      expect(code.includes('packages/agent-sdk'), `${rel} 不得依赖 agent-sdk`).toBe(false);
      for (const [label, pattern] of forbidden) {
        expect(pattern.test(code), `${rel} 出现禁止 API：${label}`).toBe(false);
      }
    }

    // 测试工具包必须包含 bun:test，且 index.ts 重导出 ./contract（测试包入口，非运行入口）
    expect(readFileSync(join(SRC_DIR, 'contract.ts'), 'utf8')).toContain("from 'bun:test'");
    expect(readFileSync(join(SRC_DIR, 'index.ts'), 'utf8')).toContain("from './contract'");

    const readme = readFileSync(join(CONTRACT_DIR, 'README.md'), 'utf8');
    for (const keyword of ['仅用于测试', '运行包', 'runAdsContractSuite', 'bun:test', '契约覆盖', 'driver']) {
      expect(readme.includes(keyword), `README 缺少关键内容：${keyword}`).toBe(true);
    }
  });
});
