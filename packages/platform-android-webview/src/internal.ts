/**
 * 内部共享工具：参数校验、错误包装、类型守卫、运行时结构校验、纯 JS UTF-8 / base64。
 *
 * 不访问任何宿主全局对象；不依赖 DOM / Node / 第三方库。
 */

import { EngineError } from '@ventogame/core';

import type { AudioBufferLike } from '@ventogame/platform';

import type {
  AndroidWebViewAudioBufferLike,
  AndroidWebViewAudioStreamLike,
  AndroidWebViewRuntime,
} from './runtime';

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isFunction(value: unknown): value is (...args: never[]) => unknown {
  return typeof value === 'function';
}

export function isArrayBufferLike(value: unknown): value is ArrayBuffer {
  if (value instanceof ArrayBuffer) return true;
  return Object.prototype.toString.call(value) === '[object ArrayBuffer]';
}

export function isArrayBufferViewLike(value: unknown): value is ArrayBufferView {
  return ArrayBuffer.isView(value);
}

export function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  if (!isRecord(value) && typeof value !== 'function') return false;
  return typeof (value as { then?: unknown }).then === 'function';
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (isRecord(err) && typeof err.errMsg === 'string') return err.errMsg;
  if (isRecord(err) && typeof err.message === 'string') return err.message;
  return String(err);
}

export function describeValue(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (value instanceof ArrayBuffer) return 'ArrayBuffer';
  return typeof value;
}

export function readFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function readPositiveNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

export function readNonNegativeNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

export function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function invalidArgument(
  message: string,
  details: Readonly<Record<string, unknown>>,
  hint?: string,
): EngineError {
  return new EngineError('INVALID_ARGUMENT', message, {
    details,
    ...(hint === undefined ? {} : { hint }),
  });
}

export function capabilityUnavailable(
  capability: string,
  message: string,
  hint: string,
  details?: Readonly<Record<string, unknown>>,
): EngineError {
  return new EngineError('CAPABILITY_UNAVAILABLE', message, {
    details: { capability, ...(details ?? {}) },
    hint,
  });
}

/**
 * 把底层 runtime 抛出的错误映射为 `EngineError`：
 * - 已是 `EngineError` 时原样返回；
 * - 其他错误包装为 `INTERNAL`，保留 `cause` 与 operation/details。
 */
export function wrapRuntimeError(
  operation: string,
  err: unknown,
  details?: Readonly<Record<string, unknown>>,
  hint?: string,
): EngineError {
  if (err instanceof EngineError) return err;
  return new EngineError('INTERNAL', `android webview runtime ${operation} failed: ${errorMessage(err)}`, {
    cause: err,
    details: { operation, ...(details ?? {}) },
    ...(hint === undefined ? {} : { hint }),
  });
}

export function validateOptionalPositiveInteger(value: unknown, path: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw invalidArgument(
      `${path} must be a positive safe integer when provided`,
      { path, received: describeValue(value) },
      '传入 >= 1 的安全整数，或省略该选项使用默认值',
    );
  }
  return value;
}

const BRIDGE_METHOD_FIELDS = [
  'getScreenInfo',
  'onResume',
  'offResume',
  'onPause',
  'offPause',
  'onBack',
  'offBack',
  'onResize',
  'offResize',
  'onMemoryWarning',
  'offMemoryWarning',
  'exitApp',
  'storageGet',
  'storageSet',
  'storageRemove',
  'storageKeys',
  'getUserDataPath',
  'readFile',
  'writeFile',
  'deleteFile',
  'fileExists',
  'stat',
  'getQuota',
  'request',
] as const;

const PAGE_METHOD_FIELDS = [
  'getScreenCanvas',
  'createCanvas',
  'createImage',
  'getGPU',
  'getScreenInfo',
  'requestAnimationFrame',
  'cancelAnimationFrame',
  'now',
  'addEventListener',
  'removeEventListener',
  'httpRequest',
  'createWorker',
] as const;

const PAGE_AUDIO_METHOD_FIELDS = [
  'createStreamPlayer',
  'createBufferPlayer',
  'decodeAudioData',
  'close',
] as const;

function assertMethodFields(
  owner: Record<string, unknown>,
  basePath: string,
  fields: readonly string[],
  hint: string,
): void {
  for (const field of fields) {
    const value = owner[field];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'function') {
      throw invalidArgument(
        `${basePath}.${field} must be a function when provided`,
        { path: `${basePath}.${field}`, received: describeValue(value) },
        hint,
      );
    }
  }
}

/** 校验注入的 runtime 结构；非法时抛 `INVALID_ARGUMENT`（带 path/hint）。 */
export function validateRuntime(runtime: unknown): asserts runtime is AndroidWebViewRuntime {
  if (!isRecord(runtime)) {
    throw invalidArgument(
      'android webview runtime must be a non-null object',
      { path: 'runtime', received: describeValue(runtime) },
      '注入形如 { bridge, page } 的 AndroidWebViewRuntime；测试使用 fake runtime',
    );
  }

  const bridge = runtime.bridge;
  if (bridge !== undefined && bridge !== null) {
    if (!isRecord(bridge)) {
      throw invalidArgument(
        'android webview runtime.bridge must be an object when provided',
        { path: 'runtime.bridge', received: describeValue(bridge) },
        '省略 bridge 以如实表达原生桥能力缺失，或提供 AndroidWebViewBridgeLike 对象',
      );
    }
    assertMethodFields(
      bridge,
      'runtime.bridge',
      BRIDGE_METHOD_FIELDS,
      '省略对应 bridge 方法以如实表达该能力缺失，或提供函数实现',
    );
  }

  const page = runtime.page;
  if (page !== undefined && page !== null) {
    if (!isRecord(page)) {
      throw invalidArgument(
        'android webview runtime.page must be an object when provided',
        { path: 'runtime.page', received: describeValue(page) },
        '省略 page 以如实表达页面运行时能力缺失，或提供 AndroidWebViewPageLike 对象',
      );
    }
    assertMethodFields(
      page,
      'runtime.page',
      PAGE_METHOD_FIELDS,
      '省略对应 page 方法以如实表达该能力缺失，或提供函数实现',
    );

    const inputTarget = page.inputTarget;
    if (inputTarget !== undefined && inputTarget !== null) {
      if (!isRecord(inputTarget)) {
        throw invalidArgument(
          'runtime.page.inputTarget must be an object or null when provided',
          { path: 'runtime.page.inputTarget', received: describeValue(inputTarget) },
          '提供带 addEventListener / removeEventListener 的事件目标对象，或传 null 禁用输入事件源',
        );
      }
      if (
        typeof inputTarget.addEventListener !== 'function' ||
        typeof inputTarget.removeEventListener !== 'function'
      ) {
        throw invalidArgument(
          'runtime.page.inputTarget must provide addEventListener and removeEventListener functions',
          { path: 'runtime.page.inputTarget' },
          '事件目标需要可注册与可注销监听器',
        );
      }
    }

    const maxTouchPoints = page.maxTouchPoints;
    if (
      maxTouchPoints !== undefined &&
      maxTouchPoints !== null &&
      (typeof maxTouchPoints !== 'number' ||
        !Number.isSafeInteger(maxTouchPoints) ||
        maxTouchPoints < 0)
    ) {
      throw invalidArgument(
        'runtime.page.maxTouchPoints must be a non-negative safe integer when provided',
        { path: 'runtime.page.maxTouchPoints', received: describeValue(maxTouchPoints) },
        '传入触摸点数（>= 0），或省略并改用 supportsTouch',
      );
    }

    const supportsTouch = page.supportsTouch;
    if (supportsTouch !== undefined && supportsTouch !== null && typeof supportsTouch !== 'boolean') {
      throw invalidArgument(
        'runtime.page.supportsTouch must be a boolean when provided',
        { path: 'runtime.page.supportsTouch', received: describeValue(supportsTouch) },
      );
    }

    const audio = page.audio;
    if (audio !== undefined && audio !== null) {
      if (!isRecord(audio)) {
        throw invalidArgument(
          'runtime.page.audio must be an object or null when provided',
          { path: 'runtime.page.audio', received: describeValue(audio) },
          '提供 AndroidWebViewPageAudioLike 工厂对象，或传 null 禁用音频能力',
        );
      }
      assertMethodFields(
        audio,
        'runtime.page.audio',
        PAGE_AUDIO_METHOD_FIELDS,
        '省略对应音频工厂方法以如实表达该能力缺失',
      );
      const webAudio = audio.webAudio;
      if (webAudio !== undefined && webAudio !== null && typeof webAudio !== 'boolean') {
        throw invalidArgument(
          'runtime.page.audio.webAudio must be a boolean when provided',
          { path: 'runtime.page.audio.webAudio', received: describeValue(webAudio) },
        );
      }
      const maxVoices = audio.maxConcurrentVoices;
      if (
        maxVoices !== undefined &&
        maxVoices !== null &&
        (typeof maxVoices !== 'number' || !Number.isSafeInteger(maxVoices) || maxVoices < 1)
      ) {
        throw invalidArgument(
          'runtime.page.audio.maxConcurrentVoices must be a positive safe integer when provided',
          { path: 'runtime.page.audio.maxConcurrentVoices', received: describeValue(maxVoices) },
          '传入 >= 1 的安全整数，或省略使用引擎保守默认值',
        );
      }
    }
  }
}

export function isAudioStreamLike(value: unknown): value is AndroidWebViewAudioStreamLike {
  return (
    isRecord(value) &&
    typeof value.play === 'function' &&
    typeof value.pause === 'function' &&
    typeof value.stop === 'function'
  );
}

export function isAudioBufferPlayerLike(value: unknown): value is AndroidWebViewAudioBufferLike {
  return (
    isRecord(value) &&
    typeof value.play === 'function' &&
    typeof value.stop === 'function'
  );
}

export function validateVolume(volume: number): void {
  if (typeof volume !== 'number' || !Number.isFinite(volume) || volume < 0 || volume > 1) {
    throw new EngineError('INVALID_ARGUMENT', 'audio volume must be a finite number in 0..1', {
      details: { volume },
      hint: '传入 0..1 的有限数（不自动 clamp）；静音用 0，最大音量用 1',
    });
  }
}

export function validateLoop(loop: boolean): void {
  if (typeof loop !== 'boolean') {
    throw new EngineError('INVALID_ARGUMENT', 'audio loop must be a boolean', {
      details: { loop: describeValue(loop) },
    });
  }
}

export function validateAudioSource(src: string): void {
  if (typeof src !== 'string' || src.trim().length === 0) {
    throw new EngineError('INVALID_ARGUMENT', 'audio source must be a non-empty string', {
      details: { src: describeValue(src) },
      hint: '传入资源 URL 或平台路径；空字符串无法播放',
    });
  }
}

export function isAudioBufferLike(value: unknown): value is AudioBufferLike {
  if (!isRecord(value)) return false;
  const { sampleRate, numberOfChannels, duration, length } = value;
  return (
    typeof sampleRate === 'number' &&
    Number.isFinite(sampleRate) &&
    sampleRate > 0 &&
    typeof numberOfChannels === 'number' &&
    Number.isSafeInteger(numberOfChannels) &&
    numberOfChannels >= 1 &&
    typeof duration === 'number' &&
    Number.isFinite(duration) &&
    duration >= 0 &&
    typeof length === 'number' &&
    Number.isSafeInteger(length) &&
    length >= 1
  );
}

export function assertAudioBufferLike(value: unknown): asserts value is AudioBufferLike {
  if (isAudioBufferLike(value)) return;
  const record = isRecord(value) ? value : null;
  throw new EngineError(
    'INVALID_ARGUMENT',
    'audio buffer must provide valid sampleRate, numberOfChannels, duration and length',
    {
      details: {
        received: describeValue(value),
        ...(record === null
          ? {}
          : {
              sampleRate: record.sampleRate,
              numberOfChannels: record.numberOfChannels,
              duration: record.duration,
              length: record.length,
            }),
      },
      hint: '使用 platform.audio.decodeAudioData() 返回的缓冲，或提供字段齐全且为有限数的 AudioBufferLike（length 为采样帧数 >= 1、duration 为秒）',
    },
  );
}

// ── 纯 JS UTF-8 编解码（不依赖宿主编解码全局） ─────────────────────

/** 将 JS 字符串编码为 UTF-8 字节（ArrayBuffer）。 */
export function utf8Encode(input: string): ArrayBuffer {
  const bytes: number[] = [];
  for (let i = 0; i < input.length; i += 1) {
    let code = input.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < input.length ? input.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        i += 1;
      } else {
        code = 0xfffd;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      code = 0xfffd;
    }

    if (code < 0x80) {
      bytes.push(code);
    } else if (code < 0x800) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code < 0x10000) {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    } else {
      bytes.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    }
  }
  return Uint8Array.from(bytes).buffer;
}

/** 将 UTF-8 字节解码为 JS 字符串；非法序列以 U+FFFD 替换。 */
export function utf8Decode(bytes: Uint8Array): string {
  let output = '';
  let i = 0;
  while (i < bytes.length) {
    const b0 = bytes[i] ?? 0;
    if (b0 < 0x80) {
      output += String.fromCharCode(b0);
      i += 1;
      continue;
    }
    let needed = 0;
    let code = 0;
    let minCode = 0;
    if ((b0 & 0xe0) === 0xc0) {
      needed = 1;
      code = b0 & 0x1f;
      minCode = 0x80;
    } else if ((b0 & 0xf0) === 0xe0) {
      needed = 2;
      code = b0 & 0x0f;
      minCode = 0x800;
    } else if ((b0 & 0xf8) === 0xf0) {
      needed = 3;
      code = b0 & 0x07;
      minCode = 0x10000;
    } else {
      output += '\ufffd';
      i += 1;
      continue;
    }

    if (i + needed >= bytes.length) {
      output += '\ufffd';
      break;
    }
    let valid = true;
    for (let j = 1; j <= needed; j += 1) {
      const b = bytes[i + j] ?? 0;
      if ((b & 0xc0) !== 0x80) {
        valid = false;
        break;
      }
      code = (code << 6) | (b & 0x3f);
    }
    if (!valid || code < minCode || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
      output += '\ufffd';
      i += 1;
      continue;
    }
    if (code <= 0xffff) {
      output += String.fromCharCode(code);
    } else {
      const offset = code - 0x10000;
      output += String.fromCharCode(0xd800 + (offset >> 10), 0xdc00 + (offset & 0x3ff));
    }
    i += needed + 1;
  }
  return output;
}

// ── 纯 JS base64（用于 bridge 文件字节传输） ───────────────────────

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

const BASE64_LOOKUP: readonly number[] = (() => {
  const table: number[] = new Array<number>(128).fill(-1);
  for (let i = 0; i < BASE64_ALPHABET.length; i += 1) {
    table[BASE64_ALPHABET.charCodeAt(i)] = i;
  }
  return table;
})();

/** 将字节编码为标准 base64 文本（带 `=` 填充，不换行）。 */
export function encodeBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let output = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i] ?? 0;
    const b1 = bytes[i + 1];
    const b2 = bytes[i + 2];
    const triple = (b0 << 16) | ((b1 ?? 0) << 8) | (b2 ?? 0);
    output += BASE64_ALPHABET[(triple >> 18) & 0x3f];
    output += BASE64_ALPHABET[(triple >> 12) & 0x3f];
    output += b1 === undefined ? '=' : BASE64_ALPHABET[(triple >> 6) & 0x3f];
    output += b2 === undefined ? '=' : BASE64_ALPHABET[triple & 0x3f];
  }
  return output;
}

/**
 * 解码标准 base64 文本为字节；非法字符 / 长度 / 填充返回 null。
 * 允许空白字符与省略末尾填充（仍按 4 字符一组校验）。
 */
export function decodeBase64(input: string): ArrayBuffer | null {
  let cleaned = '';
  for (let i = 0; i < input.length; i += 1) {
    const ch = input.charAt(i);
    if (ch === ' ' || ch === '\n' || ch === '\r' || ch === '\t') continue;
    cleaned += ch;
  }
  if (cleaned.length === 0) return new ArrayBuffer(0);
  if (cleaned.length % 4 === 1) return null;

  let padding = 0;
  if (cleaned.endsWith('==')) padding = 2;
  else if (cleaned.endsWith('=')) padding = 1;
  if (padding > 0 && cleaned.length % 4 !== 0) return null;

  const dataLength = cleaned.length - padding;
  const bytes: number[] = [];
  let accumulator = 0;
  let bitCount = 0;
  for (let i = 0; i < dataLength; i += 1) {
    const code = cleaned.charCodeAt(i);
    if (code >= 128) return null;
    const value = BASE64_LOOKUP[code] ?? -1;
    if (value < 0) return null;
    accumulator = (accumulator << 6) | value;
    bitCount += 6;
    if (bitCount >= 8) {
      bitCount -= 8;
      bytes.push((accumulator >> bitCount) & 0xff);
    }
  }
  return Uint8Array.from(bytes).buffer;
}
