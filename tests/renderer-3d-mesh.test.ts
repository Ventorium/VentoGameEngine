/**
 * renderer-3d Mesh 几何、内置几何体、顶点布局与 GPU 上传测试（Null 设备记录器，等级 1）。
 */

import { describe, expect, test } from 'bun:test';

import { EngineError } from '../packages/core/src/index';
import {
  NullGraphicsDevice,
  type BufferDesc,
  type BufferHandle,
  type ResourceHandle,
} from '../packages/graphics/src/index';
import {
  computeMeshBounds,
  computeVertexNormals,
  createBoxMesh,
  createMeshData,
  createPlaneMesh,
  createQuadMesh,
  MESH_NORMAL_OFFSET_BYTES,
  MESH_POSITION_OFFSET_BYTES,
  MESH_UV_OFFSET_BYTES,
  MESH_VERTEX_FLOATS,
  MESH_VERTEX_LAYOUT,
  MESH_VERTEX_STRIDE_BYTES,
  MeshGpuResource,
  uploadMesh,
  type MeshData,
  type MeshDataInput,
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

function bytesOf(data: ArrayBuffer | ArrayBufferView): Uint8Array {
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return new Uint8Array(data);
}

class RecordingNullDevice extends NullGraphicsDevice {
  readonly bufferDescs: BufferDesc[] = [];
  readonly writes: { handle: BufferHandle; bytes: Uint8Array; offsetBytes: number }[] = [];
  readonly destroyed: ResourceHandle[] = [];
  failWriteCall = 0;
  writeCallCount = 0;
  failCreateBufferCall = 0;
  createBufferCallCount = 0;

  override createBuffer(desc: BufferDesc): BufferHandle {
    this.createBufferCallCount += 1;
    if (this.failCreateBufferCall > 0 && this.createBufferCallCount === this.failCreateBufferCall) {
      throw new Error('injected createBuffer failure');
    }
    this.bufferDescs.push(desc);
    return super.createBuffer(desc);
  }

  override writeBuffer(
    handle: BufferHandle,
    data: ArrayBuffer | ArrayBufferView,
    offsetBytes = 0,
  ): void {
    this.writeCallCount += 1;
    if (this.failWriteCall > 0 && this.writeCallCount === this.failWriteCall) {
      throw new Error('injected writeBuffer failure');
    }
    this.writes.push({ handle, bytes: new Uint8Array(bytesOf(data)), offsetBytes });
    super.writeBuffer(handle, data, offsetBytes);
  }

  override destroy(handle: ResourceHandle): void {
    this.destroyed.push(handle);
    super.destroy(handle);
  }
}

function triangleMesh(): MeshData {
  return createMeshData({
    positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
    indices: new Uint16Array([0, 1, 2]),
  });
}

function expectTrianglesFaceNormals(mesh: MeshData, expectedNormal: readonly [number, number, number]): void {
  for (let i = 0; i < mesh.indices.length; i += 3) {
    const ia = mesh.indices[i]!;
    const ib = mesh.indices[i + 1]!;
    const ic = mesh.indices[i + 2]!;
    const ax = mesh.positions[ia * 3]!;
    const ay = mesh.positions[ia * 3 + 1]!;
    const az = mesh.positions[ia * 3 + 2]!;
    const bx = mesh.positions[ib * 3]!;
    const by = mesh.positions[ib * 3 + 1]!;
    const bz = mesh.positions[ib * 3 + 2]!;
    const cx = mesh.positions[ic * 3]!;
    const cy = mesh.positions[ic * 3 + 1]!;
    const cz = mesh.positions[ic * 3 + 2]!;
    const e1x = bx - ax;
    const e1y = by - ay;
    const e1z = bz - az;
    const e2x = cx - ax;
    const e2y = cy - ay;
    const e2z = cz - az;
    const nx = e1y * e2z - e1z * e2y;
    const ny = e1z * e2x - e1x * e2z;
    const nz = e1x * e2y - e1y * e2x;
    const dot = nx * expectedNormal[0] + ny * expectedNormal[1] + nz * expectedNormal[2];
    expect(dot).toBeGreaterThan(0);
  }
}

describe('MeshData 校验、法线与包围盒', () => {
  test('缺失 normals 时计算面积加权平滑法线；缺失 bounds 时自动计算；不修改输入', () => {
    const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
    const indices = new Uint16Array([0, 1, 2]);
    const input: MeshDataInput = { positions, indices };
    const mesh = createMeshData(input);
    expect(mesh.vertexCount).toBe(3);
    expect(mesh.triangleCount).toBe(1);
    expect(mesh.normals).toHaveLength(9);
    for (let i = 0; i < 9; i += 1) {
      expect(mesh.normals[i]).toBeCloseTo(i % 3 === 2 ? 1 : 0, 6);
    }
    expect(mesh.bounds).toEqual({ min: [0, 0, 0], max: [1, 1, 0] });
    expect(mesh.uvs).toBeUndefined();
    // 输入未被修改（尤其未被补上 normals）
    expect((input as { normals?: unknown }).normals).toBeUndefined();
    expect(positions).toEqual(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]));

    // 两个共面三角形共享顶点 1、2：平滑法线仍为 +Z（面积加权）
    const quad = createMeshData({
      positions: new Float32Array([0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0]),
      indices: new Uint16Array([0, 1, 2, 0, 2, 3]),
    });
    for (let v = 0; v < quad.vertexCount; v += 1) {
      expect(quad.normals[v * 3]).toBeCloseTo(0, 6);
      expect(quad.normals[v * 3 + 1]).toBeCloseTo(0, 6);
      expect(quad.normals[v * 3 + 2]).toBeCloseTo(1, 6);
    }
  });

  test('退化三角形回退法线 [0,1,0]；computeVertexNormals / computeMeshBounds 校验输入', () => {
    const normals = computeVertexNormals(
      new Float32Array([0, 0, 0, 0, 0, 0, 0, 0, 0]),
      new Uint16Array([0, 1, 2]),
    );
    expect(Array.from(normals)).toEqual([0, 1, 0, 0, 1, 0, 0, 1, 0]);
    expect(computeMeshBounds(new Float32Array([1, -2, 3, -4, 5, -6]))).toEqual({
      min: [-4, -2, -6],
      max: [1, 5, 3],
    });
    expectEngineError(() => computeVertexNormals(new Float32Array([0, 0]), new Uint16Array([0, 0, 0])), 'INVALID_ARGUMENT');
    expectEngineError(() => computeMeshBounds(new Float32Array([])), 'INVALID_ARGUMENT');
    expectEngineError(
      () => computeVertexNormals(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), new Uint32Array([0, 1, 3])),
      'INVALID_ARGUMENT',
    );
  });

  test('createMeshData 拒绝各种非法输入并带 hint', () => {
    expectEngineError(() => createMeshData(null as unknown as MeshDataInput), 'INVALID_ARGUMENT');
    expectEngineError(
      () => createMeshData({ positions: new Float32Array([]), indices: new Uint16Array([0, 0, 0]) }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        createMeshData({
          positions: new Float32Array([0, 0, 0, NaN, 0, 0, 0, 1, 0]),
          indices: new Uint16Array([0, 1, 2]),
        }),
      'INVALID_ARGUMENT',
    );
    // 索引长度不是 3 的倍数 / 为空 / 类型错误 / 越界
    const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
    expectEngineError(
      () => createMeshData({ positions, indices: new Uint16Array([0, 1]) }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => createMeshData({ positions, indices: new Uint16Array([]) }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => createMeshData({ positions, indices: [0, 1, 2] as unknown as Uint16Array }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => createMeshData({ positions, indices: new Uint16Array([0, 1, 3]) }),
      'INVALID_ARGUMENT',
    );
    // normals / uvs 长度与有限性
    expectEngineError(
      () =>
        createMeshData({
          positions,
          indices: new Uint16Array([0, 1, 2]),
          normals: new Float32Array([0, 0, 1]),
        }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        createMeshData({
          positions,
          indices: new Uint16Array([0, 1, 2]),
          uvs: new Float32Array([0, 0, 1, 1]),
        }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        createMeshData({
          positions,
          indices: new Uint16Array([0, 1, 2]),
          normals: new Float32Array(9).fill(Infinity),
        }),
      'INVALID_ARGUMENT',
    );
    // bounds 非法
    expectEngineError(
      () =>
        createMeshData({
          positions,
          indices: new Uint16Array([0, 1, 2]),
          bounds: { min: [1, 0, 0], max: [0, 1, 0] },
        }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        createMeshData({
          positions,
          indices: new Uint16Array([0, 1, 2]),
          bounds: { min: [0, 0, 0], max: [1, 1] } as unknown as MeshData['bounds'],
        }),
      'INVALID_ARGUMENT',
    );
  });
});

describe('内置几何体', () => {
  test('顶点布局：slot 0、stride 32、position/normal/uv 偏移与格式', () => {
    expect(MESH_VERTEX_STRIDE_BYTES).toBe(32);
    expect(MESH_VERTEX_FLOATS).toBe(8);
    expect(MESH_POSITION_OFFSET_BYTES).toBe(0);
    expect(MESH_NORMAL_OFFSET_BYTES).toBe(12);
    expect(MESH_UV_OFFSET_BYTES).toBe(24);
    expect(MESH_VERTEX_LAYOUT).toEqual({
      slot: 0,
      arrayStride: 32,
      stepMode: 'vertex',
      attributes: [
        { shaderLocation: 0, offset: 0, format: 'float32x3' },
        { shaderLocation: 1, offset: 12, format: 'float32x3' },
        { shaderLocation: 2, offset: 24, format: 'float32x2' },
      ],
    });
  });

  test('createBoxMesh：24 顶点 / 36 索引，硬边外法线，CCW 朝外，尺寸与默认值', () => {
    const box = createBoxMesh();
    expect(box.vertexCount).toBe(24);
    expect(box.triangleCount).toBe(12);
    expect(box.indices).toBeInstanceOf(Uint16Array);
    expect(box.indices).toHaveLength(36);
    expect(box.bounds).toEqual({ min: [-0.5, -0.5, -0.5], max: [0.5, 0.5, 0.5] });
    expect(box.uvs).toHaveLength(48);
    for (let v = 0; v < box.vertexCount; v += 1) {
      const nx = box.normals[v * 3]!;
      const ny = box.normals[v * 3 + 1]!;
      const nz = box.normals[v * 3 + 2]!;
      expect(Math.abs(nx) + Math.abs(ny) + Math.abs(nz)).toBeCloseTo(1, 6);
      // 法线朝外：顶点位置与法线点积 > 0
      const dot =
        box.positions[v * 3]! * nx +
        box.positions[v * 3 + 1]! * ny +
        box.positions[v * 3 + 2]! * nz;
      expect(dot).toBeGreaterThan(0);
    }
    for (let i = 0; i < box.indices.length; i += 3) {
      const ia = box.indices[i]!;
      const ib = box.indices[i + 1]!;
      const ic = box.indices[i + 2]!;
      const ax = box.positions[ia * 3]!;
      const ay = box.positions[ia * 3 + 1]!;
      const az = box.positions[ia * 3 + 2]!;
      const e1 = [box.positions[ib * 3]! - ax, box.positions[ib * 3 + 1]! - ay, box.positions[ib * 3 + 2]! - az] as const;
      const e2 = [box.positions[ic * 3]! - ax, box.positions[ic * 3 + 1]! - ay, box.positions[ic * 3 + 2]! - az] as const;
      const faceNormal = [
        e1[1] * e2[2] - e1[2] * e2[1],
        e1[2] * e2[0] - e1[0] * e2[2],
        e1[0] * e2[1] - e1[1] * e2[0],
      ] as const;
      const vertexNormal = [box.normals[ia * 3]!, box.normals[ia * 3 + 1]!, box.normals[ia * 3 + 2]!] as const;
      const dot = faceNormal[0] * vertexNormal[0] + faceNormal[1] * vertexNormal[1] + faceNormal[2] * vertexNormal[2];
      expect(dot).toBeGreaterThan(0);
    }

    const custom = createBoxMesh({ width: 2, height: 4, depth: 6 });
    expect(custom.bounds).toEqual({ min: [-1, -2, -3], max: [1, 2, 3] });
    expectEngineError(() => createBoxMesh({ width: 0 }), 'INVALID_ARGUMENT');
    expectEngineError(() => createBoxMesh({ height: NaN }), 'INVALID_ARGUMENT');
    expectEngineError(() => createBoxMesh(null as unknown as Parameters<typeof createBoxMesh>[0]), 'INVALID_ARGUMENT');
  });

  test('createPlaneMesh：XZ 平面、+Y 法线、CCW 朝 +Y、细分与索引类型', () => {
    const plane = createPlaneMesh();
    expect(plane.vertexCount).toBe(4);
    expect(plane.triangleCount).toBe(2);
    expect(plane.indices).toBeInstanceOf(Uint16Array);
    expect(plane.bounds.min).toEqual([-0.5, 0, -0.5]);
    expect(plane.bounds.max).toEqual([0.5, 0, 0.5]);
    for (let v = 0; v < plane.vertexCount; v += 1) {
      expect(Array.from(plane.normals.slice(v * 3, v * 3 + 3))).toEqual([0, 1, 0]);
    }
    expectTrianglesFaceNormals(plane, [0, 1, 0]);

    const segmented = createPlaneMesh({ width: 6, depth: 12, segmentsX: 2, segmentsZ: 3 });
    expect(segmented.vertexCount).toBe(3 * 4);
    expect(segmented.triangleCount).toBe(2 * 3 * 2);
    expect(segmented.indices).toHaveLength(segmented.triangleCount * 3);
    expect(segmented.bounds).toEqual({ min: [-3, 0, -6], max: [3, 0, 6] });
    expectTrianglesFaceNormals(segmented, [0, 1, 0]);
    expectEngineError(() => createPlaneMesh({ width: -1 }), 'INVALID_ARGUMENT');
    expectEngineError(() => createPlaneMesh({ segmentsX: 0 }), 'INVALID_ARGUMENT');
    expectEngineError(() => createPlaneMesh({ segmentsZ: 1.5 }), 'INVALID_ARGUMENT');
  });

  test('createQuadMesh：XY 平面、+Z 法线、CCW 朝 +Z', () => {
    const quad = createQuadMesh();
    expect(quad.vertexCount).toBe(4);
    expect(quad.triangleCount).toBe(2);
    expect(quad.bounds).toEqual({ min: [-0.5, -0.5, 0], max: [0.5, 0.5, 0] });
    expect(Array.from(quad.normals)).toEqual([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]);
    expect(Array.from(quad.uvs!)).toEqual([0, 0, 1, 0, 1, 1, 0, 1]);
    expectTrianglesFaceNormals(quad, [0, 0, 1]);
    const custom = createQuadMesh({ width: 4, height: 2 });
    expect(custom.bounds).toEqual({ min: [-2, -1, 0], max: [2, 1, 0] });
    expectEngineError(() => createQuadMesh({ width: 0 }), 'INVALID_ARGUMENT');
  });
});

describe('uploadMesh / MeshGpuResource（Null 记录器）', () => {
  test('创建 vertex / index 缓冲并交错写入 pos/normal/uv（缺失 uv 补 0）', () => {
    const device = new RecordingNullDevice();
    const meshData = createMeshData({
      positions: new Float32Array([1, 2, 3, -1, -2, -3, 0, 1, 0]),
      normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
      indices: new Uint16Array([0, 1, 2]),
    });
    const mesh = uploadMesh(device, meshData, { label: 'tri' });
    expect(mesh).toBeInstanceOf(MeshGpuResource);
    expect(mesh.label).toBe('tri');
    expect(mesh.disposed).toBe(false);
    expect(mesh.indexFormat).toBe('uint16');
    expect(mesh.vertexCount).toBe(3);
    expect(mesh.triangleCount).toBe(1);
    expect(mesh.vertexBytes).toBe(3 * 32);
    expect(mesh.indexBytes).toBe(6);
    expect(mesh.totalBytes).toBe(96 + 6);
    expect(mesh.bounds).toEqual({ min: [-1, -2, -3], max: [1, 2, 3] });

    expect(device.bufferDescs).toEqual([
      { label: 'tri:vertices', size: 96, usage: ['vertex'] },
      { label: 'tri:indices', size: 6, usage: ['index'] },
    ]);
    expect(device.writes).toHaveLength(2);
    expect(device.writes[0]!.handle).toBe(mesh.vertexBuffer);
    expect(device.writes[0]!.bytes).toHaveLength(96);
    expect(device.writes[1]!.handle).toBe(mesh.indexBuffer);
    expect(device.writes[1]!.bytes).toHaveLength(6);
    expect(Array.from(new Uint16Array(device.writes[1]!.bytes.buffer.slice(0)))).toEqual([0, 1, 2]);

    const interleaved = new Float32Array(device.writes[0]!.bytes.buffer.slice(0));
    // 顶点 0：pos(1,2,3)，normal(0,0,1)，uv(0,0)
    expect(Array.from(interleaved.slice(0, 8))).toEqual([1, 2, 3, 0, 0, 1, 0, 0]);
    // 顶点 2：pos(0,1,0)，normal(0,0,1)，uv(0,0)
    expect(Array.from(interleaved.slice(16, 24))).toEqual([0, 1, 0, 0, 0, 1, 0, 0]);

    // 带 UV 时按 uv 写入
    const withUv = uploadMesh(
      device,
      createMeshData({
        positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
        normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
        uvs: new Float32Array([0.25, 0.5, 1, 0, 0, 1]),
        indices: new Uint32Array([0, 1, 2]),
      }),
      { label: 'uv' },
    );
    expect(withUv.indexFormat).toBe('uint32');
    expect(withUv.indexBytes).toBe(12);
    const written = device.writes[2]!.bytes; // 第二次上传的 vertex 写入
    const floats = new Float32Array(written.buffer.slice(0));
    expect(Array.from(floats.slice(6, 8))).toEqual([0.25, 0.5]);
    expect(Array.from(floats.slice(14, 16))).toEqual([1, 0]);
  });

  test('indexFormat 显式匹配 / 不匹配、maxBufferSize 上限与默认 label', () => {
    const device = new RecordingNullDevice();
    const data = triangleMesh();
    const mesh = uploadMesh(device, data, { indexFormat: 'uint16' });
    expect(mesh.label).toBe('mesh');
    expectEngineError(
      () => uploadMesh(device, data, { indexFormat: 'uint32' }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => uploadMesh(device, data, { indexFormat: 'uint8' as unknown as 'uint16' }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(() => uploadMesh(device, data, { label: 123 as unknown as string }), 'INVALID_ARGUMENT');
    expectEngineError(
      () => uploadMesh(null as unknown as NullGraphicsDevice, data),
      'INVALID_ARGUMENT',
    );

    const tiny = new RecordingNullDevice({ limits: { maxBufferSize: 16 } });
    expectEngineError(() => uploadMesh(tiny, data), 'INVALID_ARGUMENT');
    expect(tiny.bufferDescs).toHaveLength(0);
    expect(tiny.getStats().resourcesLive).toBe(0);
  });

  test('上传失败清理已创建缓冲且不泄漏；dispose 幂等只销毁自有缓冲', () => {
    // writeBuffer 第一次失败：已创建 2 个缓冲都应被销毁
    const failWrite = new RecordingNullDevice();
    failWrite.failWriteCall = 1;
    expect(() => uploadMesh(failWrite, triangleMesh())).toThrow('injected writeBuffer failure');
    expect(failWrite.bufferDescs).toHaveLength(2);
    expect(failWrite.destroyed).toHaveLength(2);
    expect(failWrite.getStats().resourcesLive).toBe(0);

    // createBuffer 第二次失败：仅第 1 个缓冲创建并销毁
    const failCreate = new RecordingNullDevice();
    failCreate.failCreateBufferCall = 2;
    expect(() => uploadMesh(failCreate, triangleMesh())).toThrow('injected createBuffer failure');
    expect(failCreate.bufferDescs).toHaveLength(1);
    expect(failCreate.destroyed).toHaveLength(1);
    expect(failCreate.getStats().resourcesLive).toBe(0);

    // 正常 dispose：销毁 2 个自有缓冲，幂等
    const device = new RecordingNullDevice();
    const mesh = uploadMesh(device, triangleMesh());
    expect(device.getStats().resourcesLive).toBe(2);
    mesh.dispose();
    expect(mesh.disposed).toBe(true);
    expect(device.destroyed).toEqual([mesh.vertexBuffer, mesh.indexBuffer]);
    expect(device.getStats().resourcesLive).toBe(0);
    mesh.dispose();
    expect(device.destroyed).toHaveLength(2);
    expectEngineError(() => mesh.assertUsable(), 'INVALID_STATE');
  });
});
