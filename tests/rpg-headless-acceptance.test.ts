import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';

const ROOT = join(import.meta.dir, '..');
const ENTRY = 'examples/rpg-headless/main.ts';

interface RunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

function runExample(args: readonly string[] = []): RunResult {
  const proc = Bun.spawnSync({
    cmd: [process.execPath, 'run', ENTRY, ...args],
    cwd: ROOT,
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: 20_000,
  });
  return {
    exitCode: proc.exitCode,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
  };
}

interface ScenarioJson {
  readonly scenario: string;
  readonly seed: number;
  readonly exploration: {
    readonly start: { readonly x: number; readonly y: number };
    readonly toElder: { readonly steps: unknown[]; readonly arrived: boolean; readonly finalPosition: { x: number; y: number } };
    readonly toBandit: { readonly steps: unknown[]; readonly arrived: boolean; readonly reachedMarkers: { id: string }[] };
    readonly toHerbalist: { readonly steps: unknown[]; readonly arrived: boolean };
    readonly backToElder: { readonly steps: unknown[]; readonly arrived: boolean };
  };
  readonly dialogue: {
    readonly elder: { readonly nodesVisited: string[]; readonly chosen: { choiceIndex: number; choiceText: string }[] };
    readonly herbalist: {
      readonly nodesVisited: string[];
      readonly choiceScreens: { nodeId: string; choices: { id?: string; enabled: boolean }[] }[];
      readonly chosen: { choiceIndex: number; choiceText: string }[];
    };
  };
  readonly quests: {
    readonly accepted: { questId: string; status: string; progress: Record<string, number> };
    readonly afterCombat: { status: string; progress: Record<string, number>; ready: boolean };
    readonly afterHerbalist: { status: string; progress: Record<string, number>; ready: boolean };
    readonly turnedIn: { completed: boolean; reward: { exp: number; gold: number; items: { itemId: string; quantity: number }[] } | null };
    readonly turnedInRepeat: { completed: boolean; reward: unknown };
  };
  readonly combat: {
    readonly encounterId: string;
    readonly enemyId: string;
    readonly order: string[];
    readonly actions: { round: number; actorId: string; actionType: string }[];
    readonly rounds: number;
    readonly status: string;
    readonly playerHp: number;
    readonly playerMp: number;
    readonly log: { type: string }[];
  };
  readonly rewards: {
    readonly combat: { exp: number; gold: number; items: { itemId: string; quantity: number }[] } | null;
    readonly quest: { exp: number; gold: number; items: { itemId: string; quantity: number }[] } | null;
  };
  readonly equipment: {
    readonly equipped: { slot: string; itemId: string }[];
    readonly stats: { maxHp: number; maxMp: number; attack: number; defense: number; speed: number };
  };
  readonly save: {
    readonly version: number;
    readonly byteLength: number;
    readonly roundTripEqual: boolean;
    readonly loadedStateMatches: boolean;
    readonly json: string;
  };
  readonly postLoad: {
    readonly acceptedQuestId: string;
    readonly acceptedStatus: string;
    readonly questStatus: string;
    readonly questCompleted: boolean;
    readonly rewardClaimed: boolean;
    readonly moveToHerbField: { readonly steps: unknown[]; readonly arrived: boolean; readonly reachedMarkers: { id: string }[] };
    readonly repeatTurnIn: { completed: boolean; reward: unknown };
    readonly player: { level: number; exp: number; hp: number; mp: number };
    readonly gold: number;
  };
  readonly finalState: {
    readonly mapId: string;
    readonly position: { x: number; y: number };
    readonly worldFlags: Record<string, boolean>;
    readonly quests: { quests: Record<string, { status: string; rewardClaimed: boolean }> };
    readonly player: { level: number; exp: number; gold: number; hp: number; mp: number; equipment: Record<string, string> };
    readonly inventory: { capacity: number; slots: { itemId: string; quantity: number }[] };
    readonly rngState: number;
  };
}

describe('Headless 全流程示例验收', () => {
  test('--json 退出码 0，两次运行 stdout 字节级一致', () => {
    const first = runExample(['--json']);
    const second = runExample(['--json']);
    expect(first.exitCode).toBe(0);
    expect(second.exitCode).toBe(0);
    expect(first.stderr).toBe('');
    expect(second.stderr).toBe('');
    expect(first.stdout.length).toBeGreaterThan(1_000);
    expect(Buffer.from(first.stdout).equals(Buffer.from(second.stdout))).toBe(true);
    expect(first.stdout.endsWith('\n')).toBe(true);
    expect(first.stdout).not.toContain('\r');
    expect(first.stdout).not.toContain('/Users/');
    expect(first.stdout).not.toContain(ROOT);
    expect(first.stdout).not.toMatch(/\u001b\[/);
  });

  test('--json 输出完整业务闭环与预期数值', () => {
    const run = runExample(['--json']);
    expect(run.exitCode).toBe(0);
    const data = JSON.parse(run.stdout) as ScenarioJson;
    expect(data.scenario).toBe('wuxia-rpg-headless');
    expect(data.seed).toBe(20261216);
    expect(data.exploration.start).toEqual({ x: 0, y: 0 });
    expect(data.exploration.toElder.steps).toHaveLength(5);
    expect(data.exploration.toElder.arrived).toBe(true);
    expect(data.exploration.toElder.finalPosition).toEqual({ x: 3, y: 2 });
    expect(data.exploration.toBandit.steps).toHaveLength(4);
    expect(data.exploration.toBandit.reachedMarkers.map((m) => m.id)).toEqual(['bandit-camp']);
    expect(data.exploration.toHerbalist.steps).toHaveLength(1);
    expect(data.exploration.toHerbalist.arrived).toBe(true);
    expect(data.exploration.backToElder.arrived).toBe(true);

    expect(data.dialogue.elder.nodesVisited).toEqual(['start', 'offer', 'accept']);
    expect(data.dialogue.elder.chosen.map((c) => c.choiceIndex)).toEqual([0]);
    expect(data.dialogue.elder.chosen[0]?.choiceText).toBe('愿往！');
    expect(data.dialogue.herbalist.nodesVisited).toEqual(['start', 'advice']);
    expect(data.dialogue.herbalist.choiceScreens[0]?.choices.map((c) => [c.id, c.enabled])).toEqual([
      ['ask', true],
      ['ask-elder', true],
      ['ask-reward', false],
      ['leave', true],
    ]);
    expect(data.dialogue.herbalist.chosen.map((c) => c.choiceIndex)).toEqual([0]);

    expect(data.quests.accepted.questId).toBe('bandit-trouble');
    expect(data.quests.accepted.status).toBe('active');
    expect(data.quests.accepted.progress['defeat-bandit']).toBe(0);
    expect(data.quests.afterCombat.progress['defeat-bandit']).toBe(1);
    expect(data.quests.afterCombat.ready).toBe(false);
    expect(data.quests.afterHerbalist.progress['consult-herbalist']).toBe(1);
    expect(data.quests.afterHerbalist.ready).toBe(true);
    expect(data.quests.turnedIn.completed).toBe(true);
    expect(data.quests.turnedIn.reward?.gold).toBe(40);
    expect(data.quests.turnedIn.reward?.items).toEqual([{ itemId: 'jade-pendant', quantity: 1 }]);
    expect(data.quests.turnedInRepeat.completed).toBe(false);
    expect(data.quests.turnedInRepeat.reward).toBeNull();

    expect(data.combat.encounterId).toBe('bandit-camp');
    expect(data.combat.enemyId).toBe('bandit');
    expect(data.combat.order).toEqual(['hero', 'bandit-camp']);
    expect(data.combat.rounds).toBe(6);
    expect(data.combat.status).toBe('victory');
    expect(data.combat.playerHp).toBe(42);
    expect(data.combat.playerMp).toBe(18);
    expect(data.combat.actions).toHaveLength(11);
    expect(data.combat.actions[0]).toMatchObject({ round: 1, actorId: 'hero', actionType: 'skill' });
    expect(data.combat.actions.map((action) => action.actionType)).toContain('defend');
    expect(data.combat.actions.map((action) => action.actionType)).toContain('item');
    expect(data.combat.log.some((event) => event.type === 'combat_end')).toBe(true);

    expect(data.rewards.combat).toEqual({
      exp: 50,
      gold: 30,
      items: [
        { itemId: 'iron-sword', quantity: 1 },
        { itemId: 'healing-salve', quantity: 2 },
      ],
    });
    expect(data.rewards.quest).toEqual({
      exp: 60,
      gold: 40,
      items: [{ itemId: 'jade-pendant', quantity: 1 }],
    });

    expect(data.equipment.equipped.map((entry) => [entry.slot, entry.itemId])).toEqual([
      ['weapon', 'iron-sword'],
      ['armor', 'cloth-robe'],
      ['accessory', 'jade-pendant'],
    ]);
    expect(data.equipment.stats).toEqual({ maxHp: 75, maxMp: 33, attack: 17, defense: 7, speed: 11 });

    expect(data.save.version).toBe(1);
    expect(data.save.byteLength).toBe(Buffer.byteLength(data.save.json, 'utf8'));
    expect(data.save.byteLength).toBe(815);
    expect(data.save.byteLength).toBeGreaterThan(500);
    expect(data.save.roundTripEqual).toBe(true);
    expect(data.save.loadedStateMatches).toBe(true);
    const saved = JSON.parse(data.save.json) as {
      version: number;
      mapId: string;
      position: { x: number; y: number };
      player: { id: string; level: number; exp: number; gold: number; equipment: Record<string, string> };
      quests: { quests: Record<string, { status: string; rewardClaimed: boolean }> };
    };
    expect(saved.version).toBe(1);
    expect(saved.mapId).toBe('village');
    expect(saved.position).toEqual({ x: 3, y: 2 });
    expect(saved.player.id).toBe('hero');
    expect(saved.player.level).toBe(2);
    expect(saved.player.exp).toBe(10);
    expect(saved.player.gold).toBe(80);
    expect(saved.player.equipment).toEqual({
      weapon: 'iron-sword',
      armor: 'cloth-robe',
      accessory: 'jade-pendant',
    });
    expect(saved.quests.quests['bandit-trouble']?.status).toBe('completed');
    expect(saved.quests.quests['bandit-trouble']?.rewardClaimed).toBe(true);

    expect(data.postLoad.questStatus).toBe('completed');
    expect(data.postLoad.acceptedQuestId).toBe('herb-run');
    expect(data.postLoad.acceptedStatus).toBe('active');
    expect(data.postLoad.questCompleted).toBe(true);
    expect(data.postLoad.rewardClaimed).toBe(true);
    expect(data.postLoad.moveToHerbField.steps).toHaveLength(6);
    expect(data.postLoad.moveToHerbField.arrived).toBe(true);
    expect(data.postLoad.moveToHerbField.reachedMarkers.map((m) => m.id)).toEqual(['herb-field']);
    expect(data.postLoad.repeatTurnIn.completed).toBe(false);
    expect(data.postLoad.repeatTurnIn.reward).toBeNull();
    expect(data.postLoad.player).toMatchObject({ level: 2, exp: 30, hp: 70, mp: 28 });
    expect(data.postLoad.gold).toBe(95);

    expect(data.finalState.mapId).toBe('village');
    expect(data.finalState.position).toEqual({ x: 0, y: 5 });
    expect(data.finalState.worldFlags['defeated:bandit-camp']).toBe(true);
    expect(data.finalState.quests.quests['bandit-trouble']?.status).toBe('completed');
    expect(data.finalState.quests.quests['herb-run']?.status).toBe('completed');
    expect(data.finalState.quests.quests['herb-run']?.rewardClaimed).toBe(true);
    expect(data.finalState.player.level).toBe(2);
    expect(data.finalState.player.gold).toBe(95);
    expect(data.finalState.player.equipment).toEqual({
      weapon: 'iron-sword',
      armor: 'cloth-robe',
      accessory: 'jade-pendant',
    });
    expect(data.finalState.inventory.slots).toContainEqual({ itemId: 'qi-pill', quantity: 1 });
    expect(typeof data.finalState.rngState).toBe('number');
  });

  test('默认人类可读摘要退出码 0、确定性且包含关键流程行', () => {
    const first = runExample();
    const second = runExample();
    expect(first.exitCode).toBe(0);
    expect(first.stderr).toBe('');
    expect(first.stdout).toBe(second.stdout);
    const lines = first.stdout.trimEnd().split('\n');
    expect(lines[0]).toBe('Wuxia RPG Headless Scenario');
    expect(first.stdout).toContain('seed: 20261216');
    expect(first.stdout).toContain('move to elder: steps=5 arrived=true pos=(3, 2)');
    expect(first.stdout).toContain('elder dialogue: nodes=start -> offer -> accept choice="愿往！"');
    expect(first.stdout).toContain('move to bandit: steps=4 reached=bandit-camp');
    expect(first.stdout).toContain('combat: order=hero -> bandit-camp rounds=6 status=victory hp=42');
    expect(first.stdout).toContain('combat rewards: exp=50 gold=30 items=iron-swordx1, healing-salvex2');
    expect(first.stdout).toContain(
      'herbalist dialogue: nodes=start -> advice choices=ask:on ask-elder:on ask-reward:off leave:on',
    );
    expect(first.stdout).toContain(
      'quest turn-in: bandit-trouble completed=true rewardGold=40 repeatReward=none',
    );
    expect(first.stdout).toContain('weapon=iron-sword, armor=cloth-robe, accessory=jade-pendant');
    expect(first.stdout).toContain('save: version=1 bytes=815 roundTrip=true loadedMatch=true');
    expect(first.stdout).toContain(
      'post-load: quest=completed accepted=active moveSteps=6 reached=herb-field rewardClaimed=true',
    );
    expect(first.stdout).toContain('post-load player: level=2 exp=30 gold=95 hp=70 mp=28');
    expect(first.stdout).not.toContain('/Users/');
  });

  test('未知参数：stderr 报错且退出码非 0', () => {
    const run = runExample(['--unknown-option']);
    expect(run.exitCode).toBe(1);
    expect(run.stdout).toBe('');
    expect(run.stderr).toContain('rpg-headless failed');
    expect(run.stderr).toContain('unknown option: --unknown-option');
    expect(run.stderr).not.toContain('/Users/');
  });
});
