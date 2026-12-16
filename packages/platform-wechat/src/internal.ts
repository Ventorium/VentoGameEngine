/**
 * 内部共享工具：参数校验、错误包装、类型守卫与纯 JS UTF-8 编解码。
 *
 * 不访问任何宿主全局对象；不依赖 DOM / Node / 第三方库。
 */

import { EngineError } from '@ventogame/core';

import type { AudioBufferLike } from '@ventogame/platform';

import type { WeChatRuntime } from './runtime';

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
  return new EngineError('INTERNAL', `wechat runtime ${operation} failed: ${errorMessage(err)}`, {
    cause: err,
    details: { operation, ...(details ?? {}) },
    ...(hint === undefined
      ? {}
      : {
          hint,
        }),
  });
}

export function assertFunctionOption(
  value: unknown,
  name: string,
  hint?: string,
): asserts value is (...args: never[]) => unknown {
  if (typeof value !== 'function') {
    throw invalidArgument(`${name} must be a function`, { path: name }, hint);
  }
}

/** 运行时对象上所有声明为方法的字段（构造时校验类型，防止静默误用）。 */
const RUNTIME_METHOD_FIELDS = [
  'createCanvas',
  'createImage',
  'getGPU',
  'getWindowInfo',
  'getSystemInfoSync',
  'requestAnimationFrame',
  'cancelAnimationFrame',
  'setPreferredFramesPerSecond',
  'now',
  'onShow',
  'offShow',
  'onHide',
  'offHide',
  'onWindowResize',
  'offWindowResize',
  'onMemoryWarning',
  'offMemoryWarning',
  'onAudioInterruptionEnd',
  'offAudioInterruptionEnd',
  'getStorageSync',
  'setStorageSync',
  'removeStorageSync',
  'clearStorageSync',
  'getStorageInfoSync',
  'getFileSystemManager',
  'request',
  'loadSubpackage',
  'onTouchStart',
  'offTouchStart',
  'onTouchMove',
  'offTouchMove',
  'onTouchEnd',
  'offTouchEnd',
  'onTouchCancel',
  'offTouchCancel',
  'createInnerAudioContext',
  'createWebAudioContext',
  'createWorker',
] as const;

/** 校验注入的 runtime 结构；非法时抛 `INVALID_ARGUMENT`（带 path/hint）。 */
export function validateRuntime(runtime: unknown): asserts runtime is WeChatRuntime {
  if (!isRecord(runtime)) {
    throw invalidArgument(
      'wechat runtime must be a non-null object',
      { path: 'runtime', received: describeValue(runtime) },
      '注入实现 WeChatRuntime 的对象（真实接入时由宿主把平台 API 映射到 WeChatRuntime；测试使用 fake runtime）',
    );
  }
  for (const field of RUNTIME_METHOD_FIELDS) {
    const value = runtime[field];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'function') {
      throw invalidArgument(
        `wechat runtime.${field} must be a function when provided`,
        { path: `runtime.${field}`, received: describeValue(value) },
        `省略 runtime.${field} 以如实表达该能力缺失，或提供函数实现`,
      );
    }
  }
  const env = runtime.env;
  if (env !== undefined && env !== null) {
    if (!isRecord(env)) {
      throw invalidArgument(
        'wechat runtime.env must be an object when provided',
        { path: 'runtime.env', received: describeValue(env) },
        '提供形如 { USER_DATA_PATH: string } 的对象，或省略 env',
      );
    }
    const userDataPath = env.USER_DATA_PATH;
    if (userDataPath !== undefined && userDataPath !== null && typeof userDataPath !== 'string') {
      throw invalidArgument(
        'wechat runtime.env.USER_DATA_PATH must be a string when provided',
        { path: 'runtime.env.USER_DATA_PATH', received: describeValue(userDataPath) },
        '传入微信环境提供的用户文件根目录字符串，或省略 env',
      );
    }
  }
}

/** 校验构造选项中的正安全整数（可选）。 */
export function validateOptionalPositiveInteger(
  value: unknown,
  path: string,
): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw invalidArgument(
      `${path} must be a positive safe integer when provided`,
      { path, received: describeValue(value) },
      '传入 >= 1 的安全整数，或省略该选项使用默认值',
    );
  }
  return value;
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

// ── 纯 JS UTF-8 编解码（不依赖宿主 UTF-8 编解码全局） ──────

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
