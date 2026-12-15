/**
 * ADR-0018 — RenderTarget.colorTexture 颜色纹理出口、所有权与统计边界。
 *
 * 覆盖：
 * - 屏幕 / MSAA 目标 colorTexture 为 null；离屏 sampleCount=1 目标有稳定句柄；
 * - 目标颜色纹理可绑定到 BindGroup 并通过 draw，可被 writeTexture 写入；
 * - RenderGraph 多 Pass：Pass B 通过 `input.colorTexture` 采样 Pass A 的目标；
 * - resize 后句柄稳定、元数据更新、已有 BindGroup 继续有效；
 * - device.destroy(colorTexture) 报 INVALID_ARGUMENT；所属目标销毁后句柄 NOT_FOUND；
 * - 目标颜色纹理不计入 resourcesLive / resourcesCreated / resourcesDestroyed。
 */

import { describe, expect, test } from 'bun:test';

import { EngineError } from '../packages/core/src/index';
import {
  NullGraphicsDevice,
  RenderGraph,
  type BindGroupHandle,
  type BindGroupLayoutHandle,
  type PipelineHandle,
  type RenderPass,
  type RenderTarget,
  type ResourceHandle,
  type ShaderHandle,
  type TextureHandle,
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

function createShaders(device: NullGraphicsDevice): {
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
      code: '@fragment fn fs() -> @location(0) vec4<f32> { return vec4<f32>(1.0); }',
    }),
  };
}

function createTextureLayout(device: NullGraphicsDevice): BindGroupLayoutHandle {
  return device.createBindGroupLayout({
    entries: [{ binding: 0, visibility: ['fragment'], kind: 'texture' }],
  });
}

function createDrawPipeline(
  device: NullGraphicsDevice,
  bindGroupLayouts?: readonly BindGroupLayoutHandle[],
): PipelineHandle {
  const { vertexShader, fragmentShader } = createShaders(device);
  return device.createRenderPipeline({
    vertexShader,
    fragmentShader,
    ...(bindGroupLayouts === undefined ? {} : { bindGroupLayouts }),
  });
}

describe('ADR-0018 — colorTexture 出口规则', () => {
  test('屏幕与 MSAA 目标为 null；离屏单采样目标有稳定句柄且不增加显式资源统计', () => {
    const device = new NullGraphicsDevice();
    const screen = device.getScreenRenderTarget();
    expect(screen.colorTexture).toBeNull();

    const before = device.getStats();
    const target = device.createRenderTarget({ width: 4, height: 4, colorFormat: 'RGBA8' });
    const colorTexture = target.colorTexture;
    expect(colorTexture).not.toBeNull();
    if (colorTexture === null) throw new Error('unreachable');
    expect(Number.isInteger(colorTexture as unknown as number)).toBe(true);
    // 同一目标多次读取返回同一稳定句柄。
    expect(target.colorTexture).toBe(colorTexture);

    const after = device.getStats();
    expect(after.resourcesCreated).toBe(before.resourcesCreated);
    expect(after.resourcesDestroyed).toBe(before.resourcesDestroyed);
    expect(after.resourcesLive).toBe(before.resourcesLive);
    expect(after.renderTargetsLive).toBe(before.renderTargetsLive + 1);
    expect(after.renderTargetBytes).toBe(before.renderTargetBytes + target.estimatedBytes);

    const msaaDevice = new NullGraphicsDevice({ capabilities: { msaa: 4 } });
    const msaa4 = msaaDevice.createRenderTarget({
      width: 4,
      height: 4,
      colorFormat: 'RGBA8',
      sampleCount: 4,
    });
    expect(msaa4.colorTexture).toBeNull();
    const msaa2Device = new NullGraphicsDevice({ capabilities: { msaa: 2 } });
    const msaa2 = msaa2Device.createRenderTarget({
      width: 4,
      height: 4,
      colorFormat: 'RGBA8',
      sampleCount: 2,
    });
    expect(msaa2.colorTexture).toBeNull();
  });

  test('颜色纹理元数据来自目标：RGBA16F 目标按 8 字节/像素校验 writeTexture', () => {
    const device = new NullGraphicsDevice({ capabilities: { floatRenderTarget: true } });
    const target = device.createRenderTarget({ width: 2, height: 2, colorFormat: 'RGBA16F' });
    const colorTexture = target.colorTexture;
    expect(colorTexture).not.toBeNull();
    if (colorTexture === null) throw new Error('unreachable');

    // 2×2 × 8 bytes = 32。
    expect(() => device.writeTexture(colorTexture, new Uint8Array(32))).not.toThrow();
    expectEngineError(
      () => device.writeTexture(colorTexture, new Uint8Array(31)),
      'INVALID_ARGUMENT',
    );
    expect(device.getStats().resourcesLive).toBe(0);
  });

  test('颜色纹理元数据来自目标：mipmaps / 尺寸与目标的 mip 规则一致', () => {
    const device = new NullGraphicsDevice();
    const target = device.createRenderTarget({
      width: 4,
      height: 4,
      colorFormat: 'RGBA8',
      mipmaps: true,
    });
    const colorTexture = target.colorTexture;
    if (colorTexture === null) throw new Error('离屏单采样目标应有颜色纹理');

    // mip 1 为 2×2 × 4 = 16 字节；mip 2 为 1×1 × 4 = 4 字节；mip 3 超过最大级别 2。
    expect(() =>
      device.writeTexture(colorTexture, new Uint8Array(16), { mipLevel: 1 }),
    ).not.toThrow();
    expect(() =>
      device.writeTexture(colorTexture, new Uint8Array(4), { mipLevel: 2 }),
    ).not.toThrow();
    expectEngineError(
      () => device.writeTexture(colorTexture, new Uint8Array(4), { mipLevel: 3 }),
      'INVALID_ARGUMENT',
    );
  });
});

describe('ADR-0018 — colorTexture 作为绑定纹理与写入目标', () => {
  test('BindGroup 的 texture entry 接受目标颜色纹理并可用于 draw', () => {
    const device = new NullGraphicsDevice();
    const target = device.createRenderTarget({ width: 4, height: 4, colorFormat: 'RGBA8' });
    const colorTexture = target.colorTexture;
    if (colorTexture === null) throw new Error('离屏单采样目标应有颜色纹理');

    device.writeTexture(colorTexture, new Uint8Array(64));
    const layout = createTextureLayout(device);
    const bindGroup = device.createBindGroup({
      layout,
      entries: [{ binding: 0, texture: colorTexture }],
    });
    const pipeline = createDrawPipeline(device, [layout]);

    const frame = device.beginFrame();
    const pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bindGroup);
    pass.draw(3);
    frame.endPass();
    device.submit(frame);
    device.present();
    expect(device.getStats().drawCalls).toBe(1);
  });

  test('RenderGraph 多 Pass：Pass B 通过 input.colorTexture 绑定 Pass A 写出的目标', () => {
    const device = new NullGraphicsDevice();
    const sceneTarget = device.createRenderTarget({ width: 8, height: 8, colorFormat: 'RGBA8' });
    const colorTexture = sceneTarget.colorTexture;
    if (colorTexture === null) throw new Error('离屏单采样目标应有颜色纹理');

    const layout = createTextureLayout(device);
    const plainPipeline = createDrawPipeline(device);
    const sampledPipeline = createDrawPipeline(device, [layout]);
    const createdGroups: BindGroupHandle[] = [];
    let observedInputTexture: TextureHandle | null = null;

    const passA: RenderPass = {
      name: 'pass-a',
      target: sceneTarget,
      inputs: [],
      execute: (context) => {
        context.passEncoder.setPipeline(plainPipeline);
        context.passEncoder.draw(3);
      },
    };
    const passB: RenderPass = {
      name: 'pass-b',
      target: device.getScreenRenderTarget(),
      inputs: [sceneTarget],
      execute: (context) => {
        const input = context.inputs[0] as RenderTarget;
        expect(input).toBe(sceneTarget);
        observedInputTexture = input.colorTexture;
        expect(input.colorTexture).toBe(colorTexture);
        // 测试内从 input.colorTexture 构造 BindGroup 并采样。
        const group = device.createBindGroup({
          layout,
          entries: [{ binding: 0, texture: input.colorTexture as TextureHandle }],
        });
        createdGroups.push(group);
        context.passEncoder.setPipeline(sampledPipeline);
        context.passEncoder.setBindGroup(0, group);
        context.passEncoder.draw(3);
      },
    };

    const beforeGraph = device.getStats();
    const report = new RenderGraph().addPass(passB).addPass(passA).execute(device);
    expect(report.executed).toEqual(['pass-a', 'pass-b']);
    expect(observedInputTexture as TextureHandle | null).toBe(colorTexture);
    expect(device.getStats()).toMatchObject({
      passesExecuted: 2,
      drawCalls: 2,
      framesSubmitted: 1,
      framesPresented: 1,
    });

    // 显式释放 Pass 内创建的 BindGroup。
    for (const group of createdGroups) device.destroy(group);
    expect(device.getStats().resourcesLive).toBe(beforeGraph.resourcesLive);
  });
});

describe('ADR-0018 — resize / destroy 与所有权', () => {
  test('resize 保持句柄稳定，更新写入尺寸元数据，已创建 BindGroup 继续有效', () => {
    const device = new NullGraphicsDevice();
    const target = device.createRenderTarget({ width: 4, height: 4, colorFormat: 'RGBA8' });
    const colorTexture = target.colorTexture;
    if (colorTexture === null) throw new Error('离屏单采样目标应有颜色纹理');

    expect(() => device.writeTexture(colorTexture, new Uint8Array(64))).not.toThrow();
    const layout = createTextureLayout(device);
    const bindGroup = device.createBindGroup({
      layout,
      entries: [{ binding: 0, texture: colorTexture }],
    });
    const pipeline = createDrawPipeline(device, [layout]);

    target.resize(8, 8);
    expect(target.width).toBe(8);
    expect(target.height).toBe(8);
    expect(target.colorTexture).toBe(colorTexture);
    // 旧尺寸数据已不足 8×8×4=256 字节。
    expectEngineError(
      () => device.writeTexture(colorTexture, new Uint8Array(64)),
      'INVALID_ARGUMENT',
    );
    expect(() => device.writeTexture(colorTexture, new Uint8Array(256))).not.toThrow();

    // resize 前创建的 BindGroup 仍持有同一句柄，可继续用于 draw。
    const frame = device.beginFrame();
    const pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bindGroup);
    pass.draw(3);
    frame.endPass();
    device.submit(frame);
    device.present();
    expect(device.getStats().drawCalls).toBe(1);
  });

  test('device.destroy(colorTexture) 报 INVALID_ARGUMENT；目标销毁后句柄 NOT_FOUND，统计不重复计数', () => {
    const device = new NullGraphicsDevice();
    const target = device.createRenderTarget({ width: 4, height: 4, colorFormat: 'RGBA8' });
    const colorTexture = target.colorTexture;
    if (colorTexture === null) throw new Error('离屏单采样目标应有颜色纹理');
    const layout = createTextureLayout(device);
    const bindGroup = device.createBindGroup({
      layout,
      entries: [{ binding: 0, texture: colorTexture }],
    });
    const before = device.getStats();

    const error = expectEngineError(
      () => device.destroy(colorTexture as unknown as ResourceHandle),
      'INVALID_ARGUMENT',
    );
    expect(error.hint).toContain('RenderTarget');
    // 拒绝销毁不破坏附件：仍可写入与绑定。
    expect(() => device.writeTexture(colorTexture, new Uint8Array(64))).not.toThrow();
    const secondGroup = device.createBindGroup({
      layout,
      entries: [{ binding: 0, texture: colorTexture }],
    });
    expect(device.getStats()).toMatchObject({
      resourcesCreated: before.resourcesCreated + 1,
      resourcesDestroyed: before.resourcesDestroyed,
      resourcesLive: before.resourcesLive + 1,
    });
    device.destroy(secondGroup);
    expect(device.getStats()).toMatchObject({
      resourcesCreated: before.resourcesCreated + 1,
      resourcesDestroyed: before.resourcesDestroyed + 1,
      resourcesLive: before.resourcesLive,
    });

    target.destroy();
    expect(target.destroyed).toBe(true);
    expectEngineError(
      () => device.writeTexture(colorTexture, new Uint8Array(64)),
      'NOT_FOUND',
    );
    expectEngineError(
      () =>
        device.createBindGroup({
          layout,
          entries: [{ binding: 0, texture: colorTexture }],
        }),
      'NOT_FOUND',
    );
    // 目标颜色纹理从未计入显式资源统计。
    expect(device.getStats()).toMatchObject({
      resourcesCreated: before.resourcesCreated + 1,
      resourcesDestroyed: before.resourcesDestroyed + 1,
      resourcesLive: before.resourcesLive,
    });
    expect(device.getStats().renderTargetsLive).toBe(before.renderTargetsLive - 1);
    // BindGroup 仍可显式释放。
    device.destroy(bindGroup);
  });
});
