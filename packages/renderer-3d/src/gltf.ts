/**
 * 最小 glTF 2.0 / GLB 加载器（纯 TypeScript，无 DOM / Node fs / 网络 / 第三方依赖）。
 *
 * 支持范围（P6 首个垂直切片）：
 * - `.gltf` JSON（字符串或已解析对象）与 `.glb` 二进制（12 字节头：magic `glTF`、
 *   version 2、总长度；JSON chunk 0x4E4F534A；可选 BIN chunk 0x004E4942；chunk 长度
 *   4 字节对齐与边界校验）；
 * - buffers：GLB BIN chunk、base64 `data:` URI、或调用方通过 `options.buffers`
 *   以 URI 为键注入的外部 buffer 字节；真实外部 URI（文件系统 / 网络）不支持，
 *   明确报 `CAPABILITY_UNAVAILABLE`；
 * - bufferViews（byteOffset / byteLength / byteStride 交错）、accessors（byteOffset /
 *   componentType / count / type / normalized；sparse 明确拒绝）；
 * - meshes / primitives：仅 `mode = 4`（TRIANGLES）；attributes 仅 POSITION / NORMAL /
 *   TEXCOORD_0；indices 可选（无索引时按顺序生成 0..N-1）；索引 componentType 支持
 *   UNSIGNED_BYTE(5121) / UNSIGNED_SHORT(5123) / UNSIGNED_INT(5125)；顶点属性仅 FLOAT(5126)；
 * - 节点层次（`children`）、TRS 或 `matrix` 本地变换、世界矩阵与法线矩阵合成；
 *   父子关系多父 / 循环检测；
 * - 默认场景选择（`scene` 或 scenes[0]；无 scenes 时取全部根节点）；节点引用 mesh 时
 *   为每个 primitive 生成一条实例；
 * - 最小材质：仅 `pbrMetallicRoughness.baseColorFactor`（缺省 [1,1,1,1]）。
 *
 * 明确不支持（抛 `CAPABILITY_UNAVAILABLE` 并带 `details.path` / hint，不静默）：
 * 纹理 / 材质贴图、skin / 骨骼、动画、morph targets、draco / meshopt / 量化等扩展、
 * sparse accessor、非三角形图元、非 POSITION/NORMAL/TEXCOORD_0 顶点属性、非 base64
 * data URI、外部文件 / 网络 URI（除非通过 options.buffers 注入）、alphaMode != OPAQUE、
 * doubleSided、非零 emissiveFactor。
 *
 * 所有非法文档错误抛 `EngineError('INVALID_ARGUMENT')` 并带 `details.path` 与 hint；
 * 不修改输入 JSON / 字节 / options.buffers；输出确定。
 */

import {
  computeNormalMatrix,
  mat4Compose,
  mat4Multiply,
  quatIdentity,
  type Mat4,
} from './math3d';
import { createMeshData, type MeshData } from './mesh';
import {
  capabilityUnavailable,
  invalidArgument,
  isRecord,
} from './validation';

export type GltfBaseColorFactor = readonly [number, number, number, number];

export interface GltfMaterial {
  readonly name?: string;
  /** 线性 RGBA；缺省 [1,1,1,1]。 */
  readonly baseColorFactor: GltfBaseColorFactor;
}

export interface GltfPrimitive {
  readonly mode: 4;
  readonly materialIndex: number | null;
  readonly mesh: MeshData;
}

export interface GltfMesh {
  readonly name?: string;
  readonly primitives: readonly GltfPrimitive[];
}

export interface GltfNode {
  readonly index: number;
  readonly name?: string;
  readonly parentIndex: number | null;
  readonly children: readonly number[];
  readonly meshIndex: number | null;
  readonly localMatrix: Mat4;
  readonly worldMatrix: Mat4;
}

export interface GltfInstance {
  readonly nodeIndex: number;
  readonly name?: string;
  readonly meshIndex: number;
  readonly primitiveIndex: number;
  readonly materialIndex: number | null;
  readonly worldMatrix: Mat4;
  readonly normalMatrix: Mat4;
}

export interface GltfAsset {
  readonly version: '2.0';
  readonly generator?: string;
  readonly sceneIndex: number | null;
  readonly nodes: readonly GltfNode[];
  readonly meshes: readonly GltfMesh[];
  readonly instances: readonly GltfInstance[];
  readonly materials: readonly GltfMaterial[];
}

export interface ParseGltfOptions {
  /**
   * 可选：以 buffer URI 为键提供外部 buffer 字节（ArrayBuffer / ArrayBufferView）。
   * 未提供时外部 URI 会报 `CAPABILITY_UNAVAILABLE`（本包不做文件系统 / 网络 I/O）。
   */
  readonly buffers?: Readonly<Record<string, ArrayBuffer | ArrayBufferView>>;
}

const GLB_MAGIC = 0x46546c67; // "glTF" little-endian
const GLB_JSON_CHUNK_TYPE = 0x4e4f534a; // "JSON"
const GLB_BIN_CHUNK_TYPE = 0x004e4942; // "BIN\0"
const COMPONENT_BYTE = 5120;
const COMPONENT_UNSIGNED_BYTE = 5121;
const COMPONENT_SHORT = 5122;
const COMPONENT_UNSIGNED_SHORT = 5123;
const COMPONENT_UNSIGNED_INT = 5125;
const COMPONENT_FLOAT = 5126;

const JSON_PARSE_HINT = '确认输入是合法 JSON 的 .gltf 文本或对象（glTF 2.0）';
const GLB_HINT =
  'GLB 格式：12 字节头（magic "glTF"、version 2、总字节数）+ 4 字节对齐的 JSON chunk 与可选 BIN chunk';
const ACCESSOR_HINT =
  'accessor 需含 bufferView / componentType / count / type；顶点属性仅 FLOAT (5126)，索引支持 5121/5123/5125';
const NODE_HINT = 'nodes 每项可含 translation / rotation / scale 或 matrix（二选一）、children、mesh';
const UNSUPPORTED_HINT =
  '最小 glTF 加载器仅支持静态三角网格 + baseColorFactor；请在离线构建期转换为受支持子集';

function invalid(path: string, reason: string, hint: string): never {
  invalidArgument(`${path}: ${reason}`, hint, { path });
}

function unsupported(path: string, feature: string, hint: string = UNSUPPORTED_HINT): never {
  capabilityUnavailable(
    `${path}: 不支持 glTF 特性 ${feature}`,
    hint,
    { path, feature },
  );
}

function asRecord(value: unknown, path: string, hint: string): Readonly<Record<string, unknown>> {
  if (!isRecord(value)) {
    invalid(path, '必须是对象', hint);
  }
  return value;
}

function asNonNegativeInteger(value: unknown, path: string, hint: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    invalid(path, `必须是非负安全整数，收到 ${String(value)}`, hint);
  }
  return value;
}

function asPositiveInteger(value: unknown, path: string, hint: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    invalid(path, `必须是正安全整数，收到 ${String(value)}`, hint);
  }
  return value;
}

function asFiniteNumber(value: unknown, path: string, hint: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    invalid(path, `必须是有限数字，收到 ${String(value)}`, hint);
  }
  return value;
}

function asOptionalString(value: unknown, path: string, hint: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    invalid(path, '必须是字符串', hint);
  }
  return value;
}

function asNumberArray(value: unknown, path: string, length: number, hint: string): number[] {
  if (!Array.isArray(value) || value.length !== length) {
    invalid(path, `必须是长度为 ${length} 的数字数组`, hint);
  }
  const out: number[] = [];
  for (let i = 0; i < length; i += 1) {
    out.push(asFiniteNumber(value[i], `${path}[${i}]`, hint));
  }
  return out;
}

function asBytes(value: unknown, path: string, hint: string): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  invalid(path, '必须是 ArrayBuffer 或 ArrayBufferView', hint);
}

function hasOwn(record: Readonly<Record<string, unknown>>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

// ── UTF-8 / Base64（纯 TS，不依赖 TextDecoder / atob / Node Buffer） ──

function decodeUtf8(bytes: Uint8Array, path: string): string {
  let out = '';
  let i = 0;
  const length = bytes.length;
  while (i < length) {
    const b0 = bytes[i]!;
    let codePoint = 0;
    if (b0 < 0x80) {
      codePoint = b0;
      i += 1;
    } else if (b0 >= 0xc2 && b0 <= 0xdf) {
      if (i + 1 >= length) invalid(path, 'UTF-8 序列被截断', '检查 GLB / JSON 文本编码是否为 UTF-8');
      const b1 = bytes[i + 1]!;
      if ((b1 & 0xc0) !== 0x80) invalid(path, 'UTF-8 续字节非法', '检查 JSON 文本编码');
      codePoint = ((b0 & 0x1f) << 6) | (b1 & 0x3f);
      i += 2;
    } else if (b0 >= 0xe0 && b0 <= 0xef) {
      if (i + 2 >= length) invalid(path, 'UTF-8 序列被截断', '检查 JSON 文本编码');
      const b1 = bytes[i + 1]!;
      const b2 = bytes[i + 2]!;
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80) {
        invalid(path, 'UTF-8 续字节非法', '检查 JSON 文本编码');
      }
      if (b0 === 0xe0 && b1 < 0xa0) invalid(path, 'UTF-8 过度长编码', '检查 JSON 文本编码');
      if (b0 === 0xed && b1 >= 0xa0) invalid(path, 'UTF-8 代理项编码非法', '检查 JSON 文本编码');
      codePoint = ((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f);
      i += 3;
    } else if (b0 >= 0xf0 && b0 <= 0xf4) {
      if (i + 3 >= length) invalid(path, 'UTF-8 序列被截断', '检查 JSON 文本编码');
      const b1 = bytes[i + 1]!;
      const b2 = bytes[i + 2]!;
      const b3 = bytes[i + 3]!;
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80) {
        invalid(path, 'UTF-8 续字节非法', '检查 JSON 文本编码');
      }
      if (b0 === 0xf0 && b1 < 0x90) invalid(path, 'UTF-8 过度长编码', '检查 JSON 文本编码');
      if (b0 === 0xf4 && b1 > 0x8f) invalid(path, 'UTF-8 码点超出范围', '检查 JSON 文本编码');
      codePoint =
        ((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f);
      if (codePoint < 0x10000 || codePoint > 0x10ffff) {
        invalid(path, 'UTF-8 码点超出范围', '检查 JSON 文本编码');
      }
      i += 4;
    } else {
      invalid(path, `UTF-8 起始字节非法 0x${b0.toString(16)}`, '检查 JSON 文本编码');
    }
    out += String.fromCodePoint(codePoint);
  }
  return out;
}

function base64Value(charCode: number): number {
  if (charCode >= 65 && charCode <= 90) return charCode - 65;
  if (charCode >= 97 && charCode <= 122) return charCode - 71;
  if (charCode >= 48 && charCode <= 57) return charCode + 4;
  if (charCode === 43) return 62; // '+'
  if (charCode === 47) return 63; // '/'
  return -1;
}

function decodeBase64(text: string, path: string): Uint8Array {
  const hint = 'data URI 的 base64 数据必须是合法的 4 字符对齐 base64（含 = 填充）';
  if (text.length % 4 !== 0) {
    invalid(path, 'base64 长度不是 4 的倍数', hint);
  }
  if (text.length === 0) return new Uint8Array(0);
  let padding = 0;
  if (text.endsWith('==')) padding = 2;
  else if (text.endsWith('=')) padding = 1;
  const byteLength = (text.length / 4) * 3 - padding;
  const out = new Uint8Array(byteLength);
  let outOffset = 0;
  for (let i = 0; i < text.length; i += 4) {
    const chars = [text.charCodeAt(i), text.charCodeAt(i + 1), text.charCodeAt(i + 2), text.charCodeAt(i + 3)];
    const isLastGroup = i + 4 === text.length;
    const values = [0, 0, 0, 0];
    for (let j = 0; j < 4; j += 1) {
      const code = chars[j]!;
      if (code === 61) {
        if (!isLastGroup || j < 2) {
          invalid(path, 'base64 "=" 填充位置非法', hint);
        }
        values[j] = 0;
      } else {
        const digit = base64Value(code);
        if (digit < 0) {
          invalid(path, 'base64 含非法字符', hint);
        }
        if (isLastGroup && j >= 4 - padding) {
          invalid(path, 'base64 "=" 填充后仍有数据字符', hint);
        }
        values[j] = digit;
      }
    }
    const packed = (values[0]! << 18) | (values[1]! << 12) | (values[2]! << 6) | values[3]!;
    out[outOffset] = (packed >> 16) & 0xff;
    outOffset += 1;
    if (outOffset < byteLength) {
      out[outOffset] = (packed >> 8) & 0xff;
      outOffset += 1;
    }
    if (outOffset < byteLength) {
      out[outOffset] = packed & 0xff;
      outOffset += 1;
    }
  }
  return out;
}

function decodeDataUri(uri: string, path: string): Uint8Array {
  if (!uri.startsWith('data:')) {
    invalid(path, '不是 data URI', 'data URI 必须以 "data:" 开头');
  }
  const comma = uri.indexOf(',');
  if (comma < 0) {
    invalid(path, 'data URI 缺少逗号分隔符', '格式：data:application/octet-stream;base64,<base64>');
  }
  const meta = uri.slice(5, comma);
  const parts = meta.split(';');
  if (!parts.includes('base64')) {
    unsupported(path, '非 base64 data URI 的 buffer', '仅支持 base64 编码的 data URI');
  }
  return decodeBase64(uri.slice(comma + 1), path);
}

// ── 缓冲 / 视图 / 访问器 ─────────────────────────────────────

interface BufferInfo {
  readonly bytes: Uint8Array;
  readonly byteLength: number;
}

interface BufferViewInfo {
  readonly bufferIndex: number;
  readonly byteOffset: number;
  readonly byteLength: number;
  readonly byteStride: number | undefined;
}

interface AccessorInfo {
  /** null 表示 glTF accessor 省略 bufferView：数据按规范零初始化。 */
  readonly bufferIndex: number | null;
  readonly absoluteOffset: number;
  readonly stride: number;
  readonly componentType: number;
  readonly componentCount: number;
  readonly count: number;
  readonly elementSize: number;
  readonly bufferViewByteLength: number;
}

interface ParseContext {
  readonly json: Readonly<Record<string, unknown>>;
  readonly buffers: readonly BufferInfo[];
  readonly bufferViews: readonly BufferViewInfo[];
  readonly accessorsRaw: readonly unknown[];
}

function parseBuffer(
  value: unknown,
  index: number,
  binChunk: Uint8Array | null,
  optionsBuffers: Readonly<Record<string, ArrayBuffer | ArrayBufferView>> | undefined,
): BufferInfo {
  const path = `buffers[${index}]`;
  const hint = 'buffer 需含 byteLength（正整数）；uri 可为 data URI / GLB BIN（buffer 0 无 uri）/ options.buffers 注入的 URI';
  const buffer = asRecord(value, path, hint);
  const byteLength = asPositiveInteger(buffer['byteLength'], `${path}.byteLength`, hint);
  const uri = buffer['uri'];
  let bytes: Uint8Array;
  if (uri === undefined) {
    if (index === 0 && binChunk !== null) {
      bytes = binChunk;
    } else {
      invalid(
        `${path}.uri`,
        '缺少 uri 且没有对应的 GLB BIN chunk（仅 GLB buffer 0 可省略 uri）',
        hint,
      );
    }
  } else if (typeof uri !== 'string') {
    invalid(`${path}.uri`, '必须是字符串', hint);
  } else if (uri.startsWith('data:')) {
    bytes = decodeDataUri(uri, `${path}.uri`);
  } else if (optionsBuffers !== undefined && hasOwn(optionsBuffers, uri)) {
    bytes = asBytes(optionsBuffers[uri], `options.buffers[${JSON.stringify(uri)}]`, hint);
  } else {
    unsupported(
      `${path}.uri`,
      `外部 buffer URI ${JSON.stringify(uri)}`,
      '本加载器不读取文件系统 / 网络；请通过 parseGltfJson / parseGlb / loadGltf 的 options.buffers 以 URI 为键注入字节，或使用 GLB BIN chunk / base64 data URI',
    );
  }
  if (bytes.byteLength < byteLength) {
    invalid(
      `${path}.byteLength`,
      `声明 ${byteLength} 字节，但实际 buffer 数据只有 ${bytes.byteLength} 字节`,
      hint,
    );
  }
  return { bytes, byteLength };
}

function parseBufferViews(rawBuffers: readonly BufferInfo[], bufferViewsRaw: unknown): BufferViewInfo[] {
  if (bufferViewsRaw === undefined) return [];
  if (!Array.isArray(bufferViewsRaw)) {
    invalid('bufferViews', '必须是数组', 'bufferViews 是 bufferView 对象数组');
  }
  const hint =
    'bufferView 需含 buffer（有效 buffer 索引）、byteLength（正整数）、可选 byteOffset（非负整数）/ byteStride（4 字节对齐、<= 252）';
  return bufferViewsRaw.map((value, index) => {
    const path = `bufferViews[${index}]`;
    const view = asRecord(value, path, hint);
    const bufferIndex = asNonNegativeInteger(view['buffer'], `${path}.buffer`, hint);
    if (bufferIndex >= rawBuffers.length) {
      invalid(`${path}.buffer`, `索引 ${bufferIndex} 越界（buffers 数量 ${rawBuffers.length}）`, hint);
    }
    const byteOffset =
      view['byteOffset'] === undefined
        ? 0
        : asNonNegativeInteger(view['byteOffset'], `${path}.byteOffset`, hint);
    const byteLength = asPositiveInteger(view['byteLength'], `${path}.byteLength`, hint);
    const buffer = rawBuffers[bufferIndex]!;
    if (!Number.isSafeInteger(byteOffset + byteLength) || byteOffset + byteLength > buffer.byteLength) {
      invalid(
        `${path}`,
        `范围 [${byteOffset}, ${byteOffset + byteLength}) 超出 buffer ${bufferIndex} 的 byteLength ${buffer.byteLength}`,
        hint,
      );
    }
    let byteStride: number | undefined;
    if (view['byteStride'] !== undefined) {
      const stride = asPositiveInteger(view['byteStride'], `${path}.byteStride`, hint);
      if (stride % 4 !== 0 || stride > 252) {
        invalid(
          `${path}.byteStride`,
          `必须 4 字节对齐且 <= 252，收到 ${stride}`,
          hint,
        );
      }
      byteStride = stride;
    }
    return { bufferIndex, byteOffset, byteLength, byteStride };
  });
}

function accessorComponentSize(componentType: number): number {
  switch (componentType) {
    case COMPONENT_BYTE:
    case COMPONENT_UNSIGNED_BYTE:
      return 1;
    case COMPONENT_SHORT:
    case COMPONENT_UNSIGNED_SHORT:
      return 2;
    case COMPONENT_UNSIGNED_INT:
    case COMPONENT_FLOAT:
      return 4;
    default:
      return 0;
  }
}

function typeComponentCount(type: unknown, path: string, expected: string): number {
  if (type !== expected) {
    invalid(path, `type 必须为 ${JSON.stringify(expected)}，收到 ${JSON.stringify(type)}`, ACCESSOR_HINT);
  }
  switch (expected) {
    case 'SCALAR':
      return 1;
    case 'VEC2':
      return 2;
    case 'VEC3':
      return 3;
    case 'VEC4':
      return 4;
    default:
      return 0;
  }
}

function readAccessorInfo(
  context: ParseContext,
  accessorIndex: unknown,
  path: string,
  expectedType: string,
  expectedComponentTypes: readonly number[],
  expectedCount: number | undefined,
  hint: string,
  disallowByteStride = false,
): AccessorInfo {
  const index = asNonNegativeInteger(accessorIndex, path, hint);
  if (index >= context.accessorsRaw.length) {
    invalid(path, `accessor 索引 ${index} 越界（accessors 数量 ${context.accessorsRaw.length}）`, hint);
  }
  const accessorPath = `accessors[${index}]`;
  const accessor = asRecord(context.accessorsRaw[index], accessorPath, ACCESSOR_HINT);
  if (accessor['sparse'] !== undefined) {
    unsupported(`${accessorPath}.sparse`, 'sparse accessor');
  }
  const componentType = asNonNegativeInteger(
    accessor['componentType'],
    `${accessorPath}.componentType`,
    ACCESSOR_HINT,
  );
  if (!expectedComponentTypes.includes(componentType)) {
    const known = accessorComponentSize(componentType) > 0;
    if (known) {
      unsupported(
        `${accessorPath}.componentType`,
        `该属性不支持 componentType=${componentType}（仅支持 ${expectedComponentTypes.join(' / ')}）`,
      );
    }
    invalid(
      `${accessorPath}.componentType`,
      `未知 componentType ${componentType}`,
      ACCESSOR_HINT,
    );
  }
  const componentCount = typeComponentCount(accessor['type'], `${accessorPath}.type`, expectedType);
  const count = asPositiveInteger(accessor['count'], `${accessorPath}.count`, ACCESSOR_HINT);
  if (expectedCount !== undefined && count !== expectedCount) {
    invalid(
      `${accessorPath}.count`,
      `必须与 POSITION 顶点数一致（期望 ${expectedCount}，收到 ${count}）`,
      hint,
    );
  }
  if (accessor['normalized'] !== undefined) {
    if (typeof accessor['normalized'] !== 'boolean') {
      invalid(`${accessorPath}.normalized`, '必须是 boolean', ACCESSOR_HINT);
    }
    if (accessor['normalized'] === true) {
      unsupported(`${accessorPath}.normalized`, 'normalized=true 的整数顶点属性');
    }
  }
  const byteOffset =
    accessor['byteOffset'] === undefined
      ? 0
      : asNonNegativeInteger(accessor['byteOffset'], `${accessorPath}.byteOffset`, ACCESSOR_HINT);
  const componentSize = accessorComponentSize(componentType);
  const elementSize = componentSize * componentCount;

  // glTF 2.0：bufferView 可省略，此时 accessor 数据按零初始化（sparse 已在上面拒绝）。
  if (accessor['bufferView'] === undefined) {
    if (byteOffset !== 0) {
      invalid(
        `${accessorPath}.byteOffset`,
        '省略 bufferView 时 byteOffset 必须为 0（零初始化 accessor）',
        ACCESSOR_HINT,
      );
    }
    return {
      bufferIndex: null,
      absoluteOffset: 0,
      stride: elementSize,
      componentType,
      componentCount,
      count,
      elementSize,
      bufferViewByteLength: 0,
    };
  }

  const bufferViewIndex = asNonNegativeInteger(
    accessor['bufferView'],
    `${accessorPath}.bufferView`,
    ACCESSOR_HINT,
  );
  if (bufferViewIndex >= context.bufferViews.length) {
    invalid(
      `${accessorPath}.bufferView`,
      `索引 ${bufferViewIndex} 越界（bufferViews 数量 ${context.bufferViews.length}）`,
      ACCESSOR_HINT,
    );
  }
  const view = context.bufferViews[bufferViewIndex]!;
  if (disallowByteStride && view.byteStride !== undefined) {
    invalid(
      `${path}`,
      '索引 accessor 引用的 bufferView 不得声明 byteStride（glTF 2.0）',
      hint,
    );
  }
  const stride = view.byteStride ?? elementSize;
  if (stride < elementSize) {
    invalid(
      `${accessorPath}`,
      `bufferView.byteStride ${stride} 小于元素大小 ${elementSize}`,
      ACCESSOR_HINT,
    );
  }
  // glTF 2.0：byteStride 必须是 componentType 字节大小的整数倍；否则后续元素会错位读取。
  if (stride % componentSize !== 0) {
    invalid(
      `${accessorPath}`,
      `bufferView.byteStride ${stride} 未按 componentType 字节大小 ${componentSize} 对齐`,
      ACCESSOR_HINT,
    );
  }
  if ((view.byteOffset + byteOffset) % componentSize !== 0) {
    invalid(
      `${accessorPath}.byteOffset`,
      `数据起始偏移未按 componentType 字节大小 ${componentSize} 对齐`,
      ACCESSOR_HINT,
    );
  }
  const relativeEnd = byteOffset + (count - 1) * stride + elementSize;
  if (!Number.isSafeInteger(relativeEnd) || relativeEnd > view.byteLength) {
    invalid(
      `${accessorPath}`,
      `读取范围（相对 bufferView ${relativeEnd} 字节）超出 bufferView.byteLength ${view.byteLength}`,
      ACCESSOR_HINT,
    );
  }
  return {
    bufferIndex: view.bufferIndex,
    absoluteOffset: view.byteOffset + byteOffset,
    stride,
    componentType,
    componentCount,
    count,
    elementSize,
    bufferViewByteLength: view.byteLength,
  };
}

function readFloatAttribute(
  context: ParseContext,
  accessorIndex: unknown,
  path: string,
  expectedType: 'VEC2' | 'VEC3',
  expectedCount: number | undefined,
  attributeName: string,
): Float32Array {
  const info = readAccessorInfo(
    context,
    accessorIndex,
    path,
    expectedType,
    [COMPONENT_FLOAT],
    expectedCount,
    `attributes.${attributeName} 仅支持 FLOAT (5126) ${expectedType} accessor`,
  );
  const out = new Float32Array(info.count * info.componentCount);
  if (info.bufferIndex === null) return out;
  const buffer = context.buffers[info.bufferIndex]!;
  const view = new DataView(
    buffer.bytes.buffer,
    buffer.bytes.byteOffset,
    buffer.bytes.byteLength,
  );
  for (let i = 0; i < info.count; i += 1) {
    const base = info.absoluteOffset + i * info.stride;
    for (let c = 0; c < info.componentCount; c += 1) {
      const value = view.getFloat32(base + c * 4, true);
      if (!Number.isFinite(value)) {
        invalid(
          `${path} (accessor ${String(accessorIndex)})`,
          `包含非有限 float 值（元素 ${i} 分量 ${c}）`,
          ACCESSOR_HINT,
        );
      }
      out[i * info.componentCount + c] = value;
    }
  }
  return out;
}

function readIndexAccessor(
  context: ParseContext,
  accessorIndex: unknown,
  path: string,
): Uint16Array | Uint32Array {
  const hint = 'indices accessor 必须为 SCALAR，componentType 支持 5121 / 5123 / 5125，count 为 3 的正整数倍';
  const info = readAccessorInfo(
    context,
    accessorIndex,
    path,
    'SCALAR',
    [COMPONENT_UNSIGNED_BYTE, COMPONENT_UNSIGNED_SHORT, COMPONENT_UNSIGNED_INT],
    undefined,
    hint,
    true,
  );
  if (info.count === 0 || info.count % 3 !== 0) {
    invalid(
      `${path}`,
      `三角形列表索引数量必须是 3 的正整数倍，收到 ${info.count}`,
      hint,
    );
  }
  const use32 = info.componentType === COMPONENT_UNSIGNED_INT;
  const out = use32 ? new Uint32Array(info.count) : new Uint16Array(info.count);
  if (info.bufferIndex === null) return out;
  const buffer = context.buffers[info.bufferIndex]!;
  const view = new DataView(
    buffer.bytes.buffer,
    buffer.bytes.byteOffset,
    buffer.bytes.byteLength,
  );
  for (let i = 0; i < info.count; i += 1) {
    const offset = info.absoluteOffset + i * info.stride;
    let value: number;
    if (info.componentType === COMPONENT_UNSIGNED_BYTE) {
      value = view.getUint8(offset);
    } else if (info.componentType === COMPONENT_UNSIGNED_SHORT) {
      value = view.getUint16(offset, true);
    } else {
      value = view.getUint32(offset, true);
    }
    out[i] = value;
  }
  return out;
}

// ── 材质 / 网格 / 节点 ───────────────────────────────────────

function parseMaterials(materialsRaw: unknown): GltfMaterial[] {
  if (materialsRaw === undefined) return [];
  if (!Array.isArray(materialsRaw)) {
    invalid('materials', '必须是数组', 'materials 是材质对象数组');
  }
  const hint =
    '最小材质仅支持 name 与 pbrMetallicRoughness.baseColorFactor ([r,g,b,a] ∈ [0,1])';
  return materialsRaw.map((value, index) => {
    const path = `materials[${index}]`;
    const material = asRecord(value, path, hint);
    const name = asOptionalString(material['name'], `${path}.name`, hint);
    if (material['extensions'] !== undefined) {
      const extensions = asRecord(material['extensions'], `${path}.extensions`, hint);
      const keys = Object.keys(extensions);
      if (keys.length > 0) {
        unsupported(`${path}.extensions.${keys[0]!}`, `材质扩展 ${keys[0]!}`);
      }
    }
    for (const textureField of ['normalTexture', 'occlusionTexture', 'emissiveTexture']) {
      if (material[textureField] !== undefined) {
        unsupported(`${path}.${textureField}`, `材质贴图 ${textureField}`);
      }
    }
    if (material['emissiveFactor'] !== undefined) {
      const emissive = asNumberArray(
        material['emissiveFactor'],
        `${path}.emissiveFactor`,
        3,
        hint,
      );
      if (emissive.some((component) => component !== 0)) {
        unsupported(`${path}.emissiveFactor`, '非零 emissiveFactor');
      }
    }
    if (material['alphaMode'] !== undefined) {
      const alphaMode = material['alphaMode'];
      if (typeof alphaMode !== 'string') {
        invalid(`${path}.alphaMode`, '必须是字符串', hint);
      }
      if (alphaMode !== 'OPAQUE') {
        unsupported(`${path}.alphaMode`, `alphaMode=${alphaMode}（仅支持 OPAQUE）`);
      }
    }
    if (material['doubleSided'] !== undefined) {
      if (typeof material['doubleSided'] !== 'boolean') {
        invalid(`${path}.doubleSided`, '必须是 boolean', hint);
      }
      if (material['doubleSided'] === true) {
        unsupported(`${path}.doubleSided`, 'doubleSided=true（管线固定 back-face culling）');
      }
    }

    let baseColorFactor: GltfBaseColorFactor = [1, 1, 1, 1];
    const pbr = material['pbrMetallicRoughness'];
    if (pbr !== undefined) {
      const pbrRecord = asRecord(pbr, `${path}.pbrMetallicRoughness`, hint);
      for (const textureField of ['baseColorTexture', 'metallicRoughnessTexture']) {
        if (pbrRecord[textureField] !== undefined) {
          unsupported(
            `${path}.pbrMetallicRoughness.${textureField}`,
            `材质贴图 ${textureField}`,
          );
        }
      }
      if (pbrRecord['baseColorFactor'] !== undefined) {
        const factor = asNumberArray(
          pbrRecord['baseColorFactor'],
          `${path}.pbrMetallicRoughness.baseColorFactor`,
          4,
          hint,
        );
        for (let c = 0; c < 4; c += 1) {
          if (factor[c]! < 0 || factor[c]! > 1) {
            invalid(
              `${path}.pbrMetallicRoughness.baseColorFactor[${c}]`,
              `必须在 [0,1] 内，收到 ${factor[c]!}`,
              hint,
            );
          }
        }
        baseColorFactor = [factor[0]!, factor[1]!, factor[2]!, factor[3]!];
      }
    }
    return name === undefined ? { baseColorFactor } : { name, baseColorFactor };
  });
}

function parseMeshes(
  context: ParseContext,
  meshesRaw: unknown,
  materials: readonly GltfMaterial[],
): GltfMesh[] {
  if (meshesRaw === undefined) return [];
  if (!Array.isArray(meshesRaw)) {
    invalid('meshes', '必须是数组', 'meshes 是 glTF mesh 对象数组');
  }
  return meshesRaw.map((value, meshIndex) => {
    const meshPath = `meshes[${meshIndex}]`;
    const mesh = asRecord(value, meshPath, 'mesh 需含 primitives 数组');
    const name = asOptionalString(mesh['name'], `${meshPath}.name`, 'mesh.name 必须是字符串');
    if (mesh['extensions'] !== undefined) {
      const extensions = asRecord(mesh['extensions'], `${meshPath}.extensions`, 'mesh.extensions 必须是对象');
      const keys = Object.keys(extensions);
      if (keys.length > 0) {
        unsupported(`${meshPath}.extensions.${keys[0]!}`, `mesh 扩展 ${keys[0]!}`);
      }
    }
    if (mesh['weights'] !== undefined) {
      if (!Array.isArray(mesh['weights'])) {
        invalid(`${meshPath}.weights`, '必须是数组', 'morph weights 不支持');
      }
      if (mesh['weights'].length > 0) {
        unsupported(`${meshPath}.weights`, 'morph targets / weights');
      }
    }
    const primitivesRaw = mesh['primitives'];
    if (!Array.isArray(primitivesRaw) || primitivesRaw.length === 0) {
      invalid(`${meshPath}.primitives`, '必须是非空数组', 'mesh 至少需要 1 个 primitive');
    }
    const primitives = primitivesRaw.map((primitiveValue, primitiveIndex) => {
      const path = `${meshPath}.primitives[${primitiveIndex}]`;
      const primitive = asRecord(primitiveValue, path, 'primitive 需含 attributes（POSITION 必填），mode 仅支持 4 (TRIANGLES)');
      if (primitive['extensions'] !== undefined) {
        const extensions = asRecord(primitive['extensions'], `${path}.extensions`, 'primitive.extensions 必须是对象');
        const keys = Object.keys(extensions);
        if (keys.length > 0) {
          unsupported(`${path}.extensions.${keys[0]!}`, `primitive 扩展 ${keys[0]!}`);
        }
      }
      if (primitive['targets'] !== undefined) {
        if (!Array.isArray(primitive['targets'])) {
          invalid(`${path}.targets`, '必须是数组', 'morph targets 不支持');
        }
        if (primitive['targets'].length > 0) {
          unsupported(`${path}.targets`, 'morph targets');
        }
      }
      if (primitive['mode'] !== undefined) {
        const mode = primitive['mode'];
        if (typeof mode !== 'number' || !Number.isSafeInteger(mode) || mode < 0) {
          invalid(`${path}.mode`, `必须是非负整数，收到 ${String(mode)}`, '仅支持 mode=4 (TRIANGLES)');
        }
        if (mode !== 4) {
          unsupported(`${path}.mode`, `primitive mode=${mode}（仅支持 4 = TRIANGLES）`);
        }
      }
      const attributes = asRecord(
        primitive['attributes'],
        `${path}.attributes`,
        'attributes 必须含 POSITION（可选 NORMAL / TEXCOORD_0）',
      );
      const allowedAttributes = ['POSITION', 'NORMAL', 'TEXCOORD_0'];
      for (const key of Object.keys(attributes)) {
        if (key === 'JOINTS_0' || key === 'WEIGHTS_0') {
          unsupported(`${path}.attributes.${key}`, `skin 顶点属性 ${key}`);
        }
        if (!allowedAttributes.includes(key)) {
          unsupported(
            `${path}.attributes.${key}`,
            `顶点属性 ${key}（仅支持 POSITION / NORMAL / TEXCOORD_0）`,
          );
        }
      }
      if (attributes['POSITION'] === undefined) {
        invalid(`${path}.attributes.POSITION`, '缺失（必需）', 'primitive 必须提供 POSITION accessor');
      }
      const positions = readFloatAttribute(
        context,
        attributes['POSITION'],
        `${path}.attributes.POSITION`,
        'VEC3',
        undefined,
        'POSITION',
      );
      const vertexCount = positions.length / 3;
      let normals: Float32Array | undefined;
      if (attributes['NORMAL'] !== undefined) {
        normals = readFloatAttribute(
          context,
          attributes['NORMAL'],
          `${path}.attributes.NORMAL`,
          'VEC3',
          vertexCount,
          'NORMAL',
        );
      }
      let uvs: Float32Array | undefined;
      if (attributes['TEXCOORD_0'] !== undefined) {
        uvs = readFloatAttribute(
          context,
          attributes['TEXCOORD_0'],
          `${path}.attributes.TEXCOORD_0`,
          'VEC2',
          vertexCount,
          'TEXCOORD_0',
        );
      }
      let indices: Uint16Array | Uint32Array;
      if (primitive['indices'] !== undefined) {
        indices = readIndexAccessor(context, primitive['indices'], `${path}.indices`);
        for (let i = 0; i < indices.length; i += 1) {
          const index = indices[i]!;
          if (index >= vertexCount) {
            invalid(
              `${path}.indices`,
              `索引值 ${index} 越界（vertexCount=${vertexCount}）`,
              ACCESSOR_HINT,
            );
          }
        }
      } else {
        if (vertexCount === 0 || vertexCount % 3 !== 0) {
          invalid(
            `${path}.indices`,
            `非索引三角形列表的顶点数必须是 3 的正整数倍，收到 ${vertexCount}`,
            '提供 indices 或保证顶点按三角形排列',
          );
        }
        indices =
          vertexCount <= 65536
            ? Uint16Array.from({ length: vertexCount }, (_, i) => i)
            : Uint32Array.from({ length: vertexCount }, (_, i) => i);
      }
      let materialIndex: number | null = null;
      if (primitive['material'] !== undefined) {
        materialIndex = asNonNegativeInteger(
          primitive['material'],
          `${path}.material`,
          'primitive.material 必须是有效的 materials 索引',
        );
        if (materialIndex >= materials.length) {
          invalid(
            `${path}.material`,
            `索引 ${materialIndex} 越界（materials 数量 ${materials.length}）`,
            'primitive.material 必须是有效的 materials 索引',
          );
        }
      }
      const meshData = createMeshData({
        positions,
        ...(normals === undefined ? {} : { normals }),
        ...(uvs === undefined ? {} : { uvs }),
        indices,
      });
      return { mode: 4 as const, materialIndex, mesh: meshData };
    });
    return name === undefined ? { primitives } : { name, primitives };
  });
}

interface ParsedNode {
  readonly index: number;
  readonly name?: string;
  readonly meshIndex: number | null;
  readonly children: readonly number[];
  readonly localMatrix: Mat4;
}

function parseNodes(nodesRaw: unknown, meshCount: number): ParsedNode[] {
  if (nodesRaw === undefined) return [];
  if (!Array.isArray(nodesRaw)) {
    invalid('nodes', '必须是数组', NODE_HINT);
  }
  const total = nodesRaw.length;
  return nodesRaw.map((value, index) => {
    const path = `nodes[${index}]`;
    const node = asRecord(value, path, NODE_HINT);
    const name = asOptionalString(node['name'], `${path}.name`, 'node.name 必须是字符串');
    if (node['skin'] !== undefined) {
      unsupported(`${path}.skin`, 'skin / 骨骼');
    }
    if (node['extensions'] !== undefined) {
      const extensions = asRecord(node['extensions'], `${path}.extensions`, 'node.extensions 必须是对象');
      const keys = Object.keys(extensions);
      if (keys.length > 0) {
        unsupported(`${path}.extensions.${keys[0]!}`, `node 扩展 ${keys[0]!}`);
      }
    }
    if (node['weights'] !== undefined) {
      if (!Array.isArray(node['weights'])) {
        invalid(`${path}.weights`, '必须是数组', NODE_HINT);
      }
      if (node['weights'].length > 0) {
        unsupported(`${path}.weights`, 'morph weights');
      }
    }
    let meshIndex: number | null = null;
    if (node['mesh'] !== undefined) {
      meshIndex = asNonNegativeInteger(node['mesh'], `${path}.mesh`, 'node.mesh 必须是有效的 meshes 索引');
      if (meshIndex >= meshCount) {
        invalid(
          `${path}.mesh`,
          `索引 ${meshIndex} 越界（meshes 数量 ${meshCount}）`,
          'node.mesh 必须是有效的 meshes 索引',
        );
      }
    }
    const childrenRaw = node['children'];
    const children: number[] = [];
    if (childrenRaw !== undefined) {
      if (!Array.isArray(childrenRaw)) {
        invalid(`${path}.children`, '必须是数组', NODE_HINT);
      }
      const seen = new Set<number>();
      for (let childPos = 0; childPos < childrenRaw.length; childPos += 1) {
        const child = asNonNegativeInteger(
          childrenRaw[childPos],
          `${path}.children[${childPos}]`,
          NODE_HINT,
        );
        if (child >= total) {
          invalid(
            `${path}.children[${childPos}]`,
            `节点索引 ${child} 越界（nodes 数量 ${total}）`,
            NODE_HINT,
          );
        }
        if (seen.has(child)) {
          invalid(`${path}.children[${childPos}]`, `重复引用子节点 ${child}`, NODE_HINT);
        }
        seen.add(child);
        children.push(child);
      }
    }
    const hasMatrix = node['matrix'] !== undefined;
    const hasTrs =
      node['translation'] !== undefined ||
      node['rotation'] !== undefined ||
      node['scale'] !== undefined;
    if (hasMatrix && hasTrs) {
      invalid(`${path}`, '不能同时声明 matrix 与 translation / rotation / scale', NODE_HINT);
    }
    let localMatrix: Mat4;
    if (hasMatrix) {
      const matrixValues = asNumberArray(node['matrix'], `${path}.matrix`, 16, NODE_HINT);
      localMatrix = new Float32Array(matrixValues);
    } else {
      const translation =
        node['translation'] === undefined
          ? ([0, 0, 0] as const)
          : (asNumberArray(node['translation'], `${path}.translation`, 3, NODE_HINT) as [
              number,
              number,
              number,
            ]);
      const rotation =
        node['rotation'] === undefined
          ? quatIdentity()
          : (asNumberArray(node['rotation'], `${path}.rotation`, 4, NODE_HINT) as [
              number,
              number,
              number,
              number,
            ]);
      const scale =
        node['scale'] === undefined
          ? ([1, 1, 1] as const)
          : (asNumberArray(node['scale'], `${path}.scale`, 3, NODE_HINT) as [
              number,
              number,
              number,
            ]);
      localMatrix = mat4Compose(translation, rotation, scale);
    }
    return {
      index,
      ...(name === undefined ? {} : { name }),
      meshIndex,
      children,
      localMatrix,
    };
  });
}

function buildNodeWorldMatrices(
  nodes: readonly ParsedNode[],
): { readonly parentIndex: readonly (number | null)[]; readonly worldMatrices: readonly Mat4[] } {
  const total = nodes.length;
  const parentIndex: (number | null)[] = new Array(total).fill(null);
  for (const node of nodes) {
    for (const child of node.children) {
      if (child === node.index) {
        invalid(`nodes[${node.index}].children`, `节点 ${child} 不能是自身的子节点`, NODE_HINT);
      }
      const existing = parentIndex[child]!;
      if (existing !== null && existing !== node.index) {
        invalid(
          `nodes[${node.index}].children`,
          `节点 ${child} 同时被 nodes[${existing}] 与 nodes[${node.index}] 引用为子节点`,
          'glTF 节点层次必须是森林（每个节点最多一个父节点）',
        );
      }
      parentIndex[child] = node.index;
    }
  }
  const state = new Uint8Array(total); // 0 未访问, 1 访问中, 2 完成
  const worldMatrices: Mat4[] = new Array(total);
  const computeWorld = (index: number): Mat4 => {
    if (state[index] === 1) {
      invalid('nodes', `节点层次存在循环（nodes[${index}] 被重复访问）`, NODE_HINT);
    }
    if (state[index] === 2) {
      return worldMatrices[index]!;
    }
    state[index] = 1;
    const node = nodes[index]!;
    const parent = parentIndex[index]!;
    const world =
      parent === null
        ? new Float32Array(node.localMatrix)
        : mat4Multiply(computeWorld(parent), node.localMatrix);
    worldMatrices[index] = world;
    state[index] = 2;
    return world;
  };
  for (let i = 0; i < total; i += 1) {
    computeWorld(i);
  }
  return { parentIndex, worldMatrices };
}

interface ParsedScene {
  readonly nodes: readonly number[];
}

function parseScenes(scenesRaw: unknown, nodeCount: number): ParsedScene[] {
  if (scenesRaw === undefined) return [];
  if (!Array.isArray(scenesRaw)) {
    invalid('scenes', '必须是数组', 'scenes 是场景对象数组');
  }
  return scenesRaw.map((value, index) => {
    const path = `scenes[${index}]`;
    const scene = asRecord(value, path, 'scene 需含 nodes（节点索引数组）');
    if (scene['nodes'] === undefined) return { nodes: [] };
    if (!Array.isArray(scene['nodes'])) {
      invalid(`${path}.nodes`, '必须是数组', 'scene.nodes 是节点索引数组');
    }
    const nodes: number[] = [];
    const seen = new Set<number>();
    for (let i = 0; i < scene['nodes'].length; i += 1) {
      const nodeIndex = asNonNegativeInteger(
        scene['nodes'][i],
        `${path}.nodes[${i}]`,
        'scene.nodes 每项必须是有效的节点索引',
      );
      if (nodeIndex >= nodeCount) {
        invalid(
          `${path}.nodes[${i}]`,
          `节点索引 ${nodeIndex} 越界（nodes 数量 ${nodeCount}）`,
          'scene.nodes 每项必须是有效的节点索引',
        );
      }
      if (seen.has(nodeIndex)) {
        invalid(`${path}.nodes[${i}]`, `重复引用节点 ${nodeIndex}`, 'scene.nodes 不能重复');
      }
      seen.add(nodeIndex);
      nodes.push(nodeIndex);
    }
    return { nodes };
  });
}

export interface ParseGltfJsonOptions extends ParseGltfOptions {}

function parseDocument(
  doc: Readonly<Record<string, unknown>>,
  binChunk: Uint8Array | null,
  options: ParseGltfOptions,
): GltfAsset {
  let optionsBuffers: Readonly<Record<string, ArrayBuffer | ArrayBufferView>> | undefined;
  if (options.buffers !== undefined) {
    if (!isRecord(options.buffers)) {
      invalid('options.buffers', '必须是 { [uri]: ArrayBuffer | ArrayBufferView } 对象', '通过 options.buffers 注入外部 buffer');
    }
    for (const [key, value] of Object.entries(options.buffers)) {
      if (
        !(value instanceof ArrayBuffer) &&
        !ArrayBuffer.isView(value)
      ) {
        invalid(
          `options.buffers[${JSON.stringify(key)}]`,
          '必须是 ArrayBuffer 或 ArrayBufferView',
          '通过 options.buffers 注入外部 buffer 字节',
        );
      }
    }
    optionsBuffers = options.buffers;
  }

  const asset = asRecord(doc['asset'], 'asset', 'glTF 必须包含 asset 对象');
  const version = asset['version'];
  if (typeof version !== 'string') {
    invalid('asset.version', '必须是字符串（glTF 2.0）', 'asset.version 应为 "2.0"');
  }
  if (version !== '2.0') {
    unsupported(
      'asset.version',
      `glTF 版本 ${version}`,
      '仅支持 glTF 2.0（asset.version === "2.0"）',
    );
  }
  if (asset['minVersion'] !== undefined) {
    if (typeof asset['minVersion'] !== 'string') {
      invalid('asset.minVersion', '必须是字符串', 'asset.minVersion 例如 "2.0"');
    }
    const minVersion = asset['minVersion'];
    const minMatch = /^(\d+)\.(\d+)$/.exec(minVersion);
    if (minMatch === null) {
      invalid('asset.minVersion', `版本格式非法 ${JSON.stringify(minVersion)}`, '格式应为 major.minor，例如 "2.0"');
    }
    const major = Number(minMatch[1]);
    const minor = Number(minMatch[2]);
    if (major > 2 || (major === 2 && minor > 0)) {
      unsupported(
        'asset.minVersion',
        `glTF minVersion ${minVersion}`,
        '仅支持 glTF 2.0（minVersion 必须 <= 2.0）',
      );
    }
  }
  const generator = asOptionalString(asset['generator'], 'asset.generator', 'asset.generator 必须是字符串');

  const checkExtensionList = (key: 'extensionsRequired' | 'extensionsUsed'): void => {
    const value = doc[key];
    if (value === undefined) return;
    if (!Array.isArray(value)) {
      invalid(key, '必须是字符串数组', 'glTF 扩展列表必须是字符串数组');
    }
    for (let i = 0; i < value.length; i += 1) {
      if (typeof value[i] !== 'string') {
        invalid(`${key}[${i}]`, '必须是字符串', 'glTF 扩展列表必须是字符串数组');
      }
    }
    if (value.length > 0) {
      unsupported(
        `${key}[0]`,
        `扩展 ${String(value[0])}`,
        '最小 glTF 加载器不支持任何 glTF 扩展（纹理 / 压缩 / 量化等）',
      );
    }
  };
  checkExtensionList('extensionsRequired');
  checkExtensionList('extensionsUsed');

  for (const unsupportedArray of ['skins', 'animations'] as const) {
    const value = doc[unsupportedArray];
    if (value === undefined) continue;
    if (!Array.isArray(value)) {
      invalid(unsupportedArray, '必须是数组', `${unsupportedArray} 必须是数组`);
    }
    if (value.length > 0) {
      unsupported(`${unsupportedArray}[0]`, unsupportedArray === 'skins' ? 'skin / 骨骼' : '动画');
    }
  }

  const buffersRaw = doc['buffers'];
  if (buffersRaw === undefined && binChunk === null) {
    // 没有任何 buffer：仍允许空文档（0 个 mesh / instance），但若存在 accessor 会在读取时报错。
  }
  if (buffersRaw !== undefined && !Array.isArray(buffersRaw)) {
    invalid('buffers', '必须是数组', 'buffers 是 buffer 对象数组');
  }
  const buffers = (buffersRaw ?? []).map((value, index) =>
    parseBuffer(value, index, binChunk, optionsBuffers),
  );
  const bufferViews = parseBufferViews(buffers, doc['bufferViews']);
  const accessorsRaw = doc['accessors'];
  if (accessorsRaw !== undefined && !Array.isArray(accessorsRaw)) {
    invalid('accessors', '必须是数组', 'accessors 是 accessor 对象数组');
  }
  const context: ParseContext = {
    json: doc,
    buffers,
    bufferViews,
    accessorsRaw: accessorsRaw ?? [],
  };

  const materials = parseMaterials(doc['materials']);
  const meshes = parseMeshes(context, doc['meshes'], materials);
  const parsedNodes = parseNodes(doc['nodes'], meshes.length);
  const { parentIndex, worldMatrices } = buildNodeWorldMatrices(parsedNodes);
  const parsedScenes = parseScenes(doc['scenes'], parsedNodes.length);

  let sceneIndex: number | null;
  const sceneRaw = doc['scene'];
  if (sceneRaw !== undefined) {
    const index = asNonNegativeInteger(sceneRaw, 'scene', 'scene 必须是 scenes 的有效索引');
    if (index >= parsedScenes.length) {
      invalid('scene', `索引 ${index} 越界（scenes 数量 ${parsedScenes.length}）`, 'scene 必须是 scenes 的有效索引');
    }
    sceneIndex = index;
  } else if (parsedScenes.length > 0) {
    sceneIndex = 0;
  } else {
    sceneIndex = null;
  }

  let rootNodes: readonly number[];
  if (sceneIndex !== null) {
    const scene = parsedScenes[sceneIndex]!;
    for (const nodeIndex of scene.nodes) {
      if (parentIndex[nodeIndex] !== null) {
        invalid(
          `scenes[${sceneIndex}].nodes`,
          `节点 ${nodeIndex} 有父节点 nodes[${String(parentIndex[nodeIndex])}]，不能作为场景根节点`,
          'scene.nodes 只能引用没有父节点的根节点',
        );
      }
    }
    rootNodes = scene.nodes;
  } else {
    const roots: number[] = [];
    for (let i = 0; i < parsedNodes.length; i += 1) {
      if (parentIndex[i] === null) roots.push(i);
    }
    rootNodes = roots;
  }

  const nodes: GltfNode[] = parsedNodes.map((node) => ({
    index: node.index,
    ...(node.name === undefined ? {} : { name: node.name }),
    parentIndex: parentIndex[node.index]!,
    children: [...node.children],
    meshIndex: node.meshIndex,
    localMatrix: new Float32Array(node.localMatrix),
    worldMatrix: new Float32Array(worldMatrices[node.index]!),
  }));

  const instances: GltfInstance[] = [];
  const visitNode = (nodeIndex: number): void => {
    const node = parsedNodes[nodeIndex]!;
    if (node.meshIndex !== null) {
      const mesh = meshes[node.meshIndex]!;
      for (let primitiveIndex = 0; primitiveIndex < mesh.primitives.length; primitiveIndex += 1) {
        const primitive = mesh.primitives[primitiveIndex]!;
        const worldMatrix = new Float32Array(worldMatrices[nodeIndex]!);
        const normalMatrix = computeNormalMatrix(worldMatrix);
        instances.push({
          nodeIndex,
          ...(node.name === undefined ? {} : { name: node.name }),
          meshIndex: node.meshIndex,
          primitiveIndex,
          materialIndex: primitive.materialIndex,
          worldMatrix,
          normalMatrix,
        });
      }
    }
    for (const child of node.children) {
      visitNode(child);
    }
  };
  for (const root of rootNodes) {
    visitNode(root);
  }

  return {
    version: '2.0',
    ...(generator === undefined ? {} : { generator }),
    sceneIndex,
    nodes,
    meshes,
    instances,
    materials,
  };
}

function validateOptions(options: unknown): ParseGltfOptions {
  if (options === undefined) return {};
  if (!isRecord(options)) {
    invalid('options', '必须是对象', '传入 { buffers?: { [uri]: ArrayBuffer | ArrayBufferView } } 或省略');
  }
  return options as ParseGltfOptions;
}

/**
 * 解析 `.gltf` JSON（字符串或已解析的普通对象）。
 * 不修改输入对象；不读文件系统 / 网络；外部 buffer 需经 `options.buffers` 提供。
 */
export function parseGltfJson(
  json: string | Readonly<Record<string, unknown>>,
  options?: ParseGltfOptions,
): GltfAsset {
  const opts = validateOptions(options);
  let doc: unknown;
  if (typeof json === 'string') {
    try {
      doc = JSON.parse(json);
    } catch (error) {
      invalid(
        'gltf.json',
        `JSON 解析失败：${error instanceof Error ? error.message : String(error)}`,
        JSON_PARSE_HINT,
      );
    }
  } else {
    doc = json;
  }
  if (!isRecord(doc)) {
    invalid('gltf', 'glTF 根必须是 JSON 对象', JSON_PARSE_HINT);
  }
  return parseDocument(doc, null, opts);
}

/**
 * 解析 `.glb` 二进制（魔数 "glTF"、version 2、总长度；JSON chunk + 可选 BIN chunk）。
 * 不修改输入字节；外部 URI buffer 仍可通过 `options.buffers` 注入。
 */
export function parseGlb(
  bytes: ArrayBuffer | Uint8Array,
  options?: ParseGltfOptions,
): GltfAsset {
  const opts = validateOptions(options);
  const data = asBytes(bytes, 'glb', GLB_HINT);
  if (data.byteLength < 12) {
    invalid('glb.header', `长度 ${data.byteLength} 小于 12 字节头`, GLB_HINT);
  }
  const header = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const magic = header.getUint32(0, true);
  if (magic !== GLB_MAGIC) {
    invalid(
      'glb.header.magic',
      `魔数 0x${magic.toString(16)} 不是 "glTF"（0x46546c67）`,
      GLB_HINT,
    );
  }
  const version = header.getUint32(4, true);
  if (version !== 2) {
    unsupported(
      'glb.header.version',
      `GLB version ${version}`,
      '仅支持 glTF 2.0（GLB version === 2）',
    );
  }
  const totalLength = header.getUint32(8, true);
  if (totalLength !== data.byteLength) {
    invalid(
      'glb.header.length',
      `头部声明长度 ${totalLength} 与实际字节数 ${data.byteLength} 不一致`,
      GLB_HINT,
    );
  }

  let offset = 12;
  let chunkIndex = 0;
  let jsonBytes: Uint8Array | null = null;
  let binBytes: Uint8Array | null = null;
  while (offset < totalLength) {
    if (offset + 8 > totalLength) {
      invalid(`glb.chunks[${chunkIndex}]`, 'chunk 头被截断', GLB_HINT);
    }
    const chunkLength = header.getUint32(offset, true);
    const chunkType = header.getUint32(offset + 4, true);
    const dataStart = offset + 8;
    if (chunkLength % 4 !== 0) {
      invalid(
        `glb.chunks[${chunkIndex}].length`,
        `chunk 长度 ${chunkLength} 未按 4 字节对齐`,
        GLB_HINT,
      );
    }
    if (chunkLength > totalLength - dataStart) {
      invalid(
        `glb.chunks[${chunkIndex}].length`,
        `chunk 长度 ${chunkLength} 超出文件剩余字节 ${totalLength - dataStart}`,
        GLB_HINT,
      );
    }
    const chunkData = data.subarray(dataStart, dataStart + chunkLength);
    if (chunkIndex === 0) {
      if (chunkType !== GLB_JSON_CHUNK_TYPE) {
        invalid(
          'glb.chunks[0].type',
          `第一个 chunk 类型 0x${chunkType.toString(16)} 不是 JSON（0x4e4f534a）`,
          GLB_HINT,
        );
      }
      jsonBytes = chunkData;
    } else if (chunkIndex === 1 && chunkType === GLB_BIN_CHUNK_TYPE) {
      binBytes = chunkData;
    } else {
      invalid(
        `glb.chunks[${chunkIndex}].type`,
        `不支持的 chunk 类型 0x${chunkType.toString(16)}（仅支持 JSON 后跟可选 BIN，且最多 2 个 chunk）`,
        GLB_HINT,
      );
    }
    offset = dataStart + chunkLength;
    chunkIndex += 1;
  }
  if (offset !== totalLength) {
    invalid('glb.chunks', 'chunk 总长度与头部声明不一致', GLB_HINT);
  }
  if (jsonBytes === null) {
    invalid('glb.chunks', '缺少 JSON chunk', GLB_HINT);
  }
  const jsonText = decodeUtf8(jsonBytes, 'glb.chunks[0]');
  let doc: unknown;
  try {
    doc = JSON.parse(jsonText);
  } catch (error) {
    invalid(
      'glb.chunks[0]',
      `JSON chunk 解析失败：${error instanceof Error ? error.message : String(error)}`,
      GLB_HINT,
    );
  }
  if (!isRecord(doc)) {
    invalid('glb.chunks[0]', 'JSON chunk 根必须是对象', GLB_HINT);
  }
  return parseDocument(doc, binBytes, opts);
}

/**
 * 统一入口：字符串按 `.gltf` JSON 解析；字节以 GLB 魔数区分 `.glb` 与 UTF-8 JSON。
 */
export function loadGltf(
  input: string | ArrayBuffer | Uint8Array,
  options?: ParseGltfOptions,
): GltfAsset {
  if (typeof input === 'string') {
    return parseGltfJson(input, options);
  }
  if (input instanceof ArrayBuffer || input instanceof Uint8Array || ArrayBuffer.isView(input)) {
    const bytes = asBytes(input, 'gltf', '传入 .gltf JSON 字符串或 .glb 字节（ArrayBuffer / Uint8Array）');
    if (
      bytes.byteLength >= 4 &&
      bytes[0] === 0x67 &&
      bytes[1] === 0x6c &&
      bytes[2] === 0x54 &&
      bytes[3] === 0x46
    ) {
      return parseGlb(bytes, options);
    }
    const text = decodeUtf8(bytes, 'gltf');
    return parseGltfJson(text, options);
  }
  invalid(
    'gltf',
    `输入类型必须是 string / ArrayBuffer / Uint8Array，收到 ${typeof input}`,
    '传入 .gltf JSON 字符串或 .glb 字节（ArrayBuffer / Uint8Array）',
  );
}

/** `loadGltf` 的别名。 */
export function parseGltf(
  input: string | ArrayBuffer | Uint8Array,
  options?: ParseGltfOptions,
): GltfAsset {
  return loadGltf(input, options);
}
