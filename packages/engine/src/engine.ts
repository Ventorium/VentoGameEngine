/**
 * Engine：把平台、调度器、主循环、场景管理器接在一起。
 *
 * 生命周期：`created → running ⇄ paused → stopped`。
 *
 * 商业化运行时基础（P4，ADR-0012 §6 / 08-platform-services §5）：
 * - **AdState**：`enterAdState()` / `exitAdState()` 幂等挂起主循环、屏蔽输入、静音，
 *   与平台 onHide/onShow 叠加；`state` 仍表示逻辑运行态，广告态是正交的 `adActive`；
 * - **渠道生命周期上报**：可注入结构兼容 `GameplayStateService` 的 `gameplayState` sink，
 *   在主循环可玩状态切换点上报 `gameplayStart/Stop`，并显式提供 loading / happyTime 入口；
 *   与广告 API 完全独立，Engine 不依赖 `@ventogame/platform-services`。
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

import { AdState, type AudioMuteHook, type InputShieldTarget } from './ad-state';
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

/**
 * 渠道通用生命周期上报 sink。
 *
 * 与 `GameplayStateService` 结构兼容（全部方法可选、同步 `void`、不抛错），
 * 但本包不依赖 `@ventogame/platform-services`。
 */
export interface GameplayStateSink {
  loadingStart?(): void;
  loadingStop?(): void;
  gameplayStart?(): void;
  gameplayStop?(): void;
  happyTime?(): void;
}

export interface AdStateChangedEvent {
  readonly active: boolean;
  readonly previous: boolean;
}

export interface EngineEvents {
  frame: { readonly frame: number; readonly timeMs: number; readonly deltaMs: number };
  stateChanged: { readonly from: EngineState; readonly to: EngineState };
  adStateChanged: AdStateChangedEvent;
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
  /** 广告态期间屏蔽输入的目标（结构兼容 `InputState`）。 */
  readonly inputShield?: InputShieldTarget;
  /** 音频静音钩子；平台层没有全局静音 API，由调用方注入真实音频管理器。 */
  readonly audioMute?: AudioMuteHook;
  /** 渠道通用生命周期上报 sink（结构兼容 `GameplayStateService`）。 */
  readonly gameplayState?: GameplayStateSink;
}

const GAMEPLAY_HOOK_NAMES = [
  'loadingStart',
  'loadingStop',
  'gameplayStart',
  'gameplayStop',
  'happyTime',
] as const;

type GameplayHookName = (typeof GAMEPLAY_HOOK_NAMES)[number];

function validateGameplayStateSink(sink: unknown): GameplayStateSink | undefined {
  if (sink === undefined) return undefined;
  if (typeof sink !== 'object' || sink === null) {
    throw new EngineError('INVALID_ARGUMENT', 'gameplayState must be an object', {
      details: { path: 'gameplayState' },
      hint: '传入实现 loadingStart/loadingStop/gameplayStart/gameplayStop/happyTime 可选方法的对象',
    });
  }
  const record = sink as Record<string, unknown>;
  for (const name of GAMEPLAY_HOOK_NAMES) {
    const value = record[name];
    if (value !== undefined && typeof value !== 'function') {
      throw new EngineError('INVALID_ARGUMENT', `gameplayState.${name} must be a function`, {
        details: { path: `gameplayState.${name}`, value: typeof value },
        hint: '每个上报方法都是可选的；提供时必须是函数',
      });
    }
  }
  return sink as GameplayStateSink;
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
  private readonly adState: AdState;
  private readonly gameplayState: GameplayStateSink | undefined;
  private readonly autoLifecycle: boolean;
  private stateValue: EngineState = 'created';
  private frameHandle: number | null = null;
  private resumeOnShow = false;
  private visibleValue = true;
  private gameplayActive = false;
  private loadingActive = false;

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
    this.autoLifecycle = options.autoLifecycle ?? true;
    this.gameplayState = validateGameplayStateSink(options.gameplayState);
    this.adState = new AdState({
      ...(options.inputShield === undefined ? {} : { inputShield: options.inputShield }),
      ...(options.audioMute === undefined ? {} : { audioMute: options.audioMute }),
      onHookError: (failure) => {
        this.logger.warn('ad-state hook failed', {
          source: failure.source,
          error: failure.error instanceof Error ? failure.error.message : String(failure.error),
        });
      },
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

    // 始终跟踪平台可见性（供广告态叠加与测试模拟）；是否自动暂停/恢复由 autoLifecycle 决定。
    this.disposables.addFn(
      this.platform.lifecycle.onHide(() => {
        this.visibleValue = false;
        this.adState.setHidden(this.autoLifecycle);
        if (!this.autoLifecycle) return;
        if (this.stateValue === 'running') {
          this.resumeOnShow = true;
          this.pause();
        }
      }),
    );
    this.disposables.addFn(
      this.platform.lifecycle.onShow(() => {
        this.visibleValue = true;
        this.adState.setHidden(false);
        if (!this.autoLifecycle) return;
        if (this.resumeOnShow) {
          this.resumeOnShow = false;
          this.resume();
        } else if (this.stateValue === 'running') {
          this.syncRuntime();
        }
      }),
    );
  }

  get state(): EngineState {
    return this.stateValue;
  }

  get stats(): FrameStats {
    return this.loop.stats;
  }

  /** 平台生命周期当前是否可见（onHide → false，onShow → true）。 */
  get visible(): boolean {
    return this.visibleValue;
  }

  /** 是否处于广告态。 */
  get adActive(): boolean {
    return this.adState.active;
  }

  /** 输入是否被广告态屏蔽（逻辑状态）。 */
  get inputShielded(): boolean {
    return this.adState.inputShielded;
  }

  /** 音频是否静音（广告态或 autoLifecycle 下平台不可见的叠加结果）。 */
  get audioMuted(): boolean {
    return this.adState.audioMuted;
  }

  /** 是否正在上报"可玩"（gameplayStart 已上报且尚未 gameplayStop）。 */
  get gameplayReported(): boolean {
    return this.gameplayActive;
  }

  start(): void {
    if (this.stateValue === 'running') return;
    if (this.stateValue === 'stopped') {
      throw new EngineError('INVALID_STATE', 'cannot start a stopped engine', {
        hint: '创建一个新的 Engine 实例',
      });
    }
    this.setState('running');
    this.syncRuntime();
  }

  pause(): void {
    if (this.stateValue !== 'running') return;
    this.setState('paused');
    this.cancelFrame();
    this.syncGameplay();
  }

  resume(): void {
    if (this.stateValue !== 'paused') return;
    this.setState('running');
    this.syncRuntime();
  }

  stop(): void {
    if (this.stateValue === 'stopped') return;
    this.setState('stopped');
    this.cancelFrame();
    this.resumeOnShow = false;
    this.syncGameplay();
  }

  /**
   * 进入广告态（幂等）。
   *
   * - 取消当前帧请求，广告态期间不步进 / 不渲染 / 不计帧；
   * - 屏蔽输入、静音（通过注入钩子各调用一次）；
   * - 若此前在游玩则上报 `gameplayStop()`；
   * - `state` 保持原值（例如仍为 `running`），是否恢复帧调度在退出时按最新状态决定。
   */
  enterAdState(): void {
    if (this.adState.active) return;
    this.cancelFrame();
    this.adState.enter();
    this.syncGameplay();
    this.emitAdStateChanged(true, false);
    this.logger.debug('engine entered ad state');
  }

  /**
   * 退出广告态（幂等）。
   *
   * 仅当引擎逻辑状态仍为 `running`、平台可见（autoLifecycle 开启时）且未再次进入广告态时
   * 才恢复帧调度与 `gameplayStart()`；若广告期间调用过 pause/stop，则按最新状态保持停止。
   */
  exitAdState(): void {
    if (!this.adState.active) return;
    this.adState.exit();
    this.syncRuntime();
    this.emitAdStateChanged(false, true);
    this.logger.debug('engine exited ad state');
  }

  /** 显式上报加载开始（幂等：已处于 loading 时不重复调用 sink）。 */
  reportLoadingStart(): void {
    if (this.loadingActive) return;
    this.loadingActive = true;
    this.callGameplayHook('loadingStart');
  }

  /** 显式上报加载结束（幂等：未处于 loading 时不调用 sink）。 */
  reportLoadingStop(): void {
    if (!this.loadingActive) return;
    this.loadingActive = false;
    this.callGameplayHook('loadingStop');
  }

  /** 上报欢乐时刻（事件型上报：每次显式调用都会转发给 sink，异常隔离）。 */
  notifyHappyTime(): void {
    this.callGameplayHook('happyTime');
  }

  /**
   * 手动推进一帧（Headless / 测试 / AI 步进调试）。
   *
   * 不经过平台帧调度。**不要与真实平台的帧回调混用**，否则会重复推进。
   * 广告态期间挂起逻辑步进：调用为空操作（不推进、不渲染、不计帧）。
   */
  step(nowMs?: number): void {
    if (this.stateValue === 'created' || this.stateValue === 'stopped') {
      throw new EngineError('INVALID_STATE', `cannot step engine in state "${this.stateValue}"`, {
        hint: '先调用 start()，或在 paused 状态下步进调试',
      });
    }
    if (this.adState.active) return;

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
    this.adState.dispose();
    this.loadingActive = false;
    this.gameplayActive = false;
    this.disposables.dispose();
    this.scheduler.clear();
    this.events.clear();
  }

  private readonly onFrame = (timeMs: number): void => {
    this.frameHandle = null;
    if (!this.shouldRun()) return;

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

    if (this.shouldRun()) {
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

  /** 当前是否真正可玩：逻辑 running、不在广告态、且未被平台隐藏（autoLifecycle 开启时）。 */
  private shouldRun(): boolean {
    return (
      this.stateValue === 'running' &&
      !this.adState.active &&
      (!this.autoLifecycle || this.visibleValue)
    );
  }

  private syncRuntime(): void {
    this.requestFrame();
    this.syncGameplay();
  }

  private syncGameplay(): void {
    const shouldPlay = this.shouldRun();
    if (shouldPlay === this.gameplayActive) return;
    if (shouldPlay) {
      this.gameplayActive = true;
      this.callGameplayHook('gameplayStart');
    } else {
      this.gameplayActive = false;
      this.callGameplayHook('gameplayStop');
    }
  }

  private callGameplayHook(name: GameplayHookName): void {
    const sink = this.gameplayState;
    if (sink === undefined) return;
    const fn = sink[name];
    if (typeof fn !== 'function') return;
    try {
      fn.call(sink);
    } catch (error) {
      this.logger.warn('gameplay-state hook failed', {
        method: name,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private emitAdStateChanged(active: boolean, previous: boolean): void {
    try {
      this.events.emit('adStateChanged', { active, previous });
    } catch (error) {
      this.logger.warn('adStateChanged listener failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private requestFrame(): void {
    if (!this.shouldRun()) return;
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
