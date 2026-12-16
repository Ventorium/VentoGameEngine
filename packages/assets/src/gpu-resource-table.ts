/**
 * GPU Resource Manager —— GPU 资源表与泄漏检测（`docs/architecture/04-asset-lifecycle.md` §4）。
 *
 * - 每个 GPU 资源创建时登记：类型、分类、scope、label、字节数（MemoryStat，可选）与释放回调。
 * - `release(id)` 幂等：回调只调用一次；未知 id 抛 `NOT_FOUND`。
 * - `releaseScope(scope)` 释放某 scope 下所有存活条目；`listLive()` / `getLeaks()` 返回创建未释放清单。
 * - `stats()` 按类型 / scope 汇总数量与字节（bytes 分 measured/estimated 桶，未知计 unknown）。
 * - 释放回调抛错不会破坏内部状态：条目已标记 released，错误计入 `releaseFailures/lastReleaseError`。
 *
 * 本表不直接接触 graphics device；实际 GPU 销毁由登记时的 `release` 回调（或 AssetManager 注入的
 * uploader.release）负责。本切片不绑定具体 GraphicsDevice，真实上传适配留待后续集成。
 */

import { EngineError, SystemClock } from '@ventogame/core';
import { invalidArgument, isPlainRecord } from './errors';
import {
  addStatToAccumulator,
  createMemoryStat,
  createStatBucketAccumulator,
  finalizeStatBucket,
  normalizeMemoryStat,
} from './memory';
import { MEMORY_CATEGORIES } from './types';
import type {
  GpuResourceEntry,
  GpuResourceId,
  GpuResourceRegistration,
  GpuResourceTableStats,
  GpuResourceType,
  MemoryCategory,
  MemoryConfidence,
  MemoryStat,
  MemoryStatBucket,
  MemoryStatSource,
} from './types';

export interface GpuResourceTableOptions {
  readonly clock?: () => number;
  readonly idPrefix?: string;
}

interface StoredGpuResource {
  readonly id: GpuResourceId;
  readonly type: GpuResourceType;
  readonly category: MemoryCategory | undefined;
  readonly scope: string | undefined;
  readonly label: string | undefined;
  readonly bytes: MemoryStat | undefined;
  readonly createdAt: number;
  readonly releaseCallback: () => void;
  released: boolean;
  releasedAt: number | undefined;
}

const defaultClock = new SystemClock();

function normalizeBytes(
  registration: GpuResourceRegistration,
): MemoryStat | undefined {
  const bytes = registration.bytes;
  if (bytes === undefined) return undefined;
  if (typeof bytes === 'number') {
    if (!Number.isFinite(bytes) || bytes < 0) {
      throw invalidArgument('GpuResourceRegistration.bytes must be a finite non-negative number', {
        details: { bytes },
        hint: 'bytes 是字节数（非负有限数）或 MemoryStat',
      });
    }
    const source: MemoryStatSource = registration.bytesSource ?? 'estimated';
    const confidence: MemoryConfidence =
      registration.confidence ?? (source === 'measured' ? 'high' : 'low');
    return createMemoryStat(bytes, source, confidence);
  }
  if (isPlainRecord(bytes)) {
    return normalizeMemoryStat(bytes, 'GpuResourceRegistration.bytes');
  }
  throw invalidArgument('GpuResourceRegistration.bytes must be a number or MemoryStat', {
    details: { bytesType: typeof bytes },
    hint: 'bytes 是字节数（默认按 estimated 记录）或 { value, source, confidence? }',
  });
}

function snapshot(entry: StoredGpuResource): GpuResourceEntry {
  return Object.freeze({
    id: entry.id,
    type: entry.type,
    category: entry.category,
    scope: entry.scope,
    label: entry.label,
    bytes: entry.bytes,
    createdAt: entry.createdAt,
    released: entry.released,
    releasedAt: entry.releasedAt,
  });
}

export class GpuResourceTable {
  private readonly clock: () => number;
  private readonly idPrefix: string;
  private readonly entries = new Map<GpuResourceId, StoredGpuResource>();
  private counter = 0;
  private releaseFailures = 0;
  private lastReleaseError: string | undefined;

  constructor(options: GpuResourceTableOptions = {}) {
    if (!isPlainRecord(options)) {
      throw invalidArgument('GpuResourceTable options must be an object', {
        details: {},
        hint: '传入 { clock?, idPrefix? }',
      });
    }
    const rawClock: unknown = options.clock;
    if (rawClock !== undefined && typeof rawClock !== 'function') {
      throw invalidArgument('GpuResourceTable clock must be a function', {
        details: {},
        hint: 'clock 是 () => number',
      });
    }
    if (options.idPrefix !== undefined) {
      if (typeof options.idPrefix !== 'string' || options.idPrefix.trim().length === 0) {
        throw invalidArgument('GpuResourceTable idPrefix must be a non-empty string', {
          details: { idPrefix: options.idPrefix },
          hint: 'idPrefix 用于生成形如 "gpu-1" 的资源 ID',
        });
      }
    }
    this.clock =
      typeof rawClock === 'function' ? (rawClock as () => number) : () => defaultClock.now();
    this.idPrefix = options.idPrefix ?? 'gpu';
  }

  /** 登记一个 GPU 资源，返回表内唯一 ID。 */
  register(registration: GpuResourceRegistration): GpuResourceId {
    if (!isPlainRecord(registration)) {
      throw invalidArgument('GPU resource registration must be an object', {
        details: {},
        hint: '传入 { type, release, category?, scope?, label?, bytes? }',
      });
    }
    if (
      typeof registration.type !== 'string' ||
      registration.type.trim().length === 0
    ) {
      throw invalidArgument('GPU resource type must be a non-empty string', {
        details: { type: registration.type },
        hint: '例如 texture / buffer / rendertarget / asset-upload',
      });
    }
    if (registration.type.trim() !== registration.type) {
      throw invalidArgument('GPU resource type must not have surrounding whitespace', {
        details: { type: registration.type },
        hint: '使用规范的类型名（无首尾空白）',
      });
    }
    let category: MemoryCategory | undefined;
    if (registration.category !== undefined) {
      if (!(MEMORY_CATEGORIES as readonly string[]).includes(registration.category)) {
        throw invalidArgument(`Invalid GPU resource category: ${String(registration.category)}`, {
          details: { category: registration.category, allowed: [...MEMORY_CATEGORIES] },
          hint: `category 必须是 ${MEMORY_CATEGORIES.join(' / ')} 之一`,
        });
      }
      category = registration.category;
    }
    let scope: string | undefined;
    if (registration.scope !== undefined) {
      if (typeof registration.scope !== 'string' || registration.scope.trim().length === 0) {
        throw invalidArgument('GPU resource scope must be a non-empty string', {
          details: { scope: registration.scope },
          hint: 'scope 用于按作用域批量释放',
        });
      }
      scope = registration.scope;
    }
    let label: string | undefined;
    if (registration.label !== undefined) {
      if (typeof registration.label !== 'string') {
        throw invalidArgument('GPU resource label must be a string', {
          details: {},
          hint: 'label 是可选的诊断名称',
        });
      }
      label = registration.label;
    }
    if (typeof registration.release !== 'function') {
      throw invalidArgument('GPU resource registration requires a release callback', {
        details: { type: registration.type },
        hint: 'release: () => void 必须显式销毁对应的 GPU 资源（幂等）',
      });
    }
    if (
      registration.bytesSource !== undefined &&
      registration.bytesSource !== 'measured' &&
      registration.bytesSource !== 'estimated'
    ) {
      throw invalidArgument(`Invalid bytesSource: ${String(registration.bytesSource)}`, {
        details: { bytesSource: registration.bytesSource },
        hint: 'bytesSource 只能是 measured 或 estimated',
      });
    }
    const bytes = normalizeBytes(registration);

    this.counter += 1;
    const id: GpuResourceId = `${this.idPrefix}-${this.counter}`;
    const stored: StoredGpuResource = {
      id,
      type: registration.type,
      category,
      scope,
      label,
      bytes,
      createdAt: this.clock(),
      releaseCallback: registration.release,
      released: false,
      releasedAt: undefined,
    };
    this.entries.set(id, stored);
    return id;
  }

  /**
   * 释放条目并调用 release 回调（仅一次）。
   * @returns true=本次调用完成释放；false=此前已释放（幂等）。
   * @throws EngineError('NOT_FOUND') 未知 id。
   */
  release(id: GpuResourceId): boolean {
    const entry = this.entries.get(id);
    if (entry === undefined) {
      throw new EngineError('NOT_FOUND', `GPU resource "${id}" is not registered`, {
        details: { gpuResourceId: id },
        hint: '只释放通过 GpuResourceTable.register() 返回的资源 ID',
      });
    }
    if (entry.released) return false;
    entry.released = true;
    entry.releasedAt = this.clock();
    try {
      entry.releaseCallback();
    } catch (error) {
      this.releaseFailures += 1;
      this.lastReleaseError = error instanceof Error ? error.message : String(error);
    }
    return true;
  }

  isLive(id: GpuResourceId): boolean {
    const entry = this.entries.get(id);
    return entry !== undefined && !entry.released;
  }

  has(id: GpuResourceId): boolean {
    return this.entries.has(id);
  }

  get(id: GpuResourceId): GpuResourceEntry | undefined {
    const entry = this.entries.get(id);
    return entry === undefined ? undefined : snapshot(entry);
  }

  /** 释放某 scope 下所有存活资源，返回本次释放数量（幂等）。 */
  releaseScope(scope: string): number {
    if (typeof scope !== 'string' || scope.trim().length === 0) {
      throw invalidArgument('scope must be a non-empty string', {
        details: { scope },
        hint: '传入登记时使用的 scope',
      });
    }
    const ids: GpuResourceId[] = [];
    for (const entry of this.entries.values()) {
      if (!entry.released && entry.scope === scope) ids.push(entry.id);
    }
    let released = 0;
    for (const id of ids) {
      if (this.release(id)) released += 1;
    }
    return released;
  }

  /** 所有登记快照（含已释放，按登记顺序）。 */
  list(): readonly GpuResourceEntry[] {
    return [...this.entries.values()].map(snapshot);
  }

  /** 所有仍存活（未释放）的资源快照。 */
  listLive(): readonly GpuResourceEntry[] {
    const result: GpuResourceEntry[] = [];
    for (const entry of this.entries.values()) {
      if (!entry.released) result.push(snapshot(entry));
    }
    return result;
  }

  /** 泄漏清单：创建后未释放的资源（与 listLive 相同语义，独立命名便于诊断/告警）。 */
  getLeaks(): readonly GpuResourceEntry[] {
    return this.listLive();
  }

  /** 按类型 / scope 汇总存活资源的数量与字节统计。 */
  stats(): GpuResourceTableStats {
    const totalAcc = createStatBucketAccumulator();
    const typeAccs = new Map<string, { count: number; acc: ReturnType<typeof createStatBucketAccumulator> }>();
    const scopeAccs = new Map<string, { count: number; acc: ReturnType<typeof createStatBucketAccumulator> }>();
    let liveCount = 0;

    for (const entry of this.entries.values()) {
      if (entry.released) continue;
      liveCount += 1;
      addStatToAccumulator(totalAcc, entry.bytes);
      let typeBucket = typeAccs.get(entry.type);
      if (typeBucket === undefined) {
        typeBucket = { count: 0, acc: createStatBucketAccumulator() };
        typeAccs.set(entry.type, typeBucket);
      }
      typeBucket.count += 1;
      addStatToAccumulator(typeBucket.acc, entry.bytes);
      if (entry.scope !== undefined) {
        let scopeBucket = scopeAccs.get(entry.scope);
        if (scopeBucket === undefined) {
          scopeBucket = { count: 0, acc: createStatBucketAccumulator() };
          scopeAccs.set(entry.scope, scopeBucket);
        }
        scopeBucket.count += 1;
        addStatToAccumulator(scopeBucket.acc, entry.bytes);
      }
    }

    const byType: Record<string, { count: number; bytes: MemoryStatBucket }> = {};
    for (const [type, bucket] of typeAccs) {
      byType[type] = Object.freeze({
        count: bucket.count,
        bytes: finalizeStatBucket(bucket.acc),
      });
    }
    const byScope: Record<string, { count: number; bytes: MemoryStatBucket }> = {};
    for (const [scope, bucket] of scopeAccs) {
      byScope[scope] = Object.freeze({
        count: bucket.count,
        bytes: finalizeStatBucket(bucket.acc),
      });
    }

    return Object.freeze({
      total: Object.freeze({ count: liveCount, bytes: finalizeStatBucket(totalAcc) }),
      byType: Object.freeze(byType),
      byScope: Object.freeze(byScope),
      liveCount,
      releasedCount: this.entries.size - liveCount,
      releaseFailures: this.releaseFailures,
      lastReleaseError: this.lastReleaseError,
    });
  }

  /** 释放所有存活条目并清空表（保留/重置表内记录；返回本次释放数量）。 */
  clear(): number {
    const ids = [...this.entries.keys()];
    let released = 0;
    for (const id of ids) {
      if (this.release(id)) released += 1;
    }
    this.entries.clear();
    this.releaseFailures = 0;
    this.lastReleaseError = undefined;
    return released;
  }
}
