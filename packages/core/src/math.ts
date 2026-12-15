/**
 * 基础数学：2D 仿射矩阵与三维向量。
 *
 * 矩阵约定与 `packages/wasm/math` 完全一致（两者必须能互换使用）：
 * `[a, b, c, d, tx, ty]`，变换 `x' = a*x + c*y + tx`，`y' = b*x + d*y + ty`。
 *
 * 这里只提供**单次**运算。批量运算走 `@ventogame/wasm-math`（有 TS 回退），
 * 且只在有性能证据时启用（AGENTS.md 红线 7）。
 */

/** 2D 仿射矩阵元素个数。 */
export const MAT2D_LEN = 6;

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export function vec3(x = 0, y = 0, z = 0): Vec3 {
  return { x, y, z };
}

/** 写入单位矩阵。 */
export function mat2dIdentity(out: Float32Array, offset = 0): Float32Array {
  out[offset] = 1;
  out[offset + 1] = 0;
  out[offset + 2] = 0;
  out[offset + 3] = 1;
  out[offset + 4] = 0;
  out[offset + 5] = 0;
  return out;
}

/**
 * 由平移 / 绕 Z 轴旋转（弧度）/ 缩放构造矩阵。
 *
 * 旋转方向：与 Canvas 2D 一致（屏幕坐标系下顺时针为正）。
 */
export function mat2dFromTRS(
  out: Float32Array,
  offset: number,
  x: number,
  y: number,
  rotation: number,
  scaleX: number,
  scaleY: number,
): Float32Array {
  const cos = Math.cos(rotation);
  const sin = Math.sin(rotation);
  out[offset] = cos * scaleX;
  out[offset + 1] = sin * scaleX;
  out[offset + 2] = -sin * scaleY;
  out[offset + 3] = cos * scaleY;
  out[offset + 4] = x;
  out[offset + 5] = y;
  return out;
}

/**
 * `out = a * b`（先应用 `b`，再应用 `a`）。
 *
 * 允许 `out` 与 `a` / `b` 指向同一数组（内部先读后写）。
 */
export function mat2dMultiply(
  out: Float32Array,
  outOffset: number,
  a: Float32Array,
  aOffset: number,
  b: Float32Array,
  bOffset: number,
): Float32Array {
  const a0 = a[aOffset]!;
  const a1 = a[aOffset + 1]!;
  const a2 = a[aOffset + 2]!;
  const a3 = a[aOffset + 3]!;
  const a4 = a[aOffset + 4]!;
  const a5 = a[aOffset + 5]!;

  const b0 = b[bOffset]!;
  const b1 = b[bOffset + 1]!;
  const b2 = b[bOffset + 2]!;
  const b3 = b[bOffset + 3]!;
  const b4 = b[bOffset + 4]!;
  const b5 = b[bOffset + 5]!;

  out[outOffset] = a0 * b0 + a2 * b1;
  out[outOffset + 1] = a1 * b0 + a3 * b1;
  out[outOffset + 2] = a0 * b2 + a2 * b3;
  out[outOffset + 3] = a1 * b2 + a3 * b3;
  out[outOffset + 4] = a0 * b4 + a2 * b5 + a4;
  out[outOffset + 5] = a1 * b4 + a3 * b5 + a5;
  return out;
}

/** 对单个点应用矩阵，结果写入 `out`。 */
export function mat2dTransformPoint(
  m: Float32Array,
  mOffset: number,
  x: number,
  y: number,
  out: { x: number; y: number },
): void {
  const a = m[mOffset]!;
  const b = m[mOffset + 1]!;
  const c = m[mOffset + 2]!;
  const d = m[mOffset + 3]!;
  const tx = m[mOffset + 4]!;
  const ty = m[mOffset + 5]!;
  out.x = a * x + c * y + tx;
  out.y = b * x + d * y + ty;
}
