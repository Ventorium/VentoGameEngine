/**
 * 第四轮独立验收 — WebGL2 前置 API 收口切片（只新增测试，不改生产代码/既有测试）。
 *
 * 只通过公共入口 `packages/graphics/src/index` 驱动：
 * - Null 设备 + 阶段化 WGSL/GLSL shader + 顶点布局 + buffer / writeTexture +
 *   BindGroup（含 RenderTarget.colorTexture）+ pipeline 的合法帧 submit→present、
 *   abortFrame 丢弃帧、统计与显式释放；
 * - 目标颜色纹理的所有权：不能单独 destroy，销毁目标后句柄失效，且不计入 resourcesLive；
 * - RenderGraph 多 Pass 通过 `inputs[0].colorTexture` 绑定输入纹理；
 * - 两阶段语言一致性、GLSL 缺 binding meta、WGSL 缺 entryPoint、compute 门控；
 * - 顶点 4 字节对齐 / limits / setVertexBuffer offset 对齐；
 * - 非索引 / 索引 draw 容量边界与“不读回索引值”的已知限制；
 * - resize 后 colorTexture 句柄稳定、元数据更新，TransientTargetPool 与 destroyed 的联动。
 */

import { describe, expect, test } from 'bun:test';

import { EngineError } from '../packages/core/src/index';
import {
  NullGraphicsDevice,
  RenderGraph,
  TransientTargetPool,
  type BindGroupHandle,
  type BindGroupLayoutHandle,
  type PipelineHandle,
  type RenderPass,
  type ResourceHandle,
  type ShaderBindingMeta,
  type ShaderHandle,
  type TextureHandle,
  type VertexBufferLayout,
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

const EMPTY_BINDINGS: ShaderBindingMeta = { uniformBlocks: [], textures: [] };

function createWgslShaders(device: NullGraphicsDevice): {
  readonly vertexShader: ShaderHandle;
  readonly fragmentShader: ShaderHandle;
} {
  return {
    vertexShader: device.createShader({
      language: 'wgsl',
      stage: 'vertex',
      entryPoint: 'vs_main',
      code: '@vertex fn vs_main(@location(0) pos: vec4<f32>) -> @builtin(position) vec4<f32> { return pos; }',
    }),
    fragmentShader: device.createShader({
      language: 'wgsl',
      stage: 'fragment',
      entryPoint: 'fs_main',
      code: '@fragment fn fs_main() -> @location(0) vec4<f32> { return vec4<f32>(1.0); }',
    }),
  };
}

function createWgslPipeline(
  device: NullGraphicsDevice,
  vertexBuffers?: readonly VertexBufferLayout[],
  bindGroupLayouts?: readonly BindGroupLayoutHandle[],
): PipelineHandle {
  const shaders = createWgslShaders(device);
  return device.createRenderPipeline({
    vertexShader: shaders.vertexShader,
    fragmentShader: shaders.fragmentShader,
    ...(vertexBuffers === undefined ? {} : { vertexBuffers }),
    ...(bindGroupLayouts === undefined ? {} : { bindGroupLayouts }),
  });
}

const VERTEX_LAYOUT_STRIDE_8: VertexBufferLayout = {
  slot: 0,
  arrayStride: 8,
  attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x2' }],
};

describe('第四轮验收 — 端到端：WGSL/GLSL 阶段化管线 + colorTexture + submit/present/abort', () => {
  test('合法帧与 abort 帧、目标颜色纹理所有权、显式释放（公共入口）', () => {
    const device = new NullGraphicsDevice();
    const screen = device.getScreenRenderTarget();
    expect(screen.colorTexture).toBeNull();

    const sceneTarget = device.createRenderTarget({
      width: 8,
      height: 8,
      colorFormat: 'RGBA8',
    });
    const colorTexture = sceneTarget.colorTexture;
    if (colorTexture === null) throw new Error('离屏单采样目标必须拥有 colorTexture');
    // 目标自有颜色纹理不进入显式资源统计。
    expect(device.getStats()).toMatchObject({
      resourcesCreated: 0,
      resourcesLive: 0,
      renderTargetsLive: 2,
    });

    const layout = device.createBindGroupLayout({
      label: 'round4-layout',
      entries: [
        { binding: 0, visibility: ['vertex', 'fragment'], kind: 'uniform-buffer' },
        { binding: 1, visibility: ['fragment'], kind: 'texture' },
        { binding: 2, visibility: ['fragment'], kind: 'sampler' },
      ],
    });
    const uniformBuffer = device.createBuffer({ size: 64, usage: ['uniform'] });
    device.writeBuffer(uniformBuffer, new Float32Array(16));
    const vertexBuffer = device.createBuffer({ size: 96, usage: ['vertex'] });
    device.writeBuffer(vertexBuffer, new Float32Array(24));
    const sampler = device.createSampler({});

    // writeTexture 的宿主上传目标直接使用 RenderTarget.colorTexture。
    device.writeTexture(colorTexture, new Uint8Array(8 * 8 * 4));

    const wgsl = createWgslShaders(device);
    const glslVertexShader = device.createShader({
      label: 'round4-glsl-vs',
      language: 'glsl-es-300',
      stage: 'vertex',
      code: '#version 300 es\nprecision highp float;',
      bindings: {
        uniformBlocks: [
          { group: 0, binding: 0, name: 'Frame', glslName: 'Frame_block_0Vertex' },
        ],
        textures: [],
      },
    });
    const glslFragmentShader = device.createShader({
      label: 'round4-glsl-fs',
      language: 'glsl-es-300',
      stage: 'fragment',
      code: '#version 300 es\nprecision highp float;',
      bindings: {
        uniformBlocks: [
          { group: 0, binding: 0, name: 'Frame', glslName: 'Frame_block_0Fragment' },
        ],
        textures: [
          {
            kind: 'sampled-texture',
            glslName: '_group_0_binding_1_fs',
            texture: { group: 0, binding: 1, name: 'sceneColor' },
            sampler: { group: 0, binding: 2, name: 'sceneSampler' },
          },
        ],
      },
    });

    const vertexBuffers: readonly VertexBufferLayout[] = [
      {
        slot: 0,
        arrayStride: 16,
        attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x4' }],
      },
    ];
    const wgslPipeline = device.createRenderPipeline({
      label: 'round4-wgsl',
      vertexShader: wgsl.vertexShader,
      fragmentShader: wgsl.fragmentShader,
      bindGroupLayouts: [layout],
      vertexBuffers,
    });
    const glslPipeline = device.createRenderPipeline({
      label: 'round4-glsl',
      vertexShader: glslVertexShader,
      fragmentShader: glslFragmentShader,
      bindGroupLayouts: [layout],
      vertexBuffers,
    });

    const bindGroup = device.createBindGroup({
      label: 'round4-bind-group',
      layout,
      entries: [
        { binding: 0, buffer: uniformBuffer, offsetBytes: 0, sizeBytes: 16 },
        { binding: 1, texture: colorTexture },
        { binding: 2, sampler },
      ],
    });

    // 11 个显式资源：layout / buffer×2 / sampler / shader×4 / pipeline×2 / bind group。
    expect(device.getStats()).toMatchObject({
      resourcesCreated: 11,
      resourcesDestroyed: 0,
      resourcesLive: 11,
      renderTargetsLive: 2,
    });

    // 第 1 帧：离屏 Pass 用 WGSL 管线，屏幕 Pass 用 GLSL 管线；两 Pass 共享含 colorTexture 的 BindGroup。
    const frame = device.beginFrame();
    const scenePass = frame.beginPass({
      label: 'scene',
      targets: [sceneTarget.id],
      clearColor: [0.1, 0.2, 0.3, 1],
    });
    scenePass.setPipeline(wgslPipeline);
    scenePass.setBindGroup(0, bindGroup);
    scenePass.setVertexBuffer(0, vertexBuffer);
    scenePass.draw(3);
    frame.endPass();

    const presentPass = frame.beginPass({ label: 'present', targets: [screen.id] });
    presentPass.setPipeline(glslPipeline);
    presentPass.setBindGroup(0, bindGroup);
    presentPass.setVertexBuffer(0, vertexBuffer, 16);
    presentPass.draw(3);
    frame.endPass();

    device.submit(frame);
    device.present();
    expect(device.getStats()).toMatchObject({
      framesStarted: 1,
      framesSubmitted: 1,
      framesPresented: 1,
      framesAborted: 0,
      passesExecuted: 2,
      drawCalls: 2,
      vertices: 6,
      instances: 2,
    });

    // 第 2 帧：完整发出命令后 abort，不提交、不呈现、不计入绘制统计。
    const abortedFrame = device.beginFrame();
    const abortedPass = abortedFrame.beginPass({ targets: [screen.id] });
    abortedPass.setPipeline(wgslPipeline);
    abortedPass.setBindGroup(0, bindGroup);
    abortedPass.setVertexBuffer(0, vertexBuffer);
    abortedPass.draw(3);
    abortedFrame.endPass();
    device.abortFrame(abortedFrame);
    expect(device.getStats()).toMatchObject({
      framesStarted: 2,
      framesSubmitted: 1,
      framesPresented: 1,
      framesAborted: 1,
      passesExecuted: 2,
      drawCalls: 2,
      vertices: 6,
      instances: 2,
    });
    expectEngineError(() => device.submit(abortedFrame), 'INVALID_STATE');
    expectEngineError(() => device.abortFrame(abortedFrame), 'INVALID_STATE');

    // 目标颜色纹理不能单独 destroy；失败不破坏附件，也不改变任何资源统计。
    const beforeOwnership = device.getStats();
    const destroyError = expectEngineError(
      () => device.destroy(colorTexture as unknown as ResourceHandle),
      'INVALID_ARGUMENT',
    );
    expect(destroyError.hint).toContain('RenderTarget');
    expect(sceneTarget.destroyed).toBe(false);
    expect(() => device.writeTexture(colorTexture, new Uint8Array(256))).not.toThrow();
    expect(device.getStats()).toMatchObject({
      resourcesCreated: beforeOwnership.resourcesCreated,
      resourcesDestroyed: beforeOwnership.resourcesDestroyed,
      resourcesLive: beforeOwnership.resourcesLive,
    });

    // 销毁所属目标：句柄失效，createBindGroup / writeTexture 报 NOT_FOUND；
    // 目标自有纹理从未计入显式资源统计。
    sceneTarget.destroy();
    expect(sceneTarget.destroyed).toBe(true);
    expectEngineError(
      () => device.writeTexture(colorTexture, new Uint8Array(256)),
      'NOT_FOUND',
    );
    expectEngineError(
      () =>
        device.createBindGroup({
          layout,
          entries: [
            { binding: 0, buffer: uniformBuffer, offsetBytes: 0, sizeBytes: 16 },
            { binding: 1, texture: colorTexture },
            { binding: 2, sampler },
          ],
        }),
      'NOT_FOUND',
    );
    expect(device.getStats()).toMatchObject({
      resourcesCreated: beforeOwnership.resourcesCreated,
      resourcesDestroyed: beforeOwnership.resourcesDestroyed,
      resourcesLive: beforeOwnership.resourcesLive,
      renderTargetsLive: beforeOwnership.renderTargetsLive - 1,
    });

    // 显式释放全部显式资源（不依赖 GC）。
    const handles: readonly ResourceHandle[] = [
      wgslPipeline,
      glslPipeline,
      bindGroup,
      layout,
      uniformBuffer,
      vertexBuffer,
      sampler,
      wgsl.vertexShader,
      wgsl.fragmentShader,
      glslVertexShader,
      glslFragmentShader,
    ];
    for (const handle of handles) device.destroy(handle);
    expect(device.getStats()).toMatchObject({
      resourcesCreated: 11,
      resourcesDestroyed: 11,
      resourcesLive: 0,
    });

    screen.destroy();
    expect(device.getStats()).toMatchObject({
      renderTargetsLive: 0,
      renderTargetBytes: 0,
    });
  });

  test('屏幕目标与 MSAA 目标的 colorTexture 均为 null（不漏出伪造句柄）', () => {
    const device = new NullGraphicsDevice({ capabilities: { msaa: 4 } });
    expect(device.getScreenRenderTarget().colorTexture).toBeNull();

    for (const sampleCount of [2, 4] as const) {
      const target = device.createRenderTarget({
        width: 4,
        height: 4,
        colorFormat: 'RGBA8',
        sampleCount,
      });
      expect(target.colorTexture).toBeNull();
      expect(target.sampleCount).toBe(sampleCount);
    }

    const sample1 = device.createRenderTarget({
      width: 4,
      height: 4,
      colorFormat: 'RGBA8',
      sampleCount: 1,
    });
    expect(sample1.colorTexture).not.toBeNull();
  });
});

describe('第四轮验收 — RenderGraph 多 Pass 通过 input.colorTexture 采样', () => {
  test('Pass B 在测试内从 inputs[0].colorTexture 创建 BindGroup 并绑定采样', () => {
    const device = new NullGraphicsDevice();
    const sceneTarget = device.createRenderTarget({
      width: 4,
      height: 4,
      colorFormat: 'RGBA8',
    });
    const screen = device.getScreenRenderTarget();
    const layout = device.createBindGroupLayout({
      entries: [{ binding: 0, visibility: ['fragment'], kind: 'texture' }],
    });
    const shaders = createWgslShaders(device);
    const plainPipeline = device.createRenderPipeline({
      vertexShader: shaders.vertexShader,
      fragmentShader: shaders.fragmentShader,
    });
    const sampledPipeline = device.createRenderPipeline({
      vertexShader: shaders.vertexShader,
      fragmentShader: shaders.fragmentShader,
      bindGroupLayouts: [layout],
    });

    const createdGroups: BindGroupHandle[] = [];
    let observedTexture: TextureHandle | null = null;

    const scenePass: RenderPass = {
      name: 'round4-scene',
      target: sceneTarget,
      inputs: [],
      execute: (context) => {
        context.passEncoder.setPipeline(plainPipeline);
        context.passEncoder.draw(3);
      },
    };
    const postPass: RenderPass = {
      name: 'round4-post',
      target: screen,
      inputs: [sceneTarget],
      execute: (context) => {
        const input = context.inputs[0];
        if (input === undefined) throw new Error('inputs 应包含 sceneTarget');
        expect(input).toBe(sceneTarget);
        const texture = input.colorTexture;
        if (texture === null) throw new Error('离屏输入必须有 colorTexture');
        observedTexture = texture;
        expect(sceneTarget.colorTexture).toBe(texture);
        const group = device.createBindGroup({
          layout,
          entries: [{ binding: 0, texture }],
        });
        createdGroups.push(group);
        context.passEncoder.setPipeline(sampledPipeline);
        context.passEncoder.setBindGroup(0, group);
        context.passEncoder.draw(3);
      },
    };

    // Pass B 先声明、Pass A 后声明，依赖排序应得到 scene → post。
    const report = new RenderGraph()
      .addPass(postPass)
      .addPass(scenePass)
      .execute(device);
    expect(report.executed).toEqual(['round4-scene', 'round4-post']);
    expect(observedTexture as TextureHandle | null).toBe(sceneTarget.colorTexture);
    expect(device.getStats()).toMatchObject({
      framesSubmitted: 1,
      framesPresented: 1,
      passesExecuted: 2,
      drawCalls: 2,
    });

    for (const group of createdGroups) device.destroy(group);
    device.destroy(sampledPipeline);
    device.destroy(plainPipeline);
    device.destroy(layout);
    device.destroy(shaders.vertexShader);
    device.destroy(shaders.fragmentShader);
    sceneTarget.destroy();
    screen.destroy();
  });
});

describe('第四轮验收 — 着色器契约：语言一致 / entryPoint / binding meta / compute 门控', () => {
  test('WGSL 与 GLSL 不得混用；stage 不匹配也拒绝，失败不产生管线资源', () => {
    const device = new NullGraphicsDevice();
    const wgsl = createWgslShaders(device);
    const glslVertex = device.createShader({
      language: 'glsl-es-300',
      stage: 'vertex',
      code: '#version 300 es\nprecision highp float;',
      bindings: EMPTY_BINDINGS,
    });
    const glslFragment = device.createShader({
      language: 'glsl-es-300',
      stage: 'fragment',
      code: '#version 300 es\nprecision highp float;',
      bindings: EMPTY_BINDINGS,
    });
    const before = device.getStats();

    expectEngineError(
      () =>
        device.createRenderPipeline({
          vertexShader: wgsl.vertexShader,
          fragmentShader: glslFragment,
        }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        device.createRenderPipeline({
          vertexShader: glslVertex,
          fragmentShader: wgsl.fragmentShader,
        }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        device.createRenderPipeline({
          vertexShader: wgsl.vertexShader,
          fragmentShader: wgsl.vertexShader,
        }),
      'INVALID_ARGUMENT',
    );
    expect(device.getStats().resourcesCreated).toBe(before.resourcesCreated);
  });

  test('GLSL 必须提供 bindings（空 meta 合法）；WGSL 必须提供非空 entryPoint', () => {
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
    expect(() =>
      device.createShader({
        language: 'glsl-es-300',
        stage: 'fragment',
        code: '#version 300 es\nprecision highp float;',
        bindings: EMPTY_BINDINGS,
      }),
    ).not.toThrow();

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
          entryPoint: '',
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
    expect(() =>
      device.createShader({
        language: 'wgsl',
        stage: 'vertex',
        entryPoint: 'vs_main',
        code: 'fn vs_main() {}',
      }),
    ).not.toThrow();
    // GLSL 省略 entryPoint 合法（整段 stage 编译）。
    expect(() =>
      device.createShader({
        language: 'glsl-es-300',
        stage: 'vertex',
        code: '#version 300 es\nprecision highp float;',
        bindings: EMPTY_BINDINGS,
      }),
    ).not.toThrow();
  });

  test('compute shader 按 caps.compute 门控：L0 拒绝且不伪造，具备能力才允许创建', () => {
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

    const computeDevice = new NullGraphicsDevice({ capabilities: { compute: true } });
    expect(computeDevice.caps.compute).toBe(true);
    expect(() =>
      computeDevice.createShader({
        language: 'wgsl',
        stage: 'compute',
        entryPoint: 'main',
        code: '@compute @workgroup_size(1) fn main() {}',
      }),
    ).not.toThrow();
    expect(computeDevice.getStats().resourcesCreated).toBe(1);
  });
});

describe('第四轮验收 — 顶点布局对齐 / limits / setVertexBuffer offset', () => {
  test('arrayStride / offset 4 字节对齐、stride 上限、shaderLocation 上限与属性越界都报 INVALID_ARGUMENT', () => {
    const device = new NullGraphicsDevice();
    const shaders = createWgslShaders(device);
    const before = device.getStats();

    const invalidLayouts: readonly (readonly unknown[])[] = [
      // arrayStride 未 4 字节对齐。
      [
        {
          slot: 0,
          arrayStride: 6,
          attributes: [{ shaderLocation: 0, offset: 0, format: 'float32' }],
        },
      ],
      // arrayStride 超过 maxVertexBufferArrayStride。
      [{ slot: 0, arrayStride: 2052, attributes: [] }],
      // attribute offset 未 4 字节对齐。
      [
        {
          slot: 0,
          arrayStride: 8,
          attributes: [{ shaderLocation: 0, offset: 2, format: 'float32' }],
        },
      ],
      // shaderLocation 达到 maxVertexAttributes（越界）。
      [
        {
          slot: 0,
          arrayStride: 8,
          attributes: [
            { shaderLocation: device.limits.maxVertexAttributes, offset: 0, format: 'float32' },
          ],
        },
      ],
      // offset + format 字节数超过 arrayStride。
      [
        {
          slot: 0,
          arrayStride: 16,
          attributes: [{ shaderLocation: 0, offset: 12, format: 'float32x2' }],
        },
      ],
      // 跨顶点缓冲的 shaderLocation 重复。
      [
        {
          slot: 0,
          arrayStride: 8,
          attributes: [{ shaderLocation: 0, offset: 0, format: 'float32' }],
        },
        {
          slot: 1,
          arrayStride: 8,
          attributes: [{ shaderLocation: 0, offset: 0, format: 'float32' }],
        },
      ],
    ];

    for (const layouts of invalidLayouts) {
      expectEngineError(
        () =>
          device.createRenderPipeline({
            vertexShader: shaders.vertexShader,
            fragmentShader: shaders.fragmentShader,
            vertexBuffers: layouts as readonly VertexBufferLayout[],
          }),
        'INVALID_ARGUMENT',
      );
    }
    expect(device.getStats().resourcesCreated).toBe(before.resourcesCreated);
  });

  test('limits.maxVertexAttributes / maxVertexBufferArrayStride 边界：恰好等于上限可用，越界拒绝', () => {
    const device = new NullGraphicsDevice({
      limits: { maxVertexAttributes: 1, maxVertexBufferArrayStride: 8 },
    });
    const shaders = createWgslShaders(device);
    expect(device.limits.maxVertexAttributes).toBe(1);
    expect(device.limits.maxVertexBufferArrayStride).toBe(8);

    expect(() =>
      device.createRenderPipeline({
        vertexShader: shaders.vertexShader,
        fragmentShader: shaders.fragmentShader,
        vertexBuffers: [VERTEX_LAYOUT_STRIDE_8],
      }),
    ).not.toThrow();

    // 上例 stride=8 合法；改用 12 触发 stride 上限。
    const before = device.getStats();
    expectEngineError(
      () =>
        device.createRenderPipeline({
          vertexShader: shaders.vertexShader,
          fragmentShader: shaders.fragmentShader,
          vertexBuffers: [
            {
              slot: 0,
              arrayStride: 12,
              attributes: [{ shaderLocation: 0, offset: 0, format: 'float32' }],
            },
          ],
        }),
      'INVALID_ARGUMENT',
    );
    // shaderLocation=1 也超过 maxVertexAttributes=1。
    expectEngineError(
      () =>
        device.createRenderPipeline({
          vertexShader: shaders.vertexShader,
          fragmentShader: shaders.fragmentShader,
          vertexBuffers: [
            {
              slot: 0,
              arrayStride: 8,
              attributes: [{ shaderLocation: 1, offset: 0, format: 'float32' }],
            },
          ],
        }),
      'INVALID_ARGUMENT',
    );
    expect(device.getStats().resourcesCreated).toBe(before.resourcesCreated);
  });

  test('setVertexBuffer offset 必须 4 字节对齐；失败不标记 / 不覆盖槽位', () => {
    const device = new NullGraphicsDevice();
    const pipeline = createWgslPipeline(device, [
      {
        slot: 0,
        arrayStride: 8,
        attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x2' }],
      },
    ]);
    const vertexBuffer = device.createBuffer({ size: 32, usage: ['vertex'] });

    const frame = device.beginFrame();
    const pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
    pass.setPipeline(pipeline);

    expectEngineError(() => pass.setVertexBuffer(0, vertexBuffer, 2), 'INVALID_ARGUMENT');
    expectEngineError(() => pass.draw(1), 'INVALID_STATE');

    pass.setVertexBuffer(0, vertexBuffer, 0);
    expect(() => pass.draw(3)).not.toThrow();
    expectEngineError(() => pass.setVertexBuffer(0, vertexBuffer, 6), 'INVALID_ARGUMENT');
    // 失败的对齐设置不应覆盖原来的 offset=0 绑定。
    expect(() => pass.draw(3)).not.toThrow();

    pass.setVertexBuffer(0, vertexBuffer, 8);
    expect(() => pass.draw(2)).not.toThrow();

    frame.endPass();
    device.submit(frame);
    device.present();
    expect(device.getStats()).toMatchObject({ drawCalls: 3 });
  });
});

describe('第四轮验收 — draw 容量边界与索引值不可读的已知限制', () => {
  test('非索引 draw 校验 stride / firstVertex / firstInstance 容量；索引 draw 必须 setIndexBuffer 并校验索引缓冲', () => {
    const device = new NullGraphicsDevice();
    const shaders = createWgslShaders(device);
    const vertexPipeline = device.createRenderPipeline({
      vertexShader: shaders.vertexShader,
      fragmentShader: shaders.fragmentShader,
      vertexBuffers: [
        {
          slot: 0,
          arrayStride: 8,
          attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x2' }],
        },
      ],
    });
    const instancePipeline = device.createRenderPipeline({
      vertexShader: shaders.vertexShader,
      fragmentShader: shaders.fragmentShader,
      vertexBuffers: [
        {
          slot: 0,
          arrayStride: 16,
          stepMode: 'instance',
          attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x4' }],
        },
      ],
    });
    const vertexBuffer = device.createBuffer({ size: 16, usage: ['vertex'] });
    const instanceBuffer = device.createBuffer({ size: 32, usage: ['vertex'] });
    const indexBuffer = device.createBuffer({ size: 12, usage: ['index'] });

    const frame = device.beginFrame();
    const pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });

    pass.setPipeline(vertexPipeline);
    pass.setVertexBuffer(0, vertexBuffer);
    // 2 顶点 × 8 = 16，刚好；3 顶点越界；firstVertex 1 + 2 顶点越界。
    expect(() => pass.draw(2)).not.toThrow();
    expectEngineError(() => pass.draw(3), 'INVALID_ARGUMENT');
    expectEngineError(() => pass.draw(2, 1, 1), 'INVALID_ARGUMENT');
    expect(() => pass.draw(1, 1, 1)).not.toThrow();

    pass.setPipeline(instancePipeline);
    pass.setVertexBuffer(0, instanceBuffer);
    // 实例布局只按实例数校验，不按 vertexCount 放大。
    expect(() => pass.draw(3, 2)).not.toThrow();
    expectEngineError(() => pass.draw(3, 3), 'INVALID_ARGUMENT');
    expect(() => pass.draw(3, 1, 0, 1)).not.toThrow();
    expectEngineError(() => pass.draw(3, 2, 0, 1), 'INVALID_ARGUMENT');

    pass.setPipeline(vertexPipeline);
    pass.setVertexBuffer(0, vertexBuffer);
    // 未 setIndexBuffer 前不能 drawIndexed。
    expectEngineError(() => pass.drawIndexed(1), 'INVALID_STATE');
    pass.setIndexBuffer(indexBuffer, 'uint16');
    expect(() => pass.drawIndexed(6)).not.toThrow();
    expectEngineError(() => pass.drawIndexed(7), 'INVALID_ARGUMENT');
    pass.setIndexBuffer(indexBuffer, 'uint32');
    expect(() => pass.drawIndexed(3)).not.toThrow();
    expectEngineError(() => pass.drawIndexed(4), 'INVALID_ARGUMENT');
    pass.setIndexBuffer(indexBuffer, 'uint16', 4);
    expect(() => pass.drawIndexed(4)).not.toThrow();
    expectEngineError(() => pass.drawIndexed(5), 'INVALID_ARGUMENT');

    frame.endPass();
    device.submit(frame);
    device.present();
    // 成功的 7 次 draw 才计入统计。
    expect(device.getStats()).toMatchObject({
      drawCalls: 7,
      vertices: 2 + 1 + 6 + 3 + 6 + 3 + 4,
      instances: 1 + 1 + 2 + 1 + 1 + 1 + 1,
    });
  });

  test('已知限制：Null 不读回索引值，索引指向越界顶点不会被检测（不得宣称已校验）', () => {
    const device = new NullGraphicsDevice();
    const pipeline = createWgslPipeline(device, [
      {
        slot: 0,
        arrayStride: 16,
        attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x4' }],
      },
    ]);
    // 只有 1 个顶点（16 字节），索引内容指向顶点 1（需要 16..32 字节）。
    const vertexBuffer = device.createBuffer({ size: 16, usage: ['vertex'] });
    const indexBuffer = device.createBuffer({ size: 4, usage: ['index'] });
    device.writeBuffer(indexBuffer, new Uint16Array([1, 0]));

    const frame = device.beginFrame();
    const pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
    pass.setPipeline(pipeline);
    pass.setVertexBuffer(0, vertexBuffer);
    pass.setIndexBuffer(indexBuffer, 'uint16');
    // 索引缓冲容量足够，baseVertex=0 的最小顶点可容纳；索引值引用的越界顶点
    // 不在 Null 的校验能力内（已知限制），因此这里不会抛错。
    expect(() => pass.drawIndexed(2)).not.toThrow();
    frame.endPass();
    device.submit(frame);
    device.present();
    expect(device.getStats()).toMatchObject({ drawCalls: 1 });
  });
});

describe('第四轮验收 — colorTexture resize / TransientTargetPool 联动', () => {
  test('resize 后句柄稳定、writeTexture 尺寸元数据更新、资源统计不变', () => {
    const device = new NullGraphicsDevice();
    const target = device.createRenderTarget({
      width: 4,
      height: 4,
      colorFormat: 'RGBA8',
    });
    const colorTexture = target.colorTexture;
    if (colorTexture === null) throw new Error('离屏单采样目标必须有 colorTexture');
    device.writeTexture(colorTexture, new Uint8Array(64));

    const layout = device.createBindGroupLayout({
      entries: [{ binding: 0, visibility: ['fragment'], kind: 'texture' }],
    });
    const bindGroup = device.createBindGroup({
      layout,
      entries: [{ binding: 0, texture: colorTexture }],
    });
    const before = device.getStats();

    target.resize(8, 8);
    expect(target.width).toBe(8);
    expect(target.height).toBe(8);
    expect(target.colorTexture).toBe(colorTexture);
    expect(target.estimatedBytes).toBe(8 * 8 * 4);
    expect(device.getStats()).toMatchObject({
      resourcesCreated: before.resourcesCreated,
      resourcesDestroyed: before.resourcesDestroyed,
      resourcesLive: before.resourcesLive,
      renderTargetsLive: before.renderTargetsLive,
    });

    // 旧尺寸数据不足，新的 8×8 数据可写入。
    expectEngineError(
      () => device.writeTexture(colorTexture, new Uint8Array(64)),
      'INVALID_ARGUMENT',
    );
    expect(() => device.writeTexture(colorTexture, new Uint8Array(256))).not.toThrow();

    // resize 前创建的 BindGroup 仍持有稳定句柄，可继续创建同句柄的 BindGroup。
    const secondGroup = device.createBindGroup({
      layout,
      entries: [{ binding: 0, texture: colorTexture }],
    });
    device.destroy(secondGroup);
    device.destroy(bindGroup);
    device.destroy(layout);
    target.destroy();
    device.getScreenRenderTarget().destroy();
  });

  test('TransientTargetPool：外部销毁目标后 colorTexture 失效，池移除并重建，句柄不复用', () => {
    const device = new NullGraphicsDevice();
    const pool = new TransientTargetPool(device);
    const descriptor = { width: 4, height: 4, colorFormat: 'RGBA8' as const };

    pool.beginFrame();
    const target = pool.acquire(descriptor);
    const colorTexture = target.colorTexture;
    if (colorTexture === null) throw new Error('池创建的离屏单采样目标必须有 colorTexture');
    expect(() => device.writeTexture(colorTexture, new Uint8Array(64))).not.toThrow();

    // 调用方绕过池直接销毁目标：目标颜色纹理句柄随之失效。
    target.destroy();
    expectEngineError(
      () => device.writeTexture(colorTexture, new Uint8Array(64)),
      'NOT_FOUND',
    );
    expect(pool.getStats()).toMatchObject({ live: 0, bytes: 0, inUse: 0, destroyed: 0 });

    pool.release(target);
    expect(pool.getStats()).toMatchObject({ live: 0, bytes: 0, inUse: 0, destroyed: 0 });

    const replacement = pool.acquire(descriptor);
    expect(replacement).not.toBe(target);
    const replacementTexture = replacement.colorTexture;
    expect(replacementTexture).not.toBeNull();
    if (replacementTexture === null) throw new Error('替换目标必须有 colorTexture');
    expect(replacementTexture).not.toBe(colorTexture);
    expect(() => device.writeTexture(replacementTexture, new Uint8Array(64))).not.toThrow();

    pool.release(replacement);
    pool.endFrame();

    pool.beginFrame();
    expect(pool.acquire(descriptor)).toBe(replacement);
    pool.release(replacement);
    pool.endFrame();
    expect(pool.getStats()).toMatchObject({
      live: 1,
      bytes: 64,
      inUse: 0,
      created: 2,
      reused: 1,
      destroyed: 0,
    });

    pool.dispose();
    expect(pool.getStats()).toMatchObject({ live: 0, destroyed: 1, disposed: true });
    device.getScreenRenderTarget().destroy();
  });
});
