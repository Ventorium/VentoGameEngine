# ADR-0027 — P2 资源管理核心包 `@ventogame/assets`（八态状态机、依赖/引用、预加载、LRU/预算、GPU 资源表）

> 状态：已生效 ｜ 日期：2026-12-16
> 关联：[architecture/04-asset-lifecycle.md](../architecture/04-asset-lifecycle.md)（规格来源）、[architecture/00-overview.md](../architecture/00-overview.md)、[architecture/08-platform-services.md](../architecture/08-platform-services.md)、[ADR-0009](0009-platform-services-layer.md)
> 影响文档：[architecture/00-overview.md](../architecture/00-overview.md)、[architecture/04-asset-lifecycle.md](../architecture/04-asset-lifecycle.md)、[roadmap.md](../roadmap.md)、[README.md](../README.md)

## 背景

P2 资源管理需要把 `docs/architecture/04-asset-lifecycle.md` 的八态状态机、引用计数/Scope、依赖图、预加载、LRU/内存预算、内存压力与 GPU 资源泄漏检测落成可测试、可被 Runtime/Platform Services 复用的核心层。该层必须保持纯 TypeScript、不依赖 DOM/平台/图形 API（加载、解码、GPU 上传与销毁通过注入接口适配），否则会破坏 Runtime Core → Platform Adapter 的依赖方向并让后续平台适配重复实现生命周期。P2 首个切片先交付资源管理核心包，不包含 `asset-compiler`、`remote-assets` 网络包、GraphicsDevice 上传适配器与 Studio。

## 决策

### 1. 包与依赖边界

- 新增 `packages/assets`（`@ventogame/assets`），唯一运行时依赖 `@ventogame/core`（`EngineError`、`SystemClock`）；入口 `packages/assets/src/index.ts`，根 `tsconfig.json` 注册路径 `@ventogame/assets`，根 `typecheck` 纳入 `packages/assets/tsconfig.json`。
- 适配接口：`AssetLoader.load(id, ctx) → Promise<AssetLoadResult | ArrayBuffer | Uint8Array>`；`AssetDecoder.decode(id, data, ctx) → Promise<DecodedPayload>`；`AssetUploader.upload(id, decoded, ctx) → Promise<GpuUploadResult>`、`release(id, resource)`（同步显式释放 GPU 资源），可选 `dispose()`。核心包不解析业务语义、不直接调用 GraphicsDevice。
- 取消信号使用结构化 `CancellationSignal`（标准 `AbortSignal` 结构兼容，无 DOM 类型），同时提供 `createCancellationController()`。

### 2. 八态状态机（唯一权威：`ASSET_STATE_TRANSITIONS`）

```text
Unloaded → Queued → Loading → Decoded → GpuReady → InUse → Idle → Released
```

- 合法转移表见 `packages/assets/src/state.ts` 与 `packages/assets/README.md`；非法转移抛 `EngineError('INVALID_STATE')`；非 GPU 资源也完整经历 `Decoded → GpuReady → InUse`（默认 no-op uploader，不跳过阶段、不伪造 GPU 资源）。
- **`Released` 为可复用终态**：保留注册信息、无内存占用；再次 `load` 显式走 `Released → Queued`；`Idle` 缓存命中走 `Idle → InUse` 不重新加载；`InUse → Released` 仅 `dispose()` 强制清理允许；`InUse` 不可 `evict`。
- 状态变化同步通知 `onStateChange` / `onEvent`；回调抛错被捕获并计入 `getLoadStats().eventCallbackErrors`，不破坏内部状态。
- 每资源记录 `failedStage`（`download | decode | upload | dependency`）、`lastError`、分阶段内存统计（download/decode/gpu，`MemoryStat` 明确 `measured`/`estimated`/unknown）、状态历史（可配上限）、引用计数与 LRU 元数据。

### 3. 加载、重试与取消

- 每阶段独立重试：默认 `maxAttempts=3, baseDelayMs=100, maxDelayMs=2000`，退避 `min(maxDelayMs, baseDelayMs * 2^(attempt-1))`；`sleep` 可注入（测试用 fake，无真实定时器）；默认 sleep 通过结构化 `globalThis` 定时器并监听取消。
- 阶段失败耗尽后：清理已占用中间资源（decoded、GPU 资源/表条目、依赖引用、预算预留），状态 → `Released`，记录 `failedStage`/`lastError`（保留 EngineError code/cause，非 EngineError 包装 `INTERNAL` 保留 cause）；所有等待者 reject 同一个 `EngineError`；失败后可再次 `load`。
- 依赖失败：目标 `failedStage='dependency'`，`lastError.cause` 指向依赖错误。
- 取消：单个等待者取消只拒绝该等待者并释放其引用；其他等待者仍需要时底层流水线继续。全部等待者取消时 abort 底层 signal；排队阶段 → `Unloaded`（未调用 loader、无资源），活跃阶段 → `Released` 并清理；阶段忽略 abort 迟到返回时丢弃结果（迟到上传若带 resource 立即 `uploader.release`，不登记 GPU 表）；取消错误使用 `EngineError('INVALID_STATE')` + `details.reason='cancelled'`，配合 `isAssetCancelledError()` 判断（core 暂无取消专用码，列为后续迁移项）。
- `uploader.release` 抛错被记录为事件/计数，不中断清理；uploader 在返回结果前失败需自行释放半成品，若返回 resource 但结果字段非法触发重试，manager 先 `uploader.release` 旧 resource。

### 4. 依赖图、引用计数与 Scope

- 从规范化 manifest 构建 DAG（`normalizeAssetManifest` 校验缺失/重复依赖、非法 id；`findDependencyCycle` 在构造/加载时检测循环并报 `INVALID_ARGUMENT` 含环路径，不进入运行时死循环）。
- 加载目标自动递归加载依赖（独立依赖并行；目标在依赖就绪后开始自身加载/解码/上传）；使用者持有直接依赖引用直到自身 `Released` 时逆序释放；共享资源因其他引用保持 `InUse`，不因单个场景/Scope 退出释放。
- 并发 `load` 去重为一次 loader/decoder/uploader 调用；每个等待者独立引用（加载期间 `refCount` = 等待者数）；句柄 `release()` 幂等，`addRef()` 增加引用（已释放句柄 `addRef` 抛 `INVALID_STATE`，外来句柄 `release` 抛 `NOT_FOUND`）；`getUnreleasedHandles()` 列出未释放外部句柄（泄漏检测）。
- Scope/Group：`loadGroup(scope, ids, options?) → AssetGroup { scope, ids, handles, release() }`；`load(id, { scope })` 归属 scope；`releaseScope(scope)` 释放该 scope 存活句柄并返回数量（未知/重复幂等返回 0）；`preload(ids, { scope })` 只记录 `ownerScopes` 元数据不持有引用；`loadGroup` 任一项失败时取消/回滚本组（已获句柄释放、挂起加载取消、无泄漏）。

### 5. 预加载、LRU 与内存预算

- 默认预算：`total=128 MiB`，`textures=64`、`audio=16`、`geometry=32`、`wasm=16`、`cache=32`（MiB；可覆盖，支持扁平或 `categories` 写法）。
- 记账：download 字节仅诊断；常驻 accounted = decode + gpu；资源 `Idle` 时占用归 `cache` 桶，其他常驻状态归原始类别（`AssetDefinition.category` 可覆盖；json/binary/未知→cache）；`total` 为桶之和。估算/实测严格区分：loader/decoder/uploader 显式 `bytes`/`measuredBytes` 标 `measured`，仅估算或 manifest 回退标 `estimated`，缺失为 unknown（不计数值、不伪造 0）；混合桶 total 保守标 `estimated/low`。
- 前台 `load` 准入：估算（decode+gpu，否则 download）超类别预算拒绝 `OUT_OF_MEMORY`（details 含 required/available/category/assetId），总量不足先淘汰 Idle，仍不足拒绝；实际值超估算记录 `budget-exceeded` 并尽量淘汰 Idle；不静默降级。
- 预加载：依赖闭包估算之和受 `budget.categories.cache` 约束（扣除 Idle cache 与在途预加载预留），超预算拒绝 `OUT_OF_MEMORY` + `preload-rejected` 事件；`canPreload` 无副作用；优先级队列（高优先级先加载）；取消/失败回滚在途流水线并清空预留，已完整完成的兄弟资源保持 `Idle`；完成后进入 `Idle` + LRU，后续 `load` 命中缓存不重复加载。
- LRU：只淘汰 `Idle`，按 `(lastUsedAt, sequence)`（注入 `clock`）最旧优先；约束顺序 `critical → warning(cache > 50%) → maxEntries(默认 64) → maxIdleBytes → cache 预算 → total 预算`；淘汰调用 `uploader.release`（经 GPU 表）并清空统计；依赖引用释放可级联产生新的 Idle 条目并继续淘汰。
- 压力：`normal` 正常；`warning` 将 Idle cache 淘汰至 ≤ 50% cache 预算且预加载可用额度为剩余 50%；`critical` 清空全部 Idle（级联）、需要实际加载的预加载全部拒绝（`OUT_OF_MEMORY` + pressure），普通 `load` 仍可在预算内进行，归零 Idle 立即淘汰；`InUse` 不被强制释放。`setPressure`/`evict(id)` 显式 API；无限制预加载被预算拒绝。

### 6. GPU 资源表与泄漏检测

- `GpuResourceTable`：`register({ type, category?, scope?, label?, bytes?, bytesSource?, confidence?, release }) → id`；`release(id)` 幂等（回调恰好调用一次，未知 id `NOT_FOUND`）；`releaseScope(scope)`；`list()`/`listLive()`/`getLeaks()`（创建未释放清单）；`stats()` 按类型/Scope 汇总数量与 measured/estimated/unknown 字节；`clear()`。字节默认 `estimated`，显式 `bytesSource:'measured'` 或 `MemoryStat` 才标实测；释放回调抛错被记录且不破坏表。
- `AssetManager` 在 uploader 返回非空 `resource` 时自动登记（类型默认 `'asset-upload'`，可指定 `gpuResourceType`/`gpuScope`/`label`，字节为解析后的 `MemoryStat`）；释放时经表回调委托 `uploader.release` 恰好一次；可注入共享 `GpuResourceTable`，`dispose()` 只释放管理器自有条目，不整表清空外部资源。`getGpuResources/getGpuLeaks/getGpuStats` 暴露诊断。

### 7. 诊断与可测试性

- 诊断 API：`getState/getRefCount/getStateHistory/getAssetInfo/getLoadStats/getUnreleasedHandles/getGpuResources/getGpuLeaks/getGpuStats/getMemoryStats/getStats/getPressure/getScopeList/canPreload`；`dispose()` 拒绝后续 load（`INVALID_STATE`）并清理队列/LRU/资源。
- 依赖注入 `clock`、`sleep`、loader/decoder/uploader、`onEvent`/`onStateChange`，测试不使用真实定时器/网络/GPU。

## 理由

- 04 文档的八态与预算语义需要单一权威实现，后续 `asset-compiler`、`remote-assets`、GraphicsDevice 上传适配器、场景管理与 Studio 都消费同一套状态/引用/预算/泄漏模型，避免平行缓存。
- 纯核心包 + 注入适配器使平台差异（小游戏文件系统、远程下载、浏览器 ImageBitmap）不进入 Runtime Core，并可在无 GPU 环境完整测试。

## 后果

### 正面

- 八态状态机、依赖/引用/Scope、并发去重、重试退避、取消清理、预加载预算、LRU/压力、GPU 资源表与泄漏检测均有实现和单测（`tests/assets-*.test.ts` 90 项；全量 1604 项 / 87 文件；`bun run typecheck` 通过，含根 config 注册 `@ventogame/assets`）。
- 反复 load/release、场景组切换、预算/LRU/压力释放后的内存统计回落与未释放句柄清单可在纯内存测试中验证，不把估算当实测。

### 负面 / 约束

- 取消错误暂映射 `INVALID_STATE` + `details.reason='cancelled'`；后续在 core 增加专用码时需保留兼容别名。
- `asset-compiler`、规范化清单生成、remote-assets 网络包/校验和/原子替换/断点续传、真实 `GraphicsDevice` 上传适配器、平台服务（account/update/compliance/analytics）、Studio/Profiler、场景热更新均未实现；P2 验收（反复切场景无持续内存增长、远程包回滚等）尚未完成。
- 内存统计基于注入接口上报的字节/估算，未接平台真实内存指标；异步 GPU destroy 尚无异步释放契约（`uploader.release` 同步）。
- `packages/assets` 尚未接入 Runtime/Scene/Engine；现有 `examples/web-2d-demo`/`web-gpu-demo` 仍直接创建/销毁纹理。

## 实现状态

- 2026-12-16：`@ventogame/assets` P2 首个垂直切片落地：`packages/assets/src/{types,errors,state,manifest,dependency-graph,memory,lru,cancellation,gpu-resource-table,asset-manager,index}.ts`；`tests/assets-{state-machine,manager,preload-budget,gpu-resource-table,boundary-static}.test.ts` 90 项；根 `tsconfig.json` 路径与 `package.json` typecheck 纳入。证据等级：纯核心单测（无 GPU/平台/真机），非真机验证。
