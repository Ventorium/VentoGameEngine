# ADR-0022 — 2D 渲染基础：正交相机与 Sprite Batch 契约

> 状态：已生效 ｜ 日期：2026-12-16
> 关联：[ADR-0008](0008-wgsl-single-source.md)、[ADR-0015](0015-rendergraph-serialization-boundary.md)、[ADR-0018](0018-rendertarget-color-texture-export.md)、[ADR-0019](0019-renderer-l0-draw-contract.md)、[ADR-0020](0020-l0-pixel-readback-and-screenshot.md)
> 影响文档：[architecture/00-overview.md](../architecture/00-overview.md)、[architecture/01-render-target.md](../architecture/01-render-target.md)、[architecture/07-graphics-abstraction.md](../architecture/07-graphics-abstraction.md)、[roadmap.md](../roadmap.md)

## 背景

P1 要求最小可运行 2D Runtime（Sprite + Sprite Batch + 正交 Camera + 基础输入）。当前只有后端无关的 `GraphicsDevice` / RenderGraph / WebGL2 L0 绘制，尚缺 2D 坐标约定、相机投影、Sprite 顶点/批处理契约与对应着色器。若各渲染器各自决定 Y 轴、原点、UV 方向或混合顺序，后续 WebGPU / WebGL2 golden image 对比会失去统一语义。

## 决策

### 1. 包与依赖

- 新增 `@ventogame/renderer-2d`（`packages/renderer-2d/`），只依赖 `@ventogame/core`（错误/断言）与 `@ventogame/graphics`（`GraphicsDevice` / `PassEncoder` / `ShaderBindingMeta` / 句柄）；**不依赖** `packages/platform`、`packages/scene`、`packages/engine`，不按后端名分支。
- 着色器源码为 `assets/shaders/sprite-batch.wgsl`（WGSL 唯一事实来源），由构建期 `tools/build-engine-shaders.ts`（调用现有 `buildShaders`，naga 31.0.1）生成 GLSL ES 3.00 + meta 到 `dist/shaders/`；**不提交手写 GLSL、不在运行时转译**。`renderer-2d` 不直接读文件系统，接收调用方传入的生成物（`SpriteBatchShader`：vertex/fragment 代码 + `ShaderBindingMeta`）；提供纯辅助 `spriteBatchShaderFromGenerated(meta, files)` 从生成物构造。浏览器 / 小游戏打包由上层以文本/JSON 导入生成物。

### 2. 2D 坐标约定

- 世界坐标：x 向右、**y 向下**；默认 1 世界单位 = 1 逻辑像素（zoom = 1）。
- 屏幕 / 目标坐标：左上原点（与 ADR-0019 的 viewport / ADR-0020 的 readPixels 一致）。
- **正交相机 `OrthographicCamera2D`**：
  - `position {x, y}`：位于视口中心的世界点；`viewportWidth / viewportHeight` 为正逻辑像素；`zoom > 0`；`rotation` 为弧度，定义如下（相机顺时针转向使世界画面反向旋转，语义由公式唯一固定）：
    ```text
    dx = worldX - position.x
    dy = worldY - position.y
    c = cos(rotation), s = sin(rotation)
    viewX = c * dx + s * dy
    viewY = -s * dx + c * dy
    screenX = viewportWidth / 2 + viewX * zoom
    screenY = viewportHeight / 2 + viewY * zoom
    ```
  - `getViewProjectionMatrix(): Float32Array` 返回 16 个 float 的**列主序** mat4，直接作为 WGSL `mat4x4<f32>`；映射满足 `clip.x = viewX * zoom * 2 / viewportWidth`、`clip.y = viewY * zoom * 2 / viewportHeight`（即 `clip.x = 2 * screenX / viewportWidth - 1`、`clip.y = 2 * screenY / viewportHeight - 1`，屏幕左上为 `(-1,-1)`；naga 31.0.1 生成的 GLSL 会把 `gl_Position.y` 再取反，使屏幕顶部落到 WebGL 的 NDC `+1`，与 `readPixels` 左上原点行序一致）、`clip.w = 1`、`clip.z = 0`。**2026-12-16 更正**：初版误写为 `-viewY`，真实浏览器像素验证发现世界 Y 与屏幕 Y 上下颠倒；已连同 `tests/renderer-2d-camera.test.ts` 修正，真实浏览器回归由 `tools/spikes/web-2d-demo` 覆盖。
  - `worldToScreen(x, y)` / `screenToWorld(x, y)` 按上式互逆；`getVisibleBounds()` 返回视口四角反变换后的世界 AABB `{ minX, minY, maxX, maxY }`（含旋转）。
  - `resize(width, height)` 更新视口尺寸；非法参数（非正、非有限）由 `INVALID_ARGUMENT` 拒绝，不静默钳制。
- **Sprite**：
  - 世界位置 `x, y`；`width, height > 0`（世界单位）；`originX, originY ∈ [0,1]` 缺省 `0, 0`（左上角为锚点）；`rotation` 弧度缺省 0，局部偏移旋转矩阵 `x' = cos·dx - sin·dy`、`y' = sin·dx + cos·dy`（在 y 向下世界坐标中正角度为屏幕顺时针）；`tint: [r,g,b,a]` 缺省 `[1,1,1,1]`（有限数值，不静默 clamp）。
  - `uvRect` 缺省 `{ u0: 0, v0: 0, u1: 1, v1: 1 }`，遵循 WebGL2 纹理坐标约定（`v` 向上：`v0` 为 Sprite 底边，`v1` 为顶边）。四边形顶点顺序：左上 `(u0, v1)` → 右上 `(u1, v1)` → 右下 `(u1, v0)` → 左下 `(u0, v0)`（与 `tools/spikes/webgl2-pixels` 验证的 GL 纹理朝向一致；WebGPU 后端的纹理上传/坐标统一在 golden image 切片解决，不在此处按后端分支）。

### 3. Sprite Batch 管线与顶点布局

- 顶点布局 slot 0，`arrayStride = 32` 字节：
  - `shaderLocation 0` offset 0 `float32x2`：世界位置；
  - `shaderLocation 1` offset 8 `float32x2`：UV；
  - `shaderLocation 2` offset 16 `float32x4`：RGBA tint。
- 着色器（`assets/shaders/sprite-batch.wgsl`）：
  - `@group(0) @binding(0)` uniform `Globals { viewProjection: mat4x4<f32> }`（80 字节内 64 字节矩阵，只被 vertex 引用）；
  - `@group(0) @binding(1)` `texture_2d<f32>` + `@group(0) @binding(2)` `sampler`（fragment）；
  - vertex 输出 `uv` / `color` varying；fragment 输出 `textureSample(albedo, albedoSampler, uv) * color`。
- 管线固定选项：`colorFormat: 'RGBA8'`（可配置）、`depthFormat: null` 缺省（可配置）、`primitive: 'triangle-list'`、`blend: 'alpha'` 缺省、`cullMode: 'none'`；`BindGroupLayout` 条目：binding0 `uniform-buffer` visibility `['vertex']`、binding1 `texture` / binding2 `sampler` visibility `['fragment']`。
- 批处理：
  - `SpriteBatch` 拥有：`uniform` buffer（64 字节）、`vertex` buffer（`maxSpritesPerDraw * 4 * 32` 字节）、`index` buffer（`uint32`，`maxSpritesPerDraw * 6` 个索引，静态 0-based 四边形图案）、shader / layout / sampler / pipeline 句柄。
  - `SpriteBatch` **不拥有**纹理句柄（调用方拥有并负责释放）；按纹理句柄缓存 `BindGroup`（仅描述，不拥有 GL 对象）。
  - 绘制顺序严格按 `add()` 提交顺序；只在**相邻 Sprite 纹理句柄相同**时合并为一个 draw run（不重排非相邻同纹理 Sprite，避免破坏 2D 叠放顺序）；单个 run 超过 `maxSpritesPerDraw` 时按上限拆成多个 `drawIndexed`。
  - `render(pass, camera)`：写一次 UBO（当前相机 `viewProjection`），按 run 写入该 run 的顶点数据到 vertex buffer 起点（`writeBuffer`），依次 `setPipeline` / `setVertexBuffer(0, ...)` / `setIndexBuffer(..., 'uint32')` / `setBindGroup(0, ...)` / `drawIndexed(runIndices, 1, 0, 0, 0)`；不设置 viewport / scissor（由 Pass 控制）。完成后清空 pending sprites，返回本次统计 `{ sprites, batches, drawCalls, vertices, indices }`；累计统计由 `getStats()` 查询。
  - `maxSpritesPerDraw` 缺省 1024，必须为正安全整数；`sampler` 缺省 `{ filter: 'nearest', wrap: 'clamp-to-edge' }`（确定性像素与测试）；合法参数错误 `INVALID_ARGUMENT`，状态错误（如 dispose 后调用、无 pipeline/资源）`INVALID_STATE`。
  - `dispose(device?)`（或 `dispose()` 使用构造时的 device）：按依赖顺序显式 `device.destroy(...)` 自己拥有的全部句柄（pipeline / shaders / layout / buffers / sampler），清空缓存；幂等；不销毁调用方纹理。不依赖 GC。
- 纹理来自 `TextureHandle`（可包括 `RenderTarget.colorTexture`）；使用已销毁纹理时由设备 draw 时抛 `NOT_FOUND`（ADR-0019 §7），`SpriteBatch` 不提前吞掉设备错误。

### 4. 证据与测试

- Null 后端：验证 batching 执行顺序、run 合并规则（相邻同纹理合并、不同纹理/非相邻不合并、拆批）、顶点/UV/锚点/旋转计算、相机矩阵与 world/screen 互逆、统计、资源显式销毁、错误码。
- fake GL（`WebGL2GraphicsDevice`）：验证 `writeBuffer` UBO/顶点数据、`drawIndexed` 调用次数与索引数量、BindGroup/纹理/sampler 绑定、pipeline 创建与销毁无泄漏；证据等级 1。
- 真实浏览器 Sprite 像素验证（WebGL2）由后续像素 spike / golden image 切片补充；不把 fake GL 当作真实像素证据。

## 理由

- 明确世界 y 向下 + 屏幕左上原点，与 viewport / readPixels 一致，业务层无需关心 GL / WebGPU 的视口原点差异。
- 相机矩阵唯一公式与测试可让后续 WebGPU 后端、拾取、UI 命中与 golden image 使用同一坐标语义。
- 仅合并相邻同纹理 Sprite，用最小复杂度保证叠放顺序正确；性能数据需后续实测（本 ADR 不声明吞吐）。
- 着色器沿用构建期 naga 转译与 WGSL 唯一来源，不引入运行时转译或手写 GLSL。

## 后果

### 正面

- P1 2D Runtime 有可测试的相机、Sprite 与批处理层，依赖 Renderer API 而非具体后端。
- 生成物着色器可同时用于 WebGL2 与未来 WebGPU 后端（同一 WGSL）。

### 负面 / 代价

- 逐纹理切批且不重排时，交替纹理的 Sprite 会退化为多次 draw；这符合 2D 叠放语义，优化（纹理图集 / 排序策略）需单独设计并有实测数据。
- 每帧 `writeBuffer` 上传整块顶点数据（当前 run 大小），未做环形缓冲；性能需实测后再优化。
- UV `v` 向上约定与未来 WebGPU 纹理坐标方向差异需要在 golden image 切片统一处理。

### 约束

- 禁止 `renderer-2d` 按后端名分支或直接引用 `WebGL2Context` / WebGPU API。
- 禁止在 `renderer-2d` 中读取文件系统或运行时转译 GLSL；生成物由调用方注入。
- 禁止拆批时重排 Sprite 破坏提交顺序。
- 禁止默认吞掉设备抛出的资源失效错误或隐式 clamp 相机/精灵参数。

## 实现状态

- 2026-12-16：契约定稿，随 `packages/renderer-2d`、`assets/shaders/sprite-batch.wgsl`、`tools/build-engine-shaders.ts` 落地；Null / fake GL 测试覆盖（见 `tests/renderer-2d*.test.ts` 与 `examples/sprite-batch-null`）；真实浏览器像素与 WebGPU 一致性待后续切片。
- 2026-12-16：跨后端坐标/UV 约定由 [ADR-0026](0026-cross-backend-2d-coordinates-and-webgpu-device-semantics.md) 落地：`SpriteBatch` 在 `shader.language === 'wgsl'` 时对 UBO `clip.y` 行取反、顶点 UV 应用 `v'=1-v`，GLSL ES 3.00 路径保持原约定；WebGPU 后端 `writeTexture` 做行序归一化；真实 WebGL2 vs WebGPU 双后端 golden（tolerance 0）0 像素差异。
- 2026-12-16：`SpriteBatchShader` 新增可选 `language?: ShaderLanguage`（缺省 `'glsl-es-300'`，既有行为不变）；`spriteBatchShaderFromGenerated` 明确返回 `language: 'glsl-es-300'`；新增 `spriteBatchShaderFromWgsl(code, { vertexBindings, fragmentBindings, vertexEntryPoint?, fragmentEntryPoint? })`（默认入口点 `vs_main`/`fs_main`，同一 WGSL 源用于 vertex/fragment 两个 stage；空/非法参数 `INVALID_ARGUMENT` 带 hint）；`SpriteBatch` 构造解析 `shader.language ?? 'glsl-es-300'` 并原样传给两次 `device.createShader`，不做后端分支/能力探测（WGSL 入口点与语言可用性由设备校验）；`tests/renderer-2d-sprite-batch-wgsl.test.ts` 10 项（等级 1，记录型 Null 设备）；真实 WebGPU Demo 集成与 UV 约定统一仍待后续切片（`tools/spikes/webgpu-feasibility` 已实测 WGSL 源在真实 WebGPU 下编译/绘制可行）。
