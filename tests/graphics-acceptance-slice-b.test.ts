/**
 * P1 切片 B 独立验收测试（全部从公共入口导入）。
 *
 * 覆盖：
 * - 端到端：NullGraphicsDevice（L0）+ BindGroupLayout / BindGroup + Pipeline +
 *   writeBuffer + PassEncoder 绑定与绘制 + RenderGraph.execute + L1 Pass 降级 +
 *   TransientTargetPool 跨帧 acquire / release；
 * - layout 兼容性失败时保留原有绑定 / 管线状态；
 * - writeBuffer 对 TypedArray / DataView / ArrayBuffer / 带 byteOffset 子视图的边界校验；
 * - TransientTargetPool 连续多帧复用、未使用目标显式销毁与统计一致性。
 */

import { describe, expect, test } from 'bun:test';

import { EngineError, EventBus } from '../packages/core/src/index';
import {
  estimateRenderTargetBytes,
  NULL_GRAPHICS_LIMITS,
  NullGraphicsDevice,
  RenderGraph,
  TransientTargetPool,
  type BindGroupDesc,
  type BindGroupEntry,
  type BindGroupHandle,
  type BindGroupLayoutDesc,
  type BindGroupLayoutEntry,
  type BindGroupLayoutEntryKind,
  type BindGroupLayoutHandle,
  type BufferHandle,
  type FrameEncoder,
  type GraphicsDegradedEvent,
  type GraphicsEvents,
  type GraphicsLimits,
  type PassEncoder,
  type PipelineDesc,
  type RenderPass,
  type RenderTarget,
  type ShaderStage,
  type TransientTargetPoolStats,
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

describe('P1 切片 B — 公共入口端到端验收', () => {
  test('L0 设备上完成绑定、写入、绘制、RenderGraph 降级与 TransientTargetPool 跨帧复用', () => {
    const device = new NullGraphicsDevice();
    expect(device.featureLevel).toBe(0);
    const limits: GraphicsLimits = device.limits;
    expect(limits.maxBindGroups).toBe(4);
    expect(NULL_GRAPHICS_LIMITS.maxBindGroups).toBe(4);

    const stages: readonly ShaderStage[] = ['vertex', 'fragment'];
    const uniformKind: BindGroupLayoutEntryKind = 'uniform-buffer';
    const uniformEntry: BindGroupLayoutEntry = {
      binding: 0,
      visibility: stages,
      kind: uniformKind,
    };
    const layoutDesc: BindGroupLayoutDesc = {
      label: 'acceptance-layout',
      entries: [
        uniformEntry,
        { binding: 1, visibility: ['fragment'], kind: 'texture' },
        { binding: 2, visibility: ['fragment'], kind: 'sampler' },
      ],
    };
    const layout: BindGroupLayoutHandle = device.createBindGroupLayout(layoutDesc);

    const uniformBuffer = device.createBuffer({ size: 64, usage: ['uniform'] });
    // TypedArray / 带 byteOffset 的子视图 / DataView / ArrayBuffer，均按 byteLength 校验。
    device.writeBuffer(uniformBuffer, new Float32Array([1, 2, 3, 4]));
    device.writeBuffer(uniformBuffer, new Uint8Array(new ArrayBuffer(8), 2, 4), 16);
    device.writeBuffer(uniformBuffer, new DataView(new ArrayBuffer(4)), 60);

    const texture = device.createTexture({ width: 8, height: 8, format: 'RGBA8' });
    const sampler = device.createSampler({});
    const bindGroupEntries: readonly BindGroupEntry[] = [
      { binding: 0, buffer: uniformBuffer, offsetBytes: 0, sizeBytes: 16 },
      { binding: 1, texture },
      { binding: 2, sampler },
    ];
    const bindGroupDesc: BindGroupDesc = {
      label: 'acceptance-group',
      layout,
      entries: bindGroupEntries,
    };
    const bindGroup: BindGroupHandle = device.createBindGroup(bindGroupDesc);

    const shaderCode =
      '@vertex fn vs() -> @builtin(position) vec4<f32> { return vec4<f32>(0.0); }' +
      '@fragment fn fs() -> @location(0) vec4<f32> { return vec4<f32>(1.0); }';
    const vertexShader = device.createShader({
      language: 'wgsl',
      stage: 'vertex',
      entryPoint: 'vs',
      code: shaderCode,
    });
    const fragmentShader = device.createShader({
      language: 'wgsl',
      stage: 'fragment',
      entryPoint: 'fs',
      code: shaderCode,
    });
    const pipelineDesc: PipelineDesc = { vertexShader, fragmentShader, bindGroupLayouts: [layout] };
    const pipeline = device.createRenderPipeline(pipelineDesc);

    const vertices = device.createBuffer({ size: 36, usage: ['vertex'] });
    const indices = device.createBuffer({ size: 12, usage: ['index'] });
    device.writeBuffer(vertices, new Float32Array(9));
    device.writeBuffer(indices, new Uint16Array(6));

    const drawScene = (pass: PassEncoder): void => {
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, bindGroup);
      pass.setVertexBuffer(0, vertices);
      pass.setIndexBuffer(indices, 'uint16');
      pass.setViewport(0, 0, 64, 64);
      pass.setScissorRect(0, 0, 64, 64);
      pass.draw(3);
      pass.drawIndexed(6);
    };

    const pool = new TransientTargetPool(device);
    const transientDesc = { width: 64, height: 64, colorFormat: 'RGBA8' as const };
    const transientBytes = estimateRenderTargetBytes(transientDesc);
    const degradations: GraphicsDegradedEvent[] = [];
    const events = new EventBus<GraphicsEvents>();
    events.on('GRAPHICS_FEATURE_DEGRADED', (event) => degradations.push(event));

    // 第 1 帧：池内 acquire 临时目标 → RenderGraph 在该帧上执行 → 归还。
    pool.beginFrame();
    const first = pool.acquire(transientDesc);
    expect(first.isScreen).toBe(false);
    const fallback: RenderPass = {
      name: 'scene-l0',
      target: first,
      inputs: [],
      minFeatureLevel: 0,
      execute: (context) => drawScene(context.passEncoder),
    };
    const hdrPass: RenderPass = {
      name: 'scene-hdr',
      feature: 'hdr-scene',
      target: first,
      inputs: [],
      minFeatureLevel: 1,
      fallback,
      execute: () => {
        throw new Error('L1 实现在 L0 设备上不应执行');
      },
    };
    const graph = new RenderGraph({ events }).addPass(hdrPass);
    const firstReport = graph.execute(device);
    pool.release(first);
    pool.endFrame();

    expect(firstReport.executed).toEqual(['scene-hdr']);
    expect(firstReport.degradations).toHaveLength(1);
    expect(degradations).toHaveLength(1);
    expect(degradations[0]).toMatchObject({
      pass: 'scene-hdr',
      feature: 'hdr-scene',
      requiredFeatureLevel: 1,
      availableFeatureLevel: 0,
      backend: 'null',
      fallbackPass: 'scene-l0',
    });

    // 第 2 帧：相同描述符必须复用同一目标对象；降级事件按签名去重。
    pool.beginFrame();
    const second = pool.acquire(transientDesc);
    expect(second).toBe(first);
    const secondReport = graph.execute(device);
    pool.release(second);
    pool.endFrame();
    expect(secondReport.executed).toEqual(['scene-hdr']);
    expect(degradations).toHaveLength(1);

    const poolStats: TransientTargetPoolStats = pool.getStats();
    expect(poolStats).toEqual({
      frameOpen: false,
      live: 1,
      bytes: transientBytes,
      inUse: 0,
      created: 1,
      reused: 1,
      released: 2,
      destroyed: 0,
      disposed: false,
    });
    expect(device.getStats()).toMatchObject({
      framesStarted: 2,
      framesSubmitted: 2,
      framesPresented: 2,
      passesExecuted: 2,
      drawCalls: 4,
      vertices: 18,
      instances: 4,
      resourcesCreated: 10,
      resourcesDestroyed: 0,
      resourcesLive: 10,
      renderTargetsLive: 2,
    });

    // 显式释放：池销毁临时目标，设备销毁全部资源与屏幕目标。
    pool.dispose();
    expect(pool.getStats()).toEqual({
      frameOpen: false,
      live: 0,
      bytes: 0,
      inUse: 0,
      created: 1,
      reused: 1,
      released: 2,
      destroyed: 1,
      disposed: true,
    });
    expect(first.estimatedBytes).toBe(0);

    device.destroy(bindGroup);
    device.destroy(layout);
    device.destroy(uniformBuffer);
    device.destroy(texture);
    device.destroy(sampler);
    device.destroy(vertexShader);
    device.destroy(fragmentShader);
    device.destroy(pipeline);
    device.destroy(vertices);
    device.destroy(indices);
    device.getScreenRenderTarget().destroy();
    expect(device.getStats()).toMatchObject({
      resourcesLive: 0,
      resourcesDestroyed: 10,
      renderTargetsLive: 0,
    });
  });
});

describe('P1 切片 B — 命令 API 边界', () => {
  test('layout 兼容性失败时保留原绑定组与原管线，draw 仍有效', () => {
    const device = new NullGraphicsDevice();
    const shaderHandles = {
      vertexShader: device.createShader({
        language: 'wgsl',
        stage: 'vertex' as const,
        entryPoint: 'main',
        code: 'fn main() {}',
      }),
      fragmentShader: device.createShader({
        language: 'wgsl',
        stage: 'fragment' as const,
        entryPoint: 'main',
        code: 'fn main() {}',
      }),
    };
    const makeLayout = (label: string): BindGroupLayoutHandle =>
      device.createBindGroupLayout({
        label,
        entries: [{ binding: 0, visibility: ['vertex'], kind: 'uniform-buffer' }],
      });
    const layoutA = makeLayout('layout-a');
    const layoutB = makeLayout('layout-b');
    const bufferA = device.createBuffer({ size: 16, usage: ['uniform'] });
    const bufferB = device.createBuffer({ size: 16, usage: ['uniform'] });
    const groupA = device.createBindGroup({
      layout: layoutA,
      entries: [{ binding: 0, buffer: bufferA }],
    });
    const groupB = device.createBindGroup({
      layout: layoutB,
      entries: [{ binding: 0, buffer: bufferB }],
    });
    const pipelineA = device.createRenderPipeline({ ...shaderHandles, bindGroupLayouts: [layoutA] });
    const pipelineB = device.createRenderPipeline({ ...shaderHandles, bindGroupLayouts: [layoutB] });

    const frame: FrameEncoder = device.beginFrame();
    const pass: PassEncoder = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
    pass.setPipeline(pipelineA);
    pass.setBindGroup(0, groupA);

    // 错误 layout 的 bind group 被拒绝，已绑定的 groupA 保持不变。
    expectEngineError(() => pass.setBindGroup(0, groupB), 'INVALID_ARGUMENT');
    expect(() => pass.draw(3)).not.toThrow();

    // 切换到不兼容的管线被拒绝，已设置的 pipelineA 保持不变。
    expectEngineError(() => pass.setPipeline(pipelineB), 'INVALID_ARGUMENT');
    expect(() => pass.draw(3)).not.toThrow();
    expectEngineError(() => pass.setBindGroup(0, groupB), 'INVALID_ARGUMENT');
    expect(() => pass.setBindGroup(0, groupA)).not.toThrow();

    frame.endPass();
    expectEngineError(() => pass.draw(1), 'INVALID_STATE');
    device.submit(frame);
    device.present();
    expect(device.getStats()).toMatchObject({ drawCalls: 2, vertices: 6, framesPresented: 1 });
  });

  test('writeBuffer 按视图 byteLength 校验边界（含带 byteOffset 的子视图）', () => {
    const device = new NullGraphicsDevice();
    const buffer: BufferHandle = device.createBuffer({ size: 16, usage: ['uniform'] });

    expect(() => device.writeBuffer(buffer, new Float32Array(4))).not.toThrow();
    expect(() =>
      device.writeBuffer(buffer, new Uint8Array(new ArrayBuffer(8), 2, 4), 12),
    ).not.toThrow();
    expect(() =>
      device.writeBuffer(buffer, new DataView(new ArrayBuffer(8), 4, 4), 12),
    ).not.toThrow();
    expect(() => device.writeBuffer(buffer, new ArrayBuffer(16))).not.toThrow();

    expectEngineError(
      () => device.writeBuffer(buffer, new Float32Array(4), 1),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => device.writeBuffer(buffer, new Uint32Array(1), 13),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        device.writeBuffer(buffer, new Uint8Array(new ArrayBuffer(8), 4, 4), 13),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => device.writeBuffer(buffer, new DataView(new ArrayBuffer(4), 1, 2), 15),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => device.writeBuffer(buffer, new Uint8Array(4), -1),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => device.writeBuffer(buffer, new Uint8Array(4), 0.5),
      'INVALID_ARGUMENT',
    );
    expect(device.getStats().resourcesLive).toBe(1);
  });
});

describe('P1 切片 B — TransientTargetPool 跨多帧验收', () => {
  test('连续多帧复用、单帧未再使用的空闲目标被显式销毁，统计同步', () => {
    const device = new NullGraphicsDevice();
    const pool = new TransientTargetPool(device);
    const descA = { width: 32, height: 32, colorFormat: 'RGBA8' as const };
    const descB = { width: 64, height: 32, colorFormat: 'RGBA8' as const };
    const bytesA = estimateRenderTargetBytes(descA);
    const bytesB = estimateRenderTargetBytes(descB);

    let targetA!: RenderTarget;
    let targetB!: RenderTarget;
    for (let frame = 0; frame < 3; frame += 1) {
      pool.beginFrame();
      const a = pool.acquire(descA);
      const b = pool.acquire(descB);
      if (frame === 0) {
        targetA = a;
        targetB = b;
      } else {
        expect(a).toBe(targetA);
        expect(b).toBe(targetB);
      }
      expect(a).not.toBe(b);
      pool.release(a);
      pool.release(b);
      pool.endFrame();
    }

    expect(pool.getStats()).toEqual({
      frameOpen: false,
      live: 2,
      bytes: bytesA + bytesB,
      inUse: 0,
      created: 2,
      reused: 4,
      released: 6,
      destroyed: 0,
      disposed: false,
    });
    expect(device.getStats().renderTargetsLive).toBe(3); // 屏幕 + 2 个池内目标

    // 第 4 帧只使用 A；B 本帧未被 acquire，必须在 endFrame 时显式销毁。
    pool.beginFrame();
    const reusedA = pool.acquire(descA);
    expect(reusedA).toBe(targetA);
    pool.release(reusedA);
    pool.endFrame();

    expect(pool.getStats()).toEqual({
      frameOpen: false,
      live: 1,
      bytes: bytesA,
      inUse: 0,
      created: 2,
      reused: 5,
      released: 7,
      destroyed: 1,
      disposed: false,
    });
    expect(targetB.estimatedBytes).toBe(0);
    expect(device.getStats().renderTargetsLive).toBe(2);

    pool.dispose();
    expect(pool.getStats()).toEqual({
      frameOpen: false,
      live: 0,
      bytes: 0,
      inUse: 0,
      created: 2,
      reused: 5,
      released: 7,
      destroyed: 2,
      disposed: true,
    });
    expect(targetA.estimatedBytes).toBe(0);
    expect(device.getStats().renderTargetsLive).toBe(1);
  });
});
