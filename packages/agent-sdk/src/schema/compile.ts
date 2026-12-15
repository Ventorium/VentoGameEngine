/**
 * JSON Schema 子集校验器（draft 2020-12 关键字子集）。
 *
 * 决策依据：ADR-0014 §1 —— **不引入任何第三方 JSON Schema 库**（许可证审查 + 体积 +
 * 需要 JSON Pointer 级的 AI 友好报错），手写子集实现。
 *
 * 硬性策略：
 * - **Schema 编译期**：出现 `SUPPORTED_KEYWORDS` 之外的关键字必须抛 `SchemaError`，
 *   绝不静默忽略（静默忽略会让 Schema 悄悄失去约束力）。
 * - **数据校验期**：不抛异常，返回结构化 `SchemaIssue[]`。
 * - `$ref` 只支持本地 JSON Pointer（`#/$defs/x`）与相对文件路径（`./asset-ref.schema.json`，
 *   可带 `#/...` 片段）；**网络 URI 一律不支持**。
 */

import { jsonEquals } from './equals';
import { joinPointer, resolvePointer } from './pointer';
import {
  SUPPORTED_DIALECT,
  SUPPORTED_KEYWORDS,
  SchemaError,
  type JsonSchemaNode,
  type JsonSchemaTypeName,
  type SchemaErrorCode,
  type SchemaIssue,
} from './types';

/** Schema 节点 + 它所属文件的 id（用于解析相对 `$ref`）。 */
export interface SchemaLocation {
  readonly node: JsonSchemaNode;
  readonly id: string;
}

/** `$ref` 解析器：`ref` 是 `$ref` 的原始字符串，`fromId` 是发起引用的 Schema 文件 id。 */
export type RefResolver = (ref: string, fromId: string) => SchemaLocation;

export interface CompileOptions {
  /** 该 Schema 的标识（通常是文件名，如 `scene.schema.json`），用于解析相对 `$ref`。 */
  readonly id?: string;
  /** 缺省时只支持本地 `#/...` 指针。跨文件引用必须提供（如 `SchemaRegistry.resolveRef`）。 */
  readonly resolveRef?: RefResolver;
}

export interface CompiledSchema {
  readonly id: string;
  readonly root: JsonSchemaNode;
  /** 校验数据，返回 issue 列表（空数组表示通过）。数据有问题**不抛异常**。 */
  validate(value: unknown): readonly SchemaIssue[];
}

const ANNOTATION_KEYWORDS: ReadonlySet<string> = new Set([
  '$schema',
  '$id',
  'title',
  'description',
  'deprecated',
  'default',
  'examples',
  'version',
]);

const SUPPORTED_SET: ReadonlySet<string> = new Set(SUPPORTED_KEYWORDS);

const TYPE_NAMES: ReadonlySet<string> = new Set([
  'string',
  'number',
  'integer',
  'boolean',
  'object',
  'array',
  'null',
]);

const NUMERIC_KEYWORDS = [
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'minLength',
  'maxLength',
  'minItems',
  'maxItems',
] as const;

const DEFAULT_ID = 'inline.schema.json';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fail(
  code: SchemaErrorCode,
  id: string,
  schemaPath: string,
  keyword: string,
  message: string,
  hint?: string,
): never {
  throw new SchemaError(code, `${id}#${schemaPath}: [${keyword}] ${message}`, {
    schemaId: id,
    schemaPath,
    keyword,
    ...(hint === undefined ? {} : { hint }),
  });
}

/** 只解析本地 `#/...` 指针的缺省 resolver。 */
function createLocalResolver(root: JsonSchemaNode, rootId: string): RefResolver {
  return (ref: string): SchemaLocation => {
    if (!ref.startsWith('#')) {
      throw new SchemaError(
        'SCHEMA_REF_UNRESOLVED',
        `${rootId}: [${'$ref'}] 跨文件引用 "${ref}" 需要 SchemaRegistry`,
        {
          schemaId: rootId,
          keyword: '$ref',
          hint: '用 SchemaRegistry.load(specsDir) 加载 specs/ 后再校验，或只使用本地 #/ 指针',
        },
      );
    }
    const pointer = ref.slice(1);
    const resolved = resolvePointer(root, pointer);
    if (!resolved.found || !isPlainObject(resolved.value)) {
      throw new SchemaError(
        'SCHEMA_REF_UNRESOLVED',
        `${rootId}#${pointer}: [$ref] 指向的 Schema 节点不存在或不是对象`,
        { schemaId: rootId, schemaPath: pointer, keyword: '$ref' },
      );
    }
    return { node: resolved.value as JsonSchemaNode, id: rootId };
  };
}

/**
 * 编译期结构检查：递归遍历 Schema（**不展开 `$ref`**），发现不支持的关键字或非法取值即抛错。
 */
function checkNode(node: unknown, id: string, schemaPath: string, resolver: RefResolver): void {
  if (!isPlainObject(node)) {
    fail(
      'SCHEMA_INVALID',
      id,
      schemaPath,
      '',
      'Schema 节点必须是对象',
      '本校验器不支持 boolean schema（true/false）',
    );
  }

  for (const keyword of Object.keys(node)) {
    if (!SUPPORTED_SET.has(keyword)) {
      fail(
        'SCHEMA_UNSUPPORTED_KEYWORD',
        id,
        joinPointer(schemaPath, keyword),
        keyword,
        `不支持的关键字 "${keyword}"`,
        `校验器只支持：${SUPPORTED_KEYWORDS.join(' ')}；请在 specs/ 的 Schema 里移除该关键字或先扩展校验器`,
      );
    }
  }

  const schema = node as JsonSchemaNode;

  if (schema.$schema !== undefined && schema.$schema !== SUPPORTED_DIALECT) {
    fail(
      'SCHEMA_DIALECT_MISMATCH',
      id,
      joinPointer(schemaPath, '$schema'),
      '$schema',
      `只支持 ${SUPPORTED_DIALECT}，实际为 ${schema.$schema}`,
    );
  }

  if (schema.$ref !== undefined) {
    for (const keyword of Object.keys(node)) {
      if (keyword !== '$ref' && !ANNOTATION_KEYWORDS.has(keyword)) {
        fail(
          'SCHEMA_INVALID',
          id,
          joinPointer(schemaPath, keyword),
          keyword,
          `"$ref" 节点不能同时出现约束关键字 "${keyword}"（仅允许注解关键字）`,
          '把约束写进被引用的 Schema 里，或去掉 $ref 改为内联',
        );
      }
    }
    checkRefChain(schema.$ref, id, joinPointer(schemaPath, '$ref'), resolver);
  }

  if (schema.type !== undefined) {
    const rawType: unknown = schema.type;
    const names: readonly unknown[] = Array.isArray(rawType) ? rawType : [rawType];
    if (names.length === 0) {
      fail('SCHEMA_INVALID', id, joinPointer(schemaPath, 'type'), 'type', 'type 必须是类型名或非空类型名数组');
    }
    for (const name of names) {
      if (typeof name !== 'string' || !TYPE_NAMES.has(name)) {
        fail(
          'SCHEMA_INVALID',
          id,
          joinPointer(schemaPath, 'type'),
          'type',
          `未知类型名 ${JSON.stringify(name) ?? 'undefined'}`,
          `可用类型名：${[...TYPE_NAMES].join(' ')}`,
        );
      }
    }
  }

  if (schema.enum !== undefined && !Array.isArray(schema.enum)) {
    fail('SCHEMA_INVALID', id, joinPointer(schemaPath, 'enum'), 'enum', 'enum 必须是数组');
  }

  if (schema.required !== undefined) {
    if (!Array.isArray(schema.required) || schema.required.some((key) => typeof key !== 'string')) {
      fail(
        'SCHEMA_INVALID',
        id,
        joinPointer(schemaPath, 'required'),
        'required',
        'required 必须是字符串数组',
      );
    }
  }

  for (const keyword of NUMERIC_KEYWORDS) {
    const bound = schema[keyword];
    if (bound !== undefined && (typeof bound !== 'number' || !Number.isFinite(bound))) {
      fail(
        'SCHEMA_INVALID',
        id,
        joinPointer(schemaPath, keyword),
        keyword,
        `${keyword} 必须是有限数字`,
      );
    }
  }

  for (const keyword of ['uniqueItems', 'deprecated'] as const) {
    const flag = schema[keyword];
    if (flag !== undefined && typeof flag !== 'boolean') {
      fail('SCHEMA_INVALID', id, joinPointer(schemaPath, keyword), keyword, `${keyword} 必须是 boolean`);
    }
  }

  if (schema.pattern !== undefined) {
    if (typeof schema.pattern !== 'string') {
      fail('SCHEMA_INVALID', id, joinPointer(schemaPath, 'pattern'), 'pattern', 'pattern 必须是字符串');
    }
    try {
      new RegExp(schema.pattern);
    } catch (error) {
      fail(
        'SCHEMA_INVALID',
        id,
        joinPointer(schemaPath, 'pattern'),
        'pattern',
        `pattern 不是合法正则：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  for (const keyword of ['oneOf', 'anyOf', 'allOf'] as const) {
    const branches = schema[keyword];
    if (branches === undefined) {
      continue;
    }
    if (!Array.isArray(branches) || branches.length === 0) {
      fail('SCHEMA_INVALID', id, joinPointer(schemaPath, keyword), keyword, `${keyword} 必须是非空数组`);
    }
    branches.forEach((branch, index) => {
      checkNode(branch, id, joinPointer(schemaPath, keyword, String(index)), resolver);
    });
  }

  if (schema.properties !== undefined) {
    if (!isPlainObject(schema.properties)) {
      fail('SCHEMA_INVALID', id, joinPointer(schemaPath, 'properties'), 'properties', 'properties 必须是对象');
    }
    for (const [name, child] of Object.entries(schema.properties)) {
      checkNode(child, id, joinPointer(schemaPath, 'properties', name), resolver);
    }
  }

  if (schema.$defs !== undefined) {
    if (!isPlainObject(schema.$defs)) {
      fail('SCHEMA_INVALID', id, joinPointer(schemaPath, '$defs'), '$defs', '$defs 必须是对象');
    }
    for (const [name, child] of Object.entries(schema.$defs)) {
      checkNode(child, id, joinPointer(schemaPath, '$defs', name), resolver);
    }
  }

  if (schema.items !== undefined) {
    checkNode(schema.items, id, joinPointer(schemaPath, 'items'), resolver);
  }

  if (schema.additionalProperties !== undefined && typeof schema.additionalProperties !== 'boolean') {
    checkNode(schema.additionalProperties, id, joinPointer(schemaPath, 'additionalProperties'), resolver);
  }
}

/**
 * 编译期循环引用检测。
 *
 * 只沿「纯 `$ref` 链」前进：若引用目标是纯 `$ref` 节点（无约束关键字），说明它不会让数据下降，
 * 继续展开就是无限循环 —— 明确报错。`items: { $ref: "#" }` 这类递归不会命中，
 * 因为引用目标本身带约束关键字（数据会先下降到子节点再展开）。
 */
function checkRefChain(ref: string, id: string, schemaPath: string, resolver: RefResolver): void {
  const seen = new Set<string>();
  let currentRef = ref;
  let currentId = id;
  for (;;) {
    const key = `${currentId}|${currentRef}`;
    if (seen.has(key)) {
      fail(
        'SCHEMA_REF_CYCLE',
        currentId,
        schemaPath,
        '$ref',
        `检测到循环引用：${[...seen, key].map((entry) => entry.replace('|', ' → ')).join(' , ')}`,
        '$ref 链在同一数据节点上无限展开；请让引用目标携带约束关键字（使数据下降）或打断引用',
      );
    }
    seen.add(key);
    const location = resolver(currentRef, currentId);
    const target = location.node;
    if (target.$ref === undefined) {
      return;
    }
    currentRef = target.$ref;
    currentId = location.id;
  }
}

function describeValue(value: unknown): string {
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

function matchesType(value: unknown, name: JsonSchemaTypeName): boolean {
  switch (name) {
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'object':
      return isPlainObject(value);
    case 'array':
      return Array.isArray(value);
    case 'null':
      return value === null;
    default:
      return false;
  }
}

function codePointLength(text: string): number {
  // JSON Schema 规定按 Unicode 码点计数，不是 UTF-16 码元。
  return [...text].length;
}

interface ValidateContext {
  readonly resolver: RefResolver;
  readonly issues: SchemaIssue[];
}

function pushIssue(
  ctx: ValidateContext,
  path: string,
  schemaPath: string,
  message: string,
  hint?: string,
): void {
  ctx.issues.push({
    code: 'SCHEMA_VIOLATION',
    path,
    message,
    schemaPath,
    ...(hint === undefined ? {} : { hint }),
  });
}

function validateNode(
  ctx: ValidateContext,
  location: SchemaLocation,
  value: unknown,
  dataPath: string,
  schemaPath: string,
  refChain: readonly string[],
): void {
  const { node, id } = location;

  if (node.$ref !== undefined) {
    const key = `${id}|${node.$ref}`;
    if (refChain.includes(key)) {
      throw new SchemaError(
        'SCHEMA_REF_CYCLE',
        `${id}#${schemaPath}: [$ref] 校验时检测到循环引用 ${key.replace('|', ' → ')}`,
        { schemaId: id, schemaPath, keyword: '$ref' },
      );
    }
    const target = ctx.resolver(node.$ref, id);
    validateNode(ctx, target, value, dataPath, joinPointer(schemaPath, '$ref'), [...refChain, key]);
    return;
  }

  if (node.type !== undefined) {
    const names = typeof node.type === 'string' ? [node.type] : node.type;
    const matched = names.some((name) => matchesType(value, name));
    if (!matched) {
      pushIssue(
        ctx,
        dataPath,
        joinPointer(schemaPath, 'type'),
        `expected ${names.join(' | ')}, got ${describeValue(value)}`,
        `该位置必须符合 ${names.join(' | ')}`,
      );
    }
  }

  if (node.const !== undefined && !jsonEquals(value, node.const)) {
    pushIssue(
      ctx,
      dataPath,
      joinPointer(schemaPath, 'const'),
      `expected constant ${JSON.stringify(node.const)}, got ${JSON.stringify(value) ?? 'undefined'}`,
    );
  }

  if (node.enum !== undefined && !node.enum.some((candidate) => jsonEquals(value, candidate))) {
    pushIssue(
      ctx,
      dataPath,
      joinPointer(schemaPath, 'enum'),
      `value ${JSON.stringify(value) ?? 'undefined'} is not one of [${node.enum
        .map((candidate) => JSON.stringify(candidate) ?? 'undefined')
        .join(', ')}]`,
      `可用取值：${node.enum.map((candidate) => JSON.stringify(candidate) ?? 'undefined').join(' | ')}`,
    );
  }

  if (typeof value === 'number') {
    if (node.minimum !== undefined && value < node.minimum) {
      pushIssue(ctx, dataPath, joinPointer(schemaPath, 'minimum'), `value ${value} < minimum ${node.minimum}`);
    }
    if (node.maximum !== undefined && value > node.maximum) {
      pushIssue(ctx, dataPath, joinPointer(schemaPath, 'maximum'), `value ${value} > maximum ${node.maximum}`);
    }
    if (node.exclusiveMinimum !== undefined && value <= node.exclusiveMinimum) {
      pushIssue(
        ctx,
        dataPath,
        joinPointer(schemaPath, 'exclusiveMinimum'),
        `value ${value} <= exclusiveMinimum ${node.exclusiveMinimum}`,
      );
    }
    if (node.exclusiveMaximum !== undefined && value >= node.exclusiveMaximum) {
      pushIssue(
        ctx,
        dataPath,
        joinPointer(schemaPath, 'exclusiveMaximum'),
        `value ${value} >= exclusiveMaximum ${node.exclusiveMaximum}`,
      );
    }
  }

  if (typeof value === 'string') {
    if (node.minLength !== undefined && codePointLength(value) < node.minLength) {
      pushIssue(
        ctx,
        dataPath,
        joinPointer(schemaPath, 'minLength'),
        `string length ${codePointLength(value)} < minLength ${node.minLength}`,
      );
    }
    if (node.maxLength !== undefined && codePointLength(value) > node.maxLength) {
      pushIssue(
        ctx,
        dataPath,
        joinPointer(schemaPath, 'maxLength'),
        `string length ${codePointLength(value)} > maxLength ${node.maxLength}`,
      );
    }
    if (node.pattern !== undefined && !new RegExp(node.pattern).test(value)) {
      pushIssue(
        ctx,
        dataPath,
        joinPointer(schemaPath, 'pattern'),
        `string ${JSON.stringify(value)} does not match pattern ${node.pattern}`,
        `该字符串必须匹配正则 ${node.pattern}`,
      );
    }
  }

  if (Array.isArray(value)) {
    if (node.minItems !== undefined && value.length < node.minItems) {
      pushIssue(
        ctx,
        dataPath,
        joinPointer(schemaPath, 'minItems'),
        `array length ${value.length} < minItems ${node.minItems}`,
      );
    }
    if (node.maxItems !== undefined && value.length > node.maxItems) {
      pushIssue(
        ctx,
        dataPath,
        joinPointer(schemaPath, 'maxItems'),
        `array length ${value.length} > maxItems ${node.maxItems}`,
      );
    }
    if (node.uniqueItems === true) {
      for (let i = 0; i < value.length; i += 1) {
        for (let j = i + 1; j < value.length; j += 1) {
          if (jsonEquals(value[i], value[j])) {
            pushIssue(
              ctx,
              dataPath,
              joinPointer(schemaPath, 'uniqueItems'),
              `duplicate items at index ${i} and ${j}: ${JSON.stringify(value[i]) ?? 'undefined'}`,
              'uniqueItems 要求数组元素两两不同',
            );
          }
        }
      }
    }
    if (node.items !== undefined) {
      for (let index = 0; index < value.length; index += 1) {
        validateNode(
          ctx,
          { node: node.items, id },
          value[index],
          joinPointer(dataPath, String(index)),
          joinPointer(schemaPath, 'items'),
          [],
        );
      }
    }
  }

  if (isPlainObject(value)) {
    if (node.required !== undefined) {
      for (const key of node.required) {
        if (!Object.prototype.hasOwnProperty.call(value, key)) {
          pushIssue(
            ctx,
            joinPointer(dataPath, key),
            joinPointer(schemaPath, 'required'),
            `missing required property "${key}"`,
            `必填字段缺失：${key}`,
          );
        }
      }
    }

    const declared = node.properties ?? {};
    for (const [key, child] of Object.entries(declared)) {
      if (Object.prototype.hasOwnProperty.call(value, key)) {
        validateNode(
          ctx,
          { node: child, id },
          value[key],
          joinPointer(dataPath, key),
          joinPointer(schemaPath, 'properties', key),
          [],
        );
      }
    }

    if (node.additionalProperties !== undefined) {
      for (const key of Object.keys(value)) {
        if (Object.prototype.hasOwnProperty.call(declared, key)) {
          continue;
        }
        if (node.additionalProperties === false) {
          pushIssue(
            ctx,
            joinPointer(dataPath, key),
            joinPointer(schemaPath, 'additionalProperties'),
            `property "${key}" is not allowed`,
            `Schema 未声明该字段；如需扩展请在 specs/ 对应 Schema 的 properties 里声明并升 version`,
          );
          continue;
        }
        if (node.additionalProperties !== true) {
          validateNode(
            ctx,
            { node: node.additionalProperties, id },
            value[key],
            joinPointer(dataPath, key),
            joinPointer(schemaPath, 'additionalProperties'),
            [],
          );
        }
      }
    }
  }

  for (const keyword of ['allOf', 'anyOf', 'oneOf'] as const) {
    const branches = node[keyword];
    if (branches === undefined) {
      continue;
    }
    const results = branches.map((branch) => {
      const branchCtx: ValidateContext = { resolver: ctx.resolver, issues: [] };
      validateNode(branchCtx, { node: branch, id }, value, dataPath, joinPointer(schemaPath, keyword), []);
      return branchCtx.issues;
    });
    const passed = results.filter((issues) => issues.length === 0).length;
    if (keyword === 'allOf') {
      for (const issues of results) {
        ctx.issues.push(...issues);
      }
      continue;
    }
    if (keyword === 'anyOf' && passed === 0) {
      pushIssue(
        ctx,
        dataPath,
        joinPointer(schemaPath, keyword),
        `no branch of anyOf matched (${branches.length} branches)`,
        summarizeBranches(results),
      );
      continue;
    }
    if (keyword === 'oneOf' && passed !== 1) {
      pushIssue(
        ctx,
        dataPath,
        joinPointer(schemaPath, keyword),
        passed === 0
          ? `no branch of oneOf matched (${branches.length} branches)`
          : `${passed} branches of oneOf matched, expected exactly 1`,
        summarizeBranches(results),
      );
    }
  }
}

function summarizeBranches(results: readonly (readonly SchemaIssue[])[]): string | undefined {
  const closest = results.reduce<readonly SchemaIssue[] | undefined>((best, issues) => {
    if (issues.length === 0) {
      return best;
    }
    if (best === undefined || issues.length < best.length) {
      return issues;
    }
    return best;
  }, undefined);
  const first = closest?.[0];
  if (first === undefined) {
    return undefined;
  }
  return `最接近的分支仍失败于 ${first.path === '' ? '(root)' : first.path}：${first.message}`;
}

/**
 * 编译 Schema：结构检查 + `$ref` 可达性检查。
 *
 * @throws SchemaError Schema 本身有问题（不支持的关键字、$ref 解析不到、循环引用……）。
 */
export function compileSchema(schema: unknown, options: CompileOptions = {}): CompiledSchema {
  const id = options.id ?? DEFAULT_ID;
  const root = schema;
  if (!isPlainObject(root)) {
    fail('SCHEMA_INVALID', id, '', '', 'Schema 根节点必须是对象');
  }
  const resolver = options.resolveRef ?? createLocalResolver(root as JsonSchemaNode, id);
  checkNode(root, id, '', resolver);

  const typedRoot = root as JsonSchemaNode;
  return {
    id,
    root: typedRoot,
    validate(value: unknown): readonly SchemaIssue[] {
      const ctx: ValidateContext = { resolver, issues: [] };
      validateNode(ctx, { node: typedRoot, id }, value, '', '', []);
      return ctx.issues;
    },
  };
}

/**
 * 校验数据。
 *
 * @returns 结构化 issue 列表；空数组表示通过。**数据有问题不抛异常**，
 *          只有 Schema 本身有问题才抛 `SchemaError`。
 */
export function validate(
  value: unknown,
  schema: unknown,
  options: CompileOptions = {},
): readonly SchemaIssue[] {
  return compileSchema(schema, options).validate(value);
}
