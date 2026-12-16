/**
 * `@ventogame/packager` 产物形状、规范化 JSON 与确定性测试。
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { EngineError } from '../packages/core/src/index';
import {
  buildPackage,
  PACKAGER_GENERATOR,
  planPackage,
  resolveBuildTarget,
  type PackagerManifest,
  type PackageBundle,
} from '../packages/packager/src/index';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const PACKAGE_JSON = JSON.parse(readFileSync(`${REPO}packages/packager/package.json`, 'utf8')) as {
  version: string;
  name: string;
};

function manifest(withExtra: Partial<PackagerManifest> = {}): PackagerManifest {
  return {
    vento: '0.1',
    id: 'wuxia-village',
    name: '江南小镇',
    entry: { uid: 'a1b2c3d4', path: 'scenes/main.scene.json' },
    targets: {
      web: { platform: 'browser', channel: 'none' },
      wechat: {
        platform: 'wechat',
        channel: 'wechat',
        subpackages: ['bundles/chapter1.bundle.json'],
      },
    },
    services: ['ads'],
    ...withExtra,
  };
}

function bundles(): PackageBundle[] {
  return [
    {
      version: 1,
      id: 'main',
      name: '主包资源',
      delivery: 'bundled',
      priority: 0,
      estimatedBytes: 1024,
      includes: [{ uid: 'b1b2c3d4', path: 'scenes/main.scene.json' }],
      preloadWith: null,
    },
    {
      version: 1,
      id: 'chapter1',
      name: '第一章',
      delivery: 'subpackage',
      priority: 1,
      estimatedBytes: 2048,
      includes: [{ uid: 'c1b2c3d4', path: 'assets/imported/chapter1.png' }],
      preloadWith: null,
    },
    {
      version: 1,
      id: 'far',
      name: '远景',
      delivery: 'remote',
      priority: 5,
      estimatedBytes: 4096,
      includes: [{ uid: 'd1b2c3d4', path: 'assets/imported/far.png' }],
      preloadWith: null,
    },
  ];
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

describe('微信 game.json 形状（按本地镜像字段子集）', () => {
  test('精确形状：deviceOrientation + subpackages[{name, root}]，规范化 JSON', () => {
    const plan = buildPackage({
      manifest: manifest(),
      bundles: bundles(),
      platform: 'wechat',
      channel: 'wechat',
    });
    const expected = `{
  "deviceOrientation": "portrait",
  "subpackages": [
    {
      "name": "chapter1",
      "root": "subpackages/chapter1/"
    }
  ]
}
`;
    expect(plan.artifacts['game.json']).toBe(expected);
    const parsed = JSON.parse(expected) as Record<string, unknown>;
    expect(Object.keys(parsed)).toEqual(['deviceOrientation', 'subpackages']);
    expect(JSON.parse(plan.artifacts['game.json'] ?? '')).toEqual(parsed);
  });

  test('独立分包输出 independent: true；无额外字段', () => {
    const plan = planPackage({
      manifest: manifest({
        targets: {
          wechat: {
            platform: 'wechat',
            channel: 'wechat',
            subpackages: ['bundles/chapter1.bundle.json'],
            independentSubpackages: ['bundles/chapter1.bundle.json'],
            deviceOrientation: 'landscape',
          },
        },
      }),
      bundles: bundles(),
      targetName: 'wechat',
    });
    const expected = `{
  "deviceOrientation": "landscape",
  "subpackages": [
    {
      "independent": true,
      "name": "chapter1",
      "root": "subpackages/chapter1/"
    }
  ]
}
`;
    expect(plan.artifacts['game.json']).toBe(expected);
    expect(Object.keys(plan.documents.gameConfig ?? {})).toEqual(['deviceOrientation', 'subpackages']);
    expect(Object.keys(plan.documents.gameConfig?.subpackages?.[0] ?? {}).sort()).toEqual(['independent', 'name', 'root']);
  });

  test('无分包时省略 subpackages（只输出 deviceOrientation）', () => {
    const plan = planPackage({
      manifest: manifest({
        targets: { wechat: { platform: 'wechat', channel: 'wechat' } },
      }),
      bundles: [bundles()[0]!],
      targetName: 'wechat',
    });
    expect(plan.artifacts['game.json']).toBe(`{
  "deviceOrientation": "portrait"
}
`);
    expect(plan.documents.gameConfig).toEqual({ deviceOrientation: 'portrait' });
    expect('subpackages' in (plan.documents.gameConfig ?? {})).toBe(false);
  });
});

describe('build-manifest.json 与 remote-bundles.json', () => {
  test('build-manifest 字段完整、确定性、无时间戳/绝对路径', () => {
    const plan = buildPackage({
      manifest: manifest(),
      bundles: bundles(),
      targetName: 'wechat',
    });
    const doc = plan.documents.buildManifest;
    expect(doc.schemaVersion).toBe(1);
    expect(doc.generator).toEqual({ name: '@ventogame/packager', version: PACKAGE_JSON.version });
    expect(PACKAGER_GENERATOR.name).toBe('@ventogame/packager');
    expect(PACKAGER_GENERATOR.version as string).toBe(PACKAGE_JSON.version);
    expect(PACKAGE_JSON.name).toBe('@ventogame/packager');
    expect(doc.project).toEqual({ id: 'wuxia-village', name: '江南小镇' });
    expect(doc.target).toMatchObject({
      name: 'wechat',
      platform: 'wechat',
      channel: 'wechat',
      backend: 'auto',
      minFeatureLevel: 0,
      deviceOrientation: 'portrait',
      services: ['ads'],
      supportedServices: ['ads'],
      subpackageSupport: true,
    });
    expect(doc.target.evidence).toContain('真机未验证');
    expect(doc.packages.main.bundles.map((item) => item.id)).toEqual(['main']);
    expect(doc.packages.main.estimatedBytes).toBe(1024);
    expect(doc.packages.subpackages.map((item) => item.root)).toEqual(['subpackages/chapter1/']);
    expect(doc.packages.remote.bundles.map((item) => item.id)).toEqual(['far']);
    expect(doc.packages.remote.estimatedBytes).toBe(4096);
    expect(doc.budget).toEqual(plan.budget);
    expect(doc.budget.passed).toBe(true);
    expect(doc.budget.estimated).toBe(true);
    expect(doc.budget.basis).toBe('declared-estimatedBytes');
    expect(doc.budget.mainBytes).toBe(1024);
    expect(doc.budget.totalBytes).toBe(3072);
    expect(doc.budget.remoteBytes).toBe(4096);
    expect(doc.artifacts).toEqual(['build-manifest.json', 'game.json', 'remote-bundles.json']);
    expect(doc.warnings).toEqual([]);

    const raw = plan.artifacts['build-manifest.json'] ?? '';
    expect(raw.endsWith('\n')).toBe(true);
    expect(raw).not.toContain('/Users/');
    expect(raw).not.toContain('generatedAt');
    expect(raw).not.toContain('timestamp');
    expect(JSON.parse(raw)).toEqual(doc);
  });

  test('remote-bundles.json 只含 remote bundle（按 id 排序），含 includes/preloadWith', () => {
    const plan = buildPackage({
      manifest: manifest(),
      bundles: [
        ...bundles(),
        {
          version: 1,
          id: 'audio',
          name: '音频',
          delivery: 'remote',
          priority: 9,
          estimatedBytes: 8192,
          includes: [{ uid: 'e1b2c3d4', path: 'assets/imported/audio.ogg' }],
          preloadWith: { uid: 'f1b2c3d4', path: 'bundles/far.bundle.json' },
        },
      ],
      targetName: 'wechat',
    });
    const doc = plan.documents.remoteBundles;
    expect(doc).toEqual({
      schemaVersion: 1,
      target: { platform: 'wechat', channel: 'wechat' },
      bundles: [
        {
          id: 'audio',
          path: 'bundles/audio.bundle.json',
          name: '音频',
          delivery: 'remote',
          priority: 9,
          estimatedBytes: 8192,
          includes: [{ uid: 'e1b2c3d4', path: 'assets/imported/audio.ogg' }],
          preloadWith: { uid: 'f1b2c3d4', path: 'bundles/far.bundle.json' },
        },
        {
          id: 'far',
          path: 'bundles/far.bundle.json',
          name: '远景',
          delivery: 'remote',
          priority: 5,
          estimatedBytes: 4096,
          includes: [{ uid: 'd1b2c3d4', path: 'assets/imported/far.png' }],
          preloadWith: null,
        },
      ],
    });
    expect(JSON.parse(plan.artifacts['remote-bundles.json'] ?? '')).toEqual(doc);
    expect(plan.artifacts['remote-bundles.json']?.endsWith('\n')).toBe(true);
  });

  test('warnings 透传到 build-manifest.json', () => {
    const plan = buildPackage({
      manifest: manifest({
        targets: { wechat: { platform: 'wechat', channel: 'wechat' } },
        services: [],
      }),
      bundles: [{ id: 'bare' }],
      targetName: 'wechat',
    });
    expect(plan.warnings.map((item) => item.code).sort()).toEqual(['ESTIMATED_BYTES_MISSING', 'PRIORITY_MISSING']);
    expect(plan.documents.buildManifest.warnings).toEqual(plan.warnings);
    expect(plan.artifacts['build-manifest.json']).toContain('ESTIMATED_BYTES_MISSING');
  });
});

describe('浏览器目标产物', () => {
  test('browser+none 不生成 game.json；预算无平台限制；输出 build-manifest + remote-bundles', () => {
    const plan = buildPackage({
      manifest: manifest({ services: [] }),
      bundles: [
        bundles()[0]!,
        { ...bundles()[2]!, id: 'far', name: '远景' },
      ],
      targetName: 'web',
    });
    expect(Object.keys(plan.artifacts)).toEqual(['build-manifest.json', 'remote-bundles.json']);
    expect(plan.artifacts['game.json']).toBeUndefined();
    expect(plan.documents.gameConfig).toBeUndefined();
    expect(plan.documents.buildManifest.artifacts).toEqual(['build-manifest.json', 'remote-bundles.json']);
    expect(plan.documents.buildManifest.target.platform).toBe('browser');
    expect(plan.documents.buildManifest.target.channel).toBe('none');
    expect(plan.documents.buildManifest.target.subpackageSupport).toBe(false);
    expect(plan.budget.passed).toBe(true);
    expect(plan.budget.limits).toEqual({
      mainBytes: null,
      totalBytes: null,
      independentSubpackageBytes: null,
      ordinarySubpackageBytes: null,
    });
    expect(plan.budget.limitsSource).toBeNull();
    expect(plan.budget.mainBytes).toBe(1024);
    expect(plan.budget.totalBytes).toBe(1024);
    expect(plan.budget.remoteBytes).toBe(4096);
  });
});

describe('确定性与预算门禁', () => {
  test('两次构建产物逐字节一致；bundle 顺序打乱也一致', () => {
    const first = buildPackage({ manifest: manifest(), bundles: bundles(), targetName: 'wechat' });
    const second = buildPackage({
      manifest: manifest(),
      bundles: [...bundles()].reverse(),
      targetName: 'wechat',
    });
    expect(first.artifacts).toEqual(second.artifacts);
    for (const name of Object.keys(first.artifacts)) {
      expect(first.artifacts[name]).toBe(second.artifacts[name]);
    }
  });

  test('预算超限时 buildPackage 抛 EngineError，不产出 artifacts', () => {
    const over = manifest({
      targets: { wechat: { platform: 'wechat', channel: 'wechat' } },
      services: [],
    });
    const target = resolveBuildTarget(over, { targetName: 'wechat' });
    let artifacts: unknown;
    const error = capture(() => {
      artifacts = buildPackage({
        manifest: over,
        bundles: [{ id: 'main', name: 'main', delivery: 'bundled', priority: 1, estimatedBytes: 5 * 1024 * 1024 }],
        platform: 'wechat',
        channel: 'wechat',
      });
    });
    expect(artifacts).toBeUndefined();
    expect(error.code).toBe('INVALID_ARGUMENT');
    expect(error.details?.['packagerCode']).toBe('PACKAGE_BUDGET_EXCEEDED');
    expect(error.hint).toContain('remote');
    expect(target.platform).toBe('wechat');

    const plan = planPackage({
      manifest: over,
      bundles: [{ id: 'main', name: 'main', delivery: 'bundled', priority: 1, estimatedBytes: 5 * 1024 * 1024 }],
      target,
    });
    expect(plan.budget.passed).toBe(false);
  });
});
