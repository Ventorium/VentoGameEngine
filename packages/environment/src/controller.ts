/**
 * `EnvironmentController`：环境预设管理、参数插值与状态转换。
 *
 * 更新时间由调用方通过 `update(deltaMs)` 驱动（不读 wall clock、无定时器），
 * 行为完全确定。过渡期间只在 `update` 被调用时做标量/数组数值运算，
 * 不遍历场景物体；渲染层通过 `uniformVersion` 判断是否需要重新上传一次
 * 全局 uniform 块（`writeUniforms()` / `environmentUniformBytes()`）。
 */

import { EngineError } from '@ventogame/core';

import type {
  EnvironmentPreset,
  EnvironmentRuntimeState,
  EnvironmentTime,
  EnvironmentUniforms,
  EnvironmentWeather,
  LightingPresetName,
  NormalizedEnvironmentPreset,
  NormalizedEnvironmentTime,
  NormalizedEnvironmentWeather,
} from './types';
import {
  normalizeEnvironmentPreset,
} from './validate';
import {
  deriveEnvironmentState,
  deriveEnvironmentUniforms,
  smoothstep01,
} from './presets';
import {
  environmentUniformsEqual,
  interpolateEnvironmentUniforms,
  packEnvironmentUniforms,
} from './uniforms';

export interface EnvironmentTransitionOptions {
  /** 本次过渡时长（毫秒）；省略则使用控制器构造时的默认值。 */
  readonly transitionMs?: number;
}

export interface EnvironmentControllerOptions {
  /** 初始预设（`VentoEnv` 形状）；省略为 `{ version: 1, id: 'default' }`。 */
  readonly initial?: unknown;
  /** 默认过渡时长（毫秒，有限非负）；省略为 0（立即生效）。 */
  readonly transitionMs?: number;
}

export type EnvironmentUniformsListener = (
  uniforms: Readonly<EnvironmentUniforms>,
  version: number,
) => void;

interface TransitionState {
  readonly from: EnvironmentUniforms;
  readonly to: EnvironmentUniforms;
  elapsedMs: number;
  readonly durationMs: number;
}

const DEFAULT_TRANSITION_MS = 0;
const DEFAULT_INITIAL_PRESET: EnvironmentPreset = Object.freeze({ version: 1, id: 'default' });

function fail(path: string, message: string, hint: string, extra?: Record<string, unknown>): never {
  throw new EngineError('INVALID_ARGUMENT', `${path}: ${message}`, {
    details: { path, ...(extra ?? {}) },
    hint,
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readTransitionMs(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    fail(path, 'must be a finite non-negative number', 'provide transitionMs >= 0 (0 means immediate)');
  }
  if (value < 0) {
    fail(path, `must be >= 0 (got ${value})`, 'provide transitionMs >= 0 (0 means immediate)', { value });
  }
  return value;
}

function resolveTransitionMs(
  options: EnvironmentTransitionOptions | undefined,
  defaultMs: number,
): number {
  if (options === undefined) return defaultMs;
  if (!isRecord(options)) {
    fail('options', 'must be an object', 'pass { transitionMs?: number } or omit options');
  }
  if (options.transitionMs === undefined) return defaultMs;
  return readTransitionMs(options.transitionMs, 'options.transitionMs');
}

function mergeTimePatch(
  current: NormalizedEnvironmentTime,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...patch };
  if (merged['hour'] === undefined) merged['hour'] = current.hour;
  if (merged['minute'] === undefined) merged['minute'] = current.minute;
  if (merged['day'] === undefined) merged['day'] = current.day;
  if (merged['season'] === undefined) merged['season'] = current.season;
  return merged;
}

function mergeWeatherPatch(
  current: NormalizedEnvironmentWeather,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...patch };
  if (merged['type'] === undefined) merged['type'] = current.type;
  if (merged['intensity'] === undefined) merged['intensity'] = current.intensity;
  if (merged['wind'] === undefined) {
    merged['wind'] = current.wind;
  } else if (isRecord(merged['wind'])) {
    const windPatch = merged['wind'];
    const mergedWind: Record<string, unknown> = { ...windPatch };
    if (mergedWind['direction'] === undefined) mergedWind['direction'] = current.wind.direction;
    if (mergedWind['speed'] === undefined) mergedWind['speed'] = current.wind.speed;
    merged['wind'] = mergedWind;
  }
  return merged;
}

export class EnvironmentController {
  private targetPreset: NormalizedEnvironmentPreset;
  private currentUniforms: EnvironmentUniforms;
  private transition: TransitionState | null = null;
  private readonly listeners = new Set<EnvironmentUniformsListener>();
  private readonly defaultTransitionMs: number;
  private version = 1;

  constructor(options?: EnvironmentControllerOptions) {
    let defaultTransitionMs = DEFAULT_TRANSITION_MS;
    let initial: unknown = DEFAULT_INITIAL_PRESET;
    if (options !== undefined) {
      if (!isRecord(options)) {
        fail('options', 'must be an object', 'pass { initial?, transitionMs? } or omit options');
      }
      if (options.transitionMs !== undefined) {
        defaultTransitionMs = readTransitionMs(options.transitionMs, 'options.transitionMs');
      }
      if (options.initial !== undefined) {
        initial = options.initial;
      }
    }
    const preset = normalizeEnvironmentPreset(initial);
    const uniforms = deriveEnvironmentUniforms(preset);
    this.defaultTransitionMs = defaultTransitionMs;
    this.targetPreset = preset;
    this.currentUniforms = uniforms;
  }

  /** 当前可见的 uniforms 快照（过渡中为当前插值结果；深只读）。 */
  get uniforms(): Readonly<EnvironmentUniforms> {
    return this.currentUniforms;
  }

  /** 当前目标预设（深只读）。 */
  get preset(): NormalizedEnvironmentPreset {
    return this.targetPreset;
  }

  /**
   * 公开状态：离散/标量字段取**目标预设**的派生值（不是过渡中的可见插值）；
   * 过渡标志、进度与版本反映控制器当前状态。当前可见数值请读 `uniforms`。
   */
  get state(): Readonly<EnvironmentRuntimeState> {
    const derived = deriveEnvironmentState(this.targetPreset);
    return Object.freeze({
      time: derived.time,
      timeOfDay: derived.timeOfDay,
      weatherType: derived.weatherType,
      intensity: derived.intensity,
      wind: derived.wind,
      lighting: derived.lighting,
      fog: derived.fog,
      wetness: derived.wetness,
      snowAmount: derived.snowAmount,
      fogDensity: derived.fogDensity,
      transitioning: this.transitioning,
      progress: this.progress,
      uniformVersion: this.version,
    });
  }

  /** 是否正在过渡。 */
  get transitioning(): boolean {
    return this.transition !== null;
  }

  /** 过渡进度 0..1；空闲时为 1。 */
  get progress(): number {
    const transition = this.transition;
    if (transition === null) return 1;
    if (transition.durationMs <= 0) return 1;
    const progress = transition.elapsedMs / transition.durationMs;
    if (progress <= 0) return 0;
    if (progress >= 1) return 1;
    return progress;
  }

  /** uniforms 内容每次实际变化时递增（初始为 1）；空闲 update 不递增。 */
  get uniformVersion(): number {
    return this.version;
  }

  /**
   * 设置完整预设；从当前可见 uniforms 过渡到新目标。
   * 预设或选项非法时抛 `INVALID_ARGUMENT`，不改变任何现有状态/过渡。
   */
  setPreset(preset: unknown, options?: EnvironmentTransitionOptions): void {
    const transitionMs = resolveTransitionMs(options, this.defaultTransitionMs);
    const normalized = normalizeEnvironmentPreset(preset);
    const targetUniforms = deriveEnvironmentUniforms(normalized);
    this.applyTarget(normalized, targetUniforms, transitionMs);
  }

  /** 在当前目标预设上合并时间字段并过渡。 */
  setTime(time: Partial<EnvironmentTime>, options?: EnvironmentTransitionOptions): void {
    const transitionMs = resolveTransitionMs(options, this.defaultTransitionMs);
    if (!isRecord(time)) {
      fail('time', 'must be an object', 'pass a partial time object { hour?, minute?, day?, season? }');
    }
    const mergedTime = mergeTimePatch(this.targetPreset.time, time);
    const normalized = this.buildCandidate({ time: mergedTime });
    this.applyTarget(normalized, deriveEnvironmentUniforms(normalized), transitionMs);
  }

  /**
   * 在当前目标预设上合并时间字段，并更新正在进行的过渡目标而不重置进度。
   *
   * 与 `setTime(time, { transitionMs: 0 })` 不同：`mergeTime` 专供时间线按整数分钟推进使用。
   * 过渡中只替换目标 uniforms，保留 `from` / `elapsedMs` / `durationMs`，因此事件过渡不会
   * 被下一分钟的时间同步截断；空闲时与 `setTime(..., transitionMs: 0)` 一样立即生效。
   */
  mergeTime(time: Partial<EnvironmentTime>): void {
    if (!isRecord(time)) {
      fail('time', 'must be an object', 'pass a partial time object { hour?, minute?, day?, season? }');
    }
    const mergedTime = mergeTimePatch(this.targetPreset.time, time);
    const normalized = this.buildCandidate({ time: mergedTime });
    const targetUniforms = deriveEnvironmentUniforms(normalized);
    this.targetPreset = normalized;

    const transition = this.transition;
    if (transition !== null) {
      this.transition = {
        from: transition.from,
        to: targetUniforms,
        elapsedMs: transition.elapsedMs,
        durationMs: transition.durationMs,
      };
      return;
    }

    if (!environmentUniformsEqual(this.currentUniforms, targetUniforms)) {
      this.currentUniforms = targetUniforms;
      this.version += 1;
      this.notify();
    }
  }

  /**
   * 在当前目标预设上合并天气字段并过渡；`wind` 对象内部同样按字段合并。
   * 省略字段保留当前目标值。
   */
  setWeather(weather: Partial<EnvironmentWeather>, options?: EnvironmentTransitionOptions): void {
    const transitionMs = resolveTransitionMs(options, this.defaultTransitionMs);
    if (!isRecord(weather)) {
      fail('weather', 'must be an object', 'pass a partial weather object { type?, intensity?, wind? }');
    }
    const mergedWeather = mergeWeatherPatch(this.targetPreset.weather, weather);
    const normalized = this.buildCandidate({ weather: mergedWeather });
    this.applyTarget(normalized, deriveEnvironmentUniforms(normalized), transitionMs);
  }

  /** 设置光照预设并过渡。 */
  setLighting(preset: LightingPresetName, options?: EnvironmentTransitionOptions): void {
    const transitionMs = resolveTransitionMs(options, this.defaultTransitionMs);
    if (typeof preset !== 'string') {
      fail(
        'lighting.preset',
        'must be a string',
        'allowed lighting presets: auto, overcast-soft, bright-day, night-blue, sunset-warm',
      );
    }
    const normalized = this.buildCandidate({ lighting: { preset } });
    this.applyTarget(normalized, deriveEnvironmentUniforms(normalized), transitionMs);
  }

  /** 设置氛围雾浓度（0..1）并过渡。 */
  setAtmosphere(fog: number, options?: EnvironmentTransitionOptions): void {
    const transitionMs = resolveTransitionMs(options, this.defaultTransitionMs);
    if (typeof fog !== 'number' || !Number.isFinite(fog) || fog < 0 || fog > 1) {
      fail(
        'atmosphere.fog',
        'must be a finite number between 0 and 1',
        'provide a number between 0 and 1',
        { value: fog },
      );
    }
    const normalized = this.buildCandidate({ atmosphere: { fog } });
    this.applyTarget(normalized, deriveEnvironmentUniforms(normalized), transitionMs);
  }

  /**
   * 推进过渡。`deltaMs` 必须有限且非负（否则 `INVALID_ARGUMENT`）。
   *
   * - 无过渡：立即返回 `false`，不重算 uniforms、不分配、不递增版本、不通知。
   * - 有过渡：推进经过时间，按 smoothstep 计算当前 uniforms；内容变化时递增版本并同步通知；
   *   完成时精确赋目标 uniforms、置空闲、`progress = 1`。返回 `true`。
   */
  update(deltaMs: number): boolean {
    if (typeof deltaMs !== 'number' || !Number.isFinite(deltaMs) || deltaMs < 0) {
      fail(
        'deltaMs',
        'must be a finite non-negative number',
        'pass deltaMs >= 0 (finite); time is driven by the caller, not the wall clock',
        { value: deltaMs },
      );
    }
    const transition = this.transition;
    if (transition === null) return false;

    transition.elapsedMs += deltaMs;
    const alpha =
      transition.durationMs <= 0
        ? 1
        : transition.elapsedMs >= transition.durationMs
          ? 1
          : transition.elapsedMs / transition.durationMs;

    if (alpha >= 1) {
      this.transition = null;
      if (!environmentUniformsEqual(this.currentUniforms, transition.to)) {
        this.currentUniforms = transition.to;
        this.version += 1;
        this.notify();
      } else {
        this.currentUniforms = transition.to;
      }
      return true;
    }

    const eased = smoothstep01(alpha);
    const next = interpolateEnvironmentUniforms(transition.from, transition.to, eased);
    if (!environmentUniformsEqual(next, this.currentUniforms)) {
      this.currentUniforms = next;
      this.version += 1;
      this.notify();
    }
    return true;
  }

  /**
   * 订阅 uniforms 变化。仅在 uniforms/version 实际更新时同步调用，不立即调用。
   * 返回幂等取消函数；单个订阅者抛错被隔离，不破坏控制器状态或其他订阅者。
   */
  subscribe(listener: EnvironmentUniformsListener): () => void {
    if (typeof listener !== 'function') {
      fail('listener', 'must be a function', 'pass a function (uniforms, version) => void');
    }
    this.listeners.add(listener);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.listeners.delete(listener);
    };
  }

  /**
   * 打包当前 uniforms 为 24 个 float（供渲染层上传 UBO）。
   * `out` 可复用（长度必须为 24）；不改变版本、不触发通知。
   */
  writeUniforms(out?: Float32Array): Float32Array {
    return packEnvironmentUniforms(this.currentUniforms, out);
  }

  /** 清理全部订阅者（幂等）；控制器本身仍可继续使用，不依赖 GC 释放资源。 */
  dispose(): void {
    this.listeners.clear();
  }

  private buildCandidate(overrides: {
    readonly time?: unknown;
    readonly weather?: unknown;
    readonly lighting?: unknown;
    readonly atmosphere?: unknown;
  }): NormalizedEnvironmentPreset {
    const candidate: Record<string, unknown> = {
      version: 1,
      id: this.targetPreset.id,
      time: overrides.time ?? this.targetPreset.time,
      weather: overrides.weather ?? this.targetPreset.weather,
      lighting: overrides.lighting ?? this.targetPreset.lighting,
      atmosphere: overrides.atmosphere ?? this.targetPreset.atmosphere,
    };
    if (this.targetPreset.name !== undefined) candidate['name'] = this.targetPreset.name;
    return normalizeEnvironmentPreset(candidate);
  }

  private applyTarget(
    normalized: NormalizedEnvironmentPreset,
    targetUniforms: EnvironmentUniforms,
    transitionMs: number,
  ): void {
    this.targetPreset = normalized;

    if (environmentUniformsEqual(this.currentUniforms, targetUniforms)) {
      // 可见参数没有变化：只更新目标（离散状态），取消进行中的过渡，不递增版本/通知。
      this.transition = null;
      this.currentUniforms = targetUniforms;
      return;
    }

    if (transitionMs === 0) {
      this.transition = null;
      this.currentUniforms = targetUniforms;
      this.version += 1;
      this.notify();
      return;
    }

    this.transition = {
      from: this.currentUniforms,
      to: targetUniforms,
      elapsedMs: 0,
      durationMs: transitionMs,
    };
  }

  private notify(): void {
    const snapshot = Array.from(this.listeners);
    for (const listener of snapshot) {
      if (!this.listeners.has(listener)) continue;
      try {
        listener(this.currentUniforms, this.version);
      } catch {
        // 订阅者异常被隔离，不影响控制器状态与其他订阅者。
      }
    }
  }
}
