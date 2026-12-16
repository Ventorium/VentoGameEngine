/**
 * WebGPU 结构化上下文边界（G4a，ADR-0024）。
 *
 * 职责：给 `packages/graphics` 一个 DOM-free 的 WebGPU 调用面。
 * 本文件声明与 WebGPU API **同名、同参数语义**的最小结构化接口与 opaque 句柄类型；
 * 真实 WebGPU 设备对象由 Platform Adapter / 宿主胶水层适配成本接口后注入。
 *
 * 约束：
 * - 不引用 DOM lib 的 WebGPU 全局类型，不访问任何平台全局对象；
 * - 句柄是本地 opaque 类型（按 `WebGPUObjectKind` 在编译期区分），调用方不得解构或
 *   假定其运行时结构；平台对象由适配器包装/转型为这里的句柄；
 * - 描述符参数在 G4a 先使用 `unknown`（探测不需要真正创建资源），G4b 接入资源 /
 *   管线 / 命令编码时再替换为最小自有结构类型；
 * - 不按后端名写分支；不在边界内做全局错误轮询；所有失败由调用方显式抛出/返回错误。
 *
 * 证据等级：fake 设备单测只能证明探测映射、求交与错误处理（等级 1）；真实设备接受度、
 * limits 与创建行为仍需真实浏览器 / 真机验证（G4b+）。
 */

/** WebGPU 对象类别；仅用于编译期区分句柄种类。 */
export type WebGPUObjectKind =
  | 'buffer'
  | 'texture'
  | 'sampler'
  | 'shader-module'
  | 'bind-group-layout'
  | 'bind-group'
  | 'pipeline-layout'
  | 'render-pipeline'
  | 'compute-pipeline'
  | 'command-encoder'
  | 'command-buffer'
  | 'render-pass-encoder'
  | 'compute-pass-encoder';

/**
 * 不透明 WebGPU 对象句柄基类型。
 *
 * `Kind` 让不同对象类型在编译期不可互换；运行时结构由适配器 / 测试夹具决定。
 * 浏览器适配器可以持有真实平台对象并把它作为本类型的句柄返回，调用方不得读取品牌字段。
 */
export interface WebGPUHandle<Kind extends WebGPUObjectKind> {
  readonly __webgpuObjectKind: Kind;
}

export type WebGPUBuffer = WebGPUHandle<'buffer'>;
export type WebGPUTexture = WebGPUHandle<'texture'>;
export type WebGPUSampler = WebGPUHandle<'sampler'>;
export type WebGPUShaderModule = WebGPUHandle<'shader-module'>;
export type WebGPUBindGroupLayout = WebGPUHandle<'bind-group-layout'>;
export type WebGPUBindGroup = WebGPUHandle<'bind-group'>;
export type WebGPUPipelineLayout = WebGPUHandle<'pipeline-layout'>;
export type WebGPURenderPipeline = WebGPUHandle<'render-pipeline'>;
export type WebGPUComputePipeline = WebGPUHandle<'compute-pipeline'>;
export type WebGPUCommandBuffer = WebGPUHandle<'command-buffer'>;

/**
 * 类集合形态的 feature 查询接口（与 WebGPU 的 `features.has(name)` 语义一致）。
 *
 * 真实设备通常暴露 `Set` / 类集合；只要求 `has(name)` 可用。
 */
export interface WebGPUFeatureSetLike {
  has(feature: string): boolean;
}

/**
 * 设备 feature 集合边界。
 *
 * 兼容带 `has(name)` 的集合（`Set` / 真实 WebGPU feature 集合）与只读字符串数组。
 * 探测统一通过 `hasWebGPUFeature` 读取，不依赖其它成员。
 */
export type WebGPUSupportedFeaturesLike = WebGPUFeatureSetLike | readonly string[];

/**
 * WebGPU 平台 limits 边界（对应真实设备的 `limits` 数值表）。
 *
 * 字段名采用 WebGPU 规范 `GPUSupportedLimits` 命名；全部声明为可选数值，因为不同宿主 /
 * 低端实现可能缺失字段。探测端对缺失 / 非法 / 非正数值按规范默认值保守回退，不得假定
 * 某字段一定存在。
 */
export interface WebGPULimitsLike {
  readonly maxTextureDimension2D?: number;
  readonly maxTextureDimension3D?: number;
  readonly maxTextureArrayLayers?: number;
  readonly maxBindGroups?: number;
  readonly maxBindingsPerBindGroup?: number;
  readonly maxVertexAttributes?: number;
  readonly maxVertexBuffers?: number;
  readonly maxVertexBufferArrayStride?: number;
  readonly maxColorAttachments?: number;
  readonly maxSampledTexturesPerShaderStage?: number;
  readonly maxSamplersPerShaderStage?: number;
  readonly maxUniformBuffersPerShaderStage?: number;
  readonly maxUniformBufferBindingSize?: number;
  readonly minUniformBufferOffsetAlignment?: number;
  readonly maxStorageBuffersPerShaderStage?: number;
  readonly maxStorageTexturesPerShaderStage?: number;
  readonly maxComputeWorkgroupsPerDimension?: number;
  readonly maxBufferSize?: number;
}

/** 允许传给队列上传方法的字节源（WebGPU 的 ArrayBuffer / ArrayBufferView 子集）。 */
export type WebGPUBufferSource = ArrayBuffer | ArrayBufferView;

/** `writeTexture` 的目标描述（WebGPU 同名结构的最小 DOM-free 子集）。 */
export interface WebGPUTextureCopyDestination {
  readonly texture: WebGPUTexture;
  readonly mipLevel?: number;
  readonly origin?: readonly [number, number, number];
  readonly aspect?: 'all' | 'stencil-only' | 'depth-only';
}

/** `writeTexture` 的字节布局描述（WebGPU 同名结构的最小 DOM-free 子集）。 */
export interface WebGPUImageDataLayout {
  readonly offset?: number;
  readonly bytesPerRow?: number;
  readonly rowsPerImage?: number;
}

/** 三维范围字典形式（WebGPU `GPUExtent3D` 的字典 / 序列形式）。 */
export interface WebGPUExtent3DDict {
  readonly width: number;
  readonly height?: number;
  readonly depthOrArrayLayers?: number;
}

export type WebGPUExtent3D = WebGPUExtent3DDict | readonly [number, number] | readonly [number, number, number];

/** 队列边界（WebGPU `queue` 的最小结构兼容子集）。 */
export interface WebGPUQueueLike {
  writeBuffer(
    buffer: WebGPUBuffer,
    bufferOffset: number,
    data: WebGPUBufferSource,
    dataOffset?: number,
    size?: number,
  ): void;
  writeTexture(
    destination: WebGPUTextureCopyDestination,
    data: WebGPUBufferSource,
    dataLayout: WebGPUImageDataLayout,
    size: WebGPUExtent3D,
  ): void;
  submit(commandBuffers: readonly WebGPUCommandBuffer[]): void;
}

/** 索引缓冲格式（WebGPU `GPUIndexFormat` 同名取值）。 */
export type WebGPUIndexFormat = 'uint16' | 'uint32';

/** RenderPass 编码器边界（G4a 最小调用面；G4b 按 L0 绘制契约扩展）。 */
export interface WebGPURenderPassEncoderLike {
  setPipeline(pipeline: WebGPURenderPipeline): void;
  setBindGroup(index: number, bindGroup: WebGPUBindGroup, dynamicOffsets?: readonly number[]): void;
  setVertexBuffer(
    slot: number,
    buffer: WebGPUBuffer | null,
    offset?: number,
    size?: number,
  ): void;
  setIndexBuffer(
    buffer: WebGPUBuffer,
    format: WebGPUIndexFormat,
    offset?: number,
    size?: number,
  ): void;
  setViewport(
    x: number,
    y: number,
    width: number,
    height: number,
    minDepth?: number,
    maxDepth?: number,
  ): void;
  setScissorRect(x: number, y: number, width: number, height: number): void;
  draw(vertexCount: number, instanceCount?: number, firstVertex?: number, firstInstance?: number): void;
  drawIndexed(
    indexCount: number,
    instanceCount?: number,
    firstIndex?: number,
    baseVertex?: number,
    firstInstance?: number,
  ): void;
  end(): void;
}

/** ComputePass 编码器边界（G4a 最小调用面；L2 实现时扩展）。 */
export interface WebGPUComputePassEncoderLike {
  setPipeline(pipeline: WebGPUComputePipeline): void;
  setBindGroup(index: number, bindGroup: WebGPUBindGroup, dynamicOffsets?: readonly number[]): void;
  dispatchWorkgroups(workgroupCountX: number, workgroupCountY?: number, workgroupCountZ?: number): void;
  end(): void;
}

/** CommandEncoder 边界（G4a 最小调用面；拷贝/查询等命令在 G4b 扩展）。 */
export interface WebGPUCommandEncoderLike {
  beginRenderPass(descriptor: unknown): WebGPURenderPassEncoder;
  beginComputePass?(descriptor?: unknown): WebGPUComputePassEncoder;
  finish(descriptor?: unknown): WebGPUCommandBuffer;
}

/** CommandEncoder 句柄：既可按种类区分，也具备最小的命令编码方法。 */
export type WebGPUCommandEncoder = WebGPUHandle<'command-encoder'> & WebGPUCommandEncoderLike;

/** RenderPass 编码器句柄：既可按种类区分，也具备最小的 Pass 编码方法。 */
export type WebGPURenderPassEncoder = WebGPUHandle<'render-pass-encoder'> & WebGPURenderPassEncoderLike;

/** ComputePass 编码器句柄：既可按种类区分，也具备最小的 Pass 编码方法。 */
export type WebGPUComputePassEncoder = WebGPUHandle<'compute-pass-encoder'> & WebGPUComputePassEncoderLike;

/**
 * WebGPU 设备边界（真实 WebGPU 设备对象的 DOM-free 结构兼容子集）。
 *
 * 覆盖能力探测所需成员（`features` / `limits` / 可选错误作用域与异步管线编译方法）
 * 以及 G4b 所需的资源、管线、BindGroup 与命令编码创建入口。方法名与参数语义与
 * WebGPU 保持一致；描述符参数暂为 `unknown`，G4b 再以最小自有结构类型收紧。
 *
 * 真实设备在运行时满足这些方法签名即可；适配器负责把返回的平台对象转型为这里的
 * opaque 句柄。平台不支持的可选方法（例如 popErrorScope / 异步管线编译）应由适配器
 * 直接省略，而不是暴露一个恒为 null 的假实现——能力探测按方法是否存在如实报告。
 */
export interface WebGPUDeviceLike {
  readonly features: WebGPUSupportedFeaturesLike;
  readonly limits: WebGPULimitsLike;
  readonly queue: WebGPUQueueLike;

  createBuffer(descriptor: unknown): WebGPUBuffer;
  createTexture(descriptor: unknown): WebGPUTexture;
  createSampler(descriptor: unknown): WebGPUSampler;
  createShaderModule(descriptor: unknown): WebGPUShaderModule;
  createBindGroupLayout(descriptor: unknown): WebGPUBindGroupLayout;
  createBindGroup(descriptor: unknown): WebGPUBindGroup;
  createRenderPipeline(descriptor: unknown): WebGPURenderPipeline;
  createCommandEncoder(descriptor?: unknown): WebGPUCommandEncoder;

  createPipelineLayout?(descriptor: unknown): WebGPUPipelineLayout;
  createComputePipeline?(descriptor: unknown): WebGPUComputePipeline;
  createRenderPipelineAsync?(descriptor: unknown): Promise<WebGPURenderPipeline>;
  createComputePipelineAsync?(descriptor: unknown): Promise<WebGPUComputePipeline>;

  /**
   * 错误作用域。平台不支持时适配器应省略这两个方法（或都不提供），
   * 能力探测据此如实报告 `errorScope = false`。
   */
  pushErrorScope?(filter: string): Promise<void> | void;
  popErrorScope?(): Promise<unknown>;
}

/**
 * 查询设备是否声明某个 feature。
 *
 * 支持 `has(name)` 集合与只读字符串数组两种形态；非法 / 缺失 / 抛错的输入一律保守返回
 * `false`（不得把不可查询当成支持）。
 */
export function hasWebGPUFeature(
  features: WebGPUSupportedFeaturesLike | null | undefined,
  name: string,
): boolean {
  if (features === null || features === undefined) {
    return false;
  }
  if (Array.isArray(features)) {
    return (features as readonly string[]).includes(name);
  }
  if (typeof features !== 'object') {
    return false;
  }
  const candidate = features as unknown as { readonly has?: unknown };
  if (typeof candidate.has !== 'function') {
    return false;
  }
  try {
    return (features as WebGPUFeatureSetLike).has(name) === true;
  } catch {
    return false;
  }
}
