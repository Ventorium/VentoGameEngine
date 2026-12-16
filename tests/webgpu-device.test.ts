/**
 * G4b-2a — WebGPU `WebGPUDevice` 设备 / 帧状态机 / 屏幕 provider 测试。
 *
 * 证据等级：**1（fake WebGPU）**。使用 `FakeWebGPUDevice` 与 `FakeWebGPUScreenProvider`
 * 验证 `GraphicsDevice` 接口实现、构造校验、帧状态机（submit → finish → queue.submit /
 * present / abortFrame）、错误包装与 readPixels 占位；不代表真实 WebGPU 驱动校验、
 * 交换链行为、管线编译或真机结果（等级 2+）。
 */

import { describe, expect, test } from 'bun:test';

import { EngineError } from '@ventogame/core';

import {
  TransientTargetPool,
  WEBGPU_L0_IMPLEMENTED_CAPABILITIES,
  WEBGPU_L0_IMPLEMENTED_LIMITS_PROFILE,
  WebGPUDevice,
  type FrameEncoder,
  type RenderTarget,
  type WebGPUDeviceOptions,
  type WebGPUScreenProvider,
  type WebGPUTexture,
} from '../packages/graphics/src/index';
import { RenderGraph, type RenderPass } from '../packages/graphics/src/api/render-graph';
import {
  FakeWebGPUDevice,
  FakeWebGPUScreenProvider,
} from './fixtures/webgpu-fake-device';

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

async function expectRejectedEngineError(
  promise: Promise<unknown>,
  code: EngineError['code'],
): Promise<EngineError> {
  let caught: unknown;
  try {
    await promise;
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

describe('G4b-2a — WebGPUDevice 构造与能力（fake WebGPU，证据等级 1）', () => {
  test('构造暴露 backend / featureLevel / caps / limits / events，且不创建任何 GPU 资源', () => {
    const { fake, screen, gpu } = setup();

    expect(gpu.backend).toBe('webgpu');
    expect(gpu.featureLevel).toBe(0);
    expect(gpu.caps.uniformBuffer).toBe(true);
    expect(gpu.caps.instancing).toBe(true);
    expect(gpu.caps.nonPowerOfTwoMipmap).toBe(true);
    expect(gpu.caps.floatRenderTarget).toBe(false);
    expect(gpu.caps.msaa).toBe(1);
    expect(gpu.caps.mrt).toBe(1);
    expect(gpu.caps.shaderLanguage).toEqual(['wgsl']);
    expect(gpu.caps).toEqual(WEBGPU_L0_IMPLEMENTED_CAPABILITIES);
    expect(gpu.limits.maxTextureDimension2D).toBe(8192);
    expect(gpu.limits.maxColorAttachments).toBe(
      WEBGPU_L0_IMPLEMENTED_LIMITS_PROFILE.maxColorAttachments,
    );
    expect(typeof gpu.events.on).toBe('function');
    expect(typeof gpu.events.emit).toBe('function');

    // 构造只探测 / 校验，不创建命令编码器、纹理、视图等原生资源，也不向 provider 要帧纹理。
    expect(fake.created).toHaveLength(0);
    expect(fake.destroyed).toHaveLength(0);
    expect(fake.commandCalls).toHaveLength(0);
    expect(fake.queueCalls).toHaveLength(0);
    expect(screen.calls).toHaveLength(0);
  });

  test('屏幕目标默认值：colorTexture null、默认 RGBA8 / 无深度 / sampleCount 1 / 线性过滤 / clamp', () => {
    const { gpu } = setup();
    const target = gpu.getScreenRenderTarget();

    expect(gpu.getScreenRenderTarget()).toBe(target);
    expect(target.isScreen).toBe(true);
    expect(target.width).toBe(320);
    expect(target.height).toBe(180);
    expect(target.colorFormat).toBe('RGBA8');
    expect(target.depthFormat).toBeNull();
    expect(target.sampleCount).toBe(1);
    expect(target.mipmaps).toBe(false);
    expect(target.filter).toBe('linear');
    expect(target.wrap).toBe('clamp-to-edge');
    expect(target.colorTexture).toBeNull();
    expect(target.destroyed).toBe(false);
    expect(target.estimatedBytes).toBe(320 * 180 * 4);
    expect(gpu.ownsRenderTarget(target)).toBe(true);
  });

  test('屏幕 provider 尺寸 getter 动态读取；setSize 后目标元数据更新，estimatedBytes 按新尺寸', () => {
    const { screen, gpu } = setup();
    const target = gpu.getScreenRenderTarget();
    screen.setSize(640, 360);
    expect(target.width).toBe(640);
    expect(target.height).toBe(360);
    expect(target.estimatedBytes).toBe(640 * 360 * 4);
  });

  test('屏幕 RGBA16F 在 caps.floatRenderTarget=false 时构造失败 CAPABILITY_UNAVAILABLE；注入 true 后允许', () => {
    const fake = new FakeWebGPUDevice();
    const screen = new FakeWebGPUScreenProvider({ device: fake, format: 'RGBA16F' });
    const error = expectEngineError(
      () => new WebGPUDevice(fake, { screen }),
      'CAPABILITY_UNAVAILABLE',
    );
    expect(error.details?.required).toBe('floatRenderTarget');
    expect(fake.created).toHaveLength(0);

    const gpu = new WebGPUDevice(new FakeWebGPUDevice(), {
      screen: new FakeWebGPUScreenProvider({ format: 'RGBA16F', depthFormat: 'Depth24Stencil8' }),
      caps: { floatRenderTarget: true },
    });
    const target = gpu.getScreenRenderTarget();
    expect(target.colorFormat).toBe('RGBA16F');
    expect(target.depthFormat).toBe('Depth24Stencil8');
    expect(target.estimatedBytes).toBe(320 * 180 * (8 + 4));
  });

  test('构造校验：缺 options / 缺 screen / getCurrentTexture 非函数 → INVALID_ARGUMENT', () => {
    const fake = new FakeWebGPUDevice();
    const invalidCases: (() => unknown)[] = [
      () => new WebGPUDevice(fake, null as unknown as WebGPUDeviceOptions),
      () => new WebGPUDevice(fake, {} as unknown as WebGPUDeviceOptions),
      () =>
        new WebGPUDevice(fake, {
          screen: null as unknown as WebGPUScreenProvider,
        }),
      () =>
        new WebGPUDevice(fake, {
          screen: { width: 8, height: 8 } as unknown as WebGPUScreenProvider,
        }),
      () =>
        new WebGPUDevice(fake, {
          screen: {
            width: 8,
            height: 8,
            getCurrentTexture: 'nope' as unknown as () => WebGPUTexture,
          } as unknown as WebGPUScreenProvider,
        }),
    ];
    for (const action of invalidCases) {
      const error = expectEngineError(action, 'INVALID_ARGUMENT');
      expect(error.hint).toBeTruthy();
    }
    expect(fake.created).toHaveLength(0);
  });

  test('构造校验：屏幕 provider 尺寸必须是正安全整数（0 / 负数 / 小数 / NaN / 非安全整数）', () => {
    const badSizes: readonly (readonly [number, number])[] = [
      [0, 8],
      [-1, 8],
      [8, 0],
      [8, -4],
      [8.5, 8],
      [8, Number.NaN],
      [8, Number.POSITIVE_INFINITY],
      [Number.MAX_SAFE_INTEGER + 1, 8],
    ];
    for (const [width, height] of badSizes) {
      const fake = new FakeWebGPUDevice();
      const screen = new FakeWebGPUScreenProvider({ device: fake, width, height });
      const error = expectEngineError(
        () => new WebGPUDevice(fake, { screen }),
        'INVALID_ARGUMENT',
      );
      expect(error.hint).toBeTruthy();
      expect(fake.created).toHaveLength(0);
    }
  });

  test('构造校验：屏幕 provider 非法 format / depthFormat → INVALID_ARGUMENT', () => {
    const fake = new FakeWebGPUDevice();
    expectEngineError(
      () =>
        new WebGPUDevice(fake, {
          screen: {
            width: 8,
            height: 8,
            format: 'BOGUS' as never,
            getCurrentTexture: () => fake.createTexture(),
          },
        }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        new WebGPUDevice(fake, {
          screen: {
            width: 8,
            height: 8,
            depthFormat: 'Depth999' as never,
            getCurrentTexture: () => fake.createTexture(),
          },
        }),
      'INVALID_ARGUMENT',
    );
    expect(fake.created).toHaveLength(0);
  });

  test('构造校验：屏幕尺寸超过 maxTextureDimension2D → INVALID_ARGUMENT', () => {
    const fake = new FakeWebGPUDevice();
    const screen = new FakeWebGPUScreenProvider({ device: fake, width: 9000, height: 8 });
    const error = expectEngineError(
      () => new WebGPUDevice(fake, { screen }),
      'INVALID_ARGUMENT',
    );
    expect(error.message).toContain('maxTextureDimension2D');
    expect(fake.created).toHaveLength(0);
  });

  test('屏幕 provider 的 width / height getter 抛错 → INTERNAL(cause)', () => {
    const fake = new FakeWebGPUDevice();
    const thrown = new Error('size getter failed');
    const screen: WebGPUScreenProvider = {
      get width(): number {
        throw thrown;
      },
      height: 8,
      getCurrentTexture: () => fake.createTexture(),
    };
    const error = expectEngineError(
      () => new WebGPUDevice(fake, { screen }),
      'INTERNAL',
    );
    expect(error.cause).toBe(thrown);
  });

  test('caps / limits 覆盖与设备 limits 求交（更小平台上限生效）', () => {
    const fake = new FakeWebGPUDevice({ limits: { maxTextureDimension2D: 128 } });
    const screen = new FakeWebGPUScreenProvider({ device: fake, width: 128, height: 64 });
    const gpu = new WebGPUDevice(fake, {
      screen,
      caps: { floatRenderTarget: true, msaa: 4 },
    });
    expect(gpu.limits.maxTextureDimension2D).toBe(128);
    expect(gpu.caps.floatRenderTarget).toBe(true);
    expect(gpu.caps.msaa).toBe(4);
    // 仅注入 floatRenderTarget + msaa 仍未达到 L1 基线（depthTextureSampling / mrt 等）。
    expect(gpu.featureLevel).toBe(0);
  });
});

describe('G4b-2a — 资源委托与 RenderTarget 归属（fake WebGPU，证据等级 1）', () => {
  test('资源方法委托 WebGPUResources：buffer 创建 / 写入 / 销毁可用', () => {
    const { fake, gpu } = setup();
    const buffer = gpu.createBuffer({ label: 'b', size: 16, usage: ['vertex'] });
    expect(fake.createdOf('buffer')).toHaveLength(1);
    gpu.writeBuffer(buffer, new Uint8Array(16));
    expect(fake.queueCalls.filter((call) => call.kind === 'writeBuffer')).toHaveLength(1);
    gpu.destroy(buffer);
    expect(fake.destroyed.filter((record) => record.kind === 'buffer')).toHaveLength(1);
    expectEngineError(() => gpu.writeBuffer(buffer, new Uint8Array(16)), 'NOT_FOUND');
    expectEngineError(() => gpu.destroy(buffer), 'NOT_FOUND');
  });

  test('ownsRenderTarget：屏幕目标 / 自有离屏目标为 true，销毁后 / 外来源为 false', () => {
    const { gpu } = setup();
    const screen = gpu.getScreenRenderTarget();
    const offscreen = gpu.createRenderTarget({
      label: 'off',
      width: 16,
      height: 16,
      colorFormat: 'RGBA8',
    });
    expect(gpu.ownsRenderTarget(screen)).toBe(true);
    expect(gpu.ownsRenderTarget(offscreen)).toBe(true);
    offscreen.destroy();
    expect(gpu.ownsRenderTarget(offscreen)).toBe(false);
    expect(gpu.ownsRenderTarget(null as never)).toBe(false);
    expect(
      gpu.ownsRenderTarget({
        ...offscreen,
        id: offscreen.id + 100000,
      }),
    ).toBe(false);

    screen.destroy();
    expect(gpu.ownsRenderTarget(screen)).toBe(false);
    expectEngineError(() => gpu.getScreenRenderTarget(), 'INVALID_STATE');
  });

  test('屏幕目标 destroy 幂等：再次 destroy 不抛错；不销毁 provider 纹理', () => {
    const { screen, gpu } = setup();
    const target = gpu.getScreenRenderTarget();
    target.destroy();
    expect(target.destroyed).toBe(true);
    expect(target.estimatedBytes).toBe(0);
    expect(() => target.destroy()).not.toThrow();
    expect(screen.calls).toHaveLength(0);
    expectEngineError(() => target.resize(10, 10), 'INVALID_STATE');
  });
});

describe('G4b-2a — 帧状态机（ADR-0017，fake WebGPU，证据等级 1）', () => {
  test('初始调用 submit / present / abortFrame 均为 INVALID_STATE', () => {
    const { gpu, fake } = setup();
    const foreign = {
      beginPass: () => {
        throw new Error('unused');
      },
      endPass: () => {},
    } as unknown as FrameEncoder;
    expectEngineError(() => gpu.submit(foreign), 'INVALID_STATE');
    expectEngineError(() => gpu.present(), 'INVALID_STATE');
    expectEngineError(() => gpu.abortFrame(foreign), 'INVALID_STATE');
    expect(fake.queueCalls).toHaveLength(0);
  });

  test('完整帧：beginFrame → beginPass(clear) → endPass → submit(finish→queue.submit) → present', () => {
    const { gpu, fake } = setup();
    const target = gpu.createRenderTarget({ width: 16, height: 16, colorFormat: 'RGBA8' });
    const encoder = gpu.beginFrame();

    // beginFrame 立即创建 CommandEncoder，但不向 queue 提交任何东西。
    expect(fake.commandCalls.filter((call) => call.kind === 'createCommandEncoder')).toHaveLength(
      1,
    );
    expect(fake.queueCalls).toHaveLength(0);

    const pass = encoder.beginPass({
      label: 'pass-0',
      targets: [target.id],
      clearColor: [0.25, 0.5, 0.75, 1],
    });
    pass.setViewport(0, 0, 16, 16);
    pass.setScissorRect(0, 0, 16, 16);
    encoder.endPass();

    expect(fake.commandCalls.map((call) => call.kind)).toEqual([
      'createCommandEncoder',
      'beginRenderPass',
    ]);
    const submitCallsBefore = fake.queueCalls.length;
    expect(submitCallsBefore).toBe(0);

    gpu.submit(encoder);
    expect(fake.commandCalls.map((call) => call.kind)).toEqual([
      'createCommandEncoder',
      'beginRenderPass',
      'finish',
    ]);
    const submitCalls = fake.queueCalls.filter((call) => call.kind === 'submit');
    expect(submitCalls).toHaveLength(1);
    const submitted = submitCalls[0];
    if (submitted === undefined || submitted.kind !== 'submit') throw new Error('missing submit');
    const finished = fake.commandCalls.find((call) => call.kind === 'finish');
    if (finished === undefined || finished.commandBuffer === undefined) {
      throw new Error('missing finish call');
    }
    expect(submitted.commandBuffers).toEqual([finished.commandBuffer]);

    // submit 后 present 前不能 beginFrame；present 后可开始下一帧。
    const error = expectEngineError(() => gpu.beginFrame(), 'INVALID_STATE');
    expect(error.hint).toContain('present');
    gpu.present();
    expectEngineError(() => gpu.present(), 'INVALID_STATE');
    const next = gpu.beginFrame();
    expect(next).not.toBe(encoder);
    gpu.abortFrame(next);
  });

  test('submit 允许无 Pass 的帧（finish + submit 空 command buffer）', () => {
    const { gpu, fake } = setup();
    const encoder = gpu.beginFrame();
    gpu.submit(encoder);
    const finishes = fake.commandCalls.filter((call) => call.kind === 'finish');
    expect(finishes).toHaveLength(1);
    expect(fake.queueCalls.filter((call) => call.kind === 'submit')).toHaveLength(1);
    gpu.present();
  });

  test('beginFrame 打开期间重复 beginFrame → INVALID_STATE；不同 FrameEncoder submit / abortFrame → INVALID_STATE', () => {
    const { gpu } = setup();
    const encoder = gpu.beginFrame();
    expectEngineError(() => gpu.beginFrame(), 'INVALID_STATE');

    const foreign = {
      beginPass: () => {
        throw new Error('unused');
      },
      endPass: () => {},
    } as unknown as FrameEncoder;
    expectEngineError(() => gpu.submit(foreign), 'INVALID_STATE');
    expectEngineError(() => gpu.abortFrame(foreign), 'INVALID_STATE');
    expectEngineError(() => gpu.present(), 'INVALID_STATE');

    gpu.abortFrame(encoder);
    expectEngineError(() => gpu.abortFrame(encoder), 'INVALID_STATE');
  });

  test('abortFrame 丢弃未提交帧：不 finish / 不 submit，provider 纹理缓存清空后可开下一帧', () => {
    const { gpu, fake, screen } = setup();
    const target = gpu.getScreenRenderTarget();
    const encoder = gpu.beginFrame();
    const pass = encoder.beginPass({ targets: [target.id], clearColor: [0, 0, 0, 1] });
    expect(screen.calls).toHaveLength(1);
    pass.setViewport(0, 0, 320, 180);
    encoder.endPass();
    gpu.abortFrame(encoder);

    expect(fake.commandCalls.some((call) => call.kind === 'finish')).toBe(false);
    expect(fake.queueCalls.filter((call) => call.kind === 'submit')).toHaveLength(0);
    // abort 后屏幕帧纹理缓存清空；下一帧首次屏幕 Pass 重新向 provider 获取。
    const next = gpu.beginFrame();
    const nextPass = next.beginPass({ targets: [target.id] });
    nextPass.setViewport(0, 0, 320, 180);
    next.endPass();
    expect(screen.calls).toHaveLength(2);
    gpu.abortFrame(next);
  });

  test('submit 前未 endPass → INVALID_STATE，帧保持打开且可 abortFrame；无 finish / submit', () => {
    const { gpu, fake } = setup();
    const target = gpu.createRenderTarget({ width: 8, height: 8, colorFormat: 'RGBA8' });
    const encoder = gpu.beginFrame();
    const pass = encoder.beginPass({ targets: [target.id] });
    expectEngineError(() => gpu.submit(encoder), 'INVALID_STATE');
    expect(fake.commandCalls.some((call) => call.kind === 'finish')).toBe(false);
    expect(fake.queueCalls.filter((call) => call.kind === 'submit')).toHaveLength(0);
    // Pass 仍处于打开状态，可继续 endPass 后再 abortFrame。
    pass.setViewport(0, 0, 8, 8);
    encoder.endPass();
    expect(() => gpu.abortFrame(encoder)).not.toThrow();
    expectEngineError(() => gpu.abortFrame(encoder), 'INVALID_STATE');
  });

  test('abortFrame 打开 Pass 时 → INVALID_STATE，endPass 后可成功 abort', () => {
    const { gpu } = setup();
    const target = gpu.createRenderTarget({ width: 8, height: 8, colorFormat: 'RGBA8' });
    const encoder = gpu.beginFrame();
    encoder.beginPass({ targets: [target.id] });
    expectEngineError(() => gpu.abortFrame(encoder), 'INVALID_STATE');
    encoder.endPass();
    expect(() => gpu.abortFrame(encoder)).not.toThrow();
    expectEngineError(() => gpu.abortFrame(encoder), 'INVALID_STATE');
  });

  test('submit 失败（finish / queue.submit / createCommandEncoder / 返回 null）错误包装且帧可 abort', () => {
    const { gpu, fake } = setup();
    // 1. createCommandEncoder 非 EngineError → INTERNAL(cause)，beginFrame 不留下 pending。
    const encoderError = new Error('encoder failed');
    fake.failNext('command-encoder', encoderError);
    const err1 = expectEngineError(() => gpu.beginFrame(), 'INTERNAL');
    expect(err1.cause).toBe(encoderError);
    expect(err1.details?.operation).toBe('createCommandEncoder');

    // 2. finish 失败 → INTERNAL(cause)，帧保持打开，可 abortFrame 后重开。
    const finishError = new Error('finish failed');
    const enc2 = gpu.beginFrame();
    fake.failNext('command-buffer', finishError);
    const err2 = expectEngineError(() => gpu.submit(enc2), 'INTERNAL');
    expect(err2.cause).toBe(finishError);
    expect(fake.queueCalls.filter((call) => call.kind === 'submit')).toHaveLength(0);
    // 帧仍打开；重复 beginFrame 仍 INVALID_STATE。
    expectEngineError(() => gpu.beginFrame(), 'INVALID_STATE');
    gpu.abortFrame(enc2);

    // 3. queue.submit 失败 → INTERNAL(cause)，帧保持打开，可 abortFrame。
    const enc3 = gpu.beginFrame();
    const queueError = new Error('submit failed');
    fake.failNext('submit', queueError);
    const err3 = expectEngineError(() => gpu.submit(enc3), 'INTERNAL');
    expect(err3.cause).toBe(queueError);
    expectEngineError(() => gpu.beginFrame(), 'INVALID_STATE');
    gpu.abortFrame(enc3);

    // 4. createCommandEncoder 返回 null → INTERNAL（不留下 pending）。
    const original = fake.createCommandEncoder.bind(fake);
    fake.createCommandEncoder = () => null as unknown as ReturnType<typeof original>;
    const err4 = expectEngineError(() => gpu.beginFrame(), 'INTERNAL');
    expect(err4.details?.operation).toBe('createCommandEncoder');
    fake.createCommandEncoder = original;
    const enc5 = gpu.beginFrame();
    gpu.abortFrame(enc5);
  });

  test('Queue.submit 抛 EngineError 时保留原错误实例', () => {
    const { gpu, fake } = setup();
    const engineError = new EngineError('INVALID_STATE', 'injected engine error', {
      hint: 'injected hint',
    });
    const encoder = gpu.beginFrame();
    fake.failNext('submit', engineError);
    let caught: unknown;
    try {
      gpu.submit(encoder);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBe(engineError);
    gpu.abortFrame(encoder);
  });

  test('PassEncoder 与 FrameEncoder 结束后调用状态：endPass 两次 / endPass 后发指令 / submit 后再 beginPass', () => {
    const { gpu } = setup();
    const target = gpu.createRenderTarget({ width: 8, height: 8, colorFormat: 'RGBA8' });
    const encoder = gpu.beginFrame();
    const pass = encoder.beginPass({ targets: [target.id] });
    encoder.endPass();
    expectEngineError(() => encoder.endPass(), 'INVALID_STATE');
    expectEngineError(() => pass.setViewport(0, 0, 8, 8), 'INVALID_STATE');
    expectEngineError(() => pass.draw(3), 'INVALID_STATE');
    // 再次 beginPass 合法（同一帧内多个 Pass）。
    const pass2 = encoder.beginPass({ targets: [target.id] });
    pass2.setViewport(0, 0, 8, 8);
    encoder.endPass();
    gpu.submit(encoder);
    expectEngineError(() => encoder.beginPass({ targets: [target.id] }), 'INVALID_STATE');
    expectEngineError(() => encoder.endPass(), 'INVALID_STATE');
    gpu.present();
  });
});

describe('G4b-2a — readPixels / readPixelsAsync 占位（ADR-0020 / ADR-0025，fake WebGPU，证据等级 1）', () => {
  test('同步 readPixels 一律 CAPABILITY_UNAVAILABLE，不改帧状态；hint 指向 readPixelsAsync / G4b-2b', () => {
    const { gpu, fake } = setup();
    const target = gpu.createRenderTarget({ width: 8, height: 8, colorFormat: 'RGBA8' });
    const encoder = gpu.beginFrame();
    const error = expectEngineError(() => gpu.readPixels(target.id), 'CAPABILITY_UNAVAILABLE');
    expect(error.details?.operation).toBe('readPixels');
    expect(error.hint).toContain('readPixelsAsync');
    expect(error.hint).toContain('G4b-2b');

    // 帧状态未改变：仍可正常 beginPass / endPass / submit / present。
    const pass = encoder.beginPass({ targets: [target.id], clearColor: [0, 0, 0, 1] });
    pass.setViewport(0, 0, 8, 8);
    encoder.endPass();
    gpu.submit(encoder);
    gpu.present();
    expect(fake.queueCalls.filter((call) => call.kind === 'submit')).toHaveLength(1);
  });

  test('readPixelsAsync 返回 rejected Promise(CAPABILITY_UNAVAILABLE)，hint 标注 G4b-2b', async () => {
    const { gpu } = setup();
    const target = gpu.createRenderTarget({ width: 8, height: 8, colorFormat: 'RGBA8' });
    const promise = gpu.readPixelsAsync(target.id, { x: 0, y: 0, width: 1, height: 1 });
    expect(promise).toBeInstanceOf(Promise);
    const error = await expectRejectedEngineError(promise, 'CAPABILITY_UNAVAILABLE');
    expect(error.details?.operation).toBe('readPixelsAsync');
    expect(error.hint).toContain('G4b-2b');
    // 占位不改变帧状态：仍可正常开始 / 结束一帧。
    const encoder = gpu.beginFrame();
    gpu.abortFrame(encoder);
  });

  test('readPixels 对任意目标（包括未知 / 已销毁）都先报 CAPABILITY_UNAVAILABLE，不触碰目标', () => {
    const { gpu } = setup();
    const target = gpu.createRenderTarget({ width: 8, height: 8, colorFormat: 'RGBA8' });
    target.destroy();
    expectEngineError(() => gpu.readPixels(target.id), 'CAPABILITY_UNAVAILABLE');
    expectEngineError(() => gpu.readPixels(999999), 'CAPABILITY_UNAVAILABLE');
  });
});

describe('G4b-2a — RenderGraph × TransientTargetPool 集成（fake WebGPU，证据等级 1）', () => {
  test('RenderGraph.execute 在 WebGPUDevice 上完成 beginFrame → 多 Pass → submit → present，transient 目标池正常归还', () => {
    const { fake, screen, gpu } = setup();
    const pool = new TransientTargetPool(gpu);
    const screenTarget = gpu.getScreenRenderTarget();
    let produced: RenderTarget | undefined;
    let sampled: RenderTarget | undefined;
    let presented: RenderTarget | undefined;

    const transientSpec = {
      transient: { label: 'rg-off', width: 16, height: 16, colorFormat: 'RGBA8' as const },
    };
    const presentPass: RenderPass = {
      name: 'present',
      target: screenTarget,
      inputs: [transientSpec],
      enabled: true,
      clearColor: [0.5, 0.25, 0, 1],
      execute: (ctx) => {
        presented = ctx.target as RenderTarget;
        sampled = ctx.inputs[0];
        ctx.passEncoder.setViewport(0, 0, screenTarget.width, screenTarget.height);
      },
    };
    const worldPass: RenderPass = {
      name: 'world',
      target: transientSpec,
      inputs: [],
      enabled: true,
      clearColor: [0, 0, 0, 1],
      execute: (ctx) => {
        produced = ctx.target as RenderTarget;
        ctx.passEncoder.setViewport(0, 0, 16, 16);
      },
    };

    const graph = new RenderGraph({ transientPool: pool })
      .addPass(presentPass)
      .addPass(worldPass);
    const report = graph.execute(gpu);

    expect(report.executed).toEqual(['world', 'present']);
    expect(produced).toBeDefined();
    expect(sampled).toBe(produced);
    expect(presented).toBe(screenTarget);
    expect(screen.calls).toHaveLength(1);
    expect(fake.commandCalls.filter((call) => call.kind === 'beginRenderPass')).toHaveLength(2);
    expect(fake.commandCalls.filter((call) => call.kind === 'finish')).toHaveLength(1);
    expect(fake.queueCalls.filter((call) => call.kind === 'submit')).toHaveLength(1);
    // 两个 Pass 的 clear 都映射到 RenderPass 描述符。
    const descriptors = fake.commandCalls
      .filter((call) => call.kind === 'beginRenderPass')
      .map((call) => call.descriptor as { readonly colorAttachments: readonly { readonly loadOp: string; readonly clearValue?: unknown }[] });
    expect(descriptors[0]?.colorAttachments[0]?.loadOp).toBe('clear');
    expect(descriptors[1]?.colorAttachments[0]?.clearValue).toEqual({ r: 0.5, g: 0.25, b: 0, a: 1 });
    expect(pool.getStats()).toMatchObject({
      frameOpen: false,
      live: 1,
      inUse: 0,
      created: 1,
      released: 1,
    });
    // 帧状态已回到可开始下一帧。
    const next = gpu.beginFrame();
    gpu.abortFrame(next);
  });
});
