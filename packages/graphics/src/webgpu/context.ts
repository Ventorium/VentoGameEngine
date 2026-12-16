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
 * - 描述符参数使用自有最小结构类型（G4b-1 起），字段名与语义与 WebGPU 规范保持一致；
 *   数值位标志见 `./constants`（`WebGPUBufferUsage` / `WebGPUTextureUsage` /
 *   `WebGPUShaderStage`）；
 * - 不按后端名写分支；不在边界内做全局错误轮询；所有失败由调用方显式抛出/返回错误。
 *
 * 证据等级：fake 设备单测只能证明探测映射、求交与错误处理（等级 1）；真实设备接受度、
 * limits 与创建行为仍需真实浏览器 / 真机验证（G4b+）。
 */

/** WebGPU 对象类别；仅用于编译期区分句柄种类。 */
export type WebGPUObjectKind =
  | 'buffer'
  | 'texture'
  | 'texture-view'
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

/**
 * Buffer 句柄。真实 WebGPU 对象提供 `destroy()`、`mapAsync()`、`getMappedRange()` 与
 * `unmap()`；适配器可选择保留/桥接这些方法。
 *
 * - 资源层 `destroy(handle)` 会调用 `destroy()`（若存在）以显式释放底层显存（AGENTS 红线 5）；
 * - 异步像素回读（G4b-2b，ADR-0025）对 staging Buffer 使用
 *   `mapAsync(WebGPUMapMode.READ, ...)` → `getMappedRange(...)` → `unmap()`，并在结束 /
 *   失败路径调用 `destroy()`；方法缺失时设备报 `CAPABILITY_UNAVAILABLE`。
 */
export type WebGPUBuffer = WebGPUHandle<'buffer'> & {
  destroy?(): void;
  /** 映射一段 Buffer 到 CPU 可访问内存（WebGPU `GPUBuffer.mapAsync` 语义）。 */
  mapAsync?(mode: number, offset?: number, size?: number): Promise<void>;
  /** 返回已映射范围的 ArrayBuffer（WebGPU `GPUBuffer.getMappedRange` 语义）。 */
  getMappedRange?(offset?: number, size?: number): ArrayBuffer;
  /** 解除映射（WebGPU `GPUBuffer.unmap` 语义）。 */
  unmap?(): void;
};

/** Texture 视图句柄（`GPUTextureView` 对应）。 */
export type WebGPUTextureView = WebGPUHandle<'texture-view'>;

/**
 * Texture 句柄。真实 WebGPU 对象提供 `createView()` 与 `destroy()`；资源层按需调用
 * `createView()` 生成默认视图并缓存，`destroy(handle)` 调用 `destroy()`（若存在）。
 */
export type WebGPUTexture = WebGPUHandle<'texture'> & {
  createView?(descriptor?: WebGPUTextureViewDescriptor): WebGPUTextureView;
  destroy?(): void;
};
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
  readonly maxStorageBufferBindingSize?: number;
  readonly minStorageBufferOffsetAlignment?: number;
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

/**
 * 三维原点（WebGPU `GPUOrigin3D` 的字典形态，DOM-free）。
 *
 * 真实 WebGPU 接受 `{ x, y, z }` 对象；`copyTextureToBuffer` 的纹理 origin 使用左上原点，
 * x/y 为拷贝区域左上角像素坐标（WebGPU 纹理坐标原点本身就是左上，不需要额外翻转）。
 */
export interface WebGPUOrigin3D {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

/**
 * `copyTextureToBuffer` / `copyBufferToTexture` 的纹理侧信息
 * （WebGPU `GPUTexelCopyTextureInfo` 的最小 DOM-free 子集）。
 */
export interface WebGPUTexelCopyTextureInfo {
  readonly texture: WebGPUTexture;
  readonly mipLevel?: number;
  readonly origin?: WebGPUOrigin3D;
  readonly aspect?: 'all' | 'stencil-only' | 'depth-only';
}

/** Buffer 侧的拷贝布局（WebGPU `GPUTexelCopyBufferLayout` 的最小 DOM-free 子集）。 */
export interface WebGPUTexelCopyBufferLayout {
  readonly offset?: number;
  readonly bytesPerRow?: number;
  readonly rowsPerImage?: number;
}

/** `copyTextureToBuffer` / `copyBufferToTexture` 的 Buffer 侧信息（`GPUTexelCopyBufferInfo`）。 */
export interface WebGPUTexelCopyBufferInfo extends WebGPUTexelCopyBufferLayout {
  readonly buffer: WebGPUBuffer;
}

// ── 资源描述符（WebGPU 同名结构的最小 DOM-free 子集） ──────────────────────

/** `createBuffer` 描述符（`GPUBufferDescriptor` 子集）。 */
export interface WebGPUBufferDescriptor {
  readonly label?: string;
  /** 字节数；正安全整数。`mappedAtCreation: true` 时 WebGPU 要求为 4 的倍数。 */
  readonly size: number;
  /** `WebGPUBufferUsage` 位标志（不能为 0）。 */
  readonly usage: number;
  readonly mappedAtCreation?: boolean;
}

/** `createTexture` 描述符（`GPUTextureDescriptor` 子集）。 */
export interface WebGPUTextureDescriptor {
  readonly label?: string;
  readonly size: WebGPUExtent3D;
  readonly format: string;
  /** `WebGPUTextureUsage` 位标志（不能为 0）。 */
  readonly usage: number;
  readonly mipLevelCount?: number;
  /** 规范合法值只有 1 与 4。 */
  readonly sampleCount?: number;
  readonly dimension?: '1d' | '2d' | '3d';
  readonly viewFormats?: readonly string[];
}

/**
 * `texture.createView()` 描述符（`GPUTextureViewDescriptor` 的 DOM-free 结构镜像）。
 * 字段与真实 WebGPU 一致：`label` / `format` / `dimension` / `usage` / `aspect` /
 * `baseMipLevel` / `mipLevelCount` / `baseArrayLayer` / `arrayLayerCount` 全部可选。
 * 真实 `GPUTexture.createView()` 要求传入普通对象（plain object），调用方必须把对象直接
 * 传给原生方法（不要把描述符字符串化 / 拆散参数）。
 */
export interface WebGPUTextureViewDescriptor {
  readonly label?: string;
  readonly format?: string;
  readonly dimension?: '1d' | '2d' | '2d-array' | 'cube' | 'cube-array' | '3d';
  /** `GPUTextureUsageFlags`（usage 位掩码，可选；省略时由 WebGPU 默认推导）。 */
  readonly usage?: number;
  readonly aspect?: 'all' | 'stencil-only' | 'depth-only';
  readonly baseMipLevel?: number;
  readonly mipLevelCount?: number;
  readonly baseArrayLayer?: number;
  readonly arrayLayerCount?: number;
}

/** WebGPU 采样器过滤模式（`GPUFilterMode`）。 */
export type WebGPUFilterMode = 'nearest' | 'linear';
/** WebGPU 采样器寻址模式（`GPUAddressMode`）。 */
export type WebGPUAddressMode = 'clamp-to-edge' | 'repeat' | 'mirror-repeat';
/** WebGPU 比较函数（`GPUCompareFunction`）。 */
export type WebGPUCompareFunction =
  | 'never'
  | 'less'
  | 'equal'
  | 'less-equal'
  | 'greater'
  | 'not-equal'
  | 'greater-equal'
  | 'always';

/** `createSampler` 描述符（`GPUSamplerDescriptor` 子集）。 */
export interface WebGPUSamplerDescriptor {
  readonly label?: string;
  readonly addressModeU?: WebGPUAddressMode;
  readonly addressModeV?: WebGPUAddressMode;
  readonly addressModeW?: WebGPUAddressMode;
  readonly magFilter?: WebGPUFilterMode;
  readonly minFilter?: WebGPUFilterMode;
  readonly mipmapFilter?: WebGPUFilterMode;
  readonly lodMinClamp?: number;
  readonly lodMaxClamp?: number;
  readonly compare?: WebGPUCompareFunction;
  readonly maxAnisotropy?: number;
}

/** `createShaderModule` 描述符（`GPUShaderModuleDescriptor` 子集）。 */
export interface WebGPUShaderModuleDescriptor {
  readonly label?: string;
  readonly code: string;
}

// ── BindGroupLayout / PipelineLayout / BindGroup 描述符 ───────────────────

/** `GPUBufferBindingType`。 */
export type WebGPUBufferBindingType = 'uniform' | 'storage' | 'read-only-storage';
/** `GPUBufferBindingLayout`。 */
export interface WebGPUBufferBindingLayout {
  readonly type?: WebGPUBufferBindingType;
  readonly hasDynamicOffset?: boolean;
  readonly minBindingSize?: number;
}

/** `GPUSamplerBindingType`。 */
export type WebGPUSamplerBindingType = 'filtering' | 'non-filtering' | 'comparison';
/** `GPUSamplerBindingLayout`。 */
export interface WebGPUSamplerBindingLayout {
  readonly type?: WebGPUSamplerBindingType;
}

/** `GPUTextureSampleType`。 */
export type WebGPUTextureSampleType = 'float' | 'unfilterable-float' | 'depth' | 'sint' | 'uint';
/** `GPUTextureViewDimension`。 */
export type WebGPUTextureViewDimension =
  | '1d'
  | '2d'
  | '2d-array'
  | 'cube'
  | 'cube-array'
  | '3d';
/** `GPUTextureBindingLayout`。 */
export interface WebGPUTextureBindingLayout {
  readonly sampleType?: WebGPUTextureSampleType;
  readonly viewDimension?: WebGPUTextureViewDimension;
  readonly multisampled?: boolean;
}

/** `GPUStorageTextureAccess`。 */
export type WebGPUStorageTextureAccess = 'write-only' | 'read-only' | 'read-write';
/** `GPUStorageTextureBindingLayout`。 */
export interface WebGPUStorageTextureBindingLayout {
  readonly access?: WebGPUStorageTextureAccess;
  readonly format: string;
  readonly viewDimension?: WebGPUTextureViewDimension;
}

/**
 * `GPUBindGroupLayoutDescriptor.entries` 的元素。
 *
 * `visibility` 是 `WebGPUShaderStage` 位标志数值（与真实 `GPUShaderStage` 数值兼容）；
 * 每条 entry 只设置 `buffer` / `sampler` / `texture` / `storageTexture` 之一。
 */
export interface WebGPUBindGroupLayoutEntry {
  readonly binding: number;
  readonly visibility: number;
  readonly buffer?: WebGPUBufferBindingLayout;
  readonly sampler?: WebGPUSamplerBindingLayout;
  readonly texture?: WebGPUTextureBindingLayout;
  readonly storageTexture?: WebGPUStorageTextureBindingLayout;
}

/** `createBindGroupLayout` 描述符（`GPUBindGroupLayoutDescriptor` 子集）。 */
export interface WebGPUBindGroupLayoutDescriptor {
  readonly label?: string;
  readonly entries: readonly WebGPUBindGroupLayoutEntry[];
}

/** `createPipelineLayout` 描述符（`GPUPipelineLayoutDescriptor` 子集）。 */
export interface WebGPUPipelineLayoutDescriptor {
  readonly label?: string;
  readonly bindGroupLayouts: readonly WebGPUBindGroupLayout[];
}

/** `GPUBufferBinding`（BindGroup 中 buffer 资源的 offset / size 范围）。 */
export interface WebGPUBufferBinding {
  readonly buffer: WebGPUBuffer;
  readonly offset?: number;
  readonly size?: number;
}

/**
 * BindGroup entry 的资源（`GPUBindingResource` 的 DOM-free 子集）。
 *
 * 与真实 WebGPU 一致：buffer 分支为 `GPUBufferBinding`（`{ buffer, offset?, size? }`），
 * sampler / textureView 分支直接是 opaque 句柄（`WebGPUSampler` / `WebGPUTextureView`），
 * 不再包一层 `{ sampler }` / `{ textureView }` 字典——真实 `GPUDevice.createBindGroup`
 * 只接受裸 `GPUSampler` / `GPUTextureView` 对象（ADR-0026）。
 */
export type WebGPUBindingResource =
  | WebGPUBufferBinding
  | WebGPUSampler
  | WebGPUTextureView;

/** `GPUBindGroupEntry`。 */
export interface WebGPUBindGroupEntry {
  readonly binding: number;
  readonly resource: WebGPUBindingResource;
}

/** `createBindGroup` 描述符（`GPUBindGroupDescriptor` 子集）。 */
export interface WebGPUBindGroupDescriptor {
  readonly label?: string;
  readonly layout: WebGPUBindGroupLayout;
  readonly entries: readonly WebGPUBindGroupEntry[];
}

// ── RenderPipeline 描述符 ────────────────────────────────────────────────

/** `GPUPrimitiveTopology`（引擎 L0 使用的子集）。 */
export type WebGPUPrimitiveTopology =
  | 'point-list'
  | 'line-list'
  | 'line-strip'
  | 'triangle-list'
  | 'triangle-strip';
/** `GPUFrontFace`。 */
export type WebGPUFrontFace = 'ccw' | 'cw';
/** `GPUCullMode`。 */
export type WebGPUCullMode = 'none' | 'front' | 'back';
/** `GPUBlendOperation`。 */
export type WebGPUBlendOperation = 'add' | 'subtract' | 'reverse-subtract' | 'min' | 'max';
/** `GPUBlendFactor`。 */
export type WebGPUBlendFactor =
  | 'zero'
  | 'one'
  | 'src'
  | 'one-minus-src'
  | 'src-alpha'
  | 'one-minus-src-alpha'
  | 'dst'
  | 'one-minus-dst'
  | 'dst-alpha'
  | 'one-minus-dst-alpha'
  | 'src-alpha-saturated'
  | 'constant'
  | 'one-minus-constant'
  | 'src1'
  | 'one-minus-src1'
  | 'src1-alpha'
  | 'one-minus-src1-alpha';

/** `GPUBlendComponent`。 */
export interface WebGPUBlendComponent {
  readonly operation?: WebGPUBlendOperation;
  readonly srcFactor?: WebGPUBlendFactor;
  readonly dstFactor?: WebGPUBlendFactor;
}

/** `GPUBlendState`；`color` 与 `alpha` 都必需。 */
export interface WebGPUBlendState {
  readonly color: WebGPUBlendComponent;
  readonly alpha: WebGPUBlendComponent;
}

/** `GPUColorTargetState`。 */
export interface WebGPUColorTargetState {
  readonly format: string;
  readonly blend?: WebGPUBlendState;
  readonly writeMask?: number;
}

/** `GPUPrimitiveState`。 */
export interface WebGPUPrimitiveState {
  readonly topology?: WebGPUPrimitiveTopology;
  readonly stripIndexFormat?: WebGPUIndexFormat;
  readonly frontFace?: WebGPUFrontFace;
  readonly cullMode?: WebGPUCullMode;
  readonly unclippedDepth?: boolean;
}

/** `GPUDepthStencilState`。 */
export interface WebGPUDepthStencilState {
  readonly format: string;
  readonly depthWriteEnabled?: boolean;
  readonly depthCompare?: WebGPUCompareFunction;
  readonly depthBias?: number;
  readonly depthBiasSlopeScale?: number;
  readonly depthBiasClamp?: number;
}

/** `GPUMultisampleState`。 */
export interface WebGPUMultisampleState {
  readonly count?: number;
  readonly mask?: number;
  readonly alphaToCoverageEnabled?: boolean;
}

/** `GPUVertexAttribute`。 */
export interface WebGPUVertexAttribute {
  readonly format: string;
  readonly offset: number;
  readonly shaderLocation: number;
}

/** `GPUVertexBufferLayout`（WebGPU 以数组下标作为 slot，没有显式 slot 字段）。 */
export interface WebGPUVertexBufferLayout {
  readonly arrayStride: number;
  readonly stepMode?: 'vertex' | 'instance';
  readonly attributes: readonly WebGPUVertexAttribute[];
}

/** `GPUProgrammableStage`（管线阶段使用的着色器模块与入口点）。 */
export interface WebGPUProgrammableStage {
  readonly module: WebGPUShaderModule;
  readonly entryPoint?: string;
}

/** `GPUVertexState`；`buffers` 允许 `null` 占位（WebGPU 规范 `sequence<GPUVertexBufferLayout?>`）。 */
export interface WebGPUVertexState extends WebGPUProgrammableStage {
  readonly buffers?: readonly (WebGPUVertexBufferLayout | null)[];
}

/** `GPUFragmentState`。 */
export interface WebGPUFragmentState extends WebGPUProgrammableStage {
  readonly targets: readonly (WebGPUColorTargetState | null)[];
}

/** `GPURenderPipelineDescriptor`。 */
export interface WebGPURenderPipelineDescriptor {
  readonly label?: string;
  readonly layout: WebGPUPipelineLayout | 'auto';
  readonly vertex: WebGPUVertexState;
  readonly primitive?: WebGPUPrimitiveState;
  readonly depthStencil?: WebGPUDepthStencilState;
  readonly multisample?: WebGPUMultisampleState;
  readonly fragment?: WebGPUFragmentState;
}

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

/** RenderPass 清除 / 加载操作（`GPULoadOp`）。 */
export type WebGPULoadOp = 'clear' | 'load';
/** RenderPass 存储操作（`GPUStoreOp`）。 */
export type WebGPUStoreOp = 'store' | 'discard';

/** 清除颜色（WebGPU `GPUColor` 的字典形态；DOM-free 使用 `{ r, g, b, a }`）。 */
export interface WebGPUColor {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly a: number;
}

/** RenderPass 颜色附件（`GPURenderPassColorAttachment` 的最小 DOM-free 子集）。 */
export interface WebGPURenderPassColorAttachment {
  readonly view: WebGPUTextureView;
  /** 仅在 `loadOp: 'clear'` 时生效。 */
  readonly clearValue?: WebGPUColor;
  readonly loadOp: WebGPULoadOp;
  readonly storeOp: WebGPUStoreOp;
}

/** RenderPass 深度 / 模板附件（`GPURenderPassDepthStencilAttachment` 的最小子集）。 */
export interface WebGPURenderPassDepthStencilAttachment {
  readonly view: WebGPUTextureView;
  readonly depthClearValue?: number;
  readonly depthLoadOp?: WebGPULoadOp;
  readonly depthStoreOp?: WebGPUStoreOp;
  readonly depthReadOnly?: boolean;
  readonly stencilClearValue?: number;
  readonly stencilLoadOp?: WebGPULoadOp;
  readonly stencilStoreOp?: WebGPUStoreOp;
  readonly stencilReadOnly?: boolean;
}

/** RenderPass 描述符（`GPURenderPassDescriptor` 的最小子集）。 */
export interface WebGPURenderPassDescriptor {
  readonly label?: string;
  readonly colorAttachments: readonly WebGPURenderPassColorAttachment[];
  readonly depthStencilAttachment?: WebGPURenderPassDepthStencilAttachment;
}

/**
 * `beginRenderPass` 入参。
 *
 * 生产路径始终传入完整的 `WebGPURenderPassDescriptor`；允许任意只读对象是为了保持
 * G4a 探针测试里 `beginRenderPass({})` 这类最小调用形态的兼容性。
 */
export type WebGPURenderPassDescriptorInput =
  | WebGPURenderPassDescriptor
  | Readonly<Record<string, unknown>>;

/** RenderPass 编码器边界（L0 绘制契约的最小调用面）。 */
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

/** CommandEncoder 边界（G4b-2 扩展 RenderPass 描述符；G4b-2b 扩展纹理 ↔ Buffer 拷贝）。 */
export interface WebGPUCommandEncoderLike {
  beginRenderPass(descriptor: WebGPURenderPassDescriptorInput): WebGPURenderPassEncoder;
  beginComputePass?(descriptor?: unknown): WebGPUComputePassEncoder;
  /**
   * 纹理 → Buffer 拷贝（WebGPU `GPUCommandEncoder.copyTextureToBuffer` 语义）。
   *
   * 异步像素回读使用该命令把目标颜色纹理区域拷贝到 staging Buffer；方法缺失时设备报
   * `CAPABILITY_UNAVAILABLE`（适配器必须桥接真实编码器方法）。
   */
  copyTextureToBuffer?(
    source: WebGPUTexelCopyTextureInfo,
    destination: WebGPUTexelCopyBufferInfo,
    copySize: WebGPUExtent3D,
  ): void;
  /** Buffer → 纹理拷贝（可选；非 G4b-2b 必需，留给上传 / mipmap 等后续切片）。 */
  copyBufferToTexture?(
    source: WebGPUTexelCopyBufferInfo,
    destination: WebGPUTexelCopyTextureInfo,
    copySize: WebGPUExtent3D,
  ): void;
  /** 用常量值填充 Buffer 区间（可选；WebGPU `GPUCommandEncoder.clearBuffer` 子集）。 */
  clearBuffer?(
    buffer: WebGPUBuffer,
    offset?: number,
    size?: number,
  ): void;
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
 * 以及资源、管线、BindGroup 与命令编码创建入口。方法名与参数语义与 WebGPU 保持一致；
 * 描述符使用最小自有结构类型（字段名/语义与真实 WebGPU 同名结构兼容）。
 *
 * 真实设备在运行时满足这些方法签名即可；适配器负责把返回的平台对象转型为这里的
 * opaque 句柄（`GPUTexture.createView()` / `destroy()` 等对象方法保留在句柄类型上）。
 * 平台不支持的可选方法（例如 popErrorScope / 异步管线编译）应由适配器直接省略，
 * 而不是暴露一个恒为 null 的假实现——能力探测按方法是否存在如实报告。
 */
export interface WebGPUDeviceLike {
  readonly features: WebGPUSupportedFeaturesLike;
  readonly limits: WebGPULimitsLike;
  readonly queue: WebGPUQueueLike;

  createBuffer(descriptor: WebGPUBufferDescriptor): WebGPUBuffer;
  createTexture(descriptor: WebGPUTextureDescriptor): WebGPUTexture;
  createSampler(descriptor: WebGPUSamplerDescriptor): WebGPUSampler;
  createShaderModule(descriptor: WebGPUShaderModuleDescriptor): WebGPUShaderModule;
  createBindGroupLayout(descriptor: WebGPUBindGroupLayoutDescriptor): WebGPUBindGroupLayout;
  createPipelineLayout(descriptor: WebGPUPipelineLayoutDescriptor): WebGPUPipelineLayout;
  createBindGroup(descriptor: WebGPUBindGroupDescriptor): WebGPUBindGroup;
  createRenderPipeline(descriptor: WebGPURenderPipelineDescriptor): WebGPURenderPipeline;
  createCommandEncoder(descriptor?: unknown): WebGPUCommandEncoder;

  createComputePipeline?(descriptor: unknown): WebGPUComputePipeline;
  createRenderPipelineAsync?(
    descriptor: WebGPURenderPipelineDescriptor,
  ): Promise<WebGPURenderPipeline>;
  createComputePipelineAsync?(descriptor: unknown): Promise<WebGPUComputePipeline>;

  /**
   * 错误作用域。平台不支持时适配器应省略这两个方法（或都不提供），
   * 能力探测据此如实报告 `errorScope = false`。
   */
  pushErrorScope?(filter: string): Promise<void> | void;
  popErrorScope?(): Promise<unknown>;

  /** 设备级销毁（可选；真实设备提供）。资源销毁走各句柄的 `destroy()`。 */
  destroy?(): void;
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
