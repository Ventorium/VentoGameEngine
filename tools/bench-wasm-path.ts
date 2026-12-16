/**
 * path 模块基准测试：WASM vs TS 回退（单查询逐次调用 vs 共享网格批量调用）。
 *
 * ⚠️ **这是宿主机（Bun）上的基准，不是平台性能证据。**
 * 按 `docs/architecture/03-wasm-boundary.md` §6，启用 WASM 模块必须以
 * 目标平台（至少 Web + 微信小游戏真机）的实测为准，且需显著优于 TS（例如 ≥ 2×）。
 * 本脚本只用于快速判断"是否值得继续投入"，不得作为在业务/核心启用 WASM 的依据。
 *
 * 用法：`bun run tools/bench-wasm-path.ts`
 */

import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createBytesLoader } from '../packages/wasm/runtime/src/index';
import {
  TsPathfinder,
  WasmPathfinder,
  type PathBatchQuery,
  type PathQuery,
  type PathResult,
} from '../packages/wasm/path/src/index';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const WARMUP = 3;
const ROUNDS = 7;

/** 确定性伪随机（mulberry32），保证结果可复现。 */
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

interface Scenario {
  readonly name: string;
  readonly width: number;
  readonly height: number;
  readonly density: number;
  readonly diagonal: boolean;
  readonly queryCount: number;
  /** 可选：固定起终点（例如最远路径 / 不可达场景）。 */
  readonly fixedQueries?: readonly { start: number; goal: number }[];
  /** 可选：额外的障碍格（在随机障碍后应用）。 */
  readonly extraBlocked?: (blocked: Uint8Array, width: number, height: number) => void;
}

interface PreparedScenario {
  readonly scenario: Scenario;
  readonly grid: Uint8Array;
  readonly batch: PathBatchQuery;
  readonly single: PathQuery[];
}

function prepare(scenario: Scenario, seed: number): PreparedScenario {
  const rand = mulberry32(seed);
  const { width, height, density } = scenario;
  const cells = width * height;
  const blocked = new Uint8Array(cells);
  if (density > 0) {
    for (let i = 0; i < cells; i += 1) {
      blocked[i] = rand() < density ? 1 : 0;
    }
  }
  scenario.extraBlocked?.(blocked, width, height);

  const walkable: number[] = [];
  for (let i = 0; i < cells; i += 1) {
    if (blocked[i] === 0) walkable.push(i);
  }
  if (walkable.length < 2) throw new Error(`scenario ${scenario.name}: grid has no walkable cells`);

  const endpoints: { start: number; goal: number }[] = [];
  if (scenario.fixedQueries) {
    for (const endpoint of scenario.fixedQueries) endpoints.push(endpoint);
  } else {
    for (let i = 0; i < scenario.queryCount; i += 1) {
      const start = walkable[Math.floor(rand() * walkable.length)]!;
      const goal = walkable[Math.floor(rand() * walkable.length)]!;
      endpoints.push({ start, goal });
    }
  }

  const batch: PathBatchQuery = {
    width,
    height,
    blocked,
    allowDiagonal: scenario.diagonal,
    queries: endpoints,
  };
  const single: PathQuery[] = endpoints.map((endpoint) => ({
    width,
    height,
    blocked,
    allowDiagonal: scenario.diagonal,
    start: endpoint.start,
    goal: endpoint.goal,
  }));
  return { scenario, grid: blocked, batch, single };
}

function makeScenarios(): Scenario[] {
  const corner = (w: number, h: number, fromTopLeft: boolean) =>
    fromTopLeft
      ? { start: 0, goal: w * h - 1 }
      : { start: w - 1, goal: (h - 1) * w };

  return [
    {
      name: 'open-64-long-4dir',
      width: 64,
      height: 64,
      density: 0,
      diagonal: false,
      queryCount: 1,
      fixedQueries: [corner(64, 64, true), corner(64, 64, false)],
    },
    {
      name: 'open-64-long-8dir',
      width: 64,
      height: 64,
      density: 0,
      diagonal: true,
      queryCount: 1,
      fixedQueries: [corner(64, 64, true), corner(64, 64, false)],
    },
    {
      name: 'sparse-32-4dir',
      width: 32,
      height: 32,
      density: 0.2,
      diagonal: false,
      queryCount: 32,
    },
    {
      name: 'sparse-64-4dir',
      width: 64,
      height: 64,
      density: 0.2,
      diagonal: false,
      queryCount: 32,
    },
    {
      name: 'sparse-128-4dir',
      width: 128,
      height: 128,
      density: 0.2,
      diagonal: false,
      queryCount: 32,
    },
    {
      name: 'sparse-64-8dir',
      width: 64,
      height: 64,
      density: 0.2,
      diagonal: true,
      queryCount: 32,
    },
    {
      name: 'sparse-128-8dir',
      width: 128,
      height: 128,
      density: 0.2,
      diagonal: true,
      queryCount: 32,
    },
    {
      name: 'sparse-128-4dir-64q',
      width: 128,
      height: 128,
      density: 0.2,
      diagonal: false,
      queryCount: 64,
    },
    {
      name: 'dense-128-4dir',
      width: 128,
      height: 128,
      density: 0.35,
      diagonal: false,
      queryCount: 32,
    },
    {
      name: 'unreachable-64-wall-4dir',
      width: 64,
      height: 64,
      density: 0,
      diagonal: false,
      queryCount: 16,
      extraBlocked: (blocked, width, height) => {
        const wallX = width >> 1;
        for (let y = 0; y < height; y += 1) blocked[y * width + wallX] = 1;
      },
      fixedQueries: Array.from({ length: 16 }, (_, y) => ({
        start: y * 64 + 2, // 左半区
        goal: y * 64 + 40, // 右半区（与左侧隔墙）
      })),
    },
  ];
}

function resultsEqual(a: PathResult, b: PathResult): boolean {
  if (a.found !== b.found) return false;
  if (a.visited !== b.visited || a.cost !== b.cost) return false;
  if (a.path.length !== b.path.length) return false;
  for (let i = 0; i < a.path.length; i += 1) {
    if (a.path[i] !== b.path[i]) return false;
  }
  return true;
}

function time(fn: () => void): number {
  const start = performance.now();
  fn();
  return performance.now() - start;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1]! + sorted[mid]!) / 2 : sorted[mid]!;
}

interface Stats {
  readonly found: number;
  readonly avgLen: number;
  readonly avgVisited: number;
}

function summarize(results: readonly PathResult[]): Stats {
  let found = 0;
  let len = 0;
  let visited = 0;
  for (const result of results) {
    if (result.found) found += 1;
    len += result.path.length;
    visited += result.visited;
  }
  return {
    found,
    avgLen: len / results.length,
    avgVisited: visited / results.length,
  };
}

const loader = createBytesLoader(async (path) => {
  const file = Bun.file(join(ROOT, 'packages', 'wasm', 'path', 'dist', path));
  return file.arrayBuffer();
});

const wasm = await WasmPathfinder.create(loader, 'path');
const ts = new TsPathfinder();

console.log('path A* — host benchmark (Bun on macOS arm64, NOT platform/device evidence)');
console.log(`runtime: Bun ${Bun.version} | platform: ${process.platform}-${process.arch}`);
console.log(`warmup: ${WARMUP} | rounds: ${ROUNDS} | statistic: median\n`);

console.log(
  [
    'scenario'.padEnd(27),
    'mode'.padEnd(6),
    'grid'.padEnd(9),
    'density'.padEnd(7),
    'queries'.padEnd(7),
    'found'.padEnd(6),
    'avgLen'.padEnd(7),
    'avgVisit'.padEnd(8),
    'ts(ms)'.padStart(8),
    'wasm(ms)'.padStart(8),
    'speedup'.padStart(8),
  ].join(' '),
);
console.log('-'.repeat(135));

const scenarios = makeScenarios().map((scenario, i) => prepare(scenario, 20261216 + i * 97));

let mismatch = 0;
for (const prepared of scenarios) {
  const { scenario, batch, single } = prepared;
  const batchTsResults = ts.findPaths(batch);
  const batchWasmResults = wasm.findPaths(batch);
  if (
    batchTsResults.length !== batchWasmResults.length ||
    batchTsResults.some((result, i) => !resultsEqual(result, batchWasmResults[i]!))
  ) {
    mismatch += 1;
    throw new Error(`TS/WASM batch mismatch in scenario ${scenario.name}`);
  }
  for (let i = 0; i < single.length; i += 1) {
    if (!resultsEqual(ts.findPath(single[i]!), wasm.findPath(single[i]!))) {
      mismatch += 1;
      throw new Error(`TS/WASM single mismatch in scenario ${scenario.name} query ${i}`);
    }
  }

  const stats = summarize(batchTsResults);
  const gridLabel = `${scenario.width}x${scenario.height}`;
  const densityLabel = `${Math.round(scenario.density * 100)}%`;

  // 单查询：每次调用处理整张网格（WASM 每次需要拷贝网格）
  const runSingle = (backend: TsPathfinder | WasmPathfinder): void => {
    for (const query of single) backend.findPath(query);
  };
  for (let i = 0; i < WARMUP; i += 1) {
    runSingle(ts);
    runSingle(wasm);
  }
  const singleTs: number[] = [];
  const singleWasm: number[] = [];
  for (let i = 0; i < ROUNDS; i += 1) {
    singleTs.push(time(() => runSingle(ts)));
    singleWasm.push(time(() => runSingle(wasm)));
  }

  // 批量：共享网格，一次（或按输出上限分块）处理全部查询
  const runBatch = (backend: TsPathfinder | WasmPathfinder): void => {
    backend.findPaths(batch);
  };
  for (let i = 0; i < WARMUP; i += 1) {
    runBatch(ts);
    runBatch(wasm);
  }
  const batchTs: number[] = [];
  const batchWasm: number[] = [];
  for (let i = 0; i < ROUNDS; i += 1) {
    batchTs.push(time(() => runBatch(ts)));
    batchWasm.push(time(() => runBatch(wasm)));
  }

  for (const [mode, tsSamples, wasmSamples] of [
    ['single', singleTs, singleWasm],
    ['batch', batchTs, batchWasm],
  ] as const) {
    const tsMs = median(tsSamples);
    const wasmMs = median(wasmSamples);
    const speedup = wasmMs > 0 ? tsMs / wasmMs : Number.POSITIVE_INFINITY;
    console.log(
      [
        scenario.name.padEnd(27),
        mode.padEnd(6),
        gridLabel.padEnd(9),
        densityLabel.padEnd(7),
        String(single.length).padEnd(7),
        String(stats.found).padEnd(6),
        stats.avgLen.toFixed(1).padEnd(7),
        stats.avgVisited.toFixed(1).padEnd(8),
        tsMs.toFixed(3).padStart(8),
        wasmMs.toFixed(3).padStart(8),
        `${speedup.toFixed(2)}x`.padStart(8),
      ].join(' '),
    );
  }
}

console.log(`\nTS/WASM consistency mismatches: ${mismatch}`);
console.log(`wasm linear memory: ${(wasm.memoryBytes() / 1024).toFixed(0)} KB`);
console.log('\n⚠️ 宿主机 Bun 基准仅用于工具链验证，不是 Web/微信真机性能证据。');
console.log('   按 docs/architecture/03-wasm-boundary.md §6，启用前必须在目标平台实测且显著优于 TS。');
wasm.destroy();
