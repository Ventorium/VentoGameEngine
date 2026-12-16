/**
 * 校验与通用工具。
 *
 * 所有数据定义/输入校验失败均抛 `EngineError('INVALID_ARGUMENT')`，
 * 带 `details.path` 与可操作的 `hint`。
 */

import { EngineError } from '@ventogame/core';

import type { CharacterStats, EquipmentSlot, StatModifiers } from './types';
import { EQUIPMENT_SLOTS } from './types';

export const ID_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;
export const MAX_STAT = 9_999_999;
export const MAX_ITEMS_QUANTITY = 9_999;

export function fail(path: string, message: string, hint: string, extra?: Record<string, unknown>): never {
  throw new EngineError('INVALID_ARGUMENT', `${path}: ${message}`, {
    details: { path, ...(extra ?? {}) },
    hint,
  });
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function assertNoUnknownKeys(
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

export function readString(
  value: unknown,
  path: string,
  options: { readonly allowEmpty?: boolean; readonly maxLength?: number } = {},
): string {
  if (typeof value !== 'string') {
    fail(path, 'must be a string', 'provide a string');
  }
  if (options.allowEmpty !== true && value.length === 0) {
    fail(path, 'must not be empty', 'provide a non-empty string');
  }
  const maxLength = options.maxLength ?? 4096;
  if (value.length > maxLength) {
    fail(path, `must be at most ${maxLength} characters`, `shorten the string to <= ${maxLength} characters`);
  }
  return value;
}

export function readId(value: unknown, path: string): string {
  if (typeof value !== 'string') {
    fail(path, 'must be a string id', 'provide a lowercase id matching [a-z0-9][a-z0-9_-]*');
  }
  if (!ID_PATTERN.test(value)) {
    fail(
      path,
      `invalid id "${value}"`,
      'use lowercase letters, digits, "-" or "_", starting with a letter or digit',
    );
  }
  return value;
}

export function readKey(value: unknown, path: string): string {
  if (typeof value !== 'string') {
    fail(path, 'must be a string key', 'provide a non-empty string key');
  }
  if (value.length === 0 || value.length > 128) {
    fail(path, 'must be 1..128 characters', 'provide a non-empty key of at most 128 characters');
  }
  return value;
}

export function readInteger(value: unknown, path: string, min: number, max?: number): number {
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

export function readFiniteNumber(
  value: unknown,
  path: string,
  options: { readonly min?: number; readonly max?: number; readonly exclusiveMin?: boolean } = {},
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    fail(path, 'must be a finite number', 'provide a finite number');
  }
  if (options.min !== undefined) {
    if (options.exclusiveMin === true ? value <= options.min : value < options.min) {
      const op = options.exclusiveMin === true ? '>' : '>=';
      fail(path, `must be ${op} ${options.min} (got ${value})`, `provide a number ${op} ${options.min}`, { value });
    }
  }
  if (options.max !== undefined && value > options.max) {
    fail(path, `must be <= ${options.max} (got ${value})`, `provide a number <= ${options.max}`, { value });
  }
  return value;
}

export function readBoolean(value: unknown, path: string): boolean {
  if (typeof value !== 'boolean') {
    fail(path, 'must be a boolean', 'provide true or false');
  }
  return value;
}

export function readStringArray(
  value: unknown,
  path: string,
  options: { readonly nonEmpty?: boolean; readonly unique?: boolean } = {},
): string[] {
  if (!Array.isArray(value)) {
    fail(path, 'must be an array of strings', 'provide an array of strings');
  }
  if (options.nonEmpty === true && value.length === 0) {
    fail(path, 'must not be empty', 'provide at least one entry');
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < value.length; i += 1) {
    const item = readString(value[i], `${path}[${i}]`);
    if (options.unique === true) {
      if (seen.has(item)) {
        fail(`${path}[${i}]`, `duplicate value "${item}"`, 'remove duplicate entries');
      }
      seen.add(item);
    }
    out.push(item);
  }
  return out;
}

export function readEquipmentSlot(value: unknown, path: string): EquipmentSlot {
  if (typeof value !== 'string' || !(EQUIPMENT_SLOTS as readonly string[]).includes(value)) {
    fail(
      path,
      `invalid equipment slot "${String(value)}"`,
      `allowed slots: ${EQUIPMENT_SLOTS.join(', ')}`,
      { value, allowed: [...EQUIPMENT_SLOTS] },
    );
  }
  return value as EquipmentSlot;
}

const STAT_KEYS = ['maxHp', 'maxMp', 'attack', 'defense', 'speed'] as const;

export function readCharacterStats(value: unknown, path: string): CharacterStats {
  if (!isRecord(value)) {
    fail(path, 'stats must be an object', 'provide { maxHp, maxMp, attack, defense, speed }');
  }
  assertNoUnknownKeys(value, STAT_KEYS, path);
  const maxHp = readInteger(value['maxHp'], `${path}.maxHp`, 1, MAX_STAT);
  const maxMp = readInteger(value['maxMp'], `${path}.maxMp`, 0, MAX_STAT);
  const attack = readInteger(value['attack'], `${path}.attack`, 0, MAX_STAT);
  const defense = readInteger(value['defense'], `${path}.defense`, 0, MAX_STAT);
  const speed = readInteger(value['speed'], `${path}.speed`, 0, MAX_STAT);
  return { maxHp, maxMp, attack, defense, speed };
}

export function readStatModifiers(
  value: unknown,
  path: string,
  options: { readonly allowNegative?: boolean; readonly allowEmpty?: boolean } = {},
): StatModifiers {
  if (!isRecord(value)) {
    fail(path, 'must be an object of stat modifiers', 'provide a partial { maxHp, maxMp, attack, defense, speed }');
  }
  assertNoUnknownKeys(value, STAT_KEYS, path);
  const min = options.allowNegative === true ? -MAX_STAT : 0;
  const result: { maxHp?: number; maxMp?: number; attack?: number; defense?: number; speed?: number } = {};
  let count = 0;
  for (const key of STAT_KEYS) {
    const raw = value[key];
    if (raw === undefined) continue;
    const amount = readInteger(raw, `${path}.${key}`, min, MAX_STAT);
    result[key] = amount;
    count += 1;
  }
  if (options.allowEmpty === false && count === 0) {
    fail(path, 'must define at least one modifier', 'provide at least one stat modifier');
  }
  return result;
}

export function readNonNegativeStats(
  value: unknown,
  path: string,
): { maxHp: number; maxMp: number; attack: number; defense: number; speed: number } {
  if (!isRecord(value)) {
    fail(path, 'must be an object', 'provide { maxHp, maxMp, attack, defense, speed }');
  }
  assertNoUnknownKeys(value, STAT_KEYS, path);
  return {
    maxHp: readInteger(value['maxHp'], `${path}.maxHp`, 0, MAX_STAT),
    maxMp: readInteger(value['maxMp'], `${path}.maxMp`, 0, MAX_STAT),
    attack: readInteger(value['attack'], `${path}.attack`, 0, MAX_STAT),
    defense: readInteger(value['defense'], `${path}.defense`, 0, MAX_STAT),
    speed: readInteger(value['speed'], `${path}.speed`, 0, MAX_STAT),
  };
}

export function readGridPoint(value: unknown, path: string): { readonly x: number; readonly y: number } {
  if (!isRecord(value)) {
    fail(path, 'must be a grid point { x, y }', 'provide { x, y } integer coordinates');
  }
  assertNoUnknownKeys(value, ['x', 'y'], path);
  const x = readInteger(value['x'], `${path}.x`, 0, MAX_STAT);
  const y = readInteger(value['y'], `${path}.y`, 0, MAX_STAT);
  return { x, y };
}

export function readRewardItems(value: unknown, path: string): { itemId: string; quantity: number }[] {
  if (!Array.isArray(value)) {
    fail(path, 'must be an array of reward items', 'provide [{ itemId, quantity }]');
  }
  const out: { itemId: string; quantity: number }[] = [];
  for (let i = 0; i < value.length; i += 1) {
    const entryPath = `${path}[${i}]`;
    const raw = value[i];
    if (!isRecord(raw)) {
      fail(entryPath, 'must be an object', 'provide { itemId, quantity }');
    }
    assertNoUnknownKeys(raw, ['itemId', 'quantity'], entryPath);
    out.push({
      itemId: readId(raw['itemId'], `${entryPath}.itemId`),
      quantity: readInteger(raw['quantity'], `${entryPath}.quantity`, 1, MAX_ITEMS_QUANTITY),
    });
  }
  return out;
}

export function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}
