/**
 * 统一 Renderer API（GraphicsDevice）。
 *
 * 约束（`docs/architecture/07-graphics-abstraction.md` §2）：
 * - 渲染器只依赖本接口，不依赖具体后端；
 * - 资源以句柄引用，不返回平台对象；
 * - 绘制指令同步、命令式、无回调、可序列化。
 * - 命令流中的 RenderTarget 用 `RenderTargetId` 引用（ADR-0015），
 *   `RenderTarget` 实例只用于创建 / resize / destroy / 元数据。
 */

import type { EventBus } from '@ventogame/core';

import type { FeatureLevel, GraphicsBackendKind, GraphicsCapabilities } from './capabilities';
import type { BindGroupDesc, BindGroupLayoutDesc } from './bindings';
import type { GraphicsEvents } from './events';
import type {
  BindGroupHandle,
  BindGroupLayoutHandle,
  BufferHandle,
  PipelineHandle,
  ResourceHandle,
  SamplerHandle,
  ShaderHandle,
  TextureHandle,
} from './handles';
import type {
  BufferDesc,
  IndexFormat,
  PipelineDesc,
  SamplerDesc,
  ShaderDesc,
  TextureDesc,
  TextureWriteOptions,
} from './resources';
import type {
  RenderTarget,
  RenderTargetDescriptor,
  RenderTargetId,
} from './render-target';

export interface GraphicsLimits {
  readonly maxTextureDimension2D: number;
  readonly maxBufferSize: number;
  readonly maxVertexBuffers: number;
  /** 单个管线可声明的顶点属性（shaderLocation）数量上限。 */
  readonly maxVertexAttributes: number;
  /** 顶点缓冲 `arrayStride` 的最大字节数；stride 必须同时 4 字节对齐。 */
  readonly maxVertexBufferArrayStride: number;
  readonly maxColorAttachments: number;
  /** 单次 Pass 可绑定的 BindGroup 槽位数（group index 0..maxBindGroups-1）。 */
  readonly maxBindGroups: number;
  /**
   * 单个 shader 阶段保守可用的纹理单元上限。
   *
   * WebGL2 取 `min(MAX_VERTEX_TEXTURE_IMAGE_UNITS, MAX_TEXTURE_IMAGE_UNITS)`：
   * vertex 与 fragment 阶段共享同一组纹理单元，取较小值保证任一阶段都不会超限。
   * 这是**平台/设备值**；引擎的 `maxBindGroups`（4）是另一维度的 ABI 限制，
   * 两者不得混淆（一个 bind group 里的多张纹理会占用多个纹理单元）。
   */
  readonly maxTextureImageUnits: number;
  /** 所有 shader 阶段合计可用的纹理单元上限（WebGL2：MAX_COMBINED_TEXTURE_IMAGE_UNITS）。 */
  readonly maxCombinedTextureImageUnits: number;
  /** 同时可绑定的 Uniform Buffer 绑定点上限（WebGL2：MAX_UNIFORM_BUFFER_BINDINGS）。 */
  readonly maxUniformBufferBindings: number;
  /** 单个 uniform block 的字节上限（WebGL2：MAX_UNIFORM_BLOCK_SIZE）。 */
  readonly maxUniformBlockSize: number;
  /** vertex 阶段可激活的 uniform block 上限（WebGL2：MAX_VERTEX_UNIFORM_BLOCKS）。 */
  readonly maxVertexUniformBlocks: number;
  /** fragment 阶段可激活的 uniform block 上限（WebGL2：MAX_FRAGMENT_UNIFORM_BLOCKS）。 */
  readonly maxFragmentUniformBlocks: number;
  /** Uniform Buffer range offset 必须具备的对齐字节数（WebGL2：UNIFORM_BUFFER_OFFSET_ALIGNMENT）。 */
  readonly uniformBufferOffsetAlignment: number;
  /**
   * 最大各向异性过滤倍数；1 表示不支持（或未探测到各向异性扩展）。
   * 采样器请求大于该值时设备必须报 `CAPABILITY_UNAVAILABLE`，不得静默 clamp。
   */
  readonly maxAnisotropy: number;
}

export interface ReadPixelsOptions {
  /** 目标像素坐标，左上原点；缺省 0。 */
  readonly x?: number;
  readonly y?: number;
  /** 区域尺寸（像素）；缺省为目标的剩余范围。 */
  readonly width?: number;
  readonly height?: number;
}

export interface ReadPixelsResult {
  readonly width: number;
  readonly height: number;
  /** RGBA8，行优先，第一行是区域的最上一行，通道顺序 R,G,B,A。 */
  readonly data: Uint8Array;
}

export interface GraphicsDevice {
  readonly backend: GraphicsBackendKind;
  /** 由 Capability 集合推导，不由后端名推导。 */
  readonly featureLevel: FeatureLevel;
  readonly caps: GraphicsCapabilities;
  readonly limits: GraphicsLimits;
  /**
   * 设备级事件通道（例如 `GRAPHICS_FEATURE_DEGRADED`）。
   * 每个设备拥有自己的总线；RenderGraph 可显式传入同一总线。
   */
  readonly events: EventBus<GraphicsEvents>;

  // ── 资源（全部返回句柄，不返回平台对象） ──
  createBuffer(desc: BufferDesc): BufferHandle;
  createTexture(desc: TextureDesc): TextureHandle;
  createSampler(desc: SamplerDesc): SamplerHandle;
  createShader(desc: ShaderDesc): ShaderHandle;
  createRenderPipeline(desc: PipelineDesc): PipelineHandle;
  createBindGroupLayout(desc: BindGroupLayoutDesc): BindGroupLayoutHandle;
  createBindGroup(desc: BindGroupDesc): BindGroupHandle;
  /** 同步上传字节到 Buffer；越界或非法数据类型报 `INVALID_ARGUMENT`。 */
  writeBuffer(handle: BufferHandle, data: ArrayBuffer | ArrayBufferView, offsetBytes?: number): void;
  /**
   * 同步上传像素到 Texture（L0 纹理上传）。
   *
   * - 句柄必须存在且为 texture；多重采样纹理（sampleCount > 1）不支持直接上传；
   * - 缺省上传 mip 0 的整张纹理；可用 options 指定 mip / 区域 / 行步进；
   * - 数据不足或范围越界报 `INVALID_ARGUMENT`。
   */
  writeTexture(
    handle: TextureHandle,
    data: ArrayBuffer | ArrayBufferView,
    options?: TextureWriteOptions,
  ): void;
  destroy(handle: ResourceHandle): void;

  // ── RenderTarget（屏幕只是其中一个实现） ──
  /** 创建离屏 RenderTarget。屏幕目标只能通过 `getScreenRenderTarget()` 获取。 */
  createRenderTarget(desc: RenderTargetDescriptor): RenderTarget;
  /** 全局唯一的屏幕 RenderTarget，由设备初始化时创建并缓存。 */
  getScreenRenderTarget(): RenderTarget;
  /**
   * 该目标是否由当前设备创建且尚未销毁。
   *
   * 用于在命令流之外（例如 RenderGraph 编排阶段）做归属 / 存活校验；
   * 命令流内的归属校验仍由 `beginPass` 按 `RenderTargetId` 执行。
   * 销毁后的目标、其他设备创建的目标与伪造对象一律返回 `false`。
   */
  ownsRenderTarget(target: RenderTarget): boolean;

  // ── 帧（ADR-0017：标准循环 beginFrame → submit → present → beginFrame） ──
  /**
   * 开始一帧。仅当没有打开帧、且没有已提交未 present 的帧时允许；否则 `INVALID_STATE`。
   */
  beginFrame(): FrameEncoder;
  /**
   * 提交当前打开帧；`encoder` 必须是当前打开帧且没有打开的 Pass，否则 `INVALID_STATE`。
   * 提交后该帧成为“待 present 帧”，present 之前不能 beginFrame。
   */
  submit(encoder: FrameEncoder): void;
  /** 只对已提交未 present 的帧有效；present 后清空待 present 状态，否则 `INVALID_STATE`。 */
  present(): void;
  /**
   * 丢弃未提交的打开帧（ADR-0017）。
   *
   * `encoder` 必须是当前打开帧、且没有打开的 Pass；不 submit、不 present、
   * 不计入 framesSubmitted（Null 计入 framesAborted），之后可开始新帧。
   * 非法 encoder / 无打开帧 / 已提交帧 / 有打开 Pass 报 `INVALID_STATE`。
   *
   * best-effort：只清除帧状态，不保证撤销已经产生的副作用
   * （例如 WebGL2 已立即执行的命令；下一个帧需要自己 clear）。
   */
  abortFrame(encoder: FrameEncoder): void;

  // ── 像素回读（ADR-0020：L0 像素回读契约；ADR-0025：异步回读契约） ──
  /**
   * 从 RenderTarget 回读 RGBA8 像素（同步路径）。
   *
   * - 坐标 `x / y` 为当前目标像素坐标，左上原点（与 viewport / scissor 一致）；
   *   返回数据第一行是区域内最上一行；`width / height` 缺省为剩余范围；
   * - `target` 必须由当前设备拥有且未销毁（`NOT_FOUND`）；
   *   L0 仅支持 `RGBA8` 目标（`CAPABILITY_UNAVAILABLE`，details 含 `format`）；
   * - 只允许在没有打开的帧时调用（`beginFrame()` 之后、`submit()` / `abortFrame()`
   *   之前属于打开帧，抛 `INVALID_STATE`）；已提交待 present 的帧允许读回；
   * - context 丢失终态抛 `INVALID_STATE` 且不调用 GL；
   * - Null 后端一律抛 `CAPABILITY_UNAVAILABLE`（不验证区域、不返回空图）。
   */
  readPixels(target: RenderTargetId, options?: ReadPixelsOptions): ReadPixelsResult;
  /**
   * 从 RenderTarget 回读 RGBA8 像素（异步路径，ADR-0025）。
   *
   * - 输入/输出契约与同步 `readPixels` 完全相同：坐标左上原点、RGBA8、返回行序
   *   自上而下，区域校验、目标归属与存活（`NOT_FOUND`）、格式限制
   *   （`CAPABILITY_UNAVAILABLE`，details 含 `format`）、帧打开期间 `INVALID_STATE`、
   *   context/device 丢失 `INVALID_STATE` 语义一致；已提交待 present 的帧允许读回。
   * - **错误一律通过 rejected Promise 返回**：同步参数错误在异步方法中同样变成
   *   rejection，`EngineError` 的 `code` / `hint` / `details` 与同步路径一致，
   *   不会出现“有时同步抛、有时 reject”的混合行为。
   * - WebGL2 后端委托同步 `readPixels` 实现（异步版本只改变返回形态，不改变像素/
   *   行序/校验规则，也不改变帧状态机）；
   * - Null 后端与尚未实现异步回读的后端一律 reject `CAPABILITY_UNAVAILABLE`
   *   （不验证区域、不返回空图）；
   * - WebGPU 后端走 `copyTextureToBuffer` + `mapAsync` 异步路径（G4b-2b）；
   * - 与 `captureScreenshotAsync` 配套；调用不改变设备帧状态机（不 beginFrame /
   *   submit / present），失败或成功前后设备状态一致。
   */
  readPixelsAsync(
    target: RenderTargetId,
    options?: ReadPixelsOptions,
  ): Promise<ReadPixelsResult>;
}

export interface FrameEncoder {
  beginPass(desc: PassDesc): PassEncoder;
  endPass(): void;
  /** 可选：把本帧指令导出为字节流（为原生后端留口，当前实现可不实现或返回 null）。 */
  encode?(): Uint8Array | null;
}

export interface PassDesc {
  readonly label?: string;
  /**
   * 本 Pass 写入的目标 id；至少一个。多目标即 MRT，受 Capability 约束。
   * 命令流只携带 id（ADR-0015），设备按 id 解析目标并校验归属。
   */
  readonly targets: readonly RenderTargetId[];
  readonly clearColor?: readonly [number, number, number, number];
  readonly clearDepth?: number;
  readonly clearStencil?: number;
}

export interface PassEncoder {
  /** 管线声明的 bind group 槽位必须与之匹配；失败保持原状态。 */
  setPipeline(pipeline: PipelineHandle): void;
  /** 设置管线后，index 必须落在管线声明的布局范围内。 */
  setBindGroup(index: number, bindGroup: BindGroupHandle): void;
  /**
   * Buffer 的 usage 必须包含 `'vertex'`；`offsetBytes` 必须是 4 字节对齐的
   * 非负整数（WebGPU / WebGL2 共同子集）。draw 时会按管线顶点布局校验容量。
   */
  setVertexBuffer(slot: number, buffer: BufferHandle, offsetBytes?: number): void;
  /** Buffer 的 usage 必须包含 `'index'`；`offsetBytes` 必须是非负整数且按索引类型字节数对齐（uint16 → 2，uint32 → 4）。 */
  setIndexBuffer(buffer: BufferHandle, format: IndexFormat, offsetBytes?: number): void;
  /** 视口矩形；x / y / width / height 为有限数字，width / height > 0。 */
  setViewport(x: number, y: number, width: number, height: number): void;
  /** 裁剪矩形；x / y / width / height 为有限数字，width / height >= 0。 */
  setScissorRect(x: number, y: number, width: number, height: number): void;
  /**
   * 管线声明的 bind group 槽位必须全部已绑定；若管线声明了 vertexBuffers，
   * 其全部 slot 也必须已 setVertexBuffer。否则 `INVALID_STATE`。
   *
   * 内置变量语义（L0 契约，见 07 §13）：非索引绘制时 `vertex_index = firstVertex + i`；
   * `instance_index` 是本次绘制的 0 起始实例序号（**不含** `firstInstance`）。
   */
  draw(
    vertexCount: number,
    instanceCount?: number,
    firstVertex?: number,
    firstInstance?: number,
  ): void;
  /**
   * 同 `draw`：bind group 槽位与管线声明的 vertex buffer 槽位都必须完整，
   * 且必须先 `setIndexBuffer`（否则 `INVALID_STATE`）。
   *
   * Null 后端会校验索引缓冲容量 `offsetBytes + (firstIndex + indexCount) * indexSize`；
   * 由于命令流不读回索引值，无法验证索引引用的最大顶点是否落在顶点缓冲范围内
   * （仅能验证实例布局与最小顶点位置的边界）。
   *
   * 内置变量语义（L0 契约，见 07 §13）：`vertex_index` 等于索引缓冲值（**不含** `baseVertex`），
   * `instance_index` 是 0 起始实例序号（**不含** `firstInstance`）；`baseVertex` / `firstInstance`
   * 只影响属性读取（WebGL2 通过 attribute pointer 偏移仿真）。
   */
  drawIndexed(
    indexCount: number,
    instanceCount?: number,
    firstIndex?: number,
    baseVertex?: number,
    firstInstance?: number,
  ): void;
}
