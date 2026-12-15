/**
 * Project API 统一错误模型（`docs/architecture/06-agent-api.md` §2.2）。
 *
 * 约束：
 * - 错误码是 **Project API 自己的** 一套，**不等于** `@ventogame/core` 的 `EngineErrorCode`；
 *   本层禁止 import 任何 Runtime 包。
 * - 每个错误必须同时能表达「文件路径」与「数据内 JSON Pointer」：
 *   `path` 永远是项目内相对 POSIX 路径（无文件上下文时为 `""`），
 *   `pointer` 永远是 RFC 6901 JSON Pointer（无数据位置时为 `""`）。
 * - **禁止泄漏宿主绝对路径**：`path` 只能是项目内相对路径。
 * - 不抛裸异常：所有失败都通过 `ProjectError[]` 返回。
 */

/** 统一错误码（06 §2.2 全集，本切片只使用其中一部分）。 */
export type ProjectErrorCode =
  /** 数据不符合 Schema */
  | 'SCHEMA_VIOLATION'
  /** 引用的资源不存在 */
  | 'ASSET_NOT_FOUND'
  /** 实体不存在 */
  | 'ENTITY_NOT_FOUND'
  /** 场景不存在（按场景 id 定位不到场景文件） */
  | 'SCENE_NOT_FOUND'
  /** 组件类型未注册 */
  | 'COMPONENT_NOT_FOUND'
  /** ID 重复 */
  | 'ID_CONFLICT'
  /** 项目/文件版本不受支持，需迁移 */
  | 'VERSION_MISMATCH'
  /** 当前平台/模式不支持该能力 */
  | 'CAPABILITY_UNAVAILABLE'
  /** 语义校验失败（引用、依赖、范围） */
  | 'VALIDATION_FAILED'
  /** 文件读写失败 */
  | 'IO_ERROR'
  /** 未预期错误 */
  | 'INTERNAL_ERROR';

/** 错误码全集（升序），供 CLI / MCP 枚举与文档生成。 */
export const PROJECT_ERROR_CODES: readonly ProjectErrorCode[] = [
  'ASSET_NOT_FOUND',
  'CAPABILITY_UNAVAILABLE',
  'COMPONENT_NOT_FOUND',
  'ENTITY_NOT_FOUND',
  'ID_CONFLICT',
  'INTERNAL_ERROR',
  'IO_ERROR',
  'SCHEMA_VIOLATION',
  'SCENE_NOT_FOUND',
  'VALIDATION_FAILED',
  'VERSION_MISMATCH',
];

/** 对 AI 友好的结构化错误（06 §2.2）。 */
export interface ProjectError {
  readonly code: ProjectErrorCode;
  /** 项目内相对 POSIX 文件路径；与具体文件无关时为 `""`。 */
  readonly path: string;
  /** 数据内位置，RFC 6901 JSON Pointer，根为 `""`；与数据位置无关时为 `""`。 */
  readonly pointer: string;
  readonly message: string;
  /** 可操作的修复提示。 */
  readonly hint?: string;
}

export interface ProjectErrorOptions {
  readonly path?: string;
  readonly pointer?: string;
  readonly hint?: string;
}

/** 构造结构化错误（字段稳定、顺序固定）。 */
export function projectError(
  code: ProjectErrorCode,
  message: string,
  options: ProjectErrorOptions = {},
): ProjectError {
  return {
    code,
    path: options.path ?? '',
    pointer: options.pointer ?? '',
    message,
    ...(options.hint === undefined ? {} : { hint: options.hint }),
  };
}

/** 错误列表（保持稳定顺序，便于 diff 与断言）。 */
export function errorList(errors: readonly ProjectError[]): readonly ProjectError[] {
  return [...errors];
}
