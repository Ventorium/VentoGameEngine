/**
 * `EnvironmentController`：立即设置、过渡/缓动/环形时间、状态转换、
 * 订阅语义、版本单调与无每帧遍历行为测试。
 */

import { describe, expect, test } from 'bun:test';

import { EngineError, isEngineError } from '../packages/core/src/index';
import {
  EnvironmentController,
  deriveEnvironmentState,
  deriveEnvironmentUniforms,
  environmentUniformBytes,
  environmentUniformsEqual,
  interpolateEnvironmentUniforms,
  normalizeEnvironmentPreset,
  packEnvironmentUniforms,
  smoothstep01,
} from '../packages/environment/src/index';
import type {
  EnvironmentTime,
  EnvironmentUniforms,
  LightingPresetName,
  NormalizedEnvironmentPreset,
} from '../packages/environment/src/index';

const NIGHT_PRESET = { version: 1, id: 'night', time: { hour: 0 } };
const DAY_PRESET = { version: 1, id: 'day', time: { hour: 12 } };
const RAIN_PRESET = {
  version: 1,
  id: 'rainy',
  name: 'Rainy',
  time: { hour: 8, minute: 30, day: 2, season: 'autumn' },
  weather: { type: 'rain', intensity: 0.6, wind: { direction: [3, 4], speed: 2 } },
  lighting: { preset: 'overcast-soft' },
  atmosphere: { fog: 0.3 },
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

function targetOf(raw: unknown): NormalizedEnvironmentPreset {
  return normalizeEnvironmentPreset(raw);
}

describe('构造与只读读取', () => {
  test('默认初始预设为 {version:1,id:"default"}，version=1，空闲 progress=1', () => {
    const controller = new EnvironmentController();
    const expected = targetOf({ version: 1, id: 'default' });
    expect(controller.preset).toEqual(expected);
    expect(controller.uniforms).toEqual(deriveEnvironmentUniforms(expected));
    expect(controller.uniformVersion).toBe(1);
    expect(controller.transitioning).toBe(false);
    expect(controller.progress).toBe(1);
    const derived = deriveEnvironmentState(expected);
    const state = controller.state;
    expect(state.time).toEqual(derived.time);
    expect(state.timeOfDay).toBe(derived.timeOfDay);
    expect(state.weatherType).toBe('clear');
    expect(state.intensity).toBe(0);
    expect(state.wind).toEqual(derived.wind);
    expect(state.lighting).toBe('auto');
    expect(state.fog).toBe(0);
    expect(state.wetness).toBe(0);
    expect(state.snowAmount).toBe(0);
    expect(state.fogDensity).toBe(0);
    expect(state.transitioning).toBe(false);
    expect(state.progress).toBe(1);
    expect(state.uniformVersion).toBe(1);
  });

  test('支持 initial 与 transitionMs 选项；错误选项/预设抛 INVALID_ARGUMENT', () => {
    const controller = new EnvironmentController({ initial: NIGHT_PRESET, transitionMs: 250 });
    expect(controller.preset.id).toBe('night');
    expect(controller.uniforms).toEqual(deriveEnvironmentUniforms(targetOf(NIGHT_PRESET)));
    controller.setPreset(DAY_PRESET);
    expect(controller.transitioning).toBe(true);
    controller.update(250);
    expect(controller.transitioning).toBe(false);
    expect(controller.uniforms.timeOfDay).toBe(0.5);

    expectInvalid(() => new EnvironmentController({ transitionMs: -1 }), 'options.transitionMs');
    expectInvalid(() => new EnvironmentController({ transitionMs: NaN }), 'options.transitionMs');
    expectInvalid(() => new EnvironmentController({ transitionMs: Infinity }), 'options.transitionMs');
    expectInvalid(
      () => new EnvironmentController({ transitionMs: '100' as unknown as number }),
      'options.transitionMs',
    );
    expectInvalid(
      () => new EnvironmentController({ initial: { version: 1, id: 'BAD' } }),
      'id',
    );
    expectInvalid(
      () => new EnvironmentController(null as unknown as { initial?: unknown }),
      'options',
    );
  });

  test('uniforms/preset/state 深只读；外部修改不影响控制器', () => {
    const controller = new EnvironmentController({ initial: RAIN_PRESET });
    const uniforms = controller.uniforms;
    const preset = controller.preset;
    const state = controller.state;
    for (const value of [uniforms, uniforms.sunDirection, uniforms.sunColor, uniforms.wind]) {
      expect(Object.isFrozen(value)).toBe(true);
    }
    expect(Object.isFrozen(preset)).toBe(true);
    expect(Object.isFrozen(preset.weather.wind.direction)).toBe(true);
    expect(Object.isFrozen(state)).toBe(true);
    expect(() => {
      (uniforms as { fogDensity: number }).fogDensity = 99;
    }).toThrow();
    expect(controller.uniforms.fogDensity).not.toBe(99);
    expect(controller.preset.weather.type).toBe('rain');
  });
});

describe('setPreset 立即生效与无变化 no-op', () => {
  test('transitionMs=0 立即完成：版本 +1、同步通知一次、预设与状态更新', () => {
    const controller = new EnvironmentController();
    const events: { uniforms: EnvironmentUniforms; version: number }[] = [];
    controller.subscribe((uniforms, version) => {
      events.push({ uniforms, version });
    });
    expect(events.length).toBe(0); // 订阅不立即调用

    controller.setPreset(RAIN_PRESET);
    const expectedPreset = targetOf(RAIN_PRESET);
    const expectedUniforms = deriveEnvironmentUniforms(expectedPreset);
    expect(controller.uniformVersion).toBe(2);
    expect(controller.uniforms).toEqual(expectedUniforms);
    expect(controller.preset).toEqual(expectedPreset);
    expect(controller.transitioning).toBe(false);
    expect(controller.progress).toBe(1);
    expect(controller.state.weatherType).toBe('rain');
    expect(controller.state.intensity).toBe(0.6);
    expect(controller.state.lighting).toBe('overcast-soft');
    expect(controller.state.fog).toBe(0.3);
    expect(controller.state.wetness).toBe(0.6);
    expect(controller.state.fogDensity).toBeCloseTo(0.3, 12);
    expect(events.length).toBe(1);
    expect(events[0]!.version).toBe(2);
    expect(events[0]!.uniforms).toEqual(expectedUniforms);
  });

  test('可见 uniforms 未变化（仅 id/name/day/season 变）不递增版本、不通知，但目标预设/状态更新', () => {
    const controller = new EnvironmentController();
    const events: number[] = [];
    controller.subscribe((_u, version) => events.push(version));
    controller.setPreset(RAIN_PRESET);
    expect(controller.uniformVersion).toBe(2);
    expect(events).toEqual([2]);

    const sameLook = {
      version: 1,
      id: 'rainy-renamed',
      name: 'Renamed',
      time: { hour: 8, minute: 30, day: 9, season: 'winter' },
      weather: { type: 'rain', intensity: 0.6, wind: { direction: [3, 4], speed: 2 } },
      lighting: { preset: 'overcast-soft' },
      atmosphere: { fog: 0.3 },
    };
    controller.setPreset(sameLook);
    expect(controller.uniformVersion).toBe(2);
    expect(events).toEqual([2]);
    expect(controller.preset.id).toBe('rainy-renamed');
    expect(controller.preset.name).toBe('Renamed');
    expect(controller.state.time.day).toBe(9);
    expect(controller.state.time.season).toBe('winter');
    expect(controller.uniforms).toEqual(deriveEnvironmentUniforms(targetOf(sameLook)));
  });

  test('非法预设抛 INVALID_ARGUMENT，不改变现有状态/过渡/版本/通知', () => {
    const controller = new EnvironmentController({ initial: RAIN_PRESET });
    const events: number[] = [];
    controller.subscribe((_u, version) => events.push(version));
    const before = {
      preset: controller.preset,
      uniforms: controller.uniforms,
      version: controller.uniformVersion,
      progress: controller.progress,
      transitioning: controller.transitioning,
    };
    expectInvalid(() => controller.setPreset({ version: 1, id: 'BAD' }), 'id');
    expectInvalid(() => controller.setPreset({ version: 2, id: 'ok' }), 'version');
    expectInvalid(() => controller.setPreset({ version: 1, id: 'ok', weather: { type: 'storm' } }), 'weather.type');
    expectInvalid(() => controller.setPreset({ version: 1, id: 'ok' }, { transitionMs: -5 }), 'options.transitionMs');
    expectInvalid(() => controller.setPreset(null), 'preset');

    expect(controller.preset).toBe(before.preset);
    expect(controller.uniforms).toBe(before.uniforms);
    expect(controller.uniformVersion).toBe(before.version);
    expect(controller.progress).toBe(before.progress);
    expect(controller.transitioning).toBe(before.transitioning);
    expect(events).toEqual([]);
  });
});

describe('过渡、smoothstep 缓动、完成精确与 update 空闲 no-op', () => {
  test('过渡按时间推进、smoothstep 缓动、版本/通知只在内容变化时发生、完成精确等于目标', () => {
    const controller = new EnvironmentController();
    const from = controller.uniforms;
    const targetPreset = targetOf(NIGHT_PRESET);
    const target = deriveEnvironmentUniforms(targetPreset);
    const events: { uniforms: EnvironmentUniforms; version: number }[] = [];
    controller.subscribe((uniforms, version) => events.push({ uniforms, version }));

    controller.setPreset(NIGHT_PRESET, { transitionMs: 1000 });
    expect(controller.transitioning).toBe(true);
    expect(controller.progress).toBe(0);
    expect(controller.uniforms).toBe(from);
    expect(controller.uniformVersion).toBe(1);
    expect(events.length).toBe(0);
    // state 取目标值（不是插值值）
    expect(controller.state.time.hour).toBe(0);
    expect(controller.state.timeOfDay).toBe(0);
    expect(controller.state.transitioning).toBe(true);
    expect(controller.state.progress).toBe(0);

    expect(controller.update(0)).toBe(true);
    expect(controller.progress).toBe(0);
    expect(controller.uniformVersion).toBe(1);
    expect(events.length).toBe(0);

    expect(controller.update(500)).toBe(true);
    expect(controller.progress).toBe(0.5);
    const expectedHalf = interpolateEnvironmentUniforms(from, target, smoothstep01(0.5));
    expect(controller.uniforms).toEqual(expectedHalf);
    expect(controller.uniformVersion).toBe(2);
    expect(events.length).toBe(1);
    expect(events[0]!.version).toBe(2);
    expect(events[0]!.uniforms).toEqual(expectedHalf);

    expect(controller.update(250)).toBe(true);
    expect(controller.progress).toBe(0.75);
    const expectedThreeQuarter = interpolateEnvironmentUniforms(from, target, smoothstep01(0.75));
    expect(controller.uniforms).toEqual(expectedThreeQuarter);
    expect(smoothstep01(0.75)).not.toBe(0.75); // 非线性的证据
    expect(controller.uniformVersion).toBe(3);
    expect(events.length).toBe(2);

    expect(controller.update(250)).toBe(true);
    expect(controller.transitioning).toBe(false);
    expect(controller.progress).toBe(1);
    expect(environmentUniformsEqual(controller.uniforms, target)).toBe(true);
    expect(controller.uniforms).toEqual(target);
    expect(controller.uniformVersion).toBe(4);
    expect(events.length).toBe(3);
    expect(events[2]!.version).toBe(4);
    expect(events[2]!.uniforms).toEqual(target);

    // 空闲 update：返回 false，不重算、不递增版本、不通知（同一快照引用）
    const settled = controller.uniforms;
    for (let i = 0; i < 50; i += 1) {
      expect(controller.update(16)).toBe(false);
      expect(controller.update(0)).toBe(false);
    }
    expect(controller.uniforms).toBe(settled);
    expect(controller.uniformVersion).toBe(4);
    expect(events.length).toBe(3);
  });

  test('提前完成（单次 update 跨过总时长）精确落到目标并只通知一次', () => {
    const controller = new EnvironmentController();
    const target = deriveEnvironmentUniforms(targetOf(NIGHT_PRESET));
    const events: number[] = [];
    controller.subscribe((_u, version) => events.push(version));
    controller.setPreset(NIGHT_PRESET, { transitionMs: 100 });
    expect(controller.update(150)).toBe(true);
    expect(controller.transitioning).toBe(false);
    expect(controller.progress).toBe(1);
    expect(controller.uniforms).toEqual(target);
    expect(controller.uniformVersion).toBe(2);
    expect(events).toEqual([2]);
  });

  test('构造默认 transitionMs 被 set* 沿用；每次调用可覆盖为 0 立即完成', () => {
    const controller = new EnvironmentController({ transitionMs: 200 });
    controller.setPreset(NIGHT_PRESET);
    expect(controller.transitioning).toBe(true);
    controller.update(200);
    expect(controller.transitioning).toBe(false);
    const versionAfter = controller.uniformVersion;

    controller.setPreset(DAY_PRESET, { transitionMs: 0 });
    expect(controller.transitioning).toBe(false);
    expect(controller.uniforms.timeOfDay).toBe(0.5);
    expect(controller.uniformVersion).toBe(versionAfter + 1);
  });

  test('idle 时非法 deltaMs 仍抛 INVALID_ARGUMENT；过渡中同样校验且不改变状态', () => {
    const controller = new EnvironmentController();
    const before = controller.uniforms;
    expectInvalid(() => controller.update(-1), 'deltaMs');
    expectInvalid(() => controller.update(NaN), 'deltaMs');
    expectInvalid(() => controller.update(Infinity), 'deltaMs');
    expectInvalid(() => controller.update('16' as unknown as number), 'deltaMs');
    expect(controller.uniforms).toBe(before);
    expect(controller.uniformVersion).toBe(1);

    controller.setPreset(NIGHT_PRESET, { transitionMs: 1000 });
    controller.update(100);
    const mid = controller.uniforms;
    const version = controller.uniformVersion;
    expectInvalid(() => controller.update(-0.1), 'deltaMs');
    expect(controller.uniforms).toBe(mid);
    expect(controller.uniformVersion).toBe(version);
    expect(controller.progress).toBeCloseTo(0.1, 12);
  });

  test('过渡中再次设置：从当前可见插值起点重设目标，无跳变，非法输入不破坏过渡', () => {
    const controller = new EnvironmentController();
    controller.setPreset(NIGHT_PRESET, { transitionMs: 1000 });
    controller.update(500);
    const mid = controller.uniforms;
    const midVersion = controller.uniformVersion;

    // 非法设置不影响进行中的过渡
    expectInvalid(() => controller.setPreset({ version: 1, id: 'BAD' }), 'id');
    expectInvalid(() => controller.setTime({ hour: 99 }), 'time.hour');
    expectInvalid(() => controller.setPreset(DAY_PRESET, { transitionMs: NaN }), 'options.transitionMs');
    expect(controller.uniforms).toBe(mid);
    expect(controller.uniformVersion).toBe(midVersion);
    expect(controller.transitioning).toBe(true);
    expect(controller.progress).toBe(0.5);
    expect(controller.preset.id).toBe('night');

    // 重新设置新目标：起点是当前可见 mid，不是原起点或原目标
    const targetC = targetOf({
      version: 1,
      id: 'night',
      time: { hour: 6 },
    });
    controller.setTime({ hour: 6 }, { transitionMs: 1000 });
    expect(controller.uniforms).toBe(mid);
    expect(controller.uniformVersion).toBe(midVersion);
    expect(controller.transitioning).toBe(true);
    expect(controller.progress).toBe(0);
    expect(controller.preset.id).toBe('night');
    expect(controller.state.time.hour).toBe(6);

    controller.update(500);
    expect(controller.uniforms).toEqual(
      interpolateEnvironmentUniforms(mid, deriveEnvironmentUniforms(targetC), smoothstep01(0.5)),
    );
    expect(controller.uniformVersion).toBe(midVersion + 1);
    controller.update(500);
    expect(controller.transitioning).toBe(false);
    expect(controller.uniforms).toEqual(deriveEnvironmentUniforms(targetC));
  });

  test('过渡中再次设置 transitionMs=0：取消过渡立即跳到目标', () => {
    const controller = new EnvironmentController();
    const events: number[] = [];
    controller.subscribe((_u, version) => events.push(version));
    controller.setPreset(NIGHT_PRESET, { transitionMs: 1000 });
    controller.update(500);
    expect(events.length).toBe(1);
    controller.setPreset(DAY_PRESET, { transitionMs: 0 });
    expect(controller.transitioning).toBe(false);
    expect(controller.progress).toBe(1);
    expect(controller.uniforms).toEqual(deriveEnvironmentUniforms(targetOf(DAY_PRESET)));
    expect(controller.uniformVersion).toBe(3);
    expect(events).toEqual([2, 3]);
    expect(controller.update(500)).toBe(false);
  });
});

describe('最短环形时间与太阳方向归一化', () => {
  test('23:59 → 00:01 按最短环形差过渡（mid 接近 0，不绕到 0.5）', () => {
    const controller = new EnvironmentController({
      initial: { version: 1, id: 'late', time: { hour: 23, minute: 59 } },
    });
    const targetRaw = { version: 1, id: 'early', time: { hour: 0, minute: 1 } };
    const target = deriveEnvironmentUniforms(targetOf(targetRaw));
    controller.setPreset(targetRaw, { transitionMs: 1000 });
    controller.update(250);
    expect(controller.uniforms.timeOfDay).toBeGreaterThan(0.999);
    controller.update(250);
    const mid = controller.uniforms.timeOfDay;
    expect(Math.min(mid, 1 - mid)).toBeLessThan(1e-3);
    expect(mid).toBeLessThan(0.01);
    controller.update(500);
    expect(controller.transitioning).toBe(false);
    expect(controller.uniforms.timeOfDay).toBeCloseTo((0 + 1 / 60) / 24, 12);
    expect(environmentUniformsEqual(controller.uniforms, target)).toBe(true);
    expect(controller.uniforms.wind[3]).toBeGreaterThanOrEqual(0);
    expect(controller.uniforms.wind[3]).toBeLessThan(Math.PI * 2);
  });

  test('整个过渡期间 sunDirection 保持单位长度、无 NaN，最终精确等于目标', () => {
    const controller = new EnvironmentController();
    const target = deriveEnvironmentUniforms(targetOf(NIGHT_PRESET));
    controller.setPreset(NIGHT_PRESET, { transitionMs: 1000 });
    for (let i = 0; i < 9; i += 1) {
      controller.update(100);
      const dir = controller.uniforms.sunDirection;
      expect(dir.every((value) => Number.isFinite(value))).toBe(true);
      expect(Math.hypot(dir[0], dir[1], dir[2])).toBeCloseTo(1, 12);
      expect(Math.abs(controller.uniforms.timeOfDay - 0.5)).toBeGreaterThan(0);
    }
    controller.update(1000);
    expect(controller.transitioning).toBe(false);
    expect(controller.uniforms).toEqual(target);
    expect(Math.hypot(...controller.uniforms.sunDirection)).toBeCloseTo(1, 12);
  });
});

describe('setTime / setWeather / setLighting / setAtmosphere', () => {
  test('setTime 合并省略字段并保留 id/name/weather/lighting/atmosphere', () => {
    const controller = new EnvironmentController({ initial: RAIN_PRESET });
    controller.setTime({ hour: 6 });
    expect(controller.preset.id).toBe('rainy');
    expect(controller.preset.name).toBe('Rainy');
    expect(controller.preset.time).toEqual({ hour: 6, minute: 30, day: 2, season: 'autumn' });
    expect(controller.preset.weather.type).toBe('rain');
    expect(controller.uniforms.timeOfDay).toBeCloseTo(6.5 / 24, 12);
    expect(controller.state.time).toEqual({ hour: 6, minute: 30, day: 2, season: 'autumn' });
  });

  test('mergeTime：空闲立即生效；过渡中只替换目标，不重置进度/版本', () => {
    const controller = new EnvironmentController({ initial: RAIN_PRESET });
    const initialVersion = controller.uniformVersion;
    controller.mergeTime({ hour: 7 });
    expect(controller.preset.time.hour).toBe(7);
    expect(controller.preset.time.minute).toBe(30);
    expect(controller.uniforms.timeOfDay).toBeCloseTo(7.5 / 24, 12);
    expect(controller.uniformVersion).toBe(initialVersion + 1);

    controller.setLighting('night-blue', { transitionMs: 500 });
    expect(controller.update(200)).toBe(true);
    const progressBefore = controller.progress;
    const versionBefore = controller.uniformVersion;
    const versions: number[] = [];
    controller.subscribe((_uniforms, version) => versions.push(version));

    controller.mergeTime({ minute: 15 });
    expect(controller.preset.time).toEqual({ hour: 7, minute: 15, day: 2, season: 'autumn' });
    expect(controller.transitioning).toBe(true);
    expect(controller.progress).toBe(progressBefore);
    expect(controller.uniformVersion).toBe(versionBefore);
    expect(versions).toEqual([]);

    expect(controller.update(300)).toBe(true);
    expect(controller.transitioning).toBe(false);
    expect(controller.uniforms).toEqual(deriveEnvironmentUniforms(controller.preset));
    expect(controller.uniforms.timeOfDay).toBeCloseTo(7.25 / 24, 12);
  });

  test('setWeather 局部更新：保留省略字段与 wind 子字段，支持零向量/完整对象', () => {
    const controller = new EnvironmentController({ initial: RAIN_PRESET });
    // 初始 direction [3,4] 归一化 [0.6,0.8]
    controller.setWeather({ intensity: 0.9 });
    expect(controller.preset.weather.type).toBe('rain');
    expect(controller.preset.weather.intensity).toBe(0.9);
    expect(controller.preset.weather.wind.speed).toBe(2);
    expect(controller.preset.weather.wind.direction[0]).toBeCloseTo(0.6, 12);
    expect(controller.preset.weather.wind.direction[1]).toBeCloseTo(0.8, 12);

    controller.setWeather({ wind: { speed: 5 } });
    expect(controller.preset.weather.wind.speed).toBe(5);
    expect(controller.preset.weather.wind.direction[0]).toBeCloseTo(0.6, 12);
    expect(controller.preset.weather.wind.direction[1]).toBeCloseTo(0.8, 12);

    controller.setWeather({ wind: { direction: [0, 1] } });
    expect(controller.preset.weather.wind.direction).toEqual([0, 1]);
    expect(controller.preset.weather.wind.speed).toBe(5);

    controller.setWeather({ type: 'snow' });
    expect(controller.preset.weather.type).toBe('snow');
    expect(controller.preset.weather.intensity).toBe(0.9);
    expect(controller.preset.weather.wind.direction).toEqual([0, 1]);
    expect(controller.preset.weather.wind.speed).toBe(5);
    expect(controller.uniforms.snowAmount).toBe(0.9);
    expect(controller.uniforms.wetness).toBe(0);

    controller.setWeather({ wind: { direction: [0, 0] } });
    expect(controller.preset.weather.wind.direction).toEqual([0, 0]);
    expect(controller.uniforms.wind[0]).toBe(0);
    expect(controller.uniforms.wind[1]).toBe(0);
    expect(controller.uniforms.wind[2]).toBe(5);

    // 完整对象替换（提供全部字段）
    controller.setWeather({
      type: 'rain',
      intensity: 0.2,
      wind: { direction: [0, 1], speed: 1 },
    });
    expect(controller.preset.weather.type).toBe('rain');
    expect(controller.preset.weather.intensity).toBe(0.2);
    expect(controller.preset.weather.wind.direction).toEqual([0, 1]);
    expect(controller.preset.weather.wind.speed).toBe(1);
  });

  test('setWeather({}) 等无可见变化时不递增版本/不通知', () => {
    const controller = new EnvironmentController({ initial: RAIN_PRESET });
    const version = controller.uniformVersion;
    const events: number[] = [];
    controller.subscribe((_u, v) => events.push(v));
    controller.setWeather({});
    expect(controller.uniformVersion).toBe(version);
    expect(events).toEqual([]);
    controller.setTime({});
    expect(controller.uniformVersion).toBe(version);
    expect(events).toEqual([]);
  });

  test('setLighting / setAtmosphere / setWeather / setTime 支持过渡选项并增量更新版本', () => {
    const controller = new EnvironmentController();
    let lastVersion = controller.uniformVersion;
    controller.setLighting('sunset-warm');
    expect(controller.preset.lighting.preset).toBe('sunset-warm');
    expect(controller.uniformVersion).toBeGreaterThan(lastVersion);
    lastVersion = controller.uniformVersion;

    controller.setAtmosphere(0.5);
    expect(controller.preset.atmosphere.fog).toBe(0.5);
    expect(controller.uniforms.fogDensity).toBe(0.5);
    expect(controller.uniformVersion).toBe(lastVersion + 1);

    controller.setWeather({ type: 'fog', intensity: 0.5 });
    expect(controller.uniforms.fogDensity).toBe(1);
    expect(controller.uniformVersion).toBe(lastVersion + 2);

    controller.setTime({ hour: 0 }, { transitionMs: 100 });
    expect(controller.transitioning).toBe(true);
    expect(controller.progress).toBe(0);
    controller.update(100);
    expect(controller.transitioning).toBe(false);
    expect(controller.uniforms.timeOfDay).toBe(0);
  });

  test('非法局部/状态输入全部 INVALID_ARGUMENT，不改变任何状态、版本或通知', () => {
    const controller = new EnvironmentController({ initial: RAIN_PRESET });
    const events: number[] = [];
    controller.subscribe((_u, v) => events.push(v));
    const beforePreset = controller.preset;
    const beforeUniforms = controller.uniforms;
    const beforeVersion = controller.uniformVersion;
    const beforeState = controller.state;

    expectInvalid(() => controller.setTime({ hour: 24 }), 'time.hour');
    expectInvalid(() => controller.setTime({ minute: 1.5 }), 'time.minute');
    expectInvalid(() => controller.setTime({ day: 0 }), 'time.day');
    expectInvalid(
      () => controller.setTime({ season: 'monsoon' } as unknown as Partial<EnvironmentTime>),
      'time.season',
    );
    expectInvalid(
      () => controller.setTime({ extra: 1 } as unknown as Partial<EnvironmentTime>),
      'time.extra',
    );
    expectInvalid(
      () => controller.setTime(null as unknown as Partial<EnvironmentTime>),
      'time',
    );

    expectInvalid(() => controller.setWeather({ type: 'storm' }), 'weather.type');
    expectInvalid(() => controller.setWeather({ intensity: 1.1 }), 'weather.intensity');
    expectInvalid(
      () => controller.setWeather({ extra: 1 } as unknown as { type: string }),
      'weather.extra',
    );
    expectInvalid(
      () => controller.setWeather({ wind: { direction: [1] } }),
      'weather.wind.direction',
    );
    expectInvalid(() => controller.setWeather({ wind: { speed: -1 } }), 'weather.wind.speed');
    expectInvalid(
      () => controller.setWeather({ wind: { extra: 1 } as unknown as { speed: number } }),
      'weather.wind.extra',
    );
    expectInvalid(
      () => controller.setWeather(null as unknown as { type: string }),
      'weather',
    );

    expectInvalid(() => controller.setLighting('neon' as unknown as LightingPresetName), 'lighting.preset');
    expectInvalid(
      () => controller.setLighting(undefined as unknown as LightingPresetName),
      'lighting.preset',
    );
    expectInvalid(
      () => controller.setLighting(123 as unknown as LightingPresetName),
      'lighting.preset',
    );

    expectInvalid(() => controller.setAtmosphere(1.01), 'atmosphere.fog');
    expectInvalid(() => controller.setAtmosphere(-0.01), 'atmosphere.fog');
    expectInvalid(() => controller.setAtmosphere(NaN), 'atmosphere.fog');
    expectInvalid(() => controller.setAtmosphere(Infinity), 'atmosphere.fog');
    expectInvalid(() => controller.setAtmosphere(undefined as unknown as number), 'atmosphere.fog');

    expect(controller.preset).toBe(beforePreset);
    expect(controller.uniforms).toBe(beforeUniforms);
    expect(controller.uniformVersion).toBe(beforeVersion);
    expect(controller.state).toEqual(beforeState);
    expect(controller.transitioning).toBe(false);
    expect(events).toEqual([]);
  });
});

describe('订阅语义与异常隔离', () => {
  test('按注册顺序同步通知；监听器看到的版本/可见状态与 getter 一致；取消订阅幂等', () => {
    const controller = new EnvironmentController();
    const order: string[] = [];
    const versions: number[] = [];
    const unsubscribeA = controller.subscribe((uniforms, version) => {
      order.push('a');
      versions.push(version);
      expect(version).toBe(controller.uniformVersion);
      expect(uniforms).toBe(controller.uniforms);
      expect(controller.preset.id).toBe('next');
    });
    const unsubscribeB = controller.subscribe((uniforms, version) => {
      order.push('b');
      versions.push(version);
      expect(uniforms).toBe(controller.uniforms);
    });
    controller.setPreset({ version: 1, id: 'next', time: { hour: 0 } });
    expect(order).toEqual(['a', 'b']);
    expect(versions).toEqual([2, 2]);
    unsubscribeA();
    unsubscribeA(); // 幂等
    controller.setPreset({ version: 1, id: 'next', time: { hour: 6 } });
    expect(order).toEqual(['a', 'b', 'b']);
    expect(versions).toEqual([2, 2, 3]);
    unsubscribeB();
    controller.setPreset({ version: 1, id: 'next', time: { hour: 12 } });
    expect(order).toEqual(['a', 'b', 'b']);
  });

  test('订阅者异常被隔离：不影响状态/版本/其他订阅者，也不向调用方抛出', () => {
    const controller = new EnvironmentController();
    const calls: string[] = [];
    controller.subscribe(() => {
      calls.push('bad');
      throw new Error('listener exploded');
    });
    controller.subscribe((_uniforms, version) => {
      calls.push(`good:${version}`);
    });
    expect(() =>
      controller.setPreset({ version: 1, id: 'next', time: { hour: 0 } }),
    ).not.toThrow();
    expect(calls).toEqual(['bad', 'good:2']);
    expect(controller.uniformVersion).toBe(2);
    expect(controller.uniforms.timeOfDay).toBe(0);
    expect(controller.update(16)).toBe(false);

    controller.setPreset({ version: 1, id: 'next', time: { hour: 12 } }, { transitionMs: 100 });
    calls.length = 0;
    expect(() => controller.update(100)).not.toThrow();
    expect(calls).toEqual(['bad', 'good:3']);
    expect(controller.transitioning).toBe(false);
  });

  test('通知过程中新增的订阅者不收到当前通知；被注销的订阅者不再被调用', () => {
    const controller = new EnvironmentController();
    const calls: string[] = [];
    let unsubscribeSecond: (() => void) | undefined;
    controller.subscribe(() => {
      calls.push('first');
      unsubscribeSecond?.();
      controller.subscribe(() => {
        calls.push('late');
      });
    });
    unsubscribeSecond = controller.subscribe(() => {
      calls.push('second');
    });
    controller.setPreset({ version: 1, id: 'next', time: { hour: 0 } });
    expect(calls).toEqual(['first']);
    controller.setPreset({ version: 1, id: 'next', time: { hour: 6 } });
    expect(calls).toEqual(['first', 'first', 'late']);
  });

  test('dispose 清理监听器（幂等），控制器仍可更新版本', () => {
    const controller = new EnvironmentController();
    const calls: number[] = [];
    controller.subscribe((_u, version) => calls.push(version));
    controller.dispose();
    controller.dispose();
    controller.setPreset({ version: 1, id: 'next', time: { hour: 0 } });
    expect(calls).toEqual([]);
    expect(controller.uniformVersion).toBe(2);
    expect(controller.uniforms.timeOfDay).toBe(0);
  });

  test('非法 listener 抛 INVALID_ARGUMENT', () => {
    const controller = new EnvironmentController();
    expectInvalid(
      () => controller.subscribe('nope' as unknown as () => void),
      'listener',
    );
  });
});

describe('writeUniforms 与字节一致性', () => {
  test('writeUniforms 等于 packEnvironmentUniforms/uniforms；不改变版本与通知', () => {
    const controller = new EnvironmentController({ initial: RAIN_PRESET });
    const events: number[] = [];
    controller.subscribe((_u, version) => events.push(version));
    const version = controller.uniformVersion;
    const packed = controller.writeUniforms();
    expect(packed).toEqual(packEnvironmentUniforms(controller.uniforms));
    expect(Array.from(packed)).toEqual(
      Array.from(packEnvironmentUniforms(deriveEnvironmentUniforms(targetOf(RAIN_PRESET)))),
    );
    expect(controller.uniformVersion).toBe(version);
    expect(events).toEqual([]);

    const out = new Float32Array(24).fill(99);
    const reused = controller.writeUniforms(out);
    expect(reused).toBe(out);
    expect(Array.from(out)).toEqual(Array.from(packed));
    expect(controller.uniformVersion).toBe(version);

    expectInvalid(() => controller.writeUniforms(new Float32Array(23)), 'out');
    expectInvalid(
      () => controller.writeUniforms(null as unknown as Float32Array),
      'out',
    );
  });

  test('过渡中的 writeUniforms 与 environmentUniformBytes 表示当前插值结果', () => {
    const controller = new EnvironmentController();
    controller.setPreset(NIGHT_PRESET, { transitionMs: 1000 });
    controller.update(500);
    const packed = controller.writeUniforms();
    const expected = packEnvironmentUniforms(controller.uniforms);
    expect(Array.from(packed)).toEqual(Array.from(expected));
    const bytes = environmentUniformBytes(controller.uniforms);
    expect(bytes.length).toBe(96);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let i = 0; i < 24; i += 1) {
      expect(view.getFloat32(i * 4, true)).toBeCloseTo(expected[i]!, 5);
    }
    expect(arrayFromBytes(bytes)).toEqual(arrayFromBytes(new Uint8Array(packed.buffer)));
  });
});

function arrayFromBytes(bytes: Uint8Array): number[] {
  return Array.from(bytes);
}
