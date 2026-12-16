/**
 * 纯 TypeScript PNG 编码器（RGBA8，ADR-0020 §2）。
 *
 * 约束：
 * - 不引入第三方依赖、不依赖 Node `zlib`（浏览器 / 小游戏 / Bun 均可用）；
 * - 输出合法 PNG：8-bit RGBA（color type 6，bit depth 8，compression 0，filter 0，
 *   interlace 0）；每行前加 filter byte 0；IDAT 使用 zlib stored deflate blocks
 *   （每块 ≤ 65535 字节，BFINAL 最后块；zlib header 0x78 0x01 + Adler32）；
 *   每个 chunk 的 CRC32 使用 PNG 多项式 0xEDB88320；
 * - 输出确定性；尺寸非法或数据长度不符抛 `INVALID_ARGUMENT`。
 *
 * 代价：stored deflate 不压缩，文件体积大于压缩 PNG；对截图 / 测试足够，后续可在有
 * 实测与依赖审查后替换压缩实现。
 */

import { assertArgument } from '@ventogame/core';

const PNG_SIGNATURE: readonly number[] = Object.freeze([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

/** PNG IHDR 宽 / 高字段是 32 位无符号整数，但规范上限为 2^31 - 1。 */
const MAX_PNG_DIMENSION = 0x7fffffff;
/** stored deflate block 的 LEN 字段上限（16 位无符号整数）。 */
const STORED_BLOCK_MAX_BYTES = 0xffff;
const ADLER32_MOD = 65521;

function buildCrc32Table(): Uint32Array {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) !== 0 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
}

const CRC32_TABLE = buildCrc32Table();

function crc32Update(previous: number, bytes: Uint8Array): number {
  let crc = previous;
  for (let index = 0; index < bytes.length; index += 1) {
    const byte = bytes[index] as number;
    crc = (CRC32_TABLE[(crc ^ byte) & 0xff] as number) ^ (crc >>> 8);
  }
  return crc >>> 0;
}

function asciiBytes(text: string): Uint8Array {
  const bytes = new Uint8Array(text.length);
  for (let index = 0; index < text.length; index += 1) {
    bytes[index] = text.charCodeAt(index) & 0xff;
  }
  return bytes;
}

function writeUint32BE(target: Uint8Array, offset: number, value: number): void {
  target[offset] = (value >>> 24) & 0xff;
  target[offset + 1] = (value >>> 16) & 0xff;
  target[offset + 2] = (value >>> 8) & 0xff;
  target[offset + 3] = value & 0xff;
}

function adler32(bytes: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let index = 0; index < bytes.length; index += 1) {
    a += bytes[index] as number;
    if (a >= ADLER32_MOD) a -= ADLER32_MOD;
    b += a;
    if (b >= ADLER32_MOD) b -= ADLER32_MOD;
  }
  return ((b << 16) | a) >>> 0;
}

function encodeChunk(type: string, data: Uint8Array): Uint8Array {
  const typeBytes = asciiBytes(type);
  const chunk = new Uint8Array(4 + typeBytes.length + data.length + 4);
  writeUint32BE(chunk, 0, data.length);
  chunk.set(typeBytes, 4);
  chunk.set(data, 8);
  const crc = crc32Update(crc32Update(0xffffffff, typeBytes), data) ^ 0xffffffff;
  writeUint32BE(chunk, 8 + data.length, crc >>> 0);
  return chunk;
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

/**
 * 把每行带 filter byte 0 的原始扫描线编码为 zlib 流（stored deflate blocks）。
 */
function encodeZlibStored(raw: Uint8Array): Uint8Array {
  const blockCount = Math.max(1, Math.ceil(raw.length / STORED_BLOCK_MAX_BYTES));
  const output = new Uint8Array(2 + raw.length + blockCount * 5 + 4);
  let offset = 0;
  // zlib header：CMF=0x78（deflate, 32K window），FLG=0x01（无字典，FCHECK 使 0x7801 % 31 == 0）。
  output[offset] = 0x78;
  output[offset + 1] = 0x01;
  offset += 2;

  let rawOffset = 0;
  while (rawOffset < raw.length) {
    const length = Math.min(STORED_BLOCK_MAX_BYTES, raw.length - rawOffset);
    const isFinal = rawOffset + length >= raw.length;
    output[offset] = isFinal ? 0x01 : 0x00; // BFINAL | BTYPE=00 (stored)
    offset += 1;
    output[offset] = length & 0xff;
    output[offset + 1] = (length >>> 8) & 0xff;
    offset += 2;
    const nlen = ~length & 0xffff;
    output[offset] = nlen & 0xff;
    output[offset + 1] = (nlen >>> 8) & 0xff;
    offset += 2;
    output.set(raw.subarray(rawOffset, rawOffset + length), offset);
    offset += length;
    rawOffset += length;
  }

  const checksum = adler32(raw);
  writeUint32BE(output, offset, checksum);
  offset += 4;
  return output.subarray(0, offset);
}

/**
 * 编码 8-bit RGBA PNG 字节。
 *
 * `rgba` 为行优先 RGBA8 数据（长度必须恰好为 `width * height * 4`），第一行是最上一行。
 * 尺寸非法或数据长度不符抛 `INVALID_ARGUMENT`；相同输入产生完全相同的输出字节。
 */
export function encodePngRgba8(width: number, height: number, rgba: Uint8Array): Uint8Array {
  assertArgument(
    typeof width === 'number' &&
      Number.isSafeInteger(width) &&
      width >= 1 &&
      width <= MAX_PNG_DIMENSION,
    `PNG 宽度非法：${String(width)}`,
    `width 必须是 1–${MAX_PNG_DIMENSION} 的整数`,
  );
  assertArgument(
    typeof height === 'number' &&
      Number.isSafeInteger(height) &&
      height >= 1 &&
      height <= MAX_PNG_DIMENSION,
    `PNG 高度非法：${String(height)}`,
    `height 必须是 1–${MAX_PNG_DIMENSION} 的整数`,
  );
  assertArgument(
    rgba instanceof Uint8Array,
    'encodePngRgba8 的 rgba 必须是 Uint8Array',
    '传入 RGBA8 字节数组（行优先，长度 width * height * 4）',
  );

  const expectedBytes = width * height * 4;
  assertArgument(
    Number.isSafeInteger(expectedBytes) && rgba.length === expectedBytes,
    `PNG RGBA8 数据长度 ${rgba.length} 与尺寸 ${width}×${height} 不符（需要 ${String(expectedBytes)} 字节）`,
    '传入 width * height * 4 字节的 RGBA8 数据（行优先）',
  );

  const rowBytes = width * 4;
  const rawRowBytes = rowBytes + 1;
  const raw = new Uint8Array(rawRowBytes * height);
  for (let row = 0; row < height; row += 1) {
    const rawOffset = row * rawRowBytes;
    raw[rawOffset] = 0; // filter type 0 (None)
    raw.set(rgba.subarray(row * rowBytes, (row + 1) * rowBytes), rawOffset + 1);
  }

  const ihdr = new Uint8Array(13);
  writeUint32BE(ihdr, 0, width);
  writeUint32BE(ihdr, 4, height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type: RGBA
  ihdr[10] = 0; // compression method: deflate
  ihdr[11] = 0; // filter method: adaptive
  ihdr[12] = 0; // interlace method: none

  const signature = new Uint8Array(PNG_SIGNATURE);
  const idat = encodeZlibStored(raw);
  const iend = new Uint8Array(0);
  return concatBytes([
    signature,
    encodeChunk('IHDR', ihdr),
    encodeChunk('IDAT', idat),
    encodeChunk('IEND', iend),
  ]);
}
