/**
 * bundle 输入校验、规范化与 `preloadWith` 图校验。
 *
 * 输入通常来自已通过 `bundle.schema.json` 校验的 `bundles/*.bundle.json`，
 * 但 packager 仍做关键字段复核（纯函数、不依赖 Project API / fs），
 * 以便被 CLI / 测试 / 未来 Studio 直接复用。
 */

import { packagerError } from './errors';
import { compareStrings } from './matrix';
import { isPackagerBundlePath, isPackagerProjectPath } from './target';
import type { AssetRefInput, BundleDelivery, PackagerWarning, PackageBundle, PlannedBundle } from './types';

const BUNDLE_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
const DELIVERIES: readonly BundleDelivery[] = ['bundled', 'subpackage', 'remote'];

export interface NormalizedBundles {
  readonly bundles: readonly PlannedBundle[];
  readonly byId: ReadonlyMap<string, PlannedBundle>;
  readonly byPath: ReadonlyMap<string, PlannedBundle>;
  readonly warnings: readonly PackagerWarning[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseAssetRef(raw: unknown, path: string, pointer: string, label: string): AssetRefInput {
  if (!isPlainObject(raw)) {
    throw packagerError('INVALID_ARGUMENT', `${label} 必须是 { uid, path } 对象`, { path, pointer });
  }
  for (const key of Object.keys(raw)) {
    if (key !== 'uid' && key !== 'path') {
      throw packagerError('INVALID_ARGUMENT', `${label} 含未知字段 "${key}"`, {
        path,
        pointer,
        hint: 'AssetRef 只允许 uid 与 path（specs/asset-ref.schema.json）',
      });
    }
  }
  const uid = raw['uid'];
  const refPath = raw['path'];
  if (typeof uid !== 'string' || uid.length === 0) {
    throw packagerError('INVALID_ARGUMENT', `${label}.uid 必须是非空字符串，收到 ${JSON.stringify(uid)}`, {
      path,
      pointer: `${pointer}/uid`,
      hint: '完整 Schema 校验（8 位小写十六进制 UID）由 Project API / bundle.schema.json 负责',
    });
  }
  if (typeof refPath !== 'string' || !isPackagerProjectPath(refPath)) {
    throw packagerError('INVALID_ARGUMENT', `${label}.path 必须是合法的项目内相对 POSIX 路径，收到 ${JSON.stringify(refPath)}`, {
      path,
      pointer: `${pointer}/path`,
    });
  }
  return { uid, path: refPath };
}

function parseIncludes(raw: unknown, path: string): readonly AssetRefInput[] {
  if (raw === undefined) {
    return [];
  }
  if (!Array.isArray(raw)) {
    throw packagerError('INVALID_ARGUMENT', 'bundles includes 必须是数组', { path, pointer: '/includes' });
  }
  return raw.map((item, index) => parseAssetRef(item, path, `/includes/${index}`, `includes[${index}]`));
}

function parsePreloadWith(raw: unknown, path: string): AssetRefInput | null {
  if (raw === undefined || raw === null) {
    return null;
  }
  return parseAssetRef(raw, path, '/preloadWith', 'preloadWith');
}

function normalizeOneBundle(raw: unknown, index: number, warnings: PackagerWarning[]): PlannedBundle {
  const basePath = `bundles[${index}]`;
  if (!isPlainObject(raw)) {
    throw packagerError('INVALID_ARGUMENT', 'bundle 必须是对象', { path: basePath });
  }
  const input = raw as PackageBundle & Record<string, unknown>;
  const idRaw = input['id'];
  if (typeof idRaw !== 'string' || !BUNDLE_ID_PATTERN.test(idRaw)) {
    throw packagerError('INVALID_ARGUMENT', `bundle id 必须匹配 ^[a-z0-9][a-z0-9-]*$，收到 ${JSON.stringify(idRaw)}`, {
      path: basePath,
      pointer: '/id',
      hint: 'bundle id 是稳定标识，同时用于推导分包目录 subpackages/<id>/',
    });
  }
  const id = idRaw;
  const defaultPath = `bundles/${id}.bundle.json`;
  const pathRaw = input['path'];
  let path: string;
  if (pathRaw === undefined) {
    path = defaultPath;
  } else if (typeof pathRaw === 'string' && isPackagerBundlePath(pathRaw)) {
    path = pathRaw;
  } else {
    throw packagerError('INVALID_ARGUMENT', `bundle "${id}" 的来源路径必须是 bundles/*.bundle.json 形式的项目内路径，收到 ${JSON.stringify(pathRaw)}`, {
      path: basePath,
      pointer: '/path',
      hint: '入口路径可省略（按 bundles/<id>.bundle.json 推导），或显式传入项目内相对路径',
    });
  }

  const versionRaw = input['version'];
  if (versionRaw !== undefined && (typeof versionRaw !== 'number' || !Number.isInteger(versionRaw) || versionRaw < 1)) {
    throw packagerError('INVALID_ARGUMENT', `bundle "${id}" 的 version 必须是 ≥1 的整数`, {
      path,
      pointer: '/version',
    });
  }

  const nameRaw = input['name'];
  if (nameRaw !== undefined && (typeof nameRaw !== 'string' || nameRaw.length === 0)) {
    throw packagerError('INVALID_ARGUMENT', `bundle "${id}" 的 name 必须是非空字符串`, { path, pointer: '/name' });
  }
  const name = nameRaw ?? id;

  const deliveryRaw = input['delivery'];
  let delivery: BundleDelivery;
  if (deliveryRaw === undefined) {
    delivery = 'bundled';
  } else if (typeof deliveryRaw === 'string' && (DELIVERIES as readonly string[]).includes(deliveryRaw)) {
    delivery = deliveryRaw as BundleDelivery;
  } else {
    throw packagerError('INVALID_ARGUMENT', `bundle "${id}" 的 delivery 必须是 ${DELIVERIES.join(' / ')}，收到 ${JSON.stringify(deliveryRaw)}`, {
      path,
      pointer: '/delivery',
    });
  }

  const priorityRaw = input['priority'];
  let priority: number | null = null;
  if (priorityRaw !== undefined) {
    if (typeof priorityRaw !== 'number' || !Number.isInteger(priorityRaw) || priorityRaw < 0) {
      throw packagerError('INVALID_ARGUMENT', `bundle "${id}" 的 priority 必须是 ≥0 的整数`, {
        path,
        pointer: '/priority',
      });
    }
    priority = priorityRaw;
  } else {
    warnings.push({
      code: 'PRIORITY_MISSING',
      path,
      message: `bundle "${id}" 未声明 priority，未纳入预加载顺序检查（docs/architecture/09-project-structure.md §8 要求声明优先级）`,
    });
  }

  const estimatedRaw = input['estimatedBytes'];
  let estimatedBytes = 0;
  if (estimatedRaw !== undefined) {
    if (typeof estimatedRaw !== 'number' || !Number.isInteger(estimatedRaw) || estimatedRaw < 0) {
      throw packagerError('INVALID_ARGUMENT', `bundle "${id}" 的 estimatedBytes 必须是 ≥0 的整数`, {
        path,
        pointer: '/estimatedBytes',
      });
    }
    estimatedBytes = estimatedRaw;
  } else {
    warnings.push({
      code: 'ESTIMATED_BYTES_MISSING',
      path,
      message: `bundle "${id}" 未声明 estimatedBytes，预算按 0 估算（估算结果不代表实际文件体积）`,
    });
  }

  const includes = parseIncludes(input['includes'], path);
  const preloadWith = parsePreloadWith(input['preloadWith'], path);

  return {
    id,
    path,
    name,
    delivery,
    priority,
    estimatedBytes,
    includes,
    preloadWith,
  };
}

/**
 * 规范化 & 校验 bundle 列表（不修改输入）。
 *
 * @throws EngineError INVALID_ARGUMENT
 */
export function normalizeBundles(bundlesInput: readonly PackageBundle[]): NormalizedBundles {
  if (!Array.isArray(bundlesInput)) {
    throw packagerError('INVALID_ARGUMENT', 'bundles 必须是数组', { path: 'bundles' });
  }
  const warnings: PackagerWarning[] = [];
  const bundles: PlannedBundle[] = [];
  const byId = new Map<string, PlannedBundle>();
  const byPath = new Map<string, PlannedBundle>();

  for (let index = 0; index < bundlesInput.length; index += 1) {
    const bundle = normalizeOneBundle(bundlesInput[index], index, warnings);
    const existingId = byId.get(bundle.id);
    if (existingId !== undefined) {
      throw packagerError('INVALID_ARGUMENT', `bundle id 重复："${bundle.id}"（${existingId.path} 与 ${bundle.path}）`, {
        path: bundle.path,
        pointer: '/id',
        hint: '每个 bundle 的 id 必须唯一；重复 id 会导致分包目录冲突',
      });
    }
    const existingPath = byPath.get(bundle.path);
    if (existingPath !== undefined) {
      throw packagerError('INVALID_ARGUMENT', `bundle 来源路径重复："${bundle.path}"`, {
        path: bundle.path,
        hint: `bundle "${existingPath.id}" 与 "${bundle.id}" 使用了同一路径`,
      });
    }
    byId.set(bundle.id, bundle);
    byPath.set(bundle.path, bundle);
    bundles.push(bundle);
  }

  bundles.sort((a, b) => compareStrings(a.id, b.id));
  warnings.sort((a, b) => compareStrings(a.path, b.path) || compareStrings(a.code, b.code));
  return { bundles, byId, byPath, warnings };
}

/**
 * 校验 `preloadWith` 引用存在、无自引用、无环、不跨越 remote 与非 remote。
 *
 * @throws EngineError NOT_FOUND / INVALID_ARGUMENT
 */
export function validatePreloadGraph(bundles: readonly PlannedBundle[], byPath: ReadonlyMap<string, PlannedBundle>): void {
  for (const bundle of bundles) {
    const preload = bundle.preloadWith;
    if (preload === null) {
      continue;
    }
    const target = byPath.get(preload.path);
    if (target === undefined) {
      throw packagerError('NOT_FOUND', `bundle "${bundle.id}" 的 preloadWith 指向不存在的 bundle "${preload.path}"`, {
        path: bundle.path,
        pointer: '/preloadWith/path',
        hint: `可引用的 bundle 路径：${[...byPath.keys()].sort(compareStrings).join(', ') || '(无)'}`,
      });
    }
    if (target.path === bundle.path) {
      throw packagerError('INVALID_ARGUMENT', `bundle "${bundle.id}" 的 preloadWith 不能指向自身`, {
        path: bundle.path,
        pointer: '/preloadWith',
      });
    }
    if ((bundle.delivery === 'remote') !== (target.delivery === 'remote')) {
      throw packagerError(
        'INVALID_ARGUMENT',
        `bundle "${bundle.id}"（${bundle.delivery}）的 preloadWith 不能跨 remote 与非 remote 引用 "${target.id}"（${target.delivery}）`,
        {
          path: bundle.path,
          pointer: '/preloadWith',
          hint: '远程包由 remote-assets 服务下载；预加载依赖必须同属随包/分包，或同属远程包',
        },
      );
    }
  }

  // 环检测（确定性遍历：按 id 升序）。
  const state = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];
  const visit = (bundle: PlannedBundle): void => {
    const current = state.get(bundle.path) ?? 0;
    if (current === 2) {
      return;
    }
    if (current === 1) {
      const start = stack.indexOf(bundle.path);
      const cycle = [...stack.slice(start < 0 ? 0 : start), bundle.path];
      throw packagerError('INVALID_ARGUMENT', `bundle preloadWith 存在循环引用：${cycle.join(' -> ')}`, {
        path: bundle.path,
        pointer: '/preloadWith',
        hint: 'preloadWith 是有向预加载依赖，必须无环',
        details: { cycle },
      });
    }
    state.set(bundle.path, 1);
    stack.push(bundle.path);
    const preload = bundle.preloadWith;
    if (preload !== null) {
      const next = byPath.get(preload.path);
      if (next !== undefined) {
        visit(next);
      }
    }
    stack.pop();
    state.set(bundle.path, 2);
  };
  for (const bundle of bundles) {
    visit(bundle);
  }
}
