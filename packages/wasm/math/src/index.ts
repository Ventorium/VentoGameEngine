import type { WasmInstance, WasmLoader } from '@ventogame/wasm-runtime';

import { MAT2D_LEN, mat2dMulBatch as tsMat2dMulBatch, transformPoints2D as tsTransformPoints2D } from './fallback';

/** 本模块期望的 ABI 版本，与 `packages/wasm/math/src/lib.rs` 的 `ABI_VERSION` 一致。 */
export const EXPECTED_ABI_VERSION = 1;

const STATUS_OK = 0;

/** 每个尺寸最多池化的缓冲区个数。 */
const MAX_POOLED_PER_SIZE = 4;

/**
 * 缓冲池的字节预算。
 *
 * 池化的目的是消除重复分配开销，但**不能因此滞留大块线性内存** ——
 * 小游戏内存敏感，且线性内存只增不减（`memory.grow` 不会缩容）。
 * 超过预算的缓冲区用完立即 `vento_free`。
 */
const DEFAULT_MAX_POOL_BYTES = 1024 * 1024;

/** math 模块的 C ABI 导出（手写，无 wasm-bindgen）。 */
export interface MathExports {
  vento_abi_version(): number;
  vento_alloc(size: number): number;
  vento_free(ptr: number, size: number): void;
  math_transform_points_2d(
    matrixPtr: number,
    matrixLen: number,
    pointsPtr: number,
    pointsLen: number,
    outPtr: number,
    outLen: number,
  ): number;
  math_mat2d_mul_batch(
    aPtr: number,
    aLen: number,
    bPtr: number,
    bLen: number,
    outPtr: number,
    outLen: number,
  ): number;
}

/** 统一的 math 后端接口，WASM 与 TS 实现都满足它。 */
export interface MathBackend {
  readonly kind: 'wasm' | 'ts';
  transformPoints2D(matrix: ArrayLike<number>, points: ArrayLike<number>, out: Float32Array): void;
  mat2dMulBatch(a: ArrayLike<number>, b: ArrayLike<number>, out: Float32Array): void;
  /** 线性内存占用（字节）。TS 后端为 0。 */
  memoryBytes(): number;
  destroy(): void;
}

/** ABI 版本不匹配。加载方应回退到 TS 实现。 */
export class WasmAbiMismatchError extends Error {
  constructor(
    readonly expected: number,
    readonly actual: number,
  ) {
    super(`wasm math ABI mismatch: expected ${expected}, got ${actual}`);
    this.name = 'WasmAbiMismatchError';
  }
}

/** WASM 入口返回非 0 状态码。 */
export class WasmCallError extends Error {
  constructor(
    readonly fn: string,
    readonly status: number,
  ) {
    super(`wasm call '${fn}' failed with status ${status}`);
    this.name = 'WasmCallError';
  }
}

/** 线性内存分配失败。 */
export class WasmOutOfMemoryError extends Error {
  constructor(readonly bytes: number) {
    super(`wasm alloc failed for ${bytes} bytes`);
    this.name = 'WasmOutOfMemoryError';
  }
}

/**
 * WASM math 后端。
 *
 * 边界以批量缓冲区为核心：分配 → 写入 → 一次调用 → 读回 → 归还。
 * 禁止逐元素跨边界调用（`docs/architecture/03-wasm-boundary.md` §1）。
 */
export class WasmMath implements MathBackend {
  readonly kind = 'wasm' as const;

  private readonly pool = new Map<number, number[]>();
  private pooledBytes = 0;
  private destroyed = false;

  private constructor(
    private readonly instance: WasmInstance<MathExports>,
    private readonly maxPoolBytes: number,
  ) {}

  static async create(
    loader: WasmLoader,
    path = 'math',
    options: { maxPoolBytes?: number } = {},
  ): Promise<WasmMath> {
    const instance = await loader.load<MathExports>(path);
    const abi = instance.exports.vento_abi_version();
    if (abi !== EXPECTED_ABI_VERSION) {
      throw new WasmAbiMismatchError(EXPECTED_ABI_VERSION, abi);
    }
    return new WasmMath(instance, options.maxPoolBytes ?? DEFAULT_MAX_POOL_BYTES);
  }

  transformPoints2D(matrix: ArrayLike<number>, points: ArrayLike<number>, out: Float32Array): void {
    this.assertAlive();
    // 校验语义与 TS 回退保持一致
    if (matrix.length !== MAT2D_LEN) {
      throw new RangeError(`matrix must have ${MAT2D_LEN} elements, got ${matrix.length}`);
    }
    if (points.length % 2 !== 0) {
      throw new RangeError(`points length must be even, got ${points.length}`);
    }
    if (out.length !== points.length) {
      throw new RangeError(`out length ${out.length} must equal points length ${points.length}`);
    }

    const matrixBytes = MAT2D_LEN * 4;
    const pointsBytes = points.length * 4;

    const matrixPtr = this.acquire(matrixBytes);
    const pointsPtr = this.acquire(pointsBytes);
    const outPtr = this.acquire(pointsBytes);
    try {
      // 所有分配完成后再取 buffer：中途 memory.grow 会 detach 旧视图
      const buffer = this.instance.buffer();
      new Float32Array(buffer, matrixPtr, MAT2D_LEN).set(matrix);
      new Float32Array(buffer, pointsPtr, points.length).set(points);

      const status = this.instance.exports.math_transform_points_2d(
        matrixPtr,
        MAT2D_LEN,
        pointsPtr,
        points.length,
        outPtr,
        out.length,
      );
      if (status !== STATUS_OK) {
        throw new WasmCallError('math_transform_points_2d', status);
      }

      out.set(new Float32Array(buffer, outPtr, out.length));
    } finally {
      this.release(matrixPtr, matrixBytes);
      this.release(pointsPtr, pointsBytes);
      this.release(outPtr, pointsBytes);
    }
  }

  mat2dMulBatch(a: ArrayLike<number>, b: ArrayLike<number>, out: Float32Array): void {
    this.assertAlive();
    if (a.length !== b.length || a.length !== out.length) {
      throw new RangeError(
        `a/b/out lengths must match, got ${a.length}/${b.length}/${out.length}`,
      );
    }
    if (a.length % MAT2D_LEN !== 0) {
      throw new RangeError(`length must be a multiple of ${MAT2D_LEN}, got ${a.length}`);
    }

    const bytes = a.length * 4;
    const aPtr = this.acquire(bytes);
    const bPtr = this.acquire(bytes);
    const outPtr = this.acquire(bytes);
    try {
      const buffer = this.instance.buffer();
      new Float32Array(buffer, aPtr, a.length).set(a);
      new Float32Array(buffer, bPtr, b.length).set(b);

      const status = this.instance.exports.math_mat2d_mul_batch(
        aPtr,
        a.length,
        bPtr,
        b.length,
        outPtr,
        out.length,
      );
      if (status !== STATUS_OK) {
        throw new WasmCallError('math_mat2d_mul_batch', status);
      }

      out.set(new Float32Array(buffer, outPtr, out.length));
    } finally {
      this.release(aPtr, bytes);
      this.release(bPtr, bytes);
      this.release(outPtr, bytes);
    }
  }

  memoryBytes(): number {
    return this.instance.memory.buffer.byteLength;
  }

  destroy(): void {
    if (this.destroyed) return;
    for (const [bytes, ptrs] of this.pool) {
      for (const ptr of ptrs) {
        this.instance.exports.vento_free(ptr, bytes);
      }
    }
    this.pool.clear();
    this.pooledBytes = 0;
    this.destroyed = true;
  }

  private assertAlive(): void {
    if (this.destroyed) {
      throw new Error('WasmMath has been destroyed');
    }
  }

  private acquire(bytes: number): number {
    const pooled = this.pool.get(bytes)?.pop();
    if (pooled !== undefined) {
      this.pooledBytes -= bytes;
      return pooled;
    }

    const ptr = this.instance.exports.vento_alloc(bytes);
    if (ptr === 0) {
      throw new WasmOutOfMemoryError(bytes);
    }
    return ptr;
  }

  private release(ptr: number, bytes: number): void {
    let list = this.pool.get(bytes);
    if (!list) {
      list = [];
      this.pool.set(bytes, list);
    }

    const overBudget = this.pooledBytes + bytes > this.maxPoolBytes;
    if (overBudget || list.length >= MAX_POOLED_PER_SIZE) {
      this.instance.exports.vento_free(ptr, bytes);
      return;
    }

    list.push(ptr);
    this.pooledBytes += bytes;
  }
}

/** TS 回退后端。 */
export class TsMath implements MathBackend {
  readonly kind = 'ts' as const;

  transformPoints2D(matrix: ArrayLike<number>, points: ArrayLike<number>, out: Float32Array): void {
    tsTransformPoints2D(matrix, points, out);
  }

  mat2dMulBatch(a: ArrayLike<number>, b: ArrayLike<number>, out: Float32Array): void {
    tsMat2dMulBatch(a, b, out);
  }

  memoryBytes(): number {
    return 0;
  }

  destroy(): void {
    // 无资源需要释放
  }
}

export interface CreateMathOptions {
  /** WASM 加载失败或 ABI 不匹配时的回调。用于上报 `WASM_FALLBACK` 事件。 */
  onFallback?: (reason: unknown) => void;
}

/**
 * 创建 math 后端：优先 WASM，失败则回退到 TS 实现。
 *
 * 回退是**显式上报**的，不静默降级（`docs/architecture/02-platform-adapter.md` §3）。
 */
export async function createMathBackend(
  loader: WasmLoader,
  path = 'math',
  options: CreateMathOptions = {},
): Promise<MathBackend> {
  try {
    return await WasmMath.create(loader, path);
  } catch (reason) {
    options.onFallback?.(reason);
    return new TsMath();
  }
}

export { MAT2D_LEN } from './fallback';
