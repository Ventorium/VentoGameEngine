/**
 * GPU Resource Manager（GpuResourceTable）独立测试：登记、幂等释放、Scope 释放、
 * 类型/Scope 统计、MemoryStat 字节来源、泄漏清单、异常隔离、与 AssetManager 集成。
 */

import { describe, expect, test } from 'bun:test';

import { EngineError, VirtualClock } from '../packages/core/src/index';
import { AssetManager, GpuResourceTable } from '../packages/assets/src/index';
import type { AssetManifest, GpuResourceRegistration } from '../packages/assets/src/index';

function expectCode(fn: () => unknown, code: string): EngineError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(EngineError);
    const engineError = error as EngineError;
    expect(engineError.code).toBe(code as never);
    expect(typeof engineError.hint).toBe('string');
    return engineError;
  }
  throw new Error(`expected ${code}`);
}

function makeRegister(overrides: Partial<GpuResourceRegistration> = {}): GpuResourceRegistration {
  return {
    type: 'texture',
    release: () => {},
    ...overrides,
  };
}

describe('GpuResourceTable：登记与校验', () => {
  test('register 返回唯一 ID、记录元数据与时间戳、支持 bytes 的实测/估算来源', () => {
    const clock = new VirtualClock(100);
    const table = new GpuResourceTable({ clock: () => clock.now() });
    const releasedA: string[] = [];
    const idA = table.register(
      makeRegister({
        type: 'texture',
        category: 'textures',
        scope: 'battle',
        label: 'hero-albedo',
        bytes: 1024, // number 默认按 estimated 处理
        release: () => releasedA.push('a'),
      }),
    );
    clock.advance(10);
    const idB = table.register(
      makeRegister({
        type: 'buffer',
        category: 'geometry',
        scope: 'battle',
        bytes: 2048,
        bytesSource: 'measured',
      }),
    );
    const idC = table.register(
      makeRegister({
        type: 'rendertarget',
        category: 'textures',
        bytes: { value: 4096, source: 'estimated', confidence: 'high' },
      }),
    );
    const idD = table.register(makeRegister({ type: 'pipeline', scope: 'menu' }));

    expect([idA, idB, idC, idD]).toEqual(['gpu-1', 'gpu-2', 'gpu-3', 'gpu-4']);
    const list = table.list();
    expect(list).toHaveLength(4);
    expect(list[0]).toEqual({
      id: idA,
      type: 'texture',
      category: 'textures',
      scope: 'battle',
      label: 'hero-albedo',
      bytes: { value: 1024, source: 'estimated', confidence: 'low' },
      createdAt: 100,
      released: false,
      releasedAt: undefined,
    });
    expect(list[1]?.bytes).toEqual({ value: 2048, source: 'measured', confidence: 'high' });
    expect(list[1]?.createdAt).toBe(110);
    expect(list[2]?.bytes).toEqual({ value: 4096, source: 'estimated', confidence: 'high' });
    expect(list[3]?.bytes).toBeUndefined();
    // number 必须显式 bytesSource='measured' 才标为实测
    expect(list[0]?.bytes?.source).toBe('estimated');

    clock.advance(5);
    expect(table.release(idA)).toBe(true);
    expect(table.get(idA)).toMatchObject({ released: true, releasedAt: 115 });
    expect(releasedA).toEqual(['a']);
    expect(table.list()).toHaveLength(4);
    expect(table.listLive().map((e) => e.id)).toEqual([idB, idC, idD]);
    expect(table.getLeaks().map((e) => e.id)).toEqual([idB, idC, idD]);
    expect(table.has(idA)).toBe(true);
    expect(table.isLive(idA)).toBe(false);
    expect(table.isLive(idB)).toBe(true);
    expect(table.isLive('nope')).toBe(false);
    expect(table.get('nope')).toBeUndefined();
  });

  test('非法登记与构造参数报 INVALID_ARGUMENT', () => {
    expectCode(() => new GpuResourceTable(null as never), 'INVALID_ARGUMENT');
    expectCode(() => new GpuResourceTable({ clock: 1 as never }), 'INVALID_ARGUMENT');
    expectCode(() => new GpuResourceTable({ idPrefix: '  ' }), 'INVALID_ARGUMENT');
    const table = new GpuResourceTable();
    expectCode(() => table.register(null as never), 'INVALID_ARGUMENT');
    expectCode(() => table.register(makeRegister({ type: '' })), 'INVALID_ARGUMENT');
    expectCode(() => table.register(makeRegister({ type: ' texture' })), 'INVALID_ARGUMENT');
    expectCode(
      () => table.register(makeRegister({ category: 'nope' as never })),
      'INVALID_ARGUMENT',
    );
    expectCode(() => table.register(makeRegister({ scope: '' })), 'INVALID_ARGUMENT');
    expectCode(() => table.register(makeRegister({ label: 5 as never })), 'INVALID_ARGUMENT');
    expectCode(
      () => table.register(makeRegister({ release: undefined as unknown as () => void })),
      'INVALID_ARGUMENT',
    );
    expectCode(() => table.register(makeRegister({ bytes: -1 })), 'INVALID_ARGUMENT');
    expectCode(() => table.register(makeRegister({ bytes: Number.NaN })), 'INVALID_ARGUMENT');
    expectCode(
      () => table.register(makeRegister({ bytes: { value: 1, source: 'fake' as never } })),
      'INVALID_ARGUMENT',
    );
    expectCode(
      () => table.register(makeRegister({ bytes: 1, bytesSource: 'guess' as never })),
      'INVALID_ARGUMENT',
    );
    expect(table.stats().liveCount).toBe(0);
  });
});

describe('GpuResourceTable：释放、Scope、统计与泄漏', () => {
  test('release 幂等（回调只调用一次）；未知 id 抛 NOT_FOUND', () => {
    let calls = 0;
    const table = new GpuResourceTable({ idPrefix: 'res' });
    const id = table.register(makeRegister({ release: () => { calls += 1; } }));
    expect(id).toBe('res-1');
    expect(table.release(id)).toBe(true);
    expect(table.release(id)).toBe(false);
    expect(table.release(id)).toBe(false);
    expect(calls).toBe(1);
    const error = expectCode(() => table.release('ghost'), 'NOT_FOUND');
    expect(error.details).toEqual({ gpuResourceId: 'ghost' });
    expect(table.getLeaks()).toEqual([]);
  });

  test('releaseScope 按 Scope 释放存活条目、返回数量、幂等，不影响其他 Scope', () => {
    const released: string[] = [];
    const table = new GpuResourceTable();
    const a = table.register(makeRegister({ scope: 'battle', label: 'a', release: () => released.push('a') }));
    const b = table.register(makeRegister({ scope: 'battle', label: 'b', release: () => released.push('b') }));
    const c = table.register(makeRegister({ scope: 'village', label: 'c', release: () => released.push('c') }));
    const d = table.register(makeRegister({ label: 'd', release: () => released.push('d') }));
    expect(table.releaseScope('battle')).toBe(2);
    expect(table.releaseScope('battle')).toBe(0);
    expect(released.sort()).toEqual(['a', 'b']);
    expect(table.isLive(a)).toBe(false);
    expect(table.isLive(b)).toBe(false);
    expect(table.isLive(c)).toBe(true);
    expect(table.isLive(d)).toBe(true);
    expect(table.releaseScope('village')).toBe(1);
    expect(released).toContain('c');
    expect(table.getLeaks().map((e) => e.id)).toEqual([d]);
    expectCode(() => table.releaseScope('  '), 'INVALID_ARGUMENT');
    // 已释放的条目再次 releaseScope 不会重复调用回调
    expect(table.releaseScope('battle')).toBe(0);
    expect(released.filter((x) => x === 'a')).toHaveLength(1);
  });

  test('stats 按类型/Scope 汇总存活资源的数量与 measured/estimated/unknown 字节', () => {
    const table = new GpuResourceTable();
    const tex1 = table.register(
      makeRegister({
        type: 'texture',
        scope: 'battle',
        bytes: { value: 100, source: 'measured', confidence: 'high' },
      }),
    );
    table.register(
      makeRegister({
        type: 'texture',
        scope: 'battle',
        bytes: { value: 50, source: 'estimated', confidence: 'low' },
      }),
    );
    table.register(makeRegister({ type: 'buffer', scope: 'battle', bytes: 200, bytesSource: 'measured' }));
    table.register(makeRegister({ type: 'buffer', scope: 'menu' })); // unknown bytes
    const releasedId = table.register(makeRegister({ type: 'texture', bytes: 9999 }));
    table.release(releasedId);

    const stats = table.stats();
    expect(stats.liveCount).toBe(4);
    expect(stats.releasedCount).toBe(1);
    expect(stats.releaseFailures).toBe(0);
    expect(stats.total.count).toBe(4);
    expect(stats.total.bytes.measured).toEqual({ value: 300, source: 'measured', confidence: 'high' });
    expect(stats.total.bytes.estimated).toEqual({ value: 50, source: 'estimated', confidence: 'low' });
    // 混合实测 + 估算 → total 保守标 estimated
    expect(stats.total.bytes.total).toEqual({ value: 350, source: 'estimated', confidence: 'low' });
    expect(stats.total.bytes.unknown).toBe(1);

    expect(stats.byType.texture?.count).toBe(2);
    expect(stats.byType.texture?.bytes.measured?.value).toBe(100);
    expect(stats.byType.texture?.bytes.estimated?.value).toBe(50);
    expect(stats.byType.texture?.bytes.total).toEqual({
      value: 150,
      source: 'estimated',
      confidence: 'low',
    });
    expect(stats.byType.buffer?.count).toBe(2);
    expect(stats.byType.buffer?.bytes.measured?.value).toBe(200);
    expect(stats.byType.buffer?.bytes.unknown).toBe(1);
    expect(stats.byType.buffer?.bytes.total?.source).toBe('measured');
    expect(stats.byScope.battle?.count).toBe(3);
    expect(stats.byScope.battle?.bytes.measured?.value).toBe(300);
    expect(stats.byScope.menu?.count).toBe(1);
    expect(stats.byScope.menu?.bytes.unknown).toBe(1);

    table.release(tex1);
    expect(table.stats().liveCount).toBe(3);
    expect(table.stats().byType.texture?.bytes.measured).toBeUndefined();
    expect(table.stats().byScope.battle?.count).toBe(2);
  });

  test('release 回调抛错不破坏内部状态：条目已释放、错误被记录、后续可继续', () => {
    const table = new GpuResourceTable();
    let badCalls = 0;
    const bad = table.register(
      makeRegister({
        type: 'buffer',
        release: () => {
          badCalls += 1;
          throw new Error('device lost');
        },
      }),
    );
    let goodCalls = 0;
    const good = table.register(makeRegister({ type: 'texture', release: () => { goodCalls += 1; } }));
    expect(table.release(bad)).toBe(true);
    expect(badCalls).toBe(1);
    expect(table.isLive(bad)).toBe(false);
    expect(table.release(bad)).toBe(false);
    expect(badCalls).toBe(1);
    expect(table.stats().releaseFailures).toBe(1);
    expect(table.stats().lastReleaseError).toBe('device lost');
    expect(table.release(good)).toBe(true);
    expect(goodCalls).toBe(1);
    expect(table.getLeaks()).toEqual([]);
  });

  test('clear 释放所有存活条目一次并清空表；释放失败信息重置', () => {
    const table = new GpuResourceTable();
    const released: string[] = [];
    table.register(makeRegister({ label: 'a', release: () => released.push('a') }));
    table.register(makeRegister({ label: 'b', release: () => released.push('b') }));
    table.register(
      makeRegister({
        label: 'bad',
        release: () => {
          throw new Error('boom');
        },
      }),
    );
    const firstRelease = table.register(makeRegister({ label: 'c', release: () => released.push('c') }));
    table.release(firstRelease);
    expect(table.stats().releaseFailures).toBe(0);
    const cleared = table.clear();
    expect(cleared).toBe(3); // 3 个仍存活（含抛错的）
    expect(released.sort()).toEqual(['a', 'b', 'c']);
    expect(table.list()).toEqual([]);
    expect(table.listLive()).toEqual([]);
    expect(table.getLeaks()).toEqual([]);
    expect(table.stats()).toMatchObject({
      liveCount: 0,
      releasedCount: 0,
      releaseFailures: 0,
      lastReleaseError: undefined,
    });
    expect(table.clear()).toBe(0);
  });

  test('独立登记未释放的条目出现在泄漏清单中', () => {
    const table = new GpuResourceTable();
    const leaked = table.register(makeRegister({ type: 'rendertarget', label: 'shadow-map', bytes: 512 }));
    const released = table.register(makeRegister({ type: 'texture', label: 'temp' }));
    table.release(released);
    const leaks = table.getLeaks();
    expect(leaks).toHaveLength(1);
    expect(leaks[0]?.id).toBe(leaked);
    expect(leaks[0]?.type).toBe('rendertarget');
    expect(leaks[0]?.label).toBe('shadow-map');
    expect(leaks[0]?.bytes).toEqual({ value: 512, source: 'estimated', confidence: 'low' });
    expect(leaks[0]?.released).toBe(false);
    table.release(leaked);
    expect(table.getLeaks()).toEqual([]);
  });
});

describe('GpuResourceTable 与 AssetManager 集成', () => {
  const manifest: AssetManifest = {
    assets: {
      tex: { type: 'texture', estimatedBytes: { decode: 40, gpu: 80 } },
      gpuOnly: { type: 'geometry' },
    },
  };

  test('uploader 返回的 resource 自动登记（类型/类别/Scope/label/bytes），释放时委托 uploader.release 且只调用一次', async () => {
    const table = new GpuResourceTable();
    const released: { id: string; resource: unknown }[] = [];
    let uploadCount = 0;
    const manager = new AssetManager({
      manifest,
      gpuResources: table,
      loader: { async load(id) { return { data: id, bytes: 20 }; } },
      decoder: { async decode(id, data) { return { value: { id, data }, bytes: 40 }; } },
      uploader: {
        async upload(id) {
          uploadCount += 1;
          return {
            resource: { kind: 'gpu-res', id },
            measuredBytes: 80,
            gpuResourceType: 'texture',
            gpuScope: 'battle',
            label: 'hero-albedo',
          };
        },
        release(id, resource) {
          released.push({ id, resource });
        },
      },
    });

    const handle = await manager.load('tex');
    expect(uploadCount).toBe(1);
    expect(table.listLive()).toHaveLength(1);
    const entry = table.listLive()[0];
    expect(entry).toMatchObject({
      type: 'texture',
      category: 'textures',
      scope: 'battle',
      label: 'hero-albedo',
      released: false,
    });
    expect(entry?.bytes).toEqual({ value: 80, source: 'measured', confidence: 'high' });
    expect(table.stats().byType.texture?.count).toBe(1);
    expect(table.stats().byScope.battle?.bytes.measured?.value).toBe(80);
    expect(manager.getGpuLeaks()).toHaveLength(1);
    expect(released).toEqual([]);

    // 通过表按 Scope 释放：uploader.release 被调用一次
    expect(table.releaseScope('battle')).toBe(1);
    expect(released).toEqual([{ id: 'tex', resource: { kind: 'gpu-res', id: 'tex' } }]);
    expect(table.getLeaks()).toEqual([]);
    // 资源仍 InUse，直到显式 release/evict；其后清理不应再次调用 uploader.release
    handle.release();
    manager.evict('tex');
    expect(manager.getState('tex')).toBe('Released');
    expect(released).toHaveLength(1);
    expect(table.getLeaks()).toEqual([]);
  });

  test('Idle 期间 GPU 条目仍存活，Idle → Released（evict/LRU）时释放；dispose 清空', async () => {
    const table = new GpuResourceTable();
    const releasedIds: string[] = [];
    const manager = new AssetManager({
      manifest,
      gpuResources: table,
      lru: { maxEntries: 1 },
      loader: { async load(id) { return { data: id }; } },
      decoder: { async decode(id, data) { return { value: { id, data }, bytes: 10 }; } },
      uploader: {
        async upload(id) {
          return { resource: { id }, estimatedBytes: 30, gpuResourceType: 'buffer' };
        },
        release(id) {
          releasedIds.push(id);
        },
      },
    });
    const first = await manager.load('tex');
    first.release();
    expect(manager.getState('tex')).toBe('Idle');
    expect(table.getLeaks()).toHaveLength(1);
    expect(table.getLeaks()[0]?.bytes?.source).toBe('estimated');
    manager.evict('tex');
    expect(releasedIds).toEqual(['tex']);
    expect(table.getLeaks()).toEqual([]);

    // LRU 触发释放
    const h1 = await manager.load('gpuOnly');
    h1.release();
    const h2 = await manager.load('tex');
    h2.release(); // maxEntries=1 → 淘汰 gpuOnly
    expect(manager.getState('gpuOnly')).toBe('Released');
    expect(manager.getState('tex')).toBe('Idle');
    expect(releasedIds).toEqual(['tex', 'gpuOnly']);

    // dispose 释放剩余
    manager.dispose();
    expect(manager.getState('tex')).toBe('Released');
    expect(releasedIds).toEqual(['tex', 'gpuOnly', 'tex']);
    expect(table.getLeaks()).toEqual([]);
    expect(table.stats().liveCount).toBe(0);
  });

  test('失败/取消的加载不留下 GPU 表条目或未释放资源', async () => {
    const table = new GpuResourceTable();
    const released: unknown[] = [];
    let uploads = 0;
    const manager = new AssetManager({
      manifest,
      gpuResources: table,
      retry: { maxAttempts: 1 },
      loader: { async load(id) { return { data: id }; } },
      decoder: { async decode(id, data) { return { value: { id, data }, bytes: 10 }; } },
      uploader: {
        async upload() {
          uploads += 1;
          return { resource: { id: 'res' }, measuredBytes: 10 };
        },
        release(_id, resource) {
          released.push(resource);
        },
      },
    });
    const cancel = new AbortController();
    cancel.abort();
    let caught: unknown;
    try {
      await manager.load('tex', { signal: cancel.signal });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(EngineError);
    expect(caught instanceof EngineError && caught.code).toBe('INVALID_STATE');
    expect(uploads).toBe(0);
    expect(released).toEqual([]);
    expect(table.getLeaks()).toEqual([]);
    expect(table.stats().liveCount).toBe(0);
  });
});
