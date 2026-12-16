/**
 * Android WebView 生命周期实现（LifecyclePlatform + 返回键 / 退出扩展）。
 *
 * 事件源只来自注入的原生桥：
 * - `onResume` / `offResume` → `onShow`（visible 置 true）
 * - `onPause` / `offPause` → `onHide`（visible 置 false）
 * - `onResize` / `offResize` → `onResize`（每次事件重新读取 `getScreenInfo()`）
 * - `onMemoryWarning` / `offMemoryWarning` → `onMemoryWarning`（Android 内存压力级别映射）
 * - `onBack` / `offBack` → 平台扩展 `onBack`（任一处理器返回 true 表示消费返回键）
 * - `exitApp` → 平台扩展 `exitApp()`（请求容器结束 Activity）
 *
 * 行为：
 * - 监听惰性注册：首个订阅时注册一个适配器包装监听，最后一个取消时若对应
 *   `off*` 存在则注销，否则保留包装监听但停止投递；
 * - 监听器异常直接传播（与 Browser / EventBus 语义一致）；
 * - `dispose()` 幂等，清空订阅并尝试注销已注册监听。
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

import type { AndroidWebViewBackListener, AndroidWebViewBridgeLike, AndroidWebViewRuntime } from './runtime';

/**
 * 将 Android 内存压力级别映射为引擎两级告警：
 * 数值 `>= 15`（TRIM_MEMORY_RUNNING_CRITICAL / COMPLETE）或字符串含 `critical`
 * 映射为 `critical`，其余（含缺失 / 非法）映射为 `moderate`。
 */
export function mapAndroidWebViewMemoryWarningLevel(raw: unknown): MemoryWarningLevel {
  const numeric = readFiniteNumber(raw);
  if (numeric !== null) return numeric >= 15 ? 'critical' : 'moderate';
  if (typeof raw === 'string') {
    return raw.toLowerCase().includes('critical') ? 'critical' : 'moderate';
  }
  if (isRecord(raw)) {
    const level = raw.level;
    const levelNumber = readFiniteNumber(level);
    if (levelNumber !== null) return levelNumber >= 15 ? 'critical' : 'moderate';
    if (typeof level === 'string') {
      return level.toLowerCase().includes('critical') ? 'critical' : 'moderate';
    }
  }
  return 'moderate';
}

export class AndroidWebViewLifecyclePlatform implements LifecyclePlatform {
  private disposedFlag = false;
  private visibleFlag = true;

  private readonly showHandlers = new Set<() => void>();
  private readonly hideHandlers = new Set<() => void>();
  private readonly resizeHandlers = new Set<(info: ScreenInfo) => void>();
  private readonly memoryHandlers = new Set<(level: MemoryWarningLevel) => void>();
  private readonly backHandlers = new Set<AndroidWebViewBackListener>();

  private showAttached = false;
  private showWrapper: (() => void) | null = null;
  private hideAttached = false;
  private hideWrapper: (() => void) | null = null;
  private resizeAttached = false;
  private resizeWrapper: (() => void) | null = null;
  private memoryAttached = false;
  private memoryWrapper: ((level?: unknown) => void) | null = null;
  private backAttached = false;
  private backWrapper: AndroidWebViewBackListener | null = null;

  private readonly bridge: AndroidWebViewBridgeLike | null;

  constructor(
    runtime: AndroidWebViewRuntime,
    private readonly getScreenInfo: () => ScreenInfo,
  ) {
    this.bridge = runtime.bridge ?? null;
  }

  get visible(): boolean {
    return this.visibleFlag;
  }

  get disposed(): boolean {
    return this.disposedFlag;
  }

  onShow(callback: () => void): Unsubscribe {
    this.assertNotDisposed('onShow');
    this.assertCallback(callback, 'onShow');
    const bridge = this.bridge;
    const on = bridge?.onResume;
    if (bridge === null || bridge === undefined || typeof on !== 'function') {
      throw capabilityUnavailable(
        'lifecycle.onShow',
        'android webview runtime.bridge does not provide onResume',
        '注入提供 bridge.onResume / offResume 的 AndroidWebViewRuntime（真实接入由容器把 Activity onResume 转发到页面）',
      );
    }
    if (!this.showAttached) {
      const wrapper = (): void => {
        if (this.disposedFlag) return;
        this.visibleFlag = true;
        this.emitShow();
      };
      try {
        on.call(bridge, wrapper);
      } catch (err) {
        throw wrapRuntimeError('onResume', err);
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
    const bridge = this.bridge;
    const on = bridge?.onPause;
    if (bridge === null || bridge === undefined || typeof on !== 'function') {
      throw capabilityUnavailable(
        'lifecycle.onHide',
        'android webview runtime.bridge does not provide onPause',
        '注入提供 bridge.onPause / offPause 的 AndroidWebViewRuntime（真实接入由容器把 Activity onPause 转发到页面）',
      );
    }
    if (!this.hideAttached) {
      const wrapper = (): void => {
        if (this.disposedFlag) return;
        this.visibleFlag = false;
        this.emitHide();
      };
      try {
        on.call(bridge, wrapper);
      } catch (err) {
        throw wrapRuntimeError('onPause', err);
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
    const bridge = this.bridge;
    const on = bridge?.onResize;
    if (bridge === null || bridge === undefined || typeof on !== 'function') {
      throw capabilityUnavailable(
        'lifecycle.onResize',
        'android webview runtime.bridge does not provide onResize',
        '注入提供 bridge.onResize / offResize 的 AndroidWebViewRuntime（真实接入由容器在配置变化 / 尺寸变化时转发）',
      );
    }
    if (!this.resizeAttached) {
      const wrapper = (): void => {
        if (this.disposedFlag) return;
        const info = this.getScreenInfo();
        for (const handler of [...this.resizeHandlers]) handler(info);
      };
      try {
        on.call(bridge, wrapper);
      } catch (err) {
        throw wrapRuntimeError('onResize', err);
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
    const bridge = this.bridge;
    const on = bridge?.onMemoryWarning;
    if (bridge === null || bridge === undefined || typeof on !== 'function') {
      throw capabilityUnavailable(
        'lifecycle.onMemoryWarning',
        'android webview runtime.bridge does not provide onMemoryWarning',
        '注入提供 bridge.onMemoryWarning / offMemoryWarning 的 AndroidWebViewRuntime（真实接入由容器转发 onTrimMemory）',
      );
    }
    if (!this.memoryAttached) {
      const wrapper = (level?: unknown): void => {
        if (this.disposedFlag) return;
        const mapped = mapAndroidWebViewMemoryWarningLevel(level);
        for (const handler of [...this.memoryHandlers]) handler(mapped);
      };
      try {
        on.call(bridge, wrapper);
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
   * 平台扩展（不在 `LifecyclePlatform` 接口内）：原生返回键事件。
   *
   * 处理器可返回 `true` 表示已消费返回键；所有处理器都会被调用，任一返回 true
   * 时包装监听向桥返回 true，由容器 / 胶水决定是否退出应用。
   */
  onBack(callback: AndroidWebViewBackListener): Unsubscribe {
    this.assertNotDisposed('onBack');
    this.assertCallback(callback, 'onBack');
    const bridge = this.bridge;
    const on = bridge?.onBack;
    if (bridge === null || bridge === undefined || typeof on !== 'function') {
      throw capabilityUnavailable(
        'lifecycle.onBack',
        'android webview runtime.bridge does not provide onBack',
        '注入提供 bridge.onBack / offBack 的 AndroidWebViewRuntime（真实接入由容器把返回键转发到页面）',
      );
    }
    if (!this.backAttached) {
      const wrapper: AndroidWebViewBackListener = (): boolean => {
        if (this.disposedFlag) return false;
        let handled = false;
        for (const handler of [...this.backHandlers]) {
          if (handler() === true) handled = true;
        }
        return handled;
      };
      try {
        on.call(bridge, wrapper);
      } catch (err) {
        throw wrapRuntimeError('onBack', err);
      }
      this.backWrapper = wrapper;
      this.backAttached = true;
    }
    this.backHandlers.add(callback);
    return this.makeUnsubscribe(() => {
      this.backHandlers.delete(callback);
      this.detachBackIfUnused();
    });
  }

  /** 平台扩展：请求容器退出应用（映射 `bridge.exitApp`）。 */
  exitApp(): void {
    this.assertNotDisposed('exitApp');
    const bridge = this.bridge;
    const exit = bridge?.exitApp;
    if (bridge === null || bridge === undefined || typeof exit !== 'function') {
      throw capabilityUnavailable(
        'lifecycle.exitApp',
        'android webview runtime.bridge does not provide exitApp',
        '注入提供 bridge.exitApp 的 AndroidWebViewRuntime（真实接入由容器在 UI 线程结束 Activity）',
      );
    }
    try {
      exit.call(bridge);
    } catch (err) {
      throw wrapRuntimeError('exitApp', err);
    }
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

    const bridge = this.bridge;
    cleanup(() => {
      if (
        this.showAttached &&
        this.showWrapper !== null &&
        bridge !== null &&
        typeof bridge.offResume === 'function'
      ) {
        bridge.offResume(this.showWrapper);
      }
    });
    cleanup(() => {
      if (
        this.hideAttached &&
        this.hideWrapper !== null &&
        bridge !== null &&
        typeof bridge.offPause === 'function'
      ) {
        bridge.offPause(this.hideWrapper);
      }
    });
    cleanup(() => {
      if (
        this.resizeAttached &&
        this.resizeWrapper !== null &&
        bridge !== null &&
        typeof bridge.offResize === 'function'
      ) {
        bridge.offResize(this.resizeWrapper);
      }
    });
    cleanup(() => {
      if (
        this.memoryAttached &&
        this.memoryWrapper !== null &&
        bridge !== null &&
        typeof bridge.offMemoryWarning === 'function'
      ) {
        bridge.offMemoryWarning(this.memoryWrapper);
      }
    });
    cleanup(() => {
      if (
        this.backAttached &&
        this.backWrapper !== null &&
        bridge !== null &&
        typeof bridge.offBack === 'function'
      ) {
        bridge.offBack(this.backWrapper);
      }
    });

    this.showAttached = false;
    this.hideAttached = false;
    this.resizeAttached = false;
    this.memoryAttached = false;
    this.backAttached = false;
    this.showWrapper = null;
    this.hideWrapper = null;
    this.resizeWrapper = null;
    this.memoryWrapper = null;
    this.backWrapper = null;
    this.showHandlers.clear();
    this.hideHandlers.clear();
    this.resizeHandlers.clear();
    this.memoryHandlers.clear();
    this.backHandlers.clear();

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
    const off = this.bridge?.offResume;
    if (this.bridge === null || this.bridge === undefined || typeof off !== 'function') return;
    if (this.showWrapper === null) return;
    try {
      off.call(this.bridge, this.showWrapper);
    } catch (err) {
      throw wrapRuntimeError('offResume', err);
    }
    this.showAttached = false;
    this.showWrapper = null;
  }

  private detachHideIfUnused(): void {
    if (!this.hideAttached || this.hideHandlers.size > 0) return;
    const off = this.bridge?.offPause;
    if (this.bridge === null || this.bridge === undefined || typeof off !== 'function') return;
    if (this.hideWrapper === null) return;
    try {
      off.call(this.bridge, this.hideWrapper);
    } catch (err) {
      throw wrapRuntimeError('offPause', err);
    }
    this.hideAttached = false;
    this.hideWrapper = null;
  }

  private detachResizeIfUnused(): void {
    if (!this.resizeAttached || this.resizeHandlers.size > 0) return;
    const off = this.bridge?.offResize;
    if (this.bridge === null || this.bridge === undefined || typeof off !== 'function') return;
    if (this.resizeWrapper === null) return;
    try {
      off.call(this.bridge, this.resizeWrapper);
    } catch (err) {
      throw wrapRuntimeError('offResize', err);
    }
    this.resizeAttached = false;
    this.resizeWrapper = null;
  }

  private detachMemoryIfUnused(): void {
    if (!this.memoryAttached || this.memoryHandlers.size > 0) return;
    const off = this.bridge?.offMemoryWarning;
    if (this.bridge === null || this.bridge === undefined || typeof off !== 'function') return;
    if (this.memoryWrapper === null) return;
    try {
      off.call(this.bridge, this.memoryWrapper);
    } catch (err) {
      throw wrapRuntimeError('offMemoryWarning', err);
    }
    this.memoryAttached = false;
    this.memoryWrapper = null;
  }

  private detachBackIfUnused(): void {
    if (!this.backAttached || this.backHandlers.size > 0) return;
    const off = this.bridge?.offBack;
    if (this.bridge === null || this.bridge === undefined || typeof off !== 'function') return;
    if (this.backWrapper === null) return;
    try {
      off.call(this.bridge, this.backWrapper);
    } catch (err) {
      throw wrapRuntimeError('offBack', err);
    }
    this.backAttached = false;
    this.backWrapper = null;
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
      throw new EngineError('INVALID_STATE', `android webview lifecycle platform is disposed cannot ${operation}`, {
        hint: '平台 dispose 后不可复用；创建新的 AndroidWebViewPlatform 实例',
      });
    }
  }
}
