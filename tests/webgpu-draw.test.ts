/**
 * G4b-2a — WebGPU 帧 Pass 编码 / 清除 / 绘制契约测试（ADR-0017 / ADR-0019）。
 *
 * 证据等级：**1（fake WebGPU）**。通过 `FakeWebGPUDevice` 观察 RenderPass 描述符、
 * PassEncoder 原生调用序列与参数，验证 clear / depth-stencil 映射、viewport / scissor、
 * 管线与 BindGroup 校验、顶点 / 索引范围规则、draw / drawIndexed 参数原样传递、零计数
 * 语义、目标 resize 后 draw 时 BindGroup 重建与资源失效 NOT_FOUND。
 *
 * 已知契约 / 限制（与共享引擎契约的差异在测试中显式固定）：
 * - `setScissorRect`：共享校验（有限数字、宽高 >= 0）后，WebGPU 额外要求 x / y / width /
 *   height 为非负 32 位整数；负数 / 小数报 `INVALID_ARGUMENT`，不静默取整 / 钳制；
 * - `clearDepth` / `clearStencil` 对无深度 / 无模板目标报 `INVALID_ARGUMENT`（不静默忽略）；
 * - `baseVertex` / `firstInstance`（ADR-0038）：原生 drawIndexed 归零，改为对 vertex-step /
 *   instance-step 属性做指针偏移仿真，使 builtin vertex_index / instance_index 与 WebGL2 一致。
 */

import { describe, expect, test } from 'bun:test';

import { EngineError } from '@ventogame/core';

import {
  WebGPUDevice,
  type BindGroupHandle,
  type BindGroupLayoutHandle,
  type BufferHandle,
  type FrameEncoder,
  type PipelineHandle,
  type RenderTarget,
  type WebGPUDeviceOptions,
  type WebGPURenderPassDescriptor,
  type WebGPURenderPassDepthStencilAttachment,
  type WebGPURenderPassColorAttachment,
  type WebGPUTexture,
  type WebGPUTextureView,
} from '../packages/graphics/src/index';
import {
  FakeWebGPUDevice,
  FakeWebGPUScreenProvider,
  type FakeWebGPURenderPassCall,
} from './fixtures/webgpu-fake-device';

const WGSL_VERTEX =
  '@vertex fn vs_main(@location(0) pos: vec2<f32>) -> @builtin(position) vec4<f32> { return vec4<f32>(pos, 0.0, 1.0); }';
const WGSL_FRAGMENT =
  '@fragment fn fs_main() -> @location(0) vec4<f32> { return vec4<f32>(1.0, 0.0, 0.0, 1.0); }';

function expectEngineError(action: () => unknown, code: EngineError['code']): EngineError {
  let caught: unknown;
  try {
    action();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(EngineError);
  const engineError = caught as EngineError;
  expect(engineError.code).toBe(code);
  expect(engineError.hint).toBeTruthy();
  return engineError;
}

function setup(
  screenOptions: ConstructorParameters<typeof FakeWebGPUScreenProvider>[0] = {},
  deviceOptions: Omit<WebGPUDeviceOptions, 'screen'> = {},
): {
  fake: FakeWebGPUDevice;
  screen: FakeWebGPUScreenProvider;
  gpu: WebGPUDevice;
} {
  const fake = new FakeWebGPUDevice();
  const screen = new FakeWebGPUScreenProvider({ device: fake, ...screenOptions });
  const gpu = new WebGPUDevice(fake, { screen, ...deviceOptions });
  return { fake, screen, gpu };
}

function createEmptyBind(gpu: WebGPUDevice): {
  layout: BindGroupLayoutHandle;
  group: BindGroupHandle;
} {
  const layout = gpu.createBindGroupLayout({ entries: [] });
  const group = gpu.createBindGroup({ layout, entries: [] });
  return { layout, group };
}

interface PipelineOptions {
  readonly bindGroupLayouts?: readonly BindGroupLayoutHandle[];
  readonly vertexBuffers?: Parameters<WebGPUDevice['createRenderPipeline']>[0]['vertexBuffers'];
  readonly depthFormat?: 'Depth16' | 'Depth24' | 'Depth24Stencil8';
  readonly colorFormat?: 'RGBA8' | 'R8';
}

function createPipeline(gpu: WebGPUDevice, options: PipelineOptions = {}): PipelineHandle {
  const vertexShader = gpu.createShader({
    label: 'vs',
    language: 'wgsl',
    stage: 'vertex',
    entryPoint: 'vs_main',
    code: WGSL_VERTEX,
  });
  const fragmentShader = gpu.createShader({
    label: 'fs',
    language: 'wgsl',
    stage: 'fragment',
    entryPoint: 'fs_main',
    code: WGSL_FRAGMENT,
  });
  return gpu.createRenderPipeline({
    label: 'pipeline',
    vertexShader,
    fragmentShader,
    ...(options.bindGroupLayouts === undefined
      ? {}
      : { bindGroupLayouts: options.bindGroupLayouts }),
    ...(options.depthFormat === undefined ? {} : { depthFormat: options.depthFormat }),
    ...(options.colorFormat === undefined ? {} : { colorFormat: options.colorFormat }),
    vertexBuffers: options.vertexBuffers ?? [
      {
        slot: 0,
        arrayStride: 8,
        stepMode: 'vertex',
        attributes: [{ format: 'float32x2', offset: 0, shaderLocation: 0 }],
      },
    ],
  });
}

function createdView(fake: FakeWebGPUDevice, index: number): WebGPUTextureView {
  const record = fake.createdOf('texture-view')[index];
  if (record === undefined) throw new Error(`missing texture-view record at ${index}`);
  return record.handle as WebGPUTextureView;
}

function lastCreatedView(fake: FakeWebGPUDevice): WebGPUTextureView {
  const record = fake.createdOf('texture-view').at(-1);
  if (record === undefined) throw new Error('missing texture-view record');
  return record.handle as WebGPUTextureView;
}

function lastBeginRenderPass(fake: FakeWebGPUDevice): WebGPURenderPassDescriptor {
  const calls = fake.commandCalls.filter((call) => call.kind === 'beginRenderPass');
  const last = calls[calls.length - 1];
  if (last === undefined || last.descriptor === undefined) {
    throw new Error('missing beginRenderPass call');
  }
  return last.descriptor as WebGPURenderPassDescriptor;
}

function nativePassOf(pass: unknown): unknown {
  // 设备返回的 PassEncoder 是内部包装器；其 nativePass 字段为真实 fake RenderPassEncoder。
  const candidate = pass as { readonly nativePass?: unknown } | null;
  if (candidate !== null && typeof candidate === 'object' && candidate.nativePass !== undefined) {
    return candidate.nativePass;
  }
  return pass;
}

function passCallsFor(
  fake: FakeWebGPUDevice,
  pass: unknown,
  method?: FakeWebGPURenderPassCall['method'],
): readonly FakeWebGPURenderPassCall[] {
  const nativePass = nativePassOf(pass);
  return fake.renderPassCalls.filter(
    (call) => call.pass === nativePass && (method === undefined || call.method === method),
  );
}

function passMethods(fake: FakeWebGPUDevice, pass: unknown): readonly string[] {
  return passCallsFor(fake, pass).map((call) => call.method);
}

function setupBasicDraw(): {
  fake: FakeWebGPUDevice;
  screen: FakeWebGPUScreenProvider;
  gpu: WebGPUDevice;
  target: RenderTarget;
  layout: BindGroupLayoutHandle;
  group: BindGroupHandle;
  pipeline: PipelineHandle;
  vertexBuffer: BufferHandle;
} {
  const { fake, screen, gpu } = setup();
  const target = gpu.createRenderTarget({ width: 16, height: 16, colorFormat: 'RGBA8' });
  const { layout, group } = createEmptyBind(gpu);
  const pipeline = createPipeline(gpu, { bindGroupLayouts: [layout] });
  const vertexBuffer = gpu.createBuffer({ size: 32, usage: ['vertex'] });
  return { fake, screen, gpu, target, layout, group, pipeline, vertexBuffer };
}

function beginBasicPass(
  gpu: WebGPUDevice,
  targetId: number,
  clearColor?: readonly [number, number, number, number],
): { encoder: FrameEncoder; pass: ReturnType<FrameEncoder['beginPass']> } {
  const encoder = gpu.beginFrame();
  const pass = encoder.beginPass({
    targets: [targetId],
    ...(clearColor === undefined ? {} : { clearColor }),
  });
  return { encoder, pass };
}

describe('G4b-2a — Pass 附件 / clear / depth-stencil 映射（fake WebGPU，证据等级 1）', () => {
  test('默认 loadOp=load / storeOp=store、无 clearValue、无 depthStencilAttachment；默认 viewport / scissor 为整目标', () => {
    const { fake, gpu } = setup();
    const target = gpu.createRenderTarget({ width: 20, height: 10, colorFormat: 'RGBA8' });
    const colorView = createdView(fake, 0);
    const { encoder, pass } = beginBasicPass(gpu, target.id);

    const descriptor = lastBeginRenderPass(fake);
    expect(descriptor.label).toBeUndefined();
    expect(descriptor.colorAttachments).toEqual([
      { view: colorView, loadOp: 'load', storeOp: 'store' },
    ]);
    const attachment = descriptor.colorAttachments[0] as WebGPURenderPassColorAttachment;
    expect(Object.prototype.hasOwnProperty.call(attachment, 'clearValue')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(descriptor, 'depthStencilAttachment')).toBe(false);

    expect(passMethods(fake, pass)).toEqual(['setViewport', 'setScissorRect']);
    expect(passCallsFor(fake, pass, 'setViewport')[0]?.args).toEqual([0, 0, 20, 10, 0, 1]);
    expect(passCallsFor(fake, pass, 'setScissorRect')[0]?.args).toEqual([0, 0, 20, 10]);

    encoder.endPass();
    expect(fake.isRenderPassEnded(nativePassOf(pass) as never)).toBe(true);
    expect(passMethods(fake, pass).at(-1)).toBe('end');
  });

  test('clearColor 映射 loadOp=clear + clearValue{r,g,b,a}，不修改输入数组；label 透传', () => {
    const { fake, gpu } = setup();
    const target = gpu.createRenderTarget({ width: 8, height: 8, colorFormat: 'RGBA8' });
    const clear = [0.25, 0.5, 0.75, 1] as const;
    const encoder = gpu.beginFrame();
    const pass = encoder.beginPass({
      label: 'clear-pass',
      targets: [target.id],
      clearColor: clear,
    });
    const descriptor = lastBeginRenderPass(fake);
    expect(descriptor.label).toBe('clear-pass');
    expect(descriptor.colorAttachments).toEqual([
      {
        view: createdView(fake, 0),
        clearValue: { r: 0.25, g: 0.5, b: 0.75, a: 1 },
        loadOp: 'clear',
        storeOp: 'store',
      },
    ]);
    expect(clear).toEqual([0.25, 0.5, 0.75, 1]);
    pass.setViewport(0, 0, 8, 8);
    encoder.endPass();
  });

  test('clearColor 非 4 个有限数字 → INVALID_ARGUMENT，不创建 RenderPass', () => {
    const { fake, gpu } = setup();
    const target = gpu.createRenderTarget({ width: 8, height: 8, colorFormat: 'RGBA8' });
    const encoder = gpu.beginFrame();
    const badValues = [
      [0, 0, 0],
      [0, 0, 0, 0, 0],
      [0, Number.NaN, 0, 0],
      [0, 0, Number.POSITIVE_INFINITY, 0],
      'rgba' as never,
    ];
    for (const clearColor of badValues) {
      expectEngineError(
        () => encoder.beginPass({ targets: [target.id], clearColor: clearColor as never }),
        'INVALID_ARGUMENT',
      );
    }
    expect(fake.commandCalls.some((call) => call.kind === 'beginRenderPass')).toBe(false);
    gpu.abortFrame(encoder);
  });

  test('Depth24 附件：默认 depthLoadOp=load / depthStoreOp=store；clearDepth 映射 clear + depthClearValue', () => {
    const { fake, gpu } = setup();
    const target = gpu.createRenderTarget({
      width: 8,
      height: 8,
      colorFormat: 'RGBA8',
      depthFormat: 'Depth24',
    });
    // 视图创建顺序：颜色视图、深度视图。
    const depthView = createdView(fake, 1);
    const encoder = gpu.beginFrame();
    const pass1 = encoder.beginPass({ targets: [target.id] });
    const descriptor1 = lastBeginRenderPass(fake);
    expect(descriptor1.depthStencilAttachment).toEqual({
      view: depthView,
      depthLoadOp: 'load',
      depthStoreOp: 'store',
    });
    pass1.setViewport(0, 0, 8, 8);
    encoder.endPass();

    const pass2 = encoder.beginPass({
      targets: [target.id],
      clearColor: [0, 0, 0, 1],
      clearDepth: 0.5,
    });
    const descriptor2 = lastBeginRenderPass(fake);
    expect(descriptor2.depthStencilAttachment).toEqual({
      view: depthView,
      depthLoadOp: 'clear',
      depthStoreOp: 'store',
      depthClearValue: 0.5,
    });
    pass2.setViewport(0, 0, 8, 8);
    encoder.endPass();
    gpu.submit(encoder);
    gpu.present();
  });

  test('Depth24Stencil8：映射 stencilLoadOp / stencilStoreOp / stencilClearValue', () => {
    const { fake, gpu } = setup();
    const target = gpu.createRenderTarget({
      width: 8,
      height: 8,
      colorFormat: 'RGBA8',
      depthFormat: 'Depth24Stencil8',
    });
    const depthView = createdView(fake, 1);
    const encoder = gpu.beginFrame();
    const pass1 = encoder.beginPass({ targets: [target.id] });
    expect(lastBeginRenderPass(fake).depthStencilAttachment).toEqual({
      view: depthView,
      depthLoadOp: 'load',
      depthStoreOp: 'store',
      stencilLoadOp: 'load',
      stencilStoreOp: 'store',
    });
    pass1.setViewport(0, 0, 8, 8);
    encoder.endPass();

    const pass2 = encoder.beginPass({
      targets: [target.id],
      clearDepth: 1,
      clearStencil: 7,
    });
    expect(lastBeginRenderPass(fake).depthStencilAttachment).toEqual({
      view: depthView,
      depthLoadOp: 'clear',
      depthStoreOp: 'store',
      depthClearValue: 1,
      stencilLoadOp: 'clear',
      stencilStoreOp: 'store',
      stencilClearValue: 7,
    });
    pass2.setViewport(0, 0, 8, 8);
    encoder.endPass();
    gpu.submit(encoder);
    gpu.present();
  });

  test('无深度目标请求 clearDepth / clearStencil → INVALID_ARGUMENT；不含模板格式请求 clearStencil → INVALID_ARGUMENT；不创建 RenderPass', () => {
    const { fake, gpu } = setup();
    const noDepth = gpu.createRenderTarget({ width: 8, height: 8, colorFormat: 'RGBA8' });
    const depthOnly = gpu.createRenderTarget({
      width: 8,
      height: 8,
      colorFormat: 'RGBA8',
      depthFormat: 'Depth24',
    });

    let encoder = gpu.beginFrame();
    const err1 = expectEngineError(
      () => encoder.beginPass({ targets: [noDepth.id], clearDepth: 0.5 }),
      'INVALID_ARGUMENT',
    );
    expect(err1.details?.clearDepth).toBe(0.5);
    const err2 = expectEngineError(
      () => encoder.beginPass({ targets: [noDepth.id], clearStencil: 1 }),
      'INVALID_ARGUMENT',
    );
    expect(err2.details?.clearStencil).toBe(1);
    const err3 = expectEngineError(
      () => encoder.beginPass({ targets: [depthOnly.id], clearStencil: 1 }),
      'INVALID_ARGUMENT',
    );
    expect(err3.details?.depthFormat).toBe('Depth24');
    expect(fake.commandCalls.some((call) => call.kind === 'beginRenderPass')).toBe(false);
    gpu.abortFrame(encoder);

    // 仅 clearStencil 的 clearDepth 判定不受影响：有深度 / 模板目标可单独清除 stencil。
    const stencilTarget = gpu.createRenderTarget({
      width: 8,
      height: 8,
      colorFormat: 'RGBA8',
      depthFormat: 'Depth24Stencil8',
    });
    encoder = gpu.beginFrame();
    const pass = encoder.beginPass({ targets: [stencilTarget.id], clearStencil: 3 });
    const attachment = lastBeginRenderPass(fake).depthStencilAttachment as
      | WebGPURenderPassDepthStencilAttachment
      | undefined;
    expect(attachment?.depthLoadOp).toBe('load');
    expect(attachment?.stencilLoadOp).toBe('clear');
    expect(attachment?.stencilClearValue).toBe(3);
    pass.setViewport(0, 0, 8, 8);
    encoder.endPass();
    gpu.abortFrame(encoder);
  });

  test('clearDepth / clearStencil 参数校验：非有限 / 小数 / 负数 → INVALID_ARGUMENT', () => {
    const { fake, gpu } = setup();
    const target = gpu.createRenderTarget({
      width: 8,
      height: 8,
      colorFormat: 'RGBA8',
      depthFormat: 'Depth24Stencil8',
    });
    const encoder = gpu.beginFrame();
    for (const clearDepth of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expectEngineError(
        () => encoder.beginPass({ targets: [target.id], clearDepth }),
        'INVALID_ARGUMENT',
      );
    }
    for (const clearStencil of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expectEngineError(
        () => encoder.beginPass({ targets: [target.id], clearStencil }),
        'INVALID_ARGUMENT',
      );
    }
    expect(fake.commandCalls.some((call) => call.kind === 'beginRenderPass')).toBe(false);
    gpu.abortFrame(encoder);
  });

  test('目标列表校验：空 / 重复 / 未知 / 已销毁 / 外部设备目标（NOT_FOUND 或 INVALID_ARGUMENT），不创建 RenderPass', () => {
    const { fake, gpu } = setup();
    const target = gpu.createRenderTarget({ width: 8, height: 8, colorFormat: 'RGBA8' });
    const encoder = gpu.beginFrame();
    expectEngineError(() => encoder.beginPass({ targets: [] }), 'INVALID_ARGUMENT');
    expectEngineError(
      () => encoder.beginPass({ targets: [target.id, target.id] }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(() => encoder.beginPass({ targets: [999_999] }), 'NOT_FOUND');

    const destroyed = gpu.createRenderTarget({ width: 8, height: 8, colorFormat: 'RGBA8' });
    const destroyedId = destroyed.id;
    destroyed.destroy();
    expectEngineError(() => encoder.beginPass({ targets: [destroyedId] }), 'NOT_FOUND');

    const other = setup();
    const foreign = other.gpu.createRenderTarget({ width: 8, height: 8, colorFormat: 'RGBA8' });
    expectEngineError(() => encoder.beginPass({ targets: [foreign.id] }), 'NOT_FOUND');
    expect(fake.commandCalls.some((call) => call.kind === 'beginRenderPass')).toBe(false);
    gpu.abortFrame(encoder);
  });

  test('目标数量校验：超过 maxColorAttachments → INVALID_ARGUMENT；超过 caps.mrt → CAPABILITY_UNAVAILABLE；注入高 caps.mrt 仍拒绝多目标', () => {
    const { fake, gpu } = setup();
    const targets = Array.from({ length: 5 }, () =>
      gpu.createRenderTarget({ width: 4, height: 4, colorFormat: 'RGBA8' }),
    );
    const two = targets.slice(0, 2).map((target) => target.id);
    const five = targets.map((target) => target.id);

    let encoder = gpu.beginFrame();
    const overLimit = expectEngineError(
      () => encoder.beginPass({ targets: five }),
      'INVALID_ARGUMENT',
    );
    expect(overLimit.message).toContain('maxColorAttachments');
    const mrtErr = expectEngineError(
      () => encoder.beginPass({ targets: two }),
      'CAPABILITY_UNAVAILABLE',
    );
    expect(mrtErr.details).toEqual({ requested: 2, available: 1 });
    expect(fake.commandCalls.some((call) => call.kind === 'beginRenderPass')).toBe(false);
    gpu.abortFrame(encoder);

    const injected = setup({}, { caps: { mrt: 2 } });
    const injectedTargets = [
      injected.gpu.createRenderTarget({ width: 4, height: 4, colorFormat: 'RGBA8' }),
      injected.gpu.createRenderTarget({ width: 4, height: 4, colorFormat: 'RGBA8' }),
    ];
    encoder = injected.gpu.beginFrame();
    const stillUnsupported = expectEngineError(
      () => encoder.beginPass({ targets: injectedTargets.map((target) => target.id) }),
      'CAPABILITY_UNAVAILABLE',
    );
    expect(stillUnsupported.details).toEqual({ requested: 2, available: 1 });
    expect(stillUnsupported.hint).toContain('MRT');
    expect(injected.fake.commandCalls.some((call) => call.kind === 'beginRenderPass')).toBe(
      false,
    );
    injected.gpu.abortFrame(encoder);
  });

  test('同一帧多个 Pass / 多目标（单 target 每次）：每个 Pass 都创建独立 native RenderPass 与独立默认 viewport', () => {
    const { fake, gpu } = setup();
    const a = gpu.createRenderTarget({ width: 8, height: 8, colorFormat: 'RGBA8' });
    const b = gpu.createRenderTarget({ width: 12, height: 6, colorFormat: 'RGBA8' });
    const encoder = gpu.beginFrame();
    const passA = encoder.beginPass({ targets: [a.id], clearColor: [1, 0, 0, 1] });
    passA.setViewport(0, 0, 8, 8);
    encoder.endPass();
    const passB = encoder.beginPass({ targets: [b.id], clearColor: [0, 1, 0, 1] });
    passB.setViewport(0, 0, 12, 6);
    encoder.endPass();
    expect(fake.commandCalls.filter((call) => call.kind === 'beginRenderPass')).toHaveLength(2);
    expect(passCallsFor(fake, passA, 'setViewport')[0]?.args).toEqual([0, 0, 8, 8, 0, 1]);
    expect(passCallsFor(fake, passB, 'setViewport')[0]?.args).toEqual([0, 0, 12, 6, 0, 1]);
    expect(passCallsFor(fake, passA, 'end')).toHaveLength(1);
    expect(passCallsFor(fake, passB, 'end')).toHaveLength(1);
    gpu.submit(encoder);
    gpu.present();
  });
});

describe('G4b-2a — 屏幕目标帧纹理 / 深度缓存（fake WebGPU，证据等级 1）', () => {
  test('屏幕目标纹理懒获取：beginFrame 不请求；首个屏幕 Pass 请求一次；同帧多 Pass 复用；下帧重新获取', () => {
    const { fake, screen, gpu } = setup();
    const screenTarget = gpu.getScreenRenderTarget();
    const encoder = gpu.beginFrame();
    expect(screen.calls).toHaveLength(0);
    expect(fake.createdOf('texture')).toHaveLength(0);

    const pass1 = encoder.beginPass({ targets: [screenTarget.id], clearColor: [0, 0, 0, 1] });
    expect(screen.calls).toEqual([{ width: 320, height: 180 }]);
    const view = createdView(fake, 0);
    expect(lastBeginRenderPass(fake).colorAttachments[0]).toEqual({
      view,
      clearValue: { r: 0, g: 0, b: 0, a: 1 },
      loadOp: 'clear',
      storeOp: 'store',
    });
    pass1.setViewport(0, 0, 320, 180);
    encoder.endPass();
    gpu.abortFrame(encoder);
  });

  test('同帧两次屏幕 Pass 复用同一帧纹理与视图（provider 仅调用一次），submit/present 后下帧重新获取', () => {
    const { fake, screen, gpu } = setup();
    const screenTarget = gpu.getScreenRenderTarget();
    const encoder = gpu.beginFrame();
    const pass1 = encoder.beginPass({ targets: [screenTarget.id], clearColor: [0, 0, 0, 1] });
    pass1.setViewport(0, 0, 320, 180);
    encoder.endPass();
    const pass2 = encoder.beginPass({ targets: [screenTarget.id] });
    pass2.setViewport(0, 0, 320, 180);
    encoder.endPass();

    expect(screen.calls).toHaveLength(1);
    expect(fake.createdOf('texture-view')).toHaveLength(1);
    const descriptors = fake.commandCalls
      .filter((call) => call.kind === 'beginRenderPass')
      .map((call) => call.descriptor as WebGPURenderPassDescriptor);
    expect(descriptors).toHaveLength(2);
    expect(descriptors[0]?.colorAttachments[0]?.view).toBe(
      descriptors[1]?.colorAttachments[0]?.view,
    );
    expect(fake.createdOf('texture')).toHaveLength(1);

    gpu.submit(encoder);
    gpu.present();

    // 下一帧重新向 provider 获取纹理并创建新视图。
    const encoder2 = gpu.beginFrame();
    const pass3 = encoder2.beginPass({ targets: [screenTarget.id] });
    pass3.setViewport(0, 0, 320, 180);
    encoder2.endPass();
    expect(screen.calls).toHaveLength(2);
    expect(fake.createdOf('texture')).toHaveLength(2);
    expect(fake.createdOf('texture-view')).toHaveLength(2);
    const descriptors2 = fake.commandCalls
      .filter((call) => call.kind === 'beginRenderPass')
      .map((call) => call.descriptor as WebGPURenderPassDescriptor);
    expect(descriptors2[2]?.colorAttachments[0]?.view).not.toBe(
      descriptors2[0]?.colorAttachments[0]?.view,
    );
    gpu.abortFrame(encoder2);
  });

  test('帧内无屏幕 Pass 时不向 provider 请求纹理；provider 抛错包装 INTERNAL 且不创建 RenderPass，帧可 abort', () => {
    const { fake, screen, gpu } = setup();
    const offscreen = gpu.createRenderTarget({ width: 8, height: 8, colorFormat: 'RGBA8' });
    let encoder = gpu.beginFrame();
    const offscreenPass = encoder.beginPass({ targets: [offscreen.id] });
    offscreenPass.setViewport(0, 0, 8, 8);
    encoder.endPass();
    gpu.submit(encoder);
    gpu.present();
    expect(screen.calls).toHaveLength(0);

    // provider 获取失败。
    const screenTarget = gpu.getScreenRenderTarget();
    screen.setSize(320, 180);
    const provider = screen as unknown as { getCurrentTexture: () => WebGPUTexture };
    const originalGet = provider.getCurrentTexture.bind(screen);
    const error = new Error('swapchain unavailable');
    provider.getCurrentTexture = () => {
      throw error;
    };
    encoder = gpu.beginFrame();
    const beginPassCountBefore = fake.commandCalls.filter(
      (call) => call.kind === 'beginRenderPass',
    ).length;
    const wrapped = expectEngineError(
      () => encoder.beginPass({ targets: [screenTarget.id] }),
      'INTERNAL',
    );
    expect(wrapped.cause).toBe(error);
    expect(
      fake.commandCalls.filter((call) => call.kind === 'beginRenderPass'),
    ).toHaveLength(beginPassCountBefore);
    gpu.abortFrame(encoder);

    provider.getCurrentTexture = originalGet;
    encoder = gpu.beginFrame();
    const pass = encoder.beginPass({ targets: [screenTarget.id] });
    pass.setViewport(0, 0, 320, 180);
    encoder.endPass();
    gpu.abortFrame(encoder);
  });

  test('屏幕目标 destroy 后：provider 帧纹理不被销毁（无 destroy 调用），缓存清空，屏幕深度纹理被销毁', () => {
    const { fake, screen, gpu } = setup({ depthFormat: 'Depth24' });
    const screenTarget = gpu.getScreenRenderTarget();
    const encoder = gpu.beginFrame();
    const pass = encoder.beginPass({
      targets: [screenTarget.id],
      clearDepth: 0.25,
    });
    pass.setViewport(0, 0, 320, 180);
    encoder.endPass();
    gpu.abortFrame(encoder);

    const createdTextures = fake.createdOf('texture');
    expect(createdTextures).toHaveLength(2); // provider 帧纹理 + 屏幕深度纹理
    const depthTexture = createdTextures[1];
    expect(fake.destroyed).toHaveLength(0);

    screenTarget.destroy();
    expect(fake.destroyed).toHaveLength(1);
    expect(fake.destroyed[0]?.id).toBe(depthTexture?.id);
    expect(screen.calls).toHaveLength(1);
    expectEngineError(() => gpu.getScreenRenderTarget(), 'INVALID_STATE');
  });

  test('屏幕深度目标：默认无深度；提供 depthFormat 时懒创建 / 同尺寸复用 / 尺寸变化后重建并销毁旧深度', () => {
    const { fake, screen, gpu } = setup({ depthFormat: 'Depth24Stencil8' });
    expect(fake.createdOf('texture')).toHaveLength(0);
    const screenTarget = gpu.getScreenRenderTarget();

    let encoder = gpu.beginFrame();
    let pass = encoder.beginPass({ targets: [screenTarget.id], clearDepth: 0.5, clearStencil: 2 });
    pass.setViewport(0, 0, 320, 180);
    encoder.endPass();
    // 创建：provider 帧纹理（texture[0]）+ 深度纹理（texture[1]）。
    let textures = fake.createdOf('texture');
    expect(textures).toHaveLength(2);
    const depthRecord = textures[1];
    expect(depthRecord?.descriptor).toMatchObject({
      size: { width: 320, height: 180, depthOrArrayLayers: 1 },
      format: 'depth24plus-stencil8',
      mipLevelCount: 1,
      sampleCount: 1,
    });
    const depthView = createdView(fake, 1);
    expect(lastBeginRenderPass(fake).depthStencilAttachment).toEqual({
      view: depthView,
      depthLoadOp: 'clear',
      depthStoreOp: 'store',
      depthClearValue: 0.5,
      stencilLoadOp: 'clear',
      stencilStoreOp: 'store',
      stencilClearValue: 2,
    });
    // 同帧第二个 Pass 复用深度视图，不新建深度纹理。
    pass = encoder.beginPass({ targets: [screenTarget.id], clearDepth: 1, clearStencil: 0 });
    pass.setViewport(0, 0, 320, 180);
    encoder.endPass();
    expect(fake.createdOf('texture')).toHaveLength(2);
    expect(
      (lastBeginRenderPass(fake).depthStencilAttachment as WebGPURenderPassDepthStencilAttachment)
        .view,
    ).toBe(depthView);
    gpu.submit(encoder);
    gpu.present();

    // 下一帧尺寸不变：仍复用同尺寸屏幕深度纹理，但帧纹理重新获取。
    encoder = gpu.beginFrame();
    pass = encoder.beginPass({ targets: [screenTarget.id], clearDepth: 1 });
    pass.setViewport(0, 0, 320, 180);
    encoder.endPass();
    expect(fake.createdOf('texture')).toHaveLength(3); // 仅新增帧纹理
    gpu.submit(encoder);
    gpu.present();

    // provider 尺寸变化：新旧屏幕深度替换并销毁旧深度纹理。
    screen.setSize(64, 32);
    encoder = gpu.beginFrame();
    pass = encoder.beginPass({ targets: [screenTarget.id], clearDepth: 0.75 });
    pass.setViewport(0, 0, 64, 32);
    encoder.endPass();
    textures = fake.createdOf('texture');
    expect(textures).toHaveLength(5); // 新帧纹理 + 新深度纹理
    const newDepth = textures[4];
    expect(newDepth?.descriptor).toMatchObject({
      size: { width: 64, height: 32, depthOrArrayLayers: 1 },
      format: 'depth24plus-stencil8',
    });
    expect(fake.destroyed).toHaveLength(1);
    expect(fake.destroyed[0]?.id).toBe(depthRecord?.id);
    expect(
      (lastBeginRenderPass(fake).depthStencilAttachment as WebGPURenderPassDepthStencilAttachment)
        .view,
    ).toBe(lastCreatedView(fake));
    gpu.abortFrame(encoder);
  });

  test('屏幕目标无深度时请求 clearDepth → INVALID_ARGUMENT 且不向 provider 获取纹理', () => {
    const { screen, gpu } = setup();
    const screenTarget = gpu.getScreenRenderTarget();
    const encoder = gpu.beginFrame();
    expectEngineError(
      () => encoder.beginPass({ targets: [screenTarget.id], clearDepth: 0.5 }),
      'INVALID_ARGUMENT',
    );
    expect(screen.calls).toHaveLength(0);
    gpu.abortFrame(encoder);
  });

  test('屏幕 provider getCurrentTexture 返回 null → INTERNAL，无 RenderPass 创建', () => {
    const { fake } = setup();
    const provider = new FakeWebGPUScreenProvider({
      device: fake,
      textureFactory: () => null as unknown as WebGPUTexture,
    });
    const gpu2 = new WebGPUDevice(fake, { screen: provider });
    const target2 = gpu2.getScreenRenderTarget();
    const encoder = gpu2.beginFrame();
    const error = expectEngineError(
      () => encoder.beginPass({ targets: [target2.id] }),
      'INTERNAL',
    );
    expect(error.details?.operation).toBe('ScreenProvider.getCurrentTexture');
    expect(fake.commandCalls.some((call) => call.kind === 'beginRenderPass')).toBe(false);
    gpu2.abortFrame(encoder);
  });
});

describe('G4b-2a — PassEncoder：管线 / BindGroup / 缓冲区 / viewport / scissor（fake WebGPU，证据等级 1）', () => {
  test('规范 Pass 原生调用序列：默认 viewport/scissor → setPipeline → setBindGroup → draw 时 setVertexBuffer → draw → end', () => {
    const { fake, gpu, target, group, pipeline, vertexBuffer } = setupBasicDraw();
    const encoder = gpu.beginFrame();
    const pass = encoder.beginPass({ targets: [target.id] });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.setVertexBuffer(0, vertexBuffer);
    pass.draw(3);
    encoder.endPass();
    expect(passMethods(fake, pass)).toEqual([
      'setViewport',
      'setScissorRect',
      'setPipeline',
      'setBindGroup',
      'setVertexBuffer',
      'draw',
      'end',
    ]);
    // Pass 上 setVertexBuffer 不立即调用原生；draw 时才按管线槽位调用。
    expect(passCallsFor(fake, pass, 'setVertexBuffer')).toEqual([
      expect.objectContaining({
        method: 'setVertexBuffer',
        args: [0, fake.createdOf('buffer')[0]?.handle, 0],
      }),
    ]);
    expect(passCallsFor(fake, pass, 'draw')[0]?.args).toEqual([3, 1, 0, 0]);
  });

  test('帧内写时复制（ADR-0026）：同一 Pass 内 draw 后再次 writeBuffer 顶点 Buffer，后续 draw 绑定新原生 Buffer、先前 draw 保留旧引用，submit 后释放旧原生', () => {
    const { fake, gpu, target, group, pipeline, vertexBuffer } = setupBasicDraw();
    const encoder = gpu.beginFrame();
    const pass = encoder.beginPass({ targets: [target.id] });
    gpu.writeBuffer(vertexBuffer, new Float32Array([1, 2, 3, 4, 5, 6, 7, 8]));
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.setVertexBuffer(0, vertexBuffer);
    pass.draw(3);
    // 第一次 draw 已引用该顶点 Buffer；帧内再次写入必须走写时复制。
    gpu.writeBuffer(vertexBuffer, new Float32Array([9, 9, 9, 9, 10, 10, 10, 10]));
    pass.draw(3);
    encoder.endPass();

    const vertexCalls = passCallsFor(fake, pass, 'setVertexBuffer');
    expect(vertexCalls).toHaveLength(2);
    const createdBuffers = fake.createdOf('buffer');
    const oldNative = createdBuffers[0]?.handle;
    const newNative = createdBuffers.at(-1)?.handle;
    expect(oldNative).toBeDefined();
    expect(newNative).toBeDefined();
    expect(newNative).not.toBe(oldNative);
    expect(vertexCalls[0]?.args).toEqual([0, oldNative, 0]);
    expect(vertexCalls[1]?.args).toEqual([0, newNative, 0]);

    // 旧原生在 submit 前仍被本帧引用；submit 结束帧跟踪后释放。
    expect(
      fake.destroyed.some((entry) => entry.kind === 'buffer' && entry.handle === oldNative),
    ).toBe(false);
    gpu.submit(encoder);
    expect(
      fake.destroyed.some((entry) => entry.kind === 'buffer' && entry.handle === oldNative),
    ).toBe(true);
    gpu.present();
  });

  test('setPipeline 校验：未知 / 已销毁 → NOT_FOUND；错误类型 → INVALID_ARGUMENT；布局不兼容保留旧管线；兼容切换生效', () => {
    const { fake, gpu, target, layout, group, pipeline } = setupBasicDraw();
    const pipeline2 = createPipeline(gpu, { bindGroupLayouts: [layout] });
    const otherLayout = gpu.createBindGroupLayout({ entries: [] });
    const incompatible = createPipeline(gpu, { bindGroupLayouts: [otherLayout] });
    const shorter = createPipeline(gpu, { bindGroupLayouts: [] });

    const encoder = gpu.beginFrame();
    const pass = encoder.beginPass({ targets: [target.id] });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    const nativePipeline = fake.createdOf('render-pipeline')[0]?.handle;

    // 未知 / 已销毁 / 错误类型句柄。
    expectEngineError(() => pass.setPipeline(999_999 as PipelineHandle), 'NOT_FOUND');
    const destroyedPipeline = createPipeline(gpu, { bindGroupLayouts: [layout] });
    gpu.destroy(destroyedPipeline);
    expectEngineError(() => pass.setPipeline(destroyedPipeline), 'NOT_FOUND');
    expectEngineError(
      () => pass.setPipeline(group as unknown as PipelineHandle),
      'INVALID_ARGUMENT',
    );
    // 不兼容布局：拒绝且不调用原生 setPipeline，旧管线仍可用于 draw。
    const mismatch1 = expectEngineError(() => pass.setPipeline(incompatible), 'INVALID_ARGUMENT');
    expect(mismatch1.details).toEqual({
      index: 0,
      bindGroupLayout: layout,
      pipelineLayout: otherLayout,
    });
    const mismatch2 = expectEngineError(() => pass.setPipeline(shorter), 'INVALID_ARGUMENT');
    expect(mismatch2.details).toEqual({ index: 0, pipelineLayoutCount: 0 });
    expect(passCallsFor(fake, pass, 'setPipeline')).toHaveLength(1);
    expect(passCallsFor(fake, pass, 'setPipeline')[0]?.args).toEqual([nativePipeline]);

    // 兼容布局切换：原生 setPipeline 再次调用；旧绑定仍可用。
    pass.setPipeline(pipeline2);
    expect(passCallsFor(fake, pass, 'setPipeline')).toHaveLength(2);
    expect(passCallsFor(fake, pass, 'setPipeline')[1]?.args).toEqual([
      fake.createdOf('render-pipeline')[1]?.handle,
    ]);
    encoder.endPass();
    gpu.abortFrame(encoder);
  });

  test('setPipeline 目标格式校验：颜色 / 深度格式必须与 Pass 目标一致（不依赖驱动隐式转换）', () => {
    const { gpu, target } = setupBasicDraw();
    const encoder = gpu.beginFrame();
    const pass = encoder.beginPass({ targets: [target.id] });
    const wrongColor = createPipeline(gpu, { colorFormat: 'R8' }) as PipelineHandle;
    expectEngineError(() => pass.setPipeline(wrongColor), 'INVALID_ARGUMENT');
    const wrongDepth = createPipeline(gpu, { depthFormat: 'Depth24' }) as PipelineHandle;
    expectEngineError(() => pass.setPipeline(wrongDepth), 'INVALID_ARGUMENT');
    const matching = createPipeline(gpu);
    pass.setPipeline(matching);
    encoder.endPass();
    gpu.abortFrame(encoder);
  });

  test('setBindGroup 校验：索引范围 / 管线布局不匹配 / 未知或已销毁 / 错误类型；允许在 setPipeline 前绑定', () => {
    const { fake, gpu, target, group, layout, vertexBuffer } = setupBasicDraw();
    const otherLayout = gpu.createBindGroupLayout({ entries: [] });
    const otherGroup = gpu.createBindGroup({ layout: otherLayout, entries: [] });
    const pipeline = createPipeline(gpu, { bindGroupLayouts: [layout] });

    const encoder = gpu.beginFrame();
    const pass = encoder.beginPass({ targets: [target.id] });
    for (const index of [-1, 1.5, gpu.limits.maxBindGroups]) {
      expectEngineError(() => pass.setBindGroup(index, group), 'INVALID_ARGUMENT');
    }
    expectEngineError(() => pass.setBindGroup(0, 999_999 as BindGroupHandle), 'NOT_FOUND');
    const destroyed = gpu.createBindGroup({ layout, entries: [] });
    gpu.destroy(destroyed);
    expectEngineError(() => pass.setBindGroup(0, destroyed), 'NOT_FOUND');
    expectEngineError(
      () => pass.setBindGroup(0, layout as unknown as BindGroupHandle),
      'INVALID_ARGUMENT',
    );

    // setPipeline 前绑定：任何合法 group 允许（此时无布局可比较）；原生调用延迟到 draw。
    pass.setBindGroup(0, otherGroup);
    expect(passCallsFor(fake, pass, 'setBindGroup')).toHaveLength(0);
    // 绑定后切换到布局不匹配的管线被拒绝，且不调用原生 setPipeline。
    expectEngineError(() => pass.setPipeline(pipeline), 'INVALID_ARGUMENT');
    expect(passCallsFor(fake, pass, 'setPipeline')).toHaveLength(0);

    // 用匹配 otherGroup 布局的管线继续；再 try 不匹配 slot / 越界 slot。
    const otherPipeline = createPipeline(gpu, { bindGroupLayouts: [otherLayout] });
    pass.setPipeline(otherPipeline);
    expectEngineError(() => pass.setBindGroup(0, group), 'INVALID_ARGUMENT');
    expectEngineError(() => pass.setBindGroup(1, otherGroup), 'INVALID_ARGUMENT');
    // 合法匹配绑定仍延迟原生调用；draw 时才发出一次原生 setBindGroup。
    pass.setBindGroup(0, otherGroup);
    expect(passCallsFor(fake, pass, 'setBindGroup')).toHaveLength(0);
    pass.setVertexBuffer(0, vertexBuffer);
    pass.draw(2);
    expect(passCallsFor(fake, pass, 'setBindGroup')).toHaveLength(1);
    expect(passCallsFor(fake, pass, 'setBindGroup')[0]?.args).toEqual([
      0,
      fake.lastCreated('bind-group')?.handle,
    ]);
    encoder.endPass();
    gpu.abortFrame(encoder);
  });

  test('setVertexBuffer 校验：槽位 / 句柄 / usage / offset 非负且 4 字节对齐；不立即调用原生', () => {
    const { fake, gpu, target } = setupBasicDraw();
    const noUsage = gpu.createBuffer({ size: 16, usage: ['uniform'] });
    const buffer = gpu.createBuffer({ size: 16, usage: ['vertex'] });
    const encoder = gpu.beginFrame();
    const pass = encoder.beginPass({ targets: [target.id] });

    for (const slot of [-1, 1.5, gpu.limits.maxVertexBuffers]) {
      expectEngineError(() => pass.setVertexBuffer(slot, buffer), 'INVALID_ARGUMENT');
    }
    expectEngineError(() => pass.setVertexBuffer(0, 999_999 as BufferHandle), 'NOT_FOUND');
    const destroyed = gpu.createBuffer({ size: 16, usage: ['vertex'] });
    gpu.destroy(destroyed);
    expectEngineError(() => pass.setVertexBuffer(0, destroyed), 'NOT_FOUND');
    expectEngineError(
      () => pass.setVertexBuffer(0, noUsage),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => pass.setVertexBuffer(0, buffer, -4),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => pass.setVertexBuffer(0, buffer, 1.5),
      'INVALID_ARGUMENT',
    );
    const alignErr = expectEngineError(
      () => pass.setVertexBuffer(0, buffer, 2),
      'INVALID_ARGUMENT',
    );
    expect(alignErr.message).toContain('4 字节对齐');
    expectEngineError(
      () => pass.setVertexBuffer(0, buffer, 1),
      'INVALID_ARGUMENT',
    );
    // 合法 offset 4 可用；本步骤不触发原生 setVertexBuffer。
    pass.setVertexBuffer(0, buffer, 4);
    expect(passCallsFor(fake, pass, 'setVertexBuffer')).toHaveLength(0);
    encoder.endPass();
    gpu.abortFrame(encoder);
  });

  test('setIndexBuffer 校验：usage / 格式 / offset 非负且按索引大小对齐；不立即调用原生', () => {
    const { fake, gpu, target } = setupBasicDraw();
    const noUsage = gpu.createBuffer({ size: 16, usage: ['vertex'] });
    const buffer = gpu.createBuffer({ size: 16, usage: ['index'] });
    const encoder = gpu.beginFrame();
    const pass = encoder.beginPass({ targets: [target.id] });

    expectEngineError(() => pass.setIndexBuffer(999_999 as BufferHandle, 'uint16'), 'NOT_FOUND');
    expectEngineError(
      () => pass.setIndexBuffer(noUsage, 'uint16'),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => pass.setIndexBuffer(buffer, 'uint8' as never),
      'INVALID_ARGUMENT',
    );
    expectEngineError(() => pass.setIndexBuffer(buffer, 'uint16', -2), 'INVALID_ARGUMENT');
    expectEngineError(() => pass.setIndexBuffer(buffer, 'uint16', 1.5), 'INVALID_ARGUMENT');
    expectEngineError(() => pass.setIndexBuffer(buffer, 'uint16', 1), 'INVALID_ARGUMENT');
    expectEngineError(() => pass.setIndexBuffer(buffer, 'uint32', 2), 'INVALID_ARGUMENT');
    pass.setIndexBuffer(buffer, 'uint16', 2);
    pass.setIndexBuffer(buffer, 'uint32', 4);
    expect(passCallsFor(fake, pass, 'setIndexBuffer')).toHaveLength(0);
    encoder.endPass();
    gpu.abortFrame(encoder);
  });

  test('setViewport：有限 / 宽高 > 0 校验；允许负数与浮点，原样传 (x, y, w, h, 0, 1)，无 Y 翻转', () => {
    const { fake, gpu, target } = setupBasicDraw();
    const encoder = gpu.beginFrame();
    const pass = encoder.beginPass({ targets: [target.id] });
    const before = passCallsFor(fake, pass, 'setViewport').length;

    for (const [x, y, w, h] of [
      [Number.NaN, 0, 8, 8],
      [0, Number.POSITIVE_INFINITY, 8, 8],
      [0, 0, Number.NaN, 8],
      [0, 0, 8, Number.NEGATIVE_INFINITY],
      [0, 0, 0, 8],
      [0, 0, 8, 0],
      [0, 0, -8, 8],
      [0, 0, 8, -1],
    ] as const) {
      expectEngineError(() => pass.setViewport(x, y, w, h), 'INVALID_ARGUMENT');
    }
    expect(passCallsFor(fake, pass, 'setViewport')).toHaveLength(before);

    // 负数 / 小数 / 大于目标尺寸的 viewport 均按引擎契约传给 WebGPU 原生（不做翻转 / 钳制）。
    pass.setViewport(-1.5, 2.25, 10.5, 5.25);
    const calls = passCallsFor(fake, pass, 'setViewport');
    expect(calls).toHaveLength(before + 1);
    expect(calls.at(-1)?.args).toEqual([-1.5, 2.25, 10.5, 5.25, 0, 1]);
    encoder.endPass();
    gpu.abortFrame(encoder);
  });

  test('setScissorRect：共享有限 / 非负宽高校验；WebGPU 额外要求非负 32 位整数（负数 / 小数报 INVALID_ARGUMENT，不静默取整）', () => {
    const { fake, gpu, target } = setupBasicDraw();
    const encoder = gpu.beginFrame();
    const pass = encoder.beginPass({ targets: [target.id] });
    const before = passCallsFor(fake, pass, 'setScissorRect').length;

    // 共享校验失败：非有限 / 宽高为负。
    for (const [x, y, w, h] of [
      [Number.NaN, 0, 8, 8],
      [0, Number.POSITIVE_INFINITY, 8, 8],
      [0, 0, Number.NaN, 8],
      [0, 0, 8, Number.NEGATIVE_INFINITY],
      [0, 0, -1, 8],
      [0, 0, 8, -1],
    ] as const) {
      expectEngineError(() => pass.setScissorRect(x, y, w, h), 'INVALID_ARGUMENT');
    }
    // WebGPU 额外严格性：负数坐标 / 小数无法用 GPUIntegerCoordinate 无损表示。
    for (const [x, y, w, h] of [
      [-1, 0, 8, 8],
      [0, -1, 8, 8],
      [0.5, 0, 8, 8],
      [0, 0, 8.5, 8],
      [0, 0, 8, 0.25],
      [0, 0, 0x1_0000_0000, 8],
      [0, 0, 8, 0x1_0000_0000],
    ] as const) {
      const error = expectEngineError(() => pass.setScissorRect(x, y, w, h), 'INVALID_ARGUMENT');
      expect(error.hint).toContain('不静默取整');
    }
    expect(passCallsFor(fake, pass, 'setScissorRect')).toHaveLength(before);

    // 超出目标尺寸的整数矩形显式拒绝（16x16 目标），不静默裁剪、不调用原生。
    for (const [x, y, w, h] of [
      [0, 0, 17, 16],
      [0, 0, 16, 17],
      [15, 15, 2, 1],
      [1, 1, 0xffff_ffff, 0xffff_ffff],
    ] as const) {
      const error = expectEngineError(() => pass.setScissorRect(x, y, w, h), 'INVALID_ARGUMENT');
      expect(error.hint).toContain('RenderTarget 尺寸内');
    }
    // 合法整数（含 0 宽高、贴边矩形）原样传入。
    pass.setScissorRect(1, 2, 0, 0);
    expect(passCallsFor(fake, pass, 'setScissorRect').at(-1)?.args).toEqual([1, 2, 0, 0]);
    pass.setScissorRect(0, 0, 16, 16);
    expect(passCallsFor(fake, pass, 'setScissorRect').at(-1)?.args).toEqual([0, 0, 16, 16]);
    encoder.endPass();
    gpu.abortFrame(encoder);
  });

  test('目标在 Pass 中被 destroy 后：setViewport / setScissorRect / draw 报 NOT_FOUND，不调用原生 draw', () => {
    const { fake, gpu, target, group, pipeline, vertexBuffer } = setupBasicDraw();
    const encoder = gpu.beginFrame();
    const pass = encoder.beginPass({ targets: [target.id] });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.setVertexBuffer(0, vertexBuffer);
    target.destroy();
    const viewportCalls = passCallsFor(fake, pass, 'setViewport').length;
    const scissorCalls = passCallsFor(fake, pass, 'setScissorRect').length;
    expectEngineError(() => pass.setViewport(0, 0, 8, 8), 'NOT_FOUND');
    expectEngineError(() => pass.setScissorRect(0, 0, 8, 8), 'NOT_FOUND');
    expectEngineError(() => pass.draw(3), 'NOT_FOUND');
    expect(passCallsFor(fake, pass, 'setViewport')).toHaveLength(viewportCalls);
    expect(passCallsFor(fake, pass, 'setScissorRect')).toHaveLength(scissorCalls);
    expect(passCallsFor(fake, pass, 'draw')).toHaveLength(0);
    expect(() => encoder.endPass()).not.toThrow();
    gpu.abortFrame(encoder);
  });

  test('Pass 结束后所有 PassEncoder 方法 INVALID_STATE（含 draw / drawIndexed / viewport / scissor / bind）', () => {
    const { gpu, target, group, pipeline, vertexBuffer } = setupBasicDraw();
    const encoder = gpu.beginFrame();
    const pass = encoder.beginPass({ targets: [target.id] });
    encoder.endPass();
    expectEngineError(() => pass.setPipeline(pipeline), 'INVALID_STATE');
    expectEngineError(() => pass.setBindGroup(0, group), 'INVALID_STATE');
    expectEngineError(() => pass.setVertexBuffer(0, vertexBuffer), 'INVALID_STATE');
    expectEngineError(() => pass.setIndexBuffer(vertexBuffer, 'uint16'), 'INVALID_STATE');
    expectEngineError(() => pass.setViewport(0, 0, 8, 8), 'INVALID_STATE');
    expectEngineError(() => pass.setScissorRect(0, 0, 8, 8), 'INVALID_STATE');
    expectEngineError(() => pass.draw(3), 'INVALID_STATE');
    expectEngineError(() => pass.drawIndexed(3), 'INVALID_STATE');
    gpu.abortFrame(encoder);
  });
});

describe('G4b-2a — draw 契约与原生调用（ADR-0019，fake WebGPU，证据等级 1）', () => {
  test('draw 前置条件：缺 pipeline / 缺 BindGroup / 缺 vertex buffer → INVALID_STATE；参数非法 → INVALID_ARGUMENT 且不调用原生 draw', () => {
    const { fake, gpu, target, group, pipeline, vertexBuffer } = setupBasicDraw();
    const encoder = gpu.beginFrame();
    const pass = encoder.beginPass({ targets: [target.id] });

    expectEngineError(() => pass.draw(3), 'INVALID_STATE'); // 无 pipeline
    pass.setPipeline(pipeline);
    expectEngineError(() => pass.draw(3), 'INVALID_STATE'); // 无 bind group
    pass.setBindGroup(0, group);
    expectEngineError(() => pass.draw(3), 'INVALID_STATE'); // 无 vertex buffer
    pass.setVertexBuffer(0, vertexBuffer);

    for (const args of [
      [-1, 1, 0, 0],
      [1.5, 1, 0, 0],
      [3, -1, 0, 0],
      [3, 1.5, 0, 0],
      [3, 1, -1, 0],
      [3, 1, 0.5, 0],
      [3, 1, 0, -1],
      [3, 1, 0, 0.25],
    ] as const) {
      expectEngineError(
        () => pass.draw(...(args as readonly [number, number, number, number])),
        'INVALID_ARGUMENT',
      );
    }
    expect(passCallsFor(fake, pass, 'draw')).toHaveLength(0);

    // 失败后 Pass 仍可用。
    pass.draw(3);
    expect(passCallsFor(fake, pass, 'draw')).toHaveLength(1);
    encoder.endPass();
    gpu.abortFrame(encoder);
  });

  test('draw 参数与原生调用：firstVertex 原样传；firstInstance 归零 + instance-step 属性偏移仿真（ADR-0038）', () => {
    const { fake, gpu, target, group, pipeline } = setupBasicDraw();
    const vertexBuffer = gpu.createBuffer({ size: 64, usage: ['vertex'] });
    const encoder = gpu.beginFrame();
    const pass = encoder.beginPass({ targets: [target.id] });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.setVertexBuffer(0, vertexBuffer, 8);
    pass.draw(3, 2, 1, 4);

    const calls = passCallsFor(fake, pass, 'draw');
    expect(calls).toHaveLength(1);
    // 契约（ADR-0019 §6）：instance_index 从 0 起，故原生 firstInstance 归零。
    expect(calls[0]?.args).toEqual([3, 2, 1, 0]);
    // 默认 layout 为 vertex-step：firstInstance 不改变 vertex-step 属性偏移，仍为 setVertexBuffer 的 8。
    expect(passCallsFor(fake, pass, 'setVertexBuffer').at(-1)?.args).toEqual([
      0,
      fake.createdOf('buffer').at(-1)?.handle,
      8,
    ]);
    encoder.endPass();
    gpu.abortFrame(encoder);
  });

  test('零计数 draw(0) / draw(3, 0)：校验前置条件与范围后返回，不调用原生 setVertexBuffer / draw', () => {
    const { fake, gpu, target, group, pipeline, vertexBuffer } = setupBasicDraw();
    const encoder = gpu.beginFrame();
    const pass = encoder.beginPass({ targets: [target.id] });

    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    // 缺 vertex buffer 时即使 vertexCount=0 也先报 INVALID_STATE。
    expectEngineError(() => pass.draw(0), 'INVALID_STATE');
    pass.setVertexBuffer(0, vertexBuffer);
    const before = passCallsFor(fake, pass).length;
    pass.draw(0);
    pass.draw(3, 0);
    expect(passCallsFor(fake, pass)).toHaveLength(before);
    expect(passCallsFor(fake, pass, 'draw')).toHaveLength(0);
    // 零计数仍校验顶点范围（draw(5) 越界）。
    expectEngineError(() => pass.draw(5), 'INVALID_ARGUMENT');
    expectEngineError(() => pass.draw(5, 0), 'INVALID_ARGUMENT');
    encoder.endPass();
    gpu.abortFrame(encoder);
  });

  test('顶点缓冲范围（ADR-0019 §4）：firstVertex / vertexCount / offsetBytes / arrayStride / 多属性最大末端', () => {
    const { fake, gpu, target, group, pipeline } = setupBasicDraw();
    // stride 8 = float32x2 (8 bytes)；32 字节 = 4 个顶点。
    const buffer = gpu.createBuffer({ size: 32, usage: ['vertex'] });
    const encoder = gpu.beginFrame();
    const pass = encoder.beginPass({ targets: [target.id] });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.setVertexBuffer(0, buffer);

    pass.draw(4); // 需要 (0+4-1)*8+8 = 32 <= 32
    const err = expectEngineError(() => pass.draw(5), 'INVALID_ARGUMENT');
    expect(err.message).toContain('draw 顶点缓冲越界');
    expect(err.details).toBeUndefined();
    expect(passCallsFor(fake, pass, 'draw')).toHaveLength(1);

    // offsetBytes=8：3 个顶点 (8+2*8+8=32) 合法；4 个越界。
    pass.setVertexBuffer(0, buffer, 8);
    pass.draw(3);
    expectEngineError(() => pass.draw(4), 'INVALID_ARGUMENT');
    expect(passCallsFor(fake, pass, 'draw')).toHaveLength(2);

    // offset > buffer.size：draw 时校验失败。
    pass.setVertexBuffer(0, buffer, 36);
    expectEngineError(() => pass.draw(1), 'INVALID_ARGUMENT');
    pass.setViewport(0, 0, 16, 16);
    encoder.endPass();

    // 多属性最大末端 attr 末端 8 + 4 = 12，stride 12；24 字节允许 2 个顶点，3 个越界。
    const multiLayout = gpu.createBindGroupLayout({ entries: [] });
    const multiGroup = gpu.createBindGroup({ layout: multiLayout, entries: [] });
    const multiPipeline = createPipeline(gpu, {
      bindGroupLayouts: [multiLayout],
      vertexBuffers: [
        {
          slot: 0,
          arrayStride: 12,
          stepMode: 'vertex',
          attributes: [
            { format: 'float32x2', offset: 0, shaderLocation: 0 },
            { format: 'float32', offset: 8, shaderLocation: 1 },
          ],
        },
      ],
    });
    const multiBuffer = gpu.createBuffer({ size: 24, usage: ['vertex'] });
    const pass2 = encoder.beginPass({ targets: [target.id] });
    pass2.setPipeline(multiPipeline);
    pass2.setBindGroup(0, multiGroup);
    pass2.setVertexBuffer(0, multiBuffer);
    pass2.draw(2);
    expectEngineError(() => pass2.draw(3), 'INVALID_ARGUMENT');
    expect(passCallsFor(fake, pass2, 'draw')).toHaveLength(1);
    pass2.setViewport(0, 0, 16, 16);
    encoder.endPass();
    gpu.abortFrame(encoder);
  });

  test('instancing stepMode 范围：按 firstInstance / instanceCount 校验；vertex step 忽略 instance 参数', () => {
    const { fake, gpu, target } = setupBasicDraw();
    const layout = gpu.createBindGroupLayout({ entries: [] });
    const group = gpu.createBindGroup({ layout, entries: [] });
    const pipeline = createPipeline(gpu, {
      bindGroupLayouts: [layout],
      vertexBuffers: [
        {
          slot: 0,
          arrayStride: 8,
          stepMode: 'vertex',
          attributes: [{ format: 'float32x2', offset: 0, shaderLocation: 0 }],
        },
        {
          slot: 1,
          arrayStride: 4,
          stepMode: 'instance',
          attributes: [{ format: 'float32', offset: 0, shaderLocation: 1 }],
        },
      ],
    });
    const vertexBuffer = gpu.createBuffer({ size: 24, usage: ['vertex'] }); // 3 顶点
    const instanceBuffer = gpu.createBuffer({ size: 8, usage: ['vertex'] }); // 2 实例
    const encoder = gpu.beginFrame();
    const pass = encoder.beginPass({ targets: [target.id] });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.setVertexBuffer(0, vertexBuffer);
    pass.setVertexBuffer(1, instanceBuffer);

    // instanceCount 超限（需要 (0+3-1)*4+4=12 > 8）。
    expectEngineError(() => pass.draw(3, 3), 'INVALID_ARGUMENT');
    pass.draw(3, 2); // >= 2*4 = 8
    expect(passCallsFor(fake, pass, 'draw').at(-1)?.args).toEqual([3, 2, 0, 0]);
    // firstInstance=1, instanceCount=1 需要 (1+1-1)*4+4=8 合法；instanceCount=2 需要 12 越界。
    expectEngineError(() => pass.draw(3, 2, 0, 1), 'INVALID_ARGUMENT');
    pass.draw(3, 1, 0, 1);
    // ADR-0038：原生 firstInstance 归零；instance-step（slot 1, stride 4）偏移仿真 += 1*4=4。
    expect(passCallsFor(fake, pass, 'draw').at(-1)?.args).toEqual([3, 1, 0, 0]);
    expect(passCallsFor(fake, pass, 'setVertexBuffer').at(-1)?.args).toEqual([
      1,
      fake.createdOf('buffer').at(-1)?.handle,
      4,
    ]);
    // vertex buffer 只允许 3 个顶点：firstVertex=1,vertexCount=3 需要 (1+3-1)*8+8=32 > 24。
    expectEngineError(() => pass.draw(3, 1, 1, 0), 'INVALID_ARGUMENT');
    pass.draw(2, 1, 1, 0); // 需要 (1+2-1)*8+8=24 合法
    expect(passCallsFor(fake, pass, 'draw')).toHaveLength(3);

    // 原生 setVertexBuffer 仅对管线声明的槽位（按管线顺序 0 then 1）在 draw 时调用。
    const nativeSetCalls = passCallsFor(fake, pass, 'setVertexBuffer');
    expect(nativeSetCalls).toHaveLength(6); // 3 次成功 draw × 2 槽位
    expect(nativeSetCalls.slice(0, 2).map((call) => call.args[0])).toEqual([0, 1]);
    encoder.endPass();
    gpu.abortFrame(encoder);
  });

  test('未在管线声明的额外 vertex buffer 槽位不会传给原生；声明槽位缺失仍 INVALID_STATE', () => {
    const { fake, gpu, target, group, pipeline, vertexBuffer } = setupBasicDraw();
    const extra = gpu.createBuffer({ size: 16, usage: ['vertex'] });
    const encoder = gpu.beginFrame();
    const pass = encoder.beginPass({ targets: [target.id] });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.setVertexBuffer(0, vertexBuffer);
    pass.setVertexBuffer(3, extra);
    pass.draw(2);
    expect(passCallsFor(fake, pass, 'setVertexBuffer')).toHaveLength(1);
    expect(passCallsFor(fake, pass, 'setVertexBuffer')[0]?.args[0]).toBe(0);
    encoder.endPass();
    gpu.abortFrame(encoder);

    // 管线声明 slot 0 与 slot 2，仅绑定 slot 0 → INVALID_STATE。
    const layout2 = gpu.createBindGroupLayout({ entries: [] });
    const group2 = gpu.createBindGroup({ layout: layout2, entries: [] });
    const twoSlotPipeline = createPipeline(gpu, {
      bindGroupLayouts: [layout2],
      vertexBuffers: [
        {
          slot: 0,
          arrayStride: 8,
          stepMode: 'vertex',
          attributes: [{ format: 'float32x2', offset: 0, shaderLocation: 0 }],
        },
        {
          slot: 2,
          arrayStride: 8,
          stepMode: 'vertex',
          attributes: [{ format: 'float32x2', offset: 0, shaderLocation: 1 }],
        },
      ],
    });
    const encoder2 = gpu.beginFrame();
    const pass2 = encoder2.beginPass({ targets: [target.id] });
    pass2.setPipeline(twoSlotPipeline);
    pass2.setBindGroup(0, group2);
    pass2.setVertexBuffer(0, vertexBuffer);
    const err = expectEngineError(() => pass2.draw(2), 'INVALID_STATE');
    expect(err.details?.slot).toBe(2);
    encoder2.endPass();
    gpu.abortFrame(encoder2);
  });
});

describe('G4b-2a — drawIndexed 契约与原生调用（ADR-0019，fake WebGPU，证据等级 1）', () => {
  function setupIndexed(): ReturnType<typeof setupBasicDraw> & { indexBuffer: BufferHandle } {
    const base = setupBasicDraw();
    const indexBuffer = base.gpu.createBuffer({ size: 12, usage: ['index'] });
    return { ...base, indexBuffer };
  }

  test('drawIndexed 缺 index buffer → INVALID_STATE；缺 pipeline / bind group / vertex buffer → INVALID_STATE', () => {
    const base = setupBasicDraw();
    const indexBuffer = base.gpu.createBuffer({ size: 12, usage: ['index'] });
    const encoder = base.gpu.beginFrame();
    const pass = encoder.beginPass({ targets: [base.target.id] });
    expectEngineError(() => pass.drawIndexed(3), 'INVALID_STATE');
    pass.setPipeline(base.pipeline);
    expectEngineError(() => pass.drawIndexed(3), 'INVALID_STATE');
    pass.setBindGroup(0, base.group);
    expectEngineError(() => pass.drawIndexed(3), 'INVALID_STATE');
    pass.setVertexBuffer(0, base.vertexBuffer);
    // 缺 index buffer。
    expectEngineError(() => pass.drawIndexed(3), 'INVALID_STATE');
    pass.setIndexBuffer(indexBuffer, 'uint16', 0);
    pass.drawIndexed(3);
    expect(passCallsFor(base.fake, pass, 'drawIndexed')).toHaveLength(1);
    encoder.endPass();
    base.gpu.abortFrame(encoder);
  });

  test('drawIndexed 参数校验（非负整数）与原生调用顺序：setVertexBuffer → setIndexBuffer → drawIndexed（baseVertex/firstInstance 归零 + 偏移仿真）', () => {
    const { fake, gpu, target, group, pipeline, indexBuffer } = setupIndexed();
    const vertexBuffer = gpu.createBuffer({ size: 64, usage: ['vertex'] });
    const encoder = gpu.beginFrame();
    const pass = encoder.beginPass({ targets: [target.id] });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.setVertexBuffer(0, vertexBuffer);
    pass.setIndexBuffer(indexBuffer, 'uint16', 2);

    for (const args of [
      [-1, 1, 0, 0, 0],
      [1.5, 1, 0, 0, 0],
      [3, -1, 0, 0, 0],
      [3, 1.5, 0, 0, 0],
      [3, 1, -1, 0, 0],
      [3, 1, 0.5, 0, 0],
      [3, 1, 0, -1, 0],
      [3, 1, 0, 0.5, 0],
      [3, 1, 0, 0, -1],
      [3, 1, 0, 0, 0.25],
    ] as const) {
      expectEngineError(
        () => pass.drawIndexed(...(args as readonly [number, number, number, number, number])),
        'INVALID_ARGUMENT',
      );
    }
    expect(passCallsFor(fake, pass, 'drawIndexed')).toHaveLength(0);

    pass.drawIndexed(3, 2, 1, 2, 4);
    const native = passCallsFor(fake, pass);
    const relevant = native.filter(
      (call) =>
        call.method === 'setVertexBuffer' ||
        call.method === 'setIndexBuffer' ||
        call.method === 'drawIndexed',
    );
    expect(relevant.map((call) => call.method)).toEqual([
      'setVertexBuffer',
      'setIndexBuffer',
      'drawIndexed',
    ]);
    // ADR-0038：baseVertex=2 → vertex-step(slot0, stride 8) 偏移 += 2*8=16；
    // firstInstance=4 → 无 instance-step 布局，不改偏移；原生 drawIndexed 两参数归零。
    expect(relevant[0]?.args).toEqual([0, fake.createdOf('buffer')[2]?.handle, 16]);
    expect(relevant[1]?.args).toEqual([fake.createdOf('buffer')[1]?.handle, 'uint16', 2]);
    expect(relevant[2]?.args).toEqual([3, 2, 1, 0, 0]);
    encoder.endPass();
    gpu.abortFrame(encoder);
  });

  test('索引缓冲范围（offset + (firstIndex + indexCount) × indexSize <= size）与 uint16 / uint32 边界', () => {
    const { fake, gpu, target, group, pipeline, vertexBuffer } = setupBasicDraw();
    const encoder = gpu.beginFrame();
    const pass = encoder.beginPass({ targets: [target.id] });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.setVertexBuffer(0, vertexBuffer);

    const indexU16 = gpu.createBuffer({ size: 8, usage: ['index'] });
    pass.setIndexBuffer(indexU16, 'uint16', 2);
    pass.drawIndexed(2, 1, 1); // 2 + (1+2)*2 = 8 合法
    const err = expectEngineError(() => pass.drawIndexed(3, 1, 1), 'INVALID_ARGUMENT');
    expect(err.message).toContain('drawIndexed 索引缓冲越界');
    expect(passCallsFor(fake, pass, 'drawIndexed')).toHaveLength(1);

    const indexU32 = gpu.createBuffer({ size: 16, usage: ['index'] });
    pass.setIndexBuffer(indexU32, 'uint32', 4);
    pass.drawIndexed(2, 1, 1); // 4 + (1+2)*4 = 16 合法
    expectEngineError(() => pass.drawIndexed(3, 1, 1), 'INVALID_ARGUMENT');
    expect(passCallsFor(fake, pass, 'drawIndexed')).toHaveLength(2);
    // 索引原生调用的 type / offset 正确。
    const nativeDraws = passCallsFor(fake, pass, 'setIndexBuffer');
    expect(nativeDraws.map((call) => call.args[1])).toEqual(['uint16', 'uint32']);
    expect(nativeDraws.map((call) => call.args[2])).toEqual([2, 4]);
    encoder.endPass();
    gpu.abortFrame(encoder);
  });

  test('baseVertex 顶点范围：按 baseVertex 起始校验（仅最小顶点），原生归零 + 属性偏移仿真（ADR-0038）', () => {
    const { fake, gpu, target, group, pipeline, indexBuffer } = setupIndexed();
    // 24 字节 = 3 个顶点（stride 8）；baseVertex=2 需 (2+1-1)*8+8=24 合法；baseVertex=3 越界。
    const vertexBuffer = gpu.createBuffer({ size: 24, usage: ['vertex'] });
    const encoder = gpu.beginFrame();
    const pass = encoder.beginPass({ targets: [target.id] });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.setVertexBuffer(0, vertexBuffer);
    pass.setIndexBuffer(indexBuffer, 'uint16', 0);

    pass.drawIndexed(2, 1, 0, 2, 0);
    expect(passCallsFor(fake, pass, 'drawIndexed').at(-1)?.args).toEqual([2, 1, 0, 0, 0]);
    expectEngineError(() => pass.drawIndexed(2, 1, 0, 3, 0), 'INVALID_ARGUMENT');
    // baseVertex=0, indexCount=3, firstInstance=2：vertex step 只按 baseVertex 校验。
    pass.drawIndexed(3, 2, 0, 0, 2);
    expect(passCallsFor(fake, pass, 'drawIndexed').at(-1)?.args).toEqual([3, 2, 0, 0, 0]);
    // 每次成功 draw 都重绑顶点缓冲以应用偏移仿真（与 WebGL2 applyVertexInputs 对齐）。
    // setVertexBuffer() 仅登记句柄，native setVertexBuffer 在 draw 时发出；越界那次不发。
    // 第 1 次 draw(baseVertex=2)：vertex-step offset += 2*8=16；
    // 第 2 次 draw(baseVertex=0, firstInstance=2)：vertex-step 不受 firstInstance 影响，offset=0。
    const setNative = passCallsFor(fake, pass, 'setVertexBuffer');
    expect(setNative).toHaveLength(2);
    const vbHandle = fake.createdOf('buffer').at(-1)?.handle;
    expect(setNative[0]?.args).toEqual([0, vbHandle, 16]);
    expect(setNative[1]?.args).toEqual([0, vbHandle, 0]);
    encoder.endPass();
    gpu.abortFrame(encoder);
  });

  test('零计数 drawIndexed(0) / drawIndexed(3, 0)：校验前置与范围但不调用原生 setIndexBuffer / drawIndexed', () => {
    const { fake, gpu, target, group, pipeline, vertexBuffer, indexBuffer } = setupIndexed();
    const encoder = gpu.beginFrame();
    const pass = encoder.beginPass({ targets: [target.id] });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.setVertexBuffer(0, vertexBuffer);
    pass.setIndexBuffer(indexBuffer, 'uint16', 0);
    const before = passCallsFor(fake, pass).length;

    pass.drawIndexed(0);
    pass.drawIndexed(3, 0);
    expect(passCallsFor(fake, pass)).toHaveLength(before);
    expect(passCallsFor(fake, pass, 'setIndexBuffer')).toHaveLength(0);
    expect(passCallsFor(fake, pass, 'drawIndexed')).toHaveLength(0);

    // 零 indexCount 仍校验索引缓冲范围：offset=8, firstIndex=1 → 8+1*2=10 > 12? 12 合法; firstIndex=3 → 14 > 12 越界。
    pass.setIndexBuffer(indexBuffer, 'uint16', 8);
    pass.drawIndexed(0, 1, 2); // 8 + 2*2 = 12 合法
    expectEngineError(() => pass.drawIndexed(0, 1, 3), 'INVALID_ARGUMENT');
    expect(passCallsFor(fake, pass, 'drawIndexed')).toHaveLength(0);
    encoder.endPass();
    gpu.abortFrame(encoder);
  });

  test('index buffer 被 destroy 后 drawIndexed → NOT_FOUND（setIndexBuffer 后失效）', () => {
    const { fake, gpu, target, group, pipeline, vertexBuffer, indexBuffer } = setupIndexed();
    const encoder = gpu.beginFrame();
    const pass = encoder.beginPass({ targets: [target.id] });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.setVertexBuffer(0, vertexBuffer);
    pass.setIndexBuffer(indexBuffer, 'uint16');
    gpu.destroy(indexBuffer);
    expectEngineError(() => pass.drawIndexed(3), 'NOT_FOUND');
    expect(passCallsFor(fake, pass, 'drawIndexed')).toHaveLength(0);
    encoder.endPass();
    gpu.abortFrame(encoder);
  });
});

describe('G4b-2a — draw 时 BindGroup 解析 / 目标 resize 重建 / 资源失效（ADR-0019 §7，fake WebGPU，证据等级 1）', () => {
  test('BindGroup 绑定后销毁 → draw 时 NOT_FOUND，不调用原生 draw', () => {
    const { fake, gpu, target, group, pipeline, vertexBuffer } = setupBasicDraw();
    const encoder = gpu.beginFrame();
    const pass = encoder.beginPass({ targets: [target.id] });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.setVertexBuffer(0, vertexBuffer);
    gpu.destroy(group);
    expectEngineError(() => pass.draw(3), 'NOT_FOUND');
    expect(passCallsFor(fake, pass, 'draw')).toHaveLength(0);
    encoder.endPass();
    gpu.abortFrame(encoder);
  });

  test('BindGroup 条目引用的 Buffer / Sampler / Texture 任一销毁 → draw 时 NOT_FOUND（不调用原生 draw）', () => {
    const { fake, gpu } = setup();
    const target = gpu.createRenderTarget({ width: 8, height: 8, colorFormat: 'RGBA8' });
    const layout = gpu.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: ['vertex'], kind: 'uniform-buffer' },
        { binding: 1, visibility: ['fragment'], kind: 'texture' },
        { binding: 2, visibility: ['fragment'], kind: 'sampler' },
      ],
    });
    const pipeline = createPipeline(gpu, { bindGroupLayouts: [layout] });
    const vertexBuffer = gpu.createBuffer({ size: 32, usage: ['vertex'] });
    const cases: (() => { group: BindGroupHandle; destroy: () => void })[] = [
      () => {
        const resource = gpu.createBuffer({ size: 16, usage: ['uniform'] });
        const group = gpu.createBindGroup({
          layout,
          entries: [
            { binding: 0, buffer: resource },
            { binding: 1, texture: gpu.createTexture({ width: 2, height: 2, format: 'RGBA8' }) },
            { binding: 2, sampler: gpu.createSampler({}) },
          ],
        });
        return { group, destroy: () => gpu.destroy(resource) };
      },
      () => {
        const texture = gpu.createTexture({ width: 2, height: 2, format: 'RGBA8' });
        const group = gpu.createBindGroup({
          layout,
          entries: [
            { binding: 0, buffer: gpu.createBuffer({ size: 16, usage: ['uniform'] }) },
            { binding: 1, texture },
            { binding: 2, sampler: gpu.createSampler({}) },
          ],
        });
        return { group, destroy: () => gpu.destroy(texture) };
      },
      () => {
        const sampler = gpu.createSampler({});
        const group = gpu.createBindGroup({
          layout,
          entries: [
            { binding: 0, buffer: gpu.createBuffer({ size: 16, usage: ['uniform'] }) },
            { binding: 1, texture: gpu.createTexture({ width: 2, height: 2, format: 'RGBA8' }) },
            { binding: 2, sampler },
          ],
        });
        return { group, destroy: () => gpu.destroy(sampler) };
      },
    ];
    for (const makeCase of cases) {
      const { group, destroy } = makeCase();
      const encoder = gpu.beginFrame();
      const pass = encoder.beginPass({ targets: [target.id] });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, group);
      pass.setVertexBuffer(0, vertexBuffer);
      destroy();
      expectEngineError(() => pass.draw(2), 'NOT_FOUND');
      expect(passCallsFor(fake, pass, 'draw')).toHaveLength(0);
      encoder.endPass();
      gpu.abortFrame(encoder);
    }
  });

  test('目标 resize 后首次 draw：draw 时重建 native BindGroup（新颜色视图 / 再次 setBindGroup），不重建时复用', () => {
    const { fake, gpu } = setup();
    const sampled = gpu.createRenderTarget({ width: 8, height: 8, colorFormat: 'RGBA8' });
    const sampler = gpu.createSampler({});
    const layout = gpu.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: ['fragment'], kind: 'texture' },
        { binding: 1, visibility: ['fragment'], kind: 'sampler' },
      ],
    });
    const sampledTexture = sampled.colorTexture;
    if (sampledTexture === null) throw new Error('expected colorTexture');
    const group = gpu.createBindGroup({
      layout,
      entries: [
        { binding: 0, texture: sampledTexture },
        { binding: 1, sampler },
      ],
    });
    const pipeline = createPipeline(gpu, { bindGroupLayouts: [layout] });
    const vertexBuffer = gpu.createBuffer({ size: 32, usage: ['vertex'] });
    const screenTarget = gpu.getScreenRenderTarget();
    const oldView = createdView(fake, 0);
    expect(fake.createdOf('bind-group')).toHaveLength(1);

    // 在 Pass 之前 resize 采样目标：句柄 id 不变，视图切换为新视图。
    sampled.resize(16, 16);
    const newView = createdView(fake, 1);
    expect(fake.createdOf('texture-view')).toHaveLength(2); // 仅颜色目标：旧视图 + resize 新视图
    expect(newView).not.toBe(oldView);

    const encoder = gpu.beginFrame();
    const pass = encoder.beginPass({ targets: [screenTarget.id] });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.setVertexBuffer(0, vertexBuffer);
    // setBindGroup 只登记句柄，不发出（含旧视图的）原生绑定；draw 时按当前视图重建并原生绑定。
    expect(passCallsFor(fake, pass, 'setBindGroup')).toHaveLength(0);
    pass.draw(2);
    expect(fake.createdOf('bind-group')).toHaveLength(2);
    const rebuilt = fake.createdOf('bind-group')[1];
    expect(rebuilt?.descriptor).toMatchObject({
      layout: fake.createdOf('bind-group-layout')[0]?.handle,
      entries: [
        { binding: 0, resource: newView },
        { binding: 1, resource: fake.createdOf('sampler')[0]?.handle },
      ],
    });
    expect(rebuilt?.descriptor).not.toMatchObject({
      entries: [{ binding: 0, resource: oldView }],
    });
    const setGroupCalls = passCallsFor(fake, pass, 'setBindGroup');
    expect(setGroupCalls).toHaveLength(1);
    expect(setGroupCalls[0]?.args).toEqual([0, rebuilt?.handle]);
    expect(passCallsFor(fake, pass, 'draw').at(-1)?.args).toEqual([2, 1, 0, 0]);

    // 后续 draw：签名未变化，不再重建 / 不再原生 setBindGroup。
    pass.draw(2);
    expect(fake.createdOf('bind-group')).toHaveLength(2);
    expect(passCallsFor(fake, pass, 'setBindGroup')).toHaveLength(1);
    expect(passCallsFor(fake, pass, 'draw')).toHaveLength(2);
    encoder.endPass();
    gpu.abortFrame(encoder);
  });

  test('BindGroup 引用的目标颜色纹理在绑定后 destroy → draw 时 NOT_FOUND（不调用原生 draw）', () => {
    const { fake, gpu } = setup();
    const sampled = gpu.createRenderTarget({ width: 8, height: 8, colorFormat: 'RGBA8' });
    const layout = gpu.createBindGroupLayout({
      entries: [{ binding: 0, visibility: ['fragment'], kind: 'texture' }],
    });
    const texture = sampled.colorTexture;
    if (texture === null) throw new Error('expected colorTexture');
    const group = gpu.createBindGroup({ layout, entries: [{ binding: 0, texture }] });
    const pipeline = createPipeline(gpu, { bindGroupLayouts: [layout] });
    const vertexBuffer = gpu.createBuffer({ size: 32, usage: ['vertex'] });
    const drawTarget = gpu.createRenderTarget({ width: 8, height: 8, colorFormat: 'RGBA8' });
    const encoder = gpu.beginFrame();
    const pass = encoder.beginPass({ targets: [drawTarget.id] });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.setVertexBuffer(0, vertexBuffer);
    sampled.destroy();
    expectEngineError(() => pass.draw(2), 'NOT_FOUND');
    expect(passCallsFor(fake, pass, 'draw')).toHaveLength(0);
    encoder.endPass();
    gpu.abortFrame(encoder);
  });

  test('目标在 Pass 外 resize 后屏幕目标绘制：采样目标新视图 + 屏幕帧纹理新视图均可用于同一 Pass', () => {
    const { fake, gpu } = setup();
    const sampled = gpu.createRenderTarget({ width: 8, height: 8, colorFormat: 'RGBA8' });
    const layout = gpu.createBindGroupLayout({
      entries: [{ binding: 0, visibility: ['fragment'], kind: 'texture' }],
    });
    const texture = sampled.colorTexture;
    if (texture === null) throw new Error('expected colorTexture');
    const group = gpu.createBindGroup({ layout, entries: [{ binding: 0, texture }] });
    const pipeline = createPipeline(gpu, { bindGroupLayouts: [layout] });
    const vertexBuffer = gpu.createBuffer({ size: 32, usage: ['vertex'] });
    const screenTarget = gpu.getScreenRenderTarget();

    sampled.resize(16, 16);
    const frameTextureCall = fake.createdOf('texture-view'); // 旧采样视图 + 新采样视图
    const encoder = gpu.beginFrame();
    const pass = encoder.beginPass({
      targets: [screenTarget.id],
      clearColor: [0.1, 0.2, 0.3, 1],
    });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.setVertexBuffer(0, vertexBuffer);
    pass.draw(3);
    expect(fake.createdOf('bind-group')).toHaveLength(2);
    expect(fake.createdOf('texture-view')).toHaveLength(frameTextureCall.length + 1); // + 屏幕帧视图
    const descriptor = lastBeginRenderPass(fake);
    expect(descriptor.colorAttachments[0]?.view).toBe(
      lastCreatedView(fake),
    );
    expect(passCallsFor(fake, pass, 'draw')).toHaveLength(1);
    encoder.endPass();
    gpu.submit(encoder);
    gpu.present();
  });
});

describe('ADR-0038 — builtin 双后端一致性（vertex_index / instance_index 不含偏移）', () => {
  test('相同 drawIndexed 参数下，WebGPU 属性缓冲偏移仿真与 WebGL2 同公式：offset + baseVertex*stride / offset + firstInstance*stride', () => {
    const { fake, gpu } = setup();
    const target = gpu.createRenderTarget({ width: 16, height: 16, colorFormat: 'RGBA8' });
    const layout = gpu.createBindGroupLayout({ entries: [] });
    const group = gpu.createBindGroup({ layout, entries: [] });
    // 与 tests/webgl2-draw.test.ts:822 的仿真用例同构：vertex-step stride 16、instance-step stride 8。
    const pipeline = createPipeline(gpu, {
      bindGroupLayouts: [layout],
      vertexBuffers: [
        { slot: 0, arrayStride: 16, stepMode: 'vertex', attributes: [{ format: 'float32x4', offset: 0, shaderLocation: 0 }] },
        { slot: 1, arrayStride: 8, stepMode: 'instance', attributes: [{ format: 'float32x2', offset: 0, shaderLocation: 1 }] },
      ],
    });
    const vertexBuffer = gpu.createBuffer({ size: 256, usage: ['vertex'] });
    const instanceBuffer = gpu.createBuffer({ size: 256, usage: ['vertex'] });
    const indexBuffer = gpu.createBuffer({ size: 32, usage: ['index'] });
    const encoder = gpu.beginFrame();
    const pass = encoder.beginPass({ targets: [target.id] });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.setVertexBuffer(0, vertexBuffer, 4);
    pass.setVertexBuffer(1, instanceBuffer, 8);
    pass.setIndexBuffer(indexBuffer, 'uint16', 0);

    // WebGL2 参考（webgl2-draw.test.ts:852-857）：vertex-step offset 4 + 3*16 = 52；
    // instance-step offset 8 + 2*8 = 24。WebGPU 以 setVertexBuffer 的 offset 表达同一结果。
    pass.drawIndexed(3, 2, 0, 3, 2);
    const vb = passCallsFor(fake, pass, 'setVertexBuffer');
    expect(vb.map((c) => c.args)).toEqual([
      [0, expect.anything(), 52],
      [1, expect.anything(), 24],
    ]);
    // 原生 drawIndexed 的 baseVertex / firstInstance 归零 → shader builtin 在两后端都不含偏移。
    expect(passCallsFor(fake, pass, 'drawIndexed').at(-1)?.args).toEqual([3, 2, 0, 0, 0]);
    encoder.endPass();
    gpu.abortFrame(encoder);
  });

  test('非索引 draw 的 firstVertex 保留原生（契约：vertex_index = firstVertex + i），firstInstance 仍归零仿真', () => {
    const { fake, gpu } = setup();
    const target = gpu.createRenderTarget({ width: 16, height: 16, colorFormat: 'RGBA8' });
    const layout = gpu.createBindGroupLayout({ entries: [] });
    const group = gpu.createBindGroup({ layout, entries: [] });
    const pipeline = createPipeline(gpu, { bindGroupLayouts: [layout] }); // 默认 stride 8, vertex-step
    const vertexBuffer = gpu.createBuffer({ size: 256, usage: ['vertex'] });
    const encoder = gpu.beginFrame();
    const pass = encoder.beginPass({ targets: [target.id] });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.setVertexBuffer(0, vertexBuffer, 0);
    pass.draw(3, 1, 5, 7);
    // firstVertex=5 原样传给原生（builtin vertex_index = 5+i，跨后端一致）；firstInstance=7 归零。
    expect(passCallsFor(fake, pass, 'draw').at(-1)?.args).toEqual([3, 1, 5, 0]);
    encoder.endPass();
    gpu.abortFrame(encoder);
  });
});
