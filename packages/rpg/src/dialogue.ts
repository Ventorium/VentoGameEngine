/**
 * 数据驱动对话图与 `DialogueSession`。
 *
 * - 类型机文本推进：`advance(deltaMs)` 按固定毫秒/字符推进；`skip()` 立即显示全文。
 * - 非选项节点：文本显示完整后再次 `advance` 才进入下一节点（或结束）。
 * - 选项节点：文本显示完整后才能 `choose(index)`；条件不满足或越界抛 INVALID_ARGUMENT，
 *   状态不变。
 * - 条件/效果完全由数据描述，无动态求值；未知操作在构图/求值时抛 INVALID_ARGUMENT。
 * - 变量与标志存放在注入的 `DialogueHost.variables` 中，可 JSON 序列化/存档。
 */

import { EngineError } from '@ventogame/core';

import type { QuestStatus } from './types';
import {
  assertNoUnknownKeys,
  cloneJson,
  fail,
  isRecord,
  readBoolean,
  readFiniteNumber,
  readId,
  readInteger,
  readKey,
  readString,
} from './validate';

export type DialogueVarValue = number | string | boolean;

export interface DialogueVariables {
  flags: Record<string, boolean>;
  vars: Record<string, DialogueVarValue>;
}

export type DialogueCompareOp = 'eq' | 'ne' | 'gt' | 'gte' | 'lt' | 'lte';

export type DialogueCondition =
  | { readonly type: 'flag'; readonly key: string; readonly value?: boolean }
  | {
      readonly type: 'var';
      readonly key: string;
      readonly op: DialogueCompareOp;
      readonly value: DialogueVarValue;
    }
  | { readonly type: 'hasItem'; readonly itemId: string; readonly count?: number }
  | { readonly type: 'quest'; readonly questId: string; readonly status?: QuestStatus }
  | { readonly type: 'questReady'; readonly questId: string }
  | { readonly type: 'gold'; readonly op: DialogueCompareOp; readonly value: number }
  | { readonly type: 'allOf'; readonly conditions: readonly DialogueCondition[] }
  | { readonly type: 'anyOf'; readonly conditions: readonly DialogueCondition[] }
  | { readonly type: 'not'; readonly condition: DialogueCondition };

export type DialogueEffect =
  | { readonly type: 'setFlag'; readonly key: string; readonly value: boolean }
  | { readonly type: 'setVar'; readonly key: string; readonly value: DialogueVarValue }
  | { readonly type: 'addVar'; readonly key: string; readonly amount: number }
  | { readonly type: 'addGold'; readonly amount: number }
  | { readonly type: 'spendGold'; readonly amount: number }
  | { readonly type: 'giveItem'; readonly itemId: string; readonly quantity: number }
  | { readonly type: 'removeItem'; readonly itemId: string; readonly quantity: number }
  | { readonly type: 'startQuest'; readonly questId: string }
  | { readonly type: 'completeQuest'; readonly questId: string };

export interface DialogueChoiceDef {
  readonly id?: string;
  readonly text: string;
  readonly next?: string | null;
  readonly condition?: DialogueCondition;
  readonly effects?: readonly DialogueEffect[];
}

export interface DialogueNodeDef {
  readonly id: string;
  readonly speaker: string;
  readonly text: string;
  readonly next?: string | null;
  readonly choices?: readonly DialogueChoiceDef[];
  readonly onEnter?: readonly DialogueEffect[];
  readonly end?: boolean;
}

export interface DialogueGraphDef {
  readonly id: string;
  readonly start: string;
  readonly textSpeedMs?: number;
  readonly nodes: readonly DialogueNodeDef[];
}

export interface DialogueConditionContext {
  readonly variables: DialogueVariables;
  readonly getItemCount?: (itemId: string) => number;
  readonly getQuestStatus?: (questId: string) => QuestStatus;
  readonly isQuestReady?: (questId: string) => boolean;
  readonly getGold?: () => number;
}

export interface DialogueHistoryEntry {
  readonly nodeId: string;
  readonly choiceIndex?: number;
  readonly choiceId?: string;
  readonly choiceText?: string;
}

export interface DialogueResult {
  readonly graphId: string;
  readonly endNodeId: string;
  readonly history: readonly DialogueHistoryEntry[];
}

export interface DialogueChoiceView {
  readonly index: number;
  readonly id?: string;
  readonly text: string;
  readonly enabled: boolean;
}

export interface DialogueView {
  readonly graphId: string;
  readonly nodeId: string;
  readonly speaker: string;
  readonly text: string;
  readonly visibleText: string;
  readonly visibleChars: number;
  readonly textComplete: boolean;
  readonly choices: readonly DialogueChoiceView[];
  readonly awaitingChoice: boolean;
  readonly finished: boolean;
  readonly result?: DialogueResult;
}

export interface DialogueHost {
  readonly variables: DialogueVariables;
  applyEffects?: (effects: readonly DialogueEffect[]) => void;
  evaluateCondition?: (condition: DialogueCondition) => boolean;
  getItemCount?: (itemId: string) => number;
  getQuestStatus?: (questId: string) => QuestStatus;
  isQuestReady?: (questId: string) => boolean;
  getGold?: () => number;
}

export interface DialogueSessionOptions {
  readonly host?: DialogueHost;
  readonly variables?: DialogueVariables;
  readonly textSpeedMs?: number;
}

export interface DialogueSessionSnapshot {
  readonly graphId: string;
  readonly nodeId: string;
  readonly elapsedMs: number;
  readonly finished: boolean;
  readonly endedNodeId: string | null;
  readonly history: readonly DialogueHistoryEntry[];
}

const COMPARE_OPS: readonly DialogueCompareOp[] = ['eq', 'ne', 'gt', 'gte', 'lt', 'lte'];
const QUEST_STATUSES: readonly QuestStatus[] = ['inactive', 'active', 'completed', 'failed'];
const CONDITION_TYPES = [
  'flag',
  'var',
  'hasItem',
  'quest',
  'questReady',
  'gold',
  'allOf',
  'anyOf',
  'not',
] as const;
const EFFECT_TYPES = [
  'setFlag',
  'setVar',
  'addVar',
  'addGold',
  'spendGold',
  'giveItem',
  'removeItem',
  'startQuest',
  'completeQuest',
] as const;

function readVarValue(raw: unknown, path: string): DialogueVarValue {
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'string') return readString(raw, path, { allowEmpty: true, maxLength: 4096 });
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  fail(path, 'must be a boolean, finite number or string', 'provide a JSON-serializable var value');
}

function readCompareOp(raw: unknown, path: string): DialogueCompareOp {
  if (typeof raw !== 'string' || !(COMPARE_OPS as readonly string[]).includes(raw)) {
    fail(path, `invalid comparison op "${String(raw)}"`, `allowed ops: ${COMPARE_OPS.join(', ')}`, {
      allowed: [...COMPARE_OPS],
    });
  }
  return raw as DialogueCompareOp;
}

export function validateDialogueCondition(raw: unknown, path = 'condition'): DialogueCondition {
  if (!isRecord(raw)) {
    fail(path, 'condition must be an object', 'provide a dialogue condition object');
  }
  const type = raw['type'];
  if (typeof type !== 'string' || !(CONDITION_TYPES as readonly string[]).includes(type)) {
    fail(path, `unknown condition type "${String(type)}"`, `allowed types: ${CONDITION_TYPES.join(', ')}`, {
      allowed: [...CONDITION_TYPES],
    });
  }
  switch (type) {
    case 'flag': {
      assertNoUnknownKeys(raw, ['type', 'key', 'value'], path);
      const key = readKey(raw['key'], `${path}.key`);
      const value = raw['value'] === undefined ? true : readBoolean(raw['value'], `${path}.value`);
      return { type: 'flag', key, value };
    }
    case 'var': {
      assertNoUnknownKeys(raw, ['type', 'key', 'op', 'value'], path);
      return {
        type: 'var',
        key: readKey(raw['key'], `${path}.key`),
        op: readCompareOp(raw['op'], `${path}.op`),
        value: readVarValue(raw['value'], `${path}.value`),
      };
    }
    case 'hasItem': {
      assertNoUnknownKeys(raw, ['type', 'itemId', 'count'], path);
      const itemId = readId(raw['itemId'], `${path}.itemId`);
      const count = raw['count'] === undefined ? 1 : readInteger(raw['count'], `${path}.count`, 1, 9999);
      return { type: 'hasItem', itemId, count };
    }
    case 'quest': {
      assertNoUnknownKeys(raw, ['type', 'questId', 'status'], path);
      const questId = readId(raw['questId'], `${path}.questId`);
      if (raw['status'] === undefined) return { type: 'quest', questId };
      if (typeof raw['status'] !== 'string' || !(QUEST_STATUSES as readonly string[]).includes(raw['status'])) {
        fail(
          `${path}.status`,
          `invalid quest status "${String(raw['status'])}"`,
          `allowed statuses: ${QUEST_STATUSES.join(', ')}`,
        );
      }
      return { type: 'quest', questId, status: raw['status'] as QuestStatus };
    }
    case 'questReady': {
      assertNoUnknownKeys(raw, ['type', 'questId'], path);
      return { type: 'questReady', questId: readId(raw['questId'], `${path}.questId`) };
    }
    case 'gold': {
      assertNoUnknownKeys(raw, ['type', 'op', 'value'], path);
      return {
        type: 'gold',
        op: readCompareOp(raw['op'], `${path}.op`),
        value: readInteger(raw['value'], `${path}.value`, 0, 9_999_999),
      };
    }
    case 'allOf':
    case 'anyOf': {
      assertNoUnknownKeys(raw, ['type', 'conditions'], path);
      if (!Array.isArray(raw['conditions'])) {
        fail(`${path}.conditions`, 'must be an array of conditions', 'provide a conditions array');
      }
      const conditions = raw['conditions'].map((entry, index) =>
        validateDialogueCondition(entry, `${path}.conditions[${index}]`),
      );
      return { type, conditions };
    }
    case 'not': {
      assertNoUnknownKeys(raw, ['type', 'condition'], path);
      return { type: 'not', condition: validateDialogueCondition(raw['condition'], `${path}.condition`) };
    }
    default:
      fail(path, `unknown condition type "${type}"`, `allowed types: ${CONDITION_TYPES.join(', ')}`);
  }
}

export function validateDialogueEffect(raw: unknown, path = 'effect'): DialogueEffect {
  if (!isRecord(raw)) {
    fail(path, 'effect must be an object', 'provide a dialogue effect object');
  }
  const type = raw['type'];
  if (typeof type !== 'string' || !(EFFECT_TYPES as readonly string[]).includes(type)) {
    fail(path, `unknown effect type "${String(type)}"`, `allowed types: ${EFFECT_TYPES.join(', ')}`, {
      allowed: [...EFFECT_TYPES],
    });
  }
  switch (type) {
    case 'setFlag': {
      assertNoUnknownKeys(raw, ['type', 'key', 'value'], path);
      return {
        type: 'setFlag',
        key: readKey(raw['key'], `${path}.key`),
        value: readBoolean(raw['value'], `${path}.value`),
      };
    }
    case 'setVar': {
      assertNoUnknownKeys(raw, ['type', 'key', 'value'], path);
      return {
        type: 'setVar',
        key: readKey(raw['key'], `${path}.key`),
        value: readVarValue(raw['value'], `${path}.value`),
      };
    }
    case 'addVar': {
      assertNoUnknownKeys(raw, ['type', 'key', 'amount'], path);
      const amount = readInteger(raw['amount'], `${path}.amount`, -9_999_999, 9_999_999);
      if (amount === 0) fail(`${path}.amount`, 'must not be 0', 'provide a non-zero integer amount');
      return { type: 'addVar', key: readKey(raw['key'], `${path}.key`), amount };
    }
    case 'addGold':
    case 'spendGold': {
      assertNoUnknownKeys(raw, ['type', 'amount'], path);
      return {
        type,
        amount: readInteger(raw['amount'], `${path}.amount`, 1, 9_999_999),
      };
    }
    case 'giveItem':
    case 'removeItem': {
      assertNoUnknownKeys(raw, ['type', 'itemId', 'quantity'], path);
      return {
        type,
        itemId: readId(raw['itemId'], `${path}.itemId`),
        quantity: readInteger(raw['quantity'], `${path}.quantity`, 1, 9999),
      };
    }
    case 'startQuest':
    case 'completeQuest': {
      assertNoUnknownKeys(raw, ['type', 'questId'], path);
      return { type, questId: readId(raw['questId'], `${path}.questId`) };
    }
    default:
      fail(path, `unknown effect type "${type}"`, `allowed types: ${EFFECT_TYPES.join(', ')}`);
  }
}

function validateEffectList(raw: unknown, path: string): DialogueEffect[] {
  if (!Array.isArray(raw)) {
    fail(path, 'must be an array of effects', 'provide an effects array');
  }
  return raw.map((entry, index) => validateDialogueEffect(entry, `${path}[${index}]`));
}

export function validateDialogueGraph(raw: unknown, path = 'dialogue'): DialogueGraphDef {
  if (!isRecord(raw)) {
    fail(path, 'dialogue graph must be an object', 'provide { id, start, nodes }');
  }
  assertNoUnknownKeys(raw, ['id', 'start', 'textSpeedMs', 'nodes'], path);
  const id = readId(raw['id'], `${path}.id`);
  const start = readId(raw['start'], `${path}.start`);
  let textSpeedMs: number | undefined;
  if (raw['textSpeedMs'] !== undefined) {
    textSpeedMs = readFiniteNumber(raw['textSpeedMs'], `${path}.textSpeedMs`, {
      min: 0,
      exclusiveMin: true,
      max: 10_000,
    });
  }
  if (!Array.isArray(raw['nodes']) || raw['nodes'].length === 0) {
    fail(`${path}.nodes`, 'must be a non-empty array of nodes', 'define at least one dialogue node');
  }

  interface RawNode {
    readonly node: DialogueNodeDef;
    readonly nodePath: string;
  }
  const nodes: DialogueNodeDef[] = [];
  const nodeIds = new Set<string>();
  const rawNodes: RawNode[] = [];

  for (let i = 0; i < raw['nodes'].length; i += 1) {
    const nodePath = `${path}.nodes[${i}]`;
    const nodeRaw = raw['nodes'][i];
    if (!isRecord(nodeRaw)) {
      fail(nodePath, 'node must be an object', 'provide a dialogue node definition');
    }
    assertNoUnknownKeys(nodeRaw, ['id', 'speaker', 'text', 'next', 'choices', 'onEnter', 'end'], nodePath);
    const nodeId = readId(nodeRaw['id'], `${nodePath}.id`);
    if (nodeIds.has(nodeId)) {
      fail(`${nodePath}.id`, `duplicate node id "${nodeId}"`, 'use unique dialogue node ids');
    }
    nodeIds.add(nodeId);
    const speaker = readString(nodeRaw['speaker'], `${nodePath}.speaker`, { maxLength: 64 });
    const text = readString(nodeRaw['text'], `${nodePath}.text`, { maxLength: 2000 });
    const end = nodeRaw['end'] === undefined ? undefined : readBoolean(nodeRaw['end'], `${nodePath}.end`);
    let next: string | null | undefined;
    if (nodeRaw['next'] !== undefined) {
      next = nodeRaw['next'] === null ? null : readId(nodeRaw['next'], `${nodePath}.next`);
    }
    const onEnter = nodeRaw['onEnter'] === undefined ? undefined : validateEffectList(nodeRaw['onEnter'], `${nodePath}.onEnter`);
    let choices: DialogueChoiceDef[] | undefined;
    if (nodeRaw['choices'] !== undefined) {
      if (!Array.isArray(nodeRaw['choices']) || nodeRaw['choices'].length === 0) {
        fail(`${nodePath}.choices`, 'must be a non-empty array', 'provide at least one choice or omit choices');
      }
      const parsedChoices: DialogueChoiceDef[] = [];
      const choiceIds = new Set<string>();
      for (let j = 0; j < nodeRaw['choices'].length; j += 1) {
        const choicePath = `${nodePath}.choices[${j}]`;
        const choiceRaw = nodeRaw['choices'][j];
        if (!isRecord(choiceRaw)) {
          fail(choicePath, 'choice must be an object', 'provide a dialogue choice definition');
        }
        assertNoUnknownKeys(choiceRaw, ['id', 'text', 'next', 'condition', 'effects'], choicePath);
        const choiceId = choiceRaw['id'] === undefined ? undefined : readId(choiceRaw['id'], `${choicePath}.id`);
        if (choiceId !== undefined) {
          if (choiceIds.has(choiceId)) {
            fail(`${choicePath}.id`, `duplicate choice id "${choiceId}"`, 'use unique choice ids within a node');
          }
          choiceIds.add(choiceId);
        }
        const choiceText = readString(choiceRaw['text'], `${choicePath}.text`, { maxLength: 256 });
        let choiceNext: string | null | undefined;
        if (choiceRaw['next'] !== undefined) {
          choiceNext = choiceRaw['next'] === null ? null : readId(choiceRaw['next'], `${choicePath}.next`);
        }
        const condition =
          choiceRaw['condition'] === undefined
            ? undefined
            : validateDialogueCondition(choiceRaw['condition'], `${choicePath}.condition`);
        const effects =
          choiceRaw['effects'] === undefined ? undefined : validateEffectList(choiceRaw['effects'], `${choicePath}.effects`);
        parsedChoices.push({
          ...(choiceId === undefined ? {} : { id: choiceId }),
          text: choiceText,
          ...(choiceNext === undefined ? {} : { next: choiceNext }),
          ...(condition === undefined ? {} : { condition }),
          ...(effects === undefined ? {} : { effects }),
        });
      }
      choices = parsedChoices;
      if (end === true) {
        fail(`${nodePath}`, 'choice node cannot set end=true', 'remove end or list choices on a non-terminal node');
      }
      if (next !== undefined && next !== null) {
        fail(`${nodePath}.next`, 'choice node cannot also define next', 'use choices[].next for branching');
      }
    }
    if (end === true && next !== undefined && next !== null) {
      fail(`${nodePath}`, 'node cannot set both end=true and next', 'choose end=true or next, not both');
    }
    const node: DialogueNodeDef = {
      id: nodeId,
      speaker,
      text,
      ...(next === undefined ? {} : { next }),
      ...(choices === undefined ? {} : { choices }),
      ...(onEnter === undefined ? {} : { onEnter }),
      ...(end === undefined ? {} : { end }),
    };
    nodes.push(node);
    rawNodes.push({ node, nodePath });
  }

  if (!nodeIds.has(start)) {
    fail(`${path}.start`, `start node "${start}" does not exist`, 'set start to one of the node ids');
  }
  for (const { node, nodePath } of rawNodes) {
    if (typeof node.next === 'string' && !nodeIds.has(node.next)) {
      fail(`${nodePath}.next`, `next node "${node.next}" does not exist`, 'reference an existing node id');
    }
    if (node.choices !== undefined) {
      for (let j = 0; j < node.choices.length; j += 1) {
        const choice = node.choices[j] as DialogueChoiceDef;
        if (typeof choice.next === 'string' && !nodeIds.has(choice.next)) {
          fail(`${nodePath}.choices[${j}].next`, `next node "${choice.next}" does not exist`, 'reference an existing node id');
        }
      }
    }
  }

  return {
    id,
    start,
    ...(textSpeedMs === undefined ? {} : { textSpeedMs }),
    nodes,
  };
}

export function validateDialogueVariables(raw: unknown, path = 'dialogue'): DialogueVariables {
  if (!isRecord(raw)) {
    fail(path, 'dialogue variables must be an object', 'provide { flags, vars }');
  }
  assertNoUnknownKeys(raw, ['flags', 'vars'], path);
  if (!isRecord(raw['flags'])) {
    fail(`${path}.flags`, 'flags must be an object', 'provide a boolean flag map');
  }
  const flagKeys = Object.keys(raw['flags']).sort();
  const flags: Record<string, boolean> = {};
  for (const key of flagKeys) {
    readKey(key, `${path}.flags.${key}`);
    flags[key] = readBoolean(raw['flags'][key], `${path}.flags.${key}`);
  }
  if (!isRecord(raw['vars'])) {
    fail(`${path}.vars`, 'vars must be an object', 'provide a variable map');
  }
  const varKeys = Object.keys(raw['vars']).sort();
  const vars: Record<string, DialogueVarValue> = {};
  for (const key of varKeys) {
    readKey(key, `${path}.vars.${key}`);
    vars[key] = readVarValue(raw['vars'][key], `${path}.vars.${key}`);
  }
  return { flags, vars };
}

export function createDialogueVariables(): DialogueVariables {
  return { flags: {}, vars: {} };
}

function compareWithOp(
  left: number | string | boolean | undefined,
  op: DialogueCompareOp,
  right: number | string | boolean,
): boolean {
  if (left === undefined) return false;
  switch (op) {
    case 'eq':
      return left === right;
    case 'ne':
      return left !== right;
    case 'gt':
      return typeof left === 'number' && typeof right === 'number' && left > right;
    case 'gte':
      return typeof left === 'number' && typeof right === 'number' && left >= right;
    case 'lt':
      return typeof left === 'number' && typeof right === 'number' && left < right;
    case 'lte':
      return typeof left === 'number' && typeof right === 'number' && left <= right;
    default:
      return false;
  }
}

/** 安全求值对话条件（不动态执行代码；未知操作抛 INVALID_ARGUMENT）。 */
export function evaluateDialogueCondition(
  condition: DialogueCondition,
  ctx: DialogueConditionContext,
  path = 'condition',
): boolean {
  const validated = validateDialogueCondition(condition, path);
  switch (validated.type) {
    case 'flag': {
      const actual = ctx.variables.flags[validated.key];
      return (actual ?? false) === (validated.value ?? true);
    }
    case 'var':
      return compareWithOp(ctx.variables.vars[validated.key], validated.op, validated.value);
    case 'hasItem': {
      const count = ctx.getItemCount?.(validated.itemId) ?? 0;
      return count >= (validated.count ?? 1);
    }
    case 'quest': {
      const status = ctx.getQuestStatus?.(validated.questId) ?? 'inactive';
      return status === (validated.status ?? 'active');
    }
    case 'questReady':
      return ctx.isQuestReady?.(validated.questId) ?? false;
    case 'gold': {
      const gold = ctx.getGold?.() ?? 0;
      return compareWithOp(gold, validated.op, validated.value);
    }
    case 'allOf':
      return validated.conditions.every((entry) => evaluateDialogueCondition(entry, ctx, path));
    case 'anyOf':
      return validated.conditions.some((entry) => evaluateDialogueCondition(entry, ctx, path));
    case 'not':
      return !evaluateDialogueCondition(validated.condition, ctx, path);
    default:
      fail(path, 'unknown condition type', 'use a supported condition object');
  }
}

/**
 * 应用纯变量效果（setFlag/setVar/addVar）到变量对象；非变量效果返回 false。
 * 成功返回 true 并原地修改 `variables`。
 */
export function applyVariableEffect(effect: DialogueEffect, variables: DialogueVariables): boolean {
  switch (effect.type) {
    case 'setFlag':
      variables.flags[effect.key] = effect.value;
      return true;
    case 'setVar':
      variables.vars[effect.key] = effect.value;
      return true;
    case 'addVar': {
      const current = variables.vars[effect.key];
      if (current !== undefined && typeof current !== 'number') {
        throw new EngineError('INVALID_STATE', `variable "${effect.key}" is not numeric`, {
          details: { path: `vars.${effect.key}`, key: effect.key },
          hint: 'initialize the variable as a number before using addVar',
        });
      }
      const next = (current ?? 0) + effect.amount;
      if (!Number.isFinite(next)) {
        fail(`vars.${effect.key}`, 'numeric variable overflowed', 'use a smaller amount');
      }
      variables.vars[effect.key] = next;
      return true;
    }
    default:
      return false;
  }
}

function validateTextSpeed(value: unknown, path: string): number {
  return readFiniteNumber(value, path, { min: 0, exclusiveMin: true, max: 10_000 });
}

function readSessionOptions(options: unknown): DialogueSessionOptions {
  if (options === undefined) return {};
  if (!isRecord(options)) {
    fail('dialogueOptions', 'must be an object', 'provide DialogueSessionOptions');
  }
  assertNoUnknownKeys(options, ['host', 'variables', 'textSpeedMs'], 'dialogueOptions');
  if (options['host'] !== undefined && options['variables'] !== undefined) {
    fail('dialogueOptions', 'provide either host or variables, not both', 'use variables for standalone sessions or host for custom state');
  }
  return {
    ...(options['host'] === undefined ? {} : { host: options['host'] as DialogueHost }),
    ...(options['variables'] === undefined
      ? {}
      : { variables: validateDialogueVariables(options['variables'], 'dialogueOptions.variables') }),
    ...(options['textSpeedMs'] === undefined
      ? {}
      : { textSpeedMs: validateTextSpeed(options['textSpeedMs'], 'dialogueOptions.textSpeedMs') }),
  };
}

function cloneHistory(history: readonly DialogueHistoryEntry[]): DialogueHistoryEntry[] {
  return history.map((entry) => ({
    nodeId: entry.nodeId,
    ...(entry.choiceIndex === undefined ? {} : { choiceIndex: entry.choiceIndex }),
    ...(entry.choiceId === undefined ? {} : { choiceId: entry.choiceId }),
    ...(entry.choiceText === undefined ? {} : { choiceText: entry.choiceText }),
  }));
}

interface RestoreState {
  readonly nodeId: string;
  readonly elapsedMs: number;
  readonly finished: boolean;
  readonly endedNodeId: string | null;
  readonly history: readonly DialogueHistoryEntry[];
}

export class DialogueSession {
  readonly graph: DialogueGraphDef;
  private readonly nodeMap: Map<string, DialogueNodeDef>;
  private readonly host: DialogueHost;
  private readonly textSpeedMs: number;
  private nodeId: string;
  private elapsedMs: number;
  private finished: boolean;
  private endedNodeId: string | null;
  private history: DialogueHistoryEntry[];

  constructor(graphRaw: unknown, options?: DialogueSessionOptions, restore?: RestoreState) {
    const graph = validateDialogueGraph(graphRaw, 'dialogue');
    const opts = readSessionOptions(options);
    const host = DialogueSession.buildHost(opts);
    const speed = validateTextSpeed(
      opts.textSpeedMs ?? graph.textSpeedMs ?? 30,
      'dialogue.textSpeedMs',
    );
    if (!graph.nodes.some((node) => node.id === graph.start)) {
      fail('dialogue.start', `start node "${graph.start}" does not exist`, 'set start to an existing node id');
    }
    this.graph = graph;
    this.nodeMap = new Map(graph.nodes.map((node) => [node.id, node]));
    this.host = host;
    this.textSpeedMs = speed;
    if (restore !== undefined) {
      this.nodeId = restore.nodeId;
      this.elapsedMs = restore.elapsedMs;
      this.finished = restore.finished;
      this.endedNodeId = restore.endedNodeId;
      this.history = cloneHistory(restore.history);
      return;
    }
    this.nodeId = graph.start;
    this.elapsedMs = 0;
    this.finished = false;
    this.endedNodeId = null;
    this.history = [{ nodeId: graph.start }];
    const startNode = this.requireNode(graph.start);
    this.applyEffects(startNode.onEnter ?? []);
  }

  private static buildHost(opts: DialogueSessionOptions): DialogueHost {
    if (opts.host !== undefined) {
      const host = opts.host;
      if (!isRecord(host as unknown) || !isRecord(host.variables)) {
        fail('dialogueOptions.host', 'host must provide variables { flags, vars }', 'provide a valid DialogueHost');
      }
      return host;
    }
    const vars = opts.variables ?? { flags: {}, vars: {} };
    const host: DialogueHost = {
      variables: vars,
      applyEffects: (effects) => {
        for (const effect of effects) {
          if (!applyVariableEffect(effect, host.variables)) {
            throw new EngineError('INVALID_STATE', `dialogue effect "${effect.type}" requires a DialogueHost.applyEffects handler`, {
              details: { path: 'effect', effectType: effect.type },
              hint: 'provide host.applyEffects to apply item/gold/quest effects',
            });
          }
        }
      },
    };
    return host;
  }

  get variables(): DialogueVariables {
    return this.host.variables;
  }

  get currentSpeedMs(): number {
    return this.textSpeedMs;
  }

  get isFinished(): boolean {
    return this.finished;
  }

  get currentNodeId(): string {
    return this.nodeId;
  }

  private requireNode(id: string): DialogueNodeDef {
    const node = this.nodeMap.get(id);
    if (node === undefined) {
      fail('dialogue.node', `node "${id}" does not exist`, 'reference an existing node id');
    }
    return node;
  }

  private currentNode(): DialogueNodeDef {
    return this.requireNode(this.nodeId);
  }

  private maxElapsed(): number {
    return this.currentNode().text.length * this.textSpeedMs;
  }

  private visibleChars(): number {
    const length = this.currentNode().text.length;
    if (this.elapsedMs >= this.maxElapsed()) return length;
    return Math.min(length, Math.floor(this.elapsedMs / this.textSpeedMs + 1e-9));
  }

  private isTextComplete(): boolean {
    return this.elapsedMs >= this.maxElapsed();
  }

  private reveal(deltaMs: number): void {
    this.elapsedMs = Math.min(this.maxElapsed(), this.elapsedMs + deltaMs);
  }

  private applyEffects(effects: readonly DialogueEffect[]): void {
    if (effects.length === 0) return;
    if (this.host.applyEffects !== undefined) {
      this.host.applyEffects(effects);
      return;
    }
    for (const effect of effects) {
      if (!applyVariableEffect(effect, this.host.variables)) {
        throw new EngineError('INVALID_STATE', `dialogue effect "${effect.type}" requires host.applyEffects`, {
          details: { path: 'effect', effectType: effect.type },
          hint: 'provide host.applyEffects to apply item/gold/quest effects',
        });
      }
    }
  }

  private evaluateCondition(condition: DialogueCondition): boolean {
    if (this.host.evaluateCondition !== undefined) {
      return this.host.evaluateCondition(condition);
    }
    return evaluateDialogueCondition(condition, {
      variables: this.host.variables,
      ...(this.host.getItemCount === undefined ? {} : { getItemCount: this.host.getItemCount }),
      ...(this.host.getQuestStatus === undefined ? {} : { getQuestStatus: this.host.getQuestStatus }),
      ...(this.host.isQuestReady === undefined ? {} : { isQuestReady: this.host.isQuestReady }),
      ...(this.host.getGold === undefined ? {} : { getGold: this.host.getGold }),
    });
  }

  private transitionTo(nextId: string): void {
    const nextNode = this.requireNode(nextId);
    this.applyEffects(nextNode.onEnter ?? []);
    this.nodeId = nextId;
    this.elapsedMs = 0;
    this.history.push({ nodeId: nextId });
  }

  private finish(): void {
    this.finished = true;
    this.endedNodeId = this.nodeId;
  }

  view(): DialogueView {
    const node = this.currentNode();
    const visibleChars = this.visibleChars();
    const textComplete = this.isTextComplete();
    const choices: DialogueChoiceView[] = (node.choices ?? []).map((choice, index) => {
      const enabled = choice.condition === undefined ? true : this.evaluateCondition(choice.condition);
      return {
        index,
        ...(choice.id === undefined ? {} : { id: choice.id }),
        text: choice.text,
        enabled,
      };
    });
    const result: DialogueResult | undefined = this.finished
      ? {
          graphId: this.graph.id,
          endNodeId: this.endedNodeId ?? this.nodeId,
          history: cloneHistory(this.history),
        }
      : undefined;
    return {
      graphId: this.graph.id,
      nodeId: this.nodeId,
      speaker: node.speaker,
      text: node.text,
      visibleText: node.text.slice(0, visibleChars),
      visibleChars,
      textComplete,
      choices,
      awaitingChoice: !this.finished && (node.choices?.length ?? 0) > 0,
      finished: this.finished,
      ...(result === undefined ? {} : { result }),
    };
  }

  skip(): DialogueView {
    if (this.finished) {
      throw new EngineError('INVALID_STATE', 'dialogue has already finished', {
        details: { path: 'dialogue', nodeId: this.nodeId },
        hint: 'create a new DialogueSession to replay the dialogue',
      });
    }
    this.elapsedMs = this.maxElapsed();
    return this.view();
  }

  advance(deltaMs: number): DialogueView {
    const delta = readFiniteNumber(deltaMs, 'deltaMs', { min: 0 });
    if (this.finished) {
      throw new EngineError('INVALID_STATE', 'dialogue has already finished', {
        details: { path: 'dialogue', nodeId: this.nodeId },
        hint: 'create a new DialogueSession to replay the dialogue',
      });
    }
    const node = this.currentNode();
    const hasChoices = (node.choices?.length ?? 0) > 0;
    if (!hasChoices && this.isTextComplete()) {
      if (typeof node.next === 'string') {
        this.transitionTo(node.next);
        return this.view();
      }
      this.finish();
      return this.view();
    }
    this.reveal(delta);
    return this.view();
  }

  choose(index: number): DialogueView {
    if (this.finished) {
      throw new EngineError('INVALID_STATE', 'dialogue has already finished', {
        details: { path: 'dialogue', nodeId: this.nodeId },
        hint: 'create a new DialogueSession to replay the dialogue',
      });
    }
    const node = this.currentNode();
    const choices = node.choices;
    if (choices === undefined || choices.length === 0) {
      throw new EngineError('INVALID_STATE', `node "${node.id}" has no choices`, {
        details: { path: 'dialogue', nodeId: node.id },
        hint: 'use advance() to move to the next node',
      });
    }
    const choiceIndex = readInteger(index, 'choiceIndex', 0, choices.length - 1);
    if (!this.isTextComplete()) {
      throw new EngineError('INVALID_STATE', 'dialogue text is not fully revealed yet', {
        details: { path: 'dialogue', nodeId: node.id, visibleChars: this.visibleChars(), textLength: node.text.length },
        hint: 'call skip() or advance(deltaMs) until textComplete is true before choosing',
      });
    }
    const choice = choices[choiceIndex] as DialogueChoiceDef;
    if (choice.condition !== undefined && !this.evaluateCondition(choice.condition)) {
      throw new EngineError('INVALID_ARGUMENT', `choice ${choiceIndex} ("${choice.text}") is not available`, {
        details: { path: `choice[${choiceIndex}]`, index: choiceIndex, choiceId: choice.id, condition: choice.condition },
        hint: 'the choice condition is not satisfied in the current dialogue state',
      });
    }
    this.applyEffects(choice.effects ?? []);
    const lastEntry = this.history[this.history.length - 1];
    if (lastEntry !== undefined && lastEntry.nodeId === node.id) {
      this.history[this.history.length - 1] = {
        nodeId: node.id,
        choiceIndex,
        ...(choice.id === undefined ? {} : { choiceId: choice.id }),
        choiceText: choice.text,
      };
    }
    if (typeof choice.next === 'string') {
      this.transitionTo(choice.next);
    } else {
      this.finish();
    }
    return this.view();
  }

  serialize(): DialogueSessionSnapshot {
    return {
      graphId: this.graph.id,
      nodeId: this.nodeId,
      elapsedMs: this.elapsedMs,
      finished: this.finished,
      endedNodeId: this.endedNodeId,
      history: cloneHistory(this.history),
    };
  }

  static restore(
    graphRaw: unknown,
    snapshotRaw: unknown,
    options?: DialogueSessionOptions,
  ): DialogueSession {
    const graph = validateDialogueGraph(graphRaw, 'dialogue');
    const opts = readSessionOptions(options);
    const speed = validateTextSpeed(opts.textSpeedMs ?? graph.textSpeedMs ?? 30, 'dialogue.textSpeedMs');
    if (!isRecord(snapshotRaw)) {
      fail('dialogueSnapshot', 'snapshot must be an object', 'provide DialogueSession.serialize() output');
    }
    assertNoUnknownKeys(
      snapshotRaw,
      ['graphId', 'nodeId', 'elapsedMs', 'finished', 'endedNodeId', 'history'],
      'dialogueSnapshot',
    );
    if (snapshotRaw['graphId'] !== graph.id) {
      fail(
        'dialogueSnapshot.graphId',
        `snapshot graph "${String(snapshotRaw['graphId'])}" does not match graph "${graph.id}"`,
        'restore with the matching dialogue graph',
      );
    }
    const nodeId = readId(snapshotRaw['nodeId'], 'dialogueSnapshot.nodeId');
    const node = graph.nodes.find((entry) => entry.id === nodeId);
    if (node === undefined) {
      fail('dialogueSnapshot.nodeId', `node "${nodeId}" does not exist`, 'restore with a valid dialogue node id');
    }
    const elapsedMs = readFiniteNumber(snapshotRaw['elapsedMs'], 'dialogueSnapshot.elapsedMs', { min: 0 });
    if (elapsedMs > node.text.length * speed) {
      fail('dialogueSnapshot.elapsedMs', 'elapsedMs exceeds node text duration', 'clamp elapsedMs to text length * textSpeedMs');
    }
    const finished = readBoolean(snapshotRaw['finished'], 'dialogueSnapshot.finished');
    let endedNodeId: string | null = null;
    if (snapshotRaw['endedNodeId'] !== null && snapshotRaw['endedNodeId'] !== undefined) {
      const parsed = readId(snapshotRaw['endedNodeId'], 'dialogueSnapshot.endedNodeId');
      if (!graph.nodes.some((entry) => entry.id === parsed)) {
        fail('dialogueSnapshot.endedNodeId', `node "${parsed}" does not exist`, 'provide an existing end node id');
      }
      endedNodeId = parsed;
    }
    if (!Array.isArray(snapshotRaw['history'])) {
      fail('dialogueSnapshot.history', 'must be an array', 'provide dialogue history entries');
    }
    const history: DialogueHistoryEntry[] = [];
    for (let i = 0; i < snapshotRaw['history'].length; i += 1) {
      const entryPath = `dialogueSnapshot.history[${i}]`;
      const entry = snapshotRaw['history'][i];
      if (!isRecord(entry)) {
        fail(entryPath, 'history entry must be an object', 'provide { nodeId } history entries');
      }
      assertNoUnknownKeys(entry, ['nodeId', 'choiceIndex', 'choiceId', 'choiceText'], entryPath);
      const entryNodeId = readId(entry['nodeId'], `${entryPath}.nodeId`);
      if (!graph.nodes.some((candidate) => candidate.id === entryNodeId)) {
        fail(`${entryPath}.nodeId`, `node "${entryNodeId}" does not exist`, 'reference an existing node id');
      }
      history.push({
        nodeId: entryNodeId,
        ...(entry['choiceIndex'] === undefined
          ? {}
          : { choiceIndex: readInteger(entry['choiceIndex'], `${entryPath}.choiceIndex`, 0, 2_147_483_647) }),
        ...(entry['choiceId'] === undefined ? {} : { choiceId: readId(entry['choiceId'], `${entryPath}.choiceId`) }),
        ...(entry['choiceText'] === undefined
          ? {}
          : { choiceText: readString(entry['choiceText'], `${entryPath}.choiceText`, { allowEmpty: true, maxLength: 256 }) }),
      });
    }
    if (finished && endedNodeId === null) {
      fail('dialogueSnapshot.endedNodeId', 'finished snapshot must include endedNodeId', 'set endedNodeId to the final node id');
    }
    return new DialogueSession(graph, options, {
      nodeId,
      elapsedMs,
      finished,
      endedNodeId,
      history,
    });
  }
}

export function serializeDialogueVariables(variables: DialogueVariables): string {
  const validated = validateDialogueVariables(variables, 'variables');
  return JSON.stringify(validated);
}

export function cloneDialogueVariables(variables: DialogueVariables): DialogueVariables {
  return cloneJson(variables);
}
