/**
 * 内置样例武侠剧本（纯数据，不参与通用机制）。
 *
 * 目的：为 Headless 垂直切片与验收测试提供一份可运行的场景数据：
 * 8x6 等距村庄地图、2 个 NPC、1 个山贼遭遇、2 个任务、对话图、技能/物品/装备。
 * 通用机制（tilemap/dialogue/quest/combat/save/game）不依赖任何“武侠”语义。
 */

import type { RpgGameDefs } from './game';

export function createWuxiaSampleDefs(): RpgGameDefs {
  return {
    seed: 20261216,
    textSpeedMs: 20,
    inventoryCapacity: 10,
    combat: { critRate: 0, allowFlee: true },
    player: {
      id: 'hero',
      name: '少侠',
      level: 1,
      stats: { maxHp: 60, maxMp: 24, attack: 10, defense: 4, speed: 8 },
      growth: { maxHp: 10, maxMp: 4, attack: 2, defense: 1, speed: 1 },
      skillIds: ['swift-strike', 'healing-breath', 'whirlwind'],
      gold: 10,
    },
    startingItems: [
      { itemId: 'cloth-robe', quantity: 1 },
      { itemId: 'healing-salve', quantity: 2 },
    ],
    items: {
      'healing-salve': {
        id: 'healing-salve',
        name: '金疮药',
        description: '恢复 25 点气血。',
        kind: 'consumable',
        stackLimit: 10,
        effect: { hp: 25 },
      },
      'qi-pill': {
        id: 'qi-pill',
        name: '回气丹',
        description: '恢复 10 点内力。',
        kind: 'consumable',
        stackLimit: 10,
        effect: { mp: 10 },
      },
      'iron-sword': {
        id: 'iron-sword',
        name: '精铁剑',
        description: '攻击 +5。',
        kind: 'equipment',
        slot: 'weapon',
        bonuses: { attack: 5 },
      },
      'cloth-robe': {
        id: 'cloth-robe',
        name: '粗布劲装',
        description: '防御 +2，气血上限 +5。',
        kind: 'equipment',
        slot: 'armor',
        bonuses: { defense: 2, maxHp: 5 },
      },
      'jade-pendant': {
        id: 'jade-pendant',
        name: '青玉佩',
        description: '身法 +2，内力上限 +5。',
        kind: 'equipment',
        slot: 'accessory',
        bonuses: { speed: 2, maxMp: 5 },
      },
      'bandit-token': {
        id: 'bandit-token',
        name: '山贼腰牌',
        kind: 'quest',
      },
    },
    skills: {
      'swift-strike': {
        id: 'swift-strike',
        name: '疾风斩',
        description: '对单体造成额外 4 点伤害。',
        kind: 'damage',
        target: 'enemy',
        mpCost: 3,
        power: 4,
        cooldown: 1,
      },
      'healing-breath': {
        id: 'healing-breath',
        name: '吐纳回气',
        description: '恢复 20 点气血。',
        kind: 'heal',
        target: 'self',
        mpCost: 5,
        power: 20,
        cooldown: 1,
      },
      whirlwind: {
        id: 'whirlwind',
        name: '横扫千军',
        description: '对所有敌人造成额外 2 点伤害。',
        kind: 'damage',
        target: 'all-enemies',
        mpCost: 6,
        power: 2,
        cooldown: 2,
      },
      'fierce-chop': {
        id: 'fierce-chop',
        name: '蛮力劈砍',
        description: '对单体造成额外 3 点伤害。',
        kind: 'damage',
        target: 'enemy',
        mpCost: 2,
        power: 3,
        cooldown: 1,
      },
    },
    enemies: {
      bandit: {
        id: 'bandit',
        name: '山贼',
        stats: { maxHp: 34, maxMp: 8, attack: 8, defense: 2, speed: 5 },
        skillIds: ['fierce-chop'],
        rewards: {
          exp: 50,
          gold: 30,
          items: [
            { itemId: 'iron-sword', quantity: 1 },
            { itemId: 'healing-salve', quantity: 2 },
          ],
        },
      },
    },
    npcs: {
      elder: { id: 'elder', name: '村长', dialogueId: 'elder-dialogue' },
      herbalist: { id: 'herbalist', name: '药师', dialogueId: 'herbalist-dialogue' },
    },
    dialogues: {
      'elder-dialogue': {
        id: 'elder-dialogue',
        start: 'start',
        textSpeedMs: 20,
        nodes: [
          {
            id: 'start',
            speaker: '村长',
            text: '少侠留步，近来山道不太平，山贼盘踞在村东。',
            next: 'offer',
          },
          {
            id: 'offer',
            speaker: '村长',
            text: '可愿替乡里除去此害？',
            choices: [
              { id: 'accept', text: '愿往！', next: 'accept' },
              { id: 'decline', text: '容我再想想', next: 'decline' },
            ],
          },
          {
            id: 'accept',
            speaker: '村长',
            text: '有劳少侠。先向药师问问山贼的底细，再去找那山贼。',
            onEnter: [
              { type: 'setFlag', key: 'met_elder', value: true },
              { type: 'startQuest', questId: 'bandit-trouble' },
            ],
            end: true,
          },
          {
            id: 'decline',
            speaker: '村长',
            text: '无妨，少侠思虑周全再动身。',
            end: true,
          },
        ],
      },
      'herbalist-dialogue': {
        id: 'herbalist-dialogue',
        start: 'start',
        textSpeedMs: 20,
        nodes: [
          {
            id: 'start',
            speaker: '药师',
            text: '这山里湿气重，少侠可是要去寻那山贼？',
            choices: [
              { id: 'ask', text: '请指点一二', next: 'advice' },
              {
                id: 'ask-elder',
                text: '村长让我来请教',
                condition: { type: 'flag', key: 'met_elder', value: true },
                next: 'advice',
              },
              {
                id: 'ask-reward',
                text: '（需先完成村长所托）',
                condition: { type: 'quest', questId: 'bandit-trouble', status: 'completed' },
                next: 'advice',
              },
              { id: 'leave', text: '告辞', next: null },
            ],
          },
          {
            id: 'advice',
            speaker: '药师',
            text: '山贼力大，宜先削其锐气。我这瓶金疮药你且拿去。',
            onEnter: [
              { type: 'giveItem', itemId: 'healing-salve', quantity: 1 },
              { type: 'setFlag', key: 'met_herbalist', value: true },
              { type: 'setVar', key: 'herb_gift', value: 1 },
            ],
            end: true,
          },
        ],
      },
    },
    quests: {
      'bandit-trouble': {
        id: 'bandit-trouble',
        title: '山贼之患',
        description: '村东山道有山贼盘踞，替村长除去此害。',
        objectives: [
          {
            id: 'defeat-bandit',
            type: 'kill',
            enemyId: 'bandit',
            count: 1,
            description: '击败盘踞山道的山贼',
          },
          {
            id: 'consult-herbalist',
            type: 'talk',
            npcId: 'herbalist',
            count: 1,
            description: '向药师打听山贼底细',
          },
        ],
        rewards: { exp: 60, gold: 40, items: [{ itemId: 'jade-pendant', quantity: 1 }] },
        autoComplete: false,
      },
      'herb-run': {
        id: 'herb-run',
        title: '药圃之约',
        description: '山贼既除，替药圃照看几日药草。',
        prerequisites: ['bandit-trouble'],
        objectives: [
          {
            id: 'reach-herb-field',
            type: 'reach',
            mapId: 'village',
            x: 0,
            y: 5,
            count: 1,
            description: '前往村南药圃',
          },
        ],
        rewards: { exp: 20, gold: 15, items: [{ itemId: 'qi-pill', quantity: 1 }] },
        autoComplete: true,
      },
    },
    maps: {
      village: {
        id: 'village',
        width: 8,
        height: 6,
        projection: {
          mode: 'iso',
          tileWidth: 64,
          tileHeight: 32,
          elevationStep: 16,
        },
        tileTypes: [
          { id: 'grass', name: '草地', walkable: true, terrain: 'grass' },
          { id: 'water', name: '溪水', walkable: false, terrain: 'water' },
          { id: 'path', name: '石板路', walkable: true, terrain: 'path' },
        ],
        tiles: [
          2, 2, 2, 0, 0, 0, 0, 0,
          0, 1, 2, 0, 1, 1, 0, 0,
          0, 1, 2, 2, 2, 1, 0, 0,
          0, 1, 1, 0, 2, 0, 0, 0,
          0, 0, 0, 0, 2, 2, 2, 2,
          0, 0, 0, 0, 0, 0, 0, 0,
        ],
        markers: [
          { id: 'village-elder', kind: 'npc', x: 3, y: 2, targetId: 'elder', label: '村长' },
          { id: 'herbalist', kind: 'npc', x: 6, y: 4, targetId: 'herbalist', label: '药师' },
          { id: 'bandit-camp', kind: 'enemy', x: 5, y: 4, targetId: 'bandit', label: '山贼' },
          { id: 'herb-field', kind: 'interactable', x: 0, y: 5, label: '村南药圃' },
        ],
      },
    },
    start: { mapId: 'village', position: { x: 0, y: 0 } },
  };
}

/** 样品地图坐标常量（示例与测试可复用）。 */
export const WUXIA_SAMPLE_POINTS = Object.freeze({
  start: { x: 0, y: 0 },
  elder: { x: 3, y: 2 },
  bandit: { x: 5, y: 4 },
  herbalist: { x: 6, y: 4 },
  herbField: { x: 0, y: 5 },
});
