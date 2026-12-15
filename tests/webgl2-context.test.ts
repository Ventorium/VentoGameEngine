/**
 * G0：WebGL2 结构化 context 边界 / GL 常量 / fake GL 夹具 / Capability + Limits 探测。
 *
 * 证据等级：fake GL 单测（等级 1）只能证明调用映射、参数校验与探测规则；
 * 真实 GLSL 编译、驱动接受度与像素结果需要真实浏览器 / 真机验证。
 */

import { describe, expect, test } from 'bun:test';

import { EngineError, isEngineError } from '../packages/core/src/index';
import {
  ARRAY_BUFFER,
  COMPILE_STATUS,
  CONTEXT_LOST_WEBGL,
  DELETE_STATUS,
  DEPTH_BUFFER_BIT,
  EXT_COLOR_BUFFER_FLOAT,
  EXT_TEXTURE_FILTER_ANISOTROPIC,
  FRAMEBUFFER,
  FRAMEBUFFER_COMPLETE,
  GL,
  INVALID_ENUM,
  INVALID_INDEX,
  INVALID_VALUE,
  LINK_STATUS,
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
  MAX_VERTEX_ATTRIBS,
  MAX_VERTEX_ATTRIB_STRIDE,
  MAX_VERTEX_TEXTURE_IMAGE_UNITS,
  MAX_VERTEX_UNIFORM_BLOCKS,
  NO_ERROR,
  SHADER_TYPE,
  STATIC_DRAW,
  TEXTURE_MAX_ANISOTROPY_EXT,
  UNIFORM_BLOCK_DATA_SIZE,
  UNIFORM_BUFFER_OFFSET_ALIGNMENT,
  UNPACK_ALIGNMENT,
  UNPACK_ROW_LENGTH,
  VERTEX_SHADER,
  WEBKIT_EXT_TEXTURE_FILTER_ANISOTROPIC,
  WEBGL2_DEFAULT_MAX_BIND_GROUPS,
  WEBGL2_DEFAULT_MAX_BUFFER_SIZE,
  WEBGL2_MAX_VERTEX_ATTRIB_STRIDE,
  deriveFeatureLevel,
  probeWebGL2Capabilities,
  probeWebGL2Limits,
  type WebGL2Context,
} from '../packages/graphics/src/index';
import {
  FAKE_WEBGL2_DEFAULT_PARAMETERS,
  FakeWebGL2Context,
  type FakeWebGL2ContextOptions,
} from './fixtures/webgl2-fake-context';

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
  return engineError;
}

// ── 常量 ────────────────────────────────────────────────

describe('WebGL2 常量', () => {
  test('关键 GL 常量与 WebGL2 / GLES 3.0 规范一致', () => {
    const expected: ReadonlyArray<readonly [number, number]> = [
      [GL.TRIANGLES, 0x0004],
      [GL.ARRAY_BUFFER, 0x8892],
      [GL.ELEMENT_ARRAY_BUFFER, 0x8893],
      [GL.UNIFORM_BUFFER, 0x8a11],
      [GL.STREAM_DRAW, 0x88e0],
      [GL.STATIC_DRAW, 0x88e4],
      [GL.DYNAMIC_DRAW, 0x88e8],
      [GL.TEXTURE_2D, 0x0de1],
      [GL.RED, 0x1903],
      [GL.RG, 0x8227],
      [GL.RGBA, 0x1908],
      [GL.R8, 0x8229],
      [GL.RG8, 0x822b],
      [GL.RGBA8, 0x8058],
      [GL.RGBA16F, 0x881a],
      [GL.DEPTH_COMPONENT, 0x1902],
      [GL.DEPTH_COMPONENT16, 0x81a5],
      [GL.DEPTH_COMPONENT24, 0x81a6],
      [GL.DEPTH24_STENCIL8, 0x88f0],
      [GL.UNSIGNED_BYTE, 0x1401],
      [GL.UNSIGNED_SHORT, 0x1403],
      [GL.UNSIGNED_INT, 0x1405],
      [GL.FLOAT, 0x1406],
      [GL.HALF_FLOAT, 0x140b],
      [GL.TEXTURE_MAG_FILTER, 0x2800],
      [GL.TEXTURE_MIN_FILTER, 0x2801],
      [GL.TEXTURE_WRAP_S, 0x2802],
      [GL.TEXTURE_WRAP_T, 0x2803],
      [GL.CLAMP_TO_EDGE, 0x812f],
      [GL.REPEAT, 0x2901],
      [GL.MIRRORED_REPEAT, 0x8370],
      [GL.LINEAR_MIPMAP_LINEAR, 0x2703],
      [GL.VERTEX_SHADER, 0x8b31],
      [GL.FRAGMENT_SHADER, 0x8b30],
      [GL.COMPILE_STATUS, 0x8b81],
      [GL.LINK_STATUS, 0x8b82],
      [GL.FRAMEBUFFER, 0x8d40],
      [GL.READ_FRAMEBUFFER, 0x8ca8],
      [GL.DRAW_FRAMEBUFFER, 0x8ca9],
      [GL.RENDERBUFFER, 0x8d41],
      [GL.COLOR_ATTACHMENT0, 0x8ce0],
      [GL.COLOR_ATTACHMENT3, 0x8ce3],
      [GL.DEPTH_ATTACHMENT, 0x8d00],
      [GL.FRAMEBUFFER_COMPLETE, 0x8cd5],
      [GL.DEPTH_TEST, 0x0b71],
      [GL.BLEND, 0x0be2],
      [GL.CULL_FACE, 0x0b44],
      [GL.SCISSOR_TEST, 0x0c11],
      [GL.LESS, 0x0201],
      [GL.LEQUAL, 0x0203],
      [GL.SRC_ALPHA, 0x0302],
      [GL.ONE_MINUS_SRC_ALPHA, 0x0303],
      [GL.ONE, 0x0001],
      [GL.FUNC_ADD, 0x8006],
      [GL.FRONT, 0x0404],
      [GL.BACK, 0x0405],
      [GL.CW, 0x0900],
      [GL.CCW, 0x0901],
      [GL.COLOR_BUFFER_BIT, 0x4000],
      [GL.DEPTH_BUFFER_BIT, 0x0100],
      [GL.STENCIL_BUFFER_BIT, 0x0400],
      [GL.MAX_TEXTURE_SIZE, 0x0d33],
      [GL.MAX_SAMPLES, 0x8d57],
      [GL.MAX_DRAW_BUFFERS, 0x8824],
      [GL.MAX_COLOR_ATTACHMENTS, 0x8cdf],
      [GL.MAX_VERTEX_ATTRIBS, 0x8869],
      [GL.MAX_TEXTURE_IMAGE_UNITS, 0x8872],
      [GL.MAX_VERTEX_TEXTURE_IMAGE_UNITS, 0x8b4c],
      [GL.MAX_COMBINED_TEXTURE_IMAGE_UNITS, 0x8b4d],
      [GL.MAX_UNIFORM_BUFFER_BINDINGS, 0x8a2f],
      [GL.MAX_UNIFORM_BLOCK_SIZE, 0x8a30],
      [GL.MAX_VERTEX_UNIFORM_BLOCKS, 0x8a2b],
      [GL.MAX_FRAGMENT_UNIFORM_BLOCKS, 0x8a2d],
      [GL.UNIFORM_BUFFER_OFFSET_ALIGNMENT, 0x8a34],
      [GL.UNIFORM_BLOCK_DATA_SIZE, 0x8a40],
      [GL.UNPACK_ROW_LENGTH, 0x0cf2],
      [GL.MAX_TEXTURE_MAX_ANISOTROPY_EXT, 0x84ff],
      [GL.TEXTURE_MAX_ANISOTROPY_EXT, 0x84fe],
      [GL.NO_ERROR, 0x0000],
      [GL.INVALID_ENUM, 0x0500],
      [GL.INVALID_VALUE, 0x0501],
      [GL.INVALID_OPERATION, 0x0502],
      [GL.CONTEXT_LOST_WEBGL, 0x9242],
    ];
    for (const [actual, expectedValue] of expected) {
      expect(actual).toBe(expectedValue);
    }

    // GL 命名空间与具名 export 指向同一组值。
    expect(GL.ARRAY_BUFFER).toBe(ARRAY_BUFFER);
    expect(GL.MAX_VERTEX_ATTRIB_STRIDE).toBe(MAX_VERTEX_ATTRIB_STRIDE);
    expect(EXT_COLOR_BUFFER_FLOAT).toBe('EXT_color_buffer_float');
    expect(EXT_TEXTURE_FILTER_ANISOTROPIC).toBe('EXT_texture_filter_anisotropic');
    expect(WEBKIT_EXT_TEXTURE_FILTER_ANISOTROPIC).toBe('WEBKIT_EXT_texture_filter_anisotropic');
    expect(TEXTURE_MAX_ANISOTROPY_EXT).toBe(0x84fe);
    expect(UNIFORM_BLOCK_DATA_SIZE).toBe(0x8a40);
    expect(UNPACK_ROW_LENGTH).toBe(0x0cf2);
  });

  test('MAX_VERTEX_ATTRIB_STRIDE 是 GLES3.1/GL4.4 常量；WebGL2 上限是 255（有效对齐值 252）', () => {
    expect(MAX_VERTEX_ATTRIB_STRIDE).toBe(0x82e5);
    expect(WEBGL2_MAX_VERTEX_ATTRIB_STRIDE).toBe(255);
    // 引擎要求 arrayStride 4 字节对齐，因此 WebGL2 下有效最大 arrayStride 为 252。
    expect(WEBGL2_MAX_VERTEX_ATTRIB_STRIDE - (WEBGL2_MAX_VERTEX_ATTRIB_STRIDE % 4)).toBe(252);
  });
});

// ── Capability 探测 ─────────────────────────────────────

describe('probeWebGL2Capabilities', () => {
  test('无 EXT_color_buffer_float：L1 不成立（FeatureLevel 0），L0 基线与 L2 false 如实报告', () => {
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
  });

  test('EXT_color_buffer_float + MSAA 4x + MRT≥2 → L1', () => {
    const gl = new FakeWebGL2Context({
      extensions: [EXT_COLOR_BUFFER_FLOAT],
      parameters: { [MAX_SAMPLES]: 4, [MAX_DRAW_BUFFERS]: 2 },
    });
    const caps = probeWebGL2Capabilities(gl);

    expect(caps.floatRenderTarget).toBe(true);
    expect(caps.depthTextureSampling).toBe(true);
    expect(caps.msaa).toBe(4);
    expect(caps.mrt).toBe(2);
    expect(deriveFeatureLevel(caps)).toBe(1);
  });

  test('MSAA 只有 2x 时 msaa=2，L1 不成立；MAX_SAMPLES 再大也最多报 4', () => {
    const msaa2 = probeWebGL2Capabilities(
      new FakeWebGL2Context({
        extensions: [EXT_COLOR_BUFFER_FLOAT],
        parameters: { [MAX_SAMPLES]: 2, [MAX_DRAW_BUFFERS]: 4 },
      }),
    );
    expect(msaa2.msaa).toBe(2);
    expect(deriveFeatureLevel(msaa2)).toBe(0);

    const msaa8 = probeWebGL2Capabilities(
      new FakeWebGL2Context({
        extensions: [EXT_COLOR_BUFFER_FLOAT],
        parameters: { [MAX_SAMPLES]: 8, [MAX_DRAW_BUFFERS]: 4 },
      }),
    );
    expect(msaa8.msaa).toBe(4);
    expect(deriveFeatureLevel(msaa8)).toBe(1);
  });

  test('MRT=1 时 L1 不成立；MAX_DRAW_BUFFERS>4 时 mrt clamp 到 4', () => {
    const mrt1 = probeWebGL2Capabilities(
      new FakeWebGL2Context({
        extensions: [EXT_COLOR_BUFFER_FLOAT],
        parameters: { [MAX_SAMPLES]: 4, [MAX_DRAW_BUFFERS]: 1 },
      }),
    );
    expect(mrt1.mrt).toBe(1);
    expect(deriveFeatureLevel(mrt1)).toBe(0);

    const mrt8 = probeWebGL2Capabilities(
      new FakeWebGL2Context({
        extensions: [EXT_COLOR_BUFFER_FLOAT],
        parameters: { [MAX_SAMPLES]: 4, [MAX_DRAW_BUFFERS]: 8 },
      }),
    );
    expect(mrt8.mrt).toBe(4);
    expect(deriveFeatureLevel(mrt8)).toBe(1);
  });

  test('MAX_* 边界 / 非法值映射：msaa ∈ {1,2,4}，mrt ∈ [1,4]', () => {
    const cases: ReadonlyArray<{
      readonly maxSamples: unknown;
      readonly maxDrawBuffers: unknown;
      readonly msaa: 1 | 2 | 4;
      readonly mrt: number;
    }> = [
      { maxSamples: 0, maxDrawBuffers: 0, msaa: 1, mrt: 1 },
      { maxSamples: -1, maxDrawBuffers: -1, msaa: 1, mrt: 1 },
      { maxSamples: 3, maxDrawBuffers: 3, msaa: 2, mrt: 3 },
      { maxSamples: 7, maxDrawBuffers: 10, msaa: 4, mrt: 4 },
      { maxSamples: null, maxDrawBuffers: null, msaa: 1, mrt: 1 },
      { maxSamples: '4', maxDrawBuffers: Number.NaN, msaa: 1, mrt: 1 },
      { maxSamples: 4.5, maxDrawBuffers: Number.POSITIVE_INFINITY, msaa: 1, mrt: 1 },
    ];
    for (const entry of cases) {
      const caps = probeWebGL2Capabilities(
        new FakeWebGL2Context({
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
    }
  });

  test('mrt = min(MAX_DRAW_BUFFERS, MAX_COLOR_ATTACHMENTS, 4)，至少 1', () => {
    const cases: ReadonlyArray<{
      readonly maxDrawBuffers: unknown;
      readonly maxColorAttachments: unknown;
      readonly mrt: number;
    }> = [
      { maxDrawBuffers: 8, maxColorAttachments: 2, mrt: 2 },
      { maxDrawBuffers: 3, maxColorAttachments: 1, mrt: 1 },
      { maxDrawBuffers: 6, maxColorAttachments: 6, mrt: 4 },
      { maxDrawBuffers: 8, maxColorAttachments: 0, mrt: 1 },
      { maxDrawBuffers: null, maxColorAttachments: 4, mrt: 1 },
      { maxDrawBuffers: 4, maxColorAttachments: null, mrt: 4 },
    ];
    for (const entry of cases) {
      const caps = probeWebGL2Capabilities(
        new FakeWebGL2Context({
          parameters: {
            [MAX_DRAW_BUFFERS]: entry.maxDrawBuffers,
            [MAX_COLOR_ATTACHMENTS]: entry.maxColorAttachments,
          },
        }),
      );
      expect(caps.mrt).toBe(entry.mrt);
    }
  });

  test('L2 字段始终 false；shaderLanguage 只有 glsl-es-300；extensions 不伪造', () => {
    const caps = probeWebGL2Capabilities(
      new FakeWebGL2Context({
        extensions: [
          EXT_COLOR_BUFFER_FLOAT,
          'EXT_float_blend',
          'EXT_disjoint_timer_query_webgl2',
        ],
        parameters: { [MAX_SAMPLES]: 4, [MAX_DRAW_BUFFERS]: 4 },
      }),
    );

    expect(caps.compute).toBe(false);
    expect(caps.storageBuffer).toBe(false);
    expect(caps.storageTexture).toBe(false);
    expect(caps.indirectDraw).toBe(false);
    expect(caps.timestampQuery).toBe(false);
    expect(caps.asyncPipelineCompile).toBe(false);
    expect(caps.errorScope).toBe(false);
    expect(caps.shaderLanguage).toEqual(['glsl-es-300']);
    expect(caps.extensions).toEqual([]);
    // 扩展名不进入 capabilities.extensions，但 EXT_color_buffer_float 仍通过独立字段生效。
    expect(caps.floatRenderTarget).toBe(true);
    expect(deriveFeatureLevel(caps)).toBe(1);
  });

  test('探测只做查询：不调用 getError、不查 MAX_VERTEX_ATTRIB_STRIDE，结果只读', () => {
    const gl = new FakeWebGL2Context({
      extensions: [EXT_COLOR_BUFFER_FLOAT],
      parameters: { [MAX_SAMPLES]: 4, [MAX_DRAW_BUFFERS]: 4 },
    });
    const caps = probeWebGL2Capabilities(gl);

    expect(gl.calls).toContainEqual({
      method: 'getExtension',
      args: [EXT_COLOR_BUFFER_FLOAT],
    });
    expect(gl.calls).toContainEqual({ method: 'getParameter', args: [MAX_SAMPLES] });
    expect(gl.calls).toContainEqual({ method: 'getParameter', args: [MAX_DRAW_BUFFERS] });
    expect(
      gl.calls.some(
        (call) => call.method === 'getParameter' && call.args[0] === MAX_VERTEX_ATTRIB_STRIDE,
      ),
    ).toBe(false);
    expect(gl.calls.some((call) => call.method === 'getError')).toBe(false);
    expect(gl.getError()).toBe(NO_ERROR);

    expect(Object.isFrozen(caps)).toBe(true);
    expect(Object.isFrozen(caps.shaderLanguage)).toBe(true);
    expect(Object.isFrozen(caps.extensions)).toBe(true);
  });
});

// ── Limits 探测 ─────────────────────────────────────────

describe('probeWebGL2Limits', () => {
  test('默认值：fake 提供 WebGL2 规范最小值；引擎默认 4 bind groups / 64MiB / stride 255', () => {
    const limits = probeWebGL2Limits(new FakeWebGL2Context());

    expect(limits).toEqual({
      // fake 的默认参数是 WebGL2 规范最小值（不是某个真实平台的数据）。
      maxTextureDimension2D: 2048,
      maxBufferSize: WEBGL2_DEFAULT_MAX_BUFFER_SIZE,
      maxVertexBuffers: 16,
      maxVertexAttributes: 16,
      maxVertexBufferArrayStride: WEBGL2_MAX_VERTEX_ATTRIB_STRIDE,
      maxColorAttachments: 4,
      maxBindGroups: WEBGL2_DEFAULT_MAX_BIND_GROUPS,
      maxTextureImageUnits: 16,
      maxCombinedTextureImageUnits: 32,
      maxUniformBufferBindings: 24,
      maxUniformBlockSize: 16384,
      maxVertexUniformBlocks: 12,
      maxFragmentUniformBlocks: 12,
      uniformBufferOffsetAlignment: 256,
      // fake 默认未启用各向异性扩展。
      maxAnisotropy: 1,
    });
    expect(limits.maxBufferSize).toBe(64 * 1024 * 1024);
    expect(limits.maxBindGroups).toBe(4);
    expect(limits.maxVertexBufferArrayStride).toBe(255);
    expect(Object.isFrozen(limits)).toBe(true);
  });

  test('按 getParameter 结果报告 limits（使用 fake 配置，不硬编码真实平台数值）', () => {
    const gl = new FakeWebGL2Context({
      parameters: {
        [MAX_TEXTURE_SIZE]: 4096,
        [MAX_VERTEX_ATTRIBS]: 8,
        [MAX_COLOR_ATTACHMENTS]: 6,
      },
    });
    const limits = probeWebGL2Limits(gl);

    expect(limits).toEqual({
      maxTextureDimension2D: 4096,
      maxBufferSize: WEBGL2_DEFAULT_MAX_BUFFER_SIZE,
      maxVertexBuffers: 8,
      maxVertexAttributes: 8,
      maxVertexBufferArrayStride: WEBGL2_MAX_VERTEX_ATTRIB_STRIDE,
      maxColorAttachments: 6,
      maxBindGroups: WEBGL2_DEFAULT_MAX_BIND_GROUPS,
      maxTextureImageUnits: 16,
      maxCombinedTextureImageUnits: 32,
      maxUniformBufferBindings: 24,
      maxUniformBlockSize: 16384,
      maxVertexUniformBlocks: 12,
      maxFragmentUniformBlocks: 12,
      uniformBufferOffsetAlignment: 256,
      maxAnisotropy: 1,
    });
  });

  test('参数健壮性：非法值回退规范最小值；合法小值 clamp 到 1', () => {
    const low = probeWebGL2Limits(
      new FakeWebGL2Context({
        parameters: {
          [MAX_TEXTURE_SIZE]: null,
          [MAX_VERTEX_ATTRIBS]: 0,
          [MAX_COLOR_ATTACHMENTS]: -7,
        },
      }),
    );
    expect(low.maxTextureDimension2D).toBe(2048);
    expect(low.maxVertexAttributes).toBe(1);
    expect(low.maxVertexBuffers).toBe(1);
    expect(low.maxColorAttachments).toBe(1);

    const invalid = probeWebGL2Limits(
      new FakeWebGL2Context({
        parameters: {
          [MAX_TEXTURE_SIZE]: 4096.5,
          [MAX_VERTEX_ATTRIBS]: Number.NaN,
          [MAX_COLOR_ATTACHMENTS]: '4',
        },
      }),
    );
    expect(invalid.maxTextureDimension2D).toBe(2048);
    expect(invalid.maxVertexAttributes).toBe(16);
    expect(invalid.maxColorAttachments).toBe(4);
  });

  test('options 覆盖引擎侧 limits；非法覆盖值回退默认', () => {
    const overridden = probeWebGL2Limits(new FakeWebGL2Context(), {
      maxBufferSize: 123456,
      maxBindGroups: 2,
    });
    expect(overridden.maxBufferSize).toBe(123456);
    expect(overridden.maxBindGroups).toBe(2);

    const fallback = probeWebGL2Limits(new FakeWebGL2Context(), {
      maxBufferSize: 0,
      maxBindGroups: -1,
    });
    expect(fallback.maxBufferSize).toBe(WEBGL2_DEFAULT_MAX_BUFFER_SIZE);
    expect(fallback.maxBindGroups).toBe(WEBGL2_DEFAULT_MAX_BIND_GROUPS);
  });

  test('新增平台 limits 正确读取；maxTextureImageUnits 取两阶段 min；combined 单独读取', () => {
    const limits = probeWebGL2Limits(
      new FakeWebGL2Context({
        parameters: {
          [MAX_TEXTURE_IMAGE_UNITS]: 32,
          [MAX_VERTEX_TEXTURE_IMAGE_UNITS]: 8,
          [MAX_COMBINED_TEXTURE_IMAGE_UNITS]: 64,
          [MAX_UNIFORM_BUFFER_BINDINGS]: 48,
          [MAX_UNIFORM_BLOCK_SIZE]: 65536,
          [MAX_VERTEX_UNIFORM_BLOCKS]: 16,
          [MAX_FRAGMENT_UNIFORM_BLOCKS]: 14,
          [UNIFORM_BUFFER_OFFSET_ALIGNMENT]: 512,
        },
      }),
    );
    expect(limits.maxTextureImageUnits).toBe(8);
    expect(limits.maxCombinedTextureImageUnits).toBe(64);
    expect(limits.maxUniformBufferBindings).toBe(48);
    expect(limits.maxUniformBlockSize).toBe(65536);
    expect(limits.maxVertexUniformBlocks).toBe(16);
    expect(limits.maxFragmentUniformBlocks).toBe(14);
    expect(limits.uniformBufferOffsetAlignment).toBe(512);
  });

  test('新增 limits 非法值回退规范最小值；0 / 负数 clamp 到 1', () => {
    const invalid = probeWebGL2Limits(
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
    expect(invalid).toMatchObject({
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

  test('maxAnisotropy：扩展存在时读取上限；缺失 / 非法回退 1；WebKit 别名兼容', () => {
    const present = probeWebGL2Limits(
      new FakeWebGL2Context({
        extensions: [EXT_TEXTURE_FILTER_ANISOTROPIC],
        parameters: { [MAX_TEXTURE_MAX_ANISOTROPY_EXT]: 16 },
      }),
    );
    expect(present.maxAnisotropy).toBe(16);

    const alias = probeWebGL2Limits(
      new FakeWebGL2Context({
        extensions: [WEBKIT_EXT_TEXTURE_FILTER_ANISOTROPIC],
        parameters: { [MAX_TEXTURE_MAX_ANISOTROPY_EXT]: 8 },
      }),
    );
    expect(alias.maxAnisotropy).toBe(8);

    const missingExtension = probeWebGL2Limits(new FakeWebGL2Context());
    expect(missingExtension.maxAnisotropy).toBe(1);

    const missingParameter = probeWebGL2Limits(
      new FakeWebGL2Context({ extensions: [EXT_TEXTURE_FILTER_ANISOTROPIC] }),
    );
    expect(missingParameter.maxAnisotropy).toBe(1);

    const invalid = probeWebGL2Limits(
      new FakeWebGL2Context({
        extensions: [EXT_TEXTURE_FILTER_ANISOTROPIC],
        parameters: { [MAX_TEXTURE_MAX_ANISOTROPY_EXT]: 0 },
      }),
    );
    expect(invalid.maxAnisotropy).toBe(1);
  });

  test('各向异性扩展探测只调用 getExtension / getParameter，不调用 getError', () => {
    const gl = new FakeWebGL2Context({
      extensions: [EXT_TEXTURE_FILTER_ANISOTROPIC],
      parameters: { [MAX_TEXTURE_MAX_ANISOTROPY_EXT]: 4 },
      errors: [INVALID_ENUM],
    });
    expect(probeWebGL2Limits(gl).maxAnisotropy).toBe(4);
    expect(gl.calls.some((call) => call.method === 'getError')).toBe(false);
    expect(gl.calls).toContainEqual({
      method: 'getExtension',
      args: [EXT_TEXTURE_FILTER_ANISOTROPIC],
    });
    // 标准名命中后不再探测 WebKit 别名。
    expect(
      gl.calls.some(
        (call) =>
          call.method === 'getExtension' &&
          call.args[0] === WEBKIT_EXT_TEXTURE_FILTER_ANISOTROPIC,
      ),
    ).toBe(false);
    expect(gl.getError()).toBe(INVALID_ENUM);
  });

  test('context lost：两个 probe 抛 INVALID_STATE，不做查询也不消费错误队列', () => {
    const gl = new FakeWebGL2Context({ contextLost: true, errors: [INVALID_ENUM] });
    expectEngineError(() => probeWebGL2Capabilities(gl), 'INVALID_STATE');
    expectEngineError(() => probeWebGL2Limits(gl), 'INVALID_STATE');
    expect(gl.calls).toEqual([
      { method: 'isContextLost', args: [] },
      { method: 'isContextLost', args: [] },
    ]);
    expect(gl.getError()).toBe(INVALID_ENUM);
  });

  test('查询新增 limits；不查询 MAX_VERTEX_ATTRIB_STRIDE（WebGL2 会 INVALID_ENUM）；不调用 getError', () => {
    const gl = new FakeWebGL2Context();
    const limits = probeWebGL2Limits(gl);

    expect(limits.maxVertexBufferArrayStride).toBe(WEBGL2_MAX_VERTEX_ATTRIB_STRIDE);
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
    expect(gl.getError()).toBe(NO_ERROR);
  });
});

// ── fake GL 夹具自身行为 ─────────────────────────────────

describe('FakeWebGL2Context 夹具', () => {
  test('fake GL 完整实现 WebGL2Context（类型检查 + 默认屏幕尺寸）', () => {
    const gl: WebGL2Context = new FakeWebGL2Context();
    expect(typeof gl.bindBuffer).toBe('function');
    expect(typeof gl.getParameter).toBe('function');
    expect(gl.drawingBufferWidth).toBe(300);
    expect(gl.drawingBufferHeight).toBe(150);
  });

  test('getParameter / getExtension / getSupportedExtensions 可配置、可观察', () => {
    const gl = new FakeWebGL2Context({
      extensions: [EXT_COLOR_BUFFER_FLOAT],
      parameters: { [MAX_TEXTURE_SIZE]: 4096 },
    });

    expect(gl.getParameter(MAX_TEXTURE_SIZE)).toBe(4096);
    expect(gl.getParameter(MAX_SAMPLES)).toBe(FAKE_WEBGL2_DEFAULT_PARAMETERS[MAX_SAMPLES]);
    expect(gl.getParameter(123456)).toBeNull();

    const extA = gl.getExtension(EXT_COLOR_BUFFER_FLOAT);
    const extB = gl.getExtension(EXT_COLOR_BUFFER_FLOAT);
    expect(extA).not.toBeNull();
    expect(extA).toBe(extB);
    expect(gl.getExtension('EXT_float_blend')).toBeNull();
    expect(gl.getSupportedExtensions()).toEqual([EXT_COLOR_BUFFER_FLOAT]);

    expect(gl.calls).toContainEqual({
      method: 'getParameter',
      args: [MAX_TEXTURE_SIZE],
    });
    expect(gl.calls).toContainEqual({
      method: 'getExtension',
      args: [EXT_COLOR_BUFFER_FLOAT],
    });
    expect(gl.calls).toContainEqual({ method: 'getSupportedExtensions', args: [] });

    gl.clearCalls();
    expect(gl.calls).toEqual([]);
  });

  test('新增 fake 方法 samplerParameterf / getActiveUniformBlockParameter；新参数默认值为规范最小值', () => {
    const gl = new FakeWebGL2Context({ uniformBlockDataSize: 32768 });
    expect(gl.getParameter(MAX_TEXTURE_IMAGE_UNITS)).toBe(16);
    expect(gl.getParameter(MAX_VERTEX_TEXTURE_IMAGE_UNITS)).toBe(16);
    expect(gl.getParameter(MAX_COMBINED_TEXTURE_IMAGE_UNITS)).toBe(32);
    expect(gl.getParameter(MAX_UNIFORM_BUFFER_BINDINGS)).toBe(24);
    expect(gl.getParameter(MAX_UNIFORM_BLOCK_SIZE)).toBe(16384);
    expect(gl.getParameter(MAX_VERTEX_UNIFORM_BLOCKS)).toBe(12);
    expect(gl.getParameter(MAX_FRAGMENT_UNIFORM_BLOCKS)).toBe(12);
    expect(gl.getParameter(UNIFORM_BUFFER_OFFSET_ALIGNMENT)).toBe(256);

    const sampler = gl.createSampler();
    const program = gl.createProgram();
    if (sampler === null || program === null) throw new Error('fake create* 不应返回 null');
    gl.samplerParameterf(sampler, TEXTURE_MAX_ANISOTROPY_EXT, 8);
    expect(gl.calls[gl.calls.length - 1]).toEqual({
      method: 'samplerParameterf',
      args: [sampler, TEXTURE_MAX_ANISOTROPY_EXT, 8],
    });

    const block = gl.getUniformBlockIndex(program, 'Globals');
    expect(gl.getActiveUniformBlockParameter(program, block, UNIFORM_BLOCK_DATA_SIZE)).toBe(32768);
    expect(gl.getActiveUniformBlockParameter(program, block, 0x8a41)).toBeNull();
    gl.setUniformBlockDataSize(1024);
    expect(gl.getActiveUniformBlockParameter(program, block, UNIFORM_BLOCK_DATA_SIZE)).toBe(1024);
  });

  test('create 返回唯一句柄；delete 可查询且幂等；null 删除是 no-op', () => {
    const gl = new FakeWebGL2Context();
    const a = gl.createBuffer();
    const b = gl.createBuffer();
    if (a === null || b === null) throw new Error('fake createBuffer 不应返回 null');

    expect(a).not.toBe(b);
    const idA = gl.getHandleId(a);
    const idB = gl.getHandleId(b);
    if (idA === null || idB === null) throw new Error('fake handle 缺少 id');
    expect(idA).not.toBe(idB);
    expect(gl.createdHandles).toHaveLength(2);

    gl.bindBuffer(ARRAY_BUFFER, a);
    expect(gl.calls[gl.calls.length - 1]).toEqual({
      method: 'bindBuffer',
      args: [ARRAY_BUFFER, a],
    });

    gl.deleteBuffer(a);
    expect(gl.isHandleDeleted(a)).toBe(true);
    expect(gl.isHandleDeleted(b)).toBe(false);
    expect(gl.deletedHandles).toHaveLength(1);
    expect(gl.deletedHandles[0]?.id).toBe(idA);

    gl.deleteBuffer(a);
    gl.deleteBuffer(null);
    expect(gl.deletedHandles).toHaveLength(1);
  });

  test('各类 GL 对象创建都返回唯一句柄，删除记录可区分', () => {
    const gl = new FakeWebGL2Context();
    const buffer = gl.createBuffer();
    const texture = gl.createTexture();
    const sampler = gl.createSampler();
    const framebuffer = gl.createFramebuffer();
    const renderbuffer = gl.createRenderbuffer();
    const shader = gl.createShader(VERTEX_SHADER);
    const program = gl.createProgram();
    const vertexArray = gl.createVertexArray();
    if (
      buffer === null ||
      texture === null ||
      sampler === null ||
      framebuffer === null ||
      renderbuffer === null ||
      shader === null ||
      program === null ||
      vertexArray === null
    ) {
      throw new Error('fake create* 不应返回 null');
    }
    const handles = [
      buffer,
      texture,
      sampler,
      framebuffer,
      renderbuffer,
      shader,
      program,
      vertexArray,
    ] as const;
    const ids = handles.map((handle) => gl.getHandleId(handle));
    expect(new Set(ids).size).toBe(handles.length);
    expect(gl.createdHandles.map((record) => record.kind)).toEqual([
      'buffer',
      'texture',
      'sampler',
      'framebuffer',
      'renderbuffer',
      'shader',
      'program',
      'vertex-array',
    ]);

    gl.deleteBuffer(buffer);
    gl.deleteTexture(texture);
    gl.deleteSampler(sampler);
    gl.deleteFramebuffer(framebuffer);
    gl.deleteRenderbuffer(renderbuffer);
    gl.deleteShader(shader);
    gl.deleteProgram(program);
    gl.deleteVertexArray(vertexArray);
    expect(gl.deletedHandles).toHaveLength(handles.length);
    expect(gl.deletedHandles.every((record) => gl.isHandleDeleted(record.handle))).toBe(true);
  });

  test('调用记录包含方法名与参数（顺序、可选参数裁尾、数组参数复制）', () => {
    const gl = new FakeWebGL2Context();
    const buffer = gl.createBuffer();
    if (buffer === null) throw new Error('fake createBuffer 不应返回 null');

    gl.bindBuffer(ARRAY_BUFFER, buffer);
    gl.bufferData(ARRAY_BUFFER, 12, STATIC_DRAW);
    gl.viewport(0, 0, 64, 32);
    gl.pixelStorei(UNPACK_ALIGNMENT, 1);
    gl.clear(DEPTH_BUFFER_BIT);

    expect(gl.calls).toEqual([
      { method: 'createBuffer', args: [] },
      { method: 'bindBuffer', args: [ARRAY_BUFFER, buffer] },
      { method: 'bufferData', args: [ARRAY_BUFFER, 12, STATIC_DRAW] },
      { method: 'viewport', args: [0, 0, 64, 32] },
      { method: 'pixelStorei', args: [UNPACK_ALIGNMENT, 1] },
      { method: 'clear', args: [DEPTH_BUFFER_BIT] },
    ]);

    const attachments = [0x8ce0];
    gl.drawBuffers(attachments);
    attachments[0] = 0x8ce1;
    expect(gl.calls[gl.calls.length - 1]).toEqual({
      method: 'drawBuffers',
      args: [[0x8ce0]],
    });
  });

  test('shader / program / framebuffer / getError 结果可配置；设置函数可覆盖', () => {
    const unsupportedFramebuffer = 0x8cdd;
    const gl = new FakeWebGL2Context({
      shaderCompileResult: false,
      shaderInfoLog: 'compile failed',
      programLinkResult: false,
      programInfoLog: 'link failed',
      framebufferStatus: unsupportedFramebuffer,
      errors: [INVALID_ENUM, CONTEXT_LOST_WEBGL],
    });

    const shader = gl.createShader(VERTEX_SHADER);
    if (shader === null) throw new Error('fake createShader 不应返回 null');
    gl.shaderSource(shader, 'vertex source');
    gl.compileShader(shader);
    expect(gl.getShaderParameter(shader, COMPILE_STATUS)).toBe(false);
    expect(gl.getShaderInfoLog(shader)).toBe('compile failed');
    expect(gl.getShaderParameter(shader, SHADER_TYPE)).toBe(VERTEX_SHADER);
    expect(gl.getShaderParameter(shader, DELETE_STATUS)).toBe(true);
    gl.deleteShader(shader);
    expect(gl.getShaderParameter(shader, DELETE_STATUS)).toBe(false);

    const program = gl.createProgram();
    if (program === null) throw new Error('fake createProgram 不应返回 null');
    gl.attachShader(program, shader);
    gl.linkProgram(program);
    expect(gl.getProgramParameter(program, LINK_STATUS)).toBe(false);
    expect(gl.getProgramInfoLog(program)).toBe('link failed');
    expect(gl.getProgramParameter(program, DELETE_STATUS)).toBe(true);

    gl.bindFramebuffer(FRAMEBUFFER, null);
    expect(gl.checkFramebufferStatus(FRAMEBUFFER)).toBe(unsupportedFramebuffer);

    expect(gl.getError()).toBe(INVALID_ENUM);
    expect(gl.getError()).toBe(CONTEXT_LOST_WEBGL);
    expect(gl.getError()).toBe(NO_ERROR);
    gl.queueError(INVALID_VALUE);
    expect(gl.getError()).toBe(INVALID_VALUE);
    expect(gl.getError()).toBe(NO_ERROR);

    // 单对象覆盖优先于构造默认值。
    gl.setShaderCompileResult(shader, true, 'ok');
    expect(gl.getShaderParameter(shader, COMPILE_STATUS)).toBe(true);
    expect(gl.getShaderInfoLog(shader)).toBe('ok');
    gl.setProgramLinkResult(program, true, 'linked');
    expect(gl.getProgramParameter(program, LINK_STATUS)).toBe(true);
    expect(gl.getProgramInfoLog(program)).toBe('linked');
    gl.setFramebufferStatus(FRAMEBUFFER_COMPLETE);
    expect(gl.checkFramebufferStatus(FRAMEBUFFER)).toBe(FRAMEBUFFER_COMPLETE);
  });

  test('uniform block index 稳定、uniform location 可配置缺失；屏幕尺寸与 context lost 可设置', () => {
    const gl = new FakeWebGL2Context({
      missingUniformNames: ['optimizedOut'],
      missingUniformBlockNames: ['MissingBlock'],
      drawingBufferWidth: 640,
      drawingBufferHeight: 360,
    });

    const program = gl.createProgram();
    if (program === null) throw new Error('fake createProgram 不应返回 null');

    const firstBlock = gl.getUniformBlockIndex(program, 'Globals');
    expect(firstBlock).not.toBe(INVALID_INDEX);
    expect(gl.getUniformBlockIndex(program, 'Globals')).toBe(firstBlock);
    const secondBlock = gl.getUniformBlockIndex(program, 'Other');
    expect(secondBlock).not.toBe(firstBlock);
    expect(gl.getUniformBlockIndex(program, 'MissingBlock')).toBe(INVALID_INDEX);

    const location = gl.getUniformLocation(program, 'sampler');
    expect(location).not.toBeNull();
    expect(gl.getUniformLocation(program, 'sampler')).toBe(location);
    expect(gl.getUniformLocation(program, 'optimizedOut')).toBeNull();
    gl.useProgram(program);
    gl.uniform1i(location, 0);

    expect(gl.drawingBufferWidth).toBe(640);
    expect(gl.drawingBufferHeight).toBe(360);
    gl.setDrawingBufferSize(800, 600);
    expect(gl.drawingBufferWidth).toBe(800);
    expect(gl.drawingBufferHeight).toBe(600);

    const lost = new FakeWebGL2Context({ contextLost: true });
    expect(lost.isContextLost()).toBe(true);
    lost.setContextLost(false);
    expect(lost.isContextLost()).toBe(false);
  });
});

// ── 夹具使用示例（与 lead 报告口径一致） ─────────────────

describe('G0 验收口径', () => {
  test('fake GL 配合 probeWebGL2Capabilities 可以推导出 L0 / L1', () => {
    const l0 = probeWebGL2Capabilities(new FakeWebGL2Context());
    expect(deriveFeatureLevel(l0)).toBe(0);

    const l1Options: FakeWebGL2ContextOptions = {
      extensions: [EXT_COLOR_BUFFER_FLOAT],
      parameters: { [MAX_SAMPLES]: 4, [MAX_DRAW_BUFFERS]: 4 },
    };
    const l1 = probeWebGL2Capabilities(new FakeWebGL2Context(l1Options));
    expect(deriveFeatureLevel(l1)).toBe(1);
  });
});
