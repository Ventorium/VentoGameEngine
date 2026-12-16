/**
 * 技能目录校验。
 */

import type { SkillCatalog, SkillDef } from './types';
import {
  assertNoUnknownKeys,
  fail,
  isRecord,
  readId,
  readInteger,
  readString,
} from './validate';

const SKILL_KEYS = ['id', 'name', 'description', 'kind', 'target', 'mpCost', 'power', 'cooldown'] as const;

export function validateSkillCatalog(raw: unknown): SkillCatalog {
  if (!isRecord(raw)) {
    fail('skills', 'skill catalog must be an object', 'provide a catalog keyed by skill id');
  }
  const keys = Object.keys(raw).sort();
  const catalog: Record<string, SkillDef> = {};
  for (const key of keys) {
    const path = `skills.${key}`;
    readId(key, `skills.${key}`);
    const entry = raw[key];
    if (!isRecord(entry)) {
      fail(path, 'skill definition must be an object', 'provide a skill definition');
    }
    assertNoUnknownKeys(entry, SKILL_KEYS, path);
    const id = readId(entry['id'], `${path}.id`);
    if (id !== key) {
      fail(`${path}.id`, `skill id "${id}" must match catalog key "${key}"`, 'make the catalog key equal to skill.id');
    }
    const name = readString(entry['name'], `${path}.name`, { maxLength: 128 });
    const description =
      entry['description'] === undefined
        ? undefined
        : readString(entry['description'], `${path}.description`, { maxLength: 1024 });
    const kind = entry['kind'];
    if (kind !== 'damage' && kind !== 'heal') {
      fail(`${path}.kind`, `invalid skill kind "${String(kind)}"`, 'use "damage" or "heal"');
    }
    const target = entry['target'];
    if (target !== 'enemy' && target !== 'all-enemies' && target !== 'self') {
      fail(`${path}.target`, `invalid skill target "${String(target)}"`, 'use "enemy", "all-enemies" or "self"');
    }
    if (kind === 'heal' && target !== 'self') {
      fail(`${path}.target`, 'heal skills must target "self"', 'set target to "self" for heal skills');
    }
    if (kind === 'damage' && target === 'self') {
      fail(`${path}.target`, 'damage skills cannot target "self"', 'set target to "enemy" or "all-enemies"');
    }
    const mpCost = readInteger(entry['mpCost'], `${path}.mpCost`, 0, 9999);
    const power = readInteger(entry['power'], `${path}.power`, kind === 'heal' ? 1 : 0, 9999);
    const cooldown =
      entry['cooldown'] === undefined ? undefined : readInteger(entry['cooldown'], `${path}.cooldown`, 0, 99);
    catalog[key] = {
      id,
      name,
      ...(description === undefined ? {} : { description }),
      kind,
      target,
      mpCost,
      power,
      ...(cooldown === undefined ? {} : { cooldown }),
    };
  }
  return catalog;
}
