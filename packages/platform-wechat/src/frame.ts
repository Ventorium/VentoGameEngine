/**
 * WeChat 帧调度与时钟实现。
 *
 * 帧源优先级（镜像核实）：
 * 1. 注入的全局 `requestAnimationFrame` / `cancelAnimationFrame`（游戏运行时常用）；
 * 2. 已创建上屏 Canvas 的 `Canvas.requestAnimationFrame` / `cancelAnimationFrame` 实例方法
 *    （首次需要时才通过注入的 getScreenCanvas 创建并缓存上屏 Canvas）。
 *
 * 其他约束：
 * - 不使用任何宿主计时器 / DOM 全局；时钟优先 `runtime.now()`，缺失时回退核心 `SystemClock`；
 * - 回调时间戳优先 rAF 传入的有限数值，否则取时钟 `now()`；
 * - `cancelFrame` 除调用平台取消外，还以适配器状态阻止回调再次触发；
 * - 回调异常不吞掉（与 Browser / Headless / EventBus 语义一致），但待处理状态先清理；
 * - `dispose()` 取消全部待处理帧且幂等。
 */

import { EngineError, SystemClock, type Clock } from '@ventogame/core';

import type { CanvasLike, FramePlatform } from '@ventogame/platform';

import { unwrapWeChatCanvas } from './graphics';
import {
  capabilityUnavailable,
  invalidArgument,
  isRecord,
  readFiniteNumber,
  wrapRuntimeError,
} from './internal';

import type { WeChatRuntime } from './runtime';

/** 注入时钟优先，缺失时回退核心 SystemClock（真实墙钟；README 已说明）。 */
export class WeChatClock implements Clock {
  private readonly systemClock = new SystemClock();
  private readonly nowFn: (() => number) | null;

  constructor(runtime: WeChatRuntime) {
    this.nowFn = typeof runtime.now === 'function' ? runtime.now.bind(runtime) : null;
  }

  now(): number {
    if (this.nowFn !== null) return this.nowFn();
    return this.systemClock.now();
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

export class WeChatFramePlatform implements FramePlatform {
  private disposedFlag = false;
  private sourceResolved = false;
  private source: FrameSource | null = null;
  private readonly pending = new Map<number, FrameEntry>();

  constructor(
    private readonly runtime: WeChatRuntime,
    private readonly clock: Clock,
    private readonly getScreenCanvas: () => CanvasLike,
  ) {}

  get disposed(): boolean {
    return this.disposedFlag;
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  requestFrame(callback: (timeMs: number) => void): number {
    this.assertNotDisposed('requestFrame');
    if (typeof callback !== 'function') {
      throw invalidArgument('frame callback must be a function', { path: 'callback', received: typeof callback });
    }
    const source = this.resolveSource();
    if (source === null) {
      throw capabilityUnavailable(
        'frame',
        'wechat runtime does not provide requestAnimationFrame',
        '注入提供 requestAnimationFrame 的 WeChatRuntime，或提供带 Canvas.requestAnimationFrame 的上屏 Canvas',
      );
    }

    const entry: FrameEntry = { active: true, rawId: null };
    let syncCallbackError: unknown = null;
    let callbackErrored = false;

    const wrapped = (timeMs?: number): void => {
      if (!entry.active || this.disposedFlag) return;
      entry.active = false;
      if (entry.rawId !== null) this.pending.delete(entry.rawId);
      const timestamp = this.resolveTimestamp(timeMs);
      try {
        callback(timestamp);
      } catch (err) {
        callbackErrored = true;
        syncCallbackError = err;
        throw err;
      }
    };

    let rawId: unknown;
    try {
      rawId = source.raf(wrapped);
    } catch (err) {
      entry.active = false;
      if (entry.rawId !== null) this.pending.delete(entry.rawId);
      if (callbackErrored) throw syncCallbackError;
      throw wrapRuntimeError('requestAnimationFrame', err);
    }

    if (typeof rawId !== 'number' || !Number.isFinite(rawId)) {
      entry.active = false;
      throw new EngineError('INTERNAL', 'wechat requestAnimationFrame did not return a numeric handle', {
        details: { received: typeof rawId },
        hint: '检查注入的 requestAnimationFrame 是否符合微信小游戏签名（返回 number 请求 ID）',
      });
    }

    entry.rawId = rawId;
    if (entry.active) this.pending.set(rawId, entry);
    return rawId;
  }

  cancelFrame(id: number): void {
    if (this.disposedFlag) return;
    const source = this.resolveSource();
    if (source === null) {
      throw capabilityUnavailable(
        'frame',
        'wechat runtime does not provide requestAnimationFrame / cancelAnimationFrame',
        '注入提供 requestAnimationFrame / cancelAnimationFrame 的 WeChatRuntime，或提供带 Canvas.requestAnimationFrame 的上屏 Canvas',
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

  /** 可选锁帧：映射 `setPreferredFramesPerSecond(fps)`（镜像：有效范围 1–60）。 */
  setPreferredFPS(fps: number): void {
    this.assertNotDisposed('setPreferredFPS');
    if (typeof fps !== 'number' || !Number.isSafeInteger(fps) || fps < 1 || fps > 60) {
      throw new EngineError('INVALID_ARGUMENT', 'preferred FPS must be an integer in 1..60', {
        details: { fps },
        hint: '传入 1–60 的整数帧率（微信 setPreferredFramesPerSecond 有效范围）',
      });
    }
    const setter = this.runtime.setPreferredFramesPerSecond;
    if (typeof setter !== 'function') {
      throw capabilityUnavailable(
        'frame.setPreferredFPS',
        'wechat runtime does not provide setPreferredFramesPerSecond',
        '注入提供 setPreferredFramesPerSecond 的 WeChatRuntime（真实接入映射 setPreferredFramesPerSecond）',
        { fps },
      );
    }
    try {
      setter.call(this.runtime, fps);
    } catch (err) {
      throw wrapRuntimeError('setPreferredFramesPerSecond', err, { fps });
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
      throw new EngineError('INVALID_STATE', `wechat frame platform is disposed cannot ${operation}`, {
        hint: '平台 dispose 后不可复用；创建新的 WeChatPlatform 实例',
      });
    }
  }

  private resolveTimestamp(timeMs: unknown): number {
    const provided = readFiniteNumber(timeMs);
    if (provided !== null) return provided;
    const now = this.clock.now();
    return Number.isFinite(now) ? now : 0;
  }

  private resolveSource(): FrameSource | null {
    if (this.sourceResolved) return this.source;
    this.sourceResolved = true;

    const rafFn = this.runtime.requestAnimationFrame;
    if (typeof rafFn === 'function') {
      const cancelFn = this.runtime.cancelAnimationFrame;
      this.source = {
        raf: (callback) => rafFn.call(this.runtime, callback),
        cancel:
          typeof cancelFn === 'function'
            ? (id) => {
                cancelFn.call(this.runtime, id);
              }
            : null,
      };
      return this.source;
    }

    let canvas: CanvasLike;
    try {
      canvas = this.getScreenCanvas();
    } catch (err) {
      if (err instanceof EngineError && err.code === 'CAPABILITY_UNAVAILABLE') {
        this.source = null;
        return null;
      }
      throw err;
    }

    const raw = unwrapWeChatCanvas(canvas);
    if (isRecord(raw) && typeof raw.requestAnimationFrame === 'function') {
      const rawRaf = raw.requestAnimationFrame as (callback: (timeMs?: number) => void) => number;
      const rawCancel = raw.cancelAnimationFrame;
      this.source = {
        raf: (callback) => rawRaf.call(raw, callback),
        cancel:
          typeof rawCancel === 'function'
            ? (id) => {
                (rawCancel as (requestId: number) => void).call(raw, id);
              }
            : null,
      };
      return this.source;
    }

    this.source = null;
    return null;
  }
}
