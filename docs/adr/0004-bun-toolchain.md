# ADR-0004 — Bun 作为包管理、脚本与测试工具

> 状态：已生效 ｜ 日期：2026-12-14
> 影响文档：[architecture/00-overview.md](../architecture/00-overview.md)

## 背景

需求指定"构建工具：Bun + TypeScript + 适合多平台输出的 Bundler"。需要明确 Bun 的职责边界，以及最终产物由谁生成。

目标平台对打包产物有不同要求：

- **Web**：ESM 优先，需要 code splitting。
- **微信小游戏**：CommonJS `require` 语义为主，`game.js` 为入口；ESM 静态导入会在模块体执行前求值，容易踩坑；worker 目录只打包 `.js`；主包 ≤ 4MB。
- **抖音小游戏**：类似微信，但配置与 API 不同。

## 决策

**Bun 负责：workspace 管理、依赖安装、脚本执行、单元测试、开发服务器。**

**最终多平台产物由 `tools/game-builder` 统一生成**，它负责：

- 按平台生成入口（`game.js` / `index.html`）。
- 按平台生成配置（`game.json` / `project.config.json` / `project.tt.json`）。
- 控制模块格式（小游戏 CommonJS，Web ESM）。
- 分包切分与 WASM 文件放置（小游戏 `.wasm` 必须放 worker 目录外）。
- 体积预算检查（主包 ≤ 4MB 等平台硬指标）。

**打包器选型：暂不锁定。** `game-builder` 内部封装打包器，P1 阶段验证 Bun bundler 是否满足小游戏产物要求；若不满足，替换为 esbuild / Rollup 组合，不影响上层。

## 理由

- Bun 单一工具覆盖 install + test + dev server，开发体验好、速度快。
- 把"产物生成"收拢到一个工具，避免平台约束散落在各包。
- 打包器是可替换的实现细节，不应成为架构耦合点。

## 后果

### 正面

- 开发与测试链路统一、启动快。
- 平台差异集中在 `game-builder`，符合"游戏逻辑与平台能力分离"。

### 负面 / 代价

- **Bun bundler 对小游戏产物（CommonJS、无 ESM 静态导入保证、worker 目录限制）的适配性未验证**，存在返工风险。
- Bun 版本升级可能带来行为变化，需要锁定版本。
- 团队需要 Bun 环境。

### 约束

- 禁止在业务包中直接调用打包器 API，统一走 `game-builder`。
- 禁止依赖 Bun 专有运行时 API（如 `Bun.file`）出现在 Runtime 代码中 —— Runtime 必须能在小游戏 JS 引擎里跑。Bun API 只允许出现在 `tools/` 与测试中。

## 待验证项

- Bun bundler 产出能否在微信小游戏开发者工具与真机正常运行（P1 阶段 spike）。
- Bun bundler 的 tree-shaking 效果（影响主包 4MB 预算）。
- WASM 文件在 Bun 打包流程中的处理方式（需保持为独立文件，不内联）。
