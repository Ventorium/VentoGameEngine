import { describe, expect, test } from 'bun:test';

import { EngineError, isEngineError } from '../packages/core/src/index';
import {
  RpgGame,
  WUXIA_SAMPLE_POINTS,
  createWuxiaSampleDefs,
  stableStringify,
} from '../packages/rpg/src/index';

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

function rawDefs(): Record<string, unknown> {
  return JSON.parse(JSON.stringify(createWuxiaSampleDefs())) as Record<string, unknown>;
}

function defsAt(x: number, y: number, mutate?: (raw: Record<string, unknown>) => void): Record<string, unknown> {
  const raw = rawDefs();
  (raw['start'] as { position: { x: number; y: number } }).position = { x, y };
  if (mutate !== undefined) mutate(raw);
  return raw;
}

function makePlayerWeak(raw: Record<string, unknown>, hp = 1, speed = 1): void {
  const player = raw['player'] as { stats: Record<string, number> };
  player.stats = { maxHp: hp, maxMp: 4, attack: 1, defense: 0, speed };
}

function setBanditStats(raw: Record<string, unknown>, stats: Record<string, number>, skillIds: string[] = []): void {
  const enemies = raw['enemies'] as Record<string, { stats: Record<string, number>; skillIds: string[] }>;
  const bandit = enemies['bandit'];
  if (bandit === undefined) throw new Error('bandit missing');
  bandit.stats = stats;
  bandit.skillIds = skillIds;
}

describe('RpgGame 构造与定义校验', () => {
  test('初始状态：玩家、背包、位置、任务、对话变量、世界标志、seed', () => {
    const defs = createWuxiaSampleDefs();
    const game = new RpgGame(defs);
    const state = game.getState();
    expect(state.player.id).toBe('hero');
    expect(state.player.hp).toBe(60);
    expect(state.player.mp).toBe(24);
    expect(state.player.gold).toBe(10);
    expect(state.inventory.slots).toEqual([
      { itemId: 'cloth-robe', quantity: 1 },
      { itemId: 'healing-salve', quantity: 2 },
    ]);
    expect(state.mapId).toBe('village');
    expect(state.position).toEqual({ x: 0, y: 0 });
    expect(state.quests.quests).toEqual({});
    expect(state.dialogue).toEqual({ flags: {}, vars: {} });
    expect(state.worldFlags).toEqual({});
    expect(state.rngState).toBe(20261216);
    expect(game.position).toEqual({ x: 0, y: 0 });
    expect(game.mapId).toBe('village');
    expect(game.derivedStats).toEqual({ maxHp: 60, maxMp: 24, attack: 10, defense: 4, speed: 8 });
    expect(game.events).toEqual([]);
    expect(game.isCombatActive).toBe(false);
    expect(game.isDialogueActive).toBe(false);
    expect(game.dialogueView).toBeNull();
    expect(game.combatState).toBeNull();
    expect(game.activeCombat).toBeNull();
  });

  test('访问器返回克隆，不泄露内部状态', () => {
    const game = new RpgGame(createWuxiaSampleDefs());
    const player = game.player;
    player.hp = 1;
    player.equipment.weapon = 'iron-sword';
    expect(game.player.hp).toBe(60);
    expect(game.player.equipment).toEqual({});
    const inv = game.inventory;
    inv.slots.push({ itemId: 'qi-pill', quantity: 1 });
    expect(game.inventory.slots).toHaveLength(2);
    const pos = game.position as { x: number; y: number };
    pos.x = 99;
    expect(game.position).toEqual({ x: 0, y: 0 });
    const flags = game.worldFlags;
    flags['x'] = true;
    expect(game.worldFlags).toEqual({});
  });

  test('构造选项：seed / textSpeedMs 覆盖；非法选项拒绝', () => {
    const game = new RpgGame(createWuxiaSampleDefs(), { seed: 7, textSpeedMs: 5 });
    expect(game.rngState).toBe(7);
    expectInvalid(() => new RpgGame(createWuxiaSampleDefs(), { seed: -1 }), 'options.seed');
    expectInvalid(() => new RpgGame(createWuxiaSampleDefs(), { textSpeedMs: 0 }), 'options.textSpeedMs');
    expectInvalid(() => new RpgGame(createWuxiaSampleDefs(), { save: 123 as never }), 'options.save');
    expectInvalid(() => new RpgGame(createWuxiaSampleDefs(), { extra: 1 } as never), 'options.extra');
    expectInvalid(() => new RpgGame(createWuxiaSampleDefs(), null as never), 'options');
  });

  test('游戏定义校验错误矩阵（引用 / 范围 / 缺失 / 多余字段）', () => {
    expectInvalid(() => new RpgGame(null), 'defs');
    expectInvalid(() => new RpgGame({ ...rawDefs(), extra: 1 }), 'defs.extra');
    expectInvalid(
      () =>
        new RpgGame(
          defsAt(0, 0, (raw) => {
            (raw['start'] as Record<string, unknown>)['mapId'] = 'missing';
          }),
        ),
      'defs.start.mapId',
    );
    expectInvalid(
      () =>
        new RpgGame(
          defsAt(0, 0, (raw) => {
            (raw['start'] as Record<string, unknown>)['position'] = { x: 1, y: 1 };
          }),
        ),
      'defs.start.position',
    );
    expectInvalid(
      () =>
        new RpgGame(
          defsAt(0, 0, (raw) => {
            (raw['start'] as Record<string, unknown>)['position'] = { x: 9, y: 0 };
          }),
        ),
      'defs.start.position',
    );
    expectInvalid(
      () =>
        new RpgGame(
          defsAt(0, 0, (raw) => {
            (raw['player'] as { skillIds: string[] }).skillIds = ['missing'];
          }),
        ),
      'defs.player.skillIds[0]',
    );
    expectInvalid(
      () =>
        new RpgGame(
          defsAt(0, 0, (raw) => {
            (raw['startingItems'] as { itemId: string; quantity?: number }[])[0] = {
              itemId: 'missing',
              quantity: 1,
            };
          }),
        ),
      'defs.startingItems[0].itemId',
    );
    expectInvalid(
      () =>
        new RpgGame(
          defsAt(0, 0, (raw) => {
            raw['inventoryCapacity'] = 1;
          }),
        ),
      'defs.startingItems',
    );
    expectInvalid(
      () =>
        new RpgGame(
          defsAt(0, 0, (raw) => {
            (raw['enemies'] as Record<string, { skillIds: string[] }>)['bandit']!.skillIds = ['missing'];
          }),
        ),
      'enemies.bandit.skillIds[0]',
    );
    expectInvalid(
      () =>
        new RpgGame(
          defsAt(0, 0, (raw) => {
            (raw['npcs'] as Record<string, { dialogueId: string }>)['elder']!.dialogueId = 'missing';
          }),
        ),
      'defs.npcs.elder.dialogueId',
    );
    expectInvalid(
      () =>
        new RpgGame(
          defsAt(0, 0, (raw) => {
            const map = (raw['maps'] as Record<string, { markers: Record<string, unknown>[] }>)['village']!;
            map.markers[0]!['targetId'] = 'missing';
          }),
        ),
      'defs.maps.village.markers[0].targetId',
    );
    expectInvalid(
      () =>
        new RpgGame(
          defsAt(0, 0, (raw) => {
            const quests = raw['quests'] as Record<string, { objectives: Record<string, unknown>[] }>;
            quests['bandit-trouble']!.objectives[0]!['enemyId'] = 'missing';
          }),
        ),
      'defs.quests.bandit-trouble.objectives[0].enemyId',
    );
    expectInvalid(
      () =>
        new RpgGame(
          defsAt(0, 0, (raw) => {
            const quests = raw['quests'] as Record<string, { objectives: Record<string, unknown>[] }>;
            quests['herb-run']!.objectives[0]!['x'] = 1;
            quests['herb-run']!.objectives[0]!['y'] = 1;
          }),
        ),
      'defs.quests.herb-run.objectives[0]',
    );
    expectInvalid(
      () =>
        new RpgGame(
          defsAt(0, 0, (raw) => {
            const dialogues = raw['dialogues'] as Record<string, { nodes: { choices?: { condition?: unknown }[] }[] }>;
            dialogues['herbalist-dialogue']!.nodes[0]!.choices![2]!['condition'] = { type: 'hasItem', itemId: 'missing' };
          }),
        ),
      'defs.dialogues.herbalist-dialogue.nodes[0].choices[2].condition.itemId',
    );
    expectInvalid(
      () =>
        new RpgGame(
          defsAt(0, 0, (raw) => {
            const dialogues = raw['dialogues'] as Record<string, { nodes: { onEnter?: { questId?: string }[] }[] }>;
            dialogues['elder-dialogue']!.nodes[2]!.onEnter![1]!['questId'] = 'missing';
          }),
        ),
      'defs.dialogues.elder-dialogue.nodes[2].onEnter[1].questId',
    );
    expectInvalid(
      () =>
        new RpgGame(
          defsAt(0, 0, (raw) => {
            raw['combat'] = { critRate: 101 };
          }),
        ),
      'defs.combat.critRate',
    );
  });
});

describe('探索移动与事件', () => {
  test('moveTo：寻路路径、逐步步骤、到达与事件日志', () => {
    const game = new RpgGame(createWuxiaSampleDefs());
    const result = game.moveTo(WUXIA_SAMPLE_POINTS.elder);
    expect(result.path?.[0]).toEqual({ x: 0, y: 0 });
    expect(result.path?.[result.path.length - 1]).toEqual({ x: 3, y: 2 });
    expect(result.steps).toHaveLength((result.path?.length ?? 1) - 1);
    expect(result.arrived).toBe(true);
    expect(result.finalPosition).toEqual({ x: 3, y: 2 });
    expect(result.reachedMarkers.map((marker) => marker.id)).toContain('village-elder');
    expect(game.position).toEqual({ x: 3, y: 2 });
    const movedEvents = game.events.filter((event) => event.type === 'moved');
    expect(movedEvents).toHaveLength(result.steps.length);
    expect(game.events.some((event) => event.type === 'reached' && event.markerId === 'village-elder')).toBe(true);
    expect(game.findPath(WUXIA_SAMPLE_POINTS.bandit)).not.toBeNull();
  });

  test('moveTo 不可达 / 非法坐标 / 选项校验 / 可跳过交互触发', () => {
    const game = new RpgGame(createWuxiaSampleDefs());
    const blocked = game.moveTo({ x: 1, y: 1 });
    expect(blocked.path).toBeNull();
    expect(blocked.arrived).toBe(false);
    expect(blocked.steps).toEqual([]);
    expect(blocked.finalPosition).toEqual({ x: 0, y: 0 });
    expectInvalid(() => game.moveTo({ x: -1, y: 0 }), 'goal.x');
    expectInvalid(() => game.moveTo({ x: 9, y: 0 }), 'goal');
    expectInvalid(() => game.moveTo({ x: 3, y: 2 }, { extra: true } as never), 'moveOptions.extra');
    expectInvalid(() => game.moveTo({ x: 3, y: 2 }, { allowDiagonal: 'yes' } as never), 'moveOptions.allowDiagonal');

    const game2 = new RpgGame(createWuxiaSampleDefs());
    const res = game2.moveTo(WUXIA_SAMPLE_POINTS.elder, { stopOnInteract: false });
    expect(res.arrived).toBe(true);
    const res2 = new RpgGame(createWuxiaSampleDefs());
    // 从起点到药师途中会经过其他 marker？直接测试 stopOnInteract 默认为 true 时会在第一个 marker 停。
    const toFar = res2.moveTo({ x: 3, y: 2 }, { stopOnInteract: true });
    expect(toFar.arrived).toBe(true);
  });

  test('stopOnInteract 默认在第一个 marker 停止，false 时继续到目标', () => {
    // 用一个小地图直接验证：marker 在 (1,0)，目标 (2,0)
    const raw = rawDefs();
    const map = (raw['maps'] as Record<string, Record<string, unknown>>)['village']!;
    map['width'] = 3;
    map['height'] = 1;
    map['tiles'] = [0, 0, 0];
    map['elevation'] = [0, 0, 0];
    map['tileTypes'] = [{ id: 'grass', walkable: true }];
    map['markers'] = [{ id: 'herb-field', kind: 'interactable', x: 1, y: 0, label: '药圃' }];
    // 移除依赖 marker 的 NPC/敌人交互需求：修改 npc/enemy markers 后保持 NPC/敌人定义本身不被交叉校验
    // 这里直接保留定义，但地图 marker 只留下 herb-field（校验允许 NPC/敌人定义没有 marker）。
    raw['start'] = { mapId: 'village', position: { x: 0, y: 0 } };
    // herb-run reach 目标改为 (2,0)
    const quests = raw['quests'] as Record<string, { objectives: Record<string, unknown>[] }>;
    quests['herb-run']!.objectives[0] = {
      id: 'reach-herb-field',
      type: 'reach',
      mapId: 'village',
      x: 2,
      y: 0,
      count: 1,
    };
    const game = new RpgGame(raw);
    const stop = game.moveTo({ x: 2, y: 0 });
    expect(stop.finalPosition).toEqual({ x: 1, y: 0 });
    expect(stop.arrived).toBe(false);
    expect(stop.reachedMarkers.map((marker) => marker.id)).toEqual(['herb-field']);
    const continueMove = game.moveTo({ x: 2, y: 0 }, { stopOnInteract: false });
    expect(continueMove.arrived).toBe(true);
    expect(continueMove.finalPosition).toEqual({ x: 2, y: 0 });
  });
});

describe('对话门面', () => {
  test('interact 距离校验 / 未知 marker / 对话推进与结束 / 事件', () => {
    const game = new RpgGame(createWuxiaSampleDefs());
    expectCode(() => game.interact('village-elder'), 'INVALID_STATE');
    expectCode(() => game.interact('missing'), 'NOT_FOUND');
    expectInvalid(() => game.interact('Bad Id'), 'markerId');

    game.moveTo(WUXIA_SAMPLE_POINTS.elder);
    const interact = game.interact('village-elder');
    expect(interact.kind).toBe('dialogue');
    if (interact.kind !== 'dialogue') throw new Error('expected dialogue');
    expect(interact.dialogueId).toBe('elder-dialogue');
    expect(game.isDialogueActive).toBe(true);
    expect(game.dialogueView?.nodeId).toBe('start');
    expectCode(() => game.interact('herbalist'), 'INVALID_STATE');
    expectCode(() => game.save(), 'INVALID_STATE');
    expectCode(() => game.moveTo({ x: 0, y: 0 }), 'INVALID_STATE');

    let view = game.advanceDialogue(20);
    expect(view.visibleChars).toBe(1);
    view = game.advanceDialogue(1000);
    expect(view.textComplete).toBe(true);
    view = game.advanceDialogue(0);
    expect(view.nodeId).toBe('offer');
    view = game.skipDialogue();
    expect(view.awaitingChoice).toBe(true);
    expectCode(() => game.chooseDialogue(5), 'INVALID_ARGUMENT');
    view = game.chooseDialogue(0);
    expect(view.nodeId).toBe('accept');
    expect(game.questLog.quests['bandit-trouble']?.status).toBe('active');
    expect(game.dialogueVariables.flags['met_elder']).toBe(true);
    view = game.skipDialogue();
    view = game.advanceDialogue(0);
    expect(view.finished).toBe(true);
    expect(view.result?.endNodeId).toBe('accept');
    expect(game.isDialogueActive).toBe(false);
    expectCode(() => game.advanceDialogue(0), 'INVALID_STATE');
    expectCode(() => game.skipDialogue(), 'INVALID_STATE');
    expectCode(() => game.chooseDialogue(0), 'INVALID_STATE');
    expect(typeof game.save()).toBe('string');
    const types = game.events.map((event) => event.type);
    expect(types).toContain('dialogue_started');
    expect(types).toContain('dialogue_node');
    expect(types).toContain('dialogue_ended');
    expect(types).toContain('quest_accepted');
  });

  test('对话选项条件禁用与效果应用（药师对话）', () => {
    const game = new RpgGame(createWuxiaSampleDefs());
    game.moveTo(WUXIA_SAMPLE_POINTS.elder);
    game.interact('village-elder');
    game.advanceDialogue(1000);
    game.advanceDialogue(0);
    game.skipDialogue();
    game.chooseDialogue(0);
    game.skipDialogue();
    game.advanceDialogue(0);
    game.moveTo(WUXIA_SAMPLE_POINTS.herbalist, { stopOnInteract: false });
    // 从村长位置到药师会经过山贼 marker，stopOnInteract false 不触发战斗
    const interact = game.interact('herbalist');
    expect(interact.kind).toBe('dialogue');
    if (interact.kind !== 'dialogue') throw new Error('expected dialogue');
    let view = game.skipDialogue();
    expect(view.choices.map((c) => [c.id, c.enabled])).toEqual([
      ['ask', true],
      ['ask-elder', true],
      ['ask-reward', false],
      ['leave', true],
    ]);
    const before = game.inventory.slots.find((slot) => slot.itemId === 'healing-salve')?.quantity ?? 0;
    view = game.chooseDialogue(0);
    expect(view.nodeId).toBe('advice');
    expect(game.dialogueVariables.flags['met_herbalist']).toBe(true);
    expect(game.dialogueVariables.vars['herb_gift']).toBe(1);
    const after = game.inventory.slots.find((slot) => slot.itemId === 'healing-salve')?.quantity ?? 0;
    expect(after).toBe(before + 1);
    expect(game.questLog.quests['bandit-trouble']?.progress['consult-herbalist']).toBe(1);
    game.skipDialogue();
    view = game.advanceDialogue(0);
    expect(view.finished).toBe(true);
  });
});

describe('战斗门面、奖励与任务联动', () => {
  test('startCombat 距离 / 未知 / 战斗期间禁止探索与存档', () => {
    const game = new RpgGame(createWuxiaSampleDefs());
    expectCode(() => game.startCombat('bandit-camp'), 'INVALID_STATE');
    expectCode(() => game.startCombat('missing'), 'NOT_FOUND');
    expectCode(() => game.startCombat('village-elder'), 'NOT_FOUND');
    game.moveTo(WUXIA_SAMPLE_POINTS.bandit, { stopOnInteract: false });
    const combat = game.startCombat('bandit-camp');
    expect(combat.status).toBe('active');
    expect(game.isCombatActive).toBe(true);
    expectCode(() => game.startCombat('bandit-camp'), 'INVALID_STATE');
    expectCode(() => game.interact('herbalist'), 'INVALID_STATE');
    expectCode(() => game.moveTo({ x: 4, y: 4 }), 'INVALID_STATE');
    expectCode(() => game.equip('iron-sword'), 'INVALID_STATE');
    expectCode(() => game.unequip('weapon'), 'INVALID_STATE');
    expectCode(() => game.useItem('healing-salve'), 'INVALID_STATE');
    expectCode(() => game.acceptQuest('bandit-trouble'), 'INVALID_STATE');
    expectCode(() => game.save(), 'INVALID_STATE');
    expectCode(() => game.endCombat(), 'INVALID_STATE');
    expect(game.events.some((event) => event.type === 'combat_started')).toBe(true);
  });

  test('胜利结算：奖励 / 击杀进度 / worldFlags / 重复交互', () => {
    const raw = defsAt(WUXIA_SAMPLE_POINTS.bandit.x, WUXIA_SAMPLE_POINTS.bandit.y, (defs) => {
      setBanditStats(defs, { maxHp: 12, maxMp: 10, attack: 8, defense: 2, speed: 5 }, ['fierce-chop']);
    });
    const game = new RpgGame(raw);
    game.acceptQuest('bandit-trouble');
    const interact = game.interact('bandit-camp');
    expect(interact.kind).toBe('combat');
    const outcome = game.combatAction({ type: 'skill', skillId: 'swift-strike', targetId: 'bandit-camp' });
    // 12 - (10 + 4 - 2) = 0 => 击杀
    expect(outcome.status).toBe('victory');
    expect(game.combatState?.status).toBe('victory');
    const result = game.endCombat();
    expect(result.status).toBe('victory');
    expect(result.rewards).toEqual({
      exp: 50,
      gold: 30,
      items: [
        { itemId: 'iron-sword', quantity: 1 },
        { itemId: 'healing-salve', quantity: 2 },
      ],
    });
    expect(result.deltas).toEqual([
      { questId: 'bandit-trouble', objectiveId: 'defeat-bandit', progress: 1, target: 1 },
    ]);
    expect(game.worldFlags['defeated:bandit-camp']).toBe(true);
    expect(game.player.gold).toBe(40);
    expect(game.player.exp).toBe(50);
    expect(game.player.hp).toBe(60);
    expect(game.player.mp).toBe(21);
    expect(game.inventory.slots).toContainEqual({ itemId: 'iron-sword', quantity: 1 });
    expect(game.isCombatActive).toBe(false);
    expect(game.combatState).toBeNull();
    const again = game.interact('bandit-camp');
    expect(again).toEqual({ kind: 'none', markerId: 'bandit-camp', reason: 'already_defeated' });
    expectCode(() => game.startCombat('bandit-camp'), 'INVALID_STATE');
    expectCode(() => game.endCombat(), 'INVALID_STATE');
    expect(game.events.some((event) => event.type === 'combat_ended')).toBe(true);
  });

  test('战斗操作错误：无战斗、错误行动者不改变状态', () => {
    const game = new RpgGame(defsAt(WUXIA_SAMPLE_POINTS.bandit.x, WUXIA_SAMPLE_POINTS.bandit.y));
    expectCode(() => game.combatAction({ type: 'defend' }), 'INVALID_STATE');
    expectCode(() => game.performEnemyAction(), 'INVALID_STATE');
    game.interact('bandit-camp');
    const before = stableStringify(game.getState());
    expectCode(() => game.combatAction({ type: 'defend', actorId: 'bandit-camp' }), 'INVALID_STATE');
    expect(stableStringify(game.getState())).toBe(before);
  });

  test('战败：玩家 HP 归 0、无奖励、不能再次开战', () => {
    const raw = defsAt(WUXIA_SAMPLE_POINTS.bandit.x, WUXIA_SAMPLE_POINTS.bandit.y, (defs) => {
      makePlayerWeak(defs, 1, 1);
      setBanditStats(defs, { maxHp: 100, maxMp: 0, attack: 999, defense: 0, speed: 50 }, []);
    });
    const game = new RpgGame(raw);
    game.interact('bandit-camp');
    const outcome = game.performEnemyAction();
    expect(outcome.status).toBe('defeat');
    const result = game.endCombat();
    expect(result.status).toBe('defeat');
    expect(result.rewards).toBeNull();
    expect(game.player.hp).toBe(0);
    expect(game.worldFlags['defeated:bandit-camp']).toBeUndefined();
    expectCode(() => game.startCombat('bandit-camp'), 'INVALID_STATE');
  });

  test('逃跑：不结算奖励、敌人仍可再次挑战', () => {
    const game = new RpgGame(defsAt(WUXIA_SAMPLE_POINTS.bandit.x, WUXIA_SAMPLE_POINTS.bandit.y));
    game.interact('bandit-camp');
    const flee = game.combatAction({ type: 'flee' });
    expect(flee.status).toBe('fled');
    const result = game.endCombat();
    expect(result.status).toBe('fled');
    expect(result.rewards).toBeNull();
    expect(game.worldFlags['defeated:bandit-camp']).toBeUndefined();
    const retry = game.interact('bandit-camp');
    expect(retry.kind).toBe('combat');
  });

  test('奖励物品放不下：endCombat 拒绝且状态不部分修改、战斗仍保留', () => {
    const raw = defsAt(WUXIA_SAMPLE_POINTS.bandit.x, WUXIA_SAMPLE_POINTS.bandit.y, (defs) => {
      defs['inventoryCapacity'] = 1;
      defs['startingItems'] = [{ itemId: 'cloth-robe', quantity: 1 }];
      setBanditStats(defs, { maxHp: 5, maxMp: 0, attack: 1, defense: 0, speed: 1 }, []);
    });
    const game = new RpgGame(raw);
    game.acceptQuest('bandit-trouble');
    game.interact('bandit-camp');
    game.combatAction({ type: 'attack', targetId: 'bandit-camp' });
    const before = stableStringify(game.getState());
    expectCode(() => game.endCombat(), 'INVALID_STATE');
    expect(stableStringify(game.getState())).toBe(before);
    expect(game.isCombatActive).toBe(true);
    expect(game.combatState?.status).toBe('victory');
    expect(game.worldFlags['defeated:bandit-camp']).toBeUndefined();
    expect(game.questLog.quests['bandit-trouble']?.progress['defeat-bandit']).toBe(0);
  });
});

describe('任务、物品与装备门面操作', () => {
  test('acceptQuest / turnInQuest：前置、未完成、幂等奖励', () => {
    const game = new RpgGame(createWuxiaSampleDefs());
    expectCode(() => game.acceptQuest('herb-run'), 'INVALID_STATE');
    expectCode(() => game.acceptQuest('missing'), 'NOT_FOUND');
    expectInvalid(() => game.acceptQuest('Bad Id'), 'questId');
    const accepted = game.acceptQuest('bandit-trouble');
    expect(accepted.status).toBe('active');
    expectCode(() => game.acceptQuest('bandit-trouble'), 'INVALID_STATE');
    expectCode(() => game.turnInQuest('bandit-trouble'), 'INVALID_STATE');
    expectCode(() => game.turnInQuest('missing'), 'NOT_FOUND');
    // 手动推进两个目标
    game.applyQuestEvent({ type: 'kill', enemyId: 'bandit', count: 1 });
    game.applyQuestEvent({ type: 'talk', npcId: 'herbalist' });
    expect(game.questLog.quests['bandit-trouble']?.status).toBe('active');
    const beforeGold = game.player.gold;
    const turned = game.turnInQuest('bandit-trouble');
    expect(turned.completed).toBe(true);
    expect(turned.reward).toEqual({
      exp: 60,
      gold: 40,
      items: [{ itemId: 'jade-pendant', quantity: 1 }],
    });
    expect(game.player.gold).toBe(beforeGold + 40);
    expect(game.player.level).toBe(1);
    expect(game.player.exp).toBe(60);
    const repeat = game.turnInQuest('bandit-trouble');
    expect(repeat.completed).toBe(false);
    expect(repeat.reward).toBeNull();
    expect(repeat.levelUps).toEqual([]);
    expect(game.player.gold).toBe(beforeGold + 40);
  });

  test('自动完成前置任务（reach + autoComplete）并只发一次奖励', () => {
    const raw = rawDefs();
    const quests = raw['quests'] as Record<string, { prerequisites?: string[] }>;
    delete quests['herb-run']!.prerequisites;
    const game = new RpgGame(raw);
    const accepted = game.acceptQuest('herb-run');
    expect(accepted.progress['reach-herb-field']).toBe(0);
    const beforeGold = game.player.gold;
    const move = game.moveTo(WUXIA_SAMPLE_POINTS.herbField, { stopOnInteract: false });
    expect(move.arrived).toBe(true);
    expect(move.questOutcome.autoCompleted).toHaveLength(1);
    expect(move.questOutcome.autoCompleted[0]?.questId).toBe('herb-run');
    expect(move.questOutcome.autoCompleted[0]?.reward).toEqual({
      exp: 20,
      gold: 15,
      items: [{ itemId: 'qi-pill', quantity: 1 }],
    });
    expect(game.questLog.quests['herb-run']?.status).toBe('completed');
    expect(game.questLog.quests['herb-run']?.rewardClaimed).toBe(true);
    expect(game.player.gold).toBe(beforeGold + 15);
    expect(game.inventory.slots).toContainEqual({ itemId: 'qi-pill', quantity: 1 });
    const repeat = game.turnInQuest('herb-run');
    expect(repeat.completed).toBe(false);
    expect(repeat.reward).toBeNull();
    expect(game.player.gold).toBe(beforeGold + 15);
  });

  test('giveItem 触发 collect 任务并自动完成；背包满不部分修改', () => {
    const raw = rawDefs();
    const quests = raw['quests'] as Record<string, unknown>;
    quests['herb-collect'] = {
      id: 'herb-collect',
      title: '收集金疮药',
      objectives: [{ id: 'collect-salve', type: 'collect', itemId: 'healing-salve', count: 2 }],
      rewards: { exp: 5, gold: 5 },
      autoComplete: true,
    };
    const game = new RpgGame(raw);
    game.acceptQuest('herb-collect');
    const result = game.giveItem('healing-salve', 2);
    expect(result.total).toBe(4);
    expect(game.questLog.quests['herb-collect']?.status).toBe('completed');
    expect(game.questLog.quests['herb-collect']?.rewardClaimed).toBe(true);
    expect(game.player.gold).toBe(15);

    const raw2 = rawDefs();
    raw2['inventoryCapacity'] = 2;
    raw2['startingItems'] = [
      { itemId: 'cloth-robe', quantity: 1 },
      { itemId: 'healing-salve', quantity: 10 },
    ];
    const full = new RpgGame(raw2);
    const before = stableStringify(full.getState());
    expectCode(() => full.giveItem('iron-sword', 1), 'INVALID_STATE');
    expect(stableStringify(full.getState())).toBe(before);
  });

  test('装备 / 卸下 / 使用物品门面操作与错误不部分修改', () => {
    const game = new RpgGame(createWuxiaSampleDefs());
    expectCode(() => game.equip('iron-sword'), 'INVALID_STATE');
    expectCode(() => game.equip('missing'), 'NOT_FOUND');
    game.giveItem('iron-sword', 1);
    const equipped = game.equip('iron-sword');
    expect(equipped.slot).toBe('weapon');
    expect(equipped.stats.attack).toBe(15);
    expect(game.inventory.slots.some((slot) => slot.itemId === 'iron-sword')).toBe(false);
    expectCode(() => game.unequip('accessory'), 'INVALID_STATE');
    const unequipped = game.unequip('weapon');
    expect(unequipped.itemId).toBe('iron-sword');
    expect(unequipped.stats.attack).toBe(10);
    expect(game.inventory.slots).toContainEqual({ itemId: 'iron-sword', quantity: 1 });

    const before = stableStringify(game.getState());
    expectCode(() => game.useItem('healing-salve'), 'INVALID_STATE');
    expect(stableStringify(game.getState())).toBe(before);
    expectCode(() => game.useItem('cloth-robe'), 'INVALID_ARGUMENT');
    expectCode(() => game.useItem('missing'), 'NOT_FOUND');
    expect(game.events.some((event) => event.type === 'item_equipped')).toBe(true);
    expect(game.events.some((event) => event.type === 'item_unequipped')).toBe(true);
  });

  test('读档失败不修改当前状态；读档成功替换状态并清除进行中交互', () => {
    const game = new RpgGame(createWuxiaSampleDefs());
    game.moveTo(WUXIA_SAMPLE_POINTS.elder);
    const saved = game.save();
    game.moveTo(WUXIA_SAMPLE_POINTS.bandit, { stopOnInteract: false });
    const movedState = stableStringify(game.getState());
    expectInvalid(() => game.load('{"version":1,'), 'save');
    expectInvalid(() => game.load(JSON.stringify({ ...(JSON.parse(saved) as Record<string, unknown>), version: 2 })), 'save.version');
    expect(stableStringify(game.getState())).toBe(movedState);

    const parsed = JSON.parse(saved) as { player: { id: string } };
    parsed.player.id = 'someone-else';
    expectInvalid(() => game.load(JSON.stringify(parsed)), 'save.player.id');
    expect(stableStringify(game.getState())).toBe(movedState);

    // 进行中战斗时 load 合法存档会清除战斗
    game.interact('bandit-camp');
    expect(game.isCombatActive).toBe(true);
    game.load(saved);
    expect(game.isCombatActive).toBe(false);
    expect(game.position).toEqual({ x: 3, y: 2 });
    expect(game.events.some((event) => event.type === 'save_loaded')).toBe(true);
  });

  test('save → new RpgGame({ save }) 往返一致且后续继续一致', () => {
    const game = new RpgGame(createWuxiaSampleDefs());
    game.moveTo(WUXIA_SAMPLE_POINTS.elder);
    game.acceptQuest('bandit-trouble');
    const json = game.save();
    const loaded = new RpgGame(createWuxiaSampleDefs(), { save: json });
    expect(stableStringify(loaded.getState())).toBe(stableStringify(game.getState()));
    expect(loaded.events.some((event) => event.type === 'save_loaded')).toBe(true);
    game.moveTo(WUXIA_SAMPLE_POINTS.bandit);
    loaded.moveTo(WUXIA_SAMPLE_POINTS.bandit);
    expect(stableStringify(loaded.getState())).toBe(stableStringify(game.getState()));
  });

  test('公共 applyQuestEvent 校验与返回结果', () => {
    const game = new RpgGame(createWuxiaSampleDefs());
    game.acceptQuest('bandit-trouble');
    const outcome = game.applyQuestEvent({ type: 'kill', enemyId: 'bandit', count: 1 });
    expect(outcome.deltas).toEqual([
      { questId: 'bandit-trouble', objectiveId: 'defeat-bandit', progress: 1, target: 1 },
    ]);
    expect(outcome.autoCompleted).toEqual([]);
    expectInvalid(() => game.applyQuestEvent({ type: 'bad' } as never), 'event.type');
    expectInvalid(() => game.applyQuestEvent({ type: 'kill', enemyId: 'bandit', count: 0 }), 'event.count');
  });
});
