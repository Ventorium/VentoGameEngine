# 第二轮方案审视 — 渲染后端 / 平台服务 / 项目结构 / Android 路线

> 日期：2026-12-15 ｜ 状态：已生效
> 输入：用户提出的四条修订意见 + 本轮平台事实核验
> 相关：[2026-12-14-solution-review.md](2026-12-14-solution-review.md)（第一轮）、ADR 0007–0011

## 1. 输入意见与结论总览

| # | 意见 | 结论 | 落地 |
|---|---|---|---|
| 1 | Android 若 WebView 性能不足，可否用 Skia 之类实现引擎渲染 | **不采用 Skia 作为渲染后端**；给出替代升级路径（原生 wgpu） | [ADR-0011](../adr/0011-android-native-render-escalation.md) |
| 2 | 平台能力分通用 + 专属；尽早考虑广告、登录、第三方登录、健康游戏声明、更新与增量升级、资源按需加载 | **完全采纳**，并识别出这是原始需求的**结构性遗漏** | [ADR-0009](../adr/0009-platform-services-layer.md)、[08](../architecture/08-platform-services.md) |
| 3 | 编辑器与 CLI 用相同底层 API，编辑器只是封装，UI 优先级放后 | **完全采纳**，并强化为红线 | [06](../architecture/06-agent-api.md)、AGENTS.md 红线 3 |
| 4 | 统一项目结构约定，部分借鉴 Godot 的代码描述能力 | **完全采纳** | [ADR-0010](../adr/0010-project-structure-convention.md)、[09](../architecture/09-project-structure.md) |
| 5 | 图形层统一接口抽象：Web 优先 WebGPU 次 WebGL2；Android 优先 Vulkan 次 GLES3；小游戏 WebGPU 优先 WebGL2 降级；WGSL + GLSL ES；统一 Renderer API；Runtime Capability Detection；Feature Level + Graceful Degradation | **采纳，但做两处修正**（见 §3） | [ADR-0007](../adr/0007-unified-renderer-multi-backend.md)、[ADR-0008](../adr/0008-wgsl-single-source.md)、[07](../architecture/07-graphics-abstraction.md) |

## 2. 本轮新核验的关键事实

| 事实 | 影响 |
|---|---|
| **微信小游戏已正式提供 WebGPU**（`wx.getGPU()`）：微信 ≥ 8.0.79 / 基础库 ≥ 3.17.3 / Android ≥ 10.0，**仅 Android** | 直接推翻 ADR-0002 的"WebGL2 唯一基线" |
| 微信 WebGPU **仅支持 WGSL**（不支持 SPIR-V / GLSL） | 决定了着色器单一来源必须是 WGSL，而不是 GLSL |
| 微信 WebGPU **不支持 MRT**、不支持异步管线编译 / `importExternalTexture` / `timestampWrites` / `popErrorScope`；`requiredFeatures` 无效；单 device；同一 Canvas 不能共存 webgpu 与 webgl 上下文 | **不能按后端名推断能力**，Feature Level 必须由 Capability 推导 |
| 微信小游戏 `WXWebAssembly` 只支持 `instantiate(path)` | **wgpu-in-WASM 方案在小游戏的 WebGL2 路径上不可行**（依赖 wasm-bindgen）；渲染后端必须直接构建在平台 JS 图形 API 上 |
| 微信小游戏广告：激励视频为全局单例、插屏启动期 `show()` 被拦截（errCode 1004）、广告期间 JS 逻辑与渲染暂停 | 主循环需要"外部挂起"状态；广告点位必须数据化 |
| 微信小游戏更新：`wx.getUpdateManager()` 存在；后台发布最差 24h 下发；冷启动异步下载 + 旧包先跑；真机无法调试更新；**无代码热更** | 迭代节奏按版本审核规划；资源增量靠远程包 |
| 微信小游戏合规：平台统一实现实名与防沉迷，**开发者无需接入**；判定权威在平台 | **禁止客户端自行判定**；引擎只做展示与透传 |
| 微信关系链数据必须在开放数据域，且开放数据域目录不可设为分包 | 社交能力要单独规划 |
| 抖音小游戏：包内文件须 `tt.mount_ttpkg_file` 挂载；用户目录 `ttfile://user`；`tt.createRewardedVideoAd` 全局单例、再得广告仅安卓且文案 ≤ 7 字 / 次数 1–4；广告期间 JS 暂停；iOS 触发 `onShow`/`onHide` 而安卓不触发；激励视频仅竖屏，横屏游戏会先切竖屏；`tt.getUserProfile` 只能在 tap 回调中调用 | 抖音 Adapter 必须独立实现；广告挂起与朝向变化必须处理 |
| Web WebGPU 矩阵：Chrome/Edge 113+、Chrome Android 121+（Android 12+）、Android WebView 121+（需实测）、Safari 26、Firefox 141+（Win）/ 145+（macOS）；**Firefox Android 不支持**；Linux 覆盖不全；Compatibility Mode 自 2026-02 起在 Chrome Android 提供 | 移动端与 Linux 必须有 WebGL2 兜底；L0 必须能在 WebGL2 完整运行 |
| Skia：系统 libskia 不导出符号、不在 NDK 里，必须自编；裁剪后仍 2–7MB（二手资料）；官方 Vulkan 文档自述"许多 Vulkan 驱动有 Skia 触发且无 workaround 的 bug" | 否定 Skia 作为渲染后端 |

## 3. 对意见的修正与补充

### 3.1 修正一：Feature Level 不能按后端名映射

意见写"WebGPU 优先，WebGL2 降级 + Feature Level"，隐含"WebGPU = 高等级"。但**微信小游戏 WebGPU 不支持 MRT、不支持异步管线编译、不支持 Timestamp Query**。所以：

- **Feature Level 必须由 Capability 集合推导，不由后端名推导。**
- 同一后端在不同宿主上能力不同，这是现实，不是异常。
- 降级必须发生在 **RenderGraph 层**（同一 Pass 契约两个实现），不允许在渲染器里写分支。

### 3.2 修正二：Android "Vulkan 优先 / GLES3 降级"在第一阶段不成立

意见写"Android 优先 Vulkan，其次 GLES3"。但 Android 第一阶段是 **WebView 容器**，WebView 里拿不到 Vulkan，只有 WebGPU / WebGL2。真正能"直接用 Vulkan"必须走出 WebView（原生后端）。

因此修正为：

- **第一阶段：Android WebView + WebGPU（优先）/ WebGL2（降级），与 Web 端完全同构，零额外成本。**（WebView 121+ 支持 WebGPU，需真机实测）
- **升级路径（条件触发，非计划内必做）：** JS 侧逻辑 + RenderGraph → 批量字节流 → Native **wgpu**（Vulkan 优先 → GLES 3.x 降级）。
- **为了保住这条路径，现在就必须满足的约束：Renderer API 命令式、可序列化、无回调、资源用句柄。** 这不增加当前工作量，但先写成回调式渲染器，升级时就得整体重写。
- 触发条件写死：必须有实测帧时间数据 + 已排除引擎侧与 WebView 配置因素 + 接受原生工具链成本。

### 3.3 补充一：着色器语言方向被平台倒逼

意见写"WGSL + GLSL ES"。核验后发现：**微信小游戏 WebGPU 只支持 WGSL**。所以方向必须是 **WGSL 为唯一事实来源，GLSL ES 3.00 由构建期转译生成**，而不是反过来。

同时否掉了"运行时用 naga WASM 转译"：小游戏 WASM 只支持 `instantiate(path)`、不支持 `compile`/`validate`，且 naga 依赖 wasm-bindgen 生态（与 ADR-0003 冲突），还会增加运行时体积与启动时间。**构建期转译是唯一合理方案。**

### 3.4 补充二：平台服务是原始需求的结构性遗漏

原始需求文档 §6.2 的 Platform Adapter 只覆盖运行时基础设施，完全没有广告、账号、支付、更新、合规、远程资源、社交、埋点。这是**上线必需项**，不是增强项：

- 广告点位是玩法结构的一部分（后补会打崩留存）。
- 更新策略决定资源包与分包设计。
- 账号体系决定存档结构。
- 合规判定错了就是违规。

因此新增 `packages/platform-services/`，**P0 就要建骨架**（接口 + headless 实现 + Capability 声明），各平台实现在 P2/P5 补齐。

三条硬规则：

1. **合规判定不在客户端**（实名 / 防沉迷 / 适龄 / 可付费由平台或服务端权威判定）。
2. **广告点位必须数据化声明**（`services/ads.json`），业务禁止随手 `show()`。
3. **不得伪造平台不具备的能力**（Web 没有平台广告，Capability 就是 `false`）。

### 3.5 补充三：编辑器后置是可验证的硬约束

"编辑器只是接口的封装"如果只写成原则，会被慢慢违反。因此强化为可检查的约束：

- **Studio 的每个功能都必须对应一条 CLI 命令或一个 Project API 调用。**
- 出现"只能在 Studio 里做"的能力，说明 Project API 有缺口，**先补 API 再做 UI**。
- CLI 必须能独立完成全部开发工作（创建 → 修改 → 校验 → 运行 → 截图 → 测试 → 构建）。
- Studio 从 P2 挪到"后置"，P7 的扩展能力同样遵循这条约束。

### 3.6 补充四：项目结构约定需要 UID 双轨

借鉴 Godot 时，最有价值的一条不是文本格式（我们本来就用 JSON），而是**资源 UID**：

- AI 批量调整路径是高频操作，纯 path 引用下这是高风险重构。
- **UID（权威）+ path（可读）双轨**把"高风险重构"降级成"可回滚的文本改动"。
- 配合**规范化 JSON**（稳定 key 顺序 / 缩进 / 数字格式），AI 反复改写同一文件不会产生无意义 diff，操作回滚可审查。

另一条是 `@export` 的等价物：`defineComponent({ schema })` 作为**唯一事实来源**，JSON Schema、TS 类型、Inspector、MCP `component.get_schema`、存档序列化全部由它派生。**不允许另写一份类型定义**（这是 ADR-0005 在组件层的落地）。

## 4. 相比第一轮的变化

| 项 | 第一轮（2026-12-14） | 第二轮（2026-12-15） |
|---|---|---|
| 渲染基线 | WebGL2 唯一，不做 WebGL1 降级（ADR-0002） | **统一 Renderer API + 多后端**（WebGPU 优先 / WebGL2 降级 / Null）；L0 为底线；不做 WebGL1 降级（ADR-0007） |
| 着色器 | GLSL ES 3.00 | **WGSL 单一来源 + 构建期转译 GLSL ES 3.00**；禁止运行时转译（ADR-0008） |
| 平台层 | 只有 Platform Adapter（运行时基础设施） | **Adapter + Platform Services（8 类服务）+ Platform Extensions**（ADR-0009） |
| 项目结构 | 未定义 | **强制目录约定 + UID/path 双轨 + 规范化 JSON + `defineComponent({ schema })`**（ADR-0010） |
| Android | WebView（未定义升级路径） | WebView + WebGPU 优先；**条件触发的原生 wgpu 升级路径**；**否定 Skia**（ADR-0011） |
| 编辑器 | 与 MCP 共用 Project API | 同上 + **CLI 优先、Studio 后置、"每个 UI 功能必须有对应 API/CLI"** |
| 红线数量 | 10 条 | **16 条** |

## 5. 本轮识别的风险

| 风险 | 等级 | 缓解 |
|---|---|---|
| 双后端工作量与一致性 | 高 | P1 先做 WebGL2 + Renderer API，再做 WebGPU；golden image 一致性测试进 CI |
| WebGL2 沦为"只在降级时跑"的二等公民 | 高 | 所有 L0 内容在两个后端都必须有 golden image 测试，CI 同等验证 |
| 微信 WebGPU 早期不稳定 | 中 | 第一阶段微信默认 WebGL2，WebGPU 作为实验开关；保留"强制 WebGL2"一键回退 |
| 平台服务层变成大杂烩 | 中 | 服务只做平台能力封装，不做业务语义；发现业务逻辑立即下沉 |
| 远程资源包版本错配 | 中 | manifest 带引擎版本 + 资源版本 + 校验和；不匹配拒绝加载并回退本地 |
| 过早投入 Android 原生后端 | 中 | 触发条件写死，必须先有实测数据 |
| 客户端合规判定被误实现 | 高 | AGENTS.md 红线 13；code review 检查 |
| 项目结构约定过死 | 低 | 允许 `extensions` 目录但必须登记用途 |

## 6. 仍然待核验 / 待实测

- 抖音小游戏：WebGPU 支持情况、包体限制、分包字段名、WASM 方式、音频双轨、更新机制、社交能力。
- 微信小游戏：广告完整限制（每日次数、层级、尺寸、错误码表）；WebGPU 在 iOS 的时间表。
- Android WebView WebGPU 的真机可用率与最低版本。
- naga 对 GLSL ES 3.00 的覆盖边界。
- 双后端 golden image 一致性（色彩空间、深度精度、MSAA resolve、Blend 精度）。
- Skia 裁剪后的实际体积（仅在考虑用于文字光栅化时）。
- 运行时基础包体增量（双后端 + 双 shader 变体）。
