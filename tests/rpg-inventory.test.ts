import { describe, expect, test } from 'bun:test';

import { EngineError, isEngineError } from '../packages/core/src/index';
import {
  addItem,
  countItem,
  createCharacter,
  createInventory,
  equipItem,
  hasItem,
  isInventoryFull,
  removeItem,
  unequipItem,
  useItem,
  validateInventoryState,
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

const catalog: ItemCatalog = validateItemCatalog({
  potion: { id: 'potion', name: '金疮药', kind: 'consumable', stackLimit: 5, effect: { hp: 20 } },
  tonic: { id: 'tonic', name: '回气丹', kind: 'consumable', effect: { mp: 10 } },
  both: { id: 'both', name: '大还丹', kind: 'consumable', effect: { hp: 15, mp: 10 } },
  sword: { id: 'sword', name: '铁剑', kind: 'equipment', slot: 'weapon', bonuses: { attack: 5 } },
  armor: { id: 'armor', name: '布甲', kind: 'equipment', slot: 'armor', bonuses: { defense: 2, maxHp: 5 } },
  ring: { id: 'ring', name: '玉戒', kind: 'equipment', slot: 'accessory', bonuses: { speed: 2 } },
  token: { id: 'token', name: '腰牌', kind: 'quest' },
});

const heroStats = { maxHp: 50, maxMp: 20, attack: 10, defense: 4, speed: 8 };

function hero(equipment?: Record<string, string>): CharacterState {
  return createCharacter(
    { id: 'hero', name: '少侠', stats: heroStats, ...(equipment === undefined ? {} : { startingEquipment: equipment }) },
    catalog,
  );
}

describe('物品目录校验', () => {
  test('合法物品、默认 stackLimit 与备注字段', () => {
    expect(catalog['potion']?.stackLimit).toBe(5);
    expect(catalog['tonic']?.stackLimit).toBeUndefined();
    expect(catalog['token']?.kind).toBe('quest');
    expect(catalog['potion']?.effect).toEqual({ hp: 20 });
    expect(catalog['both']?.effect).toEqual({ hp: 15, mp: 10 });
  });

  test('非法物品定义错误矩阵', () => {
    expectInvalid(() => validateItemCatalog(null), 'items');
    expectInvalid(
      () => validateItemCatalog({ x: { id: 'y', name: 'x', kind: 'quest' } }),
      'items.x.id',
    );
    expectInvalid(
      () => validateItemCatalog({ x: { id: 'x', name: 'x', kind: 'bad' } }),
      'items.x.kind',
    );
    expectInvalid(
      () => validateItemCatalog({ x: { id: 'x', name: 'x', kind: 'consumable' } }),
      'items.x.effect',
    );
    expectInvalid(
      () =>
        validateItemCatalog({
          x: { id: 'x', name: 'x', kind: 'consumable', effect: { hp: 0 } },
        }),
      'items.x.effect.hp',
    );
    expectInvalid(
      () =>
        validateItemCatalog({
          x: { id: 'x', name: 'x', kind: 'consumable', effect: { hp: 5 }, slot: 'weapon' },
        }),
      'items.x',
    );
    expectInvalid(
      () => validateItemCatalog({ x: { id: 'x', name: 'x', kind: 'equipment' } }),
      'items.x.slot',
    );
    expectInvalid(
      () =>
        validateItemCatalog({
          x: { id: 'x', name: 'x', kind: 'equipment', slot: 'hands' },
        }),
      'items.x.slot',
    );
    expectInvalid(
      () =>
        validateItemCatalog({
          x: { id: 'x', name: 'x', kind: 'equipment', slot: 'weapon', stackLimit: 2 },
        }),
      'items.x.stackLimit',
    );
    expectInvalid(
      () =>
        validateItemCatalog({
          x: { id: 'x', name: 'x', kind: 'equipment', slot: 'weapon', effect: { hp: 1 } },
        }),
      'items.x.effect',
    );
    expectInvalid(
      () =>
        validateItemCatalog({
          x: { id: 'x', name: 'x', kind: 'quest', bonuses: { attack: 1 } },
        }),
      'items.x',
    );
    expectInvalid(
      () => validateItemCatalog({ x: { id: 'x', name: '', kind: 'quest' } }),
      'items.x.name',
    );
    expectInvalid(
      () => validateItemCatalog({ x: { id: 'x', name: 'x', kind: 'quest', extra: 1 } }),
      'items.x.extra',
    );
  });
});

describe('背包增删与堆叠', () => {
  test('createInventory 容量校验', () => {
    expect(createInventory(3)).toEqual({ capacity: 3, slots: [] });
    expectInvalid(() => createInventory(0), 'inventory.capacity');
    expectInvalid(() => createInventory(1000), 'inventory.capacity');
    expectInvalid(() => createInventory(1.5), 'inventory.capacity');
  });

  test('addItem 堆叠填充与溢出新格，确定性且不修改入参', () => {
    const inv = createInventory(3);
    const a = addItem(inv, catalog, 'potion', 3);
    expect(a.slots).toEqual([{ itemId: 'potion', quantity: 3 }]);
    expect(inv.slots).toEqual([]);
    const b = addItem(a, catalog, 'potion', 4);
    expect(b.slots).toEqual([
      { itemId: 'potion', quantity: 5 },
      { itemId: 'potion', quantity: 2 },
    ]);
    const c = addItem(b, catalog, 'sword', 1);
    expect(c.slots).toHaveLength(3);
    const d = addItem(c, catalog, 'potion', 3);
    expect(d.slots).toEqual([
      { itemId: 'potion', quantity: 5 },
      { itemId: 'potion', quantity: 5 },
      { itemId: 'sword', quantity: 1 },
    ]);
  });

  test('addItem 背包满抛 INVALID_STATE 且不部分修改', () => {
    const inv = addItem(addItem(createInventory(2), catalog, 'sword', 1), catalog, 'armor', 1);
    expectCode(() => addItem(inv, catalog, 'ring', 1), 'INVALID_STATE');
    expect(inv.slots).toEqual([
      { itemId: 'sword', quantity: 1 },
      { itemId: 'armor', quantity: 1 },
    ]);
    const stackable = addItem(addItem(createInventory(2), catalog, 'potion', 5), catalog, 'potion', 5);
    expectCode(() => addItem(stackable, catalog, 'potion', 1), 'INVALID_STATE');
    expect(stackable.slots).toEqual([
      { itemId: 'potion', quantity: 5 },
      { itemId: 'potion', quantity: 5 },
    ]);
    // 仍可填充未满堆叠即使背包格已满
    const partial = addItem(addItem(createInventory(2), catalog, 'potion', 3), catalog, 'sword', 1);
    expect(addItem(partial, catalog, 'potion', 2).slots[0]?.quantity).toBe(5);
  });

  test('addItem 未知物品 / 非法数量', () => {
    const inv = createInventory(2);
    expectCode(() => addItem(inv, catalog, 'missing', 1), 'NOT_FOUND');
    expectInvalid(() => addItem(inv, catalog, 'potion', 0), 'quantity');
    expectInvalid(() => addItem(inv, catalog, 'potion', 1.5), 'quantity');
    expectInvalid(() => addItem(inv, catalog, 'potion', 10_000), 'quantity');
    expectInvalid(() => addItem(inv, catalog, 'Bad Id' as string, 1), 'itemId');
  });

  test('removeItem 从末尾扣除、空堆叠移除、不足拒绝不修改', () => {
    const inv = addItem(addItem(createInventory(3), catalog, 'potion', 7), catalog, 'sword', 1);
    expect(inv.slots).toEqual([
      { itemId: 'potion', quantity: 5 },
      { itemId: 'potion', quantity: 2 },
      { itemId: 'sword', quantity: 1 },
    ]);
    const r1 = removeItem(inv, catalog, 'potion', 3);
    expect(r1.slots).toEqual([
      { itemId: 'potion', quantity: 4 },
      { itemId: 'sword', quantity: 1 },
    ]);
    const r2 = removeItem(r1, catalog, 'potion', 4);
    expect(r2.slots).toEqual([{ itemId: 'sword', quantity: 1 }]);
    expectCode(() => removeItem(r2, catalog, 'potion', 1), 'INVALID_STATE');
    expect(r2.slots).toEqual([{ itemId: 'sword', quantity: 1 }]);
    expectCode(() => removeItem(r2, catalog, 'missing', 1), 'NOT_FOUND');
    expectInvalid(() => removeItem(r2, catalog, 'sword', 0), 'quantity');
  });

  test('countItem / hasItem / isInventoryFull', () => {
    const inv = addItem(addItem(createInventory(2), catalog, 'potion', 2), catalog, 'sword', 1);
    expect(countItem(inv, 'potion')).toBe(2);
    expect(hasItem(inv, 'potion', 2)).toBe(true);
    expect(hasItem(inv, 'potion', 3)).toBe(false);
    expect(countItem(inv, 'missing')).toBe(0);
    expect(isInventoryFull(inv, catalog, 'ring')).toBe(true);
    expect(isInventoryFull(inv, catalog, 'potion')).toBe(false);
    expect(isInventoryFull(inv, catalog, 'missing')).toBe(false);
  });
});

describe('使用消耗品', () => {
  test('恢复 hp/mp 并钳制上限，消耗 1 个物品', () => {
    const c = { ...hero(), hp: 30, mp: 15 };
    const inv = addItem(addItem(createInventory(3), catalog, 'both', 2), catalog, 'potion', 1);
    const result = useItem(c, inv, catalog, 'both');
    expect(result.hpRestored).toBe(15);
    expect(result.mpRestored).toBe(5);
    expect(result.character.hp).toBe(45);
    expect(result.character.mp).toBe(20);
    expect(countItem(result.inventory, 'both')).toBe(1);
    expect(c.hp).toBe(30);
    expect(countItem(inv, 'both')).toBe(2);
  });

  test('无效使用：非消耗品 / 不在背包 / 无效果 / 溢出无变化', () => {
    const c = hero();
    const inv = addItem(addItem(createInventory(3), catalog, 'sword', 1), catalog, 'potion', 1);
    expectCode(() => useItem(c, inv, catalog, 'sword'), 'INVALID_ARGUMENT');
    expectCode(() => useItem(c, inv, catalog, 'tonic'), 'INVALID_STATE');
    expectCode(() => useItem({ ...c, hp: 50 }, inv, catalog, 'potion'), 'INVALID_STATE');
    expectCode(() => useItem(c, inv, catalog, 'missing'), 'NOT_FOUND');
    expect(c.hp).toBe(50);
    expect(countItem(inv, 'potion')).toBe(1);
  });
});

describe('装备与卸下', () => {
  test('装备提升属性，不修改入参；物品从背包移除', () => {
    const c = hero();
    let inv = createInventory(4);
    inv = addItem(inv, catalog, 'sword', 1);
    inv = addItem(inv, catalog, 'ring', 1);
    const equipped = equipItem(c, inv, catalog, 'sword');
    expect(equipped.slot).toBe('weapon');
    expect(equipped.previousItemId).toBeNull();
    expect(equipped.character.equipment).toEqual({ weapon: 'sword' });
    expect(equipped.inventory.slots).toEqual([{ itemId: 'ring', quantity: 1 }]);
    expect(c.equipment).toEqual({});
    expect(countItem(inv, 'sword')).toBe(1);
    expectCode(() => equipItem(equipped.character, addItem(equipped.inventory, catalog, 'sword', 1), catalog, 'sword'), 'INVALID_STATE');
  });

  test('交换同槽位装备：旧装备回到背包', () => {
    const c = hero({ weapon: 'sword' });
    const inv = addItem(createInventory(3), catalog, 'ring', 1);
    const dagger = validateItemCatalog({
      dagger: { id: 'dagger', name: '匕首', kind: 'equipment', slot: 'weapon', bonuses: { attack: 8 } },
    });
    const mergedCatalog = { ...catalog, ...dagger };
    const invWithDagger = addItem(inv, mergedCatalog, 'dagger', 1);
    const result = equipItem(c, invWithDagger, mergedCatalog, 'dagger');
    expect(result.previousItemId).toBe('sword');
    expect(result.character.equipment.weapon).toBe('dagger');
    expect(result.inventory.slots).toContainEqual({ itemId: 'sword', quantity: 1 });
    expect(result.inventory.slots).not.toContainEqual({ itemId: 'dagger', quantity: 1 });
  });

  test('equip 错误：未知 / 非装备 / 不在背包 / 槽位非法不部分修改', () => {
    const c = hero();
    const inv = addItem(createInventory(2), catalog, 'potion', 1);
    expectCode(() => equipItem(c, inv, catalog, 'missing'), 'NOT_FOUND');
    expectCode(() => equipItem(c, inv, catalog, 'potion'), 'INVALID_ARGUMENT');
    expectCode(() => equipItem(c, inv, catalog, 'sword'), 'INVALID_STATE');
    expect(c.equipment).toEqual({});
    expect(inv.slots).toEqual([{ itemId: 'potion', quantity: 1 }]);
  });

  test('装备导致 maxHp 增加不自动加血，卸下导致上限下降会钳制', () => {
    const c = { ...hero(), hp: 48 };
    let inv = addItem(createInventory(2), catalog, 'armor', 1);
    const equipped = equipItem(c, inv, catalog, 'armor');
    expect(equipped.character.hp).toBe(48);
    const damaged = { ...equipped.character, hp: 55 };
    const unequipped = unequipItem(damaged, equipped.inventory, catalog, 'armor');
    expect(unequipped.character.hp).toBe(50);
    expect(unequipped.character.equipment).toEqual({});
    expect(unequipped.inventory.slots).toContainEqual({ itemId: 'armor', quantity: 1 });
    inv = unequipped.inventory;
    expect(countItem(inv, 'armor')).toBe(1);
  });

  test('unequip 错误：空槽位 / 背包满 / 非法槽位', () => {
    const c = hero({ weapon: 'sword' });
    expectCode(() => unequipItem(c, createInventory(2), catalog, 'armor'), 'INVALID_STATE');
    expectInvalid(() => unequipItem(c, createInventory(2), catalog, 'hands' as never), 'slot');
    const full = addItem(addItem(createInventory(2), catalog, 'potion', 1), catalog, 'token', 1);
    expectCode(() => unequipItem(c, full, catalog, 'weapon'), 'INVALID_STATE');
    expect(c.equipment).toEqual({ weapon: 'sword' });
    expect(full.slots).toHaveLength(2);
  });
});

describe('validateInventoryState', () => {
  test('合法状态、容量与规范堆叠校验', () => {
    const inv = addItem(addItem(createInventory(3), catalog, 'potion', 7), catalog, 'sword', 1);
    const validated = validateInventoryState(inv, { items: catalog });
    expect(validated).toEqual(inv);
    expect(validated).not.toBe(inv);
    expectInvalid(() => validateInventoryState(null), 'inventory');
    expectInvalid(() => validateInventoryState({ capacity: 1, slots: [], extra: 1 }), 'inventory.extra');
    expectInvalid(() => validateInventoryState({ capacity: 0, slots: [] }), 'inventory.capacity');
    expectInvalid(
      () => validateInventoryState({ capacity: 2, slots: [{ itemId: 'a', quantity: 1 }, { itemId: 'b', quantity: 1 }, { itemId: 'c', quantity: 1 }] }),
      'inventory.slots',
    );
    expectInvalid(
      () => validateInventoryState({ capacity: 2, slots: [{ itemId: 'potion', quantity: 6 }] }, { items: catalog }),
      'inventory.slots[0].quantity',
    );
    expectInvalid(
      () => validateInventoryState({ capacity: 2, slots: [{ itemId: 'missing', quantity: 1 }] }, { items: catalog }),
      'inventory.slots[0].itemId',
    );
    expectInvalid(
      () =>
        validateInventoryState(
          { capacity: 3, slots: [{ itemId: 'potion', quantity: 2 }, { itemId: 'potion', quantity: 3 }] },
          { items: catalog },
        ),
      'inventory.slots',
    );
  });

  test('装备可多格同 id；重复装备堆叠默认 1 合法', () => {
    const inv = { capacity: 2, slots: [{ itemId: 'sword', quantity: 1 }, { itemId: 'sword', quantity: 1 }] };
    expect(validateInventoryState(inv, { items: catalog }).slots).toHaveLength(2);
    expect(validateInventoryState({ capacity: 1, slots: [{ itemId: 'x', quantity: 3 }] }).slots).toHaveLength(1);
  });
});
