/**
 * math 模块基准测试：WASM vs TS 回退。
 *
 * ⚠️ **这是宿主机（Bun）上的基准，不是平台性能证据。**
 * 按 `docs/architecture/03-wasm-boundary.md` §6，启用 WASM 模块必须以
 * 目标平台（至少 Web + 微信小游戏真机）的实测为准。本脚本只用于
 * 快速判断"是否值得继续投入"。
 *
 * 用法：`bun run tools/bench-wasm-math.ts`
 */

import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createBytesLoader } from '../packages/wasm/runtime/src/index';
import { TsMath, WasmMath } from '../packages/wasm/math/src/index';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const SIZES = [1_000, 10_000, 100_000, 1_000_000];
const WARMUP = 3;
const ROUNDS = 10;

function makePoints(count: number): Float32Array {
  const pts = new Float32Array(count * 2);
  for (let i = 0; i < pts.length; i++) {
    pts[i] = Math.sin(i * 0.37) * 500;
  }
  return pts;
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

const loader = createBytesLoader(async (path) => {
  const file = Bun.file(join(ROOT, 'packages', 'wasm', 'math', 'dist', path));
  return file.arrayBuffer();
});

const wasm = await WasmMath.create(loader, 'math');
const ts = new TsMath();

const matrix = [1.2, 0.3, -0.3, 1.2, 40, -15];

console.log('math_transform_points_2d — host benchmark (Bun, not platform evidence)\n');
console.log('points      ts(ms)    wasm(ms)   speedup');
console.log('--------------------------------------------');

for (const count of SIZES) {
  const points = makePoints(count);
  const outTs = new Float32Array(points.length);
  const outWasm = new Float32Array(points.length);

  for (let i = 0; i < WARMUP; i++) {
    ts.transformPoints2D(matrix, points, outTs);
    wasm.transformPoints2D(matrix, points, outWasm);
  }

  const tsTimes: number[] = [];
  const wasmTimes: number[] = [];
  for (let i = 0; i < ROUNDS; i++) {
    tsTimes.push(time(() => ts.transformPoints2D(matrix, points, outTs)));
    wasmTimes.push(time(() => wasm.transformPoints2D(matrix, points, outWasm)));
  }

  const tsMs = median(tsTimes);
  const wasmMs = median(wasmTimes);
  console.log(
    `${String(count).padStart(8)}  ${tsMs.toFixed(3).padStart(8)}  ${wasmMs
      .toFixed(3)
      .padStart(9)}  ${(tsMs / wasmMs).toFixed(2).padStart(7)}x`,
  );
}

console.log(`\nwasm linear memory: ${(wasm.memoryBytes() / 1024).toFixed(0)} KB`);
wasm.destroy();
