/**
 * `@ventogame/assets` 模块边界静态扫描。
 *
 * 用 TypeScript 编译器 API 解析 `packages/assets/src` 真实源码（注释被忽略）：
 * - 只允许 `@ventogame/core` 与包内相对导入；禁止 node: / 第三方 / 其他 @ventogame 包；
 * - 无 DOM / WebGL / WebGPU / 平台全局标识符；无渠道名字符串；
 * - 无 `any`、无 @ts-ignore、无直接全局定时器/随机/时间调用（时钟经注入、sleep 经 globalThis 结构化访问）；
 * - package.json / tsconfig.json 依赖与 lib 约束。
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import * as ts from 'typescript';

import * as assets from '../packages/assets/src/index';

const repoRoot = resolve(import.meta.dir, '..');
const packageDir = join(repoRoot, 'packages', 'assets');
const srcDir = join(packageDir, 'src');

const ALLOWED_EXTERNAL_MODULES = new Set(['@ventogame/core']);
const FORBIDDEN_MODULE_PREFIXES = [
  '@ventogame/platform',
  '@ventogame/platform-services',
  '@ventogame/scene',
  '@ventogame/engine',
  '@ventogame/graphics',
  '@ventogame/renderer-2d',
  '@ventogame/input',
  'node:',
] as const;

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
]);

const CHANNEL_NAME_PATTERN =
  /\b(wechat|weixin|poki|adsense|crazygames|gamedistribution|yandex|playgama|admob|douyin|bytedance)\b/i;

const FORBIDDEN_TYPE_PATTERNS: readonly { readonly label: string; readonly pattern: RegExp }[] = [
  { label: 'WebGL 类型', pattern: /^WebGL/ },
  { label: 'WebGPU 类型', pattern: /^GPU/ },
  { label: 'HTML DOM 类型', pattern: /^HTML/ },
  { label: 'DOM 事件/目标类型', pattern: /^(Event|EventTarget|CustomEvent)$/ },
  { label: 'OffscreenCanvas', pattern: /^OffscreenCanvas$/ },
  { label: 'ImageBitmap', pattern: /^ImageBitmap$/ },
  { label: 'ImageData', pattern: /^ImageData$/ },
  { label: 'AbortSignal/AbortController DOM 类型', pattern: /^Abort(Signal|Controller)$/ },
  { label: 'AudioContext/AudioBuffer DOM 类型', pattern: /^(AudioContext|AudioBuffer|AudioBufferSourceNode)$/ },
  { label: 'CanvasRenderingContext2D', pattern: /^CanvasRenderingContext2D$/ },
  { label: 'NodeJS 类型', pattern: /^NodeJS$/ },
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
  { owner: 'globalThis', property: 'fetch' },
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

function scanAssetsSource(): ScanResult {
  const imports: Violation[] = [];
  const platformGlobals: Violation[] = [];
  const channelNames: Violation[] = [];
  const domTypeIdentifiers: Violation[] = [];
  const anyKeywords: Violation[] = [];
  const forbiddenCalls: Violation[] = [];
  const forbiddenPropertyAccess: Violation[] = [];

  for (const file of collectTsFiles(srcDir)) {
    const text = readFileSync(file, 'utf8');
    const sourceFile = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const fileLabel = relative(repoRoot, file);
    const lineOf = (node: ts.Node): number =>
      sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;

    const checkModuleSpecifier = (specifier: string, node: ts.Node): void => {
      if (specifier.startsWith('.')) {
        const resolved = resolve(dirname(file), specifier);
        if (!(resolved === srcDir || resolved.startsWith(srcDir + sep))) {
          imports.push({
            file: fileLabel,
            line: lineOf(node),
            detail: `相对导入越出 packages/assets/src：${specifier}`,
          });
        }
        return;
      }
      if (ALLOWED_EXTERNAL_MODULES.has(specifier)) return;
      const forbidden = FORBIDDEN_MODULE_PREFIXES.find(
        (prefix) => specifier === prefix || specifier.startsWith(prefix),
      );
      imports.push({
        file: fileLabel,
        line: lineOf(node),
        detail:
          forbidden === undefined
            ? `未登记的外部依赖：${specifier}`
            : `禁止依赖 ${forbidden}：${specifier}`,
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
        const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
        if (isDynamicImport) {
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
      if (ts.isIdentifier(node) && PLATFORM_GLOBAL_NAMES.has(node.text)) {
        // 忽略属性名位置（obj.window 等）以外的标识符引用；本包源码不出现任何平台全局名
        platformGlobals.push({
          file: fileLabel,
          line: lineOf(node),
          detail: `出现平台/宿主全局标识符：${node.text}`,
        });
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
        anyKeywords.push({
          file: fileLabel,
          line: lineOf(node),
          detail: '出现 any 类型关键字',
        });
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
  };
}

function format(violations: readonly Violation[]): string {
  return violations.map((v) => `${v.file}:${v.line} ${v.detail}`).join('\n');
}

const scan = scanAssetsSource();
const sourceFiles = collectTsFiles(srcDir);

describe('@ventogame/assets 静态边界', () => {
  test('源码文件存在且模块划分清晰', () => {
    const names = sourceFiles.map((file) => relative(srcDir, file));
    for (const expected of [
      'index.ts',
      'types.ts',
      'errors.ts',
      'state.ts',
      'manifest.ts',
      'dependency-graph.ts',
      'memory.ts',
      'lru.ts',
      'gpu-resource-table.ts',
      'asset-manager.ts',
      'cancellation.ts',
    ]) {
      expect(names).toContain(expected);
    }
  });

  test('只依赖 @ventogame/core 与包内相对模块；无 node: / 第三方 / 其他 @ventogame 包', () => {
    expect(format(scan.imports)).toBe('');
  });

  test('不引用 DOM/平台/GPU/Node 全局标识符', () => {
    expect(format(scan.platformGlobals)).toBe('');
  });

  test('不引用 WebGL/WebGPU/DOM 全局类型（AbortSignal 仅以结构化 CancellationSignal 表达）', () => {
    expect(format(scan.domTypeIdentifiers)).toBe('');
  });

  test('字符串字面量不出现渠道名', () => {
    expect(format(scan.channelNames)).toBe('');
  });

  test('无 any 类型、无 @ts-ignore/@ts-expect-error/@ts-nocheck', () => {
    expect(format(scan.anyKeywords)).toBe('');
    for (const file of sourceFiles) {
      const text = readFileSync(file, 'utf8');
      expect(text).not.toMatch(/@ts-(ignore|expect-error|nocheck)/);
    }
  });

  test('不直接调用全局定时器/随机/时间/动态代码（时钟与 sleep 通过注入）', () => {
    expect(format(scan.forbiddenCalls)).toBe('');
    expect(format(scan.forbiddenPropertyAccess)).toBe('');
  });

  test('packages/assets/package.json 依赖约束与入口', () => {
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
    expect(pkg.name).toBe('@ventogame/assets');
    expect(pkg.private).toBe(true);
    expect(pkg.type).toBe('module');
    expect(pkg.main).toBe('./src/index.ts');
    expect(pkg.module).toBe('./src/index.ts');
    expect(pkg.types).toBe('./src/index.ts');
    expect(pkg.exports).toEqual({ '.': './src/index.ts' });
    expect(pkg.dependencies).toEqual({ '@ventogame/core': 'workspace:*' });
    expect(pkg.devDependencies ?? {}).toEqual({});
    expect(pkg.peerDependencies ?? {}).toEqual({});
    expect(pkg.optionalDependencies ?? {}).toEqual({});
  });

  test('packages/assets/tsconfig.json 继承 base、仅映射 @ventogame/core、不含 DOM lib', () => {
    const raw = readFileSync(join(packageDir, 'tsconfig.json'), 'utf8');
    const config = JSON.parse(raw) as {
      extends?: string;
      compilerOptions?: { paths?: Record<string, string[]>; lib?: string[] };
      include?: string[];
    };
    expect(config.extends).toBe('../../tsconfig.base.json');
    expect(config.compilerOptions?.paths).toEqual({
      '@ventogame/core': ['../core/src/index.ts'],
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
    expect(typeof assets.AssetManager).toBe('function');
    expect(typeof assets.GpuResourceTable).toBe('function');
    expect(typeof assets.DependencyGraph).toBe('function');
    expect(typeof assets.LruTracker).toBe('function');
    expect(typeof assets.normalizeAssetManifest).toBe('function');
    expect(typeof assets.findDependencyCycle).toBe('function');
    expect(typeof assets.assertAssetStateTransition).toBe('function');
    expect(typeof assets.canTransitionAssetState).toBe('function');
    expect(typeof assets.createCancellationController).toBe('function');
    expect(typeof assets.createMemoryStat).toBe('function');
    expect(typeof assets.resolveMemoryBudget).toBe('function');
    expect(typeof assets.estimateResidentBytes).toBe('function');
    expect(typeof assets.isAssetCancelledError).toBe('function');
    expect(Array.isArray(assets.ASSET_STATES)).toBe(true);
    expect(Object.isFrozen(assets.ASSET_STATE_TRANSITIONS)).toBe(true);
    expect(Object.isFrozen(assets.DEFAULT_MEMORY_BUDGET)).toBe(true);
    for (const state of assets.ASSET_STATES) {
      expect(Array.isArray(assets.ASSET_STATE_TRANSITIONS[state])).toBe(true);
    }
  });
});
