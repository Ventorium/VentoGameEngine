import { EngineError } from '@ventogame/core';

/** 2D 位置 / 尺寸等有限数值校验失败时抛 `INVALID_ARGUMENT`（带可操作 hint）。 */
export function invalidArgument(message: string, hint: string): never {
  throw new EngineError('INVALID_ARGUMENT', message, { hint });
}

/** 拒绝非有限数值（NaN / ±Infinity / 非 number）。 */
export function assertFiniteNumber(value: unknown, what: string, hint: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    invalidArgument(`${what} 必须是有限数字，收到 ${String(value)}`, hint);
  }
  return value;
}

/** 校验正有限数字（> 0）。 */
export function assertPositiveFinite(value: unknown, what: string, hint: string): number {
  const number = assertFiniteNumber(value, what, hint);
  if (number <= 0) {
    invalidArgument(`${what} 必须 > 0，收到 ${String(value)}`, hint);
  }
  return number;
}

export function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
