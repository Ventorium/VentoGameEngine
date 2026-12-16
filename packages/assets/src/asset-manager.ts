/**
 * AssetManager —— 资源生命周期编排（`docs/architecture/04-asset-lifecycle.md`）。
 *
 * 核心职责：
 * 1. 八态状态机推进（见 `state.ts`），记录 `lastError` / `failedStage` / `stateHistory`；
 * 2. 加载编排：依赖图（DAG）自动递归加载、并发 in-flight 去重、每阶段独立重试（指数退避）、可取消；
 * 3. 引用计数 + 句柄 + Scope 批量持有/释放；依赖引用由使用者持有直到其 Released（逆序释放）；
 * 4. 预加载优先级队列 + cache 预算约束 + 压力降级 + 取消；
 * 5. Idle LRU 缓存 + Memory Budget（分类 + 总量）+ 内存压力响应；
 * 6. GPU 资源表登记/释放/泄漏清单；未释放句柄泄漏清单；
 * 7. 同步事件回调（捕获异常不破坏内部状态）。
 *
 * 取消语义：
 * - 单个等待者取消：仅拒绝该等待者并释放其引用；其他等待者仍需该资源时底层流水线继续。
 * - 全部等待者取消：中止流水线（abort signal、移出队列/中止阶段），清理已完成的 CPU/GPU 阶段资源；
 *   排队阶段取消 → `Queued → Unloaded`（未调用 loader，无资源可释放）；
 *   活跃阶段取消 → `Released`（清理后）；`loadError` 记录取消错误（details.reason = 'cancelled'），`failedStage` 保持 undefined。
 * - 阶段忽略 abort 并迟到返回：丢弃上传结果，若带 GPU resource 立即调用 uploader.release；不登记 GPU 表。
 *
 * 失败语义：
 * - 每个阶段（download / decode / upload）各自按 retry 策略重试（默认 3 次、100ms 起指数退避、上限 2000ms）。
 * - 阶段重试耗尽：清理全部已占用资源（CPU decoded、GPU 资源/表条目、依赖引用、预算预留），
 *   状态 → `Released`，记录 `failedStage` 与该阶段 `lastError`；所有等待者 reject 同一个 EngineError。
 * - 依赖失败：目标自身失败阶段记为 `dependency`（不新增状态），保留依赖错误的 `cause`。
 * - 失败/取消后的资源可再次 load（`Released → Queued`）。
 *
 * 释放语义：
 * - 句柄 `release()` 幂等；引用归零 `InUse → Idle` 并进入 LRU；`Released` 时释放 GPU 资源、丢弃 decoded。
 * - 依赖引用：使用者持有其直接依赖的引用，直到使用者 `Released` 时按逆序释放；因此 Idle 缓存的资源仍
 *   通过依赖引用保活其依赖（依赖处于 InUse）；使用者被淘汰时依赖引用一并释放，依赖可进入 Idle/LRU。
 */

import { EngineError, isEngineError, SystemClock } from '@ventogame/core';
import {
  createCancellationController,
  defaultRetrySleep,
  isSignalAborted,
} from './cancellation';
import { DependencyGraph } from './dependency-graph';
import {
  assetNotFound,
  createCancelledError,
  invalidArgument,
  invalidState,
  isAssetCancelledError,
  isPlainRecord,
  managerDisposedError,
  outOfMemoryError,
  wrapStageFailure,
} from './errors';
import { GpuResourceTable } from './gpu-resource-table';
import { LruTracker } from './lru';
import { normalizeAssetManifest } from './manifest';
import {
  addStatToAccumulator,
  addUnknownToAccumulator,
  createStatBucketAccumulator,
  emptyCategoryBudgets,
  estimatedStat,
  estimateResidentBytes,
  finalizeStatBucket,
  measuredStat,
  resolveLruOptions,
  resolveMemoryBudget,
} from './memory';
import { assertAssetStateTransition } from './state';
import {
  MEMORY_CATEGORIES,
  MEMORY_PRESSURES,
} from './types';
import type {
  AssetDecodeContext,
  AssetEvent,
  AssetGroup,
  AssetHandle,
  AssetId,
  AssetInfoSnapshot,
  AssetLoadContext,
  AssetLoader,
  AssetLoaderResult,
  AssetLoadStage,
  AssetLoadStats,
  AssetManagerStats,
  AssetManifest,
  AssetMemorySnapshot,
  AssetState,
  AssetStateChangeEvent,
  AssetStateChangeReason,
  AssetStateChangeRecord,
  AssetUploader,
  AssetDecoder,
  CancellationController,
  CancellationSignal,
  DecodedPayload,
  GpuResourceEntry,
  GpuResourceId,
  GpuResourceTableStats,
  GpuUploadResult,
  LoadGroupOptions,
  LoadOptions,
  LruEvictReason,
  MemoryBudget,
  MemoryBudgetInput,
  MemoryCategory,
  MemoryConfidence,
  MemoryPressure,
  MemoryStat,
  MemoryStats,
  NormalizedAssetDefinition,
  NormalizedAssetManifest,
  PreloadOptions,
  RetryOptions,
  RetrySleep,
  UnreleasedHandleInfo,
} from './types';

const defaultClock = new SystemClock();

const DEFAULT_MAX_CONCURRENT_LOADS = 4;
const DEFAULT_STATE_HISTORY_LIMIT = 64;
const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_BASE_DELAY_MS = 100;
const DEFAULT_MAX_DELAY_MS = 2000;

/** 无 GPU 资源类型的默认上传器：不创建任何 GPU 资源，仍完整经历 GpuReady 阶段。 */
const NOOP_UPLOADER: AssetUploader = Object.freeze({
  upload: async (): Promise<GpuUploadResult> => ({}),
  release: (): void => {},
});

export interface AssetManagerOptions {
  readonly manifest: AssetManifest;
  readonly loader: AssetLoader;
  readonly decoder: AssetDecoder;
  /** 省略时使用内置 no-op uploader（所有资源 resource 为空，但仍走完整八态流程）。 */
  readonly uploader?: AssetUploader;
  readonly budget?: MemoryBudgetInput;
  readonly pressure?: MemoryPressure;
  readonly lru?: { readonly maxEntries?: number; readonly maxIdleBytes?: number };
  readonly retry?: RetryOptions;
  readonly clock?: () => number;
  /** 同时处于 Loading→Decoded→GpuReady 阶段流水线的最大数量；默认 4（允许 Infinity）。 */
  readonly maxConcurrentLoads?: number;
  /** 可选注入的 GPU 资源表；省略时由管理器自建并在 dispose 时清空。 */
  readonly gpuResources?: GpuResourceTable;
  readonly onStateChange?: (event: AssetStateChangeEvent) => void;
  readonly onEvent?: (event: AssetEvent) => void;
  /** 每资源状态历史最大保留条数；默认 64。 */
  readonly stateHistoryLimit?: number;
}

export interface PreloadBudgetCheck {
  readonly allowed: boolean;
  readonly required: number;
  readonly available: number;
  readonly pressure: MemoryPressure;
  readonly reason: 'allowed' | 'budget' | 'pressure';
  readonly ids: readonly AssetId[];
}

interface ResolvedRetry {
  readonly maxAttempts: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  readonly sleep: RetrySleep;
}

interface CommittedStages {
  download: boolean;
  decode: boolean;
  upload: boolean;
}

interface AssetRecord {
  readonly definition: NormalizedAssetDefinition;
  state: AssetState;
  refCount: number;
  lastError: EngineError | undefined;
  failedStage: AssetLoadStage | undefined;
  memory: {
    download?: MemoryStat;
    decode?: MemoryStat;
    gpu?: MemoryStat;
  };
  decoded: DecodedPayload | undefined;
  gpuResource: unknown;
  hasGpuResource: boolean;
  gpuResourceId: GpuResourceId | undefined;
  completedStages: CommittedStages;
  readonly ownerScopes: Set<string>;
  dependencyRefs: AssetId[];
  pipeline: Pipeline | undefined;
  readonly history: AssetStateChangeRecord[];
  lastUsedAt: number | undefined;
}

interface WaiterCommon {
  readonly waiterId: number;
  readonly assetId: AssetId;
  readonly pipeline: Pipeline;
  readonly priority: number;
  settled: boolean;
  cancelled: boolean;
  signalCleanup: (() => void) | undefined;
}

interface LoadWaiter extends WaiterCommon {
  readonly kind: 'load';
  readonly scope: string | undefined;
  readonly resolve: (handle: AssetHandle) => void;
  readonly reject: (error: unknown) => void;
}

interface VoidWaiter extends WaiterCommon {
  readonly kind: 'preload' | 'dependency';
  readonly resolve: () => void;
  readonly reject: (error: unknown) => void;
}

type Waiter = LoadWaiter | VoidWaiter;

type PipelineStage = 'deps' | 'queue' | 'download' | 'decode' | 'upload' | 'done';

interface ForegroundReservation {
  readonly category: MemoryCategory;
  readonly amount: number;
}

interface Pipeline {
  readonly assetId: AssetId;
  readonly record: AssetRecord;
  readonly initiator: 'load' | 'preload';
  readonly cancelController: CancellationController;
  readonly waiters: Set<Waiter>;
  heldDependencyIds: AssetId[];
  readonly dependencyWaiters: Map<AssetId, VoidWaiter>;
  priority: number;
  queued: boolean;
  queueSequence: number;
  activeStage: 'download' | 'decode' | 'upload' | undefined;
  stageAttemptCount: number;
  stage: PipelineStage;
  terminal: boolean;
  cancelled: boolean;
  slotGranted: boolean;
  slotResolve: (() => void) | undefined;
  slotReject: ((error: unknown) => void) | undefined;
  foregroundReservation: ForegroundReservation | undefined;
}

interface QueueEntry {
  readonly pipeline: Pipeline;
  priority: number;
  readonly sequence: number;
}

interface HandleRecord {
  readonly handleId: string;
  readonly assetId: AssetId;
  readonly token: symbol;
  readonly acquiredAt: number;
  readonly scope: string | undefined;
  ownedRefs: number;
  released: boolean;
}

interface ScopeRecord {
  readonly handles: Set<AssetHandleImpl>;
  readonly handleCounts: Map<AssetId, number>;
  readonly taggedAssets: Set<AssetId>;
}

interface MutableLoadStats {
  loadsStarted: number;
  loadsSucceeded: number;
  loadsFailed: number;
  loadsCancelled: number;
  retries: number;
  stageAttempts: Record<'download' | 'decode' | 'upload', number>;
  stageFailures: Record<AssetLoadStage, number>;
  stageDurationMs: Record<'download' | 'decode' | 'upload', number>;
  evictions: number;
  preloadsAccepted: number;
  preloadsRejected: number;
  preloadsCancelled: number;
  eventCallbackErrors: number;
  uploaderErrors: number;
  lastCallbackError: string | undefined;
  lastUploaderError: string | undefined;
}

interface NormalizedLoadOutput {
  readonly data: unknown;
  readonly downloadStat: MemoryStat | undefined;
}

class AssetHandleImpl implements AssetHandle {
  readonly handleId: string;
  readonly id: AssetId;
  readonly token: symbol;
  readonly handleRecord: HandleRecord;
  private readonly manager: AssetManager;

  constructor(manager: AssetManager, token: symbol, handleRecord: HandleRecord) {
    this.manager = manager;
    this.token = token;
    this.handleRecord = handleRecord;
    this.handleId = handleRecord.handleId;
    this.id = handleRecord.assetId;
  }

  get state(): AssetState {
    return this.manager.getState(this.id);
  }

  get refCount(): number {
    return this.manager.getRefCount(this.id);
  }

  get released(): boolean {
    return this.handleRecord.released;
  }

  addRef(): void {
    this.manager.handleAddRef(this);
  }

  release(): void {
    this.manager.handleRelease(this);
  }
}

class AssetGroupImpl implements AssetGroup {
  readonly scope: string;
  readonly ids: readonly AssetId[];
  readonly handles: readonly AssetHandle[];

  constructor(scope: string, ids: readonly AssetId[], handles: readonly AssetHandle[]) {
    this.scope = scope;
    this.ids = Object.freeze([...ids]);
    this.handles = Object.freeze([...handles]);
  }

  release(): void {
    for (const handle of this.handles) handle.release();
  }
}

interface PreloadPlanItem {
  readonly id: AssetId;
  readonly bytes: number;
}

interface PreloadPlan {
  readonly closure: readonly AssetId[];
  readonly newItems: readonly PreloadPlanItem[];
  readonly required: number;
  readonly hasWork: boolean;
}

export class AssetManager {
  readonly gpuResources: GpuResourceTable;

  private readonly manifest: NormalizedAssetManifest;
  private readonly graph: DependencyGraph;
  private readonly records = new Map<AssetId, AssetRecord>();
  private readonly loader: AssetLoader;
  private readonly decoder: AssetDecoder;
  private readonly uploader: AssetUploader;
  private readonly budget: MemoryBudget;
  private readonly lruOptions: ReturnType<typeof resolveLruOptions>;
  private readonly retry: ResolvedRetry;
  private readonly clock: () => number;
  private readonly maxConcurrentLoads: number;
  private readonly historyLimit: number;
  private readonly ownsGpuTable: boolean;
  private readonly onStateChange: ((event: AssetStateChangeEvent) => void) | undefined;
  private readonly onEvent: ((event: AssetEvent) => void) | undefined;
  private readonly managerToken = Symbol('AssetManager');

  private readonly lru = new LruTracker();
  private readonly liveHandles = new Map<string, AssetHandleImpl>();
  private readonly scopes = new Map<string, ScopeRecord>();
  private readonly queue: QueueEntry[] = [];
  private readonly foregroundReserved: Record<MemoryCategory, number> = emptyCategoryBudgets();
  private foregroundReservedTotal = 0;
  private preloadReservedBytes = 0;
  private activeLoads = 0;
  private pumpScheduled = false;
  private queueSequence = 0;
  private waiterCounter = 0;
  private handleCounter = 0;
  private pressure: MemoryPressure;
  private disposed = false;
  private enforcingCache = false;
  private readonly loadStats: MutableLoadStats = {
    loadsStarted: 0,
    loadsSucceeded: 0,
    loadsFailed: 0,
    loadsCancelled: 0,
    retries: 0,
    stageAttempts: { download: 0, decode: 0, upload: 0 },
    stageFailures: { download: 0, decode: 0, upload: 0, dependency: 0 },
    stageDurationMs: { download: 0, decode: 0, upload: 0 },
    evictions: 0,
    preloadsAccepted: 0,
    preloadsRejected: 0,
    preloadsCancelled: 0,
    eventCallbackErrors: 0,
    uploaderErrors: 0,
    lastCallbackError: undefined,
    lastUploaderError: undefined,
  };

  constructor(options: AssetManagerOptions) {
    if (!isPlainRecord(options)) {
      throw invalidArgument('AssetManager options must be an object', {
        details: {},
        hint: '传入 { manifest, loader, decoder, uploader?, budget?, ... }',
      });
    }
    if (!isPlainRecord(options.loader) || typeof options.loader.load !== 'function') {
      throw invalidArgument('AssetManager requires a loader with load(id, context)', {
        details: { field: 'loader' },
        hint: '注入实现 AssetLoader 接口的对象（下载阶段适配）',
      });
    }
    if (!isPlainRecord(options.decoder) || typeof options.decoder.decode !== 'function') {
      throw invalidArgument('AssetManager requires a decoder with decode(id, data, context)', {
        details: { field: 'decoder' },
        hint: '注入实现 AssetDecoder 接口的对象（解码阶段适配）',
      });
    }
    if (options.uploader !== undefined) {
      if (
        !isPlainRecord(options.uploader) ||
        typeof options.uploader.upload !== 'function' ||
        typeof options.uploader.release !== 'function'
      ) {
        throw invalidArgument('AssetManager uploader must implement upload() and release()', {
          details: { field: 'uploader' },
          hint: '注入实现 AssetUploader 接口的对象，或省略以使用 no-op 上传器',
        });
      }
    }
    if (options.gpuResources !== undefined && !(options.gpuResources instanceof GpuResourceTable)) {
      throw invalidArgument('AssetManager gpuResources must be a GpuResourceTable', {
        details: { field: 'gpuResources' },
        hint: '传入 GpuResourceTable 实例以便共享/诊断 GPU 资源',
      });
    }
    if (options.clock !== undefined && typeof options.clock !== 'function') {
      throw invalidArgument('AssetManager clock must be a function returning milliseconds', {
        details: { field: 'clock' },
        hint: 'clock 是 () => number（测试可注入虚拟时钟）',
      });
    }
    if (options.onStateChange !== undefined && typeof options.onStateChange !== 'function') {
      throw invalidArgument('AssetManager onStateChange must be a function', {
        details: { field: 'onStateChange' },
        hint: 'onStateChange 接收 AssetStateChangeEvent',
      });
    }
    if (options.onEvent !== undefined && typeof options.onEvent !== 'function') {
      throw invalidArgument('AssetManager onEvent must be a function', {
        details: { field: 'onEvent' },
        hint: 'onEvent 接收 AssetEvent',
      });
    }
    if (options.pressure !== undefined) {
      this.assertPressureValue(options.pressure);
    }
    if (options.maxConcurrentLoads !== undefined) {
      if (
        options.maxConcurrentLoads !== Number.POSITIVE_INFINITY &&
        (typeof options.maxConcurrentLoads !== 'number' ||
          !Number.isSafeInteger(options.maxConcurrentLoads) ||
          options.maxConcurrentLoads < 1)
      ) {
        throw invalidArgument('AssetManager maxConcurrentLoads must be a positive integer or Infinity', {
          details: { maxConcurrentLoads: options.maxConcurrentLoads },
          hint: 'maxConcurrentLoads 限制同时运行的加载流水线数量（默认 4）',
        });
      }
    }
    if (options.stateHistoryLimit !== undefined) {
      if (
        typeof options.stateHistoryLimit !== 'number' ||
        !Number.isSafeInteger(options.stateHistoryLimit) ||
        options.stateHistoryLimit < 1
      ) {
        throw invalidArgument('AssetManager stateHistoryLimit must be a positive integer', {
          details: { stateHistoryLimit: options.stateHistoryLimit },
          hint: 'stateHistoryLimit 是每个资源保留的状态历史条数上限（默认 64）',
        });
      }
    }

    this.manifest = normalizeAssetManifest(options.manifest);
    this.graph = new DependencyGraph(this.manifest);
    this.loader = options.loader;
    this.decoder = options.decoder;
    this.uploader = options.uploader ?? NOOP_UPLOADER;
    this.budget = resolveMemoryBudget(options.budget);
    this.pressure = options.pressure ?? 'normal';
    this.lruOptions = resolveLruOptions(options.lru);
    this.retry = this.resolveRetry(options.retry);
    this.clock = options.clock ?? (() => defaultClock.now());
    this.maxConcurrentLoads = options.maxConcurrentLoads ?? DEFAULT_MAX_CONCURRENT_LOADS;
    this.historyLimit = options.stateHistoryLimit ?? DEFAULT_STATE_HISTORY_LIMIT;
    this.ownsGpuTable = options.gpuResources === undefined;
    this.gpuResources =
      options.gpuResources ??
      new GpuResourceTable({ clock: this.clock });
    this.onStateChange = options.onStateChange;
    this.onEvent = options.onEvent;

    for (const id of Object.keys(this.manifest.assets)) {
      const definition = this.manifest.assets[id];
      if (definition === undefined) continue;
      this.records.set(id, {
        definition,
        state: 'Unloaded',
        refCount: 0,
        lastError: undefined,
        failedStage: undefined,
        memory: {},
        decoded: undefined,
        gpuResource: undefined,
        hasGpuResource: false,
        gpuResourceId: undefined,
        completedStages: { download: false, decode: false, upload: false },
        ownerScopes: new Set<string>(),
        dependencyRefs: [],
        pipeline: undefined,
        history: [],
        lastUsedAt: undefined,
      });
    }
  }

  // -------------------------------------------------------------------------
  // 只读查询
  // -------------------------------------------------------------------------

  getManifest(): NormalizedAssetManifest {
    return this.manifest;
  }

  hasAsset(id: AssetId): boolean {
    return this.records.has(id);
  }

  listAssetIds(): readonly AssetId[] {
    return Object.freeze([...this.records.keys()]);
  }

  getState(id: AssetId): AssetState {
    return this.requireRecord(id).state;
  }

  getRefCount(id: AssetId): number {
    return this.requireRecord(id).refCount;
  }

  getStateHistory(id: AssetId): readonly AssetStateChangeRecord[] {
    return this.requireRecord(id).history.map((entry) => ({ ...entry }));
  }

  getAssetInfo(id: AssetId): AssetInfoSnapshot {
    const record = this.requireRecord(id);
    const memory: {
      download?: MemoryStat;
      decode?: MemoryStat;
      gpu?: MemoryStat;
    } = {};
    if (record.memory.download !== undefined) memory.download = record.memory.download;
    if (record.memory.decode !== undefined) memory.decode = record.memory.decode;
    if (record.memory.gpu !== undefined) memory.gpu = record.memory.gpu;
    const lastError: AssetInfoSnapshot['lastError'] =
      record.lastError === undefined
        ? undefined
        : {
            code: record.lastError.code,
            message: record.lastError.message,
            ...(record.lastError.details === undefined
              ? {}
              : { details: record.lastError.details }),
            ...(record.lastError.hint === undefined ? {} : { hint: record.lastError.hint }),
          };
    return Object.freeze({
      id: record.definition.id,
      type: record.definition.type,
      category: record.definition.category,
      dependencies: [...record.definition.dependencies],
      state: record.state,
      refCount: record.refCount,
      ownerScopes: [...record.ownerScopes].sort(),
      failedStage: record.failedStage,
      lastError,
      memory: Object.freeze(memory) as AssetMemorySnapshot,
      gpuResourceId: record.gpuResourceId,
      lastUsedAt: record.lastUsedAt,
    });
  }

  getPressure(): MemoryPressure {
    return this.pressure;
  }

  getScopeList(): readonly string[] {
    return Object.freeze([...this.scopes.keys()]);
  }

  hasScope(scope: string): boolean {
    return this.scopes.has(scope);
  }

  getLoadStats(): AssetLoadStats {
    const stats = this.loadStats;
    return Object.freeze({
      loadsStarted: stats.loadsStarted,
      loadsSucceeded: stats.loadsSucceeded,
      loadsFailed: stats.loadsFailed,
      loadsCancelled: stats.loadsCancelled,
      retries: stats.retries,
      stageAttempts: Object.freeze({ ...stats.stageAttempts }),
      stageFailures: Object.freeze({ ...stats.stageFailures }),
      stageDurationMs: Object.freeze({ ...stats.stageDurationMs }),
      evictions: stats.evictions,
      preloadsAccepted: stats.preloadsAccepted,
      preloadsRejected: stats.preloadsRejected,
      preloadsCancelled: stats.preloadsCancelled,
      eventCallbackErrors: stats.eventCallbackErrors,
      uploaderErrors: stats.uploaderErrors,
      lastCallbackError: stats.lastCallbackError,
      lastUploaderError: stats.lastUploaderError,
    });
  }

  getUnreleasedHandles(): readonly UnreleasedHandleInfo[] {
    const result: UnreleasedHandleInfo[] = [];
    for (const handle of this.liveHandles.values()) {
      const record = handle.handleRecord;
      result.push(
        Object.freeze({
          handleId: record.handleId,
          assetId: record.assetId,
          scope: record.scope,
          ownedRefs: record.ownedRefs,
          acquiredAt: record.acquiredAt,
        }),
      );
    }
    return Object.freeze(result);
  }

  getGpuResources(): GpuResourceTable {
    return this.gpuResources;
  }

  getGpuLeaks(): readonly GpuResourceEntry[] {
    return this.gpuResources.getLeaks();
  }

  getGpuStats(): GpuResourceTableStats {
    return this.gpuResources.stats();
  }

  getMemoryStats(): MemoryStats {
    const categoryAccs: Record<MemoryCategory, ReturnType<typeof createStatBucketAccumulator>> = {
      textures: createStatBucketAccumulator(),
      audio: createStatBucketAccumulator(),
      geometry: createStatBucketAccumulator(),
      wasm: createStatBucketAccumulator(),
      cache: createStatBucketAccumulator(),
    };
    const totalAcc = createStatBucketAccumulator();
    const stageAccs: Record<'download' | 'decode' | 'gpu', ReturnType<typeof createStatBucketAccumulator>> = {
      download: createStatBucketAccumulator(),
      decode: createStatBucketAccumulator(),
      gpu: createStatBucketAccumulator(),
    };
    let residentAssets = 0;

    for (const record of this.records.values()) {
      if (record.state === 'Unloaded' || record.state === 'Released') continue;
      residentAssets += 1;
      const bucket: MemoryCategory = record.state === 'Idle' ? 'cache' : record.definition.category;
      const catAcc = categoryAccs[bucket];
      const decodeStat = record.memory.decode;
      const gpuStat = record.memory.gpu;
      if (decodeStat === undefined && gpuStat === undefined) {
        addUnknownToAccumulator(catAcc);
        addUnknownToAccumulator(totalAcc);
      } else {
        if (decodeStat !== undefined) {
          addStatToAccumulator(catAcc, decodeStat);
          addStatToAccumulator(totalAcc, decodeStat);
        }
        if (gpuStat !== undefined) {
          addStatToAccumulator(catAcc, gpuStat);
          addStatToAccumulator(totalAcc, gpuStat);
        }
      }

      const downloadStat = record.memory.download;
      if (downloadStat !== undefined) addStatToAccumulator(stageAccs.download, downloadStat);
      else if (record.completedStages.download) addUnknownToAccumulator(stageAccs.download);

      if (decodeStat !== undefined) addStatToAccumulator(stageAccs.decode, decodeStat);
      else if (record.completedStages.decode) addUnknownToAccumulator(stageAccs.decode);

      if (gpuStat !== undefined) addStatToAccumulator(stageAccs.gpu, gpuStat);
      else if (record.completedStages.upload) addUnknownToAccumulator(stageAccs.gpu);
    }

    const categories: Record<MemoryCategory, ReturnType<typeof finalizeStatBucket>> = {
      textures: finalizeStatBucket(categoryAccs.textures),
      audio: finalizeStatBucket(categoryAccs.audio),
      geometry: finalizeStatBucket(categoryAccs.geometry),
      wasm: finalizeStatBucket(categoryAccs.wasm),
      cache: finalizeStatBucket(categoryAccs.cache),
    };
    return Object.freeze({
      categories: Object.freeze(categories),
      stages: Object.freeze({
        download: finalizeStatBucket(stageAccs.download),
        decode: finalizeStatBucket(stageAccs.decode),
        gpu: finalizeStatBucket(stageAccs.gpu),
      }),
      total: finalizeStatBucket(totalAcc),
      budget: Object.freeze({
        total: this.budget.total,
        categories: Object.freeze({ ...this.budget.categories }),
      }),
      pressure: this.pressure,
      preloadReservedBytes: this.preloadReservedBytes,
      idleEntries: this.lru.size,
      residentAssets,
    });
  }

  getStats(): AssetManagerStats {
    const stateCounts: Record<AssetState, number> = {
      Unloaded: 0,
      Queued: 0,
      Loading: 0,
      Decoded: 0,
      GpuReady: 0,
      InUse: 0,
      Idle: 0,
      Released: 0,
    };
    let pendingPipelines = 0;
    for (const record of this.records.values()) {
      stateCounts[record.state] += 1;
      if (record.pipeline !== undefined) pendingPipelines += 1;
    }
    return Object.freeze({
      disposed: this.disposed,
      pendingPipelines,
      stateCounts: Object.freeze(stateCounts),
      memory: this.getMemoryStats(),
      load: this.getLoadStats(),
      gpu: this.gpuResources.stats(),
      unreleasedHandles: this.getUnreleasedHandles(),
      scopes: this.getScopeList(),
      pressure: this.pressure,
    });
  }

  /** 仅做预算评估，不修改状态/不发起加载。 */
  canPreload(idsInput: AssetId | readonly AssetId[]): PreloadBudgetCheck {
    if (this.disposed) throw managerDisposedError();
    const ids = this.normalizeIdList(idsInput);
    const plan = this.computePreloadPlan(ids);
    return this.buildPreloadCheck(ids, plan);
  }

  // -------------------------------------------------------------------------
  // 加载 / 预加载 / Scope
  // -------------------------------------------------------------------------

  async load(id: AssetId, options: LoadOptions = {}): Promise<AssetHandle> {
    if (this.disposed) throw managerDisposedError();
    if (typeof id !== 'string' || id.length === 0) {
      throw invalidArgument('load(id) requires a non-empty asset id string', {
        details: { id },
        hint: '传入 manifest.assets 中注册的资源 ID',
      });
    }
    this.validateLoadOptions(options);    const record = this.requireRecord(id);
    const signal = options.signal;
    const priority = options.priority ?? 0;
    const scope = options.scope;

    if (isSignalAborted(signal)) {
      throw createCancelledError(id, { cause: signal?.reason });
    }

    // 命中常驻资源（InUse / Idle 且无流水线）
    if (record.pipeline === undefined && (record.state === 'InUse' || record.state === 'Idle')) {
      if (record.state === 'Idle') {
        this.lru.remove(id);
        record.lastUsedAt = this.clock();
        record.refCount += 1;
        this.transition(record, 'InUse', 'cache-hit');
      } else {
        record.refCount += 1;
      }
      return this.createHandle(record, scope);
    }

    // 已有 in-flight 流水线：合并等待（去重），增加引用
    if (record.pipeline !== undefined) {
      record.refCount += 1;
      return this.joinLoadPipeline(record.pipeline, id, priority, scope, signal);
    }

    if (record.state !== 'Unloaded' && record.state !== 'Released') {
      throw invalidState(`Asset "${id}" cannot start loading from state ${record.state}`, {
        details: { assetId: id, state: record.state },
        hint: '这是内部状态异常；请报告状态历史以定位问题',
      });
    }

    // 前台加载预算准入（可能先淘汰 Idle LRU 以腾出 total 空间；失败前不修改状态）
    const reservation = this.admitForegroundRequest(record);
    record.refCount += 1;
    this.resetLoadRecord(record);
    const pipeline = this.createPipeline(record, 'load', reservation);
    this.transition(record, 'Queued', 'load-request');
    const promise = this.joinLoadPipeline(pipeline, id, priority, scope, signal);
    void this.runPipeline(pipeline);
    return promise;
  }

  async preload(idsInput: AssetId | readonly AssetId[], options: PreloadOptions = {}): Promise<void> {
    if (this.disposed) throw managerDisposedError();
    this.validatePreloadOptions(options);
    let ids: AssetId[];
    try {
      ids = this.normalizeIdList(idsInput);
      for (const id of ids) this.requireRecord(id);
    } catch (error) {
      const engineError = isEngineError(error)
        ? error
        : invalidArgument(
            error instanceof Error ? error.message : String(error),
            {
              details: { operation: 'preload' },
              hint: '检查 preload 传入的资源 ID 列表',
            },
          );
      const rejectedIds: AssetId[] =
        typeof idsInput === 'string'
          ? [idsInput]
          : Array.isArray(idsInput)
            ? idsInput.filter((value): value is AssetId => typeof value === 'string')
            : [];
      this.emitPreloadRejected(rejectedIds, 'invalid', engineError);
      throw error;
    }
    if (ids.length === 0) return;

    const signal = options.signal;
    const priority = options.priority ?? 0;
    const scope = options.scope;

    if (isSignalAborted(signal)) {
      const error = createCancelledError(undefined, {
        cause: signal?.reason,
        details: { ids, scope: scope ?? null, operation: 'preload' },
        message: 'Asset preload cancelled before start',
      });
      this.loadStats.preloadsCancelled += 1;
      this.emitPreloadRejected(ids, 'cancelled', error);
      throw error;
    }

    const plan = this.computePreloadPlan(ids);
    if (!plan.hasWork) {
      if (scope !== undefined) {
        for (const id of plan.closure) this.tagAssetScope(id, scope);
      }
      return;
    }

    const check = this.buildPreloadCheck(ids, plan);
    if (!check.allowed) {
      const error = this.buildPreloadError(ids, check);
      this.loadStats.preloadsRejected += 1;
      this.emitPreloadRejected(ids, check.reason === 'pressure' ? 'pressure' : 'budget', error);
      throw error;
    }

    this.preloadReservedBytes += plan.required;
    this.loadStats.preloadsAccepted += 1;
    const callWaiters: VoidWaiter[] = [];
    const promises: Promise<void>[] = [];

    try {
      for (const id of ids) {
        const record = this.requireRecord(id);
        if (record.pipeline === undefined && (record.state === 'InUse' || record.state === 'Idle')) {
          continue;
        }
        if (record.pipeline !== undefined) {
          promises.push(this.joinPreloadPipeline(record.pipeline, id, priority, signal, callWaiters));
          continue;
        }
        if (record.state !== 'Unloaded' && record.state !== 'Released') {
          throw invalidState(`Asset "${id}" cannot be preloaded from state ${record.state}`, {
            details: { assetId: id, state: record.state },
            hint: '这是内部状态异常；请报告状态历史以定位问题',
          });
        }
        this.resetLoadRecord(record);
        const pipeline = this.createPipeline(record, 'preload', undefined);
        this.transition(record, 'Queued', 'preload-request');
        promises.push(this.joinPreloadPipeline(pipeline, id, priority, signal, callWaiters));
        void this.runPipeline(pipeline);
      }
      await Promise.all(promises);
      if (scope !== undefined) {
        for (const id of plan.closure) this.tagAssetScope(id, scope);
      }
    } catch (error) {
      for (const waiter of callWaiters) {
        if (!waiter.settled) this.cancelWaiter(waiter, signal?.reason, { emitEvent: false });
      }
      if (isAssetCancelledError(error)) this.loadStats.preloadsCancelled += 1;
      throw error;
    } finally {
      this.preloadReservedBytes = Math.max(0, this.preloadReservedBytes - plan.required);
    }
  }

  preloadGroup(scope: string, ids: readonly AssetId[], options: LoadGroupOptions = {}): Promise<void> {
    this.validateScope(scope);
    this.validateLoadGroupOptions(options);
    return this.preload(ids, {
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(options.priority === undefined ? {} : { priority: options.priority }),
      scope,
    });
  }

  async loadGroup(
    scope: string,
    ids: readonly AssetId[],
    options: LoadGroupOptions = {},
  ): Promise<AssetGroup> {
    if (this.disposed) throw managerDisposedError();
    this.validateScope(scope);
    this.validateLoadGroupOptions(options);
    const uniqueIds = this.normalizeIdList(ids);
    for (const id of uniqueIds) this.requireRecord(id);
    if (uniqueIds.length === 0) {
      return new AssetGroupImpl(scope, [], []);
    }
    const signal = options.signal;
    if (isSignalAborted(signal)) {
      throw createCancelledError(undefined, {
        cause: signal?.reason,
        details: { ids: uniqueIds, scope, operation: 'loadGroup' },
      });
    }
    const priority = options.priority ?? 0;
    const groupController = createCancellationController();
    let firstError: unknown;
    let onUserAbort: (() => void) | undefined;
    if (signal !== undefined) {
      if (typeof signal.addEventListener === 'function') {
        const listener = (): void => {
          if (firstError === undefined) firstError = createCancelledError(undefined, { cause: signal.reason, details: { scope } });
          groupController.abort(signal.reason);
        };
        signal.addEventListener('abort', listener, { once: true });
        onUserAbort = () => signal.removeEventListener?.('abort', listener);
      }
    }

    const results: (AssetHandle | undefined)[] = uniqueIds.map(() => undefined);
    try {
      const settled = await Promise.allSettled(
        uniqueIds.map(async (id, index) => {
          try {
            const handle = await this.load(id, {
              priority,
              scope,
              signal: groupController.signal,
            });
            results[index] = handle;
            return handle;
          } catch (error) {
            if (firstError === undefined) firstError = error;
            groupController.abort(error);
            throw error;
          }
        }),
      );
      onUserAbort?.();
      onUserAbort = undefined;
      if (firstError !== undefined) {
        for (const handle of results) {
          if (handle !== undefined) handle.release();
        }
        throw firstError;
      }
      const handles: AssetHandle[] = [];
      for (const entry of settled) {
        if (entry.status === 'fulfilled') handles.push(entry.value);
      }
      return new AssetGroupImpl(scope, uniqueIds, handles);
    } catch (error) {
      onUserAbort?.();
      for (const handle of results) {
        if (handle !== undefined && !handle.released) handle.release();
      }
      throw error;
    }
  }

  /** 幂等：释放该 scope 下所有仍存活的句柄，并清除 scope 标签；返回本次释放的句柄数。 */
  releaseScope(scope: string): number {
    this.validateScope(scope);
    if (this.disposed) return 0;
    const scopeRecord = this.scopes.get(scope);
    if (scopeRecord === undefined) return 0;
    let released = 0;
    for (const handle of [...scopeRecord.handles]) {
      if (handle.handleRecord.released) continue;
      handle.release();
      released += 1;
    }
    for (const assetId of scopeRecord.taggedAssets) {
      this.records.get(assetId)?.ownerScopes.delete(scope);
    }
    for (const assetId of scopeRecord.handleCounts.keys()) {
      this.records.get(assetId)?.ownerScopes.delete(scope);
    }
    this.scopes.delete(scope);
    return released;
  }

  /** 释放一个由本管理器创建的句柄；未知/外部句柄抛 NOT_FOUND；已释放返回 false（幂等）。 */
  release(handle: AssetHandle): boolean {
    if (!(handle instanceof AssetHandleImpl) || handle.token !== this.managerToken) {
      throw new EngineError(
        'NOT_FOUND',
        'Asset handle does not belong to this AssetManager',
        {
          details: { assetId: handle.id, handleId: handle.handleId },
          hint: '只释放由同一个 AssetManager.load() 返回的句柄；其他管理器的句柄请调用其自身的 release()',
        },
      );
    }
    return this.handleRelease(handle);
  }

  // -------------------------------------------------------------------------
  // 淘汰 / 压力 / 销毁
  // -------------------------------------------------------------------------

  /** 显式淘汰一个 Idle 资源（Idle → Released）。非 Idle 抛 INVALID_STATE；未知 id 抛 NOT_FOUND。 */
  evict(id: AssetId): void {
    if (this.disposed) throw managerDisposedError();
    const record = this.requireRecord(id);
    if (record.state !== 'Idle') {
      throw invalidState(`Asset "${id}" can only be evicted from Idle (current state: ${record.state})`, {
        details: { assetId: id, state: record.state },
        hint: '先释放全部句柄（引用计数归零进入 Idle），再显式 evict；InUse 资源不可强制释放',
      });
    }
    this.evictIdleAsset(id, 'explicit');
    this.enforceCacheLimits();
    this.emitBudgetExceededIfNeeded(id);
  }

  setPressure(pressure: MemoryPressure): void {
    if (this.disposed) throw managerDisposedError();
    this.assertPressureValue(pressure);
    if (this.pressure === pressure) return;
    const from = this.pressure;
    this.pressure = pressure;
    this.emit({
      type: 'pressure-change',
      from,
      to: pressure,
      timestampMs: this.clock(),
    });
    this.enforceCacheLimits();
  }

  /** 释放全部资源/句柄、拒绝后续操作、清理队列/LRU；幂等。 */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const disposedError = managerDisposedError();

    const pipelines: Pipeline[] = [];
    for (const record of this.records.values()) {
      if (record.pipeline !== undefined) pipelines.push(record.pipeline);
    }
    for (const pipeline of pipelines) {
      if (pipeline.terminal) continue;
      pipeline.terminal = true;
      pipeline.cancelled = true;
      pipeline.cancelController.abort(disposedError);
      if (pipeline.queued) {
        this.removeQueueEntry(pipeline);
        pipeline.queued = false;
      }
      const rejectSlot = pipeline.slotReject;
      pipeline.slotResolve = undefined;
      pipeline.slotReject = undefined;
      if (rejectSlot !== undefined) rejectSlot(disposedError);
      for (const waiter of [...pipeline.dependencyWaiters.values()]) {
        if (waiter.settled) continue;
        waiter.settled = true;
        waiter.cancelled = true;
        waiter.signalCleanup?.();
        waiter.signalCleanup = undefined;
        waiter.pipeline.waiters.delete(waiter);
        waiter.reject(disposedError);
      }
      pipeline.dependencyWaiters.clear();
      pipeline.heldDependencyIds = [];
      for (const waiter of [...pipeline.waiters]) {
        if (waiter.settled) continue;
        waiter.settled = true;
        waiter.signalCleanup?.();
        waiter.signalCleanup = undefined;
        waiter.reject(disposedError);
      }
      pipeline.waiters.clear();
      pipeline.stage = 'done';
      this.releaseForegroundReservation(pipeline);
      this.releaseSlot(pipeline);
      pipeline.record.pipeline = undefined;
    }
    this.queue.length = 0;
    this.activeLoads = 0;
    this.pumpScheduled = false;

    for (const record of this.records.values()) {
      this.cleanupRecordResources(record);
      record.dependencyRefs = [];
      record.refCount = 0;
      record.pipeline = undefined;
      if (record.state === 'Idle') this.lru.remove(record.definition.id);
      if (record.state !== 'Unloaded' && record.state !== 'Released') {
        this.transition(record, 'Released', 'dispose', true);
      }
    }
    this.lru.clear();

    for (const handle of this.liveHandles.values()) {
      handle.handleRecord.released = true;
      handle.handleRecord.ownedRefs = 0;
    }
    this.liveHandles.clear();
    for (const record of this.records.values()) record.ownerScopes.clear();
    this.scopes.clear();

    for (const category of MEMORY_CATEGORIES) this.foregroundReserved[category] = 0;
    this.foregroundReservedTotal = 0;
    this.preloadReservedBytes = 0;

    if (this.uploader.dispose !== undefined) {
      try {
        this.uploader.dispose();
      } catch (error) {
        this.recordUploaderError('', error, false);
      }
    }
    if (this.ownsGpuTable) {
      this.gpuResources.clear();
    }
  }

  // -------------------------------------------------------------------------
  // 句柄内部操作
  // -------------------------------------------------------------------------

  /** @internal */
  handleAddRef(handle: AssetHandleImpl): void {
    if (handle.token !== this.managerToken) {
      throw assetNotFound(handle.id);
    }
    if (this.disposed) throw managerDisposedError();
    if (handle.handleRecord.released) {
      throw invalidState(`Asset handle "${handle.handleId}" has already been released`, {
        details: { handleId: handle.handleId, assetId: handle.id },
        hint: '已释放句柄不能 addRef；请重新调用 load() 获取新句柄',
      });
    }
    const record = this.requireRecord(handle.id);
    if (record.state !== 'InUse') {
      throw invalidState(
        `Cannot addRef asset "${handle.id}" while it is ${record.state}`,
        {
          details: { assetId: handle.id, state: record.state, handleId: handle.handleId },
          hint: '只有 InUse 状态的资源句柄可以 addRef',
        },
      );
    }
    record.refCount += 1;
    handle.handleRecord.ownedRefs += 1;
  }

  /** @internal */
  handleRelease(handle: AssetHandleImpl): boolean {
    if (handle.token !== this.managerToken) {
      throw assetNotFound(handle.id);
    }
    const handleRecord = handle.handleRecord;
    if (handleRecord.released) return false;
    handleRecord.released = true;
    const refs = handleRecord.ownedRefs;
    handleRecord.ownedRefs = 0;
    this.liveHandles.delete(handleRecord.handleId);

    const scopeName = handleRecord.scope;
    if (scopeName !== undefined) {
      const scopeRecord = this.scopes.get(scopeName);
      if (scopeRecord !== undefined) {
        scopeRecord.handles.delete(handle);
        const remaining = (scopeRecord.handleCounts.get(handleRecord.assetId) ?? 1) - 1;
        if (remaining <= 0) {
          scopeRecord.handleCounts.delete(handleRecord.assetId);
          if (!scopeRecord.taggedAssets.has(handleRecord.assetId)) {
            this.records.get(handleRecord.assetId)?.ownerScopes.delete(scopeName);
          }
        } else {
          scopeRecord.handleCounts.set(handleRecord.assetId, remaining);
        }
        if (scopeRecord.handles.size === 0 && scopeRecord.taggedAssets.size === 0) {
          this.scopes.delete(scopeName);
        }
      }
    }

    if (!this.disposed && refs > 0) {
      const record = this.records.get(handleRecord.assetId);
      if (record !== undefined) {
        for (let i = 0; i < refs; i += 1) this.decrementRef(record, 'handle-release');
      }
    }
    return true;
  }

  // -------------------------------------------------------------------------
  // 流水线：创建、调度、阶段执行
  // -------------------------------------------------------------------------

  private createPipeline(
    record: AssetRecord,
    initiator: 'load' | 'preload',
    reservation: ForegroundReservation | undefined,
  ): Pipeline {
    const pipeline: Pipeline = {
      assetId: record.definition.id,
      record,
      initiator,
      cancelController: createCancellationController(),
      waiters: new Set<Waiter>(),
      heldDependencyIds: [],
      dependencyWaiters: new Map<AssetId, VoidWaiter>(),
      priority: 0,
      queued: false,
      queueSequence: 0,
      activeStage: undefined,
      stageAttemptCount: 0,
      stage: 'deps',
      terminal: false,
      cancelled: false,
      slotGranted: false,
      slotResolve: undefined,
      slotReject: undefined,
      foregroundReservation: undefined,
    };
    if (reservation !== undefined && reservation.amount > 0) {
      pipeline.foregroundReservation = reservation;
      this.foregroundReserved[reservation.category] += reservation.amount;
      this.foregroundReservedTotal += reservation.amount;
    }
    record.pipeline = pipeline;
    this.loadStats.loadsStarted += 1;
    return pipeline;
  }

  private async runPipeline(pipeline: Pipeline): Promise<void> {
    if (pipeline.terminal || pipeline.cancelled) return;
    const record = pipeline.record;
    try {
      // 1. 依赖：等待所有直接依赖就绪（独立依赖可并行；依赖在图上是 DAG）
      pipeline.stage = 'deps';
      const depIds = record.definition.dependencies;
      if (depIds.length > 0) {
        const promises: Promise<void>[] = [];
        for (const depId of depIds) promises.push(this.requestDependency(pipeline, depId));
        await Promise.all(promises);
      }
      if (pipeline.terminal || pipeline.cancelled) return;

      // 2. 进入优先级队列等待并发槽位（Queued → Loading）
      pipeline.stage = 'queue';
      const slotPromise = new Promise<void>((resolve, reject) => {
        pipeline.slotResolve = resolve;
        pipeline.slotReject = reject;
      });
      this.enqueuePipeline(pipeline);
      await slotPromise;
      if (pipeline.terminal || pipeline.cancelled) return;

      // 3. 下载阶段（Loading）
      pipeline.stage = 'download';
      this.transition(record, 'Loading', 'load-start');
      pipeline.activeStage = 'download';
      pipeline.stageAttemptCount = 0;
      let loaded: NormalizedLoadOutput;
      try {
        loaded = await this.runStageWithRetry(pipeline, 'download', (signal, attempt) =>
          this.executeDownload(record, signal, attempt, pipeline.priority),
        );
      } catch (error) {
        if (pipeline.terminal) return;
        this.failPipeline(pipeline, 'download', error);
        return;
      }
      if (pipeline.terminal) return;
      record.memory.download = loaded.downloadStat;
      record.completedStages.download = true;

      // 4. 解码阶段（decode 完成后才进入 Decoded）
      pipeline.stage = 'decode';
      pipeline.activeStage = 'decode';
      pipeline.stageAttemptCount = 0;
      let decoded: DecodedPayload;
      try {
        decoded = await this.runStageWithRetry(pipeline, 'decode', async (signal, attempt) => {
          const context: AssetDecodeContext = {
            assetId: record.definition.id,
            definition: record.definition,
            signal,
            attempt,
          };
          const raw: unknown = await this.decoder.decode(record.definition.id, loaded.data, context);
          return this.validateDecodedPayload(raw);
        });
      } catch (error) {
        if (pipeline.terminal) return;
        this.failPipeline(pipeline, 'decode', error);
        return;
      }
      if (pipeline.terminal) return;
      record.decoded = decoded;
      record.memory.decode = this.resolveDecodeStat(record, decoded);
      record.completedStages.decode = true;
      this.transition(record, 'Decoded', 'decode-complete');

      // 5. 上传阶段（Decoded → GpuReady；无 GPU 资源也走此阶段）
      pipeline.stage = 'upload';
      pipeline.activeStage = 'upload';
      pipeline.stageAttemptCount = 0;
      let upload: GpuUploadResult;
      try {
        upload = await this.runStageWithRetry(pipeline, 'upload', async (signal, attempt) => {
          const raw: unknown = await this.uploader.upload(record.definition.id, decoded, {
            assetId: record.definition.id,
            definition: record.definition,
            signal,
            attempt,
          });
          try {
            return this.validateUploadResult(raw);
          } catch (error) {
            if (isPlainRecord(raw)) {
              const resource = raw.resource;
              if (resource !== undefined && resource !== null) {
                this.safeReleaseUploaderResourceValue(record.definition.id, resource);
              }
            }
            throw error;
          }
        });
      } catch (error) {
        if (pipeline.terminal) return;
        this.failPipeline(pipeline, 'upload', error);
        return;
      }
      if (pipeline.terminal || pipeline.cancelled) {
        this.releaseLateUploadResult(record, upload);
        return;
      }

      const hasResource = upload.resource !== undefined && upload.resource !== null;
      record.memory.gpu = this.resolveGpuStat(record, upload, hasResource);
      record.completedStages.upload = true;
      if (hasResource) {
        const resource = upload.resource;
        record.gpuResource = resource;
        record.hasGpuResource = true;
        const gpuStat = record.memory.gpu;
        record.gpuResourceId = this.gpuResources.register({
          type: upload.gpuResourceType ?? 'asset-upload',
          category: record.definition.category,
          ...(upload.gpuScope === undefined ? {} : { scope: upload.gpuScope }),
          label: upload.label ?? record.definition.id,
          ...(gpuStat === undefined ? {} : { bytes: gpuStat }),
          release: () => {
            this.safeReleaseUploaderResourceValue(record.definition.id, resource);
          },
        });
      }
      this.transition(record, 'GpuReady', 'upload-complete');
      this.completePipeline(pipeline);
    } catch (error) {
      if (pipeline.terminal || pipeline.cancelled) return;
      const stage: AssetLoadStage =
        pipeline.stage === 'deps' ? 'dependency' : (pipeline.activeStage ?? 'download');
      this.failPipeline(pipeline, stage, error);
    } finally {
      this.releaseSlot(pipeline);
    }
  }

  private completePipeline(pipeline: Pipeline): void {
    const record = pipeline.record;
    if (pipeline.terminal) return;
    pipeline.terminal = true;
    pipeline.stage = 'done';
    record.pipeline = undefined;
    this.releaseForegroundReservation(pipeline);

    record.dependencyRefs = [...pipeline.heldDependencyIds];
    pipeline.heldDependencyIds = [];
    pipeline.dependencyWaiters.clear();

    if (record.refCount > 0) {
      this.transition(record, 'InUse', 'load-complete');
    } else {
      record.lastUsedAt = this.clock();
      this.lru.insertOrTouch(record.definition.id, this.recordAccountedBytes(record), record.lastUsedAt);
      this.transition(record, 'Idle', 'preload-complete');
    }

    const waiters = [...pipeline.waiters];
    pipeline.waiters.clear();
    for (const waiter of waiters) {
      if (waiter.settled) continue;
      waiter.settled = true;
      waiter.signalCleanup?.();
      waiter.signalCleanup = undefined;
      if (waiter.kind === 'load') {
        const handle = this.createHandle(record, waiter.scope);
        waiter.resolve(handle);
      } else {
        waiter.resolve();
      }
    }
    this.loadStats.loadsSucceeded += 1;
    this.releaseSlot(pipeline);
    this.enforceCacheLimits();
    this.emitBudgetExceededIfNeeded(record.definition.id);
  }

  private failPipeline(pipeline: Pipeline, stage: AssetLoadStage, error: unknown): void {
    if (pipeline.terminal) return;
    pipeline.terminal = true;
    pipeline.cancelled = false;
    const record = pipeline.record;
    pipeline.cancelController.abort(error);
    if (pipeline.queued) {
      this.removeQueueEntry(pipeline);
      pipeline.queued = false;
    }
    const rejectSlot = pipeline.slotReject;
    pipeline.slotResolve = undefined;
    pipeline.slotReject = undefined;
    if (rejectSlot !== undefined) rejectSlot(error);
    this.releaseSlot(pipeline);

    for (const waiter of [...pipeline.dependencyWaiters.values()]) {
      this.detachDependencyWaiter(waiter, error, false);
    }
    pipeline.dependencyWaiters.clear();

    const attempts = Math.max(1, pipeline.stageAttemptCount);
    if (stage === 'dependency') this.loadStats.stageFailures.dependency += 1;
    const wrapped = wrapStageFailure(record.definition.id, stage, error, attempts);

    this.cleanupRecordResources(record);
    this.releaseForegroundReservation(pipeline);
    record.refCount = 0;
    record.lastError = wrapped;
    record.failedStage = stage;
    pipeline.stage = 'done';
    record.pipeline = undefined;

    if (record.state !== 'Unloaded' && record.state !== 'Released') {
      this.transition(record, 'Released', 'failure');
    }

    const waiters = [...pipeline.waiters];
    pipeline.waiters.clear();
    for (const waiter of waiters) {
      if (waiter.settled) continue;
      waiter.settled = true;
      waiter.signalCleanup?.();
      waiter.signalCleanup = undefined;
      waiter.reject(wrapped);
    }
    this.releasePipelineHeldDependencies(pipeline);
    this.loadStats.loadsFailed += 1;
    this.emit({
      type: 'load-failed',
      assetId: record.definition.id,
      stage,
      error: wrapped,
      attempts,
      timestampMs: this.clock(),
    });
    this.enforceCacheLimits();
    this.emitBudgetExceededIfNeeded(record.definition.id);
  }

  private cancelPipeline(pipeline: Pipeline, error: EngineError): void {
    if (pipeline.terminal) return;
    pipeline.terminal = true;
    pipeline.cancelled = true;
    const record = pipeline.record;
    pipeline.cancelController.abort(error);
    if (pipeline.queued) {
      this.removeQueueEntry(pipeline);
      pipeline.queued = false;
    }
    const rejectSlot = pipeline.slotReject;
    pipeline.slotResolve = undefined;
    pipeline.slotReject = undefined;
    if (rejectSlot !== undefined) rejectSlot(error);
    this.releaseSlot(pipeline);

    for (const waiter of [...pipeline.dependencyWaiters.values()]) {
      this.detachDependencyWaiter(waiter, error, false);
    }
    pipeline.dependencyWaiters.clear();

    this.cleanupRecordResources(record);
    record.refCount = 0;
    record.lastError = error;
    record.failedStage = undefined;
    pipeline.stage = 'done';
    record.pipeline = undefined;

    if (record.state === 'Queued') {
      this.transition(record, 'Unloaded', 'cancel');
    } else if (record.state !== 'Unloaded' && record.state !== 'Released') {
      this.transition(record, 'Released', 'cancel');
    }
    this.releasePipelineHeldDependencies(pipeline);
    this.releaseForegroundReservation(pipeline);
    this.loadStats.loadsCancelled += 1;
  }

  private async runStageWithRetry<T>(
    pipeline: Pipeline,
    stage: 'download' | 'decode' | 'upload',
    execute: (signal: CancellationSignal, attempt: number) => Promise<T>,
  ): Promise<T> {
    const retry = this.retry;
    const signal = pipeline.cancelController.signal;
    for (let attempt = 1; attempt <= retry.maxAttempts; attempt += 1) {
      if (pipeline.terminal || pipeline.cancelled) {
        throw createCancelledError(pipeline.assetId, { cause: signal.reason });
      }
      pipeline.stageAttemptCount = attempt;
      this.loadStats.stageAttempts[stage] += 1;
      const started = this.clock();
      try {
        const value = await execute(signal, attempt);
        this.loadStats.stageDurationMs[stage] += Math.max(0, this.clock() - started);
        return value;
      } catch (error) {
        this.loadStats.stageDurationMs[stage] += Math.max(0, this.clock() - started);
        if (pipeline.terminal || pipeline.cancelled) throw error;
        this.loadStats.stageFailures[stage] += 1;
        if (attempt >= retry.maxAttempts) throw error;
        const delayMs = Math.min(retry.maxDelayMs, retry.baseDelayMs * 2 ** (attempt - 1));
        this.loadStats.retries += 1;
        this.emit({
          type: 'load-retry',
          assetId: pipeline.assetId,
          stage,
          attempt,
          delayMs,
          timestampMs: this.clock(),
        });
        try {
          await retry.sleep(delayMs, signal);
        } catch (sleepError) {
          if (pipeline.terminal || pipeline.cancelled) throw sleepError;
          throw sleepError;
        }
        if (pipeline.terminal || pipeline.cancelled) {
          throw createCancelledError(pipeline.assetId, { cause: signal.reason });
        }
      }
    }
    throw invalidState(`Retry loop exited unexpectedly for asset "${pipeline.assetId}"`, {
      details: { assetId: pipeline.assetId, stage, maxAttempts: retry.maxAttempts },
      hint: '内部错误；请报告 maxAttempts 配置',
    });
  }

  private async executeDownload(
    record: AssetRecord,
    signal: CancellationSignal,
    attempt: number,
    priority: number,
  ): Promise<NormalizedLoadOutput> {
    const context: AssetLoadContext = {
      assetId: record.definition.id,
      definition: record.definition,
      signal,
      attempt,
      priority,
    };
    const raw: AssetLoaderResult = await this.loader.load(record.definition.id, context);
    return this.normalizeLoaderResult(record, raw);
  }

  private normalizeLoaderResult(
    record: AssetRecord,
    raw: unknown,
  ): NormalizedLoadOutput {
    if (raw instanceof ArrayBuffer) {
      return { data: raw, downloadStat: measuredStat(raw.byteLength) };
    }
    if (raw instanceof Uint8Array) {
      return { data: raw, downloadStat: measuredStat(raw.byteLength) };
    }
    if (!isPlainRecord(raw) || !('data' in raw)) {
      throw invalidArgument(
        `loader for asset "${record.definition.id}" must return AssetLoadResult | ArrayBuffer | Uint8Array`,
        {
          details: { assetId: record.definition.id },
          hint: '返回 { data, bytes? }、ArrayBuffer 或 Uint8Array',
        },
      );
    }
    const bytes = this.optionalByteField(raw.bytes, 'loader bytes', record.definition.id);
    const estimatedBytes = this.optionalByteField(
      raw.estimatedBytes,
      'loader estimatedBytes',
      record.definition.id,
    );
    const confidence = this.optionalConfidence(raw.confidence, 'loader confidence', record.definition.id);
    const data: unknown = raw.data;
    let downloadStat: MemoryStat | undefined;
    if (bytes !== undefined) {
      downloadStat = measuredStat(bytes);
    } else if (data instanceof ArrayBuffer) {
      downloadStat = measuredStat(data.byteLength);
    } else if (data instanceof Uint8Array) {
      downloadStat = measuredStat(data.byteLength);
    } else if (estimatedBytes !== undefined) {
      downloadStat = estimatedStat(estimatedBytes, confidence ?? 'low');
    } else if (record.definition.estimatedBytes?.download !== undefined) {
      downloadStat = estimatedStat(record.definition.estimatedBytes.download, 'low');
    }
    return { data, downloadStat };
  }

  private validateDecodedPayload(raw: unknown): DecodedPayload {
    if (!isPlainRecord(raw) || !('value' in raw)) {
      throw invalidArgument('decoder must return a DecodedPayload object { value, bytes?, estimatedBytes? }', {
        details: {},
        hint: 'decoder.decode 必须返回带 value 字段的对象',
      });
    }
    const bytes = this.optionalByteField(raw.bytes, 'decoder bytes', undefined);
    const estimatedBytes = this.optionalByteField(
      raw.estimatedBytes,
      'decoder estimatedBytes',
      undefined,
    );
    const confidence = this.optionalConfidence(raw.confidence, 'decoder confidence', undefined);
    const value: unknown = raw.value;
    return {
      value,
      ...(bytes === undefined ? {} : { bytes }),
      ...(estimatedBytes === undefined ? {} : { estimatedBytes }),
      ...(confidence === undefined ? {} : { confidence }),
    };
  }

  private validateUploadResult(raw: unknown): GpuUploadResult {
    if (raw === undefined || raw === null) return {};
    if (!isPlainRecord(raw)) {
      throw invalidArgument('uploader must return a GpuUploadResult object', {
        details: {},
        hint: '返回 { resource?, measuredBytes?, estimatedBytes?, ... }',
      });
    }
    const measuredBytes = this.optionalByteField(
      raw.measuredBytes,
      'uploader measuredBytes',
      undefined,
    );
    const estimatedBytes = this.optionalByteField(
      raw.estimatedBytes,
      'uploader estimatedBytes',
      undefined,
    );
    const confidence = this.optionalConfidence(raw.confidence, 'uploader confidence', undefined);
    let gpuResourceType: string | undefined;
    if (raw.gpuResourceType !== undefined) {
      if (
        typeof raw.gpuResourceType !== 'string' ||
        raw.gpuResourceType.trim().length === 0
      ) {
        throw invalidArgument('uploader gpuResourceType must be a non-empty string', {
          details: { gpuResourceType: raw.gpuResourceType },
          hint: 'gpuResourceType 例如 texture / buffer / rendertarget / asset-upload',
        });
      }
      gpuResourceType = raw.gpuResourceType;
    }
    let gpuScope: string | undefined;
    if (raw.gpuScope !== undefined) {
      if (typeof raw.gpuScope !== 'string' || raw.gpuScope.trim().length === 0) {
        throw invalidArgument('uploader gpuScope must be a non-empty string', {
          details: { gpuScope: raw.gpuScope },
          hint: 'gpuScope 用于 GpuResourceTable.releaseScope',
        });
      }
      gpuScope = raw.gpuScope;
    }
    let label: string | undefined;
    if (raw.label !== undefined) {
      if (typeof raw.label !== 'string') {
        throw invalidArgument('uploader label must be a string', {
          details: {},
          hint: 'label 是可选的诊断名称',
        });
      }
      label = raw.label;
    }
    const resource = 'resource' in raw ? raw.resource : undefined;
    return {
      ...(resource === undefined ? {} : { resource }),
      ...(measuredBytes === undefined ? {} : { measuredBytes }),
      ...(estimatedBytes === undefined ? {} : { estimatedBytes }),
      ...(confidence === undefined ? {} : { confidence }),
      ...(gpuResourceType === undefined ? {} : { gpuResourceType }),
      ...(gpuScope === undefined ? {} : { gpuScope }),
      ...(label === undefined ? {} : { label }),
    };
  }

  private resolveDecodeStat(record: AssetRecord, payload: DecodedPayload): MemoryStat | undefined {
    if (payload.bytes !== undefined) return measuredStat(payload.bytes);
    if (payload.estimatedBytes !== undefined) {
      return estimatedStat(payload.estimatedBytes, payload.confidence ?? 'low');
    }
    const estimated = record.definition.estimatedBytes;
    if (estimated?.decode !== undefined) return estimatedStat(estimated.decode, 'low');
    if (estimated?.download !== undefined) return estimatedStat(estimated.download, 'low');
    return undefined;
  }

  private resolveGpuStat(
    record: AssetRecord,
    upload: GpuUploadResult,
    hasResource: boolean,
  ): MemoryStat | undefined {
    if (upload.measuredBytes !== undefined) return measuredStat(upload.measuredBytes);
    if (upload.estimatedBytes !== undefined) {
      return estimatedStat(upload.estimatedBytes, upload.confidence ?? 'low');
    }
    if (hasResource && record.definition.estimatedBytes?.gpu !== undefined) {
      return estimatedStat(record.definition.estimatedBytes.gpu, 'low');
    }
    return undefined;
  }

  private optionalByteField(
    value: unknown,
    field: string,
    assetId: AssetId | undefined,
  ): number | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      throw invalidArgument(`${field} must be a finite non-negative number`, {
        details: { field, value, ...(assetId === undefined ? {} : { assetId }) },
        hint: '字节数必须是非负有限数',
      });
    }
    return value;
  }

  private optionalConfidence(
    value: unknown,
    field: string,
    assetId: AssetId | undefined,
  ): MemoryConfidence | undefined {
    if (value === undefined) return undefined;
    if (value !== 'high' && value !== 'low') {
      throw invalidArgument(`${field} must be "high" or "low"`, {
        details: { field, value, ...(assetId === undefined ? {} : { assetId }) },
        hint: 'confidence 只能是 high 或 low',
      });
    }
    return value;
  }

  // -------------------------------------------------------------------------
  // 依赖引用
  // -------------------------------------------------------------------------

  private requestDependency(parent: Pipeline, depId: AssetId): Promise<void> {
    const depRecord = this.requireRecord(depId);
    const depPipeline = depRecord.pipeline;
    if (depPipeline !== undefined) {
      depRecord.refCount += 1;
      parent.heldDependencyIds.push(depId);
      return this.attachDependencyWaiter(parent, depPipeline, depId);
    }
    if (depRecord.state === 'InUse' || depRecord.state === 'Idle') {
      if (depRecord.state === 'Idle') {
        this.lru.remove(depId);
        depRecord.lastUsedAt = this.clock();
        depRecord.refCount += 1;
        this.transition(depRecord, 'InUse', 'dependency-request');
      } else {
        depRecord.refCount += 1;
      }
      parent.heldDependencyIds.push(depId);
      return Promise.resolve();
    }
    if (depRecord.state !== 'Unloaded' && depRecord.state !== 'Released') {
      return Promise.reject(
        invalidState(`Dependency "${depId}" is in unexpected state ${depRecord.state}`, {
          details: { assetId: depId, state: depRecord.state, dependent: parent.assetId },
          hint: '内部状态异常；请报告状态历史',
        }),
      );
    }
    let reservation: ForegroundReservation | undefined;
    if (parent.initiator === 'load') {
      reservation = this.admitForegroundRequest(depRecord);
    }
    depRecord.refCount += 1;
    this.resetLoadRecord(depRecord);
    const newPipeline = this.createPipeline(depRecord, parent.initiator, reservation);
    this.transition(depRecord, 'Queued', 'dependency-request');
    parent.heldDependencyIds.push(depId);
    const promise = this.attachDependencyWaiter(parent, newPipeline, depId);
    void this.runPipeline(newPipeline);
    return promise;
  }

  private attachDependencyWaiter(
    parent: Pipeline,
    depPipeline: Pipeline,
    depId: AssetId,
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const waiter: VoidWaiter = {
        waiterId: (this.waiterCounter += 1),
        assetId: depId,
        pipeline: depPipeline,
        kind: 'dependency',
        priority: parent.priority,
        settled: false,
        cancelled: false,
        signalCleanup: undefined,
        resolve: () => {
          parent.dependencyWaiters.delete(depId);
          resolve();
        },
        reject: (error: unknown) => {
          parent.dependencyWaiters.delete(depId);
          reject(error);
        },
      };
      parent.dependencyWaiters.set(depId, waiter);
      this.attachWaiter(depPipeline, waiter, undefined);
    });
  }

  private detachDependencyWaiter(
    waiter: VoidWaiter,
    error: unknown,
    emitEvent: boolean,
  ): void {
    if (waiter.settled) return;
    waiter.settled = true;
    waiter.cancelled = true;
    waiter.signalCleanup?.();
    waiter.signalCleanup = undefined;
    const depPipeline = waiter.pipeline;
    depPipeline.waiters.delete(waiter);
    waiter.reject(error);
    if (emitEvent) {
      this.emit({
        type: 'load-cancelled',
        assetId: waiter.assetId,
        waitersCancelled: 1,
        pipelineAborted: depPipeline.waiters.size === 0,
        timestampMs: this.clock(),
      });
    }
    if (depPipeline.waiters.size === 0 && !depPipeline.terminal) {
      this.cancelPipeline(depPipeline, this.asEngineError(error, waiter.assetId));
    }
  }

  private releasePipelineHeldDependencies(pipeline: Pipeline): void {
    const deps = pipeline.heldDependencyIds;
    pipeline.heldDependencyIds = [];
    for (let i = deps.length - 1; i >= 0; i -= 1) {
      const depId = deps[i];
      if (depId === undefined) continue;
      const depRecord = this.records.get(depId);
      if (depRecord !== undefined) this.decrementRef(depRecord, 'dependency-release');
    }
  }

  private releaseRecordDependencyRefs(record: AssetRecord): void {
    const deps = record.dependencyRefs;
    record.dependencyRefs = [];
    for (let i = deps.length - 1; i >= 0; i -= 1) {
      const depId = deps[i];
      if (depId === undefined) continue;
      const depRecord = this.records.get(depId);
      if (depRecord !== undefined) this.decrementRef(depRecord, 'dependency-release');
    }
  }

  // -------------------------------------------------------------------------
  // 等待者与调度队列
  // -------------------------------------------------------------------------

  private joinLoadPipeline(
    pipeline: Pipeline,
    assetId: AssetId,
    priority: number,
    scope: string | undefined,
    signal: CancellationSignal | undefined,
  ): Promise<AssetHandle> {
    return new Promise<AssetHandle>((resolve, reject) => {
      const waiter: LoadWaiter = {
        waiterId: (this.waiterCounter += 1),
        assetId,
        pipeline,
        kind: 'load',
        priority,
        scope,
        settled: false,
        cancelled: false,
        signalCleanup: undefined,
        resolve,
        reject,
      };
      this.attachWaiter(pipeline, waiter, signal);
    });
  }

  private joinPreloadPipeline(
    pipeline: Pipeline,
    assetId: AssetId,
    priority: number,
    signal: CancellationSignal | undefined,
    collector: VoidWaiter[],
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const waiter: VoidWaiter = {
        waiterId: (this.waiterCounter += 1),
        assetId,
        pipeline,
        kind: 'preload',
        priority,
        settled: false,
        cancelled: false,
        signalCleanup: undefined,
        resolve,
        reject,
      };
      collector.push(waiter);
      this.attachWaiter(pipeline, waiter, signal);
    });
  }

  private attachWaiter(
    pipeline: Pipeline,
    waiter: Waiter,
    signal: CancellationSignal | undefined,
  ): void {
    pipeline.waiters.add(waiter);
    if (waiter.priority > pipeline.priority) {
      pipeline.priority = waiter.priority;
      if (pipeline.queued) {
        const entry = this.queue.find((candidate) => candidate.pipeline === pipeline);
        if (entry !== undefined) entry.priority = pipeline.priority;
      }
    }
    if (signal !== undefined) {
      if (signal.aborted === true) {
        this.cancelWaiter(waiter, signal.reason);
        return;
      }
      if (typeof signal.addEventListener === 'function') {
        const listener = (): void => {
          this.cancelWaiter(waiter, signal.reason);
        };
        signal.addEventListener('abort', listener, { once: true });
        waiter.signalCleanup = () => {
          signal.removeEventListener?.('abort', listener);
        };
      }
    }
  }

  private cancelWaiter(
    waiter: Waiter,
    cause: unknown,
    options: { readonly emitEvent?: boolean } = {},
  ): void {
    if (waiter.settled) return;
    waiter.settled = true;
    waiter.cancelled = true;
    waiter.signalCleanup?.();
    waiter.signalCleanup = undefined;
    const pipeline = waiter.pipeline;
    pipeline.waiters.delete(waiter);

    const error = createCancelledError(waiter.assetId, {
      cause,
      ...(waiter.kind === 'dependency' ? { details: { dependency: true } } : {}),
    });
    if (waiter.kind === 'load') {
      const record = this.records.get(waiter.assetId);
      if (record !== undefined && record.refCount > 0) record.refCount -= 1;
    }
    const aborted = pipeline.waiters.size === 0;
    if (waiter.kind !== 'dependency' && options.emitEvent !== false) {
      this.emit({
        type: 'load-cancelled',
        assetId: waiter.assetId,
        waitersCancelled: 1,
        pipelineAborted: aborted,
        timestampMs: this.clock(),
      });
    }
    waiter.reject(error);
    if (aborted) this.cancelPipeline(pipeline, error);
  }

  private enqueuePipeline(pipeline: Pipeline): void {
    this.queueSequence += 1;
    pipeline.queued = true;
    pipeline.queueSequence = this.queueSequence;
    this.queue.push({
      pipeline,
      priority: pipeline.priority,
      sequence: pipeline.queueSequence,
    });
    this.schedulePump();
  }

  private removeQueueEntry(pipeline: Pipeline): void {
    const index = this.queue.findIndex((entry) => entry.pipeline === pipeline);
    if (index >= 0) this.queue.splice(index, 1);
  }

  private schedulePump(): void {
    if (this.pumpScheduled || this.disposed) return;
    this.pumpScheduled = true;
    void Promise.resolve().then(() => {
      this.pumpScheduled = false;
      this.pump();
    });
  }

  private pump(): void {
    if (this.disposed) return;
    while (this.activeLoads < this.maxConcurrentLoads && this.queue.length > 0) {
      // 高优先级先加载；同优先级按入队顺序（FIFO）
      let bestIndex = 0;
      for (let i = 1; i < this.queue.length; i += 1) {
        const candidate = this.queue[i];
        const best = this.queue[bestIndex];
        if (candidate === undefined || best === undefined) continue;
        if (
          candidate.priority > best.priority ||
          (candidate.priority === best.priority && candidate.sequence < best.sequence)
        ) {
          bestIndex = i;
        }
      }
      const [entry] = this.queue.splice(bestIndex, 1);
      if (entry === undefined) break;
      const pipeline = entry.pipeline;
      pipeline.queued = false;
      if (pipeline.terminal || pipeline.cancelled) continue;
      pipeline.slotGranted = true;
      this.activeLoads += 1;
      const resolve = pipeline.slotResolve;
      pipeline.slotResolve = undefined;
      pipeline.slotReject = undefined;
      resolve?.();
    }
  }

  private releaseSlot(pipeline: Pipeline): void {
    if (!pipeline.slotGranted) return;
    pipeline.slotGranted = false;
    this.activeLoads = Math.max(0, this.activeLoads - 1);
    this.schedulePump();
  }

  // -------------------------------------------------------------------------
  // 预算 / 内存 / LRU / 压力
  // -------------------------------------------------------------------------

  private computePreloadPlan(ids: readonly AssetId[]): PreloadPlan {
    const closure = this.graph.transitiveDependencies(ids, { includeRoots: true });
    const newItems: PreloadPlanItem[] = [];
    let required = 0;
    let hasWork = false;
    for (const id of closure) {
      const record = this.requireRecord(id);
      if (record.pipeline !== undefined) {
        hasWork = true;
        continue;
      }
      if (record.state === 'Idle' || record.state === 'InUse') continue;
      hasWork = true;
      if (record.state !== 'Unloaded' && record.state !== 'Released') continue;
      const bytes = estimateResidentBytes(record.definition);
      newItems.push({ id, bytes });
      required += bytes;
    }
    return { closure, newItems, required, hasWork };
  }

  private buildPreloadCheck(ids: readonly AssetId[], plan: PreloadPlan): PreloadBudgetCheck {
    if (!plan.hasWork) {
      return {
        allowed: true,
        required: 0,
        available: this.computePreloadAvailable(),
        pressure: this.pressure,
        reason: 'allowed',
        ids: [...ids],
      };
    }
    const available = this.computePreloadAvailable();
    if (this.pressure === 'critical') {
      return {
        allowed: false,
        required: plan.required,
        available: 0,
        pressure: this.pressure,
        reason: 'pressure',
        ids: [...ids],
      };
    }
    if (plan.required > available) {
      return {
        allowed: false,
        required: plan.required,
        available,
        pressure: this.pressure,
        reason: 'budget',
        ids: [...ids],
      };
    }
    return {
      allowed: true,
      required: plan.required,
      available,
      pressure: this.pressure,
      reason: 'allowed',
      ids: [...ids],
    };
  }

  private computePreloadAvailable(): number {
    if (this.pressure === 'critical') return 0;
    const usage = this.computeCategoryUsage();
    const raw = Math.max(
      0,
      this.budget.categories.cache -
        usage.cache -
        this.preloadReservedBytes -
        this.foregroundReserved.cache,
    );
    if (this.pressure === 'warning') return Math.floor(raw * 0.5);
    return raw;
  }

  private buildPreloadError(ids: readonly AssetId[], check: PreloadBudgetCheck): EngineError {
    if (check.reason === 'pressure') {
      return outOfMemoryError(
        'Preload rejected under critical memory pressure',
        {
          required: check.required,
          available: 0,
          category: 'cache',
          pressure: check.pressure,
          ids: [...ids],
        },
        '内存压力为 critical 时停止非必要加载（预加载）；等待压力恢复或改用正常 load()',
      );
    }
    return outOfMemoryError(
      'Preload exceeds cache memory budget',
      {
        required: check.required,
        available: check.available,
        category: 'cache',
        pressure: check.pressure,
        ids: [...ids],
      },
      '提高 MemoryBudget.categories.cache、减少预加载资源，或降低压力等级；预加载拒绝不会静默降级',
    );
  }

  private admitForegroundRequest(record: AssetRecord): ForegroundReservation | undefined {
    const amount = estimateResidentBytes(record.definition);
    const category = record.definition.category;
    if (amount <= 0) return undefined;
    const limit = this.budget.categories[category];

    if (category === 'cache') {
      while (
        this.computeCategoryUsage().cache + this.foregroundReserved.cache + amount >
        limit
      ) {
        const oldest = this.lru.peekOldest();
        if (oldest === undefined) break;
        this.evictIdleAsset(oldest.assetId, 'cache-budget');
      }
    }
    const usage = this.computeCategoryUsage();
    const availableCategory = Math.max(
      0,
      limit - usage[category] - this.foregroundReserved[category],
    );
    if (amount > availableCategory) {
      throw outOfMemoryError(
        `Memory budget exceeded for category "${category}" while loading asset "${record.definition.id}"`,
        {
          required: amount,
          available: availableCategory,
          category,
          assetId: record.definition.id,
          budget: limit,
          used: usage[category],
          reserved: this.foregroundReserved[category],
        },
        `释放（release）部分 ${category} 资源，或提高 budget.categories.${category}`,
      );
    }

    while (
      this.computeTotalAccounted() + this.foregroundReservedTotal + amount >
      this.budget.total
    ) {
      const oldest = this.lru.peekOldest();
      if (oldest === undefined) break;
      this.evictIdleAsset(oldest.assetId, 'total-budget');
    }
    const totalUsage = this.computeTotalAccounted();
    const availableTotal = Math.max(
      0,
      this.budget.total - totalUsage - this.foregroundReservedTotal,
    );
    if (amount > availableTotal) {
      throw outOfMemoryError(
        `Total memory budget exceeded while loading asset "${record.definition.id}"`,
        {
          required: amount,
          available: availableTotal,
          category: 'total',
          assetCategory: category,
          assetId: record.definition.id,
          budget: this.budget.total,
          used: totalUsage,
          reserved: this.foregroundReservedTotal,
        },
        '释放不再使用的资源，或提高 budget.total / budget.categories（检查可用估算是否准确）',
      );
    }
    return { category, amount };
  }

  private computeCategoryUsage(): Record<MemoryCategory, number> {
    const usage = emptyCategoryBudgets();
    for (const record of this.records.values()) {
      if (record.state === 'Unloaded' || record.state === 'Released') continue;
      const bucket: MemoryCategory =
        record.state === 'Idle' ? 'cache' : record.definition.category;
      usage[bucket] += this.recordAccountedBytes(record);
    }
    return usage;
  }

  private computeTotalAccounted(): number {
    const usage = this.computeCategoryUsage();
    let total = 0;
    for (const category of MEMORY_CATEGORIES) total += usage[category];
    return total;
  }

  private recordAccountedBytes(record: AssetRecord): number {
    return (record.memory.decode?.value ?? 0) + (record.memory.gpu?.value ?? 0);
  }

  private decrementRef(
    record: AssetRecord,
    reason: 'handle-release' | 'dependency-release',
  ): void {
    if (record.refCount <= 0) return;
    record.refCount -= 1;
    if (
      record.refCount === 0 &&
      record.state === 'InUse' &&
      record.pipeline === undefined
    ) {
      const now = this.clock();
      record.lastUsedAt = now;
      this.lru.insertOrTouch(record.definition.id, this.recordAccountedBytes(record), now);
      void reason;
      this.transition(record, 'Idle', 'ref-count-zero');
      this.enforceCacheLimits();
    }
  }

  private evictIdleAsset(id: AssetId, reason: LruEvictReason): boolean {
    const record = this.records.get(id);
    if (record === undefined || record.state !== 'Idle') {
      this.lru.remove(id);
      return false;
    }
    const bytes = this.recordAccountedBytes(record);
    this.lru.remove(id);
    this.cleanupRecordResources(record);
    record.refCount = 0;
    const transitionReason: AssetStateChangeReason =
      reason === 'pressure-warning' || reason === 'pressure-critical' ? 'pressure' : 'evict';
    this.transition(record, 'Released', transitionReason);
    this.loadStats.evictions += 1;
    this.emit({
      type: 'lru-evict',
      assetId: id,
      bytes,
      reason,
      timestampMs: this.clock(),
    });
    this.releaseRecordDependencyRefs(record);
    return true;
  }

  private enforceCacheLimits(): void {
    if (this.enforcingCache) return;
    this.enforcingCache = true;
    try {
      const maxIterations = this.records.size * 4 + 16;
      for (let iteration = 0; iteration < maxIterations; iteration += 1) {
        const entries = this.lru.list();
        if (entries.length === 0) break;
        const idleBytes = this.lru.totalBytes();
        let reason: LruEvictReason | undefined;
        if (this.pressure === 'critical') {
          reason = 'pressure-critical';
        } else if (
          this.pressure === 'warning' &&
          idleBytes > Math.floor(this.budget.categories.cache * 0.5)
        ) {
          reason = 'pressure-warning';
        } else if (entries.length > this.lruOptions.maxEntries) {
          reason = 'max-entries';
        } else if (
          this.lruOptions.maxIdleBytes !== undefined &&
          idleBytes > this.lruOptions.maxIdleBytes
        ) {
          reason = 'max-idle-bytes';
        } else if (idleBytes > this.budget.categories.cache) {
          reason = 'cache-budget';
        } else if (this.computeTotalAccounted() > this.budget.total) {
          reason = 'total-budget';
        }
        if (reason === undefined) break;
        const victim = entries[0];
        if (victim === undefined) break;
        if (!this.evictIdleAsset(victim.assetId, reason)) continue;
      }
    } finally {
      this.enforcingCache = false;
    }
  }

  private emitBudgetExceededIfNeeded(assetId?: AssetId): void {
    const usage = this.computeCategoryUsage();
    for (const category of MEMORY_CATEGORIES) {
      const limit = this.budget.categories[category];
      if (usage[category] > limit) {
        this.emit({
          type: 'budget-exceeded',
          category,
          used: usage[category],
          budget: limit,
          ...(assetId === undefined ? {} : { assetId }),
          timestampMs: this.clock(),
        });
      }
    }
    let total = 0;
    for (const category of MEMORY_CATEGORIES) total += usage[category];
    if (total > this.budget.total) {
      this.emit({
        type: 'budget-exceeded',
        category: 'total',
        used: total,
        budget: this.budget.total,
        ...(assetId === undefined ? {} : { assetId }),
        timestampMs: this.clock(),
      });
    }
  }

  // -------------------------------------------------------------------------
  // 资源清理 / 事件 / 辅助
  // -------------------------------------------------------------------------

  private cleanupRecordResources(record: AssetRecord): void {
    const gpuResourceId = record.gpuResourceId;
    if (gpuResourceId !== undefined) {
      record.gpuResourceId = undefined;
      if (this.gpuResources.isLive(gpuResourceId)) {
        try {
          this.gpuResources.release(gpuResourceId);
        } catch (error) {
          this.recordUploaderError(record.definition.id, error, true);
        }
      }
    } else if (record.hasGpuResource) {
      const resource = record.gpuResource;
      if (resource !== undefined && resource !== null) {
        this.safeReleaseUploaderResourceValue(record.definition.id, resource);
      }
    }
    record.gpuResource = undefined;
    record.hasGpuResource = false;
    record.decoded = undefined;
    record.memory = {};
    record.completedStages = { download: false, decode: false, upload: false };
  }

  private releaseLateUploadResult(record: AssetRecord, upload: GpuUploadResult): void {
    const resource = upload.resource;
    if (resource !== undefined && resource !== null) {
      this.safeReleaseUploaderResourceValue(record.definition.id, resource);
    }
  }

  private safeReleaseUploaderResourceValue(assetId: AssetId, resource: unknown): void {
    try {
      this.uploader.release(assetId, resource);
    } catch (error) {
      this.recordUploaderError(assetId, error, true);
    }
  }

  private recordUploaderError(assetId: AssetId, error: unknown, emitEvent: boolean): void {
    const message = error instanceof Error ? error.message : String(error);
    this.loadStats.uploaderErrors += 1;
    this.loadStats.lastUploaderError = message;
    if (emitEvent) {
      this.emit({
        type: 'uploader-error',
        assetId,
        message,
        timestampMs: this.clock(),
      });
    }
  }

  private resetLoadRecord(record: AssetRecord): void {
    record.lastError = undefined;
    record.failedStage = undefined;
    record.memory = {};
    record.decoded = undefined;
    record.gpuResource = undefined;
    record.hasGpuResource = false;
    record.gpuResourceId = undefined;
    record.completedStages = { download: false, decode: false, upload: false };
    record.dependencyRefs = [];
  }

  private releaseForegroundReservation(pipeline: Pipeline): void {
    const reservation = pipeline.foregroundReservation;
    if (reservation === undefined) return;
    pipeline.foregroundReservation = undefined;
    this.foregroundReserved[reservation.category] = Math.max(
      0,
      this.foregroundReserved[reservation.category] - reservation.amount,
    );
    this.foregroundReservedTotal = Math.max(
      0,
      this.foregroundReservedTotal - reservation.amount,
    );
  }

  private transition(
    record: AssetRecord,
    to: AssetState,
    reason: AssetStateChangeReason,
    force = false,
  ): void {
    const from = record.state;
    if (from === to) return;
    if (force) {
      if (reason !== 'dispose') {
        throw invalidState('Forced state transition is only allowed for dispose()', {
          details: { assetId: record.definition.id, from, to, reason },
          hint: '正常生命周期必须遵守 ASSET_STATE_TRANSITIONS；InUse 只能经 Idle 到 Released',
        });
      }
    } else {
      assertAssetStateTransition(from, to, `asset "${record.definition.id}"`);
    }
    record.state = to;
    const change: AssetStateChangeRecord = {
      from,
      to,
      reason,
      timestampMs: this.clock(),
      refCount: record.refCount,
    };
    record.history.push(change);
    if (record.history.length > this.historyLimit) record.history.shift();
    this.emit({
      type: 'state-change',
      assetId: record.definition.id,
      from: change.from,
      to: change.to,
      reason: change.reason,
      timestampMs: change.timestampMs,
      refCount: change.refCount,
    });
  }

  private emit(event: AssetEvent): void {
    if (event.type === 'state-change') {
      const stateEvent: AssetStateChangeEvent = event;
      if (this.onStateChange !== undefined) {
        const callback = this.onStateChange;
        this.invokeCallback(() => callback(stateEvent));
      }
    }
    if (this.onEvent !== undefined) {
      const callback = this.onEvent;
      this.invokeCallback(() => callback(event));
    }
  }

  private invokeCallback(invoke: () => void): void {
    try {
      invoke();
    } catch (error) {
      this.loadStats.eventCallbackErrors += 1;
      this.loadStats.lastCallbackError = error instanceof Error ? error.message : String(error);
    }
  }

  private emitPreloadRejected(
    ids: readonly AssetId[],
    reason: 'budget' | 'pressure' | 'cancelled' | 'invalid',
    error: EngineError,
  ): void {
    this.emit({
      type: 'preload-rejected',
      ids: [...ids],
      reason,
      error,
      timestampMs: this.clock(),
    });
  }

  private createHandle(record: AssetRecord, scope: string | undefined): AssetHandle {
    this.handleCounter += 1;
    const handleId = `handle-${this.handleCounter}`;
    const handleRecord: HandleRecord = {
      handleId,
      assetId: record.definition.id,
      token: this.managerToken,
      acquiredAt: this.clock(),
      scope: scope ?? undefined,
      ownedRefs: 1,
      released: false,
    };
    const handle = new AssetHandleImpl(this, this.managerToken, handleRecord);
    this.liveHandles.set(handleId, handle);
    if (scope !== undefined) {
      const scopeRecord = this.getOrCreateScope(scope);
      scopeRecord.handles.add(handle);
      scopeRecord.handleCounts.set(
        record.definition.id,
        (scopeRecord.handleCounts.get(record.definition.id) ?? 0) + 1,
      );
      record.ownerScopes.add(scope);
    }
    return handle;
  }

  private getOrCreateScope(scope: string): ScopeRecord {
    let record = this.scopes.get(scope);
    if (record === undefined) {
      record = {
        handles: new Set<AssetHandleImpl>(),
        handleCounts: new Map<AssetId, number>(),
        taggedAssets: new Set<AssetId>(),
      };
      this.scopes.set(scope, record);
    }
    return record;
  }

  private tagAssetScope(assetId: AssetId, scope: string): void {
    const record = this.records.get(assetId);
    if (record === undefined) return;
    const scopeRecord = this.getOrCreateScope(scope);
    scopeRecord.taggedAssets.add(assetId);
    record.ownerScopes.add(scope);
  }

  private requireRecord(id: AssetId): AssetRecord {
    const record = this.records.get(id);
    if (record === undefined) throw assetNotFound(id);
    return record;
  }

  private normalizeIdList(idsInput: AssetId | readonly AssetId[]): AssetId[] {
    const raw: readonly AssetId[] =
      typeof idsInput === 'string' ? [idsInput] : idsInput;
    if (!Array.isArray(raw)) {
      throw invalidArgument('Expected an asset id or an array of asset ids', {
        details: {},
        hint: '传入 "asset/id" 或 ["asset/a", "asset/b"]',
      });
    }
    const seen = new Set<AssetId>();
    const result: AssetId[] = [];
    for (const id of raw) {
      if (typeof id !== 'string' || id.length === 0) {
        throw invalidArgument('Asset ids must be non-empty strings', {
          details: { id },
          hint: '修正 ids 数组中的非字符串或空 ID',
        });
      }
      if (seen.has(id)) continue;
      seen.add(id);
      result.push(id);
    }
    return result;
  }

  private asEngineError(error: unknown, assetId?: AssetId): EngineError {
    if (isEngineError(error)) return error;
    return wrapStageFailure(assetId ?? '', 'dependency', error, 1);
  }

  private assertPressureValue(pressure: unknown): asserts pressure is MemoryPressure {
    if (typeof pressure !== 'string' || !(MEMORY_PRESSURES as readonly string[]).includes(pressure)) {
      throw invalidArgument(`Invalid memory pressure: ${String(pressure)}`, {
        details: { pressure, allowed: [...MEMORY_PRESSURES] },
        hint: 'pressure 只能是 normal / warning / critical',
      });
    }
  }

  private validateScope(scope: unknown): asserts scope is string {
    if (typeof scope !== 'string' || scope.trim().length === 0) {
      throw invalidArgument('scope must be a non-empty string', {
        details: { scope },
        hint: 'scope 是场景/资源组名称（例如 "village"）',
      });
    }
  }

  private validatePriority(priority: unknown): void {
    if (priority !== undefined && (typeof priority !== 'number' || !Number.isFinite(priority))) {
      throw invalidArgument('priority must be a finite number', {
        details: { priority },
        hint: 'priority 数值越大越先加载（默认 0）',
      });
    }
  }

  private validateSignal(signal: unknown): void {
    if (signal === undefined) return;
    if (!isPlainRecord(signal) || typeof signal.aborted !== 'boolean') {
      throw invalidArgument('signal must implement CancellationSignal ({ aborted: boolean, ... })', {
        details: {},
        hint: '传入标准 AbortSignal 或 createCancellationController().signal',
      });
    }
  }

  private validateLoadOptions(options: LoadOptions): void {
    if (!isPlainRecord(options)) {
      throw invalidArgument('load options must be an object', {
        details: {},
        hint: '传入 { signal?, priority?, scope? }',
      });
    }
    this.validatePriority(options.priority);
    this.validateSignal(options.signal);
    if (options.scope !== undefined) this.validateScope(options.scope);
  }

  private validatePreloadOptions(options: PreloadOptions): void {
    if (!isPlainRecord(options)) {
      throw invalidArgument('preload options must be an object', {
        details: {},
        hint: '传入 { signal?, priority?, scope? }',
      });
    }
    this.validatePriority(options.priority);
    this.validateSignal(options.signal);
    if (options.scope !== undefined) this.validateScope(options.scope);
  }

  private validateLoadGroupOptions(options: LoadGroupOptions): void {
    if (!isPlainRecord(options)) {
      throw invalidArgument('loadGroup options must be an object', {
        details: {},
        hint: '传入 { signal?, priority? }',
      });
    }
    this.validatePriority(options.priority);
    this.validateSignal(options.signal);
  }

  private resolveRetry(options: RetryOptions | undefined): ResolvedRetry {
    if (options === undefined) {
      return {
        maxAttempts: DEFAULT_MAX_ATTEMPTS,
        baseDelayMs: DEFAULT_BASE_DELAY_MS,
        maxDelayMs: DEFAULT_MAX_DELAY_MS,
        sleep: defaultRetrySleep,
      };
    }
    if (!isPlainRecord(options)) {
      throw invalidArgument('retry options must be an object', {
        details: {},
        hint: '传入 { maxAttempts?, baseDelayMs?, maxDelayMs?, sleep? }',
      });
    }
    let maxAttempts = DEFAULT_MAX_ATTEMPTS;
    if (options.maxAttempts !== undefined) {
      if (
        typeof options.maxAttempts !== 'number' ||
        !Number.isSafeInteger(options.maxAttempts) ||
        options.maxAttempts < 1
      ) {
        throw invalidArgument('retry.maxAttempts must be a positive integer', {
          details: { maxAttempts: options.maxAttempts },
          hint: 'maxAttempts ≥ 1（默认 3）',
        });
      }
      maxAttempts = options.maxAttempts;
    }
    let baseDelayMs = DEFAULT_BASE_DELAY_MS;
    if (options.baseDelayMs !== undefined) {
      if (
        typeof options.baseDelayMs !== 'number' ||
        !Number.isFinite(options.baseDelayMs) ||
        options.baseDelayMs < 0
      ) {
        throw invalidArgument('retry.baseDelayMs must be a finite non-negative number', {
          details: { baseDelayMs: options.baseDelayMs },
          hint: 'baseDelayMs ≥ 0（默认 100ms）',
        });
      }
      baseDelayMs = options.baseDelayMs;
    }
    let maxDelayMs = DEFAULT_MAX_DELAY_MS;
    if (options.maxDelayMs !== undefined) {
      if (
        typeof options.maxDelayMs !== 'number' ||
        !Number.isFinite(options.maxDelayMs) ||
        options.maxDelayMs < 0
      ) {
        throw invalidArgument('retry.maxDelayMs must be a finite non-negative number', {
          details: { maxDelayMs: options.maxDelayMs },
          hint: 'maxDelayMs ≥ 0（默认 2000ms）',
        });
      }
      maxDelayMs = options.maxDelayMs;
    }
    let sleep: RetrySleep = defaultRetrySleep;
    const rawSleep: unknown = options.sleep;
    if (rawSleep !== undefined) {
      if (typeof rawSleep !== 'function') {
        throw invalidArgument('retry.sleep must be a function', {
          details: {},
          hint: 'sleep(ms, signal?) => Promise<void>',
        });
      }
      sleep = rawSleep as RetrySleep;
    }
    return { maxAttempts, baseDelayMs, maxDelayMs, sleep };
  }
}
