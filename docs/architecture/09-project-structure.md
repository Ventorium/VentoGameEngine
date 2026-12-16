# 09 — 项目结构约定

> 状态：已生效 ｜ 更新日期：2026-12-15
> 对应决策：[ADR-0010](../adr/0010-project-structure-convention.md)、[ADR-0005](../adr/0005-json-schema-single-source.md)、[ADR-0008](../adr/0008-wgsl-single-source.md)、[ADR-0009](../adr/0009-platform-services-layer.md)
> 关联：[06-agent-api.md](06-agent-api.md)、[05-entity-component.md](05-entity-component.md)

## 1. 为什么需要统一约定

AI Agent 要"从空项目创建游戏"，就必须有**唯一且强制**的项目布局：

- 否则 Agent 每次都会发明新结构，跨会话、跨项目的经验无法复用。
- 工具链（CLI / MCP / Studio / Validator / Builder）需要无配置地找到东西。
- 需求要求"数据驱动"和"Game Script"并存，**两者的边界必须写死**，否则会出现"什么都塞进 JSON"或"什么都写成脚本"两种极端。

本约定借鉴 Godot 的设计思想（文本场景格式、资源 UID、脚本即资源、`@export` 式属性声明、`.import` 导入元数据），**不引入任何 Godot 代码或文件格式**。

## 2. 目录布局（强制）

```text
my-game/
├── vento.project.json          项目清单
├── AGENTS.md                   项目级 Agent 约定（可选，推荐）
│
├── scenes/                     场景描述（规范化 JSON）
│   ├── main.scene.json
│   └── village.scene.json
│
├── scripts/                    游戏逻辑（TypeScript，ESM）
│   ├── components/             自定义组件（挂到实体上）
│   ├── systems/                业务系统
│   └── data/                   数据类型的 TS 定义（可选）
│
├── assets/
│   ├── src/                    源文件（png/webp/glb/ttf/ogg…），工具只读
│   ├── shaders/                *.wgsl —— WGSL 单一事实来源
│   └── imported/               导入产物 + *.import.json 元数据（纳入版本管理）
│
├── resources/                  数据资源：角色/属性/技能/物品/任务/对话/敌人
│   └── *.res.json
│
├── env/                        环境预设：时间/天气/光照/氛围
│   └── *.env.json
│
├── bundles/                    资源分组：本地组 / 远程包 / 平台分包边界
│   └── *.bundle.json
│
├── services/                   平台服务配置
│   ├── ads.json
│   ├── update.json
│   ├── account.json
│   └── compliance.json
│
├── .vento/
│   └── uids.json               UID ↔ path 映射表（纳入版本管理）
│
├── tests/                      Headless 逻辑测试
└── builds/                     构建产物（gitignore）
```

### 2.1 规则

- **目录名与层级是约定，不是建议。** `vento validate` 对未知顶层目录报警，对约定目录缺失报错。
- 不允许在约定目录之外放项目数据。特殊需求通过项目清单声明 `extensions` 目录并登记用途。
- `assets/src/` **只读**，导入工具不修改源文件。
- `assets/imported/` 是生成物但**纳入版本管理**（保证构建可复现、diff 可见）。体积大时用 LFS。
- `builds/` 必须 gitignore。

## 3. 项目清单 `vento.project.json`

```json
{
  "vento": "0.1",
  "id": "wuxia-village",
  "name": "江南小镇",
  "entry": { "uid": "s0001", "path": "scenes/main.scene.json" },

  "platforms": {
    "web":    { "backend": "auto", "minFeatureLevel": 0 },
    "android":{ "backend": "auto", "minFeatureLevel": 0 },
    "wechat": { "backend": "webgl2", "minFeatureLevel": 0,
                "subpackages": ["bundles/chapter1.bundle.json"] },
    "douyin": { "backend": "webgl2", "minFeatureLevel": 0 }
  },

  "services": ["account", "ads", "update", "remote-assets", "compliance"],

  "quality": { "targetFPS": 60 },
  "extensions": {}
}
```

- `platforms.*.backend`：`'auto' | 'webgpu' | 'webgl2'`。**`auto` 仍会做能力检测**；显式指定 `webgpu` 时失败即报错，不静默降级。
- `minFeatureLevel`：项目声明的最低 Feature Level。运行时检测不满足则报错（不静默跑一个残缺的画面）。
- `services`：项目依赖的平台服务。`vento build --platform X` 校验该平台是否满足，**缺失则报错并列出清单**。
- `subpackages`：平台分包边界（微信 `game.json` 的 `subpackages` 由它生成）。

## 4. 资源引用：UID + Path 双轨

```json
{
  "sprite": {
    "asset": { "uid": "a1b2c3d4", "path": "assets/imported/characters/player.webp" }
  }
}
```

- **`uid` 是权威引用**（稳定 ID，文件改名/移动后不变）。
- **`path` 是可读提示**，`vento validate` 校验两者一致；不一致时以 `uid` 为准并提示 `vento fix-refs`。
- 重命名/移动资源**必须走 Project API**，由它自动修复所有引用。
- `.vento/uids.json` 维护 UID ↔ path 映射，纳入版本管理。

**为什么对 AI 重要：** AI 批量调整路径时，改 `path` 不会破坏引用。这把"高风险的重构"降级成"可回滚的文本改动"。

## 5. 规范化 JSON

所有项目文件（场景、资源、环境、包、服务配置）必须是**规范化 JSON**：

| 规则 | 说明 |
|---|---|
| key 顺序 | 按 Schema 声明顺序（不是字母序） |
| 缩进 | 2 空格 |
| 编码 | UTF-8，无 BOM |
| 换行 | LF，文件末尾单个换行 |
| 数字 | 稳定格式（整数不写成 `1.0`；不使用科学计数法除非必要） |
| 字符串 | 统一转义策略 |
| 空值 | 缺省字段直接省略，不写 `null`（除非语义需要） |

**唯一出口：** 写盘必须经过 Project API 的同一个序列化器。禁止 `JSON.stringify` 直接写项目文件。

**理由：** AI 反复改写同一文件时，非规范化输出会产生大量无意义 diff，掩盖真实改动，也让操作回滚难以审查。

## 6. 场景文件

```json
{
  "$schema": "../../specs/scene.schema.json",
  "version": 1,
  "id": "village",
  "name": "江南小镇",

  "environment": { "uid": "e001", "path": "env/village-morning.env.json" },

  "camera": { "type": "orthographic", "zoom": 1, "position": [0, 0, 0] },

  "entities": [
    {
      "id": "player",
      "name": "玩家",
      "parent": null,
      "components": {
        "transform": { "position": [100, 200, 0], "rotation": 0, "scale": [1, 1, 1] },
        "sprite": { "asset": { "uid": "a1b2c3d4", "path": "assets/imported/characters/player.webp" } },
        "health": { "max": 120, "regen": 1 },
        "script": { "uid": "c0012", "path": "scripts/components/player-controller.ts" }
      }
    }
  ]
}
```

规则：

- `version` 用于 Schema Migration（见 [ADR-0005](../adr/0005-json-schema-single-source.md)）。
- `id` 是**稳定 ID**，重命名实体不改 `id`（`name` 是显示名）。
- 组件 key 是组件类型名，值必须符合该组件的 Schema。
- 组件的 `script` 引用用 UID + path。

## 7. 数据描述 vs 代码描述

| 内容 | 方式 | 位置 |
|---|---|---|
| 场景结构、实体、组件实例及属性 | 数据 | `scenes/` |
| 可调数值（属性、技能、物品、任务、对话） | 数据 | `resources/` |
| 环境预设 | 数据 | `env/` |
| 资源分组 / 远程包 / 分包边界 | 数据 | `bundles/` |
| 平台服务配置（广告点位、更新策略） | 数据 | `services/` |
| 行为逻辑、状态机、计算、表现细节 | 代码 | `scripts/` |
| 自定义组件的**可序列化属性** | 代码声明 → Schema | `scripts/components/` |

**核心规则：代码写的东西如果需要被编辑、被存档、被 AI 检查，就必须通过 Schema 暴露出来。**

### 7.1 组件声明（等价 Godot `@export`）

```ts
// scripts/components/health.ts
import { defineComponent } from '@ventogame/scene';

export default defineComponent({
  // 组件类型标识 = 场景 JSON 里 `components` 的键名，必须唯一
  type: 'health',

  // ── 可编辑契约：唯一事实来源（必须是 JSON Schema 节点形态）──
  // 自动派生：Validator 校验 · MCP component.get_schema · Inspector 面板 · 存档序列化
  schema: {
    type: 'object',
    properties: {
      max:     { type: 'number', minimum: 1, default: 100 },
      regen:   { type: 'number', default: 0 },
      onDeath: { type: 'string', default: '' },      // 事件名
    },
    required: ['max'],
  },

  // ── 默认值：key 必须 ⊆ schema.properties，且值必须通过 schema 校验 ──
  defaults: { max: 100, regen: 0, onDeath: '' },

  // ── 实现：编辑器与 AI 不需要理解 ──
  hooks: {
    onAttach(ctx, props) { /* ... */ },
    onUpdate(ctx, props, dtMs) { /* ... */ },
    onDetach(ctx, props) { /* ... */ },
  },
});
```

> 2026-12-15 修正：本节早期示例与 `packages/scene` 的实际 API 不一致（导入路径写成 `@ventogame/core`、
> 字段名写成 `name` 而非 `type`、`schema` 写成「字段名 → 字段 Schema」简写、缺 `defaults`、钩子直接挂在顶层）。
> 上述示例已按 `defineComponent({ type, schema, defaults, hooks })` 的真实签名改写 —— 文档是 AI 的事实来源，
> 示例漂移会直接让 AI 生成非法组件。

规则：

- `schema` 是**唯一事实来源**。**不允许另写一份类型定义或另一份校验规则。**
- 不在 `schema` 里的内部状态**不允许被场景文件引用，也不参与序列化**。
- 运行时动态添加的组件同样受 Schema 约束。
- 组件注册时校验 schema 与实现的一致性（序列化结果里出现 schema 外的字段即报错）。

**工具链实现事实（P0 切片 C2，`packages/agent-sdk/src/components/`）：**

- 组件定义按**结构**识别（`type` + `schema` + `defaults`），工具链不 import `@ventogame/scene` / `core`。
- `schema` 必须是 **JSON Schema 节点**（字段写在 `properties` 里）：先通过 `specs/component-schema.schema.json` 元 Schema 校验，再由 agent-sdk 校验器编译。**「字段名 → 字段 Schema」的简写形态不被工具链接受**（与 `packages/scene` 的 `JsonSchema` 接口及元 Schema 冲突），违反时报 `SCHEMA_VIOLATION` 并提示改写为 `{ type: 'object', properties: { ... } }`。
- 工具链对**未显式声明 `additionalProperties` 的对象节点一律注入 `false`**（根节点永远按对象处理）：场景实例里出现 schema 未声明的字段即 `SCHEMA_VIOLATION`，不静默丢弃。
- `resolveProps(type, raw)` 按 schema 的 `default` 补齐缺省字段（**不覆盖**已有值；缺省且无 `default` 的对象字段不会被凭空创建）。
- `checkDefinition(type)` 检查：`defaults` 的 key ⊆ schema `properties`、`defaults` 的值通过 schema 校验；带自定义 `serialize` / `deserialize` 时做一次 `serialize(deserialize(props))` 往返，结果出现 schema 外的字段即 `VALIDATION_FAILED`。
- 加载方式：`scripts/components/*.ts`（**不递归**、跳过 `.d.ts`）经 Bun 动态 import。目录不存在 = 合法零组件；import 抛错 / 导出不是组件定义 → `VALIDATION_FAILED`；同一 `type` 声明两次 → `ID_CONFLICT`。加载器可用 `importModule` 注入（宿主环境无法解析 `@ventogame/*` 时的逃生口）。

### 7.2 资源数据

```json
{
  "$schema": "../../specs/skill.schema.json",
  "version": 1,
  "id": "skill-tiangang",
  "name": "天罡剑法",
  "type": "attack",
  "cost": { "mp": 12 },
  "power": 180,
  "target": "single-enemy",
  "effects": [{ "kind": "damage", "element": "sword", "ratio": 1.0 }]
}
```

- 每类资源有独立 Schema（`specs/` 下）。
- 引用其他资源同样用 UID + path。
- 数值平衡性由业务层负责，引擎只管结构与引用完整性。

### 7.3 脚本约束

- 必须是 **ESM 模块**，通过项目清单注册或约定目录自动发现。
- **禁止运行时 `eval` / 动态拼接代码。**
- **禁止出现平台专有 API**（`wx.*` / `tt.*` / `document.*` / `window.*`）。`vento validate` 静态检查，违规直接报错。
- 只能依赖：Runtime Core 公开 API、Platform Services 接口、项目内其他脚本。
- **不得直接读写项目文件**（那是 Project API 的职责）。

**工具链实现事实（P0 切片 C2，`packages/agent-sdk/src/scripts/`）：**

- `scanScript(source, { path })` / `scanScriptTree(root)` 做静态检查，**零第三方解析库**（无 typescript / acorn / esbuild）：用轻量词法扫描器挖空注释 / 字符串 / 模板字面量 / 正则字面量后再匹配，因此注释与字符串里的 `wx.` / `document.` 不误报。
- 检测项（全部是**错误**，统一 `VALIDATION_FAILED`）：平台专有 API（`wx.` / `tt.` / `document.` / `window.`，含 `globalThis.*` 形式）、动态代码（`eval(` / `new Function(` / 字符串定时器）、CommonJS（`require(` / `module.exports`）、`fs` / `node:fs` / `fs/promises` 的 import / require / 动态 import。
- issue 带文件路径 + 行号 + 列号（按 Unicode 码点）+ 违规片段 + hint，按源码位置排序。
- `scanScriptTree` 递归扫描 `.ts`，忽略 `node_modules` 与 `.d.ts`；TODO 密度 / 文件过大是**警告**且默认关闭（`includeWarnings: true` 才产出）。
- 已知局限：除号与正则字面量的区分是启发式（按上一个有效 token 判断）；不做完整语法分析。

## 8. 资源分组与远程包

```json
{
  "version": 1,
  "id": "chapter1",
  "name": "第一章",
  "delivery": "remote",
  "priority": 1,
  "includes": [
    { "uid": "a1b2c3d4", "path": "assets/imported/characters/player.webp" },
    { "uid": "s0002", "path": "scenes/village.scene.json" }
  ],
  "preloadWith": null
}
```

- `delivery`：`'bundled'`（随包）/ `'subpackage'`（平台分包）/ `'remote'`（CDN 远程包）。
- 远程包由 `remote-assets` 服务下载（见 [08](08-platform-services.md) §3.5），**下载后就是普通 Asset Group**，走同一套生命周期。
- 场景依赖的资源由 Validator 自动分析，生成 preload plan（`asset.preload_plan`）。
- **不允许无限制预加载**：每个 bundle 必须声明预估体积与优先级，纳入 Memory Budget。

## 9. 环境预设

```json
{
  "version": 1,
  "id": "village-morning",
  "time": { "hour": 8, "minute": 30, "day": 1, "season": "spring" },
  "weather": { "type": "rain", "intensity": 0.6, "wind": { "direction": [1, 0], "speed": 2 } },
  "lighting": { "preset": "overcast-soft" },
  "atmosphere": { "fog": 0.3 }
}
```

- 场景引用环境预设；运行时可由 Environment Controller 插值过渡（见 [01](01-render-target.md) §6）。
- 环境参数通过**全局参数块**分发给各 Pass / 材质，不逐个改材质对象。

- **运行时实现状态（2026-12-16，ADR-0030）**：`@ventogame/environment` 的 `normalizeEnvironmentPreset` 与 `specs/env.schema.json` 对齐并收紧运行时范围（`version` 仅 1；`weather.type` 仅内置 `clear/rain/snow/fog`；`lighting.preset` 内置 `auto/overcast-soft/bright-day/night-blue/sunset-warm`；未知字段按 Schema 忽略或拒绝规则明确；非法输入 `INVALID_ARGUMENT` 带 path/hint）；`EnvironmentController`/`EnvironmentTimeline` 由代码驱动插值与天气/光照事件，不直接读写 `env/*.env.json`（资源加载/场景引用接线待后续）；`scripts`/CLI 的 env 预设校验仍由 `specs/env.schema.json` 负责。

- **P4 数据/业务实现状态（2026-12-16，ADR-0032–0034）**：`services/ads.json` 已由 `specs/ads.schema.json` 单一定义并生成 `VentoAds` 类型，`@ventogame/agent-sdk` `parseAdsConfig/validateAdsConfig` 执行 Schema 与跨字段校验；`resources/*.res.json` 的 RPG 定义（角色/技能/物品/任务/对话/敌人）目前在 `@ventogame/rpg` 以 TS 接口 + 运行时校验函数表达，尚未提升为 Schema；`examples/rpg-headless` 与 `examples/commercial-headless` 为 Headless 示例，RPG 视觉渲染/真实项目加载待后续。

## 10. 校验（`vento validate`）

| 检查 | 级别 |
|---|---|
| 目录结构符合约定 | 约定目录缺失 → 错误；未知顶层目录 → 警告 |
| 所有 JSON 符合 Schema | 错误 |
| JSON 规范化（可由 `vento fmt` 修复） | 错误 |
| UID 与 path 一致、引用存在 | 错误 |
| 资源引用完整（场景 → 资源 → 导入产物） | 错误 |
| 脚本无平台专有 API | 错误 |
| 组件 `schema` 与实现一致 | 错误 |
| 着色器通过 WGSL linter（ADR-0008） | 错误 |
| 声明的 `minFeatureLevel` 在目标平台可达 | 错误（按平台） |
| 声明的 `services` 在目标平台可用 | 错误（按平台） |
| 广告点位引用完整 | 错误 |
| Bundle 体积与预算 | 警告 / 超预算错误 |

**校验失败不产生任何磁盘写入**（见 [06](06-agent-api.md) §2.1）。

### 10.1 各检查项的落地状态（P0 切片 D2，`packages/agent-sdk/src/validate/`）

`validateProject(fs, options)` 只使用 `ProjectFs` 的只读方法，**零写入**；任何一项失败都不中断后续检查，
结果为 `{ ok, errors[], warnings[], skipped[], stats }`，`ok` 仅当 `errors` 为空。
**没有实现的检查必须出现在 `skipped: [{ check, reason }]` 里，不允许静默通过。**
检查项 id 与状态由 `CHECKS` 常量表登记（`src/validate/checks.ts`）。

| 检查项 id | 状态 | 说明 |
|---|---|---|
| `directory-structure` | 已实现 | 约定目录缺失 → 错误；未知顶层目录 → 警告（`extensions` 登记的除外）；约定数据目录里不符合命名约定的文件 → 警告 |
| `json-schema` | 已实现 | `SchemaRegistry` + `specs/`；未知 / 过高的 `version` → `VERSION_MISMATCH` + 迁移提示；JSON 解析失败 → `SCHEMA_VIOLATION`（带行列号） |
| `json-canonical` | 已实现 | `isCanonical`（与 `vento fmt` 同一个序列化器）；不规范化 → 错误 + `vento fmt` 提示 |
| `uid-consistency` | 已实现 | UID 表冲突 → `ID_CONFLICT`；已登记但文件不存在 → `ASSET_NOT_FOUND`；磁盘上有但未登记 → **警告** |
| `reference-integrity` | 已实现 | 复用 `src/project/refs.ts` 的 `collectReferences`；只写 path 不写 uid → `VALIDATION_FAILED`；uid 未登记 → `ASSET_NOT_FOUND`；path 与表不一致 → `VALIDATION_FAILED`（提示 `vento fix-refs`） |
| `asset-existence` | 已实现 | uid 解析出的目标文件必须存在；引用 `assets/src/` 源文件 → **警告** |
| `script-platform-api` | 已实现 | 复用 C2 的 `scanScript` / `scanScriptTree`，保留行号列号 |
| `component-definition` | 已实现 | `catalog.checkDefinition(type)` + catalog 加载期问题 |
| `component-instance` | 已实现 | `catalog.validateInstance(type, raw, { pathPrefix })`；类型未注册 → `COMPONENT_NOT_FOUND` |
| `scene-semantics` | 已实现 | 实体 id 场景内唯一、`parent` 存在且无环（每环只报一次）、场景 id 项目内唯一、`entry` 必须是场景文件 |
| `bundle-budget` | 已实现（仅警告） | `includes` 文件字节数汇总；缺 `estimatedBytes` / `priority` 时**明确报「未检查」警告**，不伪造通过 |
| `shader-wgsl-lint` | **显式跳过** | WGSL linter 已在 `tools/shaders/lint-wgsl.ts`（构建期工具）落地；尚未接入 Project Validator（接线排后续切片） |
| `min-feature-level` | **显式跳过** | 需要 P1 的 Capability 数据 |
| `services-availability` | **显式跳过** | 商业化能力实现后置（ADR-0013） |
| `services-schema` | 已实现（`services/ads.json` 用 `ads.schema.json` 校验；其他 `services/*.json` 条件跳过并说明原因） | P4 已落地 `specs/ads.schema.json`（ADR-0033）；其余 services 配置（update/account/compliance）仍无 Schema |
| `ad-placement-refs` | **显式跳过** | 广告点位配置与 services Schema 一起后置（ADR-0013） |

条件跳过（同样进 `skipped`）：未注入组件 catalog（`componentCatalog` / `loadComponents` / `projectRoot`）时
`component-definition` 与 `component-instance` 显式跳过；UID 表不可用时 `reference-integrity` 与
`asset-existence` 显式跳过（避免产出误导性错误）。

已知口径（实现事实，非规范变更）：

- Validator 重新只读读盘，不复用 `Project` 的内存模型 —— `loadProject` 遇到任何错误即整体失败，
  而 Validator 必须收集全部错误。
- 组件 catalog 与脚本扫描器均可注入；未注入脚本扫描器时用 `ProjectFs` + `scanScript` 做等价扫描
  （同一套规则与 issue 形状），因此内存文件系统 / MCP 沙箱同样可校验。
- Bundle 体积按 **UTF-8 文本字节数**统计（`ProjectFs` 只有文本读接口），二进制资源为近似值，消息里如实说明。
- 错误结构在 C1 的 `{ code, path, pointer, message, hint? }` 上增加 `severity`、`check`，
  脚本类问题另带 `line` / `column`。

## 11. Agent 与项目的关系

- **Agent 只通过 Project API 修改项目**（[06](06-agent-api.md)）。
- CLI / MCP / Studio 共用同一套 Project API，Studio 只是它的 UI 封装。
- Agent 创建新项目的唯一方式是 `vento init`（或 MCP `project.init`），不手工拼目录。
- 项目级 `AGENTS.md` 可补充项目特有约定（例如"所有技能数值在 `resources/skills/`"），Agent 必须阅读。

## 12. 禁止事项

- 禁止在约定目录外放项目数据（除非登记为 `extensions`）。
- 禁止手写项目 JSON 绕过 Project API 序列化器。
- 禁止提交非规范化 JSON。
- 禁止只写 `path` 不写 `uid` 的资源引用（`uid` 是权威）。
- 禁止直接修改 `assets/src/`（导入工具只读）或手改 `assets/imported/`（生成物）。
- 禁止在脚本里使用平台专有 API。
- 禁止为组件另写一份类型定义或校验规则（`schema` 是唯一来源）。
- 禁止在 `schema` 之外的字段参与序列化。
- 禁止把 `builds/` 纳入版本管理。

## 13. 待验证项

- ~~规范化 JSON 序列化器的具体规则（key 顺序来源、数字格式细节）。~~ **已决议** → [ADR-0014 §2](../adr/0014-schema-foundation.md)：key 顺序取 Schema `properties` 声明顺序（额外 key 字典序排后）；整数不写成 `1.0`、不使用科学计数法、非有限数报错；解析阶段拒绝重复 key。
- ~~UID 生成算法与冲突处理。~~ **已决议** → [ADR-0014 §3](../adr/0014-schema-foundation.md)：`crypto.getRandomValues` 生成 8 位小写十六进制、绝不从 path 派生、冲突重试；`uids.json` 用 `entries` 数组承载以便可检测双侧冲突。
- ~~Schema → TS 类型生成工具选型（`json-schema-to-typescript`）。~~ **已决议** → [ADR-0014 §1](../adr/0014-schema-foundation.md)：不引入第三方库，`tools/gen-schema-types.ts` 自写，产物提交入库、`--check` 卡 CI。
- `assets/imported/` 纳入版本管理的体积影响与 LFS 策略。
- 大型项目（上千资源、上百场景）的校验性能。
- `vento fmt` 与 `vento fix-refs` 的具体行为定义（规则已由 ADR-0014 钉死，命令行为待定）。


- **P5 构建配置（2026-12-16，ADR-0035）**：`specs/project.schema.json` 已新增 `targets`（`{platform, channel?, backend?, minFeatureLevel?, subpackages?, independentSubpackages?, deviceOrientation?, orientation?}`）与顶层/平台级朝向字段，并重新生成 `packages/agent-sdk/src/generated/project.ts`；`platforms` 保留作平台级后端/分包回退配置；`vento build`（`@ventogame/packager`）按 target 声明与实现矩阵校验、生成微信 `game.json`/`build-manifest.json`/`remote-bundles.json`（配置/清单级，非完整可运行包；不写项目源文件）。`services/ads.json` Schema 与 `bundles/*.bundle.json` 已有 Schema；`data/` 业务 RPG 数据仍由 TS 定义。

- **P5 Android / P6 3D 新增包（2026-12-16，ADR-0036/0037）**：`packages/platform-android-webview`（`@ventogame/platform-android-webview`，注入式 bridge/page）；`platforms/android-webview/`（Kotlin 容器骨架，未编译）；`packages/renderer-3d`（`@ventogame/renderer-3d`，依赖 core/graphics，3D 数学/Mesh/材质/最小 glTF/深度管线）；`assets/shaders/mesh-lit.wgsl`（构建期生成 GLSL/meta，`dist/` 忽略不入库）；`examples/mesh3d-null`。
