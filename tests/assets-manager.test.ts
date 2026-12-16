/**
 * AssetManager 核心行为测试：八态流水线、并发去重、依赖自动加载与共享、引用计数/Scope、
 * 重试/失败/取消清理、GPU 资源登记与泄漏、dispose、事件与校验。
 */

import { describe, expect, test } from 'bun:test';

import { EngineError, VirtualClock } from '../packages/core/src/index';
import {
  AssetManager,
  GpuResourceTable,
  createCancellationController,
  isAssetCancelledError,
} from '../packages/assets/src/index';
import type {
  AssetDecoder,
  AssetEvent,
  AssetHandle,
  AssetLoader,
  AssetManifest,
  AssetStateChangeEvent,
  AssetUploader,
  CancellationSignal,
  GpuUploadResult,
  MemoryBudgetInput,
  RetrySleep,
} from '../packages/assets/src/index';

async function settle(times = 12): Promise<void> {
  for (let i = 0; i < times; i += 1) await Promise.resolve();
}

async function waitFor(predicate: () => boolean, maxTicks = 200): Promise<void> {
  for (let i = 0; i < maxTicks; i += 1) {
    if (predicate()) return;
    await Promise.resolve();
  }
  throw new Error('waitFor: condition not met');
}

function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  let reject: (reason?: unknown) => void = () => {};
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface HarnessOptions {
  readonly loader?: AssetLoader;
  readonly decoder?: AssetDecoder;
  readonly uploader?: AssetUploader;
  readonly retry?: { maxAttempts?: number; baseDelayMs?: number; maxDelayMs?: number; sleep?: RetrySleep };
  readonly lru?: { maxEntries?: number; maxIdleBytes?: number };
  readonly maxConcurrentLoads?: number;
  readonly budget?: MemoryBudgetInput;
  readonly pressure?: 'normal' | 'warning' | 'critical';
  readonly stateHistoryLimit?: number;
  readonly gpuResources?: GpuResourceTable;
  readonly clock?: () => number;
  readonly onStateChange?: (event: AssetStateChangeEvent) => void;
  readonly onEvent?: (event: AssetEvent) => void;
}

function makeManager(manifest: AssetManifest, options: HarnessOptions = {}) {
  const events: AssetEvent[] = [];
  const stateEvents: AssetStateChangeEvent[] = [];
  const clock = options.clock === undefined ? new VirtualClock(0) : undefined;
  const calls = { load: [] as string[], decode: [] as string[], upload: [] as string[], release: [] as string[] };
  const baseLoader: AssetLoader = options.loader ?? {
    async load(id) {
      return { data: `raw:${id}`, bytes: 100 };
    },
  };
  const baseDecoder: AssetDecoder = options.decoder ?? {
    async decode(id, data) {
      return { value: { id, data }, bytes: 40 };
    },
  };
  const baseUploader: AssetUploader = options.uploader ?? {
    async upload(id, decoded) {
      return {
        resource: { id, decoded },
        measuredBytes: 80,
        gpuResourceType: 'texture',
      };
    },
    release() {},
  };
  const trackedLoader: AssetLoader = {
    async load(id, context) {
      calls.load.push(`${id}#${context.attempt}`);
      return baseLoader.load(id, context);
    },
  };
  const trackedDecoder: AssetDecoder = {
    async decode(id, data, context) {
      calls.decode.push(`${id}#${context.attempt}`);
      return baseDecoder.decode(id, data, context);
    },
  };
  const trackedUploader: AssetUploader = {
    async upload(id, decoded, context) {
      calls.upload.push(`${id}#${context.attempt}`);
      return baseUploader.upload(id, decoded, context);
    },
    release(id, resource) {
      calls.release.push(id);
      baseUploader.release(id, resource);
    },
    ...(baseUploader.dispose === undefined
      ? {}
      : {
          dispose: () => {
            baseUploader.dispose?.();
          },
        }),
  };
  const manager = new AssetManager({
    manifest,
    loader: trackedLoader,
    decoder: trackedDecoder,
    uploader: trackedUploader,
    ...(options.retry === undefined ? {} : { retry: options.retry }),
    ...(options.lru === undefined ? {} : { lru: options.lru }),
    ...(options.maxConcurrentLoads === undefined
      ? {}
      : { maxConcurrentLoads: options.maxConcurrentLoads }),
    ...(options.budget === undefined ? {} : { budget: options.budget }),
    ...(options.pressure === undefined ? {} : { pressure: options.pressure }),
    ...(options.stateHistoryLimit === undefined
      ? {}
      : { stateHistoryLimit: options.stateHistoryLimit }),
    ...(options.gpuResources === undefined ? {} : { gpuResources: options.gpuResources }),
    clock: options.clock ?? (() => clock?.now() ?? 0),
    onEvent: (event) => {
      events.push(event);
      options.onEvent?.(event);
    },
    onStateChange: (event) => {
      stateEvents.push(event);
      options.onStateChange?.(event);
    },
  });
  return { manager, events, stateEvents, calls, clock };
}

const singleTextureManifest: AssetManifest = {
  version: 1,
  assets: {
    tex: { type: 'texture', estimatedBytes: { download: 100, decode: 40, gpu: 80 } },
  },
};

describe('AssetManager：八态完整生命周期', () => {
  test('GPU 资源依次经历 Unloaded→Queued→Loading→Decoded→GpuReady→InUse→Idle→Released 并可重载', async () => {
    const h = makeManager(singleTextureManifest);
    const { manager, events, stateEvents, calls } = h;

    const handle = await manager.load('tex');
    expect(handle.id).toBe('tex');
    expect(handle.state).toBe('InUse');
    expect(handle.refCount).toBe(1);
    expect(handle.released).toBe(false);
    expect(handle.handleId).toBe('handle-1');
    expect(manager.getState('tex')).toBe('InUse');
    expect(manager.getRefCount('tex')).toBe(1);
    expect(calls.load).toEqual(['tex#1']);
    expect(calls.decode).toEqual(['tex#1']);
    expect(calls.upload).toEqual(['tex#1']);

    expect(manager.getStateHistory('tex').map((e) => `${e.from}->${e.to}:${e.reason}`)).toEqual([
      'Unloaded->Queued:load-request',
      'Queued->Loading:load-start',
      'Loading->Decoded:decode-complete',
      'Decoded->GpuReady:upload-complete',
      'GpuReady->InUse:load-complete',
    ]);
    // onStateChange 与 onEvent 都收到状态事件，顺序一致
    expect(stateEvents.map((e) => `${e.from}->${e.to}`)).toEqual([
      'Unloaded->Queued',
      'Queued->Loading',
      'Loading->Decoded',
      'Decoded->GpuReady',
      'GpuReady->InUse',
    ]);
    expect(
      events.filter((e) => e.type === 'state-change').map((e) => e.assetId),
    ).toEqual(['tex', 'tex', 'tex', 'tex', 'tex']);

    // 内存：InUse 计入原始类别（measured 40 decode + 80 gpu）
    const memInUse = manager.getMemoryStats();
    expect(memInUse.categories.textures.measured).toEqual({
      value: 120,
      source: 'measured',
      confidence: 'high',
    });
    expect(memInUse.categories.textures.total?.source).toBe('measured');
    expect(memInUse.categories.cache.total).toBeUndefined();
    expect(memInUse.stages.download.measured?.value).toBe(100);
    expect(memInUse.stages.decode.measured?.value).toBe(40);
    expect(memInUse.stages.gpu.measured?.value).toBe(80);
    expect(memInUse.total.measured?.value).toBe(120);
    expect(memInUse.residentAssets).toBe(1);
    expect(memInUse.idleEntries).toBe(0);

    // GPU 资源表登记与泄漏清单
    const leaks = manager.getGpuLeaks();
    expect(leaks).toHaveLength(1);
    expect(leaks[0]?.type).toBe('texture');
    expect(leaks[0]?.category).toBe('textures');
    expect(leaks[0]?.label).toBe('tex');
    expect(leaks[0]?.bytes).toEqual({ value: 80, source: 'measured', confidence: 'high' });
    expect(manager.getGpuResources().stats().byType.texture?.count).toBe(1);

    expect(manager.getUnreleasedHandles()).toEqual([
      {
        handleId: 'handle-1',
        assetId: 'tex',
        scope: undefined,
        ownedRefs: 1,
        acquiredAt: 0,
      },
    ]);

    // 释放：InUse → Idle，进入 LRU/cache 桶
    let releaseCount = 0;
    handle.release();
    releaseCount += 1;
    expect(releaseCount).toBe(1);
    expect(handle.released).toBe(true);
    expect(handle.state).toBe('Idle');
    expect(manager.getRefCount('tex')).toBe(0);
    expect(manager.getUnreleasedHandles()).toEqual([]);
    expect(manager.getStateHistory('tex').at(-1)?.reason).toBe('ref-count-zero');
    // 第二次 release 幂等：不改变状态/引用计数，也不重复触发事件
    const eventCountBefore = events.length;
    handle.release();
    expect(events.length).toBe(eventCountBefore);
    expect(manager.getState('tex')).toBe('Idle');
    expect(manager.getRefCount('tex')).toBe(0);

    const memIdle = manager.getMemoryStats();
    expect(memIdle.categories.textures.total).toBeUndefined();
    expect(memIdle.categories.cache.measured).toEqual({
      value: 120,
      source: 'measured',
      confidence: 'high',
    });
    expect(memIdle.idleEntries).toBe(1);
    expect(memIdle.residentAssets).toBe(1);
    // GPU 资源在 Idle 缓存中仍存活（未 Released）
    expect(manager.getGpuLeaks()).toHaveLength(1);

    // 显式淘汰：Idle → Released，释放 GPU 资源与内存统计
    manager.evict('tex');
    expect(manager.getState('tex')).toBe('Released');
    expect(manager.getStateHistory('tex').at(-1)?.reason).toBe('evict');
    expect(calls.release).toEqual(['tex']);
    expect(manager.getGpuLeaks()).toEqual([]);
    expect(manager.getGpuResources().stats().liveCount).toBe(0);
    const memReleased = manager.getMemoryStats();
    expect(memReleased.residentAssets).toBe(0);
    expect(memReleased.total.total).toBeUndefined();
    expect(memReleased.stages.download.total).toBeUndefined();
    expect(memReleased.idleEntries).toBe(0);
    expect(manager.getAssetInfo('tex').memory).toEqual({});
    expect(manager.getAssetInfo('tex').gpuResourceId).toBeUndefined();

    // 释放后再次 load：Released → Queued 重新走完整流程
    const handle2 = await manager.load('tex');
    expect(handle2.id).toBe('tex');
    expect(manager.getState('tex')).toBe('InUse');
    expect(calls.load).toEqual(['tex#1', 'tex#1']);
    expect(calls.decode).toEqual(['tex#1', 'tex#1']);
    expect(calls.upload).toEqual(['tex#1', 'tex#1']);
    expect(manager.getStateHistory('tex').map((e) => e.from)).toContain('Released');
    expect(manager.getGpuLeaks()).toHaveLength(1);
    handle2.release();
    manager.evict('tex');
    expect(manager.getGpuLeaks()).toEqual([]);
  });

  test('无 GPU 资源（json/binary + 默认 no-op uploader）仍完整经历 Decoded→GpuReady→InUse', async () => {
    const manifest: AssetManifest = {
      assets: {
        cfg: { type: 'json', estimatedBytes: { decode: 30 } },
        blob: { type: 'binary' },
      },
    };
    // 省略 uploader：使用内置 no-op uploader（resource 为空）
    const noopManager = new AssetManager({
      manifest,
      loader: {
        async load(id) {
          if (id === 'blob') return new Uint8Array([1, 2, 3, 4]);
          return { data: { a: 1 }, bytes: 20 };
        },
      },
      decoder: { async decode(id, data) { return { value: { id, data }, bytes: 30 }; } },
    });

    const handle = await noopManager.load('cfg');
    expect(noopManager.getStateHistory('cfg').map((e) => e.to)).toEqual([
      'Queued',
      'Loading',
      'Decoded',
      'GpuReady',
      'InUse',
    ]);
    expect(noopManager.getGpuLeaks()).toEqual([]);
    const info = noopManager.getAssetInfo('cfg');
    expect(info.memory.download).toEqual({ value: 20, source: 'measured', confidence: 'high' });
    expect(info.memory.decode).toEqual({ value: 30, source: 'measured', confidence: 'high' });
    expect(info.memory.gpu).toBeUndefined();
    expect(info.gpuResourceId).toBeUndefined();
    expect(noopManager.getMemoryStats().categories.cache.measured?.value).toBe(30);
    handle.release();
    noopManager.evict('cfg');
    expect(noopManager.getState('cfg')).toBe('Released');

    const blob = await noopManager.load('blob');
    expect(noopManager.getStateHistory('blob').map((e) => e.to)).toEqual([
      'Queued',
      'Loading',
      'Decoded',
      'GpuReady',
      'InUse',
    ]);
    expect(noopManager.getAssetInfo('blob').memory.download).toEqual({
      value: 4,
      source: 'measured',
      confidence: 'high',
    });
    blob.release();
    expect(noopManager.getState('blob')).toBe('Idle');
    expect(noopManager.getState('cfg')).toBe('Released');
  });

  test('addRef 增加引用；handle.release 一次性释放该句柄拥有的全部引用；释放后 addRef 报 INVALID_STATE', async () => {
    const { manager } = makeManager(singleTextureManifest);
    const handle = await manager.load('tex');
    handle.addRef();
    expect(manager.getRefCount('tex')).toBe(2);
    expect(handle.refCount).toBe(2);
    expect(manager.getUnreleasedHandles()[0]?.ownedRefs).toBe(2);
    handle.release();
    expect(manager.getRefCount('tex')).toBe(0);
    expect(manager.getState('tex')).toBe('Idle');
    let caught: unknown;
    try {
      handle.addRef();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(EngineError);
    expect((caught as EngineError).code).toBe('INVALID_STATE');
    // 外部/伪造句柄 release 抛 NOT_FOUND
    const foreign = {
      handleId: 'h-x',
      id: 'tex',
      state: 'InUse',
      refCount: 1,
      released: false,
      addRef() {},
      release() {},
    } as AssetHandle;
    let foreignError: unknown;
    try {
      manager.release(foreign);
    } catch (error) {
      foreignError = error;
    }
    expect(foreignError).toBeInstanceOf(EngineError);
    expect((foreignError as EngineError).code).toBe('NOT_FOUND');
    manager.evict('tex');
  });
});

describe('AssetManager：并发去重与失败共享', () => {
  test('同一资产并发 load 只调用一次 loader/decoder/uploader，各自获得独立引用', async () => {
    const loaderGate = deferred<void>();
    let loaderCalls = 0;
    const h = makeManager(singleTextureManifest, {
      loader: {
        async load() {
          loaderCalls += 1;
          await loaderGate.promise;
          return { data: 'raw', bytes: 100 };
        },
      },
    });
    const p1 = h.manager.load('tex');
    const p2 = h.manager.load('tex', { priority: 5 });
    await waitFor(() => loaderCalls === 1);
    expect(h.manager.getState('tex')).toBe('Loading');
    expect(h.manager.getRefCount('tex')).toBe(2);
    loaderGate.resolve();
    const [h1, h2] = await Promise.all([p1, p2]);
    expect(loaderCalls).toBe(1);
    expect(h.calls.decode).toEqual(['tex#1']);
    expect(h.calls.upload).toEqual(['tex#1']);
    expect(h1.handleId).not.toBe(h2.handleId);
    expect(h.manager.getRefCount('tex')).toBe(2);
    expect(h.manager.getState('tex')).toBe('InUse');
    h1.release();
    expect(h.manager.getRefCount('tex')).toBe(1);
    expect(h.manager.getState('tex')).toBe('InUse');
    h2.release();
    expect(h.manager.getRefCount('tex')).toBe(0);
    expect(h.manager.getState('tex')).toBe('Idle');
    h.manager.evict('tex');
  });

  test('并发 load 失败时所有等待者 reject 同一个 EngineError（保留 cause/stage），可显式重试', async () => {
    const sleepCalls: number[] = [];
    let shouldFail = true;
    const h = makeManager(singleTextureManifest, {
      retry: {
        maxAttempts: 2,
        baseDelayMs: 10,
        maxDelayMs: 100,
        sleep: async (ms) => {
          sleepCalls.push(ms);
        },
      },
      loader: {
        async load() {
          if (shouldFail) throw new Error('network down');
          return { data: 'raw', bytes: 100 };
        },
      },
      decoder: { async decode(id, data) { return { value: { id, data }, bytes: 10 }; } },
    });
    const p1 = h.manager.load('tex');
    const p2 = h.manager.load('tex');
    const results = await Promise.allSettled([p1, p2]);
    expect(results.every((r) => r.status === 'rejected')).toBe(true);
    const err1 = (results[0] as PromiseRejectedResult).reason as EngineError;
    const err2 = (results[1] as PromiseRejectedResult).reason as EngineError;
    expect(err1).toBe(err2);
    expect(err1).toBeInstanceOf(EngineError);
    expect(err1.code).toBe('INTERNAL');
    expect(err1.cause).toBeInstanceOf(Error);
    expect(err1.details).toMatchObject({ assetId: 'tex', stage: 'download', attempts: 2 });
    expect(sleepCalls).toEqual([10]);
    expect(h.calls.load).toEqual(['tex#1', 'tex#2']);
    expect(h.calls.decode).toEqual([]);
    expect(h.manager.getState('tex')).toBe('Released');
    expect(h.manager.getRefCount('tex')).toBe(0);
    const info = h.manager.getAssetInfo('tex');
    expect(info.failedStage).toBe('download');
    expect(info.lastError?.code).toBe('INTERNAL');
    expect(info.lastError?.details).toMatchObject({ stage: 'download' });
    expect(h.events.some((e) => e.type === 'load-failed')).toBe(true);
    const failedEvent = h.events.find((e) => e.type === 'load-failed');
    expect(failedEvent).toBeDefined();
    if (failedEvent?.type === 'load-failed') {
      expect(failedEvent.stage).toBe('download');
      expect(failedEvent.attempts).toBe(2);
      expect(failedEvent.error).toBe(err1);
    }
    expect(h.manager.getUnreleasedHandles()).toEqual([]);
    expect(h.manager.getMemoryStats().residentAssets).toBe(0);

    // 显式重新 load（Released → Queued）可以成功
    shouldFail = false;
    const handle = await h.manager.load('tex');
    expect(h.manager.getState('tex')).toBe('InUse');
    expect(handle.state).toBe('InUse');
    expect(h.manager.getAssetInfo('tex').lastError).toBeUndefined();
    handle.release();
    h.manager.evict('tex');
  });

  test('依赖失败：目标 failedStage=dependency，保留依赖错误 cause，所有引用归零', async () => {
    const manifest: AssetManifest = {
      assets: {
        root: { type: 'json', dependencies: ['dep'] },
        dep: { type: 'texture' },
      },
    };
    const h = makeManager(manifest, {
      retry: { maxAttempts: 1 },
      loader: {
        async load(id) {
          throw new EngineError('NOT_FOUND', `missing ${id}`);
        },
      },
    });
    let caught: unknown;
    try {
      await h.manager.load('root');
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(EngineError);
    const rootError = caught as EngineError;
    expect(rootError.details).toMatchObject({ assetId: 'root', stage: 'dependency' });
    expect(rootError.cause).toBeInstanceOf(EngineError);
    expect((rootError.cause as EngineError).code).toBe('NOT_FOUND');
    expect(h.manager.getState('root')).toBe('Released');
    expect(h.manager.getState('dep')).toBe('Released');
    expect(h.manager.getAssetInfo('root').failedStage).toBe('dependency');
    expect(h.manager.getAssetInfo('dep').failedStage).toBe('download');
    expect(h.manager.getRefCount('root')).toBe(0);
    expect(h.manager.getRefCount('dep')).toBe(0);
  });
});

describe('AssetManager：依赖自动加载与共享引用', () => {
  const graphManifest: AssetManifest = {
    assets: {
      scene: { type: 'json', dependencies: ['mesh', 'tex'] },
      mesh: { type: 'geometry', dependencies: ['tex'] },
      tex: { type: 'texture' },
      rootA: { type: 'json', dependencies: ['shared'] },
      rootB: { type: 'json', dependencies: ['shared'] },
      shared: { type: 'texture' },
    },
  };

  test('依赖按拓扑顺序加载且只加载一次；目标在依赖就绪后才开始 load/decode/upload', async () => {
    const log: string[] = [];
    const h = makeManager(graphManifest, {
      loader: {
        async load(id) {
          log.push(`load:${id}`);
          return { data: id, bytes: 10 };
        },
      },
      decoder: {
        async decode(id) {
          log.push(`decode:${id}`);
          return { value: id, bytes: 5 };
        },
      },
      uploader: {
        async upload(id) {
          log.push(`upload:${id}`);
          return { resource: { id }, measuredBytes: 7 };
        },
        release(id) {
          log.push(`release:${id}`);
        },
      },
    });
    const handle = await h.manager.load('scene');
    expect(h.calls.load).toEqual(['tex#1', 'mesh#1', 'scene#1']);
    expect(log.indexOf('upload:tex')).toBeLessThan(log.indexOf('load:mesh'));
    expect(log.indexOf('upload:mesh')).toBeLessThan(log.indexOf('load:scene'));
    expect(log.indexOf('decode:tex')).toBeLessThan(log.indexOf('upload:mesh'));
    // 引用计数：scene 持有 mesh & tex；mesh 持有 tex
    expect(h.manager.getRefCount('scene')).toBe(1);
    expect(h.manager.getRefCount('mesh')).toBe(1);
    expect(h.manager.getRefCount('tex')).toBe(2);
    expect(h.manager.getState('tex')).toBe('InUse');
    expect(h.manager.getState('mesh')).toBe('InUse');
    expect(h.manager.getState('scene')).toBe('InUse');
    expect(h.calls.decode).toEqual(['tex#1', 'mesh#1', 'scene#1']);
    expect(h.manager.getGpuLeaks()).toHaveLength(3);

    // 释放 scene：scene → Idle 仍持有依赖；tex 仍被 mesh 引用
    handle.release();
    expect(h.manager.getState('scene')).toBe('Idle');
    expect(h.manager.getRefCount('mesh')).toBe(1);
    expect(h.manager.getRefCount('tex')).toBe(2);
    expect(h.manager.getGpuLeaks()).toHaveLength(3);
    // 淘汰 scene：释放 mesh/tex 依赖引用 → mesh Idle、tex 仍被 mesh 持有
    h.manager.evict('scene');
    expect(h.manager.getState('scene')).toBe('Released');
    expect(h.manager.getState('mesh')).toBe('Idle');
    expect(h.manager.getRefCount('mesh')).toBe(0);
    expect(h.manager.getRefCount('tex')).toBe(1); // mesh (Idle) 仍持有 tex
    expect(h.manager.getState('tex')).toBe('InUse');
    h.manager.evict('mesh');
    expect(h.manager.getState('mesh')).toBe('Released');
    expect(h.manager.getState('tex')).toBe('Idle');
    expect(h.manager.getRefCount('tex')).toBe(0);
    h.manager.evict('tex');
    expect(h.manager.getState('tex')).toBe('Released');
    expect(h.manager.getGpuLeaks()).toEqual([]);
    // 每次淘汰均调用 uploader.release，且无句柄泄漏
    expect(h.calls.release.sort()).toEqual(['mesh', 'scene', 'tex']);
    expect(h.manager.getUnreleasedHandles()).toEqual([]);
  });

  test('独立依赖可并行加载：两个依赖都开始下载后才继续', async () => {
    const manifest: AssetManifest = {
      assets: {
        root: { type: 'json', dependencies: ['a', 'b'] },
        a: { type: 'binary' },
        b: { type: 'binary' },
      },
    };
    const gateA = deferred<void>();
    const gateB = deferred<void>();
    const started: string[] = [];
    const h = makeManager(manifest, {
      loader: {
        async load(id) {
          started.push(id);
          if (id === 'a') await gateA.promise;
          if (id === 'b') await gateB.promise;
          return { data: id };
        },
      },
    });
    const loadPromise = h.manager.load('root');
    await waitFor(() => started.includes('a') && started.includes('b'));
    expect(started.sort()).toEqual(['a', 'b']);
    expect(h.manager.getState('root')).toBe('Queued');
    expect(h.calls.load).toEqual(['a#1', 'b#1']);
    gateA.resolve();
    await settle();
    expect(h.manager.getState('root')).toBe('Queued');
    gateB.resolve();
    const handle = await loadPromise;
    expect(h.manager.getState('root')).toBe('InUse');
    expect(started.slice(0, 2).sort()).toEqual(['a', 'b']);
    expect(started[2]).toBe('root');
    handle.release();
    h.manager.evict('root');
    h.manager.evict('a');
    h.manager.evict('b');
  });

  test('共享依赖：多个使用者各持一份依赖引用；共享资源不因单个 Scope 退出而释放', async () => {
    const manifest: AssetManifest = {
      assets: {
        a: { type: 'json', dependencies: ['shared'] },
        b: { type: 'json', dependencies: ['shared'] },
        shared: { type: 'texture' },
      },
    };
    const h = makeManager(manifest);
    const groupA = await h.manager.loadGroup('sceneA', ['a']);
    await h.manager.loadGroup('sceneB', ['b']);
    expect(h.manager.getRefCount('shared')).toBe(2);
    expect(h.manager.getState('shared')).toBe('InUse');
    expect(h.manager.getAssetInfo('shared').ownerScopes).toEqual([]);

    expect(h.manager.releaseScope('sceneA')).toBe(1);
    expect(h.manager.releaseScope('sceneA')).toBe(0); // 幂等
    expect(h.manager.getState('a')).toBe('Idle');
    // 共享资源仍被 b 持有（a 进入 Idle 仍持有自己的依赖引用，b 也持有）
    expect(h.manager.getRefCount('shared')).toBe(2);
    expect(h.manager.getState('shared')).toBe('InUse');
    expect(groupA.release()).toBeUndefined();

    expect(h.manager.releaseScope('sceneB')).toBe(1);
    expect(h.manager.getState('b')).toBe('Idle');
    // 两个 Idle 使用者的依赖引用仍在：shared 被 2 个 Idle 缓存资源持有
    expect(h.manager.getRefCount('shared')).toBe(2);
    expect(h.manager.getState('shared')).toBe('InUse');

    h.manager.evict('a');
    expect(h.manager.getRefCount('shared')).toBe(1);
    h.manager.evict('b');
    expect(h.manager.getRefCount('shared')).toBe(0);
    expect(h.manager.getState('shared')).toBe('Idle');
    h.manager.evict('shared');
    expect(h.manager.getGpuLeaks()).toEqual([]);
    expect(h.manager.getUnreleasedHandles()).toEqual([]);
  });
});

describe('AssetManager：Scope / Group', () => {
  const manifest: AssetManifest = {
    assets: {
      a: { type: 'texture' },
      b: { type: 'json' },
      shared: { type: 'texture' },
      c: { type: 'binary' },
    },
  };

  test('loadGroup 归属 scope；releaseScope 批量释放；共享资源保留', async () => {
    const h = makeManager(manifest);
    const group = await h.manager.loadGroup('village', ['a', 'b', 'shared']);
    expect(group.scope).toBe('village');
    expect(group.ids).toEqual(['a', 'b', 'shared']);
    expect(group.handles).toHaveLength(3);
    expect(h.manager.getAssetInfo('a').ownerScopes).toEqual(['village']);
    expect(h.manager.hasScope('village')).toBe(true);
    expect(h.manager.getScopeList()).toEqual(['village']);
    expect(h.manager.getUnreleasedHandles()).toHaveLength(3);

    const sharedHandle = await h.manager.load('shared', { scope: 'battle' });
    expect(h.manager.getRefCount('shared')).toBe(2);
    expect(h.manager.getAssetInfo('shared').ownerScopes).toEqual(['battle', 'village']);

    expect(h.manager.releaseScope('village')).toBe(3);
    expect(h.manager.getState('a')).toBe('Idle');
    expect(h.manager.getState('b')).toBe('Idle');
    expect(h.manager.getState('shared')).toBe('InUse');
    expect(h.manager.getRefCount('shared')).toBe(1);
    expect(h.manager.releaseScope('village')).toBe(0);
    expect(h.manager.getUnreleasedHandles()).toHaveLength(1);
    expect(h.manager.getAssetInfo('a').ownerScopes).toEqual([]);
    expect(h.manager.getAssetInfo('shared').ownerScopes).toEqual(['battle']);
    expect(h.manager.hasScope('village')).toBe(false);
    expect(h.manager.hasScope('battle')).toBe(true);

    expect(h.manager.releaseScope('battle')).toBe(1);
    expect(h.manager.getState('shared')).toBe('Idle');
    expect(h.manager.getRefCount('shared')).toBe(0);
    expect(h.manager.getUnreleasedHandles()).toEqual([]);
    expect(h.manager.hasScope('battle')).toBe(false);
    // group.release 幂等
    group.release();
    sharedHandle.release();
    expect(h.manager.getState('a')).toBe('Idle');
    expect(h.manager.releaseScope('unknown')).toBe(0);
  });

  test('group.release 只释放本组句柄，不影响同 scope 下其他组', async () => {
    const h = makeManager(manifest);
    const g1 = await h.manager.loadGroup('village', ['a']);
    const g2 = await h.manager.loadGroup('village', ['b']);
    expect(h.manager.getState('a')).toBe('InUse');
    expect(h.manager.getState('b')).toBe('InUse');
    g1.release();
    expect(h.manager.getState('a')).toBe('Idle');
    expect(h.manager.getState('b')).toBe('InUse');
    expect(h.manager.getAssetInfo('a').ownerScopes).toEqual([]);
    expect(h.manager.getAssetInfo('b').ownerScopes).toEqual(['village']);
    expect(h.manager.hasScope('village')).toBe(true);
    expect(h.manager.releaseScope('village')).toBe(1);
    expect(h.manager.getState('b')).toBe('Idle');
    g2.release();
    g2.release();
    expect(h.manager.getState('b')).toBe('Idle');
  });

  test('loadGroup 部分失败时回滚已获取句柄（含迟到成功），无句柄/引用泄漏', async () => {
    const manifest: AssetManifest = {
      assets: {
        ok: { type: 'json' },
        bad: { type: 'binary' },
        slow: { type: 'json' },
      },
    };
    const slowGate = deferred<void>();
    const h = makeManager(manifest, {
      retry: { maxAttempts: 1 },
      loader: {
        async load(id) {
          if (id === 'bad') throw new Error('bad asset');
          if (id === 'slow') {
            await slowGate.promise;
            return { data: 'slow' };
          }
          return { data: `ok:${id}` };
        },
      },
    });
    let caught: unknown;
    try {
      await h.manager.loadGroup('village', ['ok', 'bad', 'slow']);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(EngineError);
    expect((caught as EngineError).details).toMatchObject({ assetId: 'bad', stage: 'download' });
    // 慢的加载被组取消/回滚
    await settle();
    slowGate.resolve();
    await settle();
    expect(h.manager.getUnreleasedHandles()).toEqual([]);
    expect(h.manager.getRefCount('ok')).toBe(0);
    expect(h.manager.getRefCount('bad')).toBe(0);
    expect(h.manager.getRefCount('slow')).toBe(0);
    expect(['Idle', 'Released']).toContain(h.manager.getState('ok'));
    expect(h.manager.getState('bad')).toBe('Released');
    expect(['Unloaded', 'Released']).toContain(h.manager.getState('slow'));
    expect(h.manager.getAssetInfo('ok').ownerScopes).toEqual([]);
    expect(h.manager.getMemoryStats().residentAssets).toBeLessThanOrEqual(1);
    expect(h.manager.hasScope('village')).toBe(false);
  });

  test('场景切换反复 loadGroup/releaseScope 后内存回落、无持续增长', async () => {
    const h = makeManager(manifest);
    for (let i = 0; i < 5; i += 1) {
      const group = await h.manager.loadGroup(`scene-${i}`, ['a', 'b', 'shared']);
      expect(h.manager.getUnreleasedHandles()).toHaveLength(3);
      expect(h.manager.getMemoryStats().residentAssets).toBe(3);
      group.release();
      expect(h.manager.releaseScope(`scene-${i}`)).toBe(0);
      expect(h.manager.getState('a')).toBe('Idle');
      expect(h.manager.getState('b')).toBe('Idle');
      expect(h.manager.getState('shared')).toBe('Idle');
      // Idle 缓存中的资源在预算内保留；显式淘汰后回落为 0
      if (i < 4) {
        h.manager.evict('a');
        h.manager.evict('b');
        h.manager.evict('shared');
        const stats = h.manager.getMemoryStats();
        expect(stats.residentAssets).toBe(0);
        expect(stats.total.total).toBeUndefined();
        expect(h.manager.getGpuLeaks()).toEqual([]);
      }
    }
    expect(h.manager.getState('a')).toBe('Idle');
    h.manager.evict('a');
    h.manager.evict('b');
    h.manager.evict('shared');
    const stats = h.manager.getStats();
    expect(stats.unreleasedHandles).toEqual([]);
    expect(stats.stateCounts.Released).toBe(3);
    expect(stats.gpu.liveCount).toBe(0);
    expect(stats.memory.residentAssets).toBe(0);
    expect(stats.memory.total.total).toBeUndefined();
    expect(h.manager.getUnreleasedHandles()).toEqual([]);
  });
});

describe('AssetManager：失败阶段与重试指数退避', () => {
  const manifest: AssetManifest = {
    assets: {
      item: { type: 'texture' },
    },
  };

  test('download 重试指数退避（封顶）并在成功后继续状态推进', async () => {
    const delays: number[] = [];
    const h = makeManager(manifest, {
      retry: {
        maxAttempts: 4,
        baseDelayMs: 100,
        maxDelayMs: 300,
        sleep: async (ms) => {
          delays.push(ms);
        },
      },
      loader: {
        async load(_id, context) {
          if (context.attempt < 4) throw new Error(`fail ${context.attempt}`);
          return { data: 'ok', bytes: 10 };
        },
      },
    });
    const handle = await h.manager.load('item');
    expect(delays).toEqual([100, 200, 300]);
    expect(h.calls.load).toEqual(['item#1', 'item#2', 'item#3', 'item#4']);
    expect(h.calls.decode).toEqual(['item#1']);
    expect(h.calls.upload).toEqual(['item#1']);
    expect(handle.state).toBe('InUse');
    const retryEvents = h.events.filter((e) => e.type === 'load-retry');
    expect(retryEvents.map((e) => (e.type === 'load-retry' ? e.delayMs : 0))).toEqual([100, 200, 300]);
    expect(h.manager.getLoadStats().retries).toBe(3);
    expect(h.manager.getLoadStats().stageAttempts.download).toBe(4);
    expect(h.manager.getLoadStats().stageFailures.download).toBe(3);
    handle.release();
    h.manager.evict('item');
  });

  test('loader 重试耗尽：记录 failedStage=download、保留原始 EngineError 错误码、清理状态', async () => {
    const delays: number[] = [];
    const h = makeManager(manifest, {
      retry: {
        maxAttempts: 3,
        baseDelayMs: 50,
        maxDelayMs: 1000,
        sleep: async (ms) => {
          delays.push(ms);
        },
      },
      loader: {
        async load() {
          throw new EngineError('NOT_FOUND', 'remote 404');
        },
      },
    });
    let caught: unknown;
    try {
      await h.manager.load('item');
    } catch (error) {
      caught = error;
    }
    const error = caught as EngineError;
    expect(delays).toEqual([50, 100]);
    expect(error.code).toBe('NOT_FOUND');
    expect(error.details).toMatchObject({ assetId: 'item', stage: 'download', attempts: 3 });
    expect((error.cause as EngineError).code).toBe('NOT_FOUND');
    expect(h.calls.load).toEqual(['item#1', 'item#2', 'item#3']);
    expect(h.calls.decode).toEqual([]);
    expect(h.calls.upload).toEqual([]);
    expect(h.manager.getState('item')).toBe('Released');
    expect(h.manager.getAssetInfo('item').failedStage).toBe('download');
    expect(h.manager.getLoadStats()).toMatchObject({
      loadsStarted: 1,
      loadsFailed: 1,
      loadsSucceeded: 0,
      retries: 2,
    });
    expect(h.manager.getLoadStats().stageFailures.download).toBe(3);
    expect(h.manager.getUnreleasedHandles()).toEqual([]);
    expect(h.manager.getMemoryStats().residentAssets).toBe(0);
  });

  test('decode 阶段独立重试与失败：不重复调用 loader，失败时清理 decoded', async () => {
    let decoderAttempts = 0;
    const delays: number[] = [];
    const h = makeManager(manifest, {
      retry: {
        maxAttempts: 3,
        baseDelayMs: 10,
        maxDelayMs: 15,
        sleep: async (ms) => {
          delays.push(ms);
        },
      },
      loader: {
        async load() {
          return { data: 'raw', bytes: 12 };
        },
      },
      decoder: {
        async decode() {
          decoderAttempts += 1;
          throw new Error(`decode broken ${decoderAttempts}`);
        },
      },
      uploader: {
        async upload() {
          throw new Error('must not upload');
        },
        release() {},
      },
    });
    let caught: unknown;
    try {
      await h.manager.load('item');
    } catch (error) {
      caught = error;
    }
    const error = caught as EngineError;
    expect(decoderAttempts).toBe(3);
    expect(delays).toEqual([10, 15]); // 10, 20 capped at 15
    expect(error.details).toMatchObject({ assetId: 'item', stage: 'decode', attempts: 3 });
    expect(h.calls.load).toEqual(['item#1']);
    expect(h.calls.upload).toEqual([]);
    expect(h.manager.getState('item')).toBe('Released');
    expect(h.manager.getAssetInfo('item').failedStage).toBe('decode');
    expect(h.manager.getAssetInfo('item').memory).toEqual({});
    expect(h.manager.getMemoryStats().residentAssets).toBe(0);
    expect(h.manager.getGpuLeaks()).toEqual([]);
  });

  test('upload 阶段重试与失败：保留原错误码、GpuReady 前失败、不泄漏 GPU 条目', async () => {
    let uploadAttempts = 0;
    const delays: number[] = [];
    const h = makeManager(manifest, {
      retry: {
        maxAttempts: 3,
        baseDelayMs: 5,
        maxDelayMs: 100,
        sleep: async (ms) => {
          delays.push(ms);
        },
      },
      uploader: {
        async upload() {
          uploadAttempts += 1;
          if (uploadAttempts < 3) throw new Error('gpu busy');
          return { resource: { id: 'gpu-res' }, measuredBytes: 20 };
        },
        release() {},
      },
    });
    const handle = await h.manager.load('item');
    expect(delays).toEqual([5, 10]);
    expect(uploadAttempts).toBe(3);
    expect(h.calls.load).toEqual(['item#1']);
    expect(h.calls.decode).toEqual(['item#1']);
    expect(handle.state).toBe('InUse');
    expect(h.manager.getGpuLeaks()).toHaveLength(1);
    expect(h.manager.getGpuLeaks()[0]?.type).toBe('asset-upload');
    handle.release();
    h.manager.evict('item');
    expect(h.manager.getGpuLeaks()).toEqual([]);

    let failAttempts = 0;
    const failing = makeManager(manifest, {
      retry: { maxAttempts: 2, baseDelayMs: 1, sleep: async () => {} },
      uploader: {
        async upload() {
          failAttempts += 1;
          throw new EngineError('CAPABILITY_UNAVAILABLE', 'upload unsupported');
        },
        release() {},
      },
    });
    let caught: unknown;
    try {
      await failing.manager.load('item');
    } catch (error) {
      caught = error;
    }
    const error = caught as EngineError;
    expect(failAttempts).toBe(2);
    expect(error.code).toBe('CAPABILITY_UNAVAILABLE');
    expect(error.details).toMatchObject({ stage: 'upload', attempts: 2 });
    expect(failing.manager.getState('item')).toBe('Released');
    expect(
      failing.manager.getStateHistory('item').map((e) => e.to),
    ).not.toContain('GpuReady');
    expect(failing.manager.getAssetInfo('item').failedStage).toBe('upload');
    expect(failing.manager.getGpuLeaks()).toEqual([]);
    expect(failing.manager.getUnreleasedHandles()).toEqual([]);
  });

  test('uploader 返回非法结果（带 resource）时先释放资源再重试，不泄漏旧 GPU 资源', async () => {
    const released: unknown[] = [];
    let calls = 0;
    const h = makeManager(manifest, {
      retry: { maxAttempts: 2, baseDelayMs: 1, sleep: async () => {} },
      uploader: {
        async upload() {
          calls += 1;
          if (calls === 1) {
            return { resource: { id: 'bad' }, measuredBytes: -5 } as unknown as GpuUploadResult;
          }
          return { resource: { id: 'good' }, measuredBytes: 10 };
        },
        release(_id, resource) {
          released.push(resource);
        },
      },
    });
    const handle = await h.manager.load('item');
    expect(calls).toBe(2);
    expect(released).toEqual([{ id: 'bad' }]);
    expect(h.manager.getGpuLeaks()).toHaveLength(1);
    expect(handle.state).toBe('InUse');
    handle.release();
    h.manager.evict('item');
    expect(released).toContainEqual({ id: 'good' });
    expect(h.manager.getGpuLeaks()).toEqual([]);
  });

  test('重试 sleep 期间取消：立即拒绝等待者、abort signal、不再继续下一次尝试', async () => {
    const sleepGate = deferred<void>();
    let sleepSignal: CancellationSignal | undefined;
    let sleepCount = 0;
    let loaderCalls = 0;
    const controller = createCancellationController();
    const h = makeManager(manifest, {
      retry: {
        maxAttempts: 5,
        baseDelayMs: 50,
        maxDelayMs: 500,
        sleep: async (_ms, signal) => {
          sleepCount += 1;
          sleepSignal = signal;
          await sleepGate.promise;
        },
      },
      loader: {
        async load() {
          loaderCalls += 1;
          throw new Error('fail');
        },
      },
    });
    const promise = h.manager.load('item', { signal: controller.signal });
    await waitFor(() => sleepCount === 1);
    expect(loaderCalls).toBe(1);
    controller.abort('user-cancel');
    let caught: unknown;
    try {
      await promise;
    } catch (error) {
      caught = error;
    }
    expect(isAssetCancelledError(caught)).toBe(true);
    expect((caught as EngineError).details).toMatchObject({ reason: 'cancelled', assetId: 'item' });
    expect(sleepSignal?.aborted).toBe(true);
    expect(h.manager.getState('item')).toBe('Released');
    expect(h.manager.getAssetInfo('item').failedStage).toBeUndefined();
    expect(h.manager.getAssetInfo('item').lastError).toBeDefined();
    expect(h.manager.getRefCount('item')).toBe(0);
    // 即使 sleep 稍后 resolve，也不会再发起尝试
    sleepGate.resolve();
    await settle();
    expect(loaderCalls).toBe(1);
    expect(h.manager.getLoadStats().retries).toBe(1);
    expect(h.manager.getUnreleasedHandles()).toEqual([]);
    expect(h.manager.getLoadStats().loadsCancelled).toBe(1);
  });
});

describe('AssetManager：取消语义', () => {
  const manifest: AssetManifest = {
    assets: {
      a: { type: 'texture' },
      b: { type: 'texture' },
      c: { type: 'json' },
    },
  };

  test('预取消 signal：load 立即拒绝、不改变状态、不调用 loader', async () => {
    const controller = createCancellationController();
    controller.abort('stop');
    const h = makeManager(manifest);
    let caught: unknown;
    try {
      await h.manager.load('a', { signal: controller.signal });
    } catch (error) {
      caught = error;
    }
    expect(isAssetCancelledError(caught)).toBe(true);
    expect(h.calls.load).toEqual([]);
    expect(h.manager.getState('a')).toBe('Unloaded');
    expect(h.manager.getRefCount('a')).toBe(0);
    expect(h.manager.getUnreleasedHandles()).toEqual([]);
  });

  test('标准 AbortSignal 结构兼容（不依赖 DOM 类型）', async () => {
    const gate = deferred<void>();
    const h = makeManager(manifest, {
      loader: {
        async load(_id, context) {
          await new Promise<void>((resolve, reject) => {
            const onAbort = () => reject(new Error('aborted'));
            context.signal.addEventListener?.('abort', onAbort, { once: true });
            void gate.promise.then(() => resolve());
          });
          return { data: 'never' };
        },
      },
    });
    const abortController = new AbortController();
    const promise = h.manager.load('a', { signal: abortController.signal });
    await settle();
    expect(h.manager.getState('a')).toBe('Loading');
    abortController.abort();
    let caught: unknown;
    try {
      await promise;
    } catch (error) {
      caught = error;
    }
    expect(isAssetCancelledError(caught)).toBe(true);
    await settle();
    expect(h.manager.getState('a')).toBe('Released');
    gate.resolve();
    await settle();
    expect(h.calls.decode).toEqual([]);
  });

  test('排队阶段取消：不调用 loader，状态回 Unloaded，不影响正在加载的其他资源', async () => {
    const gateA = deferred<void>();
    let loaderCalls: string[] = [];
    const h = makeManager(manifest, {
      maxConcurrentLoads: 1,
      loader: {
        async load(id) {
          loaderCalls.push(id);
          if (id === 'a') await gateA.promise;
          return { data: id };
        },
      },
    });
    const controllerB = createCancellationController();
    const promiseA = h.manager.load('a');
    await waitFor(() => loaderCalls.includes('a'));
    const promiseB = h.manager.load('b', { signal: controllerB.signal });
    await settle();
    expect(h.manager.getState('b')).toBe('Queued');
    expect(h.manager.getState('a')).toBe('Loading');
    controllerB.abort('cancel-b');
    let caughtB: unknown;
    try {
      await promiseB;
    } catch (error) {
      caughtB = error;
    }
    expect(isAssetCancelledError(caughtB)).toBe(true);
    await settle();
    expect(loaderCalls).toEqual(['a']);
    expect(h.manager.getState('b')).toBe('Unloaded');
    expect(h.manager.getRefCount('b')).toBe(0);
    expect(h.manager.getAssetInfo('b').failedStage).toBeUndefined();
    const cancelEvent = h.events.find((e) => e.type === 'load-cancelled');
    expect(cancelEvent).toBeDefined();
    if (cancelEvent?.type === 'load-cancelled') {
      expect(cancelEvent.assetId).toBe('b');
      expect(cancelEvent.pipelineAborted).toBe(true);
    }
    gateA.resolve();
    const handleA = await promiseA;
    expect(handleA.state).toBe('InUse');
    expect(h.manager.getState('a')).toBe('InUse');
    handleA.release();
  });

  test('Loading 阶段取消：abort signal、清理已占资源、无句柄泄漏、状态 Released', async () => {
    const controller = createCancellationController();
    let seenSignal: CancellationSignal | undefined;
    const h = makeManager(manifest, {
      loader: {
        async load(_id, context) {
          seenSignal = context.signal;
          return await new Promise<never>((_resolve, reject) => {
            context.signal.addEventListener?.('abort', () => reject(new Error('aborted')));
          });
        },
      },
    });
    const promise = h.manager.load('a', { signal: controller.signal });
    await waitFor(() => seenSignal !== undefined);
    controller.abort('cancel-loading');
    let caught: unknown;
    try {
      await promise;
    } catch (error) {
      caught = error;
    }
    expect(isAssetCancelledError(caught)).toBe(true);
    expect(seenSignal?.aborted).toBe(true);
    await settle();
    expect(h.manager.getState('a')).toBe('Released');
    expect(h.manager.getRefCount('a')).toBe(0);
    expect(h.manager.getAssetInfo('a').failedStage).toBeUndefined();
    expect(h.manager.getAssetInfo('a').lastError?.details).toMatchObject({ reason: 'cancelled' });
    expect(h.calls.decode).toEqual([]);
    expect(h.calls.upload).toEqual([]);
    expect(h.manager.getUnreleasedHandles()).toEqual([]);
    expect(h.manager.getMemoryStats().residentAssets).toBe(0);
    expect(h.manager.getLoadStats().loadsCancelled).toBe(1);
  });

  test('Decoded/上传阶段取消：abort uploader、清理 decoded 与迟到的 GPU resource', async () => {
    const controller = createCancellationController();
    const uploadGate = deferred<GpuUploadResult>();
    let uploadSignal: CancellationSignal | undefined;
    const released: unknown[] = [];
    const h = makeManager(manifest, {
      uploader: {
        async upload(_id, _decoded, context) {
          uploadSignal = context.signal;
          return await uploadGate.promise;
        },
        release(_id, resource) {
          released.push(resource);
        },
      },
    });
    const promise = h.manager.load('a', { signal: controller.signal });
    await waitFor(() => uploadSignal !== undefined);
    expect(h.manager.getState('a')).toBe('Decoded');
    // 上传中已登记 decode 内存
    expect(h.manager.getMemoryStats().categories.textures.measured?.value).toBe(40);
    controller.abort();
    let caught: unknown;
    try {
      await promise;
    } catch (error) {
      caught = error;
    }
    expect(isAssetCancelledError(caught)).toBe(true);
    expect(uploadSignal?.aborted).toBe(true);
    expect(h.manager.getState('a')).toBe('Released');
    expect(h.manager.getMemoryStats().residentAssets).toBe(0);
    expect(h.manager.getAssetInfo('a').memory).toEqual({});
    // 迟到的上传结果带 resource：必须立即 release，不登记表
    uploadGate.resolve({ resource: { id: 'late-gpu' }, measuredBytes: 80 });
    await settle();
    expect(released).toEqual([{ id: 'late-gpu' }]);
    expect(h.manager.getGpuLeaks()).toEqual([]);
    expect(h.manager.getUnreleasedHandles()).toEqual([]);
  });

  test('多个等待者中单个取消：只拒绝该等待者并减少其引用，底层加载继续', async () => {
    const gate = deferred<void>();
    const c1 = createCancellationController();
    const c2 = createCancellationController();
    let loaderCalls = 0;
    const h = makeManager(manifest, {
      loader: {
        async load() {
          loaderCalls += 1;
          await gate.promise;
          return { data: 'raw' };
        },
      },
    });
    const p1 = h.manager.load('a', { signal: c1.signal });
    const p2 = h.manager.load('a', { signal: c2.signal });
    await waitFor(() => loaderCalls === 1);
    expect(h.manager.getRefCount('a')).toBe(2);
    c1.abort('cancel-one');
    let caught1: unknown;
    try {
      await p1;
    } catch (error) {
      caught1 = error;
    }
    expect(isAssetCancelledError(caught1)).toBe(true);
    expect(h.manager.getRefCount('a')).toBe(1);
    expect(h.manager.getState('a')).toBe('Loading');
    expect(loaderCalls).toBe(1);
    gate.resolve();
    const handle2 = await p2;
    await settle();
    expect(loaderCalls).toBe(1);
    expect(h.calls.decode).toEqual(['a#1']);
    expect(h.calls.upload).toEqual(['a#1']);
    expect(handle2.state).toBe('InUse');
    expect(h.manager.getRefCount('a')).toBe(1);
    expect(h.manager.getUnreleasedHandles()).toHaveLength(1);
    const cancelEvent = h.events.find((e) => e.type === 'load-cancelled');
    if (cancelEvent?.type === 'load-cancelled') expect(cancelEvent.pipelineAborted).toBe(false);
    handle2.release();
    h.manager.evict('a');
  });

  test('全部等待者取消：底层加载中止并清理，迟到结果不继续 decode', async () => {
    const gate = deferred<void>();
    const c1 = createCancellationController();
    const c2 = createCancellationController();
    let loaderSignal: CancellationSignal | undefined;
    let loaderCalls = 0;
    const h = makeManager(manifest, {
      decoder: {
        async decode() {
          throw new Error('must not decode after cancel');
        },
      },
      loader: {
        async load(_id, context) {
          loaderCalls += 1;
          loaderSignal = context.signal;
          await gate.promise;
          return { data: 'late' };
        },
      },
    });
    const p1 = h.manager.load('a', { signal: c1.signal });
    const p2 = h.manager.load('a', { signal: c2.signal });
    await waitFor(() => loaderCalls === 1);
    c1.abort();
    await settle();
    expect(h.manager.getState('a')).toBe('Loading');
    expect(loaderSignal?.aborted).toBe(false);
    c2.abort();
    const results = await Promise.allSettled([p1, p2]);
    expect(results.every((r) => r.status === 'rejected')).toBe(true);
    expect(loaderSignal?.aborted).toBe(true);
    expect(h.manager.getState('a')).toBe('Released');
    expect(h.manager.getRefCount('a')).toBe(0);
    gate.resolve();
    await settle();
    expect(h.calls.decode).toEqual([]);
    expect(h.calls.upload).toEqual([]);
    expect(h.manager.getUnreleasedHandles()).toEqual([]);
    expect(h.manager.getLoadStats().loadsCancelled).toBe(1);
  });
});

describe('AssetManager：事件、dispose 与校验', () => {
  const manifest: AssetManifest = {
    assets: {
      a: { type: 'texture' },
      b: { type: 'json' },
      c: { type: 'binary' },
    },
  };

  test('阶段耗时使用注入 clock 统计', async () => {
    let now = 100;
    const h = makeManager(manifest, {
      clock: () => now,
      loader: {
        async load() {
          now += 5;
          return { data: 'raw', bytes: 10 };
        },
      },
      decoder: {
        async decode(id, data) {
          now += 7;
          return { value: { id, data }, bytes: 10 };
        },
      },
      uploader: {
        async upload(id) {
          now += 11;
          return { resource: { id }, measuredBytes: 10 };
        },
        release() {},
      },
    });
    const handle = await h.manager.load('a');
    const stats = h.manager.getLoadStats();
    expect(stats.stageDurationMs).toEqual({ download: 5, decode: 7, upload: 11 });
    expect(handle.state).toBe('InUse');
    handle.release();
    h.manager.evict('a');
  });

  test('事件回调抛错不破坏内部状态，计入 eventCallbackErrors', async () => {
    let stateCalls = 0;
    let eventCalls = 0;
    const h = makeManager(manifest, {
      onStateChange: () => {
        stateCalls += 1;
        throw new Error('state callback boom');
      },
      onEvent: () => {
        eventCalls += 1;
        throw new Error('event callback boom');
      },
    });
    const handle = await h.manager.load('a');
    expect(handle.state).toBe('InUse');
    expect(stateCalls).toBe(5);
    expect(eventCalls).toBe(5);
    const stats = h.manager.getLoadStats();
    expect(stats.eventCallbackErrors).toBe(10);
    expect(stats.lastCallbackError).toBe('event callback boom');
    handle.release();
    h.manager.evict('a');
    expect(h.manager.getState('a')).toBe('Released');
  });

  test('stateHistory 按 stateHistoryLimit 截断', async () => {
    const h = makeManager(manifest, { stateHistoryLimit: 3 });
    const handle = await h.manager.load('a');
    expect(h.manager.getStateHistory('a')).toHaveLength(3);
    expect(h.manager.getStateHistory('a').map((e) => e.to)).toEqual([
      'Decoded',
      'GpuReady',
      'InUse',
    ]);
    handle.release();
    h.manager.evict('a');
    expect(h.manager.getStateHistory('a')).toHaveLength(3);
    expect(h.manager.getStateHistory('a').at(-1)?.to).toBe('Released');
  });

  test('dispose：拒绝挂起等待者、释放全部资源/句柄/缓存、拒绝后续操作、幂等', async () => {
    const gate = deferred<void>();
    let loaderCallsForC = 0;
    let uploaderDisposed = 0;
    const h = makeManager(manifest, {
      loader: {
        async load(id) {
          if (id === 'c') {
            loaderCallsForC += 1;
            await gate.promise;
          }
          return { data: id };
        },
      },
      uploader: {
        async upload(id) {
          return { resource: { id }, measuredBytes: 10 };
        },
        release() {},
        dispose() {
          uploaderDisposed += 1;
        },
      },
    });
    const handleA = await h.manager.load('a');
    const pendingC = h.manager.load('c');
    await waitFor(() => loaderCallsForC === 1);
    expect(h.manager.getState('c')).toBe('Loading');
    expect(h.manager.getUnreleasedHandles()).toHaveLength(1);
    expect(h.manager.getGpuLeaks()).toHaveLength(1);

    h.manager.dispose();
    expect(uploaderDisposed).toBe(1);
    expect(h.manager.getState('a')).toBe('Released');
    expect(h.manager.getState('c')).toBe('Released');
    expect(h.manager.getState('b')).toBe('Unloaded');
    expect(handleA.released).toBe(true);
    expect(handleA.release()).toBeUndefined();
    expect(h.manager.release(handleA)).toBe(false);
    expect(h.manager.getUnreleasedHandles()).toEqual([]);
    expect(h.manager.getGpuLeaks()).toEqual([]);
    expect(h.manager.getGpuResources().stats().liveCount).toBe(0);
    expect(h.manager.getMemoryStats().residentAssets).toBe(0);
    expect(h.manager.getScopeList()).toEqual([]);
    expect(h.manager.getStats().disposed).toBe(true);
    expect(h.manager.getStats().pendingPipelines).toBe(0);

    let pendingError: unknown;
    try {
      await pendingC;
    } catch (error) {
      pendingError = error;
    }
    expect(pendingError).toBeInstanceOf(EngineError);
    expect((pendingError as EngineError).code).toBe('INVALID_STATE');
    gate.resolve();
    await settle();

    const expectDisposed = async (fn: () => Promise<unknown> | unknown) => {
      let caught: unknown;
      try {
        await fn();
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(EngineError);
      expect((caught as EngineError).code).toBe('INVALID_STATE');
    };
    await expectDisposed(() => h.manager.load('a'));
    await expectDisposed(() => h.manager.preload(['a']));
    await expectDisposed(() => h.manager.loadGroup('s', ['a']));
    await expectDisposed(() => h.manager.evict('a'));
    await expectDisposed(() => h.manager.setPressure('warning'));
    expect(h.manager.releaseScope('s')).toBe(0);
    // dispose 幂等
    h.manager.dispose();
    expect(uploaderDisposed).toBe(1);
  });

  test('注入的 GPU 表：dispose 只释放管理器自己的条目，外部登记条目不被误清', async () => {
    const sharedTable = new GpuResourceTable();
    let externalReleased = 0;
    const externalId = sharedTable.register({
      type: 'buffer',
      label: 'external',
      release: () => {
        externalReleased += 1;
      },
    });
    let uploaderReleased = 0;
    const h = makeManager(manifest, {
      gpuResources: sharedTable,
      uploader: {
        async upload(id) {
          return { resource: { id }, measuredBytes: 10 };
        },
        release() {
          uploaderReleased += 1;
        },
      },
    });
    const handle = await h.manager.load('a');
    expect(handle.state).toBe('InUse');
    expect(sharedTable.getLeaks()).toHaveLength(2);
    h.manager.dispose();
    expect(uploaderReleased).toBe(1);
    expect(externalReleased).toBe(0);
    expect(sharedTable.getLeaks().map((entry) => entry.id)).toEqual([externalId]);
    expect(sharedTable.isLive(externalId)).toBe(true);
    expect(sharedTable.release(externalId)).toBe(true);
    expect(externalReleased).toBe(1);
  });

  test('构造参数与操作参数校验（INVALID_ARGUMENT / NOT_FOUND / INVALID_STATE）', async () => {
    expect(() => new AssetManager({ manifest, loader: {} as AssetLoader, decoder: { decode: async () => ({ value: 1 }) } })).toThrow(
      /loader/,
    );
    expect(() => new AssetManager({ manifest, loader: { load: async () => ({ data: 1 }) }, decoder: {} as AssetDecoder })).toThrow(
      /decoder/,
    );
    expect(
      () =>
        new AssetManager({
          manifest: { assets: { a: { type: 'json', dependencies: ['missing'] } } },
          loader: { load: async () => ({ data: 1 }) },
          decoder: { decode: async () => ({ value: 1 }) },
        }),
    ).toThrow(/unregistered asset/);
    expect(
      () =>
        new AssetManager({
          manifest,
          loader: { load: async () => ({ data: 1 }) },
          decoder: { decode: async () => ({ value: 1 }) },
          retry: { maxAttempts: 0 },
        }),
    ).toThrow(/maxAttempts/);
    expect(
      () =>
        new AssetManager({
          manifest,
          loader: { load: async () => ({ data: 1 }) },
          decoder: { decode: async () => ({ value: 1 }) },
          lru: { maxEntries: 0 },
        }),
    ).toThrow(/maxEntries/);
    expect(
      () =>
        new AssetManager({
          manifest,
          loader: { load: async () => ({ data: 1 }) },
          decoder: { decode: async () => ({ value: 1 }) },
          clock: 5 as unknown as () => number,
        }),
    ).toThrow(/clock/);
    expect(
      () =>
        new AssetManager({
          manifest,
          loader: { load: async () => ({ data: 1 }) },
          decoder: { decode: async () => ({ value: 1 }) },
          maxConcurrentLoads: 0,
        }),
    ).toThrow(/maxConcurrentLoads/);
    expect(
      () =>
        new AssetManager({
          manifest,
          loader: { load: async () => ({ data: 1 }) },
          decoder: { decode: async () => ({ value: 1 }) },
          pressure: 'panic' as never,
        }),
    ).toThrow(/pressure/);

    const h = makeManager(manifest);
    let caught: unknown;
    try {
      await h.manager.load('ghost');
    } catch (error) {
      caught = error;
    }
    expect((caught as EngineError).code).toBe('NOT_FOUND');
    expect((caught as EngineError).details).toEqual({ assetId: 'ghost' });

    caught = undefined;
    try {
      await h.manager.load('a', { priority: Number.NaN });
    } catch (error) {
      caught = error;
    }
    expect((caught as EngineError).code).toBe('INVALID_ARGUMENT');

    caught = undefined;
    try {
      await h.manager.load('a', { scope: '   ' });
    } catch (error) {
      caught = error;
    }
    expect((caught as EngineError).code).toBe('INVALID_ARGUMENT');

    caught = undefined;
    try {
      await h.manager.load('a', { signal: { aborted: 'yes' } as unknown as CancellationSignal });
    } catch (error) {
      caught = error;
    }
    expect((caught as EngineError).code).toBe('INVALID_ARGUMENT');

    // 非 Idle 资源不允许 evict
    const handle = await h.manager.load('a');
    caught = undefined;
    try {
      h.manager.evict('a');
    } catch (error) {
      caught = error;
    }
    expect((caught as EngineError).code).toBe('INVALID_STATE');
    caught = undefined;
    try {
      h.manager.evict('ghost');
    } catch (error) {
      caught = error;
    }
    expect((caught as EngineError).code).toBe('NOT_FOUND');
    caught = undefined;
    try {
      h.manager.setPressure('panic' as never);
    } catch (error) {
      caught = error;
    }
    expect((caught as EngineError).code).toBe('INVALID_ARGUMENT');
    handle.release();
    h.manager.evict('a');
  });
});
