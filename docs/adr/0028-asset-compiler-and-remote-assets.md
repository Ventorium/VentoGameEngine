# ADR-0028：P2 资源管线 —— asset-compiler 与 remote-assets

- 状态：已生效
- 日期：2026-12-16
- 相关：[04-asset-lifecycle.md](../architecture/04-asset-lifecycle.md)、[08-platform-services.md](../architecture/08-platform-services.md)、[ADR-0008](0008-wgsl-single-source.md)、[ADR-0013](0013-commercialization-interface-only.md)、[ADR-0027](0027-asset-manager-core.md)

## 背景

P2 需要把导入产物变成运行时可直接消费的规范化 manifest 与资源包，并实现非商业化的远程资源包平台服务（manifest + 校验和 + 原子替换 + 断点续传）。`@ventogame/assets`（ADR-0027）只定义了 manifest 形状与注入式 loader/decoder/uploader，缺少构建期生产端、资源包分发端与端到端验收。

同时，`docs/roadmap.md` P2 的「平台服务实现（Web / Headless）：account / update / compliance / analytics 骨架」与 AGENTS.md 红线 23 及 ADR-0013 冲突：这些商业化服务在 P0–P3 只允许接口与 Capability，不允许实现。本 ADR 同时记录该范围决议。

## 决策

### 1. `asset-compiler`（构建期工具，`tools/asset-compiler/`）

- **单一输入清单**：`AssetCompilerSource`（`version:1`、`engineVersion`、`assetVersion`、`assets[]`、可选 `packs[]`）。每个 asset 声明 `id`、`type`、`source`（相对 root 的安全 POSIX 路径）、`pack?`、`dependencies?`、`category?`、`estimatedBytes?`、`metadata?`、`runtimePath?`。输入拒绝未知字段、路径越界/绝对/反斜杠、源文件包含 `.glsl`/`.hlsl`、重复 id/pack/runtimePath、依赖缺失/重复/成环、非法 category/字节数、错误版本字段。
- **兼容 `@ventogame/assets`**：资源部分通过 `normalizeAssetManifest` 复验；输出的 `manifest.json` 顶层含 `version` + `assets`（运行时可直接传入 AssetManager）与 `build` 编译元数据（`schemaVersion`、版本、`compiler`/`compilerVersion`、`checksumAlgorithm:"sha256"`、`packs[]`、`assets{id:{pack,path,sourcePath,sizeBytes,checksum}}`、可选 `shaderVariants`）。`download` 估算未提供时由真实源文件字节填充，其余字段不丢失。
- **资源包输出**：`packs/<packId>/manifest.json` 是 `PackManifest` 的结构超集（`packId`、`engineVersion`、`assetVersion`、`checksumAlgorithm`、`files[{path,sizeBytes,checksum,assetId}]`）；文件原样复制到 `packs/<packId>/<path>`；`path`、`packId` 与校验和由共享纯函数校验。校验和统一 `sha256:<64 位小写 hex>`，算法在顶层与每个 pack manifest 声明。
- **WGSL 变体**：显式传入 `shaderSrcDir` 时只允许扁平 `.wgsl` 源，通过 `buildShaders`（naga 31.0.1，构建期）生成 GLSL ES 3.00 + naga meta 到 `<out>/shaders/` 并记入 `build.shaderVariants`（路径/大小/校验和）。工具不调用运行时转译、不硬编码/手写 GLSL；lint/naga 失败使整次编译失败。
- **确定性与原子写入**：所有数组/键按 UTF-16 code unit 排序、metadata 递归排序、2 空格缩进 + 末尾换行、不写时间戳/绝对路径；先写同级 staging 并 `validateCompiledOutput` 自校验，再通过重命名替换旧 `outDir`（失败恢复旧目录并清理 staging）。`outDir` 不得与输入目录/文件重叠。
- **CLI 与库**：`compileAssets`、`validateCompiledOutput`、`formatCompiledJson`、`computeFileSha256`、`runCli`、`runCheckCli`；CLI 支持 `--input/--out/--root/--shader-src-dir/--skip-cargo-build/--json/--quiet/--check/--help`，退出码 `0` 成功 / `1` 编译或校验失败 / `2` 用法错误；`--json` stdout 为单行结构化结果。

### 2. `@ventogame/remote-assets`（纯 TS 核心实现，`packages/remote-assets/`）

- **依赖方向**：只依赖 `@ventogame/platform-services` 的接口/错误类型与自身源码；无 DOM/Node/第三方/平台标识符；`HttpPackTransport` 通过 `globalThis` 的结构类型访问宿主 `fetch`。
- **校验和**：零依赖纯 TS UTF-8 + SHA-256（`sha256Hex`/`formatSha256Checksum`/`parseChecksum`/`verifyPackFileChecksum`）；只接受 `sha256:<64 位小写 hex>`；manifest 中未知/非法算法判为无效 manifest（`INVALID_ARGUMENT`），不跳过校验。
- **注入接口**：
  - `PackStorage`：`supportsAppend`、`supportsAtomicReplace`、`read/write/append/stat/remove/removePrefix/renamePrefix/list`；`MemoryPackStorage` 提供内存实现与失败注入；持久化浏览器/小游戏存储适配器待后续按平台语义实现并验证能力。
  - `PackTransport`：`supportsRange`、`fetch(url, {range?})`；`HttpPackTransport`（真实 `fetch`，发 `Range: bytes=start-end`，读取 `content-range`/`content-length`）与测试用 `FakePackTransport`。
- **`RemoteAssetClient implements RemoteAssetService`**：
  - `caps` 如实：`remotePack` 在客户端可用时为 available；`resume = transport.supportsRange && storage.supportsAppend`；`atomicReplace = storage.supportsAtomicReplace`。`atomicReplace` 不可用时 `fetchPack` 返回 `CAPABILITY_UNAVAILABLE`，不请求、不写存储。
  - URL 默认：`<baseUrl>/packs/<packId>/manifest.json` 与 `<baseUrl>/packs/<packId>/<逐段编码 path>`，与 asset-compiler 输出布局一致；可用 `manifestUrl`/`fileUrl` 覆盖。
  - 存储布局：已安装 `packs/<packId>/manifest.json` + `packs/<packId>/<path>`；暂存 `packs/<packId>/.incoming/`。校验全部通过后写暂存 manifest 并 `renamePrefix(.incoming/, <packId>/)` 原子替换；旧包在替换前保持原样，失败不产生已安装半成品。
  - `hasPack`：读取已安装 manifest 并对每个文件完整校验大小 + SHA-256；缺失/损坏返回 `{present:false}`（不删除文件）。`fetchPack` 已持有且 manifest 一致返回 `ready/source:'already-present'`，不下载、不触发进度。
  - 版本校验：`engineVersion`/`assetVersion` 不匹配返回 `PACK_VERSION_MISMATCH`，不下载、不创建暂存、不改本地（本地旧包保留，调用方回退本地）。
  - 续传：resume 可用时按 `rangeChunkBytes`（默认 64 KiB）分段 Range 下载；校验 `206` 的 `Content-Range`（start/end/total/body 长度）后追加；服务端忽略 Range 返回 `200` 时整文件覆盖从头写；`416` 时清理 partial 后一次无 Range 完整重试；网络/非 2xx 失败保留 `.incoming` 供下次续传。resume 不可用时单次无 Range 请求并清理残留 partial。零字节文件不发请求。
  - 回滚：校验和不匹配/大小不符清理整个 `.incoming` 并返回 `PACK_CHECKSUM_MISMATCH`（details 含 `packId/path/expected/actual/sizeBytes/actualSize`）；不后续下载；旧已安装包保留。下载/存储/原子替换失败映射 `NETWORK_FAILED`/`INTERNAL` 并保留平台信息；替换失败依赖存储的原子契约保持旧包。
  - 进度：`total` 恒为 manifest 文件载荷总大小（不伪造），`loaded` 单调；续传首事件包含已有字节；`loaded === total` 仅在全部校验 + 原子替换成功后发送一次；失败不报告完成；回调异常被隔离。
  - Storage Budget：`totalBytes` 来自 `storageBudgetBytes`（默认 200 MiB 仅默认值，非平台实测）；`usedBytes` 为已安装包载荷字节（不含 manifest/`.incoming`），成功后按差值更新，`refreshBudget()` 扫描恢复；超预算在下载前拒绝并返回新增错误码 `PACK_STORAGE_BUDGET_EXCEEDED`（details 含 `requiredBytes/availableBytes/oldPackBytes/projectedUsed`），不请求文件、不改存储、旧包保留。
  - `evictPack` 删除已安装与 `.incoming`，幂等成功并扣除预算；同 pack 并发 `fetchPack` 共享一次下载，不同 pack 操作串行。
  - `PACK_STORAGE_BUDGET_EXCEEDED` 是对 `platform-services` 统一错误码表的非商业化扩展（追加到 `ServiceErrorCode`/`SERVICE_ERROR_CODES`），需同步 `08-platform-services.md`。

### 3. 平台服务范围（解决 roadmap 与 ADR-0013 的冲突）

- ADR-0013 与 AGENTS.md 红线 23 继续优先：**P0–P3 商业化/渠道服务（account / ads / commerce / update / compliance / social / analytics / gameplay-state）只保留接口、Capability 与错误码，不实现任何骨架或 mock 渠道**。
- `remote-assets` 属于远程资源分发基础设施（不在 ADR-0013 的商业化清单中，接口注释明确实现推迟到 P2/P5），因此在 P2 实现其纯核心客户端与本地 HTTP/文件系统验证。
- `docs/roadmap.md` 中 P2 的 account / update / compliance / analytics 骨架按 ADR-0013 推迟到 P4/P5（商业化实施阶段）；P2 不再实现它。

## 证据与限制

- `tools/asset-compiler`：构建期工具单测（等级 1）；未做二进制解码/压缩/图集/纹理格式转换/音频转码/内容去重/增量编译，不自动分析二进制内部依赖（需输入清单声明）。
- `@ventogame/remote-assets`：fake transport/storage 单元与集成测试（等级 1）；P2 验收集成 15 项覆盖编译→取包→AssetManager→30 轮场景切换（fake GL，等级 1）、回滚/版本回退/预算/断点续传/并发，不是真机内存实测。
- `tools/spikes/remote-assets-http`：本机真实 Bun HTTP + 临时文件系统真实 `fetch`/`fs`（等级 2 仅本机本地服务），49/49 检查；不代表远程 CDN/TLS/网络抖动/微信/手机真机。
- **原子性边界**：`renamePrefix` 是注入存储的逻辑原子契约（成功整体可见 / 失败旧包不变），不声称掉电或进程崩溃后的持久原子；`MemoryPackStorage` 只在内存语义上满足。持久化适配器须按平台 API 实测后声明 `supportsAtomicReplace`，本 ADR 不给该能力背书。
- 未实现：浏览器/小游戏持久化 `PackStorage` 适配器（需按平台原子语义验证 `supportsAtomicReplace`）、真实 CDN 部署、鉴权/压缩/差分包/后台预下载、超时/取消/重试、流式写盘；生产化 GraphicsDevice `AssetUploader` 适配器仍只在测试 helper 中。
- 性能/内存数据来自注入适配器上报的 measured 字节与 manifest 估算，不是驱动/平台真实内存指标；默认预算不是平台配额。

## 后果

- P2 资源管线可从输入清单确定性构建 manifest/资源包/着色器变体，并通过 `RemoteAssetClient` 下载校验、原子安装、续传与预算约束。
- 商业化平台服务范围冲突有明确 ADR 决议，后续若要在 P2 实现必须新增 ADR 修订 ADR-0013。
- 后续需要平台存储适配器与真实 CDN/真机验证，以及生产化 GPU 上传适配器与场景/热更新集成。
