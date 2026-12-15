/**
 * 第四轮独立验收 — graphics 静态边界守卫扩展。
 *
 * 独立于既有 `tests/graphics-boundary-static.test.ts`，用 TypeScript AST 重新扫描
 * `packages/graphics/src`，并验证守卫规则本身不是空转：
 * - 源码字符串字面量 / 模板片段不得含手写 GLSL 特征；
 * - 源码标识符不得引用 DOM / WebGL / WebGPU 全局类型；
 * - 扫描确实读到了源码与字面量，且既有守卫规则仍覆盖这些类别。
 *
 * 本文件只读源码，不修改生产代码。
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import * as ts from 'typescript';

const REPO_ROOT = resolve(import.meta.dir, '..');
const SRC_DIR = resolve(REPO_ROOT, 'packages', 'graphics', 'src');
const GUARD_TEST = resolve(REPO_ROOT, 'tests', 'graphics-boundary-static.test.ts');

/**
 * 既有的最小 GLSL 特征（#version + precision）加上独立扩展检查中使用的
 * 其它明确 GLSL 语法特征；命中任意一条都视为 graphics/src 里出现手写 GLSL。
 */
const GLSL_PATTERNS: readonly { readonly label: string; readonly pattern: RegExp }[] = [
  { label: '#version 300 es', pattern: /#version\s+300\s+es\b/ },
  { label: 'precision 限定符', pattern: /\bprecision\s+(?:highp|mediump|lowp)\b/ },
  { label: 'layout(location=...)', pattern: /\blayout\s*\(\s*location\s*=/ },
  { label: 'gl_Position', pattern: /\bgl_Position\b/ },
  { label: 'gl_FragColor', pattern: /\bgl_FragColor\b/ },
  { label: 'void main()', pattern: /\bvoid\s+main\s*\(/ },
];

/**
 * DOM / WebGL / WebGPU 全局类型（既有守卫是前两组的核心子集；这里扩展覆盖
 * WebGPU 子资源句柄类型，确保独立检查比既有守卫更严格）。
 */
const DOM_TYPE_PATTERNS: readonly { readonly label: string; readonly pattern: RegExp }[] = [
  { label: 'WebGL context', pattern: /^WebGL2?RenderingContext$/ },
  {
    label: 'WebGL handle/object',
    pattern:
      /^WebGL(?:Texture|Framebuffer|Renderbuffer|Program|Shader|Buffer|VertexArrayObject|UniformLocation|Query|Sampler|TransformFeedback|ActiveInfo|ContextAttributes)$/,
  },
  { label: 'DOM canvas/image', pattern: /^HTML(?:Canvas|Image|Video)Element$/ },
  { label: 'OffscreenCanvas', pattern: /^OffscreenCanvas$/ },
  { label: 'ImageBitmap', pattern: /^ImageBitmap$/ },
  { label: 'ImageData', pattern: /^ImageData$/ },
  {
    label: 'WebGPU base type',
    pattern: /^GPU(?:Device|Adapter|Queue|CanvasContext|ExternalTexture)$/,
  },
  {
    label: 'WebGPU resource type',
    pattern:
      /^GPU(?:Buffer|Texture|TextureView|Sampler|ShaderModule|BindGroup|BindGroupLayout|PipelineLayout|RenderPipeline|ComputePipeline|CommandBuffer|CommandEncoder|RenderPassEncoder|ComputePassEncoder|QuerySet)$/,
  },
  {
    label: 'WebGPU enum namespace',
    pattern:
      /^GPU(?:BufferUsage|TextureUsage|ShaderStage|MapMode|ColorWrite|AddressMode|FilterMode|CompareFunction|PrimitiveTopology|CullMode|FrontFace|BlendFactor|BlendOperation|IndexFormat|VertexFormat|VertexStepMode)$/,
  },
];

type TextNode = ts.Node & { readonly text: string };

function literalText(node: ts.Node): string | undefined {
  switch (node.kind) {
    case ts.SyntaxKind.StringLiteral:
    case ts.SyntaxKind.NoSubstitutionTemplateLiteral:
    case ts.SyntaxKind.TemplateHead:
    case ts.SyntaxKind.TemplateMiddle:
    case ts.SyntaxKind.TemplateTail:
      return (node as TextNode).text;
    default:
      return undefined;
  }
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

interface ScanResult {
  readonly files: number;
  readonly literals: number;
  readonly glslHits: readonly string[];
  readonly domTypeHits: readonly string[];
}

function scanGraphicsSource(): ScanResult {
  const files = collectTsFiles(SRC_DIR);
  const glslHits: string[] = [];
  const domTypeHits: string[] = [];
  let literals = 0;

  for (const file of files) {
    const sourceFile = ts.createSourceFile(
      file,
      readFileSync(file, 'utf8'),
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );
    const label = relative(REPO_ROOT, file);

    const visit = (node: ts.Node): void => {
      const text = literalText(node);
      if (text !== undefined) {
        literals += 1;
        for (const { label: patternLabel, pattern } of GLSL_PATTERNS) {
          if (pattern.test(text)) {
            glslHits.push(`${label}: ${patternLabel}: ${text.slice(0, 80)}`);
          }
        }
      }
      if (ts.isIdentifier(node)) {
        for (const { label: patternLabel, pattern } of DOM_TYPE_PATTERNS) {
          if (pattern.test(node.text)) {
            domTypeHits.push(`${label}: ${patternLabel}: ${node.text}`);
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  }

  return { files: files.length, literals, glslHits, domTypeHits };
}

describe('第四轮验收 — graphics 静态边界守卫扩展（独立 AST 扫描）', () => {
  const scan = scanGraphicsSource();

  test('扫描非空：读出全部 graphics/src 文件与字面量（规则没有空转）', () => {
    expect(scan.files).toBeGreaterThan(0);
    expect(scan.literals).toBeGreaterThan(20);
  });

  test('源码字符串 / 模板字面量不含手写 GLSL 特征（含最小守卫之外的形式）', () => {
    expect(scan.glslHits).toEqual([]);
  });

  test('源码标识符不含 DOM / WebGL / WebGPU 全局类型（扩展名单比既有守卫更严格）', () => {
    expect(scan.domTypeHits).toEqual([]);
  });

  test('既有守卫仍注册了 GLSL 与 DOM/GL 两类规则，且独立特征能命中合成样本', () => {
    const guardSource = readFileSync(GUARD_TEST, 'utf8');
    expect(guardSource).toContain('GLSL_LITERAL_PATTERNS');
    expect(guardSource).toContain('FORBIDDEN_DOM_TYPE_PATTERNS');
    expect(guardSource).toContain('#version\\s+300\\s+es');
    expect(guardSource).toContain('precision\\s+(?:highp|mediump|lowp)');
    expect(guardSource).toContain('WebGL2?RenderingContext');
    expect(guardSource).toContain('OffscreenCanvas');
    expect(guardSource).toContain('glslLiterals');
    expect(guardSource).toContain('domTypeIdentifiers');

    // 规则有效性（不空转）：合成的手写 GLSL / DOM 类型必须命中。
    const glslSamples = [
      '#version 300 es\nprecision highp float;',
      'precision mediump float;',
      'layout(location = 0) in vec3 position;',
      'gl_Position = vec4(0.0);',
      'void main() { gl_FragColor = vec4(1.0); }',
    ];
    for (const sample of glslSamples) {
      expect(GLSL_PATTERNS.some(({ pattern }) => pattern.test(sample))).toBe(true);
    }
    const domSamples = [
      'WebGL2RenderingContext',
      'WebGLRenderingContext',
      'WebGLTexture',
      'HTMLCanvasElement',
      'OffscreenCanvas',
      'ImageBitmap',
      'ImageData',
      'GPUDevice',
      'GPUTexture',
      'GPUBufferUsage',
    ];
    for (const sample of domSamples) {
      expect(DOM_TYPE_PATTERNS.some(({ pattern }) => pattern.test(sample))).toBe(true);
    }

    // 不误伤：模块自身的合法命名 / 零散单词不应命中。
    for (const benign of ['RenderTarget', 'TextureHandle', 'BufferHandle', 'texture', 'precision', 'highp']) {
      expect(DOM_TYPE_PATTERNS.some(({ pattern }) => pattern.test(benign))).toBe(false);
      expect(GLSL_PATTERNS.some(({ pattern }) => pattern.test(benign))).toBe(false);
    }
  });
});
