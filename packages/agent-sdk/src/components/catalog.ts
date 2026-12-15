/**
 * `ComponentCatalog`：按 `type` 索引的组件定义集合，并提供实例校验 / 默认值补齐 / 定义一致性检查。
 *
 * 职责边界（本切片 C2）：只做「组件 Schema 派生 + 实例校验 + 定义一致性」，
 * **不做** Project API、不做场景读写、不做 Validator 编排。
 *
 * 错误模型：
 * - 数据类问题（实例越界、defaults 不一致、序列化越界……）一律返回 `ComponentIssue[]`；
 * - 只有「调用方式本身不可继续」才抛 `ComponentError`（`require` / `toJsonSchema` / `resolveProps`
 *   遇到未注册 type，或 `resolveProps` 收到非对象实例）。
 */

import { compileSchema, type CompiledSchema } from '../schema/compile';
import { joinPointer } from '../schema/pointer';
import { isSchemaError, type JsonSchemaNode } from '../schema/types';
import {
  deriveComponentSchema,
  describeNonObjectRoot,
  describeValue,
  isObjectNode,
  isPlainObject,
  looksLikePropertyMap,
} from './definition';
import {
  ComponentError,
  type ComponentEntry,
  type ComponentIssue,
  type ComponentSource,
  type ValidateInstanceOptions,
} from './types';
import { cloneJsonValue } from '../json/clone';

export interface CreateComponentCatalogOptions {
  /**
   * `specs/component-schema.schema.json` 的**文档**（已解析的 JSON）。
   * 每个组件声明的 `schema` 必须先通过它校验，再交给切片 A 的 `compileSchema` 编译。
   */
  readonly metaSchema: unknown;
  /** 元 Schema 的 id（仅用于报错信息），缺省 `component-schema.schema.json`。 */
  readonly metaSchemaId?: string;
}

export interface CreateComponentCatalogResult {
  readonly catalog: ComponentCatalog;
  /** 加载/构建过程中的全部问题；出问题的组件**不会**进入 catalog。 */
  readonly issues: readonly ComponentIssue[];
}

const DEFAULT_META_ID = 'component-schema.schema.json';

function issue(
  code: ComponentIssue['code'],
  path: string,
  message: string,
  extra: {
    readonly hint?: string;
    readonly type?: string;
    readonly file?: string;
    readonly schemaPath?: string;
  } = {},
): ComponentIssue {
  return {
    code,
    path,
    message,
    ...(extra.hint === undefined ? {} : { hint: extra.hint }),
    ...(extra.type === undefined ? {} : { type: extra.type }),
    ...(extra.file === undefined ? {} : { file: extra.file }),
    ...(extra.schemaPath === undefined ? {} : { schemaPath: extra.schemaPath }),
  };
}

/** 把切片 A 的 `SchemaIssue` 映射为组件层 issue（`path` 加上前缀）。 */
function fromSchemaIssue(
  schemaIssue: { readonly path: string; readonly message: string; readonly schemaPath: string; readonly hint?: string },
  pathPrefix: string,
  type: string,
  file: string | undefined,
): ComponentIssue {
  return issue('SCHEMA_VIOLATION', pathPrefix + schemaIssue.path, schemaIssue.message, {
    ...(schemaIssue.hint === undefined ? {} : { hint: schemaIssue.hint }),
    type,
    ...(file === undefined ? {} : { file }),
    schemaPath: schemaIssue.schemaPath,
  });
}

/** 规范化指针前缀：空串保持空串，非空但缺前导 `/` 时补上。 */
function normalizePrefix(prefix: string): string {
  if (prefix === '' || prefix.startsWith('/')) {
    return prefix;
  }
  return `/${prefix}`;
}

/** 校验并构建单个组件条目；失败时返回 issue 列表。 */
function buildEntry(
  source: ComponentSource,
  meta: CompiledSchema,
): { readonly entry?: ComponentEntry; readonly issues: readonly ComponentIssue[] } {
  const { definition, file } = source;
  const type = definition.type;
  const issues: ComponentIssue[] = [];

  for (const hook of ['serialize', 'deserialize'] as const) {
    const value: unknown = definition[hook];
    if (value !== undefined && typeof value !== 'function') {
      issues.push(
        issue('VALIDATION_FAILED', `/${hook}`, `组件 "${type}" 的 ${hook} 必须是函数，实际为 ${describeValue(value)}`, {
          type,
          file,
          hint: `删除 ${hook}（使用默认实现）或改成函数`,
        }),
      );
    }
  }

  const declared = definition.schema;
  for (const metaIssue of meta.validate(declared)) {
    issues.push(
      issue(
        'SCHEMA_VIOLATION',
        `/schema${metaIssue.path}`,
        `组件 "${type}" 的 schema 不符合元 Schema：${metaIssue.message}`,
        {
          type,
          file,
          schemaPath: metaIssue.schemaPath,
          hint: looksLikePropertyMap(declared)
            ? 'schema 必须是 JSON Schema 节点：字段要写在 { type: "object", properties: { ... } } 里（与 packages/scene 的 JsonSchema 及 specs/component-schema.schema.json 一致）'
            : '组件 schema 只接受 specs/component-schema.schema.json 声明的关键字子集',
        },
      ),
    );
  }
  if (issues.length > 0) {
    return { issues };
  }

  const nonObject = describeNonObjectRoot(declared);
  if (nonObject !== undefined) {
    return {
      issues: [
        issue('VALIDATION_FAILED', '/schema/type', `组件 "${type}" 的 schema 根类型是 ${nonObject}，组件 props 必须是对象`, {
          type,
          file,
          hint: '把根 schema 写成 { type: "object", properties: { ... } } 或省略 type',
        }),
      ],
    };
  }

  const jsonSchema = deriveComponentSchema(declared);
  let compiled: CompiledSchema;
  try {
    compiled = compileSchema(jsonSchema, { id: `component:${type}` });
  } catch (error) {
    if (isSchemaError(error)) {
      return {
        issues: [
          issue('VALIDATION_FAILED', `/schema${error.schemaPath ?? ''}`, `组件 "${type}" 的 schema 编译失败：${error.message}`, {
            type,
            file,
            ...(error.keyword === undefined ? {} : { schemaPath: error.keyword }),
            hint: error.hint ?? '组件 schema 只能使用校验器支持的关键字子集',
          }),
        ],
      };
    }
    throw error;
  }

  return { entry: { type, definition, file, jsonSchema, compiled }, issues };
}

/**
 * 由一组组件声明构建 catalog。
 *
 * - 同一 `type` 被声明两次 → `ID_CONFLICT`（先声明的保留，后声明的被拒绝）；
 * - schema 不合法 / 根不是对象 / 钩子类型错误 → 该组件不进 catalog，并产出 issue。
 */
export function createComponentCatalog(
  sources: readonly ComponentSource[],
  options: CreateComponentCatalogOptions,
): CreateComponentCatalogResult {
  const metaId = options.metaSchemaId ?? DEFAULT_META_ID;
  const meta = compileSchema(options.metaSchema, { id: metaId });

  const entries = new Map<string, ComponentEntry>();
  const issues: ComponentIssue[] = [];

  for (const source of sources) {
    const built = buildEntry(source, meta);
    issues.push(...built.issues);
    const entry = built.entry;
    if (entry === undefined) {
      continue;
    }
    const existing = entries.get(entry.type);
    if (existing !== undefined) {
      issues.push(
        issue('ID_CONFLICT', '', `组件类型 "${entry.type}" 被声明了两次：${existing.file} 与 ${entry.file}`, {
          type: entry.type,
          file: entry.file,
          hint: '组件 type 必须全局唯一；改掉其中一个 type，或删除重复的声明文件',
        }),
      );
      continue;
    }
    entries.set(entry.type, entry);
  }

  return { catalog: new ComponentCatalog(entries), issues };
}

/** 按 `type` 索引的组件定义集合。 */
export class ComponentCatalog {
  private readonly entries: ReadonlyMap<string, ComponentEntry>;

  /** @internal 由 `createComponentCatalog` / `loadComponentCatalog` 构建。 */
  constructor(entries: ReadonlyMap<string, ComponentEntry>) {
    this.entries = entries;
  }

  get size(): number {
    return this.entries.size;
  }

  /** 全部组件条目，按 `type` 升序（确定性输出）。 */
  list(): readonly ComponentEntry[] {
    return [...this.entries.values()].sort((a, b) => (a.type < b.type ? -1 : a.type > b.type ? 1 : 0));
  }

  has(type: string): boolean {
    return this.entries.has(type);
  }

  get(type: string): ComponentEntry | undefined {
    return this.entries.get(type);
  }

  /**
   * 取组件条目，缺失时抛 `ComponentError`（`COMPONENT_NOT_FOUND`）。
   *
   * @throws ComponentError 组件类型未注册。
   */
  require(type: string): ComponentEntry {
    const entry = this.entries.get(type);
    if (entry === undefined) {
      throw new ComponentError('COMPONENT_NOT_FOUND', `组件类型未注册：${type}`, {
        type,
        hint: `已注册：${this.list().map((item) => item.type).join(' ') || '(空)'}`,
      });
    }
    return entry;
  }

  /**
   * 派生后的 JSON Schema（可直接喂给 `component.get_schema` / MCP）。
   *
   * @throws ComponentError 组件类型未注册。
   */
  toJsonSchema(type: string): JsonSchemaNode {
    return this.require(type).jsonSchema;
  }

  /**
   * 校验场景里的一个组件实例。
   *
   * - 未注册 type → 返回 `COMPONENT_NOT_FOUND` issue（不抛异常，便于 Validator 批量收集）；
   * - 实例不是对象 → `SCHEMA_VIOLATION`；
   * - **schema 外的字段一律报 `SCHEMA_VIOLATION`**（派生 Schema 已注入 `additionalProperties: false`）。
   *
   * @param pathPrefix 场景内的 JSON Pointer 前缀，如 `/entities/0/components/health`。
   */
  validateInstance(
    type: string,
    raw: unknown,
    options: ValidateInstanceOptions = {},
  ): readonly ComponentIssue[] {
    const prefix = normalizePrefix(options.pathPrefix ?? '');
    const entry = this.entries.get(type);
    if (entry === undefined) {
      return [
        issue('COMPONENT_NOT_FOUND', prefix, `组件类型未注册：${type}`, {
          type,
          hint: `已注册：${this.list().map((item) => item.type).join(' ') || '(空)'}`,
        }),
      ];
    }
    if (!isPlainObject(raw)) {
      return [
        issue('SCHEMA_VIOLATION', prefix, `组件实例必须是对象，实际为 ${describeValue(raw)}`, {
          type,
          file: entry.file,
          hint: '场景里组件的值必须是 props 对象，例如 "health": { "max": 120 }',
        }),
      ];
    }
    return entry.compiled
      .validate(raw)
      .map((schemaIssue) => fromSchemaIssue(schemaIssue, prefix, type, entry.file));
  }

  /**
   * 按 schema 的 `default` 补齐缺省字段（**不覆盖已有值**），返回完整 props。
   *
   * 递归补齐：已存在的对象属性会继续按其子 schema 补默认值；缺省且无 `default` 的字段**不凭空创建**。
   *
   * @throws ComponentError 组件类型未注册，或 `raw` 不是对象。
   */
  resolveProps(type: string, raw: unknown): Readonly<Record<string, unknown>> {
    const entry = this.require(type);
    if (!isPlainObject(raw)) {
      throw new ComponentError('VALIDATION_FAILED', `组件实例必须是对象，实际为 ${describeValue(raw)}`, {
        type,
        file: entry.file,
        path: '',
        hint: 'resolveProps 只接受 props 对象；先用 validateInstance 定位问题',
      });
    }
    return fillDefaults(entry.jsonSchema, raw) as Record<string, unknown>;
  }

  /**
   * 检查组件定义自身的一致性（09-project-structure.md §7.1 最后一条）：
   *
   * 1. `defaults` 的 key 必须 ⊆ schema `properties`；
   * 2. `defaults` 的每个值必须通过对应属性 schema 校验；
   * 3. 带自定义 `serialize` / `deserialize` 时做一次往返 `serialize(deserialize(props))`，
   *    结果**不得出现 schema 外的字段**，且已声明字段的值必须仍符合 schema。
   *
   * 发现不一致返回 `VALIDATION_FAILED` issue（带可操作 hint），不抛异常。
   */
  checkDefinition(type: string): readonly ComponentIssue[] {
    const entry = this.entries.get(type);
    if (entry === undefined) {
      return [
        issue('COMPONENT_NOT_FOUND', '', `组件类型未注册：${type}`, {
          type,
          hint: `已注册：${this.list().map((item) => item.type).join(' ') || '(空)'}`,
        }),
      ];
    }

    const { definition, jsonSchema, file } = entry;
    const issues: ComponentIssue[] = [];
    const properties = jsonSchema.properties ?? {};
    const allowsExtra = jsonSchema.additionalProperties === true;

    for (const key of Object.keys(definition.defaults)) {
      if (!Object.prototype.hasOwnProperty.call(properties, key)) {
        issues.push(
          issue('VALIDATION_FAILED', joinPointer('/defaults', key), `组件 "${type}" 的 defaults 声明了 schema 之外的字段 "${key}"`, {
            type,
            file,
            hint: allowsExtra
              ? 'schema 显式允许 additionalProperties，但 defaults 仍应与 properties 对齐'
              : `在 schema.properties 里声明 "${key}"，或从 defaults 里删除它（schema 是唯一事实来源）`,
          }),
        );
        continue;
      }
      const propertySchema = properties[key];
      if (propertySchema === undefined) {
        continue;
      }
      const propertyIssues = validateAgainstNode(propertySchema, definition.defaults[key], `component:${type}/${key}`);
      for (const propertyIssue of propertyIssues) {
        issues.push(
          issue('VALIDATION_FAILED', joinPointer('/defaults', key) + propertyIssue.path, `组件 "${type}" 的默认值 "${key}" 不符合 schema：${propertyIssue.message}`, {
            type,
            file,
            schemaPath: propertyIssue.schemaPath,
            hint: propertyIssue.hint ?? '修正 defaults，或修正 schema 里该字段的约束',
          }),
        );
      }
    }

    const hasCustomSerialization = definition.serialize !== undefined || definition.deserialize !== undefined;
    if (!hasCustomSerialization) {
      return issues;
    }

    const props = fillDefaults(jsonSchema, definition.defaults) as Record<string, unknown>;
    let afterDeserialize: unknown = props;
    if (definition.deserialize !== undefined) {
      try {
        afterDeserialize = definition.deserialize(props);
      } catch (error) {
        issues.push(
          issue('VALIDATION_FAILED', '/deserialize', `组件 "${type}" 的 deserialize 抛出异常：${errorText(error)}`, {
            type,
            file,
            hint: 'deserialize 必须能接受完整的 props 对象（含 schema 默认值）',
          }),
        );
        return issues;
      }
    }

    let serialized: unknown = afterDeserialize;
    if (definition.serialize !== undefined) {
      try {
        serialized = definition.serialize(afterDeserialize as Readonly<Record<string, unknown>>);
      } catch (error) {
        issues.push(
          issue('VALIDATION_FAILED', '/serialize', `组件 "${type}" 的 serialize 抛出异常：${errorText(error)}`, {
            type,
            file,
            hint: 'serialize 必须能接受 deserialize 的输出并返回可 JSON 化的对象',
          }),
        );
        return issues;
      }
    }

    if (!isPlainObject(serialized)) {
      issues.push(
        issue('VALIDATION_FAILED', '/serialize', `组件 "${type}" 的序列化结果必须是对象，实际为 ${describeValue(serialized)}`, {
          type,
          file,
          hint: '序列化结果必须是通过 schema 的 props 对象',
        }),
      );
      return issues;
    }

    for (const key of Object.keys(serialized)) {
      const propertySchema = properties[key];
      if (propertySchema === undefined) {
        if (allowsExtra) {
          continue;
        }
        issues.push(
          issue('VALIDATION_FAILED', joinPointer('/serialize', key), `组件 "${type}" 的序列化结果出现 schema 之外的字段 "${key}"`, {
            type,
            file,
            hint: `schema 外的字段不得参与序列化（AGENTS.md 红线 6）；从 serialize 输出里删除 "${key}"，或在 schema.properties 里声明它`,
          }),
        );
        continue;
      }
      const propertyIssues = validateAgainstNode(propertySchema, serialized[key], `component:${type}/${key}`);
      for (const propertyIssue of propertyIssues) {
        issues.push(
          issue('VALIDATION_FAILED', joinPointer('/serialize', key) + propertyIssue.path, `组件 "${type}" 序列化结果的字段 "${key}" 不符合 schema：${propertyIssue.message}`, {
            type,
            file,
            schemaPath: propertyIssue.schemaPath,
            hint: propertyIssue.hint ?? 'serialize 不得改变字段类型或突破 schema 约束',
          }),
        );
      }
    }

    return issues;
  }
}

/** 用单个 Schema 节点校验一个值；Schema 自身有问题时返回空列表（编译期问题已在上游拦截）。 */
function validateAgainstNode(
  node: JsonSchemaNode,
  value: unknown,
  id: string,
): readonly { readonly path: string; readonly message: string; readonly schemaPath: string; readonly hint?: string }[] {
  try {
    return compileSchema(node, { id }).validate(value);
  } catch {
    return [];
  }
}

/** 按 schema 的 `default` 补齐缺省字段（不覆盖已有值）。 */
function fillDefaults(node: JsonSchemaNode, value: unknown): unknown {
  const properties = node.properties;
  if (properties === undefined || !isPlainObject(value)) {
    return value;
  }
  const out: Record<string, unknown> = { ...value };
  for (const [key, child] of Object.entries(properties)) {
    const present = Object.prototype.hasOwnProperty.call(out, key) && out[key] !== undefined;
    if (!present) {
      if (child.default !== undefined) {
        out[key] = cloneJsonValue(child.default);
      }
      continue;
    }
    if (isObjectNode(child)) {
      out[key] = fillDefaults(child, out[key]);
    }
  }
  return out;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
