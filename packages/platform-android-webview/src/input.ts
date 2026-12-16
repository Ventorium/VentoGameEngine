/**
 * Android WebView 输入实现（InputPlatform，ADR-0023 规范事件）。
 *
 * 事件源只来自注入的页面事件目标（`page.inputTarget` 或 `page` 自身的
 * addEventListener / removeEventListener；真实容器映射页面级指针 / 键盘 / 滚轮事件）：
 * - 订阅 `pointerdown` / `pointermove` / `pointerup` / `pointercancel`、
 *   `keydown` / `keyup`、`wheel`，归一化为 DOM-free 的规范 `InputEvent`；
 * - 指针坐标优先按画布布局矩形换算到画布后备像素，其次按屏幕逻辑尺寸与画布尺寸
 *   比例换算（含 DPR 缩放），不可换算时保留 client 坐标；不强制创建上屏 Canvas；
 * - 触摸 / 多点触控能力按 `page.maxTouchPoints` / `page.supportsTouch` 如实推导，
 *   多指由 pointer 事件流的 pointerId 承载；
 * - 惰性注册监听：首个订阅注册，最后一个取消时注销；监听器异常直接传播；
 * - 能力为 `false` 时 `onInput` 抛 `CAPABILITY_UNAVAILABLE`，`dispose()` 幂等。
 */

import { EngineError, type Unsubscribe } from '@ventogame/core';

import type {
  InputCapabilities,
  InputEvent,
  InputPlatform,
  KeyInputEvent,
  KeyPhase,
  PointerInputEvent,
  PointerPhase,
  PointerType,
  ScreenInfo,
  WheelInputEvent,
} from '@ventogame/platform';

import {
  capabilityUnavailable,
  clamp,
  invalidArgument,
  isRecord,
  nonEmptyString,
  readFiniteNumber,
  readPositiveNumber,
  wrapRuntimeError,
} from './internal';

import type {
  AndroidWebViewCanvasLike,
  AndroidWebViewEventTargetLike,
  AndroidWebViewPageLike,
  AndroidWebViewRuntime,
} from './runtime';

interface InputSubscription {
  readonly listener: (event: InputEvent) => void;
}

interface InputStep {
  readonly type: string;
  readonly listener: (event: unknown) => void;
}

interface CanvasRect {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

function isEventTargetLike(value: unknown): value is AndroidWebViewEventTargetLike {
  return (
    isRecord(value) &&
    typeof value.addEventListener === 'function' &&
    typeof value.removeEventListener === 'function'
  );
}

function resolveInputTarget(page: AndroidWebViewPageLike | null): AndroidWebViewEventTargetLike | null {
  if (page === null) return null;
  if (page.inputTarget !== undefined) {
    if (page.inputTarget === null) return null;
    return isEventTargetLike(page.inputTarget) ? page.inputTarget : null;
  }
  const add = page.addEventListener;
  const remove = page.removeEventListener;
  if (typeof add === 'function' && typeof remove === 'function') {
    return {
      addEventListener: (type, listener) => add.call(page, type, listener),
      removeEventListener: (type, listener) => remove.call(page, type, listener),
    };
  }
  return null;
}

function readCanvasRect(canvas: unknown): CanvasRect | null {
  if (!isRecord(canvas)) return null;
  const getRect = canvas.getBoundingClientRect;
  if (typeof getRect !== 'function') return null;
  let rect: unknown;
  try {
    rect = (getRect as () => unknown).call(canvas);
  } catch {
    return null;
  }
  if (!isRecord(rect)) return null;
  const left = readFiniteNumber(rect.left);
  const top = readFiniteNumber(rect.top);
  const width = readFiniteNumber(rect.width);
  const height = readFiniteNumber(rect.height);
  if (left === null || top === null || width === null || height === null) return null;
  if (width <= 0 || height <= 0) return null;
  return { left, top, width, height };
}

function readScreenInfoSafe(getScreenInfo: () => ScreenInfo): ScreenInfo | null {
  try {
    return getScreenInfo();
  } catch (err) {
    if (err instanceof EngineError && err.code === 'CAPABILITY_UNAVAILABLE') return null;
    throw err;
  }
}

/**
 * 将 client 坐标换算到画布后备像素：
 * 1. 画布提供合法布局矩形时：`(client - rect.origin) * backing / rect.size`；
 * 2. 否则在画布后备尺寸与屏幕逻辑尺寸均为正时：`client * backing / screen`；
 * 3. 都不可用时保留 client 坐标；非有限值归一化为 0。
 */
function toCanvasPoint(
  record: Record<string, unknown>,
  canvas: AndroidWebViewCanvasLike | null,
  getScreenInfo: () => ScreenInfo,
): { x: number; y: number } {
  const rawX = readFiniteNumber(record.clientX) ?? readFiniteNumber(record.pageX);
  const rawY = readFiniteNumber(record.clientY) ?? readFiniteNumber(record.pageY);
  let x = rawX ?? 0;
  let y = rawY ?? 0;

  if (rawX !== null && rawY !== null && canvas !== null) {
    const backingWidth = readPositiveNumber(canvas.width);
    const backingHeight = readPositiveNumber(canvas.height);
    if (backingWidth !== null && backingHeight !== null) {
      let mapped = false;
      const rect = readCanvasRect(canvas);
      if (rect !== null) {
        const tx = ((rawX - rect.left) * backingWidth) / rect.width;
        const ty = ((rawY - rect.top) * backingHeight) / rect.height;
        if (Number.isFinite(tx) && Number.isFinite(ty)) {
          x = tx;
          y = ty;
          mapped = true;
        }
      }
      if (!mapped) {
        const screen = readScreenInfoSafe(getScreenInfo);
        if (screen !== null && screen.width > 0 && screen.height > 0) {
          const tx = (rawX * backingWidth) / screen.width;
          const ty = (rawY * backingHeight) / screen.height;
          if (Number.isFinite(tx) && Number.isFinite(ty)) {
            x = tx;
            y = ty;
          }
        }
      }
    }
  }

  return {
    x: Number.isFinite(x) ? x : 0,
    y: Number.isFinite(y) ? y : 0,
  };
}

function normalizePointerType(value: unknown): PointerType {
  return value === 'mouse' || value === 'touch' || value === 'pen' ? value : 'unknown';
}

function readEventTimestamp(record: Record<string, unknown>): number {
  const primary = readFiniteNumber(record.timeStamp);
  if (primary !== null) return primary;
  const secondary = readFiniteNumber(record.timeStampMs);
  if (secondary !== null) return secondary;
  return 0;
}

function normalizePointerInput(
  phase: PointerPhase,
  rawEvent: unknown,
  canvas: AndroidWebViewCanvasLike | null,
  getScreenInfo: () => ScreenInfo,
): PointerInputEvent {
  const record = isRecord(rawEvent) ? rawEvent : {};
  const rawPointerId = readFiniteNumber(record.pointerId);
  const pointerId =
    rawPointerId !== null && Number.isSafeInteger(rawPointerId) && rawPointerId >= 0 ? rawPointerId : 0;
  const pointerType = normalizePointerType(record.pointerType);
  const { x, y } = toCanvasPoint(record, canvas, getScreenInfo);

  let button = -1;
  if (phase === 'down' || phase === 'up') {
    const rawButton = readFiniteNumber(record.button);
    button =
      rawButton !== null && Number.isSafeInteger(rawButton) && rawButton >= 0 && rawButton <= 30
        ? rawButton
        : 0;
  }

  let buttons = 0;
  const rawButtons = readFiniteNumber(record.buttons);
  if (
    rawButtons !== null &&
    Number.isSafeInteger(rawButtons) &&
    rawButtons >= 0 &&
    rawButtons <= 0x7fffffff
  ) {
    buttons = rawButtons;
  }
  if (phase === 'down' && pointerType === 'touch' && (buttons & 1) === 0) {
    buttons |= 1;
  }

  let pressure = 0;
  const rawPressure = readFiniteNumber(record.pressure);
  if (rawPressure !== null) pressure = clamp(rawPressure, 0, 1);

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
    timestampMs: readEventTimestamp(record),
  };
}

function normalizeKeyInput(phase: KeyPhase, rawEvent: unknown): KeyInputEvent | null {
  const record = isRecord(rawEvent) ? rawEvent : {};
  const code = nonEmptyString(record.code) ?? nonEmptyString(record.key);
  if (code === null) return null;
  return {
    kind: 'key',
    phase,
    code,
    key: typeof record.key === 'string' ? record.key : '',
    repeat: typeof record.repeat === 'boolean' ? record.repeat : false,
    timestampMs: readEventTimestamp(record),
  };
}

function normalizeWheelInput(
  rawEvent: unknown,
  canvas: AndroidWebViewCanvasLike | null,
  getScreenInfo: () => ScreenInfo,
): WheelInputEvent {
  const record = isRecord(rawEvent) ? rawEvent : {};
  const { x, y } = toCanvasPoint(record, canvas, getScreenInfo);
  return {
    kind: 'wheel',
    deltaX: readFiniteNumber(record.deltaX) ?? 0,
    deltaY: readFiniteNumber(record.deltaY) ?? 0,
    x,
    y,
    timestampMs: readEventTimestamp(record),
  };
}

export class AndroidWebViewInputPlatform implements InputPlatform {
  readonly capabilities: InputCapabilities;

  private readonly target: AndroidWebViewEventTargetLike | null;
  private readonly subscriptions = new Set<InputSubscription>();
  private readonly steps: readonly InputStep[];
  private attachedFlag = false;
  private disposedFlag = false;

  private readonly handlePointerDown = (event: unknown): void => {
    this.dispatchPointer('down', event);
  };
  private readonly handlePointerMove = (event: unknown): void => {
    this.dispatchPointer('move', event);
  };
  private readonly handlePointerUp = (event: unknown): void => {
    this.dispatchPointer('up', event);
  };
  private readonly handlePointerCancel = (event: unknown): void => {
    this.dispatchPointer('cancel', event);
  };
  private readonly handleKeyDown = (event: unknown): void => {
    this.dispatchKey('down', event);
  };
  private readonly handleKeyUp = (event: unknown): void => {
    this.dispatchKey('up', event);
  };
  private readonly handleWheel = (event: unknown): void => {
    this.dispatchWheel(event);
  };

  constructor(
    runtime: AndroidWebViewRuntime,
    private readonly peekScreenCanvas: () => AndroidWebViewCanvasLike | null,
    private readonly getScreenInfo: () => ScreenInfo,
  ) {
    const page = runtime.page ?? null;
    this.target = resolveInputTarget(page);
    const maxTouchPoints = page?.maxTouchPoints;
    const touch =
      this.target !== null &&
      page !== null &&
      (page.supportsTouch === true ||
        (typeof maxTouchPoints === 'number' && Number.isFinite(maxTouchPoints) && maxTouchPoints > 0));
    this.capabilities = Object.freeze({
      pointer: this.target !== null,
      touch,
      keyboard: this.target !== null,
      wheel: this.target !== null,
      multiTouch: touch,
    });
    this.steps = [
      { type: 'pointerdown', listener: this.handlePointerDown },
      { type: 'pointermove', listener: this.handlePointerMove },
      { type: 'pointerup', listener: this.handlePointerUp },
      { type: 'pointercancel', listener: this.handlePointerCancel },
      { type: 'keydown', listener: this.handleKeyDown },
      { type: 'keyup', listener: this.handleKeyUp },
      { type: 'wheel', listener: this.handleWheel },
    ];
  }

  get disposed(): boolean {
    return this.disposedFlag;
  }

  onInput(listener: (event: InputEvent) => void): Unsubscribe {
    if (this.disposedFlag) {
      throw new EngineError('INVALID_STATE', 'android webview input platform is disposed cannot onInput', {
        hint: '平台 dispose 后不可复用；创建新的 AndroidWebViewPlatform 实例',
      });
    }
    if (typeof listener !== 'function') {
      throw invalidArgument('input listener must be a function', {
        path: 'listener',
        received: typeof listener,
      });
    }
    if (this.target === null) {
      throw capabilityUnavailable(
        'input',
        'android webview page does not provide an input event source',
        '注入提供 page.inputTarget 或 page.addEventListener / removeEventListener 的 AndroidWebViewRuntime',
      );
    }

    const subscription: InputSubscription = { listener };
    this.subscriptions.add(subscription);
    if (this.subscriptions.size === 1 && !this.attachedFlag) {
      try {
        this.attach();
      } catch (err) {
        this.subscriptions.delete(subscription);
        throw err;
      }
    }

    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.subscriptions.delete(subscription);
      if (this.subscriptions.size === 0) this.detachIfUnused();
    };
  }

  dispose(): void {
    if (this.disposedFlag) return;
    this.disposedFlag = true;
    this.subscriptions.clear();
    if (!this.attachedFlag) return;
    this.detach();
  }

  private attach(): void {
    const target = this.target;
    if (target === null) return;
    const registered: InputStep[] = [];
    let currentType = 'pointerdown';
    try {
      for (const step of this.steps) {
        currentType = step.type;
        target.addEventListener(step.type, step.listener);
        registered.push(step);
      }
      this.attachedFlag = true;
    } catch (err) {
      for (const step of registered) {
        try {
          target.removeEventListener(step.type, step.listener);
        } catch {
          // 回滚已注册监听时不再覆盖原始注册错误。
        }
      }
      throw wrapRuntimeError('addEventListener', err, { type: currentType });
    }
  }

  private detachIfUnused(): void {
    if (!this.attachedFlag || this.subscriptions.size > 0) return;
    this.detach();
  }

  private detach(): void {
    const target = this.target;
    this.attachedFlag = false;
    if (target === null) return;
    let firstError: EngineError | null = null;
    for (const step of this.steps) {
      try {
        target.removeEventListener(step.type, step.listener);
      } catch (err) {
        firstError ??= wrapRuntimeError('removeEventListener', err, { type: step.type });
      }
    }
    if (firstError !== null) throw firstError;
  }

  private dispatchPointer(phase: PointerPhase, rawEvent: unknown): void {
    if (this.disposedFlag || this.subscriptions.size === 0) return;
    this.dispatch(normalizePointerInput(phase, rawEvent, this.peekScreenCanvas(), this.getScreenInfo));
  }

  private dispatchKey(phase: KeyPhase, rawEvent: unknown): void {
    if (this.disposedFlag || this.subscriptions.size === 0) return;
    const event = normalizeKeyInput(phase, rawEvent);
    if (event !== null) this.dispatch(event);
  }

  private dispatchWheel(rawEvent: unknown): void {
    if (this.disposedFlag || this.subscriptions.size === 0) return;
    this.dispatch(normalizeWheelInput(rawEvent, this.peekScreenCanvas(), this.getScreenInfo));
  }

  private dispatch(event: InputEvent): void {
    for (const entry of [...this.subscriptions]) entry.listener(event);
  }
}
