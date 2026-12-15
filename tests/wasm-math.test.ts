import { describe, expect, test } from 'bun:test';

import { createBytesLoader, type WasmLoader } from '../packages/wasm/runtime/src/index';
import {
  createMathBackend,
  EXPECTED_ABI_VERSION,
  MAT2D_LEN,
  TsMath,
  WasmMath,
} from '../packages/wasm/math/src/index';

const DIST = new URL('../packages/wasm/math/dist/', import.meta.url);

const bytesLoader = createBytesLoader(async (path) => Bun.file(new URL(path, DIST)).arrayBuffer());

/** 确定性伪随机，保证测试可复现。 */
function makeRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0xffffffff;
  };
}

function randomArray(length: number, rand: () => number, scale = 100): Float32Array {
  const arr = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    arr[i] = (rand() * 2 - 1) * scale;
  }
  return arr;
}

function expectClose(actual: ArrayLike<number>, expected: ArrayLike<number>, eps = 1e-3): void {
  expect(actual.length).toBe(expected.length);
  for (let i = 0; i < actual.length; i++) {
    const a = actual[i]!;
    const e = expected[i]!;
    if (Math.abs(a - e) > eps) {
      throw new Error(`index ${i}: ${a} != ${e} (eps ${eps})`);
    }
  }
}

async function createWasmMath(): Promise<WasmMath> {
  return WasmMath.create(bytesLoader, 'math');
}

describe('wasm math — 模块约束', () => {
  test('ABI 版本匹配', async () => {
    const math = await createWasmMath();
    expect(math.kind).toBe('wasm');
    // WasmMath.create 内部已校验，这里再确认常量一致
    expect(EXPECTED_ABI_VERSION).toBe(1);
    math.destroy();
  });

  test('不导出 WebAssembly.Global（iOS 不支持）', async () => {
    const bytes = await Bun.file(new URL('math.wasm', DIST)).arrayBuffer();
    const compiled = await WebAssembly.compile(bytes);
    const globals = WebAssembly.Module.exports(compiled).filter((e) => e.kind === 'global');
    expect(globals).toEqual([]);
  });

  test('导出约定的内存管理符号', async () => {
    const bytes = await Bun.file(new URL('math.wasm', DIST)).arrayBuffer();
    const compiled = await WebAssembly.compile(bytes);
    const names = WebAssembly.Module.exports(compiled).map((e) => e.name);
    for (const required of ['memory', 'vento_abi_version', 'vento_alloc', 'vento_free']) {
      expect(names).toContain(required);
    }
  });
});

describe('wasm math — 与 TS 回退的一致性', () => {
  test('transformPoints2D 输出一致', async () => {
    const math = await createWasmMath();
    const ts = new TsMath();
    const rand = makeRandom(42);

    for (const count of [1, 7, 128, 4096]) {
      const matrix = randomArray(MAT2D_LEN, rand, 2);
      const points = randomArray(count * 2, rand, 500);

      const outWasm = new Float32Array(points.length);
      const outTs = new Float32Array(points.length);

      math.transformPoints2D(matrix, points, outWasm);
      ts.transformPoints2D(matrix, points, outTs);

      expectClose(outWasm, outTs);
    }

    math.destroy();
  });

  test('mat2dMulBatch 输出一致', async () => {
    const math = await createWasmMath();
    const ts = new TsMath();
    const rand = makeRandom(7);

    for (const count of [1, 5, 64, 1024]) {
      const a = randomArray(count * MAT2D_LEN, rand, 2);
      const b = randomArray(count * MAT2D_LEN, rand, 2);

      const outWasm = new Float32Array(a.length);
      const outTs = new Float32Array(a.length);

      math.mat2dMulBatch(a, b, outWasm);
      ts.mat2dMulBatch(a, b, outTs);

      expectClose(outWasm, outTs);
    }

    math.destroy();
  });

  test('非法参数的校验语义一致', async () => {
    const math = await createWasmMath();
    const ts = new TsMath();
    const matrix = new Float32Array(MAT2D_LEN);
    const points = new Float32Array(4);
    const out = new Float32Array(4);

    // 矩阵长度错误
    expect(() => math.transformPoints2D(new Float32Array(5), points, out)).toThrow(RangeError);
    expect(() => ts.transformPoints2D(new Float32Array(5), points, out)).toThrow(RangeError);

    // 点数量为奇数
    expect(() => math.transformPoints2D(matrix, new Float32Array(3), new Float32Array(3))).toThrow(
      RangeError,
    );
    expect(() => ts.transformPoints2D(matrix, new Float32Array(3), new Float32Array(3))).toThrow(
      RangeError,
    );

    // out 长度不匹配
    expect(() => math.transformPoints2D(matrix, points, new Float32Array(2))).toThrow(RangeError);
    expect(() => ts.transformPoints2D(matrix, points, new Float32Array(2))).toThrow(RangeError);

    // 矩阵批量长度不是 6 的倍数
    const bad = new Float32Array(7);
    expect(() => math.mat2dMulBatch(bad, bad, new Float32Array(7))).toThrow(RangeError);
    expect(() => ts.mat2dMulBatch(bad, bad, new Float32Array(7))).toThrow(RangeError);

    math.destroy();
  });
});

describe('wasm math — 内存与生命周期', () => {
  test('同尺寸重复调用不持续增长线性内存（缓冲区池复用）', async () => {
    const math = await createWasmMath();
    const rand = makeRandom(99);
    const matrix = randomArray(MAT2D_LEN, rand, 2);
    const points = randomArray(2048, rand, 500);
    const out = new Float32Array(points.length);

    math.transformPoints2D(matrix, points, out);
    const afterWarmup = math.memoryBytes();

    for (let i = 0; i < 200; i++) {
      math.transformPoints2D(matrix, points, out);
    }

    expect(math.memoryBytes()).toBe(afterWarmup);
    math.destroy();
  });

  test('缓冲池字节预算为 0 时不滞留大块线性内存', async () => {
    const math = await WasmMath.create(bytesLoader, 'math', { maxPoolBytes: 0 });
    const rand = makeRandom(123);
    const matrix = randomArray(MAT2D_LEN, rand, 2);
    const points = randomArray(100_000, rand, 500); // 单个缓冲区约 800KB
    const out = new Float32Array(points.length);

    math.transformPoints2D(matrix, points, out);
    const afterFirst = math.memoryBytes();

    for (let i = 0; i < 50; i++) {
      math.transformPoints2D(matrix, points, out);
    }

    // 线性内存只增不减；这里要求不出现持续增长
    expect(math.memoryBytes()).toBeLessThanOrEqual(afterFirst + 2 * 1024 * 1024);
    math.destroy();
  });

  test('destroy 之后调用会抛错', async () => {
    const math = await createWasmMath();
    math.destroy();

    expect(() =>
      math.transformPoints2D(new Float32Array(MAT2D_LEN), new Float32Array(2), new Float32Array(2)),
    ).toThrow();
  });

  test('destroy 可重复调用', async () => {
    const math = await createWasmMath();
    math.destroy();
    expect(() => math.destroy()).not.toThrow();
  });
});

describe('wasm math — 回退', () => {
  const failingLoader: WasmLoader = {
    kind: 'bytes',
    load() {
      return Promise.reject(new Error('module not found'));
    },
  };

  test('加载失败时回退到 TS 实现并显式上报', async () => {
    const reasons: unknown[] = [];
    const backend = await createMathBackend(failingLoader, 'math', {
      onFallback: (reason) => reasons.push(reason),
    });

    expect(backend.kind).toBe('ts');
    expect(reasons.length).toBe(1);
    expect(backend.memoryBytes()).toBe(0);

    const out = new Float32Array(2);
    backend.transformPoints2D([1, 0, 0, 1, 5, 5], [1, 1], out);
    expect(Array.from(out)).toEqual([6, 6]);
  });
});
