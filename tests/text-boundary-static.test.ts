/**
 * `@ventogame/text` 模块边界静态扫描。
 *
 * 用 TypeScript 编译器 API 解析 `packages/text/src` 真实源码（注释被忽略）：
 * - 只允许 `@ventogame/core` / `@ventogame/graphics` / `@ventogame/renderer-2d` 与包内相对导入；
 *   禁止 node: / 第三方 / 其他 @ventogame 包（platform/engine/rpg/channel 等）；
 * - 无 DOM / 平台 / 宿主全局标识符、无 GPU 平台类型、无渠道名 / 后端名字面量；
 * - 无 `.backend` 属性访问（不按后端名分支）；
 * - 无 WGSL / GLSL 源码文本嵌入与运行时转译；
 * - 无 any、无 @ts-ignore、无定时器 / 随机 / 系统时间 / 动态代码；
 * - package.json / tsconfig.json 依赖与 lib 约束、README 内容、无着色器源码文件。
 */

import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import * as ts from 'typescript';

const repoRoot = resolve(import.meta.dir, '..');
const packageDir = join(repoRoot, 'packages', 'text');
const srcDir = join(packageDir, 'src');

const ALLOWED_EXTERNAL_MODULES = new Set([
  '@ventogame/core',
  '@ventogame/graphics',
  '@ventogame/renderer-2d',
]);
const FORBIDDEN_MODULE_PREFIXES = [
  '@ventogame/platform',
  '@ventogame/platform-services',
  '@ventogame/scene',
  '@ventogame/engine',
  '@ventogame/rpg',
  '@ventogame/channel',
  '@ventogame/environment',
  '@ventogame/assets',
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
  'setTimeout',
  'setInterval',
  'clearTimeout',
  'clearInterval',
  'requestAnimationFrame',
  'Date',
  'performance',
  'globalThis',
]);

const CHANNEL_OR_BACKEND_PATTERN =
  /\b(wechat|weixin|poki|adsense|crazygames|gamedistribution|yandex|playgama|admob|douyin|bytedance|webgpu|webgl2?|metal|vulkan|directx|dx12)\b/i;

const DOM_GPU_TYPE_PATTERNS: readonly { readonly label: string; readonly pattern: RegExp }[] = [
  { label: 'WebGL 类型', pattern: /^WebGL/ },
  { label: 'WebGPU 类型', pattern: /^GPU/ },
  { label: 'HTML DOM 类型', pattern: /^HTML/ },
  { label: 'DOM 事件/目标类型', pattern: /^(Event|EventTarget|CustomEvent)$/ },
  { label: 'OffscreenCanvas', pattern: /^OffscreenCanvas$/ },
  { label: 'ImageBitmap', pattern: /^ImageBitmap$/ },
  { label: 'ImageData', pattern: /^ImageData$/ },
  { label: 'AbortSignal/AbortController', pattern: /^Abort(Signal|Controller)$/ },
  { label: 'Audio DOM 类型', pattern: /^(AudioContext|AudioBuffer|AudioBufferSourceNode)$/ },
  { label: 'CanvasRenderingContext2D', pattern: /^CanvasRenderingContext2D$/ },
  { label: 'NodeJS 类型', pattern: /^NodeJS$/ },
];

const FORBIDDEN_CALL_IDENTIFIERS = new Set([
  'setTimeout',
  'setInterval',
  'clearTimeout',
  'clearInterval',
  'queueMicrotask',
  'requestAnimationFrame',
  'fetch',
  'require',
  'eval',
  'Function',
]);

const FORBIDDEN_PROPERTY_ACCESS: readonly { readonly owner: string; readonly property: string }[] = [
  { owner: 'Date', property: 'now' },
  { owner: 'performance', property: 'now' },
  { owner: 'Math', property: 'random' },
];

/** 嵌入在 TS 字符串里的 WGSL / GLSL 源码特征（防止嵌入着色器文本或运行时转译）。 */
const EMBEDDED_SHADER_TOKEN_PATTERNS: readonly { readonly label: string; readonly pattern: RegExp }[] = [
  { label: '@vertex / @fragment', pattern: /@(?:vertex|fragment)\b/ },
  { label: '@group / @binding / @location / @builtin', pattern: /@(?:group|binding|location|builtin)\b/ },
  { label: 'WGSL struct', pattern: /\bstruct\s+[A-Za-z_]/ },
  { label: 'WGSL fn', pattern: /\bfn\s+[A-Za-z_]\w*\s*\(/ },
  { label: 'GLSL #version', pattern: /#version\b/ },
  { label: 'GLSL layout(...)', pattern: /\blayout\s*\(/ },
  { label: 'gl_Position', pattern: /\bgl_Position\b/ },
  { label: 'GLSL precision', pattern: /\bprecision\s+(?:highp|mediump|lowp)\b/ },
  { label: 'textureSample', pattern: /\btextureSample\b/ },
  { label: 'void main()', pattern: /\bvoid\s+main\s*\(\s*\)/ },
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
  readonly channelOrBackend: Violation[];
  readonly domTypes: Violation[];
  readonly anyKeywords: Violation[];
  readonly forbiddenCalls: Violation[];
  readonly forbiddenPropertyAccess: Violation[];
  readonly backendPropertyAccess: Violation[];
  readonly embeddedShaderTokens: Violation[];
}

function scanSource(): ScanResult {
  const imports: Violation[] = [];
  const platformGlobals: Violation[] = [];
  const channelOrBackend: Violation[] = [];
  const domTypes: Violation[] = [];
  const anyKeywords: Violation[] = [];
  const forbiddenCalls: Violation[] = [];
  const forbiddenPropertyAccess: Violation[] = [];
  const backendPropertyAccess: Violation[] = [];
  const embeddedShaderTokens: Violation[] = [];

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
            detail: `相对导入越出 packages/text/src：${specifier}`,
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
        if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
          const firstArgument = node.arguments[0];
          if (firstArgument !== undefined && ts.isStringLiteral(firstArgument)) {
            checkModuleSpecifier(firstArgument.text, firstArgument);
          }
          forbiddenCalls.push({
            file: fileLabel,
            line: lineOf(node),
            detail: '禁止动态 import()',
          });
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
        if (FORBIDDEN_CALL_IDENTIFIERS.has(node.expression.text) || node.expression.text === 'Date') {
          forbiddenCalls.push({
            file: fileLabel,
            line: lineOf(node),
            detail: `禁止直接实例化：new ${node.expression.text}()`,
          });
        }
      }
      if (ts.isPropertyAccessExpression(node)) {
        if (ts.isIdentifier(node.expression)) {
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
        if (node.name.text === 'backend') {
          backendPropertyAccess.push({
            file: fileLabel,
            line: lineOf(node),
            detail: '禁止读取 .backend 做后端分支',
          });
        }
      }
      if (ts.isElementAccessExpression(node)) {
        const argument = node.argumentExpression;
        if (ts.isStringLiteral(argument) && argument.text === 'backend') {
          backendPropertyAccess.push({
            file: fileLabel,
            line: lineOf(node),
            detail: "禁止读取 ['backend'] 做后端分支",
          });
        }
      }
      if (ts.isIdentifier(node) && PLATFORM_GLOBAL_NAMES.has(node.text)) {
        platformGlobals.push({
          file: fileLabel,
          line: lineOf(node),
          detail: `出现平台/宿主全局标识符：${node.text}`,
        });
      }
      for (const literal of literalTexts(node)) {
        const match = CHANNEL_OR_BACKEND_PATTERN.exec(literal);
        if (match !== null) {
          channelOrBackend.push({
            file: fileLabel,
            line: lineOf(node),
            detail: `字符串字面量命中渠道名/后端名 "${match[1] ?? ''}"：${literal.slice(0, 80)}`,
          });
        }
        for (const token of EMBEDDED_SHADER_TOKEN_PATTERNS) {
          if (token.pattern.test(literal)) {
            embeddedShaderTokens.push({
              file: fileLabel,
              line: lineOf(node),
              detail: `字符串字面量包含 ${token.label}（禁止嵌入着色器源码/运行时转译）`,
            });
          }
        }
      }
      if (node.kind === ts.SyntaxKind.AnyKeyword) {
        anyKeywords.push({ file: fileLabel, line: lineOf(node), detail: '出现 any 类型关键字' });
      }
      if (ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName)) {
        for (const forbidden of DOM_GPU_TYPE_PATTERNS) {
          if (forbidden.pattern.test(node.typeName.text)) {
            domTypes.push({
              file: fileLabel,
              line: lineOf(node),
              detail: `引用了 ${forbidden.label}：${node.typeName.text}`,
            });
          }
        }
      }
      if (ts.isTypeQueryNode(node) && ts.isIdentifier(node.exprName)) {
        for (const forbidden of DOM_GPU_TYPE_PATTERNS) {
          if (forbidden.pattern.test(node.exprName.text)) {
            domTypes.push({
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
    channelOrBackend,
    domTypes,
    anyKeywords,
    forbiddenCalls,
    forbiddenPropertyAccess,
    backendPropertyAccess,
    embeddedShaderTokens,
  };
}

function format(violations: readonly Violation[]): string {
  return violations.map((v) => `${v.file}:${v.line} ${v.detail}`).join('\n');
}

const scan = scanSource();
const sourceFiles = collectTsFiles(srcDir);

describe('@ventogame/text 静态边界', () => {
  test('源码文件存在且模块划分清晰', () => {
    const names = sourceFiles.map((file) => relative(srcDir, file));
    for (const expected of [
      'index.ts',
      'validation.ts',
      'font.ts',
      'atlas.ts',
      'upload.ts',
      'layout.ts',
      'typewriter.ts',
      'sprites.ts',
    ]) {
      expect(names).toContain(expected);
    }
    // 不含任何着色器源码文件（复用 SpriteBatch 现有着色器，不新增 GLSL/WGSL）
    const allFiles = readdirSync(packageDir, { recursive: true }).map(String);
    expect(allFiles.some((name) => /\.(wgsl|glsl)$/i.test(name))).toBe(false);
  });

  test('只依赖 core / graphics / renderer-2d 与包内相对模块；无 node: / 第三方 / 其他 @ventogame 包', () => {
    expect(format(scan.imports)).toBe('');
  });

  test('不引用 DOM/平台/图形/宿主全局标识符与类型', () => {
    expect(format(scan.platformGlobals)).toBe('');
    expect(format(scan.domTypes)).toBe('');
  });

  test('字符串字面量不出现渠道名或后端名（无后端 / 渠道分支）', () => {
    expect(format(scan.channelOrBackend)).toBe('');
    expect(format(scan.backendPropertyAccess)).toBe('');
    for (const file of sourceFiles) {
      const text = readFileSync(file, 'utf8');
      expect(text).not.toMatch(/\.backend\b/);
      expect(text).not.toMatch(/\bwebgpu\b/i);
      expect(text).not.toMatch(/\bwebgl2?\b/i);
    }
  });

  test('不在源码内嵌入 WGSL / GLSL 源码文本，不做运行时转译', () => {
    expect(format(scan.embeddedShaderTokens)).toBe('');
    for (const file of sourceFiles) {
      const text = readFileSync(file, 'utf8');
      expect(text).not.toMatch(/#version\b/);
      expect(text).not.toMatch(/@vertex\b/);
      expect(text).not.toMatch(/@fragment\b/);
      expect(text).not.toMatch(/\bgl_Position\b/);
      expect(text).not.toMatch(/\btextureSample\b/);
    }
  });

  test('无 any、无 @ts-ignore/@ts-expect-error/@ts-nocheck', () => {
    expect(format(scan.anyKeywords)).toBe('');
    for (const file of sourceFiles) {
      const text = readFileSync(file, 'utf8');
      expect(text).not.toMatch(/@ts-(ignore|expect-error|nocheck)/);
    }
  });

  test('不直接调用定时器/随机/系统时间/动态代码（打字机由 deltaMs 驱动）', () => {
    expect(format(scan.forbiddenCalls)).toBe('');
    expect(format(scan.forbiddenPropertyAccess)).toBe('');
    for (const file of sourceFiles) {
      const text = readFileSync(file, 'utf8');
      expect(text).not.toMatch(/\bsetInterval\b/);
      expect(text).not.toMatch(/\bDate\.now\b/);
      expect(text).not.toMatch(/\bMath\.random\b/);
      expect(text).not.toMatch(/\bnew\s+Date\b/);
      expect(text).not.toMatch(/\bperformance\.now\b/);
    }
  });

  test('package.json：只依赖 core / graphics / renderer-2d，入口指向 src/index.ts', () => {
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
    expect(pkg.name).toBe('@ventogame/text');
    expect(pkg.private).toBe(true);
    expect(pkg.type).toBe('module');
    expect(pkg.main).toBe('./src/index.ts');
    expect(pkg.module).toBe('./src/index.ts');
    expect(pkg.types).toBe('./src/index.ts');
    expect(pkg.exports).toEqual({ '.': './src/index.ts' });
    expect(pkg.dependencies).toEqual({
      '@ventogame/core': 'workspace:*',
      '@ventogame/graphics': 'workspace:*',
      '@ventogame/renderer-2d': 'workspace:*',
    });
    expect(pkg.devDependencies).toBeUndefined();
    expect(pkg.peerDependencies).toBeUndefined();
    expect(pkg.optionalDependencies).toBeUndefined();
  });

  test('tsconfig.json：继承根 base，仅映射 core / graphics / renderer-2d；无 DOM lib', () => {
    const tsconfig = JSON.parse(readFileSync(join(packageDir, 'tsconfig.json'), 'utf8')) as {
      extends?: string;
      compilerOptions?: { baseUrl?: string; paths?: Record<string, string[]>; lib?: string[] };
      include?: string[];
    };
    expect(tsconfig.extends).toBe('../../tsconfig.base.json');
    expect(tsconfig.compilerOptions?.baseUrl).toBe('.');
    expect(tsconfig.compilerOptions?.paths).toEqual({
      '@ventogame/core': ['../core/src/index.ts'],
      '@ventogame/graphics': ['../graphics/src/index.ts'],
      '@ventogame/renderer-2d': ['../renderer-2d/src/index.ts'],
    });
    expect(tsconfig.compilerOptions?.lib).toBeUndefined();
    expect(tsconfig.include).toEqual(['src/**/*.ts']);
    const base = JSON.parse(readFileSync(join(repoRoot, 'tsconfig.base.json'), 'utf8')) as {
      compilerOptions?: { lib?: string[]; strict?: boolean };
    };
    expect(base.compilerOptions?.lib).toEqual(['ES2022']);
    expect(base.compilerOptions?.strict).toBe(true);
  });

  test('README 记录职责 / 依赖 / API / 图集与 UV 约定 / 排版规则 / 打字机语义 / 证据等级 / 限制', () => {
    const readmePath = join(packageDir, 'README.md');
    expect(existsSync(readmePath)).toBe(true);
    const readme = readFileSync(readmePath, 'utf8');
    for (const expected of [
      'BUILTIN_5X7_FONT',
      'createFontSubset',
      'buildGlyphAtlas',
      'uploadFontAtlas',
      'FontAtlasTexture',
      'layoutText',
      'measureText',
      'Typewriter',
      'buildTextSprites',
      'addTextToBatch',
      'v=0',
      'bottom-up',
      'ADR-0026',
      '证据等级',
      '限制',
      '中文',
      'SpriteBatch',
    ]) {
      expect(readme).toContain(expected);
    }
  });
});
