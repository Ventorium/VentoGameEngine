/**
 * 版本化存档（RPG_SAVE_VERSION = 1）。
 *
 * - 只保存战斗外/对话外的稳定状态（探索位置、角色、背包、任务、对话变量、世界标志、RNG 状态）。
 * - `createSave` 先严格校验再输出键序稳定的 JSON（无时间戳、无随机、无真实时间）。
 * - `loadSave` 严格校验未知版本/缺字段/类型错/引用非法/数值越界，失败抛 `INVALID_ARGUMENT`，
 *   不产生部分应用。
 * - 可选内存存储接口 `SaveStorage` / `MemorySaveStorage`，不触碰文件系统或浏览器存储。
 */

import { EngineError } from '@ventogame/core';

import type {
  CharacterState,
  GridPoint,
  InventoryState,
  ItemCatalog,
  QuestCatalog,
  QuestLogState,
} from './types';
import { validateCharacterState } from './character';
import { validateDialogueVariables } from './dialogue';
import type { DialogueVariables } from './dialogue';
import { validateInventoryState } from './inventory';
import { validateQuestLogState } from './quest';
import {
  assertNoUnknownKeys,
  fail,
  isRecord,
  readBoolean,
  readGridPoint,
  readId,
  readInteger,
  readKey,
} from './validate';

export const RPG_SAVE_VERSION = 1 as const;

const UINT32_MAX = 0xffff_ffff;

const SAVE_STATE_KEYS = [
  'player',
  'inventory',
  'mapId',
  'position',
  'quests',
  'dialogue',
  'worldFlags',
  'rngState',
] as const;

const SAVE_DATA_KEYS = ['version', ...SAVE_STATE_KEYS] as const;

export interface RpgSaveState {
  readonly player: CharacterState;
  readonly inventory: InventoryState;
  readonly mapId: string;
  readonly position: GridPoint;
  readonly quests: QuestLogState;
  readonly dialogue: DialogueVariables;
  readonly worldFlags: Readonly<Record<string, boolean>>;
  readonly rngState: number;
}

export interface RpgSaveData extends RpgSaveState {
  readonly version: typeof RPG_SAVE_VERSION;
}

export interface SaveMapInfo {
  readonly width: number;
  readonly height: number;
  isWalkable(x: number, y: number): boolean;
}

export interface SaveValidationContext {
  readonly items?: ItemCatalog;
  readonly skillIds?: readonly string[];
  readonly quests?: QuestCatalog;
  readonly maps?: Readonly<Record<string, SaveMapInfo>>;
}

function encodeStable(value: unknown, stack: Set<object>): string {
  if (value === null) return 'null';
  const kind = typeof value;
  if (kind === 'boolean') return value === true ? 'true' : 'false';
  if (kind === 'number') {
    if (!Number.isFinite(value as number)) {
      throw new EngineError('INVALID_ARGUMENT', 'cannot serialize non-finite number', {
        details: { path: 'save' },
        hint: 'replace NaN/Infinity with finite numbers before serializing',
      });
    }
    return JSON.stringify(value);
  }
  if (kind === 'string') return JSON.stringify(value);
  if (kind !== 'object') {
    throw new EngineError('INVALID_ARGUMENT', `cannot serialize value of type "${kind}"`, {
      details: { path: 'save' },
      hint: 'save data must contain only JSON primitives, arrays and plain objects',
    });
  }
  const objectValue = value as object;
  if (stack.has(objectValue)) {
    throw new EngineError('INVALID_ARGUMENT', 'cannot serialize cyclic object', {
      details: { path: 'save' },
      hint: 'remove cyclic references before saving',
    });
  }
  stack.add(objectValue);
  try {
    if (Array.isArray(value)) {
      const parts: string[] = [];
      for (let i = 0; i < value.length; i += 1) {
        if (value[i] === undefined) {
          throw new EngineError('INVALID_ARGUMENT', `array has undefined entry at index ${i}`, {
            details: { path: `save[${i}]` },
            hint: 'remove undefined array entries before saving',
          });
        }
        parts.push(encodeStable(value[i], stack));
      }
      return `[${parts.join(',')}]`;
    }
    if (!isRecord(value)) {
      throw new EngineError('INVALID_ARGUMENT', 'cannot serialize non-plain object', {
        details: { path: 'save' },
        hint: 'save data must contain only JSON primitives, arrays and plain objects',
      });
    }
    const keys = Object.keys(value).sort();
    const parts: string[] = [];
    for (const key of keys) {
      const entry = value[key];
      if (entry === undefined) {
        throw new EngineError('INVALID_ARGUMENT', `object field "${key}" is undefined`, {
          details: { path: `save.${key}` },
          hint: 'omit optional fields instead of setting them to undefined',
        });
      }
      parts.push(`${JSON.stringify(key)}:${encodeStable(entry, stack)}`);
    }
    return `{${parts.join(',')}}`;
  } finally {
    stack.delete(objectValue);
  }
}

/** 确定性序列化：对象键按字典序排序，数组顺序保留，拒绝非 JSON 值/循环引用。 */
export function stableStringify(value: unknown): string {
  return encodeStable(value, new Set<object>());
}

function validateWorldFlags(raw: unknown, path: string): Record<string, boolean> {
  if (!isRecord(raw)) {
    fail(path, 'world flags must be an object', 'provide a boolean flag map');
  }
  const flags: Record<string, boolean> = {};
  const keys = Object.keys(raw).sort();
  for (const key of keys) {
    readKey(key, `${path}.${key}`);
    flags[key] = readBoolean(raw[key], `${path}.${key}`);
  }
  return flags;
}

function validateSaveFields(record: Record<string, unknown>, context: SaveValidationContext, path: string): RpgSaveState {
  const player = validateCharacterState(record['player'], {
    ...(context.items === undefined ? {} : { items: context.items }),
    ...(context.skillIds === undefined ? {} : { skillIds: context.skillIds }),
    path: `${path}.player`,
  });
  const inventory = validateInventoryState(record['inventory'], {
    ...(context.items === undefined ? {} : { items: context.items }),
    path: `${path}.inventory`,
  });
  const mapId = readId(record['mapId'], `${path}.mapId`);
  const position = readGridPoint(record['position'], `${path}.position`);
  if (context.maps !== undefined) {
    const map = context.maps[mapId];
    if (map === undefined) {
      fail(`${path}.mapId`, `unknown map "${mapId}"`, 'load into a game definition containing this map');
    }
    if (position.x >= map.width || position.y >= map.height) {
      fail(
        `${path}.position`,
        `position (${position.x}, ${position.y}) is outside map ${mapId} (${map.width}x${map.height})`,
        'fix the saved position to be inside map bounds',
      );
    }
    if (!map.isWalkable(position.x, position.y)) {
      fail(
        `${path}.position`,
        `position (${position.x}, ${position.y}) is not walkable`,
        'save a position on a walkable tile',
      );
    }
  }
  const quests = validateQuestLogState(record['quests'], {
    ...(context.quests === undefined ? {} : { catalog: context.quests }),
    path: `${path}.quests`,
  });
  const dialogue = validateDialogueVariables(record['dialogue'], `${path}.dialogue`);
  const worldFlags = validateWorldFlags(record['worldFlags'], `${path}.worldFlags`);
  const rngState = readInteger(record['rngState'], `${path}.rngState`, 0, UINT32_MAX);
  return {
    player,
    inventory,
    mapId,
    position,
    quests,
    dialogue,
    worldFlags,
    rngState,
  };
}

export function validateSaveState(raw: unknown, context: SaveValidationContext = {}): RpgSaveState {
  if (!isRecord(raw)) {
    fail('save', 'save state must be an object', 'provide an RpgSaveState');
  }
  assertNoUnknownKeys(raw, SAVE_STATE_KEYS, 'save');
  return validateSaveFields(raw, context, 'save');
}

/** 校验并稳定序列化为版本 1 存档 JSON 字符串。 */
export function createSave(state: RpgSaveState, context: SaveValidationContext = {}): string {
  const validated = validateSaveState(state, context);
  const data: RpgSaveData = {
    version: RPG_SAVE_VERSION,
    ...validated,
  };
  return stableStringify(data);
}

/** 严格解析并校验存档 JSON；任何错误抛 EngineError('INVALID_ARGUMENT') 且不修改外部状态。 */
export function loadSave(json: string, context: SaveValidationContext = {}): RpgSaveState {
  if (typeof json !== 'string') {
    fail('save', 'save input must be a JSON string', 'pass the string produced by createSave');
  }
  if (json.length === 0) {
    fail('save', 'save JSON is empty', 'pass a non-empty JSON string produced by createSave');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(json) as unknown;
  } catch (error) {
    throw new EngineError('INVALID_ARGUMENT', 'save JSON is corrupted or truncated', {
      details: { path: 'save' },
      hint: 'restore the save from a complete string produced by createSave',
      cause: error,
    });
  }
  if (!isRecord(parsed)) {
    fail('save', 'save JSON must be an object', 'pass a save object with a version field');
  }
  assertNoUnknownKeys(parsed, SAVE_DATA_KEYS, 'save');
  const version = parsed['version'];
  if (version === undefined) {
    fail('save.version', 'missing save version', 'include "version": 1');
  }
  if (version !== RPG_SAVE_VERSION) {
    fail(
      'save.version',
      `unsupported save version ${String(version)}`,
      `supported save version: ${RPG_SAVE_VERSION}`,
      { value: version, supported: [RPG_SAVE_VERSION] },
    );
  }
  const stateRecord: Record<string, unknown> = {
    player: parsed['player'],
    inventory: parsed['inventory'],
    mapId: parsed['mapId'],
    position: parsed['position'],
    quests: parsed['quests'],
    dialogue: parsed['dialogue'],
    worldFlags: parsed['worldFlags'],
    rngState: parsed['rngState'],
  };
  return validateSaveFields(stateRecord, context, 'save');
}

/** 仅内存的存档存储接口（不触碰外部持久化存储）。 */
export interface SaveStorage {
  get(key: string): string | null;
  set(key: string, value: string): void;
  remove(key: string): boolean;
  has(key: string): boolean;
  keys(): string[];
}

export class MemorySaveStorage implements SaveStorage {
  private readonly entries = new Map<string, string>();

  get(key: string): string | null {
    const validatedKey = readKey(key, 'slotKey');
    return this.entries.get(validatedKey) ?? null;
  }

  set(key: string, value: string): void {
    const validatedKey = readKey(key, 'slotKey');
    if (typeof value !== 'string') {
      fail('slotValue', 'save slot value must be a string', 'pass the JSON string produced by createSave');
    }
    this.entries.set(validatedKey, value);
  }

  remove(key: string): boolean {
    const validatedKey = readKey(key, 'slotKey');
    return this.entries.delete(validatedKey);
  }

  has(key: string): boolean {
    const validatedKey = readKey(key, 'slotKey');
    return this.entries.has(validatedKey);
  }

  keys(): string[] {
    return [...this.entries.keys()].sort();
  }
}

export function cloneSaveState(state: RpgSaveState): RpgSaveState {
  return JSON.parse(JSON.stringify(state)) as RpgSaveState;
}
