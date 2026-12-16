/**
 * 任务系统：数据定义、状态机（inactive/active/completed/failed）、
 * 事件驱动进度、前置条件、幂等奖励领取与序列化校验。
 *
 * 交付语义：
 * - 目标全部完成后 quest 仍为 active（ready），由门面根据 `autoComplete` 决定
 *   自动 `completeQuest` + `claimQuestReward`，或等待手动 `completeQuest`（交付）。
 * - `completeQuest` 对已完成任务幂等返回 `changed: false`；
 * - `claimQuestReward` 只返回一次奖励（之后返回 null），保证奖励不重复发放。
 */

import { EngineError } from '@ventogame/core';

import type {
  QuestCatalog,
  QuestDef,
  QuestEvent,
  QuestItemReward,
  QuestLogState,
  QuestObjectiveDef,
  QuestProgressState,
  QuestReward,
  QuestStatus,
} from './types';
import { normalizeQuestReward, questObjectiveCount } from './types';
import {
  assertNoUnknownKeys,
  cloneJson,
  fail,
  isRecord,
  readBoolean,
  readId,
  readInteger,
  readRewardItems,
  readString,
} from './validate';

export interface QuestProgressDelta {
  readonly questId: string;
  readonly objectiveId: string;
  readonly progress: number;
  readonly target: number;
}

export interface QuestEventResult {
  readonly log: QuestLogState;
  readonly deltas: readonly QuestProgressDelta[];
  readonly newlyReady: readonly string[];
}

export interface QuestCompleteResult {
  readonly log: QuestLogState;
  readonly changed: boolean;
}

export interface QuestRewardClaimResult {
  readonly log: QuestLogState;
  readonly reward: QuestReward | null;
}

function validateObjective(raw: unknown, path: string): QuestObjectiveDef {
  if (!isRecord(raw)) {
    fail(path, 'objective must be an object', 'provide a quest objective with id, type, count');
  }
  const type = raw['type'];
  if (type !== 'collect' && type !== 'kill' && type !== 'talk' && type !== 'reach') {
    fail(`${path}.type`, `unknown objective type "${String(type)}"`, 'use collect, kill, talk or reach');
  }
  const id = readId(raw['id'], `${path}.id`);
  const description =
    raw['description'] === undefined ? undefined : readString(raw['description'], `${path}.description`, { maxLength: 256 });
  const base = description === undefined ? { id } : { id, description };
  switch (type) {
    case 'collect': {
      assertNoUnknownKeys(raw, ['id', 'type', 'itemId', 'count', 'description'], path);
      return {
        ...base,
        type: 'collect',
        itemId: readId(raw['itemId'], `${path}.itemId`),
        count: readInteger(raw['count'], `${path}.count`, 1, 9999),
      };
    }
    case 'kill': {
      assertNoUnknownKeys(raw, ['id', 'type', 'enemyId', 'count', 'description'], path);
      return {
        ...base,
        type: 'kill',
        enemyId: readId(raw['enemyId'], `${path}.enemyId`),
        count: readInteger(raw['count'], `${path}.count`, 1, 9999),
      };
    }
    case 'talk': {
      assertNoUnknownKeys(raw, ['id', 'type', 'npcId', 'count', 'description'], path);
      const count = raw['count'] === undefined ? undefined : readInteger(raw['count'], `${path}.count`, 1, 9999);
      return {
        ...base,
        type: 'talk',
        npcId: readId(raw['npcId'], `${path}.npcId`),
        ...(count === undefined ? {} : { count }),
      };
    }
    case 'reach': {
      assertNoUnknownKeys(raw, ['id', 'type', 'mapId', 'x', 'y', 'count', 'description'], path);
      const count = raw['count'] === undefined ? undefined : readInteger(raw['count'], `${path}.count`, 1, 9999);
      return {
        ...base,
        type: 'reach',
        mapId: readId(raw['mapId'], `${path}.mapId`),
        x: readInteger(raw['x'], `${path}.x`, 0, 9_999_999),
        y: readInteger(raw['y'], `${path}.y`, 0, 9_999_999),
        ...(count === undefined ? {} : { count }),
      };
    }
    default:
      fail(`${path}.type`, 'unknown objective type', 'use collect, kill, talk or reach');
  }
}

function validateRewards(raw: unknown, path: string): QuestReward {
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

function validateQuestDef(raw: unknown, key: string, path: string): QuestDef {
  if (!isRecord(raw)) {
    fail(path, 'quest definition must be an object', 'provide a quest definition');
  }
  assertNoUnknownKeys(
    raw,
    ['id', 'title', 'description', 'objectives', 'rewards', 'prerequisites', 'autoComplete'],
    path,
  );
  const id = readId(raw['id'], `${path}.id`);
  if (id !== key) {
    fail(`${path}.id`, `quest id "${id}" must match catalog key "${key}"`, 'make the catalog key equal to quest.id');
  }
  const title = readString(raw['title'], `${path}.title`, { maxLength: 128 });
  const description =
    raw['description'] === undefined ? undefined : readString(raw['description'], `${path}.description`, { maxLength: 1024 });
  if (!Array.isArray(raw['objectives']) || raw['objectives'].length === 0) {
    fail(`${path}.objectives`, 'must be a non-empty array', 'define at least one quest objective');
  }
  const objectives: QuestObjectiveDef[] = [];
  const objectiveIds = new Set<string>();
  for (let i = 0; i < raw['objectives'].length; i += 1) {
    const objective = validateObjective(raw['objectives'][i], `${path}.objectives[${i}]`);
    if (objectiveIds.has(objective.id)) {
      fail(`${path}.objectives[${i}].id`, `duplicate objective id "${objective.id}"`, 'use unique objective ids');
    }
    objectiveIds.add(objective.id);
    objectives.push(objective);
  }
  const rewards = validateRewards(raw['rewards'], `${path}.rewards`);
  let prerequisites: string[] | undefined;
  if (raw['prerequisites'] !== undefined) {
    if (!Array.isArray(raw['prerequisites'])) {
      fail(`${path}.prerequisites`, 'must be an array of quest ids', 'provide prerequisite quest ids');
    }
    prerequisites = raw['prerequisites'].map((entry, index) => readId(entry, `${path}.prerequisites[${index}]`));
    if (new Set(prerequisites).size !== prerequisites.length) {
      fail(`${path}.prerequisites`, 'prerequisites must be unique', 'remove duplicate prerequisite ids');
    }
    if (prerequisites.includes(id)) {
      fail(`${path}.prerequisites`, `quest "${id}" cannot depend on itself`, 'remove self prerequisite');
    }
  }
  const autoComplete =
    raw['autoComplete'] === undefined ? undefined : readBoolean(raw['autoComplete'], `${path}.autoComplete`);
  return {
    id,
    title,
    ...(description === undefined ? {} : { description }),
    objectives,
    rewards,
    ...(prerequisites === undefined ? {} : { prerequisites }),
    ...(autoComplete === undefined ? {} : { autoComplete }),
  };
}

export function validateQuestCatalog(raw: unknown): QuestCatalog {
  if (!isRecord(raw)) {
    fail('quests', 'quest catalog must be an object', 'provide a catalog keyed by quest id');
  }
  const keys = Object.keys(raw).sort();
  const catalog: Record<string, QuestDef> = {};
  for (const key of keys) {
    readId(key, `quests.${key}`);
    catalog[key] = validateQuestDef(raw[key], key, `quests.${key}`);
  }
  for (const key of keys) {
    const quest = catalog[key] as QuestDef;
    for (let i = 0; i < (quest.prerequisites ?? []).length; i += 1) {
      const prerequisite = (quest.prerequisites ?? [])[i] as string;
      if (catalog[prerequisite] === undefined) {
        fail(
          `quests.${key}.prerequisites[${i}]`,
          `prerequisite quest "${prerequisite}" does not exist`,
          'reference a quest in the quest catalog',
        );
      }
    }
  }
  // 前置任务环检测（确定性 DFS）。
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (questId: string): void => {
    if (visited.has(questId)) return;
    if (visiting.has(questId)) {
      fail(`quests.${questId}.prerequisites`, 'quest prerequisite cycle detected', 'remove the prerequisite cycle');
    }
    visiting.add(questId);
    const quest = catalog[questId] as QuestDef;
    for (const prerequisite of quest.prerequisites ?? []) {
      visit(prerequisite);
    }
    visiting.delete(questId);
    visited.add(questId);
  };
  for (const key of keys) visit(key);
  return catalog;
}

export function createQuestLog(): QuestLogState {
  return { quests: {} };
}

export function getQuestStatus(log: QuestLogState, questId: string): QuestStatus {
  return log.quests[questId]?.status ?? 'inactive';
}

export function getQuestProgress(log: QuestLogState, questId: string): QuestProgressState | null {
  const state = log.quests[questId];
  return state === undefined ? null : cloneJson(state);
}

function objectivesComplete(state: QuestProgressState, def: QuestDef): boolean {
  for (const objective of def.objectives) {
    const target = questObjectiveCount(objective);
    const progress = state.progress[objective.id] ?? 0;
    if (progress < target) return false;
  }
  return true;
}

/** 任务处于 active 且所有目标完成（等待交付）。 */
export function isQuestReady(log: QuestLogState, def: QuestDef): boolean {
  const state = log.quests[def.id];
  if (state === undefined || state.status !== 'active') return false;
  return objectivesComplete(state, def);
}

export function canAcceptQuest(
  log: QuestLogState,
  catalog: QuestCatalog,
  questId: string,
): { readonly ok: boolean; readonly reason?: string; readonly missingPrerequisites?: readonly string[] } {
  const def = catalog[questId];
  if (def === undefined) return { ok: false, reason: 'unknown_quest' };
  const status = getQuestStatus(log, questId);
  if (status !== 'inactive') return { ok: false, reason: `quest_${status}` };
  const missing = (def.prerequisites ?? []).filter((prereq) => getQuestStatus(log, prereq) !== 'completed');
  if (missing.length > 0) return { ok: false, reason: 'missing_prerequisites', missingPrerequisites: missing };
  return { ok: true };
}

export function acceptQuest(log: QuestLogState, catalog: QuestCatalog, questId: string): QuestLogState {
  const id = readId(questId, 'questId');
  const def = catalog[id];
  if (def === undefined) {
    throw new EngineError('NOT_FOUND', `quest "${id}" not found`, {
      details: { path: 'questId', questId: id },
      hint: 'use a quest id from the quest catalog',
    });
  }
  const check = canAcceptQuest(log, catalog, id);
  if (!check.ok) {
    if (check.reason === 'missing_prerequisites') {
      throw new EngineError('INVALID_STATE', `cannot accept quest "${id}": prerequisites not completed`, {
        details: { path: 'quest', questId: id, missingPrerequisites: check.missingPrerequisites ?? [] },
        hint: 'complete prerequisite quests before accepting this quest',
      });
    }
    throw new EngineError('INVALID_STATE', `cannot accept quest "${id}": current status is ${check.reason ?? 'invalid'}`, {
      details: { path: 'quest', questId: id, status: getQuestStatus(log, id) },
      hint: 'only inactive quests can be accepted',
    });
  }
  const progress: Record<string, number> = {};
  for (const objective of def.objectives) progress[objective.id] = 0;
  const nextState: QuestProgressState = {
    id,
    status: 'active',
    progress,
    rewardClaimed: false,
  };
  return { quests: { ...log.quests, [id]: nextState } };
}

function validateQuestEvent(raw: unknown): QuestEvent {
  if (!isRecord(raw)) {
    fail('event', 'quest event must be an object', 'provide { type, ... }');
  }
  const type = raw['type'];
  switch (type) {
    case 'collect':
      assertNoUnknownKeys(raw, ['type', 'itemId', 'count'], 'event');
      return {
        type: 'collect',
        itemId: readId(raw['itemId'], 'event.itemId'),
        count: readInteger(raw['count'], 'event.count', 1, 9999),
      };
    case 'kill':
      assertNoUnknownKeys(raw, ['type', 'enemyId', 'count'], 'event');
      return {
        type: 'kill',
        enemyId: readId(raw['enemyId'], 'event.enemyId'),
        count: readInteger(raw['count'], 'event.count', 1, 9999),
      };
    case 'talk': {
      assertNoUnknownKeys(raw, ['type', 'npcId', 'count'], 'event');
      const count = raw['count'] === undefined ? undefined : readInteger(raw['count'], 'event.count', 1, 9999);
      return { type: 'talk', npcId: readId(raw['npcId'], 'event.npcId'), ...(count === undefined ? {} : { count }) };
    }
    case 'reach': {
      assertNoUnknownKeys(raw, ['type', 'mapId', 'x', 'y', 'count'], 'event');
      const count = raw['count'] === undefined ? undefined : readInteger(raw['count'], 'event.count', 1, 9999);
      return {
        type: 'reach',
        mapId: readId(raw['mapId'], 'event.mapId'),
        x: readInteger(raw['x'], 'event.x', 0, 9_999_999),
        y: readInteger(raw['y'], 'event.y', 0, 9_999_999),
        ...(count === undefined ? {} : { count }),
      };
    }
    default:
      fail('event.type', `unknown quest event type "${String(type)}"`, 'use collect, kill, talk or reach');
  }
}

function eventIncrementForObjective(objective: QuestObjectiveDef, event: QuestEvent): number {
  switch (objective.type) {
    case 'collect':
      return event.type === 'collect' && event.itemId === objective.itemId ? event.count : 0;
    case 'kill':
      return event.type === 'kill' && event.enemyId === objective.enemyId ? event.count : 0;
    case 'talk':
      return event.type === 'talk' && event.npcId === objective.npcId ? (event.count ?? 1) : 0;
    case 'reach':
      return event.type === 'reach' &&
        event.mapId === objective.mapId &&
        event.x === objective.x &&
        event.y === objective.y
        ? (event.count ?? 1)
        : 0;
    default:
      return 0;
  }
}

export function applyQuestEvent(
  log: QuestLogState,
  catalog: QuestCatalog,
  eventRaw: unknown,
): QuestEventResult {
  const event = validateQuestEvent(eventRaw);
  const nextQuests: Record<string, QuestProgressState> = { ...log.quests };
  const deltas: QuestProgressDelta[] = [];
  const newlyReady: string[] = [];
  const questIds = Object.keys(catalog).sort();
  for (const questId of questIds) {
    const state = log.quests[questId];
    if (state === undefined || state.status !== 'active') continue;
    const def = catalog[questId];
    if (def === undefined) continue;
    const beforeReady = objectivesComplete(state, def);
    const nextProgress: Record<string, number> = { ...state.progress };
    let changed = false;
    for (const objective of def.objectives) {
      const increment = eventIncrementForObjective(objective, event);
      if (increment <= 0) continue;
      const target = questObjectiveCount(objective);
      const old = nextProgress[objective.id] ?? 0;
      const next = Math.min(target, old + increment);
      if (next !== old) {
        nextProgress[objective.id] = next;
        changed = true;
        deltas.push({ questId, objectiveId: objective.id, progress: next, target });
      }
    }
    if (!changed) continue;
    const nextState: QuestProgressState = {
      id: state.id,
      status: state.status,
      progress: nextProgress,
      rewardClaimed: state.rewardClaimed,
    };
    nextQuests[questId] = nextState;
    if (!beforeReady && objectivesComplete(nextState, def)) newlyReady.push(questId);
  }
  return { log: { quests: nextQuests }, deltas, newlyReady };
}

export function completeQuest(log: QuestLogState, catalog: QuestCatalog, questId: string): QuestCompleteResult {
  const id = readId(questId, 'questId');
  const def = catalog[id];
  if (def === undefined) {
    throw new EngineError('NOT_FOUND', `quest "${id}" not found`, {
      details: { path: 'questId', questId: id },
      hint: 'use a quest id from the quest catalog',
    });
  }
  const state = log.quests[id];
  if (state === undefined) {
    throw new EngineError('INVALID_STATE', `quest "${id}" is not accepted`, {
      details: { path: 'quest', questId: id, status: 'inactive' },
      hint: 'accept the quest before completing it',
    });
  }
  if (state.status === 'failed') {
    throw new EngineError('INVALID_STATE', `quest "${id}" has failed`, {
      details: { path: 'quest', questId: id, status: state.status },
      hint: 'failed quests cannot be completed',
    });
  }
  if (state.status === 'completed') {
    return { log: cloneJson(log), changed: false };
  }
  if (!objectivesComplete(state, def)) {
    throw new EngineError('INVALID_STATE', `quest "${id}" objectives are not complete`, {
      details: { path: 'quest', questId: id },
      hint: 'finish all objectives before turning in the quest',
    });
  }
  const nextState: QuestProgressState = {
    id: state.id,
    status: 'completed',
    progress: { ...state.progress },
    rewardClaimed: state.rewardClaimed,
  };
  return { log: { quests: { ...log.quests, [id]: nextState } }, changed: true };
}

export function claimQuestReward(log: QuestLogState, catalog: QuestCatalog, questId: string): QuestRewardClaimResult {
  const id = readId(questId, 'questId');
  const def = catalog[id];
  if (def === undefined) {
    throw new EngineError('NOT_FOUND', `quest "${id}" not found`, {
      details: { path: 'questId', questId: id },
      hint: 'use a quest id from the quest catalog',
    });
  }
  const state = log.quests[id];
  if (state === undefined || state.status !== 'completed') {
    throw new EngineError('INVALID_STATE', `quest "${id}" is not completed`, {
      details: { path: 'quest', questId: id, status: state?.status ?? 'inactive' },
      hint: 'complete the quest before claiming rewards',
    });
  }
  if (state.rewardClaimed) {
    return { log: cloneJson(log), reward: null };
  }
  const nextState: QuestProgressState = {
    id: state.id,
    status: state.status,
    progress: { ...state.progress },
    rewardClaimed: true,
  };
  const reward = normalizeQuestReward(def.rewards);
  return {
    log: { quests: { ...log.quests, [id]: nextState } },
    reward: cloneJson(reward) as QuestReward,
  };
}

export function failQuest(log: QuestLogState, catalog: QuestCatalog, questId: string): QuestLogState {
  const id = readId(questId, 'questId');
  if (catalog[id] === undefined) {
    throw new EngineError('NOT_FOUND', `quest "${id}" not found`, {
      details: { path: 'questId', questId: id },
      hint: 'use a quest id from the quest catalog',
    });
  }
  const state = log.quests[id];
  if (state === undefined || state.status !== 'active') {
    throw new EngineError('INVALID_STATE', `quest "${id}" is not active`, {
      details: { path: 'quest', questId: id, status: state?.status ?? 'inactive' },
      hint: 'only active quests can be failed',
    });
  }
  const nextState: QuestProgressState = {
    id: state.id,
    status: 'failed',
    progress: { ...state.progress },
    rewardClaimed: state.rewardClaimed,
  };
  return { quests: { ...log.quests, [id]: nextState } };
}

export function validateQuestLogState(
  raw: unknown,
  options: { readonly catalog?: QuestCatalog; readonly path?: string } = {},
): QuestLogState {
  const path = options.path ?? 'quests';
  if (!isRecord(raw)) {
    fail(path, 'quest log must be an object', 'provide { quests: {} }');
  }
  assertNoUnknownKeys(raw, ['quests'], path);
  if (!isRecord(raw['quests'])) {
    fail(`${path}.quests`, 'must be an object keyed by quest id', 'provide a quest progress map');
  }
  const keys = Object.keys(raw['quests']).sort();
  const quests: Record<string, QuestProgressState> = {};
  for (const key of keys) {
    const entryPath = `${path}.quests.${key}`;
    readId(key, `${path}.quests.${key}`);
    const entry = raw['quests'][key];
    if (!isRecord(entry)) {
      fail(entryPath, 'quest state must be an object', 'provide { id, status, progress, rewardClaimed }');
    }
    assertNoUnknownKeys(entry, ['id', 'status', 'progress', 'rewardClaimed'], entryPath);
    const id = readId(entry['id'], `${entryPath}.id`);
    if (id !== key) {
      fail(`${entryPath}.id`, `quest id "${id}" must match key "${key}"`, 'make the key equal to quest state id');
    }
    const status = entry['status'];
    if (status !== 'active' && status !== 'completed' && status !== 'failed') {
      fail(`${entryPath}.status`, `invalid quest status "${String(status)}"`, 'use active, completed or failed');
    }
    const rewardClaimed = readBoolean(entry['rewardClaimed'], `${entryPath}.rewardClaimed`);
    if (!isRecord(entry['progress'])) {
      fail(`${entryPath}.progress`, 'must be an object', 'provide objective progress map');
    }
    const progressKeys = Object.keys(entry['progress']).sort();
    const progress: Record<string, number> = {};
    const def = options.catalog?.[key];
    if (options.catalog !== undefined && def === undefined) {
      fail(`${entryPath}`, `quest "${key}" does not exist in quest catalog`, 'reference a quest in the quest catalog');
    }
    for (const objectiveKey of progressKeys) {
      const value = readInteger(entry['progress'][objectiveKey], `${entryPath}.progress.${objectiveKey}`, 0, 9999);
      if (def !== undefined) {
        const objective = def.objectives.find((candidate) => candidate.id === objectiveKey);
        if (objective === undefined) {
          fail(
            `${entryPath}.progress.${objectiveKey}`,
            `objective "${objectiveKey}" does not exist in quest "${key}"`,
            'remove unknown objective progress entries',
          );
        }
        const target = questObjectiveCount(objective);
        if (value > target) {
          fail(
            `${entryPath}.progress.${objectiveKey}`,
            `progress ${value} exceeds target ${target}`,
            'clamp objective progress to the objective target',
          );
        }
      }
      progress[objectiveKey] = value;
    }
    if (def !== undefined) {
      for (const objective of def.objectives) {
        if (progress[objective.id] === undefined) {
          fail(`${entryPath}.progress`, `missing objective "${objective.id}"`, 'include progress for every objective');
        }
      }
      if (status === 'completed') {
        for (const objective of def.objectives) {
          const target = questObjectiveCount(objective);
          if ((progress[objective.id] ?? 0) < target) {
            fail(`${entryPath}.progress.${objective.id}`, 'completed quest must have all objectives complete', 'fix progress or status');
          }
        }
      }
    }
    if (rewardClaimed && status !== 'completed') {
      fail(`${entryPath}.rewardClaimed`, 'rewardClaimed can only be true for completed quests', 'reset rewardClaimed or fix status');
    }
    quests[key] = {
      id,
      status,
      progress,
      rewardClaimed,
    };
  }
  return { quests };
}

export function cloneQuestLog(log: QuestLogState): QuestLogState {
  return cloneJson(log);
}

export function cloneQuestReward(reward: QuestReward): QuestReward {
  return {
    exp: reward.exp,
    gold: reward.gold,
    items: reward.items.map((entry: QuestItemReward) => ({ itemId: entry.itemId, quantity: entry.quantity })),
  };
}
