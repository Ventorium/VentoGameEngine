/**
 * P1 切片 C/D 第二轮独立验收 — 图形。
 *
 * 只通过公共入口 `packages/graphics/src/index` 驱动，不修改任何生产代码。
 * 覆盖：
 * - Partial L1 但 featureLevel 0 的设备上，`requires` 单项能力满足时主实现被选中且不降级；
 * - 缺能力时降级，默认 `device.events` 收到含 `missingCapabilities` 的完整事件；
 * - primary / fallback 各自的 clearColor / clearDepth 透传（测试内 RecordingDevice 观测）；
 * - `PassDesc.targets` 的 id 语义、RenderGraph 仅编排层持有 RenderTarget 对象、依赖排序；
 * - RenderTargetId / 资源句柄进程内全局唯一、跨设备 target / buffer / texture 被拒绝；
 * - Null 状态机关键约束（present、usage、布局上限、完整绑定、回滚、L0 基线）。
 */

import { describe, expect, test } from 'bun:test';

import { EngineError } from '../packages/core/src/index';
import {
  NULL_GRAPHICS_LIMITS,
  NullGraphicsDevice,
  RenderGraph,
  type BindGroupHandle,
  type BindGroupLayoutHandle,
  type BufferHandle,
  type FrameEncoder,
  type GraphicsDegradedEvent,
  type NullGraphicsDeviceOptions,
  type PassDesc,
  type PassEncoder,
  type PipelineHandle,
  type RenderContext,
  type RenderPass,
  type RenderTarget,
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

function offscreen(device: NullGraphicsDevice, width = 16, height = 16): RenderTarget {
  return device.createRenderTarget({ width, height, colorFormat: 'RGBA8' });
}

function makePass(
  name: string,
  target: RenderTarget | readonly RenderTarget[],
  inputs: readonly RenderTarget[],
  execute: (context: RenderContext) => void,
  extra: Partial<RenderPass> = {},
): RenderPass {
  return { name, target, inputs, execute, ...extra };
}

function drawTriangle(device: NullGraphicsDevice): {
  readonly pipeline: PipelineHandle;
  readonly vertices: BufferHandle;
  readonly draw: (context: RenderContext) => void;
} {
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
  const vertices = device.createBuffer({ size: 36, usage: ['vertex'] });
  return {
    pipeline,
    vertices,
    draw: (context) => {
      const pass: PassEncoder = context.passEncoder;
      pass.setPipeline(pipeline);
      pass.setVertexBuffer(0, vertices);
      pass.draw(3);
    },
  };
}

/**
 * 测试内可观测包装：包装 NullGraphicsDevice 的 FrameEncoder，记录 RenderGraph
 * 展开后实际传给 `beginPass` 的 PassDesc（含 label / targets / clear 字段）。
 * 不修改 Null 生产代码，也不改变设备行为。
 */
class RecordingDevice extends NullGraphicsDevice {
  readonly beginPassDescs: PassDesc[] = [];
  private innerEncoder: FrameEncoder | null = null;
  private wrappedEncoder: FrameEncoder | null = null;

  constructor(options: NullGraphicsDeviceOptions = {}) {
    super(options);
  }

  override beginFrame(): FrameEncoder {
    const inner = super.beginFrame();
    const wrapper: FrameEncoder = {
      beginPass: (desc) => {
        this.beginPassDescs.push(desc);
        return inner.beginPass(desc);
      },
      endPass: () => {
        inner.endPass();
      },
    };
    this.innerEncoder = inner;
    this.wrappedEncoder = wrapper;
    return wrapper;
  }

  override submit(encoder: FrameEncoder): void {
    super.submit(
      encoder === this.wrappedEncoder && this.innerEncoder !== null ? this.innerEncoder : encoder,
    );
  }
}

describe('第二轮验收 — 图形：单项 Capability 降级与默认事件', () => {
  test('featureLevel 0 但 floatRenderTarget=true：requires 满足时主实现被选中且不产生降级事件', () => {
    const device = new NullGraphicsDevice({ capabilities: { floatRenderTarget: true } });
    // Partial L1：只有 floatRenderTarget，featureLevel 仍为 0。
    expect(device.featureLevel).toBe(0);
    expect(device.caps.floatRenderTarget).toBe(true);
    expect(device.caps.depthTextureSampling).toBe(false);
    expect(device.caps.msaa).toBe(1);
    expect(device.caps.mrt).toBe(1);

    const target = offscreen(device);
    const triangle = drawTriangle(device);
    const order: string[] = [];
    const events: GraphicsDegradedEvent[] = [];
    device.events.on('GRAPHICS_FEATURE_DEGRADED', (event) => events.push(event));

    const fallback = makePass('hdr-l0', target, [], (context) => {
      order.push('hdr-l0');
      triangle.draw(context);
    });
    const primary = makePass(
      'hdr',
      target,
      [],
      (context) => {
        order.push('hdr');
        triangle.draw(context);
      },
      { feature: 'hdr-scene', requires: { floatRenderTarget: true }, fallback },
    );

    const graph = new RenderGraph().addPass(primary);
    const plan = graph.compile(device);
    expect(plan.degradations).toEqual([]);
    expect(plan.passes.map((planned) => planned.name)).toEqual(['hdr']);
    expect(plan.passes[0]?.pass).toBe(primary);
    expect(plan.passes[0]?.degraded).toBe(false);

    const report = graph.execute(device);
    expect(order).toEqual(['hdr']);
    expect(report.executed).toEqual(['hdr']);
    expect(report.degradations).toEqual([]);
    expect(events).toEqual([]);
    expect(device.getStats().drawCalls).toBe(1);
  });

  test('缺 floatRenderTarget 时降级，默认 device.events 收到含 missingCapabilities 的完整事件且重复执行去重', () => {
    const device = new NullGraphicsDevice();
    // L0 设备完整具备基线，但没有 floatRenderTarget。
    expect(device.caps.floatRenderTarget).toBe(false);
    const target = offscreen(device);
    const triangle = drawTriangle(device);
    const order: string[] = [];
    const events: GraphicsDegradedEvent[] = [];
    device.events.on('GRAPHICS_FEATURE_DEGRADED', (event) => events.push(event));

    const fallback = makePass('hdr-l0', target, [], (context) => {
      order.push('hdr-l0');
      triangle.draw(context);
    });
    const primary = makePass(
      'hdr',
      target,
      [],
      (context) => {
        order.push('hdr');
        triangle.draw(context);
      },
      { feature: 'hdr-scene', requires: { floatRenderTarget: true }, fallback },
    );

    const graph = new RenderGraph().addPass(primary);
    const report = graph.execute(device);

    expect(order).toEqual(['hdr-l0']);
    expect(report.executed).toEqual(['hdr']);
    expect(report.degradations).toEqual([
      {
        pass: 'hdr',
        feature: 'hdr-scene',
        requiredFeatureLevel: 0,
        availableFeatureLevel: 0,
        backend: 'null',
        fallbackPass: 'hdr-l0',
        missingCapabilities: ['floatRenderTarget'],
      },
    ]);
    expect(events).toEqual([...report.degradations]);
    expect(device.getStats().drawCalls).toBe(1);

    // 同一签名只上报一次。
    graph.execute(device);
    expect(events).toHaveLength(1);
    expect(order).toEqual(['hdr-l0', 'hdr-l0']);
  });

  test('clearColor / clearDepth / clearStencil 透传：主实现与 fallback 各用自己的 clear', () => {
    // 主实现被选中：使用 primary 的 clear。
    const primaryDevice = new RecordingDevice({ capabilities: { floatRenderTarget: true } });
    const primaryTarget = offscreen(primaryDevice);
    const primaryFallback = makePass(
      'hdr-l0',
      primaryTarget,
      [],
      () => {},
      { clearColor: [1, 0, 0, 1] as const, clearDepth: 1 },
    );
    const primary = makePass(
      'hdr',
      primaryTarget,
      [],
      () => {},
      {
        requires: { floatRenderTarget: true },
        clearColor: [0.25, 0.5, 0.75, 1] as const,
        clearDepth: 0.25,
        clearStencil: 3,
        fallback: primaryFallback,
      },
    );
    new RenderGraph().addPass(primary).execute(primaryDevice);

    expect(primaryDevice.beginPassDescs).toEqual([
      {
        label: 'hdr',
        targets: [primaryTarget.id],
        clearColor: [0.25, 0.5, 0.75, 1],
        clearDepth: 0.25,
        clearStencil: 3,
      },
    ]);

    // 降级到 fallback：使用 fallback 自己的 clear，primary 的 clearStencil 不泄漏。
    const fallbackDevice = new RecordingDevice();
    const fallbackTarget = offscreen(fallbackDevice);
    const fallback = makePass('hdr-l0', fallbackTarget, [], () => {}, {
      clearColor: [0, 0, 1, 1] as const,
      clearDepth: 1,
    });
    const degradedPrimary = makePass(
      'hdr',
      fallbackTarget,
      [],
      () => {},
      {
        requires: { floatRenderTarget: true },
        clearColor: [1, 0, 0, 1] as const,
        clearDepth: 0.25,
        clearStencil: 3,
        fallback,
      },
    );
    const report = new RenderGraph().addPass(degradedPrimary).execute(fallbackDevice);

    expect(report.executed).toEqual(['hdr']);
    expect(fallbackDevice.beginPassDescs).toEqual([
      {
        label: 'hdr-l0',
        targets: [fallbackTarget.id],
        clearColor: [0, 0, 1, 1],
        clearDepth: 1,
      },
    ]);
    expect('clearStencil' in fallbackDevice.beginPassDescs[0]!).toBe(false);
  });
});

describe('第二轮验收 — 图形：命令流 id 语义与归属', () => {
  test('PassDesc.targets 只携带 RenderTargetId；RenderGraph 编排层持有对象并按 target / inputs 排序', () => {
    const device = new RecordingDevice();
    const sceneTarget = offscreen(device);
    const postTarget = offscreen(device);
    const screenTarget = device.getScreenRenderTarget();
    const order: string[] = [];
    const observed: { target: unknown; inputs: readonly RenderTarget[] }[] = [];

    const scene = makePass('scene', sceneTarget, [], (context) => {
      order.push('scene');
      observed.push({ target: context.target, inputs: context.inputs });
    });
    const post = makePass('post', postTarget, [sceneTarget], (context) => {
      order.push('post');
      observed.push({ target: context.target, inputs: context.inputs });
    });
    const ui = makePass('ui', screenTarget, [postTarget], (context) => {
      order.push('ui');
      observed.push({ target: context.target, inputs: context.inputs });
    });

    const report = new RenderGraph().addPass(ui).addPass(post).addPass(scene).execute(device);

    expect(order).toEqual(['scene', 'post', 'ui']);
    expect(report.executed).toEqual(['scene', 'post', 'ui']);
    expect(device.beginPassDescs.map((desc) => desc.label)).toEqual(['scene', 'post', 'ui']);

    const expectedIds = [sceneTarget.id, postTarget.id, screenTarget.id];
    for (const [index, desc] of device.beginPassDescs.entries()) {
      const expectedId = expectedIds[index]!;
      expect(desc.targets).toEqual([expectedId]);
      // 命令流中只有数字 id，而不是 RenderTarget 对象本身。
      expect(desc.targets.every((id) => typeof id === 'number')).toBe(true);
    }

    // RenderGraph 编排层（RenderContext）仍使用对象做 target / inputs 关系推导。
    expect(observed[0]?.target).toBe(sceneTarget);
    expect(observed[0]?.inputs).toEqual([]);
    expect(observed[1]?.target).toBe(postTarget);
    expect(observed[1]?.inputs).toEqual([sceneTarget]);
    expect(observed[2]?.target).toBe(screenTarget);
    expect(observed[2]?.inputs).toEqual([postTarget]);
  });

  test('RenderTargetId 与资源句柄进程内全局唯一；跨设备 target / buffer / texture 一律拒绝', () => {
    const deviceA = new NullGraphicsDevice();
    const deviceB = new NullGraphicsDevice();
    const targetA = offscreen(deviceA);
    const bufferA = deviceA.createBuffer({ size: 16, usage: ['vertex'] });
    const textureA = deviceA.createTexture({ width: 4, height: 4, format: 'RGBA8' });
    const bufferB = deviceB.createBuffer({ size: 16, usage: ['vertex'] });

    const ids = [
      deviceA.getScreenRenderTarget().id,
      deviceB.getScreenRenderTarget().id,
      targetA.id,
      bufferA,
      textureA,
      bufferB,
    ];
    expect(new Set(ids).size).toBe(ids.length);
    expect(targetA.id).not.toBe(bufferA);

    // id 永不复用：销毁后新建的目标 / 资源必须得到新 id。
    const disposableTarget = offscreen(deviceA);
    const disposableTargetId = disposableTarget.id;
    disposableTarget.destroy();
    expect(offscreen(deviceA).id).not.toBe(disposableTargetId);
    const disposableBuffer = deviceA.createBuffer({ size: 8, usage: ['vertex'] });
    deviceA.destroy(disposableBuffer);
    expect(deviceA.createBuffer({ size: 8, usage: ['vertex'] })).not.toBe(disposableBuffer);

    const frameA = deviceA.beginFrame();
    expectEngineError(
      () => frameA.beginPass({ targets: [deviceB.getScreenRenderTarget().id] }),
      'NOT_FOUND',
    );
    expectEngineError(() => frameA.beginPass({ targets: [targetA.id, targetA.id] }), 'INVALID_ARGUMENT');
    expectEngineError(() => deviceB.writeBuffer(bufferA, new Uint8Array(4)), 'NOT_FOUND');
    expectEngineError(() => deviceA.writeBuffer(bufferB, new Uint8Array(4)), 'NOT_FOUND');

    const layoutB = deviceB.createBindGroupLayout({
      entries: [{ binding: 0, visibility: ['fragment'], kind: 'texture' }],
    });
    expectEngineError(
      () => deviceB.createBindGroup({ layout: layoutB, entries: [{ binding: 0, texture: textureA }] }),
      'NOT_FOUND',
    );

    // 失败调用不破坏帧状态：本设备 target 仍可正常 beginPass。
    frameA.beginPass({ targets: [targetA.id] });
    frameA.endPass();
    deviceA.submit(frameA);
    deviceA.present();
    expect(deviceA.getStats().framesPresented).toBe(1);
  });
});

describe('第二轮验收 — 图形：Null 状态机与 L0 基线', () => {
  test('缺少任一 L0 基线能力时构造设备抛 INVALID_ARGUMENT', () => {
    expectEngineError(
      () => new NullGraphicsDevice({ capabilities: { uniformBuffer: false } }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => new NullGraphicsDevice({ capabilities: { instancing: false } }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => new NullGraphicsDevice({ capabilities: { nonPowerOfTwoMipmap: false } }),
      'INVALID_ARGUMENT',
    );
  });

  test('present 未提交 / 重复 present 报 INVALID_STATE', () => {
    const device = new NullGraphicsDevice();
    expectEngineError(() => device.present(), 'INVALID_STATE');

    const frame = device.beginFrame();
    expectEngineError(() => device.present(), 'INVALID_STATE');
    frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
    frame.endPass();
    device.submit(frame);
    device.present();
    expectEngineError(() => device.present(), 'INVALID_STATE');
    expect(device.getStats()).toMatchObject({
      framesSubmitted: 1,
      framesPresented: 1,
    });
  });

  test('usage / 布局上限 / 完整绑定 / 失败回滚都按契约执行', () => {
    const device = new NullGraphicsDevice({ limits: { maxBindGroups: 2 } });
    expect(device.limits.maxBindGroups).toBe(2);
    expect(NULL_GRAPHICS_LIMITS.maxBindGroups).toBe(4);

    const vertexBuffer = device.createBuffer({ size: 16, usage: ['vertex'] });
    const indexBuffer = device.createBuffer({ size: 16, usage: ['index'] });
    const layoutA: BindGroupLayoutHandle = device.createBindGroupLayout({ entries: [] });
    const layoutB: BindGroupLayoutHandle = device.createBindGroupLayout({ entries: [] });
    const layoutC: BindGroupLayoutHandle = device.createBindGroupLayout({ entries: [] });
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

    // 管线声明的布局数量上限 = maxBindGroups。
    expectEngineError(
      () =>
        device.createRenderPipeline({
          vertexShader,
          fragmentShader,
          bindGroupLayouts: [layoutA, layoutB, layoutC],
        }),
      'INVALID_ARGUMENT',
    );

    const pipelineAB = device.createRenderPipeline({
      vertexShader,
      fragmentShader,
      bindGroupLayouts: [layoutA, layoutB],
    });
    const pipelineA = device.createRenderPipeline({
      vertexShader,
      fragmentShader,
      bindGroupLayouts: [layoutA],
    });
    const pipelineBA = device.createRenderPipeline({
      vertexShader,
      fragmentShader,
      bindGroupLayouts: [layoutB, layoutA],
    });
    const groupA: BindGroupHandle = device.createBindGroup({ layout: layoutA, entries: [] });
    const groupB: BindGroupHandle = device.createBindGroup({ layout: layoutB, entries: [] });

    const frame = device.beginFrame();
    const pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });

    // setVertexBuffer / setIndexBuffer 校验 usage。
    expectEngineError(() => pass.setVertexBuffer(0, indexBuffer), 'INVALID_ARGUMENT');
    expectEngineError(() => pass.setIndexBuffer(vertexBuffer, 'uint16'), 'INVALID_ARGUMENT');

    // draw 前管线声明的槽位必须全部绑定。
    pass.setPipeline(pipelineAB);
    expectEngineError(() => pass.draw(3), 'INVALID_STATE');
    pass.setBindGroup(0, groupA);
    expectEngineError(() => pass.draw(3), 'INVALID_STATE');
    pass.setBindGroup(1, groupB);
    expect(() => pass.draw(3)).not.toThrow(); // #1

    // 槽位数超出新管线：setPipeline 失败，原管线与绑定保持不变。
    expectEngineError(() => pass.setPipeline(pipelineA), 'INVALID_ARGUMENT');
    expect(() => pass.draw(3)).not.toThrow(); // #2

    // 槽位布局不匹配：setBindGroup 失败，原绑定保持不变。
    expectEngineError(() => pass.setBindGroup(0, groupB), 'INVALID_ARGUMENT');
    expect(() => pass.draw(3)).not.toThrow(); // #3

    // 槽位布局不匹配：setPipeline 失败，原管线保持不变。
    expectEngineError(() => pass.setPipeline(pipelineBA), 'INVALID_ARGUMENT');
    expect(() => pass.draw(3)).not.toThrow(); // #4

    // BindGroup 索引越界。
    expectEngineError(() => pass.setBindGroup(2, groupA), 'INVALID_ARGUMENT');

    frame.endPass();
    device.submit(frame);
    device.present();
    expect(device.getStats().drawCalls).toBe(4);
  });
});
