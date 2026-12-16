/**
 * 回合制战斗独立状态机（不依赖核心主循环；由外部动作/固定顺序推进）。
 *
 * 确定性约定：
 * - 行动顺序：每轮开始时按 speed 降序、id 升序（字典序）排序存活参与者。
 * - 普通攻击伤害 = max(1, attack - defense)。
 * - 技能伤害 = max(1, attack + skill.power - defense)；治疗 = max(1, skill.power)，钳制到 maxHp。
 * - 暴击（仅 critRate > 0 时消耗注入 RNG）：伤害 = max(1, floor(damage * 3 / 2))。
 * - 防御状态：受到伤害 = max(1, floor(damage / 2))；在该角色下个回合开始时解除。
 * - 技能冷却：使用后设为 cooldown；该角色下个回合开始时减 1。
 * - 逃跑：allowFlee 为 true 时必定成功，状态变为 fled，不发奖励。
 * - 奖励：胜利后 `claimRewards()` 只返回一次，重复调用返回 null。
 */

import { EngineError } from '@ventogame/core';

import type {
  CharacterStats,
  InventoryState,
  ItemCatalog,
  QuestReward,
  QuestRewardDef,
  SkillCatalog,
  SkillDef,
} from './types';
import { normalizeQuestReward } from './types';
import { validateItemCatalog, validateInventoryState, createInventory, removeItem } from './inventory';
import { validateSkillCatalog } from './skill';
import {
  assertNoUnknownKeys,
  cloneJson,
  fail,
  isRecord,
  readBoolean,
  readFiniteNumber,
  readId,
  readInteger,
  readRewardItems,
  readString,
} from './validate';

export type CombatSide = 'party' | 'enemy';
export type CombatStatus = 'active' | 'victory' | 'defeat' | 'fled';

export interface CombatantSetup {
  readonly id: string;
  readonly name: string;
  readonly side: CombatSide;
  readonly stats: CharacterStats;
  readonly hp?: number;
  readonly mp?: number;
  readonly skillIds?: readonly string[];
}

export interface CombatSetup {
  readonly id: string;
  readonly party: readonly CombatantSetup[];
  readonly enemies: readonly CombatantSetup[];
  readonly skills: SkillCatalog;
  readonly items?: ItemCatalog;
  readonly inventory?: InventoryState;
  readonly rewards?: QuestRewardDef;
  readonly critRate?: number;
  readonly seed?: number;
  readonly allowFlee?: boolean;
}

export interface CombatantState {
  id: string;
  name: string;
  side: CombatSide;
  stats: CharacterStats;
  hp: number;
  mp: number;
  skillIds: string[];
  cooldowns: Record<string, number>;
  defending: boolean;
}

export interface CombatLogCombatStart {
  readonly type: 'combat_start';
  readonly round: number;
  readonly order: readonly string[];
}

export interface CombatLogRoundStart {
  readonly type: 'round_start';
  readonly round: number;
  readonly order: readonly string[];
}

export interface CombatLogTurnStart {
  readonly type: 'turn_start';
  readonly actorId: string;
  readonly round: number;
}

export interface CombatLogAttack {
  readonly type: 'attack';
  readonly actorId: string;
  readonly targetId: string;
  readonly damage: number;
  readonly targetHp: number;
  readonly crit: boolean;
  readonly defended: boolean;
}

export interface CombatLogSkillTarget {
  readonly targetId: string;
  readonly damage?: number;
  readonly heal?: number;
  readonly hp: number;
  readonly crit?: boolean;
  readonly defended?: boolean;
}

export interface CombatLogSkill {
  readonly type: 'skill';
  readonly actorId: string;
  readonly skillId: string;
  readonly mpCost: number;
  readonly targets: readonly CombatLogSkillTarget[];
}

export interface CombatLogItem {
  readonly type: 'item';
  readonly actorId: string;
  readonly itemId: string;
  readonly hpRestored: number;
  readonly mpRestored: number;
  readonly hp: number;
  readonly mp: number;
}

export interface CombatLogDefend {
  readonly type: 'defend';
  readonly actorId: string;
}

export interface CombatLogFlee {
  readonly type: 'flee';
  readonly actorId: string;
}

export interface CombatLogDefeated {
  readonly type: 'defeated';
  readonly combatantId: string;
}

export interface CombatLogCombatEnd {
  readonly type: 'combat_end';
  readonly status: CombatStatus;
  readonly round: number;
}

export type CombatLogEvent =
  | CombatLogCombatStart
  | CombatLogRoundStart
  | CombatLogTurnStart
  | CombatLogAttack
  | CombatLogSkill
  | CombatLogItem
  | CombatLogDefend
  | CombatLogFlee
  | CombatLogDefeated
  | CombatLogCombatEnd;

export interface CombatState {
  id: string;
  status: CombatStatus;
  round: number;
  order: string[];
  turnIndex: number;
  currentActorId: string | null;
  combatants: CombatantState[];
  inventory: InventoryState;
  log: CombatLogEvent[];
  rngState: number;
  critRate: number;
  allowFlee: boolean;
  rewards: QuestReward;
  rewardsClaimed: boolean;
}

export type CombatActionInput =
  | { readonly type: 'attack'; readonly actorId?: string; readonly targetId: string }
  | {
      readonly type: 'skill';
      readonly actorId?: string;
      readonly skillId: string;
      readonly targetId?: string;
    }
  | { readonly type: 'item'; readonly actorId?: string; readonly itemId: string }
  | { readonly type: 'defend'; readonly actorId?: string }
  | { readonly type: 'flee'; readonly actorId?: string };

export interface CombatActionOutcome {
  readonly actionType: CombatActionInput['type'];
  readonly actorId: string;
  readonly events: readonly CombatLogEvent[];
  readonly status: CombatStatus;
  readonly round: number;
  readonly currentActorId: string | null;
}

export interface CombatRestoreContext {
  readonly skills: SkillCatalog;
  readonly items?: ItemCatalog;
}

export interface RandomStep {
  readonly state: number;
  readonly value: number;
}

const UINT32_MAX = 0xffff_ffff;

export function nextRandom(state: number): RandomStep {
  const validated = readInteger(state, 'rng.state', 0, UINT32_MAX);
  const nextState = (validated + 0x6d2b79f5) >>> 0;
  let t = nextState;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  const value = ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  return { state: nextState, value };
}

export function rollCrit(state: number, critRate: number): { readonly state: number; readonly crit: boolean } {
  const rate = readFiniteNumber(critRate, 'critRate', { min: 0, max: 100 });
  if (rate <= 0) return { state, crit: false };
  const step = nextRandom(state);
  return { state: step.state, crit: step.value * 100 < rate };
}

function validateCombatReward(raw: unknown, path: string): QuestReward {
  if (raw === undefined) return { exp: 0, gold: 0, items: [] };
  if (!isRecord(raw)) {
    fail(path, 'rewards must be an object', 'provide { exp?, gold?, items? }');
  }
  assertNoUnknownKeys(raw, ['exp', 'gold', 'items'], path);
  const exp = raw['exp'] === undefined ? 0 : readInteger(raw['exp'], `${path}.exp`, 0, 9_999_999);
  const gold = raw['gold'] === undefined ? 0 : readInteger(raw['gold'], `${path}.gold`, 0, 9_999_999);
  const items = raw['items'] === undefined ? [] : readRewardItems(raw['items'], `${path}.items`);
  return { exp, gold, items };
}

function compareCombatants(a: CombatantState, b: CombatantState): number {
  if (a.stats.speed !== b.stats.speed) return b.stats.speed - a.stats.speed;
  if (a.id < b.id) return -1;
  if (a.id > b.id) return 1;
  return 0;
}

function computeOrder(combatants: readonly CombatantState[]): string[] {
  return combatants
    .filter((combatant) => combatant.hp > 0)
    .slice()
    .sort(compareCombatants)
    .map((combatant) => combatant.id);
}

function findCombatant(state: CombatState, id: string): CombatantState | undefined {
  return state.combatants.find((combatant) => combatant.id === id);
}

function requireCombatant(state: CombatState, id: string, path = 'combatantId'): CombatantState {
  const found = findCombatant(state, id);
  if (found === undefined) {
    throw new EngineError('NOT_FOUND', `combatant "${id}" not found`, {
      details: { path, id },
      hint: 'reference a combatant in the current combat',
    });
  }
  return found;
}

function validateCombatantSetup(
  raw: unknown,
  path: string,
  expectedSide: CombatSide,
  skills: SkillCatalog,
  seenIds: Set<string>,
): CombatantState {
  if (!isRecord(raw)) {
    fail(path, 'combatant setup must be an object', 'provide a combatant setup object');
  }
  assertNoUnknownKeys(raw, ['id', 'name', 'side', 'stats', 'hp', 'mp', 'skillIds'], path);
  const id = readId(raw['id'], `${path}.id`);
  if (seenIds.has(id)) {
    fail(`${path}.id`, `duplicate combatant id "${id}"`, 'use unique combatant ids');
  }
  seenIds.add(id);
  const name = readString(raw['name'], `${path}.name`, { maxLength: 128 });
  if (raw['side'] !== undefined) {
    if (raw['side'] !== expectedSide) {
      fail(`${path}.side`, `combatant side must be "${expectedSide}"`, `set side to "${expectedSide}" or omit it`);
    }
  }
  const stats = readStats(raw['stats'], `${path}.stats`);
  const hp = raw['hp'] === undefined ? stats.maxHp : readInteger(raw['hp'], `${path}.hp`, 1, stats.maxHp);
  const mp = raw['mp'] === undefined ? stats.maxMp : readInteger(raw['mp'], `${path}.mp`, 0, stats.maxMp);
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
  return {
    id,
    name,
    side: expectedSide,
    stats,
    hp,
    mp,
    skillIds,
    cooldowns: {},
    defending: false,
  };
}

function readStats(raw: unknown, path: string): CharacterStats {
  if (!isRecord(raw)) {
    fail(path, 'stats must be an object', 'provide { maxHp, maxMp, attack, defense, speed }');
  }
  assertNoUnknownKeys(raw, ['maxHp', 'maxMp', 'attack', 'defense', 'speed'], path);
  return {
    maxHp: readInteger(raw['maxHp'], `${path}.maxHp`, 1, 9_999_999),
    maxMp: readInteger(raw['maxMp'], `${path}.maxMp`, 0, 9_999_999),
    attack: readInteger(raw['attack'], `${path}.attack`, 0, 9_999_999),
    defense: readInteger(raw['defense'], `${path}.defense`, 0, 9_999_999),
    speed: readInteger(raw['speed'], `${path}.speed`, 0, 9_999_999),
  };
}

const LOG_EVENT_TYPES = new Set<string>([
  'combat_start',
  'round_start',
  'turn_start',
  'attack',
  'skill',
  'item',
  'defend',
  'flee',
  'defeated',
  'combat_end',
]);

function validateCombatSnapshot(
  raw: unknown,
  skills: SkillCatalog,
  items: ItemCatalog | undefined,
): CombatState {
  if (!isRecord(raw)) {
    fail('combat', 'combat snapshot must be an object', 'provide CombatEngine.serialize() output');
  }
  assertNoUnknownKeys(
    raw,
    [
      'id',
      'status',
      'round',
      'order',
      'turnIndex',
      'currentActorId',
      'combatants',
      'inventory',
      'log',
      'rngState',
      'critRate',
      'allowFlee',
      'rewards',
      'rewardsClaimed',
    ],
    'combat',
  );
  const id = readId(raw['id'], 'combat.id');
  const status = raw['status'];
  if (status !== 'active' && status !== 'victory' && status !== 'defeat' && status !== 'fled') {
    fail('combat.status', `invalid combat status "${String(status)}"`, 'use active, victory, defeat or fled');
  }
  const round = readInteger(raw['round'], 'combat.round', 1, 9999);
  const critRate = readFiniteNumber(raw['critRate'], 'combat.critRate', { min: 0, max: 100 });
  const allowFlee = readBoolean(raw['allowFlee'], 'combat.allowFlee');
  const rngState = readInteger(raw['rngState'], 'combat.rngState', 0, UINT32_MAX);
  const rewards = validateCombatReward(raw['rewards'], 'combat.rewards');
  const rewardsClaimed = readBoolean(raw['rewardsClaimed'], 'combat.rewardsClaimed');
  if (rewardsClaimed && status !== 'victory') {
    fail('combat.rewardsClaimed', 'rewardsClaimed can only be true on victory', 'reset rewardsClaimed or fix status');
  }
  if (!Array.isArray(raw['combatants']) || raw['combatants'].length === 0) {
    fail('combat.combatants', 'must be a non-empty array', 'provide combatant states');
  }
  const combatants: CombatantState[] = [];
  const ids = new Set<string>();
  for (let i = 0; i < raw['combatants'].length; i += 1) {
    const entryPath = `combat.combatants[${i}]`;
    const entry = raw['combatants'][i];
    if (!isRecord(entry)) {
      fail(entryPath, 'combatant state must be an object', 'provide a combatant state');
    }
    assertNoUnknownKeys(
      entry,
      ['id', 'name', 'side', 'stats', 'hp', 'mp', 'skillIds', 'cooldowns', 'defending'],
      entryPath,
    );
    const cid = readId(entry['id'], `${entryPath}.id`);
    if (ids.has(cid)) {
      fail(`${entryPath}.id`, `duplicate combatant id "${cid}"`, 'use unique combatant ids');
    }
    ids.add(cid);
    const name = readString(entry['name'], `${entryPath}.name`, { maxLength: 128 });
    if (entry['side'] !== 'party' && entry['side'] !== 'enemy') {
      fail(`${entryPath}.side`, `invalid side "${String(entry['side'])}"`, 'use "party" or "enemy"');
    }
    const side = entry['side'];
    const stats = readStats(entry['stats'], `${entryPath}.stats`);
    const hp = readInteger(entry['hp'], `${entryPath}.hp`, 0, stats.maxHp);
    const mp = readInteger(entry['mp'], `${entryPath}.mp`, 0, stats.maxMp);
    if (!Array.isArray(entry['skillIds'])) {
      fail(`${entryPath}.skillIds`, 'must be an array', 'provide skill ids');
    }
    const skillIds = entry['skillIds'].map((value, index) => readId(value, `${entryPath}.skillIds[${index}]`));
    if (new Set(skillIds).size !== skillIds.length) {
      fail(`${entryPath}.skillIds`, 'skillIds must be unique', 'remove duplicate skill ids');
    }
    for (let j = 0; j < skillIds.length; j += 1) {
      if (skills[skillIds[j] as string] === undefined) {
        fail(`${entryPath}.skillIds[${j}]`, `unknown skill "${String(skillIds[j])}"`, 'reference a skill in the skill catalog');
      }
    }
    if (!isRecord(entry['cooldowns'])) {
      fail(`${entryPath}.cooldowns`, 'must be an object', 'provide skill cooldown map');
    }
    const cooldowns: Record<string, number> = {};
    for (const key of Object.keys(entry['cooldowns']).sort()) {
      readId(key, `${entryPath}.cooldowns.${key}`);
      if (!skillIds.includes(key)) {
        fail(`${entryPath}.cooldowns.${key}`, `unknown skill "${key}" in cooldowns`, 'only track learned skills');
      }
      const value = readInteger(entry['cooldowns'][key], `${entryPath}.cooldowns.${key}`, 0, 99);
      if (value > 0) cooldowns[key] = value;
    }
    const defending = readBoolean(entry['defending'], `${entryPath}.defending`);
    combatants.push({ id: cid, name, side, stats, hp, mp, skillIds, cooldowns, defending });
  }
  const partyCount = combatants.filter((entry) => entry.side === 'party').length;
  const enemyCount = combatants.filter((entry) => entry.side === 'enemy').length;
  if (partyCount === 0 || enemyCount === 0) {
    fail('combat.combatants', 'combat must contain at least one party and one enemy combatant', 'add missing side');
  }
  const aliveParty = combatants.filter((entry) => entry.side === 'party' && entry.hp > 0).length;
  const aliveEnemies = combatants.filter((entry) => entry.side === 'enemy' && entry.hp > 0).length;
  if (status === 'active') {
    if (aliveParty === 0 || aliveEnemies === 0) {
      fail('combat.status', 'active combat must have living combatants on both sides', 'end the combat or revive combatants');
    }
  } else if (status === 'victory') {
    if (aliveEnemies !== 0 || aliveParty === 0) {
      fail('combat.status', 'victory requires all enemies defeated and at least one living party member', 'fix status or hp values');
    }
  } else if (status === 'defeat') {
    if (aliveParty !== 0 || aliveEnemies === 0) {
      fail('combat.status', 'defeat requires all party members defeated and a living enemy', 'fix status or hp values');
    }
  }
  if (!Array.isArray(raw['order'])) {
    fail('combat.order', 'must be an array of combatant ids', 'provide turn order');
  }
  const order = raw['order'].map((value, index) => readId(value, `combat.order[${index}]`));
  if (new Set(order).size !== order.length) {
    fail('combat.order', 'order ids must be unique', 'remove duplicate entries from order');
  }
  for (let i = 0; i < order.length; i += 1) {
    if (!ids.has(order[i] as string)) {
      fail(`combat.order[${i}]`, `unknown combatant "${String(order[i])}"`, 'reference a combatant in this combat');
    }
  }
  const turnIndex = readInteger(raw['turnIndex'], 'combat.turnIndex', -1, 9999);
  const currentActorId =
    raw['currentActorId'] === null ? null : readId(raw['currentActorId'], 'combat.currentActorId');
  if (status === 'active') {
    const expectedOrder = computeOrder(combatants);
    if (order.length !== expectedOrder.length || order.some((entry, index) => entry !== expectedOrder[index])) {
      fail('combat.order', 'active order must match alive combatants sorted by speed desc, id asc', 'recompute turn order');
    }
    if (turnIndex < 0 || turnIndex >= order.length) {
      fail('combat.turnIndex', 'turnIndex out of range for active combat', 'provide a valid turn index');
    }
    if (currentActorId !== order[turnIndex]) {
      fail('combat.currentActorId', 'currentActorId must match order[turnIndex]', 'fix currentActorId');
    }
  } else {
    if (turnIndex !== -1) {
      fail('combat.turnIndex', 'ended combat must have turnIndex -1', 'set turnIndex to -1');
    }
    if (currentActorId !== null) {
      fail('combat.currentActorId', 'ended combat must have currentActorId null', 'set currentActorId to null');
    }
  }
  if (!Array.isArray(raw['log'])) {
    fail('combat.log', 'must be an array', 'provide combat log events');
  }
  for (let i = 0; i < raw['log'].length; i += 1) {
    const entry = raw['log'][i];
    if (!isRecord(entry) || typeof entry['type'] !== 'string' || !LOG_EVENT_TYPES.has(entry['type'])) {
      fail(`combat.log[${i}]`, 'invalid combat log event', 'use structured combat log events produced by CombatEngine');
    }
  }
  const inventory = validateInventoryState(raw['inventory'], {
    ...(items === undefined ? {} : { items }),
    path: 'combat.inventory',
  });
  return {
    id,
    status,
    round,
    order,
    turnIndex,
    currentActorId,
    combatants,
    inventory,
    log: cloneJson(raw['log']) as CombatLogEvent[],
    rngState,
    critRate,
    allowFlee,
    rewards,
    rewardsClaimed,
  };
}

function validateCombatAction(raw: unknown): CombatActionInput {
  if (!isRecord(raw)) {
    fail('action', 'combat action must be an object', 'provide { type, ... }');
  }
  const type = raw['type'];
  const actorIdPath = 'action.actorId';
  const readOptionalActor = (): { readonly actorId?: string } => {
    if (raw['actorId'] === undefined) return {};
    return { actorId: readId(raw['actorId'], actorIdPath) };
  };
  switch (type) {
    case 'attack': {
      assertNoUnknownKeys(raw, ['type', 'actorId', 'targetId'], 'action');
      return { type: 'attack', ...readOptionalActor(), targetId: readId(raw['targetId'], 'action.targetId') };
    }
    case 'skill': {
      assertNoUnknownKeys(raw, ['type', 'actorId', 'skillId', 'targetId'], 'action');
      const targetId = raw['targetId'] === undefined ? undefined : readId(raw['targetId'], 'action.targetId');
      return {
        type: 'skill',
        ...readOptionalActor(),
        skillId: readId(raw['skillId'], 'action.skillId'),
        ...(targetId === undefined ? {} : { targetId }),
      };
    }
    case 'item': {
      assertNoUnknownKeys(raw, ['type', 'actorId', 'itemId'], 'action');
      return { type: 'item', ...readOptionalActor(), itemId: readId(raw['itemId'], 'action.itemId') };
    }
    case 'defend':
    case 'flee': {
      assertNoUnknownKeys(raw, ['type', 'actorId'], 'action');
      return { type, ...readOptionalActor() };
    }
    default:
      fail('action.type', `unknown combat action type "${String(type)}"`, 'use attack, skill, item, defend or flee');
  }
}

export class CombatEngine {
  private state: CombatState;
  private readonly skillCatalog: SkillCatalog;
  private readonly itemCatalog: ItemCatalog;

  private constructor(state: CombatState, skills: SkillCatalog, items: ItemCatalog) {
    this.state = state;
    this.skillCatalog = skills;
    this.itemCatalog = items;
  }

  static create(setupRaw: unknown): CombatEngine {
    if (!isRecord(setupRaw)) {
      fail('combatSetup', 'combat setup must be an object', 'provide CombatSetup');
    }
    assertNoUnknownKeys(
      setupRaw,
      ['id', 'party', 'enemies', 'skills', 'items', 'inventory', 'rewards', 'critRate', 'seed', 'allowFlee'],
      'combatSetup',
    );
    const id = readId(setupRaw['id'], 'combatSetup.id');
    const skills = validateSkillCatalog(setupRaw['skills']);
    const items =
      setupRaw['items'] === undefined ? {} : validateItemCatalog(setupRaw['items']);
    const inventory =
      setupRaw['inventory'] === undefined
        ? createInventory(20)
        : validateInventoryState(setupRaw['inventory'], {
            items: items,
            path: 'combatSetup.inventory',
          });
    if (!Array.isArray(setupRaw['party']) || setupRaw['party'].length === 0) {
      fail('combatSetup.party', 'must be a non-empty array', 'provide at least one party combatant');
    }
    if (!Array.isArray(setupRaw['enemies']) || setupRaw['enemies'].length === 0) {
      fail('combatSetup.enemies', 'must be a non-empty array', 'provide at least one enemy combatant');
    }
    const seenIds = new Set<string>();
    const combatants: CombatantState[] = [];
    for (let i = 0; i < setupRaw['party'].length; i += 1) {
      combatants.push(validateCombatantSetup(setupRaw['party'][i], `combatSetup.party[${i}]`, 'party', skills, seenIds));
    }
    for (let i = 0; i < setupRaw['enemies'].length; i += 1) {
      combatants.push(
        validateCombatantSetup(setupRaw['enemies'][i], `combatSetup.enemies[${i}]`, 'enemy', skills, seenIds),
      );
    }
    const rewards = validateCombatReward(setupRaw['rewards'], 'combatSetup.rewards');
    const critRate =
      setupRaw['critRate'] === undefined
        ? 0
        : readFiniteNumber(setupRaw['critRate'], 'combatSetup.critRate', { min: 0, max: 100 });
    const seed =
      setupRaw['seed'] === undefined ? 1 : readInteger(setupRaw['seed'], 'combatSetup.seed', 0, UINT32_MAX);
    const allowFlee =
      setupRaw['allowFlee'] === undefined ? true : readBoolean(setupRaw['allowFlee'], 'combatSetup.allowFlee');
    const order = computeOrder(combatants);
    const firstActor = order[0] as string;
    const log: CombatLogEvent[] = [
      { type: 'combat_start', round: 1, order: [...order] },
      { type: 'round_start', round: 1, order: [...order] },
    ];
    const state: CombatState = {
      id,
      status: 'active',
      round: 1,
      order,
      turnIndex: 0,
      currentActorId: firstActor,
      combatants,
      inventory,
      log,
      rngState: seed,
      critRate,
      allowFlee,
      rewards,
      rewardsClaimed: false,
    };
    CombatEngine.prepareActorTurn(state, firstActor);
    log.push({ type: 'turn_start', actorId: firstActor, round: 1 });
    return new CombatEngine(state, skills, items);
  }

  static restore(snapshotRaw: unknown, context: CombatRestoreContext): CombatEngine {
    if (!isRecord(context)) {
      fail('combatContext', 'restore context must be an object', 'provide { skills, items? }');
    }
    assertNoUnknownKeys(context, ['skills', 'items'], 'combatContext');
    const skills = validateSkillCatalog(context.skills);
    const items = context.items === undefined ? {} : validateItemCatalog(context.items);
    const state = validateCombatSnapshot(snapshotRaw, skills, context.items === undefined ? undefined : items);
    return new CombatEngine(state, skills, items);
  }

  private static prepareActorTurn(state: CombatState, actorId: string): void {
    const actor = findCombatant(state, actorId);
    if (actor === undefined) return;
    actor.defending = false;
    const nextCooldowns: Record<string, number> = {};
    for (const [skillId, value] of Object.entries(actor.cooldowns)) {
      if (value > 1) nextCooldowns[skillId] = value - 1;
    }
    actor.cooldowns = nextCooldowns;
  }

  getState(): CombatState {
    return cloneJson(this.state);
  }

  get status(): CombatStatus {
    return this.state.status;
  }

  get round(): number {
    return this.state.round;
  }

  get currentActorId(): string | null {
    return this.state.currentActorId;
  }

  getCurrentActor(): CombatantState | null {
    if (this.state.currentActorId === null) return null;
    const actor = findCombatant(this.state, this.state.currentActorId);
    return actor === undefined ? null : cloneJson(actor);
  }

  private applyDamage(
    draft: CombatState,
    target: CombatantState,
    baseDamage: number,
  ): { readonly damage: number; readonly crit: boolean; readonly defended: boolean } {
    let damage = Math.max(1, baseDamage);
    let crit = false;
    if (draft.critRate > 0) {
      const roll = rollCrit(draft.rngState, draft.critRate);
      draft.rngState = roll.state;
      crit = roll.crit;
      if (crit) damage = Math.max(1, Math.floor((damage * 3) / 2));
    }
    const defended = target.defending;
    if (defended) damage = Math.max(1, Math.floor(damage / 2));
    target.hp = Math.max(0, target.hp - damage);
    return { damage, crit, defended };
  }

  private resolveActor(draft: CombatState, input: CombatActionInput): CombatantState {
    if (draft.currentActorId === null) {
      throw new EngineError('INVALID_STATE', 'combat has no current actor', {
        details: { path: 'combat.currentActorId' },
        hint: 'start a new combat',
      });
    }
    if (input.actorId !== undefined && input.actorId !== draft.currentActorId) {
      throw new EngineError('INVALID_STATE', `it is not "${input.actorId}"'s turn`, {
        details: { path: 'action.actorId', expected: draft.currentActorId, actual: input.actorId },
        hint: `only the current actor "${draft.currentActorId}" may act`,
      });
    }
    const actor = requireCombatant(draft, input.actorId ?? draft.currentActorId, 'action.actorId');
    if (actor.hp <= 0) {
      throw new EngineError('INVALID_STATE', `combatant "${actor.id}" is defeated`, {
        details: { path: 'action.actorId', actorId: actor.id },
        hint: 'defeated combatants cannot act',
      });
    }
    return actor;
  }

  performAction(inputRaw: unknown): CombatActionOutcome {
    const input = validateCombatAction(inputRaw);
    if (this.state.status !== 'active') {
      throw new EngineError('INVALID_STATE', `combat already ended with status "${this.state.status}"`, {
        details: { path: 'combat.status', status: this.state.status },
        hint: 'end or inspect the finished combat; no more actions are allowed',
      });
    }
    const draft = cloneJson(this.state);
    const actor = this.resolveActor(draft, input);
    const actorId = actor.id;
    const events: CombatLogEvent[] = [];
    const push = (event: CombatLogEvent): void => {
      events.push(event);
      draft.log.push(cloneJson(event));
    };

    let ended = false;
    if (input.type === 'attack') {
      const target = requireCombatant(draft, input.targetId, 'action.targetId');
      if (target.side === actor.side) {
        throw new EngineError('INVALID_ARGUMENT', `cannot attack ally "${target.id}"`, {
          details: { path: 'action.targetId', actorId, targetId: target.id },
          hint: 'choose a living opponent as target',
        });
      }
      if (target.hp <= 0) {
        throw new EngineError('INVALID_STATE', `target "${target.id}" is already defeated`, {
          details: { path: 'action.targetId', targetId: target.id },
          hint: 'choose a living target',
        });
      }
      const result = this.applyDamage(draft, target, actor.stats.attack - target.stats.defense);
      push({
        type: 'attack',
        actorId,
        targetId: target.id,
        damage: result.damage,
        targetHp: target.hp,
        crit: result.crit,
        defended: result.defended,
      });
      if (target.hp === 0) push({ type: 'defeated', combatantId: target.id });
    } else if (input.type === 'skill') {
      const skill = this.skillCatalog[input.skillId];
      if (skill === undefined) {
        throw new EngineError('NOT_FOUND', `skill "${input.skillId}" not found`, {
          details: { path: 'action.skillId', skillId: input.skillId },
          hint: 'use a skill from the skill catalog',
        });
      }
      if (!actor.skillIds.includes(skill.id)) {
        throw new EngineError('INVALID_ARGUMENT', `actor "${actorId}" has not learned skill "${skill.id}"`, {
          details: { path: 'action.skillId', actorId, skillId: skill.id },
          hint: 'use a skill in the actor skillIds list',
        });
      }
      const cooldown = actor.cooldowns[skill.id] ?? 0;
      if (cooldown > 0) {
        throw new EngineError('INVALID_STATE', `skill "${skill.id}" is on cooldown (${cooldown} turn(s))`, {
          details: { path: 'action.skillId', skillId: skill.id, cooldown },
          hint: 'choose another action until the cooldown reaches 0',
        });
      }
      if (actor.mp < skill.mpCost) {
        throw new EngineError('INVALID_STATE', `not enough mp for skill "${skill.id}"`, {
          details: { path: 'action.skillId', skillId: skill.id, mp: actor.mp, mpCost: skill.mpCost },
          hint: 'restore mp or choose a cheaper action',
        });
      }
      const targetsLog: CombatLogSkillTarget[] = [];
      const defeatedIds: string[] = [];
      if (skill.kind === 'heal') {
        if (input.targetId !== undefined && input.targetId !== actorId) {
          throw new EngineError('INVALID_ARGUMENT', `heal skill "${skill.id}" only targets self`, {
            details: { path: 'action.targetId', skillId: skill.id },
            hint: 'omit targetId or set it to the actor id',
          });
        }
        const healAmount = Math.max(1, skill.power);
        const nextHp = Math.min(actor.stats.maxHp, actor.hp + healAmount);
        const actualHeal = nextHp - actor.hp;
        actor.hp = nextHp;
        targetsLog.push({ targetId: actorId, heal: actualHeal, hp: actor.hp });
      } else if (skill.target === 'enemy') {
        if (input.targetId === undefined) {
          throw new EngineError('INVALID_ARGUMENT', `skill "${skill.id}" requires a targetId`, {
            details: { path: 'action.targetId', skillId: skill.id },
            hint: 'provide targetId for a single-target skill',
          });
        }
        const target = requireCombatant(draft, input.targetId, 'action.targetId');
        if (target.side === actor.side) {
          throw new EngineError('INVALID_ARGUMENT', `cannot target ally "${target.id}" with damage skill`, {
            details: { path: 'action.targetId', targetId: target.id },
            hint: 'choose a living opponent',
          });
        }
        if (target.hp <= 0) {
          throw new EngineError('INVALID_STATE', `target "${target.id}" is already defeated`, {
            details: { path: 'action.targetId', targetId: target.id },
            hint: 'choose a living target',
          });
        }
        const result = this.applyDamage(
          draft,
          target,
          actor.stats.attack + skill.power - target.stats.defense,
        );
        targetsLog.push({
          targetId: target.id,
          damage: result.damage,
          hp: target.hp,
          crit: result.crit,
          defended: result.defended,
        });
        if (target.hp === 0) defeatedIds.push(target.id);
      } else {
        if (input.targetId !== undefined) {
          throw new EngineError('INVALID_ARGUMENT', `all-enemies skill "${skill.id}" must not specify targetId`, {
            details: { path: 'action.targetId', skillId: skill.id },
            hint: 'omit targetId for an all-enemies skill',
          });
        }
        const targets = draft.combatants.filter((entry) => entry.side !== actor.side && entry.hp > 0);
        for (const target of targets) {
          const result = this.applyDamage(
            draft,
            target,
            actor.stats.attack + skill.power - target.stats.defense,
          );
          targetsLog.push({
            targetId: target.id,
            damage: result.damage,
            hp: target.hp,
            crit: result.crit,
            defended: result.defended,
          });
          if (target.hp === 0) defeatedIds.push(target.id);
        }
      }
      actor.mp -= skill.mpCost;
      const cooldownValue = skill.cooldown ?? 0;
      if (cooldownValue > 0) {
        actor.cooldowns = {
          ...actor.cooldowns,
          [skill.id]: cooldownValue,
        };
      }
      push({
        type: 'skill',
        actorId,
        skillId: skill.id,
        mpCost: skill.mpCost,
        targets: targetsLog,
      });
      for (const defeatedId of defeatedIds) push({ type: 'defeated', combatantId: defeatedId });
    } else if (input.type === 'item') {
      if (actor.side !== 'party') {
        throw new EngineError('INVALID_STATE', 'enemy combatants cannot use party inventory items', {
          details: { path: 'action.itemId', actorId },
          hint: 'only party members may use consumables',
        });
      }
      const item = this.itemCatalog[input.itemId];
      if (item === undefined) {
        throw new EngineError('NOT_FOUND', `item "${input.itemId}" not found`, {
          details: { path: 'action.itemId', itemId: input.itemId },
          hint: 'use an item from the item catalog',
        });
      }
      if (item.kind !== 'consumable' || item.effect === undefined) {
        throw new EngineError('INVALID_ARGUMENT', `item "${item.id}" is not consumable`, {
          details: { path: 'action.itemId', itemId: item.id, kind: item.kind },
          hint: 'only consumables can be used in combat',
        });
      }
      const nextHp = Math.min(actor.stats.maxHp, actor.hp + (item.effect.hp ?? 0));
      const nextMp = Math.min(actor.stats.maxMp, actor.mp + (item.effect.mp ?? 0));
      const hpRestored = nextHp - actor.hp;
      const mpRestored = nextMp - actor.mp;
      if (hpRestored === 0 && mpRestored === 0) {
        throw new EngineError('INVALID_STATE', `using "${item.id}" would have no effect`, {
          details: { path: 'action.itemId', itemId: item.id, hp: actor.hp, mp: actor.mp },
          hint: 'use consumables only when they restore something',
        });
      }
      draft.inventory = removeItem(draft.inventory, this.itemCatalog, item.id, 1);
      actor.hp = nextHp;
      actor.mp = nextMp;
      push({
        type: 'item',
        actorId,
        itemId: item.id,
        hpRestored,
        mpRestored,
        hp: actor.hp,
        mp: actor.mp,
      });
    } else if (input.type === 'defend') {
      actor.defending = true;
      push({ type: 'defend', actorId });
    } else {
      if (!draft.allowFlee) {
        throw new EngineError('INVALID_STATE', 'fleeing is not allowed in this combat', {
          details: { path: 'action.type', allowFlee: false },
          hint: 'choose attack, skill, item or defend',
        });
      }
      push({ type: 'flee', actorId });
      draft.status = 'fled';
      draft.currentActorId = null;
      draft.turnIndex = -1;
      push({ type: 'combat_end', status: 'fled', round: draft.round });
      ended = true;
    }

    if (!ended) {
      const aliveParty = draft.combatants.filter((entry) => entry.side === 'party' && entry.hp > 0).length;
      const aliveEnemies = draft.combatants.filter((entry) => entry.side === 'enemy' && entry.hp > 0).length;
      if (aliveEnemies === 0) {
        draft.status = 'victory';
        draft.currentActorId = null;
        draft.turnIndex = -1;
        push({ type: 'combat_end', status: 'victory', round: draft.round });
      } else if (aliveParty === 0) {
        draft.status = 'defeat';
        draft.currentActorId = null;
        draft.turnIndex = -1;
        push({ type: 'combat_end', status: 'defeat', round: draft.round });
      } else {
        let nextIndex = -1;
        for (let i = draft.turnIndex + 1; i < draft.order.length; i += 1) {
          const candidateId = draft.order[i] as string;
          const candidate = findCombatant(draft, candidateId);
          if (candidate !== undefined && candidate.hp > 0) {
            nextIndex = i;
            break;
          }
        }
        if (nextIndex === -1) {
          draft.round += 1;
          const newOrder = computeOrder(draft.combatants);
          draft.order = newOrder;
          draft.turnIndex = 0;
          draft.currentActorId = newOrder[0] ?? null;
          push({ type: 'round_start', round: draft.round, order: [...newOrder] });
        } else {
          draft.turnIndex = nextIndex;
          draft.currentActorId = draft.order[nextIndex] as string;
        }
        if (draft.currentActorId !== null) {
          CombatEngine.prepareActorTurn(draft, draft.currentActorId);
          push({ type: 'turn_start', actorId: draft.currentActorId, round: draft.round });
        }
      }
    }

    this.state = draft;
    return {
      actionType: input.type,
      actorId,
      events: cloneJson(events),
      status: draft.status,
      round: draft.round,
      currentActorId: draft.currentActorId,
    };
  }

  private pickEnemyTarget(opponents: readonly CombatantState[]): CombatantState {
    const sorted = opponents.slice().sort((a, b) => {
      if (a.hp !== b.hp) return a.hp - b.hp;
      if (a.id < b.id) return -1;
      if (a.id > b.id) return 1;
      return 0;
    });
    const target = sorted[0];
    if (target === undefined) {
      throw new EngineError('INVALID_STATE', 'no living opponents available', {
        details: { path: 'combat.combatants' },
        hint: 'combat should have ended already',
      });
    }
    return target;
  }

  /** 当前行动者为敌人时执行确定性 AI 行动。 */
  performEnemyAction(): CombatActionOutcome {
    if (this.state.status !== 'active') {
      throw new EngineError('INVALID_STATE', `combat already ended with status "${this.state.status}"`, {
        details: { path: 'combat.status', status: this.state.status },
        hint: 'no enemy action is possible after combat ends',
      });
    }
    const actorId = this.state.currentActorId;
    if (actorId === null) {
      throw new EngineError('INVALID_STATE', 'combat has no current actor', {
        details: { path: 'combat.currentActorId' },
        hint: 'start a new combat',
      });
    }
    const actor = this.requireActor(actorId);
    if (actor.side !== 'enemy') {
      throw new EngineError('INVALID_STATE', `current actor "${actorId}" is not an enemy`, {
        details: { path: 'combat.currentActorId', actorId },
        hint: 'use performAction for party turns',
      });
    }
    const usable = (skill: SkillDef): boolean =>
      (actor.cooldowns[skill.id] ?? 0) === 0 && actor.mp >= skill.mpCost;
    if (actor.hp * 2 < actor.stats.maxHp) {
      for (const skillId of actor.skillIds) {
        const skill = this.skillCatalog[skillId];
        if (skill !== undefined && skill.kind === 'heal' && skill.target === 'self' && usable(skill)) {
          return this.performAction({ type: 'skill', actorId, skillId: skill.id });
        }
      }
    }
    let chosenDamageSkill: SkillDef | null = null;
    for (const skillId of actor.skillIds) {
      const skill = this.skillCatalog[skillId];
      if (skill === undefined || skill.kind !== 'damage' || !usable(skill)) continue;
      if (chosenDamageSkill === null || skill.power > chosenDamageSkill.power) {
        chosenDamageSkill = skill;
      }
    }
    const opponents = this.state.combatants.filter((entry) => entry.side !== actor.side && entry.hp > 0);
    if (chosenDamageSkill !== null) {
      if (chosenDamageSkill.target === 'all-enemies') {
        return this.performAction({ type: 'skill', actorId, skillId: chosenDamageSkill.id });
      }
      const target = this.pickEnemyTarget(opponents);
      return this.performAction({
        type: 'skill',
        actorId,
        skillId: chosenDamageSkill.id,
        targetId: target.id,
      });
    }
    const target = this.pickEnemyTarget(opponents);
    return this.performAction({ type: 'attack', actorId, targetId: target.id });
  }

  private requireActor(id: string): CombatantState {
    const actor = findCombatant(this.state, id);
    if (actor === undefined) {
      throw new EngineError('NOT_FOUND', `combatant "${id}" not found`, {
        details: { path: 'combatantId', id },
        hint: 'reference a combatant in this combat',
      });
    }
    return actor;
  }

  /** 胜利后只领取一次奖励；非胜利抛 INVALID_STATE，重复领取返回 null。 */
  claimRewards(): QuestReward | null {
    if (this.state.status !== 'victory') {
      throw new EngineError('INVALID_STATE', `cannot claim rewards when combat status is "${this.state.status}"`, {
        details: { path: 'combat.status', status: this.state.status },
        hint: 'rewards are only granted on victory',
      });
    }
    if (this.state.rewardsClaimed) return null;
    const draft = cloneJson(this.state);
    draft.rewardsClaimed = true;
    this.state = draft;
    return cloneJson(draft.rewards) as QuestReward;
  }

  serialize(): CombatState {
    return cloneJson(this.state);
  }
}

/** 从 snapshot 恢复（等价于 CombatEngine.restore）。 */
export function restoreCombat(snapshot: unknown, context: CombatRestoreContext): CombatEngine {
  return CombatEngine.restore(snapshot, context);
}

export function normalizedReward(reward: QuestRewardDef | undefined): QuestReward {
  return normalizeQuestReward(reward);
}
