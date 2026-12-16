/**
 * 资源模块错误辅助。
 *
 * 错误码沿用 `@ventogame/core` 的 `EngineErrorCode`（不新增、不伪造错误码）：
 * - 参数/manifest/循环依赖：`INVALID_ARGUMENT`
 * - 未注册资源、外部/未知句柄：`NOT_FOUND`
 * - 非法状态转移、已 dispose 后操作、已释放句柄 addRef：`INVALID_STATE`
 * - 预算不足 / 内存超限：`OUT_OF_MEMORY`
 * - 注入的 loader/decoder/uploader 抛出非 EngineError：包装为 `INTERNAL` 并保留 `cause`
 * - 取消：`EngineError('INVALID_STATE')` + `details.reason === 'cancelled'`，配合 `isAssetCancelledError`
 *   （core 目前没有 CANCELLED 错误码；这是本切片在既有错误码下的最接近映射，已在 README 记录）。
 */

import { EngineError, isEngineError } from '@ventogame/core';
import type { EngineErrorCode } from '@ventogame/core';
import type { AssetId, AssetLoadStage } from './types';

export const ASSET_CANCELLED_REASON = 'cancelled';

export function invalidArgument(
  message: string,
  options: {
    readonly details?: Readonly<Record<string, unknown>>;
    readonly hint?: string;
    readonly cause?: unknown;
  } = {},
): EngineError {
  return new EngineError('INVALID_ARGUMENT', message, {
    ...(options.details === undefined ? {} : { details: options.details }),
    ...(options.hint === undefined ? {} : { hint: options.hint }),
    ...(options.cause === undefined ? {} : { cause: options.cause }),
  });
}

export function assetNotFound(id: AssetId): EngineError {
  return new EngineError('NOT_FOUND', `Asset "${id}" is not registered in the manifest`, {
    details: { assetId: id },
    hint: '检查 AssetManager 构造时传入的 manifest，或使用未缩写的资源 ID（manifest.assets 的 key）',
  });
}

export function invalidState(
  message: string,
  options: {
    readonly details?: Readonly<Record<string, unknown>>;
    readonly hint?: string;
  } = {},
): EngineError {
  return new EngineError('INVALID_STATE', message, {
    ...(options.details === undefined ? {} : { details: options.details }),
    ...(options.hint === undefined ? {} : { hint: options.hint }),
  });
}

export function managerDisposedError(): EngineError {
  return invalidState('AssetManager has been disposed and cannot accept new operations', {
    details: { reason: 'disposed' },
    hint: 'dispose() 之后不得再 load/preload；如需继续使用请创建新的 AssetManager',
  });
}

export function outOfMemoryError(
  message: string,
  details: Readonly<Record<string, unknown>>,
  hint: string,
): EngineError {
  return new EngineError('OUT_OF_MEMORY', message, { details, hint });
}

/** 取消错误：`INVALID_STATE` + `details.reason: 'cancelled'`；保留调用方 signal.reason 作为 cause。 */
export function createCancelledError(
  assetId: AssetId | undefined,
  options: {
    readonly cause?: unknown;
    readonly details?: Readonly<Record<string, unknown>>;
    readonly message?: string;
  } = {},
): EngineError {
  const details: Record<string, unknown> = {
    ...(options.details ?? {}),
    reason: ASSET_CANCELLED_REASON,
    ...(assetId === undefined ? {} : { assetId }),
  };
  return new EngineError(
    'INVALID_STATE',
    options.message ?? `Asset operation cancelled${assetId === undefined ? '' : `: "${assetId}"`}`,
    {
      details,
      ...(options.cause === undefined ? {} : { cause: options.cause }),
      hint: '取消后资源已回滚/释放；需要时重新调用 load() 或 preload()',
    },
  );
}

export function isAssetCancelledError(error: unknown): error is EngineError {
  return (
    isEngineError(error) &&
    error.details !== undefined &&
    error.details.reason === ASSET_CANCELLED_REASON
  );
}

/**
 * 包装阶段失败：保留原错误（EngineError 保留 code/details/hint；非 EngineError 记为 INTERNAL），
 * 统一补上 assetId / stage / attempts 与 `cause`。
 */
export function wrapStageFailure(
  assetId: AssetId,
  stage: AssetLoadStage,
  error: unknown,
  attempts: number,
): EngineError {
  if (isEngineError(error)) {
    const alreadyWrapped =
      error.details !== undefined &&
      error.details.assetId === assetId &&
      error.details.stage === stage;
    if (alreadyWrapped) return error;
    const details: Record<string, unknown> = {
      ...(error.details ?? {}),
      assetId,
      stage,
      attempts,
    };
    return new EngineError(error.code, error.message, {
      details,
      ...(error.hint === undefined ? {} : { hint: error.hint }),
      cause: error,
    });
  }
  const message = error instanceof Error ? error.message : String(error);
  return new EngineError('INTERNAL', `Asset "${assetId}" failed at ${stage}: ${message}`, {
    details: { assetId, stage, attempts },
    hint: '注入的 loader/decoder/uploader 抛出了非 EngineError 异常；检查适配器错误处理并保留原因',
    cause: error,
  });
}

export function isEngineErrorCode(error: unknown, code: EngineErrorCode): boolean {
  return isEngineError(error) && error.code === code;
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
