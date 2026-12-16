/**
 * `@ventogame/environment-renderer` 模块边界静态扫描。
 *
 * 用 TypeScript 编译器 API 解析 `packages/environment-renderer/src` 真实源码：
 * - 只允许 `@ventogame/core` / `@ventogame/environment` / `@ventogame/graphics` 与包内相对导入；
 *   禁止 node: / 第三方 / 其他 @ventogame 包；
 * - 无 DOM / 平台 / 宿主全局标识符、无 GPU/图形平台类型、无后端名/渠道名字面量；
 * - 无 `.backend` 属性访问、无按后端分支；无 WGSL/GLSL 源码文本嵌入（不做运行时转译）；
 * - 无 `any`、无 @ts-ignore、无定时器 / 随机 / 系统时间 / 动态代码；
 * - package.json / tsconfig / README / assets/shaders 契约。
 */

import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import * as ts from 'typescript';

const repoRoot = resolve(import.meta.dir, '..');
const packageDir = join(repoRoot, 'packages', 'environment-renderer');
const srcDir = join(packageDir, 'src');

const ALLOWED_EXTERNAL_MODULES = new Set([
  '@ventogame/core',
  '@ventogame/environment',
  '@ventogame/graphics',
]);
const FORBIDDEN_MODULE_PREFIXES = [
  '@ventogame/platform',
  '@ventogame/platform-services',
  '@ventogame/scene',
  '@ventogame/engine',
  '@ventogame/renderer-2d',
  '@ventogame/environment-audio',
  '@ventogame/input',
  '@ventogame/assets',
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

/** 嵌入在 TS 字符串里的 WGSL / GLSL 源码特征（防止在源码内嵌着色器文本或运行时转译）。 */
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
            detail: `相对导入越出 packages/environment-renderer/src：${specifier}`,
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

describe('@ventogame/environment-renderer 静态边界', () => {
  test('源码文件存在且模块划分清晰', () => {
    const names = sourceFiles.map((file) => relative(srcDir, file));
    for (const expected of [
      'index.ts',
      'validation.ts',
      'shader.ts',
      'uniform-buffer.ts',
      'pass-renderer.ts',
    ]) {
      expect(names).toContain(expected);
    }
  });

  test('只依赖 core / environment / graphics 与包内相对模块；无 node: / 第三方 / 其他 @ventogame 包', () => {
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
      expect(text).not.toMatch(/\bstruct\s+EnvironmentUniforms\b/);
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

  test('不直接调用定时器/随机/系统时间/动态代码（时间由 controller 驱动）', () => {
    expect(format(scan.forbiddenCalls)).toBe('');
    expect(format(scan.forbiddenPropertyAccess)).toBe('');
    for (const file of sourceFiles) {
      const text = readFileSync(file, 'utf8');
      expect(text).not.toMatch(/\bsetInterval\b/);
      expect(text).not.toMatch(/\bDate\.now\b/);
      expect(text).not.toMatch(/\bMath\.random\b/);
      expect(text).not.toMatch(/\bnew\s+Date\b/);
    }
  });

  test('package.json：只依赖 core / environment / graphics，入口指向 src/index.ts', () => {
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
    expect(pkg.name).toBe('@ventogame/environment-renderer');
    expect(pkg.private).toBe(true);
    expect(pkg.type).toBe('module');
    expect(pkg.main).toBe('./src/index.ts');
    expect(pkg.module).toBe('./src/index.ts');
    expect(pkg.types).toBe('./src/index.ts');
    expect(pkg.exports).toEqual({ '.': './src/index.ts' });
    expect(pkg.dependencies).toEqual({
      '@ventogame/core': 'workspace:*',
      '@ventogame/environment': 'workspace:*',
      '@ventogame/graphics': 'workspace:*',
    });
    expect(pkg.devDependencies).toBeUndefined();
    expect(pkg.peerDependencies).toBeUndefined();
    expect(pkg.optionalDependencies).toBeUndefined();
  });

  test('tsconfig.json：继承根 base，仅映射 core / environment / graphics；无 DOM lib', () => {
    const tsconfig = JSON.parse(readFileSync(join(packageDir, 'tsconfig.json'), 'utf8')) as {
      extends?: string;
      compilerOptions?: { baseUrl?: string; paths?: Record<string, string[]>; lib?: string[] };
      include?: string[];
    };
    expect(tsconfig.extends).toBe('../../tsconfig.base.json');
    expect(tsconfig.compilerOptions?.baseUrl).toBe('.');
    expect(tsconfig.compilerOptions?.paths).toEqual({
      '@ventogame/core': ['../core/src/index.ts'],
      '@ventogame/environment': ['../environment/src/index.ts'],
      '@ventogame/graphics': ['../graphics/src/index.ts'],
    });
    expect(tsconfig.compilerOptions?.lib).toBeUndefined();
    expect(tsconfig.include).toEqual(['src/**/*.ts']);
    const base = JSON.parse(readFileSync(join(repoRoot, 'tsconfig.base.json'), 'utf8')) as {
      compilerOptions?: { lib?: string[]; strict?: boolean };
    };
    expect(base.compilerOptions?.lib).toEqual(['ES2022']);
    expect(base.compilerOptions?.strict).toBe(true);
  });

  test('README 记录 WGSL 结构、96 字节布局、API、证据等级与未实现范围', () => {
    const readmePath = join(packageDir, 'README.md');
    expect(existsSync(readmePath)).toBe(true);
    const readme = readFileSync(readmePath, 'utf8');
    for (const expected of [
      'struct EnvironmentUniforms',
      '96',
      'uniformVersion',
      'draw(3, 1, 0, 0)',
      'environment-sky.wgsl',
      'environment-weather.wgsl',
      'naga 31.0.1',
      'environmentShaderFromGenerated',
      'environmentShaderFromWgsl',
      'EnvironmentUniformBuffer',
      'EnvironmentSkyRenderer',
      'EnvironmentWeatherRenderer',
      'EnvironmentController',
      '证据等级',
      '未实现',
    ]) {
      expect(readme).toContain(expected);
    }
  });

  test('assets/shaders 只含 .wgsl 源文件，并包含两个环境着色器资产', () => {
    const shaderDir = join(repoRoot, 'assets', 'shaders');
    const names = readdirSync(shaderDir).sort();
    expect(names.length).toBeGreaterThan(0);
    expect(names.every((name) => name.endsWith('.wgsl'))).toBe(true);
    for (const expected of [
      'environment-sky.wgsl',
      'environment-weather.wgsl',
      'mipmap-blit.wgsl',
      'sprite-batch.wgsl',
    ]) {
      expect(names).toContain(expected);
    }
    const sky = readFileSync(join(shaderDir, 'environment-sky.wgsl'), 'utf8');
    const weather = readFileSync(join(shaderDir, 'environment-weather.wgsl'), 'utf8');
    expect(sky).toContain('struct EnvironmentUniforms');
    expect(weather).toContain('struct EnvironmentUniforms');
    expect(sky).not.toContain('#version');
    expect(weather).not.toContain('#version');
    expect(sky).not.toContain('layout(');
    expect(weather).not.toContain('layout(');
  });
});
