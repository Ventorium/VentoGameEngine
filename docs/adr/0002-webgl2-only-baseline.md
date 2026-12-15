# ADR-0002 — WebGL2 作为唯一渲染基线，不做 WebGL1 降级

> 状态：**已被 [ADR-0007](0007-unified-renderer-multi-backend.md) 替代**（2026-12-15）｜ 原日期：2026-12-14
> 影响文档：[architecture/01-render-target.md](../architecture/01-render-target.md)、[platform/](../platform/)

> **替代说明（2026-12-15）**：本 ADR 的"WebGL2 唯一基线"结论被 ADR-0007 替代为"统一 Renderer API + 多后端（WebGPU 优先，WebGL2 降级）+ Feature Level"。
>
> **仍然有效的部分：** 不实现 WebGL1 降级管线；WebGL2 是 L0 Feature Level 的参考实现与保底后端；不为老旧 API 写回退。
> **被替代的部分：** "WebGL2 是唯一渲染基线"——WebGPU 已成为可用基线，且微信小游戏已正式提供 WebGPU。
>
> 下文保留为历史记录，实现时以 ADR-0007 为准。

## 背景

原始方案写"2D 渲染：WebGL；3D 渲染：WebGL"，没有明确版本。WebGL1 与 WebGL2 的能力差距对引擎架构影响很大：

| 能力 | WebGL1 | WebGL2 |
|---|---|---|
| VAO | 扩展 | 内建 |
| Uniform Buffer Object | 扩展 | 内建 |
| Texture Array | 扩展 | 内建 |
| 深度纹理 | 扩展 | 内建 |
| MRT（多渲染目标） | 扩展 | 内建 |
| GLSL ES 版本 | 1.00 | 3.00 |
| 非 2 的幂纹理 mipmap / repeat | 受限 | 完整 |

环境系统需要 UBO 一次性更新全局参数；阴影需要深度纹理；后处理可能需要 MRT。这些在 WebGL1 都要走扩展，且扩展可用性在小游戏与老 WebView 上不可控。

## 决策

**WebGL2 是唯一渲染基线。不实现 WebGL1 降级管线。**

- 初始化时 `getContext('webgl2')`，失败则抛出明确错误并给出平台说明。
- 着色器统一 GLSL ES 3.00。
- 依赖 WebGL2 内建能力（VAO / UBO / 深度纹理 / Texture Array / MRT），不写扩展回退。

## 理由

- 维护两套管线会直接违反"不允许为了功能数量牺牲模块边界"和"轻量"原则，Shader 与渲染器代码都要双写。
- 目标平台的 WebGL2 覆盖已经足够：现代浏览器与 Android WebView 普遍支持；微信小游戏在 iOS 高性能+ 模式下 WebGL2 全版本支持（普通高性能模式需 iOS 15+）。
- 放弃极少数不支持 WebGL2 的设备，换来架构与性能上的显著简化。

## 后果

### 正面

- 渲染代码单一路径，Shader 统一 ES 3.00。
- 可直接用 UBO / 深度纹理 / MRT / Texture Array。
- 包体更小（无回退分支与扩展探测代码）。

### 负面 / 代价

- 老旧设备无法运行。需要在项目说明中明确标注最低要求。
- 微信小游戏 iOS 普通高性能模式下 WebGL2 需 iOS 15+，iOS 14 及以下会缺失 —— 这部分用户必须靠开通高性能+ 模式覆盖，否则无法运行。
- **必须在真机验证** WebGL2 上下文创建成功率（微信 Android/iOS 真机、抖音真机、Android WebView）。

### 风险与缓解

风险：微信小游戏 iOS 低版本占比超预期。

缓解：优先申请开通 iOS 高性能模式 + 高性能+ 模式；发布前在小游戏数据助手查看机型分布；若覆盖不足，再评估是否需要 WebGL1 降级（届时走新 ADR）。

## 待验证项

- 微信小游戏 Android 真机 WebGL2 可用率（待真机测试）。
- 抖音小游戏 WebGL2 支持情况（待核验官方文档）。
- Android WebView 最低支持的 WebGL2 版本（待核验）。
