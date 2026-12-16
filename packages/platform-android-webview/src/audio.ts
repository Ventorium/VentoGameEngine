/**
 * Android WebView 音频实现（AudioPlatform 双轨：流式 / 缓冲 + 解码）。
 *
 * 能力完全由注入页面 `page.audio` 工厂方法的存在性推导：
 * - `createStreamPlayer` → 流式播放（BGM / 长音频）；
 * - `createBufferPlayer` → 缓冲播放（短音效 voice）；
 * - `decodeAudioData` → 解码为 `AudioBufferLike`；
 * - `webAudio` 由胶水层如实声明（仅事实，不代表全部 WebAudio 图已适配）。
 *
 * 真实容器由页面胶水层把 WebView 页面的 WebAudio / 音频元素封装为这些工厂
 * （README 有映射说明）。适配器负责参数校验、状态机、音量 / 循环、异步播放
 * 失败记录、显式释放与 dispose 语义；不伪造能力：方法缺失即能力 false，
 * 对应调用抛 `CAPABILITY_UNAVAILABLE`。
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
  isAudioBufferPlayerLike,
  isAudioStreamLike,
  isPromiseLike,
  isRecord,
  validateAudioSource,
  validateLoop,
  validateOptionalPositiveInteger,
  validateVolume,
  wrapRuntimeError,
} from './internal';

import type {
  AndroidWebViewAudioBufferLike,
  AndroidWebViewAudioStreamLike,
  AndroidWebViewPageAudioLike,
  AndroidWebViewRuntime,
} from './runtime';

/** 缓冲播放可用时的引擎保守 voice 预算（不是 Android WebView 平台硬上限）。 */
export const DEFAULT_ANDROID_WEBVIEW_MAX_CONCURRENT_VOICES = 16;

function wrapAudioError(
  operation: string,
  err: unknown,
  details?: Readonly<Record<string, unknown>>,
): EngineError {
  if (err instanceof EngineError) return err;
  return new EngineError('INTERNAL', `android webview audio ${operation} failed: ${errorMessage(err)}`, {
    cause: err,
    ...(details === undefined ? {} : { details }),
    hint: '检查页面音频胶水实现、音频设备状态、音频地址与格式',
  });
}

class AndroidWebViewAudioStreamPlayer implements AudioStreamPlayer {
  private playbackState: AudioPlaybackState = 'idle';
  private disposedFlag = false;
  private lastErrorValue: EngineError | null = null;
  private currentSrc: string | null = null;
  private playToken = 0;
  private errorListener: ((error: unknown) => void) | null = null;

  constructor(
    private readonly raw: AndroidWebViewAudioStreamLike,
    private readonly onDispose: (() => void) | null,
  ) {
    if (typeof raw.onError === 'function') {
      const listener = (error: unknown): void => {
        this.handleRawError(error);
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
      result = this.raw.play(src);
    } catch (err) {
      throw wrapAudioError('stream playback', err, { src });
    }
    this.playbackState = 'playing';
    if (isPromiseLike(result)) {
      // 异步播放拒绝无法同步返回：记录到 lastError 并回退状态；旧 play 的迟到拒绝不覆盖新 play。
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
    const setter = this.raw.setVolume;
    if (typeof setter !== 'function') {
      throw capabilityUnavailable(
        'audio.streamPlayback.setVolume',
        'injected stream player does not provide setVolume',
        '注入音频句柄需实现 setVolume(volume)，或在胶水层包装页面音频元素音量属性',
      );
    }
    try {
      setter.call(this.raw, volume);
    } catch (err) {
      throw wrapAudioError('setVolume', err, { volume });
    }
  }

  setLoop(loop: boolean): void {
    this.assertNotDisposed('setLoop');
    validateLoop(loop);
    const setter = this.raw.setLoop;
    if (typeof setter !== 'function') {
      throw capabilityUnavailable(
        'audio.streamPlayback.setLoop',
        'injected stream player does not provide setLoop',
        '注入音频句柄需实现 setLoop(loop)，或在胶水层包装页面音频元素循环属性',
      );
    }
    try {
      setter.call(this.raw, loop);
    } catch (err) {
      throw wrapAudioError('setLoop', err, { loop });
    }
  }

  dispose(): void {
    if (this.disposedFlag) return;
    this.disposedFlag = true;
    this.playbackState = 'disposed';
    this.playToken += 1;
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
    if (typeof this.raw.dispose === 'function') {
      try {
        this.raw.dispose();
      } catch (err) {
        firstError ??= wrapAudioError('stream dispose', err);
      }
    } else {
      try {
        this.raw.stop();
      } catch (err) {
        firstError ??= wrapAudioError('stream stop', err);
      }
    }
    if (firstError !== null) throw firstError;
  }

  private handleRawError(error: unknown): void {
    if (this.disposedFlag) return;
    const record = isRecord(error) ? error : {};
    const errMsg = typeof record.errMsg === 'string' ? record.errMsg : errorMessage(error);
    this.lastErrorValue = new EngineError('INTERNAL', `android webview audio playback failed: ${errMsg}`, {
      cause: error,
      details: {
        errMsg,
        ...(this.currentSrc === null ? {} : { src: this.currentSrc }),
      },
      hint: '检查音频地址、格式、自动播放策略与设备音频状态',
    });
    if (this.playbackState === 'playing') this.playbackState = 'idle';
  }

  private recordPlayError(err: unknown, src: string): void {
    const message = errorMessage(err);
    this.lastErrorValue = new EngineError('INTERNAL', `android webview audio playback failed: ${message}`, {
      cause: err,
      details: { src, errMsg: message },
      hint: '页面可能因自动播放策略或音频焦点拒绝播放；在用户手势后重试 play(src)',
    });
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

class AndroidWebViewAudioBufferPlayer implements AudioBufferPlayer {
  private playbackState: AudioPlaybackState = 'idle';
  private disposedFlag = false;

  constructor(
    private readonly raw: AndroidWebViewAudioBufferLike,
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
    try {
      this.raw.play(buffer);
    } catch (err) {
      throw wrapAudioError('buffer playback', err);
    }
    this.playbackState = 'playing';
  }

  stop(): void {
    this.assertNotDisposed('stop');
    try {
      this.raw.stop();
    } catch (err) {
      throw wrapAudioError('buffer stop', err);
    }
    this.playbackState = 'stopped';
  }

  setVolume(volume: number): void {
    this.assertNotDisposed('setVolume');
    validateVolume(volume);
    const setter = this.raw.setVolume;
    if (typeof setter !== 'function') {
      throw capabilityUnavailable(
        'audio.bufferPlayback.setVolume',
        'injected buffer player does not provide setVolume',
        '注入缓冲播放句柄需实现 setVolume(volume)，或在胶水层包装页面增益节点',
      );
    }
    try {
      setter.call(this.raw, volume);
    } catch (err) {
      throw wrapAudioError('setVolume', err, { volume });
    }
  }

  setLoop(loop: boolean): void {
    this.assertNotDisposed('setLoop');
    validateLoop(loop);
    const setter = this.raw.setLoop;
    if (typeof setter !== 'function') {
      throw capabilityUnavailable(
        'audio.bufferPlayback.setLoop',
        'injected buffer player does not provide setLoop',
        '注入缓冲播放句柄需实现 setLoop(loop)，或在胶水层包装页面缓冲源循环属性',
      );
    }
    try {
      setter.call(this.raw, loop);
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
    if (typeof this.raw.dispose === 'function') {
      try {
        this.raw.dispose();
      } catch (err) {
        firstError ??= wrapAudioError('buffer dispose', err);
      }
    } else {
      try {
        this.raw.stop();
      } catch (err) {
        firstError ??= wrapAudioError('buffer stop', err);
      }
    }
    if (firstError !== null) throw firstError;
  }

  private assertNotDisposed(operation: string): void {
    if (this.disposedFlag) {
      throw new EngineError('INVALID_STATE', `audio buffer player is disposed cannot ${operation}`, {
        hint: 'dispose 后播放器不可复用；需要播放新声音时调用 platform.audio.createBufferPlayer()',
      });
    }
  }
}

export class AndroidWebViewAudioPlatform implements AudioPlatform {
  readonly capabilities: AudioCapabilities;
  readonly maxConcurrentVoices: number;

  private readonly audio: AndroidWebViewPageAudioLike | null;
  private readonly players = new Set<AudioStreamPlayer | AudioBufferPlayer>();
  private disposedFlag = false;

  constructor(runtime: AndroidWebViewRuntime, maxConcurrentVoicesOption?: number) {
    this.audio = runtime.page?.audio ?? null;
    const audio = this.audio;
    const streamPlayback = audio !== null && typeof audio.createStreamPlayer === 'function';
    const bufferPlayback = audio !== null && typeof audio.createBufferPlayer === 'function';
    const decode = audio !== null && typeof audio.decodeAudioData === 'function';
    const webAudio = audio !== null && audio.webAudio === true;

    const option = validateOptionalPositiveInteger(
      maxConcurrentVoicesOption,
      'options.maxConcurrentVoices',
    );
    const pageVoices = validateOptionalPositiveInteger(
      audio?.maxConcurrentVoices,
      'runtime.page.audio.maxConcurrentVoices',
    );
    const voices = bufferPlayback
      ? (option ?? pageVoices ?? DEFAULT_ANDROID_WEBVIEW_MAX_CONCURRENT_VOICES)
      : 0;

    this.capabilities = Object.freeze({
      streamPlayback,
      bufferPlayback,
      decode,
      webAudio,
      maxConcurrentVoices: voices,
    });
    this.maxConcurrentVoices = voices;
  }

  get disposed(): boolean {
    return this.disposedFlag;
  }

  createStreamPlayer(): AudioStreamPlayer {
    this.assertNotDisposed('createStreamPlayer');
    const audio = this.audio;
    const factory = audio?.createStreamPlayer;
    if (!this.capabilities.streamPlayback || audio === null || typeof factory !== 'function') {
      throw capabilityUnavailable(
        'audio.streamPlayback',
        'android webview runtime.page.audio does not provide createStreamPlayer',
        '注入提供 page.audio.createStreamPlayer 的 AndroidWebViewRuntime（真实接入由胶水层包装页面音频元素）',
      );
    }
    let raw: unknown;
    try {
      raw = factory.call(audio);
    } catch (err) {
      throw new EngineError('INTERNAL', `failed to create stream player: ${errorMessage(err)}`, {
        cause: err,
        hint: '检查页面音频胶水实现与音频设备状态',
      });
    }
    if (!isAudioStreamLike(raw)) {
      throw capabilityUnavailable(
        'audio.streamPlayback',
        'page.audio.createStreamPlayer() did not return an object with play / pause / stop',
        'createStreamPlayer 必须返回带 play / pause / stop 方法的句柄',
      );
    }
    let player: AndroidWebViewAudioStreamPlayer;
    player = new AndroidWebViewAudioStreamPlayer(raw, () => {
      this.players.delete(player);
    });
    this.players.add(player);
    return player;
  }

  createBufferPlayer(): AudioBufferPlayer {
    this.assertNotDisposed('createBufferPlayer');
    const audio = this.audio;
    const factory = audio?.createBufferPlayer;
    if (!this.capabilities.bufferPlayback || audio === null || typeof factory !== 'function') {
      throw capabilityUnavailable(
        'audio.bufferPlayback',
        'android webview runtime.page.audio does not provide createBufferPlayer',
        '注入提供 page.audio.createBufferPlayer 的 AndroidWebViewRuntime（真实接入由胶水层包装页面 WebAudio 节点图）',
      );
    }
    let raw: unknown;
    try {
      raw = factory.call(audio);
    } catch (err) {
      throw new EngineError('INTERNAL', `failed to create buffer player: ${errorMessage(err)}`, {
        cause: err,
        hint: '检查页面音频胶水实现与音频设备状态',
      });
    }
    if (!isAudioBufferPlayerLike(raw)) {
      throw capabilityUnavailable(
        'audio.bufferPlayback',
        'page.audio.createBufferPlayer() did not return an object with play / stop',
        'createBufferPlayer 必须返回带 play / stop 方法的句柄',
      );
    }
    let player: AndroidWebViewAudioBufferPlayer;
    player = new AndroidWebViewAudioBufferPlayer(raw, () => {
      this.players.delete(player);
    });
    this.players.add(player);
    return player;
  }

  async decodeAudioData(data: ArrayBuffer): Promise<AudioBufferLike> {
    this.assertNotDisposed('decodeAudioData');
    const audio = this.audio;
    const decoder = audio?.decodeAudioData;
    if (!this.capabilities.decode || audio === null || typeof decoder !== 'function') {
      throw capabilityUnavailable(
        'audio.decode',
        'android webview runtime.page.audio does not provide decodeAudioData',
        '注入提供 page.audio.decodeAudioData 的 AndroidWebViewRuntime（真实接入由胶水层包装页面 Web Audio 解码）',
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

    let buffer: unknown;
    try {
      buffer = await decoder.call(audio, data);
    } catch (err) {
      if (err instanceof EngineError) throw err;
      throw new EngineError('INTERNAL', `android webview audio decode failed: ${errorMessage(err)}`, {
        cause: err,
        details: { byteLength: data.byteLength },
        hint: '检查音频格式是否受 WebView 支持、数据是否完整；core 暂无音频解码专用错误码，映射为 INTERNAL',
      });
    }
    if (!isAudioBufferLike(buffer)) {
      throw new EngineError('INTERNAL', 'decodeAudioData returned an invalid audio buffer', {
        details: { result: describeValue(buffer) },
        hint: 'decodeAudioData 必须返回带 sampleRate / numberOfChannels / duration / length 的 AudioBufferLike',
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
    const audio = this.audio;
    if (audio !== null && typeof audio.close === 'function') {
      try {
        const result = audio.close.call(audio);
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

  private assertNotDisposed(operation: string): void {
    if (this.disposedFlag) {
      throw new EngineError('INVALID_STATE', `android webview audio platform is disposed cannot ${operation}`, {
        hint: '平台 dispose 后不可复用；创建新的 AndroidWebViewPlatform 实例',
      });
    }
  }
}
