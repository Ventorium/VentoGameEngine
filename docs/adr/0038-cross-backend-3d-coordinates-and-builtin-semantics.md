# ADR-0038 — 3D 跨后端坐标/剔除修正与 builtin 语义双后端统一

> 状态：已生效 ｜ 日期：2026-12-17
> 关联：[ADR-0019](0019-renderer-l0-draw-contract.md)（§6 builtin 语义来源）、[ADR-0026](0026-cross-backend-2d-coordinates-and-webgpu-device-semantics.md)（2D 跨后端坐标补偿，本 ADR 与之对称）、[ADR-0037](0037-p6-3d-foundation.md)（3D 基础，本 ADR 修正其"未验证"遗留项）
> 影响文档：[architecture/07-graphics-abstraction.md](../architecture/07-graphics-abstraction.md)、[roadmap.md](../roadmap.md)、`docs/adr/README` 索引（`docs/README.md`）

## 背景

2026-12-17 的独立审查发现两处**可预判的跨后端行为分歧**（非仅"缺测试"）：

1. **3D 在 WebGL2 上下镜像 + 背面剔除反向**：`@ventogame/renderer-3d` 的 `math3d.mat4Perspective` 采用 WebGPU 风格 NDC（y=+1 顶部、z∈[0,1]），`mesh-lit.wgsl` 直接用 `viewProjection * world` 得 clipPosition。naga 31.0.1 为 GLSL ES 3.00 生成 `gl_Position.yz = vec2(-y, z*2-w)`（固定 Y 翻转 + Z 重映射），而 WebGL2 `pass-encoder.ts` 又固定 `frontFace(CCW)`；3D 没有像 2D（ADR-0026）那样为着色器变体做补偿。结果是同一 3D 场景在 WebGL2 上 Y 镜像，且 Y 翻转反转三角形绕序使默认 `cullMode:'back'` 把正面剔除。ADR-0037 §"跨后端深度/屏幕朝向限制"仅写"未验证"，但按 ADR-0026 已验证的 2D 结论这是可预判的失败。
2. **builtin 语义与 WebGPU 原生相反**：ADR-0019 §6 / 07 §13 规定 `vertex_index` 在索引绘制时等于索引值（**不含** `baseVertex`）、`instance_index` 是从 0 起（**不含** `firstInstance`），这是 GLSL ES 3.00 的原生语义。但 WebGPU 原生 `drawIndexed` 会把 `baseVertex` 加到 `vertex_index`、`firstInstance` 加到 `instance_index`；G4b-2a 的 `webgpu/pass-encoder.ts` 把二者原样传给原生 draw，违反契约。任何在非零值下使用这两个 builtin 的 shader 在两个后端结果不同。

## 决策

### 1. 3D 坐标补偿：GLSL 变体 flip clip.y 行（与 2D 对称）

差异绑定在 `MeshLitShader.language` 着色器变体上，渲染器不读 `device.backend`：

- **`'wgsl'`（原生 WebGPU）**：`SceneGlobals.viewProjection` 原样写入（相机已是 WebGPU NDC，y=+1 顶部）。
- **`'glsl-es-300'`（WebGL2，naga 产物）**：写 UBO 前对 `viewProjection` 的 clip.y 行取反（列主序 `m[1]`、`m[5]`、`m[9]`、`m[13]`），见 `renderer-3d/material.ts:flipClipYRow`。
  - 效果一：抵消 naga 的 `gl_Position.y = -y`，3D 场景不再上下镜像；
  - 效果二：数据层 flip（det<0）与 naga 的 Y 翻转（det<0）叠加使绕序 net det>0，后端固定 `frontFace(CCW)` + `cullMode:'back'` 正确保留正面。
- `flipClipYRow` 返回新数组，不修改相机矩阵；Z 重映射仍由 naga 负责（相机 z∈[0,1] → GL z∈[-1,1]），引擎不做运行时 Z 变换。
- 与 ADR-0026 的 2D 方案**对称但变体相反**：2D 相机输出 GL 约定（clip.y=-1 顶部）故翻 WGSL 变体；3D 相机输出 WebGPU 约定（clip.y=+1 顶部）故翻 GLSL 变体。

### 2. builtin 统一到既有 GLSL 契约：WebGPU 偏移仿真

维持 ADR-0019 §6 的引擎契约不变（`vertex_index` 不含 `baseVertex`、`instance_index` 从 0 起），让 WebGPU 后端对齐，而非改契约：

- `webgpu/pass-encoder.ts` 的 `drawIndexed(indexCount, instanceCount, firstIndex, baseVertex, firstInstance)`：原生 `drawIndexed` 的 `baseVertex` / `firstInstance` **归零**传入；改为在 draw 时把 `baseVertex * arrayStride` 加到 vertex-step 属性的 `setVertexBuffer` 偏移、`firstInstance * arrayStride` 加到 instance-step 属性偏移（与 WebGL2 `applyVertexInputs` 同公式）。
- `draw(vertexCount, instanceCount, firstVertex, firstInstance)`：`firstVertex` 保留原生（契约：非索引 `vertex_index = firstVertex + i`，与 WebGPU 原生一致）；`firstInstance` 归零 + instance-step 偏移仿真。
- `firstIndex` 始终原样传原生。
- 结果：两后端 shader 内的 `vertex_index` / `instance_index` 在非零 `baseVertex` / `firstInstance` 下取值一致，且都符合 ADR-0019 §6。引擎内现有 shader（`sprite-batch` 用 draw、`mipmap-blit` 用 `draw(3,1,0,0)`、`mesh-lit` 用 `drawIndexed(...,0,0,0)`）本就全零，零回归。

## 理由

- 3D 补偿沿用 ADR-0026 已用真实浏览器验证过的"着色器变体承载坐标差异"机制，保持渲染器不按后端名分支、WGSL 单一事实来源、无运行时转译。
- builtin 统一到 GLSL 语义是唯一对现有代码零破坏的方向：WebGL2 的 `gl_VertexID`/`gl_InstanceID` 是硬件内置、无法注入偏移；WebGPU 可主动放弃原生偏移、改用属性缓冲偏移仿真达成同语义。
- 两项修复都只在数据层 / 后端适配层，不改 Renderer API 与命令流契约。

## 后果

### 正面

- 3D 场景在 WebGL2 不再镜像、剔除方向正确（fake GL + 真实 naga GLSL 的 UBO 字节级断言）。
- WebGL2 / WebGPU 的 builtin 语义统一，补了 fake 双后端同公式偏移仿真用例。
- 相关单测：`tests/renderer-3d-renderer.test.ts`（+4）、`tests/webgpu-draw.test.ts`（归零/偏移断言更新 + 2 项双后端契约）。

### 负面 / 约束（证据等级）

- 等级 1 证据：fake GL + 真实 naga GLSL/meta 的 UBO 字节断言、绕序 det 推导；fake WebGPU + fake GL 的属性偏移断言。
- **2026-12-17 已补等级 2 证据**：`assets/shaders/builtin-probe.wgsl`（WGSL 唯一事实来源）+ `examples/web-gpu-demo/advanced-suites.ts` + `tools/spikes/web-gpu-demo/run.ts` 在真实 headless Chrome WebGPU+WebGL2 上跑 5 项新检查：3D 与 builtin 两套 160×160 图像分别 `mismatchPixels:0`/`maxChannelDelta:0`，hash 两后端相同（3D `77be7c916fa74929`，builtin `8b919e7f280adfe4`）；3D 中心像素 `[255,13,13,255]` 证明正面/深度正确；builtin 探针以非零 `firstIndex=2 / baseVertex=4 / firstInstance=2` 绘制带前缀顶点/索引/实例缓冲的 3 实例四边形，绿色通道 `0/128/255` 证明 `instance_index` 从 0 起，红色通道列中心 `99/85/95` 证明 `vertex_index` 不含 `baseVertex`，蓝色通道 `64/128/191` 证明 instance-step 属性缓冲按 `firstInstance` 偏移；原生直传或漏偏移的实现都会像素失败。仍不等于其他驱动或真机。
- WebGPU 放弃原生 `baseVertex`/`firstInstance` 的参数直传，改为每次 draw 重绑顶点缓冲以应用偏移，理论上增加 draw-time 的 `setVertexBuffer` 调用；性能影响未实测，不得据"应该更快/更慢"下结论。

## 实现状态

- 2026-12-17：`renderer-3d/material.ts` 新增 `flipClipYRow`；`renderer.ts` 依 `shader.language==='glsl-es-300'` 写 UBO 前 flip；`sceneUniformBytesFromScene(scene, language?)` 增补可选语言参数。`webgpu/pass-encoder.ts` builtin 归零 + 偏移仿真。测试：`bun test tests/renderer-3d-renderer.test.ts`（12 pass）、`bun test tests/webgpu-draw.test.ts`（46 pass）。
