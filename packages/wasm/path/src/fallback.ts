/**
 * path 模块的 TypeScript 等价实现（纯 TS、无 DOM/Node/随机/时钟依赖）。
 *
 * 规则（`docs/architecture/03-wasm-boundary.md` §5）：
 * - 每个 WASM 模块必须保留 TS 实现作为回退。
 * - TS 与 WASM 实现使用完全相同的最短路径语义、代价与 tie-break，
 *   一致性测试要求逐格输出一致。
 * - 两者校验语义一致：同样的非法输入都抛 `EngineError('INVALID_ARGUMENT')`。
 *
 * 算法：
 * - A*，4 向直走代价 1；8 向直走 10 / 斜走 14；8 向禁止穿角。
 * - 启发函数：4 向曼哈顿 `dx + dy`；8 向 octile `10*(dx+dy) - 6*min(dx,dy)`。
 * - 确定性 tie-break：`f` 小优先 → `h` 小优先 → 格索引小优先。
 * - 路径包含起点与终点；`start == goal` 时路径为 `[start]`。
 * - 起点或终点为障碍或不可达：`{ found: false, path: 空, visited, cost: null }`。
 */

import { EngineError } from '@ventogame/core';

import { PATH_BATCH_MAX_QUERIES, PATH_FLAG_ALLOW_DIAGONAL, PATH_MAX_CELLS } from './abi';

/** 单查询输入。网格索引 `index = y * width + x`。 */
export interface PathQuery {
  readonly width: number;
  readonly height: number;
  /** 长度必须为 `width * height`；0 可通行，非 0 为障碍。 */
  readonly blocked: Uint8Array | readonly number[];
  /** 起点格索引，`0 <= start < width * height`。 */
  readonly start: number;
  /** 终点格索引，`0 <= goal < width * height`。 */
  readonly goal: number;
  /** 是否允许 8 向移动；默认 false（4 向）。8 向禁止穿角。 */
  readonly allowDiagonal?: boolean;
}

/** 寻路结果。不可达时 `found = false`、`path` 为空、`cost = null`。 */
export interface PathResult {
  readonly found: boolean;
  /** 含起点与终点的格索引序列。 */
  readonly path: Uint32Array;
  /** 已扩展（closed）节点数。 */
  readonly visited: number;
  /** 路径代价；不可达时为 `null`。 */
  readonly cost: number | null;
}

/** 批量查询中的单个起终点对。 */
export interface PathEndpoint {
  readonly start: number;
  readonly goal: number;
}

/** 共享同一张网格的批量查询。 */
export interface PathBatchQuery {
  readonly width: number;
  readonly height: number;
  readonly blocked: Uint8Array | readonly number[];
  readonly allowDiagonal?: boolean;
  readonly queries: readonly PathEndpoint[];
}

/** 统一寻路后端接口，WASM 与 TS 实现都满足它。 */
export interface PathfinderBackend {
  readonly kind: 'wasm' | 'ts';
  findPath(query: PathQuery): PathResult;
  findPaths(query: PathBatchQuery): PathResult[];
  /** 线性内存占用（字节）。TS 后端为 0。 */
  memoryBytes(): number;
  destroy(): void;
}

/** 通过校验与归一化后的单查询。 */
export interface NormalizedPathQuery {
  readonly width: number;
  readonly height: number;
  readonly cells: number;
  readonly blocked: Uint8Array;
  readonly start: number;
  readonly goal: number;
  readonly allowDiagonal: boolean;
  readonly flags: number;
}

/** 通过校验与归一化后的批量查询。 */
export interface NormalizedPathBatchQuery {
  readonly width: number;
  readonly height: number;
  readonly cells: number;
  readonly blocked: Uint8Array;
  readonly allowDiagonal: boolean;
  readonly flags: number;
  readonly queries: readonly PathEndpoint[];
}

function fail(path: string, message: string, hint: string): never {
  throw new EngineError('INVALID_ARGUMENT', `${path}: ${message}`, {
    details: { path },
    hint,
  });
}

function readDimension(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    fail(path, 'must be a positive integer', 'provide width/height >= 1');
  }
  if (value > PATH_MAX_CELLS) {
    fail(
      path,
      `dimension ${value} exceeds maximum ${PATH_MAX_CELLS}`,
      `keep grid cells <= ${PATH_MAX_CELLS} (e.g. 512x512)`,
    );
  }
  return value;
}

function readBlocked(
  raw: unknown,
  cells: number,
  path: string,
): Uint8Array {
  if (raw instanceof Uint8Array) {
    if (raw.length !== cells) {
      fail(
        `${path}.blocked`,
        `length ${raw.length} must equal width * height (${cells})`,
        'provide one byte per cell: 0 walkable, non-zero blocked',
      );
    }
    return raw;
  }
  if (!Array.isArray(raw)) {
    fail(
      `${path}.blocked`,
      'must be a Uint8Array or an array of bytes',
      'provide a Uint8Array(length = width * height)',
    );
  }
  if (raw.length !== cells) {
    fail(
      `${path}.blocked`,
      `length ${raw.length} must equal width * height (${cells})`,
      'provide one byte per cell: 0 walkable, non-zero blocked',
    );
  }
  const out = new Uint8Array(cells);
  for (let i = 0; i < cells; i += 1) {
    const value: unknown = raw[i];
    if (
      typeof value !== 'number' ||
      !Number.isInteger(value) ||
      value < 0 ||
      value > 255
    ) {
      fail(
        `${path}.blocked[${i}]`,
        `must be an integer byte 0..255, got ${String(value)}`,
        'use 0 for walkable and non-zero (e.g. 1) for blocked',
      );
    }
    out[i] = value;
  }
  return out;
}

function readAllowDiagonal(value: unknown, path: string): boolean {
  if (value === undefined) return false;
  if (typeof value !== 'boolean') {
    fail(`${path}.allowDiagonal`, 'must be a boolean', 'pass true or false (or omit)');
  }
  return value;
}

function readIndex(value: unknown, cells: number, path: string): number {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 0 ||
    value >= cells
  ) {
    fail(
      path,
      `cell index ${String(value)} is out of bounds [0, ${cells})`,
      'use index = y * width + x within the grid',
    );
  }
  return value;
}

function readGrid(
  query: { width: unknown; height: unknown; blocked: unknown; allowDiagonal?: unknown },
  path: string,
): { width: number; height: number; cells: number; blocked: Uint8Array; allowDiagonal: boolean; flags: number } {
  if (query === null || typeof query !== 'object') {
    fail(path, 'query must be an object', 'provide { width, height, blocked, start, goal }');
  }
  const width = readDimension(query.width, `${path}.width`);
  const height = readDimension(query.height, `${path}.height`);
  const cells = width * height;
  if (!Number.isSafeInteger(cells) || cells > PATH_MAX_CELLS) {
    fail(
      `${path}`,
      `grid ${width}x${height} has ${cells} cells, exceeding ${PATH_MAX_CELLS}`,
      `keep width * height <= ${PATH_MAX_CELLS}`,
    );
  }
  const blocked = readBlocked(query.blocked, cells, path);
  const allowDiagonal = readAllowDiagonal(query.allowDiagonal, path);
  return {
    width,
    height,
    cells,
    blocked,
    allowDiagonal,
    flags: allowDiagonal ? PATH_FLAG_ALLOW_DIAGONAL : 0,
  };
}

/** 校验并归一化单查询。非法输入抛 `EngineError('INVALID_ARGUMENT')`。 */
export function validatePathQuery(query: unknown, path = 'query'): NormalizedPathQuery {
  const grid = readGrid(query as PathQuery, path);
  const raw = query as { start?: unknown; goal?: unknown };
  const start = readIndex(raw.start, grid.cells, `${path}.start`);
  const goal = readIndex(raw.goal, grid.cells, `${path}.goal`);
  return { ...grid, start, goal };
}

/** 校验并归一化批量查询。非法输入抛 `EngineError('INVALID_ARGUMENT')`。 */
export function validatePathBatchQuery(query: unknown, path = 'batch'): NormalizedPathBatchQuery {
  const grid = readGrid(query as PathBatchQuery, path);
  const raw = query as { queries?: unknown };
  if (!Array.isArray(raw.queries)) {
    fail(`${path}.queries`, 'must be an array of { start, goal }', 'pass a non-empty array');
  }
  if (raw.queries.length === 0) {
    fail(`${path}.queries`, 'must not be empty', 'provide at least one { start, goal }');
  }
  if (raw.queries.length > PATH_BATCH_MAX_QUERIES) {
    fail(
      `${path}.queries`,
      `too many queries (${raw.queries.length} > ${PATH_BATCH_MAX_QUERIES})`,
      'split into smaller batches',
    );
  }
  const queries: PathEndpoint[] = [];
  for (let i = 0; i < raw.queries.length; i += 1) {
    const entry: unknown = raw.queries[i];
    if (entry === null || typeof entry !== 'object') {
      fail(`${path}.queries[${i}]`, 'must be an object { start, goal }', 'provide integer start and goal');
    }
    const candidate = entry as { start?: unknown; goal?: unknown };
    queries.push({
      start: readIndex(candidate.start, grid.cells, `${path}.queries[${i}].start`),
      goal: readIndex(candidate.goal, grid.cells, `${path}.queries[${i}].goal`),
    });
  }
  return { ...grid, queries };
}

const U32_NONE = 0xffff_ffff;

/**
 * 在已验证的网格上执行一次 A*。
 *
 * 内部数组长度全部由 `cells` 决定，不使用动态对象/字符串键，确保性能与确定性。
 */
function findPathNormalized(
  width: number,
  height: number,
  cells: number,
  blocked: Uint8Array,
  start: number,
  goal: number,
  diagonal: boolean,
): PathResult {
  if (blocked[start] !== 0 || blocked[goal] !== 0) {
    return { found: false, path: new Uint32Array(0), visited: 0, cost: null };
  }
  if (start === goal) {
    return { found: true, path: Uint32Array.of(start), visited: 1, cost: 0 };
  }

  const g = new Uint32Array(cells);
  g.fill(U32_NONE);
  const h = new Uint32Array(cells);
  const parent = new Uint32Array(cells);
  parent.fill(U32_NONE);
  const pos = new Uint32Array(cells);
  pos.fill(U32_NONE);
  const closed = new Uint8Array(cells);
  const heap = new Uint32Array(cells);
  let heapLen = 0;

  const gx = goal % width;
  const gy = Math.floor(goal / width);

  const heuristic = (index: number): number => {
    const x = index % width;
    const y = Math.floor(index / width);
    const dx = x >= gx ? x - gx : gx - x;
    const dy = y >= gy ? y - gy : gy - y;
    if (diagonal) return 10 * (dx + dy) - 6 * Math.min(dx, dy);
    return dx + dy;
  };

  const less = (a: number, b: number): boolean => {
    const ha = h[a]!;
    const hb = h[b]!;
    const fa = g[a]! + ha;
    const fb = g[b]! + hb;
    return fa < fb || (fa === fb && (ha < hb || (ha === hb && a < b)));
  };

  const siftUp = (startIndex: number): void => {
    let i = startIndex;
    while (i > 0) {
      const p = (i - 1) >> 1;
      const node = heap[i]!;
      const parentNode = heap[p]!;
      if (!less(node, parentNode)) break;
      heap[i] = parentNode;
      heap[p] = node;
      pos[parentNode] = i;
      pos[node] = p;
      i = p;
    }
  };

  const siftDown = (startIndex: number): void => {
    let i = startIndex;
    for (;;) {
      const left = i * 2 + 1;
      if (left >= heapLen) break;
      const right = left + 1;
      let smallest = left;
      if (right < heapLen && less(heap[right]!, heap[left]!)) {
        smallest = right;
      }
      if (!less(heap[smallest]!, heap[i]!)) break;
      const a = heap[i]!;
      const b = heap[smallest]!;
      heap[i] = b;
      heap[smallest] = a;
      pos[b] = i;
      pos[a] = smallest;
      i = smallest;
    }
  };

  const insert = (node: number): void => {
    const i = heapLen;
    heap[i] = node;
    pos[node] = i;
    heapLen += 1;
    siftUp(i);
  };

  const popMin = (): number => {
    const min = heap[0]!;
    pos[min] = U32_NONE;
    heapLen -= 1;
    if (heapLen > 0) {
      const last = heap[heapLen]!;
      heap[0] = last;
      pos[last] = 0;
      siftDown(0);
    }
    return min;
  };

  g[start] = 0;
  h[start] = heuristic(start);
  parent[start] = U32_NONE;
  insert(start);

  let visited = 0;

  const relax = (current: number, nx: number, ny: number, stepCost: number): void => {
    const next = ny * width + nx;
    if (blocked[next] !== 0 || closed[next] !== 0) return;
    const tentative = g[current]! + stepCost;
    if (tentative >= g[next]!) return;
    if (g[next] === U32_NONE) {
      h[next] = heuristic(next);
    }
    g[next] = tentative;
    parent[next] = current;
    if (pos[next] === U32_NONE) {
      insert(next);
    } else {
      siftUp(pos[next]!);
    }
  };

  while (heapLen > 0) {
    const current = popMin();
    if (closed[current] !== 0) continue;
    closed[current] = 1;
    visited += 1;

    if (current === goal) {
      const reversed: number[] = [];
      let cursor = goal;
      let guard = 0;
      for (;;) {
        reversed.push(cursor);
        if (cursor === start) break;
        const p = parent[cursor]!;
        if (p === U32_NONE || guard >= cells) {
          throw new EngineError('INTERNAL', 'path reconstruction invariant violated', {
            hint: 'report this as a bug in @ventogame/wasm-path',
          });
        }
        cursor = p;
        guard += 1;
      }
      reversed.reverse();
      return {
        found: true,
        path: Uint32Array.from(reversed),
        visited,
        cost: g[goal]!,
      };
    }

    const x = current % width;
    const y = Math.floor(current / width);
    const orthCost = diagonal ? 10 : 1;

    // 与 rpg tilemap 相同的邻居顺序：4 向上右下左，然后 4 个对角。
    // 上
    if (y > 0) relax(current, x, y - 1, orthCost);
    // 右
    if (x + 1 < width) relax(current, x + 1, y, orthCost);
    // 下
    if (y + 1 < height) relax(current, x, y + 1, orthCost);
    // 左
    if (x > 0) relax(current, x - 1, y, orthCost);

    if (diagonal) {
      // 右上 (1, -1)
      if (x + 1 < width && y > 0 && blocked[y * width + (x + 1)] === 0 && blocked[(y - 1) * width + x] === 0) {
        relax(current, x + 1, y - 1, 14);
      }
      // 右下 (1, 1)
      if (x + 1 < width && y + 1 < height && blocked[y * width + (x + 1)] === 0 && blocked[(y + 1) * width + x] === 0) {
        relax(current, x + 1, y + 1, 14);
      }
      // 左下 (-1, 1)
      if (x > 0 && y + 1 < height && blocked[y * width + (x - 1)] === 0 && blocked[(y + 1) * width + x] === 0) {
        relax(current, x - 1, y + 1, 14);
      }
      // 左上 (-1, -1)
      if (x > 0 && y > 0 && blocked[y * width + (x - 1)] === 0 && blocked[(y - 1) * width + x] === 0) {
        relax(current, x - 1, y - 1, 14);
      }
    }
  }

  return { found: false, path: new Uint32Array(0), visited, cost: null };
}

/** 纯 TS 单查询寻路（fallback 入口）。非法输入抛 `EngineError('INVALID_ARGUMENT')`。 */
export function findPathTs(query: PathQuery): PathResult {
  const normalized = validatePathQuery(query);
  return findPathNormalized(
    normalized.width,
    normalized.height,
    normalized.cells,
    normalized.blocked,
    normalized.start,
    normalized.goal,
    normalized.allowDiagonal,
  );
}

/** 纯 TS 批量寻路（共享同一张网格，按顺序返回每个查询的结果）。 */
export function findPathsTs(query: PathBatchQuery): PathResult[] {
  const normalized = validatePathBatchQuery(query);
  const results: PathResult[] = [];
  for (const endpoint of normalized.queries) {
    results.push(
      findPathNormalized(
        normalized.width,
        normalized.height,
        normalized.cells,
        normalized.blocked,
        endpoint.start,
        endpoint.goal,
        normalized.allowDiagonal,
      ),
    );
  }
  return results;
}

/** TS 回退后端。 */
export class TsPathfinder implements PathfinderBackend {
  readonly kind = 'ts' as const;

  findPath(query: PathQuery): PathResult {
    return findPathTs(query);
  }

  findPaths(query: PathBatchQuery): PathResult[] {
    return findPathsTs(query);
  }

  memoryBytes(): number {
    return 0;
  }

  destroy(): void {
    // 无资源需要释放
  }
}
