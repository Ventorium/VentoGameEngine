/**
 * G2a — WebGL2 契约冻结测试（只验证契约 / API / 探测层，不涉及 WebGL2 GraphicsDevice）。
 *
 * 覆盖：
 * - `intersectGraphicsCapabilities` 的保守交集语义（boolean AND、msaa/mrt min、数组交集保序）；
 * - `WEBGL2_L0_IMPLEMENTED_CAPABILITIES` 与 `resolveWebGL2DeviceCapabilities`：
 *   平台 L1 ∩ 已实现 L0 → 设备 L0；模拟已实现 L1 ∩ 平台 L1 → 设备 L1；
 * - `NULL_GRAPHICS_LIMITS` 新字段（headless 夹具值）与 Null `createSampler` 各向异性上限；
 * - Null `ShaderBindingMeta` 接受 naga 四种纹理 kind，拒绝未知 kind。
 *
 * 证据等级：fake GL / Null 单测，不代表真实浏览器或真机。
 */

import { describe, expect, test } from 'bun:test';

import { EngineError, isEngineError } from '../packages/core/src/index';
import {
  EXT_COLOR_BUFFER_FLOAT,
  MAX_DRAW_BUFFERS,
  MAX_SAMPLES,
  NULL_GRAPHICS_LIMITS,
  NullGraphicsDevice,
  WEBGL2_L0_IMPLEMENTED_CAPABILITIES,
  deriveFeatureLevel,
  intersectGraphicsCapabilities,
  probeWebGL2Capabilities,
  resolveWebGL2DeviceCapabilities,
  type GraphicsCapabilities,
  type ShaderTextureBindingKind,
} from '../packages/graphics/src/index';
import { FakeWebGL2Context } from './fixtures/webgl2-fake-context';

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

const EXPLICIT_L0_CAPS = {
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
} as const;

describe('G2a Capability 交集', () => {
  test('boolean 字段取 AND，msaa / mrt 取 min；不修改入参，返回冻结的新对象', () => {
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
    });
    const implemented = makeCaps({
      msaa: 2,
      mrt: 2,
    });
    const platformBefore = JSON.stringify(platform);
    const implementedBefore = JSON.stringify(implemented);

    const result = intersectGraphicsCapabilities(platform, implemented);

    // 只有两者都为 true 的 boolean 保留；数值取较小者。
    expect(result).toEqual(makeCaps({ msaa: 2, mrt: 2 }));
    expect(result.msaa).toBe(2);
    expect(result.mrt).toBe(2);
    expect(result).not.toBe(platform);
    expect(result).not.toBe(implemented);
    expect(JSON.stringify(platform)).toBe(platformBefore);
    expect(JSON.stringify(implemented)).toBe(implementedBefore);
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.shaderLanguage)).toBe(true);
    expect(Object.isFrozen(result.extensions)).toBe(true);
  });

  test('shaderLanguage / extensions 取交集、保留 platform 顺序并去重', () => {
    const platform = makeCaps({
      shaderLanguage: ['wgsl', 'glsl-es-300'],
      extensions: ['EXT_b', 'EXT_a', 'EXT_b', 'EXT_c'],
    });
    const implemented = makeCaps({
      shaderLanguage: ['glsl-es-300', 'wgsl'],
      extensions: ['EXT_c', 'EXT_b', 'EXT_a'],
    });

    const result = intersectGraphicsCapabilities(platform, implemented);
    expect(result.shaderLanguage).toEqual(['wgsl', 'glsl-es-300']);
    expect(result.extensions).toEqual(['EXT_b', 'EXT_a', 'EXT_c']);

    // 已实现 profile 缺少的语言必须被剔除（保留 platform 顺序）。
    const partial = intersectGraphicsCapabilities(
      platform,
      makeCaps({ shaderLanguage: ['wgsl'] }),
    );
    expect(partial.shaderLanguage).toEqual(['wgsl']);

    const disjoint = intersectGraphicsCapabilities(
      makeCaps({ shaderLanguage: ['wgsl'] }),
      makeCaps({ shaderLanguage: ['glsl-es-300'] }),
    );
    expect(disjoint.shaderLanguage).toEqual([]);
  });
});

describe('G2a WebGL2 L0 已实现 profile 与设备 caps 求交', () => {
  test('L0 profile 显式字段：只有 L0 能力，shaderLanguage 仅 glsl-es-300', () => {
    expect(WEBGL2_L0_IMPLEMENTED_CAPABILITIES).toEqual(EXPLICIT_L0_CAPS);
    expect(WEBGL2_L0_IMPLEMENTED_CAPABILITIES.shaderLanguage).toEqual(['glsl-es-300']);
    expect(WEBGL2_L0_IMPLEMENTED_CAPABILITIES.shaderLanguage).not.toContain('wgsl');
    expect(Object.isFrozen(WEBGL2_L0_IMPLEMENTED_CAPABILITIES)).toBe(true);
  });

  test('平台探测出 L1，但 L0 设备求交后仍是 L0', () => {
    const platformCaps = probeWebGL2Capabilities(
      new FakeWebGL2Context({
        extensions: [EXT_COLOR_BUFFER_FLOAT],
        parameters: { [MAX_SAMPLES]: 4, [MAX_DRAW_BUFFERS]: 2 },
      }),
    );
    // 平台事实：L1。
    expect(platformCaps.floatRenderTarget).toBe(true);
    expect(platformCaps.depthTextureSampling).toBe(true);
    expect(platformCaps.msaa).toBe(4);
    expect(platformCaps.mrt).toBe(2);
    expect(deriveFeatureLevel(platformCaps)).toBe(1);

    const deviceCaps = resolveWebGL2DeviceCapabilities(platformCaps);
    expect(deviceCaps).toEqual(EXPLICIT_L0_CAPS);
    expect(deviceCaps.floatRenderTarget).toBe(false);
    expect(deviceCaps.depthTextureSampling).toBe(false);
    expect(deviceCaps.msaa).toBe(1);
    expect(deviceCaps.mrt).toBe(1);
    expect(deriveFeatureLevel(deviceCaps)).toBe(0);
  });

  test('模拟已实现 L1 profile ∩ 平台 L1 → L1（msaa / mrt 取 min）', () => {
    const platformCaps = probeWebGL2Capabilities(
      new FakeWebGL2Context({
        extensions: [EXT_COLOR_BUFFER_FLOAT],
        parameters: { [MAX_SAMPLES]: 4, [MAX_DRAW_BUFFERS]: 2 },
      }),
    );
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
    // 平台只有 2 个 draw buffer，不得超过平台事实。
    expect(deviceCaps.mrt).toBe(2);
    expect(deviceCaps.shaderLanguage).toEqual(['glsl-es-300']);
    expect(deviceCaps.extensions).toEqual([]);
    expect(deriveFeatureLevel(deviceCaps)).toBe(1);
  });

  test('已实现 L1 profile 遇到不具备 L1 的平台能力时仍保守降级', () => {
    const platformCaps = probeWebGL2Capabilities(
      new FakeWebGL2Context({
        // 没有 EXT_color_buffer_float。
        parameters: { [MAX_SAMPLES]: 4, [MAX_DRAW_BUFFERS]: 4 },
      }),
    );
    const implementedL1 = makeCaps({
      floatRenderTarget: true,
      depthTextureSampling: true,
      msaa: 4,
      mrt: 4,
    });
    const deviceCaps = resolveWebGL2DeviceCapabilities(platformCaps, implementedL1);
    expect(deviceCaps.floatRenderTarget).toBe(false);
    expect(deviceCaps.msaa).toBe(4);
    expect(deviceCaps.mrt).toBe(4);
    expect(deriveFeatureLevel(deviceCaps)).toBe(0);
  });
});

describe('G2a Null limits 新字段与 sampler anisotropy', () => {
  test('NULL_GRAPHICS_LIMITS 补齐新字段（headless 夹具值，冻结）', () => {
    expect(NULL_GRAPHICS_LIMITS).toMatchObject({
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
    // 既有夹具值保持不变。
    expect(NULL_GRAPHICS_LIMITS.maxVertexBufferArrayStride).toBe(2048);
    expect(NULL_GRAPHICS_LIMITS.maxBindGroups).toBe(4);
    // 默认设备继承同一份夹具 limits。
    expect(new NullGraphicsDevice().limits).toMatchObject({ maxAnisotropy: 16 });
  });

  test('createSampler anisotropy 1 / 上限内接受；越界报 CAPABILITY_UNAVAILABLE（不静默 clamp）', () => {
    const device = new NullGraphicsDevice();
    expect(() => device.createSampler({})).not.toThrow();
    expect(() => device.createSampler({ anisotropy: 1 })).not.toThrow();
    expect(() => device.createSampler({ anisotropy: 2 })).not.toThrow();
    expect(() => device.createSampler({ anisotropy: 16 })).not.toThrow();

    const over = expectEngineError(
      () => device.createSampler({ anisotropy: 17 }),
      'CAPABILITY_UNAVAILABLE',
    );
    expect(over.details).toEqual({ requested: 17, maxAnisotropy: 16 });
    expect(over.message).toContain('17');

    // 既有非法值语义不变。
    expectEngineError(() => device.createSampler({ anisotropy: 0 }), 'INVALID_ARGUMENT');
    expectEngineError(() => device.createSampler({ anisotropy: 1.5 }), 'INVALID_ARGUMENT');
  });

  test('limits.maxAnisotropy 非有效正整数按不支持处理；anisotropy=1 仍可创建', () => {
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      const device = new NullGraphicsDevice({ limits: { maxAnisotropy: bad } });
      expect(() => device.createSampler({ anisotropy: 1 })).not.toThrow();
      const error = expectEngineError(
        () => device.createSampler({ anisotropy: 2 }),
        'CAPABILITY_UNAVAILABLE',
      );
      expect(error.details).toEqual({ requested: 2, maxAnisotropy: bad });
    }

    const capped = new NullGraphicsDevice({ limits: { maxAnisotropy: 4 } });
    expect(() => capped.createSampler({ anisotropy: 4 })).not.toThrow();
    expectEngineError(() => capped.createSampler({ anisotropy: 5 }), 'CAPABILITY_UNAVAILABLE');
  });
});

describe('G2a Null ShaderBindingMeta 纹理 kind 政策', () => {
  test('接受 naga 四种 kind，不按设备 Capability 做 createShader 结构校验之外的门控', () => {
    const device = new NullGraphicsDevice();
    const kinds: readonly ShaderTextureBindingKind[] = [
      'sampled-texture',
      'storage-texture',
      'depth-texture',
      'external-texture',
    ];
    for (const kind of kinds) {
      expect(() =>
        device.createShader({
          language: 'glsl-es-300',
          stage: 'fragment',
          code: 'void main() {}',
          bindings: {
            uniformBlocks: [],
            textures: [
              { kind, glslName: `tex_${kind.replace(/-/g, '_')}`, texture: { group: 0, binding: 0 } },
            ],
          },
        }),
      ).not.toThrow();
    }
  });

  test('未知 kind 在结构校验阶段报 INVALID_ARGUMENT', () => {
    const device = new NullGraphicsDevice();
    expectEngineError(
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
  });
});
