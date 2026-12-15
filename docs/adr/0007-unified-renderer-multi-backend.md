# ADR-0007 — 统一 Renderer API + 多后端（WebGPU 优先，WebGL2 降级）

> 状态：已生效 ｜ 日期：2026-12-15
> **替代 [ADR-0002](0002-webgl2-only-baseline.md)（WebGL2 唯一基线）**
> 影响文档：[architecture/07-graphics-abstraction.md](../architecture/07-graphics-abstraction.md)、[01-render-target.md](../architecture/01-render-target.md)、[02-platform-adapter.md](../architecture/02-platform-adapter.md)、[platform/](../platform/)
> 术语更新（2026-12-15）：本文 `minLevel` 对应实现中的 `RenderPass.minFeatureLevel`；单项能力要求由 `requires` 表达（见 01/07）。

## 背景

ADR-0002 把 WebGL2 定为唯一渲染基线，理由是"两套管线违反模块边界与轻量原则"。这个判断在**渲染器代码层面**是对的（不允许写两套渲染器），但在**后端选择层面**过强：

1. **WebGPU 已经是可用基线，不是实验特性。**（核验日期 2026-12-15）
   - Chrome / Edge 113+（Windows / macOS / ChromeOS）默认开启；Chrome Android 121+（Android 12+，Qualcomm / ARM GPU）；Android WebView 121+。
   - Safari 26（macOS Tahoe / iOS 26 / iPadOS 26 / visionOS）默认开启。
   - Firefox 141+（Windows）、145+（macOS Apple Silicon）。Firefox Android 尚未支持。
   - Chrome Android 自 2026-02 起提供 **WebGPU Compatibility Mode**（映射到 OpenGL ES 3.1），把 compute shader 带到多数手机。
2. **微信小游戏已正式提供 WebGPU**（`wx.getGPU()`，等价 `navigator.gpu`）。要求：微信 ≥ 8.0.79、基础库 ≥ 3.17.3、Android ≥ 10.0；**目前仅 Android**，iOS 与鸿蒙建设中。官方给出的收益是帧耗时降低 5%–20%（视游戏复杂度）。官方同时提示"建议充分验证后再发布"。
3. **WebGPU 的能力是"质变"而非"提速"**：Compute Shader、Indirect Draw、Storage Buffer、预编译管线状态与命令缓冲。对粒子模拟、骨骼蒙皮、场景剔除、GPU Driven 植被这类高并行场景，WebGL2 的上限是硬性的。

结论：**"不写两套渲染器"必须保留，但"只用 WebGL2"必须放开。** 正确做法是统一 Renderer API + 多后端 + 能力检测，而不是把能力锁死在较弱的 API 上。

## 决策

### 1. 单一 Renderer API，多后端实现

```text
          Renderer 2D / Renderer 3D / PostProcess / UI
                          │
                          ▼
              ┌───────────────────────┐
              │   Renderer API        │  唯一接口，后端无关
              │  (GraphicsDevice)     │
              └───────────┬───────────┘
             ┌────────────┼────────────┐
             ▼            ▼            ▼
        WebGPU 后端   WebGL2 后端   Null 后端（Headless）
```

- 渲染器（2D/3D/后处理/UI）**只依赖 Renderer API**，永远不知道底下是 WebGPU 还是 WebGL2。
- 后端按优先级选择：**WebGPU → WebGL2 → Null（仅 Headless）**。
- **禁止在渲染器或业务代码里按后端名写分支**（`if (backend === 'webgpu')`）。差异一律通过 **Capability 集合**表达。

### 2. 后端矩阵

| 平台 | 首选 | 降级 | 备注 |
|---|---|---|---|
| PC Web | WebGPU | WebGL2 | Chrome/Edge/Safari/Firefox 主流版本已有 WebGPU；Linux 覆盖不全，必须有 WebGL2 |
| H5（移动浏览器） | WebGPU | WebGL2 | Android Chrome 121+；iOS Safari 26+；Firefox Android 无 WebGPU |
| Android WebView | WebGPU | WebGL2 | WebView 121+（**需真机实测确认**） |
| 微信小游戏 | WebGPU | WebGL2 | 仅 Android 且基础库 ≥ 3.17.3；iOS 走 WebGL2 |
| 抖音小游戏 | WebGPU（待核验） | WebGL2 | 需核验官方文档，当前按 WebGL2 规划 |
| Headless | — | Null | 无 GPU，逻辑模拟（ADR-0006） |

### 3. Feature Level + Capability Detection

**Feature Level 由 Capability 集合推导，不由后端名硬编码。** 同一后端在不同宿主上的能力不同（最典型：微信 WebGPU 不支持 MRT），所以不能用"WebGPU = L2"这种映射。

| Level | 能力 | 说明 |
|---|---|---|
| **L0 Baseline** | 单 Color Attachment（RGBA8）、深度缓冲、Uniform Buffer、纹理采样、实例化、Blend、Scissor/Viewport | **所有内容必须能在 L0 完整运行。** WebGL2 与 WebGPU 都满足 |
| **L1** | RGBA16F 渲染目标、深度纹理采样、MSAA 4x、**MRT（≤4）** | 高级光照 / 延迟管线 / HDR 后处理 |
| **L2** | Compute Shader、Storage Buffer / Storage Texture、Indirect Draw、Timestamp Query | GPU 粒子、GPU 剔除、骨骼蒙皮、GPU Driven 渲染 |
| **L3** | 扩展特性（按 `adapter.features` 动态发现） | 逐项探测，逐项降级 |

规则：

- **L0 是硬性交付底线。** 任何在 L0 上跑不起来的内容都不允许进入引擎主干。
- L1/L2/L3 功能**必须**在 RenderGraph 层提供降级路径（替换或跳过 Pass），不允许在渲染器内部写条件分支。
- 降级必须是**显式且可观测**的：上报 `GRAPHICS_FEATURE_DEGRADED` 事件，携带 feature 名与当前 Level。禁止静默降级。
- 运行时启动时做一次 Capability Detection，写入 `game.get_performance` / `game.get_capabilities` 供 AI 与调试读取。

### 4. Graceful Degradation 的表达方式

降级在 **RenderGraph 层**表达，不在渲染器里表达：

```text
L2 可用：  ComputeCullPass → 间接绘制
L2 不可用：ComputeCullPass 替换为 CpuCullPass → 直接绘制（同一份输出语义）
```

即：**同一个 Pass 契约，两个实现，按 Capability 选一个。** 渲染器主体代码零分支。

### 5. 微信小游戏 WebGPU 的硬约束（已核验 2026-12-15）

这些限制必须体现在 Capability 上，不能假定"是 WebGPU 就有全套能力"：

| 项 | 微信小游戏 WebGPU |
|---|---|
| 获取方式 | `wx.getGPU()`，不支持时返回 `undefined` → 降级 WebGL |
| 着色语言 | **仅 WGSL**，不支持 SPIR-V / GLSL |
| MRT | **不支持**，只有 `colorAttachments[0]` 生效 |
| `createRenderPipelineAsync` / `createComputePipelineAsync` | 不支持 |
| `importExternalTexture` / `timestampWrites` | 不支持 |
| Device 数量 | 只支持单个 device |
| `requiredFeatures` / `requiredLimits` | **当前无效**（不能靠它申请能力） |
| `popErrorScope` | 恒返回 `null`，错误监控只能用 `uncapturederror` 事件 |
| Device 可用时机 | 必须先 `context.configure({ device })`，在此之前不得创建资源 |
| 同一 Canvas | `getContext('webgpu')` 与 `getContext('webgl')` 不能共存 |
| 平台 | 仅 Android（微信 ≥ 8.0.79 / 基础库 ≥ 3.17.3 / Android ≥ 10.0）；iOS、鸿蒙建设中 |

**直接后果：**

- 微信 WebGPU 只能按 **L0 + 部分 L1（无 MRT）** 规划，不能依赖 MRT / 异步管线编译 / Timestamp Query。
- 错误处理必须走 `uncapturederror` 事件，不能依赖 `popErrorScope`。
- 着色器**必须是 WGSL**，这与 [ADR-0008](0008-wgsl-single-source.md) 的单一来源决策天然一致。
- 后端初始化必须先 `getGPU()` → `requestAdapter()` → `requestDevice()` → `configure()`，任何一步失败都降级 WebGL2，**且降级必须重建 Canvas 上下文**（同一 Canvas 不能共存两种上下文）。

## 理由

- WebGPU 提供的 Compute / Indirect Draw / Storage Buffer 是能力上限的差别，不是几帧的差别。锁死 WebGL2 等于主动放弃 GPU 并行计算（粒子、剔除、蒙皮、植被）。
- 微信官方已在推 WebGPU，LayaAir 等引擎已落地双管线。**跟随平台演进方向，同时保留 WebGL2 兜底**，是风险最低的路线。
- "统一 Renderer API"这个约束保住了 ADR-0002 真正想保护的东西：渲染器代码单一路径、模块边界清晰、不为功能数量牺牲架构。**代价从"维护两套渲染器"变成"维护两个薄后端"。**
- Feature Level 由 Capability 推导（而非后端名），是为了容纳"同一后端不同宿主能力不同"这个现实——微信 WebGPU 就是反例。

## 后果

### 正面

- 渲染器代码仍然只有一条路径。
- 高并行场景可获得 GPU 计算能力。
- 着色器单一来源（WGSL），与微信 WebGPU 限制天然契合。
- L0 底线保证最差情况（老设备 / iOS 微信 / Firefox Android）仍能完整运行。

### 负面 / 代价

- **必须实现两个后端**（WebGPU + WebGL2）。这是真实工作量，需要在 P1 做垂直切片验证。
- **每个 L1/L2 特性都要写降级路径**，功能数与工作量不是线性关系。
- WGSL → GLSL ES 3.00 转译存在表达力差异，需要 shader linter 在构建期拦截（见 ADR-0008）。
- 两套后端的行为一致性需要**同一套渲染一致性测试**（golden image 对比）来保证，否则会出现"WebGPU 正常 WebGL2 偏色"这类问题。
- 包体略有增加（WebGPU 后端 + WebGL2 后端 + 两套 shader 变体）。需评估并纳入运行时基础包体预算。

### 风险与缓解

| 风险 | 缓解 |
|---|---|
| WebGL2 后端成为"二等公民"，实际只在降级时跑，导致质量差 | 强制要求**所有 L0 内容在两个后端上都有 golden image 测试**；CI 中 WebGL2 路径必须与 WebGPU 路径同等验证 |
| WebGPU 驱动/实现差异导致线上花屏 | 启动时 Capability Detection + 失败自动降级；保留"强制 WebGL2"开关（项目配置 + URL 参数），线上可一键回退 |
| 微信 WebGPU 仍处早期，官方建议"充分验证后发布" | 第一阶段微信平台**默认 WebGL2**，WebGPU 作为显式开启的实验开关；真机验证通过后再转默认 |
| 降级路径写漏，线上才发现 | Feature Level 声明纳入 Schema：每个 Pass 声明 `minLevel`，构建期校验降级路径是否存在 |

## 待验证项

- Android WebView 的 WebGPU 实际可用率与最低 WebView 版本（需真机实测，不能只信 compat 数据）。
- 抖音小游戏是否提供 WebGPU（当前无官方资料，按 WebGL2 规划）。
- 微信小游戏 WebGPU 在 iOS 上的时间表（官方称"建设中"）。
- WebGPU Compatibility Mode 在低端 Android 上的实际表现。
- 两后端 golden image 一致性：色彩空间、sRGB 处理、深度精度、MSAA resolve 差异。
- 运行时基础包体增量（两个后端 + 两套 shader 变体）。

## 与 ADR-0002 的关系

ADR-0002 的**核心结论被保留**：不实现 WebGL1 降级管线，不为老旧 API 写回退。

ADR-0002 的**基线结论被替代**：渲染基线从"WebGL2 唯一"改为"L0 Feature Level 唯一 + 多后端"。WebGL2 从"唯一基线"变为"保底后端"，仍然是 L0 的参考实现和降级目标。
