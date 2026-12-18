# ADR-0029：WebGPU `writeTexture` 帧内写时复制（COW）

- 状态：已生效
- 日期：2026-12-16
- 相关：[ADR-0026](0026-cross-backend-2d-coordinates-and-webgpu-device-semantics.md)、[ADR-0018](0018-rendertarget-color-texture-export.md)、[07-graphics-abstraction.md](../architecture/07-graphics-abstraction.md)

## 背景

WebGPU 的 `queue.writeTexture` 是队列时间线操作：同一帧内对同一纹理多次写入再编码多个 draw 时，所有 draw 都会采样到最后一次写入，而 WebGL2 的 `texSubImage2D` 按命令流顺序生效。G4b-2b 已为 `writeBuffer` 实现帧作用域 COW，`writeTexture` 的帧内 COW 留作 P1 收尾项。纹理还可能带 mipmap 生成、作为 BindGroup 采样输入或 RenderTarget 颜色附件，因此需要定义明确的跨后端语义与限制。

## 决策

- **复用帧写跟踪生命周期**：`beginWriteTracking`/`endWriteTracking` 同时管理 retired Buffer 与 retired Texture；`beginFrame` 开启，`submit`/`abortFrame` 结束。
- **使用标记**：`getTextureView`（BindGroup 创建 / draw 时解析）与离屏目标颜色附件解析（`buildRenderPassDescriptor` 经 `getTextureView(colorTexture)`）标记该纹理本帧已使用。
- **直接写入条件**：帧外，或帧内尚未被任何 BindGroup/附件引用的纹理，`writeTexture` 继续直接写入当前原生纹理并触发既有 mipmap 逻辑，不分配额外资源。
- **COW 写入**：帧内已使用纹理再次写入时：
  1. 按原描述符创建同尺寸/格式/usage/mip 层数/sampleCount 的新原生纹理；
  2. 以完整 mip0 逻辑影子（行 0 = v=0，懒分配，宽×高×bpp，忽略 `bytesPerRow` padding；未写区域按零初始化）合并本次写入区域，再按 ADR-0026 行序翻转全量重放 mip0 到新原生；
  3. 清空纹理视图缓存；后续 draw 通过视图签名变化重建原生 BindGroup，先前 draw 保持旧原生与旧 BindGroup；
  4. 旧原生进入 retired 列表，仅在 `submit` 成功或 `abortFrame` 后销毁；引擎资源句柄与 `resourceCount` 不变。
- **mipmap 兼容**：`mipmaps:true` 纹理在新原生重放后重新生成 mip 链并复用按格式缓存的 blit pipeline；mip 生成仍用独立 CommandEncoder + `queue.submit`，不触碰帧状态机。为对齐 WebGL2 语义（`generateMipmap` 后部分 mip0 写入不刷新 mip 链），保留最近一次生成时的 mip0 快照（首次后续部分写才复制）；COW 重放顺序为旧快照上传 → 生成 mip 链 → 覆盖最新 mip0 → 重放生成后的显式 `mipLevel > 0` 写入（生成时清空记录）。仅写 `mipLevel > 0` 时只重放显式 mip 上传。
- **RenderTarget `colorTexture` 限制（显式失败）**：帧外或帧内尚未作为附件/采样引用前可直接写入；本帧已被附件或 BindGroup/draw 使用后再次 `writeTexture(colorTexture)` 抛 `EngineError('INVALID_STATE')`（details `{handle, operation:'writeTexture.copyOnWrite'}`，hint 建议帧前上传或改用独立纹理）。原因：目标颜色内容可能来自 GPU 渲染，CPU shadow 无法还原，且 Pass 内附件固定。
- **失败回滚**：新原生创建、重放写入或 mipmap 生成失败时销毁已分配的新原生，旧原生/视图/shadow/mip 状态保持不变，错误包装 `INTERNAL` 保留 cause/stage，可重试且不破坏帧状态机。
- **销毁与 abort**：`abortFrame` 保留最新写入的当前原生并销毁 retired 旧版本；`destroy(texture)` 清理当前原生、同句柄 retired 原生与 shadow；目标 resize 重置 shadow/mip 状态。与 `writeBuffer` COW 共用帧开关与回收路径。

## 代价与限制

- 实际写过 mip0 的普通纹理长期保留一份完整 mip0 CPU shadow；`mipmaps:true` 且发生生成后部分写入时额外保留生成时快照；显式 `mipLevel > 0` 写入保留小块记录直到下次完整 mip0 生成。当前无 shadow 内存预算/分块池优化。
- 未采用 GPU `copyTextureToTexture`/staging 重放；RenderTarget 颜色纹理帧内已使用后的 COW 明确拒绝，未静默降级。
- 证据等级 1：`tests/webgpu-texture-cow.test.ts` 21 项 fake WebGPU 覆盖核心语义、mipmap、绑定重建、失败回滚、abort/销毁；真实 WebGPU Demo 回归 26/26（当时；当前 31/31）、golden 0 差异/hash `9551f4fcf4fb7280`，但尚未在真实驱动上新增同帧多次 `writeTexture` 的像素对比用例；R8/RG8/RGBA16F COW 仅 fake 覆盖。
