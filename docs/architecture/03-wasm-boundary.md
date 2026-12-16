# 03 — TS ↔ WASM 边界设计

> 状态：已生效 ｜ 更新日期：2026-12-14
> 对应决策：[ADR-0003](../adr/0003-rust-wasm-handwritten-c-abi.md)

## 1. 原则

1. **WASM 不是强依赖。** 每个模块独立编译、独立加载；TS 侧保留等价实现。
2. **批量优先。** 一次调用处理整批数据，禁止逐元素跨边界调用。
3. **数据以线性内存为交换区。** JS 写缓冲区 → 调入口函数 → JS 读结果。
4. **不默认依赖 SIMD / 多线程 / SharedArrayBuffer。**
5. **不导出 `WebAssembly.Global`**（iOS 不支持）。
6. **必须有性能证据**才迁移逻辑到 WASM。

## 2. 加载器

小游戏与 Web 的加载方式不同，加载器必须按平台分派：

```ts
export interface WasmLoader {
  /** 加载并实例化一个模块。path 为包内路径（不含扩展名）。 */
  load(path: string, imports: WasmImports): Promise<WasmInstance>;
}

export interface WasmInstance {
  readonly exports: WasmExports;
  readonly memory: WebAssembly.Memory;
  /** 分配线性内存（字节），返回偏移量。 */
  alloc(size: number): number;
  /** 释放线性内存。 */
  free(ptr: number, size: number): void;
  /** 获取指向线性内存的视图（每次 memory.grow 后必须重新获取）。 */
  view(): DataView;
}
```

| 平台 | 加载方式 |
|---|---|
| Browser | `WebAssembly.instantiateStreaming(fetch(url), imports)` |
| 微信小游戏 | `WXWebAssembly.instantiate(path, imports)` —— **只接受包内路径字符串，不支持 compile/validate** |
| 抖音小游戏 | 待核验（预计与微信类似） |
| Headless | 读文件字节后 `WebAssembly.instantiate(bytes, imports)`（仅工具链环境，不受小游戏限制） |

> **重要**：小游戏不支持 `compile` / `validate`，因此**禁止任何"运行时从字节码编译 WASM"的路径**。所有模块必须预编译为文件随包分发。

## 3. C ABI 约定

每个 WASM 模块必须导出以下符号：

```c
// 内存管理
vento_alloc(size: usize) -> *mut u8
vento_free(ptr: *mut u8, size: usize)

// 能力查询
vento_abi_version() -> u32

// 模块特定入口（批量处理）
<module>_<operation>(in_ptr, in_len, out_ptr, out_len) -> status
```

约定：

- **状态码**：`0` 成功，非 `0` 为错误码（`1` = 参数无效，`2` = 容量不足，`3` = 内部错误）。
- **无字符串参数。** 需要字符串时，JS 侧编码为 UTF-8 写入缓冲区。
- **返回结果通过 out 缓冲区**，JS 侧按约定布局读取。
- **不使用 `WebAssembly.Global` export。**
- **panic = abort**，WASM 内部不抛异常，错误通过状态码返回。

### 3.1 示例：批量碰撞检测

```rust
#[no_mangle]
pub extern "C" fn collision_broadphase(
    in_ptr: *const f32,   // [x, y, w, h] * n
    in_len: usize,        // 元素个数 n
    out_ptr: *mut u32,    // 成对索引 [i, j] * m
    out_cap: usize,       // out 容量（对数）
) -> u32                  // 实际写入的对数，或错误码
```

JS 侧：

```ts
const inPtr = inst.alloc(n * 4 * 4);
const outPtr = inst.alloc(outCap * 2 * 4);
const inView = new Float32Array(inst.memory.buffer, inPtr, n * 4);
inView.set(rects);
const count = inst.exports.collision_broadphase(inPtr, n, outPtr, outCap);
const outView = new Uint32Array(inst.memory.buffer, outPtr, count * 2);
// 读取结果
inst.free(inPtr, n * 4 * 4);
inst.free(outPtr, outCap * 2 * 4);
```

> **注意**：`memory.grow` 后 `ArrayBuffer` 会被 detach，所有视图必须重新创建。加载器应在每次调用前提供 `view()`，不缓存视图。

## 4. 内存容量管理

- 每个模块实例有**内存上限**（默认 16MB，可配置），超过则拒绝分配并返回错误码。
- 批量缓冲区采用**复用池**：同尺寸缓冲区在多次调用间复用，减少分配。
- 模块销毁时整体释放 `memory`，并从 Memory Budget 的 `wasm` 分类中扣除。
- 禁止在 WASM 侧长期持有大块内存不放。

## 5. 模块清单与加载策略

| 模块 | 职责 | 加载时机 | TS 回退 |
|---|---|---|---|
| `math` | 矩阵/向量批量运算 | 3D 场景启用时 | 有 |
| `collision` | 批量碰撞检测 | 实体数超阈值时 | 有 |
| `navigation` | 寻路（A* / 流场） | 有寻路请求时 | 有 |
| `particle` | 粒子模拟 | 粒子数超阈值时 | 有 |
| `animation` | 骨骼动画计算 | 3D 骨骼动画启用时 | 有 |

规则：

- 模块**不随游戏启动加载**，由 Scheduler 在需要时加载。
- 加载失败必须能回退到 TS 实现，并上报 `WASM_FALLBACK` 事件。
- 每个模块的 TS 与 WASM 实现必须通过**一致性测试**（同输入同输出，浮点允许 epsilon）。

## 6. 性能验证流程（强制）

迁移任何逻辑到 WASM 之前，必须：

1. 写 TS 实现 + 基准测试（Bun test）。
2. 写 Rust 实现 + 同输入的基准测试。
3. 在目标平台（至少 Web + 微信小游戏真机）实测。
4. 只有当 WASM 显著优于 TS（例如 ≥ 2×）且该逻辑确实是热点时，才启用。
5. 结果记录到模块文档，不达标则保留 TS 实现。

**没有性能证据不得迁移。** 这是 AGENTS.md 红线第 7 条。

### 6.1 已有基准结论

首个模块 `math` 的宿主机基准（[benchmarks/2026-12-14-wasm-math-host.md](../benchmarks/2026-12-14-wasm-math-host.md)）：

| 点数 | TS (ms) | WASM (ms) | 加速比 |
|---:|---:|---:|---:|
| 1,000 | 0.019 | 0.003 | 5.79x |
| 100,000 | 0.084 | 0.097 | 0.87x |
| 1,000,000 | 0.837 | 1.056 | 0.79x |

**结论：批量拷贝开销会吃掉 WASM 的计算优势，数据量越大越明显。**

由此得到两条设计约束：

1. **逐元素算术不是 WASM 的目标场景。** WASM 的价值在计算复杂度高（寻路、粒子模拟、骨骼蒙皮）或数据已常驻 WASM 内存的场景。
2. **后续要走零拷贝。** 见 §6.2。

### 6.2 零拷贝方向（后续）

当前边界是"JS 写缓冲区 → 调用 → 读回"，每次调用有 `O(N)` 拷贝。改进方向：

- 热点组件数据（Transform / Collider / 粒子）**常驻 WASM 线性内存**，配合 [05 §4](05-entity-component.md) 的 SoA 存储。
- JS 侧只传指针与数量，不做批量拷贝。
- 渲染侧从 WASM 内存直接取 TypedArray 视图上传为 Vertex Buffer。

这需要组件存储与 WASM 内存布局统一设计，属于 P5 阶段的工作。届时必须重新基准。

## 7. 构建产物

```text
packages/wasm/<module>/
├── Cargo.toml
├── src/lib.rs
├── index.ts              TS 包装（统一接口）
├── fallback.ts           TS 等价实现
├── loader.ts             按平台分派的加载器
└── dist/
    ├── <module>.wasm
    └── <module>.wasm.br
```

- 产物同时生成 `.wasm` 与 `.wasm.br`（brotli），小游戏优先用 `.wasm.br`。
- 体积超限时按官方建议：拆分为多个 wasm + 分包加载。
- WASM 文件**不得内联进 JS bundle**，必须保持独立文件（小游戏要求包内路径）。

## 8. 禁止事项

- 禁止使用 wasm-bindgen / wasm-pack。
- 禁止导出 `WebAssembly.Global`。
- 禁止逐元素跨边界调用。
- 禁止缓存 `memory.buffer` 视图跨调用使用。
- 禁止在无性能证据时启用 WASM 模块。
- 禁止把简单业务逻辑迁入 WASM。


### 模块实现状态（2026-12-16，ADR-0035）

- `math`（既有）：`@ventogame/wasm-math` 2D 仿射批量变换；宿主机基准 1000 点 5.53x、10k–1M 点 0.73x–0.84x（仅工具链证据，非平台性能）。
- `path`（P5 新增，文档早期清单中的 `navigation` 对应模块）：`@ventogame/wasm-path`（`packages/wasm/path`，crate `vento-wasm-path`）手写 C ABI 的网格 A*（4/8 向禁穿角、整数代价、单查询 `vento_path_find` + 批量 `vento_path_find_batch`、状态码 0/1/2/3/4，无 Global 导出），TS 回退 `TsPathfinder`/`findPathTs`/`findPathsTs` 与 `WasmPathfinder`/`createPathfinder`（ABI 校验、缓冲池、批量分块、失败回退）；`path.wasm` 23.94 KB / `.wasm.br` 8.67 KB；23 项测试；宿主机 benchmark WASM 仅 1.07x–1.37x，**低于本文 §6 ≥2x 启用门槛，未在业务/核心启用**；未在 Web/微信真机实测，目标平台基准未完成。
