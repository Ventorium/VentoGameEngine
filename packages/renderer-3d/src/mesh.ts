/**
 * Mesh 几何数据、内置几何体、顶点布局与 GPU 上传（后端无关，仅经 `GraphicsDevice`）。
 *
 * 顶点布局（交错单缓冲，stride 32 字节 = 8 个 float）：
 * - location 0：position `float32x3`，字节偏移 0；
 * - location 1：normal `float32x3`，字节偏移 12；
 * - location 2：uv `float32x2`，字节偏移 24（缺省补 0,0）；
 * - `stepMode: 'vertex'`，`slot: 0`。
 *
 * 坐标系：右手系、Y 向上；三角形列表按**逆时针（CCW）**为正面（`cullMode: 'back'`）。
 * 所有数组按小端 float32 / 索引类型写入 GPU；不修改调用方输入数组。
 */

import { EngineError } from '@ventogame/core';
import type {
  BufferHandle,
  GraphicsDevice,
  IndexFormat,
  VertexBufferLayout,
} from '@ventogame/graphics';

import {
  assertFiniteNumber,
  assertNonEmptyString,
  assertPositiveFinite,
  assertPositiveInteger,
  invalidArgument,
  isRecord,
} from './validation';
import type { Vec3 } from './math3d';

export const MESH_VERTEX_STRIDE_BYTES = 32;
export const MESH_VERTEX_FLOATS = 8;
export const MESH_POSITION_OFFSET_BYTES = 0;
export const MESH_NORMAL_OFFSET_BYTES = 12;
export const MESH_UV_OFFSET_BYTES = 24;

/** 顶点输入布局（location 0/1/2 → position / normal / uv；slot 0，stride 32 字节）。 */
export const MESH_VERTEX_LAYOUT: VertexBufferLayout = Object.freeze({
  slot: 0,
  arrayStride: MESH_VERTEX_STRIDE_BYTES,
  stepMode: 'vertex',
  attributes: Object.freeze([
    Object.freeze({ shaderLocation: 0, offset: MESH_POSITION_OFFSET_BYTES, format: 'float32x3' }),
    Object.freeze({ shaderLocation: 1, offset: MESH_NORMAL_OFFSET_BYTES, format: 'float32x3' }),
    Object.freeze({ shaderLocation: 2, offset: MESH_UV_OFFSET_BYTES, format: 'float32x2' }),
  ]),
});

export interface MeshBounds {
  readonly min: Vec3;
  readonly max: Vec3;
}

export interface MeshDataInput {
  /** 每顶点 3 个 float（x,y,z）；长度必须为 3N 且全部有限。 */
  readonly positions: Float32Array;
  /** 每顶点 3 个 float 的单位法线；缺失时由 `createMeshData` 计算平滑顶点法线。 */
  readonly normals?: Float32Array;
  /** 每顶点 2 个 float 的 UV；缺失时 GPU 上传补 (0,0)。 */
  readonly uvs?: Float32Array;
  /** 三角形索引；长度必须为 3T（T >= 1），每个索引 < N。 */
  readonly indices: Uint16Array | Uint32Array;
  /** 可选 AABB 边界（min <= max）；缺失时自动计算。 */
  readonly bounds?: MeshBounds;
}

/** 规范化后的 MeshData（normals 与 bounds 始终存在）。数组按不可变数据处理。 */
export interface MeshData {
  readonly positions: Float32Array;
  readonly normals: Float32Array;
  readonly uvs?: Float32Array;
  readonly indices: Uint16Array | Uint32Array;
  readonly bounds: MeshBounds;
  readonly vertexCount: number;
  readonly triangleCount: number;
}

const MESH_HINT =
  'positions 长度 3N 有限；normals 3N 有限；uvs 2N 有限；indices 为 Uint16Array/Uint32Array 且长度 3T、索引 < N';

function assertFiniteFloat32Array(
  value: unknown,
  what: string,
  expectedLength: number,
  hint: string,
): Float32Array {
  if (!(value instanceof Float32Array)) {
    invalidArgument(`${what} 必须是 Float32Array`, hint);
  }
  if (value.length !== expectedLength) {
    invalidArgument(
      `${what} 长度必须为 ${expectedLength}，收到 ${value.length}`,
      hint,
    );
  }
  for (let i = 0; i < value.length; i += 1) {
    if (!Number.isFinite(value[i]!)) {
      invalidArgument(`${what}[${i}] 必须是有限数字，收到 ${String(value[i])}`, hint);
    }
  }
  return value;
}

function validateBounds(bounds: unknown, what: string): MeshBounds {
  const hint = 'bounds 形如 { min: [x,y,z], max: [x,y,z] }，所有分量为有限数字且 min <= max';
  if (!isRecord(bounds)) {
    invalidArgument(`${what} 必须是 { min, max } 对象`, hint);
  }
  const minRaw = bounds['min'];
  const maxRaw = bounds['max'];
  if (!Array.isArray(minRaw) || minRaw.length !== 3 || !Array.isArray(maxRaw) || maxRaw.length !== 3) {
    invalidArgument(`${what}.min / max 必须是长度为 3 的有限数字数组`, hint);
  }
  const min: [number, number, number] = [0, 0, 0];
  const max: [number, number, number] = [0, 0, 0];
  for (let i = 0; i < 3; i += 1) {
    const lo = assertFiniteNumber(minRaw[i], `${what}.min[${i}]`, hint);
    const hi = assertFiniteNumber(maxRaw[i], `${what}.max[${i}]`, hint);
    if (lo > hi) {
      invalidArgument(
        `${what} 的 min[${i}] (${lo}) 大于 max[${i}] (${hi})`,
        hint,
      );
    }
    min[i] = lo;
    max[i] = hi;
  }
  return { min: [min[0], min[1], min[2]], max: [max[0], max[1], max[2]] };
}

function validateIndices(
  indices: unknown,
  vertexCount: number,
  what: string,
): Uint16Array | Uint32Array {
  const hint = 'indices 必须是 Uint16Array 或 Uint32Array，长度是 3 的倍数且每个索引 < vertexCount';
  if (!(indices instanceof Uint16Array) && !(indices instanceof Uint32Array)) {
    invalidArgument(`${what} 必须是 Uint16Array 或 Uint32Array`, hint);
  }
  if (indices.length === 0 || indices.length % 3 !== 0) {
    invalidArgument(
      `${what} 长度必须是 3 的正整数倍（三角形列表），收到 ${indices.length}`,
      hint,
    );
  }
  for (let i = 0; i < indices.length; i += 1) {
    const index = indices[i]!;
    if (index >= vertexCount) {
      invalidArgument(
        `${what}[${i}] = ${index} 越界（vertexCount=${vertexCount}）`,
        hint,
      );
    }
  }
  return indices;
}

/** 计算位置 AABB（positions 非空、长度为 3 的倍数且全部有限）。 */
export function computeMeshBounds(positions: Float32Array): MeshBounds {
  const hint = 'positions 必须是长度 3N（N >= 1）的有限 Float32Array';
  if (!(positions instanceof Float32Array) || positions.length === 0 || positions.length % 3 !== 0) {
    invalidArgument(
      `computeMeshBounds.positions 必须是长度 3N 的 Float32Array，收到长度 ${String(positions.length)}`,
      hint,
    );
  }
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i < positions.length; i += 3) {
    const x = positions[i]!;
    const y = positions[i + 1]!;
    const z = positions[i + 2]!;
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
      invalidArgument(`computeMeshBounds.positions[${i}..${i + 2}] 含非有限数字`, hint);
    }
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }
  return { min: [minX, minY, minZ], max: [maxX, maxY, maxZ] };
}

/**
 * 计算面积加权的平滑顶点法线（对索引网格累加每个三角形的叉积，再逐顶点归一化）。
 * 退化顶点（累加长度为 0）使用确定的回退法线 `[0, 1, 0]`。不修改输入。
 */
export function computeVertexNormals(
  positions: Float32Array,
  indices: Uint16Array | Uint32Array,
): Float32Array {
  const hint = MESH_HINT;
  if (!(positions instanceof Float32Array) || positions.length < 3 || positions.length % 3 !== 0) {
    invalidArgument(
      `computeVertexNormals.positions 必须是长度 3N 的 Float32Array，收到长度 ${String(positions.length)}`,
      hint,
    );
  }
  for (let i = 0; i < positions.length; i += 1) {
    if (!Number.isFinite(positions[i]!)) {
      invalidArgument(`computeVertexNormals.positions[${i}] 必须是有限数字`, hint);
    }
  }
  const vertexCount = positions.length / 3;
  const validatedIndices = validateIndices(indices, vertexCount, 'computeVertexNormals.indices');
  const accumulated = new Float64Array(vertexCount * 3);
  for (let i = 0; i < validatedIndices.length; i += 3) {
    const ia = validatedIndices[i]!;
    const ib = validatedIndices[i + 1]!;
    const ic = validatedIndices[i + 2]!;
    const ax = positions[ia * 3]!;
    const ay = positions[ia * 3 + 1]!;
    const az = positions[ia * 3 + 2]!;
    const bx = positions[ib * 3]!;
    const by = positions[ib * 3 + 1]!;
    const bz = positions[ib * 3 + 2]!;
    const cx = positions[ic * 3]!;
    const cy = positions[ic * 3 + 1]!;
    const cz = positions[ic * 3 + 2]!;
    const e1x = bx - ax;
    const e1y = by - ay;
    const e1z = bz - az;
    const e2x = cx - ax;
    const e2y = cy - ay;
    const e2z = cz - az;
    // 未归一化叉积长度正比于三角形面积 → 面积加权且保持 CCW 朝外。
    const nx = e1y * e2z - e1z * e2y;
    const ny = e1z * e2x - e1x * e2z;
    const nz = e1x * e2y - e1y * e2x;
    accumulated[ia * 3] = accumulated[ia * 3]! + nx;
    accumulated[ia * 3 + 1] = accumulated[ia * 3 + 1]! + ny;
    accumulated[ia * 3 + 2] = accumulated[ia * 3 + 2]! + nz;
    accumulated[ib * 3] = accumulated[ib * 3]! + nx;
    accumulated[ib * 3 + 1] = accumulated[ib * 3 + 1]! + ny;
    accumulated[ib * 3 + 2] = accumulated[ib * 3 + 2]! + nz;
    accumulated[ic * 3] = accumulated[ic * 3]! + nx;
    accumulated[ic * 3 + 1] = accumulated[ic * 3 + 1]! + ny;
    accumulated[ic * 3 + 2] = accumulated[ic * 3 + 2]! + nz;
  }
  const normals = new Float32Array(vertexCount * 3);
  for (let v = 0; v < vertexCount; v += 1) {
    const nx = accumulated[v * 3]!;
    const ny = accumulated[v * 3 + 1]!;
    const nz = accumulated[v * 3 + 2]!;
    const length = Math.sqrt(nx * nx + ny * ny + nz * nz);
    if (length > 0 && Number.isFinite(length)) {
      normals[v * 3] = nx / length;
      normals[v * 3 + 1] = ny / length;
      normals[v * 3 + 2] = nz / length;
    } else {
      normals[v * 3] = 0;
      normals[v * 3 + 1] = 1;
      normals[v * 3 + 2] = 0;
    }
  }
  return normals;
}

/**
 * 校验并规范化 MeshData：
 * - positions 非空、长度 3N、有限；indices 长度 3T、索引 < N；
 * - normals 缺失时计算面积加权平滑顶点法线；提供时长度 3N 且有限；
 * - uvs 提供时长度 2N 且有限；
 * - bounds 缺失时自动计算；提供时校验有限且 min <= max。
 *
 * 不修改输入；返回新对象（数组引用复用调用方提供的只读数组）。
 */
export function createMeshData(input: MeshDataInput): MeshData {
  if (!isRecord(input)) {
    invalidArgument('MeshData 必须是对象', MESH_HINT);
  }
  const raw = input as unknown as Readonly<Record<string, unknown>>;
  const positionsRaw = raw['positions'];
  if (!(positionsRaw instanceof Float32Array) || positionsRaw.length === 0 || positionsRaw.length % 3 !== 0) {
    invalidArgument(
      `MeshData.positions 必须是长度 3N（N >= 1）的 Float32Array，收到长度 ${String(
        positionsRaw instanceof Float32Array ? positionsRaw.length : '非 Float32Array',
      )}`,
      MESH_HINT,
    );
  }
  const positions = assertFiniteFloat32Array(
    positionsRaw,
    'MeshData.positions',
    positionsRaw.length,
    MESH_HINT,
  );
  const vertexCount = positions.length / 3;
  const indices = validateIndices(raw['indices'], vertexCount, 'MeshData.indices');
  const triangleCount = indices.length / 3;

  let normals: Float32Array;
  if (raw['normals'] === undefined) {
    normals = computeVertexNormals(positions, indices);
  } else {
    normals = assertFiniteFloat32Array(
      raw['normals'],
      'MeshData.normals',
      vertexCount * 3,
      MESH_HINT,
    );
  }

  let uvs: Float32Array | undefined;
  if (raw['uvs'] !== undefined) {
    uvs = assertFiniteFloat32Array(raw['uvs'], 'MeshData.uvs', vertexCount * 2, MESH_HINT);
  }

  const bounds =
    raw['bounds'] === undefined
      ? computeMeshBounds(positions)
      : validateBounds(raw['bounds'], 'MeshData.bounds');

  return {
    positions,
    normals,
    ...(uvs === undefined ? {} : { uvs }),
    indices,
    bounds,
    vertexCount,
    triangleCount,
  };
}

/** `createMeshData` 的别名（校验并规范化）。 */
export function validateMeshData(input: MeshDataInput): MeshData {
  return createMeshData(input);
}

// ── 内置几何生成器 ─────────────────────────────────────────

export interface BoxMeshOptions {
  readonly width?: number;
  readonly height?: number;
  readonly depth?: number;
}

/**
 * 轴对齐立方体（中心在原点，24 顶点硬边法线，12 个三角形 / 36 索引，CCW 朝外）。
 * 默认 1×1×1；宽高深必须 > 0 有限。
 */
export function createBoxMesh(options: BoxMeshOptions = {}): MeshData {
  if (!isRecord(options)) {
    invalidArgument('createBoxMesh options 必须是对象', '传入 { width?, height?, depth? }');
  }
  const raw = options as unknown as Readonly<Record<string, unknown>>;
  const hint = 'width / height / depth 必须是 > 0 的有限数字';
  const width =
    raw['width'] === undefined ? 1 : assertPositiveFinite(raw['width'], 'createBoxMesh.width', hint);
  const height =
    raw['height'] === undefined ? 1 : assertPositiveFinite(raw['height'], 'createBoxMesh.height', hint);
  const depth =
    raw['depth'] === undefined ? 1 : assertPositiveFinite(raw['depth'], 'createBoxMesh.depth', hint);
  const hx = width / 2;
  const hy = height / 2;
  const hz = depth / 2;

  const positions = new Float32Array(24 * 3);
  const normals = new Float32Array(24 * 3);
  const uvs = new Float32Array(24 * 2);
  const indices = new Uint16Array(36);

  type FaceSpec = {
    readonly normal: readonly [number, number, number];
    readonly corners: readonly (readonly [number, number, number, number, number])[];
  };
  // 每个面的 4 个角按「从外部看逆时针」排列；uv 仅作占位（当前材质无纹理）。
  const faces: readonly FaceSpec[] = [
    {
      // +X
      normal: [1, 0, 0],
      corners: [
        [hx, -hy, hz, 0, 0],
        [hx, -hy, -hz, 1, 0],
        [hx, hy, -hz, 1, 1],
        [hx, hy, hz, 0, 1],
      ],
    },
    {
      // -X
      normal: [-1, 0, 0],
      corners: [
        [-hx, -hy, -hz, 0, 0],
        [-hx, -hy, hz, 1, 0],
        [-hx, hy, hz, 1, 1],
        [-hx, hy, -hz, 0, 1],
      ],
    },
    {
      // +Y
      normal: [0, 1, 0],
      corners: [
        [-hx, hy, hz, 0, 0],
        [hx, hy, hz, 1, 0],
        [hx, hy, -hz, 1, 1],
        [-hx, hy, -hz, 0, 1],
      ],
    },
    {
      // -Y
      normal: [0, -1, 0],
      corners: [
        [-hx, -hy, -hz, 0, 0],
        [hx, -hy, -hz, 1, 0],
        [hx, -hy, hz, 1, 1],
        [-hx, -hy, hz, 0, 1],
      ],
    },
    {
      // +Z
      normal: [0, 0, 1],
      corners: [
        [-hx, -hy, hz, 0, 0],
        [hx, -hy, hz, 1, 0],
        [hx, hy, hz, 1, 1],
        [-hx, hy, hz, 0, 1],
      ],
    },
    {
      // -Z
      normal: [0, 0, -1],
      corners: [
        [hx, -hy, -hz, 0, 0],
        [-hx, -hy, -hz, 1, 0],
        [-hx, hy, -hz, 1, 1],
        [hx, hy, -hz, 0, 1],
      ],
    },
  ];

  for (let faceIndex = 0; faceIndex < faces.length; faceIndex += 1) {
    const face = faces[faceIndex]!;
    const base = faceIndex * 4;
    for (let cornerIndex = 0; cornerIndex < 4; cornerIndex += 1) {
      const corner = face.corners[cornerIndex]!;
      const v = base + cornerIndex;
      positions[v * 3] = corner[0];
      positions[v * 3 + 1] = corner[1];
      positions[v * 3 + 2] = corner[2];
      normals[v * 3] = face.normal[0];
      normals[v * 3 + 1] = face.normal[1];
      normals[v * 3 + 2] = face.normal[2];
      uvs[v * 2] = corner[3];
      uvs[v * 2 + 1] = corner[4];
    }
    const tri = faceIndex * 6;
    indices[tri + 0] = base + 0;
    indices[tri + 1] = base + 1;
    indices[tri + 2] = base + 2;
    indices[tri + 3] = base + 0;
    indices[tri + 4] = base + 2;
    indices[tri + 5] = base + 3;
  }

  return createMeshData({ positions, normals, uvs, indices });
}

export interface PlaneMeshOptions {
  readonly width?: number;
  readonly depth?: number;
  /** XZ 两个方向相同的细分段数（正整数）；缺省 1。 */
  readonly segments?: number;
  /** X 方向细分段数；缺省取 `segments`。 */
  readonly segmentsX?: number;
  /** Z 方向细分段数；缺省取 `segments`。 */
  readonly segmentsZ?: number;
}

/**
 * XZ 平面网格（y = 0，法线 +Y，中心在原点，宽沿 X、深沿 Z）。
 * 默认 1×1、每方向 1 段（4 顶点 / 2 三角形）；CCW 正面朝 +Y。
 */
export function createPlaneMesh(options: PlaneMeshOptions = {}): MeshData {
  if (!isRecord(options)) {
    invalidArgument('createPlaneMesh options 必须是对象', '传入 { width?, depth?, segments?, segmentsX?, segmentsZ? }');
  }
  const raw = options as unknown as Readonly<Record<string, unknown>>;
  const width =
    raw['width'] === undefined
      ? 1
      : assertPositiveFinite(raw['width'], 'createPlaneMesh.width', 'width 必须是 > 0 有限数字');
  const depth =
    raw['depth'] === undefined
      ? 1
      : assertPositiveFinite(raw['depth'], 'createPlaneMesh.depth', 'depth 必须是 > 0 有限数字');
  const segmentHint = 'segments / segmentsX / segmentsZ 必须是正整数';
  const defaultSegments =
    raw['segments'] === undefined
      ? 1
      : assertPositiveInteger(raw['segments'], 'createPlaneMesh.segments', segmentHint);
  const segmentsX =
    raw['segmentsX'] === undefined
      ? defaultSegments
      : assertPositiveInteger(raw['segmentsX'], 'createPlaneMesh.segmentsX', segmentHint);
  const segmentsZ =
    raw['segmentsZ'] === undefined
      ? defaultSegments
      : assertPositiveInteger(raw['segmentsZ'], 'createPlaneMesh.segmentsZ', segmentHint);

  const columns = segmentsX + 1;
  const rows = segmentsZ + 1;
  const vertexCount = columns * rows;
  const triangleCount = segmentsX * segmentsZ * 2;
  if (vertexCount > 4_000_000) {
    invalidArgument(
      `createPlaneMesh 顶点数 ${vertexCount} 过大`,
      '降低 segmentsX / segmentsZ',
    );
  }
  const positions = new Float32Array(vertexCount * 3);
  const normals = new Float32Array(vertexCount * 3);
  const uvs = new Float32Array(vertexCount * 2);
  const indices =
    vertexCount <= 65536 ? new Uint16Array(triangleCount * 3) : new Uint32Array(triangleCount * 3);

  for (let j = 0; j < rows; j += 1) {
    const z = -depth / 2 + (depth * j) / segmentsZ;
    for (let i = 0; i < columns; i += 1) {
      const x = -width / 2 + (width * i) / segmentsX;
      const v = j * columns + i;
      positions[v * 3] = x;
      positions[v * 3 + 1] = 0;
      positions[v * 3 + 2] = z;
      normals[v * 3] = 0;
      normals[v * 3 + 1] = 1;
      normals[v * 3 + 2] = 0;
      uvs[v * 2] = i / segmentsX;
      uvs[v * 2 + 1] = j / segmentsZ;
    }
  }

  let cursor = 0;
  for (let j = 0; j < segmentsZ; j += 1) {
    for (let i = 0; i < segmentsX; i += 1) {
      const a = j * columns + i; // (x0, z0)
      const b = (j + 1) * columns + i; // (x0, z1)
      const c = (j + 1) * columns + (i + 1); // (x1, z1)
      const d = j * columns + (i + 1); // (x1, z0)
      // (b-a)×(c-a) = +Y，逆时针从 +Y 看为正面。
      indices[cursor + 0] = a;
      indices[cursor + 1] = b;
      indices[cursor + 2] = c;
      indices[cursor + 3] = a;
      indices[cursor + 4] = c;
      indices[cursor + 5] = d;
      cursor += 6;
    }
  }

  return createMeshData({ positions, normals, uvs, indices });
}

export interface QuadMeshOptions {
  readonly width?: number;
  readonly height?: number;
}

/** XY 平面四边形（中心在原点，法线 +Z，CCW 正面朝向 +Z）。默认 1×1。 */
export function createQuadMesh(options: QuadMeshOptions = {}): MeshData {
  if (!isRecord(options)) {
    invalidArgument('createQuadMesh options 必须是对象', '传入 { width?, height? }');
  }
  const raw = options as unknown as Readonly<Record<string, unknown>>;
  const width =
    raw['width'] === undefined
      ? 1
      : assertPositiveFinite(raw['width'], 'createQuadMesh.width', 'width 必须是 > 0 有限数字');
  const height =
    raw['height'] === undefined
      ? 1
      : assertPositiveFinite(raw['height'], 'createQuadMesh.height', 'height 必须是 > 0 有限数字');
  const hx = width / 2;
  const hy = height / 2;
  const positions = new Float32Array([
    -hx, -hy, 0,
    hx, -hy, 0,
    hx, hy, 0,
    -hx, hy, 0,
  ]);
  const normals = new Float32Array([
    0, 0, 1,
    0, 0, 1,
    0, 0, 1,
    0, 0, 1,
  ]);
  const uvs = new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]);
  const indices = new Uint16Array([0, 1, 2, 0, 2, 3]);
  return createMeshData({ positions, normals, uvs, indices });
}

// ── GPU 上传 ────────────────────────────────────────────────

export interface UploadMeshOptions {
  readonly label?: string;
  /**
   * 期望索引格式；缺省按 `indices` 的 TypedArray 自动判定（Uint16Array → uint16，
   * Uint32Array → uint32）。显式指定且与数组类型不一致时报 `INVALID_ARGUMENT`。
   */
  readonly indexFormat?: IndexFormat;
}

const DEVICE_HINT = '传入符合 GraphicsDevice 接口的设备实现实例';
const UPLOAD_OPTIONS_HINT =
  '传入 { label?, indexFormat? }；indexFormat 只能为 "uint16" 或 "uint32" 且必须与 indices 类型一致';
const MESH_DISPOSED_HINT =
  'MeshGpuResource 已 dispose；重新调用 uploadMesh(device, meshData) 上传网格，或检查资源生命周期顺序';

function assertDeviceShape(device: unknown): asserts device is GraphicsDevice {
  if (
    !isRecord(device) ||
    typeof device['createBuffer'] !== 'function' ||
    typeof device['writeBuffer'] !== 'function' ||
    typeof device['destroy'] !== 'function' ||
    !isRecord(device['limits'])
  ) {
    invalidArgument('uploadMesh 的 device 必须是 GraphicsDevice', DEVICE_HINT);
  }
}

/**
 * GPU 网格资源：拥有交错顶点缓冲（stride 32 字节）与索引缓冲。
 *
 * - 通过 `uploadMesh(device, meshData, options?)` 创建；构造失败会销毁已创建缓冲并重抛原错误；
 * - `dispose()` 幂等销毁自有缓冲；不拥有 device，也不拥有调用方 MeshData；
 * - dispose 后 `disposed === true`、`dispose()` 再次调用无副作用；渲染器遇到已 dispose 的
 *   网格会抛 `INVALID_STATE`；属性字段仍保留供诊断，但句柄已失效。
 */
export class MeshGpuResource {
  readonly vertexBuffer: BufferHandle;
  readonly indexBuffer: BufferHandle;
  readonly indexFormat: IndexFormat;
  readonly vertexCount: number;
  readonly triangleCount: number;
  readonly bounds: MeshBounds;
  readonly vertexBytes: number;
  readonly indexBytes: number;
  readonly totalBytes: number;
  readonly strideBytes: number = MESH_VERTEX_STRIDE_BYTES;
  readonly label: string;

  private readonly device: GraphicsDevice;
  private disposedFlag = false;

  constructor(device: GraphicsDevice, data: MeshDataInput, options: UploadMeshOptions = {}) {
    assertDeviceShape(device);
    if (!isRecord(options)) {
      invalidArgument('uploadMesh options 必须是对象', UPLOAD_OPTIONS_HINT);
    }
    const rawOptions = options as unknown as Readonly<Record<string, unknown>>;
    const rawLabel = rawOptions['label'];
    if (rawLabel !== undefined && typeof rawLabel !== 'string') {
      invalidArgument('uploadMesh.label 必须是字符串', UPLOAD_OPTIONS_HINT);
    }
    const label =
      rawLabel === undefined || rawLabel.trim().length === 0
        ? 'mesh'
        : assertNonEmptyString(rawLabel, 'uploadMesh.label', UPLOAD_OPTIONS_HINT);

    const mesh = createMeshData(data);
    const naturalFormat: IndexFormat =
      mesh.indices instanceof Uint16Array ? 'uint16' : 'uint32';
    const rawFormat = rawOptions['indexFormat'];
    if (rawFormat !== undefined) {
      if (rawFormat !== 'uint16' && rawFormat !== 'uint32') {
        invalidArgument(
          `uploadMesh.indexFormat 非法：${String(rawFormat)}`,
          UPLOAD_OPTIONS_HINT,
        );
      }
      if (rawFormat !== naturalFormat) {
        invalidArgument(
          `uploadMesh.indexFormat 与 indices 类型不一致：indexFormat=${rawFormat}，indices 实际为 ${naturalFormat}`,
          '缺省按 TypedArray 类型自动判定；如需指定 indexFormat，请传入对应类型的 Uint16Array / Uint32Array',
        );
      }
    }
    const indexFormat = naturalFormat;

    const vertexBytes = mesh.vertexCount * MESH_VERTEX_STRIDE_BYTES;
    const indexBytes = mesh.indices.byteLength;
    if (
      !Number.isSafeInteger(vertexBytes) ||
      !Number.isSafeInteger(indexBytes) ||
      vertexBytes <= 0 ||
      indexBytes <= 0
    ) {
      invalidArgument(
        `Mesh 缓冲大小非法（vertexBytes=${String(vertexBytes)}, indexBytes=${String(indexBytes)}）`,
        UPLOAD_OPTIONS_HINT,
      );
    }
    if (
      vertexBytes > device.limits.maxBufferSize ||
      indexBytes > device.limits.maxBufferSize
    ) {
      invalidArgument(
        `Mesh 缓冲大小超过设备 maxBufferSize=${device.limits.maxBufferSize}（vertex ${vertexBytes} 字节 / index ${indexBytes} 字节）`,
        '拆分网格或使用 maxBufferSize 更大的设备',
      );
    }

    // 交错顶点数据：pos3 + normal3 + uv2 = 8 floats / 32 bytes。
    const interleaved = new Float32Array(mesh.vertexCount * MESH_VERTEX_FLOATS);
    for (let v = 0; v < mesh.vertexCount; v += 1) {
      const base = v * MESH_VERTEX_FLOATS;
      interleaved[base + 0] = mesh.positions[v * 3]!;
      interleaved[base + 1] = mesh.positions[v * 3 + 1]!;
      interleaved[base + 2] = mesh.positions[v * 3 + 2]!;
      interleaved[base + 3] = mesh.normals[v * 3]!;
      interleaved[base + 4] = mesh.normals[v * 3 + 1]!;
      interleaved[base + 5] = mesh.normals[v * 3 + 2]!;
      if (mesh.uvs === undefined) {
        interleaved[base + 6] = 0;
        interleaved[base + 7] = 0;
      } else {
        interleaved[base + 6] = mesh.uvs[v * 2]!;
        interleaved[base + 7] = mesh.uvs[v * 2 + 1]!;
      }
    }

    const created: BufferHandle[] = [];
    let vertexBuffer: BufferHandle;
    let indexBuffer: BufferHandle;
    try {
      vertexBuffer = device.createBuffer({
        label: `${label}:vertices`,
        size: vertexBytes,
        usage: ['vertex'],
      });
      created.push(vertexBuffer);
      indexBuffer = device.createBuffer({
        label: `${label}:indices`,
        size: indexBytes,
        usage: ['index'],
      });
      created.push(indexBuffer);
      device.writeBuffer(vertexBuffer, interleaved);
      device.writeBuffer(indexBuffer, mesh.indices);
    } catch (error) {
      // 构造失败：逆序销毁已创建缓冲，不泄漏；保留原始错误。
      for (let i = created.length - 1; i >= 0; i -= 1) {
        try {
          device.destroy(created[i]!);
        } catch {
          // 清理失败不覆盖原始错误。
        }
      }
      this.disposedFlag = true;
      throw error;
    }

    this.device = device;
    this.label = label;
    this.vertexBuffer = vertexBuffer;
    this.indexBuffer = indexBuffer;
    this.indexFormat = indexFormat;
    this.vertexCount = mesh.vertexCount;
    this.triangleCount = mesh.triangleCount;
    this.bounds = mesh.bounds;
    this.vertexBytes = vertexBytes;
    this.indexBytes = indexBytes;
    this.totalBytes = vertexBytes + indexBytes;
  }

  get disposed(): boolean {
    return this.disposedFlag;
  }

  /**
   * 幂等销毁自有顶点 / 索引缓冲（不销毁设备）。
   * 两个缓冲都会尝试销毁；若任一 `device.destroy` 抛错，在全部尝试后重抛第一个错误。
   */
  dispose(): void {
    if (this.disposedFlag) return;
    this.disposedFlag = true;
    let firstError: unknown;
    let hasError = false;
    for (const handle of [this.vertexBuffer, this.indexBuffer]) {
      try {
        this.device.destroy(handle);
      } catch (error) {
        if (!hasError) {
          firstError = error;
          hasError = true;
        }
      }
    }
    if (hasError) {
      throw firstError;
    }
  }

  /** 断言资源仍存活；供渲染器使用。 */
  assertUsable(): void {
    if (this.disposedFlag) {
      throw new EngineError('INVALID_STATE', `MeshGpuResource "${this.label}" 已 dispose`, {
        hint: MESH_DISPOSED_HINT,
        details: { label: this.label },
      });
    }
  }

  /**
   * 断言 Mesh 归属的 device 与渲染 / 使用的 device 是同一实例。
   * 句柄是 device 本地资源，跨 device 使用在真实后端会读到无效对象。
   */
  assertDevice(device: GraphicsDevice): void {
    if (this.device !== device) {
      invalidArgument(
        `MeshGpuResource "${this.label}" 属于另一个 GraphicsDevice，不能跨 device 使用`,
        '用同一个 device 调用 uploadMesh 与 MeshLitRenderer；不同 device 必须分别上传网格',
      );
    }
  }
}

/**
 * 上传 MeshData 到 GPU，返回显式管理的 `MeshGpuResource`。
 * 构造 / 写入失败会清理已创建缓冲并重抛原错误。
 */
export function uploadMesh(
  device: GraphicsDevice,
  data: MeshDataInput,
  options: UploadMeshOptions = {},
): MeshGpuResource {
  return new MeshGpuResource(device, data, options);
}
