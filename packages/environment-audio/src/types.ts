/**
 * `@ventogame/environment-audio` 公共类型。
 *
 * 环绕音频导演只消费 `@ventogame/environment` 的纯数据音频计划，并经由
 * `@ventogame/platform` 的 `AudioPlatform` / `AudioStreamPlayer` 接口驱动播放器；
 * 不实现任何音频后端、不直接触碰平台原生 API。
 */

import type { EngineError } from '@ventogame/core';
import type { EnvironmentAudioLayerId, EnvironmentController } from '@ventogame/environment';
import type { AudioPlaybackState, AudioPlatform, AudioStreamPlayer } from '@ventogame/platform';

/** 按层声明的音频源：只配置需要的层，未配置的层不会创建播放器。 */
export type EnvironmentAudioSourceMap = Partial<Record<EnvironmentAudioLayerId, string>>;

/** 显式层音源条目（与 `sources` 二选一）。 */
export interface EnvironmentAudioLayerSource {
  readonly layer: EnvironmentAudioLayerId;
  readonly src: string;
}

/** 错误操作类型（同步抛错被捕获记录或能力缺失传播时用于诊断）。 */
export type EnvironmentAudioErrorOperation =
  | 'create-player'
  | 'set-loop'
  | 'set-volume'
  | 'play'
  | 'stop'
  | 'dispose-player'
  | 'subscribe'
  | 'unsubscribe'
  | 'sync';

/** 导演错误事件：`onError` 回调与导演 `lastError` 使用。 */
export interface EnvironmentAudioErrorEvent {
  /** 出错的层；导演级错误（如订阅回调）为 `null`。 */
  readonly layer: EnvironmentAudioLayerId | null;
  readonly operation: EnvironmentAudioErrorOperation;
  /** 归一化后的 `EngineError`（原始错误若为 `EngineError` 则保持同一实例）。 */
  readonly error: EngineError;
}

/** 同步结果中记录的层级同步抛错（`layer` 必非空）。 */
export interface EnvironmentAudioLayerError extends EnvironmentAudioErrorEvent {
  readonly layer: EnvironmentAudioLayerId;
}

/** `EnvironmentAudioDirector` 构造选项。 */
export interface EnvironmentAudioDirectorOptions {
  /** 环境控制器（由调用方推进时间，导演不调用 `update`、不拥有 controller）。 */
  readonly controller: EnvironmentController;
  /** 平台音频抽象；要求 `capabilities.streamPlayback === true`，否则构造抛 `CAPABILITY_UNAVAILABLE`。 */
  readonly audio: AudioPlatform;
  /** 层 -> 非空音频源字符串；与 `layers` 互斥。未配置的层不创建播放器。 */
  readonly sources?: EnvironmentAudioSourceMap;
  /** 显式层音源列表；与 `sources` 互斥，不允许重复层。 */
  readonly layers?: readonly EnvironmentAudioLayerSource[];
  /**
   * 应用层的同时活动层上限（可选，整数 >= 1；默认 6，即不做额外限制）。
   *
   * 这是应用层策略上限，**不是平台硬上限**。`AudioPlatform` 的
   * `maxConcurrentVoices` 是缓冲 voice 预算，流式播放器不受它约束，导演不读取、不比较它。
   */
  readonly maxActiveLayers?: number;
  /** 额外的全局增益乘数（有限数 0..1，默认 1）；最终音量 = plan.masterGain * layer.gain * masterGain。 */
  readonly masterGain?: number;
  /** 是否自动同步：默认 `true`（构造后立即同步一次并订阅 controller）；`false` 时仅显式 `sync()`。 */
  readonly autoSync?: boolean;
  /** 自定义流式播放器工厂；省略时使用 `audio.createStreamPlayer()`。 */
  readonly createPlayer?: () => AudioStreamPlayer;
  /** 错误回调（不得抛出，抛出会被隔离）；每项同步层错误与 async play 错误都会通知。 */
  readonly onError?: (event: EnvironmentAudioErrorEvent) => void;
}

/** 同步结果中的单层快照（按固定 `ENVIRONMENT_AUDIO_LAYER_ORDER` 排列）。 */
export interface EnvironmentAudioLayerState {
  readonly id: EnvironmentAudioLayerId;
  /** 环境音频计划中的层增益（0..1）。 */
  readonly gain: number;
  /** 该层有效目标音量 = plan.masterGain * gain * director.masterGain（0..1）。 */
  readonly volume: number;
  /** 是否配置了非空音源。 */
  readonly configured: boolean;
  /** 同步结束时播放器是否处于 `playing` 状态。 */
  readonly active: boolean;
  /** 是否为该层创建过流式播放器（停止后仍保留复用）。 */
  readonly playerCreated: boolean;
  /** 播放器状态；未创建播放器时为 `null`。 */
  readonly playerState: AudioPlaybackState | null;
}

/** 一次 `sync()` / `setMasterGain()` 的结果快照（冻结、确定性）。 */
export interface EnvironmentAudioSyncResult {
  /**
   * 本次调用是否实际执行了同步：环境版本变化、首次同步、或 `masterGain` 改变时为 `true`；
   * 版本与全局增益均未变化时返回缓存的未变化结果（`changed: false`）。
   */
  readonly changed: boolean;
  /** 本次同步对应的 `controller.uniformVersion`。 */
  readonly uniformVersion: number;
  /** 固定 6 层的状态快照（`clear, night, rain, snow, fog, wind` 顺序）。 */
  readonly layers: readonly EnvironmentAudioLayerState[];
  /** 同步结束时处于 `playing` 的层（固定顺序）。 */
  readonly activeLayers: readonly EnvironmentAudioLayerId[];
  /** 计划增益 > 0 但未配置音源的层（固定顺序）；不算错误，也不创建播放器。 */
  readonly unconfiguredLayers: readonly EnvironmentAudioLayerId[];
  /** 本次同步新创建的播放器数量。 */
  readonly createdPlayers: number;
  /** 本次同步尝试调用 `setVolume` 的次数（含抛错尝试）。 */
  readonly volumeUpdates: number;
  /** 本次同步尝试调用 `play` 的次数（含抛错尝试）。 */
  readonly playCalls: number;
  /** 本次同步尝试调用 `stop` 的次数（含抛错尝试）。 */
  readonly stopCalls: number;
  /** `play()` 后或活动层上观察到的 `player.lastError` 消息（按层）。 */
  readonly playErrors: Readonly<Partial<Record<EnvironmentAudioLayerId, string>>>;
  /** 本次同步捕获到的层级同步抛错（不中断其他层、不向订阅回调外抛）。 */
  readonly layerErrors: readonly EnvironmentAudioLayerError[];
}
