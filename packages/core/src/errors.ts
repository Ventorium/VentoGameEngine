/**
 * 统一错误模型。
 *
 * 约束（`docs/architecture/06-agent-api.md` §2.2）：错误必须带机器可读的 code，
 * 业务代码按 code 分支，不按错误类型或平台原始错误分支。
 */

/** 引擎错误码。跨平台统一，不随平台变化。 */
export type EngineErrorCode =
  /** 当前 Platform + Channel 组合不具备该能力 */
  | 'CAPABILITY_UNAVAILABLE'
  /** 调用时机非法（例如在 stopped 状态推进帧） */
  | 'INVALID_STATE'
  /** 参数非法 */
  | 'INVALID_ARGUMENT'
  /** 目标不存在 */
  | 'NOT_FOUND'
  /** 稳定 ID 重复（Entity ID / 组件类型 / 场景 ID） */
  | 'DUPLICATE_ID'
  /** 引用了未注册的组件类型 */
  | 'UNKNOWN_COMPONENT'
  /** 数据不符合 Schema */
  | 'SCHEMA_VIOLATION'
  /** 资源或内存不足 */
  | 'OUT_OF_MEMORY'
  /** 引擎内部错误（不应该出现，出现即为 bug） */
  | 'INTERNAL';

export interface EngineErrorOptions {
  readonly cause?: unknown;
  /** 结构化上下文，供 AI 与日志诊断。 */
  readonly details?: Readonly<Record<string, unknown>>;
  /** 可操作的修复提示。 */
  readonly hint?: string;
}

export class EngineError extends Error {
  readonly code: EngineErrorCode;
  readonly details: Readonly<Record<string, unknown>> | undefined;
  readonly hint: string | undefined;

  constructor(code: EngineErrorCode, message: string, options: EngineErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'EngineError';
    this.code = code;
    this.details = options.details;
    this.hint = options.hint;
  }

  toJSON(): Record<string, unknown> {
    return {
      name: this.name,
      code: this.code,
      message: this.message,
      ...(this.details === undefined ? {} : { details: this.details }),
      ...(this.hint === undefined ? {} : { hint: this.hint }),
    };
  }
}

export function isEngineError(value: unknown): value is EngineError {
  return value instanceof EngineError;
}

/** 断言工具：条件不成立时抛 `INVALID_ARGUMENT`。 */
export function assertArgument(condition: unknown, message: string, hint?: string): asserts condition {
  if (!condition) {
    throw new EngineError('INVALID_ARGUMENT', message, hint === undefined ? {} : { hint });
  }
}
