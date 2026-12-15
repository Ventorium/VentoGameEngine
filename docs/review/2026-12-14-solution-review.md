# 原始方案审视报告

> 日期：2026-12-14 ｜ 审视对象：VentoGame 需求与核心技术架构 v0.1.0
> 结论：**整体方向正确，有 3 处需要调整、6 处需要补强、2 处需要明确。**

## 0. 总体判断

原始方案的分层、模块划分、AI Native 定位、P0–P7 垂直切片推进方式都是合理的，架构红线（§13）写得很到位，尤其是"不允许编辑器和 MCP 分别实现业务操作逻辑""不允许没有性能证据迁移 WASM"这几条，是很多同类项目后期崩盘的地方。

问题集中在三类：

1. **一处核心抽象选错了**（画布二分法）—— 已在 [ADR-0001](../adr/0001-rendertarget-as-core-abstraction.md) 修正。
2. **几处关键选型不够明确**，会导致后期返工（WebGL 版本、WASM 绑定方式、打包器）。
3. **几个重要能力缺失**，尤其是文本渲染和无 GPU 环境下的 AI 验证能力 —— 后者直接关系到"AI Native"这个核心定位能否成立。

---

## 1. 需要调整（3 项）

### 1.1 画布二分法 → RenderTarget 统一抽象 ✅ 已修正

**原方案问题**：把画布分成"上屏"和"离屏"两种，隐含"离屏 = OffscreenCanvas"的假设。

**为什么错**：

- 离屏绘制是**目的**，不是技术。WebGL 的离屏实现是 `Framebuffer + Texture`；Canvas 2D 的离屏实现才是临时 Canvas / OffscreenCanvas。
- OffscreenCanvas 的结果要进入 WebGL 管线，必须 `texImage2D` 上传或 `readPixels` 回读 —— GPU→CPU→GPU 往返，代价极高。
- 无法表达后处理链、阴影贴图、光照累积缓冲；没有格式 / MSAA / mipmap 控制。
- 小游戏平台 OffscreenCanvas 能力不一致。

**修正**：以 WebGL RenderTarget 为核心抽象，屏幕只是其中一个实现。OffscreenCanvas / 临时 Canvas 降级为**纹理上传源**。详见 [architecture/01-render-target.md](../architecture/01-render-target.md)。

**这一条是本次审视中价值最大的修正** —— 它同时解决了后处理、阴影、光照、3D 的扩展性问题，以及小游戏平台的兼容性问题。

### 1.2 "WebGL" 应明确为 WebGL2 ✅ 已修正

**原方案问题**：只写"WebGL"，未明确版本。

**为什么重要**：环境系统需要 UBO 一次性更新全局参数；阴影需要深度纹理；后处理可能需要 MRT。这些在 WebGL1 都要走扩展，且扩展可用性在小游戏与老 WebView 上不可控。维护双管线会直接违反"不允许为了功能数量牺牲模块边界"。

**修正**：WebGL2 为唯一基线，不做 WebGL1 降级。详见 [ADR-0002](../adr/0002-webgl2-only-baseline.md)。

**代价**：老旧设备无法运行；微信小游戏 iOS 普通高性能模式需 iOS 15+，iOS 14 及以下要靠开通高性能+ 模式覆盖。

> ⚠️ **2026-12-15 更新**：本条结论已被 [ADR-0007](../adr/0007-unified-renderer-multi-backend.md) 替代。微信小游戏已正式提供 WebGPU，Web 端 WebGPU 也已是可用基线，因此渲染基线从"WebGL2 唯一"改为"统一 Renderer API + 多后端（WebGPU 优先 / WebGL2 降级）+ Feature Level"。**"不做 WebGL1 降级"仍然有效**，WebGL2 仍是 L0 的参考实现与保底后端。详见 [第二轮审视](2026-12-15-solution-review-2.md)。

### 1.3 WASM 绑定方式必须避开 wasm-bindgen ✅ 已修正

**原方案问题**：只说"WASM 开发语言：Rust 或 C/C++，先进行实际兼容性验证"，未指定绑定方式。

**关键约束**（微信小游戏官方文档 + 社区确认）：

- `WXWebAssembly.instantiate(path, imports)` **第一个参数只接受包内路径字符串**，不支持 `compile` / `validate`。
- **iOS 不支持 `Global` export**。

wasm-bindgen 的胶水默认走 `instantiate(bytes)` / `instantiateStreaming`，需要改写；且胶水有体积开销（主包 4MB 是硬指标）、会触碰 `WebAssembly` 全局对象、鼓励细粒度跨边界调用。

**修正**：Rust + **手写 C ABI** + 批量缓冲区，不使用 wasm-bindgen / wasm-pack；禁止导出 Global；产物同时出 `.wasm` 与 `.wasm.br`。详见 [ADR-0003](../adr/0003-rust-wasm-handwritten-c-abi.md)。

---

## 2. 需要补强（6 项）

### 2.1 文本渲染模块缺失 ⚠️ 重要

**问题**：原方案有 UI 系统，但没有文本渲染模块。

**为什么是硬缺口**：小游戏**没有 DOM**，无法用 HTML/CSS 渲染文字。武侠 RPG 的对话、任务、物品名、战斗飘字全是文本。必须自建：

- 字体加载与子集化（包体敏感，主包 4MB）
- Glyph atlas（Canvas 2D 光栅化 → 上传为纹理，属于纹理上传源）
- 排版（换行、测量、富文本、描边、阴影）
- 中文字形覆盖率检查（缺字会显示为豆腐块）
- 打字机效果（对话演出）

**补强**：新增 `packages/text/`，并在 Agent API 增加 `text.inspect`。

### 2.2 无 GPU 环境下 AI 无法验证游戏 ⚠️ 重要

**问题**：原方案要求"AI 能够运行游戏并获取截图"，但截图依赖 GPU 与显示环境。AI Agent 常跑在容器 / CI 里，没有 GPU。

**为什么影响核心定位**：回合制 RPG 的核心逻辑（战斗状态机、技能效果、任务推进、对话分支、掉落计算）**完全不依赖渲染**。如果验证这些必须先跑通渲染，AI 的反馈循环会非常慢且不稳定 —— "AI Native" 就成了一句空话。

**补强**：Headless 逻辑模拟模式（Null 渲染后端 + 虚拟时钟 + 内存文件系统 + 可脚本化输入）。详见 [ADR-0006](../adr/0006-headless-logic-simulation.md)。

### 2.3 Schema 与 TS 类型的双份维护风险

**问题**：原方案同时要求 JSON Schema 和 TypeScript Types，但没说谁是事实来源。手写两份必然漂移。

**为什么危险**：AI 依赖 Schema 生成代码，Schema 与实际类型不一致会直接产出错误代码。

**补强**：JSON Schema 为唯一事实来源，TS 类型由 Schema 生成；校验只在工具链执行，Runtime 不带校验器（省体积、省启动时间）。详见 [ADR-0005](../adr/0005-json-schema-single-source.md)。

### 2.4 组件存储模型未考虑 WASM 批量访问

**问题**：原方案用 `entity.addComponent(Transform)` 这种面向对象 API，但没说数据怎么存。

**为什么有隐患**：如果组件数据散落在 JS 对象里，WASM 批量处理（批量碰撞、批量寻路）需要先把数据从对象树抽出来，序列化开销会吃掉 WASM 的收益。

**补强**：对外面向对象 API，对内热点组件（Transform / Collider / 粒子）用 SoA（TypedArray）存储，便于直接把连续内存交给 WASM。详见 [architecture/05 §4](../architecture/05-entity-component.md)。

### 2.5 事务与回滚的实现方式未明确

**问题**：原方案要求 MCP 工具"支持必要的事务和回滚"，但没说怎么实现。

**补强**：写时复制 + 原子替换（临时文件 + rename）+ 操作日志（记录 before/after + operationId）。校验失败不产生任何磁盘写入。详见 [architecture/06 §2.1](../architecture/06-agent-api.md)。

### 2.6 Asset 运行时格式未定义

**问题**：原方案有 `asset-compiler`，但没说产物格式。

**为什么有隐患**：运行时直接解析散落的 PNG/glTF 原始文件，加载慢、无法做依赖分析、无法做体积优化。

**补强**：`asset-compiler` 产出 `manifest.json`（清单 + 依赖 + 类型 + 尺寸 + 哈希）+ 按分包组织的资源包；运行时只读 manifest 与资源包。

---

## 3. 需要明确（2 项）

### 3.1 打包器选型未定

原方案写"Bun + TypeScript + 适合多平台输出的 Bundler"，这个"适合多平台输出的 Bundler"是空白。

**风险**：小游戏是 CommonJS `require` 语义为主，ESM 静态导入会在模块体执行前求值（易踩坑）；worker 目录只打包 `.js`；`.wasm` 必须保持独立文件不能内联。Bun bundler 对这些的适配性**未验证**。

**处理**：Bun 负责 workspace / 脚本 / 测试 / dev server；多平台产物统一由 `tools/game-builder` 生成，打包器作为可替换实现封装在内部。P1 阶段先做 spike 验证 Bun bundler 产出能否在小游戏跑通。详见 [ADR-0004](../adr/0004-bun-toolchain.md)。

### 3.2 抖音小游戏能力完全未核验

原方案要求"尽可能支持抖音小游戏"，但平台能力资料只有二手来源。

**处理**：`docs/platform/douyin-minigame.md` 标记为**待核验**，P5 阶段动手前逐条复核（包体限制、分包键名、WebGL2、WASM 实例化方式、音频、文件系统）。

---

## 4. 方案中做得好的地方（保持）

| 项 | 为什么好 |
|---|---|
| 架构红线 §13 | 十条约束几乎都是同类项目的真实坑点，尤其"不允许编辑器和 MCP 分别实现业务逻辑""不允许没有性能证据迁移 WASM" |
| P0–P7 垂直切片 | 不追求一次做完，验收标准明确。P0 不碰渲染这一点尤其正确 |
| 资源生命周期状态机 | `Unloaded → ... → Released` 八态 + 下载/解码/GPU 上传分开统计，是内存可控的前提 |
| 四种机制组合 | 引用计数 + Scope + LRU + Memory Budget 的组合是成熟做法 |
| Scheduler / Dirty System | 明确列出各功能的更新方式（渲染按刷新率、逻辑固定步进、UI 布局 dirty、寻路请求触发），避免全量 60Hz |
| 估算值与实测值区分 | "不能假设所有平台都能提供准确的 GPU 和进程内存数据" —— 这条很少有人写，但很关键 |
| Agent 工作规范 §14 | 每个模块的交付清单（实现内容/目录/API/依赖/测试/性能/已知问题/下一步）非常实用 |
| 不引入现有引擎 | 定位清晰。参考算法但明确依赖与许可证 |

---

## 5. 风险清单（按优先级）

| 优先级 | 风险 | 缓解 |
|---|---|---|
| **高** | 微信小游戏 iOS 14 及以下无 WebGL2（普通高性能模式需 iOS 15+） | 优先申请开通高性能+ 模式；发布前看机型分布 |
| **高** | Bun bundler 产出不适配小游戏 | P1 阶段 spike；game-builder 封装打包器，可替换 |
| **高** | Rust WASM 产物在小游戏真机未验证 | P5 阶段真机验证清单（见 wechat-minigame.md §10） |
| **中** | 抖音小游戏能力未知 | P5 前完成官方文档核验 |
| **中** | 主包 4MB 预算被运行时基础包体吃掉 | 每个模块评估体积；WASM 不随启动加载；Schema 校验器不进 Runtime |
| **中** | iOS 高性能+ 模式下 `texImage2D` RGB 花屏 | 统一用 RGBA，写入 Texture 上传层 |
| **中** | 文本渲染自建工作量大 | P4（RPG Demo）之前必须完成；P1 就要留出 UI 文本通路 |
| **低** | 抖音缺失 `canvasGetImageData` | 截图优先 `toDataURL` / `readPixels` |

---

## 6. 结论

**原始方案不需要推翻，但需要在动手前完成 3 处调整和 6 处补强。**

最关键的三件事：

1. **RenderTarget 统一抽象**（已修正）—— 决定渲染架构的长期扩展性。
2. **Headless 逻辑模拟**（已补强）—— 决定"AI Native"能否在无 GPU 环境成立。
3. **文本渲染模块**（已补强）—— 决定 RPG Demo 能否做出对话与界面。

其余补强属于"不做会后悔、做了成本不高"的类型。

**建议下一步**：按 [roadmap.md](../roadmap.md) 的 P0 推进 —— Monorepo + AGENTS.md + Project Schema + Core + Platform 抽象 + CLI + MCP + Validator。P0 完全不碰渲染，纯 Node/Bun 可跑通并测试，风险最低，且能立刻验证"AI 能否创建项目、读取项目、检查结构和 Schema"这个核心验收。
