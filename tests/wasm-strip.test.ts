import { describe, expect, test } from 'bun:test';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { stripGlobalExports } from '../tools/wasm/strip-global-exports';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const RAW_ARTIFACT = join(ROOT, 'target', 'wasm32-unknown-unknown', 'release', 'vento_wasm_math.wasm');
const DIST_WASM = join(ROOT, 'packages', 'wasm', 'math', 'dist', 'math.wasm');

const rawExists = await Bun.file(RAW_ARTIFACT).exists();

describe('stripGlobalExports', () => {
  test.skipIf(!rawExists)('剥离 Rust cdylib 默认导出的 __data_end / __heap_base', async () => {
    const raw = new Uint8Array(await Bun.file(RAW_ARTIFACT).arrayBuffer());
    const result = stripGlobalExports(raw);

    expect([...result.removed].sort()).toEqual(['__data_end', '__heap_base']);

    const compiled = await WebAssembly.compile(result.bytes);
    const globals = WebAssembly.Module.exports(compiled).filter((e) => e.kind === 'global');
    expect(globals).toEqual([]);
  });

  test.skipIf(!rawExists)('剥离后模块功能不受影响', async () => {
    const raw = new Uint8Array(await Bun.file(RAW_ARTIFACT).arrayBuffer());
    const result = stripGlobalExports(raw);

    const { instance } = await WebAssembly.instantiate(result.bytes, {});
    const exports = instance.exports as {
      memory: WebAssembly.Memory;
      vento_alloc(size: number): number;
      vento_free(ptr: number, size: number): void;
      math_transform_points_2d(
        mPtr: number,
        mLen: number,
        pPtr: number,
        pLen: number,
        oPtr: number,
        oLen: number,
      ): number;
    };

    const matrix = [2, 0, 0, 3, 10, 20];
    const points = [1, 1];
    const mPtr = exports.vento_alloc(matrix.length * 4);
    const pPtr = exports.vento_alloc(points.length * 4);
    const oPtr = exports.vento_alloc(points.length * 4);

    new Float32Array(exports.memory.buffer, mPtr, matrix.length).set(matrix);
    new Float32Array(exports.memory.buffer, pPtr, points.length).set(points);

    const status = exports.math_transform_points_2d(mPtr, 6, pPtr, 2, oPtr, 2);
    expect(status).toBe(0);

    const out = new Float32Array(exports.memory.buffer, oPtr, 2);
    expect(Array.from(out)).toEqual([12, 23]);

    exports.vento_free(mPtr, matrix.length * 4);
    exports.vento_free(pPtr, points.length * 4);
    exports.vento_free(oPtr, points.length * 4);
  });

  test('幂等：已剥离的产物再次处理不变', async () => {
    const dist = new Uint8Array(await Bun.file(DIST_WASM).arrayBuffer());
    const result = stripGlobalExports(dist);

    expect(result.removed).toEqual([]);
    expect(result.bytes).toBe(dist);
  });

  test('非法输入抛错', () => {
    expect(() => stripGlobalExports(new Uint8Array([1, 2, 3]))).toThrow(RangeError);
    expect(() => stripGlobalExports(new Uint8Array(16))).toThrow(RangeError);
  });
});
