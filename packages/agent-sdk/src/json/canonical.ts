/**
 * 规范化 JSON 序列化（`docs/architecture/09-project-structure.md` §5、ADR-0014 §2）。
 *
 * 规则（写盘唯一出口，Project API 后续必须复用本函数）：
 * - **key 顺序** = Schema `properties` 声明顺序；Schema 未声明的额外 key 排在后面并按字典序。
 * - 2 空格缩进、UTF-8 无 BOM、LF 换行、文件末尾**单个**换行。
 * - 空对象 `{}`、空数组 `[]` 写成单行。
 * - **缺省字段直接省略**：值为 `null` 且对应 Schema 不允许 `null` 的属性直接不写；
 *   值为 `undefined` 的属性直接不写。Schema 未提供或该 key 未被 Schema 声明时**保留 `null`**
 *   （不做无依据的删数据）。
 * - **数字稳定格式**：整数不写成 `1.0`；不使用科学计数法（`1e-7` 展开成 `0.0000001`）；
 *   `NaN` / `±Infinity` 直接报错。
 * - **字符串转义**与 `JSON.stringify` 一致：只转义 JSON 必需字符（`"` `\` 与控制字符），
 *   非 ASCII 字符原样输出（不转成 `\uXXXX`），孤立代理项按 well-formed JSON 规则转义。
 */

import { joinPointer, resolvePointer } from '../schema/pointer';
import type { RefResolver, SchemaLocation } from '../schema/compile';
import type { JsonSchemaNode } from '../schema/types';

import { parseJsonStrict, type JsonParseIssue } from './parse';

export type CanonicalErrorCode = 'NON_FINITE_NUMBER' | 'UNSUPPORTED_VALUE' | 'REF_UNRESOLVED';

export interface CanonicalErrorOptions {
  readonly path?: string;
  readonly hint?: string;
}

/** 规范化序列化失败（数据本身无法写成合法 JSON）。 */
export class CanonicalError extends Error {
  readonly code: CanonicalErrorCode;
  readonly path: string | undefined;
  readonly hint: string | undefined;

  constructor(code: CanonicalErrorCode, message: string, options: CanonicalErrorOptions = {}) {
    super(message);
    this.name = 'CanonicalError';
    this.code = code;
    this.path = options.path;
    this.hint = options.hint;
  }
}

export interface CanonicalOptions {
  /** 解析 `$ref`（跨文件引用必须提供，通常传 `SchemaRegistry.resolveRef`）。 */
  readonly resolveRef?: RefResolver;
  /** 根 Schema 所属文件 id，用于解析相对 `$ref`。 */
  readonly id?: string;
}

const INDENT = '  ';
const MAX_REF_HOPS = 64;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function createLocalResolver(root: JsonSchemaNode | undefined, id: string): RefResolver {
  return (ref: string): SchemaLocation => {
    if (!ref.startsWith('#') || root === undefined) {
      throw new CanonicalError('REF_UNRESOLVED', `无法解析 $ref "${ref}"（缺少 SchemaRegistry）`, {
        hint: '跨文件 $ref 需要传入 options.resolveRef（SchemaRegistry.resolveRef）',
      });
    }
    const pointer = ref.slice(1);
    const resolved = resolvePointer(root, pointer);
    if (!resolved.found || !isPlainObject(resolved.value)) {
      throw new CanonicalError('REF_UNRESOLVED', `${id}#${pointer}: $ref 指向的节点不存在`);
    }
    return { node: resolved.value as JsonSchemaNode, id };
  };
}

/** 展开科学计数法；`String(n)` 给出的最短往返表示保证展开后仍能还原同一个 double。 */
function expandExponential(text: string): string {
  const match = /^(-?)(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/.exec(text);
  if (match === null) {
    return text;
  }
  const sign = match[1] ?? '';
  const intPart = match[2] ?? '0';
  const fracPart = match[3] ?? '';
  const exponent = Number(match[4] ?? '0');
  const digits = intPart + fracPart;
  const pointPosition = intPart.length + exponent;
  if (pointPosition <= 0) {
    return `${sign}0.${'0'.repeat(-pointPosition)}${digits}`;
  }
  if (pointPosition >= digits.length) {
    return `${sign}${digits}${'0'.repeat(pointPosition - digits.length)}`;
  }
  return `${sign}${digits.slice(0, pointPosition)}.${digits.slice(pointPosition)}`;
}

function formatNumber(value: number, path: string): string {
  if (!Number.isFinite(value)) {
    throw new CanonicalError('NON_FINITE_NUMBER', `非有限数字 ${String(value)} 不能写入 JSON`, {
      path,
      hint: 'JSON 不支持 NaN / Infinity；请改用 null 或删除该字段',
    });
  }
  const text = String(value);
  return text.includes('e') || text.includes('E') ? expandExponential(text) : text;
}

function allowsNull(schema: JsonSchemaNode | undefined): boolean {
  if (schema === undefined) {
    return true;
  }
  if (schema.const !== undefined) {
    return schema.const === null;
  }
  if (schema.enum !== undefined) {
    return schema.enum.some((candidate) => candidate === null);
  }
  if (schema.type !== undefined) {
    const names = typeof schema.type === 'string' ? [schema.type] : schema.type;
    return names.includes('null');
  }
  return true;
}

function resolveNode(
  node: JsonSchemaNode | undefined,
  resolver: RefResolver,
  id: string,
): JsonSchemaNode | undefined {
  let current = node;
  let currentId = id;
  for (let hop = 0; hop < MAX_REF_HOPS; hop += 1) {
    if (current === undefined || current.$ref === undefined) {
      return current;
    }
    const location = resolver(current.$ref, currentId);
    current = location.node;
    currentId = location.id;
  }
  throw new CanonicalError('REF_UNRESOLVED', `$ref 展开超过 ${MAX_REF_HOPS} 层，疑似循环引用`);
}

interface Writer {
  readonly resolver: RefResolver;
  readonly rootId: string;
}

function writeValue(writer: Writer, value: unknown, node: JsonSchemaNode | undefined, depth: number, path: string): string {
  if (value === null) {
    return 'null';
  }
  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      return formatNumber(value, path);
    case 'string':
      return JSON.stringify(value);
    case 'object':
      break;
    default:
      throw new CanonicalError('UNSUPPORTED_VALUE', `不支持的值类型 ${typeof value}`, {
        path,
        hint: '规范化 JSON 只接受 null / boolean / number / string / array / object',
      });
  }
  const resolved = resolveNode(node, writer.resolver, writer.rootId);
  if (Array.isArray(value)) {
    return writeArray(writer, value, resolved, depth, path);
  }
  return writeObject(writer, value as Record<string, unknown>, resolved, depth, path);
}

function writeArray(
  writer: Writer,
  value: readonly unknown[],
  node: JsonSchemaNode | undefined,
  depth: number,
  path: string,
): string {
  if (value.length === 0) {
    return '[]';
  }
  const itemSchema = node?.items;
  const inner = INDENT.repeat(depth + 1);
  const parts = value.map(
    (item, index) => `${inner}${writeValue(writer, item, itemSchema, depth + 1, joinPointer(path, String(index)))}`,
  );
  return `[\n${parts.join(',\n')}\n${INDENT.repeat(depth)}]`;
}

function writeObject(
  writer: Writer,
  value: Record<string, unknown>,
  node: JsonSchemaNode | undefined,
  depth: number,
  path: string,
): string {
  const properties = node?.properties ?? {};
  const declared = Object.keys(properties);
  const present = Object.keys(value).filter((key) => value[key] !== undefined);

  const ordered: string[] = [];
  for (const key of declared) {
    if (present.includes(key)) {
      ordered.push(key);
    }
  }
  const extras = present.filter((key) => !declared.includes(key)).sort();
  ordered.push(...extras);

  const entries = ordered.filter((key) => {
    if (value[key] !== null) {
      return true;
    }
    // 值为 null：只有 Schema 明确允许 null 才写，否则视为缺省字段直接省略。
    const childSchema = resolveNode(properties[key], writer.resolver, writer.rootId);
    return allowsNull(childSchema);
  });

  if (entries.length === 0) {
    return '{}';
  }

  const inner = INDENT.repeat(depth + 1);
  const parts = entries.map((key) => {
    const childSchema = properties[key];
    const child = writeValue(writer, value[key], childSchema, depth + 1, joinPointer(path, key));
    return `${inner}${JSON.stringify(key)}: ${child}`;
  });
  return `{\n${parts.join(',\n')}\n${INDENT.repeat(depth)}}`;
}

/**
 * 序列化为规范化 JSON 文本（末尾带单个换行）。
 *
 * @param schema 可选；提供时 key 顺序取 `properties` 声明顺序。
 * @throws CanonicalError 值为 NaN/Infinity 或无法表示为 JSON。
 */
export function canonicalStringify(
  value: unknown,
  schema?: JsonSchemaNode,
  options: CanonicalOptions = {},
): string {
  const rootId = options.id ?? 'inline.schema.json';
  const resolver = options.resolveRef ?? createLocalResolver(schema, rootId);
  const writer: Writer = { resolver, rootId };
  return `${writeValue(writer, value, schema, 0, '')}\n`;
}

/** 判断文本是否已经是规范化 JSON（解析必须严格通过，且逐字节等于规范化输出）。 */
export function isCanonical(
  text: string,
  schema?: JsonSchemaNode,
  options: CanonicalOptions = {},
): boolean {
  const parsed = parseJsonStrict(text);
  if (!parsed.ok) {
    return false;
  }
  return canonicalStringify(parsed.value, schema, options) === text;
}

export type FormatJsonResult =
  | { readonly ok: true; readonly text: string; readonly changed: boolean }
  | { readonly ok: false; readonly errors: readonly JsonParseIssue[] };

/**
 * 把任意 JSON 文本规范化为规范形式。
 *
 * 解析失败（语法错误 / 重复 key / 数值越界）时返回结构化错误，不抛异常、不做部分修复。
 */
export function formatJson(
  text: string,
  schema?: JsonSchemaNode,
  options: CanonicalOptions = {},
): FormatJsonResult {
  const parsed = parseJsonStrict(text);
  if (!parsed.ok) {
    return { ok: false, errors: parsed.errors };
  }
  const formatted = canonicalStringify(parsed.value, schema, options);
  return { ok: true, text: formatted, changed: formatted !== text };
}
