import { describe, expect, test } from 'bun:test';
import { brotliDecompressSync } from 'node:zlib';

import { EngineError } from '@ventogame/core';
import { createBytesLoader, type WasmInstance, type WasmLoader } from '@ventogame/wasm-runtime';
import {
  EXPECTED_ABI_VERSION,
  PATH_BATCH_MAX_QUERIES,
  PATH_BATCH_META_STRIDE,
  PATH_COST_NONE,
  PATH_MAX_CELLS,
  PATH_STATUS,
  TsPathfinder,
  WasmPathAbiMismatchError,
  WasmPathCallError,
  WasmPathfinder,
  createPathfinder,
  findPathsTs,
  findPathTs,
  type PathBatchQuery,
  type PathExports,
  type PathQuery,
  type PathResult,
  type PathfinderBackend,
} from '../packages/wasm/path/src/index';
import { TileMap } from '../packages/rpg/src/tilemap';

const ROOT = new URL('../', import.meta.url);
const DIST = new URL('../packages/wasm/path/dist/', import.meta.url);
const bytesLoader = createBytesLoader(async (path) => Bun.file(new URL(path, DIST)).arrayBuffer());

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeGrid(width: number, height: number, density: number, seed: number): Uint8Array {
  const rand = mulberry32(seed);
  const cells = width * height;
  const blocked = new Uint8Array(cells);
  for (let i = 0; i < cells; i += 1) {
    blocked[i] = rand() < density ? 1 : 0;
  }
  return blocked;
}

function assertSameResult(actual: PathResult, expected: PathResult): void {
  expect(actual.found).toBe(expected.found);
  expect(actual.visited).toBe(expected.visited);
  expect(actual.cost).toBe(expected.cost);
  expect(Array.from(actual.path)).toEqual(Array.from(expected.path));
}

function expectInvalid(fn: () => unknown): void {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(EngineError);
  expect((caught as EngineError).code).toBe('INVALID_ARGUMENT');
}

async function loadRaw(): Promise<WasmInstance<PathExports>> {
  return bytesLoader.load<PathExports>('path');
}

function writeBlocked(inst: WasmInstance<PathExports>, ptr: number, blocked: Uint8Array): void {
  new Uint8Array(inst.buffer(), ptr, blocked.length).set(blocked);
}

interface FindOutcome {
  readonly status: number;
  readonly path: number[];
  readonly len: number;
  readonly visited: number;
  readonly cost: number;
}

async function rawFind(
  inst: WasmInstance<PathExports>,
  blocked: Uint8Array,
  width: number,
  height: number,
  start: number,
  goal: number,
  flags: number,
  capacity: number,
  blockedBytes = Math.max(1, blocked.length),
): Promise<FindOutcome> {
  const e = inst.exports;
  const blockedPtr = e.vento_alloc(blockedBytes);
  const outPtr = e.vento_alloc(Math.max(1, capacity) * 4);
  const metaPtr = e.vento_alloc(12);
  if (blockedPtr === 0 || outPtr === 0 || metaPtr === 0) throw new Error('raw alloc failed');
  try {
    if (blocked.length > 0 && blockedBytes >= blocked.length) {
      writeBlocked(inst, blockedPtr, blocked);
    }
    const status = e.vento_path_find(
      blockedPtr,
      width,
      height,
      start,
      goal,
      flags,
      outPtr,
      capacity,
      metaPtr,
      metaPtr + 4,
      metaPtr + 8,
    );
    const buffer = inst.buffer();
    const meta = new Uint32Array(buffer, metaPtr, 3);
    const len = meta[0]!;
    const visited = meta[1]!;
    const cost = meta[2]!;
    const path: number[] = [];
    if (status === PATH_STATUS.OK) {
      const view = new Uint32Array(buffer, outPtr, len);
      for (const value of view) path.push(value);
    }
    return { status, path, len, visited, cost };
  } finally {
    e.vento_free(blockedPtr, blockedBytes);
    e.vento_free(outPtr, Math.max(1, capacity) * 4);
    e.vento_free(metaPtr, 12);
  }
}

/** 独立参考实现：Dijkstra 求最短代价（与 A* 同代价/禁穿角规则）。 */
function referenceCost(
  width: number,
  height: number,
  blocked: Uint8Array,
  start: number,
  goal: number,
  diagonal: boolean,
): number | null {
  if (blocked[start] !== 0 || blocked[goal] !== 0) return null;
  if (start === goal) return 0;
  const cells = width * height;
  const dist = new Float64Array(cells);
  dist.fill(Number.POSITIVE_INFINITY);
  const done = new Uint8Array(cells);
  dist[start] = 0;
  for (;;) {
    let current = -1;
    let best = Number.POSITIVE_INFINITY;
    for (let i = 0; i < cells; i += 1) {
      if (done[i] === 0 && dist[i]! < best) {
        best = dist[i]!;
        current = i;
      }
    }
    if (current < 0) return null;
    if (current === goal) return best;
    done[current] = 1;
    const x = current % width;
    const y = Math.floor(current / width);
    const orthCost = diagonal ? 10 : 1;
    const relax = (nx: number, ny: number, step: number): void => {
      const next = ny * width + nx;
      if (blocked[next] !== 0 || done[next] !== 0) return;
      const candidate = best + step;
      if (candidate < dist[next]!) dist[next] = candidate;
    };
    if (y > 0) relax(x, y - 1, orthCost);
    if (x + 1 < width) relax(x + 1, y, orthCost);
    if (y + 1 < height) relax(x, y + 1, orthCost);
    if (x > 0) relax(x - 1, y, orthCost);
    if (diagonal) {
      const diag = [
        [1, -1],
        [1, 1],
        [-1, 1],
        [-1, -1],
      ] as const;
      for (const [dx, dy] of diag) {
        const nx = x + dx;
        const ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
        if (blocked[y * width + nx] !== 0 || blocked[ny * width + x] !== 0) continue;
        relax(nx, ny, 14);
      }
    }
  }
}

/** 校验路径合法性：含起终点、连续、可通行、8 向不穿角、无重复、代价正确。 */
function assertValidPath(
  width: number,
  height: number,
  blocked: Uint8Array,
  start: number,
  goal: number,
  diagonal: boolean,
  result: PathResult,
): void {
  expect(result.found).toBe(true);
  expect(result.path.length).toBeGreaterThanOrEqual(1);
  expect(result.path[0]).toBe(start);
  expect(result.path[result.path.length - 1]).toBe(goal);
  const seen = new Set<number>();
  let cost = 0;
  for (let i = 0; i < result.path.length; i += 1) {
    const cell = result.path[i]!;
    expect(cell).toBeLessThan(width * height);
    expect(blocked[cell]).toBe(0);
    expect(seen.has(cell)).toBe(false);
    seen.add(cell);
    if (i === 0) continue;
    const prev = result.path[i - 1]!;
    const px = prev % width;
    const py = Math.floor(prev / width);
    const cx = cell % width;
    const cy = Math.floor(cell / width);
    const dx = cx - px;
    const dy = cy - py;
    if (Math.abs(dx) + Math.abs(dy) === 1) {
      cost += diagonal ? 10 : 1;
    } else {
      expect(diagonal).toBe(true);
      expect(Math.abs(dx)).toBe(1);
      expect(Math.abs(dy)).toBe(1);
      // 禁穿角
      expect(blocked[py * width + cx]).toBe(0);
      expect(blocked[cy * width + px]).toBe(0);
      cost += 14;
    }
  }
  expect(result.cost).toBe(cost);
}

describe('wasm path — 模块约束与产物', () => {
  test('dist 产物存在，.wasm.br 解压后与 .wasm 一致', async () => {
    const raw = new Uint8Array(await Bun.file(new URL('path.wasm', DIST)).arrayBuffer());
    const br = new Uint8Array(await Bun.file(new URL('path.wasm.br', DIST)).arrayBuffer());
    expect(raw.length).toBeGreaterThan(0);
    expect(br.length).toBeGreaterThan(0);
    expect(br.length).toBeLessThan(raw.length);
    const inflated = new Uint8Array(brotliDecompressSync(br));
    expect(Array.from(inflated)).toEqual(Array.from(raw));
  });

  test('导出约定的 ABI 符号且不导出 WebAssembly.Global（iOS 不支持）', async () => {
    const bytes = await Bun.file(new URL('path.wasm', DIST)).arrayBuffer();
    const compiled = await WebAssembly.compile(bytes);
    const exports = WebAssembly.Module.exports(compiled);
    const names = exports.map((entry) => entry.name);
    for (const required of [
      'memory',
      'vento_abi_version',
      'vento_alloc',
      'vento_free',
      'vento_path_find',
      'vento_path_find_batch',
    ]) {
      expect(names).toContain(required);
    }
    expect(exports.filter((entry) => entry.kind === 'global')).toEqual([]);
    const inst = await loadRaw();
    expect(inst.exports.vento_abi_version()).toBe(EXPECTED_ABI_VERSION);
    expect(EXPECTED_ABI_VERSION).toBe(1);
  });

  test('Cargo workspace / build-wasm 已注册 path 模块且无第三方 Rust 依赖', async () => {
    const cargoRoot = await Bun.file(new URL('Cargo.toml', ROOT)).text();
    expect(cargoRoot).toContain('"packages/wasm/path"');
    const buildScript = await Bun.file(new URL('tools/build-wasm.ts', ROOT)).text();
    expect(buildScript).toContain("module: 'path'");
    expect(buildScript).toContain("crate: 'vento-wasm-path'");
    expect(buildScript).toContain("artifact: 'vento_wasm_path.wasm'");
    const cargoCrate = await Bun.file(new URL('Cargo.toml', new URL('../packages/wasm/path/', import.meta.url))).text();
    expect(cargoCrate).toContain('name = "vento-wasm-path"');
    expect(cargoCrate).toContain('crate-type = ["cdylib", "rlib"]');
    expect(cargoCrate).not.toMatch(/^\s*wasm-bindgen\s*=/m);
    expect(cargoCrate).not.toMatch(/^\s*wasm-pack\s*=/m);
    const pkg = JSON.parse(
      await Bun.file(new URL('package.json', new URL('../packages/wasm/path/', import.meta.url))).text(),
    ) as { name: string; dependencies: Record<string, string> };
    expect(pkg.name).toBe('@ventogame/wasm-path');
    expect(pkg.dependencies['@ventogame/wasm-runtime']).toBe('workspace:*');
    expect(Object.keys(pkg.dependencies).sort()).toEqual(['@ventogame/core', '@ventogame/wasm-runtime']);
  });
});

describe('wasm path — C ABI 状态码与边界（raw 调用）', () => {
  test('单查询：成功 / start==goal / 不可达 / 障碍端点', async () => {
    const inst = await loadRaw();
    const open = new Uint8Array(9);

    const ok = await rawFind(inst, open, 3, 3, 0, 8, 0, 16);
    expect(ok.status).toBe(PATH_STATUS.OK);
    expect(ok.path).toEqual([0, 1, 2, 5, 8]);
    expect(ok.len).toBe(5);
    expect(ok.visited).toBe(5);
    expect(ok.cost).toBe(4);

    const same = await rawFind(inst, open, 3, 3, 4, 4, 0, 16);
    expect(same.status).toBe(PATH_STATUS.OK);
    expect(same.path).toEqual([4]);
    expect(same.visited).toBe(1);
    expect(same.cost).toBe(0);

    const wall = new Uint8Array([0, 1, 1, 0]);
    const noPath = await rawFind(inst, wall, 2, 2, 0, 3, 0, 8);
    expect(noPath.status).toBe(PATH_STATUS.NO_PATH);
    expect(noPath.len).toBe(0);
    expect(noPath.visited).toBe(1);
    expect(noPath.cost).toBe(PATH_COST_NONE);

    const blockedStart = await rawFind(inst, wall, 2, 2, 1, 3, 0, 8);
    expect(blockedStart.status).toBe(PATH_STATUS.NO_PATH);
    expect(blockedStart.len).toBe(0);
    expect(blockedStart.cost).toBe(PATH_COST_NONE);
  });

  test('容量不足返回 BUFFER_TOO_SMALL、写所需长度且不越界写 out', async () => {
    const inst = await loadRaw();
    const e = inst.exports;
    const open = new Uint8Array(9);
    const blockedPtr = e.vento_alloc(9);
    const outPtr = e.vento_alloc(2 * 4);
    const metaPtr = e.vento_alloc(12);
    try {
      writeBlocked(inst, blockedPtr, open);
      new Uint32Array(inst.buffer(), outPtr, 2).fill(0xdeadbeef);
      const status = e.vento_path_find(
        blockedPtr,
        3,
        3,
        0,
        8,
        0,
        outPtr,
        2,
        metaPtr,
        metaPtr + 4,
        metaPtr + 8,
      );
      expect(status).toBe(PATH_STATUS.BUFFER_TOO_SMALL);
      const buffer = inst.buffer();
      expect(new Uint32Array(buffer, metaPtr, 3)[0]).toBe(5);
      expect(Array.from(new Uint32Array(buffer, outPtr, 2))).toEqual([0xdeadbeef, 0xdeadbeef]);
    } finally {
      e.vento_free(blockedPtr, 9);
      e.vento_free(outPtr, 8);
      e.vento_free(metaPtr, 12);
    }
  });

  test('非法参数返回 INVALID_ARGUMENT 且不写输出、不 panic', async () => {
    const inst = await loadRaw();
    const e = inst.exports;
    const blocked = new Uint8Array(9);
    const blockedPtr = e.vento_alloc(9);
    const outPtr = e.vento_alloc(16 * 4);
    const metaPtr = e.vento_alloc(12);
    try {
      writeBlocked(inst, blockedPtr, blocked);

      const call = (
        bp: number,
        w: number,
        h: number,
        s: number,
        g: number,
        flags: number,
        op: number,
        cap: number,
        lp: number,
        vp: number,
        cp: number,
      ): number => e.vento_path_find(bp, w, h, s, g, flags, op, cap, lp, vp, cp);

      const metaView = (): number[] => Array.from(new Uint32Array(inst.buffer(), metaPtr, 3));
      const cases: number[] = [];
      // width 0 / height 0
      cases.push(call(blockedPtr, 0, 3, 0, 8, 0, outPtr, 16, metaPtr, metaPtr + 4, metaPtr + 8));
      cases.push(call(blockedPtr, 3, 0, 0, 8, 0, outPtr, 16, metaPtr, metaPtr + 4, metaPtr + 8));
      // 尺寸溢出 / 超上限
      cases.push(call(blockedPtr, 0xffffffff, 2, 0, 1, 0, outPtr, 16, metaPtr, metaPtr + 4, metaPtr + 8));
      cases.push(call(blockedPtr, 513, 512, 0, 1, 0, outPtr, 16, metaPtr, metaPtr + 4, metaPtr + 8));
      // 索引越界
      cases.push(call(blockedPtr, 3, 3, 9, 0, 0, outPtr, 16, metaPtr, metaPtr + 4, metaPtr + 8));
      cases.push(call(blockedPtr, 3, 3, 0, 9, 0, outPtr, 16, metaPtr, metaPtr + 4, metaPtr + 8));
      // 非法 flags
      cases.push(call(blockedPtr, 3, 3, 0, 8, 2, outPtr, 16, metaPtr, metaPtr + 4, metaPtr + 8));
      cases.push(call(blockedPtr, 3, 3, 0, 8, 0xffffffff, outPtr, 16, metaPtr, metaPtr + 4, metaPtr + 8));
      // 空指针
      cases.push(call(0, 3, 3, 0, 8, 0, outPtr, 16, metaPtr, metaPtr + 4, metaPtr + 8));
      cases.push(call(blockedPtr, 3, 3, 0, 8, 0, 0, 16, metaPtr, metaPtr + 4, metaPtr + 8));
      cases.push(call(blockedPtr, 3, 3, 0, 8, 0, outPtr, 16, 0, metaPtr + 4, metaPtr + 8));
      cases.push(call(blockedPtr, 3, 3, 0, 8, 0, outPtr, 16, metaPtr, 0, metaPtr + 8));
      cases.push(call(blockedPtr, 3, 3, 0, 8, 0, outPtr, 16, metaPtr, metaPtr + 4, 0));
      // 对齐错误
      cases.push(call(blockedPtr, 3, 3, 0, 8, 0, outPtr + 1, 16, metaPtr, metaPtr + 4, metaPtr + 8));

      new Uint32Array(inst.buffer(), metaPtr, 3).fill(0x12345678);
      for (const status of cases) {
        expect(status).toBe(PATH_STATUS.INVALID_ARGUMENT);
      }
      expect(metaView()).toEqual([0x12345678, 0x12345678, 0x12345678]);
    } finally {
      e.vento_free(blockedPtr, 9);
      e.vento_free(outPtr, 64);
      e.vento_free(metaPtr, 12);
    }
  });

  test('批量 ABI：混合状态、容量不足、越界查询与非法结构', async () => {
    const inst = await loadRaw();
    const e = inst.exports;
    const blocked = new Uint8Array([0, 0, 1, 0]);
    const queries = new Uint32Array([0, 2, 0, 1, 0, 3, 99, 0]);
    const count = 4;
    const metaU32 = count * PATH_BATCH_META_STRIDE + 1;
    const blockedPtr = e.vento_alloc(4);
    const queriesPtr = e.vento_alloc(queries.byteLength);
    const outPtr = e.vento_alloc(8 * 4);
    const metaPtr = e.vento_alloc(metaU32 * 4);
    try {
      writeBlocked(inst, blockedPtr, blocked);
      new Uint32Array(inst.buffer(), queriesPtr, queries.length).set(queries);
      new Uint32Array(inst.buffer(), outPtr, 8).fill(0xaaaaaaaa);

      // 容量 1 < 总长 5：BUFFER_TOO_SMALL，meta 与 total 仍写入，out 不变
      const tooSmall = e.vento_path_find_batch(
        blockedPtr,
        2,
        2,
        queriesPtr,
        count,
        0,
        outPtr,
        1,
        metaPtr,
        metaPtr + count * PATH_BATCH_META_STRIDE * 4,
      );
      expect(tooSmall).toBe(PATH_STATUS.BUFFER_TOO_SMALL);
      let buffer = inst.buffer();
      let meta = new Uint32Array(buffer, metaPtr, metaU32);
      expect(meta[count * PATH_BATCH_META_STRIDE]).toBe(5);
      const stat = (i: number): number => meta[i * PATH_BATCH_META_STRIDE + 2]!;
      const lenAt = (i: number): number => meta[i * PATH_BATCH_META_STRIDE + 1]!;
      const offAt = (i: number): number => meta[i * PATH_BATCH_META_STRIDE]!;
      expect(stat(0)).toBe(PATH_STATUS.NO_PATH);
      expect(stat(1)).toBe(PATH_STATUS.OK);
      expect(stat(2)).toBe(PATH_STATUS.OK);
      expect(stat(3)).toBe(PATH_STATUS.INVALID_ARGUMENT);
      expect(lenAt(0)).toBe(0);
      expect(lenAt(1)).toBe(2);
      expect(lenAt(2)).toBe(3);
      expect(offAt(0)).toBe(0);
      expect(offAt(1)).toBe(0);
      expect(offAt(2)).toBe(2);
      expect(offAt(3)).toBe(5);
      expect(Array.from(new Uint32Array(buffer, outPtr, 8))).toEqual(
        new Array<number>(8).fill(0xaaaaaaaa),
      );

      // 容量充足：成功并紧凑写入路径
      const ok = e.vento_path_find_batch(
        blockedPtr,
        2,
        2,
        queriesPtr,
        count,
        0,
        outPtr,
        8,
        metaPtr,
        metaPtr + count * PATH_BATCH_META_STRIDE * 4,
      );
      expect(ok).toBe(PATH_STATUS.OK);
      buffer = inst.buffer();
      expect(new Uint32Array(buffer, outPtr, 5).slice()).toEqual(
        new Uint32Array([0, 1, 0, 1, 3]),
      );

      // 非法结构：NULL / flags / query_count 0 / 超过上限 / 对齐
      const totalPtr = metaPtr + count * PATH_BATCH_META_STRIDE * 4;
      expect(
        e.vento_path_find_batch(0, 2, 2, queriesPtr, count, 0, outPtr, 8, metaPtr, totalPtr),
      ).toBe(PATH_STATUS.INVALID_ARGUMENT);
      expect(
        e.vento_path_find_batch(blockedPtr, 2, 2, 0, count, 0, outPtr, 8, metaPtr, totalPtr),
      ).toBe(PATH_STATUS.INVALID_ARGUMENT);
      expect(
        e.vento_path_find_batch(blockedPtr, 2, 2, queriesPtr, count, 2, outPtr, 8, metaPtr, totalPtr),
      ).toBe(PATH_STATUS.INVALID_ARGUMENT);
      expect(
        e.vento_path_find_batch(blockedPtr, 2, 2, queriesPtr, 0, 0, outPtr, 8, metaPtr, totalPtr),
      ).toBe(PATH_STATUS.INVALID_ARGUMENT);
      expect(
        e.vento_path_find_batch(
          blockedPtr,
          2,
          2,
          queriesPtr,
          PATH_BATCH_MAX_QUERIES + 1,
          0,
          outPtr,
          8,
          metaPtr,
          totalPtr,
        ),
      ).toBe(PATH_STATUS.INVALID_ARGUMENT);
      expect(
        e.vento_path_find_batch(blockedPtr, 2, 2, queriesPtr + 1, count, 0, outPtr, 8, metaPtr, totalPtr),
      ).toBe(PATH_STATUS.INVALID_ARGUMENT);
    } finally {
      e.vento_free(blockedPtr, 4);
      e.vento_free(queriesPtr, queries.byteLength);
      e.vento_free(outPtr, 32);
      e.vento_free(metaPtr, metaU32 * 4);
    }
  });
});

describe('wasm path — 正确性矩阵与 TS/WASM 一致性', () => {
  test('4 向 / 8 向 / 禁穿角 / 起终点相同 / 障碍端点', async () => {
    const wasm = await WasmPathfinder.create(bytesLoader, 'path');
    const ts = new TsPathfinder();
    try {
      // 3x3，右上角 (1,0) 障碍
      const blocked = new Uint8Array(9);
      blocked[1] = 1;

      const cases: { query: PathQuery; expected?: number[] }[] = [
        { query: { width: 3, height: 3, blocked, start: 0, goal: 8 }, expected: [0, 3, 4, 5, 8] },
        {
          query: { width: 3, height: 3, blocked, start: 0, goal: 8, allowDiagonal: true },
          expected: [0, 3, 7, 8],
        },
        {
          // 对角邻格被 (1,0) 挡住，禁止穿角 → 必须绕路
          query: { width: 3, height: 3, blocked, start: 0, goal: 4, allowDiagonal: true },
          expected: [0, 3, 4],
        },
        { query: { width: 3, height: 3, blocked, start: 0, goal: 0 }, expected: [0] },
        { query: { width: 3, height: 3, blocked, start: 0, goal: 1 } },
        { query: { width: 3, height: 3, blocked, start: 1, goal: 8 } },
        // 无障碍对角捷径
        {
          query: { width: 3, height: 3, blocked: new Uint8Array(9), start: 0, goal: 8, allowDiagonal: true },
          expected: [0, 4, 8],
        },
      ];

      for (const item of cases) {
        const tsResult = ts.findPath(item.query);
        const wasmResult = wasm.findPath(item.query);
        assertSameResult(wasmResult, tsResult);
        if (item.expected) {
          expect(Array.from(wasmResult.path)).toEqual(item.expected);
        } else {
          expect(wasmResult.found).toBe(false);
          expect(wasmResult.path.length).toBe(0);
          expect(wasmResult.cost).toBeNull();
        }
      }

      const cornerCase = ts.findPath({
        width: 3,
        height: 3,
        blocked,
        start: 0,
        goal: 4,
        allowDiagonal: true,
      });
      expect(cornerCase.cost).toBe(20);
      assertValidPath(3, 3, blocked, 0, 4, true, cornerCase);
    } finally {
      wasm.destroy();
    }
  });

  test('非法输入在 TS 与 WASM 包装层抛 EngineError(INVALID_ARGUMENT)', async () => {
    const wasm = await WasmPathfinder.create(bytesLoader, 'path');
    const ts = new TsPathfinder();
    const base: PathQuery = {
      width: 3,
      height: 3,
      blocked: new Uint8Array(9),
      start: 0,
      goal: 8,
    };
    const badQueries: unknown[] = [
      null,
      { ...base, width: 0 },
      { ...base, height: -1 },
      { ...base, width: 1.5 },
      { ...base, blocked: new Uint8Array(8) },
      { ...base, blocked: [0, 0, 0] },
      { ...base, blocked: 'not-grid' },
      { ...base, blocked: [0, 0, 0, 0, 0, 0, 0, 0, 256] },
      { ...base, blocked: [0, 0, 0, 0, 0, 0, 0, 0, 1.5] },
      { ...base, start: -1 },
      { ...base, start: 9 },
      { ...base, start: 1.5 },
      { ...base, goal: 9 },
      { ...base, allowDiagonal: 'yes' },
      { ...base, width: PATH_MAX_CELLS + 1, height: 1, blocked: new Uint8Array(0) },
    ];
    try {
      for (const query of badQueries) {
        expectInvalid(() => ts.findPath(query as PathQuery));
        expectInvalid(() => wasm.findPath(query as PathQuery));
      }

      const badBatch: unknown[] = [
        { ...base, queries: [] },
        { ...base, queries: 'nope' },
        { ...base, queries: [{ start: 0 }] },
        { ...base, queries: [{ start: 0, goal: 99 }] },
        { ...base, allowDiagonal: 1, queries: [{ start: 0, goal: 8 }] },
        { ...base, queries: new Array(PATH_BATCH_MAX_QUERIES + 1).fill({ start: 0, goal: 8 }) },
      ];
      for (const batch of badBatch) {
        expectInvalid(() => ts.findPaths(batch as PathBatchQuery));
        expectInvalid(() => wasm.findPaths(batch as PathBatchQuery));
      }
    } finally {
      wasm.destroy();
    }
  });

  test('与独立 Dijkstra 及 rpg TileMap.findPath 对照（最短性 + 完全一致）', async () => {
    const wasm = await WasmPathfinder.create(bytesLoader, 'path');
    const ts = new TsPathfinder();
    try {
      for (const [width, height, seed] of [
        [8, 8, 11],
        [16, 16, 23],
      ] as const) {
        const blocked = makeGrid(width, height, 0.25, seed);
        for (const diagonal of [false, true]) {
          const rand = mulberry32(seed + (diagonal ? 7 : 3));
          const walkable: number[] = [];
          for (let i = 0; i < width * height; i += 1) {
            if (blocked[i] === 0) walkable.push(i);
          }
          for (let q = 0; q < 12; q += 1) {
            const start = walkable[Math.floor(rand() * walkable.length)]!;
            const goal = walkable[Math.floor(rand() * walkable.length)]!;
            const query: PathQuery = {
              width,
              height,
              blocked,
              start,
              goal,
              allowDiagonal: diagonal,
            };
            const tsResult = ts.findPath(query);
            const wasmResult = wasm.findPath(query);
            assertSameResult(wasmResult, tsResult);
            const ref = referenceCost(width, height, blocked, start, goal, diagonal);
            if (ref === null) {
              expect(wasmResult.found).toBe(false);
              expect(wasmResult.path.length).toBe(0);
            } else {
              expect(wasmResult.found).toBe(true);
              expect(wasmResult.cost).toBe(ref);
              assertValidPath(width, height, blocked, start, goal, diagonal, wasmResult);
            }
          }
        }
      }

      // 与 rpg TileMap.findPath 逐格对照（rpg 上限 256×256）
      const width = 32;
      const height = 32;
      const blocked = makeGrid(width, height, 0.25, 99);
      const map = TileMap.fromDef({
        id: 'path-cross-check',
        width,
        height,
        tiles: Array.from(blocked, (v) => (v === 0 ? 0 : 1)),
        tileTypes: [
          { id: 'floor', walkable: true },
          { id: 'wall', walkable: false },
        ],
      });
      const rand = mulberry32(777);
      for (const diagonal of [false, true]) {
        for (let q = 0; q < 40; q += 1) {
          const sx = Math.floor(rand() * width);
          const sy = Math.floor(rand() * height);
          const gx = Math.floor(rand() * width);
          const gy = Math.floor(rand() * height);
          const rpgPath = map.findPath({ x: sx, y: sy }, { x: gx, y: gy }, { allowDiagonal: diagonal });
          const query: PathQuery = {
            width,
            height,
            blocked,
            start: sy * width + sx,
            goal: gy * width + gx,
            allowDiagonal: diagonal,
          };
          const tsResult = ts.findPath(query);
          const wasmResult = wasm.findPath(query);
          assertSameResult(wasmResult, tsResult);
          if (rpgPath === null) {
            expect(tsResult.found).toBe(false);
          } else {
            expect(tsResult.found).toBe(true);
            expect(Array.from(tsResult.path)).toEqual(rpgPath.map((p) => p.y * width + p.x));
          }
        }
      }
    } finally {
      wasm.destroy();
    }
  });

  test('确定性：重复运行结果完全一致；大网格 512×512 可用', async () => {
    const wasm = await WasmPathfinder.create(bytesLoader, 'path');
    const ts = new TsPathfinder();
    try {
      const width = 48;
      const height = 48;
      const blocked = makeGrid(width, height, 0.25, 4242);
      const rand = mulberry32(31337);
      const queries: PathQuery[] = [];
      for (let i = 0; i < 20; i += 1) {
        let start = Math.floor(rand() * width * height);
        let goal = Math.floor(rand() * width * height);
        let guard = 0;
        while ((blocked[start] !== 0 || blocked[goal] !== 0) && guard < 10_000) {
          if (blocked[start] !== 0) start = Math.floor(rand() * width * height);
          if (blocked[goal] !== 0) goal = Math.floor(rand() * width * height);
          guard += 1;
        }
        queries.push({ width, height, blocked, start, goal, allowDiagonal: i % 2 === 0 });
      }
      for (const query of queries) {
        const first = wasm.findPath(query);
        const tsFirst = ts.findPath(query);
        assertSameResult(first, tsFirst);
        for (let i = 0; i < 4; i += 1) {
          assertSameResult(wasm.findPath(query), first);
        }
      }

      // 上限 512×512 开放网格
      const maxBlocked = new Uint8Array(512 * 512);
      const bigQuery: PathQuery = {
        width: 512,
        height: 512,
        blocked: maxBlocked,
        start: 0,
        goal: 512 * 512 - 1,
      };
      const bigTs = ts.findPath(bigQuery);
      const bigWasm = wasm.findPath(bigQuery);
      assertSameResult(bigWasm, bigTs);
      expect(bigWasm.found).toBe(true);
      expect(bigWasm.path.length).toBe(1023);
      expect(bigWasm.cost).toBe(1022);
    } finally {
      wasm.destroy();
    }
  });

  test('批量接口 TS/WASM 一致，并对大输出自动分块', async () => {
    const wasm = await WasmPathfinder.create(bytesLoader, 'path');
    const ts = new TsPathfinder();
    try {
      const width = 64;
      const height = 64;
      const blocked = makeGrid(width, height, 0.2, 5150);
      const rand = mulberry32(6161);
      const walkable: number[] = [];
      for (let i = 0; i < width * height; i += 1) {
        if (blocked[i] === 0) walkable.push(i);
      }
      for (const diagonal of [false, true]) {
        const queries = Array.from({ length: 24 }, () => ({
          start: walkable[Math.floor(rand() * walkable.length)]!,
          goal: walkable[Math.floor(rand() * walkable.length)]!,
        }));
        const batch: PathBatchQuery = {
          width,
          height,
          blocked,
          allowDiagonal: diagonal,
          queries,
        };
        const tsResults = ts.findPaths(batch);
        const wasmResults = wasm.findPaths(batch);
        const tsStandalone = findPathsTs(batch);
        expect(wasmResults.length).toBe(queries.length);
        for (let i = 0; i < queries.length; i += 1) {
          assertSameResult(wasmResults[i]!, tsResults[i]!);
          assertSameResult(tsResults[i]!, tsStandalone[i]!);
        }
      }

      // 256×256：cells=65536，输出上限 524288 格 → 每块最多 8 个查询；
      // 20 个查询强制 3 次 ABI 调用，结果仍须与 TS 完全一致。
      const bigW = 256;
      const bigH = 256;
      const open = new Uint8Array(bigW * bigH);
      const bigQueries = Array.from({ length: 20 }, (_, i) => ({
        start: 0,
        goal: Math.min(bigW * bigH - 1, i * 3000 + 1000),
      }));
      const bigBatch: PathBatchQuery = {
        width: bigW,
        height: bigH,
        blocked: open,
        queries: bigQueries,
      };
      const bigTs = ts.findPaths(bigBatch);
      const bigWasm = wasm.findPaths(bigBatch);
      expect(bigWasm.length).toBe(20);
      for (let i = 0; i < 20; i += 1) {
        assertSameResult(bigWasm[i]!, bigTs[i]!);
      }
    } finally {
      wasm.destroy();
    }
  });

  test('独立函数 findPathTs 可用且不依赖 WASM', () => {
    const blocked = new Uint8Array(9);
    const result = findPathTs({ width: 3, height: 3, blocked, start: 0, goal: 8 });
    expect(result.found).toBe(true);
    expect(Array.from(result.path)).toEqual([0, 1, 2, 5, 8]);
    expect(result.cost).toBe(4);
    expect(findPathsTs({ width: 3, height: 3, blocked, queries: [{ start: 0, goal: 8 }] })[0]!.found).toBe(
      true,
    );
  });
});

describe('wasm path — 内存、生命周期与回退', () => {
  test('同尺寸重复调用不持续增长线性内存（缓冲池复用）', async () => {
    const wasm = await WasmPathfinder.create(bytesLoader, 'path');
    try {
      const blocked = makeGrid(64, 64, 0.2, 8);
      const query: PathQuery = {
        width: 64,
        height: 64,
        blocked,
        start: 0,
        goal: 64 * 64 - 1,
        allowDiagonal: true,
      };
      // 保证端点可走
      blocked[0] = 0;
      blocked[blocked.length - 1] = 0;
      wasm.findPath(query);
      const afterWarmup = wasm.memoryBytes();
      for (let i = 0; i < 30; i += 1) {
        wasm.findPath(query);
      }
      expect(wasm.memoryBytes()).toBe(afterWarmup);
    } finally {
      wasm.destroy();
    }
  });

  test('缓冲池预算为 0 时不滞留大块线性内存', async () => {
    const wasm = await WasmPathfinder.create(bytesLoader, 'path', { maxPoolBytes: 0 });
    try {
      const blocked = new Uint8Array(128 * 128);
      const query: PathQuery = {
        width: 128,
        height: 128,
        blocked,
        start: 0,
        goal: 128 * 128 - 1,
        allowDiagonal: true,
      };
      wasm.findPath(query);
      const afterFirst = wasm.memoryBytes();
      for (let i = 0; i < 20; i += 1) {
        wasm.findPath(query);
      }
      expect(wasm.memoryBytes()).toBeLessThanOrEqual(afterFirst + 2 * 1024 * 1024);
    } finally {
      wasm.destroy();
    }
  });

  test('destroy 后调用抛错，destroy 可重复调用', async () => {
    const wasm = await WasmPathfinder.create(bytesLoader, 'path');
    wasm.destroy();
    expect(() => wasm.destroy()).not.toThrow();
    const blocked = new Uint8Array(4);
    expect(() => wasm.findPath({ width: 2, height: 2, blocked, start: 0, goal: 3 })).toThrow(
      /destroyed/,
    );
    expect(() =>
      wasm.findPaths({ width: 2, height: 2, blocked, queries: [{ start: 0, goal: 3 }] }),
    ).toThrow(/destroyed/);
  });

  test('加载失败时 createPathfinder 显式回退到 TS', async () => {
    const failingLoader: WasmLoader = {
      kind: 'bytes',
      load() {
        return Promise.reject(new Error('module not found'));
      },
    };
    const reasons: unknown[] = [];
    const backend: PathfinderBackend = await createPathfinder(failingLoader, 'path', {
      onFallback: (reason) => reasons.push(reason),
    });
    expect(backend.kind).toBe('ts');
    expect(reasons.length).toBe(1);
    expect(backend.memoryBytes()).toBe(0);
    const blocked = new Uint8Array(9);
    const result = backend.findPath({ width: 3, height: 3, blocked, start: 0, goal: 8 });
    expect(result.found).toBe(true);
    expect(Array.from(result.path)).toEqual([0, 1, 2, 5, 8]);

    let rejected = false;
    try {
      await WasmPathfinder.create(failingLoader, 'path');
    } catch {
      rejected = true;
    }
    expect(rejected).toBe(true);
  });

  test('ABI 版本不匹配抛 WasmPathAbiMismatchError，createPathfinder 回退 TS', async () => {
    const mem = new ArrayBuffer(0);
    const mismatchLoader: WasmLoader = {
      kind: 'bytes',
      load<TExports>() {
        return Promise.resolve({
          exports: { vento_abi_version: () => 2 } as unknown as TExports,
          memory: { buffer: mem },
          buffer: () => mem,
        });
      },
    };
    let caught: unknown;
    try {
      await WasmPathfinder.create(mismatchLoader, 'path');
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(WasmPathAbiMismatchError);
    expect((caught as WasmPathAbiMismatchError).expected).toBe(1);
    expect((caught as WasmPathAbiMismatchError).actual).toBe(2);

    const reasons: unknown[] = [];
    const backend = await createPathfinder(mismatchLoader, 'path', {
      onFallback: (reason) => reasons.push(reason),
    });
    expect(backend.kind).toBe('ts');
    expect(reasons.length).toBe(1);
    expect(reasons[0]).toBeInstanceOf(WasmPathAbiMismatchError);
  });

  test('成功加载时 createPathfinder 返回 WASM 后端且不触发回退', async () => {
    const reasons: unknown[] = [];
    const backend = await createPathfinder(bytesLoader, 'path', {
      onFallback: (reason) => reasons.push(reason),
    });
    try {
      expect(backend.kind).toBe('wasm');
      expect(reasons).toEqual([]);
      const blocked = new Uint8Array(9);
      expect(backend.findPath({ width: 3, height: 3, blocked, start: 0, goal: 8 }).found).toBe(true);
    } finally {
      backend.destroy();
    }
  });

  test('WASM 意外状态码映射为 WasmPathCallError（构造伪实例）', async () => {
    const mem = new ArrayBuffer(1 << 20);
    let bump = 16;
    const fakeExports = {
      vento_abi_version: () => 1,
      vento_alloc: (size: number) => {
        const ptr = bump;
        bump += (size + 3) & ~3;
        return ptr;
      },
      vento_free: () => {},
      vento_path_find: () => PATH_STATUS.INVALID_ARGUMENT,
      vento_path_find_batch: () => PATH_STATUS.BUFFER_TOO_SMALL,
    };
    const fakeLoader: WasmLoader = {
      kind: 'bytes',
      load<TExports>() {
        return Promise.resolve({
          exports: fakeExports as unknown as TExports,
          memory: { buffer: mem },
          buffer: () => mem,
        });
      },
    };
    const wasm = await WasmPathfinder.create(fakeLoader, 'path');
    const blocked = new Uint8Array(9);
    let singleError: unknown;
    try {
      wasm.findPath({ width: 3, height: 3, blocked, start: 0, goal: 8 });
    } catch (error) {
      singleError = error;
    }
    expect(singleError).toBeInstanceOf(WasmPathCallError);
    expect((singleError as WasmPathCallError).status).toBe(PATH_STATUS.INVALID_ARGUMENT);
    expect((singleError as WasmPathCallError).fn).toBe('vento_path_find');

    let batchError: unknown;
    try {
      wasm.findPaths({ width: 3, height: 3, blocked, queries: [{ start: 0, goal: 8 }] });
    } catch (error) {
      batchError = error;
    }
    expect(batchError).toBeInstanceOf(WasmPathCallError);
    expect((batchError as WasmPathCallError).status).toBe(PATH_STATUS.BUFFER_TOO_SMALL);
    expect((batchError as WasmPathCallError).fn).toBe('vento_path_find_batch');
    wasm.destroy();
  });
});

describe('wasm path — 静态边界、文档与基准脚本', () => {
  const readSrc = (name: string): Promise<string> =>
    Bun.file(new URL(`../packages/wasm/path/src/${name}`, import.meta.url)).text();

  test('TS 源码无 DOM/Node/随机/时钟/直接 WebAssembly 依赖', async () => {
    const forbidden =
      /\bMath\.random\b|\bDate\.now\b|\bnew Date\b|\bperformance\.now\b|\bsetTimeout\b|\bsetInterval\b|\bdocument\b|\bwindow\b|\bBun\.|\bprocess\.|\bfetch\s*\(|\bWebAssembly\b/;
    for (const name of ['abi.ts', 'fallback.ts', 'index.ts']) {
      const source = await readSrc(name);
      expect(source).not.toMatch(forbidden);
    }
    const libRs = await Bun.file(new URL('../packages/wasm/path/src/lib.rs', import.meta.url)).text();
    expect(libRs).not.toContain('use wasm_bindgen');
    expect(libRs).not.toContain('#[wasm_bindgen]');
    expect(libRs).not.toContain('std::time');
    expect(libRs).not.toContain('std::thread');
    expect(libRs).not.toContain('rand::');
    expect(libRs).not.toContain('wasm_bindgen');
  });

  test('README 记录 ABI、算法、状态码与宿主机基准免责声明', async () => {
    const readme = await Bun.file(new URL('../packages/wasm/path/README.md', import.meta.url)).text();
    for (const required of [
      'vento_path_find',
      'vento_path_find_batch',
      'vento_abi_version',
      'vento_alloc',
      'vento_free',
      'BUFFER_TOO_SMALL',
      'NO_PATH',
      'INVALID_ARGUMENT',
      '禁止穿角',
      'allowDiagonal',
      'MAX_CELLS',
      '2026-12-16',
      '宿主机',
      '不是目标平台',
      '尚未在 Web 与微信小游戏真机验证',
      'WXWebAssembly',
      'WebAssembly.Global',
      'bench-wasm-path',
    ]) {
      expect(readme).toContain(required);
    }
    expect(readme).toContain('未把 `packages/rpg/src/tilemap.ts` 迁移到本模块');
  });

  test('benchmark 脚本存在、含宿主机免责声明、确定性且不使用 Math.random', async () => {
    const script = await Bun.file(new URL('tools/bench-wasm-path.ts', ROOT)).text();
    expect(script).toContain('NOT platform/device evidence');
    expect(script).toContain('宿主机');
    expect(script).toContain('TsPathfinder');
    expect(script).toContain('WasmPathfinder');
    expect(script).toContain('mulberry32');
    expect(script).not.toContain('Math.random');
    expect(script).toContain('docs/architecture/03-wasm-boundary.md');
  });
});
