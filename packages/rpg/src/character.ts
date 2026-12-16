/**
 * 角色定义、运行时状态与属性派生。
 *
 * 派生公式（全部为整数、确定性）：
 *   maxHp/maxMp/attack/defense/speed =
 *     baseStats + Σ(装备 bonuses) + Σ(状态 statusMods.bonuses)
 *   maxHp 下限 1，其余下限 0；hp/mp 始终钳制在 [0, max] 内。
 */

import { EngineError } from '@ventogame/core';

import type {
  CharacterDef,
  CharacterState,
  CharacterStats,
  EquipmentSlot,
  ItemCatalog,
  StatModifiers,
  StatusMod,
} from './types';
import { EQUIPMENT_SLOTS, itemStackLimit } from './types';
import {
  MAX_STAT,
  assertNoUnknownKeys,
  fail,
  isRecord,
  readCharacterStats,
  readEquipmentSlot,
  readId,
  readInteger,
  readKey,
  readStatModifiers,
  readString,
} from './validate';

const CHARACTER_KEYS = [
  'id',
  'name',
  'level',
  'stats',
  'growth',
  'skillIds',
  'startingEquipment',
  'exp',
  'gold',
] as const;

const CHARACTER_STATE_KEYS = [
  'id',
  'name',
  'level',
  'exp',
  'gold',
  'hp',
  'mp',
  'baseStats',
  'growth',
  'skillIds',
  'equipment',
  'statusMods',
] as const;

export function zeroStats(): CharacterStats {
  return { maxHp: 0, maxMp: 0, attack: 0, defense: 0, speed: 0 };
}

function readGrowth(value: unknown, path: string): CharacterStats {
  if (value === undefined) return zeroStats();
  const partial = readStatModifiers(value, path);
  return {
    maxHp: partial.maxHp ?? 0,
    maxMp: partial.maxMp ?? 0,
    attack: partial.attack ?? 0,
    defense: partial.defense ?? 0,
    speed: partial.speed ?? 0,
  };
}

function readStartingEquipment(
  value: unknown,
  path: string,
  items: ItemCatalog,
): Partial<Record<EquipmentSlot, string>> {
  if (value === undefined) return {};
  if (!isRecord(value)) {
    fail(path, 'must be an object mapping equipment slots to item ids', 'provide { weapon?, armor?, accessory? }');
  }
  const allowed = [...EQUIPMENT_SLOTS];
  assertNoUnknownKeys(value, allowed, path);
  const out: Partial<Record<EquipmentSlot, string>> = {};
  for (const slot of EQUIPMENT_SLOTS) {
    const raw = value[slot];
    if (raw === undefined) continue;
    const itemId = readId(raw, `${path}.${slot}`);
    const item = items[itemId];
    if (item === undefined) {
      fail(`${path}.${slot}`, `unknown item "${itemId}"`, 'reference an item defined in the item catalog');
    }
    if (item.kind !== 'equipment' || item.slot !== slot) {
      fail(
        `${path}.${slot}`,
        `item "${itemId}" cannot be equipped in slot "${slot}"`,
        `use an equipment item whose slot is "${slot}"`,
      );
    }
    out[slot] = itemId;
  }
  return out;
}

function validateStatusMod(raw: unknown, path: string): StatusMod {
  if (!isRecord(raw)) {
    fail(path, 'status modifier must be an object', 'provide { id, label?, bonuses }');
  }
  assertNoUnknownKeys(raw, ['id', 'label', 'bonuses'], path);
  const id = readId(raw['id'], `${path}.id`);
  const label = raw['label'] === undefined ? undefined : readString(raw['label'], `${path}.label`);
  const bonuses = readStatModifiers(raw['bonuses'], `${path}.bonuses`, {
    allowNegative: true,
    allowEmpty: false,
  });
  return label === undefined ? { id, bonuses } : { id, label, bonuses };
}

export function validateStatusMods(raw: unknown, path: string): StatusMod[] {
  if (!Array.isArray(raw)) {
    fail(path, 'must be an array of status modifiers', 'provide statusMods array');
  }
  const out: StatusMod[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < raw.length; i += 1) {
    const mod = validateStatusMod(raw[i], `${path}[${i}]`);
    if (seen.has(mod.id)) {
      fail(`${path}[${i}].id`, `duplicate status modifier id "${mod.id}"`, 'use unique status modifier ids');
    }
    seen.add(mod.id);
    out.push(mod);
  }
  return out;
}

function sumModifiers(target: CharacterStats, modifiers: StatModifiers): CharacterStats {
  return {
    maxHp: target.maxHp + (modifiers.maxHp ?? 0),
    maxMp: target.maxMp + (modifiers.maxMp ?? 0),
    attack: target.attack + (modifiers.attack ?? 0),
    defense: target.defense + (modifiers.defense ?? 0),
    speed: target.speed + (modifiers.speed ?? 0),
  };
}

/** 从定义创建 1 个新角色：hp/mp 初始为派生上限。 */
export function createCharacter(def: unknown, items: ItemCatalog): CharacterState {
  if (!isRecord(def)) {
    fail('character', 'must be an object', 'provide a character definition');
  }
  assertNoUnknownKeys(def, CHARACTER_KEYS, 'character');
  const id = readId(def['id'], 'character.id');
  const name = readString(def['name'], 'character.name', { maxLength: 128 });
  const level = def['level'] === undefined ? 1 : readInteger(def['level'], 'character.level', 1, 999);
  const baseStats = readCharacterStats(def['stats'], 'character.stats');
  const growth = readGrowth(def['growth'], 'character.growth');
  const skillIds =
    def['skillIds'] === undefined
      ? []
      : (() => {
          const raw = def['skillIds'];
          if (!Array.isArray(raw)) {
            fail('character.skillIds', 'must be an array of skill ids', 'provide skillIds array');
          }
          return raw.map((entry, index) => readId(entry, `character.skillIds[${index}]`));
        })();
  if (new Set(skillIds).size !== skillIds.length) {
    fail('character.skillIds', 'skillIds must be unique', 'remove duplicate skill ids');
  }
  const equipment = readStartingEquipment(def['startingEquipment'], 'character.startingEquipment', items);
  const exp = def['exp'] === undefined ? 0 : readInteger(def['exp'], 'character.exp', 0, MAX_STAT);
  const gold = def['gold'] === undefined ? 0 : readInteger(def['gold'], 'character.gold', 0, MAX_STAT);

  const draft: CharacterState = {
    id,
    name,
    level,
    exp,
    gold,
    hp: baseStats.maxHp,
    mp: baseStats.maxMp,
    baseStats,
    growth,
    skillIds,
    equipment,
    statusMods: [],
  };
  const stats = deriveCharacterStats(draft, items);
  return { ...draft, hp: stats.maxHp, mp: stats.maxMp };
}

/** 计算角色最终属性（基础 + 等级成长已含在 baseStats + 装备 + 状态）。 */
export function deriveCharacterStats(character: CharacterState, items: ItemCatalog): CharacterStats {
  let stats: CharacterStats = { ...character.baseStats };
  for (const slot of EQUIPMENT_SLOTS) {
    const itemId = character.equipment[slot];
    if (itemId === undefined) continue;
    const item = items[itemId];
    if (item === undefined) {
      throw new EngineError('NOT_FOUND', `equipped item "${itemId}" not found in item catalog`, {
        details: { path: `character.equipment.${slot}`, itemId, slot },
        hint: 'equip an item that exists in the item catalog',
      });
    }
    if (item.kind !== 'equipment' || item.slot !== slot) {
      throw new EngineError('INVALID_STATE', `item "${itemId}" is not valid for slot "${slot}"`, {
        details: { path: `character.equipment.${slot}`, itemId, slot },
        hint: 'fix the equipment state so each slot holds a matching equipment item',
      });
    }
    stats = sumModifiers(stats, item.bonuses ?? {});
  }
  for (const mod of character.statusMods) {
    stats = sumModifiers(stats, mod.bonuses);
  }
  return {
    maxHp: Math.max(1, stats.maxHp),
    maxMp: Math.max(0, stats.maxMp),
    attack: Math.max(0, stats.attack),
    defense: Math.max(0, stats.defense),
    speed: Math.max(0, stats.speed),
  };
}

/** 将 hp/mp 钳制到当前派生的上下限（不修改入参）。 */
export function clampCharacterVitals(character: CharacterState, items: ItemCatalog): CharacterState {
  const stats = deriveCharacterStats(character, items);
  const hp = Math.min(Math.max(0, character.hp), stats.maxHp);
  const mp = Math.min(Math.max(0, character.mp), stats.maxMp);
  if (hp === character.hp && mp === character.mp) return { ...character };
  return { ...character, hp, mp };
}

/** 升到下一级所需经验：level * 100。 */
export function expToNextLevel(level: number): number {
  if (!Number.isInteger(level) || level < 1) {
    fail('level', 'level must be a positive integer', 'provide a level >= 1');
  }
  return level * 100;
}

export function grantExperience(
  character: CharacterState,
  amount: number,
  items: ItemCatalog,
): { readonly character: CharacterState; readonly levelUps: readonly number[] } {
  const gained = readInteger(amount, 'exp.amount', 0, MAX_STAT);
  if (gained === 0) return { character: { ...character }, levelUps: [] };

  let level = character.level;
  let exp = character.exp + gained;
  let baseStats: CharacterStats = { ...character.baseStats };
  const levelUps: number[] = [];
  while (exp >= expToNextLevel(level) && level < 999) {
    exp -= expToNextLevel(level);
    level += 1;
    baseStats = {
      maxHp: baseStats.maxHp + character.growth.maxHp,
      maxMp: baseStats.maxMp + character.growth.maxMp,
      attack: baseStats.attack + character.growth.attack,
      defense: baseStats.defense + character.growth.defense,
      speed: baseStats.speed + character.growth.speed,
    };
    // 防止基础属性超过校验上限。
    baseStats = {
      maxHp: Math.min(baseStats.maxHp, MAX_STAT),
      maxMp: Math.min(baseStats.maxMp, MAX_STAT),
      attack: Math.min(baseStats.attack, MAX_STAT),
      defense: Math.min(baseStats.defense, MAX_STAT),
      speed: Math.min(baseStats.speed, MAX_STAT),
    };
    levelUps.push(level);
  }
  const leveled: CharacterState = {
    ...character,
    level,
    exp,
    baseStats,
  };
  if (levelUps.length > 0) {
    const stats = deriveCharacterStats(leveled, items);
    return {
      character: { ...leveled, hp: stats.maxHp, mp: stats.maxMp },
      levelUps,
    };
  }
  return { character: leveled, levelUps };
}

export function changeGold(character: CharacterState, delta: number): CharacterState {
  if (typeof delta !== 'number' || !Number.isInteger(delta)) {
    fail('gold.delta', 'must be an integer', 'provide an integer gold delta');
  }
  const next = character.gold + delta;
  if (next < 0) {
    throw new EngineError('INVALID_STATE', `not enough gold: have ${character.gold}, need ${-delta}`, {
      details: { path: 'character.gold', have: character.gold, delta },
      hint: 'earn more gold before spending',
    });
  }
  if (next > MAX_STAT) {
    fail('character.gold', `gold would exceed ${MAX_STAT}`, 'reduce the gold amount');
  }
  return { ...character, gold: next };
}

export function addStatusMod(
  character: CharacterState,
  mod: StatusMod,
  items: ItemCatalog,
): CharacterState {
  const validated = validateStatusMod(mod, 'statusMod');
  if (character.statusMods.some((entry) => entry.id === validated.id)) {
    throw new EngineError('INVALID_STATE', `status modifier "${validated.id}" is already active`, {
      details: { path: 'character.statusMods', id: validated.id },
      hint: 'remove the existing status modifier first',
    });
  }
  return clampCharacterVitals(
    { ...character, statusMods: [...character.statusMods, validated] },
    items,
  );
}

export function removeStatusMod(
  character: CharacterState,
  modId: string,
  items: ItemCatalog,
): CharacterState {
  const id = readId(modId, 'statusMod.id');
  if (!character.statusMods.some((entry) => entry.id === id)) {
    throw new EngineError('NOT_FOUND', `status modifier "${id}" is not active`, {
      details: { path: 'character.statusMods', id },
      hint: 'check active status modifiers before removing',
    });
  }
  return clampCharacterVitals(
    { ...character, statusMods: character.statusMods.filter((entry) => entry.id !== id) },
    items,
  );
}

function validateEquipmentState(
  raw: unknown,
  path: string,
  items: ItemCatalog | undefined,
): Partial<Record<EquipmentSlot, string>> {
  if (!isRecord(raw)) {
    fail(path, 'must be an object mapping equipment slots to item ids', 'provide an equipment object');
  }
  assertNoUnknownKeys(raw, [...EQUIPMENT_SLOTS], path);
  const out: Partial<Record<EquipmentSlot, string>> = {};
  for (const slot of EQUIPMENT_SLOTS) {
    const value = raw[slot];
    if (value === undefined) continue;
    const itemId = readId(value, `${path}.${slot}`);
    if (items !== undefined) {
      const item = items[itemId];
      if (item === undefined) {
        fail(`${path}.${slot}`, `unknown equipped item "${itemId}"`, 'reference an item in the item catalog');
      }
      if (item.kind !== 'equipment' || item.slot !== slot) {
        fail(
          `${path}.${slot}`,
          `item "${itemId}" cannot be equipped in slot "${slot}"`,
          `equip an item whose slot is "${slot}"`,
        );
      }
    }
    out[slot] = itemId;
  }
  return out;
}

/** 严格校验运行时角色状态（用于读档/外部状态恢复）。 */
export function validateCharacterState(
  raw: unknown,
  options: { readonly items?: ItemCatalog; readonly skillIds?: readonly string[]; readonly path?: string } = {},
): CharacterState {
  const path = options.path ?? 'character';
  if (!isRecord(raw)) {
    fail(path, 'character state must be an object', 'provide a serialized character state');
  }
  assertNoUnknownKeys(raw, CHARACTER_STATE_KEYS, path);
  const id = readId(raw['id'], `${path}.id`);
  const name = readString(raw['name'], `${path}.name`, { maxLength: 128 });
  const level = readInteger(raw['level'], `${path}.level`, 1, 999);
  const exp = readInteger(raw['exp'], `${path}.exp`, 0, MAX_STAT);
  const gold = readInteger(raw['gold'], `${path}.gold`, 0, MAX_STAT);
  const hp = readInteger(raw['hp'], `${path}.hp`, 0, MAX_STAT);
  const mp = readInteger(raw['mp'], `${path}.mp`, 0, MAX_STAT);
  const baseStats = readCharacterStats(raw['baseStats'], `${path}.baseStats`);
  const growth = readGrowth(raw['growth'], `${path}.growth`);

  if (!Array.isArray(raw['skillIds'])) {
    fail(`${path}.skillIds`, 'must be an array of skill ids', 'provide skillIds array');
  }
  const skillIds = raw['skillIds'].map((entry, index) => readId(entry, `${path}.skillIds[${index}]`));
  if (new Set(skillIds).size !== skillIds.length) {
    fail(`${path}.skillIds`, 'skillIds must be unique', 'remove duplicate skill ids');
  }
  if (options.skillIds !== undefined) {
    const known = new Set(options.skillIds);
    for (let i = 0; i < skillIds.length; i += 1) {
      if (!known.has(skillIds[i] as string)) {
        fail(`${path}.skillIds[${i}]`, `unknown skill "${String(skillIds[i])}"`, 'reference a skill in the skill catalog');
      }
    }
  }

  const equipment = validateEquipmentState(raw['equipment'], `${path}.equipment`, options.items);
  const statusMods = validateStatusMods(raw['statusMods'], `${path}.statusMods`);
  const state: CharacterState = {
    id,
    name,
    level,
    exp,
    gold,
    hp,
    mp,
    baseStats,
    growth,
    skillIds,
    equipment,
    statusMods,
  };
  if (options.items !== undefined) {
    const derived = deriveCharacterStats(state, options.items);
    if (hp > derived.maxHp) {
      fail(`${path}.hp`, `hp ${hp} exceeds maxHp ${derived.maxHp}`, 'clamp hp to the derived maxHp');
    }
    if (mp > derived.maxMp) {
      fail(`${path}.mp`, `mp ${mp} exceeds maxMp ${derived.maxMp}`, 'clamp mp to the derived maxMp');
    }
  }
  return state;
}

export function validateCharacterDef(raw: unknown, items: ItemCatalog): CharacterState {
  return createCharacter(raw as CharacterDef, items);
}

/** 仅供测试/调试：判断角色是否可装备某物品（不抛错）。 */
export function canEquipItem(itemId: string, items: ItemCatalog): boolean {
  const item = items[itemId];
  return item !== undefined && item.kind === 'equipment' && item.slot !== undefined && itemStackLimit(item) === 1;
}

export function slotLabel(slot: string): EquipmentSlot {
  return readEquipmentSlot(slot, 'slot');
}

export function readCharacterId(value: unknown): string {
  return readId(value, 'character.id');
}

export { readKey };
