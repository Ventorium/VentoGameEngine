/**
 * RenderGraph — target / input 重叠检测、归属与存活校验。
 *
 * 覆盖：
 * - addPass 拒绝同一 RenderTarget 同时出现在 targets 与 inputs（单目标 / 数组目标 / fallback 链）；
 * - 不限制重复 inputs；
 * - compile / execute 对计划实际执行的 Pass 校验 target 与 inputs：
 *   已销毁、跨设备、伪造对象均报 NOT_FOUND，且 execute 不开启帧；
 * - 仅校验选中的 selected Pass（降级后只校验 fallback；被 disabled 跳过的 Pass 跳过）；
 * - 正常 Pass 的依赖排序与执行不受影响；
 * - 所有错误均为 EngineError 且带 hint。
 */

import { describe, expect, test } from 'bun:test';

import { EngineError, EventBus } from '../packages/core/src/index';
import {
  NullGraphicsDevice,
  RenderGraph,
  type GraphicsDegradedEvent,
  type GraphicsEvents,
  type RenderContext,
  type RenderPass,
  type RenderTarget,
} from '../packages/graphics/src/index';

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
  target: RenderTarget | readonly RenderTarget[],
  inputs: readonly RenderTarget[],
  execute: (context: RenderContext) => void = () => {},
  extra: Partial<RenderPass> = {},
): RenderPass {
  return { name, target, inputs, enabled: true, execute, ...extra };
}

function offscreen(device: NullGraphicsDevice): RenderTarget {
  return device.createRenderTarget({ width: 8, height: 8, colorFormat: 'RGBA8' });
}

/** 未注册到任何 GraphicsDevice 的伪造 RenderTarget。 */
function forgedTarget(id: number): RenderTarget {
  return {
    id,
    width: 8,
    height: 8,
    colorFormat: 'RGBA8',
    depthFormat: null,
    sampleCount: 1,
    mipmaps: false,
    filter: 'linear',
    wrap: 'clamp-to-edge',
    isScreen: false,
    estimatedBytes: 0,
    destroyed: false,
    colorTexture: null,
    resize: () => {},
    destroy: () => {},
  };
}

describe('RenderGraph — target/input 重叠检测（addPass）', () => {
  test('拒绝单个 target 与 input 为同一目标，错误码 INVALID_ARGUMENT 且带 hint', () => {
    const device = new NullGraphicsDevice();
    const target = offscreen(device);
    const graph = new RenderGraph();

    const error = expectEngineError(
      () => graph.addPass(renderPass('self-sample', target, [target])),
      'INVALID_ARGUMENT',
    );
    expect(error.message).toContain('self-sample');
    expect(error.message).toContain(String(target.id));
    expect(graph.passCount).toBe(0);
  });

  test('数组 target 中任一目标也不能出现在 inputs 中', () => {
    const device = new NullGraphicsDevice();
    const t1 = offscreen(device);
    const t2 = offscreen(device);
    const graph = new RenderGraph();

    const error = expectEngineError(
      () => graph.addPass(renderPass('mrt-self-sample', [t1, t2], [t2])),
      'INVALID_ARGUMENT',
    );
    expect(error.message).toContain('mrt-self-sample');
    expect(error.message).toContain(String(t2.id));
    expect(graph.passCount).toBe(0);
  });

  test('fallback 链上的 Pass 同样执行重叠检测', () => {
    const device = new NullGraphicsDevice();
    const target = offscreen(device);
    const fallback = renderPass('fallback-self-sample', target, [target]);
    const primary = renderPass('primary', target, [], () => {}, {
      requires: { compute: true },
      fallback,
    });

    const error = expectEngineError(
      () => new RenderGraph().addPass(primary),
      'INVALID_ARGUMENT',
    );
    expect(error.message).toContain('fallback-self-sample');
    expect(error.message).toContain(String(target.id));
  });

  test('不同目标的 target / input 以及重复 inputs 仍被接受（不新增重复 inputs 限制）', () => {
    const device = new NullGraphicsDevice();
    const write = offscreen(device);
    const read = offscreen(device);
    const graph = new RenderGraph();

    expect(() =>
      graph.addPass(renderPass('ok', write, [read, read])),
    ).not.toThrow();
    expect(graph.compile(device).passes.map((planned) => planned.name)).toEqual(['ok']);
  });
});

describe('RenderGraph — target/input 归属与存活校验（compile / execute）', () => {
  test('compile / execute 拒绝已销毁 target，且 execute 不开启帧、不 abort', () => {
    const device = new NullGraphicsDevice();
    const dead = offscreen(device);
    const graph = new RenderGraph().addPass(renderPass('write-dead', dead, []));
    dead.destroy();

    const compileError = expectEngineError(() => graph.compile(device), 'NOT_FOUND');
    expect(compileError.message).toContain('write-dead');
    expect(compileError.message).toContain(String(dead.id));
    expect(compileError.message).toContain('target');

    const executeError = expectEngineError(() => graph.execute(device), 'NOT_FOUND');
    expect(executeError.message).toContain('target');
    expect(device.getStats()).toMatchObject({
      framesStarted: 0,
      framesSubmitted: 0,
      framesPresented: 0,
      framesAborted: 0,
      passesExecuted: 0,
    });
  });

  test('数组 target 中任一目标已销毁即报 NOT_FOUND', () => {
    const device = new NullGraphicsDevice();
    const alive = offscreen(device);
    const dead = offscreen(device);
    const graph = new RenderGraph().addPass(renderPass('mrt', [alive, dead], []));
    dead.destroy();

    const error = expectEngineError(() => graph.compile(device), 'NOT_FOUND');
    expect(error.message).toContain('mrt');
    expect(error.message).toContain(String(dead.id));
    expect(error.message).toContain('target');
    expect(device.getStats().framesStarted).toBe(0);
  });

  test('compile 拒绝已销毁 input，消息区分 input 角色', () => {
    const device = new NullGraphicsDevice();
    const write = offscreen(device);
    const deadInput = offscreen(device);
    const graph = new RenderGraph().addPass(renderPass('sample-dead', write, [deadInput]));
    deadInput.destroy();

    const error = expectEngineError(() => graph.compile(device), 'NOT_FOUND');
    expect(error.message).toContain('sample-dead');
    expect(error.message).toContain(String(deadInput.id));
    expect(error.message).toContain('input');

    expectEngineError(() => graph.execute(device), 'NOT_FOUND');
    expect(device.getStats().framesStarted).toBe(0);
    expect(device.getStats().framesAborted).toBe(0);
  });

  test('拒绝其他设备创建的 target 与 input', () => {
    const deviceA = new NullGraphicsDevice();
    const deviceB = new NullGraphicsDevice();
    const aTarget = offscreen(deviceA);
    const bTarget = offscreen(deviceB);

    const targetGraph = new RenderGraph().addPass(renderPass('foreign-target', bTarget, []));
    const targetError = expectEngineError(() => targetGraph.compile(deviceA), 'NOT_FOUND');
    expect(targetError.message).toContain('foreign-target');
    expect(targetError.message).toContain(String(bTarget.id));
    expect(targetError.message).toContain('target');

    const inputGraph = new RenderGraph().addPass(
      renderPass('foreign-input', aTarget, [bTarget]),
    );
    const inputError = expectEngineError(() => inputGraph.compile(deviceA), 'NOT_FOUND');
    expect(inputError.message).toContain('foreign-input');
    expect(inputError.message).toContain(String(bTarget.id));
    expect(inputError.message).toContain('input');
  });

  test('拒绝伪造 / 未注册对象（未知 id 与冒用存活目标 id 均不通过）', () => {
    const device = new NullGraphicsDevice();
    const live = offscreen(device);
    const otherLive = offscreen(device);

    const unknownId = forgedTarget(2_000_000_000);
    const unknownGraph = new RenderGraph().addPass(
      renderPass('forged-target', unknownId, []),
    );
    const unknownError = expectEngineError(() => unknownGraph.compile(device), 'NOT_FOUND');
    expect(unknownError.message).toContain('forged-target');
    expect(unknownError.message).toContain(String(unknownId.id));
    expect(unknownError.message).toContain('target');

    const spoofedTarget = forgedTarget(live.id);
    const spoofedTargetGraph = new RenderGraph().addPass(
      renderPass('spoofed-target', spoofedTarget, []),
    );
    const spoofedTargetError = expectEngineError(
      () => spoofedTargetGraph.compile(device),
      'NOT_FOUND',
    );
    expect(spoofedTargetError.message).toContain('spoofed-target');
    expect(spoofedTargetError.message).toContain(String(live.id));
    expect(spoofedTargetError.message).toContain('target');

    const spoofedInput = forgedTarget(live.id);
    const spoofedInputGraph = new RenderGraph().addPass(
      renderPass('spoofed-input', otherLive, [spoofedInput]),
    );
    const spoofedInputError = expectEngineError(
      () => spoofedInputGraph.compile(device),
      'NOT_FOUND',
    );
    expect(spoofedInputError.message).toContain('spoofed-input');
    expect(spoofedInputError.message).toContain(String(live.id));
    expect(spoofedInputError.message).toContain('input');
  });

  test('正常 Pass 的 target / input 均为当前设备拥有且存活时通过，依赖顺序不变', () => {
    const device = new NullGraphicsDevice();
    const t1 = offscreen(device);
    const t2 = offscreen(device);
    const screen = device.getScreenRenderTarget();
    const log: string[] = [];

    const graph = new RenderGraph()
      .addPass(renderPass('ui', screen, [t2], () => log.push('ui')))
      .addPass(renderPass('post', t2, [t1], () => log.push('post')))
      .addPass(renderPass('world', t1, [], () => log.push('world')));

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
      framesAborted: 0,
      passesExecuted: 3,
    });
  });

  test('降级到 fallback 时只校验 selected fallback：主 Pass target 已销毁仍正常执行 fallback', () => {
    const device = new NullGraphicsDevice();
    const deadPrimaryTarget = offscreen(device);
    const fallbackTarget = offscreen(device);
    const log: string[] = [];

    const primary = renderPass(
      'degraded',
      deadPrimaryTarget,
      [],
      () => log.push('primary'),
      {
        requires: { compute: true },
        fallback: renderPass('degraded-l0', fallbackTarget, [], () => log.push('fallback')),
      },
    );
    const graph = new RenderGraph().addPass(primary);
    deadPrimaryTarget.destroy();

    const plan = graph.compile(device);
    expect(plan.passes.map((planned) => planned.pass.name)).toEqual(['degraded-l0']);
    expect(plan.degradations).toHaveLength(1);

    const report = graph.execute(device);
    expect(log).toEqual(['fallback']);
    expect(report.executed).toEqual(['degraded']);
    expect(device.getStats()).toMatchObject({
      framesStarted: 1,
      framesSubmitted: 1,
      framesPresented: 1,
      framesAborted: 0,
    });
  });

  test('选中的 fallback 自身 target 已销毁时 compile 报 NOT_FOUND，不产生降级事件、不开启帧', () => {
    const device = new NullGraphicsDevice();
    const primaryTarget = offscreen(device);
    const deadFallbackTarget = offscreen(device);
    const bus = new EventBus<GraphicsEvents>();
    const events: GraphicsDegradedEvent[] = [];
    bus.on('GRAPHICS_FEATURE_DEGRADED', (event) => events.push(event));

    const primary = renderPass(
      'degraded',
      primaryTarget,
      [],
      () => {},
      {
        requires: { compute: true },
        fallback: renderPass('degraded-l0', deadFallbackTarget, []),
      },
    );
    const graph = new RenderGraph({ events: bus }).addPass(primary);
    deadFallbackTarget.destroy();

    const error = expectEngineError(() => graph.compile(device), 'NOT_FOUND');
    expect(error.message).toContain('degraded-l0');
    expect(error.message).toContain(String(deadFallbackTarget.id));
    expect(error.message).toContain('target');

    expectEngineError(() => graph.execute(device), 'NOT_FOUND');
    expect(events).toEqual([]);
    expect(device.getStats()).toMatchObject({
      framesStarted: 0,
      framesSubmitted: 0,
      framesPresented: 0,
      framesAborted: 0,
    });
  });

  test('主 Pass 能力满足时不校验未选中的 fallback 目标', () => {
    const device = new NullGraphicsDevice({ capabilities: { compute: true } });
    const primaryTarget = offscreen(device);
    const deadFallbackTarget = offscreen(device);
    const log: string[] = [];

    const primary = renderPass(
      'compute-path',
      primaryTarget,
      [],
      () => log.push('primary'),
      {
        requires: { compute: true },
        fallback: renderPass(
          'compute-path-l0',
          deadFallbackTarget,
          [],
          () => log.push('fallback'),
        ),
      },
    );
    const graph = new RenderGraph().addPass(primary);
    deadFallbackTarget.destroy();

    const plan = graph.compile(device);
    expect(plan.passes.map((planned) => planned.pass.name)).toEqual(['compute-path']);
    expect(plan.degradations).toEqual([]);

    const report = graph.execute(device);
    expect(log).toEqual(['primary']);
    expect(report.executed).toEqual(['compute-path']);
  });

  test('disabled Pass 跳过归属与存活校验（包括降级后选中的 disabled fallback）', () => {
    const device = new NullGraphicsDevice();
    const deadTarget = offscreen(device);
    const deadInput = offscreen(device);
    const screen = device.getScreenRenderTarget();
    const log: string[] = [];

    const disabled = renderPass('disabled', deadTarget, [deadInput], () => log.push('disabled'), {
      enabled: false,
    });
    const graph = new RenderGraph()
      .addPass(disabled)
      .addPass(renderPass('ui', screen, [], () => log.push('ui')));

    deadTarget.destroy();
    deadInput.destroy();

    const plan = graph.compile(device);
    expect(plan.passes.map((planned) => planned.name)).toEqual(['ui']);
    expect(plan.skipped).toEqual(['disabled']);

    const report = graph.execute(device);
    expect(log).toEqual(['ui']);
    expect(report.executed).toEqual(['ui']);
    expect(report.skipped).toEqual(['disabled']);

    // 降级后选中的 fallback 被禁用：跳过整个 Pass，不校验其已销毁目标。
    const deadFallbackTarget = offscreen(device);
    const fallback = renderPass('fallback-disabled', deadFallbackTarget, [], () => {}, {
      enabled: false,
    });
    const primary = renderPass('primary', screen, [], () => {}, {
      requires: { compute: true },
      fallback,
    });
    const skippedGraph = new RenderGraph().addPass(primary);
    deadFallbackTarget.destroy();

    const skippedPlan = skippedGraph.compile(device);
    expect(skippedPlan.passes).toEqual([]);
    expect(skippedPlan.skipped).toEqual(['primary']);
    const skippedReport = skippedGraph.execute(device);
    expect(skippedReport.executed).toEqual([]);
    expect(skippedReport.skipped).toEqual(['primary']);
    expect(device.getStats().framesStarted).toBe(1); // 仅上一帧，跳过的图不开启帧
  });
});
