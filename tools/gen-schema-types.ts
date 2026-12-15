/**
 * Schema → TypeScript 类型生成器（ADR-0005 §2）。
 *
 * - 读取 `specs/*.schema.json`，生成到 `packages/agent-sdk/src/generated/`。
 * - 产物**提交入库、禁止手改**（文件头已注明）。
 * - 输出**确定性**：同样输入产生逐字节相同输出（文件按名排序、无时间戳、声明顺序稳定）。
 * - `--check`：产物与 Schema 不一致时以非零退出码失败（CI / `bun run check:schema-types`）。
 *
 * 用法：`bun run tools/gen-schema-types.ts [--check] [--specs <dir>]`
 *
 * 约束：本脚本只用 `JSON.parse` 读 Schema 文件本身（ADR-0005 允许），
 * 不做运行时转译、不 eval。
 */

import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SPECS_DIR = join(ROOT, 'specs');
const OUT_DIR = join(ROOT, 'packages', 'agent-sdk', 'src', 'generated');
const SCHEMA_SUFFIX = '.schema.json';

const HEADER_LINES = [
  '// ─────────────────────────────────────────────────────────────────────────────',
  '// 本文件由 tools/gen-schema-types.ts 自动生成。',
  '// 禁止手改：修改 specs/ 下的 Schema 后运行 `bun run gen:schema-types` 重新生成。',
  '// 同步检查：`bun run check:schema-types`（产物与 Schema 不一致时以非零退出码失败）。',
  '// ─────────────────────────────────────────────────────────────────────────────',
];

interface SchemaNode {
  readonly [keyword: string]: unknown;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** `asset-ref` → `AssetRef`。 */
export function pascalCase(name: string): string {
  return name
    .split(/[-_\s.]+/)
    .filter((part) => part.length > 0)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');
}

function moduleNameOf(fileName: string): string {
  return fileName.slice(0, -SCHEMA_SUFFIX.length);
}

interface LoadedSchema {
  readonly fileName: string;
  readonly moduleName: string;
  readonly document: SchemaNode;
  readonly rootTypeName: string;
}

function rootTypeNameOf(fileName: string, document: SchemaNode): string {
  const title = document['title'];
  return typeof title === 'string' && title.length > 0 ? title : pascalCase(moduleNameOf(fileName));
}

function defTypeName(rootTypeName: string, defName: string): string {
  return `${rootTypeName}${pascalCase(defName)}`;
}

function literalOf(value: unknown): string {
  if (value === null) {
    return 'null';
  }
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  return 'unknown';
}

function commentBlock(lines: readonly string[], indent: string): string {
  if (lines.length === 0) {
    return '';
  }
  if (lines.length === 1) {
    return `${indent}/** ${lines[0] ?? ''} */\n`;
  }
  return `${indent}/**\n${lines.map((line) => `${indent} * ${line}`.trimEnd()).join('\n')}\n${indent} */\n`;
}

function docLines(node: SchemaNode): string[] {
  const lines: string[] = [];
  const description = node['description'];
  if (typeof description === 'string' && description.length > 0) {
    lines.push(description.replace(/\*\//g, '*\\/'));
  }
  const defaultValue = node['default'];
  if (defaultValue !== undefined) {
    lines.push(`@default ${JSON.stringify(defaultValue)}`);
  }
  if (node['deprecated'] === true) {
    lines.push('@deprecated');
  }
  return lines;
}

interface RefTarget {
  readonly moduleName: string;
  readonly typeName: string;
}

class TypeEmitter {
  private readonly imports = new Map<string, Set<string>>();

  constructor(private readonly schemas: ReadonlyMap<string, LoadedSchema>) {}

  /** 当前文件里引用到的跨文件类型（模块名 → 类型名集合）。 */
  importsOf(fileName: string): Map<string, string[]> {
    const schema = this.schemas.get(fileName);
    const result = new Map<string, string[]>();
    if (schema === undefined) {
      return result;
    }
    for (const [moduleName, names] of this.imports) {
      result.set(moduleName, [...names].sort());
    }
    return result;
  }

  private addImport(moduleName: string, typeName: string): void {
    if (this.imports.has(moduleName)) {
      this.imports.get(moduleName)?.add(typeName);
      return;
    }
    this.imports.set(moduleName, new Set([typeName]));
  }

  private resolveRef(ref: string, fromFile: string): RefTarget {
    const hashIndex = ref.indexOf('#');
    const filePart = hashIndex === -1 ? ref : ref.slice(0, hashIndex);
    const pointer = hashIndex === -1 ? '' : ref.slice(hashIndex + 1);
    const targetFile = filePart === '' ? fromFile : `${filePart.replace(/^\.\//, '')}`;
    const schema = this.schemas.get(targetFile);
    if (schema === undefined) {
      throw new Error(`${fromFile}: 无法解析 $ref "${ref}"（目标文件 ${targetFile} 不在 specs/ 中）`);
    }
    const isExternal = targetFile !== fromFile;
    let typeName: string;
    if (pointer === '' || pointer === '/') {
      typeName = schema.rootTypeName;
    } else {
      const match = /^\/\$defs\/([^/]+)$/.exec(pointer);
      if (match === null) {
        throw new Error(`${fromFile}: 只支持 $ref 到根或 #/$defs/<name>，实际为 "${ref}"`);
      }
      typeName = defTypeName(schema.rootTypeName, decodeURIComponent(match[1] ?? ''));
    }
    if (isExternal) {
      this.addImport(schema.moduleName, typeName);
    }
    return { moduleName: schema.moduleName, typeName };
  }

  private refTypeName(ref: string, fromFile: string): string {
    return this.resolveRef(ref, fromFile).typeName;
  }

  emit(node: SchemaNode, fromFile: string, indent: string): string {
    const ref = node['$ref'];
    if (typeof ref === 'string') {
      return this.refTypeName(ref, fromFile);
    }

    const enumValues = node['enum'];
    if (Array.isArray(enumValues) && enumValues.length > 0) {
      return enumValues.map(literalOf).join(' | ');
    }

    if (Object.prototype.hasOwnProperty.call(node, 'const')) {
      return literalOf(node['const']);
    }

    for (const keyword of ['oneOf', 'anyOf'] as const) {
      const branches = node[keyword];
      if (Array.isArray(branches) && branches.length > 0) {
        return branches
          .map((branch) => this.emit(branch as SchemaNode, fromFile, indent))
          .join(' | ');
      }
    }

    const allOf = node['allOf'];
    if (Array.isArray(allOf) && allOf.length > 0) {
      return allOf
        .map((branch) => `(${this.emit(branch as SchemaNode, fromFile, indent)})`)
        .join(' & ');
    }

    const type = node['type'];
    if (typeof type === 'string') {
      return this.emitSingleType(type, node, fromFile, indent);
    }
    if (Array.isArray(type) && type.length > 0) {
      return type
        .map((name) => this.emitSingleType(String(name), node, fromFile, indent))
        .join(' | ');
    }
    return 'unknown';
  }

  private emitSingleType(typeName: string, node: SchemaNode, fromFile: string, indent: string): string {
    switch (typeName) {
      case 'string':
        return 'string';
      case 'number':
      case 'integer':
        return 'number';
      case 'boolean':
        return 'boolean';
      case 'null':
        return 'null';
      case 'array': {
        const items = node['items'];
        if (items === undefined) {
          return 'unknown[]';
        }
        const itemType = this.emit(items as SchemaNode, fromFile, indent);
        return itemType.includes(' | ') || itemType.includes(' & ') ? `Array<${itemType}>` : `${itemType}[]`;
      }
      case 'object':
        return this.emitObject(node, fromFile, indent);
      default:
        throw new Error(`${fromFile}: 未知 type "${typeName}"`);
    }
  }

  private emitObject(node: SchemaNode, fromFile: string, indent: string): string {
    const properties = isPlainObject(node['properties']) ? node['properties'] : {};
    const required = new Set(
      Array.isArray(node['required']) ? node['required'].filter((key): key is string => typeof key === 'string') : [],
    );
    const additional = node['additionalProperties'];
    const additionalType =
      additional === undefined || additional === false
        ? undefined
        : additional === true
          ? 'unknown'
          : this.emit(additional as SchemaNode, fromFile, indent);

    const declaredKeys = Object.keys(properties);
    if (declaredKeys.length === 0) {
      if (additional === false) {
        return 'Record<string, never>';
      }
      return `Record<string, ${additionalType ?? 'unknown'}>`;
    }

    const inner = `${indent}  `;
    const lines = declaredKeys.map((key) => {
      const child = properties[key] as SchemaNode;
      const docs = commentBlock(docLines(child), inner);
      const optional = required.has(key) ? '' : '?';
      const childType = this.emit(child, fromFile, inner);
      return `${docs}${inner}${JSON.stringify(key)}${optional}: ${childType};`;
    });
    const body = `{\n${lines.join('\n')}\n${indent}}`;
    if (additionalType === undefined) {
      return body;
    }
    return `${body} & Record<string, ${additionalType}>`;
  }
}

function renderFile(schema: LoadedSchema, emitter: TypeEmitter): string {
  const body: string[] = [];

  const root = schema.document;
  body.push(
    `${commentBlock(docLines(root), '')}export type ${schema.rootTypeName} = ${emitter.emit(root, schema.fileName, '')};`,
  );

  const defs = isPlainObject(root['$defs']) ? root['$defs'] : {};
  for (const [defName, defNode] of Object.entries(defs)) {
    body.push('');
    body.push(
      `${commentBlock(docLines(defNode as SchemaNode), '')}export type ${defTypeName(schema.rootTypeName, defName)} = ${emitter.emit(defNode as SchemaNode, schema.fileName, '')};`,
    );
  }

  // import 语句必须在 emit 之后收集：按模块名升序，类型名升序。
  const parts: string[] = [...HEADER_LINES, ''];
  const imports = emitter.importsOf(schema.fileName);
  for (const moduleName of [...imports.keys()].sort()) {
    const names = imports.get(moduleName) ?? [];
    if (names.length === 0) {
      continue;
    }
    parts.push(`import type { ${names.join(', ')} } from './${moduleName}';`);
  }
  if (imports.size > 0) {
    parts.push('');
  }

  parts.push(...body, '');
  return parts.join('\n');
}

function renderIndex(schemas: readonly LoadedSchema[]): string {
  const parts: string[] = [...HEADER_LINES, ''];
  for (const schema of schemas) {
    const names = [schema.rootTypeName];
    const defs = isPlainObject(schema.document['$defs']) ? schema.document['$defs'] : {};
    for (const defName of Object.keys(defs)) {
      names.push(defTypeName(schema.rootTypeName, defName));
    }
    parts.push(`export type { ${names.join(', ')} } from './${schema.moduleName}';`);
  }
  parts.push('');
  return parts.join('\n');
}

export interface GeneratedFile {
  readonly relativePath: string;
  readonly content: string;
}

/** 读取 `specs/` 并生成全部产物（纯函数式：不写盘）。 */
export async function generateSchemaTypes(specsDir: string = SPECS_DIR): Promise<GeneratedFile[]> {
  const fileNames = (await readdir(specsDir)).filter((name) => name.endsWith(SCHEMA_SUFFIX)).sort();
  const schemas = new Map<string, LoadedSchema>();
  for (const fileName of fileNames) {
    const text = await readFile(join(specsDir, fileName), 'utf8');
    const document = JSON.parse(text) as SchemaNode;
    if (!isPlainObject(document)) {
      throw new Error(`${fileName}: Schema 根节点必须是对象`);
    }
    schemas.set(fileName, {
      fileName,
      moduleName: moduleNameOf(fileName),
      document,
      rootTypeName: rootTypeNameOf(fileName, document),
    });
  }

  const ordered = [...schemas.values()];
  const files: GeneratedFile[] = [];
  for (const schema of ordered) {
    const emitter = new TypeEmitter(schemas);
    files.push({ relativePath: `${schema.moduleName}.ts`, content: renderFile(schema, emitter) });
  }
  files.push({ relativePath: 'index.ts', content: renderIndex(ordered) });
  return files;
}

async function main(): Promise<number> {
  const check = process.argv.includes('--check');
  const specsFlagIndex = process.argv.indexOf('--specs');
  const specsDir =
    specsFlagIndex === -1 ? SPECS_DIR : resolve(process.argv[specsFlagIndex + 1] ?? SPECS_DIR);
  const files = await generateSchemaTypes(specsDir);

  if (!check) {
    await mkdir(OUT_DIR, { recursive: true });
    for (const file of files) {
      await writeFile(join(OUT_DIR, file.relativePath), file.content, 'utf8');
    }
    process.stdout.write(`gen-schema-types: 写入 ${files.length} 个文件 → packages/agent-sdk/src/generated/\n`);
    return 0;
  }

  const mismatched: string[] = [];
  for (const file of files) {
    let existing: string;
    try {
      existing = await readFile(join(OUT_DIR, file.relativePath), 'utf8');
    } catch {
      mismatched.push(`${file.relativePath}（缺失）`);
      continue;
    }
    if (existing !== file.content) {
      mismatched.push(`${file.relativePath}（与 Schema 不一致）`);
    }
  }
  const expected = new Set(files.map((file) => file.relativePath));
  const actual = (await readdir(OUT_DIR).catch(() => [] as string[])).filter((name) => name.endsWith('.ts'));
  for (const name of actual) {
    if (!expected.has(name)) {
      mismatched.push(`${name}（Schema 已删除，产物多余）`);
    }
  }

  if (mismatched.length > 0) {
    process.stderr.write(`gen-schema-types --check: 以下产物需要重新生成：\n  ${mismatched.join('\n  ')}\n`);
    process.stderr.write('请运行 `bun run gen:schema-types`\n');
    return 1;
  }
  process.stdout.write(`gen-schema-types --check: ${files.length} 个产物与 specs/ 一致\n`);
  return 0;
}

if (import.meta.main) {
  process.exitCode = await main();
}
