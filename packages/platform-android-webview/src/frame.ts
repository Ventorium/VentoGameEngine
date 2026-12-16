/**
 * Android WebView 帧调度与时钟实现。
 *
 * - 帧源只来自注入页面的 `page.requestAnimationFrame` / `page.cancelAnimationFrame`；
 *   缺失时 `requestFrame` / `cancelFrame` 抛 `CAPABILITY_UNAVAILABLE`，不伪造计时器；
 * - 时钟优先 `page.now()`，缺失时回退核心 `SystemClock`（源码不直接访问墙钟全局）；
 * - `cancelFrame` 除调用页面取消外，还以适配器状态阻止已取消帧的回调再投递；
 * - 回调异常直接传播（不吞），但先清理待处理状态；
 * - `dispose()` 取消全部待处理帧且幂等。
 */

import { EngineError, SystemClock, type Clock } from '@ventogame/core';

import type { FramePlatform } from '@ventogame/platform';

import {
  capabilityUnavailable,
  describeValue,
  invalidArgument,
  readFiniteNumber,
  wrapRuntimeError,
} from './internal';

import type { AndroidWebViewPageLike, AndroidWebViewRuntime } from './runtime';

/** 优先注入 `page.now()`，缺失时回退核心 `SystemClock`（真实墙钟）。 */
export class AndroidWebViewClock implements Clock {
  private readonly systemClock = new SystemClock();
  private readonly owner: AndroidWebViewPageLike | null;
  private readonly nowFn: (() => number) | null;

  constructor(runtime: AndroidWebViewRuntime) {
    const page = runtime.page ?? null;
    this.owner = page;
    const fn = page !== null ? page.now : undefined;
    this.nowFn = typeof fn === 'function' ? fn : null;
  }

  now(): number {
    if (this.nowFn === null || this.owner === null) return this.systemClock.now();
    const value = this.nowFn.call(this.owner);
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new EngineError('INTERNAL', 'android webview runtime page.now() did not return a finite number', {
        details: { received: describeValue(value) },
        hint: '注入的时钟函数必须返回有限毫秒数；缺失时省略 page.now 以回退核心 SystemClock',
      });
    }
    return value;
  }
}

interface FrameSource {
  readonly raf: (callback: (timeMs?: number) => void) => number;
  readonly cancel: ((id: number) => void) | null;
}

interface FrameEntry {
  active: boolean;
  rawId: number | null;
}

export class AndroidWebViewFramePlatform implements FramePlatform {
  private disposedFlag = false;
  private readonly source: FrameSource | null;
  private readonly pending = new Map<number, FrameEntry>();

  constructor(
    runtime: AndroidWebViewRuntime,
    private readonly clock: Clock,
  ) {
    const page = runtime.page ?? null;
    if (page !== null && typeof page.requestAnimationFrame === 'function') {
      const raf = page.requestAnimationFrame;
      const cancel = typeof page.cancelAnimationFrame === 'function' ? page.cancelAnimationFrame : null;
      this.source = {
        raf: (callback) => raf.call(page, callback),
        cancel: cancel === null ? null : (id) => cancel.call(page, id),
      };
    } else {
      this.source = null;
    }
  }

  get disposed(): boolean {
    return this.disposedFlag;
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  requestFrame(callback: (timeMs: number) => void): number {
    this.assertNotDisposed('requestFrame');
    if (typeof callback !== 'function') {
      throw invalidArgument('frame callback must be a function', {
        path: 'callback',
        received: typeof callback,
      });
    }
    const source = this.source;
    if (source === null) {
      throw capabilityUnavailable(
        'frame',
        'android webview runtime.page does not provide requestAnimationFrame',
        '注入提供 page.requestAnimationFrame 的 AndroidWebViewRuntime（真实接入映射页面的帧调度方法）',
      );
    }

    const entry: FrameEntry = { active: true, rawId: null };
    let callbackThrew = false;
    let callbackError: unknown = null;

    const wrapped = (timeMs?: number): void => {
      if (!entry.active || this.disposedFlag) return;
      entry.active = false;
      if (entry.rawId !== null) this.pending.delete(entry.rawId);
      const timestamp = this.resolveTimestamp(timeMs);
      try {
        callback(timestamp);
      } catch (err) {
        callbackThrew = true;
        callbackError = err;
        throw err;
      }
    };

    let rawId: unknown;
    try {
      rawId = source.raf(wrapped);
    } catch (err) {
      entry.active = false;
      if (entry.rawId !== null) this.pending.delete(entry.rawId);
      if (callbackThrew) throw callbackError;
      throw wrapRuntimeError('requestAnimationFrame', err);
    }

    if (typeof rawId !== 'number' || !Number.isFinite(rawId)) {
      entry.active = false;
      throw new EngineError('INTERNAL', 'android webview requestAnimationFrame did not return a numeric handle', {
        details: { received: typeof rawId },
        hint: '注入的页面帧调度方法必须返回有限数值句柄',
      });
    }

    entry.rawId = rawId;
    if (entry.active) this.pending.set(rawId, entry);
    return rawId;
  }

  cancelFrame(id: number): void {
    if (this.disposedFlag) return;
    const source = this.source;
    if (source === null) {
      throw capabilityUnavailable(
        'frame',
        'android webview runtime.page does not provide requestAnimationFrame',
        '注入提供 page.requestAnimationFrame / page.cancelAnimationFrame 的 AndroidWebViewRuntime',
      );
    }
    const entry = this.pending.get(id);
    if (entry !== undefined) {
      entry.active = false;
      this.pending.delete(id);
    }
    if (source.cancel !== null) {
      try {
        source.cancel(id);
      } catch (err) {
        throw wrapRuntimeError('cancelAnimationFrame', err, { id });
      }
    }
  }

  dispose(): void {
    if (this.disposedFlag) return;
    this.disposedFlag = true;
    const entries = [...this.pending.entries()];
    this.pending.clear();
    const source = this.source;
    let firstError: EngineError | null = null;
    for (const [id, entry] of entries) {
      entry.active = false;
      if (source !== null && source.cancel !== null) {
        try {
          source.cancel(id);
        } catch (err) {
          firstError ??= wrapRuntimeError('cancelAnimationFrame', err, { id });
        }
      }
    }
    if (firstError !== null) throw firstError;
  }

  private assertNotDisposed(operation: string): void {
    if (this.disposedFlag) {
      throw new EngineError('INVALID_STATE', `android webview frame platform is disposed cannot ${operation}`, {
        hint: '平台 dispose 后不可复用；创建新的 AndroidWebViewPlatform 实例',
      });
    }
  }

  private resolveTimestamp(timeMs: unknown): number {
    const provided = readFiniteNumber(timeMs);
    if (provided !== null) return provided;
    const now = this.clock.now();
    return Number.isFinite(now) ? now : 0;
  }
}
