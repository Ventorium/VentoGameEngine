/**
 * AdState：幂等广告态控制器。
 *
 * 语义（ADR-0012 §6.2 / 08-platform-services §5）：
 * - 广告展示期间必须挂起逻辑步进、静音、屏蔽输入，并且**幂等**——连续多次进入 /
 *   退出不会重复触发钩子；能承受"平台已经把我暂停了"的叠加；
 * - 输入屏蔽通过结构接口（`InputShieldTarget`）注入，例如 `@ventogame/input` 的
 *   `InputState`（实现 `setSuspended(suspended)` / `suspend()` / `resume()`）；
 * - 平台层音频接口没有全局静音能力，**不伪造平台能力**：本类只维护静音状态并调用
 *   调用方注入的 `AudioMuteHook`；真实音频管理器接入由调用方负责；
 * - 钩子异常被隔离（不上抛、不破坏广告态），通过 `onHookError` 回调交给调用方记录；
 * - `hidden` 表示平台生命周期不可见（autoLifecycle 开启时由 Engine 叠加）；有效静音
 *   = `active || hidden`，避免广告退出时在后台误恢复声音。
 */

import { EngineError } from '@ventogame/core';

/** 输入屏蔽目标（结构兼容 `InputState`）。 */
export interface InputShieldTarget {
  /** 推荐：幂等设置挂起态。 */
  setSuspended?(suspended: boolean): void;
  /** 与 `resume` 成对提供时的兼容入口。 */
  suspend?(): void;
  resume?(): void;
}

/** 音频静音钩子：可直接是函数，或实现 `setMuted(muted)` 的对象。 */
export type AudioMuteHook =
  | ((muted: boolean) => void)
  | { setMuted(muted: boolean): void };

export type AdStateHookSource = 'input-shield' | 'audio-mute';

export interface AdStateHookError {
  readonly source: AdStateHookSource;
  readonly error: unknown;
}

export interface AdStateOptions {
  readonly inputShield?: InputShieldTarget;
  readonly audioMute?: AudioMuteHook;
  /** 钩子抛错时回调（本身也受 try/catch 隔离）；用于记录日志，不影响状态切换。 */
  readonly onHookError?: (failure: AdStateHookError) => void;
}

function invalidArgument(message: string, path: string, hint: string): EngineError {
  return new EngineError('INVALID_ARGUMENT', message, { details: { path }, hint });
}

function validateInputShield(target: unknown): InputShieldTarget | undefined {
  if (target === undefined) return undefined;
  if (typeof target !== 'object' || target === null) {
    throw invalidArgument(
      'inputShield must be an object with setSuspended() or suspend()/resume()',
      'inputShield',
      '传入 InputState，或实现 setSuspended(suspended) / suspend()+resume() 的对象',
    );
  }
  const candidate = target as Record<string, unknown>;
  if (candidate.setSuspended !== undefined && typeof candidate.setSuspended !== 'function') {
    throw invalidArgument(
      'inputShield.setSuspended must be a function',
      'inputShield.setSuspended',
      '使 setSuspended(suspended: boolean): void 可调用',
    );
  }
  if (candidate.suspend !== undefined && typeof candidate.suspend !== 'function') {
    throw invalidArgument(
      'inputShield.suspend must be a function',
      'inputShield.suspend',
      '使 suspend(): void 可调用，或改用 setSuspended(suspended)',
    );
  }
  if (candidate.resume !== undefined && typeof candidate.resume !== 'function') {
    throw invalidArgument(
      'inputShield.resume must be a function',
      'inputShield.resume',
      '使 resume(): void 可调用，或改用 setSuspended(suspended)',
    );
  }
  const hasSetSuspended = typeof candidate.setSuspended === 'function';
  const hasSuspendResume =
    typeof candidate.suspend === 'function' && typeof candidate.resume === 'function';
  if (!hasSetSuspended && !hasSuspendResume) {
    throw invalidArgument(
      'inputShield must provide setSuspended(suspended) or both suspend() and resume()',
      'inputShield',
      '传入 InputState，或实现 setSuspended(suspended) / suspend()+resume() 的对象',
    );
  }
  return target as InputShieldTarget;
}

function validateAudioMute(hook: unknown): AudioMuteHook | undefined {
  if (hook === undefined) return undefined;
  if (typeof hook === 'function') return hook as AudioMuteHook;
  if (typeof hook === 'object' && hook !== null) {
    const setMuted = (hook as Record<string, unknown>).setMuted;
    if (typeof setMuted === 'function') return hook as AudioMuteHook;
  }
  throw invalidArgument(
    'audioMute must be a function (muted: boolean) => void or an object with setMuted(muted)',
    'audioMute',
    '注入真实音频管理器的静音钩子；平台层没有全局静音 API，本类不伪造平台能力',
  );
}

/** 幂等广告态控制器（不依赖平台、不直接操作播放器）。 */
export class AdState {
  private activeValue = false;
  private hiddenValue = false;
  private shieldApplied = false;
  private muteApplied = false;
  private readonly inputShield: InputShieldTarget | undefined;
  private readonly audioMute: AudioMuteHook | undefined;
  private readonly onHookError: ((failure: AdStateHookError) => void) | undefined;

  constructor(options: AdStateOptions = {}) {
    if (typeof options !== 'object' || options === null) {
      throw invalidArgument('AdState options must be an object', 'options', '传入 AdStateOptions');
    }
    this.inputShield = validateInputShield(options.inputShield);
    this.audioMute = validateAudioMute(options.audioMute);
    this.onHookError = options.onHookError;
  }

  /** 当前是否处于广告态。 */
  get active(): boolean {
    return this.activeValue;
  }

  /** 输入是否处于屏蔽态（与广告态一致）。 */
  get inputShielded(): boolean {
    return this.activeValue;
  }

  /** 静音状态（广告态或平台不可见的叠加结果，逻辑值）。 */
  get audioMuted(): boolean {
    return this.muteApplied;
  }

  /** 平台是否被标记为不可见。 */
  get hidden(): boolean {
    return this.hiddenValue;
  }

  /** 进入广告态；已处于广告态时返回 false 且不重复调用任何钩子。 */
  enter(): boolean {
    if (this.activeValue) return false;
    this.activeValue = true;
    this.syncInputShield();
    this.syncAudioMute();
    return true;
  }

  /** 退出广告态；未处于广告态时返回 false 且不重复调用任何钩子。 */
  exit(): boolean {
    if (!this.activeValue) return false;
    this.activeValue = false;
    this.syncInputShield();
    this.syncAudioMute();
    return true;
  }

  /**
   * 叠加平台隐藏 / 可见状态：隐藏时静音（即使不在广告态），可见时仅当不在广告态才解除静音。
   * 幂等，仅在有效静音变化时调用钩子一次。
   */
  setHidden(hidden: boolean): void {
    if (typeof hidden !== 'boolean') {
      throw invalidArgument('hidden must be a boolean', 'hidden', '传入 true 表示不可见，false 表示可见');
    }
    if (this.hiddenValue === hidden) return;
    this.hiddenValue = hidden;
    this.syncAudioMute();
  }

  /**
   * 强制清理钩子状态（dispose）：退出广告态并撤销已应用的屏蔽 / 静音。
   * 幂等；不触发广告态变化事件。
   */
  dispose(): void {
    this.activeValue = false;
    this.hiddenValue = false;
    if (this.shieldApplied) {
      this.shieldApplied = false;
      this.callInputShield(false);
    }
    if (this.muteApplied) {
      this.muteApplied = false;
      this.callAudioMute(false);
    }
  }

  private desiredMuted(): boolean {
    return this.activeValue || this.hiddenValue;
  }

  private syncInputShield(): void {
    const desired = this.activeValue;
    if (desired === this.shieldApplied) return;
    this.shieldApplied = desired;
    this.callInputShield(desired);
  }

  private syncAudioMute(): void {
    const desired = this.desiredMuted();
    if (desired === this.muteApplied) return;
    this.muteApplied = desired;
    this.callAudioMute(desired);
  }

  private callInputShield(suspended: boolean): void {
    const target = this.inputShield;
    if (target === undefined) return;
    try {
      if (typeof target.setSuspended === 'function') {
        target.setSuspended(suspended);
      } else if (suspended) {
        target.suspend?.();
      } else {
        target.resume?.();
      }
    } catch (error) {
      this.reportHookError('input-shield', error);
    }
  }

  private callAudioMute(muted: boolean): void {
    const hook = this.audioMute;
    if (hook === undefined) return;
    try {
      if (typeof hook === 'function') {
        hook(muted);
      } else {
        hook.setMuted(muted);
      }
    } catch (error) {
      this.reportHookError('audio-mute', error);
    }
  }

  private reportHookError(source: AdStateHookSource, error: unknown): void {
    try {
      this.onHookError?.({ source, error });
    } catch {
      // 记录回调本身出错也不得破坏广告态
    }
  }
}
