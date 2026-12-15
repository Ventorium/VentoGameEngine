/**
 * P1 切片：L0 绑定与命令 API 测试。
 *
 * 覆盖：BindGroupLayout / BindGroup 的创建与销毁统计、Capability 如实拒绝、
 * entry 完整性与资源类型、buffer usage / offset / size 校验、Pipeline 的
 * bindGroupLayouts、PassEncoder.setBindGroup 兼容性、writeBuffer 边界、
 * viewport / scissor 参数与 Pass 生命周期。
 */

import { describe, expect, test } from 'bun:test';

import { EngineError } from '../packages/core/src/index';
import {
  NULL_GRAPHICS_LIMITS,
  NullGraphicsDevice,
  type BindGroupHandle,
  type BindGroupLayoutDesc,
  type BindGroupLayoutHandle,
  type BufferHandle,
  type GraphicsCapabilities,
  type SamplerHandle,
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

const L2_CAPS: Partial<GraphicsCapabilities> = {
  floatRenderTarget: true,
  depthTextureSampling: true,
  msaa: 4,
  mrt: 4,
  compute: true,
  storageBuffer: true,
  storageTexture: true,
  indirectDraw: true,
  timestampQuery: true,
};

function uniformLayout(device: NullGraphicsDevice): BindGroupLayoutHandle {
  return device.createBindGroupLayout({
    entries: [{ binding: 0, visibility: ['vertex'], kind: 'uniform-buffer' }],
  });
}

function uniformGroup(
  device: NullGraphicsDevice,
  layout: BindGroupLayoutHandle,
): BindGroupHandle {
  const buffer = device.createBuffer({ size: 16, usage: ['uniform'] });
  return device.createBindGroup({
    label: 'uniform-group',
    layout,
    entries: [{ binding: 0, buffer }],
  });
}

/** ADR-0016：渲染管线需要 vertex / fragment 两个独立的 ShaderHandle。 */
function shaders(device: NullGraphicsDevice): {
  readonly vertexShader: ShaderHandle;
  readonly fragmentShader: ShaderHandle;
} {
  return {
    vertexShader: device.createShader({
      language: 'wgsl',
      stage: 'vertex',
      entryPoint: 'vs',
      code: '@vertex fn vs() -> @builtin(position) vec4<f32> { return vec4<f32>(0.0); }',
    }),
    fragmentShader: device.createShader({
      language: 'wgsl',
      stage: 'fragment',
      entryPoint: 'fs',
      code: '@fragment fn fs() -> @location(0) vec4<f32> { return vec4<f32>(0.0); }',
    }),
  };
}

describe('BindGroupLayout 与 BindGroup — 创建、销毁与统计', () => {
  test('L0 可创建 uniform-buffer / texture / sampler 布局与 bind group，并计入资源统计', () => {
    const device = new NullGraphicsDevice();
    const buffer = device.createBuffer({ size: 64, usage: ['uniform'] });
    const texture = device.createTexture({ width: 8, height: 8, format: 'RGBA8' });
    const sampler = device.createSampler({});
    const layout = device.createBindGroupLayout({
      label: 'l0-layout',
      entries: [
        { binding: 0, visibility: ['vertex', 'fragment'], kind: 'uniform-buffer' },
        { binding: 1, visibility: ['fragment'], kind: 'texture' },
        { binding: 2, visibility: ['fragment'], kind: 'sampler' },
      ],
    });
    const group = device.createBindGroup({
      label: 'l0-group',
      layout,
      entries: [
        { binding: 0, buffer, offsetBytes: 16, sizeBytes: 32 },
        { binding: 1, texture },
        { binding: 2, sampler },
      ],
    });

    expect(device.getStats()).toMatchObject({
      resourcesCreated: 5,
      resourcesDestroyed: 0,
      resourcesLive: 5,
    });

    device.destroy(group);
    device.destroy(layout);
    expect(device.getStats()).toMatchObject({ resourcesLive: 3, resourcesDestroyed: 2 });
    expectEngineError(() => device.destroy(group), 'NOT_FOUND');
    expectEngineError(() => device.destroy(layout), 'NOT_FOUND');

    device.destroy(buffer);
    device.destroy(texture);
    device.destroy(sampler);
    expect(device.getStats()).toMatchObject({ resourcesLive: 0, resourcesDestroyed: 5 });
  });

  test('layout 的 binding / visibility / kind 非法声明报 INVALID_ARGUMENT，失败不计数', () => {
    const device = new NullGraphicsDevice();
    const invalidLayouts: BindGroupLayoutDesc[] = [
      { entries: [{ binding: -1, visibility: ['vertex'], kind: 'uniform-buffer' }] },
      { entries: [{ binding: 1.5, visibility: ['vertex'], kind: 'uniform-buffer' }] },
      {
        entries: [
          { binding: 0, visibility: ['vertex'], kind: 'uniform-buffer' },
          { binding: 0, visibility: ['fragment'], kind: 'sampler' },
        ],
      },
      { entries: [{ binding: 0, visibility: [], kind: 'uniform-buffer' }] },
      {
        entries: [
          { binding: 0, visibility: ['geometry' as never], kind: 'uniform-buffer' },
        ],
      },
      { entries: [{ binding: 0, visibility: ['vertex'], kind: 'uniform' as never }] },
    ];
    for (const desc of invalidLayouts) {
      expectEngineError(() => device.createBindGroupLayout(desc), 'INVALID_ARGUMENT');
    }
    expectEngineError(
      () => device.createBindGroupLayout({ entries: 'not-an-array' as never }),
      'INVALID_ARGUMENT',
    );
    expect(device.getStats().resourcesCreated).toBe(0);
  });

  test('capability 不足时拒绝 compute 可见性与 storage 布局，L2 才可创建', () => {
    const l0 = new NullGraphicsDevice();
    const l0Layouts: BindGroupLayoutDesc[] = [
      { entries: [{ binding: 0, visibility: ['compute'], kind: 'uniform-buffer' }] },
      { entries: [{ binding: 0, visibility: ['vertex'], kind: 'storage-buffer' }] },
      { entries: [{ binding: 0, visibility: ['fragment'], kind: 'storage-texture' }] },
    ];
    for (const desc of l0Layouts) {
      expectEngineError(() => l0.createBindGroupLayout(desc), 'CAPABILITY_UNAVAILABLE');
    }
    expect(l0.getStats().resourcesCreated).toBe(0);

    const l2 = new NullGraphicsDevice({ capabilities: L2_CAPS });
    expect(l2.featureLevel).toBe(2);
    const layout = l2.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: ['compute'], kind: 'uniform-buffer' },
        { binding: 1, visibility: ['compute'], kind: 'storage-buffer' },
        { binding: 2, visibility: ['fragment'], kind: 'storage-texture' },
      ],
    });
    expect(layout).toBeGreaterThan(0);
    expect(l2.getStats().resourcesCreated).toBe(1);

    // 单项能力独立判断：只有 storageBuffer 时仍不能声明 compute / storage-texture。
    const partial = new NullGraphicsDevice({ capabilities: { storageBuffer: true } });
    expect(() =>
      partial.createBindGroupLayout({
        entries: [{ binding: 0, visibility: ['vertex'], kind: 'storage-buffer' }],
      }),
    ).not.toThrow();
    expectEngineError(
      () =>
        partial.createBindGroupLayout({
          entries: [{ binding: 0, visibility: ['compute'], kind: 'uniform-buffer' }],
        }),
      'CAPABILITY_UNAVAILABLE',
    );
    expectEngineError(
      () =>
        partial.createBindGroupLayout({
          entries: [{ binding: 0, visibility: ['fragment'], kind: 'storage-texture' }],
        }),
      'CAPABILITY_UNAVAILABLE',
    );
  });

  test('storage 用途的 Texture 在 L0 被拒绝，L2 可创建', () => {
    const l0 = new NullGraphicsDevice();
    expectEngineError(
      () =>
        l0.createTexture({
          width: 4,
          height: 4,
          format: 'RGBA8',
          usage: ['storage'],
        }),
      'CAPABILITY_UNAVAILABLE',
    );
    const l2 = new NullGraphicsDevice({ capabilities: L2_CAPS });
    expect(() =>
      l2.createTexture({ width: 4, height: 4, format: 'RGBA8', usage: ['storage'] }),
    ).not.toThrow();
  });
});

describe('BindGroup — entry 完整性、资源类型与区间', () => {
  test('entry 缺失、多余、重复、资源类型错误都报 INVALID_ARGUMENT', () => {
    const device = new NullGraphicsDevice();
    const buffer = device.createBuffer({ size: 64, usage: ['uniform'] });
    const texture = device.createTexture({ width: 8, height: 8, format: 'RGBA8' });
    const sampler = device.createSampler({});
    const layout = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: ['vertex'], kind: 'uniform-buffer' },
        { binding: 1, visibility: ['fragment'], kind: 'texture' },
      ],
    });

    // 缺失
    expectEngineError(
      () => device.createBindGroup({ layout, entries: [{ binding: 0, buffer }] }),
      'INVALID_ARGUMENT',
    );
    // 多余
    expectEngineError(
      () =>
        device.createBindGroup({
          layout,
          entries: [
            { binding: 0, buffer },
            { binding: 1, texture },
            { binding: 2, sampler },
          ],
        }),
      'INVALID_ARGUMENT',
    );
    // 重复
    expectEngineError(
      () =>
        device.createBindGroup({
          layout,
          entries: [
            { binding: 0, buffer },
            { binding: 0, buffer },
            { binding: 1, texture },
          ],
        }),
      'INVALID_ARGUMENT',
    );
    // 资源分支与 layout kind 不匹配
    expectEngineError(
      () =>
        device.createBindGroup({
          layout,
          entries: [
            { binding: 0, texture },
            { binding: 1, texture },
          ],
        }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        device.createBindGroup({
          layout,
          entries: [
            { binding: 0, buffer },
            { binding: 1, buffer },
          ],
        }),
      'INVALID_ARGUMENT',
    );
    // 句柄本身类型错误
    expectEngineError(
      () =>
        device.createBindGroup({
          layout,
          entries: [
            { binding: 0, buffer: sampler as unknown as BufferHandle },
            { binding: 1, texture },
          ],
        }),
      'INVALID_ARGUMENT',
    );
    // layout 句柄类型错误 / 不存在
    expectEngineError(
      () =>
        device.createBindGroup({
          layout: buffer as unknown as BindGroupLayoutHandle,
          entries: [],
        }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        device.createBindGroup({
          layout: 999999 as BindGroupLayoutHandle,
          entries: [],
        }),
      'NOT_FOUND',
    );

    // 失败不产生 bind group 资源
    expect(device.getStats().resourcesCreated).toBe(4);
    expect(device.getStats().resourcesLive).toBe(4);
  });

  test('uniform-buffer / storage-buffer 校验 buffer usage，texture / sampler 校验资源关系', () => {
    const device = new NullGraphicsDevice();
    const vertexBuffer = device.createBuffer({ size: 32, usage: ['vertex'] });
    const uniformBuffer = device.createBuffer({ size: 32, usage: ['uniform'] });
    const uniformGroupLayout = uniformLayout(device);
    expectEngineError(
      () =>
        device.createBindGroup({
          layout: uniformGroupLayout,
          entries: [{ binding: 0, buffer: vertexBuffer }],
        }),
      'INVALID_ARGUMENT',
    );
    expect(() =>
      device.createBindGroup({
        layout: uniformGroupLayout,
        entries: [{ binding: 0, buffer: uniformBuffer }],
      }),
    ).not.toThrow();

    const samplerLayout = device.createBindGroupLayout({
      entries: [{ binding: 0, visibility: ['fragment'], kind: 'sampler' }],
    });
    expectEngineError(
      () =>
        device.createBindGroup({
          layout: samplerLayout,
          entries: [{ binding: 0, sampler: uniformBuffer as unknown as SamplerHandle }],
        }),
      'INVALID_ARGUMENT',
    );

    const textureLayout = device.createBindGroupLayout({
      entries: [{ binding: 0, visibility: ['fragment'], kind: 'texture' }],
    });
    const renderTargetTexture = device.createTexture({
      width: 8,
      height: 8,
      format: 'RGBA8',
      usage: ['render-target'],
    });
    expectEngineError(
      () =>
        device.createBindGroup({
          layout: textureLayout,
          entries: [{ binding: 0, texture: renderTargetTexture }],
        }),
      'INVALID_ARGUMENT',
    );

    // L2：storage-buffer 要求 usage 含 storage；storage-texture 要求 usage 含 storage。
    const l2 = new NullGraphicsDevice({ capabilities: L2_CAPS });
    const storageBufferLayout = l2.createBindGroupLayout({
      entries: [{ binding: 0, visibility: ['compute'], kind: 'storage-buffer' }],
    });
    const notStorageBuffer = l2.createBuffer({ size: 64, usage: ['uniform'] });
    expectEngineError(
      () =>
        l2.createBindGroup({
          layout: storageBufferLayout,
          entries: [{ binding: 0, buffer: notStorageBuffer }],
        }),
      'INVALID_ARGUMENT',
    );
    const storageBuffer = l2.createBuffer({ size: 64, usage: ['storage'] });
    expect(() =>
      l2.createBindGroup({
        layout: storageBufferLayout,
        entries: [{ binding: 0, buffer: storageBuffer }],
      }),
    ).not.toThrow();

    const storageTextureLayout = l2.createBindGroupLayout({
      entries: [{ binding: 0, visibility: ['fragment'], kind: 'storage-texture' }],
    });
    const sampledTexture = l2.createTexture({ width: 8, height: 8, format: 'RGBA8' });
    expectEngineError(
      () =>
        l2.createBindGroup({
          layout: storageTextureLayout,
          entries: [{ binding: 0, texture: sampledTexture }],
        }),
      'INVALID_ARGUMENT',
    );
    const storageTexture = l2.createTexture({
      width: 8,
      height: 8,
      format: 'RGBA8',
      usage: ['storage'],
    });
    expect(() =>
      l2.createBindGroup({
        layout: storageTextureLayout,
        entries: [{ binding: 0, texture: storageTexture }],
      }),
    ).not.toThrow();
  });

  test('buffer 绑定 offsetBytes / sizeBytes 边界与省略规则', () => {
    const device = new NullGraphicsDevice();
    const buffer = device.createBuffer({ size: 64, usage: ['uniform'] });
    const layout = uniformLayout(device);

    const validRanges: Array<{ offsetBytes?: number; sizeBytes?: number }> = [
      {},
      { offsetBytes: 16, sizeBytes: 32 },
      { offsetBytes: 16 },
      { offsetBytes: 63, sizeBytes: 1 },
    ];
    for (const range of validRanges) {
      expect(() =>
        device.createBindGroup({
          layout,
          entries: [{ binding: 0, buffer, ...range }],
        }),
      ).not.toThrow();
    }

    const invalidRanges: Array<{ offsetBytes?: number; sizeBytes?: number }> = [
      { offsetBytes: -1 },
      { offsetBytes: 1.5 },
      { offsetBytes: 65 },
      { offsetBytes: 64 },
      { offsetBytes: 64, sizeBytes: 1 },
      { offsetBytes: 60, sizeBytes: 8 },
      { sizeBytes: 0 },
      { offsetBytes: 0, sizeBytes: -1 },
      { offsetBytes: 0, sizeBytes: 1.5 },
      { offsetBytes: 63, sizeBytes: 2 },
    ];
    for (const range of invalidRanges) {
      expectEngineError(
        () =>
          device.createBindGroup({
            layout,
            entries: [{ binding: 0, buffer, ...range }],
          }),
        'INVALID_ARGUMENT',
      );
    }
  });
});

describe('RenderPipeline — bindGroupLayouts', () => {
  test('管线声明 bindGroupLayouts，句柄类型错误与未知句柄被拒绝', () => {
    const device = new NullGraphicsDevice();
    const shaderHandles = shaders(device);
    const layout = uniformLayout(device);
    const buffer = device.createBuffer({ size: 16, usage: ['uniform'] });
    const group = device.createBindGroup({
      layout,
      entries: [{ binding: 0, buffer }],
    });

    expect(() =>
      device.createRenderPipeline({ ...shaderHandles, bindGroupLayouts: [layout] }),
    ).not.toThrow();

    expectEngineError(
      () =>
        device.createRenderPipeline({
          ...shaderHandles,
          bindGroupLayouts: [buffer as unknown as BindGroupLayoutHandle],
        }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        device.createRenderPipeline({
          ...shaderHandles,
          bindGroupLayouts: [group as unknown as BindGroupLayoutHandle],
        }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        device.createRenderPipeline({
          ...shaderHandles,
          bindGroupLayouts: [999999 as BindGroupLayoutHandle],
        }),
      'NOT_FOUND',
    );
    expectEngineError(
      () =>
        device.createRenderPipeline({
          ...shaderHandles,
          bindGroupLayouts: layout as never,
        }),
      'INVALID_ARGUMENT',
    );

    expect(device.getStats().resourcesCreated).toBe(6);
    expect(device.getStats().resourcesLive).toBe(6);
  });

  test('bindGroupLayouts 数量不能超过 limits.maxBindGroups', () => {
    const device = new NullGraphicsDevice({ limits: { maxBindGroups: 2 } });
    const shaderHandles = shaders(device);
    const layouts = [uniformLayout(device), uniformLayout(device), uniformLayout(device)];

    expect(() =>
      device.createRenderPipeline({ ...shaderHandles, bindGroupLayouts: layouts.slice(0, 2) }),
    ).not.toThrow();
    expectEngineError(
      () => device.createRenderPipeline({ ...shaderHandles, bindGroupLayouts: layouts }),
      'INVALID_ARGUMENT',
    );
    expect(device.getStats().resourcesLive).toBe(6);
  });
});

describe('PassEncoder — setBindGroup 与管线布局兼容性', () => {
  test('先 setPipeline 后 setBindGroup、先 setBindGroup 后 setPipeline 都校验 layout 匹配', () => {
    const device = new NullGraphicsDevice();
    const layoutA = uniformLayout(device);
    const layoutB = uniformLayout(device);
    const groupA = uniformGroup(device, layoutA);
    const groupB = uniformGroup(device, layoutB);
    const pipeline = device.createRenderPipeline({
      ...shaders(device),
      bindGroupLayouts: [layoutA],
    });

    // 先 setPipeline：错误布局被拒绝，原绑定保持不变，draw 仍可用。
    let frame = device.beginFrame();
    let pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
    pass.setPipeline(pipeline);
    expect(() => pass.setBindGroup(0, groupA)).not.toThrow();
    expectEngineError(() => pass.setBindGroup(0, groupB), 'INVALID_ARGUMENT');
    expect(() => pass.draw(3)).not.toThrow();
    frame.endPass();
    device.submit(frame);
    device.present();

    // 先 setBindGroup：匹配的布局可以随后 setPipeline。
    frame = device.beginFrame();
    pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
    pass.setBindGroup(0, groupA);
    expect(() => pass.setPipeline(pipeline)).not.toThrow();
    expect(() => pass.draw(3)).not.toThrow();
    frame.endPass();
    device.submit(frame);
    device.present();

    // 先 setBindGroup（不匹配）后 setPipeline：setPipeline 被拒绝，管线保持未设置。
    frame = device.beginFrame();
    pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
    pass.setBindGroup(0, groupB);
    expectEngineError(() => pass.setPipeline(pipeline), 'INVALID_ARGUMENT');
    expectEngineError(() => pass.draw(3), 'INVALID_STATE');
    frame.endPass();
    device.submit(frame);
    device.present();

    expect(device.getStats().drawCalls).toBe(2);
  });

  test('按 group index 校验：同一 layout 在其他 index 上不匹配，超出管线声明的 index 被拒绝', () => {
    const device = new NullGraphicsDevice();
    const layoutA = uniformLayout(device);
    const layoutB = uniformLayout(device);
    const groupA = uniformGroup(device, layoutA);
    const groupB = uniformGroup(device, layoutB);
    const pipeline = device.createRenderPipeline({
      ...shaders(device),
      bindGroupLayouts: [layoutA, layoutB],
    });

    let frame = device.beginFrame();
    let pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
    pass.setPipeline(pipeline);
    expectEngineError(() => pass.setBindGroup(0, groupB), 'INVALID_ARGUMENT');
    expect(() => pass.setBindGroup(1, groupB)).not.toThrow();
    expect(() => pass.setBindGroup(0, groupA)).not.toThrow();
    frame.endPass();
    device.submit(frame);
    device.present();

    // 管线只声明 index 0；index 2 超出声明范围，必须拒绝。
    const singleLayoutPipeline = device.createRenderPipeline({
      ...shaders(device),
      bindGroupLayouts: [layoutA],
    });
    frame = device.beginFrame();
    pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
    pass.setPipeline(singleLayoutPipeline);
    expectEngineError(() => pass.setBindGroup(2, groupB), 'INVALID_ARGUMENT');
    frame.endPass();
    device.submit(frame);
    device.present();
  });

  test('setBindGroup 的 index / 句柄校验与 Pass 生命周期', () => {
    const device = new NullGraphicsDevice({ limits: { maxBindGroups: 2 } });
    const layout = uniformLayout(device);
    const group = uniformGroup(device, layout);
    const buffer = device.createBuffer({ size: 8, usage: ['uniform'] });

    const frame = device.beginFrame();
    const pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
    expectEngineError(() => pass.setBindGroup(-1, group), 'INVALID_ARGUMENT');
    expectEngineError(() => pass.setBindGroup(1.5, group), 'INVALID_ARGUMENT');
    expectEngineError(() => pass.setBindGroup(2, group), 'INVALID_ARGUMENT');
    expect(() => pass.setBindGroup(1, group)).not.toThrow();
    expectEngineError(
      () => pass.setBindGroup(0, layout as unknown as BindGroupHandle),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => pass.setBindGroup(0, buffer as unknown as BindGroupHandle),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => pass.setBindGroup(0, 999999 as BindGroupHandle),
      'NOT_FOUND',
    );
    device.destroy(group);
    expectEngineError(() => pass.setBindGroup(0, group), 'NOT_FOUND');
    frame.endPass();
    expectEngineError(() => pass.setBindGroup(0, group), 'INVALID_STATE');
    device.submit(frame);
    device.present();
  });

  test('draw / drawIndexed 前必须绑定管线声明的全部 bind group 槽位', () => {
    const device = new NullGraphicsDevice();
    const layoutA = uniformLayout(device);
    const layoutB = uniformLayout(device);
    const groupA = uniformGroup(device, layoutA);
    const groupB = uniformGroup(device, layoutB);
    const pipeline = device.createRenderPipeline({
      ...shaders(device),
      bindGroupLayouts: [layoutA, layoutB],
    });
    const indexBuffer = device.createBuffer({ size: 16, usage: ['index'] });

    const frame = device.beginFrame();
    const pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
    pass.setPipeline(pipeline);
    expectEngineError(() => pass.draw(3), 'INVALID_STATE');
    expectEngineError(() => pass.drawIndexed(3), 'INVALID_STATE');
    pass.setBindGroup(0, groupA);
    expectEngineError(() => pass.draw(3), 'INVALID_STATE');
    pass.setBindGroup(1, groupB);
    expect(() => pass.draw(3)).not.toThrow();
    // 有了 bind group 仍需 index buffer 才能 drawIndexed。
    expectEngineError(() => pass.drawIndexed(3), 'INVALID_STATE');
    pass.setIndexBuffer(indexBuffer, 'uint16');
    expect(() => pass.drawIndexed(3)).not.toThrow();
    frame.endPass();
    device.submit(frame);
    device.present();
    expect(device.getStats().drawCalls).toBe(2);
  });

  test('管线未声明任何布局时拒绝绑定 BindGroup，但 draw 仍可用', () => {
    const device = new NullGraphicsDevice();
    const layout = uniformLayout(device);
    const group = uniformGroup(device, layout);
    const pipeline = device.createRenderPipeline(shaders(device));

    const frame = device.beginFrame();
    const pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
    pass.setPipeline(pipeline);
    expectEngineError(() => pass.setBindGroup(0, group), 'INVALID_ARGUMENT');
    expectEngineError(() => pass.setBindGroup(1, group), 'INVALID_ARGUMENT');
    expect(() => pass.draw(3)).not.toThrow();
    frame.endPass();
    device.submit(frame);
    device.present();
  });

  test('setPipeline 拒绝超出新管线布局数量的已绑定槽位，失败保持原管线与绑定', () => {
    const device = new NullGraphicsDevice();
    const layoutA = uniformLayout(device);
    const layoutB = uniformLayout(device);
    const groupA = uniformGroup(device, layoutA);
    const groupB = uniformGroup(device, layoutB);
    const twoLayouts = device.createRenderPipeline({
      ...shaders(device),
      bindGroupLayouts: [layoutA, layoutB],
    });
    const oneLayout = device.createRenderPipeline({
      ...shaders(device),
      bindGroupLayouts: [layoutA],
    });
    const noLayouts = device.createRenderPipeline(shaders(device));

    const frame = device.beginFrame();
    const pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
    pass.setBindGroup(0, groupA);
    pass.setBindGroup(1, groupB);
    expect(() => pass.setPipeline(twoLayouts)).not.toThrow();
    expectEngineError(() => pass.setPipeline(oneLayout), 'INVALID_ARGUMENT');
    expectEngineError(() => pass.setPipeline(noLayouts), 'INVALID_ARGUMENT');
    // 原管线与原绑定保持不变，draw 仍满足完整性检查。
    expect(() => pass.draw(3)).not.toThrow();
    expectEngineError(() => pass.setBindGroup(2, groupA), 'INVALID_ARGUMENT');
    frame.endPass();
    device.submit(frame);
    device.present();
  });

  test('GraphicsLimits.maxBindGroups 默认 4 且可覆盖', () => {
    expect(NULL_GRAPHICS_LIMITS.maxBindGroups).toBe(4);
    expect(new NullGraphicsDevice().limits.maxBindGroups).toBe(4);
    expect(new NullGraphicsDevice({ limits: { maxBindGroups: 2 } }).limits.maxBindGroups).toBe(2);
  });
});

describe('PassEncoder — viewport / scissor', () => {
  test('setViewport / setScissorRect 校验有限数字与尺寸约束', () => {
    const device = new NullGraphicsDevice();
    const frame = device.beginFrame();
    const pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });

    expect(() => pass.setViewport(0, 0, 1280, 720)).not.toThrow();
    expect(() => pass.setViewport(10.5, 20.5, 64, 32)).not.toThrow();
    expect(() => pass.setScissorRect(0, 0, 1280, 720)).not.toThrow();
    expect(() => pass.setScissorRect(8, 8, 0, 0)).not.toThrow();

    const badViewports: Array<[number, number, number, number]> = [
      [Number.NaN, 0, 1, 1],
      [0, Number.POSITIVE_INFINITY, 1, 1],
      [0, 0, 0, 1],
      [0, 0, 1, 0],
      [0, 0, -1, 1],
      [0, 0, 1, -1],
      [0, 0, Number.NaN, 1],
    ];
    for (const [x, y, width, height] of badViewports) {
      expectEngineError(() => pass.setViewport(x, y, width, height), 'INVALID_ARGUMENT');
    }
    expectEngineError(
      () => pass.setViewport('0' as never, 0, 1, 1),
      'INVALID_ARGUMENT',
    );

    const badScissors: Array<[number, number, number, number]> = [
      [Number.NaN, 0, 1, 1],
      [0, Number.POSITIVE_INFINITY, 1, 1],
      [0, 0, -1, 1],
      [0, 0, 1, -1],
      [0, 0, Number.NaN, 1],
      [0, 0, 1, Number.POSITIVE_INFINITY],
    ];
    for (const [x, y, width, height] of badScissors) {
      expectEngineError(() => pass.setScissorRect(x, y, width, height), 'INVALID_ARGUMENT');
    }
    expectEngineError(
      () => pass.setScissorRect(0, 0, 1, '1' as never),
      'INVALID_ARGUMENT',
    );

    frame.endPass();
    expectEngineError(() => pass.setViewport(0, 0, 1, 1), 'INVALID_STATE');
    expectEngineError(() => pass.setScissorRect(0, 0, 1, 1), 'INVALID_STATE');
    device.submit(frame);
    device.present();
  });

  test('viewport / scissor 不参与绘制统计', () => {
    const device = new NullGraphicsDevice();
    const pipeline = device.createRenderPipeline(shaders(device));
    const frame = device.beginFrame();
    const pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
    pass.setPipeline(pipeline);
    pass.setViewport(0, 0, 64, 64);
    pass.setScissorRect(0, 0, 64, 64);
    expect(device.getStats().drawCalls).toBe(0);
    expect(device.getStats().vertices).toBe(0);
    pass.draw(3);
    frame.endPass();
    device.submit(frame);
    device.present();
    expect(device.getStats()).toMatchObject({
      drawCalls: 1,
      vertices: 3,
      instances: 1,
    });
  });
});

describe('GraphicsDevice — writeBuffer', () => {
  test('writeBuffer 接受 ArrayBuffer 与 ArrayBufferView，并严格校验范围', () => {
    const device = new NullGraphicsDevice();
    const buffer = device.createBuffer({ size: 32, usage: ['uniform'] });

    expect(() => device.writeBuffer(buffer, new Uint8Array(16))).not.toThrow();
    expect(() => device.writeBuffer(buffer, new Uint8Array(16), 16)).not.toThrow();
    expect(() => device.writeBuffer(buffer, new ArrayBuffer(8), 24)).not.toThrow();
    expect(() => device.writeBuffer(buffer, new DataView(new ArrayBuffer(4)), 28)).not.toThrow();
    expect(() => device.writeBuffer(buffer, new Uint8Array(0), 32)).not.toThrow();
    expect(() => device.writeBuffer(buffer, new Uint16Array(4), 0)).not.toThrow();

    expectEngineError(
      () => device.writeBuffer(buffer, new Uint8Array(1), 32),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => device.writeBuffer(buffer, new Uint8Array(4), 30),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => device.writeBuffer(buffer, new Uint8Array(0), 33),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => device.writeBuffer(buffer, new Uint8Array(16), -1),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => device.writeBuffer(buffer, new Uint8Array(16), 1.5),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => device.writeBuffer(buffer, new Uint8Array(16), Number.NaN),
      'INVALID_ARGUMENT',
    );
  });

  test('writeBuffer 拒绝非法 data 类型与错误资源句柄', () => {
    const device = new NullGraphicsDevice();
    const buffer = device.createBuffer({ size: 16, usage: ['uniform'] });
    const texture = device.createTexture({ width: 4, height: 4, format: 'RGBA8' });

    const badData: unknown[] = ['abc', null, undefined, 42, { byteLength: 4 }, {}];
    for (const data of badData) {
      expectEngineError(
        () => device.writeBuffer(buffer, data as ArrayBuffer),
        'INVALID_ARGUMENT',
      );
    }
    expectEngineError(
      () =>
        device.writeBuffer(
          texture as unknown as BufferHandle,
          new Uint8Array(4),
        ),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => device.writeBuffer(999999 as BufferHandle, new Uint8Array(4)),
      'NOT_FOUND',
    );

    device.destroy(buffer);
    expectEngineError(
      () => device.writeBuffer(buffer, new Uint8Array(4)),
      'NOT_FOUND',
    );
  });
});
