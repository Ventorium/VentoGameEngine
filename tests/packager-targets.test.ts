/**
 * `@ventogame/packager` 目标/渠道解析与服务依赖测试（纯函数）。
 */

import { describe, expect, test } from 'bun:test';

import { EngineError } from '../packages/core/src/index';
import {
  BUILD_TARGET_MATRIX,
  PLATFORM_SERVICES,
  findBuildTargetMatrixEntry,
  formatAvailableBuildCombinations,
  listAvailableBuildCombinations,
  resolveBuildTarget,
  type PackagerManifest,
} from '../packages/packager/src/index';

function baseManifest(overrides: Partial<PackagerManifest> = {}): PackagerManifest {
  return {
    vento: '0.1',
    id: 'demo',
    name: 'Demo',
    entry: { uid: 'a1b2c3d4', path: 'scenes/main.scene.json' },
    targets: {
      web: { platform: 'browser', channel: 'none' },
      wechat: {
        platform: 'wechat',
        channel: 'wechat',
        subpackages: ['bundles/chapter1.bundle.json'],
      },
    },
    services: [],
    ...overrides,
  };
}

function capture(fn: () => unknown): EngineError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(EngineError);
    return error as EngineError;
  }
  throw new Error('期望抛出 EngineError，但没有抛错');
}

describe('packager 目标矩阵', () => {
  test('矩阵导出且只把 browser+none、wechat+wechat 标记为已实现', () => {
    expect(Array.isArray(BUILD_TARGET_MATRIX)).toBe(true);
    const implemented = BUILD_TARGET_MATRIX.filter((entry) => entry.status === 'implemented');
    expect(implemented.map((entry) => `${entry.platform}+${entry.channel}`).sort()).toEqual([
      'browser+none',
      'wechat+wechat',
    ]);

    const browser = findBuildTargetMatrixEntry('browser', 'none');
    expect(browser?.services).toEqual([]);
    expect(browser?.supportsSubpackages).toBe(false);

    const wechat = findBuildTargetMatrixEntry('wechat', 'wechat');
    expect(wechat?.services).toEqual(['ads']);
    expect(wechat?.supportsSubpackages).toBe(true);
    expect(wechat?.evidence).toContain('等级 1');
    expect(wechat?.evidence).toContain('真机未验证');

    expect(findBuildTargetMatrixEntry('browser', 'adsense')?.status).toBe('unimplemented');
    expect(findBuildTargetMatrixEntry('android-webview', 'admob-webview')?.status).toBe('unimplemented');
    expect(findBuildTargetMatrixEntry('douyin', 'douyin')?.status).toBe('unimplemented');
    expect(findBuildTargetMatrixEntry('browser', 'none')?.status).toBe('implemented');
  });

  test('可用组合列表与格式化只包含已实现组合', () => {
    const available = listAvailableBuildCombinations();
    expect(available.map((entry) => `${entry.platform}+${entry.channel}`)).toEqual(['browser+none', 'wechat+wechat']);
    const formatted = formatAvailableBuildCombinations();
    expect(formatted).toContain('browser+none');
    expect(formatted).toContain('wechat+wechat');
    expect(formatted).toContain('服务：ads');
    expect(formatted).not.toContain('adsense');
    expect(PLATFORM_SERVICES).toContain('ads');
    expect(PLATFORM_SERVICES).toContain('gameplay-state');
  });
});

describe('resolveBuildTarget：声明与选择', () => {
  test('按 targetName 选择声明目标并合并缺省字段', () => {
    const manifest = baseManifest();
    const target = resolveBuildTarget(manifest, { targetName: 'wechat' });
    expect(target).toMatchObject({
      targetName: 'wechat',
      platform: 'wechat',
      channel: 'wechat',
      backend: 'auto',
      minFeatureLevel: 0,
      deviceOrientation: 'portrait',
      subpackages: ['bundles/chapter1.bundle.json'],
      independentSubpackages: [],
      services: [],
      supportedServices: ['ads'],
      supportsSubpackages: true,
    });
  });

  test('按 platform+channel 匹配 targets 中的唯一条目', () => {
    const manifest = baseManifest();
    const web = resolveBuildTarget(manifest, { platform: 'browser', channel: 'none' });
    expect(web.targetName).toBe('web');
    expect(web.platform).toBe('browser');
    expect(web.supportsSubpackages).toBe(false);

    const wechat = resolveBuildTarget(manifest, { platform: 'wechat', channel: 'wechat' });
    expect(wechat.targetName).toBe('wechat');
  });

  test('channel 缺省为 none：platform 匹配仅声明 platform 的 target', () => {
    const manifest = baseManifest({
      targets: { web: { platform: 'browser' } },
    });
    const target = resolveBuildTarget(manifest, { platform: 'browser' });
    expect(target.channel).toBe('none');
    expect(target.targetName).toBe('web');
  });

  test('旧版 platforms 配置提供 backend/minFeatureLevel/subpackages 回退，target 字段优先', () => {
    const manifest = baseManifest({
      targets: {
        wechat: { platform: 'wechat', channel: 'wechat' },
        mini: {
          platform: 'wechat',
          channel: 'wechat',
          backend: 'webgl2',
          minFeatureLevel: 1,
          subpackages: ['bundles/chapter2.bundle.json'],
        },
      },
      platforms: {
        wechat: {
          backend: 'webgpu',
          minFeatureLevel: 2,
          subpackages: ['bundles/chapter1.bundle.json'],
          deviceOrientation: 'landscape',
        },
      },
    });
    const fallback = resolveBuildTarget(manifest, { targetName: 'wechat' });
    expect(fallback.backend).toBe('webgpu');
    expect(fallback.minFeatureLevel).toBe(2);
    expect(fallback.deviceOrientation).toBe('landscape');
    expect(fallback.subpackages).toEqual(['bundles/chapter1.bundle.json']);

    const explicit = resolveBuildTarget(manifest, { targetName: 'mini' });
    expect(explicit.backend).toBe('webgl2');
    expect(explicit.minFeatureLevel).toBe(1);
    expect(explicit.subpackages).toEqual(['bundles/chapter2.bundle.json']);
  });

  test('deviceOrientation 从 target 取，支持 orientation 别名，并回退到 manifest 级默认值', () => {
    const manifest = baseManifest({
      targets: {
        wechat: { platform: 'wechat', channel: 'wechat', deviceOrientation: 'landscape' },
        alt: { platform: 'wechat', channel: 'wechat', orientation: 'landscapeLeft' },
        fallback: { platform: 'wechat', channel: 'wechat' },
      },
    });
    expect(resolveBuildTarget(manifest, { targetName: 'wechat' }).deviceOrientation).toBe('landscape');
    expect(resolveBuildTarget(manifest, { targetName: 'alt' }).deviceOrientation).toBe('landscapeLeft');

    const rootLevel = baseManifest({
      deviceOrientation: 'landscape',
      targets: { wechat: { platform: 'wechat', channel: 'wechat' } },
    });
    expect(resolveBuildTarget(rootLevel, { targetName: 'wechat' }).deviceOrientation).toBe('landscape');

    const targetWins = baseManifest({
      deviceOrientation: 'landscape',
      targets: { wechat: { platform: 'wechat', channel: 'wechat', deviceOrientation: 'portrait' } },
    });
    expect(resolveBuildTarget(targetWins, { targetName: 'wechat' }).deviceOrientation).toBe('portrait');

    const conflict = baseManifest({ orientation: 'portrait', deviceOrientation: 'landscape' });
    expect(capture(() => resolveBuildTarget(conflict, { targetName: 'wechat' })).code).toBe('INVALID_ARGUMENT');
  });

  test('targetKey 是 targetName 的别名；两者冲突报错', () => {
    const manifest = baseManifest();
    expect(resolveBuildTarget(manifest, { targetKey: 'wechat' }).targetName).toBe('wechat');
    expect(resolveBuildTarget(manifest, { targetName: 'wechat', targetKey: 'wechat' }).targetName).toBe('wechat');
    const error = capture(() => resolveBuildTarget(manifest, { targetName: 'wechat', targetKey: 'web' }));
    expect(error.code).toBe('INVALID_ARGUMENT');
  });

  test('deviceOrientation 非法 / 别名冲突 → INVALID_ARGUMENT 带 path', () => {
    const bad = baseManifest({
      targets: { wechat: { platform: 'wechat', channel: 'wechat', deviceOrientation: 'diagonal' as never } },
    });
    const error = capture(() => resolveBuildTarget(bad, { targetName: 'wechat' }));
    expect(error.code).toBe('INVALID_ARGUMENT');
    expect(String(error.details?.['path'])).toContain('targets.wechat.deviceOrientation');

    const conflict = baseManifest({
      targets: {
        wechat: { platform: 'wechat', channel: 'wechat', orientation: 'portrait', deviceOrientation: 'landscape' },
      },
    });
    const conflictError = capture(() => resolveBuildTarget(conflict, { targetName: 'wechat' }));
    expect(conflictError.code).toBe('INVALID_ARGUMENT');
    expect(conflictError.message).toContain('冲突');
  });

  test('未知 targetName → NOT_FOUND，hint 列出已声明目标与可用组合', () => {
    const error = capture(() => resolveBuildTarget(baseManifest(), { targetName: 'nope' }));
    expect(error.code).toBe('NOT_FOUND');
    expect(error.message).toContain('nope');
    expect(error.hint).toContain('web（browser+none）');
    expect(error.hint).toContain('wechat（wechat+wechat）');
    expect(error.hint).toContain('browser+none');
    expect(error.hint).toContain('wechat+wechat');
    expect(error.details?.['declaredTargets']).toEqual(['web', 'wechat']);
  });

  test('manifest 未声明 targets → NOT_FOUND，hint 列出可用组合', () => {
    const manifest = baseManifest({ targets: undefined });
    const error = capture(() => resolveBuildTarget(manifest, { platform: 'browser', channel: 'none' }));
    expect(error.code).toBe('NOT_FOUND');
    expect(error.message).toContain('未声明 targets');
    expect(error.hint).toContain('browser+none');
    expect(error.hint).toContain('wechat+wechat');
    expect(error.details?.['declaredTargets']).toEqual([]);
  });

  test('platform+channel 未在 targets 中声明 → NOT_FOUND，列出已声明目标', () => {
    const manifest = baseManifest({ targets: { wechat: { platform: 'wechat', channel: 'wechat' } } });
    const error = capture(() => resolveBuildTarget(manifest, { platform: 'browser', channel: 'none' }));
    expect(error.code).toBe('NOT_FOUND');
    expect(error.message).toContain('browser+none');
    expect(error.hint).toContain('wechat（wechat+wechat）');
    expect(error.hint).toContain('browser+none');
  });

  test('多个 target 声明同一 platform+channel → INVALID_ARGUMENT 提示用 targetName', () => {
    const manifest = baseManifest({
      targets: {
        a: { platform: 'browser', channel: 'none' },
        b: { platform: 'browser', channel: 'none' },
      },
    });
    const error = capture(() => resolveBuildTarget(manifest, { platform: 'browser', channel: 'none' }));
    expect(error.code).toBe('INVALID_ARGUMENT');
    expect(error.message).toContain('a, b');
    expect(error.hint).toContain('--target');
  });

  test('选择器非法：缺省 / 同时指定 targetName+platform / 只有 channel / 非法标识符', () => {
    expect(capture(() => resolveBuildTarget(baseManifest(), {})).code).toBe('INVALID_ARGUMENT');
    expect(capture(() => resolveBuildTarget(baseManifest(), { channel: 'none' })).code).toBe('INVALID_ARGUMENT');
    expect(
      capture(() => resolveBuildTarget(baseManifest(), { targetName: 'web', platform: 'browser' })).code,
    ).toBe('INVALID_ARGUMENT');
    const badPlatform = capture(() => resolveBuildTarget(baseManifest(), { platform: 'Browser!' }));
    expect(badPlatform.code).toBe('INVALID_ARGUMENT');
    expect(String(badPlatform.details?.['path'])).toBe('platform');
  });
});

describe('resolveBuildTarget：矩阵与服务能力门禁', () => {
  test('已登记但未实现的组合 → CAPABILITY_UNAVAILABLE，hint 列可用组合', () => {
    const manifest = baseManifest({
      targets: { webAds: { platform: 'browser', channel: 'adsense' } },
    });
    const error = capture(() => resolveBuildTarget(manifest, { targetName: 'webAds' }));
    expect(error.code).toBe('CAPABILITY_UNAVAILABLE');
    expect(error.message).toContain('browser+adsense');
    expect(error.message).toContain('尚未实现');
    expect(error.hint).toContain('browser+none');
    expect(error.hint).toContain('wechat+wechat');
    expect(error.details?.['availableCombinations']).toBeDefined();
  });

  test('未登记组合与未实现平台 → CAPABILITY_UNAVAILABLE', () => {
    const manifest = baseManifest({
      targets: {
        weird: { platform: 'wechat', channel: 'poki' },
        android: { platform: 'android-webview', channel: 'none' },
        douyin: { platform: 'douyin', channel: 'douyin' },
      },
    });
    for (const targetName of ['weird', 'android', 'douyin']) {
      const error = capture(() => resolveBuildTarget(manifest, { targetName }));
      expect(error.code).toBe('CAPABILITY_UNAVAILABLE');
      expect(error.hint).toContain('browser+none');
      expect(error.hint).toContain('wechat+wechat');
    }
  });

  test('browser+none 不提供任何平台服务：声明 ads 等服务即失败', () => {
    const manifest = baseManifest({ services: ['ads'] });
    const error = capture(() => resolveBuildTarget(manifest, { targetName: 'web' }));
    expect(error.code).toBe('CAPABILITY_UNAVAILABLE');
    expect(error.message).toContain('ads');
    expect(error.hint).toContain('该组合可用服务：无');
    expect(error.hint).toContain('wechat+wechat');
    expect(error.details?.['missingServices']).toEqual(['ads']);

    for (const service of ['account', 'commerce', 'update', 'remote-assets', 'compliance', 'social', 'analytics', 'gameplay-state']) {
      const failing = baseManifest({ services: [service] });
      expect(capture(() => resolveBuildTarget(failing, { targetName: 'web' })).code).toBe('CAPABILITY_UNAVAILABLE');
    }
  });

  test('wechat+wechat 只提供 ads：声明 ads 通过，声明 account/remote-assets 等失败', () => {
    const withAds = baseManifest({ services: ['ads'] });
    const resolved = resolveBuildTarget(withAds, { targetName: 'wechat' });
    expect(resolved.services).toEqual(['ads']);
    expect(resolved.supportedServices).toEqual(['ads']);

    const withAccount = baseManifest({ services: ['ads', 'account', 'compliance'] });
    const error = capture(() => resolveBuildTarget(withAccount, { targetName: 'wechat' }));
    expect(error.code).toBe('CAPABILITY_UNAVAILABLE');
    expect(error.message).toContain('account');
    expect(error.message).toContain('compliance');
    expect(error.message).not.toContain('ads,');
    expect(error.hint).toContain('该组合可用服务：ads');
    expect(error.details?.['missingServices']).toEqual(['account', 'compliance']);
  });

  test('browser target 声明 subpackages → CAPABILITY_UNAVAILABLE', () => {
    const manifest = baseManifest({
      targets: {
        web: { platform: 'browser', channel: 'none', subpackages: ['bundles/chapter1.bundle.json'] },
      },
    });
    const error = capture(() => resolveBuildTarget(manifest, { targetName: 'web' }));
    expect(error.code).toBe('CAPABILITY_UNAVAILABLE');
    expect(String(error.details?.['path'])).toContain('targets.web.subpackages');
  });

  test('independentSubpackages 必须是 subpackages 的子集', () => {
    const manifest = baseManifest({
      targets: {
        wechat: {
          platform: 'wechat',
          channel: 'wechat',
          subpackages: ['bundles/chapter1.bundle.json'],
          independentSubpackages: ['bundles/other.bundle.json'],
        },
      },
    });
    const error = capture(() => resolveBuildTarget(manifest, { targetName: 'wechat' }));
    expect(error.code).toBe('INVALID_ARGUMENT');
    expect(error.message).toContain('independentSubpackages');
  });
});

describe('manifest 字段校验与输入不可变', () => {
  test('非法 services / target 未知字段 / 非法 target 名 / 非法 backend / minFeatureLevel', () => {
    const unknownService = baseManifest({ services: ['bogus'] });
    expect(capture(() => resolveBuildTarget(unknownService, { targetName: 'web' })).code).toBe('INVALID_ARGUMENT');

    const duplicateService = baseManifest({ services: ['ads', 'ads'] });
    expect(capture(() => resolveBuildTarget(duplicateService, { targetName: 'web' })).code).toBe('INVALID_ARGUMENT');

    const unknownField = baseManifest({
      targets: { web: { platform: 'browser', channel: 'none', channal: 'x' } as never },
    });
    const unknownError = capture(() => resolveBuildTarget(unknownField, { targetName: 'web' }));
    expect(unknownError.code).toBe('INVALID_ARGUMENT');
    expect(String(unknownError.details?.['path'])).toContain('targets.web.channal');

    const badTargetName = baseManifest({
      targets: { '../evil': { platform: 'browser', channel: 'none' } },
    });
    expect(capture(() => resolveBuildTarget(badTargetName, { targetName: 'web' })).code).toBe('INVALID_ARGUMENT');

    const badBackend = baseManifest({
      targets: { web: { platform: 'browser', channel: 'none', backend: 'vulkan' as never } },
    });
    expect(capture(() => resolveBuildTarget(badBackend, { targetName: 'web' })).code).toBe('INVALID_ARGUMENT');

    const badLevel = baseManifest({
      targets: { web: { platform: 'browser', channel: 'none', minFeatureLevel: 4 } },
    });
    expect(capture(() => resolveBuildTarget(badLevel, { targetName: 'web' })).code).toBe('INVALID_ARGUMENT');
  });

  test('resolveBuildTarget 不修改输入 manifest（含 targets/platforms/services 数组）', () => {
    const manifest = baseManifest({ services: ['ads'] });
    const snapshot = JSON.stringify(manifest);
    resolveBuildTarget(manifest, { targetName: 'wechat' });
    expect(JSON.stringify(manifest)).toBe(snapshot);
  });
});
