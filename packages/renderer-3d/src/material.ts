/**
 * 3D 受光材质、光照数据与 UBO 打包（后端无关，纯数据）。
 *
 * Uniform 布局（与 `assets/shaders/mesh-lit.wgsl` 的 std140 布局严格一致，小端写入）：
 *
 * SceneGlobals（128 字节，group 0 binding 0）：
 *   0   viewProjection  mat4x4<f32>  (16 floats / 64 bytes)
 *   64  cameraPosition  vec4<f32>    (w = 1)
 *   80  lightDirection  vec4<f32>    (单位向量，从表面指向光源；w = 0)
 *   96  lightColor      vec4<f32>    (线性 RGB；w = 1)
 *   112 ambientColor    vec4<f32>    (线性 RGB；w = 1)
 *
 * ObjectUniforms（160 字节，group 1 binding 0）：
 *   0   model           mat4x4<f32>
 *   64  normalMatrix    mat4x4<f32>  (模型左上 3x3 的逆转置，末行/末列 0,0,0,1)
 *   128 baseColor       vec4<f32>    (线性 RGBA)
 *   144 params          vec4<f32>    (x = emissive 标量；y/z/w = 0)
 *
 * 光照公式（与 WGSL 一致）：
 *   N = normalize(worldNormal)
 *   L = normalize(lightDirection)            // 从表面指向光源
 *   diffuse = max(dot(N, L), 0)
 *   lighting = ambientColor + lightColor * diffuse
 *   rgb = clamp(baseColor.rgb * lighting + baseColor.rgb * emissive, 0, 1)
 *   a   = clamp(baseColor.a, 0, 1)
 */

import { assertMat4, type Mat4, type Vec3 } from './math3d';
import { vec3Normalize } from './math3d';
import {
  assertFiniteNumber,
  assertNonNegativeFinite,
  invalidArgument,
  isRecord,
} from './validation';

export type RGB = readonly [number, number, number];
export type RGBA = readonly [number, number, number, number];

export const SCENE_GLOBALS_BYTES = 128;
export const OBJECT_UNIFORMS_BYTES = 160;
export const SCENE_GLOBALS_BINDING = Object.freeze({ group: 0, binding: 0 });
export const OBJECT_UNIFORMS_BINDING = Object.freeze({ group: 1, binding: 0 });

export const SCENE_GLOBALS_LAYOUT = Object.freeze({
  byteLength: SCENE_GLOBALS_BYTES,
  viewProjection: Object.freeze({ offsetBytes: 0, floatOffset: 0, components: 16 }),
  cameraPosition: Object.freeze({ offsetBytes: 64, floatOffset: 16, components: 4 }),
  lightDirection: Object.freeze({ offsetBytes: 80, floatOffset: 20, components: 4 }),
  lightColor: Object.freeze({ offsetBytes: 96, floatOffset: 24, components: 4 }),
  ambientColor: Object.freeze({ offsetBytes: 112, floatOffset: 28, components: 4 }),
});

export const OBJECT_UNIFORMS_LAYOUT = Object.freeze({
  byteLength: OBJECT_UNIFORMS_BYTES,
  model: Object.freeze({ offsetBytes: 0, floatOffset: 0, components: 16 }),
  normalMatrix: Object.freeze({ offsetBytes: 64, floatOffset: 16, components: 16 }),
  baseColor: Object.freeze({ offsetBytes: 128, floatOffset: 32, components: 4 }),
  params: Object.freeze({ offsetBytes: 144, floatOffset: 36, components: 4 }),
});

export interface MeshLitMaterial {
  /** 线性 RGBA 基色；缺省 `[1, 1, 1, 1]`。各分量有限且 >= 0；输出时 clamp 到 [0,1]。 */
  readonly baseColor?: RGBA;
  /** 自发光标量（加到 baseColor.rgb 上）；缺省 0，必须有限且 >= 0。 */
  readonly emissive?: number;
}

/** `MeshLitMaterial` 的别名（数据描述符）。 */
export type LitMaterialDesc = MeshLitMaterial;

export interface ResolvedMeshLitMaterial {
  readonly baseColor: RGBA;
  readonly emissive: number;
}

const MATERIAL_HINT =
  'MeshLitMaterial 形如 { baseColor?: [r,g,b,a], emissive?: number }；颜色分量有限且 >= 0，emissive 有限且 >= 0';
const SCENE_HINT =
  'SceneUniformData 需要 viewProjection (Float32Array 16)、cameraPosition (Vec3)、lightDirection (Vec3)、lightColor / ambientColor ([r,g,b])';

function assertRGB(value: unknown, what: string, hint: string): RGB {
  if (!Array.isArray(value) || value.length !== 3) {
    invalidArgument(`${what} 必须是 [r, g, b] 三个有限数字`, hint);
  }
  return [
    assertNonNegativeFinite(value[0], `${what}[0]`, hint),
    assertNonNegativeFinite(value[1], `${what}[1]`, hint),
    assertNonNegativeFinite(value[2], `${what}[2]`, hint),
  ];
}

function assertRGBA(value: unknown, what: string, hint: string): RGBA {
  if (!Array.isArray(value) || value.length !== 4) {
    invalidArgument(`${what} 必须是 [r, g, b, a] 四个有限数字`, hint);
  }
  return [
    assertNonNegativeFinite(value[0], `${what}[0]`, hint),
    assertNonNegativeFinite(value[1], `${what}[1]`, hint),
    assertNonNegativeFinite(value[2], `${what}[2]`, hint),
    assertNonNegativeFinite(value[3], `${what}[3]`, hint),
  ];
}

function assertFreshVec3(value: unknown, what: string, hint: string): Vec3 {
  if (!Array.isArray(value) || value.length !== 3) {
    invalidArgument(`${what} 必须是 [x, y, z] 三个有限数字`, hint);
  }
  return [
    assertFiniteNumber(value[0], `${what}[0]`, hint),
    assertFiniteNumber(value[1], `${what}[1]`, hint),
    assertFiniteNumber(value[2], `${what}[2]`, hint),
  ];
}

/** 校验并补齐材质默认值（不修改输入）。 */
export function resolveMeshLitMaterial(material?: MeshLitMaterial): ResolvedMeshLitMaterial {
  if (material === undefined) {
    return { baseColor: [1, 1, 1, 1], emissive: 0 };
  }
  if (!isRecord(material)) {
    invalidArgument('MeshLitMaterial 必须是对象', MATERIAL_HINT);
  }
  const raw = material as unknown as Readonly<Record<string, unknown>>;
  const baseColor =
    raw['baseColor'] === undefined
      ? ([1, 1, 1, 1] as RGBA)
      : assertRGBA(raw['baseColor'], 'MeshLitMaterial.baseColor', MATERIAL_HINT);
  const emissive =
    raw['emissive'] === undefined
      ? 0
      : assertNonNegativeFinite(raw['emissive'], 'MeshLitMaterial.emissive', MATERIAL_HINT);
  return { baseColor, emissive };
}

export interface SceneUniformData {
  readonly viewProjection: Mat4;
  readonly cameraPosition: Vec3;
  readonly lightDirection: Vec3;
  readonly lightColor: RGB;
  readonly ambientColor: RGB;
}

export interface ObjectUniformData {
  readonly model: Mat4;
  readonly normalMatrix: Mat4;
  readonly baseColor?: RGBA;
  readonly emissive?: number;
}

function bytesView(length: number): { readonly bytes: Uint8Array; readonly view: DataView } {
  const buffer = new ArrayBuffer(length);
  return { bytes: new Uint8Array(buffer), view: new DataView(buffer) };
}

function writeFloat(view: DataView, offsetBytes: number, value: number): void {
  view.setFloat32(offsetBytes, value, true);
}

function writeVec4LE(view: DataView, offsetBytes: number, v: readonly [number, number, number, number]): void {
  writeFloat(view, offsetBytes + 0, v[0]);
  writeFloat(view, offsetBytes + 4, v[1]);
  writeFloat(view, offsetBytes + 8, v[2]);
  writeFloat(view, offsetBytes + 12, v[3]);
}

function writeMat4LE(view: DataView, offsetBytes: number, m: Mat4): void {
  for (let i = 0; i < 16; i += 1) {
    writeFloat(view, offsetBytes + i * 4, m[i]!);
  }
}

/**
 * 翻转 view-projection 矩阵的 clip.y 行（列主序 m[1], m[5], m[9], m[13]）。
 *
 * mesh-lit 相机的投影遵循 WebGPU NDC（y=+1 为屏幕顶部，见 math3d.mat4Perspective）。
 * naga 为 GLSL ES 3.00 生成 `gl_Position.yz = (-y, z*2-w)`，会把 y 翻转并把 z 从
 * [0,1] 重映射到 GL 的 [-1,1]。因此：
 * - WGSL 变体（原生 WebGPU）：viewProjection 原样写入，y=+1 顶部正确；
 * - GLSL 变体（WebGL2，经 naga 翻转）：必须先翻转 clip.y 行，抵消 naga 的 y 翻转，
 *   否则 3D 场景上下镜像；同时翻转恢复被 y 翻转反转的三角形绕序，使后端固定的
 *   frontFace(CCW) 与 cullMode='back' 正确（否则正面被当背面剔除）。
 *
 * 返回新数组，不修改相机矩阵；与 @ventogame/renderer-2d 的 flipClipY 对称，只是
 * 施加的变体相反（2D 相机输出 GL 约定故翻 WGSL，3D 相机输出 WebGPU 约定故翻 GLSL）。
 */
export function flipClipYRow(matrix: Mat4): Mat4 {
  assertMat4(matrix, 'flipClipYRow.matrix');
  const out = new Float32Array(16);
  for (let i = 0; i < 16; i += 1) out[i] = matrix[i]!;
  out[1] = -out[1]!;
  out[5] = -out[5]!;
  out[9] = -out[9]!;
  out[13] = -out[13]!;
  return out;
}

/**
 * 打包 SceneGlobals UBO（128 字节，显式小端 float32）。
 * `lightDirection` 内部归一化（零向量抛 `INVALID_ARGUMENT`）。
 */
export function packSceneUniforms(data: SceneUniformData): Uint8Array {
  if (!isRecord(data)) {
    invalidArgument('packSceneUniforms 需要 SceneUniformData 对象', SCENE_HINT);
  }
  const raw = data as unknown as Readonly<Record<string, unknown>>;
  const viewProjection = assertMat4(raw['viewProjection'], 'SceneUniformData.viewProjection');
  const cameraPosition = assertFreshVec3(raw['cameraPosition'], 'SceneUniformData.cameraPosition', SCENE_HINT);
  const lightDirection = vec3Normalize(
    assertFreshVec3(raw['lightDirection'], 'SceneUniformData.lightDirection', SCENE_HINT),
  );
  const lightColor = assertRGB(raw['lightColor'], 'SceneUniformData.lightColor', SCENE_HINT);
  const ambientColor = assertRGB(raw['ambientColor'], 'SceneUniformData.ambientColor', SCENE_HINT);

  const { bytes, view } = bytesView(SCENE_GLOBALS_BYTES);
  writeMat4LE(view, SCENE_GLOBALS_LAYOUT.viewProjection.offsetBytes, viewProjection);
  writeVec4LE(view, SCENE_GLOBALS_LAYOUT.cameraPosition.offsetBytes, [
    cameraPosition[0],
    cameraPosition[1],
    cameraPosition[2],
    1,
  ]);
  writeVec4LE(view, SCENE_GLOBALS_LAYOUT.lightDirection.offsetBytes, [
    lightDirection[0],
    lightDirection[1],
    lightDirection[2],
    0,
  ]);
  writeVec4LE(view, SCENE_GLOBALS_LAYOUT.lightColor.offsetBytes, [
    lightColor[0],
    lightColor[1],
    lightColor[2],
    1,
  ]);
  writeVec4LE(view, SCENE_GLOBALS_LAYOUT.ambientColor.offsetBytes, [
    ambientColor[0],
    ambientColor[1],
    ambientColor[2],
    1,
  ]);
  return bytes;
}

/** 打包 ObjectUniforms UBO（160 字节，显式小端 float32）。 */
export function packObjectUniforms(data: ObjectUniformData): Uint8Array {
  if (!isRecord(data)) {
    invalidArgument('packObjectUniforms 需要 ObjectUniformData 对象', '传入 { model, normalMatrix, baseColor?, emissive? }');
  }
  const raw = data as unknown as Readonly<Record<string, unknown>>;
  const model = assertMat4(raw['model'], 'ObjectUniformData.model');
  const normalMatrix = assertMat4(raw['normalMatrix'], 'ObjectUniformData.normalMatrix');
  const baseColor =
    raw['baseColor'] === undefined
      ? ([1, 1, 1, 1] as RGBA)
      : assertRGBA(raw['baseColor'], 'ObjectUniformData.baseColor', MATERIAL_HINT);
  const emissive =
    raw['emissive'] === undefined
      ? 0
      : assertNonNegativeFinite(raw['emissive'], 'ObjectUniformData.emissive', MATERIAL_HINT);

  const { bytes, view } = bytesView(OBJECT_UNIFORMS_BYTES);
  writeMat4LE(view, OBJECT_UNIFORMS_LAYOUT.model.offsetBytes, model);
  writeMat4LE(view, OBJECT_UNIFORMS_LAYOUT.normalMatrix.offsetBytes, normalMatrix);
  writeVec4LE(view, OBJECT_UNIFORMS_LAYOUT.baseColor.offsetBytes, baseColor);
  writeVec4LE(view, OBJECT_UNIFORMS_LAYOUT.params.offsetBytes, [emissive, 0, 0, 0]);
  return bytes;
}

export interface LambertLightingInput {
  readonly normal: Vec3;
  readonly lightDirection: Vec3;
  readonly lightColor: RGB;
  readonly ambientColor: RGB;
  readonly baseColor: RGBA;
  readonly emissive?: number;
}

function clamp01(value: number): number {
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

/**
 * CPU 版 Lambert 光照公式（与 `assets/shaders/mesh-lit.wgsl` 一致，供测试 / 工具对照）：
 * `rgb = clamp(baseColor.rgb * (ambient + lightColor * max(dot(N, L), 0)) + baseColor.rgb * emissive, 0, 1)`，
 * `a = clamp(baseColor.a, 0, 1)`。`lightDirection` 是「从表面指向光源」的方向。
 */
export function computeLambertColor(input: LambertLightingInput): RGBA {
  if (!isRecord(input)) {
    invalidArgument('computeLambertColor 需要输入对象', '传入 { normal, lightDirection, lightColor, ambientColor, baseColor, emissive? }');
  }
  const raw = input as unknown as Readonly<Record<string, unknown>>;
  const normal = vec3Normalize(assertFreshVec3(raw['normal'], 'normal', 'normal 必须是非零有限 Vec3'));
  const lightDirection = vec3Normalize(
    assertFreshVec3(raw['lightDirection'], 'lightDirection', 'lightDirection（从表面指向光源）必须是非零有限 Vec3'),
  );
  const lightColor = assertRGB(raw['lightColor'], 'lightColor', 'lightColor 为线性 RGB，有限且 >= 0');
  const ambientColor = assertRGB(raw['ambientColor'], 'ambientColor', 'ambientColor 为线性 RGB，有限且 >= 0');
  const baseColor = assertRGBA(raw['baseColor'], 'baseColor', MATERIAL_HINT);
  const emissive =
    raw['emissive'] === undefined
      ? 0
      : assertNonNegativeFinite(raw['emissive'], 'emissive', MATERIAL_HINT);

  const dot = Math.max(
    0,
    normal[0] * lightDirection[0] + normal[1] * lightDirection[1] + normal[2] * lightDirection[2],
  );
  const lr = ambientColor[0] + lightColor[0] * dot;
  const lg = ambientColor[1] + lightColor[1] * dot;
  const lb = ambientColor[2] + lightColor[2] * dot;
  return [
    clamp01(baseColor[0] * lr + baseColor[0] * emissive),
    clamp01(baseColor[1] * lg + baseColor[1] * emissive),
    clamp01(baseColor[2] * lb + baseColor[2] * emissive),
    clamp01(baseColor[3]),
  ];
}
