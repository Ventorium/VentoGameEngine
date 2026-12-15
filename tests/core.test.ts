import { describe, expect, test } from 'bun:test';

import { EventBus, Logger, type LogRecord } from '../packages/core/src/index';

interface TestEvents {
  tick: { frame: number };
  loaded: { asset: string };
}

describe('EventBus', () => {
  test('on / emit / off', () => {
    const bus = new EventBus<TestEvents>();
    const seen: number[] = [];

    const off = bus.on('tick', (p) => seen.push(p.frame));
    bus.emit('tick', { frame: 1 });
    bus.emit('tick', { frame: 2 });
    off();
    bus.emit('tick', { frame: 3 });

    expect(seen).toEqual([1, 2]);
    expect(bus.listenerCount('tick')).toBe(0);
  });

  test('once 只触发一次', () => {
    const bus = new EventBus<TestEvents>();
    let count = 0;

    bus.once('loaded', () => {
      count += 1;
    });
    bus.emit('loaded', { asset: 'a' });
    bus.emit('loaded', { asset: 'b' });

    expect(count).toBe(1);
    expect(bus.listenerCount('loaded')).toBe(0);
  });

  test('回调中增删订阅不影响本次派发', () => {
    const bus = new EventBus<TestEvents>();
    const order: string[] = [];

    bus.on('tick', () => {
      order.push('first');
      bus.on('tick', () => order.push('added-during-emit'));
    });
    bus.on('tick', () => order.push('second'));

    bus.emit('tick', { frame: 1 });
    expect(order).toEqual(['first', 'second']);

    order.length = 0;
    bus.emit('tick', { frame: 2 });
    expect(order).toEqual(['first', 'second', 'added-during-emit']);
  });

  test('未订阅的事件派发不报错', () => {
    const bus = new EventBus<TestEvents>();
    expect(() => bus.emit('tick', { frame: 1 })).not.toThrow();
  });

  test('clear 移除全部订阅', () => {
    const bus = new EventBus<TestEvents>();
    bus.on('tick', () => {});
    bus.on('loaded', () => {});
    bus.clear();
    expect(bus.listenerCount('tick')).toBe(0);
    expect(bus.listenerCount('loaded')).toBe(0);
  });
});

describe('Logger', () => {
  function collect(): { records: LogRecord[]; sink: { write(r: LogRecord): void } } {
    const records: LogRecord[] = [];
    return { records, sink: { write: (r) => records.push(r) } };
  }

  test('按最低级别过滤', () => {
    const { records, sink } = collect();
    const logger = new Logger('core', { sink, minLevel: 'warn', now: () => 0 });

    logger.debug('d');
    logger.info('i');
    logger.warn('w');
    logger.error('e');

    expect(records.map((r) => r.level)).toEqual(['warn', 'error']);
  });

  test('child 继承配置并拼接 scope', () => {
    const { records, sink } = collect();
    const logger = new Logger('core', { sink, minLevel: 'debug', now: () => 42 });
    const child = logger.child('scheduler');

    child.info('started', { fps: 60 });

    expect(records.length).toBe(1);
    expect(records[0]!.scope).toBe('core/scheduler');
    expect(records[0]!.message).toBe('started');
    expect(records[0]!.timestampMs).toBe(42);
    expect(records[0]!.data).toEqual({ fps: 60 });
  });

  test('无 data 时不写入 data 字段', () => {
    const { records, sink } = collect();
    new Logger('core', { sink, minLevel: 'debug', now: () => 0 }).info('hello');
    expect(records[0]!.data).toBeUndefined();
  });
});
