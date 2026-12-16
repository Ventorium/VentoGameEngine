# @ventogame/rpg

武侠回合制 RPG 的业务框架核心。本包是**纯逻辑业务层**：只依赖 `@ventogame/core` 的错误与基础语义，
不依赖 Runtime Core 主循环、平台 API、图形、输入、音频、网络、外部存储、定时器、随机数或系统时间。
所有状态都是可 JSON 序列化的普通对象，所有推进都是确定性的纯函数或显式状态机调用。

## 依赖方向

```
@ventogame/core  ←  @ventogame/rpg  ←  examples/rpg-headless
```

- 允许的导入只有 `@ventogame/core` 与包内相对路径。
- 不修改 Runtime Core，不反向依赖渲染器、平台服务、渠道适配器或宿主环境。

## 目录结构

```
packages/rpg/
  package.json
  tsconfig.json
  README.md
  src/
    index.ts        入口 barrel
    types.ts        公共类型与数据定义
    validate.ts     通用输入/定义校验与 EngineError 构造
    tilemap.ts      瓦片地图（正交/等距投影）、A* 寻路、PathWalker 逐格移动
    character.ts    角色定义/状态、属性派生、升级、金币、状态加成
    inventory.ts    物品目录、背包、堆叠、使用消耗品、装备/卸下
    skill.ts        技能目录校验
    dialogue.ts     对话图、条件求值、效果执行、打字机会话
    quest.ts        任务目录、任务日志、事件驱动进度、交付与奖励
    combat.ts       独立回合制战斗状态机、确定性 RNG、敌方 AI
    save.ts         版本化确定性存档、严格读档校验、内存存储接口
    game.ts         RpgGame 门面（探索/交互/对话/战斗/任务/背包/存读档）
    data.ts         武侠示例数据 createWuxiaSampleDefs()
```

## 对外 API 概览

入口：`packages/rpg/src/index.ts`。所有定义校验失败抛 `EngineError('INVALID_ARGUMENT')`，
`details.path` 指向出错字段，`hint` 为非空修复提示；非法状态转换抛 `INVALID_STATE`，未知 id 抛 `NOT_FOUND`。

### 地图与移动（tilemap.ts）

- `createTileMap(def)` / `TileMap.fromDef(def)`：校验并构建 `TileMap`。
- 投影：`ortho`（默认 32×32）与 `iso`（默认 64×32，`elevationStep` 可选）。
- 坐标：`gridToWorld(point)`、`worldToGrid(wx, wy, elevation?)`。正交按格子中心 `(x+0.5)*tw`；
  等距 `((x-y)*tw/2, (x+y)*th/2)` 并减去 `elevation * elevationStep`。`worldToGrid` 不检查地图越界。
- 查询：`isInBounds`、`tileAt`、`tileTypeIndexAt`、`isWalkable`、`elevationAt`、`markerAt`、`markerById`、`neighbors`。
- `findPath(start, goal, options?)`：A* 寻路；4 向（默认）或 8 向（禁止穿角）；代价 1（直）/14（斜），
  启发式为八方向距离；确定性 tie-break（f → h → y → x）；返回包含起点与终点的路径，不可达返回 `null`。
- `PathWalker`：`setPath` 校验起点/连续性/可通行/禁止穿角；`step()` 返回 `{ kind: 'moved' | 'blocked' | 'idle', ... }`；
  另有 `followPath`、`followRemaining`、`steps`、`position`、`remainingPath`、`isMoving`、`clearPath`。
- 地图标记 `MapMarker`：`npc` / `enemy` / `interactable` / `exit`，必须位于可行走格，id 全局唯一。

### 角色与物品（character.ts / inventory.ts / skill.ts）

- `createCharacter(def, items)`、`deriveCharacterStats(character, items)`、
  `clampCharacterVitals`、`expToNextLevel(level) = level * 100`、`grantExperience`、`changeGold`、
  `addStatusMod`、`removeStatusMod`、`validateCharacterState`、`validateCharacterDef`、`validateStatusMods`。
- 属性派生：`baseStats + 装备 bonuses + 状态 mods`，`maxHp` 最低 1，其余最低 0；当前 hp/mp 钳制到上限。
- `validateItemCatalog`、`createInventory(capacity)`、`validateInventoryState`、`countItem`、`hasItem`、
  `addItem`、`removeItem`、`useItem`、`equipItem`、`unequipItem`、`isInventoryFull`。
- 槽位：`weapon` / `armor` / `accessory`。默认堆叠上限：装备 1，其他 99（可在定义中指定 `stackLimit`）。
- `validateSkillCatalog`：技能类型 `damage` / `heal`，目标 `enemy` / `all-enemies` / `self`，
  `heal` 只能对自身，`power` 对治疗 ≥ 1、伤害 ≥ 0，冷却默认 0。

### 对话（dialogue.ts）

- 图定义 `DialogueGraphDef`：`id`、`start`、`textSpeedMs?`、节点 `id/speaker/text/next?/choices?/onEnter?/end?`。
  选项 `id?/text/next?/condition?/effects?`；选项节点不可同时设置 `next` 或 `end`。
- 条件 `DialogueCondition`：`flag` / `var` / `hasItem` / `quest` / `questReady` / `gold` / `allOf` / `anyOf` / `not`。
- 效果 `DialogueEffect`：`setFlag` / `setVar` / `addVar` / `addGold` / `spendGold` / `giveItem` / `removeItem` /
  `startQuest` / `completeQuest`。纯变量效果可由默认 host 执行；状态型效果必须由宿主通过 `applyEffects` 提供。
- `DialogueSession`：构造时执行起始节点 `onEnter`；`advance(deltaMs)` 按固定速度推进打字机；
  非选项节点文字完整后再次 `advance` 才跳转/结束；选项节点只显示文字，`choose(index)` 要求文字已完整，
  未完整抛 `INVALID_STATE`，条件不满足/越界抛 `INVALID_ARGUMENT`。`skip()` 立即完成当前文字。
  `view()` 返回 `DialogueView`，`serialize()` / `DialogueSession.restore(graph, snapshot, options?)` 支持恢复。

### 任务（quest.ts）

- 目录 `QuestCatalog`：目标类型 `collect` / `kill` / `talk` / `reach`；奖励归一化 `{ exp, gold, items }`；
  前置任务必须存在且不能自引用或成环。
- `createQuestLog`、`getQuestStatus`、`getQuestProgress`、`isQuestReady`、`canAcceptQuest`、`acceptQuest`、
  `applyQuestEvent`、`completeQuest`、`claimQuestReward`、`failQuest`、`validateQuestLogState`。
- 状态：`inactive → active → completed | failed`。事件只推进 `active` 任务，进度封顶到 target；
  `applyQuestEvent` 返回 `{ log, deltas, newlyReady }`（纯函数，不修改入参）。
- `completeQuest` 对已完成任务幂等（`changed: false`）；`claimQuestReward` 只发一次，第二次返回 `reward: null`；
  未完成或未接取抛 `INVALID_STATE`。

### 战斗（combat.ts）

- 独立状态机，不依赖地图/角色对象：`CombatEngine.create(setup)`、`CombatEngine.restore(snapshot, context)`。
- 初始 setup：`id`、`party`、`enemies`、`skills`、`items?`、`inventory?`、`rewards?`、`critRate?`、`seed?`、`allowFlee?`。
- 状态 `CombatState`：`id`、`status`（`active|victory|defeat|fled`）、`round`、`order`、`turnIndex`、
  `currentActorId`、`combatants`、`inventory`、`log`、`rngState`、`critRate`、`allowFlee`、`rewards`、`rewardsClaimed`。
- 回合：每轮按存活单位 `speed` 降序、id 升序排序；行动结束检查胜负并推进到下一个存活行动者。
- 行动：`attack` / `skill` / `item` / `defend` / `flee`。`actorId` 省略时默认当前行动者。
- 公式：
  - 普攻伤害 `max(1, attack - defense)`；
  - 单体/AOE 技能伤害 `max(1, attack + power - defense)`（AOE 按敌方阵容顺序命中全部存活敌人）；
  - 暴击率 `critRate > 0` 时使用确定性 RNG（mulberry32），暴击伤害 `max(1, floor(damage * 1.5))`；
  - 防御中受到的伤害 `max(1, floor(damage / 2))`（先计算暴击再减半），在自身下个回合开始时解除；
  - 治疗 `max(1, power)`（钳制到 maxHp）；技能消耗 MP，冷却在自身下个回合开始递减；
  - 战斗物品仅队伍成员可用，消耗战斗背包；无效果/未持有/非消耗品/敌方使用均拒绝；
  - 逃跑：`allowFlee` 为 true 确定性成功，否则 `INVALID_STATE`。
- 敌方 AI：HP 低于一半且治疗可用时优先治疗；否则选可用的最高伤害技能（同威力取 skillIds 中靠前者）；
  都不可用则普攻；目标为当前 HP 最低的存活队伍成员（同 HP 按 id 升序）。
- 结算：胜利可 `claimRewards()` 一次（第二次返回 `null`，非胜利抛 `INVALID_STATE`）；
  失败/逃跑无奖励。`serialize()` 快照可恢复并继续，恢复时严格校验顺序/回合/数值/引用/日志。
- 确定性 RNG：`nextRandom(state)`、`rollCrit(state, critRate)`；种子存于状态，首回合默认 seed=1。

### 存档（save.ts）

- `RPG_SAVE_VERSION = 1`；`RpgSaveState = { player, inventory, mapId, position, quests, dialogue, worldFlags, rngState }`
  （`version` 由 `RpgSaveData` 承载）。
- `stableStringify(value)`：键按字典序递归排序、保留数组顺序；拒绝非有限数字、`undefined`、函数、symbol、循环引用。
- `createSave(state, context?)`、`loadSave(json, context?)`、`validateSaveState(state, context?)`：
  严格校验版本（仅 1）、顶层字段完整且无未知字段、类型/范围/引用；上下文可校验物品、技能、任务、地图可通行性。
- 存档不包含时间戳/随机数，相同状态字节级一致；不支持战斗中或对话中的存档（由门面拒绝）。
- `SaveStorage` 接口与 `MemorySaveStorage`（`get/set/remove/has/keys`，keys 排序）。

### RPG 门面（game.ts）

- `new RpgGame(defs, options?)`：`defs` 包含地图、起点、玩家、背包容量/初始物品、物品/技能/敌人/NPC/任务/对话定义；
  `options` 可提供 `seed`、`textSpeedMs`、`save`。
- 主要方法：`getState`、`save()`、`load(json)`、`findPath`、`moveTo(target, { allowDiagonal?, stopOnInteract? })`、
  `interact(markerId)`、`advanceDialogue(deltaMs?)`、`chooseDialogue(index)`、`skipDialogue()`、
  `acceptQuest`、`turnInQuest`、`applyQuestEvent`、`giveItem`、`equip`、`unequip`、`useItem`、
  `startCombat(encounterId)`、`combatAction(input)`、`performEnemyAction()`、`endCombat()`。
- 主要只读访问器：`player`、`inventory`、`position`、`mapId`、`questLog`、`dialogueVariables`、`worldFlags`、
  `rngState`、`derivedStats`、`currentMap`、`markers`、`events`、`isCombatActive`、`isDialogueActive`、
  `combatState`、`activeCombat`、`dialogueView`。所有访问器返回克隆，不泄露内部状态。
- 关键语义：
  - `moveTo` 在每一步检查到达的 marker 并触发 reach 任务事件/记录 `reachedMarkers`；`stopOnInteract` 默认 true，
    遇到第一个 marker 即停止并返回 `arrived: false`；`questOutcome` 返回本次移动产生的任务进度增量与自动完成奖励。
  - `interact` 要求与 marker 曼哈顿距离 ≤ 1；NPC 启动对话、敌人启动战斗、可交互物/出口返回信息；
    已击败敌人返回 `{ kind: 'none', reason: 'already_defeated' }`。
  - `endCombat` 同步玩家 hp/mp 与战斗后背包、rngState；胜利发放奖励一次并设置 `worldFlags["defeated:<markerId>"]`，
    触发 kill 任务事件；战败/逃跑不发奖励。奖励发放失败（如背包满）时整体拒绝且不部分修改状态。
  - 对话/战斗期间拒绝 `moveTo`、`interact`、装备、物品、任务接取/交付与 `save()`。
  - 对话效果在克隆草稿上原子执行；`startQuest` 效果对已激活/已完成任务幂等；`completeQuest` 效果完成并立即领奖。
  - 自动完成任务：任务 `autoComplete: true` 时目标就绪后立即完成并发放奖励（只一次）；手动 `turnInQuest`
    对已完成任务幂等返回 `{ completed: false, reward: null }`。
  - 事件日志 `RpgEvent`：`moved`、`reached`、`dialogue_started`、`dialogue_node`、`dialogue_ended`、
    `quest_accepted`、`quest_progress`、`quest_completed`、`quest_reward`、`level_up`、`item_gained`、`item_removed`、
    `item_equipped`、`item_unequipped`、`item_used`、`gold_changed`、`combat_started`、`combat_action`、
    `combat_ended`、`interact`、`save_created`、`save_loaded`。

### 示例数据（data.ts）

- `createWuxiaSampleDefs()`：8×6 等距村庄地图 `village`（草地/水/小径）、玩家 `hero`（3 个技能、初始布衣与金疮药）、
  山贼 `bandit`、村长/药师 NPC、对话 `elder-dialogue` / `herbalist-dialogue`、任务 `bandit-trouble` / `herb-run`。
- `WUXIA_SAMPLE_POINTS`：`start (0,0)`、`elder (3,2)`、`bandit (5,4)`、`herbalist (6,4)`、`herbField (0,5)`。
- 数据以 TypeScript 定义形状表达（本阶段未新增 specs/JSON Schema；后续可把本包定义提升为 Schema 单一事实来源）。

## 证据级别与边界

- **纯逻辑 / Headless**：所有测试与示例在 Bun 进程内直接运行，无真实渲染、无平台 API、无音频、无网络、无真实 UI。
- 无平台/渠道/后端名称与分支；无浏览器/小游戏/Node 专有存储调用；无真实耗时或性能结论。
- 随机性仅来自状态中的确定性种子；时间推进只接受显式 `deltaMs` 参数。

## 本地验证

```bash
export PATH="$HOME/.bun/bin:$HOME/.cargo/bin:$PATH"
bunx tsc -p packages/rpg/tsconfig.json --noEmit
bun test tests/rpg-*.test.ts
bun run examples/rpg-headless/main.ts
```

说明：根 `tsconfig.json` 与根 `package.json` 的 P4 集成项（`@ventogame/rpg` paths/脚本/文档）由协调方统一登记；
本包测试与示例当前通过相对路径导入 `packages/rpg/src/index.ts`。

## 已知限制与后续

- 尚未接入渲染层（瓦片/角色/文字动画）、真实输入、音频与平台存储适配器；`TileMap` 只提供逻辑坐标和投影计算。
- 存档目前为 JSON 文本 + `MemorySaveStorage`；真实持久化需由平台服务实现 `SaveStorage`。
- 对话与任务数据仍用 TS 定义形状；后续需要提升为 JSON Schema 并与 Project API 对齐。
- 战斗系统当前为单方 1 人/多敌人、单段技能、固定公式；装备/状态在战斗前派生，不具备战斗中更换装备或复杂状态。
- 无 PvP、无多角色切换、无技能动画事件时间轴；无性能基准数据（本阶段不做性能结论）。
