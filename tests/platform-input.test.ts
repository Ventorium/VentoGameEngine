import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as ts from 'typescript';

import { EngineError } from '../packages/core/src/index';
import {
  BrowserPlatform,
  HeadlessInputPlatform,
  HeadlessPlatform,
  type BrowserDocumentLike,
  type BrowserPlatformOptions,
  type BrowserWindowLike,
  type CanvasLike,
  type InputEvent,
  type PointerInputEvent,
} from '../packages/platform/src/index';

// ── 测试夹具（不依赖真实 DOM） ─────────────────────────────────────

class FakeEventTarget {
  readonly listeners = new Map<string, Set<(event: unknown) => void>>();
  readonly addCalls: Array<{ readonly type: string; readonly listener: (event: unknown) => void }> = [];
  readonly removeCalls: Array<{ readonly type: string; readonly listener: (event: unknown) => void }> = [];

  addEventListener(type: string, listener: (event: unknown) => void): void {
    let set = this.listeners.get(type);
    if (set === undefined) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
    this.addCalls.push({ type, listener });
  }

  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener);
    this.removeCalls.push({ type, listener });
  }

  dispatch(type: string, event: unknown = {}): void {
    const set = this.listeners.get(type);
    if (set === undefined) return;
    for (const listener of [...set]) listener(event);
  }

  listenerCount(type: string): number {
    return this.listeners.get(type)?.size ?? 0;
  }

  totalListenerCount(): number {
    let total = 0;
    for (const set of this.listeners.values()) total += set.size;
    return total;
  }
}

interface RectFixture {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

class FakeCanvas extends FakeEventTarget implements CanvasLike {
  width = 600;
  height = 300;
  rect: RectFixture | null = { left: 10, top: 20, width: 200, height: 100 };

  getContext(_contextId: string, _options?: unknown): unknown | null {
    return null;
  }

  getBoundingClientRect(): unknown {
    return this.rect;
  }
}

class FakeWindow extends FakeEventTarget implements BrowserWindowLike {
  innerWidth = 1280;
  innerHeight = 720;
  devicePixelRatio = 1;
}

class FakeDocument extends FakeEventTarget implements BrowserDocumentLike {
  visibilityState = 'visible';
  readonly elements = new Map<string, unknown>();
  readonly created: string[] = [];

  getElementById(id: string): unknown {
    return this.elements.get(id) ?? null;
  }

  createElement(tagName: string): unknown {
    this.created.push(tagName);
    if (tagName === 'canvas') return new FakeCanvas();
    return {};
  }
}

interface BrowserFixture {
  readonly platform: BrowserPlatform;
  readonly win: FakeWindow;
  readonly doc: FakeDocument;
  readonly canvas: FakeCanvas;
}

function createBrowserFixture(overrides: BrowserPlatformOptions = {}): BrowserFixture {
  const win = new FakeWindow();
  const doc = new FakeDocument();
  const canvas = new FakeCanvas();
  const options: BrowserPlatformOptions = {
    window: win,
    document: doc,
    navigator: {},
    location: null,
    localStorage: null,
    fetch: null,
    Worker: null,
    screenCanvas: canvas,
    ...overrides,
  };
  return { platform: new BrowserPlatform(options), win, doc, canvas };
}

function captureError(fn: () => unknown): EngineError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(EngineError);
    return err as EngineError;
  }
  throw new Error('expected function to throw');
}

function pointerEventForDispatch(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    clientX: 30,
    clientY: 40,
    pointerId: 1,
    pointerType: 'mouse',
    button: 0,
    buttons: 1,
    pressure: 0.5,
    timeStamp: 100,
    ...overrides,
  };
}

// ── HeadlessInputPlatform ─────────────────────────────────────────

describe('HeadlessInputPlatform', () => {
  test('capabilities 如实全 false；emit 注入不改变 capabilities', () => {
    const input = new HeadlessInputPlatform();
    expect(input.capabilities).toEqual({
      pointer: false,
      touch: false,
      keyboard: false,
      wheel: false,
      multiTouch: false,
    });

    input.onInput(() => {});
    input.emitKey({ phase: 'down', code: 'KeyA', key: 'a', repeat: false, timestampMs: 1 });
    input.emitPointer({
      pointerId: 1,
      pointerType: 'mouse',
      phase: 'down',
      x: 1,
      y: 2,
      button: 0,
      buttons: 1,
      pressure: 0.5,
      timestampMs: 2,
    });

    expect(input.capabilities).toEqual({
      pointer: false,
      touch: false,
      keyboard: false,
      wheel: false,
      multiTouch: false,
    });
  });

  test('HeadlessPlatform.input 为 HeadlessInputPlatform 且能力全 false', () => {
    const platform = new HeadlessPlatform();
    expect(platform.input).toBeInstanceOf(HeadlessInputPlatform);
    expect(platform.input.capabilities).toEqual({
      pointer: false,
      touch: false,
      keyboard: false,
      wheel: false,
      multiTouch: false,
    });
  });

  test('多个监听器按登记顺序同步收到事件', () => {
    const input = new HeadlessInputPlatform();
    const order: string[] = [];
    input.onInput(() => order.push('first'));
    input.onInput(() => order.push('second'));
    input.onInput(() => order.push('third'));

    input.emitKey({ phase: 'down', code: 'KeyA', key: 'a', repeat: false, timestampMs: 5 });

    expect(order).toEqual(['first', 'second', 'third']);
  });

  test('emitPointer / emitKey / emitWheel 构造规范事件；emit 直接投递引用', () => {
    const input = new HeadlessInputPlatform();
    const received: InputEvent[] = [];
    input.onInput((event) => received.push(event));

    input.emitPointer({
      pointerId: 7,
      pointerType: 'touch',
      phase: 'down',
      x: 12,
      y: 34,
      button: 0,
      buttons: 1,
      pressure: 0.5,
      timestampMs: 10,
    });
    input.emitKey({ phase: 'down', code: 'KeyW', key: 'w', repeat: false, timestampMs: 11 });
    input.emitWheel({ deltaX: 1.5, deltaY: -2, x: 3, y: 4, timestampMs: 12 });
    const direct: InputEvent = {
      kind: 'key',
      phase: 'up',
      code: 'KeyW',
      key: 'w',
      repeat: false,
      timestampMs: 13,
    };
    input.emit(direct);

    expect(received).toEqual([
      {
        kind: 'pointer',
        pointerId: 7,
        pointerType: 'touch',
        phase: 'down',
        x: 12,
        y: 34,
        button: 0,
        buttons: 1,
        pressure: 0.5,
        timestampMs: 10,
      },
      { kind: 'key', phase: 'down', code: 'KeyW', key: 'w', repeat: false, timestampMs: 11 },
      { kind: 'wheel', deltaX: 1.5, deltaY: -2, x: 3, y: 4, timestampMs: 12 },
      direct,
    ]);
    expect(received[3]).toBe(direct);
  });

  test('Unsubscribe 幂等且取消后不再收到事件；同一 listener 重复登记可独立取消', () => {
    const input = new HeadlessInputPlatform();
    const calls: string[] = [];
    const off1 = input.onInput(() => calls.push('one'));
    const off2 = input.onInput(() => calls.push('two'));

    input.emitKey({ phase: 'down', code: 'KeyA', key: 'a', repeat: false, timestampMs: 1 });
    expect(calls).toEqual(['one', 'two']);

    off1();
    off1();
    input.emitKey({ phase: 'down', code: 'KeyA', key: 'a', repeat: false, timestampMs: 2 });
    expect(calls).toEqual(['one', 'two', 'two']);

    off2();
    off2();
    input.emitKey({ phase: 'down', code: 'KeyA', key: 'a', repeat: false, timestampMs: 3 });
    expect(calls).toEqual(['one', 'two', 'two']);

    const repeated: string[] = [];
    const listener = (): void => {
      repeated.push('call');
    };
    const offA = input.onInput(listener);
    const offB = input.onInput(listener);
    input.emitKey({ phase: 'down', code: 'KeyB', key: 'b', repeat: false, timestampMs: 4 });
    expect(repeated).toEqual(['call', 'call']);
    offA();
    input.emitKey({ phase: 'down', code: 'KeyB', key: 'b', repeat: false, timestampMs: 5 });
    expect(repeated).toEqual(['call', 'call', 'call']);
    offB();
  });

  test('监听器异常直接传播（与 EventBus.emit 一致，不吞错）', () => {
    const input = new HeadlessInputPlatform();
    let secondCalled = false;
    input.onInput(() => {
      throw new Error('listener boom');
    });
    input.onInput(() => {
      secondCalled = true;
    });

    expect(() =>
      input.emitKey({ phase: 'down', code: 'KeyA', key: 'a', repeat: false, timestampMs: 1 }),
    ).toThrow('listener boom');
    expect(secondCalled).toBe(false);
  });
});

// ── BrowserInputPlatform ──────────────────────────────────────────

describe('BrowserPlatform.input 能力探测', () => {
  test('有 canvas / window 事件源时 pointer / keyboard / wheel 为 true，触摸如实为 false', () => {
    const { platform } = createBrowserFixture();
    expect(platform.input.capabilities).toEqual({
      pointer: true,
      touch: false,
      keyboard: true,
      wheel: true,
      multiTouch: false,
    });
  });

  test('touch / multiTouch 依 navigator.maxTouchPoints 或 ontouchstart 属性', () => {
    const byPoints = createBrowserFixture({ navigator: { maxTouchPoints: 5 } });
    expect(byPoints.platform.input.capabilities).toMatchObject({
      touch: true,
      multiTouch: true,
      pointer: true,
    });

    const win = new FakeWindow();
    const withOntouchstart = Object.assign(win, { ontouchstart: null });
    const byProperty = createBrowserFixture({
      window: withOntouchstart,
      navigator: {},
    });
    expect(byProperty.platform.input.capabilities).toMatchObject({
      touch: true,
      multiTouch: true,
      pointer: true,
    });
  });

  test('无任何事件源时所有能力为 false（即使 navigator 报告触摸点）', () => {
    const platform = new BrowserPlatform({
      window: null,
      document: null,
      navigator: { maxTouchPoints: 5 },
      location: null,
      localStorage: null,
      fetch: null,
      Worker: null,
      screenCanvas: null,
    });
    expect(platform.input.capabilities).toEqual({
      pointer: false,
      touch: false,
      keyboard: false,
      wheel: false,
      multiTouch: false,
    });
  });

  test('仅有不可订阅 listener 的 window 时能力全 false', () => {
    const platform = new BrowserPlatform({
      window: { innerWidth: 320, innerHeight: 240 },
      document: null,
      navigator: null,
      location: null,
      localStorage: null,
      fetch: null,
      Worker: null,
      screenCanvas: null,
    });
    expect(platform.input.capabilities).toEqual({
      pointer: false,
      touch: false,
      keyboard: false,
      wheel: false,
      multiTouch: false,
    });
  });

  test('仅注入可订阅 canvas 时 pointer / wheel / keyboard 依实际事件源为 true', () => {
    const canvas = new FakeCanvas();
    const platform = new BrowserPlatform({
      window: null,
      document: null,
      navigator: null,
      location: null,
      localStorage: null,
      fetch: null,
      Worker: null,
      screenCanvas: canvas,
    });
    expect(platform.input.capabilities).toEqual({
      pointer: true,
      touch: false,
      keyboard: true,
      wheel: true,
      multiTouch: false,
    });
  });

  test('无事件源时 onInput 抛 CAPABILITY_UNAVAILABLE 并带 hint', () => {
    const platform = new BrowserPlatform({
      window: null,
      document: null,
      navigator: null,
      location: null,
      localStorage: null,
      fetch: null,
      Worker: null,
      screenCanvas: null,
    });
    const err = captureError(() => platform.input.onInput(() => {}));
    expect(err.code).toBe('CAPABILITY_UNAVAILABLE');
    expect(err.hint).toBeDefined();
    expect(err.hint).toContain('HeadlessInputPlatform');
  });
});

describe('BrowserInputPlatform 事件目标与生命周期', () => {
  test('指针 / wheel 注册在可订阅 canvas，键盘注册在 window；取消时成对移除', () => {
    const { platform, win, doc, canvas } = createBrowserFixture();
    const off = platform.input.onInput(() => {});

    expect(canvas.listenerCount('pointerdown')).toBe(1);
    expect(canvas.listenerCount('pointermove')).toBe(1);
    expect(canvas.listenerCount('pointerup')).toBe(1);
    expect(canvas.listenerCount('pointercancel')).toBe(1);
    expect(canvas.listenerCount('wheel')).toBe(1);
    expect(win.listenerCount('keydown')).toBe(1);
    expect(win.listenerCount('keyup')).toBe(1);
    expect(win.listenerCount('pointerdown')).toBe(0);
    expect(doc.totalListenerCount()).toBe(0);

    const removeBefore = canvas.removeCalls.length + win.removeCalls.length;
    off();
    expect(canvas.totalListenerCount()).toBe(0);
    expect(win.totalListenerCount()).toBe(0);
    expect(canvas.removeCalls.length + win.removeCalls.length).toBe(removeBefore + 7);

    const removeAfterFirst = canvas.removeCalls.length + win.removeCalls.length;
    off();
    expect(canvas.removeCalls.length + win.removeCalls.length).toBe(removeAfterFirst);

    for (const type of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'wheel']) {
      expect(canvas.addCalls.filter((call) => call.type === type)).toHaveLength(1);
      expect(canvas.removeCalls.filter((call) => call.type === type)).toHaveLength(1);
    }
  });

  test('多个 listener 共享 DOM 监听；逐个取消，最后一个取消后移除监听', () => {
    const { platform, canvas } = createBrowserFixture();
    const events: PointerInputEvent[] = [];
    const off1 = platform.input.onInput((event) => {
      if (event.kind === 'pointer') events.push(event);
    });
    const off2 = platform.input.onInput((event) => {
      if (event.kind === 'pointer') events.push(event);
    });

    expect(canvas.listenerCount('pointerdown')).toBe(1);
    canvas.dispatch('pointerdown', pointerEventForDispatch());
    expect(events).toHaveLength(2);

    off1();
    expect(canvas.listenerCount('pointerdown')).toBe(1);
    canvas.dispatch('pointerdown', pointerEventForDispatch({ pointerId: 2 }));
    expect(events).toHaveLength(3);

    off2();
    expect(canvas.listenerCount('pointerdown')).toBe(0);
    canvas.dispatch('pointerdown', pointerEventForDispatch({ pointerId: 3 }));
    expect(events).toHaveLength(3);
  });

  test('全部取消后再次订阅会重新 attach', () => {
    const { platform, canvas } = createBrowserFixture();
    const off1 = platform.input.onInput(() => {});
    off1();
    expect(canvas.listenerCount('pointerdown')).toBe(0);

    const off2 = platform.input.onInput(() => {});
    expect(canvas.listenerCount('pointerdown')).toBe(1);
    off2();
    expect(canvas.listenerCount('pointerdown')).toBe(0);
  });

  test('同一 listener 重复订阅可独立取消', () => {
    const { platform, canvas } = createBrowserFixture();
    const events: InputEvent[] = [];
    const listener = (event: InputEvent): void => {
      events.push(event);
    };
    const offA = platform.input.onInput(listener);
    const offB = platform.input.onInput(listener);

    canvas.dispatch('pointerdown', pointerEventForDispatch());
    expect(events).toHaveLength(2);

    offA();
    expect(canvas.listenerCount('pointerdown')).toBe(1);
    canvas.dispatch('pointerdown', pointerEventForDispatch({ pointerId: 2 }));
    expect(events).toHaveLength(3);

    offB();
    expect(canvas.listenerCount('pointerdown')).toBe(0);
  });

  test('canvas 不可订阅时退回 window；window 不可用时退回 document', () => {
    const win = new FakeWindow();
    const doc = new FakeDocument();
    const plainCanvas: CanvasLike = { width: 100, height: 100, getContext: () => null };
    const platform = new BrowserPlatform({
      window: win,
      document: doc,
      navigator: {},
      location: null,
      localStorage: null,
      fetch: null,
      Worker: null,
      screenCanvas: plainCanvas,
    });
    const off = platform.input.onInput(() => {});
    expect(win.listenerCount('pointerdown')).toBe(1);
    expect(win.listenerCount('wheel')).toBe(1);
    expect(win.listenerCount('keydown')).toBe(1);
    expect(doc.totalListenerCount()).toBe(0);
    off();
    expect(win.totalListenerCount()).toBe(0);

    const docOnly = new FakeDocument();
    const docPlatform = new BrowserPlatform({
      window: null,
      document: docOnly,
      navigator: null,
      location: null,
      localStorage: null,
      fetch: null,
      Worker: null,
      screenCanvas: null,
    });
    const offDoc = docPlatform.input.onInput(() => {});
    expect(docOnly.listenerCount('pointerdown')).toBe(1);
    expect(docOnly.listenerCount('wheel')).toBe(1);
    expect(docOnly.listenerCount('keydown')).toBe(1);
    expect(docOnly.listenerCount('keyup')).toBe(1);
    offDoc();
    expect(docOnly.totalListenerCount()).toBe(0);
  });

  test('输入订阅不强制创建 canvas；能发现已存在的 #game-canvas', () => {
    const { platform, win, doc } = createBrowserFixture({ screenCanvas: undefined });
    expect(doc.created).toEqual([]);
    const off1 = platform.input.onInput(() => {});
    expect(doc.created).toEqual([]);
    expect(win.listenerCount('pointerdown')).toBe(1);
    off1();

    const existing = new FakeCanvas();
    doc.elements.set('game-canvas', existing);
    const off2 = platform.input.onInput(() => {});
    expect(doc.created).toEqual([]);
    expect(existing.listenerCount('pointerdown')).toBe(1);
    expect(win.listenerCount('pointerdown')).toBe(0);
    off2();
    expect(existing.totalListenerCount()).toBe(0);
  });

  test('监听器异常直接传播（与 EventBus.emit 一致，不吞错）', () => {
    const { platform, canvas } = createBrowserFixture();
    const calls: string[] = [];
    platform.input.onInput(() => {
      calls.push('first');
      throw new Error('listener boom');
    });
    platform.input.onInput(() => {
      calls.push('second');
    });

    expect(() => canvas.dispatch('pointerdown', pointerEventForDispatch())).toThrow('listener boom');
    expect(calls).toEqual(['first']);
  });
});

describe('BrowserInputPlatform 指针归一化', () => {
  test('pointerdown / move / up / cancel 字段归一化与 canvas 坐标换算', () => {
    const { platform, canvas } = createBrowserFixture();
    const events: InputEvent[] = [];
    platform.input.onInput((event) => events.push(event));

    // rect: left=10, top=20, width=200, height=100；backing: 600x300（x3, y3）
    canvas.dispatch(
      'pointerdown',
      pointerEventForDispatch({
        clientX: 30,
        clientY: 40,
        pointerId: 5,
        pointerType: 'touch',
        button: 0,
        buttons: 0,
        pressure: 0.75,
        timeStamp: 123.5,
      }),
    );

    // 未知 pointerType → unknown；非 down/up 的 button 强制 -1；pressure > 1 截断为 1；timeStamp 非法 → 0
    canvas.dispatch(
      'pointermove',
      pointerEventForDispatch({
        clientX: 10,
        clientY: 20,
        pointerId: 5,
        pointerType: 'stylus',
        button: 2,
        buttons: 2,
        pressure: 2,
        timeStamp: Number.NaN,
      }),
    );

    // 非有限坐标 → 0；buttons / pressure 非法 → 0；timeStamp 合法保留
    canvas.dispatch(
      'pointermove',
      pointerEventForDispatch({
        clientX: Number.NaN,
        clientY: Number.POSITIVE_INFINITY,
        pointerId: 7,
        pointerType: 'mouse',
        button: 0,
        buttons: -1,
        pressure: -0.5,
        timeStamp: 3,
      }),
    );

    canvas.dispatch(
      'pointerup',
      pointerEventForDispatch({
        clientX: 110,
        clientY: 70,
        pointerId: 5,
        pointerType: 'pen',
        button: 2,
        buttons: 0,
        pressure: 0,
        timeStamp: 200,
      }),
    );

    // timeStamp 缺失时使用 timeStampMs；pointercancel 的 button 为 -1；缺省 client 坐标归一化为 0
    canvas.dispatch(
      'pointercancel',
      pointerEventForDispatch({
        clientX: undefined,
        clientY: undefined,
        pointerId: 5,
        pointerType: 'mouse',
        button: 1,
        buttons: 0,
        pressure: 0.25,
        timeStamp: undefined,
        timeStampMs: 250,
      }),
    );

    // 非法 pointerId / button 归一化
    canvas.dispatch(
      'pointerdown',
      pointerEventForDispatch({
        clientX: 10,
        clientY: 20,
        pointerId: -3,
        pointerType: 'mouse',
        button: -1,
        buttons: 1,
        timeStamp: 300,
      }),
    );

    expect(events).toEqual([
      {
        kind: 'pointer',
        pointerId: 5,
        pointerType: 'touch',
        phase: 'down',
        x: 60,
        y: 60,
        button: 0,
        buttons: 1,
        pressure: 0.75,
        timestampMs: 123.5,
      },
      {
        kind: 'pointer',
        pointerId: 5,
        pointerType: 'unknown',
        phase: 'move',
        x: 0,
        y: 0,
        button: -1,
        buttons: 2,
        pressure: 1,
        timestampMs: 0,
      },
      {
        kind: 'pointer',
        pointerId: 7,
        pointerType: 'mouse',
        phase: 'move',
        x: 0,
        y: 0,
        button: -1,
        buttons: 0,
        pressure: 0,
        timestampMs: 3,
      },
      {
        kind: 'pointer',
        pointerId: 5,
        pointerType: 'pen',
        phase: 'up',
        x: 300,
        y: 150,
        button: 2,
        buttons: 0,
        pressure: 0,
        timestampMs: 200,
      },
      {
        kind: 'pointer',
        pointerId: 5,
        pointerType: 'mouse',
        phase: 'cancel',
        x: 0,
        y: 0,
        button: -1,
        buttons: 0,
        pressure: 0.25,
        timestampMs: 250,
      },
      {
        kind: 'pointer',
        pointerId: 0,
        pointerType: 'mouse',
        phase: 'down',
        x: 0,
        y: 0,
        button: 0,
        buttons: 1,
        pressure: 0.5,
        timestampMs: 300,
      },
    ]);
  });

  test('无 rect 或 rect 尺寸非正时使用 client 坐标；rect 抛错时回退 client 坐标', () => {
    const { platform, canvas } = createBrowserFixture();
    const events: PointerInputEvent[] = [];
    platform.input.onInput((event) => {
      if (event.kind === 'pointer') events.push(event);
    });

    canvas.rect = { left: 10, top: 20, width: 0, height: 100 };
    canvas.dispatch('pointerdown', pointerEventForDispatch({ clientX: 33, clientY: 44 }));

    canvas.rect = null;
    canvas.dispatch('pointerdown', pointerEventForDispatch({ clientX: 55, clientY: 66 }));

    const original = canvas.getBoundingClientRect.bind(canvas);
    canvas.getBoundingClientRect = () => {
      throw new Error('rect failed');
    };
    canvas.dispatch('pointerdown', pointerEventForDispatch({ clientX: 77, clientY: 88 }));
    canvas.getBoundingClientRect = original;

    expect(events.map((event) => [event.x, event.y])).toEqual([
      [33, 44],
      [55, 66],
      [77, 88],
    ]);
  });

  test('pressure 缺省为 0，pointerType 仅映射 mouse / touch / pen', () => {
    const { platform, canvas } = createBrowserFixture();
    const events: PointerInputEvent[] = [];
    platform.input.onInput((event) => {
      if (event.kind === 'pointer') events.push(event);
    });
    canvas.dispatch('pointerdown', {
      clientX: 10,
      clientY: 20,
      pointerId: 1,
      pointerType: 'Mouse',
      button: 0,
      buttons: 1,
      timeStamp: 1,
    });
    canvas.dispatch('pointerdown', {
      clientX: 10,
      clientY: 20,
      pointerId: 2,
      pointerType: 'pen',
      button: 1,
      buttons: 2,
      pressure: 0.3,
      timeStamp: 2,
    });

    expect(events[0]).toMatchObject({ pointerType: 'unknown', pressure: 0 });
    expect(events[1]).toMatchObject({ pointerType: 'pen', pressure: 0.3, button: 1 });
  });
});

describe('BrowserInputPlatform 键盘与滚轮归一化', () => {
  test('keydown / keyup 映射 code / key / repeat / timestamp；空 code 用 key，均空则忽略', () => {
    const { platform, win } = createBrowserFixture();
    const events: InputEvent[] = [];
    platform.input.onInput((event) => events.push(event));

    win.dispatch('keydown', { code: 'KeyW', key: 'w', repeat: false, timeStamp: 10 });
    win.dispatch('keyup', { code: 'KeyW', repeat: true, timeStamp: 20 });
    win.dispatch('keydown', { key: 'Enter', timeStamp: 30 });
    win.dispatch('keydown', { code: '', key: 'Escape', timeStamp: 40 });
    win.dispatch('keydown', { code: '', key: '', timeStamp: 50 });
    win.dispatch('keyup', {});
    win.dispatch('keydown', { code: 'Space', key: ' ', repeat: 'yes', timeStamp: Number.NaN });

    expect(events).toEqual([
      { kind: 'key', phase: 'down', code: 'KeyW', key: 'w', repeat: false, timestampMs: 10 },
      { kind: 'key', phase: 'up', code: 'KeyW', key: '', repeat: true, timestampMs: 20 },
      { kind: 'key', phase: 'down', code: 'Enter', key: 'Enter', repeat: false, timestampMs: 30 },
      { kind: 'key', phase: 'down', code: 'Escape', key: 'Escape', repeat: false, timestampMs: 40 },
      { kind: 'key', phase: 'down', code: 'Space', key: ' ', repeat: false, timestampMs: 0 },
    ]);
  });

  test('wheel 映射 delta 与坐标、时间戳，且不调用 preventDefault', () => {
    const { platform, canvas } = createBrowserFixture();
    const events: InputEvent[] = [];
    platform.input.onInput((event) => events.push(event));

    let preventDefaultCalls = 0;
    canvas.dispatch('wheel', {
      clientX: 30,
      clientY: 40,
      deltaX: 1.5,
      deltaY: -2,
      timeStamp: 55,
      preventDefault: () => {
        preventDefaultCalls += 1;
      },
    });
    canvas.dispatch('wheel', {
      clientX: 10,
      clientY: 20,
      deltaX: Number.NaN,
      deltaY: 'bad',
      timeStamp: 'bad',
    });

    expect(preventDefaultCalls).toBe(0);
    expect(events).toEqual([
      { kind: 'wheel', deltaX: 1.5, deltaY: -2, x: 60, y: 60, timestampMs: 55 },
      { kind: 'wheel', deltaX: 0, deltaY: 0, x: 0, y: 0, timestampMs: 0 },
    ]);
  });

  test('event.timeStamp 非有限时回退 timeStampMs，否则 0', () => {
    const { platform, win } = createBrowserFixture();
    const events: InputEvent[] = [];
    platform.input.onInput((event) => events.push(event));
    win.dispatch('keydown', {
      code: 'KeyA',
      key: 'a',
      repeat: false,
      timeStamp: Number.POSITIVE_INFINITY,
      timeStampMs: 42,
    });
    win.dispatch('keydown', {
      code: 'KeyB',
      key: 'b',
      repeat: false,
      timeStamp: 'invalid',
      timeStampMs: Number.NaN,
    });
    expect(events.map((event) => (event.kind === 'key' ? event.timestampMs : -1))).toEqual([42, 0]);
  });
});

describe('Platform 输入静态边界', () => {
  const repoRoot = resolve(import.meta.dir, '..');
  const platformSrc = resolve(repoRoot, 'packages', 'platform', 'src');
  const browserPath = resolve(platformSrc, 'browser.ts');

  function parseTs(path: string): ts.SourceFile {
    const source = readFileSync(path, 'utf8');
    return ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  }

  test('browser.ts 不以裸标识符引用 document / window（属性名除外）', () => {
    const sourceFile = parseTs(browserPath);
    const banned = new Set(['document', 'window']);
    const hits: string[] = [];

    const isPropertyName = (node: ts.Identifier): boolean => {
      const parent = node.parent;
      if (parent === undefined) return false;
      if (
        (ts.isPropertyAccessExpression(parent) ||
          ts.isPropertyAssignment(parent) ||
          ts.isPropertySignature(parent) ||
          ts.isPropertyDeclaration(parent) ||
          ts.isMethodSignature(parent) ||
          ts.isMethodDeclaration(parent) ||
          ts.isGetAccessorDeclaration(parent) ||
          ts.isSetAccessorDeclaration(parent)) &&
        parent.name === node
      ) {
        return true;
      }
      if (ts.isBindingElement(parent) && parent.propertyName === node) return true;
      return false;
    };

    const visit = (node: ts.Node): void => {
      if (ts.isIdentifier(node) && banned.has(node.text) && !isPropertyName(node)) {
        const location = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
        hits.push(`browser.ts:${location.line + 1}:${location.character + 1}: ${node.text}`);
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
    expect(hits).toEqual([]);
  });

  test('platform 层不依赖 @ventogame/input / @ventogame/graphics 或其他平台实现', () => {
    const files = ['types.ts', 'browser.ts', 'headless.ts', 'index.ts'];
    const allowedSpecifiers = new Set([
      '@ventogame/core',
      './types',
      './headless',
      './browser',
    ]);

    for (const file of files) {
      const sourceFile = parseTs(resolve(platformSrc, file));
      const specifiers: string[] = [];
      const visit = (node: ts.Node): void => {
        if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
          specifiers.push(node.moduleSpecifier.text);
        }
        ts.forEachChild(node, visit);
      };
      visit(sourceFile);

      for (const specifier of specifiers) {
        expect(allowedSpecifiers.has(specifier)).toBe(true);
        expect(specifier).not.toContain('graphics');
        expect(specifier).not.toContain('input');
      }
    }

    const packageJson = JSON.parse(
      readFileSync(resolve(repoRoot, 'packages', 'platform', 'package.json'), 'utf8'),
    ) as { readonly dependencies?: Readonly<Record<string, string>> };
    expect(Object.keys(packageJson.dependencies ?? {})).toEqual(['@ventogame/core']);
  });

  test('BrowserPlatform.input 存在且类型上属于 InputPlatform', () => {
    const { platform } = createBrowserFixture();
    expect(platform.input).toBeDefined();
    expect(typeof platform.input.onInput).toBe('function');
    expect(typeof platform.input.capabilities.pointer).toBe('boolean');
  });
});
