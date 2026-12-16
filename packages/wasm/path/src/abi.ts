/**
 * `@ventogame/wasm-path` 的 C ABI 常量与导出类型。
 *
 * 数值必须与 `packages/wasm/path/src/lib.rs` 保持一致。
 * 状态码遵循 `docs/architecture/03-wasm-boundary.md` §3：
 * `0` 成功、`1` 参数无效、`2` 容量不足、`3` 内部错误；
 * `4` 为本模块扩展的"不可达"（NO_PATH）。
 */

/** 本模块期望的 ABI 版本，与 Rust `ABI_VERSION` 一致。 */
export const EXPECTED_ABI_VERSION = 1;

export const PATH_STATUS = {
  OK: 0,
  INVALID_ARGUMENT: 1,
  BUFFER_TOO_SMALL: 2,
  INTERNAL: 3,
  NO_PATH: 4,
} as const;

export type PathStatus = (typeof PATH_STATUS)[keyof typeof PATH_STATUS];

/** 非法/未知状态码的可读名称。 */
export function pathStatusName(status: number): string {
  switch (status) {
    case PATH_STATUS.OK:
      return 'OK';
    case PATH_STATUS.INVALID_ARGUMENT:
      return 'INVALID_ARGUMENT';
    case PATH_STATUS.BUFFER_TOO_SMALL:
      return 'BUFFER_TOO_SMALL';
    case PATH_STATUS.INTERNAL:
      return 'INTERNAL';
    case PATH_STATUS.NO_PATH:
      return 'NO_PATH';
    default:
      return `UNKNOWN(${status})`;
  }
}

/** flags 位 0：允许 8 向移动（禁止穿角）。 */
export const PATH_FLAG_ALLOW_DIAGONAL = 1;

/** 单张网格最大格数（512 × 512），与 Rust `MAX_CELLS` 一致。 */
export const PATH_MAX_CELLS = 262_144;

/** 批量接口单次最多查询数，与 Rust `MAX_BATCH_QUERIES` 一致。 */
export const PATH_BATCH_MAX_QUERIES = 65_536;

/** 无路径时 ABI 写入的 cost 哨兵值。 */
export const PATH_COST_NONE = 0xffff_ffff;

/** 批量 meta 每个查询占用的 u32 个数：`[offset, length, status, visited, cost]`。 */
export const PATH_BATCH_META_STRIDE = 5;

/** path 模块的 C ABI 导出（手写，无 wasm-bindgen）。 */
export interface PathExports {
  vento_abi_version(): number;
  vento_alloc(size: number): number;
  vento_free(ptr: number, size: number): void;
  vento_path_find(
    blockedPtr: number,
    width: number,
    height: number,
    start: number,
    goal: number,
    flags: number,
    outPtr: number,
    outCapacity: number,
    outLenPtr: number,
    visitedPtr: number,
    costPtr: number,
  ): number;
  vento_path_find_batch(
    blockedPtr: number,
    width: number,
    height: number,
    queriesPtr: number,
    queryCount: number,
    flags: number,
    outPtr: number,
    outCapacity: number,
    metaPtr: number,
    totalLenPtr: number,
  ): number;
}
