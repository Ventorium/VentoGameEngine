/**
 * `@ventogame/wasm-path` — 可选 WASM 网格寻路模块（Rust 手写 C ABI）+ TS 回退。
 *
 * 模块**不是启动强依赖**（AGENTS.md 红线 4）：
 * - `TsPathfinder` / `findPathTs` 纯 TS，可在任何平台运行。
 * - `WasmPathfinder.create(loader, 'path')` 按需加载预编译的 `path.wasm`。
 * - `createPathfinder(loader, 'path', { onFallback })` 加载失败/ABI 不匹配时
 *   显式上报并回退到 TS。
 *
 * C ABI 入口每次调用处理整张网格 / 整批查询，禁止逐节点跨边界调用
 * （`docs/architecture/03-wasm-boundary.md` §1）。
 */

import type { WasmInstance, WasmLoader } from '@ventogame/wasm-runtime';

import {
  EXPECTED_ABI_VERSION,
  PATH_BATCH_META_STRIDE,
  PATH_COST_NONE,
  PATH_STATUS,
  pathStatusName,
  type PathExports,
} from './abi';
import {
  TsPathfinder,
  validatePathBatchQuery,
  validatePathQuery,
  type NormalizedPathBatchQuery,
  type NormalizedPathQuery,
  type PathBatchQuery,
  type PathEndpoint,
  type PathQuery,
  type PathResult,
  type PathfinderBackend,
} from './fallback';

export { EXPECTED_ABI_VERSION } from './abi';
export {
  PATH_BATCH_MAX_QUERIES,
  PATH_BATCH_META_STRIDE,
  PATH_COST_NONE,
  PATH_FLAG_ALLOW_DIAGONAL,
  PATH_MAX_CELLS,
  PATH_STATUS,
  pathStatusName,
} from './abi';
export type { PathExports } from './abi';
export {
  TsPathfinder,
  findPathsTs,
  findPathTs,
  validatePathBatchQuery,
  validatePathQuery,
} from './fallback';
export type {
  PathBatchQuery,
  PathEndpoint,
  PathQuery,
  PathResult,
  PathfinderBackend,
} from './fallback';

/** 每个尺寸最多池化的缓冲区个数。 */
const MAX_POOLED_PER_SIZE = 4;

/**
 * 缓冲池字节预算。
 *
 * 池化降低重复分配开销，但不能滞留大块线性内存（`memory.grow` 不会缩容）。
 * 超过预算的缓冲区用完立即 `vento_free`。
 */
const DEFAULT_MAX_POOL_BYTES = 1024 * 1024;

/**
 * 批量输出缓冲区单次最多格数（2 MiB）。超过时 TS 包装按查询分块调用 ABI，
 * 避免一次性占用过多线性内存。
 */
const MAX_BATCH_OUTPUT_NODES = 524_288;

/** ABI 版本不匹配。加载方应回退到 TS 实现。 */
export class WasmPathAbiMismatchError extends Error {
  constructor(
    readonly expected: number,
    readonly actual: number,
  ) {
    super(`wasm path ABI mismatch: expected ${expected}, got ${actual}`);
    this.name = 'WasmPathAbiMismatchError';
  }
}

/** WASM 入口返回非预期状态码。 */
export class WasmPathCallError extends Error {
  constructor(
    readonly fn: string,
    readonly status: number,
  ) {
    super(`wasm call '${fn}' failed with status ${status} (${pathStatusName(status)})`);
    this.name = 'WasmPathCallError';
  }
}

/** 线性内存分配失败。 */
export class WasmPathOutOfMemoryError extends Error {
  constructor(readonly bytes: number) {
    super(`wasm alloc failed for ${bytes} bytes`);
    this.name = 'WasmPathOutOfMemoryError';
  }
}

/**
 * WASM 寻路后端。
 *
 * 单查询边界：分配 → 写入整张网格 → 一次 `vento_path_find` → 读回路径/统计 → 归还。
 * 批量边界：分配 → 写入网格与全部 queries → 一次 `vento_path_find_batch`（大输出自动分块）→ 读回 → 归还。
 */
export class WasmPathfinder implements PathfinderBackend {
  readonly kind = 'wasm' as const;

  private readonly pool = new Map<number, number[]>();
  private pooledBytes = 0;
  private destroyed = false;

  private constructor(
    private readonly instance: WasmInstance<PathExports>,
    private readonly maxPoolBytes: number,
  ) {}

  static async create(
    loader: WasmLoader,
    path = 'path',
    options: { maxPoolBytes?: number } = {},
  ): Promise<WasmPathfinder> {
    const instance = await loader.load<PathExports>(path);
    const abi = instance.exports.vento_abi_version();
    if (abi !== EXPECTED_ABI_VERSION) {
      throw new WasmPathAbiMismatchError(EXPECTED_ABI_VERSION, abi);
    }
    return new WasmPathfinder(instance, options.maxPoolBytes ?? DEFAULT_MAX_POOL_BYTES);
  }

  findPath(query: PathQuery): PathResult {
    this.assertAlive();
    const normalized = validatePathQuery(query);
    return this.findPathNormalized(normalized);
  }

  findPaths(query: PathBatchQuery): PathResult[] {
    this.assertAlive();
    const normalized = validatePathBatchQuery(query);
    const total = normalized.queries.length;
    const chunkSize = Math.max(
      1,
      Math.min(total, Math.floor(MAX_BATCH_OUTPUT_NODES / normalized.cells)),
    );
    const results: PathResult[] = [];
    for (let first = 0; first < total; first += chunkSize) {
      const count = Math.min(chunkSize, total - first);
      const chunk = this.findPathsChunk(normalized, first, count);
      for (const result of chunk) {
        results.push(result);
      }
    }
    return results;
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

  private findPathNormalized(normalized: NormalizedPathQuery): PathResult {
    const { width, height, cells, flags, start, goal } = normalized;
    const blockedBytes = cells;
    const outCapacity = cells;
    const outBytes = outCapacity * 4;
    const metaBytes = 12;

    const blockedPtr = this.acquire(blockedBytes);
    const outPtr = this.acquire(outBytes);
    const metaPtr = this.acquire(metaBytes);
    try {
      let buffer = this.instance.buffer();
      new Uint8Array(buffer, blockedPtr, cells).set(normalized.blocked);

      const status = this.instance.exports.vento_path_find(
        blockedPtr,
        width,
        height,
        start,
        goal,
        flags,
        outPtr,
        outCapacity,
        metaPtr,
        metaPtr + 4,
        metaPtr + 8,
      );

      // Rust 内部 A* 工作区会分配/释放线性内存；调用后必须重新获取 buffer。
      buffer = this.instance.buffer();
      const meta = new Uint32Array(buffer, metaPtr, 3);
      const len = meta[0]!;
      const visited = meta[1]!;
      const cost = meta[2]!;

      if (status === PATH_STATUS.OK) {
        const path = new Uint32Array(len);
        if (len > 0) {
          path.set(new Uint32Array(buffer, outPtr, len));
        }
        return {
          found: true,
          path,
          visited,
          cost: cost === PATH_COST_NONE ? null : cost,
        };
      }
      if (status === PATH_STATUS.NO_PATH) {
        return { found: false, path: new Uint32Array(0), visited, cost: null };
      }
      throw new WasmPathCallError('vento_path_find', status);
    } finally {
      this.release(blockedPtr, blockedBytes);
      this.release(outPtr, outBytes);
      this.release(metaPtr, metaBytes);
    }
  }

  private findPathsChunk(
    normalized: NormalizedPathBatchQuery,
    first: number,
    count: number,
  ): PathResult[] {
    const { width, height, cells, flags } = normalized;
    const blockedBytes = cells;
    const queriesBytes = count * 2 * 4;
    const outCapacity = count * cells;
    const outBytes = outCapacity * 4;
    const metaU32 = count * PATH_BATCH_META_STRIDE + 1;
    const metaBytes = metaU32 * 4;
    const totalLenPtr = metaU32 - 1;

    const blockedPtr = this.acquire(blockedBytes);
    const queriesPtr = this.acquire(queriesBytes);
    const outPtr = this.acquire(outBytes);
    const metaPtr = this.acquire(metaBytes);
    try {
      let buffer = this.instance.buffer();
      new Uint8Array(buffer, blockedPtr, cells).set(normalized.blocked);

      const queryView = new Uint32Array(buffer, queriesPtr, count * 2);
      for (let i = 0; i < count; i += 1) {
        const endpoint = normalized.queries[first + i] as PathEndpoint;
        queryView[i * 2] = endpoint.start;
        queryView[i * 2 + 1] = endpoint.goal;
      }

      const status = this.instance.exports.vento_path_find_batch(
        blockedPtr,
        width,
        height,
        queriesPtr,
        count,
        flags,
        outPtr,
        outCapacity,
        metaPtr,
        metaPtr + totalLenPtr * 4,
      );

      buffer = this.instance.buffer();
      const meta = new Uint32Array(buffer, metaPtr, metaU32);
      const totalLen = meta[totalLenPtr]!;
      if (status !== PATH_STATUS.OK) {
        throw new WasmPathCallError('vento_path_find_batch', status);
      }

      const outView = new Uint32Array(buffer, outPtr, totalLen);
      const results: PathResult[] = [];
      for (let i = 0; i < count; i += 1) {
        const base = i * PATH_BATCH_META_STRIDE;
        const offset = meta[base]!;
        const length = meta[base + 1]!;
        const queryStatus = meta[base + 2]!;
        const visited = meta[base + 3]!;
        const cost = meta[base + 4]!;
        if (queryStatus === PATH_STATUS.OK) {
          results.push({
            found: true,
            path: outView.slice(offset, offset + length),
            visited,
            cost: cost === PATH_COST_NONE ? null : cost,
          });
        } else if (queryStatus === PATH_STATUS.NO_PATH) {
          results.push({
            found: false,
            path: new Uint32Array(0),
            visited,
            cost: null,
          });
        } else {
          throw new WasmPathCallError('vento_path_find_batch', queryStatus);
        }
      }
      return results;
    } finally {
      this.release(blockedPtr, blockedBytes);
      this.release(queriesPtr, queriesBytes);
      this.release(outPtr, outBytes);
      this.release(metaPtr, metaBytes);
    }
  }

  private assertAlive(): void {
    if (this.destroyed) {
      throw new Error('WasmPathfinder has been destroyed');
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
      throw new WasmPathOutOfMemoryError(bytes);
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

export interface CreatePathfinderOptions {
  /** WASM 加载失败或 ABI 不匹配时的回调，用于上报 `WASM_FALLBACK` 事件。 */
  onFallback?: (reason: unknown) => void;
  /** 透传给 `WasmPathfinder` 的缓冲池字节预算。 */
  maxPoolBytes?: number;
}

/**
 * 创建 path 后端：优先 WASM，失败则显式回退到 TS 实现。
 *
 * 回退是显式上报的，不静默降级。模块不被启动流程强制加载。
 */
export async function createPathfinder(
  loader: WasmLoader,
  path = 'path',
  options: CreatePathfinderOptions = {},
): Promise<PathfinderBackend> {
  try {
    const wasmOptions =
      options.maxPoolBytes === undefined ? {} : { maxPoolBytes: options.maxPoolBytes };
    return await WasmPathfinder.create(loader, path, wasmOptions);
  } catch (reason) {
    options.onFallback?.(reason);
    return new TsPathfinder();
  }
}
