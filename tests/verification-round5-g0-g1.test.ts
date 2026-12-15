/**
 * 第五轮独立验收 —— G0/G1 交互端到端（只新增测试，不改生产代码 / 既有测试）。
 *
 * 覆盖：
 * - 真实 naga meta（临时目录现生成，不依赖预存 dist/）→ `loadNagaShaderMeta` →
 *   GLSL `ShaderDesc`（vertex / fragment）→ `NullGraphicsDevice` 创建 shader / pipeline；
 * - 查找未命中：`findNagaShaderStage` 返回 undefined，`shaderBindingMetaFromNaga` 抛
 *   `INVALID_ARGUMENT` 且 hint 列出可用 stage:entryPoint；
 * - loader 输出与输入 meta 无共享可变状态（加载后修改输入不会污染输出）；
 * - loader 严格校验独立抽检（未知字段 / 重复绑定 / 负数与小数 / 非法枚举 /
 *   重复 stage+entryPoint+file / 共享 sampler 合法 / sampler:null 与空 name 省略）；
 * - fake GL 上 `probeWebGL2Capabilities` / `probeWebGL2Limits`：L0 / L1 / L2 规则、
 *   msaa ∈ {1,2,4}、mrt clamp 1..4、stride 255、limits 映射与非法回退、引擎值默认；
 * - 探测只查询：不调用 getError、不查询 MAX_VERTEX_ATTRIB_STRIDE、不消费错误队列；
 * - 探测出的 limits 直接进入 Null 设备：4 字节对齐有效 stride 252 接受、256 / 255 拒绝，
 *   shaderLocation / vertex slot 按 MAX_VERTEX_ATTRIBS 生效。
 *
 * 证据等级：fake GL 单测（等级 1/2），不能代表真实浏览器或真机（见 07 §13）。
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { EngineError, isEngineError } from '../packages/core/src/index';
import {
  EXT_COLOR_BUFFER_FLOAT,
  EXT_TEXTURE_FILTER_ANISOTROPIC,
  INVALID_ENUM,
  INVALID_VALUE,
  L0_CAPABILITIES,
  MAX_COLOR_ATTACHMENTS,
  MAX_COMBINED_TEXTURE_IMAGE_UNITS,
  MAX_DRAW_BUFFERS,
  MAX_FRAGMENT_UNIFORM_BLOCKS,
  MAX_SAMPLES,
  MAX_TEXTURE_IMAGE_UNITS,
  MAX_TEXTURE_SIZE,
  MAX_UNIFORM_BLOCK_SIZE,
  MAX_UNIFORM_BUFFER_BINDINGS,
  MAX_VERTEX_ATTRIBS,
  MAX_VERTEX_ATTRIB_STRIDE,
  MAX_VERTEX_TEXTURE_IMAGE_UNITS,
  MAX_VERTEX_UNIFORM_BLOCKS,
  NO_ERROR,
  NullGraphicsDevice,
  UNIFORM_BUFFER_OFFSET_ALIGNMENT,
  WEBGL2_DEFAULT_MAX_BIND_GROUPS,
  WEBGL2_DEFAULT_MAX_BUFFER_SIZE,
  WEBGL2_MAX_VERTEX_ATTRIB_STRIDE,
  WEBKIT_EXT_TEXTURE_FILTER_ANISOTROPIC,
  deriveFeatureLevel,
  findNagaShaderStage,
  loadNagaShaderMeta,
  probeWebGL2Capabilities,
  probeWebGL2Limits,
  shaderBindingMetaFromNaga,
  type GraphicsCapabilities,
  type LoadedNagaShaderStage,
  type ShaderHandle,
  type WebGL2Context,
} from '../packages/graphics/src/index';
import { FakeWebGL2Context } from './fixtures/webgl2-fake-context';
import { buildShaders } from '../tools/build-shaders';

// ── 真实构建产物（临时目录；不依赖 dist/ 预存文件） ─────────────────────

const repoRoot = join(import.meta.dir, '..');
const workDir = mkdtempSync(join(tmpdir(), 'vento-verify5-g0g1-'));
const outputDir = join(workDir, 'shaders');
const buildResult = await buildShaders({ outputDir, verbose: false });
const metaPath = join(outputDir, 'basic.webgl2.meta.json');

afterAll(() => {
  rmSync(workDir, { recursive: true, force: true });
});

interface RawBindingLocation {
  group: number;
  binding: number;
  name: string;
}

interface RawUniformBlock {
  group: number;
  binding: number;
  name: string;
  glslName: string;
}

interface RawTexture {
  kind: string;
  glslName: string;
  texture: RawBindingLocation;
  sampler: RawBindingLocation | null;
}

interface RawStage {
  stage: string;
  entryPoint: string;
  file: string;
  uniformBlocks: RawUniformBlock[];
  textures: RawTexture[];
}

interface RawMeta {
  schemaVersion: number;
  generator: string;
  nagaVersion: string;
  source: string;
  language: string;
  glslVersion: number;
  stages: RawStage[];
}

/** 每次读取一份全新的 meta，避免测试间共享可变输入。 */
function freshRawMeta(): RawMeta {
  return JSON.parse(readFileSync(metaPath, 'utf8')) as RawMeta;
}

function expectInvalidMeta(input: unknown): EngineError {
  let caught: unknown;
  try {
    loadNagaShaderMeta(input);
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(EngineError);
  expect(isEngineError(caught)).toBe(true);
  const engineError = caught as EngineError;
  expect(engineError.code).toBe('INVALID_ARGUMENT');
  expect(engineError.hint).toBeTruthy();
  expect(engineError.message.length).toBeGreaterThan(0);
  return engineError;
}

function expectEngineError(fn: () => unknown): EngineError {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(EngineError);
  expect(isEngineError(caught)).toBe(true);
  return caught as EngineError;
}

/** 用 loader 的真实输出 + 生成 GLSL 在指定设备上创建两个 stage 的 shader。 */
function createGlslShaders(
  device: NullGraphicsDevice,
  loaded: readonly LoadedNagaShaderStage[],
): { readonly vertex: ShaderHandle; readonly fragment: ShaderHandle } {
  const handles = new Map<string, ShaderHandle>();
  for (const stage of loaded) {
    const code = readFileSync(join(outputDir, stage.file), 'utf8');
    expect(code.startsWith('#version 300 es')).toBe(true);
    handles.set(
      stage.stage,
      device.createShader({
        language: 'glsl-es-300',
        stage: stage.stage,
        entryPoint: stage.entryPoint,
        code,
        bindings: stage.bindings,
      }),
    );
  }
  const vertex = handles.get('vertex');
  const fragment = handles.get('fragment');
  if (vertex === undefined || fragment === undefined) {
    throw new Error('真实 meta 应同时包含 vertex / fragment 两个 stage');
  }
  return { vertex, fragment };
}

// ── G1 真实 meta + loader → Null ShaderDesc / Pipeline ───────────────

describe('G1 真实 naga meta：构建 → loader → Null ShaderDesc', () => {
  test('临时目录真实生成 meta，含可选 generator 字段，按 stage 拆分', () => {
    expect(buildResult.outputs).toContain(metaPath);
    const raw = freshRawMeta();
    expect(raw.schemaVersion).toBe(1);
    expect(typeof raw.generator).toBe('string');
    expect(raw.generator).toContain('vento-shader-compiler');
    expect(raw.nagaVersion).toBe('31.0.1');
    expect(raw.language).toBe('glsl-es-300');
    expect(raw.glslVersion).toBe(300);
    expect(raw.stages.map((stage) => stage.stage)).toEqual(['vertex', 'fragment']);

    const loaded = loadNagaShaderMeta(raw);
    expect(loaded.map((stage) => `${stage.stage}:${stage.entryPoint}`)).toEqual([
      'vertex:vs_main',
      'fragment:fs_main',
    ]);

    const vertex = loaded[0]!;
    expect(vertex.bindings.uniformBlocks).toEqual([
      expect.objectContaining({ group: 0, binding: 0, name: 'globals' }),
    ]);
    expect(vertex.bindings.textures).toEqual([]);

    const fragment = loaded[1]!;
    expect(fragment.bindings.uniformBlocks[0]).toMatchObject({ group: 0, binding: 0 });
    expect(fragment.bindings.uniformBlocks[0]!.glslName.endsWith('Fragment')).toBe(true);
    expect(fragment.bindings.textures).toHaveLength(1);
    const texture = fragment.bindings.textures[0]!;
    expect(texture.kind).toBe('sampled-texture');
    expect(texture.texture).toEqual({ group: 0, binding: 1, name: 'albedo' });
    expect(texture.sampler).toEqual({ group: 0, binding: 2, name: 'albedoSampler' });
  });

  test('loader 输出直接构造 GLSL ShaderDesc（vertex/fragment）并链接 pipeline', () => {
    const loaded = loadNagaShaderMeta(freshRawMeta());
    const device = new NullGraphicsDevice({ capabilities: { shaderLanguage: ['glsl-es-300'] } });

    const { vertex, fragment } = createGlslShaders(device, loaded);
    expect(device.getStats().resourcesCreated).toBe(2);

    const pipeline = device.createRenderPipeline({
      vertexShader: vertex,
      fragmentShader: fragment,
    });
    expect(pipeline).toBeDefined();
    expect(device.getStats().resourcesCreated).toBe(3);
    expect(device.getStats().resourcesLive).toBe(3);

    // 生成文件与 meta 中的 file 对应，且都不是空壳。
    for (const stage of loaded) {
      const filePath = join(outputDir, stage.file);
      expect(existsSync(filePath)).toBe(true);
      expect(readFileSync(filePath, 'utf8').length).toBeGreaterThan(0);
    }
  });

  test('查找未命中：find 返回 undefined，getMeta 抛 INVALID_ARGUMENT 且 hint 列出可用条目', () => {
    const raw = freshRawMeta();
    expect(findNagaShaderStage(raw, 'fragment', 'vs_main')).toBeUndefined();
    expect(findNagaShaderStage(raw, 'vertex', 'nope')).toBeUndefined();
    expect(findNagaShaderStage(raw, 'vertex', 'vs_main')).toBeDefined();

    let caught: unknown;
    try {
      shaderBindingMetaFromNaga(raw, 'fragment', 'nope');
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(EngineError);
    const engineError = caught as EngineError;
    expect(engineError.code).toBe('INVALID_ARGUMENT');
    expect(engineError.message).toContain('nope');
    expect(engineError.hint).toContain('vertex:vs_main');
    expect(engineError.hint).toContain('fragment:fs_main');
  });

  test('加载后修改输入 meta 不会污染 loader 输出（无共享可变状态）', () => {
    const raw = freshRawMeta();
    const loaded = loadNagaShaderMeta(raw);
    const snapshot = JSON.stringify(loaded);

    raw.stages[0]!.uniformBlocks[0]!.name = 'tampered';
    raw.stages[0]!.uniformBlocks.push({
      group: 9,
      binding: 9,
      name: 'injected',
      glslName: 'Injected',
    });
    raw.stages[1]!.textures[0]!.sampler = null;
    raw.stages[1]!.textures[0]!.texture.name = 'changed';
    raw.language = 'wgsl';
    raw.stages.push({
      stage: 'vertex',
      entryPoint: 'injected',
      file: 'injected.vertex.webgl2.glsl',
      uniformBlocks: [],
      textures: [],
    });

    expect(JSON.stringify(loaded)).toBe(snapshot);
    expect(loaded[0]!.bindings.uniformBlocks).toHaveLength(1);
    expect(loaded[0]!.bindings.uniformBlocks[0]!.name).toBe('globals');
    expect(loaded[1]!.bindings.textures[0]!.sampler).toEqual({
      group: 0,
      binding: 2,
      name: 'albedoSampler',
    });
    // 输出仍是可 JSON 往返的普通数据。
    expect(JSON.parse(JSON.stringify(loaded))).toEqual(loaded);
  });
});

// ── G1 loader 严格校验（独立抽检） ─────────────────────────────────────

function minimalStage(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    stage: 'vertex',
    entryPoint: 'vs_main',
    file: 'synthetic.vertex.webgl2.glsl',
    uniformBlocks: [],
    textures: [],
    ...overrides,
  };
}

function minimalMeta(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    generator: 'vento-verify5',
    nagaVersion: '31.0.1',
    source: 'synthetic.wgsl',
    language: 'glsl-es-300',
    glslVersion: 300,
    stages: [minimalStage()],
    ...overrides,
  };
}

function locationTexture(
  group: number,
  binding: number,
  sampler: { readonly group: number; readonly binding: number } | null,
  glslName = `_group_${group}_binding_${binding}`,
): Record<string, unknown> {
  return {
    kind: 'sampled-texture',
    glslName,
    texture: { group, binding, name: `texture_${binding}` },
    sampler:
      sampler === null
        ? null
        : { group: sampler.group, binding: sampler.binding, name: `sampler_${sampler.binding}` },
  };
}

describe('G1 loader 严格校验独立抽检', () => {
  test('sampler:null / 空 name 归一化省略；共享 sampler 合法', () => {
    const meta = minimalMeta({
      stages: [
        minimalStage({
          uniformBlocks: [{ group: 0, binding: 0, name: '', glslName: 'Globals_0' }],
          textures: [
            locationTexture(0, 1, null),
            { ...locationTexture(0, 2, { group: 0, binding: 3 }), sampler: { group: 0, binding: 3, name: '  ' } },
            locationTexture(0, 4, { group: 0, binding: 3 }),
          ],
        }),
      ],
    });

    const loaded = loadNagaShaderMeta(meta);
    const bindings = loaded[0]!.bindings;
    expect(bindings.uniformBlocks[0]).toEqual({
      group: 0,
      binding: 0,
      glslName: 'Globals_0',
    });
    expect('name' in bindings.uniformBlocks[0]!).toBe(false);
    expect('sampler' in bindings.textures[0]!).toBe(false);
    expect(bindings.textures[1]!.sampler).toEqual({ group: 0, binding: 3 });
    expect('name' in bindings.textures[1]!.sampler!).toBe(false);
    // 第 1、3 个纹理共享同一个 sampler (0,3)。
    expect(bindings.textures[0]!.sampler).toBeUndefined();
    expect(bindings.textures[2]!.sampler).toEqual({
      group: 0,
      binding: 3,
      name: 'sampler_3',
    });
  });

  test('未知字段 / 重复绑定 / 负数小数 / 非法枚举均抛 INVALID_ARGUMENT 且带路径', () => {
    const cases: ReadonlyArray<{ readonly input: unknown; readonly path: string }> = [
      { input: minimalMeta({ extra: 1 }), path: 'NagaShaderMeta.extra' },
      {
        input: minimalMeta({ stages: [minimalStage({ unknown: true })] }),
        path: 'NagaShaderMeta.stages[0].unknown',
      },
      {
        input: minimalMeta({
          stages: [
            minimalStage({
              uniformBlocks: [
                { group: 0, binding: 0, glslName: 'A' },
                { group: 0, binding: 0, glslName: 'B' },
              ],
            }),
          ],
        }),
        path: 'NagaShaderMeta.stages[0].uniformBlocks[1]',
      },
      {
        input: minimalMeta({
          stages: [
            minimalStage({
              uniformBlocks: [{ group: -1, binding: 0, glslName: 'A' }],
            }),
          ],
        }),
        path: 'NagaShaderMeta.stages[0].uniformBlocks[0].group',
      },
      {
        input: minimalMeta({
          stages: [
            minimalStage({
              uniformBlocks: [{ group: 0, binding: 1.5, glslName: 'A' }],
            }),
          ],
        }),
        path: 'NagaShaderMeta.stages[0].uniformBlocks[0].binding',
      },
      {
        input: minimalMeta({
          stages: [
            minimalStage({
              textures: [locationTexture(0, 1, null, 't')].map((texture) => ({
                ...(texture as Record<string, unknown>),
                kind: 'texture',
              })),
            }),
          ],
        }),
        path: 'NagaShaderMeta.stages[0].textures[0].kind',
      },
      {
        input: minimalMeta({
          stages: [
            minimalStage({ file: 'a.vertex.webgl2.glsl' }),
            minimalStage({ entryPoint: 'vs_other', file: 'a.vertex.webgl2.glsl' }),
          ],
        }),
        path: 'NagaShaderMeta.stages[1].file',
      },
      {
        input: minimalMeta({
          stages: [
            minimalStage({ file: 'a.vertex.webgl2.glsl' }),
            minimalStage({ file: 'b.vertex.webgl2.glsl' }),
          ],
        }),
        path: 'NagaShaderMeta.stages[1]',
      },
      {
        input: minimalMeta({ generator: '' }),
        path: 'NagaShaderMeta.generator',
      },
    ];

    for (const { input, path } of cases) {
      const error = expectInvalidMeta(input);
      expect(error.message).toContain(path);
    }
  });
});

// ── G0 探测规则（fake GL） ────────────────────────────────────────────

describe('G0 probeWebGL2Capabilities', () => {
  test('没有 EXT_color_buffer_float：L0 基线为 true、L1 不成立、L2/async/errorScope 全 false', () => {
    const gl = new FakeWebGL2Context({
      parameters: { [MAX_SAMPLES]: 4, [MAX_DRAW_BUFFERS]: 4 },
    });
    const caps = probeWebGL2Capabilities(gl);

    expect(caps).toMatchObject({
      uniformBuffer: true,
      instancing: true,
      nonPowerOfTwoMipmap: true,
      floatRenderTarget: false,
      depthTextureSampling: true,
      msaa: 4,
      mrt: 4,
      compute: false,
      storageBuffer: false,
      storageTexture: false,
      indirectDraw: false,
      timestampQuery: false,
      asyncPipelineCompile: false,
      errorScope: false,
    });
    expect(caps.shaderLanguage).toEqual(['glsl-es-300']);
    expect(caps.extensions).toEqual([]);
    expect(deriveFeatureLevel(caps)).toBe(0);

    // 不是照抄 Null 的 L0_CAPABILITIES oracle：WebGL2 核心深度纹理与 GLSL-only 语言如实报告。
    expect(caps.depthTextureSampling).toBe(true);
    expect(L0_CAPABILITIES.depthTextureSampling).toBe(false);
    expect(caps.shaderLanguage).not.toEqual(L0_CAPABILITIES.shaderLanguage);

    expect(gl.calls).toEqual([
      { method: 'isContextLost', args: [] },
      { method: 'getExtension', args: [EXT_COLOR_BUFFER_FLOAT] },
      { method: 'getParameter', args: [MAX_SAMPLES] },
      { method: 'getParameter', args: [MAX_DRAW_BUFFERS] },
      { method: 'getParameter', args: [MAX_COLOR_ATTACHMENTS] },
    ]);
  });

  test('EXT_color_buffer_float + MSAA4 + MRT2 → L1；msaa 只报告 1/2/4，mrt clamp 1..4', () => {
    const l1 = probeWebGL2Capabilities(
      new FakeWebGL2Context({
        extensions: [EXT_COLOR_BUFFER_FLOAT],
        parameters: { [MAX_SAMPLES]: 4, [MAX_DRAW_BUFFERS]: 2 },
      }),
    );
    expect(l1.floatRenderTarget).toBe(true);
    expect(l1.msaa).toBe(4);
    expect(l1.mrt).toBe(2);
    expect(deriveFeatureLevel(l1)).toBe(1);

    const cases: ReadonlyArray<{
      readonly maxSamples: unknown;
      readonly maxDrawBuffers: unknown;
      readonly msaa: 1 | 2 | 4;
      readonly mrt: number;
      readonly level: 0 | 1;
    }> = [
      { maxSamples: 8, maxDrawBuffers: 8, msaa: 4, mrt: 4, level: 1 },
      { maxSamples: 3, maxDrawBuffers: 3, msaa: 2, mrt: 3, level: 0 },
      { maxSamples: 2, maxDrawBuffers: 4, msaa: 2, mrt: 4, level: 0 },
      { maxSamples: 4, maxDrawBuffers: 1, msaa: 4, mrt: 1, level: 0 },
      { maxSamples: 0, maxDrawBuffers: 0, msaa: 1, mrt: 1, level: 0 },
      { maxSamples: -1, maxDrawBuffers: -1, msaa: 1, mrt: 1, level: 0 },
      { maxSamples: null, maxDrawBuffers: null, msaa: 1, mrt: 1, level: 0 },
      { maxSamples: '4', maxDrawBuffers: Number.NaN, msaa: 1, mrt: 1, level: 0 },
      { maxSamples: 4.5, maxDrawBuffers: Number.POSITIVE_INFINITY, msaa: 1, mrt: 1, level: 0 },
    ];
    for (const entry of cases) {
      const caps = probeWebGL2Capabilities(
        new FakeWebGL2Context({
          extensions: [EXT_COLOR_BUFFER_FLOAT],
          parameters: {
            [MAX_SAMPLES]: entry.maxSamples,
            [MAX_DRAW_BUFFERS]: entry.maxDrawBuffers,
          },
        }),
      );
      expect({ msaa: caps.msaa, mrt: caps.mrt }).toEqual({
        msaa: entry.msaa,
        mrt: entry.mrt,
      });
      expect(deriveFeatureLevel(caps)).toBe(entry.level);
    }
  });

  test('其它扩展不进入 extensions；L2 五项恒 false；shaderLanguage 仅 glsl-es-300', () => {
    const caps: GraphicsCapabilities = probeWebGL2Capabilities(
      new FakeWebGL2Context({
        extensions: [
          EXT_COLOR_BUFFER_FLOAT,
          'EXT_float_blend',
          'EXT_disjoint_timer_query_webgl2',
          'WEBGL_multi_draw',
        ],
        parameters: { [MAX_SAMPLES]: 4, [MAX_DRAW_BUFFERS]: 4 },
      }),
    );

    expect(caps.extensions).toEqual([]);
    expect(caps.compute).toBe(false);
    expect(caps.storageBuffer).toBe(false);
    expect(caps.storageTexture).toBe(false);
    expect(caps.indirectDraw).toBe(false);
    expect(caps.timestampQuery).toBe(false);
    expect(caps.asyncPipelineCompile).toBe(false);
    expect(caps.errorScope).toBe(false);
    expect(caps.shaderLanguage).toEqual(['glsl-es-300']);
    expect(caps.floatRenderTarget).toBe(true);
    expect(deriveFeatureLevel(caps)).toBe(1);
  });
});

describe('G0 probeWebGL2Limits', () => {
  test('按 getParameter 映射；maxVertexBuffers 跟随 MAX_VERTEX_ATTRIBS；stride 恒为 255', () => {
    const gl = new FakeWebGL2Context({
      parameters: {
        [MAX_TEXTURE_SIZE]: 8192,
        [MAX_VERTEX_ATTRIBS]: 32,
        [MAX_COLOR_ATTACHMENTS]: 8,
        // 即便 fake 配置了该 GLES3.1 常量，WebGL2 探测也不得查询 / 使用它。
        [MAX_VERTEX_ATTRIB_STRIDE]: 4096,
      },
    });
    const limits = probeWebGL2Limits(gl, { maxBufferSize: 123456, maxBindGroups: 2 });

    expect(limits).toEqual({
      maxTextureDimension2D: 8192,
      maxBufferSize: 123456,
      maxVertexBuffers: 32,
      maxVertexAttributes: 32,
      maxVertexBufferArrayStride: 255,
      maxColorAttachments: 8,
      maxBindGroups: 2,
      maxTextureImageUnits: 16,
      maxCombinedTextureImageUnits: 32,
      maxUniformBufferBindings: 24,
      maxUniformBlockSize: 16384,
      maxVertexUniformBlocks: 12,
      maxFragmentUniformBlocks: 12,
      uniformBufferOffsetAlignment: 256,
      maxAnisotropy: 1,
    });
    expect(WEBGL2_MAX_VERTEX_ATTRIB_STRIDE).toBe(255);
    expect(gl.calls).toEqual([
      { method: 'isContextLost', args: [] },
      { method: 'getParameter', args: [MAX_TEXTURE_SIZE] },
      { method: 'getParameter', args: [MAX_VERTEX_ATTRIBS] },
      { method: 'getParameter', args: [MAX_COLOR_ATTACHMENTS] },
      { method: 'getParameter', args: [MAX_TEXTURE_IMAGE_UNITS] },
      { method: 'getParameter', args: [MAX_VERTEX_TEXTURE_IMAGE_UNITS] },
      { method: 'getParameter', args: [MAX_COMBINED_TEXTURE_IMAGE_UNITS] },
      { method: 'getParameter', args: [MAX_UNIFORM_BUFFER_BINDINGS] },
      { method: 'getParameter', args: [MAX_UNIFORM_BLOCK_SIZE] },
      { method: 'getParameter', args: [MAX_VERTEX_UNIFORM_BLOCKS] },
      { method: 'getParameter', args: [MAX_FRAGMENT_UNIFORM_BLOCKS] },
      { method: 'getParameter', args: [UNIFORM_BUFFER_OFFSET_ALIGNMENT] },
      { method: 'getExtension', args: [EXT_TEXTURE_FILTER_ANISOTROPIC] },
      { method: 'getExtension', args: [WEBKIT_EXT_TEXTURE_FILTER_ANISOTROPIC] },
    ]);
    expect(
      gl.calls.some(
        (call) => call.method === 'getParameter' && call.args[0] === MAX_VERTEX_ATTRIB_STRIDE,
      ),
    ).toBe(false);
  });

  test('非法 getParameter 值回退规范最小值；0 / 负数 clamp 到 1', () => {
    const invalid = probeWebGL2Limits(
      new FakeWebGL2Context({
        parameters: {
          [MAX_TEXTURE_SIZE]: NaN,
          [MAX_VERTEX_ATTRIBS]: 4096.5,
          [MAX_COLOR_ATTACHMENTS]: '4',
        },
      }),
    );
    expect(invalid).toMatchObject({
      maxTextureDimension2D: 2048,
      maxVertexAttributes: 16,
      maxVertexBuffers: 16,
      maxColorAttachments: 4,
      maxVertexBufferArrayStride: 255,
    });

    const low = probeWebGL2Limits(
      new FakeWebGL2Context({
        parameters: {
          [MAX_TEXTURE_SIZE]: 0,
          [MAX_VERTEX_ATTRIBS]: -7,
          [MAX_COLOR_ATTACHMENTS]: 0,
        },
      }),
    );
    expect(low).toMatchObject({
      maxTextureDimension2D: 1,
      maxVertexAttributes: 1,
      maxVertexBuffers: 1,
      maxColorAttachments: 1,
      maxVertexBufferArrayStride: 255,
    });

    const nulls = probeWebGL2Limits(
      new FakeWebGL2Context({
        parameters: {
          [MAX_TEXTURE_SIZE]: null,
          [MAX_VERTEX_ATTRIBS]: undefined,
          [MAX_COLOR_ATTACHMENTS]: null,
        },
      }),
    );
    expect(nulls).toMatchObject({
      maxTextureDimension2D: 2048,
      maxVertexAttributes: 16,
      maxVertexBuffers: 16,
      maxColorAttachments: 4,
    });
  });

  test('引擎侧默认值：bindGroups=4 / buffer=64MiB；非法覆盖值回退默认', () => {
    const defaults = probeWebGL2Limits(new FakeWebGL2Context());
    expect(defaults.maxBindGroups).toBe(WEBGL2_DEFAULT_MAX_BIND_GROUPS);
    expect(defaults.maxBindGroups).toBe(4);
    expect(defaults.maxBufferSize).toBe(WEBGL2_DEFAULT_MAX_BUFFER_SIZE);
    expect(defaults.maxBufferSize).toBe(64 * 1024 * 1024);

    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const limits = probeWebGL2Limits(new FakeWebGL2Context(), {
        maxBufferSize: bad,
        maxBindGroups: bad,
      });
      expect(limits.maxBufferSize).toBe(WEBGL2_DEFAULT_MAX_BUFFER_SIZE);
      expect(limits.maxBindGroups).toBe(WEBGL2_DEFAULT_MAX_BIND_GROUPS);
      expect(limits.maxVertexBufferArrayStride).toBe(255);
    }

    const overridden = probeWebGL2Limits(new FakeWebGL2Context(), {
      maxBufferSize: Number.MAX_SAFE_INTEGER,
      maxBindGroups: 1,
    });
    expect(overridden.maxBufferSize).toBe(Number.MAX_SAFE_INTEGER);
    expect(overridden.maxBindGroups).toBe(1);
  });

  test('fake GL 配置接口可用；探测不调用 getError、不污染错误队列', () => {
    const gl = new FakeWebGL2Context({
      extensions: [EXT_COLOR_BUFFER_FLOAT],
      parameters: { [MAX_SAMPLES]: 4, [MAX_DRAW_BUFFERS]: 4 },
      errors: [INVALID_ENUM, INVALID_VALUE],
    });
    // fake 完整实现结构化边界（可直接作为 WebGL2Context 注入）。
    const context: WebGL2Context = gl;
    expect(typeof context.getParameter).toBe('function');
    expect(typeof context.drawElementsInstanced).toBe('function');
    gl.clearCalls();

    const caps = probeWebGL2Capabilities(gl);
    const limits = probeWebGL2Limits(gl);
    expect(caps.floatRenderTarget).toBe(true);
    expect(limits.maxVertexBufferArrayStride).toBe(255);

    expect(gl.calls.some((call) => call.method === 'getError')).toBe(false);
    expect(
      gl.calls.some(
        (call) => call.method === 'getParameter' && call.args[0] === MAX_VERTEX_ATTRIB_STRIDE,
      ),
    ).toBe(false);
    expect(gl.calls.filter((call) => call.method === 'getParameter')).toEqual([
      { method: 'getParameter', args: [MAX_SAMPLES] },
      { method: 'getParameter', args: [MAX_DRAW_BUFFERS] },
      { method: 'getParameter', args: [MAX_COLOR_ATTACHMENTS] },
      { method: 'getParameter', args: [MAX_TEXTURE_SIZE] },
      { method: 'getParameter', args: [MAX_VERTEX_ATTRIBS] },
      { method: 'getParameter', args: [MAX_COLOR_ATTACHMENTS] },
      { method: 'getParameter', args: [MAX_TEXTURE_IMAGE_UNITS] },
      { method: 'getParameter', args: [MAX_VERTEX_TEXTURE_IMAGE_UNITS] },
      { method: 'getParameter', args: [MAX_COMBINED_TEXTURE_IMAGE_UNITS] },
      { method: 'getParameter', args: [MAX_UNIFORM_BUFFER_BINDINGS] },
      { method: 'getParameter', args: [MAX_UNIFORM_BLOCK_SIZE] },
      { method: 'getParameter', args: [MAX_VERTEX_UNIFORM_BLOCKS] },
      { method: 'getParameter', args: [MAX_FRAGMENT_UNIFORM_BLOCKS] },
      { method: 'getParameter', args: [UNIFORM_BUFFER_OFFSET_ALIGNMENT] },
    ]);

    // 探测没有消费调用方错误队列；仍按 FIFO 返回原始错误，随后才是 NO_ERROR。
    expect(gl.getError()).toBe(INVALID_ENUM);
    expect(gl.getError()).toBe(INVALID_VALUE);
    expect(gl.getError()).toBe(NO_ERROR);
  });
});

// ── G0/G1 交互：探测 limits → Null 管线边界 ──────────────────────────

describe('G0/G1 交互：probe limits 进入 Null 设备', () => {
  test('4 字节对齐有效 stride 252 接受；255（未对齐）/256（超 255）拒绝；属性与槽位按 MAX_VERTEX_ATTRIBS 生效', () => {
    const gl = new FakeWebGL2Context({
      extensions: [EXT_COLOR_BUFFER_FLOAT],
      parameters: {
        [MAX_SAMPLES]: 4,
        [MAX_DRAW_BUFFERS]: 2,
        [MAX_TEXTURE_SIZE]: 4096,
        [MAX_VERTEX_ATTRIBS]: 2,
        [MAX_COLOR_ATTACHMENTS]: 6,
      },
    });
    const caps = probeWebGL2Capabilities(gl);
    const limits = probeWebGL2Limits(gl);
    expect(deriveFeatureLevel(caps)).toBe(1);
    expect(limits.maxVertexBufferArrayStride).toBe(255);
    expect(limits.maxVertexAttributes).toBe(2);
    expect(limits.maxVertexBuffers).toBe(2);

    const device = new NullGraphicsDevice({ limits });
    const loaded = loadNagaShaderMeta(freshRawMeta());
    const { vertex, fragment } = createGlslShaders(device, loaded);
    const base = { vertexShader: vertex, fragmentShader: fragment } as const;

    const accepted = device.createRenderPipeline({
      ...base,
      vertexBuffers: [
        {
          slot: 1,
          arrayStride: 252,
          attributes: [{ shaderLocation: 1, offset: 0, format: 'float32x4' }],
        },
      ],
    });
    expect(accepted).toBeDefined();

    const stride256 = expectEngineError(() =>
      device.createRenderPipeline({
        ...base,
        vertexBuffers: [
          {
            slot: 0,
            arrayStride: 256,
            attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x4' }],
          },
        ],
      }),
    );
    expect(stride256.code).toBe('INVALID_ARGUMENT');
    expect(stride256.message).toContain('255');

    const stride255 = expectEngineError(() =>
      device.createRenderPipeline({
        ...base,
        vertexBuffers: [
          {
            slot: 0,
            arrayStride: 255,
            attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x4' }],
          },
        ],
      }),
    );
    expect(stride255.code).toBe('INVALID_ARGUMENT');
    expect(stride255.message).toContain('4 字节对齐');

    const location2 = expectEngineError(() =>
      device.createRenderPipeline({
        ...base,
        vertexBuffers: [
          {
            slot: 0,
            arrayStride: 16,
            attributes: [{ shaderLocation: 2, offset: 0, format: 'float32x4' }],
          },
        ],
      }),
    );
    expect(location2.code).toBe('INVALID_ARGUMENT');
    expect(location2.message).toContain('maxVertexAttributes=2');

    const slot2 = expectEngineError(() =>
      device.createRenderPipeline({
        ...base,
        vertexBuffers: [
          {
            slot: 2,
            arrayStride: 16,
            attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x4' }],
          },
        ],
      }),
    );
    expect(slot2.code).toBe('INVALID_ARGUMENT');
    expect(slot2.message).toContain('maxVertexBuffers=2');

    // maxTextureDimension2D 也来自探测结果（4096），超过时拒绝。
    const textureTooLarge = expectEngineError(() =>
      device.createTexture({ width: 4097, height: 1, format: 'RGBA8' }),
    );
    expect(textureTooLarge.code).toBe('INVALID_ARGUMENT');
    expect(textureTooLarge.message).toContain('4096');
  });
});

// ── 静态边界：G0/G1 新增源码仍 DOM-free、loader 不读文件 ───────────────

describe('G0/G1 静态边界独立复核', () => {
  test('webgl2 边界源码不引用 DOM/WebGL DOM 类型，探测不以 L0_CAPABILITIES 为 oracle', () => {
    const files = ['context.ts', 'constants.ts', 'capabilities.ts', 'index.ts'];
    const forbiddenTypeNames =
      /\b(?:WebGL2RenderingContext|WebGLRenderingContext|WebGLBuffer|WebGLTexture|WebGLProgram|WebGLShader|WebGLFramebuffer|WebGLRenderbuffer|WebGLVertexArrayObject|WebGLUniformLocation|HTMLCanvasElement|OffscreenCanvas)\b/;
    for (const file of files) {
      const source = readFileSync(join(repoRoot, 'packages', 'graphics', 'src', 'webgl2', file), 'utf8');
      expect({ file, matched: forbiddenTypeNames.test(source) }).toEqual({ file, matched: false });
    }

    const capabilitiesSource = readFileSync(
      join(repoRoot, 'packages', 'graphics', 'src', 'webgl2', 'capabilities.ts'),
      'utf8',
    );
    // 去掉注释后检查真实代码引用（注释里说明"不得使用 L0_CAPABILITIES"不算依赖）。
    const codeOnly = capabilitiesSource.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '');
    expect(codeOnly).not.toContain('L0_CAPABILITIES');
    expect(codeOnly).not.toContain('deriveFeatureLevel(');
  });

  test('shader-meta loader 源码不读文件 / 不依赖 DOM / 不引入 Node 模块', () => {
    const source = readFileSync(
      join(repoRoot, 'packages', 'graphics', 'src', 'api', 'shader-meta.ts'),
      'utf8',
    );
    expect(source).not.toMatch(/from\s+['"]node:/);
    expect(source).not.toMatch(/from\s+['"]fs['"]/);
    expect(source).not.toMatch(/\breadFileSync\b|\bwriteFileSync\b|\bfetch\s*\(/);
    expect(source).not.toMatch(/\bdocument\b|\bwindow\b/);
    expect(source).not.toMatch(/\bWebGL2RenderingContext\b/);
  });
});
