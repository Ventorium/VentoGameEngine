# VentoGame 文档索引

> 文档版本：0.30.0 ｜ 更新日期：2026-12-16
> 本目录是 VentoGame 的**架构事实来源**。代码与文档冲突时，先修文档或明确指出冲突。
> 当前进度：**P0 已收口；P1 进行中（2D 渲染与输入、微信 bundler spike、WebGPU 边界/探测/资源管线/设备帧与绘制/真实异步回读、真实 WebGPU 2D Demo 26/26 与 WebGL2 golden 0 差异、mipmap 生成、`writeTexture` 帧内 COW、真实双后端环境 Demo 36/36、音频/输入平台接口、PC Web Demo 27/27 已完成；手机 H5/微信真机验证、context restore、R8/RG8 真实驱动 mipmap 验证未完成）；P2 资源管线核心与验收级集成已完成（`@ventogame/assets`、`asset-compiler`、`@ventogame/remote-assets` 本地 HTTP/FS spike 49/49、`@ventogame/assets-graphics` 上传适配器、30 轮场景切换与回滚/版本/预算/续传集成；生产化平台持久化存储适配器、Studio/热更新后置）；P3 动态环境系统已完成核心与真实双后端 Demo（`@ventogame/environment`、`@ventogame/environment-renderer`、`@ventogame/environment-audio`；真实 headless Chrome WebGL2+WebGPU 五预设 0 差异 36/36，等级 2 本机，非真机/微信；实例化粒子/真实音频播放/真机未验证）；P4 武侠 RPG 业务框架、商业化运行时与视觉验收已完成核心/Headless 与真实双后端 Demo（`@ventogame/rpg`、`@ventogame/engine` AdState、`@ventogame/core` RewardGuard、`@ventogame/agent-sdk` ads Schema 校验、`@ventogame/channel-contract`/`channel-mock`/`channel-wechat` 同组广告契约、`@ventogame/text`、`@ventogame/renderer-tilemap`、`@ventogame/renderer-2d` SpriteAnimation；Headless 全流程 168 项、商业化 Headless 示例 22 项、WeChat 适配器 fake SDK 等级 1；真实 headless Chrome WebGPU+WebGL2 RPG 视觉 Demo 6 阶段 41/41、tolerance 0 零差异，等级 2 本机，非真机/微信；真机广告/服务端奖励校验未验证）；P5 部分落地（`@ventogame/platform-wechat` 注入式运行时边界/WebGL2 默认/WebGPU 实验开关 65 项 fake runtime；`@ventogame/packager` + `vento build` 目标矩阵/分包 `game.json`/预算/清单 90 项，项目 Schema 新增 `targets`；可选 WASM 寻路模块 `@ventogame/wasm-path` 23 项，宿主机加速 1.07x–1.37x 低于 2x 门槛未启用；真机 Android/微信/抖音、真实胶水层、二进制打包与目标平台 WASM 基准未完成；Android WebView 适配器 86 项 fake/静态 + Kotlin 容器骨架等级 0 未编译未真机；P6 3D 基础 `@ventogame/renderer-3d` 70 项 Null/fake + 最小 glTF/GLB + mesh-lit WGSL 等级 1，未真实浏览器/双后端像素验证，阴影/蒙皮/动画/2D+3D 混合与武侠 Demo 3D 未做）**，详见 [roadmap.md](roadmap.md)。

## 优先级原则

**引擎是本，商业化是末。** P0–P3 交付引擎本体；商业化能力（广告、账号、支付、渠道）**只落接口，不落实现**，实现推迟到 P4/P5。见 [ADR-0013](adr/0013-commercialization-interface-only.md)。

## 阅读顺序

| 顺序 | 文档 | 说明 |
|---|---|---|
| 1 | [`../AGENTS.md`](../AGENTS.md) | Agent 工作规范与架构红线（最高优先级） |
| 2 | [`architecture/00-overview.md`](architecture/00-overview.md) | 架构总览：分层、依赖方向、模块职责 |
| 3 | [`adr/`](adr/) | 架构决策记录（ADR），全部已生效决策（**0002 已被 0007 替代**） |
| 4 | [`architecture/01-render-target.md`](architecture/01-render-target.md) | **渲染目标抽象**（核心设计，非上屏/离屏二分） |
| 5 | [`architecture/07-graphics-abstraction.md`](architecture/07-graphics-abstraction.md) | **统一 Renderer API、多后端、Feature Level、降级** |
| 6 | [`architecture/02-platform-adapter.md`](architecture/02-platform-adapter.md) | 平台适配层与能力探测 |
| 7 | [`architecture/05-entity-component.md`](architecture/05-entity-component.md) | Scene Graph + Component 存储模型 |
| 8 | [`architecture/04-asset-lifecycle.md`](architecture/04-asset-lifecycle.md) | 资源生命周期、内存预算、GPU 资源管理 |
| 9 | [`architecture/09-project-structure.md`](architecture/09-project-structure.md) | **统一项目结构约定（借鉴 Godot）** |
| 10 | [`architecture/06-agent-api.md`](architecture/06-agent-api.md) | Agent SDK：统一 Project API、CLI；MCP 推迟至 CLI 稳定之后 |
| 11 | [`architecture/03-wasm-boundary.md`](architecture/03-wasm-boundary.md) | TS ↔ WASM 边界、批量缓冲区、C ABI |
| 12 | [`architecture/08-platform-services.md`](architecture/08-platform-services.md) | 平台服务（**当前只落接口，实现推迟至 P4/P5**） |
| 13 | [`platform/`](platform/) | 各平台约束与核验记录 |
| 14 | [`roadmap.md`](roadmap.md) | P0–P7 里程碑、验收标准、当前进度 |
| 15 | [`review/`](review/) | 方案审视记录 |
| 16 | [`benchmarks/`](benchmarks/) | 基准测试记录（含结论与限定条件） |
| 17 | [`vendor/`](vendor/) | **第三方文档本地镜像**（微信小游戏官方文档全量 1849 页） |

## ADR 索引

| ADR | 主题 | 状态 |
|---|---|---|
| [0001](adr/0001-rendertarget-as-core-abstraction.md) | RenderTarget 作为核心抽象 | 已生效 |
| [0002](adr/0002-webgl2-only-baseline.md) | WebGL2 唯一基线 | **已被 0007 替代** |
| [0003](adr/0003-rust-wasm-handwritten-c-abi.md) | Rust WASM + 手写 C ABI | 已生效 |
| [0004](adr/0004-bun-toolchain.md) | Bun 工具链 | 已生效 |
| [0005](adr/0005-json-schema-single-source.md) | JSON Schema 单一事实来源 | 已生效 |
| [0006](adr/0006-headless-logic-simulation.md) | Headless 逻辑模拟 | 已生效 |
| [0007](adr/0007-unified-renderer-multi-backend.md) | 统一 Renderer API + 多后端（WebGPU 优先） | 已生效 |
| [0008](adr/0008-wgsl-single-source.md) | WGSL 单一来源 + 构建期转译 | 已生效 |
| [0009](adr/0009-platform-services-layer.md) | 平台能力分层 + 平台服务 | 已生效（**被 0012 修正**） |
| [0010](adr/0010-project-structure-convention.md) | 统一项目结构约定 | 已生效 |
| [0011](adr/0011-android-native-render-escalation.md) | Android 渲染路线（WebView 唯一排期；Skia 评估结论） | 已生效（2026-12-15 收紧；RenderGraph 边界由 0015 澄清） |
| [0012](adr/0012-distribution-channel.md) | **发行渠道与运行平台正交** | 已生效（**实施节奏由 0013 调整**） |
| [0013](adr/0013-commercialization-interface-only.md) | **商业化能力只落通用接口，实现后置** | 已生效 |
| [0014](adr/0014-schema-foundation.md) | **Schema 基础层：手写 JSON Schema 子集校验器 / 规范化 JSON / UID 注册表** | 已生效 |
| [0015](adr/0015-rendergraph-serialization-boundary.md) | **RenderGraph 序列化边界：命令流可序列化，Pass 编排属引擎控制逻辑** | 已生效（2026-12-15） |
| [0016](adr/0016-shader-stage-variants.md) | **Shaders 阶段化：每阶段一个 ShaderHandle，GLSL 变体携带 binding meta** | 已生效（2026-12-15） |
| [0017](adr/0017-frame-lifecycle-and-target-liveness.md) | **帧生命周期：beginFrame / submit / present / abortFrame；RenderTarget 存活查询** | 已生效（2026-12-15） |
| [0018](adr/0018-rendertarget-color-texture-export.md) | **RenderTarget 颜色纹理出口：跨 Pass 采样与所有权契约** | 已生效（2026-12-15） |
| [0019](adr/0019-renderer-l0-draw-contract.md) | **Renderer API L0 绘制语义契约：视口坐标、固定状态、顶点输入与绑定解析** | 已生效（2026-12-16） |
| [0020](adr/0020-l0-pixel-readback-and-screenshot.md) | **L0 像素回读与截图契约：readPixels / PNG / context loss 事件** | 已生效（2026-12-16） |
| [0021](adr/0021-rendergraph-transient-targets.md) | **RenderGraph 与 TransientTargetPool 集成：临时目标声明与帧内生命周期** | 已生效（2026-12-16） |
| [0022](adr/0022-2d-camera-and-sprite-batch.md) | **2D 渲染基础：正交相机与 Sprite Batch 契约** | 已生效（2026-12-16） |
| [0023](adr/0023-input-platform-and-state.md) | **输入抽象：Platform Input 事件流与 Runtime InputState** | 已生效（2026-12-16） |
| [0024](adr/0024-webgpu-context-boundary-and-probe.md) | **WebGPU 上下文注入边界与 L0 能力/限制探测（G4a）** | 已生效（2026-12-16） |
| [0025](adr/0025-async-pixel-readback-and-screenshot.md) | **异步像素回读与截图（readPixelsAsync / captureScreenshotAsync）** | 已生效（2026-12-16） |
| [0026](adr/0026-cross-backend-2d-coordinates-and-webgpu-device-semantics.md) | **2D 跨后端坐标/纹理行序约定与 WebGPU 真实设备语义修正** | 已生效（2026-12-16） |
| [0027](adr/0027-asset-manager-core.md) | **P2 资源管理核心包 `@ventogame/assets`** | 已生效（2026-12-16） |
| [0028](adr/0028-asset-compiler-and-remote-assets.md) | **P2 资源管线：asset-compiler 与 remote-assets（含平台服务范围决议）** | 已生效（2026-12-16） |
| [0029](adr/0029-webgpu-write-texture-frame-cow.md) | **WebGPU `writeTexture` 帧内写时复制（COW）** | 已生效（2026-12-16） |
| [0030](adr/0030-p3-environment-system.md) | **P3 动态环境系统（核心/统一 Uniform/渲染/音频）** | 已生效（2026-12-16） |
| [0031](adr/0031-assets-graphics-uploader-adapter.md) | **生产化 GraphicsDevice `AssetUploader` 适配器** | 已生效（2026-12-16） |
| [0032](adr/0032-p4-rpg-framework-and-sprite-animation.md) | **P4 RPG 业务框架与 2D 帧动画** | 已生效（2026-12-16） |
| [0033](adr/0033-p4-commercialization-runtime.md) | **P4 商业化运行时（AdState/奖励风控/广告 Schema/Mock 与首个真实渠道）** | 已生效（2026-12-16） |
| [0034](adr/0034-p4-text-and-tilemap-rendering.md) | **P4 2D 文字渲染与瓦片地图渲染模块** | 已生效（2026-12-16） |
| [0035](adr/0035-p5-platform-packager-wasm.md) | **P5 平台适配器、分包打包器与可选 WASM 寻路模块** | 已生效（等级 1，2026-12-16） |
| [0036](adr/0036-p5-android-webview.md) | **P5 Android WebView Platform Adapter 与容器骨架** | 已生效（适配器等级 1/容器等级 0，2026-12-16） |
| [0037](adr/0037-p6-3d-foundation.md) | **P6 3D 渲染基础（`@ventogame/renderer-3d`）** | 已生效（等级 1，2026-12-16） |

## 文档状态标记

- **已生效**：可作为实现依据。
- **待核验**：结论来自二手资料或未在真机验证，实现前必须核验。
- **草案**：仅供讨论，不得作为实现依据。
- **已被替代**：结论被新 ADR 取代，保留作历史记录。

## 目录结构

```text
docs/
├── README.md                      本文件
├── roadmap.md                     里程碑与进度
├── architecture/
│   ├── 00-overview.md             架构总览
│   ├── 01-render-target.md        渲染目标抽象
│   ├── 02-platform-adapter.md     平台适配层
│   ├── 03-wasm-boundary.md        WASM 边界设计
│   ├── 04-asset-lifecycle.md      资源生命周期
│   ├── 05-entity-component.md     实体组件模型
│   ├── 06-agent-api.md            Agent 开发接口
│   ├── 07-graphics-abstraction.md 统一 Renderer API / 多后端 / Feature Level
│   ├── 08-platform-services.md    平台服务（按渠道适配）
│   └── 09-project-structure.md    项目结构约定
├── adr/
│   ├── 0001-rendertarget-as-core-abstraction.md
│   ├── 0002-webgl2-only-baseline.md          （已被 0007 替代）
│   ├── 0003-rust-wasm-handwritten-c-abi.md
│   ├── 0004-bun-toolchain.md
│   ├── 0005-json-schema-single-source.md
│   ├── 0006-headless-logic-simulation.md
│   ├── 0007-unified-renderer-multi-backend.md
│   ├── 0008-wgsl-single-source.md
│   ├── 0009-platform-services-layer.md       （被 0012 修正）
│   ├── 0010-project-structure-convention.md
│   ├── 0011-android-native-render-escalation.md
│   ├── 0012-distribution-channel.md
│   ├── 0013-commercialization-interface-only.md
│   ├── 0014-schema-foundation.md
│   ├── 0015-rendergraph-serialization-boundary.md
│   ├── 0016-shader-stage-variants.md
│   ├── 0017-frame-lifecycle-and-target-liveness.md
│   ├── 0018-rendertarget-color-texture-export.md
│   ├── 0019-renderer-l0-draw-contract.md
│   ├── 0020-l0-pixel-readback-and-screenshot.md
│   ├── 0021-rendergraph-transient-targets.md
│   ├── 0022-2d-camera-and-sprite-batch.md
│   ├── 0023-input-platform-and-state.md
│   ├── 0024-webgpu-context-boundary-and-probe.md
│   ├── 0025-async-pixel-readback-and-screenshot.md
│   ├── 0026-cross-backend-2d-coordinates-and-webgpu-device-semantics.md
│   ├── 0027-asset-manager-core.md
│   ├── 0028-asset-compiler-and-remote-assets.md
│   ├── 0029-webgpu-write-texture-frame-cow.md
│   ├── 0030-p3-environment-system.md
│   ├── 0031-assets-graphics-uploader-adapter.md
│   ├── 0032-p4-rpg-framework-and-sprite-animation.md
│   ├── 0033-p4-commercialization-runtime.md
│   ├── 0034-p4-text-and-tilemap-rendering.md
│   ├── 0035-p5-platform-packager-wasm.md
│   ├── 0036-p5-android-webview.md
│   └── 0037-p6-3d-foundation.md
├── platform/
│   ├── wechat-minigame.md         微信小游戏（已核验，官方文档）
│   ├── douyin-minigame.md         抖音小游戏（部分已核验）
│   ├── web-and-android.md         H5 / PC Web / Android WebView
│   └── web-advertising.md         Web 端广告能力（已核验）
├── benchmarks/
│   └── 2026-12-14-wasm-math-host.md
├── review/
│   ├── 2026-12-14-solution-review.md        第一轮：原始需求审视
│   ├── 2026-12-15-solution-review-2.md      第二轮：渲染后端 / 平台服务 / 项目结构
│   └── 2026-12-15-solution-review-3.md      第三轮：Web 广告 / 文档基建 / Android 路线
└── vendor/
    └── wechat-minigame/           微信小游戏官方文档镜像（1849 页，第三方，仅供参考）
```

## 关于 `vendor/`

`vendor/` 存放**第三方文档的本地快照**，不是 VentoGame 的产物，版权归原作者所有。

- 微信小游戏官方文档已全量抓取（1849 页，5.76 MB），抓的是官方 Markdown 端点。
- 用途：开发时查证平台事实，避免反复联网。
- 纪律：**是快照，会过期**。`docs/platform/*.md` 是结论，`vendor/` 是原始依据；引用数字前必须回官方站点复核。
- 更新：`bun run tools/fetch-wechat-docs.ts`（增量）/ `--force`（全量）/ `--dry-run`（只看目录）。
