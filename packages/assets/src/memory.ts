/**
 * 内存预算与 MemoryStat 语义（`docs/architecture/04-asset-lifecycle.md` §3）。
 *
 * ## 预算默认值（全部可用 options.budget 覆盖）
 * - total:     128 MiB
 * - textures:   64 MiB
 * - audio:      16 MiB
 * - geometry:   32 MiB
 * - wasm:       16 MiB
 * - cache:      32 MiB（Idle LRU 缓存 + 预加载预留）
 *
 * ## 记账口径
 * - **download 阶段**只做诊断统计，不计入常驻内存预算（下载缓冲解码后即被消费）。
 * - 单个资源的常驻 accounted 字节 = decode accounted + gpu accounted；
 *   每个阶段优先采用实测（loader/decoder/uploader 提供），否则采用估算
 *   （adapter 的 estimatedBytes，其次 manifest.estimatedBytes），缺失则按 unknown 处理且不计入数值（不伪造 0 实测）。
 * - 分类桶：资源处于 `Unloaded`/`Released` 时不占用；处于 `Idle` 时归入 `cache` 桶；
 *   其余常驻状态（Queued/Loading/Decoded/GpuReady/InUse）归入其原始类别
 *   （texture→textures, audio→audio, geometry→geometry, wasm→wasm, 其他/json/binary→cache，
 *   `AssetDefinition.category` 可覆盖）。类别容量检查针对“活跃类别占用”，
 *   total 检查覆盖所有桶之和（含 Idle cache）。
 * - 估算值绝不标记为 measured：混合了实测与估算的桶 total 标记为 estimated / low（保守）。
 */

import { invalidArgument, isPlainRecord } from './errors';
import { MEMORY_CATEGORIES } from './types';
import type {
  AssetDefinition,
  AssetEstimatedBytes,
  LruOptions,
  MemoryBudget,
  MemoryBudgetInput,
  MemoryCategory,
  MemoryConfidence,
  MemoryStat,
  MemoryStatBucket,
  MemoryStatSource,
  ResolvedLruOptions,
} from './types';

const MIB = 1024 * 1024;

export const DEFAULT_LRU_MAX_ENTRIES = 64;

export const DEFAULT_MEMORY_BUDGET: MemoryBudget = Object.freeze({
  total: 128 * MIB,
  categories: Object.freeze({
    textures: 64 * MIB,
    audio: 16 * MIB,
    geometry: 32 * MIB,
    wasm: 16 * MIB,
    cache: 32 * MIB,
  }),
});

function readBudgetNumber(value: unknown, field: string, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw invalidArgument(`Memory budget ${field} must be a finite non-negative number`, {
      details: { field, value },
      hint: 'budget 的 total 与各分类上限均为 ≥ 0 的字节数',
    });
  }
  return value;
}

/** 解析并校验预算输入（支持 04 嵌套形状与扁平形状），未提供项使用默认值。 */
export function resolveMemoryBudget(input?: MemoryBudgetInput): MemoryBudget {
  if (input === undefined) {
    return {
      total: DEFAULT_MEMORY_BUDGET.total,
      categories: { ...DEFAULT_MEMORY_BUDGET.categories },
    };
  }
  if (!isPlainRecord(input)) {
    throw invalidArgument('Memory budget must be an object', {
      details: { receivedType: typeof input },
      hint: '传入 { total?, textures?, audio?, geometry?, wasm?, cache?, categories? }',
    });
  }
  const total = readBudgetNumber(input.total, 'total', DEFAULT_MEMORY_BUDGET.total);
  let nested: Partial<Readonly<Record<MemoryCategory, number>>> = {};
  if (input.categories !== undefined) {
    if (!isPlainRecord(input.categories)) {
      throw invalidArgument('Memory budget categories must be an object', {
        details: {},
        hint: 'categories 形如 { textures, audio, geometry, wasm, cache }',
      });
    }
    nested = input.categories;
  }
  const defaults = DEFAULT_MEMORY_BUDGET.categories;
  const categories: Record<MemoryCategory, number> = {
    textures: readBudgetNumber(nested.textures, 'categories.textures', readBudgetNumber(input.textures, 'textures', defaults.textures)),
    audio: readBudgetNumber(nested.audio, 'categories.audio', readBudgetNumber(input.audio, 'audio', defaults.audio)),
    geometry: readBudgetNumber(nested.geometry, 'categories.geometry', readBudgetNumber(input.geometry, 'geometry', defaults.geometry)),
    wasm: readBudgetNumber(nested.wasm, 'categories.wasm', readBudgetNumber(input.wasm, 'wasm', defaults.wasm)),
    cache: readBudgetNumber(nested.cache, 'categories.cache', readBudgetNumber(input.cache, 'cache', defaults.cache)),
  };
  return { total, categories: Object.freeze(categories) };
}

export function resolveLruOptions(options?: LruOptions): ResolvedLruOptions {
  if (options === undefined) {
    return { maxEntries: DEFAULT_LRU_MAX_ENTRIES };
  }
  if (!isPlainRecord(options)) {
    throw invalidArgument('lru options must be an object', {
      details: {},
      hint: '传入 { maxEntries?, maxIdleBytes? }',
    });
  }
  let maxEntries = DEFAULT_LRU_MAX_ENTRIES;
  if (options.maxEntries !== undefined) {
    if (
      typeof options.maxEntries !== 'number' ||
      !Number.isSafeInteger(options.maxEntries) ||
      options.maxEntries < 1
    ) {
      throw invalidArgument('lru.maxEntries must be a positive integer', {
        details: { maxEntries: options.maxEntries },
        hint: 'maxEntries 是 LRU 缓存最多保留的 Idle 条目数（≥ 1）',
      });
    }
    maxEntries = options.maxEntries;
  }
  let maxIdleBytes: number | undefined;
  if (options.maxIdleBytes !== undefined) {
    if (
      typeof options.maxIdleBytes !== 'number' ||
      !Number.isFinite(options.maxIdleBytes) ||
      options.maxIdleBytes < 0
    ) {
      throw invalidArgument('lru.maxIdleBytes must be a finite non-negative number', {
        details: { maxIdleBytes: options.maxIdleBytes },
        hint: 'maxIdleBytes 是 Idle 缓存条目字节上限（≥ 0）',
      });
    }
    maxIdleBytes = options.maxIdleBytes;
  }
  return maxIdleBytes === undefined ? { maxEntries } : { maxEntries, maxIdleBytes };
}

function validateByteValue(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw invalidArgument(`${field} must be a finite non-negative number`, {
      details: { field, value },
      hint: '字节数必须是非负有限数',
    });
  }
  return value;
}

/**
 * 构造 MemoryStat（校验 value 非负有限）。
 * measured 默认 confidence=high；estimated 默认 confidence=low。
 */
export function createMemoryStat(
  value: number,
  source: MemoryStatSource,
  confidence?: MemoryConfidence,
): MemoryStat {
  validateByteValue(value, 'MemoryStat.value');
  if (source !== 'measured' && source !== 'estimated') {
    throw invalidArgument(`Invalid MemoryStat.source: ${String(source)}`, {
      details: { source },
      hint: 'source 只能是 measured 或 estimated；估算不得标记为 measured',
    });
  }
  const resolvedConfidence = confidence ?? (source === 'measured' ? 'high' : 'low');
  if (resolvedConfidence !== 'high' && resolvedConfidence !== 'low') {
    throw invalidArgument(`Invalid MemoryStat.confidence: ${String(resolvedConfidence)}`, {
      details: { confidence: resolvedConfidence },
      hint: 'confidence 只能是 high 或 low',
    });
  }
  return Object.freeze({ value, source, confidence: resolvedConfidence });
}

export function measuredStat(value: number, confidence?: MemoryConfidence): MemoryStat {
  return createMemoryStat(value, 'measured', confidence ?? 'high');
}

export function estimatedStat(value: number, confidence?: MemoryConfidence): MemoryStat {
  return createMemoryStat(value, 'estimated', confidence ?? 'low');
}

/** 规范化外部传入的 MemoryStat（校验并冻结副本）。 */
export function normalizeMemoryStat(value: unknown, field: string): MemoryStat {
  if (!isPlainRecord(value)) {
    throw invalidArgument(`${field} must be a MemoryStat object`, {
      details: { field },
      hint: 'MemoryStat 形状为 { value, source: "measured" | "estimated", confidence? }',
    });
  }
  return createMemoryStat(
    validateByteValue(value.value, `${field}.value`),
    value.source as MemoryStatSource,
    value.confidence as MemoryConfidence | undefined,
  );
}

/**
 * 预加载 / 加载预算使用的常驻体积估算（只能基于 manifest 估算，不当作实测）。
 *
 * - 若提供 decode 或 gpu 估算：返回二者之和（缺失项按 0）；
 * - 否则回退 download 估算；
 * - 都未提供：返回 0（unknown，不编造）。
 */
export function estimateResidentBytes(
  definition: Pick<AssetDefinition, 'estimatedBytes'>,
): number {
  const estimated: AssetEstimatedBytes | undefined = definition.estimatedBytes;
  if (estimated === undefined) return 0;
  const decode = estimated.decode;
  const gpu = estimated.gpu;
  if (decode === undefined && gpu === undefined) {
    return estimated.download ?? 0;
  }
  return (decode ?? 0) + (gpu ?? 0);
}

export interface StatBucketAccumulator {
  measuredTotal: number;
  hasMeasured: boolean;
  estimatedTotal: number;
  hasEstimated: boolean;
  unknown: number;
}

export function createStatBucketAccumulator(): StatBucketAccumulator {
  return {
    measuredTotal: 0,
    hasMeasured: false,
    estimatedTotal: 0,
    hasEstimated: false,
    unknown: 0,
  };
}

export function addStatToAccumulator(
  accumulator: StatBucketAccumulator,
  stat: MemoryStat | undefined,
): void {
  if (stat === undefined) {
    accumulator.unknown += 1;
    return;
  }
  if (stat.source === 'measured') {
    accumulator.measuredTotal += stat.value;
    accumulator.hasMeasured = true;
  } else {
    accumulator.estimatedTotal += stat.value;
    accumulator.hasEstimated = true;
  }
}

export function addUnknownToAccumulator(accumulator: StatBucketAccumulator): void {
  accumulator.unknown += 1;
}

/** 把累积器收束为 MemoryStatBucket；混合实测+估算的总量保守标记为 estimated/low。 */
export function finalizeStatBucket(accumulator: StatBucketAccumulator): MemoryStatBucket {
  const measured: MemoryStat | undefined = accumulator.hasMeasured
    ? Object.freeze({
        value: accumulator.measuredTotal,
        source: 'measured',
        confidence: 'high',
      })
    : undefined;
  const estimated: MemoryStat | undefined = accumulator.hasEstimated
    ? Object.freeze({
        value: accumulator.estimatedTotal,
        source: 'estimated',
        confidence: 'low',
      })
    : undefined;
  let total: MemoryStat | undefined;
  if (accumulator.hasEstimated) {
    total = Object.freeze({
      value: accumulator.measuredTotal + accumulator.estimatedTotal,
      source: 'estimated',
      confidence: 'low',
    });
  } else if (accumulator.hasMeasured) {
    total = Object.freeze({
      value: accumulator.measuredTotal,
      source: 'measured',
      confidence: 'high',
    });
  }
  return Object.freeze({ measured, estimated, total, unknown: accumulator.unknown });
}

export function emptyStatBucket(): MemoryStatBucket {
  return finishEmptyBucket();
}

function finishEmptyBucket(): MemoryStatBucket {
  return Object.freeze({
    measured: undefined,
    estimated: undefined,
    total: undefined,
    unknown: 0,
  });
}

export function emptyCategoryBudgets(): Record<MemoryCategory, number> {
  return { textures: 0, audio: 0, geometry: 0, wasm: 0, cache: 0 };
}

export function totalCategoryBudget(categories: Readonly<Record<MemoryCategory, number>>): number {
  let total = 0;
  for (const category of MEMORY_CATEGORIES) total += categories[category];
  return total;
}
