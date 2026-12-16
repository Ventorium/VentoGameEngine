/**
 * 输入校验与统一错误构造。
 *
 * 所有数据定义 / 输入校验失败均抛 `EngineError('INVALID_ARGUMENT')`，
 * 带 `details.path` 与可操作的 `hint`；不静默 clamp、不忽略未知字段。
 */

import { EngineError } from '@ventogame/core';

export function fail(
  path: string,
  message: string,
  hint: string,
  extra?: Readonly<Record<string, unknown>>,
): never {
  throw new EngineError('INVALID_ARGUMENT', `${path}: ${message}`, {
    details: { path, ...(extra ?? {}) },
    hint,
  });
}

export function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function assertNoUnknownKeys(
  record: Readonly<Record<string, unknown>>,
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

export function readFiniteNumber(value: unknown, path: string, hint: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    fail(path, `must be a finite number (got ${String(value)})`, hint);
  }
  return value;
}

export function readPositiveFinite(value: unknown, path: string, hint: string): number {
  const number = readFiniteNumber(value, path, hint);
  if (number <= 0) {
    fail(path, `must be > 0 (got ${String(value)})`, hint);
  }
  return number;
}

export function readNonNegativeFinite(value: unknown, path: string, hint: string): number {
  const number = readFiniteNumber(value, path, hint);
  if (number < 0) {
    fail(path, `must be >= 0 (got ${String(value)})`, hint);
  }
  return number;
}

export function readPositiveSafeInteger(value: unknown, path: string, hint: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    fail(path, `must be a positive safe integer (got ${String(value)})`, hint);
  }
  return value;
}

export function readNonNegativeSafeInteger(value: unknown, path: string, hint: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    fail(path, `must be a non-negative safe integer (got ${String(value)})`, hint);
  }
  return value;
}

export function readNonEmptyString(value: unknown, path: string, hint: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    fail(path, `must be a non-empty string (got ${String(value)})`, hint);
  }
  return value;
}
