/**
 * 内置常量、光照 profile 与确定性环境参数派生。
 *
 * 所有公式均只依赖规范化预设的数值，不读取系统时钟、随机数或平台状态。
 * 模板：环境参数派生遵循 docs/architecture/01-render-target.md §6 的字段语义。
 */

import { EngineError } from '@ventogame/core';

import type {
  EnvironmentDerivedState,
  EnvironmentUniforms,
  EnvironmentVec3,
  LightingPresetName,
  NormalizedEnvironmentPreset,
  NormalizedEnvironmentTime,
  NormalizedEnvironmentWeather,
  Season,
  WeatherType,
} from './types';
import { createEnvironmentUniforms } from './uniforms';

export const WEATHER_TYPES = Object.freeze(['clear', 'rain', 'snow', 'fog'] as const);

export const SEASONS = Object.freeze(['spring', 'summer', 'autumn', 'winter'] as const);

export const BUILTIN_LIGHTING_PRESET_NAMES = Object.freeze([
  'auto',
  'overcast-soft',
  'bright-day',
  'night-blue',
  'sunset-warm',
] as const);

export const TAU = Math.PI * 2;

export const DEFAULT_ENVIRONMENT_TIME: Readonly<NormalizedEnvironmentTime> = Object.freeze({
  hour: 12,
  minute: 0,
  day: 1,
  season: 'spring' as Season,
});

export const DEFAULT_ENVIRONMENT_WEATHER: Readonly<NormalizedEnvironmentWeather> = Object.freeze({
  type: 'clear',
  intensity: 0,
  wind: Object.freeze({
    direction: Object.freeze([1, 0] as [number, number]),
    speed: 0,
  }),
});

export const DEFAULT_ENVIRONMENT_LIGHTING_PRESET: LightingPresetName = 'auto';

export const DEFAULT_ENVIRONMENT_FOG = 0;

export interface EnvironmentLightingProfile {
  /** 太阳强度倍率（0..1 以上仍会被最终 clamp 到 0..1）。 */
  readonly sunScale: number;
  /** 太阳 RGB 乘色。 */
  readonly sunTint: EnvironmentVec3;
  /** 环境光强度倍率。 */
  readonly ambientScale: number;
  /** 环境光 RGB 乘色。 */
  readonly ambientTint: EnvironmentVec3;
  /** 雾色 RGB 乘色。 */
  readonly fogTint: EnvironmentVec3;
}

export const LIGHTING_PROFILES: Readonly<Record<LightingPresetName, EnvironmentLightingProfile>> =
  Object.freeze({
    auto: Object.freeze({
      sunScale: 1,
      sunTint: Object.freeze([1, 1, 1] as const),
      ambientScale: 1,
      ambientTint: Object.freeze([1, 1, 1] as const),
      fogTint: Object.freeze([1, 1, 1] as const),
    }),
    'overcast-soft': Object.freeze({
      sunScale: 0.58,
      sunTint: Object.freeze([0.86, 0.89, 0.93] as const),
      ambientScale: 1.04,
      ambientTint: Object.freeze([0.88, 0.9, 0.92] as const),
      fogTint: Object.freeze([0.94, 0.95, 0.96] as const),
    }),
    'bright-day': Object.freeze({
      sunScale: 1.08,
      sunTint: Object.freeze([1, 0.98, 0.9] as const),
      ambientScale: 1.12,
      ambientTint: Object.freeze([0.96, 0.98, 1] as const),
      fogTint: Object.freeze([1, 1, 1] as const),
    }),
    'night-blue': Object.freeze({
      sunScale: 0.72,
      sunTint: Object.freeze([0.58, 0.7, 1] as const),
      ambientScale: 0.78,
      ambientTint: Object.freeze([0.6, 0.72, 1] as const),
      fogTint: Object.freeze([0.58, 0.7, 0.95] as const),
    }),
    'sunset-warm': Object.freeze({
      sunScale: 0.96,
      sunTint: Object.freeze([1, 0.72, 0.42] as const),
      ambientScale: 0.92,
      ambientTint: Object.freeze([1, 0.84, 0.7] as const),
      fogTint: Object.freeze([1, 0.78, 0.58] as const),
    }),
  });

/** 限制到 [0, 1]（仅用于派生结果与音频增益，不用于校验输入）。 */
export function clamp01(value: number): number {
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

/**
 * 0..1 的 smoothstep easing：`t * t * (3 - 2 * t)`。
 *
 * 输入须为有限数（否则 `INVALID_ARGUMENT`）；超出 [0, 1] 的值钳制到区间端点。
 */
export function smoothstep01(t: number): number {
  if (typeof t !== 'number' || !Number.isFinite(t)) {
    throw new EngineError('INVALID_ARGUMENT', 'smoothstep01: t must be a finite number', {
      details: { path: 't', value: t },
      hint: 'pass a finite number between 0 and 1',
    });
  }
  const x = t <= 0 ? 0 : t >= 1 ? 1 : t;
  return x * x * (3 - 2 * x);
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

function mix(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function mix3(
  a: readonly [number, number, number],
  b: readonly [number, number, number],
  t: number,
): [number, number, number] {
  return [mix(a[0], b[0], t), mix(a[1], b[1], t), mix(a[2], b[2], t)];
}

function mul3(a: readonly [number, number, number], b: readonly [number, number, number]): [number, number, number] {
  return [a[0] * b[0], a[1] * b[1], a[2] * b[2]];
}

function clamp3(a: readonly [number, number, number]): [number, number, number] {
  return [clamp01(a[0]), clamp01(a[1]), clamp01(a[2])];
}

/** `timeOfDay = ((hour % 24) + minute / 60) / 24`，位于 [0, 1)。 */
export function computeTimeOfDay(time: NormalizedEnvironmentTime): number {
  const hour = ((time.hour % 24) + 24) % 24;
  return (hour + time.minute / 60) / 24;
}

/**
 * 太阳方向：`angle = (timeOfDay - 0.25) * 2π`，`[cos(angle), sin(angle), 0.35]`
 * 归一化后的单位向量（12:00 太阳最高，0:00 最低，6:00/18:00 位于地平线）。
 */
export function computeSunDirection(timeOfDay: number): EnvironmentVec3 {
  const angle = (timeOfDay - 0.25) * TAU;
  const x = Math.cos(angle);
  const y = Math.sin(angle);
  const z = 0.35;
  const length = Math.hypot(x, y, z);
  return Object.freeze([x / length, y / length, z / length] as [number, number, number]);
}

/** `gustPhase = (timeOfDay * 2π * 4) % 2π`，位于 [0, 2π)。 */
export function computeGustPhase(timeOfDay: number): number {
  const raw = (timeOfDay * TAU * 4) % TAU;
  return raw < 0 ? raw + TAU : raw;
}

interface WeatherLook {
  readonly sunScale: number;
  readonly sunTint: readonly [number, number, number];
  readonly ambientScale: number;
  readonly ambientTint: readonly [number, number, number];
  readonly fogTarget: readonly [number, number, number];
}

function weatherLook(type: WeatherType, intensity: number): WeatherLook {
  const k = clamp01(intensity);
  switch (type) {
    case 'rain':
      return {
        sunScale: mix(1, 0.35, k),
        sunTint: mix3([1, 1, 1], [0.78, 0.84, 0.92], k),
        ambientScale: mix(1, 0.62, k),
        ambientTint: mix3([1, 1, 1], [0.58, 0.66, 0.78], k),
        fogTarget: [0.45, 0.53, 0.64],
      };
    case 'snow':
      return {
        sunScale: mix(1, 0.52, k),
        sunTint: mix3([1, 1, 1], [0.9, 0.94, 1], k),
        ambientScale: mix(1, 0.9, k),
        ambientTint: mix3([1, 1, 1], [0.92, 0.95, 1], k),
        fogTarget: [0.86, 0.91, 0.96],
      };
    case 'fog':
      return {
        sunScale: mix(1, 0.4, k),
        sunTint: mix3([1, 1, 1], [0.84, 0.86, 0.88], k),
        ambientScale: mix(1, 0.8, k),
        ambientTint: mix3([1, 1, 1], [0.7, 0.73, 0.76], k),
        fogTarget: [0.7, 0.72, 0.75],
      };
    case 'clear':
      return {
        sunScale: 1,
        sunTint: [1, 1, 1],
        ambientScale: 1,
        ambientTint: [1, 1, 1],
        fogTarget: [0.82, 0.88, 0.94],
      };
  }
}

const NIGHT_SUN_RGB = [0.45, 0.56, 0.85] as const;
const DAY_SUN_RGB = [1, 0.96, 0.86] as const;
const DUSK_SUN_RGB = [1, 0.56, 0.26] as const;

const NIGHT_AMBIENT_RGB = [0.1, 0.14, 0.3] as const;
const DAY_AMBIENT_RGB = [0.56, 0.72, 1] as const;
const DUSK_AMBIENT_RGB = [0.72, 0.56, 0.52] as const;

const NIGHT_FOG_RGB = [0.06, 0.09, 0.16] as const;
const DAY_FOG_RGB = [0.82, 0.88, 0.94] as const;

/**
 * 由规范化预设确定性派生全局环境参数。
 *
 * 纯函数、不修改输入；返回深只读快照。所有颜色/强度分量限制在 [0, 1]，
 * `sunDirection` 为单位向量，`timeOfDay` 位于 [0, 1)。
 */
export function deriveEnvironmentUniforms(preset: NormalizedEnvironmentPreset): EnvironmentUniforms {
  const state = deriveEnvironmentState(preset);
  const { timeOfDay, weatherType, intensity, fogDensity, wetness, snowAmount } = state;
  const sunDirection = computeSunDirection(timeOfDay);
  const elevation = Math.sin((timeOfDay - 0.25) * TAU);
  const daylight = smoothstep(-0.12, 0.25, elevation);
  const dusk = clamp01(4 * daylight * (1 - daylight));

  const look = weatherLook(weatherType, intensity);
  const profile = LIGHTING_PROFILES[preset.lighting.preset];

  // 基础太阳：夜晚冷蓝低强度、白天暖白、黄昏暖橙。
  let sunRgb = mix3(NIGHT_SUN_RGB, DAY_SUN_RGB, daylight);
  sunRgb = mix3(sunRgb, DUSK_SUN_RGB, dusk * 0.7);
  let sunIntensity = 0.08 + 0.82 * daylight;

  // 基础环境光：夜晚深蓝、白天蓝天空环境光、黄昏略暖。
  let ambientRgb = mix3(NIGHT_AMBIENT_RGB, DAY_AMBIENT_RGB, daylight);
  ambientRgb = mix3(ambientRgb, DUSK_AMBIENT_RGB, dusk * 0.45);
  let ambientIntensity = 0.26 + 0.54 * daylight;

  // 基础雾色 + 天气雾色（clear 的 intensity 不参与任何派生）。
  let fogRgb = mix3(NIGHT_FOG_RGB, DAY_FOG_RGB, daylight);
  const weatherBlend = weatherType === 'clear' ? 0 : clamp01(intensity);
  fogRgb = mix3(fogRgb, look.fogTarget, weatherBlend);

  sunRgb = mul3(sunRgb, look.sunTint);
  sunRgb = mul3(sunRgb, profile.sunTint);
  sunRgb = clamp3(sunRgb);
  sunIntensity = clamp01(sunIntensity * look.sunScale * profile.sunScale);

  ambientRgb = mul3(ambientRgb, look.ambientTint);
  ambientRgb = mul3(ambientRgb, profile.ambientTint);
  ambientRgb = clamp3(ambientRgb);
  ambientIntensity = clamp01(ambientIntensity * look.ambientScale * profile.ambientScale);

  fogRgb = mul3(fogRgb, profile.fogTint);
  fogRgb = clamp3(fogRgb);

  const windX = preset.weather.wind.direction[0] * preset.weather.wind.speed;
  const windY = preset.weather.wind.direction[1] * preset.weather.wind.speed;
  const windSpeed = preset.weather.wind.speed;
  const gustPhase = computeGustPhase(timeOfDay);

  return createEnvironmentUniforms({
    sunDirection,
    sunColor: [sunRgb[0], sunRgb[1], sunRgb[2], sunIntensity],
    ambientColor: [ambientRgb[0], ambientRgb[1], ambientRgb[2], ambientIntensity],
    fogColor: [fogRgb[0], fogRgb[1], fogRgb[2], 1],
    fogDensity,
    timeOfDay,
    wetness,
    snowAmount,
    wind: [windX, windY, windSpeed, gustPhase],
  });
}

/** 由规范化预设确定性派生离散/标量状态（目标值，不含插值）。 */
export function deriveEnvironmentState(preset: NormalizedEnvironmentPreset): EnvironmentDerivedState {
  const timeOfDay = computeTimeOfDay(preset.time);
  const wetness = preset.weather.type === 'rain' ? preset.weather.intensity : 0;
  const snowAmount = preset.weather.type === 'snow' ? preset.weather.intensity : 0;
  const fogDensity = clamp01(
    preset.atmosphere.fog + (preset.weather.type === 'fog' ? preset.weather.intensity : 0),
  );
  return Object.freeze({
    time: preset.time,
    timeOfDay,
    weatherType: preset.weather.type,
    intensity: preset.weather.intensity,
    wind: preset.weather.wind,
    lighting: preset.lighting.preset,
    fog: preset.atmosphere.fog,
    wetness,
    snowAmount,
    fogDensity,
  });
}
