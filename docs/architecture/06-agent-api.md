# 06 — Agent 开发接口

> 状态：已生效 ｜ 更新日期：2026-12-15
> 对应决策：[ADR-0005](../adr/0005-json-schema-single-source.md)、[ADR-0006](../adr/0006-headless-logic-simulation.md)、[ADR-0009](../adr/0009-platform-services-layer.md)、[ADR-0010](../adr/0010-project-structure-convention.md)

## 1. 强制架构原则

**编辑器和 MCP/CLI 不允许分别实现一套场景操作逻辑。**

```text
        ┌──────────┐   ┌──────────┐   ┌──────────┐
        │   CLI    │   │   MCP    │   │  Studio  │
        │ (主工作面)│   │          │   │ (UI 封装)│
        └────┬─────┘   └────┬─────┘   └────┬─────┘
             └──────────────┼──────────────┘
                            ▼
                   ┌──────────────────┐
                   │   Project API    │  ← 唯一修改通道
                   └────────┬─────────┘
                            ▼
              ┌───────────────────────────┐
              │ Schema 校验 → 依赖分析     │
              │ → 操作日志 → 原子写入      │
              └───────────────────────────┘
```

三者共用 `packages/agent-sdk` 暴露的 Project API。任何绕过它直接改文件的实现都违反 AGENTS.md 红线第 3 条。

**优先级顺序（明确）：**

1. **Project API**（唯一事实来源，先做）
2. **CLI**（Agent 的主要工作面，必须能独立完成全部开发工作：创建、修改、校验、运行、截图、测试、构建）
3. **MCP Server**（把同一套能力暴露给 MCP 客户端）
4. **Studio**（最后做，且只是 Project API + Debug API 的 UI 封装）

**Studio 的每个操作都必须能对应到一条 CLI 命令或一个 Project API 调用。** 如果某个能力只能在 Studio 里做，说明 Project API 有缺口，必须先补 API。

## 2. Project API

```ts
export interface ProjectApi {
  // 项目
  init(options: InitOptions): Promise<OperationResult>;      // 生成强制目录结构（ADR-0010）
  inspect(): Promise<ProjectSummary>;
  getSchema(kind: SchemaKind, name?: string): Promise<JsonSchema>;
  validate(): Promise<ValidationResult>;
  format(): Promise<OperationResult>;                        // 规范化 JSON
  fixRefs(): Promise<OperationResult>;                       // 修复 UID/path 不一致
  diff(): Promise<ProjectDiff>;
  rollback(operationId: string): Promise<OperationResult>;

  // 场景
  createScene(spec: SceneSpec): Promise<OperationResult>;
  inspectScene(id: string): Promise<SceneDetail>;
  updateScene(id: string, patch: JsonPatch): Promise<OperationResult>;
  addEntity(sceneId: string, entity: EntitySpec): Promise<OperationResult>;
  removeEntity(sceneId: string, entityId: string): Promise<OperationResult>;

  // 组件
  listComponents(): Promise<ComponentInfo[]>;
  addComponent(sceneId: string, entityId: string, type: string, props: unknown): Promise<OperationResult>;
  updateComponent(sceneId: string, entityId: string, type: string, patch: JsonPatch): Promise<OperationResult>;
  removeComponent(sceneId: string, entityId: string, type: string): Promise<OperationResult>;

  // 资源
  searchAssets(query: AssetQuery): Promise<AssetInfo[]>;
  inspectAsset(id: string): Promise<AssetDetail>;
  importAsset(source: string, options?: ImportOptions): Promise<OperationResult>;
  moveAsset(id: string, newPath: string): Promise<OperationResult>;   // 自动修复引用
  validateAssets(): Promise<ValidationResult>;
  planPreload(sceneId: string): Promise<PreloadPlan>;
  listBundles(): Promise<BundleInfo[]>;
  planRemotePacks(): Promise<RemotePackPlan>;

  // 环境
  inspectEnvironment(sceneId: string): Promise<EnvironmentState>;
  configureEnvironment(sceneId: string, config: EnvironmentConfig): Promise<OperationResult>;
  setTime(sceneId: string, time: string): Promise<OperationResult>;
  setWeather(sceneId: string, weather: WeatherConfig): Promise<OperationResult>;

  // 平台服务（ADR-0009）
  inspectServices(): Promise<ServiceDeclaration>;           // 项目声明依赖的服务与点位
  inspectPlatformCapabilities(platform: PlatformType): Promise<PlatformCapabilities>;
  validateServices(platform: PlatformType): Promise<ValidationResult>;  // 该平台是否满足声明

  // 构建
  validateBuild(platform: PlatformType): Promise<ValidationResult>;
  exportBuild(platform: PlatformType, options?: BuildOptions): Promise<BuildResult>;

  // 事务
  beginTransaction(): Transaction;
}
```

### 2.1 事务与回滚

需求要求"支持必要的事务和回滚"。实现方式：

- **写时复制 + 原子替换**：修改先在内存中的项目副本上进行，全部校验通过后一次性写盘（临时文件 + rename）。
- 每个 `OperationResult` 记录：`before`（修改前状态摘要）、`after`（修改后状态摘要）、`operationId`。
- `OperationLog` 追加写入，支持按 `operationId` 回滚。
- 校验失败时**不产生任何磁盘写入**。

#### 2.1.1 落地细节（P0 切片 C1，`packages/agent-sdk/src/project/`）

- **多文件提交**：先把每个待写文件写成同目录临时文件 `<path>.vento-tmp-<operationId>`，再依次 `rename`，
  最后执行删除；任一步失败即整体撤销（恢复 before 原文 / 删除新建文件 / 清理临时文件 / 删除本次新建的空目录）。
  残留风险：进程在 rename 序列中途崩溃会留下部分替换的中间态（POSIX 无跨文件原子事务）；
  提交顺序固定为「快照 → 数据文件 → 日志索引 → 裁剪删除」以便事后恢复，本切片不实现崩溃重放。
- **操作日志落盘形态**（全部在 `.vento/` 下，经 `canonicalStringify` 写出）：
  - `.vento/oplog.json`：索引 `{ version, entries: [{ operationId, seq, kind, createdAt, changedFiles,
    before, after, snapshot, snapshotBytes, rollbackOf? }] }`；
  - `.vento/oplog/<operationId>.json`：快照，改动文件的 **before / after 原文** + 本次新建的目录，
    `rollback` 据此逐字节恢复（不重新序列化、不重新校验）。
- **版本管理**：`.vento/uids.json` 纳入版本管理；**操作日志不纳入**（含完整前后原文、体积大、每次操作都变、
  属机器本地状态，纳入会污染 diff）。`init` 因此生成 `.vento/.gitignore`（`oplog.json` / `oplog/`）。
- **裁剪策略**：默认最多 32 条操作、快照总量 8 MiB（`Project.open({ operationLogLimits })` 可调），
  超出时丢弃**最旧**的操作（索引条目与快照文件一并删除），永远保留最新一条；
  被裁剪的 `operationId` 调用 `rollback` 返回 `VALIDATION_FAILED` 并给出提示，不静默失败。
- **无变化的操作**（例如对已规范化项目执行 `format`）不写任何字节，返回 `ok: true` 且 `operationId === ''`。
- **错误结构**：`{ code, path, pointer, message, hint? }` —— `path` 是项目内相对 POSIX 文件路径、
  `pointer` 是 RFC 6901 JSON Pointer，二者**同时存在**（不适用时为空串），且**不含宿主绝对路径**。
- **JSON 解析失败**（语法错误 / 重复 key / 数值越界）统一映射为 `SCHEMA_VIOLATION`，
  message 带 `行:列`，`pointer` 指向出错位置。

#### 2.1.2 场景 / 实体 / 组件操作的落地细节（P0 切片 D1，`packages/agent-sdk/src/scene-ops/`）

> 本节只记录**已落地的实现事实**，不改变任何 ADR 决策。

- **形态**：函数式 API（`createScene(project, spec, options)` …），不侵入 C1 的 `Project` 类；
  全部写操作走 `Project.beginTransaction()` + `Transaction.writeJson`，
  返回 C1 的 `OperationResult`（`operationId` 可直接交给 `project.rollback`）。
- **JSON Patch**：`packages/agent-sdk/src/patch/` 手写 RFC 6902 子集（`add` / `remove` / `replace` /
  `move` / `copy` / `test`），零第三方依赖，指针解析复用 `schema/pointer.ts`、深比较复用 `schema/equals.ts`。
  `applyPatch(doc, ops)` **不抛异常**、**不修改入参**（返回新值），失败返回
  `{ ok: false, errors: [{ code, opIndex, op, pointer, message, hint? }] }`；
  `test` 不成立是错误而非静默通过；数组下标遵循 RFC 6902（`-` 追加、`add` 允许 `index === length`，越界报错）。
  Patch 失败在 Project API 层统一映射为 `VALIDATION_FAILED`，**零写入**。
- **稳定 ID 语义**（09 §6）：实体 `id` 场景内唯一（重复 → `ID_CONFLICT`），场景 `id` 项目内唯一；
  `updateScene` / `updateEntity` 的 Patch **不允许**修改 `/id`（改名只改 `/name`）。
- **父子关系**：`parent` 必须是同场景内存在的实体 id（缺失 → `ENTITY_NOT_FOUND`）；
  写入前做全场景环检测，成环 → `VALIDATION_FAILED`。
- **删除实体的子实体策略**：**默认拒绝**并列出全部直接子实体（`VALIDATION_FAILED` + hint，
  **绝不静默留孤儿**）；显式传 `removeEntity(project, sceneId, entityId, { cascade: true })`
  才级联删除整棵子树。
- **组件类型必须已注册**：`addComponent` / `updateComponent` 要求调用方传入 `ComponentCatalog`
  （由上层用 C2 的 `loadComponentCatalog` 构建，agent-sdk **不自行 import 项目脚本**）；
  类型未注册 → `COMPONENT_NOT_FOUND`（hint 列出可用类型）；写入前用
  `catalog.validateInstance(type, raw, { pathPrefix })` 校验，**schema 外的字段即 `SCHEMA_VIOLATION`**，不静默丢弃。
  场景级 / 实体级操作（`createScene` / `updateScene` / `addEntity` / `updateEntity`）在数据里出现组件实例时
  同样**必须**传 `catalog`，否则 `VALIDATION_FAILED`（不静默跳过组件校验）。
- **props 默认值策略**：新增组件**只落盘调用方显式给出的字段**，**不**用 `catalog.resolveProps` 补齐默认值。
  理由：① 场景文件不塞满默认值，diff 干净、回滚易审查；② 组件 `defaults` 变更不会让全项目场景文件集体漂移
  （默认值是代码事实，不是场景数据）；③ 运行时由组件定义补齐，语义等价；④ 与规范化 JSON「不按 `default` 省略字段」
  的规则互不冲突。需要完整 props 时由调用方显式调 `catalog.resolveProps(type, raw)`（只读，不落盘）。
- **UID 双轨**（09 §4）：`createScene` 在**同一个事务**里写场景文件与 `.vento/uids.json`（登记新场景 UID）；
  任何写操作在提交前用引用扫描拒绝「只写 `path` 不写 `uid`」的引用（`VALIDATION_FAILED`）。
  引用的**存在性**校验仍属 Validator 编排，不在本层。
- **错误码使用**：场景不存在 / 组件操作缺 catalog / Patch 失败 / 指针与结构问题 → `VALIDATION_FAILED`；
  实体不存在 → `ENTITY_NOT_FOUND`；组件类型未注册或实体上没有该组件实例 → `COMPONENT_NOT_FOUND`；
  id 重复 → `ID_CONFLICT`；组件实例不合 Schema → `SCHEMA_VIOLATION`。
- **操作日志**：`OperationKind` 目前只有 `init / format / fix-refs / rollback / transaction`，
  本切片的场景 / 实体 / 组件操作统一记为 `transaction`。

### 2.2 统一错误码

| 错误码 | 含义 |
|---|---|
| `SCHEMA_VIOLATION` | 数据不符合 Schema |
| `ASSET_NOT_FOUND` | 引用的资源不存在 |
| `ENTITY_NOT_FOUND` | 实体不存在 |
| `SCENE_NOT_FOUND` | 场景不存在（按场景 id 定位不到场景文件；2026-12-15 补充） |
| `COMPONENT_NOT_FOUND` | 组件类型未注册 |
| `ID_CONFLICT` | ID 重复 |
| `VERSION_MISMATCH` | 项目版本不受支持，需迁移 |
| `CAPABILITY_UNAVAILABLE` | 当前平台/模式不支持该能力 |
| `VALIDATION_FAILED` | 语义校验失败（引用、依赖、范围） |
| `IO_ERROR` | 文件读写失败 |
| `INTERNAL_ERROR` | 未预期错误 |

错误返回格式（对 AI 友好）：

```json
{
  "ok": false,
  "errors": [
    {
      "code": "ASSET_NOT_FOUND",
      "path": "/entities/0/components/sprite/asset",
      "message": "asset 'characters/plyer' not found",
      "hint": "did you mean 'characters/player'? run `vento assets` to list"
    }
  ]
}
```

> 上例的 `path` 是 JSON Pointer。落地实现（切片 C1）把两者**拆成并存的字段**：
> `path` = 项目内相对 POSIX 文件路径，`pointer` = 数据内 JSON Pointer，详见 §2.1.1。
> 这套错误码是 Project API 专用的，**不等于** `@ventogame/core` 的 `EngineErrorCode`，agent-sdk 不得依赖 Runtime 包。

## 3. MCP 工具

> **实施时机（2026-12-15 决议）：推迟到 CLI 稳定之后，不纳入第一阶段。**
> CLI 与 MCP 是同一套 Project API 的两种外壳；CLI 更简单、验证成本低，先让 CLI 跑通端到端闭环，MCP 随后作为薄封装补上。本节描述 MCP 就绪后的目标形态与约束，不代表当前阶段已实现。
> 当前阶段 Agent 的唯一交互面是 [§4 CLI](#4-cli)。

### 3.1 目标工具清单（推迟实施）

| 分类 | 工具 |
|---|---|
| Project | `project.init` `project.inspect` `project.validate` `project.get_schema` `project.diff` `project.rollback` `project.format` `project.fix_refs` |
| Scene | `scene.create` `scene.inspect` `scene.update` `scene.add_entity` `scene.remove_entity` `scene.validate` |
| Entity | `entity.create` `entity.inspect` `entity.update` `entity.remove` |
| Component | `component.list` `component.add` `component.update` `component.remove` `component.get_schema` |
| Asset | `asset.search` `asset.inspect` `asset.import` `asset.move` `asset.validate` `asset.preload_plan` `asset.bundles` `asset.remote_packs` |
| Environment | `environment.inspect` `environment.configure` `environment.set_time` `environment.set_weather` |
| Platform | `platform.capabilities` `services.inspect` `services.validate` |
| Game Runtime | `game.run` `game.pause` `game.resume` `game.step` `game.stop` `game.screenshot` `game.get_errors` `game.get_performance` `game.get_capabilities` `game.inspect_entity` `game.assert` |
| Build | `build.validate` `build.preview` `build.export` |

### 3.2 每个工具必须具备

- 明确的参数 Schema（JSON Schema）
- 明确的返回值 Schema
- 统一错误码
- 权限控制（写操作与读操作区分；破坏性操作需显式确认）
- 参数验证
- 操作日志
- 修改前后状态记录

### 3.3 补充工具（对原始方案的补强）

| 工具 | 理由 |
|---|---|
| `game.run { mode: 'headless' }` | 无 GPU 环境验证逻辑（[ADR-0006](../adr/0006-headless-logic-simulation.md)） |
| `game.assert` | 对运行态做断言，AI 可自动验证预期 |
| `game.get_capabilities` | 读取图形后端 / Feature Level / 平台服务能力（[ADR-0007](../adr/0007-unified-renderer-multi-backend.md)、[ADR-0009](../adr/0009-platform-services-layer.md)） |
| `project.diff` | 查看当前未提交修改，AI 自查 |
| `project.rollback` | 按 operationId 回滚 |
| `project.format` / `project.fix_refs` | 规范化 JSON 与 UID/path 修复（[ADR-0010](../adr/0010-project-structure-convention.md)） |
| `asset.memory_estimate` | 资源内存估算，用于预算规划 |
| `asset.remote_packs` | 远程资源包规划（包体限制下必需） |
| `text.inspect` | 文本渲染能力与字体覆盖检查（见审视报告 §4.1） |

## 4. CLI

```bash
vento init                 # 创建项目骨架（强制目录结构）
vento dev                  # 启动开发服务器 + 预览
vento build                # 构建（--platform web|android|wechat|douyin）
vento validate             # Schema + 语义 + 平台能力校验（--platform）
vento inspect              # 项目结构
vento fmt                  # 规范化 JSON
vento fix-refs             # 修复 UID/path 不一致
vento diff                 # 未提交修改
vento rollback             # 按 operationId 回滚
vento log                  # 列出操作日志（operationId / kind / changedFiles）
vento components           # 列出已注册组件及 JSON Schema
vento scene create|inspect|update <sceneId>       # 场景
vento entity add|remove|update <sceneId> <entityId>  # 实体
vento component add|update|remove <sceneId> <entityId> <type>  # 组件
vento assets               # 资源列表/搜索/导入/移动
vento bundles              # 资源分组与远程包
vento services             # 平台服务声明与能力检查
vento run                  # 运行游戏（--headless / --render）
vento test                 # 运行测试（headless 逻辑测试）
vento screenshot           # 截图（需渲染模式）
```

> P0 已落地的命令：`init` / `inspect` / `validate` / `get-schema` / `fmt` / `fix-refs` / `rollback` / `log` / `components` / `scene create|inspect|update` / `entity add|remove|update` / `component add|update|remove`。其余命令（`dev` / `build` / `diff` / `assets` / `bundles` / `services` / `run` / `test` / `screenshot`）依赖 P1+ 能力。`vento mcp` 推迟到 CLI 稳定之后（见 §3 决议）。

要求：

- **所有命令支持 `--json`** 输出机器可读结果。
- **CLI 必须能独立完成全部开发工作**（创建 → 修改 → 校验 → 运行 → 截图 → 测试 → 构建）。任何只能在 Studio 里做的操作都视为 Project API 缺口。
- 错误信息必须清晰，含路径、原因、修复提示。
- 退出码语义明确：`0` 成功，`1` 校验失败，`2` 用法错误，`3` 内部错误。
- 适合在终端环境中被 AI 调用（无交互、无 TTY 依赖）。

## 5. 运行态控制

```ts
game.run({ mode: 'headless' | 'render', scene?: string, seed?: number });
game.step({ frames: number });          // 推进 N 个固定步长
game.pause(); game.resume(); game.stop();
game.inspectEntity({ id: string });     // 运行态快照
game.getErrors(); game.getPerformance();
game.screenshot({ target?: RenderTargetId });
```

- `seed` 保证**确定性**：同种子 + 同输入 → 同结果，便于 AI 复现问题。
- `game.step` 是回合制验证的核心：AI 可以逐步推进战斗状态机并断言。
- Headless 模式下 `game.screenshot` 返回 `CAPABILITY_UNAVAILABLE`，不返回空图。

## 6. Studio 与 MCP/CLI 的关系

**Studio 是 Project API + Debug API 的 UI 封装，优先级排在 CLI 与 MCP 之后。**

第一阶段形态是轻量 Web DevTools：

```text
Toolbar: Run / Pause / Stop / Screenshot
├─ Hierarchy（Entity Tree）
├─ Scene View（Game Preview）
├─ Inspector（Properties / Components）
└─ Console / Errors / Performance / Memory
```

- Studio 的**写操作**全部走 Project API（与 MCP/CLI 同一条路）。
- Studio 的**运行态读取**走 Debug API（只读探针），不回写项目描述。
- 场景热更新：Project API 写入 → Dev Server 推送 → 运行时重载受影响部分。
- **约束：Studio 的每个功能都必须对应一条 CLI 命令或一个 Project API 调用。** 出现"只能在 Studio 里做"的能力，先补 API 再做 UI。
- 后续的可视化编辑能力（地图/动画/材质/剧情编辑）同样遵循这条约束：先有 API 与 CLI，再有 UI。

## 7. 禁止事项

- 禁止 MCP/CLI 与 Studio 各自实现场景操作。
- 禁止绕过 Project API 直接改项目文件。
- 禁止工具在校验失败时产生部分写入。
- 禁止返回无法解析的错误信息。
- 禁止 `game.screenshot` 在不支持时静默返回空结果。
- 禁止在 Studio 里实现 Project API 没有的能力（先补 API）。
- 禁止把平台服务逻辑写进 Project API（服务属于 Platform Services，API 只做声明与能力校验）。
