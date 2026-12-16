/**
 * InputState 挂起语义测试（广告态输入屏蔽）。
 *
 * 覆盖：suspend/resume/setSuspended 幂等与参数校验、挂起期间输入被忽略（含非法事件）、
 * 进入挂起时清空全部输入状态与边沿、恢复后无陈旧边沿、以及与 Engine AdState 的集成。
 */

import { describe, expect, test } from 'bun:test';

import { EngineError } from '../packages/core/src/index';
import { Engine } from '../packages/engine/src/index';
import { InputState } from '../packages/input/src/index';
import { HeadlessPlatform } from '../packages/platform/src/index';

const NOOP_SINK = { write(): void {} };

function captureError(fn: () => unknown): EngineError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(EngineError);
    return err as EngineError;
  }
  throw new Error('expected function to throw');
}

describe('InputState 挂起语义', () => {
  test('默认未挂起；suspend / resume / setSuspended 幂等', () => {
    const state = new InputState();
    expect(state.suspended).toBe(false);
    state.resume();
    expect(state.suspended).toBe(false);

    state.suspend();
    expect(state.suspended).toBe(true);
    state.suspend();
    state.setSuspended(true);
    expect(state.suspended).toBe(true);

    state.resume();
    expect(state.suspended).toBe(false);
    state.resume();
    state.setSuspended(false);
    expect(state.suspended).toBe(false);
  });

  test('setSuspended 非布尔参数抛 INVALID_ARGUMENT 且不改变状态', () => {
    const state = new InputState();
    const err = captureError(() => state.setSuspended('yes' as unknown as boolean));
    expect(err.code).toBe('INVALID_ARGUMENT');
    expect(err.hint).toBeDefined();
    expect(err.details?.suspended).toBe('yes');
    expect(state.suspended).toBe(false);

    state.suspend();
    const err2 = captureError(() => state.setSuspended(0 as unknown as boolean));
    expect(err2.code).toBe('INVALID_ARGUMENT');
    expect(state.suspended).toBe(true);
  });

  test('挂起期间忽略所有输入（含非法事件）且不产生边沿 / 事件缓冲 / 滚轮增量', () => {
    const state = new InputState();
    state.suspend();

    state.handleInput({
      kind: 'key',
      phase: 'down',
      code: 'KeyA',
      key: 'a',
      repeat: false,
      timestampMs: 1,
    });
    state.handleInput({
      kind: 'pointer',
      pointerId: 1,
      pointerType: 'mouse',
      phase: 'down',
      x: 5,
      y: 6,
      button: 0,
      buttons: 1,
      pressure: 0.5,
      timestampMs: 2,
    });
    state.handleInput({ kind: 'wheel', deltaX: 2, deltaY: 3, x: 5, y: 6, timestampMs: 3 });
    expect(() =>
      state.handleInput({ kind: 'bogus' } as unknown as Parameters<InputState['handleInput']>[0]),
    ).not.toThrow();
    expect(() =>
      state.handleInput(null as unknown as Parameters<InputState['handleInput']>[0]),
    ).not.toThrow();

    expect(state.isKeyDown('KeyA')).toBe(false);
    expect(state.wasKeyPressed('KeyA')).toBe(false);
    expect(state.wasKeyReleased('KeyA')).toBe(false);
    expect(state.getPressedKeys()).toEqual([]);
    expect(state.isPointerDown(0)).toBe(false);
    expect(state.wasPointerPressed(0)).toBe(false);
    expect(state.wasPointerReleased(0)).toBe(false);
    expect(state.getPointers()).toEqual([]);
    expect(state.getPointer(1)).toBeNull();
    expect(state.pointerPosition()).toEqual({ x: 0, y: 0 });
    expect(state.getWheelDelta()).toEqual({ x: 0, y: 0 });
    expect(state.getEvents()).toEqual([]);
    state.endFrame();
  });

  test('进入挂起时清空既有状态与边沿；恢复后旧按键 / 指针不产生陈旧 pressed / released', () => {
    const state = new InputState();
    state.handleInput({
      kind: 'key',
      phase: 'down',
      code: 'KeyW',
      key: 'w',
      repeat: false,
      timestampMs: 1,
    });
    state.handleInput({
      kind: 'pointer',
      pointerId: 7,
      pointerType: 'touch',
      phase: 'down',
      x: 12,
      y: 34,
      button: 0,
      buttons: 1,
      pressure: 1,
      timestampMs: 2,
    });
    state.handleInput({ kind: 'wheel', deltaX: 4, deltaY: 5, x: 12, y: 34, timestampMs: 3 });
    expect(state.isKeyDown('KeyW')).toBe(true);
    expect(state.wasKeyPressed('KeyW')).toBe(true);
    expect(state.isPointerDown(0)).toBe(true);
    expect(state.wasPointerPressed(0)).toBe(true);

    state.suspend();
    expect(state.isKeyDown('KeyW')).toBe(false);
    expect(state.wasKeyPressed('KeyW')).toBe(false);
    expect(state.wasKeyReleased('KeyW')).toBe(false);
    expect(state.getPressedKeys()).toEqual([]);
    expect(state.isPointerDown(0)).toBe(false);
    expect(state.wasPointerPressed(0)).toBe(false);
    expect(state.wasPointerReleased(0)).toBe(false);
    expect(state.getPointer(7)).toBeNull();
    expect(state.getPointers()).toEqual([]);
    expect(state.pointerPosition()).toEqual({ x: 0, y: 0 });
    expect(state.getWheelDelta()).toEqual({ x: 0, y: 0 });
    expect(state.getEvents()).toEqual([]);

    // 挂起期间收到 keyup / pointerup 也被忽略
    state.handleInput({
      kind: 'key',
      phase: 'up',
      code: 'KeyW',
      key: 'w',
      repeat: false,
      timestampMs: 4,
    });
    state.handleInput({
      kind: 'pointer',
      pointerId: 7,
      pointerType: 'touch',
      phase: 'up',
      x: 12,
      y: 34,
      button: 0,
      buttons: 0,
      pressure: 1,
      timestampMs: 5,
    });

    state.resume();
    expect(state.suspended).toBe(false);
    expect(state.isKeyDown('KeyW')).toBe(false);
    expect(state.wasKeyPressed('KeyW')).toBe(false);
    expect(state.wasKeyReleased('KeyW')).toBe(false);
    expect(state.isPointerDown(0)).toBe(false);
    expect(state.wasPointerPressed(0)).toBe(false);
    expect(state.wasPointerReleased(0)).toBe(false);
    expect(state.getPointer(7)).toBeNull();
    expect(state.getEvents()).toEqual([]);

    // 恢复后新输入正常产生边沿
    state.handleInput({
      kind: 'key',
      phase: 'down',
      code: 'KeyA',
      key: 'a',
      repeat: false,
      timestampMs: 6,
    });
    state.handleInput({
      kind: 'pointer',
      pointerId: 8,
      pointerType: 'mouse',
      phase: 'down',
      x: 1,
      y: 2,
      button: 1,
      buttons: 2,
      pressure: 0.5,
      timestampMs: 7,
    });
    expect(state.isKeyDown('KeyA')).toBe(true);
    expect(state.wasKeyPressed('KeyA')).toBe(true);
    expect(state.isPointerDown(1)).toBe(true);
    expect(state.wasPointerPressed(1)).toBe(true);
  });

  test('reset 清空状态但保留挂起标志；endFrame 在挂起态安全', () => {
    const state = new InputState();
    state.suspend();
    state.reset();
    expect(state.suspended).toBe(true);
    expect(() => state.endFrame()).not.toThrow();
    state.handleInput({
      kind: 'key',
      phase: 'down',
      code: 'KeyA',
      key: 'a',
      repeat: false,
      timestampMs: 0,
    });
    expect(state.isKeyDown('KeyA')).toBe(false);
    state.resume();
    expect(state.suspended).toBe(false);
  });

  test('与 Engine AdState 集成：通过 inputShield 自动挂起 / 恢复', () => {
    const input = new InputState();
    const platform = new HeadlessPlatform({ frameDeltaMs: 16 });
    const engine = new Engine({ platform, logSink: NOOP_SINK, inputShield: input });
    engine.start();

    input.handleInput({
      kind: 'key',
      phase: 'down',
      code: 'ArrowUp',
      key: 'ArrowUp',
      repeat: false,
      timestampMs: 1,
    });
    expect(input.isKeyDown('ArrowUp')).toBe(true);
    input.endFrame();

    engine.enterAdState();
    expect(engine.inputShielded).toBe(true);
    expect(input.suspended).toBe(true);
    expect(input.isKeyDown('ArrowUp')).toBe(false);

    input.handleInput({
      kind: 'key',
      phase: 'down',
      code: 'Enter',
      key: 'Enter',
      repeat: false,
      timestampMs: 2,
    });
    expect(input.isKeyDown('Enter')).toBe(false);

    engine.exitAdState();
    expect(engine.inputShielded).toBe(false);
    expect(input.suspended).toBe(false);
    expect(input.wasKeyPressed('ArrowUp')).toBe(false);
    expect(input.wasKeyPressed('Enter')).toBe(false);
    expect(input.isKeyDown('Enter')).toBe(false);

    input.handleInput({
      kind: 'key',
      phase: 'down',
      code: 'Escape',
      key: 'Escape',
      repeat: false,
      timestampMs: 3,
    });
    expect(input.isKeyDown('Escape')).toBe(true);
    expect(input.wasKeyPressed('Escape')).toBe(true);
    engine.dispose();
  });
});
