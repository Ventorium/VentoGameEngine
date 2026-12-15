/**
 * 组件定义的结构识别与 Schema 派生。
 *
 * 职责：
 * 1. 从动态 import 得到的 `unknown` 模块导出里**按结构识别**组件定义
 *    （`type` + `schema` + `defaults`），不依赖任何具体包（不 import `@ventogame/scene`）。
 * 2. 把组件声明的 `schema` 派生成**可校验**的 JSON Schema：
 *    凡是「对象节点」且**未显式声明** `additionalProperties` 的，一律注入 `additionalProperties: false`，
 *    使「schema 外的字段即报错」（AGENTS.md 红线 6、09-project-structure.md §7.1）成立 ——
 *    切片 A 的校验器只在 `additionalProperties` 显式出现时才检查额外字段，
 *    组件 Schema 必须自己把这条约束钉死，否则场景里写错的字段会被静默丢弃。
 */

import { SUPPORTED_KEYWORDS, type JsonSchemaNode, type JsonSchemaTypeName } from '../schema/types';
import type { ComponentDefinition } from './types';

const SUPPORTED_KEYWORD_SET: ReadonlySet<string> = new Set(SUPPORTED_KEYWORDS);

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 判断一个值是否**按结构**是组件定义。
 *
 * 判定条件：`type` 是非空字符串、`schema` 是普通对象、`defaults` 是普通对象。
 * `serialize` / `deserialize` 若是**非函数**的其它类型，这里仍算定义（由 catalog 报出可操作错误），
 * 因为「结构上像组件但钩子写错」比「直接判否」更容易定位。
 */
export function isComponentDefinition(value: unknown): value is ComponentDefinition {
  if (!isPlainObject(value)) {
    return false;
  }
  return (
    typeof value['type'] === 'string' &&
    value['type'].length > 0 &&
    isPlainObject(value['schema']) &&
    isPlainObject(value['defaults'])
  );
}

/** 节点是否表达「对象」语义（声明了 `properties` 或 `type` 含 `object`）。 */
export function isObjectNode(node: JsonSchemaNode): boolean {
  if (node.properties !== undefined) {
    return true;
  }
  const type = node.type;
  if (type === undefined) {
    return false;
  }
  return typeof type === 'string' ? type === 'object' : type.includes('object');
}

/** 根节点声明的类型是否与「props 必须是对象」冲突；冲突时返回该类型描述，否则返回 undefined。 */
export function describeNonObjectRoot(node: JsonSchemaNode): string | undefined {
  const type = node.type;
  if (type === undefined) {
    return undefined;
  }
  const names: readonly JsonSchemaTypeName[] = typeof type === 'string' ? [type] : type;
  return names.includes('object') ? undefined : names.join(' | ');
}

/**
 * 深拷贝 JSON 值（默认值补齐时用，避免多个实例共享同一个可变默认值对象）。
 * 非 JSON 值（函数等）原样返回。
 */
export function cloneJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => cloneJsonValue(item));
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = cloneJsonValue(item);
    }
    return out;
  }
  return value;
}

/**
 * 派生可校验 Schema：深拷贝声明的 `schema`，并对所有对象节点注入
 * `additionalProperties: false`（**已显式声明的保持原样**）。
 *
 * 根节点永远按对象处理（组件 props 必须是对象），因此 `schema: {}` 也意味着「任何字段都越界」。
 */
export function deriveComponentSchema(declared: JsonSchemaNode): JsonSchemaNode {
  return strictifyNode(declared, true);
}

function strictifyNode(node: JsonSchemaNode, treatAsObject: boolean): JsonSchemaNode {
  const out: Record<string, unknown> = { ...node };

  const properties = node.properties;
  if (properties !== undefined) {
    const next: Record<string, JsonSchemaNode> = {};
    for (const [key, child] of Object.entries(properties)) {
      next[key] = strictifyNode(child, false);
    }
    out['properties'] = next;
  }

  const items = node.items;
  if (items !== undefined) {
    out['items'] = strictifyNode(items, false);
  }

  if (node.additionalProperties === undefined && (treatAsObject || isObjectNode(node))) {
    out['additionalProperties'] = false;
  }

  return out as JsonSchemaNode;
}

/**
 * 猜测声明的 `schema` 是否写成了 09-project-structure.md §7.1 示例里的
 * 「字段名 → 字段 Schema」简写形态（与 `packages/scene` 的 `JsonSchema` 节点形态冲突）。
 *
 * 只用于生成**可操作 hint**，不改变校验结论。
 */
export function looksLikePropertyMap(declared: JsonSchemaNode): boolean {
  const keys = Object.keys(declared);
  if (keys.length === 0) {
    return false;
  }
  let suspicious = 0;
  for (const key of keys) {
    if (SUPPORTED_KEYWORD_SET.has(key)) {
      continue;
    }
    const value = (declared as Record<string, unknown>)[key];
    if (isPlainObject(value) && ('type' in value || 'enum' in value || 'default' in value)) {
      suspicious += 1;
    }
  }
  return suspicious > 0;
}

/** 人类可读的值类型描述（用于报错消息）。 */
export function describeValue(value: unknown): string {
  if (value === null) {
    return 'null';
  }
  if (Array.isArray(value)) {
    return 'array';
  }
  if (typeof value === 'number') {
    return Number.isInteger(value) ? 'integer' : 'number';
  }
  return typeof value;
}
