# ADR-0006 — 提供 Headless 逻辑模拟模式（无渲染、无 GPU）

> 状态：已生效 ｜ 日期：2026-12-14
> 影响文档：[architecture/06-agent-api.md](../architecture/06-agent-api.md)、[roadmap.md](../roadmap.md)

## 背景

需求 §7.2 要求 `game.run` / `game.screenshot` / `game.step` / `game.inspect_entity` 等工具，并要求"AI 能够运行游戏并获取截图"。

但截图依赖 GPU 与显示环境。AI Agent 的运行环境（CI、容器、无头服务器）通常没有 GPU；即使有，WebGL 上下文在无头环境里也常常不可用。

同时，回合制 RPG 的大部分逻辑 —— 战斗状态机、技能效果、任务推进、对话分支、掉落计算 —— **完全不依赖渲染**。如果验证这些逻辑必须先跑通渲染，AI 的反馈循环会非常慢且不稳定。

## 决策

**运行时提供 Headless 逻辑模拟模式：同一套 Runtime Core + RPG Framework，用 Null 渲染后端运行。**

- Graphics Device 提供 `NullGraphicsDevice` 实现：不创建任何 GL 上下文，渲染调用全部 no-op，但**保留 RenderGraph 的 Pass 遍历与资源统计**，以便验证管线结构。
- Platform Adapter 提供 `HeadlessPlatform`：虚拟时钟（可手动推进）、内存文件系统、虚拟输入（可脚本化注入）。
- `game.run` 支持 `mode: "headless" | "render"`，默认在无 GPU 环境自动选择 headless。
- Headless 模式下仍可用的能力：`game.step`（推进 N 个固定步长）、`game.inspect_entity`、`game.get_errors`、`game.get_performance`（逻辑侧耗时）、状态快照与断言。
- Headless 模式下不可用的能力：`game.screenshot`（返回明确错误 `CAPABILITY_UNAVAILABLE`，而非空图）。

## 理由

- 让 AI 能在 CI / 容器里验证游戏逻辑，这是 AI Native 的关键补强。原始方案把"运行游戏"与"截图"绑定，实际上把 AI 挡在了无 GPU 环境之外。
- 回合制 RPG 的核心验收（探索→对话→战斗→奖励→存档闭环）可以在 headless 下跑完整回归。
- 强制逻辑与渲染解耦，顺带验证了"Runtime Core 不依赖渲染实现"这条架构约束。
- 同一套代码路径，headless 与真机渲染只有后端不同，测试结果有参考价值。

## 后果

### 正面

- AI 反馈循环从"需要 GPU + 截图比对"缩短为"毫秒级逻辑断言"。
- 可以在 CI 中跑完整游戏流程回归测试。
- 架构解耦被持续验证。

### 负面 / 代价

- 需要额外实现 Null 后端（工作量不大，但必须保持与真实后端接口一致）。
- Headless 通过不代表渲染正确 —— 渲染相关问题仍需截图验证。
- 虚拟时钟与真实时钟的差异可能掩盖时序 bug（需要固定步进来缓解）。

### 约束

- 禁止在 Runtime Core 中出现"如果 headless 则跳过某段逻辑"的业务分支。Headless 只替换后端，不改变逻辑。
- Headless 模式不得静默降级：缺失能力必须返回明确错误码。

## 待验证项

- 固定步进在虚拟时钟下的确定性（同种子同输入应产生同结果）。
- Headless 性能数据与真机逻辑耗时的相关性。
