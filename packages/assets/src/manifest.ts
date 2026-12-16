/**
 * Manifest 校验与规范化。
 *
 * 校验内容：
 * - `version`（可选，默认 1）：正整数；
 * - `assets`：普通对象；资源 ID 非空、无控制字符、无首尾空白、长度 ≤ 256，且不能是原型保留名；
 * - `definition.id` 若提供必须与 key 一致；
 * - `type` 非空字符串；`category` 必须是 5 个分类之一；
 * - `dependencies`：字符串数组，不能有重复项；引用的依赖必须已注册（缺失/未注册抛 INVALID_ARGUMENT + hint）；
 * - 依赖图无环（环路径写入错误消息与 details.cycle）；
 * - `estimatedBytes` 各字段为非负有限数；
 * - `metadata` 若提供必须是普通对象。
 *
 * 所有错误均为 `EngineError('INVALID_ARGUMENT')` 且带 `hint`。
 */

import { invalidArgument, isPlainRecord } from './errors';
import { findDependencyCycle } from './dependency-graph';
import {
  MEMORY_CATEGORIES,
  resolveAssetCategory,
} from './types';
import type {
  AssetDefinition,
  AssetEstimatedBytes,
  AssetId,
  AssetManifest,
  MemoryCategory,
  NormalizedAssetDefinition,
  NormalizedAssetManifest,
} from './types';

export const MAX_ASSET_ID_LENGTH = 256;

const RESERVED_ASSET_IDS: ReadonlySet<string> = new Set(['__proto__', 'prototype', 'constructor']);

function hasControlCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function validateAssetId(value: unknown, context: string): AssetId {
  if (typeof value !== 'string') {
    throw invalidArgument(`${context}: asset id must be a string`, {
      details: { context, valueType: typeof value },
      hint: '资源 ID 必须是 manifest.assets 的字符串 key（例如 "characters/player"）',
    });
  }
  if (value.length === 0 || value.trim().length === 0) {
    throw invalidArgument(`${context}: asset id must not be empty or whitespace`, {
      details: { context, id: value },
      hint: '为资源提供一个非空且不含首尾空白的稳定 ID',
    });
  }
  if (value !== value.trim()) {
    throw invalidArgument(`${context}: asset id must not have leading or trailing whitespace`, {
      details: { context, id: value },
      hint: '移除资源 ID 首尾的空白字符',
    });
  }
  if (value.length > MAX_ASSET_ID_LENGTH) {
    throw invalidArgument(
      `${context}: asset id exceeds ${MAX_ASSET_ID_LENGTH} characters`,
      {
        details: { context, length: value.length },
        hint: `缩短资源 ID 至 ${MAX_ASSET_ID_LENGTH} 字符以内`,
      },
    );
  }
  if (hasControlCharacter(value)) {
    throw invalidArgument(`${context}: asset id must not contain control characters`, {
      details: { context, id: value },
      hint: '移除资源 ID 中的控制字符',
    });
  }
  if (RESERVED_ASSET_IDS.has(value)) {
    throw invalidArgument(`${context}: asset id "${value}" is reserved`, {
      details: { context, id: value },
      hint: '不要使用 __proto__ / prototype / constructor 作为资源 ID',
    });
  }
  return value;
}

function validateAssetType(value: unknown, id: AssetId): string {
  if (typeof value !== 'string' || value.trim().length === 0 || hasControlCharacter(value)) {
    throw invalidArgument(`Asset "${id}" has an invalid type`, {
      details: { assetId: id, type: value },
      hint: 'type 必须是非空字符串（内建：texture/audio/geometry/wasm/json/binary，也允许扩展类型）',
    });
  }
  return value;
}

function validateNonNegativeNumber(value: unknown, field: string, id: AssetId): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw invalidArgument(`Asset "${id}" has an invalid ${field}`, {
      details: { assetId: id, field, value },
      hint: `${field} 必须是有限非负数（字节数）`,
    });
  }
  return value;
}

function validateEstimatedBytes(value: unknown, id: AssetId): AssetEstimatedBytes {
  if (!isPlainRecord(value)) {
    throw invalidArgument(`Asset "${id}" estimatedBytes must be an object`, {
      details: { assetId: id },
      hint: 'estimatedBytes 形状为 { download?, decode?, gpu? }，值为非负字节数',
    });
  }
  const download = value.download;
  const decode = value.decode;
  const gpu = value.gpu;
  const result: {
    download?: number;
    decode?: number;
    gpu?: number;
  } = {};
  if (download !== undefined) {
    result.download = validateNonNegativeNumber(download, 'estimatedBytes.download', id);
  }
  if (decode !== undefined) {
    result.decode = validateNonNegativeNumber(decode, 'estimatedBytes.decode', id);
  }
  if (gpu !== undefined) {
    result.gpu = validateNonNegativeNumber(gpu, 'estimatedBytes.gpu', id);
  }
  return Object.freeze(result);
}

function validateCategory(value: unknown, id: AssetId): MemoryCategory | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !(MEMORY_CATEGORIES as readonly string[]).includes(value)) {
    throw invalidArgument(`Asset "${id}" has an invalid category`, {
      details: { assetId: id, category: value, allowed: [...MEMORY_CATEGORIES] },
      hint: `category 必须是 ${MEMORY_CATEGORIES.join(' / ')} 之一`,
    });
  }
  return value as MemoryCategory;
}

function validateDependencies(value: unknown, id: AssetId): readonly AssetId[] {
  if (value === undefined) return Object.freeze([]);
  if (!Array.isArray(value)) {
    throw invalidArgument(`Asset "${id}" dependencies must be an array`, {
      details: { assetId: id },
      hint: 'dependencies 是资源 ID 字符串数组（可省略）',
    });
  }
  const seen = new Set<AssetId>();
  const dependencies: AssetId[] = [];
  for (const raw of value) {
    const dep = validateAssetId(raw, `Asset "${id}" dependencies`);
    if (seen.has(dep)) {
      throw invalidArgument(`Asset "${id}" declares duplicate dependency "${dep}"`, {
        details: { assetId: id, dependency: dep },
        hint: '移除 dependencies 中重复的资源 ID',
      });
    }
    seen.add(dep);
    dependencies.push(dep);
  }
  return Object.freeze(dependencies);
}

function normalizeDefinition(
  key: AssetId,
  raw: unknown,
): NormalizedAssetDefinition {
  if (!isPlainRecord(raw)) {
    throw invalidArgument(`Asset "${key}" definition must be an object`, {
      details: { assetId: key },
      hint: 'manifest.assets[key] 必须是 AssetDefinition 对象',
    });
  }
  if (raw.id !== undefined) {
    if (typeof raw.id !== 'string' || raw.id !== key) {
      throw invalidArgument(`Asset "${key}" definition id does not match its manifest key`, {
        details: { assetId: key, declaredId: raw.id },
        hint: '要么省略 definition.id，要么让它与 assets 对象中的 key 完全一致',
      });
    }
  }
  const type = validateAssetType(raw.type, key);
  const categoryOverride = validateCategory(raw.category, key);
  const category = resolveAssetCategory(type, categoryOverride);
  const dependencies = validateDependencies(raw.dependencies, key);
  const estimatedBytes =
    raw.estimatedBytes === undefined ? undefined : validateEstimatedBytes(raw.estimatedBytes, key);
  let metadata: Readonly<Record<string, unknown>> | undefined;
  if (raw.metadata !== undefined) {
    if (!isPlainRecord(raw.metadata)) {
      throw invalidArgument(`Asset "${key}" metadata must be an object`, {
        details: { assetId: key },
        hint: 'metadata 是可选的自由结构化对象（Record<string, unknown>）',
      });
    }
    metadata = Object.freeze({ ...raw.metadata });
  }
  return Object.freeze({
    id: key,
    type,
    dependencies,
    category,
    ...(estimatedBytes === undefined ? {} : { estimatedBytes }),
    ...(metadata === undefined ? {} : { metadata }),
  });
}

/**
 * 校验并规范化 manifest。非法输入抛 `EngineError('INVALID_ARGUMENT')`（含 hint）；
 * 循环依赖错误包含环路径（message 与 details.cycle）。
 */
export function normalizeAssetManifest(manifest: AssetManifest): NormalizedAssetManifest {
  if (!isPlainRecord(manifest)) {
    throw invalidArgument('Asset manifest must be an object', {
      details: { receivedType: typeof manifest },
      hint: '传入 { version?: number, assets: Record<AssetId, AssetDefinition> }',
    });
  }
  let version = 1;
  if (manifest.version !== undefined) {
    if (
      typeof manifest.version !== 'number' ||
      !Number.isSafeInteger(manifest.version) ||
      manifest.version < 1
    ) {
      throw invalidArgument('Asset manifest version must be a positive integer', {
        details: { version: manifest.version },
        hint: 'version 可省略（默认 1），或传入 ≥ 1 的整数',
      });
    }
    version = manifest.version;
  }
  const rawAssets = manifest.assets;
  if (!isPlainRecord(rawAssets)) {
    throw invalidArgument('Asset manifest "assets" must be an object mapping ids to definitions', {
      details: { assetsType: typeof rawAssets },
      hint: 'assets 形如 { "characters/player": { type: "texture" } }',
    });
  }

  const keys = Object.keys(rawAssets);
  const normalizedAssets: Record<AssetId, NormalizedAssetDefinition> = {};
  const edges = new Map<AssetId, readonly AssetId[]>();

  for (const key of keys) {
    const id = validateAssetId(key, 'manifest.assets key');
    const rawDefinition: AssetDefinition | undefined = rawAssets[key];
    if (rawDefinition === undefined) {
      throw invalidArgument(`Asset "${id}" has no definition`, {
        details: { assetId: id },
        hint: '每个 manifest.assets key 都必须有定义对象',
      });
    }
    const definition = normalizeDefinition(id, rawDefinition);
    Object.defineProperty(normalizedAssets, id, {
      value: definition,
      enumerable: true,
      writable: false,
      configurable: false,
    });
    edges.set(id, definition.dependencies);
  }

  for (const id of keys) {
    const definition = normalizedAssets[id];
    if (definition === undefined) continue;
    for (const dep of definition.dependencies) {
      if (!edges.has(dep)) {
        throw invalidArgument(`Asset "${id}" depends on unregistered asset "${dep}"`, {
          details: { assetId: id, missingDependency: dep },
          hint: `在 manifest.assets 中补充 "${dep}"，或从 "${id}" 的 dependencies 中移除它`,
        });
      }
    }
  }

  const cycle = findDependencyCycle(edges);
  if (cycle !== undefined) {
    const path = cycle.join(' -> ');
    throw invalidArgument(`Circular asset dependency detected: ${path}`, {
      details: { cycle: [...cycle] },
      hint: `依赖图必须无环；请移除环中的至少一条依赖边：${path}`,
    });
  }

  return Object.freeze({
    version,
    assets: Object.freeze(normalizedAssets),
  });
}
