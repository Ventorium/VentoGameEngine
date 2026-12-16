# `@ventogame/assets` — Resource Manager 核心包（P2 垂直切片）

纯 TypeScript，无 DOM / WebGL / WebGPU / 平台 API / 第三方依赖；运行时仅依赖 `@ventogame/core`
（`EngineError`、`SystemClock`）。下载、解码、GPU 上传与销毁全部通过注入接口适配：

```ts
interface AssetLoader   { load(id, context): Promise<AssetLoadResult | ArrayBuffer | Uint8Array> }
interface AssetDecoder  { decode(id, data, context): Promise<DecodedPayload> }
interface AssetUploader { upload(id, decoded, context): Promise<GpuUploadResult>; release(id, resource): void; dispose?(): void }
```

依赖方向：上层 → `@ventogame/assets` → `@ventogame/core`；资源层不依赖 graphics / platform / engine，
也不解析业务语义（只认 Asset 类型与字节）。真实 GraphicsDevice 上传、remote-assets 平台服务与
asset-compiler 清单生成不在本切片内。

## 状态机（八态）

```text
Unloaded → Queued → Loading → Decoded → GpuReady → InUse → Idle → Released
```

合法转移表是唯一权威：`ASSET_STATE_TRANSITIONS`（`state.ts`）。

| from | to | 触发 |
|---|---|---|
| `Unloaded` | `Queued` | 新的 load/preload 请求 |
| `Queued` | `Loading` | 取得调度槽位，开始下载 |
| `Queued` | `Unloaded` | 排队/等待依赖阶段取消（未调用 loader，无资源） |
| `Queued` | `Released` | 等待依赖失败 |
| `Loading` | `Decoded` | loader + decoder 成功（解码完成） |
| `Loading` | `Released` | 下载或解码失败 / 活跃阶段取消 |
| `Decoded` | `GpuReady` | uploader 成功（或 no-op 上传完成） |
| `Decoded` | `Released` | 上传失败 / 上传阶段取消（已清理 CPU/GPU） |
| `GpuReady` | `InUse` | 引用计数 > 0，交付句柄 |
| `GpuReady` | `Idle` | 预加载完成且 refCount = 0，进入 LRU 缓存 |
| `GpuReady` | `Released` | 交付前强制清理（防御路径） |
| `InUse` | `Idle` | 引用计数归零，进入 LRU（不立即释放） |
| `Idle` | `InUse` | 缓存命中 / 依赖引用重新获取 |
| `Idle` | `Released` | LRU 淘汰 / 预算 / 压力 / 显式 `evict(id)` |
| `Released` | `Queued` | 释放（或失败/取消）后再次 load |

- **`Released` 是“可复用终态”**：资源保留注册信息、无内存；再次 `load` 显式走 `Released → Queued`，
  不新增第九态。`Unloaded` 仅表示从未加载；`Idle` 缓存命中走 `Idle → InUse`（不再调用 loader）。
- **`InUse → Released` 不在正常转移表中**，只有 `AssetManager.dispose()` 的强制清理允许
  （`reason: 'dispose'`）。`InUse` 不能 `evict`（抛 `INVALID_STATE`）。
- **非 GPU 资源**（json / binary / audio 等）仍完整经历 `Decoded → GpuReady → InUse`：默认 no-op
  uploader 返回空 `resource`，不跳过阶段、不伪造 GPU 资源；`GpuReady` 表示上传阶段完成。
- 非法转移抛 `EngineError('INVALID_STATE')`。状态变化同步回调 `onStateChange` / `onEvent`，
  回调抛错被捕获并计入 `getLoadStats().eventCallbackErrors`，不影响内部状态。

## 失败、重试与取消

- 每阶段独立重试：`retry = { maxAttempts = 3, baseDelayMs = 100, maxDelayMs = 2000, sleep }`。
  退避序列 `min(maxDelayMs, baseDelayMs * 2^(attempt-1))`；`sleep` 可注入（测试用 fake，不依赖真实定时器；
  默认实现通过 `globalThis` 结构化访问定时器并监听 abort）。
- 阶段失败耗尽后：清理已占用资源（decoded、GPU 资源/表条目、依赖引用、预算预留），状态 → `Released`，
  记录 `failedStage: 'download' | 'decode' | 'upload'` 与 `lastError`（保留原 EngineError code/cause；
  非 EngineError 包装为 `INTERNAL` 并保留 cause）。所有等待者 reject **同一个** `EngineError`。
- 依赖失败：目标自身 `failedStage = 'dependency'`（不是第九态），`lastError.cause` 指向依赖错误。
- 成功/失败/取消后均可再次 `load`（`Released → Queued`）。
- 取消信号为结构化 `CancellationSignal`（无需 DOM 类型，标准 `AbortSignal` 结构兼容），也提供
  `createCancellationController()`。
  - 单个等待者取消：只拒绝该等待者、释放其引用；其他等待者仍需要时底层流水线继续。
  - 全部等待者取消：abort 流水线 signal、从队列移除/中止阶段；排队阶段取消 → `Queued → Unloaded`；
    活跃阶段取消 → `Released`（清理完成）；`lastError.details.reason = 'cancelled'`，`failedStage` 保持 undefined。
  - 阶段忽略 abort 并迟到返回：丢弃结果；迟到上传若带 resource 立即 `uploader.release`，不登记 GPU 表。
  - 取消错误映射：core 目前无专用取消错误码，使用 `EngineError('INVALID_STATE')` +
    `details.reason = 'cancelled'`，配合 `isAssetCancelledError(err)` 判断（遗留，建议 core 增加取消码）。
- `uploader.release` 抛错会被捕获为 `uploader-error` 事件并计入 `uploaderErrors`，不中断清理。
- uploader 若在返回结果前失败，必须自行释放半成品；若返回了 resource 但结果字段非法（触发重试），
  manager 会在重试前调用 `uploader.release` 释放旧 resource。

## 依赖与引用计数

- 加载目标自动递归加载 DAG 依赖（独立依赖并行；目标在依赖就绪后才开始自身加载/解码/上传）。
- 使用者持有**直接依赖**的引用，直到自身 `Released` 时按逆序释放；依赖因此不会因单个使用者退出被释放。
- 并发 `load` 去重为一次 loader/decoder/uploader 调用；每个等待者持有独立引用（加载期间 `refCount` 即等待者数）。
- 句柄 `handle.release()` 幂等；`handle.addRef()` 增加该句柄拥有的引用（release 一次性释放该句柄全部引用）。
  已释放句柄 `addRef` 抛 `INVALID_STATE`；`manager.release(foreignHandle)` 抛 `NOT_FOUND`。
- `getUnreleasedHandles()` 列出尚未 release 的外部句柄（泄漏检测）；`dispose()` 强制清空。

## Scope / Group

- `loadGroup(scope, ids, options?) → AssetGroup { scope, ids, handles, release() }`：为 scope 持有引用；
  `load(id, { scope })` 同样归属 scope；`preload(ids, { scope })` 只记录 `ownerScopes` 元数据（不持有引用）。
- `releaseScope(scope)` 释放该 scope 下所有存活句柄并清除标签，返回释放数；未知/重复调用幂等返回 0。
- 共享资源在仍有其他引用时保持 `InUse`；独占资源归零后进入 `Idle`（由 LRU/预算/压力决定回收）。
- `loadGroup` 任一失败时会取消/回滚本组：已获得句柄释放、挂起加载取消，无句柄/引用泄漏。

## 内存预算、LRU 与内存压力

默认预算（全部可覆盖；支持扁平 `{ total, textures, audio, geometry, wasm, cache }` 与嵌套 `categories` 写法）：

| 项 | 默认 |
|---|---|
| `total` | 128 MiB |
| `textures` | 64 MiB |
| `audio` | 16 MiB |
| `geometry` | 32 MiB |
| `wasm` | 16 MiB |
| `cache` | 32 MiB |

- **记账口径**：下载字节只做诊断，不计入常驻预算；常驻 accounted 字节 = decode + gpu。
  资源 `Idle` 时占用归入 `cache` 桶，其他常驻状态归入原始类别（texture→textures，audio→audio，
  geometry→geometry，wasm→wasm，json/binary/未知→cache；`AssetDefinition.category` 可覆盖）。
  `total` 为所有桶之和。
- **实测 vs 估算**：loader/decoder/uploader 显式给出的字节为 `measured`（`bytes`/`measuredBytes`）；
  仅给出估算或回退 manifest.estimatedBytes 的标记为 `estimated`（低置信，估算的 confidence 透传）。
  缺失则 unknown（不计数值、不伪造 0）。`MemoryStat` 强制 `source`；桶统计分别汇总 measured/estimated，
  混合 total 保守标记为 `estimated/low`。
- 前台 `load` 准入：估算（`decode+gpu`，否则 `download`）超类别预算拒绝；总量不足先淘汰 Idle，仍不足拒绝；
  错误为 `OUT_OF_MEMORY`，`details = { required, available, category, assetId, ... }`，不静默降级。
  实际值超过估算时记录 `budget-exceeded` 事件，并尽量淘汰 Idle 回收。
- 预加载准入：整个依赖闭包的未加载资产估算之和受 `budget.categories.cache` 约束（扣除 Idle cache
  与在途预加载预留），超预算拒绝 `OUT_OF_MEMORY` + `preload-rejected` 事件；无预算预留泄漏。
- LRU：仅淘汰 Idle 条目，按 `(lastUsedAt, sequence)`（注入 `clock`）最久未使用优先；约束按优先级：
  `critical` → `warning`（cache 占用 > 50% 预算）→ `maxEntries`（默认 64）→ `maxIdleBytes` → `cache` 预算 → `total` 预算。
  淘汰调用 `uploader.release`（经 GPU 表）并清空内存统计；依赖引用释放可能级联产生新的 Idle 条目并继续淘汰。
- 压力：
  - `normal`：正常加载/预加载/缓存。
  - `warning`：Idle cache 淘汰至 ≤ 50% cache 预算；预加载可用额度为剩余 cache 预算的 50%。
  - `critical`：清空全部 Idle（级联依赖）；需要实际加载的预加载全部拒绝（`OUT_OF_MEMORY` + pressure）；
    普通 `load` 仍可在预算内进行，释放后归零的 Idle 条目立即被淘汰；`InUse` 不会被强制释放。
- 显式 `evict(id)` 仅允许 Idle，返回/状态见转移表。

## GPU 资源表与泄漏检测

- `GpuResourceTable`：`register({ type, category?, scope?, label?, bytes?, bytesSource?, confidence?, release })`
  → 唯一 ID；`release(id)` 幂等（回调只调用一次，未知 id 抛 `NOT_FOUND`）；`releaseScope(scope)`；
  `list()`（含已释放）、`listLive()`、`getLeaks()`（创建未释放清单）、`stats()`（按类型/Scope 的数量与
  measured/estimated/unknown 字节）、`clear()`。字节为 number 时默认按 `estimated`，需显式
  `bytesSource: 'measured'` 或传 `MemoryStat` 才记为实测。释放回调抛错被记录（`releaseFailures`）且不破坏表。
- `AssetManager` 在 uploader 返回非空 `resource` 时自动登记条目（类型默认
  `'asset-upload'`，可由 uploader 指定 `gpuResourceType` / `gpuScope` / `label`），字节为解析后的 MemoryStat；
  释放时通过表回调委托 `uploader.release` 恰好一次。可注入共享 `GpuResourceTable`：`dispose()` 只释放
  管理器自己的条目，不整表清空外部登记资源。
- `getGpuResources()` / `getGpuLeaks()` / `getGpuStats()` 暴露诊断。

## 预加载语义补充

- `preload(ids, { priority?, signal?, scope? })` 与 `loadGroup` 都进入同一优先级调度队列（数值越大越先；
  同优先级 FIFO；默认并发上限 `maxConcurrentLoads = 4`，可配 `Infinity`）。
- 预加载完成后资源为 `Idle`（refCount 0），进入 LRU；后续 `load` 命中缓存不重复下载/解码/上传。
- 取消/失败：在途流水线被取消并清理（无半成品状态/无预留泄漏）；**在取消/失败之前已完整完成的兄弟资源
  保持 Idle 缓存**（它们是完整有效资源，继续受 LRU/预算管理）。
- `canPreload(ids)` 只做预算评估不修改状态，返回 `{ allowed, required, available, pressure, reason, ids }`。

## 已知遗留

- core `EngineErrorCode` 缺少取消/IO/网络类错误码：取消暂用 `INVALID_STATE` + `details.reason='cancelled'`；
  非 EngineError 的适配器异常包装为 `INTERNAL` 并保留 cause。
- 尚未与 `packages/graphics` 的 GraphicsDevice 做真实纹理/缓冲上传适配（当前通过 `AssetUploader` 注入）。
- manifest 是本切片的规范化结构化输入，尚未接入 `asset-compiler` 生成链路与远程资源包（remote-assets）。
- 内存统计基于注入接口提供的字节/估算，未接入平台真实内存指标；任何估算均未当作实测。
- 异步 uploader 的 GPU destroy 需要同步接口 `release()`（与显式销毁语义一致）；如需异步销毁需在适配器内处理。
