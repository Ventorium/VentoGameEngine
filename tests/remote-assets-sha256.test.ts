/**
 * 纯 TS SHA-256、UTF-8 编解码与 checksum 解析/校验测试。
 *
 * 与 `node:crypto` 对照仅用于测试（源码零依赖）；覆盖已知向量、Unicode、空输入、多长度与分块边界。
 */

import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';

import {
  ChecksumParseError,
  PACK_CHECKSUM_PREFIX,
  formatSha256Checksum,
  parseChecksum,
  parseChecksumOrThrow,
  sha256Hex,
  utf8Decode,
  utf8Encode,
  verifyPackFileChecksum,
} from '../packages/remote-assets/src/index';

function nodeSha256Hex(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

describe('sha256Hex 已知向量', () => {
  test('空输入 / "abc" / 448-bit / 896-bit', () => {
    expect(sha256Hex('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(sha256Hex(new Uint8Array(0))).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    );
    expect(sha256Hex('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
    expect(sha256Hex('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq')).toBe(
      '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1',
    );
    expect(sha256Hex('a'.repeat(1_000_000))).toBe(
      'cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0',
    );
  });

  test('55 / 56 / 63 / 64 / 65 字节填充边界', () => {
    for (const length of [54, 55, 56, 57, 63, 64, 65, 119, 120, 127, 128, 129]) {
      const text = 'a'.repeat(length);
      expect(sha256Hex(text)).toBe(nodeSha256Hex(text));
    }
  });

  test('Unicode 字符串按 UTF-8 编码且与 node:crypto 一致', () => {
    const inputs = [
      '中文',
      'héllo wörld',
      '😀🎮',
      '混合 mixed 中文 😀 é',
      '\ud800',
      '\udc00',
      'a\ud83d\ude00b',
    ];
    for (const input of inputs) {
      expect(sha256Hex(input)).toBe(nodeSha256Hex(input));
    }
  });

  test('字节数组多长度与较大输入与 node:crypto 一致', () => {
    for (let length = 0; length <= 260; length += 1) {
      const bytes = new Uint8Array(length);
      for (let i = 0; i < length; i += 1) bytes[i] = (i * 31 + length * 7) & 0xff;
      expect(sha256Hex(bytes)).toBe(nodeSha256Hex(bytes));
    }
    const large = new Uint8Array(100_000);
    for (let i = 0; i < large.length; i += 1) large[i] = (i * 17) & 0xff;
    expect(sha256Hex(large)).toBe(nodeSha256Hex(large));
  });

  test('只传入 Uint8Array 子视图时只哈希视图范围', () => {
    const backing = new Uint8Array([1, 2, 3, 4, 5, 6]);
    const view = backing.subarray(2, 5);
    expect(sha256Hex(view)).toBe(nodeSha256Hex(new Uint8Array([3, 4, 5])));
  });
});

describe('UTF-8 编解码', () => {
  test('字符串编码与 node Buffer 一致，且可往返', () => {
    const samples = ['', 'ascii', '中文', '😀', '混合 mixed 中文 😀 é', '\ud800x'];
    for (const sample of samples) {
      const encoded = utf8Encode(sample);
      expect(Array.from(encoded)).toEqual(Array.from(Buffer.from(sample, 'utf8')));
      expect(utf8Decode(encoded)).toBe(Buffer.from(sample, 'utf8').toString('utf8'));
    }
  });

  test('非法 UTF-8 序列解码为 U+FFFD 而不抛错', () => {
    expect(utf8Decode(new Uint8Array([0xff, 0x61]))).toBe('\ufffda');
    expect(utf8Decode(new Uint8Array([0xc0, 0xaf]))).toBe('\ufffd\ufffd');
    expect(utf8Decode(new Uint8Array([0xe0, 0x80, 0x80]))).toBe('\ufffd');
  });
});

describe('checksum 格式与校验', () => {
  test('PACK_CHECKSUM_PREFIX 与 formatSha256Checksum', () => {
    expect(PACK_CHECKSUM_PREFIX).toBe('sha256:');
    const checksum = formatSha256Checksum(new Uint8Array([1, 2, 3]));
    expect(checksum.startsWith('sha256:')).toBe(true);
    expect(checksum.length).toBe('sha256:'.length + 64);
    expect(checksum).toBe(`sha256:${nodeSha256Hex(new Uint8Array([1, 2, 3]))}`);
  });

  test('parseChecksum 只接受规范小写 sha256:<64hex>', () => {
    const validHex = 'a'.repeat(64);
    expect(parseChecksum(`sha256:${validHex}`)).toEqual({ algorithm: 'sha256', hex: validHex });
    expect(parseChecksum(`sha256:${'A'.repeat(64)}`)).toBeNull();
    expect(parseChecksum(`sha256:${'a'.repeat(63)}`)).toBeNull();
    expect(parseChecksum(`sha256:${'a'.repeat(65)}`)).toBeNull();
    expect(parseChecksum(`sha256:${'g'.repeat(64)}`)).toBeNull();
    expect(parseChecksum(`SHA256:${'a'.repeat(64)}`)).toBeNull();
    expect(parseChecksum(`md5:${'a'.repeat(32)}`)).toBeNull();
    expect(parseChecksum(validHex)).toBeNull();
    expect(parseChecksum('')).toBeNull();
  });

  test('parseChecksumOrThrow 给出显式错误码', () => {
    expect(() => parseChecksumOrThrow('md5:abc')).toThrow(ChecksumParseError);
    try {
      parseChecksumOrThrow('md5:abc');
      throw new Error('unreachable');
    } catch (error) {
      expect(error).toBeInstanceOf(ChecksumParseError);
      if (error instanceof ChecksumParseError) expect(error.code).toBe('UNSUPPORTED_ALGORITHM');
    }
    for (const [input, code] of [
      ['sha256:abc', 'INVALID_DIGEST_LENGTH'],
      [`sha256:${'A'.repeat(64)}`, 'INVALID_DIGEST_CHARACTER'],
      ['nonsense', 'UNSUPPORTED_ALGORITHM'],
    ] as const) {
      try {
        parseChecksumOrThrow(input);
        throw new Error('unreachable');
      } catch (error) {
        expect(error).toBeInstanceOf(ChecksumParseError);
        if (error instanceof ChecksumParseError) expect(error.code).toBe(code);
      }
    }
    expect(parseChecksumOrThrow(`sha256:${'0'.repeat(64)}`)).toEqual({
      algorithm: 'sha256',
      hex: '0'.repeat(64),
    });
  });

  test('verifyPackFileChecksum 校验内容；非法 checksum 返回 false（不跳过校验）', () => {
    const data = new Uint8Array([1, 2, 3, 4]);
    const checksum = formatSha256Checksum(data);
    expect(verifyPackFileChecksum(data, checksum)).toBe(true);
    expect(verifyPackFileChecksum(new Uint8Array([1, 2, 3, 5]), checksum)).toBe(false);
    expect(verifyPackFileChecksum(data, `md5:${'a'.repeat(32)}`)).toBe(false);
    expect(verifyPackFileChecksum(data, `sha256:${'A'.repeat(64)}`)).toBe(false);
    expect(verifyPackFileChecksum(data, '')).toBe(false);
    expect(verifyPackFileChecksum(new Uint8Array(0), formatSha256Checksum(new Uint8Array(0)))).toBe(
      true,
    );
  });
});
