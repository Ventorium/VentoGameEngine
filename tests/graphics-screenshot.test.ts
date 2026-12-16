/**
 * G2d — PNG 编码与 `captureScreenshot` 契约测试（ADR-0020 §2）。
 *
 * 覆盖：
 * - PNG 签名 / IHDR / IDAT / IEND 结构、尺寸与颜色类型字段、每个 chunk 的 CRC32；
 * - zlib stored deflate block（含 > 65535 字节的多块）、Adler32 与 Node zlib inflate 校验；
 * - 行 filter byte 0 与 RGBA 行内容；多次调用输出确定性；
 * - 非法尺寸 / 数据长度 / 数据类型抛 INVALID_ARGUMENT；
 * - `captureScreenshot` 默认屏幕目标 / 指定目标、PNG 输出、jpeg → CAPABILITY_UNAVAILABLE、
 *   未知 format → INVALID_ARGUMENT、Null 设备 CAPABILITY_UNAVAILABLE；
 * - WebGL2 + fake GL 端到端（readPixels 行翻转 → PNG 行内容）。
 */

import { describe, expect, test } from 'bun:test';
import { inflateSync } from 'node:zlib';

import { EngineError } from '../packages/core/src/index';
import {
  RGBA,
  UNSIGNED_BYTE,
  NullGraphicsDevice,
  WebGL2GraphicsDevice,
  captureScreenshot,
  encodePngRgba8,
  type GraphicsDevice,
  type ReadPixelsResult,
  type RenderTarget,
  type RenderTargetId,
} from '../packages/graphics/src/index';
import { FakeWebGL2Context } from './fixtures/webgl2-fake-context';

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function expectEngineError(fn: () => unknown, code: EngineError['code']): EngineError {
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

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] as number) * 0x1000000 +
      ((bytes[offset + 1] as number) << 16) +
      ((bytes[offset + 2] as number) << 8) +
      (bytes[offset + 3] as number)) >>>
    0
  );
}

function readUint16LE(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset] as number) | ((bytes[offset + 1] as number) << 8)) >>> 0;
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) total += part.length;
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    offset += part.length;
  }
  return joined;
}

interface ParsedChunk {
  readonly type: string;
  readonly data: Uint8Array;
  readonly crc: number;
  /** `type + data` 字节段，用于独立重算 CRC。 */
  readonly crcInput: Uint8Array;
}

interface ParsedPng {
  readonly signature: readonly number[];
  readonly chunks: readonly ParsedChunk[];
  readonly idat: Uint8Array;
}

function parsePng(bytes: Uint8Array): ParsedPng {
  expect(bytes.length).toBeGreaterThan(8);
  const signature = Array.from(bytes.subarray(0, 8));
  const chunks: ParsedChunk[] = [];
  let offset = 8;
  while (offset < bytes.length) {
    const length = readUint32BE(bytes, offset);
    const type = String.fromCharCode(
      bytes[offset + 4] as number,
      bytes[offset + 5] as number,
      bytes[offset + 6] as number,
      bytes[offset + 7] as number,
    );
    const data = bytes.subarray(offset + 8, offset + 8 + length);
    const crcOffset = offset + 8 + length;
    const crc = readUint32BE(bytes, crcOffset);
    chunks.push({
      type,
      data,
      crc,
      crcInput: bytes.subarray(offset + 4, crcOffset),
    });
    offset = crcOffset + 4;
  }
  expect(offset).toBe(bytes.length);
  const idatParts = chunks.filter((chunk) => chunk.type === 'IDAT').map((chunk) => chunk.data);
  return { signature, chunks, idat: concatBytes(idatParts) };
}

/** 测试侧独立实现的 CRC32（PNG 多项式 0xEDB88320），不复用生产代码。 */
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

/** 测试侧独立实现的 Adler32。 */
function computeAdler32(bytes: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let index = 0; index < bytes.length; index += 1) {
    a = (a + (bytes[index] as number)) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

function inflateZlib(bytes: Uint8Array): Uint8Array {
  const inflated = inflateSync(Buffer.from(bytes));
  return new Uint8Array(inflated.buffer, inflated.byteOffset, inflated.byteLength);
}

function expectValidChunks(parsed: ParsedPng): void {
  expect(parsed.signature).toEqual(PNG_SIGNATURE);
  expect(parsed.chunks.map((chunk) => chunk.type)).toEqual(['IHDR', 'IDAT', 'IEND']);
  for (const chunk of parsed.chunks) {
    expect(chunk.crc).toBe(computeCrc32(chunk.crcInput));
  }
  const ihdr = parsed.chunks[0];
  expect(ihdr?.data.length).toBe(13);
  const iend = parsed.chunks[2];
  expect(iend?.data.length).toBe(0);
}

function extractRgbaRows(raw: Uint8Array, width: number, height: number): Uint8Array {
  const rowBytes = width * 4;
  expect(raw.length).toBe((rowBytes + 1) * height);
  const rgba = new Uint8Array(rowBytes * height);
  for (let row = 0; row < height; row += 1) {
    const rawOffset = row * (rowBytes + 1);
    expect(raw[rawOffset]).toBe(0); // filter byte 0 (None)
    rgba.set(raw.subarray(rawOffset + 1, rawOffset + 1 + rowBytes), row * rowBytes);
  }
  return rgba;
}

function decodePngRgba8(png: Uint8Array): {
  readonly width: number;
  readonly height: number;
  readonly raw: Uint8Array;
  readonly rgba: Uint8Array;
} {
  const parsed = parsePng(png);
  expectValidChunks(parsed);
  const ihdr = parsed.chunks[0]?.data;
  expect(ihdr).toBeDefined();
  if (ihdr === undefined) throw new Error('missing IHDR');
  const width = readUint32BE(ihdr, 0);
  const height = readUint32BE(ihdr, 4);
  expect(ihdr[8]).toBe(8);
  expect(ihdr[9]).toBe(6);
  expect(ihdr[10]).toBe(0);
  expect(ihdr[11]).toBe(0);
  expect(ihdr[12]).toBe(0);
  const raw = inflateZlib(parsed.idat);
  const rgba = extractRgbaRows(raw, width, height);
  return { width, height, raw, rgba };
}

describe('encodePngRgba8 — PNG 结构、CRC 与 zlib 内容', () => {
  test('2×2 RGBA8：签名 / IHDR / IDAT / IEND、字段值、CRC、Adler32 与 filter byte', () => {
    const rgba = new Uint8Array([
      255, 0, 0, 255, // row 0 col 0 红
      0, 255, 0, 255, // row 0 col 1 绿
      0, 0, 255, 255, // row 1 col 0 蓝
      255, 255, 255, 128, // row 1 col 1 半透明白
    ]);
    const png = encodePngRgba8(2, 2, rgba);
    const parsed = parsePng(png);
    expectValidChunks(parsed);

    const ihdr = parsed.chunks[0]?.data;
    expect(ihdr).toBeDefined();
    if (ihdr === undefined) throw new Error('missing IHDR');
    expect(readUint32BE(ihdr, 0)).toBe(2);
    expect(readUint32BE(ihdr, 4)).toBe(2);
    expect(Array.from(ihdr.subarray(8))).toEqual([8, 6, 0, 0, 0]);

    // IDAT payload 是单个 zlib 流：header 0x78 0x01 + stored block + Adler32。
    const idat = parsed.idat;
    expect(idat[0]).toBe(0x78);
    expect(idat[1]).toBe(0x01);
    const rawLength = 2 * (1 + 2 * 4);
    expect(idat[2]).toBe(0x01); // BFINAL=1, BTYPE=00 (stored)
    expect(readUint16LE(idat, 3)).toBe(rawLength);
    expect(readUint16LE(idat, 5)).toBe(~rawLength & 0xffff);
    expect(idat.length).toBe(2 + 5 + rawLength + 4);
    const raw = idat.subarray(7, 7 + rawLength);
    expect(Array.from(raw)).toEqual([
      0, 255, 0, 0, 255, 0, 255, 0, 255,
      0, 0, 0, 255, 255, 255, 255, 255, 128,
    ]);
    expect(readUint32BE(idat, idat.length - 4)).toBe(computeAdler32(raw));

    // Node zlib 能解开该 stored deflate 流，行内容与输入一致。
    const inflated = inflateZlib(idat);
    expect(Array.from(inflated)).toEqual(Array.from(raw));
    expect(Array.from(extractRgbaRows(inflated, 2, 2))).toEqual(Array.from(rgba));
  });

  test('1×1 最小图像可编码且结构合法', () => {
    const png = encodePngRgba8(1, 1, new Uint8Array([1, 2, 3, 4]));
    const decoded = decodePngRgba8(png);
    expect(decoded.width).toBe(1);
    expect(decoded.height).toBe(1);
    expect(Array.from(decoded.raw)).toEqual([0, 1, 2, 3, 4]);
    expect(Array.from(decoded.rgba)).toEqual([1, 2, 3, 4]);
  });

  test('大于 65535 字节的扫描线拆成多个 stored deflate blocks（BFINAL 只在最后一块）', () => {
    const width = 256;
    const height = 64;
    const rgba = new Uint8Array(width * height * 4);
    for (let index = 0; index < rgba.length; index += 1) {
      rgba[index] = (index * 31 + (index >> 8) * 17) & 0xff;
    }
    const rawLength = height * (1 + width * 4);
    expect(rawLength).toBeGreaterThan(65535);
    const expectedRaw = new Uint8Array(rawLength);
    for (let row = 0; row < height; row += 1) {
      const rawOffset = row * (1 + width * 4);
      expectedRaw[rawOffset] = 0;
      expectedRaw.set(rgba.subarray(row * width * 4, (row + 1) * width * 4), rawOffset + 1);
    }

    const png = encodePngRgba8(width, height, rgba);
    const parsed = parsePng(png);
    expectValidChunks(parsed);
    const idat = parsed.idat;
    expect(idat[0]).toBe(0x78);
    expect(idat[1]).toBe(0x01);

    // 第一块：非 final，LEN=65535。
    expect(idat[2]).toBe(0x00);
    expect(readUint16LE(idat, 3)).toBe(0xffff);
    expect(readUint16LE(idat, 5)).toBe(0x0000);
    const secondBlockOffset = 2 + 5 + 0xffff;
    // 第二块：final，LEN=剩余 65 字节。
    const remainder = rawLength - 0xffff;
    expect(remainder).toBe(65);
    expect(idat[secondBlockOffset]).toBe(0x01);
    expect(readUint16LE(idat, secondBlockOffset + 1)).toBe(remainder);
    expect(readUint16LE(idat, secondBlockOffset + 3)).toBe(~remainder & 0xffff);
    expect(idat.length).toBe(secondBlockOffset + 5 + remainder + 4);
    expect(readUint32BE(idat, idat.length - 4)).toBe(computeAdler32(expectedRaw));

    const inflated = inflateZlib(idat);
    expect(inflated.length).toBe(rawLength);
    expect(Array.from(inflated.subarray(0, 256))).toEqual(
      Array.from(expectedRaw.subarray(0, 256)),
    );
    expect(Array.from(inflated.subarray(rawLength - 256))).toEqual(
      Array.from(expectedRaw.subarray(rawLength - 256)),
    );
    expect(Array.from(extractRgbaRows(inflated, width, height))).toEqual(Array.from(rgba));
  });

  test('多次调用输出确定性（相同输入字节完全一致，不同输入改变输出）', () => {
    const rgba = new Uint8Array([9, 8, 7, 6, 5, 4, 3, 2, 1, 0, 255, 128]);
    const first = encodePngRgba8(3, 1, rgba);
    const second = encodePngRgba8(3, 1, rgba);
    expect(Array.from(second)).toEqual(Array.from(first));

    const changed = new Uint8Array(rgba);
    changed[0] = 10;
    const third = encodePngRgba8(3, 1, changed);
    expect(Array.from(third)).not.toEqual(Array.from(first));
    expect(decodePngRgba8(third).rgba[0]).toBe(10);
  });

  test('非法尺寸 / 数据长度 / 数据类型抛 INVALID_ARGUMENT', () => {
    const valid = new Uint8Array(16);
    const cases: readonly { readonly label: string; readonly run: () => unknown }[] = [
      { label: 'width=0', run: () => encodePngRgba8(0, 2, new Uint8Array(0)) },
      { label: 'height=0', run: () => encodePngRgba8(2, 0, new Uint8Array(0)) },
      { label: 'width 负数', run: () => encodePngRgba8(-2, 2, valid) },
      { label: 'height 负数', run: () => encodePngRgba8(2, -2, valid) },
      { label: 'width 小数', run: () => encodePngRgba8(2.5, 2, valid) },
      { label: 'height 小数', run: () => encodePngRgba8(2, 1.5, valid) },
      { label: 'width NaN', run: () => encodePngRgba8(Number.NaN, 2, valid) },
      { label: 'height Infinity', run: () => encodePngRgba8(2, Number.POSITIVE_INFINITY, valid) },
      { label: 'width 超过 PNG 上限', run: () => encodePngRgba8(0x80000000, 1, valid) },
      { label: 'height 超过 PNG 上限', run: () => encodePngRgba8(1, 0x80000000, valid) },
      { label: '数据过短', run: () => encodePngRgba8(2, 2, new Uint8Array(15)) },
      { label: '数据过长', run: () => encodePngRgba8(2, 2, new Uint8Array(17)) },
      { label: '空数据', run: () => encodePngRgba8(1, 1, new Uint8Array(0)) },
      {
        label: '非 Uint8Array（Uint16Array）',
        run: () => encodePngRgba8(2, 2, new Uint16Array(16) as never),
      },
      { label: '非 Uint8Array（ArrayBuffer）', run: () => encodePngRgba8(2, 2, new ArrayBuffer(16) as never) },
      { label: '数据长度为 NaN', run: () => encodePngRgba8(2, 2, { length: Number.NaN } as never) },
      {
        label: '尺寸乘积超过安全整数',
        run: () => encodePngRgba8(0x7fffffff, 0x7fffffff, new Uint8Array(0)),
      },
    ];

    for (const entry of cases) {
      expectEngineError(entry.run, 'INVALID_ARGUMENT');
    }
  });
});

describe('captureScreenshot — 调用参数与格式错误', () => {
  interface FakeDeviceCalls {
    getScreenTarget: number;
    readonly readPixels: { readonly target: RenderTargetId; readonly options: unknown }[];
  }

  function makeFakeDevice(
    result: ReadPixelsResult = {
      width: 2,
      height: 1,
      data: new Uint8Array([10, 20, 30, 255, 40, 50, 60, 128]),
    },
  ): {
    readonly device: GraphicsDevice;
    readonly calls: FakeDeviceCalls;
    readonly screenId: RenderTargetId;
  } {
    const screenId = 4242 as RenderTargetId;
    const screen = { id: screenId } as unknown as RenderTarget;
    const calls: FakeDeviceCalls = { getScreenTarget: 0, readPixels: [] };
    const device = {
      getScreenRenderTarget: (): RenderTarget => {
        calls.getScreenTarget += 1;
        return screen;
      },
      readPixels: (
        target: RenderTargetId,
        options?: { readonly x?: number },
      ): ReadPixelsResult => {
        calls.readPixels.push({ target, options });
        return result;
      },
      readPixelsAsync: async (
        target: RenderTargetId,
        options?: { readonly x?: number },
      ): Promise<ReadPixelsResult> => {
        calls.readPixels.push({ target, options });
        return result;
      },
    } as unknown as GraphicsDevice;
    return { device, calls, screenId };
  }

  test('缺省使用屏幕目标 + PNG 编码；只调用一次 readPixels 且不传区域 options', () => {
    const { device, calls, screenId } = makeFakeDevice();
    const png = captureScreenshot(device);
    expect(calls.getScreenTarget).toBe(1);
    expect(calls.readPixels).toEqual([{ target: screenId, options: undefined }]);
    expect(Array.from(png)).toEqual(
      Array.from(
        encodePngRgba8(2, 1, new Uint8Array([10, 20, 30, 255, 40, 50, 60, 128])),
      ),
    );
    const decoded = decodePngRgba8(png);
    expect(decoded.width).toBe(2);
    expect(decoded.height).toBe(1);
    expect(Array.from(decoded.rgba)).toEqual([10, 20, 30, 255, 40, 50, 60, 128]);
  });

  test('指定 target 与 format: png 时直接传目标 id，不读取屏幕目标', () => {
    const { device, calls } = makeFakeDevice();
    const png = captureScreenshot(device, { target: 77 as RenderTargetId, format: 'png' });
    expect(calls.getScreenTarget).toBe(0);
    expect(calls.readPixels).toEqual([{ target: 77, options: undefined }]);
    expect(decodePngRgba8(png).width).toBe(2);
  });

  test("format: 'jpeg' → CAPABILITY_UNAVAILABLE，details/hint 说明改用 png，不调用 readPixels", () => {
    const { device, calls } = makeFakeDevice();
    const error = expectEngineError(
      () => captureScreenshot(device, { format: 'jpeg' }),
      'CAPABILITY_UNAVAILABLE',
    );
    expect(error.details?.requested).toBe('jpeg');
    expect(error.hint).toContain('png');
    expect(calls.getScreenTarget).toBe(0);
    expect(calls.readPixels).toHaveLength(0);

    const withTarget = makeFakeDevice();
    expectEngineError(
      () => captureScreenshot(withTarget.device, { target: 5 as RenderTargetId, format: 'jpeg' }),
      'CAPABILITY_UNAVAILABLE',
    );
    expect(withTarget.calls.readPixels).toHaveLength(0);
  });

  test('未知 format → INVALID_ARGUMENT，不调用 readPixels', () => {
    const { device, calls } = makeFakeDevice();
    expectEngineError(
      () => captureScreenshot(device, { format: 'webp' as never }),
      'INVALID_ARGUMENT',
    );
    expect(calls.getScreenTarget).toBe(0);
    expect(calls.readPixels).toHaveLength(0);
  });

  test('Null（Headless）设备：CAPABILITY_UNAVAILABLE，不返回空图', () => {
    const device = new NullGraphicsDevice();
    const error = expectEngineError(() => captureScreenshot(device), 'CAPABILITY_UNAVAILABLE');
    expect(error.hint).toContain('readPixels');
    expectEngineError(
      () => captureScreenshot(device, { target: 123 as RenderTargetId }),
      'CAPABILITY_UNAVAILABLE',
    );
  });
});

describe('captureScreenshot — WebGL2 + fake GL 端到端', () => {
  test('默认屏幕目标：GL 底→顶行翻转后写入 PNG 顶→底行，PNG 可被 zlib 解开', () => {
    const gl = new FakeWebGL2Context({ drawingBufferWidth: 2, drawingBufferHeight: 3 });
    gl.setReadPixelsHandler((_x, _y, width, height, format, type, pixels) => {
      expect(format).toBe(RGBA);
      expect(type).toBe(UNSIGNED_BYTE);
      expect(width).toBe(2);
      expect(height).toBe(3);
      const bytes = new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength);
      // GL row 0 = 最底行，GL row 2 = 最顶行；每行颜色可区分。
      for (let row = 0; row < height; row += 1) {
        for (let col = 0; col < width; col += 1) {
          const offset = (row * width + col) * 4;
          bytes[offset] = row * 40 + col * 2;
          bytes[offset + 1] = 10 + row;
          bytes[offset + 2] = 20 + col;
          bytes[offset + 3] = 250 + row;
        }
      }
    });
    const device = new WebGL2GraphicsDevice(gl);
    const png = captureScreenshot(device);
    const decoded = decodePngRgba8(png);
    expect(decoded.width).toBe(2);
    expect(decoded.height).toBe(3);
    // 结果第 0 行（最上）= GL 最后一行（row 2），第 1 行 = GL row 1，第 2 行 = GL row 0。
    expect(Array.from(decoded.rgba)).toEqual([
      80, 12, 20, 252, 82, 12, 21, 252,
      40, 11, 20, 251, 42, 11, 21, 251,
      0, 10, 20, 250, 2, 10, 21, 250,
    ]);
  });
});
