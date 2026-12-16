/**
 * 环境预设校验与规范化（与 `specs/env.schema.json` 一致）。
 *
 * - 严格按 schema 校验，不静默 clamp / 取整 / 降级；
 * - 所有错误均为 `EngineError('INVALID_ARGUMENT')`，带 `details.path` 与 `hint`；
 * - 输入对象不会被修改；返回值深只读。
 */

import { EngineError } from '@ventogame/core';

import type {
  EnvironmentVec2,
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
import {
  BUILTIN_LIGHTING_PRESET_NAMES,
  DEFAULT_ENVIRONMENT_FOG,
  DEFAULT_ENVIRONMENT_LIGHTING_PRESET,
  DEFAULT_ENVIRONMENT_TIME,
  SEASONS,
  WEATHER_TYPES,
} from './presets';

const TIME_KEYS = ['hour', 'minute', 'day', 'season'] as const;
const WEATHER_KEYS = ['type', 'intensity', 'wind'] as const;
const WIND_KEYS = ['direction', 'speed'] as const;

const ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

function fail(path: string, message: string, hint: string, extra?: Record<string, unknown>): never {
  throw new EngineError('INVALID_ARGUMENT', `${path}: ${message}`, {
    details: { path, ...(extra ?? {}) },
    hint,
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertNoUnknownKeys(
  record: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
): void {
  for (const key of Object.keys(record)) {
    if (!(allowed as readonly string[]).includes(key)) {
      const keyPath = path.length === 0 ? key : `${path}.${key}`;
      fail(keyPath, `unknown field "${key}"`, `allowed fields: ${allowed.join(', ')}`, {
        key,
        allowed: [...allowed],
      });
    }
  }
}

function readIntegerInRange(
  value: unknown,
  path: string,
  min: number,
  max: number | undefined,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)) {
    fail(
      path,
      'must be an integer',
      max === undefined ? `provide an integer >= ${min}` : `provide an integer between ${min} and ${max}`,
    );
  }
  if (value < min || (max !== undefined && value > max)) {
    const range = max === undefined ? `>= ${min}` : `between ${min} and ${max}`;
    fail(path, `must be ${range} (got ${value})`, `provide an integer ${range}`, { value });
  }
  return value;
}

function readUnitInterval(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    fail(path, 'must be a finite number', 'provide a finite number between 0 and 1');
  }
  if (value < 0 || value > 1) {
    fail(path, `must be between 0 and 1 (got ${value})`, 'provide a number between 0 and 1', { value });
  }
  return value;
}

function normalizeTime(raw: unknown): NormalizedEnvironmentTime {
  const path = 'time';
  if (raw === undefined) return DEFAULT_ENVIRONMENT_TIME;
  if (!isRecord(raw)) {
    fail(path, 'must be an object', 'provide a time object { hour, minute, day, season } or omit it');
  }
  assertNoUnknownKeys(raw, TIME_KEYS, path);

  const hour =
    raw['hour'] === undefined ? DEFAULT_ENVIRONMENT_TIME.hour : readIntegerInRange(raw['hour'], 'time.hour', 0, 23);
  const minute =
    raw['minute'] === undefined
      ? DEFAULT_ENVIRONMENT_TIME.minute
      : readIntegerInRange(raw['minute'], 'time.minute', 0, 59);
  const day =
    raw['day'] === undefined ? DEFAULT_ENVIRONMENT_TIME.day : readIntegerInRange(raw['day'], 'time.day', 1, undefined);
  let season: Season = DEFAULT_ENVIRONMENT_TIME.season;
  if (raw['season'] !== undefined) {
    if (typeof raw['season'] !== 'string' || !(SEASONS as readonly string[]).includes(raw['season'])) {
      fail('time.season', `must be one of the seasons (got ${String(raw['season'])})`, `allowed seasons: ${SEASONS.join(', ')}`, {
        value: raw['season'],
        allowed: [...SEASONS],
      });
    }
    season = raw['season'] as Season;
  }
  return Object.freeze({ hour, minute, day, season });
}

function normalizeDirection(raw: unknown): EnvironmentVec2 {
  const path = 'weather.wind.direction';
  if (raw === undefined) return Object.freeze([1, 0] as [number, number]);
  if (!Array.isArray(raw)) {
    fail(path, 'must be an array of 2 numbers', 'provide a direction as [x, y]');
  }
  if (raw.length !== 2) {
    fail(path, `must have exactly 2 components (got ${raw.length})`, 'provide a direction as [x, y]');
  }
  const x = raw[0];
  const y = raw[1];
  if (typeof x !== 'number' || !Number.isFinite(x)) {
    fail(`${path}[0]`, 'must be a finite number', 'provide finite numbers for [x, y]');
  }
  if (typeof y !== 'number' || !Number.isFinite(y)) {
    fail(`${path}[1]`, 'must be a finite number', 'provide finite numbers for [x, y]');
  }
  const length = Math.hypot(x, y);
  if (length === 0) return Object.freeze([0, 0] as [number, number]);
  return Object.freeze([x / length, y / length] as [number, number]);
}

function normalizeWeather(raw: unknown): NormalizedEnvironmentWeather {
  const path = 'weather';
  if (raw === undefined) {
    return Object.freeze({
      type: 'clear' as WeatherType,
      intensity: 0,
      wind: Object.freeze({
        direction: Object.freeze([1, 0] as [number, number]),
        speed: 0,
      }),
    });
  }
  if (!isRecord(raw)) {
    fail(path, 'must be an object', 'provide a weather object { type, intensity, wind } or omit it');
  }
  assertNoUnknownKeys(raw, WEATHER_KEYS, path);

  let type: WeatherType = 'clear';
  if (raw['type'] !== undefined) {
    if (typeof raw['type'] !== 'string') {
      fail('weather.type', 'must be a string', `allowed weather types: ${WEATHER_TYPES.join(', ')}`);
    }
    if (!(WEATHER_TYPES as readonly string[]).includes(raw['type'])) {
      fail(
        'weather.type',
        `unsupported weather type "${raw['type']}"`,
        `allowed weather types: ${WEATHER_TYPES.join(', ')}; only built-in weather types are supported by the runtime controller`,
        { value: raw['type'], allowed: [...WEATHER_TYPES] },
      );
    }
    type = raw['type'] as WeatherType;
  }

  const intensity = raw['intensity'] === undefined ? 0 : readUnitInterval(raw['intensity'], 'weather.intensity');

  let wind: NormalizedEnvironmentWind;
  if (raw['wind'] === undefined) {
    wind = Object.freeze({
      direction: Object.freeze([1, 0] as [number, number]),
      speed: 0,
    });
  } else {
    const windRaw = raw['wind'];
    if (!isRecord(windRaw)) {
      fail('weather.wind', 'must be an object', 'provide a wind object { direction, speed }');
    }
    assertNoUnknownKeys(windRaw, WIND_KEYS, 'weather.wind');
    const direction = normalizeDirection(windRaw['direction']);
    let speed = 0;
    if (windRaw['speed'] !== undefined) {
      const value = windRaw['speed'];
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        fail('weather.wind.speed', 'must be a finite number', 'provide a finite number >= 0');
      }
      if (value < 0) {
        fail('weather.wind.speed', `must be >= 0 (got ${value})`, 'provide a finite number >= 0', { value });
      }
      speed = value;
    }
    wind = Object.freeze({ direction, speed });
  }

  return Object.freeze({ type, intensity, wind });
}

function normalizeLighting(raw: unknown): NormalizedEnvironmentLighting {
  const path = 'lighting';
  if (raw === undefined) {
    return Object.freeze({ preset: DEFAULT_ENVIRONMENT_LIGHTING_PRESET });
  }
  if (!isRecord(raw)) {
    fail(path, 'must be an object', 'provide a lighting object { preset } or omit it');
  }
  // schema: lighting additionalProperties: true → 未知字段忽略。
  let preset: LightingPresetName = DEFAULT_ENVIRONMENT_LIGHTING_PRESET;
  if (raw['preset'] !== undefined) {
    const value = raw['preset'];
    if (typeof value !== 'string') {
      fail(
        'lighting.preset',
        'must be a string',
        `allowed lighting presets: ${BUILTIN_LIGHTING_PRESET_NAMES.join(', ')}`,
      );
    }
    if (!(BUILTIN_LIGHTING_PRESET_NAMES as readonly string[]).includes(value)) {
      fail(
        'lighting.preset',
        `unsupported lighting preset "${value}"`,
        `allowed lighting presets: ${BUILTIN_LIGHTING_PRESET_NAMES.join(', ')}`,
        { value, allowed: [...BUILTIN_LIGHTING_PRESET_NAMES] },
      );
    }
    preset = value as LightingPresetName;
  }
  return Object.freeze({ preset });
}

function normalizeAtmosphere(raw: unknown): NormalizedEnvironmentAtmosphere {
  const path = 'atmosphere';
  if (raw === undefined) return Object.freeze({ fog: DEFAULT_ENVIRONMENT_FOG });
  if (!isRecord(raw)) {
    fail(path, 'must be an object', 'provide an atmosphere object { fog } or omit it');
  }
  // schema: atmosphere additionalProperties: true → 未知字段忽略。
  const fog = raw['fog'] === undefined ? DEFAULT_ENVIRONMENT_FOG : readUnitInterval(raw['fog'], 'atmosphere.fog');
  return Object.freeze({ fog });
}

/**
 * 校验并规范化环境预设（接受 `VentoEnv` 形状）。
 *
 * 默认值：`time = { hour: 12, minute: 0, day: 1, season: 'spring' }`，
 * `weather = { type: 'clear', intensity: 0, wind: { direction: [1, 0], speed: 0 } }`，
 * `lighting = { preset: 'auto' }`，`atmosphere = { fog: 0 }`。
 * 顶层未知字段丢弃；`time` / `weather` / `wind` 未知字段拒绝。
 */
export function normalizeEnvironmentPreset(raw: unknown): NormalizedEnvironmentPreset {
  if (!isRecord(raw)) {
    fail('preset', 'must be an object', 'provide a VentoEnv object with { version: 1, id }');
  }

  if (raw['version'] === undefined) {
    fail('version', 'missing required field', 'provide version: 1');
  }
  const version = raw['version'];
  if (typeof version !== 'number' || !Number.isFinite(version) || !Number.isInteger(version) || version < 1) {
    fail('version', 'must be a positive integer', 'provide version: 1 (only version 1 is supported)');
  }
  if (version !== 1) {
    fail(
      'version',
      `unsupported environment preset version ${version}`,
      'only version 1 is supported; migrate the preset to version 1',
      { value: version, supported: [1] },
    );
  }

  if (raw['id'] === undefined) {
    fail('id', 'missing required field', 'provide a non-empty id matching /^[a-z0-9][a-z0-9-]*$/');
  }
  if (typeof raw['id'] !== 'string') {
    fail('id', 'must be a string', 'provide a non-empty id matching /^[a-z0-9][a-z0-9-]*$/');
  }
  const id = raw['id'];
  if (!ID_PATTERN.test(id)) {
    fail(
      'id',
      `must match /^[a-z0-9][a-z0-9-]*$/ (got "${id}")`,
      'use lowercase letters, digits and hyphens; the first character must be a lowercase letter or digit',
      { value: id },
    );
  }

  let name: string | undefined;
  if (raw['name'] !== undefined) {
    const value = raw['name'];
    if (typeof value !== 'string') {
      fail('name', 'must be a string', 'provide a non-empty display name or omit name');
    }
    if (value.length === 0) {
      fail('name', 'must be a non-empty string', 'provide a non-empty display name or omit name');
    }
    name = value;
  }

  const time = normalizeTime(raw['time']);
  const weather = normalizeWeather(raw['weather']);
  const lighting = normalizeLighting(raw['lighting']);
  const atmosphere = normalizeAtmosphere(raw['atmosphere']);

  // 顶层未知字段（schema additionalProperties: true）忽略且不进入规范化结果。
  const preset: NormalizedEnvironmentPreset =
    name === undefined
      ? { version: 1, id, time, weather, lighting, atmosphere }
      : { version: 1, id, name, time, weather, lighting, atmosphere };
  return Object.freeze(preset);
}

