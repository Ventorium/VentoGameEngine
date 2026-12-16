/**
 * G4b-1 — WebGPU BindGroupLayout / RenderPipeline / BindGroup 层测试。
 *
 * 证据等级：**1（fake WebGPU）**。验证描述符映射、共享校验 / 能力门控、native 句柄
 * 装配与资源生命周期；不证明真实 WebGPU 驱动会接受这些管线 / 绑定（等级 2+）。
 */

import { describe, expect, test } from 'bun:test';

import { EngineError } from '@ventogame/core';

import {
  WebGPUShaderStage,
  WebGPUResources,
  type BindGroupHandle,
  type BindGroupLayoutHandle,
  type BufferHandle,
  type PipelineHandle,
  type SamplerHandle,
  type ShaderHandle,
  type TextureHandle,
  type WebGPUResourcesOptions,
} from '../packages/graphics/src/index';
import {
  FakeWebGPUDevice,
  type FakeWebGPUDeviceOptions,
} from './fixtures/webgpu-fake-device';

const WGSL_VERTEX =
  '@vertex fn vs_main(@location(0) pos: vec2<f32>) -> @builtin(position) vec4<f32> { return vec4<f32>(pos, 0.0, 1.0); }';
const WGSL_FRAGMENT =
  '@fragment fn fs_main() -> @location(0) vec4<f32> { return vec4<f32>(1.0, 0.0, 0.0, 1.0); }';

function expectEngineError(action: () => unknown, code: EngineError['code']): EngineError {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(EngineError);
    const engineError = error as EngineError;
    expect(engineError.code).toBe(code);
    return engineError;
  }
  throw new Error(`expected EngineError(${code}) to be thrown`);
}

function setup(
  resourcesOptions?: WebGPUResourcesOptions,
  deviceOptions?: FakeWebGPUDeviceOptions,
): { device: FakeWebGPUDevice; resources: WebGPUResources } {
  const device = new FakeWebGPUDevice(deviceOptions);
  const resources = new WebGPUResources(device, resourcesOptions);
  return { device, resources };
}

function makeShaders(resources: WebGPUResources): {
  vertexShader: ShaderHandle;
  fragmentShader: ShaderHandle;
} {
  const vertexShader = resources.createShader({
    label: 'vs',
    language: 'wgsl',
    stage: 'vertex',
    entryPoint: 'vs_main',
    code: WGSL_VERTEX,
  });
  const fragmentShader = resources.createShader({
    label: 'fs',
    language: 'wgsl',
    stage: 'fragment',
    entryPoint: 'fs_main',
    code: WGSL_FRAGMENT,
  });
  return { vertexShader, fragmentShader };
}

function emptyLayout(resources: WebGPUResources, label?: string): BindGroupLayoutHandle {
  return resources.createBindGroupLayout({
    ...(label === undefined ? {} : { label }),
    entries: [],
  });
}

function uniformLayout(
  resources: WebGPUResources,
  binding = 0,
  visibility: readonly ('vertex' | 'fragment')[] = ['vertex'],
): BindGroupLayoutHandle {
  return resources.createBindGroupLayout({
    entries: [{ binding, visibility, kind: 'uniform-buffer' }],
  });
}

describe('G4b-1 — BindGroupLayout（fake WebGPU，证据等级 1）', () => {
  test('createBindGroupLayout 映射全部条目 kind 与 visibility 位标志，保留声明顺序', () => {
    const { device, resources } = setup({
      caps: { compute: true, storageBuffer: true, storageTexture: true },
    });
    const handle = resources.createBindGroupLayout({
      label: 'main-layout',
      entries: [
        { binding: 0, visibility: ['vertex', 'fragment'], kind: 'uniform-buffer' },
        { binding: 1, visibility: ['fragment'], kind: 'texture' },
        { binding: 2, visibility: ['fragment'], kind: 'sampler' },
        { binding: 3, visibility: ['compute'], kind: 'storage-buffer' },
        { binding: 4, visibility: ['fragment', 'compute'], kind: 'storage-texture' },
      ],
    });
    expect(typeof handle).toBe('number');
    const record = device.lastCreated('bind-group-layout');
    expect(record?.descriptor).toEqual({
      label: 'main-layout',
      entries: [
        {
          binding: 0,
          visibility: WebGPUShaderStage.VERTEX | WebGPUShaderStage.FRAGMENT,
          buffer: { type: 'uniform' },
        },
        {
          binding: 1,
          visibility: WebGPUShaderStage.FRAGMENT,
          texture: { sampleType: 'float', viewDimension: '2d' },
        },
        {
          binding: 2,
          visibility: WebGPUShaderStage.FRAGMENT,
          sampler: { type: 'filtering' },
        },
        {
          binding: 3,
          visibility: WebGPUShaderStage.COMPUTE,
          buffer: { type: 'storage' },
        },
        {
          binding: 4,
          visibility: WebGPUShaderStage.FRAGMENT | WebGPUShaderStage.COMPUTE,
          storageTexture: { access: 'write-only', format: 'rgba8unorm', viewDimension: '2d' },
        },
      ],
    });
    expect(Object.prototype.hasOwnProperty.call(record?.descriptor ?? {}, 'label')).toBe(true);
    expect(resources.hasResource(handle)).toBe(true);

    // 空 entries 合法；缺省 label 时不写入 label 字段。
    resources.createBindGroupLayout({ entries: [] });
    const emptyRecord = device.lastCreated('bind-group-layout');
    expect(emptyRecord?.descriptor).toEqual({ entries: [] });
    expect(Object.prototype.hasOwnProperty.call(emptyRecord?.descriptor ?? {}, 'label')).toBe(false);
  });

  test('createBindGroupLayout 能力门控：compute / storage-buffer / storage-texture', () => {
    const { device, resources } = setup();
    const computeErr = expectEngineError(
      () =>
        resources.createBindGroupLayout({
          entries: [{ binding: 0, visibility: ['compute'], kind: 'texture' }],
        }),
      'CAPABILITY_UNAVAILABLE',
    );
    expect(computeErr.details).toEqual({ required: 'compute' });
    const storageBufferErr = expectEngineError(
      () =>
        resources.createBindGroupLayout({
          entries: [{ binding: 0, visibility: ['fragment'], kind: 'storage-buffer' }],
        }),
      'CAPABILITY_UNAVAILABLE',
    );
    expect(storageBufferErr.details).toEqual({ required: 'storageBuffer' });
    const storageTextureErr = expectEngineError(
      () =>
        resources.createBindGroupLayout({
          entries: [{ binding: 0, visibility: ['fragment'], kind: 'storage-texture' }],
        }),
      'CAPABILITY_UNAVAILABLE',
    );
    expect(storageTextureErr.details).toEqual({ required: 'storageTexture' });
    expect(device.created).toEqual([]);

    const l2 = setup({
      caps: { compute: true, storageBuffer: true, storageTexture: true },
    });
    l2.resources.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: ['compute'], kind: 'storage-buffer' },
        { binding: 1, visibility: ['compute'], kind: 'storage-texture' },
      ],
    });
    expect(l2.device.createdOf('bind-group-layout')).toHaveLength(1);
  });

  test('createBindGroupLayout 共享结构校验：重复 / 非法 binding、空或非法 visibility、非法 kind、非数组', () => {
    const { device, resources } = setup();
    expectEngineError(
      () =>
        resources.createBindGroupLayout({
          entries: [
            { binding: 0, visibility: ['vertex'], kind: 'uniform-buffer' },
            { binding: 0, visibility: ['fragment'], kind: 'texture' },
          ],
        }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        resources.createBindGroupLayout({
          entries: [{ binding: -1, visibility: ['vertex'], kind: 'uniform-buffer' }],
        }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        resources.createBindGroupLayout({
          entries: [{ binding: 1.5, visibility: ['vertex'], kind: 'uniform-buffer' }],
        }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        resources.createBindGroupLayout({
          entries: [{ binding: 0, visibility: [], kind: 'uniform-buffer' }],
        }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        resources.createBindGroupLayout({
          entries: [
            {
              binding: 0,
              visibility: ['geometry' as unknown as 'vertex'],
              kind: 'uniform-buffer',
            },
          ],
        }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        resources.createBindGroupLayout({
          entries: [
            {
              binding: 0,
              visibility: ['vertex'],
              kind: 'bogus' as unknown as 'uniform-buffer',
            },
          ],
        }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        resources.createBindGroupLayout({
          entries: null as unknown as [],
        }),
      'INVALID_ARGUMENT',
    );
    expect(device.created).toEqual([]);
  });

  test('createBindGroupLayout 设备失败语义与 destroy（无原生 destroy）', () => {
    const { device, resources } = setup();
    const cause = new Error('layout failure');
    device.failNext('bind-group-layout', cause);
    const err = expectEngineError(
      () => resources.createBindGroupLayout({ entries: [] }),
      'INTERNAL',
    );
    expect(err.cause).toBe(cause);
    expect(err.details).toEqual({ operation: 'createBindGroupLayout' });
    expect(resources.resourceCount).toBe(0);

    const original = new EngineError('OUT_OF_MEMORY', 'layout oom');
    device.failNext('bind-group-layout', original);
    expect(expectEngineError(() => resources.createBindGroupLayout({ entries: [] }), 'OUT_OF_MEMORY')).toBe(
      original,
    );

    const layout = resources.createBindGroupLayout({ entries: [] });
    expect(resources.resourceCount).toBe(1);
    resources.destroy(layout);
    expect(resources.resourceCount).toBe(0);
    expect(resources.hasResource(layout)).toBe(false);
    expect(device.destroyed).toEqual([]);
  });
});

describe('G4b-1 — RenderPipeline 描述符映射（fake WebGPU，证据等级 1）', () => {
  test('完整管线映射：pipelineLayout、稀疏 vertex buffers（null 占位）、primitive、fragment target、默认省略 blend/depthStencil', () => {
    const { device, resources } = setup();
    const layout = uniformLayout(resources);
    const { vertexShader, fragmentShader } = makeShaders(resources);
    const pipeline = resources.createRenderPipeline({
      label: 'sprite-pipeline',
      vertexShader,
      fragmentShader,
      bindGroupLayouts: [layout],
      vertexBuffers: [
        {
          slot: 0,
          arrayStride: 16,
          attributes: [
            { shaderLocation: 0, offset: 0, format: 'float32x2' },
            { shaderLocation: 1, offset: 8, format: 'float32x2' },
          ],
        },
        {
          slot: 2,
          arrayStride: 8,
          stepMode: 'instance',
          attributes: [{ shaderLocation: 2, offset: 0, format: 'uint8x4' }],
        },
      ],
    });
    expect(typeof pipeline).toBe('number');
    expect(resources.hasResource(pipeline)).toBe(true);

    const layoutRecords = device.createdOf('bind-group-layout');
    const pipelineLayoutRecord = device.lastCreated('pipeline-layout');
    expect(pipelineLayoutRecord?.descriptor).toEqual({
      label: 'sprite-pipeline:layout',
      bindGroupLayouts: [layoutRecords[0]?.handle],
    });
    const shaderRecords = device.createdOf('shader-module');
    const pipelineRecord = device.lastCreated('render-pipeline');
    const descriptor = pipelineRecord?.descriptor as Record<string, unknown>;
    expect(descriptor).toEqual({
      label: 'sprite-pipeline',
      layout: pipelineLayoutRecord?.handle,
      vertex: {
        module: shaderRecords[0]?.handle,
        entryPoint: 'vs_main',
        buffers: [
          {
            arrayStride: 16,
            stepMode: 'vertex',
            attributes: [
              { format: 'float32x2', offset: 0, shaderLocation: 0 },
              { format: 'float32x2', offset: 8, shaderLocation: 1 },
            ],
          },
          null,
          {
            arrayStride: 8,
            stepMode: 'instance',
            attributes: [{ format: 'uint8x4', offset: 0, shaderLocation: 2 }],
          },
        ],
      },
      fragment: {
        module: shaderRecords[1]?.handle,
        entryPoint: 'fs_main',
        targets: [{ format: 'rgba8unorm' }],
      },
      primitive: {
        topology: 'triangle-list',
        frontFace: 'ccw',
        cullMode: 'none',
      },
      multisample: { count: 1 },
    });
    expect(Object.prototype.hasOwnProperty.call(descriptor, 'depthStencil')).toBe(false);
    expect(
      Object.prototype.hasOwnProperty.call(
        (descriptor['fragment'] as { targets: Record<string, unknown>[] }).targets[0] ?? {},
        'blend',
      ),
    ).toBe(false);
    expect(
      Object.prototype.hasOwnProperty.call(descriptor['primitive'] as object, 'stripIndexFormat'),
    ).toBe(false);
  });

  test('缺省 label / bindGroupLayouts / vertexBuffers 时映射默认值（buffers: []、layout 无 label）', () => {
    const { device, resources } = setup();
    const { vertexShader, fragmentShader } = makeShaders(resources);
    resources.createRenderPipeline({ vertexShader, fragmentShader });
    const pipelineLayoutRecord = device.lastCreated('pipeline-layout');
    expect(pipelineLayoutRecord?.descriptor).toEqual({ bindGroupLayouts: [] });
    const descriptor = device.lastCreated('render-pipeline')?.descriptor as Record<string, unknown>;
    expect(Object.prototype.hasOwnProperty.call(descriptor, 'label')).toBe(false);
    expect(descriptor['vertex']).toEqual({
      module: device.createdOf('shader-module')[0]?.handle,
      entryPoint: 'vs_main',
      buffers: [],
    });
    expect(descriptor['layout']).toBe(pipelineLayoutRecord?.handle);
  });

  test('bindGroupLayouts 顺序映射到 pipelineLayout.bindGroupLayouts', () => {
    const { device, resources } = setup();
    const first = emptyLayout(resources, 'first');
    const second = emptyLayout(resources, 'second');
    const { vertexShader, fragmentShader } = makeShaders(resources);
    resources.createRenderPipeline({
      vertexShader,
      fragmentShader,
      bindGroupLayouts: [second, first],
    });
    const layoutHandles = device.createdOf('bind-group-layout').map((record) => record.handle);
    expect(device.lastCreated('pipeline-layout')?.descriptor).toEqual({
      bindGroupLayouts: [layoutHandles[1], layoutHandles[0]],
    });
  });

  test('颜色 / 混合 / primitive / cull / 深度格式与 depthTest/depthWrite 全部组合映射', () => {
    const { device, resources } = setup({
      caps: {
        floatRenderTarget: true,
        msaa: 4,
      },
    });
    const { vertexShader, fragmentShader } = makeShaders(resources);

    resources.createRenderPipeline({
      vertexShader,
      fragmentShader,
      colorFormat: 'RGBA16F',
      primitive: 'triangle-strip',
      blend: 'alpha',
      cullMode: 'back',
      depthFormat: 'Depth24',
      depthTest: true,
      depthWrite: false,
      sampleCount: 4,
    });
    let descriptor = device.lastCreated('render-pipeline')?.descriptor as Record<string, unknown>;
    expect(descriptor['fragment']).toEqual(
      expect.objectContaining({
        targets: [
          {
            format: 'rgba16float',
            blend: {
              color: {
                operation: 'add',
                srcFactor: 'src-alpha',
                dstFactor: 'one-minus-src-alpha',
              },
              alpha: {
                operation: 'add',
                srcFactor: 'one',
                dstFactor: 'one-minus-src-alpha',
              },
            },
          },
        ],
      }),
    );
    expect(descriptor['primitive']).toEqual({
      topology: 'triangle-strip',
      frontFace: 'ccw',
      cullMode: 'back',
    });
    expect(descriptor['depthStencil']).toEqual({
      format: 'depth24plus',
      depthWriteEnabled: false,
      depthCompare: 'less',
    });
    expect(descriptor['multisample']).toEqual({ count: 4 });

    resources.createRenderPipeline({
      vertexShader,
      fragmentShader,
      blend: 'additive',
      depthFormat: 'Depth16',
      depthTest: true,
      depthWrite: true,
    });
    descriptor = device.lastCreated('render-pipeline')?.descriptor as Record<string, unknown>;
    expect(descriptor['fragment']).toEqual(
      expect.objectContaining({
        targets: [
          {
            format: 'rgba8unorm',
            blend: {
              color: { operation: 'add', srcFactor: 'src-alpha', dstFactor: 'one' },
              alpha: { operation: 'add', srcFactor: 'one', dstFactor: 'one' },
            },
          },
        ],
      }),
    );
    expect(descriptor['depthStencil']).toEqual({
      format: 'depth16unorm',
      depthWriteEnabled: true,
      depthCompare: 'less',
    });

    resources.createRenderPipeline({
      vertexShader,
      fragmentShader,
      depthFormat: 'Depth24Stencil8',
    });
    descriptor = device.lastCreated('render-pipeline')?.descriptor as Record<string, unknown>;
    expect(descriptor['depthStencil']).toEqual({
      format: 'depth24plus-stencil8',
      depthWriteEnabled: false,
      depthCompare: 'always',
    });

    // depthTest=false 且 depthWrite=true（默认值）时：WebGL2 关闭深度测试不写深度，
    // WebGPU 必须用 depthCompare='always' + depthWriteEnabled=false 对齐语义。
    resources.createRenderPipeline({
      vertexShader,
      fragmentShader,
      depthFormat: 'Depth24',
      depthTest: false,
      depthWrite: true,
    });
    descriptor = device.lastCreated('render-pipeline')?.descriptor as Record<string, unknown>;
    expect(descriptor['depthStencil']).toEqual({
      format: 'depth24plus',
      depthWriteEnabled: false,
      depthCompare: 'always',
    });

    resources.createRenderPipeline({
      vertexShader,
      fragmentShader,
      depthFormat: 'Depth24',
      depthTest: false,
      depthWrite: false,
    });
    descriptor = device.lastCreated('render-pipeline')?.descriptor as Record<string, unknown>;
    expect(descriptor['depthStencil']).toEqual({
      format: 'depth24plus',
      depthWriteEnabled: false,
      depthCompare: 'always',
    });

    // depthFormat 缺省 / null 时不产生 depthStencil。
    resources.createRenderPipeline({ vertexShader, fragmentShader, depthFormat: null });
    descriptor = device.lastCreated('render-pipeline')?.descriptor as Record<string, unknown>;
    expect(Object.prototype.hasOwnProperty.call(descriptor, 'depthStencil')).toBe(false);
  });

  test('管线能力 / 格式门控：RGBA16F、MSAA（L0 拒绝、caps.msaa=4 只接受 1/4）、非法格式', () => {
    const { device, resources } = setup();
    const { vertexShader, fragmentShader } = makeShaders(resources);
    const beforeLayouts = device.createdOf('pipeline-layout').length;

    const floatErr = expectEngineError(
      () =>
        resources.createRenderPipeline({
          vertexShader,
          fragmentShader,
          colorFormat: 'RGBA16F',
        }),
      'CAPABILITY_UNAVAILABLE',
    );
    expect(floatErr.details).toEqual({ required: 'floatRenderTarget' });

    const msaaErr = expectEngineError(
      () =>
        resources.createRenderPipeline({
          vertexShader,
          fragmentShader,
          sampleCount: 4,
        }),
      'CAPABILITY_UNAVAILABLE',
    );
    expect(msaaErr.details).toEqual({ requested: 4, available: 1 });

    expectEngineError(
      () =>
        resources.createRenderPipeline({
          vertexShader,
          fragmentShader,
          depthFormat: 'Depth32' as unknown as 'Depth24',
        }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        resources.createRenderPipeline({
          vertexShader,
          fragmentShader,
          primitive: 'strip' as unknown as 'triangle-list',
        }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        resources.createRenderPipeline({
          vertexShader,
          fragmentShader,
          blend: 'multiply' as unknown as 'alpha',
        }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        resources.createRenderPipeline({
          vertexShader,
          fragmentShader,
          cullMode: 'both' as unknown as 'none',
        }),
      'INVALID_ARGUMENT',
    );
    expect(device.createdOf('pipeline-layout')).toHaveLength(beforeLayouts);
    expect(device.createdOf('render-pipeline')).toEqual([]);

    const l1 = setup({ caps: { msaa: 4 } });
    const l1Shaders = makeShaders(l1.resources);
    const twoErr = expectEngineError(
      () =>
        l1.resources.createRenderPipeline({
          ...l1Shaders,
          sampleCount: 2,
        }),
      'CAPABILITY_UNAVAILABLE',
    );
    expect(twoErr.details).toEqual({ requested: 2 });
    expect(l1.device.createdOf('pipeline-layout')).toEqual([]);
  });

  test('着色器句柄校验：未知 / 类型错误 / stage 不匹配（ADR-0016）', () => {
    const { device, resources } = setup();
    const { vertexShader, fragmentShader } = makeShaders(resources);
    const buffer = resources.createBuffer({ size: 16, usage: ['uniform'] });
    const layout = emptyLayout(resources);

    expectEngineError(
      () =>
        resources.createRenderPipeline({
          vertexShader: 999_999 as ShaderHandle,
          fragmentShader,
        }),
      'NOT_FOUND',
    );
    expectEngineError(
      () =>
        resources.createRenderPipeline({
          vertexShader: buffer as unknown as ShaderHandle,
          fragmentShader,
        }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        resources.createRenderPipeline({
          vertexShader: layout as unknown as ShaderHandle,
          fragmentShader,
        }),
      'INVALID_ARGUMENT',
    );
    const swappedVertex = expectEngineError(
      () =>
        resources.createRenderPipeline({
          vertexShader: fragmentShader,
          fragmentShader,
        }),
      'INVALID_ARGUMENT',
    );
    expect(swappedVertex.message).toContain('fragment');
    const swappedFragment = expectEngineError(
      () =>
        resources.createRenderPipeline({
          vertexShader,
          fragmentShader: vertexShader,
        }),
      'INVALID_ARGUMENT',
    );
    expect(swappedFragment.message).toContain('vertex');
    expect(device.createdOf('pipeline-layout')).toEqual([]);
    expect(device.createdOf('render-pipeline')).toEqual([]);
  });

  test('顶点布局与 bindGroupLayouts 校验（共享规则、上限 / 缺失句柄）先于 pipelineLayout 创建', () => {
    const { device, resources } = setup();
    const { vertexShader, fragmentShader } = makeShaders(resources);

    expectEngineError(
      () =>
        resources.createRenderPipeline({
          vertexShader,
          fragmentShader,
          vertexBuffers: [
            {
              slot: 0,
              arrayStride: 6,
              attributes: [{ shaderLocation: 0, offset: 0, format: 'float32' }],
            },
          ],
        }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        resources.createRenderPipeline({
          vertexShader,
          fragmentShader,
          vertexBuffers: [
            {
              slot: 0,
              arrayStride: 16,
              attributes: [{ shaderLocation: 0, offset: 2, format: 'float32' }],
            },
          ],
        }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        resources.createRenderPipeline({
          vertexShader,
          fragmentShader,
          vertexBuffers: [
            {
              slot: 0,
              arrayStride: 0,
              attributes: [{ shaderLocation: 0, offset: 0, format: 'float32' }],
            },
          ],
        }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        resources.createRenderPipeline({
          vertexShader,
          fragmentShader,
          vertexBuffers: [
            {
              slot: 0,
              arrayStride: 8,
              attributes: [{ shaderLocation: 0, offset: 4, format: 'float32x2' }],
            },
          ],
        }),
      'INVALID_ARGUMENT',
    );
    expect(
      expectEngineError(
        () =>
          resources.createRenderPipeline({
            vertexShader,
            fragmentShader,
            bindGroupLayouts: 'bad' as unknown as [],
          }),
        'INVALID_ARGUMENT',
      ).message,
    ).toContain('bindGroupLayouts');
    expectEngineError(
      () =>
        resources.createRenderPipeline({
          vertexShader,
          fragmentShader,
          bindGroupLayouts: [999_999 as BindGroupLayoutHandle],
        }),
      'NOT_FOUND',
    );
    const buffer = resources.createBuffer({ size: 16, usage: ['uniform'] });
    expectEngineError(
      () =>
        resources.createRenderPipeline({
          vertexShader,
          fragmentShader,
          bindGroupLayouts: [buffer as unknown as BindGroupLayoutHandle],
        }),
      'INVALID_ARGUMENT',
    );
    expect(device.createdOf('pipeline-layout')).toEqual([]);

    const limited = setup({ limits: { maxBindGroups: 1 } });
    const limitedShaders = makeShaders(limited.resources);
    const first = emptyLayout(limited.resources);
    const second = emptyLayout(limited.resources);
    const countErr = expectEngineError(
      () =>
        limited.resources.createRenderPipeline({
          ...limitedShaders,
          bindGroupLayouts: [first, second],
        }),
      'INVALID_ARGUMENT',
    );
    expect(countErr.message).toContain('maxBindGroups');
    expect(limited.device.createdOf('pipeline-layout')).toEqual([]);
    expect(limited.device.createdOf('render-pipeline')).toEqual([]);
  });

  test('createPipelineLayout / createRenderPipeline 失败：包装 INTERNAL(cause)、透传 EngineError、不登记管线并允许重试', () => {
    const { device, resources } = setup();
    const layout = emptyLayout(resources);
    const { vertexShader, fragmentShader } = makeShaders(resources);
    const beforeCount = resources.resourceCount;

    const layoutCause = new Error('layout creation failed');
    device.failNext('pipeline-layout', layoutCause);
    const layoutErr = expectEngineError(
      () =>
        resources.createRenderPipeline({
          vertexShader,
          fragmentShader,
          bindGroupLayouts: [layout],
        }),
      'INTERNAL',
    );
    expect(layoutErr.cause).toBe(layoutCause);
    expect(layoutErr.details).toEqual({ operation: 'createPipelineLayout' });
    expect(device.createdOf('render-pipeline')).toHaveLength(0);
    expect(resources.resourceCount).toBe(beforeCount);

    const pipelineCause = new Error('pipeline creation failed');
    device.failNext('render-pipeline', pipelineCause);
    const pipelineErr = expectEngineError(
      () =>
        resources.createRenderPipeline({
          vertexShader,
          fragmentShader,
          bindGroupLayouts: [layout],
        }),
      'INTERNAL',
    );
    expect(pipelineErr.cause).toBe(pipelineCause);
    expect(pipelineErr.details).toEqual({ operation: 'createRenderPipeline' });
    expect(device.createdOf('render-pipeline')).toHaveLength(0);
    // pipelineLayout 已创建（WebGPU 无 destroy），但不产生新的引擎资源记录。
    expect(device.createdOf('pipeline-layout').length).toBeGreaterThanOrEqual(1);
    expect(resources.resourceCount).toBe(beforeCount);

    const original = new EngineError('OUT_OF_MEMORY', 'pipeline oom');
    device.failNext('render-pipeline', original);
    expect(
      expectEngineError(
        () =>
          resources.createRenderPipeline({
            vertexShader,
            fragmentShader,
            bindGroupLayouts: [layout],
          }),
        'OUT_OF_MEMORY',
      ),
    ).toBe(original);
    expect(resources.resourceCount).toBe(beforeCount);

    const pipeline = resources.createRenderPipeline({
      vertexShader,
      fragmentShader,
      bindGroupLayouts: [layout],
    });
    expect(resources.hasResource(pipeline)).toBe(true);
    expect(resources.resourceCount).toBe(beforeCount + 1);
  });

  test('createRenderPipeline 返回 Promise（异步 only）或 null：CAPABILITY_UNAVAILABLE / INTERNAL，不登记', () => {
    const asyncCase = setup();
    const asyncShaders = makeShaders(asyncCase.resources);
    asyncCase.device.createRenderPipeline = () =>
      Promise.resolve({
        __webgpuObjectKind: 'render-pipeline',
      }) as unknown as ReturnType<FakeWebGPUDevice['createRenderPipeline']>;
    const promiseErr = expectEngineError(
      () =>
        asyncCase.resources.createRenderPipeline({
          vertexShader: asyncShaders.vertexShader,
          fragmentShader: asyncShaders.fragmentShader,
        }),
      'CAPABILITY_UNAVAILABLE',
    );
    expect(promiseErr.message).toContain('异步');
    expect(asyncCase.resources.resourceCount).toBe(2); // 只有两个 shader
    expect(asyncCase.device.createdOf('render-pipeline')).toHaveLength(0);

    const nullCase = setup();
    const nullShaders = makeShaders(nullCase.resources);
    const beforeCount = nullCase.resources.resourceCount;
    nullCase.device.createRenderPipeline = () =>
      null as unknown as ReturnType<FakeWebGPUDevice['createRenderPipeline']>;
    const nullErr = expectEngineError(
      () =>
        nullCase.resources.createRenderPipeline({
          vertexShader: nullShaders.vertexShader,
          fragmentShader: nullShaders.fragmentShader,
        }),
      'INTERNAL',
    );
    expect(nullErr.details).toEqual({ operation: 'createRenderPipeline' });
    expect(nullCase.resources.resourceCount).toBe(beforeCount);
  });

  test('管线 destroy：移除记录、不调用底层 destroy、二次 destroy NOT_FOUND', () => {
    const { device, resources } = setup();
    const { vertexShader, fragmentShader } = makeShaders(resources);
    const pipeline = resources.createRenderPipeline({ vertexShader, fragmentShader });
    const before = resources.resourceCount;
    resources.destroy(pipeline);
    expect(resources.resourceCount).toBe(before - 1);
    expect(resources.hasResource(pipeline)).toBe(false);
    expect(device.destroyed).toEqual([]);
    expectEngineError(() => resources.destroy(pipeline), 'NOT_FOUND');
  });
});

describe('G4b-1 — BindGroup（fake WebGPU，证据等级 1）', () => {
  test('createBindGroup 映射 uniform buffer 范围 / textureView / sampler 到 native 句柄与 label', () => {
    const { device, resources } = setup();
    const layout = resources.createBindGroupLayout({
      label: 'group-layout',
      entries: [
        { binding: 0, visibility: ['vertex'], kind: 'uniform-buffer' },
        { binding: 1, visibility: ['fragment'], kind: 'texture' },
        { binding: 2, visibility: ['fragment'], kind: 'sampler' },
      ],
    });
    const buffer = resources.createBuffer({ size: 512, usage: ['uniform'] });
    const texture = resources.createTexture({ width: 2, height: 2, format: 'RGBA8' });
    const sampler = resources.createSampler({});

    const group = resources.createBindGroup({
      label: 'group-0',
      layout,
      entries: [
        { binding: 0, buffer, offsetBytes: 256, sizeBytes: 256 },
        { binding: 1, texture },
        { binding: 2, sampler },
      ],
    });
    expect(typeof group).toBe('number');
    expect(resources.hasResource(group)).toBe(true);

    const layoutHandle = device.lastCreated('bind-group-layout')?.handle;
    const bufferHandle = device.lastCreated('buffer')?.handle;
    const view = resources.getTextureView(texture);
    const samplerHandle = device.lastCreated('sampler')?.handle;
    const groupRecord = device.lastCreated('bind-group');
    expect(groupRecord?.descriptor).toEqual({
      label: 'group-0',
      layout: layoutHandle,
      entries: [
        {
          binding: 0,
          resource: { buffer: bufferHandle, offset: 256, size: 256 },
        },
        { binding: 1, resource: { textureView: view } },
        { binding: 2, resource: { sampler: samplerHandle } },
      ],
    });
    expect(device.createdOf('texture-view')).toHaveLength(1);

    // 第二次绑定同一纹理复用缓存 view，不重复 createView。
    const second = resources.createBindGroup({
      layout,
      entries: [
        { binding: 0, buffer },
        { binding: 1, texture },
        { binding: 2, sampler },
      ],
    });
    const secondRecord = device.lastCreated('bind-group');
    const secondDescriptor = secondRecord?.descriptor as {
      entries: { binding: number; resource: Record<string, unknown> }[];
    };
    expect(
      Object.prototype.hasOwnProperty.call(secondRecord?.descriptor as object, 'label'),
    ).toBe(false);
    expect(secondDescriptor.entries[0]?.resource).toEqual({
      buffer: bufferHandle,
      offset: 0,
      size: 512,
    });
    expect(secondDescriptor.entries[1]?.resource).toEqual({ textureView: view });
    expect(device.createdOf('texture-view')).toHaveLength(1);
    expect(resources.hasResource(second)).toBe(true);
  });

  test('createBindGroup 结构校验：layout 句柄、缺失 / 多余 / 重复 binding、错误资源类型与多资源', () => {
    const { device, resources } = setup();
    const layout = resources.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: ['vertex'], kind: 'uniform-buffer' },
        { binding: 1, visibility: ['fragment'], kind: 'texture' },
        { binding: 2, visibility: ['fragment'], kind: 'sampler' },
      ],
    });
    const buffer = resources.createBuffer({ size: 32, usage: ['uniform'] });
    const texture = resources.createTexture({ width: 2, height: 2, format: 'RGBA8' });
    const sampler = resources.createSampler({});
    const validEntries = [
      { binding: 0, buffer },
      { binding: 1, texture },
      { binding: 2, sampler },
    ];
    const before = device.createdOf('bind-group').length;

    expectEngineError(
      () => resources.createBindGroup({ layout: 999_999 as BindGroupLayoutHandle, entries: [] }),
      'NOT_FOUND',
    );
    expectEngineError(
      () =>
        resources.createBindGroup({
          layout: buffer as unknown as BindGroupLayoutHandle,
          entries: [],
        }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => resources.createBindGroup({ layout, entries: validEntries.slice(0, 2) }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        resources.createBindGroup({
          layout,
          entries: [...validEntries, { binding: 3, buffer }],
        }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        resources.createBindGroup({
          layout,
          entries: [
            { binding: 0, buffer },
            { binding: 0, buffer },
            { binding: 1, texture },
            { binding: 2, sampler },
          ],
        }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        resources.createBindGroup({
          layout,
          entries: [{ binding: -1, buffer }],
        }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        resources.createBindGroup({
          layout,
          entries: [{ binding: 0.5, buffer }],
        }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        resources.createBindGroup({
          layout,
          entries: [null as unknown as { binding: number; buffer: BufferHandle }],
        }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        resources.createBindGroup({
          layout,
          entries: null as unknown as [],
        }),
      'INVALID_ARGUMENT',
    );

    // 资源类型与 layout.kind 不匹配。
    expectEngineError(
      () =>
        resources.createBindGroup({
          layout,
          entries: [
            { binding: 0, texture },
            { binding: 1, texture },
            { binding: 2, sampler },
          ],
        }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        resources.createBindGroup({
          layout,
          entries: [
            { binding: 0, buffer },
            { binding: 1, buffer },
            { binding: 2, sampler },
          ],
        }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        resources.createBindGroup({
          layout,
          entries: [
            { binding: 0, buffer },
            { binding: 1, texture },
            { binding: 2, texture },
          ],
        }),
      'INVALID_ARGUMENT',
    );
    // 同时提供多个资源或未提供资源。
    expectEngineError(
      () =>
        resources.createBindGroup({
          layout,
          entries: [
            { binding: 0, buffer, sampler },
            { binding: 1, texture },
            { binding: 2, sampler },
          ] as unknown as [],
        }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        resources.createBindGroup({
          layout,
          entries: [
            { binding: 0 },
            { binding: 1, texture },
            { binding: 2, sampler },
          ] as unknown as [],
        }),
      'INVALID_ARGUMENT',
    );
    expect(device.createdOf('bind-group')).toHaveLength(before);
  });

  test('uniform-buffer 绑定：usage / 范围 / 对齐 / maxUniformBlockSize', () => {
    const { device, resources } = setup();
    const layout = uniformLayout(resources, 0);
    const badUsage = resources.createBuffer({ size: 64, usage: ['vertex'] });
    expect(
      expectEngineError(
        () =>
          resources.createBindGroup({
            layout,
            entries: [{ binding: 0, buffer: badUsage }],
          }),
        'INVALID_ARGUMENT',
      ).message,
    ).toContain('uniform');

    const buffer = resources.createBuffer({ size: 512, usage: ['uniform'] });
    const alignmentErr = expectEngineError(
      () =>
        resources.createBindGroup({
          layout,
          entries: [{ binding: 0, buffer, offsetBytes: 2, sizeBytes: 16 }],
        }),
      'INVALID_ARGUMENT',
    );
    expect(alignmentErr.message).toContain('uniformBufferOffsetAlignment=256');

    expectEngineError(
      () =>
        resources.createBindGroup({
          layout,
          entries: [{ binding: 0, buffer, offsetBytes: 0, sizeBytes: 0 }],
        }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        resources.createBindGroup({
          layout,
          entries: [{ binding: 0, buffer, offsetBytes: 512 }],
        }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        resources.createBindGroup({
          layout,
          entries: [{ binding: 0, buffer, offsetBytes: 256, sizeBytes: 300 }],
        }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        resources.createBindGroup({
          layout,
          entries: [{ binding: 0, buffer, offsetBytes: -1 }],
        }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        resources.createBindGroup({
          layout,
          entries: [{ binding: 0, buffer, offsetBytes: 1.5 }],
        }),
      'INVALID_ARGUMENT',
    );

    const capped = setup({ limits: { maxUniformBlockSize: 512 } });
    const cappedLayout = uniformLayout(capped.resources, 0);
    const bigBuffer = capped.resources.createBuffer({ size: 1024, usage: ['uniform'] });
    const maxErr = expectEngineError(
      () =>
        capped.resources.createBindGroup({
          layout: cappedLayout,
          entries: [{ binding: 0, buffer: bigBuffer, offsetBytes: 0, sizeBytes: 1024 }],
        }),
      'INVALID_ARGUMENT',
    );
    expect(maxErr.message).toContain('maxUniformBlockSize=512');
    expect(capped.device.createdOf('bind-group')).toHaveLength(0);
    capped.resources.createBindGroup({
      layout: cappedLayout,
      entries: [{ binding: 0, buffer: bigBuffer, offsetBytes: 256, sizeBytes: 512 }],
    });
    expect(capped.device.createdOf('bind-group')).toHaveLength(1);

    expect(device.createdOf('bind-group')).toHaveLength(0);
    resources.createBindGroup({
      layout,
      entries: [{ binding: 0, buffer, offsetBytes: 256, sizeBytes: 256 }],
    });
    expect(device.createdOf('bind-group')).toHaveLength(1);
  });

  test('storage-buffer 绑定：usage / offset 对齐 / 4 字节大小 / maxStorageBufferBindingSize', () => {
    const { device, resources } = setup({
      caps: { storageBuffer: true },
      limits: { maxUniformBlockSize: 65536 },
    });
    const layout = resources.createBindGroupLayout({
      entries: [{ binding: 0, visibility: ['fragment'], kind: 'storage-buffer' }],
    });
    const badUsage = resources.createBuffer({ size: 512, usage: ['vertex'] });
    expect(
      expectEngineError(
        () =>
          resources.createBindGroup({
            layout,
            entries: [{ binding: 0, buffer: badUsage }],
          }),
        'INVALID_ARGUMENT',
      ).message,
    ).toContain('storage');

    const buffer = resources.createBuffer({ size: 1024, usage: ['storage'] });
    const offsetErr = expectEngineError(
      () =>
        resources.createBindGroup({
          layout,
          entries: [{ binding: 0, buffer, offsetBytes: 4, sizeBytes: 16 }],
        }),
      'INVALID_ARGUMENT',
    );
    expect(offsetErr.message).toContain('minStorageBufferOffsetAlignment=256');

    const sizeErr = expectEngineError(
      () =>
        resources.createBindGroup({
          layout,
          entries: [{ binding: 0, buffer, offsetBytes: 0, sizeBytes: 6 }],
        }),
      'INVALID_ARGUMENT',
    );
    expect(sizeErr.message).toContain('4 的倍数');

    expectEngineError(
      () =>
        resources.createBindGroup({
          layout,
          entries: [{ binding: 0, buffer, offsetBytes: 0, sizeBytes: 2048 }],
        }),
      'INVALID_ARGUMENT',
    );
    expect(device.createdOf('bind-group')).toHaveLength(0);

    const configured = setup(
      { caps: { storageBuffer: true } },
      {
        limits: {
          minStorageBufferOffsetAlignment: 128,
          maxStorageBufferBindingSize: 256,
        },
      },
    );
    const configuredLayout = configured.resources.createBindGroupLayout({
      entries: [{ binding: 0, visibility: ['fragment'], kind: 'storage-buffer' }],
    });
    const configuredBuffer = configured.resources.createBuffer({
      size: 512,
      usage: ['storage'],
    });
    expect(
      expectEngineError(
        () =>
          configured.resources.createBindGroup({
            layout: configuredLayout,
            entries: [{ binding: 0, buffer: configuredBuffer, offsetBytes: 64, sizeBytes: 16 }],
          }),
        'INVALID_ARGUMENT',
      ).message,
    ).toContain('minStorageBufferOffsetAlignment=128');
    expect(
      expectEngineError(
        () =>
          configured.resources.createBindGroup({
            layout: configuredLayout,
            entries: [
              { binding: 0, buffer: configuredBuffer, offsetBytes: 0, sizeBytes: 512 },
            ],
          }),
        'INVALID_ARGUMENT',
      ).message,
    ).toContain('maxStorageBufferBindingSize=256');
    configured.resources.createBindGroup({
      layout: configuredLayout,
      entries: [{ binding: 0, buffer: configuredBuffer, offsetBytes: 128, sizeBytes: 256 }],
    });
    const descriptor = configured.device.lastCreated('bind-group')?.descriptor as {
      entries: { resource: Record<string, unknown> }[];
    };
    expect(descriptor.entries[0]?.resource).toEqual({
      buffer: configured.device.lastCreated('buffer')?.handle,
      offset: 128,
      size: 256,
    });

    resources.createBindGroup({
      layout,
      entries: [{ binding: 0, buffer, offsetBytes: 256, sizeBytes: 512 }],
    });
    expect(device.createdOf('bind-group')).toHaveLength(1);
  });

  test('texture / storage-texture / sampler 绑定：usage 门控、view 缓存与类型校验', () => {
    const { device, resources } = setup();
    const textureLayout = resources.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: ['fragment'], kind: 'texture' },
        { binding: 1, visibility: ['fragment'], kind: 'sampler' },
      ],
    });
    const renderOnly = resources.createTexture({
      width: 2,
      height: 2,
      format: 'RGBA8',
      usage: ['render-target'],
    });
    const sampled = resources.createTexture({ width: 2, height: 2, format: 'RGBA8' });
    const sampler = resources.createSampler({});
    const buffer = resources.createBuffer({ size: 16, usage: ['uniform'] });

    expect(
      expectEngineError(
        () =>
          resources.createBindGroup({
            layout: textureLayout,
            entries: [
              { binding: 0, texture: renderOnly },
              { binding: 1, sampler },
            ],
          }),
        'INVALID_ARGUMENT',
      ).message,
    ).toContain('sampled');
    expect(device.createdOf('texture-view')).toHaveLength(0);

    expectEngineError(
      () =>
        resources.createBindGroup({
          layout: textureLayout,
          entries: [
            { binding: 0, texture: sampled },
            { binding: 1, texture: sampled },
          ],
        }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        resources.createBindGroup({
          layout: textureLayout,
          entries: [
            { binding: 0, sampler },
            { binding: 1, sampler },
          ],
        }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        resources.createBindGroup({
          layout: textureLayout,
          entries: [
            { binding: 0, texture: sampled },
            { binding: 1, buffer },
          ],
        }),
      'INVALID_ARGUMENT',
    );

    resources.createBindGroup({
      layout: textureLayout,
      entries: [
        { binding: 0, texture: sampled },
        { binding: 1, sampler },
      ],
    });
    resources.createBindGroup({
      layout: textureLayout,
      entries: [
        { binding: 0, texture: sampled },
        { binding: 1, sampler },
      ],
    });
    expect(device.createdOf('bind-group')).toHaveLength(2);
    expect(device.createdOf('texture-view')).toHaveLength(1);

    const storage = setup({ caps: { storageTexture: true } });
    const storageLayout = storage.resources.createBindGroupLayout({
      entries: [{ binding: 0, visibility: ['fragment'], kind: 'storage-texture' }],
    });
    const storageTexture = storage.resources.createTexture({
      width: 2,
      height: 2,
      format: 'RGBA8',
      usage: ['storage'],
    });
    const wrongUsage = storage.resources.createTexture({
      width: 2,
      height: 2,
      format: 'RGBA8',
      usage: ['sampled'],
    });
    expect(
      expectEngineError(
        () =>
          storage.resources.createBindGroup({
            layout: storageLayout,
            entries: [{ binding: 0, texture: wrongUsage }],
          }),
        'INVALID_ARGUMENT',
      ).message,
    ).toContain('storage');
    storage.resources.createBindGroup({
      layout: storageLayout,
      entries: [{ binding: 0, texture: storageTexture }],
    });
    const descriptor = storage.device.lastCreated('bind-group')?.descriptor as {
      entries: { resource: Record<string, unknown> }[];
    };
    expect(descriptor.entries[0]?.resource).toEqual({
      textureView: storage.resources.getTextureView(storageTexture),
    });
    expect(storage.device.createdOf('texture-view')).toHaveLength(1);
  });

  test('BindGroup 设备失败语义与 destroy（无原生 destroy）', () => {
    const { device, resources } = setup();
    const layout = uniformLayout(resources, 0);
    const buffer = resources.createBuffer({ size: 16, usage: ['uniform'] });
    const beforeCount = resources.resourceCount;

    const cause = new Error('bind group failed');
    device.failNext('bind-group', cause);
    const err = expectEngineError(
      () =>
        resources.createBindGroup({
          layout,
          entries: [{ binding: 0, buffer }],
        }),
      'INTERNAL',
    );
    expect(err.cause).toBe(cause);
    expect(err.details).toEqual({ operation: 'createBindGroup' });
    expect(resources.resourceCount).toBe(beforeCount);
    expect(device.createdOf('bind-group')).toHaveLength(0);

    const original = new EngineError('OUT_OF_MEMORY', 'bind group oom');
    device.failNext('bind-group', original);
    expect(
      expectEngineError(
        () =>
          resources.createBindGroup({
            layout,
            entries: [{ binding: 0, buffer }],
          }),
        'OUT_OF_MEMORY',
      ),
    ).toBe(original);

    const group = resources.createBindGroup({
      layout,
      entries: [{ binding: 0, buffer }],
    });
    expect(resources.resourceCount).toBe(beforeCount + 1);
    resources.destroy(group);
    expect(resources.resourceCount).toBe(beforeCount);
    expect(resources.hasResource(group)).toBe(false);
    expect(device.destroyed).toEqual([]);
    expectEngineError(() => resources.destroy(group as unknown as BufferHandle), 'NOT_FOUND');
  });

  test('全部资源 kinds 的创建 / 销毁生命周期与 resourceCount（fake WebGPU）', () => {
    const { device, resources } = setup();
    const buffer = resources.createBuffer({ size: 16, usage: ['uniform'] });
    const texture = resources.createTexture({ width: 2, height: 2, format: 'RGBA8' });
    const sampler = resources.createSampler({});
    const { vertexShader, fragmentShader } = makeShaders(resources);
    const layout = resources.createBindGroupLayout({
      entries: [{ binding: 0, visibility: ['vertex'], kind: 'uniform-buffer' }],
    });
    const pipeline = resources.createRenderPipeline({
      vertexShader,
      fragmentShader,
      bindGroupLayouts: [layout],
    });
    const group = resources.createBindGroup({
      layout,
      entries: [{ binding: 0, buffer }],
    });
    expect(resources.resourceCount).toBe(8);

    // 销毁纹理不级联销毁引用它的 BindGroup（资源生命周期由调用方管理）。
    resources.destroy(texture);
    expect(resources.hasResource(texture)).toBe(false);
    expect(resources.hasResource(group)).toBe(true);
    expect(resources.resourceCount).toBe(7);

    for (const handle of [
      group,
      pipeline,
      layout,
      vertexShader,
      fragmentShader,
      buffer,
      sampler,
    ] as const) {
      resources.destroy(handle);
    }
    expect(resources.resourceCount).toBe(0);
    expect(resources.hasResource(group)).toBe(false);
    expect(resources.hasResource(pipeline)).toBe(false);
    expect(resources.hasResource(layout)).toBe(false);
    expect(resources.hasResource(vertexShader)).toBe(false);
    expect(resources.hasResource(fragmentShader)).toBe(false);
    expect(resources.hasResource(buffer)).toBe(false);
    expect(resources.hasResource(sampler)).toBe(false);
    // 只有 buffer 与 texture 有原生 destroy；其余仅移除引擎记录。
    expect(device.destroyed.map((record) => record.kind)).toEqual(['texture', 'buffer']);
    expectEngineError(() => resources.destroy(pipeline), 'NOT_FOUND');
    expectEngineError(() => resources.destroy(group as unknown as SamplerHandle), 'NOT_FOUND');
    expectEngineError(() => resources.destroy(texture as unknown as TextureHandle), 'NOT_FOUND');
    expectEngineError(() => resources.destroy(pipeline as unknown as PipelineHandle), 'NOT_FOUND');
    expectEngineError(() => resources.destroy(layout as unknown as BindGroupHandle), 'NOT_FOUND');
    expectEngineError(
      () => resources.destroy(vertexShader as unknown as BindGroupHandle),
      'NOT_FOUND',
    );
  });

  test('管线 / 绑定组资源表隔离：跨表 handle 一律 NOT_FOUND，不影响原资源表', () => {
    const first = setup();
    const second = setup();
    const { vertexShader, fragmentShader } = makeShaders(first.resources);
    const pipeline = first.resources.createRenderPipeline({ vertexShader, fragmentShader });
    expectEngineError(() => second.resources.destroy(pipeline), 'NOT_FOUND');
    expect(first.resources.hasResource(pipeline)).toBe(true);
    expect(second.resources.resourceCount).toBe(0);

    const layout = uniformLayout(first.resources, 0);
    const buffer = first.resources.createBuffer({ size: 16, usage: ['uniform'] });
    const group = first.resources.createBindGroup({
      layout,
      entries: [{ binding: 0, buffer }],
    });
    expectEngineError(
      () =>
        second.resources.createBindGroup({
          layout,
          entries: [{ binding: 0, buffer }],
        }),
      'NOT_FOUND',
    );
    expect(second.resources.hasResource(group)).toBe(false);
    expect(second.resources.resourceCount).toBe(0);
    expect(first.resources.hasResource(group)).toBe(true);
  });
});
