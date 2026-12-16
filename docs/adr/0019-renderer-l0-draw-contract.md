# ADR-0019 — Renderer API L0 绘制语义契约（视口坐标、固定状态、顶点输入与绑定解析）

> 状态：已生效 ｜ 日期：2026-12-16
> 关联：[ADR-0007](0007-unified-renderer-multi-backend.md)、[ADR-0015](0015-rendergraph-serialization-boundary.md)、[ADR-0017](0017-frame-lifecycle-and-target-liveness.md)、[ADR-0018](0018-rendertarget-color-texture-export.md)
> 影响文档：[architecture/07-graphics-abstraction.md](../architecture/07-graphics-abstraction.md)、[roadmap.md](../roadmap.md)

## 背景

G2b 已落地 WebGL2 的资源与管线（buffer / texture / sampler / shader / program / BindingPlan / BindGroup / FBO RenderTarget），但绘制路径尚未实现。绘制语义中存在若干必须**跨后端统一**、且无法从现有文档推出的约定：

- viewport / scissor 的原点在 WebGPU（左上）与 WebGL2（左下）不同；
- `BlendMode` / `CullMode` / `depthTest` / `depthWrite` 只声明了枚举，没有对应的 GL 状态与公式；
- `VertexFormat` 中整数格式（`uint8x4` / `uint16x2` / `uint16x4`）没有规定走浮点还是整数属性通道；
- WebGL2 / GLES 3.0 没有 `baseVertex` / `firstInstance`，07 §13 已定稿用属性指针偏移仿真；
- 索引缓冲 `offsetBytes` 的对齐要求（WebGL2 规范：必须是索引类型字节数的整数倍，否则 `INVALID_OPERATION`）需要在 API 层统一拒绝；
- BindGroup 是纯描述、在 draw 时解析；目标 resize / destroy 对已创建 BindGroup 的语义需要明确。

这些约定同时约束 WebGL2 参考实现与未来的 WebGPU 后端，因此以 ADR 固化。

## 决策

### 1. 视口与裁剪坐标

- `setViewport(x, y, width, height)` 与 `setScissorRect(x, y, width, height)` 使用**当前 Pass 写目标的像素坐标，原点在左上角**（与 WebGPU 一致）。
- WebGL2 后端在调用 GL 时换算：`glY = targetHeight - y - height`，分别用于 `gl.viewport` 与 `gl.scissor`。
- 每个 Pass 开始时视口重置为整个目标 `(0, 0, width, height)`，裁剪测试关闭；调用 `setScissorRect` 后开启裁剪测试。超出目标范围的值允许传入，由 GL 裁剪；参数校验沿用现有规则（viewport 宽高 > 0，scissor 宽高 ≥ 0，均为有限数字）。
- Pass 进行中允许对写目标调用 `resize()`：后续 `setViewport` / `setScissorRect` 按目标**当时**的高度换算；WebGL2 在下一次绘制前把帧缓冲重绑到 resize 后的新 FBO（旧 FBO 已随 resize 释放）。目标在 Pass 中被 `destroy()` 后，后续操作按其失效处理（`NOT_FOUND`）。
- 纹理采样原点与像素回读坐标的跨后端统一不在本 ADR 范围内（属 G2d / golden image 工作）。

### 2. Pass 开始与清除

- `beginPass` 按目标解析并绑定帧缓冲（屏幕目标为默认帧缓冲，离屏目标为其 FBO），应用第 1 条的默认状态，然后执行 clear。
- clear 仅对 `PassDesc` 中提供的字段生效：`clearColor` → `COLOR_BUFFER_BIT`，`clearDepth` → `DEPTH_BUFFER_BIT`，`clearStencil` → `STENCIL_BUFFER_BIT`。
- 清除时颜色掩码视为全开；若提供 `clearDepth`，临时将 `depthMask` 置为 `true` 后恢复。`clearStencil` 使用默认模板掩码。
- `clearColor` 必须是 4 个有限数字组成的有值数组（Indexed）；非数组 / `null` / 稀疏数组由共享 `assertClearColor` 报 `INVALID_ARGUMENT`，Null 与 WebGL2 一致，不得泄漏 `TypeError` 或把 `undefined` 送入 GL。
- Pass 的 `targets` 校验与 Null 一致：至少一个、不重复、必须属于当前设备且未销毁（`NOT_FOUND`）、数量不超过 `caps.mrt`（缺失报 `CAPABILITY_UNAVAILABLE`）。L0 的 `caps.mrt === 1`。

### 3. 管线固定状态

`PipelineDesc` 的默认值与 WebGL2 状态映射如下；固定状态在 `setPipeline` 时应用。

| 字段 | 缺省值 | WebGL2 状态 |
|---|---|---|
| `primitive` | `'triangle-list'` | `TRIANGLES` / `TRIANGLE_STRIP` / `LINES` / `POINTS` |
| `blend` | `'none'` | `'none'`：关闭 `BLEND`；`'alpha'`：开启 `BLEND`，`blendEquation(FUNC_ADD)`，`blendFuncSeparate(SRC_ALPHA, ONE_MINUS_SRC_ALPHA, ONE, ONE_MINUS_SRC_ALPHA)`；`'additive'`：开启 `BLEND`，`blendEquation(FUNC_ADD)`，`blendFuncSeparate(SRC_ALPHA, ONE, ONE, ONE)` |
| `cullMode` | `'none'` | `'none'`：关闭 `CULL_FACE`；`'back'` / `'front'`：开启 `CULL_FACE` 并 `cullFace(BACK / FRONT)` |
| `depthTest` | `false` | 开启 / 关闭 `DEPTH_TEST`；开启时 `depthFunc(LESS)` |
| `depthWrite` | `true` | `depthMask(depthWrite)` |

- 正面绕序固定为 **逆时针（CCW）**，后端显式设置 `frontFace(CCW)`。
- `resolvePipelineOptions` 输出规范化后的 `depthTest` / `depthWrite`，Null 与 WebGL2 共用同一份默认值。
- 管线格式与当前目标格式的匹配校验不在本轮范围；后端不据此拒绝绘制。

### 4. 顶点输入

- `VertexFormat` → GL 属性通道映射：

| VertexFormat | 通道 | size | type | normalized |
|---|---|---|---|---|
| `float32` | `vertexAttribPointer` | 1 | `FLOAT` | false |
| `float32x2` | `vertexAttribPointer` | 2 | `FLOAT` | false |
| `float32x3` | `vertexAttribPointer` | 3 | `FLOAT` | false |
| `float32x4` | `vertexAttribPointer` | 4 | `FLOAT` | false |
| `uint8x4` | `vertexAttribIPointer` | 4 | `UNSIGNED_BYTE` | —（整数属性） |
| `uint16x2` | `vertexAttribIPointer` | 2 | `UNSIGNED_SHORT` | —（整数属性） |
| `uint16x4` | `vertexAttribIPointer` | 4 | `UNSIGNED_SHORT` | —（整数属性） |

- `stepMode: 'vertex'` → `vertexAttribDivisor(location, 0)`；`'instance'` → `vertexAttribDivisor(location, 1)`。
- 整数格式在 shader 中对应整数顶点输入（如 `uvec4` / `uvec2`），不得按归一化浮点解释。当前管线不反射 shader 顶点属性类型，调用方必须保证声明的 `VertexFormat` 与 shader 输入类型一致（属性类型一致性校验不在本轮范围）。
- 每顶点 / 每实例属性指针的基础偏移为 `setVertexBuffer.offsetBytes + attribute.offset`，再叠加第 6 条的仿真偏移；`arrayStride` 取管线声明值。
- 管线声明的属性位置必须在每次 draw 时与当前管线一致；上一管线启用而当前管线未使用的位置必须关闭。
- draw 前所有管线声明的 vertex buffer 槽位必须已绑定，容量校验沿用 Null 实现的规则（`offsetBytes + (first + count - 1) * arrayStride + maxAttributeEnd <= buffer.size`）。

### 5. 索引缓冲与绘制调用

- `setIndexBuffer(buffer, format, offsetBytes)` 的 `offsetBytes` 必须是索引类型字节数的整数倍（`uint16` → 2，`uint32` → 4），否则 `INVALID_ARGUMENT`。Null 与 WebGL2 一致执行该规则（WebGL2 规范对未对齐的 `drawElements` 偏移报 `INVALID_OPERATION`，引擎在 API 层提前拒绝）。
- `draw`（非索引）：
  - draw 前校验与 Null 一致：管线已设置、bind group 槽位齐全、vertex buffer 槽位齐全、参数为非负整数、容量足够；
  - 调用 `drawArraysInstanced(mode, firstVertex, vertexCount, instanceCount)`；`instanceCount === 1` 时可退化为 `drawArrays(mode, firstVertex, vertexCount)`。`vertexCount === 0` 或 `instanceCount === 0` 时不发 GL 绘制调用。
- `drawIndexed`：
  - 必须已 `setIndexBuffer`；校验 `offsetBytes + (firstIndex + indexCount) * indexSize <= buffer.size`；
  - GL 偏移 = `indexBuffer.offsetBytes + firstIndex * indexSize`，类型为 `UNSIGNED_SHORT` / `UNSIGNED_INT`；
  - 调用 `drawElementsInstanced(mode, indexCount, type, offsetBytes, instanceCount)`；`instanceCount === 1` 时可退化为 `drawElements`。`indexCount === 0` 或 `instanceCount === 0` 时不发 GL 绘制调用。
- 顶点缓冲边界（索引绘制时因不读回索引值，仅能校验最小顶点 `baseVertex` 处的访问范围）与 Null 保持一致。
- 零计数（`vertexCount === 0` / `indexCount === 0` 或 `instanceCount === 0`）在 Null 与 WebGL2 都只完成校验，不产生绘制调用，也不计入 Null 的绘制统计（`drawCalls` / `instances` / `vertices`）。

### 6. baseVertex / firstInstance 仿真与内置变量

沿用 07 §13 的语义：

- shader 的 `vertex_index`：索引绘制时等于索引值（**不含** `baseVertex`）；非索引绘制时等于 `firstVertex + i`。
- shader 的 `instance_index`：本次绘制的 0 起始实例序号（**不含** `firstInstance`）。
- WebGL2 没有原生 base vertex / base instance，采用属性指针偏移仿真：
  - 索引绘制时，所有 `stepMode === 'vertex'` 的属性指针偏移加 `baseVertex * arrayStride`；
  - 所有 draw 中，`stepMode === 'instance'` 的属性指针偏移加 `firstInstance * arrayStride`；
  - 非索引绘制不因 `firstVertex` 修改属性指针（`firstVertex` 作为 `first` 参数传入）。
- 负值在 API / Null / WebGL2 均按 `INVALID_ARGUMENT` 拒绝。该仿真必须由 fake GL 调用序与真实浏览器测试覆盖；Null 的边界测试不能替代。

### 7. BindGroup 的 draw 时解析

- BindGroup 是纯描述，不持有或钉住原生资源；每次 draw 由当前绑定的 BindGroup 句柄按 BindingPlan 解析资源：
  - **Uniform Buffer**：对 BindingPlan 的每个 uniform block，取其 `(group, binding)` 对应的 BindGroup buffer 条目，调用 `bindBufferRange(UNIFORM_BUFFER, bindingPoint, glBuffer, offsetBytes, sizeBytes)`。绑定范围 `sizeBytes` 必须 ≥ 该 block 的 `UNIFORM_BLOCK_DATA_SIZE`，否则 draw 报 `INVALID_ARGUMENT`（避免 WebGL2 对不足范围的未定义读取）。`offsetBytes` 的对齐在 BindGroup 创建时已按 `uniformBufferOffsetAlignment` 校验。
  - **纹理与采样器**：对 BindingPlan 的每个纹理条目，分配到的 texture unit 上 `bindTexture(TEXTURE_2D, glTexture)`；meta 带 sampler 条目时 `bindSampler(unit, glSampler)`，否则 `bindSampler(unit, null)`（使用纹理对象自身的采样参数，而非上一次遗留的 sampler）。同一 unit 的 `activeTexture(TEXTURE0 + unit)` 必须先行设置。
- 目标 `colorTexture` 的句柄跨 `resize()` 稳定：BindGroup 继续有效，draw 时解析到新的 GL 纹理对象，无需重建 BindGroup。
- 目标 `destroy()` 后，已创建的 BindGroup 仍可存在，但引用该失效纹理的 draw 报 `NOT_FOUND`；Buffer / Sampler 被销毁后的 draw 同理。Null 后端在 draw 时执行同一组存活校验（BindGroup 本身及其条目引用的 Buffer / Texture / Sampler / 目标颜色纹理），保证 headless 回归测试能捕获资源失效错误。
- 销毁 Buffer 等资源使已创建 BindGroup 的条目失效属于运行时校验，不在 `destroy()` 时反向扫描所有 BindGroup。

### 8. WebGL2 帧状态机与切片边界

- G2c 在 WebGL2 后端实现 ADR-0017 的完整帧状态机（`beginFrame` / `submit` / `present` / `abortFrame`），因为绘制必须通过 `FrameEncoder.beginPass` 进入。WebGL2 立即执行，`submit` / `present` 只推进状态，不撤销已发出的 GL 命令；`abortFrame` 为 best-effort（ADR-0017 §2）。
- context loss 终态沿用 07 §13：丢失后所有触达 GPU 的操作（含 PassEncoder 指令与帧接口）抛 `INVALID_STATE`；`destroy(handle)` 与 `RenderTarget.destroy()` 仍可清理句柄表。
- `readPixels` / 截图、present 失败语义与 context loss 事件已在 G2d 由 [ADR-0020](0020-l0-pixel-readback-and-screenshot.md) 固定并实现；context restore 流程与真机验证属 G3。真实浏览器像素自动化见 `tools/spikes/webgl2-pixels`。

## 理由

- 把左上原点、CCW、depth 默认值、blend 公式与整数属性通道一次钉死，WebGPU 后端只能对齐这些值，避免两个后端各自形成事实标准后再做 golden image 对齐。
- 整数格式走 `vertexAttribIPointer` 是 WebGPU `uint*` 语义在 GLSL ES 3.00 下的唯一等价表达；按浮点处理会在 shader 类型检查处失败或静默错读。
- UBO 绑定范围要求覆盖 block 大小，把 WebGL2 规范中"范围不足时读取未定义"的差异变成明确的 API 错误。
- BindGroup 的 draw 时解析与 ADR-0018 的稳定 `colorTexture` 句柄配合，使 resize 不需要重建 BindGroup；destroy 后的失效在 draw 时显式暴露，避免静默使用悬空资源。

## 后果

### 正面

- L0 绘制语义成为后端无关契约，WebGL2 参考实现与未来 WebGPU 后端共享同一组测试预期。
- 渲染器代码不需要按后端翻转 Y 或判断 depth 默认值。
- `setIndexBuffer` / UBO 范围的非法输入在 API 层提前失败，减少对驱动错误的依赖。

### 负面 / 代价

- WebGL2 在每次 draw 时重设属性指针（因 baseVertex / firstInstance 可能变化）并重新绑定 UBO / 纹理，GL 调用次数多于缓存全部状态的写法；性能优化必须有实测证据后再做。
- 视口左上原点意味着 WebGL2 的 `readPixels` 坐标与纹理采样原点仍需在 G2d 明确统一方案。
- 绘制期校验（绑定范围、失活句柄）增加了 draw 路径的 CPU 检查。

### 约束

- 禁止在渲染器或 RenderGraph 中按后端名翻转视口坐标；翻转只在 WebGL2 后端内完成。
- 禁止在 `PipelineDesc` 之外另设深度函数 / 绕序字段；需要时另立 ADR。
- 禁止把 `uint*` 顶点格式按归一化浮点属性上传。
- 禁止在 draw 时静默忽略失活句柄或不足的 UBO 绑定范围。

## 实现状态

- 2026-12-16：契约定稿并随 **G2c** 落地。实现位于 `packages/graphics/src/webgl2/pass-encoder.ts`（`WebGL2FrameEncoder` / `WebGL2PassEncoder`：帧状态机、视口 / 裁剪、管线固定状态、动态 VAO、draw / drawIndexed / instancing、UBO + sampler 绑定、`baseVertex` / `firstInstance` 属性指针偏移仿真）、`webgl2/device.ts`（`beginFrame` / `submit` / `present` / `abortFrame`、目标 FBO 登记、按 target id 解析当前 FBO）、`webgl2/formats.ts`（图元 / blend / cull / 索引 / 顶点格式映射）、`api/validation.ts`（`depthTest` / `depthWrite` 规范化、`assertIndexBufferOffset`、`assertClearColor`）与 `null/null-device.ts`（共用索引偏移对齐与 clearColor 校验、draw 时 BindGroup 存活校验、零计数不计数）。
- 2026-12-16：第七轮独立验收（`tests/verification-round7-g2c.test.ts`，30 项）发现并修复 3 个问题：`clearColor` 非数组 / 稀疏数组未按 `INVALID_ARGUMENT` 拒绝、Pass 进行中目标 resize 后视口换算使用旧高度且不重绑新 FBO、`RenderGraph.execute` 在 Pass 抛错后 `endPass` 失败覆盖原始错误；同时补齐 Null 的 draw 时 BindGroup 资源存活校验与零计数统计一致性。测试：`tests/webgl2-draw.test.ts` 30 项 + `tests/verification-round7-g2c.test.ts` 30 项 + 既有回归；证据等级仍为 fake GL 调用序，真实浏览器像素验证仍待 G2d / G3。`readPixels` / 截图、present 失败与 context loss 事件随后由 G2d / ADR-0020 落地（真实浏览器像素验证见 `tools/spikes/webgl2-pixels`）；context restore、MSAA / MRT / storage-texture 绑定、管线格式与目标格式匹配校验、shader 顶点属性类型校验不在本轮范围。另：G2d 真实浏览器验证发现并修复真实 naga meta 跨阶段共享 UBO 的 GLSL block 名问题（`PlannedUniformBlock.glslNames` 逐阶段记录，device 逐 block index 绑定同一 binding point；回归 `tests/webgl2-shared-ubo.test.ts`）。
