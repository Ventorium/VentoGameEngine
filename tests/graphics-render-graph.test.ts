/**
 * P1 切片 A：RenderGraph 测试。
 *
 * 覆盖：拓扑排序、disabled 跳过、循环依赖、结构校验、
 * Capability 降级链 + 降级事件上报（去重）、失败帧 abort（ADR-0017）。
 */

import { describe, expect, test } from 'bun:test';

import { EngineError, EventBus } from '../packages/core/src/index';
import {
  NullGraphicsDevice,
  RenderGraph,
  type FrameEncoder,
  type GraphicsCapabilities,
  type GraphicsDegradedEvent,
  type GraphicsEvents,
  type RenderContext,
  type RenderPass,
  type RenderTarget,
} from '../packages/graphics/src/index';

const L1_CAPS: Partial<GraphicsCapabilities> = {
  floatRenderTarget: true,
  depthTextureSampling: true,
  msaa: 4,
  mrt: 4,
};

function expectEngineError(fn: () => unknown, code: EngineError['code']): EngineError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(EngineError);
    const engineError = error as EngineError;
    expect(engineError.code).toBe(code);
    return engineError;
  }
  throw new Error(`expected EngineError(${code}) to be thrown`);
}

function renderPass(
  name: string,
  target: RenderTarget | readonly RenderTarget[],
  inputs: readonly RenderTarget[],
  execute: (context: RenderContext) => void,
  extra: Partial<RenderPass> = {},
): RenderPass {
  return { name, target, inputs, enabled: true, execute, ...extra };
}

function offscreen(device: NullGraphicsDevice): RenderTarget {
  return device.createRenderTarget({ width: 8, height: 8, colorFormat: 'RGBA8' });
}

describe('RenderGraph — 依赖排序与执行', () => {
  test('按 target/input 依赖拓扑排序，与 addPass 顺序无关', () => {
    const device = new NullGraphicsDevice();
    const t1 = offscreen(device);
    const t2 = offscreen(device);
    const screen = device.getScreenRenderTarget();
    const log: string[] = [];

    const graph = new RenderGraph();
    graph.addPass(renderPass('ui', screen, [t2], () => log.push('ui')));
    graph.addPass(renderPass('post', t2, [t1], () => log.push('post')));
    graph.addPass(renderPass('world', t1, [], () => log.push('world')));

    const plan = graph.compile(device);
    expect(plan.passes.map((planned) => planned.name)).toEqual(['world', 'post', 'ui']);
    expect(device.getStats().framesStarted).toBe(0);

    const report = graph.execute(device);
    expect(log).toEqual(['world', 'post', 'ui']);
    expect(report.executed).toEqual(['world', 'post', 'ui']);
    expect(device.getStats()).toMatchObject({
      framesStarted: 1,
      framesSubmitted: 1,
      framesPresented: 1,
      passesExecuted: 3,
    });
  });

  test('disabled Pass 被跳过，可运行时重新启用', () => {
    const device = new NullGraphicsDevice();
    const t1 = offscreen(device);
    const screen = device.getScreenRenderTarget();
    const log: string[] = [];

    const world = renderPass('world', t1, [], () => log.push('world'));
    const ui = renderPass('ui', screen, [t1], () => log.push('ui'));
    const graph = new RenderGraph().addPass(world).addPass(ui);

    world.enabled = false;
    const first = graph.execute(device);
    expect(log).toEqual(['ui']);
    expect(first.skipped).toEqual(['world']);
    expect(first.executed).toEqual(['ui']);

    world.enabled = true;
    log.length = 0;
    const second = graph.execute(device);
    expect(log).toEqual(['world', 'ui']);
    expect(second.executed).toEqual(['world', 'ui']);
    expect(device.getStats().framesStarted).toBe(2);
  });

  test('同一 target 的多次写入按声明顺序串行，读者依赖最后写入者', () => {
    const device = new NullGraphicsDevice();
    const t1 = offscreen(device);
    const t2 = offscreen(device);
    const log: string[] = [];

    const graph = new RenderGraph();
    // 读者声明在最前，但必须排到两个写入者之后。
    graph.addPass(renderPass('read', t2, [t1], () => log.push('read')));
    graph.addPass(renderPass('write-a', t1, [], () => log.push('a')));
    graph.addPass(renderPass('write-b', t1, [], () => log.push('b')));

    const report = graph.execute(device);
    expect(log).toEqual(['a', 'b', 'read']);
    expect(report.executed).toEqual(['write-a', 'write-b', 'read']);
  });

  test('循环依赖在执行前报错，且不启动帧', () => {
    const device = new NullGraphicsDevice();
    const t1 = offscreen(device);
    const t2 = offscreen(device);
    const graph = new RenderGraph();
    graph.addPass(renderPass('a', t1, [t2], () => {}));
    graph.addPass(renderPass('b', t2, [t1], () => {}));

    const error = expectEngineError(() => graph.execute(device), 'INVALID_ARGUMENT');
    expect(error.message).toContain('循环依赖');
    expect(device.getStats().framesStarted).toBe(0);
  });

  test('没有启用的 Pass 时不创建帧', () => {
    const device = new NullGraphicsDevice();
    const graph = new RenderGraph().addPass(
      renderPass('world', device.getScreenRenderTarget(), [], () => {}, { enabled: false }),
    );
    const report = graph.execute(device);
    expect(report.executed).toEqual([]);
    expect(report.skipped).toEqual(['world']);
    expect(device.getStats().framesStarted).toBe(0);
  });
});

describe('RenderGraph — 降级与结构校验', () => {
  test('L2 Pass 在 L0 设备上链式降级到 L0 并上报事件（同一降级只报一次）', () => {
    const device = new NullGraphicsDevice();
    const target = offscreen(device);
    const bus = new EventBus<GraphicsEvents>();
    const events: GraphicsDegradedEvent[] = [];
    bus.on('GRAPHICS_FEATURE_DEGRADED', (event) => events.push(event));
    const log: string[] = [];

    const cpu = renderPass('cull-cpu', target, [], () => log.push('cpu'));
    const gpu = renderPass('cull-gpu', target, [], () => log.push('gpu'), {
      minFeatureLevel: 1,
      fallback: cpu,
    });
    const compute = renderPass('cull-compute', target, [], () => log.push('compute'), {
      feature: 'gpu-cull',
      minFeatureLevel: 2,
      fallback: gpu,
    });
    const graph = new RenderGraph({ events: bus }).addPass(compute);

    const plan = graph.compile(device);
    expect(plan.passes.map((planned) => planned.pass.name)).toEqual(['cull-cpu']);
    expect(plan.degradations).toHaveLength(1);
    expect(events).toHaveLength(0); // compile 不产生事件

    graph.execute(device);
    expect(log).toEqual(['cpu']);
    expect(events).toEqual([
      {
        pass: 'cull-compute',
        feature: 'gpu-cull',
        requiredFeatureLevel: 2,
        availableFeatureLevel: 0,
        backend: 'null',
        fallbackPass: 'cull-cpu',
        missingCapabilities: ['featureLevel:2'],
      },
    ]);

    graph.execute(device);
    expect(log).toEqual(['cpu', 'cpu']);
    expect(events).toHaveLength(1);
  });

  test('L1 设备选择 L1 降级实现，而不是直接降到 L0', () => {
    const device = new NullGraphicsDevice({ capabilities: L1_CAPS });
    const target = offscreen(device);
    const events: GraphicsDegradedEvent[] = [];
    const bus = new EventBus<GraphicsEvents>();
    bus.on('GRAPHICS_FEATURE_DEGRADED', (event) => events.push(event));
    const log: string[] = [];

    const cpu = renderPass('cull-cpu', target, [], () => log.push('cpu'));
    const gpu = renderPass('cull-gpu', target, [], () => log.push('gpu'), {
      minFeatureLevel: 1,
      fallback: cpu,
    });
    const compute = renderPass('cull-compute', target, [], () => log.push('compute'), {
      minFeatureLevel: 2,
      fallback: gpu,
    });
    const graph = new RenderGraph({ events: bus }).addPass(compute);

    graph.execute(device);
    expect(log).toEqual(['gpu']);
    expect(events).toEqual([
      {
        pass: 'cull-compute',
        feature: 'cull-compute',
        requiredFeatureLevel: 2,
        availableFeatureLevel: 1,
        backend: 'null',
        fallbackPass: 'cull-gpu',
        missingCapabilities: ['featureLevel:2'],
      },
    ]);
  });

  test('L1+ Pass 没有 fallback 时在 addPass 阶段就报错', () => {
    const device = new NullGraphicsDevice();
    const target = offscreen(device);
    const graph = new RenderGraph();
    expectEngineError(
      () =>
        graph.addPass(
          renderPass('gpu-only', target, [], () => {}, { minFeatureLevel: 1 }),
        ),
      'INVALID_ARGUMENT',
    );
    expect(graph.passCount).toBe(0);
  });

  test('降级链中选中的 fallback 被禁用时跳过整个 Pass，不执行也不上报降级', () => {
    const device = new NullGraphicsDevice();
    const target = offscreen(device);
    const log: string[] = [];
    const cpu = renderPass('cull-cpu', target, [], () => log.push('cpu'), { enabled: false });
    const graph = new RenderGraph().addPass(
      renderPass('cull-gpu', target, [], () => log.push('gpu'), {
        minFeatureLevel: 1,
        fallback: cpu,
      }),
    );
    const report = graph.execute(device);
    expect(log).toEqual([]);
    expect(report.executed).toEqual([]);
    expect(report.skipped).toEqual(['cull-gpu']);
    expect(report.degradations).toEqual([]);
    expect(device.getStats().framesStarted).toBe(0);
  });

  test('降级链必须严格降低 minFeatureLevel，且 fallback 不能同名', () => {
    const device = new NullGraphicsDevice();
    const target = offscreen(device);
    const graph = new RenderGraph();

    const sameLevel = renderPass('gpu-fb', target, [], () => {}, { minFeatureLevel: 1 });
    expectEngineError(
      () =>
        graph.addPass(
          renderPass('primary', target, [], () => {}, {
            minFeatureLevel: 1,
            fallback: sameLevel,
          }),
        ),
      'INVALID_ARGUMENT',
    );

    const sameName = renderPass('primary', target, [], () => {});
    expectEngineError(
      () =>
        graph.addPass(
          renderPass('primary', target, [], () => {}, {
            minFeatureLevel: 1,
            fallback: sameName,
          }),
        ),
      'INVALID_ARGUMENT',
    );
    expect(graph.passCount).toBe(0);
  });

  test('Pass 名唯一、同一 Pass 的 target 不能重复', () => {
    const device = new NullGraphicsDevice();
    const target = offscreen(device);
    const graph = new RenderGraph();
    graph.addPass(renderPass('ok', target, [], () => {}));
    expectEngineError(
      () => graph.addPass(renderPass('ok', target, [], () => {})),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => graph.addPass(renderPass('dup-target', [target, target], [], () => {})),
      'INVALID_ARGUMENT',
    );
    expect(graph.passCount).toBe(1);
  });

  test('fallback 链可在 L2 设备上用满 L2 实现', () => {
    const device = new NullGraphicsDevice({
      capabilities: {
        ...L1_CAPS,
        compute: true,
        storageBuffer: true,
        storageTexture: true,
        indirectDraw: true,
        timestampQuery: true,
      },
    });
    expect(device.featureLevel).toBe(2);
    const target = offscreen(device);
    const log: string[] = [];
    const graph = new RenderGraph().addPass(
      renderPass(
        'cull-compute',
        target,
        [],
        () => log.push('compute'),
        {
          minFeatureLevel: 2,
          fallback: renderPass('cull-cpu', target, [], () => log.push('cpu')),
        },
      ),
    );
    graph.execute(device);
    expect(log).toEqual(['compute']);
  });
});

describe('RenderGraph — 异常处理', () => {
  test('Pass 抛错时 abort 未提交帧（不 submit、不 present），计入 framesAborted，设备可继续使用', () => {
    const device = new NullGraphicsDevice();
    const screen = device.getScreenRenderTarget();
    const graph = new RenderGraph().addPass(
      renderPass('bad', screen, [], () => {
        throw new Error('boom');
      }),
    );

    expect(() => graph.execute(device)).toThrow('boom');
    expect(device.getStats()).toMatchObject({
      framesStarted: 1,
      framesSubmitted: 0,
      framesPresented: 0,
      framesAborted: 1,
      // 失败帧不提交半帧：Pass / draw 统计也不落账。
      passesExecuted: 0,
    });

    const good = new RenderGraph().addPass(renderPass('ok', screen, [], () => {}));
    expect(good.execute(device).executed).toEqual(['ok']);
    expect(device.getStats()).toMatchObject({
      framesStarted: 2,
      framesSubmitted: 1,
      framesPresented: 1,
      framesAborted: 1,
      passesExecuted: 1,
    });
  });

  test('compile 前移校验：已销毁 target 在 beginFrame 前报 NOT_FOUND，不开启帧', () => {
    const device = new NullGraphicsDevice();
    const screen = device.getScreenRenderTarget();
    const deadTarget = offscreen(device);
    const graph = new RenderGraph().addPass(renderPass('dead', deadTarget, [], () => {}));
    deadTarget.destroy();

    const error = expectEngineError(() => graph.compile(device), 'NOT_FOUND');
    expect(error.message).toContain('dead');
    expect(device.getStats().framesStarted).toBe(0);

    expectEngineError(() => graph.execute(device), 'NOT_FOUND');
    expect(device.getStats()).toMatchObject({
      framesStarted: 0,
      framesSubmitted: 0,
      framesPresented: 0,
      framesAborted: 0,
    });

    const good = new RenderGraph().addPass(renderPass('ok', screen, [], () => {}));
    expect(good.execute(device).executed).toEqual(['ok']);
    expect(device.getStats()).toMatchObject({
      framesStarted: 1,
      framesSubmitted: 1,
      framesPresented: 1,
      framesAborted: 0,
    });
  });

  test('beginPass 抛错时同样 abort，不提交半帧，下一帧正常', () => {
    class BeginPassFailingDevice extends NullGraphicsDevice {
      failNextBeginPass = true;
      private wrapperEncoder: FrameEncoder | null = null;
      private innerEncoder: FrameEncoder | null = null;

      override beginFrame(): FrameEncoder {
        const inner = super.beginFrame();
        const wrapper: FrameEncoder = {
          beginPass: (desc) => {
            if (this.failNextBeginPass) {
              this.failNextBeginPass = false;
              throw new EngineError('NOT_FOUND', 'beginPass 失败（测试注入）', {
                hint: '下一帧恢复正常',
              });
            }
            return inner.beginPass(desc);
          },
          endPass: () => {
            inner.endPass();
          },
        };
        this.innerEncoder = inner;
        this.wrapperEncoder = wrapper;
        return wrapper;
      }

      override submit(encoder: FrameEncoder): void {
        const inner =
          encoder === this.wrapperEncoder && this.innerEncoder !== null
            ? this.innerEncoder
            : encoder;
        super.submit(inner);
      }

      override abortFrame(encoder: FrameEncoder): void {
        const inner =
          encoder === this.wrapperEncoder && this.innerEncoder !== null
            ? this.innerEncoder
            : encoder;
        super.abortFrame(inner);
      }
    }

    const device = new BeginPassFailingDevice();
    const screen = device.getScreenRenderTarget();
    const graph = new RenderGraph().addPass(renderPass('ok', screen, [], () => {}));

    const error = expectEngineError(() => graph.execute(device), 'NOT_FOUND');
    expect(error.message).toContain('beginPass');
    expect(device.getStats()).toMatchObject({
      framesStarted: 1,
      framesSubmitted: 0,
      framesPresented: 0,
      framesAborted: 1,
    });

    expect(graph.execute(device).executed).toEqual(['ok']);
    expect(device.getStats()).toMatchObject({
      framesStarted: 2,
      framesSubmitted: 1,
      framesPresented: 1,
      framesAborted: 1,
    });
  });

  test('已提交后 present 失败不 abort 已提交帧：错误原样传播，帧保持待 present', () => {
    class PresentFailingDevice extends NullGraphicsDevice {
      failNextPresent = true;

      override present(): void {
        if (this.failNextPresent) {
          this.failNextPresent = false;
          throw new Error('present failed');
        }
        super.present();
      }
    }

    const device = new PresentFailingDevice();
    const screen = device.getScreenRenderTarget();
    const graph = new RenderGraph().addPass(renderPass('ok', screen, [], () => {}));

    expect(() => graph.execute(device)).toThrow('present failed');
    expect(device.getStats()).toMatchObject({
      framesStarted: 1,
      framesSubmitted: 1,
      framesPresented: 0,
      framesAborted: 0,
    });
    // 已提交帧保持待 present：beginFrame 被拒绝，直到 present 成功。
    expectEngineError(() => device.beginFrame(), 'INVALID_STATE');
    device.present();
    expect(device.getStats()).toMatchObject({
      framesSubmitted: 1,
      framesPresented: 1,
      framesAborted: 0,
    });

    expect(graph.execute(device).executed).toEqual(['ok']);
    expect(device.getStats()).toMatchObject({
      framesStarted: 2,
      framesSubmitted: 2,
      framesPresented: 2,
      framesAborted: 0,
    });
  });
});
