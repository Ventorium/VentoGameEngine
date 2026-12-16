/**
 * 3D 数学（纯 TypeScript、确定性、无第三方依赖）。
 *
 * 约定（P6 首个垂直切片，跨后端尚未真实验证）：
 * - 世界坐标：右手系、Y 向上；相机沿局部 -Z 方向观察。
 * - Vec3 = 只读三元组 `[x, y, z]`；Quat = `[x, y, z, w]`（Hamilton 约定，作用于列向量）。
 * - Mat4 = 16 个 float 的**列主序** `Float32Array`，与 WGSL `mat4x4<f32>` 内存布局一致：
 *   `clip.x = m[0]*x + m[4]*y + m[8]*z + m[12]`。
 * - 透视投影采用 **WebGPU 风格 NDC**：x/y 进入 [-1,1]、z 进入 **[0,1]**（near → 0，far → 1）。
 *   当前切片不按后端名做任何分支或 Z 重映射；WebGL2 / GLSL ES 3.00 后端的 NDC z 为 [-1,1]
 *   （naga 构建期生成 GLSL 时会做坐标空间调整，但本切片未做真实双后端像素验证，详见 README）。
 * - 所有函数不修改输入；返回新数组 / 新元组。非法输入（非有限数字、非法尺寸、零向量归一化、
 *   共线 lookAt 等）一律抛 `EngineError('INVALID_ARGUMENT')` 并带 hint，不静默 clamp。
 * - `mat4Invert` 对奇异矩阵返回 `null`（不抛错）；`computeNormalMatrix` 在模型矩阵退化时抛
 *   `INVALID_ARGUMENT`。
 */

import { assertFiniteNumber, invalidArgument } from './validation';

export type Vec3 = readonly [number, number, number];
export type Quat = readonly [number, number, number, number];
/** 16 个 float 的列主序 4x4 矩阵（与 WGSL `mat4x4<f32>` 一致）。 */
export type Mat4 = Float32Array;

const VEC3_HINT = '传入 [x, y, z] 三个有限数字；Vec3 是只读三元组';
const QUAT_HINT = '传入 [x, y, z, w] 四个有限数字；零四元数不能归一化';
const MAT4_HINT = '传入 16 个有限数字的列主序 Float32Array（与 WGSL mat4x4<f32> 一致）';
const PERSPECTIVE_HINT =
  'fovY 是弧度制且 0 < fovY < Math.PI；aspect > 0；0 < near < far（全部有限）';
const LOOKAT_HINT =
  'eye / target / up 必须是有限三元组；eye 不能等于 target；up 不能与视线方向共线';
const CAMERA_HINT =
  'PerspectiveCamera3D 参数：position / target / up 为有限 Vec3；fovY 弧度 (0, π)；aspect > 0；0 < near < far';

/** 校验并返回 Vec3（新元组，不保留调用方引用）。 */
export function assertVec3(value: unknown, what: string, hint: string = VEC3_HINT): Vec3 {
  if (
    !Array.isArray(value) ||
    value.length !== 3 ||
    typeof value[0] !== 'number' ||
    typeof value[1] !== 'number' ||
    typeof value[2] !== 'number'
  ) {
    invalidArgument(`${what} 必须是 [x, y, z] 三个有限数字`, hint);
  }
  const x = assertFiniteNumber(value[0], `${what}[0]`, hint);
  const y = assertFiniteNumber(value[1], `${what}[1]`, hint);
  const z = assertFiniteNumber(value[2], `${what}[2]`, hint);
  return [x, y, z];
}

/** 校验并返回 Quat（新元组）。不检查单位长度。 */
export function assertQuat(value: unknown, what: string, hint: string = QUAT_HINT): Quat {
  if (
    !Array.isArray(value) ||
    value.length !== 4 ||
    typeof value[0] !== 'number' ||
    typeof value[1] !== 'number' ||
    typeof value[2] !== 'number' ||
    typeof value[3] !== 'number'
  ) {
    invalidArgument(`${what} 必须是 [x, y, z, w] 四个有限数字`, hint);
  }
  return [
    assertFiniteNumber(value[0], `${what}[0]`, hint),
    assertFiniteNumber(value[1], `${what}[1]`, hint),
    assertFiniteNumber(value[2], `${what}[2]`, hint),
    assertFiniteNumber(value[3], `${what}[3]`, hint),
  ];
}

/** 校验 Mat4（必须是长度 16 的 Float32Array，且 16 个元素均为有限数字）。 */
export function assertMat4(value: unknown, what: string = 'matrix', hint: string = MAT4_HINT): Mat4 {
  if (!(value instanceof Float32Array) || value.length !== 16) {
    invalidArgument(`${what} 必须是长度为 16 的 Float32Array（列主序）`, hint);
  }
  for (let i = 0; i < 16; i += 1) {
    const component = value[i]!;
    if (!Number.isFinite(component)) {
      invalidArgument(`${what}[${i}] 必须是有限数字，收到 ${String(component)}`, hint);
    }
  }
  return value;
}

// ── Vec3 ───────────────────────────────────────────────────

export function vec3(x: number, y: number, z: number): Vec3 {
  return [
    assertFiniteNumber(x, 'vec3.x', VEC3_HINT),
    assertFiniteNumber(y, 'vec3.y', VEC3_HINT),
    assertFiniteNumber(z, 'vec3.z', VEC3_HINT),
  ];
}

export function vec3Add(a: Vec3, b: Vec3): Vec3 {
  const va = assertVec3(a, 'vec3Add.a');
  const vb = assertVec3(b, 'vec3Add.b');
  return [va[0] + vb[0], va[1] + vb[1], va[2] + vb[2]];
}

export function vec3Sub(a: Vec3, b: Vec3): Vec3 {
  const va = assertVec3(a, 'vec3Sub.a');
  const vb = assertVec3(b, 'vec3Sub.b');
  return [va[0] - vb[0], va[1] - vb[1], va[2] - vb[2]];
}

export function vec3Scale(v: Vec3, scalar: number): Vec3 {
  const vv = assertVec3(v, 'vec3Scale.v');
  const s = assertFiniteNumber(scalar, 'vec3Scale.scalar', VEC3_HINT);
  return [vv[0] * s, vv[1] * s, vv[2] * s];
}

export function vec3Negate(v: Vec3): Vec3 {
  const vv = assertVec3(v, 'vec3Negate.v');
  return [-vv[0], -vv[1], -vv[2]];
}

export function vec3Dot(a: Vec3, b: Vec3): number {
  const va = assertVec3(a, 'vec3Dot.a');
  const vb = assertVec3(b, 'vec3Dot.b');
  return va[0] * vb[0] + va[1] * vb[1] + va[2] * vb[2];
}

export function vec3Cross(a: Vec3, b: Vec3): Vec3 {
  const va = assertVec3(a, 'vec3Cross.a');
  const vb = assertVec3(b, 'vec3Cross.b');
  return [
    va[1] * vb[2] - va[2] * vb[1],
    va[2] * vb[0] - va[0] * vb[2],
    va[0] * vb[1] - va[1] * vb[0],
  ];
}

export function vec3LengthSquared(v: Vec3): number {
  const vv = assertVec3(v, 'vec3LengthSquared.v');
  return vv[0] * vv[0] + vv[1] * vv[1] + vv[2] * vv[2];
}

export function vec3Length(v: Vec3): number {
  return Math.sqrt(vec3LengthSquared(v));
}

export function vec3Normalize(v: Vec3): Vec3 {
  const vv = assertVec3(v, 'vec3Normalize.v');
  const lengthSquared = vv[0] * vv[0] + vv[1] * vv[1] + vv[2] * vv[2];
  const length = Math.sqrt(lengthSquared);
  if (!(length > 0) || !Number.isFinite(length)) {
    invalidArgument('vec3Normalize 不能归一化零长度或非有限向量', '传入非零有限向量');
  }
  return [vv[0] / length, vv[1] / length, vv[2] / length];
}

export function vec3Lerp(a: Vec3, b: Vec3, t: number): Vec3 {
  const va = assertVec3(a, 'vec3Lerp.a');
  const vb = assertVec3(b, 'vec3Lerp.b');
  const amount = assertFiniteNumber(t, 'vec3Lerp.t', 't 是有限插值系数（0..1 不强制 clamp）');
  return [
    va[0] + (vb[0] - va[0]) * amount,
    va[1] + (vb[1] - va[1]) * amount,
    va[2] + (vb[2] - va[2]) * amount,
  ];
}

// ── Quat ───────────────────────────────────────────────────

export function quatIdentity(): Quat {
  return [0, 0, 0, 1];
}

/** 归一化四元数；零长度 / 非有限输入抛 `INVALID_ARGUMENT`。 */
export function quatNormalize(q: Quat): Quat {
  const qq = assertQuat(q, 'quatNormalize.q');
  const lengthSquared =
    qq[0] * qq[0] + qq[1] * qq[1] + qq[2] * qq[2] + qq[3] * qq[3];
  const length = Math.sqrt(lengthSquared);
  if (!(length > 0) || !Number.isFinite(length)) {
    invalidArgument('quatNormalize 不能归一化零长度或非有限四元数', QUAT_HINT);
  }
  return [qq[0] / length, qq[1] / length, qq[2] / length, qq[3] / length];
}

/** 绕单位轴旋转 `angleRadians`（右手定则；弧度制）。 */
export function quatFromAxisAngle(axis: Vec3, angleRadians: number): Quat {
  const normalizedAxis = vec3Normalize(axis);
  const angle = assertFiniteNumber(angleRadians, 'quatFromAxisAngle.angleRadians', '角度使用弧度制');
  const half = angle / 2;
  const s = Math.sin(half);
  return [normalizedAxis[0] * s, normalizedAxis[1] * s, normalizedAxis[2] * s, Math.cos(half)];
}

/**
 * 欧拉角 → 四元数（弧度制）。顺序明确定义为 `q = qz * qy * qx`：
 * 对列向量先应用 X 旋转、再应用 Y 旋转、最后应用 Z 旋转（外旋 XYZ）。
 */
export function quatFromEuler(x: number, y: number, z: number): Quat {
  const ax = assertFiniteNumber(x, 'quatFromEuler.x', '欧拉角使用弧度制');
  const ay = assertFiniteNumber(y, 'quatFromEuler.y', '欧拉角使用弧度制');
  const az = assertFiniteNumber(z, 'quatFromEuler.z', '欧拉角使用弧度制');
  const qx = quatFromAxisAngle([1, 0, 0], ax);
  const qy = quatFromAxisAngle([0, 1, 0], ay);
  const qz = quatFromAxisAngle([0, 0, 1], az);
  return quatMultiply(quatMultiply(qz, qy), qx);
}

/** Hamilton 乘积 `a * b`：对列向量先应用 b，再应用 a。 */
export function quatMultiply(a: Quat, b: Quat): Quat {
  const qa = assertQuat(a, 'quatMultiply.a');
  const qb = assertQuat(b, 'quatMultiply.b');
  const ax = qa[0];
  const ay = qa[1];
  const az = qa[2];
  const aw = qa[3];
  const bx = qb[0];
  const by = qb[1];
  const bz = qb[2];
  const bw = qb[3];
  return [
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
    aw * bw - ax * bx - ay * by - az * bz,
  ];
}

export function quatConjugate(q: Quat): Quat {
  const qq = assertQuat(q, 'quatConjugate.q');
  return [-qq[0], -qq[1], -qq[2], qq[3]];
}

/** 用四元数旋转向量（内部归一化四元数，不要求调用方预归一化）。 */
export function quatRotateVec3(q: Quat, v: Vec3): Vec3 {
  const unit = quatNormalize(q);
  const vv = assertVec3(v, 'quatRotateVec3.v');
  const qx = unit[0];
  const qy = unit[1];
  const qz = unit[2];
  const qw = unit[3];
  // t = 2 * cross(q.xyz, v)
  const tx = 2 * (qy * vv[2] - qz * vv[1]);
  const ty = 2 * (qz * vv[0] - qx * vv[2]);
  const tz = 2 * (qx * vv[1] - qy * vv[0]);
  // v' = v + qw * t + cross(q.xyz, t)
  return [
    vv[0] + qw * tx + (qy * tz - qz * ty),
    vv[1] + qw * ty + (qz * tx - qx * tz),
    vv[2] + qw * tz + (qx * ty - qy * tx),
  ];
}

/** 单位四元数 → 列主序旋转矩阵（输入自动归一化）。 */
export function quatToMat4(q: Quat): Mat4 {
  const unit = quatNormalize(q);
  const x = unit[0];
  const y = unit[1];
  const z = unit[2];
  const w = unit[3];
  const xx = x * x;
  const yy = y * y;
  const zz = z * z;
  const xy = x * y;
  const xz = x * z;
  const yz = y * z;
  const wx = w * x;
  const wy = w * y;
  const wz = w * z;
  const out = new Float32Array(16);
  // column 0
  out[0] = 1 - 2 * (yy + zz);
  out[1] = 2 * (xy + wz);
  out[2] = 2 * (xz - wy);
  out[3] = 0;
  // column 1
  out[4] = 2 * (xy - wz);
  out[5] = 1 - 2 * (xx + zz);
  out[6] = 2 * (yz + wx);
  out[7] = 0;
  // column 2
  out[8] = 2 * (xz + wy);
  out[9] = 2 * (yz - wx);
  out[10] = 1 - 2 * (xx + yy);
  out[11] = 0;
  // column 3
  out[12] = 0;
  out[13] = 0;
  out[14] = 0;
  out[15] = 1;
  return out;
}

// ── Mat4 ───────────────────────────────────────────────────

export function mat4Identity(): Mat4 {
  const out = new Float32Array(16);
  out[0] = 1;
  out[5] = 1;
  out[10] = 1;
  out[15] = 1;
  return out;
}

export function mat4Translation(translation: Vec3): Mat4 {
  const t = assertVec3(translation, 'mat4Translation.translation');
  const out = mat4Identity();
  out[12] = t[0];
  out[13] = t[1];
  out[14] = t[2];
  return out;
}

export function mat4Scale(scale: Vec3): Mat4 {
  const s = assertVec3(scale, 'mat4Scale.scale');
  const out = new Float32Array(16);
  out[0] = s[0];
  out[5] = s[1];
  out[10] = s[2];
  out[15] = 1;
  return out;
}

export function mat4RotationX(angleRadians: number): Mat4 {
  const angle = assertFiniteNumber(angleRadians, 'mat4RotationX.angleRadians', '角度使用弧度制');
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const out = new Float32Array(16);
  out[0] = 1;
  out[5] = c;
  out[6] = s;
  out[9] = -s;
  out[10] = c;
  out[15] = 1;
  return out;
}

export function mat4RotationY(angleRadians: number): Mat4 {
  const angle = assertFiniteNumber(angleRadians, 'mat4RotationY.angleRadians', '角度使用弧度制');
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const out = new Float32Array(16);
  out[0] = c;
  out[2] = -s;
  out[5] = 1;
  out[8] = s;
  out[10] = c;
  out[15] = 1;
  return out;
}

export function mat4RotationZ(angleRadians: number): Mat4 {
  const angle = assertFiniteNumber(angleRadians, 'mat4RotationZ.angleRadians', '角度使用弧度制');
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const out = new Float32Array(16);
  out[0] = c;
  out[1] = s;
  out[4] = -s;
  out[5] = c;
  out[10] = 1;
  out[15] = 1;
  return out;
}

/** 列主序 4x4 乘法：`a * b`（对列向量先应用 b，再应用 a）。 */
export function mat4Multiply(a: Mat4, b: Mat4): Mat4 {
  const ma = assertMat4(a, 'mat4Multiply.a');
  const mb = assertMat4(b, 'mat4Multiply.b');
  const out = new Float32Array(16);
  for (let col = 0; col < 4; col += 1) {
    const b0 = mb[col * 4 + 0]!;
    const b1 = mb[col * 4 + 1]!;
    const b2 = mb[col * 4 + 2]!;
    const b3 = mb[col * 4 + 3]!;
    for (let row = 0; row < 4; row += 1) {
      out[col * 4 + row] =
        ma[0 * 4 + row]! * b0 +
        ma[1 * 4 + row]! * b1 +
        ma[2 * 4 + row]! * b2 +
        ma[3 * 4 + row]! * b3;
    }
  }
  return out;
}

/** 转置（列主序）。 */
export function mat4Transpose(a: Mat4): Mat4 {
  const ma = assertMat4(a, 'mat4Transpose.matrix');
  const out = new Float32Array(16);
  for (let col = 0; col < 4; col += 1) {
    for (let row = 0; row < 4; row += 1) {
      out[col * 4 + row] = ma[row * 4 + col]!;
    }
  }
  return out;
}

/**
 * 通用 4x4 求逆（列主序，双精度中间计算）。
 *
 * - 输入含非有限数字 / 非 16 元素 Float32Array：抛 `INVALID_ARGUMENT`；
 * - 矩阵奇异（主元绝对值 <= 1e-12）：返回 `null`（不抛错，调用方决定如何处理）。
 */
export function mat4Invert(matrix: Mat4): Mat4 | null {
  const a = assertMat4(matrix, 'mat4Invert.matrix');
  // 增广矩阵 [A | I]，行主序表示；A 从列主序读入。
  const aug: number[][] = [];
  for (let row = 0; row < 4; row += 1) {
    const line: number[] = [];
    for (let col = 0; col < 4; col += 1) {
      line.push(a[col * 4 + row]!);
    }
    for (let col = 0; col < 4; col += 1) {
      line.push(row === col ? 1 : 0);
    }
    aug.push(line);
  }

  const EPSILON = 1e-12;
  for (let col = 0; col < 4; col += 1) {
    let pivotRow = col;
    let pivotAbs = Math.abs(aug[col]![col]!);
    for (let row = col + 1; row < 4; row += 1) {
      const candidate = Math.abs(aug[row]![col]!);
      if (candidate > pivotAbs) {
        pivotAbs = candidate;
        pivotRow = row;
      }
    }
    if (!(pivotAbs > EPSILON) || !Number.isFinite(pivotAbs)) {
      return null;
    }
    if (pivotRow !== col) {
      const temp = aug[col]!;
      aug[col] = aug[pivotRow]!;
      aug[pivotRow] = temp;
    }
    const pivot = aug[col]![col]!;
    for (let j = 0; j < 8; j += 1) {
      aug[col]![j] = aug[col]![j]! / pivot;
    }
    for (let row = 0; row < 4; row += 1) {
      if (row === col) continue;
      const factor = aug[row]![col]!;
      if (factor === 0) continue;
      for (let j = 0; j < 8; j += 1) {
        aug[row]![j] = aug[row]![j]! - factor * aug[col]![j]!;
      }
    }
  }

  const out = new Float32Array(16);
  for (let col = 0; col < 4; col += 1) {
    for (let row = 0; row < 4; row += 1) {
      const value = aug[row]![4 + col]!;
      if (!Number.isFinite(value)) return null;
      out[col * 4 + row] = value;
    }
  }
  return out;
}

/**
 * 透视投影矩阵（列主序，右手系，相机沿 -Z 观察，**WebGPU 风格 NDC z ∈ [0,1]**）。
 *
 * - `fovYRadians` 是弧度制纵向视场角，必须 `0 < fovY < π`；
 * - `aspect = width / height > 0`；`0 < near < far`；
 * - 眼睛空间 `z = -near` → NDC z = 0；`z = -far` → NDC z = 1；`w_clip = -z_eye`。
 */
export function mat4Perspective(
  fovYRadians: number,
  aspect: number,
  near: number,
  far: number,
): Mat4 {
  const fovY = assertFiniteNumber(fovYRadians, 'mat4Perspective.fovYRadians', PERSPECTIVE_HINT);
  if (!(fovY > 0 && fovY < Math.PI)) {
    invalidArgument(
      `mat4Perspective.fovYRadians 必须在 (0, π) 内，收到 ${String(fovY)}`,
      PERSPECTIVE_HINT,
    );
  }
  const a = assertFiniteNumber(aspect, 'mat4Perspective.aspect', PERSPECTIVE_HINT);
  if (!(a > 0)) {
    invalidArgument(`mat4Perspective.aspect 必须 > 0，收到 ${String(a)}`, PERSPECTIVE_HINT);
  }
  const n = assertFiniteNumber(near, 'mat4Perspective.near', PERSPECTIVE_HINT);
  if (!(n > 0)) {
    invalidArgument(`mat4Perspective.near 必须 > 0，收到 ${String(n)}`, PERSPECTIVE_HINT);
  }
  const f = assertFiniteNumber(far, 'mat4Perspective.far', PERSPECTIVE_HINT);
  if (!(f > n)) {
    invalidArgument(
      `mat4Perspective.far 必须大于 near（near=${n}, far=${f}）`,
      PERSPECTIVE_HINT,
    );
  }
  const focal = 1 / Math.tan(fovY / 2);
  const out = new Float32Array(16);
  out[0] = focal / a;
  out[5] = focal;
  out[10] = f / (n - f);
  out[11] = -1;
  out[14] = (f * n) / (n - f);
  out[15] = 0;
  return out;
}

/**
 * 右手系观察矩阵（相机沿 -Z 观察）。
 *
 * `eye === target` 或 `up` 与视线方向共线（|forward × up|² <= 1e-12）时抛
 * `EngineError('INVALID_ARGUMENT')`（带 hint）。
 */
export function mat4LookAt(eye: Vec3, target: Vec3, up: Vec3): Mat4 {
  const e = assertVec3(eye, 'mat4LookAt.eye', LOOKAT_HINT);
  const t = assertVec3(target, 'mat4LookAt.target', LOOKAT_HINT);
  const u = assertVec3(up, 'mat4LookAt.up', LOOKAT_HINT);
  const forwardRaw: Vec3 = [t[0] - e[0], t[1] - e[1], t[2] - e[2]];
  const forwardLengthSquared =
    forwardRaw[0] * forwardRaw[0] + forwardRaw[1] * forwardRaw[1] + forwardRaw[2] * forwardRaw[2];
  if (!(forwardLengthSquared > 1e-12) || !Number.isFinite(forwardLengthSquared)) {
    invalidArgument('mat4LookAt 的 eye 与 target 重合（视线方向为零向量）', LOOKAT_HINT);
  }
  const forward = vec3Normalize(forwardRaw);
  const rightRaw = vec3Cross(forward, u);
  const rightLengthSquared = vec3LengthSquared(rightRaw);
  if (!(rightLengthSquared > 1e-12) || !Number.isFinite(rightLengthSquared)) {
    invalidArgument('mat4LookAt 的 up 与视线方向共线，无法确定相机朝向', LOOKAT_HINT);
  }
  const right = vec3Normalize(rightRaw);
  const trueUp = vec3Cross(right, forward);
  const out = new Float32Array(16);
  // row 0 = right；row 1 = trueUp；row 2 = -forward（列主序写出）
  out[0] = right[0];
  out[1] = trueUp[0];
  out[2] = -forward[0];
  out[3] = 0;
  out[4] = right[1];
  out[5] = trueUp[1];
  out[6] = -forward[1];
  out[7] = 0;
  out[8] = right[2];
  out[9] = trueUp[2];
  out[10] = -forward[2];
  out[11] = 0;
  out[12] = -vec3Dot(right, e);
  out[13] = -vec3Dot(trueUp, e);
  out[14] = vec3Dot(forward, e);
  out[15] = 1;
  return out;
}

/**
 * TRS 合成 `T * R * S`（列主序；作用于列向量先缩放、再旋转、再平移）。
 * `rotation` 自动归一化（零四元数抛 `INVALID_ARGUMENT`）。
 */
export function mat4Compose(position: Vec3, rotation: Quat, scale: Vec3): Mat4 {
  const t = assertVec3(position, 'mat4Compose.position');
  const s = assertVec3(scale, 'mat4Compose.scale');
  const r = quatToMat4(rotation);
  const out = new Float32Array(16);
  // R * S：每列按 S 的分量缩放；平移写入第 4 列。
  for (let col = 0; col < 3; col += 1) {
    const factor = s[col]!;
    out[col * 4 + 0] = r[col * 4 + 0]! * factor;
    out[col * 4 + 1] = r[col * 4 + 1]! * factor;
    out[col * 4 + 2] = r[col * 4 + 2]! * factor;
    out[col * 4 + 3] = 0;
  }
  out[12] = t[0];
  out[13] = t[1];
  out[14] = t[2];
  out[15] = 1;
  return out;
}

/** `mat4Compose` 的别名（TRS 合成）。 */
export function mat4FromTRS(position: Vec3, rotation: Quat, scale: Vec3): Mat4 {
  return mat4Compose(position, rotation, scale);
}

/**
 * 变换点：完整 4x4 乘法，必要时做透视除法（w !== 1 时除以 w；w === 0 抛
 * `INVALID_ARGUMENT`）。对仿射矩阵（w=1）结果不变；对投影矩阵返回 NDC。
 */
export function mat4TransformPoint(matrix: Mat4, point: Vec3): Vec3 {
  const m = assertMat4(matrix, 'mat4TransformPoint.matrix');
  const p = assertVec3(point, 'mat4TransformPoint.point');
  const x = m[0]! * p[0] + m[4]! * p[1] + m[8]! * p[2] + m[12]!;
  const y = m[1]! * p[0] + m[5]! * p[1] + m[9]! * p[2] + m[13]!;
  const z = m[2]! * p[0] + m[6]! * p[1] + m[10]! * p[2] + m[14]!;
  const w = m[3]! * p[0] + m[7]! * p[1] + m[11]! * p[2] + m[15]!;
  if (w === 0) {
    invalidArgument(
      'mat4TransformPoint: 齐次坐标 w = 0，无法做透视除法',
      '确认投影矩阵的 w 行正确（透视投影 m[11] = -1）且点不在 w=0 平面上',
    );
  }
  if (w === 1) {
    return [x, y, z];
  }
  return [x / w, y / w, z / w];
}

/** 变换方向向量：只使用左上 3x3 线性部分（忽略平移，不做透视除法、不归一化）。 */
export function mat4TransformDirection(matrix: Mat4, direction: Vec3): Vec3 {
  const m = assertMat4(matrix, 'mat4TransformDirection.matrix');
  const d = assertVec3(direction, 'mat4TransformDirection.direction');
  return [
    m[0]! * d[0] + m[4]! * d[1] + m[8]! * d[2],
    m[1]! * d[0] + m[5]! * d[1] + m[9]! * d[2],
    m[2]! * d[0] + m[6]! * d[1] + m[10]! * d[2],
  ];
}

/**
 * 法线矩阵：模型矩阵左上 3x3 的逆转置，嵌入列主序 4x4（末行 / 末列 0 0 0 1）。
 * 支持非均匀缩放 / 旋转 / 平移；模型矩阵 3x3 行列式绝对值 <= 1e-12 时抛
 * `EngineError('INVALID_ARGUMENT')`（带 hint）。
 */
export function computeNormalMatrix(model: Mat4): Mat4 {
  const m = assertMat4(model, 'computeNormalMatrix.model');
  const a = m[0]!;
  const b = m[4]!;
  const c = m[8]!;
  const d = m[1]!;
  const e = m[5]!;
  const f = m[9]!;
  const g = m[2]!;
  const h = m[6]!;
  const i = m[10]!;

  const det = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
  if (!Number.isFinite(det) || Math.abs(det) <= 1e-12) {
    invalidArgument(
      `computeNormalMatrix: 模型矩阵左上 3x3 不可逆（det=${String(det)}）`,
      '确认 transform.scale 非零且模型矩阵不退化；零缩放无法定义法线矩阵',
    );
  }
  const invDet = 1 / det;
  // A^{-1} = invDet * [[ei-fh, ch-bi, bf-ce], [fg-di, ai-cg, cd-af], [dh-eg, bg-ah, ae-bd]]
  // 法线矩阵 = (A^{-1})^T，按列主序写入。
  const out = new Float32Array(16);
  const n00 = (e * i - f * h) * invDet;
  const n01 = (f * g - d * i) * invDet;
  const n02 = (d * h - e * g) * invDet;
  const n10 = (c * h - b * i) * invDet;
  const n11 = (a * i - c * g) * invDet;
  const n12 = (b * g - a * h) * invDet;
  const n20 = (b * f - c * e) * invDet;
  const n21 = (c * d - a * f) * invDet;
  const n22 = (a * e - b * d) * invDet;
  // (A^{-1})^T 的列 c = A^{-1} 的行 c
  out[0] = n00;
  out[1] = n10;
  out[2] = n20;
  out[3] = 0;
  out[4] = n01;
  out[5] = n11;
  out[6] = n21;
  out[7] = 0;
  out[8] = n02;
  out[9] = n12;
  out[10] = n22;
  out[11] = 0;
  out[12] = 0;
  out[13] = 0;
  out[14] = 0;
  out[15] = 1;
  return out;
}

// ── 透视相机 ────────────────────────────────────────────────

export interface PerspectiveCamera3DOptions {
  /** 世界坐标位置；缺省 `[0, 0, 3]`。 */
  readonly position?: Vec3;
  /** 观察目标点；缺省 `[0, 0, 0]`。 */
  readonly target?: Vec3;
  /** 世界上方向向量；缺省 `[0, 1, 0]`。不得与视线方向共线。 */
  readonly up?: Vec3;
  /** 纵向视场角，**弧度制**，`0 < fovY < π`；缺省 `Math.PI / 3`（60°）。 */
  readonly fovY?: number;
  /** 宽高比 `width / height`，> 0；缺省 `16 / 9`。 */
  readonly aspect?: number;
  /** 近裁剪面距离，> 0；缺省 0.1。 */
  readonly near?: number;
  /** 远裁剪面距离，> near；缺省 100。 */
  readonly far?: number;
}

export const DEFAULT_CAMERA_FOV_Y = Math.PI / 3;
export const DEFAULT_CAMERA_ASPECT = 16 / 9;
export const DEFAULT_CAMERA_NEAR = 0.1;
export const DEFAULT_CAMERA_FAR = 100;

function cloneVec3(v: Vec3): Vec3 {
  return [v[0], v[1], v[2]];
}

function assertValidPerspective(
  fovY: number,
  aspect: number,
  near: number,
  far: number,
): void {
  if (!(fovY > 0 && fovY < Math.PI)) {
    invalidArgument(
      `camera.fovY 必须在 (0, π) 弧度内，收到 ${String(fovY)}`,
      'fovY 使用弧度制（例如 60° = Math.PI / 3）',
    );
  }
  if (!(aspect > 0)) {
    invalidArgument(`camera.aspect 必须 > 0，收到 ${String(aspect)}`, CAMERA_HINT);
  }
  if (!(near > 0)) {
    invalidArgument(`camera.near 必须 > 0，收到 ${String(near)}`, CAMERA_HINT);
  }
  if (!(far > near)) {
    invalidArgument(
      `camera.far 必须大于 near（near=${near}, far=${far}）`,
      CAMERA_HINT,
    );
  }
}

/**
 * 3D 透视相机（右手系、Y 向上、向 -Z 观察、WebGPU 风格 NDC z ∈ [0,1]）。
 *
 * 所有 setter 在写入前完成校验，失败时不修改相机状态；矩阵 getter 每次返回新的
 * `Float32Array`，修改返回数组不会影响相机。
 */
export class PerspectiveCamera3D {
  private positionValue: Vec3;
  private targetValue: Vec3;
  private upValue: Vec3;
  private fovYValue: number;
  private aspectValue: number;
  private nearValue: number;
  private farValue: number;

  constructor(options: PerspectiveCamera3DOptions = {}) {
    if (options === null || typeof options !== 'object' || Array.isArray(options)) {
      invalidArgument('PerspectiveCamera3D 构造参数必须是对象', CAMERA_HINT);
    }
    const raw = options as Readonly<Record<string, unknown>>;
    const position: Vec3 =
      raw['position'] === undefined ? [0, 0, 3] : assertVec3(raw['position'], 'camera.position', CAMERA_HINT);
    const target: Vec3 =
      raw['target'] === undefined ? [0, 0, 0] : assertVec3(raw['target'], 'camera.target', CAMERA_HINT);
    const up: Vec3 =
      raw['up'] === undefined ? [0, 1, 0] : assertVec3(raw['up'], 'camera.up', CAMERA_HINT);
    const fovY =
      raw['fovY'] === undefined
        ? DEFAULT_CAMERA_FOV_Y
        : assertFiniteNumber(raw['fovY'], 'camera.fovY', 'fovY 使用弧度制');
    const aspect =
      raw['aspect'] === undefined
        ? DEFAULT_CAMERA_ASPECT
        : assertFiniteNumber(raw['aspect'], 'camera.aspect', CAMERA_HINT);
    const near =
      raw['near'] === undefined
        ? DEFAULT_CAMERA_NEAR
        : assertFiniteNumber(raw['near'], 'camera.near', CAMERA_HINT);
    const far =
      raw['far'] === undefined
        ? DEFAULT_CAMERA_FAR
        : assertFiniteNumber(raw['far'], 'camera.far', CAMERA_HINT);

    assertValidPerspective(fovY, aspect, near, far);
    // 提前校验 lookAt 合法性（position != target、up 不共线），避免构造出不可用相机。
    mat4LookAt(position, target, up);

    this.positionValue = position;
    this.targetValue = target;
    this.upValue = up;
    this.fovYValue = fovY;
    this.aspectValue = aspect;
    this.nearValue = near;
    this.farValue = far;
  }

  get position(): Vec3 {
    return cloneVec3(this.positionValue);
  }

  set position(value: Vec3) {
    const next = assertVec3(value, 'camera.position', CAMERA_HINT);
    mat4LookAt(next, this.targetValue, this.upValue);
    this.positionValue = next;
  }

  get target(): Vec3 {
    return cloneVec3(this.targetValue);
  }

  set target(value: Vec3) {
    const next = assertVec3(value, 'camera.target', CAMERA_HINT);
    mat4LookAt(this.positionValue, next, this.upValue);
    this.targetValue = next;
  }

  get up(): Vec3 {
    return cloneVec3(this.upValue);
  }

  set up(value: Vec3) {
    const next = assertVec3(value, 'camera.up', CAMERA_HINT);
    mat4LookAt(this.positionValue, this.targetValue, next);
    this.upValue = next;
  }

  /** 纵向视场角（弧度制）。 */
  get fovY(): number {
    return this.fovYValue;
  }

  set fovY(value: number) {
    const next = assertFiniteNumber(value, 'camera.fovY', 'fovY 使用弧度制');
    assertValidPerspective(next, this.aspectValue, this.nearValue, this.farValue);
    this.fovYValue = next;
  }

  get aspect(): number {
    return this.aspectValue;
  }

  set aspect(value: number) {
    const next = assertFiniteNumber(value, 'camera.aspect', CAMERA_HINT);
    assertValidPerspective(this.fovYValue, next, this.nearValue, this.farValue);
    this.aspectValue = next;
  }

  get near(): number {
    return this.nearValue;
  }

  set near(value: number) {
    const next = assertFiniteNumber(value, 'camera.near', CAMERA_HINT);
    assertValidPerspective(this.fovYValue, this.aspectValue, next, this.farValue);
    this.nearValue = next;
  }

  get far(): number {
    return this.farValue;
  }

  set far(value: number) {
    const next = assertFiniteNumber(value, 'camera.far', CAMERA_HINT);
    assertValidPerspective(this.fovYValue, this.aspectValue, this.nearValue, next);
    this.farValue = next;
  }

  /** 同时设置 position / target（以及可选 up）；先全部校验再写入，失败不改变状态。 */
  lookAt(position: Vec3, target: Vec3, up?: Vec3): void {
    const nextPosition = assertVec3(position, 'camera.lookAt.position', CAMERA_HINT);
    const nextTarget = assertVec3(target, 'camera.lookAt.target', CAMERA_HINT);
    const nextUp =
      up === undefined ? this.upValue : assertVec3(up, 'camera.lookAt.up', CAMERA_HINT);
    mat4LookAt(nextPosition, nextTarget, nextUp);
    this.positionValue = nextPosition;
    this.targetValue = nextTarget;
    this.upValue = nextUp;
  }

  setPosition(position: Vec3): void {
    const next = assertVec3(position, 'camera.setPosition', CAMERA_HINT);
    mat4LookAt(next, this.targetValue, this.upValue);
    this.positionValue = next;
  }

  setTarget(target: Vec3): void {
    const next = assertVec3(target, 'camera.setTarget', CAMERA_HINT);
    mat4LookAt(this.positionValue, next, this.upValue);
    this.targetValue = next;
  }

  setUp(up: Vec3): void {
    const next = assertVec3(up, 'camera.setUp', CAMERA_HINT);
    mat4LookAt(this.positionValue, this.targetValue, next);
    this.upValue = next;
  }

  /** 按视口像素尺寸更新宽高比（width / height）；两者必须 > 0 有限。 */
  resize(width: number, height: number): void {
    const w = assertFiniteNumber(width, 'camera.resize.width', CAMERA_HINT);
    const h = assertFiniteNumber(height, 'camera.resize.height', CAMERA_HINT);
    if (!(w > 0) || !(h > 0)) {
      invalidArgument(
        `camera.resize 的 width / height 必须 > 0，收到 ${String(width)} x ${String(height)}`,
        CAMERA_HINT,
      );
    }
    this.aspectValue = w / h;
  }

  /** 观察矩阵（world → view，右手系，向 -Z 观察）。 */
  getViewMatrix(): Mat4 {
    return mat4LookAt(this.positionValue, this.targetValue, this.upValue);
  }

  /** 投影矩阵（view → clip，WebGPU 风格 NDC z ∈ [0,1]）。 */
  getProjectionMatrix(): Mat4 {
    return mat4Perspective(
      this.fovYValue,
      this.aspectValue,
      this.nearValue,
      this.farValue,
    );
  }

  /** 视投影矩阵 `projection * view`（world → clip）。 */
  getViewProjectionMatrix(): Mat4 {
    return mat4Multiply(this.getProjectionMatrix(), this.getViewMatrix());
  }

  /** `getViewMatrix()` 的属性形式（每次返回新数组）。 */
  get view(): Mat4 {
    return this.getViewMatrix();
  }

  /** `getProjectionMatrix()` 的属性形式（每次返回新数组）。 */
  get projection(): Mat4 {
    return this.getProjectionMatrix();
  }

  /** `getViewProjectionMatrix()` 的属性形式（每次返回新数组）。 */
  get viewProjection(): Mat4 {
    return this.getViewProjectionMatrix();
  }
}
