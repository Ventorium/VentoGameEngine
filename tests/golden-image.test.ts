/**
 * P1 — 双后端 golden image 一致性测试框架的纯模块层测试。
 *
 * 覆盖 `packages/graphics/src/testing/golden-image.ts`：
 * - RgbaImage / 选项输入校验（INVALID_ARGUMENT + hint）；
 * - 逐像素比较、容差边界、ignoreAlpha、像素 / 比例阈值（两者同时生效）；
 * - maxChannelDelta / maxDeltaPixel / mismatchBounds / mismatchMask；
 * - 尺寸不匹配语义（dimensionsMatch: false、passed: false、通道差 null 等）；
 * - imagesEqual 便捷封装；
 * - encodeGoldenImagePng（复用 encodePngRgba8，Node zlib 解压验证像素）；
 * - hashRgbaImage（FNV-1a 64-bit 已知向量 + 独立 BigInt 参考实现）；
 * - formatGoldenImageComparison 确定性文本。
 *
 * 说明：本测试只验证后端无关的比对模块；真实 WebGL2 / WebGPU 双后端 golden
 * 一致性属于后续 G4b+ 切片（WebGPU 完整后端尚未实现），这里不声称双后端通过。
 */

import { describe, expect, test } from 'bun:test';
import { inflateSync } from 'node:zlib';

import { EngineError } from '../packages/core/src/index';
import {
  compareRgbaImages,
  encodeGoldenImagePng,
  formatGoldenImageComparison,
  hashRgbaImage,
  imagesEqual,
  type GoldenImageCompareOptions,
  type GoldenImageComparisonResult,
  type GoldenImageEqualityOptions,
  type RgbaImage,
} from '../packages/graphics/src/testing/index';

type Rgba = readonly [number, number, number, number];

function makeImage(width: number, height: number, fill: Rgba = [0, 0, 0, 0]): RgbaImage {
  const data = new Uint8Array(width * height * 4);
  for (let index = 0; index < width * height; index += 1) {
    data.set(fill, index * 4);
  }
  return { width, height, data };
}

function cloneImage(image: RgbaImage): RgbaImage {
  return { width: image.width, height: image.height, data: new Uint8Array(image.data) };
}

function pixelOffset(image: RgbaImage, x: number, y: number): number {
  return (y * image.width + x) * 4;
}

function setPixel(image: RgbaImage, x: number, y: number, rgba: Rgba): void {
  image.data.set(rgba, pixelOffset(image, x, y));
}

/** 在 base 的副本上按 delta 修改某像素的一个通道（0..3）。 */
function withChannelDelta(
  base: RgbaImage,
  x: number,
  y: number,
  channel: number,
  delta: number,
): RgbaImage {
  const result = cloneImage(base);
  const offset = pixelOffset(result, x, y) + channel;
  result.data[offset] = ((result.data[offset] as number) + delta) & 0xff;
  return result;
}

/** 在 base 的副本上修改若干像素（每个像素给绝对 RGBA 值）。 */
function withPixels(
  base: RgbaImage,
  changes: readonly (readonly [number, number, Rgba])[],
): RgbaImage {
  const result = cloneImage(base);
  for (const [x, y, rgba] of changes) {
    setPixel(result, x, y, rgba);
  }
  return result;
}

function expectInvalidArgument(fn: () => unknown): EngineError {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(EngineError);
  const engineError = caught as EngineError;
  expect(engineError.code).toBe('INVALID_ARGUMENT');
  expect(typeof engineError.hint).toBe('string');
  expect((engineError.hint ?? '').length).toBeGreaterThan(0);
  return engineError;
}

function asImage(value: unknown): RgbaImage {
  return value as RgbaImage;
}

// ── PNG 测试侧独立解析（不复用生产代码）────────────────────────────────────

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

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

interface ParsedChunk {
  readonly type: string;
  readonly data: Uint8Array;
  readonly crc: number;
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
    chunks.push({
      type,
      data,
      crc: readUint32BE(bytes, crcOffset),
      crcInput: bytes.subarray(offset + 4, crcOffset),
    });
    offset = crcOffset + 4;
  }
  expect(offset).toBe(bytes.length);
  const idatParts = chunks.filter((chunk) => chunk.type === 'IDAT').map((chunk) => chunk.data);
  let total = 0;
  for (const part of idatParts) total += part.length;
  const idat = new Uint8Array(total);
  let cursor = 0;
  for (const part of idatParts) {
    idat.set(part, cursor);
    cursor += part.length;
  }
  return { signature, chunks, idat };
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

function decodePngRgba8(png: Uint8Array): {
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8Array;
} {
  const parsed = parsePng(png);
  expect(parsed.signature).toEqual(PNG_SIGNATURE);
  expect(parsed.chunks.map((chunk) => chunk.type)).toEqual(['IHDR', 'IDAT', 'IEND']);
  for (const chunk of parsed.chunks) {
    expect(chunk.crc).toBe(computeCrc32(chunk.crcInput));
  }
  const ihdr = parsed.chunks[0]?.data;
  if (ihdr === undefined) throw new Error('missing IHDR');
  expect(ihdr.length).toBe(13);
  expect(Array.from(ihdr.subarray(8))).toEqual([8, 6, 0, 0, 0]);
  const width = readUint32BE(ihdr, 0);
  const height = readUint32BE(ihdr, 4);
  const raw = inflateZlib(parsed.idat);
  const rowBytes = width * 4;
  expect(raw.length).toBe((rowBytes + 1) * height);
  const rgba = new Uint8Array(rowBytes * height);
  for (let row = 0; row < height; row += 1) {
    const rawOffset = row * (rowBytes + 1);
    expect(raw[rawOffset]).toBe(0); // filter byte 0 (None)
    rgba.set(raw.subarray(rawOffset + 1, rawOffset + 1 + rowBytes), row * rowBytes);
  }
  return { width, height, rgba };
}

/** 测试侧独立 FNV-1a 64-bit（BigInt 参考实现，直接按规范逐字节计算）。 */
function referenceFnv1a64(image: RgbaImage): string {
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  let hash = 0xcbf29ce484222325n;
  const bytes: number[] = [];
  for (const value of [image.width, image.height]) {
    for (const shift of [56, 48, 40, 32, 24, 16, 8, 0]) {
      bytes.push(Number((BigInt(value) >> BigInt(shift)) & 0xffn));
    }
  }
  for (const byte of image.data) bytes.push(byte);
  for (const byte of bytes) {
    hash ^= BigInt(byte);
    hash = (hash * prime) & mask;
  }
  return hash.toString(16).padStart(16, '0');
}

// ── 输入校验 ───────────────────────────────────────────────────────────────

describe('输入校验 — RgbaImage', () => {
  const valid = makeImage(2, 2, [10, 20, 30, 255]);

  test('actual / expected 非对象或结构非法 → INVALID_ARGUMENT + hint', () => {
    const invalidImages: readonly { readonly label: string; readonly value: unknown }[] = [
      { label: 'null', value: null },
      { label: 'undefined', value: undefined },
      { label: 'number', value: 42 },
      { label: 'string', value: 'image' },
      { label: 'array', value: [] },
      { label: 'missing data', value: { width: 2, height: 2 } },
      { label: 'missing width', value: { height: 2, data: new Uint8Array(16) } },
      { label: 'missing height', value: { width: 2, data: new Uint8Array(16) } },
      { label: 'width=0', value: { width: 0, height: 2, data: new Uint8Array(0) } },
      { label: 'width 负数', value: { width: -2, height: 2, data: new Uint8Array(16) } },
      { label: 'width 小数', value: { width: 2.5, height: 2, data: new Uint8Array(20) } },
      { label: 'width NaN', value: { width: Number.NaN, height: 2, data: new Uint8Array(16) } },
      {
        label: 'width Infinity',
        value: { width: Number.POSITIVE_INFINITY, height: 2, data: new Uint8Array(16) },
      },
      { label: 'width 字符串', value: { width: '2', height: 2, data: new Uint8Array(16) } },
      { label: 'height=0', value: { width: 2, height: 0, data: new Uint8Array(0) } },
      { label: 'height 负数', value: { width: 2, height: -1, data: new Uint8Array(16) } },
      { label: 'height 小数', value: { width: 2, height: 1.5, data: new Uint8Array(16) } },
      { label: 'height NaN', value: { width: 2, height: Number.NaN, data: new Uint8Array(16) } },
      {
        label: 'height Infinity',
        value: { width: 2, height: Number.POSITIVE_INFINITY, data: new Uint8Array(16) },
      },
      { label: 'data 是普通数组', value: { width: 2, height: 2, data: [0, 0, 0, 0] } },
      { label: 'data 是 Uint16Array', value: { width: 2, height: 2, data: new Uint16Array(16) } },
      {
        label: 'data 是 Uint8ClampedArray',
        value: { width: 2, height: 2, data: new Uint8ClampedArray(16) },
      },
      { label: 'data 是 DataView', value: { width: 2, height: 2, data: new DataView(new ArrayBuffer(16)) } },
      { label: 'data 是 ArrayBuffer', value: { width: 2, height: 2, data: new ArrayBuffer(16) } },
      { label: 'data 过短', value: { width: 2, height: 2, data: new Uint8Array(15) } },
      { label: 'data 过长', value: { width: 2, height: 2, data: new Uint8Array(17) } },
      {
        label: '像素字节数超出安全整数',
        value: { width: 2 ** 40, height: 2 ** 40, data: new Uint8Array(16) },
      },
    ];

    for (const entry of invalidImages) {
      const actualError = expectInvalidArgument(
        () => compareRgbaImages(asImage(entry.value), valid),
      );
      expect(actualError.hint).toBeTruthy();
      const expectedError = expectInvalidArgument(
        () => compareRgbaImages(valid, asImage(entry.value)),
      );
      expect(expectedError.hint).toBeTruthy();
    }
  });

  test('错误消息定位到具体字段（width / height / data）且 hint 给出结构提示', () => {
    const widthError = expectInvalidArgument(() =>
      compareRgbaImages(asImage({ width: 0, height: 1, data: new Uint8Array(4) }), valid),
    );
    expect(widthError.message).toContain('actual.width');
    expect(widthError.hint).toContain('width');

    const lengthError = expectInvalidArgument(() =>
      compareRgbaImages(asImage({ width: 2, height: 2, data: new Uint8Array(12) }), valid),
    );
    expect(lengthError.message).toContain('长度 12');
    expect(lengthError.hint).toContain('width * height * 4');

    const dataError = expectInvalidArgument(() =>
      compareRgbaImages(valid, asImage({ width: 2, height: 2, data: [1, 2, 3, 4] })),
    );
    expect(dataError.message).toContain('expected.data');
  });

  test('Buffer（Uint8Array 子类）作为 data 合法', () => {
    const data = Buffer.from([1, 2, 3, 4]);
    const image: RgbaImage = { width: 1, height: 1, data };
    const result = compareRgbaImages(image, { width: 1, height: 1, data: new Uint8Array([1, 2, 3, 4]) });
    expect(result.passed).toBe(true);
    expect(result.maxChannelDelta).toBe(0);
  });

  test('imagesEqual / encodeGoldenImagePng / hashRgbaImage 同样校验非法图像', () => {
    const invalid = asImage({ width: 2, height: 2, data: new Uint8Array(15) });
    expectInvalidArgument(() => imagesEqual(invalid, valid));
    expectInvalidArgument(() => imagesEqual(valid, invalid));
    expectInvalidArgument(() => encodeGoldenImagePng(invalid));
    expectInvalidArgument(() => encodeGoldenImagePng(asImage(null)));
    expectInvalidArgument(() => hashRgbaImage(invalid));
    expectInvalidArgument(() => hashRgbaImage(asImage([])));
  });
});

describe('输入校验 — 选项', () => {
  const valid = makeImage(1, 1, [1, 2, 3, 4]);

  test('选项非普通对象 / 未知字段 → INVALID_ARGUMENT', () => {
    for (const bad of [null, [], 'strict', 1, true, new Date(0)]) {
      expectInvalidArgument(() =>
        compareRgbaImages(valid, valid, bad as unknown as GoldenImageCompareOptions),
      );
    }
    const unknownError = expectInvalidArgument(() =>
      compareRgbaImages(
        valid,
        valid,
        { tolerance: 0, typo: true } as unknown as GoldenImageCompareOptions,
      ),
    );
    expect(unknownError.message).toContain('typo');
    expect(unknownError.hint).toContain('tolerance');
  });

  test('tolerance 非法值 → INVALID_ARGUMENT + hint（负数 / 256 / 小数 / NaN / Infinity / 非数字）', () => {
    const badValues: readonly unknown[] = [
      -1,
      256,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      '1',
      null,
      true,
    ];
    for (const tolerance of badValues) {
      const error = expectInvalidArgument(() =>
        compareRgbaImages(valid, valid, { tolerance: tolerance as number }),
      );
      expect(error.hint).toContain('0..255');
    }
  });

  test('ignoreAlpha / includeMismatchMask 非 boolean → INVALID_ARGUMENT', () => {
    for (const bad of [0, 1, 'true', null, {}]) {
      expectInvalidArgument(() =>
        compareRgbaImages(valid, valid, { ignoreAlpha: bad as boolean }),
      );
      expectInvalidArgument(() =>
        compareRgbaImages(valid, valid, { includeMismatchMask: bad as boolean }),
      );
    }
  });

  test('maxMismatchPixels 非法值 → INVALID_ARGUMENT + hint', () => {
    for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '2', null, true]) {
      const error = expectInvalidArgument(() =>
        compareRgbaImages(valid, valid, { maxMismatchPixels: bad as number }),
      );
      expect(error.hint).toContain('maxMismatchPixels');
    }
  });

  test('maxMismatchRatio 非法值 → INVALID_ARGUMENT + hint', () => {
    for (const bad of [-0.01, 1.01, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '0.5', null]) {
      const error = expectInvalidArgument(() =>
        compareRgbaImages(valid, valid, { maxMismatchRatio: bad as number }),
      );
      expect(error.hint).toContain('0..1');
    }
  });

  test('合法边界选项不报错（undefined 视为缺省）', () => {
    expect(
      compareRgbaImages(valid, valid, {
        tolerance: undefined,
        ignoreAlpha: undefined,
        maxMismatchPixels: undefined,
        maxMismatchRatio: undefined,
        includeMismatchMask: undefined,
      }).passed,
    ).toBe(true);
    expect(compareRgbaImages(valid, valid, { tolerance: 0, maxMismatchRatio: 0 }).passed).toBe(true);
    expect(compareRgbaImages(valid, valid, { tolerance: 255, maxMismatchPixels: 1 }).passed).toBe(true);
  });

  test('imagesEqual 只接受 tolerance / ignoreAlpha，其他字段或非法值 → INVALID_ARGUMENT', () => {
    expect(
      imagesEqual(valid, valid, { tolerance: 0, ignoreAlpha: false } satisfies GoldenImageEqualityOptions),
    ).toBe(true);
    const extra = expectInvalidArgument(() =>
      imagesEqual(
        valid,
        valid,
        { maxMismatchPixels: 5 } as unknown as GoldenImageEqualityOptions,
      ),
    );
    expect(extra.message).toContain('maxMismatchPixels');
    expectInvalidArgument(() => imagesEqual(valid, valid, { tolerance: 300 }));
    expectInvalidArgument(() =>
      imagesEqual(valid, valid, { ignoreAlpha: 'yes' as unknown as boolean }),
    );
  });
});

// ── 完全一致 / 输入不被修改 ────────────────────────────────────────────────

describe('完全一致与纯函数性', () => {
  test('相同图像：passed true，全零统计，无 mask 字段，默认阈值规范化', () => {
    const actual = makeImage(3, 2, [12, 34, 56, 78]);
    setPixel(actual, 1, 0, [200, 100, 50, 255]);
    setPixel(actual, 2, 1, [1, 2, 3, 4]);
    const expected = cloneImage(actual);
    const actualSnapshot = new Uint8Array(actual.data);
    const expectedSnapshot = new Uint8Array(expected.data);

    const result = compareRgbaImages(actual, expected);
    expect(result).toEqual({
      passed: true,
      width: 3,
      height: 2,
      expectedWidth: 3,
      expectedHeight: 2,
      dimensionsMatch: true,
      totalPixels: 6,
      comparedChannels: 4,
      mismatchPixels: 0,
      mismatchRatio: 0,
      maxChannelDelta: 0,
      maxDeltaPixel: null,
      mismatchBounds: null,
      thresholds: { tolerance: 0, maxMismatchPixels: 0, maxMismatchRatio: 1 },
    });
    expect(Object.prototype.hasOwnProperty.call(result, 'mismatchMask')).toBe(false);
    expect(Array.from(actual.data)).toEqual(Array.from(actualSnapshot));
    expect(Array.from(expected.data)).toEqual(Array.from(expectedSnapshot));
  });

  test('ignoreAlpha: true 时 comparedChannels 为 3；冻结的选项对象不被修改', () => {
    const actual = makeImage(2, 2, [5, 6, 7, 8]);
    const expected = cloneImage(actual);
    const options = Object.freeze({
      tolerance: 0,
      ignoreAlpha: true,
      includeMismatchMask: true,
    } satisfies GoldenImageCompareOptions);
    const result = compareRgbaImages(actual, expected, options);
    expect(result.comparedChannels).toBe(3);
    expect(result.passed).toBe(true);
    expect(Array.from(result.mismatchMask ?? [])).toEqual([0, 0, 0, 0]);
  });

  test('不修改输入数组且不同调用返回独立 mask', () => {
    const actual = makeImage(2, 1, [10, 20, 30, 40]);
    setPixel(actual, 0, 0, [50, 20, 30, 40]);
    const expected = makeImage(2, 1, [10, 20, 30, 40]);
    const actualBefore = new Uint8Array(actual.data);
    const expectedBefore = new Uint8Array(expected.data);

    const first = compareRgbaImages(actual, expected, { includeMismatchMask: true });
    const second = compareRgbaImages(actual, expected, { includeMismatchMask: true });
    const firstMask = first.mismatchMask;
    const secondMask = second.mismatchMask;
    expect(firstMask).toBeInstanceOf(Uint8Array);
    expect(secondMask).toBeInstanceOf(Uint8Array);
    if (firstMask === undefined || secondMask === undefined) throw new Error('missing mask');
    expect(firstMask).not.toBe(secondMask);
    expect(firstMask).not.toBe(actual.data);
    expect(firstMask).not.toBe(expected.data);
    expect(Array.from(firstMask)).toEqual([1, 0]);
    expect(Array.from(secondMask)).toEqual([1, 0]);

    firstMask[0] = 0;
    expect(Array.from(secondMask)).toEqual([1, 0]);
    expect(Array.from(actual.data)).toEqual(Array.from(actualBefore));
    expect(Array.from(expected.data)).toEqual(Array.from(expectedBefore));
  });
});

// ── 容差与 alpha ───────────────────────────────────────────────────────────

describe('tolerance 与 ignoreAlpha', () => {
  test('tolerance 0：差 1 失败；tolerance 1：差 1 通过、差 2 失败（> tolerance 规则）', () => {
    const base = makeImage(2, 1, [100, 100, 100, 255]);
    const diff1 = withChannelDelta(base, 0, 0, 0, 1); // pixel 0 R: 101
    const diff2 = withChannelDelta(base, 0, 0, 0, 2); // pixel 0 R: 102

    const strict = compareRgbaImages(diff1, base);
    expect(strict.passed).toBe(false);
    expect(strict.mismatchPixels).toBe(1);
    expect(strict.mismatchRatio).toBe(0.5);
    expect(strict.maxChannelDelta).toBe(1);
    expect(strict.maxDeltaPixel).toEqual({ x: 0, y: 0 });
    expect(strict.mismatchBounds).toEqual({ minX: 0, minY: 0, maxX: 0, maxY: 0 });

    const allowed = compareRgbaImages(diff1, base, { tolerance: 1 });
    expect(allowed.passed).toBe(true);
    expect(allowed.mismatchPixels).toBe(0);
    expect(allowed.mismatchRatio).toBe(0);
    expect(allowed.maxChannelDelta).toBe(1); // 即使通过也记录最大差
    expect(allowed.maxDeltaPixel).toEqual({ x: 0, y: 0 });
    expect(allowed.mismatchBounds).toBeNull();

    const over = compareRgbaImages(diff2, base, { tolerance: 1 });
    expect(over.passed).toBe(false);
    expect(over.mismatchPixels).toBe(1);
    expect(over.maxChannelDelta).toBe(2);

    const exactTolerance2 = compareRgbaImages(diff2, base, { tolerance: 2 });
    expect(exactTolerance2.passed).toBe(true);
    expect(exactTolerance2.mismatchPixels).toBe(0);
    expect(exactTolerance2.maxChannelDelta).toBe(2);
  });

  test('tolerance 255 允许任意通道差；tolerance 254 对差 255 失败', () => {
    const black = makeImage(1, 1, [0, 0, 0, 0]);
    const white = makeImage(1, 1, [255, 255, 255, 255]);
    const pass = compareRgbaImages(white, black, { tolerance: 255 });
    expect(pass.passed).toBe(true);
    expect(pass.mismatchPixels).toBe(0);
    expect(pass.maxChannelDelta).toBe(255);
    expect(pass.mismatchBounds).toBeNull();

    const fail = compareRgbaImages(white, black, { tolerance: 254 });
    expect(fail.passed).toBe(false);
    expect(fail.mismatchPixels).toBe(1);
    expect(fail.maxChannelDelta).toBe(255);
  });

  test('逐通道检测 R/G/B/A；多通道超差同一像素只计 1 个 mismatch', () => {
    const base = makeImage(4, 1, [100, 100, 100, 100]);
    const actual = cloneImage(base);
    setPixel(actual, 0, 0, [102, 100, 100, 100]); // R +2
    setPixel(actual, 1, 0, [100, 102, 100, 100]); // G +2
    setPixel(actual, 2, 0, [100, 100, 102, 100]); // B +2
    setPixel(actual, 3, 0, [100, 100, 100, 102]); // A +2

    const result = compareRgbaImages(actual, base, { tolerance: 1 });
    expect(result.comparedChannels).toBe(4);
    expect(result.mismatchPixels).toBe(4);
    expect(result.mismatchRatio).toBe(1);
    expect(result.maxChannelDelta).toBe(2);
    expect(result.maxDeltaPixel).toEqual({ x: 0, y: 0 });
    expect(result.mismatchBounds).toEqual({ minX: 0, minY: 0, maxX: 3, maxY: 0 });

    const ignored = compareRgbaImages(actual, base, { tolerance: 1, ignoreAlpha: true });
    expect(ignored.comparedChannels).toBe(3);
    expect(ignored.mismatchPixels).toBe(3);
    expect(ignored.mismatchRatio).toBe(0.75);
    expect(ignored.maxChannelDelta).toBe(2);
    expect(ignored.maxDeltaPixel).toEqual({ x: 0, y: 0 });
    expect(ignored.mismatchBounds).toEqual({ minX: 0, minY: 0, maxX: 2, maxY: 0 });
  });

  test('ignoreAlpha：仅 alpha 不同默认失败，忽略时通过且不进入通道差统计', () => {
    const expected = makeImage(1, 1, [10, 20, 30, 40]);
    const actual = makeImage(1, 1, [10, 20, 30, 200]); // alpha 差 160

    const strict = compareRgbaImages(actual, expected);
    expect(strict.passed).toBe(false);
    expect(strict.mismatchPixels).toBe(1);
    expect(strict.maxChannelDelta).toBe(160);
    expect(strict.maxDeltaPixel).toEqual({ x: 0, y: 0 });

    const ignored = compareRgbaImages(actual, expected, { ignoreAlpha: true });
    expect(ignored.passed).toBe(true);
    expect(ignored.comparedChannels).toBe(3);
    expect(ignored.mismatchPixels).toBe(0);
    expect(ignored.mismatchRatio).toBe(0);
    expect(ignored.maxChannelDelta).toBe(0);
    expect(ignored.maxDeltaPixel).toBeNull();
    expect(ignored.mismatchBounds).toBeNull();

    // ignoreAlpha 仍检测 RGB 差异
    const rgbDiff = compareRgbaImages(actual, makeImage(1, 1, [10, 20, 31, 40]), {
      ignoreAlpha: true,
    });
    expect(rgbDiff.passed).toBe(false);
    expect(rgbDiff.mismatchPixels).toBe(1);
    expect(rgbDiff.maxChannelDelta).toBe(1);
  });
});

// ── 阈值 ───────────────────────────────────────────────────────────────────

describe('maxMismatchPixels / maxMismatchRatio 阈值', () => {
  test('maxMismatchPixels：允许 N 个通过，N+1 个失败；同一像素多通道只计一次', () => {
    const base = makeImage(4, 1, [0, 0, 0, 0]);
    const actual = withPixels(base, [
      [0, 0, [10, 20, 30, 40]],
      [2, 0, [1, 0, 0, 0]],
    ]);
    // 像素 0 四通道都不同，仍只计 1 个 mismatch；像素 2 计 1 个；共 2/4。
    const strict = compareRgbaImages(actual, base);
    expect(strict.mismatchPixels).toBe(2);
    expect(strict.mismatchRatio).toBe(0.5);
    expect(strict.maxChannelDelta).toBe(40);
    expect(strict.passed).toBe(false);

    expect(compareRgbaImages(actual, base, { maxMismatchPixels: 1 }).passed).toBe(false);
    expect(compareRgbaImages(actual, base, { maxMismatchPixels: 2 }).passed).toBe(true);
    expect(compareRgbaImages(actual, base, { maxMismatchPixels: 3 }).passed).toBe(true);
    expect(compareRgbaImages(actual, base, { maxMismatchPixels: 2 }).thresholds).toEqual({
      tolerance: 0,
      maxMismatchPixels: 2,
      maxMismatchRatio: 1,
    });
  });

  test('maxMismatchRatio 与 maxMismatchPixels 同时生效：缺省 maxMismatchPixels = 0', () => {
    const base = makeImage(4, 1, [0, 0, 0, 0]);
    const actual = withChannelDelta(base, 1, 0, 0, 1); // 1/4 = 0.25

    // 只设置 ratio：仍受缺省 maxMismatchPixels = 0 限制 → 失败
    const ratioOnly = compareRgbaImages(actual, base, { maxMismatchRatio: 0.25 });
    expect(ratioOnly.mismatchPixels).toBe(1);
    expect(ratioOnly.mismatchRatio).toBe(0.25);
    expect(ratioOnly.thresholds).toEqual({
      tolerance: 0,
      maxMismatchPixels: 0,
      maxMismatchRatio: 0.25,
    });
    expect(ratioOnly.passed).toBe(false);

    // 只设置 maxMismatchPixels：ratio 缺省 1 → 通过
    expect(compareRgbaImages(actual, base, { maxMismatchPixels: 1 }).passed).toBe(true);

    // 两者同时给出且都满足（边界相等）→ 通过
    const bothPass = compareRgbaImages(actual, base, {
      maxMismatchPixels: 1,
      maxMismatchRatio: 0.25,
    });
    expect(bothPass.passed).toBe(true);
    expect(bothPass.thresholds).toEqual({
      tolerance: 0,
      maxMismatchPixels: 1,
      maxMismatchRatio: 0.25,
    });

    // 像素数满足但比例不满足 → 失败
    const ratioFail = compareRgbaImages(actual, base, {
      maxMismatchPixels: 1,
      maxMismatchRatio: 0.25 - 1e-9,
    });
    expect(ratioFail.passed).toBe(false);

    // 比例满足但像素数不满足 → 失败（8 像素中 2 个不一致，ratio=0.25）
    const eight = makeImage(8, 1, [0, 0, 0, 0]);
    const twoOfEight = withPixels(eight, [
      [0, 0, [1, 0, 0, 0]],
      [7, 0, [1, 0, 0, 0]],
    ]);
    const ratioOkPixelsFail = compareRgbaImages(twoOfEight, eight, {
      maxMismatchPixels: 1,
      maxMismatchRatio: 0.25,
    });
    expect(ratioOkPixelsFail.mismatchPixels).toBe(2);
    expect(ratioOkPixelsFail.mismatchRatio).toBe(0.25);
    expect(ratioOkPixelsFail.passed).toBe(false);

    // 像素数满足但比例不满足
    const pixelsOkRatioFail = compareRgbaImages(twoOfEight, eight, {
      maxMismatchPixels: 10,
      maxMismatchRatio: 0.2,
    });
    expect(pixelsOkRatioFail.passed).toBe(false);
  });

  test('比例边界：3 像素 1 不一致与 1/3 阈值比较、全不一致 ratio 1', () => {
    const base = makeImage(3, 1, [0, 0, 0, 0]);
    const actual = withChannelDelta(base, 2, 0, 1, 1);
    const result = compareRgbaImages(actual, base, {
      maxMismatchPixels: 1,
      maxMismatchRatio: 1 / 3,
    });
    expect(result.mismatchRatio).toBe(1 / 3);
    expect(result.passed).toBe(true);

    const tooStrict = compareRgbaImages(actual, base, {
      maxMismatchPixels: 1,
      maxMismatchRatio: 0.33,
    });
    expect(tooStrict.passed).toBe(false);

    const allDifferent = withPixels(base, [
      [0, 0, [1, 0, 0, 0]],
      [1, 0, [1, 0, 0, 0]],
      [2, 0, [1, 0, 0, 0]],
    ]);
    expect(
      compareRgbaImages(allDifferent, base, {
        maxMismatchPixels: 3,
        maxMismatchRatio: 1,
      }).passed,
    ).toBe(true);
    expect(
      compareRgbaImages(allDifferent, base, {
        maxMismatchPixels: 3,
        maxMismatchRatio: 0.999,
      }).passed,
    ).toBe(false);
  });

  test('tolerance 参与不一致判定后再应用像素 / 比例阈值', () => {
    const base = makeImage(4, 1, [50, 50, 50, 255]);
    const actual = withPixels(base, [
      [0, 0, [52, 50, 50, 255]], // 差 2 > tolerance 1
      [1, 0, [51, 50, 50, 255]], // 差 1 <= tolerance 1
    ]);
    const result = compareRgbaImages(actual, base, {
      tolerance: 1,
      maxMismatchPixels: 1,
      maxMismatchRatio: 0.25,
    });
    expect(result.mismatchPixels).toBe(1);
    expect(result.mismatchRatio).toBe(0.25);
    expect(result.maxChannelDelta).toBe(2);
    expect(result.maxDeltaPixel).toEqual({ x: 0, y: 0 });
    expect(result.passed).toBe(true);
  });
});

// ── 统计指标 ───────────────────────────────────────────────────────────────

describe('maxChannelDelta / maxDeltaPixel / mismatchBounds / mismatchMask', () => {
  test('maxDeltaPixel 是最大差首次出现的像素（行优先，严格更大才更新）', () => {
    const base = makeImage(5, 3, [100, 100, 100, 255]);
    const actual = withPixels(base, [
      [3, 1, [105, 100, 100, 255]], // delta 5
      [1, 0, [100, 107, 100, 255]], // delta 7 —— 首次最大
      [4, 2, [100, 100, 107, 255]], // delta 7 —— 与最大相同，不更新
      [2, 2, [100, 100, 100, 252]], // delta 3 (alpha)
    ]);
    const result = compareRgbaImages(actual, base);
    expect(result.maxChannelDelta).toBe(7);
    expect(result.maxDeltaPixel).toEqual({ x: 1, y: 0 });
    expect(result.mismatchPixels).toBe(4);
    expect(result.mismatchBounds).toEqual({ minX: 1, minY: 0, maxX: 4, maxY: 2 });
  });

  test('maxChannelDelta 记录未超过 tolerance 的最大差；差异只在 alpha 且忽略时不计', () => {
    const base = makeImage(3, 1, [50, 50, 50, 250]);
    const actual = withPixels(base, [
      [0, 0, [52, 50, 50, 250]], // R delta 2
      [1, 0, [50, 50, 50, 240]], // A delta 10
      [2, 0, [50, 50, 50, 250]],
    ]);
    const full = compareRgbaImages(actual, base, { tolerance: 20 });
    expect(full.passed).toBe(true);
    expect(full.mismatchPixels).toBe(0);
    expect(full.maxChannelDelta).toBe(10);
    expect(full.maxDeltaPixel).toEqual({ x: 1, y: 0 });
    expect(full.mismatchBounds).toBeNull();

    const ignored = compareRgbaImages(actual, base, { tolerance: 20, ignoreAlpha: true });
    expect(ignored.passed).toBe(true);
    expect(ignored.maxChannelDelta).toBe(2);
    expect(ignored.maxDeltaPixel).toEqual({ x: 0, y: 0 });
  });

  test('mismatchBounds 包含端点：单像素 / 整行 / 整列 / 角落 / 对角线（非方图）', () => {
    const base = makeImage(4, 3, [0, 0, 0, 255]);
    const changed: Rgba = [1, 0, 0, 255];
    const cases: readonly {
      readonly label: string;
      readonly points: readonly (readonly [number, number])[];
      readonly bounds: { readonly minX: number; readonly minY: number; readonly maxX: number; readonly maxY: number };
    }[] = [
      {
        label: '左上角单像素',
        points: [[0, 0]],
        bounds: { minX: 0, minY: 0, maxX: 0, maxY: 0 },
      },
      {
        label: '右下角单像素',
        points: [[3, 2]],
        bounds: { minX: 3, minY: 2, maxX: 3, maxY: 2 },
      },
      {
        label: '顶行两端（y 恒为 0）',
        points: [
          [0, 0],
          [3, 0],
        ],
        bounds: { minX: 0, minY: 0, maxX: 3, maxY: 0 },
      },
      {
        label: '左列两端（x 恒为 0）',
        points: [
          [0, 0],
          [0, 2],
        ],
        bounds: { minX: 0, minY: 0, maxX: 0, maxY: 2 },
      },
      {
        label: '对角点',
        points: [
          [3, 0],
          [1, 2],
        ],
        bounds: { minX: 1, minY: 0, maxX: 3, maxY: 2 },
      },
    ];
    for (const entry of cases) {
      const actual = withPixels(
        base,
        entry.points.map(([x, y]) => [x, y, changed] as const),
      );
      const result = compareRgbaImages(actual, base);
      expect(result.mismatchPixels).toBe(entry.points.length);
      expect(result.mismatchBounds).toEqual(entry.bounds);
    }
  });

  test('mismatchMask：仅不一致像素为 1，长度 totalPixels，匹配时全 0', () => {
    const base = makeImage(4, 3, [0, 0, 0, 255]);
    const actual = withPixels(base, [
      [0, 0, [1, 0, 0, 255]], // index 0
      [2, 1, [1, 0, 0, 255]], // index 6
      [3, 2, [1, 0, 0, 255]], // index 11
    ]);
    const result = compareRgbaImages(actual, base, { includeMismatchMask: true });
    expect(result.mismatchPixels).toBe(3);
    expect(result.mismatchBounds).toEqual({ minX: 0, minY: 0, maxX: 3, maxY: 2 });
    const mask = result.mismatchMask;
    expect(mask).toBeInstanceOf(Uint8Array);
    if (mask === undefined) throw new Error('missing mask');
    expect(mask.length).toBe(12);
    const expectedMask = new Array<number>(12).fill(0);
    expectedMask[0] = 1;
    expectedMask[6] = 1;
    expectedMask[11] = 1;
    expect(Array.from(mask)).toEqual(expectedMask);

    const identical = compareRgbaImages(base, base, { includeMismatchMask: true });
    expect(identical.mismatchMask).toBeInstanceOf(Uint8Array);
    expect(Array.from(identical.mismatchMask ?? [])).toEqual(new Array<number>(12).fill(0));
    expect(identical.mismatchBounds).toBeNull();
  });
});

// ── 尺寸不匹配语义 ─────────────────────────────────────────────────────────

describe('尺寸不匹配语义', () => {
  test('dimensionsMatch: false、passed: false；所有实际像素计为不一致，通道差为 null', () => {
    const actual = makeImage(2, 3, [10, 20, 30, 40]);
    const expected = makeImage(3, 2, [10, 20, 30, 40]);
    const result = compareRgbaImages(actual, expected, {
      tolerance: 5,
      maxMismatchPixels: 100,
      maxMismatchRatio: 1,
      includeMismatchMask: true,
    });

    expect(result.passed).toBe(false); // 即使阈值极宽，尺寸不匹配也永不通过
    expect(result.dimensionsMatch).toBe(false);
    expect(result.width).toBe(2);
    expect(result.height).toBe(3);
    expect(result.expectedWidth).toBe(3);
    expect(result.expectedHeight).toBe(2);
    expect(result.totalPixels).toBe(6);
    expect(result.comparedChannels).toBe(4);
    expect(result.mismatchPixels).toBe(6);
    expect(result.mismatchRatio).toBe(1);
    expect(result.maxChannelDelta).toBeNull();
    expect(result.maxDeltaPixel).toBeNull();
    expect(result.mismatchBounds).toEqual({ minX: 0, minY: 0, maxX: 1, maxY: 2 });
    expect(result.thresholds).toEqual({
      tolerance: 5,
      maxMismatchPixels: 100,
      maxMismatchRatio: 1,
    });
    expect(result.mismatchMask).toBeInstanceOf(Uint8Array);
    expect(Array.from(result.mismatchMask ?? [])).toEqual(new Array<number>(6).fill(1));

    // ignoreAlpha 仍反映在 comparedChannels
    const ignored = compareRgbaImages(actual, expected, { ignoreAlpha: true });
    expect(ignored.dimensionsMatch).toBe(false);
    expect(ignored.comparedChannels).toBe(3);
    expect(ignored.maxChannelDelta).toBeNull();
    expect(ignored.passed).toBe(false);
  });

  test('仅宽度或仅高度不同同样按尺寸不匹配处理；imagesEqual 返回 false 不抛错', () => {
    const actual = makeImage(2, 2, [1, 2, 3, 4]);
    const wider = makeImage(3, 2, [1, 2, 3, 4]);
    const taller = makeImage(2, 3, [1, 2, 3, 4]);

    const widthResult = compareRgbaImages(actual, wider);
    expect(widthResult.dimensionsMatch).toBe(false);
    expect(widthResult.mismatchPixels).toBe(4); // 实际图像 2×2
    expect(widthResult.mismatchBounds).toEqual({ minX: 0, minY: 0, maxX: 1, maxY: 1 });
    expect(widthResult.expectedWidth).toBe(3);
    expect(widthResult.expectedHeight).toBe(2);

    const heightResult = compareRgbaImages(actual, taller);
    expect(heightResult.dimensionsMatch).toBe(false);
    expect(heightResult.mismatchPixels).toBe(4);
    expect(heightResult.expectedWidth).toBe(2);
    expect(heightResult.expectedHeight).toBe(3);

    expect(imagesEqual(actual, wider)).toBe(false);
    expect(imagesEqual(actual, taller)).toBe(false);
    expect(
      imagesEqual(actual, wider, { tolerance: 255, ignoreAlpha: true }),
    ).toBe(false);
  });
});

// ── imagesEqual ────────────────────────────────────────────────────────────

describe('imagesEqual', () => {
  test('相同为 true；有差异为 false；tolerance / ignoreAlpha 生效', () => {
    const base = makeImage(2, 1, [10, 20, 30, 40]);
    const diffRgb = withChannelDelta(base, 0, 0, 1, 1);
    const diffAlpha = withChannelDelta(base, 1, 0, 3, 50);
    const diffTwo = withChannelDelta(base, 0, 0, 0, 2);

    expect(imagesEqual(base, cloneImage(base))).toBe(true);
    expect(imagesEqual(diffRgb, base)).toBe(false);
    expect(imagesEqual(diffRgb, base, { tolerance: 1 })).toBe(true);
    expect(imagesEqual(diffTwo, base, { tolerance: 1 })).toBe(false);
    expect(imagesEqual(diffAlpha, base)).toBe(false);
    expect(imagesEqual(diffAlpha, base, { ignoreAlpha: true })).toBe(true);
    expect(imagesEqual(diffAlpha, base, { ignoreAlpha: false })).toBe(false);
  });
});

// ── encodeGoldenImagePng ───────────────────────────────────────────────────

describe('encodeGoldenImagePng', () => {
  test('2×2 RGBA：合法 PNG 结构、IHDR 宽高与 color type 6、IDAT stored block、像素一致', () => {
    const image = makeImage(2, 2, [0, 0, 0, 0]);
    setPixel(image, 0, 0, [255, 0, 0, 255]);
    setPixel(image, 1, 0, [0, 255, 0, 255]);
    setPixel(image, 0, 1, [0, 0, 255, 255]);
    setPixel(image, 1, 1, [255, 255, 255, 128]);

    const png = encodeGoldenImagePng(image);
    const parsed = parsePng(png);
    expect(parsed.signature).toEqual(PNG_SIGNATURE);
    expect(parsed.chunks.map((chunk) => chunk.type)).toEqual(['IHDR', 'IDAT', 'IEND']);
    for (const chunk of parsed.chunks) {
      expect(chunk.crc).toBe(computeCrc32(chunk.crcInput));
    }
    const ihdr = parsed.chunks[0]?.data;
    if (ihdr === undefined) throw new Error('missing IHDR');
    expect(readUint32BE(ihdr, 0)).toBe(2);
    expect(readUint32BE(ihdr, 4)).toBe(2);
    expect(Array.from(ihdr.subarray(8))).toEqual([8, 6, 0, 0, 0]);

    // IDAT 是 zlib stored deflate 流：0x78 0x01 + 单一 BFINAL stored block + Adler32。
    const idat = parsed.idat;
    expect(idat[0]).toBe(0x78);
    expect(idat[1]).toBe(0x01);
    const rawLength = 2 * (1 + 2 * 4);
    expect(idat[2]).toBe(0x01);
    expect(readUint16LE(idat, 3)).toBe(rawLength);
    expect(readUint16LE(idat, 5)).toBe(~rawLength & 0xffff);
    const raw = inflateZlib(idat);
    expect(readUint32BE(idat, idat.length - 4)).toBe(computeAdler32(raw));

    const decoded = decodePngRgba8(png);
    expect(decoded.width).toBe(2);
    expect(decoded.height).toBe(2);
    expect(Array.from(decoded.rgba)).toEqual(Array.from(image.data));
  });

  test('1×1 最小图像与确定性输出（相同输入相同字节、不同输入不同字节）', () => {
    const image = makeImage(1, 1, [9, 8, 7, 6]);
    const first = encodeGoldenImagePng(image);
    const second = encodeGoldenImagePng(image);
    expect(Array.from(second)).toEqual(Array.from(first));
    const decoded = decodePngRgba8(first);
    expect(decoded.width).toBe(1);
    expect(decoded.height).toBe(1);
    expect(Array.from(decoded.rgba)).toEqual([9, 8, 7, 6]);

    const changed = makeImage(1, 1, [9, 8, 7, 7]);
    expect(Array.from(encodeGoldenImagePng(changed))).not.toEqual(Array.from(first));
    expect(Array.from(decodePngRgba8(encodeGoldenImagePng(changed)).rgba)).toEqual([9, 8, 7, 7]);
  });

  test('大于 65535 字节的扫描线拆成多个 stored blocks 且全部像素可还原', () => {
    const width = 256;
    const height = 64;
    const data = new Uint8Array(width * height * 4);
    for (let index = 0; index < data.length; index += 1) {
      data[index] = (index * 31 + (index >> 8) * 17) & 0xff;
    }
    const image: RgbaImage = { width, height, data };
    const png = encodeGoldenImagePng(image);
    const parsed = parsePng(png);
    expect(parsed.chunks.map((chunk) => chunk.type)).toEqual(['IHDR', 'IDAT', 'IEND']);
    const idat = parsed.idat;
    expect(idat[0]).toBe(0x78);
    expect(idat[1]).toBe(0x01);
    expect(idat[2]).toBe(0x00); // 非 final stored block
    expect(readUint16LE(idat, 3)).toBe(0xffff);
    expect(readUint16LE(idat, 5)).toBe(0x0000);
    const secondBlockOffset = 2 + 5 + 0xffff;
    const rawLength = height * (1 + width * 4);
    const remainder = rawLength - 0xffff;
    expect(idat[secondBlockOffset]).toBe(0x01); // final stored block
    expect(readUint16LE(idat, secondBlockOffset + 1)).toBe(remainder);
    expect(readUint16LE(idat, secondBlockOffset + 3)).toBe(~remainder & 0xffff);

    const decoded = decodePngRgba8(png);
    expect(decoded.width).toBe(width);
    expect(decoded.height).toBe(height);
    expect(Array.from(decoded.rgba)).toEqual(Array.from(data));
  });

  test('非法图像 → INVALID_ARGUMENT + hint；Buffer 数据合法', () => {
    expectInvalidArgument(() => encodeGoldenImagePng(asImage(null)));
    expectInvalidArgument(() => encodeGoldenImagePng(asImage({ width: 0, height: 1, data: new Uint8Array(0) })));
    expectInvalidArgument(() => encodeGoldenImagePng(asImage({ width: 2, height: 2, data: new Uint8Array(4) })));
    expectInvalidArgument(() => encodeGoldenImagePng(asImage({ width: 1, height: 1, data: [1, 2, 3, 4] })));

    const bufferImage: RgbaImage = { width: 1, height: 1, data: Buffer.from([1, 2, 3, 4]) };
    const arrayImage: RgbaImage = { width: 1, height: 1, data: new Uint8Array([1, 2, 3, 4]) };
    expect(Array.from(encodeGoldenImagePng(bufferImage))).toEqual(
      Array.from(encodeGoldenImagePng(arrayImage)),
    );
  });
});

// ── hashRgbaImage ──────────────────────────────────────────────────────────

describe('hashRgbaImage', () => {
  test('已知小图向量（FNV-1a 64-bit，尺寸 8 字节大端 + data）', () => {
    expect(hashRgbaImage(makeImage(1, 1, [0, 0, 0, 0]))).toBe('6b4383ad66301ed5');
    expect(hashRgbaImage(makeImage(1, 1, [1, 2, 3, 4]))).toBe('dc986ba519c7833d');
    const twoByTwo = makeImage(2, 2, [0, 0, 0, 0]);
    setPixel(twoByTwo, 0, 0, [255, 0, 0, 255]);
    setPixel(twoByTwo, 1, 0, [0, 255, 0, 255]);
    setPixel(twoByTwo, 0, 1, [0, 0, 255, 255]);
    setPixel(twoByTwo, 1, 1, [255, 255, 255, 128]);
    expect(hashRgbaImage(twoByTwo)).toBe('d872b76b0b4f3140');
  });

  test('与独立 BigInt 参考实现一致；输出固定 16 位小写十六进制', () => {
    const image = makeImage(3, 2, [0, 0, 0, 0]);
    for (let index = 0; index < image.data.length; index += 1) {
      image.data[index] = (index * 53 + 7) & 0xff;
    }
    const hash = hashRgbaImage(image);
    expect(hash).toMatch(/^[0-9a-f]{16}$/);
    expect(hash).toBe(referenceFnv1a64(image));
  });

  test('确定性：同图 / 副本同 hash；尺寸、任一通道单字节变化都改变 hash', () => {
    const image = makeImage(2, 2, [10, 20, 30, 40]);
    const hash = hashRgbaImage(image);
    expect(hashRgbaImage(cloneImage(image))).toBe(hash);
    expect(hashRgbaImage({ width: 2, height: 2, data: Buffer.from(image.data) })).toBe(hash);

    for (let channel = 0; channel < 4; channel += 1) {
      const changed = cloneImage(image);
      changed.data[0] = ((changed.data[0] as number) + 1) & 0xff;
      if (channel > 0) {
        // 恢复第 0 字节后再改目标通道，确保各通道单独变化
        changed.data[0] = image.data[0] as number;
        changed.data[channel] = ((changed.data[channel] as number) + 1) & 0xff;
      }
      expect(hashRgbaImage(changed)).not.toBe(hash);
    }

    // 尺寸参与哈希：相同 16 字节数据、不同尺寸 → 不同 hash
    const raw = new Uint8Array(16);
    for (let index = 0; index < raw.length; index += 1) raw[index] = index;
    const shape1 = hashRgbaImage({ width: 1, height: 4, data: new Uint8Array(raw) });
    const shape2 = hashRgbaImage({ width: 2, height: 2, data: new Uint8Array(raw) });
    const shape3 = hashRgbaImage({ width: 4, height: 1, data: new Uint8Array(raw) });
    expect(new Set([shape1, shape2, shape3]).size).toBe(3);
  });

  test('非法图像 → INVALID_ARGUMENT + hint；不修改输入', () => {
    const image = makeImage(2, 2, [1, 2, 3, 4]);
    const snapshot = new Uint8Array(image.data);
    hashRgbaImage(image);
    expect(Array.from(image.data)).toEqual(Array.from(snapshot));

    expectInvalidArgument(() => hashRgbaImage(asImage(null)));
    expectInvalidArgument(() => hashRgbaImage(asImage({ width: 2, height: 2, data: new Uint8Array(15) })));
    expectInvalidArgument(() => hashRgbaImage(asImage({ width: -1, height: 2, data: new Uint8Array(8) })));
    expectInvalidArgument(() => hashRgbaImage(asImage({ width: 2, height: 2, data: [0, 0, 0, 0] })));
  });
});

// ── formatGoldenImageComparison ───────────────────────────────────────────

describe('formatGoldenImageComparison', () => {
  test('失败报告包含关键信息且格式确定', () => {
    const base = makeImage(2, 2, [0, 0, 0, 255]);
    const actual = withPixels(base, [[1, 0, [5, 0, 0, 255]]]);
    const result = compareRgbaImages(actual, base, { tolerance: 1 });
    const text = formatGoldenImageComparison(result);
    expect(text).toBe(
      [
        'golden-image comparison: failed',
        '  dimensions: actual 2x2, expected 2x2 (match)',
        '  channels: 4, tolerance: 1',
        '  mismatch: 1/4 (ratio 0.25); thresholds: maxMismatchPixels=0, maxMismatchRatio=1',
        '  maxChannelDelta: 5 at (1, 0)',
        '  mismatchBounds: [1,0]-[1,0]',
      ].join('\n'),
    );
    expect(formatGoldenImageComparison(result)).toBe(text);
    expect(text).not.toMatch(/\d{4}-\d{2}-\d{2}/);
  });

  test('通过报告与尺寸不匹配报告', () => {
    const image = makeImage(2, 1, [1, 2, 3, 4]);
    const passed = compareRgbaImages(image, cloneImage(image), {
      tolerance: 2,
      ignoreAlpha: true,
    });
    expect(formatGoldenImageComparison(passed)).toBe(
      [
        'golden-image comparison: passed',
        '  dimensions: actual 2x1, expected 2x1 (match)',
        '  channels: 3, tolerance: 2',
        '  mismatch: 0/2 (ratio 0); thresholds: maxMismatchPixels=0, maxMismatchRatio=1',
        '  maxChannelDelta: 0',
        '  mismatchBounds: none',
      ].join('\n'),
    );

    const smaller = makeImage(1, 3, [1, 2, 3, 4]);
    const mismatch = compareRgbaImages(image, smaller);
    const text = formatGoldenImageComparison(mismatch);
    expect(text).toContain('golden-image comparison: failed');
    expect(text).toContain('actual 2x1, expected 1x3 (mismatch)');
    expect(text).toContain('mismatch: 2/2 (ratio 1)');
    expect(text).toContain('maxChannelDelta: none');
    expect(text).toContain('mismatchBounds: [0,0]-[1,0]');
    expect(text).toContain('note: dimension mismatch');
    expect(text).toContain('channel deltas not computed');
  });

  test('格式化不修改结果对象（含 mask 的引用保持不变）', () => {
    const base = makeImage(2, 1, [0, 0, 0, 255]);
    const result: GoldenImageComparisonResult = compareRgbaImages(base, base, {
      includeMismatchMask: true,
    });
    const before = formatGoldenImageComparison(result);
    formatGoldenImageComparison(result);
    expect(result.mismatchMask).toBeInstanceOf(Uint8Array);
    expect(formatGoldenImageComparison(result)).toBe(before);
  });
});
