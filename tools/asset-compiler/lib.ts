/**
 * `asset-compiler` 核心库：输入校验 → 源文件哈希 → 分包/清单构造 → WGSL 变体（构建期）
 * → 临时目录写入 → 自校验 → 原子替换 outDir。
 *
 * 约束（AGENTS.md / docs/architecture/04-asset-lifecycle.md / 08-platform-services.md）：
 * - 零第三方依赖；只用 node:* 内建、仓库内 `tools/build-shaders` 与 `@ventogame/assets` 校验；
 * - WGSL 是唯一事实来源；GLSL ES 3.00 变体只由构建期 `buildShaders`（naga）生成，这里不做运行时转译；
 * - 输出确定（排序、无时间戳、相对 POSIX 路径、2 空格 JSON + 末尾换行）；
 * - 失败不破坏已有 outDir，不泄漏临时目录；源文件只读。
 */

import { randomBytes } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import type { Dirent } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';

import {
  MEMORY_CATEGORIES,
  normalizeAssetManifest,
  validateAssetId,
} from '../../packages/assets/src/index';
import type { AssetManifest, MemoryCategory } from '../../packages/assets/src/index';
import { buildShaders } from '../build-shaders';
import { computeFileSha256, validateCompiledOutput } from './check-output';
import {
  AssetCompilerError,
  CHECKSUM_ALGORITHM,
  COMPILER_NAME,
  COMPILER_VERSION,
  DEFAULT_PACK_ID,
  OUTPUT_SCHEMA_VERSION,
  PACK_MANIFEST_FILE,
  compareStrings,
  hasControlCharacter,
  isPlainObject,
  isSafeRelativePath,
  isValidPackId,
} from './schema';
import type {
  BuildAssetEntry,
  BuildMetadata,
  BuildPackSummary,
  CompiledAssetDefinition,
  CompiledManifest,
  CompiledPackFileEntry,
  CompiledPackManifest,
  CompileAssetsOptions,
  CompileAssetsResult,
  ShaderVariantFileEntry,
  ShaderVariantsInfo,
} from './schema';

export * from './schema';
export { computeFileSha256, validateCompiledOutput } from './check-output';
export type { ValidationIssue, ValidationResult } from './schema';

const STAGING_PREFIX = '.vento-asset-compiler-staging-';
const BACKUP_PREFIX = '.vento-asset-compiler-backup-';

const SOURCE_KEYS: ReadonlySet<string> = new Set([
  'version',
  'engineVersion',
  'assetVersion',
  'assets',
  'packs',
]);
const ASSET_KEYS: ReadonlySet<string> = new Set([
  'id',
  'type',
  'source',
  'pack',
  'dependencies',
  'category',
  'estimatedBytes',
  'metadata',
  'runtimePath',
]);
const PACK_KEYS: ReadonlySet<string> = new Set(['id', 'assets']);
const ESTIMATED_BYTES_KEYS: ReadonlySet<string> = new Set(['download', 'decode', 'gpu']);
const FORBIDDEN_SOURCE_EXTENSIONS: ReadonlySet<string> = new Set(['.glsl', '.hlsl']);

interface EstimatedBytesShape {
  readonly download?: number;
  readonly decode?: number;
  readonly gpu?: number;
}

interface ValidatedAssetInput {
  readonly index: number;
  readonly id: string;
  readonly type: string;
  readonly source: string;
  readonly packId: string;
  readonly dependencies: readonly string[];
  readonly dependenciesProvided: boolean;
  readonly category: MemoryCategory | undefined;
  readonly estimatedBytes: EstimatedBytesShape | undefined;
  readonly metadata: Readonly<Record<string, unknown>> | undefined;
  readonly runtimePath: string;
}

interface ValidatedSource {
  readonly engineVersion: string;
  readonly assetVersion: string;
  readonly assets: readonly ValidatedAssetInput[];
  readonly assetById: ReadonlyMap<string, ValidatedAssetInput>;
  readonly packIds: readonly string[];
}

interface ResolvedAsset extends ValidatedAssetInput {
  readonly sourceAbs: string;
  readonly sizeBytes: number;
  readonly checksum: string;
}

interface ResolvedShaderSource {
  readonly dirAbs: string;
  readonly dirReal: string;
  readonly sourceDirDisplay: string;
}

interface BuiltPack {
  readonly packId: string;
  readonly manifestRel: string;
  readonly manifest: CompiledPackManifest;
  readonly assets: readonly ResolvedAsset[];
  readonly totalBytes: number;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function fail(
  code: string,
  path: string,
  message: string,
  details?: Readonly<Record<string, unknown>>,
): never {
  throw new AssetCompilerError(code, `${path}: ${message}`, {
    path,
    ...(details ?? {}),
  });
}

function toPosixPath(value: string): string {
  return value.split(sep).join('/');
}

function rejectUnknownKeys(
  value: Readonly<Record<string, unknown>>,
  allowed: ReadonlySet<string>,
  path: string,
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      fail('INVALID_SOURCE', path === '' ? key : `${path}.${key}`, `unknown field "${key}"`);
    }
  }
}

function validateNonEmptyTrimmedString(value: unknown, path: string, field: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    fail('INVALID_SOURCE', path, `${field} must be a non-empty string`);
  }
  if (value !== value.trim()) {
    fail('INVALID_SOURCE', path, `${field} must not have leading or trailing whitespace`);
  }
  if (hasControlCharacter(value)) {
    fail('INVALID_SOURCE', path, `${field} must not contain control characters`);
  }
  return value;
}

function validatePackIdValue(value: unknown, path: string): string {
  if (!isValidPackId(value)) {
    fail(
      'INVALID_PACK_ID',
      path,
      'pack id must be a single path segment matching ^[A-Za-z0-9][A-Za-z0-9._-]*$ (no slash, no "..", no trailing dot)',
    );
  }
  return value;
}

function validateRelativePathValue(
  value: unknown,
  path: string,
  code: string,
  label: string,
): string {
  if (!isSafeRelativePath(value)) {
    fail(
      code,
      path,
      `${label} must be a safe relative POSIX path (no absolute path, backslash, empty segment, "." or "..")`,
    );
  }
  return value;
}

function validateRuntimePathValue(value: unknown, path: string): string {
  const result = validateRelativePathValue(value, path, 'INVALID_RUNTIME_PATH', 'runtimePath');
  if (result.toLowerCase() === PACK_MANIFEST_FILE.toLowerCase()) {
    fail(
      'INVALID_RUNTIME_PATH',
      path,
      `runtimePath must not be "${PACK_MANIFEST_FILE}" (reserved for the pack manifest)`,
    );
  }
  return result;
}

function validateAssetIdValue(value: unknown, path: string, code: string): string {
  try {
    return validateAssetId(value, path);
  } catch (error) {
    fail(code, path, errorMessage(error));
  }
}

function validateEstimatedBytesValue(value: unknown, path: string): EstimatedBytesShape | undefined {
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) {
    fail('INVALID_ESTIMATED_BYTES', path, 'estimatedBytes must be an object { download?, decode?, gpu? }');
  }
  rejectUnknownKeys(value, ESTIMATED_BYTES_KEYS, path);
  const result: { download?: number; decode?: number; gpu?: number } = {};
  for (const key of ['download', 'decode', 'gpu'] as const) {
    const fieldValue = value[key];
    if (fieldValue === undefined) continue;
    if (
      typeof fieldValue !== 'number' ||
      !Number.isFinite(fieldValue) ||
      fieldValue < 0 ||
      !Number.isSafeInteger(fieldValue)
    ) {
      fail(
        'INVALID_ESTIMATED_BYTES',
        `${path}.${key}`,
        'estimated byte counts must be finite non-negative safe integers',
      );
    }
    result[key] = fieldValue;
  }
  return result;
}

function validateJsonMetadataValue(value: unknown, path: string, seen: Set<object>): void {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      fail('INVALID_METADATA', path, 'metadata numbers must be finite');
    }
    return;
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) fail('INVALID_METADATA', path, 'metadata must not contain circular references');
    seen.add(value);
    const items: readonly unknown[] = value;
    for (let i = 0; i < items.length; i += 1) {
      validateJsonMetadataValue(items[i], `${path}[${i}]`, seen);
    }
    seen.delete(value);
    return;
  }
  if (isPlainObject(value)) {
    if (seen.has(value)) fail('INVALID_METADATA', path, 'metadata must not contain circular references');
    seen.add(value);
    for (const key of Object.keys(value)) {
      validateJsonMetadataValue(value[key], `${path}.${key}`, seen);
    }
    seen.delete(value);
    return;
  }
  fail(
    'INVALID_METADATA',
    path,
    'metadata must contain only JSON values (null, string, boolean, finite number, array, object)',
  );
}

function cloneSortedJson(value: unknown): unknown {
  if (Array.isArray(value)) {
    const items: readonly unknown[] = value;
    return items.map((item) => cloneSortedJson(item));
  }
  if (isPlainObject(value)) {
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort(compareStrings)) {
      result[key] = cloneSortedJson(value[key]);
    }
    return result;
  }
  return value;
}

function validateMetadataValue(
  value: unknown,
  path: string,
): Readonly<Record<string, unknown>> | undefined {
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) {
    fail('INVALID_METADATA', path, 'metadata must be a plain object');
  }
  validateJsonMetadataValue(value, path, new Set<object>());
  const cloned = cloneSortedJson(value);
  if (!isPlainObject(cloned)) {
    fail('INVALID_METADATA', path, 'metadata must be a plain object');
  }
  return cloned;
}

function validateDependenciesValue(
  value: unknown,
  path: string,
): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    fail('INVALID_DEPENDENCY', path, 'dependencies must be an array of asset ids');
  }
  const items: readonly unknown[] = value;
  const seen = new Set<string>();
  const dependencies: string[] = [];
  for (let i = 0; i < items.length; i += 1) {
    const dependency = validateAssetIdValue(
      items[i],
      `${path}[${i}]`,
      'INVALID_DEPENDENCY',
    );
    if (seen.has(dependency)) {
      fail('DUPLICATE_DEPENDENCY', `${path}[${i}]`, `duplicate dependency "${dependency}"`);
    }
    seen.add(dependency);
    dependencies.push(dependency);
  }
  return dependencies;
}

function validateCategoryValue(value: unknown, path: string): MemoryCategory | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== 'string' ||
    !(MEMORY_CATEGORIES as readonly string[]).includes(value)
  ) {
    fail(
      'INVALID_CATEGORY',
      path,
      `category must be one of ${MEMORY_CATEGORIES.join(' / ')}`,
    );
  }
  return value as MemoryCategory;
}

interface PackDeclaration {
  readonly index: number;
  readonly id: string;
  readonly assets: readonly string[] | undefined;
}

function validatePackRuntimePaths(
  assetsById: ReadonlyMap<string, ValidatedAssetInput>,
  packIds: readonly string[],
): void {
  for (const packId of packIds) {
    const packAssets = [...assetsById.values()]
      .filter((asset) => asset.packId === packId)
      .sort((a, b) => compareStrings(a.runtimePath, b.runtimePath));
    for (let i = 0; i < packAssets.length; i += 1) {
      const left = packAssets[i];
      if (left === undefined) continue;
      for (let j = i + 1; j < packAssets.length; j += 1) {
        const right = packAssets[j];
        if (right === undefined) continue;
        if (left.runtimePath === right.runtimePath) {
          fail(
            'RUNTIME_PATH_CONFLICT',
            `assets[${right.index}].runtimePath`,
            `runtimePath "${right.runtimePath}" in pack "${packId}" is already used by asset "${left.id}"`,
            { packId, runtimePath: right.runtimePath, assetIds: [left.id, right.id] },
          );
        }
        if (
          left.runtimePath.startsWith(`${right.runtimePath}/`) ||
          right.runtimePath.startsWith(`${left.runtimePath}/`)
        ) {
          fail(
            'RUNTIME_PATH_CONFLICT',
            `assets[${right.index}].runtimePath`,
            `runtimePath "${right.runtimePath}" conflicts with "${left.runtimePath}" (file/directory ancestor) in pack "${packId}"`,
            { packId, runtimePath: right.runtimePath, assetIds: [left.id, right.id] },
          );
        }
      }
    }
  }
}

function validateDependencyGraph(assetsById: ReadonlyMap<string, ValidatedAssetInput>): void {
  for (const asset of assetsById.values()) {
    for (let i = 0; i < asset.dependencies.length; i += 1) {
      const dependency = asset.dependencies[i];
      if (dependency === undefined) continue;
      if (!assetsById.has(dependency)) {
        fail(
          'MISSING_DEPENDENCY',
          `assets[${asset.index}].dependencies[${i}]`,
          `asset "${asset.id}" depends on unknown asset "${dependency}"`,
          { assetId: asset.id, dependency },
        );
      }
    }
  }

  const state = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];
  const visit = (id: string): void => {
    state.set(id, 1);
    stack.push(id);
    const asset = assetsById.get(id);
    if (asset === undefined) {
      stack.pop();
      state.set(id, 2);
      return;
    }
    for (let i = 0; i < asset.dependencies.length; i += 1) {
      const dependency = asset.dependencies[i];
      if (dependency === undefined) continue;
      const dependencyState = state.get(dependency) ?? 0;
      if (dependencyState === 1) {
        const start = stack.indexOf(dependency);
        const cycle = [...(start >= 0 ? stack.slice(start) : stack), dependency];
        fail(
          'DEPENDENCY_CYCLE',
          `assets[${asset.index}].dependencies[${i}]`,
          `circular asset dependency detected: ${cycle.join(' -> ')}`,
          { cycle },
        );
      }
      if (dependencyState === 0) {
        visit(dependency);
      }
    }
    stack.pop();
    state.set(id, 2);
  };
  for (const id of [...assetsById.keys()].sort(compareStrings)) {
    if ((state.get(id) ?? 0) === 0) {
      visit(id);
    }
  }
}

function validateSource(rawSource: unknown): ValidatedSource {
  if (!isPlainObject(rawSource)) {
    fail('INVALID_SOURCE', 'source', 'source manifest must be a JSON object');
  }
  rejectUnknownKeys(rawSource, SOURCE_KEYS, '');

  if (rawSource.version !== 1) {
    fail(
      'INVALID_SOURCE',
      'version',
      `source manifest version must be 1 (got ${String(rawSource.version)})`,
    );
  }
  const engineVersion = validateNonEmptyTrimmedString(
    rawSource.engineVersion,
    'engineVersion',
    'engineVersion',
  );
  const assetVersion = validateNonEmptyTrimmedString(
    rawSource.assetVersion,
    'assetVersion',
    'assetVersion',
  );

  const rawAssets = rawSource.assets;
  if (!Array.isArray(rawAssets) || rawAssets.length === 0) {
    fail('INVALID_SOURCE', 'assets', 'assets must be a non-empty array');
  }

  const assets: ValidatedAssetInput[] = [];
  const assetsById = new Map<string, ValidatedAssetInput>();
  const firstIndexById = new Map<string, number>();

  for (let i = 0; i < rawAssets.length; i += 1) {
    const rawEntry: unknown = rawAssets[i];
    const entryPath = `assets[${i}]`;
    if (!isPlainObject(rawEntry)) {
      fail('INVALID_SOURCE', entryPath, 'asset entry must be an object');
    }
    rejectUnknownKeys(rawEntry, ASSET_KEYS, entryPath);

    const id = validateAssetIdValue(rawEntry.id, `${entryPath}.id`, 'INVALID_ASSET_ID');
    if (firstIndexById.has(id)) {
      fail(
        'DUPLICATE_ASSET_ID',
        `${entryPath}.id`,
        `duplicate asset id "${id}" (first declared at assets[${firstIndexById.get(id)}])`,
        { assetId: id, firstIndex: firstIndexById.get(id) },
      );
    }
    firstIndexById.set(id, i);

    const type = validateNonEmptyTrimmedString(rawEntry.type, `${entryPath}.type`, 'type');
    const source = validateRelativePathValue(
      rawEntry.source,
      `${entryPath}.source`,
      'INVALID_SOURCE_PATH',
      'source',
    );
    const sourceExtension = extname(source).toLowerCase();
    if (FORBIDDEN_SOURCE_EXTENSIONS.has(sourceExtension)) {
      fail(
        'UNSUPPORTED_FILE',
        `${entryPath}.source`,
        `source "${source}" has unsupported extension "${sourceExtension}"; handwritten GLSL/HLSL sources are forbidden (WGSL is the single source of truth and GLSL is generated at build time)`,
      );
    }

    const packId =
      rawEntry.pack === undefined
        ? DEFAULT_PACK_ID
        : validatePackIdValue(rawEntry.pack, `${entryPath}.pack`);

    const dependenciesValue = validateDependenciesValue(
      rawEntry.dependencies,
      `${entryPath}.dependencies`,
    );
    const dependenciesProvided = rawEntry.dependencies !== undefined;
    const dependencies = dependenciesValue ?? [];

    const category = validateCategoryValue(rawEntry.category, `${entryPath}.category`);
    const estimatedBytes = validateEstimatedBytesValue(
      rawEntry.estimatedBytes,
      `${entryPath}.estimatedBytes`,
    );
    const metadata = validateMetadataValue(rawEntry.metadata, `${entryPath}.metadata`);

    let runtimePath: string;
    if (rawEntry.runtimePath !== undefined) {
      runtimePath = validateRuntimePathValue(rawEntry.runtimePath, `${entryPath}.runtimePath`);
    } else {
      runtimePath = source;
      if (runtimePath.toLowerCase() === PACK_MANIFEST_FILE.toLowerCase()) {
        fail(
          'INVALID_RUNTIME_PATH',
          `${entryPath}.runtimePath`,
          `default runtimePath from source "${source}" collides with reserved "${PACK_MANIFEST_FILE}"; set runtimePath explicitly`,
        );
      }
    }

    const asset: ValidatedAssetInput = {
      index: i,
      id,
      type,
      source,
      packId,
      dependencies,
      dependenciesProvided,
      category,
      estimatedBytes,
      metadata,
      runtimePath,
    };
    assets.push(asset);
    assetsById.set(id, asset);
  }

  // ---- packs 声明 / 推导 ----------------------------------------------------
  const packIds: string[] = [];
  if (rawSource.packs !== undefined) {
    if (!Array.isArray(rawSource.packs) || rawSource.packs.length === 0) {
      fail('INVALID_SOURCE', 'packs', 'packs must be a non-empty array when provided');
    }
    const declarations: PackDeclaration[] = [];
    const declaredById = new Map<string, PackDeclaration>();
    for (let k = 0; k < rawSource.packs.length; k += 1) {
      const rawPack: unknown = rawSource.packs[k];
      const packPath = `packs[${k}]`;
      if (!isPlainObject(rawPack)) {
        fail('INVALID_SOURCE', packPath, 'pack declaration must be an object');
      }
      rejectUnknownKeys(rawPack, PACK_KEYS, packPath);
      const id = validatePackIdValue(rawPack.id, `${packPath}.id`);
      if (declaredById.has(id)) {
        fail(
          'DUPLICATE_PACK_ID',
          `${packPath}.id`,
          `duplicate pack id "${id}" (first declared at packs[${declaredById.get(id)?.index}])`,
          { packId: id },
        );
      }
      let declaredAssets: readonly string[] | undefined;
      if (rawPack.assets !== undefined) {
        if (!Array.isArray(rawPack.assets)) {
          fail('INVALID_SOURCE', `${packPath}.assets`, 'pack assets must be an array of asset ids');
        }
        const list: string[] = [];
        const seen = new Set<string>();
        const rawList: readonly unknown[] = rawPack.assets;
        for (let j = 0; j < rawList.length; j += 1) {
          const assetId = validateAssetIdValue(
            rawList[j],
            `${packPath}.assets[${j}]`,
            'INVALID_DEPENDENCY',
          );
          if (seen.has(assetId)) {
            fail(
              'DUPLICATE_PACK_ASSET',
              `${packPath}.assets[${j}]`,
              `duplicate asset "${assetId}" in pack declaration "${id}"`,
            );
          }
          seen.add(assetId);
          list.push(assetId);
        }
        declaredAssets = list;
      }
      const declaration: PackDeclaration = { index: k, id, assets: declaredAssets };
      declarations.push(declaration);
      declaredById.set(id, declaration);
    }

    for (const asset of assets) {
      if (!declaredById.has(asset.packId)) {
        fail(
          'UNDECLARED_PACK',
          `assets[${asset.index}].pack`,
          `pack "${asset.packId}" is not declared in packs`,
          { assetId: asset.id, packId: asset.packId },
        );
      }
    }

    for (const declaration of declarations) {
      const assigned = assets.filter((asset) => asset.packId === declaration.id);
      if (declaration.assets !== undefined) {
        const listed = new Set(declaration.assets);
        for (let j = 0; j < declaration.assets.length; j += 1) {
          const listedId = declaration.assets[j];
          if (listedId === undefined) continue;
          const listedAsset = assetsById.get(listedId);
          if (listedAsset === undefined) {
            fail(
              'UNKNOWN_PACK_ASSET',
              `packs[${declaration.index}].assets[${j}]`,
              `pack "${declaration.id}" lists unknown asset "${listedId}"`,
            );
          }
          if (listedAsset.packId !== declaration.id) {
            fail(
              'PACK_ASSIGNMENT_MISMATCH',
              `packs[${declaration.index}].assets[${j}]`,
              `asset "${listedId}" belongs to pack "${listedAsset.packId}", not "${declaration.id}"`,
            );
          }
        }
        for (const assignedAsset of assigned) {
          if (!listed.has(assignedAsset.id)) {
            fail(
              'PACK_ASSET_LIST_MISMATCH',
              `packs[${declaration.index}].assets`,
              `pack "${declaration.id}" lists assets explicitly but omits "${assignedAsset.id}" assigned via assets[${assignedAsset.index}].pack`,
            );
          }
        }
      }
      if (assigned.length === 0) {
        fail(
          'EMPTY_PACK',
          `packs[${declaration.index}].id`,
          `pack "${declaration.id}" must contain at least one asset`,
        );
      }
      packIds.push(declaration.id);
    }
    packIds.sort(compareStrings);
  } else {
    const derived = new Set<string>();
    for (const asset of assets) derived.add(asset.packId);
    packIds.push(...[...derived].sort(compareStrings));
  }

  validatePackRuntimePaths(assetsById, packIds);
  validateDependencyGraph(assetsById);

  return { engineVersion, assetVersion, assets, assetById: assetsById, packIds };
}

// ---------------------------------------------------------------------------
// 文件系统辅助
// ---------------------------------------------------------------------------

function isContained(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/** 解析可能尚不存在的路径：对已存在的最近祖先做 realpath，再拼回尾部。 */
function resolvePossiblyMissingPath(target: string): string {
  const tail: string[] = [];
  let current = resolve(target);
  for (;;) {
    if (existsSync(current)) {
      const real = realpathSync(current);
      return tail.length === 0 ? real : join(real, ...tail.reverse());
    }
    const parent = dirname(current);
    if (parent === current) return resolve(target);
    tail.push(basename(current));
    current = parent;
  }
}

function listFilesRecursive(rootDir: string): string[] {
  const files: string[] = [];
  const walk = (dir: string, prefix: string): void => {
    const entries: Dirent[] = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      compareStrings(a.name, b.name),
    );
    for (const entry of entries) {
      const relativePath = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      const absolutePath = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(absolutePath, relativePath);
      } else {
        files.push(relativePath);
      }
    }
  };
  walk(rootDir, '');
  return files.sort(compareStrings);
}

function uniqueSiblingPath(parentDir: string, prefix: string): string {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const candidate = join(parentDir, `${prefix}${randomBytes(6).toString('hex')}`);
    if (!existsSync(candidate)) return candidate;
  }
  throw new AssetCompilerError(
    'OUTPUT_REPLACE_FAILED',
    `unable to allocate a unique temporary sibling path in ${parentDir}`,
  );
}

/** 失败安全清理守卫：只删除位于 parentDir 下且带指定前缀的目录。 */
function safeRemoveTree(dir: string, parentDir: string, prefix: string): void {
  try {
    if (dirname(dir) !== parentDir) return;
    if (!basename(dir).startsWith(prefix)) return;
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // 清理是 best-effort：绝不删除非预期路径，也不掩盖主错误。
  }
}

function replaceOutputDirectory(stagingDir: string, outDir: string, parentDir: string): void {
  let backupDir: string | undefined;
  if (existsSync(outDir)) {
    const candidate = uniqueSiblingPath(parentDir, BACKUP_PREFIX);
    try {
      renameSync(outDir, candidate);
      backupDir = candidate;
    } catch (error) {
      throw new AssetCompilerError(
        'OUTPUT_REPLACE_FAILED',
        `failed to move existing outDir aside: ${errorMessage(error)}`,
        { cause: errorMessage(error) },
      );
    }
  }
  try {
    renameSync(stagingDir, outDir);
  } catch (error) {
    let restoreError: string | undefined;
    if (backupDir !== undefined) {
      try {
        renameSync(backupDir, outDir);
        backupDir = undefined;
      } catch (restoreFailure) {
        restoreError = errorMessage(restoreFailure);
      }
    }
    if (restoreError !== undefined && backupDir !== undefined) {
      throw new AssetCompilerError(
        'OUTPUT_REPLACE_FAILED',
        `failed to move staged output into place and restore previous outDir; previous output is preserved at ${backupDir}`,
        { cause: errorMessage(error), backupPath: backupDir, restoreError },
      );
    }
    throw new AssetCompilerError(
      'OUTPUT_REPLACE_FAILED',
      `failed to move staged output into place: ${errorMessage(error)}`,
      { cause: errorMessage(error) },
    );
  }
  if (backupDir !== undefined) {
    safeRemoveTree(backupDir, parentDir, BACKUP_PREFIX);
  }
}

function displayShaderSourceDir(dirReal: string, rootReal: string): string {
  const rel = relative(rootReal, dirReal);
  if (rel === '') return '.';
  if (!rel.startsWith('..') && !isAbsolute(rel)) return toPosixPath(rel);
  const base = basename(dirReal);
  return base.length > 0 ? base : 'shader-src';
}

/** 2 空格缩进 + 末尾换行；调用方负责先构建有序对象/排序数组。 */
export function formatCompiledJson(value: unknown): string {
  const text = JSON.stringify(value, null, 2);
  if (text === undefined) {
    throw new AssetCompilerError('INTERNAL_ERROR', 'failed to serialize compiled output as JSON');
  }
  return `${text}\n`;
}

// ---------------------------------------------------------------------------
// 编译入口
// ---------------------------------------------------------------------------

/**
 * 编译资源清单与分包。任何校验/读取/着色器/写入错误都会抛出 `AssetCompilerError`，
 * 且不会修改已有 `outDir`、不会留下临时目录。
 */
export async function compileAssets(options: CompileAssetsOptions): Promise<CompileAssetsResult> {
  if (typeof options.outDir !== 'string' || options.outDir.length === 0) {
    throw new AssetCompilerError('INVALID_ARGUMENT', 'outDir is required');
  }
  if ((options.sourcePath === undefined) === (options.source === undefined)) {
    throw new AssetCompilerError(
      'INVALID_ARGUMENT',
      'provide exactly one of sourcePath or source',
    );
  }

  let rawSource: unknown;
  let sourcePathAbs: string | undefined;
  if (options.sourcePath !== undefined) {
    sourcePathAbs = resolve(options.sourcePath);
    let stat;
    try {
      stat = statSync(sourcePathAbs);
    } catch (error) {
      throw new AssetCompilerError(
        'SOURCE_MANIFEST_NOT_FOUND',
        `cannot read source manifest: ${sourcePathAbs}`,
        { path: sourcePathAbs, cause: errorMessage(error) },
      );
    }
    if (!stat.isFile()) {
      throw new AssetCompilerError(
        'SOURCE_MANIFEST_INVALID',
        `source manifest is not a regular file: ${sourcePathAbs}`,
        { path: sourcePathAbs },
      );
    }
    let text: string;
    try {
      text = readFileSync(sourcePathAbs, 'utf8');
    } catch (error) {
      throw new AssetCompilerError(
        'SOURCE_MANIFEST_NOT_FOUND',
        `cannot read source manifest: ${sourcePathAbs}`,
        { path: sourcePathAbs, cause: errorMessage(error) },
      );
    }
    try {
      rawSource = JSON.parse(text);
    } catch (error) {
      throw new AssetCompilerError(
        'INVALID_SOURCE_JSON',
        `source manifest is not valid JSON: ${errorMessage(error)}`,
        { cause: errorMessage(error) },
      );
    }
  } else {
    rawSource = options.source;
  }

  const validated = validateSource(rawSource);

  // ---- rootDir -------------------------------------------------------------
  const rootInput =
    options.rootDir ??
    (sourcePathAbs !== undefined ? dirname(sourcePathAbs) : process.cwd());
  const rootAbs = resolve(rootInput);
  let rootStat;
  try {
    rootStat = statSync(rootAbs);
  } catch (error) {
    throw new AssetCompilerError('INVALID_ROOT', `rootDir does not exist: ${rootAbs}`, {
      path: rootAbs,
      cause: errorMessage(error),
    });
  }
  if (!rootStat.isDirectory()) {
    throw new AssetCompilerError('INVALID_ROOT', `rootDir is not a directory: ${rootAbs}`, {
      path: rootAbs,
    });
  }
  const rootReal = realpathSync(rootAbs);

  // ---- 解析并哈希源资源文件 -------------------------------------------------
  const resolvedAssets = new Map<string, ResolvedAsset>();
  for (const asset of validated.assets) {
    const pathField = `assets[${asset.index}].source`;
    const absolute = resolve(rootReal, ...asset.source.split('/'));
    if (!isContained(rootReal, absolute) || relative(rootReal, absolute) === '') {
      fail('SOURCE_PATH_ESCAPE', pathField, `source "${asset.source}" escapes rootDir`);
    }
    let stat;
    try {
      stat = statSync(absolute);
    } catch (error) {
      const errno = error as { readonly code?: unknown };
      if (errno.code === 'ENOENT') {
        fail('SOURCE_NOT_FOUND', pathField, `source file not found: "${asset.source}"`);
      }
      fail('SOURCE_READ_FAILED', pathField, `cannot stat source "${asset.source}": ${errorMessage(error)}`);
    }
    if (!stat.isFile()) {
      fail(
        'UNSUPPORTED_FILE',
        pathField,
        `source must be a regular file (directories/devices are not supported): "${asset.source}"`,
      );
    }
    let real: string;
    try {
      real = realpathSync(absolute);
    } catch (error) {
      fail('SOURCE_READ_FAILED', pathField, `cannot resolve source "${asset.source}": ${errorMessage(error)}`);
    }
    if (!isContained(rootReal, real) || relative(rootReal, real) === '') {
      fail(
        'SOURCE_PATH_ESCAPE',
        pathField,
        `source "${asset.source}" resolves outside rootDir (symlink escape)`,
      );
    }
    let checksum: string;
    try {
      checksum = `${CHECKSUM_ALGORITHM}:${computeFileSha256(real)}`;
    } catch (error) {
      fail('SOURCE_READ_FAILED', pathField, `cannot read source "${asset.source}": ${errorMessage(error)}`);
    }
    resolvedAssets.set(asset.id, {
      ...asset,
      sourceAbs: real,
      sizeBytes: stat.size,
      checksum,
    });
  }

  // ---- outDir 安全校验（不得覆盖输入） --------------------------------------
  const outAbs = resolve(options.outDir);
  if (outAbs === parse(outAbs).root) {
    fail('INVALID_OUTDIR', 'outDir', 'outDir must not be the filesystem root');
  }
  if (existsSync(outAbs)) {
    let outStat;
    try {
      outStat = statSync(outAbs);
    } catch (error) {
      throw new AssetCompilerError('INVALID_OUTDIR', `cannot stat outDir: ${errorMessage(error)}`, {
        path: outAbs,
      });
    }
    if (!outStat.isDirectory()) {
      throw new AssetCompilerError(
        'INVALID_OUTDIR',
        `outDir exists and is not a directory: ${outAbs}`,
        { path: outAbs },
      );
    }
  }
  const outCompare = resolvePossiblyMissingPath(outAbs);
  if (isContained(outCompare, rootReal)) {
    fail(
      'OUTDIR_OVERLAPS_INPUT',
      'outDir',
      `outDir must not contain rootDir (${rootReal}); replacing it would destroy inputs`,
    );
  }
  if (sourcePathAbs !== undefined && isContained(outCompare, realpathSync(sourcePathAbs))) {
    fail('OUTDIR_OVERLAPS_INPUT', 'outDir', 'outDir must not contain the source manifest');
  }
  for (const asset of resolvedAssets.values()) {
    if (isContained(outCompare, asset.sourceAbs)) {
      fail(
        'OUTDIR_OVERLAPS_INPUT',
        'outDir',
        `outDir must not contain asset source "${asset.source}"`,
      );
    }
  }

  // ---- shaderSrcDir 校验（只允许 .wgsl） ------------------------------------
  let shaderSource: ResolvedShaderSource | undefined;
  if (options.shaderSrcDir !== undefined) {
    const shaderAbs = resolve(options.shaderSrcDir);
    let shaderStat;
    try {
      shaderStat = statSync(shaderAbs);
    } catch (error) {
      fail('SHADER_SOURCE_INVALID', 'shaderSrcDir', `shader source directory not found: ${shaderAbs}`, {
        cause: errorMessage(error),
      });
    }
    if (!shaderStat.isDirectory()) {
      fail('SHADER_SOURCE_INVALID', 'shaderSrcDir', `shaderSrcDir is not a directory: ${shaderAbs}`);
    }
    const shaderReal = realpathSync(shaderAbs);
    if (isContained(outCompare, shaderReal) || isContained(outCompare, shaderAbs)) {
      fail(
        'OUTDIR_OVERLAPS_INPUT',
        'outDir',
        'outDir must not contain shaderSrcDir',
      );
    }
    const entries = readdirSync(shaderReal, { withFileTypes: true }).sort((a, b) =>
      compareStrings(a.name, b.name),
    );
    for (const entry of entries) {
      const entryPath = `shaderSrcDir/${entry.name}`;
      if (entry.isDirectory()) {
        fail(
          'SHADER_SOURCE_INVALID',
          entryPath,
          'shaderSrcDir must be flat and contain only .wgsl files (subdirectories are not supported)',
        );
      }
      if (!entry.isFile()) {
        fail(
          'SHADER_SOURCE_INVALID',
          entryPath,
          'shaderSrcDir entries must be regular .wgsl files',
        );
      }
      if (extname(entry.name).toLowerCase() !== '.wgsl') {
        fail(
          'SHADER_SOURCE_INVALID',
          entryPath,
          `only .wgsl files are allowed in shaderSrcDir (found "${entry.name}"); handwritten GLSL/HLSL is forbidden`,
        );
      }
    }
    if (entries.length === 0) {
      fail('SHADER_SOURCE_INVALID', 'shaderSrcDir', 'shaderSrcDir contains no .wgsl files');
    }
    shaderSource = {
      dirAbs: shaderAbs,
      dirReal: shaderReal,
      sourceDirDisplay: displayShaderSourceDir(shaderReal, rootReal),
    };
  }

  // ---- 资源 manifest 定义与 normalize 校验 ----------------------------------
  const compiledAssets: Record<string, CompiledAssetDefinition> = {};
  const sortedAssets = [...resolvedAssets.values()].sort((a, b) => compareStrings(a.id, b.id));
  for (const asset of sortedAssets) {
    const estimatedBytes: { download: number; decode?: number; gpu?: number } = {
      download: asset.estimatedBytes?.download ?? asset.sizeBytes,
      ...(asset.estimatedBytes?.decode !== undefined
        ? { decode: asset.estimatedBytes.decode }
        : {}),
      ...(asset.estimatedBytes?.gpu !== undefined ? { gpu: asset.estimatedBytes.gpu } : {}),
    };
    const definition: CompiledAssetDefinition = {
      type: asset.type,
      ...(asset.dependenciesProvided ? { dependencies: [...asset.dependencies] } : {}),
      ...(asset.category !== undefined ? { category: asset.category } : {}),
      estimatedBytes,
      ...(asset.metadata !== undefined ? { metadata: asset.metadata } : {}),
    };
    compiledAssets[asset.id] = definition;
  }
  try {
    normalizeAssetManifest({
      version: OUTPUT_SCHEMA_VERSION,
      assets: compiledAssets,
    } as AssetManifest);
  } catch (error) {
    throw new AssetCompilerError(
      'INVALID_ASSET_MANIFEST',
      `compiled asset manifest failed @ventogame/assets validation: ${errorMessage(error)}`,
      { cause: errorMessage(error) },
    );
  }

  // ---- 构建 pack 清单与 build 元数据 ----------------------------------------
  const builtPacks: BuiltPack[] = validated.packIds.map((packId) => {
    const packAssets = sortedAssets
      .filter((asset) => asset.packId === packId)
      .sort((a, b) => compareStrings(a.runtimePath, b.runtimePath));
    const files: CompiledPackFileEntry[] = packAssets.map((asset) => ({
      path: asset.runtimePath,
      sizeBytes: asset.sizeBytes,
      checksum: asset.checksum,
      assetId: asset.id,
    }));
    let totalBytes = 0;
    for (const file of files) totalBytes += file.sizeBytes;
    return {
      packId,
      manifestRel: `packs/${packId}/${PACK_MANIFEST_FILE}`,
      manifest: {
        packId,
        engineVersion: validated.engineVersion,
        assetVersion: validated.assetVersion,
        checksumAlgorithm: CHECKSUM_ALGORITHM,
        files,
      },
      assets: packAssets,
      totalBytes,
    };
  });

  const buildAssets: Record<string, BuildAssetEntry> = {};
  for (const asset of sortedAssets) {
    buildAssets[asset.id] = {
      pack: asset.packId,
      path: asset.runtimePath,
      sourcePath: asset.source,
      sizeBytes: asset.sizeBytes,
      checksum: asset.checksum,
    };
  }
  const packSummaries: BuildPackSummary[] = builtPacks.map((pack) => ({
    packId: pack.packId,
    manifest: pack.manifestRel,
    files: pack.manifest.files.length,
    totalBytes: pack.totalBytes,
  }));
  let fileCount = 0;
  for (const pack of builtPacks) fileCount += pack.assets.length;

  // ---- 临时目录写入 → 自校验 → 原子替换 -------------------------------------
  const parentDir = dirname(outAbs);
  try {
    mkdirSync(parentDir, { recursive: true });
  } catch (error) {
    throw new AssetCompilerError(
      'OUTPUT_WRITE_FAILED',
      `cannot create outDir parent directory: ${errorMessage(error)}`,
      { path: parentDir },
    );
  }

  let stagingDir: string | undefined;
  try {
    try {
      stagingDir = mkdtempSync(join(parentDir, STAGING_PREFIX));
    } catch (error) {
      throw new AssetCompilerError(
        'OUTPUT_WRITE_FAILED',
        `cannot create staging directory in ${parentDir}: ${errorMessage(error)}`,
      );
    }

    for (const pack of builtPacks) {
      const packDir = join(stagingDir, 'packs', pack.packId);
      mkdirSync(packDir, { recursive: true });
      for (const asset of pack.assets) {
        const target = join(packDir, ...asset.runtimePath.split('/'));
        mkdirSync(dirname(target), { recursive: true });
        copyFileSync(asset.sourceAbs, target);
      }
      writeFileSync(join(packDir, PACK_MANIFEST_FILE), formatCompiledJson(pack.manifest), 'utf8');
    }

    let shaderVariants: ShaderVariantsInfo | undefined;
    if (shaderSource !== undefined) {
      const shadersDir = join(stagingDir, 'shaders');
      try {
        await buildShaders({
          inputDir: shaderSource.dirAbs,
          outputDir: shadersDir,
          verbose: options.verbose ?? false,
          ...(options.skipCargoBuild === undefined ? {} : { skipCargoBuild: options.skipCargoBuild }),
        });
      } catch (error) {
        throw new AssetCompilerError(
          'SHADER_BUILD_FAILED',
          `shader build failed: ${errorMessage(error)}`,
          { cause: errorMessage(error) },
        );
      }
      if (!existsSync(shadersDir)) {
        throw new AssetCompilerError('SHADER_BUILD_FAILED', 'shader build produced no output');
      }
      const shaderFiles: ShaderVariantFileEntry[] = [];
      for (const rel of listFilesRecursive(shadersDir)) {
        const absolute = join(shadersDir, ...rel.split('/'));
        const stat = statSync(absolute);
        if (!stat.isFile()) {
          throw new AssetCompilerError(
            'SHADER_BUILD_FAILED',
            `shader build produced a non-file entry: ${rel}`,
          );
        }
        shaderFiles.push({
          path: rel,
          sizeBytes: stat.size,
          checksum: `${CHECKSUM_ALGORITHM}:${computeFileSha256(absolute)}`,
        });
      }
      if (shaderFiles.length === 0) {
        throw new AssetCompilerError('SHADER_BUILD_FAILED', 'shader build produced no variant files');
      }
      shaderFiles.sort((a, b) => compareStrings(a.path, b.path));
      shaderVariants = {
        sourceDir: shaderSource.sourceDirDisplay,
        files: shaderFiles,
      };
    }

    const buildMetadata: BuildMetadata = {
      schemaVersion: OUTPUT_SCHEMA_VERSION,
      engineVersion: validated.engineVersion,
      assetVersion: validated.assetVersion,
      compiler: COMPILER_NAME,
      compilerVersion: COMPILER_VERSION,
      checksumAlgorithm: CHECKSUM_ALGORITHM,
      packs: packSummaries,
      assets: buildAssets,
      ...(shaderVariants !== undefined ? { shaderVariants } : {}),
    };
    const manifest: CompiledManifest = {
      version: OUTPUT_SCHEMA_VERSION,
      assets: compiledAssets,
      build: buildMetadata,
    };
    writeFileSync(join(stagingDir, PACK_MANIFEST_FILE), formatCompiledJson(manifest), 'utf8');

    const validation = validateCompiledOutput(stagingDir);
    if (!validation.ok) {
      throw new AssetCompilerError(
        'OUTPUT_VALIDATION_FAILED',
        `compiled output failed self-validation with ${validation.errors.length} error(s)`,
        { errors: validation.errors },
      );
    }

    replaceOutputDirectory(stagingDir, outAbs, parentDir);
    stagingDir = undefined;
    return {
      outDir: outAbs,
      manifestPath: join(outAbs, PACK_MANIFEST_FILE),
      manifest,
      packs: packSummaries,
      assets: buildAssets,
      shaderVariants,
      fileCount,
    };
  } catch (error) {
    if (stagingDir !== undefined) {
      safeRemoveTree(stagingDir, parentDir, STAGING_PREFIX);
    }
    if (error instanceof AssetCompilerError) throw error;
    throw new AssetCompilerError(
      'OUTPUT_WRITE_FAILED',
      `failed to write compiled output: ${errorMessage(error)}`,
      { cause: errorMessage(error) },
    );
  }
}
