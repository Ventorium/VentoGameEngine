/**
 * Runtime 输入状态（ADR-0023 §2）。
 *
 * - 只依赖 `@ventogame/core`（错误 / 事件类型）与 `@ventogame/platform` 的输入事件类型；
 *   不导入任何平台实现类，不引用 DOM / GPU / 业务类型。
 * - 纯状态模块：由 `bindPlatformInput` 或测试直接驱动 `handleInput`。
 * - 边沿语义：`wasKeyPressed` / `wasPointerPressed` 等只在从“未按下”变为“按下”时为真；
 *   同一帧内多次按下 / 释放保留边沿直到 `endFrame()`；`endFrame()` 只清理本帧边沿、
 *   滚轮增量与事件缓冲，保留持续按住状态与指针位置。
 * - 挂起语义（`suspend()` / `resume()` / `setSuspended()` / `suspended`，用于广告态
 *   输入屏蔽）：挂起期间 `handleInput` 忽略全部事件（不校验、不更新、不产生边沿）；
 *   进入挂起时清空全部输入状态与边沿，恢复后旧按键 / 指针不会产生陈旧 pressed 边沿。
 */

import { EngineError, type Unsubscribe } from '@ventogame/core';
import type {
  InputEvent,
  InputPlatform,
  KeyInputEvent,
  PointerInputEvent,
  PointerPhase,
  PointerType,
  WheelInputEvent,
} from '@ventogame/platform';

/** 指针 / 触摸点快照（不可变副本）。 */
export interface PointerSnapshot {
  readonly pointerId: number;
  readonly pointerType: PointerType;
  readonly phase: PointerPhase;
  readonly x: number;
  readonly y: number;
  /** 最近事件的 button（非 down/up 为 -1）。 */
  readonly button: number;
  /** 该指针当前按下的按钮位掩码；up / cancel 后为 0。 */
  readonly buttons: number;
  readonly pressure: number;
  /** 指针是否处于按下 / 活跃状态（down 后为 true，up / cancel 后为 false）。 */
  readonly down: boolean;
  readonly timestampMs: number;
}

const MAX_BUTTON_INDEX = 30;
const MAX_BUTTONS_MASK = 0x7fffffff;

function invalidArgument(
  message: string,
  details?: Readonly<Record<string, unknown>>,
  hint = '传入符合 ADR-0023 规范的事件（kind: pointer / key / wheel）；非法事件不会修改 InputState',
): EngineError {
  return new EngineError('INVALID_ARGUMENT', message, {
    ...(details === undefined ? {} : { details }),
    hint,
  });
}

function requireFinite(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw invalidArgument(
      `${field} must be a finite number`,
      { field, value },
      `检查事件字段 ${field} 是否为有限数字`,
    );
  }
  return value;
}

function validatePointerEvent(record: Readonly<Record<string, unknown>>): PointerInputEvent {
  const pointerId = record.pointerId;
  if (typeof pointerId !== 'number' || !Number.isSafeInteger(pointerId) || pointerId < 0) {
    throw invalidArgument('pointer.pointerId must be a non-negative safe integer', { pointerId });
  }

  const pointerType = record.pointerType;
  if (
    pointerType !== 'mouse' &&
    pointerType !== 'touch' &&
    pointerType !== 'pen' &&
    pointerType !== 'unknown'
  ) {
    throw invalidArgument('pointer.pointerType must be mouse | touch | pen | unknown', {
      pointerType,
    });
  }

  const phase = record.phase;
  if (phase !== 'down' && phase !== 'move' && phase !== 'up' && phase !== 'cancel') {
    throw invalidArgument('pointer.phase must be down | move | up | cancel', { phase });
  }

  const x = requireFinite(record.x, 'pointer.x');
  const y = requireFinite(record.y, 'pointer.y');

  const button = record.button;
  if (phase === 'down' || phase === 'up') {
    if (
      typeof button !== 'number' ||
      !Number.isSafeInteger(button) ||
      button < 0 ||
      button > MAX_BUTTON_INDEX
    ) {
      throw invalidArgument('pointer.button must be an integer in 0..30 for down/up events', {
        button,
        phase,
      });
    }
  } else if (button !== -1) {
    throw invalidArgument('pointer.button must be -1 for move/cancel events', { button, phase });
  }

  const buttons = record.buttons;
  if (
    typeof buttons !== 'number' ||
    !Number.isSafeInteger(buttons) ||
    buttons < 0 ||
    buttons > MAX_BUTTONS_MASK
  ) {
    throw invalidArgument('pointer.buttons must be a non-negative 31-bit integer bitmask', {
      buttons,
    });
  }

  const pressure = record.pressure;
  if (
    typeof pressure !== 'number' ||
    !Number.isFinite(pressure) ||
    pressure < 0 ||
    pressure > 1
  ) {
    throw invalidArgument('pointer.pressure must be a finite number in 0..1', { pressure });
  }

  const timestampMs = requireFinite(record.timestampMs, 'pointer.timestampMs');

  return {
    kind: 'pointer',
    pointerId,
    pointerType,
    phase,
    x,
    y,
    button,
    buttons,
    pressure,
    timestampMs,
  };
}

function validateKeyEvent(record: Readonly<Record<string, unknown>>): KeyInputEvent {
  const phase = record.phase;
  if (phase !== 'down' && phase !== 'up') {
    throw invalidArgument('key.phase must be down | up', { phase });
  }

  const code = record.code;
  if (typeof code !== 'string' || code.length === 0) {
    throw invalidArgument('key.code must be a non-empty string', { code });
  }

  const key = record.key;
  if (typeof key !== 'string') {
    throw invalidArgument('key.key must be a string', { key });
  }

  const repeat = record.repeat;
  if (typeof repeat !== 'boolean') {
    throw invalidArgument('key.repeat must be a boolean', { repeat });
  }

  const timestampMs = requireFinite(record.timestampMs, 'key.timestampMs');

  return { kind: 'key', phase, code, key, repeat, timestampMs };
}

function validateWheelEvent(record: Readonly<Record<string, unknown>>): WheelInputEvent {
  const deltaX = requireFinite(record.deltaX, 'wheel.deltaX');
  const deltaY = requireFinite(record.deltaY, 'wheel.deltaY');
  const x = requireFinite(record.x, 'wheel.x');
  const y = requireFinite(record.y, 'wheel.y');
  const timestampMs = requireFinite(record.timestampMs, 'wheel.timestampMs');
  return { kind: 'wheel', deltaX, deltaY, x, y, timestampMs };
}

function isButtonIndex(button: number): boolean {
  return Number.isInteger(button) && button >= 0 && button <= MAX_BUTTON_INDEX;
}

function bitMask(button: number): number {
  return 1 << button;
}

/**
 * 帧内输入状态。
 *
 * 键盘：`getPressedKeys()` 返回当前仍按下的键，按字典序排序（确定性快照）。
 * 指针：按 `pointerId` 保留最近快照（`getPointer` 默认 `pointerId = 0`）；
 *       `getPointers()` 只返回当前 `down === true` 的活跃指针（按 `pointerId` 升序）。
 *       按钮聚合掩码由所有活跃指针的 `buttons` 按位或得到；`wasPointerPressed` /
 *       `wasPointerReleased` 比较状态变化前后的聚合掩码。
 * 滚轮：`getWheelDelta()` 为本帧累计，`endFrame()` 清零。
 * 事件：`getEvents()` 返回本帧事件数组副本（元素为传入事件引用），`endFrame()` 清空。
 */
export class InputState {
  private readonly downKeys = new Set<string>();
  private readonly pressedKeys = new Set<string>();
  private readonly releasedKeys = new Set<string>();

  private readonly pointers = new Map<number, PointerSnapshot>();
  private readonly pressedButtons = new Set<number>();
  private readonly releasedButtons = new Set<number>();

  private lastPointerPosition = { x: 0, y: 0 };
  private wheelDeltaX = 0;
  private wheelDeltaY = 0;
  private events: InputEvent[] = [];
  private suspendedValue = false;

  /** 是否处于挂起态（挂起期间所有输入被忽略）。 */
  get suspended(): boolean {
    return this.suspendedValue;
  }

  /**
   * 幂等设置挂起态。进入挂起时清空全部输入状态（按键 / 指针 / 边沿 / 滚轮 / 事件缓冲），
   * 避免恢复后出现陈旧边沿。非法参数抛 `INVALID_ARGUMENT`。
   */
  setSuspended(suspended: boolean): void {
    if (typeof suspended !== 'boolean') {
      throw invalidArgument(
        'suspended must be a boolean',
        { suspended },
        '传入 true 挂起输入、false 恢复输入',
      );
    }
    if (this.suspendedValue === suspended) return;
    this.suspendedValue = suspended;
    if (suspended) this.reset();
  }

  /** 挂起输入（等价于 `setSuspended(true)`，幂等）。 */
  suspend(): void {
    this.setSuspended(true);
  }

  /** 恢复输入（等价于 `setSuspended(false)`，幂等）。 */
  resume(): void {
    this.setSuspended(false);
  }

  handleInput(event: InputEvent): void {
    if (this.suspendedValue) return;
    const raw: unknown = event;
    if (typeof raw !== 'object' || raw === null) {
      throw invalidArgument('input event must be an object', { value: raw });
    }
    const record = raw as Record<string, unknown>;
    const kind = record.kind;

    if (kind === 'pointer') {
      this.applyPointerEvent(validatePointerEvent(record));
    } else if (kind === 'key') {
      this.applyKeyEvent(validateKeyEvent(record));
    } else if (kind === 'wheel') {
      this.applyWheelEvent(validateWheelEvent(record));
    } else {
      throw invalidArgument(
        `unknown input event kind: ${String(kind)}`,
        { kind },
        'kind 必须是 pointer / key / wheel',
      );
    }

    this.events.push(event);
  }

  /** 每帧结束时调用：清除本帧 pressed / released / wheel 增量与事件缓冲，保留持续状态。 */
  endFrame(): void {
    this.pressedKeys.clear();
    this.releasedKeys.clear();
    this.pressedButtons.clear();
    this.releasedButtons.clear();
    this.wheelDeltaX = 0;
    this.wheelDeltaY = 0;
    this.events = [];
  }

  isKeyDown(code: string): boolean {
    return this.downKeys.has(code);
  }

  wasKeyPressed(code: string): boolean {
    return this.pressedKeys.has(code);
  }

  wasKeyReleased(code: string): boolean {
    return this.releasedKeys.has(code);
  }

  /** 当前按下的键，字典序升序的只读快照。 */
  getPressedKeys(): readonly string[] {
    return [...this.downKeys].sort();
  }

  /** 汇总所有活跃指针的按钮位掩码判断按钮是否按下；缺省 button = 0。 */
  isPointerDown(button = 0): boolean {
    if (!isButtonIndex(button)) return false;
    return (this.aggregateButtons() & bitMask(button)) !== 0;
  }

  wasPointerPressed(button = 0): boolean {
    return isButtonIndex(button) && this.pressedButtons.has(button);
  }

  wasPointerReleased(button = 0): boolean {
    return isButtonIndex(button) && this.releasedButtons.has(button);
  }

  /** 最近一次任意指针 / 触摸事件坐标；无事件时 (0, 0)。 */
  pointerPosition(): { x: number; y: number } {
    return { x: this.lastPointerPosition.x, y: this.lastPointerPosition.y };
  }

  /** 最近快照（无论是否仍按下）；缺省 pointerId = 0。未见过的 id 返回 null。 */
  getPointer(pointerId = 0): PointerSnapshot | null {
    if (!Number.isSafeInteger(pointerId) || pointerId < 0) return null;
    const snapshot = this.pointers.get(pointerId);
    return snapshot === undefined ? null : { ...snapshot };
  }

  /** 当前仍按下的活跃指针快照，按 pointerId 升序。 */
  getPointers(): readonly PointerSnapshot[] {
    return [...this.pointers.values()]
      .filter((pointer) => pointer.down)
      .sort((a, b) => a.pointerId - b.pointerId)
      .map((pointer) => ({ ...pointer }));
  }

  /** 本帧累计滚轮增量；endFrame 清零。 */
  getWheelDelta(): { x: number; y: number } {
    return { x: this.wheelDeltaX, y: this.wheelDeltaY };
  }

  /** 本帧事件缓冲的只读数组副本；endFrame 清空。 */
  getEvents(): readonly InputEvent[] {
    return [...this.events];
  }

  /** 清空全部状态（按键、指针、边沿、滚轮、事件缓冲与指针位置）。 */
  reset(): void {
    this.downKeys.clear();
    this.pressedKeys.clear();
    this.releasedKeys.clear();
    this.pointers.clear();
    this.pressedButtons.clear();
    this.releasedButtons.clear();
    this.lastPointerPosition = { x: 0, y: 0 };
    this.wheelDeltaX = 0;
    this.wheelDeltaY = 0;
    this.events = [];
  }

  private applyKeyEvent(event: KeyInputEvent): void {
    if (event.phase === 'down') {
      const wasDown = this.downKeys.has(event.code);
      if (!wasDown) {
        this.downKeys.add(event.code);
        if (!event.repeat) this.pressedKeys.add(event.code);
      }
      return;
    }

    // up：只有此前确实按下才产生 released 边沿，避免幽灵释放。
    if (this.downKeys.has(event.code)) {
      this.downKeys.delete(event.code);
      this.releasedKeys.add(event.code);
    }
  }

  private applyPointerEvent(event: PointerInputEvent): void {
    const oldMask = this.aggregateButtons();
    const previous = this.pointers.get(event.pointerId);

    let down: boolean;
    let buttons: number;

    switch (event.phase) {
      case 'down': {
        down = true;
        // pointerdown 保证对应按钮位存在（即使事件 buttons 缺失）。
        buttons = event.buttons | bitMask(event.button);
        break;
      }
      case 'move': {
        down = previous?.down ?? false;
        buttons = event.buttons;
        break;
      }
      case 'up': {
        // 释放该指针：其按住状态结束，所有按钮位归零。
        down = false;
        buttons = 0;
        break;
      }
      case 'cancel': {
        down = false;
        buttons = 0;
        break;
      }
    }

    const snapshot: PointerSnapshot = {
      pointerId: event.pointerId,
      pointerType: event.pointerType,
      phase: event.phase,
      x: event.x,
      y: event.y,
      button: event.button,
      buttons,
      pressure: event.pressure,
      down,
      timestampMs: event.timestampMs,
    };

    this.pointers.set(event.pointerId, snapshot);
    this.lastPointerPosition = { x: event.x, y: event.y };

    const newMask = this.aggregateButtons();
    this.updateButtonEdges(oldMask, newMask);
  }

  private applyWheelEvent(event: WheelInputEvent): void {
    this.wheelDeltaX += event.deltaX;
    this.wheelDeltaY += event.deltaY;
  }

  private aggregateButtons(): number {
    let mask = 0;
    for (const pointer of this.pointers.values()) {
      if (pointer.down) mask |= pointer.buttons;
    }
    return mask;
  }

  private updateButtonEdges(oldMask: number, newMask: number): void {
    for (let button = 0; button <= MAX_BUTTON_INDEX; button += 1) {
      const bit = bitMask(button);
      const wasDown = (oldMask & bit) !== 0;
      const isDown = (newMask & bit) !== 0;
      if (isDown && !wasDown) this.pressedButtons.add(button);
      if (!isDown && wasDown) this.releasedButtons.add(button);
    }
  }
}

/**
 * 订阅平台输入并逐事件转发给 `InputState.handleInput`。
 * 返回平台 `onInput` 的 `Unsubscribe`；重复绑定合法（各自独立取消）。
 */
export function bindPlatformInput(input: InputPlatform, state: InputState): Unsubscribe {
  return input.onInput((event) => state.handleInput(event));
}
