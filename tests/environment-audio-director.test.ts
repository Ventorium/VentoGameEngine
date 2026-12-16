/**
 * `EnvironmentAudioDirector` 功能测试（fake `AudioPlatform` / `AudioStreamPlayer`，等级 1）：
 * 选项校验、能力缺失、懒创建、版本缓存零操作、自动订阅与过渡、音量与增益公式、
 * 多天气层复用、night/wind/masterGain、maxActiveLayers、错误隔离、dispose 生命周期。
 *
 * 不涉及真实音频文件、浏览器、定时器、网络或真机发声。
 */

import { describe, expect, test } from 'bun:test';

import { EngineError, isEngineError } from '../packages/core/src/index';
import {
  ENVIRONMENT_AUDIO_LAYER_ORDER,
  EnvironmentController,
  deriveEnvironmentAudioPlan,
} from '../packages/environment/src/index';
import type {
  EnvironmentAudioLayerId,
  EnvironmentAudioPlan,
} from '../packages/environment/src/index';
import {
  HeadlessAudioPlatform,
  type AudioBufferLike,
  type AudioBufferPlayer,
  type AudioCapabilities,
  type AudioPlaybackState,
  type AudioPlatform,
  type AudioStreamPlayer,
} from '../packages/platform/src/index';
import {
  ENVIRONMENT_AUDIO_LAYER_PRIORITY,
  EnvironmentAudioDirector,
  type EnvironmentAudioDirectorOptions,
  type EnvironmentAudioErrorEvent,
  type EnvironmentAudioSyncResult,
} from '../packages/environment-audio/src/index';

// ── Fake AudioPlatform / AudioStreamPlayer ─────────────────────────

type FakePlayerMethod = 'play' | 'stop' | 'setVolume' | 'setLoop' | 'dispose';

class FakeStreamPlayer implements AudioStreamPlayer {
  state: AudioPlaybackState = 'idle';
  disposed = false;
  lastError: EngineError | null = null;

  readonly calls: string[] = [];
  playCalls = 0;
  pauseCalls = 0;
  stopCalls = 0;
  setVolumeCalls = 0;
  setLoopCalls = 0;
  disposeCalls = 0;
  volume = 1;
  loop = false;
  currentSrc: string | null = null;
  readonly playSources: string[] = [];

  readonly syncErrors: Partial<Record<FakePlayerMethod, unknown>> = {};
  /** 模拟 autoplay 拒绝：play() 后立即写入 lastError 并回退状态。 */
  playLastError: EngineError | null = null;
  playFailState: AudioPlaybackState = 'idle';

  private assertUsable(method: string): void {
    if (this.disposed) {
      throw new EngineError('INVALID_STATE', `fake stream player: ${method} after dispose`, {
        details: { method },
        hint: 'do not use a disposed stream player',
      });
    }
  }

  private maybeThrow(method: FakePlayerMethod): void {
    const injected: unknown = this.syncErrors[method];
    if (injected !== undefined) throw injected;
  }

  play(src: string): void {
    this.assertUsable('play');
    if (typeof src !== 'string' || src.trim().length === 0) {
      throw new EngineError('INVALID_ARGUMENT', 'fake stream player: src must be non-empty', {
        hint: 'pass a non-empty source string',
      });
    }
    this.playCalls += 1;
    this.calls.push(`play:${src}`);
    this.maybeThrow('play');
    this.currentSrc = src;
    this.playSources.push(src);
    if (this.playLastError !== null) {
      this.lastError = this.playLastError;
      this.state = this.playFailState;
    } else {
      this.lastError = null;
      this.state = 'playing';
    }
  }

  pause(): void {
    this.assertUsable('pause');
    this.pauseCalls += 1;
    this.calls.push('pause');
    if (this.state === 'playing') this.state = 'paused';
  }

  stop(): void {
    this.assertUsable('stop');
    this.stopCalls += 1;
    this.calls.push('stop');
    this.maybeThrow('stop');
    this.state = 'stopped';
  }

  setVolume(volume: number): void {
    this.assertUsable('setVolume');
    if (typeof volume !== 'number' || !Number.isFinite(volume) || volume < 0 || volume > 1) {
      throw new EngineError('INVALID_ARGUMENT', 'fake stream player: volume must be finite in [0, 1]', {
        details: { volume },
        hint: 'pass a finite volume in [0, 1]',
      });
    }
    this.setVolumeCalls += 1;
    this.calls.push(`volume:${String(volume)}`);
    this.maybeThrow('setVolume');
    this.volume = volume;
  }

  setLoop(loop: boolean): void {
    this.assertUsable('setLoop');
    if (typeof loop !== 'boolean') {
      throw new EngineError('INVALID_ARGUMENT', 'fake stream player: loop must be boolean', {
        hint: 'pass a boolean loop flag',
      });
    }
    this.setLoopCalls += 1;
    this.calls.push(`loop:${String(loop)}`);
    this.maybeThrow('setLoop');
    this.loop = loop;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposeCalls += 1;
    this.calls.push('dispose');
    const injected: unknown = this.syncErrors['dispose'];
    this.disposed = true;
    this.state = 'disposed';
    if (injected !== undefined) throw injected;
  }

  /** 测试辅助：模拟同步返回后异步落地的 autoplay 失败（状态回退 idle）。 */
  simulateAsyncFailure(error: EngineError): void {
    this.lastError = error;
    this.state = 'idle';
  }
}

interface FakePlatformOptions {
  readonly capabilities?: Partial<AudioCapabilities>;
}

class FakeAudioPlatform implements AudioPlatform {
  capabilities: AudioCapabilities;
  readonly maxConcurrentVoices: number;
  readonly players: FakeStreamPlayer[] = [];
  createStreamPlayerCalls = 0;
  createBufferPlayerCalls = 0;
  /** 非 null 时每次 createStreamPlayer 都抛该错误。 */
  createStreamPlayerError: unknown = null;
  /** 第 N 次 createStreamPlayer（从 1 起）抛错。 */
  failCreateAtCall: number | null = null;
  failCreateAtCallError: unknown = null;
  configurePlayer: ((player: FakeStreamPlayer) => void) | null = null;

  constructor(options: FakePlatformOptions = {}) {
    this.capabilities = {
      streamPlayback: true,
      bufferPlayback: false,
      decode: false,
      webAudio: false,
      maxConcurrentVoices: 0,
      ...options.capabilities,
    };
    this.maxConcurrentVoices = this.capabilities.maxConcurrentVoices;
  }

  createStreamPlayer(): AudioStreamPlayer {
    this.createStreamPlayerCalls += 1;
    const call = this.createStreamPlayerCalls;
    if (!this.capabilities.streamPlayback) {
      throw new EngineError('CAPABILITY_UNAVAILABLE', 'fake audio: stream playback unavailable', {
        details: { capability: 'audio.streamPlayback' },
        hint: 'configure the fake with streamPlayback: true',
      });
    }
    if (this.createStreamPlayerError !== null) throw this.createStreamPlayerError;
    if (this.failCreateAtCall !== null && call === this.failCreateAtCall) {
      throw (
        this.failCreateAtCallError ??
        new EngineError('CAPABILITY_UNAVAILABLE', 'fake audio: createStreamPlayer failed', {
          hint: 'retry later',
        })
      );
    }
    const player = new FakeStreamPlayer();
    this.configurePlayer?.(player);
    this.players.push(player);
    return player;
  }

  createBufferPlayer(): AudioBufferPlayer {
    this.createBufferPlayerCalls += 1;
    throw new EngineError('CAPABILITY_UNAVAILABLE', 'fake audio: buffer playback unavailable', {
      hint: 'fake only implements stream players',
    });
  }

  decodeAudioData(_data: ArrayBuffer): Promise<AudioBufferLike> {
    return Promise.reject(
      new EngineError('CAPABILITY_UNAVAILABLE', 'fake audio: decode unavailable', {
        hint: 'fake has no decode implementation',
      }),
    );
  }
}

// ── 测试辅助 ───────────────────────────────────────────────────────

function captureError(fn: () => unknown): EngineError {
  try {
    fn();
  } catch (error) {
    expect(isEngineError(error)).toBe(true);
    return error as EngineError;
  }
  throw new Error('expected function to throw');
}

function expectInvalid(fn: () => unknown, path?: string): EngineError {
  const error = captureError(fn);
  expect(error.code).toBe('INVALID_ARGUMENT');
  expect((error.hint ?? '').length).toBeGreaterThan(0);
  if (path !== undefined) expect(error.details?.['path']).toBe(path);
  return error;
}

function layerOf(result: EnvironmentAudioSyncResult, id: EnvironmentAudioLayerId) {
  const layer = result.layers.find((item) => item.id === id);
  expect(layer).toBeDefined();
  return layer!;
}

function gainOf(plan: EnvironmentAudioPlan, id: EnvironmentAudioLayerId): number {
  const layer = plan.layers.find((item) => item.id === id);
  expect(layer).toBeDefined();
  return layer!.gain;
}

interface PlayerSnapshot {
  readonly play: number;
  readonly pause: number;
  readonly stop: number;
  readonly volume: number;
  readonly loop: number;
  readonly dispose: number;
  readonly state: AudioPlaybackState;
  readonly volumeValue: number;
}

interface PlatformSnapshot {
  readonly createCalls: number;
  readonly players: readonly PlayerSnapshot[];
}

function snapshotPlatform(platform: FakeAudioPlatform): PlatformSnapshot {
  return {
    createCalls: platform.createStreamPlayerCalls,
    players: platform.players.map((player) => ({
      play: player.playCalls,
      pause: player.pauseCalls,
      stop: player.stopCalls,
      volume: player.setVolumeCalls,
      loop: player.setLoopCalls,
      dispose: player.disposeCalls,
      state: player.state,
      volumeValue: player.volume,
    })),
  };
}

const ALL_SOURCES = {
  clear: 'audio/clear.ogg',
  night: 'audio/night.ogg',
  rain: 'audio/rain.ogg',
  snow: 'audio/snow.ogg',
  fog: 'audio/fog.ogg',
  wind: 'audio/wind.ogg',
} as const;

// ── 构造与选项校验 ─────────────────────────────────────────────────

describe('EnvironmentAudioDirector 构造与选项校验', () => {
  test('非法选项一律 INVALID_ARGUMENT（带 path 与 hint），且不创建播放器', () => {
    const controller = new EnvironmentController();
    const platform = new FakeAudioPlatform();
    const base = { controller, audio: platform };

    expectInvalid(
      () => new EnvironmentAudioDirector(undefined as unknown as EnvironmentAudioDirectorOptions),
      'options',
    );
    expectInvalid(
      () => new EnvironmentAudioDirector(null as unknown as EnvironmentAudioDirectorOptions),
      'options',
    );
    expectInvalid(
      () =>
        new EnvironmentAudioDirector({
          audio: platform,
        } as unknown as EnvironmentAudioDirectorOptions),
      'controller',
    );
    expectInvalid(
      () =>
        new EnvironmentAudioDirector({
          controller,
        } as unknown as EnvironmentAudioDirectorOptions),
      'audio',
    );
    expectInvalid(
      () =>
        new EnvironmentAudioDirector({
          controller,
          audio: {
            capabilities: { streamPlayback: 'yes' },
            createStreamPlayer: () => new FakeStreamPlayer(),
          },
        } as unknown as EnvironmentAudioDirectorOptions),
      'audio.capabilities.streamPlayback',
    );
    expectInvalid(
      () =>
        new EnvironmentAudioDirector({
          controller,
          audio: { capabilities: { streamPlayback: true } },
        } as unknown as EnvironmentAudioDirectorOptions),
      'audio.createStreamPlayer',
    );
    expectInvalid(
      () =>
        new EnvironmentAudioDirector({
          ...base,
          sources: { clear: 'c', thunder: 't' },
        } as unknown as EnvironmentAudioDirectorOptions),
      'sources.thunder',
    );
    expectInvalid(
      () => new EnvironmentAudioDirector({ ...base, sources: { clear: '' } }),
      'sources.clear',
    );
    expectInvalid(
      () => new EnvironmentAudioDirector({ ...base, sources: { clear: '   ' } }),
      'sources.clear',
    );
    expectInvalid(
      () =>
        new EnvironmentAudioDirector({
          ...base,
          sources: { clear: 42 },
        } as unknown as EnvironmentAudioDirectorOptions),
      'sources.clear',
    );
    expectInvalid(
      () =>
        new EnvironmentAudioDirector({
          ...base,
          sources: ['clear'],
        } as unknown as EnvironmentAudioDirectorOptions),
      'sources',
    );
    expectInvalid(
      () =>
        new EnvironmentAudioDirector({
          ...base,
          layers: 'clear',
        } as unknown as EnvironmentAudioDirectorOptions),
      'layers',
    );
    expectInvalid(
      () =>
        new EnvironmentAudioDirector({
          ...base,
          layers: [{ layer: 'rain' }],
        } as unknown as EnvironmentAudioDirectorOptions),
      'layers[0].src',
    );
    expectInvalid(
      () =>
        new EnvironmentAudioDirector({
          ...base,
          layers: [{ layer: 'thunder', src: 'x' }],
        } as unknown as EnvironmentAudioDirectorOptions),
      'layers[0].layer',
    );
    expectInvalid(
      () =>
        new EnvironmentAudioDirector({
          ...base,
          layers: [
            { layer: 'rain', src: 'a' },
            { layer: 'rain', src: 'b' },
          ],
        }),
      'layers[1].layer',
    );
    expectInvalid(
      () =>
        new EnvironmentAudioDirector({
          ...base,
          layers: [{ layer: 'rain', src: '' }],
        }),
      'layers[0].src',
    );
    expectInvalid(
      () =>
        new EnvironmentAudioDirector({
          ...base,
          sources: { clear: 'c' },
          layers: [{ layer: 'rain', src: 'r' }],
        }),
      'layers',
    );
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '2']) {
      expectInvalid(
        () =>
          new EnvironmentAudioDirector({
            ...base,
            maxActiveLayers: bad as unknown as number,
          }),
        'maxActiveLayers',
      );
    }
    for (const bad of [-0.1, 1.1, Number.NaN, Number.POSITIVE_INFINITY, '0.5']) {
      expectInvalid(
        () =>
          new EnvironmentAudioDirector({
            ...base,
            masterGain: bad as unknown as number,
          }),
        'masterGain',
      );
    }
    expectInvalid(
      () =>
        new EnvironmentAudioDirector({
          ...base,
          autoSync: 'true',
        } as unknown as EnvironmentAudioDirectorOptions),
      'autoSync',
    );
    expectInvalid(
      () =>
        new EnvironmentAudioDirector({
          ...base,
          createPlayer: 'factory',
        } as unknown as EnvironmentAudioDirectorOptions),
      'createPlayer',
    );
    expectInvalid(
      () =>
        new EnvironmentAudioDirector({
          ...base,
          onError: 'handler',
        } as unknown as EnvironmentAudioDirectorOptions),
      'onError',
    );

    expect(platform.createStreamPlayerCalls).toBe(0);
    expect(platform.players).toHaveLength(0);
  });

  test('sources 中值为 undefined 视为未配置；layers 数组形式等价配置', () => {
    const controller = new EnvironmentController();
    const platform = new FakeAudioPlatform();
    const director = new EnvironmentAudioDirector({
      controller,
      audio: platform,
      sources: { clear: undefined },
    });
    expect(platform.createStreamPlayerCalls).toBe(0);
    expect(director.lastSyncResult!.unconfiguredLayers).toEqual(['clear']);
    director.dispose();

    const platform2 = new FakeAudioPlatform();
    const director2 = new EnvironmentAudioDirector({
      controller,
      audio: platform2,
      layers: [{ layer: 'clear', src: 'audio/clear.ogg' }],
    });
    expect(platform2.players).toHaveLength(1);
    expect(platform2.players[0]!.currentSrc).toBe('audio/clear.ogg');
    expect(director2.lastSyncResult!.activeLayers).toEqual(['clear']);
    director2.dispose();
  });

  test('streamPlayback false（含 HeadlessAudioPlatform）构造立即抛 CAPABILITY_UNAVAILABLE，不创建播放器', () => {
    const controller = new EnvironmentController();

    const fake = new FakeAudioPlatform({ capabilities: { streamPlayback: false } });
    const err = captureError(
      () => new EnvironmentAudioDirector({ controller, audio: fake, sources: ALL_SOURCES }),
    );
    expect(err.code).toBe('CAPABILITY_UNAVAILABLE');
    expect(err.hint).toBeDefined();
    expect(err.details?.['capability']).toBe('audio.streamPlayback');
    expect(fake.createStreamPlayerCalls).toBe(0);
    expect(fake.players).toHaveLength(0);

    // 即使 autoSync:false 或未配置任何源，能力缺失也明确报错（不静默 no-op）
    const manualErr = captureError(
      () =>
        new EnvironmentAudioDirector({
          controller,
          audio: fake,
          autoSync: false,
        }),
    );
    expect(manualErr.code).toBe('CAPABILITY_UNAVAILABLE');
    expect(fake.createStreamPlayerCalls).toBe(0);

    const headless = new HeadlessAudioPlatform();
    const headlessErr = captureError(
      () => new EnvironmentAudioDirector({ controller, audio: headless, sources: { clear: 'c' } }),
    );
    expect(headlessErr.code).toBe('CAPABILITY_UNAVAILABLE');
    expect(headlessErr.hint).toBeDefined();
  });

  test('流式播放不依赖 maxConcurrentVoices（缓冲 voice 预算为 0 仍可工作）', () => {
    const controller = new EnvironmentController();
    const platform = new FakeAudioPlatform({
      capabilities: { streamPlayback: true, maxConcurrentVoices: 0 },
    });
    const director = new EnvironmentAudioDirector({
      controller,
      audio: platform,
      sources: { clear: 'audio/clear.ogg' },
    });
    expect(platform.maxConcurrentVoices).toBe(0);
    expect(platform.createStreamPlayerCalls).toBe(1);
    expect(platform.players[0]!.state).toBe('playing');
    expect(platform.players[0]!.volume).toBe(1);
    director.dispose();
  });

  test('默认环境（正午晴）：仅 clear 激活；为所有层配置源也只创建 clear 播放器', () => {
    const controller = new EnvironmentController();
    const platform = new FakeAudioPlatform();
    const director = new EnvironmentAudioDirector({
      controller,
      audio: platform,
      sources: ALL_SOURCES,
    });
    expect(director.lastError).toBeNull();
    expect(platform.createStreamPlayerCalls).toBe(1);
    expect(platform.players).toHaveLength(1);
    const clear = platform.players[0]!;
    expect(clear.calls).toEqual(['loop:true', 'volume:1', 'play:audio/clear.ogg']);
    expect(clear.state).toBe('playing');
    expect(clear.volume).toBe(1);
    expect(clear.loop).toBe(true);
    expect(clear.currentSrc).toBe('audio/clear.ogg');

    const result = director.lastSyncResult!;
    expect(result).not.toBeNull();
    expect(result.changed).toBe(true);
    expect(result.uniformVersion).toBe(1);
    expect(result.layers.map((layer) => layer.id)).toEqual([...ENVIRONMENT_AUDIO_LAYER_ORDER]);
    expect(result.activeLayers).toEqual(['clear']);
    expect(result.unconfiguredLayers).toEqual([]);
    expect(result.createdPlayers).toBe(1);
    expect(result.volumeUpdates).toBe(1);
    expect(result.playCalls).toBe(1);
    expect(result.stopCalls).toBe(0);
    expect(result.playErrors).toEqual({});
    expect(result.layerErrors).toEqual([]);
    expect(layerOf(result, 'clear')).toEqual({
      id: 'clear',
      gain: 1,
      volume: 1,
      configured: true,
      active: true,
      playerCreated: true,
      playerState: 'playing',
    });
    for (const id of ['night', 'rain', 'snow', 'fog', 'wind'] as const) {
      expect(layerOf(result, id)).toEqual({
        id,
        gain: 0,
        volume: 0,
        configured: true,
        active: false,
        playerCreated: false,
        playerState: null,
      });
    }
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.layers)).toBe(true);
    expect(Object.isFrozen(layerOf(result, 'clear'))).toBe(true);
    expect(Object.isFrozen(result.playErrors)).toBe(true);
    expect(Object.isFrozen(result.layerErrors)).toBe(true);
    director.dispose();
  });

  test('默认环境只配置 rain 源：不创建播放器，unconfiguredLayers 明示 clear；雨天到来后懒创建', () => {
    const controller = new EnvironmentController();
    const platform = new FakeAudioPlatform();
    const director = new EnvironmentAudioDirector({
      controller,
      audio: platform,
      sources: { rain: 'audio/rain.ogg' },
    });
    expect(platform.createStreamPlayerCalls).toBe(0);
    const result = director.lastSyncResult!;
    expect(result.activeLayers).toEqual([]);
    expect(result.unconfiguredLayers).toEqual(['clear']);
    expect(layerOf(result, 'clear')).toEqual({
      id: 'clear',
      gain: 1,
      volume: 1,
      configured: false,
      active: false,
      playerCreated: false,
      playerState: null,
    });
    expect(layerOf(result, 'rain')).toEqual({
      id: 'rain',
      gain: 0,
      volume: 0,
      configured: true,
      active: false,
      playerCreated: false,
      playerState: null,
    });

    controller.setWeather({ type: 'rain', intensity: 1 });
    expect(platform.createStreamPlayerCalls).toBe(1);
    const rainPlayer = platform.players[0]!;
    expect(rainPlayer.calls).toEqual(['loop:true', 'volume:1', 'play:audio/rain.ogg']);
    const after = director.lastSyncResult!;
    expect(after.uniformVersion).toBe(controller.uniformVersion);
    expect(after.changed).toBe(true);
    expect(after.activeLayers).toEqual(['rain']);
    expect(after.unconfiguredLayers).toEqual([]); // clear gain 0，rain 已配置
    expect(after.createdPlayers).toBe(1);
    expect(after.playCalls).toBe(1);
    expect(after.volumeUpdates).toBe(1);
    expect(after.stopCalls).toBe(0);
    expect(layerOf(after, 'clear')).toMatchObject({
      gain: 0,
      volume: 0,
      configured: false,
      active: false,
      playerCreated: false,
    });
    expect(layerOf(after, 'rain')).toMatchObject({
      gain: 1,
      volume: 1,
      configured: true,
      active: true,
      playerCreated: true,
      playerState: 'playing',
    });
    director.dispose();
  });

  test('未配置但增益 > 0 的层持续列在 unconfiguredLayers；不创建播放器也不算错误', () => {
    const controller = new EnvironmentController();
    const platform = new FakeAudioPlatform();
    const director = new EnvironmentAudioDirector({
      controller,
      audio: platform,
      sources: { rain: 'audio/rain.ogg' },
    });
    controller.setWeather({ type: 'rain', intensity: 0.5 });
    const result = director.lastSyncResult!;
    expect(result.unconfiguredLayers).toEqual(['clear']); // clear gain 0.5 > 0 但无源
    expect(layerOf(result, 'clear').gain).toBeCloseTo(0.5, 12);
    expect(layerOf(result, 'clear').volume).toBeCloseTo(0.5, 12);
    expect(layerOf(result, 'clear').active).toBe(false);
    expect(result.activeLayers).toEqual(['rain']);
    expect(result.layerErrors).toEqual([]);
    expect(platform.players).toHaveLength(1);
    director.dispose();
  });
});

// ── 手动同步、版本缓存与懒创建 ─────────────────────────────────────

describe('EnvironmentAudioDirector 版本缓存与零操作', () => {
  test('autoSync:false 构造不创建/不订阅；sync 按版本变化，版本未变返回缓存且播放器零调用', () => {
    const controller = new EnvironmentController();
    const platform = new FakeAudioPlatform();
    const director = new EnvironmentAudioDirector({
      controller,
      audio: platform,
      sources: ALL_SOURCES,
      autoSync: false,
    });
    expect(platform.createStreamPlayerCalls).toBe(0);
    expect(platform.players).toHaveLength(0);
    expect(director.lastSyncResult).toBeNull();

    // 未订阅：controller 变更不会触发导演同步
    controller.setWeather({ type: 'rain', intensity: 1 });
    expect(platform.createStreamPlayerCalls).toBe(0);
    expect(director.lastSyncResult).toBeNull();

    // 首次 sync：当前已是雨天 -> 懒创建 rain，不创建静音 clear
    const first = director.sync();
    expect(first.changed).toBe(true);
    expect(first.uniformVersion).toBe(2);
    expect(first.createdPlayers).toBe(1);
    expect(first.playCalls).toBe(1);
    expect(first.volumeUpdates).toBe(1);
    expect(first.stopCalls).toBe(0);
    expect(first.activeLayers).toEqual(['rain']);
    expect(platform.players).toHaveLength(1);
    const rainPlayer = platform.players[0]!;
    expect(rainPlayer.currentSrc).toBe('audio/rain.ogg');
    expect(rainPlayer.volume).toBe(1);
    expect(director.lastSyncResult).toBe(first);

    // 版本未变：零调用、零计数、同一冻结缓存对象
    const before = snapshotPlatform(platform);
    const second = director.sync();
    expect(second.changed).toBe(false);
    expect(second).not.toBe(first);
    expect(second.uniformVersion).toBe(2);
    expect(second.createdPlayers).toBe(0);
    expect(second.volumeUpdates).toBe(0);
    expect(second.playCalls).toBe(0);
    expect(second.stopCalls).toBe(0);
    expect(second.layers).toBe(first.layers);
    expect(second.activeLayers).toBe(first.activeLayers);
    expect(snapshotPlatform(platform)).toEqual(before);
    const third = director.sync();
    expect(third).toBe(second);
    expect(snapshotPlatform(platform)).toEqual(before);

    // 环境变化 -> 版本变化；手动模式下 sync 才工作；clear 静音且未创建，不 stop
    controller.setWeather({ type: 'clear', intensity: 0 }); // version 3：clear gain 1, rain gain 0
    const beforeSync = snapshotPlatform(platform);
    expect(snapshotPlatform(platform)).toEqual(beforeSync); // 手动模式未同步
    const fourth = director.sync();
    expect(fourth.changed).toBe(true);
    expect(fourth.uniformVersion).toBe(3);
    expect(fourth.createdPlayers).toBe(1); // 仅 clear 新创建
    expect(fourth.playCalls).toBe(1);
    expect(fourth.stopCalls).toBe(1); // rain 停止并保留复用
    expect(fourth.activeLayers).toEqual(['clear']);
    expect(platform.players).toHaveLength(2);
    const clearPlayer = platform.players[1]!;
    expect(clearPlayer.currentSrc).toBe('audio/clear.ogg');
    expect(clearPlayer.state).toBe('playing');
    expect(clearPlayer.volume).toBe(1);
    expect(rainPlayer.state).toBe('stopped');
    expect(rainPlayer.stopCalls).toBe(1);
    expect(rainPlayer.disposeCalls).toBe(0);
    expect(layerOf(fourth, 'rain')).toMatchObject({
      configured: true,
      active: false,
      playerCreated: true,
      playerState: 'stopped',
    });

    // 回到雨天：复用已有 rain 播放器（不重新创建），重新 setVolume + play
    controller.setWeather({ type: 'rain', intensity: 0.5 });
    const fifth = director.sync();
    expect(fifth.changed).toBe(true);
    expect(fifth.createdPlayers).toBe(0);
    expect(fifth.playCalls).toBe(1);
    expect(fifth.stopCalls).toBe(0); // clear 增益 0.5 仍 > 0，继续播放
    expect(platform.players).toHaveLength(2);
    expect(rainPlayer.state).toBe('playing');
    expect(rainPlayer.playCalls).toBe(2);
    expect(rainPlayer.volume).toBeCloseTo(0.5, 12);
    expect(clearPlayer.state).toBe('playing');
    expect(clearPlayer.volume).toBeCloseTo(0.5, 12);
    expect(fifth.activeLayers).toEqual(['clear', 'rain']);
    director.dispose();
  });

  test('已 playing 层音量不变时不调用任何播放器方法；音量变化仅 setVolume 不重播', () => {
    const controller = new EnvironmentController();
    const platform = new FakeAudioPlatform();
    const director = new EnvironmentAudioDirector({
      controller,
      audio: platform,
      sources: { clear: 'clear.ogg', rain: 'rain.ogg' },
      autoSync: false,
    });
    director.sync(); // clear playing vol 1
    const clearPlayer = platform.players[0]!;
    controller.setWeather({ type: 'clear', wind: { speed: 5 } }); // version 2: clear gain 1, wind unconfigured
    const result = director.sync();
    expect(result.changed).toBe(true);
    expect(result.createdPlayers).toBe(0);
    expect(result.volumeUpdates).toBe(0);
    expect(result.playCalls).toBe(0);
    expect(result.stopCalls).toBe(0);
    expect(clearPlayer.setVolumeCalls).toBe(1); // 仍只有创建时那一次
    expect(clearPlayer.playCalls).toBe(1);
    expect(result.activeLayers).toEqual(['clear']);
    director.dispose();
  });

  test('paused 层恢复播放经 setVolume + play 重新开始（不重建）；paused 且增益归零时 stop', () => {
    const controller = new EnvironmentController();
    const platform = new FakeAudioPlatform();
    const director = new EnvironmentAudioDirector({
      controller,
      audio: platform,
      sources: { clear: 'clear.ogg' },
      autoSync: false,
    });
    director.sync(); // clear playing
    const clearPlayer = platform.players[0]!;
    clearPlayer.pause();
    expect(clearPlayer.state).toBe('paused');

    controller.setWeather({ type: 'rain', intensity: 0.8 }); // clear gain 0.2
    const resumed = director.sync();
    expect(resumed.changed).toBe(true);
    expect(resumed.createdPlayers).toBe(0);
    expect(resumed.volumeUpdates).toBe(1);
    expect(resumed.playCalls).toBe(1);
    expect(resumed.stopCalls).toBe(0);
    expect(resumed.activeLayers).toEqual(['clear']);
    expect(clearPlayer.state).toBe('playing');
    expect(clearPlayer.playCalls).toBe(2);
    expect(clearPlayer.playSources).toEqual(['clear.ogg', 'clear.ogg']);
    expect(clearPlayer.setLoopCalls).toBe(1);
    expect(clearPlayer.volume).toBeCloseTo(0.2, 12);
    expect(platform.createStreamPlayerCalls).toBe(1);

    clearPlayer.pause();
    controller.setWeather({ type: 'rain', intensity: 1 }); // clear gain 0 -> paused 层被 stop
    const stopped = director.sync();
    expect(stopped.stopCalls).toBe(1);
    expect(stopped.playCalls).toBe(0);
    expect(stopped.createdPlayers).toBe(0);
    expect(stopped.activeLayers).toEqual([]);
    expect(stopped.unconfiguredLayers).toEqual(['rain']);
    expect(clearPlayer.state).toBe('stopped');
    expect(clearPlayer.disposeCalls).toBe(0);
    director.dispose();
  });
});

// ── 环境过渡与自动同步 ─────────────────────────────────────────────

describe('EnvironmentAudioDirector 自动同步与过渡', () => {
  test('clear -> rain 过渡：每版本更新音量、不重复 play/stop/创建，结束清零后 stop', () => {
    const controller = new EnvironmentController();
    const platform = new FakeAudioPlatform();
    const director = new EnvironmentAudioDirector({
      controller,
      audio: platform,
      sources: { clear: 'clear.ogg', rain: 'rain.ogg' },
    });
    const clearPlayer = platform.players[0]!;
    expect(clearPlayer.playCalls).toBe(1);

    controller.setWeather({ type: 'rain', intensity: 1 }, { transitionMs: 1000 });
    // setWeather 仅建立目标，尚未更新 uniformVersion：导演不应动作
    expect(controller.uniformVersion).toBe(1);
    expect(platform.players).toHaveLength(1);
    expect(clearPlayer.playCalls).toBe(1);
    expect(clearPlayer.setVolumeCalls).toBe(1);

    for (let frame = 0; frame < 5; frame += 1) {
      expect(controller.update(200)).toBe(true);
      const plan = deriveEnvironmentAudioPlan(controller.uniforms);
      const rainGain = gainOf(plan, 'rain');
      const clearGain = gainOf(plan, 'clear');
      expect(rainGain).toBeGreaterThan(0);
      expect(platform.players).toHaveLength(2);
      const rainPlayer = platform.players[1]!;
      expect(rainPlayer.state).toBe('playing');
      expect(rainPlayer.loop).toBe(true);
      expect(rainPlayer.currentSrc).toBe('rain.ogg');
      expect(rainPlayer.playCalls).toBe(1);
      expect(rainPlayer.setLoopCalls).toBe(1);
      expect(rainPlayer.volume).toBeCloseTo(plan.masterGain * rainGain, 10);
      expect(rainPlayer.disposeCalls).toBe(0);
      expect(rainPlayer.pauseCalls).toBe(0);

      if (frame < 4) {
        expect(clearGain).toBeGreaterThan(0);
        expect(clearPlayer.state).toBe('playing');
        expect(clearPlayer.playCalls).toBe(1);
        expect(clearPlayer.stopCalls).toBe(0);
        expect(clearPlayer.volume).toBeCloseTo(plan.masterGain * clearGain, 10);
      } else {
        expect(clearGain).toBe(0);
        expect(clearPlayer.state).toBe('stopped');
        expect(clearPlayer.stopCalls).toBe(1);
        expect(clearPlayer.playCalls).toBe(1);
      }

      const last = director.lastSyncResult!;
      expect(last.changed).toBe(true);
      expect(last.uniformVersion).toBe(controller.uniformVersion);
      expect(last.createdPlayers).toBe(frame === 0 ? 1 : 0);
      expect(last.playCalls).toBe(frame === 0 ? 1 : 0);
      expect(last.stopCalls).toBe(frame === 4 ? 1 : 0);
      expect(layerOf(last, 'rain').volume).toBeCloseTo(rainPlayer.volume, 10);
      expect(layerOf(last, 'rain').active).toBe(true);
      expect(clearPlayer.disposeCalls).toBe(0);
    }

    expect(controller.uniformVersion).toBe(6);
    expect(platform.createStreamPlayerCalls).toBe(2);
    const finalResult = director.lastSyncResult!;
    expect(finalResult.uniformVersion).toBe(6);
    expect(finalResult.activeLayers).toEqual(['rain']);
    expect(finalResult.createdPlayers).toBe(0); // 创建发生在第一帧；最后一帧只 stop
    expect(finalResult.stopCalls).toBe(1);
    expect(platform.players[1]!.volume).toBeCloseTo(1, 10);
    expect(layerOf(finalResult, 'rain').volume).toBeCloseTo(1, 10);
    expect(layerOf(finalResult, 'rain').gain).toBeCloseTo(1, 10);

    // 过渡结束后的空闲帧：controller.update 返回 false，不通知、导演零动作
    const snapshot = snapshotPlatform(platform);
    expect(controller.update(16)).toBe(false);
    expect(controller.update(16)).toBe(false);
    expect(snapshotPlatform(platform)).toEqual(snapshot);
    expect(director.lastSyncResult).toBe(finalResult);
    expect(controller.uniformVersion).toBe(6);
    director.dispose();
  });

  test('night 层随时间过渡渐入，masterGain 夜间乘 0.8；clear 音量一并下调', () => {
    const controller = new EnvironmentController();
    const platform = new FakeAudioPlatform();
    const director = new EnvironmentAudioDirector({
      controller,
      audio: platform,
      sources: { clear: 'clear.ogg', night: 'night.ogg' },
    });
    const clearPlayer = platform.players[0]!;
    expect(platform.players).toHaveLength(1);
    expect(clearPlayer.volume).toBe(1);

    controller.setTime({ hour: 0 }, { transitionMs: 1000 });
    expect(controller.update(500)).toBe(true);
    const midPlan = deriveEnvironmentAudioPlan(controller.uniforms);
    expect(gainOf(midPlan, 'night')).toBeCloseTo(0.5, 9);
    expect(midPlan.masterGain).toBeCloseTo(0.9, 9);
    expect(platform.players).toHaveLength(2);
    const nightPlayer = platform.players[1]!;
    expect(nightPlayer.currentSrc).toBe('night.ogg');
    expect(nightPlayer.state).toBe('playing');
    expect(nightPlayer.playCalls).toBe(1);
    expect(nightPlayer.loop).toBe(true);
    expect(nightPlayer.volume).toBeCloseTo(0.9 * 0.5, 9);
    expect(clearPlayer.volume).toBeCloseTo(0.9, 9);
    expect(director.lastSyncResult!.activeLayers).toEqual(['clear', 'night']);
    expect(director.lastSyncResult!.createdPlayers).toBe(1);

    expect(controller.update(500)).toBe(true);
    const endPlan = deriveEnvironmentAudioPlan(controller.uniforms);
    expect(gainOf(endPlan, 'night')).toBe(1);
    expect(endPlan.masterGain).toBeCloseTo(0.8, 9);
    expect(nightPlayer.volume).toBeCloseTo(0.8, 9);
    expect(clearPlayer.volume).toBeCloseTo(0.8, 9);
    expect(platform.createStreamPlayerCalls).toBe(2);
    expect(nightPlayer.playCalls).toBe(1);
    expect(clearPlayer.playCalls).toBe(1);
    expect(clearPlayer.stopCalls).toBe(0);
    const last = director.lastSyncResult!;
    expect(last.uniformVersion).toBe(controller.uniformVersion);
    expect(last.activeLayers).toEqual(['clear', 'night']);
    expect(last.createdPlayers).toBe(0);
    expect(last.playCalls).toBe(0);
    expect(last.volumeUpdates).toBe(2); // night 与 clear 同时更新
    director.dispose();
  });

  test('wind 层随风速 0 -> 5 渐入；clear 增益/音量不受风影响（无重复 setVolume）', () => {
    const controller = new EnvironmentController();
    const platform = new FakeAudioPlatform();
    const director = new EnvironmentAudioDirector({
      controller,
      audio: platform,
      sources: { clear: 'clear.ogg', wind: 'wind.ogg' },
    });
    const clearPlayer = platform.players[0]!;

    controller.setWeather({ type: 'clear', wind: { speed: 5 } }, { transitionMs: 1000 });
    expect(controller.update(500)).toBe(true);
    const midPlan = deriveEnvironmentAudioPlan(controller.uniforms);
    expect(gainOf(midPlan, 'wind')).toBeCloseTo(0.5, 9);
    expect(gainOf(midPlan, 'clear')).toBe(1);
    expect(platform.players).toHaveLength(2);
    const windPlayer = platform.players[1]!;
    expect(windPlayer.currentSrc).toBe('wind.ogg');
    expect(windPlayer.state).toBe('playing');
    expect(windPlayer.volume).toBeCloseTo(0.5, 10);
    expect(clearPlayer.setVolumeCalls).toBe(1); // clear 音量始终 1，不重复调用
    expect(director.lastSyncResult!.activeLayers).toEqual(['clear', 'wind']);

    expect(controller.update(500)).toBe(true);
    expect(gainOf(deriveEnvironmentAudioPlan(controller.uniforms), 'wind')).toBe(1);
    expect(windPlayer.volume).toBe(1);
    expect(clearPlayer.setVolumeCalls).toBe(1);
    expect(windPlayer.playCalls).toBe(1);
    expect(platform.createStreamPlayerCalls).toBe(2);
    director.dispose();
  });

  test('多天气切换 rain -> snow -> fog -> clear：懒创建、停止复用、不重复创建/释放', () => {
    const controller = new EnvironmentController();
    const platform = new FakeAudioPlatform();
    const director = new EnvironmentAudioDirector({
      controller,
      audio: platform,
      sources: { clear: 'clear.ogg', rain: 'rain.ogg', snow: 'snow.ogg', fog: 'fog.ogg' },
    });
    expect(platform.createStreamPlayerCalls).toBe(1);
    const clearPlayer = platform.players[0]!;

    controller.setWeather({ type: 'rain', intensity: 1 });
    const rainPlayer = platform.players[1]!;
    expect(rainPlayer).toBeDefined();
    expect(rainPlayer.state).toBe('playing');
    expect(rainPlayer.currentSrc).toBe('rain.ogg');
    expect(rainPlayer.playCalls).toBe(1);
    expect(rainPlayer.volume).toBe(1);
    expect(rainPlayer.calls).toEqual(['loop:true', 'volume:1', 'play:rain.ogg']);
    expect(clearPlayer.state).toBe('stopped');
    expect(clearPlayer.stopCalls).toBe(1);
    expect(clearPlayer.disposeCalls).toBe(0);
    expect(director.lastSyncResult!.activeLayers).toEqual(['rain']);
    expect(director.lastSyncResult!.createdPlayers).toBe(1);
    expect(director.lastSyncResult!.playCalls).toBe(1);
    expect(director.lastSyncResult!.stopCalls).toBe(1);

    controller.setWeather({ type: 'snow', intensity: 1 });
    const snowPlayer = platform.players[2]!;
    expect(platform.players).toHaveLength(3);
    expect(snowPlayer.state).toBe('playing');
    expect(snowPlayer.currentSrc).toBe('snow.ogg');
    expect(rainPlayer.state).toBe('stopped');
    expect(rainPlayer.stopCalls).toBe(1);
    expect(clearPlayer.stopCalls).toBe(1); // 已停放，不重复 stop
    expect(director.lastSyncResult!.activeLayers).toEqual(['snow']);

    controller.setWeather({ type: 'fog', intensity: 1 });
    const fogPlayer = platform.players[3]!;
    expect(platform.players).toHaveLength(4);
    expect(fogPlayer.state).toBe('playing');
    expect(fogPlayer.currentSrc).toBe('fog.ogg');
    expect(snowPlayer.state).toBe('stopped');
    expect(snowPlayer.stopCalls).toBe(1);
    expect(director.lastSyncResult!.activeLayers).toEqual(['fog']);

    controller.setWeather({ type: 'clear', intensity: 0 });
    expect(platform.players).toHaveLength(4);
    expect(platform.createStreamPlayerCalls).toBe(4);
    expect(fogPlayer.state).toBe('stopped');
    expect(fogPlayer.disposeCalls).toBe(0); // 仍在复用
    expect(clearPlayer.state).toBe('playing');
    expect(clearPlayer.playCalls).toBe(2);
    expect(clearPlayer.stopCalls).toBe(1);
    expect(clearPlayer.disposeCalls).toBe(0);
    const replay = director.lastSyncResult!;
    expect(replay.activeLayers).toEqual(['clear']);
    expect(replay.createdPlayers).toBe(0);
    expect(replay.playCalls).toBe(1);
    expect(replay.stopCalls).toBe(1);
    director.dispose();
  });

  test('masterGain 选项与 setMasterGain：乘法公式、强制重新同步、同值零操作、非法拒绝', () => {
    const controller = new EnvironmentController({
      initial: { version: 1, id: 'midnight', time: { hour: 0 }, weather: { type: 'clear' } },
    });
    const platform = new FakeAudioPlatform();
    const director = new EnvironmentAudioDirector({
      controller,
      audio: platform,
      sources: { clear: 'clear.ogg', night: 'night.ogg' },
      masterGain: 0.5,
    });
    expect(director.masterGain).toBe(0.5);
    expect(platform.players).toHaveLength(2);
    const clearPlayer = platform.players[0]!;
    const nightPlayer = platform.players[1]!;
    // 午夜：night gain=1，plan.masterGain=0.8；最终音量 = 0.8 * 1 * 0.5 = 0.4
    expect(clearPlayer.volume).toBeCloseTo(0.4, 10);
    expect(nightPlayer.volume).toBeCloseTo(0.4, 10);
    expect(director.lastSyncResult!.activeLayers).toEqual(['clear', 'night']);
    const versionBefore = controller.uniformVersion;

    const updated = director.setMasterGain(0.25);
    expect(updated.changed).toBe(true);
    expect(updated.uniformVersion).toBe(versionBefore); // 环境版本未变
    expect(updated.createdPlayers).toBe(0);
    expect(updated.volumeUpdates).toBe(2);
    expect(updated.playCalls).toBe(0);
    expect(updated.stopCalls).toBe(0);
    expect(clearPlayer.volume).toBeCloseTo(0.2, 10);
    expect(nightPlayer.volume).toBeCloseTo(0.2, 10);
    expect(clearPlayer.state).toBe('playing');
    expect(nightPlayer.state).toBe('playing');
    expect(clearPlayer.playCalls).toBe(1);
    expect(nightPlayer.playCalls).toBe(1);
    expect(director.masterGain).toBe(0.25);
    expect(director.lastSyncResult).toBe(updated);

    const before = snapshotPlatform(platform);
    const same = director.setMasterGain(0.25);
    expect(same.changed).toBe(false);
    expect(same.volumeUpdates).toBe(0);
    expect(same.uniformVersion).toBe(versionBefore);
    expect(snapshotPlatform(platform)).toEqual(before);

    for (const bad of [-0.1, 1.1, Number.NaN, Number.POSITIVE_INFINITY, '0.5' as unknown as number]) {
      expectInvalid(() => director.setMasterGain(bad), 'masterGain');
    }
    expect(director.masterGain).toBe(0.25);
    expect(clearPlayer.volume).toBeCloseTo(0.2, 10);
    expect(nightPlayer.volume).toBeCloseTo(0.2, 10);
    expect(snapshotPlatform(platform)).toEqual(before);

    // 环境版本变化后（autoSync 订阅已在 setTime 内同步），按新乘数计算：正午 clear 音量 = 1 * 1 * 0.25
    controller.setTime({ hour: 12 });
    const noon = director.lastSyncResult!;
    expect(noon.changed).toBe(true);
    expect(noon.uniformVersion).toBe(controller.uniformVersion);
    expect(noon.activeLayers).toEqual(['clear']);
    expect(noon.stopCalls).toBe(1);
    expect(clearPlayer.volume).toBeCloseTo(0.25, 10);
    director.dispose();
  });
});

// ── maxActiveLayers ────────────────────────────────────────────────

describe('EnvironmentAudioDirector maxActiveLayers', () => {
  const CAP_PRESET = {
    version: 1,
    id: 'cap',
    time: { hour: 12 },
    weather: {
      type: 'rain',
      intensity: 1,
      wind: { direction: [1, 0], speed: 5 },
    },
    atmosphere: { fog: 0.9 },
  } as const;

  test('按增益降序 + 固定平局优先级截断活动层；默认 6 不额外限制；不修改 gain/volume', () => {
    expect([...ENVIRONMENT_AUDIO_LAYER_PRIORITY]).toEqual([
      'rain',
      'snow',
      'fog',
      'wind',
      'night',
      'clear',
    ]);

    const controller = new EnvironmentController({ initial: CAP_PRESET });
    const platform = new FakeAudioPlatform();
    const director = new EnvironmentAudioDirector({
      controller,
      audio: platform,
      sources: ALL_SOURCES,
      maxActiveLayers: 2,
    });
    // 候选：rain=1, wind=1, fog=0.9；平局 rain 优先于 wind；fog 被截断
    expect(platform.createStreamPlayerCalls).toBe(2);
    const rainPlayer = platform.players[0]!;
    const windPlayer = platform.players[1]!;
    expect(rainPlayer.currentSrc).toBe('audio/rain.ogg');
    expect(windPlayer.currentSrc).toBe('audio/wind.ogg');
    const first = director.lastSyncResult!;
    expect(first.activeLayers).toEqual(['rain', 'wind']);
    expect(first.layers.map((layer) => layer.id)).toEqual([...ENVIRONMENT_AUDIO_LAYER_ORDER]);
    const fogState = layerOf(first, 'fog');
    expect(fogState.gain).toBeCloseTo(0.9, 10);
    expect(fogState.volume).toBeCloseTo(0.9, 10);
    expect(fogState.configured).toBe(true);
    expect(fogState.active).toBe(false);
    expect(fogState.playerCreated).toBe(false);
    expect(fogState.playerState).toBeNull();
    expect(layerOf(first, 'clear')).toMatchObject({ gain: 0, volume: 0, active: false });
    expect(first.unconfiguredLayers).toEqual([]);

    // 雾浓度升到 1：rain/fog/wind 三者增益并列 1；优先级 rain < fog < wind -> 选 rain、fog
    controller.setAtmosphere(1);
    expect(platform.createStreamPlayerCalls).toBe(3);
    const fogPlayer = platform.players[2]!;
    expect(fogPlayer.currentSrc).toBe('audio/fog.ogg');
    expect(fogPlayer.state).toBe('playing');
    expect(rainPlayer.state).toBe('playing');
    expect(rainPlayer.playCalls).toBe(1); // 已 playing 不重播
    expect(windPlayer.state).toBe('stopped');
    expect(windPlayer.stopCalls).toBe(1);
    expect(windPlayer.disposeCalls).toBe(0);
    const second = director.lastSyncResult!;
    expect(second.activeLayers).toEqual(['rain', 'fog']);
    expect(second.createdPlayers).toBe(1);
    expect(second.playCalls).toBe(1);
    expect(second.stopCalls).toBe(1);
    director.dispose();

    // 默认 maxActiveLayers：全部 3 个候选层都激活
    const platform2 = new FakeAudioPlatform();
    const director2 = new EnvironmentAudioDirector({
      controller: new EnvironmentController({ initial: CAP_PRESET }),
      audio: platform2,
      sources: ALL_SOURCES,
    });
    expect(platform2.createStreamPlayerCalls).toBe(3);
    expect(director2.lastSyncResult!.activeLayers).toEqual(['rain', 'fog', 'wind']);
    director2.dispose();

    // 大于 6 的上限合法，等同于不限制
    const platform3 = new FakeAudioPlatform();
    const director3 = new EnvironmentAudioDirector({
      controller: new EnvironmentController({ initial: CAP_PRESET }),
      audio: platform3,
      sources: ALL_SOURCES,
      maxActiveLayers: 10,
    });
    expect(platform3.createStreamPlayerCalls).toBe(3);
    expect(director3.lastSyncResult!.activeLayers).toEqual(['rain', 'fog', 'wind']);
    director3.dispose();
  });
});

// ── dispose 生命周期 ───────────────────────────────────────────────

describe('EnvironmentAudioDirector dispose 与生命周期', () => {
  test('dispose 取消订阅、释放全部已创建播放器（错误隔离）、幂等、不销毁 controller', () => {
    const controller = new EnvironmentController();
    const platform = new FakeAudioPlatform();
    const errors: EnvironmentAudioErrorEvent[] = [];
    const director = new EnvironmentAudioDirector({
      controller,
      audio: platform,
      sources: { clear: 'c.ogg', rain: 'r.ogg' },
      onError: (event) => errors.push(event),
    });
    const otherVersions: number[] = [];
    const unsubscribeOther = controller.subscribe((_uniforms, version) => {
      otherVersions.push(version);
    });

    controller.setWeather({ type: 'rain', intensity: 1 }); // version 2
    expect(platform.players).toHaveLength(2);
    const [clearPlayer, rainPlayer] = platform.players;
    rainPlayer!.syncErrors['dispose'] = new Error('dispose boom');

    director.dispose();
    expect(director.disposed).toBe(true);
    expect(platform.players.map((player) => player.disposeCalls)).toEqual([1, 1]);
    expect(platform.players.map((player) => player.disposed)).toEqual([true, true]);
    expect(platform.players.map((player) => player.state)).toEqual(['disposed', 'disposed']);
    expect(errors).toHaveLength(1);
    expect(errors[0]!.layer).toBe('rain');
    expect(errors[0]!.operation).toBe('dispose-player');
    expect(errors[0]!.error).toBeInstanceOf(EngineError);
    expect(errors[0]!.error.code).toBe('INTERNAL');
    expect(errors[0]!.error.message).toContain('dispose boom');
    expect(director.lastError).toBe(errors[0]!.error);
    expect(director.lastSyncResult).toBeNull();
    expect(clearPlayer!.disposeCalls).toBe(1); // 一个失败不影响其余释放

    // 幂等：再次 dispose 不重复释放/回调
    director.dispose();
    expect(platform.players.map((player) => player.disposeCalls)).toEqual([1, 1]);
    expect(errors).toHaveLength(1);

    // dispose 后 controller 继续工作，导演不再响应、不再操作播放器
    const snapshot = snapshotPlatform(platform);
    const createCalls = platform.createStreamPlayerCalls;
    controller.setWeather({ type: 'snow', intensity: 1 }); // version 3
    expect(otherVersions).toEqual([2, 3]);
    expect(snapshotPlatform(platform)).toEqual(snapshot);
    expect(platform.createStreamPlayerCalls).toBe(createCalls);

    // controller 未被销毁：可继续 update / 变更 / 通知其他订阅者
    expect(controller.update(0)).toBe(false);
    expect(controller.setAtmosphere(0.2)).toBeUndefined();
    expect(otherVersions).toEqual([2, 3, 4]);
    expect(controller.uniformVersion).toBe(4);
    expect(controller.preset.id).toBe('default');
    expect(snapshotPlatform(platform)).toEqual(snapshot);

    for (const fn of [() => director.sync(), () => director.setMasterGain(0.5)]) {
      const err = captureError(fn);
      expect(err.code).toBe('INVALID_STATE');
      expect(err.hint).toBeDefined();
    }
    director.dispose();
    expect(platform.players.map((player) => player.disposeCalls)).toEqual([1, 1]);
    unsubscribeOther();
  });

  test('未创建任何播放器时 dispose 安全幂等', () => {
    const controller = new EnvironmentController();
    const platform = new FakeAudioPlatform();
    const director = new EnvironmentAudioDirector({
      controller,
      audio: platform,
      sources: { rain: 'r.ogg' },
      autoSync: false,
    });
    expect(platform.createStreamPlayerCalls).toBe(0);
    director.dispose();
    expect(director.disposed).toBe(true);
    controller.setWeather({ type: 'rain', intensity: 1 });
    expect(platform.createStreamPlayerCalls).toBe(0);
    director.dispose();
    expect(platform.players).toHaveLength(0);
  });

  test('构造初始同步失败：清理已创建播放器、不留下订阅、原样抛回工厂错误', () => {
    const controller = new EnvironmentController({
      initial: {
        version: 1,
        id: 'half-rain',
        time: { hour: 12 },
        weather: { type: 'rain', intensity: 0.5 },
      },
    });
    const platform = new FakeAudioPlatform();
    const factoryError = new EngineError('CAPABILITY_UNAVAILABLE', 'stream factory failed', {
      details: { capability: 'audio.streamPlayback' },
      hint: 'retry later',
    });
    platform.failCreateAtCall = 2;
    platform.failCreateAtCallError = factoryError;
    const errors: EnvironmentAudioErrorEvent[] = [];

    const thrown = captureError(
      () =>
        new EnvironmentAudioDirector({
          controller,
          audio: platform,
          sources: { clear: 'c.ogg', rain: 'r.ogg' },
          onError: (event) => errors.push(event),
        }),
    );
    expect(thrown).toBe(factoryError);
    expect(platform.createStreamPlayerCalls).toBe(2); // clear 成功，rain 失败
    expect(platform.players).toHaveLength(1);
    expect(platform.players[0]!.disposed).toBe(true);
    expect(platform.players[0]!.disposeCalls).toBe(1);
    expect(errors).toHaveLength(1);
    expect(errors[0]!.layer).toBe('rain');
    expect(errors[0]!.operation).toBe('create-player');
    expect(errors[0]!.error).toBe(factoryError);

    // 无悬挂订阅：controller 后续变更不再触碰平台
    controller.setWeather({ type: 'snow', intensity: 1 });
    expect(platform.createStreamPlayerCalls).toBe(2);
    expect(platform.players).toHaveLength(1);
  });

  test('构造初始同步工厂总是抛错：不创建播放器，原样传播', () => {
    const platform = new FakeAudioPlatform();
    const error = new EngineError('CAPABILITY_UNAVAILABLE', 'no stream factory', { hint: 'retry' });
    platform.createStreamPlayerError = error;
    const thrown = captureError(
      () =>
        new EnvironmentAudioDirector({
          controller: new EnvironmentController(),
          audio: platform,
          sources: { clear: 'c.ogg' },
        }),
    );
    expect(thrown).toBe(error);
    expect(platform.players).toHaveLength(0);
  });
});

// ── 错误隔离与 play lastError ──────────────────────────────────────

describe('EnvironmentAudioDirector 错误处理与隔离', () => {
  test('setVolume 同步抛错：记录 layerErrors、继续其他层、下次版本变化重试', () => {
    const controller = new EnvironmentController();
    const platform = new FakeAudioPlatform();
    const errors: EnvironmentAudioErrorEvent[] = [];
    const director = new EnvironmentAudioDirector({
      controller,
      audio: platform,
      sources: { clear: 'c.ogg', rain: 'r.ogg' },
      autoSync: false,
      onError: (event) => errors.push(event),
    });
    expect(director.sync().createdPlayers).toBe(1);
    const clearPlayer = platform.players[0]!;
    expect(clearPlayer.volume).toBe(1);

    const volumeError = new EngineError('INTERNAL', 'volume exploded', {
      hint: 'inspect audio implementation',
    });
    clearPlayer.syncErrors['setVolume'] = volumeError;
    controller.setWeather({ type: 'rain', intensity: 0.5 }); // version 2
    const result = director.sync();
    expect(result.changed).toBe(true);
    expect(result.uniformVersion).toBe(2);
    expect(result.createdPlayers).toBe(1);
    expect(result.volumeUpdates).toBe(2); // clear 尝试 setVolume（抛错）+ rain setVolume
    expect(result.playCalls).toBe(1);
    expect(result.layerErrors).toHaveLength(1);
    expect(result.layerErrors[0]!.layer).toBe('clear');
    expect(result.layerErrors[0]!.operation).toBe('set-volume');
    expect(result.layerErrors[0]!.error).toBe(volumeError);
    expect(result.activeLayers).toEqual(['clear', 'rain']);
    expect(clearPlayer.volume).toBe(1); // 抛错未改变旧音量
    expect(director.lastError).toBe(volumeError);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({
      layer: 'clear',
      operation: 'set-volume',
      error: volumeError,
    });
    const rainPlayer = platform.players[1]!;
    expect(rainPlayer.state).toBe('playing');
    expect(rainPlayer.volume).toBeCloseTo(0.5, 10);

    delete clearPlayer.syncErrors['setVolume'];
    controller.setWeather({ type: 'rain', intensity: 0.4 }); // version 3
    const retry = director.sync();
    expect(retry.layerErrors).toEqual([]);
    expect(retry.createdPlayers).toBe(0);
    expect(retry.playCalls).toBe(0);
    expect(clearPlayer.volume).toBeCloseTo(0.6, 10);
    expect(layerOf(retry, 'clear').volume).toBeCloseTo(0.6, 10);
    expect(rainPlayer.volume).toBeCloseTo(0.4, 10);
    expect(retry.activeLayers).toEqual(['clear', 'rain']);
    director.dispose();
  });

  test('setLoop 同步抛错：中止该层启动（不 setVolume/play），下次版本变化重试', () => {
    const controller = new EnvironmentController();
    const platform = new FakeAudioPlatform();
    const errors: EnvironmentAudioErrorEvent[] = [];
    const loopError = new EngineError('INTERNAL', 'setLoop exploded', { hint: 'inspect' });
    platform.configurePlayer = (player) => {
      player.syncErrors['setLoop'] = loopError;
    };
    const director = new EnvironmentAudioDirector({
      controller,
      audio: platform,
      sources: { rain: 'r.ogg' },
      autoSync: false,
      onError: (event) => errors.push(event),
    });
    controller.setWeather({ type: 'rain', intensity: 1 });
    const result = director.sync();
    expect(result.createdPlayers).toBe(1);
    expect(result.volumeUpdates).toBe(0);
    expect(result.playCalls).toBe(0);
    expect(result.layerErrors).toHaveLength(1);
    expect(result.layerErrors[0]).toMatchObject({
      layer: 'rain',
      operation: 'set-loop',
      error: loopError,
    });
    expect(result.activeLayers).toEqual([]);
    const rainPlayer = platform.players[0]!;
    expect(rainPlayer.state).toBe('idle');
    expect(rainPlayer.loop).toBe(false);
    expect(rainPlayer.setVolumeCalls).toBe(0);
    expect(rainPlayer.playCalls).toBe(0);
    expect(layerOf(result, 'rain')).toMatchObject({
      active: false,
      playerCreated: true,
      playerState: 'idle',
    });

    delete rainPlayer.syncErrors['setLoop'];
    controller.setWeather({ type: 'rain', intensity: 0.5 });
    const retry = director.sync();
    expect(retry.layerErrors).toEqual([]);
    expect(retry.createdPlayers).toBe(0);
    expect(retry.volumeUpdates).toBe(1);
    expect(retry.playCalls).toBe(1);
    expect(retry.activeLayers).toEqual(['rain']);
    expect(rainPlayer.state).toBe('playing');
    expect(rainPlayer.loop).toBe(true);
    expect(rainPlayer.volume).toBeCloseTo(0.5, 10);
    expect(rainPlayer.setLoopCalls).toBe(2);
    expect(rainPlayer.playCalls).toBe(1);
    director.dispose();
  });

  test('play 同步抛错：记录 layerErrors、不崩溃、下次版本变化重试', () => {
    const controller = new EnvironmentController();
    const platform = new FakeAudioPlatform();
    const errors: EnvironmentAudioErrorEvent[] = [];
    const playError = new EngineError('INTERNAL', 'play exploded', { hint: 'inspect' });
    platform.configurePlayer = (player) => {
      player.syncErrors['play'] = playError;
    };
    const director = new EnvironmentAudioDirector({
      controller,
      audio: platform,
      sources: { rain: 'r.ogg' },
      autoSync: false,
      onError: (event) => errors.push(event),
    });
    controller.setWeather({ type: 'rain', intensity: 1 });
    const result = director.sync();
    expect(result.createdPlayers).toBe(1);
    expect(result.volumeUpdates).toBe(1);
    expect(result.playCalls).toBe(1);
    expect(result.layerErrors).toHaveLength(1);
    expect(result.layerErrors[0]).toMatchObject({
      layer: 'rain',
      operation: 'play',
      error: playError,
    });
    expect(result.activeLayers).toEqual([]);
    const rainPlayer = platform.players[0]!;
    expect(rainPlayer.state).toBe('idle');
    expect(rainPlayer.loop).toBe(true);
    expect(rainPlayer.volume).toBe(1);
    expect(rainPlayer.playCalls).toBe(1);
    expect(director.lastError).toBe(playError);
    expect(errors).toHaveLength(1);

    delete rainPlayer.syncErrors['play'];
    controller.setWeather({ type: 'rain', intensity: 0.7 });
    const retry = director.sync();
    expect(retry.layerErrors).toEqual([]);
    expect(retry.createdPlayers).toBe(0);
    expect(retry.volumeUpdates).toBe(1);
    expect(retry.playCalls).toBe(1);
    expect(retry.activeLayers).toEqual(['rain']);
    expect(rainPlayer.state).toBe('playing');
    expect(rainPlayer.loop).toBe(true);
    expect(rainPlayer.setLoopCalls).toBe(1); // loop 已应用，不重复
    expect(rainPlayer.volume).toBeCloseTo(0.7, 10);
    expect(rainPlayer.playCalls).toBe(2);
    director.dispose();
  });

  test('stop 同步抛错：记录 layerErrors、继续其他层、下次版本变化重试停止', () => {
    const controller = new EnvironmentController();
    const platform = new FakeAudioPlatform();
    const errors: EnvironmentAudioErrorEvent[] = [];
    const director = new EnvironmentAudioDirector({
      controller,
      audio: platform,
      sources: { clear: 'c.ogg', rain: 'r.ogg' },
      autoSync: false,
      onError: (event) => errors.push(event),
    });
    director.sync(); // version 1: clear playing
    const clearPlayer = platform.players[0]!;
    const stopError = new EngineError('INTERNAL', 'stop exploded', { hint: 'inspect' });
    clearPlayer.syncErrors['stop'] = stopError;
    controller.setWeather({ type: 'rain', intensity: 1 }); // version 2: clear 增益 0 -> 尝试 stop
    const result = director.sync();
    expect(result.createdPlayers).toBe(1);
    expect(result.stopCalls).toBe(1);
    expect(result.playCalls).toBe(1);
    expect(result.layerErrors).toHaveLength(1);
    expect(result.layerErrors[0]).toMatchObject({
      layer: 'clear',
      operation: 'stop',
      error: stopError,
    });
    expect(clearPlayer.state).toBe('playing'); // stop 失败状态未变
    expect(result.activeLayers).toEqual(['clear', 'rain']); // active 反映真实 player.state
    expect(platform.players[1]!.state).toBe('playing');
    expect(director.lastError).toBe(stopError);

    delete clearPlayer.syncErrors['stop'];
    controller.setAtmosphere(0.1); // version 3：rain=1，clear 仍 0，重试 stop
    const retry = director.sync();
    expect(retry.stopCalls).toBe(1);
    expect(retry.layerErrors).toEqual([]);
    expect(retry.createdPlayers).toBe(0);
    expect(retry.playCalls).toBe(0);
    expect(clearPlayer.state).toBe('stopped');
    expect(retry.activeLayers).toEqual(['rain']);
    expect(platform.players[1]!.volume).toBeCloseTo(1, 10);
    director.dispose();
  });

  test('onError 回调抛错被隔离，不影响同步与其他层', () => {
    const controller = new EnvironmentController();
    const platform = new FakeAudioPlatform();
    const playError = new EngineError('INTERNAL', 'play fail', { hint: 'inspect' });
    platform.configurePlayer = (player) => {
      if (platform.players.length === 1) player.syncErrors['play'] = playError;
    };
    let callbackCalls = 0;
    const director = new EnvironmentAudioDirector({
      controller,
      audio: platform,
      sources: { clear: 'c.ogg', rain: 'r.ogg' },
      autoSync: false,
      onError: () => {
        callbackCalls += 1;
        throw new Error('callback boom');
      },
    });
    const initial = director.sync(); // clear 创建并播放成功（无错误）
    expect(initial.layerErrors).toEqual([]);
    expect(callbackCalls).toBe(0);

    controller.setWeather({ type: 'rain', intensity: 0.5 }); // clear 0.5, rain 0.5
    const result = director.sync(); // rain play 同步抛错 -> onError 抛错仍被隔离
    expect(callbackCalls).toBe(1);
    expect(result.layerErrors).toHaveLength(1);
    expect(result.layerErrors[0]!.layer).toBe('rain');
    expect(result.layerErrors[0]!.operation).toBe('play');
    expect(director.lastError).toBe(playError);
    const clearPlayer = platform.players[0]!;
    const rainPlayer = platform.players[1]!;
    expect(clearPlayer.state).toBe('playing');
    expect(clearPlayer.volume).toBeCloseTo(0.5, 10);
    expect(rainPlayer.state).toBe('idle');
    expect(director.lastError).toBe(playError);
    director.dispose();
  });

  test('play() 后 player.lastError 非空：记录 playErrors 与 lastError、不抛出；版本变化时重试', () => {
    const controller = new EnvironmentController();
    const platform = new FakeAudioPlatform();
    const errors: EnvironmentAudioErrorEvent[] = [];
    const autoplayError = new EngineError('INTERNAL', 'autoplay blocked', {
      hint: 'wait for user gesture',
    });
    platform.configurePlayer = (player) => {
      player.playLastError = autoplayError;
      player.playFailState = 'idle';
    };
    const director = new EnvironmentAudioDirector({
      controller,
      audio: platform,
      sources: { rain: 'r.ogg' },
      autoSync: false,
      onError: (event) => errors.push(event),
    });
    controller.setWeather({ type: 'rain', intensity: 1 });
    const result = director.sync();
    expect(result.playCalls).toBe(1);
    expect(result.playErrors).toEqual({ rain: 'autoplay blocked' });
    expect(result.layerErrors).toEqual([]);
    expect(result.activeLayers).toEqual([]);
    const rainPlayer = platform.players[0]!;
    expect(rainPlayer.state).toBe('idle');
    expect(rainPlayer.lastError).toBe(autoplayError);
    expect(layerOf(result, 'rain')).toMatchObject({
      active: false,
      playerCreated: true,
      playerState: 'idle',
      volume: 1,
    });
    expect(director.lastError).toBe(autoplayError);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ layer: 'rain', operation: 'play', error: autoplayError });

    // 版本未变：不重试、不调用播放器，缓存沿用同一 playErrors
    const before = snapshotPlatform(platform);
    const unchanged = director.sync();
    expect(unchanged.changed).toBe(false);
    expect(unchanged.playCalls).toBe(0);
    expect(unchanged.playErrors).toEqual({ rain: 'autoplay blocked' });
    expect(snapshotPlatform(platform)).toEqual(before);

    // 版本变化：player 仍 idle -> 重试 setVolume + play（同源不重建），成功后 lastError 清空
    rainPlayer.playLastError = null;
    controller.setWeather({ type: 'rain', intensity: 0.9 });
    const retry = director.sync();
    expect(retry.createdPlayers).toBe(0);
    expect(retry.volumeUpdates).toBe(1);
    expect(retry.playCalls).toBe(1);
    expect(retry.playErrors).toEqual({});
    expect(retry.layerErrors).toEqual([]);
    expect(retry.activeLayers).toEqual(['rain']);
    expect(rainPlayer.state).toBe('playing');
    expect(rainPlayer.lastError).toBeNull();
    expect(rainPlayer.volume).toBeCloseTo(0.9, 10);
    expect(rainPlayer.playCalls).toBe(2);
    expect(rainPlayer.playSources).toEqual(['r.ogg', 'r.ogg']);
    expect(rainPlayer.setLoopCalls).toBe(1);
    expect(director.lastError).toBe(autoplayError); // lastError 保留最近错误，不自动清空
    director.dispose();
  });

  test('已 playing 层观察到 lastError 时记录 playErrors 但不重播；异步失败回退后下次版本同步重试', () => {
    const controller = new EnvironmentController();
    const platform = new FakeAudioPlatform();
    const errors: EnvironmentAudioErrorEvent[] = [];
    const director = new EnvironmentAudioDirector({
      controller,
      audio: platform,
      sources: { rain: 'r.ogg' },
      onError: (event) => errors.push(event),
    });
    controller.setWeather({ type: 'rain', intensity: 1 });
    const rainPlayer = platform.players[0]!;
    expect(rainPlayer.state).toBe('playing');
    expect(rainPlayer.playCalls).toBe(1);

    const lateError = new EngineError('INTERNAL', 'late failure', { hint: 'inspect' });
    rainPlayer.lastError = lateError; // 状态仍报 playing（平台异步失败未回退的观测场景）
    controller.setWeather({ type: 'rain', intensity: 0.8 });
    const observed = director.lastSyncResult!;
    expect(observed.playErrors).toEqual({ rain: 'late failure' });
    expect(observed.playCalls).toBe(0);
    expect(observed.volumeUpdates).toBe(1);
    expect(observed.activeLayers).toEqual(['rain']);
    expect(rainPlayer.playCalls).toBe(1);
    expect(director.lastError).toBe(lateError);
    expect(errors[0]).toMatchObject({ layer: 'rain', operation: 'play', error: lateError });

    // 异步失败回退：状态变为 idle + lastError；下次版本变化同步重试 play
    rainPlayer.lastError = null;
    controller.setWeather({ type: 'rain', intensity: 0.7 });
    expect(director.lastSyncResult!.volumeUpdates).toBe(1);
    const playCallsBefore = rainPlayer.playCalls;
    rainPlayer.simulateAsyncFailure(
      new EngineError('INTERNAL', 'autoplay rejected', { hint: 'wait for gesture' }),
    );
    expect(rainPlayer.state).toBe('idle');
    controller.setWeather({ type: 'rain', intensity: 0.6 });
    const retried = director.lastSyncResult!;
    expect(retried.playCalls).toBe(1);
    expect(retried.createdPlayers).toBe(0);
    expect(retried.activeLayers).toEqual(['rain']);
    expect(rainPlayer.playCalls).toBe(playCallsBefore + 1);
    expect(rainPlayer.state).toBe('playing');
    expect(rainPlayer.lastError).toBeNull();
    expect(rainPlayer.volume).toBeCloseTo(0.6, 10);
    director.dispose();
  });

  test('运行时 createStreamPlayer 同步抛错：手动 sync 原样传播且可重试；自动订阅记录且不破坏 controller', () => {
    // 手动模式
    const controller = new EnvironmentController();
    const platform = new FakeAudioPlatform();
    const errors: EnvironmentAudioErrorEvent[] = [];
    const director = new EnvironmentAudioDirector({
      controller,
      audio: platform,
      sources: { rain: 'r.ogg' },
      autoSync: false,
      onError: (event) => errors.push(event),
    });
    const factoryError = new EngineError('CAPABILITY_UNAVAILABLE', 'factory down', { hint: 'retry' });
    platform.createStreamPlayerError = factoryError;
    controller.setWeather({ type: 'rain', intensity: 1 });
    const thrown = captureError(() => director.sync());
    expect(thrown).toBe(factoryError);
    expect(thrown.code).toBe('CAPABILITY_UNAVAILABLE');
    expect(thrown.hint).toBeDefined();
    expect(director.lastError).toBe(factoryError);
    expect(director.lastSyncResult).toBeNull();
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ layer: 'rain', operation: 'create-player' });
    expect(platform.createStreamPlayerCalls).toBe(1);

    platform.createStreamPlayerError = null;
    const recovered = director.sync();
    expect(recovered.changed).toBe(true);
    expect(recovered.uniformVersion).toBe(controller.uniformVersion);
    expect(recovered.createdPlayers).toBe(1);
    expect(recovered.playCalls).toBe(1);
    expect(recovered.layerErrors).toEqual([]);
    expect(recovered.activeLayers).toEqual(['rain']);
    expect(platform.players).toHaveLength(1);
    expect(platform.players[0]!.state).toBe('playing');
    director.dispose();

    // 自动订阅模式
    const controller2 = new EnvironmentController();
    const platform2 = new FakeAudioPlatform();
    const errors2: EnvironmentAudioErrorEvent[] = [];
    const autoDirector = new EnvironmentAudioDirector({
      controller: controller2,
      audio: platform2,
      sources: { rain: 'r.ogg' },
      onError: (event) => errors2.push(event),
    });
    expect(platform2.createStreamPlayerCalls).toBe(0); // 默认晴，clear 无源
    const otherVersions: number[] = [];
    controller2.subscribe((_uniforms, version) => otherVersions.push(version));
    const runtimeError = new EngineError('CAPABILITY_UNAVAILABLE', 'runtime factory down', {
      hint: 'retry',
    });
    platform2.createStreamPlayerError = runtimeError;

    expect(() => controller2.setWeather({ type: 'rain', intensity: 1 })).not.toThrow();
    expect(controller2.uniformVersion).toBe(2);
    expect(otherVersions).toEqual([2]); // 其他订阅者仍收到通知
    expect(autoDirector.lastError).toBe(runtimeError);
    expect(errors2).toHaveLength(1);
    expect(errors2[0]).toMatchObject({ layer: 'rain', operation: 'create-player' });
    expect(platform2.createStreamPlayerCalls).toBe(1);
    expect(autoDirector.lastSyncResult!.uniformVersion).toBe(1); // 失败不覆盖上次成功快照

    platform2.createStreamPlayerError = null;
    controller2.setWeather({ type: 'rain', intensity: 0.8 }); // version 3 -> 自动重试成功
    expect(controller2.uniformVersion).toBe(3);
    expect(otherVersions).toEqual([2, 3]);
    expect(platform2.players).toHaveLength(1);
    expect(platform2.players[0]!.state).toBe('playing');
    expect(platform2.players[0]!.volume).toBeCloseTo(0.8, 10);
    expect(autoDirector.lastSyncResult!.uniformVersion).toBe(3);
    expect(autoDirector.lastSyncResult!.activeLayers).toEqual(['rain']);
    expect(errors2).toHaveLength(1);
    autoDirector.dispose();
  });
});

// ── 层状态与结果结构 ───────────────────────────────────────────────

describe('EnvironmentAudioDirector 结果快照', () => {
  test('固定 6 层顺序、每层音量 = plan.masterGain * gain * masterGain、冻结只读', () => {
    const controller = new EnvironmentController({
      initial: {
        version: 1,
        id: 'rich',
        time: { hour: 12 },
        weather: {
          type: 'rain',
          intensity: 0.5,
          wind: { direction: [1, 0], speed: 2 },
        },
        atmosphere: { fog: 0.3 },
      },
    });
    const platform = new FakeAudioPlatform();
    const director = new EnvironmentAudioDirector({
      controller,
      audio: platform,
      masterGain: 0.5,
      sources: ALL_SOURCES,
    });
    const result = director.lastSyncResult!;
    const plan = deriveEnvironmentAudioPlan(controller.uniforms);
    expect(result.layers.map((layer) => layer.id)).toEqual([...ENVIRONMENT_AUDIO_LAYER_ORDER]);
    expect(result.layers).toHaveLength(6);
    for (const layer of result.layers) {
      const expectedGain = gainOf(plan, layer.id);
      expect(layer.gain).toBeCloseTo(expectedGain, 12);
      expect(layer.volume).toBeCloseTo(plan.masterGain * expectedGain * 0.5, 12);
      expect(layer.volume).toBeGreaterThanOrEqual(0);
      expect(layer.volume).toBeLessThanOrEqual(1);
      expect(layer.configured).toBe(true);
      expect(Object.isFrozen(layer)).toBe(true);
    }
    // clear=0.5, rain=0.5, fog=0.3, wind=0.4；night=0, snow=0
    expect(result.activeLayers).toEqual(['clear', 'rain', 'fog', 'wind']);
    expect(result.createdPlayers).toBe(4);
    expect(platform.createStreamPlayerCalls).toBe(4);
    expect(result.unconfiguredLayers).toEqual([]);
    expect(result.playErrors).toEqual({});
    expect(result.layerErrors).toEqual([]);
    expect(layerOf(result, 'clear').volume).toBeCloseTo(0.25, 12);
    expect(layerOf(result, 'rain').volume).toBeCloseTo(0.25, 12);
    expect(layerOf(result, 'fog').volume).toBeCloseTo(0.15, 12);
    expect(layerOf(result, 'wind').volume).toBeCloseTo(0.2, 12);
    expect(layerOf(result, 'night')).toMatchObject({
      gain: 0,
      volume: 0,
      active: false,
      playerCreated: false,
      playerState: null,
    });
    expect(layerOf(result, 'snow')).toMatchObject({
      gain: 0,
      volume: 0,
      active: false,
      playerCreated: false,
      playerState: null,
    });
    for (const player of platform.players) {
      expect(player.loop).toBe(true);
      expect(player.state).toBe('playing');
    }
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.layers)).toBe(true);
    expect(Object.isFrozen(result.activeLayers)).toBe(true);
    expect(Object.isFrozen(result.unconfiguredLayers)).toBe(true);
    expect(Object.isFrozen(result.playErrors)).toBe(true);
    expect(Object.isFrozen(result.layerErrors)).toBe(true);
    director.dispose();
  });

  test('自定义 createPlayer 工厂优先于 audio.createStreamPlayer', () => {
    const controller = new EnvironmentController();
    const platform = new FakeAudioPlatform();
    const created: FakeStreamPlayer[] = [];
    const director = new EnvironmentAudioDirector({
      controller,
      audio: platform,
      sources: { clear: 'custom.ogg' },
      createPlayer: () => {
        const player = new FakeStreamPlayer();
        created.push(player);
        return player;
      },
    });
    expect(platform.createStreamPlayerCalls).toBe(0);
    expect(created).toHaveLength(1);
    expect(created[0]!.currentSrc).toBe('custom.ogg');
    expect(created[0]!.state).toBe('playing');
    expect(director.lastSyncResult!.activeLayers).toEqual(['clear']);
    director.dispose();
    expect(created[0]!.disposed).toBe(true);
  });
});
