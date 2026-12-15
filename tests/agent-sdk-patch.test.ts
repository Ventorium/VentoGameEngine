/**
 * P0 切片 D1：JSON Patch（RFC 6902 子集）测试。
 *
 * 覆盖：六个 op 的正反例、`-` 追加、越界、`test` 失败、入参不可变、错误带 op 序号 + JSON Pointer。
 */

import { describe, expect, test } from 'bun:test';

import { cloneJsonValue } from '../packages/agent-sdk/src/json';
import { applyPatch, JSON_PATCH_OPS, type JsonPatchOp, type PatchIssue } from '../packages/agent-sdk/src/patch';

function ok(doc: unknown, ops: readonly JsonPatchOp[]): unknown {
  const result = applyPatch(doc, ops);
  if (!result.ok) {
    throw new Error(`expected ok, got ${JSON.stringify(result.errors)}`);
  }
  return result.value;
}

function fail(doc: unknown, ops: readonly JsonPatchOp[]): readonly PatchIssue[] {
  const result = applyPatch(doc, ops);
  if (result.ok) {
    throw new Error(`expected failure, got ${JSON.stringify(result.value)}`);
  }
  return result.errors;
}

describe('applyPatch：六个 op 的正例', () => {
  test('add：对象新建字段 / 覆盖已有字段', () => {
    expect(ok({ a: 1 }, [{ op: 'add', path: '/b', value: 2 }])).toEqual({ a: 1, b: 2 });
    expect(ok({ a: 1 }, [{ op: 'add', path: '/a', value: 9 }])).toEqual({ a: 9 });
  });

  test('add：数组按下标插入，`-` 与 length 都表示追加', () => {
    expect(ok([1, 2], [{ op: 'add', path: '/1', value: 9 }])).toEqual([1, 9, 2]);
    expect(ok([1, 2], [{ op: 'add', path: '/-', value: 3 }])).toEqual([1, 2, 3]);
    expect(ok([1, 2], [{ op: 'add', path: '/2', value: 3 }])).toEqual([1, 2, 3]);
    expect(ok([1, 2], [{ op: 'add', path: '/0', value: 0 }])).toEqual([0, 1, 2]);
  });

  test('add / replace：根指针 "" 替换整个文档', () => {
    expect(ok({ a: 1 }, [{ op: 'add', path: '', value: [1] }])).toEqual([1]);
    expect(ok({ a: 1 }, [{ op: 'replace', path: '', value: { b: 2 } }])).toEqual({ b: 2 });
  });

  test('remove：对象字段 / 数组元素', () => {
    expect(ok({ a: 1, b: 2 }, [{ op: 'remove', path: '/b' }])).toEqual({ a: 1 });
    expect(ok([1, 2, 3], [{ op: 'remove', path: '/1' }])).toEqual([1, 3]);
  });

  test('replace：目标必须已存在', () => {
    expect(ok({ a: { b: 1 } }, [{ op: 'replace', path: '/a/b', value: 5 }])).toEqual({ a: { b: 5 } });
    expect(ok([1, 2], [{ op: 'replace', path: '/0', value: 9 }])).toEqual([9, 2]);
  });

  test('move：同文档内移动（数组 → 数组、对象 → 对象）', () => {
    expect(ok([1, 2, 3], [{ op: 'move', from: '/0', path: '/2' }])).toEqual([2, 3, 1]);
    expect(ok({ a: { x: 1 }, b: {} }, [{ op: 'move', from: '/a/x', path: '/b/x' }])).toEqual({
      a: {},
      b: { x: 1 },
    });
  });

  test('copy：深拷贝来源，后续修改互不影响', () => {
    const source = { list: [{ n: 1 }] };
    const result = ok(source, [{ op: 'copy', from: '/list/0', path: '/list/1' }]) as { list: { n: number }[] };
    expect(result.list).toHaveLength(2);
    const first = result.list[0];
    const second = result.list[1];
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    if (first !== undefined && second !== undefined) {
      second.n = 99;
      expect(first.n).toBe(1);
    }
  });

  test('test：值相等即通过（忽略对象 key 顺序）', () => {
    expect(ok({ a: { x: 1, y: 2 } }, [{ op: 'test', path: '/a', value: { y: 2, x: 1 } }])).toEqual({
      a: { x: 1, y: 2 },
    });
  });

  test('多个 op 按顺序执行', () => {
    const result = ok({ entities: [{ id: 'a' }] }, [
      { op: 'test', path: '/entities/0/id', value: 'a' },
      { op: 'add', path: '/entities/-', value: { id: 'b' } },
      { op: 'replace', path: '/entities/0/id', value: 'root' },
    ]);
    expect(result).toEqual({ entities: [{ id: 'root' }, { id: 'b' }] });
  });

  test('JSON_PATCH_OPS 覆盖全部六个 op', () => {
    expect(JSON_PATCH_OPS).toEqual(['add', 'copy', 'move', 'remove', 'replace', 'test']);
  });
});

describe('applyPatch：反例（错误带 op 序号 + JSON Pointer + 原因）', () => {
  test('test 失败是错误，不是静默通过', () => {
    const errors = fail({ a: 1 }, [{ op: 'test', path: '/a', value: 2 }]);
    expect(errors[0]?.code).toBe('TEST_FAILED');
    expect(errors[0]?.opIndex).toBe(0);
    expect(errors[0]?.op).toBe('test');
    expect(errors[0]?.pointer).toBe('/a');
  });

  test('test 目标不存在 → TARGET_NOT_FOUND', () => {
    const errors = fail({ a: 1 }, [{ op: 'test', path: '/missing', value: 1 }]);
    expect(errors[0]?.code).toBe('TARGET_NOT_FOUND');
    expect(errors[0]?.pointer).toBe('/missing');
  });

  test('数组越界：add / remove / replace / test 各自报错', () => {
    expect(fail([1, 2], [{ op: 'add', path: '/3', value: 0 }])[0]?.code).toBe('INDEX_OUT_OF_RANGE');
    expect(fail([1, 2], [{ op: 'remove', path: '/2' }])[0]?.code).toBe('INDEX_OUT_OF_RANGE');
    expect(fail([1, 2], [{ op: 'replace', path: '/5', value: 0 }])[0]?.code).toBe('INDEX_OUT_OF_RANGE');
    expect(fail([1, 2], [{ op: 'test', path: '/9', value: 1 }])[0]?.code).toBe('TARGET_NOT_FOUND');
  });

  test('下标必须是严格非负整数（`01` / `1.5` / `-` 都不合法）', () => {
    expect(fail([1, 2], [{ op: 'remove', path: '/01' }])[0]?.code).toBe('INDEX_OUT_OF_RANGE');
    expect(fail([1, 2], [{ op: 'remove', path: '/1.5' }])[0]?.code).toBe('INDEX_OUT_OF_RANGE');
    expect(fail([1, 2], [{ op: 'remove', path: '/-' }])[0]?.code).toBe('INDEX_OUT_OF_RANGE');
  });

  test('remove / replace 目标不存在 → TARGET_NOT_FOUND', () => {
    expect(fail({ a: 1 }, [{ op: 'remove', path: '/b' }])[0]?.code).toBe('TARGET_NOT_FOUND');
    expect(fail({ a: 1 }, [{ op: 'replace', path: '/b', value: 1 }])[0]?.code).toBe('TARGET_NOT_FOUND');
    expect(fail({ a: 1 }, [{ op: 'remove', path: '/a/b/c' }])[0]?.code).toBe('TARGET_NOT_FOUND');
  });

  test('中间层级不是容器 → TARGET_NOT_FOUND', () => {
    const errors = fail({ a: 1 }, [{ op: 'add', path: '/a/b', value: 1 }]);
    expect(errors[0]?.code).toBe('TARGET_NOT_FOUND');
    expect(errors[0]?.pointer).toBe('/a/b');
  });

  test('非法指针 → INVALID_POINTER（不抛异常）', () => {
    const errors = fail({ a: 1 }, [{ op: 'remove', path: 'a' }]);
    expect(errors[0]?.code).toBe('INVALID_POINTER');
    expect(errors[0]?.pointer).toBe('a');
  });

  test('move：from 是 path 的真前缀 → INVALID_MOVE', () => {
    const errors = fail({ a: { b: 1 } }, [{ op: 'move', from: '/a', path: '/a/b/c' }]);
    expect(errors[0]?.code).toBe('INVALID_MOVE');
  });

  test('move / copy：来源不存在', () => {
    expect(fail({ a: 1 }, [{ op: 'move', from: '/x', path: '/y' }])[0]?.code).toBe('TARGET_NOT_FOUND');
    expect(fail({ a: 1 }, [{ op: 'copy', from: '/x', path: '/y' }])[0]?.code).toBe('TARGET_NOT_FOUND');
  });

  test('不能 remove / move 文档根', () => {
    expect(fail({ a: 1 }, [{ op: 'remove', path: '' }])[0]?.code).toBe('INVALID_PATCH');
    expect(fail({ a: 1 }, [{ op: 'move', from: '', path: '/a' }])[0]?.code).toBe('INVALID_PATCH');
  });

  test('未知 op / 缺字段 → INVALID_PATCH', () => {
    const unknown = fail({}, [{ op: 'merge', path: '/a', value: 1 } as unknown as JsonPatchOp]);
    expect(unknown[0]?.code).toBe('INVALID_PATCH');
    expect(unknown[0]?.hint).toContain('add');

    const missingValue = fail({}, [{ op: 'add', path: '/a' } as unknown as JsonPatchOp]);
    expect(missingValue[0]?.code).toBe('INVALID_PATCH');

    const missingFrom = fail({}, [{ op: 'copy', path: '/a' } as unknown as JsonPatchOp]);
    expect(missingFrom[0]?.code).toBe('INVALID_PATCH');

    const notArray = fail({}, {} as unknown as JsonPatchOp[]);
    expect(notArray[0]?.code).toBe('INVALID_PATCH');
    expect(notArray[0]?.opIndex).toBe(-1);
  });

  test('失败 op 的序号正确，且整体原子（前面的 op 不产生半成品）', () => {
    const document = { a: 1 };
    const errors = fail(document, [
      { op: 'add', path: '/b', value: 2 },
      { op: 'test', path: '/a', value: 1 },
      { op: 'replace', path: '/zzz', value: 3 },
    ]);
    expect(errors[0]?.opIndex).toBe(2);
    expect(errors[0]?.op).toBe('replace');
    expect(document).toEqual({ a: 1 });
  });

  test('带 `~` 与 `/` 的 key 正确转义', () => {
    const document = { 'a/b': { 'c~d': 1 } };
    expect(ok(document, [{ op: 'replace', path: '/a~1b/c~0d', value: 2 }])).toEqual({ 'a/b': { 'c~d': 2 } });
    const errors = fail(document, [{ op: 'remove', path: '/a~1b/nope' }]);
    expect(errors[0]?.pointer).toBe('/a~1b/nope');
  });
});

describe('applyPatch：不修改入参', () => {
  test('文档与 ops 都不被修改，结果也不共享可变子树', () => {
    const document = { list: [{ n: 1 }], meta: { a: 1 } };
    const ops: JsonPatchOp[] = [{ op: 'add', path: '/list/-', value: { n: 2 } }];
    const snapshot = cloneJsonValue(document) as typeof document;
    const opsSnapshot = JSON.stringify(ops);

    const result = ok(document, ops) as { list: { n: number }[]; meta: { a: number } };
    expect(document).toEqual(snapshot);
    expect(JSON.stringify(ops)).toBe(opsSnapshot);

    // 结果与入参不共享子树
    result.meta.a = 99;
    result.list[0]!.n = 42;
    expect(document).toEqual(snapshot);
  });

  test('失败时入参同样保持原样', () => {
    const document = { a: [1, 2] };
    const snapshot = cloneJsonValue(document) as typeof document;
    fail(document, [
      { op: 'remove', path: '/a/0' },
      { op: 'test', path: '/a', value: [] },
    ]);
    expect(document).toEqual(snapshot);
  });

  test('insert 的 value 也被深拷贝（后续修改 ops 不影响结果）', () => {
    const ops: JsonPatchOp[] = [{ op: 'add', path: '/x', value: { deep: { n: 1 } } }];
    const result = ok({}, ops) as { x: { deep: { n: number } } };
    const inserted = ops[0];
    if (inserted !== undefined && inserted.op === 'add') {
      (inserted.value as { deep: { n: number } }).deep.n = 99;
    }
    expect(result.x.deep.n).toBe(1);
  });
});
