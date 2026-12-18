# 07 — 图形抽象层（统一 Renderer API）

> 状态：已生效 ｜ 更新日期：2026-12-16
> 对应决策：[ADR-0007](../adr/0007-unified-renderer-multi-backend.md)、[ADR-0008](../adr/0008-wgsl-single-source.md)、[ADR-0011](../adr/0011-android-native-render-escalation.md)、[ADR-0015](../adr/0015-rendergraph-serialization-boundary.md)、[ADR-0016](../adr/0016-shader-stage-variants.md)、[ADR-0017](../adr/0017-frame-lifecycle-and-target-liveness.md)、[ADR-0018](../adr/0018-rendertarget-color-texture-export.md)、[ADR-0019](../adr/0019-renderer-l0-draw-contract.md)
> 关联：[01-render-target.md](01-render-target.md)、[02-platform-adapter.md](02-platform-adapter.md)
> 实现状态（2026-12-16）：`packages/graphics` 已落地后端无关 API（含 BindGroup / writeBuffer / writeTexture / viewport / scissor）、Capability / Feature Level 推导、RenderTarget 抽象（含 `destroyed` 与 `colorTexture`）、RenderGraph（依赖排序、单项 Capability 降级、clear 透传、降级事件默认经 `device.events`、target/input 归属/存活/重叠校验）、帧状态机（`beginFrame` / `submit` / `present` / `abortFrame`）、独立 `TransientTargetPool`、Null 后端与 Null 状态机补齐；构建期着色器链 `tools/shader-compiler` + `tools/build-shaders.ts`（naga 31.0.1）、阶段化 Shader + binding meta、顶点输入布局 / 对齐 / limits、Null draw 边界校验已落地。G0/G1/G2a 已落地：DOM-free `WebGL2Context` + fake GL 夹具 + `probeWebGL2Capabilities/Limits`、naga meta → `ShaderBindingMeta` loader、capability 求交与 L0 profile、绑定相关 limits / anisotropy、四类纹理 kind。G2b 前置 6 项契约已定稿并落地纯函数（BindingPlan、kind 门控、anisotropy implemented profile、writeTexture 行语义；内置变量语义与 context loss 生命周期规则见 §13）。本机 headless Chrome WebGL2 spike 已通过（`tools/spikes/webgl2-smoke`，含 JSON 报告、limits/stride 探测与清理加固）。**WebGL2 后端的资源与管线（G2b）、draw / 帧状态机（G2c）与 readPixels / 截图（G2d，ADR-0020）已落地；真实浏览器像素验证（`tools/spikes/webgl2-pixels`，11/11）已通过；context restore 尚未实现**；WebGPU 后端 L0 设备/绘制/真实回读/mipmap/帧内写 COW 见 ADR-0024～0026、0029；3D 跨后端坐标/剔除与 builtin 语义修正见 ADR-0038（fake 等级 1 + 真实 headless Chrome 等级 2 像素验收）。Engine 已提供可选 `EngineRenderer` 渲染回调（渲染实现由调用方注入）；TransientTargetPool 已通过 `TransientTargetSpec` 接入 RenderGraph（ADR-0021）。

## 1. 核心命题

**渲染器只依赖一个后端无关的接口。后端可以换，渲染器代码不动。**

```text
        Renderer 2D / Renderer 3D / PostProcess / UI / Particle
                            │
                            ▼
                ┌───────────────────────┐
                │    Renderer API       │   唯一接口
                │   (GraphicsDevice)    │   命令式 · 可序列化 · 无回调
                └───────────┬───────────┘
             ┌──────────────┼──────────────┐
             ▼              ▼              ▼
        WebGPU 后端     WebGL2 后端     Null 后端
        (L0–L3)         (L0–L1)         (Headless)
```

三条硬规则：

1. **禁止按后端名写分支。** 渲染器与业务代码里不允许出现 `if (backend === 'webgpu')`。差异一律通过 Capability / Feature Level 表达。
2. **渲染指令必须可序列化。** 用句柄引用资源，不用 JS 对象；不用闭包做绘制回调。理由见 [ADR-0011](../adr/0011-android-native-render-escalation.md)（为未来原生后端留升级空间）。
   > 边界（[ADR-0015](../adr/0015-rendergraph-serialization-boundary.md)）：需要序列化的是 **命令流**（`FrameEncoder` / `PassEncoder` 的参数与指令）；`RenderPass.execute` 等 Pass 编排是 JS 侧引擎控制逻辑，不进入序列化产物。
3. **L0 是交付底线。** 所有内容必须能在 L0 完整运行，L1+ 功能必须有降级路径。

## 2. Renderer API 形状

```ts
export type GraphicsBackendKind = 'webgpu' | 'webgl2' | 'null';

export interface GraphicsDevice {
  readonly backend: GraphicsBackendKind;
  readonly featureLevel: FeatureLevel;        // 0 | 1 | 2 | 3
  readonly caps: GraphicsCapabilities;        // 见 §3
  readonly limits: GraphicsLimits;
  readonly events: EventBus<GraphicsEvents>;  // 设备级事件通道（降级事件等）

  // ── 资源（全部返回句柄，不返回平台对象） ──
  createBuffer(desc: BufferDesc): BufferHandle;
  createTexture(desc: TextureDesc): TextureHandle;
  createSampler(desc: SamplerDesc): SamplerHandle;
  createShader(desc: ShaderDesc): ShaderHandle;
  createRenderPipeline(desc: PipelineDesc): PipelineHandle;
  createBindGroupLayout(desc: BindGroupLayoutDesc): BindGroupLayoutHandle;
  createBindGroup(desc: BindGroupDesc): BindGroupHandle;
  writeBuffer(handle: BufferHandle, data: ArrayBuffer | ArrayBufferView, offsetBytes?: number): void;
  writeTexture(handle: TextureHandle, data: ArrayBuffer | ArrayBufferView, options?: TextureWriteOptions): void;
  destroy(handle: ResourceHandle): void;

  // ── RenderTarget（见 01） ──
  createRenderTarget(desc: RenderTargetDescriptor): RenderTarget;
  /** 全局唯一的屏幕 RenderTarget，由设备初始化时创建并缓存。 */
  getScreenRenderTarget(): RenderTarget;

  // ── 帧 ──
  beginFrame(): FrameEncoder;
  submit(encoder: FrameEncoder): void;
  present(): void;
  abortFrame(encoder: FrameEncoder): void;
}

export interface FrameEncoder {
  beginPass(desc: PassDesc): PassEncoder;   // 绑定 RenderTarget（见 01）
  endPass(): void;
  /** 可选：把本帧指令导出为字节流（为原生后端留口，当前实现可返回 null） */
  encode?(): Uint8Array | null;
}
```

设计要点：

- **句柄而非对象**：`BufferHandle` / `TextureHandle` 是数字或字符串 ID，后端内部维护句柄 → 平台对象的映射。句柄可序列化，是"指令流可导出"的前提。
- **无回调**：`PassEncoder` 的绘制方法都是同步的 `draw(vertexCount, instanceCount, ...)`，不允许传入函数。
- **RenderTarget 统一**：屏幕只是 [01](01-render-target.md) 定义的 `RenderTarget` 的一个实现。
  按 ADR-0015，命令流中的 `PassDesc.targets` 使用 `RenderTargetId`（不是 RenderTarget 实例）；RenderGraph 编排层可持有 RenderTarget 对象做依赖推导。
  RenderTargetId 与资源句柄进程内全局唯一、永不复用；设备按 id 解析并校验归属。

### 2.1 绑定与命令 API（L0）

```ts
export type ShaderStage = 'vertex' | 'fragment' | 'compute';
export type BindGroupLayoutEntryKind =
  | 'uniform-buffer' | 'texture' | 'sampler' | 'storage-buffer' | 'storage-texture';

export interface BindGroupLayoutEntry {
  readonly binding: number;                 // @binding，非负整数，layout 内唯一
  readonly visibility: readonly ShaderStage[];
  readonly kind: BindGroupLayoutEntryKind;
}

export type BindGroupEntry =
  | { readonly binding: number; readonly buffer: BufferHandle; readonly offsetBytes?: number; readonly sizeBytes?: number }
  | { readonly binding: number; readonly texture: TextureHandle }
  | { readonly binding: number; readonly sampler: SamplerHandle };
```

- 管线：`PipelineDesc.bindGroupLayouts` 按 group index 顺序声明布局；`PassEncoder.setBindGroup(index, bindGroup)`。
- 命令：`PassEncoder.setViewport(x, y, w, h)`、`setScissorRect(x, y, w, h)`；`GraphicsDevice.writeBuffer` 同步上传字节。
- 绘制语义（[ADR-0019](../adr/0019-renderer-l0-draw-contract.md)）：viewport / scissor 使用**当前 Pass 目标的像素坐标、原点在左上角**（WebGPU 约定；WebGL2 后端换算为 `glY = targetHeight - y - height`）；`BlendMode` / `CullMode` / `depthTest` / `depthWrite` 的缺省值与 GL 状态、`VertexFormat` 的属性通道（float32* 走浮点属性，`uint8x4` / `uint16x2` / `uint16x4` 走 `vertexAttribIPointer` 整数属性）、`baseVertex` / `firstInstance` 的属性指针偏移仿真、draw 时按 BindingPlan 解析 BindGroup 的规则均在该 ADR 中固定。`setIndexBuffer` 的 `offsetBytes` 必须是索引类型字节数的整数倍（`uint16` → 2，`uint32` → 4）。
- Capability 规则：layout 的 `compute` 可见性依赖 `caps.compute`；`storage-buffer` / `storage-texture` 分别依赖 `caps.storageBuffer` / `caps.storageTexture`；缺失时返回 `CAPABILITY_UNAVAILABLE`。
- `sizeBytes` 省略时绑定长度为 `buffer.size - offsetBytes`，必须大于 0；当前 layout 兼容性按**句柄相等**判断（不是结构等价）。
- 限制：`GraphicsLimits.maxBindGroups`（Null 默认 4）；`maxVertexAttributes`（Null 默认 16）、`maxVertexBufferArrayStride`（Null 默认 2048，为 headless 夹具值；WebGL2 规范硬上限 255，4 字节对齐后有效 252）。
- 绑定相关 limits（G2a）：`maxTextureImageUnits`（每阶段保守值）、`maxCombinedTextureImageUnits`、`maxUniformBufferBindings`、`maxUniformBlockSize`、`maxVertexUniformBlocks`、`maxFragmentUniformBlocks`、`uniformBufferOffsetAlignment`、`maxAnisotropy`。WebGL2 探测与引擎值/平台值的区分见 §13。

### 2.2 着色器、顶点输入与纹理上传（ADR-0016）

```ts
export interface ShaderDesc {
  readonly label?: string;
  readonly stage: ShaderStage;               // 一个句柄对应一个 stage
  readonly language: ShaderLanguage;
  readonly code: string;
  readonly entryPoint?: string;              // 入口点唯一来源
  readonly bindings?: ShaderBindingMeta;     // glsl-es-300 变体的构建期 binding meta
}

export interface PipelineDesc {
  readonly vertexShader: ShaderHandle;
  readonly fragmentShader: ShaderHandle;
  readonly bindGroupLayouts?: readonly BindGroupLayoutHandle[];
  readonly vertexBuffers?: readonly VertexBufferLayout[];
  // primitive / colorFormat / depthFormat / sampleCount / blend / cullMode / depthTest / depthWrite
}
```

- 渲染管线必须链接 vertex 与 fragment 两个阶段；`createRenderPipeline` 校验句柄存在、stage 匹配、两阶段语言一致（不匹配 / 混用 `INVALID_ARGUMENT`）。
- `language: 'wgsl'` 必须显式提供非空 `entryPoint`；`language: 'glsl-es-300'` 必须提供 `bindings`（空 meta `{ uniformBlocks: [], textures: [] }` 合法），否则 `INVALID_ARGUMENT`。`stage: 'compute'` 在 `caps.compute === false` 时创建失败（`CAPABILITY_UNAVAILABLE`）。
- `ShaderBindingMeta` 是纯数据：`uniformBlocks[{group, binding, name?, glslName}]`、`textures[{kind, glslName, texture{...}, sampler?{...}}]`；由 `loadNagaShaderMeta` / `findNagaShaderStage` / `shaderBindingMetaFromNaga` 从 naga meta 的 stage 条目归一化加载（`sampler: null` 与空 `name` 省略、严格结构校验）。`ShaderTextureBindingKind` 覆盖 naga 的 `sampled-texture` / `storage-texture` / `depth-texture` / `external-texture`；loader 只做格式加载，设备/pipeline 必须按 Capability 门控（depth 采样属 L1、storage 与 external 不属 WebGL2 L0）。`ShaderStage` 包含 compute，但 compute 管线属 L2、暂未实现。
- 顶点布局：`VertexBufferLayout { slot, arrayStride, stepMode?: 'vertex' | 'instance', attributes: { shaderLocation, offset, format }[] }`；`VertexFormat` 支持 `float32 / float32x2 / float32x3 / float32x4 / uint8x4 / uint16x2 / uint16x4`。slot / shaderLocation 在管线内唯一；`arrayStride` 与 attribute `offset` 必须 4 字节对齐，`arrayStride <= limits.maxVertexBufferArrayStride`、`shaderLocation < limits.maxVertexAttributes`；`setVertexBuffer` 的 offset 也要求 4 字节对齐。
- 纹理上传：`writeTexture(handle, data, options?)`，`TextureWriteOptions { mipLevel?, originX?, originY?, width?, height?, bytesPerRow? }`。校验 format 的每像素字节、mip 级别、矩形边界与 `byteLength`。host upload（`writeBuffer` / `writeTexture`）不要求 usage 含 `copy-dst`（与既有 `writeBuffer` 语义一致）；后端可按需附加等价用途。`formatBytesPerPixel` 与 RenderTarget 显存估算共用同一字节表。
- `draw` / `drawIndexed` 前，pipeline 声明的 bind group 槽位与 vertex buffer slot 必须全部已绑定，否则 `INVALID_STATE`。
- Null 的 draw 边界校验：非索引 draw 校验 vertex buffer 容量 / stride / first* / count；索引 draw 还必须已 `setIndexBuffer`，并校验 index buffer 容量。**已知限制**：命令流不读回索引值，因此无法验证最大索引对应的顶点范围（真实后端必须负责）。
- 跨 Pass 采样：`RenderTarget.colorTexture`（ADR-0018）为离屏 `sampleCount=1` 目标提供稳定 `TextureHandle`，可直接用于 `BindGroup` texture entry / `writeTexture`；屏幕目标与 MSAA 目标返回 `null`；深度附件句柄留待 L1。

### 2.3 帧生命周期（ADR-0017）

```text
beginFrame → submit → present → beginFrame
beginFrame → abortFrame → beginFrame        （失败/放弃）
```

- `beginFrame()`：无打开帧、且无已提交未 present 帧时才允许。
- `submit(encoder)`：必须是当前打开帧且无打开的 Pass；提交后成为待 present 帧。
- `present()`：只对已提交未 present 帧有效；无提交帧/重复 present → `INVALID_STATE`。
- `abortFrame(encoder)`：丢弃当前打开帧（不 submit / 不 present / 不计 `framesSubmitted`），要求无打开的 Pass；之后可开始新帧。
- RenderGraph 在 Pass / beginPass 抛错时调用 `abortFrame`，不提交半帧。
- `abortFrame` 是 **best-effort**：WebGL2 已立即执行的命令无法回滚，渲染方下一帧必须自行 clear；不得把 abort 当回滚保证。
- `present()` 失败不改变待 present 状态，可重试；持续失败按设备丢失处理（需要重建 GraphicsDevice）。`abortFrame` 不接受已提交帧。

## 3. Capability 与 Feature Level

### 3.1 Feature Level

| Level | 能力 | 谁满足 |
|---|---|---|
| **L0 Baseline** | 单 Color Attachment（RGBA8）、深度缓冲、UBO、纹理采样、实例化、Blend、Scissor/Viewport | WebGL2、WebGPU（全部） |
| **L1** | RGBA16F 渲染目标、深度纹理采样、MSAA 4x、**MRT（≤4）** | WebGL2（需扩展）、WebGPU（**微信小游戏除外：无 MRT**） |
| **L2** | Compute Shader、Storage Buffer / Texture、Indirect Draw、Timestamp Query | WebGPU（**微信小游戏不支持异步管线编译与 timestampWrites**） |
| **L3** | 逐项扩展特性 | 按 `adapter.features` 动态发现 |

### 3.2 Capability 集合

**Feature Level 由 Capability 推导，不由后端名推导。**

```ts
export interface GraphicsCapabilities {
  // L0
  uniformBuffer: boolean;
  instancing: boolean;
  nonPowerOfTwoMipmap: boolean;
  // L1
  floatRenderTarget: boolean;      // RGBA16F 可渲染
  depthTextureSampling: boolean;
  msaa: 1 | 2 | 4;
  mrt: number;                     // 最大 Color Attachment 数（微信 WebGPU = 1）
  // L2
  compute: boolean;
  storageBuffer: boolean;
  storageTexture: boolean;
  indirectDraw: boolean;
  timestampQuery: boolean;
  // 其它
  asyncPipelineCompile: boolean;   // 微信 WebGPU = false
  errorScope: boolean;             // 微信 WebGPU popErrorScope 恒 null
  shaderLanguage: readonly ('wgsl' | 'glsl-es-300')[];
  extensions: readonly string[];   // L3：按 adapter.features 逐项发现
}
```

**推导规则（`deriveFeatureLevel`）**：

- **L0**：`uniformBuffer` ∧ `instancing` ∧ `nonPowerOfTwoMipmap`（基线；不满足时设备不得被创建——Null 设备在构造时校验，其它后端必须同样拒绝）；
- **L1**：L0 ∧ `floatRenderTarget` ∧ `depthTextureSampling` ∧ `msaa === 4` ∧ `mrt >= 2`；
- **L2**：L1 ∧ `compute` ∧ `storageBuffer` ∧ `storageTexture` ∧ `indirectDraw` ∧ `timestampQuery`；
- **L3**：L2 ∧ `extensions.length > 0`。

L1 / L2 都是**整组能力**，缺任意一项则级别封顶在下级（连续推导）。单项能力是否可用一律读 `caps` 本身，不要用 level 数字代替。

### 3.3 降级规则

- Capability 为 `false` 时，对应功能**必须**走降级路径或明确报错，禁止静默产出错误画面。
- 降级发生在 **RenderGraph 层**：同一个 Pass 契约提供两个实现，按 Capability 选一个。判定同时检查 `minFeatureLevel` 与 `requires?: Partial<GraphicsCapabilities>`；
  `requires` 的 boolean 只能要求 `true`，数值能力按实际值 `>=` 要求值，数组能力要求包含全部元素。有条件 Pass 必须提供严格更弱的 `fallback` 链，最终落到无条件 Pass。
- 降级事件 `GraphicsDegradedEvent` 含 `missingCapabilities`（主 Pass 未满足的 `featureLevel:N` / 能力 key / `key>=N` / `key:value`）；
  `RenderGraph` 未显式传入 `events` 时发到 `device.events`，显式传入时只发该总线。可由 `game.get_capabilities` / `game.get_errors` 读取（Engine 接入待完成）。

```text
L2 可用：   GpuCullPass(compute) → indirectDraw
L2 不可用： CpuCullPass          → draw          （同一输出语义）
```

**渲染器主体代码零分支。**

## 4. 后端选择流程

```text
启动
 │
 ├─ 项目清单声明 backend: 'auto' | 'webgpu' | 'webgl2'
 │
 ├─ 'webgpu' 强制 → 尝试 WebGPU，失败报错（不静默降级）
 ├─ 'webgl2' 强制 → 直接 WebGL2
 └─ 'auto'（默认）
      ├─ 1. 探测 GPU 入口（navigator.gpu / wx.getGPU()）
      ├─ 2. requestAdapter() → null 则降级 WebGL2
      ├─ 3. requestDevice() → 失败则降级 WebGL2
      ├─ 4. context.configure({ device }) → 失败则降级 WebGL2
      ├─ 5. 读取 adapter.features / limits → 生成 Capability 集合
      ├─ 6. 推导 Feature Level
      └─ 7. 校验项目声明的 minFeatureLevel，不满足则报错
```

**降级必须重建 Canvas 上下文**：同一个 Canvas 上 `getContext('webgpu')` 与 `getContext('webgl')` 不能共存（微信小游戏已核验）。所以降级路径是"换后端 + 重建上下文 + 重新创建所有 GPU 资源"，不是运行时热切换。

**降级后不支持再升级**：整个会话固定在一个后端上。

## 5. 着色器

详见 [ADR-0008](../adr/0008-wgsl-single-source.md)。要点：

- **WGSL 是唯一事实来源**（`assets/shaders/*.wgsl`）。
- 构建期用 naga 转译出 **GLSL ES 3.00** 变体 + 绑定映射 meta。
- 运行期按 `caps.shaderLanguage` 与加载层选择变体（不得按后端名分支），**不携带对方变体**；**禁止运行时转译**。
- 共享着色器禁用 Compute / Storage / 其他 WebGL2 无法表达的特性，构建期 linter 拦截。
- Compute 着色器独立成文件，声明 `minFeatureLevel: 2`（或 `requires: { compute: true }`）。
- 每个着色器有 **golden image 一致性测试**，WebGPU 与 WebGL2 双路径比对。

> **实现状态（2026-12-15）**：最小构建链已落地：`tools/shader-compiler`（Rust + naga 31.0.1，构建期）读取 WGSL 输出 vertex / fragment 两份 GLSL ES 3.00 + binding meta；
> `tools/build-shaders.ts` 负责 lint → cargo build → 转译，产物在 `dist/shaders/`（gitignore，不提交生成 GLSL）；`tools/shaders/lint-wgsl.ts` 拦截 `@compute`、storage、扩展等共享着色器禁用项。
> ADR-0016 已落地：`ShaderDesc` 按 stage 建模、`PipelineDesc` 链接 vertex/fragment 两个 shader 句柄；WGSL 显式 entryPoint、GLSL 必须 bindings、两阶段语言一致，compute 按 caps 门控。naga meta 的 stage 条目通过 `api/shader-meta.ts` 归一化为 `ShaderBindingMeta`（2026-12-16）。
> 真实引擎着色器源目录 `assets/shaders/` 已落地：`sprite-batch.wgsl`（ADR-0022）经 `tools/build-engine-shaders.ts`（`bun run build:engine-shaders`）构建到 `dist/shaders/`（不入库），`renderer-2d` 通过生成物 `SpriteBatchShader` 创建管线；构建期 naga 31.0.1 实测其 fragment 不引用 Globals UBO，BindingPlan 仅生成 vertex 阶段 UBO block。
> 已知限制：当前只接受 vertex / fragment（compute 随 L2 补齐）；linter 是最小词法规则，尚未覆盖 helper 调用图、数组长度/运行时反射、显式 LOD 语义差异等 ADR-0008 全部条目。

## 6. 后端矩阵

| 平台 | 首选 | 降级 | 备注 |
|---|---|---|---|
| PC Web | WebGPU | WebGL2 | Linux 覆盖不全，必须有 WebGL2 |
| H5（移动浏览器） | WebGPU | WebGL2 | Android Chrome 121+；iOS Safari 26+；Firefox Android 无 WebGPU |
| Android WebView | WebGPU | WebGL2 | WebView 121+（需真机实测） |
| 微信小游戏 | WebGPU（**第一阶段默认 WebGL2，WebGPU 为实验开关**） | WebGL2 | 仅 Android，微信 ≥ 8.0.79 / 基础库 ≥ 3.17.3 / Android ≥ 10.0 |
| 抖音小游戏 | 待核验 | WebGL2 | 当前按 WebGL2 规划 |
| Headless | — | Null | 逻辑模拟（ADR-0006） |

> 微信小游戏 WebGPU 的完整限制清单见 [platform/wechat-minigame.md](../platform/wechat-minigame.md) 与 [ADR-0007](../adr/0007-unified-renderer-multi-backend.md) §5。**不要假定"是 WebGPU 就有 MRT / 异步管线编译 / Timestamp Query"。**

## 7. 与 RenderTarget 的关系

[01-render-target.md](01-render-target.md) 定义的 `RenderTarget` 抽象**保持不变，且现在更有价值**：

| RenderTarget 实现 | WebGPU | WebGL2 |
|---|---|---|
| `ScreenRenderTarget` | `context.getCurrentTexture()` | 默认帧缓冲（`bindFramebuffer(null)`） |
| `TextureRenderTarget` | `GPUTexture` + `GPUView` | `Framebuffer` + `Texture` |
| `MrtRenderTarget` | 多 `colorAttachments`（**微信不支持**） | 多 `drawBuffers`（需 `EXT_draw_buffers` 内建于 WebGL2） |
| `CubeRenderTarget` | Cube `GPUTexture` | Cube FBO |

- **屏幕只是 RenderTarget 的一个实现**，这条不变。
- 离屏渲染的核心仍然是 **Framebuffer/Texture**，不是 OffscreenCanvas。
- `isScreen` 字段仅用于调试与截图路径判断，不参与渲染分支。
- `estimatedBytes` 纳入 Memory Budget 的 `textures` 分类（跨后端统一估算规则）。

## 8. 环境系统与全局参数

Environment Controller 产出全局参数块，各 Pass 统一消费（见 [01](01-render-target.md) §6）：

| 后端 | 全局参数承载方式 |
|---|---|
| WebGPU | `@group(0) @binding(0) var<uniform> env: EnvironmentUniforms` |
| WebGL2 | `layout(std140) uniform EnvironmentBlock { ... }` |

- 同一份 WGSL 声明，转译后由 meta 映射到 uniform block。
- 天气/时间变化时更新一次，**不逐帧遍历所有物体**。

**P3 实现状态（2026-12-16，ADR-0030）**：`@ventogame/environment-renderer` 提供 `EnvironmentUniformBuffer`（96 字节 `['uniform','copy-dst']`，仅 `controller.uniformVersion` 变化时 `writeBuffer` 一次，`sync()` 同版本返回 false，多 Pass 共享）与 `EnvironmentSkyRenderer`/`EnvironmentWeatherRenderer`/`EnvironmentSurfaceRenderer`（全屏三角形、显式 pipeline/layout/bind group、`render(passEncoder)`、显式 `dispose`，不按后端名分支）；GLSL ES 3.00 经构建期 naga 生成、WebGPU 运行时使用 WGSL 变体（规范顶点 `clip.y=-1` 顶部约定见 ADR-0030）；真实 Chrome 159 WebGL2 vs WebGPU 五预设 tolerance 0 0 像素差异（`tools/spikes/environment-demo` 36/36，等级 2 仅本机，非真机/微信）。引擎 `PassEncoder.setPipeline` 要求当前槽位 layout 一致，因此 Sky/Surface/Weather 必须拆为独立串行 RenderPass；WebGPU 真实驱动同帧多写像素用例、实例化粒子、真机验证仍待做。

**P4 渲染模块（2026-12-16，ADR-0034）**：`@ventogame/text`（内置 5×7 ASCII 字体子集/图集 RGBA8 bottom-up 匹配 ADR-0026、`uploadFontAtlas` 显式释放、`layoutText` 换行/对齐、Unicode 码点 `Typewriter`、`buildTextSprites/addTextToBatch` 复用 SpriteBatch）与 `@ventogame/renderer-tilemap`（正交/等距瓦片精灵、图集 UV、层/深度排序、动画帧、AABB 裁剪、`buildTileMapSprites/drawTileMap`）均只依赖统一 Renderer API/`Sprite`，不新增着色器、不按后端名分支、不拥有调用方纹理；`@ventogame/renderer-2d` 新增确定性 `SpriteAnimation`（帧 uvRect/事件/循环/`toSprite`，ADR-0032）。全部为 fake/Null 等级 1 测试，真实浏览器字形/瓦片方向与像素一致性待后续 RPG 视觉 Demo 验证。
- UI Pass 不消费世界光照参数（UI 不受世界光照影响）。

## 9. 截图路径

```ts
screenshot(options?: { target?: RenderTargetId; format?: 'png' | 'jpeg' }): Promise<Uint8Array>;
```

- 默认取 Screen RenderTarget。
- WebGPU：`copyTextureToBuffer` → 映射读取；或屏幕目标走 `canvas.toDataURL()`。
- WebGL2：`readPixels`。
- 小游戏：屏幕目标走 Canvas `toDataURL`；离屏目标必须 `readPixels`（抖音可能缺 `canvasGetImageData`）。
- **Headless 返回 `CAPABILITY_UNAVAILABLE`，不返回空图。**

**G2d 实现（2026-12-16，[ADR-0020](../adr/0020-l0-pixel-readback-and-screenshot.md)）**：`GraphicsDevice.readPixels(target, { x?, y?, width?, height? })` 返回 `{ width, height, data }`，坐标为左上原点、RGBA8 行优先自上而下；L0 仅支持 `RGBA8` 目标（其他格式 `CAPABILITY_UNAVAILABLE`），打开帧期间 `INVALID_STATE`，目标失效 `NOT_FOUND`，Null 一律 `CAPABILITY_UNAVAILABLE`。`captureScreenshot(device, { target?, format? })` 默认屏幕目标与 PNG（`encodePngRgba8`：stored deflate、零依赖、确定性输出）；`jpeg` 在 L0 返回 `CAPABILITY_UNAVAILABLE`。`GraphicsEvents.GRAPHICS_CONTEXT_LOST` 在 WebGL2 首次观察 context 丢失时发一次；`present` 失败语义与 `abortFrame` 错误优先级按 ADR-0020 §4 固定（WebGL2 present 状态型不失败；abort 二次错误不覆盖原始错误）。`readPixelsAsync` / `captureScreenshotAsync` 已按 [ADR-0025](../adr/0025-async-pixel-readback-and-screenshot.md) 落地（WebGL2 委托同步路径、Null reject `CAPABILITY_UNAVAILABLE`；错误统一 rejection；同步 API 不变），WebGPU 真实异步回读属 G4b-2b；JPEG 编码与小游戏 `toDataURL` 路径仍待上层切片。

## 10. 质量控制与降级的协作

Quality Controller（需求 §6.9）在 Feature Level 之上再叠一层**动态调整**：

| 手段 | 说明 |
|---|---|
| 降低 renderScale | 减少片元负载，不改变 Feature Level |
| 降低 MSAA / 关闭后处理 Pass | 在 RenderGraph 层禁用 Pass |
| 降低粒子数量 / 阴影分辨率 | 资源侧参数 |
| 关闭 L1/L2 特性 | 需走降级路径（不是简单关掉），会触发 `GRAPHICS_FEATURE_DEGRADED` |

参考指标：CPU 帧耗时、GPU 帧耗时、P95/P99 帧时间、FPS、内存压力、丢帧。

## 11. 禁止事项

- 禁止在渲染器 / 业务代码里按后端名写分支。
- 禁止渲染指令依赖闭包或回调（必须可序列化）。
- 禁止运行时转译着色器。
- 禁止提交手写 GLSL。
- 禁止在共享着色器里使用 Compute / Storage 特性。
- 禁止 L1/L2 功能没有降级路径。
- 禁止降级不上报事件（静默降级）。
- 禁止假定 WebGPU 一定具备 MRT / 异步管线编译 / Timestamp Query / `popErrorScope`。
- 禁止用 OffscreenCanvas 承载后处理中间结果（见 [01](01-render-target.md)）。
- 禁止把 Skia 作为引擎渲染后端（见 [ADR-0011](../adr/0011-android-native-render-escalation.md)）。

## 12. 待验证项

- Android WebView WebGPU 真机可用率与最低版本。
- 抖音小游戏 WebGPU 支持情况。
- 微信小游戏 WebGPU 在 iOS 上的时间表。
- 两后端 golden image 一致性（色彩空间、深度精度、MSAA resolve、Blend 精度）。
- 运行时基础包体增量（双后端 + 双 shader 变体）。
- naga 转译的 GLSL ES 3.00 覆盖边界。
- WebGPU Compatibility Mode（映射 GLES 3.1）在低端 Android 的实际表现。

## 13. WebGL2 上下文注入与验证证据等级

- **上下文注入边界（G0 已落地接口）**：`packages/graphics/src/webgl2/` 提供 DOM-free 的 `WebGL2Context`（opaque GL 句柄）、GL 常量、`probeWebGL2Capabilities/Limits` 与 `tests/fixtures/webgl2-fake-context.ts`。WebGL2 后端只接受 Platform Adapter 注入的结构化 context；`packages/graphics` 不依赖 `document` / `window` / 平台 API。G3 Browser Platform Adapter 已提供最小 canvas / WebGL2 context 注入（`CanvasLike` + `GraphicsContextLike { kind, raw }`，由上层适配为 `WebGL2Context`），不反向依赖 graphics 包。
- **证据等级**：`Null 逻辑测试 < 单测 fake GL < 本机 headless Chromium WebGL2 < 目标真机 / Android WebView / iOS Safari / 微信小游戏真机`。Headless 浏览器只算 CI 模拟，不能代替真机；SwiftShader 只能证明软件语义，不能作性能或驱动证据。
- **WebGL2 平台硬限制（核验 2026-12-16）**：vertex attribute stride 上限 **255 字节**（按引擎 4 字节对齐后有效 **252**）；`MAX_VERTEX_ATTRIB_STRIDE`（0x82E5）不是 WebGL2 的 getParameter 查询项，查询会产生 `INVALID_ENUM`。另：对 `FLOAT` 属性，stride 必须是数据类型大小（4 字节）的倍数，因此 `stride=255` 实际返回 `INVALID_OPERATION`（不是 `NO_ERROR`）；`stride=256` 超出上限返回 `INVALID_VALUE`；`stride=252` 正常。来源：[Khronos WebGL 2.0 spec §Vertex Attribute Data Stride](https://registry.khronos.org/webgl/specs/latest/2.0/#VERTEX_STRIDE) 与 [WebGL Buffer Offset and Stride Requirements](https://registry.khronos.org/webgl/specs/latest/1.0/#BUFFER_OFFSET_AND_STRIDE)。本机 Chrome 159 headless（ANGLE Metal 与 SwiftShader 两种 renderer）逐项实测（2026-12-16）；limits 数值随驱动变化，不能当作平台常量。因此 WebGL2 的 `maxVertexBufferArrayStride` 报原始上限 255；Null 的 2048 只是 headless 夹具值。
- **探测规则（G0/G2a）**：`EXT_color_buffer_float` → `floatRenderTarget`；`MAX_SAMPLES` → `msaa`（映射 1/2/4）；`MAX_DRAW_BUFFERS` → `mrt`（clamp 1..4，且与 `MAX_COLOR_ATTACHMENTS` 取 min）；WebGL2 核心 depth texture sampling = true；L2 五项、`asyncPipelineCompile`、`errorScope` 均为 false；`shaderLanguage = ['glsl-es-300']`；`extensions = []`（L3 注册表未建立）。`maxTextureDimension2D = MAX_TEXTURE_SIZE`、`maxVertexAttributes = MAX_VERTEX_ATTRIBS`、`maxVertexBuffers` 按 `MAX_VERTEX_ATTRIBS` 映射、`maxColorAttachments = MAX_COLOR_ATTACHMENTS`；`maxBindGroups = 4` 与 `maxBufferSize = 64MiB` 是引擎值，不是平台查询值。G2a 新增：`maxTextureImageUnits = min(MAX_VERTEX_TEXTURE_IMAGE_UNITS, MAX_TEXTURE_IMAGE_UNITS)`（每阶段保守值）、`maxCombinedTextureImageUnits`、`maxUniformBufferBindings`、`maxUniformBlockSize`、`maxVertexUniformBlocks`、`maxFragmentUniformBlocks`、`uniformBufferOffsetAlignment`、`maxAnisotropy`（`EXT_texture_filter_anisotropic` 存在时读 `MAX_TEXTURE_MAX_ANISOTROPY_EXT`，否则 1）。规范最小值回退：16 / 32 / 24 / 16384 / 12 / 12 / 256；均需以 WebGL2/GLES 3.0 表为准。两个 probe 在 context 已丢失时抛 `INVALID_STATE`，不查询、不消费 GL 错误队列；仍不查询 `MAX_VERTEX_ATTRIB_STRIDE`、不调用 `getError`。
- **Capability 求交（G2a 契约）**：`probeWebGL2Capabilities` 返回 **WebGL2 平台事实**，不能直接作为 `GraphicsDevice.caps`。设备创建时使用 `resolveWebGL2DeviceCapabilities(platformCaps, implemented = WEBGL2_L0_IMPLEMENTED_CAPABILITIES)`，即 `intersectGraphicsCapabilities(platform, implemented)`（boolean 取 AND、`msaa`/`mrt` 取 min、`shaderLanguage`/`extensions` 取交集）。当前 L0 已实现 profile 只声明 L0：即使平台检测出 L1，L0 设备的 `featureLevel` 仍为 0。后端的 `device.caps` 永远只描述已实现能力。
- **WebGL2 L0 绑定分配策略（G2 契约，G2b/G2c 实现）**：在管线创建时根据 `PipelineDesc.bindGroupLayouts` 与两个阶段的 `ShaderBindingMeta` 计算 BindingPlan：
  - 每个唯一的 `(group, binding)` uniform buffer 条目分配一个 UBO binding point；同一 block 被 vertex/fragment 共用时映射到同一点；按 `maxUniformBufferBindings`、`maxVertexUniformBlocks`、`maxFragmentUniformBlocks`、`maxUniformBlockSize` 校验；BindGroup 的 buffer offset 必须满足 `uniformBufferOffsetAlignment`。
  - 每个唯一的 `(group, binding)` 纹理条目按 sampler 绑定位置分配 texture unit：同一纹理 + 同一 sampler 跨阶段共用同一 unit；同一纹理在 vertex / fragment 使用不同 sampler 时拆成不同 unit（WebGL2 每个 unit 只有一个 sampler 状态），对应 sampler entry 绑定到同一 unit；按每阶段 `maxTextureImageUnits` 与合计 `maxCombinedTextureImageUnits` 校验。meta 中的 group 必须与 `bindGroupLayouts[index]` 的槽位一致，阶段可见性必须覆盖使用该条目的 stage；layout 中未被 shader 引用的额外条目可存在，但不会绑定。
  - 绑定计划的纹理单元 / UBO 点是 **pipeline 作用域**，不是跨管线全局状态；每次 draw 由当前 BindGroup 的句柄重新解析资源（因此目标 `colorTexture` resize 后逻辑句柄稳定，但原生绑定必须按当前纹理对象重建；WebGPU 后端需重建原生 bind group）。
- **baseVertex / firstInstance（G2 契约，G2c 实现）**：WebGL2/GLES 3.0 没有原生 base instance / base vertex。后端对非负值采用仿真：`baseVertex` 加到每个 per-vertex attribute pointer 的偏移（`baseVertex * arrayStride`，仅 indexed draw），`firstInstance` 加到每个 per-instance attribute pointer 的偏移（`firstInstance * arrayStride`）；负值由 API/Null 契约拒绝。该仿真必须在 fake GL 调用序与真实浏览器测试中覆盖；Null 接受非负值的边界测试不能替代该实现。
- **anisotropy / context loss（G2 契约）**：`maxAnisotropy` 由 Capability/limits 探测；`createSampler` 请求超过上限返回 `CAPABILITY_UNAVAILABLE`，不得静默 clamp；WebGL2 后端在扩展可用时用 `samplerParameterf(TEXTURE_MAX_ANISOTROPY_EXT, …)` 实现。context 已丢失时两个 probe 抛 `INVALID_STATE`；设备首次观察丢失时发 `GRAPHICS_CONTEXT_LOST` 事件（ADR-0020），恢复仍需上层重建 context + 设备 + 资源，不存在原地 restore API。
- **本机 spike（2026-12-15 initial / 2026-12-16 limits+stride）**：`tools/spikes/webgl2-smoke/README.md` 记录 Chrome 159 headless 实测：WebGL2 context 可用、clear + `readPixels` 精确通过、naga 生成的 vertex/fragment GLSL 编译链接通过；2026-12-16 增加可复现的 `page.webgl2.limits` / `caps` / `stride` JSON 字段（13 个 `getParameter`、扩展、stride 252/255/256 错误码）。宿主 GPU 与 SwiftShader 的 limits 不同，均只属证据等级 2（CI 模拟）。**2026-12-16 新增 `tools/spikes/webgl2-pixels`**：真实 headless Chrome 中通过 Bun 打包页面驱动 `WebGL2GraphicsDevice`，验证 FBO / UBO / texture+sampler / viewport / scissor / blend / depth / 多 Pass `colorTexture` 采样 / resize / `readPixels` 像素；修复真实 naga meta 跨阶段 UBO block 名问题后，宿主 GPU（ANGLE Metal）与 SwiftShader 均 11/11 通过（见该目录 README）；证据等级仍为 2，不等于真机，MSAA / MRT / 真机 / golden image 未覆盖。

- **G2b 前置契约修订（2026-12-16 定稿；对应 drift-audit-6 的 6 项 P1）**：
  - **BindingPlan 语义**：`packages/graphics/src/webgl2/binding-plan.ts` 的 `buildWebGL2BindingPlan` 是唯一分配规则：每个唯一 `(group, binding)` uniform block 分配一个 UBO binding point（同一 block 跨阶段共用同一点），计划中每个 block 必须有有效的 `UNIFORM_BLOCK_DATA_SIZE`（正整数且 `<= limits.maxUniformBlockSize`），block 总数 `<= maxUniformBufferBindings`，vertex / fragment 阶段各自使用的 block 数分别 `<= maxVertexUniformBlocks` / `maxFragmentUniformBlocks`；每个唯一 `(group, binding)` 纹理条目按 sampler 绑定位置分配 texture unit：同一纹理 + 同一 sampler 跨阶段共用同一 unit；同一纹理在 vertex / fragment 使用不同 sampler 时拆成不同 unit（同一 unit 只有一个 sampler 状态，draw 时两个 unit 都绑定同一纹理对象并各自绑定 sampler），每阶段纹理单元数 `<= maxTextureImageUnits`、两阶段合计（各阶段去重后相加）`<= maxCombinedTextureImageUnits`；meta 的 `group` 必须落在 `bindGroupLayouts` 槽位内、binding 必须由对应 layout 声明且 `visibility` 覆盖使用该条目的阶段；layout kind 必须与 meta 一致（uniform block → `uniform-buffer`；`sampled-texture` / `depth-texture` → `texture`；`storage-texture` → `storage-texture`；sampler entry → `sampler`）。layout 中未被 shader 引用的额外条目允许存在但不进入计划。Uniform Buffer 绑定范围按 `resolveWebGL2UniformBindingRange` 校验：`offsetBytes` 满足 `uniformBufferOffsetAlignment`、`sizeBytes > 0`、`offset + size <= buffer.size`。绑定计划是 pipeline 作用域，每次 draw 由当前 BindGroup 句柄重新解析资源。
  - **shader 纹理 kind 的设备层 Capability 门控**：`sampled-texture` 属 L0；`depth-texture` 需要 `caps.depthTextureSampling`（L1）；`storage-texture` 需要 `caps.storageTexture`（L2）；`external-texture` 不在 WebGL2 L0 范围内。门控在设备 / pipeline / BindingPlan 层执行（`assertWebGL2ShaderTextureKind`），缺失报 `CAPABILITY_UNAVAILABLE`；loader 四种 kind 都做格式加载、不提前拒绝。Null 后端的 `createShader` 结构校验不变（不按设备能力门控）。
  - **`vertex_index` / `instance_index` 对 baseVertex / firstInstance 的语义**：L0 契约与 GLSL ES 3.00 原生语义一致：`vertex_index` 在索引绘制时等于索引缓冲中的值（**不含** `baseVertex`），非索引绘制时等于 `firstVertex + i`；`instance_index` 是本次绘制的 0 起始实例序号（**不含** `firstInstance`）。`baseVertex` / `firstInstance` 只通过 per-vertex / per-instance attribute pointer 偏移影响属性读取（仿真），不改变内置变量。shader 不得假设 `vertex_index` 包含 `baseVertex` 或 `instance_index` 包含 `firstInstance`；未来 WebGPU 后端必须对齐此契约（待实现时核对）。
  - **context loss 设备生命周期规则**：设备创建时 `isContextLost() === true` 直接抛 `INVALID_STATE`；创建后一旦丢失，设备进入终态（不原地恢复）：所有触达 GPU 的操作（`create*`、`writeBuffer`、`writeTexture`、`beginFrame` / `submit` / `present` / `abortFrame` 与绘制）抛 `INVALID_STATE`，提示重建 GraphicsDevice 与全部资源；`destroy(handle)` 在丢失态仍允许（仅清理句柄表、不调用 GL），保持幂等；`caps` / `limits` / `featureLevel` 等只读元数据仍可读取；恢复由上层重建 context + 新建设备 + 重新创建全部资源完成（G3）；设备在首次观察丢失时发出 `GRAPHICS_CONTEXT_LOST` 事件（ADR-0020）。
  - **anisotropy 纳入 implemented profile**：设备 limits 与 caps 遵循同一"平台事实 ∩ 已实现能力"原则：`resolveWebGL2DeviceLimits(platformLimits, implemented = WEBGL2_L0_IMPLEMENTED_LIMITS_PROFILE)` 以 `maxAnisotropy = min(platform.maxAnisotropy, implemented.maxAnisotropy)` 求交（L0 已实现上限 16；扩展缺失时平台值为 1，求交后仍为 1）。`createSampler` 请求超过 `limits.maxAnisotropy` 仍报 `CAPABILITY_UNAVAILABLE`（不静默 clamp）。
  - **`writeTexture.bytesPerRow` / `UNPACK_ROW_LENGTH` 语义**：`resolveTextureWriteLayout`（`api/texture-write.ts`）是后端无关的唯一解析规则：`bytesPerRow` 缺省 `width * bytesPerPixel`；显式提供时必须 `>= width * bytesPerPixel` 且是 `bytesPerPixel` 的整数倍（否则 `INVALID_ARGUMENT`）；所需字节数 `= bytesPerRow * (height - 1) + width * bytesPerPixel`。WebGL2 上传用 `rowLengthPixels = bytesPerRow / bytesPerPixel` 设置 `UNPACK_ROW_LENGTH`，并设 `UNPACK_ALIGNMENT = 1`；上传后恢复默认（`UNPACK_ROW_LENGTH = 0`、`UNPACK_ALIGNMENT = 4`）。`RGBA16F` 上传数据按半浮点 `Uint16Array` + `HALF_FLOAT`（每像素 8 字节）；`RGBA16F` 作为 render target 仍受 L1 `floatRenderTarget` 门控（L0 报 `CAPABILITY_UNAVAILABLE`）。
  - **G2b 实现事实（2026-12-16；`webgl2/device.ts` / `webgl2/render-target.ts` / `webgl2/formats.ts` / `api/validation.ts`）**：
    - 设备 `WebGL2GraphicsDevice(gl, options?)` 构造时探测平台能力与限制并与已实现 profile 求交（`resolveWebGL2DeviceCapabilities` / `resolveWebGL2DeviceLimits`）；`gl.isContextLost()` 在构造期为 true 直接抛 `INVALID_STATE`；`drawingBufferWidth/Height` 必须为正整数。`ScreenRenderTarget` 无 `colorTexture`，`width/height` 实时读取 `drawingBuffer`，`resize()` 抛 `CAPABILITY_UNAVAILABLE`（画布尺寸归平台 / Browser Adapter）；其 `depthFormat` 记为 `'Depth24'`（`WebGL2Context` 不暴露默认帧缓冲深度位深查询，G3 Browser Adapter 负责记录实际 context 属性）。
    - 资源创建用 `texStorage2D` 分配不可变纹理存储（`levels = mipmaps ? floor(log2(max(w,h)))+1 : 1`）；`TextureDesc` 不带 filter / wrap，默认 `TEXTURE_MIN/MAG_FILTER = LINEAR(_MIPMAP_LINEAR) / LINEAR`、`WRAP = CLAMP_TO_EDGE`（未绑定 Sampler 时生效）。`BufferDesc` 按 usage 背后的 GL 绑定目标维护独立 `WebGLBuffer` 副本（`glBuffers`：vertex → `ARRAY_BUFFER`、index → `ELEMENT_ARRAY_BUFFER`、uniform → `UNIFORM_BUFFER`；copy-* / storage-only 兜底 `ARRAY_BUFFER`），均按 `STATIC_DRAW` 分配；`writeBuffer` 对全部副本同步 `bufferSubData`，draw 路径按目标取用副本，destroy 删除全部副本。**2026-12-16 修复**：初版无条件绑定 `ARRAY_BUFFER` 违反 WebGL「一个 WebGLBuffer 只能绑定一个 target」规则，导致真实浏览器中 `drawIndexed` 报 `0x502`；真实浏览器回归 `tools/spikes/web-2d-demo` 与 `tests/webgl2-buffer-targets.test.ts` 已锁定该行为。
    - `writeTexture` 按 `resolveTextureWriteLayout` 校验后：`pixelStorei(UNPACK_ALIGNMENT, 1)`、`pixelStorei(UNPACK_ROW_LENGTH, rowLengthPixels)` → `texSubImage2D`（RGBA16F 将同字节段包装为 `Uint16Array` 视图 + `HALF_FLOAT`，不复制数据；RGBA8/R8/RG8 为 `Uint8Array` + `UNSIGNED_BYTE`）→ finally 恢复 `UNPACK_ROW_LENGTH = 0`、`UNPACK_ALIGNMENT = 4` 并解绑纹理。`mipmaps: true` 且本次为完整 mip 0 上传时自动调用 `generateMipmap`（引擎不暴露独立 generateMipmap API）；子区域或非 mip 0 上传不生成。
    - 管线创建：`linkProgram` 后逐个查询两阶段 meta 引用的 uniform block 的 `UNIFORM_BLOCK_DATA_SIZE`（`getUniformBlockIndex` 返回 `INVALID_INDEX` 或大小非安全整数 → `INVALID_ARGUMENT`）；同一 `(group, binding)` 允许各阶段 GLSL block 名不同（naga per-stage 命名，如 `Globals_block_0Vertex` / `Globals_block_0Fragment`），各阶段分别查询并校验 `UNIFORM_BLOCK_DATA_SIZE` 一致（不一致 → `INVALID_ARGUMENT`；WGSL 源级 `name` 不同同样拒绝），再调用 `buildWebGL2BindingPlan`（`PlannedUniformBlock.glslNames` 记录逐阶段名）；plan 成功后对同一 `(group, binding)` 的每个阶段 block index（按 index 去重）分别 `uniformBlockBinding(program, blockIndex, bindingPoint)`，并 `useProgram(program)` 后对每个 sampler uniform 调 `uniform1i(location, textureUnit)` 再 `useProgram(null)`。若 GLSL 编译器把未使用的 sampler 优化掉（`getUniformLocation` 返回 null）则跳过该项。链接 / 查询 / BindingPlan 任一失败都 `deleteProgram`，不泄漏 program。
    - `BindGroup` 是纯描述，不创建原生 GL 对象（每次 draw 由当前 BindGroup 句柄解析并绑定，G2c）；创建时除 Null 的全部校验外，`uniform-buffer` 条目额外按 `resolveWebGL2UniformBindingRange` 校验 `offsetBytes % uniformBufferOffsetAlignment === 0`（`group` 省略时错误信息只带 binding）。
    - 离屏 `RenderTarget`：颜色纹理（`texStorage2D`，参数取 `filter` / `wrap` / `mipmaps`）+ 可选深度 `renderbuffer`（Depth16 → `DEPTH_COMPONENT16`；Depth24 → `DEPTH_COMPONENT24`；Depth24Stencil8 → `DEPTH24_STENCIL8` 且附件点 `DEPTH_STENCIL_ATTACHMENT`）+ FBO；`checkFramebufferStatus !== FRAMEBUFFER_COMPLETE` 时报 `INTERNAL`（details.status）并删除已创建的全部 GL 对象。`resize()` 先完整创建新纹理 / 新 renderbuffer / 新 FBO，成功后才删除旧对象；失败时旧 FBO / 尺寸保持不变。`destroy()` 幂等，删除 FBO + 颜色纹理 + 深度 renderbuffer，`colorTexture` 句柄随之失效（`NOT_FOUND`）。
    - L0 未实现的门控：`compute` shader 与 `wgsl` 在 WebGL2 报 `CAPABILITY_UNAVAILABLE`；`sampleCount !== 1` 的纹理 / `RenderTarget` 一律 `CAPABILITY_UNAVAILABLE`（MSAA 属 L1）；`RGBA16F` 作为 RenderTarget / `usage: ['render-target']` 纹理需要实现 profile 开启 `floatRenderTarget`。L0 的 caps 下 `msaa = 1`、`mrt = 1`、`depthTextureSampling = false`、`storageTexture = false` 保持如实。
    - context loss 终态：设备用粘性 `contextLost` 标记；一旦观察到 `isContextLost()`（或构造期已丢失），所有触达 GPU 的操作抛 `INVALID_STATE`，即使 `isContextLost()` 随后恢复 false 也不原地恢复；`destroy(handle)` / `RenderTarget.destroy()` 仍允许，只清理句柄与元数据表、不调用 GL delete；`caps` / `limits` / `featureLevel` 与屏幕目标尺寸仍可读。
    - 校验单份实现：`api/validation.ts` 承载 Buffer / Sampler / Pipeline 选项 / BindGroupLayout / 顶点布局 / ShaderBindingMeta 等后端无关校验，Null 与 WebGL2 共用；GL 枚举映射集中在 `webgl2/formats.ts`。G2c 新增 `assertIndexBufferOffset`（索引偏移按类型对齐）同样由 Null 与 WebGL2 共用，`resolvePipelineOptions` 输出规范化后的 `depthTest`（缺省 `false`）/ `depthWrite`（缺省 `true`）。证据仍为 fake GL 单测，**不代表**真实驱动编译 / FBO / 像素结果。
  - **G2c 实现事实（2026-12-16；`webgl2/pass-encoder.ts` / `webgl2/device.ts` / `webgl2/formats.ts` / `api/validation.ts` / `null/null-device.ts`）**：
    - WebGL2 帧状态机已实现（ADR-0017）：`beginFrame` / `submit` / `present` / `abortFrame` 与 Null 语义一致；WebGL2 立即执行，`submit` / `present` 只推进状态，`abortFrame` 为 best-effort；context 丢失后帧接口与 PassEncoder 指令均抛 `INVALID_STATE`。`beginPass` 绑定当前目标 FBO（屏幕目标为 `bindFramebuffer(FRAMEBUFFER, null)`；离屏目标取设备登记的最新 FBO，`resize()` 成功替换、失败回滚后该登记始终反映当前对象），默认设置整目标 viewport 并关闭 scissor，按 `PassDesc` 的 clear 字段发出对应 clear（清除深度时临时打开 `depthMask` 后恢复；颜色掩码全开）。`clearColor` 必须是 4 个有限数字的有值数组，非数组 / 稀疏数组由共享 `assertClearColor` 报 `INVALID_ARGUMENT`（Null 与 WebGL2 共用）。`RenderGraph.execute` 在 Pass 抛错后的收尾（`endPass` / `abortFrame`）失败不会覆盖原始错误（ADR-0017）。
    - PassEncoder：`setPipeline` 校验句柄与已绑定 BindGroup 槽位兼容性后应用 `useProgram`、`frontFace(CCW)`、blend（`none` / `alpha` = `SRC_ALPHA, ONE_MINUS_SRC_ALPHA, ONE, ONE_MINUS_SRC_ALPHA` / `additive` = `SRC_ALPHA, ONE, ONE, ONE`，方程 `FUNC_ADD`）、cull、depth（`depthTest` 时 `DEPTH_TEST` + `LESS`，`depthMask(depthWrite)`）；`setViewport` / `setScissorRect` 按 ADR-0019 §1 做左上→左下换算，scissor 开启 `SCISSOR_TEST`；Pass 进行中目标 resize 后换算按目标当前高度，下一次 draw 前自动重绑新 FBO；`setVertexBuffer` / `setIndexBuffer` / draw 前完整性校验与 Null 一致，`setIndexBuffer` 另行校验索引偏移对齐。
    - draw / drawIndexed：与 Null 相同的参数与缓冲容量校验（索引绘制仅校验最小顶点 `baseVertex` 处范围）；非索引用 `drawArrays(Instanced)`（`firstVertex` 作为 `first` 参数），索引用 `drawElements(Instanced)`（偏移 = `indexBuffer.offsetBytes + firstIndex * indexSize`）；`instanceCount === 1` 退化非 instanced 版本，零计数只校验不发绘制调用且不计入 Null 绘制统计。全局动态 VAO 首次 draw 时创建并复用，按管线声明启用/关闭属性位置；float32* 走 `vertexAttribPointer`，`uint8x4` / `uint16x2` / `uint16x4` 走 `vertexAttribIPointer`，`stepMode` 映射 divisor 0/1。
    - baseVertex / firstInstance 仿真按 07 §13 与 ADR-0019 §6 实现：索引绘制时 per-vertex 属性指针偏移加 `baseVertex * arrayStride`，所有 draw 的 per-instance 属性指针偏移加 `firstInstance * arrayStride`；非索引绘制不因 `firstVertex` 改指针；`vertex_index` / `instance_index` 语义不变（不含 baseVertex / firstInstance）。fake GL 调用序测试覆盖；真实浏览器像素验证见下文 G2d 事实与 `tools/spikes/webgl2-pixels`。
    - BindGroup draw 时解析：每个 uniform block 解析对应 buffer 条目并校验绑定范围 `sizeBytes >= UNIFORM_BLOCK_DATA_SIZE` 后 `bindBufferRange(UNIFORM_BUFFER, bindingPoint, glBuffer, offsetBytes, sizeBytes)`；每个纹理条目解析到 texture unit 执行 `activeTexture` + `bindTexture(TEXTURE_2D, …)`，meta 带 sampler 时 `bindSampler(unit, glSampler)`、无 sampler 时 `bindSampler(unit, null)`。目标 `colorTexture` 在 `resize()` 后无需重建 BindGroup 即解析到新 GL 纹理；目标 / Buffer / Sampler 在 `destroy()` 后 draw 抛 `NOT_FOUND`。Null 同样在 draw 时校验 BindGroup 本身及其条目引用的 Buffer / Texture / Sampler / 目标颜色纹理仍存活（`NOT_FOUND`），与 WebGL2 语义一致。
    - `RenderGraph` 在 `addPass` 阶段拒绝同一 Pass 的 target 与 input 为同一目标（含 fallback 链），在 `compile(device)` 阶段对实际选中的 Pass 校验全部 target / input 属于当前设备且未销毁（`NOT_FOUND`），使失效目标在 `beginFrame` 前失败；`compile` 仍不产生事件、不改设备状态。`GraphicsDevice.ownsRenderTarget(target)` 是归属校验的设备侧唯一入口。
    - 引擎渲染阶段：`EngineOptions.renderer?: EngineRenderer` 在主循环 `fixed + frame` Scheduler 任务之后、`frame` 事件之前调用 `render(context)`（`context` 含 `frame` / `timeMs` / `deltaMs` / `platform`）；渲染回调抛错沿用单帧失败处理（运行模式暂停并上报 `error`；`step()` 对传给回调的 `EngineError` 原样重抛，非 `EngineError` 会由 `toEngineError` 包装为 `EngineError('INTERNAL', message, { cause })`）。`packages/engine` 不依赖 `@ventogame/graphics`，`RenderGraph.execute(device)` 由调用方注入。
  - **G2d 实现事实（2026-12-16；[ADR-0020](../adr/0020-l0-pixel-readback-and-screenshot.md)）**：
    - `GraphicsDevice.readPixels(target, options?)`：WebGL2 绑定目标 FBO / 默认帧缓冲后调用 `gl.readPixels(x, targetHeight - y - height, width, height, RGBA, UNSIGNED_BYTE, tmp)`，并将 GL 自下而上的行序翻转成左上原点、自上而下返回 `ReadPixelsResult { width, height, data }`；区域默认剩余范围、非负/正安全整数与越界校验在 `api/validation.ts`；仅 `RGBA8` 可回读，其他格式 `CAPABILITY_UNAVAILABLE`；打开帧期间 `INVALID_STATE`；目标失效 `NOT_FOUND`；context 丢失 `INVALID_STATE` 且不调用 GL。Null `readPixels` 一律 `CAPABILITY_UNAVAILABLE`。
    - `encodePngRgba8` 为纯 TS、零依赖、确定性 PNG（8-bit RGBA、filter 0、stored deflate、CRC32、Adler32）；`captureScreenshot` 默认屏幕目标与 PNG，`jpeg` 返回 `CAPABILITY_UNAVAILABLE`；WebGL2 fake GL 与 PNG/Node `zlib` 单测覆盖（`tests/webgl2-readpixels.test.ts`、`tests/graphics-screenshot.test.ts`）。
    - `WebGL2GraphicsDevice` 首次观察丢失时发一次 `GRAPHICS_CONTEXT_LOST { backend }`；`present()` 为状态型不触达 GPU；`abortFrame` 二次错误不覆盖原始 Pass 错误（已在 `RenderGraph.execute` 与 ADR-0020 §4 固定）。`tests/webgl2-shared-ubo.test.ts` 锁定真实 naga per-stage UBO 名修复。
  - **跨切片真实浏览器回归（2026-12-16，`tools/spikes/web-2d-demo`）**：真实 headless Chrome 159（ANGLE Metal，等级 2）中通过 `BrowserPlatform` → `WebGL2GraphicsDevice` → 构建期生成的 `sprite-batch` GLSL → `OrthographicCamera2D` / `SpriteBatch` / `RenderGraph` → `Engine` / `EngineRenderer` → `InputState`（真实 CDP 键盘/指针事件）→ `readPixels` / `captureScreenshot` 全链路，27/27 检查通过、退出码 0。该切片发现并修复了两个生产缺陷：WebGL2 buffer 跨 target 绑定（`0x502`，`tests/webgl2-buffer-targets.test.ts` 6 项回归）与 `OrthographicCamera2D` 投影 Y 符号（[ADR-0022](../adr/0022-2d-camera-and-sprite-batch.md) 更正、`tests/renderer-2d-camera.test.ts` 回归）。证据等级 2（本机 headless 浏览器），不等于手机 H5 / Android WebView / iOS Safari / 真机。
  - **G4a WebGPU 上下文注入边界与能力/限制探测（2026-12-16；[ADR-0024](../adr/0024-webgpu-context-boundary-and-probe.md)）**：`packages/graphics/src/webgpu/` 提供 DOM-free `WebGPUDeviceLike` / opaque 句柄边界（`context.ts`）、`probeWebGPUPlatformCapabilities/Limits`、`resolveWebGPUDeviceCapabilities/Limits`、`WEBGPU_L0_IMPLEMENTED_CAPABILITIES` / `WEBGPU_L0_IMPLEMENTED_LIMITS_PROFILE`、`tests/fixtures/webgpu-fake-device.ts`。能力探测按 WebGPU 规范基线 + 设备实际 features/limits/方法：`mrt = clamp(maxColorAttachments ?? 1, 1, 4)`（缺失保守 1）、`timestampQuery` 仅看 `timestamp-query` feature、`asyncPipelineCompile` / `errorScope` 仅看对应方法是否存在、`shaderLanguage = ['wgsl']`、`extensions = []`；limits 字段按规范最小值回退，`maxBufferSize` 与引擎 64 MiB 上限取 min，`maxColorAttachments` 回退 1。设备能力仍需与已实现 profile 求交（当前只声明 L0）；`tests/webgpu-probe.test.ts` 32 项，`tests/graphics-boundary-static.test.ts` 静态边界通过。本 G4a 切片仅 fake 证据（等级 1）；完整 `WebGPUDevice`（资源 / 管线 / 命令编码 / 帧状态机 / readPixels）已由 G4b-2a/b 落地，真实浏览器验证见本页 G4b-2 与 `tools/spikes/web-gpu-demo`（本机等级 2），微信 WebGPU 仍未验证。
  - **G4b-1 WebGPU 资源 / 着色器 / 管线 / BindGroup 层（2026-12-16；[ADR-0024](../adr/0024-webgpu-context-boundary-and-probe.md)）**：`packages/graphics/src/webgpu/` 扩展 DOM-free 边界（`context.ts` 强类型描述符、`WebGPUTextureView`、`WebGPUBuffer` / `WebGPUTexture` 可选 `destroy` / `createView`）、`constants.ts`（`WebGPUBufferUsage` / `WebGPUTextureUsage` / `WebGPUShaderStage` 规范数值）、`formats.ts`（PixelFormat / DepthFormat / VertexFormat / Topology / Cull / Blend / Filter / Wrap → WebGPU 枚举，`webgpuMipLevelCount`）、`resources.ts`（`WebGPUResources`：`createBuffer` / `createTexture` / `getTextureView` / `createSampler` / `createShader` / `createBindGroupLayout` / `createRenderPipeline` / `createBindGroup` / `writeBuffer` / `writeTexture` / `destroy`，复用 `api/validation.ts` 单份校验与 `allocateResourceHandle`）。关键映射：WebGPU **只接受 WGSL**（`glsl-es-300` 报 `CAPABILITY_UNAVAILABLE`，不做运行期转译；compute 需 `caps.compute`）；着色器入口点必填；Buffer / Texture 自动附加 `COPY_DST`（`queue.write*` 要求）；`writeBuffer` 显式要求 offset 与 byteLength 4 字节对齐并报 `INVALID_ARGUMENT`（不静默补齐，非对齐写入需 G4b-2 staging/copy）；`writeTexture` 直接映射 `resolveTextureWriteLayout`（核实 WebGPU `writeTexture` 无 256 字节对齐要求，与 `copyBufferToTexture` 不同），`mipmaps: true` 仅分配完整 mip 层数、**尚不生成 mip 数据**；`createSampler` 默认 linear/clamp-to-edge、`anisotropy > 1 && filter !== 'linear'` 报 `INVALID_ARGUMENT`；`createBindGroupLayout` 映射 uniform/storage buffer、sampler、texture（float/depth）、storage-texture，引擎 layout 缺 sampling/filtering 细分字段的限制已记录；`createRenderPipeline` 显式 `createPipelineLayout`、`frontFace: 'ccw'`、`depthCompare = depthTest ? 'less' : 'always'` 且 `depthWriteEnabled = depthTest && depthWrite`（关闭深度测试时不写深度，对齐 GL）、blend 映射与 ADR-0019 一致；`createBindGroup` 校验句柄归属 / buffer 范围 / uniform offset 对齐（`uniformBufferOffsetAlignment`）/ storage offset 对齐（`minStorageBufferOffsetAlignment`，回退 256）；设备错误包装为 `INTERNAL`（保留 cause），原生返回 null → `INTERNAL`；`destroy` 对 Buffer/Texture 调用原生 `destroy?.()`，其余仅移除记录。fake WebGPU 夹具扩展记录 / 失败注入 / 句柄方法；测试 `tests/webgpu-resources.test.ts` 40 项 + `tests/webgpu-bindings.test.ts` 22 项。本 G4b-1 切片为 fake WebGPU 证据（等级 1）；`WebGPUDevice`（帧状态机、RenderPassEncoder / draw、BindGroup 解析绑定、RenderTarget / 屏幕目标 / swap chain、readPixels / screenshot、mipmap 生成）已由 G4b-2a/b 落地；真实浏览器验证见 `tools/spikes/web-gpu-demo`，真机未验证。**G4b-1 遗留风险**：真实驱动对 sampler filtering 与 nearest 采样器、storage texture 格式/access、深度纹理 sampleType 的校验可能比当前 layout 更严；indexed strip 缺 `stripIndexFormat`；MRT 尚未暴露；`writeBuffer` 4 字节对齐要求需上层保证。
  - **Golden Image 比对纯模块（2026-12-16；`packages/graphics/src/testing/`）**：后端无关、零依赖、浏览器可用：`compareRgbaImages(actual, expected, options?)`（RGBA8 左上原点、`tolerance` 每通道绝对差 `> tolerance` 判不一致、`ignoreAlpha`、`maxMismatchPixels` 与 `maxMismatchRatio` 同时生效、`includeMismatchMask` 返回独立 0/1 mask）、`imagesEqual`、`encodeGoldenImagePng`（复用 `encodePngRgba8`）、`hashRgbaImage`（FNV-1a 64-bit，含尺寸，仅用于基线识别非安全）、`formatGoldenImageComparison`（确定性文本）。尺寸不匹配返回 `dimensionsMatch:false` / `passed:false` 结果而非抛错（`maxChannelDelta:null` 不伪造通道差）；非法图/选项 `INVALID_ARGUMENT`。`tests/golden-image.test.ts` 40 项；`tests/graphics-boundary-static.test.ts` 覆盖 `testing/**` 静态边界。**真实双后端 golden 已在 `examples/web-gpu-demo` + `tools/spikes/web-gpu-demo` 接入**：WebGL2 vs WebGPU 离屏与多 Pass 采样 tolerance 0、`mismatchPixels:0`；基线文件 manifest/PNG 解码/CLI 工作流留待后续。
  - **G4b-2a WebGPU 设备 / 帧 / 绘制层（2026-12-16；[ADR-0024](../adr/0024-webgpu-context-boundary-and-probe.md)）**：`webgpu/device.ts` 的 `WebGPUDevice implements GraphicsDevice`（资源方法委托 `WebGPUResources`；`backend:'webgpu'`；caps/limits/featureLevel；`events`；`WebGPUScreenProvider` 屏幕目标；`beginFrame` / `submit` / `present` / `abortFrame` 状态机；`readPixels` 抛 `CAPABILITY_UNAVAILABLE`、`readPixelsAsync` reject `CAPABILITY_UNAVAILABLE` 占位）；`webgpu/render-target.ts`（离屏目标颜色纹理 `RENDER_ATTACHMENT | TEXTURE_BINDING | COPY_SRC | COPY_DST` + 可选深度纹理；`colorTexture` 句柄跨 resize 稳定、resize 原子替换/失败回滚、destroy 清理并拒绝 `device.destroy(colorTexture)`；屏幕目标无 `colorTexture`、provider 纹理按帧懒取、同帧多 Pass 复用、每帧结束清缓存，`depthFormat` 默认 null；屏幕 `resize` `CAPABILITY_UNAVAILABLE`）；`webgpu/pass-encoder.ts`（`WebGPUFrameEncoder`：`beginFrame` 创建 command encoder、`submit` 要求无打开 Pass → `finish()` + `queue.submit([cb])`、`present` 状态型、`abortFrame` 不提交；`WebGPUPassEncoder`：按 PassDesc 生成 WebGPU 颜色/深度附件 `loadOp:'clear'|'load'`、`storeOp:'store'`、clearColor/clearDepth/clearStencil 校验与映射、深度缺失时 clear 报 `INVALID_ARGUMENT`；viewport 允许浮点/负值并原生 `setViewport(x,y,w,h,0,1)`，scissor 原生要求非负 32 位整数、非法报 `INVALID_ARGUMENT` 不静默取整；`setPipeline`/`setBindGroup` 槽位与 layout 兼容；`setVertexBuffer`/`setIndexBuffer` 校验 usage/对齐/容量并与管线槽位匹配；`draw`/`drawIndexed` 参数非负整数、范围校验、零计数不发原生调用；`drawIndexed` 原生仅传 `firstIndex`；`baseVertex` / `firstInstance` 按 ADR-0038 归零并做属性偏移仿真；draw 时先解析 BindGroup 条目存活（BindGroup/Buffer/Sampler/Texture 任一销毁 → `NOT_FOUND`），目标 resize 后按原 layout/entries 重建原生 BindGroup 并保留句柄；渲染附件在 `beginRenderPass` 时固定，Pass 进行中 resize 不会重绑当前 native pass）。fake WebGPU 夹具扩展命令编码器/RenderPass 记录；测试 `tests/webgpu-device.test.ts` 27 项、`tests/webgpu-render-target.test.ts` 17 项、`tests/webgpu-draw.test.ts` 43 项（含 `RenderGraph` × `TransientTargetPool` 集成）。本切片为 fake WebGPU 证据（等级 1）；G4b-2b 已补真实异步回读，`examples/web-gpu-demo` 已在本机真实 headless Chrome 验证（等级 2），真机仍未验证；MRT、MSAA resolve、mipmap 生成、storage/compute draw、device lost 事件未实现；`writeBuffer` 4 字节对齐与 sampler layout 细分等 G4b-1 限制同样适用。
  - **异步回读 API（2026-12-16；[ADR-0025](../adr/0025-async-pixel-readback-and-screenshot.md)）**：`GraphicsDevice.readPixelsAsync` 与 `captureScreenshotAsync` 已落地；WebGL2 委托同步 `readPixels`（校验错误统一为 rejection，不改变帧状态，结果逐字节一致）；Null reject `CAPABILITY_UNAVAILABLE`；`captureScreenshotAsync` 复用 PNG 编码/格式与目标校验（`jpeg` `CAPABILITY_UNAVAILABLE`、未知格式 `INVALID_ARGUMENT`，格式校验先于读回）；`tests/graphics-readpixels-async.test.ts` 28 项。WebGPU 真实 `copyTextureToBuffer` + staging `mapAsync` + 行去填充回读、屏幕/离屏目标读回与资源释放留待 G4b-2b。
  - **G4b-2b WebGPU 异步回读（2026-12-16；[ADR-0024](../adr/0024-webgpu-context-boundary-and-probe.md)、[ADR-0025](../adr/0025-async-pixel-readback-and-screenshot.md)）**：边界新增 `WebGPUMapMode`（READ=1/WRITE=2）、`WebGPUBuffer.mapAsync/getMappedRange/unmap`、`WebGPUCommandEncoderLike.copyTextureToBuffer` 与 copy 描述类型；`WebGPUDevice.readPixelsAsync` 真实执行 `copyTextureToBuffer` + staging buffer（`MAP_READ | COPY_DST`，不占引擎句柄）+ `mapAsync(READ)` + 按行去 padding（`bytesPerRow = ceil(width*4/256)*256`，`stagingSize = bytesPerRow*height`）+ 返回紧密排列 `Uint8Array`（WebGPU 左上原点，不自翻转）；校验顺序对齐 WebGL2（打开帧 `INVALID_STATE` → 目标 `NOT_FOUND` → 非 `RGBA8`/`sampleCount!==1` `CAPABILITY_UNAVAILABLE` → 区域 `INVALID_ARGUMENT` → staging 大小检查）；全部错误以 rejection 返回；原生失败包装 `INTERNAL` 保留 cause/stage；成功与失败路径均 `unmap`/`destroy` staging 且清理错误不覆盖原始错误；离屏目标读当前原生颜色纹理（resize 后自动取新纹理），屏幕目标经 `WebGPUScreenProvider.getCurrentTexture()`（缓存窗口内复用，submit/present/abort 后重新获取；真实 swapchain 回读时序待真实验证）；同步 `readPixels` 仍 `CAPABILITY_UNAVAILABLE`（hint 指向 `readPixelsAsync` / `captureScreenshotAsync`）；fake WebGPU 夹具扩展 map/copy 记录、失败注入与缺方法模拟；`tests/webgpu-readpixels.test.ts` 35 项（含 `captureScreenshotAsync` PNG 解码核对）。**仅 fake 证据（等级 1）**。
  - **真实浏览器 WebGPU 平台可行性 spike（2026-12-16，`tools/spikes/webgpu-feasibility`，等级 2）**：headless Chrome 159.0.8154.59（Apple Metal 3，`navigator.gpu` 可用，`--headless=new --enable-unsafe-webgpu`）上以**原生 WebGPU API**验证 38/38 checks：adapter `apple/metal-3`、`features: ["core-features-and-limits"]`、limits（`maxColorAttachments: 8`、`maxTextureDimension2D: 8192`、`maxBindGroups: 4`、`maxBufferSize: 268435456`、`minUniformBufferOffsetAlignment: 256` 等）；canvas 显式 configure `rgba8unorm` 可 clear/readback 通道 RGBA（preferred 为 `bgra8unorm`，其字节序为 BGRA；管线 target format 必须匹配 canvas format）；`copyTextureToBuffer` 的 `bytesPerRow` 必须 256 对齐（非对齐被 validation 拒绝）、staging 需 `MAP_READ | COPY_DST`、子区域 `origin` 与 top-left 行序、行 padding 为 0；`writeTexture` `bytesPerRow:16` 成功；`writeBuffer` offset 非 4 倍数 validation error、byteLength 非 4 倍数同步 TypeError；Chrome 159 Apple Metal 接受 nearest sampler 绑定 G4b-1 固定 `'filtering'` layout 且 nearest 生效（`non-filtering` 亦成功；不代表微信/真机）；`assets/shaders/sprite-batch.wgsl`（1319 bytes）`createShaderModule`/`getCompilationInfo` 0 error、linear-filtering / nearest-filtering / nearest-non-filtering 三个 pipeline 经 `createRenderPipelineAsync` 创建成功、`drawIndexed` 后离屏 16×16 读回背景/tint 乘法/alpha blend/采样像素符合预期。**关键发现**：WebGPU `textureSample` 的 v=0 在纹理顶部；顶向下上传纹理时 GL 注释的左上 `(0,1)` UV 约定在 WebGPU 上上下翻转，需在 WebGPU Demo/双后端 golden image 前统一共享 UV/纹理行序约定；`rgba8unorm` canvas 可用但非 preferred；该 spike 不经过 `WebGPUDevice`，不证明引擎 WebGPU 集成。
  - **真实 WebGPU 2D Demo 与双后端 golden 对齐（2026-12-16；[ADR-0026](../adr/0026-cross-backend-2d-coordinates-and-webgpu-device-semantics.md)）**：`examples/web-gpu-demo` + `tools/spikes/web-gpu-demo`（headless Chrome 159.0.8154.59 / Apple Metal 3，`--headless=new --enable-unsafe-webgpu`）当前通过 31/31 checks（初版 23/23，后续加入 mipmap 与 3D/builtin 检查）；同页真实 WebGL2 参考渲染与 WebGPU 渲染使用相同 320×180 离屏 RGBA8 场景，`compareRgbaImages` tolerance 0 对比 `rt-a-scene` 与多 Pass 采样 `rt-b-sampled` 均 `mismatchPixels:0`/`maxChannelDelta:0`/hash `9551f4fcf4fb7280`；WebGPU `readPixelsAsync` 与 WebGL2 `readPixels` 一致；`captureScreenshotAsync` PNG 230,663 bytes 解码 0 差异、`canvas.toDataURL` PNG 2,185 bytes 与渲染结果 0 差异；无 uncaptured/GL 错误。跨后端约定/真实设备修正：`SpriteBatch` 在 `shader.language==='wgsl'` 时对 UBO clip.y 行取反（`m[1],m[5],m[9],m[13]`）并写顶点 UV `v'=1-v`（GLSL 路径不变，不按后端名分支）；WebGPU `writeTexture` 按写入区域翻转行并镜像 `origin.y`（row 0 = v=0 逻辑约定，保留 `bytesPerRow` padding）；BindGroup 传原生 `WebGPUBuffer/GPUSampler/WebGPUTextureView`；`writeBuffer` 帧作用域写时复制（`beginWriteTracking`/`endWriteTracking`，同帧已使用 buffer 再写入时分配新 native buffer、全量上传 shadow、draw 绑定各自版本，帧结束释放旧 native；`writeTexture` 帧内 COW 见下方 ADR-0029 记录）；真实 WebGPU `readPixelsAsync(screen)` 在 submit 后 present 前与离屏一致、present 后 provider 返回新/空白纹理。`assets/shaders/mipmap-blit.wgsl`（全屏三角形、`textureSampleLevel` 不镜像）与生成模块 `webgpu/mipmap-blit-wgsl.ts` 已落地；**2026-12-16 mipmap 生成已集成 `WebGPUResources.writeTexture`**：`mipmaps:true` 原生 usage 自动附加 `RENDER_ATTACHMENT | TEXTURE_BINDING`、完整 mip0 上传后懒创建并缓存 blit pipeline（按格式缓存）、每级单层 view/bind group、独立 command encoder 多 render pass `draw(3,1,0,0)`、一次 finish+submit、失败包装 `INTERNAL` 保留 stage/cause 且不缓存失败对象、子区域/非 mip0/`mipmaps:false` 不触发，`tests/webgpu-mipmaps.test.ts` 32 项（fake 等级 1）；`web-gpu-demo` 新增真实 Chrome raw mipmap 验证（4×4 RGBA8，mip1 四像素/mip2 平均 0 误差、不镜像、无 validation error），checks 31/31（本机 headless；含 5 项 3D/builtin 真实双后端像素检查，两后端各 25,600 像素 0 差异，builtin 以非零 `firstIndex=2 / baseVertex=4 / firstInstance=2` 覆盖顶点/实例缓冲偏移；screen probe 已收窄为 present 前读回，不等于真机稳定性），golden 0 差异/hash 仍 `9551f4fcf4fb7280`（R8/RG8/RGBA16F 真实驱动与真实引擎采样链路未验证）。`tests/web-gpu-demo-spike.test.ts` 28 项（静态）；`tests/renderer-2d-sprite-batch-wgsl.test.ts` 更新；WebGL2 既有 Demo 真实回归 27/27。**证据等级 2（本机 headless Chrome），不等于微信/Android/iOS/真机。**
  - **WebGPU `writeTexture` 帧内 COW（2026-12-16；[ADR-0029](../adr/0029-webgpu-write-texture-frame-cow.md)）**：复用帧写跟踪生命周期（`beginWriteTracking`/`endWriteTracking` 同时回收 retired Buffer/Texture），`getTextureView`（BindGroup/draw 解析）与离屏目标颜色附件解析标记本帧已使用；帧内已使用纹理再次写入时创建同描述符新原生纹理、以完整 mip0 逻辑影子（行 0=v=0、忽略 bytesPerRow padding、零初始化未写区）合并写入并按 ADR-0026 行序重放、清空视图缓存并通过视图签名重建后续 draw 的 BindGroup、旧原生进入 retired 列表仅 `submit` 成功或 `abortFrame` 后销毁（引擎句柄/resourceCount 不变）；`mipmaps:true` 在新原生重放后重新生成 mip 链（复用按格式缓存 blit pipeline，独立 command encoder 不触碰帧状态机），为对齐 WebGL2 保留最近生成时 mip0 快照并重放生成后的显式 `mipLevel>0` 写入；创建/重放/mipmap 失败销毁新原生并保留旧状态，错误 `INTERNAL` 带 cause/stage；`abortFrame` 保留最新当前原生并销毁 retired；`destroy(texture)` 清理当前/retired/shadow；目标 resize 重置 shadow/mip 状态。**限制**：实际写过 mip0 的普通纹理长期保留一份 mip0 CPU shadow（无内存预算/分块优化）；`RenderTarget.colorTexture` 帧内已被附件/BindGroup 使用后再次写入抛 `EngineError('INVALID_STATE')`（GPU 内容无法由 CPU shadow 还原，不静默降级），帧外/未使用前仍直接写入。证据：`tests/webgpu-texture-cow.test.ts` 21 项（fake 等级 1）；真实 Chrome WebGPU Demo 回归 31/31、golden 0 差异/hash `9551f4fcf4fb7280`；真实驱动同帧多次写入像素用例与 R8/RG8/RGBA16F 真实 mipmap/COW 待做。
  - **P1 范围外 / 后续切片**：MSAA / MRT / storage-texture 绑定、管线格式与目标格式匹配校验、shader 顶点属性类型与 `VertexFormat` 的一致性反射校验、R8/RG8 真实驱动 mipmap 验证 / 真实驱动同帧多写像素验证 / MRT / MSAA / device lost、微信 WebGPU 与手机真机验证、JPEG 编码、context restore 入口。

- **P6 3D 基础（2026-12-16/17，ADR-0037/0038）**：`@ventogame/renderer-3d` 基于既有统一 Renderer API 提供透视相机、网格、方向光+环境光、深度管线与最小 glTF；数学与 WGSL 统一 WebGPU 风格 NDC z∈[0,1]，不按后端名分支。ADR-0038 修正 GLSL 变体 clip.y 翻转/绕序与 WebGPU builtin 偏移语义，证据为 fake GL + 真实 naga meta 的等级 1 断言；2026-12-17 已由同页 5 项检查在真实 headless Chrome WebGPU+WebGL2 上像素验证（3D/builtin hash 两后端相同、0 mismatch；builtin 使用非零 firstIndex/baseVertex/firstInstance 与带前缀的顶点/实例缓冲，验证 builtin 值与属性偏移）；其他驱动与真机仍未验证。
