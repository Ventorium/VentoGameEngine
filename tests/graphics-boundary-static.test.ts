/**
 * P1 切片 B 独立验收：graphics 模块边界静态扫描。
 *
 * 用 TypeScript 编译器 API 解析 `packages/graphics/src` 的真实源码（注释会被忽略），
 * 断言模块依赖方向、平台 API、渠道名字符串与"按后端名分支"约束。
 * 只读取源码与 package.json，不修改任何生产文件。
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import * as ts from 'typescript';

const repoRoot = resolve(import.meta.dir, '..');
const graphicsDir = join(repoRoot, 'packages', 'graphics');
const srcDir = join(graphicsDir, 'src');

const ALLOWED_EXTERNAL_MODULES = new Set(['@ventogame/core']);
const FORBIDDEN_MODULE_PREFIXES = [
  '@ventogame/platform',
  '@ventogame/platform-services',
  '@ventogame/scene',
  '@ventogame/engine',
] as const;
const PLATFORM_GLOBAL_OBJECTS = new Set(['wx', 'tt', 'document', 'window']);
const CHANNEL_NAME_PATTERN =
  /\b(wechat|weixin|poki|adsense|crazygames|gamedistribution|yandex|playgama|admob|douyin|bytedance)\b/i;
const EQUALITY_OPERATORS: readonly ts.SyntaxKind[] = [
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
];
/**
 * 手写 GLSL 的明确特征（ADR-0008 / ADR-0016）：graphics/src 只消费构建期
 * 生成的 GLSL（通过 ShaderDesc.code 传入），不得在这里写 GLSL 字面量。
 */
const GLSL_LITERAL_PATTERNS: readonly { readonly label: string; readonly pattern: RegExp }[] = [
  { label: 'GLSL ES 3.00 版本声明', pattern: /#version\s+300\s+es\b/ },
  { label: 'GLSL 精度限定符', pattern: /\bprecision\s+(?:highp|mediump|lowp)\b/ },
];
/**
 * DOM / WebGL / WebGPU 全局类型：graphics/src 必须使用自定义结构类型，
 * 不得直接引用平台上下文类型（WebGL2 上下文由 Platform Adapter 注入）。
 */
const FORBIDDEN_DOM_TYPE_PATTERNS: readonly RegExp[] = [
  /^WebGL2?RenderingContext$/,
  /^WebGL(?:Texture|Framebuffer|Renderbuffer|Program|Shader|Buffer|VertexArrayObject|UniformLocation|Query|Sampler|TransformFeedback|ActiveInfo|ContextAttributes)$/,
  /^HTML(?:Canvas|Image|Video)Element$/,
  /^OffscreenCanvas$/,
  /^ImageBitmap$/,
  /^ImageData$/,
  /^GPU(?:Device|Adapter|Queue|CanvasContext)$/,
];

interface Violation {
  readonly file: string;
  readonly line: number;
  readonly detail: string;
}

interface ScanResult {
  readonly imports: Violation[];
  readonly platformApis: Violation[];
  readonly channelNames: Violation[];
  readonly backendBranches: Violation[];
  readonly glslLiterals: Violation[];
  readonly domTypeIdentifiers: Violation[];
}

function collectTsFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectTsFiles(full));
    } else if (entry.name.endsWith('.ts')) {
      files.push(full);
    }
  }
  return files.sort();
}

/** 取字符串 / 模板字面量的文本；注释不会被当成节点文本。 */
function literalText(node: ts.Node): string | undefined {
  switch (node.kind) {
    case ts.SyntaxKind.StringLiteral:
    case ts.SyntaxKind.NoSubstitutionTemplateLiteral:
    case ts.SyntaxKind.TemplateHead:
    case ts.SyntaxKind.TemplateMiddle:
    case ts.SyntaxKind.TemplateTail:
      return (node as unknown as { readonly text: string }).text;
    default:
      return undefined;
  }
}

function isBackendAccess(node: ts.Node): boolean {
  return ts.isPropertyAccessExpression(node) && node.name.text === 'backend';
}

function scanGraphicsSource(): ScanResult {
  const imports: Violation[] = [];
  const platformApis: Violation[] = [];
  const channelNames: Violation[] = [];
  const backendBranches: Violation[] = [];
  const glslLiterals: Violation[] = [];
  const domTypeIdentifiers: Violation[] = [];

  for (const file of collectTsFiles(srcDir)) {
    const text = readFileSync(file, 'utf8');
    const sourceFile = ts.createSourceFile(
      file,
      text,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );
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
            detail: `相对导入越出 packages/graphics/src：${specifier}`,
          });
        }
        return;
      }
      if (ALLOWED_EXTERNAL_MODULES.has(specifier)) return;
      const forbidden = FORBIDDEN_MODULE_PREFIXES.find(
        (prefix) => specifier === prefix || specifier.startsWith(`${prefix}/`),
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
        const isRequire = ts.isIdentifier(node.expression) && node.expression.text === 'require';
        const firstArgument = node.arguments[0];
        if ((isDynamicImport || isRequire) && firstArgument !== undefined) {
          if (ts.isStringLiteral(firstArgument)) {
            checkModuleSpecifier(firstArgument.text, firstArgument);
          }
        }
      }

      // wx. / tt. / document. / window. 以及 globalThis 上的同名成员。
      if (ts.isPropertyAccessExpression(node)) {
        if (ts.isIdentifier(node.expression)) {
          const owner = node.expression.text;
          if (PLATFORM_GLOBAL_OBJECTS.has(owner)) {
            platformApis.push({
              file: fileLabel,
              line: lineOf(node),
              detail: `平台 API 成员访问：${node.getText(sourceFile)}`,
            });
          } else if (
            owner === 'globalThis' &&
            PLATFORM_GLOBAL_OBJECTS.has(node.name.text)
          ) {
            platformApis.push({
              file: fileLabel,
              line: lineOf(node),
              detail: `平台 API 成员访问：${node.getText(sourceFile)}`,
            });
          }
        }
      }
      if (ts.isElementAccessExpression(node) && ts.isIdentifier(node.expression)) {
        const owner = node.expression.text;
        const key = node.argumentExpression;
        if (
          key !== undefined &&
          ts.isStringLiteral(key) &&
          (PLATFORM_GLOBAL_OBJECTS.has(owner) || owner === 'globalThis') &&
          PLATFORM_GLOBAL_OBJECTS.has(key.text)
        ) {
          platformApis.push({
            file: fileLabel,
            line: lineOf(node),
            detail: `平台 API 计算成员访问：${node.getText(sourceFile)}`,
          });
        }
      }

      // 渠道名只允许出现在文档/注释里（注释不是 AST 节点），字符串字面量一律禁止。
      const literal = literalText(node);
      if (literal !== undefined) {
        const match = CHANNEL_NAME_PATTERN.exec(literal);
        if (match !== null) {
          channelNames.push({
            file: fileLabel,
            line: lineOf(node),
            detail: `字符串字面量命中渠道名 "${match[1] ?? ''}"：${literal.slice(0, 80)}`,
          });
        }
        for (const entry of GLSL_LITERAL_PATTERNS) {
          if (entry.pattern.test(literal)) {
            glslLiterals.push({
              file: fileLabel,
              line: lineOf(node),
              detail: `字符串字面量含手写 GLSL（${entry.label}）：${literal.slice(0, 80)}`,
            });
          }
        }
      }

      if (ts.isIdentifier(node)) {
        for (const pattern of FORBIDDEN_DOM_TYPE_PATTERNS) {
          if (pattern.test(node.text)) {
            domTypeIdentifiers.push({
              file: fileLabel,
              line: lineOf(node),
              detail: `引用了 DOM/GL 全局类型标识符：${node.text}`,
            });
          }
        }
      }

      // 禁止按后端名分支（比较/切换 .backend）。
      if (ts.isBinaryExpression(node) && EQUALITY_OPERATORS.includes(node.operatorToken.kind)) {
        const comparesBackendToLiteral =
          (isBackendAccess(node.left) && ts.isStringLiteralLike(node.right)) ||
          (isBackendAccess(node.right) && ts.isStringLiteralLike(node.left));
        if (comparesBackendToLiteral) {
          backendBranches.push({
            file: fileLabel,
            line: lineOf(node),
            detail: `按后端名分支：${node.getText(sourceFile)}`,
          });
        }
      }
      if (ts.isSwitchStatement(node) && isBackendAccess(node.expression)) {
        backendBranches.push({
          file: fileLabel,
          line: lineOf(node),
          detail: `按后端名分支：${node.getText(sourceFile).slice(0, 80)}`,
        });
      }

      ts.forEachChild(node, visit);
    };

    visit(sourceFile);
  }

  return {
    imports,
    platformApis,
    channelNames,
    backendBranches,
    glslLiterals,
    domTypeIdentifiers,
  };
}

function formatViolations(violations: readonly Violation[]): string {
  return violations.map((violation) => `${violation.file}:${violation.line} ${violation.detail}`).join('\n');
}

const scan = scanGraphicsSource();

describe('P1 切片 B — graphics 模块边界静态扫描', () => {
  test('源码只依赖 @ventogame/core 与自身相对模块，不依赖 platform/scene/engine/platform-services', () => {
    expect(formatViolations(scan.imports)).toBe('');
  });

  test('源码不出现 wx./tt./document./window. 平台 API', () => {
    expect(formatViolations(scan.platformApis)).toBe('');
  });

  test('源码字符串字面量不出现渠道名（wechat/poki/adsense 等）', () => {
    expect(formatViolations(scan.channelNames)).toBe('');
  });

  test('源码不按后端名分支（不比较 / 切换 .backend）', () => {
    expect(formatViolations(scan.backendBranches)).toBe('');
  });

  test('源码字符串字面量不出现手写 GLSL（#version 300 es / precision highp|mediump|lowp）', () => {
    expect(formatViolations(scan.glslLiterals)).toBe('');
  });

  test('源码不出现 WebGL2RenderingContext / WebGLRenderingContext / HTMLCanvasElement 等 DOM/GL 全局类型', () => {
    expect(formatViolations(scan.domTypeIdentifiers)).toBe('');
  });

  test('packages/graphics/package.json 只声明 @ventogame/core 依赖', () => {
    const pkg = JSON.parse(readFileSync(join(graphicsDir, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
      optionalDependencies?: Record<string, string>;
    };
    expect(Object.keys(pkg.dependencies ?? {})).toEqual(['@ventogame/core']);
    expect(Object.keys(pkg.devDependencies ?? {})).toEqual([]);
    expect(Object.keys(pkg.peerDependencies ?? {})).toEqual([]);
    expect(Object.keys(pkg.optionalDependencies ?? {})).toEqual([]);
  });
});
