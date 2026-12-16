/**
 * 分包规划、体积预算、产物生成。
 *
 * 范围（P5 垂直切片）：
 * - 只生成文本配置/清单（`game.json` / `build-manifest.json` / `remote-bundles.json`）；
 * - **不打包真实二进制资源、不复制资源文件、不编译 shader、不生成 `game.js`**；
 * - 体积是**按 bundle 声明的 `estimatedBytes` 估算**，不是实际文件测量；
 * - 相同输入 → 字节完全一致的产物（无时间戳/随机/绝对路径/用户名）。
 */

import { canonicalStringify } from '@ventogame/agent-sdk';

import { normalizeBundles, validatePreloadGraph } from './bundles';
import { packagerError } from './errors';
import { compareStrings } from './matrix';
import { resolveBuildTarget } from './target';
import type {
  BudgetViolation,
  BuildManifestDocument,
  BuildPackageOptions,
  BundleSummary,
  PackageBudget,
  PackageBudgetLimits,
  PackagePlan,
  PlannedBundle,
  PlannedSubpackage,
  PlanPackageOptions,
  RemoteBundlesDocument,
  ResolvedBuildTarget,
  SubpackageBudgetEntry,
  WeChatGameConfig,
  WeChatSubpackageConfig,
} from './types';

/** 生成器标识（与 package.json 版本保持一致；静态边界测试校验）。 */
export const PACKAGER_IDENTITY = {
  name: '@ventogame/packager',
  version: '0.1.0',
} as const;

export const PACKAGER_GENERATOR = PACKAGER_IDENTITY;

/** 分包根目录约定：`subpackages/<bundle id>/`（与微信 game.json root 一致）。 */
export const SUBPACKAGE_ROOT_PREFIX = 'subpackages/';

export const WECHAT_SUBPACKAGE_LIMITS_SOURCE =
  '微信小游戏分包大小限制：主包 ≤4MB、整包 ≤30MB、独立分包 ≤4MB、普通分包不限（本地镜像 docs/vendor/wechat-minigame/minigame/dev/guide/base-ability/subPackage/useSubPackage.md；镜像抓取 2026-12-15，读取整理 2026-12-16；按 1MB=1048576 字节换算；官方站点复核：待复核）';

export const WECHAT_GAME_JS_LIMIT_SOURCE =
  '通用适配线 game.js ≤2MB（AGENTS.md §6.1 已登记；本切片不生成 game.js，仅记录，不强制执行）';

/**
 * 微信小游戏包体限制（字节）。
 *
 * 来源：docs/vendor/wechat-minigame/minigame/dev/guide/base-ability/subPackage/useSubPackage.md
 * （镜像抓取 2026-12-15；读取/整理 2026-12-16；官方站点待复核）。
 * 注意：镜像原文是「单个普通分包不限制大小」，不是每个分包 ≤4MB；
 * 只有主包 / 独立分包 / 整包有硬上限。
 */
export const WECHAT_PACKAGE_LIMITS = {
  mainBytes: 4 * 1024 * 1024,
  totalBytes: 30 * 1024 * 1024,
  independentSubpackageBytes: 4 * 1024 * 1024,
  ordinarySubpackageBytes: null,
  gameJsBytes: 2 * 1024 * 1024,
  source: WECHAT_SUBPACKAGE_LIMITS_SOURCE,
  gameJsSource: WECHAT_GAME_JS_LIMIT_SOURCE,
} as const;

const NO_LIMITS: PackageBudgetLimits = {
  mainBytes: null,
  totalBytes: null,
  independentSubpackageBytes: null,
  ordinarySubpackageBytes: null,
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function bundleSummary(bundle: PlannedBundle): BundleSummary {
  return {
    id: bundle.id,
    path: bundle.path,
    name: bundle.name,
    delivery: bundle.delivery,
    priority: bundle.priority,
    estimatedBytes: bundle.estimatedBytes,
    includes: bundle.includes,
    preloadWith: bundle.preloadWith,
  };
}

function subpackageRoot(bundleId: string): string {
  return `${SUBPACKAGE_ROOT_PREFIX}${bundleId}/`;
}

function validateResolvedTargetShape(target: ResolvedBuildTarget): void {
  if (!isPlainObject(target)) {
    throw packagerError('INVALID_ARGUMENT', 'planPackage 需要已解析的 target 对象', {
      path: 'target',
      hint: '先调用 resolveBuildTarget(manifest, selector)',
    });
  }
  if (typeof target.platform !== 'string' || typeof target.channel !== 'string') {
    throw packagerError('INVALID_ARGUMENT', 'target.platform / target.channel 必须是字符串', { path: 'target' });
  }
  if (!Array.isArray(target.subpackages) || !Array.isArray(target.independentSubpackages)) {
    throw packagerError('INVALID_ARGUMENT', 'target.subpackages / independentSubpackages 必须是数组', { path: 'target' });
  }
  if (!Array.isArray(target.services) || !Array.isArray(target.supportedServices)) {
    throw packagerError('INVALID_ARGUMENT', 'target.services / supportedServices 必须是数组', { path: 'target' });
  }
  if (typeof target.supportsSubpackages !== 'boolean') {
    throw packagerError('INVALID_ARGUMENT', 'target.supportsSubpackages 必须是布尔值', { path: 'target' });
  }
}

function validateSubpackages(
  target: ResolvedBuildTarget,
  bundles: readonly PlannedBundle[],
  byPath: ReadonlyMap<string, PlannedBundle>,
): { readonly subpackages: readonly PlannedSubpackage[]; readonly independentPaths: ReadonlySet<string> } {
  const listed = target.subpackages;
  const listedSet = new Set<string>();
  for (let index = 0; index < listed.length; index += 1) {
    const path = listed[index];
    if (path === undefined) {
      continue;
    }
    if (listedSet.has(path)) {
      throw packagerError('INVALID_ARGUMENT', `targets.${target.targetName}.subpackages 存在重复路径 "${path}"`, {
        path: `targets.${target.targetName}.subpackages`,
        pointer: `/subpackages/${index}`,
      });
    }
    listedSet.add(path);
    const bundle = byPath.get(path);
    if (bundle === undefined) {
      throw packagerError('NOT_FOUND', `targets.${target.targetName}.subpackages 引用了不存在的 bundle "${path}"`, {
        path: `targets.${target.targetName}.subpackages`,
        pointer: `/subpackages/${index}`,
        hint: `可引用的 bundle 路径：${[...byPath.keys()].sort(compareStrings).join(', ') || '(无)'}`,
      });
    }
    if (bundle.delivery !== 'subpackage') {
      throw packagerError(
        'INVALID_ARGUMENT',
        `targets.${target.targetName}.subpackages 引用的 "${path}" delivery 是 "${bundle.delivery}"，必须为 "subpackage"`,
        {
          path: `targets.${target.targetName}.subpackages`,
          pointer: `/subpackages/${index}`,
          hint: '平台分包边界只允许列出 delivery="subpackage" 的 bundle',
        },
      );
    }
  }

  const unlisted = bundles.filter((bundle) => bundle.delivery === 'subpackage' && !listedSet.has(bundle.path));
  if (unlisted.length > 0) {
    const names = unlisted.map((bundle) => `${bundle.id}（${bundle.path}）`).join('、');
    throw packagerError(
      'INVALID_ARGUMENT',
      `存在未在 targets.${target.targetName}.subpackages 中声明的 delivery="subpackage" bundle：${names}`,
      {
        path: unlisted[0]?.path ?? 'bundles',
        hint: `把这些 bundle 路径加入 targets.${target.targetName}.subpackages，或把 delivery 改为 bundled / remote`,
        details: { unlisted: unlisted.map((bundle) => bundle.path) },
      },
    );
  }

  const independentPaths = new Set<string>();
  for (const independentPath of target.independentSubpackages) {
    if (!listedSet.has(independentPath)) {
      throw packagerError(
        'INVALID_ARGUMENT',
        `targets.${target.targetName}.independentSubpackages 引用了未在 subpackages 中声明的路径 "${independentPath}"`,
        { path: `targets.${target.targetName}.independentSubpackages` },
      );
    }
    independentPaths.add(independentPath);
  }

  const subpackages: PlannedSubpackage[] = [];
  for (const path of listed) {
    const bundle = byPath.get(path);
    if (bundle === undefined) {
      continue;
    }
    const independent = independentPaths.has(path);
    if (independent && bundle.preloadWith !== null) {
      throw packagerError(
        'INVALID_ARGUMENT',
        `独立分包 bundle "${bundle.id}" 不能声明 preloadWith（独立分包不能依赖主包或其他分包）`,
        {
          path: bundle.path,
          pointer: '/preloadWith',
          hint: '微信独立分包中不能依赖主包和其他分包的内容；移除 preloadWith 或取消 independent 声明',
        },
      );
    }
    subpackages.push({
      name: bundle.id,
      root: subpackageRoot(bundle.id),
      independent,
      bundle,
      estimatedBytes: bundle.estimatedBytes,
    });
  }
  subpackages.sort((a, b) => compareStrings(a.root, b.root) || compareStrings(a.name, b.name));
  return { subpackages, independentPaths };
}

function computeBudget(
  target: ResolvedBuildTarget,
  main: readonly PlannedBundle[],
  subpackages: readonly PlannedSubpackage[],
  remote: readonly PlannedBundle[],
): PackageBudget {
  const mainBytes = main.reduce((sum, bundle) => sum + bundle.estimatedBytes, 0);
  const remoteBytes = remote.reduce((sum, bundle) => sum + bundle.estimatedBytes, 0);
  const subpackageBytes = subpackages.reduce((sum, item) => sum + item.estimatedBytes, 0);
  const totalBytes = mainBytes + subpackageBytes;

  const usesWeChatLimits = target.platform === 'wechat';
  const limits: PackageBudgetLimits = usesWeChatLimits
    ? {
        mainBytes: WECHAT_PACKAGE_LIMITS.mainBytes,
        totalBytes: WECHAT_PACKAGE_LIMITS.totalBytes,
        independentSubpackageBytes: WECHAT_PACKAGE_LIMITS.independentSubpackageBytes,
        ordinarySubpackageBytes: WECHAT_PACKAGE_LIMITS.ordinarySubpackageBytes,
      }
    : NO_LIMITS;

  const violations: BudgetViolation[] = [];
  const subpackageEntries: SubpackageBudgetEntry[] = [];

  if (usesWeChatLimits && limits.mainBytes !== null && mainBytes > limits.mainBytes) {
    violations.push({
      code: 'MAIN_PACKAGE_BUDGET_EXCEEDED',
      scope: 'main',
      name: null,
      root: null,
      estimatedBytes: mainBytes,
      limitBytes: limits.mainBytes,
      message: `主包估算体积 ${mainBytes} 字节超过微信主包上限 ${limits.mainBytes} 字节（4MB）`,
      path: 'budget/main',
      hint: '把非首屏资源移入 delivery="subpackage" 或 delivery="remote" 的 bundle，降低主包体积',
    });
  }

  for (const item of subpackages) {
    const limitBytes = usesWeChatLimits
      ? item.independent
        ? limits.independentSubpackageBytes
        : limits.ordinarySubpackageBytes
      : null;
    const exceeded = limitBytes !== null && item.estimatedBytes > limitBytes;
    subpackageEntries.push({
      name: item.name,
      root: item.root,
      independent: item.independent,
      estimatedBytes: item.estimatedBytes,
      limitBytes,
      exceeded,
    });
    if (exceeded && limitBytes !== null) {
      violations.push({
        code: 'INDEPENDENT_SUBPACKAGE_BUDGET_EXCEEDED',
        scope: 'subpackage',
        name: item.name,
        root: item.root,
        estimatedBytes: item.estimatedBytes,
        limitBytes,
        message: `独立分包 "${item.name}" 估算体积 ${item.estimatedBytes} 字节超过微信独立分包上限 ${limitBytes} 字节（4MB）`,
        path: `budget/subpackages/${item.name}`,
        hint: '拆分为普通分包（普通分包不限体积）或把大资源移入 remote bundle',
      });
    }
  }

  if (usesWeChatLimits && limits.totalBytes !== null && totalBytes > limits.totalBytes) {
    violations.push({
      code: 'TOTAL_PACKAGE_BUDGET_EXCEEDED',
      scope: 'total',
      name: null,
      root: null,
      estimatedBytes: totalBytes,
      limitBytes: limits.totalBytes,
      message: `主包+全部分包估算体积 ${totalBytes} 字节超过微信整包上限 ${limits.totalBytes} 字节（30MB）`,
      path: 'budget/total',
      hint: '把低频资源移入 delivery="remote" 的 bundle（远程包不计入整包上限）或压缩资源',
    });
  }

  return {
    estimated: true,
    basis: 'declared-estimatedBytes',
    mainBytes,
    remoteBytes,
    totalBytes,
    subpackages: subpackageEntries,
    limits,
    limitsSource: usesWeChatLimits ? WECHAT_SUBPACKAGE_LIMITS_SOURCE : null,
    passed: violations.length === 0,
    violations,
  };
}

function buildGameConfig(target: ResolvedBuildTarget, subpackages: readonly PlannedSubpackage[]): WeChatGameConfig | undefined {
  if (target.platform !== 'wechat') {
    return undefined;
  }
  const entries: WeChatSubpackageConfig[] = subpackages.map((item) => ({
    name: item.name,
    root: item.root,
    ...(item.independent ? { independent: true as const } : {}),
  }));
  return {
    deviceOrientation: target.deviceOrientation,
    ...(entries.length === 0 ? {} : { subpackages: entries }),
  };
}

function serializeArtifacts(artifacts: Record<string, string>, names: readonly string[]): Record<string, string> {
  const sortedNames = [...names].sort(compareStrings);
  const output: Record<string, string> = {};
  for (const name of sortedNames) {
    const content = artifacts[name];
    if (content !== undefined) {
      output[name] = content;
    }
  }
  return output;
}

/**
 * 规划分包并生成确定性产物（不写盘；预算超限只记录在 `budget.violations`，不抛错）。
 *
 * @throws EngineError（输入/引用/分包规则错误）
 */
export function planPackage(options: PlanPackageOptions): PackagePlan {
  if (!isPlainObject(options)) {
    throw packagerError('INVALID_ARGUMENT', 'planPackage 需要选项对象', { path: '' });
  }
  if (!isPlainObject(options.manifest)) {
    throw packagerError('INVALID_ARGUMENT', 'manifest 必须是对象', { path: 'vento.project.json' });
  }
  let target: ResolvedBuildTarget;
  if (options.target !== undefined) {
    if (
      options.targetName !== undefined ||
      options.targetKey !== undefined ||
      options.platform !== undefined ||
      options.channel !== undefined
    ) {
      throw packagerError('INVALID_ARGUMENT', 'planPackage 的 target 不能与 targetName/platform/channel 同时指定', {
        path: 'target',
      });
    }
    target = options.target;
  } else {
    target = resolveBuildTarget(options.manifest, {
      ...(options.targetName === undefined ? {} : { targetName: options.targetName }),
      ...(options.targetKey === undefined ? {} : { targetKey: options.targetKey }),
      ...(options.platform === undefined ? {} : { platform: options.platform }),
      ...(options.channel === undefined ? {} : { channel: options.channel }),
    });
  }
  validateResolvedTargetShape(target);

  const normalized = normalizeBundles(options.bundles);
  validatePreloadGraph(normalized.bundles, normalized.byPath);

  const main = normalized.bundles.filter((bundle) => bundle.delivery === 'bundled');
  const remote = normalized.bundles.filter((bundle) => bundle.delivery === 'remote');

  let subpackages: readonly PlannedSubpackage[];
  if (!target.supportsSubpackages) {
    if (target.subpackages.length > 0) {
      throw packagerError('CAPABILITY_UNAVAILABLE', `平台 ${target.platform} 不支持平台分包（subpackages 非空）`, {
        path: `targets.${target.targetName}.subpackages`,
        hint: '移除 target 的 subpackages 声明；browser 平台没有平台分包概念',
      });
    }
    const subpackageBundles = normalized.bundles.filter((bundle) => bundle.delivery === 'subpackage');
    if (subpackageBundles.length > 0) {
      throw packagerError(
        'CAPABILITY_UNAVAILABLE',
        `平台 ${target.platform} 不支持平台分包，但 bundle ${subpackageBundles.map((bundle) => `"${bundle.id}"`).join('、')} 声明了 delivery="subpackage"`,
        {
          path: subpackageBundles[0]?.path ?? 'bundles',
          pointer: '/delivery',
          hint: '将 delivery 改为 "bundled"（随包）或 "remote"（远程包），或改用支持分包的平台 target（如 wechat）',
        },
      );
    }
    if (target.independentSubpackages.length > 0) {
      throw packagerError('CAPABILITY_UNAVAILABLE', `平台 ${target.platform} 不支持独立分包`, {
        path: `targets.${target.targetName}.independentSubpackages`,
      });
    }
    subpackages = [];
  } else {
    const validated = validateSubpackages(target, normalized.bundles, normalized.byPath);
    subpackages = validated.subpackages;
  }

  const budget = computeBudget(target, main, subpackages, remote);
  const gameConfig = buildGameConfig(target, subpackages);

  const remoteManifest: RemoteBundlesDocument = {
    schemaVersion: 1,
    target: { platform: target.platform, channel: target.channel },
    bundles: remote.map(bundleSummary),
  };

  const artifactNames = [
    'build-manifest.json',
    ...(gameConfig === undefined ? [] : ['game.json']),
    'remote-bundles.json',
  ].sort(compareStrings);

  const buildManifest: BuildManifestDocument = {
    schemaVersion: 1,
    generator: { name: PACKAGER_IDENTITY.name, version: PACKAGER_IDENTITY.version },
    project: {
      id: typeof options.manifest.id === 'string' ? options.manifest.id : '',
      name: typeof options.manifest.name === 'string' ? options.manifest.name : '',
    },
    target: {
      name: target.targetName,
      platform: target.platform,
      channel: target.channel,
      backend: target.backend,
      minFeatureLevel: target.minFeatureLevel,
      deviceOrientation: target.deviceOrientation,
      services: [...target.services],
      supportedServices: [...target.supportedServices],
      subpackageSupport: target.supportsSubpackages,
      evidence: target.evidence,
    },
    packages: {
      main: {
        bundles: main.map(bundleSummary),
        estimatedBytes: budget.mainBytes,
      },
      subpackages,
      remote: {
        bundles: remote.map(bundleSummary),
        estimatedBytes: budget.remoteBytes,
      },
    },
    budget,
    artifacts: artifactNames,
    warnings: [...normalized.warnings],
  };

  const rawArtifacts: Record<string, string> = {};
  rawArtifacts['build-manifest.json'] = canonicalStringify(buildManifest);
  if (gameConfig !== undefined) {
    rawArtifacts['game.json'] = canonicalStringify(gameConfig);
  }
  rawArtifacts['remote-bundles.json'] = canonicalStringify(remoteManifest);
  const artifacts = serializeArtifacts(rawArtifacts, artifactNames);

  return {
    target,
    classification: {
      main,
      subpackages,
      remote,
    },
    budget,
    warnings: [...normalized.warnings],
    documents: {
      buildManifest,
      gameConfig,
      remoteBundles: remoteManifest,
    },
    artifacts,
  };
}

/**
 * 解析目标 → 规划 → 预算门禁 → 返回确定性产物（不写盘）。
 *
 * 预算超限（主包 >4MB / 独立分包 >4MB / 整包 >30MB，微信目标）抛 `EngineError`，
 * 不静默产出超限包；需要查看明细可先调用 `planPackage`。
 *
 * @throws EngineError
 */
export function buildPackage(options: BuildPackageOptions): PackagePlan {
  if (!isPlainObject(options)) {
    throw packagerError('INVALID_ARGUMENT', 'buildPackage 需要选项对象', { path: '' });
  }
  const target = resolveBuildTarget(options.manifest, {
    ...(options.targetName === undefined ? {} : { targetName: options.targetName }),
    ...(options.targetKey === undefined ? {} : { targetKey: options.targetKey }),
    ...(options.platform === undefined ? {} : { platform: options.platform }),
    ...(options.channel === undefined ? {} : { channel: options.channel }),
  });
  const plan = planPackage({
    manifest: options.manifest,
    bundles: options.bundles,
    target,
    ...(options.files === undefined ? {} : { files: options.files }),
  });
  if (!plan.budget.passed) {
    const first = plan.budget.violations[0];
    throw packagerError(
      'INVALID_ARGUMENT',
      `包体预算超限（${plan.budget.violations.length} 项）：${plan.budget.violations.map((violation) => violation.message).join('；')}`,
      {
        path: first?.path ?? 'budget',
        hint: first?.hint ?? '将大资源移入 remote bundle、拆分分包或核对 estimatedBytes 后重试',
        details: {
          packagerCode: 'PACKAGE_BUDGET_EXCEEDED',
          violations: plan.budget.violations,
        },
      },
    );
  }
  return plan;
}
