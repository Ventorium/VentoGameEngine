/**
 * P1 切片：RenderGraph × TransientTargetPool 集成（ADR-0021）。
 *
 * 覆盖：
 * - TransientTargetSpec 类型守卫、共享匹配键（transientTargetMatchKey）；
 * - 单 Pass / 多 Pass 写后读共享临时目标、同键多写串行、混合 concrete + transient；
 * - addPass 校验（重叠 / 重复 / isScreen / 非法描述符 / 缺池 / fallback 链）；
 * - compile 纯计划（不 acquire、不改池统计、不发事件、池设备绑定校验）；
 * - disabled / 未选中 fallback 跳过 transient 声明，降级选中 fallback 正常执行；
 * - 失败路径：Pass 抛错 abort + 池归还、acquire / beginFrame 早失败、池收尾错误优先级。
 */

import { describe, expect, test } from 'bun:test';

import { EngineError, EventBus } from '../packages/core/src/index';
import {
  estimateRenderTargetBytes,
  NullGraphicsDevice,
  resolveRenderTargetDescriptor,
  TransientTargetPool,
  type GraphicsDegradedEvent,
  type GraphicsEvents,
  type RenderContext,
  type RenderTarget,
  type RenderTargetDescriptor,
} from '../packages/graphics/src/index';
import {
  isTransientTargetSpec,
  RenderGraph,
  type RenderPass,
  type RenderPassTarget,
  type RenderTargetRef,
  type TransientTargetSpec,
} from '../packages/graphics/src/api/render-graph';
import { transientTargetMatchKey } from '../packages/graphics/src/api/transient-targets';

function expectEngineError(fn: () => unknown, code: EngineError['code']): EngineError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(EngineError);
    const engineError = error as EngineError;
    expect(engineError.code).toBe(code);
    expect(engineError.hint).toBeDefined();
    expect(engineError.hint?.length ?? 0).toBeGreaterThan(0);
    return engineError;
  }
  throw new Error(`expected EngineError(${code}) to be thrown`);
}

function renderPass(
  name: string,
  target: RenderPassTarget,
  inputs: readonly RenderTargetRef[],
  execute: (context: RenderContext) => void = () => {},
  extra: Partial<RenderPass> = {},
): RenderPass {
  return { name, target, inputs, enabled: true, execute, ...extra };
}

function targetDesc(overrides: Partial<RenderTargetDescriptor> = {}): RenderTargetDescriptor {
  return { width: 16, height: 8, colorFormat: 'RGBA8', ...overrides };
}

function transient(overrides: Partial<RenderTargetDescriptor> = {}): TransientTargetSpec {
  return { transient: targetDesc(overrides) };
}

function singleTarget(target: RenderTarget | readonly RenderTarget[]): RenderTarget {
  if (Array.isArray(target)) return target[0] as RenderTarget;
  return target as RenderTarget;
}

const EMPTY_POOL_STATS = {
  frameOpen: false,
  live: 0,
  bytes: 0,
  inUse: 0,
  created: 0,
  reused: 0,
  released: 0,
  destroyed: 0,
  disposed: false,
};

describe('RenderGraph × TransientTargetPool — 类型守卫与共享匹配键', () => {
  test('isTransientTargetSpec：仅对象含非 null 对象 transient 且无 number id 时为 true', () => {
    const device = new NullGraphicsDevice();
    const concrete = device.createRenderTarget(targetDesc());

    expect(isTransientTargetSpec(concrete)).toBe(false);
    expect(isTransientTargetSpec(transient())).toBe(true);
    expect(isTransientTargetSpec({ transient: null })).toBe(false);
    expect(isTransientTargetSpec({ transient: 'x' })).toBe(false);
    expect(isTransientTargetSpec({ id: concrete.id, transient: targetDesc() })).toBe(false);
    expect(isTransientTargetSpec(null)).toBe(false);
  });

  test('transientTargetMatchKey：label / isScreen 不参与，默认值等价，与池 acquire 规则一致', () => {
    const device = new NullGraphicsDevice();
    const pool = new TransientTargetPool(device);
    expect(pool.device).toBe(device);

    const resolved = resolveRenderTargetDescriptor({
      width: 16,
      height: 8,
      colorFormat: 'RGBA8',
      label: 'a',
    });
    const key = transientTargetMatchKey(resolved);

    expect(
      transientTargetMatchKey(
        resolveRenderTargetDescriptor({
          width: 16,
          height: 8,
          colorFormat: 'RGBA8',
          label: 'b',
        }),
      ),
    ).toBe(key);
    expect(transientTargetMatchKey({ ...resolved, isScreen: true })).toBe(key);
    expect(
      transientTargetMatchKey({
        width: 16,
        height: 8,
        colorFormat: 'RGBA8',
        depthFormat: null,
        sampleCount: 1,
        mipmaps: false,
        filter: 'linear',
        wrap: 'clamp-to-edge',
      }),
    ).toBe(key);
    expect(
      transientTargetMatchKey(
        resolveRenderTargetDescriptor({
          width: 16,
          height: 8,
          colorFormat: 'RGBA8',
          filter: 'nearest',
        }),
      ),
    ).not.toBe(key);

    const concrete = device.createRenderTarget(targetDesc());
    expect(transientTargetMatchKey(concrete)).toBe(
      transientTargetMatchKey(resolveRenderTargetDescriptor(targetDesc())),
    );

    pool.beginFrame();
    const first = pool.acquire({ ...targetDesc(), label: 'a' });
    pool.release(first);
    pool.endFrame();

    pool.beginFrame();
    const second = pool.acquire({ ...targetDesc(), label: 'b', isScreen: false });
    expect(second).toBe(first);
    expect(transientTargetMatchKey(second)).toBe(transientTargetMatchKey(first));
    pool.release(second);
    pool.endFrame();
  });
});

describe('RenderGraph × TransientTargetPool — 执行生命周期', () => {
  test('单 Pass 使用 transient target：收到具体 RenderTarget，帧后归还，下帧同描述符复用、不同描述符新建', () => {
    const device = new NullGraphicsDevice();
    const pool = new TransientTargetPool(device);
    const desc = targetDesc({ width: 16, height: 8, label: 'bloom' });
    const log: string[] = [];
    let seen: RenderTarget | undefined;

    const graph = new RenderGraph({ transientPool: pool }).addPass(
      renderPass('write', { transient: desc }, [], (ctx) => {
        log.push('write');
        seen = singleTarget(ctx.target);
      }),
    );

    const report = graph.execute(device);
    expect(log).toEqual(['write']);
    expect(report.executed).toEqual(['write']);
    expect(seen).toBeDefined();
    expect(seen!.id).toBeGreaterThan(0);
    expect(seen!.width).toBe(16);
    expect(seen!.height).toBe(8);
    expect(seen!.isScreen).toBe(false);
    expect(pool.getStats()).toEqual({
      frameOpen: false,
      live: 1,
      bytes: estimateRenderTargetBytes(desc),
      inUse: 0,
      created: 1,
      reused: 0,
      released: 1,
      destroyed: 0,
      disposed: false,
    });
    expect(device.getStats()).toMatchObject({
      framesStarted: 1,
      framesSubmitted: 1,
      framesPresented: 1,
      framesAborted: 0,
      passesExecuted: 1,
    });

    // 下一帧同描述符（label 不同）复用同一目标。
    let seenNext: RenderTarget | undefined;
    const reuseGraph = new RenderGraph({ transientPool: pool }).addPass(
      renderPass('write', transient({ width: 16, height: 8, label: 'other' }), [], (ctx) => {
        seenNext = singleTarget(ctx.target);
      }),
    );
    reuseGraph.execute(device);
    expect(seenNext).toBe(seen);
    expect(pool.getStats()).toMatchObject({
      frameOpen: false,
      live: 1,
      inUse: 0,
      created: 1,
      reused: 1,
      released: 2,
      destroyed: 0,
    });

    // 不同描述符新建目标；上一帧未再 acquire 的旧目标在 endFrame 被销毁。
    let seenOther: RenderTarget | undefined;
    const otherGraph = new RenderGraph({ transientPool: pool }).addPass(
      renderPass('write', transient({ width: 32, height: 8 }), [], (ctx) => {
        seenOther = singleTarget(ctx.target);
      }),
    );
    otherGraph.execute(device);
    expect(seenOther).not.toBe(seen);
    expect(pool.getStats()).toMatchObject({
      frameOpen: false,
      live: 1,
      inUse: 0,
      created: 2,
      reused: 1,
      released: 3,
      destroyed: 1,
    });
  });

  test('两 Pass 写后读同一 transient 描述符：共享同一目标、拓扑先写后读、仅 acquire 一次', () => {
    const device = new NullGraphicsDevice();
    const pool = new TransientTargetPool(device);
    const screen = device.getScreenRenderTarget();
    const log: string[] = [];
    let written: RenderTarget | undefined;
    let readInput: RenderTarget | undefined;

    const graph = new RenderGraph({ transientPool: pool })
      // 读者声明在前，但必须排到写入者之后。
      .addPass(
        renderPass('read', screen, [transient({ label: 'read' })], (ctx) => {
          log.push('read');
          readInput = ctx.inputs[0];
        }),
      )
      .addPass(
        renderPass('write', transient({ label: 'write' }), [], (ctx) => {
          log.push('write');
          written = singleTarget(ctx.target);
        }),
      );

    const plan = graph.compile(device);
    expect(plan.passes.map((planned) => planned.name)).toEqual(['write', 'read']);
    expect(pool.getStats()).toEqual(EMPTY_POOL_STATS);

    const report = graph.execute(device);
    expect(log).toEqual(['write', 'read']);
    expect(report.executed).toEqual(['write', 'read']);
    expect(written).toBeDefined();
    expect(readInput).toBe(written);
    expect(readInput!.isScreen).toBe(false);
    expect(pool.getStats()).toMatchObject({
      frameOpen: false,
      live: 1,
      inUse: 0,
      created: 1,
      reused: 0,
      released: 1,
      destroyed: 0,
    });
    expect(device.getStats()).toMatchObject({
      framesStarted: 1,
      framesSubmitted: 1,
      framesPresented: 1,
      passesExecuted: 2,
    });
  });

  test('同一 transient 键多次写入按声明顺序串行，读者依赖最后写入者', () => {
    const device = new NullGraphicsDevice();
    const pool = new TransientTargetPool(device);
    const screen = device.getScreenRenderTarget();
    const log: string[] = [];
    const observed: RenderTarget[] = [];
    const key = () => transient({ width: 32, height: 16, colorFormat: 'RGBA8' });

    const graph = new RenderGraph({ transientPool: pool })
      .addPass(
        renderPass('read', screen, [key()], (ctx) => {
          log.push('read');
          observed.push(ctx.inputs[0]!);
        }),
      )
      .addPass(
        renderPass('write-a', key(), [], (ctx) => {
          log.push('write-a');
          observed.push(singleTarget(ctx.target));
        }),
      )
      .addPass(
        renderPass('write-b', key(), [], (ctx) => {
          log.push('write-b');
          observed.push(singleTarget(ctx.target));
        }),
      );

    const plan = graph.compile(device);
    expect(plan.passes.map((planned) => planned.name)).toEqual(['write-a', 'write-b', 'read']);

    const report = graph.execute(device);
    expect(log).toEqual(['write-a', 'write-b', 'read']);
    expect(report.executed).toEqual(['write-a', 'write-b', 'read']);
    expect(new Set(observed).size).toBe(1);
    expect(pool.getStats()).toMatchObject({
      frameOpen: false,
      live: 1,
      inUse: 0,
      created: 1,
      reused: 0,
      released: 1,
    });
  });

  test('混合 concrete + transient：Pass A 写 transient，Pass B 输出 screen 并采样同一 transient', () => {
    const device = new NullGraphicsDevice();
    const pool = new TransientTargetPool(device);
    const screen = device.getScreenRenderTarget();
    let produced: RenderTarget | undefined;
    let sampled: RenderTarget | undefined;
    let presentedTarget: RenderTarget | undefined;

    const graph = new RenderGraph({ transientPool: pool })
      .addPass(
        renderPass('present', screen, [transient({ label: 'read' })], (ctx) => {
          presentedTarget = singleTarget(ctx.target);
          sampled = ctx.inputs[0];
        }),
      )
      .addPass(
        renderPass('world', transient({ label: 'write' }), [], (ctx) => {
          produced = singleTarget(ctx.target);
        }),
      );

    const report = graph.execute(device);
    expect(report.executed).toEqual(['world', 'present']);
    expect(presentedTarget).toBe(screen);
    expect(produced).toBeDefined();
    expect(sampled).toBe(produced);
    expect(sampled!.isScreen).toBe(false);
    expect(pool.getStats()).toMatchObject({
      frameOpen: false,
      live: 1,
      inUse: 0,
      created: 1,
      released: 1,
    });
    expect(device.getStats()).toMatchObject({
      framesStarted: 1,
      framesSubmitted: 1,
      framesPresented: 1,
      passesExecuted: 2,
    });
  });

  test('数组目标形态：单元素 [transient] 执行保留数组形态；混合 [screen, transient] 通过 addPass / compile', () => {
    const device = new NullGraphicsDevice();
    const pool = new TransientTargetPool(device);
    const screen = device.getScreenRenderTarget();

    let received: RenderTarget | readonly RenderTarget[] | undefined;
    const graph = new RenderGraph({ transientPool: pool }).addPass(
      renderPass('array-target', [transient()], [], (ctx) => {
        received = ctx.target;
      }),
    );
    const plan = graph.compile(device);
    expect(plan.passes.map((planned) => planned.name)).toEqual(['array-target']);
    graph.execute(device);
    expect(Array.isArray(received)).toBe(true);
    const resolved = singleTarget(received!);
    expect(resolved.isScreen).toBe(false);
    expect(resolved.width).toBe(16);
    expect(resolved.height).toBe(8);
    expect(pool.getStats()).toMatchObject({
      frameOpen: false,
      live: 1,
      inUse: 0,
      created: 1,
      released: 1,
    });

    // L0 Null 的 caps.mrt=1；混合 MRT 只验证 addPass / compile 形状，不执行 beginPass。
    const mixed = new RenderGraph({ transientPool: pool }).addPass(
      renderPass('mixed-mrt', [screen, transient({ width: 32, height: 16 })], []),
    );
    const mixedPlan = mixed.compile(device);
    expect(mixedPlan.passes.map((planned) => planned.name)).toEqual(['mixed-mrt']);
    expect(pool.getStats()).toMatchObject({
      frameOpen: false,
      live: 1,
      inUse: 0,
      created: 1,
      reused: 0,
      released: 1,
    });
  });
});

describe('RenderGraph × TransientTargetPool — addPass 校验', () => {
  test('未配置 transientPool 时使用 TransientTargetSpec（含 disabled 与 fallback 链）报 INVALID_ARGUMENT', () => {
    const device = new NullGraphicsDevice();
    const concrete = device.createRenderTarget(targetDesc());
    const graph = new RenderGraph();

    const targetError = expectEngineError(
      () => graph.addPass(renderPass('no-pool', transient(), [])),
      'INVALID_ARGUMENT',
    );
    expect(targetError.message).toContain('no-pool');
    expect(targetError.message).toContain('transientPool');
    expect(targetError.hint).toContain('transientPool');

    const inputError = expectEngineError(
      () => graph.addPass(renderPass('no-pool-input', concrete, [transient()])),
      'INVALID_ARGUMENT',
    );
    expect(inputError.message).toContain('no-pool-input');
    expect(inputError.hint).toContain('transientPool');

    const disabledError = expectEngineError(
      () =>
        graph.addPass(
          renderPass('no-pool-disabled', transient(), [], () => {}, { enabled: false }),
        ),
      'INVALID_ARGUMENT',
    );
    expect(disabledError.message).toContain('no-pool-disabled');
    expect(disabledError.hint).toContain('transientPool');

    const fallbackError = expectEngineError(
      () =>
        graph.addPass(
          renderPass('primary-missing-pool', concrete, [], () => {}, {
            requires: { compute: true },
            fallback: renderPass('fallback-missing-pool', transient(), []),
          }),
        ),
      'INVALID_ARGUMENT',
    );
    expect(fallbackError.message).toContain('fallback-missing-pool');
    expect(fallbackError.hint).toContain('transientPool');
    expect(graph.passCount).toBe(0);
  });

  test('同一 Pass 重复 / target 与 input 重叠（含同键不同 label、数组 target、fallback）报 INVALID_ARGUMENT', () => {
    const device = new NullGraphicsDevice();
    const pool = new TransientTargetPool(device);
    const screen = device.getScreenRenderTarget();
    const concrete = device.createRenderTarget(targetDesc());
    const graph = new RenderGraph({ transientPool: pool });
    const desc = targetDesc({ width: 24, height: 12 });
    const key = transientTargetMatchKey(resolveRenderTargetDescriptor(desc));

    const overlapError = expectEngineError(
      () =>
        graph.addPass(
          renderPass(
            'transient-overlap',
            { transient: desc },
            [{ transient: { ...desc, label: 'same-key' } }],
          ),
        ),
      'INVALID_ARGUMENT',
    );
    expect(overlapError.message).toContain('transient-overlap');
    expect(overlapError.message).toContain(key);
    expect(overlapError.message).toContain('24×12');

    const dupError = expectEngineError(
      () =>
        graph.addPass(
          renderPass(
            'dup-transient',
            [
              { transient: desc },
              { transient: { ...desc, label: 'dup' } },
            ],
            [],
          ),
        ),
      'INVALID_ARGUMENT',
    );
    expect(dupError.message).toContain('重复写入');
    expect(dupError.message).toContain(key);

    const mixedOverlapError = expectEngineError(
      () =>
        graph.addPass(
          renderPass('mixed-overlap', [screen, { transient: desc }], [{ transient: desc }]),
        ),
      'INVALID_ARGUMENT',
    );
    expect(mixedOverlapError.message).toContain('mixed-overlap');
    expect(mixedOverlapError.message).toContain(key);

    const concreteOverlapError = expectEngineError(
      () => graph.addPass(renderPass('concrete-overlap', concrete, [concrete])),
      'INVALID_ARGUMENT',
    );
    expect(concreteOverlapError.message).toContain('concrete-overlap');
    expect(concreteOverlapError.message).toContain(String(concrete.id));

    const fallbackOverlapError = expectEngineError(
      () =>
        graph.addPass(
          renderPass('primary-fallback', screen, [], () => {}, {
            requires: { compute: true },
            fallback: renderPass('fallback-overlap', { transient: desc }, [{ transient: desc }]),
          }),
        ),
      'INVALID_ARGUMENT',
    );
    expect(fallbackOverlapError.message).toContain('fallback-overlap');
    expect(fallbackOverlapError.message).toContain(key);
    expect(graph.passCount).toBe(0);
  });

  test('isScreen: true 与非法 transient 描述符在 addPass 报 INVALID_ARGUMENT', () => {
    const device = new NullGraphicsDevice();
    const pool = new TransientTargetPool(device);
    const graph = new RenderGraph({ transientPool: pool });

    const screenError = expectEngineError(
      () =>
        graph.addPass(
          renderPass('screen-transient', { transient: { ...targetDesc(), isScreen: true } }, []),
        ),
      'INVALID_ARGUMENT',
    );
    expect(screenError.message).toContain('screen-transient');
    expect(screenError.message).toContain('isScreen');

    const inputScreenError = expectEngineError(
      () =>
        graph.addPass(
          renderPass(
            'screen-transient-input',
            device.getScreenRenderTarget(),
            [{ transient: { ...targetDesc(), isScreen: true } }],
          ),
        ),
      'INVALID_ARGUMENT',
    );
    expect(inputScreenError.message).toContain('screen-transient-input');
    expect(inputScreenError.message).toContain('isScreen');

    const invalidWidthError = expectEngineError(
      () =>
        graph.addPass(
          renderPass(
            'invalid-desc',
            { transient: { width: 0, height: 8, colorFormat: 'RGBA8' } },
            [],
          ),
        ),
      'INVALID_ARGUMENT',
    );
    expect(invalidWidthError.message).toContain('invalid-desc');
    expect(invalidWidthError.message).toContain('描述符无效');

    const invalidShapeError = expectEngineError(
      () =>
        graph.addPass({
          name: 'invalid-shape',
          target: { transient: null } as unknown as RenderTargetRef,
          inputs: [],
          execute() {},
        }),
      'INVALID_ARGUMENT',
    );
    expect(invalidShapeError.message).toContain('invalid-shape');
    expect(graph.passCount).toBe(0);
  });
});

describe('RenderGraph × TransientTargetPool — compile 纯计划与设备绑定', () => {
  test('compile(device) 不 acquire / 不改池与设备统计 / 不发事件，随后 execute 正常', () => {
    const device = new NullGraphicsDevice();
    const pool = new TransientTargetPool(device);
    const bus = new EventBus<GraphicsEvents>();
    const events: GraphicsDegradedEvent[] = [];
    bus.on('GRAPHICS_FEATURE_DEGRADED', (event) => events.push(event));

    const graph = new RenderGraph({ transientPool: pool, events: bus }).addPass(
      renderPass('write', transient(), []),
    );

    const plan = graph.compile(device);
    expect(plan.passes.map((planned) => planned.name)).toEqual(['write']);
    expect(pool.getStats()).toEqual(EMPTY_POOL_STATS);
    expect(device.getStats()).toMatchObject({
      framesStarted: 0,
      framesSubmitted: 0,
      framesAborted: 0,
      passesExecuted: 0,
    });
    expect(events).toEqual([]);

    const report = graph.execute(device);
    expect(report.executed).toEqual(['write']);
    expect(pool.getStats()).toMatchObject({
      frameOpen: false,
      live: 1,
      inUse: 0,
      created: 1,
      reused: 0,
      released: 1,
    });
    expect(device.getStats().framesStarted).toBe(1);
  });

  test('配置的 pool 绑定设备与 compile / execute 设备不一致时 INVALID_ARGUMENT，不开启帧也不触碰池', () => {
    const deviceA = new NullGraphicsDevice();
    const deviceB = new NullGraphicsDevice();
    const poolA = new TransientTargetPool(deviceA);

    const graphWithTransient = new RenderGraph({ transientPool: poolA }).addPass(
      renderPass('write', transient(), []),
    );
    // 即使图本身没有 transient spec，配置了不匹配的 pool 也按 ADR-0021 §3 报错。
    const graphNoTransient = new RenderGraph({ transientPool: poolA }).addPass(
      renderPass('screen', deviceB.getScreenRenderTarget(), []),
    );

    for (const graph of [graphWithTransient, graphNoTransient]) {
      const compileError = expectEngineError(() => graph.compile(deviceB), 'INVALID_ARGUMENT');
      expect(compileError.message).toContain('TransientTargetPool');
      expect(compileError.details).toEqual({ poolBackend: 'null', deviceBackend: 'null' });
      expect(compileError.hint).toContain('GraphicsDevice');

      const executeError = expectEngineError(() => graph.execute(deviceB), 'INVALID_ARGUMENT');
      expect(executeError.message).toContain('TransientTargetPool');
      expect(executeError.details).toEqual({ poolBackend: 'null', deviceBackend: 'null' });
    }

    expect(deviceB.getStats()).toMatchObject({
      framesStarted: 0,
      framesSubmitted: 0,
      framesPresented: 0,
      framesAborted: 0,
      passesExecuted: 0,
    });
    expect(poolA.getStats()).toEqual(EMPTY_POOL_STATS);
  });

  test('无 transient 的图配置同设备 pool 时完全不触池帧', () => {
    const device = new NullGraphicsDevice();
    const pool = new TransientTargetPool(device);
    const log: string[] = [];

    const graph = new RenderGraph({ transientPool: pool }).addPass(
      renderPass('screen', device.getScreenRenderTarget(), [], () => log.push('screen')),
    );
    const report = graph.execute(device);
    expect(log).toEqual(['screen']);
    expect(report.executed).toEqual(['screen']);
    expect(device.getStats()).toMatchObject({ framesStarted: 1, framesSubmitted: 1, framesPresented: 1 });
    expect(pool.getStats()).toEqual(EMPTY_POOL_STATS);
  });
});

describe('RenderGraph × TransientTargetPool — disabled 与 fallback', () => {
  test('disabled Pass 的 transient spec 不 acquire、不执行', () => {
    const device = new NullGraphicsDevice();
    const pool = new TransientTargetPool(device);
    const log: string[] = [];

    const graph = new RenderGraph({ transientPool: pool })
      .addPass(
        renderPass('disabled', transient(), [], () => log.push('disabled'), { enabled: false }),
      )
      .addPass(renderPass('screen', device.getScreenRenderTarget(), [], () => log.push('screen')));

    const plan = graph.compile(device);
    expect(plan.passes.map((planned) => planned.name)).toEqual(['screen']);
    expect(plan.skipped).toEqual(['disabled']);

    const report = graph.execute(device);
    expect(log).toEqual(['screen']);
    expect(report.executed).toEqual(['screen']);
    expect(report.skipped).toEqual(['disabled']);
    expect(pool.getStats()).toEqual(EMPTY_POOL_STATS);
    expect(device.getStats().framesStarted).toBe(1);
  });

  test('未选中的 fallback 的 transient spec 不 acquire，也不上报降级', () => {
    const device = new NullGraphicsDevice({ capabilities: { compute: true } });
    const pool = new TransientTargetPool(device);
    const screen = device.getScreenRenderTarget();
    const log: string[] = [];

    const primary = renderPass('primary', screen, [], () => log.push('primary'), {
      requires: { compute: true },
      fallback: renderPass('fallback', transient(), [], () => log.push('fallback')),
    });
    const graph = new RenderGraph({ transientPool: pool }).addPass(primary);

    const plan = graph.compile(device);
    expect(plan.passes.map((planned) => planned.pass.name)).toEqual(['primary']);
    expect(plan.degradations).toEqual([]);

    const report = graph.execute(device);
    expect(log).toEqual(['primary']);
    expect(report.degradations).toEqual([]);
    expect(pool.getStats()).toEqual(EMPTY_POOL_STATS);
  });

  test('降级选中的 fallback 的 transient spec 正常 acquire / 执行并上报降级事件', () => {
    const device = new NullGraphicsDevice();
    const pool = new TransientTargetPool(device);
    const bus = new EventBus<GraphicsEvents>();
    const events: GraphicsDegradedEvent[] = [];
    bus.on('GRAPHICS_FEATURE_DEGRADED', (event) => events.push(event));
    const screen = device.getScreenRenderTarget();
    const log: string[] = [];
    let fallbackTarget: RenderTarget | undefined;

    const primary = renderPass('primary', screen, [], () => log.push('primary'), {
      requires: { compute: true },
      fallback: renderPass('fallback', transient(), [], (ctx) => {
        log.push('fallback');
        fallbackTarget = singleTarget(ctx.target);
      }),
    });
    const graph = new RenderGraph({ transientPool: pool, events: bus }).addPass(primary);

    const report = graph.execute(device);
    expect(log).toEqual(['fallback']);
    expect(report.executed).toEqual(['primary']);
    expect(report.degradations).toHaveLength(1);
    expect(events).toHaveLength(1);
    expect(fallbackTarget).toBeDefined();
    expect(fallbackTarget!.width).toBe(16);
    expect(fallbackTarget!.height).toBe(8);
    expect(fallbackTarget!.isScreen).toBe(false);
    expect(pool.getStats()).toMatchObject({
      frameOpen: false,
      live: 1,
      inUse: 0,
      created: 1,
      reused: 0,
      released: 1,
    });
    expect(device.getStats()).toMatchObject({
      framesStarted: 1,
      framesSubmitted: 1,
      framesPresented: 1,
      passesExecuted: 1,
    });
  });
});

describe('RenderGraph × TransientTargetPool — 失败路径与错误优先级', () => {
  test('Pass 抛错：abortFrame、Pass 仍 endPass、池归还并 endFrame，下一帧可复用', () => {
    const device = new NullGraphicsDevice();
    const pool = new TransientTargetPool(device);
    const desc = targetDesc();
    let seen: RenderTarget | undefined;
    let shouldThrow = true;

    const graph = new RenderGraph({ transientPool: pool }).addPass(
      renderPass('write', { transient: desc }, [], (ctx) => {
        seen = singleTarget(ctx.target);
        if (shouldThrow) throw new Error('pass boom');
      }),
    );

    expect(() => graph.execute(device)).toThrow('pass boom');
    expect(device.getStats()).toMatchObject({
      framesStarted: 1,
      framesSubmitted: 0,
      framesPresented: 0,
      framesAborted: 1,
      passesExecuted: 0,
    });
    expect(pool.getStats()).toMatchObject({
      frameOpen: false,
      live: 1,
      inUse: 0,
      created: 1,
      reused: 0,
      released: 1,
      destroyed: 0,
    });

    shouldThrow = false;
    let seenAgain: RenderTarget | undefined;
    const reuseGraph = new RenderGraph({ transientPool: pool }).addPass(
      renderPass('write', { transient: desc }, [], (ctx) => {
        seenAgain = singleTarget(ctx.target);
      }),
    );
    expect(reuseGraph.execute(device).executed).toEqual(['write']);
    expect(seenAgain).toBe(seen);
    expect(pool.getStats()).toMatchObject({
      frameOpen: false,
      live: 1,
      inUse: 0,
      created: 1,
      reused: 1,
      released: 2,
    });
  });

  test('多 Pass acquire 后后序 Pass 抛错：全部临时目标归还并清理池帧', () => {
    const device = new NullGraphicsDevice();
    const pool = new TransientTargetPool(device);
    const descA = targetDesc({ width: 8, height: 8 });
    const descB = targetDesc({ width: 16, height: 16, colorFormat: 'RG8' });

    const graph = new RenderGraph({ transientPool: pool })
      .addPass(renderPass('a', { transient: descA }, []))
      .addPass(
        renderPass('b', { transient: descB }, [{ transient: descA }], () => {
          throw new Error('b failed');
        }),
      );

    expect(() => graph.execute(device)).toThrow('b failed');
    expect(device.getStats()).toMatchObject({
      framesStarted: 1,
      framesSubmitted: 0,
      framesAborted: 1,
      passesExecuted: 0,
    });
    expect(pool.getStats()).toMatchObject({
      frameOpen: false,
      live: 2,
      inUse: 0,
      created: 2,
      reused: 0,
      released: 2,
      destroyed: 0,
    });
  });

  test('pool.beginFrame 失败（已在帧内 / 已 dispose）不开启设备帧，不 release / endFrame', () => {
    const device = new NullGraphicsDevice();
    const pool = new TransientTargetPool(device);
    const graph = new RenderGraph({ transientPool: pool }).addPass(
      renderPass('write', transient(), []),
    );

    pool.beginFrame();
    const inFrameError = expectEngineError(() => graph.execute(device), 'INVALID_STATE');
    expect(inFrameError.message).toContain('beginFrame');
    expect(device.getStats().framesStarted).toBe(0);
    expect(pool.getStats()).toEqual({
      ...EMPTY_POOL_STATS,
      frameOpen: true,
    });
    pool.endFrame();

    pool.dispose();
    expectEngineError(() => graph.execute(device), 'INVALID_STATE');
    expect(device.getStats().framesStarted).toBe(0);
    expect(pool.getStats()).toEqual({
      ...EMPTY_POOL_STATS,
      disposed: true,
    });
  });

  test('acquire 在 device.beginFrame 之前失败：归还已 acquire 目标并 endFrame，不开启设备帧，可恢复', () => {
    class SecondAcquireFailingPool extends TransientTargetPool {
      failOnAcquireNumber: number | null = 2;
      private acquireCount = 0;

      override acquire(desc: RenderTargetDescriptor): RenderTarget {
        this.acquireCount += 1;
        if (this.acquireCount === this.failOnAcquireNumber) {
          throw new Error('acquire failed (test)');
        }
        return super.acquire(desc);
      }
    }

    const device = new NullGraphicsDevice();
    const pool = new SecondAcquireFailingPool(device);
    const graph = new RenderGraph({ transientPool: pool })
      .addPass(renderPass('a', transient({ width: 8, height: 8 }), []))
      .addPass(renderPass('b', transient({ width: 16, height: 16 }), []));

    expect(() => graph.execute(device)).toThrow('acquire failed (test)');
    expect(device.getStats()).toMatchObject({
      framesStarted: 0,
      framesSubmitted: 0,
      framesAborted: 0,
      passesExecuted: 0,
    });
    expect(pool.getStats()).toMatchObject({
      frameOpen: false,
      live: 1,
      inUse: 0,
      created: 1,
      reused: 0,
      released: 1,
      disposed: false,
    });

    pool.failOnAcquireNumber = null;
    const report = graph.execute(device);
    expect(report.executed).toEqual(['a', 'b']);
    expect(device.getStats()).toMatchObject({
      framesStarted: 1,
      framesSubmitted: 1,
      framesPresented: 1,
      passesExecuted: 2,
    });
    expect(pool.getStats()).toMatchObject({
      frameOpen: false,
      live: 2,
      inUse: 0,
      created: 2,
      reused: 1,
      released: 3,
    });
  });

  test('池 release 收尾错误不覆盖原始 Pass 错误，池帧仍正常收尾', () => {
    class ReleaseThrowingPool extends TransientTargetPool {
      override release(target: RenderTarget): void {
        super.release(target);
        throw new Error('pool release cleanup failed');
      }
    }

    const device = new NullGraphicsDevice();
    const pool = new ReleaseThrowingPool(device);
    const original = new Error('original pass failure');
    const graph = new RenderGraph({ transientPool: pool }).addPass(
      renderPass('bad', transient(), [], () => {
        throw original;
      }),
    );

    let caught: unknown;
    try {
      graph.execute(device);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBe(original);
    expect(device.getStats()).toMatchObject({
      framesStarted: 1,
      framesSubmitted: 0,
      framesAborted: 1,
    });
    expect(pool.getStats()).toMatchObject({
      frameOpen: false,
      live: 1,
      inUse: 0,
      released: 1,
    });
  });

  test('无原始帧错误时池 endFrame 收尾错误照常抛出，设备帧已 present 结束', () => {
    class EndFrameThrowingPool extends TransientTargetPool {
      override endFrame(): void {
        super.endFrame();
        throw new Error('pool endFrame cleanup failed');
      }
    }

    const device = new NullGraphicsDevice();
    const pool = new EndFrameThrowingPool(device);
    const graph = new RenderGraph({ transientPool: pool }).addPass(
      renderPass('ok', transient(), []),
    );

    expect(() => graph.execute(device)).toThrow('pool endFrame cleanup failed');
    expect(device.getStats()).toMatchObject({
      framesStarted: 1,
      framesSubmitted: 1,
      framesPresented: 1,
      framesAborted: 0,
    });
    expect(pool.getStats()).toMatchObject({
      frameOpen: false,
      live: 1,
      inUse: 0,
      released: 1,
    });
  });
});
