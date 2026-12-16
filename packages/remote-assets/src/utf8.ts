/**
 * 纯 TS UTF-8 编解码。
 *
 * 不依赖 `TextEncoder` / `TextDecoder`（DOM lib 未启用），浏览器 / Bun / 小游戏宿主通用。
 * 编码对孤立代理项按 WHATWG 约定替换为 U+FFFD；解码对非法字节序列替换为 U+FFFD。
 */

/** 将字符串编码为 UTF-8 字节（不依赖宿主 API）。 */
export function utf8Encode(input: string): Uint8Array {
  const bytes: number[] = [];
  for (let index = 0; index < input.length; index += 1) {
    let codePoint = input.charCodeAt(index);
    if (codePoint >= 0xd800 && codePoint <= 0xdbff) {
      const next = index + 1 < input.length ? input.charCodeAt(index + 1) : -1;
      if (next >= 0xdc00 && next <= 0xdfff) {
        codePoint = 0x10000 + ((codePoint - 0xd800) << 10) + (next - 0xdc00);
        index += 1;
      } else {
        codePoint = 0xfffd;
      }
    } else if (codePoint >= 0xdc00 && codePoint <= 0xdfff) {
      codePoint = 0xfffd;
    }

    if (codePoint <= 0x7f) {
      bytes.push(codePoint);
    } else if (codePoint <= 0x7ff) {
      bytes.push(0xc0 | (codePoint >> 6), 0x80 | (codePoint & 0x3f));
    } else if (codePoint <= 0xffff) {
      bytes.push(
        0xe0 | (codePoint >> 12),
        0x80 | ((codePoint >> 6) & 0x3f),
        0x80 | (codePoint & 0x3f),
      );
    } else {
      bytes.push(
        0xf0 | (codePoint >> 18),
        0x80 | ((codePoint >> 12) & 0x3f),
        0x80 | ((codePoint >> 6) & 0x3f),
        0x80 | (codePoint & 0x3f),
      );
    }
  }
  return Uint8Array.from(bytes);
}

/** 将 UTF-8 字节解码为字符串（非法序列替换为 U+FFFD）。 */
export function utf8Decode(bytes: Uint8Array): string {
  let output = '';
  let index = 0;

  const readContinuation = (): number => {
    if (index >= bytes.length) return -1;
    const byte = bytes[index];
    if (byte === undefined || (byte & 0xc0) !== 0x80) return -1;
    index += 1;
    return byte & 0x3f;
  };

  while (index < bytes.length) {
    const first = bytes[index];
    if (first === undefined) break;
    index += 1;

    if (first <= 0x7f) {
      output += String.fromCharCode(first);
      continue;
    }

    if (first >= 0xc2 && first <= 0xdf) {
      const second = readContinuation();
      if (second < 0) {
        output += '\ufffd';
        continue;
      }
      const codePoint = ((first & 0x1f) << 6) | second;
      output += String.fromCharCode(codePoint);
      continue;
    }

    if (first >= 0xe0 && first <= 0xef) {
      const second = readContinuation();
      const third = second < 0 ? -1 : readContinuation();
      if (second < 0 || third < 0) {
        output += '\ufffd';
        continue;
      }
      const codePoint = ((first & 0x0f) << 12) | (second << 6) | third;
      if (codePoint < 0x800 || (codePoint >= 0xd800 && codePoint <= 0xdfff)) {
        output += '\ufffd';
        continue;
      }
      output += String.fromCharCode(codePoint);
      continue;
    }

    if (first >= 0xf0 && first <= 0xf4) {
      const second = readContinuation();
      const third = second < 0 ? -1 : readContinuation();
      const fourth = third < 0 ? -1 : readContinuation();
      if (second < 0 || third < 0 || fourth < 0) {
        output += '\ufffd';
        continue;
      }
      const codePoint =
        ((first & 0x07) << 18) | (second << 12) | (third << 6) | fourth;
      if (codePoint < 0x10000 || codePoint > 0x10ffff) {
        output += '\ufffd';
        continue;
      }
      const adjusted = codePoint - 0x10000;
      output += String.fromCharCode(0xd800 + (adjusted >> 10), 0xdc00 + (adjusted & 0x3ff));
      continue;
    }

    output += '\ufffd';
  }

  return output;
}
