/**
 * Headless 全流程示例：探索 → 对话 → 战斗 → 奖励 → 存档 → 读档 → 后续任务。
 *
 * 运行：
 *   bun run examples/rpg-headless/main.ts           # 可读摘要
 *   bun run examples/rpg-headless/main.ts --json    # 结构化 JSON
 *
 * 纯逻辑、固定 seed、无平台/定时器/随机/真实时间；输出确定性可逐字节比较。
 */

import {
  RpgGame,
  WUXIA_SAMPLE_POINTS,
  createWuxiaSampleDefs,
  loadSave,
  stableStringify,
} from '../../packages/rpg/src/index';
import type {
  CharacterState,
  CombatActionOutcome,
  CombatLogEvent,
  DialogueResult,
  DialogueView,
  GridPoint,
  InventoryState,
  MoveResult,
  QuestReward,
  QuestTurnInResult,
  RpgGameState,
  RpgSaveState,
} from '../../packages/rpg/src/index';

export interface ScenarioDialogueSummary {
  readonly graphId: string;
  readonly nodesVisited: readonly string[];
  readonly choiceScreens: readonly {
    readonly nodeId: string;
    readonly choices: readonly { readonly index: number; readonly id?: string; readonly text: string; readonly enabled: boolean }[];
  }[];
  readonly chosen: readonly {
    readonly nodeId: string;
    readonly choiceIndex: number;
    readonly choiceText: string;
    readonly nextNodeId: string;
  }[];
  readonly typewriterSamples: readonly {
    readonly nodeId: string;
    readonly visibleChars: number;
    readonly textLength: number;
    readonly visibleText: string;
    readonly textComplete: boolean;
  }[];
  readonly result: DialogueResult;
}

export interface ScenarioCombatActionSummary {
  readonly round: number;
  readonly actorId: string;
  readonly actionType: CombatActionOutcome['actionType'];
  readonly status: string;
  readonly events: readonly CombatLogEvent[];
}

export interface ScenarioResult {
  readonly scenario: 'wuxia-rpg-headless';
  readonly seed: number;
  readonly exploration: {
    readonly start: GridPoint;
    readonly toElder: MoveResult;
    readonly toBandit: MoveResult;
    readonly toHerbalist: MoveResult;
    readonly backToElder: MoveResult;
  };
  readonly dialogue: {
    readonly elder: ScenarioDialogueSummary;
    readonly herbalist: ScenarioDialogueSummary;
  };
  readonly quests: {
    readonly accepted: {
      readonly questId: string;
      readonly status: string;
      readonly progress: Record<string, number>;
    };
    readonly afterCombat: {
      readonly questId: string;
      readonly status: string;
      readonly progress: Record<string, number>;
      readonly ready: boolean;
    };
    readonly afterHerbalist: {
      readonly questId: string;
      readonly status: string;
      readonly progress: Record<string, number>;
      readonly ready: boolean;
    };
    readonly turnedIn: QuestTurnInResult;
    readonly turnedInRepeat: QuestTurnInResult;
  };
  readonly combat: {
    readonly encounterId: string;
    readonly enemyId: string;
    readonly order: readonly string[];
    readonly actions: readonly ScenarioCombatActionSummary[];
    readonly rounds: number;
    readonly status: string;
    readonly log: readonly CombatLogEvent[];
    readonly playerHp: number;
    readonly playerMp: number;
  };
  readonly rewards: {
    readonly combat: QuestReward | null;
    readonly combatDeltas: readonly { readonly questId: string; readonly objectiveId: string; readonly progress: number; readonly target: number }[];
    readonly combatAutoCompleted: readonly string[];
    readonly quest: QuestReward | null;
    readonly autoCompletedFirst: readonly string[];
  };
  readonly equipment: {
    readonly equipped: readonly {
      readonly itemId: string;
      readonly slot: string;
      readonly previousItemId: string | null;
      readonly stats: {
        readonly maxHp: number;
        readonly maxMp: number;
        readonly attack: number;
        readonly defense: number;
        readonly speed: number;
      };
    }[];
    readonly stats: {
      readonly maxHp: number;
      readonly maxMp: number;
      readonly attack: number;
      readonly defense: number;
      readonly speed: number;
    };
  };
  readonly save: {
    readonly version: number;
    readonly byteLength: number;
    readonly roundTripEqual: boolean;
    readonly loadedStateMatches: boolean;
    readonly json: string;
  };
  readonly postLoad: {
    readonly acceptedQuestId: string;
    readonly acceptedStatus: string;
    readonly moveToHerbField: MoveResult;
    readonly questStatus: string;
    readonly questCompleted: boolean;
    readonly rewardClaimed: boolean;
    readonly repeatTurnIn: QuestTurnInResult;
    readonly player: CharacterState;
    readonly inventory: InventoryState;
    readonly gold: number;
  };
  readonly finalState: RpgGameState;
}

function assertDialogue(result: { readonly kind: string }): asserts result is { readonly kind: 'dialogue'; readonly view: DialogueView; readonly dialogueId: string; readonly npcId: string; readonly markerId: string } {
  if (result.kind !== 'dialogue') {
    throw new Error(`expected dialogue interaction, got ${result.kind}`);
  }
}

function assertCombat(result: { readonly kind: string }): asserts result is { readonly kind: 'combat'; readonly combat: { readonly order: readonly string[]; readonly status: string } } {
  if (result.kind !== 'combat') {
    throw new Error(`expected combat interaction, got ${result.kind}`);
  }
}

function runElderDialogue(game: RpgGame): ScenarioDialogueSummary {
  const interact = game.interact('village-elder');
  assertDialogue(interact);
  const nodesVisited: string[] = [interact.view.nodeId];
  const typewriterSamples: ScenarioDialogueSummary['typewriterSamples'][number][] = [];
  const choicesScreens: { nodeId: string; choices: readonly { index: number; id?: string; text: string; enabled: boolean }[] }[] = [];
  const chosen: { nodeId: string; choiceIndex: number; choiceText: string; nextNodeId: string }[] = [];

  let view: DialogueView = interact.view;
  const startTextLength = view.text.length;
  // 打字机分步推进：35ms @ 20ms/字 => 显示 1 个字。
  view = game.advanceDialogue(35);
  typewriterSamples.push({
    nodeId: view.nodeId,
    visibleChars: view.visibleChars,
    textLength: view.text.length,
    visibleText: view.visibleText,
    textComplete: view.textComplete,
  });
  // 继续推进直到全文显示完成。
  view = game.advanceDialogue(10_000);
  typewriterSamples.push({
    nodeId: view.nodeId,
    visibleChars: view.visibleChars,
    textLength: view.text.length,
    visibleText: view.visibleText,
    textComplete: view.textComplete,
  });
  if (!view.textComplete || view.visibleChars !== startTextLength) {
    throw new Error('elder start text did not complete');
  }
  // 文本完成后再次 advance 进入 next 节点（offer）。
  view = game.advanceDialogue(0);
  nodesVisited.push(view.nodeId);
  view = game.skipDialogue();
  choicesScreens.push({
    nodeId: view.nodeId,
    choices: view.choices.map((choice) => ({
      index: choice.index,
      ...(choice.id === undefined ? {} : { id: choice.id }),
      text: choice.text,
      enabled: choice.enabled,
    })),
  });
  // 选择“愿往！”（index 0）→ 进入 accept 节点，onEnter 效果启动任务并设置 flag。
  const chosenNodeId = view.nodeId;
  const chosenText = view.choices[0]?.text ?? '';
  view = game.chooseDialogue(0);
  nodesVisited.push(view.nodeId);
  chosen.push({
    nodeId: chosenNodeId,
    choiceIndex: 0,
    choiceText: chosenText,
    nextNodeId: view.nodeId,
  });
  view = game.skipDialogue();
  view = game.advanceDialogue(0);
  if (!view.finished || view.result === undefined) {
    throw new Error('elder dialogue did not finish');
  }
  return {
    graphId: view.graphId,
    nodesVisited,
    choiceScreens: choicesScreens,
    chosen,
    typewriterSamples,
    result: view.result,
  };
}

function runHerbalistDialogue(game: RpgGame): ScenarioDialogueSummary {
  const interact = game.interact('herbalist');
  assertDialogue(interact);
  const nodesVisited: string[] = [interact.view.nodeId];
  const typewriterSamples: ScenarioDialogueSummary['typewriterSamples'][number][] = [];
  const choicesScreens: { nodeId: string; choices: readonly { index: number; id?: string; text: string; enabled: boolean }[] }[] = [];
  const chosen: { nodeId: string; choiceIndex: number; choiceText: string; nextNodeId: string }[] = [];

  let view: DialogueView = interact.view;
  view = game.skipDialogue();
  typewriterSamples.push({
    nodeId: view.nodeId,
    visibleChars: view.visibleChars,
    textLength: view.text.length,
    visibleText: view.visibleText,
    textComplete: view.textComplete,
  });
  choicesScreens.push({
    nodeId: view.nodeId,
    choices: view.choices.map((choice) => ({
      index: choice.index,
      ...(choice.id === undefined ? {} : { id: choice.id }),
      text: choice.text,
      enabled: choice.enabled,
    })),
  });
  const chosenNodeId = view.nodeId;
  const chosenText = view.choices[0]?.text ?? '';
  view = game.chooseDialogue(0);
  nodesVisited.push(view.nodeId);
  chosen.push({
    nodeId: chosenNodeId,
    choiceIndex: 0,
    choiceText: chosenText,
    nextNodeId: view.nodeId,
  });
  view = game.skipDialogue();
  view = game.advanceDialogue(0);
  if (!view.finished || view.result === undefined) {
    throw new Error('herbalist dialogue did not finish');
  }
  return {
    graphId: view.graphId,
    nodesVisited,
    choiceScreens: choicesScreens,
    chosen,
    typewriterSamples,
    result: view.result,
  };
}

function runCombat(game: RpgGame): {
  readonly encounterId: string;
  readonly enemyId: string;
  readonly order: readonly string[];
  readonly actions: ScenarioCombatActionSummary[];
  readonly rounds: number;
  readonly status: string;
  readonly log: readonly CombatLogEvent[];
  readonly playerHp: number;
  readonly playerMp: number;
  readonly end: ReturnType<RpgGame['endCombat']>;
} {
  const combat = game.activeCombat;
  if (combat === null) throw new Error('combat did not start');
  const encounterId = combat.encounterId;
  const enemyId = combat.enemyId;
  const order = [...combat.state.order];
  const actions: ScenarioCombatActionSummary[] = [];

  let safety = 0;
  while (game.isCombatActive && safety < 30) {
    const state = game.combatState;
    if (state === null) break;
    if (state.status !== 'active') break;
    const round = state.round;
    const actorId = state.currentActorId;
    if (actorId === null) break;
    let outcome: CombatActionOutcome;
    if (actorId === game.player.id) {
      if (round === 1) {
        outcome = game.combatAction({ type: 'skill', skillId: 'swift-strike', targetId: 'bandit-camp' });
      } else if (round === 2) {
        outcome = game.combatAction({ type: 'defend' });
      } else if (round === 3) {
        outcome = game.combatAction({ type: 'item', itemId: 'healing-salve' });
      } else if (round === 4) {
        outcome = game.combatAction({ type: 'attack', targetId: 'bandit-camp' });
      } else if (round === 5) {
        outcome = game.combatAction({ type: 'skill', skillId: 'swift-strike', targetId: 'bandit-camp' });
      } else {
        outcome = game.combatAction({ type: 'attack', targetId: 'bandit-camp' });
      }
    } else {
      outcome = game.performEnemyAction();
    }
    actions.push({
      round,
      actorId: outcome.actorId,
      actionType: outcome.actionType,
      status: outcome.status,
      events: outcome.events,
    });
    safety += 1;
  }
  const beforeEnd = game.combatState;
  if (beforeEnd === null) throw new Error('combat state missing before end');
  if (beforeEnd.status === 'active') throw new Error('combat did not resolve');
  const rounds = beforeEnd.round;
  const status = beforeEnd.status;
  const log = beforeEnd.log;
  const playerHp = game.player.hp;
  const playerMp = game.player.mp;
  const end = game.endCombat();
  return {
    encounterId,
    enemyId,
    order,
    actions,
    rounds,
    status,
    log,
    playerHp,
    playerMp,
    end,
  };
}

export function runScenario(): ScenarioResult {
  const defs = createWuxiaSampleDefs();
  const game = new RpgGame(defs);
  const start = game.position;

  // 1. 探索：起点 → 村长。
  const toElder = game.moveTo(WUXIA_SAMPLE_POINTS.elder);

  // 2. 对话：村长（打字机推进 + 分支选择 + 接任务）。
  const elderDialogue = runElderDialogue(game);
  const acceptedProgress = game.questLog.quests['bandit-trouble'];
  if (acceptedProgress === undefined) throw new Error('quest bandit-trouble was not accepted');
  const accepted = {
    questId: 'bandit-trouble',
    status: acceptedProgress.status,
    progress: { ...acceptedProgress.progress },
  };

  // 3. 探索：村长 → 山贼营地。
  const toBandit = game.moveTo(WUXIA_SAMPLE_POINTS.bandit);
  const combatInteract = game.interact('bandit-camp');
  assertCombat(combatInteract);

  // 4. 回合制战斗（多轮：技能 / 防御 / 物品 / 攻击 + 敌方 AI 行动）。
  const combat = runCombat(game);
  const afterCombatProgress = game.questLog.quests['bandit-trouble'];
  if (afterCombatProgress === undefined) throw new Error('quest progress missing after combat');
  const afterCombat = {
    questId: 'bandit-trouble',
    status: afterCombatProgress.status,
    progress: { ...afterCombatProgress.progress },
    ready: false,
  };

  // 5. 探索：山贼营地 → 药师；对话推进对话任务目标。
  const toHerbalist = game.moveTo(WUXIA_SAMPLE_POINTS.herbalist);
  const herbalistDialogue = runHerbalistDialogue(game);
  const afterHerbalistProgress = game.questLog.quests['bandit-trouble'];
  const readyAfterHerbalist =
    afterHerbalistProgress !== undefined &&
    afterHerbalistProgress.status === 'active' &&
    (afterHerbalistProgress.progress['defeat-bandit'] ?? 0) >= 1 &&
    (afterHerbalistProgress.progress['consult-herbalist'] ?? 0) >= 1;
  const afterHerbalist = {
    questId: 'bandit-trouble',
    status: afterHerbalistProgress?.status ?? 'missing',
    progress: { ...(afterHerbalistProgress?.progress ?? {}) },
    ready: readyAfterHerbalist,
  };

  // 6. 返回村长，交付任务领取奖励（幂等验证重复交付）。
  const backToElder = game.moveTo(WUXIA_SAMPLE_POINTS.elder, { stopOnInteract: false });
  const turnedIn = game.turnInQuest('bandit-trouble');
  const turnedInRepeat = game.turnInQuest('bandit-trouble');

  // 7. 装备奖励物品并验证属性派生。
  const equipSword = game.equip('iron-sword');
  const equipRobe = game.equip('cloth-robe');
  const equipPendant = game.equip('jade-pendant');
  const equipment = {
    equipped: [equipSword, equipRobe, equipPendant].map((entry) => ({
      itemId: entry.itemId,
      slot: entry.slot,
      previousItemId: entry.previousItemId,
      stats: entry.stats,
    })),
    stats: game.derivedStats,
  };

  // 8. 存档并验证往返一致 / 新实例读档一致。
  const saveJson = game.save();
  const parsedSave = JSON.parse(saveJson) as { version?: unknown };
  const roundTrip: RpgSaveState = loadSave(saveJson);
  const roundTripEqual = stableStringify(roundTrip) === stableStringify(game.getState());
  const reloaded = new RpgGame(createWuxiaSampleDefs(), { save: saveJson });
  const loadedStateMatches = stableStringify(reloaded.getState()) === stableStringify(game.getState());

  // 9. 读档后继续：接取后续任务（前置已完成）→ 前往药圃自动交付。
  const acceptedSecond = reloaded.acceptQuest('herb-run');
  const postMove = reloaded.moveTo(WUXIA_SAMPLE_POINTS.herbField);
  const postQuestProgress = reloaded.questLog.quests['herb-run'];
  const postRepeatTurnIn = reloaded.turnInQuest('herb-run');

  // 奖励摘要：从交付结果与读档后状态提取。
  const rewardClaimSummary = {
    combat: combat.end.rewards,
    combatDeltas: combat.end.deltas,
    combatAutoCompleted: combat.end.autoCompleted.map((entry) => entry.questId),
    quest: turnedIn.reward,
    autoCompletedFirst: postMove.questOutcome.autoCompleted.map((entry) => entry.questId),
  };

  return {
    scenario: 'wuxia-rpg-headless',
    seed: defs.seed ?? 1,
    exploration: {
      start,
      toElder,
      toBandit,
      toHerbalist,
      backToElder,
    },
    dialogue: {
      elder: elderDialogue,
      herbalist: herbalistDialogue,
    },
    quests: {
      accepted,
      afterCombat,
      afterHerbalist,
      turnedIn,
      turnedInRepeat,
    },
    combat: {
      encounterId: combat.encounterId,
      enemyId: combat.enemyId,
      order: combat.order,
      actions: combat.actions,
      rounds: combat.rounds,
      status: combat.status,
      log: combat.log,
      playerHp: combat.playerHp,
      playerMp: combat.playerMp,
    },
    rewards: rewardClaimSummary,
    equipment,
    save: {
      version: typeof parsedSave.version === 'number' ? parsedSave.version : -1,
      byteLength: new TextEncoder().encode(saveJson).length,
      roundTripEqual,
      loadedStateMatches,
      json: saveJson,
    },
    postLoad: {
      acceptedQuestId: 'herb-run',
      acceptedStatus: acceptedSecond.status,
      moveToHerbField: postMove,
      questStatus: postQuestProgress?.status ?? 'missing',
      questCompleted: postQuestProgress?.status === 'completed',
      rewardClaimed: postQuestProgress?.rewardClaimed ?? false,
      repeatTurnIn: postRepeatTurnIn,
      player: reloaded.player,
      inventory: reloaded.inventory,
      gold: reloaded.player.gold,
    },
    finalState: reloaded.getState(),
  };
}

export function parseExampleArgs(argv: readonly string[]): { readonly json: boolean } {
  let json = false;
  for (const arg of argv) {
    if (arg === '--json') {
      json = true;
    } else {
      throw new Error(`unknown option: ${arg}`);
    }
  }
  return { json };
}

export function formatSummary(result: ScenarioResult): string {
  const lines: string[] = [];
  lines.push('Wuxia RPG Headless Scenario');
  lines.push(`seed: ${result.seed}`);
  lines.push(`exploration start: (${result.exploration.start.x}, ${result.exploration.start.y})`);
  lines.push(
    `move to elder: steps=${result.exploration.toElder.steps.length} arrived=${result.exploration.toElder.arrived} pos=(${result.exploration.toElder.finalPosition.x}, ${result.exploration.toElder.finalPosition.y})`,
  );
  lines.push(
    `elder dialogue: nodes=${result.dialogue.elder.nodesVisited.join(' -> ')} choice="${result.dialogue.elder.chosen[0]?.choiceText ?? ''}"`,
  );
  lines.push(
    `quest accepted: ${result.quests.accepted.questId} status=${result.quests.accepted.status}`,
  );
  lines.push(
    `move to bandit: steps=${result.exploration.toBandit.steps.length} reached=${result.exploration.toBandit.reachedMarkers.map((m) => m.id).join(',')}`,
  );
  lines.push(
    `combat: order=${result.combat.order.join(' -> ')} rounds=${result.combat.rounds} status=${result.combat.status} hp=${result.combat.playerHp}`,
  );
  const reward = result.rewards.combat;
  lines.push(
    `combat rewards: exp=${reward?.exp ?? 0} gold=${reward?.gold ?? 0} items=${(reward?.items ?? []).map((item) => `${item.itemId}x${item.quantity}`).join(', ')}`,
  );
  lines.push(
    `herbalist dialogue: nodes=${result.dialogue.herbalist.nodesVisited.join(' -> ')} choices=${result.dialogue.herbalist.choiceScreens[0]?.choices.map((c) => `${c.id ?? c.index}:${c.enabled ? 'on' : 'off'}`).join(' ') ?? ''}`,
  );
  lines.push(
    `quest turn-in: ${result.quests.turnedIn.questId} completed=${result.quests.turnedIn.completed} rewardGold=${result.quests.turnedIn.reward?.gold ?? 0} repeatReward=${result.quests.turnedInRepeat.reward === null ? 'none' : 'unexpected'}`,
  );
  lines.push(
    `equipment: ${result.equipment.equipped.map((entry) => `${entry.slot}=${entry.itemId}`).join(', ')} stats=${JSON.stringify(result.equipment.stats)}`,
  );
  lines.push(
    `save: version=${result.save.version} bytes=${result.save.byteLength} roundTrip=${result.save.roundTripEqual} loadedMatch=${result.save.loadedStateMatches}`,
  );
  lines.push(
    `post-load: quest=${result.postLoad.questStatus} accepted=${result.postLoad.acceptedStatus} moveSteps=${result.postLoad.moveToHerbField.steps.length} reached=${result.postLoad.moveToHerbField.reachedMarkers.map((m) => m.id).join(',')} rewardClaimed=${result.postLoad.rewardClaimed}`,
  );
  lines.push(
    `post-load player: level=${result.postLoad.player.level} exp=${result.postLoad.player.exp} gold=${result.postLoad.gold} hp=${result.postLoad.player.hp} mp=${result.postLoad.player.mp}`,
  );
  return lines.join('\n');
}

if (import.meta.main) {
  try {
    const options = parseExampleArgs(process.argv.slice(2));
    const result = runScenario();
    if (options.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(formatSummary(result));
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`rpg-headless failed: ${message}`);
    process.exitCode = 1;
  }
}
