# ADR-0003 — WASM 用 Rust 编写，手写 C ABI，不使用 wasm-bindgen

> 状态：已生效 ｜ 日期：2026-12-14
> 影响文档：[architecture/03-wasm-boundary.md](../architecture/03-wasm-boundary.md)

## 背景

需求确定 WASM 承担可选的计算密集型功能（数学、批量碰撞、寻路、粒子、骨骼动画）。需要选定语言与绑定方式。

### 微信小游戏的硬约束

官方文档明确：

- `WXWebAssembly` 需基础库 **≥ 2.13.0**。
- `WXWebAssembly.instantiate(path, imports)` 与标准 `WebAssembly.instantiate` 类似，**差别是第一个参数只接受字符串类型的代码包路径**，指向代码包内 `.wasm` 文件（支持 `.wasm` 和 `.wasm.br`）。
- 社区反馈确认：**不支持 `compile` / `validate`**。

也就是说，小游戏上只有"从包内路径实例化"这一条路。任何"运行时拿到字节码再编译"的方案在小游戏上不可行。

### wasm-bindgen 的问题

wasm-bindgen 生成的胶水代码默认走 `WebAssembly.instantiate(bytes)` 或 `instantiateStreaming`，需要适配改写。而且：

- 生成的 JS 胶水有体积开销（主包 ≤ 4MB 是硬指标）。
- 胶水代码会触碰 `WebAssembly` 全局对象，在小游戏环境需要额外 shim。
- 大量细粒度导出函数会鼓励"频繁跨边界调用"，违背"优先批量数据传输"的原则。
- 依赖 `WebAssembly.Global` export，而 **iOS 平台不支持 Global export**。

## 决策

1. **WASM 用 Rust 编写**，编译目标 `wasm32-unknown-unknown`。
2. **手写 C ABI 导出**（`#[no_mangle] pub extern "C"`），**不使用 wasm-bindgen / wasm-pack**。
3. **边界以批量缓冲区为核心**：JS 侧分配/写入线性内存 → 调用一个入口函数处理整批数据 → JS 侧读回结果。禁止逐元素调用。
4. **不依赖** SIMD、多线程、SharedArrayBuffer 作为默认能力。
5. **不使用 `WebAssembly.Global` export**（iOS 不支持）。
6. 每个模块独立 crate、独立 `.wasm` 文件、独立加载；TypeScript 侧保留等价 TS 实现作为回退。
7. 构建产物同时产出 `.wasm` 与 `.wasm.br`（brotli），小游戏优先用 `.wasm.br`。

## 理由

- 手写 C ABI 让加载层完全可控：小游戏走 `WXWebAssembly.instantiate(path)`，Web 走 `WebAssembly.instantiateStreaming`，同一套模块两套加载器，模块本身零改动。
- 批量缓冲区天然符合"避免频繁边界调用"原则，且让性能收益可测量。
- 去掉 wasm-bindgen 减少包体与依赖面，符合"第三方依赖尽量少"的要求。
- Rust 的内存安全与 `no_std` 能力便于控制产物体积。

## 后果

### 正面

- 模块产物小、无胶水依赖、跨平台加载器简单。
- 性能边界清晰，便于做"是否值得迁移到 WASM"的基准测试。
- 满足小游戏 `instantiate(path)` 约束。

### 负面 / 代价

- 需要自己管理线性内存分配（约定分配器接口：`vento_alloc` / `vento_free`）。
- 字符串、结构体等复杂类型需要自定义序列化约定。
- 没有 wasm-bindgen 的自动类型生成，接口需要手工维护并写测试保证一致。
- 调试体验弱于有胶水的方案。

### 约束

- 禁止在 WASM 侧使用 `std::collections` 之外的重型依赖。
- 禁止导出 `WebAssembly.Global`。
- 禁止把简单业务逻辑迁入 WASM（需性能证据，见 AGENTS.md 红线 7）。
- 每个 WASM 模块必须有对应的 TS 实现与一致性测试。

## 编译配置

```toml
[lib]
crate-type = ["cdylib", "rlib"]

[profile.release]
opt-level = "z"
lto = true
codegen-units = 1
panic = "abort"
strip = true
```

## 待验证项

- Rust 产物在微信小游戏真机（Android V8 / iOS JavaScriptCore）的加载与运行（**必须真机验证**）。
- `.wasm.br` 在小游戏上的实际体积收益。
- 内存增长策略（`memory.grow`）在小游戏内存限制下的表现。
- iOS 上无 Global export 的确认（官方文档已说明，需真机复核）。
