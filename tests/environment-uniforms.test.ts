/**
 * 统一环境 Uniform 块布局、打包、little-endian 字节编码与插值测试。
 */

import { describe, expect, test } from 'bun:test';

import { EngineError, isEngineError } from '../packages/core/src/index';
import {
  ENVIRONMENT_UNIFORM_BYTES,
  ENVIRONMENT_UNIFORM_FLOATS,
  ENVIRONMENT_UNIFORM_LAYOUT,
  environmentUniformBytes,
  environmentUniformsEqual,
  interpolateEnvironmentUniforms,
  packEnvironmentUniforms,
  TAU,
} from '../packages/environment/src/index';
import type { EnvironmentUniforms } from '../packages/environment/src/index';

function baseUniforms(): EnvironmentUniforms {
  return {
    sunDirection: [0.25, 0.5, 0.75],
    sunColor: [0.125, 0.25, 0.375, 0.5],
    ambientColor: [0.0625, 0.125, 0.1875, 0.25],
    fogColor: [0.5, 0.625, 0.75, 1],
    fogDensity: 0.25,
    timeOfDay: 0.5,
    wetness: 0.75,
    snowAmount: 0.375,
    wind: [1.5, -2.25, 3.5, 1.25],
  };
}

const EXPECTED_FLOATS = [
  0.25, 0.5, 0.75, 0,
  0.125, 0.25, 0.375, 0.5,
  0.0625, 0.125, 0.1875, 0.25,
  0.5, 0.625, 0.75, 1,
  0.25, 0.5, 0.75, 0.375,
  1.5, -2.25, 3.5, 1.25,
];

function expectInvalid(fn: () => unknown, path?: string): EngineError {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(isEngineError(caught)).toBe(true);
  const err = caught as EngineError;
  expect(err.code).toBe('INVALID_ARGUMENT');
  expect(typeof err.details?.['path']).toBe('string');
  if (path !== undefined) expect(err.details?.['path']).toBe(path);
  expect(typeof err.hint).toBe('string');
  expect((err.hint ?? '').length).toBeGreaterThan(0);
  return err;
}

describe('ENVIRONMENT_UNIFORM_LAYOUT（WebGPU UBO 与 WebGL2 std140 一致）', () => {
  test('常量与 01 §6 字段顺序/偏移完全一致', () => {
    expect(ENVIRONMENT_UNIFORM_LAYOUT).toEqual({
      sunDirection: { offsetFloats: 0, components: 3 },
      sunColor: { offsetFloats: 4, components: 4 },
      ambientColor: { offsetFloats: 8, components: 4 },
      fogColor: { offsetFloats: 12, components: 4 },
      fogDensity: { offsetFloats: 16, components: 1 },
      timeOfDay: { offsetFloats: 17, components: 1 },
      wetness: { offsetFloats: 18, components: 1 },
      snowAmount: { offsetFloats: 19, components: 1 },
      wind: { offsetFloats: 20, components: 4 },
    });
    expect(ENVIRONMENT_UNIFORM_FLOATS).toBe(24);
    expect(ENVIRONMENT_UNIFORM_BYTES).toBe(96);
    expect(ENVIRONMENT_UNIFORM_FLOATS * 4).toBe(ENVIRONMENT_UNIFORM_BYTES);
  });

  test('区间无重叠、padding float 3、总占用 24 floats / 96 bytes、向量 16 字节对齐', () => {
    const used = new Set<number>();
    for (const [name, field] of Object.entries(ENVIRONMENT_UNIFORM_LAYOUT)) {
      if (field.components > 1) {
        // vec3/vec4 起始满足 16 字节对齐；标量只需 4 字节对齐
        expect(field.offsetFloats % 4).toBe(0);
        expect((field.offsetFloats * 4) % 16).toBe(0);
      }
      for (let i = 0; i < field.components; i += 1) {
        const index = field.offsetFloats + i;
        expect(used.has(index)).toBe(false);
        expect(index).toBeLessThan(ENVIRONMENT_UNIFORM_FLOATS);
        used.add(index);
      }
      expect(name.length).toBeGreaterThan(0);
    }
    expect(used.has(3)).toBe(false); // sunDirection 后的 padding
    expect(used.size).toBe(23);
    expect(ENVIRONMENT_UNIFORM_FLOATS - used.size).toBe(1);
    expect(ENVIRONMENT_UNIFORM_BYTES % 16).toBe(0);
  });
});

describe('packEnvironmentUniforms', () => {
  test('按布局写入 24 floats，padding float 3 为 0，不修改输入', () => {
    const uniforms = baseUniforms();
    const snapshot = JSON.parse(JSON.stringify(uniforms)) as unknown;
    const packed = packEnvironmentUniforms(uniforms);
    expect(packed).toBeInstanceOf(Float32Array);
    expect(packed.length).toBe(24);
    expect(Array.from(packed)).toEqual(EXPECTED_FLOATS);
    expect(packed[3]).toBe(0);
    expect(uniforms as unknown).toEqual(snapshot as unknown);
  });

  test('out 复用写入同一数组并返回 out', () => {
    const out = new Float32Array(24).fill(99);
    const result = packEnvironmentUniforms(baseUniforms(), out);
    expect(result).toBe(out);
    expect(Array.from(out)).toEqual(EXPECTED_FLOATS);
    expect(out[3]).toBe(0);
  });

  test('out 长度/类型非法 → INVALID_ARGUMENT（不静默扩容/截断）', () => {
    const uniforms = baseUniforms();
    expectInvalid(() => packEnvironmentUniforms(uniforms, new Float32Array(23)), 'out');
    expectInvalid(() => packEnvironmentUniforms(uniforms, new Float32Array(25)), 'out');
    expectInvalid(() => packEnvironmentUniforms(uniforms, new Float32Array(0)), 'out');
    expectInvalid(
      () => packEnvironmentUniforms(uniforms, [0, 0] as unknown as Float32Array),
      'out',
    );
  });

  test('输入字段非法/NaN/Infinity/长度不对/非对象 → INVALID_ARGUMENT，且不写 out', () => {
    const base = baseUniforms();
    const badCases: readonly { readonly path: string; readonly value: EnvironmentUniforms }[] = [
      { path: 'uniforms.sunDirection[2]', value: { ...base, sunDirection: [1, 2, NaN] } },
      { path: 'uniforms.sunDirection', value: { ...base, sunDirection: [1, 2] as unknown as [number, number, number] } },
      { path: 'uniforms.sunColor[3]', value: { ...base, sunColor: [0, 0, 0, Infinity] } },
      { path: 'uniforms.ambientColor[0]', value: { ...base, ambientColor: ['0' as unknown as number, 0, 0, 0] } },
      { path: 'uniforms.fogColor[3]', value: { ...base, fogColor: [0, 0, 0, -Infinity] } },
      { path: 'uniforms.fogDensity', value: { ...base, fogDensity: NaN } },
      { path: 'uniforms.timeOfDay', value: { ...base, timeOfDay: Infinity } },
      { path: 'uniforms.wetness', value: { ...base, wetness: NaN } },
      { path: 'uniforms.snowAmount', value: { ...base, snowAmount: NaN } },
      { path: 'uniforms.wind[3]', value: { ...base, wind: [0, 0, 0, NaN] } },
      { path: 'uniforms.wind', value: { ...base, wind: [0, 0, 0] as unknown as [number, number, number, number] } },
    ];
    for (const { path, value } of badCases) {
      const out = new Float32Array(24).fill(7);
      expectInvalid(() => packEnvironmentUniforms(value, out), path);
      expect(Array.from(out)).toEqual(new Array<number>(24).fill(7));
    }
    expectInvalid(() => packEnvironmentUniforms(null as unknown as EnvironmentUniforms), 'uniforms');
    expectInvalid(() => packEnvironmentUniforms([] as unknown as EnvironmentUniforms), 'uniforms');
    expectInvalid(
      () => packEnvironmentUniforms({ ...base, fogDensity: undefined } as unknown as EnvironmentUniforms),
      'uniforms.fogDensity',
    );
  });

  test('非精确二进制值按 Float32 舍入（不静默改变语义）', () => {
    const uniforms: EnvironmentUniforms = { ...baseUniforms(), fogDensity: 0.1, timeOfDay: 0.3 };
    const packed = packEnvironmentUniforms(uniforms);
    expect(packed[16]).toBe(Math.fround(0.1));
    expect(packed[17]).toBe(Math.fround(0.3));
  });
});

describe('environmentUniformBytes', () => {
  test('96 字节 little-endian，float 偏移正确，padding 字节为 0', () => {
    const uniforms = baseUniforms();
    const bytes = environmentUniformBytes(uniforms);
    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(bytes.length).toBe(96);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let i = 0; i < 24; i += 1) {
      expect(view.getFloat32(i * 4, true)).toBe(EXPECTED_FLOATS[i]!);
    }
    // padding float 3 → 字节 12..15
    expect(Array.from(bytes.slice(12, 16))).toEqual([0, 0, 0, 0]);
    // float 15 = 1.0 → offset 60，LE: 00 00 80 3F
    expect(Array.from(bytes.slice(60, 64))).toEqual([0x00, 0x00, 0x80, 0x3f]);
    // float 21 = -2.25 → offset 84，LE: 00 00 10 C0
    expect(Array.from(bytes.slice(84, 88))).toEqual([0x00, 0x00, 0x10, 0xc0]);
    // 大端读取得到不同值，证明写入的是 LE 而非宿主视图
    expect(view.getFloat32(60, false)).not.toBe(1);
  });

  test('与小端平台 Float32Array 视图逐字节一致；确定性重复调用相等', () => {
    const uniforms = baseUniforms();
    const bytes = environmentUniformBytes(uniforms);
    expect(Array.from(environmentUniformBytes(uniforms))).toEqual(Array.from(bytes));
    const packed = packEnvironmentUniforms(uniforms);
    const hostView = new Uint8Array(packed.buffer, packed.byteOffset, packed.byteLength);
    const isLittleEndian = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
    if (isLittleEndian) {
      expect(Array.from(bytes)).toEqual(Array.from(hostView));
    }
  });

  test('非法 uniforms → INVALID_ARGUMENT', () => {
    const bad: EnvironmentUniforms = { ...baseUniforms(), wetness: NaN };
    expectInvalid(() => environmentUniformBytes(bad), 'uniforms.wetness');
  });
});

describe('environmentUniformsEqual', () => {
  test('逐字段精确比较', () => {
    const a = baseUniforms();
    const b = baseUniforms();
    expect(environmentUniformsEqual(a, b)).toBe(true);
    expect(environmentUniformsEqual(a, { ...b, sunDirection: [0.25, 0.5, 0.7500001] })).toBe(false);
    expect(environmentUniformsEqual(a, { ...b, sunColor: [0.125, 0.25, 0.375, 0.5001] })).toBe(false);
    expect(environmentUniformsEqual(a, { ...b, ambientColor: [0.0626, 0.125, 0.1875, 0.25] })).toBe(false);
    expect(environmentUniformsEqual(a, { ...b, fogColor: [0.5, 0.625, 0.75, 0.99] })).toBe(false);
    expect(environmentUniformsEqual(a, { ...b, fogDensity: 0.2501 })).toBe(false);
    expect(environmentUniformsEqual(a, { ...b, timeOfDay: 0.5001 })).toBe(false);
    expect(environmentUniformsEqual(a, { ...b, wetness: 0.7501 })).toBe(false);
    expect(environmentUniformsEqual(a, { ...b, snowAmount: 0.3751 })).toBe(false);
    expect(environmentUniformsEqual(a, { ...b, wind: [1.5, -2.25, 3.5, 1.2501] })).toBe(false);
  });
});

describe('interpolateEnvironmentUniforms', () => {
  test('alpha 0/1 返回 from/to 的冻结快照（精确、不共享可变引用），超界钳制', () => {
    const from = baseUniforms();
    const to: EnvironmentUniforms = {
      sunDirection: [0, 1, 0],
      sunColor: [0.5, 0.5, 0.5, 0.5],
      ambientColor: [0.25, 0.25, 0.25, 0.5],
      fogColor: [1, 1, 1, 1],
      fogDensity: 1,
      timeOfDay: 0.25,
      wetness: 1,
      snowAmount: 1,
      wind: [0, 0, 4, 2],
    };
    const atZero = interpolateEnvironmentUniforms(from, to, 0);
    expect(atZero).toEqual(from as EnvironmentUniforms);
    expect(Object.isFrozen(atZero)).toBe(true);
    expect(Object.isFrozen(atZero.sunDirection)).toBe(true);
    expect(atZero).not.toBe(from);
    const atOne = interpolateEnvironmentUniforms(from, to, 1);
    expect(atOne).toEqual(to);
    expect(interpolateEnvironmentUniforms(from, to, -1)).toEqual(from as EnvironmentUniforms);
    expect(interpolateEnvironmentUniforms(from, to, 2)).toEqual(to);
  });

  test('颜色/强度/标量/风线性插值', () => {
    const from = baseUniforms();
    const to: EnvironmentUniforms = {
      sunDirection: [0, 1, 0],
      sunColor: [0.625, 0.75, 0.875, 1],
      ambientColor: [0.5625, 0.625, 0.6875, 0.75],
      fogColor: [1, 1, 1, 1],
      fogDensity: 1,
      timeOfDay: 0.6,
      wetness: 1,
      snowAmount: 1,
      wind: [2.5, -3.25, 5.5, 2.25],
    };
    const mid = interpolateEnvironmentUniforms(from, to, 0.5);
    expect(mid.sunColor[0]).toBeCloseTo((0.125 + 0.625) / 2, 12);
    expect(mid.sunColor[1]).toBeCloseTo((0.25 + 0.75) / 2, 12);
    expect(mid.sunColor[2]).toBeCloseTo((0.375 + 0.875) / 2, 12);
    expect(mid.sunColor[3]).toBeCloseTo(0.75, 12);
    expect(mid.ambientColor[0]).toBeCloseTo((0.0625 + 0.5625) / 2, 12);
    expect(mid.fogColor[0]).toBeCloseTo(0.75, 12);
    expect(mid.fogDensity).toBeCloseTo(0.625, 12);
    expect(mid.wetness).toBeCloseTo(0.875, 12);
    expect(mid.snowAmount).toBeCloseTo(0.6875, 12);
    expect(mid.timeOfDay).toBeCloseTo(0.55, 12);
    expect(mid.wind[0]).toBeCloseTo(2, 12);
    expect(mid.wind[1]).toBeCloseTo(-2.75, 12);
    expect(mid.wind[2]).toBeCloseTo(4.5, 12);
    expect(mid.wind[3]).toBeCloseTo((1.25 + 2.25) / 2, 12);
    expect(Object.isFrozen(mid)).toBe(true);
  });

  test('timeOfDay 按最短环形差插值（23:59 → 00:01 不绕远路）', () => {
    const from = { ...baseUniforms(), timeOfDay: 0.99 };
    const to = { ...baseUniforms(), timeOfDay: 0.01 };
    const mid = interpolateEnvironmentUniforms(from, to, 0.5);
    expect(Math.min(mid.timeOfDay, 1 - mid.timeOfDay)).toBeLessThan(1e-12);
    const quarter = interpolateEnvironmentUniforms(from, to, 0.25);
    expect(quarter.timeOfDay).toBeCloseTo(0.995, 12);
    const threeQuarter = interpolateEnvironmentUniforms(from, to, 0.75);
    expect(threeQuarter.timeOfDay).toBeLessThan(0.01);
    // 反方向同样走最短路径
    const reverseMid = interpolateEnvironmentUniforms(to, from, 0.5);
    expect(Math.min(reverseMid.timeOfDay, 1 - reverseMid.timeOfDay)).toBeLessThan(1e-12);
    // 普通区间线性
    const normal = interpolateEnvironmentUniforms(
      { ...baseUniforms(), timeOfDay: 0.1 },
      { ...baseUniforms(), timeOfDay: 0.2 },
      0.5,
    );
    expect(normal.timeOfDay).toBeCloseTo(0.15, 12);
  });

  test('wind.w（gustPhase）按周期 2π 的最短环形差插值并保持在 [0,2π)', () => {
    const from: EnvironmentUniforms = { ...baseUniforms(), wind: [0, 0, 0, 6.2] };
    const to: EnvironmentUniforms = { ...baseUniforms(), wind: [0, 0, 0, 0.1] };
    const mid = interpolateEnvironmentUniforms(from, to, 0.5);
    expect(mid.wind[3]).toBeGreaterThanOrEqual(0);
    expect(mid.wind[3]).toBeLessThan(TAU);
    expect(Math.min(mid.wind[3], TAU - mid.wind[3])).toBeLessThan(0.05);
    const linear = interpolateEnvironmentUniforms(
      { ...baseUniforms(), wind: [0, 0, 0, 0.2] },
      { ...baseUniforms(), wind: [0, 0, 0, 0.4] },
      0.5,
    );
    expect(linear.wind[3]).toBeCloseTo(0.3, 12);
  });

  test('sunDirection 线性插值后归一化；完全抵消时保留目标方向', () => {
    const from: EnvironmentUniforms = { ...baseUniforms(), sunDirection: [1, 0, 0] };
    const to: EnvironmentUniforms = { ...baseUniforms(), sunDirection: [0, 1, 0] };
    const mid = interpolateEnvironmentUniforms(from, to, 0.5);
    expect(mid.sunDirection[0]).toBeCloseTo(Math.SQRT1_2, 12);
    expect(mid.sunDirection[1]).toBeCloseTo(Math.SQRT1_2, 12);
    expect(mid.sunDirection[2]).toBeCloseTo(0, 12);
    expect(Math.hypot(...mid.sunDirection)).toBeCloseTo(1, 12);

    const quarter = interpolateEnvironmentUniforms(from, to, 0.25);
    expect(Math.hypot(...quarter.sunDirection)).toBeCloseTo(1, 12);
    expect(quarter.sunDirection[0]).toBeGreaterThan(quarter.sunDirection[1]);

    const opposite: EnvironmentUniforms = { ...baseUniforms(), sunDirection: [-1, 0, 0] };
    const cancelled = interpolateEnvironmentUniforms(from, opposite, 0.5);
    expect(cancelled.sunDirection).toEqual([-1, 0, 0]);
  });

  test('非法 alpha / from / to → INVALID_ARGUMENT（path + hint）', () => {
    const base = baseUniforms();
    expectInvalid(() => interpolateEnvironmentUniforms(base, base, NaN), 'alpha');
    expectInvalid(() => interpolateEnvironmentUniforms(base, base, Infinity), 'alpha');
    expectInvalid(
      () => interpolateEnvironmentUniforms(base, { ...base, fogDensity: NaN }, 0.5),
      'to.fogDensity',
    );
    expectInvalid(
      () => interpolateEnvironmentUniforms({ ...base, wind: [0, 0, 0, NaN] }, base, 0.5),
      'from.wind[3]',
    );
  });
});
