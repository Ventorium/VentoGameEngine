# `@ventogame/assets-graphics` — GraphicsDevice `AssetUploader` 适配器（P2 生产化切片）

把 `@ventogame/assets` 的 `AssetDecoder` 产物（纹理 / 缓冲 payload）通过后端无关的
`@ventogame/graphics` `GraphicsDevice` 上传为**显式可释放**的 GPU 资源。它是
`tests/helpers/p2-asset-helpers.ts` 中旧 `uploadTextureToDevice` / `createDeviceUploader`
的生产化替代：不再限定单一后端设备类型、支持通用纹理格式与缓冲、集中校验、失败/取消清理与
幂等释放；旧 helper 保持不变。

依赖方向：本包 → `@ventogame/assets`（`AssetUploader` 契约）、`@ventogame/graphics`
（`GraphicsDevice` / `TextureDesc` / `BufferDesc` / `writeTexture` 布局解析）、`@ventogame/core`
（`EngineError`）。纯 TypeScript，无 DOM / 平台 API / 第三方依赖；运行时只调用
`GraphicsDevice` 接口，不按 `.backend` 或后端名分支。

## 对外 API

入口 `packages/assets-graphics/src/index.ts`：

```ts
export class GraphicsAssetUploader implements AssetUploader {
  constructor(device: GraphicsDevice, options?: GraphicsAssetUploaderOptions);
  upload(id: AssetId, decoded: DecodedPayload, context: AssetUploadContext): Promise<GpuUploadResult>;
  release(id: AssetId, resource: unknown): void;   // 同步、幂等、不抛出
  dispose(): void;                                 // 显式销毁仍跟踪的资源（幂等）
  getTrackedResources(): readonly GraphicsUploadedResource[];
  getStats(): GraphicsAssetUploaderStats;
}

export function createGraphicsAssetUploader(
  device: GraphicsDevice,
  options?: GraphicsAssetUploaderOptions,
): GraphicsAssetUploader;
```

选项（`GraphicsAssetUploaderOptions`）：

| 选项 | 默认 | 说明 |
|---|---|---|
| `generateMipmaps?: boolean` | `false` | payload 未显式指定 `mipmaps` 时的缺省值 |
| `gpuScope?: string` | `undefined` | 写入 `GpuUploadResult.gpuScope`，供 `GpuResourceTable.releaseScope` 分组释放 |

说明（与常见设想不同之处，按现有接口收敛）：

- `TextureDesc` 没有 `filter` / `wrap` 字段（采样状态由 `Sampler` 表达），因此没有 `textureFilter` 选项；
- `AssetUploader` 契约不注入 `GpuResourceTable`：`AssetManager` 在 `upload()` 返回非空
  `resource` 时**自动登记**（类型取 `gpuResourceType`、字节取 `estimatedBytes/measuredBytes`、
  释放回调委托 `uploader.release`）。因此本适配器**不重复登记**、也没有 `registerGpuResources` 开关
  （对纹理/缓冲返回 `resource` 是契约本身，不能“关闭登记”否则会泄漏 GPU 句柄）；
- 字节统计固定上报 `estimatedBytes`（见下），不提供 `trackBytes` 伪造实测的开关。

`GraphicsAssetUploaderStats`：`{ uploads, releases, tracked, destroyFailures }`（诊断用）。

## 支持的 decoded payload

`DecodedPayload.value` 按 `kind` 分派；`resolveGraphicsUploadPayload` 在任何 GPU 资源创建**之前**完成全部校验。

### 1. texture

```ts
interface GraphicsTexturePayload {
  kind: 'texture';
  width: number;                 // 正整数，<= device.limits.maxTextureDimension2D
  height: number;
  format?: PixelFormat;          // 默认 'RGBA8'；支持 R8 / RG8 / RGBA8 / RGBA16F
  data: ArrayBuffer | ArrayBufferView; // 完整 mip 0 像素（也可用兼容字段 pixels）
  mipmaps?: boolean;             // 默认 options.generateMipmaps ?? false
  bytesPerRow?: number;          // 行步进（字节）；默认 width * bytesPerPixel
  usage?: readonly TextureUsage[]; // 默认 ['sampled', 'copy-dst']（允许值 sampled/render-target/storage/copy-src/copy-dst）
  label?: string;                // 默认 assetId
}
```

- 兼容字段 `pixels`（与 `tests/helpers/p2-asset-helpers.ts` 的 `DecodedTextureValue` 字段名一致）；
  `data` 与 `pixels` 只能提供其一。
- 数据行序：**引擎逻辑行序（第 0 行 = v=0）**，上传器**不翻转**行；物理行序差异由设备层处理。
- 字节数校验：`bytesPerRow` 复用 `@ventogame/graphics` 的 `resolveTextureWriteLayout`（整像素行步进）。
  无 padding 时必须严格等于 `width * height * bytesPerPixel`；提供 padding 时允许
  `bytesPerRow * (height - 1) + width * bytesPerPixel`（末行不含 padding）或
  `bytesPerRow * height`（整行补齐）。
- 调用顺序：`device.createTexture({ label, width, height, format, usage, mipmaps, sampleCount: 1 })`
  → `device.writeTexture(handle, data, { mipLevel: 0, width, height, bytesPerRow })`。
- `mipmaps: true` 时由设备层在完整 mip 0 上传后生成 mip 链（设备层已实现：
  传统 GL 路径 `generateMipmap`，另一路径用内部 blit 管线）；本包不写 GLSL / WGSL、不手写 mip 生成。
- 资源描述（`GpuUploadResult.resource`）：`GraphicsTextureResource`
  `{ kind: 'texture', assetId, handle: TextureHandle, width, height, format, mipmaps, usage, bytes }`。
- `estimatedBytes`：按描述符确定性计算 `width * height * bytesPerPixel`（`mipmaps: true` 时累加完整
  mip 链），confidence `high`。**这是按格式/尺寸的估算（`source: 'estimated'`），不是驱动实测显存**。

### 2. buffer

```ts
interface GraphicsBufferPayload {
  kind: 'buffer';
  data: ArrayBuffer | ArrayBufferView; // 非空，字节数为 4 的倍数（跨后端 writeBuffer 公共子集）
  usage: BufferUsage | readonly BufferUsage[]; // vertex/index/uniform/storage/copy-src/copy-dst
  label?: string;
}
```

- 校验：`data` 不能为空；`size <= device.limits.maxBufferSize`；字节数必须为 4 的倍数（设备层
  `writeBuffer` 的共同验收子集，避免同一 payload 在不同后端一个成功一个失败）；`usage` 必填。
- 调用顺序：`device.createBuffer({ label, size, usage })` → `device.writeBuffer(handle, data)`。
- 资源描述：`GraphicsBufferResource` `{ kind: 'buffer', assetId, handle: BufferHandle, size, usage, bytes }`。
- `estimatedBytes = size`（确定性估算，confidence `high`，非驱动实测）。

### 3. 其它 kind / 非法 payload

- 非对象 / 缺 `kind` / 字段类型或范围非法 / 尺寸越界 / 数据长度不匹配 / 用途非法：
  `EngineError('INVALID_ARGUMENT')`，带 `details.assetId` 与可操作 `hint`；**不创建任何 GPU 资源**。
- 未知或不支持的 `kind`（如 `json` / `audio`，或其它自定义 kind）：`EngineError('CAPABILITY_UNAVAILABLE')`，
  `details = { assetId, kind }`；不静默当纹理、不伪造 GPU 句柄。无 GPU 资源的资产请使用
  `AssetManager` 默认 no-op uploader 或注入自定义 `AssetUploader`。

## 失败清理、取消与释放语义

- **上传失败清理**：`createTexture` / `createBuffer` 抛错时直接透传（未创建句柄，无残留）；
  `create*` 成功后 `writeTexture` / `writeBuffer` 失败时调用 `device.destroy(handle)` 再**重抛原始错误**
  （保留原 `EngineError` 的 code/details/cause）；若清理时 `destroy` 也抛错，只计入
  `destroyFailures`，**不覆盖原始错误**。失败上传不会出现在 `getTrackedResources()` 中。
- **取消**：
  - 上传前检测 `context.signal.aborted`（不创建 GPU 资源）；
  - 创建后、写入后再次检测：若已取消，销毁已创建句柄并抛 `createCancelledError(assetId, { cause })`
    （`EngineError('INVALID_STATE') + details.reason = 'cancelled'`，与 `AssetManager` 取消语义一致）；
  - 因为 `GraphicsDevice` 的创建/写入是同步调用，取消可能发生在写入语义之外的微任务间隙；
    迟到成功由 `AssetManager` 调用 `uploader.release()` 清理（本适配器 release 幂等）。
- **显式释放**：`release(id, resource)` 只销毁本上传器创建且仍跟踪的句柄，随后从跟踪表删除——
  不依赖 GC / `FinalizationRegistry`。重复 release、未知 resource、其它上传器返回的资源均为空操作；
  `device.destroy` 抛错（例如外部已销毁导致 `NOT_FOUND`）被捕获并计入 `destroyFailures`，不抛出
  （`AssetUploader.release` 约定不抛错，抛出会被 manager 记为 `uploader-error`）。
- **`dispose()`**：`AssetManager.dispose()` 在释放自有资源后调用；兜底销毁仍被跟踪的资源（幂等）。
- **资源表/泄漏检测由 `AssetManager` 负责**：非空 `resource` 自动登记到 `GpuResourceTable`
  （默认类型由 `gpuResourceType` 指定为 `'texture'` / `'buffer'`，`label = payload.label ?? assetId`，
  `gpuScope` 来自选项，字节为 `MemoryStat` estimated）；释放/淘汰/压力清理经表回调委托
  `uploader.release` 恰好一次。`getGpuLeaks()` / `getGpuResources().listLive()` /
  `getMemoryStats()` 因此反映真实登记；本适配器自身只保留存活 handle 表用于幂等销毁。

## 测试与证据等级

**证据等级 1（fake 驱动）**：`tests/assets-graphics-*.test.ts` 使用真实
`WebGL2GraphicsDevice` + `FakeWebGL2Context`、真实 `WebGPUDevice` + `FakeWebGPUDevice`、
`NullGraphicsDevice` 与真实 `AssetManager` 验证：

- 纹理/缓冲上传的创建描述符、写入数据（含行序与 `bytesPerRow` padding）、mip 触发、显式销毁调用；
- 与 `AssetManager` 端到端（真实 `@ventogame/assets`）：状态 `InUse`/`Idle`/`Released`、自动登记、
  `releaseScope` / `evict` / `setPressure('critical')` 释放、并发去重、上传失败/重试/取消清理、
  20 轮反复 load/release 后创建数 = 销毁数且 GPU 表 live/leak 为 0；
- 非法 payload 不创建 GPU 资源、写失败清理并重抛原始错误、`destroy` 失败不覆盖原错误、
  重复 release 幂等、`dispose` 兜底；
- 静态边界扫描：只依赖三个允许包 + 包内相对导入；无 DOM/平台/第三方/`node:`/`any`/手写着色器；
  无 `.backend` / 后端名字符串分支、无 GC 终结器依赖。

这些测试证明接口映射与生命周期语义，**不代表真实驱动、真实 GPU 内存或真机行为**；未运行浏览器 /
真实 WebGL2 / WebGPU 驱动验证。

## 限制 / 遗留

- 仅支持 texture / buffer；audio、json、binary 等无 GPU 资源资产不在本适配器内（用 no-op / 自定义上传器）。
- 仅完整 mip 0 上传；不支持部分区域上传、逐 mip 级手动上传、纹理数组 / 立方体贴图 / 3D 纹理。
- 不支持压缩纹理（KTX2 / ASTC / ETC2）与像素格式转换；格式限于 `GraphicsDevice` 的
  `PixelFormat`（R8/RG8/RGBA8/RGBA16F）。
- 缓冲要求非空且 4 字节倍数（未做自动补齐）；不支持 staging buffer / 异步 GPU 销毁；
  `release` 为同步契约。
- `mipmaps` 生成依赖设备层语义（本包只设置 `mipmaps: true` 并上传完整 mip 0）；
  `NullGraphicsDevice` 仅验证接口与布局，不产生真实 GPU 调用。
- 字节统计是描述符推导的 `estimated`（confidence high），不是平台实测显存；
  无真实驱动 / 真机内存数据。未做音频/几何打包格式、压缩纹理与真实宿主上传路径。
