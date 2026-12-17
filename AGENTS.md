# AGENTS.md — VentoGame Agent 工作规范

> 本文件是 AI Coding Agent 在本仓库工作的**最高优先级约束**。
> 与本文件冲突的任何临时指令，Agent 必须先说明冲突再执行。

## 0. 必读顺序

每次进入本仓库，Agent 必须按顺序阅读：

1. `AGENTS.md`（本文件）
2. `docs/README.md`（文档索引）
3. `docs/architecture/00-overview.md`（架构总览）
4. `docs/adr/` 下全部已生效 ADR（架构决策记录）
5. 与本次任务相关的专题文档（`docs/architecture/*`、`docs/platform/*`）

未读完以上内容，不得开始写代码。

> **查证微信小游戏平台事实时，先查本地镜像 `docs/vendor/wechat-minigame/`**（官方文档全量 1849 页），
> 不要凭记忆或反复联网。镜像会过期，**引用数字前必须回官方站点复核**。
> 更新镜像：`bun run tools/fetch-wechat-docs.ts`。

## 1. 项目定位（不可漂移）

VentoGame 是**自研**轻量级跨平台游戏引擎。

- 不以 Unity / Unreal / Godot / Cocos / Laya 等现有引擎作为底层依赖。
- 核心差异化：**AI Agent Native**。引擎首先方便 AI 理解、生成、修改、调试，其次才是人类编辑器。
- 第一阶段验证场景是回合制武侠 RPG，但**引擎必须保持通用**。RPG 业务代码不得进入 Runtime Core。
- 目标平台：H5 / PC Web / Android(WebView) / 微信小游戏 / 抖音小游戏。

## 2. 架构红线（违反即拒绝合并）

1. 游戏业务代码**不得**直接依赖浏览器、微信、抖音的专有 API，一律经由 Platform Adapter / Platform Services。
2. Runtime Core **不得**依赖 RPG Framework。依赖方向单向向下。Runtime Core 也**不得**依赖 Platform Services。
3. 编辑器(Studio) 与 MCP/CLI **不得**各自实现一套场景操作逻辑。所有修改必须走同一套 Project / Scene / Entity API。**Studio 只是 Project API 的 UI 封装，优先级靠后。**
4. WASM 模块**不得**作为启动强依赖。每个模块独立编译、独立加载，TypeScript 侧保留兼容实现。
5. 资源**不得**一次性全量加载。**不得**依赖 GC 释放资源，必须显式释放。
6. 场景 / 组件 / 资源数据**不得**没有 Schema。组件的可序列化属性**只能**在 `defineComponent({ schema })` 里声明一份。
7. **不得**在没有性能证据的情况下把逻辑迁移到 WASM。
8. **不得**为了功能数量牺牲模块边界。
9. **不得**把模拟器通过当作真机通过。
10. **不得**用未经验证的性能数据作为验收结果。
11. **不得**在渲染器或业务代码里按后端名写分支（`if (backend === 'webgpu')`）。后端差异一律通过 Capability / Feature Level 表达。
12. **不得**在运行时转译着色器。WGSL 是唯一事实来源，GLSL ES 3.00 变体由构建期生成；**不得**提交手写 GLSL。
13. **不得**在客户端判定实名认证 / 防沉迷 / 适龄 / 可付费。判定权威在平台或服务端，引擎只做展示与状态透传。
14. **不得**为了接口统一而伪造平台不具备的能力。能力缺失必须返回明确错误码。Capability 描述的是**当前 Platform + Channel 组合**。
15. **不得**绕过 Project API 手写项目文件；项目文件必须是规范化 JSON。
16. **不得**假定 WebGPU 一定具备 MRT / 异步管线编译 / Timestamp Query / `popErrorScope`（微信小游戏 WebGPU 均不支持）。
17. **不得**把商业化能力（广告 / 账号 / 支付 / 社交 / 存储接管 / 渠道生命周期上报）按**运行平台**划分适配器。必须按**发行渠道（Channel）**划分。见 ADR-0012。
18. **不得**把广告结果压成 `boolean`。必须保留 `viewed` / `dismissed` / `not_shown` / `error` 四态——Google Ad Placement API 是控制反转模型，"没有广告可投"是常态。
19. **不得**在无服务端校验的情况下发放高价值奖励（付费货币、跨账号资产）。Web 侧所有渠道都只有客户端回调。
20. **不得**把 `gameplayStart/Stop`、`loadingStart/Stop`、`happytime` 塞进广告服务。它们是渠道通用生命周期语义。
21. **不得**让渠道专属逻辑（域名锁、环境三态、SDK 未加载、sitelock）泄漏到业务代码，必须在 Channel Adapter 内消化。
22. **不得**在业务代码或渲染器里出现渠道名（`wechat` / `poki` / `adsense` …）。渠道差异一律由 Capability 表达。
23. **不得**在引擎核心就绪之前实现任何渠道适配器。**P0–P3 商业化能力只落 TypeScript 接口 + Capability 类型 + 统一错误码**，实现推迟到 P4/P5（ADR-0013）。“核心就绪”的可验证门禁见 ADR-0039。
24. **不得**在主循环 / 场景切换 / 生命周期里预先插入商业化调用点（AdState 开关、`gameplayStart/Stop` 上报）。钩子的正确位置取决于主循环最终形态，主循环未写就先插桩是把猜测固化进核心（ADR-0013 §3）；解除条件同样以 ADR-0039 的 C1–C4 为准。

## 3. 渲染红线

- **不区分"上屏画布"与"离屏画布"作为架构概念。** 统一抽象为 `RenderTarget`。
- 离屏渲染的核心实现是 **Framebuffer + Texture**，不是 OffscreenCanvas。
- `OffscreenCanvas` / 临时 Canvas 只作为**纹理上传源**（Canvas 2D 光栅化结果），不是渲染目标体系的一部分。
- 屏幕（默认帧缓冲）只是 `RenderTarget` 的一个实现，不是特殊分支。
- **渲染器只依赖统一的 Renderer API**，后端为 WebGPU（优先）/ WebGL2（降级）/ Null（Headless）。
- **Feature Level 由 Capability 集合推导，不由后端名推导。** L0 是交付底线；L1+ 功能必须在 RenderGraph 层提供降级路径，且降级必须上报事件。
- **渲染指令必须命令式、可序列化、无回调**，资源用句柄引用（指**命令流**；Pass 编排是 JS 控制逻辑，见 ADR-0015）。
- **不把 Skia 作为引擎渲染后端**（只可能作为文字/矢量光栅化源，且需单独评估体积）。
- 详见 `docs/architecture/01-render-target.md`、`docs/architecture/07-graphics-abstraction.md`、ADR-0001 / ADR-0007 / ADR-0008 / ADR-0011。

## 4. 工作方式

### 4.1 一次一个垂直切片

- 每次只实现**一个**明确的模块或里程碑。
- 编码前必须先在回复中声明：模块职责、依赖方向、对外接口、验收标准。
- 优先完成**可运行、可测试、可调试**的切片，不接受"只生成大量代码却没有可运行 Demo"。

### 4.2 改动架构必须走 ADR

已生效的 ADR 不得随意修改。需要调整时：

1. 先说明原因与影响范围；
2. 新增一条 ADR 记录变更（标记被替代的旧 ADR）；
3. 同步更新受影响的架构文档。

### 4.3 每个模块的交付清单

模块完成后必须输出：

- 实现内容
- 目录结构
- 对外 API（TypeScript 类型）
- 依赖关系
- 测试结果（实际运行输出，不接受"应该能过"）
- 性能数据（适用时，必须是实测）
- 已知问题
- 下一阶段建议

### 4.4 文档即代码

- 架构变更必须同步文档。文档与代码不一致时，以**文档为准并立即修复代码**，或在回复中明确指出不一致。
- 平台能力数字（包体上限、基础库版本、API 可用性）必须标注来源与核验日期。二手资料必须标记 `待核验`。

## 5. 技术栈约定

| 项 | 约定 |
|---|---|
| 包管理 / 脚本 / 测试 | Bun（workspace） |
| 语言 | TypeScript（strict） |
| WASM | Rust，`wasm32-unknown-unknown`，**手写 C ABI**，不使用 wasm-bindgen |
| 图形 | **统一 Renderer API + 多后端**：WebGPU 优先，WebGL2 降级，Null（Headless）。**不做 WebGL1 降级管线** |
| 着色器 | **WGSL 单一事实来源**；GLSL ES 3.00 由构建期 naga 转译生成；禁止运行时转译 |
| 能力模型 | Feature Level（L0–L3）由 **Capability 集合**推导；L0 为交付底线 |
| 场景/资源数据 | 规范化 JSON + JSON Schema（单一事实来源，TS 类型由 Schema 生成） |
| 项目结构 | 强制目录约定（`scenes/ scripts/ assets/ resources/ env/ bundles/ services/`），资源引用 **UID + path 双轨** |
| 平台服务 | account / ads / commerce / update / remote-assets / compliance / social / analytics / **gameplay-state**。**P0–P3 只落接口，实现推迟到 P4/P5（ADR-0013）** |
| 适配器维度 | **Platform（运行时基础设施）× Channel（商业化能力）正交**；一个运行实例 = 一个 Platform + 一个 Channel（ADR-0012） |
| 3D 资产 | glTF 2.0 / GLB |
| 2D 资产 | PNG / WebP；KTX2 按设备能力启用 |

理由见对应 ADR。**新增第三方依赖必须先做必要性与许可证审查**，并在本文件 §7 登记。

## 6. 平台验证纪律

### 6.1 微信小游戏

- `WXWebAssembly` 只支持 `instantiate(path)`，**不支持 `compile` / `validate`**。因此禁止任何"运行时从字节码编译 WASM"的路径，WASM 必须预编译成文件随包分发。
- `wx.createCanvas()` **首次调用返回唯一上屏画布**，后续调用均为离屏画布。上屏画布必须由 Platform Adapter 创建一次并缓存。
- 主包 ≤ 4MB，整包 ≤ 30MB，独立分包 ≤ 4MB，单个普通分包不限。**通用适配线另有 `game.js` ≤ 2MB 的更严约束。** 运行时基础包体是硬指标，任何新增模块都要评估体积。
- WebGPU（`wx.getGPU()`）：需微信 ≥ 8.0.79 / 基础库 ≥ 3.17.3 / Android ≥ 10.0，**仅 Android**（iOS 与鸿蒙"建设中"）；**仅支持 WGSL**；**不支持 MRT**、异步管线编译、`importExternalTexture`、`timestampWrites`、`popErrorScope`；单 device；`requiredFeatures` / `requiredLimits` 当前无效；device 必须先 `context.configure` 后才能创建资源；同一 Canvas 不能同时用 `webgpu` 与 `webgl` 上下文；**发布时关闭 `uncapturederror` 回调（有性能开销）**。
- **官方明确：WebGPU 主要降低 CPU 侧渲染提交开销，不保证所有场景都优于 WebGL**；GPU Bound 时收益有限，中低端设备收益不明显。不要把 WebGPU 当立项理由。
- 广告为原生渲染覆盖 Canvas，**播放期间 JS 逻辑与渲染被平台强制暂停**；插屏在启动短时间内 `show()` 会被拦截（errCode 1004）；激励视频**全局单例**。
- 代码变更走版本审核，**不存在代码热更**。`wx.getUpdateManager()` 只处理整包版本更新。
- 关系链数据必须在**开放数据域**处理，主域读不到；开放数据域目录不可设为分包或置于分包下。
- Worker 代码可打包为分包（基础库 ≥ 2.27.3）；独立分包不能依赖主包与其他分包。
- 官方**明确定位为"引擎无关的运行环境"**，并提供面向"自研引擎"的通用适配方案（WASM + WebGL 技术栈）。**VentoGame 是 TS 主体，不走该方案**，但其"`game.js` ≤ 2MB""WASM 内存不建议动态增长""pthreads 不支持"三条约束直接适用。

### 6.2 Web 端商业化

- **Web 端有广告能力，但不是"平台广告"。** 三类来源：自有站点（Google AdSense H5 Games Ads，**申请制** + 需已获批 AdSense 账号）、游戏门户发行渠道（Poki / CrazyGames / GameDistribution / Yandex / Y8 / Playgama / 国内聚合）、App 内 WebView（AdMob 桥接）。详见 `docs/platform/web-advertising.md`。
- Ad Placement API 是**控制反转**模型：`adBreak()` 只声明机会，可能不展示；**无广告时除 `adBreakDone()` 外所有回调都不调用**。
- AdSense 代码与游戏**必须在同一个 HTML document**；iframe 嵌入时代码要在 iframe 内且 iframe 需 `allow="autoplay"`。
- 渠道会**接管存储**（Playgama / CrazyGames 禁用 `localStorage`）并要求**按渠道生成构建变体**（CrazyGames 只接受 brotli/gzip 压缩构建 + 自动 sitelock）。

### 6.3 Android

- **Android 第一阶段（也是当前唯一排期路线）是 WebView**，与 Web 端渲染与广告都同构。原生渲染后端（wgpu）**不排期**，触发条件见 ADR-0011。
- 因此现在唯一要做的动作是"**不写错**"：渲染指令命令式、可序列化、无回调；命令流中的资源与 RenderTarget 用句柄 / ID 引用；RenderGraph 的 Pass 编排是 JS 控制逻辑，不进入序列化产物（ADR-0015）。

### 6.4 通用

- 真机验证清单见 `docs/platform/`。**模拟器/开发者工具通过 ≠ 真机通过**。

## 7. 第三方依赖登记

| 依赖 | 用途 | 许可证 | 引入范围 | 审查日期 |
|---|---|---|---|---|
| naga 31.0.1 | 构建期 WGSL → GLSL ES 3.00 转译（`tools/shader-compiler`，ADR-0008） | MIT OR Apache-2.0（`cargo info naga@31.0.1` / crates.io 元数据核验） | **仅构建期工具链**（host binary），不进入运行时/小游戏包体 | 2026-12-15 |
| typescript（`package.json` 声明 ^5.7.3，锁文件 5.9.3） | TS 类型检查 / 构建（`tsc --noEmit`） | Apache-2.0（TypeScript 官方发布许可） | **仅构建期 devDependency**，不进入运行时 | 2026-12-17 |
| @types/bun（^1.2.4，锁文件 1.4.5） | Bun 运行时类型声明（devDependency） | MIT（DefinitelyTyped / bun-types 发布许可） | **仅构建期 devDependency** | 2026-12-17 |
| Android Gradle Plugin 8.7.3（AGP，`platforms/android-webview/build.gradle.kts`） | Android WebView 容器构建插件（ADR-0036） | Apache-2.0（Google Android Tools 发布许可） | **仅 Android 容器构建期插件**，不进入引擎运行时 / 小游戏包体；容器骨架等级 0（未编译） | 2026-12-17 |
| Kotlin Gradle Plugin 2.0.21（`org.jetbrains.kotlin.android`） | Kotlin 容器源码编译插件（ADR-0036） | Apache-2.0（JetBrains Kotlin 发布许可） | **仅 Android 容器构建期插件**，不进入引擎运行时 / 小游戏包体 | 2026-12-17 |

> 说明：naga 是 `tools/shader-compiler` 的唯一直接第三方依赖；其传递依赖由 `Cargo.lock` 锁定，`cargo metadata` 核验均为宽松许可（MIT / Apache-2.0 / BSD-2-Clause / Zlib / Unicode-3.0），仅在构建期使用。TS / Bun 类型为 workspace 根 `devDependencies`；AGP / KGP 仅用于 `platforms/android-webview/` 独立构建，其版本在 `build.gradle.kts` 声明、未引入 AndroidX 等运行时库。许可证结论来自官方发布元数据，Android 相关插件尚未实际解析依赖树（容器等级 0，未编译），标记 `待核验` 于真机构建时复核。

## 8. 记忆与进度

- 每个里程碑结束后更新 `docs/roadmap.md` 的进度与验收状态。
- 平台核验结论写入 `docs/platform/*`，并注明核验日期。
