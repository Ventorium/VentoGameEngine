/**
 * 预加载、Memory Budget、LRU、内存压力、MemoryStat 语义测试。
 */

import { describe, expect, test } from 'bun:test';

import { EngineError, VirtualClock } from '../packages/core/src/index';
import {
  AssetManager,
  createCancellationController,
  isAssetCancelledError,
} from '../packages/assets/src/index';
import type {
  AssetDecoder,
  AssetEvent,
  AssetLoader,
  AssetManifest,
  AssetUploader,
  CancellationSignal,
  MemoryBudgetInput,
} from '../packages/assets/src/index';

function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  let reject: (reason?: unknown) => void = () => {};
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function settle(times = 12): Promise<void> {
  for (let i = 0; i < times; i += 1) await Promise.resolve();
}

async function waitFor(predicate: () => boolean, maxTicks = 300): Promise<void> {
  for (let i = 0; i < maxTicks; i += 1) {
    if (predicate()) return;
    await Promise.resolve();
  }
  throw new Error('waitFor: condition not met');
}

interface EnvOptions {
  readonly loader?: AssetLoader;
  readonly decoder?: AssetDecoder;
  readonly uploader?: AssetUploader;
  readonly budget?: MemoryBudgetInput;
  readonly lru?: { maxEntries?: number; maxIdleBytes?: number };
  readonly maxConcurrentLoads?: number;
  readonly pressure?: 'normal' | 'warning' | 'critical';
  readonly clock?: () => number;
  readonly retry?: { maxAttempts?: number; baseDelayMs?: number; maxDelayMs?: number };
}

function makeEnv(manifest: AssetManifest, options: EnvOptions = {}) {
  const events: AssetEvent[] = [];
  const loads: string[] = [];
  const decodes: string[] = [];
  const uploads: string[] = [];
  const releases: string[] = [];
  const clock = new VirtualClock(0);
  const baseLoader: AssetLoader = options.loader ?? {
    async load(id) {
      return { data: `raw:${id}`, bytes: 10 };
    },
  };
  const baseDecoder: AssetDecoder = options.decoder ?? {
    async decode(id, data) {
      return { value: { id, data }, bytes: 30 };
    },
  };
  const baseUploader: AssetUploader = options.uploader ?? {
    async upload() {
      return {};
    },
    release() {},
  };
  const manager = new AssetManager({
    manifest,
    loader: {
      async load(id, context) {
        loads.push(id);
        return baseLoader.load(id, context);
      },
    },
    decoder: {
      async decode(id, data, context) {
        decodes.push(id);
        return baseDecoder.decode(id, data, context);
      },
    },
    uploader: {
      async upload(id, decoded, context) {
        uploads.push(id);
        return baseUploader.upload(id, decoded, context);
      },
      release(id, resource) {
        releases.push(id);
        baseUploader.release(id, resource);
      },
    },
    clock: options.clock ?? (() => clock.now()),
    ...(options.budget === undefined ? {} : { budget: options.budget }),
    ...(options.lru === undefined ? {} : { lru: options.lru }),
    ...(options.maxConcurrentLoads === undefined
      ? {}
      : { maxConcurrentLoads: options.maxConcurrentLoads }),
    ...(options.pressure === undefined ? {} : { pressure: options.pressure }),
    ...(options.retry === undefined ? {} : { retry: options.retry }),
    onEvent: (event) => events.push(event),
  });
  return { manager, events, loads, decodes, uploads, releases, clock };
}

async function expectEngineCode(fn: () => Promise<unknown> | unknown, code: string): Promise<EngineError> {
  try {
    await fn();
  } catch (error) {
    expect(error).toBeInstanceOf(EngineError);
    const engineError = error as EngineError;
    expect(engineError.code).toBe(code as never);
    expect(typeof engineError.hint).toBe('string');
    return engineError;
  }
  throw new Error(`expected rejection with code ${code}`);
}

describe('预加载：优先级、缓存命中、Scope 标签', () => {
  const manifest: AssetManifest = {
    assets: {
      blocker: { type: 'json' },
      low: { type: 'json' },
      high: { type: 'json' },
      c: { type: 'json' },
    },
  };

  test('预加载进入优先级队列：高优先级先加载；完成后为 Idle 且 load 命中缓存不重复加载', async () => {
    const blockerGate = deferred<void>();
    const env = makeEnv(manifest, {
      maxConcurrentLoads: 1,
      loader: {
        async load(id, context) {
          if (id === 'blocker') await blockerGate.promise;
          if (id === 'c' && context.attempt > 1) throw new Error('unexpected retry');
          return { data: `raw:${id}`, bytes: 10 };
        },
      },
    });
    const blockerPromise = env.manager.load('blocker');
    await waitFor(() => env.loads.includes('blocker'));
    expect(env.manager.getState('blocker')).toBe('Loading');

    const lowPromise = env.manager.preload(['low'], { priority: 1 });
    const highPromise = env.manager.preload(['high'], { priority: 10, scope: 'battle' });
    const cPromise = env.manager.load('c', { priority: 50 });
    await settle();
    expect(env.manager.getState('low')).toBe('Queued');
    expect(env.manager.getState('high')).toBe('Queued');
    expect(env.manager.getState('c')).toBe('Queued');
    expect(env.loads).toEqual(['blocker']);

    blockerGate.resolve();
    const blockerHandle = await blockerPromise;
    await Promise.all([lowPromise, highPromise]);
    const cHandle = await cPromise;
    expect(env.loads).toEqual(['blocker', 'c', 'high', 'low']);
    expect(env.manager.getState('high')).toBe('Idle');
    expect(env.manager.getState('low')).toBe('Idle');
    expect(env.manager.getRefCount('high')).toBe(0);
    expect(env.manager.getAssetInfo('high').ownerScopes).toEqual(['battle']);
    expect(env.manager.hasScope('battle')).toBe(true);
    expect(env.manager.getUnreleasedHandles().map((h) => h.assetId)).toEqual(['blocker', 'c']);
    expect(env.manager.getStats().memory.idleEntries).toBe(2);

    // 命中 Idle 缓存：Idle → InUse（cache-hit），不再调用 loader/decoder/uploader
    const loadsBefore = env.loads.length;
    const decodesBefore = env.decodes.length;
    const hit = await env.manager.load('high');
    expect(hit.state).toBe('InUse');
    expect(env.loads.length).toBe(loadsBefore);
    expect(env.decodes.length).toBe(decodesBefore);
    expect(env.manager.getStateHistory('high').at(-1)).toMatchObject({
      from: 'Idle',
      to: 'InUse',
      reason: 'cache-hit',
    });
    expect(env.manager.getMemoryStats().idleEntries).toBe(1);
    hit.release();
    expect(env.manager.getState('high')).toBe('Idle');

    // preload scope 只是元数据标签：releaseScope 不释放引用也不淘汰缓存，只清除标签
    expect(env.manager.releaseScope('battle')).toBe(0);
    expect(env.manager.getAssetInfo('high').ownerScopes).toEqual([]);
    expect(env.manager.hasScope('battle')).toBe(false);
    expect(env.manager.getState('high')).toBe('Idle');

    blockerHandle.release();
    cHandle.release();
    for (const id of ['blocker', 'low', 'high', 'c']) {
      if (env.manager.getState(id) === 'Idle' || env.manager.getState(id) === 'InUse') {
        if (env.manager.getState(id) === 'InUse') throw new Error(`unexpected InUse: ${id}`);
        env.manager.evict(id);
      }
    }
    expect(env.manager.getMemoryStats().residentAssets).toBe(0);
  });

  test('preload 空列表/已缓存资源立即完成；preloadGroup 透传 scope', async () => {
    const env = makeEnv(manifest);
    await env.manager.preload([]);
    expect(env.loads).toEqual([]);
    const groupPromise = env.manager.preloadGroup('battle', ['low', 'high']);
    await groupPromise;
    expect(env.manager.getState('low')).toBe('Idle');
    expect(env.manager.getState('high')).toBe('Idle');
    expect(env.manager.getAssetInfo('low').ownerScopes).toEqual(['battle']);
    expect(env.manager.getAssetInfo('high').ownerScopes).toEqual(['battle']);
    const loadsBefore = env.loads.length;
    await env.manager.preloadGroup('battle', ['low', 'high']);
    expect(env.loads.length).toBe(loadsBefore);
    expect(env.manager.getLoadStats().preloadsAccepted).toBe(1);
    env.manager.evict('low');
    env.manager.evict('high');
  });
});

describe('预加载预算约束', () => {
  const manifest: AssetManifest = {
    assets: {
      big: { type: 'texture', estimatedBytes: { decode: 60, gpu: 40 } },
      big2: { type: 'texture', estimatedBytes: { decode: 60, gpu: 40 } },
      dep: { type: 'geometry', estimatedBytes: { decode: 20 } },
      root: { type: 'json', dependencies: ['dep'], estimatedBytes: { decode: 30 } },
      free: { type: 'json' },
      zero: { type: 'json' },
    },
  };

  test('canPreload / preload 使用估算字节对照 cache 预算；超预算拒绝并带 required/available/category', async () => {
    const env = makeEnv(manifest, {
      budget: { cache: 120 },
      decoder: { async decode(id, data, context) { return { value: { id, data }, bytes: context.assetId === 'big' ? 100 : 10 }; } },
    });
    const check = env.manager.canPreload('big');
    expect(check).toMatchObject({
      allowed: true,
      required: 100,
      available: 120,
      pressure: 'normal',
      reason: 'allowed',
      ids: ['big'],
    });
    await env.manager.preload('big');
    expect(env.manager.getState('big')).toBe('Idle');
    expect(env.manager.getMemoryStats().preloadReservedBytes).toBe(0);
    expect(env.manager.getMemoryStats().categories.cache.total).toEqual({
      value: 100,
      source: 'measured',
      confidence: 'high',
    });

    // 剩余 cache 预算 20，big2 需要 100 → 拒绝（不静默降级、不改变 big2/big 状态）
    const check2 = env.manager.canPreload('big2');
    expect(check2).toEqual({
      allowed: false,
      required: 100,
      available: 20,
      pressure: 'normal',
      reason: 'budget',
      ids: ['big2'],
    });
    const error = await expectEngineCode(() => env.manager.preload('big2'), 'OUT_OF_MEMORY');
    expect(error.details).toMatchObject({
      required: 100,
      available: 20,
      category: 'cache',
      pressure: 'normal',
      ids: ['big2'],
    });
    expect(error.hint).toContain('cache');
    expect(env.manager.getState('big2')).toBe('Unloaded');
    expect(env.loads).toEqual(['big']);
    const rejected = env.events.find((e) => e.type === 'preload-rejected');
    expect(rejected).toBeDefined();
    if (rejected?.type === 'preload-rejected') {
      expect(rejected.reason).toBe('budget');
      expect(rejected.ids).toEqual(['big2']);
    }
    expect(env.manager.getLoadStats().preloadsRejected).toBe(1);
    expect(env.manager.getLoadStats().preloadsAccepted).toBe(1);

    // 依赖闭包也计入预加载体积：root 需要 dep 20 + root 30 = 50 > 可用 20
    const closureError = await expectEngineCode(() => env.manager.preload('root'), 'OUT_OF_MEMORY');
    expect(closureError.details).toMatchObject({ required: 50, available: 20, category: 'cache' });
    expect(env.manager.getState('root')).toBe('Unloaded');
    expect(env.manager.getState('dep')).toBe('Unloaded');

    // 淘汰 big 后 cache 可用 120，闭包 50 允许；依赖先加载
    env.manager.evict('big');
    expect(env.manager.getMemoryStats().categories.cache.total).toBeUndefined();
    await env.manager.preload('root');
    expect(env.manager.getState('root')).toBe('Idle');
    expect(env.manager.getState('dep')).toBe('InUse'); // root 持有 dep 引用
    expect(env.manager.getRefCount('dep')).toBe(1);
    expect(env.loads).toEqual(['big', 'dep', 'root']);
    expect(env.manager.getMemoryStats().preloadReservedBytes).toBe(0);
    // 淘汰 root → dep 进 Idle
    env.manager.evict('root');
    expect(env.manager.getState('dep')).toBe('Idle');
    env.manager.evict('dep');
    expect(env.manager.getMemoryStats().residentAssets).toBe(0);
  });

  test('未知 ID 的预加载拒绝（NOT_FOUND + preload-rejected invalid）且不消耗预算', async () => {
    const env = makeEnv(manifest, { budget: { cache: 120 } });
    const error = await expectEngineCode(() => env.manager.preload(['free', 'ghost']), 'NOT_FOUND');
    expect(error.details).toEqual({ assetId: 'ghost' });
    expect(env.manager.getState('free')).toBe('Unloaded');
    expect(env.loads).toEqual([]);
    const rejected = env.events.find((e) => e.type === 'preload-rejected');
    if (rejected?.type === 'preload-rejected') expect(rejected.reason).toBe('invalid');
    await expectEngineCode(() => Promise.resolve(env.manager.canPreload('ghost')), 'NOT_FOUND');
  });

  test('Warning 降低预加载额度（剩余 50%）并清理超过 50% 的 Idle 缓存；Critical 拒绝预加载并清空 Idle', async () => {
    const manifest2: AssetManifest = {
      assets: {
        a: { type: 'texture', estimatedBytes: { decode: 30 } },
        b: { type: 'texture', estimatedBytes: { decode: 30 } },
        c: { type: 'texture', estimatedBytes: { decode: 30 } },
        keep: { type: 'texture' },
        big: { type: 'texture', estimatedBytes: { decode: 100 } },
        zero: { type: 'json' },
      },
    };
    const env = makeEnv(manifest2, {
      budget: { cache: 100 },
      decoder: { async decode(id, data) { return { value: { id, data }, bytes: id === 'big' ? 100 : 30 }; } },
    });
    env.clock.advance(1);
    await env.manager.preload('a');
    env.clock.advance(1);
    await env.manager.preload('b');
    env.clock.advance(1);
    await env.manager.preload('c');
    expect(env.manager.getMemoryStats().idleEntries).toBe(3);
    expect(env.manager.getMemoryStats().categories.cache.measured?.value).toBe(90);

    // InUse 资源不受压力驱逐
    const keepHandle = await env.manager.load('keep');
    expect(env.manager.getState('keep')).toBe('InUse');

    env.manager.setPressure('warning');
    expect(env.manager.getPressure()).toBe('warning');
    const pressureEvent = env.events.find((e) => e.type === 'pressure-change');
    expect(pressureEvent).toMatchObject({ type: 'pressure-change', from: 'normal', to: 'warning' });
    // cache 90 > 50 → 按 LRU 淘汰 a (60>50) 与 b (30<=50)
    expect(env.manager.getState('a')).toBe('Released');
    expect(env.manager.getState('b')).toBe('Released');
    expect(env.manager.getState('c')).toBe('Idle');
    expect(env.manager.getState('keep')).toBe('InUse');
    const evictEvents = env.events.filter((e) => e.type === 'lru-evict');
    expect(evictEvents.map((e) => (e.type === 'lru-evict' ? `${e.assetId}:${e.reason}` : ''))).toEqual([
      'a:pressure-warning',
      'b:pressure-warning',
    ]);

    // warning 下可用额 = floor((100 - 30) * 0.5) = 35；big 需要 100 → 拒绝（reason=budget）
    const warningCheck = env.manager.canPreload('big');
    expect(warningCheck).toMatchObject({
      allowed: false,
      required: 100,
      available: 35,
      pressure: 'warning',
      reason: 'budget',
    });
    await expectEngineCode(() => env.manager.preload('big'), 'OUT_OF_MEMORY');

    // Critical：清空 Idle（c），InUse（keep）保留；新 preload 因压力直接拒绝
    env.manager.setPressure('critical');
    expect(env.manager.getState('c')).toBe('Released');
    expect(env.manager.getState('keep')).toBe('InUse');
    expect(env.manager.getMemoryStats().idleEntries).toBe(0);
    const criticalError = await expectEngineCode(() => env.manager.preload('big'), 'OUT_OF_MEMORY');
    expect(criticalError.details).toMatchObject({
      required: 100,
      available: 0,
      category: 'cache',
      pressure: 'critical',
    });
    const pressureRejected = env.events
      .filter((e) => e.type === 'preload-rejected')
      .at(-1);
    if (pressureRejected?.type === 'preload-rejected') {
      expect(pressureRejected.reason).toBe('pressure');
    }
    // 即使估算为 0，Critical 下需要实际加载的预加载也被拒绝（停止非必要加载）
    await expectEngineCode(() => env.manager.preload('zero'), 'OUT_OF_MEMORY');
    // 已驻留资源的 preload 无新加载工作 → 允许
    await env.manager.preload('keep');
    // Critical 下普通 load 仍可继续（受预算约束）
    const extra = await env.manager.load('zero');
    expect(extra.state).toBe('InUse');
    extra.release();
    // Critical 下归零立即被淘汰
    await settle();
    expect(env.manager.getState('zero')).toBe('Released');
    expect(env.manager.getGpuLeaks()).toEqual([]);
    // keep 释放后同样立即被淘汰
    keepHandle.release();
    expect(env.manager.getState('keep')).toBe('Released');

    // 恢复正常后预设预算恢复可用
    env.manager.setPressure('normal');
    expect(env.manager.canPreload('big').allowed).toBe(true);
    await env.manager.preload('big');
    expect(env.manager.getState('big')).toBe('Idle');
    env.manager.evict('big');
  });
});

describe('LRU 缓存与预算逐出', () => {
  const manifest: AssetManifest = {
    assets: {
      a: { type: 'texture', estimatedBytes: { decode: 12 } },
      b: { type: 'texture', estimatedBytes: { decode: 12 } },
      c: { type: 'texture', estimatedBytes: { decode: 12 } },
      d: { type: 'texture', estimatedBytes: { decode: 12 } },
    },
  };

  test('maxEntries 淘汰最久未使用；缓存命中刷新 LRU 顺序；释放 GPU 资源', async () => {
    const env = makeEnv(manifest, {
      lru: { maxEntries: 2 },
      decoder: { async decode(id, data) { return { value: { id, data }, bytes: 10 }; } },
      uploader: {
        async upload(id) {
          return { resource: { id } };
        },
        release() {},
      },
    });
    env.clock.advance(1);
    await env.manager.preload('a');
    env.clock.advance(1);
    await env.manager.preload('b');
    env.clock.advance(1);
    await env.manager.preload('c'); // 3 > 2 → 淘汰 a
    expect(env.manager.getState('a')).toBe('Released');
    expect(env.manager.getState('b')).toBe('Idle');
    expect(env.manager.getState('c')).toBe('Idle');
    const firstEvict = env.events.find((e) => e.type === 'lru-evict');
    if (firstEvict?.type === 'lru-evict') {
      expect(firstEvict.assetId).toBe('a');
      expect(firstEvict.reason).toBe('max-entries');
      expect(firstEvict.bytes).toBe(10);
    }
    // 命中 b 并释放：b 变为最新
    const bHandle = await env.manager.load('b');
    expect(env.loads.filter((id) => id === 'b')).toHaveLength(1);
    bHandle.release();
    env.clock.advance(5);
    await env.manager.preload('d'); // 插入 d 后 [c, b, d] > 2 → 淘汰 c
    expect(env.manager.getState('c')).toBe('Released');
    expect(env.manager.getState('b')).toBe('Idle');
    expect(env.manager.getState('d')).toBe('Idle');
    expect(env.releases).toContain('a');
    expect(env.releases).toContain('c');
    expect(env.manager.getLoadStats().evictions).toBe(2);
    env.manager.evict('b');
    env.manager.evict('d');
    expect(env.manager.getMemoryStats().residentAssets).toBe(0);
  });

  test('maxIdleBytes 与 cache 预算逐出（按 LRU 顺序）', async () => {
    const env = makeEnv(manifest, {
      lru: { maxIdleBytes: 25 },
      budget: { cache: 1000 },
      decoder: { async decode(id, data) { return { value: { id, data }, bytes: 12 }; } },
    });
    env.clock.advance(1);
    await env.manager.preload('a');
    env.clock.advance(1);
    await env.manager.preload('b'); // 24 <= 25
    expect(env.manager.getState('a')).toBe('Idle');
    expect(env.manager.getState('b')).toBe('Idle');
    env.clock.advance(1);
    await env.manager.preload('c'); // 36 > 25 → 淘汰 a (24 <= 25)
    expect(env.manager.getState('a')).toBe('Released');
    expect(env.manager.getState('b')).toBe('Idle');
    expect(env.manager.getState('c')).toBe('Idle');
    const evict = env.events.find((e) => e.type === 'lru-evict');
    if (evict?.type === 'lru-evict') expect(evict.reason).toBe('max-idle-bytes');

    // cache 预算：预加载 2 个后无法再预加载第 3 个；通过前台加载后释放触发 cache-budget 淘汰
    const budgetEnv = makeEnv(manifest, {
      budget: { cache: 25 },
      loader: { async load(id) { return { data: id, bytes: 5 }; } },
      decoder: { async decode(id, data) { return { value: { id, data }, bytes: 12 }; } },
    });
    budgetEnv.clock.advance(1);
    await budgetEnv.manager.preload('a');
    budgetEnv.clock.advance(1);
    await budgetEnv.manager.preload('b'); // cache 24 ≤ 25
    await expectEngineCode(() => budgetEnv.manager.preload('c'), 'OUT_OF_MEMORY');
    // 前台加载 c（texture 类别预算充足）并释放 → Idle cache 36 > 25 → 淘汰 a
    const cHandle = await budgetEnv.manager.load('c');
    expect(cHandle.state).toBe('InUse');
    budgetEnv.clock.advance(1);
    cHandle.release();
    expect(budgetEnv.manager.getState('a')).toBe('Released');
    expect(budgetEnv.manager.getState('b')).toBe('Idle');
    expect(budgetEnv.manager.getState('c')).toBe('Idle');
    const cacheEvict = budgetEnv.events.filter((e) => e.type === 'lru-evict');
    expect(cacheEvict.map((e) => (e.type === 'lru-evict' ? `${e.assetId}:${e.reason}` : ''))).toEqual([
      'a:cache-budget',
    ]);
  });

  test('前台 load 预算准入：超类别/总量预算拒绝（OUT_OF_MEMORY + details），不调用 loader', async () => {
    const manifest2: AssetManifest = {
      assets: {
        tex: { type: 'texture', estimatedBytes: { decode: 40, gpu: 40 } },
        json: { type: 'json', estimatedBytes: { decode: 80 } },
      },
    };
    const catEnv = makeEnv(manifest2, { budget: { textures: 50, cache: 1000, total: 1000 } });
    const catError = await expectEngineCode(() => catEnv.manager.load('tex'), 'OUT_OF_MEMORY');
    expect(catError.details).toMatchObject({
      required: 80,
      available: 50,
      category: 'textures',
      assetId: 'tex',
    });
    expect(catEnv.loads).toEqual([]);
    expect(catEnv.manager.getState('tex')).toBe('Unloaded');
    expect(catEnv.manager.getRefCount('tex')).toBe(0);
    expect(catEnv.manager.getUnreleasedHandles()).toEqual([]);

    const totalEnv = makeEnv(manifest2, { budget: { textures: 1000, cache: 1000, total: 50 } });
    const totalError = await expectEngineCode(() => totalEnv.manager.load('tex'), 'OUT_OF_MEMORY');
    expect(totalError.details).toMatchObject({
      required: 80,
      available: 50,
      category: 'total',
      assetCategory: 'textures',
      assetId: 'tex',
    });
    expect(totalEnv.loads).toEqual([]);
    expect(totalEnv.manager.getState('tex')).toBe('Unloaded');
  });

  test('前台 load 为总量预算先淘汰 Idle LRU 再准入', async () => {
    const manifest2: AssetManifest = {
      assets: {
        old: { type: 'json', estimatedBytes: { decode: 60 } },
        fresh: { type: 'texture', estimatedBytes: { decode: 70 } },
      },
    };
    const env = makeEnv(manifest2, {
      budget: { total: 120, cache: 1000, textures: 1000 },
      decoder: { async decode(id, data) { return { value: { id, data }, bytes: id === 'old' ? 60 : 70 }; } },
    });
    await env.manager.preload('old');
    expect(env.manager.getState('old')).toBe('Idle');
    expect(env.manager.getMemoryStats().total.measured?.value).toBe(60);
    const freshHandle = await env.manager.load('fresh');
    expect(freshHandle.state).toBe('InUse');
    expect(env.manager.getState('old')).toBe('Released');
    expect(env.manager.getMemoryStats().total.measured?.value).toBe(70);
    const evictEvent = env.events.find((e) => e.type === 'lru-evict');
    if (evictEvent?.type === 'lru-evict') {
      expect(evictEvent.assetId).toBe('old');
      expect(evictEvent.reason).toBe('total-budget');
    }
    freshHandle.release();
    env.manager.evict('fresh');
  });

  test('实际值超过估算时记录 budget-exceeded 事件且不伪造成 measured 以外的来源', async () => {
    const manifest2: AssetManifest = {
      assets: { t: { type: 'texture', estimatedBytes: { decode: 60, gpu: 40 } } },
    };
    const env = makeEnv(manifest2, {
      budget: { total: 120, textures: 150, cache: 1000 },
      decoder: { async decode(id, data) { return { value: { id, data }, bytes: 150 }; } },
      uploader: {
        async upload(id) {
          return { resource: { id }, measuredBytes: 80 };
        },
        release() {},
      },
    });
    const handle = await env.manager.load('t');
    expect(handle.state).toBe('InUse');
    const stats = env.manager.getMemoryStats();
    expect(stats.categories.textures.measured?.value).toBe(230);
    expect(stats.total.measured?.value).toBe(230);
    const budgetEvents = env.events.filter((e) => e.type === 'budget-exceeded');
    expect(budgetEvents.map((e) => (e.type === 'budget-exceeded' ? e.category : ''))).toEqual([
      'textures',
      'total',
    ]);
    handle.release();
    // 超过 total 预算的 Idle 资源在释放时被 LRU 立即淘汰
    expect(env.manager.getState('t')).toBe('Released');
    expect(env.manager.getMemoryStats().residentAssets).toBe(0);
  });
});

describe('MemoryStat：measured / estimated 区分与 unknown', () => {
  test('估算值全部标 estimated（保留 confidence），不冒充 measured；混合桶 total 标 estimated', async () => {
    const manifest: AssetManifest = {
      assets: {
        est: { type: 'texture', estimatedBytes: { download: 500, decode: 300, gpu: 200 } },
        real: { type: 'texture', estimatedBytes: { download: 100, decode: 40, gpu: 80 } },
        unknown: { type: 'binary' },
      },
    };
    let unknownCalls = 0;
    const env = makeEnv(manifest, {
      loader: {
        async load(id) {
          if (id === 'est') return { data: 'raw', estimatedBytes: 400 };
          if (id === 'real') return { data: 'raw', bytes: 90 };
          unknownCalls += 1;
          return { data: 'raw' };
        },
      },
      decoder: {
        async decode(id, data) {
          if (id === 'est') return { value: data, estimatedBytes: 250, confidence: 'high' };
          if (id === 'real') return { value: data, bytes: 40 };
          return { value: data };
        },
      },
      uploader: {
        async upload(id) {
          if (id === 'est') return { resource: { id }, estimatedBytes: 150 };
          if (id === 'real') return { resource: { id }, measuredBytes: 80 };
          return {};
        },
        release() {},
      },
    });

    const estHandle = await env.manager.load('est');
    const estInfo = env.manager.getAssetInfo('est');
    expect(estInfo.memory.download).toEqual({
      value: 400,
      source: 'estimated',
      confidence: 'low',
    });
    expect(estInfo.memory.decode).toEqual({
      value: 250,
      source: 'estimated',
      confidence: 'high',
    });
    expect(estInfo.memory.gpu).toEqual({
      value: 150,
      source: 'estimated',
      confidence: 'low',
    });
    const estStats = env.manager.getMemoryStats();
    expect(estStats.categories.textures.measured).toBeUndefined();
    expect(estStats.categories.textures.estimated).toEqual({
      value: 400,
      source: 'estimated',
      confidence: 'low',
    });
    expect(estStats.categories.textures.total).toEqual({
      value: 400,
      source: 'estimated',
      confidence: 'low',
    });
    expect(estStats.stages.download.estimated?.value).toBe(400);
    expect(estStats.stages.decode.estimated?.value).toBe(250);
    expect(estStats.stages.gpu.estimated?.value).toBe(150);

    const realHandle = await env.manager.load('real');
    const realInfo = env.manager.getAssetInfo('real');
    expect(realInfo.memory.download).toEqual({ value: 90, source: 'measured', confidence: 'high' });
    expect(realInfo.memory.decode).toEqual({ value: 40, source: 'measured', confidence: 'high' });
    expect(realInfo.memory.gpu).toEqual({ value: 80, source: 'measured', confidence: 'high' });

    // 混合桶：real measured 120 + est estimated 400 → measured/estimated 分开；total 保守标 estimated
    const mixed = env.manager.getMemoryStats();
    expect(mixed.categories.textures.measured).toEqual({
      value: 120,
      source: 'measured',
      confidence: 'high',
    });
    expect(mixed.categories.textures.estimated?.value).toBe(400);
    expect(mixed.categories.textures.total).toEqual({
      value: 520,
      source: 'estimated',
      confidence: 'low',
    });
    expect(mixed.stages.download.measured?.value).toBe(90);
    expect(mixed.stages.download.estimated?.value).toBe(400);
    expect(mixed.stages.download.total?.source).toBe('estimated');

    // unknown：没有任何字节来源 → 不编造数值，只计入 unknown
    const unknownHandle = await env.manager.load('unknown');
    expect(unknownCalls).toBe(1);
    expect(env.manager.getAssetInfo('unknown').memory).toEqual({});
    const withUnknown = env.manager.getMemoryStats();
    expect(withUnknown.categories.cache.total).toBeUndefined();
    expect(withUnknown.categories.cache.measured).toBeUndefined();
    expect(withUnknown.categories.cache.estimated).toBeUndefined();
    expect(withUnknown.categories.cache.unknown).toBe(1);
    expect(withUnknown.total.unknown).toBe(1);
    expect(withUnknown.stages.download.unknown).toBe(1);
    expect(withUnknown.stages.decode.unknown).toBe(1);
    expect(withUnknown.stages.gpu.unknown).toBe(1);

    estHandle.release();
    realHandle.release();
    unknownHandle.release();
    env.manager.evict('est');
    env.manager.evict('real');
    env.manager.evict('unknown');
    expect(env.manager.getMemoryStats().residentAssets).toBe(0);
    expect(env.manager.getMemoryStats().total.unknown).toBe(0);
  });

  test('Idle 资源归入 cache 桶并从原类别移除；命中缓存回到原类别', async () => {
    const manifest: AssetManifest = {
      assets: { tex: { type: 'texture' } },
    };
    const env = makeEnv(manifest, {
      decoder: { async decode(id, data) { return { value: { id, data }, bytes: 40 }; } },
      uploader: {
        async upload(id) {
          return { resource: { id }, measuredBytes: 80 };
        },
        release() {},
      },
    });
    const handle = await env.manager.load('tex');
    let stats = env.manager.getMemoryStats();
    expect(stats.categories.textures.measured?.value).toBe(120);
    expect(stats.categories.cache.total).toBeUndefined();
    expect(stats.total.measured?.value).toBe(120);
    handle.release();
    stats = env.manager.getMemoryStats();
    expect(stats.categories.textures.total).toBeUndefined();
    expect(stats.categories.cache.measured?.value).toBe(120);
    expect(stats.total.measured?.value).toBe(120);
    expect(stats.idleEntries).toBe(1);

    const hit = await env.manager.load('tex');
    stats = env.manager.getMemoryStats();
    expect(stats.categories.textures.measured?.value).toBe(120);
    expect(stats.categories.cache.total).toBeUndefined();
    expect(stats.idleEntries).toBe(0);
    expect(env.loads).toEqual(['tex']);
    hit.release();
    env.manager.evict('tex');
    stats = env.manager.getMemoryStats();
    expect(stats.total.total).toBeUndefined();
    expect(stats.total.unknown).toBe(0);
    expect(stats.residentAssets).toBe(0);
  });
});

describe('预加载取消与失败回滚', () => {
  const manifest: AssetManifest = {
    assets: {
      a: { type: 'texture', estimatedBytes: { decode: 10 } },
      b: { type: 'texture', estimatedBytes: { decode: 10 } },
      blocker: { type: 'json', estimatedBytes: { decode: 5 } },
    },
  };

  test('排队阶段取消预加载：移出队列、不调用 loader、回 Unloaded、释放预算预留', async () => {
    const blockerGate = deferred<void>();
    const controller = createCancellationController();
    const env = makeEnv(manifest, {
      maxConcurrentLoads: 1,
      budget: { cache: 1000 },
      loader: {
        async load(id, context) {
          if (id === 'blocker') await blockerGate.promise;
          expect(context.attempt).toBe(1);
          return { data: id, bytes: 10 };
        },
      },
    });
    const blockerPromise = env.manager.load('blocker');
    await waitFor(() => env.loads.includes('blocker'));
    const preloadPromise = env.manager.preload(['a', 'b'], {
      signal: controller.signal,
      priority: 5,
    });
    await settle();
    expect(env.manager.getState('a')).toBe('Queued');
    expect(env.manager.getState('b')).toBe('Queued');
    expect(env.manager.getMemoryStats().preloadReservedBytes).toBeGreaterThan(0);
    controller.abort('cancel-preload');
    let caught: unknown;
    try {
      await preloadPromise;
    } catch (error) {
      caught = error;
    }
    expect(isAssetCancelledError(caught)).toBe(true);
    expect(env.manager.getState('a')).toBe('Unloaded');
    expect(env.manager.getState('b')).toBe('Unloaded');
    expect(env.manager.getRefCount('a')).toBe(0);
    expect(env.manager.getMemoryStats().preloadReservedBytes).toBe(0);
    expect(env.manager.getLoadStats().preloadsCancelled).toBe(1);
    await settle();
    expect(env.loads).toEqual(['blocker']);
    const cancels = env.events.filter((e) => e.type === 'load-cancelled');
    expect(cancels.length).toBeGreaterThanOrEqual(2);
    expect(env.manager.getUnreleasedHandles()).toEqual([]);
    // 取消后释放的预算可重新预加载
    blockerGate.resolve();
    const blockerHandle = await blockerPromise;
    blockerHandle.release();
    env.manager.evict('blocker');
    await env.manager.preload(['a', 'b']);
    expect(env.manager.getState('a')).toBe('Idle');
    expect(env.manager.getState('b')).toBe('Idle');
    env.manager.evict('a');
    env.manager.evict('b');
  });

  test('预取消 signal：preload 立即拒绝、emit preload-rejected(cancelled)、不预留预算', async () => {
    const controller = createCancellationController();
    controller.abort('stop');
    const env = makeEnv(manifest, { budget: { cache: 1000 } });
    let caught: unknown;
    try {
      await env.manager.preload(['a'], { signal: controller.signal });
    } catch (error) {
      caught = error;
    }
    expect(isAssetCancelledError(caught)).toBe(true);
    expect(env.manager.getState('a')).toBe('Unloaded');
    expect(env.loads).toEqual([]);
    expect(env.manager.getMemoryStats().preloadReservedBytes).toBe(0);
    expect(env.manager.getLoadStats().preloadsCancelled).toBe(1);
    const rejected = env.events.find((e) => e.type === 'preload-rejected');
    expect(rejected).toBeDefined();
    if (rejected?.type === 'preload-rejected') expect(rejected.reason).toBe('cancelled');
  });

  test('加载中取消预加载：abort loader 信号、迟到结果丢弃、无半成品状态', async () => {
    const controller = createCancellationController();
    const gate = deferred<void>();
    let loaderSignal: CancellationSignal | undefined;
    const env = makeEnv(manifest, {
      budget: { cache: 1000 },
      loader: {
        async load(_id, context) {
          loaderSignal = context.signal;
          await gate.promise;
          return { data: 'late', bytes: 10 };
        },
      },
    });
    const promise = env.manager.preload('a', { signal: controller.signal });
    await waitFor(() => loaderSignal !== undefined);
    expect(env.manager.getState('a')).toBe('Loading');
    expect(env.manager.getMemoryStats().preloadReservedBytes).toBeGreaterThan(0);
    controller.abort();
    let caught: unknown;
    try {
      await promise;
    } catch (error) {
      caught = error;
    }
    expect(isAssetCancelledError(caught)).toBe(true);
    await settle();
    expect(loaderSignal?.aborted).toBe(true);
    expect(env.manager.getState('a')).toBe('Released');
    expect(env.manager.getMemoryStats().preloadReservedBytes).toBe(0);
    expect(env.manager.getMemoryStats().residentAssets).toBe(0);
    gate.resolve();
    await settle();
    expect(env.decodes).toEqual([]);
    expect(env.uploads).toEqual([]);
    expect(env.manager.getState('a')).toBe('Released');
    expect(env.manager.getUnreleasedHandles()).toEqual([]);
  });

  test('预加载部分失败回滚：兄弟等待者被取消，无残留 Loading/引用/预留', async () => {
    const goodGate = deferred<void>();
    let goodSignal: CancellationSignal | undefined;
    const env = makeEnv(manifest, {
      budget: { cache: 1000 },
      loader: {
        async load(id, context) {
          if (id === 'a') {
            goodSignal = context.signal;
            await goodGate.promise;
            return { data: 'good', bytes: 10 };
          }
          throw new Error('bad asset');
        },
      },
      retry: { maxAttempts: 1 },
    });
    const promise = env.manager.preload(['a', 'b']);
    await waitFor(() => env.loads.includes('b') && goodSignal !== undefined);
    let caught: unknown;
    try {
      await promise;
    } catch (error) {
      caught = error;
    }
    const error = caught as EngineError;
    expect(error.code).toBe('INTERNAL');
    expect(error.details).toMatchObject({ assetId: 'b', stage: 'download' });
    await settle();
    expect(goodSignal?.aborted).toBe(true);
    expect(env.manager.getState('b')).toBe('Released');
    expect(env.manager.getState('a')).toBe('Released');
    expect(env.manager.getRefCount('a')).toBe(0);
    expect(env.manager.getRefCount('b')).toBe(0);
    expect(env.manager.getMemoryStats().preloadReservedBytes).toBe(0);
    expect(env.manager.getMemoryStats().residentAssets).toBe(0);
    expect(env.manager.getUnreleasedHandles()).toEqual([]);
    goodGate.resolve();
    await settle();
    expect(env.decodes).toEqual([]);
    expect(env.manager.getState('a')).toBe('Released');
    expect(env.manager.getGpuLeaks()).toEqual([]);
  });

  test('Critical 压力下淘汰 Idle 依赖链；InUse 不被强制释放', async () => {
    const manifest2: AssetManifest = {
      assets: {
        root: { type: 'json', dependencies: ['dep'] },
        dep: { type: 'texture' },
        keep: { type: 'json' },
      },
    };
    const env = makeEnv(manifest2, {
      uploader: {
        async upload(id) {
          if (id === 'dep') return { resource: { id }, measuredBytes: 20 };
          return {};
        },
        release() {},
      },
    });
    await env.manager.preload('root');
    expect(env.manager.getState('root')).toBe('Idle');
    expect(env.manager.getState('dep')).toBe('InUse');
    const keepHandle = await env.manager.load('keep');
    expect(env.manager.getState('keep')).toBe('InUse');
    expect(env.manager.getGpuLeaks()).toHaveLength(1);
    env.manager.setPressure('critical');
    expect(env.manager.getState('root')).toBe('Released');
    expect(env.manager.getState('dep')).toBe('Released');
    expect(env.manager.getState('keep')).toBe('InUse');
    expect(env.manager.getGpuLeaks()).toEqual([]);
    expect(env.manager.getMemoryStats().residentAssets).toBe(1);
    keepHandle.release();
    expect(env.manager.getState('keep')).toBe('Released');
    expect(env.manager.getMemoryStats().residentAssets).toBe(0);
  });
});
