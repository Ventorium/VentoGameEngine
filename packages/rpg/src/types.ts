/**
 * `@ventogame/rpg` 共享数据类型（业务层，纯数据结构，可 JSON 序列化）。
 *
 * 说明：P4 垂直切片阶段这些数据形状直接在包内以 TS 接口定义并配运行时校验函数；
 * 尚未登记为 `specs/` JSON Schema，后续切片补 Schema 后再由 Schema 生成 TS 类型。
 */

export interface GridPoint {
  readonly x: number;
  readonly y: number;
}

export type EquipmentSlot = 'weapon' | 'armor' | 'accessory';

export const EQUIPMENT_SLOTS: readonly EquipmentSlot[] = Object.freeze([
  'weapon',
  'armor',
  'accessory',
] as const);

export interface CharacterStats {
  readonly maxHp: number;
  readonly maxMp: number;
  readonly attack: number;
  readonly defense: number;
  readonly speed: number;
}

/** 属性加值（可为负，派生时钳制下限）。 */
export interface StatModifiers {
  readonly maxHp?: number;
  readonly maxMp?: number;
  readonly attack?: number;
  readonly defense?: number;
  readonly speed?: number;
}

export interface StatusMod {
  readonly id: string;
  readonly label?: string;
  readonly bonuses: StatModifiers;
}

export interface SkillDef {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly kind: 'damage' | 'heal';
  readonly target: 'enemy' | 'all-enemies' | 'self';
  readonly mpCost: number;
  /** 伤害技能为附加值（攻 + power - 防），治疗技能为固定回复量。 */
  readonly power: number;
  /** 冷却回合数，缺省 0。 */
  readonly cooldown?: number;
}

export type SkillCatalog = Readonly<Record<string, SkillDef>>;

export interface ItemEffect {
  readonly hp?: number;
  readonly mp?: number;
}

export interface ItemDef {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly kind: 'consumable' | 'equipment' | 'quest';
  /** 单格堆叠上限；缺省：装备 1，其余 99。 */
  readonly stackLimit?: number;
  readonly effect?: ItemEffect;
  readonly slot?: EquipmentSlot;
  readonly bonuses?: StatModifiers;
  readonly value?: number;
}

export type ItemCatalog = Readonly<Record<string, ItemDef>>;

export interface InventorySlot {
  itemId: string;
  quantity: number;
}

export interface InventoryState {
  capacity: number;
  slots: InventorySlot[];
}

export interface CharacterDef {
  readonly id: string;
  readonly name: string;
  readonly level?: number;
  /** 当前等级（1 级）的基础属性。 */
  readonly stats: CharacterStats;
  /** 每升一级增加的基础属性，缺省全 0。 */
  readonly growth?: StatModifiers;
  readonly skillIds?: readonly string[];
  readonly startingEquipment?: Partial<Record<EquipmentSlot, string>>;
  readonly exp?: number;
  readonly gold?: number;
}

export interface CharacterState {
  id: string;
  name: string;
  level: number;
  exp: number;
  gold: number;
  hp: number;
  mp: number;
  baseStats: CharacterStats;
  growth: CharacterStats;
  skillIds: string[];
  equipment: Partial<Record<EquipmentSlot, string>>;
  statusMods: StatusMod[];
}

export type QuestStatus = 'inactive' | 'active' | 'completed' | 'failed';

export interface QuestItemReward {
  readonly itemId: string;
  readonly quantity: number;
}

export interface QuestRewardDef {
  readonly exp?: number;
  readonly gold?: number;
  readonly items?: readonly QuestItemReward[];
}

export interface QuestReward {
  readonly exp: number;
  readonly gold: number;
  readonly items: readonly QuestItemReward[];
}

export type QuestObjectiveDef =
  | {
      readonly id: string;
      readonly type: 'collect';
      readonly itemId: string;
      readonly count: number;
      readonly description?: string;
    }
  | {
      readonly id: string;
      readonly type: 'kill';
      readonly enemyId: string;
      readonly count: number;
      readonly description?: string;
    }
  | {
      readonly id: string;
      readonly type: 'talk';
      readonly npcId: string;
      readonly count?: number;
      readonly description?: string;
    }
  | {
      readonly id: string;
      readonly type: 'reach';
      readonly mapId: string;
      readonly x: number;
      readonly y: number;
      readonly count?: number;
      readonly description?: string;
    };

export interface QuestDef {
  readonly id: string;
  readonly title: string;
  readonly description?: string;
  readonly objectives: readonly QuestObjectiveDef[];
  readonly rewards?: QuestRewardDef;
  readonly prerequisites?: readonly string[];
  /** true 时目标全部完成后由门面自动交付并发奖；缺省 false（手动交付）。 */
  readonly autoComplete?: boolean;
}

export type QuestCatalog = Readonly<Record<string, QuestDef>>;

export interface QuestProgressState {
  id: string;
  status: 'active' | 'completed' | 'failed';
  progress: Record<string, number>;
  rewardClaimed: boolean;
}

export interface QuestLogState {
  quests: Record<string, QuestProgressState>;
}

export type QuestEvent =
  | { readonly type: 'collect'; readonly itemId: string; readonly count: number }
  | { readonly type: 'kill'; readonly enemyId: string; readonly count: number }
  | { readonly type: 'talk'; readonly npcId: string; readonly count?: number }
  | {
      readonly type: 'reach';
      readonly mapId: string;
      readonly x: number;
      readonly y: number;
      readonly count?: number;
    };

export function questObjectiveCount(objective: QuestObjectiveDef): number {
  if (objective.type === 'collect' || objective.type === 'kill') return objective.count;
  return objective.count ?? 1;
}

export function normalizeQuestReward(reward: QuestRewardDef | undefined): QuestReward {
  if (reward === undefined) return { exp: 0, gold: 0, items: [] };
  return {
    exp: reward.exp ?? 0,
    gold: reward.gold ?? 0,
    items: (reward.items ?? []).map((entry) => ({
      itemId: entry.itemId,
      quantity: entry.quantity,
    })),
  };
}

export function itemStackLimit(item: ItemDef): number {
  if (item.stackLimit !== undefined) return item.stackLimit;
  return item.kind === 'equipment' ? 1 : 99;
}

export function skillCooldown(skill: SkillDef): number {
  return skill.cooldown ?? 0;
}
