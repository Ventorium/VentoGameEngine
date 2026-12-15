# 07 — 图形抽象层（统一 Renderer API）

> 状态：已生效 ｜ 更新日期：2026-12-15
> 对应决策：[ADR-0007](../adr/0007-unified-renderer-multi-backend.md)、[ADR-0008](../adr/0008-wgsl-single-source.md)、[ADR-0011](../adr/0011-android-native-render-escalation.md)
> 关联：[01-render-target.md](01-render-target.md)、[02-platform-adapter.md](02-platform-adapter.md)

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
3. **L0 是交付底线。** 所有内容必须能在 L0 完整运行，L1+ 功能必须有降级路径。

## 2. Renderer API 形状

```ts
export type GraphicsBackendKind = 'webgpu' | 'webgl2' | 'null';

export interface GraphicsDevice {
  readonly backend: GraphicsBackendKind;
  readonly featureLevel: FeatureLevel;        // 0 | 1 | 2 | 3
  readonly caps: GraphicsCapabilities;        // 见 §3
  readonly limits: GraphicsLimits;

  // ── 资源（全部返回句柄，不返回平台对象） ──
  createBuffer(desc: BufferDesc): BufferHandle;
  createTexture(desc: TextureDesc): TextureHandle;
  createSampler(desc: SamplerDesc): SamplerHandle;
  createShader(desc: ShaderDesc): ShaderHandle;
  createRenderPipeline(desc: PipelineDesc): PipelineHandle;
  destroy(handle: ResourceHandle): void;

  // ── 帧 ──
  beginFrame(): FrameEncoder;
  submit(encoder: FrameEncoder): void;
  present(): void;
}

export interface FrameEncoder {
  beginPass(desc: PassDesc): PassEncoder;   // 绑定 RenderTarget（见 01）
  endPass(): void;
  /** 可选：把本帧指令导出为字节流（为原生后端留口，当前实现可返回 null） */
  encode?(): Uint8Array;
}
```

设计要点：

- **句柄而非对象**：`BufferHandle` / `TextureHandle` 是数字或字符串 ID，后端内部维护句柄 → 平台对象的映射。句柄可序列化，是"指令流可导出"的前提。
- **无回调**：`PassEncoder` 的绘制方法都是同步的 `draw(vertexCount, instanceCount, ...)`，不允许传入函数。
- **RenderTarget 统一**：`PassDesc.targets` 就是 [01](01-render-target.md) 定义的 `RenderTarget`。屏幕只是其中一个实现。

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
}
```

### 3.3 降级规则

- Capability 为 `false` 时，对应功能**必须**走降级路径或明确报错，禁止静默产出错误画面。
- 降级发生在 **RenderGraph 层**：同一个 Pass 契约提供两个实现，按 Capability 选一个。
- 每次降级上报 `GRAPHICS_FEATURE_DEGRADED` 事件（feature 名 + 当前 Level + 后端），可由 `game.get_capabilities` / `game.get_errors` 读取。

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
- 运行期按后端选变体，**不携带对方变体**；**禁止运行时转译**。
- 共享着色器禁用 Compute / Storage / 其他 WebGL2 无法表达的特性，构建期 linter 拦截。
- Compute 着色器独立成文件，声明 `minLevel: L2`。
- 每个着色器有 **golden image 一致性测试**，WebGPU 与 WebGL2 双路径比对。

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
