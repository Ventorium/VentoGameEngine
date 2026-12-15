/**
 * 游戏主循环。
 *
 * 要求（需求 §6.1）：
 * - 固定逻辑步进 + 可变渲染步进；
 * - 最大帧间隔钳制（切后台回来不会一次补几十帧）；
 * - 帧率统计。
 *
 * 游戏逻辑不直接依赖 `requestAnimationFrame`：时间戳由 `FramePlatform` 提供，
 * Headless 下可手动推进（ADR-0006）。
 */

import type { Scheduler } from '@ventogame/core';

export interface GameLoopOptions {
  readonly scheduler: Scheduler;
  /** 固定逻辑步长（毫秒）。默认 1000/60。 */
  readonly fixedStepMs?: number;
  /** 单帧最大时间增量（毫秒），超出部分丢弃。默认 100。 */
  readonly maxFrameDeltaMs?: number;
  /** 单帧最多补多少个固定步。默认 5，超出部分记为丢弃。 */
  readonly maxFixedStepsPerFrame?: number;
  /** 帧时间采样窗口大小。默认 120。 */
  readonly sampleSize?: number;
}

export interface FrameStats {
  readonly frames: number;
  readonly fixedSteps: number;
  readonly droppedFixedSteps: number;
  readonly timeMs: number;
  readonly lastFrameMs: number;
  readonly avgFrameMs: number;
  readonly p95FrameMs: number;
  readonly p99FrameMs: number;
  readonly maxFrameMs: number;
  readonly fps: number;
}

export class GameLoop {
  readonly fixedStepMs: number;
  readonly maxFrameDeltaMs: number;
  readonly maxFixedStepsPerFrame: number;

  private readonly scheduler: Scheduler;
  private readonly samples: Float32Array;
  private sampleCount = 0;
  private sampleCursor = 0;

  private lastNow: number | null = null;
  private accumulatorMs = 0;
  private timeMs = 0;
  private frames = 0;
  private fixedSteps = 0;
  private droppedFixedSteps = 0;
  private maxFrameMs = 0;
  private lastFrameMs = 0;

  constructor(options: GameLoopOptions) {
    const fixedStepMs = options.fixedStepMs ?? 1000 / 60;
    if (!(fixedStepMs > 0)) {
      throw new RangeError(`fixedStepMs must be > 0, got ${fixedStepMs}`);
    }
    this.scheduler = options.scheduler;
    this.fixedStepMs = fixedStepMs;
    this.maxFrameDeltaMs = options.maxFrameDeltaMs ?? 100;
    this.maxFixedStepsPerFrame = options.maxFixedStepsPerFrame ?? 5;
    this.samples = new Float32Array(options.sampleSize ?? 120);
  }

  get frameCount(): number {
    return this.frames;
  }

  /** 最近一帧的时间增量（毫秒，已钳制）。 */
  get lastDeltaMs(): number {
    return this.lastFrameMs;
  }

  get elapsedMs(): number {
    return this.timeMs;
  }

  /** 推进一帧。`nowMs` 由平台帧调度提供。 */
  tick(nowMs: number): void {
    if (this.lastNow === null) {
      this.lastNow = nowMs;
    }

    const rawDelta = nowMs - this.lastNow;
    this.lastNow = nowMs;

    // 负增量（时钟回拨）按 0 处理；超长帧钳制，避免切后台回来一次补几十帧
    const deltaMs = Math.min(Math.max(rawDelta, 0), this.maxFrameDeltaMs);
    this.accumulatorMs += deltaMs;
    this.timeMs += deltaMs;

    let steps = 0;
    while (this.accumulatorMs >= this.fixedStepMs && steps < this.maxFixedStepsPerFrame) {
      this.scheduler.run('fixed', this.fixedStepMs, this.timeMs);
      this.accumulatorMs -= this.fixedStepMs;
      this.fixedSteps += 1;
      steps += 1;
    }

    if (this.accumulatorMs >= this.fixedStepMs) {
      const dropped = Math.floor(this.accumulatorMs / this.fixedStepMs);
      this.droppedFixedSteps += dropped;
      this.accumulatorMs -= dropped * this.fixedStepMs;
    }

    this.scheduler.run('frame', deltaMs, this.timeMs);
    this.frames += 1;
    this.lastFrameMs = deltaMs;
    if (deltaMs > this.maxFrameMs) this.maxFrameMs = deltaMs;
    this.recordSample(deltaMs);
  }

  /**
   * 帧统计。
   *
   * 每次调用会排序采样窗口，**不要每帧调用**；由 Profiler 按需采集。
   */
  get stats(): FrameStats {
    const count = this.sampleCount;
    if (count === 0) {
      return {
        frames: this.frames,
        fixedSteps: this.fixedSteps,
        droppedFixedSteps: this.droppedFixedSteps,
        timeMs: this.timeMs,
        lastFrameMs: 0,
        avgFrameMs: 0,
        p95FrameMs: 0,
        p99FrameMs: 0,
        maxFrameMs: 0,
        fps: 0,
      };
    }

    const sorted = Array.from(this.samples.subarray(0, count)).sort((a, b) => a - b);
    let sum = 0;
    for (const value of sorted) sum += value;
    const avg = sum / count;

    const percentile = (p: number): number => {
      const index = Math.min(count - 1, Math.floor(p * count));
      return sorted[index]!;
    };

    return {
      frames: this.frames,
      fixedSteps: this.fixedSteps,
      droppedFixedSteps: this.droppedFixedSteps,
      timeMs: this.timeMs,
      lastFrameMs: this.lastFrameMs,
      avgFrameMs: avg,
      p95FrameMs: percentile(0.95),
      p99FrameMs: percentile(0.99),
      maxFrameMs: this.maxFrameMs,
      fps: avg > 0 ? 1000 / avg : 0,
    };
  }

  reset(): void {
    this.lastNow = null;
    this.accumulatorMs = 0;
    this.timeMs = 0;
    this.frames = 0;
    this.fixedSteps = 0;
    this.droppedFixedSteps = 0;
    this.maxFrameMs = 0;
    this.lastFrameMs = 0;
    this.sampleCount = 0;
    this.sampleCursor = 0;
  }

  private recordSample(deltaMs: number): void {
    this.samples[this.sampleCursor] = deltaMs;
    this.sampleCursor = (this.sampleCursor + 1) % this.samples.length;
    if (this.sampleCount < this.samples.length) this.sampleCount += 1;
  }
}
