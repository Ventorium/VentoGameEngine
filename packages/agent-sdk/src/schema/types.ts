/**
 * JSON Schema（draft 2020-12 子集）的类型模型与错误模型。
 *
 * 约束（ADR-0005、ADR-0014）：
 * - JSON Schema 是唯一事实来源，校验只在工具链执行；本包不进 Runtime。
 * - 校验器只支持 `SUPPORTED_KEYWORDS` 列出的关键字子集，**遇到子集外的关键字必须显式失败**，
 *   绝不静默忽略 —— 静默忽略会让 Schema 悄悄失去约束力。
 */

export type JsonPrimitive = string | number | boolean | null;

export type JsonValue = JsonPrimitive | readonly JsonValue[] | { readonly [key: string]: JsonValue };

/** Schema 允许声明的值类型名。 */
export type JsonSchemaTypeName =
  | 'string'
  | 'number'
  | 'integer'
  | 'boolean'
  | 'object'
  | 'array'
  | 'null';

/**
 * 本校验器支持的 JSON Schema 节点形状。
 *
 * 该接口只用于**类型标注**；Schema 文件本身是普通 JSON，
 * 加载后经 `compileSchema` 做结构检查（未知关键字 / 非法取值一律抛 `SchemaError`）。
 */
export interface JsonSchemaNode {
  readonly $schema?: string;
  readonly $id?: string;
  readonly $ref?: string;
  readonly $defs?: Readonly<Record<string, JsonSchemaNode>>;

  readonly title?: string;
  readonly description?: string;
  readonly deprecated?: boolean;
  readonly default?: unknown;
  readonly examples?: readonly unknown[];
  /** Schema 自身版本号（ADR-0005 §4 的 Migration 依据），非标准关键字，本仓库约定。 */
  readonly version?: number;

  readonly type?: JsonSchemaTypeName | readonly JsonSchemaTypeName[];
  readonly const?: unknown;
  readonly enum?: readonly unknown[];

  readonly properties?: Readonly<Record<string, JsonSchemaNode>>;
  readonly required?: readonly string[];
  readonly additionalProperties?: boolean | JsonSchemaNode;
  readonly items?: JsonSchemaNode;

  readonly minItems?: number;
  readonly maxItems?: number;
  readonly uniqueItems?: boolean;

  readonly minimum?: number;
  readonly maximum?: number;
  readonly exclusiveMinimum?: number;
  readonly exclusiveMaximum?: number;

  readonly minLength?: number;
  readonly maxLength?: number;
  readonly pattern?: string;

  readonly oneOf?: readonly JsonSchemaNode[];
  readonly anyOf?: readonly JsonSchemaNode[];
  readonly allOf?: readonly JsonSchemaNode[];
}

/** 校验器支持的关键字全集（ADR-0014 §1）。出现表外关键字即编译期报错。 */
export const SUPPORTED_KEYWORDS: readonly string[] = [
  '$schema',
  '$id',
  '$ref',
  '$defs',
  'title',
  'description',
  'deprecated',
  'default',
  'examples',
  'version',
  'type',
  'const',
  'enum',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'minItems',
  'maxItems',
  'uniqueItems',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'minLength',
  'maxLength',
  'pattern',
  'oneOf',
  'anyOf',
  'allOf',
];

/** 唯一支持的方言标识。 */
export const SUPPORTED_DIALECT = 'https://json-schema.org/draft/2020-12/schema';

/** 数据校验问题（对 AI 友好：JSON Pointer + 可操作提示）。 */
export interface SchemaIssue {
  readonly code: 'SCHEMA_VIOLATION';
  /** 数据中的位置，RFC 6901 JSON Pointer，根为 `""`。 */
  readonly path: string;
  readonly message: string;
  /** 触发该问题的 Schema 位置（Schema 文档内的 JSON Pointer）。 */
  readonly schemaPath: string;
  /** 可操作的修复提示。 */
  readonly hint?: string;
}

/** Schema 自身有问题的错误码。数据问题不抛异常，只有 Schema 问题才抛。 */
export type SchemaErrorCode =
  /** Schema 结构不合法（关键字取值类型错误、type 名拼错等） */
  | 'SCHEMA_INVALID'
  /** 出现校验器不支持的关键字 */
  | 'SCHEMA_UNSUPPORTED_KEYWORD'
  /** `$ref` 指向的文件或 JSON Pointer 解析不到 */
  | 'SCHEMA_REF_UNRESOLVED'
  /** `$ref` 形成循环（同一数据节点上无限展开） */
  | 'SCHEMA_REF_CYCLE'
  /** `$schema` 不是本校验器支持的方言 */
  | 'SCHEMA_DIALECT_MISMATCH'
  /** 注册表里找不到指定 Schema */
  | 'SCHEMA_NOT_FOUND';

export interface SchemaErrorOptions {
  readonly schemaId?: string;
  /** Schema 文档内的 JSON Pointer。 */
  readonly schemaPath?: string;
  readonly keyword?: string;
  readonly hint?: string;
}

/** Schema 编译期错误。消息固定包含「文件 + JSON Pointer + 关键字」。 */
export class SchemaError extends Error {
  readonly code: SchemaErrorCode;
  readonly schemaId: string | undefined;
  readonly schemaPath: string | undefined;
  readonly keyword: string | undefined;
  readonly hint: string | undefined;

  constructor(code: SchemaErrorCode, message: string, options: SchemaErrorOptions = {}) {
    super(message);
    this.name = 'SchemaError';
    this.code = code;
    this.schemaId = options.schemaId;
    this.schemaPath = options.schemaPath;
    this.keyword = options.keyword;
    this.hint = options.hint;
  }

  toJSON(): Record<string, unknown> {
    return {
      name: this.name,
      code: this.code,
      message: this.message,
      ...(this.schemaId === undefined ? {} : { schemaId: this.schemaId }),
      ...(this.schemaPath === undefined ? {} : { schemaPath: this.schemaPath }),
      ...(this.keyword === undefined ? {} : { keyword: this.keyword }),
      ...(this.hint === undefined ? {} : { hint: this.hint }),
    };
  }
}

export function isSchemaError(value: unknown): value is SchemaError {
  return value instanceof SchemaError;
}
