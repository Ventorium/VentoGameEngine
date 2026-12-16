/**
 * 纯 TypeScript SHA-256 与资源包 checksum 工具。
 *
 * - 零第三方依赖、零宿主 API（不使用 `node:crypto`、WebCrypto、TextEncoder）；
 * - 字符串输入按 UTF-8 编码（见 `utf8.ts`）；
 * - checksum 规范格式为 `sha256:<64 位小写十六进制>`（算法前缀由 manifest 声明，本切片只支持 sha256）。
 */

import { utf8Encode } from './utf8';

/** checksum 算法前缀（manifest 声明的算法）。 */
export const PACK_CHECKSUM_PREFIX = 'sha256:';

/** 支持算法名。 */
export type ChecksumAlgorithm = 'sha256';

/** 解析后的 checksum。 */
export interface ParsedChecksum {
  readonly algorithm: ChecksumAlgorithm;
  /** 64 位小写十六进制摘要。 */
  readonly hex: string;
}

/** checksum 格式/算法错误码。 */
export type ChecksumErrorCode =
  | 'UNSUPPORTED_ALGORITHM'
  | 'INVALID_DIGEST_LENGTH'
  | 'INVALID_DIGEST_CHARACTER';

/** `parseChecksumOrThrow` 抛出的显式错误。 */
export class ChecksumParseError extends Error {
  readonly code: ChecksumErrorCode;

  constructor(code: ChecksumErrorCode, message: string) {
    super(message);
    this.name = 'ChecksumParseError';
    this.code = code;
  }
}

// FIPS 180-4 SHA-256 轮常量（前 64 个素数立方根小数部分的高 32 位）。
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const SHA256_INITIAL = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);

function rotr(value: number, bits: number): number {
  return ((value >>> bits) | (value << (32 - bits))) >>> 0;
}

function compressBlock(hash: Uint32Array, schedule: Uint32Array, padded: Uint8Array, offset: number): void {
  for (let i = 0; i < 16; i += 1) {
    const base = offset + i * 4;
    const b0 = padded[base] ?? 0;
    const b1 = padded[base + 1] ?? 0;
    const b2 = padded[base + 2] ?? 0;
    const b3 = padded[base + 3] ?? 0;
    schedule[i] = ((b0 << 24) | (b1 << 16) | (b2 << 8) | b3) >>> 0;
  }
  for (let i = 16; i < 64; i += 1) {
    const w15 = schedule[i - 15] ?? 0;
    const w2 = schedule[i - 2] ?? 0;
    const w16 = schedule[i - 16] ?? 0;
    const w7 = schedule[i - 7] ?? 0;
    const s0 = (rotr(w15, 7) ^ rotr(w15, 18) ^ (w15 >>> 3)) >>> 0;
    const s1 = (rotr(w2, 17) ^ rotr(w2, 19) ^ (w2 >>> 10)) >>> 0;
    schedule[i] = (w16 + s0 + w7 + s1) >>> 0;
  }

  let a = hash[0] ?? 0;
  let b = hash[1] ?? 0;
  let c = hash[2] ?? 0;
  let d = hash[3] ?? 0;
  let e = hash[4] ?? 0;
  let f = hash[5] ?? 0;
  let g = hash[6] ?? 0;
  let h = hash[7] ?? 0;

  for (let i = 0; i < 64; i += 1) {
    const s1 = (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) >>> 0;
    const ch = ((e & f) ^ (~e & g)) >>> 0;
    const temp1 = (h + s1 + ch + (SHA256_K[i] ?? 0) + (schedule[i] ?? 0)) >>> 0;
    const s0 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) >>> 0;
    const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
    const temp2 = (s0 + maj) >>> 0;

    h = g;
    g = f;
    f = e;
    e = (d + temp1) >>> 0;
    d = c;
    c = b;
    b = a;
    a = (temp1 + temp2) >>> 0;
  }

  hash[0] = ((hash[0] ?? 0) + a) >>> 0;
  hash[1] = ((hash[1] ?? 0) + b) >>> 0;
  hash[2] = ((hash[2] ?? 0) + c) >>> 0;
  hash[3] = ((hash[3] ?? 0) + d) >>> 0;
  hash[4] = ((hash[4] ?? 0) + e) >>> 0;
  hash[5] = ((hash[5] ?? 0) + f) >>> 0;
  hash[6] = ((hash[6] ?? 0) + g) >>> 0;
  hash[7] = ((hash[7] ?? 0) + h) >>> 0;
}

/**
 * 计算 SHA-256 摘要并返回 64 位小写十六进制字符串。
 *
 * @param data 字节数组，或按 UTF-8 编码的字符串。
 */
export function sha256Hex(data: Uint8Array | string): string {
  const bytes = typeof data === 'string' ? utf8Encode(data) : data;
  const hash = new Uint32Array(SHA256_INITIAL);
  const schedule = new Uint32Array(64);

  let offset = 0;
  while (offset + 64 <= bytes.length) {
    compressBlock(hash, schedule, bytes, offset);
    offset += 64;
  }

  const remaining = bytes.length - offset;
  const tailLength = remaining < 56 ? 64 : 128;
  const tail = new Uint8Array(tailLength);
  tail.set(bytes.subarray(offset), 0);
  tail[remaining] = 0x80;

  // 64 位大端消息长度（bit）。实际可处理字节数远小于 2^53。
  const highBits = Math.floor(bytes.length / 0x20000000) >>> 0;
  const lowBits = (bytes.length * 8) >>> 0;
  const lengthOffset = tailLength - 8;
  tail[lengthOffset] = (highBits >>> 24) & 0xff;
  tail[lengthOffset + 1] = (highBits >>> 16) & 0xff;
  tail[lengthOffset + 2] = (highBits >>> 8) & 0xff;
  tail[lengthOffset + 3] = highBits & 0xff;
  tail[lengthOffset + 4] = (lowBits >>> 24) & 0xff;
  tail[lengthOffset + 5] = (lowBits >>> 16) & 0xff;
  tail[lengthOffset + 6] = (lowBits >>> 8) & 0xff;
  tail[lengthOffset + 7] = lowBits & 0xff;

  compressBlock(hash, schedule, tail, 0);
  if (tailLength === 128) compressBlock(hash, schedule, tail, 64);

  let output = '';
  for (let i = 0; i < 8; i += 1) {
    output += ((hash[i] ?? 0) >>> 0).toString(16).padStart(8, '0');
  }
  return output;
}

/** 将字节数组格式化为规范 checksum：`sha256:<hex>`。 */
export function formatSha256Checksum(bytes: Uint8Array): string {
  return `${PACK_CHECKSUM_PREFIX}${sha256Hex(bytes)}`;
}

/**
 * 严格解析 checksum。
 *
 * 规范格式：`sha256:` + 64 位**小写**十六进制（大写、其他算法、长度不符均返回 `null`）。
 */
export function parseChecksum(checksum: string): ParsedChecksum | null {
  if (typeof checksum !== 'string') return null;
  if (!checksum.startsWith(PACK_CHECKSUM_PREFIX)) return null;
  const hex = checksum.slice(PACK_CHECKSUM_PREFIX.length);
  if (hex.length !== 64) return null;
  for (let i = 0; i < hex.length; i += 1) {
    const code = hex.charCodeAt(i);
    const isDigit = code >= 0x30 && code <= 0x39;
    const isLowerHex = code >= 0x61 && code <= 0x66;
    if (!isDigit && !isLowerHex) return null;
  }
  return { algorithm: 'sha256', hex };
}

/**
 * 与 `parseChecksum` 相同的解析，但失败时抛出 `ChecksumParseError`（显式错误）。
 */
export function parseChecksumOrThrow(checksum: string): ParsedChecksum {
  if (typeof checksum !== 'string') {
    throw new ChecksumParseError('INVALID_DIGEST_LENGTH', 'Checksum must be a string');
  }
  if (!checksum.startsWith(PACK_CHECKSUM_PREFIX)) {
    const colon = checksum.indexOf(':');
    if (colon <= 0) {
      throw new ChecksumParseError(
        'UNSUPPORTED_ALGORITHM',
        `Checksum must start with "${PACK_CHECKSUM_PREFIX}"`,
      );
    }
    const algorithm = checksum.slice(0, colon);
    throw new ChecksumParseError(
      'UNSUPPORTED_ALGORITHM',
      `Unsupported checksum algorithm "${algorithm}" (only sha256 is supported)`,
    );
  }
  const hex = checksum.slice(PACK_CHECKSUM_PREFIX.length);
  if (hex.length !== 64) {
    throw new ChecksumParseError(
      'INVALID_DIGEST_LENGTH',
      `sha256 checksum must contain 64 hex characters, got ${hex.length}`,
    );
  }
  for (let i = 0; i < hex.length; i += 1) {
    const code = hex.charCodeAt(i);
    const isDigit = code >= 0x30 && code <= 0x39;
    const isLowerHex = code >= 0x61 && code <= 0x66;
    if (!isDigit && !isLowerHex) {
      throw new ChecksumParseError(
        'INVALID_DIGEST_CHARACTER',
        'sha256 checksum must contain only lowercase hexadecimal characters',
      );
    }
  }
  return { algorithm: 'sha256', hex };
}

/**
 * 校验数据与 checksum 是否一致。
 *
 * checksum 格式非法或算法不支持时返回 `false`（绝不跳过校验）。
 * manifest 校验阶段使用 `parseChecksum` 把非法 checksum 判为无效 manifest（`INVALID_ARGUMENT`）。
 */
export function verifyPackFileChecksum(data: Uint8Array, checksum: string): boolean {
  const parsed = parseChecksum(checksum);
  if (parsed === null) return false;
  const actual = sha256Hex(data);
  let diff = 0;
  for (let i = 0; i < parsed.hex.length; i += 1) {
    diff |= parsed.hex.charCodeAt(i) ^ actual.charCodeAt(i);
  }
  return diff === 0;
}
