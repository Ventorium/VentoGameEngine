/**
 * RPG Game Facade：组装地图探索、NPC/对话、任务、战斗、背包/装备与存档。
 *
 * - 所有外部入口确定性地修改/查询状态；错误抛 `EngineError` 且不部分修改状态。
 * - 存档仅在战斗外、对话外可用；`load()` 严格校验并在失败时保持原状态。
 * - 奖励以结构化数据返回（供上层/后续商业化层消费），本层不接任何平台服务。
 */

import { EngineError } from '@ventogame/core';

import type {
  CharacterDef,
  CharacterState,
  CharacterStats,
  EquipmentSlot,
  GridPoint,
  InventoryState,
  ItemCatalog,
  QuestCatalog,
  QuestEvent,
  QuestLogState,
  QuestProgressState,
  QuestReward,
  QuestRewardDef,
  SkillCatalog,
} from './types';
import { normalizeQuestReward } from './types';
import { createCharacter, deriveCharacterStats, grantExperience, changeGold } from './character';
import { addItem, countItem, createInventory, equipItem, removeItem, unequipItem, useItem } from './inventory';
import { validateItemCatalog } from './inventory';
import { validateSkillCatalog } from './skill';
import {
  DialogueSession,
  applyVariableEffect,
  createDialogueVariables,
  validateDialogueGraph,
} from './dialogue';
import type {
  DialogueCondition,
  DialogueEffect,
  DialogueGraphDef,
  DialogueHost,
  DialogueSessionOptions,
  DialogueView,
  DialogueVariables,
} from './dialogue';
import {
  acceptQuest,
  applyQuestEvent,
  claimQuestReward,
  completeQuest,
  createQuestLog,
  getQuestProgress,
  getQuestStatus,
  isQuestReady,
  validateQuestCatalog,
} from './quest';
import type { QuestProgressDelta } from './quest';
import {
  CombatEngine,
  type CombatActionInput,
  type CombatActionOutcome,
  type CombatState,
} from './combat';
import type { CombatStatus } from './combat';
import { TileMap, PathWalker } from './tilemap';
import type { MapMarker, MapMarkerKind, PathOptions, TileMapDef } from './tilemap';
import {
  RPG_SAVE_VERSION,
  createSave,
  loadSave,
} from './save';
import type { SaveMapInfo, SaveValidationContext } from './save';
import {
  assertNoUnknownKeys,
  cloneJson,
  fail,
  isRecord,
  readBoolean,
  readCharacterStats,
  readFiniteNumber,
  readGridPoint,
  readId,
  readInteger,
  readRewardItems,
  readString,
} from './validate';

export interface EnemyDef {
  readonly id: string;
  readonly name: string;
  readonly stats: CharacterStats;
  readonly skillIds?: readonly string[];
  readonly rewards?: QuestRewardDef;
  readonly critRate?: number;
  readonly allowFlee?: boolean;
}

export interface NpcDef {
  readonly id: string;
  readonly name: string;
  readonly dialogueId: string;
}

export interface RpgCombatDefaults {
  readonly critRate?: number;
  readonly allowFlee?: boolean;
}

export interface RpgGameDefs {
  readonly seed?: number;
  readonly maps: Readonly<Record<string, TileMapDef>>;
  readonly start: { readonly mapId: string; readonly position: GridPoint };
  readonly player: CharacterDef;
  readonly inventoryCapacity?: number;
  readonly startingItems?: readonly { readonly itemId: string; readonly quantity: number }[];
  readonly items: ItemCatalog;
  readonly skills: SkillCatalog;
  readonly enemies: Readonly<Record<string, EnemyDef>>;
  readonly npcs: Readonly<Record<string, NpcDef>>;
  readonly quests: QuestCatalog;
  readonly dialogues: Readonly<Record<string, DialogueGraphDef>>;
  readonly textSpeedMs?: number;
  readonly combat?: RpgCombatDefaults;
}

export interface RpgGameOptions {
  readonly save?: string;
  readonly seed?: number;
  readonly textSpeedMs?: number;
}

export interface RpgGameState {
  player: CharacterState;
  inventory: InventoryState;
  mapId: string;
  position: GridPoint;
  quests: QuestLogState;
  dialogue: DialogueVariables;
  worldFlags: Record<string, boolean>;
  rngState: number;
}

export interface MoveOptions {
  readonly allowDiagonal?: boolean;
  readonly stopOnInteract?: boolean;
}

export interface MoveStep {
  readonly from: GridPoint;
  readonly to: GridPoint;
  readonly step: number;
}

export interface ReachedMarker {
  readonly id: string;
  readonly kind: MapMarkerKind;
  readonly position: GridPoint;
}

export interface MoveResult {
  readonly path: GridPoint[] | null;
  readonly steps: readonly MoveStep[];
  readonly finalPosition: GridPoint;
  readonly arrived: boolean;
  readonly reachedMarkers: readonly ReachedMarker[];
  readonly questOutcome: QuestEventOutcome;
}

export interface InteractDialogueResult {
  readonly kind: 'dialogue';
  readonly markerId: string;
  readonly npcId: string;
  readonly dialogueId: string;
  readonly view: DialogueView;
}

export interface InteractCombatResult {
  readonly kind: 'combat';
  readonly markerId: string;
  readonly enemyId: string;
  readonly combat: CombatState;
}

export interface InteractPointResult {
  readonly kind: 'point';
  readonly markerId: string;
  readonly label?: string;
}

export interface InteractExitResult {
  readonly kind: 'exit';
  readonly markerId: string;
  readonly targetId?: string;
}

export interface InteractNoneResult {
  readonly kind: 'none';
  readonly markerId: string;
  readonly reason: 'already_defeated';
}

export type InteractResult =
  | InteractDialogueResult
  | InteractCombatResult
  | InteractPointResult
  | InteractExitResult
  | InteractNoneResult;

export interface QuestTurnInResult {
  readonly questId: string;
  readonly completed: boolean;
  readonly reward: QuestReward | null;
  readonly levelUps: readonly number[];
}

export interface AutoCompletedQuest {
  readonly questId: string;
  readonly reward: QuestReward;
  readonly levelUps: readonly number[];
}

export interface QuestEventOutcome {
  readonly deltas: readonly QuestProgressDelta[];
  readonly autoCompleted: readonly AutoCompletedQuest[];
}

export interface CombatEndResult {
  readonly status: 'victory' | 'defeat' | 'fled';
  readonly encounterId: string;
  readonly enemyId: string;
  readonly rewards: QuestReward | null;
  readonly levelUps: readonly number[];
  readonly deltas: readonly QuestProgressDelta[];
  readonly autoCompleted: readonly AutoCompletedQuest[];
  readonly playerHp: number;
  readonly playerMp: number;
}

export type RpgEvent =
  | { readonly type: 'moved'; readonly from: GridPoint; readonly to: GridPoint }
  | { readonly type: 'reached'; readonly markerId: string; readonly kind: MapMarkerKind; readonly position: GridPoint }
  | { readonly type: 'dialogue_started'; readonly markerId: string; readonly npcId: string; readonly dialogueId: string }
  | { readonly type: 'dialogue_node'; readonly nodeId: string }
  | { readonly type: 'dialogue_ended'; readonly graphId: string; readonly endNodeId: string }
  | { readonly type: 'quest_accepted'; readonly questId: string }
  | {
      readonly type: 'quest_progress';
      readonly questId: string;
      readonly objectiveId: string;
      readonly progress: number;
      readonly target: number;
    }
  | { readonly type: 'quest_completed'; readonly questId: string; readonly auto: boolean }
  | { readonly type: 'quest_reward'; readonly questId: string; readonly reward: QuestReward }
  | { readonly type: 'level_up'; readonly level: number }
  | { readonly type: 'item_gained'; readonly itemId: string; readonly quantity: number }
  | { readonly type: 'item_removed'; readonly itemId: string; readonly quantity: number }
  | { readonly type: 'item_equipped'; readonly itemId: string; readonly slot: EquipmentSlot }
  | { readonly type: 'item_unequipped'; readonly itemId: string; readonly slot: EquipmentSlot }
  | { readonly type: 'item_used'; readonly itemId: string; readonly hpRestored: number; readonly mpRestored: number }
  | { readonly type: 'gold_changed'; readonly gold: number }
  | { readonly type: 'combat_started'; readonly encounterId: string; readonly enemyId: string; readonly order: readonly string[] }
  | {
      readonly type: 'combat_action';
      readonly actorId: string;
      readonly actionType: CombatActionInput['type'];
      readonly status: CombatStatus;
      readonly round: number;
    }
  | { readonly type: 'combat_ended'; readonly encounterId: string; readonly status: CombatStatus; readonly reward: QuestReward | null }
  | { readonly type: 'interact'; readonly markerId: string; readonly kind: MapMarkerKind }
  | { readonly type: 'save_created'; readonly version: number }
  | { readonly type: 'save_loaded'; readonly version: number };

const UINT32_MAX = 0xffff_ffff;

interface ValidatedEnemy {
  readonly id: string;
  readonly name: string;
  readonly stats: CharacterStats;
  readonly skillIds: string[];
  readonly rewards: QuestReward;
  readonly critRate?: number;
  readonly allowFlee?: boolean;
}

interface ValidatedDefs {
  readonly maps: Record<string, TileMap>;
  readonly start: { readonly mapId: string; readonly position: GridPoint };
  readonly initialPlayer: CharacterState;
  readonly inventoryCapacity: number;
  readonly startingItems: readonly { readonly itemId: string; readonly quantity: number }[];
  readonly items: ItemCatalog;
  readonly skills: SkillCatalog;
  readonly enemies: Record<string, ValidatedEnemy>;
  readonly npcs: Record<string, NpcDef>;
  readonly quests: QuestCatalog;
  readonly dialogues: Record<string, DialogueGraphDef>;
  readonly seed: number;
  readonly textSpeedMs: number;
  readonly combat: { readonly critRate: number; readonly allowFlee: boolean };
}

function validateEnemyDef(raw: unknown, key: string, items: ItemCatalog, skills: SkillCatalog): ValidatedEnemy {
  const path = `enemies.${key}`;
  if (!isRecord(raw)) {
    fail(path, 'enemy definition must be an object', 'provide an enemy definition');
  }
  assertNoUnknownKeys(raw, ['id', 'name', 'stats', 'skillIds', 'rewards', 'critRate', 'allowFlee'], path);
  const id = readId(raw['id'], `${path}.id`);
  if (id !== key) {
    fail(`${path}.id`, `enemy id "${id}" must match catalog key "${key}"`, 'make the catalog key equal to enemy.id');
  }
  const name = readString(raw['name'], `${path}.name`, { maxLength: 128 });
  const stats = readCharacterStats(raw['stats'], `${path}.stats`);
  let skillIds: string[] = [];
  if (raw['skillIds'] !== undefined) {
    if (!Array.isArray(raw['skillIds'])) {
      fail(`${path}.skillIds`, 'must be an array of skill ids', 'provide skillIds array');
    }
    skillIds = raw['skillIds'].map((entry, index) => readId(entry, `${path}.skillIds[${index}]`));
    if (new Set(skillIds).size !== skillIds.length) {
      fail(`${path}.skillIds`, 'skillIds must be unique', 'remove duplicate skill ids');
    }
    for (let i = 0; i < skillIds.length; i += 1) {
      if (skills[skillIds[i] as string] === undefined) {
        fail(`${path}.skillIds[${i}]`, `unknown skill "${String(skillIds[i])}"`, 'reference a skill in the skill catalog');
      }
    }
  }
  let rewards: QuestReward = { exp: 0, gold: 0, items: [] };
  if (raw['rewards'] !== undefined) {
    if (!isRecord(raw['rewards'])) {
      fail(`${path}.rewards`, 'rewards must be an object', 'provide { exp?, gold?, items? }');
    }
    assertNoUnknownKeys(raw['rewards'], ['exp', 'gold', 'items'], `${path}.rewards`);
    const exp =
      raw['rewards']['exp'] === undefined
        ? 0
        : readInteger(raw['rewards']['exp'], `${path}.rewards.exp`, 0, 9_999_999);
    const gold =
      raw['rewards']['gold'] === undefined
        ? 0
        : readInteger(raw['rewards']['gold'], `${path}.rewards.gold`, 0, 9_999_999);
    const rewardItems =
      raw['rewards']['items'] === undefined
        ? []
        : readRewardItems(raw['rewards']['items'], `${path}.rewards.items`);
    for (let i = 0; i < rewardItems.length; i += 1) {
      const entry = rewardItems[i] as { itemId: string; quantity: number };
      if (items[entry.itemId] === undefined) {
        fail(`${path}.rewards.items[${i}].itemId`, `unknown item "${entry.itemId}"`, 'reference an item in the item catalog');
      }
    }
    rewards = { exp, gold, items: rewardItems };
  }
  const critRate =
    raw['critRate'] === undefined
      ? undefined
      : readFiniteNumber(raw['critRate'], `${path}.critRate`, { min: 0, max: 100 });
  const allowFlee = raw['allowFlee'] === undefined ? undefined : readBoolean(raw['allowFlee'], `${path}.allowFlee`);
  return {
    id,
    name,
    stats,
    skillIds,
    rewards,
    ...(critRate === undefined ? {} : { critRate }),
    ...(allowFlee === undefined ? {} : { allowFlee }),
  };
}

function validateConditionRefs(
  condition: DialogueCondition,
  path: string,
  items: ItemCatalog,
  quests: QuestCatalog,
): void {
  switch (condition.type) {
    case 'hasItem':
      if (items[condition.itemId] === undefined) {
        fail(`${path}.itemId`, `unknown item "${condition.itemId}"`, 'reference an item in the item catalog');
      }
      return;
    case 'quest':
    case 'questReady':
      if (quests[condition.questId] === undefined) {
        fail(`${path}.questId`, `unknown quest "${condition.questId}"`, 'reference a quest in the quest catalog');
      }
      return;
    case 'allOf':
    case 'anyOf':
      condition.conditions.forEach((entry, index) => validateConditionRefs(entry, `${path}.conditions[${index}]`, items, quests));
      return;
    case 'not':
      validateConditionRefs(condition.condition, `${path}.condition`, items, quests);
      return;
    default:
      return;
  }
}

function validateDialogueRefs(
  graph: DialogueGraphDef,
  path: string,
  items: ItemCatalog,
  quests: QuestCatalog,
): void {
  for (let i = 0; i < graph.nodes.length; i += 1) {
    const node = graph.nodes[i] as DialogueGraphDef['nodes'][number];
    const nodePath = `${path}.nodes[${i}]`;
    const effects = [...(node.onEnter ?? [])];
    for (let j = 0; j < effects.length; j += 1) {
      validateEffectRefs(effects[j] as DialogueEffect, `${nodePath}.onEnter[${j}]`, items, quests);
    }
    if (node.choices !== undefined) {
      for (let c = 0; c < node.choices.length; c += 1) {
        const choice = node.choices[c] as NonNullable<typeof node.choices>[number];
        if (choice.condition !== undefined) {
          validateConditionRefs(choice.condition, `${nodePath}.choices[${c}].condition`, items, quests);
        }
        const choiceEffects = choice.effects ?? [];
        for (let e = 0; e < choiceEffects.length; e += 1) {
          validateEffectRefs(choiceEffects[e] as DialogueEffect, `${nodePath}.choices[${c}].effects[${e}]`, items, quests);
        }
      }
    }
  }
}

function validateEffectRefs(effect: DialogueEffect, path: string, items: ItemCatalog, quests: QuestCatalog): void {
  switch (effect.type) {
    case 'giveItem':
    case 'removeItem':
      if (items[effect.itemId] === undefined) {
        fail(`${path}.itemId`, `unknown item "${effect.itemId}"`, 'reference an item in the item catalog');
      }
      return;
    case 'startQuest':
    case 'completeQuest':
      if (quests[effect.questId] === undefined) {
        fail(`${path}.questId`, `unknown quest "${effect.questId}"`, 'reference a quest in the quest catalog');
      }
      return;
    default:
      return;
  }
}

function validateGameDefs(raw: unknown): ValidatedDefs {
  if (!isRecord(raw)) {
    fail('defs', 'game definitions must be an object', 'provide RpgGameDefs');
  }
  assertNoUnknownKeys(
    raw,
    [
      'seed',
      'maps',
      'start',
      'player',
      'inventoryCapacity',
      'startingItems',
      'items',
      'skills',
      'enemies',
      'npcs',
      'quests',
      'dialogues',
      'textSpeedMs',
      'combat',
    ],
    'defs',
  );
  const items = validateItemCatalog(raw['items']);
  const skills = validateSkillCatalog(raw['skills']);

  if (!isRecord(raw['maps'])) {
    fail('defs.maps', 'maps must be an object keyed by map id', 'provide at least one map');
  }
  const mapKeys = Object.keys(raw['maps']).sort();
  if (mapKeys.length === 0) {
    fail('defs.maps', 'must define at least one map', 'provide a map definition');
  }
  const maps: Record<string, TileMap> = {};
  const globalMarkerIds = new Set<string>();
  for (const key of mapKeys) {
    readId(key, `defs.maps.${key}`);
    const map = TileMap.fromDef(raw['maps'][key]);
    if (map.id !== key) {
      fail(`defs.maps.${key}.id`, `map id "${map.id}" must match key "${key}"`, 'make the key equal to map.id');
    }
    for (const marker of map.markers) {
      if (globalMarkerIds.has(marker.id)) {
        fail(`defs.maps.${key}.markers`, `duplicate marker id "${marker.id}" across maps`, 'use globally unique marker ids');
      }
      globalMarkerIds.add(marker.id);
    }
    maps[key] = map;
  }

  if (!isRecord(raw['start'])) {
    fail('defs.start', 'start must be an object', 'provide { mapId, position }');
  }
  assertNoUnknownKeys(raw['start'], ['mapId', 'position'], 'defs.start');
  const startMapId = readId(raw['start']['mapId'], 'defs.start.mapId');
  const startMap = maps[startMapId];
  if (startMap === undefined) {
    fail('defs.start.mapId', `unknown map "${startMapId}"`, 'reference a map in defs.maps');
  }
  const startPosition = readGridPoint(raw['start']['position'], 'defs.start.position');
  if (startPosition.x >= startMap.width || startPosition.y >= startMap.height) {
    fail('defs.start.position', 'start position is outside the map', 'choose an in-bounds walkable tile');
  }
  if (!startMap.isWalkable(startPosition.x, startPosition.y)) {
    fail('defs.start.position', 'start position is not walkable', 'choose a walkable tile');
  }

  const initialPlayer = createCharacter(raw['player'], items);
  for (let i = 0; i < initialPlayer.skillIds.length; i += 1) {
    const skillId = initialPlayer.skillIds[i] as string;
    if (skills[skillId] === undefined) {
      fail(`defs.player.skillIds[${i}]`, `unknown skill "${skillId}"`, 'reference a skill in defs.skills');
    }
  }
  const inventoryCapacity =
    raw['inventoryCapacity'] === undefined ? 20 : readInteger(raw['inventoryCapacity'], 'defs.inventoryCapacity', 1, 999);
  let startingItems: { itemId: string; quantity: number }[] = [];
  if (raw['startingItems'] !== undefined) {
    startingItems = readRewardItems(raw['startingItems'], 'defs.startingItems');
    for (let i = 0; i < startingItems.length; i += 1) {
      const entry = startingItems[i] as { itemId: string; quantity: number };
      if (items[entry.itemId] === undefined) {
        fail(`defs.startingItems[${i}].itemId`, `unknown item "${entry.itemId}"`, 'reference an item in defs.items');
      }
    }
  }

  if (!isRecord(raw['enemies'])) {
    fail('defs.enemies', 'enemies must be an object keyed by enemy id', 'provide an enemy catalog');
  }
  const enemies: Record<string, ValidatedEnemy> = {};
  for (const key of Object.keys(raw['enemies']).sort()) {
    readId(key, `defs.enemies.${key}`);
    enemies[key] = validateEnemyDef(raw['enemies'][key], key, items, skills);
  }

  if (!isRecord(raw['dialogues'])) {
    fail('defs.dialogues', 'dialogues must be an object keyed by dialogue id', 'provide a dialogue catalog');
  }
  const dialogues: Record<string, DialogueGraphDef> = {};
  for (const key of Object.keys(raw['dialogues']).sort()) {
    readId(key, `defs.dialogues.${key}`);
    const graph = validateDialogueGraph(raw['dialogues'][key], `defs.dialogues.${key}`);
    if (graph.id !== key) {
      fail(`defs.dialogues.${key}.id`, `dialogue id "${graph.id}" must match key "${key}"`, 'make the key equal to id');
    }
    dialogues[key] = graph;
  }

  if (!isRecord(raw['npcs'])) {
    fail('defs.npcs', 'npcs must be an object keyed by npc id', 'provide an npc catalog');
  }
  const npcs: Record<string, NpcDef> = {};
  for (const key of Object.keys(raw['npcs']).sort()) {
    const path = `defs.npcs.${key}`;
    readId(key, `defs.npcs.${key}`);
    const entry = raw['npcs'][key];
    if (!isRecord(entry)) {
      fail(path, 'npc definition must be an object', 'provide { id, name, dialogueId }');
    }
    assertNoUnknownKeys(entry, ['id', 'name', 'dialogueId'], path);
    const id = readId(entry['id'], `${path}.id`);
    if (id !== key) {
      fail(`${path}.id`, `npc id "${id}" must match key "${key}"`, 'make the key equal to id');
    }
    const name = readString(entry['name'], `${path}.name`, { maxLength: 128 });
    const dialogueId = readId(entry['dialogueId'], `${path}.dialogueId`);
    if (dialogues[dialogueId] === undefined) {
      fail(`${path}.dialogueId`, `unknown dialogue "${dialogueId}"`, 'reference a dialogue in defs.dialogues');
    }
    npcs[key] = { id, name, dialogueId };
  }

  const quests = validateQuestCatalog(raw['quests']);
  for (const questId of Object.keys(quests).sort()) {
    const quest = quests[questId];
    if (quest === undefined) continue;
    for (let i = 0; i < quest.objectives.length; i += 1) {
      const objective = quest.objectives[i] as NonNullable<typeof quest.objectives>[number];
      const objectivePath = `defs.quests.${questId}.objectives[${i}]`;
      if (objective.type === 'collect' && items[objective.itemId] === undefined) {
        fail(`${objectivePath}.itemId`, `unknown item "${objective.itemId}"`, 'reference an item in defs.items');
      }
      if (objective.type === 'kill' && enemies[objective.enemyId] === undefined) {
        fail(`${objectivePath}.enemyId`, `unknown enemy "${objective.enemyId}"`, 'reference an enemy in defs.enemies');
      }
      if (objective.type === 'talk' && npcs[objective.npcId] === undefined) {
        fail(`${objectivePath}.npcId`, `unknown npc "${objective.npcId}"`, 'reference an npc in defs.npcs');
      }
      if (objective.type === 'reach') {
        const map = maps[objective.mapId];
        if (map === undefined) {
          fail(`${objectivePath}.mapId`, `unknown map "${objective.mapId}"`, 'reference a map in defs.maps');
        }
        if (objective.x >= map.width || objective.y >= map.height) {
          fail(`${objectivePath}`, 'reach target is outside the map', 'use in-bounds coordinates');
        }
        if (!map.isWalkable(objective.x, objective.y)) {
          fail(`${objectivePath}`, 'reach target is not walkable', 'target a walkable tile');
        }
      }
    }
    const reward = normalizeQuestReward(quest.rewards);
    for (let i = 0; i < reward.items.length; i += 1) {
      const entry = reward.items[i] as { itemId: string; quantity: number };
      if (items[entry.itemId] === undefined) {
        fail(
          `defs.quests.${questId}.rewards.items[${i}].itemId`,
          `unknown item "${entry.itemId}"`,
          'reference an item in defs.items',
        );
      }
    }
  }

  for (const dialogueId of Object.keys(dialogues).sort()) {
    const graph = dialogues[dialogueId];
    if (graph !== undefined) {
      validateDialogueRefs(graph, `defs.dialogues.${dialogueId}`, items, quests);
    }
  }

  for (const mapKey of mapKeys) {
    const map = maps[mapKey] as TileMap;
    for (let i = 0; i < map.markers.length; i += 1) {
      const marker = map.markers[i] as MapMarker;
      const markerPath = `defs.maps.${mapKey}.markers[${i}]`;
      if (marker.kind === 'npc') {
        if (marker.targetId === undefined) {
          fail(`${markerPath}.targetId`, 'npc marker requires targetId', 'set targetId to an npc id');
        }
        if (npcs[marker.targetId] === undefined) {
          fail(`${markerPath}.targetId`, `unknown npc "${marker.targetId}"`, 'reference an npc in defs.npcs');
        }
      } else if (marker.kind === 'enemy') {
        if (marker.targetId === undefined) {
          fail(`${markerPath}.targetId`, 'enemy marker requires targetId', 'set targetId to an enemy id');
        }
        if (enemies[marker.targetId] === undefined) {
          fail(`${markerPath}.targetId`, `unknown enemy "${marker.targetId}"`, 'reference an enemy in defs.enemies');
        }
      } else if (marker.kind === 'exit') {
        if (marker.targetId !== undefined && maps[marker.targetId] === undefined) {
          fail(`${markerPath}.targetId`, `unknown target map "${marker.targetId}"`, 'reference a map in defs.maps');
        }
      }
    }
  }

  // 预检起始物品能放入初始背包（按顺序添加）。
  try {
    let inv = createInventory(inventoryCapacity);
    for (const entry of startingItems) {
      inv = addItem(inv, items, entry.itemId, entry.quantity);
    }
  } catch (error) {
    throw new EngineError('INVALID_ARGUMENT', 'startingItems do not fit into the initial inventory', {
      details: { path: 'defs.startingItems', capacity: inventoryCapacity },
      hint: 'increase inventoryCapacity or reduce startingItems',
      cause: error,
    });
  }

  const seed = raw['seed'] === undefined ? 1 : readInteger(raw['seed'], 'defs.seed', 0, UINT32_MAX);
  const textSpeedMs =
    raw['textSpeedMs'] === undefined
      ? 30
      : readFiniteNumber(raw['textSpeedMs'], 'defs.textSpeedMs', { min: 0, exclusiveMin: true, max: 10_000 });
  let combat = { critRate: 0, allowFlee: true };
  if (raw['combat'] !== undefined) {
    if (!isRecord(raw['combat'])) {
      fail('defs.combat', 'combat defaults must be an object', 'provide { critRate?, allowFlee? }');
    }
    assertNoUnknownKeys(raw['combat'], ['critRate', 'allowFlee'], 'defs.combat');
    combat = {
      critRate:
        raw['combat']['critRate'] === undefined
          ? 0
          : readFiniteNumber(raw['combat']['critRate'], 'defs.combat.critRate', { min: 0, max: 100 }),
      allowFlee:
        raw['combat']['allowFlee'] === undefined
          ? true
          : readBoolean(raw['combat']['allowFlee'], 'defs.combat.allowFlee'),
    };
  }

  return {
    maps,
    start: { mapId: startMapId, position: startPosition },
    initialPlayer,
    inventoryCapacity,
    startingItems,
    items,
    skills,
    enemies,
    npcs,
    quests,
    dialogues,
    seed,
    textSpeedMs,
    combat,
  };
}

interface CompleteQuestDraftResult {
  readonly completed: boolean;
  readonly reward: QuestReward | null;
  readonly levelUps: readonly number[];
}

export class RpgGame {
  private readonly defs: ValidatedDefs;
  private readonly textSpeedMs: number;
  private state: RpgGameState;
  private combatEngine: CombatEngine | null = null;
  private combatMeta: { readonly encounterId: string; readonly enemyId: string } | null = null;
  private dialogueSession: DialogueSession | null = null;
  private dialogueDraft: RpgGameState | null = null;
  private readonly dialogueHost: DialogueHost;
  private eventLog: RpgEvent[] = [];

  constructor(defsRaw: RpgGameDefs | unknown, optionsRaw?: RpgGameOptions) {
    const defs = validateGameDefs(defsRaw);
    this.defs = defs;
    let options: RpgGameOptions = {};
    if (optionsRaw !== undefined) {
      if (!isRecord(optionsRaw)) {
        fail('options', 'game options must be an object', 'provide { save?, seed?, textSpeedMs? }');
      }
      assertNoUnknownKeys(optionsRaw, ['save', 'seed', 'textSpeedMs'], 'options');
      if (optionsRaw['save'] !== undefined && typeof optionsRaw['save'] !== 'string') {
        fail('options.save', 'must be a save JSON string', 'pass the string from game.save()');
      }
      options = {
        ...(optionsRaw['save'] === undefined ? {} : { save: optionsRaw['save'] as string }),
        ...(optionsRaw['seed'] === undefined
          ? {}
          : { seed: readInteger(optionsRaw['seed'], 'options.seed', 0, UINT32_MAX) }),
        ...(optionsRaw['textSpeedMs'] === undefined
          ? {}
          : {
              textSpeedMs: readFiniteNumber(optionsRaw['textSpeedMs'], 'options.textSpeedMs', {
                min: 0,
                exclusiveMin: true,
                max: 10_000,
              }),
            }),
      };
    }
    this.textSpeedMs = options.textSpeedMs ?? defs.textSpeedMs;
    this.state = this.createInitialState(options.seed ?? defs.seed);
    const game = this;
    this.dialogueHost = {
      get variables(): DialogueVariables {
        return game.hostState().dialogue;
      },
      applyEffects: (effects) => {
        game.applyDialogueEffects(effects);
      },
      getItemCount: (itemId) => countItem(game.hostState().inventory, itemId),
      getQuestStatus: (questId) => getQuestStatus(game.hostState().quests, questId),
      isQuestReady: (questId) => {
        const def = game.defs.quests[questId];
        return def !== undefined && isQuestReady(game.hostState().quests, def);
      },
      getGold: () => game.hostState().player.gold,
    };
    if (options.save !== undefined) {
      this.load(options.save);
    }
  }

  private createInitialState(seed: number): RpgGameState {
    let inventory = createInventory(this.defs.inventoryCapacity);
    for (const entry of this.defs.startingItems) {
      inventory = addItem(inventory, this.defs.items, entry.itemId, entry.quantity);
    }
    return {
      player: cloneJson(this.defs.initialPlayer),
      inventory,
      mapId: this.defs.start.mapId,
      position: { x: this.defs.start.position.x, y: this.defs.start.position.y },
      quests: createQuestLog(),
      dialogue: createDialogueVariables(),
      worldFlags: {},
      rngState: seed,
    };
  }

  private hostState(): RpgGameState {
    return this.dialogueDraft ?? this.state;
  }

  private get currentMapInternal(): TileMap {
    const map = this.defs.maps[this.state.mapId];
    if (map === undefined) {
      throw new EngineError('INVALID_STATE', `current map "${this.state.mapId}" does not exist`, {
        details: { path: 'mapId', mapId: this.state.mapId },
        hint: 'load a state whose mapId exists in game definitions',
      });
    }
    return map;
  }

  private saveContext(): SaveValidationContext {
    const maps: Record<string, SaveMapInfo> = {};
    for (const key of Object.keys(this.defs.maps).sort()) {
      const map = this.defs.maps[key] as TileMap;
      maps[key] = {
        width: map.width,
        height: map.height,
        isWalkable: (x: number, y: number) => map.isWalkable(x, y),
      };
    }
    return {
      items: this.defs.items,
      skillIds: Object.keys(this.defs.skills).sort(),
      quests: this.defs.quests,
      maps,
    };
  }

  // ── Read-only state accessors ─────────────────────────────────────────────

  getState(): RpgGameState {
    return cloneJson(this.state);
  }

  get player(): CharacterState {
    return cloneJson(this.state.player);
  }

  get inventory(): InventoryState {
    return cloneJson(this.state.inventory);
  }

  get position(): GridPoint {
    return { x: this.state.position.x, y: this.state.position.y };
  }

  get mapId(): string {
    return this.state.mapId;
  }

  get questLog(): QuestLogState {
    return cloneJson(this.state.quests);
  }

  get dialogueVariables(): DialogueVariables {
    return cloneJson(this.state.dialogue);
  }

  get worldFlags(): Record<string, boolean> {
    return cloneJson(this.state.worldFlags);
  }

  get rngState(): number {
    return this.state.rngState;
  }

  get derivedStats(): CharacterStats {
    return deriveCharacterStats(this.state.player, this.defs.items);
  }

  get currentMap(): TileMap {
    return this.currentMapInternal;
  }

  get markers(): readonly MapMarker[] {
    return this.currentMapInternal.markers.map((marker) => cloneJson(marker));
  }

  get events(): readonly RpgEvent[] {
    return cloneJson(this.eventLog);
  }

  get isCombatActive(): boolean {
    return this.combatEngine !== null;
  }

  get isDialogueActive(): boolean {
    return this.dialogueSession !== null;
  }

  get combatState(): CombatState | null {
    return this.combatEngine === null ? null : this.combatEngine.getState();
  }

  get activeCombat(): { readonly encounterId: string; readonly enemyId: string; readonly state: CombatState } | null {
    if (this.combatEngine === null || this.combatMeta === null) return null;
    return {
      encounterId: this.combatMeta.encounterId,
      enemyId: this.combatMeta.enemyId,
      state: this.combatEngine.getState(),
    };
  }

  get dialogueView(): DialogueView | null {
    return this.dialogueSession === null ? null : this.dialogueSession.view();
  }

  // ── Save / Load ───────────────────────────────────────────────────────────

  save(): string {
    if (this.combatEngine !== null) {
      throw new EngineError('INVALID_STATE', 'cannot save while combat is active', {
        details: { path: 'save', combat: this.combatMeta?.encounterId },
        hint: 'finish or flee combat before saving',
      });
    }
    if (this.dialogueSession !== null) {
      throw new EngineError('INVALID_STATE', 'cannot save while dialogue is active', {
        details: { path: 'save', dialogue: this.dialogueSession.currentNodeId },
        hint: 'finish the dialogue before saving',
      });
    }
    const json = createSave(this.state, this.saveContext());
    this.eventLog.push({ type: 'save_created', version: RPG_SAVE_VERSION });
    return json;
  }

  load(saveJson: string): void {
    const context = this.saveContext();
    const loaded = loadSave(saveJson, context);
    if (loaded.player.id !== this.defs.initialPlayer.id) {
      fail(
        'save.player.id',
        `player id "${loaded.player.id}" does not match game player "${this.defs.initialPlayer.id}"`,
        'load into a game definition with the matching player id',
      );
    }
    const next: RpgGameState = {
      player: cloneJson(loaded.player),
      inventory: cloneJson(loaded.inventory),
      mapId: loaded.mapId,
      position: { x: loaded.position.x, y: loaded.position.y },
      quests: cloneJson(loaded.quests),
      dialogue: cloneJson(loaded.dialogue),
      worldFlags: cloneJson(loaded.worldFlags) as Record<string, boolean>,
      rngState: loaded.rngState,
    };
    this.state = next;
    this.combatEngine = null;
    this.combatMeta = null;
    this.dialogueSession = null;
    this.dialogueDraft = null;
    this.eventLog.push({ type: 'save_loaded', version: RPG_SAVE_VERSION });
  }

  // ── Exploration ───────────────────────────────────────────────────────────

  findPath(target: GridPoint, options?: PathOptions): GridPoint[] | null {
    return this.currentMapInternal.findPath(this.state.position, target, options);
  }

  moveTo(target: GridPoint, options?: MoveOptions): MoveResult {
    this.requireExplorationState('moveTo');
    let allowDiagonal = false;
    let stopOnInteract = true;
    if (options !== undefined) {
      if (!isRecord(options)) {
        fail('moveOptions', 'must be an object', 'provide { allowDiagonal?, stopOnInteract? }');
      }
      assertNoUnknownKeys(options, ['allowDiagonal', 'stopOnInteract'], 'moveOptions');
      if (options['allowDiagonal'] !== undefined) {
        allowDiagonal = readBoolean(options['allowDiagonal'], 'moveOptions.allowDiagonal');
      }
      if (options['stopOnInteract'] !== undefined) {
        stopOnInteract = readBoolean(options['stopOnInteract'], 'moveOptions.stopOnInteract');
      }
    }
    const map = this.currentMapInternal;
    const path = map.findPath(this.state.position, target, { allowDiagonal });
    if (path === null) {
      return {
        path: null,
        steps: [],
        finalPosition: { x: this.state.position.x, y: this.state.position.y },
        arrived: false,
        reachedMarkers: [],
        questOutcome: { deltas: [], autoCompleted: [] },
      };
    }
    const walker = new PathWalker(map, this.state.position);
    walker.setPath(path);
    const draft = cloneJson(this.state);
    const events: RpgEvent[] = [];
    const steps: MoveStep[] = [];
    const reachedMarkers: ReachedMarker[] = [];
    const questDeltas: QuestProgressDelta[] = [];
    const questAutoCompleted: AutoCompletedQuest[] = [];
    let stepNumber = 0;
    while (walker.isMoving) {
      const stepResult = walker.step();
      if (stepResult.kind !== 'moved') break;
      stepNumber += 1;
      draft.position = { x: stepResult.to.x, y: stepResult.to.y };
      steps.push({ from: stepResult.from, to: stepResult.to, step: stepNumber });
      events.push({ type: 'moved', from: stepResult.from, to: stepResult.to });
      const reachOutcome = this.applyQuestEventDraft(
        draft,
        { type: 'reach', mapId: draft.mapId, x: stepResult.to.x, y: stepResult.to.y, count: 1 },
        events,
      );
      questDeltas.push(...reachOutcome.deltas);
      questAutoCompleted.push(...reachOutcome.autoCompleted);
      const marker = map.markerAt(stepResult.to.x, stepResult.to.y);
      if (marker !== null) {
        const reached: ReachedMarker = {
          id: marker.id,
          kind: marker.kind,
          position: { x: marker.position.x, y: marker.position.y },
        };
        reachedMarkers.push(reached);
        events.push({
          type: 'reached',
          markerId: marker.id,
          kind: marker.kind,
          position: reached.position,
        });
        if (stopOnInteract) break;
      }
    }
    const finalPosition = { x: draft.position.x, y: draft.position.y };
    const arrived = finalPosition.x === target.x && finalPosition.y === target.y;
    this.state = draft;
    this.eventLog.push(...events);
    return {
      path: path.map((point) => ({ x: point.x, y: point.y })),
      steps,
      finalPosition,
      arrived,
      reachedMarkers,
      questOutcome: { deltas: questDeltas, autoCompleted: questAutoCompleted },
    };
  }

  private requireExplorationState(action: string): void {
    if (this.combatEngine !== null) {
      throw new EngineError('INVALID_STATE', `cannot ${action} while combat is active`, {
        details: { path: action, combat: this.combatMeta?.encounterId },
        hint: 'finish or flee combat first',
      });
    }
    if (this.dialogueSession !== null) {
      throw new EngineError('INVALID_STATE', `cannot ${action} while dialogue is active`, {
        details: { path: action, dialogue: this.dialogueSession.currentNodeId },
        hint: 'finish the dialogue first',
      });
    }
  }

  // ── Interaction / dialogue ────────────────────────────────────────────────

  interact(markerId: string): InteractResult {
    const id = readId(markerId, 'markerId');
    this.requireExplorationState('interact');
    const map = this.currentMapInternal;
    const marker = map.markerById(id);
    if (marker === null) {
      throw new EngineError('NOT_FOUND', `marker "${id}" not found on map "${map.id}"`, {
        details: { path: 'markerId', markerId: id, mapId: map.id },
        hint: 'reference a marker on the current map',
      });
    }
    this.requireProximity(marker);
    if (marker.kind === 'npc') {
      return this.startDialogueInternal(marker);
    }
    if (marker.kind === 'enemy') {
      if (this.state.worldFlags[`defeated:${marker.id}`] === true) {
        return { kind: 'none', markerId: marker.id, reason: 'already_defeated' };
      }
      const combat = this.startCombatInternal(marker);
      return {
        kind: 'combat',
        markerId: marker.id,
        enemyId: this.combatMeta?.enemyId ?? '',
        combat,
      };
    }
    this.eventLog.push({ type: 'interact', markerId: marker.id, kind: marker.kind });
    if (marker.kind === 'interactable') {
      return {
        kind: 'point',
        markerId: marker.id,
        ...(marker.label === undefined ? {} : { label: marker.label }),
      };
    }
    return {
      kind: 'exit',
      markerId: marker.id,
      ...(marker.targetId === undefined ? {} : { targetId: marker.targetId }),
    };
  }

  private requireProximity(marker: MapMarker): void {
    const dx = Math.abs(this.state.position.x - marker.position.x);
    const dy = Math.abs(this.state.position.y - marker.position.y);
    if (dx + dy > 1) {
      throw new EngineError('INVALID_STATE', `marker "${marker.id}" is too far away`, {
        details: {
          path: 'markerId',
          markerId: marker.id,
          distance: dx + dy,
          position: { x: this.state.position.x, y: this.state.position.y },
        },
        hint: 'move to or adjacent to the marker before interacting',
      });
    }
  }

  private startDialogueInternal(marker: MapMarker): InteractDialogueResult {
    const npcId = marker.targetId;
    if (npcId === undefined) {
      fail(`markers.${marker.id}.targetId`, 'npc marker requires targetId', 'set targetId to an npc id');
    }
    const npc = this.defs.npcs[npcId];
    if (npc === undefined) {
      fail(`markers.${marker.id}.targetId`, `unknown npc "${npcId}"`, 'reference an npc in defs.npcs');
    }
    const graph = this.defs.dialogues[npc.dialogueId];
    if (graph === undefined) {
      fail(`npcs.${npc.id}.dialogueId`, `unknown dialogue "${npc.dialogueId}"`, 'reference a dialogue in defs.dialogues');
    }
    const draft = cloneJson(this.state);
    this.dialogueDraft = draft;
    try {
      const events: RpgEvent[] = [];
      this.applyQuestEventDraft(draft, { type: 'talk', npcId: npc.id, count: 1 }, events);
      const options: DialogueSessionOptions = { host: this.dialogueHost, textSpeedMs: this.textSpeedMs };
      const session = new DialogueSession(graph, options);
      const view = session.view();
      const committed = this.dialogueDraft;
      if (committed === null) {
        throw new EngineError('INTERNAL', 'dialogue draft lost before commit', {
          details: { path: 'dialogue' },
          hint: 'report this as a framework bug',
        });
      }
      this.dialogueDraft = null;
      this.state = committed;
      this.dialogueSession = session;
      this.eventLog.push(...events);
      this.eventLog.push({
        type: 'dialogue_started',
        markerId: marker.id,
        npcId: npc.id,
        dialogueId: graph.id,
      });
      return { kind: 'dialogue', markerId: marker.id, npcId: npc.id, dialogueId: graph.id, view };
    } catch (error) {
      this.dialogueDraft = null;
      throw error;
    }
  }

  private applyDialogueEffects(effects: readonly DialogueEffect[]): void {
    const base = cloneJson(this.hostState());
    const events: RpgEvent[] = [];
    this.applyDialogueEffectsToDraft(base, effects, events);
    if (this.dialogueDraft !== null) {
      this.dialogueDraft = base;
    } else {
      this.state = base;
    }
    this.eventLog.push(...events);
  }

  private applyDialogueEffectsToDraft(draft: RpgGameState, effects: readonly DialogueEffect[], events: RpgEvent[]): void {
    for (const effect of effects) {
      switch (effect.type) {
        case 'setFlag':
        case 'setVar':
        case 'addVar': {
          applyVariableEffect(effect, draft.dialogue);
          break;
        }
        case 'addGold': {
          draft.player = changeGold(draft.player, effect.amount);
          events.push({ type: 'gold_changed', gold: draft.player.gold });
          break;
        }
        case 'spendGold': {
          draft.player = changeGold(draft.player, -effect.amount);
          events.push({ type: 'gold_changed', gold: draft.player.gold });
          break;
        }
        case 'giveItem': {
          draft.inventory = addItem(draft.inventory, this.defs.items, effect.itemId, effect.quantity);
          events.push({ type: 'item_gained', itemId: effect.itemId, quantity: effect.quantity });
          this.applyQuestEventDraft(
            draft,
            { type: 'collect', itemId: effect.itemId, count: effect.quantity },
            events,
          );
          break;
        }
        case 'removeItem': {
          draft.inventory = removeItem(draft.inventory, this.defs.items, effect.itemId, effect.quantity);
          events.push({ type: 'item_removed', itemId: effect.itemId, quantity: effect.quantity });
          break;
        }
        case 'startQuest': {
          if (this.defs.quests[effect.questId] === undefined) {
            throw new EngineError('NOT_FOUND', `quest "${effect.questId}" not found`, {
              details: { path: 'effect.questId', questId: effect.questId },
              hint: 'reference a quest in defs.quests',
            });
          }
          const status = getQuestStatus(draft.quests, effect.questId);
          if (status === 'active' || status === 'completed') break;
          draft.quests = acceptQuest(draft.quests, this.defs.quests, effect.questId);
          events.push({ type: 'quest_accepted', questId: effect.questId });
          break;
        }
        case 'completeQuest': {
          if (this.defs.quests[effect.questId] === undefined) {
            throw new EngineError('NOT_FOUND', `quest "${effect.questId}" not found`, {
              details: { path: 'effect.questId', questId: effect.questId },
              hint: 'reference a quest in defs.quests',
            });
          }
          this.completeQuestInternal(draft, effect.questId, false, events);
          break;
        }
        default:
          fail('effect', 'unknown dialogue effect type', 'use a supported dialogue effect');
      }
    }
  }

  advanceDialogue(deltaMs = 0): DialogueView {
    if (this.dialogueSession === null) {
      throw new EngineError('INVALID_STATE', 'no active dialogue', {
        details: { path: 'dialogue' },
        hint: 'interact with an npc to start a dialogue',
      });
    }
    const previousNode = this.dialogueSession.currentNodeId;
    const view = this.dialogueSession.advance(deltaMs);
    if (view.nodeId !== previousNode) {
      this.eventLog.push({ type: 'dialogue_node', nodeId: view.nodeId });
    }
    if (view.finished) {
      this.dialogueSession = null;
      const result = view.result;
      if (result !== undefined) {
        this.eventLog.push({ type: 'dialogue_ended', graphId: result.graphId, endNodeId: result.endNodeId });
      }
    }
    return view;
  }

  chooseDialogue(index: number): DialogueView {
    if (this.dialogueSession === null) {
      throw new EngineError('INVALID_STATE', 'no active dialogue', {
        details: { path: 'dialogue' },
        hint: 'interact with an npc to start a dialogue',
      });
    }
    const previousNode = this.dialogueSession.currentNodeId;
    const view = this.dialogueSession.choose(index);
    if (view.nodeId !== previousNode) {
      this.eventLog.push({ type: 'dialogue_node', nodeId: view.nodeId });
    }
    if (view.finished) {
      this.dialogueSession = null;
      const result = view.result;
      if (result !== undefined) {
        this.eventLog.push({ type: 'dialogue_ended', graphId: result.graphId, endNodeId: result.endNodeId });
      }
    }
    return view;
  }

  skipDialogue(): DialogueView {
    if (this.dialogueSession === null) {
      throw new EngineError('INVALID_STATE', 'no active dialogue', {
        details: { path: 'dialogue' },
        hint: 'interact with an npc to start a dialogue',
      });
    }
    return this.dialogueSession.skip();
  }

  // ── Quests ────────────────────────────────────────────────────────────────

  acceptQuest(questId: string): QuestProgressState {
    this.requireExplorationState('acceptQuest');
    const id = readId(questId, 'questId');
    const draft = cloneJson(this.state);
    const events: RpgEvent[] = [];
    this.acceptQuestDraft(draft, id, events);
    this.state = draft;
    this.eventLog.push(...events);
    const state = getQuestProgress(this.state.quests, id);
    if (state === null) {
      throw new EngineError('INTERNAL', `accepted quest "${id}" missing from log`, {
        details: { path: 'questId', questId: id },
        hint: 'report this as a framework bug',
      });
    }
    return state;
  }

  private acceptQuestDraft(draft: RpgGameState, questId: string, events: RpgEvent[]): void {
    draft.quests = acceptQuest(draft.quests, this.defs.quests, questId);
    events.push({ type: 'quest_accepted', questId });
  }

  turnInQuest(questId: string): QuestTurnInResult {
    this.requireExplorationState('turnInQuest');
    const id = readId(questId, 'questId');
    const draft = cloneJson(this.state);
    const events: RpgEvent[] = [];
    const result = this.completeQuestInternal(draft, id, false, events);
    this.state = draft;
    this.eventLog.push(...events);
    return {
      questId: id,
      completed: result.completed,
      reward: result.reward,
      levelUps: result.levelUps,
    };
  }

  private completeQuestInternal(
    draft: RpgGameState,
    questId: string,
    auto: boolean,
    events: RpgEvent[],
  ): CompleteQuestDraftResult {
    const completed = completeQuest(draft.quests, this.defs.quests, questId);
    draft.quests = completed.log;
    if (completed.changed) {
      events.push({ type: 'quest_completed', questId, auto });
    }
    const claimed = claimQuestReward(draft.quests, this.defs.quests, questId);
    draft.quests = claimed.log;
    let reward: QuestReward | null = null;
    let levelUps: readonly number[] = [];
    if (claimed.reward !== null) {
      reward = claimed.reward;
      levelUps = this.grantRewardToDraft(draft, claimed.reward, events);
      events.push({ type: 'quest_reward', questId, reward: claimed.reward });
    }
    return { completed: completed.changed, reward, levelUps };
  }

  applyQuestEvent(event: QuestEvent): QuestEventOutcome {
    this.requireExplorationState('applyQuestEvent');
    const draft = cloneJson(this.state);
    const events: RpgEvent[] = [];
    const outcome = this.applyQuestEventDraft(draft, event, events);
    this.state = draft;
    this.eventLog.push(...events);
    return outcome;
  }

  private applyQuestEventDraft(draft: RpgGameState, event: QuestEvent, events: RpgEvent[]): QuestEventOutcome {
    const result = applyQuestEvent(draft.quests, this.defs.quests, event);
    draft.quests = result.log;
    for (const delta of result.deltas) {
      events.push({
        type: 'quest_progress',
        questId: delta.questId,
        objectiveId: delta.objectiveId,
        progress: delta.progress,
        target: delta.target,
      });
    }
    const autoCompleted: AutoCompletedQuest[] = [];
    for (const questId of result.newlyReady) {
      const def = this.defs.quests[questId];
      if (def === undefined || def.autoComplete !== true) continue;
      const completed = this.completeQuestInternal(draft, questId, true, events);
      if (completed.reward !== null) {
        autoCompleted.push({ questId, reward: completed.reward, levelUps: completed.levelUps });
      } else if (completed.completed) {
        autoCompleted.push({ questId, reward: { exp: 0, gold: 0, items: [] }, levelUps: completed.levelUps });
      }
    }
    return { deltas: result.deltas, autoCompleted };
  }

  private grantRewardToDraft(draft: RpgGameState, reward: QuestReward, events: RpgEvent[]): readonly number[] {
    const levelUps: number[] = [];
    if (reward.exp > 0) {
      const granted = grantExperience(draft.player, reward.exp, this.defs.items);
      draft.player = granted.character;
      for (const level of granted.levelUps) {
        levelUps.push(level);
        events.push({ type: 'level_up', level });
      }
    }
    if (reward.gold > 0) {
      draft.player = changeGold(draft.player, reward.gold);
      events.push({ type: 'gold_changed', gold: draft.player.gold });
    }
    for (const entry of reward.items) {
      draft.inventory = addItem(draft.inventory, this.defs.items, entry.itemId, entry.quantity);
      events.push({ type: 'item_gained', itemId: entry.itemId, quantity: entry.quantity });
    }
    return levelUps;
  }

  // ── Inventory / equipment facade ──────────────────────────────────────────

  giveItem(itemId: string, quantity: number): { readonly itemId: string; readonly quantity: number; readonly total: number } {
    this.requireExplorationState('giveItem');
    const draft = cloneJson(this.state);
    const events: RpgEvent[] = [];
    draft.inventory = addItem(draft.inventory, this.defs.items, itemId, quantity);
    events.push({ type: 'item_gained', itemId, quantity });
    this.applyQuestEventDraft(draft, { type: 'collect', itemId, count: quantity }, events);
    this.state = draft;
    this.eventLog.push(...events);
    return { itemId, quantity, total: countItem(this.state.inventory, itemId) };
  }

  equip(itemId: string): {
    readonly itemId: string;
    readonly slot: EquipmentSlot;
    readonly previousItemId: string | null;
    readonly stats: CharacterStats;
  } {
    this.requireExplorationState('equip');
    const draft = cloneJson(this.state);
    const result = equipItem(draft.player, draft.inventory, this.defs.items, itemId);
    draft.player = result.character;
    draft.inventory = result.inventory;
    this.state = draft;
    this.eventLog.push({ type: 'item_equipped', itemId, slot: result.slot });
    return {
      itemId,
      slot: result.slot,
      previousItemId: result.previousItemId,
      stats: deriveCharacterStats(this.state.player, this.defs.items),
    };
  }

  unequip(slot: EquipmentSlot): { readonly slot: EquipmentSlot; readonly itemId: string; readonly stats: CharacterStats } {
    this.requireExplorationState('unequip');
    const draft = cloneJson(this.state);
    const result = unequipItem(draft.player, draft.inventory, this.defs.items, slot);
    draft.player = result.character;
    draft.inventory = result.inventory;
    this.state = draft;
    this.eventLog.push({ type: 'item_unequipped', itemId: result.itemId, slot });
    return {
      slot,
      itemId: result.itemId,
      stats: deriveCharacterStats(this.state.player, this.defs.items),
    };
  }

  useItem(itemId: string): {
    readonly itemId: string;
    readonly hpRestored: number;
    readonly mpRestored: number;
    readonly stats: CharacterStats;
  } {
    this.requireExplorationState('useItem');
    const draft = cloneJson(this.state);
    const result = useItem(draft.player, draft.inventory, this.defs.items, itemId);
    draft.player = result.character;
    draft.inventory = result.inventory;
    this.state = draft;
    this.eventLog.push({ type: 'item_used', itemId, hpRestored: result.hpRestored, mpRestored: result.mpRestored });
    return {
      itemId,
      hpRestored: result.hpRestored,
      mpRestored: result.mpRestored,
      stats: deriveCharacterStats(this.state.player, this.defs.items),
    };
  }

  // ── Combat facade ─────────────────────────────────────────────────────────

  startCombat(encounterId: string): CombatState {
    const id = readId(encounterId, 'encounterId');
    this.requireExplorationState('startCombat');
    const map = this.currentMapInternal;
    const marker = map.markerById(id);
    if (marker === null || marker.kind !== 'enemy') {
      throw new EngineError('NOT_FOUND', `enemy encounter "${id}" not found on map "${map.id}"`, {
        details: { path: 'encounterId', encounterId: id, mapId: map.id },
        hint: 'reference an enemy marker on the current map',
      });
    }
    this.requireProximity(marker);
    if (this.state.worldFlags[`defeated:${marker.id}`] === true) {
      throw new EngineError('INVALID_STATE', `enemy "${marker.id}" is already defeated`, {
        details: { path: 'encounterId', encounterId: marker.id },
        hint: 'defeated enemies cannot be fought again',
      });
    }
    return this.startCombatInternal(marker);
  }

  private startCombatInternal(marker: MapMarker): CombatState {
    const enemyId = marker.targetId;
    if (enemyId === undefined) {
      fail(`markers.${marker.id}.targetId`, 'enemy marker requires targetId', 'set targetId to an enemy id');
    }
    const enemy = this.defs.enemies[enemyId];
    if (enemy === undefined) {
      fail(`markers.${marker.id}.targetId`, `unknown enemy "${enemyId}"`, 'reference an enemy in defs.enemies');
    }
    if (this.state.player.hp <= 0) {
      throw new EngineError('INVALID_STATE', 'player has 0 hp and cannot start combat', {
        details: { path: 'player.hp', hp: 0 },
        hint: 'restore hp before starting another battle',
      });
    }
    const derived = deriveCharacterStats(this.state.player, this.defs.items);
    const setup = {
      id: `${marker.id}-combat`,
      party: [
        {
          id: this.state.player.id,
          name: this.state.player.name,
          side: 'party' as const,
          stats: derived,
          hp: this.state.player.hp,
          mp: this.state.player.mp,
          skillIds: this.state.player.skillIds,
        },
      ],
      enemies: [
        {
          id: marker.id,
          name: enemy.name,
          side: 'enemy' as const,
          stats: enemy.stats,
          hp: enemy.stats.maxHp,
          mp: enemy.stats.maxMp,
          skillIds: enemy.skillIds,
        },
      ],
      skills: this.defs.skills,
      items: this.defs.items,
      inventory: cloneJson(this.state.inventory),
      rewards: enemy.rewards,
      critRate: enemy.critRate ?? this.defs.combat.critRate,
      seed: this.state.rngState,
      allowFlee: enemy.allowFlee ?? this.defs.combat.allowFlee,
    };
    const engine = CombatEngine.create(setup);
    this.combatEngine = engine;
    this.combatMeta = { encounterId: marker.id, enemyId: enemy.id };
    const state = engine.getState();
    this.eventLog.push({
      type: 'combat_started',
      encounterId: marker.id,
      enemyId: enemy.id,
      order: [...state.order],
    });
    return state;
  }

  private syncStateFromCombat(): void {
    if (this.combatEngine === null) return;
    const next = cloneJson(this.state);
    const combat = this.combatEngine.getState();
    const ally = combat.combatants.find(
      (combatant) => combatant.side === 'party' && combatant.id === next.player.id,
    );
    if (ally !== undefined) {
      next.player.hp = ally.hp;
      next.player.mp = ally.mp;
    }
    next.inventory = cloneJson(combat.inventory);
    next.rngState = combat.rngState;
    this.state = next;
  }

  combatAction(input: CombatActionInput): CombatActionOutcome {
    if (this.combatEngine === null) {
      throw new EngineError('INVALID_STATE', 'no active combat', {
        details: { path: 'combat' },
        hint: 'interact with an enemy marker to start combat',
      });
    }
    let action: unknown = input;
    if (isRecord(input) && input['actorId'] === undefined) {
      action = { ...input, actorId: this.state.player.id };
    }
    const outcome = this.combatEngine.performAction(action);
    this.syncStateFromCombat();
    this.eventLog.push({
      type: 'combat_action',
      actorId: outcome.actorId,
      actionType: outcome.actionType,
      status: outcome.status,
      round: outcome.round,
    });
    return outcome;
  }

  performEnemyAction(): CombatActionOutcome {
    if (this.combatEngine === null) {
      throw new EngineError('INVALID_STATE', 'no active combat', {
        details: { path: 'combat' },
        hint: 'interact with an enemy marker to start combat',
      });
    }
    const outcome = this.combatEngine.performEnemyAction();
    this.syncStateFromCombat();
    this.eventLog.push({
      type: 'combat_action',
      actorId: outcome.actorId,
      actionType: outcome.actionType,
      status: outcome.status,
      round: outcome.round,
    });
    return outcome;
  }

  endCombat(): CombatEndResult {
    if (this.combatEngine === null || this.combatMeta === null) {
      throw new EngineError('INVALID_STATE', 'no active combat', {
        details: { path: 'combat' },
        hint: 'start combat before calling endCombat',
      });
    }
    const combat = this.combatEngine.getState();
    if (combat.status === 'active') {
      throw new EngineError('INVALID_STATE', 'combat is still active', {
        details: { path: 'combat.status', status: combat.status, round: combat.round },
        hint: 'resolve combat to victory, defeat or fled before ending it',
      });
    }
    const meta = this.combatMeta;
    const draft = cloneJson(this.state);
    const ally = combat.combatants.find((combatant) => combatant.side === 'party' && combatant.id === draft.player.id);
    if (ally !== undefined) {
      draft.player.hp = ally.hp;
      draft.player.mp = ally.mp;
    }
    draft.inventory = cloneJson(combat.inventory);
    draft.rngState = combat.rngState;
    const events: RpgEvent[] = [];
    let reward: QuestReward | null = null;
    let levelUps: readonly number[] = [];
    let deltas: readonly QuestProgressDelta[] = [];
    let autoCompleted: readonly AutoCompletedQuest[] = [];

    if (combat.status === 'victory') {
      const pending: QuestReward | null = combat.rewardsClaimed ? null : cloneJson(combat.rewards) as QuestReward;
      if (pending !== null) {
        reward = pending;
        levelUps = this.grantRewardToDraft(draft, pending, events);
      }
      draft.worldFlags[`defeated:${meta.encounterId}`] = true;
      const outcome = this.applyQuestEventDraft(
        draft,
        { type: 'kill', enemyId: meta.enemyId, count: 1 },
        events,
      );
      deltas = outcome.deltas;
      autoCompleted = outcome.autoCompleted;
      if (pending !== null) {
        const claimed = this.combatEngine.claimRewards();
        if (claimed === null) {
          throw new EngineError('INVALID_STATE', 'combat rewards were already claimed', {
            details: { path: 'combat.rewardsClaimed' },
            hint: 'call endCombat only once per victory',
          });
        }
      }
    }

    this.state = draft;
    this.eventLog.push(...events);
    const endedStatus = combat.status === 'victory' ? 'victory' : combat.status === 'defeat' ? 'defeat' : 'fled';
    this.eventLog.push({
      type: 'combat_ended',
      encounterId: meta.encounterId,
      status: endedStatus,
      reward,
    });
    this.combatEngine = null;
    this.combatMeta = null;
    return {
      status: endedStatus,
      encounterId: meta.encounterId,
      enemyId: meta.enemyId,
      rewards: reward,
      levelUps,
      deltas,
      autoCompleted,
      playerHp: this.state.player.hp,
      playerMp: this.state.player.mp,
    };
  }
}

export function createRpgGame(defs: RpgGameDefs, options?: RpgGameOptions): RpgGame {
  return new RpgGame(defs, options);
}
