/**
 * WebGPU mipmap 生成全屏 blit WGSL 资产与字符串模块测试（P1 切片准备）。
 *
 * 覆盖：
 * - `assets/shaders/mipmap-blit.wgsl` 存在、非空，入口点 / 绑定 / 采样 / 不镜像 UV 公式完整，
 *   不含手写 GLSL 关键字；
 * - `packages/graphics/src/webgpu/mipmap-blit-wgsl.ts` 导出的 `MIPMAP_BLIT_WGSL` 与 WGSL
 *   资产逐字节一致，且可由 `tools/build-engine-shaders.ts` 从资产重新生成（测试只写临时目录）；
 * - 新模块静态边界：无 import / DOM / 平台 API / 渠道名 / 手写 GLSL / backend 分支；
 * - 构建链兼容：`buildEngineShaders` 经 naga 31.0.1 编译 `mipmap-blit.wgsl` 成功并生成
 *   GLSL + meta（不破坏 sprite-batch 产物）。
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import * as ts from 'typescript';

import { MIPMAP_BLIT_WGSL } from '../packages/graphics/src/webgpu/mipmap-blit-wgsl';
import {
  MIPMAP_BLIT_WGSL_ASSET,
  MIPMAP_BLIT_WGSL_MODULE,
  buildEngineShaders,
  emitMipmapBlitWgslModule,
  generateMipmapBlitWgslModule,
  renderMipmapBlitWgslModule,
} from '../tools/build-engine-shaders';
import { REPO_ROOT } from '../tools/build-shaders';

const ASSET_TEXT = readFileSync(MIPMAP_BLIT_WGSL_ASSET, 'utf8');
const MODULE_TEXT = readFileSync(MIPMAP_BLIT_WGSL_MODULE, 'utf8');

const FORBIDDEN_GLSL_TOKENS: readonly { readonly label: string; readonly pattern: RegExp }[] = [
  { label: '#version', pattern: /#version\b/ },
  { label: 'layout(...)', pattern: /\blayout\s*\(/ },
  { label: 'gl_Position', pattern: /\bgl_Position\b/ },
  { label: 'precision highp/mediump/lowp', pattern: /\bprecision\s+(?:highp|mediump|lowp)\b/ },
  { label: 'uniform sampler2D', pattern: /\buniform\s+(?:highp\s+)?sampler2D\b/ },
  { label: 'GLSL void main()', pattern: /\bvoid\s+main\s*\(\s*\)/ },
];

const CHANNEL_NAME_PATTERN =
  /\b(wechat|weixin|poki|adsense|crazygames|gamedistribution|yandex|playgama|admob|douyin|bytedance)\b/i;

function expectNoGlslTokens(text: string, label: string): void {
  for (const token of FORBIDDEN_GLSL_TOKENS) {
    expect({ label, token: token.label, matched: token.pattern.test(text) }).toEqual({
      label,
      token: token.label,
      matched: false,
    });
  }
}

describe('assets/shaders/mipmap-blit.wgsl 资产契约', () => {
  test('存在、非空、仅 WGSL 源目录成员', () => {
    expect(existsSync(MIPMAP_BLIT_WGSL_ASSET)).toBe(true);
    expect(statSync(MIPMAP_BLIT_WGSL_ASSET).isFile()).toBe(true);
    expect(ASSET_TEXT.trim().length).toBeGreaterThan(0);
    expect(MIPMAP_BLIT_WGSL_ASSET).toBe(join(REPO_ROOT, 'assets', 'shaders', 'mipmap-blit.wgsl'));
    const shaderDir = join(REPO_ROOT, 'assets', 'shaders');
    const files = readdirSync(shaderDir).sort();
    expect(files.every((name) => name.endsWith('.wgsl'))).toBe(true);
    expect(files).toContain('sprite-batch.wgsl');
    expect(files).toContain('mipmap-blit.wgsl');
  });

  test('入口点 vs_main / fs_main 与 group 0 绑定约定（无 UBO / 无顶点缓冲）', () => {
    expect(ASSET_TEXT).toContain('@group(0) @binding(0) var sourceTexture: texture_2d<f32>;');
    expect(ASSET_TEXT).toContain('@group(0) @binding(1) var sourceSampler: sampler;');
    expect(ASSET_TEXT).not.toMatch(/@group\(0\)\s*@binding\([2-9]\d*\)/);
    expect(ASSET_TEXT).toMatch(/@vertex\s+fn\s+vs_main\s*\(/);
    expect(ASSET_TEXT).toMatch(/@fragment\s+fn\s+fs_main\s*\(/);
    expect(ASSET_TEXT).toContain('@builtin(vertex_index)');
    expect(ASSET_TEXT).toContain('@location(0) uv: vec2<f32>');
    expect(ASSET_TEXT).toContain('@location(0) vec4<f32>');
    // 无顶点属性输入（不需要顶点缓冲 / 索引缓冲 / UBO）。
    expect(ASSET_TEXT).not.toMatch(/fn\s+vs_main\s*\([^)]*@location\s*\(/);
    expect(ASSET_TEXT).not.toMatch(/\bvar<uniform>/);
    expect(ASSET_TEXT).not.toContain('@group(0) @binding(2)');
  });

  test('fragment 使用显式 LOD 0 的 textureSampleLevel，且无 GLSL 关键字', () => {
    expect(ASSET_TEXT).toContain(
      'textureSampleLevel(sourceTexture, sourceSampler, in.uv, 0.0)',
    );
    // 避免在片段中使用隐式导数采样。
    expect(ASSET_TEXT).not.toMatch(/\btextureSample\s*\(/);
    expectNoGlslTokens(ASSET_TEXT, 'assets/shaders/mipmap-blit.wgsl');
  });

  test('全屏三角形 UV 推导为 0.5 - ndc.y * 0.5，保证不上下 / 左右镜像', () => {
    // NDC y=+1 为屏幕顶部（framebuffer y=0），纹理 v=0 为顶部：
    // 顶部 uv.y=0、底部 uv.y=1；左 uv.x=0、右 uv.x=1。
    expect(ASSET_TEXT).toContain('let x = select(-1.0, 3.0, vertexIndex == 1u);');
    expect(ASSET_TEXT).toContain('let y = select(-1.0, 3.0, vertexIndex == 2u);');
    expect(ASSET_TEXT).toContain(
      'out.uv = vec2<f32>(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);',
    );
    expect(ASSET_TEXT).toContain('out.clip_position = vec4<f32>(ndc, 0.0, 1.0);');
    // 注释记录坐标推导与不镜像结论。
    expect(ASSET_TEXT).toContain('ndc.y = +1');
    expect(ASSET_TEXT).toContain('uv.y = 0');
    expect(ASSET_TEXT).toContain('不上下翻转');
  });
});

describe('mipmap-blit-wgsl.ts 生成模块同步与静态边界', () => {
  test('MIPMAP_BLIT_WGSL 与 assets/shaders/mipmap-blit.wgsl 逐字节一致', () => {
    expect(MIPMAP_BLIT_WGSL).toBe(ASSET_TEXT);
    expect(Buffer.byteLength(MIPMAP_BLIT_WGSL, 'utf8')).toBe(
      Buffer.byteLength(ASSET_TEXT, 'utf8'),
    );
    expect(Buffer.from(MIPMAP_BLIT_WGSL, 'utf8').equals(Buffer.from(ASSET_TEXT, 'utf8'))).toBe(
      true,
    );
    expect(MODULE_TEXT).toContain(
      '// Generated from assets/shaders/mipmap-blit.wgsl; do not edit. 同步测试见 tests/mipmap-blit-wgsl.test.ts.',
    );
    expect(MODULE_TEXT).toContain('export const MIPMAP_BLIT_WGSL = `');
  });

  test('生成函数从资产得到与入库模块逐字节一致的源码；emit 只写指定临时路径', () => {
    expect(generateMipmapBlitWgslModule()).toBe(MODULE_TEXT);
    expect(renderMipmapBlitWgslModule(ASSET_TEXT)).toBe(MODULE_TEXT);

    const tempDir = mkdtempSync(join(tmpdir(), 'vento-mipmap-blit-gen-'));
    try {
      const tempModule = join(tempDir, 'mipmap-blit-wgsl.ts');
      const written = emitMipmapBlitWgslModule(tempModule);
      expect(written).toBe(tempModule);
      expect(readFileSync(tempModule, 'utf8')).toBe(MODULE_TEXT);
      // 生成动作没有触碰仓库内模块文件（仍与原始内容一致）。
      expect(readFileSync(MIPMAP_BLIT_WGSL_MODULE, 'utf8')).toBe(MODULE_TEXT);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test('模块源码无 import / DOM / 平台 API / 渠道名 / GLSL 字面量 / backend 分支', () => {
    const sourceFile = ts.createSourceFile(
      MIPMAP_BLIT_WGSL_MODULE,
      MODULE_TEXT,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );
    const forbiddenIdentifiers = new Set([
      'window',
      'document',
      'navigator',
      'requestAnimationFrame',
      'cancelAnimationFrame',
      'wx',
      'tt',
      'GPUDevice',
      'GPUAdapter',
      'GPUQueue',
      'GPUCanvasContext',
      'WebGL2RenderingContext',
      'WebGLRenderingContext',
      'HTMLCanvasElement',
      'OffscreenCanvas',
      'ImageBitmap',
    ]);
    const violations: string[] = [];
    const scan = (node: ts.Node): void => {
      if (
        ts.isImportDeclaration(node) ||
        ts.isImportEqualsDeclaration(node) ||
        ts.isExportDeclaration(node)
      ) {
        violations.push(`forbidden import/export declaration: ${node.getText(sourceFile).slice(0, 80)}`);
      }
      if (ts.isCallExpression(node)) {
        const callee = node.expression;
        const isDynamicImport = callee.kind === ts.SyntaxKind.ImportKeyword;
        const isRequire = ts.isIdentifier(callee) && callee.text === 'require';
        if (isDynamicImport || isRequire) {
          violations.push(`forbidden module load: ${node.getText(sourceFile).slice(0, 80)}`);
        }
      }
      if (ts.isIdentifier(node) && forbiddenIdentifiers.has(node.text)) {
        violations.push(`forbidden identifier: ${node.text}`);
      }
      if (ts.isPropertyAccessExpression(node) && node.name.text === 'backend') {
        violations.push(`forbidden .backend access: ${node.getText(sourceFile)}`);
      }
      if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
        const text = node.text;
        if (CHANNEL_NAME_PATTERN.test(text)) {
          violations.push(`channel name in literal: ${text.slice(0, 60)}`);
        }
        for (const token of FORBIDDEN_GLSL_TOKENS) {
          if (token.pattern.test(text)) {
            violations.push(`GLSL token ${token.label} in literal: ${text.slice(0, 60)}`);
          }
        }
      }
      ts.forEachChild(node, scan);
    };
    scan(sourceFile);
    expect(violations).toEqual([]);
  });
});

describe('buildEngineShaders 构建链兼容（naga 31.0.1）', () => {
  let tempDir = '';
  let outputs: readonly string[] = [];

  beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'vento-mipmap-blit-build-'));
    const result = await buildEngineShaders({ outputDir: tempDir, verbose: false });
    outputs = result.outputs;
  });

  afterAll(() => {
    if (tempDir.length > 0) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test('编译 mipmap-blit.wgsl 生成 vertex/fragment GLSL + meta，并保留 sprite-batch 产物', () => {
    expect(tempDir.startsWith(REPO_ROOT)).toBe(false);
    const generated = outputs.map((file) => basename(file)).sort();
    expect(generated).toEqual(
      [
        'builtin-probe.fragment.webgl2.glsl',
        'builtin-probe.vertex.webgl2.glsl',
        'builtin-probe.webgl2.meta.json',
        'environment-sky.fragment.webgl2.glsl',
        'environment-sky.vertex.webgl2.glsl',
        'environment-sky.webgl2.meta.json',
        'environment-weather.fragment.webgl2.glsl',
        'environment-weather.vertex.webgl2.glsl',
        'environment-weather.webgl2.meta.json',
        'mipmap-blit.fragment.webgl2.glsl',
        'mipmap-blit.vertex.webgl2.glsl',
        'mipmap-blit.webgl2.meta.json',
        'mesh-lit.fragment.webgl2.glsl',
        'mesh-lit.vertex.webgl2.glsl',
        'mesh-lit.webgl2.meta.json',
        'sprite-batch.fragment.webgl2.glsl',
        'sprite-batch.vertex.webgl2.glsl',
        'sprite-batch.webgl2.meta.json',
      ].sort(),
    );
    for (const name of [
      'builtin-probe.vertex.webgl2.glsl',
      'builtin-probe.fragment.webgl2.glsl',
      'builtin-probe.webgl2.meta.json',
      'mipmap-blit.vertex.webgl2.glsl',
      'mipmap-blit.fragment.webgl2.glsl',
      'mipmap-blit.webgl2.meta.json',
      'sprite-batch.vertex.webgl2.glsl',
      'sprite-batch.fragment.webgl2.glsl',
      'sprite-batch.webgl2.meta.json',
    ]) {
      expect(existsSync(join(tempDir, name))).toBe(true);
      expect(statSync(join(tempDir, name)).size).toBeGreaterThan(0);
    }

    const vertexGlsl = readFileSync(join(tempDir, 'mipmap-blit.vertex.webgl2.glsl'), 'utf8');
    const fragmentGlsl = readFileSync(join(tempDir, 'mipmap-blit.fragment.webgl2.glsl'), 'utf8');
    expect(vertexGlsl).toContain('#version 300 es');
    expect(fragmentGlsl).toContain('#version 300 es');
    // 顶点着色器由 vertex_index 生成全屏三角形（无顶点属性输入）。
    expect(vertexGlsl).toContain('gl_VertexID');
    expect(fragmentGlsl).toContain('textureLod');
  });

  test('mipmap-blit meta 记录入口点与 texture/sampler 绑定（group 0 / binding 0、1）', () => {
    const meta = JSON.parse(
      readFileSync(join(tempDir, 'mipmap-blit.webgl2.meta.json'), 'utf8'),
    ) as {
      schemaVersion: number;
      nagaVersion: string;
      source: string;
      language: string;
      glslVersion: number;
      stages: {
        stage: string;
        entryPoint: string;
        file: string;
        uniformBlocks: unknown[];
        textures: {
          kind: string;
          texture: { group: number; binding: number; name: string };
          sampler: { group: number; binding: number; name: string } | null;
        }[];
      }[];
    };
    expect(meta.schemaVersion).toBe(1);
    expect(meta.nagaVersion).toBe('31.0.1');
    expect(meta.source).toBe('assets/shaders/mipmap-blit.wgsl');
    expect(meta.language).toBe('glsl-es-300');
    expect(meta.glslVersion).toBe(300);
    expect(meta.stages.map((stage) => [stage.stage, stage.entryPoint, stage.file])).toEqual([
      ['vertex', 'vs_main', 'mipmap-blit.vertex.webgl2.glsl'],
      ['fragment', 'fs_main', 'mipmap-blit.fragment.webgl2.glsl'],
    ]);

    const vertex = meta.stages[0]!;
    const fragment = meta.stages[1]!;
    expect(vertex.uniformBlocks).toEqual([]);
    expect(vertex.textures).toEqual([]);
    expect(fragment.uniformBlocks).toEqual([]);
    expect(fragment.textures).toHaveLength(1);
    expect(fragment.textures[0]).toMatchObject({
      kind: 'sampled-texture',
      texture: { group: 0, binding: 0, name: 'sourceTexture' },
      sampler: { group: 0, binding: 1, name: 'sourceSampler' },
    });
  });
});
