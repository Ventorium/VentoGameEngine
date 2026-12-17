# `@ventogame/remote-assets`

VentoGame P2 远程资源包核心实现：**manifest 校验 + 纯 TS SHA-256 + 断点续传（Range 分块）+ 原子替换/回滚 + Storage Budget**。

- 纯 TypeScript（strict、零第三方依赖、无 DOM / `node:` / 平台 API / 定时器）；
- 只依赖 `@ventogame/platform-services` 的类型（实现其 `RemoteAssetService` 接口）；
- 传输与存储通过接口注入：`PackTransport` / `PackStorage`；
- 证据等级：**等级 1**（fake transport / fake storage 纯核心单测，无真实网络、无真实文件系统、无真机验证）。

> 远程资源包就是 Asset Group，最终必须走 `@ventogame/assets` 的 `AssetManager` 同一套生命周期（引用计数 / LRU / 内存预算 / 显式释放）。本包只负责"把包安全取到本地并校验/原子安装"，不另起资源缓存逻辑；与 `AssetManager` 的加载适配集成留待后续切片。

## 对外 API

```ts
import {
  RemoteAssetClient,
  HttpPackTransport,
  MemoryPackStorage,
  // SHA-256 / checksum
  sha256Hex,
  formatSha256Checksum,
  parseChecksum,
  parseChecksumOrThrow,
  verifyPackFileChecksum,
  PACK_CHECKSUM_PREFIX,
  // manifest / path
  validatePackManifest,
  parsePackManifest,
  serializePackManifest,
  packManifestsEqual,
  packPayloadBytes,
  isValidPackId,
  isValidPackFilePath,
  packFilePathIssue,
  encodePackFilePath,
  // URL / 路径
  defaultPackManifestUrl,
  defaultPackFileUrl,
  packInstalledPrefix,
  packIncomingPrefix,
  DEFAULT_STORAGE_BUDGET_BYTES,
  DEFAULT_RANGE_CHUNK_BYTES,
  // 传输 / 存储
  PackStorageError,
  ChecksumParseError,
  parseContentRangeHeader,
} from '@ventogame/remote-assets';
```

主要类型（全部从入口导出）：

- `RemoteAssetClientOptions`：`{ transport, storage, engineVersion, assetVersion, baseUrl?, manifestUrl?, fileUrl?, storageBudgetBytes?, onProgress?, rangeChunkBytes? }`
- `PackStorage`、`MemoryPackStorageOptions`、`MemoryStorageFailureRule`、`MemoryStorageOperationRecord`
- `PackTransport`、`PackTransportResponse`、`PackTransportResponseHeaders`
- `FetchLike`、`FetchResponseLike`、`HttpPackTransportOptions`
- `PackManifestValidation`、`PackManifestIssue`、`ParsedChecksum`、`ParsedContentRange`

`RemoteAssetClient implements RemoteAssetService`：

- `caps: RemoteAssetCapabilities`
- `budget: StorageBudget`（同步 getter，返回最近跟踪值）
- `hasPack(packId): Promise<ServiceResult<PackPresence>>`
- `fetchPack(packId, options?): Promise<ServiceResult<PackResult>>`
- `evictPack(packId): Promise<ServiceResult<void>>`
- 额外：`refreshBudget(): Promise<ServiceResult<StorageBudget>>`（扫描已安装包恢复用量）

构造校验（抛 `TypeError` / `RangeError`，属于配置错误）：`engineVersion` / `assetVersion` 非空；`storageBudgetBytes` 非负安全整数；`rangeChunkBytes` 正安全整数；`baseUrl` 提供时必须非空，缺省时必须同时提供 `manifestUrl` 与 `fileUrl` 构造器；`onProgress` / builder 必须为函数。

## 能力（`caps`）——不伪造

| 能力 | 取值规则 |
|---|---|
| `remotePack` | 客户端实现可用时为 `{ status: 'available' }`；注意它**不**保证可安装，调用方还必须检查 `atomicReplace` |
| `resume` | `transport.supportsRange && storage.supportsAppend` → `available`，否则 `{ status: 'unavailable', reason: 'NOT_SUPPORTED', detail }` |
| `atomicReplace` | `storage.supportsAtomicReplace` → `available`，否则 `unavailable`（`NOT_SUPPORTED`） |

当 `storage.supportsAtomicReplace === false` 时，`fetchPack` **不发起任何请求、不写存储**，直接返回 `CAPABILITY_UNAVAILABLE`，`details = { packId, capability: 'atomicReplace', reason: 'atomic-replace-unsupported' }`。

## 校验和（SHA-256）

- `sha256Hex(data: Uint8Array | string): string`：纯 TS SHA-256（FIPS 180-4），字符串按 UTF-8 编码（自有 `utf8Encode` / `utf8Decode`，不依赖 `TextEncoder` / `TextDecoder`）。
- 规范格式：`PACK_CHECKSUM_PREFIX = 'sha256:'` + 64 位**小写**十六进制。
  - `formatSha256Checksum(bytes)` → `sha256:<hex>`；
  - `parseChecksum(checksum)`：严格解析，非法/不支持算法/大写十六进制返回 `null`；
  - `parseChecksumOrThrow(checksum)`：失败抛 `ChecksumParseError`（`UNSUPPORTED_ALGORITHM` / `INVALID_DIGEST_LENGTH` / `INVALID_DIGEST_CHARACTER`）；
  - `verifyPackFileChecksum(data, checksum)`：格式非法或算法不支持返回 `false`（**绝不跳过校验**）。
- manifest 中的 checksum 由 `validatePackManifest` 用 `parseChecksum` 校验；未知算法/非法格式/大写 hex 均判为**无效 manifest** → `INVALID_ARGUMENT`（`details.reason = 'file-checksum-invalid'`），不会降级跳过校验。

## Manifest 校验

`validatePackManifest(input, expectedPackId?)` 是纯函数，拒绝整个非法 manifest（`{ ok: true, manifest } | { ok: false, issue }`）：

- `packId`：非空安全路径段 `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`；提供 `expectedPackId` 时必须完全匹配；
- `engineVersion` / `assetVersion`：非空（非全空白）字符串；
- `files`：数组；每项 `{ path, sizeBytes, checksum }`：
  - `path`：POSIX 相对路径，长度 ≤ 1024；禁止绝对路径、`\`、空段、`.`/`..` 段、控制字符、保留段 `.incoming`、保留文件 `manifest.json`；不得重复；
  - `sizeBytes`：非负安全整数；
  - `checksum`：规范 `sha256:<64 lowercase hex>`；
  - 总大小不得溢出安全整数。
- 忽略额外字段；`serializePackManifest` 固定字段顺序输出规范化 JSON；`packManifestsEqual` 按 path 排序后比较 `packId` / 版本 / 每个文件的 path、size、checksum（忽略文件数组顺序）。

## URL 约定

与 `asset-compiler` 输出布局对齐（`packs/<packId>/manifest.json` + `packs/<packId>/<file path>`）：

- manifest：`${baseUrl}/packs/${encodeURIComponent(packId)}/manifest.json`
- 文件：`${baseUrl}/packs/${encodeURIComponent(packId)}/<逐段 encodeURIComponent(path)>`（保留 `/` 分隔）
- `baseUrl` 末尾 `/` 会被去除；`baseUrl = ''` 时生成根相对路径 `/packs/...`；
- 自定义覆盖：`manifestUrl(packId)` / `fileUrl(packId, path)` 构造器优先于 `baseUrl`。

示例：`baseUrl = "https://cdn.example/game"`、`packId = "chapter-1"`、`path = "files/player 1.png"` →
`https://cdn.example/game/packs/chapter-1/files/player%201.png`。

## 存储布局与原子替换契约

> **边界**：这里的“原子”是 `PackStorage.renamePrefix` 的**逻辑原子性**（成功则整体可见、失败则旧包保持原样），依赖注入适配器的契约；它**不是**文件系统掉电/进程崩溃后的持久性保证。`MemoryPackStorage` 的原子性仅存在于进程内存中。持久化适配器必须自行核验平台 API 的崩溃语义并在能力中如实声明，本包不伪造该能力。

```
packs/<packId>/manifest.json        # 已安装 manifest（规范化 JSON）
packs/<packId>/<path>               # 已安装文件（如 packs/chapter-1/files/player.png）
packs/<packId>/.incoming/manifest.json
packs/<packId>/.incoming/<path>     # staging（临时）目录；与已安装前缀隔离
```

`PackStorage` 契约（`MemoryPackStorage` 完整实现，供 Headless / 测试）：

- 路径为存储根下的 POSIX 相对路径；非法路径抛 `PackStorageError('INVALID_PATH')`；
- `append`：`supportsAppend=false` 时抛 `APPEND_UNSUPPORTED` 且不修改；支持时文件不存在则创建；
- `remove` 幂等；`removePrefix(prefix)` 删除所有以原始字符串 `prefix` 开头的键（目录语义请带结尾 `/`），幂等；
- `list(prefix)` 返回前缀匹配键，字典序升序；`list('')` 返回全部；
- `renamePrefix(from, to)`：**原子替换目标前缀**——`from` 下所有键按后缀映射到 `to` 下；`to` 原内容（包括嵌套在 `to` 下的 `from` staging 目录）被整体替换；失败时 `to` 必须保持原样；`from` 无键抛 `SOURCE_NOT_FOUND`；`to` 等于 `from` 或嵌套在 `from` 下抛 `INVALID_PATH`；`supportsAtomicReplace=false` 抛 `ATOMIC_REPLACE_UNSUPPORTED`。本包布局中 `from = packs/<id>/.incoming/`、`to = packs/<id>/`（`from` 嵌套在 `to` 内）受支持。
- `MemoryPackStorage` 额外能力：`supportsAppend` / `supportsAtomicReplace` 可配置为 `false`；`capacityBytes` 模拟容量上限；`injectFailure({ operation, pathPrefix?, times?, message? })` 失败注入（提交前触发）；`operations` 操作记录；`snapshot()` 快照；`usedBytes`；`clearFailures()` / `clearOperations()`。`renamePrefix` 基于整表副本构建后一次性提交，失败时旧目标与源保持不变。

## `fetchPack` 语义（状态机）

1. 参数校验：`packId` 非法 / `options` 非法 / `onProgress` 非函数 → `INVALID_ARGUMENT`（不请求、不触碰存储）。
2. 能力检查：`!storage.supportsAtomicReplace` → `CAPABILITY_UNAVAILABLE`（不请求）。
3. 拉取 manifest：
   - 传输异常 → `NETWORK_FAILED`（保留 `platformCode` / `platformMessage`，`details = { packId, url, stage: 'manifest' }`）；
   - HTTP 404 / 410 → `PACK_NOT_FOUND`；其他非 2xx → `NETWORK_FAILED`（`platformCode = status`，`platformMessage = 'HTTP <status>'`）；
   - JSON/结构非法 → `INVALID_ARGUMENT`（`details.reason` 为 manifest issue code）；**不触碰存储**。
4. 版本校验：`manifest.engineVersion !== engineVersion` 或 `manifest.assetVersion !== assetVersion` → `PACK_VERSION_MISMATCH`（`details = { packId, expected: { engineVersion, assetVersion }, actual: { ... } }`）；**不下载、不创建 `.incoming`、不改本地**；已有旧包保留，调用方可回退本地。
5. 本地完整性检查（`hasPack` 同一套）：读取已安装 manifest 并对每个文件做大小 + 完整 SHA-256 校验。
   - 本地完整且 manifest 与远端语义一致 → `{ status: 'ready', manifest, source: 'already-present' }`；不会再下载文件、不触发进度、不改存储（仍会拉取 manifest 做比较）。
   - 本地不存在 / 损坏 / manifest 不同 → 重新下载到 staging 后原子替换。
6. Storage Budget 预检查：`newPackBytes = Σ files[].sizeBytes`；替换同 `packId` 时扣除旧包载荷字节；若 `usedBytes - oldPackBytes + newPackBytes > totalBytes` → `PACK_STORAGE_BUDGET_EXCEEDED`，`details = { packId, requiredBytes, availableBytes, totalBytes, usedBytes, oldPackBytes, projectedUsed }`；**不下载文件、不创建 `.incoming`、不改存储、旧包保留**。
7. staging 准备：
   - `resume` 可用：若已有 `.incoming/manifest.json` 且与远端 manifest 一致，保留 partial 继续续传；否则 `removePrefix(.incoming/)` 清理后写入当前 staging manifest；
   - `resume` 不可用：先 `removePrefix(.incoming/)` 清理任何残留，再写 staging manifest；
   - 写入 staging manifest 失败 → 清理 staging，`INTERNAL`。
8. 按 manifest 文件顺序逐个下载：
   - 零字节文件：不请求网络，写入/校验空文件；
   - 已存在完整的暂存文件：直接校验（大小 + SHA-256），通过则计入进度，不请求网络；
   - **续传可用（`transport.supportsRange && storage.supportsAppend`）**：以 `rangeChunkBytes`（默认 64 KiB）为步长循环发 `Range: bytes=start-end` 请求：
     - `206`：必须带合法 `Content-Range: bytes start-end/total`；要求 `start === 当前偏移`、`total` 若提供必须等于 `sizeBytes`、`end < sizeBytes` 且 `end <= 请求 end`、`body.length === end - start + 1` 且 > 0；通过后 `append` 并推进偏移；否则 `NETWORK_FAILED`（`reason: 'invalid-content-range' | 'content-range-mismatch'`），**不追加**、保留有效 partial；
     - `200`（服务端忽略 Range）：body 长度必须等于 `sizeBytes`，用 `write` 整文件覆盖（从头写，不重复追加）；
     - `416`：删除暂时文件后发起一次**无 Range** 完整请求（仅重试 1 次）；仍失败 → `NETWORK_FAILED`（`reason: 'range-fallback'`）；
     - 404/410 → `PACK_NOT_FOUND`；其他非 2xx → `NETWORK_FAILED`（保留状态码）；
     - 网络异常 → `NETWORK_FAILED`（`platformCode` / `platformMessage` 保留）；`resume` 可用时**保留** `.incoming`（含 manifest 与已下载 partial）供下次 `fetchPack` 续传——`hasPack` 仍为 `false`，已安装状态无半成品；`resume` 不可用时清理 `.incoming`；
   - **续传不可用**：单次无 Range 完整请求，响应必须为 `200`（`206` 视为非法 → `NETWORK_FAILED`）；body 长度不符 → `PACK_CHECKSUM_MISMATCH`；失败时清理 `.incoming`。
   - 每个文件下载完成后：读取暂存文件校验大小与 SHA-256；不匹配 → **清理整个 `.incoming/`**，返回 `PACK_CHECKSUM_MISMATCH`（`details = { packId, path, expected, actual, sizeBytes, actualSize }`，后续文件不下载），不得提交/替换已安装包；旧包保留。
   - 存储操作失败（append/write/read/rename 等）→ 清理 `.incoming`，返回 `INTERNAL`（保留 `platformCode` / `platformMessage` 与 `details.storageCode`）。
9. 全部文件校验通过：写入最终 staging manifest → `storage.renamePrefix(packs/<id>/.incoming/, packs/<id>/)` 原子替换。
   - rename 失败：清理 `.incoming`（`removePrefix`），返回 `INTERNAL`（`details.stage = 'atomic-replace'`）；按存储契约旧已安装包保留；预算不变。
   - rename 成功：更新 `usedBytes` 与包大小跟踪，返回 `{ status: 'ready', manifest, source: 'downloaded' }`。

`hasPack(packId)`：

- `packId` 非法 → `INVALID_ARGUMENT`；
- 读取 `packs/<packId>/manifest.json`（不存在 → `{ present: false }`）；解析并校验 manifest（`expectedPackId = packId`）；逐个读取并完整校验所有文件大小 + SHA-256；
- 任何缺失/损坏/校验失败 → `{ present: false }`（不删除文件，供重新下载覆盖或排查）；
- 只报告本地是否完整持有，**不按当前客户端版本拒绝**；返回存储的 manifest 原样；
- 存储读失败 → `INTERNAL`。

`evictPack(packId)`：

- `packId` 非法 → `INVALID_ARGUMENT`；
- 依次 `removePrefix(packs/<id>/.incoming/)`、`removePrefix(packs/<id>/)`；不存在时幂等成功返回 `{ ok: true, value: undefined }`；不触碰其他包；
- 成功后从 `usedBytes` 扣除该包已跟踪字节；失败 → `INTERNAL`。

## 进度语义

- `total` 始终是 manifest 声明的文件载荷总字节（`Σ sizeBytes`）；空包为 `0`，**不伪造**；
- 下载期间 `loaded` 单调不减：完成文件字节 + 当前文件已落盘偏移；续传时 `loaded` 包含续传起点（例如已有 4 字节，追加一块后首个事件为 `loaded = 8`）；
- `loaded === total` 的事件**只在全部文件校验通过并完成原子替换后发送一次**（空包在提交后发送 `{ loaded: 0, total: 0 }` 一次）；任何失败路径都不会报告完成进度；
- `already-present` 不触发任何进度；
- 单次 `fetchPack` 传入的 `onProgress` 覆盖构造时的默认 `onProgress`；回调抛错被忽略，不中断下载；
- 同一 `packId` 并发 `fetchPack` 共享一次下载（in-flight 去重），并发调用各自的 `onProgress` 都会收到后续进度；不同 `packId` 的 `fetchPack` / `evictPack` / `refreshBudget` 通过内部队列串行化，保证预算检查与存储状态一致。

## Storage Budget 语义

- `StorageBudget = { totalBytes, usedBytes }`；`totalBytes` 来自 `storageBudgetBytes`，默认 `DEFAULT_STORAGE_BUDGET_BYTES = 200 * 1024 * 1024`（200 MiB）。**只是默认配置值，不是任何平台实测配额**；平台适配器必须按真实配额覆盖；
- `usedBytes` 口径：已安装包文件载荷字节（文件数据总和），**不包含** `manifest.json` 自身字节与 `.incoming/` staging partial；
- 构造后初始 `usedBytes = 0`；复用已有存储时先调用 `refreshBudget()` 扫描 `packs/` 下已安装文件恢复用量（`.incoming` 与 `manifest.json` 不计入）；
- `fetchPack` 逐包更新用量：成功安装后 `usedBytes = usedBytes - oldPackBytes + newPackBytes`；`evictPack` 扣除该包跟踪字节；
- 预算检查在下载文件之前执行，超限拒绝且不下载/不改存储、旧包保留；不允许无限制预加载/下载；部分暂存字节不计入预算，下一轮安装前会重新按整包大小校验。

## 错误映射表

| 场景 | `ServiceError.code` | 备注 |
|---|---|---|
| `packId` / options / manifest URL 非法 | `INVALID_ARGUMENT` | 不请求、不触碰存储 |
| 远端 manifest JSON/结构非法（含路径越界、重复、坏 checksum 算法、坏 size、packId 不一致） | `INVALID_ARGUMENT` | `details.reason` 为 issue code |
| 存储不支持原子替换 | `CAPABILITY_UNAVAILABLE` | `details.reason = 'atomic-replace-unsupported'` |
| manifest / 文件 HTTP 404 / 410 | `PACK_NOT_FOUND` | `details.status` |
| manifest / 文件传输异常 | `NETWORK_FAILED` | 保留 `platformCode` / `platformMessage` |
| manifest / 文件其他非 2xx | `NETWORK_FAILED` | `platformCode = HTTP status`，`platformMessage = 'HTTP <status>'` |
| 206 非法 / 不匹配 `Content-Range` | `NETWORK_FAILED` | 不追加；`reason` 区分；保留有效 partial |
| 416 回退仍失败 | `NETWORK_FAILED` | 仅重试一次 |
| 非续传路径收到 206 | `NETWORK_FAILED` | `reason = 'unexpected-partial-response'` |
| 版本不匹配 | `PACK_VERSION_MISMATCH` | `details.expected/actual`；不动本地 |
| 文件大小或 SHA-256 不符 | `PACK_CHECKSUM_MISMATCH` | 清理 `.incoming`；`details.expected/actual/sizeBytes/actualSize` |
| 超出 Storage Budget | `PACK_STORAGE_BUDGET_EXCEEDED` | 新增错误码（已加入 `@ventogame/platform-services` 的 `ServiceErrorCode` / `SERVICE_ERROR_CODES`；架构文档错误码表待同步） |
| 存储操作失败 / 原子替换失败 / 内部错误 | `INTERNAL` | 保留 `platformCode` / `platformMessage`、`details.storageCode` / `stage` |

所有服务方法返回 `ServiceResult<T>` 判别联合，不抛预期失败；`ServiceError.service` 固定为 `'remote-assets'`。

## 传输与环境适配

- `PackTransport`：`supportsRange` + `fetch(url, { range? }) → { status, body, headers? }`。
- `HttpPackTransport`：使用宿主全局 `fetch` 的**结构化访问**（`globalThis as unknown as { fetch?: FetchLike }`，不引用 DOM 类型/标识符，源码不出现裸 `fetch` 调用）；`supportsRange = true`；有 `range` 时发送 `Range: bytes=start-` 或 `bytes=start-end`；把响应转换为 `Uint8Array` 与 `content-range` / `content-length`；网络异常原样抛出由服务层包装；支持构造注入 `fetchImpl` 供测试。
- `MemoryPackStorage` 可用于 Headless / 测试；`HttpPackTransport` 可用于 Web / 支持全局 `fetch` 的 Headless 环境。
- **尚未包含**：浏览器 / 小游戏持久化存储适配器（需基于平台文件/存储 API 实现 `PackStorage` 并保证 `renamePrefix` 原子性与失败回滚契约）；真实 HTTP 服务端 / 真机验证；压缩/差分资源包；后台预下载；代码热更（小游戏不可行）。

## 已知限制

- 未验证真实 CDN / 小游戏宿主行为；`HttpPackTransport` 仅以 fake fetch 测试（等级 1）。
- 存储原子替换依赖适配器的 `renamePrefix` 契约；不满足原子性的适配器不得声明 `supportsAtomicReplace = true`。
- 预算仅跟踪已安装包载荷；若绕过客户端直接改动存储，需重新 `refreshBudget()`。
- 断点续传在网络/非 2xx 失败时保留 `.incoming` partial（`resume` 可用时）；校验失败、存储失败、原子替换失败、预算/版本拒绝路径清理或不创建 `.incoming`。
- `RemoteAssetClient` 当前未直接对接 `AssetManager` 生命周期；后续需通过 `AssetLoader` 适配器读取已安装包文件。
- 与 `asset-compiler` 的 URL/布局约定应与 W1 实际输出（`packs/<packId>/manifest.json` + `packs/<packId>/<path>`）复核。

## 测试

- `tests/remote-assets-sha256.test.ts`：SHA-256 已知向量 / 填充边界 / Unicode / 多长度与随机对照 `node:crypto`；UTF-8 编解码；checksum 解析与校验。
- `tests/remote-assets-manifest-storage.test.ts`：路径/manifest 校验、序列化与语义比较；`MemoryPackStorage` 语义、失败注入、原子替换与容量模拟。
- `tests/remote-assets-client.test.ts`：构造校验、caps、URL 约定、成功/已存在、hasPack 完整校验、预算/refresh/evict、版本不匹配、校验失败回滚、原子替换失败回滚、错误映射、并发去重、`HttpPackTransport` fake fetch。
- `tests/remote-assets-resume.test.ts`：Range 分块、跨调用断点续传、旧包共存续传、预置 partial、200 忽略 Range、416 回退、206 Content-Range 校验、非续传降级、零字节文件、续传后校验失败。
- `tests/remote-assets-boundary-static.test.ts`：源码静态边界（依赖、DOM/平台全局与类型、`globalThis` 限定、`any`、定时器、渠道名）、包配置与导出面。
