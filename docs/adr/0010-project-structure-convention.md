# ADR-0010 — 统一项目结构约定，借鉴 Godot 的"文本资源 + 代码描述"模型

> 状态：已生效 ｜ 日期：2026-12-15
> 影响文档：[architecture/09-project-structure.md](../architecture/09-project-structure.md)、[06-agent-api.md](../architecture/06-agent-api.md)、[ADR-0005](0005-json-schema-single-source.md)

## 背景

需求文档 §5 给出了引擎自身的 Monorepo 结构，但**没有定义"一个游戏项目长什么样"**。这是个真实缺口：

1. AI Agent 要"从空项目创建游戏"，就必须有**唯一且强制**的项目布局，否则 Agent 每次都会发明新结构，跨会话无法复用经验。
2. 场景/实体/组件已有 Schema（[ADR-0005](0005-json-schema-single-source.md)），但**脚本、资源、远程包、平台服务配置**放在哪里、怎么引用，没有约定。
3. 需求要求"场景、实体、组件、角色、技能、任务、对话、天气、动画尽可能用结构化数据描述"，同时又要求"Game Script"。**数据描述和代码描述的边界与关系需要明确**，否则会出现"什么都塞进 JSON"或"什么都写成脚本"两种极端。

Godot 在这个问题上的做法值得借鉴（借鉴设计思想，不引入任何 Godot 代码或文件格式）：

| Godot 做法 | 为什么值得借鉴 |
|---|---|
| `.tscn` **文本**场景格式 | 人可读、git diff 干净、AI 可直接生成与修改（对比二进制格式） |
| **资源 UID**（`.uid` / `uid://`） | 文件移动或改名后引用不断。这对 AI 批量重构路径尤其关键 |
| 脚本即资源，节点挂脚本 | 逻辑与数据可以混用，且统一走资源系统 |
| `@export` 把脚本属性暴露给编辑器 | 编辑器属性面板不需要知道脚本内部实现，只认声明 |
| `project.godot` + 目录约定 | 项目自描述，工具链无需额外配置 |
| `.import` 文件记录导入参数 | 源文件不动，导入产物与参数可版本管理 |

## 决策

### 1. 项目目录布局（强制，`vento init` 生成，`vento validate` 校验）

```text
my-game/
├── vento.project.json          项目清单：版本、入口场景、平台配置、Feature Level 需求、服务声明
├── AGENTS.md                   项目级 Agent 约定（可选，但推荐）
│
├── scenes/                     场景描述（规范化 JSON）
│   ├── main.scene.json
│   └── village.scene.json
│
├── scripts/                    游戏逻辑（TypeScript）
│   ├── components/             自定义组件（挂到实体上）
│   ├── systems/                业务系统
│   └── data/                   数据类型的 TS 定义（可选，与 resources/ 的 Schema 对应）
│
├── assets/
│   ├── src/                    源文件（png/webp/glb/ttf/ogg…），只读，工具不改
│   ├── shaders/                *.wgsl —— WGSL 单一事实来源（ADR-0008）
│   └── imported/               导入产物 + *.import.json 元数据（可版本管理）
│
├── resources/                  数据资源：角色/属性/技能/物品/任务/对话/敌人…
│   └── *.res.json
│
├── env/                        环境预设：时间/天气/光照/氛围
│   └── *.env.json
│
├── bundles/                    资源分组定义：本地组 / 远程包 / 平台分包边界
│   └── *.bundle.json
│
├── services/                   平台服务配置（ADR-0009）
│   ├── ads.json                广告点位声明
│   ├── update.json             更新策略
│   └── account.json            登录配置
│
├── tests/                      Headless 逻辑测试（ADR-0006）
└── builds/                     构建产物（gitignore）
```

**规则：**

- 上述目录名与层级是**约定，不是建议**。`vento validate` 对未知顶层目录报警，对约定目录的缺失报错。
- 不允许在约定目录之外放项目数据。
- `assets/src/` 永不修改（导入工具只读）；`assets/imported/` 是生成物但**纳入版本管理**（保证构建可复现、diff 可见）。

### 2. 资源引用：UID + Path 双轨

```json
{
  "asset": { "uid": "a1b2c3d4", "path": "assets/imported/characters/player.webp" }
}
```

- **`uid` 是权威引用**（稳定 ID，文件改名/移动后不变）。
- **`path` 是可读提示**，`vento validate` 校验两者一致；不一致时以 `uid` 为准并提示修复。
- 重命名/移动资源必须走 Project API，由它自动修复所有引用（等价于 Godot 的 UID 重定向）。
- AI Agent 做批量路径调整时**改 path 不会破坏引用**，这降低了 AI 改动的破坏性。

### 3. 规范化 JSON（保证 diff 干净 + AI 改写幂等）

所有项目文件必须是**规范化 JSON**：

- 稳定 key 顺序（Schema 声明顺序，非字母序）。
- 稳定缩进（2 空格）、UTF-8、LF 换行、结尾单换行。
- 数字格式稳定（不出现 `1.0` / `1` 混用）。
- 写盘前必须经过同一个序列化器（Project API 唯一出口）。

**理由：** AI 反复改写同一文件时，非规范化的输出会产生大量无意义 diff，掩盖真实改动，也让"回滚到某次操作"难以审查。

### 4. 数据描述 vs 代码描述：统一在 Schema 下

| 内容 | 描述方式 | 位置 |
|---|---|---|
| 场景结构、实体、组件实例及其属性 | **数据**（JSON） | `scenes/` |
| 可调数值（属性、技能、物品、任务、对话） | **数据**（JSON） | `resources/` |
| 环境预设 | **数据**（JSON） | `env/` |
| 行为逻辑、状态机、计算、表现细节 | **代码**（TS） | `scripts/` |
| 自定义组件的可序列化属性 | **代码声明 → Schema** | `scripts/components/` |

**关键：代码写的东西如果需要被编辑、被存档、被 AI 检查，就必须通过 Schema 暴露出来。**

借鉴 Godot `@export` 的机制：

```ts
// scripts/components/health.ts
export default defineComponent({
  name: 'health',
  // 这一段是"可编辑契约"：自动生成 JSON Schema，供 Inspector / MCP / 校验共用
  schema: {
    max: { type: 'number', default: 100, min: 1 },
    regen: { type: 'number', default: 0 },
    onDeath: { type: 'string', default: '' },   // 事件名
  },
  // 以下是实现，编辑器与 AI 不需要理解
  onAttach(entity) { /* ... */ },
  onUpdate(dt) { /* ... */ },
});
```

- `schema` 字段是**唯一事实来源**：JSON Schema（校验）、TypeScript 类型（生成）、Inspector 面板（MCP `component.get_schema`）、存档序列化全部由它派生。**不允许另写一份类型定义。**
- 不在 `schema` 里的内部状态不允许被场景文件引用，也不参与序列化。
- 运行时动态添加的组件同样受 Schema 约束。

### 5. 脚本的加载与约束

- 脚本必须是 ESM 模块，通过**项目清单注册**（或约定目录自动发现），不允许运行时 `eval` / 动态拼接代码。
- **脚本里禁止出现平台专有 API**（`wx.*` / `tt.*` / `document.*` / `window.*`）。`vento validate` 做静态检查，违规直接报错。
- 脚本只能依赖：Runtime Core 公开 API、Platform Services 接口、自身项目的其他脚本。
- 脚本不得直接读写项目文件（那是 Project API 的事）。

### 6. 项目清单 `vento.project.json`

```json
{
  "vento": "0.1",
  "id": "wuxia-village",
  "name": "江南小镇",
  "entry": { "uid": "s0001", "path": "scenes/main.scene.json" },
  "platforms": {
    "web": { "minFeatureLevel": 0 },
    "wechat": { "backend": "auto", "subpackages": ["bundles/chapter1.bundle.json"] },
    "douyin": { "backend": "webgl2" }
  },
  "services": ["account", "ads", "update", "remote-assets"],
  "quality": { "targetFPS": 60 }
}
```

- `platforms.*` 允许按平台覆盖后端选择与 Feature Level 下限（**但不覆盖能力检测本身**）。
- `services` 声明项目依赖的平台服务。`vento build --platform X` 时校验该平台是否满足，缺失则报错并列出清单。

## 理由

- 唯一布局让 AI Agent 的经验可跨项目复用，也让工具链无需配置。
- UID 双轨解决了"AI 批量改路径"的高频破坏场景。
- 规范化 JSON 让 diff 审查与操作回滚真正可用。
- `defineComponent({ schema })` 把"数据驱动"和"代码驱动"统一到一份契约上，避免了双份维护（这也正是 ADR-0005 要解决的问题在组件层的落地）。

## 后果

### 正面

- AI 可以从空项目稳定地创建游戏，不需要每次重新发明结构。
- 项目文件 diff 干净，操作日志与回滚可审查。
- 组件属性单一事实来源，Inspector / MCP / 校验 / 存档全部自动一致。

### 负面 / 代价

- 目录约定是刚性的，特殊项目可能需要变通（通过项目清单声明扩展，而不是破坏约定）。
- 规范化 JSON 序列化器必须自己实现或严格配置，不能随手 `JSON.stringify`。
- UID 机制需要一张 UID ↔ path 映射表并纳入版本管理，引入额外文件（`.vento/uids.json`）。
- 导入产物纳入版本管理会增大仓库体积（可用 LFS）。

### 风险与缓解

| 风险 | 缓解 |
|---|---|
| AI 直接手改项目文件绕过 Project API | AGENTS.md 红线禁止；`vento validate` 检测非规范化格式与非一致 UID |
| 约定过死，特殊需求无法表达 | 允许在项目清单中声明 `extensions` 目录，但必须登记用途 |
| UID 与 path 不一致导致加载失败 | 校验时以 UID 为准并给出修复命令；提供 `vento fix-refs` |
| Schema 声明与实现漂移 | 组件注册时校验 schema 与实现的一致性（如 schema 里没有的字段不允许出现在序列化结果里） |

## 待验证项

- 规范化 JSON 序列化器的具体规则（key 顺序来源、数字格式）。
- UID 生成算法与冲突处理。
- 导入产物纳入版本管理的体积影响与 LFS 策略。
- 大型项目（上千资源）的校验性能。
