/**
 * 资源管理核心类型（`docs/architecture/04-asset-lifecycle.md`）。
 *
 * 本包是纯 TypeScript 模块：不引用 DOM / WebGL / WebGPU / 平台 API，
 * 下载、解码、GPU 上传与 GPU 销毁全部通过注入接口（`AssetLoader` / `AssetDecoder` /
 * `AssetUploader`）适配。运行时依赖只有 `@ventogame/core`（错误类型与时钟）。
 */

import type { EngineError, EngineErrorCode } from '@ventogame/core';

// ---------------------------------------------------------------------------
// 资源标识、类型与状态
// ---------------------------------------------------------------------------

/** 资源稳定 ID（manifest 的 key；例如 `"characters/player"`）。 */
export type AssetId = string;

/** 八态资源状态机（`docs/architecture/04-asset-lifecycle.md` §1）。 */
export const ASSET_STATES = [
  'Unloaded',
  'Queued',
  'Loading',
  'Decoded',
  'GpuReady',
  'InUse',
  'Idle',
  'Released',
] as const;

export type AssetState = (typeof ASSET_STATES)[number];

/**
 * 失败/取消发生的阶段。
 *
 * `download` / `decode` / `upload` 对应 04 文档要求的三个独立失败阶段；
 * `dependency` 表示目标自身尚未开始任何阶段、但其依赖加载失败（不是状态，不新增第九态）。
 */
export type AssetLoadStage = 'download' | 'decode' | 'upload' | 'dependency';

/** 内存分类（04 文档 §3）。`cache` 是 Idle 状态 LRU 缓存的归类桶。 */
export const MEMORY_CATEGORIES = ['textures', 'audio', 'geometry', 'wasm', 'cache'] as const;

export type MemoryCategory = (typeof MEMORY_CATEGORIES)[number];

/** 内建资源类型。额外类型允许以任意非空字符串扩展（未知类型默认归入 `cache`）。 */
export const BUILTIN_ASSET_TYPES = ['texture', 'audio', 'geometry', 'wasm', 'json', 'binary'] as const;

export type BuiltinAssetType = (typeof BUILTIN_ASSET_TYPES)[number];

export type AssetType = BuiltinAssetType | (string & {});

/** 内建类型 → 内存类别映射（可在 `AssetDefinition.category` 显式覆盖）。 */
export const ASSET_TYPE_MEMORY_CATEGORY: Readonly<Record<BuiltinAssetType, MemoryCategory>> = Object.freeze({
  texture: 'textures',
  audio: 'audio',
  geometry: 'geometry',
  wasm: 'wasm',
  json: 'cache',
  binary: 'cache',
});

export function isBuiltinAssetType(type: string): type is BuiltinAssetType {
  return (BUILTIN_ASSET_TYPES as readonly string[]).includes(type);
}

/** 解析资源的原始内存类别：显式 `category` 优先，其次内建映射，未知类型归 `cache`。 */
export function resolveAssetCategory(type: AssetType, category?: MemoryCategory): MemoryCategory {
  if (category !== undefined) return category;
  return isBuiltinAssetType(type) ? ASSET_TYPE_MEMORY_CATEGORY[type] : 'cache';
}

// ---------------------------------------------------------------------------
// 内存压力与 MemoryStat
// ---------------------------------------------------------------------------

export const MEMORY_PRESSURES = ['normal', 'warning', 'critical'] as const;

export type MemoryPressure = (typeof MEMORY_PRESSURES)[number];

export type MemoryStatSource = 'measured' | 'estimated';

export type MemoryConfidence = 'high' | 'low';

/**
 * 内存统计值（04 文档 §3.3）。
 *
 * `source` 为必填：估算值绝不允许伪装成 `measured`。平台无法提供实测时只能是 `estimated`。
 */
export interface MemoryStat {
  readonly value: number;
  readonly source: MemoryStatSource;
  readonly confidence?: MemoryConfidence;
}

/** 单个资源当前生命周期的分阶段内存统计；缺失表示 unknown（不使用 0 冒充已知）。 */
export interface AssetMemorySnapshot {
  readonly download?: MemoryStat;
  readonly decode?: MemoryStat;
  readonly gpu?: MemoryStat;
}

/**
 * 统计桶：分别汇总实测与估算贡献，`total` 只汇总已知值。
 *
 * - 只有实测贡献时 `total.source === 'measured'`；
 * - 只要混入估算贡献，`total.source === 'estimated'`（绝不把混合值标为实测）；
 * - `unknown` 是该桶中“应有但未知”的条目数（不编造数值）。
 */
export interface MemoryStatBucket {
  readonly measured: MemoryStat | undefined;
  readonly estimated: MemoryStat | undefined;
  readonly total: MemoryStat | undefined;
  readonly unknown: number;
}

export interface MemoryBudget {
  readonly total: number;
  readonly categories: Readonly<Record<MemoryCategory, number>>;
}

/**
 * 预算输入。支持 04 文档的嵌套形状 `{ total, categories: {...} }`
 * 与扁平形状 `{ total, textures, audio, geometry, wasm, cache }`；
 * 嵌套 `categories` 中的值优先于同名扁平字段。未给出的项使用默认值。
 */
export interface MemoryBudgetInput {
  readonly total?: number;
  readonly textures?: number;
  readonly audio?: number;
  readonly geometry?: number;
  readonly wasm?: number;
  readonly cache?: number;
  readonly categories?: Partial<Readonly<Record<MemoryCategory, number>>>;
}

export interface LruOptions {
  /** Idle 缓存最多保留的条目数；默认 64。 */
  readonly maxEntries?: number;
  /** Idle 缓存条目占用字节上限（accounted bytes）；默认不额外限制（由 budget.categories.cache 约束）。 */
  readonly maxIdleBytes?: number;
}

export interface ResolvedLruOptions {
  readonly maxEntries: number;
  readonly maxIdleBytes?: number;
}

export interface MemoryStats {
  /** 常驻资源按桶归类：非 Idle 归入原始类别，Idle 归入 `cache`。 */
  readonly categories: Readonly<Record<MemoryCategory, MemoryStatBucket>>;
  /** 分阶段统计（download / decode / gpu），覆盖所有常驻资源（非 Unloaded/Released）。 */
  readonly stages: Readonly<Record<'download' | 'decode' | 'gpu', MemoryStatBucket>>;
  /** 所有类别的合计（`measured`/`estimated` 分开，不重复计数 Idle）。 */
  readonly total: MemoryStatBucket;
  readonly budget: MemoryBudget;
  readonly pressure: MemoryPressure;
  /** 已在预算内预扣、尚未完成的预加载估算字节数（cache 预算占用）。 */
  readonly preloadReservedBytes: number;
  readonly idleEntries: number;
  readonly residentAssets: number;
}

// ---------------------------------------------------------------------------
// 取消信号（结构化类型，兼容标准 AbortSignal，不依赖 DOM 类型）
// ---------------------------------------------------------------------------

export interface CancellationSignal {
  readonly aborted: boolean;
  readonly reason?: unknown;
  addEventListener?(
    type: 'abort',
    listener: () => void,
    options?: { readonly once?: boolean },
  ): void;
  removeEventListener?(type: 'abort', listener: () => void): void;
}

export interface CancellationController {
  readonly signal: CancellationSignal;
  abort(reason?: unknown): void;
}

// ---------------------------------------------------------------------------
// Manifest
// ---------------------------------------------------------------------------

export interface AssetEstimatedBytes {
  readonly download?: number;
  readonly decode?: number;
  readonly gpu?: number;
}

/** Manifest 中的单个资源定义（规范化结构化输入，可由 asset-compiler 的 manifest 映射）。 */
export interface AssetDefinition {
  /** 可选；若提供必须与 `assets` 的 key 一致。 */
  readonly id?: AssetId;
  readonly type: AssetType;
  readonly dependencies?: readonly AssetId[];
  readonly category?: MemoryCategory;
  readonly estimatedBytes?: AssetEstimatedBytes;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface AssetManifest {
  readonly version?: number;
  readonly assets: Readonly<Record<AssetId, AssetDefinition>>;
}

/** 校验并规范化后的资源定义（依赖去重、分类已解析）。 */
export interface NormalizedAssetDefinition {
  readonly id: AssetId;
  readonly type: AssetType;
  readonly dependencies: readonly AssetId[];
  readonly category: MemoryCategory;
  readonly estimatedBytes?: AssetEstimatedBytes;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface NormalizedAssetManifest {
  readonly version: number;
  readonly assets: Readonly<Record<AssetId, NormalizedAssetDefinition>>;
}

// ---------------------------------------------------------------------------
// 注入接口：下载 / 解码 / GPU 上传（平台能力由外部实现）
// ---------------------------------------------------------------------------

export interface AssetLoadContext {
  readonly assetId: AssetId;
  readonly definition: NormalizedAssetDefinition;
  readonly signal: CancellationSignal;
  /** 当前阶段第几次尝试（从 1 开始）。 */
  readonly attempt: number;
  readonly priority: number;
}

/** loader 的结构化返回（下载阶段）。`bytes` 视为实测下载字节数。 */
export interface AssetLoadResult<TData = unknown> {
  readonly data: TData;
  readonly bytes?: number;
  readonly estimatedBytes?: number;
  readonly confidence?: MemoryConfidence;
}

export type AssetLoaderResult = AssetLoadResult | ArrayBuffer | Uint8Array;

export interface AssetLoader {
  load(id: AssetId, context: AssetLoadContext): Promise<AssetLoaderResult>;
}

export interface AssetDecodeContext {
  readonly assetId: AssetId;
  readonly definition: NormalizedAssetDefinition;
  readonly signal: CancellationSignal;
  readonly attempt: number;
}

/** 解码产物（CPU 侧数据），供 uploader 消费。 */
export interface DecodedPayload<TValue = unknown> {
  readonly value: TValue;
  /** 实测 CPU 字节数。 */
  readonly bytes?: number;
  /** 估算 CPU 字节数。 */
  readonly estimatedBytes?: number;
  readonly confidence?: MemoryConfidence;
}

export interface AssetDecoder {
  decode(id: AssetId, data: unknown, context: AssetDecodeContext): Promise<DecodedPayload>;
}

export interface AssetUploadContext {
  readonly assetId: AssetId;
  readonly definition: NormalizedAssetDefinition;
  readonly signal: CancellationSignal;
  readonly attempt: number;
}

/** GPU 资源类型（开放字符串联合，便于 graphics 层扩展）。 */
export type GpuResourceId = string;

export type GpuResourceType =
  | 'texture'
  | 'buffer'
  | 'sampler'
  | 'shader'
  | 'pipeline'
  | 'rendertarget'
  | 'asset-upload'
  | 'other'
  | (string & {});

/**
 * 上传阶段产物。
 *
 * `resource` 为 `null`/`undefined` 表示该资源无 GPU 侧资源（例如 json/binary，
 * 或 audio 的 no-op 上传）；但八态流程仍完整经历 `Decoded → GpuReady → InUse`。
 */
export interface GpuUploadResult {
  readonly resource?: unknown;
  /** 实测 GPU 字节数（例如设备上报）。 */
  readonly measuredBytes?: number;
  /** 估算 GPU 字节数。 */
  readonly estimatedBytes?: number;
  readonly confidence?: MemoryConfidence;
  readonly gpuResourceType?: GpuResourceType;
  readonly gpuScope?: string;
  readonly label?: string;
}

export interface AssetUploader {
  upload(id: AssetId, decoded: DecodedPayload, context: AssetUploadContext): Promise<GpuUploadResult>;
  /** 显式释放 GPU 资源（负责调用 graphics device 的 destroy 等）。失败时不应抛出，抛出会被记录为 uploader-error。 */
  release(id: AssetId, resource: unknown): void;
  /** 可选：AssetManager.dispose() 时调用一次。 */
  dispose?(): void;
}

// ---------------------------------------------------------------------------
// 重试
// ---------------------------------------------------------------------------

export type RetrySleep = (ms: number, signal?: CancellationSignal) => Promise<void>;

export interface RetryOptions {
  /** 每个阶段（download / decode / upload）各自最多尝试次数；默认 3。 */
  readonly maxAttempts?: number;
  /** 首次重试退避毫秒数；默认 100。 */
  readonly baseDelayMs?: number;
  /** 退避上限毫秒数；默认 2000。 */
  readonly maxDelayMs?: number;
  /** 可注入的 sleep，测试用 fake 实现记录/控制退避。 */
  readonly sleep?: RetrySleep;
}

export interface ResolvedRetryOptions {
  readonly maxAttempts: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  readonly sleep: RetrySleep;
}

// ---------------------------------------------------------------------------
// 对外句柄 / Scope / Preload
// ---------------------------------------------------------------------------

export interface AssetHandle {
  readonly handleId: string;
  readonly id: AssetId;
  /** 当前资源状态（读取时实时状态）。 */
  readonly state: AssetState;
  /** 当前资源引用计数（读取时实时值）。 */
  readonly refCount: number;
  /** 该句柄是否已 release。 */
  readonly released: boolean;
  /** 为同一个句柄增加一个引用（release 时一次性释放该句柄拥有的全部引用）。 */
  addRef(): void;
  /** 幂等：释放该句柄拥有的全部引用；二次调用无效果。 */
  release(): void;
}

export interface LoadOptions {
  readonly signal?: CancellationSignal;
  /** 调度优先级，数值越大越先加载；默认 0。 */
  readonly priority?: number;
  /** 作用域名：句柄归属该 scope，可由 `releaseScope(scope)` 批量释放。 */
  readonly scope?: string;
}

export interface PreloadOptions {
  readonly signal?: CancellationSignal;
  readonly priority?: number;
  /** 作用域名：仅记录到 `ownerScopes` 元数据，不持有引用（预加载完成后为 Idle/LRU 管理）。 */
  readonly scope?: string;
}

export interface LoadGroupOptions {
  readonly signal?: CancellationSignal;
  readonly priority?: number;
}

export interface AssetGroup {
  readonly scope: string;
  readonly ids: readonly AssetId[];
  readonly handles: readonly AssetHandle[];
  /** 释放本组持有的句柄（幂等；不影响同一 scope 下其他组的句柄）。 */
  release(): void;
}

// ---------------------------------------------------------------------------
// 事件
// ---------------------------------------------------------------------------

export type AssetStateChangeReason =
  | 'load-request'
  | 'preload-request'
  | 'dependency-request'
  | 'load-start'
  | 'decode-complete'
  | 'upload-complete'
  | 'load-complete'
  | 'preload-complete'
  | 'acquired'
  | 'cache-hit'
  | 'ref-count-zero'
  | 'failure'
  | 'cancel'
  | 'evict'
  | 'pressure'
  | 'dispose';

export interface AssetStateChangeRecord {
  readonly from: AssetState;
  readonly to: AssetState;
  readonly reason: AssetStateChangeReason;
  readonly timestampMs: number;
  readonly refCount: number;
}

export interface AssetStateChangeEvent extends AssetStateChangeRecord {
  readonly type: 'state-change';
  readonly assetId: AssetId;
}

export interface AssetLoadFailedEvent {
  readonly type: 'load-failed';
  readonly assetId: AssetId;
  readonly stage: AssetLoadStage;
  readonly error: EngineError;
  readonly attempts: number;
  readonly timestampMs: number;
}

export interface AssetLoadRetryEvent {
  readonly type: 'load-retry';
  readonly assetId: AssetId;
  readonly stage: AssetLoadStage;
  /** 刚失败的尝试序号（1-based）。 */
  readonly attempt: number;
  readonly delayMs: number;
  readonly timestampMs: number;
}

export interface AssetLoadCancelledEvent {
  readonly type: 'load-cancelled';
  readonly assetId: AssetId;
  readonly waitersCancelled: number;
  readonly pipelineAborted: boolean;
  readonly timestampMs: number;
}

export type LruEvictReason =
  | 'max-entries'
  | 'max-idle-bytes'
  | 'cache-budget'
  | 'total-budget'
  | 'pressure-warning'
  | 'pressure-critical'
  | 'explicit';

export interface AssetLruEvictEvent {
  readonly type: 'lru-evict';
  readonly assetId: AssetId;
  readonly bytes: number;
  readonly reason: LruEvictReason;
  readonly timestampMs: number;
}

export interface AssetPressureChangeEvent {
  readonly type: 'pressure-change';
  readonly from: MemoryPressure;
  readonly to: MemoryPressure;
  readonly timestampMs: number;
}

export interface AssetPreloadRejectedEvent {
  readonly type: 'preload-rejected';
  readonly ids: readonly AssetId[];
  readonly reason: 'budget' | 'pressure' | 'cancelled' | 'invalid';
  readonly error: EngineError;
  readonly timestampMs: number;
}

export interface AssetBudgetExceededEvent {
  readonly type: 'budget-exceeded';
  readonly category: MemoryCategory | 'total';
  readonly used: number;
  readonly budget: number;
  readonly assetId?: AssetId;
  readonly timestampMs: number;
}

export interface AssetUploaderErrorEvent {
  readonly type: 'uploader-error';
  readonly assetId: AssetId;
  readonly message: string;
  readonly timestampMs: number;
}

export type AssetEvent =
  | AssetStateChangeEvent
  | AssetLoadFailedEvent
  | AssetLoadRetryEvent
  | AssetLoadCancelledEvent
  | AssetLruEvictEvent
  | AssetPressureChangeEvent
  | AssetPreloadRejectedEvent
  | AssetBudgetExceededEvent
  | AssetUploaderErrorEvent;

// ---------------------------------------------------------------------------
// 诊断与统计
// ---------------------------------------------------------------------------

export interface SerializedAssetError {
  readonly code: EngineErrorCode;
  readonly message: string;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly hint?: string;
}

export interface AssetInfoSnapshot {
  readonly id: AssetId;
  readonly type: AssetType;
  readonly category: MemoryCategory;
  readonly dependencies: readonly AssetId[];
  readonly state: AssetState;
  readonly refCount: number;
  readonly ownerScopes: readonly string[];
  readonly failedStage: AssetLoadStage | undefined;
  readonly lastError: SerializedAssetError | undefined;
  readonly memory: AssetMemorySnapshot;
  readonly gpuResourceId: GpuResourceId | undefined;
  readonly lastUsedAt: number | undefined;
}

export interface UnreleasedHandleInfo {
  readonly handleId: string;
  readonly assetId: AssetId;
  readonly scope: string | undefined;
  readonly ownedRefs: number;
  readonly acquiredAt: number;
}

export interface AssetLoadStats {
  /** 完成的加载流水线数（每个资源每次重新加载算一次）。 */
  readonly loadsStarted: number;
  readonly loadsSucceeded: number;
  readonly loadsFailed: number;
  readonly loadsCancelled: number;
  readonly retries: number;
  readonly stageAttempts: Readonly<Record<'download' | 'decode' | 'upload', number>>;
  readonly stageFailures: Readonly<Record<AssetLoadStage, number>>;
  readonly stageDurationMs: Readonly<Record<'download' | 'decode' | 'upload', number>>;
  readonly evictions: number;
  readonly preloadsAccepted: number;
  readonly preloadsRejected: number;
  readonly preloadsCancelled: number;
  readonly eventCallbackErrors: number;
  readonly uploaderErrors: number;
  readonly lastCallbackError: string | undefined;
  readonly lastUploaderError: string | undefined;
}

export interface GpuResourceTypeStats {
  readonly count: number;
  readonly bytes: MemoryStatBucket;
}

export interface GpuResourceTableStats {
  readonly total: GpuResourceTypeStats;
  readonly byType: Readonly<Record<string, GpuResourceTypeStats>>;
  readonly byScope: Readonly<Record<string, GpuResourceTypeStats>>;
  readonly liveCount: number;
  readonly releasedCount: number;
  readonly releaseFailures: number;
  readonly lastReleaseError: string | undefined;
}

export interface GpuResourceEntry {
  readonly id: GpuResourceId;
  readonly type: GpuResourceType;
  readonly category: MemoryCategory | undefined;
  readonly scope: string | undefined;
  readonly label: string | undefined;
  readonly bytes: MemoryStat | undefined;
  readonly createdAt: number;
  readonly released: boolean;
  readonly releasedAt: number | undefined;
}

export interface GpuResourceRegistration {
  readonly type: GpuResourceType;
  readonly category?: MemoryCategory;
  readonly scope?: string;
  readonly label?: string;
  /**
   * 字节数。传 number 时默认按 `estimated` 处理（必须显式给出 `bytesSource: 'measured'`
   * 才记作实测）；传 `MemoryStat` 时保留其来源。
   */
  readonly bytes?: number | MemoryStat;
  readonly bytesSource?: MemoryStatSource;
  readonly confidence?: MemoryConfidence;
  /** 释放回调，必须幂等（表只会调用一次）。 */
  readonly release: () => void;
}

export interface AssetManagerStats {
  readonly disposed: boolean;
  readonly pendingPipelines: number;
  readonly stateCounts: Readonly<Record<AssetState, number>>;
  readonly memory: MemoryStats;
  readonly load: AssetLoadStats;
  readonly gpu: GpuResourceTableStats;
  readonly unreleasedHandles: readonly UnreleasedHandleInfo[];
  readonly scopes: readonly string[];
  readonly pressure: MemoryPressure;
}

export interface GpuLeaksReport {
  readonly leaks: readonly GpuResourceEntry[];
}
