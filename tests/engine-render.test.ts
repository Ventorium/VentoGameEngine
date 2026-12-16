/**
 * Engine 渲染阶段接入（渲染回调）测试。
 *
 * 覆盖：帧内执行顺序、EngineRenderContext 值、未配置 renderer 的原行为、
 * renderer 抛错的运行/单步错误语义、paused 下 step()、以及与 RenderGraph + Null
 * 后端的集成（显式资源释放）。
 */

import { describe, expect, test } from 'bun:test';

import type { EngineError, LogRecord } from '../packages/core/src/index';
import {
  Engine,
  type EngineRenderContext,
  type EngineRenderer,
} from '../packages/engine/src/index';
import { NullGraphicsDevice, RenderGraph } from '../packages/graphics/src/index';
import { HeadlessPlatform } from '../packages/platform/src/index';

const NOOP_SINK = { write(): void {} };

describe('Engine 渲染回调', () => {
  test('一帧内顺序：fixed Scheduler → frame Scheduler → renderer.render → frame 事件', () => {
    const platform = new HeadlessPlatform({ frameDeltaMs: 10 });
    const log: string[] = [];
    const contexts: EngineRenderContext[] = [];
    let fixedCalls = 0;
    let frameCalls = 0;

    const engine = new Engine({
      platform,
      logSink: NOOP_SINK,
      loop: { fixedStepMs: 10 },
      renderer: {
        render(context) {
          contexts.push(context);
          log.push(`render:${context.frame}`);
        },
      },
    });

    engine.scheduler.add(
      () => {
        fixedCalls += 1;
        log.push('fixed-task');
      },
      { phase: 'fixed', name: 'test-fixed' },
    );
    engine.scheduler.add(
      () => {
        frameCalls += 1;
        log.push('frame-task');
      },
      { phase: 'frame', name: 'test-frame', priority: -100 },
    );
    engine.events.on('frame', (event) => log.push(`frame-event:${event.frame}`));

    engine.start();

    // 首帧 delta = 0，不触发固定步进。
    platform.pump(1);
    expect(fixedCalls).toBe(0);
    expect(frameCalls).toBe(1);
    expect(log).toEqual(['frame-task', 'render:1', 'frame-event:1']);
    expect(contexts[0]).toEqual({
      frame: 1,
      timeMs: 0,
      deltaMs: 0,
      platform,
    });

    // 第二帧 delta = 10，触发一次固定步进。
    log.length = 0;
    platform.pump(1);
    expect(fixedCalls).toBe(1);
    expect(frameCalls).toBe(2);
    expect(log).toEqual(['fixed-task', 'frame-task', 'render:2', 'frame-event:2']);

    const context = contexts[1]!;
    expect(context.frame).toBe(2);
    expect(context.timeMs).toBe(10);
    expect(context.deltaMs).toBe(10);
    expect(context.platform).toBe(platform);
    expect(context.frame).toBe(engine.loop.frameCount);
    expect(context.timeMs).toBe(engine.loop.elapsedMs);
    expect(context.deltaMs).toBe(engine.loop.lastDeltaMs);

    engine.dispose();
  });

  test('未配置 renderer 时原行为不变', () => {
    const platform = new HeadlessPlatform({ frameDeltaMs: 10 });
    const engine = new Engine({
      platform,
      logSink: NOOP_SINK,
      loop: { fixedStepMs: 10 },
    });

    const frameEvents: Array<{ frame: number; timeMs: number; deltaMs: number }> = [];
    let fixedCalls = 0;
    engine.scheduler.add(() => {
      fixedCalls += 1;
    }, { phase: 'fixed', name: 'test-fixed' });
    engine.events.on('frame', (event) => {
      frameEvents.push({ frame: event.frame, timeMs: event.timeMs, deltaMs: event.deltaMs });
    });

    engine.start();
    platform.pump(2);

    expect(engine.state).toBe('running');
    expect(engine.loop.frameCount).toBe(2);
    expect(fixedCalls).toBe(1);
    expect(frameEvents).toEqual([
      { frame: 1, timeMs: 0, deltaMs: 0 },
      { frame: 2, timeMs: 10, deltaMs: 10 },
    ]);

    engine.dispose();
  });

  test('运行模式下 renderer 抛错：暂停、发出一次 error、不发出 frame 事件，修复后可恢复', () => {
    const platform = new HeadlessPlatform({ frameDeltaMs: 10 });
    const logs: LogRecord[] = [];
    const originalError = new Error('render boom');
    let shouldThrow = true;
    let renderCalls = 0;

    const engine = new Engine({
      platform,
      logSink: {
        write(record) {
          logs.push(record);
        },
      },
      loop: { fixedStepMs: 10 },
      renderer: {
        render() {
          renderCalls += 1;
          if (shouldThrow) throw originalError;
        },
      },
    });

    const errors: EngineError[] = [];
    let frameEvents = 0;
    engine.events.on('error', (event) => errors.push(event.error));
    engine.events.on('frame', () => {
      frameEvents += 1;
    });

    engine.start();
    platform.pump(1);

    expect(renderCalls).toBe(1);
    expect(engine.state).toBe('paused');
    expect(errors.length).toBe(1);
    expect(errors[0]!.code).toBe('INTERNAL');
    expect(errors[0]!.message).toBe('render boom');
    expect(errors[0]!.cause).toBe(originalError);
    expect(frameEvents).toBe(0);
    expect(logs.some((record) => record.level === 'error')).toBe(true);

    // 暂停后帧泵不再推进，renderer 也不会再被调用。
    platform.pump(2);
    expect(renderCalls).toBe(1);

    // 修复 renderer 后 resume 可继续运行。
    shouldThrow = false;
    engine.resume();
    platform.pump(1);

    expect(renderCalls).toBe(2);
    expect(engine.state).toBe('running');
    expect(errors.length).toBe(1);
    expect(frameEvents).toBe(1);

    engine.dispose();
  });

  test('step() 中 renderer 抛错：原样传播且只发出一次 error，之后可继续', () => {
    const platform = new HeadlessPlatform({ frameDeltaMs: 10 });
    const originalError = new Error('render boom');
    let shouldThrow = true;
    let renderCalls = 0;

    const engine = new Engine({
      platform,
      logSink: NOOP_SINK,
      loop: { fixedStepMs: 10 },
      renderer: {
        render() {
          renderCalls += 1;
          if (shouldThrow) throw originalError;
        },
      },
    });

    const errors: EngineError[] = [];
    let frameEvents = 0;
    engine.events.on('error', (event) => errors.push(event.error));
    engine.events.on('frame', () => {
      frameEvents += 1;
    });

    engine.start();

    let thrown: unknown;
    try {
      engine.step(0);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(Error);
    const engineError = thrown as EngineError;
    expect(engineError.name).toBe('EngineError');
    expect(engineError.code).toBe('INTERNAL');
    expect(engineError.message).toBe('render boom');
    expect(engineError.cause).toBe(originalError);
    expect(errors.length).toBe(1);
    expect(errors[0]).toBe(engineError);
    expect(frameEvents).toBe(0);
    expect(renderCalls).toBe(1);
    expect(engine.state).toBe('running');

    shouldThrow = false;
    engine.step(10);

    expect(renderCalls).toBe(2);
    expect(errors.length).toBe(1);
    expect(frameEvents).toBe(1);
    expect(engine.loop.frameCount).toBe(2);

    engine.dispose();
  });

  test('paused 状态下 step() 仍推进一帧并调用 renderer', () => {
    const platform = new HeadlessPlatform({ frameDeltaMs: 10 });
    const contexts: EngineRenderContext[] = [];
    let renderCalls = 0;
    let frameEvents = 0;

    const renderer: EngineRenderer = {
      render(context) {
        renderCalls += 1;
        contexts.push(context);
      },
    };

    const engine = new Engine({
      platform,
      logSink: NOOP_SINK,
      loop: { fixedStepMs: 10 },
      renderer,
    });
    engine.events.on('frame', () => {
      frameEvents += 1;
    });

    engine.start();
    engine.pause();
    expect(engine.state).toBe('paused');

    // 暂停后平台帧泵不触发引擎 tick。
    platform.pump(2);
    expect(renderCalls).toBe(0);
    expect(engine.loop.frameCount).toBe(0);

    engine.step(0);

    expect(engine.state).toBe('paused');
    expect(renderCalls).toBe(1);
    expect(engine.loop.frameCount).toBe(1);
    expect(frameEvents).toBe(1);
    expect(contexts[0]).toEqual({
      frame: 1,
      timeMs: 0,
      deltaMs: 0,
      platform,
    });

    engine.dispose();
  });

  test('集成：把 RenderGraph.execute(device) 包装为 EngineRenderer，随主循环执行并显式释放', () => {
    const platform = new HeadlessPlatform({ frameDeltaMs: 16 });
    const device = new NullGraphicsDevice();
    const screen = device.getScreenRenderTarget();

    const shaderCode =
      '@vertex fn vs() -> @builtin(position) vec4<f32> { return vec4<f32>(0.0); }' +
      '@fragment fn fs() -> @location(0) vec4<f32> { return vec4<f32>(1.0); }';
    const vertexShader = device.createShader({
      label: 'triangle-vs',
      language: 'wgsl',
      stage: 'vertex',
      entryPoint: 'vs',
      code: shaderCode,
    });
    const fragmentShader = device.createShader({
      label: 'triangle-fs',
      language: 'wgsl',
      stage: 'fragment',
      entryPoint: 'fs',
      code: shaderCode,
    });
    const pipeline = device.createRenderPipeline({ vertexShader, fragmentShader });
    const vertices = device.createBuffer({ size: 36, usage: ['vertex'] });

    let passExecutions = 0;
    const graph = new RenderGraph().addPass({
      name: 'scene',
      target: screen,
      inputs: [],
      enabled: true,
      execute(context) {
        passExecutions += 1;
        context.passEncoder.setPipeline(pipeline);
        context.passEncoder.setVertexBuffer(0, vertices);
        context.passEncoder.draw(3);
      },
    });

    const contexts: EngineRenderContext[] = [];
    const renderer: EngineRenderer = {
      render(context) {
        contexts.push(context);
        graph.execute(device);
      },
    };

    const engine = new Engine({
      platform,
      logSink: NOOP_SINK,
      renderer,
    });

    engine.start();
    const executedFrames = platform.pump(2);

    expect(executedFrames).toBe(2);
    expect(passExecutions).toBe(2);
    expect(contexts.map((context) => context.frame)).toEqual([1, 2]);
    expect(contexts[0]!.platform).toBe(platform);
    expect(device.getStats()).toMatchObject({
      framesStarted: 2,
      framesSubmitted: 2,
      framesPresented: 2,
      framesAborted: 0,
      passesExecuted: 2,
      drawCalls: 2,
      vertices: 6,
    });

    // dispose 后停止帧调度，不再执行 RenderGraph。
    engine.dispose();
    platform.pump(1);
    expect(passExecutions).toBe(2);
    expect(device.getStats().framesSubmitted).toBe(2);

    // 显式释放（不依赖 GC）：RenderTarget 与设备资源均归零。
    screen.destroy();
    device.destroy(vertices);
    device.destroy(pipeline);
    device.destroy(vertexShader);
    device.destroy(fragmentShader);

    const finalStats = device.getStats();
    expect(finalStats.resourcesLive).toBe(0);
    expect(finalStats.renderTargetsLive).toBe(0);
  });
});
