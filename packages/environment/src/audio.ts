/**
 * 环境驱动音频的**纯数据计划**。
 *
 * 本模块不依赖 Platform / 音频 API，不播放声音、不伪造实际音量；
 * 后续音频适配器按 plan 中固定顺序的 layer 增益做 crossfade。
 */

import { EngineError } from '@ventogame/core';

import type {
  EnvironmentAudioLayer,
  EnvironmentAudioLayerId,
  EnvironmentAudioPlan,
  EnvironmentUniforms,
} from './types';

export const ENVIRONMENT_AUDIO_LAYER_ORDER = Object.freeze([
  'clear',
  'night',
  'rain',
  'snow',
  'fog',
  'wind',
] as const);

/** 风速归一到层增益的参考上限：speed >= 5 时 wind 层增益为 1。 */
export const ENVIRONMENT_WIND_AUDIO_FULL_SPEED = 5;

function clampGain(value: number): number {
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

function readFinite(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new EngineError('INVALID_ARGUMENT', `${path}: must be a finite number`, {
      details: { path },
      hint: 'derive the audio plan from EnvironmentUniforms with finite values',
    });
  }
  return value;
}

/**
 * 从环境 Uniforms 派生音频混合计划。
 *
 * 固定层顺序：`['clear', 'night', 'rain', 'snow', 'fog', 'wind']`，始终返回全部 6 层
 * （增益可为 0，便于 crossfade）。增益公式（全部钳制到 [0, 1]）：
 *
 * - `rain = wetness`
 * - `snow = snowAmount`
 * - `fog = fogDensity`
 * - `wind = clamp01(wind.z / 5)`（`wind.z` 为风速）
 * - `clear = clamp01(1 - max(rain, snow, fog))`
 * - `night = clamp01((cos(timeOfDay * 2π) + 1) / 2)`（正午 0、午夜 1、6:00/18:00 为 0.5）
 * - `masterGain = clamp01(1 - 0.2 * night)`（夜间略降总音量，范围 0.8..1）
 *
 * 返回值深只读、纯数据、确定性。
 */
export function deriveEnvironmentAudioPlan(uniforms: EnvironmentUniforms): EnvironmentAudioPlan {
  const wetness = clampGain(readFinite(uniforms.wetness, 'uniforms.wetness'));
  const snowAmount = clampGain(readFinite(uniforms.snowAmount, 'uniforms.snowAmount'));
  const fogDensity = clampGain(readFinite(uniforms.fogDensity, 'uniforms.fogDensity'));
  const timeOfDay = readFinite(uniforms.timeOfDay, 'uniforms.timeOfDay');
  const windSpeed = readFinite(uniforms.wind[2], 'uniforms.wind[2]');

  const rainGain = wetness;
  const snowGain = snowAmount;
  const fogGain = fogDensity;
  const windGain = clampGain(windSpeed / ENVIRONMENT_WIND_AUDIO_FULL_SPEED);
  const clearGain = clampGain(1 - Math.max(rainGain, snowGain, fogGain));
  const nightGain = clampGain((Math.cos(timeOfDay * Math.PI * 2) + 1) / 2);
  const masterGain = clampGain(1 - 0.2 * nightGain);

  const gains: Readonly<Record<EnvironmentAudioLayerId, number>> = {
    clear: clearGain,
    night: nightGain,
    rain: rainGain,
    snow: snowGain,
    fog: fogGain,
    wind: windGain,
  };

  const layers: EnvironmentAudioLayer[] = [];
  for (const id of ENVIRONMENT_AUDIO_LAYER_ORDER) {
    layers.push(
      Object.freeze({
        id,
        gain: gains[id],
        loop: true as const,
      }),
    );
  }

  return Object.freeze({
    layers: Object.freeze(layers),
    masterGain,
  });
}
