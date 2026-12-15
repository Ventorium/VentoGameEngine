# ADR-0001 — RenderTarget 作为核心渲染抽象

> 状态：已生效 ｜ 日期：2026-12-14 ｜ 决策者：项目负责人 + Agent
> 影响文档：[architecture/01-render-target.md](../architecture/01-render-target.md)

## 背景

原始方案把画布分为"上屏画布"和"离屏画布"两类，隐含了"离屏 = OffscreenCanvas"的假设。

这个假设有两个问题：

1. **概念错位。** 离屏绘制是目的，不是技术。WebGL 的离屏实现是 `Framebuffer + Texture`；Canvas 2D 的离屏实现才是普通临时 Canvas 或 `OffscreenCanvas`。以 WebGL 为渲染基线的引擎，用 OffscreenCanvas 表达离屏是走错了路。
2. **扩展性差。** 后处理、光照、阴影、3D 渲染都需要"渲染到纹理，再作为输入被下一阶段采样"。OffscreenCanvas 无法零拷贝地进入 WebGL 管线（需要 readPixels/texImage2D 往返），也没有格式、MSAA、mipmap 控制。

## 决策

**以 WebGL RenderTarget（Framebuffer + Texture）为核心抽象。不把上屏/离屏作为架构概念。**

- 屏幕（默认帧缓冲）只是 `RenderTarget` 的一个实现 `ScreenRenderTarget`。
- 离屏渲染统一用 `TextureRenderTarget`（FBO + Texture）。
- `OffscreenCanvas` / 临时 Canvas 降级为**纹理上传源**（Canvas 2D 光栅化产物），不进入渲染目标体系。
- 渲染管线用 RenderGraph 表达，Pass 之间通过 RenderTarget 传递数据。

## 理由

- 后处理、光照、阴影、3D 都能自然表达为 Pass 图，不需要额外的适配层。
- 屏幕与离屏走同一套代码路径，减少分支与 bug 面。
- GPU 资源可精确估算、可纳入内存预算、可显式销毁。
- 避开小游戏平台 `OffscreenCanvas` 能力不一致的问题。

## 后果

### 正面

- 渲染管线表达力强，未来加延迟渲染、MRT、立方体阴影不需要重构。
- 资源生命周期统一管理。
- 混合渲染（Sprite + Shader + Particle + 3D）有清晰的落位。

### 负面 / 代价

- 必须自己管理 FBO 生命周期，不能依赖 Canvas 提供的便利。
- 需要实现 RenderGraph 与 Transient 资源复用，有一定前期投入。
- 开发期需要 RenderTarget 泄漏检测工具。

### 约束

- 禁止在渲染器里出现 `if (isOffscreen)` 分支。
- 禁止用 OffscreenCanvas 承载后处理中间结果。
- 所有 RenderTarget 必须登记到 GPU Resource Manager。

## 被替代的方案

- **方案 A（否决）**：上屏 Canvas + OffscreenCanvas 二分。离屏结果进 WebGL 需往返拷贝，且平台能力不一致。
- **方案 B（否决）**：Canvas 2D 作为主渲染后端。无法支撑 3D、Shader 效果与后处理。
