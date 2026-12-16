/**
 * 纯函数工具（不依赖 DOM / Node / wall clock / 随机）。
 */

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function clonePlain<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => clonePlain(item)) as T;
  }
  if (isPlainObject(value)) {
    const output: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      const child = value[key];
      if (child !== undefined) {
        output[key] = clonePlain(child);
      }
    }
    return output as T;
  }
  return value;
}

export function freezeDeep<T>(value: T): T {
  if (Array.isArray(value)) {
    for (const item of value) {
      freezeDeep(item);
    }
    return Object.freeze(value) as T;
  }
  if (isPlainObject(value)) {
    for (const key of Object.keys(value)) {
      freezeDeep(value[key]);
    }
    return Object.freeze(value) as T;
  }
  return value;
}

export function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

export function describeUnknownError(error: unknown): string {
  if (error instanceof Error) {
    return error.message.length > 0 ? error.message : error.name;
  }
  if (typeof error === 'string') {
    return error;
  }
  if (isPlainObject(error)) {
    const errMsg = error['errMsg'];
    if (typeof errMsg === 'string' && errMsg.length > 0) {
      return errMsg;
    }
    const message = error['message'];
    if (typeof message === 'string' && message.length > 0) {
      return message;
    }
  }
  try {
    return String(error);
  } catch {
    return '未知错误';
  }
}
