/**
 * `@ventogame/environment` — P3 动态环境核心包（Runtime Core）。
 *
 * 只依赖 `@ventogame/core`；零平台 API、零 DOM/Node、零 GPU 调用。
 */

export type {
  EnvironmentAtmosphere,
  EnvironmentAudioLayer,
  EnvironmentAudioLayerId,
  EnvironmentAudioPlan,
  EnvironmentDerivedState,
  EnvironmentLighting,
  EnvironmentPreset,
  EnvironmentRuntimeState,
  EnvironmentTime,
  EnvironmentUniforms,
  EnvironmentVec2,
  EnvironmentVec3,
  EnvironmentVec4,
  EnvironmentWeather,
  EnvironmentWind,
  LightingPresetName,
  NormalizedEnvironmentAtmosphere,
  NormalizedEnvironmentLighting,
  NormalizedEnvironmentPreset,
  NormalizedEnvironmentTime,
  NormalizedEnvironmentWeather,
  NormalizedEnvironmentWind,
  Season,
  WeatherType,
} from './types';

export { normalizeEnvironmentPreset } from './validate';

export {
  BUILTIN_LIGHTING_PRESET_NAMES,
  DEFAULT_ENVIRONMENT_FOG,
  DEFAULT_ENVIRONMENT_LIGHTING_PRESET,
  DEFAULT_ENVIRONMENT_TIME,
  DEFAULT_ENVIRONMENT_WEATHER,
  LIGHTING_PROFILES,
  SEASONS,
  TAU,
  WEATHER_TYPES,
  clamp01,
  computeGustPhase,
  computeSunDirection,
  computeTimeOfDay,
  deriveEnvironmentState,
  deriveEnvironmentUniforms,
  smoothstep01,
} from './presets';
export type { EnvironmentLightingProfile } from './presets';

export {
  ENVIRONMENT_UNIFORM_BYTES,
  ENVIRONMENT_UNIFORM_FLOATS,
  ENVIRONMENT_UNIFORM_LAYOUT,
  environmentUniformBytes,
  environmentUniformsEqual,
  interpolateEnvironmentUniforms,
  packEnvironmentUniforms,
} from './uniforms';

export { EnvironmentController } from './controller';
export type {
  EnvironmentControllerOptions,
  EnvironmentTransitionOptions,
  EnvironmentUniformsListener,
} from './controller';

export {
  ENVIRONMENT_AUDIO_LAYER_ORDER,
  ENVIRONMENT_WIND_AUDIO_FULL_SPEED,
  deriveEnvironmentAudioPlan,
} from './audio';

export {
  DEFAULT_ENVIRONMENT_DAY_DURATION_MS,
  ENVIRONMENT_TIMELINE_MAX_DAYS_PER_TICK,
  ENVIRONMENT_TIMELINE_MAX_EVENTS_PER_TICK,
  EnvironmentTimeline,
} from './timeline';
export type {
  EnvironmentTimelineAction,
  EnvironmentTimelineEvent,
  EnvironmentTimelineOptions,
  EnvironmentTimelineRepeat,
  EnvironmentTimelineTickResult,
} from './timeline';
