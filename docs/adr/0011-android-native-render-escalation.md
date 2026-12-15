# ADR-0011 — Android 渲染路线：WebView 为第一阶段唯一路线；原生后端为长期备选（不排期）；Skia 不作为引擎渲染后端

> 状态：已生效 ｜ 日期：2026-12-15 ｜ **2026-12-15 修订：原生后端降级为"不排期的长期备选"** ｜ RenderGraph 序列化边界由 [ADR-0015](0015-rendergraph-serialization-boundary.md) 澄清
> 影响文档：[architecture/07-graphics-abstraction.md](../architecture/07-graphics-abstraction.md)、[platform/web-and-android.md](../platform/web-and-android.md)、[platform/web-advertising.md](../platform/web-advertising.md)、[roadmap.md](../roadmap.md)

## 背景

需求文档 §10 写"Android 第一阶段采用 WebView 容器"。这条本身合理，但留下两个未回答的问题：

1. **如果 WebView 性能不足怎么办？** 需求没有给出升级路径。
2. 社区里常见的建议是"换 Skia 渲染"。需要判断这条路对 VentoGame 是否成立。

## 决策

### 1. Android 第一阶段（也是当前唯一排期路线）：WebView + WebGPU（优先）/ WebGL2（降级）

Android 与 Web 端**共用同一套后端**，零额外成本：

- Android WebView 基于 Chromium，Chrome 121+ 起在 Android 12+（Qualcomm / ARM GPU）默认支持 WebGPU；Android WebView 同样从 121 起支持（**compat 数据，需真机实测确认**）。
- 因此 Android **不需要任何原生渲染代码**：WebView 里跑 WebGPU，不支持时降级 WebGL2。

这意味着 Android 在 P1–P4 与 Web 完全同构，**不引入额外风险**。

**WebView 路线的额外收益（本轮新确认）：广告能力与 Web 端同构。** Ad Placement API 会探测运行环境，检测到应用内环境时与 Google 移动广告 SDK 通信，请求并展示 AdMob 广告（前提：宿主应用集成 GMA SDK 并注册该 WebView，AdSense 代码附加 `data-admob-interstitial-slot` / `data-admob-rewarded-slot`）。因此 Android 走 WebView 时，**广告不需要额外写一套原生桥**，见 [platform/web-advertising.md](../platform/web-advertising.md) §1.2。

### 2. 原生后端（wgpu）：长期备选，**不排期**

> **2026-12-15 修订**：原决策把原生后端定位为"P5+ 的可选项"。现进一步收紧——**它不是路线图上的计划项，不占用任何里程碑**。只有触发条件全部满足时才重新评估是否启动，且需要单独决策。

**触发条件（必须全部满足才重新评估）：**

1. WebView 路径在目标机型上实测帧时间不达标（不是"感觉慢"，是 P95/P99 实测数据）；
2. 已排除可优化的引擎侧因素（draw call、overdraw、纹理尺寸、shader 复杂度、资源加载）；
3. 已排除 WebView 配置因素（硬件加速、图层、合成）；
4. 项目方接受新增一条原生工具链的维护成本，并**单独为它做一次决策**。

**架构上现在就必须留的口子（这部分不变，仍然有效）：**

```text
JS 侧（WebView / QuickJS）
  游戏逻辑（TS） + RenderGraph 构建
        │
        │  批量字节流（不是逐调用桥接）
        ▼
Native 侧
  wgpu（Vulkan 优先 → OpenGL ES 3.x 降级）
        │
        ▼
  Android Surface
```

**为了保留这条路径，Renderer API 从第一天起必须满足：**

- **命令式、可序列化、无回调。** 渲染指令要能编码成紧凑字节流，不能依赖 JS 闭包或回调。
- 资源用句柄（handle）引用，不传 JS 对象。
- RenderGraph 描述是纯数据，可整体传给原生侧重建。**（已被 [ADR-0015](0015-rendergraph-serialization-boundary.md) 澄清：只需命令流可序列化；Pass 编排是 JS 控制逻辑。）**
- 着色器是 WGSL（与 wgpu 原生一致，见 [ADR-0008](0008-wgsl-single-source.md)），**不需要转译**。

> 这条约束现在不产生额外工作量（本来就应该这样设计），但如果先写成"回调满天飞"的渲染器，将来真要走原生路线就得整体重写。**这是本 ADR 最重要的现实意义——它是一个"不写错"的约束，而不是一个"要做"的计划。**

**原生后端选型：wgpu（Rust）**

| 理由 | 说明 |
|---|---|
| Vulkan 优先 + GLES 降级 | wgpu 原生支持 Vulkan / Metal / DX12 / OpenGL（GL ES 3.0+） |
| 着色语言一致 | wgpu 用 WGSL，与 WebGPU 同一语言，与 ADR-0008 一致 |
| 与已有 Rust 工具链一致 | 项目已用 Rust 写 WASM 模块（ADR-0003），工具链复用 |
| 许可证 | Apache-2.0，需登记到 AGENTS.md §7 |

**代价（必须诚实评估）：**

- 需要**第二套渲染后端实现**（Rust）。虽然渲染器主体仍在 JS 侧（只发指令），但资源管理、管线状态、RenderGraph 执行都要在原生侧重写一遍。
- 需要 JNI + 字节流编解码 + 内存共享方案。
- 需要 Android NDK 构建链与真机调试流程。
- 微信/抖音小游戏**用不了**这条路径（它们只能用平台自己的 WebGL2/WebGPU），所以这是**单平台收益**。

**因此：这不是路线图上的计划项，不占用任何里程碑。** 在有实测数据证明必要之前，不投入，也不为它预留工期。

### 3. Skia 不作为引擎渲染后端

**结论：不采用。** 理由如下：

**① 定位不匹配。** Skia 是 **2D 光栅化 / 矢量绘制库**，核心模型是 immediate-mode 画布（`SkCanvas` + `SkPaint` + `SkPath`）。VentoGame 需要的是 3D 管线、PBR、阴影贴图、后处理链、RenderGraph。用 Skia 做这些是逆着它的设计走，Skia 的 GPU 后端（Ganesh / Graphite）虽然支持 Vulkan/GL，但服务的是"2D 图形绘制"，不是"实时渲染管线"。

**② 体积与轻量原则冲突。** Android 系统虽然内置 Skia，但**系统的 Skia 静态链接进系统图形模块，符号不对外导出，头文件也不在 NDK 里**——NDK 只提供 EGL、GLES、Vulkan、log 等标准库，没有 `SkCanvas`、`SkPaint`。想用必须**自己编译一份**随包分发。公开实战记录显示 arm64 静态库：全量 + 调试符号十余 MB，全量低符号六七 MB，裁剪模块低符号三 MB 左右（**二手资料，需实测**）。这对"运行时尽可能轻量"是直接冲突。

**③ 官方自己承认的驱动风险。** Skia 官方 Vulkan 文档明确写道：*"many Vulkan drivers have bugs that Skia triggers for which we have no workaround"*。把引擎渲染底座押在这上面，与"必须真机验证"的要求叠加，风险收益不划算。

**④ 换 Skia 不解决真瓶颈。** WebView 路径的性能瓶颈通常不是光栅化库本身，而是：JS ↔ Native 桥接开销、WebView 合成与图层、draw call 提交开销、纹理上传、GC 压力。**换光栅化库不动这些环节。** 真正解决要靠减少提交批次、降低 overdraw、用 GPU 计算卸载，以及必要时整体走出 WebView（即 §2 的原生后端）。

**⑤ Skia 有合理位置，但不是这里。** Skia 适合做**文字与矢量光栅化**——glyph atlas、矢量 UI、程序化图形。这正是引擎缺失的 `packages/text` 能力，且与"Canvas 2D 作为纹理上传源"是同一个位置（见 [01-render-target.md](../architecture/01-render-target.md) §2.3）。

**决策：**

- **不把 Skia 作为引擎渲染后端**（不作为 WebView 的替代，不作为原生后端）。
- **Skia 仅作为"文字/矢量光栅化源"的候选后端之一**，且只在将来真的走原生 Android 路线（§2）时才可能引入；引入前必须单独评估体积并登记到 AGENTS.md §7。
- 在 Web / 小游戏上，文字与矢量光栅化优先用 Canvas 2D（平台已有，零体积成本）。

## 理由

- Android WebView 已支持 WebGPU，第一阶段与 Web 完全同构，**不引入额外风险**——这是最重要的判断：不需要现在为"性能不足"做任何架构妥协。
- **WebView 路线还让广告能力与 Web 端同构**（Ad Placement API + GMA SDK），不需要额外的原生广告桥。这是选 WebView 的又一条实际收益。
- 真正的架构动作只有一个：**Renderer API 保持命令式、可序列化、无回调**。这不增加当前工作量，但保住了未来的选择权。
- Skia 评估结论是"不适合做渲染后端，但适合做文字光栅化"，避免了"为了性能换掉整个渲染底座"这种代价极高、收益可疑的路线。

## 后果

### 正面

- Android 前期零额外成本（渲染与广告都与 Web 同构）。
- 升级路径清晰且有明确触发条件，避免"因为担心性能而提前过度设计"。
- Renderer API 的可序列化约束让未来多一种选择。

### 负面 / 代价

- Renderer API 的"可序列化、无回调"约束会限制一些便利写法（例如不能用闭包做绘制回调），需要在一开始就贯彻。
- 如果最终真的需要原生后端，工作量很大（第二套后端 + NDK 工具链 + 真机调试），且只有 Android 单平台收益。
- 文字渲染在没有 Canvas 2D 的原生环境下需要另找方案（Skia 或自写光栅化）。
- **WebView 路线意味着 Android 的性能上限受 WebView 约束**——这是明确接受的代价，换来的是零额外工具链与零额外风险。

### 风险与缓解

| 风险 | 缓解 |
|---|---|
| WebView WebGPU 实际不可用或性能差 | 真机实测优先；不可用则降级 WebGL2（同一套代码） |
| 过早投入原生后端 | **不排期**；触发条件写死：必须先有实测数据 + 排除引擎侧因素 + 单独决策 |
| Renderer API 写成回调式，将来需重写 | AGENTS.md 红线明确"渲染指令必须可序列化"；code review 检查 |
| 误把 Skia 当成 WebView 的性能替代 | 本 ADR 明确否定；评审时引用 |
| WebView 性能成为瓶颈但没人测 | P5 验收要求在目标机型上留下 WebView 路径的 P95/P99 帧时间基线，作为将来判断的唯一依据 |

## 待验证项

- Android WebView WebGPU 的真机可用率与最低版本（必须实测，不能只信 compat 数据）。
- WebView 路径在目标机型上的 P95/P99 帧时间基线（作为是否需要重新评估原生路线的唯一依据）。
- Android WebView + GMA SDK 注册路径的实测（`data-admob-interstitial-slot` / `data-admob-rewarded-slot` 在 WebView 内是否正常生效）。
- Skia 裁剪后的实际体积（仅在将来考虑用于文字光栅化时）。
- wgpu 在 Android 上的 Vulkan / GLES 降级行为（仅在真正启动原生路线时验证）。
- JS ↔ Native 字节流桥接的实际开销（仅在真正启动原生路线时验证）。
