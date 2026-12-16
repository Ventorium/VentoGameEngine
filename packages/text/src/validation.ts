/**
 * `@ventogame/text` 公共参数校验（纯函数，无平台 / DOM / 后端依赖）。
 *
 * 所有非法参数一律抛 `EngineError('INVALID_ARGUMENT')` 并带可操作 hint，
 * 不静默 clamp、不留下半初始化状态；资源已释放后的访问抛 `INVALID_STATE`。
 */

import { EngineError } from '@ventogame/core';

export function invalidArgument(message: string, hint: string): never {
  throw new EngineError('INVALID_ARGUMENT', message, { hint });
}

export function invalidState(message: string, hint: string): never {
  throw new EngineError('INVALID_STATE', message, { hint });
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
  if (typeof value !== 'string' || value.length === 0) {
    invalidArgument(`${what} 必须是非空字符串`, hint);
  }
  return value;
}
