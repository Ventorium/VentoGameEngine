/**
 * renderer-3d 数学基础测试（纯 CPU，等级 1 单元测试）：
 * Vec3 / Quat / Mat4 / 透视投影（WebGPU 风格 NDC z ∈ [0,1]）/ lookAt / 法线矩阵 /
 * PerspectiveCamera3D 的约定、不可变性、确定性与非法输入错误。
 */

import { describe, expect, test } from 'bun:test';

import { EngineError } from '../packages/core/src/index';
import {
  computeNormalMatrix,
  mat4Compose,
  mat4Identity,
  mat4Invert,
  mat4LookAt,
  mat4Multiply,
  mat4Perspective,
  mat4RotationX,
  mat4RotationY,
  mat4RotationZ,
  mat4Scale,
  mat4TransformDirection,
  mat4TransformPoint,
  mat4Translation,
  mat4Transpose,
  PerspectiveCamera3D,
  quatFromAxisAngle,
  quatFromEuler,
  quatIdentity,
  quatMultiply,
  quatNormalize,
  quatRotateVec3,
  quatToMat4,
  vec3Add,
  vec3Cross,
  vec3Dot,
  vec3Lerp,
  vec3Length,
  vec3Negate,
  vec3Normalize,
  vec3Scale,
  vec3Sub,
  type Mat4,
  type Vec3,
} from '../packages/renderer-3d/src/index';

function expectEngineError(action: () => unknown, code: EngineError['code']): EngineError {
  let caught: unknown;
  try {
    action();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(EngineError);
  const engineError = caught as EngineError;
  expect(engineError.code).toBe(code);
  expect(engineError.hint).toBeTruthy();
  return engineError;
}

function expectVec3Close(actual: Vec3, expected: Vec3, digits = 5): void {
  expect(actual[0]).toBeCloseTo(expected[0], digits);
  expect(actual[1]).toBeCloseTo(expected[1], digits);
  expect(actual[2]).toBeCloseTo(expected[2], digits);
}

function expectMat4Close(actual: Mat4, expected: readonly number[], digits = 5): void {
  expect(actual).toBeInstanceOf(Float32Array);
  expect(actual).toHaveLength(16);
  for (let i = 0; i < 16; i += 1) {
    expect(actual[i]).toBeCloseTo(expected[i]!, digits);
  }
}

function mat4Values(actual: Mat4): number[] {
  return Array.from(actual);
}

describe('Vec3 运算', () => {
  test('基础运算与不可变性', () => {
    const a: Vec3 = [1, 2, 3];
    const b: Vec3 = [4, 5, 6];
    expect(vec3Add(a, b)).toEqual([5, 7, 9]);
    expect(vec3Sub(b, a)).toEqual([3, 3, 3]);
    expect(vec3Scale(a, 2)).toEqual([2, 4, 6]);
    expect(vec3Negate(a)).toEqual([-1, -2, -3]);
    expect(vec3Dot(a, b)).toBe(32);
    expect(vec3Cross([1, 0, 0], [0, 1, 0])).toEqual([0, 0, 1]);
    expect(vec3Cross([0, 1, 0], [1, 0, 0])).toEqual([0, 0, -1]);
    expect(vec3Length([3, 4, 0])).toBe(5);
    expectVec3Close(vec3Normalize([0, 3, 4]), [0, 0.6, 0.8]);
    expect(vec3Lerp([0, 0, 0], [2, 4, 6], 0.5)).toEqual([1, 2, 3]);
    // 输入未被修改
    expect(a).toEqual([1, 2, 3]);
    expect(b).toEqual([4, 5, 6]);
  });

  test('非法 Vec3 / 零向量归一化 / 非有限标量抛 INVALID_ARGUMENT', () => {
    expectEngineError(() => vec3Normalize([0, 0, 0]), 'INVALID_ARGUMENT');
    expectEngineError(() => vec3Normalize([NaN, 0, 1]), 'INVALID_ARGUMENT');
    expectEngineError(() => vec3Add([1, 2] as unknown as Vec3, [1, 2, 3]), 'INVALID_ARGUMENT');
    expectEngineError(() => vec3Scale([1, 2, 3], Infinity), 'INVALID_ARGUMENT');
    expectEngineError(() => vec3Lerp([0, 0, 0], [1, 1, 1], NaN), 'INVALID_ARGUMENT');
    expectEngineError(() => vec3Dot([1, 2, 3], ['a', 2, 3] as unknown as Vec3), 'INVALID_ARGUMENT');
  });
});

describe('Quat 运算', () => {
  test('单位四元数、归一化、轴角旋转与 Hamilton 乘积', () => {
    const identity = quatIdentity();
    expect(quatRotateVec3(identity, [1, 2, 3])).toEqual([1, 2, 3]);
    expect(quatNormalize([0, 0, 0, 2])).toEqual([0, 0, 0, 1]);
    expectEngineError(() => quatNormalize([0, 0, 0, 0]), 'INVALID_ARGUMENT');
    expectEngineError(() => quatNormalize([NaN, 0, 0, 1]), 'INVALID_ARGUMENT');

    // 绕 +Y 90°：+X → -Z
    const y90 = quatFromAxisAngle([0, 1, 0], Math.PI / 2);
    expectVec3Close(quatRotateVec3(y90, [1, 0, 0]), [0, 0, -1]);
    // 绕 +Z 90°：+X → +Y
    const z90 = quatFromAxisAngle([0, 0, 1], Math.PI / 2);
    expectVec3Close(quatRotateVec3(z90, [1, 0, 0]), [0, 1, 0]);
    // 乘积等价于依次施加（先 b 后 a）：q = qz * qy 把 +X 先绕 Y 转成 -Z，再绕 Z 仍是 -Z
    const combined = quatMultiply(z90, y90);
    expectVec3Close(quatRotateVec3(combined, [1, 0, 0]), [0, 0, -1]);
    // 结果与四元数自己的矩阵一致
    const rotated = quatRotateVec3(combined, [0.3, -0.5, 0.8]);
    const viaMatrix = mat4TransformDirection(quatToMat4(combined), [0.3, -0.5, 0.8]);
    expectVec3Close(rotated, viaMatrix);

    // 欧拉角顺序 q = qz * qy * qx：Rx(90°) 将 +Y 转到 +Z
    const rx = quatFromEuler(Math.PI / 2, 0, 0);
    expectVec3Close(quatRotateVec3(rx, [0, 1, 0]), [0, 0, 1]);
    expectEngineError(() => quatFromAxisAngle([0, 0, 0], 1), 'INVALID_ARGUMENT');
    expectEngineError(() => quatFromEuler(NaN, 0, 0), 'INVALID_ARGUMENT');
  });

  test('quatToMat4 与旋转矩阵一致（列主序）', () => {
    const angle = 0.7;
    const q = quatFromAxisAngle([0, 1, 0], angle);
    expectMat4Close(quatToMat4(q), mat4Values(mat4RotationY(angle)));
    expectMat4Close(
      quatToMat4(quatFromAxisAngle([1, 0, 0], angle)),
      mat4Values(mat4RotationX(angle)),
    );
    expectMat4Close(
      quatToMat4(quatFromAxisAngle([0, 0, 1], angle)),
      mat4Values(mat4RotationZ(angle)),
    );
  });
});

describe('Mat4 变换、合成、求逆与法线矩阵', () => {
  test('单位矩阵、平移、缩放、旋转与列主序点变换', () => {
    expectMat4Close(mat4Identity(), [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    const t = mat4Translation([1, 2, 3]);
    expectMat4Close(t, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 1, 2, 3, 1]);
    expect(mat4TransformPoint(t, [10, 20, 30])).toEqual([11, 22, 33]);
    expectMat4Close(mat4Scale([2, 3, 4]), [2, 0, 0, 0, 0, 3, 0, 0, 0, 0, 4, 0, 0, 0, 0, 1]);
    expectVec3Close(mat4TransformPoint(mat4Scale([2, 3, 4]), [1, 1, 1]), [2, 3, 4]);
    // 绕 X 90°：+Y → +Z
    expectVec3Close(mat4TransformDirection(mat4RotationX(Math.PI / 2), [0, 1, 0]), [0, 0, 1]);
    // 变换方向忽略平移
    expectVec3Close(mat4TransformDirection(mat4Translation([100, 0, 0]), [1, 2, 3]), [1, 2, 3]);
  });

  test('compose = T * R * S 与乘法顺序', () => {
    const model = mat4Compose(
      [1, 2, 3],
      quatFromAxisAngle([0, 1, 0], Math.PI / 2),
      [2, 2, 2],
    );
    // 先缩放： [2,0,0]；再绕 Y 90°： [0,0,-2]；再平移： [1,2,1]
    expectVec3Close(mat4TransformPoint(model, [1, 0, 0]), [1, 2, 1]);
    // 等价于逐矩阵相乘：T * R * S
    const composed = mat4Multiply(
      mat4Translation([1, 2, 3]),
      mat4Multiply(mat4RotationY(Math.PI / 2), mat4Scale([2, 2, 2])),
    );
    expectMat4Close(model, mat4Values(composed));
    // 乘法不可交换
    const ab = mat4Multiply(mat4Translation([1, 0, 0]), mat4RotationY(Math.PI / 2));
    const ba = mat4Multiply(mat4RotationY(Math.PI / 2), mat4Translation([1, 0, 0]));
    // ab = T * R：先绕 Y 旋转 [1,0,0] → [0,0,-1]，再平移 +X → [1,0,-1]
    expectVec3Close(mat4TransformPoint(ab, [1, 0, 0]), [1, 0, -1]);
    // ba = R * T：先平移 → [2,0,0]，再绕 Y 旋转 → [0,0,-2]
    expectVec3Close(mat4TransformPoint(ba, [1, 0, 0]), [0, 0, -2]);
  });

  test('transpose / invert：逆矩阵回乘为单位矩阵；奇异矩阵返回 null', () => {
    const m = mat4Compose(
      [2, -3, 5],
      quatFromAxisAngle([0.3, 0.5, 0.8], 0.9),
      [1.5, 2.5, 0.75],
    );
    const inverse = mat4Invert(m);
    expect(inverse).not.toBeNull();
    expectMat4Close(mat4Multiply(m, inverse!), mat4Values(mat4Identity()), 4);
    expectMat4Close(mat4Multiply(inverse!, m), mat4Values(mat4Identity()), 4);

    const t = mat4Transpose(mat4Translation([4, 5, 6]));
    expect(t[3]).toBe(4);
    expect(t[7]).toBe(5);
    expect(t[11]).toBe(6);
    expect(t[12]).toBe(0);

    expect(mat4Invert(mat4Scale([1, 0, 1]))).toBeNull();
    expect(mat4Invert(new Float32Array(16))).toBeNull();
    expectEngineError(() => mat4Invert([1, 2, 3] as unknown as Mat4), 'INVALID_ARGUMENT');
    expectEngineError(() => mat4Invert(new Float32Array(16).fill(NaN)), 'INVALID_ARGUMENT');
    expectEngineError(() => mat4Multiply(m, [1, 0, 0, 0] as unknown as Mat4), 'INVALID_ARGUMENT');
  });

  test('mat4TransformPoint 对透视矩阵做 w 除法；w = 0 抛 INVALID_ARGUMENT', () => {
    const projection = mat4Perspective(Math.PI / 3, 16 / 9, 0.1, 100);
    const onNear = mat4TransformPoint(projection, [0, 0, -0.1]);
    const onFar = mat4TransformPoint(projection, [0, 0, -100]);
    expect(onNear[2]).toBeCloseTo(0, 5);
    expect(onFar[2]).toBeCloseTo(1, 5);
    expectEngineError(() => mat4TransformPoint(projection, [0, 0, 0]), 'INVALID_ARGUMENT');
  });

  test('法线矩阵 = 左上 3x3 逆转置（支持非均匀缩放与旋转，平移不影响）', () => {
    const pureScale = computeNormalMatrix(mat4Scale([2, 4, 5]));
    expectMat4Close(pureScale, [0.5, 0, 0, 0, 0, 0.25, 0, 0, 0, 0, 0.2, 0, 0, 0, 0, 1], 5);

    const model = mat4Compose(
      [10, 20, 30],
      quatFromAxisAngle([0.2, 1, -0.3], 0.8),
      [2, 0.5, 3],
    );
    const normalMatrix = computeNormalMatrix(model);
    const n = vec3Normalize([0.4, 0.7, -0.2]);
    // 取模型局部空间中任意两个与 n 垂直的切向量 t。
    const helper: Vec3 = Math.abs(n[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
    const t1 = vec3Normalize(vec3Cross(n, helper));
    const t2 = vec3Cross(n, t1);
    const transformedNormal = mat4TransformDirection(normalMatrix, n);
    const transformedTangent1 = mat4TransformDirection(model, t1);
    const transformedTangent2 = mat4TransformDirection(model, t2);
    expect(vec3Dot(transformedNormal, transformedTangent1)).toBeCloseTo(0, 5);
    expect(vec3Dot(transformedNormal, transformedTangent2)).toBeCloseTo(0, 5);
    // 平移（第 4 列）为 0，底行为 [0,0,0,1]
    expect(normalMatrix[12]).toBe(0);
    expect(normalMatrix[13]).toBe(0);
    expect(normalMatrix[14]).toBe(0);
    expect(normalMatrix[15]).toBe(1);

    expectEngineError(() => computeNormalMatrix(mat4Scale([1, 0, 1])), 'INVALID_ARGUMENT');
  });
});

describe('透视投影与 lookAt 约定', () => {
  test('mat4Perspective 映射 near→0、far→1（WebGPU 风格 NDC z ∈ [0,1]）', () => {
    const fovY = Math.PI / 3;
    const aspect = 16 / 9;
    const near = 0.5;
    const far = 50;
    const p = mat4Perspective(fovY, aspect, near, far);
    expect(p[0]).toBeCloseTo(1 / (Math.tan(fovY / 2) * aspect), 5);
    expect(p[5]).toBeCloseTo(1 / Math.tan(fovY / 2), 5);
    expect(p[10]).toBeCloseTo(far / (near - far), 5);
    expect(p[11]).toBe(-1);
    expect(p[14]).toBeCloseTo((far * near) / (near - far), 5);
    expect(p[15]).toBe(0);
    // 眼睛空间 -near → NDC z=0；-far → NDC z=1
    const nearClip = mat4TransformPoint(p, [0, 0, -near]);
    const farClip = mat4TransformPoint(p, [0, 0, -far]);
    expect(nearClip[2]).toBeCloseTo(0, 5);
    expect(farClip[2]).toBeCloseTo(1, 5);
    // x/y 方向：aspect 影响水平缩放，边界点映射到 ±1
    const rightEdge = mat4TransformPoint(p, [Math.tan(fovY / 2) * aspect * near, 0, -near]);
    expect(rightEdge[0]).toBeCloseTo(1, 5);
    const topEdge = mat4TransformPoint(p, [0, Math.tan(fovY / 2) * near, -near]);
    expect(topEdge[1]).toBeCloseTo(1, 5);
  });

  test('mat4Perspective 非法参数抛 INVALID_ARGUMENT', () => {
    expectEngineError(() => mat4Perspective(0, 1, 0.1, 10), 'INVALID_ARGUMENT');
    expectEngineError(() => mat4Perspective(Math.PI, 1, 0.1, 10), 'INVALID_ARGUMENT');
    expectEngineError(() => mat4Perspective(1, 0, 0.1, 10), 'INVALID_ARGUMENT');
    expectEngineError(() => mat4Perspective(1, 1, 0, 10), 'INVALID_ARGUMENT');
    expectEngineError(() => mat4Perspective(1, 1, 10, 10), 'INVALID_ARGUMENT');
    expectEngineError(() => mat4Perspective(1, 1, 10, 5), 'INVALID_ARGUMENT');
    expectEngineError(() => mat4Perspective(NaN, 1, 0.1, 10), 'INVALID_ARGUMENT');
  });

  test('mat4LookAt 为右手系（相机沿 -Z 观察）且拒绝共线 up / 重合 eye-target', () => {
    const view = mat4LookAt([0, 0, 3], [0, 0, 0], [0, 1, 0]);
    // 世界原点在相机前方 3 个单位 → 视图空间 z = -3
    expectVec3Close(mat4TransformPoint(view, [0, 0, 0]), [0, 0, -3]);
    // 世界 +X 是视图 +X；世界 +Y 是视图 +Y
    expectVec3Close(mat4TransformPoint(view, [1, 2, 3]), [1, 2, 0]);
    // 相机自身在视图原点
    expectVec3Close(mat4TransformPoint(view, [0, 0, 3]), [0, 0, 0]);

    expectEngineError(() => mat4LookAt([1, 1, 1], [1, 1, 1], [0, 1, 0]), 'INVALID_ARGUMENT');
    expectEngineError(() => mat4LookAt([0, 0, 3], [0, 0, 0], [0, 0, 1]), 'INVALID_ARGUMENT');
    expectEngineError(() => mat4LookAt([0, 0, 3], [0, 0, 0], [0, 0, -1]), 'INVALID_ARGUMENT');
    expectEngineError(() => mat4LookAt([0, 0, 3], [0, 0, 0], [0, 0, 0]), 'INVALID_ARGUMENT');
    expectEngineError(() => mat4LookAt([0, NaN, 3], [0, 0, 0], [0, 1, 0]), 'INVALID_ARGUMENT');
  });
});

describe('PerspectiveCamera3D', () => {
  test('默认参数、getter 返回副本、矩阵与 viewProjection 关系', () => {
    const camera = new PerspectiveCamera3D();
    expect(camera.position).toEqual([0, 0, 3]);
    expect(camera.target).toEqual([0, 0, 0]);
    expect(camera.up).toEqual([0, 1, 0]);
    expect(camera.fovY).toBeCloseTo(Math.PI / 3, 10);
    expect(camera.aspect).toBeCloseTo(16 / 9, 10);
    expect(camera.near).toBe(0.1);
    expect(camera.far).toBe(100);

    const position = camera.position as [number, number, number];
    position[0] = 99;
    expect(camera.position).toEqual([0, 0, 3]);

    const view = camera.getViewMatrix();
    const projection = camera.getProjectionMatrix();
    const vp = camera.getViewProjectionMatrix();
    expect(view).not.toBe(camera.getViewMatrix());
    expectMat4Close(vp, mat4Values(mat4Multiply(projection, view)));
    expectMat4Close(camera.view, mat4Values(view));
    expectMat4Close(camera.projection, mat4Values(projection));
    expectMat4Close(camera.viewProjection, mat4Values(vp));

    // 世界原点应在视锥内、屏幕中心（NDC x/y ≈ 0，z ∈ [0,1]）
    const clip = mat4TransformPoint(vp, [0, 0, 0]);
    expect(clip[0]).toBeCloseTo(0, 5);
    expect(clip[1]).toBeCloseTo(0, 5);
    expect(clip[2]).toBeGreaterThan(0);
    expect(clip[2]).toBeLessThan(1);
  });

  test('自定义参数、lookAt / resize / setter 与原子校验', () => {
    const camera = new PerspectiveCamera3D({
      position: [0, 2, 5],
      target: [0, 0, 0],
      fovY: Math.PI / 4,
      aspect: 1.5,
      near: 0.5,
      far: 30,
    });
    expect(camera.fovY).toBe(Math.PI / 4);
    expect(camera.aspect).toBe(1.5);
    expect(camera.near).toBe(0.5);
    expect(camera.far).toBe(30);

    camera.resize(800, 400);
    expect(camera.aspect).toBe(2);
    camera.setPosition([0, 0, 4]);
    expect(camera.position).toEqual([0, 0, 4]);
    camera.setTarget([0, 0, 0]);
    camera.setUp([0, 1, 0]);
    camera.lookAt([0, 0, 10], [0, 0, 0], [0, 1, 0]);
    expect(camera.position).toEqual([0, 0, 10]);
    expectVec3Close(mat4TransformPoint(camera.view, [0, 0, 0]), [0, 0, -10]);

    // 失败的 setter / lookAt 不改变任何状态
    expectEngineError(() => camera.lookAt([0, 0, 0], [0, 0, 0]), 'INVALID_ARGUMENT');
    expect(camera.position).toEqual([0, 0, 10]);
    expect(camera.target).toEqual([0, 0, 0]);
    expectEngineError(() => {
      camera.up = [0, 0, 1];
    }, 'INVALID_ARGUMENT');
    expect(camera.up).toEqual([0, 1, 0]);
    expectEngineError(() => {
      camera.fovY = 0;
    }, 'INVALID_ARGUMENT');
    expect(camera.fovY).toBe(Math.PI / 4);
    expectEngineError(() => {
      camera.aspect = -1;
    }, 'INVALID_ARGUMENT');
    expect(camera.aspect).toBe(2);
    expectEngineError(() => {
      camera.near = 40;
    }, 'INVALID_ARGUMENT');
    expect(camera.near).toBe(0.5);
    expectEngineError(() => {
      camera.far = 0.1;
    }, 'INVALID_ARGUMENT');
    expect(camera.far).toBe(30);
    expectEngineError(() => camera.resize(0, 100), 'INVALID_ARGUMENT');
    expect(camera.aspect).toBe(2);
  });

  test('构造期非法参数抛 INVALID_ARGUMENT', () => {
    expectEngineError(() => new PerspectiveCamera3D({ fovY: 0 }), 'INVALID_ARGUMENT');
    expectEngineError(() => new PerspectiveCamera3D({ fovY: Math.PI }), 'INVALID_ARGUMENT');
    expectEngineError(() => new PerspectiveCamera3D({ aspect: 0 }), 'INVALID_ARGUMENT');
    expectEngineError(() => new PerspectiveCamera3D({ near: 0 }), 'INVALID_ARGUMENT');
    expectEngineError(() => new PerspectiveCamera3D({ near: 2, far: 1 }), 'INVALID_ARGUMENT');
    expectEngineError(
      () => new PerspectiveCamera3D({ position: [0, 0, 0], target: [0, 0, 0] }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => new PerspectiveCamera3D({ position: [0, 0, 3], target: [0, 0, 0], up: [0, 0, 1] }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => new PerspectiveCamera3D('bad' as unknown as ConstructorParameters<typeof PerspectiveCamera3D>[0]),
      'INVALID_ARGUMENT',
    );
  });
});
