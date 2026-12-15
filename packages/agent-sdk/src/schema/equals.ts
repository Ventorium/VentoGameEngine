/**
 * 结构化深比较（`const` / `enum` / `uniqueItems` 共用）。
 *
 * 语义与 JSON 值一致：数组按顺序比较，对象忽略 key 顺序，类型不同即不等。
 */
export function jsonEquals(a: unknown, b: unknown): boolean {
  if (a === b) {
    return true;
  }
  if (typeof a !== typeof b || a === null || b === null) {
    return false;
  }
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) {
      return false;
    }
    for (let i = 0; i < a.length; i += 1) {
      if (!jsonEquals(a[i], b[i])) {
        return false;
      }
    }
    return true;
  }
  if (typeof a === 'object') {
    if (Array.isArray(b)) {
      return false;
    }
    const left = a as Record<string, unknown>;
    const right = b as Record<string, unknown>;
    const leftKeys = Object.keys(left);
    if (leftKeys.length !== Object.keys(right).length) {
      return false;
    }
    for (const key of leftKeys) {
      if (!Object.prototype.hasOwnProperty.call(right, key)) {
        return false;
      }
      if (!jsonEquals(left[key], right[key])) {
        return false;
      }
    }
    return true;
  }
  return false;
}
