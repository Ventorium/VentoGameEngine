/**
 * 纯工具函数：无 DOM / Node / 计时器 / 随机依赖，保持确定性。
 */

/** 普通对象判定（排除 null 与数组）。 */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 深拷贝 JSON 形态数据（对象 / 数组 / 原始值）；不依赖 structuredClone。 */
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

/** 递归冻结对象 / 数组，防止内部状态被外部修改。 */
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

/** 把未知异常转成可读文本（不把它当作错误对象继续抛出）。 */
export function describeError(error: unknown): string {
  if (error instanceof Error) {
    return `${error.name}: ${error.message}`;
  }
  return String(error);
}

/** 读取有限数字或字符串（用于 platformCode 等平台原始字段）。 */
export function readPlatformCode(value: unknown): number | string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string') {
    return value;
  }
  return undefined;
}

/** 读取非空字符串（可选字段）。 */
export function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}
