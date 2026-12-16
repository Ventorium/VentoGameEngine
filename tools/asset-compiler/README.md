# asset-compiler（构建期资源编译工具）

`tools/asset-compiler/` 是 P2 切片的构建期工具，把规范化资源清单编译为运行时消费的
`manifest.json` + 按分包组织的资源包，并在需要时复用构建期着色器流水线生成 WGSL 的
GLSL ES 3.00 变体。

> 证据等级：**构建期工具单测（等级 1）**。不涉及真实设备 / 真机 / 浏览器渲染验证；
> 运行时如何下载、校验与消费这些产物属于 `remote-assets` / `@ventogame/assets` 的后续切片。

## 约束与定位

- **零第三方依赖**：只用 `node:fs` / `node:path` / `node:crypto` / `node:url` 内建，
  以及仓库内的 `tools/build-shaders.ts` 与 `packages/assets`。
- **WGSL 唯一事实来源**：传入 `--shader-src-dir` 时只接受 `.wgsl` 文件；GLSL ES 3.00
  变体与 meta 由构建期 `buildShaders()`（共享 linter + naga 31.0.1）生成，工具自身不硬编码
  GLSL、不做运行时转译。源目录中出现 `.glsl` / `.hlsl` 等非 `.wgsl` 文件会直接失败。
- **不按平台名分支**：产物与路径规则跨平台一致（相对 POSIX 路径）。
- **确定性输出**：同一输入逐字节相同；无时间戳；资源/manifest 不回写绝对路径。
- **原子写入**：先写与 `outDir` 同级的临时目录，自校验通过后替换 `outDir`；
  任何失败保留旧 `outDir` 并清理临时目录；源文件只读不修改。
- **文档即代码**：输入/输出形状由 `schema.ts` 中的 TypeScript 类型与本文档共同描述；
  输出可被 `@ventogame/assets` 的 `normalizeAssetManifest` 校验，pack manifest 兼容
  `packages/platform-services/src/remote-assets.ts` 的 `PackManifest` 形状。

## 目录

| 文件 | 职责 |
|---|---|
| `schema.ts` | 公共常量、输入/输出类型、`AssetCompilerError`、共享路径/校验和守卫 |
| `lib.ts` | 输入校验、源文件哈希、分包/清单构造、WGSL 变体、原子写入；导出 `compileAssets` |
| `check-output.ts` | `validateCompiledOutput(outDir)` 校验器 + 独立 CLI；导出 `computeFileSha256` |
| `main.ts` | CLI（编译 / `--check` / `--help` / `--json` / `--quiet`） |
| `README.md` | 本文件 |

## 输入格式（规范化 JSON）

```jsonc
{
  "version": 1,
  "engineVersion": "0.1.0",            // 必填，非空、无首尾空白、无控制字符
  "assetVersion": "1.0.0",             // 必填，同上
  "assets": [                          // 必填，非空数组
    {
      "id": "textures/player",         // 必填；遵循 @ventogame/assets 的 AssetId 规则
      "type": "texture",               // 必填，非空字符串（内建或扩展类型）
      "source": "assets/imported/player.png", // 必填；相对 root 的 POSIX 路径
      "pack": "base",                  // 可选；省略时归入 "default"
      "dependencies": ["config/game"], // 可选；必须引用已声明资源，无重复、无环
      "category": "textures",          // 可选；textures/audio/geometry/wasm/cache
      "estimatedBytes": { "decode": 4096, "gpu": 8192 }, // 可选；download 省略时自动填源文件字节数
      "metadata": { "author": "artist" }, // 可选；任意 JSON 值
      "runtimePath": "textures/player.png" // 可选；包内输出路径，默认等于 source
    }
  ],
  "packs": [                           // 可选；省略时由 assets[].pack 推导
    { "id": "base", "assets": ["textures/player"] } // assets 可省略（由 assets[].pack 推导成员）
  ]
}
```

### 输入校验规则（失败均在写任何输出前抛出 `AssetCompilerError`）

| 主题 | 规则 | 典型错误码 |
|---|---|---|
| 顶层 | 只允许 `version/engineVersion/assetVersion/assets/packs`；`version` 必须为 `1`；`engineVersion`/`assetVersion` 非空且无首尾空白 | `INVALID_SOURCE` |
| asset id | 复用 `@ventogame/assets` 的 `validateAssetId`（非空、无首尾空白、无控制字符、≤256、非原型保留名）；全表唯一 | `INVALID_ASSET_ID` / `DUPLICATE_ASSET_ID` |
| type | 非空字符串，无首尾空白，无控制字符 | `INVALID_SOURCE` |
| source | 非空安全相对 POSIX 路径：禁止绝对路径/盘符、反斜杠、空段、`.`/`..`；必须存在、为普通文件、realpath 不得逃逸 `rootDir`；禁止 `.glsl`/`.hlsl` 源文件（禁止手写 GLSL） | `INVALID_SOURCE_PATH` / `SOURCE_NOT_FOUND` / `UNSUPPORTED_FILE` / `SOURCE_PATH_ESCAPE` |
| pack | 单一路径段 `^[A-Za-z0-9][A-Za-z0-9._-]*$`、不以 `.` 结尾、≤128；省略为 `default` | `INVALID_PACK_ID` |
| packs 声明 | 若提供 `packs`：非空、无重复 pack id；每个 asset 的 pack 必须被声明；若声明了 `assets` 列表，必须与 `assets[].pack` 推导成员完全一致（无未知/遗漏/重复/跨包）；每个包至少 1 个 asset。若省略 `packs`：从 assets 自动推导。 | `DUPLICATE_PACK_ID` / `UNDECLARED_PACK` / `UNKNOWN_PACK_ASSET` / `PACK_ASSIGNMENT_MISMATCH` / `PACK_ASSET_LIST_MISMATCH` / `EMPTY_PACK` |
| dependencies | 字符串数组，asset id 合法、无重复；依赖必须已声明；全局依赖图无环（含自环） | `INVALID_DEPENDENCY` / `DUPLICATE_DEPENDENCY` / `MISSING_DEPENDENCY` / `DEPENDENCY_CYCLE` |
| category | 必须是 `textures/audio/geometry/wasm/cache` 之一 | `INVALID_CATEGORY` |
| estimatedBytes | 普通对象，只允许 `download/decode/gpu`；值为有限非负安全整数 | `INVALID_ESTIMATED_BYTES` |
| metadata | 普通对象，仅含 JSON 值（无 `undefined`/函数/NaN/Infinity/循环引用）；输出时递归按 key 排序 | `INVALID_METADATA` |
| runtimePath | 同 source 的安全相对 POSIX 路径规则；不得为 `manifest.json`（包 manifest 保留路径）；同一 pack 内路径唯一且不得存在文件/目录祖先冲突（如 `a` 与 `a/b`） | `INVALID_RUNTIME_PATH` / `RUNTIME_PATH_CONFLICT` |
| 未知字段 | 顶层 / asset / pack / estimatedBytes 中出现未定义字段即报错（防拼写错误） | `INVALID_SOURCE` |
| outDir | 不得为文件系统根；若已存在必须是目录；不得包含 `rootDir`、source manifest、任意 asset 源文件或 `shaderSrcDir`（防止替换输出时删除输入） | `INVALID_OUTDIR` / `OUTDIR_OVERLAPS_INPUT` |

额外说明：

- `estimatedBytes.download` 省略时由编译器填入源文件实际字节数；显式提供的值原样保留。
  `decode`/`gpu` 可选保留。
- 输出 `manifest.json` 的 `assets` 定义始终经过 `normalizeAssetManifest` 复验，保证可被运行时
  `AssetManager` 接受；`dependencies`/`category`/`estimatedBytes`/`metadata` 不丢失。
- 源文件通过 `realpath` 校验 symlink 目标仍在 `rootDir` 内。

## 输出格式

```text
<outDir>/
  manifest.json                       # 顶层资源清单 + build 元数据
  packs/
    <packId>/
      manifest.json                   # 兼容 remote-assets PackManifest
      <runtimePath...>                # 原样复制的资源字节
  shaders/                            # 仅当传入 shaderSrcDir 时存在
    <name>.vertex.webgl2.glsl
    <name>.fragment.webgl2.glsl
    <name>.webgl2.meta.json
    ...
```

### `manifest.json`

```jsonc
{
  "version": 1,
  "assets": {                          // key 按 id 字典序；被 normalizeAssetManifest 接受
    "textures/player": {
      "type": "texture",
      "dependencies": ["config/game"], // 仅当输入提供时出现
      "category": "textures",          // 仅当输入提供时出现
      "estimatedBytes": { "download": 123, "decode": 4096, "gpu": 8192 },
      "metadata": { "author": "artist" }
    }
  },
  "build": {
    "schemaVersion": 1,
    "engineVersion": "0.1.0",
    "assetVersion": "1.0.0",
    "compiler": "vento-asset-compiler",
    "compilerVersion": 1,
    "checksumAlgorithm": "sha256",
    "packs": [                         // 按 packId 字典序
      { "packId": "base", "manifest": "packs/base/manifest.json", "files": 1, "totalBytes": 123 }
    ],
    "assets": {                        // key 按 id 字典序；与 manifest.assets 一一覆盖
      "textures/player": {
        "pack": "base",
        "path": "textures/player.png", // 相对 pack 目录的 POSIX 路径
        "sourcePath": "assets/imported/player.png", // 相对 rootDir 的 POSIX 路径，绝非绝对路径
        "sizeBytes": 123,
        "checksum": "sha256:<64 lowercase hex>"
      }
    },
    "shaderVariants": {                // 仅当传入 shaderSrcDir 时出现
      "sourceDir": "assets/shaders",   // 相对 rootDir；若源目录在 root 外则记录目录名（绝不写绝对路径）
      "files": [                       // 相对 outDir/shaders，按 path 字典序
        { "path": "basic.vertex.webgl2.glsl", "sizeBytes": 456, "checksum": "sha256:..." }
      ]
    }
  }
}
```

`assets` 只包含 `AssetDefinition` 允许的字段（`type` / `dependencies?` / `category?` /
`estimatedBytes?` / `metadata?`）；编译元数据全部放在顶层 `build` 下，不污染运行时资源定义。

### `packs/<packId>/manifest.json`

```jsonc
{
  "packId": "base",
  "engineVersion": "0.1.0",
  "assetVersion": "1.0.0",
  "checksumAlgorithm": "sha256",
  "files": [                           // 按 path 字典序；path 为 pack 内相对 POSIX 路径
    {
      "path": "textures/player.png",
      "sizeBytes": 123,
      "checksum": "sha256:<64 lowercase hex>",
      "assetId": "textures/player"     // 额外反向映射字段；PackManifest 结构类型兼容
    }
  ]
}
```

- `PackManifest` 要求字段：`packId` / `engineVersion` / `assetVersion` / `files[{ path, sizeBytes, checksum }]`；
  本工具额外输出 `checksumAlgorithm` 与 `files[].assetId`，为结构兼容的超集字段。
- 校验和算法在 build 元数据与每个 pack manifest 中声明为 `"sha256"`；文件条目的
  `checksum` 为自描述字符串 `sha256:<64 位小写十六进制>`，由文件真实字节计算。
- 资源文件逐字节原样复制（不做解码/压缩/图集/纹理转码）。
- 包内文件路径不得包含 `..`、绝对路径、反斜杠、空段，不得占用 `manifest.json`，不得重复。

### 校验和、确定性、原子写入

- **校验和**：`node:crypto` `createHash('sha256')` 流式分块读取；统一格式 `sha256:<hex>`。
  写入后由 `validateCompiledOutput` 重新计算实际文件大小与哈希，绝不跳过校验。
- **确定性**：
  - `manifest.assets`、`build.assets` 按 asset id 字典序；`build.packs` 按 packId；pack `files` 按
    `path`；`shaderVariants.files` 按 `path`；metadata 对象 key 递归排序；
  - 排序按 UTF-16 code unit（不依赖 locale）；无时间戳/随机数/绝对路径进入产物；
  - JSON 统一 2 空格缩进 + 末尾换行；
  - 相同输入重复编译产出逐字节相同。
- **原子写入**：
  1. 全部输入、路径、源文件、shader 源目录校验通过后才触碰输出侧；
  2. 在 `outDir` 父目录创建同文件系统临时目录 `.vento-asset-compiler-staging-<random>`；
  3. 写入全部 pack 文件、pack manifest、`shaders/`（若启用）与顶层 `manifest.json`；
  4. 调用 `validateCompiledOutput(stagingDir)` 自校验，不通过则失败；
  5. 若旧 `outDir` 存在，先 `rename` 到同级备份目录 `.vento-asset-compiler-backup-<random>`，
     再把 staging `rename` 为 `outDir`；替换失败则把备份 `rename` 回 `outDir`；成功后清理备份；
  6. 任一步失败：清理 staging（只删除位于父目录且带固定前缀的路径），旧 `outDir` 保持原样。
- **源只读**：只读取源资源与 shader 源，复制输出，不写回输入目录。
- **并发**：未实现输出目录锁；不要并发编译到同一 `outDir`。

## WGSL 变体流程

传入 `--shader-src-dir <dir>`（或库选项 `shaderSrcDir`）时：

1. 校验目录存在、非空、扁平，且**所有条目都是 `.wgsl` 文件**；出现 `.glsl` / `.hlsl` /
   子目录 / 其他文件立即以 `SHADER_SOURCE_INVALID` 失败。
2. 在 staging 内创建 `shaders/`，调用 `buildShaders({ inputDir, outputDir: <staging>/shaders, verbose: false, skipCargoBuild? })`：
   共享 WGSL linter → naga 31.0.1（构建期 Rust 二进制）→ GLSL ES 3.00 + meta。
   **不直接调用 naga / cargo，不硬编码 GLSL，不做运行时转译。**
3. 任何 lint/naga 错误转为 `SHADER_BUILD_FAILED`，整个编译失败，旧 `outDir` 不变、staging 被清理。
4. 对 `shaders/` 下全部生成文件计算大小与 `sha256`，按相对路径排序写入
   `manifest.build.shaderVariants.files`，并参与输出自校验与文件清单比对。
5. `shaderVariants.sourceDir` 尽量记录相对 `rootDir` 的 POSIX 路径；当源目录位于 `rootDir`
   之外时记录目录名（避免在产物中写入绝对路径）。
6. WGSL 源本身不复制进产物；只有构建期变体（GLSL + meta）进入 `shaders/`，与资产 pack 分离。

> 说明：`buildShaders` 写入 meta 的 `source` 字段在源目录位于仓库内时为仓库相对路径；
> 若源目录位于仓库外，naga 既有工具会写入绝对路径。这是 `tools/build-shaders.ts` 的既有行为，
> 本切片不修改该工具；本工具自身生成的 manifest/pack 路径始终为相对路径。

## 校验器（`validateCompiledOutput` / `--check`）

`check-output.ts` 导出 `validateCompiledOutput(outDir): { ok, errors: ValidationIssue[] }`，
并可作为独立 CLI 运行。校验内容：

- `manifest.json` 存在且为合法 JSON；`version === 1`；`assets` 通过 `normalizeAssetManifest`；
- `build` 元数据完备（schemaVersion/engineVersion/assetVersion/compiler/compilerVersion/checksumAlgorithm）；
- `build.packs` 非空、无重复、按 packId 排序，manifest 路径符合约定；
- `build.assets` 与顶层 `assets` key 一一覆盖；每个条目 pack 已声明、path/sourcePath 安全相对、
  size/checksum 合法；
- 每个 pack manifest：存在、JSON 合法、`packId` 正确、`engineVersion`/`assetVersion` 与顶层一致、
  `checksumAlgorithm` 为 `sha256`、files 非空/路径安全/无重复/按 path 排序、每项有 `assetId`；
- 每个声明文件真实存在且为普通文件，`sizeBytes` 与真实大小一致，`checksum` 与实际 sha256 一致；
- build.assets 与 pack manifest 文件相互覆盖、assetId/pack/path/size/checksum 一致；
- `shaderVariants`（若存在）：sourceDir 安全相对、files 非空/无重复/按 path 排序，物理文件存在且大小/哈希一致；
- 输出目录文件清单与声明集合严格比对：任何多余文件（`UNEXPECTED_FILE`）或缺失文件
  （`MISSING_FILE`）都会失败。

错误码示例：`MISSING_MANIFEST`、`INVALID_JSON`、`INVALID_ASSET_MANIFEST`、`VERSION_MISMATCH`、
`INVALID_CHECKSUM_FORMAT`、`SIZE_MISMATCH`、`CHECKSUM_MISMATCH`、`UNEXPECTED_FILE`、
`MISSING_PACK_MANIFEST`、`UNSORTED_PACK_FILES`、`UNSORTED_PACKS`、`UNSORTED_SHADER_FILES` 等结构化 `{ code, message, path? }`。

## CLI

```bash
# 编译
bun run tools/asset-compiler/main.ts \
  --input path/to/assets.source.json \
  --out dist/assets \
  [--root path/to/project] \
  [--shader-src-dir assets/shaders] \
  [--skip-cargo-build] \
  [--json] [--quiet]

# 校验编译产物
bun run tools/asset-compiler/main.ts --check dist/assets [--json] [--quiet]

# 独立校验入口（等价）
bun run tools/asset-compiler/check-output.ts dist/assets [--json] [--quiet]

# 帮助
bun run tools/asset-compiler/main.ts --help
```

- `--input` / `--out`：编译模式必填；`--check` 模式不需要且拒绝混用。
- `--root`：默认 `--input` 所在目录；库模式 `source` 对象无 `sourcePath` 时默认 `process.cwd()`。
- `--shader-src-dir`：可选，仅允许 `.wgsl`。
- `--skip-cargo-build`：原样传给 `buildShaders`（要求 `target/release/vento-shader-compiler` 已存在）。
- `--json`：stdout 只输出单个 JSON 对象（末尾换行）；诊断/错误文本写 stderr。
- `--quiet`：成功时不输出人类可读文本（`--json` 的机器输出仍输出；错误仍写 stderr）。
- `--help`：只打印帮助，不执行构建，退出码 0。
- 退出码：`0` 成功 / `1` 编译或校验失败 / `2` 用法错误。

### `--json` 输出形状

编译成功：

```jsonc
{
  "ok": true,
  "command": "compile",
  "exitCode": 0,
  "outDir": "/abs/out",
  "manifestPath": "/abs/out/manifest.json",
  "packs": [ { "packId": "base", "manifest": "packs/base/manifest.json", "files": 1, "totalBytes": 123 } ],
  "assets": [ { "id": "textures/player", "pack": "base", "path": "textures/player.png", "sourcePath": "assets/imported/player.png", "sizeBytes": 123, "checksum": "sha256:..." } ],
  "files": 1,                       // 资源包内文件总数
  "shaderVariants": null            // 或 { "sourceDir": "...", "files": [...] }
}
```

校验成功：

```jsonc
{ "ok": true, "command": "check", "exitCode": 0, "outDir": "/abs/out", "manifestPath": "/abs/out/manifest.json", "errors": [] }
```

失败（编译失败 / 校验失败 / 用法错误同构）：

```jsonc
{
  "ok": false,
  "command": "compile",            // 或 "check"
  "exitCode": 1,                   // 用法错误为 2
  "code": "INVALID_SOURCE",        // 稳定错误码（校验失败为 OUTPUT_INVALID）
  "message": "...",
  "details": { "path": "assets[0].source" }, // 可选
  "error": { "code": "...", "message": "...", "details": { ... } }
}
```

校验失败时 `details.errors` 与顶层 `errors` 还包含完整 `ValidationIssue[]`。

## 库 API

```ts
import {
  compileAssets,
  formatCompiledJson,
  AssetCompilerError,
  validateCompiledOutput,
  type AssetCompilerSource,
  type CompileAssetsOptions,
  type CompileAssetsResult,
  type CompiledManifest,
  type CompiledPackManifest,
} from './tools/asset-compiler/lib';
```

- `compileAssets(options)`：
  `sourcePath | source` 二选一，`outDir` 必填，可选 `rootDir` / `shaderSrcDir` /
  `skipCargoBuild` / `verbose`。返回 `{ outDir, manifestPath, manifest, packs, assets, shaderVariants, fileCount }`。
  失败抛 `AssetCompilerError { code, message, details? }`。
- `validateCompiledOutput(outDir)`：返回 `{ ok, errors: ValidationIssue[] }`（不抛预期校验错误）。
- `computeFileSha256(path)` / `formatCompiledJson(value)` 供工具与测试复用。
- `main.ts` 导出 `runCli(argv, io?)`（不调用 `process.exit`），`import.meta.main` 守卫保证
  作为模块导入不会触发 CLI。

## 与 `@ventogame/assets` / `PackManifest` / remote-assets 的关系

- 顶层 `manifest.json` 的 `version` + `assets` 可直接传入 `normalizeAssetManifest`；
  `@ventogame/assets` 的 `AssetManager` 能以该资源定义构建依赖图（依赖、分类、
  estimatedBytes、metadata 均保留）。`build` 字段为构建元数据，运行时可按需忽略。
- 每个 `packs/<packId>/manifest.json` 是 `PackManifest` 的结构超集
  （`packId` / `engineVersion` / `assetVersion` / `files[{ path, sizeBytes, checksum }]`），
  并额外声明 `checksumAlgorithm` 和 `files[].assetId`。
- `remote-assets`（P2 并行切片）的 `fetchPack` 实现读取 pack manifest 后，应按
  `checksumAlgorithm` 对下载临时文件逐项校验大小与 `sha256:<hex>`，全部通过并完成
  原子替换后才返回 `ready`；版本不匹配时返回 `PACK_VERSION_MISMATCH` 并回退本地。
  本工具不实现网络下载/缓存/回滚，只保证产物可被该流程校验。
- 运行时**不得直接解析散落原始文件**：游戏只引用 `manifest.json` 的 asset id，
  经 pack manifest 的解包目录读取对应文件；分包对应平台分包/远程包。

## 已知限制与后续事项

- 未做二进制资源解码/压缩/图集/纹理格式转换/音频转码；当前按字节原样打包。
- 未做资源去重（内容相同文件按各自 runtimePath 分别存储）、增量编译、资源包压缩（gzip/brotli）。
- 未接入 `remote-assets` 网络下载实现 / CDN / 平台分包配置；未与 `AssetManager` 做
  端到端示例集成（运行时桥接属于后续切片）。
- 不生成平台专用 bundle（微信主包/分包配置等）；仅输出与平台无关的目录结构。
- 不解析二进制资源内部的依赖（如 glTF 引用的纹理）；依赖需在输入清单显式声明
  （输入即规范化依赖事实来源；后续导入器可负责自动分析后写入输入）。
- `buildShaders` 的 meta `source` 在 shader 源目录位于仓库外时可能包含绝对路径
  （既有工具行为）；本工具自身 manifest 路径始终为相对路径。
- 输出目录替换为非并发安全（无跨进程锁）；同时编译到同一 `outDir` 未定义。
- 源文件哈希与复制之间存在时间窗口；复制后自校验会检测到哈希不一致并让编译失败
  （不会发布不一致产物），但不提供源文件快照。
