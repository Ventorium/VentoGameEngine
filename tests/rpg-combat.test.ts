import { describe, expect, test } from 'bun:test';

import { EngineError, isEngineError } from '../packages/core/src/index';
import {
  CombatEngine,
  nextRandom,
  restoreCombat,
  rollCrit,
  validateItemCatalog,
} from '../packages/rpg/src/index';
import type { CombatState, ItemCatalog, SkillCatalog } from '../packages/rpg/src/index';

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

const skills: SkillCatalog = {
  slash: { id: 'slash', name: '斩击', kind: 'damage', target: 'enemy', mpCost: 3, power: 4, cooldown: 1 },
  whirl: { id: 'whirl', name: '横扫', kind: 'damage', target: 'all-enemies', mpCost: 4, power: 2, cooldown: 2 },
  heal: { id: 'heal', name: '回气', kind: 'heal', target: 'self', mpCost: 2, power: 10, cooldown: 1 },
  cheap: { id: 'cheap', name: '轻击', kind: 'damage', target: 'enemy', mpCost: 1, power: 0, cooldown: 0 },
  blast: { id: 'blast', name: '重击', kind: 'damage', target: 'enemy', mpCost: 2, power: 5, cooldown: 2 },
};

const items: ItemCatalog = validateItemCatalog({
  potion: { id: 'potion', name: '金疮药', kind: 'consumable', stackLimit: 5, effect: { hp: 20 } },
  sword: { id: 'sword', name: '铁剑', kind: 'equipment', slot: 'weapon', bonuses: { attack: 5 } },
});

function partyHero(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'hero',
    name: '少侠',
    side: 'party',
    stats: { maxHp: 50, maxMp: 20, attack: 10, defense: 4, speed: 8 },
    skillIds: ['slash', 'whirl', 'heal', 'blast'],
    ...overrides,
  };
}

function enemyGoblin(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'goblin',
    name: '哥布林',
    side: 'enemy',
    stats: { maxHp: 40, maxMp: 10, attack: 8, defense: 2, speed: 5 },
    skillIds: ['slash'],
    ...overrides,
  };
}

function baseSetup(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'battle-1',
    party: [partyHero()],
    enemies: [enemyGoblin()],
    skills,
    items,
    inventory: { capacity: 5, slots: [{ itemId: 'potion', quantity: 2 }] },
    rewards: { exp: 30, gold: 15, items: [{ itemId: 'potion', quantity: 1 }] },
    ...overrides,
  };
}

function engine(overrides: Record<string, unknown> = {}): CombatEngine {
  return CombatEngine.create(baseSetup(overrides));
}

describe('确定性 RNG', () => {
  test('nextRandom 序列确定且状态推进', () => {
    const a = nextRandom(1);
    const b = nextRandom(1);
    expect(a).toEqual(b);
    expect(a.value).toBeGreaterThanOrEqual(0);
    expect(a.value).toBeLessThan(1);
    expect(a.state).not.toBe(1);
    const c = nextRandom(a.state);
    expect(c.state).not.toBe(a.state);
    expect(nextRandom(0xffff_ffff).state).toBe(0x6d2b79f4);
    expectInvalid(() => nextRandom(-1), 'rng.state');
    expectInvalid(() => nextRandom(1.5), 'rng.state');
    expectInvalid(() => nextRandom(0x1_0000_0000), 'rng.state');
  });

  test('rollCrit：0% 不消耗 RNG，100% 必暴击，同 seed 确定', () => {
    expect(rollCrit(42, 0)).toEqual({ state: 42, crit: false });
    const always = rollCrit(42, 100);
    expect(always.crit).toBe(true);
    expect(always.state).not.toBe(42);
    const first = rollCrit(42, 50);
    expect(rollCrit(42, 50)).toEqual(first);
    expectInvalid(() => rollCrit(42, 101), 'critRate');
  });
});

describe('CombatEngine 创建与校验', () => {
  test('初始状态：回合、行动顺序、日志、状态字段', () => {
    const e = engine();
    const s = e.getState();
    expect(s.id).toBe('battle-1');
    expect(s.status).toBe('active');
    expect(s.round).toBe(1);
    expect(s.order).toEqual(['hero', 'goblin']);
    expect(s.turnIndex).toBe(0);
    expect(s.currentActorId).toBe('hero');
    expect(s.rngState).toBe(1);
    expect(s.critRate).toBe(0);
    expect(s.allowFlee).toBe(true);
    expect(s.rewardsClaimed).toBe(false);
    expect(s.log.map((event) => event.type)).toEqual(['combat_start', 'round_start', 'turn_start']);
    expect(e.currentActorId).toBe('hero');
    expect(e.getCurrentActor()?.id).toBe('hero');
  });

  test('速度排序与 tie-break：speed 降序、id 升序', () => {
    const e = engine({
      party: [
        partyHero({ id: 'zeta', stats: { maxHp: 50, maxMp: 20, attack: 10, defense: 4, speed: 5 } }),
        partyHero({ id: 'alpha', stats: { maxHp: 50, maxMp: 20, attack: 10, defense: 4, speed: 5 } }),
      ],
      enemies: [enemyGoblin({ id: 'beta' })],
    });
    expect(e.getState().order).toEqual(['alpha', 'beta', 'zeta']);
    expect(e.currentActorId).toBe('alpha');
  });

  test('创建校验：结构 / id / 阵营 / 属性 / 技能 / 奖励 / RNG / 背包', () => {
    expectInvalid(() => CombatEngine.create(null), 'combatSetup');
    expectInvalid(() => CombatEngine.create(baseSetup({ extra: 1 })), 'combatSetup.extra');
    expectInvalid(() => CombatEngine.create(baseSetup({ id: 'Bad Id' })), 'combatSetup.id');
    expectInvalid(() => CombatEngine.create(baseSetup({ party: [] })), 'combatSetup.party');
    expectInvalid(() => CombatEngine.create(baseSetup({ enemies: [] })), 'combatSetup.enemies');
    expectInvalid(
      () => engine({ enemies: [enemyGoblin({ id: 'hero' })] }),
      'combatSetup.enemies[0].id',
    );
    expectInvalid(() => engine({ party: [partyHero({ side: 'enemy' })] }), 'combatSetup.party[0].side');
    expectInvalid(() => engine({ party: [partyHero({ extra: 1 })] }), 'combatSetup.party[0].extra');
    expectInvalid(
      () => engine({ party: [partyHero({ stats: { maxHp: 0, maxMp: 0, attack: 0, defense: 0, speed: 0 } })] }),
      'combatSetup.party[0].stats.maxHp',
    );
    expectInvalid(() => engine({ party: [partyHero({ hp: 0 })] }), 'combatSetup.party[0].hp');
    expectInvalid(() => engine({ party: [partyHero({ hp: 51 })] }), 'combatSetup.party[0].hp');
    expectInvalid(() => engine({ party: [partyHero({ skillIds: ['missing'] })] }), 'combatSetup.party[0].skillIds[0]');
    expectInvalid(() => engine({ party: [partyHero({ skillIds: ['slash', 'slash'] })] }), 'combatSetup.party[0].skillIds');
    expectInvalid(() => engine({ rewards: { exp: -1 } }), 'combatSetup.rewards.exp');
    expectInvalid(() => engine({ critRate: 101 }), 'combatSetup.critRate');
    expectInvalid(() => engine({ seed: -1 }), 'combatSetup.seed');
    expectInvalid(() => engine({ allowFlee: 'yes' }), 'combatSetup.allowFlee');
    expectInvalid(
      () => engine({ inventory: { capacity: 2, slots: [{ itemId: 'missing', quantity: 1 }] } }),
      'combatSetup.inventory.slots[0].itemId',
    );
    expectInvalid(() => engine({ skills: { bad: { id: 'bad', name: 'x', kind: 'nope', target: 'self', mpCost: 0, power: 1 } } }), 'skills.bad.kind');
  });
});

describe('普通攻击、回合与非法行动', () => {
  test('普通攻击伤害 = max(1, attack - defense) 并推进回合', () => {
    const e = engine();
    const outcome = e.performAction({ type: 'attack', actorId: 'hero', targetId: 'goblin' });
    expect(outcome.actionType).toBe('attack');
    expect(outcome.actorId).toBe('hero');
    expect(outcome.status).toBe('active');
    expect(outcome.currentActorId).toBe('goblin');
    const attack = outcome.events.find((event) => event.type === 'attack');
    expect(attack).toMatchObject({ actorId: 'hero', targetId: 'goblin', damage: 8, targetHp: 32, crit: false, defended: false });
    const s = e.getState();
    expect(s.combatants.find((c) => c.id === 'goblin')?.hp).toBe(32);
    expect(s.currentActorId).toBe('goblin');
    expect(s.log.map((event) => event.type).slice(-2)).toEqual(['attack', 'turn_start']);
  });

  test('最低伤害为 1', () => {
    const e = engine({
      party: [partyHero({ stats: { maxHp: 50, maxMp: 20, attack: 1, defense: 4, speed: 8 } })],
    });
    const outcome = e.performAction({ type: 'attack', targetId: 'goblin' });
    const attack = outcome.events.find((event) => event.type === 'attack');
    expect(attack?.type === 'attack' ? attack.damage : 0).toBe(1);
  });

  test('非当前回合、不存在目标、攻击友方、已结束战斗错误且不改变状态', () => {
    const e = engine({
      party: [partyHero({ id: 'hero' }), partyHero({ id: 'ally', stats: { maxHp: 30, maxMp: 10, attack: 5, defense: 2, speed: 7 }, skillIds: [] })],
      enemies: [enemyGoblin({ id: 'goblin' })],
    });
    const before = stable(e);
    const wrong = expectCode(() => e.performAction({ type: 'attack', actorId: 'ally', targetId: 'goblin' }), 'INVALID_STATE');
    expect(wrong.details?.['expected']).toBe('hero');
    expect(stable(e)).toBe(before);
    expectCode(() => e.performAction({ type: 'attack', actorId: 'goblin', targetId: 'hero' }), 'INVALID_STATE');
    expectCode(() => e.performAction({ type: 'attack', targetId: 'missing' }), 'NOT_FOUND');
    expectCode(() => e.performAction({ type: 'attack', targetId: 'ally' }), 'INVALID_ARGUMENT');
    expectInvalid(() => e.performAction(null), 'action');
    expectInvalid(() => e.performAction({ type: 'dance' }), 'action.type');
    expectInvalid(() => e.performAction({ type: 'attack', targetId: 'goblin', extra: 1 }), 'action.extra');
    expect(stable(e)).toBe(before);
  });

  test('目标已死亡拒绝且状态不变', () => {
    const e = engine({
      party: [
        partyHero({ id: 'hero', stats: { maxHp: 50, maxMp: 20, attack: 50, defense: 4, speed: 8 } }),
        partyHero({ id: 'ally', stats: { maxHp: 30, maxMp: 10, attack: 10, defense: 2, speed: 7 }, skillIds: [] }),
      ],
      enemies: [
        enemyGoblin({ id: 'weak', stats: { maxHp: 1, maxMp: 0, attack: 1, defense: 0, speed: 1 } }),
        enemyGoblin({ id: 'strong', stats: { maxHp: 30, maxMp: 0, attack: 1, defense: 0, speed: 1 } }),
      ],
    });
    const outcome = e.performAction({ type: 'attack', actorId: 'hero', targetId: 'weak' });
    expect(outcome.currentActorId).toBe('ally');
    const before = stable(e);
    expectCode(() => e.performAction({ type: 'attack', actorId: 'ally', targetId: 'weak' }), 'INVALID_STATE');
    expect(stable(e)).toBe(before);
  });

  test('AOE 击杀最后敌人触发胜利；战斗结束后拒绝行动', () => {
    const e = engine({
      enemies: [
        enemyGoblin({ id: 'a', stats: { maxHp: 5, maxMp: 0, attack: 1, defense: 0, speed: 1 } }),
        enemyGoblin({ id: 'b', stats: { maxHp: 5, maxMp: 0, attack: 1, defense: 0, speed: 1 } }),
      ],
    });
    const outcome = e.performAction({ type: 'skill', actorId: 'hero', skillId: 'whirl' });
    expect(outcome.status).toBe('victory');
    expect(outcome.currentActorId).toBeNull();
    expect(outcome.events.map((event) => event.type)).toContain('combat_end');
    expect(e.getState().turnIndex).toBe(-1);
    expectCode(() => e.performAction({ type: 'defend', actorId: 'hero' }), 'INVALID_STATE');
  });
});

describe('技能、冷却、MP 与治疗', () => {
  test('单体伤害技能、MP 消耗与冷却回合', () => {
    const e = engine();
    const outcome = e.performAction({ type: 'skill', actorId: 'hero', skillId: 'blast', targetId: 'goblin' });
    const skill = outcome.events.find((event) => event.type === 'skill');
    expect(skill).toMatchObject({
      type: 'skill',
      actorId: 'hero',
      skillId: 'blast',
      mpCost: 2,
      targets: [{ targetId: 'goblin', damage: 13, hp: 27, crit: false, defended: false }],
    });
    let s = e.getState();
    expect(s.combatants.find((c) => c.id === 'hero')?.mp).toBe(18);
    expect(s.combatants.find((c) => c.id === 'hero')?.cooldowns).toEqual({ blast: 2 });
    // 敌方回合
    e.performAction({ type: 'attack', actorId: 'goblin', targetId: 'hero' });
    s = e.getState();
    expect(s.currentActorId).toBe('hero');
    expect(s.combatants.find((c) => c.id === 'hero')?.cooldowns).toEqual({ blast: 1 });
    const before = stable(e);
    expectCode(() => e.performAction({ type: 'skill', skillId: 'blast', targetId: 'goblin' }), 'INVALID_STATE');
    expect(stable(e)).toBe(before);
    // 普通攻击后再等一回合，冷却归零
    e.performAction({ type: 'attack', targetId: 'goblin' });
    e.performAction({ type: 'attack', actorId: 'goblin', targetId: 'hero' });
    expect(e.getState().combatants.find((c) => c.id === 'hero')?.cooldowns).toEqual({});
    expect(e.performAction({ type: 'skill', skillId: 'blast', targetId: 'goblin' }).status).toBe('active');
  });

  test('MP 不足 / 未学习 / 未知技能拒绝且不改变状态', () => {
    const e = engine({ party: [partyHero({ mp: 1 })] });
    const before = stable(e);
    const noMp = expectCode(() => e.performAction({ type: 'skill', skillId: 'slash', targetId: 'goblin' }), 'INVALID_STATE');
    expect(noMp.details?.['mp']).toBe(1);
    expectCode(() => e.performAction({ type: 'skill', skillId: 'heal' }), 'INVALID_STATE');
    expectCode(() => e.performAction({ type: 'skill', skillId: 'missing', targetId: 'goblin' }), 'NOT_FOUND');
    const unlearned = engine({ party: [partyHero({ skillIds: ['slash'] })] });
    expectCode(() => unlearned.performAction({ type: 'skill', skillId: 'heal' }), 'INVALID_ARGUMENT');
    expect(stable(e)).toBe(before);
  });

  test('技能目标规则：缺 targetId / 友方 / 治疗指定他人 / AOE 指定 targetId', () => {
    const e = engine();
    expectInvalid(() => e.performAction({ type: 'skill', skillId: 'slash' }), 'action.targetId');
    expectInvalid(() => e.performAction({ type: 'skill', skillId: 'slash', targetId: 'hero' }), 'action.targetId');
    expectInvalid(() => e.performAction({ type: 'skill', skillId: 'heal', targetId: 'goblin' }), 'action.targetId');
    expectInvalid(() => e.performAction({ type: 'skill', skillId: 'whirl', targetId: 'goblin' }), 'action.targetId');
    const healOk = e.performAction({ type: 'skill', skillId: 'heal' });
    expect(healOk.status).toBe('active');
  });

  test('治疗技能恢复并钳制上限，满血治疗为 0', () => {
    const e = engine({ party: [partyHero({ hp: 35 })] });
    const outcome = e.performAction({ type: 'skill', skillId: 'heal' });
    const skill = outcome.events.find((event) => event.type === 'skill');
    expect(skill?.type === 'skill' ? skill.targets : []).toEqual([
      { targetId: 'hero', heal: 10, hp: 45 },
    ]);
    expect(e.getState().combatants.find((c) => c.id === 'hero')?.mp).toBe(18);
    const full = engine({ party: [partyHero({ hp: 50 })] });
    const fullOutcome = full.performAction({ type: 'skill', skillId: 'heal' });
    const fullSkill = fullOutcome.events.find((event) => event.type === 'skill');
    expect(fullSkill?.type === 'skill' ? fullSkill.targets : []).toEqual([
      { targetId: 'hero', heal: 0, hp: 50 },
    ]);
  });

  test('AOE 技能按敌方阵容顺序命中全部存活敌人', () => {
    const e = engine({
      enemies: [
        enemyGoblin({ id: 'g1' }),
        enemyGoblin({ id: 'g2', stats: { maxHp: 30, maxMp: 0, attack: 2, defense: 1, speed: 1 } }),
      ],
    });
    const outcome = e.performAction({ type: 'skill', skillId: 'whirl' });
    const skill = outcome.events.find((event) => event.type === 'skill');
    expect(skill?.type === 'skill' ? skill.targets : []).toEqual([
      { targetId: 'g1', damage: 10, hp: 30, crit: false, defended: false },
      { targetId: 'g2', damage: 11, hp: 19, crit: false, defended: false },
    ]);
    expect(e.getState().combatants.find((c) => c.id === 'hero')?.mp).toBe(16);
    expect(e.getState().combatants.find((c) => c.id === 'g1')?.hp).toBe(30);
  });
});

describe('防御、物品、逃跑', () => {
  test('防御减半伤害（向下取整，最少 1）并在下个自身回合解除', () => {
    const e = engine();
    let outcome = e.performAction({ type: 'defend', actorId: 'hero' });
    expect(outcome.events[0]).toEqual({ type: 'defend', actorId: 'hero' });
    expect(e.getState().combatants.find((c) => c.id === 'hero')?.defending).toBe(true);
    outcome = e.performAction({ type: 'attack', actorId: 'goblin', targetId: 'hero' });
    const attack = outcome.events.find((event) => event.type === 'attack');
    // 8 - 4 = 4, defended => 2
    expect(attack).toMatchObject({ damage: 2, defended: true });
    expect(e.getState().combatants.find((c) => c.id === 'hero')?.hp).toBe(48);
    expect(e.getState().currentActorId).toBe('hero');
    expect(e.getState().combatants.find((c) => c.id === 'hero')?.defending).toBe(false);
  });

  test('防御对最低伤害也保持至少 1', () => {
    const e = engine({
      party: [partyHero({ stats: { maxHp: 50, maxMp: 20, attack: 10, defense: 100, speed: 8 } })],
    });
    e.performAction({ type: 'defend' });
    const outcome = e.performAction({ type: 'attack', actorId: 'goblin', targetId: 'hero' });
    expect(outcome.events.find((event) => event.type === 'attack')).toMatchObject({ damage: 1, defended: true });
  });

  test('使用消耗品恢复 HP 并扣减战斗背包；无效果 / 未持有 / 敌方 / 非消耗品错误', () => {
    const e = engine({ party: [partyHero({ hp: 30 })] });
    const outcome = e.performAction({ type: 'item', itemId: 'potion' });
    const itemEvent = outcome.events.find((event) => event.type === 'item');
    expect(itemEvent).toMatchObject({ type: 'item', actorId: 'hero', itemId: 'potion', hpRestored: 20, mpRestored: 0, hp: 50 });
    expect(e.getState().combatants.find((c) => c.id === 'hero')?.hp).toBe(50);
    expect(e.getState().inventory.slots).toEqual([{ itemId: 'potion', quantity: 1 }]);

    const full = engine({ party: [partyHero({ hp: 50 })] });
    const before = stable(full);
    expectCode(() => full.performAction({ type: 'item', itemId: 'potion' }), 'INVALID_STATE');
    expect(stable(full)).toBe(before);

    const lowNoItem = engine({ party: [partyHero({ hp: 30 })], inventory: { capacity: 2, slots: [] } });
    expectCode(() => lowNoItem.performAction({ type: 'item', itemId: 'potion' }), 'INVALID_STATE');

    const unknown = engine({ party: [partyHero({ hp: 30 })] });
    expectCode(() => unknown.performAction({ type: 'item', itemId: 'missing' }), 'NOT_FOUND');
    expectCode(() => unknown.performAction({ type: 'item', itemId: 'sword' }), 'INVALID_ARGUMENT');

    const enemyTurn = engine({ enemies: [enemyGoblin({ id: 'goblin', stats: { maxHp: 30, maxMp: 10, attack: 8, defense: 2, speed: 20 } })] });
    expect(e.getState().status).toBe('active');
    expectCode(() => enemyTurn.performAction({ type: 'item', actorId: 'goblin', itemId: 'potion' }), 'INVALID_STATE');
  });

  test('逃跑：allowFlee 为 true 成功结束且无奖励；false 拒绝', () => {
    const e = engine();
    const outcome = e.performAction({ type: 'flee', actorId: 'hero' });
    expect(outcome.status).toBe('fled');
    expect(outcome.currentActorId).toBeNull();
    expect(outcome.events.map((event) => event.type)).toEqual(['flee', 'combat_end']);
    expect(e.getState().status).toBe('fled');
    expectCode(() => e.claimRewards(), 'INVALID_STATE');
    expectCode(() => e.performAction({ type: 'defend' }), 'INVALID_STATE');

    const locked = engine({ allowFlee: false });
    const before = stable(locked);
    expectCode(() => locked.performAction({ type: 'flee' }), 'INVALID_STATE');
    expect(stable(locked)).toBe(before);
  });
});

describe('胜负、奖励与确定性', () => {
  test('胜利与奖励只领取一次', () => {
    const e = engine({ enemies: [enemyGoblin({ hp: 5 })] });
    const outcome = e.performAction({ type: 'attack', targetId: 'goblin' });
    expect(outcome.status).toBe('victory');
    expect(e.getState().status).toBe('victory');
    const reward = e.claimRewards();
    expect(reward).toEqual({ exp: 30, gold: 15, items: [{ itemId: 'potion', quantity: 1 }] });
    expect(e.getState().rewardsClaimed).toBe(true);
    expect(e.claimRewards()).toBeNull();
  });

  test('失败：全员倒下；奖励不能领取', () => {
    const e = engine({
      party: [partyHero({ hp: 1 })],
      enemies: [enemyGoblin({ id: 'boss', stats: { maxHp: 30, maxMp: 10, attack: 50, defense: 2, speed: 20 } })],
    });
    const outcome = e.performAction({ type: 'attack', actorId: 'boss', targetId: 'hero' });
    expect(outcome.status).toBe('defeat');
    expect(e.getState().status).toBe('defeat');
    expectCode(() => e.claimRewards(), 'INVALID_STATE');
    expect(e.getState().combatants.find((c) => c.id === 'hero')?.hp).toBe(0);
  });

  test('暴击：critRate 100 下伤害 *1.5 向下取整；0 时不推进 RNG', () => {
    const crit = engine({ critRate: 100, seed: 7 });
    const outcome = crit.performAction({ type: 'attack', targetId: 'goblin' });
    // base 8 => crit floor(8*1.5)=12
    expect(outcome.events.find((event) => event.type === 'attack')).toMatchObject({ damage: 12, crit: true, targetHp: 28 });
    expect(crit.getState().rngState).not.toBe(7);

    const noCrit = engine({ critRate: 0, seed: 7 });
    const normal = noCrit.performAction({ type: 'attack', targetId: 'goblin' });
    expect(normal.events.find((event) => event.type === 'attack')).toMatchObject({ damage: 8, crit: false });
    expect(noCrit.getState().rngState).toBe(7);
  });

  test('防御 + 暴击减伤顺序：先暴击再减半', () => {
    const e = engine({ critRate: 100, seed: 7, enemies: [enemyGoblin({ id: 'goblin', stats: { maxHp: 40, maxMp: 10, attack: 10, defense: 2, speed: 20 } })] });
    // 敌方先手攻击防御中的英雄：先由英雄行动？速度 20 敌人先手，改为先让敌人攻击未防御，再验证。
    // 使用英雄先手速度 30 先防御
    const e2 = engine({
      critRate: 100,
      seed: 7,
      party: [partyHero({ stats: { maxHp: 50, maxMp: 20, attack: 10, defense: 4, speed: 30 } })],
      enemies: [enemyGoblin({ id: 'goblin', stats: { maxHp: 40, maxMp: 10, attack: 10, defense: 2, speed: 20 } })],
    });
    e2.performAction({ type: 'defend' });
    const outcome = e2.performAction({ type: 'attack', actorId: 'goblin', targetId: 'hero' });
    // 10 - 4 = 6; crit floor(6*1.5)=9; defended floor(9/2)=4
    expect(outcome.events.find((event) => event.type === 'attack')).toMatchObject({ damage: 4, crit: true, defended: true });
    expect(e.getState().status).toBe('active');
  });

  test('相同 setup + 动作序列产生完全一致状态与日志', () => {
    const play = (): CombatState => {
      const e = CombatEngine.create(baseSetup({ critRate: 50, seed: 12345 }));
      e.performAction({ type: 'skill', skillId: 'slash', targetId: 'goblin' });
      e.performEnemyAction();
      e.performAction({ type: 'defend' });
      e.performEnemyAction();
      e.performAction({ type: 'item', itemId: 'potion' });
      e.performEnemyAction();
      return e.serialize();
    };
    const a = play();
    const b = play();
    expect(stableValue(a)).toBe(stableValue(b));
  });

  test('敌方 AI：低血优先治疗、否则最高伤害技能、无 MP 普攻、按最低 HP 选择目标', () => {
    const enemyFirst = (overrides: Record<string, unknown> = {}) =>
      engine({
        party: [
          partyHero({ id: 'hero', hp: 30 }),
          partyHero({ id: 'ally', hp: 12, skillIds: [], stats: { maxHp: 50, maxMp: 20, attack: 5, defense: 4, speed: 1 } }),
        ],
        enemies: [enemyGoblin({ id: 'goblin', stats: { maxHp: 40, maxMp: 10, attack: 8, defense: 2, speed: 20 }, skillIds: ['slash', 'cheap', 'heal'] })],
        ...overrides,
      });

    const e1 = enemyFirst();
    const outcome1 = e1.performEnemyAction();
    const skill1 = outcome1.events.find((event) => event.type === 'skill');
    expect(skill1).toMatchObject({ skillId: 'slash', targets: [{ targetId: 'ally' }] });

    const e2 = enemyFirst({
      enemies: [
        enemyGoblin({
          id: 'goblin',
          hp: 10,
          stats: { maxHp: 40, maxMp: 10, attack: 8, defense: 2, speed: 20 },
          skillIds: ['slash', 'heal'],
        }),
      ],
    });
    const outcome2 = e2.performEnemyAction();
    const heal = outcome2.events.find((event) => event.type === 'skill');
    expect(heal).toMatchObject({ skillId: 'heal', targets: [{ targetId: 'goblin', heal: 10, hp: 20 }] });

    const e3 = enemyFirst({
      enemies: [
        enemyGoblin({
          id: 'goblin',
          mp: 0,
          stats: { maxHp: 40, maxMp: 10, attack: 8, defense: 2, speed: 20 },
          skillIds: ['slash', 'cheap'],
        }),
      ],
    });
    const outcome3 = e3.performEnemyAction();
    expect(outcome3.events.find((event) => event.type === 'attack')).toMatchObject({ targetId: 'ally', damage: 4 });

    const partyTurn = engine();
    expectCode(() => partyTurn.performEnemyAction(), 'INVALID_STATE');
  });
});

describe('序列化与恢复', () => {
  test('战斗中存档恢复后继续一致', () => {
    const e = engine({ critRate: 30, seed: 99 });
    e.performAction({ type: 'skill', skillId: 'slash', targetId: 'goblin' });
    e.performAction({ type: 'attack', actorId: 'goblin', targetId: 'hero' });
    const snapshot = e.serialize();
    const restored = restoreCombat(snapshot, { skills, items });
    expect(restored.getState()).toEqual(e.getState());
    const a = e.performAction({ type: 'attack', targetId: 'goblin' });
    const b = restored.performAction({ type: 'attack', targetId: 'goblin' });
    expect(b).toEqual(a);
    expect(restored.getState()).toEqual(e.getState());
    // 后续继续一致
    e.performEnemyAction();
    restored.performEnemyAction();
    expect(restored.getState()).toEqual(e.getState());
  });

  test('恢复后的胜利奖励仍只领取一次', () => {
    const e = engine({ enemies: [enemyGoblin({ hp: 5 })] });
    e.performAction({ type: 'attack', targetId: 'goblin' });
    const snap = e.serialize();
    const restored = CombatEngine.restore(snap, { skills, items });
    expect(restored.claimRewards()).toEqual({ exp: 30, gold: 15, items: [{ itemId: 'potion', quantity: 1 }] });
    expect(restored.claimRewards()).toBeNull();
    const restoredAgain = CombatEngine.restore(restored.serialize(), { skills, items });
    expect(restoredAgain.claimRewards()).toBeNull();
  });

  test('恢复快照校验失败：未知字段 / 状态 / 顺序 / 数值 / 引用 / 日志', () => {
    const base = engine().serialize();
    const ctx = { skills, items };
    expectInvalid(() => CombatEngine.restore(null, ctx), 'combat');
    expectInvalid(() => CombatEngine.restore({ ...base, extra: 1 }, ctx), 'combat.extra');
    expectInvalid(() => CombatEngine.restore({ ...base, status: 'draw' }, ctx), 'combat.status');
    expectInvalid(() => CombatEngine.restore({ ...base, round: 0 }, ctx), 'combat.round');
    expectInvalid(() => CombatEngine.restore({ ...base, critRate: 120 }, ctx), 'combat.critRate');
    expectInvalid(() => CombatEngine.restore({ ...base, rngState: -1 }, ctx), 'combat.rngState');
    expectInvalid(() => CombatEngine.restore({ ...base, order: ['goblin', 'hero'] }, ctx), 'combat.order');
    expectInvalid(() => CombatEngine.restore({ ...base, turnIndex: 5 }, ctx), 'combat.turnIndex');
    expectInvalid(() => CombatEngine.restore({ ...base, currentActorId: 'goblin' }, ctx), 'combat.currentActorId');
    expectInvalid(() => CombatEngine.restore({ ...base, status: 'victory' }, ctx), 'combat.status');
    expectInvalid(() => CombatEngine.restore({ ...base, rewardsClaimed: true }, ctx), 'combat.rewardsClaimed');
    expectInvalid(() => CombatEngine.restore({ ...base, log: [{ type: 'bogus' }] }, ctx), 'combat.log[0]');
    expectInvalid(
      () =>
        CombatEngine.restore(
          {
            ...base,
            combatants: (base.combatants as unknown as Record<string, unknown>[]).map((c, index) =>
              index === 0 ? { ...c, hp: 999 } : c,
            ),
          },
          ctx,
        ),
      'combat.combatants[0].hp',
    );
    expectInvalid(
      () =>
        CombatEngine.restore(
          {
            ...base,
            combatants: (base.combatants as unknown as Record<string, unknown>[]).map((c, index) =>
              index === 0 ? { ...c, skillIds: ['missing'] } : c,
            ),
          },
          ctx,
        ),
      'combat.combatants[0].skillIds[0]',
    );
    expectInvalid(
      () =>
        CombatEngine.restore(
          {
            ...base,
            combatants: (base.combatants as unknown as Record<string, unknown>[]).map((c, index) =>
              index === 0 ? { ...c, cooldowns: { missing: 1 } } : c,
            ),
          },
          ctx,
        ),
      'combat.combatants[0].cooldowns.missing',
    );
    expectInvalid(
      () => CombatEngine.restore({ ...base, inventory: { capacity: 1, slots: [{ itemId: 'missing', quantity: 1 }] } }, ctx),
      'combat.inventory.slots[0].itemId',
    );
    expectInvalid(() => CombatEngine.restore(base, { skills, extra: 1 } as never), 'combatContext.extra');
    expectInvalid(() => CombatEngine.restore(base, null as never), 'combatContext');
  });
});

function stableValue(value: unknown): string {
  return JSON.stringify(value);
}

function stable(e: CombatEngine): string {
  return stableValue(e.getState());
}
