/**
 * ADR-0016 — 着色器句柄阶段化测试。
 *
 * 覆盖：
 * - `ShaderDesc.stage` 必填且合法；
 * - `ShaderDesc.bindings`（ShaderBindingMeta）结构校验（合法 / 非法）；
 * - `PipelineDesc.vertexShader` / `fragmentShader` 的句柄存在性、类型与阶段匹配；
 * - 旧 `PipelineDesc.shader` / 入口点字段已从公共类型移除（编译期守卫）。
 */

import { describe, expect, test } from 'bun:test';

import { EngineError } from '../packages/core/src/index';
import {
  NullGraphicsDevice,
  type PipelineDesc,
  type ShaderBindingMeta,
  type ShaderDesc,
  type ShaderHandle,
} from '../packages/graphics/src/index';

function expectEngineError(fn: () => unknown, code: EngineError['code']): EngineError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(EngineError);
    const engineError = error as EngineError;
    expect(engineError.code).toBe(code);
    return engineError;
  }
  throw new Error(`expected EngineError(${code}) to be thrown`);
}

function createShader(
  device: NullGraphicsDevice,
  stage: ShaderDesc['stage'],
  overrides: Partial<ShaderDesc> = {},
): ShaderHandle {
  return device.createShader({
    language: 'wgsl',
    stage,
    entryPoint: 'main',
    code: 'fn main() {}',
    ...overrides,
  });
}

describe('ADR-0016 — ShaderDesc.stage', () => {
  test('stage 必填且只能是 vertex / fragment / compute', () => {
    const device = new NullGraphicsDevice();

    expectEngineError(
      () =>
        device.createShader({
          language: 'wgsl',
          code: 'fn main() {}',
        } as unknown as ShaderDesc),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => createShader(device, 'geometry' as never),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        device.createShader({
          language: 'wgsl',
          stage: undefined as never,
          code: 'fn main() {}',
        }),
      'INVALID_ARGUMENT',
    );
    expect(device.getStats().resourcesCreated).toBe(0);

    expect(() => createShader(device, 'vertex')).not.toThrow();
    expect(() => createShader(device, 'fragment')).not.toThrow();
    // compute 是合法阶段，但默认 L0 设备无 compute 能力：必须如实拒绝（P2-3）。
    expectEngineError(() => createShader(device, 'compute'), 'CAPABILITY_UNAVAILABLE');
    expect(device.getStats().resourcesCreated).toBe(2);
  });

  test('语言能力、code 非空与 entryPoint 校验保持既有错误码', () => {
    const device = new NullGraphicsDevice({ capabilities: { shaderLanguage: ['wgsl'] } });

    expectEngineError(
      () =>
        device.createShader({
          language: 'glsl-es-300',
          stage: 'fragment',
          code: '#version 300 es',
        }),
      'CAPABILITY_UNAVAILABLE',
    );
    expectEngineError(
      () => device.createShader({ language: 'wgsl', stage: 'vertex', code: '   ' }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        device.createShader({
          language: 'wgsl',
          stage: 'vertex',
          code: 'fn main() {}',
          entryPoint: '',
        }),
      'INVALID_ARGUMENT',
    );
    expect(device.getStats().resourcesCreated).toBe(0);
  });
});

describe('ADR-0016 — ShaderDesc.bindings（ShaderBindingMeta）', () => {
  const validMeta: ShaderBindingMeta = {
    uniformBlocks: [
      { group: 0, binding: 0, name: 'globals', glslName: 'Globals_block_0Fragment' },
    ],
    textures: [
      {
        kind: 'sampled-texture',
        glslName: '_group_0_binding_1_fs',
        texture: { group: 0, binding: 1, name: 'albedo' },
        sampler: { group: 0, binding: 2, name: 'albedoSampler' },
      },
      {
        kind: 'sampled-texture',
        glslName: '_group_0_binding_3_fs',
        texture: { group: 0, binding: 3, name: 'normalMap' },
      },
    ],
  };

  test('合法 meta 被接受；bindings 可省略（WGSL 不要求）', () => {
    const device = new NullGraphicsDevice();

    expect(() =>
      device.createShader({
        language: 'glsl-es-300',
        stage: 'fragment',
        code: '#version 300 es\nprecision highp float;',
        bindings: validMeta,
      }),
    ).not.toThrow();

    // 空 meta 合法（该 stage 没有任何绑定）。
    expect(() =>
      device.createShader({
        language: 'glsl-es-300',
        stage: 'vertex',
        code: '#version 300 es\nprecision highp float;',
        bindings: { uniformBlocks: [], textures: [] },
      }),
    ).not.toThrow();

    // WGSL 不提供 meta 也合法，Null 不推断绑定（ADR-0016）。
    expect(() =>
      device.createShader({
        language: 'wgsl',
        stage: 'vertex',
        entryPoint: 'vs',
        code: '@vertex fn vs() -> @builtin(position) vec4<f32> { return vec4<f32>(0.0); }',
      }),
    ).not.toThrow();

    expect(device.getStats().resourcesCreated).toBe(3);
  });

  test('bindings 结构非法一律报 INVALID_ARGUMENT，失败不创建资源', () => {
    const device = new NullGraphicsDevice();
    const invalidMetas: readonly unknown[] = [
      null,
      'not-an-object',
      { uniformBlocks: 'not-an-array', textures: [] },
      { uniformBlocks: [], textures: 'not-an-array' },
      { uniformBlocks: [null], textures: [] },
      { uniformBlocks: [{ group: -1, binding: 0, glslName: 'X' }], textures: [] },
      { uniformBlocks: [{ group: 0, binding: -1, glslName: 'X' }], textures: [] },
      { uniformBlocks: [{ group: 0, binding: 1.5, glslName: 'X' }], textures: [] },
      { uniformBlocks: [{ group: 0, binding: 0, glslName: '' }], textures: [] },
      { uniformBlocks: [{ group: 0, binding: 0, name: '', glslName: 'X' }], textures: [] },
      { uniformBlocks: [], textures: [null] },
      {
        uniformBlocks: [],
        textures: [{ kind: 'storage-image', glslName: 'X', texture: { group: 0, binding: 0 } }],
      },
      {
        uniformBlocks: [],
        textures: [{ kind: 'sampled-texture', glslName: '', texture: { group: 0, binding: 0 } }],
      },
      {
        uniformBlocks: [],
        textures: [{ kind: 'sampled-texture', glslName: 'X' }],
      },
      {
        uniformBlocks: [],
        textures: [
          { kind: 'sampled-texture', glslName: 'X', texture: { group: -1, binding: 0 } },
        ],
      },
      {
        uniformBlocks: [],
        textures: [
          {
            kind: 'sampled-texture',
            glslName: 'X',
            texture: { group: 0, binding: 0 },
            sampler: { group: 0, binding: -1 },
          },
        ],
      },
      {
        uniformBlocks: [],
        textures: [
          {
            kind: 'sampled-texture',
            glslName: 'X',
            texture: { group: 0, binding: 0 },
            sampler: null,
          },
        ],
      },
    ];

    for (const meta of invalidMetas) {
      expectEngineError(
        () =>
          device.createShader({
            language: 'glsl-es-300',
            stage: 'fragment',
            code: '#version 300 es\nprecision highp float;',
            bindings: meta as ShaderBindingMeta,
          }),
        'INVALID_ARGUMENT',
      );
    }
    expect(device.getStats().resourcesCreated).toBe(0);
  });
});

describe('ADR-0016 — PipelineDesc.vertexShader / fragmentShader', () => {
  test('句柄缺失、类型错误、阶段不匹配都报错；合法管线可创建', () => {
    const device = new NullGraphicsDevice();
    const vertexShader = createShader(device, 'vertex');
    const fragmentShader = createShader(device, 'fragment');
    const buffer = device.createBuffer({ size: 16, usage: ['vertex'] });
    expect(device.getStats().resourcesCreated).toBe(3);

    // 阶段互换 / 同阶段复用。
    expectEngineError(
      () =>
        device.createRenderPipeline({
          vertexShader: fragmentShader,
          fragmentShader: vertexShader,
        }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        device.createRenderPipeline({
          vertexShader,
          fragmentShader: vertexShader,
        }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        device.createRenderPipeline({
          vertexShader: fragmentShader,
          fragmentShader,
        }),
      'INVALID_ARGUMENT',
    );

    // 句柄缺失。
    expectEngineError(
      () =>
        device.createRenderPipeline({
          fragmentShader,
        } as unknown as PipelineDesc),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        device.createRenderPipeline({
          vertexShader,
        } as unknown as PipelineDesc),
      'INVALID_ARGUMENT',
    );

    // 句柄类型错误（BufferHandle 不是 shader）。
    expectEngineError(
      () =>
        device.createRenderPipeline({
          vertexShader: buffer as unknown as ShaderHandle,
          fragmentShader,
        }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        device.createRenderPipeline({
          vertexShader,
          fragmentShader: buffer as unknown as ShaderHandle,
        }),
      'INVALID_ARGUMENT',
    );

    // 不存在的句柄按资源句柄约定报 NOT_FOUND。
    expectEngineError(
      () =>
        device.createRenderPipeline({
          vertexShader: 999999 as ShaderHandle,
          fragmentShader,
        }),
      'NOT_FOUND',
    );

    // 全部失败调用不产生 pipeline 资源。
    expect(device.getStats().resourcesCreated).toBe(3);

    expect(() =>
      device.createRenderPipeline({ vertexShader, fragmentShader }),
    ).not.toThrow();
    expect(device.getStats().resourcesCreated).toBe(4);
  });

  test('旧 API 形状（shader / 入口点在 PipelineDesc、stage 在 ShaderDesc 缺失）在类型上被移除', () => {
    const device = new NullGraphicsDevice();
    const vertexShader = createShader(device, 'vertex');

    // @ts-expect-error ADR-0016: PipelineDesc 不再接受 `shader` 字段
    const oldPipeline: PipelineDesc = { shader: vertexShader };

    // @ts-expect-error ADR-0016: ShaderDesc.stage 必填
    const missingStage: ShaderDesc = { language: 'wgsl', code: 'fn main() {}' };

    expect(oldPipeline).toBeDefined();
    expect(missingStage).toBeDefined();
  });
});

describe('着色器管线契约（WebGL2 前置收口）', () => {
  const emptyBindings: ShaderBindingMeta = { uniformBlocks: [], textures: [] };

  test('glsl-es-300 缺 bindings 报 INVALID_ARGUMENT；空 meta 合法；WGSL 可省略或提供 bindings', () => {
    const device = new NullGraphicsDevice();

    expectEngineError(
      () =>
        device.createShader({
          language: 'glsl-es-300',
          stage: 'fragment',
          code: '#version 300 es\nprecision highp float;',
        }),
      'INVALID_ARGUMENT',
    );
    // 空 meta 表示该 stage 没有任何绑定，是合法约定。
    expect(() =>
      device.createShader({
        language: 'glsl-es-300',
        stage: 'fragment',
        entryPoint: 'fs_main',
        code: '#version 300 es\nprecision highp float;',
        bindings: emptyBindings,
      }),
    ).not.toThrow();
    // WGSL 不要求 bindings，但必须显式 entryPoint。
    expect(() =>
      device.createShader({
        language: 'wgsl',
        stage: 'vertex',
        entryPoint: 'vs',
        code: '@vertex fn vs() -> @builtin(position) vec4<f32> { return vec4<f32>(0.0); }',
      }),
    ).not.toThrow();
    // WGSL 上的 bindings 允许（忽略/保存结构校验），不报错。
    expect(() =>
      device.createShader({
        language: 'wgsl',
        stage: 'fragment',
        entryPoint: 'fs',
        code: '@fragment fn fs() -> @location(0) vec4<f32> { return vec4<f32>(1.0); }',
        bindings: emptyBindings,
      }),
    ).not.toThrow();
    expect(device.getStats().resourcesCreated).toBe(3);
  });

  test('WGSL 必须显式非空 entryPoint；GLSL entryPoint 可省略', () => {
    const device = new NullGraphicsDevice();

    expectEngineError(
      () =>
        device.createShader({
          language: 'wgsl',
          stage: 'vertex',
          code: 'fn main() {}',
        }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        device.createShader({
          language: 'wgsl',
          stage: 'vertex',
          entryPoint: '   ',
          code: 'fn main() {}',
        }),
      'INVALID_ARGUMENT',
    );
    // GLSL 省略 entryPoint 合法（整段 stage 编译，不选入口），但必须带 bindings。
    expect(() =>
      device.createShader({
        language: 'glsl-es-300',
        stage: 'vertex',
        code: '#version 300 es\nprecision highp float;',
        bindings: emptyBindings,
      }),
    ).not.toThrow();
    expect(device.getStats().resourcesCreated).toBe(1);
  });

  test('compute shader 创建按 caps.compute 门控（不伪造能力）', () => {
    const l0 = new NullGraphicsDevice();
    expect(l0.caps.compute).toBe(false);
    expectEngineError(
      () =>
        l0.createShader({
          language: 'wgsl',
          stage: 'compute',
          entryPoint: 'main',
          code: '@compute @workgroup_size(1) fn main() {}',
        }),
      'CAPABILITY_UNAVAILABLE',
    );
    expect(l0.getStats().resourcesCreated).toBe(0);

    const withCompute = new NullGraphicsDevice({ capabilities: { compute: true } });
    expect(withCompute.caps.compute).toBe(true);
    expect(() =>
      withCompute.createShader({
        language: 'wgsl',
        stage: 'compute',
        entryPoint: 'main',
        code: '@compute @workgroup_size(1) fn main() {}',
      }),
    ).not.toThrow();
    expect(withCompute.getStats().resourcesCreated).toBe(1);
  });

  test('createRenderPipeline 两阶段语言必须一致（WGSL 与 GLSL 不得混用）', () => {
    const device = new NullGraphicsDevice();
    const wgslVertex = createShader(device, 'vertex');
    const wgslFragment = createShader(device, 'fragment');
    const glslVertex = device.createShader({
      language: 'glsl-es-300',
      stage: 'vertex',
      code: '#version 300 es\nprecision highp float;',
      bindings: emptyBindings,
    });
    const glslFragment = device.createShader({
      language: 'glsl-es-300',
      stage: 'fragment',
      code: '#version 300 es\nprecision highp float;',
      bindings: emptyBindings,
    });

    expectEngineError(
      () => device.createRenderPipeline({ vertexShader: wgslVertex, fragmentShader: glslFragment }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => device.createRenderPipeline({ vertexShader: glslVertex, fragmentShader: wgslFragment }),
      'INVALID_ARGUMENT',
    );
    expect(() =>
      device.createRenderPipeline({ vertexShader: wgslVertex, fragmentShader: wgslFragment }),
    ).not.toThrow();
    expect(() =>
      device.createRenderPipeline({ vertexShader: glslVertex, fragmentShader: glslFragment }),
    ).not.toThrow();
  });
});
