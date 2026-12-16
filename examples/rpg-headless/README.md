# 武侠 RPG Headless 全流程示例

基于 `@ventogame/rpg` 的可运行 Headless 示例，不依赖渲染、输入、音频、网络与平台 API。
脚本用固定种子与固定动作序列驱动完整业务闭环：**探索 → 对话 → 战斗 → 奖励 → 存档 → 读档 → 后续任务**，
输出确定性 JSON 摘要或人类可读摘要。

## 运行

```bash
export PATH="$HOME/.bun/bin:$HOME/.cargo/bin:$PATH"

# 人类可读摘要
bun run examples/rpg-headless/main.ts

# 确定性 JSON（同一进程/不同进程两次输出字节级一致）
bun run examples/rpg-headless/main.ts --json
```

- 只接受 `--json` 选项；未知选项打印错误到 stderr 并以退出码 1 结束。
- 成功时退出码为 0。
- 该示例通过相对路径导入 `packages/rpg/src/index.ts`（根 tsconfig 的 `@ventogame/rpg` 注册由协调方统一完成）。

## 流程

1. **探索**：从 `village` 起点 `(0,0)` 用 A* 寻路移动到村长 `(3,2)`（5 步），到达 `village-elder` 标记。
2. **对话（村长）**：启动 `elder-dialogue`，推进打字机（采样字符可见数）、`skip` 完成文字、进入选项，
   选择「愿往！」接取任务 `bandit-trouble`（`met_elder` 标志 + 任务状态 `active`）。
3. **探索**：移动到山贼营地 `(5,4)`（4 步），到达 `bandit-camp`。
4. **战斗**：交互触发 `bandit-camp` 战斗，脚本化执行 6 轮：单体技能 → 防御 → 使用金疮药 → 普攻 → 技能 → 普攻；
   敌方每回合由确定性 AI 行动。第 6 轮胜利，玩家剩余 HP 42、MP 18。
5. **奖励**：`endCombat` 结算：经验 +50、金币 +30、铁剑 ×1、金疮药 ×2；`bandit-trouble` 击杀目标进度 1/1。
6. **对话（药师）**：移动到药师 `(6,4)`（1 步），启动 `herbalist-dialogue`；选项条件实时求值：
   `ask` 可用、`ask-elder` 因 `met_elder` 可用、`ask-reward` 因任务未完成禁用、`leave` 可用；
   选择 `ask` → 获得金疮药 ×1、设置 `met_herbalist` / `herb_gift`，并推进对话目标 1/1。
7. **交付任务**：回到村长交付 `bandit-trouble`：经验 +60（升级到 2 级）、金币 +40、玉佩 ×1；
   再次交付幂等返回无奖励。
8. **装备**：依次装备铁剑（武器）、布衣（护甲）、玉佩（饰品），派生属性变为
   `maxHp 75 / maxMp 33 / attack 17 / defense 7 / speed 11`。
9. **存档 / 读档**：`save()` 输出版本 1 的规范化 JSON（815 字节）；验证 JSON 往返相等、
   在新 `RpgGame` 实例中读档后状态一致；读档后接取 `herb-run`，移动到药圃 `(0,5)`（6 步）触发
   reach 目标自动完成并发放奖励（经验 +20、金币 +15、气元丹 ×1）；再次交付无奖励。
10. **输出**：摘要与 `--json` 包含 `exploration / dialogue / quests / combat / rewards / equipment / save / postLoad / finalState`。

## 预期输出摘要（人类可读）

```
Wuxia RPG Headless Scenario
seed: 20261216
exploration start: (0, 0)
move to elder: steps=5 arrived=true pos=(3, 2)
elder dialogue: nodes=start -> offer -> accept choice="愿往！"
quest accepted: bandit-trouble status=active
move to bandit: steps=4 reached=bandit-camp
combat: order=hero -> bandit-camp rounds=6 status=victory hp=42
combat rewards: exp=50 gold=30 items=iron-swordx1, healing-salvex2
herbalist dialogue: nodes=start -> advice choices=ask:on ask-elder:on ask-reward:off leave:on
quest turn-in: bandit-trouble completed=true rewardGold=40 repeatReward=none
equipment: weapon=iron-sword, armor=cloth-robe, accessory=jade-pendant stats={"maxHp":75,"maxMp":33,"attack":17,"defense":7,"speed":11}
save: version=1 bytes=815 roundTrip=true loadedMatch=true
post-load: quest=completed accepted=active moveSteps=6 reached=herb-field rewardClaimed=true
post-load player: level=2 exp=30 gold=95 hp=70 mp=28
```

> 字节数与字面值以当前实现为准，验收测试 `tests/rpg-headless-acceptance.test.ts` 会实际运行两次并比对字节级一致性。

## 证据级别

- **Headless / 纯逻辑**：在 Bun 进程中直接执行，不创建窗口、不渲染瓦片或文字、不播放音频、不访问平台/渠道 API、不访问网络或文件存储。
- 仅输出到 stdout/stderr，退出码由 `process.exitCode` 控制；其他模块代码不使用宿主全局对象。
- 无性能数据声明；所有结果来自内存状态与确定性随机种子。

## 文件

- `main.ts`：导出 `runScenario()`、`formatSummary(result)`、`parseExampleArgs(argv)` 和结果类型；
  仅在 `import.meta.main` 时读取命令行并输出。导入该文件不会执行场景。

## 限制与后续

- 无渲染层与真实 UI 交互；文字逐字显示仅为逻辑可见字符数，不含动画/字体/排版。
- 无真实平台存档；`save()` 只产生 JSON 字符串，示例不写文件。
- 示例动作序列为硬编码脚本（用于验证多轮战斗、物品、防御、对话分支、任务与读档确定性），不是通用 AI 或玩家输入。
- 后续可将该流程接入真实渲染/输入层与平台适配器（属于其他 P4 子任务）。
