/**
 * P1 切片 A：Null 图形后端测试。
 *
 * 覆盖：能力如实拒绝、RenderTarget 生命周期与显存估算、资源句柄、
 * 帧 / Pass 状态机、绘制统计。所有行为都在无 GPU 环境验证。
 */

import { describe, expect, test } from 'bun:test';

import { EngineError, EventBus } from '../packages/core/src/index';
import {
  estimateRenderTargetBytes,
  L0_CAPABILITIES,
  NullGraphicsDevice,
  RenderGraph,
  type FrameEncoder,
  type GraphicsCapabilities,
  type GraphicsDegradedEvent,
  type RenderPass,
  type RenderTargetId,
  type ShaderHandle,
} from '../packages/graphics/src/index';

const L1_CAPS: Partial<GraphicsCapabilities> = {
  floatRenderTarget: true,
  depthTextureSampling: true,
  msaa: 4,
  mrt: 4,
};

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

/** ADR-0016：渲染管线需要 vertex / fragment 两个独立的 ShaderHandle。 */
function pipelineShaders(device: NullGraphicsDevice): {
  readonly vertexShader: ShaderHandle;
  readonly fragmentShader: ShaderHandle;
} {
  const code = 'fn main() {}';
  return {
    vertexShader: device.createShader({
      language: 'wgsl',
      stage: 'vertex',
      entryPoint: 'main',
      code,
    }),
    fragmentShader: device.createShader({
      language: 'wgsl',
      stage: 'fragment',
      entryPoint: 'main',
      code,
    }),
  };
}

describe('NullGraphicsDevice — 基础与屏幕目标', () => {
  test('默认是 L0 Null 设备，屏幕 RenderTarget 全局唯一且默认 1280×720', () => {
    const device = new NullGraphicsDevice();
    expect(device.backend).toBe('null');
    expect(device.featureLevel).toBe(0);
    expect(device.caps).toEqual(L0_CAPABILITIES);

    const screen = device.getScreenRenderTarget();
    expect(screen.isScreen).toBe(true);
    expect(screen.width).toBe(1280);
    expect(screen.height).toBe(720);
    expect(screen.colorFormat).toBe('RGBA8');
    expect(screen.depthFormat).toBe('Depth24');
    expect(screen.sampleCount).toBe(1);
    expect(device.getScreenRenderTarget()).toBe(screen);

    expect(device.getStats().renderTargetsLive).toBe(1);
    expect(device.getStats().renderTargetBytes).toBe(screen.estimatedBytes);
  });

  test('屏幕目标不能通过 createRenderTarget 再创建一个', () => {
    const device = new NullGraphicsDevice();
    expectEngineError(
      () =>
        device.createRenderTarget({
          width: 64,
          height: 64,
          colorFormat: 'RGBA8',
          isScreen: true,
        }),
      'INVALID_ARGUMENT',
    );
  });

  test('屏幕目标销毁后不可再获取，且统计同步更新', () => {
    const device = new NullGraphicsDevice();
    const screen = device.getScreenRenderTarget();
    screen.destroy();
    screen.destroy(); // 幂等
    expect(device.getStats().renderTargetsLive).toBe(0);
    expectEngineError(() => device.getScreenRenderTarget(), 'INVALID_STATE');
  });

  test('缺少 L0 基线能力时构造设备抛 INVALID_ARGUMENT', () => {
    expectEngineError(
      () =>
        new NullGraphicsDevice({
          capabilities: { ...L0_CAPABILITIES, instancing: false },
        }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        new NullGraphicsDevice({
          capabilities: { ...L0_CAPABILITIES, uniformBuffer: false },
        }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        new NullGraphicsDevice({
          capabilities: { ...L0_CAPABILITIES, nonPowerOfTwoMipmap: false },
        }),
      'INVALID_ARGUMENT',
    );
  });
});

describe('NullGraphicsDevice — RenderTarget 与 Capability', () => {
  test('离屏目标：显存估算、resize、destroy 与设备统计同步', () => {
    const device = new NullGraphicsDevice();
    const desc = {
      width: 100,
      height: 100,
      colorFormat: 'RGBA8' as const,
      depthFormat: 'Depth24' as const,
      sampleCount: 1 as const,
    };
    const target = device.createRenderTarget(desc);
    expect(target.isScreen).toBe(false);
    expect(target.id).not.toBe(device.getScreenRenderTarget().id);
    expect(Number.isInteger(target.id)).toBe(true);
    expect(target.estimatedBytes).toBe(estimateRenderTargetBytes(desc));
    expect(target.estimatedBytes).toBe(80000);

    const screen = device.getScreenRenderTarget();
    expect(device.getStats().renderTargetsLive).toBe(2);
    expect(device.getStats().renderTargetBytes).toBe(screen.estimatedBytes + target.estimatedBytes);

    target.resize(200, 100);
    expect(target.width).toBe(200);
    expect(target.height).toBe(100);
    expect(target.estimatedBytes).toBe(160000);

    target.destroy();
    target.destroy();
    expect(target.estimatedBytes).toBe(0);
    expect(device.getStats().renderTargetsLive).toBe(1);
    expectEngineError(() => target.resize(10, 10), 'INVALID_STATE');
  });

  test('显存估算规则：Color + Depth、MSAA、mipmap', () => {
    expect(
      estimateRenderTargetBytes({ width: 100, height: 100, colorFormat: 'RGBA8' }),
    ).toBe(40000);
    expect(
      estimateRenderTargetBytes({
        width: 100,
        height: 100,
        colorFormat: 'RGBA8',
        depthFormat: 'Depth24',
      }),
    ).toBe(80000);
    expect(
      estimateRenderTargetBytes({
        width: 100,
        height: 100,
        colorFormat: 'RGBA16F',
        depthFormat: 'Depth24',
        sampleCount: 4,
      }),
    ).toBe(480000);
    expect(
      estimateRenderTargetBytes({
        width: 100,
        height: 100,
        colorFormat: 'RGBA8',
        mipmaps: true,
      }),
    ).toBe(53334);
  });

  test('L0 设备如实拒绝 RGBA16F 与 4x MSAA；L1 设备允许', () => {
    const l0 = new NullGraphicsDevice();
    expectEngineError(
      () => l0.createRenderTarget({ width: 32, height: 32, colorFormat: 'RGBA16F' }),
      'CAPABILITY_UNAVAILABLE',
    );
    expectEngineError(
      () => l0.createRenderTarget({ width: 32, height: 32, colorFormat: 'RGBA8', sampleCount: 4 }),
      'CAPABILITY_UNAVAILABLE',
    );

    const l1 = new NullGraphicsDevice({ capabilities: L1_CAPS });
    expect(l1.featureLevel).toBe(1);
    const hdr = l1.createRenderTarget({
      width: 32,
      height: 32,
      colorFormat: 'RGBA16F',
      sampleCount: 4,
    });
    expect(hdr.colorFormat).toBe('RGBA16F');
    expect(hdr.sampleCount).toBe(4);
  });

  test('MRT 数量受 Capability 约束', () => {
    const l0 = new NullGraphicsDevice();
    const l0Target = l0.createRenderTarget({ width: 8, height: 8, colorFormat: 'RGBA8' });
    const l0Frame = l0.beginFrame();
    expectEngineError(
      () => l0Frame.beginPass({ targets: [l0.getScreenRenderTarget().id, l0Target.id] }),
      'CAPABILITY_UNAVAILABLE',
    );

    const l1 = new NullGraphicsDevice({ capabilities: L1_CAPS });
    const a = l1.createRenderTarget({ width: 8, height: 8, colorFormat: 'RGBA8' });
    const b = l1.createRenderTarget({ width: 8, height: 8, colorFormat: 'RGBA8' });
    const frame = l1.beginFrame();
    const pass = frame.beginPass({
      targets: [l1.getScreenRenderTarget().id, a.id, b.id],
    });
    pass.setPipeline(l1.createRenderPipeline(pipelineShaders(l1)));
    pass.draw(3);
    frame.endPass();
    l1.submit(frame);
    l1.present();
    expect(l1.getStats().passesExecuted).toBe(1);
  });
});

describe('NullGraphicsDevice — 资源与帧状态机', () => {
  test('资源句柄：创建、销毁、类型校验与绘制统计', () => {
    const device = new NullGraphicsDevice();
    const buffer = device.createBuffer({ size: 64, usage: ['vertex', 'index'] });
    const uniform = device.createBuffer({ size: 32, usage: ['uniform'] });
    const vertexShader = device.createShader({
      language: 'wgsl',
      stage: 'vertex',
      entryPoint: 'vs',
      code: '@vertex fn vs() -> @builtin(position) vec4<f32> { return vec4<f32>(0.0); }',
    });
    const fragmentShader = device.createShader({
      language: 'wgsl',
      stage: 'fragment',
      entryPoint: 'fs',
      code: '@fragment fn fs() -> @location(0) vec4<f32> { return vec4<f32>(1.0); }',
    });
    const pipeline = device.createRenderPipeline({ vertexShader, fragmentShader });
    const texture = device.createTexture({ width: 16, height: 16, format: 'RGBA8' });
    const sampler = device.createSampler({ filter: 'nearest', wrap: 'repeat' });
    expect(device.getStats().resourcesLive).toBe(7);
    expect(device.getStats().resourcesCreated).toBe(7);

    expectEngineError(
      () =>
        device.createRenderPipeline({
          vertexShader: buffer as unknown as ShaderHandle,
          fragmentShader,
        }),
      'INVALID_ARGUMENT',
    );

    const frame = device.beginFrame();
    const pass = frame.beginPass({
      label: 'draw',
      targets: [device.getScreenRenderTarget().id],
      clearColor: [0, 0, 0, 1],
    });
    expectEngineError(() => pass.draw(3), 'INVALID_STATE');
    pass.setPipeline(pipeline);
    pass.setVertexBuffer(0, buffer);
    pass.draw(3, 2);
    pass.setIndexBuffer(buffer, 'uint16');
    pass.drawIndexed(6, 2);
    frame.endPass();
    expectEngineError(() => pass.draw(1), 'INVALID_STATE');

    device.submit(frame);
    device.present();
    expect(device.getStats()).toMatchObject({
      framesStarted: 1,
      framesSubmitted: 1,
      framesPresented: 1,
      passesExecuted: 1,
      drawCalls: 2,
      instances: 4,
      vertices: 18,
    });

    device.destroy(buffer);
    device.destroy(uniform);
    device.destroy(vertexShader);
    device.destroy(fragmentShader);
    device.destroy(pipeline);
    device.destroy(texture);
    device.destroy(sampler);
    expect(device.getStats().resourcesLive).toBe(0);
    expect(device.getStats().resourcesDestroyed).toBe(7);
    expectEngineError(() => device.destroy(buffer), 'NOT_FOUND');
  });

  test('帧 / Pass 生命周期必须严格成对', () => {
    const device = new NullGraphicsDevice();
    const frame = device.beginFrame();
    expectEngineError(() => device.beginFrame(), 'INVALID_STATE');
    expectEngineError(() => frame.endPass(), 'INVALID_STATE');
    expectEngineError(() => device.present(), 'INVALID_STATE');

    const pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
    expectEngineError(
      () => frame.beginPass({ targets: [device.getScreenRenderTarget().id] }),
      'INVALID_STATE',
    );
    expectEngineError(() => device.submit(frame), 'INVALID_STATE');
    frame.endPass();
    device.submit(frame);
    device.present();
    expect(device.getStats()).toMatchObject({
      framesStarted: 1,
      framesSubmitted: 1,
      framesPresented: 1,
      passesExecuted: 1,
    });
    expectEngineError(() => device.submit(frame), 'INVALID_STATE');
    expectEngineError(() => pass.setPipeline(1 as never), 'INVALID_STATE');
  });

  test('submit 后必须 present 才能 beginFrame；未提交 / 重复 present 报 INVALID_STATE', () => {
    const device = new NullGraphicsDevice();
    expectEngineError(() => device.present(), 'INVALID_STATE');

    const frame = device.beginFrame();
    expectEngineError(() => device.present(), 'INVALID_STATE');
    frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
    frame.endPass();
    device.submit(frame);

    // 已提交未 present 的帧阻止下一帧开始，且不能 abort 已提交帧（ADR-0017）。
    expectEngineError(() => device.beginFrame(), 'INVALID_STATE');
    expectEngineError(() => device.abortFrame(frame), 'INVALID_STATE');
    expect(device.getStats()).toMatchObject({
      framesStarted: 1,
      framesSubmitted: 1,
      framesPresented: 0,
      framesAborted: 0,
    });

    device.present();
    expect(device.getStats()).toMatchObject({
      framesStarted: 1,
      framesSubmitted: 1,
      framesPresented: 1,
      framesAborted: 0,
    });
    expectEngineError(() => device.present(), 'INVALID_STATE');

    // present 之后下一帧正常走通。
    const next = device.beginFrame();
    next.beginPass({ targets: [device.getScreenRenderTarget().id] });
    next.endPass();
    device.submit(next);
    device.present();
    expect(device.getStats()).toMatchObject({
      framesStarted: 2,
      framesSubmitted: 2,
      framesPresented: 2,
      framesAborted: 0,
    });
  });

  test('abortFrame 丢弃未提交帧：不计入 submit / present，计入 framesAborted，之后可开始新帧', () => {
    const device = new NullGraphicsDevice();
    const frame = device.beginFrame();
    frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
    frame.endPass();

    device.abortFrame(frame);
    expect(device.getStats()).toMatchObject({
      framesStarted: 1,
      framesSubmitted: 0,
      framesPresented: 0,
      framesAborted: 1,
      // 半帧的 Pass / draw 计数不落账（只有 submit 成功才提交统计）。
      passesExecuted: 0,
      drawCalls: 0,
    });
    expectEngineError(() => device.present(), 'INVALID_STATE');
    expectEngineError(
      () => frame.beginPass({ targets: [device.getScreenRenderTarget().id] }),
      'INVALID_STATE',
    );
    expectEngineError(() => device.submit(frame), 'INVALID_STATE');
    expectEngineError(() => device.abortFrame(frame), 'INVALID_STATE');

    const next = device.beginFrame();
    next.beginPass({ targets: [device.getScreenRenderTarget().id] });
    next.endPass();
    device.submit(next);
    device.present();
    expect(device.getStats()).toMatchObject({
      framesStarted: 2,
      framesSubmitted: 1,
      framesPresented: 1,
      framesAborted: 1,
      passesExecuted: 1,
    });
  });

  test('abortFrame 非法调用报 INVALID_STATE：无打开帧 / 非当前帧 / 有打开 Pass / 已提交', () => {
    const device = new NullGraphicsDevice();
    expectEngineError(() => device.abortFrame({} as FrameEncoder), 'INVALID_STATE');

    const frame = device.beginFrame();
    expectEngineError(() => device.abortFrame({} as FrameEncoder), 'INVALID_STATE');
    // 有打开的 Pass 时不能 abort；失败的 abort 不破坏帧状态。
    frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
    expectEngineError(() => device.abortFrame(frame), 'INVALID_STATE');
    frame.endPass();
    device.abortFrame(frame);
    expectEngineError(() => device.abortFrame(frame), 'INVALID_STATE');
    expect(device.getStats()).toMatchObject({
      framesStarted: 1,
      framesSubmitted: 0,
      framesPresented: 0,
      framesAborted: 1,
      passesExecuted: 0,
    });

    // 当前帧存在时，传入旧的 / 非当前 encoder 被拒绝，且当前帧不受影响。
    const current = device.beginFrame();
    expectEngineError(() => device.abortFrame(frame), 'INVALID_STATE');
    current.beginPass({ targets: [device.getScreenRenderTarget().id] });
    current.endPass();
    device.abortFrame(current);

    // 已提交未 present 的帧不能 abort。
    const submitted = device.beginFrame();
    submitted.beginPass({ targets: [device.getScreenRenderTarget().id] });
    submitted.endPass();
    device.submit(submitted);
    expectEngineError(() => device.abortFrame(submitted), 'INVALID_STATE');
    device.present();
    expect(device.getStats()).toMatchObject({
      framesStarted: 3,
      framesSubmitted: 1,
      framesPresented: 1,
      framesAborted: 2,
    });
  });

  test('目标 / 资源按 id 解析：不存在、跨设备、已销毁报 NOT_FOUND，重复 id 报 INVALID_ARGUMENT', () => {
    const device = new NullGraphicsDevice();
    const other = new NullGraphicsDevice();
    const ownTarget = device.createRenderTarget({ width: 8, height: 8, colorFormat: 'RGBA8' });
    const otherTarget = other.createRenderTarget({ width: 8, height: 8, colorFormat: 'RGBA8' });
    expect(ownTarget.id).not.toBe(otherTarget.id);

    const frame = device.beginFrame();
    expectEngineError(
      () => frame.beginPass({ targets: [other.getScreenRenderTarget().id] }),
      'NOT_FOUND',
    );
    expectEngineError(() => frame.beginPass({ targets: [otherTarget.id] }), 'NOT_FOUND');
    expectEngineError(
      () =>
        frame.beginPass({
          targets: [Number.MAX_SAFE_INTEGER as unknown as RenderTargetId],
        }),
      'NOT_FOUND',
    );
    expectEngineError(
      () => frame.beginPass({ targets: [ownTarget.id, ownTarget.id] }),
      'INVALID_ARGUMENT',
    );
    ownTarget.destroy();
    expectEngineError(() => frame.beginPass({ targets: [ownTarget.id] }), 'NOT_FOUND');

    // 失败的 beginPass 不破坏帧状态。
    frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
    frame.endPass();
    device.submit(frame);
    device.present();

    // 跨设备资源句柄：id 进程内全局唯一，不会在另一个设备的资源表中命中。
    const bufferA = device.createBuffer({ size: 16, usage: ['vertex', 'index'] });
    const bufferB = other.createBuffer({ size: 16, usage: ['vertex', 'index'] });
    expect(bufferA).not.toBe(bufferB);
    const textureA = device.createTexture({ width: 4, height: 4, format: 'RGBA8' });
    expectEngineError(() => other.writeBuffer(bufferA, new Uint8Array(4)), 'NOT_FOUND');
    expectEngineError(() => other.destroy(bufferA), 'NOT_FOUND');

    const layoutB = other.createBindGroupLayout({
      entries: [{ binding: 0, visibility: ['fragment'], kind: 'texture' }],
    });
    expectEngineError(
      () =>
        other.createBindGroup({
          layout: layoutB,
          entries: [{ binding: 0, texture: textureA }],
        }),
      'NOT_FOUND',
    );
  });

  test('帧内绘制前必须先 setPipeline，且 Pass 结束后不能再发指令', () => {
    const device = new NullGraphicsDevice();
    const frame = device.beginFrame();
    const pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
    expectEngineError(() => pass.draw(1), 'INVALID_STATE');
    expectEngineError(() => pass.setVertexBuffer(-1, 1 as never), 'INVALID_ARGUMENT');
    frame.endPass();
    expectEngineError(() => pass.setPipeline(1 as never), 'INVALID_STATE');
  });

  test('setVertexBuffer / setIndexBuffer 校验 Buffer usage', () => {
    const device = new NullGraphicsDevice();
    const vertexBuffer = device.createBuffer({ size: 16, usage: ['vertex'] });
    const indexBuffer = device.createBuffer({ size: 16, usage: ['index'] });
    const uniformBuffer = device.createBuffer({ size: 16, usage: ['uniform'] });

    const frame = device.beginFrame();
    const pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
    expect(() => pass.setVertexBuffer(0, vertexBuffer)).not.toThrow();
    expectEngineError(() => pass.setVertexBuffer(0, indexBuffer), 'INVALID_ARGUMENT');
    expectEngineError(() => pass.setVertexBuffer(0, uniformBuffer), 'INVALID_ARGUMENT');
    expect(() => pass.setIndexBuffer(indexBuffer, 'uint16')).not.toThrow();
    expectEngineError(() => pass.setIndexBuffer(vertexBuffer, 'uint16'), 'INVALID_ARGUMENT');
    expectEngineError(() => pass.setIndexBuffer(uniformBuffer, 'uint16'), 'INVALID_ARGUMENT');
    frame.endPass();
    device.submit(frame);
    device.present();
  });

  test('着色器语言不受支持时返回 CAPABILITY_UNAVAILABLE（不伪造能力）', () => {
    const wgslOnly = new NullGraphicsDevice({ capabilities: { shaderLanguage: ['wgsl'] } });
    expect(() =>
      wgslOnly.createShader({
        language: 'wgsl',
        stage: 'vertex',
        entryPoint: 'main',
        code: 'fn main() {}',
      }),
    ).not.toThrow();
    expectEngineError(
      () =>
        wgslOnly.createShader({
          language: 'glsl-es-300',
          stage: 'vertex',
          entryPoint: 'main',
          code: '#version 300 es',
          bindings: { uniformBlocks: [], textures: [] },
        }),
      'CAPABILITY_UNAVAILABLE',
    );
  });
});

describe('NullGraphicsDevice — 设备事件通道', () => {
  test('每个设备暴露独立的 events 总线，并可作为 RenderGraph 的降级事件总线', () => {
    const device = new NullGraphicsDevice();
    const other = new NullGraphicsDevice();
    expect(device.events).toBeInstanceOf(EventBus);
    expect(device.events).not.toBe(other.events);

    const degradations: GraphicsDegradedEvent[] = [];
    const otherEvents: GraphicsDegradedEvent[] = [];
    device.events.on('GRAPHICS_FEATURE_DEGRADED', (event) => degradations.push(event));
    other.events.on('GRAPHICS_FEATURE_DEGRADED', (event) => otherEvents.push(event));

    const target = device.getScreenRenderTarget();
    const fallback: RenderPass = {
      name: 'scene-l0',
      target,
      inputs: [],
      execute: () => {},
    };
    const hdr: RenderPass = {
      name: 'scene-hdr',
      feature: 'hdr-scene',
      target,
      inputs: [],
      minFeatureLevel: 1,
      fallback,
      execute: () => {},
    };
    const graph = new RenderGraph({ events: device.events }).addPass(hdr);
    graph.execute(device);

    expect(degradations).toHaveLength(1);
    expect(degradations[0]).toMatchObject({
      pass: 'scene-hdr',
      feature: 'hdr-scene',
      requiredFeatureLevel: 1,
      availableFeatureLevel: 0,
      backend: 'null',
      fallbackPass: 'scene-l0',
    });
    expect(otherEvents).toEqual([]);
  });
});
