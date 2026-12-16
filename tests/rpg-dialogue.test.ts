import { describe, expect, test } from 'bun:test';

import { EngineError, isEngineError } from '../packages/core/src/index';
import {
  DialogueSession,
  applyVariableEffect,
  createDialogueVariables,
  evaluateDialogueCondition,
  serializeDialogueVariables,
  validateDialogueCondition,
  validateDialogueEffect,
  validateDialogueGraph,
  validateDialogueVariables,
} from '../packages/rpg/src/index';
import type { DialogueCondition, DialogueEffect, DialogueGraphDef, DialogueVariables } from '../packages/rpg/src/index';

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

function baseGraph(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'test-dialogue',
    start: 'start',
    textSpeedMs: 10,
    nodes: [
      { id: 'start', speaker: '甲', text: '你好世界', next: 'choice' },
      {
        id: 'choice',
        speaker: '乙',
        text: '选择吧',
        choices: [
          { id: 'yes', text: '是', next: 'accept' },
          {
            id: 'secret',
            text: '秘密',
            condition: { type: 'flag', key: 'unlocked', value: true },
            effects: [{ type: 'setVar', key: 'picked', value: 'secret' }],
            next: 'accept',
          },
          { id: 'no', text: '否', next: null },
        ],
      },
      {
        id: 'accept',
        speaker: '甲',
        text: '好',
        onEnter: [
          { type: 'setFlag', key: 'agreed', value: true },
          { type: 'addVar', key: 'count', amount: 2 },
        ],
        end: true,
      },
    ],
    ...overrides,
  };
}

function graph(): DialogueGraphDef {
  return validateDialogueGraph(baseGraph());
}

describe('对话图与数据校验', () => {
  test('合法对话图解析与规范化', () => {
    const g = graph();
    expect(g.id).toBe('test-dialogue');
    expect(g.start).toBe('start');
    expect(g.textSpeedMs).toBe(10);
    expect(g.nodes).toHaveLength(3);
    expect(g.nodes[1]?.choices?.[1]?.condition).toEqual({ type: 'flag', key: 'unlocked', value: true });
  });

  test('顶层/节点/选项结构错误矩阵', () => {
    expectInvalid(() => validateDialogueGraph(null), 'dialogue');
    expectInvalid(() => validateDialogueGraph(baseGraph({ id: 'Bad Id' })), 'dialogue.id');
    expectInvalid(() => validateDialogueGraph(baseGraph({ start: 'missing' })), 'dialogue.start');
    expectInvalid(() => validateDialogueGraph(baseGraph({ textSpeedMs: 0 })), 'dialogue.textSpeedMs');
    expectInvalid(() => validateDialogueGraph(baseGraph({ textSpeedMs: 'fast' })), 'dialogue.textSpeedMs');
    expectInvalid(() => validateDialogueGraph(baseGraph({ nodes: [] })), 'dialogue.nodes');
    expectInvalid(() => validateDialogueGraph(baseGraph({ extra: 1 })), 'dialogue.extra');
    const dupNodes = baseGraph({
      nodes: [
        { id: 'start', speaker: '甲', text: 'a' },
        { id: 'start', speaker: '乙', text: 'b' },
      ],
    });
    expectInvalid(() => validateDialogueGraph(dupNodes), 'dialogue.nodes[1].id');
    const missingNext = baseGraph({
      nodes: [{ id: 'start', speaker: '甲', text: 'a', next: 'missing' }],
    });
    expectInvalid(() => validateDialogueGraph(missingNext), 'dialogue.nodes[0].next');
    const choiceWithNext = baseGraph({
      nodes: [
        {
          id: 'start',
          speaker: '甲',
          text: 'a',
          next: 'end',
          choices: [{ text: 'x', next: null }],
        },
        { id: 'end', speaker: '甲', text: 'b' },
      ],
    });
    expectInvalid(() => validateDialogueGraph(choiceWithNext), 'dialogue.nodes[0].next');
    const choiceWithEnd = baseGraph({
      nodes: [
        {
          id: 'start',
          speaker: '甲',
          text: 'a',
          end: true,
          choices: [{ text: 'x', next: null }],
        },
      ],
    });
    expectInvalid(() => validateDialogueGraph(choiceWithEnd), 'dialogue.nodes[0]');
    const dupChoice = baseGraph({
      nodes: [
        {
          id: 'start',
          speaker: '甲',
          text: 'a',
          choices: [
            { id: 'c', text: 'x', next: null },
            { id: 'c', text: 'y', next: null },
          ],
        },
      ],
    });
    expectInvalid(() => validateDialogueGraph(dupChoice), 'dialogue.nodes[0].choices[1].id');
    const badChoiceNext = baseGraph({
      nodes: [
        { id: 'start', speaker: '甲', text: 'a', choices: [{ text: 'x', next: 'missing' }] },
      ],
    });
    expectInvalid(() => validateDialogueGraph(badChoiceNext), 'dialogue.nodes[0].choices[0].next');
    expectInvalid(
      () => validateDialogueGraph(baseGraph({ nodes: [{ id: 'start', speaker: '', text: 'a' }] })),
      'dialogue.nodes[0].speaker',
    );
    expectInvalid(
      () => validateDialogueGraph(baseGraph({ nodes: [{ id: 'start', speaker: '甲', text: '' }] })),
      'dialogue.nodes[0].text',
    );
  });

  test('条件与效果校验（未知操作拒绝）', () => {
    expectInvalid(() => validateDialogueCondition(null), 'condition');
    expectInvalid(() => validateDialogueCondition({ type: 'magic' }), 'condition');
    expectInvalid(() => validateDialogueCondition({ type: 'flag', key: '' }), 'condition.key');
    expectInvalid(() => validateDialogueCondition({ type: 'flag', key: 'k', value: 'yes' }), 'condition.value');
    expectInvalid(() => validateDialogueCondition({ type: 'var', key: 'k', op: 'startsWith', value: 1 }), 'condition.op');
    expectInvalid(() => validateDialogueCondition({ type: 'var', key: 'k', op: 'eq', value: {} }), 'condition.value');
    expectInvalid(() => validateDialogueCondition({ type: 'hasItem', itemId: 'Bad Id' }), 'condition.itemId');
    expectInvalid(() => validateDialogueCondition({ type: 'hasItem', itemId: 'x', count: 0 }), 'condition.count');
    expectInvalid(() => validateDialogueCondition({ type: 'quest', questId: 'q', status: 'unknown' }), 'condition.status');
    expectInvalid(() => validateDialogueCondition({ type: 'gold', op: 'eq', value: -1 }), 'condition.value');
    expectInvalid(() => validateDialogueCondition({ type: 'allOf', conditions: 'x' }), 'condition.conditions');
    expectInvalid(() => validateDialogueCondition({ type: 'not', condition: null }), 'condition.condition');

    expectInvalid(() => validateDialogueEffect(null), 'effect');
    expectInvalid(() => validateDialogueEffect({ type: 'teleport' }), 'effect');
    expectInvalid(() => validateDialogueEffect({ type: 'setFlag', key: 'k' }), 'effect.value');
    expectInvalid(() => validateDialogueEffect({ type: 'addVar', key: 'k', amount: 0 }), 'effect.amount');
    expectInvalid(() => validateDialogueEffect({ type: 'addGold', amount: 0 }), 'effect.amount');
    expectInvalid(() => validateDialogueEffect({ type: 'giveItem', itemId: 'x', quantity: 0 }), 'effect.quantity');
    expectInvalid(() => validateDialogueEffect({ type: 'startQuest', questId: 'Bad' }), 'effect.questId');
    expectInvalid(() => validateDialogueEffect({ type: 'setFlag', key: 'k', value: true, extra: 1 }), 'effect.extra');
  });

  test('validateDialogueVariables 与序列化', () => {
    const vars: DialogueVariables = { flags: { a: true }, vars: { n: 2, s: 'x', b: false } };
    expect(validateDialogueVariables(vars)).toEqual(vars);
    const serialized = serializeDialogueVariables(vars);
    expect(serialized).toBe('{"flags":{"a":true},"vars":{"b":false,"n":2,"s":"x"}}');
    expectInvalid(() => validateDialogueVariables({ flags: { a: 1 }, vars: {} }), 'dialogue.flags.a');
    expectInvalid(() => validateDialogueVariables({ flags: {}, vars: { n: Number.NaN } }), 'dialogue.vars.n');
    expectInvalid(() => validateDialogueVariables({ flags: {} }), 'dialogue.vars');
    expectInvalid(() => validateDialogueVariables({ flags: {}, vars: {}, extra: 1 }), 'dialogue.extra');
  });
});

describe('对话条件求值与变量效果', () => {
  const vars: DialogueVariables = {
    flags: { unlocked: true, hidden: false },
    vars: { rep: 5, name: 'hero', ok: true },
  };
  const ctx = {
    variables: vars,
    getItemCount: (id: string) => (id === 'potion' ? 2 : 0),
    getQuestStatus: (id: string) => (id === 'q1' ? ('active' as const) : id === 'q2' ? ('completed' as const) : ('inactive' as const)),
    isQuestReady: (id: string) => id === 'q1',
    getGold: () => 50,
  };

  test('flag / var 比较（数值/字符串/布尔/缺失）', () => {
    expect(evaluateDialogueCondition({ type: 'flag', key: 'unlocked' }, ctx)).toBe(true);
    expect(evaluateDialogueCondition({ type: 'flag', key: 'hidden', value: false }, ctx)).toBe(true);
    expect(evaluateDialogueCondition({ type: 'flag', key: 'missing' }, ctx)).toBe(false);
    expect(evaluateDialogueCondition({ type: 'flag', key: 'missing', value: false }, ctx)).toBe(true);
    expect(evaluateDialogueCondition({ type: 'var', key: 'rep', op: 'eq', value: 5 }, ctx)).toBe(true);
    expect(evaluateDialogueCondition({ type: 'var', key: 'rep', op: 'gt', value: 4 }, ctx)).toBe(true);
    expect(evaluateDialogueCondition({ type: 'var', key: 'rep', op: 'lt', value: 5 }, ctx)).toBe(false);
    expect(evaluateDialogueCondition({ type: 'var', key: 'name', op: 'eq', value: 'hero' }, ctx)).toBe(true);
    expect(evaluateDialogueCondition({ type: 'var', key: 'name', op: 'ne', value: 'villain' }, ctx)).toBe(true);
    expect(evaluateDialogueCondition({ type: 'var', key: 'name', op: 'gt', value: 'a' }, ctx)).toBe(false);
    expect(evaluateDialogueCondition({ type: 'var', key: 'ok', op: 'eq', value: true }, ctx)).toBe(true);
    expect(evaluateDialogueCondition({ type: 'var', key: 'missing', op: 'ne', value: 1 }, ctx)).toBe(false);
  });

  test('hasItem / quest / questReady / gold', () => {
    expect(evaluateDialogueCondition({ type: 'hasItem', itemId: 'potion' }, ctx)).toBe(true);
    expect(evaluateDialogueCondition({ type: 'hasItem', itemId: 'potion', count: 2 }, ctx)).toBe(true);
    expect(evaluateDialogueCondition({ type: 'hasItem', itemId: 'potion', count: 3 }, ctx)).toBe(false);
    expect(evaluateDialogueCondition({ type: 'hasItem', itemId: 'other' }, ctx)).toBe(false);
    expect(evaluateDialogueCondition({ type: 'quest', questId: 'q1' }, ctx)).toBe(true);
    expect(evaluateDialogueCondition({ type: 'quest', questId: 'q2', status: 'completed' }, ctx)).toBe(true);
    expect(evaluateDialogueCondition({ type: 'quest', questId: 'q3', status: 'inactive' }, ctx)).toBe(true);
    expect(evaluateDialogueCondition({ type: 'questReady', questId: 'q1' }, ctx)).toBe(true);
    expect(evaluateDialogueCondition({ type: 'questReady', questId: 'q2' }, ctx)).toBe(false);
    expect(evaluateDialogueCondition({ type: 'gold', op: 'gte', value: 50 }, ctx)).toBe(true);
    expect(evaluateDialogueCondition({ type: 'gold', op: 'lt', value: 50 }, ctx)).toBe(false);
  });

  test('all / any / not 组合与未知条件拒绝', () => {
    const cond: DialogueCondition = {
      type: 'allOf',
      conditions: [
        { type: 'flag', key: 'unlocked' },
        { type: 'anyOf', conditions: [{ type: 'gold', op: 'gt', value: 100 }, { type: 'hasItem', itemId: 'potion' }] },
        { type: 'not', condition: { type: 'flag', key: 'hidden', value: true } },
      ],
    };
    expect(evaluateDialogueCondition(cond, ctx)).toBe(true);
    expect(evaluateDialogueCondition({ type: 'anyOf', conditions: [] }, ctx)).toBe(false);
    expect(evaluateDialogueCondition({ type: 'allOf', conditions: [] }, ctx)).toBe(true);
    expectInvalid(
      () => evaluateDialogueCondition({ type: 'unknown' } as unknown as DialogueCondition, ctx),
      'condition',
    );
  });

  test('applyVariableEffect：setFlag / setVar / addVar / 非变量效果', () => {
    const v = createDialogueVariables();
    expect(applyVariableEffect({ type: 'setFlag', key: 'a', value: true }, v)).toBe(true);
    expect(v.flags['a']).toBe(true);
    expect(applyVariableEffect({ type: 'setVar', key: 'x', value: 'y' }, v)).toBe(true);
    expect(v.vars['x']).toBe('y');
    expect(applyVariableEffect({ type: 'addVar', key: 'n', amount: 3 }, v)).toBe(true);
    expect(v.vars['n']).toBe(3);
    expect(applyVariableEffect({ type: 'addVar', key: 'n', amount: -1 }, v)).toBe(true);
    expect(v.vars['n']).toBe(2);
    expect(applyVariableEffect({ type: 'giveItem', itemId: 'x', quantity: 1 }, v)).toBe(false);
    expectCode(() => applyVariableEffect({ type: 'addVar', key: 'x', amount: 1 }, v), 'INVALID_STATE');
  });
});

describe('DialogueSession：打字机、分支与效果', () => {
  test('打字机按毫秒固定步进；skip 立即完成', () => {
    const session = new DialogueSession(graph(), { variables: createDialogueVariables() });
    let view = session.view();
    expect(view.nodeId).toBe('start');
    expect(view.visibleChars).toBe(0);
    expect(view.visibleText).toBe('');
    expect(view.textComplete).toBe(false);
    view = session.advance(15);
    expect(view.visibleChars).toBe(1);
    expect(view.visibleText).toBe('你');
    expect(view.textComplete).toBe(false);
    view = session.advance(24);
    expect(view.visibleChars).toBe(3);
    view = session.advance(1);
    expect(view.visibleChars).toBe(4);
    expect(view.visibleText).toBe('你好世界');
    expect(view.textComplete).toBe(true);
    expect(view.nodeId).toBe('start');
    // 文本已完整，下一次 advance 进入下一节点
    view = session.advance(0);
    expect(view.nodeId).toBe('choice');
    expect(view.visibleChars).toBe(0);
    view = session.skip();
    expect(view.visibleChars).toBe(3);
    expect(view.textComplete).toBe(true);
    expectInvalid(() => session.advance(-1), 'deltaMs');
    expectInvalid(() => session.advance(Number.NaN), 'deltaMs');
  });

  test('选项条件求值：不可选分支被禁用；无效选择拒绝且状态不变', () => {
    const session = new DialogueSession(graph(), { variables: createDialogueVariables() });
    session.advance(1000);
    let view = session.advance(0);
    view = session.skip();
    expect(view.awaitingChoice).toBe(true);
    expect(view.choices.map((choice) => [choice.id, choice.enabled])).toEqual([
      ['yes', true],
      ['secret', false],
      ['no', true],
    ]);
    const before = session.serialize();
    expectInvalid(() => session.choose(1), 'choice[1]');
    expectInvalid(() => session.choose(9), 'choiceIndex');
    expectInvalid(() => session.choose(-1), 'choiceIndex');
    expectInvalid(() => session.choose(1.5), 'choiceIndex');
    expect(session.serialize()).toEqual(before);
    expect(session.currentNodeId).toBe('choice');
  });

  test('文本未显示完整时 choose 抛 INVALID_STATE', () => {
    const session = new DialogueSession(graph(), { variables: createDialogueVariables() });
    session.advance(1000);
    session.advance(0); // choice node
    expectCode(() => session.choose(0), 'INVALID_STATE');
    expect(session.currentNodeId).toBe('choice');
  });

  test('选择分支 → onEnter 效果 → 结束结果与历史', () => {
    const vars = createDialogueVariables();
    const session = new DialogueSession(graph(), { variables: vars });
    session.advance(1000);
    session.advance(0);
    session.skip();
    let view = session.choose(0);
    expect(view.nodeId).toBe('accept');
    expect(session.variables.flags['agreed']).toBe(true);
    expect(session.variables.vars['count']).toBe(2);
    expect(view.text).toBe('好');
    expect(view.visibleChars).toBe(0);
    view = session.skip();
    expect(view.finished).toBe(false);
    view = session.advance(0);
    expect(view.finished).toBe(true);
    expect(view.result).toEqual({
      graphId: 'test-dialogue',
      endNodeId: 'accept',
      history: [
        { nodeId: 'start' },
        { nodeId: 'choice', choiceIndex: 0, choiceId: 'yes', choiceText: '是' },
        { nodeId: 'accept' },
      ],
    });
    expect(session.isFinished).toBe(true);
    expectCode(() => session.advance(0), 'INVALID_STATE');
    expectCode(() => session.skip(), 'INVALID_STATE');
    expectCode(() => session.choose(0), 'INVALID_STATE');
  });

  test('选择 next=null 立即结束；node 无 choices 且非 end 时走 next 或结束', () => {
    const g = validateDialogueGraph({
      id: 't',
      start: 's',
      textSpeedMs: 1,
      nodes: [
        {
          id: 's',
          speaker: '甲',
          text: 'ab',
          choices: [
            { id: 'end', text: '结束', next: null },
            { id: 'to', text: '下一节点', next: 'n' },
          ],
        },
        { id: 'n', speaker: '乙', text: 'c' },
      ],
    });
    const s1 = new DialogueSession(g, { variables: createDialogueVariables() });
    s1.skip();
    let view = s1.choose(0);
    expect(view.finished).toBe(true);
    expect(view.result?.endNodeId).toBe('s');
    expect(s1.serialize().endedNodeId).toBe('s');

    const s2 = new DialogueSession(g, { variables: createDialogueVariables() });
    s2.skip();
    view = s2.choose(1);
    expect(view.nodeId).toBe('n');
    s2.skip();
    view = s2.advance(0);
    expect(view.finished).toBe(true);
    expect(view.result?.endNodeId).toBe('n');
  });

  test('选项效果执行（自定义 host.evaluateCondition 与 applyEffects）', () => {
    const vars = createDialogueVariables();
    vars.flags['unlocked'] = true;
    const applied: DialogueEffect[] = [];
    let evaluated = 0;
    const session = new DialogueSession(graph(), {
      host: {
        variables: vars,
        applyEffects: (effects) => {
          for (const effect of effects) {
            applied.push(effect);
            applyVariableEffect(effect, vars);
          }
        },
        evaluateCondition: (condition) => {
          evaluated += 1;
          return evaluateDialogueCondition(condition, { variables: vars });
        },
      },
    });
    session.advance(1000);
    session.advance(0);
    const view = session.skip();
    expect(evaluated).toBeGreaterThan(0);
    expect(view.choices[1]?.enabled).toBe(true);
    const after = session.choose(1);
    expect(after.nodeId).toBe('accept');
    expect(applied).toEqual([
      { type: 'setVar', key: 'picked', value: 'secret' },
      { type: 'setFlag', key: 'agreed', value: true },
      { type: 'addVar', key: 'count', amount: 2 },
    ]);
    expect(vars.vars['picked']).toBe('secret');
    expect(vars.flags['agreed']).toBe(true);
  });

  test('默认 host 遇到状态型效果抛 INVALID_STATE（需要 applyEffects）', () => {
    const g = validateDialogueGraph({
      id: 'stateful',
      start: 's',
      nodes: [
        {
          id: 's',
          speaker: '甲',
          text: '拿好',
          onEnter: [{ type: 'giveItem', itemId: 'potion', quantity: 1 }],
          end: true,
        },
      ],
    });
    expectCode(() => new DialogueSession(g, { variables: createDialogueVariables() }), 'INVALID_STATE');
  });

  test('onEnter 效果在进入节点时只执行一次；goto 到相同节点不重复', () => {
    let effectCalls = 0;
    const vars = createDialogueVariables();
    const g = validateDialogueGraph({
      id: 'onenter',
      start: 's',
      textSpeedMs: 1,
      nodes: [
        {
          id: 's',
          speaker: '甲',
          text: 'a',
          onEnter: [{ type: 'addVar', key: 'n', amount: 1 }],
          next: 's2',
        },
        { id: 's2', speaker: '甲', text: 'b', end: true },
      ],
    });
    const session = new DialogueSession(g, {
      host: {
        variables: vars,
        applyEffects: (effects) => {
          effectCalls += effects.length;
          for (const effect of effects) applyVariableEffect(effect, vars);
        },
      },
    });
    expect(effectCalls).toBe(1);
    expect(vars.vars['n']).toBe(1);
    session.skip();
    session.advance(0);
    expect(session.currentNodeId).toBe('s2');
    expect(effectCalls).toBe(1);
    expect(vars.vars['n']).toBe(1);
  });

  test('choose 在非选项节点抛 INVALID_STATE', () => {
    const session = new DialogueSession(graph(), { variables: createDialogueVariables() });
    expectCode(() => session.choose(0), 'INVALID_STATE');
  });

  test('序列化与恢复继续一致', () => {
    const vars = createDialogueVariables();
    const session = new DialogueSession(graph(), { variables: vars });
    session.advance(1000);
    session.advance(0);
    session.skip();
    const snapshot = session.serialize();
    expect(snapshot.graphId).toBe('test-dialogue');
    expect(snapshot.nodeId).toBe('choice');

    const restored = DialogueSession.restore(graph(), snapshot, { variables: createDialogueVariables() });
    expect(restored.serialize()).toEqual(snapshot);
    expect(restored.view().nodeId).toBe('choice');
    expect(restored.view().textComplete).toBe(true);
    const view = restored.choose(0);
    expect(view.nodeId).toBe('accept');
    expect(restored.variables.flags['agreed']).toBe(true);
  });

  test('恢复校验：图不匹配 / 未知节点 / elapsed 越界 / 未知字段 / 未结束字段', () => {
    const g = graph();
    const session = new DialogueSession(g, { variables: createDialogueVariables() });
    const snapshot = session.serialize();
    expectInvalid(() => DialogueSession.restore({ ...g, id: 'other' }, snapshot), 'dialogueSnapshot.graphId');
    expectInvalid(() => DialogueSession.restore(g, { ...snapshot, nodeId: 'missing' }), 'dialogueSnapshot.nodeId');
    expectInvalid(() => DialogueSession.restore(g, { ...snapshot, elapsedMs: -1 }), 'dialogueSnapshot.elapsedMs');
    expectInvalid(
      () => DialogueSession.restore(g, { ...snapshot, elapsedMs: 9999 }),
      'dialogueSnapshot.elapsedMs',
    );
    expectInvalid(() => DialogueSession.restore(g, { ...snapshot, extra: 1 }), 'dialogueSnapshot.extra');
    expectInvalid(
      () => DialogueSession.restore(g, { ...snapshot, finished: true, endedNodeId: null }),
      'dialogueSnapshot.endedNodeId',
    );
    expectInvalid(() => DialogueSession.restore(g, { ...snapshot, history: 'bad' }), 'dialogueSnapshot.history');
    expectInvalid(
      () => DialogueSession.restore(g, { ...snapshot, history: [{ nodeId: 'missing' }] }),
      'dialogueSnapshot.history[0].nodeId',
    );
  });
});
