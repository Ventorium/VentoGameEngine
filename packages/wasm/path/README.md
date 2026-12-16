# @ventogame/wasm-path

VentoGame 可选 WASM 网格寻路模块：Rust 手写 C ABI 的 A* 内核 + TypeScript 等价回退 + 加载器封装。

> **可选模块，不是启动强依赖。** 游戏启动流程不得依赖本模块；`rpg` 的 `TileMap.findPath`
> 目前仍是纯 TS 实现，本模块只提供内核与工具链验证，**未在业务中启用**。
> 详见 `docs/architecture/03-wasm-boundary.md` 与 AGENTS.md 红线 4 / 7。

## 目录结构

```text
packages/wasm/path/
├── Cargo.toml          # crate: vento-wasm-path（cdylib + rlib，无第三方 Rust 依赖）
├── package.json        # @ventogame/wasm-path
├── tsconfig.json
├── README.md
├── src/
│   ├── lib.rs          # Rust 手写 C ABI：A* 单查询 + 批量查询
│   ├── abi.ts          # ABI 常量、状态码、导出类型
│   ├── fallback.ts     # 纯 TS A* 回退（与 WASM 同语义 / 同 tie-break）
│   └── index.ts        # WasmPathfinder / createPathfinder / 错误类型 / 缓冲池
└── dist/
    ├── path.wasm       # 预编译产物（23.94 KB）
    └── path.wasm.br    # brotli 产物（8.67 KB）
```

## 算法与语义

- 网格索引：`index = y * width + x`，`x ∈ [0, width)`、`y ∈ [0, height)`。
- `blocked`：`width * height` 字节，`0` 可通行，非 `0` 为障碍。
- 4 向（默认）：直走代价 `1`，启发函数曼哈顿 `dx + dy`。
- 8 向（`allowDiagonal` / flags 位 0）：直走代价 `10`，斜走代价 `14`，
  启发函数 octile `10 * (dx + dy) - 6 * min(dx, dy)`；**禁止穿角**——对角移动要求
  两个相邻正交格都可通行（与 `packages/rpg/src/tilemap.ts` 一致）。
- 确定性 tie-break：`f` 小优先 → `h` 小优先 → 格索引小优先
  （等价于 rpg 的 `f → h → y → x`；同一输入 TS 与 WASM 逐格输出一致）。
- 路径包含起点与终点，无重复格；`start == goal` 时路径为 `[start]`、`visited = 1`、`cost = 0`。
- 起点或终点为障碍 / 不可达：`found = false`、`path` 为空、`cost = null`。
  可通行性校验不属于非法参数（与 rpg `findPath` 返回 `null` 一致）。
- 确定性：无随机数、无时钟、无浮点运算、无 DOM/Node 依赖。
- 网格上限：`MAX_CELLS = 262_144`（512 × 512）。尺寸 0 / 乘法溢出 / 超上限一律参数错误。
  A* 工作区约 21 字节/格（上限约 5.5 MB），避免小游戏线性内存不可缩容导致膨胀。

## C ABI

所有入口为手写 `extern "C"`，无 wasm-bindgen；`panic = "abort"`，错误全部通过状态码返回；
构建时会剥离 `__data_end` / `__heap_base`，**不导出 `WebAssembly.Global`**。

### 必选导出

| 符号 | 说明 |
|---|---|
| `memory` | 线性内存 |
| `vento_abi_version() -> u32` | ABI 版本，当前 `1` |
| `vento_alloc(size) -> *mut u8` | 分配线性内存（4 字节对齐），失败返回 0 |
| `vento_free(ptr, size)` | 释放由 `vento_alloc` 分配的内存 |

### 寻路导出

```c
u32 vento_path_find(
  const u8 *blocked,      // width * height，0 可通行 / 非 0 障碍
  u32 width, u32 height,  // 1..=262144 格；width * height <= MAX_CELLS
  u32 start, u32 goal,    // 格索引 = y * width + x
  u32 flags,              // 位 0 = 允许 8 向（禁止穿角）；其他位必须为 0
  u32 *out,               // 输出路径（格索引），容量单位 = 格数
  u32 out_capacity,
  u32 *out_len,           // 写路径长度；BUFFER_TOO_SMALL 时写所需长度
  u32 *visited,           // 写已扩展（closed）节点数
  u32 *cost               // 写路径代价；无路径时为 0xFFFFFFFF（COST_NONE）
);

u32 vento_path_find_batch(
  const u8 *blocked,
  u32 width, u32 height,
  const u32 *queries,     // [start, goal] * query_count（1..=65536）
  u32 query_count,
  u32 flags,              // 作用于全部查询
  u32 *out, u32 out_capacity, // 所有路径按查询顺序紧凑写入
  u32 *meta,              // 每查询 5 个 u32：[offset, length, status, visited, cost]
  u32 *total_len          // 所有路径总格数（容量不足时也写）
);
```

### 状态码

遵循 `docs/architecture/03-wasm-boundary.md` §3：`0` 成功、`1` 参数无效、`2` 容量不足、
`3` 内部错误；`4` 为本模块扩展的"不可达"：

| 值 | 名称 | 说明 |
|---:|---|---|
| 0 | `OK` | 成功 |
| 1 | `INVALID_ARGUMENT` | 空指针、对齐错误、尺寸 0 / 溢出 / 超上限、越界索引、非法 flags、查询数非法 |
| 2 | `BUFFER_TOO_SMALL` | 输出容量不足；`out_len` / `total_len` 写入所需长度，不越界写 `out` |
| 3 | `INTERNAL` | 保留（如回溯不变量被破坏） |
| 4 | `NO_PATH` | 不可达，或起点/终点为障碍 |

批量入口的结构性错误导致整次调用返回 `1`；单查询越界在 `meta.status` 中记为 `1`；
容量不足时仍完整写入 `meta` 与 `total_len`，但不写 `out`。

## TypeScript API

```ts
interface PathQuery {
  width: number;
  height: number;
  blocked: Uint8Array | readonly number[];
  start: number;
  goal: number;
  allowDiagonal?: boolean;
}
interface PathBatchQuery {
  width: number;
  height: number;
  blocked: Uint8Array | readonly number[];
  allowDiagonal?: boolean;
  queries: readonly { start: number; goal: number }[]; // 1..=65536
}
interface PathResult {
  found: boolean;
  path: Uint32Array;   // 含起终点；不可达为空
  visited: number;
  cost: number | null; // 不可达为 null
}
interface PathfinderBackend {
  kind: 'wasm' | 'ts';
  findPath(query: PathQuery): PathResult;
  findPaths(query: PathBatchQuery): PathResult[];
  memoryBytes(): number;
  destroy(): void;
}
```

- `TsPathfinder` / `findPathTs` / `findPathsTs`：纯 TS 回退，可在任何平台运行，无 WASM 依赖。
- `WasmPathfinder.create(loader, 'path', { maxPoolBytes? })`：通过 `@ventogame/wasm-runtime`
  的加载器（浏览器 / 微信 / 字节）加载 `dist/path.wasm`，校验 `vento_abi_version() === 1`；
  ABI 不匹配抛 `WasmPathAbiMismatchError`。
- `createPathfinder(loader, 'path', { onFallback })`：优先 WASM；加载失败 / ABI 不匹配时
  调用 `onFallback(reason)` 并返回 `TsPathfinder`（显式回退，不静默降级）。
- 非法输入（类型错、尺寸非法、越界、blocked 长度不符/字节非法、空查询数组、非布尔
  `allowDiagonal`）在 TS 与 WASM 包装层都抛 `EngineError('INVALID_ARGUMENT')`。
- WASM 包装层使用带字节预算的缓冲池，调用后重新获取 `memory.buffer` 视图（Rust A* 内部
  分配可能触发 `memory.grow`）；`destroy()` 归还池内缓冲并释放实例，之后调用抛错。
  批量输出超过 2 MiB（`MAX_BATCH_OUTPUT_NODES = 524288` 格）时自动分块调用 ABI。
- 批量为**共享同一张网格**的多查询接口；每次调用处理整批查询，不做逐节点跨边界调用。

## 构建

```bash
export PATH="$HOME/.bun/bin:$HOME/.cargo/bin:$PATH"
bun run tools/build-wasm.ts path
```

执行 `cargo build --release --target wasm32-unknown-unknown -p vento-wasm-path`、
剥离 global 导出、校验必需导出符号、生成 `dist/path.wasm` 与 `dist/path.wasm.br`。
构建配置继承根 `Cargo.toml`：`opt-level = "z"`、`lto = true`、`codegen-units = 1`、
`panic = "abort"`、`strip = true`。Rust 无第三方依赖（仅 `std`）。Rust 单元测试：
`cargo test -p vento-wasm-path`（同样进入 `cargo test --workspace`）。

## 基准测试（宿主机，2026-12-16）

> ⚠️ **以下为宿主机 Bun 基准，仅工具链验证，不是目标平台 / 真机性能证据。**
> 按 `docs/architecture/03-wasm-boundary.md` §6，启用 WASM 必须以目标平台
> （至少 Web + 微信小游戏真机）实测且显著优于 TS（例如 ≥ 2×）为前提。
> **本轮宿主机加速比约 1.07×–1.37×，未达到 2× 门槛，因此不在 `rpg` 或核心启用本模块。**

复现：`bun run tools/bench-wasm-path.ts`（确定性 mulberry32；预热 3 轮，7 轮中位数）。

环境：

| 项 | 值 |
|---|---|
| 日期 | 2026-12-16 |
| 宿主 | macOS arm64（Apple Silicon） |
| 运行时 | Bun 1.4.5（JavaScriptCore） |
| Rust | 1.92.0，`wasm32-unknown-unknown` |
| 编译配置 | `opt-level="z"` / `lto` / `codegen-units=1` / `panic="abort"` / `strip` |
| 产物 | `path.wasm` 23.94 KB，`path.wasm.br` 8.67 KB |
| 模式 | `single` = 每个查询一次调用（每次拷贝网格）；`batch` = 共享网格批量调用 |

| 场景 | 模式 | 网格 | 障碍 | 查询 | 找到 | 平均路径格数 | 平均扩展节点 | TS (ms) | WASM (ms) | 加速比 |
|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| open-64-long-4dir | single | 64×64 | 0% | 2 | 2 | 127.0 | 127.0 | 0.086 | 0.071 | 1.22x |
| open-64-long-4dir | batch | 64×64 | 0% | 2 | 2 | 127.0 | 127.0 | 0.076 | 0.059 | 1.29x |
| open-64-long-8dir | single | 64×64 | 0% | 2 | 2 | 64.0 | 64.0 | 0.072 | 0.054 | 1.33x |
| open-64-long-8dir | batch | 64×64 | 0% | 2 | 2 | 64.0 | 64.0 | 0.056 | 0.041 | 1.36x |
| sparse-32-4dir | single | 32×32 | 20% | 32 | 32 | 24.1 | 51.7 | 0.287 | 0.209 | 1.37x |
| sparse-32-4dir | batch | 32×32 | 20% | 32 | 32 | 24.1 | 51.7 | 0.301 | 0.254 | 1.19x |
| sparse-64-4dir | single | 64×64 | 20% | 32 | 32 | 52.5 | 164.3 | 0.997 | 0.784 | 1.27x |
| sparse-64-4dir | batch | 64×64 | 20% | 32 | 32 | 52.5 | 164.3 | 0.807 | 0.707 | 1.14x |
| sparse-128-4dir | single | 128×128 | 20% | 32 | 32 | 86.9 | 432.7 | 2.374 | 2.222 | 1.07x |
| sparse-128-4dir | batch | 128×128 | 20% | 32 | 32 | 86.9 | 432.7 | 2.430 | 2.191 | 1.11x |
| sparse-64-8dir | single | 64×64 | 20% | 32 | 31 | 37.3 | 264.0 | 1.571 | 1.363 | 1.15x |
| sparse-64-8dir | batch | 64×64 | 20% | 32 | 31 | 37.3 | 264.0 | 1.871 | 1.446 | 1.29x |
| sparse-128-8dir | single | 128×128 | 20% | 32 | 31 | 70.6 | 907.8 | 6.126 | 5.206 | 1.18x |
| sparse-128-8dir | batch | 128×128 | 20% | 32 | 31 | 70.6 | 907.8 | 6.027 | 5.216 | 1.16x |
| sparse-128-4dir-64q | single | 128×128 | 20% | 64 | 63 | 92.8 | 721.5 | 7.700 | 6.950 | 1.11x |
| sparse-128-4dir-64q | batch | 128×128 | 20% | 64 | 63 | 92.8 | 721.5 | 7.726 | 6.832 | 1.13x |
| dense-128-4dir | single | 128×128 | 35% | 32 | 29 | 110.5 | 1930.0 | 9.386 | 7.683 | 1.22x |
| dense-128-4dir | batch | 128×128 | 35% | 32 | 29 | 110.5 | 1930.0 | 9.680 | 7.494 | 1.29x |
| unreachable-64-wall-4dir | single | 64×64 | 0% | 16 | 0 | 0.0 | 2048.0 | 2.860 | 2.169 | 1.32x |
| unreachable-64-wall-4dir | batch | 64×64 | 0% | 16 | 0 | 0.0 | 2048.0 | 2.824 | 2.124 | 1.33x |

- 一致性：所有场景 TS 与 WASM 的 `found / path / visited / cost` 逐项一致（0 mismatch）。
- 测试结束线性内存约 4.2 MB（含 A* 工作区与缓冲池）。
- 观察：A* 是计算密集型，WASM 在宿主上略快（约 1.1×–1.4×），但收益远低于 2× 门槛；
  `single` 与 `batch` 差距不大，说明当前网格拷贝开销不是主要瓶颈，A* 计算与分配才是。
  微信小游戏真机（无 JIT / 内存更紧）结果可能不同，必须另行实测。
- 既有 math 模块的宿主机基准（`bun run tools/bench-wasm-math.ts`）见
  `docs/benchmarks/2026-12-14-wasm-math-host.md`；本模块不改变其结论。

## 目标平台验证状态与限制

- **尚未在 Web 与微信小游戏真机验证**；本轮只有宿主机（Bun/macOS arm64）基准。
  按 `docs/architecture/03-wasm-boundary.md` §6，本模块不得作为平台性能验收结论，
  也不得在目标平台实测前作为业务启用依据。
- 微信小游戏约束（AGENTS.md §6.1）：`WXWebAssembly` 仅支持 `instantiate(path)`，
  不支持 `compile/validate`，因此 `path.wasm` / `path.wasm.br` 必须预编译随包分发；
  构建产物已剥离 `WebAssembly.Global` 导出（iOS 不支持）；不支持 pthreads；
  线性内存不建议动态增长——本模块单次 A* 工作区上限约 5.5 MB，JS 包装层缓冲池有 1 MiB 预算。
- 未实现：SIMD、多线程、零拷贝常驻网格（每次调用仍需把 `blocked` 拷入线性内存；
  批量接口可摊薄拷贝，但仍会拷贝一次）、动态内存上限配置、流场 / JPS 等加速算法。
- 单张网格上限 512 × 512；批量单次最多 65,536 个查询；TS 包装按 2 MiB 输出缓冲自动分块。
- **未把 `packages/rpg/src/tilemap.ts` 迁移到本模块**（红线 7：无目标平台性能证据不迁移）。
