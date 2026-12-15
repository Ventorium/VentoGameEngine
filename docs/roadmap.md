# 路线图与进度

> 更新日期：2026-12-15 ｜ 当前阶段：**P0 进行中（引擎核心垂直切片）**

## 优先级原则

**引擎是本，商业化是末。**

P0–P3 交付引擎本体（Core / Platform / Scene / Engine / 渲染 / 资源 / 环境）。商业化能力（广告、账号、支付、渠道）**只落 TypeScript 接口 + Capability 类型 + 统一错误码，不落任何实现**；`mock` 渠道、AdState、奖励风控的**实现**与 `gameplay-state` 的**主循环调用点**推迟到 P4/P5（`GameplayStateService` 接口本身属于 P0–P3 的接口层，见 ADR-0013 §1）。见 [ADR-0013](adr/0013-commercialization-interface-only.md)。

理由：接口设计便宜且不可逆（被业务依赖后改动成本指数上升），实现可以随时补；反之先实现再抽象会让每个渠道长成不同形状。而主循环的商业化钩子位置取决于主循环最终形态——主循环未写就先插桩，是把未验证的假设固化进核心。

## 状态标记

`⬜ 未开始` ｜ `🟡 进行中` ｜ `✅ 已完成` ｜ `⏸️ 阻塞`

## 里程碑

### P0 — 基础架构与 AI 开发接口 ⬜

**目标**：AI 可以创建项目、读取项目、检查项目结构和 Schema。

> **优先级原则：引擎是本，商业化是末。** 商业化能力在 P0–P3 只落接口，不落实现（[ADR-0013](adr/0013-commercialization-interface-only.md)）。

实现：

- [ ] Monorepo（Bun workspace）✅（已完成）
- [ ] TypeScript 基础规范（strict、路径别名、构建脚本）✅（已完成）
- [ ] AGENTS.md ✅（已完成）
- [x] **Core**（lifecycle / scheduler / event / logger / math / time / disposable / dirty）
- [x] **Platform 抽象**（接口 + headless 实现：虚拟时钟、内存文件、帧调度）
- [x] **Scene / Entity / Component**（稳定 ID、组件 Schema、脏标记、生命周期、Transform SoA）
- [x] **Engine**（GameLoop 固定步进 + 可变渲染步进 + 最大帧间隔钳制 + 暂停恢复 + 帧率统计；SceneManager）
- [x] Project Schema（`specs/` 8 份 JSON Schema，draft 2020-12；见 [ADR-0014](adr/0014-schema-foundation.md)）
- [x] Schema → TS 类型生成脚本（`tools/gen-schema-types.ts`，零依赖，`--check` 卡 CI）
- [x] **项目结构约定落地**：`vento init` 生成强制目录；规范化 JSON 序列化器与 UID ↔ path 映射（[ADR-0010](adr/0010-project-structure-convention.md)、[ADR-0014](adr/0014-schema-foundation.md)）
- [x] Project API（`packages/agent-sdk`：加载 / 事务 / 原子写入 / 操作日志 / 回滚 / 项目级操作 / 场景实体组件操作）
- [x] Project Validator（11 项检查落地；5 项显式报告 skipped；零写入）
- [x] **Platform Services 接口定义**（`packages/platform-services`：仅 TypeScript 类型 + Capability 类型 + 统一错误码，**无实现**；见 [ADR-0013](adr/0013-commercialization-interface-only.md)）
- [x] CLI（`tools/cli/`：18 个命令，`--json` + 退出码 0/1/2/3，端到端测试 10 项）
- [ ] ~~MCP 基础服务（project.* / scene.* / entity.* / component.*）~~ → **移出 P0，推迟到 CLI 稳定之后**（2026-12-15 决议，见下）

验收：

- [x] `vento init` 能创建合法项目骨架（符合强制目录约定）
- [x] `vento validate` 能发现 Schema 违规、UID/path 不一致、资源引用缺失、脚本平台 API 违规，错误信息含路径与修复提示
- [x] `vento inspect --json` 输出机器可读的项目结构
- [x] CLI 完成"创建场景 → 添加实体 → 添加组件 → 校验 → 回滚"闭环（端到端测试通过）；MCP 同款闭环移出 P0
- [x] **Headless 引擎能跑完整帧循环：创建场景 → 添加实体 → 固定步进推进 → 序列化回写 → 再次加载结果一致**（`bun run example:headless` + 85 个测试全绿）
- [x] 所有命令在无 GPU 环境可运行（`bun test` 386 passed / 0 failed）

> P0 **不碰渲染**，纯 Node/Bun 可跑通并测试。风险最低，且立刻验证核心定位。
>
> **商业化能力（广告 / 账号 / 支付 / 渠道）不在 P0 落实现**——见 [ADR-0013](adr/0013-commercialization-interface-only.md)。Channel 维度、`mock` 渠道、AdState、奖励风控、`gameplay-state` 全部推迟到 P4/P5。
>
> **MCP 推迟（2026-12-15 决议）**：MCP Server 不纳入第一阶段。理由：CLI 与 MCP 是同一套 Project API 的两种外壳，CLI 更简单、验证成本低，先让 CLI 稳定并跑通端到端闭环，MCP 随后作为薄封装补上即可（红线 3：不得各自实现场景操作逻辑）。第一阶段以 CLI 为 Agent 的唯一交互面；MCP 的工具清单与约束保留在 [06-agent-api.md §3](architecture/06-agent-api.md#3-mcp-工具)，实施时机另定。

### P1 — 最小可运行 2D Runtime ⬜

实现：

- [ ] Game Loop（固定逻辑步进 + 可变渲染步进 + 最大帧间隔钳制）
- [ ] **Renderer API（后端无关）+ Capability Detection + Feature Level 推导**
- [ ] **WebGL2 后端**（L0 参考实现）
- [ ] **WebGPU 后端**（L0 起步；L1/L2 按 Capability）
- [ ] **Null 后端**（Headless）
- [ ] **RenderTarget 抽象 + RenderGraph**（核心，见 [01](architecture/01-render-target.md)）
- [ ] **着色器工具链**：WGSL linter + 构建期 naga 转译 GLSL ES 3.00 + 绑定映射 meta（[ADR-0008](adr/0008-wgsl-single-source.md)）
- [ ] Texture / Shader / Buffer
- [ ] Sprite + Sprite Batch
- [ ] Camera（正交）
- [ ] Scene / Entity / Transform
- [ ] 基础输入
- [ ] Browser Platform Adapter
- [ ] **Spike：验证 Bun bundler 产出能否在微信小游戏跑通**
- [ ] **双后端 golden image 一致性测试框架**

验收：

- [ ] 同一个 Demo 在 PC Web 和手机 H5 运行
- [ ] **同一 Demo 在 WebGPU 与 WebGL2 两条路径上画面一致（golden image 比对通过）**
- [ ] **强制 WebGL2 / 强制 WebGPU / auto 三种模式都能跑通**
- [ ] RenderTarget 泄漏检测无残留
- [ ] 帧时间统计可用
- [ ] 降级事件（`GRAPHICS_FEATURE_DEGRADED`）可被 `game.get_capabilities` 读取

> P1 的最大风险是**双后端**。建议先做 WebGL2 后端 + Renderer API，再做 WebGPU 后端，最后用 golden image 对齐。不要同时开工两条后端。

### P2 — 资源管理与调试体系 ⬜

实现：

- [ ] Asset Manager（八态状态机）
- [ ] Dependency Graph / Preload / Reference Manager
- [ ] LRU Cache / Memory Budget / GPU Resource Manager
- [ ] `asset-compiler`（manifest + 资源包 + WGSL 变体）
- [ ] **远程资源包（remote-assets）**：manifest + 校验和 + 原子替换 + 断点续传
- [ ] **平台服务实现（Web / Headless）**：account / update / compliance / analytics 骨架
- [ ] Studio：Preview / Inspector / Console / Profiler / 内存监控（**后置，只做 Project API 的 UI 封装**）
- [ ] 场景热更新

验收：

- [ ] **反复切换场景，资源可释放，无持续性内存增长**（实测数据）
- [ ] 未释放句柄清单为空
- [ ] 远程资源包：校验失败可回滚，不产生半成品状态

### P3 — 动态环境系统 ⬜

实现：

- [ ] Time / Weather / Lighting
- [ ] Environment Controller（全局环境参数块 + 插值与状态转换）
- [ ] Sky Shader / Particle（雨雪雾）/ Material 参数动态更新
- [ ] 环境驱动的音频

验收：

- [ ] 同一张地图动态展示白天、夜晚、晴天、雨天、雾天
- [ ] 环境变化不每帧无条件遍历所有物体（Profiler 验证）
- [ ] 环境参数在 WebGPU（UBO）与 WebGL2（uniform block）两侧行为一致

### P4 — 武侠 RPG Demo ⬜

实现：

- [ ] TileMap / Isometric
- [ ] **文本渲染模块**（字体子集化 / glyph atlas / 排版 / 打字机）
- [ ] 角色动画 / NPC / 对话 / 任务 / 寻路
- [ ] 回合制战斗（独立状态机）
- [ ] 背包 / 存档
- [ ] RPG Framework（业务层，不进 Core）
- [ ] **商业化能力首次落地**（[ADR-0013](adr/0013-commercialization-interface-only.md)）：接入**一个**真实渠道（预期微信小游戏流量主）+ **`mock` 渠道**（与真实渠道共用同一组契约测试）
- [ ] **主循环接入商业化钩子**：AdState（幂等暂停 + 静音 + 输入屏蔽）、`gameplayStart/Stop` 上报点、奖励风控（频次上限 + 幂等 token）
- [ ] 广告点位数据化声明（`services/ads.json`）

验收：

- [ ] 完整闭环：探索 → 对话 → 战斗 → 奖励 → 存档
- [ ] **Headless 模式下可跑完整流程回归测试**
- [ ] 广告点位全部来自 `services/ads.json` 声明；广告期间主循环正确挂起与恢复
- [ ] `mock` 渠道四种 outcome 均可脚本化触发，且与真实渠道通过同一组契约测试

### P5 — 跨平台与 WASM ⬜

实现：

- [ ] Android WebView 容器（Kotlin）—— **WebGPU 优先 / WebGL2 降级，与 Web 同构**（[ADR-0011](adr/0011-android-native-render-escalation.md)：这是 Android 当前唯一排期路线）
- [ ] 微信小游戏 Platform Adapter（**第一阶段默认 WebGL2，WebGPU 为实验开关**）
- [ ] 抖音小游戏 Platform Adapter（**先完成官方文档核验**）
- [ ] **渠道实现（按项目实际声明的 `targets` 逐个实现，不做未声明的渠道）**：
      - `wechat`（广告 / 登录 / 更新 / 合规 / 开放数据域 / 远程资源）
      - `none` / `adsense` / `poki` / `crazygames` / `gamedistribution` / `yandex` / 国内聚合 —— **选做，按需**
      - `admob-webview`（Ad Placement API + GMA SDK 注册 WebView）
      - 含按渠道生成构建变体（CrazyGames 压缩构建 + sitelock、AdSense 同 document、门户 SDK script 注入）
- [ ] WASM 可选模块（Rust，手写 C ABI）
- [ ] 平台资源加载与分包（从 `bundles/` 生成 `game.json`）
- [ ] 真机性能优化

验收：

- [ ] 同一项目构建并运行于 Web / Android / 微信小游戏
- [ ] 抖音小游戏兼容性验证（真机）
- [ ] WASM 模块有性能证据（TS vs WASM 实测对比）
- [ ] 真机清单（[wechat-minigame.md](platform/wechat-minigame.md) §12）全部通过
- [ ] **Android WebView 路径的 P95/P99 帧时间基线已实测**（作为将来是否重新评估原生路线的唯一依据）
- [ ] 项目声明的每个 `targets` 组合都能构建并跑通（**未声明的不做**）

### 不排期 — Android 原生渲染后端

**这不是路线图上的计划项，不占用任何里程碑。** 见 [ADR-0011](adr/0011-android-native-render-escalation.md)：

- 现状：Android 第一阶段（也是当前唯一排期路线）是 **WebView**，与 Web 端渲染与广告都同构。
- 只有触发条件**全部满足**时才**重新评估是否启动**，且需要单独做一次决策：WebView 路径实测帧时间不达标 + 已排除引擎侧与 WebView 配置因素 + 接受原生工具链维护成本。
- **现在唯一要做的动作不是"做"，而是"不写错"**：Renderer API 保持命令式、可序列化、无回调，资源用句柄，RenderGraph 是纯数据。这样将来真要走原生路线不用整体重写。
- **Skia 不作为引擎渲染后端**（ADR-0011 已论证否定）。

### P6 — 3D Runtime ⬜

实现：Mesh / Material / glTF / 透视相机 / 光照 / 阴影 / 骨骼动画 / 2D+3D 混合场景。

验收：可在武侠 Demo 中加入 3D 场景与 3D 人物。

> L2 特性（Compute 剔除 / GPU 蒙皮 / GPU 粒子）在 P6 引入，必须同时提供 CPU 降级路径。

### P7 — Studio 扩展 ⬜

实现：场景编辑 / 地图编辑 / 动画编辑 / 资源管理 / 材质编辑 / 剧情编辑 / 构建发布。

> **约束：每个 Studio 能力必须先有对应的 Project API 与 CLI 命令，再做 UI。**

---

## 当前阻塞项

| 项 | 说明 |
|---|---|
| 打包器选型 | 待 P1 spike 验证 Bun bundler 对小游戏产物的适配 |
| 抖音小游戏能力 | 待核验官方文档（[douyin-minigame.md](platform/douyin-minigame.md)）；**WebGPU 支持情况未知** |
| 微信 iOS 高性能+ 模式 | 需 MP 后台开通（影响 iOS 侧 WebGL2 覆盖率；iOS 无 WebGPU） |
| Android WebView WebGPU | 需真机实测可用率与最低版本 |
| 最低支持基线 | 各浏览器 / WebView 最低版本待实测确定 |
| 微信小游戏广告/服务限制 | 完整限制（次数、层级、尺寸、错误码表）待逐项核验（本地镜像已有原始文档，见 `docs/vendor/wechat-minigame/`） |
| naga GLSL ES 3.00 覆盖边界 | 需实际跑一遍引擎用到的着色器集合 |
| **AdSense H5 Games Ads 准入** | **申请制**，需已获批 AdSense 账号；不保证通过。Web 端自有站点变现的前置条件 |
| **各 Web 门户审核规范** | 逐渠道核验后写入 `docs/platform/`；门户会因广告位/加载体积/输入/SDK 调用不规范直接拒审 |
| **国内聚合 H5 SDK 资质** | U8SDK / Miracle / qttGame / Adgo 等均为第三方，资质、结算、合规需逐一审查 |
| Ad Placement API 细节 | 官方文档自身存在参数名不一致（`preloadAdBreaks` vs `preloadAds`）；完整 `type` 取值需复核 |

## 已完成

- [x] **P0 切片 A — Schema 基础层**（[ADR-0014](adr/0014-schema-foundation.md)）：`specs/` 8 份 Schema、手写 JSON Schema 子集校验器（不支持关键字即报错）、规范化 JSON 序列化器 + 手写严格解析器（重复 key / 行列号）、UID 注册表、Schema → TS 类型生成（`bun run gen:schema-types` / `check:schema-types`）
- [x] **P0 切片 B — Platform Services 接口层**：`packages/platform-services` 14 个类型文件，运行时导出仅常量表 + 2 个纯类型守卫；广告四态、Capability 如实表达缺失、无任何渠道名与实现

- [x] 需求文档 v0.1.0 审视（[review/2026-12-14-solution-review.md](review/2026-12-14-solution-review.md)）
- [x] 第二轮方案审视（[review/2026-12-15-solution-review-2.md](review/2026-12-15-solution-review-2.md)）
- [x] 架构文档体系（`docs/architecture/` 00–09）
- [x] ADR 0001–0013（0002 已被 0007 替代；0009 被 0012 修正；0011 于 2026-12-15 收紧；**0013 调整商业化实施节奏**）
- [x] 平台约束核验：微信小游戏（官方文档，含 WebGPU / 广告 / 更新 / 合规 / 官方引擎适配方案）、抖音小游戏（部分官方文档）、Web/Android（WebGPU 矩阵）、**Web 端广告能力（三类来源 + 逐渠道 API + 政策约束）**
- [x] **微信小游戏官方文档全量本地镜像**（1849 页 / 5.76 MB，抓官方 Markdown 端点；工具 `tools/fetch-wechat-docs.ts`；位置 `docs/vendor/wechat-minigame/`）
- [x] AGENTS.md
- [x] Monorepo 骨架（Bun workspace + Cargo workspace + TS strict 配置）
- [x] Rust WASM 工具链打通：
      - `packages/wasm/math`（Rust crate，手写 C ABI）
      - `packages/wasm/runtime`（浏览器 / 微信小游戏 / 字节 三种加载器）
      - TS 回退实现 + 一致性测试
      - 构建期剥离 `global` 导出（iOS 不支持）
      - 宿主机基准：WASM 在该场景**不占优**，已记录并决定不默认启用
- [x] **引擎核心垂直切片（Headless 可运行）**：
      - `packages/core`：统一错误模型、显式释放（DisposableStore）、时钟（System/Virtual）、脏标记、mat2d、调度器（固定/帧阶段、优先级、取消、帧预算）
      - `packages/platform`：平台接口（帧/时钟/生命周期/存储/文件/网络）+ Headless 实现（虚拟时钟、内存文件、Null 网络如实返回 `CAPABILITY_UNAVAILABLE`）
      - `packages/scene`：Scene / Entity / Component 注册表、组件 Schema 声明、生命周期钩子、Transform SoA + 脏标记级联、序列化往返
      - `packages/engine`：GameLoop（固定步进 + 帧间隔钳制 + 丢弃统计 + P95/P99）、SceneManager、Engine 状态机与生命周期
      - 示例 `examples/headless-basic`（`bun run example:headless`）
      - 测试：85 passed / 0 failed；`tsc --noEmit` 全绿
