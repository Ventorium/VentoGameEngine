/**
 * `@ventogame/assets-graphics` 静态边界扫描（TypeScript 编译器 API，注释被忽略）。
 *
 * 断言：
 * - 只依赖 `@ventogame/core` / `@ventogame/assets` / `@ventogame/graphics` + 包内相对导入；
 * - 无 `node:` / 第三方 / DOM / 平台全局 / 渠道名；
 * - 无 `any` / `@ts-ignore`、无定时器/随机/时间直接调用、无 GC 终结器依赖；
 * - 无 `.backend` 属性访问与后端名字符串分支、无手写着色器字面量；
 * - package.json / tsconfig.json 边界与公开入口。
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import * as ts from 'typescript';

import * as assetsGraphics from '../packages/assets-graphics/src/index';
import { NullGraphicsDevice } from '../packages/graphics/src/index';

const repoRoot = resolve(import.meta.dir, '..');
const packageDir = join(repoRoot, 'packages', 'assets-graphics');
const srcDir = join(packageDir, 'src');

const ALLOWED_EXTERNAL_MODULES = new Set([
  '@ventogame/core',
  '@ventogame/assets',
  '@ventogame/graphics',
]);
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
  'FinalizationRegistry',
  'WeakRef',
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
const FORBIDDEN_RAW_PATTERNS: readonly { readonly label: string; readonly pattern: RegExp }[] = [
  { label: '后端名（webgpu/webgl2）', pattern: /webgpu|webgl2/i },
  { label: '.backend 访问', pattern: /\.backend\b/ },
  { label: 'GC 终结器依赖', pattern: /FinalizationRegistry|WeakRef/ },
  { label: 'GLSL 字面量', pattern: /#version\s+300\s+es|precision\s+(?:highp|mediump|lowp)\b/ },
  { label: 'WGSL 字面量', pattern: /@vertex|@fragment|@compute/ },
];

interface Violation {
  readonly file: string;
  readonly line: number;
  readonly detail: string;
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

interface ScanResult {
  readonly imports: Violation[];
  readonly platformGlobals: Violation[];
  readonly channelNames: Violation[];
  readonly domTypeIdentifiers: Violation[];
  readonly anyKeywords: Violation[];
  readonly forbiddenCalls: Violation[];
  readonly backendAccess: Violation[];
  readonly rawPatterns: Violation[];
}

function scanSource(): ScanResult {
  const result: ScanResult = {
    imports: [],
    platformGlobals: [],
    channelNames: [],
    domTypeIdentifiers: [],
    anyKeywords: [],
    forbiddenCalls: [],
    backendAccess: [],
    rawPatterns: [],
  };
  for (const file of collectTsFiles(srcDir)) {
    const text = readFileSync(file, 'utf8');
    const sourceFile = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const fileLabel = relative(repoRoot, file);
    const lineOf = (node: ts.Node): number =>
      sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;

    for (const raw of FORBIDDEN_RAW_PATTERNS) {
      const match = raw.pattern.exec(text);
      if (match !== null) {
        const index = match.index;
        const line = text.slice(0, index).split('\n').length;
        result.rawPatterns.push({
          file: fileLabel,
          line,
          detail: `${raw.label}: ${match[0]}`,
        });
      }
    }

    const checkModuleSpecifier = (specifier: string, node: ts.Node): void => {
      if (specifier.startsWith('.')) {
        const resolved = resolve(dirname(file), specifier);
        if (!(resolved === srcDir || resolved.startsWith(srcDir + sep))) {
          result.imports.push({
            file: fileLabel,
            line: lineOf(node),
            detail: `相对导入越出 packages/assets-graphics/src：${specifier}`,
          });
        }
        return;
      }
      if (ALLOWED_EXTERNAL_MODULES.has(specifier)) return;
      result.imports.push({
        file: fileLabel,
        line: lineOf(node),
        detail: `未允许的外部依赖：${specifier}`,
      });
    };

    const visit = (node: ts.Node): void => {
      if (
        (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
        node.moduleSpecifier !== undefined &&
        ts.isStringLiteral(node.moduleSpecifier)
      ) {
        checkModuleSpecifier(node.moduleSpecifier.text, node.moduleSpecifier);
      }
      if (ts.isCallExpression(node)) {
        if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
          const first = node.arguments[0];
          if (first !== undefined && ts.isStringLiteral(first)) {
            checkModuleSpecifier(first.text, first);
          }
        } else if (ts.isIdentifier(node.expression) && FORBIDDEN_CALL_IDENTIFIERS.has(node.expression.text)) {
          result.forbiddenCalls.push({
            file: fileLabel,
            line: lineOf(node),
            detail: `禁止调用：${node.expression.text}()`,
          });
        }
      }
      if (ts.isIdentifier(node) && PLATFORM_GLOBAL_NAMES.has(node.text)) {
        result.platformGlobals.push({
          file: fileLabel,
          line: lineOf(node),
          detail: `出现平台/宿主/GC 全局标识符：${node.text}`,
        });
      }
      if (ts.isPropertyAccessExpression(node) && node.name.text === 'backend') {
        result.backendAccess.push({
          file: fileLabel,
          line: lineOf(node),
          detail: '出现 .backend 属性访问（不得按后端分支）',
        });
      }
      for (const literal of literalTexts(node)) {
        const match = CHANNEL_NAME_PATTERN.exec(literal);
        if (match !== null) {
          result.channelNames.push({
            file: fileLabel,
            line: lineOf(node),
            detail: `字符串字面量命中渠道名 "${match[1] ?? ''}"：${literal.slice(0, 80)}`,
          });
        }
      }
      if (node.kind === ts.SyntaxKind.AnyKeyword) {
        result.anyKeywords.push({
          file: fileLabel,
          line: lineOf(node),
          detail: '出现 any 类型关键字',
        });
      }
      if (ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName)) {
        for (const forbidden of FORBIDDEN_TYPE_PATTERNS) {
          if (forbidden.pattern.test(node.typeName.text)) {
            result.domTypeIdentifiers.push({
              file: fileLabel,
              line: lineOf(node),
              detail: `引用了 ${forbidden.label}：${node.typeName.text}`,
            });
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  }
  return result;
}

function format(violations: readonly Violation[]): string {
  return violations.map((v) => `${v.file}:${v.line} ${v.detail}`).join('\n');
}

const scan = scanSource();
const sourceFiles = collectTsFiles(srcDir);

describe('@ventogame/assets-graphics 静态边界', () => {
  test('源码文件存在（index / types / validation / uploader）', () => {
    const names = sourceFiles.map((file) => relative(srcDir, file));
    expect(names).toEqual(['index.ts', 'types.ts', 'uploader.ts', 'validation.ts']);
  });

  test('只依赖 @ventogame/core、@ventogame/assets、@ventogame/graphics 与包内相对导入', () => {
    expect(format(scan.imports)).toBe('');
  });

  test('无 DOM / 平台 / 宿主 / GC 全局标识符', () => {
    expect(format(scan.platformGlobals)).toBe('');
    expect(format(scan.domTypeIdentifiers)).toBe('');
  });

  test('无渠道名、无后端名字符串或 .backend 分支、无手写 GLSL/WGSL 字面量', () => {
    expect(format(scan.channelNames)).toBe('');
    expect(format(scan.backendAccess)).toBe('');
    expect(format(scan.rawPatterns)).toBe('');
  });

  test('无 any 关键字、无 @ts-ignore/@ts-expect-error/@ts-nocheck', () => {
    expect(format(scan.anyKeywords)).toBe('');
    for (const file of sourceFiles) {
      const text = readFileSync(file, 'utf8');
      expect(text).not.toMatch(/@ts-(ignore|expect-error|nocheck)/);
    }
  });

  test('不直接调用定时器/随机/动态代码/GC 终结器', () => {
    expect(format(scan.forbiddenCalls)).toBe('');
    for (const file of sourceFiles) {
      const text = readFileSync(file, 'utf8');
      expect(text).not.toMatch(/Math\.random|Date\.now|FinalizationRegistry|WeakRef/);
    }
  });

  test('package.json 依赖与入口约束', () => {
    const pkg = JSON.parse(
      readFileSync(join(packageDir, 'package.json'), 'utf8'),
    ) as {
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
    expect(pkg.name).toBe('@ventogame/assets-graphics');
    expect(pkg.private).toBe(true);
    expect(pkg.type).toBe('module');
    expect(pkg.main).toBe('./src/index.ts');
    expect(pkg.module).toBe('./src/index.ts');
    expect(pkg.types).toBe('./src/index.ts');
    expect(pkg.exports).toEqual({ '.': './src/index.ts' });
    expect(pkg.dependencies).toEqual({
      '@ventogame/core': 'workspace:*',
      '@ventogame/assets': 'workspace:*',
      '@ventogame/graphics': 'workspace:*',
    });
    expect(pkg.devDependencies ?? {}).toEqual({});
    expect(pkg.peerDependencies ?? {}).toEqual({});
    expect(pkg.optionalDependencies ?? {}).toEqual({});
  });

  test('tsconfig.json 继承 base、映射三个依赖、无 DOM lib', () => {
    const raw = readFileSync(join(packageDir, 'tsconfig.json'), 'utf8');
    const config = JSON.parse(raw) as {
      extends?: string;
      compilerOptions?: { paths?: Record<string, string[]>; lib?: string[] };
      include?: string[];
    };
    expect(config.extends).toBe('../../tsconfig.base.json');
    expect(config.compilerOptions?.paths).toEqual({
      '@ventogame/core': ['../core/src/index.ts'],
      '@ventogame/assets': ['../assets/src/index.ts'],
      '@ventogame/graphics': ['../graphics/src/index.ts'],
    });
    expect(config.include).toEqual(['src/**/*.ts']);
    expect(raw).not.toContain('"DOM"');
  });

  test('公开入口导出完整 API 且可作为 AssetUploader 使用', () => {
    expect(typeof assetsGraphics.createGraphicsAssetUploader).toBe('function');
    expect(typeof assetsGraphics.GraphicsAssetUploader).toBe('function');
    expect(typeof assetsGraphics.isGraphicsUploadedResource).toBe('function');
    expect(typeof assetsGraphics.estimateTextureAllocationBytes).toBe('function');
    const uploader = assetsGraphics.createGraphicsAssetUploader(new NullGraphicsDevice());
    expect(uploader).toBeInstanceOf(assetsGraphics.GraphicsAssetUploader);
    expect(typeof uploader.upload).toBe('function');
    expect(typeof uploader.release).toBe('function');
    expect(typeof uploader.dispose).toBe('function');
    expect(assetsGraphics.estimateTextureAllocationBytes(4, 2, 4, true)).toBe(44);
    expect(assetsGraphics.estimateTextureAllocationBytes(2, 2, 4, false)).toBe(16);
  });
});
