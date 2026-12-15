/**
 * Schema 注册表：从 `specs/` 目录加载并缓存 Schema，按 id / 文件名取用，并解析 `$ref`。
 *
 * 约束（ADR-0014 §1）：`$ref` 只支持本地 JSON Pointer 与**相对文件路径**，
 * 网络 URI 一律不支持（跨文件引用必须是 `./asset-ref.schema.json` 这种相对路径）。
 */

import { readdir, readFile } from 'node:fs/promises';
import { posix } from 'node:path';

import { compileSchema, type CompiledSchema, type RefResolver, type SchemaLocation } from './compile';
import { resolvePointer } from './pointer';
import { SchemaError, type JsonSchemaNode } from './types';

const SCHEMA_SUFFIX = '.schema.json';

interface RawSchemaEntry {
  readonly id: string;
  readonly document: unknown;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 把 `fromId` 所在目录与相对路径拼成规范化 id（POSIX）。 */
function resolveRelativeId(refFile: string, fromId: string): string {
  const base = posix.dirname(fromId);
  const joined = base === '.' ? refFile : posix.join(base, refFile);
  return posix.normalize(joined);
}

/**
 * Schema 注册表。
 *
 * 用法：
 * ```ts
 * const registry = await SchemaRegistry.load(specsDir);
 * const issues = registry.get('scene.schema.json').validate(sceneData);
 * ```
 */
export class SchemaRegistry {
  private readonly raw = new Map<string, RawSchemaEntry>();
  private readonly compiled = new Map<string, CompiledSchema>();

  /** 注册一个内存 Schema（组件 Schema、测试夹具）。 */
  register(id: string, document: unknown): void {
    this.raw.set(id, { id, document });
    this.compiled.delete(id);
  }

  /**
   * 从目录加载全部 `*.schema.json`。
   *
   * 只做读取与缓存；Schema 本身的结构问题在首次 `get()` 编译时抛 `SchemaError`。
   */
  static async load(specsDir: string): Promise<SchemaRegistry> {
    const registry = new SchemaRegistry();
    const names = (await readdir(specsDir)).filter((name) => name.endsWith(SCHEMA_SUFFIX)).sort();
    for (const name of names) {
      const text = await readFile(posix.join(specsDir, name), 'utf8');
      registry.raw.set(name, { id: name, document: JSON.parse(text) as unknown });
    }
    return registry;
  }

  /** 已注册的 Schema id 列表（升序）。 */
  listIds(): string[] {
    return [...this.raw.keys()].sort();
  }

  has(id: string): boolean {
    return this.raw.has(id);
  }

  find(id: string): CompiledSchema | undefined {
    if (!this.raw.has(id)) {
      return undefined;
    }
    const cached = this.compiled.get(id);
    if (cached !== undefined) {
      return cached;
    }
    const entry = this.raw.get(id);
    if (entry === undefined) {
      return undefined;
    }
    const result = compileSchema(entry.document, { id, resolveRef: this.resolveRef });
    this.compiled.set(id, result);
    return result;
  }

  /** 取已编译 Schema，缺失时抛 `SCHEMA_NOT_FOUND`。 */
  get(id: string): CompiledSchema {
    const result = this.find(id);
    if (result === undefined) {
      throw new SchemaError('SCHEMA_NOT_FOUND', `未注册的 Schema：${id}`, {
        schemaId: id,
        hint: `已注册：${this.listIds().join(' ') || '(空)'}`,
      });
    }
    return result;
  }

  /** 原始 Schema 文档（未经编译），供生成器与调试使用。 */
  getDocument(id: string): unknown {
    const entry = this.raw.get(id);
    if (entry === undefined) {
      throw new SchemaError('SCHEMA_NOT_FOUND', `未注册的 Schema：${id}`, { schemaId: id });
    }
    return entry.document;
  }

  /**
   * 解析 `$ref`。
   *
   * 支持：本地指针（`#/$defs/x`）、相对文件路径（`./asset-ref.schema.json`、
   * `../x/y.schema.json#/defs/z`）。**不支持网络 URI**。
   */
  readonly resolveRef: RefResolver = (ref: string, fromId: string): SchemaLocation => {
    if (/^[a-z][a-z0-9+.-]*:/i.test(ref)) {
      throw new SchemaError(
        'SCHEMA_REF_UNRESOLVED',
        `${fromId}: [$ref] 不支持网络 URI "${ref}"`,
        {
          schemaId: fromId,
          keyword: '$ref',
          hint: '跨文件引用必须用相对路径，例如 "./asset-ref.schema.json"',
        },
      );
    }

    const hashIndex = ref.indexOf('#');
    const filePart = hashIndex === -1 ? ref : ref.slice(0, hashIndex);
    const fragment = hashIndex === -1 ? '' : ref.slice(hashIndex + 1);

    const targetId = filePart === '' ? fromId : resolveRelativeId(filePart, fromId);
    const entry = this.raw.get(targetId);
    if (entry === undefined) {
      throw new SchemaError(
        'SCHEMA_REF_UNRESOLVED',
        `${fromId}: [$ref] 找不到 Schema 文件 "${ref}"（解析为 id "${targetId}"）`,
        {
          schemaId: fromId,
          keyword: '$ref',
          hint: `已注册：${this.listIds().join(' ') || '(空)'}`,
        },
      );
    }

    const resolved = resolvePointer(entry.document, fragment);
    if (!resolved.found || !isPlainObject(resolved.value)) {
      throw new SchemaError(
        'SCHEMA_REF_UNRESOLVED',
        `${targetId}#${fragment}: [$ref] 指向的 Schema 节点不存在或不是对象`,
        { schemaId: targetId, schemaPath: fragment, keyword: '$ref' },
      );
    }
    return { node: resolved.value as JsonSchemaNode, id: targetId };
  };
}
