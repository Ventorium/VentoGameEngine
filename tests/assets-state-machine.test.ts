/**
 * 资源模块基础测试：八态状态机、manifest 校验、依赖图、MemoryStat/预算辅助、LRU、取消控制器。
 */

import { describe, expect, test } from 'bun:test';

import { EngineError, VirtualClock } from '../packages/core/src/index';
import {
  ASSET_STATE_TRANSITIONS,
  ASSET_STATES,
  ASSET_TYPE_MEMORY_CATEGORY,
  DEFAULT_LRU_MAX_ENTRIES,
  DEFAULT_MEMORY_BUDGET,
  DependencyGraph,
  LruTracker,
  addStatToAccumulator,
  assertAssetStateTransition,
  canTransitionAssetState,
  createCancellationController,
  createMemoryStat,
  createStatBucketAccumulator,
  emptyStatBucket,
  estimateResidentBytes,
  estimatedStat,
  finalizeStatBucket,
  findDependencyCycle,
  getAllowedTransitions,
  isAssetState,
  measuredStat,
  normalizeAssetManifest,
  normalizeMemoryStat,
  resolveLruOptions,
  resolveMemoryBudget,
  totalCategoryBudget,
} from '../packages/assets/src/index';
import type { AssetManifest } from '../packages/assets/src/index';

function expectEngineError(fn: () => unknown, code: string): EngineError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(EngineError);
    const engineError = error as EngineError;
    expect(engineError.code).toBe(code as never);
    expect(typeof engineError.hint).toBe('string');
    return engineError;
  }
  throw new Error('expected function to throw EngineError');
}

describe('八态资源状态机', () => {
  test('状态集合恰好是 8 态且转移表覆盖所有状态', () => {
    expect([...ASSET_STATES]).toEqual([
      'Unloaded',
      'Queued',
      'Loading',
      'Decoded',
      'GpuReady',
      'InUse',
      'Idle',
      'Released',
    ]);
    expect(Object.keys(ASSET_STATE_TRANSITIONS).sort()).toEqual([...ASSET_STATES].sort());
    for (const state of ASSET_STATES) {
      expect(ASSET_STATE_TRANSITIONS[state].length).toBeGreaterThan(0);
      expect(getAllowedTransitions(state)).toBe(ASSET_STATE_TRANSITIONS[state]);
    }
    expect(isAssetState('Idle')).toBe(true);
    expect(isAssetState('idle')).toBe(false);
    expect(isAssetState(3)).toBe(false);
  });

  test('完整转移表符合 04 文档 + 失败/取消/重载语义', () => {
    expect(ASSET_STATE_TRANSITIONS).toEqual({
      Unloaded: ['Queued'],
      Queued: ['Loading', 'Unloaded', 'Released'],
      Loading: ['Decoded', 'Released'],
      Decoded: ['GpuReady', 'Released'],
      GpuReady: ['InUse', 'Idle', 'Released'],
      InUse: ['Idle'],
      Idle: ['InUse', 'Released'],
      Released: ['Queued'],
    });
  });

  test('主链每一步合法；不得跳过阶段；InUse 不得直接 Released', () => {
    const chain = ['Unloaded', 'Queued', 'Loading', 'Decoded', 'GpuReady', 'InUse', 'Idle', 'Released'];
    for (let i = 0; i < chain.length - 1; i += 1) {
      const from = chain[i] as (typeof ASSET_STATES)[number];
      const to = chain[i + 1] as (typeof ASSET_STATES)[number];
      expect(canTransitionAssetState(from, to)).toBe(true);
    }
    expect(canTransitionAssetState('Unloaded', 'InUse')).toBe(false);
    expect(canTransitionAssetState('Loading', 'GpuReady')).toBe(false);
    expect(canTransitionAssetState('Decoded', 'InUse')).toBe(false);
    expect(canTransitionAssetState('InUse', 'Released')).toBe(false);
    expect(canTransitionAssetState('Released', 'InUse')).toBe(false);
    expect(canTransitionAssetState('Idle', 'Loading')).toBe(false);
    // Released 可复用：显式允许 Released → Queued
    expect(canTransitionAssetState('Released', 'Queued')).toBe(true);
  });

  test('非法转移抛 INVALID_STATE 且带 from/to', () => {
    expect(() => {
      assertAssetStateTransition('InUse', 'Released', 'asset "x"');
    }).toThrow(/Illegal asset state transition: InUse → Released/);
    const error = expectEngineError(
      () => assertAssetStateTransition('Loading', 'InUse'),
      'INVALID_STATE',
    );
    expect(error.details).toEqual({ from: 'Loading', to: 'InUse', context: undefined });
    expect(() => assertAssetStateTransition('Queued', 'Loading')).not.toThrow();
  });
});

describe('manifest 校验与规范化', () => {
  const validManifest: AssetManifest = {
    version: 2,
    assets: {
      'characters/player': {
        type: 'texture',
        estimatedBytes: { download: 100, decode: 400, gpu: 512 },
        metadata: { uid: 'a1b2c3d4' },
      },
      'maps/village': {
        type: 'json',
        dependencies: ['characters/player'],
        estimatedBytes: { decode: 64 },
      },
      'audio/bgm': { type: 'audio', category: 'audio', estimatedBytes: { decode: 2048 } },
      'custom/blob': { type: 'custom-type' },
    },
  };

  test('规范化：版本默认、分类映射、显式覆盖、冻结结构', () => {
    const normalized = normalizeAssetManifest(validManifest);
    expect(normalized.version).toBe(2);
    expect(normalized.assets['characters/player']?.category).toBe('textures');
    expect(normalized.assets['maps/village']?.category).toBe('cache');
    expect(normalized.assets['audio/bgm']?.category).toBe('audio');
    expect(normalized.assets['custom/blob']?.category).toBe('cache');
    expect(normalized.assets['maps/village']?.dependencies).toEqual(['characters/player']);
    expect(normalized.assets['characters/player']?.metadata).toEqual({ uid: 'a1b2c3d4' });
    expect(Object.isFrozen(normalized)).toBe(true);
    expect(Object.isFrozen(normalized.assets)).toBe(true);
    expect(Object.isFrozen(normalized.assets['characters/player']?.dependencies)).toBe(true);
    expect(ASSET_TYPE_MEMORY_CATEGORY.texture).toBe('textures');
    expect(ASSET_TYPE_MEMORY_CATEGORY.geometry).toBe('geometry');
    expect(ASSET_TYPE_MEMORY_CATEGORY.wasm).toBe('wasm');
    expect(ASSET_TYPE_MEMORY_CATEGORY.binary).toBe('cache');
  });

  test('显式 definition.id 与 key 一致时通过，不一致报 INVALID_ARGUMENT', () => {
    expect(() =>
      normalizeAssetManifest({ assets: { a: { id: 'a', type: 'binary' } } }),
    ).not.toThrow();
    const error = expectEngineError(
      () => normalizeAssetManifest({ assets: { a: { id: 'b', type: 'binary' } } }),
      'INVALID_ARGUMENT',
    );
    expect(error.details).toEqual({ assetId: 'a', declaredId: 'b' });
  });

  test('未注册依赖与重复依赖报 INVALID_ARGUMENT 并带 hint', () => {
    const missing = expectEngineError(
      () =>
        normalizeAssetManifest({
          assets: { a: { type: 'json', dependencies: ['ghost'] } },
        }),
      'INVALID_ARGUMENT',
    );
    expect(missing.details).toEqual({ assetId: 'a', missingDependency: 'ghost' });
    expect(missing.message).toContain('unregistered asset "ghost"');
    expect(missing.hint).toContain('ghost');

    const duplicate = expectEngineError(
      () =>
        normalizeAssetManifest({
          assets: {
            a: { type: 'json', dependencies: ['b', 'b'] },
            b: { type: 'binary' },
          },
        }),
      'INVALID_ARGUMENT',
    );
    expect(duplicate.details).toEqual({ assetId: 'a', dependency: 'b' });
    expect(duplicate.hint).toContain('重复');
  });

  test('循环依赖报 INVALID_ARGUMENT 且包含环路径（含自依赖）', () => {
    const cycle = expectEngineError(
      () =>
        normalizeAssetManifest({
          assets: {
            a: { type: 'json', dependencies: ['b'] },
            b: { type: 'json', dependencies: ['c'] },
            c: { type: 'json', dependencies: ['a'] },
          },
        }),
      'INVALID_ARGUMENT',
    );
    expect(cycle.message).toContain('a -> b -> c -> a');
    expect(cycle.details).toEqual({ cycle: ['a', 'b', 'c', 'a'] });
    expect(cycle.hint).toContain('无环');

    const self = expectEngineError(
      () => normalizeAssetManifest({ assets: { a: { type: 'json', dependencies: ['a'] } } }),
      'INVALID_ARGUMENT',
    );
    expect(self.details).toEqual({ cycle: ['a', 'a'] });
  });

  test('非法 id / 类型 / 分类 / 估算字节 / metadata 均报 INVALID_ARGUMENT', () => {
    expectEngineError(() => normalizeAssetManifest(null as unknown as AssetManifest), 'INVALID_ARGUMENT');
    expectEngineError(() => normalizeAssetManifest({ assets: [] as unknown as AssetManifest['assets'] }), 'INVALID_ARGUMENT');
    expectEngineError(() => normalizeAssetManifest({ version: 0, assets: {} }), 'INVALID_ARGUMENT');
    expectEngineError(() => normalizeAssetManifest({ version: 1.5, assets: {} }), 'INVALID_ARGUMENT');
    expectEngineError(() => normalizeAssetManifest({ assets: { '': { type: 'json' } } }), 'INVALID_ARGUMENT');
    expectEngineError(() => normalizeAssetManifest({ assets: { ' a': { type: 'json' } } }), 'INVALID_ARGUMENT');
    expectEngineError(() => normalizeAssetManifest({ assets: { 'a\u0001b': { type: 'json' } } }), 'INVALID_ARGUMENT');
    expectEngineError(
      () => normalizeAssetManifest({ assets: { ['__proto__']: { type: 'json' } } }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(() => normalizeAssetManifest({ assets: { a: 'not-object' as never } }), 'INVALID_ARGUMENT');
    expectEngineError(() => normalizeAssetManifest({ assets: { a: { type: '' } } }), 'INVALID_ARGUMENT');
    expectEngineError(() => normalizeAssetManifest({ assets: { a: { type: 42 as never } } }), 'INVALID_ARGUMENT');
    expectEngineError(
      () => normalizeAssetManifest({ assets: { a: { type: 'json', category: 'nope' as never } } }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => normalizeAssetManifest({ assets: { a: { type: 'json', dependencies: 'b' as never } } }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => normalizeAssetManifest({ assets: { a: { type: 'json', estimatedBytes: { decode: -1 } } } }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        normalizeAssetManifest({
          assets: { a: { type: 'json', estimatedBytes: { gpu: Number.NaN } } },
        }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => normalizeAssetManifest({ assets: { a: { type: 'json', metadata: [] as never } } }),
      'INVALID_ARGUMENT',
    );
  });
});

describe('依赖图 DependencyGraph', () => {
  const manifest = normalizeAssetManifest({
    assets: {
      root: { type: 'json', dependencies: ['left', 'right'] },
      left: { type: 'texture', dependencies: ['shared'] },
      right: { type: 'texture', dependencies: ['shared'] },
      shared: { type: 'geometry' },
      isolated: { type: 'binary' },
    },
  });
  const graph = new DependencyGraph(manifest);

  test('直接依赖与反向依赖', () => {
    expect(graph.has('root')).toBe(true);
    expect(graph.has('ghost')).toBe(false);
    expect(graph.dependenciesOf('root')).toEqual(['left', 'right']);
    expect(graph.dependenciesOf('ghost')).toEqual([]);
    expect(graph.dependentsOf('shared')).toEqual(['left', 'right']);
    expect(graph.dependentsOf('root')).toEqual([]);
  });

  test('传递依赖按“依赖在前”拓扑顺序去重', () => {
    expect(graph.transitiveDependencies(['root'])).toEqual([
      'shared',
      'left',
      'right',
      'root',
    ]);
    expect(graph.transitiveDependencies(['root'], { includeRoots: false })).toEqual([
      'shared',
      'left',
      'right',
    ]);
    expect(graph.transitiveDependencies(['left', 'right'])).toEqual(['shared', 'left', 'right']);
    expect(graph.transitiveDependencies([])).toEqual([]);
  });

  test('未知根 ID 抛 NOT_FOUND；直接构造带环 manifest 抛 INVALID_ARGUMENT', () => {
    const error = expectEngineError(() => graph.transitiveDependencies(['ghost']), 'NOT_FOUND');
    expect(error.details).toEqual({ assetId: 'ghost' });

    const cyclic = {
      version: 1,
      assets: {
        a: { id: 'a', type: 'json', dependencies: ['b'], category: 'cache' },
        b: { id: 'b', type: 'json', dependencies: ['a'], category: 'cache' },
      },
    } as const;
    const cycleError = expectEngineError(
      () => new DependencyGraph(cyclic as unknown as typeof manifest),
      'INVALID_ARGUMENT',
    );
    expect(cycleError.details).toEqual({ cycle: ['a', 'b', 'a'] });
  });

  test('findDependencyCycle 纯函数', () => {
    const edges = new Map<string, readonly string[]>([
      ['a', ['b']],
      ['b', ['c']],
      ['c', ['b']],
      ['d', []],
    ]);
    expect(findDependencyCycle(edges)).toEqual(['b', 'c', 'b']);
    expect(
      findDependencyCycle(
        new Map<string, readonly string[]>([
          ['a', ['b']],
          ['b', []],
        ]),
      ),
    ).toBeUndefined();
  });
});

describe('MemoryStat / 预算 / 桶聚合', () => {
  test('MemoryStat 区分 measured/estimated 并校验数值', () => {
    expect(measuredStat(100)).toEqual({ value: 100, source: 'measured', confidence: 'high' });
    expect(estimatedStat(200)).toEqual({ value: 200, source: 'estimated', confidence: 'low' });
    expect(createMemoryStat(5, 'estimated', 'high')).toEqual({
      value: 5,
      source: 'estimated',
      confidence: 'high',
    });
    expect(normalizeMemoryStat({ value: 3, source: 'measured' }, 'x')).toEqual({
      value: 3,
      source: 'measured',
      confidence: 'high',
    });
    expectEngineError(() => createMemoryStat(-1, 'measured'), 'INVALID_ARGUMENT');
    expectEngineError(() => createMemoryStat(Number.NaN, 'estimated'), 'INVALID_ARGUMENT');
    expectEngineError(
      () => createMemoryStat(1, 'guessed' as never),
      'INVALID_ARGUMENT',
    );
    expectEngineError(() => normalizeMemoryStat({ value: 1, source: 'nope' }, 'x'), 'INVALID_ARGUMENT');
    expectEngineError(() => normalizeMemoryStat(null, 'x'), 'INVALID_ARGUMENT');
  });

  test('默认预算与嵌套/扁平覆盖优先级', () => {
    expect(DEFAULT_MEMORY_BUDGET.total).toBe(128 * 1024 * 1024);
    expect(DEFAULT_MEMORY_BUDGET.categories).toEqual({
      textures: 64 * 1024 * 1024,
      audio: 16 * 1024 * 1024,
      geometry: 32 * 1024 * 1024,
      wasm: 16 * 1024 * 1024,
      cache: 32 * 1024 * 1024,
    });
    expect(resolveMemoryBudget()).toEqual(DEFAULT_MEMORY_BUDGET);
    expect(
      totalCategoryBudget({
        textures: 1,
        audio: 2,
        geometry: 3,
        wasm: 4,
        cache: 5,
      }),
    ).toBe(15);
    const flat = resolveMemoryBudget({ total: 1000, textures: 100, cache: 10 });
    expect(flat.total).toBe(1000);
    expect(flat.categories.textures).toBe(100);
    expect(flat.categories.cache).toBe(10);
    expect(flat.categories.audio).toBe(DEFAULT_MEMORY_BUDGET.categories.audio);
    const nested = resolveMemoryBudget({
      textures: 1,
      categories: { textures: 7, wasm: 9 },
    });
    expect(nested.categories.textures).toBe(7);
    expect(nested.categories.wasm).toBe(9);
    expect(nested.total).toBe(DEFAULT_MEMORY_BUDGET.total);
    expectEngineError(() => resolveMemoryBudget({ total: -1 }), 'INVALID_ARGUMENT');
    expectEngineError(() => resolveMemoryBudget({ cache: Number.POSITIVE_INFINITY }), 'INVALID_ARGUMENT');
    expectEngineError(() => resolveMemoryBudget({ categories: [] as never }), 'INVALID_ARGUMENT');
  });

  test('LRU 选项默认值与校验', () => {
    expect(resolveLruOptions()).toEqual({ maxEntries: DEFAULT_LRU_MAX_ENTRIES });
    expect(resolveLruOptions({ maxEntries: 2, maxIdleBytes: 0 })).toEqual({
      maxEntries: 2,
      maxIdleBytes: 0,
    });
    expectEngineError(() => resolveLruOptions({ maxEntries: 0 }), 'INVALID_ARGUMENT');
    expectEngineError(() => resolveLruOptions({ maxIdleBytes: -5 }), 'INVALID_ARGUMENT');
  });

  test('estimateResidentBytes：decode+gpu 优先，其次 download，缺失为 0', () => {
    expect(estimateResidentBytes({})).toBe(0);
    expect(estimateResidentBytes({ estimatedBytes: { download: 50 } })).toBe(50);
    expect(
      estimateResidentBytes({ estimatedBytes: { download: 50, decode: 10, gpu: 20 } }),
    ).toBe(30);
    expect(estimateResidentBytes({ estimatedBytes: { gpu: 20 } })).toBe(20);
    expect(estimateResidentBytes({ estimatedBytes: { decode: 10, download: 50 } })).toBe(10);
  });

  test('统计桶：measured/estimated 分开；混合 total 保守标记 estimated；unknown 单独计数', () => {
    const empty = finalizeStatBucket(createStatBucketAccumulator());
    expect(empty).toEqual({ measured: undefined, estimated: undefined, total: undefined, unknown: 0 });
    expect(emptyStatBucket()).toEqual(empty);

    const measuredOnly = createStatBucketAccumulator();
    addStatToAccumulator(measuredOnly, measuredStat(10));
    addStatToAccumulator(measuredOnly, measuredStat(5));
    expect(finalizeStatBucket(measuredOnly)).toEqual({
      measured: { value: 15, source: 'measured', confidence: 'high' },
      estimated: undefined,
      total: { value: 15, source: 'measured', confidence: 'high' },
      unknown: 0,
    });

    const mixed = createStatBucketAccumulator();
    addStatToAccumulator(mixed, measuredStat(10));
    addStatToAccumulator(mixed, estimatedStat(20));
    addStatToAccumulator(mixed, undefined);
    const result = finalizeStatBucket(mixed);
    expect(result.measured).toEqual({ value: 10, source: 'measured', confidence: 'high' });
    expect(result.estimated).toEqual({ value: 20, source: 'estimated', confidence: 'low' });
    // 混合值绝不标为 measured
    expect(result.total).toEqual({ value: 30, source: 'estimated', confidence: 'low' });
    expect(result.unknown).toBe(1);
  });
});

describe('LruTracker 与取消控制器', () => {
  test('LRU 按 (lastUsedAt, sequence) 排序并支持触碰与弹出', () => {
    const clock = new VirtualClock(100);
    const lru = new LruTracker();
    lru.insertOrTouch('a', 10, clock.now());
    lru.insertOrTouch('b', 20, clock.now());
    lru.insertOrTouch('c', 30, clock.now());
    expect(lru.list().map((e) => e.assetId)).toEqual(['a', 'b', 'c']);
    expect(lru.totalBytes()).toBe(60);
    // 同时间戳触碰 a，a 变为最新
    clock.advance(5);
    lru.insertOrTouch('a', 15, clock.now());
    expect(lru.list().map((e) => e.assetId)).toEqual(['b', 'c', 'a']);
    expect(lru.totalBytes()).toBe(65);
    expect(lru.peekOldest()?.assetId).toBe('b');
    expect(lru.popOldest()?.assetId).toBe('b');
    expect(lru.has('b')).toBe(false);
    expect(lru.has('a')).toBe(true);
    lru.remove('a');
    lru.clear();
    expect(lru.size).toBe(0);
    expect(lru.popOldest()).toBeUndefined();
  });

  test('取消控制器：aborted/reason 只读、监听器只触发一次、监听器异常隔离', () => {
    const controller = createCancellationController();
    expect(controller.signal.aborted).toBe(false);
    const calls: string[] = [];
    controller.signal.addEventListener?.('abort', () => calls.push('one'));
    controller.signal.addEventListener?.('abort', () => {
      calls.push('bad');
      throw new Error('listener boom');
    });
    controller.signal.addEventListener?.('abort', () => calls.push('two'));
    controller.abort('stop');
    expect(controller.signal.aborted).toBe(true);
    expect(controller.signal.reason).toBe('stop');
    expect(calls).toEqual(['one', 'bad', 'two']);
    controller.abort('again');
    expect(controller.signal.reason).toBe('stop');
    expect(calls).toEqual(['one', 'bad', 'two']);
  });
});
