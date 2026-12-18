# 00 — 架构总览

> 状态：已生效 ｜ 更新日期：2026-12-16

## 1. 分层

```text
VentoGame
│
├── Agent Development Layer        AI 的入口
│   ├── CLI (vento)                ← Agent 的主要工作面
│   ├── MCP Server                  ← 第一阶段推迟（2026-12-15 决议）
│   ├── Project API  ← 唯一修改通道，Studio 与 MCP/CLI 共用
│   ├── Project Schema / Validator
│   └── Debug API（Headless 模拟 + 运行态探针）
│
├── Authoring Layer                数据描述
│   ├── Project / Scene / Entity / Component Description
│   ├── Material / Environment Description
│   ├── Game Script
│   └── 项目结构约定（scenes/ scripts/ assets/ resources/ env/ bundles/ services/）
│
├── Runtime Core                   与平台、渲染无关的运行时
│   ├── Lifecycle / Scheduler / Event
│   ├── Scene Manager / Entity Manager / Component Storage
│   ├── Animation / Input / UI / Audio / Physics / Navigation
│   └── Environment（Time / Weather / Lighting Controller）
│
├── Rendering                      渲染
│   ├── Renderer API（GraphicsDevice）← 后端无关的唯一接口
│   │    ├── WebGPU 后端（优先）
│   │    ├── WebGL2 后端（降级）
│   │    └── Null 后端（Headless）
│   ├── RenderTarget（核心抽象，见 01）
│   ├── RenderGraph / Pass
│   ├── Shader（WGSL 单一来源）/ Material / Texture / Buffer
│   ├── Renderer 2D（Batch / Sprite / TileMap / Particle）
│   ├── Renderer 3D（Mesh / Light / Shadow / glTF）
│   └── Post Processing
│
├── Resource Manager               资源与内存
│   ├── Asset Registry / Loader / Dependency Graph
│   ├── Preload Scheduler / Reference Manager
│   ├── LRU Cache / Memory Budget
│   ├── GPU Resource Manager
│   └── Remote Packs（远程资源包 = Asset Group）
│
├── Platform Services              平台级业务能力（见 08）
│   ├── account / ads / commerce / update
│   ├── remote-assets / compliance / social / analytics
│   └── 通用能力（Capability 表达缺失）+ 平台专属扩展（显式 opt-in）
│
├── Execution Backend
│   ├── TypeScript Runtime
│   ├── WASM Modules（Rust，可选，按需加载）
│   └── Platform Adapter（graphics/net/fs/storage/audio/input/lifecycle/frame/clock）
│
└── Platform
    ├── Browser（H5 / PC Web）
    ├── Android WebView
    ├── WeChat MiniGame
    └── Douyin MiniGame
```

## 2. 依赖方向

**严格单向向下。** 上层可以依赖下层，下层不得反向依赖上层。

```text
Agent Layer ──┐
              ├──> Authoring Layer ──> Runtime Core ──> Rendering ──> Resource Manager ──> Platform Adapter
Studio ───────┘                          │                  │                  │                      │
                                         │                  └──> Renderer API ─┘                      │
                                         ├──> Platform Services ──────────────────────────────────────┤
                                         └──> Execution Backend（WASM）                                │
                                                                                                        ▼
                                                                                    平台（Browser / Android / 小游戏）
```

关键约束：

- **Runtime Core 不得依赖 RPG Framework。** RPG Framework 位于 Runtime Core 之上，是业务层。
- **Runtime Core 不得依赖 Platform Services。** 服务由业务显式注入使用。
- **游戏业务代码不得直接依赖平台 API。** 只能通过 Platform Adapter / Platform Services 暴露的接口。
- **Studio 与 MCP/CLI 不得各自实现场景操作逻辑。** 三者都调用同一套 Project API（见 [06](06-agent-api.md)）。**Studio 只是 Project API 的 UI 封装，优先级靠后。**
- **Rendering 不得依赖具体平台。** 只依赖 Renderer API 抽象，后端由 Platform Adapter 创建。
- **渲染器不得按后端名写分支。** 差异通过 Capability / Feature Level 表达（见 [07](07-graphics-abstraction.md)）。

## 3. 模块职责边界

| 模块 | 负责 | 不负责 |
|---|---|---|
| **Runtime Core** | 生命周期、调度、事件、场景/实体/组件、输入/UI/音频/物理/寻路、环境状态 | 任何 GPU 调用、任何平台 API、任何 RPG 业务、任何平台服务实现 |
| **Rendering** | RenderTarget、RenderGraph、Shader/Material、2D/3D 渲染器、粒子、后处理 | 资源从哪来（交给 Resource Manager）、平台上下文创建（交给 Platform Adapter）、按后端名分支 |
| **Resource Manager** | 加载、依赖、引用、缓存、预算、GPU 资源生命周期、远程包 | 解析业务语义（只认 Asset 类型与字节） |
| **Platform Adapter** | 图形上下文（WebGPU/WebGL2）、网络、文件、存储、音频、输入、生命周期、帧调度、能力探测 | 任何游戏语义、任何业务能力（广告/登录等归 Platform Services） |
| **Platform Services** | 账号、广告、支付、更新、远程资源、合规、社交、埋点 | 任何 RPG 业务语义（例如"看广告复活"是业务，不是服务） |
| **Agent Layer** | 读写项目、结构检查、运行、截图、诊断、构建 | 绕过 Project API 直接改文件 |
| **RPG Framework** | 角色/属性/装备/背包/武学/技能/对话/任务/回合制战斗/存档 | 引擎能力实现 |

## 4. 四条贯穿全栈的设计主线

### 4.1 RenderTarget 统一抽象

不把画布分成"上屏"和"离屏"两种。**屏幕只是 RenderTarget 的一个实现**，离屏渲染的核心是 `Framebuffer + Texture`。

- 后处理、光照、阴影、3D 都能自然表达为"渲染到 RenderTarget，再作为纹理采样"。
- `OffscreenCanvas` / 临时 Canvas 只是**纹理上传源**（Canvas 2D 光栅化产物），不进入渲染目标体系。

详见 [01-render-target.md](01-render-target.md) 与 [ADR-0001](../adr/0001-rendertarget-as-core-abstraction.md)。

### 4.2 统一 Renderer API + 能力检测

渲染器只依赖一个后端无关的接口，后端可换（WebGPU 优先 / WebGL2 降级 / Null）。

- **Feature Level 由 Capability 集合推导，不由后端名推导**（同一后端在不同宿主能力不同，微信 WebGPU 不支持 MRT 就是反例）。
- **L0 是交付底线**，L1+ 功能必须在 RenderGraph 层提供降级路径并上报事件。
- 渲染指令**命令式、可序列化、无回调**（为未来 Android 原生后端留升级空间）。

详见 [07-graphics-abstraction.md](07-graphics-abstraction.md)、[ADR-0007](../adr/0007-unified-renderer-multi-backend.md)、[ADR-0008](../adr/0008-wgsl-single-source.md)、[ADR-0011](../adr/0011-android-native-render-escalation.md)。

### 4.3 AI Native：结构化 + 确定性

- 所有重要数据有 JSON Schema，TypeScript 类型由 Schema 生成（[ADR-0005](../adr/0005-json-schema-single-source.md)）。
- 项目有**强制统一的目录结构约定**，资源引用用 **UID + path 双轨**（[ADR-0010](../adr/0010-project-structure-convention.md)、[09](09-project-structure.md)）。
- 所有修改走唯一 Project API，操作有日志、有前后状态、可回滚。CLI 是第一阶段主要工作面（MCP 推迟），Studio 后置。
- 运行时支持 **Headless 逻辑模拟**（无渲染、无 GPU），AI 可以在没有显示环境的情况下验证战斗/任务/状态机逻辑（[ADR-0006](../adr/0006-headless-logic-simulation.md)）。

### 4.4 轻量：按需 + 显式释放 + 能力如实

- 模块按需加载、按需初始化；WASM 模块独立编译加载，非启动强依赖。
- 资源显式释放，不依赖 GC；内存预算分 Normal / Warning / Critical 三级响应。
- 平台能力差异用 Capability 表达，**不伪造平台不具备的能力**（[ADR-0009](../adr/0009-platform-services-layer.md)）。
- 平台服务（广告/账号/更新/合规/远程资源）独立成层，早期建骨架，避免晚补侵入玩法与主循环设计。

## 5. Monorepo 结构

```text
ventogame/
├── packages/
│   ├── core/            Runtime Core（lifecycle/scheduler/event/math/logger）
│   ├── scene/           Scene / Entity / Component 存储
│   ├── graphics/        Renderer API（GraphicsDevice）/ RenderTarget / Shader / Texture / Buffer
│   │   ├── api/         后端无关接口
│   │   ├── webgpu/      WebGPU 后端
│   │   ├── webgl2/      WebGL2 后端
│   │   └── null/        Headless 后端
│   ├── renderer-2d/
│   ├── renderer-3d/
│   ├── animation/
│   ├── physics/
│   ├── input/
│   ├── ui/              含文本排版与 glyph atlas
│   ├── audio/
│   ├── navigation/
│   ├── environment/
│   ├── assets/          Resource Manager（含远程包）
│   ├── text/            文本排版、字体加载、glyph atlas
│   ├── platform/        Platform Adapter（运行时基础设施）
│   │   ├── browser/
│   │   ├── android/
│   │   ├── wechat/
│   │   └── douyin/
│   ├── platform-services/  平台服务接口 + 通用逻辑
│   │   ├── account/ ads/ commerce/ update/
│   │   ├── remote-assets/ compliance/ social/ analytics/
│   │   └── （各平台实现在 platform/<platform>/services/）
│   ├── wasm/            WASM 模块（Rust crate + TS 包装）
│   │   ├── math/
│   │   ├── collision/
│   │   ├── navigation/
│   │   ├── particle/
│   │   └── animation/
│   ├── agent-sdk/       Project API / Validator / Debug API
│   ├── rpg-framework/   业务层，不被 Core 依赖
│   └── devtools/        Studio 运行时探针
├── tools/
│   ├── cli/             vento
│   ├── mcp/             MCP Server
│   ├── asset-compiler/  资源导入 + WGSL → GLSL ES 3.00 转译（naga）
│   ├── scene-compiler/
│   ├── game-builder/    多平台产物生成（含 game.json 生成）
│   └── dev-server/
├── studio/              Web DevTools（优先级靠后，是 Project API 的 UI 封装）
├── templates/           web / android / wechat / douyin
├── examples/            hello-world / 2d-basic / isometric / environment / rpg / 3d
├── specs/               project / scene / asset / component / service Schema
├── tests/
├── docs/
├── AGENTS.md
└── README.md
```

> 结构说明：`tools/mcp/` 推迟到 CLI 稳定之后；`packages/graphics/src/webgpu/` 已落地 L0 后端；`packages/graphics/webgl2` 已落地 L0 资源与管线（G2b）、draw / 帧状态机（G2c）与 readPixels / 截图（G2d，ADR-0020）；`packages/graphics` 的 RenderGraph 已集成 `TransientTargetPool`（ADR-0021）；`packages/platform` 已有 Headless 与 Browser（最小 canvas / context / 生命周期 / 存储 / 网络 / 输入）实现；`packages/renderer-2d` 提供 `OrthographicCamera2D` 与 `SpriteBatch`（ADR-0022）；`packages/input` 提供 Runtime `InputState`（ADR-0023）；`tools/spikes/wechat-bundle` 验证 Bun CJS 打包产物在模拟微信沙箱中运行（等级 1，非真机）；`packages/graphics/src/webgpu/` 已落地 DOM-free WebGPU 上下文边界与 L0 能力/限制探测（ADR-0024，G4a；G4b 已落地 `WebGPUDevice`）；`examples/web-2d-demo` + `tools/spikes/web-2d-demo` 在真实 headless Chrome WebGL2 上端到端跑通 BrowserPlatform / SpriteBatch / Camera / RenderGraph / Engine / InputState（27/27，等级 2，非手机真机）；`packages/graphics/src/webgpu/resources.ts` 落地 WebGPU 资源/管线/BindGroup 层（G4b-1，fake 等级 1；G4b-2a/b 已补帧/draw/readPixels）；`packages/graphics/src/testing/` 提供后端无关 golden image 比对纯模块（双后端 golden image 已在 WebGPU/WebGL2 Demo 中接入）；`Platform.audio` 落地 Headless 与 Browser 最小实现（`AudioCapabilities` 如实探测，测试为 fake 环境非真机发声验证）；`WebGPUDevice` 已实现 WebGPU 帧状态机 / RenderPass / draw / RenderTarget / 屏幕 provider（G4b-2a）与真实异步回读 `readPixelsAsync`（G4b-2b，`copyTextureToBuffer` + `mapAsync` + 行去填充；fake 证据等级 1）；本机 headless Chrome 159 真实 WebGPU 可行性 spike（`tools/spikes/webgpu-feasibility`，原生 WebGPU API，38/38 checks，等级 2）验证 canvas/回读/对齐与 `sprite-batch.wgsl` 编译绘制；`readPixelsAsync` / `captureScreenshotAsync`（ADR-0025）已在 WebGL2/Null 落地；`SpriteBatch` 支持 `language: 'wgsl'` 与 `spriteBatchShaderFromWgsl`；真实 WebGPU 2D/3D Demo（`examples/web-gpu-demo` + `tools/spikes/web-gpu-demo`，headless Chrome 159 / Apple Metal）31/31 checks（本机；screen probe 已收窄为 present 前读回，修复后 3/3 复跑），WebGL2 vs WebGPU 双后端 golden（tolerance 0）0 像素差异，跨后端坐标/纹理行序约定与 `writeBuffer` 帧内 COW 见 ADR-0026；ADR-0038 的 3D flip clip.y 与 builtin 语义已由同页 5 项真实双后端像素检查验证（两后端各 25,600 像素 0 差异；builtin 使用非零 firstIndex=2/baseVertex=4/firstInstance=2 与带前缀缓冲，校验红/绿/蓝通道与属性偏移）；mipmap 生成已集成 WebGPU `writeTexture`（`tests/webgpu-mipmaps.test.ts` 32 项 + 真实 Chrome raw 验证）；P2 资源管理核心包 `@ventogame/assets` 已落地（八态状态机、依赖/引用/Scope、预加载、LRU/预算/压力、GPU 资源表与泄漏检测，ADR-0027，`tests/assets-*.test.ts` 90 项）；`tools/asset-compiler` 与 `@ventogame/remote-assets`（ADR-0028）已落地，本地真实 HTTP+文件系统 spike 49/49，资源管线验收集成测试 15 项（编译→取包→AssetManager→30 轮场景切换/回滚/版本/预算/续传，fake 等级 1）；WebGPU `writeTexture` 帧内 COW 已落地（ADR-0029，fake 21 项 + 真实 Demo 回归 31/31）；生产化 GraphicsDevice 上传适配器 `@ventogame/assets-graphics` 已落地（ADR-0031，56 项 fake 等级 1）；P3 环境系统已落地（`@ventogame/environment`、`@ventogame/environment-renderer`、`@ventogame/environment-audio`，ADR-0030）：真实 headless Chrome WebGPU+WebGL2 五预设 0 像素差异、过渡/空闲 Profile 36/36（等级 2 仅本机，非真机/微信）；P4 已落地（ADR-0032–0034）：`@ventogame/rpg` 业务框架（TileMap/A*、角色/背包/装备、对话/任务、独立回合制战斗、版本化存档、`RpgGame` + `examples/rpg-headless` 全流程）、`SpriteAnimation`（renderer-2d）、`@ventogame/text`（5×7 ASCII 字体/图集/排版/打字机/SpriteBatch 文本精灵）、`@ventogame/renderer-tilemap`（正交/等距瓦片/排序/裁剪）、商业化运行时（ads Schema + agent-sdk 校验、Mock 与 WeChat 注入式 SDK 适配器共用 `@ventogame/channel-contract` 契约、Engine AdState/`gameplayState`/输入屏蔽/静音钩子、核心 `RewardGuard` 频控与幂等 token、`examples/commercial-headless`）；P4 逻辑与商业化证据为 Headless/fake/Null 等级 1（RPG 168 项 + 商业验收 22 项 + 聚焦 144 项）；`examples/rpg-demo` + `tools/spikes/rpg-demo` 已在真实 headless Chrome WebGPU+WebGL2 上 41/41、6 阶段 0 像素差异（等级 2 仅本机，非真机）；真机广告仍未验证。平台持久化存储适配器、真实音频资源/发声、实例化粒子、真机内存/设备实测、Studio/热更新待后续；account/update/compliance/analytics 的完整渠道实现按 ADR-0013 推迟 P5。P5 部分落地（ADR-0035）：`@ventogame/platform-wechat`（注入式 runtime，WebGL2 默认/WebGPU 实验开关，fake runtime 65 项）、`@ventogame/packager` + `vento build`（项目 Schema `targets`、目标/渠道矩阵、bundle 分包/微信 game.json/预算/清单，聚焦测试 80 项，等级 1）、`@ventogame/wasm-path`（手写 C ABI A* 可选模块，宿主机基准 1.07x–1.37x 低于 ≥2x 门槛未启用）；Android WebView 容器、抖音适配器、真实微信胶水层/真机、二进制打包与目标平台 WASM 基准未完成。MCP Server 已移出第一阶段（见 [roadmap.md](../roadmap.md)）。

> 相比原始方案的调整：新增 `packages/text/`（小游戏无 DOM，文本渲染必须自建）；`packages/wasm/` 内每个模块同时包含 Rust crate 与 TS 包装；新增 `packages/graphics/{webgpu,webgl2,null}` 多后端；新增 `packages/platform-services/` 平台服务层。

## 6. 主循环

```text
Platform.requestFrame(cb)          ← 平台调度抽象，业务代码不得直接用 rAF
  └─> Loop.tick(now)
        ├─ 采集帧间隔，钳制最大帧间隔（防止切后台回来大跳）
        ├─ FixedUpdate × N          固定步进逻辑（可配置步长，默认 1/60s）
        │    └─ Scheduler 触发：逻辑、动画、寻路（请求触发）
        ├─ VariableUpdate            可变步进：相机插值、粒子
        ├─ Dirty 驱动更新           UI 布局、天气状态、资源清理
        └─ Render
             └─ RenderGraph 执行 → 最终写入 Screen RenderTarget
```

- 逻辑固定步进、渲染可变步进，两者解耦。
- 支持暂停 / 恢复 / 单步（`game.step`）/ 后台生命周期。
- 回合制等待玩家输入时，Scheduler 可降低非必要更新频率（见 [06](06-agent-api.md) 的运行态控制）。
- 当前实现（2026-12-16）：`Engine.tick` 按 `loop.tick`（固定步进 + `frame` 阶段 Scheduler 任务）→ 可选 `EngineRenderer.render(context)`（`context` 含 `frame` / `timeMs` / `deltaMs` / `platform`）→ `frame` 事件执行；`Engine` 不依赖 `@ventogame/graphics`，`RenderGraph.execute(device)` 等渲染实现由调用方注入。`VariableUpdate` 与 `Dirty 驱动更新` 尚未独立建模。`InputState` 尚未自动挂入 `Engine.tick`：装配层需绑定平台输入并在每帧调用 `endFrame()`（ADR-0023 §3）。

## 7. 相关文档

- [01 — 渲染目标抽象](01-render-target.md)
- [02 — 平台适配层](02-platform-adapter.md)
- [03 — WASM 边界](03-wasm-boundary.md)
- [04 — 资源生命周期](04-asset-lifecycle.md)
- [05 — 实体组件模型](05-entity-component.md)
- [06 — Agent 开发接口](06-agent-api.md)
- [07 — 图形抽象层（统一 Renderer API）](07-graphics-abstraction.md)
- [08 — 平台服务](08-platform-services.md)
- [09 — 项目结构约定](09-project-structure.md)
