/**
 * 时钟抽象。
 *
 * 游戏逻辑不得直接读 `Date.now()` / `performance.now()`：
 * Headless 模式下必须能注入虚拟时钟，否则逻辑无法确定性重放（ADR-0006）。
 */

export interface Clock {
  /** 单调递增的毫秒时间。 */
  now(): number;
}

/** 真实时钟。用于运行时。 */
export class SystemClock implements Clock {
  now(): number {
    return Date.now();
  }
}

/**
 * 虚拟时钟。用于 Headless 逻辑模拟与测试。
 *
 * 只在显式调用 `advance` / `set` 时前进，保证同输入同输出。
 */
export class VirtualClock implements Clock {
  private current: number;

  constructor(startMs = 0) {
    this.current = startMs;
  }

  now(): number {
    return this.current;
  }

  /** 前进 `ms` 毫秒。负数或非有限值抛 `INVALID_ARGUMENT`。 */
  advance(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) {
      throw new RangeError(`VirtualClock.advance requires a finite non-negative ms, got ${ms}`);
    }
    this.current += ms;
  }

  /** 直接设置时间。必须单调不减，避免帧间隔出现负值。 */
  set(ms: number): void {
    if (!Number.isFinite(ms)) {
      throw new RangeError(`VirtualClock.set requires a finite ms, got ${ms}`);
    }
    if (ms < this.current) {
      throw new RangeError(`VirtualClock must be monotonic: ${ms} < ${this.current}`);
    }
    this.current = ms;
  }

  reset(startMs = 0): void {
    this.current = startMs;
  }
}
