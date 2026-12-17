/**
 * `EnvironmentTimeline`：确定性环境时间推进与天气/光照/氛围事件调度。
 *
 * - 时间完全由调用方传入的 `tick(deltaMs)` 驱动，不读系统时钟、无定时器、无随机数；
 * - 只维护标量时间与事件计划，不持有/不遍历任何场景物体；
 * - 内部以浮点游戏分钟累计避免逐帧取整漂移；`EnvironmentController` 只接受整数
 *   `hour` / `minute`，因此仅在整数分钟（或 day）变化时调用一次 `controller.setTime`；
 * - 事件按 `(oldTotalMinutes, newTotalMinutes]` 区间扫描，按绝对时间与计划下标顺序触发，
 *   每次触发对目标预设做一次局部合并后调用 `controller.setPreset`（保持原子过渡）；
 * - 整数分钟推进使用 `controller.mergeTime`，只更新目标时间/过渡目标，不重置事件过渡进度。
 */

import { EngineError, isEngineError } from '@ventogame/core';

import { EnvironmentController } from './controller';
import { BUILTIN_LIGHTING_PRESET_NAMES } from './presets';
import { normalizeEnvironmentPreset } from './validate';
import type {
  EnvironmentWeather,
  LightingPresetName,
  NormalizedEnvironmentPreset,
  NormalizedEnvironmentTime,
  NormalizedEnvironmentWeather,
} from './types';

/** 默认一整天对应的真实毫秒数：2 分钟（1 游戏分钟 ≈ 83.33 ms，适合演示与整数分钟粒度）。 */
export const DEFAULT_ENVIRONMENT_DAY_DURATION_MS = 120_000;

/** 单次 `tick` 允许跨越的最大天数（超过抛 `INVALID_ARGUMENT`，且不修改任何状态）。 */
export const ENVIRONMENT_TIMELINE_MAX_DAYS_PER_TICK = 366;

/** 单次 `tick` 允许触发的最大事件次数（超过抛 `INVALID_ARGUMENT`，且不修改任何状态）。 */
export const ENVIRONMENT_TIMELINE_MAX_EVENTS_PER_TICK = 1000;

const MINUTES_PER_DAY = 1440;
const MINUTES_PER_HOUR = 60;
const EVENT_KEYS = ['id', 'atTimeOfDay', 'action', 'repeat', 'transitionMs'] as const;
const ACTION_KEYS = ['weather', 'lighting', 'atmosphere'] as const;
const WEATHER_KEYS = ['type', 'intensity', 'wind'] as const;
const WIND_KEYS = ['direction', 'speed'] as const;

/** 事件重复语义：`daily` 每天同一时间触发；`once` 只在首次经过时触发一次。 */
export type EnvironmentTimelineRepeat = 'daily' | 'once';

/** 事件触发时对当前目标预设做的局部修改（至少提供一个字段）。 */
export interface EnvironmentTimelineAction {
  /** 局部天气修改；`wind` 内部同样按字段合并，省略字段保留当前目标值。 */
  readonly weather?: EnvironmentWeather;
  /** 目标光照预设。 */
  readonly lighting?: LightingPresetName;
  /** 目标氛围雾浓度（0..1）。 */
  readonly atmosphere?: number;
}

/** 时间线调度事件（按游戏内 `atTimeOfDay` 触发）。 */
export interface EnvironmentTimelineEvent {
  /** 事件唯一非空 id。 */
  readonly id: string;
  /** 触发时刻，位于 `[0, 1)`（0 = 00:00，0.5 = 12:00；1 等价于次日 0，故拒绝）。 */
  readonly atTimeOfDay: number;
  readonly action: EnvironmentTimelineAction;
  /** 默认 `daily`。 */
  readonly repeat?: EnvironmentTimelineRepeat;
  /** 触发时传给 `controller.setPreset` 的过渡时长（毫秒，有限非负）；默认 0（立即）。 */
  readonly transitionMs?: number;
}

export interface EnvironmentTimelineOptions {
  readonly controller: EnvironmentController;
  /** 一整天对应的真实毫秒数；有限且 > 0；默认 `DEFAULT_ENVIRONMENT_DAY_DURATION_MS`（120000）。 */
  readonly dayDurationMs?: number;
  /** 事件调度表；id 必须唯一，事件在构造时完整校验。 */
  readonly schedule?: readonly EnvironmentTimelineEvent[];
}

export interface EnvironmentTimelineTickResult {
  /** 内部浮点 `timeOfDay`，位于 `[0, 1)`；可领先于控制器整数分钟目标值。 */
  readonly timeOfDay: number;
  /** 内部时间向下取整后的整点小时（0..23），同时是最近一次同步给控制器的小时。 */
  readonly hour: number;
  /** 内部时间向下取整后的分钟（0..59），同时是最近一次同步给控制器的分钟。 */
  readonly minute: number;
  /** 从 1 开始的游戏日（`(day - 1) * 1440 + hour * 60 + minute`）。 */
  readonly day: number;
  /** 自第 1 天 00:00 起累计的浮点游戏分钟。 */
  readonly totalMinutes: number;
  /** 未暂停状态下累计推进的模拟时钟毫秒（不含暂停期间）。 */
  readonly elapsedMs: number;
  /** 整数 day/hour/minute 是否变化（对应是否调用 `controller.setTime`）。 */
  readonly timeChanged: boolean;
  /** 本次 tick 触发的事件 id 列表（按触发顺序，daily 跨多天可重复出现）。 */
  readonly events: readonly string[];
  /** `timeChanged || events.length > 0`。 */
  readonly changed: boolean;
  /** 本次 tick 结束后的 `controller.uniformVersion`。 */
  readonly uniformVersion: number;
}

interface NormalizedTimelineEvent {
  readonly id: string;
  readonly atTimeOfDay: number;
  readonly action: EnvironmentTimelineAction;
  readonly repeat: EnvironmentTimelineRepeat;
  readonly transitionMs: number;
}

interface ScheduleEntry {
  readonly event: NormalizedTimelineEvent;
  readonly offsetMinutes: number;
  readonly index: number;
}

interface ClockFields {
  readonly dayIndex: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly minuteOfDay: number;
  readonly timeOfDay: number;
}

interface DuePlan {
  readonly entry: ScheduleEntry;
  readonly kMin: number;
  readonly kMax: number;
  readonly count: number;
}

interface DueTrigger {
  readonly time: number;
  readonly index: number;
  readonly event: NormalizedTimelineEvent;
}

interface PendingEvent {
  readonly event: NormalizedTimelineEvent;
  readonly preset: NormalizedEnvironmentPreset;
}

const EMPTY_EVENTS: readonly string[] = Object.freeze([]);

function fail(path: string, message: string, hint: string, extra?: Record<string, unknown>): never {
  throw new EngineError('INVALID_ARGUMENT', `${path}: ${message}`, {
    details: { path, ...(extra ?? {}) },
    hint,
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertAllowedKeys(
  record: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) {
      const keyPath = path.length === 0 ? key : `${path}.${key}`;
      fail(keyPath, `unknown field "${key}"`, `allowed fields: ${allowed.join(', ')}`, {
        key,
        allowed: [...allowed],
      });
    }
  }
}

function readDayDurationMs(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    fail(path, 'must be a finite number > 0', 'provide dayDurationMs as a finite number greater than 0');
  }
  if (value <= 0) {
    fail(path, `must be > 0 (got ${value})`, 'provide dayDurationMs as a finite number greater than 0', {
      value,
    });
  }
  return value;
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

function prefixActionError(error: unknown, actionPath: string): never {
  if (isEngineError(error) && error.code === 'INVALID_ARGUMENT') {
    const rawPath = error.details?.['path'];
    const innerPath = typeof rawPath === 'string' ? rawPath : '';
    const fullPath = innerPath.length > 0 ? `${actionPath}.${innerPath}` : actionPath;
    const innerPrefix = innerPath.length > 0 ? `${innerPath}: ` : '';
    const message = innerPrefix.length > 0 && error.message.startsWith(innerPrefix)
      ? `${fullPath}: ${error.message.slice(innerPrefix.length)}`
      : `${fullPath}: ${error.message}`;
    throw new EngineError('INVALID_ARGUMENT', message, {
      cause: error,
      details: { ...(error.details ?? {}), path: fullPath },
      hint: error.hint ?? 'check the event action fields',
    });
  }
  throw error;
}

/**
 * 将局部天气补丁合并到「按预设规范化形状」的当前天气上（保留未指定字段；
 * `wind` 内部同样按字段合并）。仅用于生成校验候选，不修改输入。
 */
function mergeWeatherCandidate(
  current: NormalizedEnvironmentWeather,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = {
    type: patch['type'] === undefined ? current.type : patch['type'],
    intensity: patch['intensity'] === undefined ? current.intensity : patch['intensity'],
  };
  const rawWind = patch['wind'];
  if (rawWind === undefined) {
    merged['wind'] = current.wind;
  } else if (isRecord(rawWind)) {
    const mergedWind: Record<string, unknown> = {
      direction: rawWind['direction'] === undefined ? current.wind.direction : rawWind['direction'],
      speed: rawWind['speed'] === undefined ? current.wind.speed : rawWind['speed'],
    };
    merged['wind'] = mergedWind;
  } else {
    merged['wind'] = rawWind;
  }
  return merged;
}

function validateAction(
  rawAction: unknown,
  path: string,
  basePreset: NormalizedEnvironmentPreset,
): EnvironmentTimelineAction {
  if (!isRecord(rawAction)) {
    fail(path, 'must be an object', 'provide { weather?, lighting?, atmosphere? }');
  }
  assertAllowedKeys(rawAction, ACTION_KEYS, path);

  const hasWeather = rawAction['weather'] !== undefined;
  const hasLighting = rawAction['lighting'] !== undefined;
  const hasAtmosphere = rawAction['atmosphere'] !== undefined;
  if (!hasWeather && !hasLighting && !hasAtmosphere) {
    fail(
      path,
      'must define at least one of weather, lighting, atmosphere',
      'provide a non-empty action such as { weather: { type: "rain" } } or { lighting: "night-blue" }',
    );
  }

  const candidateWeather: unknown = hasWeather
    ? validateWeatherPatch(rawAction['weather'], `${path}.weather`, basePreset.weather)
    : basePreset.weather;

  let lightingPreset: LightingPresetName = basePreset.lighting.preset;
  if (hasLighting) {
    const rawLighting = rawAction['lighting'];
    if (typeof rawLighting !== 'string') {
      fail(
        `${path}.lighting`,
        'must be a string',
        `allowed lighting presets: ${BUILTIN_LIGHTING_PRESET_NAMES.join(', ')}`,
      );
    }
    if (!(BUILTIN_LIGHTING_PRESET_NAMES as readonly string[]).includes(rawLighting)) {
      fail(
        `${path}.lighting`,
        `unsupported lighting preset "${rawLighting}"`,
        `allowed lighting presets: ${BUILTIN_LIGHTING_PRESET_NAMES.join(', ')}`,
        { value: rawLighting, allowed: [...BUILTIN_LIGHTING_PRESET_NAMES] },
      );
    }
    lightingPreset = rawLighting as LightingPresetName;
  }

  let fog = basePreset.atmosphere.fog;
  if (hasAtmosphere) {
    const rawFog = rawAction['atmosphere'];
    if (typeof rawFog !== 'number' || !Number.isFinite(rawFog) || rawFog < 0 || rawFog > 1) {
      fail(
        `${path}.atmosphere`,
        'must be a finite number between 0 and 1',
        'provide atmosphere as a number between 0 and 1',
        { value: rawFog },
      );
    }
    fog = rawFog;
  }

  const candidateInput: Record<string, unknown> = {
    version: 1,
    id: basePreset.id,
    time: basePreset.time,
    weather: candidateWeather,
    lighting: { preset: lightingPreset },
    atmosphere: { fog },
  };
  if (basePreset.name !== undefined) candidateInput['name'] = basePreset.name;

  let candidate: NormalizedEnvironmentPreset;
  try {
    candidate = normalizeEnvironmentPreset(candidateInput);
  } catch (error) {
    prefixActionError(error, path);
  }

  const action: {
    weather?: EnvironmentWeather;
    lighting?: LightingPresetName;
    atmosphere?: number;
  } = {};

  if (hasWeather) {
    const rawWeather = rawAction['weather'] as Record<string, unknown>;
    const weather: {
      type?: string;
      intensity?: number;
      wind?: { direction?: readonly number[]; speed?: number };
    } = {};
    if (rawWeather['type'] !== undefined) weather.type = candidate.weather.type;
    if (rawWeather['intensity'] !== undefined) weather.intensity = candidate.weather.intensity;
    if (rawWeather['wind'] !== undefined) {
      const rawWind = rawWeather['wind'] as Record<string, unknown>;
      const wind: { direction?: readonly number[]; speed?: number } = {};
      if (rawWind['direction'] !== undefined) {
        wind.direction = Object.freeze([...candidate.weather.wind.direction]);
      }
      if (rawWind['speed'] !== undefined) wind.speed = candidate.weather.wind.speed;
      weather.wind = Object.freeze(wind);
    }
    action.weather = Object.freeze(weather);
  }
  if (hasLighting) action.lighting = candidate.lighting.preset;
  if (hasAtmosphere) action.atmosphere = candidate.atmosphere.fog;

  return Object.freeze(action);
}

function validateWeatherPatch(
  rawWeather: unknown,
  path: string,
  current: NormalizedEnvironmentWeather,
): Record<string, unknown> {
  if (!isRecord(rawWeather)) {
    fail(path, 'must be an object', 'provide a partial weather object { type?, intensity?, wind? }');
  }
  assertAllowedKeys(rawWeather, WEATHER_KEYS, path);
  if (Object.keys(rawWeather).length === 0) {
    fail(path, 'must define at least one of type, intensity, wind', 'omit weather or provide at least one field');
  }
  if (rawWeather['wind'] !== undefined) {
    const rawWind = rawWeather['wind'];
    if (!isRecord(rawWind)) {
      fail(
        `${path}.wind`,
        'must be an object',
        'provide a partial wind object { direction?, speed? }',
      );
    }
    assertAllowedKeys(rawWind, WIND_KEYS, `${path}.wind`);
    if (Object.keys(rawWind).length === 0) {
      fail(
        `${path}.wind`,
        'must define at least one of direction, speed',
        'omit wind or provide direction and/or speed',
      );
    }
  }
  return mergeWeatherCandidate(current, rawWeather);
}

function validateSchedule(
  raw: unknown,
  basePreset: NormalizedEnvironmentPreset,
): ScheduleEntry[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    fail(
      'options.schedule',
      'must be an array of event objects',
      'pass schedule: [{ id, atTimeOfDay, action, repeat?, transitionMs? }]',
    );
  }
  const entries: ScheduleEntry[] = [];
  const seenIds = new Set<string>();
  for (let index = 0; index < raw.length; index += 1) {
    const path = `options.schedule[${index}]`;
    const item: unknown = raw[index];
    if (!isRecord(item)) {
      fail(path, 'must be an object', 'provide an event object { id, atTimeOfDay, action, repeat?, transitionMs? }');
    }
    assertAllowedKeys(item, EVENT_KEYS, path);

    const rawId = item['id'];
    if (rawId === undefined) {
      fail(`${path}.id`, 'missing required field', 'provide a non-empty string event id');
    }
    if (typeof rawId !== 'string') {
      fail(`${path}.id`, 'must be a string', 'provide a non-empty string event id');
    }
    if (rawId.length === 0) {
      fail(`${path}.id`, 'must be a non-empty string', 'provide a non-empty string event id');
    }
    if (seenIds.has(rawId)) {
      fail(`${path}.id`, `duplicate event id "${rawId}"`, 'event ids must be unique within schedule', {
        id: rawId,
      });
    }
    seenIds.add(rawId);

    const atTimeOfDay = item['atTimeOfDay'];
    if (atTimeOfDay === undefined) {
      fail(
        `${path}.atTimeOfDay`,
        'missing required field',
        'provide atTimeOfDay in [0, 1) (0 = 00:00, 0.5 = 12:00)',
      );
    }
    if (typeof atTimeOfDay !== 'number' || !Number.isFinite(atTimeOfDay)) {
      fail(
        `${path}.atTimeOfDay`,
        'must be a finite number in [0, 1)',
        'provide atTimeOfDay in [0, 1) (0 = 00:00, 0.5 = 12:00)',
        { value: atTimeOfDay },
      );
    }
    if (atTimeOfDay < 0 || atTimeOfDay >= 1) {
      fail(
        `${path}.atTimeOfDay`,
        `must be in [0, 1) (got ${atTimeOfDay})`,
        'use a value from 0 (00:00) up to but not including 1 (1 is equivalent to 0)',
        { value: atTimeOfDay },
      );
    }

    let repeat: EnvironmentTimelineRepeat = 'daily';
    if (item['repeat'] !== undefined) {
      const rawRepeat = item['repeat'];
      if (rawRepeat !== 'daily' && rawRepeat !== 'once') {
        fail(
          `${path}.repeat`,
          `must be "daily" or "once" (got ${String(rawRepeat)})`,
          'use repeat: "daily" or "once" (default "daily")',
          { value: rawRepeat, allowed: ['daily', 'once'] },
        );
      }
      repeat = rawRepeat;
    }

    let transitionMs = 0;
    if (item['transitionMs'] !== undefined) {
      transitionMs = readTransitionMs(item['transitionMs'], `${path}.transitionMs`);
    }

    const action = validateAction(item['action'], `${path}.action`, basePreset);
    const event: NormalizedTimelineEvent = Object.freeze({
      id: rawId,
      atTimeOfDay,
      action,
      repeat,
      transitionMs,
    });
    entries.push(
      Object.freeze({
        event,
        offsetMinutes: atTimeOfDay * MINUTES_PER_DAY,
        index,
      }),
    );
  }
  return entries;
}

function deriveClock(totalMinutes: number): ClockFields {
  let dayIndex = Math.floor(totalMinutes / MINUTES_PER_DAY);
  let minuteOfDay = totalMinutes - dayIndex * MINUTES_PER_DAY;
  if (minuteOfDay < 0) {
    dayIndex -= 1;
    minuteOfDay = totalMinutes - dayIndex * MINUTES_PER_DAY;
  } else if (minuteOfDay >= MINUTES_PER_DAY) {
    dayIndex += 1;
    minuteOfDay = totalMinutes - dayIndex * MINUTES_PER_DAY;
  }
  const wholeMinute = Math.floor(minuteOfDay);
  const hour = Math.floor(wholeMinute / MINUTES_PER_HOUR);
  const minute = wholeMinute - hour * MINUTES_PER_HOUR;
  const rawTimeOfDay = minuteOfDay / MINUTES_PER_DAY;
  const timeOfDay = rawTimeOfDay >= 1 ? 1 - Number.EPSILON : rawTimeOfDay;
  return {
    dayIndex,
    day: dayIndex + 1,
    hour,
    minute,
    minuteOfDay,
    timeOfDay,
  };
}

function withTime(
  preset: NormalizedEnvironmentPreset,
  clock: ClockFields,
): NormalizedEnvironmentPreset {
  const time: NormalizedEnvironmentTime = {
    hour: clock.hour,
    minute: clock.minute,
    day: clock.day,
    season: preset.time.season,
  };
  const raw: Record<string, unknown> = {
    version: 1,
    id: preset.id,
    time,
    weather: preset.weather,
    lighting: preset.lighting,
    atmosphere: preset.atmosphere,
  };
  if (preset.name !== undefined) raw['name'] = preset.name;
  return normalizeEnvironmentPreset(raw);
}

function mergeWeatherRuntime(
  current: NormalizedEnvironmentWeather,
  patch: EnvironmentWeather,
): Record<string, unknown> {
  const merged: Record<string, unknown> = {
    type: patch.type === undefined ? current.type : patch.type,
    intensity: patch.intensity === undefined ? current.intensity : patch.intensity,
  };
  if (patch.wind === undefined) {
    merged['wind'] = current.wind;
  } else {
    merged['wind'] = {
      direction: patch.wind.direction === undefined ? current.wind.direction : patch.wind.direction,
      speed: patch.wind.speed === undefined ? current.wind.speed : patch.wind.speed,
    };
  }
  return merged;
}

function applyAction(
  base: NormalizedEnvironmentPreset,
  action: EnvironmentTimelineAction,
): NormalizedEnvironmentPreset {
  const raw: Record<string, unknown> = {
    version: 1,
    id: base.id,
    time: base.time,
    weather:
      action.weather === undefined
        ? base.weather
        : mergeWeatherRuntime(base.weather, action.weather),
    lighting: action.lighting === undefined ? base.lighting : { preset: action.lighting },
    atmosphere: action.atmosphere === undefined ? base.atmosphere : { fog: action.atmosphere },
  };
  if (base.name !== undefined) raw['name'] = base.name;
  return normalizeEnvironmentPreset(raw);
}

/**
 * 环境时间线：驱动单个 `EnvironmentController` 的确定性时间推进与事件调度。
 *
 * 只读 getter 反映内部累计时间；控制器目标时间在整数分钟边界同步（见 README）。
 */
export class EnvironmentTimeline {
  private readonly controllerRef: EnvironmentController;
  private readonly entries: readonly ScheduleEntry[];
  private readonly canonicalSchedule: readonly EnvironmentTimelineEvent[];
  private readonly firedOnceIds = new Set<string>();
  private readonly firedOnceOrder: string[] = [];
  private dayDurationMsValue: number;
  private totalMinutesValue: number;
  private elapsedMsValue = 0;
  private pausedValue = false;

  constructor(options: EnvironmentTimelineOptions) {
    if (!isRecord(options)) {
      fail('options', 'must be an object', 'pass { controller, dayDurationMs?, schedule? }');
    }
    const controller: unknown = options.controller;
    if (!(controller instanceof EnvironmentController)) {
      fail(
        'options.controller',
        'must be an EnvironmentController instance',
        'pass an EnvironmentController from @ventogame/environment',
      );
    }
    let dayDurationMs = DEFAULT_ENVIRONMENT_DAY_DURATION_MS;
    if (options.dayDurationMs !== undefined) {
      dayDurationMs = readDayDurationMs(options.dayDurationMs, 'options.dayDurationMs');
    }
    const entries = validateSchedule(options.schedule, controller.preset);
    this.controllerRef = controller;
    this.dayDurationMsValue = dayDurationMs;
    this.entries = entries;
    this.canonicalSchedule = Object.freeze(entries.map((entry) => entry.event));
    const time = controller.preset.time;
    this.totalMinutesValue = (time.day - 1) * MINUTES_PER_DAY + time.hour * MINUTES_PER_HOUR + time.minute;
  }

  /** 被驱动的控制器。 */
  get controller(): EnvironmentController {
    return this.controllerRef;
  }

  /** 一整天对应的真实毫秒数。 */
  get dayDurationMs(): number {
    return this.dayDurationMsValue;
  }

  /** 规范化且深只读的事件调度表（默认值已填充：`repeat: 'daily'`、`transitionMs: 0`）。 */
  get schedule(): readonly EnvironmentTimelineEvent[] {
    return this.canonicalSchedule;
  }

  /** 是否处于暂停状态。 */
  get paused(): boolean {
    return this.pausedValue;
  }

  /** 是否处于暂停状态（与 `paused` 等价）。 */
  isPaused(): boolean {
    return this.pausedValue;
  }

  /** 内部浮点时间对应的 `timeOfDay`，位于 `[0, 1)`。 */
  get timeOfDay(): number {
    return deriveClock(this.totalMinutesValue).timeOfDay;
  }

  /** 自第 1 天 00:00 起累计的浮点游戏分钟。 */
  get totalMinutes(): number {
    return this.totalMinutesValue;
  }

  /** 未暂停状态下累计推进的模拟时钟毫秒。 */
  get elapsedMs(): number {
    return this.elapsedMsValue;
  }

  /** 当前游戏日（从 1 开始，向下取整）。 */
  get day(): number {
    return deriveClock(this.totalMinutesValue).day;
  }

  /** 当前整数小时（0..23，向下取整）。 */
  get hour(): number {
    return deriveClock(this.totalMinutesValue).hour;
  }

  /** 当前整数分钟（0..59，向下取整）。 */
  get minute(): number {
    return deriveClock(this.totalMinutesValue).minute;
  }

  /** 已触发过的 `once` 事件 id（按触发顺序返回冻结副本）。 */
  get firedOnceEventIds(): readonly string[] {
    return Object.freeze([...this.firedOnceOrder]);
  }

  /** 暂停时间推进与事件触发；幂等。 */
  pause(): void {
    this.pausedValue = true;
  }

  /** 恢复时间推进；幂等。 */
  resume(): void {
    this.pausedValue = false;
  }

  /**
   * 修改一整天对应的真实毫秒数（有限且 > 0）；保持当前 `totalMinutes` / `elapsedMs` 不变。
   * 非法输入抛 `INVALID_ARGUMENT` 且不改变状态。
   */
  setDayDurationMs(ms: number): void {
    this.dayDurationMsValue = readDayDurationMs(ms, 'dayDurationMs');
  }

  /**
   * 推进时间并触发期间经过的事件。
   *
   * - `deltaMs` 必须有限且非负，否则 `INVALID_ARGUMENT`；
   * - `deltaMs === 0` 或暂停时立即返回 no-op（`changed: false`，不触碰控制器）；
   * - 单次推进跨越 > 366 天或触发 > 1000 个事件时抛 `INVALID_ARGUMENT`，且不修改任何状态；
   * - 整数 day/hour/minute 变化时调用一次 `controller.mergeTime(...)`，不截断进行中的事件过渡；
   * - 事件按时间顺序对目标预设做局部合并并调用 `controller.setPreset(..., { transitionMs })`。
   */
  tick(deltaMs: number): EnvironmentTimelineTickResult {
    if (typeof deltaMs !== 'number' || !Number.isFinite(deltaMs) || deltaMs < 0) {
      fail(
        'deltaMs',
        'must be a finite non-negative number',
        'pass deltaMs >= 0 (finite); time is driven by the caller, not the wall clock',
        { value: deltaMs },
      );
    }
    const oldClock = deriveClock(this.totalMinutesValue);
    if (deltaMs === 0 || this.pausedValue) {
      return this.buildResult(oldClock, false, EMPTY_EVENTS);
    }

    const deltaMinutes = deltaMs * (MINUTES_PER_DAY / this.dayDurationMsValue);
    const nextTotalMinutes = this.totalMinutesValue + deltaMinutes;
    const nextElapsedMs = this.elapsedMsValue + deltaMs;
    if (!Number.isFinite(nextTotalMinutes) || !Number.isFinite(nextElapsedMs)) {
      fail(
        'deltaMs',
        'is too large to advance the timeline (numeric overflow)',
        'advance in smaller steps or increase dayDurationMs',
      );
    }
    const newClock = deriveClock(nextTotalMinutes);
    const spannedDays = newClock.dayIndex - oldClock.dayIndex;
    if (spannedDays > ENVIRONMENT_TIMELINE_MAX_DAYS_PER_TICK) {
      fail(
        'deltaMs',
        `crosses ${spannedDays} days in one tick (max ${ENVIRONMENT_TIMELINE_MAX_DAYS_PER_TICK})`,
        'advance in smaller steps or increase dayDurationMs',
        { days: spannedDays, maxDays: ENVIRONMENT_TIMELINE_MAX_DAYS_PER_TICK },
      );
    }

    const timeChanged =
      newClock.day !== oldClock.day ||
      newClock.hour !== oldClock.hour ||
      newClock.minute !== oldClock.minute;

    const triggers = this.collectDueTriggers(this.totalMinutesValue, nextTotalMinutes);

    const basePreset = timeChanged
      ? withTime(this.controllerRef.preset, newClock)
      : this.controllerRef.preset;
    const pending: PendingEvent[] = [];
    let candidate = basePreset;
    for (const trigger of triggers) {
      candidate = applyAction(candidate, trigger.event.action);
      pending.push({ event: trigger.event, preset: candidate });
    }

    if (timeChanged) {
      this.controllerRef.mergeTime({
        hour: newClock.hour,
        minute: newClock.minute,
        day: newClock.day,
      });
    }
    for (const item of pending) {
      this.controllerRef.setPreset(item.preset, { transitionMs: item.event.transitionMs });
    }

    this.totalMinutesValue = nextTotalMinutes;
    this.elapsedMsValue = nextElapsedMs;

    const firedIds: string[] = [];
    for (const trigger of triggers) {
      firedIds.push(trigger.event.id);
      if (trigger.event.repeat === 'once') {
        this.firedOnceIds.add(trigger.event.id);
        this.firedOnceOrder.push(trigger.event.id);
      }
    }

    return this.buildResult(newClock, timeChanged, Object.freeze(firedIds));
  }

  private collectDueTriggers(oldTotalMinutes: number, newTotalMinutes: number): DueTrigger[] {
    const plans: DuePlan[] = [];
    let totalCount = 0;
    for (const entry of this.entries) {
      const offset = entry.offsetMinutes;
      const kMin = Math.floor((oldTotalMinutes - offset) / MINUTES_PER_DAY) + 1;
      const kMax = Math.floor((newTotalMinutes - offset) / MINUTES_PER_DAY);
      if (kMax < kMin) continue;
      if (entry.event.repeat === 'once' && this.firedOnceIds.has(entry.event.id)) continue;
      const count = entry.event.repeat === 'once' ? 1 : kMax - kMin + 1;
      totalCount += count;
      if (totalCount > ENVIRONMENT_TIMELINE_MAX_EVENTS_PER_TICK) {
        fail(
          'deltaMs',
          `would fire more than ${ENVIRONMENT_TIMELINE_MAX_EVENTS_PER_TICK} events in one tick`,
          'advance in smaller steps or reduce schedule size / dayDurationMs',
          { maxEvents: ENVIRONMENT_TIMELINE_MAX_EVENTS_PER_TICK },
        );
      }
      plans.push({ entry, kMin, kMax, count });
    }

    const triggers: DueTrigger[] = [];
    for (const plan of plans) {
      const lastK = plan.entry.event.repeat === 'once' ? plan.kMin : plan.kMax;
      for (let k = plan.kMin; k <= lastK; k += 1) {
        triggers.push({
          time: k * MINUTES_PER_DAY + plan.entry.offsetMinutes,
          index: plan.entry.index,
          event: plan.entry.event,
        });
      }
    }
    triggers.sort((a, b) => (a.time === b.time ? a.index - b.index : a.time - b.time));
    return triggers;
  }

  private buildResult(
    clock: ClockFields,
    timeChanged: boolean,
    events: readonly string[],
  ): EnvironmentTimelineTickResult {
    return Object.freeze({
      timeOfDay: clock.timeOfDay,
      hour: clock.hour,
      minute: clock.minute,
      day: clock.day,
      totalMinutes: this.totalMinutesValue,
      elapsedMs: this.elapsedMsValue,
      timeChanged,
      events,
      changed: timeChanged || events.length > 0,
      uniformVersion: this.controllerRef.uniformVersion,
    });
  }
}
