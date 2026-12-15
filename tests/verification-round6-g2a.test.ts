/**
 * 第六轮独立验收 — G2a 契约冻结（只新增测试，不改生产代码 / 文档）。
 *
 * 覆盖：
 * - 新增 GL 常量的独立数值核对（含 MAX_FRAGMENT_UNIFORM_BLOCKS = 0x8A2D 的回归守卫），
 *   数值来源：Khronos WebGL 2.0 IDL 与本机 headless Chrome 159 的 `gl.<CONST>` 实测；
 * - cap 求交：boolean AND、msaa/mrt min、数组交集保序去重、冻结、不改入参；
 *   `probeWebGL2Capabilities` 的平台 L1 经 L0 已实现 profile 求交后为 L0；
 * - probe 的 limits：真实 pnames、min / 规范最小值回退 / clamp、mrt 三值 min、
 *   anisotropy 扩展与别名、context lost、不查询 MAX_VERTEX_ATTRIB_STRIDE、不消费错误队列；
 * - Null 的新 limits 默认值 / Partial 覆盖、sampler anisotropy 越界不静默 clamp；
 * - 真实生成的 naga meta 合成 depth-texture 后仍被 loader 与 Null 结构校验接受，
 *   能力门控由设备 / pipeline 负责（文档说明），未知 kind 仍被拒绝且带路径。
 *
 * 证据等级：fake GL / Null 单测，不代表真实浏览器或真机（见 07 §13）。
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { EngineError, isEngineError } from '../packages/core/src/index';
import {
  EXT_COLOR_BUFFER_FLOAT,
  EXT_TEXTURE_FILTER_ANISOTROPIC,
  INVALID_ENUM,
  INVALID_VALUE,
  MAX_COLOR_ATTACHMENTS,
  MAX_COMBINED_TEXTURE_IMAGE_UNITS,
  MAX_DRAW_BUFFERS,
  MAX_FRAGMENT_UNIFORM_BLOCKS,
  MAX_SAMPLES,
  MAX_TEXTURE_IMAGE_UNITS,
  MAX_TEXTURE_MAX_ANISOTROPY_EXT,
  MAX_TEXTURE_SIZE,
  MAX_UNIFORM_BLOCK_SIZE,
  MAX_UNIFORM_BUFFER_BINDINGS,
  MAX_VERTEX_ATTRIB_STRIDE,
  MAX_VERTEX_TEXTURE_IMAGE_UNITS,
  MAX_VERTEX_UNIFORM_BLOCKS,
  NO_ERROR,
  NULL_GRAPHICS_LIMITS,
  NullGraphicsDevice,
  TEXTURE_MAX_ANISOTROPY_EXT,
  UNIFORM_BLOCK_DATA_SIZE,
  UNIFORM_BUFFER_OFFSET_ALIGNMENT,
  UNPACK_ROW_LENGTH,
  WEBGL2_L0_IMPLEMENTED_CAPABILITIES,
  WEBGL2_MAX_VERTEX_ATTRIB_STRIDE,
  WEBKIT_EXT_TEXTURE_FILTER_ANISOTROPIC,
  deriveFeatureLevel,
  intersectGraphicsCapabilities,
  loadNagaShaderMeta,
  probeWebGL2Capabilities,
  probeWebGL2Limits,
  resolveWebGL2DeviceCapabilities,
  type GraphicsCapabilities,
  type ShaderTextureBindingKind,
  type WebGL2Context,
} from '../packages/graphics/src/index';
import { FakeWebGL2Context } from './fixtures/webgl2-fake-context';
import { buildShaders } from '../tools/build-shaders';

// ── 真实构建产物（临时目录；不依赖 dist/ 预存文件） ─────────────────────

const repoRoot = join(import.meta.dir, '..');
const workDir = mkdtempSync(join(tmpdir(), 'vento-verify6-g2a-'));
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

function expectEngineError(fn: () => unknown, code: EngineError['code']): EngineError {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(EngineError);
  expect(isEngineError(caught)).toBe(true);
  const engineError = caught as EngineError;
  expect(engineError.code).toBe(code);
  expect(engineError.hint).toBeTruthy();
  return engineError;
}

/** 独立构造的 Capability 基线（不引用 L0_CAPABILITIES 作为 oracle）。 */
function makeCaps(overrides: Partial<GraphicsCapabilities> = {}): GraphicsCapabilities {
  return {
    uniformBuffer: true,
    instancing: true,
    nonPowerOfTwoMipmap: true,
    floatRenderTarget: false,
    depthTextureSampling: false,
    msaa: 1,
    mrt: 1,
    compute: false,
    storageBuffer: false,
    storageTexture: false,
    indirectDraw: false,
    timestampQuery: false,
    asyncPipelineCompile: false,
    errorScope: false,
    shaderLanguage: ['glsl-es-300'],
    extensions: [],
    ...overrides,
  };
}

const EXPLICIT_L0_CAPS: GraphicsCapabilities = {
  uniformBuffer: true,
  instancing: true,
  nonPowerOfTwoMipmap: true,
  floatRenderTarget: false,
  depthTextureSampling: false,
  msaa: 1,
  mrt: 1,
  compute: false,
  storageBuffer: false,
  storageTexture: false,
  indirectDraw: false,
  timestampQuery: false,
  asyncPipelineCompile: false,
  errorScope: false,
  shaderLanguage: ['glsl-es-300'],
  extensions: [],
};

const FOUR_KINDS: readonly ShaderTextureBindingKind[] = [
  'sampled-texture',
  'storage-texture',
  'depth-texture',
  'external-texture',
];

// ── 常量独立核对 ────────────────────────────────────────────────────

describe('G2a 常量独立核对（对照 Khronos WebGL 2.0 IDL / Chrome 实测）', () => {
  test('新增 GL 常量逐项匹配官方 IDL；MAX_FRAGMENT_UNIFORM_BLOCKS 正确值为 0x8A2D', () => {
    const expected: ReadonlyArray<readonly [string, number, number]> = [
      ['MAX_FRAGMENT_UNIFORM_BLOCKS', MAX_FRAGMENT_UNIFORM_BLOCKS, 0x8a2d],
      ['MAX_VERTEX_UNIFORM_BLOCKS', MAX_VERTEX_UNIFORM_BLOCKS, 0x8a2b],
      ['MAX_UNIFORM_BUFFER_BINDINGS', MAX_UNIFORM_BUFFER_BINDINGS, 0x8a2f],
      ['MAX_UNIFORM_BLOCK_SIZE', MAX_UNIFORM_BLOCK_SIZE, 0x8a30],
      ['UNIFORM_BUFFER_OFFSET_ALIGNMENT', UNIFORM_BUFFER_OFFSET_ALIGNMENT, 0x8a34],
      ['UNIFORM_BLOCK_DATA_SIZE', UNIFORM_BLOCK_DATA_SIZE, 0x8a40],
      ['MAX_TEXTURE_IMAGE_UNITS', MAX_TEXTURE_IMAGE_UNITS, 0x8872],
      ['MAX_VERTEX_TEXTURE_IMAGE_UNITS', MAX_VERTEX_TEXTURE_IMAGE_UNITS, 0x8b4c],
      ['MAX_COMBINED_TEXTURE_IMAGE_UNITS', MAX_COMBINED_TEXTURE_IMAGE_UNITS, 0x8b4d],
      ['UNPACK_ROW_LENGTH', UNPACK_ROW_LENGTH, 0x0cf2],
      ['MAX_TEXTURE_MAX_ANISOTROPY_EXT', MAX_TEXTURE_MAX_ANISOTROPY_EXT, 0x84ff],
      ['TEXTURE_MAX_ANISOTROPY_EXT', TEXTURE_MAX_ANISOTROPY_EXT, 0x84fe],
    ];
    for (const [name, actual, specValue] of expected) {
      expect({ name, actual }).toEqual({ name, actual: specValue });
    }

    // 回归守卫：历史上写成 0x8A2C 的错误值不得回来。
    expect(MAX_FRAGMENT_UNIFORM_BLOCKS).not.toBe(0x8a2c);
    const constantsSource = readFileSync(
      join(repoRoot, 'packages', 'graphics', 'src', 'webgl2', 'constants.ts'),
      'utf8',
    );
    expect(constantsSource).not.toMatch(/MAX_FRAGMENT_UNIFORM_BLOCKS\s*=\s*0x8a2c/i);

    // 既有常量仍保持正确：WebGL2 的 stride 上限是 255，且没有可查询的 MAX_VERTEX_ATTRIB_STRIDE。
    expect(WEBGL2_MAX_VERTEX_ATTRIB_STRIDE).toBe(255);
    expect(MAX_TEXTURE_SIZE).toBe(0x0d33);
    expect(MAX_SAMPLES).toBe(0x8d57);
    expect(MAX_DRAW_BUFFERS).toBe(0x8824);
    expect(MAX_COLOR_ATTACHMENTS).toBe(0x8cdf);
    expect(EXT_COLOR_BUFFER_FLOAT).toBe('EXT_color_buffer_float');
    expect(EXT_TEXTURE_FILTER_ANISOTROPIC).toBe('EXT_texture_filter_anisotropic');
    expect(WEBKIT_EXT_TEXTURE_FILTER_ANISOTROPIC).toBe('WEBKIT_EXT_texture_filter_anisotropic');
  });
});

// ── Capability 求交与 L0 profile ────────────────────────────────────

describe('G2a Capability 求交与 L0 设备 profile', () => {
  test('boolean AND、msaa/mrt min、数组交集保序去重；返回冻结新对象、不改入参', () => {
    const platform = makeCaps({
      floatRenderTarget: true,
      depthTextureSampling: true,
      msaa: 4,
      mrt: 4,
      compute: true,
      storageBuffer: true,
      storageTexture: true,
      indirectDraw: true,
      timestampQuery: true,
      asyncPipelineCompile: true,
      errorScope: true,
      shaderLanguage: ['wgsl', 'glsl-es-300', 'wgsl'],
      extensions: ['EXT_x', 'EXT_y', 'EXT_x'],
    });
    const implemented = makeCaps({
      msaa: 2,
      mrt: 2,
      shaderLanguage: ['glsl-es-300', 'wgsl'],
      extensions: ['EXT_y', 'EXT_x', 'EXT_z'],
    });
    const platformBefore = JSON.stringify(platform);
    const implementedBefore = JSON.stringify(implemented);

    const result = intersectGraphicsCapabilities(platform, implemented);
    expect(result).toEqual(
      makeCaps({
        msaa: 2,
        mrt: 2,
        shaderLanguage: ['wgsl', 'glsl-es-300'],
        extensions: ['EXT_x', 'EXT_y'],
      }),
    );
    expect(result.shaderLanguage).toEqual(['wgsl', 'glsl-es-300']);
    expect(result.extensions).toEqual(['EXT_x', 'EXT_y']);
    expect(result).not.toBe(platform);
    expect(result).not.toBe(implemented);
    expect(JSON.stringify(platform)).toBe(platformBefore);
    expect(JSON.stringify(implemented)).toBe(implementedBefore);
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.shaderLanguage)).toBe(true);
    expect(Object.isFrozen(result.extensions)).toBe(true);
  });

  test('L0 已实现 profile 只声明 L0：L1/L2 字段 false、msaa=1、mrt=1、shaderLanguage 仅 glsl-es-300', () => {
    expect(WEBGL2_L0_IMPLEMENTED_CAPABILITIES).toEqual(EXPLICIT_L0_CAPS);
    expect(WEBGL2_L0_IMPLEMENTED_CAPABILITIES.floatRenderTarget).toBe(false);
    expect(WEBGL2_L0_IMPLEMENTED_CAPABILITIES.depthTextureSampling).toBe(false);
    expect(WEBGL2_L0_IMPLEMENTED_CAPABILITIES.msaa).toBe(1);
    expect(WEBGL2_L0_IMPLEMENTED_CAPABILITIES.mrt).toBe(1);
    expect(WEBGL2_L0_IMPLEMENTED_CAPABILITIES.compute).toBe(false);
    expect(WEBGL2_L0_IMPLEMENTED_CAPABILITIES.storageBuffer).toBe(false);
    expect(WEBGL2_L0_IMPLEMENTED_CAPABILITIES.storageTexture).toBe(false);
    expect(WEBGL2_L0_IMPLEMENTED_CAPABILITIES.shaderLanguage).toEqual(['glsl-es-300']);
    expect(WEBGL2_L0_IMPLEMENTED_CAPABILITIES.shaderLanguage).not.toContain('wgsl');
    expect(Object.isFrozen(WEBGL2_L0_IMPLEMENTED_CAPABILITIES)).toBe(true);
  });

  test('平台探测出 L1，但设备 caps 经默认 L0 profile 求交后 featureLevel 仍为 0', () => {
    const platformCaps = probeWebGL2Capabilities(
      new FakeWebGL2Context({
        extensions: [EXT_COLOR_BUFFER_FLOAT],
        parameters: { [MAX_SAMPLES]: 4, [MAX_DRAW_BUFFERS]: 4, [MAX_COLOR_ATTACHMENTS]: 4 },
      }),
    );
    expect(platformCaps.floatRenderTarget).toBe(true);
    expect(platformCaps.depthTextureSampling).toBe(true);
    expect(platformCaps.msaa).toBe(4);
    expect(platformCaps.mrt).toBe(4);
    expect(deriveFeatureLevel(platformCaps)).toBe(1);

    const deviceCaps = resolveWebGL2DeviceCapabilities(platformCaps);
    expect(deviceCaps).toEqual(EXPLICIT_L0_CAPS);
    expect(deviceCaps.msaa).toBe(1);
    expect(deviceCaps.mrt).toBe(1);
    expect(deriveFeatureLevel(deviceCaps)).toBe(0);
  });

  test('模拟已实现 L1 profile 时才成立 L1，且 mrt 不得超过平台值', () => {
    const platformCaps = probeWebGL2Capabilities(
      new FakeWebGL2Context({
        extensions: [EXT_COLOR_BUFFER_FLOAT],
        parameters: { [MAX_SAMPLES]: 4, [MAX_DRAW_BUFFERS]: 2, [MAX_COLOR_ATTACHMENTS]: 8 },
      }),
    );
    const platformMrt = platformCaps.mrt;
    expect(platformMrt).toBe(2);
    expect(deriveFeatureLevel(platformCaps)).toBe(1);

    const implementedL1 = makeCaps({
      floatRenderTarget: true,
      depthTextureSampling: true,
      msaa: 4,
      mrt: 4,
    });
    const deviceCaps = resolveWebGL2DeviceCapabilities(platformCaps, implementedL1);
    expect(deviceCaps.floatRenderTarget).toBe(true);
    expect(deviceCaps.depthTextureSampling).toBe(true);
    expect(deviceCaps.msaa).toBe(4);
    expect(deviceCaps.mrt).toBe(2);
    expect(deviceCaps.shaderLanguage).toEqual(['glsl-es-300']);
    expect(deviceCaps.extensions).toEqual([]);
    expect(deriveFeatureLevel(deviceCaps)).toBe(1);
  });

  test('probeWebGL2Capabilities 源码不引用 L0_CAPABILITIES 作为 oracle', () => {
    const source = readFileSync(
      join(repoRoot, 'packages', 'graphics', 'src', 'webgl2', 'capabilities.ts'),
      'utf8',
    );
    const codeOnly = source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '');
    expect(codeOnly).not.toContain('L0_CAPABILITIES');
  });
});

// ── probe limits / caps 不变量 ───────────────────────────────────────

describe('G2a probe 查询真实 pnames 与回退', () => {
  test('读取真实 pnames：纹理单元取两阶段 min，mrt 取 min(MAX_DRAW_BUFFERS, MAX_COLOR_ATTACHMENTS, 4)', () => {
    const gl = new FakeWebGL2Context({
      extensions: [EXT_COLOR_BUFFER_FLOAT],
      parameters: {
        [MAX_TEXTURE_SIZE]: 4096,
        [MAX_TEXTURE_IMAGE_UNITS]: 32,
        [MAX_VERTEX_TEXTURE_IMAGE_UNITS]: 8,
        [MAX_COMBINED_TEXTURE_IMAGE_UNITS]: 64,
        [MAX_UNIFORM_BUFFER_BINDINGS]: 48,
        [MAX_UNIFORM_BLOCK_SIZE]: 65536,
        [MAX_VERTEX_UNIFORM_BLOCKS]: 16,
        [MAX_FRAGMENT_UNIFORM_BLOCKS]: 14,
        [UNIFORM_BUFFER_OFFSET_ALIGNMENT]: 512,
        [MAX_SAMPLES]: 8,
        [MAX_DRAW_BUFFERS]: 8,
        [MAX_COLOR_ATTACHMENTS]: 3,
      },
    });
    const limits = probeWebGL2Limits(gl);
    expect(limits).toMatchObject({
      maxTextureDimension2D: 4096,
      maxTextureImageUnits: 8,
      maxCombinedTextureImageUnits: 64,
      maxUniformBufferBindings: 48,
      maxUniformBlockSize: 65536,
      maxVertexUniformBlocks: 16,
      maxFragmentUniformBlocks: 14,
      uniformBufferOffsetAlignment: 512,
      maxColorAttachments: 3,
      maxVertexBufferArrayStride: 255,
    });
    expect(limits.maxTextureImageUnits).toBe(
      Math.min(32, 8),
    );
    expect(Object.isFrozen(limits)).toBe(true);

    const caps = probeWebGL2Capabilities(gl);
    expect(caps.msaa).toBe(4);
    expect(caps.mrt).toBe(3);
    expect(deriveFeatureLevel(caps)).toBe(1);

    const queriedPnames = gl.calls
      .filter((call) => call.method === 'getParameter')
      .map((call) => call.args[0]);
    for (const pname of [
      MAX_TEXTURE_IMAGE_UNITS,
      MAX_VERTEX_TEXTURE_IMAGE_UNITS,
      MAX_COMBINED_TEXTURE_IMAGE_UNITS,
      MAX_UNIFORM_BUFFER_BINDINGS,
      MAX_UNIFORM_BLOCK_SIZE,
      MAX_VERTEX_UNIFORM_BLOCKS,
      MAX_FRAGMENT_UNIFORM_BLOCKS,
      UNIFORM_BUFFER_OFFSET_ALIGNMENT,
      MAX_DRAW_BUFFERS,
      MAX_COLOR_ATTACHMENTS,
    ]) {
      expect(queriedPnames).toContain(pname);
    }
    expect(queriedPnames).not.toContain(MAX_VERTEX_ATTRIB_STRIDE);
  });

  test('capability 映射：非法 MAX_* 回退、msaa 只取 1/2/4、mrt 至少 1 且最多 4', () => {
    const low = probeWebGL2Capabilities(
      new FakeWebGL2Context({
        parameters: {
          [MAX_SAMPLES]: 3,
          [MAX_DRAW_BUFFERS]: null,
          [MAX_COLOR_ATTACHMENTS]: 0,
        },
      }),
    );
    expect(low.msaa).toBe(2);
    expect(low.mrt).toBe(1);

    const high = probeWebGL2Capabilities(
      new FakeWebGL2Context({
        parameters: {
          [MAX_SAMPLES]: 0,
          [MAX_DRAW_BUFFERS]: 8,
          [MAX_COLOR_ATTACHMENTS]: 9,
        },
      }),
    );
    expect(high.msaa).toBe(1);
    expect(high.mrt).toBe(4);

    const fallback = probeWebGL2Capabilities(
      new FakeWebGL2Context({
        parameters: {
          [MAX_SAMPLES]: null,
          [MAX_DRAW_BUFFERS]: undefined,
          [MAX_COLOR_ATTACHMENTS]: '8',
        },
      }),
    );
    expect(fallback.msaa).toBe(1);
    expect(fallback.mrt).toBe(1);
  });

  test('非法值回退 WebGL2 规范最小值；0 / 负数 clamp 到 1', () => {
    const fallback = probeWebGL2Limits(
      new FakeWebGL2Context({
        parameters: {
          [MAX_TEXTURE_IMAGE_UNITS]: null,
          [MAX_VERTEX_TEXTURE_IMAGE_UNITS]: null,
          [MAX_COMBINED_TEXTURE_IMAGE_UNITS]: Number.NaN,
          [MAX_UNIFORM_BUFFER_BINDINGS]: '24',
          [MAX_UNIFORM_BLOCK_SIZE]: 16384.5,
          [MAX_VERTEX_UNIFORM_BLOCKS]: undefined,
          [MAX_FRAGMENT_UNIFORM_BLOCKS]: null,
          [UNIFORM_BUFFER_OFFSET_ALIGNMENT]: Number.POSITIVE_INFINITY,
        },
      }),
    );
    expect(fallback).toMatchObject({
      maxTextureImageUnits: 16,
      maxCombinedTextureImageUnits: 32,
      maxUniformBufferBindings: 24,
      maxUniformBlockSize: 16384,
      maxVertexUniformBlocks: 12,
      maxFragmentUniformBlocks: 12,
      uniformBufferOffsetAlignment: 256,
    });

    const low = probeWebGL2Limits(
      new FakeWebGL2Context({
        parameters: {
          [MAX_TEXTURE_IMAGE_UNITS]: 0,
          [MAX_VERTEX_TEXTURE_IMAGE_UNITS]: -1,
          [MAX_COMBINED_TEXTURE_IMAGE_UNITS]: 0,
          [MAX_UNIFORM_BUFFER_BINDINGS]: -1,
          [MAX_UNIFORM_BLOCK_SIZE]: 0,
          [MAX_VERTEX_UNIFORM_BLOCKS]: 0,
          [MAX_FRAGMENT_UNIFORM_BLOCKS]: -1,
          [UNIFORM_BUFFER_OFFSET_ALIGNMENT]: 0,
        },
      }),
    );
    expect(low).toMatchObject({
      maxTextureImageUnits: 1,
      maxCombinedTextureImageUnits: 1,
      maxUniformBufferBindings: 1,
      maxUniformBlockSize: 1,
      maxVertexUniformBlocks: 1,
      maxFragmentUniformBlocks: 1,
      uniformBufferOffsetAlignment: 1,
    });
  });

  test('maxAnisotropy：扩展存在读上限，缺失 / 非法回退 1，兼容 WebKit 别名', () => {
    const present = probeWebGL2Limits(
      new FakeWebGL2Context({
        extensions: [EXT_TEXTURE_FILTER_ANISOTROPIC],
        parameters: { [MAX_TEXTURE_MAX_ANISOTROPY_EXT]: 8 },
      }),
    );
    expect(present.maxAnisotropy).toBe(8);

    const alias = probeWebGL2Limits(
      new FakeWebGL2Context({
        extensions: [WEBKIT_EXT_TEXTURE_FILTER_ANISOTROPIC],
        parameters: { [MAX_TEXTURE_MAX_ANISOTROPY_EXT]: 4 },
      }),
    );
    expect(alias.maxAnisotropy).toBe(4);

    expect(probeWebGL2Limits(new FakeWebGL2Context()).maxAnisotropy).toBe(1);
    expect(
      probeWebGL2Limits(
        new FakeWebGL2Context({ extensions: [EXT_TEXTURE_FILTER_ANISOTROPIC] }),
      ).maxAnisotropy,
    ).toBe(1);
    expect(
      probeWebGL2Limits(
        new FakeWebGL2Context({
          extensions: [EXT_TEXTURE_FILTER_ANISOTROPIC],
          parameters: { [MAX_TEXTURE_MAX_ANISOTROPY_EXT]: 0 },
        }),
      ).maxAnisotropy,
    ).toBe(1);

    const gl = new FakeWebGL2Context({
      extensions: [EXT_TEXTURE_FILTER_ANISOTROPIC],
      parameters: { [MAX_TEXTURE_MAX_ANISOTROPY_EXT]: 8 },
    });
    probeWebGL2Limits(gl);
    expect(gl.calls).toContainEqual({
      method: 'getParameter',
      args: [MAX_TEXTURE_MAX_ANISOTROPY_EXT],
    });
    expect(gl.calls.some((call) => call.method === 'getError')).toBe(false);
  });

  test('context lost：两个 probe 抛 INVALID_STATE，不查询、不消费错误队列', () => {
    const gl = new FakeWebGL2Context({ contextLost: true, errors: [INVALID_ENUM, INVALID_VALUE] });
    expectEngineError(() => probeWebGL2Capabilities(gl), 'INVALID_STATE');
    expectEngineError(() => probeWebGL2Limits(gl), 'INVALID_STATE');
    expect(gl.calls).toEqual([
      { method: 'isContextLost', args: [] },
      { method: 'isContextLost', args: [] },
    ]);
    expect(gl.getError()).toBe(INVALID_ENUM);
    expect(gl.getError()).toBe(INVALID_VALUE);
    expect(gl.getError()).toBe(NO_ERROR);
  });

  test('探测成功也不调用 getError、不查 MAX_VERTEX_ATTRIB_STRIDE、不消费调用方错误队列', () => {
    const gl = new FakeWebGL2Context({
      extensions: [EXT_COLOR_BUFFER_FLOAT],
      errors: [INVALID_ENUM, INVALID_VALUE],
    });
    probeWebGL2Capabilities(gl);
    const limits = probeWebGL2Limits(gl);
    expect(limits.maxVertexBufferArrayStride).toBe(WEBGL2_MAX_VERTEX_ATTRIB_STRIDE);
    expect(gl.calls.some((call) => call.method === 'getError')).toBe(false);
    expect(
      gl.calls.some(
        (call) => call.method === 'getParameter' && call.args[0] === MAX_VERTEX_ATTRIB_STRIDE,
      ),
    ).toBe(false);
    expect(gl.getError()).toBe(INVALID_ENUM);
    expect(gl.getError()).toBe(INVALID_VALUE);
    expect(gl.getError()).toBe(NO_ERROR);
  });

  test('fake GL 完整实现 WebGL2Context，新增 samplerParameterf / getActiveUniformBlockParameter 可记录', () => {
    const fake = new FakeWebGL2Context({ uniformBlockDataSize: 4096 });
    const gl: WebGL2Context = fake;
    const sampler = gl.createSampler();
    const program = gl.createProgram();
    expect(sampler).not.toBeNull();
    expect(program).not.toBeNull();
    if (sampler === null || program === null) throw new Error('fake create* 不应返回 null');

    gl.samplerParameterf(sampler, TEXTURE_MAX_ANISOTROPY_EXT, 8);
    expect(fake.calls).toContainEqual({
      method: 'samplerParameterf',
      args: [sampler, TEXTURE_MAX_ANISOTROPY_EXT, 8],
    });

    const block = gl.getUniformBlockIndex(program, 'Globals');
    expect(gl.getActiveUniformBlockParameter(program, block, UNIFORM_BLOCK_DATA_SIZE)).toBe(4096);
    expect(fake.calls).toContainEqual({
      method: 'getActiveUniformBlockParameter',
      args: [program, block, UNIFORM_BLOCK_DATA_SIZE],
    });
  });
});

// ── Null limits / sampler anisotropy ─────────────────────────────────

describe('G2a Null limits 新字段与 sampler anisotropy', () => {
  test('新 limits 字段有 Null 默认值，可用 Partial 覆盖且不覆盖其它默认', () => {
    const device = new NullGraphicsDevice();
    expect(device.limits).toMatchObject({
      maxTextureImageUnits: 16,
      maxCombinedTextureImageUnits: 32,
      maxUniformBufferBindings: 24,
      maxUniformBlockSize: 65536,
      maxVertexUniformBlocks: 12,
      maxFragmentUniformBlocks: 12,
      uniformBufferOffsetAlignment: 256,
      maxAnisotropy: 16,
    });
    expect(Object.isFrozen(NULL_GRAPHICS_LIMITS)).toBe(true);

    const overridden = new NullGraphicsDevice({
      limits: {
        maxTextureImageUnits: 4,
        maxCombinedTextureImageUnits: 8,
        maxUniformBufferBindings: 6,
        maxUniformBlockSize: 1024,
        maxVertexUniformBlocks: 3,
        maxFragmentUniformBlocks: 2,
        uniformBufferOffsetAlignment: 64,
        maxAnisotropy: 4,
      },
    });
    expect(overridden.limits).toMatchObject({
      maxTextureImageUnits: 4,
      maxCombinedTextureImageUnits: 8,
      maxUniformBufferBindings: 6,
      maxUniformBlockSize: 1024,
      maxVertexUniformBlocks: 3,
      maxFragmentUniformBlocks: 2,
      uniformBufferOffsetAlignment: 64,
      maxAnisotropy: 4,
    });
    expect(overridden.limits.maxBindGroups).toBe(device.limits.maxBindGroups);
    expect(overridden.limits.maxVertexBufferArrayStride).toBe(
      device.limits.maxVertexBufferArrayStride,
    );
  });

  test('createSampler anisotropy：1 / 上限内接受，越界 CAPABILITY_UNAVAILABLE（不静默 clamp）', () => {
    const device = new NullGraphicsDevice({ limits: { maxAnisotropy: 4 } });
    expect(() => device.createSampler({})).not.toThrow();
    expect(() => device.createSampler({ anisotropy: 1 })).not.toThrow();
    expect(() => device.createSampler({ anisotropy: 2 })).not.toThrow();
    expect(() => device.createSampler({ anisotropy: 4 })).not.toThrow();

    const over = expectEngineError(
      () => device.createSampler({ anisotropy: 5 }),
      'CAPABILITY_UNAVAILABLE',
    );
    expect(over.details).toEqual({ requested: 5, maxAnisotropy: 4 });
    expectEngineError(() => device.createSampler({ anisotropy: 0 }), 'INVALID_ARGUMENT');
    expectEngineError(() => device.createSampler({ anisotropy: 1.5 }), 'INVALID_ARGUMENT');

    const noAniso = new NullGraphicsDevice({ limits: { maxAnisotropy: 1 } });
    expect(() => noAniso.createSampler({ anisotropy: 1 })).not.toThrow();
    expectEngineError(
      () => noAniso.createSampler({ anisotropy: 2 }),
      'CAPABILITY_UNAVAILABLE',
    );
  });
});

// ── loader / Null 的纹理 kind 政策 ───────────────────────────────────

describe('G2a loader / Null 纹理 kind 政策', () => {
  test('真实生成的 naga meta 可被加载（schemaVersion / 两阶段）', () => {
    expect(buildResult.outputs).toContain(metaPath);
    const raw = freshRawMeta();
    expect(raw.schemaVersion).toBe(1);
    expect(raw.nagaVersion).toBe('31.0.1');
    const loaded = loadNagaShaderMeta(raw);
    expect(loaded.map((stage) => stage.stage)).toEqual(['vertex', 'fragment']);
    const fragment = loaded.find((stage) => stage.stage === 'fragment');
    expect(fragment).toBeDefined();
    expect(fragment!.bindings.textures[0]!.kind).toBe('sampled-texture');
  });

  test('真实 naga meta 合成 depth-texture 等四种 kind：loader 格式层接受，Null 结构校验接受', () => {
    for (const kind of FOUR_KINDS) {
      const raw = freshRawMeta();
      const rawFragment = raw.stages.find((stage) => stage.stage === 'fragment');
      expect(rawFragment).toBeDefined();
      const rawTexture = rawFragment!.textures[0];
      expect(rawTexture).toBeDefined();
      // 合成：只改 kind，其余字段保持真实 naga 构建产物。
      rawTexture!.kind = kind;

      const loaded = loadNagaShaderMeta(raw);
      const loadedFragment = loaded.find((stage) => stage.stage === 'fragment');
      expect(loadedFragment).toBeDefined();
      expect(loadedFragment!.bindings.textures[0]!.kind).toBe(kind);

      const code = readFileSync(join(outputDir, loadedFragment!.file), 'utf8');
      const device = new NullGraphicsDevice();
      expect(() =>
        device.createShader({
          language: 'glsl-es-300',
          stage: 'fragment',
          entryPoint: loadedFragment!.entryPoint,
          code,
          bindings: loadedFragment!.bindings,
        }),
      ).not.toThrow();
    }

    // 能力门控由设备 / pipeline 负责：L0 已实现 profile 不声称 depth 采样 / storage / external。
    expect(WEBGL2_L0_IMPLEMENTED_CAPABILITIES.depthTextureSampling).toBe(false);
    expect(WEBGL2_L0_IMPLEMENTED_CAPABILITIES.storageTexture).toBe(false);
    expect(WEBGL2_L0_IMPLEMENTED_CAPABILITIES.storageBuffer).toBe(false);

    // 文档明确 loader 只做格式加载，能力门控留给设备 / pipeline。
    const doc07 = readFileSync(
      join(repoRoot, 'docs', 'architecture', '07-graphics-abstraction.md'),
      'utf8',
    );
    expect(doc07).toContain('loader 只做格式加载');
    expect(doc07).toContain('设备/pipeline 必须按 Capability 门控');
    const adr16 = readFileSync(
      join(repoRoot, 'docs', 'adr', '0016-shader-stage-variants.md'),
      'utf8',
    );
    expect(adr16).toContain('loader 只做格式加载');
    expect(adr16).toContain('设备/pipeline 按 Capability 门控');
  });

  test('未知纹理 kind（texture / foo）仍被 loader 拒绝，错误带字段路径', () => {
    for (const kind of ['texture', 'foo']) {
      const raw = freshRawMeta();
      const rawFragment = raw.stages.find((stage) => stage.stage === 'fragment');
      expect(rawFragment).toBeDefined();
      const rawTexture = rawFragment!.textures[0];
      expect(rawTexture).toBeDefined();
      rawTexture!.kind = kind;

      const error = expectEngineError(() => loadNagaShaderMeta(raw), 'INVALID_ARGUMENT');
      expect(error.message).toContain('NagaShaderMeta.stages[1].textures[0].kind');
      expect(error.hint).toContain('sampled-texture');
    }
  });

  test('Null 对四种 kind 结构校验一致，未知 kind 报 INVALID_ARGUMENT 并带绑定路径', () => {
    const device = new NullGraphicsDevice();
    for (const kind of FOUR_KINDS) {
      expect(() =>
        device.createShader({
          language: 'glsl-es-300',
          stage: 'fragment',
          code: 'void main() {}',
          bindings: {
            uniformBlocks: [],
            textures: [
              {
                kind,
                glslName: `tex_${kind.replace(/-/g, '_')}`,
                texture: { group: 0, binding: 0 },
              },
            ],
          },
        }),
      ).not.toThrow();
    }

    const error = expectEngineError(
      () =>
        device.createShader({
          language: 'glsl-es-300',
          stage: 'fragment',
          code: 'void main() {}',
          bindings: {
            uniformBlocks: [],
            textures: [
              {
                kind: 'texture' as unknown as ShaderTextureBindingKind,
                glslName: 'tex',
                texture: { group: 0, binding: 0 },
              },
            ],
          },
        }),
      'INVALID_ARGUMENT',
    );
    expect(error.message).toContain('Shader.bindings.textures[0].kind');
  });
});
