/**
 * WeChat 音频实现（AudioPlatform 双轨：流式 / 缓冲 + 解码）。
 *
 * 镜像核实：
 * - 流式：`createInnerAudioContext()` → `InnerAudioContext`（`src` / `volume` / `loop` /
 *   `play()` / `pause()` / `stop()` / `destroy()` / `onError()` / `offError()`）；
 * - 缓冲：`createWebAudioContext()`（基础库 ≥ 2.19.0）→ `createBufferSource()` /
 *   `createGain()` / `destination` / `decodeAudioData(data, success, error)` /
 *   `resume()` / `close()`；
 * - 平台文档：Android 最多同时播放 10 个音频；iOS 高性能模式不支持
 *   `useWebAudioImplement`；iOS 17.5+ 高性能模式退后台后 WebAudio 需销毁重建；
 *   基础库 ≥ 2.25.3 创建 WebAudioContext 后建议主动 `resume()` 一次。
 *
 * 能力如实：
 * - 流式能力由 runtime 是否提供 `createInnerAudioContext` 决定（首次 `createStreamPlayer`
 *   时才调用工厂，不实例化 InnerAudioContext）；
 * - WebAudio 能力在构造时通过 `createWebAudioContext()` **探测一次并复用该上下文**：
 *   工厂缺失 / 抛错 / 返回非法对象时降级为不可用（不阻断平台构造，兼容 iOS 高性能模式
 *   不支持 WebAudio 的场景）；`bufferPlayback` 需同时具备 `destination` +
 *   `createBufferSource` + `createGain`，`decode` 需具备 `decodeAudioData`；
 * - 只有流式能力时 `maxConcurrentVoices` 为 0（无可用的缓冲 voice 预算）；
 *   缓冲播放可用时默认 10（官方 Android 上限；可由 `maxConcurrentVoices` 覆盖）；
 * - 上下文缺少必需方法时对应调用抛 `CAPABILITY_UNAVAILABLE`，不伪造播放器。
 *
 * 已知限制（待真机验证）：
 * - 不自动处理 iOS 高性能模式 `useWebAudioImplement` 降级、iOS 17.5+ 退后台重建、
 *   音频中断恢复、voice 池抢占（由 Runtime 层负责）；
 * - `createWebAudioContext()` 创建后尽力调用一次 `resume()`，拒绝/异常不阻断上下文创建；
 * - 流式播放器 `play()` 的异步错误通过 `onError` 记录到 `lastError` 并回退状态到 idle。
 */

import { EngineError } from '@ventogame/core';

import type {
  AudioBufferLike,
  AudioBufferPlayer,
  AudioCapabilities,
  AudioPlatform,
  AudioPlaybackState,
  AudioStreamPlayer,
} from '@ventogame/platform';

import {
  assertAudioBufferLike,
  capabilityUnavailable,
  describeValue,
  errorMessage,
  isArrayBufferLike,
  isAudioBufferLike,
  isPromiseLike,
  isRecord,
  readFiniteNumber,
  validateAudioSource,
  validateLoop,
  validateVolume,
  wrapRuntimeError,
} from './internal';

import type {
  WeChatAudioBufferSourceLike,
  WeChatGainNodeLike,
  WeChatInnerAudioContextLike,
  WeChatInnerAudioErrorLike,
  WeChatRuntime,
  WeChatWebAudioContextLike,
} from './runtime';

/** 镜像音频指南：Android 最多同时播放 10 个音频；作为缓冲 voice 预算默认值。 */
const DEFAULT_WECHAT_MAX_CONCURRENT_VOICES = 10;

function wrapAudioError(
  operation: string,
  err: unknown,
  details?: Readonly<Record<string, unknown>>,
): EngineError {
  if (err instanceof EngineError) return err;
  return new EngineError('INTERNAL', `wechat audio ${operation} failed: ${errorMessage(err)}`, {
    cause: err,
    ...(details === undefined ? {} : { details }),
    hint: '平台原生音频调用失败；检查音频地址、格式、音量与设备状态',
  });
}

function isInnerAudioContextLike(value: unknown): value is WeChatInnerAudioContextLike {
  return (
    isRecord(value) &&
    typeof value.play === 'function' &&
    typeof value.pause === 'function' &&
    typeof value.stop === 'function'
  );
}

function isBufferSourceLike(value: unknown): value is WeChatAudioBufferSourceLike {
  return (
    isRecord(value) &&
    typeof value.connect === 'function' &&
    typeof value.start === 'function' &&
    typeof value.stop === 'function'
  );
}

function isGainNodeLike(value: unknown): value is WeChatGainNodeLike {
  return (
    isRecord(value) &&
    isRecord(value.gain) &&
    typeof value.gain.value === 'number' &&
    typeof value.connect === 'function'
  );
}

function normalizeMaxConcurrentVoices(
  value: number | undefined,
  bufferPlayback: boolean,
): number {
  if (value !== undefined) {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
      throw new EngineError('INVALID_ARGUMENT', 'audio.maxConcurrentVoices must be a positive integer', {
        details: { maxConcurrentVoices: value },
        hint: '省略以在缓冲播放可用时使用默认值 10；传入 >= 1 的安全整数',
      });
    }
  }
  if (!bufferPlayback) return 0;
  return value ?? DEFAULT_WECHAT_MAX_CONCURRENT_VOICES;
}

interface WebAudioProbeResult {
  readonly context: WeChatWebAudioContextLike | null;
  readonly webAudio: boolean;
  readonly bufferPlayback: boolean;
  readonly decode: boolean;
}

/**
 * 构造时一次性探测 WebAudio 工厂并缓存可用上下文。
 *
 * 失败（工厂抛错 / 返回非对象 / 缺少 WebAudio 基本方法）一律降级为不可用，
 * 不向上抛错阻断平台创建；后续调用按 `capabilities` 报 `CAPABILITY_UNAVAILABLE`。
 */
function probeWebAudio(runtime: WeChatRuntime): WebAudioProbeResult {
  const factory = runtime.createWebAudioContext;
  if (typeof factory !== 'function') {
    return { context: null, webAudio: false, bufferPlayback: false, decode: false };
  }
  let raw: unknown;
  try {
    raw = factory.call(runtime);
  } catch {
    return { context: null, webAudio: false, bufferPlayback: false, decode: false };
  }
  if (!isRecord(raw)) {
    return { context: null, webAudio: false, bufferPlayback: false, decode: false };
  }
  const ctx = raw as unknown as WeChatWebAudioContextLike;
  const bufferPlayback =
    ctx.destination !== undefined &&
    ctx.destination !== null &&
    typeof ctx.createBufferSource === 'function' &&
    typeof ctx.createGain === 'function';
  const decode = typeof ctx.decodeAudioData === 'function';
  const webAudio = bufferPlayback || decode;
  if (!webAudio) {
    return { context: null, webAudio: false, bufferPlayback: false, decode: false };
  }
  if (typeof ctx.resume === 'function') {
    try {
      const result = ctx.resume();
      if (isPromiseLike(result)) {
        Promise.resolve(result).then(
          () => undefined,
          () => undefined,
        );
      }
    } catch {
      // 平台可能在缺少用户手势时拒绝 resume；镜像建议基础库 ≥ 2.25.3 主动调用一次，
      // 这里尽力而为，不阻断上下文探测。
    }
  }
  return { context: ctx, webAudio, bufferPlayback, decode };
}

class WeChatAudioStreamPlayer implements AudioStreamPlayer {
  private playbackState: AudioPlaybackState = 'idle';
  private disposedFlag = false;
  private volume = 1;
  private loop = false;
  private lastErrorValue: EngineError | null = null;
  private currentSrc: string | null = null;
  private playToken = 0;
  private errorListener: ((res: WeChatInnerAudioErrorLike) => void) | null = null;

  constructor(
    private readonly raw: WeChatInnerAudioContextLike,
    private readonly onDispose: (() => void) | null,
  ) {
    if (typeof raw.onError === 'function') {
      const listener = (res: WeChatInnerAudioErrorLike): void => {
        this.handleRawError(res);
      };
      try {
        raw.onError(listener);
        this.errorListener = listener;
      } catch (err) {
        throw wrapAudioError('onError registration', err);
      }
    }
  }

  get state(): AudioPlaybackState {
    return this.playbackState;
  }

  get disposed(): boolean {
    return this.disposedFlag;
  }

  get lastError(): EngineError | null {
    return this.lastErrorValue;
  }

  play(src: string): void {
    this.assertNotDisposed('play');
    validateAudioSource(src);
    this.lastErrorValue = null;
    this.currentSrc = src;
    const token = this.playToken + 1;
    this.playToken = token;
    let result: unknown;
    try {
      this.raw.src = src;
      this.raw.volume = this.volume;
      this.raw.loop = this.loop;
      result = this.raw.play();
    } catch (err) {
      throw wrapAudioError('stream playback', err, { src });
    }
    this.playbackState = 'playing';
    if (isPromiseLike(result)) {
      // 兼容部分 fake / 未来平台让 play() 返回 Promise 的形态：拒绝时记录 lastError
      // 并回退 idle；只接受当前这次 play 的结果，避免旧 play 覆盖更新的 play。
      Promise.resolve(result).then(
        () => undefined,
        (err: unknown) => {
          if (this.disposedFlag || token !== this.playToken) return;
          this.recordPlayError(err, src);
        },
      );
    }
  }

  pause(): void {
    this.assertNotDisposed('pause');
    try {
      this.raw.pause();
    } catch (err) {
      throw wrapAudioError('pause', err);
    }
    if (this.playbackState === 'playing') this.playbackState = 'paused';
  }

  stop(): void {
    this.assertNotDisposed('stop');
    try {
      this.raw.stop();
    } catch (err) {
      throw wrapAudioError('stop', err);
    }
    this.playbackState = 'stopped';
  }

  setVolume(volume: number): void {
    this.assertNotDisposed('setVolume');
    validateVolume(volume);
    this.volume = volume;
    try {
      this.raw.volume = volume;
    } catch (err) {
      throw wrapAudioError('setVolume', err, { volume });
    }
  }

  setLoop(loop: boolean): void {
    this.assertNotDisposed('setLoop');
    validateLoop(loop);
    this.loop = loop;
    try {
      this.raw.loop = loop;
    } catch (err) {
      throw wrapAudioError('setLoop', err, { loop });
    }
  }

  dispose(): void {
    if (this.disposedFlag) return;
    this.disposedFlag = true;
    this.playbackState = 'disposed';
    this.onDispose?.();
    let firstError: EngineError | null = null;

    const listener = this.errorListener;
    this.errorListener = null;
    if (listener !== null && typeof this.raw.offError === 'function') {
      try {
        this.raw.offError(listener);
      } catch (err) {
        firstError ??= wrapAudioError('offError', err);
      }
    }
    try {
      this.raw.stop();
    } catch (err) {
      firstError ??= wrapAudioError('stream stop', err);
    }
    if (typeof this.raw.destroy === 'function') {
      try {
        this.raw.destroy();
      } catch (err) {
        firstError ??= wrapAudioError('destroy', err);
      }
    }
    if (firstError !== null) throw firstError;
  }

  private handleRawError(res: unknown): void {
    if (this.disposedFlag) return;
    const record = isRecord(res) ? res : {};
    const errMsg = typeof record.errMsg === 'string' ? record.errMsg : 'unknown error';
    const errCode = readFiniteNumber(record.errCode);
    this.lastErrorValue = new EngineError('INTERNAL', `wechat audio playback failed: ${errMsg}`, {
      details: {
        errMsg,
        ...(errCode === null ? {} : { errCode }),
        ...(this.currentSrc === null ? {} : { src: this.currentSrc }),
      },
      hint: '检查音频地址、格式与网络状态；errCode 见 InnerAudioContext.onError（10001 系统 / 10002 网络 / 10003 文件 / 10004 格式 / -1 未知）',
    });
    if (this.playbackState === 'playing') this.playbackState = 'idle';
  }

  private recordPlayError(err: unknown, src: string): void {
    this.lastErrorValue = new EngineError(
      'INTERNAL',
      `wechat audio playback failed: ${errorMessage(err)}`,
      {
        cause: err,
        details: { src, errMsg: errorMessage(err) },
        hint: '检查音频地址、格式、自动播放限制与设备状态',
      },
    );
    if (this.playbackState === 'playing') this.playbackState = 'idle';
  }

  private assertNotDisposed(operation: string): void {
    if (this.disposedFlag) {
      throw new EngineError('INVALID_STATE', `audio stream player is disposed cannot ${operation}`, {
        hint: 'dispose 后播放器不可复用；需要播放新音频时调用 platform.audio.createStreamPlayer()',
      });
    }
  }
}

class WeChatAudioBufferPlayer implements AudioBufferPlayer {
  private playbackState: AudioPlaybackState = 'idle';
  private disposedFlag = false;
  private volume = 1;
  private loop = false;
  private source: WeChatAudioBufferSourceLike | null = null;
  private gain: WeChatGainNodeLike | null = null;

  constructor(
    private readonly getContext: () => WeChatWebAudioContextLike,
    private readonly onDispose: (() => void) | null,
  ) {}

  get state(): AudioPlaybackState {
    return this.playbackState;
  }

  get disposed(): boolean {
    return this.disposedFlag;
  }

  play(buffer: AudioBufferLike): void {
    this.assertNotDisposed('play');
    assertAudioBufferLike(buffer);
    this.playbackState = 'idle';
    const ctx = this.getContext();
    const createBufferSource = ctx.createBufferSource;
    const createGain = ctx.createGain;
    if (typeof createBufferSource !== 'function' || typeof createGain !== 'function') {
      throw capabilityUnavailable(
        'audio.bufferPlayback',
        'wechat WebAudioContext does not provide createBufferSource / createGain',
        '注入提供完整 WebAudioContext（createBufferSource / createGain / destination）的 runtime，或确认微信基础库 ≥ 2.19.0',
      );
    }
    try {
      const gain = this.ensureGain(ctx, createGain);
      this.releaseSource();
      const source = createBufferSource.call(ctx);
      if (!isBufferSourceLike(source)) {
        throw capabilityUnavailable(
          'audio.bufferPlayback',
          'wechat WebAudioContext.createBufferSource() did not return a usable buffer source',
          '检查 WebAudioContext 的 createBufferSource 返回值（需提供 connect / start / stop）',
        );
      }
      source.buffer = buffer;
      source.loop = this.loop;
      source.connect(gain);
      source.start();
      this.source = source;
      this.playbackState = 'playing';
    } catch (err) {
      throw wrapAudioError('buffer playback', err);
    }
  }

  stop(): void {
    this.assertNotDisposed('stop');
    try {
      this.releaseSource();
    } catch (err) {
      throw wrapAudioError('buffer stop', err);
    }
    this.playbackState = 'stopped';
  }

  setVolume(volume: number): void {
    this.assertNotDisposed('setVolume');
    validateVolume(volume);
    this.volume = volume;
    if (this.gain !== null) {
      try {
        this.gain.gain.value = volume;
      } catch (err) {
        throw wrapAudioError('setVolume', err, { volume });
      }
    }
  }

  setLoop(loop: boolean): void {
    this.assertNotDisposed('setLoop');
    validateLoop(loop);
    this.loop = loop;
    if (this.source !== null) {
      try {
        this.source.loop = loop;
      } catch (err) {
        throw wrapAudioError('setLoop', err, { loop });
      }
    }
  }

  dispose(): void {
    if (this.disposedFlag) return;
    this.disposedFlag = true;
    this.playbackState = 'disposed';
    this.onDispose?.();
    let firstError: EngineError | null = null;
    const source = this.source;
    this.source = null;
    const gain = this.gain;
    this.gain = null;
    if (source !== null) {
      try {
        source.stop();
      } catch (err) {
        firstError ??= wrapAudioError('buffer dispose stop', err);
      }
      if (typeof source.disconnect === 'function') {
        try {
          source.disconnect();
        } catch (err) {
          firstError ??= wrapAudioError('buffer dispose disconnect', err);
        }
      }
    }
    if (gain !== null && typeof gain.disconnect === 'function') {
      try {
        gain.disconnect();
      } catch (err) {
        firstError ??= wrapAudioError('gain dispose disconnect', err);
      }
    }
    if (firstError !== null) throw firstError;
  }

  private ensureGain(
    ctx: WeChatWebAudioContextLike,
    createGain: () => WeChatGainNodeLike,
  ): WeChatGainNodeLike {
    if (this.gain !== null) return this.gain;
    if (ctx.destination === undefined || ctx.destination === null) {
      throw capabilityUnavailable(
        'audio.bufferPlayback',
        'wechat WebAudioContext has no destination node',
        '注入提供带 destination 的 WebAudioContext，或确认微信基础库 ≥ 2.19.0',
      );
    }
    const gain = createGain.call(ctx);
    if (!isGainNodeLike(gain)) {
      throw capabilityUnavailable(
        'audio.bufferPlayback',
        'wechat WebAudioContext.createGain() did not return a usable gain node',
        '检查 WebAudioContext 的 createGain 返回值（需提供 gain.value / connect）',
      );
    }
    gain.connect(ctx.destination);
    gain.gain.value = this.volume;
    this.gain = gain;
    return gain;
  }

  private releaseSource(): void {
    const source = this.source;
    if (source === null) return;
    this.source = null;
    try {
      source.stop();
    } finally {
      source.disconnect?.();
    }
  }

  private assertNotDisposed(operation: string): void {
    if (this.disposedFlag) {
      throw new EngineError('INVALID_STATE', `audio buffer player is disposed cannot ${operation}`, {
        hint: 'dispose 后播放器不可复用；需要播放新声音时调用 platform.audio.createBufferPlayer()',
      });
    }
  }
}

export class WeChatAudioPlatform implements AudioPlatform {
  readonly capabilities: AudioCapabilities;
  readonly maxConcurrentVoices: number;

  private readonly runtime: WeChatRuntime;
  private context: WeChatWebAudioContextLike | null = null;
  private readonly players = new Set<AudioStreamPlayer | AudioBufferPlayer>();
  private disposedFlag = false;

  constructor(runtime: WeChatRuntime, maxConcurrentVoicesOption?: number) {
    this.runtime = runtime;
    const streamPlayback = typeof runtime.createInnerAudioContext === 'function';
    const probe = probeWebAudio(runtime);
    this.context = probe.context;
    const maxConcurrentVoices = normalizeMaxConcurrentVoices(
      maxConcurrentVoicesOption,
      probe.bufferPlayback,
    );
    this.capabilities = Object.freeze({
      streamPlayback,
      bufferPlayback: probe.bufferPlayback,
      decode: probe.decode,
      webAudio: probe.webAudio,
      maxConcurrentVoices,
    });
    this.maxConcurrentVoices = maxConcurrentVoices;
  }

  get disposed(): boolean {
    return this.disposedFlag;
  }

  createStreamPlayer(): AudioStreamPlayer {
    this.assertNotDisposed('createStreamPlayer');
    if (!this.capabilities.streamPlayback) {
      throw capabilityUnavailable(
        'audio.streamPlayback',
        'wechat runtime does not provide createInnerAudioContext',
        '注入提供 createInnerAudioContext 的 WeChatRuntime（真实接入映射 createInnerAudioContext）',
      );
    }
    const factory = this.runtime.createInnerAudioContext;
    if (typeof factory !== 'function') {
      throw capabilityUnavailable(
        'audio.streamPlayback',
        'wechat runtime does not provide createInnerAudioContext',
        '注入提供 createInnerAudioContext 的 WeChatRuntime',
      );
    }
    let raw: unknown;
    try {
      raw = factory.call(this.runtime);
    } catch (err) {
      throw new EngineError('INTERNAL', `failed to create InnerAudioContext: ${errorMessage(err)}`, {
        cause: err,
        hint: '检查微信音频能力与数量限制；InnerAudioContext 不再使用时必须 destroy()',
      });
    }
    if (!isInnerAudioContextLike(raw)) {
      throw capabilityUnavailable(
        'audio.streamPlayback',
        'createInnerAudioContext() did not return an object with play / pause / stop',
        '检查注入的 createInnerAudioContext 返回值是否符合 InnerAudioContext 结构',
      );
    }
    let player: WeChatAudioStreamPlayer;
    player = new WeChatAudioStreamPlayer(raw, () => {
      this.players.delete(player);
    });
    this.players.add(player);
    return player;
  }

  createBufferPlayer(): AudioBufferPlayer {
    this.assertNotDisposed('createBufferPlayer');
    if (!this.capabilities.bufferPlayback) {
      const hasFactory = typeof this.runtime.createWebAudioContext === 'function';
      throw capabilityUnavailable(
        'audio.bufferPlayback',
        hasFactory
          ? 'wechat WebAudioContext is unusable for buffer playback (missing destination / createBufferSource / createGain)'
          : 'wechat runtime does not provide createWebAudioContext',
        hasFactory
          ? '检查 WebAudioContext 是否提供 destination / createBufferSource / createGain；iOS 高性能模式不支持 WebAudio'
          : '注入提供 createWebAudioContext 的 WeChatRuntime（真实接入映射 createWebAudioContext，基础库 ≥ 2.19.0）',
      );
    }
    let player: WeChatAudioBufferPlayer;
    player = new WeChatAudioBufferPlayer(
      () => this.requireWebAudioContext(),
      () => {
        this.players.delete(player);
      },
    );
    this.players.add(player);
    return player;
  }

  async decodeAudioData(data: ArrayBuffer): Promise<AudioBufferLike> {
    this.assertNotDisposed('decodeAudioData');
    if (!this.capabilities.decode) {
      const hasFactory = typeof this.runtime.createWebAudioContext === 'function';
      throw capabilityUnavailable(
        'audio.decode',
        hasFactory
          ? 'wechat WebAudioContext does not provide decodeAudioData'
          : 'wechat runtime does not provide WebAudioContext audio decoding',
        hasFactory
          ? '检查 createWebAudioContext() 返回对象是否提供 decodeAudioData；或确认微信基础库 ≥ 2.19.0'
          : '注入提供 createWebAudioContext 的 WeChatRuntime（真实接入映射 createWebAudioContext）',
      );
    }
    if (!isArrayBufferLike(data)) {
      throw new EngineError('INVALID_ARGUMENT', 'audio data must be an ArrayBuffer', {
        details: { received: describeValue(data) },
        hint: '传入通过 network / fs 读取的完整 ArrayBuffer',
      });
    }
    if (data.byteLength === 0) {
      throw new EngineError('INVALID_ARGUMENT', 'audio data must not be an empty ArrayBuffer', {
        details: { byteLength: 0 },
        hint: '读取音频文件完整内容后再解码',
      });
    }
    const ctx = this.requireWebAudioContext();
    const decoder = ctx.decodeAudioData;
    if (typeof decoder !== 'function') {
      throw capabilityUnavailable(
        'audio.decode',
        'wechat WebAudioContext does not provide decodeAudioData',
        '注入提供完整 WebAudioContext（decodeAudioData）的 runtime，或确认微信基础库 ≥ 2.19.0',
      );
    }
    let buffer: unknown;
    try {
      buffer = await new Promise<unknown>((resolve, reject) => {
        let settled = false;
        const onSuccess = (value: unknown): void => {
          if (settled) return;
          settled = true;
          resolve(value);
        };
        const onError = (error: unknown): void => {
          if (settled) return;
          settled = true;
          reject(error);
        };
        let returned: unknown;
        try {
          returned = decoder.call(ctx, data, onSuccess, onError);
        } catch (err) {
          onError(err);
          return;
        }
        if (isPromiseLike(returned)) {
          Promise.resolve(returned).then(onSuccess, onError);
        } else if (returned !== undefined && returned !== null) {
          onSuccess(returned);
        }
      });
    } catch (err) {
      if (err instanceof EngineError) throw err;
      throw new EngineError('INTERNAL', `wechat audio decode failed: ${errorMessage(err)}`, {
        cause: err,
        details: { byteLength: data.byteLength },
        hint: '检查音频格式是否受当前平台支持，或数据是否完整；core 暂无音频解码专用错误码，映射为 INTERNAL',
      });
    }
    if (!isAudioBufferLike(buffer)) {
      throw new EngineError('INTERNAL', 'decodeAudioData returned an invalid audio buffer', {
        details: { result: describeValue(buffer) },
        hint: 'decodeAudioData 必须返回带 sampleRate / numberOfChannels / duration / length 的 AudioBuffer',
      });
    }
    return buffer;
  }

  dispose(): void {
    if (this.disposedFlag) return;
    this.disposedFlag = true;
    const players = [...this.players];
    this.players.clear();
    let firstError: EngineError | null = null;
    for (const player of players) {
      try {
        player.dispose();
      } catch (err) {
        firstError ??= err instanceof EngineError ? err : wrapRuntimeError('audio player dispose', err);
      }
    }
    const ctx = this.context;
    this.context = null;
    if (ctx !== null && typeof ctx.close === 'function') {
      try {
        const result = ctx.close();
        if (isPromiseLike(result)) {
          Promise.resolve(result).then(
            () => undefined,
            () => undefined,
          );
        }
      } catch (err) {
        firstError ??= wrapAudioError('close context', err);
      }
    }
    if (firstError !== null) throw firstError;
  }

  private requireWebAudioContext(): WeChatWebAudioContextLike {
    if (this.context !== null) return this.context;
    throw capabilityUnavailable(
      'audio.webAudio',
      'wechat runtime does not provide a usable WebAudioContext',
      '注入提供 createWebAudioContext 且返回带 destination / createBufferSource / createGain / decodeAudioData 的 WeChatRuntime（基础库 ≥ 2.19.0）；iOS 高性能模式不支持 WebAudio',
    );
  }

  private assertNotDisposed(operation: string): void {
    if (this.disposedFlag) {
      throw new EngineError('INVALID_STATE', `wechat audio platform is disposed cannot ${operation}`, {
        hint: '平台 dispose 后不可复用；创建新的 WeChatPlatform 实例',
      });
    }
  }
}
