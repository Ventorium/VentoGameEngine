/**
 * JSON 值的深拷贝（工具链内部共用）。
 *
 * 2026-12-15 提取：`components/` 与 `patch/` 曾各自实现一份同名函数，
 * 根导出时产生符号冲突；按"同一能力只有一份实现"收敛到本文件。
 *
 * 语义：数组与普通对象递归拷贝，其余值（含函数等非 JSON 值）原样返回。
 */

/** 深拷贝 JSON 形状的值（数组 / 普通对象递归，其余原样返回）。 */
export function cloneJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => cloneJsonValue(item));
  }
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = cloneJsonValue(item);
    }
    return out;
  }
  return value;
}
