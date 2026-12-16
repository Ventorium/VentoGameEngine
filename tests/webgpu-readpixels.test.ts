/**
 * G4b-2b — WebGPU 真实异步像素回读 `readPixelsAsync` 测试（ADR-0020 / ADR-0025）。
 *
 * 覆盖：
 * - 与 WebGL2 同步 `readPixels` 对齐的校验顺序与错误码（所有错误以 rejected Promise 返回）；
 * - 离屏 / 屏幕目标的 `copyTextureToBuffer` + staging buffer + `mapAsync` + 行去填充；
 * - staging buffer 的创建 / unmap / destroy 生命周期与失败路径清理；
 * - 边界方法缺失、原生错误包装、并发调用隔离；
 * - `captureScreenshotAsync` 在 WebGPU 设备上的端到端 PNG 输出（与读回像素一致）。
 *
 * 证据等级：**1（fake WebGPU）**。全部基于 `FakeWebGPUDevice` / `FakeWebGPUScreenProvider`
 * 验证调用映射、参数校验与生命周期；不代表真实 WebGPU 驱动校验、浏览器交换链行为、
 * 真机像素结果或提交队列时序（等级 2+ 由后续真实 WebGPU spike 补足）。
 */

import { describe, expect, test } from 'bun:test';
import { inflateSync } from 'node:zlib';

import { EngineError } from '@ventogame/core';

import {
  captureScreenshot,
  captureScreenshotAsync,
  WebGPUDevice,
  WebGPUBufferUsage,
  WebGPUMapMode,
  type GraphicsDevice,
  type ReadPixelsOptions,
  type RenderTarget,
  type RenderTargetId,
  type WebGPUBuffer,
  type WebGPUDeviceOptions,
  type WebGPUTexture,
} from '../packages/graphics/src/index';
import {
  FakeWebGPUDevice,
  FakeWebGPUScreenProvider,
  type FakeWebGPUScreenProviderOptions,
} from './fixtures/webgpu-fake-device';

type EngineErrorCode = EngineError['code'];

function setup(
  screenOptions: FakeWebGPUScreenProviderOptions = {},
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

function resourceCount(gpu: WebGPUDevice): number {
  return (gpu as unknown as { readonly resources: { readonly resourceCount: number } }).resources
    .resourceCount;
}

function createRgba8Target(gpu: WebGPUDevice, width: number, height: number, label?: string): RenderTarget {
  return gpu.createRenderTarget({
    ...(label === undefined ? {} : { label }),
    width,
    height,
    colorFormat: 'RGBA8',
  });
}

/** 调用 readPixelsAsync 并断言调用表达式本身不抛同步异常、返回 Promise。 */
function callReadPixelsAsync(
  device: GraphicsDevice,
  targetId: RenderTargetId,
  options?: ReadPixelsOptions,
): Promise<unknown> {
  let promise: Promise<unknown> | undefined;
  expect(() => {
    promise =
      options === undefined
        ? device.readPixelsAsync(targetId)
        : device.readPixelsAsync(targetId, options);
  }).not.toThrow();
  expect(promise).toBeInstanceOf(Promise);
  return promise as Promise<unknown>;
}

async function expectRejected(
  promise: Promise<unknown>,
  code: EngineErrorCode,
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

function expectSyncEngineError(action: () => unknown, code: EngineErrorCode): EngineError {
  let caught: unknown;
  try {
    action();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(EngineError);
  const engineError = caught as EngineError;
  expect(engineError.code).toBe(code);
  return engineError;
}

/** 生成确定性的 RGBA8 像素数据（左上原点，行优先）。 */
function makePixels(width: number, height: number, seed = 0): Uint8Array {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = (y * width + x) * 4;
      data[index] = (x * 7 + y * 13 + seed) & 0xff;
      data[index + 1] = (x * 3 + y * 5 + seed + 1) & 0xff;
      data[index + 2] = (y * 17 + x * 2 + seed + 2) & 0xff;
      data[index + 3] = (x + y + seed + 0xff) & 0xff;
    }
  }
  return data;
}

/** 按 256 字节行对齐打包像素，行尾 padding 填垃圾值（验证输出剔除 padding）。 */
function packWithRowPadding(
  width: number,
  height: number,
  pixels: Uint8Array,
  garbage = 0xee,
): { readonly mapped: Uint8Array; readonly bytesPerRow: number; readonly stagingSize: number } {
  const rowBytes = width * 4;
  const bytesPerRow = Math.ceil(rowBytes / 256) * 256;
  const mapped = new Uint8Array(bytesPerRow * height);
  mapped.fill(garbage);
  for (let row = 0; row < height; row += 1) {
    mapped.set(pixels.subarray(row * rowBytes, (row + 1) * rowBytes), row * bytesPerRow);
  }
  return { mapped, bytesPerRow, stagingSize: mapped.length };
}

/** 解析 `encodePngRgba8` 产出的 PNG 并用 zlib 解压核对像素（测试侧解码，不进入生产代码）。 */
function decodePngRgba8(png: Uint8Array): {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
} {
  expect(Array.from(png.subarray(0, 8))).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  let offset = 8;
  let width = 0;
  let height = 0;
  const idat: Buffer[] = [];
  let sawIhdr = false;
  let sawIend = false;
  while (offset + 8 <= png.length) {
    const length = view.getUint32(offset, false);
    const type = String.fromCharCode(
      png[offset + 4] ?? 0,
      png[offset + 5] ?? 0,
      png[offset + 6] ?? 0,
      png[offset + 7] ?? 0,
    );
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    expect(dataEnd + 4).toBeLessThanOrEqual(png.length);
    if (type === 'IHDR') {
      sawIhdr = true;
      width = view.getUint32(dataStart, false);
      height = view.getUint32(dataStart + 4, false);
      expect(png[dataStart + 8]).toBe(8);
      expect(png[dataStart + 9]).toBe(6);
      expect(png[dataStart + 10]).toBe(0);
      expect(png[dataStart + 11]).toBe(0);
      expect(png[dataStart + 12]).toBe(0);
    } else if (type === 'IDAT') {
      idat.push(Buffer.from(png.subarray(dataStart, dataEnd)));
    } else if (type === 'IEND') {
      sawIend = true;
    }
    offset = dataEnd + 4;
  }
  expect(sawIhdr).toBe(true);
  expect(sawIend).toBe(true);
  expect(idat.length).toBeGreaterThan(0);
  const inflated = inflateSync(Buffer.concat(idat));
  const raw = new Uint8Array(inflated.buffer, inflated.byteOffset, inflated.byteLength);
  const stride = width * 4 + 1;
  expect(raw.length).toBe(height * stride);
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    expect(raw[y * stride]).toBe(0);
    data.set(raw.subarray(y * stride + 1, y * stride + 1 + width * 4), y * width * 4);
  }
  return { width, height, data };
}

describe('G4b-2b — WebGPU 异步回读边界常量与 fake 夹具（fake WebGPU，证据等级 1）', () => {
  test('WebGPUMapMode / WebGPUBufferUsage 数值符合 WebGPU 规范', () => {
    expect(WebGPUMapMode).toEqual({ READ: 0x0001, WRITE: 0x0002 });
    expect(WebGPUBufferUsage.MAP_READ).toBe(0x0001);
    expect(WebGPUBufferUsage.MAP_WRITE).toBe(0x0002);
    expect(WebGPUBufferUsage.COPY_DST).toBe(0x0008);
    expect(Object.isFrozen(WebGPUMapMode)).toBe(true);
    expect(Object.isFrozen(WebGPUBufferUsage)).toBe(true);
  });

  test('fake buffer 默认 mapAsync/getMappedRange/unmap 可观察，默认映射全 0', async () => {
    const fake = new FakeWebGPUDevice();
    const buffer = fake.createBuffer({ label: 'staging', size: 16, usage: 9 });
    expect(fake.createdOf('buffer')).toHaveLength(1);
    expect(typeof buffer.mapAsync).toBe('function');
    expect(typeof buffer.getMappedRange).toBe('function');
    expect(typeof buffer.unmap).toBe('function');
    await buffer.mapAsync?.(WebGPUMapMode.READ, 0, 16);
    expect(fake.mapCalls).toHaveLength(1);
    expect(fake.mapCalls[0]).toMatchObject({
      kind: 'mapAsync',
      buffer,
      mode: WebGPUMapMode.READ,
      offset: 0,
      size: 16,
    });
    const mapped = buffer.getMappedRange?.(0, 16);
    expect(mapped).toBeInstanceOf(ArrayBuffer);
    expect(new Uint8Array(mapped as ArrayBuffer)).toEqual(new Uint8Array(16));
    buffer.unmap?.();
    expect(fake.unmapCalls).toHaveLength(1);
    buffer.destroy?.();
    expect(fake.destroyed).toContainEqual({ id: 1, kind: 'buffer', handle: buffer });
  });
});

describe('G4b-2b — readPixelsAsync 校验与错误（fake WebGPU，证据等级 1）', () => {
  test('目标解析：未知 / 外来 / 已销毁离屏 / 已销毁屏幕目标均 reject NOT_FOUND，不创建 staging', async () => {
    const { fake, gpu } = setup();
    const other = new WebGPUDevice(new FakeWebGPUDevice(), {
      screen: new FakeWebGPUScreenProvider({ device: new FakeWebGPUDevice() }),
    });
    const foreignTarget = other.createRenderTarget({ width: 4, height: 4, colorFormat: 'RGBA8' });
    const destroyedTarget = createRgba8Target(gpu, 4, 4);
    destroyedTarget.destroy();
    const screenTarget = gpu.getScreenRenderTarget();
    const screenId = screenTarget.id;
    screenTarget.destroy();

    const cases: readonly (readonly [RenderTargetId, string])[] = [
      [999_999 as RenderTargetId, '未知 id'],
      [foreignTarget.id, '其他设备目标'],
      [destroyedTarget.id, '已销毁离屏目标'],
      [screenId, '已销毁屏幕目标'],
    ];
    for (const [targetId, label] of cases) {
      const beforeBuffers = fake.createdOf('buffer').length;
      const error = await expectRejected(
        callReadPixelsAsync(gpu, targetId),
        'NOT_FOUND',
      );
      expect(error.hint, label).toBeTruthy();
      expect(fake.createdOf('buffer').length, label).toBe(beforeBuffers);
      expect(fake.copyTextureCalls, label).toHaveLength(0);
    }
    expect(fake.destroyed.filter((record) => record.kind === 'buffer')).toHaveLength(0);
  });

  test('区域参数非法一律 reject INVALID_ARGUMENT（共享 resolveReadPixelsRegion），不创建 staging', async () => {
    const { fake, gpu } = setup();
    const target = createRgba8Target(gpu, 6, 5);
    const invalidOptions: readonly (readonly [string, ReadPixelsOptions])[] = [
      ['x 负数', { x: -1 }],
      ['y 负数', { y: -1 }],
      ['x 小数', { x: 1.5 }],
      ['y 小数', { y: 0.5 }],
      ['x NaN', { x: Number.NaN }],
      ['x Infinity', { x: Number.POSITIVE_INFINITY }],
      ['x 非安全整数', { x: Number.MAX_SAFE_INTEGER + 1 }],
      ['width 0', { width: 0 }],
      ['width 负数', { width: -2 }],
      ['width 小数', { width: 1.5 }],
      ['width NaN', { width: Number.NaN }],
      ['width Infinity', { width: Number.POSITIVE_INFINITY }],
      ['height 0', { height: 0 }],
      ['height 负数', { height: -1 }],
      ['height 小数', { height: 2.5 }],
      ['height NaN', { height: Number.NaN }],
      ['height Infinity', { height: Number.POSITIVE_INFINITY }],
      ['x + width 越界', { x: 4, width: 3 }],
      ['y + height 越界', { y: 3, height: 3 }],
      ['x 越界且缺省 width', { x: 6 }],
      ['y 越界且缺省 height', { y: 5 }],
      ['x 越界且 width 未给', { x: 7, width: 1 }],
    ];
    for (const [label, options] of invalidOptions) {
      const error = await expectRejected(
        callReadPixelsAsync(gpu, target.id, options),
        'INVALID_ARGUMENT',
      );
      expect(error.hint, label).toBeTruthy();
    }
    expect(fake.createdOf('buffer')).toHaveLength(0);
    expect(fake.mapCalls).toHaveLength(0);
    expect(fake.copyTextureCalls).toHaveLength(0);
  });

  test('非 RGBA8 离屏目标（R8 / RG8 / RGBA16F）reject CAPABILITY_UNAVAILABLE，details 含 format', async () => {
    const { fake, gpu } = setup({}, { caps: { floatRenderTarget: true } });
    for (const format of ['R8', 'RG8', 'RGBA16F'] as const) {
      const target = gpu.createRenderTarget({ width: 4, height: 4, colorFormat: format });
      const error = await expectRejected(
        callReadPixelsAsync(gpu, target.id, { width: 0 }),
        'CAPABILITY_UNAVAILABLE',
      );
      // 格式校验先于区域校验（与 WebGL2 readPixels 对齐）。
      expect(error.details?.format).toBe(format);
      expect(error.details?.target).toBe(target.id);
    }
    expect(fake.createdOf('buffer')).toHaveLength(0);
    expect(fake.copyTextureCalls).toHaveLength(0);
  });

  test('屏幕 provider format 非 RGBA8 → CAPABILITY_UNAVAILABLE，不向 provider 获取纹理', async () => {
    const { fake, screen, gpu } = setup({ width: 4, height: 4, format: 'R8' });
    const screenId = gpu.getScreenRenderTarget().id;
    const error = await expectRejected(
      callReadPixelsAsync(gpu, screenId),
      'CAPABILITY_UNAVAILABLE',
    );
    expect(error.details?.format).toBe('R8');
    expect(screen.calls).toHaveLength(0);
    expect(fake.createdOf('buffer')).toHaveLength(0);
  });

  test('sampleCount > 1 目标 reject CAPABILITY_UNAVAILABLE（copyTextureToBuffer 不读 MSAA）', async () => {
    const { fake, gpu } = setup({}, { caps: { msaa: 4 } });
    const target = gpu.createRenderTarget({
      width: 4,
      height: 4,
      colorFormat: 'RGBA8',
      sampleCount: 4,
    });
    const error = await expectRejected(
      callReadPixelsAsync(gpu, target.id),
      'CAPABILITY_UNAVAILABLE',
    );
    expect(error.details?.sampleCount).toBe(4);
    expect(fake.createdOf('buffer')).toHaveLength(0);
  });

  test('帧状态：打开帧（含打开 Pass）reject INVALID_STATE；abort / submit 后与 present 后可读；失败不改变帧状态', async () => {
    const { fake, gpu } = setup();
    const target = createRgba8Target(gpu, 4, 4);
    const pixels = makePixels(4, 4);
    const packed = packWithRowPadding(4, 4, pixels);
    fake.setMapData(packed.mapped);

    // 打开帧：beginFrame 后、有打开 Pass 时均 INVALID_STATE，不触发回读资源。
    let encoder = gpu.beginFrame();
    const openError = await expectRejected(
      callReadPixelsAsync(gpu, target.id),
      'INVALID_STATE',
    );
    expect(openError.hint).toContain('readPixels');
    expect(fake.createdOf('buffer')).toHaveLength(0);

    encoder.beginPass({ targets: [target.id], clearColor: [0, 0, 0, 1] });
    const openPassError = await expectRejected(
      callReadPixelsAsync(gpu, target.id),
      'INVALID_STATE',
    );
    expect(openPassError.hint).toBeTruthy();
    // 失败调用不破坏帧状态：可以继续 endPass / abortFrame。
    encoder.endPass();
    gpu.abortFrame(encoder);
    const afterAbort = await gpu.readPixelsAsync(target.id);
    expect(afterAbort.data).toEqual(pixels);

    // submit 后、present 前可读；读回不改变待 present 状态。
    encoder = gpu.beginFrame();
    gpu.submit(encoder);
    const beforePresent = await gpu.readPixelsAsync(target.id);
    expect(beforePresent.data).toEqual(pixels);
    gpu.present();
    const afterPresent = await gpu.readPixelsAsync(target.id);
    expect(afterPresent.data).toEqual(pixels);

    // 已提交待 present 时非法区域失败，仍可正常 present。
    encoder = gpu.beginFrame();
    gpu.submit(encoder);
    await expectRejected(
      callReadPixelsAsync(gpu, target.id, { width: 0 }),
      'INVALID_ARGUMENT',
    );
    gpu.present();

    // 三次成功回读各自独立 staging buffer 且全部释放（非法区域调用不创建 staging）。
    expect(fake.destroyed.filter((record) => record.kind === 'buffer')).toHaveLength(3);
  });

  test('校验顺序与 WebGL2 对齐：帧状态 → 目标 → 格式 → 区域', async () => {
    const { gpu } = setup();
    const rgba = createRgba8Target(gpu, 4, 4);
    const r8 = gpu.createRenderTarget({ width: 4, height: 4, colorFormat: 'R8' });

    // 打开帧 + 未知目标 + 非法区域 → 帧状态优先。
    let encoder = gpu.beginFrame();
    await expectRejected(
      callReadPixelsAsync(gpu, 999_999 as RenderTargetId, { width: 0 }),
      'INVALID_STATE',
    );
    gpu.abortFrame(encoder);

    // 未知目标 + 非法区域 → 目标解析优先。
    await expectRejected(
      callReadPixelsAsync(gpu, 999_999 as RenderTargetId, { width: 0 }),
      'NOT_FOUND',
    );

    // 非 RGBA8 + 非法区域 → 格式优先。
    await expectRejected(
      callReadPixelsAsync(gpu, r8.id, { width: 0 }),
      'CAPABILITY_UNAVAILABLE',
    );

    // RGBA8 + 非法区域 → 区域校验。
    await expectRejected(
      callReadPixelsAsync(gpu, rgba.id, { width: 0 }),
      'INVALID_ARGUMENT',
    );

    // 合法目标 + 合法区域成功。
    const result = await gpu.readPixelsAsync(rgba.id, { x: 1, y: 1, width: 2, height: 2 });
    expect(result.width).toBe(2);
    expect(result.height).toBe(2);
    expect(result.data).toEqual(new Uint8Array(16));
  });

  test('边界缺方法：缺 mapAsync / getMappedRange / unmap / copyTextureToBuffer → CAPABILITY_UNAVAILABLE 并清理 staging', async () => {
    const cases: readonly {
      readonly label: string;
      readonly screenOptions?: FakeWebGPUScreenProviderOptions;
      readonly options: {
        readonly bufferMap?: boolean;
        readonly bufferGetMappedRange?: boolean;
        readonly bufferUnmap?: boolean;
        readonly copyTextureToBuffer?: boolean;
      };
      readonly missing: string;
      readonly expectEncoder: boolean;
    }[] = [
      { label: '缺 mapAsync', options: { bufferMap: false }, missing: 'mapAsync', expectEncoder: false },
      {
        label: '缺 getMappedRange',
        options: { bufferGetMappedRange: false },
        missing: 'getMappedRange',
        expectEncoder: false,
      },
      { label: '缺 unmap', options: { bufferUnmap: false }, missing: 'unmap', expectEncoder: false },
      {
        label: '缺 copyTextureToBuffer',
        options: { copyTextureToBuffer: false },
        missing: 'copyTextureToBuffer',
        expectEncoder: true,
      },
    ];

    for (const entry of cases) {
      const fake = new FakeWebGPUDevice({ ...entry.options });
      const screen = new FakeWebGPUScreenProvider({ device: fake });
      const gpu = new WebGPUDevice(fake, { screen });
      const target = createRgba8Target(gpu, 4, 4);
      const beforeCount = resourceCount(gpu);
      const error = await expectRejected(
        callReadPixelsAsync(gpu, target.id),
        'CAPABILITY_UNAVAILABLE',
      );
      expect(error.message, entry.label).toContain(entry.missing);
      expect(error.details?.operation, entry.label).toBe('readPixelsAsync');
      const buffers = fake.createdOf('buffer');
      expect(buffers, entry.label).toHaveLength(1);
      expect(fake.destroyed.filter((record) => record.kind === 'buffer'), entry.label).toHaveLength(1);
      expect(fake.copyTextureCalls, entry.label).toHaveLength(0);
      expect(fake.mapCalls, entry.label).toHaveLength(0);
      expect(fake.unmapCalls, entry.label).toHaveLength(0);
      expect(
        fake.commandCalls.filter((call) => call.kind === 'createCommandEncoder'),
        entry.label,
      ).toHaveLength(entry.expectEncoder ? 1 : 0);
      expect(fake.queueCalls, entry.label).toHaveLength(0);
      expect(resourceCount(gpu), entry.label).toBe(beforeCount);
    }
  });
});

describe('G4b-2b — 离屏目标成功路径：staging / 行去填充 / 调用序列（fake WebGPU，证据等级 1）', () => {
  test('整目标回读：256 字节行对齐去填充、不翻转行序、staging 生命周期与调用序列', async () => {
    const { fake, gpu } = setup({}, { label: 'G4b2b' });
    const target = createRgba8Target(gpu, 6, 5, 'offscreen');
    const colorTextureRecord = fake
      .createdOf('texture')
      .find((record) => {
        const descriptor = record.descriptor as { readonly label?: unknown };
        return descriptor.label === 'offscreen:color';
      });
    expect(colorTextureRecord).toBeDefined();
    const colorTexture = colorTextureRecord?.handle as WebGPUTexture;

    const pixels = makePixels(6, 5, 11);
    const packed = packWithRowPadding(6, 5, pixels, 0xee);
    expect(packed.bytesPerRow).toBe(256);
    expect(packed.stagingSize).toBe(256 * 5);
    fake.setMapData(packed.mapped);

    const beforeCount = resourceCount(gpu);
    const result = await gpu.readPixelsAsync(target.id);
    expect(result.width).toBe(6);
    expect(result.height).toBe(5);
    expect(result.data).toEqual(pixels);
    // padding 字节（0xee）不得进入结果。
    expect(result.data.includes(0xee)).toBe(false);
    expect(resourceCount(gpu)).toBe(beforeCount);

    // staging buffer：每次独立创建，usage = MAP_READ | COPY_DST，size = bytesPerRow * height。
    const buffers = fake.createdOf('buffer');
    expect(buffers).toHaveLength(1);
    const staging = buffers[0]?.handle as WebGPUBuffer;
    const stagingDescriptor = buffers[0]?.descriptor as {
      readonly label?: unknown;
      readonly size?: unknown;
      readonly usage?: unknown;
    };
    expect(String(stagingDescriptor.label)).toContain('readPixelsAsync');
    expect(stagingDescriptor.size).toBe(1280);
    expect(stagingDescriptor.usage).toBe(
      WebGPUBufferUsage.MAP_READ | WebGPUBufferUsage.COPY_DST,
    );

    // copyTextureToBuffer：source 为当前颜色纹理（左上原点、mip 0），目标布局 256 对齐。
    expect(fake.copyTextureCalls).toHaveLength(1);
    const copy = fake.copyTextureCalls[0];
    expect(copy?.source.texture).toBe(colorTexture);
    expect(copy?.source.mipLevel).toBe(0);
    expect(copy?.source.origin).toEqual({ x: 0, y: 0, z: 0 });
    expect(copy?.destination.buffer).toBe(staging);
    expect(copy?.destination.offset).toBe(0);
    expect(copy?.destination.bytesPerRow).toBe(256);
    expect(copy?.destination.rowsPerImage).toBe(5);
    expect(copy?.copySize).toEqual({ width: 6, height: 5, depthOrArrayLayers: 1 });

    // 命令编码器与队列调用序列：createCommandEncoder → copyTextureToBuffer → finish → submit。
    expect(fake.commandCalls.map((call) => call.kind)).toEqual([
      'createCommandEncoder',
      'copyTextureToBuffer',
      'finish',
    ]);
    const finishCall = fake.commandCalls.find((call) => call.kind === 'finish');
    if (finishCall?.commandBuffer === undefined) throw new Error('missing finish command buffer');
    const submitCalls = fake.queueCalls.filter((call) => call.kind === 'submit');
    expect(submitCalls).toHaveLength(1);
    const submitCall = submitCalls[0];
    if (submitCall?.kind !== 'submit') throw new Error('missing submit call');
    expect(submitCall.commandBuffers).toEqual([finishCall.commandBuffer]);

    // mapAsync(READ, 0, stagingSize) → unmap → destroy。
    expect(fake.mapCalls).toHaveLength(1);
    expect(fake.mapCalls[0]).toMatchObject({
      kind: 'mapAsync',
      buffer: staging,
      mode: WebGPUMapMode.READ,
      offset: 0,
      size: 1280,
    });
    expect(fake.unmapCalls).toHaveLength(1);
    expect(fake.unmapCalls[0]?.buffer).toBe(staging);
    expect(fake.destroyed.filter((record) => record.kind === 'buffer')).toHaveLength(1);
    expect(fake.destroyed.find((record) => record.kind === 'buffer')?.handle).toBe(staging);

    // 每次调用返回独立 Uint8Array 实例；再次调用重新创建 staging。
    const second = await gpu.readPixelsAsync(target.id);
    expect(second.data).not.toBe(result.data);
    expect(second.data).toEqual(pixels);
    expect(fake.createdOf('buffer')).toHaveLength(2);
    expect(fake.createdOf('buffer')[0]?.handle).not.toBe(fake.createdOf('buffer')[1]?.handle);
    expect(fake.destroyed.filter((record) => record.kind === 'buffer')).toHaveLength(2);
  });

  test('子区域回读：copy origin=子区域左上，staging 大小按子区域计算，结果只含子区域行序', async () => {
    const { fake, gpu } = setup();
    const target = createRgba8Target(gpu, 8, 8);
    const regionPixels = makePixels(3, 2, 23);
    const packed = packWithRowPadding(3, 2, regionPixels, 0xaa);
    expect(packed.bytesPerRow).toBe(256);
    expect(packed.stagingSize).toBe(512);
    fake.setMapData(packed.mapped);

    const result = await gpu.readPixelsAsync(target.id, { x: 1, y: 2, width: 3, height: 2 });
    expect(result.width).toBe(3);
    expect(result.height).toBe(2);
    expect(result.data).toEqual(regionPixels);

    const copy = fake.copyTextureCalls[0];
    expect(copy?.source.origin).toEqual({ x: 1, y: 2, z: 0 });
    expect(copy?.destination.bytesPerRow).toBe(256);
    expect(copy?.destination.rowsPerImage).toBe(2);
    expect(copy?.copySize).toEqual({ width: 3, height: 2, depthOrArrayLayers: 1 });
    expect((fake.createdOf('buffer')[0]?.descriptor as { readonly size?: unknown }).size).toBe(512);
    expect(fake.mapCalls[0]?.size).toBe(512);
  });

  test('宽度大于 64 像素时 bytesPerRow 向上对齐到 512；多行去填充逐行精确', async () => {
    const { fake, gpu } = setup();
    const target = createRgba8Target(gpu, 70, 3);
    const pixels = makePixels(65, 3, 37);
    const packed = packWithRowPadding(65, 3, pixels, 0x7f);
    expect(packed.bytesPerRow).toBe(512);
    expect(packed.stagingSize).toBe(512 * 3);
    fake.setMapData(packed.mapped);

    const result = await gpu.readPixelsAsync(target.id, { x: 0, y: 0, width: 65, height: 3 });
    expect(result.data).toEqual(pixels);
    expect(fake.copyTextureCalls[0]?.destination.bytesPerRow).toBe(512);
    expect((fake.createdOf('buffer')[0]?.descriptor as { readonly size?: unknown }).size).toBe(1536);
  });

  test('默认区域（省略 options / 省略宽高）回读剩余范围', async () => {
    const { fake, gpu } = setup();
    const target = createRgba8Target(gpu, 5, 3);
    const pixels = makePixels(5, 3, 5);
    fake.setMapData(packWithRowPadding(5, 3, pixels).mapped);

    const defaultResult = await gpu.readPixelsAsync(target.id);
    expect(defaultResult.width).toBe(5);
    expect(defaultResult.height).toBe(3);
    expect(defaultResult.data).toEqual(pixels);

    const partialPixels = makePixels(4, 2, 5);
    fake.setMapData(packWithRowPadding(4, 2, partialPixels).mapped);
    const partial = await gpu.readPixelsAsync(target.id, { x: 1, y: 1 });
    expect(partial.width).toBe(4);
    expect(partial.height).toBe(2);
    expect(partial.data).toEqual(partialPixels);
  });

  test('resize 后回读使用新的原生颜色纹理', async () => {
    const { fake, gpu } = setup();
    const target = createRgba8Target(gpu, 4, 4, 'resizable');
    const createdBefore = fake.createdOf('texture').length;
    target.resize(6, 2);
    const newColorTexture = fake
      .createdOf('texture')
      .slice(createdBefore)
      .find((record) => (record.descriptor as { readonly label?: unknown }).label === 'resizable:color')
      ?.handle as WebGPUTexture | undefined;
    expect(newColorTexture).toBeDefined();

    const pixels = makePixels(6, 2, 41);
    fake.setMapData(packWithRowPadding(6, 2, pixels).mapped);
    const result = await gpu.readPixelsAsync(target.id);
    expect(result.data).toEqual(pixels);
    expect(fake.copyTextureCalls[0]?.source.texture).toBe(newColorTexture);
  });
});

describe('G4b-2b — 屏幕目标回读（fake WebGPU，证据等级 1）', () => {
  test('屏幕目标：clear + 渲染后回读，copy 使用 provider 当前纹理，结果来自映射数据', async () => {
    const fake = new FakeWebGPUDevice();
    let sentinel: WebGPUTexture | undefined;
    const screen = new FakeWebGPUScreenProvider({
      device: fake,
      width: 4,
      height: 2,
      textureFactory: () => {
        if (sentinel === undefined) {
          sentinel = fake.createTexture({
            label: 'screen-sentinel',
            size: { width: 4, height: 2, depthOrArrayLayers: 1 },
            format: 'rgba8unorm',
            usage: 0x01 | 0x04 | 0x10,
          });
        }
        return sentinel;
      },
    });
    const gpu = new WebGPUDevice(fake, { screen });
    const screenTarget = gpu.getScreenRenderTarget();
    const pixels = makePixels(4, 2, 61);
    const packed = packWithRowPadding(4, 2, pixels, 0xdd);
    fake.setMapData(packed.mapped);

    // 正常帧：clear 屏幕目标并提交 / present。
    const encoder = gpu.beginFrame();
    const pass = encoder.beginPass({ targets: [screenTarget.id], clearColor: [0.1, 0.2, 0.3, 1] });
    pass.setViewport(0, 0, 4, 2);
    encoder.endPass();
    gpu.submit(encoder);
    gpu.present();
    expect(screen.calls).toHaveLength(1); // 屏幕 Pass 懒获取一次

    const result = await gpu.readPixelsAsync(screenTarget.id);
    expect(result.width).toBe(4);
    expect(result.height).toBe(2);
    expect(result.data).toEqual(pixels);
    expect(screen.calls).toHaveLength(2); // submit 清空缓存后回读再次向 provider 取当前纹理
    const screenTextureRecord = fake
      .createdOf('texture')
      .find((record) => (record.descriptor as { readonly label?: unknown }).label === 'screen-sentinel');
    expect(screenTextureRecord).toBeDefined();
    const copy = fake.copyTextureCalls[0];
    expect(copy?.source.texture).toBe(sentinel);
    expect(copy?.source.origin).toEqual({ x: 0, y: 0, z: 0 });
    expect(copy?.copySize).toEqual({ width: 4, height: 2, depthOrArrayLayers: 1 });

    // 屏幕纹理不被 staging destroy 影响。
    const screenTextureId = screenTextureRecord?.id;
    expect(
      fake.destroyed.some(
        (record) => record.kind === 'texture' && record.id === screenTextureId,
      ),
    ).toBe(false);
    expect(fake.destroyed.filter((record) => record.kind === 'buffer')).toHaveLength(1);

    // 同一缓存窗口内重复回读复用当前帧纹理（provider 不重复调用）。
    const again = await gpu.readPixelsAsync(screenTarget.id);
    expect(again.data).toEqual(pixels);
    expect(screen.calls).toHaveLength(2);
  });

  test('屏幕目标子区域：origin / copySize / staging 大小来自 provider 尺寸与区域', async () => {
    const fake = new FakeWebGPUDevice();
    let sentinel: WebGPUTexture | undefined;
    const screen = new FakeWebGPUScreenProvider({
      device: fake,
      width: 8,
      height: 6,
      textureFactory: () => {
        sentinel ??= fake.createTexture({ label: 'screen-sentinel-2' });
        return sentinel;
      },
    });
    const gpu = new WebGPUDevice(fake, { screen });
    const regionPixels = makePixels(3, 2, 71);
    const packed = packWithRowPadding(3, 2, regionPixels, 0xcc);
    fake.setMapData(packed.mapped);

    const result = await gpu.readPixelsAsync(gpu.getScreenRenderTarget().id, {
      x: 2,
      y: 3,
      width: 3,
      height: 2,
    });
    expect(result.data).toEqual(regionPixels);
    expect(fake.copyTextureCalls[0]?.source.texture).toBe(sentinel);
    expect(fake.copyTextureCalls[0]?.source.origin).toEqual({ x: 2, y: 3, z: 0 });
    expect(fake.copyTextureCalls[0]?.copySize).toEqual({
      width: 3,
      height: 2,
      depthOrArrayLayers: 1,
    });
    expect((fake.createdOf('buffer')[0]?.descriptor as { readonly size?: unknown }).size).toBe(512);
  });

  test('屏幕 provider 尺寸实时变化：区域校验按新尺寸；缓存失效后 provider 重新取纹理', async () => {
    const fake = new FakeWebGPUDevice();
    let index = 0;
    const textures: WebGPUTexture[] = [];
    const screen = new FakeWebGPUScreenProvider({
      device: fake,
      width: 4,
      height: 2,
      textureFactory: () => {
        index += 1;
        const texture = fake.createTexture({ label: `screen-frame-${index}` });
        textures.push(texture);
        return texture;
      },
    });
    const gpu = new WebGPUDevice(fake, { screen });
    const screenId = gpu.getScreenRenderTarget().id;
    fake.setMapData(packWithRowPadding(4, 2, makePixels(4, 2, 81)).mapped);

    await gpu.readPixelsAsync(screenId);
    expect(screen.calls).toHaveLength(1);
    expect(fake.copyTextureCalls[0]?.source.texture).toBe(textures[0]);

    // beginFrame → submit 清空屏幕纹理缓存；present 后回读会重新调用 provider。
    const encoder = gpu.beginFrame();
    gpu.submit(encoder);
    gpu.present();
    await gpu.readPixelsAsync(screenId);
    expect(screen.calls).toHaveLength(2);
    expect(fake.copyTextureCalls[1]?.source.texture).toBe(textures[1]);

    // provider 尺寸变化后，原区域越界按新尺寸拒绝。
    screen.setSize(3, 2);
    await expectRejected(
      callReadPixelsAsync(gpu, screenId, { width: 4 }),
      'INVALID_ARGUMENT',
    );
  });

  test('屏幕 provider getCurrentTexture 抛错 / 返回 null → reject INTERNAL(cause)，不创建 staging', async () => {
    for (const mode of ['throw', 'null'] as const) {
      const fake = new FakeWebGPUDevice();
      const cause = new Error('swapchain unavailable');
      const screen = new FakeWebGPUScreenProvider({
        device: fake,
        width: 4,
        height: 2,
        textureFactory: () => {
          if (mode === 'throw') throw cause;
          return null as unknown as WebGPUTexture;
        },
      });
      const gpu = new WebGPUDevice(fake, { screen });
      const error = await expectRejected(
        callReadPixelsAsync(gpu, gpu.getScreenRenderTarget().id),
        'INTERNAL',
      );
      expect(error.hint).toBeTruthy();
      if (mode === 'throw') {
        expect(error.cause).toBe(cause);
      }
      expect(fake.createdOf('buffer')).toHaveLength(0);
      expect(screen.calls).toHaveLength(1);
    }
  });
});

describe('G4b-2b — 失败清理与错误包装（fake WebGPU，证据等级 1）', () => {
  function setupTarget(): {
    fake: FakeWebGPUDevice;
    gpu: WebGPUDevice;
    target: RenderTarget;
    beforeCount: number;
  } {
    const { fake, gpu } = setup();
    const target = createRgba8Target(gpu, 4, 4);
    return { fake, gpu, target, beforeCount: resourceCount(gpu) };
  }

  test('staging createBuffer 抛错 / 返回 null → INTERNAL(cause)，无残留 staging', async () => {
    {
      const { fake, gpu, target, beforeCount } = setupTarget();
      const cause = new Error('buffer alloc failed');
      fake.failNext('buffer', cause);
      const error = await expectRejected(callReadPixelsAsync(gpu, target.id), 'INTERNAL');
      expect(error.cause).toBe(cause);
      expect(error.details).toMatchObject({ operation: 'readPixelsAsync', stage: 'createBuffer' });
      expect(error.hint).toBeTruthy();
      expect(fake.createdOf('buffer')).toHaveLength(0);
      expect(fake.commandCalls).toHaveLength(0);
      expect(resourceCount(gpu)).toBe(beforeCount);
    }
    {
      const { fake, gpu, target, beforeCount } = setupTarget();
      fake.createBuffer = () => null as unknown as WebGPUBuffer;
      const error = await expectRejected(callReadPixelsAsync(gpu, target.id), 'INTERNAL');
      expect(error.details).toMatchObject({ operation: 'readPixelsAsync', stage: 'createBuffer' });
      expect(error.hint).toBeTruthy();
      expect(fake.commandCalls).toHaveLength(0);
      expect(resourceCount(gpu)).toBe(beforeCount);
    }
  });

  test('createCommandEncoder 抛错 / 返回 null → INTERNAL，staging 已 destroy', async () => {
    {
      const { fake, gpu, target, beforeCount } = setupTarget();
      const cause = new Error('encoder creation failed');
      fake.failNext('command-encoder', cause);
      const error = await expectRejected(callReadPixelsAsync(gpu, target.id), 'INTERNAL');
      expect(error.cause).toBe(cause);
      expect(error.details).toMatchObject({ operation: 'readPixelsAsync', stage: 'createCommandEncoder' });
      expect(fake.createdOf('buffer')).toHaveLength(1);
      expect(fake.destroyed.filter((record) => record.kind === 'buffer')).toHaveLength(1);
      expect(fake.mapCalls).toHaveLength(0);
      expect(fake.unmapCalls).toHaveLength(0);
      expect(resourceCount(gpu)).toBe(beforeCount);
    }
    {
      const { fake, gpu, target } = setupTarget();
      fake.createCommandEncoder = () => null as unknown as ReturnType<FakeWebGPUDevice['createCommandEncoder']>;
      const error = await expectRejected(callReadPixelsAsync(gpu, target.id), 'INTERNAL');
      expect(error.details).toMatchObject({ operation: 'readPixelsAsync', stage: 'createCommandEncoder' });
      expect(fake.destroyed.filter((record) => record.kind === 'buffer')).toHaveLength(1);
    }
  });

  test('copyTextureToBuffer 抛错 → INTERNAL(cause)，不 finish/submit，staging destroy', async () => {
    const { fake, gpu, target, beforeCount } = setupTarget();
    const cause = new Error('copy validation failed');
    fake.failNext('copy-texture-to-buffer', cause);
    const error = await expectRejected(callReadPixelsAsync(gpu, target.id), 'INTERNAL');
    expect(error.cause).toBe(cause);
    expect(error.details).toMatchObject({ operation: 'readPixelsAsync', stage: 'copyTextureToBuffer' });
    expect(error.hint).toBeTruthy();
    expect(fake.copyTextureCalls).toHaveLength(0);
    expect(fake.commandCalls.map((call) => call.kind)).toEqual(['createCommandEncoder']);
    expect(fake.queueCalls).toHaveLength(0);
    expect(fake.mapCalls).toHaveLength(0);
    expect(fake.destroyed.filter((record) => record.kind === 'buffer')).toHaveLength(1);
    expect(resourceCount(gpu)).toBe(beforeCount);
  });

  test('encoder.finish 抛错 → INTERNAL(cause)，不 submit，staging destroy', async () => {
    const { fake, gpu, target, beforeCount } = setupTarget();
    const cause = new Error('finish failed');
    fake.failNext('command-buffer', cause);
    const error = await expectRejected(callReadPixelsAsync(gpu, target.id), 'INTERNAL');
    expect(error.cause).toBe(cause);
    expect(error.details).toMatchObject({ operation: 'readPixelsAsync', stage: 'CommandEncoder.finish' });
    expect(fake.copyTextureCalls).toHaveLength(1);
    expect(fake.queueCalls).toHaveLength(0);
    expect(fake.mapCalls).toHaveLength(0);
    expect(fake.destroyed.filter((record) => record.kind === 'buffer')).toHaveLength(1);
    expect(resourceCount(gpu)).toBe(beforeCount);
  });

  test('queue.submit 抛错 → INTERNAL(cause)，不 map，staging destroy', async () => {
    const { fake, gpu, target, beforeCount } = setupTarget();
    const cause = new Error('submit failed');
    fake.failNext('submit', cause);
    const error = await expectRejected(callReadPixelsAsync(gpu, target.id), 'INTERNAL');
    expect(error.cause).toBe(cause);
    expect(error.details).toMatchObject({ operation: 'readPixelsAsync', stage: 'Queue.submit' });
    expect(fake.copyTextureCalls).toHaveLength(1);
    expect(fake.mapCalls).toHaveLength(0);
    expect(fake.unmapCalls).toHaveLength(0);
    expect(fake.destroyed.filter((record) => record.kind === 'buffer')).toHaveLength(1);
    expect(resourceCount(gpu)).toBe(beforeCount);
  });

  test('mapAsync reject → INTERNAL(cause)，不 unmap（未成功映射），staging destroy；无未处理 rejection', async () => {
    const { fake, gpu, target, beforeCount } = setupTarget();
    const cause = new Error('mapAsync rejected');
    fake.failNext('buffer-map', cause);
    const error = await expectRejected(callReadPixelsAsync(gpu, target.id), 'INTERNAL');
    expect(error.cause).toBe(cause);
    expect(error.details).toMatchObject({ operation: 'readPixelsAsync', stage: 'mapAsync' });
    expect(error.hint).toBeTruthy();
    expect(fake.copyTextureCalls).toHaveLength(1);
    expect(fake.queueCalls.filter((call) => call.kind === 'submit')).toHaveLength(1);
    expect(fake.unmapCalls).toHaveLength(0);
    expect(fake.destroyed.filter((record) => record.kind === 'buffer')).toHaveLength(1);
    expect(resourceCount(gpu)).toBe(beforeCount);
    // 帧状态未受影响。
    const encoder = gpu.beginFrame();
    gpu.abortFrame(encoder);
  });

  test('getMappedRange 抛错 → INTERNAL(cause)，已 map 成功所以 unmap + destroy 都调用', async () => {
    const { fake, gpu, target, beforeCount } = setupTarget();
    fake.setMapData(new Uint8Array(4 * 4 * 4));
    const cause = new Error('getMappedRange failed');
    fake.failNext('buffer-mapped-range', cause);
    const error = await expectRejected(callReadPixelsAsync(gpu, target.id), 'INTERNAL');
    expect(error.cause).toBe(cause);
    expect(error.details).toMatchObject({ operation: 'readPixelsAsync', stage: 'getMappedRange' });
    expect(fake.mapCalls).toHaveLength(1);
    expect(fake.unmapCalls).toHaveLength(1);
    expect(fake.destroyed.filter((record) => record.kind === 'buffer')).toHaveLength(1);
    expect(resourceCount(gpu)).toBe(beforeCount);
  });

  test('清理阶段 unmap / destroy 抛错不覆盖原始错误，且 destroy 仍执行', async () => {
    {
      // getMappedRange 失败 + unmap 失败 + destroy 失败：原始 getMappedRange 错误保留。
      const { fake, gpu, target } = setupTarget();
      const rangeCause = new Error('range failed');
      const unmapCause = new Error('unmap failed');
      const destroyCause = new Error('destroy failed');
      fake.failNext('buffer-mapped-range', rangeCause);
      fake.failNext('buffer-unmap', unmapCause);
      fake.failNext('buffer-destroy', destroyCause);
      const error = await expectRejected(callReadPixelsAsync(gpu, target.id), 'INTERNAL');
      expect(error.cause).toBe(rangeCause);
      expect(error.details).toMatchObject({ operation: 'readPixelsAsync', stage: 'getMappedRange' });
      expect(fake.unmapCalls).toHaveLength(0); // unmap 注入失败，但被吞掉
      // destroy 也被注入失败，但确实被调用（fake 在失败时不记录 destroyed）。
      expect(fake.destroyed.filter((record) => record.kind === 'buffer')).toHaveLength(0);
    }
    {
      // 成功路径的 unmap 失败不覆盖结果；destroy 仍被调用。
      const { fake, gpu, target } = setupTarget();
      const pixels = makePixels(4, 4);
      fake.setMapData(packWithRowPadding(4, 4, pixels).mapped);
      fake.failNext('buffer-unmap', new Error('unmap failed on success'));
      const result = await gpu.readPixelsAsync(target.id);
      expect(result.data).toEqual(pixels);
      expect(fake.unmapCalls).toHaveLength(0);
      expect(fake.destroyed.filter((record) => record.kind === 'buffer')).toHaveLength(1);
    }
    {
      // 成功路径的 destroy 失败不覆盖结果。
      const { fake, gpu, target } = setupTarget();
      const pixels = makePixels(4, 4);
      fake.setMapData(packWithRowPadding(4, 4, pixels).mapped);
      fake.failNext('buffer-destroy', new Error('destroy failed on success'));
      const result = await gpu.readPixelsAsync(target.id);
      expect(result.data).toEqual(pixels);
      expect(fake.unmapCalls).toHaveLength(1);
    }
  });

  test('边界异常：getMappedRange 返回过短 ArrayBuffer / 非 ArrayBuffer → INTERNAL，仍 unmap + destroy', async () => {
    for (const mode of ['short', 'wrong-type'] as const) {
      const fake = new FakeWebGPUDevice();
      const screen = new FakeWebGPUScreenProvider({ device: fake });
      const gpu = new WebGPUDevice(fake, { screen });
      const target = createRgba8Target(gpu, 4, 4);
      let unmapCount = 0;
      let destroyCount = 0;
      fake.createBuffer = () => {
        const extra: Partial<WebGPUBuffer> = {
          mapAsync: async () => {},
          getMappedRange: () =>
            mode === 'short'
              ? new ArrayBuffer(16)
              : ([] as unknown as ArrayBuffer),
          unmap: () => {
            unmapCount += 1;
          },
          destroy: () => {
            destroyCount += 1;
          },
        };
        return { __webgpuObjectKind: 'buffer', ...extra } as WebGPUBuffer;
      };
      const error = await expectRejected(callReadPixelsAsync(gpu, target.id), 'INTERNAL');
      expect(error.details).toMatchObject({ operation: 'readPixelsAsync', stage: 'getMappedRange' });
      expect(error.hint).toBeTruthy();
      expect(unmapCount).toBe(1);
      expect(destroyCount).toBe(1);
    }
  });

  test('mapAsync 同步抛错 / 返回非 Promise → INTERNAL(cause)，staging destroy', async () => {
    {
      const fake = new FakeWebGPUDevice();
      const screen = new FakeWebGPUScreenProvider({ device: fake });
      const gpu = new WebGPUDevice(fake, { screen });
      const target = createRgba8Target(gpu, 4, 4);
      const cause = new Error('mapAsync sync throw');
      let destroyCount = 0;
      fake.createBuffer = () =>
        ({
          __webgpuObjectKind: 'buffer',
          mapAsync: () => {
            throw cause;
          },
          getMappedRange: () => new ArrayBuffer(16),
          unmap: () => {},
          destroy: () => {
            destroyCount += 1;
          },
        }) as WebGPUBuffer;
      const error = await expectRejected(callReadPixelsAsync(gpu, target.id), 'INTERNAL');
      expect(error.cause).toBe(cause);
      expect(error.details).toMatchObject({ operation: 'readPixelsAsync', stage: 'mapAsync' });
      expect(destroyCount).toBe(1);
    }
    {
      const fake = new FakeWebGPUDevice();
      const screen = new FakeWebGPUScreenProvider({ device: fake });
      const gpu = new WebGPUDevice(fake, { screen });
      const target = createRgba8Target(gpu, 4, 4);
      let destroyCount = 0;
      fake.createBuffer = () =>
        ({
          __webgpuObjectKind: 'buffer',
          mapAsync: () => undefined as unknown as Promise<void>,
          getMappedRange: () => new ArrayBuffer(16),
          unmap: () => {},
          destroy: () => {
            destroyCount += 1;
          },
        }) as WebGPUBuffer;
      const error = await expectRejected(callReadPixelsAsync(gpu, target.id), 'INTERNAL');
      expect(error.details).toMatchObject({ operation: 'readPixelsAsync', stage: 'mapAsync' });
      expect(destroyCount).toBe(1);
    }
  });

  test('同一次失败后设备仍可正常继续回读和帧操作', async () => {
    const { fake, gpu, target, beforeCount } = setupTarget();
    const pixels = makePixels(4, 4);
    const packed = packWithRowPadding(4, 4, pixels);
    fake.setMapData(packed.mapped);
    fake.failNext('submit', new Error('transient submit failure'));
    await expectRejected(callReadPixelsAsync(gpu, target.id), 'INTERNAL');
    expect(resourceCount(gpu)).toBe(beforeCount);

    const result = await gpu.readPixelsAsync(target.id);
    expect(result.data).toEqual(pixels);
    expect(fake.destroyed.filter((record) => record.kind === 'buffer')).toHaveLength(2);
    const encoder = gpu.beginFrame();
    gpu.abortFrame(encoder);
  });
});

describe('G4b-2b — 并发 / 多次调用隔离（fake WebGPU，证据等级 1）', () => {
  test('Promise.all 并发回读不同区域：各自结果正确、staging 独立', async () => {
    const { fake, gpu } = setup();
    const target = createRgba8Target(gpu, 8, 8);
    const pixelsA = makePixels(2, 1, 1);
    const packedA = packWithRowPadding(2, 1, pixelsA, 0xee);
    const pixelsB = makePixels(3, 2, 2);
    const packedB = packWithRowPadding(3, 2, pixelsB, 0xdd);
    expect(packedA.stagingSize).toBe(256);
    expect(packedB.stagingSize).toBe(512);
    fake.setMapData((info) => (info.size === packedA.stagingSize ? packedA.mapped : packedB.mapped));

    const [resultA, resultB] = await Promise.all([
      gpu.readPixelsAsync(target.id, { x: 0, y: 0, width: 2, height: 1 }),
      gpu.readPixelsAsync(target.id, { x: 3, y: 4, width: 3, height: 2 }),
    ]);
    expect(resultA.width).toBe(2);
    expect(resultA.height).toBe(1);
    expect(resultA.data).toEqual(pixelsA);
    expect(resultB.width).toBe(3);
    expect(resultB.height).toBe(2);
    expect(resultB.data).toEqual(pixelsB);
    expect(resultA.data).not.toBe(resultB.data);

    const buffers = fake.createdOf('buffer');
    expect(buffers).toHaveLength(2);
    expect(buffers[0]?.handle).not.toBe(buffers[1]?.handle);
    expect(fake.copyTextureCalls).toHaveLength(2);
    expect(fake.mapCalls).toHaveLength(2);
    expect(fake.unmapCalls).toHaveLength(2);
    expect(fake.destroyed.filter((record) => record.kind === 'buffer')).toHaveLength(2);
    const origins = fake.copyTextureCalls.map((call) => call.source.origin);
    expect(origins).toEqual([
      { x: 0, y: 0, z: 0 },
      { x: 3, y: 4, z: 0 },
    ]);
  });

  test('连续多次调用无状态污染（区域 A → B → A）', async () => {
    const { fake, gpu } = setup();
    const target = createRgba8Target(gpu, 8, 8);
    const pixelsA = makePixels(3, 2, 3);
    const pixelsB = makePixels(4, 1, 4);
    const packedA = packWithRowPadding(3, 2, pixelsA, 0xee);
    const packedB = packWithRowPadding(4, 1, pixelsB, 0xdd);
    fake.setMapData((info) => (info.size === packedA.stagingSize ? packedA.mapped : packedB.mapped));

    const first = await gpu.readPixelsAsync(target.id, { x: 1, y: 1, width: 3, height: 2 });
    const second = await gpu.readPixelsAsync(target.id, { x: 2, y: 5, width: 4, height: 1 });
    const third = await gpu.readPixelsAsync(target.id, { x: 1, y: 1, width: 3, height: 2 });
    expect(first.data).toEqual(pixelsA);
    expect(second.data).toEqual(pixelsB);
    expect(third.data).toEqual(pixelsA);
    expect(first.data).not.toBe(third.data);
    expect(fake.createdOf('buffer')).toHaveLength(3);
    expect(fake.destroyed.filter((record) => record.kind === 'buffer')).toHaveLength(3);
    expect(fake.unmapCalls).toHaveLength(3);
  });
});

describe('G4b-2b — captureScreenshotAsync WebGPU 集成（fake WebGPU，证据等级 1）', () => {
  test('离屏目标：captureScreenshotAsync 输出合法 PNG，IHDR 尺寸与解压像素同 readPixelsAsync 一致', async () => {
    const { fake, gpu } = setup();
    const target = createRgba8Target(gpu, 4, 2);
    const pixels = makePixels(4, 2, 91);
    const packed = packWithRowPadding(4, 2, pixels, 0xee);
    fake.setMapData(packed.mapped);

    const read = await gpu.readPixelsAsync(target.id);
    expect(read.data).toEqual(pixels);
    const png = await captureScreenshotAsync(gpu, { target: target.id });
    const decoded = decodePngRgba8(png);
    expect(decoded.width).toBe(4);
    expect(decoded.height).toBe(2);
    expect(decoded.data).toEqual(read.data);

    // 确定性输出：再次截图字节完全相同。
    const png2 = await captureScreenshotAsync(gpu, { target: target.id });
    expect(png2).toEqual(png);

    // 同步 captureScreenshot 在 WebGPU 上仍诚实报 CAPABILITY_UNAVAILABLE。
    const syncError = expectSyncEngineError(
      () => captureScreenshot(gpu, { target: target.id }),
      'CAPABILITY_UNAVAILABLE',
    );
    expect(syncError.hint).toContain('readPixelsAsync');
  });

  test('默认屏幕目标 + PNG：captureScreenshotAsync(device) 使用屏幕 provider 当前纹理', async () => {
    const fake = new FakeWebGPUDevice();
    let sentinel: WebGPUTexture | undefined;
    const screen = new FakeWebGPUScreenProvider({
      device: fake,
      width: 3,
      height: 2,
      textureFactory: () => {
        sentinel ??= fake.createTexture({ label: 'screen-capture' });
        return sentinel;
      },
    });
    const gpu = new WebGPUDevice(fake, { screen });
    const pixels = makePixels(3, 2, 101);
    fake.setMapData(packWithRowPadding(3, 2, pixels, 0xee).mapped);

    const png = await captureScreenshotAsync(gpu);
    const decoded = decodePngRgba8(png);
    expect(decoded.width).toBe(3);
    expect(decoded.height).toBe(2);
    expect(decoded.data).toEqual(pixels);
    expect(screen.calls).toHaveLength(1);
    expect(fake.copyTextureCalls[0]?.source.texture).toBe(sentinel);
  });

  test("jpeg / 未知格式在读取像素前拒绝（格式校验由 API 层负责）", async () => {
    const { fake, gpu } = setup();
    const target = createRgba8Target(gpu, 4, 2);

    const jpegError = await expectRejected(
      captureScreenshotAsync(gpu, { target: target.id, format: 'jpeg' }),
      'CAPABILITY_UNAVAILABLE',
    );
    expect(jpegError.hint).toContain('png');

    const unknownError = await expectRejected(
      captureScreenshotAsync(gpu, {
        target: target.id,
        format: 'webp' as never,
      }),
      'INVALID_ARGUMENT',
    );
    expect(unknownError.hint).toBeTruthy();
    expect(fake.createdOf('buffer')).toHaveLength(0);
    expect(fake.copyTextureCalls).toHaveLength(0);
  });
});
