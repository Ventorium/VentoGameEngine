/**
 * `EnvironmentTimeline`：确定性时间推进、暂停/恢复/时间尺度、天气/光照/氛围事件调度、
 * 上限原子性、无逐帧遍历与模块静态边界测试。
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as ts from 'typescript';

import { EngineError, isEngineError } from '../packages/core/src/index';
import {
  DEFAULT_ENVIRONMENT_DAY_DURATION_MS,
  ENVIRONMENT_TIMELINE_MAX_DAYS_PER_TICK,
  ENVIRONMENT_TIMELINE_MAX_EVENTS_PER_TICK,
  EnvironmentController,
  EnvironmentTimeline,
  deriveEnvironmentUniforms,
} from '../packages/environment/src/index';
import type {
  EnvironmentTimelineEvent,
  EnvironmentTimelineOptions,
  EnvironmentTimelineTickResult,
} from '../packages/environment/src/index';

const ONE_MINUTE_MS = 1440; // dayDurationMs = 1440 → 1 真实毫秒 = 1 游戏分钟
const BINARY_DAY_MS = 1440 * 1024; // 1 真实毫秒 = 1/1024 游戏分钟（二进制精确）

const WORLD_PRESET = {
  version: 1,
  id: 'world',
  name: 'World',
  time: { hour: 8, minute: 0, day: 1, season: 'autumn' },
  weather: { type: 'clear', intensity: 0, wind: { direction: [0, 1], speed: 1 } },
  lighting: { preset: 'auto' },
  atmosphere: { fog: 0.1 },
};

function expectInvalid(fn: () => unknown, path?: string): EngineError {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(isEngineError(caught)).toBe(true);
  const err = caught as EngineError;
  expect(err.code).toBe('INVALID_ARGUMENT');
  expect(typeof err.details?.['path']).toBe('string');
  if (path !== undefined) expect(err.details?.['path']).toBe(path);
  expect(typeof err.hint).toBe('string');
  expect((err.hint ?? '').length).toBeGreaterThan(0);
  return err;
}

function makeTimeline(
  controller: EnvironmentController,
  schedule?: readonly EnvironmentTimelineEvent[],
  dayDurationMs = ONE_MINUTE_MS,
): EnvironmentTimeline {
  return new EnvironmentTimeline({
    controller,
    dayDurationMs,
    ...(schedule === undefined ? {} : { schedule }),
  });
}

describe('构造校验与默认值', () => {
  test('默认选项：dayDurationMs=120000、空 schedule、时钟取自 controller 目标时间', () => {
    const controller = new EnvironmentController();
    const timeline = new EnvironmentTimeline({ controller });

    expect(DEFAULT_ENVIRONMENT_DAY_DURATION_MS).toBe(120_000);
    expect(ENVIRONMENT_TIMELINE_MAX_DAYS_PER_TICK).toBe(366);
    expect(ENVIRONMENT_TIMELINE_MAX_EVENTS_PER_TICK).toBe(1000);
    expect(timeline.controller).toBe(controller);
    expect(timeline.dayDurationMs).toBe(DEFAULT_ENVIRONMENT_DAY_DURATION_MS);
    expect(timeline.schedule).toEqual([]);
    expect(Object.isFrozen(timeline.schedule)).toBe(true);
    expect(timeline.paused).toBe(false);
    expect(timeline.isPaused()).toBe(false);
    expect(timeline.elapsedMs).toBe(0);
    expect(timeline.totalMinutes).toBe(12 * 60);
    expect(timeline.timeOfDay).toBe(0.5);
    expect(timeline.day).toBe(1);
    expect(timeline.hour).toBe(12);
    expect(timeline.minute).toBe(0);
    expect(timeline.firedOnceEventIds).toEqual([]);
    expect(Object.isFrozen(timeline.firedOnceEventIds)).toBe(true);
    expect(controller.uniformVersion).toBe(1);
  });

  test('初始时间从 controller.preset.time 派生 totalMinutes/timeOfDay/day/hour/minute', () => {
    const controller = new EnvironmentController({
      initial: {
        version: 1,
        id: 'custom',
        time: { hour: 8, minute: 30, day: 2, season: 'autumn' },
      },
    });
    const timeline = new EnvironmentTimeline({ controller, dayDurationMs: 5000 });
    expect(timeline.dayDurationMs).toBe(5000);
    expect(timeline.totalMinutes).toBe(1440 + 8 * 60 + 30); // 1950
    expect(timeline.timeOfDay).toBeCloseTo(510 / 1440, 12);
    expect(timeline.day).toBe(2);
    expect(timeline.hour).toBe(8);
    expect(timeline.minute).toBe(30);
    expect(timeline.elapsedMs).toBe(0);
  });

  test('非法 options/controller/dayDurationMs 抛 INVALID_ARGUMENT 且不改变 controller', () => {
    const controller = new EnvironmentController({
      initial: { version: 1, id: 'stable', time: { hour: 10 } },
    });
    const calls: number[] = [];
    controller.subscribe((_u, version) => calls.push(version));
    const beforeVersion = controller.uniformVersion;
    const beforePreset = controller.preset;
    const beforeUniforms = controller.uniforms;

    expectInvalid(
      () => new EnvironmentTimeline(undefined as unknown as EnvironmentTimelineOptions),
      'options',
    );
    expectInvalid(
      () => new EnvironmentTimeline(null as unknown as EnvironmentTimelineOptions),
      'options',
    );
    expectInvalid(
      () => new EnvironmentTimeline([] as unknown as EnvironmentTimelineOptions),
      'options',
    );
    expectInvalid(
      () => new EnvironmentTimeline({ controller: {} as unknown as EnvironmentController }),
      'options.controller',
    );
    expectInvalid(
      () =>
        new EnvironmentTimeline({
          controller: null as unknown as EnvironmentController,
        }),
      'options.controller',
    );

    for (const bad of [0, -1, -0.0001, NaN, Infinity, -Infinity, '120000' as unknown as number]) {
      expectInvalid(
        () => new EnvironmentTimeline({ controller, dayDurationMs: bad }),
        'options.dayDurationMs',
      );
    }

    expect(controller.preset).toBe(beforePreset);
    expect(controller.uniforms).toBe(beforeUniforms);
    expect(controller.uniformVersion).toBe(beforeVersion);
    expect(calls).toEqual([]);
  });

  test('schedule 错误矩阵：结构/id/atTimeOfDay/repeat/transitionMs/action/字段均带 path 与 hint', () => {
    const controller = new EnvironmentController();
    const calls: number[] = [];
    controller.subscribe((_u, version) => calls.push(version));
    const beforeVersion = controller.uniformVersion;
    const beforePreset = controller.preset;
    const beforeUniforms = controller.uniforms;

    const withSchedule = (schedule: unknown): EnvironmentTimeline =>
      new EnvironmentTimeline({
        controller,
        schedule: schedule as readonly EnvironmentTimelineEvent[],
      });

    expectInvalid(() => withSchedule({}), 'options.schedule');
    expectInvalid(() => withSchedule(null), 'options.schedule');
    expectInvalid(() => withSchedule('nope'), 'options.schedule');
    expectInvalid(() => withSchedule([null]), 'options.schedule[0]');
    expectInvalid(
      () => withSchedule([{ id: 'ok', atTimeOfDay: 0.5, action: { lighting: 'auto' }, extra: 1 }]),
      'options.schedule[0].extra',
    );
    expectInvalid(
      () => withSchedule([{ atTimeOfDay: 0.5, action: { lighting: 'auto' } }]),
      'options.schedule[0].id',
    );
    expectInvalid(
      () => withSchedule([{ id: '', atTimeOfDay: 0.5, action: { lighting: 'auto' } }]),
      'options.schedule[0].id',
    );
    expectInvalid(
      () => withSchedule([{ id: 7, atTimeOfDay: 0.5, action: { lighting: 'auto' } }]),
      'options.schedule[0].id',
    );
    expectInvalid(
      () =>
        withSchedule([
          { id: 'dup', atTimeOfDay: 0.25, action: { lighting: 'auto' } },
          { id: 'dup', atTimeOfDay: 0.5, action: { lighting: 'auto' } },
        ]),
      'options.schedule[1].id',
    );

    for (const badTime of [undefined, -0.01, 1, 1.5, NaN, Infinity, -Infinity, '0.5']) {
      expectInvalid(
        () =>
          withSchedule([
            {
              id: 'evt',
              atTimeOfDay: badTime,
              action: { lighting: 'auto' },
            },
          ]),
        'options.schedule[0].atTimeOfDay',
      );
    }

    expectInvalid(
      () =>
        withSchedule([
          { id: 'evt', atTimeOfDay: 0.5, repeat: 'weekly', action: { lighting: 'auto' } },
        ]),
      'options.schedule[0].repeat',
    );
    expectInvalid(
      () =>
        withSchedule([
          { id: 'evt', atTimeOfDay: 0.5, repeat: 1, action: { lighting: 'auto' } },
        ]),
      'options.schedule[0].repeat',
    );

    for (const badTransition of [-1, NaN, Infinity, -Infinity, '10']) {
      expectInvalid(
        () =>
          withSchedule([
            {
              id: 'evt',
              atTimeOfDay: 0.5,
              transitionMs: badTransition,
              action: { lighting: 'auto' },
            },
          ]),
        'options.schedule[0].transitionMs',
      );
    }

    expectInvalid(
      () => withSchedule([{ id: 'evt', atTimeOfDay: 0.5 }]),
      'options.schedule[0].action',
    );
    expectInvalid(
      () => withSchedule([{ id: 'evt', atTimeOfDay: 0.5, action: null }]),
      'options.schedule[0].action',
    );
    expectInvalid(
      () => withSchedule([{ id: 'evt', atTimeOfDay: 0.5, action: {} }]),
      'options.schedule[0].action',
    );
    expectInvalid(
      () => withSchedule([{ id: 'evt', atTimeOfDay: 0.5, action: { extra: 1 } }]),
      'options.schedule[0].action.extra',
    );

    expectInvalid(
      () => withSchedule([{ id: 'evt', atTimeOfDay: 0.5, action: { weather: 5 } }]),
      'options.schedule[0].action.weather',
    );
    expectInvalid(
      () => withSchedule([{ id: 'evt', atTimeOfDay: 0.5, action: { weather: {} } }]),
      'options.schedule[0].action.weather',
    );
    expectInvalid(
      () =>
        withSchedule([
          { id: 'evt', atTimeOfDay: 0.5, action: { weather: { extra: 1 } } },
        ]),
      'options.schedule[0].action.weather.extra',
    );
    expectInvalid(
      () =>
        withSchedule([
          { id: 'evt', atTimeOfDay: 0.5, action: { weather: { type: 'storm' } } },
        ]),
      'options.schedule[0].action.weather.type',
    );
    expectInvalid(
      () =>
        withSchedule([
          { id: 'evt', atTimeOfDay: 0.5, action: { weather: { intensity: 1.2 } } },
        ]),
      'options.schedule[0].action.weather.intensity',
    );
    expectInvalid(
      () =>
        withSchedule([
          { id: 'evt', atTimeOfDay: 0.5, action: { weather: { wind: 5 } } },
        ]),
      'options.schedule[0].action.weather.wind',
    );
    expectInvalid(
      () =>
        withSchedule([
          { id: 'evt', atTimeOfDay: 0.5, action: { weather: { wind: {} } } },
        ]),
      'options.schedule[0].action.weather.wind',
    );
    expectInvalid(
      () =>
        withSchedule([
          { id: 'evt', atTimeOfDay: 0.5, action: { weather: { wind: { extra: 1 } } } },
        ]),
      'options.schedule[0].action.weather.wind.extra',
    );
    expectInvalid(
      () =>
        withSchedule([
          { id: 'evt', atTimeOfDay: 0.5, action: { weather: { wind: { direction: [1] } } } },
        ]),
      'options.schedule[0].action.weather.wind.direction',
    );
    expectInvalid(
      () =>
        withSchedule([
          { id: 'evt', atTimeOfDay: 0.5, action: { weather: { wind: { direction: [1, 'x'] } } } },
        ]),
      'options.schedule[0].action.weather.wind.direction[1]',
    );
    expectInvalid(
      () =>
        withSchedule([
          { id: 'evt', atTimeOfDay: 0.5, action: { weather: { wind: { speed: -1 } } } },
        ]),
      'options.schedule[0].action.weather.wind.speed',
    );

    for (const badLighting of [5, 'neon', null]) {
      expectInvalid(
        () =>
          withSchedule([
            { id: 'evt', atTimeOfDay: 0.5, action: { lighting: badLighting } },
          ]),
        'options.schedule[0].action.lighting',
      );
    }
    for (const badFog of [-0.01, 1.01, NaN, Infinity, '0.5']) {
      expectInvalid(
        () =>
          withSchedule([
            { id: 'evt', atTimeOfDay: 0.5, action: { atmosphere: badFog } },
          ]),
        'options.schedule[0].action.atmosphere',
      );
    }

    expect(controller.preset).toBe(beforePreset);
    expect(controller.uniforms).toBe(beforeUniforms);
    expect(controller.uniformVersion).toBe(beforeVersion);
    expect(calls).toEqual([]);
  });

  test('合法 schedule 规范化/深冻结/填默认值，且不修改输入对象', () => {
    const inputDirection = [3, 4];
    const input = [
      {
        id: 'storm',
        atTimeOfDay: 0.25,
        action: { weather: { type: 'rain', wind: { direction: inputDirection, speed: 2 } } },
      },
    ];
    const snapshot = JSON.stringify(input);
    const controller = new EnvironmentController();
    const timeline = new EnvironmentTimeline({ controller, dayDurationMs: ONE_MINUTE_MS, schedule: input });

    expect(JSON.stringify(input)).toBe(snapshot);
    expect(inputDirection).toEqual([3, 4]);

    const schedule = timeline.schedule;
    expect(Object.isFrozen(schedule)).toBe(true);
    expect(schedule.length).toBe(1);
    const event = schedule[0]!;
    expect(event.id).toBe('storm');
    expect(event.atTimeOfDay).toBe(0.25);
    expect(event.repeat).toBe('daily');
    expect(event.transitionMs).toBe(0);
    expect(event.action.weather?.type).toBe('rain');
    expect(event.action.weather?.intensity).toBeUndefined();
    expect(event.action.weather?.wind?.direction).toEqual([0.6, 0.8]);
    expect(event.action.weather?.wind?.speed).toBe(2);
    for (const value of [
      event,
      event.action,
      event.action.weather,
      event.action.weather?.wind,
      event.action.weather?.wind?.direction,
    ]) {
      expect(Object.isFrozen(value)).toBe(true);
    }
    expect(() => {
      (event as { id: string }).id = 'changed';
    }).toThrow();
  });
});

describe('时间推进', () => {
  test('整数分钟粒度：分钟/天变化才 mergeTime，版本与通知精确递增，season/其他字段保留', () => {
    const controller = new EnvironmentController({
      initial: {
        version: 1,
        id: 'winter-night',
        time: { hour: 23, minute: 58, day: 2, season: 'winter' },
        weather: { type: 'rain', intensity: 0.4 },
        lighting: { preset: 'overcast-soft' },
        atmosphere: { fog: 0.2 },
      },
    });
    const timeline = makeTimeline(controller);
    const calls: number[] = [];
    controller.subscribe((_u, version) => calls.push(version));
    expect(controller.uniformVersion).toBe(1);

    const first: EnvironmentTimelineTickResult = timeline.tick(1); // 23:59 day 2
    expect(first.timeChanged).toBe(true);
    expect(first.changed).toBe(true);
    expect(first.events).toEqual([]);
    expect(first.day).toBe(2);
    expect(first.hour).toBe(23);
    expect(first.minute).toBe(59);
    expect(first.totalMinutes).toBe(1440 + 1439);
    expect(first.elapsedMs).toBe(1);
    expect(first.timeOfDay).toBeCloseTo(1439 / 1440, 12);
    expect(first.uniformVersion).toBe(2);
    expect(controller.preset.time).toEqual({ hour: 23, minute: 59, day: 2, season: 'winter' });
    expect(controller.preset.id).toBe('winter-night');
    expect(controller.preset.weather.type).toBe('rain');
    expect(controller.preset.lighting.preset).toBe('overcast-soft');
    expect(controller.uniformVersion).toBe(2);
    expect(calls).toEqual([2]);

    const second = timeline.tick(1); // 00:00 day 3
    expect(second.day).toBe(3);
    expect(second.hour).toBe(0);
    expect(second.minute).toBe(0);
    expect(second.timeOfDay).toBe(0);
    expect(second.totalMinutes).toBe(2880);
    expect(second.timeChanged).toBe(true);
    expect(second.changed).toBe(true);
    expect(controller.preset.time).toEqual({ hour: 0, minute: 0, day: 3, season: 'winter' });
    expect(controller.uniformVersion).toBe(3);
    expect(calls).toEqual([2, 3]);
  });

  test('子分钟推进不触碰控制器（版本/通知不变），累计到整分钟才 mergeTime；tick(0) no-op', () => {
    const controller = new EnvironmentController();
    const timeline = makeTimeline(controller);
    const calls: number[] = [];
    controller.subscribe((_u, version) => calls.push(version));
    expect(controller.uniformVersion).toBe(1);

    const first = timeline.tick(0.5);
    expect(first.timeChanged).toBe(false);
    expect(first.changed).toBe(false);
    expect(first.events).toEqual([]);
    expect(first.hour).toBe(12);
    expect(first.minute).toBe(0);
    expect(first.totalMinutes).toBe(720.5);
    expect(first.elapsedMs).toBe(0.5);
    expect(first.timeOfDay).toBeCloseTo((12 * 60 + 0.5) / 1440, 12);
    expect(first.uniformVersion).toBe(1);
    expect(controller.uniformVersion).toBe(1);
    expect(controller.preset.time).toEqual({ hour: 12, minute: 0, day: 1, season: 'spring' });
    expect(calls).toEqual([]);

    const second = timeline.tick(0.5);
    expect(second.timeChanged).toBe(true);
    expect(second.changed).toBe(true);
    expect(second.hour).toBe(12);
    expect(second.minute).toBe(1);
    expect(second.totalMinutes).toBe(721);
    expect(second.elapsedMs).toBe(1);
    expect(second.timeOfDay).toBeCloseTo(721 / 1440, 12);
    expect(second.uniformVersion).toBe(2);
    expect(controller.uniformVersion).toBe(2);
    expect(controller.preset.time).toEqual({ hour: 12, minute: 1, day: 1, season: 'spring' });
    expect(calls).toEqual([2]);

    const noop = timeline.tick(0);
    expect(noop.timeChanged).toBe(false);
    expect(noop.changed).toBe(false);
    expect(noop.events).toEqual([]);
    expect(noop.totalMinutes).toBe(721);
    expect(noop.elapsedMs).toBe(1);
    expect(noop.uniformVersion).toBe(2);
    expect(controller.uniformVersion).toBe(2);
    expect(calls).toEqual([2]);
  });

  test('大 dt 跨多分钟/多天：每次 tick 最多一次 mergeTime；仅 day 变化且可见 uniforms 同值时版本不增', () => {
    const controller = new EnvironmentController();
    const timeline = makeTimeline(controller);
    const calls: number[] = [];
    controller.subscribe((_u, version) => calls.push(version));

    const manyMinutes = timeline.tick(1000); // 12:00 → 次日 04:40
    expect(manyMinutes.day).toBe(2);
    expect(manyMinutes.hour).toBe(4);
    expect(manyMinutes.minute).toBe(40);
    expect(manyMinutes.totalMinutes).toBe(1720);
    expect(manyMinutes.timeChanged).toBe(true);
    expect(manyMinutes.changed).toBe(true);
    expect(manyMinutes.events).toEqual([]);
    expect(manyMinutes.uniformVersion).toBe(2);
    expect(controller.preset.time).toEqual({ hour: 4, minute: 40, day: 2, season: 'spring' });
    expect(calls).toEqual([2]); // 跨越 1000 分钟但仅一次 mergeTime

    const dayOnlyController = new EnvironmentController();
    const dayOnlyTimeline = makeTimeline(dayOnlyController);
    const dayCalls: number[] = [];
    dayOnlyController.subscribe((_u, version) => dayCalls.push(version));
    const wholeDays = dayOnlyTimeline.tick(3 * 1440); // 第 1 天 12:00 → 第 4 天 12:00
    expect(wholeDays.day).toBe(4);
    expect(wholeDays.hour).toBe(12);
    expect(wholeDays.minute).toBe(0);
    expect(wholeDays.timeOfDay).toBe(0.5);
    expect(wholeDays.timeChanged).toBe(true);
    expect(wholeDays.changed).toBe(true);
    expect(wholeDays.totalMinutes).toBe(720 + 3 * 1440);
    expect(dayOnlyController.preset.time.day).toBe(4);
    expect(dayOnlyController.uniformVersion).toBe(1); // 可见 uniforms 未变：不递增版本/不通知
    expect(wholeDays.uniformVersion).toBe(1);
    expect(dayCalls).toEqual([]);
  });

  test('二进制精确 dt 累计 1000 次无 drift；分钟更新次数/版本/通知精确', () => {
    const controller = new EnvironmentController();
    const timeline = makeTimeline(controller, undefined, BINARY_DAY_MS);
    const calls: number[] = [];
    controller.subscribe((_u, version) => calls.push(version));

    for (let i = 0; i < 1000; i += 1) {
      timeline.tick(16); // 16ms = 16/1024 = 0.015625 游戏分钟
    }
    expect(timeline.totalMinutes).toBe(735.625);
    expect(timeline.elapsedMs).toBe(16000);
    expect(timeline.day).toBe(1);
    expect(timeline.hour).toBe(12);
    expect(timeline.minute).toBe(15);
    expect(timeline.timeOfDay).toBeCloseTo(735.625 / 1440, 12);
    expect(controller.preset.time).toEqual({ hour: 12, minute: 15, day: 1, season: 'spring' });
    expect(controller.uniformVersion).toBe(1 + 15);
    expect(calls.length).toBe(15);
    expect(calls[calls.length - 1]).toBe(16);
  });

  test('时间跨越 366 天允许；非法 deltaMs 抛 INVALID_ARGUMENT 且状态不变', () => {
    const controller = new EnvironmentController();
    const timeline = makeTimeline(controller);
    const calls: number[] = [];
    controller.subscribe((_u, version) => calls.push(version));

    const boundary = timeline.tick(366 * 1440);
    expect(boundary.day).toBe(367);
    expect(boundary.hour).toBe(12);
    expect(boundary.minute).toBe(0);
    expect(boundary.timeChanged).toBe(true);
    expect(boundary.changed).toBe(true);
    expect(boundary.totalMinutes).toBe(720 + 366 * 1440);
    expect(controller.preset.time.day).toBe(367);
    expect(controller.uniformVersion).toBe(1);
    expect(calls).toEqual([]);

    const beforeTotal = timeline.totalMinutes;
    const beforeElapsed = timeline.elapsedMs;
    const beforeDay = timeline.day;
    const beforeHour = timeline.hour;
    const beforeMinute = timeline.minute;
    for (const bad of [-1, NaN, Infinity, -Infinity, '10' as unknown as number]) {
      expectInvalid(() => timeline.tick(bad), 'deltaMs');
    }
    expect(timeline.totalMinutes).toBe(beforeTotal);
    expect(timeline.elapsedMs).toBe(beforeElapsed);
    expect(timeline.day).toBe(beforeDay);
    expect(timeline.hour).toBe(beforeHour);
    expect(timeline.minute).toBe(beforeMinute);
    expect(controller.preset.time.day).toBe(367);
    expect(controller.uniformVersion).toBe(1);
    expect(calls).toEqual([]);
  });
});

describe('暂停 / 恢复 / 时间尺度 / elapsedMs', () => {
  test('tick(0) 与暂停态立即 no-op：不推进、不调用控制器、不触发事件', () => {
    const controller = new EnvironmentController();
    const timeline = makeTimeline(controller, [
      { id: 'dusk', atTimeOfDay: 0.75, action: { atmosphere: 0.5 } },
    ]);
    const calls: number[] = [];
    controller.subscribe((_u, version) => calls.push(version));

    const zero = timeline.tick(0);
    expect(zero.changed).toBe(false);
    expect(zero.timeChanged).toBe(false);
    expect(zero.events).toEqual([]);
    expect(timeline.totalMinutes).toBe(720);
    expect(timeline.elapsedMs).toBe(0);

    timeline.pause();
    expect(timeline.paused).toBe(true);
    expect(timeline.isPaused()).toBe(true);

    const paused = timeline.tick(1000);
    expect(paused.changed).toBe(false);
    expect(paused.timeChanged).toBe(false);
    expect(paused.events).toEqual([]);
    expect(paused.timeOfDay).toBe(0.5);
    expect(timeline.totalMinutes).toBe(720);
    expect(timeline.elapsedMs).toBe(0);
    expect(controller.preset.atmosphere.fog).toBe(0);
    expect(controller.uniformVersion).toBe(1);
    expect(calls).toEqual([]);

    // 暂停时极大的 delta 也直接 no-op（不触发天数/事件上限错误）
    const pausedHuge = timeline.tick(1_000_000_000);
    expect(pausedHuge.changed).toBe(false);
    expect(timeline.totalMinutes).toBe(720);

    // 暂停时仍校验 deltaMs
    expectInvalid(() => timeline.tick(-1), 'deltaMs');

    timeline.pause(); // 幂等
    timeline.resume();
    timeline.resume(); // 幂等
    expect(timeline.paused).toBe(false);
    const resumed = timeline.tick(1);
    expect(resumed.timeChanged).toBe(true);
    expect(resumed.changed).toBe(true);
    expect(resumed.minute).toBe(1);
    expect(timeline.totalMinutes).toBe(721);
    expect(controller.uniformVersion).toBe(2);
    expect(calls).toEqual([2]);
  });

  test('setDayDurationMs 保持 totalMinutes/elapsedMs；非法值拒绝且不改变状态', () => {
    const controller = new EnvironmentController();
    const timeline = makeTimeline(controller);
    const calls: number[] = [];
    controller.subscribe((_u, version) => calls.push(version));

    timeline.tick(60); // 12:00 → 13:00 day 1
    expect(timeline.totalMinutes).toBe(780);
    expect(timeline.elapsedMs).toBe(60);
    expect(controller.preset.time).toEqual({ hour: 13, minute: 0, day: 1, season: 'spring' });
    const versionAfterHour = controller.uniformVersion;
    const callsAfterHour = [...calls];

    timeline.setDayDurationMs(2880); // 2ms = 1 游戏分钟
    expect(timeline.dayDurationMs).toBe(2880);
    expect(timeline.totalMinutes).toBe(780);
    expect(timeline.elapsedMs).toBe(60);
    expect(timeline.hour).toBe(13);
    expect(timeline.minute).toBe(0);
    expect(controller.uniformVersion).toBe(versionAfterHour);
    expect(calls).toEqual(callsAfterHour);

    timeline.tick(1440); // 720 分钟 → 次日 01:00
    expect(timeline.totalMinutes).toBe(1500);
    expect(timeline.day).toBe(2);
    expect(timeline.hour).toBe(1);
    expect(timeline.minute).toBe(0);
    expect(timeline.elapsedMs).toBe(1500);
    expect(controller.preset.time).toEqual({ hour: 1, minute: 0, day: 2, season: 'spring' });

    const beforeDuration = timeline.dayDurationMs;
    const beforeTotal = timeline.totalMinutes;
    const beforeElapsed = timeline.elapsedMs;
    const beforeVersion = controller.uniformVersion;
    for (const bad of [0, -1, NaN, Infinity, -Infinity, '1440' as unknown as number]) {
      expectInvalid(() => timeline.setDayDurationMs(bad), 'dayDurationMs');
    }
    expect(timeline.dayDurationMs).toBe(beforeDuration);
    expect(timeline.totalMinutes).toBe(beforeTotal);
    expect(timeline.elapsedMs).toBe(beforeElapsed);
    expect(controller.uniformVersion).toBe(beforeVersion);
  });

  test('elapsedMs 只累计未暂停推进的模拟毫秒；tick(0) 不增加', () => {
    const controller = new EnvironmentController();
    const timeline = makeTimeline(controller);
    timeline.tick(2.5);
    expect(timeline.elapsedMs).toBe(2.5);
    timeline.pause();
    timeline.tick(100);
    expect(timeline.elapsedMs).toBe(2.5);
    timeline.resume();
    timeline.tick(1.5);
    expect(timeline.elapsedMs).toBe(4);
    timeline.tick(0);
    expect(timeline.elapsedMs).toBe(4);
    expect(timeline.totalMinutes).toBe(724);
    expect(timeline.hour).toBe(12);
    expect(timeline.minute).toBe(4);
  });
});

describe('事件调度', () => {
  test('daily 事件在 (old, new] 触发：等号包含、旧时刻排除；action 局部合并并保留其他字段', () => {
    const controller = new EnvironmentController({ initial: WORLD_PRESET });
    const timeline = makeTimeline(controller, [
      {
        id: 'morning-rain',
        atTimeOfDay: 0.25,
        action: { weather: { type: 'rain', intensity: 0.6, wind: { speed: 3 } } },
      },
    ]);
    const calls: number[] = [];
    controller.subscribe((_u, version) => calls.push(version));
    expect(controller.uniformVersion).toBe(1);

    const before = timeline.tick(1319); // 第 1 天 08:00 → 第 2 天 05:59
    expect(before.day).toBe(2);
    expect(before.hour).toBe(5);
    expect(before.minute).toBe(59);
    expect(before.events).toEqual([]);
    expect(before.timeChanged).toBe(true);
    expect(controller.uniformVersion).toBe(2);
    expect(calls).toEqual([2]);

    const trigger = timeline.tick(1); // 正好到第 2 天 06:00（包含上限）
    expect(trigger.day).toBe(2);
    expect(trigger.hour).toBe(6);
    expect(trigger.minute).toBe(0);
    expect(trigger.events).toEqual(['morning-rain']);
    expect(trigger.timeChanged).toBe(true);
    expect(trigger.changed).toBe(true);
    // mergeTime 一次 + 事件 setPreset 一次（两次可见变化 → 版本 +2）
    expect(trigger.uniformVersion).toBe(4);
    expect(controller.uniformVersion).toBe(4);
    expect(calls).toEqual([2, 3, 4]);

    const preset = controller.preset;
    expect(preset.id).toBe('world');
    expect(preset.name).toBe('World');
    expect(preset.time).toEqual({ hour: 6, minute: 0, day: 2, season: 'autumn' });
    expect(preset.weather).toEqual({
      type: 'rain',
      intensity: 0.6,
      wind: { direction: [0, 1], speed: 3 },
    });
    expect(preset.lighting.preset).toBe('auto');
    expect(preset.atmosphere.fog).toBe(0.1);
    expect(controller.state.weatherType).toBe('rain');
    expect(controller.state.intensity).toBe(0.6);
    expect(controller.state.fog).toBe(0.1);

    const nextDayApproach = timeline.tick(1439); // → 第 3 天 05:59
    expect(nextDayApproach.day).toBe(3);
    expect(nextDayApproach.hour).toBe(5);
    expect(nextDayApproach.minute).toBe(59);
    expect(nextDayApproach.events).toEqual([]);

    const repeat = timeline.tick(1); // → 第 3 天 06:00：daily 再次触发
    expect(repeat.events).toEqual(['morning-rain']);
    expect(repeat.changed).toBe(true);
    expect(controller.preset.time).toEqual({ hour: 6, minute: 0, day: 3, season: 'autumn' });
    // 事件目标与当前可见目标一致（仅时间同步生效）：只 mergeTime 递增一次版本/通知
    expect(repeat.uniformVersion).toBe(6);
    expect(calls).toEqual([2, 3, 4, 5, 6]);
  });

  test('起始时刻正好等于事件时刻不立即触发；once 只触发一次并可查询 firedOnceEventIds', () => {
    const controller = new EnvironmentController({
      initial: { version: 1, id: 'six', time: { hour: 6, minute: 0, day: 1 } },
    });
    const timeline = makeTimeline(controller, [
      { id: 'daily-6', atTimeOfDay: 0.25, action: { atmosphere: 0.2 } },
      {
        id: 'once-6',
        atTimeOfDay: 0.25,
        repeat: 'once',
        action: { lighting: 'bright-day' },
      },
    ]);

    expect(timeline.tick(0).events).toEqual([]);
    const afterOneMinute = timeline.tick(1); // 06:01
    expect(afterOneMinute.events).toEqual([]);
    expect(controller.preset.atmosphere.fog).toBe(0);
    expect(controller.preset.lighting.preset).toBe('auto');
    expect(timeline.firedOnceEventIds).toEqual([]);

    const atNextSix = timeline.tick(1439); // 第 2 天 06:00（含等号）
    expect(atNextSix.day).toBe(2);
    expect(atNextSix.hour).toBe(6);
    expect(atNextSix.minute).toBe(0);
    expect(atNextSix.events).toEqual(['daily-6', 'once-6']);
    expect(controller.preset.atmosphere.fog).toBe(0.2);
    expect(controller.preset.lighting.preset).toBe('bright-day');
    expect(timeline.firedOnceEventIds).toEqual(['once-6']);
    expect(Object.isFrozen(timeline.firedOnceEventIds)).toBe(true);

    const nextDay = timeline.tick(1440); // 第 3 天 06:00
    expect(nextDay.events).toEqual(['daily-6']);
    expect(timeline.firedOnceEventIds).toEqual(['once-6']);
    expect(controller.preset.lighting.preset).toBe('bright-day');
  });

  test('多事件同 tick 按绝对时间与计划下标触发；后触发基于前触发目标继续局部合并', () => {
    const controller = new EnvironmentController({
      initial: {
        version: 1,
        id: 'combo',
        time: { hour: 11, minute: 0, day: 1, season: 'summer' },
        weather: { type: 'clear', intensity: 0, wind: { direction: [1, 0], speed: 0 } },
        lighting: { preset: 'auto' },
        atmosphere: { fog: 0.1 },
      },
    });
    const timeline = makeTimeline(controller, [
      {
        id: 'noon-b',
        atTimeOfDay: 0.5,
        action: { weather: { type: 'rain', intensity: 0.7 } },
      },
      { id: 'noon-a', atTimeOfDay: 0.5, action: { atmosphere: 0.4 } },
      { id: 'afternoon', atTimeOfDay: 0.625, action: { lighting: 'night-blue' } },
      {
        id: 'morning',
        atTimeOfDay: 0.25,
        action: { weather: { type: 'snow', intensity: 0.2 } },
      },
    ]);
    const calls: number[] = [];
    controller.subscribe((_u, version) => calls.push(version));

    const result = timeline.tick(300); // 11:00 → 16:00，跨越 12:00 两个事件与 15:00 一个事件
    expect(result.day).toBe(1);
    expect(result.hour).toBe(16);
    expect(result.minute).toBe(0);
    expect(result.events).toEqual(['noon-b', 'noon-a', 'afternoon']);
    expect(result.timeChanged).toBe(true);
    expect(result.changed).toBe(true);
    expect(result.uniformVersion).toBe(5);
    expect(controller.uniformVersion).toBe(5);
    expect(calls).toEqual([2, 3, 4, 5]);

    const preset = controller.preset;
    expect(preset.time).toEqual({ hour: 16, minute: 0, day: 1, season: 'summer' });
    expect(preset.weather).toEqual({
      type: 'rain',
      intensity: 0.7,
      wind: { direction: [1, 0], speed: 0 },
    });
    expect(preset.atmosphere.fog).toBe(0.4);
    expect(preset.lighting.preset).toBe('night-blue');
  });

  test('跨多天 tick：所有事件按时间排序，daily 每天触发、once 仅首次', () => {
    const controller = new EnvironmentController({
      initial: { version: 1, id: 'midnight', time: { hour: 0, minute: 0, day: 1 } },
    });
    const timeline = makeTimeline(controller, [
      { id: 'daily-noon', atTimeOfDay: 0.5, action: { atmosphere: 0.1 } },
      {
        id: 'once-noon',
        atTimeOfDay: 0.5,
        repeat: 'once',
        action: { lighting: 'bright-day' },
      },
      {
        id: 'daily-dusk',
        atTimeOfDay: 0.75,
        action: { weather: { type: 'fog', intensity: 0.5 } },
      },
    ]);

    const first = timeline.tick(1); // 00:00 → 00:01（起始 00:00 事件若存在也不在 (old,new]）
    expect(first.events).toEqual([]);
    expect(first.day).toBe(1);
    expect(first.minute).toBe(1);

    const multiDay = timeline.tick(2 * 1440 - 1); // 第 1 天 00:01 → 第 3 天 00:00
    expect(multiDay.day).toBe(3);
    expect(multiDay.hour).toBe(0);
    expect(multiDay.minute).toBe(0);
    expect(multiDay.events).toEqual([
      'daily-noon',
      'once-noon',
      'daily-dusk',
      'daily-noon',
      'daily-dusk',
    ]);
    expect(multiDay.changed).toBe(true);
    expect(timeline.firedOnceEventIds).toEqual(['once-noon']);

    const preset = controller.preset;
    expect(preset.time).toEqual({ hour: 0, minute: 0, day: 3, season: 'spring' });
    expect(preset.weather.type).toBe('fog');
    expect(preset.weather.intensity).toBe(0.5);
    expect(preset.atmosphere.fog).toBe(0.1);
    expect(preset.lighting.preset).toBe('bright-day');

    const nextDay = timeline.tick(1440); // 第 3 天 00:00 → 第 4 天 00:00
    expect(nextDay.events).toEqual(['daily-noon', 'daily-dusk']);
    expect(nextDay.day).toBe(4);
    expect(timeline.firedOnceEventIds).toEqual(['once-noon']);
  });

  test('午夜 atTimeOfDay=0 事件在次日 00:00 触发（起始 00:00 排除），可连续多天触发', () => {
    const controller = new EnvironmentController({
      initial: { version: 1, id: 'wrap', time: { hour: 0, minute: 0, day: 1 } },
    });
    const timeline = makeTimeline(controller, [
      { id: 'midnight', atTimeOfDay: 0, action: { atmosphere: 0.3 } },
    ]);

    const toDay2 = timeline.tick(1440);
    expect(toDay2.day).toBe(2);
    expect(toDay2.minute).toBe(0);
    expect(toDay2.events).toEqual(['midnight']);

    const toDay5 = timeline.tick(3 * 1440); // 第 2 天 00:00 → 第 5 天 00:00
    expect(toDay5.day).toBe(5);
    expect(toDay5.events).toEqual(['midnight', 'midnight', 'midnight']);
    expect(controller.preset.atmosphere.fog).toBe(0.3);
  });

  test('事件 transitionMs：触发启动 controller 过渡，update 推进版本/进度；默认 0 立即完成', () => {
    const controller = new EnvironmentController({
      initial: { version: 1, id: 'trans', time: { hour: 11, minute: 59, day: 1 } },
    });
    const timeline = makeTimeline(controller, [
      {
        id: 'snow-noon',
        atTimeOfDay: 0.5,
        transitionMs: 500,
        action: { weather: { type: 'snow', intensity: 0.8 }, lighting: 'night-blue' },
      },
    ]);
    const calls: number[] = [];
    controller.subscribe((_u, version) => calls.push(version));

    const result = timeline.tick(1); // 11:59 → 12:00
    expect(result.events).toEqual(['snow-noon']);
    expect(result.timeChanged).toBe(true);
    expect(result.changed).toBe(true);
    expect(result.uniformVersion).toBe(2); // mergeTime 立即生效 +1；过渡启动本身不递增版本
    expect(controller.transitioning).toBe(true);
    expect(controller.progress).toBe(0);
    expect(controller.preset.weather.type).toBe('snow');
    expect(controller.preset.weather.intensity).toBe(0.8);
    expect(controller.preset.lighting.preset).toBe('night-blue');
    expect(controller.state.weatherType).toBe('snow');
    expect(calls).toEqual([2]);

    expect(controller.update(250)).toBe(true);
    expect(controller.transitioning).toBe(true);
    expect(controller.progress).toBe(0.5);
    expect(controller.uniformVersion).toBe(3);
    expect(calls).toEqual([2, 3]);

    expect(controller.update(250)).toBe(true);
    expect(controller.transitioning).toBe(false);
    expect(controller.progress).toBe(1);
    expect(controller.uniformVersion).toBe(4);
    expect(calls).toEqual([2, 3, 4]);
    expect(controller.uniforms).toEqual(deriveEnvironmentUniforms(controller.preset));

    const immediateController = new EnvironmentController({
      initial: { version: 1, id: 'immediate', time: { hour: 11, minute: 59, day: 1 } },
    });
    const immediateTimeline = makeTimeline(immediateController, [
      {
        id: 'fog-noon',
        atTimeOfDay: 0.5,
        action: { atmosphere: 0.4 },
      },
    ]);
    const immediate = immediateTimeline.tick(1);
    expect(immediate.events).toEqual(['fog-noon']);
    expect(immediateController.transitioning).toBe(false);
    expect(immediateController.progress).toBe(1);
    expect(immediateController.preset.atmosphere.fog).toBe(0.4);
    expect(immediateController.uniformVersion).toBe(3); // mergeTime +1，setPreset 立即 +1
    expect(immediate.uniformVersion).toBe(3);
  });

  test('事件过渡跨下一分钟 tick 不被截断：mergeTime 保留进度并收敛到含新时间的目标', () => {
    const controller = new EnvironmentController({
      initial: { version: 1, id: 'cross-tick', time: { hour: 11, minute: 59, day: 1 } },
    });
    const timeline = makeTimeline(controller, [
      {
        id: 'snow-noon',
        atTimeOfDay: 0.5,
        transitionMs: 500,
        action: { weather: { type: 'snow', intensity: 0.8 }, lighting: 'night-blue' },
      },
    ]);

    const first = timeline.tick(1); // 11:59 → 12:00，事件启动过渡
    expect(first.events).toEqual(['snow-noon']);
    expect(controller.transitioning).toBe(true);
    expect(controller.progress).toBe(0);

    expect(controller.update(200)).toBe(true);
    const progressBefore = controller.progress;
    expect(progressBefore).toBeCloseTo(0.4, 12);

    const second = timeline.tick(1); // 12:00 → 12:01，分钟推进不得取消事件过渡
    expect(second.timeChanged).toBe(true);
    expect(second.events).toEqual([]);
    expect(controller.transitioning).toBe(true);
    expect(controller.progress).toBeCloseTo(progressBefore, 12);
    expect(controller.preset.time).toEqual({ hour: 12, minute: 1, day: 1, season: 'spring' });
    expect(controller.preset.weather.type).toBe('snow');

    expect(controller.update(300)).toBe(true);
    expect(controller.transitioning).toBe(false);
    expect(controller.uniforms).toEqual(deriveEnvironmentUniforms(controller.preset));
    expect(controller.uniforms.timeOfDay).toBeCloseTo((12 * 60 + 1) / 1440, 12);
  });

  test('事件触发但目标可见状态无变化：events 记录且 changed:true，控制器版本/通知不变', () => {
    const controller = new EnvironmentController();
    const timeline = makeTimeline(controller, [
      {
        id: 'noop-noon',
        atTimeOfDay: 720.5 / 1440,
        action: { lighting: 'auto' },
      },
    ]);
    const calls: number[] = [];
    controller.subscribe((_u, version) => calls.push(version));

    const before = timeline.tick(0.25); // 12:00 → 12:00:15（游戏分钟 720.25）
    expect(before.events).toEqual([]);
    expect(before.timeChanged).toBe(false);
    expect(before.changed).toBe(false);

    const result = timeline.tick(0.5); // 720.25 → 720.75，跨过 720.5 但不跨分钟
    expect(result.events).toEqual(['noop-noon']);
    expect(result.timeChanged).toBe(false);
    expect(result.changed).toBe(true);
    expect(result.minute).toBe(0);
    expect(result.hour).toBe(12);
    expect(result.uniformVersion).toBe(1);
    expect(controller.uniformVersion).toBe(1);
    expect(calls).toEqual([]);
    expect(controller.preset.lighting.preset).toBe('auto');
  });
});

describe('上限与原子性', () => {
  test('单次 tick 跨越 >366 天抛 INVALID_ARGUMENT 且不修改任何状态', () => {
    const controller = new EnvironmentController({
      initial: WORLD_PRESET,
    });
    const timeline = makeTimeline(controller, [
      {
        id: 'once-rain',
        atTimeOfDay: 0.5,
        repeat: 'once',
        action: { weather: { type: 'rain', intensity: 0.9 } },
      },
    ]);
    const calls: number[] = [];
    controller.subscribe((_u, version) => calls.push(version));
    const beforePreset = controller.preset;
    const beforeVersion = controller.uniformVersion;

    const error = expectInvalid(() => timeline.tick(367 * 1440), 'deltaMs');
    expect(error.details?.['days']).toBe(367);
    expect(error.details?.['maxDays']).toBe(ENVIRONMENT_TIMELINE_MAX_DAYS_PER_TICK);

    expect(timeline.totalMinutes).toBe(480);
    expect(timeline.elapsedMs).toBe(0);
    expect(timeline.day).toBe(1);
    expect(timeline.hour).toBe(8);
    expect(timeline.minute).toBe(0);
    expect(timeline.firedOnceEventIds).toEqual([]);
    expect(controller.preset).toBe(beforePreset);
    expect(controller.uniformVersion).toBe(beforeVersion);
    expect(calls).toEqual([]);
  });

  test('单次 tick 触发 >1000 事件抛 INVALID_ARGUMENT 且不部分触发；恰好 1000 个允许', () => {
    const schedule: EnvironmentTimelineEvent[] = [
      { id: 'e1', atTimeOfDay: 0.25, action: { atmosphere: 0 } },
      { id: 'e2', atTimeOfDay: 0.5, action: { atmosphere: 0 } },
      { id: 'e3', atTimeOfDay: 0.625, action: { atmosphere: 0 } },
      { id: 'e4', atTimeOfDay: 0.75, action: { atmosphere: 0 } },
    ];

    const allowedController = new EnvironmentController({
      initial: { version: 1, id: 'allowed', time: { hour: 0, minute: 0, day: 1 } },
    });
    const allowedTimeline = makeTimeline(allowedController, schedule);
    const allowed = allowedTimeline.tick(250 * 1440); // 250 天 × 4 事件 = 恰好 1000
    expect(allowed.day).toBe(251);
    expect(allowed.hour).toBe(0);
    expect(allowed.minute).toBe(0);
    expect(allowed.events.length).toBe(1000);
    expect(allowed.events[0]).toBe('e1');
    expect(allowed.events[999]).toBe('e4');
    expect(allowed.changed).toBe(true);
    expect(allowedController.preset.time).toEqual({ hour: 0, minute: 0, day: 251, season: 'spring' });

    const rejectedController = new EnvironmentController({
      initial: { version: 1, id: 'rejected', time: { hour: 0, minute: 0, day: 1 } },
    });
    const rejectedTimeline = makeTimeline(rejectedController, schedule);
    const calls: number[] = [];
    rejectedController.subscribe((_u, version) => calls.push(version));
    const beforePreset = rejectedController.preset;
    const beforeVersion = rejectedController.uniformVersion;

    const error = expectInvalid(() => rejectedTimeline.tick(251 * 1440), 'deltaMs'); // 1004 个事件
    expect(error.details?.['maxEvents']).toBe(ENVIRONMENT_TIMELINE_MAX_EVENTS_PER_TICK);

    expect(rejectedTimeline.totalMinutes).toBe(0);
    expect(rejectedTimeline.elapsedMs).toBe(0);
    expect(rejectedTimeline.day).toBe(1);
    expect(rejectedTimeline.firedOnceEventIds).toEqual([]);
    expect(rejectedController.preset).toBe(beforePreset);
    expect(rejectedController.uniformVersion).toBe(beforeVersion);
    expect(calls).toEqual([]);
  });
});

describe('确定性、无逐帧遍历与静态边界', () => {
  test('相同初始状态与 tick 序列重复运行产生完全相同结果（无 wall clock / 随机）', () => {
    const run = (): {
      readonly results: readonly Record<string, unknown>[];
      readonly preset: unknown;
      readonly uniforms: unknown;
      readonly version: number;
    } => {
      const controller = new EnvironmentController({ initial: WORLD_PRESET });
      const timeline = makeTimeline(controller, [
        {
          id: 'rain-noon',
          atTimeOfDay: 0.5,
          action: { weather: { type: 'rain', intensity: 0.5 } },
          transitionMs: 0,
        },
        {
          id: 'once-dusk',
          atTimeOfDay: 0.75,
          repeat: 'once',
          action: { lighting: 'sunset-warm', atmosphere: 0.35 },
          transitionMs: 0,
        },
        {
          id: 'snow-midnight',
          atTimeOfDay: 0,
          action: { weather: { type: 'snow', intensity: 0.25 } },
        },
      ]);
      const deltas = [0, 16, 137, 0, 415, 1440, 3, 0.5, 5000, 0, 42];
      const results = deltas.map((delta) => {
        const result = timeline.tick(delta);
        return {
          timeOfDay: result.timeOfDay,
          hour: result.hour,
          minute: result.minute,
          day: result.day,
          totalMinutes: result.totalMinutes,
          elapsedMs: result.elapsedMs,
          timeChanged: result.timeChanged,
          events: [...result.events],
          changed: result.changed,
          uniformVersion: result.uniformVersion,
        };
      });
      return {
        results,
        preset: controller.preset,
        uniforms: controller.uniforms,
        version: controller.uniformVersion,
      };
    };

    const first = run();
    const second = run();
    expect(second).toEqual(first);
    expect(first.results.length).toBe(11);
  });

  test('空闲 tick 零控制器操作：未跨分钟不递增版本/不通知，跨一分钟仅一次通知', () => {
    const controller = new EnvironmentController();
    const timeline = makeTimeline(controller, undefined, BINARY_DAY_MS);
    const calls: number[] = [];
    controller.subscribe((_u, version) => calls.push(version));

    for (let i = 0; i < 63; i += 1) {
      const result = timeline.tick(16); // 63/64 分钟：分钟未变
      expect(result.changed).toBe(false);
      expect(result.timeChanged).toBe(false);
      expect(result.uniformVersion).toBe(1);
    }
    expect(controller.uniformVersion).toBe(1);
    expect(calls).toEqual([]);

    const crossing = timeline.tick(16); // 第 64 个 16ms：恰好跨 1 分钟
    expect(crossing.changed).toBe(true);
    expect(crossing.timeChanged).toBe(true);
    expect(crossing.uniformVersion).toBe(2);
    expect(controller.uniformVersion).toBe(2);
    expect(calls).toEqual([2]);
  });

  test('timeline.ts 静态边界：只导入 core/相对模块，无 node/DOM/定时器/随机/系统时钟/any', () => {
    const repoRoot = resolve(import.meta.dir, '..');
    const srcDir = resolve(repoRoot, 'packages', 'environment', 'src');
    const file = resolve(srcDir, 'timeline.ts');
    const text = readFileSync(file, 'utf8');
    const sourceFile = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

    const forbiddenGlobals = new Set([
      'wx',
      'tt',
      'document',
      'window',
      'navigator',
      'localStorage',
      'sessionStorage',
      'fetch',
      'XMLHttpRequest',
      'WebSocket',
      'Worker',
      'process',
      'Bun',
      'Deno',
      'require',
      'module',
      'exports',
      'console',
      'setTimeout',
      'setInterval',
      'clearTimeout',
      'clearInterval',
      'requestAnimationFrame',
      'Date',
      'performance',
      'globalThis',
    ]);
    const forbiddenCalls = new Set([
      'setTimeout',
      'setInterval',
      'clearTimeout',
      'clearInterval',
      'queueMicrotask',
      'requestAnimationFrame',
      'fetch',
      'require',
      'eval',
      'Function',
    ]);
    const forbiddenProps: readonly (readonly [string, string])[] = [
      ['Date', 'now'],
      ['performance', 'now'],
      ['Math', 'random'],
    ];
    const issues: string[] = [];

    const visit = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
        const specifier = node.moduleSpecifier;
        if (specifier !== undefined && ts.isStringLiteral(specifier)) {
          const value = specifier.text;
          if (value.startsWith('.')) {
            const resolved = resolve(srcDir, value);
            if (!(resolved === srcDir || resolved.startsWith(`${srcDir}/`))) {
              issues.push(`相对导入越出 src: ${value}`);
            }
          } else if (value !== '@ventogame/core') {
            issues.push(`未允许的外部导入: ${value}`);
          }
        }
      }
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        forbiddenCalls.has(node.expression.text)
      ) {
        issues.push(`禁止调用: ${node.expression.text}()`);
      }
      if (
        ts.isNewExpression(node) &&
        ts.isIdentifier(node.expression) &&
        (forbiddenCalls.has(node.expression.text) || node.expression.text === 'Date')
      ) {
        issues.push(`禁止实例化: new ${node.expression.text}()`);
      }
      if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)) {
        for (const [owner, prop] of forbiddenProps) {
          if (node.expression.text === owner && node.name.text === prop) {
            issues.push(`禁止访问: ${owner}.${prop}`);
          }
        }
      }
      if (ts.isIdentifier(node) && forbiddenGlobals.has(node.text)) {
        issues.push(`宿主/DOM 全局标识符: ${node.text}`);
      }
      if (node.kind === ts.SyntaxKind.AnyKeyword) {
        issues.push('出现 any 类型');
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);

    expect(issues).toEqual([]);
    expect(text).not.toMatch(/@ts-(ignore|expect-error|nocheck)/);
    expect(text).not.toMatch(/\bsetInterval\b/);
    expect(text).not.toMatch(/\bDate\.now\b/);
    expect(text).not.toMatch(/\bMath\.random\b/);
    expect(text).not.toMatch(/from\s+['"]node:/);
  });
});
