import { describe, expect, test } from 'bun:test';

import {
  assertArgument,
  DirtySet,
  DisposableStore,
  EngineError,
  isEngineError,
  MAT2D_LEN,
  mat2dFromTRS,
  mat2dIdentity,
  mat2dMultiply,
  mat2dTransformPoint,
  Scheduler,
  SystemClock,
  toDisposable,
  VirtualClock,
  type TaskContext,
} from '../packages/core/src/index';

describe('EngineError', () => {
  test('携带 code / details / hint 并可 JSON 化', () => {
    const error = new EngineError('NOT_FOUND', 'entity not found', {
      details: { entityId: 'player' },
      hint: '先创建实体',
    });

    expect(isEngineError(error)).toBe(true);
    expect(error.code).toBe('NOT_FOUND');
    expect(error.toJSON()).toEqual({
      name: 'EngineError',
      code: 'NOT_FOUND',
      message: 'entity not found',
      details: { entityId: 'player' },
      hint: '先创建实体',
    });
  });

  test('保留 cause', () => {
    const cause = new Error('root');
    const error = new EngineError('INTERNAL', 'wrapped', { cause });
    expect(error.cause).toBe(cause);
  });

  test('assertArgument 失败时抛 INVALID_ARGUMENT', () => {
    expect(() => assertArgument(false, 'bad', 'fix it')).toThrow(EngineError);
    expect(() => assertArgument(true, 'ok')).not.toThrow();
  });
});

describe('DisposableStore', () => {
  test('按注册逆序释放，且幂等', () => {
    const order: string[] = [];
    const store = new DisposableStore();
    store.addFn(() => order.push('first'));
    store.addFn(() => order.push('second'));

    store.dispose();
    store.dispose();

    expect(order).toEqual(['second', 'first']);
    expect(store.isDisposed).toBe(true);
  });

  test('单个释放失败不中断其余释放，并抛出首个错误', () => {
    const order: string[] = [];
    const store = new DisposableStore();
    store.addFn(() => order.push('a'));
    store.addFn(() => {
      throw new Error('boom');
    });
    store.addFn(() => order.push('c'));

    expect(() => store.dispose()).toThrow('boom');
    expect(order).toEqual(['c', 'a']);
  });

  test('已释放的 store 会立即释放新登记的对象', () => {
    const store = new DisposableStore();
    store.dispose();

    let disposed = false;
    store.add(toDisposable(() => (disposed = true)));
    expect(disposed).toBe(true);
  });
});

describe('Clock', () => {
  test('VirtualClock 只在显式推进时前进', () => {
    const clock = new VirtualClock(100);
    expect(clock.now()).toBe(100);
    clock.advance(16);
    expect(clock.now()).toBe(116);
    clock.set(200);
    expect(clock.now()).toBe(200);
  });

  test('VirtualClock 拒绝负推进与时间回拨', () => {
    const clock = new VirtualClock(100);
    expect(() => clock.advance(-1)).toThrow(RangeError);
    expect(() => clock.set(50)).toThrow(RangeError);
    expect(() => clock.set(Number.NaN)).toThrow(RangeError);
  });

  test('SystemClock 单调返回时间', () => {
    const clock = new SystemClock();
    expect(clock.now()).toBeGreaterThan(0);
  });
});

describe('DirtySet', () => {
  test('mark / drain 保持标记顺序且不重复', () => {
    const dirty = new DirtySet<string>();
    dirty.mark('b');
    dirty.mark('a');
    dirty.mark('b');

    expect(dirty.size).toBe(2);
    expect(dirty.has('a')).toBe(true);
    expect(dirty.drain()).toEqual(['b', 'a']);
    expect(dirty.isEmpty).toBe(true);
    expect(dirty.drain()).toEqual([]);
  });
});

describe('mat2d', () => {
  test('identity 不改变点', () => {
    const m = mat2dIdentity(new Float32Array(MAT2D_LEN));
    const out = { x: 0, y: 0 };
    mat2dTransformPoint(m, 0, 3, 4, out);
    expect(out).toEqual({ x: 3, y: 4 });
  });

  test('fromTRS：平移 + 旋转 90°', () => {
    const m = mat2dFromTRS(new Float32Array(MAT2D_LEN), 0, 100, 0, Math.PI / 2, 1, 1);
    const out = { x: 0, y: 0 };
    mat2dTransformPoint(m, 0, 10, 0, out);
    expect(out.x).toBeCloseTo(100, 5);
    expect(out.y).toBeCloseTo(10, 5);
  });

  test('multiply 等价于先应用 b 再应用 a', () => {
    const a = mat2dFromTRS(new Float32Array(MAT2D_LEN), 0, 100, 0, Math.PI / 2, 1, 1);
    const b = mat2dFromTRS(new Float32Array(MAT2D_LEN), 0, 10, 0, 0, 1, 1);
    const out = mat2dMultiply(new Float32Array(MAT2D_LEN), 0, a, 0, b, 0);

    const point = { x: 0, y: 0 };
    mat2dTransformPoint(out, 0, 0, 0, point);
    expect(point.x).toBeCloseTo(100, 5);
    expect(point.y).toBeCloseTo(10, 5);
  });

  test('multiply 允许 out 与输入同数组', () => {
    const m = mat2dFromTRS(new Float32Array(MAT2D_LEN), 0, 5, 0, 0, 2, 2);
    mat2dMultiply(m, 0, m, 0, m, 0);
    const out = { x: 0, y: 0 };
    mat2dTransformPoint(m, 0, 1, 1, out);
    // (2x + 5) 复合两次：x = 2*(2*1+5)+5 = 19，y = 2*2*1 = 4
    expect(out).toEqual({ x: 19, y: 4 });
  });
});

describe('Scheduler', () => {
  function collect(): { order: string[]; ctx: TaskContext[] } {
    return { order: [], ctx: [] };
  }

  test('按优先级排序，同优先级按注册顺序', () => {
    const scheduler = new Scheduler();
    const { order } = collect();

    scheduler.add(() => order.push('b'), { name: 'b', priority: 10 });
    scheduler.add(() => order.push('a'), { name: 'a', priority: -1 });
    scheduler.add(() => order.push('c'), { name: 'c', priority: 10 });

    scheduler.run('frame', 16, 0);
    expect(order).toEqual(['a', 'b', 'c']);
  });

  test('阶段隔离：fixed 任务不会在 frame 阶段执行', () => {
    const scheduler = new Scheduler();
    const { order } = collect();

    scheduler.add(() => order.push('fixed'), { phase: 'fixed' });
    scheduler.add(() => order.push('frame'), { phase: 'frame' });

    scheduler.run('fixed', 16, 0);
    expect(order).toEqual(['fixed']);
    scheduler.run('frame', 16, 0);
    expect(order).toEqual(['fixed', 'frame']);
  });

  test('运行中新增的任务本次不执行（快照语义）', () => {
    const scheduler = new Scheduler();
    const { order } = collect();

    scheduler.add(() => {
      order.push('first');
      scheduler.add(() => order.push('added'), { name: 'added' });
    }, { name: 'first' });

    scheduler.run('frame', 16, 0);
    expect(order).toEqual(['first']);

    scheduler.run('frame', 16, 0);
    expect(order).toEqual(['first', 'first', 'added']);
  });

  test('运行中取消的任务不再执行', () => {
    const scheduler = new Scheduler();
    const { order } = collect();

    const second = scheduler.add(() => order.push('second'), { name: 'second' });
    scheduler.add(() => {
      order.push('first');
      second.cancel();
    }, { name: 'first', priority: -1 });

    scheduler.run('frame', 16, 0);
    expect(order).toEqual(['first']);
  });

  test('帧预算超支时推迟 deferrable 任务，必须执行的任务照常运行', () => {
    let now = 0;
    let consume = true;
    const scheduler = new Scheduler({ now: () => now, frameBudgetMs: 5 });
    const { order } = collect();

    scheduler.add(
      () => {
        order.push('slow');
        if (consume) now += 10;
      },
      { name: 'slow', priority: -1 },
    );
    scheduler.add(() => order.push('deferrable'), { name: 'deferrable', deferrable: true });
    scheduler.add(() => order.push('required'), { name: 'required' });

    const report = scheduler.run('frame', 16, 0);

    expect(report.budgetExceeded).toBe(true);
    expect(report.deferred).toEqual(['deferrable']);
    expect(order).toEqual(['slow', 'required']);

    // 预算恢复后，被推迟的任务在下一帧执行
    consume = false;
    now += 100;
    scheduler.run('frame', 16, 0);
    expect(order).toEqual(['slow', 'required', 'slow', 'deferrable', 'required']);
  });

  test('fixed 步进序号每次阶段运行只 +1', () => {
    const scheduler = new Scheduler();
    const steps: number[] = [];
    scheduler.add((ctx) => steps.push(ctx.fixedStep), { phase: 'fixed' });
    scheduler.add((ctx) => steps.push(ctx.fixedStep), { phase: 'fixed' });

    scheduler.run('fixed', 16, 0);
    expect(steps).toEqual([1, 1]);

    scheduler.run('fixed', 16, 0);
    expect(steps).toEqual([1, 1, 2, 2]);
  });

  test('remove 与 clear', () => {
    const scheduler = new Scheduler();
    const handle = scheduler.add(() => {});
    expect(scheduler.size).toBe(1);
    expect(scheduler.remove(handle)).toBe(true);
    expect(scheduler.remove(handle)).toBe(false);

    scheduler.add(() => {});
    scheduler.clear();
    expect(scheduler.size).toBe(0);
  });
});
