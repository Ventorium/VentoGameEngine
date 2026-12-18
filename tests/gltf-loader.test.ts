/**
 * 最小 glTF 2.0 / GLB 加载器测试（纯 CPU，无网络 / 文件系统）：
 * `.gltf` JSON（data URI / options.buffers 注入）、`.glb`（BIN chunk）、accessor 交错 /
 * byteStride / 索引类型 / 非索引、节点层次 TRS 与 matrix、场景选择与实例、材质
 * baseColorFactor，以及错误矩阵（INVALID_ARGUMENT / CAPABILITY_UNAVAILABLE + path/hint）。
 */

import { describe, expect, test } from 'bun:test';

import { EngineError } from '../packages/core/src/index';
import {
  loadGltf,
  parseGlb,
  parseGltf,
  parseGltfJson,
  type GltfAsset,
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

function f32(...values: number[]): Uint8Array {
  const buffer = new ArrayBuffer(values.length * 4);
  const view = new DataView(buffer);
  values.forEach((value, index) => view.setFloat32(index * 4, value, true));
  return new Uint8Array(buffer);
}

function u16(...values: number[]): Uint8Array {
  const buffer = new ArrayBuffer(values.length * 2);
  const view = new DataView(buffer);
  values.forEach((value, index) => view.setUint16(index * 2, value, true));
  return new Uint8Array(buffer);
}

function u32(...values: number[]): Uint8Array {
  const buffer = new ArrayBuffer(values.length * 4);
  const view = new DataView(buffer);
  values.forEach((value, index) => view.setUint32(index * 4, value, true));
  return new Uint8Array(buffer);
}

function u8(...values: number[]): Uint8Array {
  return new Uint8Array(values);
}

function concatBytes(parts: readonly Uint8Array[]): { readonly bytes: Uint8Array; readonly offsets: readonly number[] } {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const bytes = new Uint8Array(total);
  const offsets: number[] = [];
  let cursor = 0;
  for (const part of parts) {
    offsets.push(cursor);
    bytes.set(part, cursor);
    cursor += part.byteLength;
  }
  return { bytes, offsets };
}

function padTo4(bytes: Uint8Array, fill: number): Uint8Array {
  const padding = (4 - (bytes.byteLength % 4)) % 4;
  if (padding === 0) return bytes;
  const out = new Uint8Array(bytes.byteLength + padding);
  out.set(bytes);
  out.fill(fill, bytes.byteLength);
  return out;
}

function dataUri(bytes: Uint8Array): string {
  return `data:application/octet-stream;base64,${Buffer.from(bytes).toString('base64')}`;
}

function buildGlb(json: unknown, bin: Uint8Array | null = null): Uint8Array {
  const jsonBytes = padTo4(new Uint8Array(Buffer.from(JSON.stringify(json), 'utf8')), 0x20);
  const binBytes = bin === null ? null : padTo4(bin, 0);
  const total = 12 + 8 + jsonBytes.byteLength + (binBytes === null ? 0 : 8 + binBytes.byteLength);
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, total, true);
  let offset = 12;
  view.setUint32(offset, jsonBytes.byteLength, true);
  view.setUint32(offset + 4, 0x4e4f534a, true);
  out.set(jsonBytes, offset + 8);
  offset += 8 + jsonBytes.byteLength;
  if (binBytes !== null) {
    view.setUint32(offset, binBytes.byteLength, true);
    view.setUint32(offset + 4, 0x004e4942, true);
    out.set(binBytes, offset + 8);
  }
  return out;
}

const TRIANGLE_POSITIONS = f32(0, 0, 0, 1, 0, 0, 0, 1, 0);
const TRIANGLE_INDICES_U16 = u16(0, 1, 2);
const TRIANGLE_INDICES_U32 = u32(0, 1, 2);
const TRIANGLE_INDICES_U8 = u8(0, 1, 2);

function triangleBufferParts(): { readonly bytes: Uint8Array; readonly positionsOffset: number; readonly indicesOffset: number } {
  const { bytes, offsets } = concatBytes([TRIANGLE_POSITIONS, TRIANGLE_INDICES_U16]);
  return { bytes, positionsOffset: offsets[0]!, indicesOffset: offsets[1]! };
}

function triangleDoc(uri?: string): Record<string, unknown> {
  const { bytes, positionsOffset, indicesOffset } = triangleBufferParts();
  const buffer: Record<string, unknown> = { byteLength: bytes.byteLength };
  if (uri !== undefined) {
    buffer['uri'] = uri === 'data' ? dataUri(bytes) : uri;
  }
  return {
    asset: { version: '2.0', generator: 'test-suite' },
    buffers: [buffer],
    bufferViews: [
      { buffer: 0, byteOffset: positionsOffset, byteLength: TRIANGLE_POSITIONS.byteLength },
      { buffer: 0, byteOffset: indicesOffset, byteLength: TRIANGLE_INDICES_U16.byteLength },
    ],
    accessors: [
      { bufferView: 0, byteOffset: 0, componentType: 5126, count: 3, type: 'VEC3' },
      { bufferView: 1, byteOffset: 0, componentType: 5123, count: 3, type: 'SCALAR' },
    ],
    materials: [
      {
        name: 'red',
        pbrMetallicRoughness: { baseColorFactor: [0.8, 0.2, 0.1, 1], metallicFactor: 0.5, roughnessFactor: 0.8 },
      },
      { name: 'default' },
    ],
    meshes: [
      {
        name: 'triangle',
        primitives: [{ attributes: { POSITION: 0 }, indices: 1, material: 0 }],
      },
    ],
    nodes: [{ name: 'tri', mesh: 0, translation: [1, 2, 3] }],
    scenes: [{ nodes: [0] }],
    scene: 0,
  };
}

function expectBufferCapacity(asset: GltfAsset): void {
  expect(asset.version).toBe('2.0');
}

describe('glTF JSON 基础加载', () => {
  test('空文档（仅 asset.version 2.0）：空节点 / 网格 / 实例 / 材质，sceneIndex null', () => {
    const asset = parseGltfJson({ asset: { version: '2.0' } });
    expect(asset).toEqual({
      version: '2.0',
      sceneIndex: null,
      nodes: [],
      meshes: [],
      instances: [],
      materials: [],
    });
  });

  test('外部 URI + options.buffers：位置 / 索引 / 计算法线 / bounds / 材质 / TRS 实例', () => {
    const { bytes } = triangleBufferParts();
    const doc = triangleDoc('geometry.bin');
    // 未注入外部 buffer：明确 CAPABILITY_UNAVAILABLE，不静默失败
    const missing = expectEngineError(() => parseGltfJson(doc), 'CAPABILITY_UNAVAILABLE');
    expect(missing.details?.path).toBe('buffers[0].uri');
    expect(missing.hint).toContain('options.buffers');

    const asset = parseGltfJson(doc, { buffers: { 'geometry.bin': bytes } });
    expectBufferCapacity(asset);
    expect(asset.generator).toBe('test-suite');
    expect(asset.sceneIndex).toBe(0);
    expect(asset.materials).toEqual([
      { name: 'red', baseColorFactor: [0.8, 0.2, 0.1, 1] },
      { name: 'default', baseColorFactor: [1, 1, 1, 1] },
    ]);
    expect(asset.meshes).toHaveLength(1);
    expect(asset.meshes[0]!.name).toBe('triangle');
    expect(asset.meshes[0]!.primitives).toHaveLength(1);
    const primitive = asset.meshes[0]!.primitives[0]!;
    expect(primitive.mode).toBe(4);
    expect(primitive.materialIndex).toBe(0);
    const mesh = primitive.mesh;
    expect(Array.from(mesh.positions)).toEqual([0, 0, 0, 1, 0, 0, 0, 1, 0]);
    expect(Array.from(mesh.normals)).toEqual([0, 0, 1, 0, 0, 1, 0, 0, 1]);
    expect(mesh.uvs).toBeUndefined();
    expect(mesh.indices).toBeInstanceOf(Uint16Array);
    expect(Array.from(mesh.indices)).toEqual([0, 1, 2]);
    expect(mesh.bounds).toEqual({ min: [0, 0, 0], max: [1, 1, 0] });
    expect(mesh.vertexCount).toBe(3);
    expect(mesh.triangleCount).toBe(1);

    expect(asset.nodes).toHaveLength(1);
    const node = asset.nodes[0]!;
    expect(node.index).toBe(0);
    expect(node.name).toBe('tri');
    expect(node.parentIndex).toBeNull();
    expect(node.children).toEqual([]);
    expect(node.meshIndex).toBe(0);
    expect(Array.from(node.localMatrix.slice(12, 15))).toEqual([1, 2, 3]);
    expect(Array.from(node.worldMatrix)).toEqual(Array.from(node.localMatrix));

    expect(asset.instances).toHaveLength(1);
    const instance = asset.instances[0]!;
    expect(instance.nodeIndex).toBe(0);
    expect(instance.name).toBe('tri');
    expect(instance.meshIndex).toBe(0);
    expect(instance.primitiveIndex).toBe(0);
    expect(instance.materialIndex).toBe(0);
    expect(Array.from(instance.worldMatrix.slice(12, 15))).toEqual([1, 2, 3]);
    expect(Array.from(instance.normalMatrix)).toEqual([
      1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1,
    ]);

    // options.buffers 支持 ArrayBuffer / 任意 ArrayBufferView（带 byteOffset）
    const view = new DataView(bytes.buffer.slice(0));
    const assetFromView = parseGltfJson(doc, { buffers: { 'geometry.bin': view } });
    expect(assetFromView.instances).toHaveLength(1);
    // 输入不可变 + 确定性
    expect(doc).toEqual(triangleDoc('geometry.bin'));
    const asset2 = parseGltfJson(doc, { buffers: { 'geometry.bin': bytes } });
    expect(asset2).toEqual(asset);
  });

  test('base64 data URI buffer 与 loadGltf 输入类型 / 别名', () => {
    const doc = triangleDoc('data');
    const asset = parseGltfJson(JSON.stringify(doc));
    expect(asset.meshes[0]!.primitives[0]!.mesh.triangleCount).toBe(1);
    const viaLoadString = loadGltf(JSON.stringify(doc));
    expect(viaLoadString).toEqual(asset);
    const jsonBytes = new Uint8Array(Buffer.from(JSON.stringify(doc), 'utf8'));
    const viaLoadBytes = loadGltf(jsonBytes);
    expect(viaLoadBytes).toEqual(asset);
    const viaParseGltf = parseGltf(JSON.stringify(doc));
    expect(viaParseGltf).toEqual(asset);
  });
});

describe('accessor / bufferView / 索引类型与交错布局', () => {
  test('Uint8 / Uint16 / Uint32 索引与非索引网格（自动生成索引、非 3 倍数报错）', () => {
    for (const [indexBytes, componentType, expectedCtor] of [
      [TRIANGLE_INDICES_U8, 5121, Uint16Array],
      [TRIANGLE_INDICES_U16, 5123, Uint16Array],
      [TRIANGLE_INDICES_U32, 5125, Uint32Array],
    ] as const) {
      const { bytes, offsets } = concatBytes([TRIANGLE_POSITIONS, indexBytes]);
      const doc = {
        asset: { version: '2.0' },
        buffers: [{ byteLength: bytes.byteLength, uri: dataUri(bytes) }],
        bufferViews: [
          { buffer: 0, byteOffset: 0, byteLength: TRIANGLE_POSITIONS.byteLength },
          { buffer: 0, byteOffset: offsets[1]!, byteLength: indexBytes.byteLength },
        ],
        accessors: [
          { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3' },
          { bufferView: 1, componentType, count: 3, type: 'SCALAR' },
        ],
        meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
      };
      const asset = parseGltfJson(doc);
      const mesh = asset.meshes[0]!.primitives[0]!.mesh;
      expect(mesh.indices).toBeInstanceOf(expectedCtor);
      expect(Array.from(mesh.indices)).toEqual([0, 1, 2]);
      expect(asset.meshes[0]!.primitives[0]!.materialIndex).toBeNull();
    }

    // 非索引：3 个顶点自动生成 [0,1,2]（Uint16）
    const nonIndexed = parseGltfJson({
      asset: { version: '2.0' },
      buffers: [{ byteLength: 36, uri: dataUri(TRIANGLE_POSITIONS) }],
      bufferViews: [{ buffer: 0, byteLength: 36 }],
      accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3' }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    });
    const nonIndexedMesh = nonIndexed.meshes[0]!.primitives[0]!.mesh;
    expect(nonIndexedMesh.indices).toBeInstanceOf(Uint16Array);
    expect(Array.from(nonIndexedMesh.indices)).toEqual([0, 1, 2]);

    // 非索引 4 个顶点：不是 3 的倍数 → INVALID_ARGUMENT
    const four = concatBytes([TRIANGLE_POSITIONS, f32(1, 1, 0)]).bytes;
    expectEngineError(
      () =>
        parseGltfJson({
          asset: { version: '2.0' },
          buffers: [{ byteLength: four.byteLength, uri: dataUri(four) }],
          bufferViews: [{ buffer: 0, byteLength: four.byteLength }],
          accessors: [{ bufferView: 0, componentType: 5126, count: 4, type: 'VEC3' }],
          meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
        }),
      'INVALID_ARGUMENT',
    );
  });

  test('交错顶点（byteStride 32）：POSITION / NORMAL / TEXCOORD_0 偏移读取 + GLB BIN chunk', () => {
    // 顶点 0 (0,0,0) n(0,0,1) uv(0,0)；顶点 1 (2,0,0) n(1,0,0) uv(1,0)；顶点 2 (0,2,0) n(0,1,0) uv(0,1)
    const interleaved = f32(
      0, 0, 0, 0, 0, 1, 0, 0,
      2, 0, 0, 1, 0, 0, 1, 0,
      0, 2, 0, 0, 1, 0, 0, 1,
    );
    const { bytes, offsets } = concatBytes([interleaved, TRIANGLE_INDICES_U16]);
    const doc = {
      asset: { version: '2.0' },
      buffers: [{ byteLength: bytes.byteLength }],
      bufferViews: [
        { buffer: 0, byteOffset: 0, byteLength: interleaved.byteLength, byteStride: 32 },
        { buffer: 0, byteOffset: offsets[1]!, byteLength: 6 },
      ],
      accessors: [
        { bufferView: 0, byteOffset: 0, componentType: 5126, count: 3, type: 'VEC3' },
        { bufferView: 0, byteOffset: 12, componentType: 5126, count: 3, type: 'VEC3' },
        { bufferView: 0, byteOffset: 24, componentType: 5126, count: 3, type: 'VEC2' },
        { bufferView: 1, componentType: 5123, count: 3, type: 'SCALAR' },
      ],
      meshes: [
        {
          primitives: [
            { attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2 }, indices: 3 },
          ],
        },
      ],
      nodes: [{ mesh: 0 }],
    };
    const glb = buildGlb(doc, padTo4(bytes, 0));
    const assetFromGlb = parseGlb(glb);
    const assetFromLoad = loadGltf(glb);
    expect(assetFromLoad).toEqual(assetFromGlb);
    const primitive = assetFromGlb.meshes[0]!.primitives[0]!;
    const mesh = primitive.mesh;
    expect(Array.from(mesh.positions)).toEqual([0, 0, 0, 2, 0, 0, 0, 2, 0]);
    expect(Array.from(mesh.normals)).toEqual([0, 0, 1, 1, 0, 0, 0, 1, 0]);
    expect(Array.from(mesh.uvs!)).toEqual([0, 0, 1, 0, 0, 1]);
    expect(Array.from(mesh.indices)).toEqual([0, 1, 2]);
    expect(assetFromGlb.instances).toHaveLength(1);
    // 输入字节不被修改
    const glbCopy = new Uint8Array(glb);
    parseGlb(glb);
    expect(glb).toEqual(glbCopy);
  });

  test('accessor / bufferView / buffer 越界、对齐、sparse、类型与 normalized 错误', () => {
    const base = (): Record<string, unknown> => JSON.parse(JSON.stringify(triangleDoc('data'))) as Record<string, unknown>;
    const checkInvalid = (mutate: (doc: Record<string, unknown>, bytes: Uint8Array) => void, expectedPath?: string): void => {
      const doc = base();
      const { bytes } = triangleBufferParts();
      mutate(doc, bytes);
      const error = expectEngineError(() => parseGltfJson(doc), 'INVALID_ARGUMENT');
      if (expectedPath !== undefined) {
        expect(error.details?.path).toBe(expectedPath);
      }
    };

    // bufferView 越界 buffer
    checkInvalid((doc) => {
      (doc['bufferViews'] as { byteOffset: number; byteLength: number }[])[0]!.byteLength = 999;
    }, 'bufferViews[0]');
    // bufferView 引用越界 buffer
    checkInvalid((doc) => {
      (doc['bufferViews'] as { buffer: number }[])[0]!.buffer = 3;
    }, 'bufferViews[0].buffer');
    // buffer byteLength 超过实际数据
    checkInvalid((doc) => {
      (doc['buffers'] as { byteLength: number }[])[0]!.byteLength = 9999;
    }, 'buffers[0].byteLength');
    // accessor 引用越界 bufferView
    checkInvalid((doc) => {
      (doc['accessors'] as { bufferView: number }[])[0]!.bufferView = 9;
    }, 'accessors[0].bufferView');
    // accessor 读取超出 bufferView
    checkInvalid((doc) => {
      (doc['accessors'] as { count: number }[])[0]!.count = 100;
    }, 'accessors[0]');
    // accessor type 不匹配
    checkInvalid((doc) => {
      (doc['accessors'] as { type: string }[])[0]!.type = 'VEC2';
    }, 'accessors[0].type');
    // accessor componentType 不支持（POSITION 用 uint16）
    {
      const doc = base();
      (doc['accessors'] as { componentType: number }[])[0]!.componentType = 5123;
      const error = expectEngineError(() => parseGltfJson(doc), 'CAPABILITY_UNAVAILABLE');
      expect(error.details?.path).toBe('accessors[0].componentType');
    }
    // 未知 componentType
    checkInvalid((doc) => {
      (doc['accessors'] as { componentType: number }[])[0]!.componentType = 9999;
    }, 'accessors[0].componentType');
    // normalized=true
    {
      const doc = base();
      (doc['accessors'] as { normalized: boolean }[])[0]!.normalized = true;
      const error = expectEngineError(() => parseGltfJson(doc), 'CAPABILITY_UNAVAILABLE');
      expect(error.details?.path).toBe('accessors[0].normalized');
    }
    // normalized 非 boolean
    checkInvalid((doc) => {
      (doc['accessors'] as Record<string, unknown>[])[0]!['normalized'] = 'yes';
    }, 'accessors[0].normalized');
    // sparse
    {
      const doc = base();
      (doc['accessors'] as Record<string, unknown>[])[0]!['sparse'] = { count: 1 };
      const error = expectEngineError(() => parseGltfJson(doc), 'CAPABILITY_UNAVAILABLE');
      expect(error.details?.path).toBe('accessors[0].sparse');
    }
    // byteStride 未 4 字节对齐
    checkInvalid((doc) => {
      (doc['bufferViews'] as Record<string, unknown>[])[0]!['byteStride'] = 6;
    }, 'bufferViews[0].byteStride');
    // byteStride 小于元素大小（POSITION 12 字节，stride 8）
    checkInvalid((doc) => {
      (doc['bufferViews'] as Record<string, unknown>[])[0]!['byteStride'] = 8;
    }, 'accessors[0]');
    // bufferView.byteOffset 未按 componentType 对齐（float 4 字节，偏移 2）
    checkInvalid((doc) => {
      (doc['bufferViews'] as Record<string, unknown>[])[0]!['byteOffset'] = 2;
      (doc['buffers'] as Record<string, unknown>[])[0]!['uri'] = dataUri(
        new Uint8Array((doc['buffers'] as { byteLength: number }[])[0]!.byteLength),
      );
    }, 'accessors[0].byteOffset');
    // bytes 含非有限 float
    {
      const badPositions = new Uint8Array(36);
      const view = new DataView(badPositions.buffer);
      view.setFloat32(0, Number.NaN, true);
      const { bytes, offsets } = concatBytes([badPositions, TRIANGLE_INDICES_U16]);
      const doc = base();
      (doc['buffers'] as Record<string, unknown>[])[0] = {
        byteLength: bytes.byteLength,
        uri: dataUri(bytes),
      };
      (doc['bufferViews'] as Record<string, unknown>[])[0]!['byteOffset'] = 0;
      (doc['bufferViews'] as Record<string, unknown>[])[1]!['byteOffset'] = offsets[1]!;
      expectEngineError(() => parseGltfJson(doc), 'INVALID_ARGUMENT');
    }
    // 索引越界
    {
      const badIndices = u16(0, 1, 5);
      const { bytes, offsets } = concatBytes([TRIANGLE_POSITIONS, badIndices]);
      const doc = base();
      (doc['buffers'] as Record<string, unknown>[])[0] = {
        byteLength: bytes.byteLength,
        uri: dataUri(bytes),
      };
      (doc['bufferViews'] as Record<string, unknown>[])[1]!['byteOffset'] = offsets[1]!;
      const error = expectEngineError(() => parseGltfJson(doc), 'INVALID_ARGUMENT');
      expect(error.details?.path).toBe('meshes[0].primitives[0].indices');
    }
    // 索引数量不是 3 的倍数
    checkInvalid((doc) => {
      (doc['accessors'] as { count: number }[])[1]!.count = 2;
    }, 'meshes[0].primitives[0].indices');
    // 索引 bufferView 不得声明 byteStride（glTF 2.0）
    checkInvalid((doc) => {
      (doc['bufferViews'] as Record<string, unknown>[])[1]!['byteStride'] = 4;
    }, 'meshes[0].primitives[0].indices');

    // data URI 非法 base64
    {
      const doc = base();
      (doc['buffers'] as Record<string, unknown>[])[0]!['uri'] = 'data:application/octet-stream;base64,!!!!';
      expectEngineError(() => parseGltfJson(doc), 'INVALID_ARGUMENT');
      (doc['buffers'] as Record<string, unknown>[])[0]!['uri'] = 'data:application/octet-stream,abc';
      expectEngineError(() => parseGltfJson(doc), 'CAPABILITY_UNAVAILABLE');
    }
  });

  test('缺失 attributes.POSITION、NORMAL / TEXCOORD 数量不一致、未知属性、skin 属性', () => {
    const doc = triangleDoc('data');
    const clone = (): Record<string, unknown> => JSON.parse(JSON.stringify(doc)) as Record<string, unknown>;
    {
      const d = clone();
      (d['meshes'] as { primitives: { attributes: Record<string, unknown> }[] }[])[0]!.primitives[0]!.attributes = {};
      expectEngineError(() => parseGltfJson(d), 'INVALID_ARGUMENT');
    }
    {
      const d = clone();
      (d['meshes'] as { primitives: { attributes: Record<string, unknown> }[] }[])[0]!.primitives[0]!.attributes['JOINTS_0'] = 0;
      const error = expectEngineError(() => parseGltfJson(d), 'CAPABILITY_UNAVAILABLE');
      expect(error.details?.path).toBe('meshes[0].primitives[0].attributes.JOINTS_0');
    }
    {
      const d = clone();
      (d['meshes'] as { primitives: { attributes: Record<string, unknown> }[] }[])[0]!.primitives[0]!.attributes['COLOR_0'] = 0;
      const error = expectEngineError(() => parseGltfJson(d), 'CAPABILITY_UNAVAILABLE');
      expect(error.details?.path).toBe('meshes[0].primitives[0].attributes.COLOR_0');
    }
    {
      const d = clone();
      // NORMAL 使用错误的 count（2 而不是 3）
      (d['accessors'] as Record<string, unknown>[]).push({
        bufferView: 0,
        byteOffset: 0,
        componentType: 5126,
        count: 2,
        type: 'VEC3',
      });
      (d['meshes'] as { primitives: { attributes: Record<string, unknown> }[] }[])[0]!.primitives[0]!.attributes['NORMAL'] = 2;
      const error = expectEngineError(() => parseGltfJson(d), 'INVALID_ARGUMENT');
      expect(error.details?.path).toBe('accessors[2].count');
    }
    {
      const d = clone();
      (d['accessors'] as Record<string, unknown>[]).push({
        bufferView: 0,
        byteOffset: 0,
        componentType: 5126,
        count: 3,
        type: 'VEC3',
      });
      (d['meshes'] as { primitives: { attributes: Record<string, unknown> }[] }[])[0]!.primitives[0]!.attributes['TEXCOORD_0'] = 2;
      // TEXCOORD_0 必须是 VEC2，传入 VEC3 → INVALID_ARGUMENT
      const error = expectEngineError(() => parseGltfJson(d), 'INVALID_ARGUMENT');
      expect(error.details?.path).toBe('accessors[2].type');
    }
  });
  test('省略 bufferView 的 accessor 按 glTF 2.0 零初始化（POSITION / NORMAL / indices）', () => {
    const asset = parseGltfJson({
      asset: { version: '2.0' },
      accessors: [
        { componentType: 5126, count: 3, type: 'VEC3' },
        { componentType: 5126, count: 3, type: 'VEC3' },
        { componentType: 5123, count: 3, type: 'SCALAR' },
      ],
      meshes: [{ primitives: [{ attributes: { POSITION: 0, NORMAL: 1 }, indices: 2 }] }],
    });
    const mesh = asset.meshes[0]!.primitives[0]!.mesh;
    expect(Array.from(mesh.positions)).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 0]);
    expect(Array.from(mesh.normals)).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 0]);
    expect(Array.from(mesh.indices)).toEqual([0, 0, 0]);
    expect(mesh.bounds).toEqual({ min: [0, 0, 0], max: [0, 0, 0] });

    // glTF 2.0：省略 bufferView 时 byteOffset 必须为 0。
    const error = expectEngineError(
      () =>
        parseGltfJson({
          asset: { version: '2.0' },
          accessors: [
            { componentType: 5126, count: 3, type: 'VEC3', byteOffset: 4 },
          ],
          meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
        }),
      'INVALID_ARGUMENT',
    );
    expect(error.details?.path).toBe('accessors[0].byteOffset');
  });
});

describe('节点层次、TRS / matrix、场景选择与多 primitive 实例', () => {
  // 四元数：绕 Y 90°（glTF [x,y,z,w]）
  const qY90 = [0, Math.sin(Math.PI / 4), 0, Math.cos(Math.PI / 4)];
  function hierarchyDoc(sceneIndex?: number): Record<string, unknown> {
    const doc = triangleDoc('data') as Record<string, unknown>;
    const mesh0 = {
      name: 'mesh0',
      primitives: [
        { attributes: { POSITION: 0 }, indices: 1, material: 0 },
        { attributes: { POSITION: 0 }, material: 1 },
      ],
    };
    doc['meshes'] = [mesh0];
    doc['nodes'] = [
      {
        name: 'root',
        mesh: 0,
        translation: [10, 0, 0],
        rotation: qY90,
        scale: [2, 2, 2],
        children: [1, 2],
      },
      { name: 'childA', mesh: 0, translation: [0, 1, 0] },
      {
        name: 'childB',
        translation: [0, 0, 5],
        matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 7, 8, 9, 1],
        children: [3],
      },
      { name: 'leaf', mesh: 0 },
      { name: 'otherRoot', mesh: 0, translation: [-1, -1, -1] },
    ];
    // childB 同时声明 translation 和 matrix → 重置为纯 matrix（上面故意放错了，这里修正）
    const childB = (doc['nodes'] as Record<string, unknown>[])[2]!;
    delete childB['translation'];
    doc['scenes'] = [{ name: 'sceneA', nodes: [0] }, { name: 'sceneB', nodes: [4] }];
    if (sceneIndex !== undefined) doc['scene'] = sceneIndex;
    else delete doc['scene'];
    return doc;
  }

  test('TRS / matrix 世界矩阵合成、共享 mesh 多 primitive 实例、默认 scene 0', () => {
    const asset = parseGltfJson(hierarchyDoc());
    expect(asset.sceneIndex).toBe(0);
    expect(asset.nodes.map((node) => [node.index, node.name, node.parentIndex, node.children])).toEqual([
      [0, 'root', null, [1, 2]],
      [1, 'childA', 0, []],
      [2, 'childB', 0, [3]],
      [3, 'leaf', 2, []],
      [4, 'otherRoot', null, []],
    ]);
    // root local = T(10,0,0) * Ry(90) * S(2)
    const root = asset.nodes[0]!;
    expect(root.localMatrix[12]).toBeCloseTo(10, 5);
    expect(root.localMatrix[0]).toBeCloseTo(0, 5); // Ry(90) 对角为 0
    expect(root.localMatrix[2]).toBeCloseTo(-2, 5); // -sin(90)*2
    expect(root.localMatrix[8]).toBeCloseTo(2, 5);
    // childA world = root * T(0,1,0)
    const childA = asset.nodes[1]!;
    expect(childA.localMatrix[12]).toBeCloseTo(0, 5);
    expect(childA.localMatrix[13]).toBeCloseTo(1, 5);
    expect(childA.worldMatrix[12]).toBeCloseTo(10, 5);
    expect(childA.worldMatrix[13]).toBeCloseTo(2, 5);
    // childB 使用 matrix（列主序，平移 7,8,9）
    const childB = asset.nodes[2]!;
    expect(Array.from(childB.localMatrix.slice(12, 15))).toEqual([7, 8, 9]);
    // leaf world = root * childB.matrix
    const leaf = asset.nodes[3]!;
    // root * childB：R*S 作用于 (7,8,9) = (18,16,-14)，再平移 (10,0,0) → (28,16,-14)
    expect(leaf.worldMatrix[12]).toBeCloseTo(28, 5);
    expect(leaf.worldMatrix[13]).toBeCloseTo(16, 5);
    expect(leaf.worldMatrix[14]).toBeCloseTo(-14, 5);

    // scene 0：root(2 primitives) + childA(2) + childB(0) + leaf(2) = 6 条实例（前序遍历）
    expect(asset.instances.map((inst) => [inst.nodeIndex, inst.primitiveIndex])).toEqual([
      [0, 0],
      [0, 1],
      [1, 0],
      [1, 1],
      [3, 0],
      [3, 1],
    ]);
    // 每个 primitive 的 materialIndex 正确；共享 mesh 的实例共享同一网格数据
    expect(asset.instances.map((inst) => inst.materialIndex)).toEqual([0, 1, 0, 1, 0, 1]);
    expect(asset.instances[0]!.worldMatrix).toEqual(asset.nodes[0]!.worldMatrix);
    expect(asset.instances[0]!.normalMatrix).toEqual(asset.instances[2]!.normalMatrix);
    // 非均匀缩放下的 normalMatrix 正确性在最简场景另测（此处为均匀缩放）
    expect(asset.meshes[0]!.primitives[0]!.mesh.triangleCount).toBe(1);
    expect(asset.meshes[0]!.primitives[1]!.mesh.indices).toBeInstanceOf(Uint16Array);
    expect(asset.meshes[0]!.primitives[1]!.mesh.triangleCount).toBe(1);
  });

  test('scene 选择：显式 scene 1 / 无 scene 字段默认 0 / 无 scenes 取全部根节点', () => {
    const sceneB = parseGltfJson(hierarchyDoc(1));
    expect(sceneB.sceneIndex).toBe(1);
    expect(sceneB.instances.map((inst) => inst.nodeIndex)).toEqual([4, 4]);

    const noScenes = hierarchyDoc();
    delete noScenes['scenes'];
    delete noScenes['scene'];
    const allRoots = parseGltfJson(noScenes);
    expect(allRoots.sceneIndex).toBeNull();
    expect(allRoots.instances.map((inst) => [inst.nodeIndex, inst.primitiveIndex])).toEqual([
      [0, 0],
      [0, 1],
      [1, 0],
      [1, 1],
      [3, 0],
      [3, 1],
      [4, 0],
      [4, 1],
    ]);
  });

  test('节点非均匀缩放法线矩阵：旋转 + 缩放时 normalMatrix 为左上 3x3 逆转置', () => {
    const doc = triangleDoc('data') as Record<string, unknown>;
    doc['meshes'] = [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }];
    doc['nodes'] = [{ mesh: 0, scale: [2, 4, 0.5] }];
    doc['scenes'] = [{ nodes: [0] }];
    doc['scene'] = 0;
    const asset = parseGltfJson(doc);
    const instance = asset.instances[0]!;
    const nm = instance.normalMatrix;
    expect(nm[0]).toBeCloseTo(0.5, 5);
    expect(nm[5]).toBeCloseTo(0.25, 5);
    expect(nm[10]).toBeCloseTo(2, 5);
    expect(nm[15]).toBe(1);
    expect(nm[12]).toBe(0);
    expect(nm[13]).toBe(0);
    expect(nm[14]).toBe(0);
  });

  test('节点错误：多父 / 循环 / 自引用 / children 越界 / 重复子节点 / matrix+TRS / 场景根有父节点 / scene 越界', () => {
    const base = (): Record<string, unknown> => {
      const doc = triangleDoc('data') as Record<string, unknown>;
      doc['nodes'] = [{ children: [1] }, {}];
      doc['scenes'] = [{ nodes: [0] }];
      doc['scene'] = 0;
      return doc;
    };
    // 多父：node2 同时被 0 和 1 引用
    {
      const doc = base();
      (doc['nodes'] as Record<string, unknown>[]).push({ children: [2] }, { children: [2] });
      (doc['nodes'] as Record<string, unknown>[])[0]!['children'] = [1, 2];
      (doc['nodes'] as Record<string, unknown>[])[1]!['children'] = [2];
      expectEngineError(() => parseGltfJson(doc), 'INVALID_ARGUMENT');
    }
    // 循环：0 -> 1 -> 0
    {
      const doc = base();
      (doc['nodes'] as Record<string, unknown>[])[1]!['children'] = [0];
      const error = expectEngineError(() => parseGltfJson(doc), 'INVALID_ARGUMENT');
      expect(error.details?.path).toBe('nodes');
    }
    // 自引用
    {
      const doc = base();
      (doc['nodes'] as Record<string, unknown>[])[0]!['children'] = [0];
      expectEngineError(() => parseGltfJson(doc), 'INVALID_ARGUMENT');
    }
    // children 越界
    {
      const doc = base();
      (doc['nodes'] as Record<string, unknown>[])[0]!['children'] = [9];
      const error = expectEngineError(() => parseGltfJson(doc), 'INVALID_ARGUMENT');
      expect(error.details?.path).toBe('nodes[0].children[0]');
    }
    // 重复子节点
    {
      const doc = base();
      (doc['nodes'] as Record<string, unknown>[])[0]!['children'] = [1, 1];
      expectEngineError(() => parseGltfJson(doc), 'INVALID_ARGUMENT');
    }
    // matrix + TRS 同时声明
    {
      const doc = base();
      (doc['nodes'] as Record<string, unknown>[])[0]!['matrix'] = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
      (doc['nodes'] as Record<string, unknown>[])[0]!['translation'] = [0, 0, 0];
      expectEngineError(() => parseGltfJson(doc), 'INVALID_ARGUMENT');
    }
    // matrix 长度 / 有限性
    {
      const doc = base();
      (doc['nodes'] as Record<string, unknown>[])[0] = { matrix: [1, 0, 0] };
      expectEngineError(() => parseGltfJson(doc), 'INVALID_ARGUMENT');
      const doc2 = base();
      (doc2['nodes'] as Record<string, unknown>[])[0] = {
        matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, NaN],
      };
      expectEngineError(() => parseGltfJson(doc2), 'INVALID_ARGUMENT');
    }
    // 零四元数
    {
      const doc = base();
      (doc['nodes'] as Record<string, unknown>[])[0]!['rotation'] = [0, 0, 0, 0];
      expectEngineError(() => parseGltfJson(doc), 'INVALID_ARGUMENT');
    }
    // node.mesh 越界
    {
      const doc = base();
      (doc['nodes'] as Record<string, unknown>[])[0]!['mesh'] = 99;
      const error = expectEngineError(() => parseGltfJson(doc), 'INVALID_ARGUMENT');
      expect(error.details?.path).toBe('nodes[0].mesh');
    }
    // scene 索引越界
    {
      const doc = base();
      doc['scene'] = 5;
      const error = expectEngineError(() => parseGltfJson(doc), 'INVALID_ARGUMENT');
      expect(error.details?.path).toBe('scene');
    }
    // 场景根节点不能有父节点（node1 是 node0 的子节点）
    {
      const doc = base();
      doc['scenes'] = [{ nodes: [1] }];
      const error = expectEngineError(() => parseGltfJson(doc), 'INVALID_ARGUMENT');
      expect(error.details?.path).toBe('scenes[0].nodes');
    }
    // 场景 nodes 重复 / 越界 / 非数组
    {
      const doc = base();
      doc['scenes'] = [{ nodes: [0, 0] }];
      expectEngineError(() => parseGltfJson(doc), 'INVALID_ARGUMENT');
      const doc2 = base();
      doc2['scenes'] = [{ nodes: [9] }];
      expectEngineError(() => parseGltfJson(doc2), 'INVALID_ARGUMENT');
    }
  });
});

describe('材质与不支持特性（CAPABILITY_UNAVAILABLE + path）', () => {
  test('材质 baseColorFactor 校验与默认值', () => {
    const doc = triangleDoc('data') as Record<string, unknown>;
    doc['materials'] = [
      { pbrMetallicRoughness: { baseColorFactor: [0, 0.5, 1, 0.25] } },
      { alphaMode: 'OPAQUE', doubleSided: false, emissiveFactor: [0, 0, 0] },
    ];
    const asset = parseGltfJson(doc);
    expect(asset.materials).toEqual([
      { baseColorFactor: [0, 0.5, 1, 0.25] },
      { baseColorFactor: [1, 1, 1, 1] },
    ]);

    const bad = triangleDoc('data') as Record<string, unknown>;
    bad['materials'] = [{ pbrMetallicRoughness: { baseColorFactor: [1, 1, 1] } }];
    expectEngineError(() => parseGltfJson(bad), 'INVALID_ARGUMENT');
    const outOfRange = triangleDoc('data') as Record<string, unknown>;
    outOfRange['materials'] = [{ pbrMetallicRoughness: { baseColorFactor: [1.1, 1, 1, 1] } }];
    expectEngineError(() => parseGltfJson(outOfRange), 'INVALID_ARGUMENT');
    const badIndex = triangleDoc('data') as Record<string, unknown>;
    (badIndex['meshes'] as { primitives: { material: number }[] }[])[0]!.primitives[0]!.material = 5;
    const indexError = expectEngineError(() => parseGltfJson(badIndex), 'INVALID_ARGUMENT');
    expect(indexError.details?.path).toBe('meshes[0].primitives[0].material');
  });

  test('纹理 / alpha / doubleSided / emissive / 扩展 / skin / 动画 / 图元模式 / morph / extensions 列表', () => {
    const mutateAndExpectCapability = (
      mutate: (doc: Record<string, unknown>) => void,
      pathPrefix: string,
    ): void => {
      const doc = triangleDoc('data') as Record<string, unknown>;
      mutate(doc);
      const error = expectEngineError(() => parseGltfJson(doc), 'CAPABILITY_UNAVAILABLE');
      expect(String(error.details?.path)).toContain(pathPrefix);
      expect(error.details?.feature).toBeTruthy();
    };

    mutateAndExpectCapability((doc) => {
      (doc['materials'] as Record<string, unknown>[])[0]!['pbrMetallicRoughness'] = {
        baseColorTexture: { index: 0 },
      };
    }, 'materials[0].pbrMetallicRoughness.baseColorTexture');
    mutateAndExpectCapability((doc) => {
      (doc['materials'] as Record<string, unknown>[])[0]!['normalTexture'] = { index: 0 };
    }, 'materials[0].normalTexture');
    mutateAndExpectCapability((doc) => {
      (doc['materials'] as Record<string, unknown>[])[0]!['occlusionTexture'] = { index: 0 };
    }, 'materials[0].occlusionTexture');
    mutateAndExpectCapability((doc) => {
      (doc['materials'] as Record<string, unknown>[])[0]!['emissiveTexture'] = { index: 0 };
    }, 'materials[0].emissiveTexture');
    mutateAndExpectCapability((doc) => {
      (doc['materials'] as Record<string, unknown>[])[0]!['alphaMode'] = 'BLEND';
    }, 'materials[0].alphaMode');
    mutateAndExpectCapability((doc) => {
      (doc['materials'] as Record<string, unknown>[])[0]!['doubleSided'] = true;
    }, 'materials[0].doubleSided');
    mutateAndExpectCapability((doc) => {
      (doc['materials'] as Record<string, unknown>[])[0]!['emissiveFactor'] = [0.1, 0, 0];
    }, 'materials[0].emissiveFactor');
    mutateAndExpectCapability((doc) => {
      (doc['materials'] as Record<string, unknown>[])[0]!['extensions'] = { KHR_materials_unlit: {} };
    }, 'materials[0].extensions.KHR_materials_unlit');
    mutateAndExpectCapability((doc) => {
      doc['extensionsUsed'] = ['KHR_draco_mesh_compression'];
    }, 'extensionsUsed[0]');
    mutateAndExpectCapability((doc) => {
      doc['extensionsRequired'] = ['KHR_mesh_quantization'];
    }, 'extensionsRequired[0]');
    mutateAndExpectCapability((doc) => {
      doc['skins'] = [{ joints: [0] }];
    }, 'skins[0]');
    mutateAndExpectCapability((doc) => {
      doc['animations'] = [{ channels: [] }];
    }, 'animations[0]');
    mutateAndExpectCapability((doc) => {
      (doc['meshes'] as { primitives: Record<string, unknown>[] }[])[0]!.primitives[0]!['mode'] = 5;
    }, 'meshes[0].primitives[0].mode');
    mutateAndExpectCapability((doc) => {
      (doc['meshes'] as { primitives: Record<string, unknown>[] }[])[0]!.primitives[0]!['targets'] = [{}];
    }, 'meshes[0].primitives[0].targets');
    mutateAndExpectCapability((doc) => {
      (doc['meshes'] as Record<string, unknown>[])[0]!['weights'] = [0.5];
    }, 'meshes[0].weights');
    mutateAndExpectCapability((doc) => {
      (doc['meshes'] as { primitives: Record<string, unknown>[] }[])[0]!.primitives[0]!['extensions'] = {
        KHR_draco_mesh_compression: {},
      };
    }, 'meshes[0].primitives[0].extensions.KHR_draco_mesh_compression');
    mutateAndExpectCapability((doc) => {
      (doc['nodes'] as Record<string, unknown>[])[0]!['skin'] = 0;
    }, 'nodes[0].skin');
    mutateAndExpectCapability((doc) => {
      (doc['nodes'] as Record<string, unknown>[])[0]!['extensions'] = { KHR_lights_punctual: {} };
    }, 'nodes[0].extensions.KHR_lights_punctual');
    mutateAndExpectCapability((doc) => {
      doc['asset'] = { version: '1.0' };
    }, 'asset.version');
    mutateAndExpectCapability((doc) => {
      doc['asset'] = { version: '2.0', minVersion: '2.1' };
    }, 'asset.minVersion');
  });

  test('JSON 文档结构错误：缺 asset / version / 类型错误 / JSON 语法错误', () => {
    expectEngineError(() => parseGltfJson('{bad'), 'INVALID_ARGUMENT');
    expectEngineError(() => parseGltfJson('[]'), 'INVALID_ARGUMENT');
    expectEngineError(() => parseGltfJson(null as unknown as string), 'INVALID_ARGUMENT');
    expectEngineError(() => parseGltfJson({}), 'INVALID_ARGUMENT');
    expectEngineError(() => parseGltfJson({ asset: {} }), 'INVALID_ARGUMENT');
    expectEngineError(() => parseGltfJson({ asset: { version: 2 } }), 'INVALID_ARGUMENT');
    expectEngineError(() => parseGltfJson({ asset: { version: '2.0', minVersion: 'x' } }), 'INVALID_ARGUMENT');
    expectEngineError(() => parseGltfJson({ asset: { version: '2.0' }, buffers: {} }), 'INVALID_ARGUMENT');
    expectEngineError(() => parseGltfJson({ asset: { version: '2.0' }, bufferViews: {} }), 'INVALID_ARGUMENT');
    expectEngineError(() => parseGltfJson({ asset: { version: '2.0' }, accessors: {} }), 'INVALID_ARGUMENT');
    expectEngineError(() => parseGltfJson({ asset: { version: '2.0' }, meshes: {} }), 'INVALID_ARGUMENT');
    expectEngineError(() => parseGltfJson({ asset: { version: '2.0' }, materials: {} }), 'INVALID_ARGUMENT');
    expectEngineError(() => parseGltfJson({ asset: { version: '2.0' }, nodes: {} }), 'INVALID_ARGUMENT');
    expectEngineError(() => parseGltfJson({ asset: { version: '2.0' }, scenes: {} }), 'INVALID_ARGUMENT');
    expectEngineError(() => parseGltfJson({ asset: { version: '2.0' } }, null as unknown as object), 'INVALID_ARGUMENT');
    expectEngineError(
      () => parseGltfJson({ asset: { version: '2.0' } }, { buffers: { x: 'not-bytes' as unknown as ArrayBuffer } }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        parseGltfJson(
          { asset: { version: '2.0' }, buffers: [{ byteLength: 4, uri: 'missing.bin' }] },
          { buffers: {} },
        ),
      'CAPABILITY_UNAVAILABLE',
    );
  });
});

describe('GLB 二进制容器校验', () => {
  test('有效 GLB：JSON + BIN chunk、ArrayBuffer / Uint8Array 输入、无 BIN 场景', () => {
    const { bytes } = triangleBufferParts();
    const doc = triangleDoc();
    // GLB buffer 0 无 uri 使用 BIN chunk
    const glb = buildGlb(doc, bytes);
    const asset = parseGlb(glb);
    expect(asset.meshes[0]!.primitives[0]!.mesh.triangleCount).toBe(1);
    const fromArrayBuffer = parseGlb(glb.slice().buffer);
    expect(fromArrayBuffer).toEqual(asset);
    // 带 byteOffset 的 Uint8Array 视图
    const padded = concatBytes([new Uint8Array([1, 2, 3]), glb]).bytes;
    const view = padded.subarray(3);
    expect(parseGlb(view)).toEqual(asset);
    // 无 BIN 且无 buffers 的 GLB
    const noBin = parseGlb(buildGlb({ asset: { version: '2.0' } }));
    expect(noBin.instances).toEqual([]);
  });

  test('GLB 头部 / chunk 错误：长度、魔数、版本、对齐、截断、类型、UTF-8、JSON 解析', () => {
    const { bytes } = triangleBufferParts();
    const valid = buildGlb(triangleDoc(), bytes);

    expectEngineError(() => parseGlb(new Uint8Array(4)), 'INVALID_ARGUMENT');
    {
      const bad = new Uint8Array(valid);
      bad[0] = 0;
      const error = expectEngineError(() => parseGlb(bad), 'INVALID_ARGUMENT');
      expect(error.details?.path).toBe('glb.header.magic');
    }
    {
      const bad = new Uint8Array(valid);
      new DataView(bad.buffer).setUint32(4, 1, true);
      const error = expectEngineError(() => parseGlb(bad), 'CAPABILITY_UNAVAILABLE');
      expect(error.details?.path).toBe('glb.header.version');
    }
    {
      const bad = new Uint8Array(valid);
      new DataView(bad.buffer).setUint32(8, valid.byteLength + 4, true);
      const error = expectEngineError(() => parseGlb(bad), 'INVALID_ARGUMENT');
      expect(error.details?.path).toBe('glb.header.length');
    }
    // chunk 长度未 4 字节对齐
    {
      const bad = buildGlb({ asset: { version: '2.0' } });
      const originalLength = new DataView(bad.buffer).getUint32(12, true);
      new DataView(bad.buffer).setUint32(12, originalLength - 1, true);
      const error = expectEngineError(() => parseGlb(bad), 'INVALID_ARGUMENT');
      expect(error.details?.path).toBe('glb.chunks[0].length');
    }
    // chunk 长度超出文件
    {
      const bad = new Uint8Array(valid);
      new DataView(bad.buffer).setUint32(12, valid.byteLength, true);
      expectEngineError(() => parseGlb(bad), 'INVALID_ARGUMENT');
    }
    // chunk 头截断：总长度指向 12+4 字节（只有 4 字节剩余）
    {
      const short = new Uint8Array(16);
      const v = new DataView(short.buffer);
      v.setUint32(0, 0x46546c67, true);
      v.setUint32(4, 2, true);
      v.setUint32(8, 16, true);
      const error = expectEngineError(() => parseGlb(short), 'INVALID_ARGUMENT');
      expect(error.details?.path).toBe('glb.chunks[0]');
    }
    // 无任何 chunk
    {
      const empty = new Uint8Array(12);
      const v = new DataView(empty.buffer);
      v.setUint32(0, 0x46546c67, true);
      v.setUint32(4, 2, true);
      v.setUint32(8, 12, true);
      const error = expectEngineError(() => parseGlb(empty), 'INVALID_ARGUMENT');
      expect(error.details?.path).toBe('glb.chunks');
    }
    // 第一个 chunk 不是 JSON
    {
      const bad = buildGlb({ asset: { version: '2.0' } });
      new DataView(bad.buffer).setUint32(16, 0x004e4942, true);
      const error = expectEngineError(() => parseGlb(bad), 'INVALID_ARGUMENT');
      expect(error.details?.path).toBe('glb.chunks[0].type');
    }
    // 未知 chunk 类型（第二个 chunk）
    {
      const bad = new Uint8Array(valid);
      new DataView(bad.buffer).setUint32(12 + 8 + new DataView(valid.buffer).getUint32(12, true) + 4, 0x12345678, true);
      expectEngineError(() => parseGlb(bad), 'INVALID_ARGUMENT');
    }
    // JSON chunk 解析失败
    {
      const json = padTo4(new Uint8Array(Buffer.from('{bad json', 'utf8')), 0x20);
      const out = new Uint8Array(12 + 8 + json.byteLength);
      const v = new DataView(out.buffer);
      v.setUint32(0, 0x46546c67, true);
      v.setUint32(4, 2, true);
      v.setUint32(8, out.byteLength, true);
      v.setUint32(12, json.byteLength, true);
      v.setUint32(16, 0x4e4f534a, true);
      out.set(json, 20);
      const error = expectEngineError(() => parseGlb(out), 'INVALID_ARGUMENT');
      expect(error.details?.path).toBe('glb.chunks[0]');
    }
    // JSON chunk 非法 UTF-8
    {
      const json = padTo4(new Uint8Array([0x7b, 0xff, 0x7d]), 0x20);
      const out = new Uint8Array(12 + 8 + json.byteLength);
      const v = new DataView(out.buffer);
      v.setUint32(0, 0x46546c67, true);
      v.setUint32(4, 2, true);
      v.setUint32(8, out.byteLength, true);
      v.setUint32(12, json.byteLength, true);
      v.setUint32(16, 0x4e4f534a, true);
      out.set(json, 20);
      expectEngineError(() => parseGlb(out), 'INVALID_ARGUMENT');
    }
    // GLB buffer 0 无 uri 但没有 BIN chunk
    {
      const glb = buildGlb(triangleDoc());
      const error = expectEngineError(() => parseGlb(glb), 'INVALID_ARGUMENT');
      expect(error.details?.path).toBe('buffers[0].uri');
    }
    // BIN chunk 小于 buffer.byteLength
    {
      const glb = buildGlb(triangleDoc(), TRIANGLE_POSITIONS);
      const error = expectEngineError(() => parseGlb(glb), 'INVALID_ARGUMENT');
      expect(error.details?.path).toBe('buffers[0].byteLength');
    }
  });
});

describe('loadGltf 统一入口', () => {
  test('字符串 / JSON 字节 / GLB 字节分派与非法类型', () => {
    const doc = triangleDoc('data');
    expect(loadGltf(JSON.stringify(doc))).toEqual(loadGltf(new Uint8Array(Buffer.from(JSON.stringify(doc), 'utf8'))));
    const { bytes } = triangleBufferParts();
    const glb = buildGlb(triangleDoc(), bytes);
    expect(loadGltf(glb)).toEqual(loadGltf(glb.slice().buffer));
    expectEngineError(() => loadGltf(123 as unknown as string), 'INVALID_ARGUMENT');
    expectEngineError(() => loadGltf(null as unknown as string), 'INVALID_ARGUMENT');
    expectEngineError(() => loadGltf(undefined as unknown as string), 'INVALID_ARGUMENT');
  });
});
