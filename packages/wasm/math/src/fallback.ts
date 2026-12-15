/**
 * math 模块的 TypeScript 等价实现。
 *
 * 规则（`docs/architecture/03-wasm-boundary.md` §5）：
 * - 每个 WASM 模块必须保留 TS 实现作为回退。
 * - TS 与 WASM 实现必须通过一致性测试（同输入同输出）。
 * - 两者校验语义必须一致：同样的非法输入都抛 `RangeError`。
 */

/** 2D 仿射矩阵元素个数：`[a, b, c, d, tx, ty]` */
export const MAT2D_LEN = 6;

/**
 * 批量 2D 仿射变换。
 *
 * 变换约定：`x' = a*x + c*y + tx`，`y' = b*x + d*y + ty`
 */
export function transformPoints2D(
  matrix: ArrayLike<number>,
  points: ArrayLike<number>,
  out: Float32Array,
): void {
  if (matrix.length !== MAT2D_LEN) {
    throw new RangeError(`matrix must have ${MAT2D_LEN} elements, got ${matrix.length}`);
  }
  if (points.length % 2 !== 0) {
    throw new RangeError(`points length must be even, got ${points.length}`);
  }
  if (out.length !== points.length) {
    throw new RangeError(`out length ${out.length} must equal points length ${points.length}`);
  }

  const a = matrix[0]!;
  const b = matrix[1]!;
  const c = matrix[2]!;
  const d = matrix[3]!;
  const tx = matrix[4]!;
  const ty = matrix[5]!;

  for (let i = 0; i < points.length; i += 2) {
    const x = points[i]!;
    const y = points[i + 1]!;
    out[i] = a * x + c * y + tx;
    out[i + 1] = b * x + d * y + ty;
  }
}

/**
 * 批量 2D 仿射矩阵相乘：`out[i] = a[i] * b[i]`（先应用 `b`，再应用 `a`）。
 */
export function mat2dMulBatch(
  a: ArrayLike<number>,
  b: ArrayLike<number>,
  out: Float32Array,
): void {
  if (a.length !== b.length || a.length !== out.length) {
    throw new RangeError(
      `a/b/out lengths must match, got ${a.length}/${b.length}/${out.length}`,
    );
  }
  if (a.length % MAT2D_LEN !== 0) {
    throw new RangeError(`length must be a multiple of ${MAT2D_LEN}, got ${a.length}`);
  }

  for (let i = 0; i < a.length; i += MAT2D_LEN) {
    const a0 = a[i]!;
    const a1 = a[i + 1]!;
    const a2 = a[i + 2]!;
    const a3 = a[i + 3]!;
    const a4 = a[i + 4]!;
    const a5 = a[i + 5]!;

    const b0 = b[i]!;
    const b1 = b[i + 1]!;
    const b2 = b[i + 2]!;
    const b3 = b[i + 3]!;
    const b4 = b[i + 4]!;
    const b5 = b[i + 5]!;

    out[i] = a0 * b0 + a2 * b1;
    out[i + 1] = a1 * b0 + a3 * b1;
    out[i + 2] = a0 * b2 + a2 * b3;
    out[i + 3] = a1 * b2 + a3 * b3;
    out[i + 4] = a0 * b4 + a2 * b5 + a4;
    out[i + 5] = a1 * b4 + a3 * b5 + a5;
  }
}
