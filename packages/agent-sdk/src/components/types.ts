/**
 * 组件 Schema 派生层的类型与错误模型。
 *
 * 约束：
 * - **结构兼容但不依赖 Runtime**：`ComponentDefinition` 与 `packages/scene/src/component.ts` 的
 *   `ComponentDefinition` 结构一致（`type` + `schema` + `defaults` + 可选 `serialize` / `deserialize`），
 *   但本层**不 import `@ventogame/scene` / `core`**（ADR-0014「约束」：agent-sdk 不依赖 Runtime 包）。
 *   组件定义从动态 import 得到的 `unknown` 模块导出里**按结构识别**。
 * - 错误码取自 `docs/architecture/06-agent-api.md` §2.2 统一错误码表。
 * - `path` 一律是 **RFC 6901 JSON Pointer**：
 *   - 实例校验：`pathPrefix` + 数据内指针（如 `/entities/0/components/health/max`）；
 *   - 定义级问题：指向组件定义内部（如 `/schema/properties/max`、`/defaults/max`、`/serialize/x`）；
 *   - 文件级问题（import 失败、导出不是定义、重复 type）：`""`，并用 `file` 给出声明文件。
 */

import type { CompiledSchema } from '../schema/compile';
import type { JsonSchemaNode } from '../schema/types';

/** 本层使用的统一错误码（06-agent-api.md §2.2）。 */
export type ComponentIssueCode =
  /** 数据（组件实例 / 组件声明的 schema）不符合 Schema */
  | 'SCHEMA_VIOLATION'
  /** 组件类型未注册 */
  | 'COMPONENT_NOT_FOUND'
  /** 同一组件 type 被声明两次 */
  | 'ID_CONFLICT'
  /** 语义校验失败（defaults 与 schema 不一致、序列化越界、脚本无法加载……） */
  | 'VALIDATION_FAILED'
  /** 读取组件目录失败 */
  | 'IO_ERROR'
  /** 未预期错误 */
  | 'INTERNAL_ERROR';

/** 结构化问题（对 AI 友好：`code` + `path` + `message` + 可操作 `hint`）。 */
export interface ComponentIssue {
  readonly code: ComponentIssueCode;
  /** JSON Pointer，语义见文件头注释。 */
  readonly path: string;
  readonly message: string;
  readonly hint?: string;
  /** 相关组件类型（已知时）。 */
  readonly type?: string;
  /** 声明该组件的文件（POSIX 路径）。 */
  readonly file?: string;
  /** 触发该问题的 Schema 位置（Schema 文档内 JSON Pointer）。 */
  readonly schemaPath?: string;
}

/**
 * 组件定义（与 `packages/scene` 的 `ComponentDefinition` 结构兼容）。
 *
 * `schema` 是 **JSON Schema 节点**（字段写在 `properties` 里），与
 * `specs/component-schema.schema.json` 元 Schema 一致。
 */
export interface ComponentDefinition {
  /** 组件类型标识，即场景 JSON 里 `components` 的键名。必须唯一。 */
  readonly type: string;
  /** 可序列化属性的唯一事实来源（AGENTS.md 红线 6）。 */
  readonly schema: JsonSchemaNode;
  /** 运行时默认 props。 */
  readonly defaults: Readonly<Record<string, unknown>>;
  /** 自定义序列化。缺省直接输出 props。 */
  readonly serialize?: (props: Readonly<Record<string, unknown>>) => unknown;
  /** 自定义反序列化，把 JSON 数据规整为 props 覆盖值。 */
  readonly deserialize?: (data: unknown) => Readonly<Record<string, unknown>>;
}

/** 目录里的一份组件声明（文件 + 定义）。 */
export interface ComponentSource {
  readonly file: string;
  readonly definition: ComponentDefinition;
}

/** 已通过校验、可用的组件条目。 */
export interface ComponentEntry {
  readonly type: string;
  readonly definition: ComponentDefinition;
  /** 声明文件（POSIX 路径）。 */
  readonly file: string;
  /** 派生后的可校验 Schema（对象节点已注入 `additionalProperties: false`）。 */
  readonly jsonSchema: JsonSchemaNode;
  readonly compiled: CompiledSchema;
}

/** `validateInstance` 的选项。 */
export interface ValidateInstanceOptions {
  /**
   * 场景内的 JSON Pointer 前缀（如 `/entities/0/components/health`）。
   * 缺省为根（`""`）。返回 issue 的 `path` = 前缀 + 实例内指针。
   */
  readonly pathPrefix?: string;
}

export interface ComponentErrorOptions {
  readonly path?: string;
  readonly hint?: string;
  readonly type?: string;
  readonly file?: string;
}

/**
 * 组件层的结构化异常。
 *
 * 只在**调用方式本身不可继续**时抛出（`require` / `toJsonSchema` / `resolveProps` 遇到未知 type 或
 * 非对象实例）；数据类问题一律走 `ComponentIssue[]`，不抛异常。
 */
export class ComponentError extends Error {
  readonly code: ComponentIssueCode;
  readonly path: string;
  readonly hint: string | undefined;
  readonly type: string | undefined;
  readonly file: string | undefined;

  constructor(code: ComponentIssueCode, message: string, options: ComponentErrorOptions = {}) {
    super(message);
    this.name = 'ComponentError';
    this.code = code;
    this.path = options.path ?? '';
    this.hint = options.hint;
    this.type = options.type;
    this.file = options.file;
  }

  toJSON(): Record<string, unknown> {
    return {
      name: this.name,
      code: this.code,
      path: this.path,
      message: this.message,
      ...(this.hint === undefined ? {} : { hint: this.hint }),
      ...(this.type === undefined ? {} : { type: this.type }),
      ...(this.file === undefined ? {} : { file: this.file }),
    };
  }
}

export function isComponentError(value: unknown): value is ComponentError {
  return value instanceof ComponentError;
}
