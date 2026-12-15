import { describe, expect, test } from 'bun:test';

import { Scheduler, type EngineError } from '../packages/core/src/index';
import { Engine, GameLoop, type EngineState } from '../packages/engine/src/index';
import { HeadlessPlatform } from '../packages/platform/src/index';
import {
  ComponentRegistry,
  defineComponent,
  Scene,
  TRANSFORM_COMPONENT,
  type AnyComponentDefinition,
} from '../packages/scene/src/index';

const NOOP_SINK = { write(): void {} };

interface MoverProps {
  speed: number;
}

const Mover = defineComponent<MoverProps>({
  type: 'mover',
  schema: {
    type: 'object',
    properties: { speed: { type: 'number' } },
    required: ['speed'],
    additionalProperties: false,
  },
  defaults: { speed: 0 },
  hooks: {
    onUpdate(ctx, props, dtMs) {
      const transform = ctx.entity.transform;
      if (transform) {
        transform.position.x += (props.speed * dtMs) / 1000;
      }
    },
  },
});

const Exploding = defineComponent<Record<string, never>>({
  type: 'exploding',
  schema: { type: 'object', properties: {}, additionalProperties: false },
  defaults: {},
  hooks: {
    onUpdate() {
      throw new Error('boom');
    },
  },
});

function createRegistry(...extra: AnyComponentDefinition[]): ComponentRegistry {
  const registry = new ComponentRegistry();
  registry.register(TRANSFORM_COMPONENT);
  registry.register(Mover);
  for (const definition of extra) {
    registry.register(definition);
  }
  return registry;
}

describe('GameLoop', () => {
  test('固定步进按累积时间触发', () => {
    const scheduler = new Scheduler();
    const fixed: number[] = [];
    scheduler.add((ctx) => fixed.push(ctx.dtMs), { phase: 'fixed' });

    const loop = new GameLoop({ scheduler, fixedStepMs: 10, maxFrameDeltaMs: 100, maxFixedStepsPerFrame: 5 });

    loop.tick(0);
    loop.tick(5);
    expect(fixed.length).toBe(0);

    loop.tick(10);
    expect(fixed.length).toBe(1);

    loop.tick(25);
    expect(fixed.length).toBe(2);
    expect(fixed).toEqual([10, 10]);
    expect(loop.frameCount).toBe(4);
  });

  test('超长帧被钳制，并记录丢弃的固定步', () => {
    const scheduler = new Scheduler();
    let fixedRuns = 0;
    scheduler.add(() => {
      fixedRuns += 1;
    }, { phase: 'fixed' });

    const loop = new GameLoop({ scheduler, fixedStepMs: 10, maxFrameDeltaMs: 100, maxFixedStepsPerFrame: 5 });

    loop.tick(0);
    loop.tick(1000);

    expect(fixedRuns).toBe(5);
    expect(loop.stats.droppedFixedSteps).toBe(5);
    expect(loop.lastDeltaMs).toBe(100);
  });

  test('时钟回拨不会产生负增量', () => {
    const scheduler = new Scheduler();
    const loop = new GameLoop({ scheduler, fixedStepMs: 10 });
    loop.tick(100);
    loop.tick(50);
    expect(loop.lastDeltaMs).toBe(0);
    expect(loop.elapsedMs).toBe(0);
  });

  test('帧统计包含 avg / p95 / p99 / fps', () => {
    const scheduler = new Scheduler();
    const loop = new GameLoop({ scheduler, fixedStepMs: 10, sampleSize: 16 });

    // 首帧 delta 为 0（建立时间基准），其后每帧 16ms
    let now = 0;
    loop.tick(now);
    for (let i = 0; i < 8; i += 1) {
      now += 16;
      loop.tick(now);
    }

    const stats = loop.stats;
    expect(stats.frames).toBe(9);
    expect(stats.lastFrameMs).toBe(16);
    expect(stats.maxFrameMs).toBe(16);
    expect(stats.p95FrameMs).toBe(16);
    expect(stats.p99FrameMs).toBe(16);
    expect(stats.avgFrameMs).toBeCloseTo(128 / 9, 3);
    expect(stats.fps).toBeCloseTo(1000 / (128 / 9), 1);
  });

  test('非法步长被拒绝', () => {
    const scheduler = new Scheduler();
    expect(() => new GameLoop({ scheduler, fixedStepMs: 0 })).toThrow(RangeError);
  });
});

describe('Engine（Headless）', () => {
  function createEngine(registry = createRegistry()): { engine: Engine; platform: HeadlessPlatform } {
    const platform = new HeadlessPlatform({ frameDeltaMs: 16 });
    const engine = new Engine({ platform, registry, logSink: NOOP_SINK });
    return { engine, platform };
  }

  function addMover(engine: Engine, speed = 100): Scene {
    const scene = new Scene({ id: 'village', registry: engine.registry });
    const entity = scene.createEntity('player');
    entity.addComponent(TRANSFORM_COMPONENT);
    entity.addComponent(Mover, { speed });
    engine.scenes.register(scene);
    engine.scenes.switchTo('village');
    return scene;
  }

  test('状态机：created → running ⇄ paused → stopped', () => {
    const { engine } = createEngine();
    const states: EngineState[] = [];
    engine.events.on('stateChanged', (e) => states.push(e.to));

    expect(engine.state).toBe('created');
    engine.start();
    expect(engine.state).toBe('running');
    engine.pause();
    expect(engine.state).toBe('paused');
    engine.resume();
    expect(engine.state).toBe('running');
    engine.stop();
    expect(engine.state).toBe('stopped');

    expect(states).toEqual(['running', 'paused', 'running', 'stopped']);
    expect(() => engine.start()).toThrow(/stopped engine/);
  });

  test('Headless 推进帧：固定步进驱动组件逻辑', () => {
    const { engine, platform } = createEngine();
    const scene = addMover(engine, 100);
    const player = scene.requireEntity('player');

    engine.start();
    platform.pump(60);

    expect(engine.loop.frameCount).toBe(60);
    expect(engine.loop.stats.fixedSteps).toBeGreaterThan(0);
    expect(player.transform!.position.x).toBeGreaterThan(0);

    // 100 px/s，60 帧 × 16ms ≈ 0.96s
    expect(player.transform!.position.x).toBeGreaterThan(80);
    expect(player.transform!.position.x).toBeLessThan(100);
  });

  test('暂停后不再推进，恢复后继续', () => {
    const { engine, platform } = createEngine();
    const scene = addMover(engine, 100);
    const player = scene.requireEntity('player');

    engine.start();
    platform.pump(10);
    const afterRun = player.transform!.position.x;

    engine.pause();
    platform.pump(10);
    expect(player.transform!.position.x).toBe(afterRun);

    engine.resume();
    platform.pump(10);
    expect(player.transform!.position.x).toBeGreaterThan(afterRun);
  });

  test('平台 onHide 自动暂停，onShow 自动恢复', () => {
    const { engine, platform } = createEngine();
    addMover(engine);

    engine.start();
    platform.lifecycle.emitHide();
    expect(engine.state).toBe('paused');

    platform.lifecycle.emitShow();
    expect(engine.state).toBe('running');
  });

  test('单帧出错会暂停引擎并上报 error 事件', () => {
    const registry = createRegistry(Exploding);
    const { engine, platform } = createEngine(registry);

    const scene = new Scene({ id: 'boom', registry });
    const entity = scene.createEntity('e');
    entity.addComponent(TRANSFORM_COMPONENT);
    entity.addComponent(Exploding);
    engine.scenes.register(scene);
    engine.scenes.switchTo('boom');

    const errors: EngineError[] = [];
    engine.events.on('error', (e) => errors.push(e.error));

    engine.start();
    platform.pump(3);

    expect(errors.length).toBe(1);
    expect(errors[0]!.code).toBe('INTERNAL');
    expect(engine.state).toBe('paused');
  });

  test('step() 需要 running / paused 状态，并抛出帧内错误', () => {
    const registry = createRegistry(Exploding);
    const { engine } = createEngine(registry);

    expect(() => engine.step(0)).toThrow(/cannot step engine/);

    const scene = new Scene({ id: 'boom', registry });
    const entity = scene.createEntity('e');
    entity.addComponent(TRANSFORM_COMPONENT);
    entity.addComponent(Exploding);
    engine.scenes.register(scene);
    engine.scenes.switchTo('boom');

    engine.start();
    engine.step(0);
    // 第二帧才累积出固定步长，触发 onUpdate 抛错
    expect(() => engine.step(100)).toThrow(/boom/);
  });

  test('场景切换：未注册场景抛 NOT_FOUND', () => {
    const { engine } = createEngine();
    expect(() => engine.scenes.switchTo('missing')).toThrow(/scene not registered/);
  });

  test('dispose 释放订阅与任务', () => {
    const { engine, platform } = createEngine();
    addMover(engine);

    engine.start();
    engine.dispose();

    expect(engine.state).toBe('stopped');
    expect(engine.scheduler.size).toBe(0);

    // 生命周期事件不再影响已释放的引擎
    platform.lifecycle.emitHide();
    expect(engine.state).toBe('stopped');
  });
});
