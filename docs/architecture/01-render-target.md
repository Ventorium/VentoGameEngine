# 01 — 渲染目标抽象（RenderTarget）

> 状态：已生效 ｜ 更新日期：2026-12-15
> 对应决策：[ADR-0001](../adr/0001-rendertarget-as-core-abstraction.md)、[ADR-0007](../adr/0007-unified-renderer-multi-backend.md)、[ADR-0015](../adr/0015-rendergraph-serialization-boundary.md)、[ADR-0017](../adr/0017-frame-lifecycle-and-target-liveness.md)、[ADR-0018](../adr/0018-rendertarget-color-texture-export.md)
> 关联：[07-graphics-abstraction.md](07-graphics-abstraction.md)（统一 Renderer API 与多后端）

## 1. 核心命题

**不把画布简单地分成"上屏"和"离屏"两种。** 统一抽象为 `RenderTarget`（渲染目标）。

屏幕不是特例，屏幕只是 `RenderTarget` 的一个实现。

```text
❌ 旧思路（二分法）              ✅ 新思路（统一抽象）

  Canvas                          RenderTarget
   ├─ 上屏 Canvas                  ├─ ScreenRenderTarget   (默认帧缓冲)
   └─ 离屏 Canvas                  ├─ TextureRenderTarget  (FBO + Texture)
                                   └─ (未来) CubeRenderTarget / MRT / ...
  离屏 = OffscreenCanvas
                                 离屏 = FBO + Texture（WebGL 的原生离屏方式）
```

## 2. 为什么不用 OffscreenCanvas 作为离屏体系

### 2.1 离屏绘制 ≠ OffscreenCanvas

"离屏绘制"是一个**目的**，不是一种**技术**。实现它有两条路：

| 渲染后端 | 离屏实现方式 |
|---|---|
| **WebGPU** | `GPUTexture` + `GPUTextureView`（作为 `colorAttachments` / `depthStencilAttachment`） |
| **WebGL / WebGL2** | `Framebuffer` + `Texture`（或 Renderbuffer） |
| **Canvas 2D** | 普通临时 Canvas，或 `OffscreenCanvas` |

VentoGame 的渲染后端是 **WebGPU（优先）/ WebGL2（降级）**（[ADR-0007](../adr/0007-unified-renderer-multi-backend.md)），两者都是"显式渲染目标"模型，所以离屏渲染的**正确实现是 纹理 + 帧缓冲抽象**，而不是 OffscreenCanvas。RenderTarget 抽象同时覆盖两个后端。

### 2.2 OffscreenCanvas 作为渲染目标的硬伤

1. **跨上下文不共享 GPU 资源。** 用 OffscreenCanvas 渲染的结果要参与后续 WebGL 管线，必须 `texImage2D` 上传或 `readPixels` 回读 —— 这是 GPU→CPU→GPU 的往返，代价极高。
2. **无法参与后处理链。** 后处理需要"上一遍结果作为纹理被下一遍 shader 采样"。OffscreenCanvas 的 2D 上下文产物无法零拷贝地变成 WebGL 纹理。
3. **平台能力不一致。** 微信小游戏不保证 `OffscreenCanvas` 可用；`wx.createCanvas()` 第二次起返回的是"离屏画布"，但它是 Canvas 2D 语义的对象，不是 WebGL 离屏目标。
4. **没有格式控制。** 无法指定 RGBA8 / RGBA16F / 深度纹理 / MSAA 采样数 / mipmap。
5. **生命周期不可控。** 内存占用无法精确估算和纳入预算。

### 2.3 那 OffscreenCanvas 还有用吗

有，但**定位不同**：它是**纹理上传源**，不是渲染目标。

| 用途 | 归类 |
|---|---|
| Canvas 2D 光栅化文字 → 上传为纹理（glyph atlas） | 纹理上传源 ✅ |
| 程序化绘制矢量图形 → 上传为纹理 | 纹理上传源 ✅ |
| 预合成复杂 UI 片段 → 上传为纹理 | 纹理上传源 ✅ |
| 后处理中间结果 | ❌ 用 FBO |
| 阴影贴图 | ❌ 用 FBO + 深度纹理 |
| 光照累积缓冲 | ❌ 用 FBO |
| 3D 场景离屏渲染 | ❌ 用 FBO |

规则：**Canvas 2D 是"生产像素内容"的工具，WebGL 是"渲染管线"。前者产出纹理，后者消费纹理并渲染到 RenderTarget。**

## 3. RenderTarget 抽象定义

```ts
/** 渲染目标：一块可以被渲染写入、并且结果可被后续阶段采样的 GPU 资源。 */
export interface RenderTarget {
  /** 稳定句柄，用于调试与资源追踪 */
  readonly id: RenderTargetId;

  readonly width: number;
  readonly height: number;

  /** 像素格式 */
  readonly colorFormat: PixelFormat;          // RGBA8 | RGBA16F | R8 | RG8 | ...
  readonly depthFormat: DepthFormat | null;    // None | Depth16 | Depth24 | Depth24Stencil8
  readonly sampleCount: 1 | 2 | 4;             // MSAA
  readonly mipmaps: boolean;
  readonly filter: FilterMode;
  readonly wrap: WrapMode;

  /** 是否为屏幕目标（默认帧缓冲）。仅用于调试与截图路径判断。 */
  readonly isScreen: boolean;

  /** 是否已销毁；destroy() 幂等，销毁后 estimatedBytes 为 0、resize() 抛 INVALID_STATE。 */
  readonly destroyed: boolean;

  /** 颜色附件纹理句柄；屏幕目标 / MSAA(sampleCount>1) 为 null。句柄归 RenderTarget 所有，resize 保持稳定，destroy 后失效。 */
  readonly colorTexture: TextureHandle | null;

  /** 估算的 GPU 内存占用（字节）。用于 Memory Budget。 */
  readonly estimatedBytes: number;

  resize(width: number, height: number): void;
  destroy(): void;
}
```

### 3.1 实现

| 实现 | WebGPU | WebGL2 | 用途 |
|---|---|---|---|
| `ScreenRenderTarget` | `context.getCurrentTexture()` | 默认帧缓冲（`bindFramebuffer(null)`）+ 上屏 Canvas | 最终呈现 |
| `TextureRenderTarget` | `GPUTexture` + View | `Framebuffer` + Color `Texture`（+ Depth Texture / Renderbuffer） | 离屏渲染、后处理、阴影、光照 |
| `MrtRenderTarget`（后续） | 多 `colorAttachments`（**微信小游戏 WebGPU 不支持**） | 一个 FBO 挂多个 Color Attachment（`drawBuffers`） | 延迟渲染、GBuffer |
| `CubeRenderTarget`（后续） | Cube `GPUTexture` | Cube FBO | 环境反射、点光源阴影 |

**屏幕只是其中一种。** 渲染器代码对待 `ScreenRenderTarget` 和 `TextureRenderTarget` 的方式完全一致 —— 这正是统一抽象的价值。**后端不同也不改变这一点**：RenderTarget 是后端无关接口，差异在 GraphicsDevice 内部消化。

### 3.2 关键约束

- `ScreenRenderTarget` **全局唯一**：平台适配层初始化图形设备时创建一次并缓存，`GraphicsDevice.getScreenRenderTarget()` 返回该唯一实例（微信小游戏 `wx.createCanvas()` 首次调用才返回上屏画布，见 [platform/wechat-minigame.md](../platform/wechat-minigame.md)）。
- `TextureRenderTarget` 的颜色附件由所属 RenderTarget 持有并随 `destroy()` 释放（**不得**单独 `device.destroy` 附件句柄），不依赖 GC；`destroy()` 幂等，销毁后 `destroyed === true`、`estimatedBytes === 0`、`resize()` 抛 `INVALID_STATE`。GPU Resource Manager 只做预算归类。
- 所有 RenderTarget 的 `estimatedBytes` 纳入 Memory Budget 的 `textures` 分类（见 [04](04-asset-lifecycle.md)）。
- resize 必须重建底层 FBO/Texture 附件，且旧 GPU 资源必须立即释放。
- `colorTexture` 可在 `BindGroup` texture entry 与 `writeTexture` 中使用；**不得**用 `device.destroy(handle)` 单独销毁（`INVALID_ARGUMENT`），必须销毁所属 RenderTarget；`resize()` 后句柄 id 保持不变（底层存储可重建），`destroy()` 后句柄返回 `NOT_FOUND`。目标颜色纹理内存按 `RenderTarget.estimatedBytes` 计入预算，不计入显式资源 `resourcesLive`（[ADR-0018](../adr/0018-rendertarget-color-texture-export.md)）。

## 4. RenderGraph：把 RenderTarget 串成管线

统一抽象之后，后处理 / 光照 / 阴影都能自然表达为 **Pass 图**。

```text
Pass 1  ShadowPass        → ShadowRenderTarget (depth texture)
Pass 2  WorldPass         → SceneRenderTarget (RGBA16F, HDR)
         ├─ Sky Shader      (环境系统驱动)
         ├─ Terrain/TileMap
         ├─ Sprite Batch
         ├─ 3D Mesh
         └─ Particle
Pass 3  LightPass         → 采样 ShadowRT + SceneRT，输出到 SceneRT2
Pass 4  PostProcessPass   → 采样 SceneRT2（Bloom / Tonemap / 调色 / 雾）
Pass 5  UIPass            → ScreenRenderTarget（UI 不受世界光照影响）
```

```ts
export interface RenderPass {
  readonly name: string;
  /** 被降级的能力名（事件用）；缺省等于 Pass 名 */
  readonly feature?: string;
  /** 本 Pass 写入的目标 */
  readonly target: RenderTarget | readonly RenderTarget[];
  /** 本 Pass 采样的输入（用于依赖推导与生命周期管理） */
  readonly inputs: readonly RenderTarget[];
  /** 是否在本帧执行（可用于按需跳过） */
  enabled?: boolean;              // 缺省 true
  /** L1+ Pass 声明最低 Feature Level，必须提供 fallback 链直到 L0 */
  readonly minFeatureLevel?: FeatureLevel;
  /** 单项 Capability 要求；有条件 Pass 必须提供严格更弱的 fallback */
  readonly requires?: Partial<GraphicsCapabilities>;
  readonly clearColor?: readonly [number, number, number, number];
  readonly clearDepth?: number;
  readonly clearStencil?: number;
  readonly fallback?: RenderPass;
  execute(ctx: RenderContext): void;
}
```

**降级契约**：`minFeatureLevel > 0` 或 `requires` 非空的 Pass 必须提供 `fallback`；fallback 必须严格弱于当前 Pass
（Feature Level 不更高、不得新增能力要求、数值/数组要求不得提高），链最终落到**无条件 Pass**（`minFeatureLevel = 0` 且无 `requires`）。
结构在 `RenderGraph.addPass()` 校验。执行时同时按设备 `featureLevel` 与**单项 `caps`** 选择实现（不使用 level 数字替代单项能力）；
降级必须上报 `GRAPHICS_FEATURE_DEGRADED`，事件含 `missingCapabilities`（主 Pass 未满足的 `featureLevel:N` / 能力 key / `key>=N` / `key:value`）。
未显式传入 `events` 时，RenderGraph 把事件发到 `device.events`。

**校验时机（2026-12-16）**：`addPass()` 拒绝同一 Pass 的 `target` 与 `inputs` 引用同一个目标身份（含 fallback 链，`INVALID_ARGUMENT`；临时目标按 [ADR-0021](../adr/0021-rendergraph-transient-targets.md) 的匹配键判定），
避免同一 Pass 内读写同一目标；`compile(device)` 对计划实际执行的 Pass（已跳过 disabled、已选定 fallback）校验全部 concrete target / input
属于当前设备且未销毁（`NOT_FOUND`，通过 `GraphicsDevice.ownsRenderTarget` 与 `RenderTarget.destroyed`），因此 `execute()` 在 `beginFrame()`
之前就会因失效目标失败，不产生 `framesStarted` / `framesAborted`。disabled Pass 与未选中的 fallback 不参与归属 / 存活校验。
**临时目标（ADR-0021）**：`RenderPass.target` / `inputs` 可声明 `TransientTargetSpec { transient: RenderTargetDescriptor }`；同一帧内同一匹配键解析为同一个 `RenderTarget`，其依赖边与 concrete 目标一致；`compile(device)` 保持纯计划，`execute(device)` 才 `pool.beginFrame()` / 按唯一键 `acquire` / 解析 Pass 目标 / 执行 / 无论成功失败归还全部目标并 `endFrame()`；临时目标仅在本次 `execute()` 内有效。

> 实现状态（2026-12-16）：已落地 RenderTarget 接口 / 描述符 / 显存估算 / Null 实现 / `destroyed` 存活查询 / `colorTexture` 颜色纹理出口，RenderGraph 的依赖拓扑排序、disabled 跳过、
> 单项 Capability 降级链、clear 透传、无显式 events 时发到 `device.events`、target/input 重叠与归属/存活校验，`TransientTargetPool` 及其与 RenderGraph 的集成（`TransientTargetSpec`，ADR-0021），以及 Null 状态机补齐。
> 命令流目标已改用 `RenderTargetId`（[ADR-0015](../adr/0015-rendergraph-serialization-boundary.md)），RenderTargetId / 资源句柄进程内全局唯一。
> `TransientTargetPool` 已直接读取 `RenderTarget.destroyed`（不再使用 estimatedBytes 鸭子类型）。
> Engine 已提供可选 `EngineRenderer` 渲染回调，调用方可注入 `RenderGraph.execute(device)`；TransientTargetPool 已在 `RenderGraph.execute` 内按帧自动 acquire / release / endFrame（ADR-0021）。

RenderGraph 的职责：

- 依赖拓扑排序，确定 Pass 执行顺序。
- 管理中间 RenderTarget 的创建与**帧内复用 / 帧后释放**（Transient 资源；`TransientTargetPool` 独立实现，并由 `RenderGraphOptions.transientPool` + `TransientTargetSpec` 自动接入，ADR-0021）。
- 按需跳过未启用的 Pass —— 回合制等待输入时可以只跑 UI Pass。
- 统计每个 Pass 的耗时，供 Profiler 与 Quality Controller 使用。

> **编排 vs 命令流（ADR-0015）**：上面的 `RenderPass`（含 `execute`）是 RenderGraph 编排层的 TS 控制逻辑，不要求可序列化；
> 真正必须可序列化的是 `FrameEncoder` / `PassEncoder` 发出的命令流，其中 `PassDesc.targets` 必须用 `RenderTargetId` 引用（已实现）。
> Multi-Pass 采样：Pass 的 `inputs` 仍用 RenderTarget 表达依赖；实现可通过 `input.colorTexture` 取得可绑定的纹理句柄（ADR-0018），RenderGraph 不自动隐式绑定。

## 5. 混合渲染的落位

需求要求 Sprite / Shader / Particle / Procedural Mesh / 3D Mesh 在同一场景混合。统一抽象下的落位：

| 内容类型 | 实现方式 | 写入目标 |
|---|---|---|
| Sprite（角色/建筑/道具/图标） | Sprite Batch，纹理来自 Asset | World Pass → SceneRT |
| Shader（天空/光照/水面/地面） | 全屏或网格 + 着色器（WGSL 源，构建期转译 GLSL ES 3.00 变体） | World Pass / Light Pass |
| Particle（雨雪/灰尘/火花） | 实例化批次 | World Pass（受环境驱动） |
| Procedural Mesh（动态地形） | 运行时生成 Vertex Buffer | World Pass |
| 3D Mesh（建筑/人物/环境） | glTF + PBR | World Pass |
| 2D UI | 独立 UI 渲染层 | UI Pass → ScreenRT |
| Canvas 2D 产物（文字 atlas 等） | 光栅化后 `texImage2D` 上传为纹理 | 作为纹理被上面各 Pass 采样 |

## 6. 环境系统如何驱动渲染

Environment Controller 不逐个改材质对象，而是**产出全局环境参数块**，由各 Pass 统一消费：

```ts
export interface EnvironmentUniforms {
  sunDirection: Vec3;
  sunColor: Vec4;
  ambientColor: Vec4;
  fogColor: Vec4;
  fogDensity: number;
  timeOfDay: number;      // 0..1
  wetness: number;        // 雨天地表湿润度
  snowAmount: number;
  wind: Vec4;             // xy 方向, z 速度, w 阵风相位
}
```

- 天气/时间变化时更新这块参数（插值 + 状态转换），而不是每帧无条件遍历所有物体。
- 材质通过 uniform block / 共享 uniform 引用这块参数，GPU 侧只更新一次。
- Sky / Terrain / Water / Building / Foliage / Particle / Audio 各消费自己关心的字段。

**实现状态（2026-12-16，ADR-0030）**：
- `packages/environment`：预设规范化/确定性派生/96B 统一 `EnvironmentUniforms`（偏移 `sunDirection@0`、`sunColor@4`、`ambientColor@8`、`fogColor@12`、`fogDensity@16`、`timeOfDay@17`、`wetness@18`、`snowAmount@19`、`wind@20`，float 3 为 padding；小端编码；WGSL struct 与 naga GLSL `layout(std140)` 对齐一致）；`EnvironmentController` 过渡/环形时间/订阅只在 uniform 变化时通知；`EnvironmentTimeline` 整数分钟推进与天气/光照/氛围事件；`deriveEnvironmentAudioPlan` 6 层增益计划。
- `packages/environment-renderer`：`EnvironmentUniformBuffer` 共享 UBO 仅在 `uniformVersion` 变化时上传一次；Sky（`environment-sky.wgsl`）、Weather 全屏程序化雨雪雾覆盖（`environment-weather.wgsl`）、Surface（Demo `environment-surface.wgsl`）通过独立串行 Pass 消费同一 UBO；天气当前为 L0 全屏程序化覆盖层，不是 GPU 实例化粒子。
- `packages/environment-audio`：`EnvironmentAudioDirector` 按 `uniformVersion` 缓存同步到 `AudioPlatform` 流式播放器（懒创建、音量变化才更新、增益 0 停止复用、dispose 释放）；未接入真实音频资源/播放。
- 真实浏览器验收（等级 2 仅本机 headless Chrome 159 WebGPU+WebGL2，非真机/微信）：5 预设 `day-clear/night-clear/rain/fog/snow` 两后端 `mismatchPixels:0`/`maxChannelDelta:0`（tolerance 0）；过渡/空闲 Profile 36/36，空闲 120 帧上传 0 次、每帧 3 draw、`sceneObjectIterations=0`。

## 7. 平台差异与降级

RenderTarget 能力由 Capability 决定（见 [07](07-graphics-abstraction.md) §3），**降级在 RenderGraph 层表达，不在渲染器内部写分支**。

| 能力 | 探测方式 | 缺失时 |
|---|---|---|
| 图形后端 | `navigator.gpu` / `wx.getGPU()` → `requestAdapter` → `requestDevice` → `configure` | 降级 WebGL2，**并重建 Canvas 上下文**（同一 Canvas 不能共存两种上下文） |
| RGBA16F 渲染目标 | WebGPU `adapter.features`；WebGL2 `EXT_color_buffer_float` | HDR Pass 降级为 RGBA8，关闭 Bloom 阈值精度 |
| 深度纹理采样 | Capability `depthTextureSampling` | 阴影降级为打包深度或关闭 |
| MSAA | Capability `msaa` | 按 Quality Profile 降低 sampleCount |
| MRT | Capability `mrt`（**微信小游戏 WebGPU = 1**） | 延迟管线降级为前向多 Pass |
| `OffscreenCanvas` | 仅作为纹理上传源探测 | 缺失时用普通临时 Canvas 代替 |

> 微信小游戏 iOS 高性能+ 模式：`texImage2D` 必须统一使用 `RGBA` 格式，否则首屏花屏（见 [platform/wechat-minigame.md](../platform/wechat-minigame.md)）。这条约束写入 Texture 上传层，不散落在业务代码里。
>
> 微信小游戏 WebGPU 的完整限制清单见 [ADR-0007](../adr/0007-unified-renderer-multi-backend.md) §5。**不要假定"是 WebGPU 就有 MRT / 异步管线编译 / Timestamp Query"。**

## 8. 截图路径

Agent 的 `game.screenshot` 需要从渲染结果取图：

- **WebGPU**：`copyTextureToBuffer` → 映射读取；或屏幕目标走 `canvas.toDataURL()`。
- **WebGL2**：`readPixels`；屏幕目标也可走 `canvas.toDataURL()`。
- **小游戏**：屏幕目标走 Canvas 的 `toDataURL`；离屏目标必须 `readPixels`（小游戏无 DOM，`canvasGetImageData` 在抖音可能缺失）。

接口设计为"指定 RenderTarget 取图"，默认取 Screen：

```ts
screenshot(options?: { target?: RenderTargetId; format?: 'png' | 'jpeg' }): Promise<Uint8Array>;
```

**G2d 实现（2026-12-16，[ADR-0020](../adr/0020-l0-pixel-readback-and-screenshot.md)）**：`GraphicsDevice.readPixels(target, { x?, y?, width?, height? })` 返回左上原点、RGBA8、行优先自上而下的 `{ width, height, data }`（L0 仅 `RGBA8`；其他格式 / Null / Headless `CAPABILITY_UNAVAILABLE`；打开帧期间 `INVALID_STATE`）；`captureScreenshot(device, { target?, format? })` 默认屏幕目标与 PNG（`encodePngRgba8` 零依赖）；`jpeg` 在 L0 返回 `CAPABILITY_UNAVAILABLE`。**异步回读（ADR-0025，2026-12-16）**：`GraphicsDevice.readPixelsAsync(target, options?)` 与 `captureScreenshotAsync(device, options?)` 提供同一契约的 Promise 版本（错误一律 rejection；WebGL2 委托同步实现、Null reject `CAPABILITY_UNAVAILABLE`；WebGPU 在 G4b-2b 接入 `copyTextureToBuffer` + `mapAsync`，G4b-2a 暂为诚实占位；同步 `captureScreenshot` 保留）。WebGL2 屏幕 `toDataURL` 与小游戏 Canvas 路径仍待上层平台切片。

## 9. 禁止事项

- 禁止在渲染器里出现 `if (isOffscreen)` 之类的分支来区分"上屏/离屏"。统一走 RenderTarget 接口。
- 禁止在渲染器里按后端名分支（`if (backend === 'webgpu')`）。统一走 Capability / Feature Level。
- 禁止用 OffscreenCanvas 承载后处理中间结果。
- 禁止创建 RenderTarget 后不登记到 GPU Resource Manager。
- 禁止每帧 resize 或重建 RenderTarget。
- 禁止在没有 Quality Controller 介入的情况下创建超过预算的 RenderTarget。
- 禁止假定 MRT 可用（微信小游戏 WebGPU 不支持）。
