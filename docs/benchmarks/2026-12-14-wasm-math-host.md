# 基准记录 — WASM math（宿主机）

> 日期：2026-12-14 ｜ 状态：**宿主机基准，非平台性能证据**
> 复现：`bun run build:wasm && bun run bench`

## 环境

| 项 | 值 |
|---|---|
| 宿主 | macOS arm64（Apple Silicon） |
| 运行时 | Bun 1.4.5（JavaScriptCore） |
| Rust | 1.92.0，`wasm32-unknown-unknown` |
| 编译配置 | `opt-level="z"` / `lto` / `codegen-units=1` / `panic="abort"` / `strip` |
| 产物 | `math.wasm` 16.53 KB，`math.wasm.br` 6.17 KB |
| 方法 | 预热 3 次，取 10 轮中位数 |

## 结果 — `math_transform_points_2d`

| 点数 | TS (ms) | WASM (ms) | 加速比 |
|---:|---:|---:|---:|
| 1,000 | 0.019 | 0.003 | 5.79x |
| 10,000 | 0.020 | 0.021 | 0.93x |
| 100,000 | 0.084 | 0.097 | 0.87x |
| 1,000,000 | 0.837 | 1.056 | 0.79x |

## 结论

**在宿主机上，WASM 对这个操作不占优。数据量越大，WASM 越慢。**

原因分析：

1. **拷贝开销 dominating。** 当前边界设计是"JS 写入缓冲区 → 调用 → 读回结果"，每次调用要拷贝 `2 × N × 4` 字节进线性内存，再拷回 `N × 4` 字节。对 1M 点就是约 24MB 的内存拷贝。
2. **JIT 已经足够快。** 这类简单算术循环在 JS 引擎里被优化得很好，WASM 的计算优势被拷贝开销完全抵消。
3. **小批量的"加速"没有实际意义。** 1,000 点时 WASM 快 5.79x，但绝对耗时只有 0.003ms，对帧预算无影响。

## 决策

1. **不默认启用 WASM math 模块。** 保留模块与工具链，作为边界设计的验证样本。
2. **不把这类逐元素算术作为 WASM 的目标场景。** WASM 的价值在于**计算复杂度高**（寻路、粒子模拟、骨骼蒙皮）或**数据已在 WASM 内存中**的场景。
3. **后续方向：零拷贝。** 组件数据常驻 WASM 线性内存（配合 [architecture/05 §4](../architecture/05-entity-component.md) 的 SoA 存储），JS 侧只传指针与数量，不做批量拷贝。届时需要重新基准。

## 重要限定

- 这是 **Bun / JavaScriptCore on macOS** 上的结果，**不能外推到微信小游戏**（iOS = JavaScriptCore，Android = V8，且无 JIT 优化差异、内存限制更严）。
- 按 `docs/architecture/03-wasm-boundary.md` §6，**启用任何 WASM 模块必须以目标平台实测为准**。本记录只能说明"不值得在宿主机上启用"，不能作为平台结论。
- 线性内存占用：1M 点测试后为 18,688 KB。已为此加入缓冲池字节预算（默认 1 MiB），避免池滞留大块内存。
