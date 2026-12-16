/**
 * WeChat 生命周期实现（LifecyclePlatform + 平台扩展事件）。
 *
 * 镜像核实的事件源：
 * - `onShow` / `offShow`、`onHide` / `offHide`
 * - `onWindowResize` / `offWindowResize`
 * - `onMemoryWarning` / `offMemoryWarning`
 * - `onAudioInterruptionEnd` / `offAudioInterruptionEnd`（Platform 接口外的扩展方法）
 *
 * 行为：
 * - 事件监听惰性注册：首个订阅时注册一个适配器包装监听，最后一个取消时尝试
 *   `off*` 注销；若 runtime 未提供对应 `off*`，则保留包装监听但停止投递（README 记录限制）；
 * - `visible` 初始为 true，onShow / onHide 更新；
 * - 监听器异常直接传播（与 Browser / EventBus 语义一致）；
 * - `dispose()` 幂等，清空订阅并注销已注册监听。
 */

import { EngineError, type Unsubscribe } from '@ventogame/core';

import type { LifecyclePlatform, MemoryWarningLevel, ScreenInfo } from '@ventogame/platform';

import {
  capabilityUnavailable,
  invalidArgument,
  isRecord,
  readFiniteNumber,
  wrapRuntimeError,
} from './internal';

import type {
  WeChatAudioInterruptionEndListener,
  WeChatHideListener,
  WeChatMemoryWarningListener,
  WeChatRuntime,
  WeChatShowListener,
  WeChatWindowResizeListener,
} from './runtime';

/**
 * 将微信 onMemoryWarning 的 Android level 映射为引擎两级告警：
 * 镜像列出的 5（MODERATE）/ 10（LOW）映射为 `moderate`，15（CRITICAL）映射为 `critical`；
 * iOS 不返回 level 时按 `moderate` 处理。
 */
export function mapWeChatMemoryWarningLevel(raw: unknown): MemoryWarningLevel {
  const level = isRecord(raw) ? readFiniteNumber(raw.level) : null;
  return level !== null && level >= 15 ? 'critical' : 'moderate';
}

export class WeChatLifecyclePlatform implements LifecyclePlatform {
  private disposedFlag = false;
  private visibleFlag = true;

  private readonly showHandlers = new Set<() => void>();
  private readonly hideHandlers = new Set<() => void>();
  private readonly resizeHandlers = new Set<(info: ScreenInfo) => void>();
  private readonly memoryHandlers = new Set<(level: MemoryWarningLevel) => void>();
  private readonly audioInterruptionHandlers = new Set<() => void>();

  private showAttached = false;
  private showWrapper: WeChatShowListener | null = null;
  private hideAttached = false;
  private hideWrapper: WeChatHideListener | null = null;
  private resizeAttached = false;
  private resizeWrapper: WeChatWindowResizeListener | null = null;
  private memoryAttached = false;
  private memoryWrapper: WeChatMemoryWarningListener | null = null;
  private audioInterruptionAttached = false;
  private audioInterruptionWrapper: WeChatAudioInterruptionEndListener | null = null;

  constructor(
    private readonly runtime: WeChatRuntime,
    private readonly getScreenInfo: () => ScreenInfo,
  ) {}

  get visible(): boolean {
    return this.visibleFlag;
  }

  get disposed(): boolean {
    return this.disposedFlag;
  }

  onShow(callback: () => void): Unsubscribe {
    this.assertNotDisposed('onShow');
    this.assertCallback(callback, 'onShow');
    const on = this.runtime.onShow;
    if (typeof on !== 'function') {
      throw capabilityUnavailable(
        'lifecycle.onShow',
        'wechat runtime does not provide onShow',
        '注入提供 onShow / offShow 的 WeChatRuntime（真实接入映射 onShow / offShow）',
      );
    }
    if (!this.showAttached) {
      const wrapper: WeChatShowListener = () => {
        this.visibleFlag = true;
        this.emitShow();
      };
      try {
        on.call(this.runtime, wrapper);
      } catch (err) {
        throw wrapRuntimeError('onShow', err);
      }
      this.showWrapper = wrapper;
      this.showAttached = true;
    }
    this.showHandlers.add(callback);
    return this.makeUnsubscribe(() => {
      this.showHandlers.delete(callback);
      this.detachShowIfUnused();
    });
  }

  onHide(callback: () => void): Unsubscribe {
    this.assertNotDisposed('onHide');
    this.assertCallback(callback, 'onHide');
    const on = this.runtime.onHide;
    if (typeof on !== 'function') {
      throw capabilityUnavailable(
        'lifecycle.onHide',
        'wechat runtime does not provide onHide',
        '注入提供 onHide / offHide 的 WeChatRuntime（真实接入映射 onHide / offHide）',
      );
    }
    if (!this.hideAttached) {
      const wrapper: WeChatHideListener = () => {
        this.visibleFlag = false;
        this.emitHide();
      };
      try {
        on.call(this.runtime, wrapper);
      } catch (err) {
        throw wrapRuntimeError('onHide', err);
      }
      this.hideWrapper = wrapper;
      this.hideAttached = true;
    }
    this.hideHandlers.add(callback);
    return this.makeUnsubscribe(() => {
      this.hideHandlers.delete(callback);
      this.detachHideIfUnused();
    });
  }

  onResize(callback: (info: ScreenInfo) => void): Unsubscribe {
    this.assertNotDisposed('onResize');
    this.assertCallback(callback, 'onResize');
    const on = this.runtime.onWindowResize;
    if (typeof on !== 'function') {
      throw capabilityUnavailable(
        'lifecycle.onResize',
        'wechat runtime does not provide onWindowResize',
        '注入提供 onWindowResize / offWindowResize 的 WeChatRuntime（真实接入映射 onWindowResize / offWindowResize）',
      );
    }
    if (!this.resizeAttached) {
      const wrapper: WeChatWindowResizeListener = () => {
        const info = this.getScreenInfo();
        for (const handler of [...this.resizeHandlers]) handler(info);
      };
      try {
        on.call(this.runtime, wrapper);
      } catch (err) {
        throw wrapRuntimeError('onWindowResize', err);
      }
      this.resizeWrapper = wrapper;
      this.resizeAttached = true;
    }
    this.resizeHandlers.add(callback);
    return this.makeUnsubscribe(() => {
      this.resizeHandlers.delete(callback);
      this.detachResizeIfUnused();
    });
  }

  onMemoryWarning(callback: (level: MemoryWarningLevel) => void): Unsubscribe {
    this.assertNotDisposed('onMemoryWarning');
    this.assertCallback(callback, 'onMemoryWarning');
    const on = this.runtime.onMemoryWarning;
    if (typeof on !== 'function') {
      throw capabilityUnavailable(
        'lifecycle.onMemoryWarning',
        'wechat runtime does not provide onMemoryWarning',
        '注入提供 onMemoryWarning / offMemoryWarning 的 WeChatRuntime（真实接入映射 onMemoryWarning / offMemoryWarning）',
      );
    }
    if (!this.memoryAttached) {
      const wrapper: WeChatMemoryWarningListener = (res?: unknown) => {
        const level = mapWeChatMemoryWarningLevel(res);
        for (const handler of [...this.memoryHandlers]) handler(level);
      };
      try {
        on.call(this.runtime, wrapper);
      } catch (err) {
        throw wrapRuntimeError('onMemoryWarning', err);
      }
      this.memoryWrapper = wrapper;
      this.memoryAttached = true;
    }
    this.memoryHandlers.add(callback);
    return this.makeUnsubscribe(() => {
      this.memoryHandlers.delete(callback);
      this.detachMemoryIfUnused();
    });
  }

  /**
   * 平台扩展（不在 `LifecyclePlatform` 接口内）：音频中断结束事件。
   * 音频恢复策略仍由 Runtime / 音频层处理，本方法只转发事件。
   */
  onAudioInterruptionEnd(callback: () => void): Unsubscribe {
    this.assertNotDisposed('onAudioInterruptionEnd');
    this.assertCallback(callback, 'onAudioInterruptionEnd');
    const on = this.runtime.onAudioInterruptionEnd;
    if (typeof on !== 'function') {
      throw capabilityUnavailable(
        'lifecycle.onAudioInterruptionEnd',
        'wechat runtime does not provide onAudioInterruptionEnd',
        '注入提供 onAudioInterruptionEnd / offAudioInterruptionEnd 的 WeChatRuntime（真实接入映射 onAudioInterruptionEnd / offAudioInterruptionEnd）',
      );
    }
    if (!this.audioInterruptionAttached) {
      const wrapper: WeChatAudioInterruptionEndListener = () => {
        for (const handler of [...this.audioInterruptionHandlers]) handler();
      };
      try {
        on.call(this.runtime, wrapper);
      } catch (err) {
        throw wrapRuntimeError('onAudioInterruptionEnd', err);
      }
      this.audioInterruptionWrapper = wrapper;
      this.audioInterruptionAttached = true;
    }
    this.audioInterruptionHandlers.add(callback);
    return this.makeUnsubscribe(() => {
      this.audioInterruptionHandlers.delete(callback);
      this.detachAudioInterruptionIfUnused();
    });
  }

  dispose(): void {
    if (this.disposedFlag) return;
    this.disposedFlag = true;
    const errors: EngineError[] = [];
    const cleanup = (fn: () => void): void => {
      try {
        fn();
      } catch (err) {
        errors.push(wrapRuntimeError('lifecycle dispose', err));
      }
    };

    cleanup(() => {
      if (this.showAttached && this.showWrapper !== null && typeof this.runtime.offShow === 'function') {
        this.runtime.offShow(this.showWrapper);
      }
    });
    cleanup(() => {
      if (this.hideAttached && this.hideWrapper !== null && typeof this.runtime.offHide === 'function') {
        this.runtime.offHide(this.hideWrapper);
      }
    });
    cleanup(() => {
      if (
        this.resizeAttached &&
        this.resizeWrapper !== null &&
        typeof this.runtime.offWindowResize === 'function'
      ) {
        this.runtime.offWindowResize(this.resizeWrapper);
      }
    });
    cleanup(() => {
      if (
        this.memoryAttached &&
        this.memoryWrapper !== null &&
        typeof this.runtime.offMemoryWarning === 'function'
      ) {
        this.runtime.offMemoryWarning(this.memoryWrapper);
      }
    });
    cleanup(() => {
      if (
        this.audioInterruptionAttached &&
        this.audioInterruptionWrapper !== null &&
        typeof this.runtime.offAudioInterruptionEnd === 'function'
      ) {
        this.runtime.offAudioInterruptionEnd(this.audioInterruptionWrapper);
      }
    });

    this.showAttached = false;
    this.hideAttached = false;
    this.resizeAttached = false;
    this.memoryAttached = false;
    this.audioInterruptionAttached = false;
    this.showWrapper = null;
    this.hideWrapper = null;
    this.resizeWrapper = null;
    this.memoryWrapper = null;
    this.audioInterruptionWrapper = null;
    this.showHandlers.clear();
    this.hideHandlers.clear();
    this.resizeHandlers.clear();
    this.memoryHandlers.clear();
    this.audioInterruptionHandlers.clear();

    if (errors.length > 0) throw errors[0];
  }

  private emitShow(): void {
    for (const handler of [...this.showHandlers]) handler();
  }

  private emitHide(): void {
    for (const handler of [...this.hideHandlers]) handler();
  }

  private detachShowIfUnused(): void {
    if (!this.showAttached || this.showHandlers.size > 0) return;
    const off = this.runtime.offShow;
    if (typeof off !== 'function' || this.showWrapper === null) return;
    try {
      off.call(this.runtime, this.showWrapper);
    } catch (err) {
      throw wrapRuntimeError('offShow', err);
    }
    this.showAttached = false;
    this.showWrapper = null;
  }

  private detachHideIfUnused(): void {
    if (!this.hideAttached || this.hideHandlers.size > 0) return;
    const off = this.runtime.offHide;
    if (typeof off !== 'function' || this.hideWrapper === null) return;
    try {
      off.call(this.runtime, this.hideWrapper);
    } catch (err) {
      throw wrapRuntimeError('offHide', err);
    }
    this.hideAttached = false;
    this.hideWrapper = null;
  }

  private detachResizeIfUnused(): void {
    if (!this.resizeAttached || this.resizeHandlers.size > 0) return;
    const off = this.runtime.offWindowResize;
    if (typeof off !== 'function' || this.resizeWrapper === null) return;
    try {
      off.call(this.runtime, this.resizeWrapper);
    } catch (err) {
      throw wrapRuntimeError('offWindowResize', err);
    }
    this.resizeAttached = false;
    this.resizeWrapper = null;
  }

  private detachMemoryIfUnused(): void {
    if (!this.memoryAttached || this.memoryHandlers.size > 0) return;
    const off = this.runtime.offMemoryWarning;
    if (typeof off !== 'function' || this.memoryWrapper === null) return;
    try {
      off.call(this.runtime, this.memoryWrapper);
    } catch (err) {
      throw wrapRuntimeError('offMemoryWarning', err);
    }
    this.memoryAttached = false;
    this.memoryWrapper = null;
  }

  private detachAudioInterruptionIfUnused(): void {
    if (!this.audioInterruptionAttached || this.audioInterruptionHandlers.size > 0) return;
    const off = this.runtime.offAudioInterruptionEnd;
    if (typeof off !== 'function' || this.audioInterruptionWrapper === null) return;
    try {
      off.call(this.runtime, this.audioInterruptionWrapper);
    } catch (err) {
      throw wrapRuntimeError('offAudioInterruptionEnd', err);
    }
    this.audioInterruptionAttached = false;
    this.audioInterruptionWrapper = null;
  }

  private makeUnsubscribe(onRemove: () => void): Unsubscribe {
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      onRemove();
    };
  }

  private assertCallback(callback: unknown, path: string): void {
    if (typeof callback !== 'function') {
      throw invalidArgument(`${path} listener must be a function`, {
        path,
        received: typeof callback,
      });
    }
  }

  private assertNotDisposed(operation: string): void {
    if (this.disposedFlag) {
      throw new EngineError('INVALID_STATE', `wechat lifecycle platform is disposed cannot ${operation}`, {
        hint: '平台 dispose 后不可复用；创建新的 WeChatPlatform 实例',
      });
    }
  }
}
