/**
 * Schema 访问辅助：把 `SchemaRegistry` 接到「序列化 / 校验」上。
 *
 * 约束（AGENTS.md 红线 15、ADR-0014 §2）：
 * - **所有项目 JSON 写盘必须经 `canonicalStringify`**；
 * - **所有项目 JSON 读盘必须经 `parseJsonStrict`**；
 * - Schema 自身有问题（编译期 `SchemaError`）属于基础设施错误 → `INTERNAL_ERROR`，不静默。
 */

import { CanonicalError, canonicalStringify, type CanonicalOptions } from '../json/canonical';
import { parseJsonStrict, type JsonParseIssue } from '../json/parse';
import { isSchemaError, type JsonSchemaNode, type SchemaIssue } from '../schema/types';
import type { SchemaRegistry } from '../schema/registry';

import { projectError, type ProjectError } from './errors';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 取 Schema 根节点（用于 canonical key 顺序）。 */
export function schemaRootOf(registry: SchemaRegistry, schemaId: string | undefined): JsonSchemaNode | undefined {
  if (schemaId === undefined || !registry.has(schemaId)) {
    return undefined;
  }
  const document = registry.getDocument(schemaId);
  return isPlainObject(document) ? (document as JsonSchemaNode) : undefined;
}

/** canonical 序列化选项（跨文件 `$ref` 由 registry 解析）。 */
export function canonicalOptionsOf(registry: SchemaRegistry, schemaId: string | undefined): CanonicalOptions {
  return {
    ...(schemaId === undefined ? {} : { id: schemaId }),
    resolveRef: registry.resolveRef,
  };
}

/** 把 JSON 解析 issue 映射为 ProjectError（行列号进 message，指针进 pointer）。 */
export function parseIssuesToErrors(path: string, issues: readonly JsonParseIssue[]): ProjectError[] {
  return issues.map((issue) =>
    projectError('SCHEMA_VIOLATION', `JSON 无法解析：${issue.line}:${issue.column} ${issue.message}`, {
      path,
      pointer: issue.path,
      ...(issue.hint === undefined ? {} : { hint: issue.hint }),
    }),
  );
}

/** 把 Schema issue 映射为 ProjectError。 */
export function schemaIssuesToErrors(path: string, issues: readonly SchemaIssue[]): ProjectError[] {
  return issues.map((issue) =>
    projectError('SCHEMA_VIOLATION', issue.message, {
      path,
      pointer: issue.path,
      ...(issue.hint === undefined ? {} : { hint: issue.hint }),
    }),
  );
}

export type StringifyResult =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly errors: readonly ProjectError[] };

/** 规范化序列化项目 JSON（写盘唯一出口）。 */
export function stringifyProjectJson(
  registry: SchemaRegistry,
  schemaId: string | undefined,
  value: unknown,
  path: string,
): StringifyResult {
  try {
    const text = canonicalStringify(value, schemaRootOf(registry, schemaId), canonicalOptionsOf(registry, schemaId));
    return { ok: true, text };
  } catch (error) {
    if (error instanceof CanonicalError) {
      const code = error.code === 'REF_UNRESOLVED' ? 'INTERNAL_ERROR' : 'VALIDATION_FAILED';
      return {
        ok: false,
        errors: [
          projectError(code, `无法序列化为规范化 JSON：${error.message}`, {
            path,
            pointer: error.path ?? '',
            ...(error.hint === undefined ? {} : { hint: error.hint }),
          }),
        ],
      };
    }
    return {
      ok: false,
      errors: [
        projectError('INTERNAL_ERROR', `序列化时发生未预期错误：${error instanceof Error ? error.message : String(error)}`, {
          path,
        }),
      ],
    };
  }
}

/** 用 `specs/` 的 Schema 校验数据；Schema 本身有问题时返回 `INTERNAL_ERROR`。 */
export function validateProjectJson(
  registry: SchemaRegistry,
  schemaId: string,
  value: unknown,
  path: string,
): ProjectError[] {
  try {
    const compiled = registry.get(schemaId);
    return schemaIssuesToErrors(path, compiled.validate(value));
  } catch (error) {
    if (isSchemaError(error)) {
      return [
        projectError('INTERNAL_ERROR', `Schema 不可用：${error.message}`, {
          path,
          hint: error.hint ?? '检查 specs/ 下的 Schema 是否与校验器支持的关键字一致',
        }),
      ];
    }
    return [
      projectError('INTERNAL_ERROR', `校验时发生未预期错误：${error instanceof Error ? error.message : String(error)}`, {
        path,
      }),
    ];
  }
}

/** 严格解析项目 JSON 文本。 */
export function parseProjectJson(
  text: string,
  path: string,
): { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly errors: readonly ProjectError[] } {
  const parsed = parseJsonStrict(text);
  if (!parsed.ok) {
    return { ok: false, errors: parseIssuesToErrors(path, parsed.errors) };
  }
  return { ok: true, value: parsed.value };
}

/** Schema 声明的 `version`（受支持的文件格式版本）；读不到时返回 `undefined`。 */
export function supportedVersionOf(registry: SchemaRegistry, schemaId: string | undefined): number | undefined {
  const root = schemaRootOf(registry, schemaId);
  return typeof root?.version === 'number' ? root.version : undefined;
}
