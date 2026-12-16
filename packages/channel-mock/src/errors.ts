/**
 * 错误归一化：保证 Mock 渠道返回的 `ServiceError` 结构合法、错误码来自
 * `@ventogame/platform-services` 的 `SERVICE_ERROR_CODES` 全集。
 *
 * 脚本化输入是测试数据，可能包含非法错误码 / 非字符串 message；这里**不抛异常**，
 * 而是回退为合法的 `INVALID_ARGUMENT` ServiceError，避免业务拿到非法错误码。
 */

import { SERVICE_ERROR_CODES, type ServiceError, type ServiceErrorCode } from '@ventogame/platform-services';

import { clonePlain, isPlainObject, readNonEmptyString, readPlatformCode } from './util';

/** 合法 ServiceErrorCode 集合（单一事实来源：platform-services 常量表）。 */
export const MOCK_SERVICE_ERROR_CODES: ReadonlySet<string> = new Set<string>(SERVICE_ERROR_CODES);

/** 脚本化错误输入：既接受完整 `ServiceError`，也接受只给 `code` + 可选字段的简写。 */
export type MockAdErrorInput =
  | ServiceError
  | {
      readonly code: ServiceErrorCode;
      readonly message?: string;
      readonly hint?: string;
      readonly details?: Readonly<Record<string, unknown>>;
      readonly platformCode?: number | string;
      readonly platformMessage?: string;
    };

export interface NormalizedMockError {
  readonly error: ServiceError;
  readonly platformCode?: number | string;
  readonly platformMessage?: string;
}

export function isServiceErrorCode(value: unknown): value is ServiceErrorCode {
  return typeof value === 'string' && MOCK_SERVICE_ERROR_CODES.has(value);
}

/** 构造合法的 ads ServiceError（service 固定为 `ads`）。 */
export function makeMockServiceError(
  code: ServiceErrorCode,
  message: string,
  extras: {
    readonly hint?: string;
    readonly details?: Readonly<Record<string, unknown>>;
    readonly platformCode?: number | string;
    readonly platformMessage?: string;
  } = {},
): ServiceError {
  return {
    code,
    service: 'ads',
    message,
    ...(extras.hint === undefined ? {} : { hint: extras.hint }),
    ...(extras.details === undefined ? {} : { details: clonePlain(extras.details) }),
    ...(extras.platformCode === undefined ? {} : { platformCode: extras.platformCode }),
    ...(extras.platformMessage === undefined ? {} : { platformMessage: extras.platformMessage }),
  };
}

/**
 * 归一化脚本错误输入。
 *
 * - 错误码不在 `SERVICE_ERROR_CODES` → 返回 `INVALID_ARGUMENT`；
 * - `service` 固定为 `ads`（渠道 ads 错误归属）；
 * - message 为空 → 使用 `fallbackMessage`；
 * - 保留合法的 hint / details / platformCode / platformMessage。
 */
export function normalizeMockServiceError(input: unknown, fallbackMessage: string): NormalizedMockError {
  if (!isPlainObject(input) || !isServiceErrorCode(input['code'])) {
    const raw = isPlainObject(input) ? String(input['code']) : String(input);
    return {
      error: makeMockServiceError(
        'INVALID_ARGUMENT',
        `脚本化的 ServiceError.code 非法（${raw}）；已回退为 INVALID_ARGUMENT`,
        {
          hint: `合法错误码来自 @ventogame/platform-services 的 SERVICE_ERROR_CODES（${SERVICE_ERROR_CODES.join(' / ')}）`,
        },
      ),
    };
  }

  const code = input['code'];
  const message = readNonEmptyString(input['message']) ?? fallbackMessage;
  const hint = readNonEmptyString(input['hint']);
  const details = isPlainObject(input['details']) ? clonePlain(input['details']) : undefined;
  const platformCode = readPlatformCode(input['platformCode']);
  const platformMessage = readNonEmptyString(input['platformMessage']);

  const error: ServiceError = {
    code,
    service: 'ads',
    message,
    ...(hint === undefined ? {} : { hint }),
    ...(details === undefined ? {} : { details }),
    ...(platformCode === undefined ? {} : { platformCode }),
    ...(platformMessage === undefined ? {} : { platformMessage }),
  };
  return {
    error,
    ...(platformCode === undefined ? {} : { platformCode }),
    ...(platformMessage === undefined ? {} : { platformMessage }),
  };
}
