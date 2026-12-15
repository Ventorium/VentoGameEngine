/**
 * 剥离 WASM 模块中的 `global` 类型导出。
 *
 * ## 为什么需要
 *
 * Rust 的 `wasm32-unknown-unknown` cdylib 默认会导出 `__data_end` 与 `__heap_base`
 * 两个 **WebAssembly.Global**。而微信小游戏官方文档明确：
 *
 * > export 支持函数、Memory、Table，**iOS 平台暂不支持 Global**
 *
 * 因此产物中不允许出现 global 导出（`docs/adr/0003-rust-wasm-handwritten-c-abi.md`）。
 *
 * ## 做法
 *
 * 只重写 **Export Section（id = 7）**，过滤掉 `kind === 0x03` 的条目。
 * Global Section 本身保留 —— 模块内部使用 global 没问题，**导出**才有问题。
 * 其余 section 原样拷贝。
 *
 * 本模块不依赖任何第三方工具（binaryen / wasm-opt），只用 LEB128 编解码。
 */

const WASM_MAGIC = [0x00, 0x61, 0x73, 0x6d];
const WASM_VERSION = 1;

const SECTION_ID_EXPORT = 7;
const EXPORT_KIND_GLOBAL = 0x03;

export interface StripResult {
  /** 处理后的 WASM 字节。 */
  readonly bytes: Uint8Array;
  /** 被剥离的 global 导出名。 */
  readonly removed: readonly string[];
}

class Reader {
  offset = 0;
  constructor(readonly bytes: Uint8Array) {}

  readByte(): number {
    if (this.offset >= this.bytes.length) {
      throw new RangeError('unexpected end of wasm binary');
    }
    return this.bytes[this.offset++]!;
  }

  /** 读取无符号 LEB128（最多 5 字节，32 位）。 */
  readU32(): number {
    let result = 0;
    let shift = 1;
    for (let i = 0; i < 5; i++) {
      const byte = this.readByte();
      result += (byte & 0x7f) * shift;
      if ((byte & 0x80) === 0) {
        if (result > 0xffffffff) {
          throw new RangeError('LEB128 value exceeds u32');
        }
        return result;
      }
      shift *= 128;
    }
    throw new RangeError('LEB128 too long');
  }

  readBytes(length: number): Uint8Array {
    if (this.offset + length > this.bytes.length) {
      throw new RangeError('unexpected end of wasm binary');
    }
    const slice = this.bytes.subarray(this.offset, this.offset + length);
    this.offset += length;
    return slice;
  }
}

function writeU32(value: number, out: number[]): void {
  let rest = value;
  do {
    let byte = rest & 0x7f;
    rest = Math.floor(rest / 128);
    if (rest !== 0) byte |= 0x80;
    out.push(byte);
  } while (rest !== 0);
}

function encodeString(name: string): number[] {
  const utf8 = new TextEncoder().encode(name);
  const out: number[] = [];
  writeU32(utf8.length, out);
  for (const byte of utf8) out.push(byte);
  return out;
}

interface ExportEntry {
  readonly name: string;
  readonly kind: number;
  readonly index: number;
}

function parseExportSection(payload: Uint8Array): ExportEntry[] {
  const reader = new Reader(payload);
  const count = reader.readU32();
  const entries: ExportEntry[] = [];

  for (let i = 0; i < count; i++) {
    const nameLen = reader.readU32();
    const nameBytes = reader.readBytes(nameLen);
    const name = new TextDecoder().decode(nameBytes);
    const kind = reader.readByte();
    const index = reader.readU32();
    entries.push({ name, kind, index });
  }

  if (reader.offset !== payload.length) {
    throw new RangeError('export section has trailing bytes');
  }
  return entries;
}

function encodeExportSection(entries: readonly ExportEntry[]): Uint8Array {
  const out: number[] = [];
  writeU32(entries.length, out);
  for (const entry of entries) {
    out.push(...encodeString(entry.name));
    out.push(entry.kind);
    writeU32(entry.index, out);
  }
  return Uint8Array.from(out);
}

/**
 * 剥离所有 `global` 导出。
 *
 * 输入必须是合法 WASM 二进制；格式异常时抛 `RangeError`。
 * 没有 global 导出时原样返回（幂等）。
 */
export function stripGlobalExports(wasm: Uint8Array): StripResult {
  if (wasm.length < 8) {
    throw new RangeError('wasm binary too short');
  }
  for (let i = 0; i < WASM_MAGIC.length; i++) {
    if (wasm[i] !== WASM_MAGIC[i]) {
      throw new RangeError('invalid wasm magic');
    }
  }
  const version =
    wasm[4]! | (wasm[5]! << 8) | (wasm[6]! << 16) | (wasm[7]! << 24);
  if (version !== WASM_VERSION) {
    throw new RangeError(`unsupported wasm version ${version}`);
  }

  const chunks: Uint8Array[] = [wasm.subarray(0, 8)];
  const removed: string[] = [];

  let offset = 8;
  while (offset < wasm.length) {
    const id = wasm[offset]!;
    const headerReader = new Reader(wasm);
    headerReader.offset = offset + 1;
    const size = headerReader.readU32();
    const payloadStart = headerReader.offset;
    const payloadEnd = payloadStart + size;
    if (payloadEnd > wasm.length) {
      throw new RangeError('section exceeds wasm binary length');
    }

    if (id === SECTION_ID_EXPORT) {
      const payload = wasm.subarray(payloadStart, payloadEnd);
      const entries = parseExportSection(payload);
      const kept = entries.filter((entry) => {
        if (entry.kind === EXPORT_KIND_GLOBAL) {
          removed.push(entry.name);
          return false;
        }
        return true;
      });

      if (removed.length > 0) {
        const newPayload = encodeExportSection(kept);
        const header: number[] = [id];
        writeU32(newPayload.length, header);
        chunks.push(Uint8Array.from(header), newPayload);
      } else {
        chunks.push(wasm.subarray(offset, payloadEnd));
      }
    } else {
      chunks.push(wasm.subarray(offset, payloadEnd));
    }

    offset = payloadEnd;
  }

  if (removed.length === 0) {
    return { bytes: wasm, removed };
  }

  let total = 0;
  for (const chunk of chunks) total += chunk.length;
  const bytes = new Uint8Array(total);
  let cursor = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, cursor);
    cursor += chunk.length;
  }

  return { bytes, removed };
}
