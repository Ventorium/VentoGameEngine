/**
 * JSON Schema 子集校验层（ADR-0005、ADR-0014 §1）。
 *
 * 职责：Schema 编译 / 数据校验 / `$ref` 解析 / `specs/` 注册表。
 * 依赖方向：本层只依赖 Node/Bun 标准库，不依赖任何 Runtime 包。
 */

export { compileSchema, validate } from './compile';
export type { CompiledSchema, CompileOptions, RefResolver, SchemaLocation } from './compile';

export { SchemaRegistry } from './registry';

export { decodePointerToken, encodePointerToken, joinPointer, parsePointer, resolvePointer } from './pointer';

export { jsonEquals } from './equals';

export { isSchemaError, SchemaError, SUPPORTED_DIALECT, SUPPORTED_KEYWORDS } from './types';
export type {
  JsonPrimitive,
  JsonSchemaNode,
  JsonSchemaTypeName,
  JsonValue,
  SchemaErrorCode,
  SchemaErrorOptions,
  SchemaIssue,
} from './types';
