import { describe, expect, test } from 'bun:test';

import { EngineError, isEngineError } from '../packages/core/src/index';
import {
  addStatusMod,
  changeGold,
  createCharacter,
  deriveCharacterStats,
  expToNextLevel,
  grantExperience,
  removeStatusMod,
  validateCharacterState,
  validateItemCatalog,
} from '../packages/rpg/src/index';
import type { CharacterState, ItemCatalog } from '../packages/rpg/src/index';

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

const items: ItemCatalog = validateItemCatalog({
  sword: {
    id: 'sword',
    name: '铁剑',
    kind: 'equipment',
    slot: 'weapon',
    bonuses: { attack: 5 },
  },
  armor: {
    id: 'armor',
    name: '布甲',
    kind: 'equipment',
    slot: 'armor',
    bonuses: { defense: 2, maxHp: 5 },
  },
  charm: {
    id: 'charm',
    name: '护符',
    kind: 'equipment',
    slot: 'accessory',
    bonuses: { speed: 2, maxMp: 5 },
  },
});

function baseDef(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'hero',
    name: '少侠',
    stats: { maxHp: 50, maxMp: 20, attack: 10, defense: 4, speed: 8 },
    ...overrides,
  };
}

describe('角色创建与定义校验', () => {
  test('创建角色：默认 1 级、hp/mp 为派生上限、成长与字段归一化', () => {
    const hero = createCharacter(baseDef(), items);
    expect(hero).toEqual({
      id: 'hero',
      name: '少侠',
      level: 1,
      exp: 0,
      gold: 0,
      hp: 50,
      mp: 20,
      baseStats: { maxHp: 50, maxMp: 20, attack: 10, defense: 4, speed: 8 },
      growth: { maxHp: 0, maxMp: 0, attack: 0, defense: 0, speed: 0 },
      skillIds: [],
      equipment: {},
      statusMods: [],
    });
  });

  test('创建角色：起始装备影响派生并初始化满 hp/mp', () => {
    const hero = createCharacter(
      baseDef({
        level: 3,
        exp: 15,
        gold: 40,
        growth: { maxHp: 10, attack: 2 },
        skillIds: ['slash'],
        startingEquipment: { weapon: 'sword', armor: 'armor', accessory: 'charm' },
      }),
      items,
    );
    expect(hero.level).toBe(3);
    expect(hero.exp).toBe(15);
    expect(hero.gold).toBe(40);
    expect(hero.growth).toEqual({ maxHp: 10, maxMp: 0, attack: 2, defense: 0, speed: 0 });
    expect(hero.equipment).toEqual({ weapon: 'sword', armor: 'armor', accessory: 'charm' });
    expect(deriveCharacterStats(hero, items)).toEqual({
      maxHp: 55,
      maxMp: 25,
      attack: 15,
      defense: 6,
      speed: 10,
    });
    expect(hero.hp).toBe(55);
    expect(hero.mp).toBe(25);
  });

  test('非法角色定义全部 INVALID_ARGUMENT 且带 path 与 hint', () => {
    expectInvalid(() => createCharacter(null, items), 'character');
    expectInvalid(() => createCharacter(baseDef({ id: 'Bad Id' }), items), 'character.id');
    expectInvalid(() => createCharacter(baseDef({ name: '' }), items), 'character.name');
    expectInvalid(() => createCharacter(baseDef({ level: 0 }), items), 'character.level');
    expectInvalid(() => createCharacter(baseDef({ level: 1.5 }), items), 'character.level');
    expectInvalid(() => createCharacter(baseDef({ stats: { maxHp: 0, maxMp: 0, attack: 0, defense: 0, speed: 0 } }), items), 'character.stats.maxHp');
    expectInvalid(() => createCharacter(baseDef({ stats: { maxHp: 10, maxMp: 0, attack: -1, defense: 0, speed: 0 } }), items), 'character.stats.attack');
    expectInvalid(() => createCharacter(baseDef({ stats: { maxHp: 10, maxMp: 0, attack: 1, defense: 0, speed: 0, extra: 1 } }), items), 'character.stats.extra');
    expectInvalid(() => createCharacter(baseDef({ growth: { luck: 1 } }), items), 'character.growth.luck');
    expectInvalid(() => createCharacter(baseDef({ growth: { attack: -1 } }), items), 'character.growth.attack');
    expectInvalid(() => createCharacter(baseDef({ skillIds: ['a', 'a'] }), items), 'character.skillIds');
    expectInvalid(() => createCharacter(baseDef({ skillIds: ['Bad'] }), items), 'character.skillIds[0]');
    expectInvalid(() => createCharacter(baseDef({ startingEquipment: { weapon: 'armor' } }), items), 'character.startingEquipment.weapon');
    expectInvalid(() => createCharacter(baseDef({ startingEquipment: { weapon: 'missing' } }), items), 'character.startingEquipment.weapon');
    expectInvalid(() => createCharacter(baseDef({ startingEquipment: { hands: 'sword' } }), items), 'character.startingEquipment.hands');
    expectInvalid(() => createCharacter(baseDef({ exp: -1 }), items), 'character.exp');
    expectInvalid(() => createCharacter(baseDef({ gold: 1.2 }), items), 'character.gold');
    expectInvalid(() => createCharacter(baseDef({ extra: 1 }), items), 'character.extra');
  });

  test('deriveCharacterStats：装备缺失或槽位不匹配抛错', () => {
    const hero = createCharacter(baseDef(), items);
    expectCode(
      () => deriveCharacterStats({ ...hero, equipment: { weapon: 'missing' } }, items),
      'NOT_FOUND',
    );
    expectCode(
      () => deriveCharacterStats({ ...hero, equipment: { weapon: 'armor' } }, items),
      'INVALID_STATE',
    );
  });
});

describe('属性派生与状态加成', () => {
  test('基础 + 装备 + 状态、下限钳制', () => {
    const hero = createCharacter(baseDef({ startingEquipment: { weapon: 'sword' } }), items);
    const withMod = addStatusMod(
      hero,
      { id: 'weak', bonuses: { attack: -3, defense: -10, maxHp: -100 } },
      items,
    );
    const stats = deriveCharacterStats(withMod, items);
    expect(stats.attack).toBe(12);
    expect(stats.defense).toBe(0);
    expect(stats.maxHp).toBe(1);
    expect(withMod.hp).toBe(1);
    expect(withMod.mp).toBe(20);
  });

  test('addStatusMod 重复 id 拒绝且不修改；removeStatusMod 不存在拒绝', () => {
    const hero = createCharacter(baseDef(), items);
    const added = addStatusMod(hero, { id: 'rage', label: '狂暴', bonuses: { attack: 4 } }, items);
    expect(deriveCharacterStats(added, items).attack).toBe(14);
    expect(added).not.toBe(hero);
    expect(hero.statusMods).toEqual([]);
    expectCode(
      () => addStatusMod(added, { id: 'rage', bonuses: { attack: 1 } }, items),
      'INVALID_STATE',
    );
    expectCode(() => removeStatusMod(added, 'missing', items), 'NOT_FOUND');
    const removed = removeStatusMod(added, 'rage', items);
    expect(removed.statusMods).toEqual([]);
    expect(deriveCharacterStats(removed, items).attack).toBe(10);
  });

  test('状态降低 maxHp/maxMp 时钳制当前 hp/mp', () => {
    const hero = createCharacter(baseDef({ startingEquipment: { accessory: 'charm' } }), items);
    expect(hero.mp).toBe(25);
    const lowered = addStatusMod(hero, { id: 'drain', bonuses: { maxMp: -10 } }, items);
    expect(lowered.mp).toBe(15);
    expect(lowered.hp).toBe(50);
  });

  test('状态加成校验与非法 mod 路径', () => {
    const hero = createCharacter(baseDef(), items);
    expectInvalid(() => addStatusMod(hero, { id: 'Bad', bonuses: { attack: 1 } }, items), 'statusMod.id');
    expectInvalid(() => addStatusMod(hero, { id: 'empty', bonuses: {} }, items), 'statusMod.bonuses');
  });
});

describe('经验、升级与金币', () => {
  test('expToNextLevel 公式与非法等级', () => {
    expect(expToNextLevel(1)).toBe(100);
    expect(expToNextLevel(5)).toBe(500);
    expectInvalid(() => expToNextLevel(0), 'level');
    expectInvalid(() => expToNextLevel(1.5), 'level');
  });

  test('grantExperience：未升级 / 单次升级 / 连续升级 / 0 经验不变', () => {
    const hero = createCharacter(
      baseDef({ growth: { maxHp: 10, maxMp: 4, attack: 2, defense: 1, speed: 1 } }),
      items,
    );
    const zero = grantExperience(hero, 0, items);
    expect(zero.character).toEqual(hero);
    expect(zero.levelUps).toEqual([]);

    const partial = grantExperience(hero, 50, items);
    expect(partial.character.level).toBe(1);
    expect(partial.character.exp).toBe(50);
    expect(partial.character.hp).toBe(50);
    expect(partial.levelUps).toEqual([]);

    const up = grantExperience(partial.character, 50, items);
    expect(up.character.level).toBe(2);
    expect(up.character.exp).toBe(0);
    expect(up.character.baseStats).toEqual({ maxHp: 60, maxMp: 24, attack: 12, defense: 5, speed: 9 });
    expect(up.character.hp).toBe(60);
    expect(up.character.mp).toBe(24);
    expect(up.levelUps).toEqual([2]);

    const multi = grantExperience({ ...hero, exp: 0 }, 350, items);
    expect(multi.character.level).toBe(3);
    expect(multi.character.exp).toBe(350 - 100 - 200);
    expect(multi.levelUps).toEqual([2, 3]);
    expectInvalid(() => grantExperience(hero, -5, items), 'exp.amount');
  });

  test('升级后带装备再次满血满蓝', () => {
    const hero = createCharacter(
      baseDef({ growth: { maxHp: 10, maxMp: 4 }, startingEquipment: { armor: 'armor' } }),
      items,
    );
    expect(hero.hp).toBe(55);
    const up = grantExperience(hero, 100, items);
    expect(deriveCharacterStats(up.character, items).maxHp).toBe(65);
    expect(up.character.hp).toBe(65);
  });

  test('changeGold 增加 / 扣减 / 不足与非法输入', () => {
    const hero = createCharacter(baseDef({ gold: 30 }), items);
    expect(changeGold(hero, 15).gold).toBe(45);
    expect(changeGold(hero, -30).gold).toBe(0);
    expect(hero.gold).toBe(30);
    expectCode(() => changeGold(hero, -31), 'INVALID_STATE');
    expectInvalid(() => changeGold(hero, 1.5), 'gold.delta');
  });
});

describe('validateCharacterState 严格状态校验', () => {
  test('合法状态克隆；不修改输入', () => {
    const hero = createCharacter(baseDef({ startingEquipment: { weapon: 'sword' } }), items);
    const snapshot = JSON.parse(JSON.stringify(hero)) as CharacterState;
    const validated = validateCharacterState(hero, { items, skillIds: [] });
    expect(validated).toEqual(snapshot);
    expect(validated).not.toBe(hero);
  });

  test('结构 / 类型 / 范围错误', () => {
    const hero = createCharacter(baseDef(), items);
    expectInvalid(() => validateCharacterState(null), 'character');
    expectInvalid(() => validateCharacterState({ ...hero, extra: 1 }), 'character.extra');
    expectInvalid(() => validateCharacterState({ ...hero, level: 0 }), 'character.level');
    expectInvalid(() => validateCharacterState({ ...hero, hp: -1 }), 'character.hp');
    expectInvalid(() => validateCharacterState({ ...hero, exp: 1.5 }), 'character.exp');
    expectInvalid(() => validateCharacterState({ ...hero, skillIds: ['x', 'x'] }), 'character.skillIds');
    expectInvalid(() => validateCharacterState({ ...hero, equipment: { hands: 'sword' } }), 'character.equipment.hands');
    expectInvalid(() => validateCharacterState({ ...hero, armor: undefined }), 'character.armor');
    expectInvalid(() => validateCharacterState({ ...hero, statusMods: 'bad' }), 'character.statusMods');
  });

  test('引用非法与数值越界（带物品/技能目录上下文）', () => {
    const hero = createCharacter(baseDef({ startingEquipment: { weapon: 'sword' } }), items);
    expectInvalid(() => validateCharacterState({ ...hero, hp: 51 }, { items }), 'character.hp');
    expectInvalid(() => validateCharacterState({ ...hero, mp: 21 }, { items }), 'character.mp');
    expectInvalid(
      () => validateCharacterState({ ...hero, equipment: { weapon: 'missing' } }, { items }),
      'character.equipment.weapon',
    );
    expectInvalid(
      () => validateCharacterState({ ...hero, equipment: { weapon: 'armor' } }, { items }),
      'character.equipment.weapon',
    );
    expectInvalid(
      () => validateCharacterState({ ...hero, skillIds: ['unknown-skill'] }, { items, skillIds: ['slash'] }),
      'character.skillIds[0]',
    );
  });
});
