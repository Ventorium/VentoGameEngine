/**
 * JSON Patch 应用器（RFC 6902 子集，零依赖）。
 *
 * 语义要点：
 * - **整体原子**：按顺序在**工作副本**上执行，任一 op 失败即返回错误，调用方拿不到半成品。
 * - **不修改入参**：入口对文档做深拷贝，返回值是全新对象树；插入的 `value` / `copy` 源同样深拷贝，
 *   因此结果与入参（文档与 ops）之间不共享可变子树。
 * - **不抛异常**：指针语法错误、越界、`test` 不成立全部转成 `PatchIssue`。
 * - 数组下标遵循 RFC 6902：`add` 允许 `index === length` 与 `-`（追加）；
 *   `remove` / `replace` / `test` 只接受 `0 <= index < length`，越界即报错。
 * - 下标必须是**严格的十进制非负整数**（`0` 或无前导零的正整数），`-` 只在 `add` / `move` / `copy`
 *   的目标位置有意义。
 * - `move` 的 `from` **不得是 `path` 的真前缀**（RFC 6902 §4.4），否则报 `INVALID_MOVE`。
 * - `test` 失败是错误，不是静默通过。
 */

import { jsonEquals } from '../schema/equals';
import { joinPointer, parsePointer, resolvePointer } from '../schema/pointer';

import { JSON_PATCH_OPS, type ApplyPatchResult, type JsonPatchOp, type PatchIssue, type PatchIssueCode } from './types';
import { cloneJsonValue } from '../json/clone';

/** 严格的数组下标：无前导零的非负十进制整数。 */
const ARRAY_INDEX = /^(?:0|[1-9][0-9]*)$/;

/** 追加位置标记（RFC 6902）。 */
const APPEND_TOKEN = '-';

interface OpContext {
  readonly opIndex: number;
  readonly op: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function issue(
  context: OpContext,
  code: PatchIssueCode,
  pointer: string,
  message: string,
  hint?: string,
): PatchIssue {
  return {
    code,
    opIndex: context.opIndex,
    op: context.op,
    pointer,
    message,
    ...(hint === undefined ? {} : { hint }),
  };
}


/** 是否是可写进 JSON 的值（拒绝 `undefined` / 函数 / symbol）。 */
function isJsonWritable(value: unknown): boolean {
  if (value === undefined) {
    return false;
  }
  const type = typeof value;
  return type !== 'function' && type !== 'symbol' && type !== 'bigint';
}

function parseIndex(token: string): number | undefined {
  return ARRAY_INDEX.test(token) ? Number(token) : undefined;
}

type PointerTokens =
  | { readonly ok: true; readonly tokens: readonly string[] }
  | { readonly ok: false; readonly issue: PatchIssue };

/** 解析指针（复用 `parsePointer`；语法错误转成 `INVALID_POINTER`）。 */
function tokensOf(pointer: string, context: OpContext): PointerTokens {
  try {
    return { ok: true, tokens: parsePointer(pointer) };
  } catch {
    return {
      ok: false,
      issue: issue(
        context,
        'INVALID_POINTER',
        pointer,
        `非法 JSON Pointer：${JSON.stringify(pointer)}`,
        'JSON Pointer 必须是空串（根）或以 "/" 开头；~ 写成 ~0，/ 写成 ~1',
      ),
    };
  }
}

type ChildLookup =
  | { readonly kind: 'found'; readonly value: unknown }
  | { readonly kind: 'missing' }
  | { readonly kind: 'not-container' };

function readChild(parent: unknown, token: string): ChildLookup {
  if (Array.isArray(parent)) {
    const index = parseIndex(token);
    if (index === undefined || index >= parent.length) {
      return { kind: 'missing' };
    }
    return { kind: 'found', value: parent[index] };
  }
  if (isPlainObject(parent)) {
    if (!Object.prototype.hasOwnProperty.call(parent, token)) {
      return { kind: 'missing' };
    }
    return { kind: 'found', value: parent[token] };
  }
  return { kind: 'not-container' };
}

type NavigateResult =
  | { readonly ok: true; readonly parent: unknown; readonly token: string }
  | { readonly ok: false; readonly issue: PatchIssue };

/** 定位 `tokens` 的父节点与最后一个 token。 */
function navigate(root: unknown, tokens: readonly string[], context: OpContext, pointer: string): NavigateResult {
  let current: unknown = root;
  for (let index = 0; index < tokens.length - 1; index += 1) {
    const token = tokens[index];
    if (token === undefined) {
      return { ok: false, issue: issue(context, 'INVALID_POINTER', pointer, '指针包含空 token') };
    }
    const child = readChild(current, token);
    if (child.kind === 'not-container') {
      return {
        ok: false,
        issue: issue(
          context,
          'TARGET_NOT_FOUND',
          pointer,
          `指针父路径不是对象或数组：${joinPointer('', ...tokens.slice(0, index))}`,
          '确认该路径存在且中间节点是对象或数组',
        ),
      };
    }
    if (child.kind === 'missing') {
      return {
        ok: false,
        issue: issue(
          context,
          'TARGET_NOT_FOUND',
          pointer,
          `指针父路径不存在：${joinPointer('', ...tokens.slice(0, index + 1))}`,
          'add 只能新建最后一级 key；中间层级必须已存在',
        ),
      };
    }
    current = child.value;
  }
  const last = tokens[tokens.length - 1];
  if (last === undefined) {
    return { ok: false, issue: issue(context, 'INVALID_POINTER', pointer, '指针包含空 token') };
  }
  return { ok: true, parent: current, token: last };
}

type MutateResult =
  | { readonly ok: true; readonly root: unknown; readonly value: unknown }
  | { readonly ok: false; readonly issue: PatchIssue };

/** `add`：数组按下标插入（`-` / `length` 表示追加），对象新建或覆盖 key。 */
function applyAdd(
  root: unknown,
  tokens: readonly string[],
  value: unknown,
  context: OpContext,
  pointer: string,
): MutateResult {
  if (tokens.length === 0) {
    return { ok: true, root: value, value };
  }
  const nav = navigate(root, tokens, context, pointer);
  if (!nav.ok) {
    return nav;
  }
  const { parent, token } = nav;
  if (Array.isArray(parent)) {
    if (token === APPEND_TOKEN) {
      parent.push(value);
      return { ok: true, root, value };
    }
    const index = parseIndex(token);
    if (index === undefined) {
      return {
        ok: false,
        issue: issue(
          context,
          'INDEX_OUT_OF_RANGE',
          pointer,
          `数组下标非法：${JSON.stringify(token)}`,
          '数组下标必须是非负整数（无前导零），或用 "-" 表示追加',
        ),
      };
    }
    if (index > parent.length) {
      return {
        ok: false,
        issue: issue(
          context,
          'INDEX_OUT_OF_RANGE',
          pointer,
          `数组下标越界：${index} > 数组长度 ${parent.length}`,
          `合法范围是 0..${parent.length}（等于长度表示追加），或用 "-"`,
        ),
      };
    }
    parent.splice(index, 0, value);
    return { ok: true, root, value };
  }
  if (isPlainObject(parent)) {
    parent[token] = value;
    return { ok: true, root, value };
  }
  return {
    ok: false,
    issue: issue(context, 'TARGET_NOT_FOUND', pointer, '父节点不是对象或数组，无法 add'),
  };
}

/** `remove`：目标必须存在。 */
function applyRemove(
  root: unknown,
  tokens: readonly string[],
  context: OpContext,
  pointer: string,
): MutateResult {
  if (tokens.length === 0) {
    return {
      ok: false,
      issue: issue(
        context,
        'INVALID_PATCH',
        pointer,
        '不能 remove 文档根',
        '根节点没有父容器；请用 replace 整个文档，或删除根之下的具体位置',
      ),
    };
  }
  const nav = navigate(root, tokens, context, pointer);
  if (!nav.ok) {
    return nav;
  }
  const { parent, token } = nav;
  if (Array.isArray(parent)) {
    const index = parseIndex(token);
    if (index === undefined || index >= parent.length) {
      return {
        ok: false,
        issue: issue(
          context,
          'INDEX_OUT_OF_RANGE',
          pointer,
          `数组下标不存在：${JSON.stringify(token)}（数组长度 ${parent.length}）`,
          `合法范围是 0..${Math.max(0, parent.length - 1)}`,
        ),
      };
    }
    const [removed] = parent.splice(index, 1);
    return { ok: true, root, value: removed };
  }
  if (isPlainObject(parent)) {
    if (!Object.prototype.hasOwnProperty.call(parent, token)) {
      return {
        ok: false,
        issue: issue(
          context,
          'TARGET_NOT_FOUND',
          pointer,
          `要删除的字段不存在：${token}`,
          'remove 的目标必须已存在',
        ),
      };
    }
    const removed = parent[token];
    delete parent[token];
    return { ok: true, root, value: removed };
  }
  return {
    ok: false,
    issue: issue(context, 'TARGET_NOT_FOUND', pointer, '父节点不是对象或数组，无法 remove'),
  };
}

/** `replace`：目标必须已存在（RFC 6902 §4.3）。 */
function applyReplace(
  root: unknown,
  tokens: readonly string[],
  value: unknown,
  context: OpContext,
  pointer: string,
): MutateResult {
  if (tokens.length === 0) {
    return { ok: true, root: value, value };
  }
  const nav = navigate(root, tokens, context, pointer);
  if (!nav.ok) {
    return nav;
  }
  const { parent, token } = nav;
  if (Array.isArray(parent)) {
    const index = parseIndex(token);
    if (index === undefined || index >= parent.length) {
      return {
        ok: false,
        issue: issue(
          context,
          'INDEX_OUT_OF_RANGE',
          pointer,
          `数组下标不存在：${JSON.stringify(token)}（数组长度 ${parent.length}）`,
          `replace 不能新建元素；合法范围是 0..${Math.max(0, parent.length - 1)}`,
        ),
      };
    }
    parent[index] = value;
    return { ok: true, root, value };
  }
  if (isPlainObject(parent)) {
    if (!Object.prototype.hasOwnProperty.call(parent, token)) {
      return {
        ok: false,
        issue: issue(
          context,
          'TARGET_NOT_FOUND',
          pointer,
          `要替换的字段不存在：${token}`,
          'replace 要求目标已存在；新建字段请用 add',
        ),
      };
    }
    parent[token] = value;
    return { ok: true, root, value };
  }
  return {
    ok: false,
    issue: issue(context, 'TARGET_NOT_FOUND', pointer, '父节点不是对象或数组，无法 replace'),
  };
}

/** `a` 是否是 `b` 的前缀（含相等）。 */
function isPrefix(a: readonly string[], b: readonly string[]): boolean {
  if (a.length > b.length) {
    return false;
  }
  return a.every((token, index) => b[index] === token);
}

type NormalizedOp =
  | { readonly ok: true; readonly op: JsonPatchOp }
  | { readonly ok: false; readonly issue: PatchIssue };

/** 运行时校验 op 形状（数据可能来自 JSON，不能信任类型标注）。 */
function normalizeOp(raw: unknown, opIndex: number): NormalizedOp {
  const context: OpContext = { opIndex, op: '' };
  if (!isPlainObject(raw)) {
    return {
      ok: false,
      issue: issue(context, 'INVALID_PATCH', '', `op[${opIndex}] 必须是对象`, '形如 { "op": "add", "path": "/a", "value": 1 }'),
    };
  }
  const opName = raw['op'];
  if (typeof opName !== 'string') {
    return { ok: false, issue: issue(context, 'INVALID_PATCH', '', `op[${opIndex}] 缺少字符串字段 "op"`) };
  }
  const withOp: OpContext = { opIndex, op: opName };
  if (!JSON_PATCH_OPS.includes(opName)) {
    return {
      ok: false,
      issue: issue(
        withOp,
        'INVALID_PATCH',
        '',
        `不支持的 op "${opName}"`,
        `本实现支持 RFC 6902 子集：${JSON_PATCH_OPS.join(' / ')}`,
      ),
    };
  }
  const path = raw['path'];
  if (typeof path !== 'string') {
    return { ok: false, issue: issue(withOp, 'INVALID_PATCH', '', `op[${opIndex}] 缺少字符串字段 "path"`) };
  }
  const needsValue = opName === 'add' || opName === 'replace' || opName === 'test';
  const needsFrom = opName === 'move' || opName === 'copy';
  if (needsValue) {
    if (!Object.prototype.hasOwnProperty.call(raw, 'value')) {
      return {
        ok: false,
        issue: issue(withOp, 'INVALID_PATCH', path, `op "${opName}" 缺少字段 "value"`),
      };
    }
    const value = raw['value'];
    if (!isJsonWritable(value)) {
      return {
        ok: false,
        issue: issue(
          withOp,
          'INVALID_PATCH',
          path,
          `op "${opName}" 的 value 不是可写入 JSON 的值`,
          'value 必须是 JSON 值（string / number / boolean / null / array / object）',
        ),
      };
    }
    return { ok: true, op: { op: opName, path, value } as JsonPatchOp };
  }
  if (needsFrom) {
    const from = raw['from'];
    if (typeof from !== 'string') {
      return {
        ok: false,
        issue: issue(withOp, 'INVALID_PATCH', path, `op "${opName}" 缺少字符串字段 "from"`),
      };
    }
    return { ok: true, op: { op: opName, from, path } as JsonPatchOp };
  }
  return { ok: true, op: { op: 'remove', path } };
}

/**
 * 对文档应用 JSON Patch。
 *
 * @param document 任意 JSON 形状的值（不会被修改）。
 * @param ops RFC 6902 子集操作数组（按顺序执行）。
 * @returns `{ ok: true, value }`（新文档）或 `{ ok: false, errors }`（失败原因）。
 */
export function applyPatch(document: unknown, ops: readonly JsonPatchOp[]): ApplyPatchResult {
  if (!Array.isArray(ops)) {
    return {
      ok: false,
      errors: [
        issue(
          { opIndex: -1, op: '' },
          'INVALID_PATCH',
          '',
          'patch 必须是操作数组',
          '形如 [{ "op": "replace", "path": "/name", "value": "x" }]',
        ),
      ],
    };
  }

  let root: unknown = cloneJsonValue(document);

  for (let opIndex = 0; opIndex < ops.length; opIndex += 1) {
    const normalized = normalizeOp(ops[opIndex], opIndex);
    if (!normalized.ok) {
      return { ok: false, errors: [normalized.issue] };
    }
    const op = normalized.op;
    const context: OpContext = { opIndex, op: op.op };

    const pathTokens = tokensOf(op.path, context);
    if (!pathTokens.ok) {
      return { ok: false, errors: [pathTokens.issue] };
    }

    if (op.op === 'test') {
      const resolved = resolvePointer(root, op.path);
      if (!resolved.found) {
        return {
          ok: false,
          errors: [
            issue(
              context,
              'TARGET_NOT_FOUND',
              op.path,
              `test 的目标不存在：${op.path === '' ? '(根)' : op.path}`,
              'test 要求目标位置已存在',
            ),
          ],
        };
      }
      if (!jsonEquals(resolved.value, op.value)) {
        return {
          ok: false,
          errors: [
            issue(
              context,
              'TEST_FAILED',
              op.path,
              `test 不成立：${op.path === '' ? '(根)' : op.path} 的实际值与期望值不相等`,
              '先用 project.inspect / scene.inspect 读取当前值；test 失败即整体失败，不产生任何写入',
            ),
          ],
        };
      }
      continue;
    }

    if (op.op === 'add') {
      const result = applyAdd(root, pathTokens.tokens, cloneJsonValue(op.value), context, op.path);
      if (!result.ok) {
        return { ok: false, errors: [result.issue] };
      }
      root = result.root;
      continue;
    }

    if (op.op === 'remove') {
      const result = applyRemove(root, pathTokens.tokens, context, op.path);
      if (!result.ok) {
        return { ok: false, errors: [result.issue] };
      }
      root = result.root;
      continue;
    }

    if (op.op === 'replace') {
      const result = applyReplace(root, pathTokens.tokens, cloneJsonValue(op.value), context, op.path);
      if (!result.ok) {
        return { ok: false, errors: [result.issue] };
      }
      root = result.root;
      continue;
    }

    // ── move / copy ──
    const fromTokens = tokensOf(op.from, context);
    if (!fromTokens.ok) {
      return { ok: false, errors: [fromTokens.issue] };
    }
    if (op.op === 'move') {
      if (fromTokens.tokens.length === 0) {
        return {
          ok: false,
          errors: [
            issue(context, 'INVALID_PATCH', op.from, 'move 的 from 不能是文档根', '请指定根之下的具体位置'),
          ],
        };
      }
      if (fromTokens.tokens.length < pathTokens.tokens.length && isPrefix(fromTokens.tokens, pathTokens.tokens)) {
        return {
          ok: false,
          errors: [
            issue(
              context,
              'INVALID_MOVE',
              op.path,
              `move 的 from（${op.from}）是 path（${op.path}）的前缀`,
              'RFC 6902 禁止把节点移动到自己的子树里；请先 move 到别处再调整层级',
            ),
          ],
        };
      }
      const removed = applyRemove(root, fromTokens.tokens, context, op.from);
      if (!removed.ok) {
        return { ok: false, errors: [removed.issue] };
      }
      const added = applyAdd(removed.root, pathTokens.tokens, removed.value, context, op.path);
      if (!added.ok) {
        return { ok: false, errors: [added.issue] };
      }
      root = added.root;
      continue;
    }

    // copy
    const source = resolvePointer(root, op.from);
    if (!source.found) {
      return {
        ok: false,
        errors: [
          issue(
            context,
            'TARGET_NOT_FOUND',
            op.from,
            `copy 的来源不存在：${op.from === '' ? '(根)' : op.from}`,
            'copy 的 from 必须指向已存在的位置',
          ),
        ],
      };
    }
    const copied = applyAdd(root, pathTokens.tokens, cloneJsonValue(source.value), context, op.path);
    if (!copied.ok) {
      return { ok: false, errors: [copied.issue] };
    }
    root = copied.root;
  }

  return { ok: true, value: root };
}
