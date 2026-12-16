/**
 * 最小取消控制器实现（纯 TS，无 DOM 依赖）。
 *
 * `CancellationSignal` 采用结构化类型，标准 `AbortSignal` 在结构上兼容；
 * 调用方可以直接传入 `new AbortController().signal`（测试中验证），也可以使用本模块的
 * `createCancellationController()`，无需 DOM `lib`。
 */

import type { CancellationController, CancellationSignal, RetrySleep } from './types';

class CancellationControllerImpl implements CancellationController {
  private aborted = false;
  private abortReason: unknown;
  private readonly listeners = new Set<() => void>();
  readonly signal: CancellationSignal;

  constructor() {
    const controller = this;
    this.signal = {
      get aborted(): boolean {
        return controller.aborted;
      },
      get reason(): unknown {
        return controller.abortReason;
      },
      addEventListener: (_type: 'abort', listener: () => void): void => {
        if (this.aborted) return;
        this.listeners.add(listener);
      },
      removeEventListener: (_type: 'abort', listener: () => void): void => {
        this.listeners.delete(listener);
      },
    };
  }

  abort(reason?: unknown): void {
    if (this.aborted) return;
    this.aborted = true;
    this.abortReason = reason;
    const pending = [...this.listeners];
    this.listeners.clear();
    for (const listener of pending) {
      try {
        listener();
      } catch {
        // 取消监听器不得破坏控制器或其他监听器；错误被忽略（与事件回调隔离约定一致）。
      }
    }
  }
}

export function createCancellationController(): CancellationController {
  return new CancellationControllerImpl();
}

/** 安全读取 `signal.aborted`（无效对象按未取消处理）。 */
export function isSignalAborted(signal: CancellationSignal | undefined): boolean {
  return signal !== undefined && signal.aborted === true;
}

/**
 * 默认重试 sleep。
 *
 * 通过 `globalThis` 以结构化方式访问定时器，避免在 ES2022 lib（无 DOM）下引用全局
 * `setTimeout` 类型。监听 abort 立即清理定时器并 resolve（重试循环会再次检查取消状态）。
 * 环境没有定时器时退化为立即 resolve；测试应注入可控 `sleep` 以避免真实定时器。
 */
export const defaultRetrySleep: RetrySleep = (ms, signal) => {
  if (ms <= 0 || signal?.aborted === true) return Promise.resolve();
  const timers = globalThis as unknown as {
    setTimeout?: (handler: () => void, timeout: number) => unknown;
    clearTimeout?: (handle: unknown) => void;
  };
  const setTimeoutFn = timers.setTimeout;
  if (typeof setTimeoutFn !== 'function') return Promise.resolve();
  const clearTimeoutFn = timers.clearTimeout;

  return new Promise<void>((resolve) => {
    let done = false;
    let handle: unknown;
    const finish = (): void => {
      if (done) return;
      done = true;
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    };
    const onAbort = (): void => {
      if (typeof clearTimeoutFn === 'function') clearTimeoutFn(handle);
      finish();
    };
    handle = setTimeoutFn(finish, ms);
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
};
