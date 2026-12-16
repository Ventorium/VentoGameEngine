/**
 * `@ventogame/remote-assets` 模块边界静态扫描。
 *
 * 用 TypeScript 编译器 API 解析 `packages/remote-assets/src` 真实源码（注释不参与字符串字面量检查）：
 * - 只允许 `@ventogame/platform-services`（类型/常量）与包内相对导入；
 * - 禁止 node: / 第三方 / 其他 @ventogame 包；
 * - 无 DOM / 平台全局标识符；`globalThis.fetch` 结构化访问只允许出现在 `http-transport.ts`；
 * - 无 DOM 类型引用、无 `any`、无 @ts-ignore / @ts-expect-error / @ts-nocheck；
 * - 无渠道名、无定时器/随机/时间/动态代码；
 * - package.json / tsconfig.json 依赖与 lib 约束。
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import * as ts from 'typescript';

import * as remoteAssets from '../packages/remote-assets/src/index';

const repoRoot = resolve(import.meta.dir, '..');
const packageDir = join(repoRoot, 'packages', 'remote-assets');
const srcDir = join(packageDir, 'src');

const ALLOWED_EXTERNAL_MODULES = new Set(['@ventogame/platform-services']);

const PLATFORM_GLOBAL_NAMES = new Set([
  'wx',
  'tt',
  'document',
  'window',
  'navigator',
  'localStorage',
  'sessionStorage',
  'fetch',
  'XMLHttpRequest',
  'WebSocket',
  'Worker',
  'process',
  'Bun',
  'Deno',
  'require',
  'module',
  'exports',
  'console',
  'TextEncoder',
  'TextDecoder',
]);

const CHANNEL_NAME_PATTERN =
  /\b(wechat|weixin|poki|adsense|crazygames|gamedistribution|yandex|playgama|admob|douyin|bytedance)\b/i;

const FORBIDDEN_TYPE_PATTERNS: readonly { readonly label: string; readonly pattern: RegExp }[] = [
  { label: 'DOM Response/Request/Headers 类型', pattern: /^(Response|Request|RequestInit|Headers)$/ },
  { label: 'DOM URL 类型', pattern: /^(URL|URLSearchParams)$/ },
  { label: 'TextEncoder/TextDecoder DOM 类型', pattern: /^(TextEncoder|TextDecoder)$/ },
  { label: 'DOM 事件/目标类型', pattern: /^(Event|EventTarget|CustomEvent)$/ },
  { label: 'AbortSignal/AbortController DOM 类型', pattern: /^Abort(Signal|Controller)$/ },
  { label: 'DOM Blob/File 类型', pattern: /^(Blob|File|FileReader)$/ },
  { label: 'Streams 类型', pattern: /^ReadableStream$/ },
  { label: 'HTML DOM 类型', pattern: /^HTML/ },
  { label: 'Window/Document 类型', pattern: /^(Window|Document)$/ },
  { label: 'OffscreenCanvas', pattern: /^OffscreenCanvas$/ },
  { label: 'ImageBitmap/ImageData', pattern: /^(ImageBitmap|ImageData)$/ },
  { label: 'WebGL 类型', pattern: /^WebGL/ },
  { label: 'WebGPU 类型', pattern: /^GPU/ },
  { label: 'NodeJS 类型', pattern: /^NodeJS$/ },
  { label: 'Buffer 类型', pattern: /^Buffer$/ },
];

const FORBIDDEN_CALL_IDENTIFIERS = new Set([
  'setTimeout',
  'setInterval',
  'clearTimeout',
  'clearInterval',
  'queueMicrotask',
  'fetch',
  'require',
  'eval',
  'Function',
]);

const FORBIDDEN_PROPERTY_ACCESS: readonly { readonly owner: string; readonly property: string }[] = [
  { owner: 'Date', property: 'now' },
  { owner: 'performance', property: 'now' },
  { owner: 'Math', property: 'random' },
  { owner: 'window', property: 'setTimeout' },
];

interface Violation {
  readonly file: string;
  readonly line: number;
  readonly detail: string;
}

interface ScanResult {
  readonly imports: Violation[];
  readonly platformGlobals: Violation[];
  readonly channelNames: Violation[];
  readonly domTypeIdentifiers: Violation[];
  readonly anyKeywords: Violation[];
  readonly forbiddenCalls: Violation[];
  readonly forbiddenPropertyAccess: Violation[];
  readonly globalThisUses: Violation[];
}

function collectTsFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...collectTsFiles(full));
    else if (entry.name.endsWith('.ts')) files.push(full);
  }
  return files.sort();
}

function literalTexts(node: ts.Node): string[] {
  const texts: string[] = [];
  switch (node.kind) {
    case ts.SyntaxKind.StringLiteral:
    case ts.SyntaxKind.NoSubstitutionTemplateLiteral:
    case ts.SyntaxKind.TemplateHead:
    case ts.SyntaxKind.TemplateMiddle:
    case ts.SyntaxKind.TemplateTail:
      texts.push((node as unknown as { readonly text: string }).text);
      break;
    default:
      break;
  }
  return texts;
}

function isPropertyNameIdentifier(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (parent === undefined) return false;
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) return true;
  if (ts.isPropertyAssignment(parent) && parent.name === node) return true;
  if (ts.isPropertySignature(parent) && parent.name === node) return true;
  if (ts.isMethodDeclaration(parent) && parent.name === node) return true;
  if (ts.isMethodSignature(parent) && parent.name === node) return true;
  if (ts.isPropertyDeclaration(parent) && parent.name === node) return true;
  if (ts.isBindingElement(parent) && parent.propertyName === node) return true;
  if (ts.isImportSpecifier(parent) && (parent.propertyName === node || parent.name === node)) return true;
  if (ts.isExportSpecifier(parent) && (parent.propertyName === node || parent.name === node)) return true;
  // 类型成员名（interface 字段）不作为平台全局引用。
  if (ts.isIdentifier(node) && parent.kind === ts.SyntaxKind.PropertySignature) return true;
  return false;
}

function scanRemoteAssetsSource(): ScanResult {
  const imports: Violation[] = [];
  const platformGlobals: Violation[] = [];
  const channelNames: Violation[] = [];
  const domTypeIdentifiers: Violation[] = [];
  const anyKeywords: Violation[] = [];
  const forbiddenCalls: Violation[] = [];
  const forbiddenPropertyAccess: Violation[] = [];
  const globalThisUses: Violation[] = [];

  for (const file of collectTsFiles(srcDir)) {
    const text = readFileSync(file, 'utf8');
    const sourceFile = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const fileLabel = relative(repoRoot, file);
    const fileName = relative(srcDir, file);
    const lineOf = (node: ts.Node): number =>
      sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;

    const checkModuleSpecifier = (specifier: string, node: ts.Node): void => {
      if (specifier.startsWith('.')) {
        const resolved = resolve(dirname(file), specifier);
        if (!(resolved === srcDir || resolved.startsWith(srcDir + sep))) {
          imports.push({
            file: fileLabel,
            line: lineOf(node),
            detail: `相对导入越出 packages/remote-assets/src：${specifier}`,
          });
        }
        return;
      }
      if (ALLOWED_EXTERNAL_MODULES.has(specifier)) return;
      imports.push({
        file: fileLabel,
        line: lineOf(node),
        detail: `未登记 / 禁止的外部依赖：${specifier}`,
      });
    };

    const visit = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
        const specifier = node.moduleSpecifier;
        if (specifier !== undefined && ts.isStringLiteral(specifier)) {
          checkModuleSpecifier(specifier.text, specifier);
        }
      }
      if (
        ts.isImportEqualsDeclaration(node) &&
        ts.isExternalModuleReference(node.moduleReference) &&
        ts.isStringLiteral(node.moduleReference.expression)
      ) {
        checkModuleSpecifier(node.moduleReference.expression.text, node.moduleReference.expression);
      }
      if (ts.isCallExpression(node)) {
        if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
          const firstArgument = node.arguments[0];
          if (firstArgument !== undefined && ts.isStringLiteral(firstArgument)) {
            checkModuleSpecifier(firstArgument.text, firstArgument);
          }
        } else if (ts.isIdentifier(node.expression)) {
          if (FORBIDDEN_CALL_IDENTIFIERS.has(node.expression.text)) {
            forbiddenCalls.push({
              file: fileLabel,
              line: lineOf(node),
              detail: `禁止直接调用全局/动态能力：${node.expression.text}()`,
            });
          }
        }
      }
      if (ts.isNewExpression(node) && ts.isIdentifier(node.expression)) {
        if (FORBIDDEN_CALL_IDENTIFIERS.has(node.expression.text)) {
          forbiddenCalls.push({
            file: fileLabel,
            line: lineOf(node),
            detail: `禁止直接实例化：new ${node.expression.text}()`,
          });
        }
      }
      if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)) {
        for (const forbidden of FORBIDDEN_PROPERTY_ACCESS) {
          if (node.expression.text === forbidden.owner && node.name.text === forbidden.property) {
            forbiddenPropertyAccess.push({
              file: fileLabel,
              line: lineOf(node),
              detail: `禁止直接访问：${forbidden.owner}.${forbidden.property}`,
            });
          }
        }
      }
      if (
        ts.isIdentifier(node) &&
        node.text === 'globalThis' &&
        !isPropertyNameIdentifier(node)
      ) {
        globalThisUses.push({
          file: fileLabel,
          line: lineOf(node),
          detail: '出现 globalThis 结构化宿主访问',
        });
        if (fileName !== 'http-transport.ts') {
          forbiddenPropertyAccess.push({
            file: fileLabel,
            line: lineOf(node),
            detail: 'globalThis 仅允许在 http-transport.ts 中结构化访问宿主 fetch',
          });
        }
      }
      if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)) {
        if (node.expression.text === 'globalThis' && node.name.text === 'fetch') {
          if (fileName !== 'http-transport.ts') {
            forbiddenPropertyAccess.push({
              file: fileLabel,
              line: lineOf(node),
              detail: 'globalThis.fetch 仅允许在 http-transport.ts 中结构化访问',
            });
          }
        }
      }
      if (ts.isIdentifier(node) && PLATFORM_GLOBAL_NAMES.has(node.text)) {
        if (!isPropertyNameIdentifier(node)) {
          platformGlobals.push({
            file: fileLabel,
            line: lineOf(node),
            detail: `出现平台/宿主全局标识符：${node.text}`,
          });
        }
      }
      for (const literal of literalTexts(node)) {
        const match = CHANNEL_NAME_PATTERN.exec(literal);
        if (match !== null) {
          channelNames.push({
            file: fileLabel,
            line: lineOf(node),
            detail: `字符串字面量命中渠道名 "${match[1] ?? ''}"：${literal.slice(0, 80)}`,
          });
        }
      }
      if (node.kind === ts.SyntaxKind.AnyKeyword) {
        anyKeywords.push({ file: fileLabel, line: lineOf(node), detail: '出现 any 类型关键字' });
      }
      if (ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName)) {
        for (const forbidden of FORBIDDEN_TYPE_PATTERNS) {
          if (forbidden.pattern.test(node.typeName.text)) {
            domTypeIdentifiers.push({
              file: fileLabel,
              line: lineOf(node),
              detail: `引用了 ${forbidden.label}：${node.typeName.text}`,
            });
          }
        }
      }
      if (ts.isTypeQueryNode(node) && ts.isIdentifier(node.exprName)) {
        for (const forbidden of FORBIDDEN_TYPE_PATTERNS) {
          if (forbidden.pattern.test(node.exprName.text)) {
            domTypeIdentifiers.push({
              file: fileLabel,
              line: lineOf(node),
              detail: `引用了 ${forbidden.label}：${node.exprName.text}`,
            });
          }
        }
      }
      ts.forEachChild(node, visit);
    };

    visit(sourceFile);
  }

  return {
    imports,
    platformGlobals,
    channelNames,
    domTypeIdentifiers,
    anyKeywords,
    forbiddenCalls,
    forbiddenPropertyAccess,
    globalThisUses,
  };
}

function format(violations: readonly Violation[]): string {
  return violations.map((v) => `${v.file}:${v.line} ${v.detail}`).join('\n');
}

const scan = scanRemoteAssetsSource();
const sourceFiles = collectTsFiles(srcDir);

describe('@ventogame/remote-assets 静态边界', () => {
  test('源码文件存在且模块划分清晰', () => {
    const names = sourceFiles.map((file) => relative(srcDir, file).split(sep).join('/'));
    for (const expected of [
      'index.ts',
      'sha256.ts',
      'utf8.ts',
      'path.ts',
      'manifest.ts',
      'storage.ts',
      'transport.ts',
      'http-transport.ts',
      'content-range.ts',
      'urls.ts',
      'remote-asset-client.ts',
    ]) {
      expect(names).toContain(expected);
    }
  });

  test('只依赖 @ventogame/platform-services 与包内相对模块；无 node: / 第三方 / 其他 @ventogame 包', () => {
    expect(format(scan.imports)).toBe('');
  });

  test('不引用 DOM / 平台 / Node 全局标识符；无裸 fetch', () => {
    expect(format(scan.platformGlobals)).toBe('');
  });

  test('globalThis 结构化访问只出现在 http-transport.ts', () => {
    expect(scan.globalThisUses.length).toBeGreaterThan(0);
    for (const use of scan.globalThisUses) {
      expect(use.file.endsWith('http-transport.ts')).toBe(true);
      expect(use.detail).toBe('出现 globalThis 结构化宿主访问');
    }
  });

  test('不引用 DOM / WebGL / WebGPU / Node 类型（fetch 响应使用结构化 FetchLikeResponse）', () => {
    expect(format(scan.domTypeIdentifiers)).toBe('');
  });

  test('字符串字面量不出现渠道名', () => {
    expect(format(scan.channelNames)).toBe('');
  });

  test('无 any、无 @ts-ignore/@ts-expect-error/@ts-nocheck', () => {
    expect(format(scan.anyKeywords)).toBe('');
    for (const file of sourceFiles) {
      const text = readFileSync(file, 'utf8');
      expect(text).not.toMatch(/@ts-(ignore|expect-error|nocheck)/);
    }
  });

  test('不直接调用全局定时器/随机/时间/动态代码', () => {
    expect(format(scan.forbiddenCalls)).toBe('');
    expect(format(scan.forbiddenPropertyAccess)).toBe('');
  });

  test('packages/remote-assets/package.json 依赖仅 platform-services 且入口正确', () => {
    const pkg = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8')) as {
      name?: string;
      private?: boolean;
      type?: string;
      main?: string;
      module?: string;
      types?: string;
      exports?: Record<string, string>;
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
      optionalDependencies?: Record<string, string>;
    };
    expect(pkg.name).toBe('@ventogame/remote-assets');
    expect(pkg.private).toBe(true);
    expect(pkg.type).toBe('module');
    expect(pkg.main).toBe('./src/index.ts');
    expect(pkg.module).toBe('./src/index.ts');
    expect(pkg.types).toBe('./src/index.ts');
    expect(pkg.exports).toEqual({ '.': './src/index.ts' });
    expect(pkg.dependencies).toEqual({ '@ventogame/platform-services': 'workspace:*' });
    expect(pkg.devDependencies ?? {}).toEqual({});
    expect(pkg.peerDependencies ?? {}).toEqual({});
    expect(pkg.optionalDependencies ?? {}).toEqual({});
  });

  test('packages/remote-assets/tsconfig.json 继承 base、映射 platform-services、不含 DOM lib', () => {
    const raw = readFileSync(join(packageDir, 'tsconfig.json'), 'utf8');
    const config = JSON.parse(raw) as {
      extends?: string;
      compilerOptions?: { paths?: Record<string, string[]>; lib?: string[] };
      include?: string[];
    };
    expect(config.extends).toBe('../../tsconfig.base.json');
    expect(config.compilerOptions?.paths).toEqual({
      '@ventogame/platform-services': ['../platform-services/src/index.ts'],
    });
    expect(config.include).toEqual(['src/**/*.ts']);
    expect(raw).not.toContain('"DOM"');
    const base = JSON.parse(readFileSync(join(repoRoot, 'tsconfig.base.json'), 'utf8')) as {
      compilerOptions?: { lib?: string[]; strict?: boolean };
    };
    expect(base.compilerOptions?.lib).toEqual(['ES2022']);
    expect(base.compilerOptions?.strict).toBe(true);
  });

  test('公开入口导出完整 API（运行时导出检查）', () => {
    expect(typeof remoteAssets.RemoteAssetClient).toBe('function');
    expect(typeof remoteAssets.MemoryPackStorage).toBe('function');
    expect(typeof remoteAssets.PackStorageError).toBe('function');
    expect(typeof remoteAssets.HttpPackTransport).toBe('function');
    expect(typeof remoteAssets.ChecksumParseError).toBe('function');
    expect(typeof remoteAssets.sha256Hex).toBe('function');
    expect(typeof remoteAssets.formatSha256Checksum).toBe('function');
    expect(typeof remoteAssets.parseChecksum).toBe('function');
    expect(typeof remoteAssets.parseChecksumOrThrow).toBe('function');
    expect(typeof remoteAssets.verifyPackFileChecksum).toBe('function');
    expect(typeof remoteAssets.utf8Encode).toBe('function');
    expect(typeof remoteAssets.utf8Decode).toBe('function');
    expect(typeof remoteAssets.isValidPackId).toBe('function');
    expect(typeof remoteAssets.isValidPackFilePath).toBe('function');
    expect(typeof remoteAssets.encodePackFilePath).toBe('function');
    expect(typeof remoteAssets.validatePackManifest).toBe('function');
    expect(typeof remoteAssets.parsePackManifest).toBe('function');
    expect(typeof remoteAssets.serializePackManifest).toBe('function');
    expect(typeof remoteAssets.packManifestsEqual).toBe('function');
    expect(typeof remoteAssets.packPayloadBytes).toBe('function');
    expect(typeof remoteAssets.defaultPackManifestUrl).toBe('function');
    expect(typeof remoteAssets.defaultPackFileUrl).toBe('function');
    expect(typeof remoteAssets.parseContentRangeHeader).toBe('function');
    expect(remoteAssets.PACK_CHECKSUM_PREFIX).toBe('sha256:');
    expect(remoteAssets.DEFAULT_STORAGE_BUDGET_BYTES).toBe(200 * 1024 * 1024);
    expect(remoteAssets.DEFAULT_RANGE_CHUNK_BYTES).toBe(64 * 1024);
  });
});
