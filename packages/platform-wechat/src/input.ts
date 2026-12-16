/**
 * WeChat 输入实现（InputPlatform，ADR-0023 规范事件）。
 *
 * 映射镜像核实的 `onTouchStart / onTouchMove / onTouchEnd / onTouchCancel`
 * （及对应 `offTouch*`）为 DOM-free 的 `PointerInputEvent` 流：
 * - 每个 `changedTouches` 触点产生一个事件（多指按顺序投递）；
 * - `identifier` → `pointerId`，`pointerType` 固定 `'touch'`；
 * - 阶段：start=down、move=move、end=up、cancel=cancel；
 * - `button`：down/up 为 0，move/cancel 为 -1；`buttons`：down/move 为 1，up/cancel 为 0；
 * - `pressure` 取 `force`（缺失 / 非法为 0）；
 * - `timestampMs` 取事件 `timeStamp`（缺失 / 非有限为 0，与 ADR-0023 / Browser 一致）；
 * - 坐标：有已缓存上屏 Canvas 且可取得屏幕逻辑尺寸时按
 *   `x = clientX * canvas.width / screen.width`、`y = clientY * canvas.height / screen.height`
 *   换算到 Canvas 后备坐标（先 `clientX/Y`，缺失回退 `pageX/Y`）；无法换算时保留 client 坐标；
 * - 微信触摸事件不提供键盘 / 滚轮能力，`keyboard` / `wheel` 如实为 false；
 * - 订阅惰性注册（单组包装监听），最后一个取消时若 `offTouch*` 齐全则注销，
 *   否则保留监听但停止投递；监听器异常直接传播；`dispose()` 幂等清理。
 */

import { EngineError, type Unsubscribe } from '@ventogame/core';

import type {
  CanvasLike,
  InputCapabilities,
  InputEvent,
  InputPlatform,
  PointerInputEvent,
  PointerPhase,
  ScreenInfo,
} from '@ventogame/platform';

import { unwrapWeChatCanvas } from './graphics';
import {
  capabilityUnavailable,
  clamp,
  invalidArgument,
  isRecord,
  readFiniteNumber,
  readPositiveNumber,
  wrapRuntimeError,
} from './internal';

import type { WeChatRuntime, WeChatTouchEventLike } from './runtime';

interface TouchSubscription {
  readonly listener: (event: InputEvent) => void;
}

function hasTouchEventSources(runtime: WeChatRuntime): boolean {
  return (
    typeof runtime.onTouchStart === 'function' &&
    typeof runtime.onTouchMove === 'function' &&
    typeof runtime.onTouchEnd === 'function' &&
    typeof runtime.onTouchCancel === 'function'
  );
}

export class WeChatInputPlatform implements InputPlatform {
  readonly capabilities: InputCapabilities;

  private readonly subscriptions = new Set<TouchSubscription>();
  private attached = false;
  private disposedFlag = false;

  private readonly handleDown = (event: WeChatTouchEventLike): void => {
    this.dispatchTouch('down', event);
  };
  private readonly handleMove = (event: WeChatTouchEventLike): void => {
    this.dispatchTouch('move', event);
  };
  private readonly handleUp = (event: WeChatTouchEventLike): void => {
    this.dispatchTouch('up', event);
  };
  private readonly handleCancel = (event: WeChatTouchEventLike): void => {
    this.dispatchTouch('cancel', event);
  };

  constructor(
    private readonly runtime: WeChatRuntime,
    private readonly peekScreenCanvas: () => CanvasLike | null,
    private readonly getScreenInfo: () => ScreenInfo,
  ) {
    const touch = hasTouchEventSources(runtime);
    this.capabilities = Object.freeze({
      pointer: touch,
      touch,
      keyboard: false,
      wheel: false,
      multiTouch: touch,
    });
  }

  get disposed(): boolean {
    return this.disposedFlag;
  }

  onInput(listener: (event: InputEvent) => void): Unsubscribe {
    if (this.disposedFlag) {
      throw new EngineError('INVALID_STATE', 'wechat input platform is disposed cannot onInput', {
        hint: '平台 dispose 后不可复用；创建新的 WeChatPlatform 实例',
      });
    }
    if (typeof listener !== 'function') {
      throw invalidArgument('input listener must be a function', {
        path: 'listener',
        received: typeof listener,
      });
    }
    if (!this.capabilities.pointer) {
      throw capabilityUnavailable(
        'input',
        'wechat runtime does not provide touch event sources',
        '注入提供 onTouchStart / onTouchMove / onTouchEnd / onTouchCancel 的 WeChatRuntime',
      );
    }

    const subscription: TouchSubscription = { listener };
    this.subscriptions.add(subscription);
    if (this.subscriptions.size === 1 && !this.attached) {
      this.attach();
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
    if (!this.attached) return;
    const rt = this.runtime;
    const steps: Array<{ readonly name: string; readonly fn: unknown; readonly handler: unknown }> = [
      { name: 'offTouchStart', fn: rt.offTouchStart, handler: this.handleDown },
      { name: 'offTouchMove', fn: rt.offTouchMove, handler: this.handleMove },
      { name: 'offTouchEnd', fn: rt.offTouchEnd, handler: this.handleUp },
      { name: 'offTouchCancel', fn: rt.offTouchCancel, handler: this.handleCancel },
    ];
    let firstError: EngineError | null = null;
    for (const step of steps) {
      if (typeof step.fn !== 'function') continue;
      try {
        (step.fn as (listener: WeChatTouchEventLike) => void).call(rt, step.handler as never);
      } catch (err) {
        firstError ??= wrapRuntimeError(step.name, err);
      }
    }
    this.attached = false;
    if (firstError !== null) throw firstError;
  }

  private attach(): void {
    const rt = this.runtime;
    const steps: Array<{
      readonly name: string;
      readonly register: () => void;
      readonly unregister: () => void;
    }> = [
      {
        name: 'onTouchStart',
        register: () => {
          rt.onTouchStart!.call(rt, this.handleDown);
        },
        unregister: () => {
          rt.offTouchStart?.call(rt, this.handleDown);
        },
      },
      {
        name: 'onTouchMove',
        register: () => {
          rt.onTouchMove!.call(rt, this.handleMove);
        },
        unregister: () => {
          rt.offTouchMove?.call(rt, this.handleMove);
        },
      },
      {
        name: 'onTouchEnd',
        register: () => {
          rt.onTouchEnd!.call(rt, this.handleUp);
        },
        unregister: () => {
          rt.offTouchEnd?.call(rt, this.handleUp);
        },
      },
      {
        name: 'onTouchCancel',
        register: () => {
          rt.onTouchCancel!.call(rt, this.handleCancel);
        },
        unregister: () => {
          rt.offTouchCancel?.call(rt, this.handleCancel);
        },
      },
    ];
    let registered = 0;
    try {
      for (const step of steps) {
        step.register();
        registered += 1;
      }
      this.attached = true;
    } catch (err) {
      for (let i = 0; i < registered; i += 1) {
        const step = steps[i];
        if (step === undefined) continue;
        try {
          step.unregister();
        } catch {
          // 回滚已注册监听时不再覆盖原始注册错误。
        }
      }
      throw wrapRuntimeError(steps[registered]?.name ?? 'onTouchStart', err);
    }
  }

  private detachIfUnused(): void {
    if (!this.attached || this.subscriptions.size > 0) return;
    const rt = this.runtime;
    if (
      typeof rt.offTouchStart !== 'function' ||
      typeof rt.offTouchMove !== 'function' ||
      typeof rt.offTouchEnd !== 'function' ||
      typeof rt.offTouchCancel !== 'function'
    ) {
      // runtime 未提供完整 off 接口：保留包装监听但停止投递（subscriptions 已为空）。
      return;
    }
    let firstError: EngineError | null = null;
    try {
      rt.offTouchStart.call(rt, this.handleDown);
    } catch (err) {
      firstError ??= wrapRuntimeError('offTouchStart', err);
    }
    try {
      rt.offTouchMove.call(rt, this.handleMove);
    } catch (err) {
      firstError ??= wrapRuntimeError('offTouchMove', err);
    }
    try {
      rt.offTouchEnd.call(rt, this.handleUp);
    } catch (err) {
      firstError ??= wrapRuntimeError('offTouchEnd', err);
    }
    try {
      rt.offTouchCancel.call(rt, this.handleCancel);
    } catch (err) {
      firstError ??= wrapRuntimeError('offTouchCancel', err);
    }
    this.attached = false;
    if (firstError !== null) throw firstError;
  }

  private dispatchTouch(phase: PointerPhase, rawEvent: WeChatTouchEventLike): void {
    if (this.disposedFlag || this.subscriptions.size === 0) return;
    const record = isRecord(rawEvent) ? rawEvent : {};
    const timeStamp = readFiniteNumber(record.timeStamp) ?? 0;
    let list: readonly unknown[];
    if (Array.isArray(record.changedTouches)) {
      list = record.changedTouches;
    } else if (Array.isArray(record.touches)) {
      list = record.touches;
    } else {
      list = [];
    }

    for (const item of list) {
      const touch: Record<string, unknown> = isRecord(item) ? item : {};
      const { x, y } = this.mapPoint(touch);
      const rawId = readFiniteNumber(touch.identifier);
      const pointerId =
        rawId !== null && Number.isSafeInteger(rawId) && rawId >= 0 ? rawId : 0;
      const rawForce = readFiniteNumber(touch.force);
      const pressure = rawForce === null ? 0 : clamp(rawForce, 0, 1);
      const event: PointerInputEvent = {
        kind: 'pointer',
        pointerId,
        pointerType: 'touch',
        phase,
        x,
        y,
        button: phase === 'down' || phase === 'up' ? 0 : -1,
        buttons: phase === 'down' || phase === 'move' ? 1 : 0,
        pressure,
        timestampMs: timeStamp,
      };
      this.dispatch(event);
    }
  }

  private mapPoint(touch: Record<string, unknown>): { x: number; y: number } {
    const rawX = readFiniteNumber(touch.clientX) ?? readFiniteNumber(touch.pageX) ?? 0;
    const rawY = readFiniteNumber(touch.clientY) ?? readFiniteNumber(touch.pageY) ?? 0;
    const canvas = this.peekScreenCanvas();
    if (canvas === null) return { x: rawX, y: rawY };
    const rawCanvas = unwrapWeChatCanvas(canvas);
    if (!isRecord(rawCanvas)) return { x: rawX, y: rawY };
    const canvasWidth = readPositiveNumber(rawCanvas.width);
    const canvasHeight = readPositiveNumber(rawCanvas.height);
    if (canvasWidth === null || canvasHeight === null) return { x: rawX, y: rawY };

    let screen: ScreenInfo;
    try {
      screen = this.getScreenInfo();
    } catch (err) {
      if (err instanceof EngineError && err.code === 'CAPABILITY_UNAVAILABLE') {
        return { x: rawX, y: rawY };
      }
      throw err;
    }
    if (screen.width <= 0 || screen.height <= 0) return { x: rawX, y: rawY };
    const x = (rawX * canvasWidth) / screen.width;
    const y = (rawY * canvasHeight) / screen.height;
    return {
      x: Number.isFinite(x) ? x : rawX,
      y: Number.isFinite(y) ? y : rawY,
    };
  }

  private dispatch(event: InputEvent): void {
    for (const entry of [...this.subscriptions]) entry.listener(event);
  }
}
