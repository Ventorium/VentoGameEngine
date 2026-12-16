/**
 * `@ventogame/environment` 预设规范化、派生公式与确定性测试。
 */

import { describe, expect, test } from 'bun:test';

import { EngineError, isEngineError } from '../packages/core/src/index';
import {
  BUILTIN_LIGHTING_PRESET_NAMES,
  SEASONS,
  TAU,
  WEATHER_TYPES,
  clamp01,
  computeGustPhase,
  computeSunDirection,
  computeTimeOfDay,
  deriveEnvironmentState,
  deriveEnvironmentUniforms,
  normalizeEnvironmentPreset,
  smoothstep01,
} from '../packages/environment/src/index';
import type {
  EnvironmentUniforms,
  LightingPresetName,
  NormalizedEnvironmentPreset,
} from '../packages/environment/src/index';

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

function normalize(overrides: Record<string, unknown> = {}): NormalizedEnvironmentPreset {
  return normalizeEnvironmentPreset({ version: 1, id: 'test', ...overrides });
}

function uniformInRange(uniforms: EnvironmentUniforms): void {
  for (const key of ['sunColor', 'ambientColor', 'fogColor'] as const) {
    for (const value of uniforms[key]) {
      expect(Number.isFinite(value)).toBe(true);
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThanOrEqual(1);
    }
  }
  for (const key of ['fogDensity', 'timeOfDay', 'wetness', 'snowAmount'] as const) {
    expect(Number.isFinite(uniforms[key])).toBe(true);
    expect(uniforms[key]).toBeGreaterThanOrEqual(0);
    expect(uniforms[key]).toBeLessThanOrEqual(1);
  }
  for (const value of uniforms.sunDirection) expect(Number.isFinite(value)).toBe(true);
  for (const value of uniforms.wind) expect(Number.isFinite(value)).toBe(true);
}

describe('常量与默认值', () => {
  test('导出内置天气/季节/光照预设常量（固定顺序且冻结）', () => {
    expect([...WEATHER_TYPES]).toEqual(['clear', 'rain', 'snow', 'fog']);
    expect([...SEASONS]).toEqual(['spring', 'summer', 'autumn', 'winter']);
    expect([...BUILTIN_LIGHTING_PRESET_NAMES]).toEqual([
      'auto',
      'overcast-soft',
      'bright-day',
      'night-blue',
      'sunset-warm',
    ]);
    expect(Object.isFrozen(WEATHER_TYPES)).toBe(true);
    expect(Object.isFrozen(BUILTIN_LIGHTING_PRESET_NAMES)).toBe(true);
  });

  test('最小预设 {version:1,id:"min"} 规范化默认值：12:00 春、clear 0、wind [1,0] 0、auto、fog 0', () => {
    const preset = normalizeEnvironmentPreset({ version: 1, id: 'min' });
    expect(preset.version).toBe(1);
    expect(preset.id).toBe('min');
    expect('name' in preset).toBe(false);
    expect(preset.time).toEqual({ hour: 12, minute: 0, day: 1, season: 'spring' });
    expect(preset.weather).toEqual({
      type: 'clear',
      intensity: 0,
      wind: { direction: [1, 0], speed: 0 },
    });
    expect(preset.lighting).toEqual({ preset: 'auto' });
    expect(preset.atmosphere).toEqual({ fog: 0 });
  });

  test('规范化结果深只读且不修改输入', () => {
    const raw = {
      version: 1,
      id: 'village-morning',
      name: 'Village Morning',
      metadata: { author: 'test' },
      time: { hour: 8, minute: 30, day: 2, season: 'autumn' },
      weather: { type: 'rain', intensity: 0.6, wind: { direction: [3, 4], speed: 2 } },
      lighting: { preset: 'overcast-soft' },
      atmosphere: { fog: 0.3 },
    };
    const snapshot = JSON.parse(JSON.stringify(raw)) as unknown;
    const preset = normalizeEnvironmentPreset(raw);
    expect(raw as unknown).toEqual(snapshot as unknown);
    expect(preset.name).toBe('Village Morning');
    expect(preset.time).toEqual({ hour: 8, minute: 30, day: 2, season: 'autumn' });
    expect(preset.weather.type).toBe('rain');
    expect(preset.weather.intensity).toBe(0.6);
    expect(preset.weather.wind.direction[0]).toBeCloseTo(0.6, 12);
    expect(preset.weather.wind.direction[1]).toBeCloseTo(0.8, 12);
    expect(preset.weather.wind.speed).toBe(2);
    expect(preset.lighting.preset).toBe('overcast-soft');
    expect(preset.atmosphere.fog).toBe(0.3);
    expect('metadata' in preset).toBe(false);

    expect(Object.isFrozen(preset)).toBe(true);
    expect(Object.isFrozen(preset.time)).toBe(true);
    expect(Object.isFrozen(preset.weather)).toBe(true);
    expect(Object.isFrozen(preset.weather.wind)).toBe(true);
    expect(Object.isFrozen(preset.weather.wind.direction)).toBe(true);
    expect(Object.isFrozen(preset.lighting)).toBe(true);
    expect(Object.isFrozen(preset.atmosphere)).toBe(true);
  });

  test('顶层未知字段按 additionalProperties: true 忽略；lighting/atmosphere 未知字段忽略', () => {
    const preset = normalizeEnvironmentPreset({
      version: 1,
      id: 'extra',
      $schema: 'env.schema.json',
      metadata: { foo: 1 },
      time: { hour: 6 },
      lighting: { preset: 'bright-day', note: 'ignored' },
      atmosphere: { fog: 0.2, note: 'ignored' },
    });
    expect('$schema' in preset).toBe(false);
    expect('metadata' in preset).toBe(false);
    expect(preset.lighting).toEqual({ preset: 'bright-day' });
    expect(preset.atmosphere).toEqual({ fog: 0.2 });
  });
});

describe('规范化错误矩阵（全部 INVALID_ARGUMENT + path + hint，不静默 clamp/取整）', () => {
  test('顶层与 version', () => {
    for (const raw of [null, undefined, 'x', 1, true, []]) {
      expectInvalid(() => normalizeEnvironmentPreset(raw), 'preset');
    }
    expectInvalid(() => normalizeEnvironmentPreset({ id: 'a' }), 'version');
    for (const version of [0, -1, 1.5, '1', NaN, Infinity]) {
      expectInvalid(() => normalizeEnvironmentPreset({ version, id: 'a' }), 'version');
    }
    const err = expectInvalid(() => normalizeEnvironmentPreset({ version: 2, id: 'a' }), 'version');
    expect(err.message).toContain('unsupported');
    expect(err.hint).toContain('version 1');
    expect(err.details?.['supported']).toEqual([1]);
  });

  test('id 与 name', () => {
    expectInvalid(() => normalizeEnvironmentPreset({ version: 1 }), 'id');
    for (const id of ['', 'Upper', '-abc', 'abc_def', 'abc def', 'a/b', null, 123]) {
      expectInvalid(() => normalizeEnvironmentPreset({ version: 1, id }), 'id');
    }
    for (const id of ['a', '0', 'a0', 'a-b', '0abc', 'village-morning-2']) {
      expect(normalizeEnvironmentPreset({ version: 1, id }).id).toBe(id);
    }
    expectInvalid(() => normalize({ name: '' }), 'name');
    expectInvalid(() => normalize({ name: 42 }), 'name');
    expectInvalid(() => normalize({ name: null }), 'name');
    expect(normalize({ name: 'ok' }).name).toBe('ok');
  });

  test('time：范围/整数/季节/未知字段', () => {
    for (const bad of [24, -1, 1.5, '8', NaN, Infinity, null]) {
      expectInvalid(() => normalize({ time: { hour: bad } }), 'time.hour');
    }
    for (const bad of [60, -1, 1.5, '30', NaN, Infinity, null]) {
      expectInvalid(() => normalize({ time: { minute: bad } }), 'time.minute');
    }
    for (const bad of [0, -1, 1.5, '1', NaN, Infinity, null]) {
      expectInvalid(() => normalize({ time: { day: bad } }), 'time.day');
    }
    for (const bad of ['monsoon', 'Spring', '', null, 1]) {
      expectInvalid(() => normalize({ time: { season: bad } }), 'time.season');
    }
    expectInvalid(() => normalize({ time: { hour: 12, extra: 1 } }), 'time.extra');
    expectInvalid(() => normalize({ time: [] }), 'time');
    expectInvalid(() => normalize({ time: null }), 'time');

    const time = normalize({ time: { hour: 0, minute: 59, day: 1, season: 'winter' } }).time;
    expect(time).toEqual({ hour: 0, minute: 59, day: 1, season: 'winter' });
    expect(normalize({ time: { hour: 23, minute: 59, day: 999, season: 'summer' } }).time.day).toBe(999);
  });

  test('weather：type 必须为内置集合（未知拒绝并带 allowed hint）', () => {
    const err = expectInvalid(() => normalize({ weather: { type: 'storm' } }), 'weather.type');
    expect(err.hint).toContain('clear');
    expect(err.hint).toContain('rain');
    expect(err.details?.['allowed']).toEqual(['clear', 'rain', 'snow', 'fog']);
    const emptyErr = expectInvalid(() => normalize({ weather: { type: '' } }), 'weather.type');
    expect(emptyErr.details?.['allowed']).toEqual(['clear', 'rain', 'snow', 'fog']);
    expectInvalid(() => normalize({ weather: { type: 1 } }), 'weather.type');
    expectInvalid(() => normalize({ weather: { type: null } }), 'weather.type');
    expectInvalid(() => normalize({ weather: { type: 'clear', extra: 1 } }), 'weather.extra');
    expectInvalid(() => normalize({ weather: [] }), 'weather');
    expectInvalid(() => normalize({ weather: null }), 'weather');
    for (const type of WEATHER_TYPES) {
      expect(normalize({ weather: { type } }).weather.type).toBe(type);
    }
  });

  test('weather：intensity 0..1 有限数', () => {
    for (const bad of [-0.01, 1.01, NaN, Infinity, -Infinity, '0.5', null]) {
      expectInvalid(() => normalize({ weather: { intensity: bad } }), 'weather.intensity');
    }
    expect(normalize({ weather: { intensity: 0 } }).weather.intensity).toBe(0);
    expect(normalize({ weather: { intensity: 1 } }).weather.intensity).toBe(1);
    // clear 时 intensity 仍可存，但派生 wetness/snow/fog 为 0
    const preset = normalize({ weather: { type: 'clear', intensity: 1 } });
    expect(preset.weather.intensity).toBe(1);
    const uniforms = deriveEnvironmentUniforms(preset);
    expect(uniforms.wetness).toBe(0);
    expect(uniforms.snowAmount).toBe(0);
    expect(uniforms.fogDensity).toBe(0);
  });

  test('weather.wind：direction 长度 2 有限数、归一化；零向量保留；speed >= 0', () => {
    for (const bad of [[1], [1, 2, 3], 'x', null]) {
      expectInvalid(() => normalize({ weather: { wind: { direction: bad } } }), 'weather.wind.direction');
    }
    expectInvalid(
      () => normalize({ weather: { wind: { direction: [1, '2'] } } }),
      'weather.wind.direction[1]',
    );
    expectInvalid(
      () => normalize({ weather: { wind: { direction: [NaN, 0] } } }),
      'weather.wind.direction[0]',
    );
    expectInvalid(
      () => normalize({ weather: { wind: { direction: [0, Infinity] } } }),
      'weather.wind.direction[1]',
    );
    const dir = normalize({ weather: { wind: { direction: [3, 4] } } }).weather.wind.direction;
    expect(dir[0]).toBeCloseTo(0.6, 12);
    expect(dir[1]).toBeCloseTo(0.8, 12);
    const neg = normalize({ weather: { wind: { direction: [-3, -4] } } }).weather.wind.direction;
    expect(neg[0]).toBeCloseTo(-0.6, 12);
    expect(neg[1]).toBeCloseTo(-0.8, 12);
    const zero = normalize({ weather: { wind: { direction: [0, 0], speed: 5 } } }).weather.wind;
    expect(zero.direction).toEqual([0, 0]);
    expect(zero.speed).toBe(5);

    for (const bad of [-1, -0.001, NaN, Infinity, -Infinity, '2', null]) {
      expectInvalid(() => normalize({ weather: { wind: { speed: bad } } }), 'weather.wind.speed');
    }
    expect(normalize({ weather: { wind: { speed: 0 } } }).weather.wind.speed).toBe(0);
    expectInvalid(() => normalize({ weather: { wind: { extra: 1 } } }), 'weather.wind.extra');
    expectInvalid(() => normalize({ weather: { wind: [] } }), 'weather.wind');
    expectInvalid(() => normalize({ weather: { wind: null } }), 'weather.wind');
  });

  test('lighting.preset 必须为内置 LightingPresetName（未知拒绝并带 allowed hint）', () => {
    const err = expectInvalid(() => normalize({ lighting: { preset: 'neon' } }), 'lighting.preset');
    for (const name of BUILTIN_LIGHTING_PRESET_NAMES) expect(err.hint).toContain(name);
    expect(err.details?.['allowed']).toEqual([...BUILTIN_LIGHTING_PRESET_NAMES]);
    expectInvalid(() => normalize({ lighting: { preset: '' } }), 'lighting.preset');
    expectInvalid(() => normalize({ lighting: { preset: 1 } }), 'lighting.preset');
    expectInvalid(() => normalize({ lighting: [] }), 'lighting');
    for (const preset of BUILTIN_LIGHTING_PRESET_NAMES) {
      expect(normalize({ lighting: { preset } }).lighting.preset).toBe(preset);
    }
  });

  test('atmosphere.fog 0..1 有限数', () => {
    for (const bad of [-0.01, 1.01, NaN, Infinity, -Infinity, '0.5', null]) {
      expectInvalid(() => normalize({ atmosphere: { fog: bad } }), 'atmosphere.fog');
    }
    expectInvalid(() => normalize({ atmosphere: [] }), 'atmosphere');
    expectInvalid(() => normalize({ atmosphere: null }), 'atmosphere');
    expect(normalize({ atmosphere: { fog: 0 } }).atmosphere.fog).toBe(0);
    expect(normalize({ atmosphere: { fog: 1 } }).atmosphere.fog).toBe(1);
  });
});

describe('时间、太阳方向与派生标量', () => {
  test('timeOfDay 公式与 [0,1) 边界', () => {
    expect(computeTimeOfDay({ hour: 0, minute: 0, day: 1, season: 'spring' })).toBe(0);
    expect(computeTimeOfDay({ hour: 6, minute: 0, day: 1, season: 'spring' })).toBe(0.25);
    expect(computeTimeOfDay({ hour: 12, minute: 0, day: 1, season: 'spring' })).toBe(0.5);
    expect(computeTimeOfDay({ hour: 18, minute: 0, day: 1, season: 'spring' })).toBe(0.75);
    expect(computeTimeOfDay({ hour: 8, minute: 30, day: 1, season: 'spring' })).toBeCloseTo(8.5 / 24, 12);
    const lastMinute = computeTimeOfDay({ hour: 23, minute: 59, day: 1, season: 'spring' });
    expect(lastMinute).toBeGreaterThan(0.999);
    expect(lastMinute).toBeLessThan(1);
  });

  test('sunDirection：单位向量；12:00 最高、0:00 最低、6:00/18:00 地平线', () => {
    const noon = computeSunDirection(0.5);
    const midnight = computeSunDirection(0);
    const dawn = computeSunDirection(0.25);
    const dusk = computeSunDirection(0.75);
    for (const dir of [noon, midnight, dawn, dusk]) {
      expect(Math.hypot(dir[0], dir[1], dir[2])).toBeCloseTo(1, 12);
      expect(dir[2]).toBeGreaterThan(0.3);
    }
    expect(noon[1]).toBeGreaterThan(0.9);
    expect(midnight[1]).toBeLessThan(-0.9);
    expect(Math.abs(dawn[1])).toBeLessThan(1e-12);
    expect(Math.abs(dusk[1])).toBeLessThan(1e-12);
    expect(dawn[0]).toBeGreaterThan(0.9);
    expect(dusk[0]).toBeLessThan(-0.9);

    const presetNoon = normalize({ time: { hour: 12 } });
    const uniformsNoon = deriveEnvironmentUniforms(presetNoon);
    expect(uniformsNoon.sunDirection).toEqual(noon);
    expect(uniformsNoon.timeOfDay).toBe(0.5);
    expect(Math.hypot(...uniformsNoon.sunDirection)).toBeCloseTo(1, 12);
  });

  test('wetness / snowAmount / fogDensity：仅对应天气 + fog 叠加 clamp，不修改 preset', () => {
    const rain = normalize({ weather: { type: 'rain', intensity: 0.6 }, atmosphere: { fog: 0.1 } });
    expect(deriveEnvironmentUniforms(rain).wetness).toBe(0.6);
    expect(deriveEnvironmentUniforms(rain).snowAmount).toBe(0);
    expect(deriveEnvironmentUniforms(rain).fogDensity).toBeCloseTo(0.1, 12);

    const snow = normalize({ weather: { type: 'snow', intensity: 0.8 } });
    expect(deriveEnvironmentUniforms(snow).snowAmount).toBe(0.8);
    expect(deriveEnvironmentUniforms(snow).wetness).toBe(0);

    const fog = normalize({ weather: { type: 'fog', intensity: 0.7 }, atmosphere: { fog: 0.5 } });
    expect(fog.atmosphere.fog).toBe(0.5);
    expect(deriveEnvironmentUniforms(fog).fogDensity).toBe(1);
    expect(fog.atmosphere.fog).toBe(0.5);

    const fogPartial = normalize({ weather: { type: 'fog', intensity: 0.2 }, atmosphere: { fog: 0.3 } });
    expect(deriveEnvironmentUniforms(fogPartial).fogDensity).toBeCloseTo(0.5, 12);

    const clear = normalize({ weather: { type: 'clear', intensity: 1 }, atmosphere: { fog: 0.4 } });
    const clearUniforms = deriveEnvironmentUniforms(clear);
    expect(clearUniforms.wetness).toBe(0);
    expect(clearUniforms.snowAmount).toBe(0);
    expect(clearUniforms.fogDensity).toBe(0.4);
  });

  test('wind = [dirX*speed, dirY*speed, speed, gustPhase]；gustPhase 确定性且位于 [0,2π)', () => {
    const preset = normalize({
      time: { hour: 8, minute: 30 },
      weather: { type: 'rain', intensity: 0.5, wind: { direction: [3, 4], speed: 2 } },
    });
    const uniforms = deriveEnvironmentUniforms(preset);
    expect(uniforms.wind[0]).toBeCloseTo(1.2, 12);
    expect(uniforms.wind[1]).toBeCloseTo(1.6, 12);
    expect(uniforms.wind[2]).toBe(2);
    const expectedPhase = (computeTimeOfDay(preset.time) * TAU * 4) % TAU;
    expect(uniforms.wind[3]).toBeCloseTo(expectedPhase, 12);
    expect(uniforms.wind[3]).toBeGreaterThanOrEqual(0);
    expect(uniforms.wind[3]).toBeLessThan(TAU);
    expect(computeGustPhase(0.5)).toBeCloseTo(0, 12);
    expect(computeGustPhase(0.125)).toBeCloseTo(Math.PI, 12);

    const zeroDir = normalize({ weather: { wind: { direction: [0, 0], speed: 3 } } });
    const zeroWind = deriveEnvironmentUniforms(zeroDir).wind;
    expect(zeroWind[0]).toBe(0);
    expect(zeroWind[1]).toBe(0);
    expect(zeroWind[2]).toBe(3);
    expect(zeroWind[3]).toBeGreaterThanOrEqual(0);
    expect(zeroWind[3]).toBeLessThan(TAU);
  });

  test('deriveEnvironmentState 含离散字段与派生标量（目标值）', () => {
    const preset = normalize({
      time: { hour: 8, minute: 30, day: 3, season: 'autumn' },
      weather: { type: 'rain', intensity: 0.6, wind: { direction: [1, 0], speed: 2 } },
      lighting: { preset: 'overcast-soft' },
      atmosphere: { fog: 0.3 },
    });
    const state = deriveEnvironmentState(preset);
    expect(state.time).toEqual({ hour: 8, minute: 30, day: 3, season: 'autumn' });
    expect(state.timeOfDay).toBeCloseTo(8.5 / 24, 12);
    expect(state.weatherType).toBe('rain');
    expect(state.intensity).toBe(0.6);
    expect(state.wind).toEqual({ direction: [1, 0], speed: 2 });
    expect(state.lighting).toBe('overcast-soft');
    expect(state.fog).toBe(0.3);
    expect(state.wetness).toBe(0.6);
    expect(state.snowAmount).toBe(0);
    expect(state.fogDensity).toBeCloseTo(0.3, 12);
    expect(Object.isFrozen(state)).toBe(true);
  });
});

describe('颜色/强度派生：白天/夜晚/晴/雨/雪/雾与 lighting profiles', () => {
  test('所有输出在 0..1、无 NaN、fogColor.a=1、确定性', () => {
    const cases = [
      normalize({}),
      normalize({ time: { hour: 0 } }),
      normalize({ time: { hour: 6 } }),
      normalize({ weather: { type: 'rain', intensity: 1 } }),
      normalize({ weather: { type: 'snow', intensity: 1 } }),
      normalize({ weather: { type: 'fog', intensity: 1 }, atmosphere: { fog: 1 } }),
      normalize({ lighting: { preset: 'sunset-warm' }, time: { hour: 18 } }),
      normalize({ lighting: { preset: 'night-blue' }, time: { hour: 0 } }),
    ];
    for (const preset of cases) {
      const uniforms = deriveEnvironmentUniforms(preset);
      uniformInRange(uniforms);
      expect(uniforms.fogColor[3]).toBe(1);
      expect(Math.hypot(...uniforms.sunDirection)).toBeCloseTo(1, 12);
      expect(deriveEnvironmentUniforms(preset)).toEqual(uniforms);
    }
  });

  test('白天 vs 夜晚：太阳强度/环境强度/雾色亮度明显区分', () => {
    const noon = deriveEnvironmentUniforms(normalize({ time: { hour: 12 } }));
    const midnight = deriveEnvironmentUniforms(normalize({ time: { hour: 0 } }));
    expect(noon.sunColor[3]).toBeGreaterThan(midnight.sunColor[3] + 0.5);
    expect(noon.ambientColor[3]).toBeGreaterThan(midnight.ambientColor[3] + 0.3);
    const noonAmbientLum = noon.ambientColor[0] + noon.ambientColor[1] + noon.ambientColor[2];
    const midnightAmbientLum =
      midnight.ambientColor[0] + midnight.ambientColor[1] + midnight.ambientColor[2];
    expect(noonAmbientLum).toBeGreaterThan(midnightAmbientLum * 2);
    const noonFogLum = noon.fogColor[0] + noon.fogColor[1] + noon.fogColor[2];
    const midnightFogLum = midnight.fogColor[0] + midnight.fogColor[1] + midnight.fogColor[2];
    expect(noonFogLum).toBeGreaterThan(midnightFogLum * 2);
    // 夜晚环境光深蓝（蓝分量明显高于红）
    expect(midnight.ambientColor[2]).toBeGreaterThan(midnight.ambientColor[0] * 2);
    expect(noon.sunDirection[1]).toBeGreaterThan(0);
    expect(midnight.sunDirection[1]).toBeLessThan(0);
  });

  test('晴天：暖白太阳 / 蓝天空环境光 / 白雾色', () => {
    const clear = deriveEnvironmentUniforms(normalize({ time: { hour: 12 }, weather: { type: 'clear' } }));
    expect(clear.sunColor[0]).toBeGreaterThan(clear.sunColor[2]);
    expect(clear.ambientColor[2]).toBeGreaterThan(clear.ambientColor[0]);
    expect(clear.ambientColor[2]).toBeGreaterThan(0.9);
    expect(clear.fogColor[0]).toBeGreaterThan(0.8);
    expect(clear.fogColor[1]).toBeGreaterThan(0.85);
    expect(clear.fogColor[2]).toBeGreaterThan(0.9);
  });

  test('雨天：wetness 正确、太阳更暗、冷灰蓝 ambient、灰蓝雾', () => {
    const clear = deriveEnvironmentUniforms(normalize({ time: { hour: 12 } }));
    const rain = deriveEnvironmentUniforms(
      normalize({ time: { hour: 12 }, weather: { type: 'rain', intensity: 1 } }),
    );
    expect(rain.wetness).toBe(1);
    expect(rain.snowAmount).toBe(0);
    expect(rain.sunColor[3]).toBeLessThan(clear.sunColor[3]);
    expect(rain.ambientColor[3]).toBeLessThan(clear.ambientColor[3]);
    expect(rain.ambientColor[2]).toBeGreaterThan(rain.ambientColor[0]);
    expect(rain.fogColor[2]).toBeGreaterThan(rain.fogColor[0]);
    expect(rain.fogColor[0]).toBeLessThan(clear.fogColor[0]);
  });

  test('雪天：snowAmount 正确、太阳降低、冷白环境与雾', () => {
    const clear = deriveEnvironmentUniforms(normalize({ time: { hour: 12 } }));
    const snow = deriveEnvironmentUniforms(
      normalize({ time: { hour: 12 }, weather: { type: 'snow', intensity: 1 } }),
    );
    expect(snow.snowAmount).toBe(1);
    expect(snow.wetness).toBe(0);
    expect(snow.sunColor[3]).toBeLessThan(clear.sunColor[3]);
    expect(snow.fogColor[0]).toBeGreaterThan(0.8);
    expect(snow.fogColor[1]).toBeGreaterThan(0.85);
    expect(snow.fogColor[2]).toBeGreaterThan(0.9);
    const rain = deriveEnvironmentUniforms(
      normalize({ time: { hour: 12 }, weather: { type: 'rain', intensity: 1 } }),
    );
    expect(snow.ambientColor[3]).toBeGreaterThan(rain.ambientColor[3]);
  });

  test('雾天：fogDensity 叠加、太阳降低、灰白雾色', () => {
    const clear = deriveEnvironmentUniforms(normalize({ time: { hour: 12 } }));
    const fog = deriveEnvironmentUniforms(
      normalize({ time: { hour: 12 }, weather: { type: 'fog', intensity: 0.8 }, atmosphere: { fog: 0.4 } }),
    );
    expect(fog.fogDensity).toBe(1);
    expect(fog.wetness).toBe(0);
    expect(fog.snowAmount).toBe(0);
    expect(fog.sunColor[3]).toBeLessThan(clear.sunColor[3]);
    const channels = [fog.fogColor[0], fog.fogColor[1], fog.fogColor[2]];
    expect(Math.max(...channels) - Math.min(...channels)).toBeLessThan(0.1);
    expect(fog.fogColor[0]).toBeLessThan(clear.fogColor[0]);
    expect(fog.fogColor[0]).toBeGreaterThan(0.6);
  });

  test('天气强度为 0 时与 clear 派生完全一致（仅离散类型不同）', () => {
    for (const hour of [12, 0]) {
      const clear = deriveEnvironmentUniforms(normalize({ time: { hour } }));
      for (const type of ['rain', 'snow', 'fog'] as const) {
        const zero = deriveEnvironmentUniforms(
          normalize({ time: { hour }, weather: { type, intensity: 0 } }),
        );
        expect(zero).toEqual(clear);
      }
    }
  });

  test('clear 时 intensity 不参与派生（夜晚也保持 clear 外观）', () => {
    for (const hour of [12, 0]) {
      const zero = deriveEnvironmentUniforms(
        normalize({ time: { hour }, weather: { type: 'clear', intensity: 0 } }),
      );
      const full = deriveEnvironmentUniforms(
        normalize({ time: { hour }, weather: { type: 'clear', intensity: 1 } }),
      );
      expect(full).toEqual(zero);
    }
  });

  test('内置 lighting profiles 产生可区分且方向合理的调制', () => {
    const derive = (preset: LightingPresetName) =>
      deriveEnvironmentUniforms(
        normalize({ time: { hour: 12 }, weather: { type: 'clear' }, lighting: { preset } }),
      );
    const auto = derive('auto');
    const overcast = derive('overcast-soft');
    const bright = derive('bright-day');
    const nightBlue = derive('night-blue');
    const sunset = derive('sunset-warm');

    expect(overcast.sunColor[3]).toBeLessThan(auto.sunColor[3]);
    expect(overcast.ambientColor[3]).toBeGreaterThan(auto.ambientColor[3]);

    expect(bright.sunColor[3]).toBeGreaterThan(auto.sunColor[3]);
    expect(bright.ambientColor[3]).toBeGreaterThan(auto.ambientColor[3]);

    expect(nightBlue.sunColor[3]).toBeLessThan(auto.sunColor[3]);
    expect(nightBlue.ambientColor[3]).toBeLessThan(auto.ambientColor[3]);
    expect(nightBlue.sunColor[2] / nightBlue.sunColor[0]).toBeGreaterThan(1);
    expect(nightBlue.ambientColor[2] / nightBlue.ambientColor[0]).toBeGreaterThan(2);

    expect(sunset.sunColor[0] / sunset.sunColor[2]).toBeGreaterThan(auto.sunColor[0] / auto.sunColor[2]);
    expect(sunset.fogColor[0]).toBeGreaterThan(sunset.fogColor[2]);

    const serialized = new Set(
      [auto, overcast, bright, nightBlue, sunset].map((u) => JSON.stringify(u)),
    );
    expect(serialized.size).toBe(5);
    for (const uniforms of [auto, overcast, bright, nightBlue, sunset]) uniformInRange(uniforms);
  });

  test('季节与 day 不改变当前 uniforms（仅保留在 state/preset）', () => {
    const spring = deriveEnvironmentUniforms(normalize({ time: { day: 1, season: 'spring' } }));
    const winter = deriveEnvironmentUniforms(normalize({ time: { day: 99, season: 'winter' } }));
    expect(winter).toEqual(spring);
  });

  test('clamp01 与 smoothstep01 基础语义', () => {
    expect(clamp01(-1)).toBe(0);
    expect(clamp01(0.5)).toBe(0.5);
    expect(clamp01(2)).toBe(1);
    expect(smoothstep01(0)).toBe(0);
    expect(smoothstep01(0.5)).toBe(0.5);
    expect(smoothstep01(1)).toBe(1);
    expect(smoothstep01(0.25)).toBeCloseTo(0.15625, 12);
    expect(smoothstep01(-1)).toBe(0);
    expect(smoothstep01(2)).toBe(1);
    expectInvalid(() => smoothstep01(NaN), 't');
    expectInvalid(() => smoothstep01(Infinity), 't');
  });
});
