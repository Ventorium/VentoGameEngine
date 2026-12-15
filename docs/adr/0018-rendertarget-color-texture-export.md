# ADR-0018 — RenderTarget 颜色纹理出口：跨 Pass 采样与所有权契约

> 状态：已生效 ｜ 日期：2026-12-15
> 关联：[ADR-0001](0001-rendertarget-as-core-abstraction.md)、[ADR-0007](0007-unified-renderer-multi-backend.md)、[ADR-0016](0016-shader-stage-variants.md)、[ADR-0017](0017-frame-lifecycle-and-target-liveness.md)
> 影响文档：[architecture/01-render-target.md](../architecture/01-render-target.md)、[architecture/07-graphics-abstraction.md](../architecture/07-graphics-abstraction.md)、[docs/roadmap.md](../roadmap.md)

## 背景

RenderGraph / 多 Pass 渲染要能表达「Pass A 写入离屏 RenderTarget → Pass B 把它的结果作为纹理采样」。
但在第三轮漂移审查时：

- `BindGroup` 的 texture entry 需要 `TextureHandle`；
- `RenderTarget` 只有描述符与 `id`，没有到颜色 / 深度附件的纹理句柄出口；
- `RenderGraph` 的 `inputs` 只是依赖排序信息，Pass 无法拿到输入目标的可绑定纹理。

结果是后处理、阴影、多 Pass 采样渲染目标都无法表达。这个问题必须在 WebGL2 后端开工前解决，否则后端、资源生命周期与 resize / destroy 语义都会返工。

## 决策

1. **`RenderTarget` 增加 `readonly colorTexture: TextureHandle | null`**：
   - 离屏目标且 `sampleCount === 1`：返回其颜色附件纹理的稳定 `TextureHandle`，该纹理的内部用途包含 `render-target` 与 `sampled`；
   - 屏幕目标：`null`（默认帧缓冲不是可采样纹理）；
   - `sampleCount > 1` 的 MSAA 目标：L0 返回 `null`（resolve target / attachment view 未建模，L1 再扩展）；
   - 深度附件纹理句柄暂不暴露：深度纹理采样属于 L1，需要与采样类型 / 深度比较绑定一并设计，届时再扩展。
2. **所有权与生命周期**：
   - 颜色纹理句柄归 `RenderTarget` 所有；它可以在 `BindGroup` 的 texture entry 中使用，也可以作为 `writeTexture` 的宿主上传目标；
   - 不得对其调用 `device.destroy(handle)`；该调用返回 `INVALID_ARGUMENT`，提示销毁所属 RenderTarget；
   - `RenderTarget.resize()` 保持颜色纹理句柄**稳定**，后端可以重建底层存储，但句柄 id 不变、元数据更新；引用它的 BindGroup 继续有效；
   - `RenderTarget.destroy()` 使该句柄失效；之后 `createBindGroup` / `writeTexture` 使用它返回 `NOT_FOUND`。
   - 目标颜色纹理的内存已计入 `RenderTarget.estimatedBytes`，不重复计入显式资源 `resourcesLive` 统计。
3. **RenderGraph 集成方式**：`inputs` 继续用 `RenderTarget` 表达依赖；Pass 的 `execute` 自行取 `input.colorTexture` 创建/复用 BindGroup。RenderGraph 不自动隐式绑定，保持编排层可读。
4. **显式渲染到外部纹理暂不做**：本轮不引入「调用方创建 Texture 后传给 RenderTarget 渲染」的外部附件模型；未来如需要另立扩展。

## 理由

- 一个稳定句柄同时满足 React 风格的依赖推导、BindGroup 绑定与 resize 后继续有效，避免把 GL 纹理对象暴露到 API。
- 所有权放回 RenderTarget 可以避免用户误 destroy 附件导致悬空 FBO；销毁策略与现有 `RenderTarget.destroy()` 一致。
- 只暴露 L0 所需颜色纹理；深度采样（L1）不仓促固化采样类型的 API。

## 后果

### 正面

- 离屏 RenderTarget 可以作为纹理输入，多 Pass / 后处理 / RenderGraph 输入采样可以表达；
- WebGL2 后端可以在创建 FBO 时登记颜色纹理句柄，后续 Pass 直接绑定；
- 句柄跨 resize 稳定，减少每帧重建 BindGroup 的需要。

### 负面 / 代价

- Null 后端必须维护目标颜色纹理的元数据（尺寸 / 格式 / usage / mipmaps），并在 resize / destroy 时同步；
- 设备资源统计要区分「显式资源」与「RenderTarget 附件」；真实后端需要处理 FBO 纹理的句柄映射；
- `RenderTarget` 接口 / 测试 FakeTarget 需要新增字段。

### 约束

- 禁止把 RenderTarget 实例放进命令流（沿用 ADR-0015）；命令流只引用 `RenderTargetId` / `TextureHandle`。
- 禁止通过 `device.destroy` 单独销毁目标颜色纹理；必须销毁所属 RenderTarget。
- 屏幕目标与 MSAA 目标的 `colorTexture` 必须为 `null`，不得返回伪造的可采样句柄。

## 实现状态

- 2026-12-15：已落地 `RenderTarget.colorTexture`（`TextureHandle | null`）；Null 后端为离屏 `sampleCount=1` 目标创建目标自有颜色纹理（独立附件表，不计入 `resourcesLive`），支持 BindGroup texture entry / `writeTexture`，`resize` 保持句柄稳定，`destroy` 使句柄失效；`device.destroy(colorTexture)` 返回 `INVALID_ARGUMENT`。屏幕目标与 MSAA 目标返回 `null`，深度附件句柄留待 L1。
