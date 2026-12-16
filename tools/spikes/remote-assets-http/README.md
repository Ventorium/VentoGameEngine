# Remote Assets HTTP + 真实文件系统 Spike（`@ventogame/remote-assets` 本地集成验证）

这是 **remote-assets 真实本地 HTTP + 真实文件系统 spike**：用 `Bun.serve` 在 `127.0.0.1`
随机端口提供由真实 `tools/asset-compiler` `compileAssets` 编译出的资源包目录，用真实的
`HttpPackTransport`（宿主 `globalThis.fetch`，**不 mock 网络**）与真实 `FilePackStorage`
（`node:fs/promises` 写入 `mkdtemp` 临时根目录，**不 mock 文件系统**）驱动真实
`RemoteAssetClient`，验证 Range / 206 / 416 / 断点续传 / 校验和回滚 / 原子目录替换 /
Storage Budget / 版本不匹配回退本地等行为。

> **证据等级：本地 HTTP + 临时文件系统（`evidenceLevel: "local-http-and-filesystem"`，等级 2，仅限本机）**
>
> 本 spike 只能证明 **本机 Bun 1.4.5 启动的本地回环 HTTP 服务（`Bun.serve`，`127.0.0.1`）+
> 本机临时目录真实文件系统** 上，`RemoteAssetClient` + `HttpPackTransport` + `FilePackStorage`
> 的真实执行结果。
> **它不是远程 CDN / 真实互联网 / TLS / 网络抖动验证，不是微信小游戏 / 抖音小游戏持久化存储验证，
> 也不是手机 / 任何真机验证**（AGENTS.md §6.4：模拟器 / 桌面通过 ≠ 真机通过）。`supportsAtomicReplace`
> 只依赖本机 POSIX 同目录 `rename` 语义，不代表小游戏宿主文件 API 具备相同保证。未覆盖项见文末。

## 0. 2026-12-16 实测结论（先看这里）

**结论：49 / 49 项检查全部通过，`run.ts` 退出码 0（`ok: true`）。未发现 `packages/remote-assets`
在本 spike 场景下的真实生产缺陷（详见「风险与后续建议」）；未修改 `packages/**`、`docs/**` 或根配置。**

- 运行命令：`bun run tools/spikes/remote-assets-http/run.ts --json --out /tmp/remote-assets-http-report.json`
- 退出码：**0**；`ok: true`；`checks: 49/49 PASS`；`durationMs: 131`（本机单次实测，随机器波动）
- 环境：macOS arm64（`process.platform: "darwin"`），**Bun 1.4.5**；零第三方依赖、无 Chrome/CDP、无 cargo
  （fixture 编译不传 `shaderSrcDir`，不触发 naga 构建）
- 本地 CDN：`http://127.0.0.1:61010`（`Bun.serve({ hostname: '127.0.0.1', port: 0 })` 随机端口；
  端口每次运行不同）；本次共处理 **201** 个真实 HTTP 请求，发送 **22268** 字节；状态分布
  `200: 23`、`206: 172`、`404: 3`、`416: 2`、`500: 1`
- 编译器（真实 `compileAssets`）：`packs: 2`（`base`、`chapter-1`）、`assets: 7`、`files: 7`、
  `totalBytes: 766`；v1 fixture：`base` 5 个文件 430 B、`chapter-1` 2 个文件 336 B；
  v2 fixture：`base` 5 个文件 517 B（含新文件 `maps/new-area.bin`，移除了 `legacy/only-v1.txt`）、
  `chapter-1` 2 个文件 353 B；文件名含空格 `texts/hello world.txt` 验证 URL 编码，另有零字节文件
  `audio/silence.bin`
- 首次取包（`base` v1，`rangeChunkBytes = 32`）：`ready / downloaded`；
  **16 个文件 Range 请求全部为 `Range: bytes=start-end` → `206` + `Content-Range` + 对应 `Content-Length`**
  （`base` 共 5 个文件，其中零字节文件不发文件请求；430 B 被拆成 16 个 chunk；HTTP 请求含 1 次
  manifest GET 200，共 17 个请求）；进度 **17** 个事件、单调递增、最终 `loaded=total=430`；
  磁盘 6 个文件（`manifest.json` + 5 个载荷），`hasPack: true`，`budget.usedBytes=430`；
  再次 `fetchPack` → `already-present`，只发 1 次 manifest GET（200），**0 个文件请求**、0 进度、磁盘不变；
  `texts/hello%20world.txt` 编码请求实际出现在日志中
- 断点续传（`chapter-1` v1，目标文件 `maps/level-1.bin` 260 B，32 B chunk）：服务端对目标文件第 2 个
  Range 请求返回 **500**（请求 `Range: bytes=32-63`，响应 500，`bytesSent=0`）→ 第一次 `fetchPack`
  返回 `NETWORK_FAILED`（`details.stage=download`、`status=500`、`offset=32`）；磁盘保留
  `.incoming/manifest.json`、已下载完整的 `dialogue/intro.txt` 与 **32 B** 的
  `.incoming/maps/level-1.bin`（字节内容等于目标前 32 B）、无已安装 `packs/chapter-1/manifest.json`、
  `hasPack: false`、`usedBytes=0`、未发出完成进度。第二次 `fetchPack`：只请求 1 次 manifest，
  已完成文件 `dialogue/intro.txt` **0 次文件请求**，从 **`bytes=32-63`** 继续（`resumeStartOffset=32`），
  剩余 **8** 个 206 chunk，共 9 个请求（1 manifest + 8 file），最终校验通过并原子替换；
  进度包含续传起点并最终 `loaded=total=336`；无 `.incoming`、无备份残留，`usedBytes=336`
- 校验失败回滚：已安装 `base` v1（430 B）；发布 v2（517 B，含 `maps/new-area.bin`，移除
  `legacy/only-v1.txt`）并篡改 `config/game.json`（保持长度）→ `fetchPack` 在下载该文件后返回
  **`PACK_CHECKSUM_MISMATCH`**（`expected=sha256:1aecd038…`、`actual=sha256:027fd5d7…`，
  `sizeBytes=actualSize` 相同，后续文件未请求）；旧 v1 包磁盘字节完全不变（`oldPackPreserved: true`）、
  `hasPack: true` 返回 v1 manifest、`.incoming` 清理、无备份残留、预算仍为 **430**（不变）；
  修复服务端后重试 → `downloaded`，v2 生效（新文件出现、旧 v1 文件被移除，517 B，无残留）
- 版本不匹配：本地已有 `chapter-1` v1（336 B）；服务端 manifest 被改为
  `engineVersion=engine-9.9.9` / `assetVersion=asset-9.9.9` → 返回 **`PACK_VERSION_MISMATCH`**，
  仅 **1 次 manifest GET**、**0 次文件请求**；本地 v1 完整保留（`hasPack: true`、磁盘不变、无残留）；
  空存储下同样返回 `PACK_VERSION_MISMATCH` 且不创建任何 pack 目录/文件
- Storage Budget：`storageBudgetBytes` 小于单包（1 B）时 `PACK_STORAGE_BUDGET_EXCEEDED`，仅 1 次
  manifest 请求、0 文件请求、磁盘空；复用已装 `base` v2 的存储（`refreshBudget()` 恢复
  `usedBytes=517`），预算 `517+336-1=852` 时请求 `chapter-1` → `PACK_STORAGE_BUDGET_EXCEEDED`
  （`requiredBytes=336`、`availableBytes=335`、`projectedUsed=853`、`oldPackBytes=0`），0 文件请求、
  磁盘与旧包不变；`evictPack('base')` 删除目录并使 `usedBytes: 517 → 0`，再次 `evictPack` 幂等成功；
  同预算下再取 `chapter-1` 成功（`usedBytes=336`）；新 client 更高预算（981 B）`refreshBudget()`
  恢复 `usedBytes=336` 后取 `base` 成功（`usedBytes=853`）
- 原子替换失败回滚：已安装 `chapter-1` v1（336 B）；服务端发布 v2（353 B）；`FilePackStorage`
  注入 `renamePrefix` 在 `after-backup` 阶段失败（旧目标已重命名为备份后、staging 覆盖前抛出
  `INJECTED_FAILURE`）→ `RemoteAssetClient` 返回 **`INTERNAL`**（`details.stage="atomic-replace"`、
  `details.storageCode="INJECTED_FAILURE"`、`platformCode="INJECTED_FAILURE"`）；存储统计
  `injectedRenameFailures=1`、`backupRestores=1`；备份被 `rename` 回目标，旧 v1 包磁盘字节完全不变
  （`oldPackPreserved: true`）、`.incoming` 由客户端清理、无备份残留、预算仍为 336；再次重试（注入已消耗）
  → `downloaded`，v2 生效（353 B，无 `.incoming` / 无 `.vento-backup-*` 残留）
- 文件系统持久化与最终残留扫描：新 `FilePackStorage` + 新 `RemoteAssetClient` 实例打开既有存储根，
  `refreshBudget()` 恢复 `usedBytes=430`、`hasPack: true`，再次 `fetchPack('base')` 为
  `already-present`（1 次 manifest 请求、0 文件请求、0 进度、磁盘不变）；最终扫描 **10** 个存储根：
  `.incoming` 残留 **0**、`.vento-backup-*` 残留 **0**、已安装包目录 **8** 个
- HTTP 协议直测（真实 `fetch` 对本地 `Bun.serve`）：
  - 全量 manifest GET → `200`、`Content-Length: 1132`、`Accept-Ranges: bytes`、字节一致
  - `Range: bytes=4-9` → **206**、`Content-Range: bytes 4-9/200`、`Content-Length: 6`、
    body 6 字节且等于文件切片；请求日志记录 `rangeHeader/status/contentRange/bytesSent`
  - 越界 `Range: bytes=200-` → **416**、`Content-Range: bytes */200`、body 0 字节
  - 非法 `Range: bytes=9-4` → **416**、`Content-Range: bytes */200`、body 0 字节
  - `HEAD` → `200`、`Content-Length: 200`、无 body
  - 不存在文件 / 不存在 manifest → `404`；客户端取不存在 pack → `PACK_NOT_FOUND`（1 次 manifest 404，0 文件请求）
  - 服务端忽略 Range 返回 `200` 全量：目标文件首个 Range 请求得到 `200` / 200 字节
    （fault=`ignore-range`），客户端整文件覆盖后校验成功、安装干净
- 自检：`bun run tools/spikes/remote-assets-http/check-json.ts` → `json ok (ok=true, exit=0, checks=49/49)`
- 临时目录：默认清理，运行结束后 `vento-remote-assets-http-*` 无残留；`--keep-temp` 时保留并打印路径
  （本次手工验证后已移除保留目录）

## 1. 目录与文件

| 路径 | 职责 |
|---|---|
| `tools/spikes/remote-assets-http/run.ts` | Driver：CLI 解析、fixture 编译、启动本地 CDN、顺序执行 8 组场景、收集 `checks[]`/`summary`、JSON 报表、清理/信号/超时、退出码 |
| `tools/spikes/remote-assets-http/cdn-server.ts` | 真实本地 HTTP 服务：`Bun.serve`（`127.0.0.1`、`port: 0`）、静态提供编译输出目录、`Range` 解析（导出 `parseRangeHeader`）、206/416/200/HEAD/404、故障注入（500 / ignore-range）、请求日志 |
| `tools/spikes/remote-assets-http/file-storage.ts` | 真实文件系统 `FilePackStorage implements PackStorage`：`node:fs/promises`、路径/符号链接防逃逸、append、`renamePrefix` 备份+覆盖+失败恢复、失败注入与统计 |
| `tools/spikes/remote-assets-http/fixture.ts` | 临时项目 fixture（v1/v2，2 个 pack，文本/二进制/零字节/带空格路径）、真实 `compileAssets` 调用、pack 发布/篡改/manifest 版本改写、磁盘快照/安装包检查/残留扫描 |
| `tools/spikes/remote-assets-http/check-json.ts` | 报表结构/一致性校验纯函数 `validateRemoteAssetsHttpReport(report, exitCode?)` + `--json` stdout 自检（含校验器反向变异自检） |
| `tools/spikes/remote-assets-http/types.ts` | 报表类型（`RemoteAssetsHttpReport`、`checks`、`summary` 各场景字段、`diagnostics`） |
| `tools/spikes/remote-assets-http/README.md` | 本文档 |
| `tests/remote-assets-http-spike.test.ts` | 静态契约测试（不启动服务、不写文件）：文件/依赖白名单、关键实现标记、CLI 解析、`parseRangeHeader` 纯函数、README 证据等级/实测/未覆盖声明、报表校验器正反例 |

零第三方依赖：不新增 `package.json` / `node_modules`，只用 Node 内建、Bun 内建、
`@ventogame/remote-assets`（生产包，只读）与 `tools/asset-compiler/lib`（真实编译器）；
不修改 `packages/**`、`docs/**`、根配置或其他 `tools/**`。

## 2. 真实链路

```
tools/spikes/remote-assets-http/fixture.ts
  创建临时项目 project-v1/ project-v2/（JSON 源清单 + 源文件）
  → tools/asset-compiler compileAssets({ sourcePath, rootDir, outDir })（无 shaderSrcDir，不触发 cargo）
  → cdn-v1/ cdn-v2/（manifest.json + packs/base/... + packs/chapter-1/...）
  → 复制 cdn-v1 → cdn-live/（服务端根目录；后续按场景发布 v1/v2 或篡改）
  → startLocalCdnServer(cdn-live) = Bun.serve({ hostname:'127.0.0.1', port:0 })
  → RemoteAssetClient({
        transport: new HttpPackTransport(),   // 真实 globalThis.fetch，无 fetchImpl/mock
        storage: new FilePackStorage(root),   // 真实 node:fs/promises 临时目录
        baseUrl: server.url,                  // 默认 URL 约定 /packs/<id>/manifest.json + /packs/<id>/<path>
        rangeChunkBytes: 32,                  // 小 chunk 强制多段 Range 请求
        engineVersion / assetVersion, storageBudgetBytes...
    })
  → fetchPack / hasPack / evictPack / refreshBudget
  → 断言 HTTP 请求日志 + 真实磁盘字节/残留 + 进度回调 + 预算
```

URL 约定由 `@ventogame/remote-assets` 的 `defaultPackManifestUrl` / `defaultPackFileUrl` 生成，
与 `asset-compiler` 输出布局一致；HTTP 根直接映射编译输出目录。

## 3. 本地 HTTP 服务实现要点（`cdn-server.ts`）

- `Bun.serve({ hostname: '127.0.0.1', port: 0, fetch })`：仅本机回环、随机端口，不暴露外部。
- 路径解析：按 `/` 分段 `decodeURIComponent`，拒绝空段、`.`/`..`、解码后含 `/`/`\`/控制字符的段；
  只允许 `packs/<packId>/...`（至少 3 段）；最终 `resolve(root, ...segments)` 必须仍在根目录内。
- `Range`：仅支持单段 `bytes=start-end` / `bytes=start-` / 后缀 `bytes=-N`（导出纯函数
  `parseRangeHeader` 供静态测试）；多段或语法错误 → `416`。
  - 合法：`206 Partial Content`、`Content-Range: bytes start-end/total`、`Content-Length`、`Accept-Ranges: bytes`；
    末尾超出自动裁剪到 `total-1`。
  - 越界 / 零长度 / `start > end` / 非法语法：`416` + `Content-Range: bytes */total` + `Content-Length: 0`。
  - 无 `Range`：`200` + `Content-Length: total` + `Accept-Ranges: bytes`。
  - `HEAD`：与 `GET` 相同状态/头但无 body，日志 `bytesSent=0`。
  - 不存在文件/manifest：`404`；非 GET/HEAD：`405`。
- 请求日志（内存）：每条 `{ seq, method, path, urlPath, rangeHeader, status, bytesSent, contentLength, contentRange, fault }`；
  场景用日志切片断言真实 Range 起点、状态码、Content-Range、请求数、故障请求。
- 故障注入：`injectFault({ path, mode, status?, after?, times? })`
  - `mode:'status'`：指定第 `after+1` 次起返回指定状态（无 body，如 500；本次用于断点续传中断）。
  - `mode:'ignore-range'`：忽略 `Range` 返回 `200` 全量 body（验证客户端从头覆盖）。
  - `clearFaults()` 清理；日志仍记录原始 `Range` 头与返回状态。

## 4. 真实文件系统 `FilePackStorage` 实现要点（`file-storage.ts`）

- 仅用 `node:fs/promises` + `node:path`（构造时 `mkdirSync` 创建根），根为 driver `mkdtemp` 目录。
- `supportsAppend: true`、`supportsAtomicReplace: true`。
- 方法：`read` / `write` / `append` / `stat` / `remove` / `removePrefix` / `renamePrefix` / `list`；
  `remove`/`removePrefix` 幂等；`list(prefix)` 递归返回排序的 POSIX 相对路径（跳过符号链接）。
- 路径安全：拒绝空路径、绝对路径、`\`、控制字符、`.`/`..` 段、空段；`resolve` 后必须仍在根内；
  所有文件操作前逐级 `lstat` 检查，拒绝任何已存在的符号链接组件（避免逃逸根目录）；
  `removePrefix` 删除匹配文件后自底向上清理空目录（不删除根）。
- `renamePrefix(fromPrefix, toPrefix)`（目录前缀需以 `/` 结尾）：
  1. 校验：`from` 不能等于 `to` 或嵌套在 `to` 之下（`INVALID_PATH`）；源目录必须存在且含文件
     （否则 `SOURCE_NOT_FOUND`，不修改目标）；目标父目录确保存在。
  2. 若目标存在：同文件系统 `rename(toDir, backupDir)`，备份目录为同父目录下
     `.<name>.vento-backup-<pid>-<time>-<n>`。
  3. 若 `from` 嵌套在 `to` 内（本包布局 `packs/<id>/.incoming/` → `packs/<id>/`）：备份旧目标后，
     源实际位于 `backupDir/.incoming`，再 `rename(backupDir/.incoming, toDir)`。
  4. 第二步失败（包括 `injectRenameFailure('after-backup', 1)` 注入 `PackStorageError('INJECTED_FAILURE')`）：
     `rename(backupDir, toDir)` 恢复旧目标，`backupRestores++`，原始错误继续抛出；旧目标字节保持原样。
  5. 成功：`renameSuccesses++`，删除备份目录；不留下 `.vento-backup-*`。
- 统计 `storage.stats` 暴露 `readCalls/writeCalls/appendCalls/removePrefixCalls/renameAttempts/renameSuccesses/injectedRenameFailures/backupRestores`。
- 明确边界：**这不是所有平台通用的原子保证**。它只在本地 POSIX 文件系统同目录 `rename` 语义下声明
  `supportsAtomicReplace = true`；微信/抖音小游戏持久化存储适配器必须自行实现并按其平台语义验证
  `renamePrefix` 原子性/回滚（包括崩溃恢复，本 spike 未模拟进程崩溃）。

## 5. 场景与检查清单（49 项，2026-12-16 实测全部 PASS）

| 场景 | 检查 ID | 结果 | 关键实测 |
|---|---|---|---|
| HTTP 协议 | `http.full-200-manifest`、`http.range-206-content-range`、`http.range-206-logged`、`http.range-416-unsatisfiable`、`http.range-416-invalid`、`http.head-200`、`http.404-missing`、`http.client-404-pack-not-found`、`http.ignore-range-200-overwrite`、`http.request-log-consistent` | 10/10 PASS | 见 §0：206/`bytes 4-9/200`、416/`bytes */200`、HEAD 200/200、404、ignore-range 200 全量覆盖、日志序号与字节总数一致 |
| 首次取包 | `firstFetch.capabilities`、`firstFetch.result-downloaded`、`firstFetch.http-range-206`、`firstFetch.range-coverage`、`firstFetch.url-path-encoding`、`firstFetch.progress`、`firstFetch.disk-installed`、`firstFetch.already-present` | 8/8 PASS | 16 个文件 Range→206，5 个文件含 1 个零字节；进度 17 事件单调→430；磁盘 6 文件、used=430；二次取包 0 文件请求 |
| 中断与续传 | `resume.first-fetch-network-failed`、`resume.failed-request-range`、`resume.partial-retained`、`resume.second-fetch-downloaded`、`resume.range-from-offset`、`resume.progress-includes-resume-offset`、`resume.disk-installed-clean` | 7/7 PASS | 第 2 个请求 `bytes=32-63`→500；`.incoming` 保留 32 B；续传起点 32、剩余 8 chunk、进度包含续传起点、最终 336；无残留 |
| 文件系统持久化 | `persistence.restart-already-present`、`persistence.final-residue-free` | 2/2 PASS | 新 storage/client 实例 refresh=430、already-present 0 文件请求；10 个存储根 `.incoming`/备份残留均为 0 |
| 校验和回滚 | `checksum.baseline-v1-installed`、`checksum.failure-code-details`、`checksum.stops-after-mismatch`、`checksum.old-pack-preserved`、`checksum.retry-replaces-with-v2` | 5/5 PASS | 篡改 `config/game.json` → `PACK_CHECKSUM_MISMATCH`；旧 v1 字节不变；重试 → v2 517 B、旧文件移除、无残留 |
| 版本不匹配 | `version.baseline-local-installed`、`version.failure-code`、`version.only-manifest-requested`、`version.local-pack-preserved`、`version.no-local-no-disk-changes` | 5/5 PASS | `PACK_VERSION_MISMATCH`，仅 1 manifest 请求、0 文件请求；本地保留；无本地时不落盘 |
| Storage Budget | `budget.fresh-below-pack-size`、`budget.baseline-base-installed`、`budget.refresh-reopens-storage`、`budget.reject-code-and-requests`、`budget.reject-keeps-old-pack`、`budget.evict-frees-budget-idempotent`、`budget.fetch-succeeds-after-evict`、`budget.higher-budget-refresh-and-install` | 8/8 PASS | 预算 1 B / 852 B 均拒绝且 0 文件请求；旧包保留；evict 517→0 且幂等；刷新恢复 336；高预算成功 853 |
| 原子替换回滚 | `atomic.baseline-v1-installed`、`atomic.rename-failure-injected`、`atomic.old-pack-restored-after-failure`、`atomic.retry-replaces-with-v2` | 4/4 PASS | `after-backup` 注入 → `INTERNAL`/`atomic-replace`/`INJECTED_FAILURE`；restore=1；旧包保留、`.incoming` 清理；重试成功 v2 |

检查条目均含 `{ id, pass, expected, actual, detail? }`；`summary` 含各场景结构化实际数据（数值/码/路径/残留计数）。

## 6. Driver CLI / 清理 / 信号 / 超时

```bash
export PATH="$HOME/.bun/bin:$HOME/.cargo/bin:$PATH"

# 人类可读摘要（stdout）+ 退出码
bun run tools/spikes/remote-assets-http/run.ts

# --json：stdout 只输出一个 JSON 对象，摘要/诊断走 stderr；--out 另存 JSON 文件
bun run tools/spikes/remote-assets-http/run.ts --json --out /tmp/remote-assets-http-report.json

# 保留临时目录（compiled CDN、project、各 storage root）便于排查
bun run tools/spikes/remote-assets-http/run.ts --keep-temp --out /tmp/remote-assets-http-report.json

# 帮助
bun run tools/spikes/remote-assets-http/run.ts --help

# 校验 --json stdout 契约（会真实运行 driver）
bun run tools/spikes/remote-assets-http/check-json.ts

# 静态契约测试（不启动服务、不写文件）
bun test tests/remote-assets-http-spike.test.ts
```

- 参数：`--json`、`--out <file>`（或 `--out=<file>`）、`--keep-temp`、`--help`/`-h`；未知参数或缺少 `--out`
  值报错并以 1 退出（带 `--json` 时 stdout 输出失败 JSON）。
- 退出码：`0` 全部 checks pass 且清理完成；`1` 参数/运行/检查/写报告失败；`130` SIGINT；`143` SIGTERM
  （信号处理先 `server.stop(true)` 并清理临时目录再退出）。
- 超时：整体 `RUN_TIMEOUT_MS = 60000`，`withTimeout` 超时后走 `finally` 清理并输出失败报告/退出码 1。
- 临时目录：`mkdtemp(join(tmpdir(), 'vento-remote-assets-http-'))`；清理前校验目标必须是 `tmpdir()`
  直接子目录且以 `vento-remote-assets-http-` 开头，否则跳过并警告；`--keep-temp` 保留并在报告写
  `tempDir`。无子进程/长期驻留服务；`Bun.serve` 在结束时 `stop(true)`。
- 报告字段：`spike`、`evidenceLevel`、`ok`、`exitCode`、`error?`、`runtime{bun,platform,arch}`、
  `server{url,hostname,port,requests,totalBytesSent,statusCounts}`、
  `compiler{packs,assets,files,packIds,totalBytes}`、`checks[]`、`summary{firstFetch,resume,checksumRollback,
  versionMismatch,storageBudget,atomicRollback,persistence,httpProtocol}`、`diagnostics{notes,requestLogTail?}`、
  `durationMs`、`tempDir?`（仅 `--keep-temp`）。
- `validateRemoteAssetsHttpReport(report, exitCode?)`（`check-json.ts`）：校验 spike/evidenceLevel、`ok`
  与 `exitCode`/checks 一致性、失败必有 error、runtime/server 必须是 `127.0.0.1` 本地 URL、compiler
  结构、summary 八个场景字段结构及场景一致性（如 firstFetch `finalLoaded === total`、resume
  `resumeStartOffset === partialBytesOnDisk`、各错误码、预算拒绝 0 文件请求、原子回滚 `backupRestores >= 1`、
  残留计数为 0、HTTP 状态 206/416/200/404 等）；`--json` 自检还对该校验器做错误 `evidenceLevel` 与翻转
  `ok` 的反向变异检查。

## 7. 证据等级与未覆盖范围（不要把本地 spike 当验收）

**本 spike 是等级 2（仅限本机）局部集成证据**：真实 `Bun.serve` HTTP 回环服务 + 真实 `globalThis.fetch`
（`HttpPackTransport`）+ 真实 `node:fs/promises` 临时文件系统（`FilePackStorage`）+ 真实 `RemoteAssetClient`
与真实 `compileAssets`，**不是 mock transport/storage**；它不能替代真机/平台宿主验证。

未覆盖（后续独立切片验证）：

- **真实远程 CDN / 互联网**：TLS、跨域 CORS、CDN 缓存/代理改写头、压缩传输（gzip/br）、网络抖动/丢包、
  高延迟、连接重置、超时、IPv6、真实域名证书；本次只有 `127.0.0.1` 明文 HTTP。
- **浏览器 / 微信小游戏 / 抖音小游戏持久化存储适配器**：`wx.getFileSystemManager()` / 小游戏文件 API 的
  目录 rename 原子性、临时目录与用户目录差异、配额、崩溃恢复、存储权限；本 spike 的 `FilePackStorage`
  只是本机 POSIX 文件系统实现，不是平台适配器。
- **真机 / 跨设备**：Android/iOS/微信开发者工具/真机均未运行，不能以本机 macOS 通过替代真机通过。
- **客户端 416→全量回退的真实 HTTP 路径**：本 spike 直接对本地 HTTP 服务验证了 416 + `Content-Range: bytes */total`，
  但未通过注入 416 驱动 `RemoteAssetClient` 的 416 回退分支（该分支仍由既有 fake-transport 单测覆盖）。
- **并发 / 性能 / 大文件**：未测多客户端/多进程并发、真实大包吞吐、内存峰值、低端机耗时；`rangeChunkBytes`
  仅设为 32 B 以便验证多段 Range；`HttpPackTransport` 用 `response.arrayBuffer()` 读取响应体，200 全量
  回退时整文件进内存。
- **崩溃安全**：未模拟 `renamePrefix` 在备份后/覆盖中进程崩溃后的启动恢复（本 spike 只注入同步错误并恢复）；
  备份目录 crash 残留恢复策略尚未实现。
- **压缩 / 差分包 / 后台预下载 / 断点续传取消**：未覆盖；小游戏代码热更本身不可行。
- **与 `AssetManager` 生命周期集成 / LRU**：本 spike 只验证取包到本地及校验/替换/预算，不涉及内存资源加载。
- **平台真实 Storage Budget 配额**：`storageBudgetBytes` 为显式测试值；默认 200 MiB 不是平台实测配额。

## 8. 风险提示（remote-assets 与未来平台适配器）

本 spike 在真实本地 HTTP + 文件系统上**未发现 `packages/remote-assets` 的生产 bug**（现有行为与 README 语义一致），
但发现以下真实集成风险，建议后续切片关注：

1. **HTTP 头大小写与 fetch 实现差异**：`HttpPackTransport` 用
   `response.headers?.get('content-range')` / `.get('content-length')` 小写键读取；Bun 1.4.5 的 Fetch
   `Headers.get` 大小写不敏感（本 spike 已实测真实 206 响应正确解析）。浏览器/小游戏宿主或其 fetch 垫片
   必须提供符合 Fetch 规范的 `Headers.get`（大小写不敏感）、`status` 与 `arrayBuffer()`；若垫片返回大小写敏感
   的普通对象，206 会被判为 `invalid-content-range`（`NETWORK_FAILED`，resume 可用时保留 partial）。建议在小游戏
   适配层验证或提供规范化响应头包装。
2. **`HttpPackTransport` 没有超时 / AbortSignal / 重试 / 取消**：当前仅 `globalThis.fetch(url, { headers })`；
   服务端挂起时依赖宿主默认超时，且无重试退避（断点续传需调用方重新 `fetchPack`）。这是能力缺口而非本 spike
   失败；后续需在 transport/client 层增加可取消/超时/有限重试，并保持错误码与 partial 保留语义。
3. **小游戏文件 API 的 `renamePrefix` 原子性**：`FilePackStorage` 依赖同文件系统目录 `rename` + 备份回滚；
   微信/抖音文件 API 未必支持原子目录替换或跨目录 rename，且可能在备份/替换中间崩溃。平台适配器必须实现
   等价备份+恢复/日志恢复，并在验证前将 `supportsAtomicReplace` 保持 `false`（`RemoteAssetClient` 会返回
   `CAPABILITY_UNAVAILABLE` 而不发起请求/写入），**不得伪造原子能力**。本 spike 的 `FilePackStorage` 不是
   通用原子保证；只有通过验证的平台适配器才能声明支持原子性。
4. **Storage Budget 平台配额与统计口径**：`usedBytes` 只统计已安装包文件载荷，不含 `manifest.json` 与
   `.incoming` partial；小游戏平台的本地缓存 + 用户文件总配额（微信约 200 MB，可申请 1G，见架构文档）需由
   平台适配器读取真实配额并写入 `storageBudgetBytes`，并考虑 manifest/暂存/历史备份占用的真实磁盘配额。
   多客户端/进程共享同一存储时，客户端内存中的 `usedBytes` 可能不一致，需重新 `refreshBudget()` 或适配器层
   加锁/重新扫描。
5. **响应体整块读取与内存**：Range 分块下每块最大 `rangeChunkBytes`（默认 64 KiB）适合移动端，但服务端
   忽略 Range 返回 200 时会整文件读入内存再 `write`；大文件建议服务端保持 Range 支持并合理设置 chunk，
   后续可考虑流式写盘（当前 `PackTransport` 接口是整块 `Uint8Array`）。
6. **manifest 与 URL 约定**：本地 spike 验证了 `compileAssets` 输出布局与 `defaultPackManifestUrl/FileUrl`
   一致（含空格路径逐段编码）；真实 CDN 需保留原始 `packs/<id>/<path>` 布局与 percent-encoding，避免代理把
   `%20` 重写或合并斜杠。
7. **平台/渠道边界**：remote-assets 是平台服务，**不得**把本地 HTTP/文件系统实现当微信/抖音适配器；
   渠道差异应留在 Channel/Platform Adapter，能力缺失必须返回明确错误码（本 spike 的失败路径均返回
   `ServiceError.code`，无伪造成功）。
