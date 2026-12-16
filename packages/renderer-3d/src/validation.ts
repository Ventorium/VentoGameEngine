/**
 * `@ventogame/renderer-3d` 内部校验辅助（纯 TypeScript，无 DOM / 平台 / 文件系统依赖）。
 */

import { EngineError } from '@ventogame/core';

/** 参数校验失败时抛 `EngineError('INVALID_ARGUMENT')`（带可操作 hint）。 */
export function invalidArgument(
  message: string,
  hint: string,
  details?: Readonly<Record<string, unknown>>,
): never {
  throw new EngineError('INVALID_ARGUMENT', message, {
    hint,
    ...(details === undefined ? {} : { details }),
  });
}

/** 能力 / 特性缺失时抛 `EngineError('CAPABILITY_UNAVAILABLE')`（带可操作 hint）。 */
export function capabilityUnavailable(
  message: string,
  hint: string,
  details?: Readonly<Record<string, unknown>>,
): never {
  throw new EngineError('CAPABILITY_UNAVAILABLE', message, {
    hint,
    ...(details === undefined ? {} : { details }),
  });
}

export function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function assertFiniteNumber(value: unknown, what: string, hint: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    invalidArgument(`${what} 必须是有限数字，收到 ${String(value)}`, hint);
  }
  return value;
}

export function assertPositiveFinite(value: unknown, what: string, hint: string): number {
  const number = assertFiniteNumber(value, what, hint);
  if (number <= 0) {
    invalidArgument(`${what} 必须 > 0，收到 ${String(value)}`, hint);
  }
  return number;
}

export function assertNonNegativeFinite(value: unknown, what: string, hint: string): number {
  const number = assertFiniteNumber(value, what, hint);
  if (number < 0) {
    invalidArgument(`${what} 必须 >= 0，收到 ${String(value)}`, hint);
  }
  return number;
}

export function assertPositiveInteger(value: unknown, what: string, hint: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    invalidArgument(`${what} 必须是正安全整数，收到 ${String(value)}`, hint);
  }
  return value;
}

export function assertNonNegativeInteger(value: unknown, what: string, hint: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    invalidArgument(`${what} 必须是非负安全整数，收到 ${String(value)}`, hint);
  }
  return value;
}

export function assertNonEmptyString(value: unknown, what: string, hint: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    invalidArgument(`${what} 必须是非空字符串`, hint);
  }
  return value;
}
