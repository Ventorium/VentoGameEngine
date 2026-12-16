import { describe, expect, test } from 'bun:test';

import { EngineError, isEngineError } from '../packages/core/src/index';
import {
  acceptQuest,
  applyQuestEvent,
  canAcceptQuest,
  claimQuestReward,
  completeQuest,
  createQuestLog,
  failQuest,
  getQuestProgress,
  getQuestStatus,
  isQuestReady,
  validateQuestCatalog,
  validateQuestLogState,
} from '../packages/rpg/src/index';
import type { QuestCatalog } from '../packages/rpg/src/index';

function expectInvalid(fn: () => unknown, path?: string): EngineError {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(isEngineError(caught)).toBe(true);
  const err = caught as EngineError;
  expect(err.code).toBe('INVALID_ARGUMENT');
  expect(typeof err.details?.['path']).toBe('string');
  if (path !== undefined) expect(err.details?.['path']).toBe(path);
  expect(typeof err.hint).toBe('string');
  return err;
}

function expectCode(fn: () => unknown, code: string): EngineError {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(isEngineError(caught)).toBe(true);
  const err = caught as EngineError;
  expect(err.code).toBe(code as EngineError['code']);
  expect(typeof err.hint).toBe('string');
  return err;
}

function baseCatalogRaw(): Record<string, unknown> {
  return {
    'kill-quest': {
      id: 'kill-quest',
      title: '剿匪',
      objectives: [{ id: 'kill-1', type: 'kill', enemyId: 'bandit', count: 2 }],
      rewards: { exp: 20, gold: 10, items: [{ itemId: 'potion', quantity: 2 }] },
    },
    'collect-quest': {
      id: 'collect-quest',
      title: '采药',
      objectives: [{ id: 'collect-herb', type: 'collect', itemId: 'herb', count: 3 }],
      autoComplete: true,
    },
    'talk-quest': {
      id: 'talk-quest',
      title: '拜访',
      prerequisites: ['kill-quest'],
      objectives: [
        { id: 'talk-elder', type: 'talk', npcId: 'elder' },
        { id: 'reach-field', type: 'reach', mapId: 'village', x: 1, y: 2 },
      ],
    },
  };
}

function catalog(): QuestCatalog {
  return validateQuestCatalog(baseCatalogRaw());
}

describe('任务目录校验', () => {
  test('合法任务目录解析与默认值', () => {
    const c = catalog();
    expect(Object.keys(c)).toEqual(['collect-quest', 'kill-quest', 'talk-quest']);
    expect(c['kill-quest']?.rewards).toEqual({
      exp: 20,
      gold: 10,
      items: [{ itemId: 'potion', quantity: 2 }],
    });
    expect(c['collect-quest']?.autoComplete).toBe(true);
    expect(c['talk-quest']?.objectives[0]).toMatchObject({ id: 'talk-elder', type: 'talk', npcId: 'elder' });
  });

  test('目标与奖励校验错误', () => {
    expectInvalid(() => validateQuestCatalog(null), 'quests');
    expectInvalid(
      () => validateQuestCatalog({ q: { id: 'q', title: 'x', objectives: [] } }),
      'quests.q.objectives',
    );
    expectInvalid(
      () => validateQuestCatalog({ q: { id: 'q', title: 'x', objectives: [{ id: 'o', type: 'dance' }] } }),
      'quests.q.objectives[0].type',
    );
    expectInvalid(
      () => validateQuestCatalog({ q: { id: 'q', title: 'x', objectives: [{ id: 'o', type: 'kill', enemyId: 'e', count: 0 }] } }),
      'quests.q.objectives[0].count',
    );
    expectInvalid(
      () =>
        validateQuestCatalog({
          q: {
            id: 'q',
            title: 'x',
            objectives: [
              { id: 'o', type: 'talk', npcId: 'a' },
              { id: 'o', type: 'talk', npcId: 'b' },
            ],
          },
        }),
      'quests.q.objectives[1].id',
    );
    expectInvalid(
      () =>
        validateQuestCatalog({
          q: { id: 'q', title: 'x', objectives: [{ id: 'o', type: 'talk', npcId: 'a' }], rewards: { exp: -1 } },
        }),
      'quests.q.rewards.exp',
    );
    expectInvalid(
      () => validateQuestCatalog({ q: { id: 'other', title: 'x', objectives: [{ id: 'o', type: 'talk', npcId: 'a' }] } }),
      'quests.q.id',
    );
    expectInvalid(
      () => validateQuestCatalog({ q: { id: 'q', title: 'x', objectives: [{ id: 'o', type: 'talk', npcId: 'a' }], extra: 1 } }),
      'quests.q.extra',
    );
  });

  test('前置任务：未知、自引用、环检测', () => {
    expectInvalid(
      () =>
        validateQuestCatalog({
          q: { id: 'q', title: 'x', objectives: [{ id: 'o', type: 'talk', npcId: 'a' }], prerequisites: ['missing'] },
        }),
      'quests.q.prerequisites[0]',
    );
    expectInvalid(
      () =>
        validateQuestCatalog({
          q: { id: 'q', title: 'x', objectives: [{ id: 'o', type: 'talk', npcId: 'a' }], prerequisites: ['q'] },
        }),
      'quests.q.prerequisites',
    );
    expectInvalid(
      () =>
        validateQuestCatalog({
          a: { id: 'a', title: 'A', objectives: [{ id: 'o', type: 'talk', npcId: 'x' }], prerequisites: ['b'] },
          b: { id: 'b', title: 'B', objectives: [{ id: 'o', type: 'talk', npcId: 'x' }], prerequisites: ['a'] },
        }),
      'quests.a.prerequisites',
    );
  });
});

describe('接受任务与前置条件', () => {
  test('acceptQuest：inactive → active，进度清零', () => {
    const c = catalog();
    const log = createQuestLog();
    expect(getQuestStatus(log, 'kill-quest')).toBe('inactive');
    const accepted = acceptQuest(log, c, 'kill-quest');
    expect(getQuestStatus(accepted, 'kill-quest')).toBe('active');
    expect(getQuestProgress(accepted, 'kill-quest')).toEqual({
      id: 'kill-quest',
      status: 'active',
      progress: { 'kill-1': 0 },
      rewardClaimed: false,
    });
    expect(log.quests).toEqual({});
  });

  test('重复接受 / 失败任务拒绝 / 未知任务 NOT_FOUND', () => {
    const c = catalog();
    const accepted = acceptQuest(createQuestLog(), c, 'kill-quest');
    expectCode(() => acceptQuest(accepted, c, 'kill-quest'), 'INVALID_STATE');
    const failed = failQuest(accepted, c, 'kill-quest');
    expectCode(() => acceptQuest(failed, c, 'kill-quest'), 'INVALID_STATE');
    expectCode(() => acceptQuest(createQuestLog(), c, 'missing'), 'NOT_FOUND');
    expectInvalid(() => acceptQuest(createQuestLog(), c, 'Bad Id'), 'questId');
  });

  test('前置任务未完成拒绝；完成后可接取', () => {
    const c = catalog();
    let log = createQuestLog();
    const check = canAcceptQuest(log, c, 'talk-quest');
    expect(check).toEqual({ ok: false, reason: 'missing_prerequisites', missingPrerequisites: ['kill-quest'] });
    const err = expectCode(() => acceptQuest(log, c, 'talk-quest'), 'INVALID_STATE');
    expect(err.details?.['missingPrerequisites']).toEqual(['kill-quest']);
    expect(log.quests).toEqual({});

    log = acceptQuest(log, c, 'kill-quest');
    log = applyQuestEvent(log, c, { type: 'kill', enemyId: 'bandit', count: 2 }).log;
    const completed = completeQuest(log, c, 'kill-quest').log;
    expect(canAcceptQuest(completed, c, 'talk-quest')).toEqual({ ok: true });
    expect(getQuestStatus(acceptQuest(completed, c, 'talk-quest'), 'talk-quest')).toBe('active');
    expect(canAcceptQuest(completed, c, 'kill-quest')).toEqual({ ok: false, reason: 'quest_completed' });
  });
});

describe('事件驱动进度', () => {
  test('kill 事件累计与封顶，deltas / newlyReady 确定性', () => {
    const c = catalog();
    let log = acceptQuest(createQuestLog(), c, 'kill-quest');
    const r1 = applyQuestEvent(log, c, { type: 'kill', enemyId: 'bandit', count: 1 });
    expect(r1.deltas).toEqual([{ questId: 'kill-quest', objectiveId: 'kill-1', progress: 1, target: 2 }]);
    expect(r1.newlyReady).toEqual([]);
    log = r1.log;
    const r2 = applyQuestEvent(log, c, { type: 'kill', enemyId: 'bandit', count: 5 });
    expect(r2.deltas).toEqual([{ questId: 'kill-quest', objectiveId: 'kill-1', progress: 2, target: 2 }]);
    expect(r2.newlyReady).toEqual(['kill-quest']);
    const r3 = applyQuestEvent(r2.log, c, { type: 'kill', enemyId: 'bandit', count: 1 });
    expect(r3.deltas).toEqual([]);
    expect(r3.newlyReady).toEqual([]);
    expect(r3.log).toEqual(r2.log);
    const rOther = applyQuestEvent(r2.log, c, { type: 'kill', enemyId: 'wolf', count: 1 });
    expect(rOther.deltas).toEqual([]);
    expect(log.quests['kill-quest']?.progress['kill-1']).toBe(1);
  });

  test('collect / talk / reach 事件匹配规则', () => {
    const c = catalog();
    let log = acceptQuest(createQuestLog(), c, 'collect-quest');
    const c1 = applyQuestEvent(log, c, { type: 'collect', itemId: 'herb', count: 2 });
    expect(c1.deltas[0]).toMatchObject({ questId: 'collect-quest', progress: 2, target: 3 });
    expect(c1.newlyReady).toEqual([]);
    const c2 = applyQuestEvent(c1.log, c, { type: 'collect', itemId: 'herb', count: 1 });
    expect(c2.newlyReady).toEqual(['collect-quest']);
    const c3 = applyQuestEvent(c2.log, c, { type: 'collect', itemId: 'herb', count: 1 });
    expect(c3.deltas).toEqual([]);
    expect(c3.newlyReady).toEqual([]);

    let tlog = acceptQuest(createQuestLog(), c, 'kill-quest');
    tlog = applyQuestEvent(tlog, c, { type: 'kill', enemyId: 'bandit', count: 2 }).log;
    tlog = completeQuest(tlog, c, 'kill-quest').log;
    tlog = acceptQuest(tlog, c, 'talk-quest');
    const t1 = applyQuestEvent(tlog, c, { type: 'talk', npcId: 'elder' });
    expect(t1.deltas).toEqual([{ questId: 'talk-quest', objectiveId: 'talk-elder', progress: 1, target: 1 }]);
    expect(t1.newlyReady).toEqual([]);
    const t2 = applyQuestEvent(t1.log, c, { type: 'reach', mapId: 'village', x: 0, y: 0 });
    expect(t2.deltas).toEqual([]);
    const t3 = applyQuestEvent(t1.log, c, { type: 'reach', mapId: 'village', x: 1, y: 2 });
    expect(t3.deltas).toEqual([{ questId: 'talk-quest', objectiveId: 'reach-field', progress: 1, target: 1 }]);
    expect(t3.newlyReady).toEqual(['talk-quest']);
    expect(isQuestReady(t3.log, c['talk-quest']!)).toBe(true);
  });

  test('已完成 / 失败任务不再接收进度；非法事件被拒绝', () => {
    const c = catalog();
    let log = acceptQuest(createQuestLog(), c, 'kill-quest');
    log = applyQuestEvent(log, c, { type: 'kill', enemyId: 'bandit', count: 2 }).log;
    const completed = completeQuest(log, c, 'kill-quest').log;
    expect(applyQuestEvent(completed, c, { type: 'kill', enemyId: 'bandit', count: 1 }).deltas).toEqual([]);
    const failed = failQuest(acceptQuest(createQuestLog(), c, 'kill-quest'), c, 'kill-quest');
    expect(applyQuestEvent(failed, c, { type: 'kill', enemyId: 'bandit', count: 1 }).deltas).toEqual([]);
    expectInvalid(() => applyQuestEvent(createQuestLog(), c, null), 'event');
    expectInvalid(() => applyQuestEvent(createQuestLog(), c, { type: 'dance' }), 'event.type');
    expectInvalid(() => applyQuestEvent(createQuestLog(), c, { type: 'kill', enemyId: 'bandit', count: 0 }), 'event.count');
    expectInvalid(() => applyQuestEvent(createQuestLog(), c, { type: 'talk', npcId: 'elder', extra: 1 }), 'event.extra');
  });

  test('isQuestReady：未接取/进行中/失败/完成', () => {
    const c = catalog();
    const def = c['kill-quest']!;
    expect(isQuestReady(createQuestLog(), def)).toBe(false);
    let log = acceptQuest(createQuestLog(), c, 'kill-quest');
    expect(isQuestReady(log, def)).toBe(false);
    log = applyQuestEvent(log, c, { type: 'kill', enemyId: 'bandit', count: 2 }).log;
    expect(isQuestReady(log, def)).toBe(true);
    const failed = failQuest(acceptQuest(createQuestLog(), c, 'kill-quest'), c, 'kill-quest');
    failed.quests['kill-quest']!.progress['kill-1'] = 2;
    expect(isQuestReady(failed, def)).toBe(false);
    const completed = completeQuest(log, c, 'kill-quest').log;
    expect(isQuestReady(completed, def)).toBe(false);
  });
});

describe('交付、失败与奖励幂等', () => {
  test('completeQuest：目标未完成拒绝；完成幂等；奖励只领一次', () => {
    const c = catalog();
    let log = acceptQuest(createQuestLog(), c, 'kill-quest');
    expectCode(() => completeQuest(log, c, 'kill-quest'), 'INVALID_STATE');
    log = applyQuestEvent(log, c, { type: 'kill', enemyId: 'bandit', count: 2 }).log;
    const first = completeQuest(log, c, 'kill-quest');
    expect(first.changed).toBe(true);
    expect(getQuestStatus(first.log, 'kill-quest')).toBe('completed');
    const second = completeQuest(first.log, c, 'kill-quest');
    expect(second.changed).toBe(false);
    expect(second.log).toEqual(first.log);

    const claimed1 = claimQuestReward(first.log, c, 'kill-quest');
    expect(claimed1.reward).toEqual({
      exp: 20,
      gold: 10,
      items: [{ itemId: 'potion', quantity: 2 }],
    });
    expect(claimed1.log.quests['kill-quest']?.rewardClaimed).toBe(true);
    const claimed2 = claimQuestReward(claimed1.log, c, 'kill-quest');
    expect(claimed2.reward).toBeNull();
    expect(claimed2.log).toEqual(claimed1.log);
    expect(first.log.quests['kill-quest']?.rewardClaimed).toBe(false);
  });

  test('claimQuestReward / completeQuest / failQuest 错误与未知任务', () => {
    const c = catalog();
    const empty = createQuestLog();
    expectCode(() => completeQuest(empty, c, 'kill-quest'), 'INVALID_STATE');
    expectCode(() => claimQuestReward(empty, c, 'kill-quest'), 'INVALID_STATE');
    expectCode(() => completeQuest(empty, c, 'missing'), 'NOT_FOUND');
    expectCode(() => claimQuestReward(empty, c, 'missing'), 'NOT_FOUND');
    expectCode(() => failQuest(empty, c, 'kill-quest'), 'INVALID_STATE');
    expectCode(() => failQuest(empty, c, 'missing'), 'NOT_FOUND');

    let log = acceptQuest(createQuestLog(), c, 'kill-quest');
    const failed = failQuest(log, c, 'kill-quest');
    expect(getQuestStatus(failed, 'kill-quest')).toBe('failed');
    expectCode(() => completeQuest(failed, c, 'kill-quest'), 'INVALID_STATE');
    log = applyQuestEvent(log, c, { type: 'kill', enemyId: 'bandit', count: 2 }).log;
    const completed = completeQuest(log, c, 'kill-quest').log;
    expectCode(() => failQuest(completed, c, 'kill-quest'), 'INVALID_STATE');
  });

  test('无奖励任务 claim 返回归一化零奖励而非 null', () => {
    const c = catalog();
    let log = acceptQuest(createQuestLog(), c, 'collect-quest');
    log = applyQuestEvent(log, c, { type: 'collect', itemId: 'herb', count: 3 }).log;
    const completed = completeQuest(log, c, 'collect-quest').log;
    const claimed = claimQuestReward(completed, c, 'collect-quest');
    expect(claimed.reward).toEqual({ exp: 0, gold: 0, items: [] });
    expect(claimQuestReward(claimed.log, c, 'collect-quest').reward).toBeNull();
  });
});

describe('validateQuestLogState', () => {
  test('合法状态与规范化副本', () => {
    const c = catalog();
    let log = acceptQuest(createQuestLog(), c, 'kill-quest');
    log = applyQuestEvent(log, c, { type: 'kill', enemyId: 'bandit', count: 2 }).log;
    log = completeQuest(log, c, 'kill-quest').log;
    const validated = validateQuestLogState(log, { catalog: c });
    expect(validated).toEqual(log);
    expect(validated).not.toBe(log);
  });

  test('结构 / 引用 / 范围 / 一致性错误', () => {
    const c = catalog();
    expectInvalid(() => validateQuestLogState(null), 'quests');
    expectInvalid(() => validateQuestLogState({ quests: [], extra: 1 }), 'quests.extra');
    expectInvalid(() => validateQuestLogState({ quests: { 'kill-quest': { id: 'kill-quest', status: 'inactive', progress: {}, rewardClaimed: false } } }), 'quests.quests.kill-quest.status');
    expectInvalid(
      () => validateQuestLogState({ quests: { 'kill-quest': { id: 'other', status: 'active', progress: { 'kill-1': 0 }, rewardClaimed: false } } }),
      'quests.quests.kill-quest.id',
    );
    expectInvalid(
      () => validateQuestLogState({ quests: { 'kill-quest': { id: 'kill-quest', status: 'active', progress: { 'kill-1': 0 }, rewardClaimed: true } } }),
      'quests.quests.kill-quest.rewardClaimed',
    );
    expectInvalid(
      () =>
        validateQuestLogState(
          { quests: { 'kill-quest': { id: 'kill-quest', status: 'active', progress: {}, rewardClaimed: false } } },
          { catalog: c },
        ),
      'quests.quests.kill-quest.progress',
    );
    expectInvalid(
      () =>
        validateQuestLogState(
          { quests: { 'kill-quest': { id: 'kill-quest', status: 'active', progress: { 'kill-1': 3 }, rewardClaimed: false } } },
          { catalog: c },
        ),
      'quests.quests.kill-quest.progress.kill-1',
    );
    expectInvalid(
      () =>
        validateQuestLogState(
          { quests: { 'kill-quest': { id: 'kill-quest', status: 'completed', progress: { 'kill-1': 1 }, rewardClaimed: false } } },
          { catalog: c },
        ),
      'quests.quests.kill-quest.progress.kill-1',
    );
    expectInvalid(
      () =>
        validateQuestLogState(
          { quests: { missing: { id: 'missing', status: 'active', progress: {}, rewardClaimed: false } } },
          { catalog: c },
        ),
      'quests.quests.missing',
    );
  });
});
