/**
 * 环境驱动音频计划（纯数据）测试：固定层顺序、增益公式、范围与确定性。
 */

import { describe, expect, test } from 'bun:test';

import { EngineError, isEngineError } from '../packages/core/src/index';
import {
  ENVIRONMENT_AUDIO_LAYER_ORDER,
  ENVIRONMENT_WIND_AUDIO_FULL_SPEED,
  deriveEnvironmentAudioPlan,
  deriveEnvironmentUniforms,
  normalizeEnvironmentPreset,
} from '../packages/environment/src/index';
import type {
  EnvironmentAudioLayerId,
  EnvironmentAudioPlan,
  EnvironmentUniforms,
  NormalizedEnvironmentPreset,
} from '../packages/environment/src/index';

function preset(raw: Record<string, unknown>): NormalizedEnvironmentPreset {
  return normalizeEnvironmentPreset({ version: 1, id: 'test', ...raw });
}

function audioFor(raw: Record<string, unknown>): EnvironmentAudioPlan {
  return deriveEnvironmentAudioPlan(deriveEnvironmentUniforms(preset(raw)));
}

function gainOf(plan: EnvironmentAudioPlan, id: EnvironmentAudioLayerId): number {
  const layer = plan.layers.find((item) => item.id === id);
  expect(layer).toBeDefined();
  return layer!.gain;
}

function customUniforms(overrides: Partial<EnvironmentUniforms> = {}): EnvironmentUniforms {
  return {
    sunDirection: [0, 1, 0],
    sunColor: [1, 1, 1, 1],
    ambientColor: [0.5, 0.5, 0.5, 0.5],
    fogColor: [0.8, 0.8, 0.8, 1],
    fogDensity: 0,
    timeOfDay: 0.5,
    wetness: 0,
    snowAmount: 0,
    wind: [0, 0, 0, 0],
    ...overrides,
  };
}

function expectInvalid(fn: () => unknown, path: string): EngineError {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(isEngineError(caught)).toBe(true);
  const err = caught as EngineError;
  expect(err.code).toBe('INVALID_ARGUMENT');
  expect(err.details?.['path']).toBe(path);
  expect((err.hint ?? '').length).toBeGreaterThan(0);
  return err;
}

function expectGainsInRange(plan: EnvironmentAudioPlan): void {
  expect(plan.masterGain).toBeGreaterThanOrEqual(0);
  expect(plan.masterGain).toBeLessThanOrEqual(1);
  expect(plan.layers.length).toBe(6);
  for (const layer of plan.layers) {
    expect(layer.gain).toBeGreaterThanOrEqual(0);
    expect(layer.gain).toBeLessThanOrEqual(1);
    expect(Number.isFinite(layer.gain)).toBe(true);
    expect(layer.loop).toBe(true);
  }
}

describe('EnvironmentAudioPlan 结构与固定顺序', () => {
  test('固定顺序 [clear,night,rain,snow,fog,wind]，始终返回全部 6 层，loop=true，深只读', () => {
    expect([...ENVIRONMENT_AUDIO_LAYER_ORDER]).toEqual([
      'clear',
      'night',
      'rain',
      'snow',
      'fog',
      'wind',
    ]);
    expect(ENVIRONMENT_WIND_AUDIO_FULL_SPEED).toBe(5);
    const plan = audioFor({});
    expect(plan.layers.map((layer) => layer.id)).toEqual([
      'clear',
      'night',
      'rain',
      'snow',
      'fog',
      'wind',
    ]);
    for (const layer of plan.layers) expect(layer.loop).toBe(true);
    expect(Object.isFrozen(plan)).toBe(true);
    expect(Object.isFrozen(plan.layers)).toBe(true);
    for (const layer of plan.layers) expect(Object.isFrozen(layer)).toBe(true);
    expectGainsInRange(plan);
  });

  test('确定性：相同 uniforms 输出深度相等，不修改输入', () => {
    const uniforms = customUniforms({ wetness: 0.4, snowAmount: 0.2, fogDensity: 0.3, wind: [1, 0, 2, 0.5] });
    const snapshot = JSON.parse(JSON.stringify(uniforms)) as unknown;
    const a = deriveEnvironmentAudioPlan(uniforms);
    const b = deriveEnvironmentAudioPlan(uniforms);
    expect(b).toEqual(a);
    expect(uniforms as unknown).toEqual(snapshot as unknown);
  });
});

describe('增益公式', () => {
  test('晴天正午：clear=1，其余 0，master=1', () => {
    const plan = audioFor({ time: { hour: 12 }, weather: { type: 'clear' } });
    expect(gainOf(plan, 'clear')).toBe(1);
    expect(gainOf(plan, 'night')).toBe(0);
    expect(gainOf(plan, 'rain')).toBe(0);
    expect(gainOf(plan, 'snow')).toBe(0);
    expect(gainOf(plan, 'fog')).toBe(0);
    expect(gainOf(plan, 'wind')).toBe(0);
    expect(plan.masterGain).toBe(1);
    expectGainsInRange(plan);
  });

  test('雨天：rain=wetness，fog=fogDensity，clear=1-max，wind=min(1,speed/5)', () => {
    const plan = audioFor({
      time: { hour: 12 },
      weather: { type: 'rain', intensity: 0.6, wind: { direction: [1, 0], speed: 2 } },
      atmosphere: { fog: 0.2 },
    });
    expect(gainOf(plan, 'rain')).toBeCloseTo(0.6, 12);
    expect(gainOf(plan, 'snow')).toBe(0);
    expect(gainOf(plan, 'fog')).toBeCloseTo(0.2, 12);
    expect(gainOf(plan, 'clear')).toBeCloseTo(0.4, 12);
    expect(gainOf(plan, 'wind')).toBeCloseTo(0.4, 12);
    expect(gainOf(plan, 'night')).toBe(0);
    expect(plan.masterGain).toBe(1);
    expectGainsInRange(plan);
  });

  test('雪天：snow=snowAmount，clear=1-snowAmount', () => {
    const plan = audioFor({
      time: { hour: 12 },
      weather: { type: 'snow', intensity: 0.7 },
    });
    expect(gainOf(plan, 'snow')).toBeCloseTo(0.7, 12);
    expect(gainOf(plan, 'clear')).toBeCloseTo(0.3, 12);
    expect(gainOf(plan, 'rain')).toBe(0);
    expect(gainOf(plan, 'fog')).toBe(0);
    expectGainsInRange(plan);
  });

  test('雾天：fog=fogDensity（天气雾叠加 atmosphere.fog 并 clamp），clear=1-fog', () => {
    const plan = audioFor({
      time: { hour: 12 },
      weather: { type: 'fog', intensity: 0.5 },
      atmosphere: { fog: 0.2 },
    });
    expect(gainOf(plan, 'fog')).toBeCloseTo(0.7, 12);
    expect(gainOf(plan, 'clear')).toBeCloseTo(0.3, 12);
    expect(gainOf(plan, 'rain')).toBe(0);
    expect(gainOf(plan, 'snow')).toBe(0);

    const dense = audioFor({
      time: { hour: 12 },
      weather: { type: 'fog', intensity: 1 },
      atmosphere: { fog: 1 },
    });
    expect(gainOf(dense, 'fog')).toBe(1);
    expect(gainOf(dense, 'clear')).toBe(0);
    expectGainsInRange(dense);
  });

  test('风：speed/5 饱和到 1；speed=0 → 0；direction=[0,0] 仍按 wind.z（speed）计', () => {
    const speed = (value: number) =>
      gainOf(
        audioFor({
          time: { hour: 12 },
          weather: { type: 'clear', wind: { direction: [1, 0], speed: value } },
        }),
        'wind',
      );
    expect(speed(0)).toBe(0);
    expect(speed(2)).toBeCloseTo(0.4, 12);
    expect(speed(5)).toBe(1);
    expect(speed(10)).toBe(1);
    expect(speed(100)).toBe(1);

    const zeroDirection = audioFor({
      time: { hour: 12 },
      weather: { type: 'clear', wind: { direction: [0, 0], speed: 3 } },
    });
    expect(gainOf(zeroDirection, 'wind')).toBeCloseTo(0.6, 12);
  });

  test('夜晚层与 masterGain：正午 0/1，午夜 1/0.8，6:00 与 18:00 为 0.5/0.9', () => {
    const noon = audioFor({ time: { hour: 12 } });
    expect(gainOf(noon, 'night')).toBeCloseTo(0, 12);
    expect(noon.masterGain).toBe(1);

    const midnight = audioFor({ time: { hour: 0 } });
    expect(gainOf(midnight, 'night')).toBeCloseTo(1, 12);
    expect(midnight.masterGain).toBeCloseTo(0.8, 12);

    const dawn = audioFor({ time: { hour: 6 } });
    expect(gainOf(dawn, 'night')).toBeCloseTo(0.5, 9);
    expect(dawn.masterGain).toBeCloseTo(0.9, 9);

    const dusk = audioFor({ time: { hour: 18 } });
    expect(gainOf(dusk, 'night')).toBeCloseTo(0.5, 9);
    expect(dusk.masterGain).toBeCloseTo(0.9, 9);

    const lateNight = audioFor({ time: { hour: 23, minute: 59 } });
    expect(gainOf(lateNight, 'night')).toBeGreaterThan(0.99);
    expect(lateNight.masterGain).toBeLessThan(0.81);
    for (const plan of [noon, midnight, dawn, dusk, lateNight]) expectGainsInRange(plan);
  });

  test('组合层公式与钳制（多天气字段同时非零的纯数据输入）', () => {
    const plan = deriveEnvironmentAudioPlan(
      customUniforms({
        timeOfDay: 0,
        wetness: 0.2,
        snowAmount: 0.3,
        fogDensity: 0.4,
        wind: [0, 0, 7, 1],
      }),
    );
    expect(gainOf(plan, 'rain')).toBeCloseTo(0.2, 12);
    expect(gainOf(plan, 'snow')).toBeCloseTo(0.3, 12);
    expect(gainOf(plan, 'fog')).toBeCloseTo(0.4, 12);
    expect(gainOf(plan, 'clear')).toBeCloseTo(0.6, 12);
    expect(gainOf(plan, 'wind')).toBe(1);
    expect(gainOf(plan, 'night')).toBeCloseTo(1, 12);
    expect(plan.masterGain).toBeCloseTo(0.8, 12);

    const clamped = deriveEnvironmentAudioPlan(
      customUniforms({ wetness: 3, snowAmount: -1, fogDensity: 9, wind: [0, 0, -4, 0] }),
    );
    expect(gainOf(clamped, 'rain')).toBe(1);
    expect(gainOf(clamped, 'snow')).toBe(0);
    expect(gainOf(clamped, 'fog')).toBe(1);
    expect(gainOf(clamped, 'clear')).toBe(0);
    expect(gainOf(clamped, 'wind')).toBe(0);
    expectGainsInRange(clamped);
  });

  test('非法 uniforms 值抛 INVALID_ARGUMENT（不静默产生 NaN）', () => {
    expectInvalid(
      () => deriveEnvironmentAudioPlan(customUniforms({ wetness: NaN })),
      'uniforms.wetness',
    );
    expectInvalid(
      () => deriveEnvironmentAudioPlan(customUniforms({ snowAmount: Infinity })),
      'uniforms.snowAmount',
    );
    expectInvalid(
      () => deriveEnvironmentAudioPlan(customUniforms({ fogDensity: NaN })),
      'uniforms.fogDensity',
    );
    expectInvalid(
      () => deriveEnvironmentAudioPlan(customUniforms({ timeOfDay: NaN })),
      'uniforms.timeOfDay',
    );
    expectInvalid(
      () => deriveEnvironmentAudioPlan(customUniforms({ wind: [0, 0, Infinity, 0] })),
      'uniforms.wind[2]',
    );
  });
});
