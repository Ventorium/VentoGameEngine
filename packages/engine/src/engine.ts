/**
 * Engine：把平台、调度器、主循环、场景管理器接在一起。
 *
 * 生命周期：`created → running ⇄ paused → stopped`。
 *
 * 商业化钩子（广告态、渠道生命周期上报）**当前不预埋**：
 * 钩子的正确位置取决于主循环最终形态，主循环未稳定前插桩是把猜测固化进核心
 * （ADR-0013 §3）。
 */

import {
  DisposableStore,
  EngineError,
  EventBus,
  isEngineError,
  Logger,
  Scheduler,
  type LogSink,
} from '@ventogame/core';
import type { Platform } from '@ventogame/platform';
import { ComponentRegistry } from '@ventogame/scene';

import { GameLoop, type FrameStats, type GameLoopOptions } from './loop';
import { SceneManager } from './scene-manager';

export type EngineState = 'created' | 'running' | 'paused' | 'stopped';

/**
 * 渲染回调上下文。
 *
 * 引擎本身不依赖 `@ventogame/graphics`：渲染实现（例如调用
 * `RenderGraph.execute(device)`）由调用方 / 游戏启动代码通过 `EngineRenderer`
 * 注入，保持 Runtime Core 与具体图形后端的单向依赖方向。
 */
export interface EngineRenderContext {
  /** 当前已推进的帧数（与 `GameLoop.frameCount` 一致）。 */
  readonly frame: number;
  /** 当前引擎时间（`GameLoop.elapsedMs`）。 */
  readonly timeMs: number;
  /** 本帧钳制后的时间增量（`GameLoop.lastDeltaMs`）。 */
  readonly deltaMs: number;
  readonly platform: Platform;
}

export interface EngineRenderer {
  render(context: EngineRenderContext): void;
}

export interface EngineEvents {
  frame: { readonly frame: number; readonly timeMs: number; readonly deltaMs: number };
  stateChanged: { readonly from: EngineState; readonly to: EngineState };
  error: { readonly error: EngineError };
}

export interface EngineOptions {
  readonly platform: Platform;
  /** 组件注册表。不传则新建一个空注册表。 */
  readonly registry?: ComponentRegistry;
  readonly logger?: Logger;
  readonly logSink?: LogSink;
  readonly loop?: Omit<GameLoopOptions, 'scheduler'>;
  /** 是否订阅平台生命周期（onHide 自动暂停 / onShow 自动恢复）。默认 true。 */
  readonly autoLifecycle?: boolean;
  /** 渲染阶段回调；在逻辑更新（含 frame 阶段 Scheduler 任务）之后、`frame` 事件之前执行。 */
  readonly renderer?: EngineRenderer;
}

export class Engine {
  readonly platform: Platform;
  readonly scheduler: Scheduler;
  readonly loop: GameLoop;
  readonly scenes: SceneManager;
  readonly registry: ComponentRegistry;
  readonly events = new EventBus<EngineEvents>();
  readonly logger: Logger;

  private readonly disposables = new DisposableStore();
  private readonly renderer: EngineRenderer | undefined;
  private stateValue: EngineState = 'created';
  private frameHandle: number | null = null;
  private resumeOnShow = false;

  constructor(options: EngineOptions) {
    this.platform = options.platform;
    this.renderer = options.renderer;
    this.registry = options.registry ?? new ComponentRegistry();
    this.logger =
      options.logger ??
      new Logger('vento', {
        ...(options.logSink === undefined ? {} : { sink: options.logSink }),
        now: () => this.platform.clock.now(),
      });

    this.scheduler = new Scheduler({ now: () => this.platform.clock.now() });
    this.loop = new GameLoop({ scheduler: this.scheduler, ...(options.loop ?? {}) });
    this.scenes = new SceneManager({ registry: this.registry, logger: this.logger.child('scenes') });

    // 逻辑推进走固定步进：回合制 / 物理都要求确定性
    this.scheduler.add((ctx) => this.scenes.update(ctx.dtMs), {
      phase: 'fixed',
      name: 'scene-update',
      priority: 0,
    });

    // 世界矩阵按脏标记重算，不每帧全量遍历
    this.scheduler.add(() => {
      this.scenes.updateWorldMatrices();
    }, {
      phase: 'frame',
      name: 'transform-world-update',
      priority: 100,
    });

    if (options.autoLifecycle ?? true) {
      this.disposables.addFn(
        this.platform.lifecycle.onHide(() => {
          if (this.stateValue === 'running') {
            this.resumeOnShow = true;
            this.pause();
          }
        }),
      );
      this.disposables.addFn(
        this.platform.lifecycle.onShow(() => {
          if (this.resumeOnShow) {
            this.resumeOnShow = false;
            this.resume();
          }
        }),
      );
    }
  }

  get state(): EngineState {
    return this.stateValue;
  }

  get stats(): FrameStats {
    return this.loop.stats;
  }

  start(): void {
    if (this.stateValue === 'running') return;
    if (this.stateValue === 'stopped') {
      throw new EngineError('INVALID_STATE', 'cannot start a stopped engine', {
        hint: '创建一个新的 Engine 实例',
      });
    }
    this.setState('running');
    this.requestFrame();
  }

  pause(): void {
    if (this.stateValue !== 'running') return;
    this.setState('paused');
    this.cancelFrame();
  }

  resume(): void {
    if (this.stateValue !== 'paused') return;
    this.setState('running');
    this.requestFrame();
  }

  stop(): void {
    if (this.stateValue === 'stopped') return;
    this.setState('stopped');
    this.cancelFrame();
    this.resumeOnShow = false;
  }

  /**
   * 手动推进一帧（Headless / 测试 / AI 步进调试）。
   *
   * 不经过平台帧调度。**不要与真实平台的帧回调混用**，否则会重复推进。
   */
  step(nowMs?: number): void {
    if (this.stateValue === 'created' || this.stateValue === 'stopped') {
      throw new EngineError('INVALID_STATE', `cannot step engine in state "${this.stateValue}"`, {
        hint: '先调用 start()，或在 paused 状态下步进调试',
      });
    }

    const timeMs = nowMs ?? this.platform.clock.now();
    try {
      this.tick(timeMs);
    } catch (err) {
      const error = toEngineError(err);
      this.events.emit('error', { error });
      throw error;
    }
  }

  /** 释放引擎持有的订阅与任务。 */
  dispose(): void {
    this.stop();
    this.disposables.dispose();
    this.scheduler.clear();
    this.events.clear();
  }

  private readonly onFrame = (timeMs: number): void => {
    this.frameHandle = null;
    if (this.stateValue !== 'running') return;

    try {
      this.tick(timeMs);
    } catch (err) {
      const error = toEngineError(err);
      this.events.emit('error', { error });
      this.logger.error('frame failed, engine paused', error.toJSON());
      // 单帧出错不静默吞掉：暂停引擎，避免带着坏状态继续跑
      this.pause();
      return;
    }

    if (this.stateValue === 'running') {
      this.requestFrame();
    }
  };

  private tick(timeMs: number): void {
    // 顺序：固定步进 + frame 阶段 Scheduler 任务 → 渲染回调 → frame 事件。
    // 渲染回调在逻辑更新之后执行；抛错按本帧失败处理（由 onFrame / step 上报）。
    this.loop.tick(timeMs);
    this.renderer?.render({
      frame: this.loop.frameCount,
      timeMs: this.loop.elapsedMs,
      deltaMs: this.loop.lastDeltaMs,
      platform: this.platform,
    });
    this.events.emit('frame', {
      frame: this.loop.frameCount,
      timeMs: this.loop.elapsedMs,
      deltaMs: this.loop.lastDeltaMs,
    });
  }

  private requestFrame(): void {
    if (this.frameHandle !== null) return;
    this.frameHandle = this.platform.frame.requestFrame(this.onFrame);
  }

  private cancelFrame(): void {
    if (this.frameHandle === null) return;
    this.platform.frame.cancelFrame(this.frameHandle);
    this.frameHandle = null;
  }

  private setState(next: EngineState): void {
    const previous = this.stateValue;
    if (previous === next) return;
    this.stateValue = next;
    this.events.emit('stateChanged', { from: previous, to: next });
    this.logger.debug('engine state changed', { from: previous, to: next });
  }
}

function toEngineError(err: unknown): EngineError {
  if (isEngineError(err)) return err;
  if (err instanceof Error) {
    return new EngineError('INTERNAL', err.message, { cause: err });
  }
  return new EngineError('INTERNAL', String(err), { cause: err });
}
