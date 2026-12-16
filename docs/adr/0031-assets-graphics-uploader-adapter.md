# ADR-0031：生产化 GraphicsDevice `AssetUploader` 适配器（`@ventogame/assets-graphics`）

- 状态：已生效
- 日期：2026-12-16
- 相关：[04-asset-lifecycle.md](../architecture/04-asset-lifecycle.md)、[ADR-0027](0027-asset-manager-core.md)、[ADR-0028](0028-asset-compiler-and-remote-assets.md)

## 背景

ADR-0027 的 `@ventogame/assets` 只定义注入式 `AssetUploader`；P2 验收集成测试中的 WebGL2 fake GL 上传 helper 仅存在于 `tests/helpers/`，不是生产实现。P2 需要一个后端无关、显式释放、错误/取消可回滚且与 `GpuResourceTable` 生命周期一致的 GPU 上传适配器。

## 决策

- 新增包 `@ventogame/assets-graphics`，依赖 `@ventogame/core`、`@ventogame/assets`、`@ventogame/graphics`；只通过后端无关 `GraphicsDevice` API 操作，不出现 `.backend`/后端名分支/手写 GLSL/WGSL。
- 导出 `createGraphicsAssetUploader(device, { generateMipmaps?, gpuScope? })` / `GraphicsAssetUploader implements AssetUploader`：
  - `upload(id, decoded, context)` 精确遵循 `@ventogame/assets` 现有签名（`Promise<GpuUploadResult>`）；`GpuUploadResult.resource` 返回可判别联合 `GraphicsTextureResource { kind:'texture', assetId, handle, width, height, format, mipmaps, usage, bytes }` 或 `GraphicsBufferResource { kind:'buffer', assetId, handle, size, usage, bytes }`。
  - 支持 `DecodedPayload.value.kind === 'texture'`：`{ width, height, format?, data|pixels, mipmaps?, bytesPerRow?, usage?, label? }`；默认格式 `RGBA8`、usage `['sampled','copy-dst']`；上传前用 `resolveTextureWriteLayout` 校验尺寸/格式/行步进/字节数；`createTexture({sampleCount:1})` → `writeTexture(handle, data, { mipLevel:0, width, height, bytesPerRow })`；行序由设备层按 ADR-0026 处理，上传器不翻转；`mipmaps:true` 由设备层生成完整 mip 链。字节数回报 `estimatedBytes`（`width·height·bpp`，mipmaps 累加完整 mip 链；`confidence:'high'`，属于按格式/尺寸估算而非驱动实测）。
  - 支持 `kind: 'buffer'`：`{ data, usage, label? }`；要求数据非空且字节数为 4 的倍数（跨后端公共可移植子集，不做隐式补齐/不静默 clamp）；`createBuffer` → `writeBuffer`；校验非法 usage/长度 `INVALID_ARGUMENT`。
  - 其他 kind（audio/json/binary 等）返回 `EngineError('CAPABILITY_UNAVAILABLE')`，带 `details.assetId/kind`，不创建 GPU 资源。
  - **失败清理**：`create*` 失败直接传播（无句柄）；创建后 `write*`/取消失败先 `device.destroy(handle)` 再重抛原错误（destroy 失败不覆盖原错误、不让泄漏）；不进入跟踪表。取消遵循 manager 约定（`INVALID_STATE` + `details.reason='cancelled'`），迟到成功由 manager 调 `release` 清理。
  - **显式释放**：`release(id, resource)` 同步、不抛；仅销毁本上传器创建且仍跟踪的句柄，`device.destroy` 后移除；重复/未知/外部 resource 为空操作；不依赖 GC/FinalizationRegistry；`dispose()` 兜底销毁仍跟踪资源并幂等。`GpuResourceTable` 登记由 `AssetManager` 在 `upload()` 返回非空 resource 后自动完成（上传器不二次登记、不注入 table）。
- 测试（fake 驱动等级 1）：WebGL2 fake GL 与 WebGPU fake device 上覆盖纹理/缓冲创建、行序/padding、R8/RG8/RGBA8/RGBA16F、mipmaps、失败注入清理、取消、重复 release、dispose、`AssetManager` 端到端（加载/引用/预加载/压力/20 轮释放循环 `created==destroyed==20`、泄漏 0、GPU 表 live 0、上传失败/重试/取消清理）；静态边界扫描通过。`tests/assets-graphics-*.test.ts` 56 项。

## 限制

- 仅支持 texture/buffer；不支持音频/几何管线特殊上传、部分区域/逐 mip 上传、纹理数组/立方体/3D 纹理、压缩纹理（KTX2/ASTC/ETC2）与格式转换、staging/异步 GPU 销毁契约。
- 证据等级 1（fake GL/fake WebGPU/Null），不代表真实驱动/真机；真实 GPU 内存仍需后续设备/平台实测。
- `tests/helpers/p2-asset-helpers.ts` 旧 helper 暂保留供既有验收测试使用，生产路径应使用本包。
