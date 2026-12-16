import { describe, expect, test } from 'bun:test';

import { EngineError, isEngineError } from '../packages/core/src/index';
import {
  MemorySaveStorage,
  RPG_SAVE_VERSION,
  acceptQuest,
  addItem,
  createCharacter,
  createInventory,
  createQuestLog,
  createSave,
  loadSave,
  stableStringify,
  validateItemCatalog,
  validateQuestCatalog,
  validateSaveState,
} from '../packages/rpg/src/index';
import type { ItemCatalog, QuestCatalog, RpgSaveState, SaveValidationContext } from '../packages/rpg/src/index';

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

const items: ItemCatalog = validateItemCatalog({
  potion: { id: 'potion', name: '金疮药', kind: 'consumable', stackLimit: 5, effect: { hp: 20 } },
  sword: { id: 'sword', name: '铁剑', kind: 'equipment', slot: 'weapon', bonuses: { attack: 5 } },
});

const quests: QuestCatalog = validateQuestCatalog({
  'first-quest': {
    id: 'first-quest',
    title: '初出茅庐',
    objectives: [{ id: 'defeat-one', type: 'kill', enemyId: 'bandit', count: 2 }],
    rewards: { exp: 10, gold: 5 },
  },
});

const context: SaveValidationContext = {
  items,
  skillIds: ['slash'],
  quests,
  maps: {
    village: {
      width: 4,
      height: 4,
      isWalkable: (x, y) => x >= 0 && y >= 0 && !(x === 2 && y === 2),
    },
  },
};

function makeState(): RpgSaveState {
  const player = createCharacter(
    {
      id: 'hero',
      name: '少侠',
      stats: { maxHp: 50, maxMp: 20, attack: 10, defense: 4, speed: 8 },
      skillIds: ['slash'],
      startingEquipment: { weapon: 'sword' },
      gold: 12,
    },
    items,
  );
  let inventory = createInventory(4);
  inventory = addItem(inventory, items, 'potion', 2);
  let log = createQuestLog();
  log = acceptQuest(log, quests, 'first-quest');
  return {
    player: { ...player, hp: 40 },
    inventory,
    mapId: 'village',
    position: { x: 1, y: 1 },
    quests: log,
    dialogue: { flags: { met_elder: true }, vars: { rep: 2, name: 'hero' } },
    worldFlags: { gate_open: true },
    rngState: 42,
  };
}

function cloneState(state: RpgSaveState): RpgSaveState {
  return JSON.parse(JSON.stringify(state)) as RpgSaveState;
}

describe('stableStringify 确定性序列化', () => {
  test('对象键按字典序递归排序，数组顺序保留', () => {
    expect(stableStringify({ b: 1, a: { z: true, y: [3, 1, 2] } })).toBe(
      '{"a":{"y":[3,1,2],"z":true},"b":1}',
    );
    expect(stableStringify([3, { b: 2, a: 1 }, 'x', null, false, 1.5])).toBe(
      '[3,{"a":1,"b":2},"x",null,false,1.5]',
    );
    expect(stableStringify('你好')).toBe('"你好"');
  });

  test('拒绝非有限数字、undefined、函数、symbol 与循环引用', () => {
    expectInvalid(() => stableStringify({ a: Number.NaN }));
    expectInvalid(() => stableStringify({ a: Number.POSITIVE_INFINITY }));
    expectInvalid(() => stableStringify({ a: undefined }));
    expectInvalid(() => stableStringify([undefined]));
    expectInvalid(() => stableStringify({ a: () => 1 }));
    expectInvalid(() => stableStringify(Symbol('x')));
    const cycle: Record<string, unknown> = {};
    cycle['self'] = cycle;
    expectInvalid(() => stableStringify(cycle));
  });
});

describe('createSave 与存档校验', () => {
  test('createSave：版本 1、确定性字节、无时间戳/随机字段', () => {
    const state = makeState();
    const json1 = createSave(state, context);
    const json2 = createSave(state, context);
    expect(json1).toBe(json2);
    const parsed = JSON.parse(json1) as Record<string, unknown>;
    expect(parsed['version']).toBe(RPG_SAVE_VERSION);
    expect(Object.keys(parsed).sort()).toEqual([
      'dialogue',
      'inventory',
      'mapId',
      'player',
      'position',
      'quests',
      'rngState',
      'version',
      'worldFlags',
    ]);
    expect(json1).not.toContain('timestamp');
    expect(json1).not.toContain('createdAt');
    expect(json1.startsWith('{')).toBe(true);
  });

  test('对象键顺序不影响输出（规范化）', () => {
    const state = makeState();
    const reordered = {
      rngState: state.rngState,
      worldFlags: state.worldFlags,
      quests: state.quests,
      position: state.position,
      mapId: state.mapId,
      inventory: state.inventory,
      player: state.player,
      dialogue: state.dialogue,
    };
    expect(createSave(reordered, context)).toBe(createSave(state, context));
  });

  test('round-trip 深度一致且可再次序列化出相同字节；失败不修改原状态', () => {
    const state = makeState();
    const snapshot = cloneState(state);
    const json = createSave(state, context);
    const loaded = loadSave(json, context);
    expect(loaded).toEqual(state);
    expect(loaded).not.toBe(state);
    expect(loaded.player).not.toBe(state.player);
    expect(createSave(loaded, context)).toBe(json);
    expect(state).toEqual(snapshot);
  });

  test('未知版本 / 缺版本 / 非整数版本 / 损坏或截断 JSON / 非对象', () => {
    const json = createSave(makeState(), context);
    const parsed = JSON.parse(json) as Record<string, unknown>;
    const v2 = JSON.stringify({ ...parsed, version: 2 });
    const err = expectInvalid(() => loadSave(v2, context), 'save.version');
    expect(err.message).toContain('unsupported');
    expect(err.details?.['supported']).toEqual([1]);
    const { version: _removed, ...withoutVersion } = parsed;
    expect(_removed).toBe(1);
    expectInvalid(() => loadSave(JSON.stringify(withoutVersion), context), 'save.version');
    expectInvalid(() => loadSave(JSON.stringify({ ...parsed, version: '1' }), context), 'save.version');
    expectInvalid(() => loadSave(JSON.stringify({ ...parsed, version: 1.5 }), context), 'save.version');
    expectInvalid(() => loadSave('{"version":1,', context), 'save');
    expectInvalid(() => loadSave('', context), 'save');
    expectInvalid(() => loadSave('null', context), 'save');
    expectInvalid(() => loadSave('[]', context), 'save');
    expectInvalid(() => loadSave(123 as never, context), 'save');
  });

  test('顶层未知字段与缺字段拒绝', () => {
    const state = makeState();
    const json = createSave(state, context);
    const parsed = JSON.parse(json) as Record<string, unknown>;
    expectInvalid(() => loadSave(JSON.stringify({ ...parsed, extra: 1 }), context), 'save.extra');
    const { player: _player, ...missingPlayer } = parsed;
    expect(_player).toBeDefined();
    expectInvalid(() => loadSave(JSON.stringify(missingPlayer), context), 'save.player');
    const { inventory: _inventory, ...missingInventory } = parsed;
    expect(_inventory).toBeDefined();
    expectInvalid(() => loadSave(JSON.stringify(missingInventory), context), 'save.inventory');
    const { quests: _quests, ...missingQuests } = parsed;
    expect(_quests).toBeDefined();
    expectInvalid(() => loadSave(JSON.stringify(missingQuests), context), 'save.quests');
  });

  test('字段类型 / 数值越界 / 引用非法（带上下文）', () => {
    const state = makeState();
    const json = createSave(state, context);
    const parsed = JSON.parse(json) as Record<string, unknown>;

    expectInvalid(() => loadSave(JSON.stringify({ ...parsed, rngState: -1 }), context), 'save.rngState');
    expectInvalid(() => loadSave(JSON.stringify({ ...parsed, rngState: 0x1_0000_0000 }), context), 'save.rngState');
    expectInvalid(() => loadSave(JSON.stringify({ ...parsed, worldFlags: { a: 1 } }), context), 'save.worldFlags.a');
    expectInvalid(() => loadSave(JSON.stringify({ ...parsed, dialogue: { flags: {}, vars: { n: [] } } }), context), 'save.dialogue.vars.n');
    expectInvalid(() => loadSave(JSON.stringify({ ...parsed, mapId: 'missing-map' }), context), 'save.mapId');
    expectInvalid(
      () => loadSave(JSON.stringify({ ...parsed, position: { x: 99, y: 0 } }), context),
      'save.position',
    );
    expectInvalid(
      () => loadSave(JSON.stringify({ ...parsed, position: { x: 2, y: 2 } }), context),
      'save.position',
    );
    expectInvalid(
      () =>
        loadSave(
          JSON.stringify({
            ...parsed,
            player: { ...state.player, hp: 999 },
          }),
          context,
        ),
      'save.player.hp',
    );
    expectInvalid(
      () =>
        loadSave(
          JSON.stringify({
            ...parsed,
            player: { ...state.player, equipment: { weapon: 'missing' } },
          }),
          context,
        ),
      'save.player.equipment.weapon',
    );
    expectInvalid(
      () =>
        loadSave(
          JSON.stringify({
            ...parsed,
            player: { ...state.player, skillIds: ['unknown-skill'] },
          }),
          context,
        ),
      'save.player.skillIds[0]',
    );
    expectInvalid(
      () =>
        loadSave(
          JSON.stringify({
            ...parsed,
            inventory: { capacity: 4, slots: [{ itemId: 'potion', quantity: 9 }] },
          }),
          context,
        ),
      'save.inventory.slots[0].quantity',
    );
    expectInvalid(
      () =>
        loadSave(
          JSON.stringify({
            ...parsed,
            quests: {
              quests: {
                'first-quest': { id: 'first-quest', status: 'completed', progress: { 'defeat-one': 1 }, rewardClaimed: false },
              },
            },
          }),
          context,
        ),
      'save.quests.quests.first-quest.progress.defeat-one',
    );
    expectInvalid(
      () =>
        loadSave(
          JSON.stringify({
            ...parsed,
            quests: { quests: { unknown: { id: 'unknown', status: 'active', progress: {}, rewardClaimed: false } } },
          }),
          context,
        ),
      'save.quests.quests.unknown',
    );
  });

  test('validateSaveState 接受/拒绝与克隆语义', () => {
    const state = makeState();
    const validated = validateSaveState(state, context);
    expect(validated).toEqual(state);
    expect(validated).not.toBe(state);
    expectInvalid(() => validateSaveState(null), 'save');
    expectInvalid(() => validateSaveState({ ...state, extra: 1 }, context), 'save.extra');
    expectInvalid(() => validateSaveState({ ...state, version: 1 } as never, context), 'save.version');
  });

  test('createSave 前校验非法状态（不输出损坏存档）', () => {
    const state = makeState();
    expectInvalid(
      () => createSave({ ...state, position: { x: -1, y: 0 } }, context),
      'save.position.x',
    );
    expectInvalid(() => createSave({ ...state, rngState: Number.NaN }, context), 'save.rngState');
    expectInvalid(
      () => createSave({ ...state, mapId: 'Bad Map' }, context),
      'save.mapId',
    );
  });
});

describe('MemorySaveStorage', () => {
  test('get/set/has/remove/keys 且 keys 排序', () => {
    const storage = new MemorySaveStorage();
    expect(storage.get('slot-1')).toBeNull();
    storage.set('slot-2', createSave(makeState(), context));
    storage.set('slot-1', 'second');
    expect(storage.has('slot-1')).toBe(true);
    expect(storage.get('slot-1')).toBe('second');
    expect(storage.keys()).toEqual(['slot-1', 'slot-2']);
    expect(storage.remove('slot-1')).toBe(true);
    expect(storage.remove('slot-1')).toBe(false);
    expect(storage.has('slot-1')).toBe(false);
    expect(storage.keys()).toEqual(['slot-2']);
    const loaded = loadSave(storage.get('slot-2') ?? '', context);
    expect(loaded).toEqual(makeState());
  });

  test('非法 key / value 校验', () => {
    const storage = new MemorySaveStorage();
    expectInvalid(() => storage.get(''), 'slotKey');
    expectInvalid(() => storage.set('k'.repeat(129), 'x'), 'slotKey');
    expectInvalid(() => storage.set('slot', 123 as never), 'slotValue');
  });
});
