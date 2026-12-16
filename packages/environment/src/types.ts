/**
 * `@ventogame/environment` 公共类型。
 *
 * 原始类型（`EnvironmentPreset` 等）对应 `specs/env.schema.json` 的输入形状；
 * `Normalized*` 类型是规范化后的完整、只读值（缺省值已填充、未知顶层字段已丢弃）。
 */

export type Season = 'spring' | 'summer' | 'autumn' | 'winter';

/** 运行时控制器实现的四种内置天气。 */
export type WeatherType = 'clear' | 'rain' | 'snow' | 'fog';

/** 内置光照预设名（`auto` 表示不覆盖时间/天气派生结果）。 */
export type LightingPresetName =
  | 'auto'
  | 'overcast-soft'
  | 'bright-day'
  | 'night-blue'
  | 'sunset-warm';

export type EnvironmentVec2 = readonly [number, number];
export type EnvironmentVec3 = readonly [number, number, number];
export type EnvironmentVec4 = readonly [number, number, number, number];

/** 原始/局部时间输入；所有字段均可省略（规范化时使用默认值）。 */
export interface EnvironmentTime {
  readonly hour?: number;
  readonly minute?: number;
  readonly day?: number;
  readonly season?: Season;
}

/** 原始/局部风输入；所有字段均可省略。 */
export interface EnvironmentWind {
  readonly direction?: readonly number[];
  readonly speed?: number;
}

/** 原始/局部天气输入；所有字段均可省略。 */
export interface EnvironmentWeather {
  readonly type?: string;
  readonly intensity?: number;
  readonly wind?: EnvironmentWind;
}

/** 原始/局部光照输入。 */
export interface EnvironmentLighting {
  readonly preset?: string;
}

/** 原始/局部氛围输入。 */
export interface EnvironmentAtmosphere {
  readonly fog?: number;
}

/**
 * `env/*.env.json` 的原始预设形状（`VentoEnv`）。
 *
 * 顶层允许附加字段（schema `additionalProperties: true`），规范化时丢弃，
 * 不参与派生；`time` / `weather` / `wind` 禁止未知字段。
 */
export interface EnvironmentPreset {
  readonly version: number;
  readonly id: string;
  readonly name?: string;
  readonly time?: EnvironmentTime;
  readonly weather?: EnvironmentWeather;
  readonly lighting?: EnvironmentLighting;
  readonly atmosphere?: EnvironmentAtmosphere;
  readonly [key: string]: unknown;
}

export interface NormalizedEnvironmentTime {
  readonly hour: number;
  readonly minute: number;
  readonly day: number;
  readonly season: Season;
}

export interface NormalizedEnvironmentWind {
  readonly direction: EnvironmentVec2;
  readonly speed: number;
}

export interface NormalizedEnvironmentWeather {
  readonly type: WeatherType;
  readonly intensity: number;
  readonly wind: NormalizedEnvironmentWind;
}

export interface NormalizedEnvironmentLighting {
  readonly preset: LightingPresetName;
}

export interface NormalizedEnvironmentAtmosphere {
  readonly fog: number;
}

/** 规范化后的环境预设（深只读）。 */
export interface NormalizedEnvironmentPreset {
  readonly version: 1;
  readonly id: string;
  readonly name?: string;
  readonly time: NormalizedEnvironmentTime;
  readonly weather: NormalizedEnvironmentWeather;
  readonly lighting: NormalizedEnvironmentLighting;
  readonly atmosphere: NormalizedEnvironmentAtmosphere;
}

/**
 * 全局环境 Uniform 块（对应 docs/architecture/01-render-target.md §6）。
 *
 * - `sunColor` / `ambientColor` 的 a 分量为强度（0..1）；
 * - `fogColor` 的 a 固定为 1；
 * - `timeOfDay` 位于 [0, 1)；
 * - `wind` = `[dirX * speed, dirY * speed, speed, gustPhase]`，`gustPhase` 位于 [0, 2π)。
 */
export interface EnvironmentUniforms {
  readonly sunDirection: EnvironmentVec3;
  readonly sunColor: EnvironmentVec4;
  readonly ambientColor: EnvironmentVec4;
  readonly fogColor: EnvironmentVec4;
  readonly fogDensity: number;
  readonly timeOfDay: number;
  readonly wetness: number;
  readonly snowAmount: number;
  readonly wind: EnvironmentVec4;
}

/**
 * 由预设确定性派生的离散/标量状态（不含插值，反映预设本身）。
 */
export interface EnvironmentDerivedState {
  readonly time: NormalizedEnvironmentTime;
  readonly timeOfDay: number;
  readonly weatherType: WeatherType;
  readonly intensity: number;
  readonly wind: NormalizedEnvironmentWind;
  readonly lighting: LightingPresetName;
  readonly fog: number;
  readonly wetness: number;
  readonly snowAmount: number;
  readonly fogDensity: number;
}

/**
 * 控制器公开状态：离散字段与派生标量取**目标预设**的值（不是过渡中的可见插值）；
 * 当前可见插值结果请读取 `controller.uniforms`。
 */
export interface EnvironmentRuntimeState {
  readonly time: NormalizedEnvironmentTime;
  /** 目标预设派生的 timeOfDay（当前可见插值值请读 controller.uniforms.timeOfDay）。 */
  readonly timeOfDay: number;
  readonly weatherType: WeatherType;
  readonly intensity: number;
  readonly wind: NormalizedEnvironmentWind;
  readonly lighting: LightingPresetName;
  readonly fog: number;
  readonly wetness: number;
  readonly snowAmount: number;
  readonly fogDensity: number;
  readonly transitioning: boolean;
  readonly progress: number;
  readonly uniformVersion: number;
}

export type EnvironmentAudioLayerId = 'clear' | 'night' | 'rain' | 'snow' | 'fog' | 'wind';

export interface EnvironmentAudioLayer {
  readonly id: EnvironmentAudioLayerId;
  readonly gain: number;
  readonly loop: true;
}

export interface EnvironmentAudioPlan {
  readonly layers: readonly EnvironmentAudioLayer[];
  readonly masterGain: number;
}
