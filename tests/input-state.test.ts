import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as ts from 'typescript';

import { EngineError } from '../packages/core/src/index';
import { bindPlatformInput, InputState, type PointerSnapshot } from '../packages/input/src/index';
import {
  HeadlessPlatform,
  type InputEvent,
  type InputPlatform,
  type KeyInputEvent,
  type PointerInputEvent,
  type WheelInputEvent,
} from '../packages/platform/src/index';

// ── 测试夹具 ───────────────────────────────────────────────────────

function keyEvent(
  phase: KeyInputEvent['phase'],
  code: string,
  overrides: Partial<Omit<KeyInputEvent, 'kind' | 'phase' | 'code'>> = {},
): KeyInputEvent {
  return {
    kind: 'key',
    phase,
    code,
    key: overrides.key ?? '',
    repeat: overrides.repeat ?? false,
    timestampMs: overrides.timestampMs ?? 0,
  };
}

function pointerEvent(overrides: Partial<PointerInputEvent> = {}): PointerInputEvent {
  return {
    kind: 'pointer',
    pointerId: 1,
    pointerType: 'mouse',
    phase: 'down',
    x: 0,
    y: 0,
    button: 0,
    buttons: 1,
    pressure: 0.5,
    timestampMs: 0,
    ...overrides,
  };
}

function moveEvent(overrides: Partial<PointerInputEvent> = {}): PointerInputEvent {
  return pointerEvent({ phase: 'move', button: -1, buttons: 1, ...overrides });
}

function upEvent(overrides: Partial<PointerInputEvent> = {}): PointerInputEvent {
  return pointerEvent({ phase: 'up', button: 0, buttons: 0, ...overrides });
}

function cancelEvent(overrides: Partial<PointerInputEvent> = {}): PointerInputEvent {
  return pointerEvent({ phase: 'cancel', button: -1, buttons: 0, ...overrides });
}

function wheelEvent(overrides: Partial<Omit<WheelInputEvent, 'kind'>> = {}): WheelInputEvent {
  return {
    kind: 'wheel',
    deltaX: overrides.deltaX ?? 0,
    deltaY: overrides.deltaY ?? 0,
    x: overrides.x ?? 0,
    y: overrides.y ?? 0,
    timestampMs: overrides.timestampMs ?? 0,
  };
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

function expectInvalidArgument(state: InputState, event: unknown): void {
  const err = captureError(() => state.handleInput(event as InputEvent));
  expect(err.code).toBe('INVALID_ARGUMENT');
  expect(err.hint).toBeDefined();
}

// ── 键盘 ──────────────────────────────────────────────────────────

describe('InputState 键盘状态', () => {
  test('keydown / keyup 持续状态与边沿', () => {
    const state = new InputState();
    state.handleInput(keyEvent('down', 'KeyW', { key: 'w' }));

    expect(state.isKeyDown('KeyW')).toBe(true);
    expect(state.wasKeyPressed('KeyW')).toBe(true);
    expect(state.wasKeyReleased('KeyW')).toBe(false);
    expect(state.getPressedKeys()).toEqual(['KeyW']);

    state.endFrame();
    expect(state.isKeyDown('KeyW')).toBe(true);
    expect(state.wasKeyPressed('KeyW')).toBe(false);

    state.handleInput(keyEvent('up', 'KeyW', { key: 'w' }));
    expect(state.isKeyDown('KeyW')).toBe(false);
    expect(state.wasKeyPressed('KeyW')).toBe(false);
    expect(state.wasKeyReleased('KeyW')).toBe(true);
    expect(state.getPressedKeys()).toEqual([]);

    state.endFrame();
    expect(state.wasKeyReleased('KeyW')).toBe(false);
  });

  test('重复 down / repeat 不刷新 pressed 边沿；getPressedKeys 按字典序', () => {
    const state = new InputState();
    state.handleInput(keyEvent('down', 'KeyS'));
    state.handleInput(keyEvent('down', 'KeyA'));
    state.handleInput(keyEvent('down', 'KeyB'));
    expect(state.getPressedKeys()).toEqual(['KeyA', 'KeyB', 'KeyS']);

    state.endFrame();
    state.handleInput(keyEvent('down', 'KeyA')); // 已按下：重复 down 不产生边沿
    expect(state.wasKeyPressed('KeyA')).toBe(false);

    state.handleInput(keyEvent('down', 'KeyA', { repeat: true }));
    expect(state.wasKeyPressed('KeyA')).toBe(false);

    // repeat 事件即使此前未记录 down，也保持 down 但不产生 pressed 边沿
    state.handleInput(keyEvent('down', 'KeyC', { repeat: true }));
    expect(state.isKeyDown('KeyC')).toBe(true);
    expect(state.wasKeyPressed('KeyC')).toBe(false);
    expect(state.getPressedKeys()).toEqual(['KeyA', 'KeyB', 'KeyC', 'KeyS']);
  });

  test('幽灵 keyup 不产生 released 边沿', () => {
    const state = new InputState();
    state.handleInput(keyEvent('up', 'KeyQ'));

    expect(state.isKeyDown('KeyQ')).toBe(false);
    expect(state.wasKeyPressed('KeyQ')).toBe(false);
    expect(state.wasKeyReleased('KeyQ')).toBe(false);
    expect(state.getEvents()).toHaveLength(1);
  });

  test('同一帧多次 press / release 保留边沿直到 endFrame', () => {
    const state = new InputState();
    state.handleInput(keyEvent('down', 'KeyA'));
    state.handleInput(keyEvent('up', 'KeyA'));
    state.handleInput(keyEvent('down', 'KeyA'));

    expect(state.isKeyDown('KeyA')).toBe(true);
    expect(state.wasKeyPressed('KeyA')).toBe(true);
    expect(state.wasKeyReleased('KeyA')).toBe(true);
    expect(state.getEvents()).toHaveLength(3);

    state.endFrame();
    expect(state.isKeyDown('KeyA')).toBe(true);
    expect(state.wasKeyPressed('KeyA')).toBe(false);
    expect(state.wasKeyReleased('KeyA')).toBe(false);
    expect(state.getEvents()).toEqual([]);

    state.handleInput(keyEvent('up', 'KeyA'));
    expect(state.isKeyDown('KeyA')).toBe(false);
    expect(state.wasKeyReleased('KeyA')).toBe(true);
  });

  test('非法键盘事件抛 INVALID_ARGUMENT 且不修改状态', () => {
    const state = new InputState();
    state.handleInput(keyEvent('down', 'KeyA'));
    state.endFrame();
    state.handleInput(keyEvent('down', 'KeyB'));
    state.handleInput(wheelEvent({ deltaX: 2, deltaY: 3 }));

    const eventsBefore = state.getEvents();
    const wheelBefore = state.getWheelDelta();

    const badEvents: unknown[] = [
      null,
      'KeyB',
      { kind: 'gamepad', phase: 'down' },
      { kind: 'key', phase: 'press', code: 'KeyA', key: 'a', repeat: false, timestampMs: 0 },
      { kind: 'key', phase: 'down', code: '', key: 'a', repeat: false, timestampMs: 0 },
      { kind: 'key', phase: 'down', code: 42, key: 'a', repeat: false, timestampMs: 0 },
      { kind: 'key', phase: 'down', code: 'KeyA', key: 42, repeat: false, timestampMs: 0 },
      { kind: 'key', phase: 'down', code: 'KeyA', key: 'a', repeat: 'no', timestampMs: 0 },
      { kind: 'key', phase: 'down', code: 'KeyA', key: 'a', repeat: false, timestampMs: Number.NaN },
      { kind: 'key', phase: 'down', code: 'KeyA', key: 'a', repeat: false },
    ];

    for (const bad of badEvents) {
      expectInvalidArgument(state, bad);
      expect(state.isKeyDown('KeyA')).toBe(true);
      expect(state.isKeyDown('KeyB')).toBe(true);
      expect(state.wasKeyPressed('KeyB')).toBe(true);
      expect(state.getEvents()).toEqual(eventsBefore);
      expect(state.getWheelDelta()).toEqual(wheelBefore);
      expect(state.pointerPosition()).toEqual({ x: 0, y: 0 });
    }
  });
});

// ── 指针 ──────────────────────────────────────────────────────────

describe('InputState 指针状态', () => {
  test('down / move / up 更新快照、坐标与边沿', () => {
    const state = new InputState();
    state.handleInput(
      pointerEvent({
        pointerId: 1,
        pointerType: 'mouse',
        phase: 'down',
        x: 10,
        y: 20,
        button: 0,
        buttons: 1,
        pressure: 0.5,
        timestampMs: 100,
      }),
    );

    expect(state.isPointerDown()).toBe(true);
    expect(state.isPointerDown(0)).toBe(true);
    expect(state.isPointerDown(1)).toBe(false);
    expect(state.wasPointerPressed(0)).toBe(true);
    expect(state.wasPointerReleased(0)).toBe(false);
    expect(state.pointerPosition()).toEqual({ x: 10, y: 20 });

    const expectedDown: PointerSnapshot = {
      pointerId: 1,
      pointerType: 'mouse',
      phase: 'down',
      x: 10,
      y: 20,
      button: 0,
      buttons: 1,
      pressure: 0.5,
      down: true,
      timestampMs: 100,
    };
    expect(state.getPointer(1)).toEqual(expectedDown);
    expect(state.getPointers()).toEqual([expectedDown]);
    expect(state.getPointer(2)).toBeNull();

    state.handleInput(moveEvent({ pointerId: 1, x: 30, y: 40, buttons: 1 }));
    expect(state.isPointerDown(0)).toBe(true);
    expect(state.wasPointerPressed(0)).toBe(true);
    expect(state.wasPointerReleased(0)).toBe(false);
    expect(state.pointerPosition()).toEqual({ x: 30, y: 40 });
    expect(state.getPointer(1)).toMatchObject({
      phase: 'move',
      x: 30,
      y: 40,
      down: true,
      buttons: 1,
    });

    state.endFrame();
    expect(state.wasPointerPressed(0)).toBe(false);
    expect(state.isPointerDown(0)).toBe(true);

    state.handleInput(upEvent({ pointerId: 1, x: 50, y: 60, button: 0, buttons: 0 }));
    expect(state.isPointerDown(0)).toBe(false);
    expect(state.isPointerDown(1)).toBe(false);
    expect(state.wasPointerReleased(0)).toBe(true);
    expect(state.getPointers()).toEqual([]);
    expect(state.pointerPosition()).toEqual({ x: 50, y: 60 });
    expect(state.getPointer(1)).toMatchObject({
      phase: 'up',
      x: 50,
      y: 60,
      buttons: 0,
      down: false,
    });

    state.endFrame();
    expect(state.wasPointerReleased(0)).toBe(false);
    expect(state.getPointer(1)?.down).toBe(false);
  });

  test('pointerdown 即使 buttons 缺省也置对应按钮位；getPointer 缺省 pointerId 0', () => {
    const state = new InputState();
    state.handleInput(pointerEvent({ pointerId: 0, phase: 'down', button: 1, buttons: 0 }));

    expect(state.getPointer()?.pointerId).toBe(0);
    expect(state.getPointer()?.buttons).toBe(2);
    expect(state.isPointerDown(1)).toBe(true);
    expect(state.wasPointerPressed(1)).toBe(true);
    expect(state.isPointerDown(0)).toBe(false);
    expect(state.wasPointerPressed(0)).toBe(false);
    expect(state.getPointer(-1)).toBeNull();
    expect(state.getPointer(1.5)).toBeNull();
  });

  test('多触点：活跃位掩码聚合、释放仅影响该 pointer、pointerId 升序', () => {
    const state = new InputState();
    state.handleInput(
      pointerEvent({ pointerId: 9, pointerType: 'touch', phase: 'down', x: 1, y: 2, button: 0, buttons: 1 }),
    );
    state.handleInput(
      pointerEvent({ pointerId: 2, pointerType: 'touch', phase: 'down', x: 3, y: 4, button: 0, buttons: 1 }),
    );

    expect(state.getPointers().map((pointer) => pointer.pointerId)).toEqual([2, 9]);
    expect(state.isPointerDown(0)).toBe(true);
    expect(state.wasPointerPressed(0)).toBe(true);

    state.endFrame();
    state.handleInput(
      upEvent({ pointerId: 9, pointerType: 'touch', button: 0, buttons: 0, x: 5, y: 6 }),
    );
    expect(state.isPointerDown(0)).toBe(true);
    expect(state.wasPointerReleased(0)).toBe(false);
    expect(state.getPointers().map((pointer) => pointer.pointerId)).toEqual([2]);
    expect(state.getPointer(9)?.down).toBe(false);
    expect(state.pointerPosition()).toEqual({ x: 5, y: 6 });

    state.handleInput(
      upEvent({ pointerId: 2, pointerType: 'touch', button: 0, buttons: 0, x: 7, y: 8 }),
    );
    expect(state.isPointerDown(0)).toBe(false);
    expect(state.wasPointerReleased(0)).toBe(true);
    expect(state.getPointers()).toEqual([]);
  });

  test('多 button：move 改变 buttons 位掩码产生按下 / 释放边沿', () => {
    const state = new InputState();
    state.handleInput(pointerEvent({ pointerId: 1, phase: 'down', button: 0, buttons: 1 }));
    expect(state.wasPointerPressed(0)).toBe(true);
    expect(state.wasPointerPressed(1)).toBe(false);

    state.endFrame();
    state.handleInput(moveEvent({ pointerId: 1, button: -1, buttons: 3 }));
    expect(state.isPointerDown(0)).toBe(true);
    expect(state.isPointerDown(1)).toBe(true);
    expect(state.wasPointerPressed(0)).toBe(false);
    expect(state.wasPointerPressed(1)).toBe(true);

    state.handleInput(moveEvent({ pointerId: 1, button: -1, buttons: 1 }));
    expect(state.isPointerDown(0)).toBe(true);
    expect(state.isPointerDown(1)).toBe(false);
    expect(state.wasPointerReleased(1)).toBe(true);
    expect(state.wasPointerPressed(1)).toBe(true); // 同帧边沿保留

    state.handleInput(upEvent({ pointerId: 1, button: 0, buttons: 0 }));
    expect(state.isPointerDown(0)).toBe(false);
    expect(state.wasPointerReleased(0)).toBe(true);
    expect(state.getPointer(1)?.buttons).toBe(0);

    state.endFrame();
    expect(state.wasPointerPressed(1)).toBe(false);
    expect(state.wasPointerReleased(1)).toBe(false);
    expect(state.wasPointerReleased(0)).toBe(false);
  });

  test('pointercancel 视为释放：清除该 pointer 全部按钮并产生 released 边沿', () => {
    const state = new InputState();
    state.handleInput(pointerEvent({ pointerId: 4, phase: 'down', button: 0, buttons: 3 }));
    expect(state.isPointerDown(0)).toBe(true);
    expect(state.isPointerDown(1)).toBe(true);

    state.endFrame();
    state.handleInput(cancelEvent({ pointerId: 4, x: 11, y: 12 }));
    expect(state.isPointerDown(0)).toBe(false);
    expect(state.isPointerDown(1)).toBe(false);
    expect(state.wasPointerReleased(0)).toBe(true);
    expect(state.wasPointerReleased(1)).toBe(true);
    expect(state.getPointers()).toEqual([]);
    expect(state.getPointer(4)).toMatchObject({
      phase: 'cancel',
      x: 11,
      y: 12,
      down: false,
      buttons: 0,
    });
    expect(state.pointerPosition()).toEqual({ x: 11, y: 12 });
  });

  test('同一帧 press / release 保留边沿直到 endFrame', () => {
    const state = new InputState();
    state.handleInput(pointerEvent({ pointerId: 1, phase: 'down' }));
    state.handleInput(upEvent({ pointerId: 1 }));

    expect(state.isPointerDown(0)).toBe(false);
    expect(state.wasPointerPressed(0)).toBe(true);
    expect(state.wasPointerReleased(0)).toBe(true);
    expect(state.getPointers()).toEqual([]);

    state.endFrame();
    expect(state.wasPointerPressed(0)).toBe(false);
    expect(state.wasPointerReleased(0)).toBe(false);
  });

  test('幽灵 up 不产生 released 边沿，但保留最近快照与位置', () => {
    const state = new InputState();
    state.handleInput(upEvent({ pointerId: 42, button: 0, buttons: 0, x: 2, y: 3 }));

    expect(state.wasPointerPressed(0)).toBe(false);
    expect(state.wasPointerReleased(0)).toBe(false);
    expect(state.isPointerDown(0)).toBe(false);
    expect(state.getPointers()).toEqual([]);
    expect(state.getPointer(42)).toMatchObject({ down: false, x: 2, y: 3 });
    expect(state.pointerPosition()).toEqual({ x: 2, y: 3 });
  });

  test('越界按钮查询返回 false', () => {
    const state = new InputState();
    state.handleInput(pointerEvent({ pointerId: 1, phase: 'down', button: 0, buttons: 1 }));
    expect(state.isPointerDown(-1)).toBe(false);
    expect(state.isPointerDown(31)).toBe(false);
    expect(state.isPointerDown(1.5)).toBe(false);
    expect(state.wasPointerPressed(-1)).toBe(false);
    expect(state.wasPointerPressed(31)).toBe(false);
    expect(state.wasPointerReleased(-1)).toBe(false);
    expect(state.wasPointerReleased(31)).toBe(false);
  });

  test('非法指针事件抛 INVALID_ARGUMENT 且不修改状态', () => {
    const state = new InputState();
    state.handleInput(pointerEvent({ pointerId: 1, phase: 'down', x: 5, y: 6, button: 0, buttons: 1 }));
    state.endFrame();
    state.handleInput(pointerEvent({ pointerId: 2, phase: 'down', x: 7, y: 8, button: 1, buttons: 2 }));

    const pointerBefore = state.getPointer(2);
    const eventsBefore = state.getEvents();
    const positionBefore = state.pointerPosition();

    const badEvents: unknown[] = [
      { kind: 'pointer', pointerId: 3, pointerType: 'mouse', phase: 'down', x: Number.NaN, y: 0, button: 0, buttons: 1, pressure: 0.5, timestampMs: 0 },
      { kind: 'pointer', pointerId: 3, pointerType: 'mouse', phase: 'down', x: 0, y: Number.POSITIVE_INFINITY, button: 0, buttons: 1, pressure: 0.5, timestampMs: 0 },
      { kind: 'pointer', pointerId: 3, pointerType: 'mouse', phase: 'down', x: '0', y: 0, button: 0, buttons: 1, pressure: 0.5, timestampMs: 0 },
      { kind: 'pointer', pointerId: -1, pointerType: 'mouse', phase: 'down', x: 0, y: 0, button: 0, buttons: 1, pressure: 0.5, timestampMs: 0 },
      { kind: 'pointer', pointerId: 1.5, pointerType: 'mouse', phase: 'down', x: 0, y: 0, button: 0, buttons: 1, pressure: 0.5, timestampMs: 0 },
      { kind: 'pointer', pointerId: 3, pointerType: 'stylus', phase: 'down', x: 0, y: 0, button: 0, buttons: 1, pressure: 0.5, timestampMs: 0 },
      { kind: 'pointer', pointerId: 3, pointerType: 'mouse', phase: 'press', x: 0, y: 0, button: 0, buttons: 1, pressure: 0.5, timestampMs: 0 },
      { kind: 'pointer', pointerId: 3, pointerType: 'mouse', phase: 'down', x: 0, y: 0, button: -1, buttons: 1, pressure: 0.5, timestampMs: 0 },
      { kind: 'pointer', pointerId: 3, pointerType: 'mouse', phase: 'down', x: 0, y: 0, button: 31, buttons: 1, pressure: 0.5, timestampMs: 0 },
      { kind: 'pointer', pointerId: 3, pointerType: 'mouse', phase: 'up', x: 0, y: 0, button: 1.5, buttons: 0, pressure: 0.5, timestampMs: 0 },
      { kind: 'pointer', pointerId: 3, pointerType: 'mouse', phase: 'move', x: 0, y: 0, button: 0, buttons: 1, pressure: 0.5, timestampMs: 0 },
      { kind: 'pointer', pointerId: 3, pointerType: 'mouse', phase: 'move', x: 0, y: 0, button: -1, buttons: -1, pressure: 0.5, timestampMs: 0 },
      { kind: 'pointer', pointerId: 3, pointerType: 'mouse', phase: 'move', x: 0, y: 0, button: -1, buttons: 1.5, pressure: 0.5, timestampMs: 0 },
      { kind: 'pointer', pointerId: 3, pointerType: 'mouse', phase: 'move', x: 0, y: 0, button: -1, buttons: 0x80000000, pressure: 0.5, timestampMs: 0 },
      { kind: 'pointer', pointerId: 3, pointerType: 'mouse', phase: 'down', x: 0, y: 0, button: 0, buttons: 1, pressure: -0.1, timestampMs: 0 },
      { kind: 'pointer', pointerId: 3, pointerType: 'mouse', phase: 'down', x: 0, y: 0, button: 0, buttons: 1, pressure: 1.1, timestampMs: 0 },
      { kind: 'pointer', pointerId: 3, pointerType: 'mouse', phase: 'down', x: 0, y: 0, button: 0, buttons: 1, pressure: Number.NaN, timestampMs: 0 },
      { kind: 'pointer', pointerId: 3, pointerType: 'mouse', phase: 'down', x: 0, y: 0, button: 0, buttons: 1, timestampMs: Number.NaN },
      { kind: 'pointer', pointerId: 3, pointerType: 'mouse', phase: 'down', x: 0, y: 0, button: 0, buttons: 1, pressure: 0.5 },
    ];

    for (const bad of badEvents) {
      expectInvalidArgument(state, bad);
      expect(state.getPointer(2)).toEqual(pointerBefore);
      expect(state.isPointerDown(1)).toBe(true);
      expect(state.wasPointerPressed(1)).toBe(true);
      expect(state.getEvents()).toEqual(eventsBefore);
      expect(state.pointerPosition()).toEqual(positionBefore);
      expect(state.getPointer(3)).toBeNull();
    }
  });
});

// ── 滚轮与事件缓冲 ────────────────────────────────────────────────

describe('InputState 滚轮与事件缓冲', () => {
  test('wheel 增量同帧累计，endFrame 清零', () => {
    const state = new InputState();
    state.handleInput(wheelEvent({ deltaX: 4, deltaY: -2, x: 1, y: 2 }));
    state.handleInput(wheelEvent({ deltaX: 1, deltaY: 3, x: 3, y: 4 }));

    expect(state.getWheelDelta()).toEqual({ x: 5, y: 1 });
    expect(state.getEvents()).toHaveLength(2);

    state.endFrame();
    expect(state.getWheelDelta()).toEqual({ x: 0, y: 0 });
    expect(state.getEvents()).toEqual([]);
  });

  test('非法 wheel 事件抛 INVALID_ARGUMENT 且不修改滚轮 / 事件缓冲', () => {
    const state = new InputState();
    state.handleInput(wheelEvent({ deltaX: 4, deltaY: -2 }));
    const eventsBefore = state.getEvents();

    const badEvents: unknown[] = [
      wheelEvent({ deltaX: Number.NaN }),
      wheelEvent({ deltaY: Number.POSITIVE_INFINITY }),
      wheelEvent({ x: Number.NaN }),
      wheelEvent({ y: Number.NEGATIVE_INFINITY }),
      { kind: 'wheel', deltaX: 1, deltaY: 2, x: 0, y: 0 },
      { kind: 'wheel', deltaX: '1', deltaY: 2, x: 0, y: 0, timestampMs: 0 },
    ];

    for (const bad of badEvents) {
      expectInvalidArgument(state, bad);
      expect(state.getWheelDelta()).toEqual({ x: 4, y: -2 });
      expect(state.getEvents()).toEqual(eventsBefore);
    }
  });

  test('getEvents 返回只读数组副本并保留事件引用；endFrame 清空', () => {
    const state = new InputState();
    const event = keyEvent('down', 'KeyA');
    state.handleInput(event);

    const snapshot = state.getEvents();
    expect(snapshot).toHaveLength(1);
    expect(snapshot[0]).toBe(event);

    (snapshot as InputEvent[]).push(event);
    expect(snapshot).toHaveLength(2);
    expect(state.getEvents()).toHaveLength(1);

    state.endFrame();
    expect(state.getEvents()).toEqual([]);
  });

  test('endFrame 保留持续状态（按键 down、指针、位置）', () => {
    const state = new InputState();
    state.handleInput(keyEvent('down', 'KeyA'));
    state.handleInput(pointerEvent({ pointerId: 1, phase: 'down', x: 9, y: 10 }));
    state.handleInput(wheelEvent({ deltaX: 2, deltaY: 3 }));

    state.endFrame();

    expect(state.isKeyDown('KeyA')).toBe(true);
    expect(state.isPointerDown(0)).toBe(true);
    expect(state.pointerPosition()).toEqual({ x: 9, y: 10 });
    expect(state.getWheelDelta()).toEqual({ x: 0, y: 0 });
    expect(state.getEvents()).toEqual([]);
  });

  test('timestampMs 接受任意有限数字（含负值），事件缓冲保留原值', () => {
    const state = new InputState();
    state.handleInput(keyEvent('down', 'KeyA', { timestampMs: -5 }));
    state.handleInput(pointerEvent({ pointerId: 1, phase: 'down', timestampMs: -2 }));
    state.handleInput(wheelEvent({ deltaX: 1, timestampMs: -1 }));

    expect(state.getEvents().map((event) => event.timestampMs)).toEqual([-5, -2, -1]);
    expect(state.getPointer(1)?.timestampMs).toBe(-2);
  });

  test('reset 清空全部状态、指针、边沿、滚轮与事件缓冲', () => {
    const state = new InputState();
    state.handleInput(keyEvent('down', 'KeyA'));
    state.handleInput(pointerEvent({ pointerId: 1, phase: 'down', x: 9, y: 10 }));
    state.handleInput(wheelEvent({ deltaX: 2, deltaY: 3 }));

    state.reset();

    expect(state.isKeyDown('KeyA')).toBe(false);
    expect(state.wasKeyPressed('KeyA')).toBe(false);
    expect(state.wasKeyReleased('KeyA')).toBe(false);
    expect(state.getPressedKeys()).toEqual([]);
    expect(state.isPointerDown(0)).toBe(false);
    expect(state.wasPointerPressed(0)).toBe(false);
    expect(state.wasPointerReleased(0)).toBe(false);
    expect(state.pointerPosition()).toEqual({ x: 0, y: 0 });
    expect(state.getPointer(1)).toBeNull();
    expect(state.getPointers()).toEqual([]);
    expect(state.getWheelDelta()).toEqual({ x: 0, y: 0 });
    expect(state.getEvents()).toEqual([]);
  });
});

// ── bindPlatformInput ─────────────────────────────────────────────

describe('bindPlatformInput', () => {
  test('转发 HeadlessInputPlatform 事件并在取消后停止', () => {
    const platform = new HeadlessPlatform();
    const state = new InputState();
    const off = bindPlatformInput(platform.input, state);

    platform.input.emitKey({ phase: 'down', code: 'KeyA', key: 'a', repeat: false, timestampMs: 1 });
    platform.input.emitPointer({
      pointerId: 1,
      pointerType: 'touch',
      phase: 'down',
      x: 5,
      y: 6,
      button: 0,
      buttons: 1,
      pressure: 0.5,
      timestampMs: 2,
    });
    platform.input.emitWheel({ deltaX: 1, deltaY: 2, x: 5, y: 6, timestampMs: 3 });

    expect(state.isKeyDown('KeyA')).toBe(true);
    expect(state.isPointerDown(0)).toBe(true);
    expect(state.pointerPosition()).toEqual({ x: 5, y: 6 });
    expect(state.getWheelDelta()).toEqual({ x: 1, y: 2 });
    expect(state.getEvents()).toHaveLength(3);

    off();
    off();
    platform.input.emitKey({ phase: 'up', code: 'KeyA', key: 'a', repeat: false, timestampMs: 4 });
    expect(state.isKeyDown('KeyA')).toBe(true);
    expect(state.getEvents()).toHaveLength(3);
  });

  test('返回平台的 Unsubscribe 并调用它', () => {
    let capturedListener: ((event: InputEvent) => void) | null = null;
    let unsubscribeCalls = 0;
    const fake: InputPlatform = {
      capabilities: { pointer: false, touch: false, keyboard: false, wheel: false, multiTouch: false },
      onInput(listener) {
        capturedListener = listener;
        return () => {
          unsubscribeCalls += 1;
        };
      },
    };
    const state = new InputState();
    const off = bindPlatformInput(fake, state);

    expect(capturedListener).not.toBeNull();
    const listener = capturedListener as unknown as (event: InputEvent) => void;
    listener(keyEvent('down', 'KeyB'));
    expect(state.isKeyDown('KeyB')).toBe(true);

    off();
    expect(unsubscribeCalls).toBe(1);
  });

  test('重复绑定合法：各自独立取消', () => {
    const platform = new HeadlessPlatform();
    const stateA = new InputState();
    const stateB = new InputState();
    const offA = bindPlatformInput(platform.input, stateA);
    const offB = bindPlatformInput(platform.input, stateB);

    platform.input.emitKey({ phase: 'down', code: 'KeyA', key: 'a', repeat: false, timestampMs: 1 });
    expect(stateA.isKeyDown('KeyA')).toBe(true);
    expect(stateB.isKeyDown('KeyA')).toBe(true);

    offA();
    offA();
    platform.input.emitKey({ phase: 'down', code: 'KeyB', key: 'b', repeat: false, timestampMs: 2 });
    expect(stateA.isKeyDown('KeyB')).toBe(false);
    expect(stateB.isKeyDown('KeyB')).toBe(true);

    offB();
    platform.input.emitKey({ phase: 'down', code: 'KeyC', key: 'c', repeat: false, timestampMs: 3 });
    expect(stateB.isKeyDown('KeyC')).toBe(false);
  });
});

// ── 静态边界 ──────────────────────────────────────────────────────

describe('@ventogame/input 静态边界', () => {
  const repoRoot = resolve(import.meta.dir, '..');
  const packageDir = resolve(repoRoot, 'packages', 'input');
  const srcDir = resolve(packageDir, 'src');

  test('不引用 DOM / window / document / navigator 标识符，不导入平台实现或渲染包', () => {
    const files = readdirSync(srcDir).filter((name) => name.endsWith('.ts'));
    expect(files.length).toBeGreaterThan(0);
    const allowedSpecifiers = new Set(['@ventogame/core', '@ventogame/platform']);
    const bannedIdentifiers = new Set(['window', 'document', 'navigator']);

    for (const file of files) {
      const path = resolve(srcDir, file);
      const source = readFileSync(path, 'utf8');
      const sourceFile = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
      const badIdentifiers: string[] = [];
      const specifiers: string[] = [];

      const visit = (node: ts.Node): void => {
        if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
          specifiers.push(node.moduleSpecifier.text);
        }
        if (ts.isIdentifier(node) && bannedIdentifiers.has(node.text)) {
          badIdentifiers.push(node.text);
        }
        ts.forEachChild(node, visit);
      };
      visit(sourceFile);

      expect(badIdentifiers).toEqual([]);
      for (const specifier of specifiers) {
        expect(allowedSpecifiers.has(specifier)).toBe(true);
      }
      expect(source.toLowerCase()).not.toContain('wechat');
      expect(source.toLowerCase()).not.toContain('douyin');
      expect(source.toLowerCase()).not.toContain('graphics');
    }
  });

  test('依赖仅 @ventogame/core 与 @ventogame/platform，无第三方依赖', () => {
    const packageJson = JSON.parse(readFileSync(resolve(packageDir, 'package.json'), 'utf8')) as {
      readonly name?: string;
      readonly type?: string;
      readonly main?: string;
      readonly types?: string;
      readonly exports?: Record<string, string>;
      readonly dependencies?: Readonly<Record<string, string>>;
      readonly devDependencies?: Readonly<Record<string, string>>;
    };

    expect(packageJson.name).toBe('@ventogame/input');
    expect(packageJson.type).toBe('module');
    expect(packageJson.main).toBe('./src/index.ts');
    expect(packageJson.types).toBe('./src/index.ts');
    expect(packageJson.exports?.['.']).toBe('./src/index.ts');
    expect(Object.keys(packageJson.dependencies ?? {}).sort()).toEqual([
      '@ventogame/core',
      '@ventogame/platform',
    ]);
    expect(Object.values(packageJson.dependencies ?? {})).toEqual(['workspace:*', 'workspace:*']);
    expect(packageJson.devDependencies).toBeUndefined();
  });
});
