/**
 * `MeshLitRenderer`：3D 受光网格渲染器（后端无关，仅经统一 `GraphicsDevice` API）。
 *
 * 职责：
 * - 构造时校验 shader / 设备限制，创建 vertex / fragment shader、group 0（SceneGlobals）
 *   与 group 1（ObjectUniforms）两个 BindGroupLayout、depth render pipeline（顶点布局
 *   slot 0 stride 32；`cullMode` 缺省 back；`depthTest` / `depthWrite` 在 depthFormat 非空时
 *   为 true；`blend` 缺省 none；sampleCount 1）以及场景 UBO（128 字节）与场景 BindGroup；
 * - `render(pass, scene, objects)`：写入一次场景 UBO（viewProjection / cameraPosition /
 *   normalized lightDirection / lightColor / ambientColor），按对象顺序逐物体写入
 *   ObjectUniforms（model / normalMatrix / baseColor / emissive）并 `drawIndexed`；
 *   不透明物体按提交顺序绘制，由深度测试处理遮挡；
 * - 每对象 UBO + BindGroup 按最大 `maxObjects` 预算**按需池化**（不在每帧重复分配）；
 *   超过预算明确报 `INVALID_ARGUMENT`（不静默截断）；
 * - 构造失败 / 池扩容失败显式清理已创建自有资源；`dispose()` 幂等销毁全部自有句柄
 *   （pipeline / layouts / shaders / scene buffer / bind group / 对象 UBO 与 bind group），
 *   **不销毁**调用方 `MeshGpuResource` 与 device；
 * - `getStats()` 返回累计统计（objects / drawCalls / vertices / triangles / uniformUploads /
 *   renderCalls / disposed）；dispose 后仍可查询，render 抛 `INVALID_STATE`。
 *
 * 约束：不按后端名分支，不直接调用 GL / WebGPU API；不写文件系统；不依赖调用方 Mesh
 * 的释放时机；不吞掉设备抛出的错误。
 */

import { EngineError } from '@ventogame/core';
import type {
  BindGroupHandle,
  BindGroupLayoutHandle,
  BlendMode,
  BufferHandle,
  CullMode,
  DepthFormat,
  GraphicsDevice,
  PassEncoder,
  PipelineHandle,
  PixelFormat,
  ResourceHandle,
  ShaderHandle,
  ShaderStage,
} from '@ventogame/graphics';

import {
  assertMat4,
  assertQuat,
  assertVec3,
  computeNormalMatrix,
  mat4Compose,
  mat4Identity,
  PerspectiveCamera3D,
  type Mat4,
  type Quat,
  type Vec3,
} from './math3d';
import {
  assertFiniteNumber,
  assertNonNegativeFinite,
  assertPositiveInteger,
  capabilityUnavailable,
  invalidArgument,
  isRecord,
} from './validation';
import {
  MESH_VERTEX_LAYOUT,
  MESH_VERTEX_STRIDE_BYTES,
  MeshGpuResource,
} from './mesh';
import {
  flipClipYRow,
  OBJECT_UNIFORMS_BYTES,
  OBJECT_UNIFORMS_LAYOUT,
  packObjectUniforms,
  packSceneUniforms,
  resolveMeshLitMaterial,
  SCENE_GLOBALS_BYTES,
  SCENE_GLOBALS_LAYOUT,
  type MeshLitMaterial,
  type RGB,
  type SceneUniformData,
} from './material';
import {
  normalizeMeshLitShader,
  type MeshLitShader,
} from './shader';

export interface DirectionalLight {
  /** 从表面**指向光源**的向量（内部归一化；零向量非法）。 */
  readonly direction: Vec3;
  /** 线性 RGB 光色（有限且 >= 0）。 */
  readonly color: RGB;
}

export interface AmbientLight {
  /** 线性 RGB 环境光颜色（有限且 >= 0）。 */
  readonly color: RGB;
}

export interface MeshTransform {
  readonly position?: Vec3;
  readonly rotation?: Quat;
  /** 三轴缩放或统一标量缩放；缺省 `[1, 1, 1]`。零 / 奇异缩放会导致 normalMatrix 计算失败。 */
  readonly scale?: Vec3 | number;
}

export interface MeshLitScene {
  readonly camera: PerspectiveCamera3D;
  readonly light: DirectionalLight;
  readonly ambient: AmbientLight;
}

export interface MeshLitObject {
  readonly mesh: MeshGpuResource;
  readonly material?: MeshLitMaterial;
  /** TRS 变换；与 `model` 互斥（同时提供报 `INVALID_ARGUMENT`）。 */
  readonly transform?: MeshTransform;
  /** 直接指定列主序模型矩阵；与 `transform` 互斥。 */
  readonly model?: Mat4;
}

export interface MeshLitRendererOptions {
  readonly shader: MeshLitShader;
  readonly label?: string;
  /** 管线颜色格式；缺省 `'RGBA8'`。 */
  readonly colorFormat?: PixelFormat;
  /** 管线深度格式；缺省 `'Depth24'`；传 `null` 关闭深度测试与写入。 */
  readonly depthFormat?: DepthFormat | null;
  /** 混合模式；缺省 `'none'`（不透明）。 */
  readonly blend?: BlendMode;
  /** 剔除模式；缺省 `'back'`（CCW 正面）。 */
  readonly cullMode?: CullMode;
  /** 单帧最多对象数（对象 UBO / BindGroup 池预算）；缺省 256，必须为正安全整数。 */
  readonly maxObjects?: number;
}

/** 单次 `render()` 的统计。 */
export interface MeshRenderStats {
  /** 本次提交的对象数。 */
  readonly objects: number;
  /** 实际 `drawIndexed` 次数（每个对象一次）。 */
  readonly drawCalls: number;
  /** 本次提交的顶点数（各对象 `mesh.vertexCount` 之和）。 */
  readonly vertices: number;
  /** 本次提交的三角形数（各对象 `mesh.triangleCount` 之和）。 */
  readonly triangles: number;
  /** 本次 `device.writeBuffer` 上传次数（场景 UBO 1 次 + 每对象 1 次）。 */
  readonly uniformUploads: number;
}

/** `getStats()` 累计统计快照（dispose 后仍可查询）。 */
export interface MeshRendererStats extends MeshRenderStats {
  readonly renderCalls: number;
  readonly disposed: boolean;
}

interface PreparedObject {
  readonly mesh: MeshGpuResource;
  readonly bytes: Uint8Array;
}

const DEFAULT_MAX_OBJECTS = 256;

const DEVICE_HINT = '传入符合 GraphicsDevice 接口的设备实现实例';
const OPTIONS_HINT =
  '传入 { shader, label?, colorFormat?, depthFormat?, blend?, cullMode?, maxObjects? }';
const PASS_HINT = '在 FrameEncoder.beginPass(...) 返回的 PassEncoder 上调用 render(pass, scene, objects)';
const SCENE_HINT =
  'scene 必须为 { camera: PerspectiveCamera3D, light: { direction: Vec3, color: [r,g,b] }, ambient: { color: [r,g,b] } }';
const OBJECT_HINT =
  'objects 每项必须为 { mesh: MeshGpuResource, material?, transform? | model? }';
const DISPOSED_HINT =
  'MeshLitRenderer 已 dispose；重新创建渲染器，或检查资源生命周期调用顺序';
const MAX_OBJECTS_HINT =
  'maxObjects 是对象 UBO / BindGroup 池预算；请降低单帧对象数或构造时增大 maxObjects';

function isShaderStageArray(value: unknown): value is readonly ShaderStage[] {
  return Array.isArray(value) && value.every((item) => item === 'vertex' || item === 'fragment');
}

function hasUniformBlock(
  bindings: { readonly uniformBlocks: readonly { readonly group: number; readonly binding: number }[] } | undefined,
  group: number,
  binding: number,
): boolean {
  if (bindings === undefined) return false;
  return bindings.uniformBlocks.some((block) => block.group === group && block.binding === binding);
}

function resolveBlockVisibility(shader: MeshLitShader, group: number, binding: number): readonly ShaderStage[] {
  if (shader.vertexBindings === undefined || shader.fragmentBindings === undefined) {
    // WGSL 变体不携带 meta：保守声明两阶段均可见。
    return ['vertex', 'fragment'];
  }
  const stages: ShaderStage[] = [];
  if (hasUniformBlock(shader.vertexBindings, group, binding)) stages.push('vertex');
  if (hasUniformBlock(shader.fragmentBindings, group, binding)) stages.push('fragment');
  if (stages.length === 0 || !isShaderStageArray(stages)) {
    return ['vertex', 'fragment'];
  }
  return stages;
}

function readRGB(value: unknown, what: string, hint: string): RGB {
  if (!Array.isArray(value) || value.length !== 3) {
    invalidArgument(`${what} 必须是 [r, g, b] 三个有限数字`, hint);
  }
  return [
    assertNonNegativeFinite(value[0], `${what}[0]`, hint),
    assertNonNegativeFinite(value[1], `${what}[1]`, hint),
    assertNonNegativeFinite(value[2], `${what}[2]`, hint),
  ];
}

function buildSceneData(scene: unknown): SceneUniformData {
  if (!isRecord(scene)) {
    invalidArgument('render 的 scene 必须是 MeshLitScene 对象', SCENE_HINT);
  }
  const camera = scene['camera'];
  if (!(camera instanceof PerspectiveCamera3D)) {
    invalidArgument(
      'scene.camera 必须是 PerspectiveCamera3D 实例',
      '传入 new PerspectiveCamera3D({ position, target, fovY, aspect, near, far })',
    );
  }
  const light = scene['light'];
  if (!isRecord(light)) {
    invalidArgument('scene.light 必须是 { direction, color } 对象', SCENE_HINT);
  }
  const lightDirection = assertVec3(
    light['direction'],
    'scene.light.direction',
    'light.direction 是从表面指向光源的非零有限 Vec3',
  );
  const lightColor = readRGB(light['color'], 'scene.light.color', 'light.color 是线性 RGB，分量有限且 >= 0');
  const ambient = scene['ambient'];
  if (!isRecord(ambient)) {
    invalidArgument('scene.ambient 必须是 { color } 对象', SCENE_HINT);
  }
  const ambientColor = readRGB(
    ambient['color'],
    'scene.ambient.color',
    'ambient.color 是线性 RGB，分量有限且 >= 0',
  );
  return {
    viewProjection: camera.getViewProjectionMatrix(),
    cameraPosition: camera.position,
    lightDirection,
    lightColor,
    ambientColor,
  };
}

function resolveScale(value: unknown, what: string): Vec3 {
  if (typeof value === 'number') {
    const scalar = assertFiniteNumber(value, what, 'scale 可以是有限标量或 [x,y,z] 三元组');
    return [scalar, scalar, scalar];
  }
  return assertVec3(value, what, 'scale 可以是有限标量或 [x,y,z] 三元组');
}

function resolveObjectModel(
  modelRaw: unknown,
  transformRaw: unknown,
  index: number,
): Mat4 {
  if (modelRaw !== undefined && transformRaw !== undefined) {
    invalidArgument(
      `objects[${index}] 不能同时提供 model 与 transform`,
      '二选一：直接传 model 列主序 Mat4，或传 transform { position, rotation, scale }',
    );
  }
  if (modelRaw !== undefined) {
    return assertMat4(modelRaw, `objects[${index}].model`);
  }
  if (transformRaw === undefined) {
    return mat4Identity();
  }
  if (!isRecord(transformRaw)) {
    invalidArgument(`objects[${index}].transform 必须是对象`, '传入 { position?, rotation?, scale? }');
  }
  const position =
    transformRaw['position'] === undefined
      ? ([0, 0, 0] as Vec3)
      : assertVec3(transformRaw['position'], `objects[${index}].transform.position`, 'position 是有限 Vec3');
  const rotation =
    transformRaw['rotation'] === undefined
      ? ([0, 0, 0, 1] as Quat)
      : assertQuat(transformRaw['rotation'], `objects[${index}].transform.rotation`, 'rotation 是四元数 [x,y,z,w]');
  const scale =
    transformRaw['scale'] === undefined
      ? ([1, 1, 1] as Vec3)
      : resolveScale(transformRaw['scale'], `objects[${index}].transform.scale`);
  return mat4Compose(position, rotation, scale);
}

export class MeshLitRenderer {
  private readonly device: GraphicsDevice;
  private readonly label: string;
  private readonly maxObjects: number;
  /** GLSL ES 3.00 变体经 naga 翻转 y；写入场景 UBO 前需 flip clip.y 行抵消（见 material.flipClipYRow）。 */
  private readonly flipsClipY: boolean;
  private readonly vertexShader: ShaderHandle;
  private readonly fragmentShader: ShaderHandle;
  private readonly sceneLayout: BindGroupLayoutHandle;
  private readonly objectLayout: BindGroupLayoutHandle;
  private readonly pipeline: PipelineHandle;
  private readonly sceneBuffer: BufferHandle;
  private readonly sceneBindGroup: BindGroupHandle;
  private readonly objectBuffers: BufferHandle[] = [];
  private readonly objectBindGroups: BindGroupHandle[] = [];
  private readonly totals = {
    renderCalls: 0,
    objects: 0,
    drawCalls: 0,
    vertices: 0,
    triangles: 0,
    uniformUploads: 0,
  };
  private disposedFlag = false;

  constructor(device: GraphicsDevice, options: MeshLitRendererOptions) {
    if (
      !isRecord(device) ||
      typeof device['createShader'] !== 'function' ||
      typeof device['createRenderPipeline'] !== 'function' ||
      typeof device['createBindGroupLayout'] !== 'function' ||
      typeof device['createBindGroup'] !== 'function' ||
      typeof device['createBuffer'] !== 'function' ||
      typeof device['writeBuffer'] !== 'function' ||
      typeof device['destroy'] !== 'function' ||
      !isRecord(device['limits'])
    ) {
      invalidArgument('MeshLitRenderer 的 device 必须是 GraphicsDevice', DEVICE_HINT);
    }
    if (!isRecord(options)) {
      invalidArgument('MeshLitRenderer 的 options 必须是对象', OPTIONS_HINT);
    }
    const raw = options as unknown as Readonly<Record<string, unknown>>;
    const shader = normalizeMeshLitShader(raw['shader']);

    const rawLabel = raw['label'];
    if (rawLabel !== undefined && typeof rawLabel !== 'string') {
      invalidArgument('options.label 必须是字符串', OPTIONS_HINT);
    }
    const label =
      rawLabel === undefined || rawLabel.trim().length === 0 ? 'mesh-lit' : rawLabel;

    const rawColorFormat = raw['colorFormat'];
    if (rawColorFormat !== undefined && typeof rawColorFormat !== 'string') {
      invalidArgument('options.colorFormat 必须是像素格式字符串', '例如 "RGBA8"');
    }
    const colorFormat = (rawColorFormat === undefined ? 'RGBA8' : rawColorFormat) as PixelFormat;

    const rawDepthFormat = raw['depthFormat'];
    if (rawDepthFormat !== undefined && rawDepthFormat !== null && typeof rawDepthFormat !== 'string') {
      invalidArgument('options.depthFormat 必须是深度格式字符串或 null', '缺省 "Depth24"；null 关闭深度');
    }
    const depthFormat =
      rawDepthFormat === undefined ? ('Depth24' as DepthFormat) : (rawDepthFormat as DepthFormat | null);
    const depthEnabled = depthFormat !== null;

    const rawBlend = raw['blend'];
    if (rawBlend !== undefined && typeof rawBlend !== 'string') {
      invalidArgument('options.blend 必须是 BlendMode 字符串', '可用值：none / alpha / additive');
    }
    const blend = (rawBlend === undefined ? 'none' : rawBlend) as BlendMode;

    const rawCullMode = raw['cullMode'];
    if (rawCullMode !== undefined && typeof rawCullMode !== 'string') {
      invalidArgument('options.cullMode 必须是 CullMode 字符串', '可用值：none / front / back');
    }
    const cullMode = (rawCullMode === undefined ? 'back' : rawCullMode) as CullMode;

    const rawMaxObjects = raw['maxObjects'];
    const maxObjects =
      rawMaxObjects === undefined
        ? DEFAULT_MAX_OBJECTS
        : assertPositiveInteger(rawMaxObjects, 'options.maxObjects', MAX_OBJECTS_HINT);

    const limits = device.limits;
    if (limits.maxBindGroups < 2) {
      capabilityUnavailable(
        `MeshLitRenderer 需要至少 2 个 BindGroup 槽位，当前 maxBindGroups=${String(limits.maxBindGroups)}`,
        '使用支持至少 2 个 BindGroup 的设备（L0 基线）',
        { required: 2, maxBindGroups: limits.maxBindGroups },
      );
    }
    const requiredBlockBytes = Math.max(SCENE_GLOBALS_BYTES, OBJECT_UNIFORMS_BYTES);
    if (limits.maxUniformBlockSize < requiredBlockBytes) {
      capabilityUnavailable(
        `MeshLitRenderer 需要 maxUniformBlockSize >= ${requiredBlockBytes}，当前 ${String(limits.maxUniformBlockSize)}`,
        '使用具备足够 uniform block 大小的设备',
        { required: requiredBlockBytes, maxUniformBlockSize: limits.maxUniformBlockSize },
      );
    }
    if (limits.maxVertexBufferArrayStride < MESH_VERTEX_STRIDE_BYTES) {
      capabilityUnavailable(
        `MeshLitRenderer 需要 maxVertexBufferArrayStride >= ${MESH_VERTEX_STRIDE_BYTES}，当前 ${String(limits.maxVertexBufferArrayStride)}`,
        '使用具备足够顶点步进上限的设备',
        { required: MESH_VERTEX_STRIDE_BYTES, maxVertexBufferArrayStride: limits.maxVertexBufferArrayStride },
      );
    }

    this.device = device;
    this.label = label;
    this.maxObjects = maxObjects;
    this.flipsClipY = shader.language === 'glsl-es-300';

    const created: ResourceHandle[] = [];
    const track = <T extends ResourceHandle>(handle: T): T => {
      created.push(handle);
      return handle;
    };
    try {
      this.vertexShader = track(
        device.createShader({
          label: `${label}:vertex`,
          language: shader.language,
          stage: 'vertex',
          code: shader.vertexCode,
          entryPoint: shader.vertexEntryPoint,
          ...(shader.vertexBindings === undefined ? {} : { bindings: shader.vertexBindings }),
        }),
      );
      this.fragmentShader = track(
        device.createShader({
          label: `${label}:fragment`,
          language: shader.language,
          stage: 'fragment',
          code: shader.fragmentCode,
          entryPoint: shader.fragmentEntryPoint,
          ...(shader.fragmentBindings === undefined ? {} : { bindings: shader.fragmentBindings }),
        }),
      );
      this.sceneLayout = track(
        device.createBindGroupLayout({
          label: `${label}:scene-layout`,
          entries: [
            {
              binding: 0,
              visibility: resolveBlockVisibility(shader, 0, 0),
              kind: 'uniform-buffer',
            },
          ],
        }),
      );
      this.objectLayout = track(
        device.createBindGroupLayout({
          label: `${label}:object-layout`,
          entries: [
            {
              binding: 0,
              visibility: resolveBlockVisibility(shader, 1, 0),
              kind: 'uniform-buffer',
            },
          ],
        }),
      );
      this.pipeline = track(
        device.createRenderPipeline({
          label: `${label}:pipeline`,
          vertexShader: this.vertexShader,
          fragmentShader: this.fragmentShader,
          bindGroupLayouts: [this.sceneLayout, this.objectLayout],
          vertexBuffers: [MESH_VERTEX_LAYOUT],
          primitive: 'triangle-list',
          colorFormat,
          depthFormat,
          blend,
          cullMode,
          depthTest: depthEnabled,
          depthWrite: depthEnabled,
          sampleCount: 1,
        }),
      );
      this.sceneBuffer = track(
        device.createBuffer({
          label: `${label}:scene-uniforms`,
          size: SCENE_GLOBALS_BYTES,
          usage: ['uniform'],
        }),
      );
      this.sceneBindGroup = track(
        device.createBindGroup({
          label: `${label}:scene-bind-group`,
          layout: this.sceneLayout,
          entries: [
            {
              binding: 0,
              buffer: this.sceneBuffer,
              offsetBytes: SCENE_GLOBALS_LAYOUT.viewProjection.offsetBytes,
              sizeBytes: SCENE_GLOBALS_BYTES,
            },
          ],
        }),
      );
    } catch (error) {
      // 构造失败：逆序销毁已创建的自有句柄；保留原始错误。
      for (let i = created.length - 1; i >= 0; i -= 1) {
        try {
          device.destroy(created[i]!);
        } catch {
          // 清理失败不覆盖原始构造错误。
        }
      }
      this.disposedFlag = true;
      throw error;
    }
  }

  get disposed(): boolean {
    return this.disposedFlag;
  }

  get maxObjectCount(): number {
    return this.maxObjects;
  }

  /**
   * 渲染一帧对象。
   *
   * - 场景 UBO 每次调用上传一次（128 字节）；每个对象写入自己的池化 UBO（160 字节）并
   *   `drawIndexed(indexCount = triangleCount * 3)`；
   * - 先完整校验场景、对象、材质与法线矩阵，再扩容对象池，最后才写 GPU / 发命令，
   *   校验失败不会留下半帧绘制；
   * - `objects` 为空时只校验场景并返回全零统计（不写 GPU、不发命令）；
   * - 对象数超过 `maxObjects` 抛 `INVALID_ARGUMENT`；网格已 dispose 抛 `INVALID_STATE`；
   * - 不透明物体按对象顺序绘制（本切片不做透明排序 / CPU 视锥剔除 / 实例化）。
   */
  render(
    pass: PassEncoder,
    scene: MeshLitScene,
    objects: readonly MeshLitObject[],
  ): MeshRenderStats {
    this.assertNotDisposed('render');
    if (pass === null || typeof pass !== 'object') {
      invalidArgument('render(pass, scene, objects) 的 pass 必须是 PassEncoder', PASS_HINT);
    }
    if (!Array.isArray(objects)) {
      invalidArgument('render 的 objects 必须是数组', OBJECT_HINT);
    }
    const sceneData = buildSceneData(scene);
    if (objects.length > this.maxObjects) {
      invalidArgument(
        `render 的对象数 ${objects.length} 超过 maxObjects=${this.maxObjects}`,
        MAX_OBJECTS_HINT,
        { maxObjects: this.maxObjects, requested: objects.length },
      );
    }
    if (objects.length === 0) {
      return { objects: 0, drawCalls: 0, vertices: 0, triangles: 0, uniformUploads: 0 };
    }

    // GLSL 变体：naga 会翻转 gl_Position.y（见 ADR-0038）；先 flip clip.y 行抵消，
    // 使 3D 场景在 WebGL2 不镜像、且 CCW 正面 / back 剔除绕序正确。WGSL 变体原样写入。
    const effectiveSceneData: SceneUniformData = this.flipsClipY
      ? { ...sceneData, viewProjection: flipClipYRow(sceneData.viewProjection) }
      : sceneData;
    const sceneBytes = packSceneUniforms(effectiveSceneData);

    const prepared: PreparedObject[] = [];
    let totalVertices = 0;
    let totalTriangles = 0;
    for (let i = 0; i < objects.length; i += 1) {
      const item: unknown = objects[i];
      if (!isRecord(item)) {
        invalidArgument(`objects[${i}] 必须是 MeshLitObject 对象`, OBJECT_HINT);
      }
      const mesh = item['mesh'];
      if (!(mesh instanceof MeshGpuResource)) {
        invalidArgument(
          `objects[${i}].mesh 必须是 MeshGpuResource`,
          '先调用 uploadMesh(device, meshData, options?) 上传网格',
        );
      }
      mesh.assertUsable();
      mesh.assertDevice(this.device);
      const material = resolveMeshLitMaterial(item['material'] as MeshLitMaterial | undefined);
      const model = resolveObjectModel(item['model'], item['transform'], i);
      const normalMatrix = computeNormalMatrix(model);
      const bytes = packObjectUniforms({
        model,
        normalMatrix,
        baseColor: material.baseColor,
        emissive: material.emissive,
      });
      prepared.push({ mesh, bytes });
      totalVertices += mesh.vertexCount;
      totalTriangles += mesh.triangleCount;
    }

    // 在发送任何 GPU 写入 / 绘制命令前完成对象 UBO 池扩容，避免中途失败留下半帧。
    for (let i = 0; i < prepared.length; i += 1) {
      this.ensureObjectSlot(i);
    }

    this.device.writeBuffer(this.sceneBuffer, sceneBytes);
    let uniformUploads = 1;
    pass.setPipeline(this.pipeline);
    pass.setBindGroup(0, this.sceneBindGroup);

    for (let i = 0; i < prepared.length; i += 1) {
      const preparedObject = prepared[i]!;
      const objectBuffer = this.objectBuffers[i]!;
      const objectBindGroup = this.objectBindGroups[i]!;
      this.device.writeBuffer(objectBuffer, preparedObject.bytes);
      uniformUploads += 1;
      pass.setBindGroup(1, objectBindGroup);
      pass.setVertexBuffer(0, preparedObject.mesh.vertexBuffer);
      pass.setIndexBuffer(
        preparedObject.mesh.indexBuffer,
        preparedObject.mesh.indexFormat,
      );
      pass.drawIndexed(preparedObject.mesh.triangleCount * 3, 1, 0, 0, 0);
    }

    const stats: MeshRenderStats = {
      objects: prepared.length,
      drawCalls: prepared.length,
      vertices: totalVertices,
      triangles: totalTriangles,
      uniformUploads,
    };
    this.totals.renderCalls += 1;
    this.totals.objects += stats.objects;
    this.totals.drawCalls += stats.drawCalls;
    this.totals.vertices += stats.vertices;
    this.totals.triangles += stats.triangles;
    this.totals.uniformUploads += stats.uniformUploads;
    return stats;
  }

  /** 返回累计统计 + disposed 状态（只读快照）；dispose 后仍可查询。 */
  getStats(): MeshRendererStats {
    return {
      ...this.totals,
      disposed: this.disposedFlag,
    };
  }

  /**
   * 幂等销毁全部自有资源（对象池 BindGroup / Buffer、场景 BindGroup / Buffer、pipeline、
   * layouts、shaders）。不销毁调用方 Mesh，也不销毁 device。
   */
  dispose(): void {
    if (this.disposedFlag) return;
    this.disposedFlag = true;
    const handles: ResourceHandle[] = [];
    for (let i = this.objectBindGroups.length - 1; i >= 0; i -= 1) {
      handles.push(this.objectBindGroups[i]!);
    }
    for (let i = this.objectBuffers.length - 1; i >= 0; i -= 1) {
      handles.push(this.objectBuffers[i]!);
    }
    handles.push(
      this.sceneBindGroup,
      this.sceneBuffer,
      this.pipeline,
      this.objectLayout,
      this.sceneLayout,
      this.fragmentShader,
      this.vertexShader,
    );
    this.objectBindGroups.length = 0;
    this.objectBuffers.length = 0;

    let firstError: unknown;
    let hasError = false;
    for (const handle of handles) {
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

  private assertNotDisposed(operation: string): void {
    if (this.disposedFlag) {
      throw new EngineError('INVALID_STATE', `MeshLitRenderer 已 dispose，不能调用 ${operation}()`, {
        hint: DISPOSED_HINT,
      });
    }
  }

  private ensureObjectSlot(index: number): void {
    while (this.objectBindGroups.length <= index) {
      const slot = this.objectBindGroups.length;
      let buffer: BufferHandle | null = null;
      let bindGroup: BindGroupHandle | null = null;
      try {
        buffer = this.device.createBuffer({
          label: `${this.label}:object-uniforms:${slot}`,
          size: OBJECT_UNIFORMS_BYTES,
          usage: ['uniform'],
        });
        bindGroup = this.device.createBindGroup({
          label: `${this.label}:object-bind-group:${slot}`,
          layout: this.objectLayout,
          entries: [
            {
              binding: 0,
              buffer,
              offsetBytes: OBJECT_UNIFORMS_LAYOUT.model.offsetBytes,
              sizeBytes: OBJECT_UNIFORMS_BYTES,
            },
          ],
        });
      } catch (error) {
        if (bindGroup !== null) {
          try {
            this.device.destroy(bindGroup);
          } catch {
            // 清理失败不覆盖原始错误。
          }
        }
        if (buffer !== null) {
          try {
            this.device.destroy(buffer);
          } catch {
            // 清理失败不覆盖原始错误。
          }
        }
        throw error;
      }
      this.objectBuffers.push(buffer);
      this.objectBindGroups.push(bindGroup);
    }
  }
}

/** 场景构建辅助（导出供示例 / 工具复用，不修改输入）：把 scene 转为 SceneGlobals 数据。 */
export function sceneUniformDataFromScene(scene: MeshLitScene): SceneUniformData {
  return buildSceneData(scene);
}

/**
 * 场景 UBO 字节辅助（导出供示例 / 测试对照）。
 * 传 `language: 'glsl-es-300'` 时应用与 MeshLitRenderer 相同的 clip.y 行补偿；
 * 缺省（WGSL / WebGPU 规范约定）不做翻转。
 */
export function sceneUniformBytesFromScene(
  scene: MeshLitScene,
  language?: 'glsl-es-300' | 'wgsl',
): Uint8Array {
  const data = buildSceneData(scene);
  return packSceneUniforms(
    language === 'glsl-es-300'
      ? { ...data, viewProjection: flipClipYRow(data.viewProjection) }
      : data,
  );
}

/** 供外部检查对象材质/模型是否合法并打包（不访问 GPU）。 */
export function objectUniformBytes(
  object: MeshLitObject,
  index = 0,
): Uint8Array {
  if (!isRecord(object)) {
    invalidArgument(`objects[${index}] 必须是 MeshLitObject 对象`, OBJECT_HINT);
  }
  const material = resolveMeshLitMaterial(object.material);
  const model = resolveObjectModel(object.model, object.transform, index);
  const normalMatrix = computeNormalMatrix(model);
  return packObjectUniforms({
    model,
    normalMatrix,
    baseColor: material.baseColor,
    emissive: material.emissive,
  });
}
