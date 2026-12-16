# 路线图与进度

> 更新日期：2026-12-16 ｜ 当前阶段：**P0 已收口；P1 进行中（核心 2D/WebGL2/WebGPU/真实双后端 Demo 已完成；手机 H5/微信真机、context restore、R8/RG8 真实驱动 mipmap 验证未完成）；P2 核心与验收级集成完成；P3 核心与真实双后端环境 Demo 完成（等级 2 本机）；P4 业务框架/商业化运行时/文字/瓦片/动画/RPG 视觉 Demo 完成（Headless 等级 1 + headless Chrome 双后端 41/41 等级 2；真机广告/服务端校验未做）；P5 部分落地（微信 Platform Adapter 注入式等级 1、packager + `vento build` 配置/分包/预算/清单等级 1、WASM 寻路可选模块宿主机基准 1.07x–1.37x 未达 2x 门槛；Android WebView 适配器 86 项 fake/静态与 Kotlin 容器骨架等级 0（未编译未真机）、抖音/真实微信胶水层/真机验收/完整二进制打包未完成）；P6 3D 基础落地（`@ventogame/renderer-3d` 数学/透视相机/Mesh/材质方向光/最小 glTF/GLB/mesh-lit WGSL/深度管线/Null 示例，70 项等级 1；真实浏览器双后端深度朝向/像素未验证，阴影/蒙皮/动画/2D+3D 混合与武侠 Demo 3D 未做）；下一步真机验收与 P6 剩余**

> **优先级原则：引擎是本，商业化是末。** 商业化能力在 P0–P3 只落接口，不落实现（[ADR-0013](adr/0013-commercialization-interface-only.md)）。

实现：

- [x] Monorepo（Bun workspace）
- [x] TypeScript 基础规范（strict、路径别名、构建脚本）
- [x] AGENTS.md
- [x] **Core**（lifecycle / scheduler / event / logger / math / time / disposable / dirty）
- [x] **Platform 抽象**（接口 + headless 实现：虚拟时钟、内存文件、帧调度）
- [x] **Scene / Entity / Component**（稳定 ID、组件 Schema、脏标记、生命周期、Transform SoA）
- [x] **Engine**（GameLoop 固定步进 + 可变渲染步进 + 最大帧间隔钳制 + 暂停恢复 + 帧率统计；SceneManager）
- [x] Project Schema（`specs/` 8 份 JSON Schema，draft 2020-12；见 [ADR-0014](adr/0014-schema-foundation.md)）
- [x] Schema → TS 类型生成脚本（`tools/gen-schema-types.ts`，零依赖，`--check` 卡 CI）
- [x] **项目结构约定落地**：`vento init` 生成强制目录；规范化 JSON 序列化器与 UID ↔ path 映射（[ADR-0010](adr/0010-project-structure-convention.md)、[ADR-0014](adr/0014-schema-foundation.md)）
- [x] Project API（`packages/agent-sdk`：加载 / 事务 / 原子写入 / 操作日志 / 回滚 / 项目级操作 / 场景实体组件操作）
- [x] Project Validator（11 项检查落地；5 项显式报告 skipped；零写入）
- [x] **Platform Services 接口定义**（`packages/platform-services`：仅 TypeScript 类型 + Capability 类型 + 统一错误码，**无实现**；见 [ADR-0013](adr/0013-commercialization-interface-only.md)）
- [x] CLI（`tools/cli/`：18 个命令，`--json` + 退出码 0/1/2/3，端到端测试 10 项）
- [ ] ~~MCP 基础服务（project.* / scene.* / entity.* / component.*）~~ → **移出 P0，推迟到 CLI 稳定之后**（2026-12-15 决议，见下）

验收：

- [x] `vento init` 能创建合法项目骨架（符合强制目录约定）
- [x] `vento validate` 能发现 Schema 违规、UID/path 不一致、资源引用缺失、脚本平台 API 违规，错误信息含路径与修复提示
- [x] `vento inspect --json` 输出机器可读的项目结构
- [x] CLI 完成"创建场景 → 添加实体 → 添加组件 → 校验 → 回滚"闭环（端到端测试通过）；MCP 同款闭环移出 P0
- [x] **Headless 引擎能跑完整帧循环：创建场景 → 添加实体 → 固定步进推进 → 序列化回写 → 再次加载结果一致**（`bun run example:headless`）
- [x] 所有命令在无 GPU 环境可运行（`bun test` 1044 passed / 0 failed，含 P1 切片与验收测试）

> P0 **不碰渲染**，纯 Node/Bun 可跑通并测试。风险最低，且立刻验证核心定位。
>
> **商业化能力（广告 / 账号 / 支付 / 渠道）不在 P0 落实现**——见 [ADR-0013](adr/0013-commercialization-interface-only.md)。Channel 维度、`mock` 渠道、AdState、奖励风控、`gameplay-state` 全部推迟到 P4/P5。
>
> **MCP 推迟（2026-12-15 决议）**：MCP Server 不纳入第一阶段。理由：CLI 与 MCP 是同一套 Project API 的两种外壳，CLI 更简单、验证成本低，先让 CLI 稳定并跑通端到端闭环，MCP 随后作为薄封装补上即可（红线 3：不得各自实现场景操作逻辑）。第一阶段以 CLI 为 Agent 的唯一交互面；MCP 的工具清单与约束保留在 [06-agent-api.md §3](architecture/06-agent-api.md#3-mcp-工具)，实施时机另定。

### P1 — 最小可运行 2D Runtime 🟡

实现：

- [x] Game Loop（固定步进 + 可变帧；P1 通过可选 `EngineRenderer` 渲染回调接入渲染阶段，渲染实现由调用方注入）
- [x] **Renderer API（后端无关）+ Capability Detection + Feature Level 推导**（P1 首切片，`packages/graphics`）
- [x] **L0 绑定与命令 API**（BindGroup / Layout、`writeBuffer`、viewport / scissor；Null 实现；layout 兼容性按句柄相等）
- [x] **L0 命令流边界**（`PassDesc.targets` 改用 `RenderTargetId`；设备 `events` 通道；clear 透传；RenderTargetId / 资源句柄进程内全局唯一；Null 状态机补齐）
- [x] **WebGL2 前置 API / 设计**（分阶段 shader + binding meta、顶点输入布局 / step mode、`writeTexture`、帧 `submit` / `present` / `abortFrame` 语义、`RenderTarget.destroyed`；[ADR-0016](adr/0016-shader-stage-variants.md)、[ADR-0017](adr/0017-frame-lifecycle-and-target-liveness.md)）
- [x] **RenderTarget 颜色纹理出口**（[ADR-0018](adr/0018-rendertarget-color-texture-export.md)：`colorTexture` 可绑定 BindGroup / writeTexture，目标自有句柄，resize 稳定、destroy 失效）
- [x] **naga meta → ShaderBindingMeta 加载层**（`api/shader-meta.ts`：`loadNagaShaderMeta` / `findNagaShaderStage` / `shaderBindingMetaFromNaga`；stages[] 拆分、`sampler: null` / 空 name 归一化、严格结构校验；2026-12-16）
- [x] **RenderGraph inputs 归属 / 存活校验**与 target/input 重叠检测（2026-12-16）：`addPass` 拒绝同一 Pass 的 target 与 input 重叠（含 fallback 链，`INVALID_ARGUMENT`）；`compile(device)` 对实际选中的 Pass 校验 target / inputs 由当前设备拥有且未销毁（`NOT_FOUND`，基于 `GraphicsDevice.ownsRenderTarget`），失效目标在 `beginFrame` 前失败
- [x] **资源生命周期硬化**（2026-12-16）：已创建 BindGroup 对目标 destroy / resize 的 draw 时语义（destroy → `NOT_FOUND`，resize → 新 GL 纹理）、Null 与 WebGL2 共用索引 offset 按类型对齐校验、`firstInstance` / `baseVertex` 的 WebGL2 属性指针偏移仿真（ADR-0019）；fake GL 测试覆盖
- [x] **abort 失败诊断**（2026-12-16，[ADR-0020](adr/0020-l0-pixel-readback-and-screenshot.md) §4）：不新增诊断对象；`abortFrame` 保持原有 `INVALID_STATE` + hint；`RenderGraph.execute` 中 Pass 原始错误优先于 `endPass` / `abortFrame` 的二次错误；多次 abort 失败不改变已关闭帧状态
- [x] **G2a 契约冻结**（2026-12-16）：`device.caps = probe ∩ 已实现能力`（L0 设备不声称 L1）；limits 补齐（纹理单元 / UBO 绑定点 / UBO 大小 / 对齐 / anisotropy）；group/binding → 纹理单元 / UBO 绑定点分配策略（文档契约，G2b/G2c 实现）；baseVertex/firstInstance 仿真策略（G2c 实现）；loader 四类纹理 kind
- [x] **WebGL2 结构化 context / fake GL / Capability & Limits 探测**（G0：DOM-free `WebGL2Context`、GL 常量、`probeWebGL2Capabilities/Limits`、`tests/fixtures/webgl2-fake-context.ts`；2026-12-16）
- [x] **Browser Platform Adapter 最小 canvas / context 提供**（2026-12-16，G3 最小切片）：`packages/platform/src/browser.ts`（`BrowserPlatform`：帧 / 时钟 / 生命周期 / localStorage / fetch / 最小文件能力降级）、`types.ts`（DOM-free `CanvasLike` / `ImageLike` / `GPUEntryLike` / `GraphicsContextLike` / `GraphicsPlatform`，`Platform.graphics`）、`headless.ts`（`HeadlessGraphicsPlatform` 如实无 GPU）；`getScreenCanvas` 全局唯一缓存；`createGraphicsContext('webgl2')` 返回 `{ kind:'webgl2', raw }`；`webgpu` 返回 `null`（后端未实现）；`tests/platform-browser.test.ts` 36 项（注入 fake 环境，无真实 DOM）
- [x] **真实浏览器像素测试自动化**（2026-12-16，G3 辅助）：`tools/spikes/webgl2-pixels/`（零第三方依赖：Bun.build 打包页面 + 生成物 GLSL/meta + 本机 headless Chrome CDP + `--json` / `--out` + 清理）驱动 `WebGL2GraphicsDevice` 验证 FBO / UBO / texture+sampler / viewport / scissor / blend / depth / 多 Pass `colorTexture` 采样 / resize / `readPixels` 像素；发现并修复真实 naga meta 跨阶段共享 UBO bug（`tests/webgl2-shared-ubo.test.ts`）；修复后宿主 GPU（ANGLE Metal）与 SwiftShader 均 **11/11 通过、退出码 0**；`tests/webgl2-pixels-spike.test.ts` 14 项静态契约测试（不启动 Chrome）。证据等级 2（本机 headless，不等于真机），尚未接入 CI
- [x] **G2b WebGL2 资源与管线**（2026-12-16）：`webgl2/device.ts`（buffer / texture / sampler / shader / pipeline / BindGroupLayout / BindGroup / writeBuffer / writeTexture / destroy）、`webgl2/render-target.ts` + `webgl2/formats.ts`（FBO RenderTarget / colorTexture / resize 重建与失败回滚 / destroy）、`api/validation.ts`（Null 与 WebGL2 共用单份校验）；fake GL 单测 38 项
- [x] **G2c WebGL2 draw 与状态**（2026-12-16）：`webgl2/pass-encoder.ts`（`WebGL2FrameEncoder` / `WebGL2PassEncoder`：帧状态机、viewport / scissor、blend / cull / depth、动态 VAO、draw / drawIndexed / instancing、UBO + sampler 绑定、`baseVertex` / `firstInstance` 仿真）、`webgl2/device.ts`（帧状态机 + 目标 FBO 登记 + 绘制宿主）、`webgl2/formats.ts`（状态映射）、`api/validation.ts`（`depthTest` / `depthWrite` 规范化、索引偏移对齐、`clearColor` 校验）、[ADR-0019](adr/0019-renderer-l0-draw-contract.md)；fake GL 测试 30 项（`tests/webgl2-draw.test.ts`）+ 第七轮独立验收 30 项（`tests/verification-round7-g2c.test.ts`，含修复的 3 个契约问题与 Null draw 时 BindGroup 存活 / 零计数统计对齐）
- [x] **G2d WebGL2 帧与 context 剩余项**（2026-12-16，[ADR-0020](adr/0020-l0-pixel-readback-and-screenshot.md)）：`GraphicsDevice.readPixels`（左上原点 / RGBA8 / 行翻转 / 区域校验 / `NOT_FOUND` / 打开帧 `INVALID_STATE`）、`encodePngRgba8`（零依赖 stored deflate PNG）+ `captureScreenshot`（默认屏幕目标 / png；jpeg `CAPABILITY_UNAVAILABLE`）、`GRAPHICS_CONTEXT_LOST` 事件、present / abort 失败语义；Null 一律 `CAPABILITY_UNAVAILABLE`；fake GL + Node zlib 单测 `tests/webgl2-readpixels.test.ts` 16 项 + `tests/graphics-screenshot.test.ts` 11 项；context restore 仍不原地恢复（重建入口属 G3）
- [x] **SpriteBatch WGSL 着色器语言支持**（2026-12-16）：`SpriteBatchShader.language?: ShaderLanguage`（缺省 `'glsl-es-300'`，不做后端分支）；`spriteBatchShaderFromWgsl(code, { vertexBindings, fragmentBindings, vertexEntryPoint?, fragmentEntryPoint? })`（默认 `vs_main`/`fs_main`）；`tests/renderer-2d-sprite-batch-wgsl.test.ts` 10 项（记录型 Null 设备；真实 WebGPU 可行性由 `tools/spikes/webgpu-feasibility` 另行验证）
- [x] **异步像素回读与截图 API**（2026-12-16，[ADR-0025](adr/0025-async-pixel-readback-and-screenshot.md)）：`GraphicsDevice.readPixelsAsync` + `captureScreenshotAsync`（Promise 版，错误统一 rejection；WebGL2 委托同步 `readPixels`，Null reject `CAPABILITY_UNAVAILABLE`；与同步 `captureScreenshot` 共用格式/目标校验与 PNG 编码，字节一致；同步 API 保持）；`tests/graphics-readpixels-async.test.ts` 28 项；`WebGPUDevice.readPixelsAsync` 已于 G4b-2b 接入真实 `copyTextureToBuffer` + `mapAsync` + 行去填充（fake 35 项），同步 `readPixels` 仍诚实报 `CAPABILITY_UNAVAILABLE`
- [x] **G2b 前置契约修订**（drift-audit-6 P1，2026-12-16）：`webgl2/binding-plan.ts`（`buildWebGL2BindingPlan` / `assertWebGL2ShaderTextureKind` / `resolveWebGL2UniformBindingRange`）、`resolveWebGL2DeviceLimits`（anisotropy implemented profile）、`api/texture-write.ts`（`resolveTextureWriteLayout`）；内置变量语义与 context loss 终态规则写入 07 §13；`tests/graphics-g2b-preconditions.test.ts` 17 项
- [x] **WebGL2 后端**（L0 参考实现已落地：资源 / 管线 / draw / 帧状态机 + `readPixels` / 截图 + 真实 naga meta 跨阶段 UBO 修复；真实浏览器像素验证 11/11。context restore 入口、MSAA / MRT 等 L1+ 与真机验证仍待后续）
- [ ] **WebGPU 后端**（L0 起步；L1/L2 按 Capability）：**G4a 已完成（2026-12-16，[ADR-0024](adr/0024-webgpu-context-boundary-and-probe.md)）**——DOM-free `WebGPUDeviceLike` / opaque 句柄边界、`probeWebGPUPlatformCapabilities/Limits`、`resolveWebGPUDeviceCapabilities/Limits`、`WEBGPU_L0_IMPLEMENTED_CAPABILITIES/LIMITS_PROFILE`、fake WebGPU 夹具、`tests/webgpu-probe.test.ts` 32 项；**G4b-1 已完成（2026-12-16）**——`WebGPUResources`（buffer / texture / view / sampler / WGSL shader module / BindGroupLayout / 显式 PipelineLayout / RenderPipeline / BindGroup / writeBuffer / writeTexture / destroy）、`constants.ts`、`formats.ts`、fake WebGPU 记录/失败注入夹具、`tests/webgpu-resources.test.ts` 40 项 + `tests/webgpu-bindings.test.ts` 22 项；仅 fake 证据（等级 1）。**G4b-2a 已完成（2026-12-16）**——`WebGPUDevice implements GraphicsDevice`：帧状态机 / RenderPassEncoder / draw / drawIndexed（原生 baseVertex/firstInstance）/ BindGroup 解析绑定与 resize 重建 / RenderTarget 与屏幕 provider / 资源委托 / 失败回滚；`tests/webgpu-device.test.ts` 27 + `tests/webgpu-render-target.test.ts` 17 + `tests/webgpu-draw.test.ts` 43（含 RenderGraph × TransientTargetPool 集成）；仅 fake 证据（等级 1）。**G4b-2b 已完成（2026-12-16）**——真实异步回读 `readPixelsAsync`（`copyTextureToBuffer` + staging `MAP_READ|COPY_DST` + `mapAsync(READ)` + 256 行对齐/去 padding + 离屏/屏幕目标 + 失败清理，`tests/webgpu-readpixels.test.ts` 35 项，fake 等级 1）；**真实浏览器 WebGPU 平台可行性 spike 已通过（2026-12-16，`tools/spikes/webgpu-feasibility`，headless Chrome 159 / Apple Metal，38/38 checks，等级 2）**——验证 `rgba8unorm` canvas、`copyTextureToBuffer` 对齐/子区域/行序、`writeTexture`/`writeBuffer` 对齐、nearest+filtering sampler、`sprite-batch.wgsl` 编译/管线/绘制像素；关键发现：WebGPU `textureSample` v=0 在顶部，GL 左上 `(0,1)` UV 在 WebGPU 上下翻转需统一。**真实 WebGPU 2D Demo 与双后端 golden 已完成（2026-12-16，ADR-0026）**——`examples/web-gpu-demo` + `tools/spikes/web-gpu-demo` 在 headless Chrome 159 / Apple Metal 通过 26/26 checks（新增 3 项 raw mipmap 验证；mip1/mip2 像素 0 误差、不镜像、无 validation error）；WebGL2 vs WebGPU 离屏与多 Pass 采样 golden（tolerance 0）`mismatchPixels:0`、`maxChannelDelta:0`；修复/固定 WGSL `SpriteBatch` clip.y/UV 约定、WebGPU `writeTexture` 行序归一化、原生 BindGroup、`writeBuffer` 帧内 COW、屏幕 present 时序；`tests/web-gpu-demo-spike.test.ts` 27 项；**mipmap 生成已接入 `WebGPUResources.writeTexture`（2026-12-16）**——`mipmaps:true` 完整 mip0 上传后懒创建缓存 blit pipeline、单层 view/bind group、多 render pass 全屏三角形、失败清理；`tests/webgpu-mipmaps.test.ts` 32 项（fake）+ 真实 Chrome raw 验证（checks 26/26）。**2026-12-16 `writeTexture` 帧内 COW 已完成（ADR-0029，`tests/webgpu-texture-cow.test.ts` 21 项 fake 等级 1；真实 Demo 回归 26/26/golden 0 差异/hash `9551f4fcf4fb7280`；RenderTarget `colorTexture` 帧内已使用后写入显式报 `INVALID_STATE`）**；**待做**——R8/RG8 真实驱动 mipmap 验证、真实驱动同帧多次 `writeTexture` 像素用例、MSAA/MRT/storage/compute、device lost、context restore、微信 WebGPU（仅 Android）/Android WebView/iOS/真机验证与手机 H5 真机验证
- [x] **Null 后端**（Headless；保留 Pass 遍历、句柄校验与资源统计）
- [x] **RenderTarget 抽象**（描述符 / 显存估算；Null / WebGL2 已实现，WebGPU 待补）
- [x] **RenderGraph**（依赖拓扑排序、disabled 跳过、`requires` 单项 Capability 降级 + fallback 严格变弱链、clear 透传、`GRAPHICS_FEATURE_DEGRADED` 经 `device.events`）
- [x] **RenderGraph × Engine 渲染阶段**（2026-12-16）：`EngineOptions.renderer?: EngineRenderer`，顺序为 `fixed + frame` Scheduler 任务 → `renderer.render(context)` → `frame` 事件；`packages/engine` 不依赖 `@ventogame/graphics`，`RenderGraph.execute(device)` 由调用方注入
- [x] **TransientTargetPool × RenderGraph / 设备帧集成**（2026-12-16，[ADR-0021](adr/0021-rendergraph-transient-targets.md)）：`TransientTargetSpec { transient: RenderTargetDescriptor }`、`RenderTargetRef` / `RenderPassTarget`、`RenderGraphOptions.transientPool`；共享 `transientTargetMatchKey`；同帧同键共用一个目标；`compile(device)` 纯计划 + 池设备绑定校验；`execute(device)` 自动 `beginFrame` / `acquire` / 解析 Pass 具体目标 / 无论成功失败 release 全部目标 + `endFrame`；`tests/graphics-render-graph-transient.test.ts` 22 项
- [x] **TransientTargetPool**（独立模块：按描述符跨帧复用、同帧不复用刚释放目标、显式销毁、统计；已通过 ADR-0021 接入 RenderGraph）
- [x] **着色器工具链**：WGSL linter + 构建期 naga 31.0.1 转译 GLSL ES 3.00 + binding meta（`tools/shader-compiler`、`tools/build-shaders.ts`、最小 fixtures；[ADR-0008](adr/0008-wgsl-single-source.md)）
- [ ] Texture / Shader / Buffer（描述符与句柄已落地；WebGL2 资源 / 管线 / 绘制已实现（G2b/G2c），WebGPU 待补）
- [x] **Sprite + Sprite Batch**（2026-12-16，[ADR-0022](adr/0022-2d-camera-and-sprite-batch.md)）：`assets/shaders/sprite-batch.wgsl`（WGSL 唯一来源；`tools/build-engine-shaders.ts` 构建期 naga 转译）、`packages/renderer-2d` 的 `SpriteBatch`（顶点布局 pos/uv/tint 32B；相邻同纹理合并、不同/非相邻不重排、超上限拆块；`writeBuffer` UBO/顶点 + `drawIndexed`；自有资源显式 dispose；不拥有纹理）；Null + fake GL 测试 21 项与可运行示例 `bun run example:sprite`
- [x] **Camera（正交）**（2026-12-16，[ADR-0022](adr/0022-2d-camera-and-sprite-batch.md)）：`OrthographicCamera2D`（世界 y 向下 / 屏幕左上原点；position / zoom / rotation / resize；列主序 `getViewProjectionMatrix`、`worldToScreen` / `screenToWorld`、`getVisibleBounds`）；测试 9 项（含旋转/缩放解析案例与非法参数）
- [x] Scene / Entity / Transform（P0 已交付）
- [x] **基础输入**（2026-12-16，[ADR-0023](adr/0023-input-platform-and-state.md)）：`Platform.input: InputPlatform`（`PointerInputEvent` / `KeyInputEvent` / `WheelInputEvent` / `InputCapabilities`）；Browser 惰性监听 + 坐标换算 + 能力如实；`HeadlessInputPlatform` 脚本注入（capabilities 全 false）；`@ventogame/input` 的 `InputState`（key/pointer 持续 + 单帧边沿 + 多触点快照 + wheel 累计 + 事件缓冲 + `endFrame` / `reset`）与 `bindPlatformInput`；测试 101 项组合（含 Browser/Headless 归一化与 InputState）；`InputState` 不自动挂 Engine（装配层每帧 `endFrame`）
- [x] **音频平台接口与 Headless/Browser 最小实现**（2026-12-16）：`Platform.audio: AudioPlatform`（`AudioCapabilities` / `AudioStreamPlayer` / `AudioBufferPlayer` / `decodeAudioData` / `maxConcurrentVoices`）；`HeadlessAudioPlatform` 能力全 false + `CAPABILITY_UNAVAILABLE`（不造假播放器）；`BrowserPlatform` 注入/构造器无副作用探测、懒创建共享 AudioContext、WebAudio 缓冲播放与 HTMLAudioElement 流式播放、Promise/回调兼容 decode、`lastError` 记录异步 autoplay 拒绝；`maxConcurrentVoices` 浏览器默认 16 为引擎保守预算（非平台硬上限，可配置）；`tests/platform-audio.test.ts` 51 项（fake 环境，非真机发声验证）；小游戏/Android 音频、voice 池限流与 resume/close 生命周期待后续
- [ ] Browser Platform Adapter（最小图形 context / 输入 / 音频 / 存储 / 网络已落地；音频生命周期（resume/close）、完整文件系统与真机验证待补）
- [x] **Spike：验证 Bun bundler 产出能否在微信小游戏跑通**（2026-12-16）：`tools/spikes/wechat-bundle/`（Bun.build `format:'cjs'` + `node:vm` 模拟微信沙箱 + `--json` / `--out` / 清理）；最小入口使用 `@ventogame/core`，首次 `wx.createCanvas()` 缓存上屏画布、全局 `requestAnimationFrame` 运行 5 帧；`game.js` 8485 B（≤2MB）、无 Node 内建 / 无外部 import / 无 require / 无 eval；23/23 检查通过、`tests/wechat-bundle-spike.test.ts` 26 项；证据等级 1（模拟沙箱，非微信开发者工具/真机）；镜像事实与待核验项记录于目录 README
- [x] **PC Web / H5 2D Demo + 真实浏览器端到端验证**（2026-12-16，证据等级 2）：`examples/web-2d-demo/`（`BrowserPlatform` + `WebGL2GraphicsDevice` + 构建期生成 sprite-batch GLSL + `OrthographicCamera2D` / `SpriteBatch` / `RenderGraph` + `Engine` / `EngineRenderer` + `InputState` + PNG 截图）+ `tools/spikes/web-2d-demo/`（零依赖 Bun.build + 本地服务 + headless Chrome CDP 驱动，真实 CDP 键盘/鼠标输入、`--json` / `--out` / 清理）；27/27 检查通过、退出码 0（Chrome 159 / ANGLE Metal）；初测发现并修复 WebGL2 buffer 跨 target 绑定（`tests/webgl2-buffer-targets.test.ts` 6 项）与相机投影 Y 符号（ADR-0022 更正 + camera 测试更新）；`tests/web-2d-demo-spike.test.ts` 21 项静态测试；**不等于手机 H5 / 真机**
- [ ] **双后端 golden image 一致性测试框架**：**纯比对模块已完成（2026-12-16，`packages/graphics/src/testing/`）**——`compareRgbaImages` / `imagesEqual` / `encodeGoldenImagePng` / `hashRgbaImage` / `formatGoldenImageComparison`，`tests/golden-image.test.ts` 40 项；**WebGL2 vs WebGPU 真实双后端采集与基线管理待 G4b-2**

> **P1 进度（2026-12-16）**：`packages/graphics` 已落地后端无关 Renderer API（RenderTarget / 句柄 / PassEncoder / BindGroup / writeBuffer / writeTexture / viewport / scissor）、
> Capability 集合与 L0–L3 Feature Level 推导、Null 后端与状态机、RenderTarget 抽象、RenderGraph（依赖排序 / 单项 Capability 降级 / clear / 降级事件默认经 `device.events` / target-input 重叠与归属存活校验）、
> L0 命令流 id 化（ADR-0015）、独立 TransientTargetPool；最小构建期着色器链（`bun run build:shaders`，naga 31.0.1，产物 gitignore）；
> 着色器阶段化 / 顶点对应 / writeTexture / 帧状态机 / colorTexture（ADR-0016/0017/0018）；G0/G1/G2a：DOM-free WebGL2 context + fake GL + 能力/限制探测、naga meta loader、capability 求交、绑定 limits / 分配契约、四类纹理 kind；G2b：WebGL2 资源与管线（buffer / texture / sampler / shader / pipeline / BindGroup / FBO RenderTarget / colorTexture / resize / destroy / context loss 终态；`api/validation.ts` 单份校验）；G2c：WebGL2 draw 与状态（帧状态机、Pass / viewport / scissor、blend / cull / depth、动态 VAO、draw / drawIndexed / instancing、UBO + sampler 绑定、baseVertex / firstInstance 仿真、索引偏移对齐；[ADR-0019](adr/0019-renderer-l0-draw-contract.md)）；Engine 可选 `EngineRenderer` 渲染回调（渲染实现由调用方注入，engine 不依赖 graphics）。
> 累计 **3133** 项 TS 测试（162 文件）、`cargo test --workspace` 12 passed，示例 `bun run example:graphics`、`bun run example:sprite`；
> 真实浏览器验证：`bun run tools/spikes/webgl2-pixels/run.ts --json`（Chrome 159 headless，ANGLE Metal 与 SwiftShader 均 **11/11 通过**：FBO / UBO / texture+sampler / viewport / scissor / blend / depth / 多 Pass `colorTexture` / resize / `readPixels`；`tests/webgl2-pixels-spike.test.ts` 14 项静态契约；证据等级 2，不等于真机）；`tools/spikes/web-2d-demo` 在 Chrome 159 / ANGLE Metal 上 **27/27 通过**（BrowserPlatform → WebGL2GraphicsDevice → 生成 sprite 着色器 → Camera/SpriteBatch/RenderGraph → Engine/EngineRenderer → InputState 真实 CDP 输入 → readPixels/PNG；`tests/web-2d-demo-spike.test.ts` 21 项静态契约；修复 2 个生产缺陷并加入 `tests/webgl2-buffer-targets.test.ts` 6 项回归）；`tools/spikes/webgl2-smoke` 保留 context / limits / stride 证据。
> **下一组切片**：WebGPU mipmap 生成集成（真实 Chrome raw 验证，checks 26/26）+ P2 资源管理核心包 `@ventogame/assets`（八态/依赖/引用/预加载/LRU/预算/GPU 表，90 项）+ asset-compiler / remote-assets（本地 HTTP/文件系统 spike 49/49）+ 资源管线集成验收（15 项/30 轮场景切换）+ WebGPU `writeTexture` 帧内 COW（21 项 fake + 真实 Demo 26/26 回归）已完成（2026-12-16）。接下来推进 P3 动态环境系统；P1/P2 剩余：手机 H5 / Android WebView / iOS Safari / 微信抖音真机验证、输入/音频真机验证、context restore、R8/RG8 真实驱动 mipmap 与同帧多写像素验证、生产化 GraphicsDevice 上传适配器、浏览器/小游戏持久化存储适配器；Studio/热更新按路线图后置，商业化平台服务按 ADR-0013 推迟 P4/P5。

验收：

- [ ] 同一个 Demo 在 PC Web 和手机 H5 运行（PC Web headless Chrome 159 已 27/27 通过；手机 H5 / Android WebView / iOS Safari 真机尚未验证）
- [ ] **同一 Demo 在 WebGPU 与 WebGL2 两条路径上画面一致（golden image 比对通过）**
- [ ] **强制 WebGL2 / 强制 WebGPU / auto 三种模式都能跑通**
- [ ] RenderTarget 泄漏检测无残留
- [ ] 帧时间统计可用
- [ ] 降级事件（`GRAPHICS_FEATURE_DEGRADED`）可被 `game.get_capabilities` 读取

> P1 的最大风险是**双后端**。建议先做 WebGL2 后端 + Renderer API，再做 WebGPU 后端，最后用 golden image 对齐。不要同时开工两条后端。

### P2 — 资源管理与调试体系 ⬜

实现：

- [x] Asset Manager（八态状态机）——2026-12-16 核心包 `@ventogame/assets` 落地（ADR-0027，`tests/assets-*.test.ts` 90 项）；已通过编译→取包→loader/decoder/uploader 集成进入 `tests/p2-asset-acceptance.test.ts`（fake transport/storage + fake GL，等级 1）
- [x] Dependency Graph / Preload / Reference Manager——核心包已落地（DAG/循环检测、自动依赖加载、引用计数 + Scope/Group、并发去重、优先级预加载与取消/预算准入）
- [x] LRU Cache / Memory Budget / GPU Resource Manager——核心包已落地（LRU、MemoryBudget 分类/压力 normal/warning/critical、MemoryStat measured/estimated、`GpuResourceTable` 与泄漏检测）；生产化 GraphicsDevice `AssetUploader` 适配器尚未产品化（集成测试中有 WebGL2 fake GL 上传/释放 helper）
- [x] `asset-compiler`（manifest + 资源包 + WGSL 变体）——`tools/asset-compiler/`（`compileAssets`/`validateCompiledOutput`/CLI，确定性排序、`sha256:<hex>` 校验和、原子写入、WGSL 变体经构建期 naga，ADR-0028）；`tests/asset-compiler.test.ts` 92 项；构建期工具证据（等级 1），未做二进制解码/压缩/图集/转码
- [x] **远程资源包（remote-assets）**：manifest + 校验和 + 原子替换 + 断点续传——`@ventogame/remote-assets`（纯 TS SHA-256、`RemoteAssetClient implements RemoteAssetService`、注入 `PackStorage`/`PackTransport`、`MemoryPackStorage`/`HttpPackTransport`、分段 Range 续传、暂存→校验→原子替换、版本不匹配回退本地、`PACK_STORAGE_BUDGET_EXCEEDED`，ADR-0028）；`tests/remote-assets-*.test.ts` 99 项（fake 等级 1）；`tools/spikes/remote-assets-http/` 本机真实 Bun HTTP + 临时文件系统 49/49（等级 2 仅本机本地，不是远程 CDN/真机）；浏览器/小游戏持久化存储适配器待后续
- [ ] ~~**平台服务实现（Web / Headless）**：account / update / compliance / analytics 骨架~~ → **按 ADR-0013 推迟到 P4/P5**（P0–P3 仅接口/Capability/错误码；见 ADR-0028 §3，不与 AGENTS 红线 23 冲突）
- [ ] Studio：Preview / Inspector / Console / Profiler / 内存监控（**后置，只做 Project API 的 UI 封装**）
- [ ] 场景热更新

验收：

- [ ] **反复切换场景，资源可释放，无持续性内存增长**（实测数据）——等级 1 集成测试已完成 30 轮：每轮内存（适配器上报 measured + manifest 估算）稳定在 80 B/67 B、最大 live 纹理 2、结束后 live GPU/常驻/句柄/泄漏均 0，fake GL 创建 16/删除 16；**真机/真实驱动内存实测尚未完成**，不将测试值当作真机验收
- [x] 未释放句柄清单为空——`tests/p2-asset-acceptance.test.ts` 场景切换、取消、上传失败与回滚后 `getUnreleasedHandles()===[]`、`getGpuLeaks()===[]`、GPU live 0（fake GL/fake transport，等级 1）
- [x] 远程资源包：校验失败可回滚，不产生半成品状态——fake 集成（旧包保留/`.incoming` 清理/无新包半成品/预算不变）与本机真实 HTTP+文件系统 spike（篡改→`PACK_CHECKSUM_MISMATCH`→旧 v1 保留→修复后 v2 原子替换；原子替换失败回滚，49/49）均通过；远程 CDN/真机未验证

### P3 — 动态环境系统 🟡（核心与验收级真实双后端 Demo 完成，实例化粒子/真实音频/真机未验证）

实现：

- [x] Time / Weather / Lighting——`@ventogame/environment` 预设规范化与确定性派生（白天/夜晚/晴/雨/雪/雾、太阳方向、环境光/太阳光/雾色、湿滑/积雪/风；`season`/`day` 仅存储透传）；`EnvironmentTimeline` 整数分钟推进 + daily/once 天气/光照/氛围事件（确定性无 wall clock/timers、单 tick 上限原子拒绝）；`tests/environment-*.test.ts`（核心 90 + timeline 25，纯核心等级 1，ADR-0030）
- [x] Environment Controller（全局环境参数块 + 插值与状态转换）——96 字节/24 floats 统一 `EnvironmentUniforms`（WGSL struct 与 std140 对齐一致，小端编码）、`setPreset/setTime/setWeather/setLighting/setAtmosphere`、smoothstep 过渡/环形时间/风/太阳方向、`update` 空闲零工作、`uniformVersion` 驱动按变化上传、订阅异常隔离；`EnvironmentAudioPlan` 6 层纯数据计划（ADR-0030）
- [x] Sky Shader / Particle（雨雪雾）/ Material 参数动态更新——`assets/shaders/environment-sky.wgsl` + `environment-weather.wgsl`（构建期 naga 31.0.1 GLSL ES 3.00 + meta）；`@ventogame/environment-renderer`：`EnvironmentUniformBuffer` 共享 UBO 只在 `uniformVersion` 变化时上传一次、`EnvironmentSkyRenderer`/`EnvironmentWeatherRenderer`/`EnvironmentSurfaceRenderer`（独立串行 Pass：Sky clear → Surface alpha → Weather alpha）；Demo 同一程序化地图表面 shader 消费同一 96B UBO（`examples/environment-demo/shaders/environment-surface.wgsl`）；测试 fake GL/fake WebGPU + 真实 naga 编译（renderer 52 项）与真实 Chrome 双后端 Demo 36/36（ADR-0030）；**当前雨/雪/雾为 L0 全屏程序化覆盖层，不是 GPU 实例化粒子系统**
- [x] 环境驱动的音频——`@ventogame/environment-audio` 的 `EnvironmentAudioDirector`：基于 `platform` 的 `AudioPlatform`/`AudioStreamPlayer` 接口，按 `uniformVersion` 缓存同步（版本未变零播放器调用）、懒创建层播放器、音量变化才 `setVolume`、增益归零 `stop` 复用、`dispose` 取消订阅并释放、能力缺失 `CAPABILITY_UNAVAILABLE`、层内错误隔离、`player.lastError` 记录；`tests/environment-audio-director/boundary` 39 项（fake AudioPlatform 等级 1，ADR-0030）；**未接入真实音频资源/播放，未做浏览器/真机发声与 autoplay 验证**

验收：

- [x] 同一张地图动态展示白天、夜晚、晴天、雨天、雾天——真实 headless Chrome 159.0.8154.59 / Apple Metal 3（等级 2 仅本机，非微信/手机真机）：`tools/spikes/environment-demo/run.ts` 36/36 checks，同一程序化地图 320×180 五预设 `day-clear`/`night-clear`/`rain`/`fog`/`snow` 双后端像素 hash（`2c230211b246e7dd` / `b41ecbe57118bd0b` / `9fbc49542e7fe855` / `ac1826c11c0c77ca` / `3d6d9aa2f68791e4`）、10/10 预设对全画面差异（`mismatchPixels=57600`、`maxChannelDelta≥104`）；过渡 `day-clear→night-clear` 4 步中间帧与最终收敛、可见 canvas/离屏截图 PNG 与读回 0 差异
- [x] 环境变化不每帧无条件遍历所有物体（Profiler 验证）——Demo 埋点实测（等级 2 本机 headless）：地图为单全屏程序化 Pass（`sceneObjectIterations=0`、`materialObjectUpdates=0`、固定每帧 3 draw）；空闲 120 帧 `uniformVersion`/上传计数不变（`idleUploadsDuringIdle=0`）；过渡 4 步版本增量 4 = 两后端 UBO 上传增量 4（共享 UBO 每版本只上传一次）；`environmentUpdateMs` 平均 0.002ms/最大 0.1ms（仅 JS 计时，非性能基线）；**未实测真实场景数百物体遍历/真机 GPU**
- [x] 环境参数在 WebGPU（UBO）与 WebGL2（uniform block）两侧行为一致——fake 层 96 字节上传逐字节一致 + 真实 Chrome 真实 WebGPU/WebGL2 五预设全部 `mismatchPixels:0`/`maxChannelDelta:0`（tolerance 0），过渡每步跨后端 0 差异；真实驱动坐标约定见 ADR-0030（规范 WGSL `clip.y=-1` 顶部 + demo 构建期 WebGPU 顶点 y 变体），未验证真机/微信 WebGL2/WebGPU

### P4 — 武侠 RPG Demo 🟡（业务/商业化/渲染模块完成 Headless 与真实浏览器双后端视觉验收；真机广告/服务端奖励校验待做）

实现：

- [x] TileMap / Isometric——`@ventogame/rpg` 地图：正交/等距投影、A* 4/8 向禁穿角确定性寻路、`PathWalker` 固定步进移动；`@ventogame/renderer-tilemap`：正交/等距 tile 精灵（与 rpg 投影公式对照一致）、图集 UV/像素→UV、层与深度排序（确定性 tie-break）、确定性动画帧选择、AABB 保守视锥裁剪、统计、`buildTileMapSprites/submitTileMapSprites/drawTileMap/TileMapRenderer`；50 项测试（纯逻辑/Null 设备等级 1，ADR-0034）；**真实浏览器等距瓦片双后端验证（`tools/spikes/rpg-demo` 41/41，等级 2 本机，非真机/微信）**
- [x] **文本渲染模块**（字体子集化 / glyph atlas / 排版 / 打字机）——`@ventogame/text`：内置 5×7 ASCII 点阵字体（32–126）、`createFontSubset`/`buildGlyphAtlas`（RGBA8 bottom-up/UV 方向匹配 ADR-0026）、`uploadFontAtlas`/`FontAtlasTexture` 显式 dispose 与失败清理、`measureText`/`layoutText`（换行/对齐/缩放/字距/行高/制表符）、Unicode 码点 `Typewriter`、`buildTextSprites`/`addTextToBatch` 复用 SpriteBatch；76 项测试（fake GL/WebGPU/Null 等级 1，ADR-0034）；**真实浏览器字形方向/像素验证（`tools/spikes/rpg-demo` 6 阶段双后端 0 差异、字模逐像素对照 0 误差，等级 2 本机）；不支持中文/复杂 shaping/富文本/字体文件加载**
- [x] 角色动画 / NPC / 对话 / 任务 / 寻路——`SpriteAnimation`（`@ventogame/renderer-2d`）：数据驱动 clip/帧 uvRect/时长/事件/循环/loopStart/速率，完全 `update(deltaMs)` 手动确定性推进、大 delta 周期数学、事件顺序/每轮触发、非循环停末帧、`toSprite` 不修改输入；30 项测试 + Null SpriteBatch 集成（renderer-2d 共 70 项，ADR-0032）；RPG 业务：对话图/条件/效果安全解释器/打字机/选项、任务目标事件与奖励幂等、NPC/交互/寻路（ADR-0032）；无骨骼/混合/反向播放
- [x] 回合制战斗（独立状态机）——`CombatEngine`（`@ventogame/rpg`）：不依赖主循环、速度降序+id 升序回合、攻击/技能/道具/防御/逃跑、确定性伤害/治疗/暴击（注入 mulberry32）、MP/冷却/防御处理、确定性敌方 AI、胜负/逃跑、奖励只发一次、非法行动不部分修改、快照恢复；`tests/rpg-combat.test.ts`（纯逻辑等级 1，ADR-0032）
- [x] 背包 / 存档——背包容量/堆叠/装备槽/替换回包/消耗品/属性派生（`inventory.ts`/`character.ts`/`skill.ts`）；`RPG_SAVE_VERSION=1` 稳定 JSON 序列化、严格校验版本/类型/范围/引用、损坏拒绝不改当前状态、`SaveStorage` + `MemorySaveStorage`（ADR-0032）
- [x] RPG Framework（业务层，不进 Core）——`@ventogame/rpg`（仅依赖 core、纯确定性数据驱动、可 JSON 序列化）；`RpgGame` 门面完整闭环、事件日志、原子结算、克隆访问器；`examples/rpg-headless`（`--json` 两次 30517 bytes 字节一致，存档 815 bytes；`tests/rpg-*.test.ts` 168 项，ADR-0032）；**仅 Headless，未接真实资源/UI/平台存储**
- [x] **商业化能力首次落地**（[ADR-0013](adr/0013-commercialization-interface-only.md)）：`@ventogame/channel-wechat` 注入式 SDK 边界（不访问全局 `wx`）：激励视频全局单例缓存/持久 onClose+onError 分发/`load()` 重试/`isEnded` 保守判奖/client-only 与 server-required token/`serverVerifiedReward` 恒 unavailable；插屏 2001/2002/2003/1004 等错误映射；横幅新实例/onResize/hide+destroy；preload/确认控制反转/`dispose`；`@ventogame/channel-mock` 四态脚本化、preload、横幅、确定性 history；两者运行同一组 `@ventogame/channel-contract` `runAdsContractSuite`（144 项聚焦测试通过，ADR-0033）；**WeChat 为伪造 SDK 等级 1，未在开发者工具/真机/真实广告位验证，错误码来自本地镜像（2026-12-15 快照，需回官方复核）**
- [x] **主循环接入商业化钩子**：`Engine` 幂等 `enterAdState/exitAdState`（广告期间 fixed/frame/render 挂起、取消帧请求、输入屏蔽、静音状态+钩子、onHide/onShow 与广告叠加、退出仅回可玩状态恢复、`adStateChanged` 事件；onHide/onShow/pause/stop/created 组合覆盖）、`gameplayStart/Stop` 上报点（幂等不重复/异常隔离）、显式 `reportLoadingStart/Stop`、`notifyHappyTime`、注入式 `inputShield/audioMute/gameplayState` 结构接口（不 import platform-services）；`InputState.suspend/resume` 清空陈旧输入；`RewardGuard`（纯 core、注入时钟、UTC 会话/日/最小间隔频控、时钟回拨拒绝、幂等 token、`server-verification-required` 拒绝 client-only/server-required 仅 server-verified+receipt 可发、重复不双发）；`tests/engine-commercial/reward-guard/input-suspend` 55 项 + 既有回归（ADR-0033）；**引擎只维护静音状态并调用钩子，平台无全局静音 API/真实音频管理器与真机未验证**
- [x] 广告点位数据化声明（`services/ads.json`）——`specs/ads.schema.json`（版本 1、placement 类型/trigger/reward 策略/frequencyCap、additionalProperties false、生成 `VentoAds` 等 TS 类型 `check:schema-types` 通过）；`@ventogame/agent-sdk` `parseAdsConfig/validateAdsConfig` 强制跨字段规则（rewarded 必须有 reward、非 rewarded 禁 reward、重复 id、版本）、项目布局/校验把 `services/ads.json` 接入真实 Schema（其余 services 文件仍条件跳过）；`tests/ads-schema.test.ts` 21 项；`ad-placement-refs` 业务脚本引用扫描仍未实现（ADR-0033）

验收：

- [x] 完整闭环：探索 → 对话 → 战斗 → 奖励 → 存档——`examples/rpg-headless` 实际运行退出码 0：寻路探索→对话（打字机/分支/接任务）→多轮战斗→奖励/任务/装备→存档 815 bytes→读档一致→读档后继续任务/移动/领奖；`--json` 两次字节一致；`tests/rpg-headless-acceptance.test.ts` + `tests/rpg-*.test.ts` 168 项通过（Headless 等级 1，ADR-0032）
- [x] **Headless 模式下可跑完整流程回归测试**——`bun run examples/rpg-headless/main.ts --json` 与 `tests/rpg-headless-acceptance.test.ts` 覆盖完整闭环 + 读档后继续；`tests/rpg-game.test.ts` 等随机序列/存档往返/错误不部分修改；等级 1，非真实渲染/输入/音频/平台
- [x] 广告点位全部来自 `services/ads.json` 声明；广告期间主循环正确挂起与恢复——`examples/commercial-headless` 真实读取并由 agent-sdk Schema 校验 `services/ads.json`（4 点位），四态按 `outcome` 穷尽处理；真实 Engine AdState 实测 `framesDuringAd=0/fixedStepsDuringAd=0/renderCallsDuringAd=0/pendingFrameRequestsWhileAd=0`，退出后恢复；重复 enter/exit 幂等；`gameplayStateCalls` 精确序列；`tests/p4-commercial-acceptance.test.ts` 22 项/650 断言通过（等级 1：Mock 渠道 + 假帧调度 + 虚拟时钟 + fake 钩子，非真机/真实广告 SDK；ADR-0033）
- [x] `mock` 渠道四种 outcome 均可脚本化触发，且与真实渠道通过同一组契约测试——`channel-mock` 四态 FIFO 脚本（viewed/dismissed/not_shown/error）+ confirm/preload/banner/history；`channel-wechat` fake SDK 驱动四态/确认/preload/banner；两者均通过 `@ventogame/channel-contract` `runAdsContractSuite`（含通用不变量与正反例自检；聚焦 144 项通过）；**WeChat 为伪造 SDK 证据等级 1，真机/真实流量主广告位未验证；其他渠道 P5**

### P5 — 跨平台与 WASM 🟡（微信适配器/打包器/可选 WASM 等级 1 已落地；真机与完整打包未完成）

实现：

- [ ] Android WebView 容器（Kotlin）—— **WebGPU 优先 / WebGL2 降级，与 Web 同构**（[ADR-0011](adr/0011-android-native-render-escalation.md)：这是 Android 当前唯一排期路线）——**骨架已落地、未编译/未真机**：`@ventogame/platform-android-webview` 注入式 `bridge/page` 边界（上屏 Canvas 缓存、WebGPU 优先/WebGL2 按 preferred 不自动降级/同 Canvas 互斥、屏幕安全区、帧/生命周期（含 onBack）/存储/文件/网络/输入/音频、能力如实、幂等 dispose）86 项 fake/静态测试；`platforms/android-webview/` Kotlin 容器骨架（`MainActivity`/`VentoBridge` 13 个 `@JavascriptInterface` 方法/安全 WebView 设置/Manifest/Gradle 声明/占位 `index.html`）**等级 0：本机无 gradle/ANDROID_HOME，未编译未生成 APK 未真机**（ADR-0036）；页面胶水层未实现；`android-webview` 组合在构建矩阵中仍显式未支持
- [x] 微信小游戏 Platform Adapter（**第一阶段默认 WebGL2，WebGPU 为实验开关**）——`@ventogame/platform-wechat`：注入式 `WeChatRuntime` 边界（不访问全局 `wx`/DOM/Node）、上屏 Canvas 唯一缓存、WebGL2 默认 `getContext('webgl2')`/WebGPU 实验开关（默认关闭，开启时 `probeGPU` + `getContext('webgpu')` raw，不创建/不 configure 设备、不自动降级、同 Canvas kind 互斥）、屏幕信息/safeArea 内边距、帧/生命周期/存储/FS/网络/输入/音频/分包能力如实、错误映射/显式 dispose；`tests/platform-wechat*.test.ts` 65 项（fake runtime 等级 1，ADR-0035）；**真实微信胶水层/真机验证未做**（`docs/platform/wechat-minigame.md` 已记录适配器状态与待复核项）
- [ ] 抖音小游戏 Platform Adapter（**先完成官方文档核验**）——**未实现**；`docs/platform/douyin-minigame.md` 仍为部分核验（WebGPU/WASM/分包/插屏等未知）
- [ ] **渠道实现（按项目实际声明的 `targets` 逐个实现，不做未声明的渠道）**：
      - `wechat`（广告 / 登录 / 更新 / 合规 / 开放数据域 / 远程资源）——广告：`@ventogame/channel-wechat` 注入式 SDK 边界（fake SDK 等级 1，ADR-0033）；登录/更新/合规/开放数据域/远程资源尚未实现，项目 `services` 声明缺服务时 packager 报 `CAPABILITY_UNAVAILABLE`
      - `none` / `adsense` / `poki` / `crazygames` / `gamedistribution` / `yandex` / 国内聚合 —— **选做，按需**（暂未实现；构建矩阵显式拒绝并列出可用组合）
      - `admob-webview`（Ad Placement API + GMA SDK 注册 WebView）——未实现（依赖 Android 容器）
      - 含按渠道生成构建变体（CrazyGames 压缩构建 + sitelock、AdSense 同 document、门户 SDK script 注入）——未实现
- [x] WASM 可选模块（Rust，手写 C ABI）——`@ventogame/wasm-path`（`packages/wasm/path`，`vento-wasm-path`）：手写 C ABI 的 4/8 向 A*（禁穿角、整数代价、确定性 tie-break、单查询+批量、显式长度/状态码、无 Global 导出）、TS 回退 `TsPathfinder`/`findPathTs`/`findPathsTs`、`WasmPathfinder`/`createPathfinder`（ABI 校验/缓冲池/批量分块/失败回退）、`tools/build-wasm.ts` 构建（path.wasm 23.94 KB/.br 8.67 KB）、`tools/bench-wasm-path.ts`、23 项测试（与 rpg `findPath` 逐格一致、Dijkstra 最短性、ABI/非法输入/分块）；宿主机基准 WASM 仅 1.07x–1.37x **低于 §03 §6 的 ≥2x 启用门槛，未在业务/核心启用，默认 TS 回退**（ADR-0035）；**目标平台 Web/微信真机基准未做**
- [x] 平台资源加载与分包（从 `bundles/` 生成 `game.json`）——`@ventogame/packager` + `vento build`：`bundles/*.bundle.json` 的 `bundled/subpackage/remote` 分类、target `subpackages` 校验、preloadWith 引用/环/独立分包校验、`name=<id>`/`root=subpackages/<id>/` 确定性生成微信 `game.json`（仅已核实字段 `deviceOrientation`/`subpackages`）、`build-manifest.json`、`remote-bundles.json`、按声明 `estimatedBytes` 估算与微信主包 4MB/整包 30MB/独立分包 4MB 预算门禁（普通分包不限；非实际文件测量；来源本地镜像 2026-12-15 快照，待官方复核）；目标/渠道矩阵 `browser+none`、`wechat+wechat`（仅 ads）已实现，其余显式拒绝并列可用组合；项目 Schema 新增 `targets` 与朝向字段并重新生成类型（移除 CLI shim）；`tests/packager-*.test.ts`/`cli-build.test.ts` 90 项（纯函数/临时项目 CLI 等级 1，ADR-0035）；**不打包真实资源二进制/不生成 game.js/非完整可运行包**
- [ ] 真机性能优化

验收：

- [ ] 同一项目构建并运行于 Web / Android / 微信小游戏——**未完成**：当前 `vento build` 仅生成配置/清单，Android/真实微信运行未验证
- [ ] 抖音小游戏兼容性验证（真机）——**未完成**（文档待核验、适配器未实现）
- [ ] WASM 模块有性能证据（TS vs WASM 实测对比）——**仅宿主机基准**：path 1.07x–1.37x（低于 ≥2x 门槛，未启用）；math 复跑 1000 点 5.53x、10k–1M 0.73x–0.84x；**缺少 Web/微信真机目标平台证据，不构成本验收完成**
- [ ] 真机清单（[wechat-minigame.md](platform/wechat-minigame.md) §12）全部通过
- [ ] **Android WebView 路径的 P95/P99 帧时间基线已实测**（作为将来是否重新评估原生路线的唯一依据）
- [ ] 项目声明的每个 `targets` 组合都能构建并跑通（**未声明的不做**）——配置/清单级目标解析、矩阵校验与预算门禁已可用（`browser+none`/`wechat+wechat`）；**可运行包构建与真机跑通未完成**

### 不排期 — Android 原生渲染后端

**这不是路线图上的计划项，不占用任何里程碑。** 见 [ADR-0011](adr/0011-android-native-render-escalation.md)：

- 现状：Android 第一阶段（也是当前唯一排期路线）是 **WebView**，与 Web 端渲染与广告都同构。
- 只有触发条件**全部满足**时才**重新评估是否启动**，且需要单独做一次决策：WebView 路径实测帧时间不达标 + 已排除引擎侧与 WebView 配置因素 + 接受原生工具链维护成本。
- **现在唯一要做的动作不是"做"，而是"不写错"**：Renderer API 保持命令式、可序列化、无回调，命令流中的资源与 RenderTarget 用句柄 / ID 引用；RenderGraph 的 Pass 编排是 JS 控制逻辑，不进入序列化产物（ADR-0015）。这样将来真要走原生路线不用整体重写。
- **Skia 不作为引擎渲染后端**（ADR-0011 已论证否定）。

### P6 — 3D Runtime 🟡（基础数学/Mesh/材质/最小 glTF/深度管线等级 1 已落地；阴影/蒙皮/动画/2D+3D 混合与真实双后端验证未完成）

实现：

- [x] 3D 基础垂直切片（`@ventogame/renderer-3d`，ADR-0037）：3D 数学（Vec3/Quat/Mat4 列主序/TRS/lookAt/透视投影 WebGPU NDC z∈[0,1]/法线矩阵）、`PerspectiveCamera3D`、`MeshData`/内置 box/plane/quad/法线计算/交错顶点布局（stride 32 B）、`uploadMesh`（显式销毁/失败清理）、`MeshLitMaterial`/方向光+环境光、`mesh-lit.wgsl`（构建期 naga 生成 GLSL/meta；SceneGlobals 128 B/ObjectUniforms 160 B 显式小端布局）、`MeshLitRenderer`（depth 管线、UBO 池、`render` 校验/统计/幂等 dispose、不按后端名分支）、最小 glTF 2.0/GLB 网格加载器（GLB/内嵌 base64/注入 buffer、accessor/bufferView 校验、节点 TRS/matrix、TRIANGLES、材质 baseColorFactor、显式拒绝纹理/蒙皮/动画/扩展/外部 URI）、`examples/mesh3d-null`（Null 一帧统计，释放后 0 资源）；`tests/renderer-3d-*.test.ts`/`gltf-loader.test.ts` 70 项（fake GL/WebGPU + Null，等级 1）；**未真实浏览器/双后端深度朝向/像素验证**（NDC 约定与 GLSL z 映射见 ADR-0037）
- [ ] 纹理/PBR/高光/阴影
- [ ] 骨骼动画/蒙皮/morph
- [ ] 2D+3D 混合场景与透明/排序
- [ ] L2 Compute 剔除/GPU 蒙皮/GPU 粒子 + CPU 降级路径
- [ ] 将 3D 场景与 3D 人物加入武侠 Demo（P6 验收）

验收：

- [ ] 可在武侠 Demo 中加入 3D 场景与 3D 人物——**未完成**（仅基础渲染模块与 Null 示例，未接入 rpg-demo，未真实双后端验证）

> L2 特性（Compute 剔除 / GPU 蒙皮 / GPU 粒子）在 P6 引入，必须同时提供 CPU 降级路径。

### P7 — Studio 扩展 ⬜

实现：场景编辑 / 地图编辑 / 动画编辑 / 资源管理 / 材质编辑 / 剧情编辑 / 构建发布。

> **约束：每个 Studio 能力必须先有对应的 Project API 与 CLI 命令，再做 UI。**

---

## 当前阻塞项

| 项 | 说明 |
|---|---|
| 打包器选型 | 待 P1 spike 验证 Bun bundler 对小游戏产物的适配 |
| 抖音小游戏能力 | 待核验官方文档（[douyin-minigame.md](platform/douyin-minigame.md)）；**WebGPU 支持情况未知** |
| 微信 iOS 高性能+ 模式 | 需 MP 后台开通（影响 iOS 侧 WebGL2 覆盖率；iOS 无 WebGPU） |
| Android WebView WebGPU | 需真机实测可用率与最低版本 |
| 最低支持基线 | 各浏览器 / WebView 最低版本待实测确定 |
| 微信小游戏广告/服务限制 | 完整限制（次数、层级、尺寸、错误码表）待逐项核验（本地镜像已有原始文档，见 `docs/vendor/wechat-minigame/`） |
| naga GLSL ES 3.00 覆盖边界 | 最小链已跑通（`tests/fixtures/shaders/valid/basic.wgsl`）；仍需跑引擎用到的完整着色器集合与双后端 golden image |
| **AdSense H5 Games Ads 准入** | **申请制**，需已获批 AdSense 账号；不保证通过。Web 端自有站点变现的前置条件 |
| **各 Web 门户审核规范** | 逐渠道核验后写入 `docs/platform/`；门户会因广告位/加载体积/输入/SDK 调用不规范直接拒审 |
| **国内聚合 H5 SDK 资质** | U8SDK / Miracle / qttGame / Adgo 等均为第三方，资质、结算、合规需逐一审查 |
| Ad Placement API 细节 | 官方文档自身存在参数名不一致（`preloadAdBreaks` vs `preloadAds`）；完整 `type` 取值需复核 |

## 已完成

- [x] **P0 收口（2026-12-15）**：MCP 明确移出第一阶段（CLI 闭环取代）；`bun test` 386 passed / 0 failed、`tsc --noEmit` 全绿、`check:schema-types` 通过；工作区干净且已推送 `origin/main`。
- [x] **P1 切片 A — 渲染基础层**（2026-12-15）：`packages/graphics`（统一 Renderer API、Capability / Feature Level、RenderTarget + 显存估算、RenderGraph 排序 + 降级事件、Null 后端）；`bun test` 418 passed / 0 failed（当次新增 32 项）、typecheck 全绿。
- [x] **P1 切片 B — L0 绑定与 Transient 池**（2026-12-15）：子智能体并行实现 BindGroup / Layout、`writeBuffer`、viewport / scissor、Null 实现；独立 `TransientTargetPool`；新增 33 项模块测试 + 9 项独立验收测试（含静态边界守卫）；`bun test` 460 passed / 0 failed。漂移审查提出 RenderGraph 序列化边界冲突，已定案 [ADR-0015](adr/0015-rendergraph-serialization-boundary.md)；其余 P1 审查项进入下一组切片。
- [x] **P1 切片 C — L0 命令流 / 单项 Capability 降级 / Null 状态机**（2026-12-15）：子智能体 `device-command` + `graph-capability` 实现 `PassDesc.targets` → `RenderTargetId`、设备 `events`、进程内全局唯一 id、Null 状态机收紧；RenderGraph `requires` 单项能力降级、fallback 严格变弱校验、`missingCapabilities` 事件、clear 透传、默认事件总线。
- [x] **P1 切片 D — 最小着色器构建链**（2026-12-15）：子智能体 `shader-toolchain` 落地 `tools/shader-compiler`（Rust + naga 31.0.1，构建期）、`tools/build-shaders.ts`、WGSL linter、最小 fixtures + 15 项测试；naga 已登记 AGENTS §7。最终 `bun test` 499 passed / 0 failed、`cargo test --workspace` 12 passed。
- [x] **P1 切片 C/D 第二轮独立验收**（2026-12-15）：`verify-round2` 新增 12 项独立验收测试（partial L1 不降级、默认 `device.events`、clear 透传、全局 id / 跨设备拒绝、Null 状态机、shader build + git 生成物守卫）；最终 `bun test` 511 passed / 0 failed（31 文件）。第二轮漂移复审无 P0，列出 WebGL2 前置项并进入下一组设计切片。
- [x] **P1 切片 E — WebGL2 前置 API / 帧生命周期**（2026-12-15）：子智能体 `api-preflight` + `frame-lifecycle` 落地 ADR-0016（阶段化 Shader + binding meta）、顶点输入布局 / step mode、`writeTexture`、`RenderTarget.destroyed`、ADR-0017 帧状态机 / `abortFrame` / `framesAborted` / RenderGraph 异常路径；子智能体 `webgl2-browser-spike` 新增 `tools/spikes/webgl2-smoke/`，实测 headless Chrome WebGL2 + naga 生成 GLSL 编译链接 + clear/readPixels 通过。`bun test` 543 passed / 0 failed。
- [x] **P1 切片 F — WebGL2 API 收口 / RenderTarget 纹理出口**（2026-12-15）：子智能体 `preflight-hardening` 落地 ADR-0018 `colorTexture`（目标自有纹理句柄、BindGroup/writeTexture 可绑定、resize 稳定、destroy 失效、禁止单句柄 destroy）、着色器两阶段语言一致 / WGSL entryPoint / GLSL binding meta / compute 能力门控、顶点 4 字节对齐与 limits、Null draw 边界校验、静态边界守卫扩展；子智能体 `spike-hardening` 完成浏览器 spike `--json` 纯 JSON、信号与早期失败清理。`bun test` 578 passed / 0 failed。
- [x] **P1 切片 F 第四轮独立验收 / 漂移复审**（2026-12-15）：`verify-round4` 新增 26 项独立验收测试（目标颜色纹理所有权 / BindGroup / resize / destroy、着色器契约、顶点 limits、draw 边界、静态边界、spike JSON / 清理），全量 `bun test` 604 passed / 0 failed（43 文件）；`drift-audit-4` 确认上一轮 P0/P1 全部闭环、无新 P0，并列出 WebGL2 开工前的 G0/G1 前置与资源生命周期硬化项（已写入上方 P1 清单）。
- [x] **P1 切片 G0/G1 — WebGL2 context 边界与 naga meta loader**（2026-12-16）：`webgl2-context` 落地 DOM-free `WebGL2Context` / GL 常量 / `probeWebGL2Capabilities/Limits` / fake GL（22 项测试，含本机 headless Chrome 159 探针验证：caps L1、maxVertexBufferArrayStride=255）；`naga-meta-loader` 落地 `api/shader-meta.ts`（13 项测试，真实生成 meta + 合成归一化边界）。`bun test` 639 passed / 0 failed（45 文件）。
- [x] **G0/G1 第五轮独立验收 / 漂移复审**（2026-12-16）：`verify-round5` 新增 16 项验收测试（真实生成 meta → loader → Null pipeline、probe/limits 边界、stride 255 / 不查询 MAX_VERTEX_ATTRIB_STRIDE、错误队列不污染、文档残留检查）；`drift-audit-5` 无 P0，平台事实核对正确，但列出 G2 开工前 P1：caps 探测与设备实现能力求交、纹理单元/UBO 绑定点 limits 与策略、firstInstance/baseVertex、loader depth/storage kind；已写入上方 P1 清单。`bun test` 655 passed / 0 failed（46 文件）。
- [x] **P1 切片 G2a — WebGL2 契约冻结与可复现平台证据**（2026-12-16）：`g2a-contract` 落地 `intersectGraphicsCapabilities` / `WEBGL2_L0_IMPLEMENTED_CAPABILITIES` / `resolveWebGL2DeviceCapabilities`，补齐纹理单元、UBO bindings/block size/alignment、anisotropy 等 limits 与 context 方法，loader 支持 naga 四类纹理 kind；`webgl2-spike-probe` 将 limits / caps / stride 证据固化进 headless Chrome JSON（发现并记录 stride=255 对 FLOAT 返回 INVALID_OPERATION）。`bun test` 676 passed / 0 failed（47 文件）。
- [x] **G2a 第六轮独立验收 / 漂移复审**（2026-12-16）：`verify-round6` 新增 19 项验收测试（GL 常量与真实浏览器逐项对照、caps 求交、limits/probe、anisotropy、loader 四类 kind、spike limits/stride 证据与文档）；全量 `bun test` 695 passed / 0 failed（48 文件）。`drift-audit-6` 无 P0，列出 6 项 G2b 前置 P1（BindingPlan 语义、shader kind 设备门控、baseVertex/firstInstance 内置变量语义、context loss 设备规则、anisotropy implemented profile、writeTexture row length/alignment），已写入上方下一组切片。
- [x] **P1 切片 G2b — WebGL2 资源与管线（含 drift-audit-6 六项前置）**（2026-12-16）：`api/validation.ts` 收敛 Null 与 WebGL2 共用的描述校验；`webgl2/binding-plan.ts` 落实 BindingPlan / 纹理 kind 设备门控 / UBO 范围对齐，`resolveWebGL2DeviceLimits` 把 anisotropy 纳入 implemented profile，`resolveTextureWriteLayout` 统一 `bytesPerRow` / `UNPACK_ROW_LENGTH` 语义，07 §13 补内置变量语义与 context loss 终态规则；`webgl2/device.ts` + `webgl2/render-target.ts` + `webgl2/formats.ts` 实现 `WebGL2GraphicsDevice`（资源 / 管线 / BindGroup / FBO RenderTarget / colorTexture / resize 失败回滚 / destroy / context loss 终态；帧接口如实报 `CAPABILITY_UNAVAILABLE` 留给 G2c/G2d）；fake GL 单测 38 项（含失败清理无 GL 对象泄漏）。全量 `bun test` 750 passed / 0 failed（50 文件）。
- [x] **P1 切片 G2c — WebGL2 draw / 帧状态机 / RenderGraph 校验 / Engine 渲染回调**（2026-12-16）：`webgl2/pass-encoder.ts`、`webgl2/device.ts`、`webgl2/formats.ts`、`api/validation.ts`、`api/render-graph.ts`、`packages/engine/src/engine.ts`；[ADR-0019](adr/0019-renderer-l0-draw-contract.md)；`tests/webgl2-draw.test.ts` 30 项 + `tests/verification-round7-g2c.test.ts` 30 项 + `tests/engine-render.test.ts` 6 项；全量 `bun test` 832 passed / 0 failed（54 文件）。
- [x] **P1 切片 G2d + G3 最小切片 — 像素回读 / 截图 / context 事件 / Browser Platform Adapter / 真实浏览器像素 / TransientTargetPool 集成**（2026-12-16）：[ADR-0020](adr/0020-l0-pixel-readback-and-screenshot.md)（`readPixels` / `encodePngRgba8` / `captureScreenshot` / `GRAPHICS_CONTEXT_LOST` / present-abort 语义）、[ADR-0021](adr/0021-rendergraph-transient-targets.md)（`TransientTargetSpec` / `transientPool` / 自动生命周期）、`packages/platform/src/browser.ts` + `types.ts` `GraphicsPlatform`、`tools/spikes/webgl2-pixels/`（真实 headless Chrome 像素验证 11/11，Metal 与 SwiftShader 一致）；修复真实 naga meta 跨阶段共享 UBO（`PlannedUniformBlock.glslNames`，`tests/webgl2-shared-ubo.test.ts` 4 项）。新增测试：readPixels 16、screenshot 11、transient 22、browser platform 36、pixel spike static 14、shared UBO 4；全量 `bun test` 935 passed / 0 failed（60 文件），`bun run typecheck` 通过。
- [x] **P1 切片 — 2D 渲染基础 / 基础输入 / 微信 bundler spike**（2026-12-16）：[ADR-0022](adr/0022-2d-camera-and-sprite-batch.md)（`OrthographicCamera2D` + `SpriteBatch` + `assets/shaders/sprite-batch.wgsl` + `tools/build-engine-shaders.ts` + `examples/sprite-batch-null`）、[ADR-0023](adr/0023-input-platform-and-state.md)（Platform `InputPlatform` + Browser/Headless 输入 + `@ventogame/input` `InputState`）、`tools/spikes/wechat-bundle/`（Bun CJS 打包 + 模拟微信沙箱，23/23 检查，等级 1 非真机）。新增测试：camera 9、sprite-batch 21、platform/input 101、wechat spike 26；全量 `bun test` 1044 passed / 0 failed（65 文件），`bun run typecheck` 通过。
- [x] **P1 切片 — WebGPU 上下文边界/探测（G4a）+ PC Web 2D Demo 真实浏览器端到端验证 + WebGL2/相机缺陷修复**（2026-12-16）：[ADR-0024](adr/0024-webgpu-context-boundary-and-probe.md)（`packages/graphics/src/webgpu/`：DOM-free `WebGPUDeviceLike` / opaque 句柄、`probeWebGPUPlatformCapabilities/Limits`、`resolveWebGPUDeviceCapabilities/Limits`、`WEBGPU_L0_IMPLEMENTED_CAPABILITIES/LIMITS_PROFILE`、fake WebGPU 夹具、`tests/webgpu-probe.test.ts` 32 项；仅 fake 等级 1）；`examples/web-2d-demo/` + `tools/spikes/web-2d-demo/`（BrowserPlatform → WebGL2 → 生成 sprite 着色器 → Camera/SpriteBatch/RenderGraph → Engine/EngineRenderer → InputState（真实 CDP 输入）→ readPixels/PNG；headless Chrome 159 / ANGLE Metal **27/27、退出码 0**，等级 2，非手机真机）。真实浏览器初测发现并修复：WebGL2 buffer 跨 target 绑定（`0x502`；`glBuffers` 按目标副本 + `tests/webgl2-buffer-targets.test.ts` 6 项）与 `OrthographicCamera2D` 投影 Y 符号（ADR-0022 更正 + camera 测试更新）。全量 `bun test` 1102 passed / 0 failed（68 文件），`bun run typecheck` 通过。
- [x] **P1 切片 — WebGPU 资源/管线层（G4b-1）+ 音频平台接口 + golden image 纯模块**（2026-12-16）：`packages/graphics/src/webgpu/{context,constants,formats,resources}.ts`（`WebGPUResources`：资源/纹理视图/采样器/WGSL shader/BindGroupLayout/显式 PipelineLayout/RenderPipeline/BindGroup/writeBuffer/writeTexture/destroy；fake WebGPU 记录/失败注入夹具；`tests/webgpu-resources.test.ts` 40 项 + `tests/webgpu-bindings.test.ts` 22 项；仅 fake 等级 1，G4b-2 `WebGPUDevice` 帧/draw/readPixels 待做）；`packages/platform` 音频（`Platform.audio`、`AudioCapabilities`、Headless 全 false、Browser 无副作用探测 + WebAudio/HTMLAudioElement 最小实现；`tests/platform-audio.test.ts` 51 项，fake 环境非真机）；`packages/graphics/src/testing/` golden image 比对（`compareRgbaImages` / `imagesEqual` / `encodeGoldenImagePng` / `hashRgbaImage` / `formatGoldenImageComparison`；`tests/golden-image.test.ts` 40 项，双后端接入待 G4b-2）。全量 `bun test` 1257 passed / 0 failed（72 文件），`bun run typecheck` 通过。
- [x] **P1 切片 — WebGPU 设备/帧/绘制（G4b-2a）+ 异步像素回读 API（ADR-0025）**（2026-12-16）：`packages/graphics/src/webgpu/{device,render-target,pass-encoder}.ts`（`WebGPUDevice implements GraphicsDevice`：资源委托、RenderTarget / colorTexture 稳定句柄 / resize 回滚、屏幕 provider、帧状态机、RenderPass 附件 clear/load/store、viewport/scissor、管线/BindGroup/顶点/索引校验、draw/drawIndexed 原生 baseVertex/firstInstance、零计数、draw-time BindGroup 存活与 resize 重建；readPixels/readPixelsAsync 诚实占位；`tests/webgpu-device.test.ts` 27 + `webgpu-render-target.test.ts` 17 + `webgpu-draw.test.ts` 43，含 RenderGraph × TransientTargetPool；仅 fake 等级 1）；`readPixelsAsync` / `captureScreenshotAsync`（`api/device.ts` + `api/screenshot.ts` + `api/index.ts` + Null/WebGL2；`tests/graphics-readpixels-async.test.ts` 28 项；WebGL2 与同步逐字节一致，Null reject `CAPABILITY_UNAVAILABLE`）。全量 `bun test` 1372 passed / 0 failed（76 文件），`bun run typecheck` 通过。
- [x] **P1 切片 — WebGPU 真实异步回读（G4b-2b）+ 真实浏览器 WebGPU 可行性 spike + SpriteBatch WGSL 支持**（2026-12-16）：`packages/graphics/src/webgpu/{context,constants,device}.ts` 新增 `WebGPUMapMode`、`mapAsync/getMappedRange/unmap`、`copyTextureToBuffer` 与 copy 描述类型；`WebGPUDevice.readPixelsAsync` 实现 staging（`MAP_READ|COPY_DST`）+ 256 对齐行去 padding + 校验/错误清理，`tests/webgpu-readpixels.test.ts` 35 项（fake 等级 1）；`tools/spikes/webgpu-feasibility` 在 headless Chrome 159 / Apple Metal 真实 WebGPU 上 38/38 checks（canvas `rgba8unorm`、异步回读、对齐、`sprite-batch.wgsl` 编译/绘制像素；等级 2，发现 WebGPU v 方向/UV 需统一）；`packages/renderer-2d` 支持 `language:'wgsl'` 与 `spriteBatchShaderFromWgsl`（`tests/renderer-2d-sprite-batch-wgsl.test.ts` 10 项）。全量 `bun test` 1439 passed / 0 failed（79 文件），`bun run typecheck` 通过；真实 WebGPU 浏览器 38/38 退出码 0。
- [x] **P1 切片 — 真实 WebGPU 2D Demo + 双后端 golden 对齐（ADR-0026）+ mipmap blit 资产**（2026-12-16）：`examples/web-gpu-demo` + `tools/spikes/web-gpu-demo` 在 headless Chrome 159 / Apple Metal 真实 WebGPU 上 23/23 checks，与同页真实 WebGL2 参考逐像素对比（tolerance 0）`rt-a-scene` / 多 Pass `rt-b-sampled` 均 `mismatchPixels:0`、`maxChannelDelta:0`、hash `9551f4fcf4fb7280`；`captureScreenshotAsync` PNG 0 差异、`canvas.toDataURL` 0 差异；修复 `SpriteBatch` WGSL 变体坐标/UV 适配、WebGPU `writeTexture` 行序归一化、原生 BindGroup 资源句柄、`writeBuffer` 帧内 COW、屏幕 present 回读时序记录；`tests/web-gpu-demo-spike.test.ts` 27 项；`assets/shaders/mipmap-blit.wgsl` + 生成模块 + `tests/mipmap-blit-wgsl.test.ts` 9 项（尚未接入资源层）；WebGL2 既有 Demo 真实回归 27/27、可行性 spike 38/38。全量 `bun test` 1481 passed / 0 failed（81 文件），`bun run typecheck` 通过。
- [x] **P1 切片 — WebGPU mipmap 生成集成 + 真实 Chrome raw 验证**（2026-12-16）：`WebGPUResources.createTexture` 对 `mipmaps:true` 自动附加 `RENDER_ATTACHMENT | TEXTURE_BINDING`；`writeTexture` 在完整 mip0 上传后懒创建并缓存 blit pipeline（`MIPMAP_BLIT_WGSL`、按格式缓存）、逐级单层 view/bind group、独立 command encoder 多 render pass `draw(3,1,0,0)`、一次 finish+submit、失败 `INTERNAL` 保留 stage/cause 且不缓存失败对象；`tests/webgpu-mipmaps.test.ts` 32 项（fake 等级 1）；`web-gpu-demo` 真实 Chrome raw mipmap 验证（4×4 RGBA8、mipLevelCount 3，mip1 四像素/mip2 平均 0 误差、不镜像、无 validation error），checks 26/26，golden 0 差异/hash 仍 `9551f4fcf4fb7280`；WebGL2 回归 27/27。R8/RG8/RGBA16F 真实驱动未验证，`writeTexture` 帧内 COW 未实现。
- [x] **P6 切片 — 3D 渲染基础**（2026-12-16，ADR-0037）：`@ventogame/renderer-3d`（math3d/PerspectiveCamera3D/Mesh/uploadMesh/MeshLitMaterial/方向光+环境光/mesh-lit.wgsl 构建期 naga/MeshLitRenderer 深度管线/最小 glTF 2.0+GLB 加载器）+ `examples/mesh3d-null`；70 项新测试（Null/fake GL/WebGPU 等级 1）、`build:engine-shaders` 5 源、`example:mesh3d` 输出一帧 3 objects/3 drawCall/15 triangles/释放后 0 资源；限制：真实浏览器双后端深度/朝向/像素未验证，纹理/阴影/蒙皮/动画/2D+3D 混合未实现，未接入武侠 Demo；全量 `bun test` 3133 pass / 0 fail（162 文件）。
- [x] **P5 切片 — Android WebView Platform Adapter + Kotlin 容器骨架**（2026-12-16，ADR-0036）：`@ventogame/platform-android-webview` 注入式 `AndroidWebViewRuntime`（bridge/page）完整 Platform 实现（上屏 Canvas 缓存/WebGPU 优先 WebGL2 按 preferred 不自动降级/同 Canvas 互斥/屏幕安全区/帧/生命周期含 onBack/存储/文件/网络/输入/音频/能力如实/幂等 dispose）；`platforms/android-webview/` Kotlin 容器静态骨架（MainActivity/VentoBridge 13 个 @JavascriptInterface 方法/安全 WebView 设置/Manifest/Gradle 声明/占位页面）；86 项 fake/静态测试；**容器等级 0：无 gradle/ANDROID_HOME，未编译未运行未真机**；页面胶水层与性能基线未完成；全量 `bun test` 3133 pass / 0 fail（162 文件）。
- [x] **P5 切片 — 微信 Platform Adapter + packager/`vento build` + 可选 WASM 寻路**（2026-12-16，ADR-0035）：`packages/platform-wechat` 注入式 `WeChatRuntime` 平台适配器（上屏 Canvas 唯一缓存/WebGL2 默认/WebGPU 实验开关/屏幕安全区/帧/生命周期/存储/FS/网络/输入/音频/能力如实/显式 dispose，65 项 fake runtime 等级 1）；`packages/packager` + `tools/cli/commands-build.ts`（`resolveBuildTarget`/`planPackage`/`buildPackage`，`bundle` 分包规划/微信 `game.json`/清单/预算/确定性/目标矩阵服务校验；`vento build` 参数/输出保护/JSON/退出码；`tests/packager-*.test.ts`+`cli-build.test.ts` 90 项；`specs/project.schema.json` 新增 `targets`/朝向并生成类型，删除 CLI shim）；`packages/wasm/path`（手写 C ABI 的 A* 单查询+批量、TS 回退、加载器/缓冲池、构建 `path.wasm` 23.94 KB+`.br` 8.67 KB、23 项测试、宿主机 benchmark WASM 1.07x–1.37x 低于 ≥2x 门槛未启用）；全量 `bun test` 2977 passed / 0 failed（153 文件），`bun run typecheck`、`check:schema-types`、`cargo test --workspace` 通过；证据等级 1/宿主机，非真机/平台性能。
- [x] **P4 切片 — 真实双后端 RPG 视觉 Demo（等距村庄/角色动画/打字机对话/战斗/奖励）**（2026-12-16，ADR-0032/0034）：`examples/rpg-demo` + `tools/spikes/rpg-demo` 在真实 headless Chrome 159.0.8154.59 / Apple Metal 3 上 41/41 checks、6/6 阶段 `world/walk/dialogue-partial/dialogue-full/combat/reward` WebGL2 与 WebGPU 全部 `mismatchPixels:0`/`maxChannelDelta:0`（tolerance 0），hash 分别为 `d2a80097bebff63c`/`670a5478f3fceba0`/`197c4d9bc1a061cd`/`90a6c54d72e33bf2`/`eee014c873498ca8`/`288f216cd79fa506`；15/15 阶段对全画面差异（最小 727 像素/maxΔ 235）；动画 walk 12 tick 遍历 4 帧、Typewriter partial 21/70→full 57/57、5×7 字模逐像素 0 误差、瓦片 7 地标双后端命中、rpg 战斗 11 动作 6 轮胜利与奖励账本一致、可见 canvas/离屏截图 PNG 与读回 0 差异、清理 14 句柄无错；`tests/rpg-demo-spike.test.ts` 119 项；全量 `bun test` 2809 passed / 0 failed（145 文件），`bun run typecheck` 通过；回归 `web-gpu-demo` 26/26、`environment-demo` 36/36。证据等级 2 仅本机 headless，非真机/微信。
- [x] **P4 切片 — RPG 业务框架 + Headless 全流程示例 + SpriteAnimation**（2026-12-16，ADR-0032）：`packages/rpg`（TileMap/等距/A* 寻路、角色/属性/背包/装备/技能、对话图/条件/效果/打字机、任务、独立回合制 `CombatEngine`、版本化严格存档、`RpgGame` 门面；`tests/rpg-*.test.ts` 168 项）；`examples/rpg-headless`（`--json` 两次 30517 bytes 一致、存档 815 bytes、读档一致并继续）；`packages/renderer-2d` `SpriteAnimation`（30 项 + Null SpriteBatch 集成，renderer-2d 共 70 项）；全量 `bun test` 2690 passed / 0 failed（144 文件），`bun run typecheck` 通过。
- [x] **P4 切片 — 商业化运行时（AdState/engine 钩子/RewardGuard/ads Schema/Mock 与 WeChat 适配器/契约/Headless 集成）**（2026-12-16，ADR-0033）：`specs/ads.schema.json` + `generated/ads.ts` + agent-sdk `parseAdsConfig/validateAdsConfig` + `services/ads.json` 真实 Schema 校验；`packages/channel-contract` 共享 `runAdsContractSuite`；`packages/channel-mock` 四态脚本/Host confirm/preload/banner/history；`packages/channel-wechat` 注入式 SDK 边界（激励/插屏/横幅/能力/错误映射/监听器/dispose，fake SDK 等级 1）；Engine `AdState`/`gameplayState`/`inputShield`/`audioMute` + `InputState.suspend` + core `RewardGuard`（55 项新增测试）；`examples/commercial-headless` + `tests/p4-commercial-acceptance.test.ts` 22 项（20/20 自检、四态、主循环挂起/恢复、频控、幂等 token、server-verification 拒绝路径、金币 10→210）；`docs/platform/wechat-minigame.md` §9.1 按本地镜像纠正插屏参数/2001/1004 等事实；全量 `bun test` 2690 passed / 0 failed（144 文件）。
- [x] **P4 切片 — 文字渲染 `@ventogame/text` 与瓦片渲染 `@ventogame/renderer-tilemap`**（2026-12-16，ADR-0034）：内置 5×7 ASCII 字体/子集/图集/上传/排版/打字机/SpriteBatch 文本精灵（76 项）；正交/等距瓦片精灵/图集 UV/排序/动画帧/裁剪/统计/`TileMapRenderer`（50 项，与 rpg 投影公式对照）；fake/Null 等级 1，未真实浏览器像素验证；全量 `bun test` 2690 passed / 0 failed（144 文件）。
- [x] **P3 切片 — 环境核心 + 环境音频导演 + 生产化 GPU 上传适配器**（2026-12-16，ADR-0030/0031）：`packages/environment`（预设规范化/确定性派生/96B 统一 UBO/控制器/音频计划/`EnvironmentTimeline`，核心 90 + timeline 25 项）；`packages/environment-audio`（`EnvironmentAudioDirector` 按版本同步/懒创建/stop 复用/错误隔离/自动订阅，39 项 fake AudioPlatform 等级 1）；`packages/assets-graphics`（`GraphicsAssetUploader` 纹理/缓冲上传、取消/失败清理/幂等 release/dispose、AssetManager 自动 GPU 表登记，56 项 fake WebGL2/WebGPU 等级 1）；根 `tsconfig`/`typecheck` 注册三包。
- [x] **P3 切片 — 环境渲染器 + 真实双后端环境 Demo（WebGL2 vs WebGPU 0 像素差异）**（2026-12-16，ADR-0030）：`assets/shaders/environment-sky.wgsl` / `environment-weather.wgsl`（构建期 naga GLSL+meta）；`packages/environment-renderer`（shader helper/共享 `EnvironmentUniformBuffer`/Sky/Weather/Surface 全屏 Pass，fake GL/WebGPU 双后端 + naga 真实编译 52 项）；`examples/environment-demo` + `tools/spikes/environment-demo` 在真实 Chrome 159.0.8154.59 / Apple Metal 3 上 36/36 checks：5 预设双后端 hash 一致、`mismatchPixels:0`/`maxChannelDelta:0`（tolerance 0）、过渡/空闲 Profile（`idleUploadsDuringIdle=0`、每帧 3 draw、`sceneObjectIterations=0`）、截图 0 差异、清理无错；`tests/environment-demo-spike.test.ts` 23 项；全量 `bun test` 2124 passed / 0 failed（114 文件），`bun run typecheck` 通过；真实运行 `web-gpu-demo` 26/26、`web-2d-demo` 27/27 回归通过。
- [x] **P2 切片 — asset-compiler + remote-assets + 本地 HTTP/文件系统 spike**（2026-12-16，ADR-0028）：`tools/asset-compiler/`（输入清单校验/确定性 manifest/pack/WGSL 变体 via naga/原子写入/CLI，`tests/asset-compiler.test.ts` 92 项）；`packages/remote-assets`（纯 TS SHA-256、`PackStorage`/`PackTransport` 注入、`MemoryPackStorage`/`HttpPackTransport`、`RemoteAssetClient implements RemoteAssetService`：分段 Range 续传、校验失败 `.incoming` 清理回滚、版本不匹配回退本地、Storage Budget、`PACK_STORAGE_BUDGET_EXCEEDED`、并发去重；`tests/remote-assets-*.test.ts` 99 项）；`tools/spikes/remote-assets-http/` 在真实 Bun.serve 本地 HTTP + `node:fs/promises` 临时文件系统 49/49（Range 206/416/断点续传/校验回滚/原子替换失败恢复/预算/无残留，等级 2 仅本机）；`tests/remote-assets-http-spike.test.ts` 19 项静态；`docs/architecture/08` 新增错误码与范围决议（account/update/compliance/analytics 按 ADR-0013 推迟 P4/P5）。
- [x] **P2 切片 — 资源管线验收集成 + WebGPU writeTexture 帧内 COW**（2026-12-16，ADR-0029）：`tests/p2-asset-acceptance.test.ts` 15 项/1545 断言（编译→取包→AssetManager→WebGL2 fake GL 上传/释放→30 轮场景切换 live GPU/内存/句柄/泄漏稳定、取消/上传失败清理、回滚/版本不匹配/预算/断点续传/并发；等级 1，非真机内存实测）；`WebGPUResources.writeTexture` 帧作用域 COW（mip0 逻辑 shadow、视图签名触发 BindGroup 重建、retired native 提交后销毁、mipmap 重生成与旧快照语义、失败回滚、`RenderTarget.colorTexture` 帧内已使用后显式 `INVALID_STATE`；`tests/webgpu-texture-cow.test.ts` 21 项 fake 等级 1；真实 Chrome WebGPU Demo 回归 26/26、golden 0 差异/hash `9551f4fcf4fb7280`）；全量 `bun test` 1839 passed / 0 failed（96 文件），`bun run typecheck` 通过。
- [x] **P2 切片 — 资源管理核心包 `@ventogame/assets`**（2026-12-16，ADR-0027）：八态状态机（`ASSET_STATE_TRANSITIONS`、`Released` 可复用）、manifest 校验与 DAG/循环检测、注入式 loader/decoder/uploader、分阶段重试（指数退避）与取消（全部等待者取消才 abort；迟到资源释放）、引用计数 + Scope/Group、并发去重、优先级预加载 + cache 预算准入、LRU、`MemoryBudget` 分类/压力 normal/warning/critical、`MemoryStat` measured/estimated/unknown、`GpuResourceTable`/泄漏检测、诊断 API；`tests/assets-*.test.ts` 90 项（纯核心，无 GPU/平台/真机）；根 `tsconfig.json`/`typecheck` 注册。全量 `bun test` 1604 passed / 0 failed（87 文件），`bun run typecheck` 通过。
- [x] **P0 切片 A — Schema 基础层**（[ADR-0014](adr/0014-schema-foundation.md)）：`specs/` 8 份 Schema、手写 JSON Schema 子集校验器（不支持关键字即报错）、规范化 JSON 序列化器 + 手写严格解析器（重复 key / 行列号）、UID 注册表、Schema → TS 类型生成（`bun run gen:schema-types` / `check:schema-types`）
- [x] **P0 切片 B — Platform Services 接口层**：`packages/platform-services` 14 个类型文件，运行时导出仅常量表 + 2 个纯类型守卫；广告四态、Capability 如实表达缺失、无任何渠道名与实现

- [x] 需求文档 v0.1.0 审视（[review/2026-12-14-solution-review.md](review/2026-12-14-solution-review.md)）
- [x] 第二轮方案审视（[review/2026-12-15-solution-review-2.md](review/2026-12-15-solution-review-2.md)）
- [x] 架构文档体系（`docs/architecture/` 00–09）
- [x] ADR 0001–0037（0002 已被 0007 替代；0009 被 0012 修正；0011 于 2026-12-15 收紧；**0013 调整商业化实施节奏**；0014 落地 Schema 基础层；**0015 澄清 RenderGraph 序列化边界**；0016 着色器阶段化；0017 帧生命周期与 RenderTarget 存活；0018 RenderTarget 颜色纹理出口；0019 Renderer API L0 绘制语义；0020 L0 像素回读与截图；0021 RenderGraph 与 TransientTargetPool 集成；0022 2D 正交相机与 Sprite Batch；0023 输入抽象与 InputState；0024 WebGPU 上下文边界与 L0 能力/限制探测；0025 异步像素回读与截图；0026 跨后端 2D 坐标/纹理行序约定与 WebGPU 真实设备语义修正；0027 P2 资源管理核心包 `@ventogame/assets`；0028 asset-compiler 与 remote-assets（含平台服务范围决议）；0029 WebGPU `writeTexture` 帧内 COW；0030 P3 动态环境系统；0031 生产化 GraphicsDevice AssetUploader 适配器；0032 P4 RPG 业务框架与 2D 帧动画；0033 P4 商业化运行时；0034 P4 文字与瓦片地图渲染；0035 P5 平台适配器/分包打包器/可选 WASM 寻路；0036 P5 Android WebView 适配器/容器骨架；0037 P6 3D 基础）
- [x] 平台约束核验：微信小游戏（官方文档，含 WebGPU / 广告 / 更新 / 合规 / 官方引擎适配方案）、抖音小游戏（部分官方文档）、Web/Android（WebGPU 矩阵）、**Web 端广告能力（三类来源 + 逐渠道 API + 政策约束）**
- [x] **微信小游戏官方文档全量本地镜像**（1849 页 / 5.76 MB，抓官方 Markdown 端点；工具 `tools/fetch-wechat-docs.ts`；位置 `docs/vendor/wechat-minigame/`）
- [x] AGENTS.md
- [x] Monorepo 骨架（Bun workspace + Cargo workspace + TS strict 配置）
- [x] Rust WASM 工具链打通：
      - `packages/wasm/math`（Rust crate，手写 C ABI）
      - `packages/wasm/runtime`（浏览器 / 微信小游戏 / 字节 三种加载器）
      - TS 回退实现 + 一致性测试
      - 构建期剥离 `global` 导出（iOS 不支持）
      - 宿主机基准：WASM 在该场景**不占优**，已记录并决定不默认启用
- [x] **引擎核心垂直切片（Headless 可运行）**：
      - `packages/core`：统一错误模型、显式释放（DisposableStore）、时钟（System/Virtual）、脏标记、mat2d、调度器（固定/帧阶段、优先级、取消、帧预算）
      - `packages/platform`：平台接口（帧/时钟/生命周期/存储/文件/网络）+ Headless 实现（虚拟时钟、内存文件、Null 网络如实返回 `CAPABILITY_UNAVAILABLE`）
      - `packages/scene`：Scene / Entity / Component 注册表、组件 Schema 声明、生命周期钩子、Transform SoA + 脏标记级联、序列化往返
      - `packages/engine`：GameLoop（固定步进 + 帧间隔钳制 + 丢弃统计 + P95/P99）、SceneManager、Engine 状态机与生命周期
      - 示例 `examples/headless-basic`（`bun run example:headless`）
      - 测试：85 passed / 0 failed；`tsc --noEmit` 全绿
