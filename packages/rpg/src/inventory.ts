/**
 * 物品目录校验、背包与装备操作。
 *
 * 所有写操作均为纯函数：先校验、在副本上执行，成功后返回新状态；任何错误都不修改入参。
 */

import { EngineError } from '@ventogame/core';

import type {
  CharacterState,
  EquipmentSlot,
  InventorySlot,
  InventoryState,
  ItemCatalog,
  ItemDef,
  ItemEffect,
  StatModifiers,
} from './types';
import { EQUIPMENT_SLOTS, itemStackLimit } from './types';
import {
  clampCharacterVitals,
  deriveCharacterStats,
} from './character';
import {
  MAX_ITEMS_QUANTITY,
  MAX_STAT,
  assertNoUnknownKeys,
  fail,
  isRecord,
  readBoolean,
  readEquipmentSlot,
  readId,
  readInteger,
  readStatModifiers,
  readString,
} from './validate';

const ITEM_KEYS = [
  'id',
  'name',
  'description',
  'kind',
  'stackLimit',
  'effect',
  'slot',
  'bonuses',
  'value',
] as const;

const ITEM_KINDS = ['consumable', 'equipment', 'quest'] as const;

function validateItemEffect(raw: unknown, path: string): ItemEffect {
  if (!isRecord(raw)) {
    fail(path, 'effect must be an object', 'provide { hp?, mp? } positive integers');
  }
  assertNoUnknownKeys(raw, ['hp', 'mp'], path);
  const hp = raw['hp'] === undefined ? undefined : readInteger(raw['hp'], `${path}.hp`, 1, MAX_STAT);
  const mp = raw['mp'] === undefined ? undefined : readInteger(raw['mp'], `${path}.mp`, 1, MAX_STAT);
  if (hp === undefined && mp === undefined) {
    fail(path, 'effect must define hp or mp', 'provide at least one of hp/mp');
  }
  return hp !== undefined && mp !== undefined ? { hp, mp } : hp !== undefined ? { hp } : { mp: mp as number };
}

function validateItemDef(raw: unknown, key: string, path: string): ItemDef {
  if (!isRecord(raw)) {
    fail(path, 'item definition must be an object', 'provide an item definition object');
  }
  assertNoUnknownKeys(raw, ITEM_KEYS, path);
  const id = readId(raw['id'], `${path}.id`);
  if (id !== key) {
    fail(`${path}.id`, `item id "${id}" must match catalog key "${key}"`, 'make the catalog key equal to item.id');
  }
  const name = readString(raw['name'], `${path}.name`, { maxLength: 128 });
  const description =
    raw['description'] === undefined ? undefined : readString(raw['description'], `${path}.description`);
  const kindRaw = raw['kind'];
  if (typeof kindRaw !== 'string' || !(ITEM_KINDS as readonly string[]).includes(kindRaw)) {
    fail(`${path}.kind`, `invalid item kind "${String(kindRaw)}"`, `allowed kinds: ${ITEM_KINDS.join(', ')}`, {
      allowed: [...ITEM_KINDS],
    });
  }
  const kind = kindRaw as ItemDef['kind'];

  let stackLimit: number | undefined;
  if (raw['stackLimit'] !== undefined) {
    stackLimit = readInteger(raw['stackLimit'], `${path}.stackLimit`, 1, MAX_ITEMS_QUANTITY);
    if (kind === 'equipment' && stackLimit !== 1) {
      fail(`${path}.stackLimit`, 'equipment stackLimit must be 1', 'remove stackLimit or set it to 1 for equipment');
    }
  }

  let effect: ItemEffect | undefined;
  let slot: EquipmentSlot | undefined;
  let bonuses: StatModifiers | undefined;
  if (raw['effect'] !== undefined) effect = validateItemEffect(raw['effect'], `${path}.effect`);
  if (raw['slot'] !== undefined) slot = readEquipmentSlot(raw['slot'], `${path}.slot`);
  if (raw['bonuses'] !== undefined) {
    bonuses = readStatModifiers(raw['bonuses'], `${path}.bonuses`, {
      allowNegative: true,
      allowEmpty: false,
    });
  }

  if (kind === 'consumable') {
    if (effect === undefined) {
      fail(`${path}.effect`, 'consumable requires an effect', 'define effect { hp?, mp? } for consumables');
    }
    if (slot !== undefined || bonuses !== undefined) {
      fail(path, 'consumable cannot define slot or bonuses', 'remove slot/bonuses from consumables');
    }
  } else if (kind === 'equipment') {
    if (slot === undefined) {
      fail(`${path}.slot`, 'equipment requires a slot', `define slot as one of: ${EQUIPMENT_SLOTS.join(', ')}`);
    }
    if (effect !== undefined) {
      fail(`${path}.effect`, 'equipment cannot define a consumable effect', 'remove effect from equipment');
    }
  } else {
    if (effect !== undefined || slot !== undefined || bonuses !== undefined) {
      fail(path, 'quest item cannot define effect, slot or bonuses', 'remove effect/slot/bonuses from quest items');
    }
  }

  if (raw['value'] !== undefined) {
    readInteger(raw['value'], `${path}.value`, 0, MAX_STAT);
  }

  const def: ItemDef = { id, name, ...(description === undefined ? {} : { description }), kind };
  return {
    ...def,
    ...(stackLimit === undefined ? {} : { stackLimit }),
    ...(effect === undefined ? {} : { effect }),
    ...(slot === undefined ? {} : { slot }),
    ...(bonuses === undefined ? {} : { bonuses }),
    ...(raw['value'] === undefined ? {} : { value: raw['value'] as number }),
  };
}

export function validateItemCatalog(raw: unknown): ItemCatalog {
  if (!isRecord(raw)) {
    fail('items', 'item catalog must be an object', 'provide a catalog keyed by item id');
  }
  const keys = Object.keys(raw).sort();
  const catalog: Record<string, ItemDef> = {};
  for (const key of keys) {
    readId(key, `items.${key}`);
    catalog[key] = validateItemDef(raw[key], key, `items.${key}`);
  }
  return catalog;
}

export function createInventory(capacity: number): InventoryState {
  const validated = readInteger(capacity, 'inventory.capacity', 1, 999);
  return { capacity: validated, slots: [] };
}

/** 严格校验背包状态（用于读档/外部状态恢复）。 */
export function validateInventoryState(
  raw: unknown,
  options: { readonly items?: ItemCatalog; readonly path?: string } = {},
): InventoryState {
  const path = options.path ?? 'inventory';
  if (!isRecord(raw)) {
    fail(path, 'inventory state must be an object', 'provide { capacity, slots }');
  }
  assertNoUnknownKeys(raw, ['capacity', 'slots'], path);
  const capacity = readInteger(raw['capacity'], `${path}.capacity`, 1, 999);
  if (!Array.isArray(raw['slots'])) {
    fail(`${path}.slots`, 'must be an array', 'provide an array of inventory slots');
  }
  if (raw['slots'].length > capacity) {
    fail(
      `${path}.slots`,
      `slot count ${raw['slots'].length} exceeds capacity ${capacity}`,
      'remove extra slots or raise capacity',
    );
  }
  const slots: InventorySlot[] = [];
  const seenStacks = new Map<string, number[]>();
  for (let i = 0; i < raw['slots'].length; i += 1) {
    const entryPath = `${path}.slots[${i}]`;
    const entry = raw['slots'][i];
    if (!isRecord(entry)) {
      fail(entryPath, 'slot must be an object', 'provide { itemId, quantity }');
    }
    assertNoUnknownKeys(entry, ['itemId', 'quantity'], entryPath);
    const itemId = readId(entry['itemId'], `${entryPath}.itemId`);
    const quantity = readInteger(entry['quantity'], `${entryPath}.quantity`, 1, MAX_ITEMS_QUANTITY);
    if (options.items !== undefined) {
      const def = options.items[itemId];
      if (def === undefined) {
        fail(`${entryPath}.itemId`, `unknown item "${itemId}"`, 'reference an item in the item catalog');
      }
      const limit = itemStackLimit(def);
      if (quantity > limit) {
        fail(
          `${entryPath}.quantity`,
          `quantity ${quantity} exceeds stackLimit ${limit} for "${itemId}"`,
          'split the stack or lower the quantity',
        );
      }
      if (limit > 1) {
        const list = seenStacks.get(itemId) ?? [];
        list.push(quantity);
        seenStacks.set(itemId, list);
      }
    }
    slots.push({ itemId, quantity });
  }
  if (options.items !== undefined) {
    for (const [itemId, quantities] of seenStacks) {
      for (let i = 0; i < quantities.length - 1; i += 1) {
        const limit = itemStackLimit(options.items[itemId] as ItemDef);
        if (quantities[i] !== limit) {
          fail(
            `${path}.slots`,
            `non-final stack of "${itemId}" has ${quantities[i] ?? 0}/${limit}`,
            'canonical inventory merges stacks so only the last stack of an item may be partial',
          );
        }
      }
    }
  }
  return { capacity, slots };
}

function cloneSlots(inventory: InventoryState): InventorySlot[] {
  return inventory.slots.map((slot) => ({ itemId: slot.itemId, quantity: slot.quantity }));
}

function requireItem(items: ItemCatalog, itemId: string): ItemDef {
  readId(itemId, 'itemId');
  const def = items[itemId];
  if (def === undefined) {
    throw new EngineError('NOT_FOUND', `item "${itemId}" not found`, {
      details: { path: 'itemId', itemId },
      hint: 'use an item id from the item catalog',
    });
  }
  return def;
}

export function countItem(inventory: InventoryState, itemId: string): number {
  let total = 0;
  for (const slot of inventory.slots) {
    if (slot.itemId === itemId) total += slot.quantity;
  }
  return total;
}

export function hasItem(inventory: InventoryState, itemId: string, quantity = 1): boolean {
  return countItem(inventory, itemId) >= quantity;
}

export function addItem(
  inventory: InventoryState,
  items: ItemCatalog,
  itemId: string,
  quantity: number,
): InventoryState {
  const def = requireItem(items, itemId);
  const amount = readInteger(quantity, 'quantity', 1, MAX_ITEMS_QUANTITY);
  const limit = itemStackLimit(def);
  const slots = cloneSlots(inventory);
  let remaining = amount;

  for (const slot of slots) {
    if (remaining === 0) break;
    if (slot.itemId !== itemId) continue;
    const space = limit - slot.quantity;
    if (space <= 0) continue;
    const added = Math.min(space, remaining);
    slot.quantity += added;
    remaining -= added;
  }

  if (remaining > 0) {
    const free = inventory.capacity - slots.length;
    const needed = Math.ceil(remaining / limit);
    if (needed > free) {
      throw new EngineError('INVALID_STATE', `inventory full: need ${needed} slot(s), have ${free} free`, {
        details: { path: 'inventory', capacity: inventory.capacity, used: slots.length, needed },
        hint: 'free inventory slots or increase capacity before adding items',
      });
    }
    while (remaining > 0) {
      const added = Math.min(limit, remaining);
      slots.push({ itemId, quantity: added });
      remaining -= added;
    }
  }
  return { capacity: inventory.capacity, slots };
}

export function removeItem(
  inventory: InventoryState,
  items: ItemCatalog,
  itemId: string,
  quantity: number,
): InventoryState {
  requireItem(items, itemId);
  const amount = readInteger(quantity, 'quantity', 1, MAX_ITEMS_QUANTITY);
  const available = countItem(inventory, itemId);
  if (available < amount) {
    throw new EngineError('INVALID_STATE', `not enough "${itemId}": have ${available}, need ${amount}`, {
      details: { path: 'inventory', itemId, available, requested: amount },
      hint: 'check item quantity before removing',
    });
  }
  const slots = cloneSlots(inventory);
  let remaining = amount;
  for (let i = slots.length - 1; i >= 0 && remaining > 0; i -= 1) {
    const slot = slots[i];
    if (slot === undefined || slot.itemId !== itemId) continue;
    const removed = Math.min(slot.quantity, remaining);
    slot.quantity -= removed;
    remaining -= removed;
    if (slot.quantity === 0) slots.splice(i, 1);
  }
  return { capacity: inventory.capacity, slots };
}

export function useItem(
  character: CharacterState,
  inventory: InventoryState,
  items: ItemCatalog,
  itemId: string,
): {
  readonly character: CharacterState;
  readonly inventory: InventoryState;
  readonly hpRestored: number;
  readonly mpRestored: number;
} {
  const def = requireItem(items, itemId);
  if (def.kind !== 'consumable' || def.effect === undefined) {
    throw new EngineError('INVALID_ARGUMENT', `item "${itemId}" is not consumable`, {
      details: { path: 'itemId', itemId, kind: def.kind },
      hint: 'only consumable items with an effect can be used',
    });
  }
  if (countItem(inventory, itemId) < 1) {
    throw new EngineError('INVALID_STATE', `item "${itemId}" is not in inventory`, {
      details: { path: 'inventory', itemId },
      hint: 'add the item to inventory before using it',
    });
  }
  const stats = deriveCharacterStats(character, items);
  const nextHp = Math.min(stats.maxHp, character.hp + (def.effect.hp ?? 0));
  const nextMp = Math.min(stats.maxMp, character.mp + (def.effect.mp ?? 0));
  const hpRestored = nextHp - character.hp;
  const mpRestored = nextMp - character.mp;
  if (hpRestored === 0 && mpRestored === 0) {
    throw new EngineError('INVALID_STATE', `using "${itemId}" would have no effect`, {
      details: { path: 'character', hp: character.hp, mp: character.mp, maxHp: stats.maxHp, maxMp: stats.maxMp },
      hint: 'restore hp/mp to a non-full value before using this item',
    });
  }
  const nextInventory = removeItem(inventory, items, itemId, 1);
  const nextCharacter = clampCharacterVitals(
    { ...character, hp: nextHp, mp: nextMp },
    items,
  );
  return { character: nextCharacter, inventory: nextInventory, hpRestored, mpRestored };
}

export function equipItem(
  character: CharacterState,
  inventory: InventoryState,
  items: ItemCatalog,
  itemId: string,
): {
  readonly character: CharacterState;
  readonly inventory: InventoryState;
  readonly slot: EquipmentSlot;
  readonly previousItemId: string | null;
} {
  const def = requireItem(items, itemId);
  if (def.kind !== 'equipment' || def.slot === undefined) {
    throw new EngineError('INVALID_ARGUMENT', `item "${itemId}" is not equipment`, {
      details: { path: 'itemId', itemId, kind: def.kind },
      hint: 'equipItem requires an equipment item with a slot',
    });
  }
  const slot = def.slot;
  const currentlyEquipped = character.equipment[slot];
  if (currentlyEquipped === itemId) {
    throw new EngineError('INVALID_STATE', `item "${itemId}" is already equipped in slot "${slot}"`, {
      details: { path: `character.equipment.${slot}`, itemId, slot },
      hint: 'unequip it first or equip a different item',
    });
  }
  if (countItem(inventory, itemId) < 1) {
    throw new EngineError('INVALID_STATE', `item "${itemId}" is not in inventory`, {
      details: { path: 'inventory', itemId },
      hint: 'add the item to inventory before equipping it',
    });
  }
  let nextInventory = removeItem(inventory, items, itemId, 1);
  if (currentlyEquipped !== undefined) {
    nextInventory = addItem(nextInventory, items, currentlyEquipped, 1);
  }
  const nextEquipment: Partial<Record<EquipmentSlot, string>> = { ...character.equipment, [slot]: itemId };
  const nextCharacter = clampCharacterVitals(
    { ...character, equipment: nextEquipment },
    items,
  );
  return {
    character: nextCharacter,
    inventory: nextInventory,
    slot,
    previousItemId: currentlyEquipped ?? null,
  };
}

export function unequipItem(
  character: CharacterState,
  inventory: InventoryState,
  items: ItemCatalog,
  slot: EquipmentSlot,
): {
  readonly character: CharacterState;
  readonly inventory: InventoryState;
  readonly itemId: string;
} {
  const validatedSlot = readEquipmentSlot(slot, 'slot');
  const itemId = character.equipment[validatedSlot];
  if (itemId === undefined) {
    throw new EngineError('INVALID_STATE', `no item equipped in slot "${validatedSlot}"`, {
      details: { path: `character.equipment.${validatedSlot}`, slot: validatedSlot },
      hint: 'equip an item in this slot before unequipping',
    });
  }
  const nextInventory = addItem(inventory, items, itemId, 1);
  const nextEquipment: Partial<Record<EquipmentSlot, string>> = { ...character.equipment };
  delete nextEquipment[validatedSlot];
  const nextCharacter = clampCharacterVitals(
    { ...character, equipment: nextEquipment },
    items,
  );
  return { character: nextCharacter, inventory: nextInventory, itemId };
}

/** 仅测试/调试辅助：检查背包是否满。 */
export function isInventoryFull(inventory: InventoryState, items: ItemCatalog, itemId: string): boolean {
  const def = items[itemId];
  if (def === undefined) return false;
  const limit = itemStackLimit(def);
  const hasSpace = inventory.slots.some((slot) => slot.itemId === itemId && slot.quantity < limit);
  return !hasSpace && inventory.slots.length >= inventory.capacity;
}

export function validateStackableFlag(value: unknown):
  | { readonly ok: true; readonly value: boolean }
  | { readonly ok: false } {
  try {
    return { ok: true, value: readBoolean(value, 'value') };
  } catch {
    return { ok: false };
  }
}
