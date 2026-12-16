/**
 * 统一环境 Uniform 块布局、打包/字节编码与插值。
 *
 * 布局与 docs/architecture/01-render-target.md §6 字段顺序一致，同时满足
 * std140（GLSL ES 3.00 uniform block）与 WGSL uniform 地址空间对齐：
 * vec3/vec4 16 字节对齐，float 4 字节对齐，总 96 字节（24 floats）。
 * float 3 为 vec3 后的 padding，始终写 0。
 */

import { EngineError } from '@ventogame/core';

import type {
  EnvironmentUniforms,
  EnvironmentVec3,
  EnvironmentVec4,
} from './types';

const GUST_PHASE_PERIOD = Math.PI * 2;

export const ENVIRONMENT_UNIFORM_LAYOUT = {
  sunDirection: { offsetFloats: 0, components: 3 },
  sunColor: { offsetFloats: 4, components: 4 },
  ambientColor: { offsetFloats: 8, components: 4 },
  fogColor: { offsetFloats: 12, components: 4 },
  fogDensity: { offsetFloats: 16, components: 1 },
  timeOfDay: { offsetFloats: 17, components: 1 },
  wetness: { offsetFloats: 18, components: 1 },
  snowAmount: { offsetFloats: 19, components: 1 },
  wind: { offsetFloats: 20, components: 4 },
} as const;

export const ENVIRONMENT_UNIFORM_FLOATS = 24;
export const ENVIRONMENT_UNIFORM_BYTES = 96;

interface UniformValues {
  readonly sunDirection: [number, number, number];
  readonly sunColor: [number, number, number, number];
  readonly ambientColor: [number, number, number, number];
  readonly fogColor: [number, number, number, number];
  readonly fogDensity: number;
  readonly timeOfDay: number;
  readonly wetness: number;
  readonly snowAmount: number;
  readonly wind: [number, number, number, number];
}

function fail(path: string, message: string, hint: string): never {
  throw new EngineError('INVALID_ARGUMENT', `${path}: ${message}`, {
    details: { path },
    hint,
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readFiniteNumber(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    fail(path, 'must be a finite number', 'provide a finite number (no NaN or Infinity)');
  }
  return value;
}

function readNumberTuple(value: unknown, length: number, path: string): number[] {
  if (!Array.isArray(value)) {
    fail(path, `must be an array of ${length} finite numbers`, `provide a ${length}-component number array`);
  }
  if (value.length !== length) {
    fail(
      path,
      `must have exactly ${length} components (got ${value.length})`,
      `provide a ${length}-component number array`,
    );
  }
  const result: number[] = [];
  for (let i = 0; i < length; i += 1) {
    result.push(readFiniteNumber(value[i], `${path}[${i}]`));
  }
  return result;
}

function readUniformValues(uniforms: unknown, root: string): UniformValues {
  if (!isRecord(uniforms)) {
    fail(root, 'must be an environment uniforms object', 'pass an EnvironmentUniforms object');
  }
  const sunDirection = readNumberTuple(uniforms['sunDirection'], 3, `${root}.sunDirection`);
  const sunColor = readNumberTuple(uniforms['sunColor'], 4, `${root}.sunColor`);
  const ambientColor = readNumberTuple(uniforms['ambientColor'], 4, `${root}.ambientColor`);
  const fogColor = readNumberTuple(uniforms['fogColor'], 4, `${root}.fogColor`);
  const fogDensity = readFiniteNumber(uniforms['fogDensity'], `${root}.fogDensity`);
  const timeOfDay = readFiniteNumber(uniforms['timeOfDay'], `${root}.timeOfDay`);
  const wetness = readFiniteNumber(uniforms['wetness'], `${root}.wetness`);
  const snowAmount = readFiniteNumber(uniforms['snowAmount'], `${root}.snowAmount`);
  const wind = readNumberTuple(uniforms['wind'], 4, `${root}.wind`);
  return {
    sunDirection: [sunDirection[0]!, sunDirection[1]!, sunDirection[2]!],
    sunColor: [sunColor[0]!, sunColor[1]!, sunColor[2]!, sunColor[3]!],
    ambientColor: [ambientColor[0]!, ambientColor[1]!, ambientColor[2]!, ambientColor[3]!],
    fogColor: [fogColor[0]!, fogColor[1]!, fogColor[2]!, fogColor[3]!],
    fogDensity,
    timeOfDay,
    wetness,
    snowAmount,
    wind: [wind[0]!, wind[1]!, wind[2]!, wind[3]!],
  };
}

/** 构造深只读快照（内部使用；不校验数值）。 */
export function createEnvironmentUniforms(values: EnvironmentUniforms): EnvironmentUniforms {
  const sunDirection: EnvironmentVec3 = Object.freeze([
    values.sunDirection[0],
    values.sunDirection[1],
    values.sunDirection[2],
  ]);
  const sunColor: EnvironmentVec4 = Object.freeze([
    values.sunColor[0],
    values.sunColor[1],
    values.sunColor[2],
    values.sunColor[3],
  ]);
  const ambientColor: EnvironmentVec4 = Object.freeze([
    values.ambientColor[0],
    values.ambientColor[1],
    values.ambientColor[2],
    values.ambientColor[3],
  ]);
  const fogColor: EnvironmentVec4 = Object.freeze([
    values.fogColor[0],
    values.fogColor[1],
    values.fogColor[2],
    values.fogColor[3],
  ]);
  const wind: EnvironmentVec4 = Object.freeze([
    values.wind[0],
    values.wind[1],
    values.wind[2],
    values.wind[3],
  ]);
  return Object.freeze({
    sunDirection,
    sunColor,
    ambientColor,
    fogColor,
    fogDensity: values.fogDensity,
    timeOfDay: values.timeOfDay,
    wetness: values.wetness,
    snowAmount: values.snowAmount,
    wind,
  });
}

/**
 * 打包为 24 个 float（96 字节）。
 *
 * - `out` 可选复用；必须是长度为 24 的 `Float32Array`，否则 `INVALID_ARGUMENT`。
 * - 所有输入分量必须是有限数（NaN / Infinity / 缺失字段 / 长度不对 → `INVALID_ARGUMENT`），不做隐式 clamp。
 * - 输出索引 3（`sunDirection` 后的 padding）始终为 0。
 */
export function packEnvironmentUniforms(
  uniforms: EnvironmentUniforms,
  out?: Float32Array,
): Float32Array {
  if (out !== undefined) {
    if (!(out instanceof Float32Array)) {
      fail('out', 'must be a Float32Array', 'pass a Float32Array of length 24 or omit out');
    }
    if (out.length !== ENVIRONMENT_UNIFORM_FLOATS) {
      fail(
        'out',
        `must have length ${ENVIRONMENT_UNIFORM_FLOATS} (got ${out.length})`,
        `allocate a Float32Array of length ${ENVIRONMENT_UNIFORM_FLOATS}`,
      );
    }
  }
  const values = readUniformValues(uniforms, 'uniforms');
  const target = out ?? new Float32Array(ENVIRONMENT_UNIFORM_FLOATS);

  target[0] = values.sunDirection[0];
  target[1] = values.sunDirection[1];
  target[2] = values.sunDirection[2];
  target[3] = 0;
  target[4] = values.sunColor[0];
  target[5] = values.sunColor[1];
  target[6] = values.sunColor[2];
  target[7] = values.sunColor[3];
  target[8] = values.ambientColor[0];
  target[9] = values.ambientColor[1];
  target[10] = values.ambientColor[2];
  target[11] = values.ambientColor[3];
  target[12] = values.fogColor[0];
  target[13] = values.fogColor[1];
  target[14] = values.fogColor[2];
  target[15] = values.fogColor[3];
  target[16] = values.fogDensity;
  target[17] = values.timeOfDay;
  target[18] = values.wetness;
  target[19] = values.snowAmount;
  target[20] = values.wind[0];
  target[21] = values.wind[1];
  target[22] = values.wind[2];
  target[23] = values.wind[3];
  return target;
}

/**
 * 编码为 96 字节 little-endian IEEE754 数据（与后端无关、跨平台确定）。
 * 布局与 `packEnvironmentUniforms` 完全一致，供 uniform buffer 上传使用。
 */
export function environmentUniformBytes(uniforms: EnvironmentUniforms): Uint8Array {
  const floats = packEnvironmentUniforms(uniforms);
  const bytes = new Uint8Array(ENVIRONMENT_UNIFORM_BYTES);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < ENVIRONMENT_UNIFORM_FLOATS; i += 1) {
    view.setFloat32(i * 4, floats[i]!, true);
  }
  return bytes;
}

/** 逐字段精确比较两份 uniforms（有限数值，直接 `===`）。 */
export function environmentUniformsEqual(a: EnvironmentUniforms, b: EnvironmentUniforms): boolean {
  return (
    a.sunDirection[0] === b.sunDirection[0] &&
    a.sunDirection[1] === b.sunDirection[1] &&
    a.sunDirection[2] === b.sunDirection[2] &&
    a.sunColor[0] === b.sunColor[0] &&
    a.sunColor[1] === b.sunColor[1] &&
    a.sunColor[2] === b.sunColor[2] &&
    a.sunColor[3] === b.sunColor[3] &&
    a.ambientColor[0] === b.ambientColor[0] &&
    a.ambientColor[1] === b.ambientColor[1] &&
    a.ambientColor[2] === b.ambientColor[2] &&
    a.ambientColor[3] === b.ambientColor[3] &&
    a.fogColor[0] === b.fogColor[0] &&
    a.fogColor[1] === b.fogColor[1] &&
    a.fogColor[2] === b.fogColor[2] &&
    a.fogColor[3] === b.fogColor[3] &&
    a.fogDensity === b.fogDensity &&
    a.timeOfDay === b.timeOfDay &&
    a.wetness === b.wetness &&
    a.snowAmount === b.snowAmount &&
    a.wind[0] === b.wind[0] &&
    a.wind[1] === b.wind[1] &&
    a.wind[2] === b.wind[2] &&
    a.wind[3] === b.wind[3]
  );
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function lerpRing(from: number, to: number, t: number, period: number): number {
  const half = period / 2;
  const raw = to - from;
  const delta = ((((raw + half) % period) + period) % period) - half;
  const value = from + delta * t;
  return ((value % period) + period) % period;
}

/**
 * 在两个环境参数快照之间插值。
 *
 * - 颜色/强度/标量/风 xy z：线性；
 * - `timeOfDay`：按周期 1 的最短环形差插值；
 * - `wind.w`（阵风相位）：按周期 2π 的最短环形差插值；
 * - `sunDirection`：线性插值后归一化；若长度为 0（完全抵消）保留目标方向。
 * - `alpha` 须为有限数；超出 [0, 1] 时钳制到端点（0 返回 from 快照，1 返回 to 快照）。
 */
export function interpolateEnvironmentUniforms(
  from: EnvironmentUniforms,
  to: EnvironmentUniforms,
  alpha: number,
): EnvironmentUniforms {
  const a = readUniformValues(from, 'from');
  const b = readUniformValues(to, 'to');
  if (typeof alpha !== 'number' || !Number.isFinite(alpha)) {
    fail('alpha', 'must be a finite number', 'pass a finite interpolation factor between 0 and 1');
  }
  const t = alpha <= 0 ? 0 : alpha >= 1 ? 1 : alpha;

  const outFrom: EnvironmentUniforms = {
    sunDirection: [a.sunDirection[0], a.sunDirection[1], a.sunDirection[2]],
    sunColor: [a.sunColor[0], a.sunColor[1], a.sunColor[2], a.sunColor[3]],
    ambientColor: [a.ambientColor[0], a.ambientColor[1], a.ambientColor[2], a.ambientColor[3]],
    fogColor: [a.fogColor[0], a.fogColor[1], a.fogColor[2], a.fogColor[3]],
    fogDensity: a.fogDensity,
    timeOfDay: a.timeOfDay,
    wetness: a.wetness,
    snowAmount: a.snowAmount,
    wind: [a.wind[0], a.wind[1], a.wind[2], a.wind[3]],
  };
  const outTo: EnvironmentUniforms = {
    sunDirection: [b.sunDirection[0], b.sunDirection[1], b.sunDirection[2]],
    sunColor: [b.sunColor[0], b.sunColor[1], b.sunColor[2], b.sunColor[3]],
    ambientColor: [b.ambientColor[0], b.ambientColor[1], b.ambientColor[2], b.ambientColor[3]],
    fogColor: [b.fogColor[0], b.fogColor[1], b.fogColor[2], b.fogColor[3]],
    fogDensity: b.fogDensity,
    timeOfDay: b.timeOfDay,
    wetness: b.wetness,
    snowAmount: b.snowAmount,
    wind: [b.wind[0], b.wind[1], b.wind[2], b.wind[3]],
  };
  if (t === 0) return createEnvironmentUniforms(outFrom);
  if (t === 1) return createEnvironmentUniforms(outTo);

  let sx = lerp(a.sunDirection[0], b.sunDirection[0], t);
  let sy = lerp(a.sunDirection[1], b.sunDirection[1], t);
  let sz = lerp(a.sunDirection[2], b.sunDirection[2], t);
  const sunLength = Math.hypot(sx, sy, sz);
  if (Number.isFinite(sunLength) && sunLength > 0) {
    sx /= sunLength;
    sy /= sunLength;
    sz /= sunLength;
  } else {
    sx = b.sunDirection[0];
    sy = b.sunDirection[1];
    sz = b.sunDirection[2];
  }

  return createEnvironmentUniforms({
    sunDirection: [sx, sy, sz],
    sunColor: [
      lerp(a.sunColor[0], b.sunColor[0], t),
      lerp(a.sunColor[1], b.sunColor[1], t),
      lerp(a.sunColor[2], b.sunColor[2], t),
      lerp(a.sunColor[3], b.sunColor[3], t),
    ],
    ambientColor: [
      lerp(a.ambientColor[0], b.ambientColor[0], t),
      lerp(a.ambientColor[1], b.ambientColor[1], t),
      lerp(a.ambientColor[2], b.ambientColor[2], t),
      lerp(a.ambientColor[3], b.ambientColor[3], t),
    ],
    fogColor: [
      lerp(a.fogColor[0], b.fogColor[0], t),
      lerp(a.fogColor[1], b.fogColor[1], t),
      lerp(a.fogColor[2], b.fogColor[2], t),
      lerp(a.fogColor[3], b.fogColor[3], t),
    ],
    fogDensity: lerp(a.fogDensity, b.fogDensity, t),
    timeOfDay: lerpRing(a.timeOfDay, b.timeOfDay, t, 1),
    wetness: lerp(a.wetness, b.wetness, t),
    snowAmount: lerp(a.snowAmount, b.snowAmount, t),
    wind: [
      lerp(a.wind[0], b.wind[0], t),
      lerp(a.wind[1], b.wind[1], t),
      lerp(a.wind[2], b.wind[2], t),
      lerpRing(a.wind[3], b.wind[3], t, GUST_PHASE_PERIOD),
    ],
  });
}
