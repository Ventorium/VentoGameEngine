# VentoGame

> AI Agent Native、轻量化、数据驱动的自研跨平台 2D/3D 游戏引擎。
> 文档版本 0.30.0 ｜ 状态：P0 已收口；P1–P6 主体已落地（WebGL2/WebGPU 双后端、2D/3D 渲染、资源/环境/RPG/商业化运行时、微信/Android 适配与 WASM 可选模块），真机验收与部分 L1+/P6 剩余项待做。事实来源见 [`docs/README.md`](docs/README.md)，进度见 [`docs/roadmap.md`](docs/roadmap.md)。

VentoGame 从零构建一套独立的游戏运行时、渲染系统、资源管理系统、平台适配层和 AI 开发工具链，
**不以 Unity / Unreal / Godot / Cocos / Laya 等现有引擎作为底层依赖**。

第一阶段以回合制武侠 RPG 验证，但引擎本身保持通用。

## 快速开始

```bash
# 前置：Rust（含 wasm32-unknown-unknown target）、Bun
rustup target add wasm32-unknown-unknown

bun install              # 安装依赖
bun run build:wasm       # 编译 Rust → wasm，产出 .wasm 与 .wasm.br
bun run build:shaders    # WGSL → GLSL ES 3.00 + binding meta（构建期 naga）
bun run build:engine-shaders # 引擎着色器（含 mesh-lit / builtin-probe）转译 + meta
bun test                 # 运行测试
bun run example:headless # 运行 Headless 引擎示例（无 GPU / 无显示环境）
bun run example:graphics # 运行 RenderGraph + Null 后端示例（无 GPU）
bun run example:sprite   # SpriteBatch + Null 后端示例
bun run example:rpg      # Headless RPG 完整闭环
bun run example:commercial # 广告四态 / 主循环 AdState 示例
bun run example:mesh3d   # 3D MeshLit + Null 后端示例
bun run bench            # WASM vs TS 基准（宿主机，非平台证据）
bun run typecheck        # 类型检查
```

## 当前进度

| 里程碑 | 状态 |
|---|---|
| 架构文档体系（`docs/`）+ ADR 0001–0039（核心就绪门禁见 ADR-0039） | ✅ |
| Monorepo 骨架（Bun workspace + Cargo workspace） | ✅ |
| Rust WASM 工具链打通（手写 C ABI + 加载器 + TS 回退 + 一致性测试） | ✅ |
| **引擎核心垂直切片**（Core / Platform / Scene / Engine，Headless 可运行） | ✅ |
| **P0 项目工具链**（Schema 基础层 / Project API / Validator / CLI 18 命令；MCP 移出第一阶段） | ✅ |
| **P1 渲染基础层**（统一 Renderer API / WebGL2 + WebGPU L0 后端 / RenderGraph / 2D Sprite / 输入 / Browser Adapter / 真实双后端 golden） | ✅ 主体完成；真机与 context restore 待做 |
| **P2–P4 资源 / 环境 / RPG / 商业化运行时** | ✅ 主体完成；真机、真实广告与平台服务待做 |
| **P5–P6 微信/Android 适配、打包器、可选 WASM、3D 基础** | 🟡 主体落地；3D 真实 headless Chrome 双后端像素已验证（0 差异）；真机与完整可运行包待做 |

> **优先级：引擎是本，商业化是末。** 广告 / 账号 / 支付 / 渠道在 P0–P3 只落接口，实现推迟到 P4/P5（[ADR-0013](docs/adr/0013-commercialization-interface-only.md)）。

详见 [`docs/roadmap.md`](docs/roadmap.md)。

## 文档

**先读 [`AGENTS.md`](AGENTS.md)**（Agent 工作规范与架构红线），再读 [`docs/README.md`](docs/README.md)。

核心文档：

- [架构总览](docs/architecture/00-overview.md)
- [渲染目标抽象 RenderTarget](docs/architecture/01-render-target.md) — 核心设计
- [统一 Renderer API 与 Feature Level](docs/architecture/07-graphics-abstraction.md)
- [平台适配层](docs/architecture/02-platform-adapter.md)
- [TS ↔ WASM 边界](docs/architecture/03-wasm-boundary.md)
- [资源生命周期](docs/architecture/04-asset-lifecycle.md)
- [实体组件模型](docs/architecture/05-entity-component.md)
- [Agent 开发接口](docs/architecture/06-agent-api.md)
- [原始方案审视报告](docs/review/2026-12-14-solution-review.md)
- [微信小游戏平台约束](docs/platform/wechat-minigame.md)（已核验官方文档）

## 仓库结构

```text
├── AGENTS.md              Agent 工作规范（最高优先级）
├── docs/                  架构文档、ADR、平台约束、审视报告、微信文档镜像
├── packages/
│   ├── core/ / scene/ / engine/ / input/    Core / 场景 / 主循环 / 输入
│   ├── graphics/          统一 Renderer API / Capability / RenderTarget / RenderGraph / WebGPU + WebGL2 + Null 后端
│   ├── platform/ / platform-wechat/ / platform-android-webview/  平台适配层与真机桥接边界
│   ├── platform-services/ 平台服务接口（仅类型 + Capability + 错误码）
│   ├── agent-sdk/         Project API / Schema / Validator / 场景实体组件操作
│   ├── assets/ / remote-assets/ / assets-graphics/  资源生命周期 / 远程包 / GPU 上传
│   ├── environment/ / environment-renderer/ / environment-audio/  动态环境
│   ├── renderer-2d/ / renderer-3d/ / renderer-tilemap/ / text/  渲染与文本
│   ├── rpg/ / channel-contract/ / channel-mock/ / channel-wechat/  RPG 与商业化运行时
│   ├── packager/           构建目标 / 分包 / 清单 / 预算
│   └── wasm/
│       ├── runtime/       WASM 加载层（浏览器 / 微信小游戏 / 字节）
│       ├── math/          Rust crate + TS 包装 + TS 回退
│       └── path/          可选 A* 模块（默认 TS 回退）
├── examples/
│   ├── headless-basic/    / render-graph-null/  无 GPU 可运行示例
│   ├── web-2d-demo/       / web-gpu-demo/      真实浏览器 2D 双后端示例
│   ├── environment-demo/  / rpg-demo/          环境与 RPG 双后端示例
│   └── mesh3d-null/       / commercial-headless/ 3D 与商业化示例
├── tools/
│   ├── cli/               vento 命令行工具（18 个 P0 命令）
│   ├── shared/            CLI / 未来 MCP 共用的项目会话引导
│   ├── shader-compiler/   构建期 WGSL → GLSL ES 3.00（Rust + naga）
│   ├── shaders/           WGSL linter
│   ├── build-wasm.ts      cargo → .wasm / .wasm.br + 导出符号校验
│   ├── build-shaders.ts   shader lint → naga 转译 → GLSL + meta
│   ├── gen-schema-types.ts Schema → TS 类型生成
│   ├── bench-wasm-math.ts 基准测试
│   ├── fetch-wechat-docs.ts 微信小游戏官方文档抓取
│   ├── spikes/webgl2-smoke/ 真实浏览器 WebGL2 像素 smoke
│   └── spikes/web-gpu-demo/ 真实浏览器 WebGPU+WebGL2 2D/3D/builtin 像素验收
└── tests/
```

## 技术选型

| 项 | 选型 | 决策 |
|---|---|---|
| 包管理 / 脚本 / 测试 | Bun | [ADR-0004](docs/adr/0004-bun-toolchain.md) |
| 语言 | TypeScript（strict） | — |
| WASM | Rust + 手写 C ABI（不用 wasm-bindgen） | [ADR-0003](docs/adr/0003-rust-wasm-handwritten-c-abi.md) |
| 渲染 | **统一 Renderer API + 多后端**（WebGPU 优先 / WebGL2 降级 / Null），RenderTarget 统一抽象；跨后端 2D/3D 坐标与 builtin 语义见 ADR-0026/0038 | [ADR-0001](docs/adr/0001-rendertarget-as-core-abstraction.md)、[ADR-0007](docs/adr/0007-unified-renderer-multi-backend.md) |
| 着色器 | **WGSL 单一来源**，GLSL ES 3.00 由构建期转译 | [ADR-0008](docs/adr/0008-wgsl-single-source.md) |
| 平台服务 | account / ads / commerce / update / remote-assets / compliance / social / analytics / gameplay-state。**P0–P3 只落接口，实现推迟到 P4/P5** | [ADR-0009](docs/adr/0009-platform-services-layer.md)、[ADR-0012](docs/adr/0012-distribution-channel.md)、[ADR-0013](docs/adr/0013-commercialization-interface-only.md) |
| 项目结构 | 强制目录约定 + UID/path 双轨 + 规范化 JSON | [ADR-0010](docs/adr/0010-project-structure-convention.md) |
| Android | WebView + WebGPU 优先；原生 wgpu 为条件触发的升级路径 | [ADR-0011](docs/adr/0011-android-native-render-escalation.md) |
| 数据 Schema | JSON Schema 单一事实来源 | [ADR-0005](docs/adr/0005-json-schema-single-source.md) |
| AI 验证 | Headless 逻辑模拟 | [ADR-0006](docs/adr/0006-headless-logic-simulation.md) |

## 目标平台

H5 ｜ PC Web ｜ Android（WebView）｜ 微信小游戏 ｜ 抖音小游戏

平台约束与核验状态见 [`docs/platform/`](docs/platform/)。
**模拟器 / 开发者工具通过 ≠ 真机通过。**
