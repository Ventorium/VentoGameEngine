/**
 * ADR-0025 — 异步像素回读 API 契约测试（`readPixelsAsync` / `captureScreenshotAsync`）。
 *
 * 覆盖：
 * - Null：`readPixelsAsync` / `captureScreenshotAsync` 一律 reject CAPABILITY_UNAVAILABLE
 *   （合法/非法目标与区域一致，不验证区域、不返回空图）；同步 `readPixels` /
 *   `captureScreenshot` 语义不变；
 * - WebGL2（fake GL）：屏幕/离屏目标与同步 `readPixels` 逐字节一致（默认区域、指定区域、
 *   不同目标尺寸、行翻转），Promise / Uint8Array 返回形态；
 * - WebGL2 错误一律 rejected Promise（不在调用表达式同步抛），hint / details 与同步一致：
 *   非法区域 INVALID_ARGUMENT、未知/外来/已销毁目标 NOT_FOUND、非 RGBA8
 *   CAPABILITY_UNAVAILABLE、打开帧 INVALID_STATE、context lost INVALID_STATE；同步
 *   `readPixels` 仍同步 throw；
 * - 帧状态不变、不触发额外 GL 调用、并发多次调用互不覆盖；
 * - `captureScreenshotAsync`：默认屏幕 + PNG，与同步 `captureScreenshot` 字节完全一致；
 *   PNG 结构 / IHDR / CRC / zlib 内容校验；指定离屏目标；格式校验顺序（jpeg / 未知格式
 *   不触碰设备或 GL）；错误原样传播；Null 设备 CAPABILITY_UNAVAILABLE；
 * - 接口实现齐备（Null / WebGL2 均暴露 `readPixelsAsync`）。
 */

import { describe, expect, test } from 'bun:test';
import { inflateSync } from 'node:zlib';

import { EngineError } from '../packages/core/src/index';
import {
  captureScreenshot,
  captureScreenshotAsync,
  encodePngRgba8,
  EXT_COLOR_BUFFER_FLOAT,
  FRAMEBUFFER,
  NullGraphicsDevice,
  RGBA,
  UNSIGNED_BYTE,
  WEBGL2_L0_IMPLEMENTED_CAPABILITIES,
  WebGL2GraphicsDevice,
  type GraphicsDevice,
  type ReadPixelsOptions,
  type ReadPixelsResult,
  type RenderTarget,
  type RenderTargetId,
} from '../packages/graphics/src/index';
import {
  FakeWebGL2Context,
  type FakeGLCall,
  type FakeReadPixelsHandler,
} from './fixtures/webgl2-fake-context';

// ── 通用断言辅助 ─────────────────────────────────────────────

function expectSyncEngineError(fn: () => unknown, code: EngineError['code']): EngineError {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(EngineError);
  const engineError = caught as EngineError;
  expect(engineError.code).toBe(code);
  expect(engineError.hint).toBeTruthy();
  return engineError;
}

/** 调用异步 API 并断言调用表达式本身不同步抛错、返回 Promise；返回该 Promise。 */
function callAsync<T>(call: () => Promise<T>): Promise<T> {
  let promise: Promise<T>;
  try {
    promise = call();
  } catch (error) {
    throw new Error(`expected Promise rejection, but call threw synchronously: ${String(error)}`);
  }
  expect(promise).toBeInstanceOf(Promise);
  return promise;
}

async function expectAsyncEngineError(
  call: () => Promise<unknown>,
  code: EngineError['code'],
): Promise<EngineError> {
  const promise = callAsync(call);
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

function expectSameEngineError(actual: EngineError, expected: EngineError): void {
  expect(actual.code).toBe(expected.code);
  expect(actual.message).toBe(expected.message);
  expect(actual.hint).toBe(expected.hint);
  expect(actual.details).toEqual(expected.details);
}

function expectSameResult(actual: ReadPixelsResult, expected: ReadPixelsResult): void {
  expect(actual.width).toBe(expected.width);
  expect(actual.height).toBe(expected.height);
  expect(actual.data).toBeInstanceOf(Uint8Array);
  expect(actual.data.length).toBe(expected.data.length);
  expect(Array.from(actual.data)).toEqual(Array.from(expected.data));
}

// ── fake GL 辅助 ─────────────────────────────────────────────

function callsOf(gl: FakeWebGL2Context, method: string): readonly FakeGLCall[] {
  return gl.calls.filter((call) => call.method === method);
}

function readPixelsCall(gl: FakeWebGL2Context): FakeGLCall {
  const calls = callsOf(gl, 'readPixels');
  expect(calls).toHaveLength(1);
  const call = calls[0];
  if (call === undefined) throw new Error('missing readPixels call');
  return call;
}

/** 按 GL 行序（第 0 行 = 最底行）填充像素 `[glRow * 16 + col, glRow, col, 128 + glRow]`。 */
function fillByGlRow(width: number, height: number): FakeReadPixelsHandler {
  return (_glX, _glY, callWidth, callHeight, format, type, pixels) => {
    expect(callWidth).toBe(width);
    expect(callHeight).toBe(height);
    expect(format).toBe(RGBA);
    expect(type).toBe(UNSIGNED_BYTE);
    const bytes = new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength);
    expect(bytes.length).toBe(width * height * 4);
    for (let row = 0; row < callHeight; row += 1) {
      for (let col = 0; col < callWidth; col += 1) {
        const offset = (row * callWidth + col) * 4;
        bytes[offset] = row * 16 + col;
        bytes[offset + 1] = row;
        bytes[offset + 2] = col;
        bytes[offset + 3] = 128 + row;
      }
    }
  };
}

/** 像素内容依赖 GL 坐标 / 尺寸，确保不同区域与并发调用的结果可区分。 */
function fillByGlCoords(): FakeReadPixelsHandler {
  return (glX, glY, width, height, format, type, pixels) => {
    expect(format).toBe(RGBA);
    expect(type).toBe(UNSIGNED_BYTE);
    const bytes = new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength);
    expect(bytes.length).toBe(width * height * 4);
    for (let row = 0; row < height; row += 1) {
      for (let col = 0; col < width; col += 1) {
        const offset = (row * width + col) * 4;
        bytes[offset] = (glX + col * 7 + row * 13) & 0xff;
        bytes[offset + 1] = (glY + row * 17 + col) & 0xff;
        bytes[offset + 2] = (width * 3 + height * 5 + col) & 0xff;
        bytes[offset + 3] = (200 + row + col) & 0xff;
      }
    }
  };
}

// ── PNG 独立解析辅助（测试侧实现） ────────────────────────────

const PNG_SIGNATURE: number[] = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] as number) * 0x1000000 +
      ((bytes[offset + 1] as number) << 16) +
      ((bytes[offset + 2] as number) << 8) +
      (bytes[offset + 3] as number)) >>>
    0
  );
}

function computeCrc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let index = 0; index < bytes.length; index += 1) {
    crc ^= bytes[index] as number;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 1) !== 0 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

interface DecodedPng {
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8Array;
  readonly chunkTypes: readonly string[];
}

function decodePngRgba8(png: Uint8Array): DecodedPng {
  expect(png.length).toBeGreaterThan(8);
  expect(Array.from(png.subarray(0, 8))).toEqual(PNG_SIGNATURE);
  const chunkTypes: string[] = [];
  const idatParts: Uint8Array[] = [];
  let offset = 8;
  let width = 0;
  let height = 0;
  let ihdrSeen = false;
  while (offset < png.length) {
    const length = readUint32BE(png, offset);
    const type = String.fromCharCode(
      png[offset + 4] as number,
      png[offset + 5] as number,
      png[offset + 6] as number,
      png[offset + 7] as number,
    );
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    const data = png.subarray(dataStart, dataEnd);
    const crcOffset = dataEnd;
    const storedCrc = readUint32BE(png, crcOffset);
    expect(storedCrc).toBe(computeCrc32(png.subarray(offset + 4, dataEnd)));
    chunkTypes.push(type);
    if (type === 'IHDR') {
      ihdrSeen = true;
      expect(length).toBe(13);
      width = readUint32BE(data, 0);
      height = readUint32BE(data, 4);
      // bit depth 8、color type 6 (RGBA)、compression 0、filter 0、interlace 0。
      expect(Array.from(data.subarray(8))).toEqual([8, 6, 0, 0, 0]);
    } else if (type === 'IDAT') {
      idatParts.push(data);
    } else if (type === 'IEND') {
      expect(length).toBe(0);
    }
    offset = crcOffset + 4;
  }
  expect(offset).toBe(png.length);
  expect(ihdrSeen).toBe(true);
  expect(chunkTypes).toEqual(['IHDR', 'IDAT', 'IEND']);

  let idatLength = 0;
  for (const part of idatParts) idatLength += part.length;
  const idat = new Uint8Array(idatLength);
  let cursor = 0;
  for (const part of idatParts) {
    idat.set(part, cursor);
    cursor += part.length;
  }
  const inflated = inflateSync(Buffer.from(idat));
  const raw = new Uint8Array(inflated.buffer, inflated.byteOffset, inflated.byteLength);
  const rowBytes = width * 4;
  expect(raw.length).toBe((rowBytes + 1) * height);
  const rgba = new Uint8Array(rowBytes * height);
  for (let row = 0; row < height; row += 1) {
    const rawOffset = row * (rowBytes + 1);
    expect(raw[rawOffset]).toBe(0); // filter byte 0 (None)
    rgba.set(raw.subarray(rawOffset + 1, rawOffset + 1 + rowBytes), row * rowBytes);
  }
  return { width, height, rgba, chunkTypes };
}

// ── Null 后端 ────────────────────────────────────────────────

describe('Null 后端 readPixelsAsync / captureScreenshotAsync', () => {
  test('readPixelsAsync 一律 reject CAPABILITY_UNAVAILABLE：合法/非法目标与区域同一错误，不返回空图', async () => {
    const device = new NullGraphicsDevice();
    const screen = device.getScreenRenderTarget();
    const lostEvents: unknown[] = [];
    device.events.on('GRAPHICS_CONTEXT_LOST', (event) => lostEvents.push(event));

    const legalError = await expectAsyncEngineError(
      () => device.readPixelsAsync(screen.id),
      'CAPABILITY_UNAVAILABLE',
    );
    expect(legalError.details?.backend).toBe('null');
    expect(legalError.details?.operation).toBe('readPixelsAsync');
    expect(legalError.hint).toContain('Headless');
    expect(legalError.hint).toContain('readPixelsAsync');

    // 非法目标 / 非法区域也直接是 CAPABILITY_UNAVAILABLE（Null 不验证区域）。
    const invalidError = await expectAsyncEngineError(
      () =>
        device.readPixelsAsync(123_456 as RenderTargetId, {
          x: -1,
          y: 0.5,
          width: 0,
          height: -3,
        }),
      'CAPABILITY_UNAVAILABLE',
    );
    expectSameEngineError(invalidError, legalError);

    // 帧打开期间同样一律 CAPABILITY_UNAVAILABLE（不改变帧状态）。
    const frame = device.beginFrame();
    const openFrameError = await expectAsyncEngineError(
      () => device.readPixelsAsync(screen.id),
      'CAPABILITY_UNAVAILABLE',
    );
    expectSameEngineError(openFrameError, legalError);
    device.abortFrame(frame);

    // 同步 readPixels 保持不变。
    const syncError = expectSyncEngineError(
      () => device.readPixels(screen.id),
      'CAPABILITY_UNAVAILABLE',
    );
    expect(syncError.details?.operation).toBe('readPixels');
    expect(syncError.hint).toContain('Headless');
    expect(syncError.hint).toContain('readPixels');
    expect(lostEvents).toHaveLength(0);
  });

  test('captureScreenshotAsync reject CAPABILITY_UNAVAILABLE，不返回空图；同步 captureScreenshot 不变', async () => {
    const device = new NullGraphicsDevice();

    const defaultError = await expectAsyncEngineError(
      () => captureScreenshotAsync(device),
      'CAPABILITY_UNAVAILABLE',
    );
    expect(defaultError.details?.operation).toBe('readPixelsAsync');
    expect(defaultError.hint).toContain('readPixelsAsync');

    const targetError = await expectAsyncEngineError(
      () => captureScreenshotAsync(device, { target: 123 as RenderTargetId }),
      'CAPABILITY_UNAVAILABLE',
    );
    expectSameEngineError(targetError, defaultError);

    const syncError = expectSyncEngineError(
      () => captureScreenshot(device),
      'CAPABILITY_UNAVAILABLE',
    );
    expect(syncError.details?.operation).toBe('readPixels');
  });
});

// ── WebGL2 readPixelsAsync：结果一致性 ───────────────────────

describe('WebGL2 readPixelsAsync — 与同步 readPixels 结果一致', () => {
  test('屏幕目标默认区域：Promise / Uint8Array、GL 调用序列与同步一致，返回字节完全相同', async () => {
    const gl = new FakeWebGL2Context({ drawingBufferWidth: 4, drawingBufferHeight: 3 });
    const device = new WebGL2GraphicsDevice(gl);
    const screen = device.getScreenRenderTarget();
    gl.setReadPixelsHandler(fillByGlCoords());

    gl.clearCalls();
    const syncResult = device.readPixels(screen.id);
    const syncMethods = gl.calls.map((call) => call.method);
    const syncCallArgs = readPixelsCall(gl).args.slice(0, 6);
    expect(syncCallArgs).toEqual([0, 0, 4, 3, RGBA, UNSIGNED_BYTE]);

    gl.clearCalls();
    const promise = callAsync(() => device.readPixelsAsync(screen.id));
    const asyncResult = await promise;
    const asyncMethods = gl.calls.map((call) => call.method);
    const asyncCallArgs = readPixelsCall(gl).args.slice(0, 6);

    expect(asyncResult).toBeInstanceOf(Object);
    expect(asyncResult.data).toBeInstanceOf(Uint8Array);
    expectSameResult(asyncResult, syncResult);
    expect(asyncResult.data).not.toBe(syncResult.data);
    expect(asyncMethods).toEqual(syncMethods);
    expect(asyncCallArgs).toEqual(syncCallArgs);
    expect(callsOf(gl, 'getError')).toHaveLength(0);
  });

  test('离屏目标 + 指定区域：行翻转与同步一致（GL 左下坐标换算不变）', async () => {
    const gl = new FakeWebGL2Context({ drawingBufferWidth: 8, drawingBufferHeight: 8 });
    const device = new WebGL2GraphicsDevice(gl);
    const target = device.createRenderTarget({ width: 5, height: 4, colorFormat: 'RGBA8' });
    gl.setReadPixelsHandler(fillByGlRow(3, 2));

    const syncResult = device.readPixels(target.id, { x: 1, y: 1, width: 3, height: 2 });
    expect(Array.from(syncResult.data)).toEqual([
      16, 1, 0, 129, 17, 1, 1, 129, 18, 1, 2, 129,
      0, 0, 0, 128, 1, 0, 1, 128, 2, 0, 2, 128,
    ]);

    gl.clearCalls();
    const asyncResult = await device.readPixelsAsync(target.id, {
      x: 1,
      y: 1,
      width: 3,
      height: 2,
    });
    expectSameResult(asyncResult, syncResult);
    expect(Array.from(asyncResult.data)).toEqual([
      16, 1, 0, 129, 17, 1, 1, 129, 18, 1, 2, 129,
      0, 0, 0, 128, 1, 0, 1, 128, 2, 0, 2, 128,
    ]);
    // targetHeight(4) - y(1) - height(2) = 1
    expect(readPixelsCall(gl).args.slice(0, 6)).toEqual([1, 1, 3, 2, RGBA, UNSIGNED_BYTE]);

    const bindCalls = callsOf(gl, 'bindFramebuffer');
    expect(bindCalls).toHaveLength(1);
    expect((bindCalls[0]?.args as readonly unknown[] | undefined)?.[0]).toBe(FRAMEBUFFER);
    expect((bindCalls[0]?.args as readonly unknown[] | undefined)?.[1]).not.toBeNull();
  });

  test('屏幕 / 离屏、不同目标尺寸、默认 / 部分 / 显式区域矩阵：结果与 GL 参数逐项一致', async () => {
    const gl = new FakeWebGL2Context({ drawingBufferWidth: 4, drawingBufferHeight: 3 });
    const device = new WebGL2GraphicsDevice(gl);
    const screen = device.getScreenRenderTarget();
    const offscreen = device.createRenderTarget({ width: 5, height: 4, colorFormat: 'RGBA8' });
    gl.setReadPixelsHandler(fillByGlCoords());

    const cases: readonly {
      readonly label: string;
      readonly targetId: RenderTargetId;
      readonly options?: ReadPixelsOptions;
      readonly expectedGl: readonly [number, number, number, number];
      readonly expectedSize: readonly [number, number];
    }[] = [
      {
        label: '屏幕默认',
        targetId: screen.id,
        expectedGl: [0, 0, 4, 3],
        expectedSize: [4, 3],
      },
      {
        label: '离屏默认（不同尺寸）',
        targetId: offscreen.id,
        expectedGl: [0, 0, 5, 4],
        expectedSize: [5, 4],
      },
      {
        label: '离屏显式区域',
        targetId: offscreen.id,
        options: { x: 1, y: 1, width: 3, height: 2 },
        // targetHeight(4) - y(1) - height(2) = 1
        expectedGl: [1, 1, 3, 2],
        expectedSize: [3, 2],
      },
      {
        label: '离屏缺省宽高',
        targetId: offscreen.id,
        options: { x: 2, y: 1 },
        // width = 5 - 2 = 3, height = 4 - 1 = 3, GL y = 4 - 1 - 3 = 0
        expectedGl: [2, 0, 3, 3],
        expectedSize: [3, 3],
      },
      {
        label: '屏幕部分区域',
        targetId: screen.id,
        options: { x: 1, y: 0, width: 2, height: 3 },
        expectedGl: [1, 0, 2, 3],
        expectedSize: [2, 3],
      },
    ];

    for (const entry of cases) {
      gl.clearCalls();
      const syncResult =
        entry.options === undefined
          ? device.readPixels(entry.targetId)
          : device.readPixels(entry.targetId, entry.options);
      expect(syncResult.width, entry.label).toBe(entry.expectedSize[0]);
      expect(syncResult.height, entry.label).toBe(entry.expectedSize[1]);
      expect(readPixelsCall(gl).args.slice(0, 6), entry.label).toEqual([
        ...entry.expectedGl,
        RGBA,
        UNSIGNED_BYTE,
      ]);
      const syncMethods = gl.calls.map((call) => call.method);

      gl.clearCalls();
      const promise =
        entry.options === undefined
          ? device.readPixelsAsync(entry.targetId)
          : device.readPixelsAsync(entry.targetId, entry.options);
      expect(promise, entry.label).toBeInstanceOf(Promise);
      const asyncResult = await promise;

      expect(asyncResult.width, entry.label).toBe(entry.expectedSize[0]);
      expect(asyncResult.height, entry.label).toBe(entry.expectedSize[1]);
      expectSameResult(asyncResult, syncResult);
      expect(gl.calls.map((call) => call.method), entry.label).toEqual(syncMethods);
      expect(readPixelsCall(gl).args.slice(0, 6), entry.label).toEqual([
        ...entry.expectedGl,
        RGBA,
        UNSIGNED_BYTE,
      ]);
    }
  });

  test('屏幕目标尺寸实时跟随 drawingBuffer（异步路径不缓存旧尺寸）', async () => {
    const gl = new FakeWebGL2Context({ drawingBufferWidth: 4, drawingBufferHeight: 3 });
    const device = new WebGL2GraphicsDevice(gl);
    const screen = device.getScreenRenderTarget();
    gl.setDrawingBufferSize(2, 2);
    gl.clearCalls();

    const result = await device.readPixelsAsync(screen.id);
    expect(result.width).toBe(2);
    expect(result.height).toBe(2);
    expect(readPixelsCall(gl).args.slice(0, 6)).toEqual([0, 0, 2, 2, RGBA, UNSIGNED_BYTE]);
  });
});

// ── WebGL2 readPixelsAsync：错误语义 ────────────────────────

describe('WebGL2 readPixelsAsync — 错误一律 rejected Promise 且与同步语义一致', () => {
  test('非法参数：调用表达式不同步抛，返回 rejected Promise(INVALID_ARGUMENT)；同步仍同步 throw', async () => {
    const gl = new FakeWebGL2Context({ drawingBufferWidth: 8, drawingBufferHeight: 8 });
    const device = new WebGL2GraphicsDevice(gl);
    const target = device.createRenderTarget({ width: 4, height: 3, colorFormat: 'RGBA8' });

    let promise: Promise<ReadPixelsResult> | null = null;
    expect(() => {
      promise = device.readPixelsAsync(target.id, { width: 0 });
    }).not.toThrow();
    if (promise === null) throw new Error('readPixelsAsync did not return a Promise');
    let caught: unknown;
    try {
      await promise;
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(EngineError);
    expect((caught as EngineError).code).toBe('INVALID_ARGUMENT');

    gl.clearCalls();
    const syncError = expectSyncEngineError(
      () => device.readPixels(target.id, { width: 0 }),
      'INVALID_ARGUMENT',
    );
    gl.clearCalls();
    const asyncError = await expectAsyncEngineError(
      () => device.readPixelsAsync(target.id, { width: 0 }),
      'INVALID_ARGUMENT',
    );
    expectSameEngineError(asyncError, syncError);
    expect(callsOf(gl, 'readPixels')).toHaveLength(0);
  });

  const INVALID_CASES: readonly {
    readonly label: string;
    readonly options: Record<string, unknown>;
  }[] = [
    { label: 'x 为负', options: { x: -1 } },
    { label: 'y 为负', options: { y: -1 } },
    { label: 'x 为小数', options: { x: 0.5 } },
    { label: 'y 为小数', options: { y: 1.2 } },
    { label: 'width 为 0', options: { width: 0 } },
    { label: 'height 为 0', options: { height: 0 } },
    { label: 'width 为负', options: { width: -2 } },
    { label: 'height 为负', options: { height: -1 } },
    { label: 'width 为小数', options: { width: 1.5 } },
    { label: 'height 为小数', options: { height: 2.5 } },
    { label: 'x + width 越界', options: { x: 3, width: 2 } },
    { label: 'y + height 越界', options: { y: 2, height: 2 } },
    { label: 'x == target.width 且 width 缺省为 0', options: { x: 4 } },
    { label: 'x > target.width 且 width 缺省为负', options: { x: 5 } },
    { label: 'y == target.height 且 height 缺省为 0', options: { y: 3 } },
    { label: 'width 为 NaN', options: { width: Number.NaN } },
    { label: 'height 为 Infinity', options: { height: Number.POSITIVE_INFINITY } },
    { label: 'x 超过安全整数', options: { x: Number.MAX_SAFE_INTEGER + 1 } },
  ];

  test('负数 / 小数 / 0 / 越界 / 非安全整数均 reject INVALID_ARGUMENT，hint/details 与同步一致，不调用 GL', async () => {
    const gl = new FakeWebGL2Context({ drawingBufferWidth: 8, drawingBufferHeight: 8 });
    const device = new WebGL2GraphicsDevice(gl);
    const target = device.createRenderTarget({ width: 4, height: 3, colorFormat: 'RGBA8' });

    for (const entry of INVALID_CASES) {
      gl.clearCalls();
      const syncError = expectSyncEngineError(
        () => device.readPixels(target.id, entry.options as never),
        'INVALID_ARGUMENT',
      );
      expect(callsOf(gl, 'readPixels'), entry.label).toHaveLength(0);
      expect(callsOf(gl, 'bindFramebuffer'), entry.label).toHaveLength(0);

      gl.clearCalls();
      const asyncError = await expectAsyncEngineError(
        () => device.readPixelsAsync(target.id, entry.options as never),
        'INVALID_ARGUMENT',
      );
      expect(callsOf(gl, 'readPixels'), entry.label).toHaveLength(0);
      expect(callsOf(gl, 'bindFramebuffer'), entry.label).toHaveLength(0);
      expectSameEngineError(asyncError, syncError);
    }
  });

  test('未知 id / 外来目标 / 已销毁目标 reject NOT_FOUND，hint/details 与同步一致，不调用 GL', async () => {
    const glA = new FakeWebGL2Context({ drawingBufferWidth: 4, drawingBufferHeight: 4 });
    const glB = new FakeWebGL2Context({ drawingBufferWidth: 4, drawingBufferHeight: 4 });
    const deviceA = new WebGL2GraphicsDevice(glA);
    const deviceB = new WebGL2GraphicsDevice(glB);
    const targetB: RenderTarget = deviceB.createRenderTarget({
      width: 4,
      height: 4,
      colorFormat: 'RGBA8',
    });
    const destroyed = deviceA.createRenderTarget({ width: 4, height: 4, colorFormat: 'RGBA8' });
    destroyed.destroy();

    const cases: readonly { readonly label: string; readonly target: RenderTargetId }[] = [
      { label: '未知 id', target: 999_999 as RenderTargetId },
      { label: '外来目标', target: targetB.id },
      { label: '已销毁目标', target: destroyed.id },
    ];
    for (const entry of cases) {
      glA.clearCalls();
      const syncError = expectSyncEngineError(
        () => deviceA.readPixels(entry.target),
        'NOT_FOUND',
      );
      expect(callsOf(glA, 'readPixels'), entry.label).toHaveLength(0);
      expect(callsOf(glA, 'bindFramebuffer'), entry.label).toHaveLength(0);

      glA.clearCalls();
      const asyncError = await expectAsyncEngineError(
        () => deviceA.readPixelsAsync(entry.target),
        'NOT_FOUND',
      );
      expect(callsOf(glA, 'readPixels'), entry.label).toHaveLength(0);
      expect(callsOf(glA, 'bindFramebuffer'), entry.label).toHaveLength(0);
      expectSameEngineError(asyncError, syncError);
    }
  });

  test('R8 / RG8 / RGBA16F 目标 reject CAPABILITY_UNAVAILABLE（details.format），与同步一致，不调用 GL', async () => {
    const gl = new FakeWebGL2Context({ drawingBufferWidth: 4, drawingBufferHeight: 4 });
    const device = new WebGL2GraphicsDevice(gl);

    for (const format of ['R8', 'RG8'] as const) {
      const target = device.createRenderTarget({ width: 4, height: 4, colorFormat: format });
      gl.clearCalls();
      const syncError = expectSyncEngineError(
        () => device.readPixels(target.id),
        'CAPABILITY_UNAVAILABLE',
      );
      gl.clearCalls();
      const asyncError = await expectAsyncEngineError(
        () => device.readPixelsAsync(target.id),
        'CAPABILITY_UNAVAILABLE',
      );
      expect(asyncError.details?.format).toBe(format);
      expect(asyncError.hint).toContain('RGBA8');
      expect(callsOf(gl, 'readPixels')).toHaveLength(0);
      expect(callsOf(gl, 'bindFramebuffer')).toHaveLength(0);
      expectSameEngineError(asyncError, syncError);
    }

    const glFloat = new FakeWebGL2Context({
      drawingBufferWidth: 4,
      drawingBufferHeight: 4,
      extensions: [EXT_COLOR_BUFFER_FLOAT],
    });
    const floatDevice = new WebGL2GraphicsDevice(glFloat, {
      implementedCapabilities: {
        ...WEBGL2_L0_IMPLEMENTED_CAPABILITIES,
        floatRenderTarget: true,
      },
    });
    expect(floatDevice.caps.floatRenderTarget).toBe(true);
    const floatTarget = floatDevice.createRenderTarget({
      width: 4,
      height: 4,
      colorFormat: 'RGBA16F',
    });
    glFloat.clearCalls();
    const syncFloatError = expectSyncEngineError(
      () => floatDevice.readPixels(floatTarget.id),
      'CAPABILITY_UNAVAILABLE',
    );
    glFloat.clearCalls();
    const asyncFloatError = await expectAsyncEngineError(
      () => floatDevice.readPixelsAsync(floatTarget.id),
      'CAPABILITY_UNAVAILABLE',
    );
    expect(asyncFloatError.details?.format).toBe('RGBA16F');
    expect(asyncFloatError.hint).toContain('RGBA8');
    expect(callsOf(glFloat, 'readPixels')).toHaveLength(0);
    expect(callsOf(glFloat, 'bindFramebuffer')).toHaveLength(0);
    expectSameEngineError(asyncFloatError, syncFloatError);
  });

  test('帧打开期间 reject INVALID_STATE（同步仍 throw），失败不破坏帧状态且不调用 GL readPixels', async () => {
    const gl = new FakeWebGL2Context({ drawingBufferWidth: 4, drawingBufferHeight: 4 });
    const device = new WebGL2GraphicsDevice(gl);
    const screen = device.getScreenRenderTarget();

    const frame = device.beginFrame();
    gl.clearCalls();
    const syncError = expectSyncEngineError(() => device.readPixels(screen.id), 'INVALID_STATE');
    expect(callsOf(gl, 'readPixels')).toHaveLength(0);
    expect(callsOf(gl, 'bindFramebuffer')).toHaveLength(0);

    gl.clearCalls();
    const asyncError = await expectAsyncEngineError(
      () => device.readPixelsAsync(screen.id),
      'INVALID_STATE',
    );
    expectSameEngineError(asyncError, syncError);
    expect(callsOf(gl, 'readPixels')).toHaveLength(0);
    expect(callsOf(gl, 'bindFramebuffer')).toHaveLength(0);

    // 帧仍处于打开状态，可继续 beginPass / endPass / submit。
    expectSyncEngineError(() => device.beginFrame(), 'INVALID_STATE');
    frame.beginPass({ targets: [screen.id] });
    gl.clearCalls();
    const duringPass = await expectAsyncEngineError(
      () => device.readPixelsAsync(screen.id, { x: 0, y: 0, width: 1, height: 1 }),
      'INVALID_STATE',
    );
    expectSameEngineError(duringPass, syncError);
    expect(callsOf(gl, 'readPixels')).toHaveLength(0);
    frame.endPass();
    device.submit(frame);
    device.present();
  });

  test('context 丢失：reject INVALID_STATE 且不调用 GL；同步 still throw，事件只发一次且不原地恢复', async () => {
    const gl = new FakeWebGL2Context({ drawingBufferWidth: 4, drawingBufferHeight: 4 });
    const device = new WebGL2GraphicsDevice(gl);
    const screen = device.getScreenRenderTarget();
    const events: string[] = [];
    device.events.on('GRAPHICS_CONTEXT_LOST', (event) => {
      events.push(event.backend);
    });

    gl.setContextLost(true);
    gl.clearCalls();
    const asyncError = await expectAsyncEngineError(
      () => device.readPixelsAsync(screen.id),
      'INVALID_STATE',
    );
    expect(callsOf(gl, 'readPixels')).toHaveLength(0);
    expect(callsOf(gl, 'bindFramebuffer')).toHaveLength(0);
    expect(events).toEqual(['webgl2']);

    // 同步 readPixels 仍同步抛同一错误；不重复发事件、不调用 GL。
    const syncError = expectSyncEngineError(() => device.readPixels(screen.id), 'INVALID_STATE');
    expectSameEngineError(asyncError, syncError);
    expect(events).toEqual(['webgl2']);

    gl.clearCalls();
    const again = await expectAsyncEngineError(
      () => device.readPixelsAsync(screen.id),
      'INVALID_STATE',
    );
    expectSameEngineError(again, syncError);
    expect(callsOf(gl, 'readPixels')).toHaveLength(0);
    expect(events).toHaveLength(1);

    // isContextLost 恢复 false 也不原地恢复。
    gl.setContextLost(false);
    gl.clearCalls();
    const afterRestore = await expectAsyncEngineError(
      () => device.readPixelsAsync(screen.id),
      'INVALID_STATE',
    );
    expectSameEngineError(afterRestore, syncError);
    expect(callsOf(gl, 'readPixels')).toHaveLength(0);
    expect(events).toHaveLength(1);
  });
});

// ── WebGL2 readPixelsAsync：帧状态与并发 ─────────────────────

describe('WebGL2 readPixelsAsync — 不改变帧状态机 / 并发隔离', () => {
  test('调用不改变设备状态：帧前可读、失败后仍可正常开帧、submit 后 present 前可读且不消耗 pending', async () => {
    const gl = new FakeWebGL2Context({ drawingBufferWidth: 3, drawingBufferHeight: 2 });
    gl.setReadPixelsHandler(fillByGlCoords());
    const device = new WebGL2GraphicsDevice(gl);
    const screen = device.getScreenRenderTarget();

    // 帧前读回。
    gl.clearCalls();
    const beforeFrame = await device.readPixelsAsync(screen.id);
    expect(beforeFrame.width).toBe(3);
    expect(beforeFrame.height).toBe(2);
    expect(readPixelsCall(gl).args.slice(0, 6)).toEqual([0, 0, 3, 2, RGBA, UNSIGNED_BYTE]);

    // 读回后仍可正常开始帧（未改变帧状态机）。
    const frame = device.beginFrame();
    const failed = await expectAsyncEngineError(
      () => device.readPixelsAsync(screen.id),
      'INVALID_STATE',
    );
    expect(failed.hint).toBeTruthy();
    frame.beginPass({ targets: [screen.id] });
    frame.endPass();
    device.submit(frame);

    // submit 后 present 前允许读回，且不消耗待 present 状态。
    gl.clearCalls();
    const pending = await device.readPixelsAsync(screen.id);
    expect(pending.width).toBe(3);
    expect(pending.height).toBe(2);
    expect(readPixelsCall(gl).args.slice(0, 6)).toEqual([0, 0, 3, 2, RGBA, UNSIGNED_BYTE]);
    expectSyncEngineError(() => device.beginFrame(), 'INVALID_STATE');
    device.present();

    // present 后可读回，且仍可开始下一帧。
    gl.clearCalls();
    const afterPresent = await device.readPixelsAsync(screen.id);
    expectSameResult(afterPresent, pending);
    expect(readPixelsCall(gl).args.slice(0, 6)).toEqual([0, 0, 3, 2, RGBA, UNSIGNED_BYTE]);
    const next = device.beginFrame();
    device.abortFrame(next);
  });

  test('Promise.all 并发多次 readPixelsAsync：各自结果正确、缓冲互不覆盖', async () => {
    const gl = new FakeWebGL2Context({ drawingBufferWidth: 8, drawingBufferHeight: 6 });
    gl.setReadPixelsHandler(fillByGlCoords());
    const device = new WebGL2GraphicsDevice(gl);
    const screen = device.getScreenRenderTarget();
    const offscreen = device.createRenderTarget({ width: 5, height: 4, colorFormat: 'RGBA8' });

    const requests: readonly {
      readonly target: RenderTargetId;
      readonly options?: ReadPixelsOptions;
    }[] = [
      { target: screen.id },
      { target: offscreen.id, options: { x: 1, y: 1, width: 3, height: 2 } },
      { target: screen.id, options: { x: 2, y: 1, width: 4, height: 3 } },
      { target: offscreen.id, options: { width: 2, height: 1 } },
    ];

    const expected = requests.map((request) =>
      request.options === undefined
        ? device.readPixels(request.target)
        : device.readPixels(request.target, request.options),
    );

    gl.clearCalls();
    const promises = requests.map((request) =>
      request.options === undefined
        ? device.readPixelsAsync(request.target)
        : device.readPixelsAsync(request.target, request.options),
    );
    for (const promise of promises) expect(promise).toBeInstanceOf(Promise);
    const results = await Promise.all(promises);

    expect(callsOf(gl, 'readPixels')).toHaveLength(requests.length);
    for (let index = 0; index < results.length; index += 1) {
      const actual = results[index];
      const baseline = expected[index];
      if (actual === undefined || baseline === undefined) throw new Error('missing result');
      expectSameResult(actual, baseline);
    }

    // 每个结果持有独立 Uint8Array，修改一个不影响其他结果。
    const bufferSet = new Set(results.map((result) => result.data));
    expect(bufferSet.size).toBe(results.length);
    const snapshots = results.map((result) => Array.from(result.data));
    results[0]?.data.fill(0);
    for (let index = 1; index < results.length; index += 1) {
      const result = results[index];
      if (result === undefined) throw new Error('missing result');
      expect(Array.from(result.data)).toEqual(snapshots[index] ?? []);
    }
  });
});

// ── captureScreenshotAsync：fake device 校验与错误传播 ───────

interface FakeDeviceCalls {
  getScreenTarget: number;
  readonly readPixels: { readonly target: RenderTargetId; readonly options: unknown }[];
  readonly readPixelsAsync: { readonly target: RenderTargetId; readonly options: unknown }[];
}

interface FakeDeviceConfig {
  readonly result?: ReadPixelsResult;
  readonly syncError?: EngineError;
  readonly asyncError?: EngineError;
  readonly screenError?: EngineError;
}

const DEFAULT_RESULT: ReadPixelsResult = {
  width: 2,
  height: 1,
  data: new Uint8Array([10, 20, 30, 255, 40, 50, 60, 128]),
};

function makeFakeDevice(config: FakeDeviceConfig = {}): {
  readonly device: GraphicsDevice;
  readonly calls: FakeDeviceCalls;
  readonly screenId: RenderTargetId;
} {
  const screenId = 4242 as RenderTargetId;
  const screen = { id: screenId } as unknown as RenderTarget;
  const result = config.result ?? DEFAULT_RESULT;
  const calls: FakeDeviceCalls = { getScreenTarget: 0, readPixels: [], readPixelsAsync: [] };
  const device = {
    getScreenRenderTarget: (): RenderTarget => {
      calls.getScreenTarget += 1;
      if (config.screenError !== undefined) throw config.screenError;
      return screen;
    },
    readPixels: (target: RenderTargetId, options?: ReadPixelsOptions): ReadPixelsResult => {
      calls.readPixels.push({ target, options });
      if (config.syncError !== undefined) throw config.syncError;
      return result;
    },
    readPixelsAsync: async (
      target: RenderTargetId,
      options?: ReadPixelsOptions,
    ): Promise<ReadPixelsResult> => {
      calls.readPixelsAsync.push({ target, options });
      if (config.asyncError !== undefined) throw config.asyncError;
      return result;
    },
  } as unknown as GraphicsDevice;
  return { device, calls, screenId };
}

describe('captureScreenshotAsync — 选项与错误传播', () => {
  test('缺省屏幕目标 + PNG：返回 Promise，与同步 captureScreenshot 字节完全一致', async () => {
    const { device, calls, screenId } = makeFakeDevice();
    const syncPng = captureScreenshot(device);
    const asyncPromise = callAsync(() => captureScreenshotAsync(device));
    expect(asyncPromise).toBeInstanceOf(Promise);
    const asyncPng = await asyncPromise;

    expect(calls.getScreenTarget).toBe(2);
    expect(calls.readPixels).toEqual([{ target: screenId, options: undefined }]);
    expect(calls.readPixelsAsync).toEqual([{ target: screenId, options: undefined }]);
    expect(asyncPng).toBeInstanceOf(Uint8Array);
    expect(asyncPng.length).toBe(syncPng.length);
    for (let index = 0; index < syncPng.length; index += 1) {
      expect(asyncPng[index]).toBe(syncPng[index]);
    }
    expect(Array.from(asyncPng)).toEqual(
      Array.from(encodePngRgba8(DEFAULT_RESULT.width, DEFAULT_RESULT.height, DEFAULT_RESULT.data)),
    );
    const decoded = decodePngRgba8(asyncPng);
    expect(decoded.width).toBe(2);
    expect(decoded.height).toBe(1);
    expect(Array.from(decoded.rgba)).toEqual(Array.from(DEFAULT_RESULT.data));
  });

  test('指定 target + format png：直接传给 readPixelsAsync，不读取屏幕目标', async () => {
    const { device, calls } = makeFakeDevice();
    const target = 77 as RenderTargetId;
    const syncPng = captureScreenshot(device, { target, format: 'png' });
    const asyncPng = await captureScreenshotAsync(device, { target, format: 'png' });
    expect(calls.getScreenTarget).toBe(0);
    expect(calls.readPixels).toEqual([{ target, options: undefined }]);
    expect(calls.readPixelsAsync).toEqual([{ target, options: undefined }]);
    expect(Array.from(asyncPng)).toEqual(Array.from(syncPng));
  });

  test('未知 option 字段按同步行为忽略', async () => {
    const { device, calls, screenId } = makeFakeDevice();
    const syncPng = captureScreenshot(device, { bogus: true } as never);
    const asyncPng = await captureScreenshotAsync(device, { bogus: true } as never);
    expect(Array.from(asyncPng)).toEqual(Array.from(syncPng));
    expect(calls.readPixels).toEqual([{ target: screenId, options: undefined }]);
    expect(calls.readPixelsAsync).toEqual([{ target: screenId, options: undefined }]);
  });

  test("format: 'jpeg' reject CAPABILITY_UNAVAILABLE，与同步错误一致，不触碰设备", async () => {
    const { device, calls } = makeFakeDevice();
    const asyncError = await expectAsyncEngineError(
      () => captureScreenshotAsync(device, { format: 'jpeg' }),
      'CAPABILITY_UNAVAILABLE',
    );
    expect(asyncError.details?.requested).toBe('jpeg');
    expect(asyncError.hint).toContain('png');
    expect(calls.getScreenTarget).toBe(0);
    expect(calls.readPixels).toHaveLength(0);
    expect(calls.readPixelsAsync).toHaveLength(0);

    const syncError = expectSyncEngineError(
      () => captureScreenshot(device, { format: 'jpeg' }),
      'CAPABILITY_UNAVAILABLE',
    );
    expectSameEngineError(asyncError, syncError);
    expect(calls.getScreenTarget).toBe(0);
    expect(calls.readPixels).toHaveLength(0);
    expect(calls.readPixelsAsync).toHaveLength(0);

    const targetError = await expectAsyncEngineError(
      () => captureScreenshotAsync(device, { target: 5 as RenderTargetId, format: 'jpeg' }),
      'CAPABILITY_UNAVAILABLE',
    );
    expectSameEngineError(targetError, syncError);
    expect(calls.readPixelsAsync).toHaveLength(0);
  });

  test('未知 format reject INVALID_ARGUMENT，与同步错误一致，不触碰设备', async () => {
    const { device, calls } = makeFakeDevice();
    const asyncError = await expectAsyncEngineError(
      () => captureScreenshotAsync(device, { format: 'webp' as never }),
      'INVALID_ARGUMENT',
    );
    expect(asyncError.details?.requested).toBe('webp');
    expect(calls.getScreenTarget).toBe(0);
    expect(calls.readPixels).toHaveLength(0);
    expect(calls.readPixelsAsync).toHaveLength(0);

    const syncError = expectSyncEngineError(
      () => captureScreenshot(device, { format: 'webp' as never }),
      'INVALID_ARGUMENT',
    );
    expectSameEngineError(asyncError, syncError);
    expect(calls.readPixelsAsync).toHaveLength(0);
  });

  test('非法 options（null）：调用不同步抛，异步 rejection 与同步抛错类型一致', async () => {
    const { device, calls } = makeFakeDevice();
    let syncError: unknown;
    try {
      captureScreenshot(device, null as never);
    } catch (error) {
      syncError = error;
    }
    expect(syncError).toBeInstanceOf(Error);

    const promise = callAsync(() => captureScreenshotAsync(device, null as never));
    let asyncError: unknown;
    try {
      await promise;
    } catch (error) {
      asyncError = error;
    }
    expect(asyncError).toBeInstanceOf(Error);
    expect((asyncError as Error).constructor).toBe((syncError as Error).constructor);
    expect(calls.getScreenTarget).toBe(0);
    expect(calls.readPixelsAsync).toHaveLength(0);
  });

  test('device.readPixelsAsync 的 EngineError 原样 reject（对象身份不变），不返回空图/降级', async () => {
    const sentinel = new EngineError('NOT_FOUND', 'sentinel readPixelsAsync failure', {
      details: { marker: 1 },
      hint: 'pass a live target owned by this device',
    });
    const { device, calls } = makeFakeDevice({ asyncError: sentinel });
    const promise = callAsync(() => captureScreenshotAsync(device));
    let caught: unknown;
    try {
      await promise;
    } catch (error) {
      caught = error;
    }
    expect(caught).toBe(sentinel);
    expect(calls.getScreenTarget).toBe(1);
    expect(calls.readPixelsAsync).toHaveLength(1);
  });

  test('getScreenRenderTarget 抛错时原样 reject / 同步抛出（对象身份不变）', async () => {
    const sentinel = new EngineError('INVALID_STATE', 'screen target unavailable', {
      hint: 'recreate the device',
    });
    const { device, calls } = makeFakeDevice({ screenError: sentinel });

    const promise = callAsync(() => captureScreenshotAsync(device));
    let caught: unknown;
    try {
      await promise;
    } catch (error) {
      caught = error;
    }
    expect(caught).toBe(sentinel);
    expect(calls.getScreenTarget).toBe(1);
    expect(calls.readPixelsAsync).toHaveLength(0);

    let syncCaught: unknown;
    try {
      captureScreenshot(device);
    } catch (error) {
      syncCaught = error;
    }
    expect(syncCaught).toBe(sentinel);
  });
});

// ── captureScreenshotAsync：WebGL2 端到端 ────────────────────

describe('captureScreenshotAsync — WebGL2 + fake GL 端到端', () => {
  test('默认屏幕目标：PNG 结构/IHDR/CRC/zlib 可解；行翻转正确；与同步 captureScreenshot 字节完全一致', async () => {
    const gl = new FakeWebGL2Context({ drawingBufferWidth: 2, drawingBufferHeight: 3 });
    gl.setReadPixelsHandler(fillByGlRow(2, 3));
    const device = new WebGL2GraphicsDevice(gl);

    gl.clearCalls();
    const syncPng = captureScreenshot(device);
    const syncMethods = gl.calls.map((call) => call.method);
    gl.clearCalls();
    const asyncPng = await captureScreenshotAsync(device);
    const asyncMethods = gl.calls.map((call) => call.method);

    expect(asyncPng).toBeInstanceOf(Uint8Array);
    expect(asyncPng.length).toBe(syncPng.length);
    for (let index = 0; index < syncPng.length; index += 1) {
      expect(asyncPng[index]).toBe(syncPng[index]);
    }
    expect(Array.from(asyncPng)).toEqual(Array.from(syncPng));
    expect(asyncMethods).toEqual(syncMethods);

    const decoded = decodePngRgba8(asyncPng);
    expect(decoded.width).toBe(2);
    expect(decoded.height).toBe(3);
    expect(decoded.chunkTypes).toEqual(['IHDR', 'IDAT', 'IEND']);
    // 结果第 0 行（最上）= GL 最后一行（glRow 2），第 1 行 = glRow 1，第 2 行 = glRow 0。
    expect(Array.from(decoded.rgba)).toEqual([
      32, 2, 0, 130, 33, 2, 1, 130,
      16, 1, 0, 129, 17, 1, 1, 129,
      0, 0, 0, 128, 1, 0, 1, 128,
    ]);
  });

  test('指定离屏目标：与同步 captureScreenshot 字节完全一致，PNG 尺寸与像素正确', async () => {
    const gl = new FakeWebGL2Context({ drawingBufferWidth: 8, drawingBufferHeight: 8 });
    const device = new WebGL2GraphicsDevice(gl);
    const target = device.createRenderTarget({ width: 4, height: 2, colorFormat: 'RGBA8' });
    gl.setReadPixelsHandler(fillByGlCoords());

    const syncPng = captureScreenshot(device, { target: target.id });
    const asyncPng = await captureScreenshotAsync(device, { target: target.id });
    expect(Array.from(asyncPng)).toEqual(Array.from(syncPng));

    const decoded = decodePngRgba8(asyncPng);
    expect(decoded.width).toBe(4);
    expect(decoded.height).toBe(2);
    const expected = device.readPixels(target.id);
    expect(Array.from(decoded.rgba)).toEqual(Array.from(expected.data));
  });

  test("format: 'jpeg' / 未知格式：reject 且不调用任何 GL（格式校验先于目标解析与读回）", async () => {
    const gl = new FakeWebGL2Context({ drawingBufferWidth: 4, drawingBufferHeight: 4 });
    const device = new WebGL2GraphicsDevice(gl);

    gl.clearCalls();
    const jpegError = await expectAsyncEngineError(
      () => captureScreenshotAsync(device, { format: 'jpeg' }),
      'CAPABILITY_UNAVAILABLE',
    );
    expect(jpegError.details?.requested).toBe('jpeg');
    expect(jpegError.hint).toContain('png');
    expect(callsOf(gl, 'readPixels')).toHaveLength(0);
    expect(gl.calls).toHaveLength(0);

    const syncJpegError = expectSyncEngineError(
      () => captureScreenshot(device, { format: 'jpeg' }),
      'CAPABILITY_UNAVAILABLE',
    );
    expectSameEngineError(jpegError, syncJpegError);
    expect(gl.calls).toHaveLength(0);

    gl.clearCalls();
    const unknownError = await expectAsyncEngineError(
      () => captureScreenshotAsync(device, { format: 'webp' as never }),
      'INVALID_ARGUMENT',
    );
    expect(unknownError.details?.requested).toBe('webp');
    expect(callsOf(gl, 'readPixels')).toHaveLength(0);
    expect(gl.calls).toHaveLength(0);

    gl.clearCalls();
    const targetJpegError = await expectAsyncEngineError(
      () => captureScreenshotAsync(device, { target: 999 as RenderTargetId, format: 'jpeg' }),
      'CAPABILITY_UNAVAILABLE',
    );
    expect(targetJpegError.details?.requested).toBe('jpeg');
    expect(callsOf(gl, 'readPixels')).toHaveLength(0);
    expect(gl.calls).toHaveLength(0);
  });

  test('readPixelsAsync 失败（未知目标 NOT_FOUND）原样 reject，与同步错误 hint/details 一致', async () => {
    const gl = new FakeWebGL2Context({ drawingBufferWidth: 4, drawingBufferHeight: 4 });
    const device = new WebGL2GraphicsDevice(gl);
    const missing = 777_777 as RenderTargetId;

    const syncError = expectSyncEngineError(
      () => captureScreenshot(device, { target: missing }),
      'NOT_FOUND',
    );
    gl.clearCalls();
    const asyncError = await expectAsyncEngineError(
      () => captureScreenshotAsync(device, { target: missing }),
      'NOT_FOUND',
    );
    expectSameEngineError(asyncError, syncError);
    expect(callsOf(gl, 'readPixels')).toHaveLength(0);
    expect(callsOf(gl, 'bindFramebuffer')).toHaveLength(0);
  });

  test('context 丢失时 captureScreenshotAsync reject INVALID_STATE 且不调用 GL', async () => {
    const gl = new FakeWebGL2Context({ drawingBufferWidth: 2, drawingBufferHeight: 2 });
    const device = new WebGL2GraphicsDevice(gl);
    gl.setContextLost(true);
    gl.clearCalls();

    const error = await expectAsyncEngineError(
      () => captureScreenshotAsync(device),
      'INVALID_STATE',
    );
    expect(error.hint).toBeTruthy();
    expect(callsOf(gl, 'readPixels')).toHaveLength(0);
    expect(callsOf(gl, 'bindFramebuffer')).toHaveLength(0);
  });
});

// ── 接口实现齐备 ─────────────────────────────────────────────

describe('GraphicsDevice 接口 — readPixelsAsync 实现齐备', () => {
  test('Null / WebGL2 设备均实现 readPixelsAsync 并返回 Promise；captureScreenshotAsync 已导出', async () => {
    expect(typeof captureScreenshotAsync).toBe('function');

    const gl = new FakeWebGL2Context({ drawingBufferWidth: 2, drawingBufferHeight: 2 });
    const webgl2 = new WebGL2GraphicsDevice(gl);
    const nullDevice = new NullGraphicsDevice();

    const webgl2AsDevice: GraphicsDevice = webgl2;
    const nullAsDevice: GraphicsDevice = nullDevice;
    expect(typeof webgl2AsDevice.readPixelsAsync).toBe('function');
    expect(typeof nullAsDevice.readPixelsAsync).toBe('function');

    const webgl2Promise = callAsync(() =>
      webgl2AsDevice.readPixelsAsync(webgl2AsDevice.getScreenRenderTarget().id),
    );
    const webgl2Result = await webgl2Promise;
    expect(webgl2Result.width).toBe(2);
    expect(webgl2Result.height).toBe(2);

    const nullError = await expectAsyncEngineError(
      () => nullAsDevice.readPixelsAsync(nullAsDevice.getScreenRenderTarget().id),
      'CAPABILITY_UNAVAILABLE',
    );
    expect(nullError.hint).toContain('Headless');
  });
});
