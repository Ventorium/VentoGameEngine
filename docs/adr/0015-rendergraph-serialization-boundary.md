# ADR-0015 — RenderGraph 的序列化边界：命令流可序列化，Pass 编排属于引擎控制逻辑

> 状态：已生效 ｜ 日期：2026-12-15
> 澄清/修正 [ADR-0011](0011-android-native-render-escalation.md) §2 中「RenderGraph 描述是纯数据」的表述
> 影响文档：[architecture/01-render-target.md](../architecture/01-render-target.md)、[architecture/07-graphics-abstraction.md](../architecture/07-graphics-abstraction.md)

## 背景

ADR-0011 为未来 Android 原生 wgpu 后端定下「不写错」的约束：

- 渲染指令必须命令式、可序列化、无回调；
- 资源用句柄（handle）引用，不传 JS 对象；
- **RenderGraph 描述是纯数据，可整体传给原生侧重建**。

P1 渲染基础层落地 `RenderPass.execute(ctx)` 与由 `RenderTarget` 引用组成的 Pass 图后，出现了两种读法：

1. 若「RenderGraph 描述」也必须整体序列化，那么 Pass 的 `execute` 闭包、`RenderContext` 里的 device/encoder 对象引用、`RenderTarget` 对象本身都必须改造成数据 + ID + 解释器。这是一套完整的 Pass 解释器，当前没有 2D/3D 渲染器时引入它的成本很高。
2. 若「渲染指令」只指命令流，则 Pass 编排是 JS 侧的引擎控制逻辑，只有命令流需要可序列化。

两者对「未来原生后端不用重写」的初衷是一样的：真正跨边界的是 GPU 命令，不是 Pass 的 TS 实现函数。

## 决策

### 1. 可序列化的是命令流

Renderer API 的 `FrameEncoder` / `PassEncoder` 命令（绑定 RenderTarget、Clear、setPipeline、setBindGroup、setVertexBuffer、setIndexBuffer、draw / drawIndexed、setViewport、setScissorRect）是**唯一必须可序列化的产物**：

- 不得依赖 JS 回调或平台对象；
- 资源与渲染目标用稳定句柄 / ID 引用；
- 能编码为字节流，供未来原生后端消费。

### 2. Pass 编排是 JS 侧引擎控制逻辑

`RenderPass` 的执行实现（TS 函数）、`RenderContext`、RenderGraph 的构建与调度在 JS 侧运行，可以持有闭包与引擎对象。它们**不是渲染指令**，不进入序列化产物。

> 修正 ADR-0011：**JS 侧（游戏逻辑 + RenderGraph 构建 + Pass 执行）产出可序列化的命令流；原生侧消费命令流，不需要重建 Pass 闭包。**
> ADR-0011 其余约束（命令式、无回调、资源用句柄、WGSL、L0 底线等）全部保留。

### 3. 命令流中的 RenderTarget 必须用 ID 引用

命令/描述参数中的 RenderTarget 引用使用 `RenderTargetId`，不得把 `RenderTarget` 实例编码进序列化命令流。`RenderTarget` 实例只用于创建、resize、destroy 与元数据查询，属于资源管理层。

### 4. RenderGraph 内部可以使用对象引用

RenderGraph 的 Pass 描述在依赖推导时可以使用引擎内部的 `RenderTarget` 实例；但任何进入命令流的目标 / 资源引用都必须落到稳定 ID / 句柄。

## 理由

- 原生后端路径里 JS 仍然运行（WebView / QuickJS）：由 JS 构建 RenderGraph 并编码命令，原生侧只执行 GPU 命令。**闭包不跨边界，命令流跨边界。**
- 保留命令流的可序列化就保住了「将来走原生后端不用整体重写」的核心收益。
- 强制 Pass 图本身也可解释化会在引擎尚无 2D/3D 渲染器时引入大量命令描述符设计与维护成本，优先级倒置。
- 资源对象与命令引用分离，避免 RenderTarget 的生命周期方法进入命令流。

## 后果

### 正面

- RenderGraph 可以用 TS 写任意 Pass 编排逻辑，AI 与人类都容易理解和修改。
- 命令流保持数据化，未来原生后端只需替换命令执行器。

### 负面 / 代价

- 「RenderGraph 描述纯数据」这个更强的保证被放弃；原生侧若需要理解 Pass 结构做优化，需要额外描述或直接看命令流。
- 需要持续审计「命令流不得使用对象 / 闭包」，防止新 API 破坏边界。

### 约束

- 禁止在 FrameEncoder / PassEncoder 的命令参数里传 JS 回调或平台对象。
- RenderTarget 实例不得进入序列化命令流。
- 若未来要跨边界传 Pass 图本身，必须另立 ADR，不得悄悄扩展本例外。

## 实现状态

- 2026-12-15：`PassDesc.targets` 已迁移为 `readonly RenderTargetId[]`；Null 后端按 id 解析并校验目标归属，未知 / 跨设备 / 已销毁 id 返回 `NOT_FOUND`；RenderTargetId 与资源句柄进程内全局唯一、永不复用。命令流不再携带 RenderTarget 实例。
