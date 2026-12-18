# ADR-0024 — WebGPU 上下文注入边界与 L0 能力/限制探测（G4a）

> 状态：已生效 ｜ 日期：2026-12-16
> 关联：[ADR-0007](0007-unified-renderer-multi-backend.md)、[ADR-0008](0008-wgsl-single-source.md)、[ADR-0016](0016-shader-stage-variants.md)、[ADR-0019](0019-renderer-l0-draw-contract.md)、[ADR-0023](0023-input-platform-and-state.md)
> 影响文档：[architecture/00-overview.md](../architecture/00-overview.md)、[architecture/02-platform-adapter.md](../architecture/02-platform-adapter.md)、[architecture/07-graphics-abstraction.md](../architecture/07-graphics-abstraction.md)、[roadmap.md](../roadmap.md)、[platform/wechat-minigame.md](../platform/wechat-minigame.md)

## 背景

WebGPU 是首选后端，但 `packages/graphics` 目前只有 WebGL2 与 Null 实现。`packages/graphics` 必须保持 DOM-free（与 WebGL2 的 `WebGL2Context` 同一边界原则），真实 `GPUDevice` 由 Platform Adapter / 上层适配后注入；同时微信小游戏 WebGPU 存在 **仅 WGSL、无 MRT、无异步管线编译、无 timestampWrites、无 popErrorScope、单 device、必须先 context.configure、同 Canvas 不能与 WebGL 共存** 等平台约束（ADR-0007 §5、AGENTS §6.1）。因此在实现完整 WebGPU 设备前，需要先固定结构化 WebGPU 边界、平台能力探测规则与 L0 已实现 profile，避免把特定宿主能力硬编码进渲染器。

## 决策

### 1. DOM-free WebGPU 边界（`packages/graphics/src/webgpu/`）

- 新增 `webgpu/context.ts`：定义与 WebGPU API **同名、同参数语义**的最小结构化接口与 opaque 句柄类型（`GPUBuffer` / `GPUTexture` / `GPUSampler` / `GPUShaderModule` / `GPUBindGroupLayout` / `GPUBindGroup` / `GPURenderPipeline` / `GPUCommandEncoder` / `GPURenderPassEncoder` 等对应本地 `WebGPU*Handle` 类型），不引用 DOM lib 的 WebGPU 全局类型、不访问 `navigator.gpu` / `document` / `window`。
- 设备边界接收一个 `WebGPUDeviceLike`（平台原生 `GPUDevice` 结构兼容子集）：
  - `features`：可查询集合（支持 `has` 或字符串数组），用于 `timestamp-query` 等可选 feature 探测；
  - `limits`：平台限制数值；
  - `queue`：`writeBuffer` / `writeTexture` / `submit`；
  - 资源与管线 / BindGroup / CommandEncoder / RenderPassEncoder 创建方法（同步 `create*` 与 `createRenderPipelineAsync` 可选）；
  - `pushErrorScope` / `popErrorScope` 可选（用于如实探测 `errorScope`）。
- 真实 WebGPU `GPUDevice` 只在 Platform Adapter / 浏览器胶水层转换成该边界；`packages/graphics` 不接触 WebGPU 全局对象。BrowserPlatform 的 `GraphicsContextLike { kind: 'webgpu', raw }` 只作为 raw 入口，不声明它是 `WebGPUDeviceLike`。
- 约束与 WebGL2 一致：不按后端名写分支；不在边界内调用 `getError` 式全局错误轮询；所有失败必须抛出/返回显式错误。

### 2. 能力探测

- `probeWebGPUPlatformCapabilities(deviceLike)` 返回 **WebGPU 平台事实**（`GraphicsCapabilities`）：
  - L0 三项 `uniformBuffer` / `instancing` / `nonPowerOfTwoMipmap`：WebGPU 核心规范基线为 true（但需在设备创建成功后才探测）。
  - `floatRenderTarget`：按 WebGPU 能力与设备 features 判定（`rgba16float` 可渲染性的平台事实；不因引擎尚未实现而误报 false，实现与否由求交处理）。
  - `depthTextureSampling`：WebGPU 深度纹理可采样的平台事实；`msaa`：WebGPU 支持 `sampleCount = 4` 时为 4，否则 1；`mrt`：`limits.maxColorAttachments` 映射到 1..4（微信 WebGPU 不支持 MRT 时必须如实为 1，不得假定 ≥2）。
  - L2 与其它：`compute` / `storageBuffer` / `storageTexture` / `indirectDraw` 按 WebGPU 规范基线；`timestampQuery` 仅当 features 含 `timestamp-query`；`asyncPipelineCompile` 仅当边界设备提供异步管线编译且平台未被标记缺失；`errorScope` 仅当设备提供 push/popErrorScope 且非禁用；`shaderLanguage` 仅包含 `'wgsl'`（WebGPU 不支持运行 GLSL ES 3.00）；`extensions` 为空（L3 注册表未建立）。
  - 探测必须在设备已通过 `context.configure` 且可创建资源后进行；探测前设备不可用则抛 `INVALID_STATE` / 由上层处理，不返回伪造能力。
- `probeWebGPUPlatformLimits(deviceLike)` 返回平台 limits 映射（至少覆盖引擎 `GraphicsLimits` 字段：`maxTextureDimension2D`、`maxVertexAttributes`、`maxVertexBuffers`、`maxBindGroups`、`maxColorAttachments`、`maxTextureImageUnits`（对应 `maxSampledTexturesPerShaderStage` 的保守值）、`maxVertexBufferArrayStride`、`maxUniformBufferBindings`（对应 `maxUniformBuffersPerShaderStage` / 总绑定数保守映射）、`maxUniformBlockSize`（`maxUniformBufferBindingSize`）、`uniformBufferOffsetAlignment`（`minUniformBufferOffsetAlignment`）、`maxBufferSize`（`limits.maxBufferSize` 与引擎上限取 min）等），缺失字段按规范最小值回退并记录来源；不得用 WebGL2 数值冒充 WebGPU limits。
- `resolveWebGPUDeviceCapabilities(platform, implemented = WEBGPU_L0_IMPLEMENTED_CAPABILITIES)` 与 `resolveWebGPUDeviceLimits(platform, implemented = WEBGPU_L0_IMPLEMENTED_LIMITS_PROFILE)` 与 WebGL2 同一“平台事实 ∩ 已实现 profile”原则：
  - 当前 `WEBGPU_L0_IMPLEMENTED_CAPABILITIES` 只声明 L0 已实现能力（`uniformBuffer` / `instancing` / `nonPowerOfTwoMipmap` true，其余 L1+ false、`msaa: 1`、`mrt: 1`、`shaderLanguage: ['wgsl']`、`extensions: []`），设备 `caps` 永不声称尚未实现的 L1+ 能力。
  - L0 implemented limits profile 与 WebGL2 对称，明确只承诺 L0 所需数值；平台更低时取平台值（不虚报）。
- 证据等级：fake WebGPU 夹具（`tests/fixtures/webgpu-fake-device.ts`）单测只证明探测映射、求交与错误处理（等级 1）；真实 `navigator.gpu` / 微信 WebGPU 的接受度、limits 与设备创建仍须真实浏览器 / 真机验证（G4b+）。

### 3. 本切片边界（G4a）与后续（G4b）

- **G4a 本切片**：边界接口、常量（如需要）、能力/限制探测与求交、L0 implemented profile、fake WebGPU 夹具、单测与静态边界测试。**不实现** `WebGPUDevice`（`GraphicsDevice` 的 WebGPU 后端）、资源创建、管线、BindGroup、命令编码、帧状态机、WGSL 管线验证或真实 WebGPU 像素验证；这些属后续 G4b，必须按 ADR-0016/0017/0018/0019/0020 的同一 L0 契约逐步实现，不得跳过测试。
- WebGPU 后端实现时：
  - WGSL 直接使用 `assets/shaders` / `tests/fixtures/shaders` 的 WGSL 源（WGSL 是唯一事实来源，ADR-0008）；GLSL 变体不携带进 WebGPU 路径；运行期不做 WGSL→GLSL/GLSL→WGSL 转译。
  - 不假定 MRT / 异步管线编译 / `timestampWrites` / `popErrorScope`；能力以设备 `caps` 为准，在 RenderGraph 层降级并上报 `GRAPHICS_FEATURE_DEGRADED`。
  - 同 Canvas 不能同时 WebGPU / WebGL2：后端降级必须重建上下文并重新创建全部 GPU 资源（ADR-0007 §4、02 §2.1）。
  - 微信 WebGPU 设备必须先 `context.configure` 才能创建资源；真实适配由小游戏 Platform Adapter 负责，`packages/graphics` 只接收已配置好的 `WebGPUDeviceLike`。
- 真实浏览器 / 真机 WebGPU 验证在 G4b 及之后单独提交证据；本切片不得把 fake WebGPU 或 WebGL2 结果写成 WebGPU 通过。

## 理由

- 与 WebGL2 的 `WebGL2Context` + fake GL + probe 路径保持对称，先固定能力事实与已实现 profile，避免 WebGPU 后端实现时把平台特性与引擎实现混在一起。
- 单列 `shaderLanguage = ['wgsl']` 与 L2 探测，直接对应微信 WebGPU 的平台限制与 `get_capabilities` 契约。
- 明确 G4a / G4b 边界，保证每个垂直切片可验证、可回滚，且不会用“能创建 WebGPU 设备”冒充后端完成。

## 后果

### 正面

- WebGPU 后端开工前拥有 DOM-free 注入边界、能力/限制探测、求交与 fake 测试基线。
- 后端实现阶段可直接复用 `deriveFeatureLevel`、`WEBGPU_L0_IMPLEMENTED_*` 与既有 RenderGraph 降级逻辑。

### 负面 / 代价

- WebGPU API 面较大，边界接口需要随 G4b 资源/管线/命令编码逐步扩展；过早固定的细节可能调整，因此本 ADR 只固定结构与探测原则，具体方法签名随实现补充。
- 平台探测依赖宿主 `GPUDevice` 如实报告；异常/缺失的 limits 字段需要保守回退，可能在低端设备上低估能力（由真实设备验证校准）。

### 约束

- 禁止在 `packages/graphics` 中引用 `GPUDevice` / `GPUAdapter` / `navigator.gpu` / `WebGPU` DOM 全局类型。
- 禁止假定 WebGPU 一定有 MRT / 异步管线编译 / timestamp query / errorScope。
- 禁止在 G4a 声称 WebGPU 后端、draw 或像素验证已完成。
- 禁止在 WebGPU 路径携带 GLSL 变体或运行期翻译着色器。

## 实现状态

- 2026-12-16：契约定稿，G4a 已落地：`packages/graphics/src/webgpu/context.ts`、`capabilities.ts`、`tests/fixtures/webgpu-fake-device.ts`、`tests/webgpu-probe.test.ts`（32 项）；`tests/graphics-boundary-static.test.ts` 通过。
- 2026-12-16：**G4b-1 资源 / 着色器 / 管线 / BindGroup 层已落地**：扩展 `context.ts` 强类型描述符、`constants.ts`、`formats.ts`、`resources.ts`（`WebGPUResources`），fake WebGPU 夹具扩展记录/失败注入；`tests/webgpu-resources.test.ts` 40 项 + `tests/webgpu-bindings.test.ts` 22 项。仅 fake WebGPU 证据（等级 1）。
- 2026-12-16：**G4b-2a 设备 / 帧 / 绘制层已落地**：`webgpu/device.ts`（`WebGPUDevice implements GraphicsDevice`：资源委托、RenderTarget、`WebGPUScreenProvider` 屏幕目标、帧状态机、`RenderGraph`/`TransientTargetPool` 兼容）、`webgpu/render-target.ts`（颜色/深度纹理、`colorTexture` 句柄跨 resize 稳定、resize 原子替换/失败回滚、destroy）、`webgpu/pass-encoder.ts`（`WebGPUFrameEncoder` / `WebGPUPassEncoder`：RenderPass 附件加载/存储、clear、viewport/scissor、管线/BindGroup/顶点/索引绑定校验、`draw` / `drawIndexed` 原生 `baseVertex`/`firstInstance`、零计数、draw-time BindGroup 存活检查与 resize 后原生 BindGroup 重建）；fake WebGPU 夹具支持命令编码器/RenderPass/submit；测试 `tests/webgpu-device.test.ts` 27 项、`tests/webgpu-render-target.test.ts` 17 项、`tests/webgpu-draw.test.ts` 43 项。**仅 fake WebGPU 证据（等级 1）**。
- 2026-12-16：**G4b-2b WebGPU 异步像素回读已落地**（ADR-0025）：边界新增 `WebGPUMapMode`（READ=1/WRITE=2）、`WebGPUBuffer.mapAsync/getMappedRange/unmap`、`WebGPUCommandEncoderLike.copyTextureToBuffer` 与 copy 描述类型（`WebGPUOrigin3D`、`WebGPUTexelCopyTextureInfo`、`WebGPUTexelCopyBufferInfo`）；`WebGPUDevice.readPixelsAsync` 实现 `copyTextureToBuffer`（`bytesPerRow` 256 对齐、`origin {x,y,z}` 子区域、行序不自翻转）+ staging buffer（`MAP_READ | COPY_DST`，不占引擎句柄）+ `mapAsync(READ)`/`getMappedRange` 按行去 padding + 独立 `Uint8Array`；校验顺序对齐 WebGL2（打开帧 `INVALID_STATE` → 目标 `NOT_FOUND` → 非 `RGBA8` / MSAA `CAPABILITY_UNAVAILABLE` → 区域 `INVALID_ARGUMENT` → staging 大小检查）；错误统一 rejection 且原生失败包装 `INTERNAL` 保留 cause；成功/失败路径 `unmap`/`destroy` 清理不覆盖原始错误；屏幕目标回读经 `WebGPUScreenProvider.getCurrentTexture()`（缓存窗口内复用，submit/present/abort 后重新获取；真实 swapchain 时序待真实验证）；同步 `readPixels` 仍 `CAPABILITY_UNAVAILABLE` 并指向异步 API；fake WebGPU 夹具扩展 map/copy 记录/失败注入/缺方法；`tests/webgpu-readpixels.test.ts` 35 项，仅 fake 证据（等级 1）。
- 2026-12-16：**真实浏览器 WebGPU 平台可行性 spike（等级 2）** `tools/spikes/webgpu-feasibility`（headless Chrome 159.0.8154.59 / Apple Metal 3 / `navigator.gpu` 可用，flags `--headless=new --enable-unsafe-webgpu`，38/38 checks）：`rgba8unorm` canvas 可 configure 且 clear/readback 通道为 RGBA（`getPreferredCanvasFormat()` 返回 `bgra8unorm`，其读回为 BGRA 字节序；管线 target format 必须匹配 canvas format）；`copyTextureToBuffer` 要求 `bytesPerRow` 256 对齐（16 被 validation 拒绝）、staging 需 `MAP_READ | COPY_DST`、子区域 `origin` 与 top-left 行序正确、行 padding 为 0；`writeTexture` 非 256 对齐 `bytesPerRow:16` 成功；`writeBuffer` offset 非 4 倍数报 validation error、byteLength 非 4 倍数同步抛 TypeError；Chrome 159 Apple Metal **接受 nearest sampler 绑定 G4b-1 固定 `'filtering'` layout** 且 nearest 实际生效（linear 亦可用；`non-filtering` 也成功）；`assets/shaders/sprite-batch.wgsl` `createShaderModule`/`getCompilationInfo` 0 error、三套 pipeline（linear-filtering / nearest-filtering / nearest-non-filtering）经 `createRenderPipelineAsync` 创建成功、`drawIndexed` 绘制背景/tint/alpha blend/采样像素经离屏读回正确。**关键发现**：WebGPU `textureSample` 的 v=0 在纹理顶部，顶向下上传纹理时引擎 GL 注释的 UV 约定（左上 `(0,1)`）在 WebGPU 上会上下翻转，需在后续 WebGPU 后端/Demo 统一 UV 与纹理行序约定；`rgba8unorm` 虽可用但非 preferred（后续真实 Demo 可显式 configure `rgba8unorm`，或为偏好格式补齐 BGRA8 支持）；Chrome 接受 nearest+filtering 不代表微信/真机同样接受。该 spike 使用原生 WebGPU API（未经过 `WebGPUDevice`），不证明引擎 WebGPU 集成。
- 2026-12-16：**真实浏览器 `WebGPUDevice` Demo 与双后端 golden 对齐已落地**（[ADR-0026](0026-cross-backend-2d-coordinates-and-webgpu-device-semantics.md)）：`examples/web-gpu-demo` + `tools/spikes/web-gpu-demo` 在真实 headless Chrome 159.0.8154.59 / Apple Metal 3 上当时通过 23/23 checks（当前扩展为 31/31）；真实 WebGL2 与 WebGPU 逐像素对比（tolerance 0）`rt-a-scene` / 多 Pass `rt-b-sampled` 均 `passed:true`、`mismatchPixels:0`、`maxChannelDelta:0`、hash `9551f4fcf4fb7280`；`captureScreenshotAsync` PNG 解码 0 差异、`canvas.toDataURL` 0 差异、无 uncaptured/GL 错误。真实设备修正：WGSL 变体 `SpriteBatch` clip.y 行取反 + 顶点 UV `v'=1-v`；WebGPU `writeTexture` 区域行翻转 + `origin.y` 镜像的行序归一化；BindGroup 传原生 `WebGPUBuffer/GPUSampler/WebGPUTextureView`；`writeBuffer` 帧作用域 COW（`beginWriteTracking/endWriteTracking`，帧结束释放旧 native buffer）；屏幕 `readPixelsAsync` 仅在 submit 后 present 前有效。`writeTexture` 帧内 COW 尚未实现。mipmap blit WGSL 资产/生成模块已落地（`assets/shaders/mipmap-blit.wgsl`、`packages/graphics/src/webgpu/mipmap-blit-wgsl.ts`，`tests/mipmap-blit-wgsl.test.ts` 9 项）；**2026-12-16 mipmap 生成已集成 `WebGPUResources.writeTexture`**：`mipmaps:true` 纹理原生 usage 自动附加 `RENDER_ATTACHMENT | TEXTURE_BINDING`，完整 mip0 上传后懒创建并缓存 blit pipeline（WGSL 唯一来源 `MIPMAP_BLIT_WGSL`、按格式缓存），为每级创建单层 2D view/bind group，在独立 command encoder 的多个 render pass 中 `draw(3,1,0,0)`，一次 finish+submit；失败包装 `INTERNAL` 保留 stage/cause 且不缓存失败对象，子区域/非 mip0/`mipmaps:false` 不触发；`tests/webgpu-mipmaps.test.ts` 32 项（fake 等级 1）；`web-gpu-demo` 真实 Chrome raw mipmap 验证 mip1 四像素/mip2 平均 0 误差、不镜像、无 validation error（当时 checks 26/26，当前 31/31，golden 0 差异/hash 仍 `9551f4fcf4fb7280`）。R8/RG8/RGBA16F 仅 fake 覆盖，未在真实 Chrome 驱动运行。**证据等级 2（本机 headless Chrome），不等于微信/Android/iOS/真机；WebGPU 仍仅 L0 部分能力（MSAA/MRT/storage/compute/device lost 未实现）。**
- **后续待做**：mipmap 生成接入资源层、`writeTexture` 帧内 COW、MSAA/MRT/storage/compute、device lost、微信 WebGPU（仅 Android）/Android WebView/iOS/真机验证、手机 H5 现有 Demo 真机验证。
