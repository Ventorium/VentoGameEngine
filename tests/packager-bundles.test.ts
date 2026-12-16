/**
 * `@ventogame/packager` 分包规划 / preloadWith / 预算测试（纯函数）。
 */

import { describe, expect, test } from 'bun:test';

import { EngineError } from '../packages/core/src/index';
import {
  WECHAT_PACKAGE_LIMITS,
  normalizeBundles,
  planPackage,
  resolveBuildTarget,
  type PackagerManifest,
  type PackageBundle,
  type ResolvedBuildTarget,
} from '../packages/packager/src/index';

function manifestWith(overrides: Partial<PackagerManifest> = {}): PackagerManifest {
  return {
    vento: '0.1',
    id: 'demo',
    name: 'Demo',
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

function bundle(overrides: Partial<PackageBundle> & { id: string }): PackageBundle {
  return {
    version: 1,
    name: overrides.id,
    delivery: 'bundled',
    priority: 1,
    estimatedBytes: 100,
    includes: [],
    preloadWith: null,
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

function planWith(
  manifest: PackagerManifest,
  bundles: readonly PackageBundle[],
  targetName = 'wechat',
): ReturnType<typeof planPackage> {
  const target = resolveBuildTarget(manifest, { targetName });
  return planPackage({ manifest, bundles, target });
}

describe('分包分类与根目录推导', () => {
  test('bundled → main，subpackage → subpackages，remote → remote（按 id 排序）', () => {
    const manifest = manifestWith({
      targets: {
        wechat: {
          platform: 'wechat',
          channel: 'wechat',
          subpackages: ['bundles/chapter1.bundle.json'],
        },
      },
    });
    const plan = planWith(manifest, [
      bundle({ id: 'z-main', delivery: 'bundled', estimatedBytes: 120 }),
      bundle({ id: 'a-main', delivery: 'bundled', estimatedBytes: 80 }),
      bundle({ id: 'chapter1', delivery: 'subpackage', estimatedBytes: 200 }),
      bundle({ id: 'far', delivery: 'remote', estimatedBytes: 300 }),
    ]);
    expect(plan.classification.main.map((item) => item.id)).toEqual(['a-main', 'z-main']);
    expect(plan.classification.subpackages.map((item) => item.name)).toEqual(['chapter1']);
    expect(plan.classification.subpackages[0]).toMatchObject({
      name: 'chapter1',
      root: 'subpackages/chapter1/',
      independent: false,
      estimatedBytes: 200,
    });
    expect(plan.classification.remote.map((item) => item.id)).toEqual(['far']);
    expect(plan.budget.mainBytes).toBe(200);
    expect(plan.budget.totalBytes).toBe(400);
    expect(plan.budget.remoteBytes).toBe(300);
    expect(plan.documents.remoteBundles.bundles.map((item) => item.id)).toEqual(['far']);
    expect(plan.documents.remoteBundles.bundles[0]?.delivery).toBe('remote');
  });

  test('delivery 缺省 bundled；path 缺省推导为 bundles/<id>.bundle.json；name 缺省用 id', () => {
    const plan = planWith(manifestWith({ targets: { wechat: { platform: 'wechat', channel: 'wechat' } } }), [
      { id: 'core' },
    ]);
    expect(plan.classification.main).toHaveLength(1);
    expect(plan.classification.main[0]).toMatchObject({
      id: 'core',
      path: 'bundles/core.bundle.json',
      name: 'core',
      delivery: 'bundled',
      priority: null,
      estimatedBytes: 0,
    });
    expect(plan.warnings.map((item) => item.code).sort()).toEqual(['ESTIMATED_BYTES_MISSING', 'PRIORITY_MISSING']);
  });

  test('显式 path 保留，且 subpackages 按 path 匹配', () => {
    const manifest = manifestWith({
      targets: {
        wechat: {
          platform: 'wechat',
          channel: 'wechat',
          subpackages: ['bundles/chapters/ch1.bundle.json'],
        },
      },
    });
    const plan = planWith(manifest, [
      bundle({ id: 'ch1', path: 'bundles/chapters/ch1.bundle.json', delivery: 'subpackage' }),
    ]);
    expect(plan.classification.subpackages[0]?.root).toBe('subpackages/ch1/');
    expect(plan.classification.subpackages[0]?.bundle.path).toBe('bundles/chapters/ch1.bundle.json');
  });

  test('多个分包按 root/name 稳定排序（与声明顺序无关）', () => {
    const manifest = manifestWith({
      targets: {
        wechat: {
          platform: 'wechat',
          channel: 'wechat',
          subpackages: ['bundles/zeta.bundle.json', 'bundles/alpha.bundle.json'],
        },
      },
    });
    const plan = planWith(manifest, [
      bundle({ id: 'zeta', delivery: 'subpackage' }),
      bundle({ id: 'alpha', delivery: 'subpackage' }),
    ]);
    expect(plan.classification.subpackages.map((item) => item.root)).toEqual([
      'subpackages/alpha/',
      'subpackages/zeta/',
    ]);
    expect(plan.documents.gameConfig?.subpackages?.map((item) => item.name)).toEqual(['alpha', 'zeta']);
  });

  test('独立分包声明输出 independent: true，且普通分包不出现 false', () => {
    const manifest = manifestWith({
      targets: {
        wechat: {
          platform: 'wechat',
          channel: 'wechat',
          subpackages: ['bundles/chapter1.bundle.json', 'bundles/chapter2.bundle.json'],
          independentSubpackages: ['bundles/chapter2.bundle.json'],
        },
      },
    });
    const plan = planWith(manifest, [
      bundle({ id: 'chapter1', delivery: 'subpackage' }),
      bundle({ id: 'chapter2', delivery: 'subpackage' }),
    ]);
    expect(plan.documents.gameConfig?.subpackages).toEqual([
      { name: 'chapter1', root: 'subpackages/chapter1/' },
      { name: 'chapter2', root: 'subpackages/chapter2/', independent: true },
    ]);
    expect(plan.budget.subpackages[0]?.limitBytes).toBeNull();
    expect(plan.budget.subpackages[1]?.limitBytes).toBe(WECHAT_PACKAGE_LIMITS.independentSubpackageBytes);
  });
});

describe('subpackages 列表校验', () => {
  test('列出的 bundle 不存在 → NOT_FOUND', () => {
    const manifest = manifestWith({
      targets: {
        wechat: {
          platform: 'wechat',
          channel: 'wechat',
          subpackages: ['bundles/missing.bundle.json'],
        },
      },
    });
    const target = resolveBuildTarget(manifest, { targetName: 'wechat' });
    const error = capture(() => planPackage({ manifest, bundles: [], target }));
    expect(error.code).toBe('NOT_FOUND');
    expect(error.message).toContain('bundles/missing.bundle.json');
    expect(error.hint).toContain('可引用');
  });

  test('列出的 bundle delivery 不是 subpackage → INVALID_ARGUMENT', () => {
    const manifest = manifestWith();
    const target = resolveBuildTarget(manifest, { targetName: 'wechat' });
    const error = capture(() =>
      planPackage({ manifest, bundles: [bundle({ id: 'chapter1', delivery: 'bundled' })], target }),
    );
    expect(error.code).toBe('INVALID_ARGUMENT');
    expect(error.message).toContain('delivery');
    expect(String(error.details?.['pointer'])).toContain('/subpackages/0');
  });

  test('有 delivery=subpackage 的 bundle 未列入 target.subpackages → INVALID_ARGUMENT', () => {
    const manifest = manifestWith();
    const target = resolveBuildTarget(manifest, { targetName: 'wechat' });
    const error = capture(() =>
      planPackage({
        manifest,
        bundles: [
          bundle({ id: 'chapter1', delivery: 'subpackage' }),
          bundle({ id: 'chapter2', path: 'bundles/chapter2.bundle.json', delivery: 'subpackage' }),
        ],
        target,
      }),
    );
    expect(error.code).toBe('INVALID_ARGUMENT');
    expect(error.message).toContain('chapter2');
    expect(error.details?.['unlisted']).toEqual(['bundles/chapter2.bundle.json']);
  });

  test('target.subpackages 重复路径 → INVALID_ARGUMENT', () => {
    const manifest = manifestWith();
    const target: ResolvedBuildTarget = {
      ...resolveBuildTarget(manifest, { targetName: 'wechat' }),
      subpackages: ['bundles/chapter1.bundle.json', 'bundles/chapter1.bundle.json'],
    };
    const error = capture(() =>
      planPackage({ manifest, bundles: [bundle({ id: 'chapter1', delivery: 'subpackage' })], target }),
    );
    expect(error.code).toBe('INVALID_ARGUMENT');
    expect(error.message).toContain('重复');
  });

  test('独立分包不能声明 preloadWith → INVALID_ARGUMENT', () => {
    const manifest = manifestWith({
      targets: {
        wechat: {
          platform: 'wechat',
          channel: 'wechat',
          subpackages: ['bundles/chapter1.bundle.json'],
          independentSubpackages: ['bundles/chapter1.bundle.json'],
        },
      },
    });
    const target = resolveBuildTarget(manifest, { targetName: 'wechat' });
    const error = capture(() =>
      planPackage({
        manifest,
        bundles: [
          bundle({ id: 'main' }),
          bundle({
            id: 'chapter1',
            delivery: 'subpackage',
            preloadWith: { uid: 'a1b2c3d4', path: 'bundles/main.bundle.json' },
          }),
        ],
        target,
      }),
    );
    expect(error.code).toBe('INVALID_ARGUMENT');
    expect(error.message).toContain('独立分包');
  });

  test('browser 平台不支持 subpackage delivery → CAPABILITY_UNAVAILABLE', () => {
    const manifest = manifestWith();
    const target = resolveBuildTarget(manifest, { targetName: 'web' });
    const error = capture(() =>
      planPackage({
        manifest,
        bundles: [bundle({ id: 'chapter1', delivery: 'subpackage' })],
        target,
      }),
    );
    expect(error.code).toBe('CAPABILITY_UNAVAILABLE');
    expect(error.message).toContain('browser');
    expect(error.hint).toContain('bundled');
  });

  test('browser 平台可正常规划 bundled + remote，无平台分包', () => {
    const manifest = manifestWith();
    const plan = planWith(
      manifest,
      [
        bundle({ id: 'main', delivery: 'bundled' }),
        bundle({ id: 'far', delivery: 'remote' }),
      ],
      'web',
    );
    expect(plan.classification.main.map((item) => item.id)).toEqual(['main']);
    expect(plan.classification.subpackages).toEqual([]);
    expect(plan.classification.remote.map((item) => item.id)).toEqual(['far']);
    expect(plan.budget.passed).toBe(true);
    expect(plan.budget.limits).toEqual({
      mainBytes: null,
      totalBytes: null,
      independentSubpackageBytes: null,
      ordinarySubpackageBytes: null,
    });
    expect(plan.budget.limitsSource).toBeNull();
    expect(plan.documents.gameConfig).toBeUndefined();
  });
});

describe('preloadWith 校验', () => {
  test('引用不存在 → NOT_FOUND；自引用 → INVALID_ARGUMENT', () => {
    const manifest = manifestWith({ targets: { wechat: { platform: 'wechat', channel: 'wechat' } } });
    const target = resolveBuildTarget(manifest, { targetName: 'wechat' });

    const missing = capture(() =>
      planPackage({
        manifest,
        bundles: [bundle({ id: 'a', preloadWith: { uid: 'a1b2c3d4', path: 'bundles/missing.bundle.json' } })],
        target,
      }),
    );
    expect(missing.code).toBe('NOT_FOUND');
    expect(missing.message).toContain('missing');

    const self = capture(() =>
      planPackage({
        manifest,
        bundles: [bundle({ id: 'a', preloadWith: { uid: 'a1b2c3d4', path: 'bundles/a.bundle.json' } })],
        target,
      }),
    );
    expect(self.code).toBe('INVALID_ARGUMENT');
    expect(self.message).toContain('自身');
  });

  test('环引用 → INVALID_ARGUMENT 并带 cycle', () => {
    const manifest = manifestWith({ targets: { wechat: { platform: 'wechat', channel: 'wechat' } } });
    const target = resolveBuildTarget(manifest, { targetName: 'wechat' });
    const error = capture(() =>
      planPackage({
        manifest,
        bundles: [
          bundle({ id: 'a', preloadWith: { uid: 'a1b2c3d4', path: 'bundles/b.bundle.json' } }),
          bundle({ id: 'b', preloadWith: { uid: 'b1b2c3d4', path: 'bundles/a.bundle.json' } }),
        ],
        target,
      }),
    );
    expect(error.code).toBe('INVALID_ARGUMENT');
    expect(error.message).toContain('循环');
    const cycle = error.details?.['cycle'] as string[];
    expect(cycle[0]).toBe(cycle[cycle.length - 1]);
    expect(cycle).toHaveLength(3);
  });

  test('跨 remote 与非 remote → INVALID_ARGUMENT', () => {
    const manifest = manifestWith({ targets: { wechat: { platform: 'wechat', channel: 'wechat' } } });
    const target = resolveBuildTarget(manifest, { targetName: 'wechat' });
    const error = capture(() =>
      planPackage({
        manifest,
        bundles: [
          bundle({ id: 'main', delivery: 'bundled', preloadWith: { uid: 'a1b2c3d4', path: 'bundles/far.bundle.json' } }),
          bundle({ id: 'far', delivery: 'remote' }),
        ],
        target,
      }),
    );
    expect(error.code).toBe('INVALID_ARGUMENT');
    expect(error.message).toContain('remote');

    const reverse = capture(() =>
      planPackage({
        manifest,
        bundles: [
          bundle({ id: 'far', delivery: 'remote', preloadWith: { uid: 'a1b2c3d4', path: 'bundles/main.bundle.json' } }),
          bundle({ id: 'main', delivery: 'bundled' }),
        ],
        target,
      }),
    );
    expect(reverse.code).toBe('INVALID_ARGUMENT');
  });

  test('合法预加载链（main → subpackage → subpackage，remote → remote）通过', () => {
    const manifest = manifestWith({
      targets: {
        wechat: {
          platform: 'wechat',
          channel: 'wechat',
          subpackages: ['bundles/chapter1.bundle.json', 'bundles/chapter2.bundle.json'],
        },
      },
    });
    const plan = planWith(manifest, [
      bundle({ id: 'main', delivery: 'bundled', preloadWith: { uid: 'a1b2c3d4', path: 'bundles/chapter1.bundle.json' } }),
      bundle({ id: 'chapter1', delivery: 'subpackage', preloadWith: { uid: 'b1b2c3d4', path: 'bundles/chapter2.bundle.json' } }),
      bundle({ id: 'chapter2', delivery: 'subpackage' }),
      bundle({ id: 'far1', delivery: 'remote', preloadWith: { uid: 'c1b2c3d4', path: 'bundles/far2.bundle.json' } }),
      bundle({ id: 'far2', delivery: 'remote' }),
    ]);
    expect(plan.budget.passed).toBe(true);
    expect(plan.classification.remote.map((item) => item.id)).toEqual(['far1', 'far2']);
    expect(plan.classification.subpackages.map((item) => item.name)).toEqual(['chapter1', 'chapter2']);
  });
});

describe('bundle 输入校验', () => {
  test('重复 id / 重复路径 / 非法 id / 非法 delivery / 非法 estimatedBytes / 非法 includes', () => {
    expect(() => normalizeBundles([bundle({ id: 'a' }), bundle({ id: 'a', path: 'bundles/other.bundle.json' })])).toThrow(
      EngineError,
    );
    expect(() => normalizeBundles([bundle({ id: 'a' }), bundle({ id: 'b', path: 'bundles/a.bundle.json' })])).toThrow(
      EngineError,
    );
    expect(() => normalizeBundles([bundle({ id: 'Bad_ID' })])).toThrow(EngineError);
    expect(() => normalizeBundles([bundle({ id: 'a', delivery: 'cdn' as never })])).toThrow(EngineError);
    expect(() => normalizeBundles([bundle({ id: 'a', estimatedBytes: -1 })])).toThrow(EngineError);
    expect(() => normalizeBundles([bundle({ id: 'a', estimatedBytes: 1.5 })])).toThrow(EngineError);
    expect(() => normalizeBundles([bundle({ id: 'a', priority: -1 })])).toThrow(EngineError);
    expect(() => normalizeBundles([bundle({ id: 'a', path: 'other/a.json' })])).toThrow(EngineError);
    expect(() =>
      normalizeBundles([bundle({ id: 'a', includes: [{ uid: '', path: 'assets/a.png' }] })]),
    ).toThrow(EngineError);
    expect(() =>
      normalizeBundles([bundle({ id: 'a', includes: [{ uid: 123 as never, path: 'assets/a.png' }] })]),
    ).toThrow(EngineError);
    expect(() =>
      normalizeBundles([bundle({ id: 'a', includes: [{ uid: 'a1b2c3d4', path: '/abs/a.png' }] })]),
    ).toThrow(EngineError);
    expect(() =>
      normalizeBundles([
        bundle({
          id: 'a',
          includes: [{ uid: 'a1b2c3d4', path: 'assets/a.png', extra: 1 } as never],
        }),
      ]),
    ).toThrow(EngineError);
    expect(() =>
      normalizeBundles([
        bundle({ id: 'a', preloadWith: { uid: 'a1b2c3d4', path: 'bundles/b.bundle.json', extra: 1 } as never }),
      ]),
    ).toThrow(EngineError);
  });

  test('合法 bundle 的字段被完整保留、warnings 只在缺字段时产生', () => {
    const normalized = normalizeBundles([
      bundle({
        id: 'a',
        includes: [{ uid: 'a1b2c3d4', path: 'assets/a.png' }],
        preloadWith: { uid: 'b1b2c3d4', path: 'bundles/b.bundle.json' },
        priority: 3,
        estimatedBytes: 42,
      }),
    ]);
    expect(normalized.warnings).toEqual([]);
    expect(normalized.bundles[0]).toMatchObject({
      id: 'a',
      priority: 3,
      estimatedBytes: 42,
      includes: [{ uid: 'a1b2c3d4', path: 'assets/a.png' }],
      preloadWith: { uid: 'b1b2c3d4', path: 'bundles/b.bundle.json' },
    });
  });
});

describe('预算汇总与限制（微信）', () => {
  const M = 1024 * 1024;

  test('常量与来源：主包 4MB、整包 30MB、独立分包 4MB、普通分包不限', () => {
    expect(WECHAT_PACKAGE_LIMITS.mainBytes).toBe(4 * M);
    expect(WECHAT_PACKAGE_LIMITS.totalBytes).toBe(30 * M);
    expect(WECHAT_PACKAGE_LIMITS.independentSubpackageBytes).toBe(4 * M);
    expect(WECHAT_PACKAGE_LIMITS.ordinarySubpackageBytes).toBeNull();
    expect(WECHAT_PACKAGE_LIMITS.gameJsBytes).toBe(2 * M);
    expect(WECHAT_PACKAGE_LIMITS.source).toContain('useSubPackage.md');
    expect(WECHAT_PACKAGE_LIMITS.source).toContain('2026-12-15');
    expect(WECHAT_PACKAGE_LIMITS.source).toContain('待复核');
  });

  test('主包边界：4MB 通过，4MB+1 失败（MAIN_PACKAGE_BUDGET_EXCEEDED）', () => {
    const manifest = manifestWith({ targets: { wechat: { platform: 'wechat', channel: 'wechat' } } });
    const pass = planWith(manifest, [bundle({ id: 'main', estimatedBytes: 4 * M })]);
    expect(pass.budget.passed).toBe(true);
    expect(pass.budget.violations).toEqual([]);

    const fail = planWith(manifest, [bundle({ id: 'main', estimatedBytes: 4 * M + 1 })]);
    expect(fail.budget.passed).toBe(false);
    expect(fail.budget.violations).toHaveLength(1);
    expect(fail.budget.violations[0]).toMatchObject({
      code: 'MAIN_PACKAGE_BUDGET_EXCEEDED',
      scope: 'main',
      limitBytes: 4 * M,
      estimatedBytes: 4 * M + 1,
      path: 'budget/main',
    });
    expect(fail.budget.violations[0]?.hint).toContain('subpackage');
  });

  test('普通分包不限体积；独立分包 4MB 边界', () => {
    const ordinaryManifest = manifestWith({
      targets: {
        wechat: {
          platform: 'wechat',
          channel: 'wechat',
          subpackages: ['bundles/chapter1.bundle.json'],
        },
      },
    });
    const ordinary = planWith(ordinaryManifest, [
      bundle({ id: 'chapter1', delivery: 'subpackage', estimatedBytes: 5 * M }),
    ]);
    expect(ordinary.budget.passed).toBe(true);
    expect(ordinary.budget.subpackages[0]?.limitBytes).toBeNull();
    expect(ordinary.budget.subpackages[0]?.exceeded).toBe(false);

    const independentManifest = manifestWith({
      targets: {
        wechat: {
          platform: 'wechat',
          channel: 'wechat',
          subpackages: ['bundles/chapter1.bundle.json'],
          independentSubpackages: ['bundles/chapter1.bundle.json'],
        },
      },
    });
    const exact = planWith(independentManifest, [
      bundle({ id: 'chapter1', delivery: 'subpackage', estimatedBytes: 4 * M }),
    ]);
    expect(exact.budget.passed).toBe(true);

    const over = planWith(independentManifest, [
      bundle({ id: 'chapter1', delivery: 'subpackage', estimatedBytes: 4 * M + 1 }),
    ]);
    expect(over.budget.passed).toBe(false);
    expect(over.budget.violations.map((item) => item.code)).toEqual(['INDEPENDENT_SUBPACKAGE_BUDGET_EXCEEDED']);
    expect(over.budget.violations[0]?.name).toBe('chapter1');
    expect(over.budget.violations[0]?.root).toBe('subpackages/chapter1/');
    expect(over.budget.violations[0]?.hint).toContain('普通分包');
  });

  test('整包 30MB 边界：含主包 + 全部分包；远程包不计入整包', () => {
    const manifest = manifestWith({
      targets: {
        wechat: {
          platform: 'wechat',
          channel: 'wechat',
          subpackages: ['bundles/a.bundle.json', 'bundles/b.bundle.json'],
        },
      },
    });
    // 4MB main + 13MB + 13MB = 30MB
    const exact = planWith(manifest, [
      bundle({ id: 'main', estimatedBytes: 4 * M }),
      bundle({ id: 'a', delivery: 'subpackage', estimatedBytes: 13 * M }),
      bundle({ id: 'b', delivery: 'subpackage', estimatedBytes: 13 * M }),
    ]);
    expect(exact.budget.totalBytes).toBe(30 * M);
    expect(exact.budget.passed).toBe(true);

    const over = planWith(manifest, [
      bundle({ id: 'main', estimatedBytes: 4 * M }),
      bundle({ id: 'a', delivery: 'subpackage', estimatedBytes: 13 * M }),
      bundle({ id: 'b', delivery: 'subpackage', estimatedBytes: 13 * M + 1 }),
    ]);
    expect(over.budget.violations.map((item) => item.code)).toEqual(['TOTAL_PACKAGE_BUDGET_EXCEEDED']);
    expect(over.budget.violations[0]?.limitBytes).toBe(30 * M);

    const remoteHeavy = planWith(manifest, [
      bundle({ id: 'main', estimatedBytes: 4 * M }),
      bundle({ id: 'a', delivery: 'subpackage', estimatedBytes: 1 }),
      bundle({ id: 'b', delivery: 'subpackage', estimatedBytes: 1 }),
      bundle({ id: 'far', delivery: 'remote', estimatedBytes: 500 * M }),
    ]);
    expect(remoteHeavy.budget.remoteBytes).toBe(500 * M);
    expect(remoteHeavy.budget.totalBytes).toBe(4 * M + 2);
    expect(remoteHeavy.budget.passed).toBe(true);
  });

  test('planPackage 不抛预算错；buildPackage 抛 EngineError（PACKAGE_BUDGET_EXCEEDED）', async () => {
    const manifest = manifestWith({ targets: { wechat: { platform: 'wechat', channel: 'wechat' } } });
    const {
      buildPackage,
    } = await import('../packages/packager/src/index');
    const over = [bundle({ id: 'main', estimatedBytes: 5 * M })];
    const plan = planPackage({ manifest, bundles: over, targetName: 'wechat' });
    expect(plan.budget.passed).toBe(false);
    const error = capture(() => buildPackage({ manifest, bundles: over, platform: 'wechat', channel: 'wechat' }));
    expect(error.code).toBe('INVALID_ARGUMENT');
    expect(error.details?.['packagerCode']).toBe('PACKAGE_BUDGET_EXCEEDED');
    expect(error.hint).toContain('remote');
  });
});

describe('确定性、输入不可变与 planPackage 选择器', () => {
  test('相同输入重复调用产物字节一致；bundle 输入顺序不影响产物', () => {
    const manifest = manifestWith({
      targets: {
        wechat: {
          platform: 'wechat',
          channel: 'wechat',
          subpackages: ['bundles/chapter1.bundle.json'],
        },
      },
    });
    const bundles = [
      bundle({ id: 'main', delivery: 'bundled', estimatedBytes: 123 }),
      bundle({ id: 'chapter1', delivery: 'subpackage', estimatedBytes: 456 }),
      bundle({ id: 'far', delivery: 'remote', estimatedBytes: 789 }),
    ];
    const target = resolveBuildTarget(manifest, { targetName: 'wechat' });
    const first = planPackage({ manifest, bundles, target });
    const second = planPackage({ manifest, bundles: [...bundles].reverse(), target });
    expect(JSON.stringify(first.artifacts)).toBe(JSON.stringify(second.artifacts));
    expect(Object.keys(first.artifacts)).toEqual(['build-manifest.json', 'game.json', 'remote-bundles.json']);
  });

  test('planPackage 直接使用 platform/channel 选择器；target 与选择器同时指定报错', () => {
    const manifest = manifestWith({
      targets: { wechat: { platform: 'wechat', channel: 'wechat' } },
    });
    const plan = planPackage({ manifest, bundles: [], platform: 'wechat', channel: 'wechat' });
    expect(plan.target.targetName).toBe('wechat');
    const error = capture(() =>
      planPackage({
        manifest,
        bundles: [],
        target: plan.target,
        platform: 'wechat',
        channel: 'wechat',
      }),
    );
    expect(error.code).toBe('INVALID_ARGUMENT');
  });

  test('输入对象与数组不被修改', () => {
    const manifest = manifestWith({
      targets: { wechat: { platform: 'wechat', channel: 'wechat' } },
    });
    const bundles: PackageBundle[] = [
      bundle({ id: 'z', delivery: 'bundled', estimatedBytes: 1, includes: [{ uid: 'a1b2c3d4', path: 'assets/a.png' }] }),
      bundle({ id: 'a', delivery: 'bundled', estimatedBytes: 2 }),
    ];
    const manifestSnapshot = JSON.stringify(manifest);
    const bundlesSnapshot = JSON.stringify(bundles);
    planPackage({ manifest, bundles, targetName: 'wechat' });
    expect(JSON.stringify(manifest)).toBe(manifestSnapshot);
    expect(JSON.stringify(bundles)).toBe(bundlesSnapshot);
  });
});
