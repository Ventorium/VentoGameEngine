# ADR-0032：P4 武侠 RPG 业务框架（`@ventogame/rpg`）与 2D 帧动画

- 状态：已生效
- 日期：2026-12-16
- 相关：[00-overview.md](../architecture/00-overview.md)、[09-project-structure.md](../architecture/09-project-structure.md)、[ADR-0022](0022-2d-camera-and-sprite-batch.md)、[ADR-0030](0030-p3-environment-system.md)

## 背景

P4 要求验证回合制武侠 RPG，同时保持引擎通用：RPG 业务代码不得进入 Runtime Core。需要可独立测试、确定性、可存档的业务框架，覆盖探索瓦片地图/寻路、NPC 对话、任务、回合制战斗独立状态机、背包/装备、存档，并以 Headless 全流程回归演示探索→对话→战斗→奖励→存档；渲染层还需要可复用的 TileMap/Isometric 与 2D 角色帧动画能力。

## 决策

### 1. 业务包 `@ventogame/rpg`（Runtime Core 之上）

- 依赖仅 `@ventogame/core`（错误/通用类型）；纯 TypeScript、确定性、无 DOM/Node/平台/图形/输入/音频/网络/fs/定时器/wall clock/随机（战斗/随机使用注入确定性 seed 或纯确定性推导）；所有业务状态可 JSON 序列化。
- 数据驱动定义（普通 JSON 形状 + 校验函数；`INVALID_ARGUMENT` 带 `details.path`/hint，非法输入不部分修改；Schema 化留待后续）：
  - **TileMap/寻路**：正交/等距投影（`gridToWorld`/`worldToGrid`、tileWidth/tileHeight/elevationStep），A* 4/8 向（禁止穿角、整数代价、确定性 tie-break、返回含起终点路径），`PathWalker` 固定步进移动不穿障碍；通用逻辑不依赖渲染。
  - **角色/背包/装备/技能**：基础属性 + 装备 + 状态 mods 派生并钳制 hp/mp；`grantExperience` 升级公式；背包容量/堆叠/装备槽/替换回包/消耗品；错误不部分修改；可序列化。
  - **对话**：数据驱动对话图（节点/选项/条件/效果），安全解释器（无 eval；条件 `flag/var/hasItem/quest/questReady/gold/allOf/anyOf/not`、效果受控集合）；`DialogueSession` 确定性打字机按 `deltaMs` 推进/跳过、文字完整后才可选择、条件选项过滤、宿主 `applyEffects` 拒绝未支持状态型效果（`INVALID_STATE`）、可序列化/恢复。
  - **任务**：任务目录校验（目标 `collect/kill/talk/reach`、前置/自引用/环检测）；日志 `inactive → active → completed | failed`；事件驱动进度封顶、`completeQuest` 幂等、`claimQuestReward` 只发一次。
  - **回合制战斗（独立状态机）**：`CombatEngine.create/restore`，不依赖主循环；每轮存活单位按 `speed` 降序、id 升序；行动 `attack/skill/item/defend/flee`；确定性伤害/治疗/防御/暴击（注入 mulberry32 seed）；技能 MP/冷却在自身回合处理；敌方 AI 确定性（低血治疗优先→最高威力技能→普攻，目标最低 HP 同 HP 按 id）；胜负/逃跑、奖励只结算一次；非法行动抛错且不改变状态；可快照恢复。
  - **存档**：`RPG_SAVE_VERSION=1`；稳定 JSON 序列化（键递归排序、拒绝 NaN/Infinity/undefined/函数/循环、无时间戳/随机）；`loadSave` 严格校验版本/字段集合/类型/范围/上下文引用，损坏或截断拒绝且不修改当前状态；`SaveStorage` 抽象 + `MemorySaveStorage`（真实平台持久化由平台服务实现）。
  - **门面 `RpgGame`**：编排探索/寻路/交互/对话/战斗/任务/装备/存档；访问器返回克隆；战斗/对话期间禁止探索/装备/任务/存档；战斗胜利结算原子（hp/mp/背包/rng/worldFlags/奖励只发一次/击杀事件，背包满整体失败不部分修改）；`load` 失败不修改当前状态；事件日志/奖励结果结构化供上层消费（不接广告/平台服务）。
- **Headless 示例**：`examples/rpg-headless/main.ts`（`runScenario`/`formatSummary`/`--json`/`--help`）内置武侠样例（8×6 等距村庄、hero/bandit、村长/药师、任务/物品/技能），确定性执行探索寻路 → 对话打字机/分支/任务接受 → 多轮回合制战斗 → 奖励（exp/gold/items/任务进度）→ 装备 → 存档（815 bytes）→ 读档一致 → 读档后继续任务/移动/领奖；两次 `--json` 字节一致（30517 bytes）。`tests/rpg-*.test.ts` 168 项，纯核心等级 1。
- **限制**：仅逻辑/Headless，无瓦片/角色/文字真实 GPU 渲染与输入/音频/平台存储；当前单人 vs 敌方阵容与单段技能公式；示例动作序列硬编码；数据形状尚未提升为 `specs/` Schema。

### 2. 2D 帧动画（`@ventogame/renderer-2d`）

- 新增纯 TS 确定性 `SpriteAnimation`（`packages/renderer-2d/src/sprite-animation.ts`，别名 `SpriteAnimator`）：数据驱动 clip（名称/帧 `uvRect`/`durationMs`/可选 `event`、`loop`、`playbackRate`、`loopStartIndex`），规范化/冻结/校验（`uvRect∈[0,1]`、duration>0、名称唯一、未知字段拒绝，错误 `INVALID_ARGUMENT`/`NOT_FOUND` 带 path/hint）。
- 完全由 `update(deltaMs)` 手动推进（无 wall clock/定时器/随机）；精确帧边界；非循环完成停在最后一帧且不再触发事件；循环支持 `loopStartIndex`、周期数学处理大 delta；单次 update 事件上限 65536 防失控；事件只在 `update` 进入带事件帧时触发（初始进入不触发），按时间顺序收集、每轮机重复；事件仅为字符串，业务伤害/音效由调用方处理；`play/pause/resume/stop/setSpeed/restart`；`toSprite(baseSprite)` 复用 `SpriteBatch` 校验返回替换 `uvRect` 的新 Sprite 不修改输入。
- 不依赖 GPU/设备/图集/业务；`tests/renderer-2d-sprite-animation.test.ts` 30 项 + Null 设备 `SpriteBatch` 集成（renderer-2d 共 70 项）。
- 限制：无混合/交叉淡入、骨骼/反向播放/ping-pong、根运动、动画图/UI 状态机、事件参数、运行时状态 `clone/toJSON`。

## 证据等级与后续

- 本切片全部测试为等级 1（纯核心单测 + Headless 示例 + Null 设备），**不代表真实浏览器像素/真机渲染/性能**。
- TileMap/文字渲染模块的 fake/Null 测试见 ADR-0034；真实浏览器 RPG 渲染 Demo 待后续切片（需真实驱动验证瓦片/字形方向与双后端一致性）。
