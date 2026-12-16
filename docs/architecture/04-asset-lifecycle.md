# 04 — 资源生命周期与内存预算

> 状态：已生效 ｜ 更新日期：2026-12-14

## 1. 资源状态机

```text
Unloaded → Queued → Loading → Decoded → GpuReady → InUse → Idle → Released
```

| 状态 | 含义 |
|---|---|
| `Unloaded` | 仅有注册信息，无内存占用 |
| `Queued` | 已进入加载队列，等待调度 |
| `Loading` | 正在下载（网络/文件） |
| `Decoded` | 已解码为 CPU 侧数据（ImageBitmap / ArrayBuffer / AudioBuffer） |
| `GpuReady` | 已上传到 GPU（Texture / Buffer / VAO） |
| `InUse` | 引用计数 > 0 |
| `Idle` | 引用计数 = 0，进入 LRU 缓存，等待回收 |
| `Released` | CPU 与 GPU 资源均已显式销毁 |

**下载、解码、GPU 上传三个阶段分开统计与分开失败处理。** 这是需求明确要求，也是定位加载问题的前提。

## 2. 四种机制组合

| 机制 | 解决的问题 |
|---|---|
| **Reference Counting** | 谁在用；用完没有 |
| **Scope / Ownership** | 场景级批量持有与批量释放 |
| **LRU Cache** | 闲置资源保留多久 |
| **Memory Budget** | 总量超了怎么办 |

### 2.1 引用计数 + Scope

```ts
// 显式句柄
const tex = await assets.load<Texture>("characters/player");
tex.release();

// 场景级作用域：场景退出时批量释放该场景独占资源
await assets.loadGroup("village");
await sceneManager.switchTo("village");
await assets.preloadGroup("battle");
```

规则：

1. 场景依赖资源在场景加载时**自动分析**（依赖图）。
2. **共享资源不因单个场景退出而释放** —— 引用计数仍 > 0。
3. 场景独占资源在不再使用后释放。
4. 引用计数归零后进入 `Idle`，不立即释放（除非内存压力）。

### 2.2 依赖图

- Asset → Asset 的依赖在导入时由 `asset-compiler` 分析并写入 manifest。
- 加载一个 Asset 自动加载其依赖；释放时按依赖逆序判断。
- 循环依赖在编译期报错，不在运行时处理。

### 2.3 预加载

- 支持**优先级**与**取消**。
- **不允许无限制预加载**：预加载总量受 Memory Budget 的 `cache` 分类约束，超出则拒绝或降级优先级。
- 小游戏平台预加载与分包下载联动（`preDownloadSubpackage` 只下载不执行）。

## 3. 内存预算

```ts
export interface MemoryBudget {
  total: number;
  categories: {
    textures: number;   // 含 RenderTarget
    audio: number;
    geometry: number;   // Vertex/Index Buffer、Mesh
    wasm: number;       // WASM 线性内存
    cache: number;      // Idle 状态的 LRU 缓存
  };
  pressure: 'normal' | 'warning' | 'critical';
}
```

### 3.1 压力响应

| 压力 | 动作 |
|---|---|
| **Normal** | 正常加载、正常预加载、保留缓存 |
| **Warning** | 减少预加载、清理过期缓存、降低特效质量（Quality Controller 联动） |
| **Critical** | 停止非必要加载、释放闲置资源、降低渲染质量、释放非必要 RenderTarget |

### 3.2 监控指标

- CPU 内存估算
- GPU 资源占用估算
- Texture 数量及尺寸分布
- WASM Memory
- Audio Buffer
- Asset Cache（Idle 资源）
- 活跃场景资源
- **未释放资源句柄**（泄漏检测）

### 3.3 估算值 vs 实测值

**不同平台的内存统计能力差异极大。** 多数平台拿不到准确的 GPU 内存与进程内存。

```ts
export interface MemoryStat {
  value: number;
  source: 'measured' | 'estimated';   // 必须区分
  confidence?: 'high' | 'low';
}
```

- Texture / Buffer 占用按格式与尺寸**估算**（`source: 'estimated'`）。
- 平台提供真实指标时（如小游戏的内存告警等级、浏览器 `performance.memory`）标记为 `measured`。
- **不得把估算值当作实测值用于验收。**

## 4. GPU 资源管理

- 所有 Texture / Buffer / VAO / Framebuffer / Renderbuffer / Shader / Program **必须显式销毁**。
- 禁止依赖 GC 回收 GPU 资源（WebGL 对象被 GC 回收的时机不可控，且小游戏内存敏感）。
- GPU Resource Manager 维护资源表，支持按类型统计、按 Scope 释放、泄漏检测（创建未销毁的清单）。
- RenderTarget 属于 `textures` 分类（见 [01](01-render-target.md)）。

## 5. 并发与去重

- 同一 Asset 的并发加载请求**合并为一次**（in-flight 去重）。
- 加载失败支持**重试**（指数退避，上限可配）。
- 加载**可取消**（AbortSignal），取消后释放已占用的中间资源。
- 防止资源句柄泄漏：`load` 与 `release` 必须成对，Scope 提供兜底批量释放。

## 6. 平台约束

| 约束 | 影响 |
|---|---|
| 微信小游戏主包 ≤ 4MB，整包 ≤ 30MB | 资源必须分包；运行时基础包体是硬指标 |
| 微信小游戏代码包文件只读 | 缓存只能写本地用户文件 |
| 微信小游戏本地缓存+用户文件 ≤ 200MB（可申请 1G） | Storage Budget 独立于 Memory Budget |
| 微信小游戏本地临时文件不可持久 | 缓存必须显式转存 |

## 7. Asset 打包格式

- 运行时**不直接解析散落的原始文件**。`asset-compiler` 产出：
  - `manifest.json`（资源清单、依赖、类型、尺寸、哈希）
  - 按分包组织的资源包
- 原始资源（PNG/WebP/glTF/音频）在构建期转换为运行时友好格式。

## 8. 禁止事项

- 禁止一次性加载全部资源。
- 禁止依赖 GC 释放资源。
- 禁止无限制预加载。
- 禁止把估算内存当作实测内存用于验收。
- 禁止在业务代码里直接创建 GPU 资源而不登记。

## 9. 实现状态

- 2026-12-16：P2 首个垂直切片落地 `@ventogame/assets`（ADR-0027）：八态状态机（`ASSET_STATE_TRANSITIONS`，`Released` 可复用终态）、规范化 manifest 校验与依赖图/循环检测、注入式 `AssetLoader/AssetDecoder/AssetUploader`、分阶段重试（指数退避）与取消（结构化 `CancellationSignal`，全部等待者取消才 abort 底层，迟到资源释放）、引用计数 + Scope/Group、并发去重、优先级预加载与 cache 预算准入、LRU（`maxEntries`/`maxIdleBytes`/cache/total）、`MemoryBudget`（默认 total 128 MiB / textures 64 / audio 16 / geometry 32 / wasm 16 / cache 32）与 `MemoryStat` measured/estimated/unknown、压力 normal/warning/critical、`GpuResourceTable` 与泄漏检测（`getUnreleasedHandles/getGpuLeaks`）、`getMemoryStats/getLoadStats` 诊断。`tests/assets-*.test.ts` 90 项，纯核心单测（无 GPU/平台/真机）；`asset-compiler`、`remote-assets`、真实 GraphicsDevice 上传适配器、平台服务、Studio/场景热更新与 P2 验收实测尚未完成。
- 2026-12-16：P2 资源管线核心与验收级集成落地（ADR-0028）：`tools/asset-compiler/` 输出可被 `normalizeAssetManifest` 接受的 `manifest.json`、每 pack 的 `PackManifest` 兼容清单 + 原样资源文件（`sha256:<hex>`）、可选 WGSL 变体（构建期 `buildShaders`/naga，无运行时转译/手写 GLSL），确定性排序与 staging/备份原子写入（`tests/asset-compiler.test.ts` 92 项，等级 1）；`@ventogame/remote-assets` 实现 `RemoteAssetService`（纯 TS SHA-256、注入 `PackStorage`/`PackTransport`、`MemoryPackStorage`/`HttpPackTransport`、暂存 `.incoming`→校验→原子替换、校验失败/版本不匹配/预算/续传/回滚、`PACK_STORAGE_BUDGET_EXCEEDED`，`tests/remote-assets-*.test.ts` 99 项，等级 1；本机真实 HTTP+文件系统 spike 49/49，等级 2 仅本机）；`tests/p2-asset-acceptance.test.ts` 15 项（1545 断言）覆盖编译→取包→AssetManager（loader/decoder + WebGL2 fake GL 上传/释放）→30 轮场景切换（内存/GPU/句柄/泄漏稳定）、取消/上传失败清理、回滚/版本/预算/续传/并发（等级 1，非真机内存实测）；**尚未完成**：浏览器/小游戏持久化 `PackStorage` 适配器、真实驱动/真机内存实测、二进制解码/压缩/图集/转码、Studio/场景热更新。
- 2026-12-16：生产化 GraphicsDevice 上传适配器 `@ventogame/assets-graphics`（ADR-0031）——`createGraphicsAssetUploader(device, { generateMipmaps?, gpuScope? })` 实现 `AssetUploader`：纹理 payload（默认 RGBA8、`['sampled','copy-dst']`、`resolveTextureWriteLayout` 校验/padding/mipmaps 设备层生成、行序由设备层处理）与缓冲 payload（非空且 4 字节倍数、显式 usage）创建/写入；`GpuUploadResult.resource` 返回 `GraphicsTextureResource`/`GraphicsBufferResource`（`estimatedBytes` 按格式/尺寸估算，非驱动实测）；不支持 kind `CAPABILITY_UNAVAILABLE` 不创建资源；创建后写入失败/取消时销毁已创建句柄再重抛（不泄漏）；`release` 同步幂等销毁，`dispose` 兜底；`GpuResourceTable` 登记由 `AssetManager` 自动完成；`tests/assets-graphics-*.test.ts` 56 项（fake WebGL2/WebGPU 等级 1，含 20 轮 load/release `created==destroyed==20`、泄漏 0、取消/重试/失败清理）。
