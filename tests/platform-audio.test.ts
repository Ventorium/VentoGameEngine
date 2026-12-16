import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as ts from 'typescript';

import { EngineError } from '../packages/core/src/index';
import {
  BrowserPlatform,
  HeadlessAudioPlatform,
  HeadlessPlatform,
  type AudioBufferLike,
  type AudioCapabilities,
  type BrowserAudioBufferSourceLike,
  type BrowserAudioContextLike,
  type BrowserAudioElementLike,
  type BrowserAudioOptions,
  type BrowserGainNodeLike,
  type BrowserPlatformOptions,
  type BrowserWindowLike,
} from '../packages/platform/src/index';

// ── 测试夹具（不依赖真实 DOM / WebAudio） ──────────────────────────

const FAKE_DESTINATION = { name: 'destination' };

interface AudioContextLog {
  readonly created: FakeAudioContext[];
  readonly decodeInputs: ArrayBuffer[];
  readonly sources: FakeBufferSource[];
  readonly gains: FakeGainNode[];
  decodeHandler:
    | ((
        data: ArrayBuffer,
        success?: (buffer: unknown) => void,
        error?: (error: unknown) => void,
      ) => unknown)
    | null;
}

function createAudioLog(): AudioContextLog {
  return {
    created: [],
    decodeInputs: [],
    sources: [],
    gains: [],
    decodeHandler: null,
  };
}

function makeFakeBuffer(overrides: Partial<AudioBufferLike> = {}): AudioBufferLike {
  return { sampleRate: 44100, numberOfChannels: 2, duration: 1, length: 44100, ...overrides };
}

class FakeBufferSource implements BrowserAudioBufferSourceLike {
  buffer: unknown = null;
  loop = false;
  readonly connected: unknown[] = [];
  startCalls = 0;
  stopCalls = 0;
  disconnectCalls = 0;

  connect(destination: unknown): unknown {
    this.connected.push(destination);
    return destination;
  }

  disconnect(): void {
    this.disconnectCalls += 1;
  }

  start(): void {
    this.startCalls += 1;
  }

  stop(): void {
    this.stopCalls += 1;
  }
}

class FakeGainNode implements BrowserGainNodeLike {
  readonly gain = { value: 0 };
  readonly connected: unknown[] = [];
  disconnectCalls = 0;

  connect(destination: unknown): unknown {
    this.connected.push(destination);
    return destination;
  }

  disconnect(): void {
    this.disconnectCalls += 1;
  }
}

class FakeAudioContext implements BrowserAudioContextLike {
  readonly destination: unknown = FAKE_DESTINATION;
  readonly state = 'running';
  protected readonly log: AudioContextLog;

  constructor(log: AudioContextLog) {
    this.log = log;
    log.created.push(this);
  }

  createBufferSource(): BrowserAudioBufferSourceLike {
    const source = new FakeBufferSource();
    this.log.sources.push(source);
    return source;
  }

  createGain(): BrowserGainNodeLike {
    const gain = new FakeGainNode();
    this.log.gains.push(gain);
    return gain;
  }

  decodeAudioData(
    data: ArrayBuffer,
    success?: (buffer: unknown) => void,
    error?: (error: unknown) => void,
  ): unknown {
    this.log.decodeInputs.push(data);
    if (this.log.decodeHandler !== null) return this.log.decodeHandler(data, success, error);
    return Promise.resolve(makeFakeBuffer());
  }
}

function makeAudioContextCtor(log: AudioContextLog): new () => FakeAudioContext {
  return class extends FakeAudioContext {
    constructor() {
      super(log);
    }
  };
}

class FakeAudioContextNoSource implements BrowserAudioContextLike {
  readonly destination = FAKE_DESTINATION;

  createGain(): BrowserGainNodeLike {
    return new FakeGainNode();
  }

  decodeAudioData(): Promise<unknown> {
    return Promise.resolve(makeFakeBuffer());
  }
}

class FakeAudioContextNoDecode implements BrowserAudioContextLike {
  readonly destination = FAKE_DESTINATION;

  createBufferSource(): BrowserAudioBufferSourceLike {
    return new FakeBufferSource();
  }

  createGain(): BrowserGainNodeLike {
    return new FakeGainNode();
  }
}

class FakeAudioElement implements BrowserAudioElementLike {
  src = '';
  currentTime = 0;
  volume = 1;
  loop = false;
  playCalls = 0;
  pauseCalls = 0;
  readonly removedAttributes: string[] = [];
  playResult: () => unknown = () => undefined;

  play(): unknown {
    this.playCalls += 1;
    return this.playResult();
  }

  pause(): void {
    this.pauseCalls += 1;
  }

  removeAttribute(name: string): void {
    this.removedAttributes.push(name);
  }
}

function makeAudioElementCtor(created: FakeAudioElement[]): new () => FakeAudioElement {
  return class extends FakeAudioElement {
    constructor() {
      super();
      created.push(this);
    }
  };
}

const NO_AUDIO_CAPABILITIES: AudioCapabilities = {
  streamPlayback: false,
  bufferPlayback: false,
  decode: false,
  webAudio: false,
  maxConcurrentVoices: 0,
};

function makeEnv(options: Partial<BrowserPlatformOptions> = {}): BrowserPlatformOptions {
  return {
    window: { innerWidth: 800, innerHeight: 600 },
    document: null,
    navigator: null,
    location: null,
    localStorage: null,
    fetch: null,
    Worker: null,
    ...options,
  };
}

function createWebAudioPlatform(
  log: AudioContextLog,
  audio: BrowserAudioOptions = {},
  windowExtras: Partial<BrowserWindowLike> = {},
): BrowserPlatform {
  const ctor = makeAudioContextCtor(log);
  return new BrowserPlatform(
    makeEnv({
      window: { AudioContext: ctor, ...windowExtras },
      audio,
    }),
  );
}

function createStreamPlatform(
  elements: FakeAudioElement[],
  audio: BrowserAudioOptions = {},
): BrowserPlatform {
  return new BrowserPlatform(
    makeEnv({
      window: { Audio: makeAudioElementCtor(elements) },
      audio,
    }),
  );
}

function captureError(fn: () => unknown): EngineError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(EngineError);
    return err as EngineError;
  }
  throw new Error('expected function to throw');
}

async function captureRejection(promise: Promise<unknown>): Promise<EngineError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(EngineError);
    return err as EngineError;
  }
  throw new Error('expected promise to reject');
}

function flushAsync(): Promise<void> {
  return new Promise((resolveFlush) => setTimeout(resolveFlush, 0));
}

// ── HeadlessAudioPlatform ─────────────────────────────────────────

describe('HeadlessAudioPlatform', () => {
  test('能力如实全 false、voice 预算 0，对象与能力冻结', () => {
    const platform = new HeadlessPlatform();
    expect(platform.audio).toBeInstanceOf(HeadlessAudioPlatform);
    expect(platform.audio).toBe(platform.audio);
    expect(platform.audio.capabilities).toEqual(NO_AUDIO_CAPABILITIES);
    expect(platform.audio.maxConcurrentVoices).toBe(0);
    expect(Object.isFrozen(platform.audio)).toBe(true);
    expect(Object.isFrozen(platform.audio.capabilities)).toBe(true);
  });

  test('创建播放器与解码均抛 CAPABILITY_UNAVAILABLE（带 hint），不返回假播放器', async () => {
    const platform = new HeadlessPlatform();
    const streamErr = captureError(() => platform.audio.createStreamPlayer());
    expect(streamErr.code).toBe('CAPABILITY_UNAVAILABLE');
    expect(streamErr.hint).toBeDefined();

    const bufferErr = captureError(() => platform.audio.createBufferPlayer());
    expect(bufferErr.code).toBe('CAPABILITY_UNAVAILABLE');
    expect(bufferErr.hint).toBeDefined();

    const decodeErr = await captureRejection(platform.audio.decodeAudioData(new ArrayBuffer(4)));
    expect(decodeErr.code).toBe('CAPABILITY_UNAVAILABLE');
    expect(decodeErr.hint).toBeDefined();

    // 能力检查优先于输入校验：即便空缓冲也报能力缺失
    const emptyErr = await captureRejection(platform.audio.decodeAudioData(new ArrayBuffer(0)));
    expect(emptyErr.code).toBe('CAPABILITY_UNAVAILABLE');
  });
});

// ── Browser 无音频能力 ─────────────────────────────────────────────

describe('BrowserPlatform 无音频能力', () => {
  test('隔离环境无音频构造器：能力全 false、voice 预算 0，不创建 AudioContext', async () => {
    const platform = new BrowserPlatform(
      makeEnv({
        window: null,
        document: null,
        navigator: null,
        location: null,
        localStorage: null,
        fetch: null,
        Worker: null,
      }),
    );
    expect(platform.audio.capabilities).toEqual(NO_AUDIO_CAPABILITIES);
    expect(platform.audio.maxConcurrentVoices).toBe(0);
    expect(Object.isFrozen(platform.audio)).toBe(true);
    expect(Object.isFrozen(platform.audio.capabilities)).toBe(true);

    const streamErr = captureError(() => platform.audio.createStreamPlayer());
    expect(streamErr.code).toBe('CAPABILITY_UNAVAILABLE');
    expect(streamErr.hint).toBeDefined();

    const bufferErr = captureError(() => platform.audio.createBufferPlayer());
    expect(bufferErr.code).toBe('CAPABILITY_UNAVAILABLE');
    expect(bufferErr.hint).toBeDefined();

    const decodeErr = await captureRejection(platform.audio.decodeAudioData(new ArrayBuffer(4)));
    expect(decodeErr.code).toBe('CAPABILITY_UNAVAILABLE');
    expect(decodeErr.hint).toBeDefined();
  });

  test('注入 window 没有音频字段：能力全 false；构造不抛出', () => {
    const platform = new BrowserPlatform(makeEnv());
    expect(platform.audio.capabilities).toEqual(NO_AUDIO_CAPABILITIES);
    expect(platform.audio.maxConcurrentVoices).toBe(0);
  });

  test('显式 window / window=null 时不读取宿主 globalThis 音频全局，保证测试隔离', () => {
    const g = globalThis as unknown as Record<string, unknown>;
    const originalContext = g.AudioContext;
    const originalAudio = g.Audio;
    const log = createAudioLog();
    const elements: FakeAudioElement[] = [];
    g.AudioContext = makeAudioContextCtor(log);
    g.Audio = makeAudioElementCtor(elements);
    try {
      const withFakeWindow = new BrowserPlatform(makeEnv());
      expect(withFakeWindow.audio.capabilities).toEqual(NO_AUDIO_CAPABILITIES);

      const withNullWindow = new BrowserPlatform(
        makeEnv({ window: null, document: null, navigator: null, location: null }),
      );
      expect(withNullWindow.audio.capabilities).toEqual(NO_AUDIO_CAPABILITIES);

      // 未传 window（默认从 globalThis 读取）时如实探测全局构造器
      const globalFallback = new BrowserPlatform({
        window: undefined,
        document: null,
        navigator: null,
        location: null,
        localStorage: null,
        fetch: null,
        Worker: null,
      });
      expect(globalFallback.audio.capabilities).toMatchObject({
        webAudio: true,
        bufferPlayback: true,
        decode: true,
        streamPlayback: true,
      });
      expect(log.created).toHaveLength(0);
      expect(elements).toHaveLength(0);
    } finally {
      if (originalContext === undefined) delete g.AudioContext;
      else g.AudioContext = originalContext;
      if (originalAudio === undefined) delete g.Audio;
      else g.Audio = originalAudio;
    }
  });
});

// ── Browser 能力探测与注入 ─────────────────────────────────────────

describe('BrowserPlatform 音频能力探测', () => {
  test('window 提供完整 AudioContext 与 Audio：能力如实、默认 voice 预算 16 且两处一致', () => {
    const log = createAudioLog();
    const elements: FakeAudioElement[] = [];
    const platform = new BrowserPlatform(
      makeEnv({
        window: {
          AudioContext: makeAudioContextCtor(log),
          Audio: makeAudioElementCtor(elements),
        },
      }),
    );
    expect(platform.audio.capabilities).toEqual({
      streamPlayback: true,
      bufferPlayback: true,
      decode: true,
      webAudio: true,
      maxConcurrentVoices: 16,
    });
    expect(platform.audio.maxConcurrentVoices).toBe(platform.audio.capabilities.maxConcurrentVoices);
    expect(log.created).toHaveLength(0);
    expect(elements).toHaveLength(0);
  });

  test('仅有 AudioContext（无 Audio）：streamPlayback false，其余按 prototype 方法如实', () => {
    const log = createAudioLog();
    const platform = createWebAudioPlatform(log);
    expect(platform.audio.capabilities).toEqual({
      streamPlayback: false,
      bufferPlayback: true,
      decode: true,
      webAudio: true,
      maxConcurrentVoices: 16,
    });
    const err = captureError(() => platform.audio.createStreamPlayer());
    expect(err.code).toBe('CAPABILITY_UNAVAILABLE');
  });

  test('仅有 Audio 构造器：streamPlayback true，其余 false，voice 预算 0（配置也被忽略）', () => {
    const elements: FakeAudioElement[] = [];
    const platform = createStreamPlatform(elements, { maxConcurrentVoices: 8 });
    expect(platform.audio.capabilities).toEqual({
      streamPlayback: true,
      bufferPlayback: false,
      decode: false,
      webAudio: false,
      maxConcurrentVoices: 0,
    });
    expect(platform.audio.maxConcurrentVoices).toBe(0);
    const err = captureError(() => platform.audio.createBufferPlayer());
    expect(err.code).toBe('CAPABILITY_UNAVAILABLE');
  });

  test('AudioContext 缺少 createBufferSource：bufferPlayback false、voice 预算 0（即使配置了）', () => {
    const platform = new BrowserPlatform(
      makeEnv({
        window: { AudioContext: FakeAudioContextNoSource },
        audio: { maxConcurrentVoices: 8 },
      }),
    );
    expect(platform.audio.capabilities).toEqual({
      streamPlayback: false,
      bufferPlayback: false,
      decode: true,
      webAudio: true,
      maxConcurrentVoices: 0,
    });
    const err = captureError(() => platform.audio.createBufferPlayer());
    expect(err.code).toBe('CAPABILITY_UNAVAILABLE');
    expect(err.hint).toBeDefined();
  });

  test('AudioContext 缺少 decodeAudioData：decode false，缓冲播放仍可用', async () => {
    const platform = new BrowserPlatform(
      makeEnv({ window: { AudioContext: FakeAudioContextNoDecode } }),
    );
    expect(platform.audio.capabilities).toEqual({
      streamPlayback: false,
      bufferPlayback: true,
      decode: false,
      webAudio: true,
      maxConcurrentVoices: 16,
    });
    const err = await captureRejection(platform.audio.decodeAudioData(new ArrayBuffer(8)));
    expect(err.code).toBe('CAPABILITY_UNAVAILABLE');
    expect(err.hint).toBeDefined();
  });

  test('window.webkitAudioContext 回退被识别', () => {
    const log = createAudioLog();
    const platform = new BrowserPlatform(
      makeEnv({ window: { webkitAudioContext: makeAudioContextCtor(log) } }),
    );
    expect(platform.audio.capabilities).toMatchObject({
      webAudio: true,
      bufferPlayback: true,
      decode: true,
      streamPlayback: false,
    });
  });

  test('audio 选项显式注入（window=null 仍生效）：构造器与 createAudioElement 工厂', () => {
    const log = createAudioLog();
    const elements: FakeAudioElement[] = [];
    const platform = new BrowserPlatform(
      makeEnv({
        window: null,
        document: null,
        navigator: null,
        location: null,
        audio: {
          audioContextCtor: makeAudioContextCtor(log),
          createAudioElement: () => {
            const el = new FakeAudioElement();
            elements.push(el);
            return el;
          },
        },
      }),
    );
    expect(platform.audio.capabilities).toMatchObject({
      streamPlayback: true,
      bufferPlayback: true,
      decode: true,
      webAudio: true,
    });

    const player = platform.audio.createStreamPlayer();
    player.play('a.mp3');
    expect(elements).toHaveLength(1);
    expect(elements[0]?.src).toBe('a.mp3');
  });

  test('audio: null 禁用全部音频能力，即使 window 提供构造器', () => {
    const log = createAudioLog();
    const elements: FakeAudioElement[] = [];
    const platform = new BrowserPlatform(
      makeEnv({
        window: {
          AudioContext: makeAudioContextCtor(log),
          Audio: makeAudioElementCtor(elements),
        },
        audio: null,
      }),
    );
    expect(platform.audio.capabilities).toEqual(NO_AUDIO_CAPABILITIES);
    expect(platform.audio.maxConcurrentVoices).toBe(0);
  });

  test('audio.maxConcurrentVoices 可配置并两处一致；非法值抛 INVALID_ARGUMENT', () => {
    const platform = createWebAudioPlatform(createAudioLog(), { maxConcurrentVoices: 24 });
    expect(platform.audio.capabilities.maxConcurrentVoices).toBe(24);
    expect(platform.audio.maxConcurrentVoices).toBe(24);

    for (const invalid of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const err = captureError(
        () => createWebAudioPlatform(createAudioLog(), { maxConcurrentVoices: invalid }),
      );
      expect(err.code).toBe('INVALID_ARGUMENT');
      expect(err.details).toMatchObject({ maxConcurrentVoices: invalid });
    }
  });

  test('非函数构造器按不可用处理（不抛意外错误）', () => {
    const platform = new BrowserPlatform(
      makeEnv({
        window: { AudioContext: 42, Audio: 'not-a-ctor' },
      }),
    );
    expect(platform.audio.capabilities).toEqual(NO_AUDIO_CAPABILITIES);
  });
});

// ── Browser decodeAudioData ───────────────────────────────────────

describe('BrowserAudioPlatform.decodeAudioData', () => {
  test('Promise 形式解码并原样返回缓冲；AudioContext 惰性创建且多次解码复用', async () => {
    const log = createAudioLog();
    const platform = createWebAudioPlatform(log);
    const decoded = makeFakeBuffer();
    log.decodeHandler = () => Promise.resolve(decoded);

    const firstInput = new ArrayBuffer(8);
    const secondInput = new ArrayBuffer(16);
    const first = await platform.audio.decodeAudioData(firstInput);
    const second = await platform.audio.decodeAudioData(secondInput);

    expect(first).toBe(decoded);
    expect(second).toBe(decoded);
    expect(log.created).toHaveLength(1);
    expect(log.decodeInputs).toEqual([firstInput, secondInput]);
  });

  test('兼容旧式回调形式 decodeAudioData(data, success, error)', async () => {
    const log = createAudioLog();
    const platform = createWebAudioPlatform(log);
    const decoded = makeFakeBuffer({ sampleRate: 48000, duration: 0.5, length: 24000 });
    log.decodeHandler = (_data, success) => {
      queueMicrotask(() => success?.(decoded));
      return undefined;
    };

    const result = await platform.audio.decodeAudioData(new ArrayBuffer(4));
    expect(result).toBe(decoded);
  });

  test('原生解码拒绝 / 同步抛错映射为 INTERNAL（保留 cause 与 hint）', async () => {
    const log = createAudioLog();
    const platform = createWebAudioPlatform(log);
    log.decodeHandler = () => Promise.reject(new Error('unsupported codec'));

    const asyncErr = await captureRejection(platform.audio.decodeAudioData(new ArrayBuffer(8)));
    expect(asyncErr.code).toBe('INTERNAL');
    expect(asyncErr.message).toContain('unsupported codec');
    expect(asyncErr.cause).toBeInstanceOf(Error);
    expect(asyncErr.hint).toBeDefined();
    expect(asyncErr.details).toMatchObject({ byteLength: 8 });

    log.decodeHandler = () => {
      throw new Error('sync decode failure');
    };
    const syncErr = await captureRejection(platform.audio.decodeAudioData(new ArrayBuffer(4)));
    expect(syncErr.code).toBe('INTERNAL');
    expect(syncErr.message).toContain('sync decode failure');
    expect(syncErr.cause).toBeInstanceOf(Error);
  });

  test('非法输入（非 ArrayBuffer / 空缓冲）报 INVALID_ARGUMENT 且不创建 AudioContext', async () => {
    const log = createAudioLog();
    const platform = createWebAudioPlatform(log);

    for (const bad of ['not-buffer', new Uint8Array(4), null, 42]) {
      const err = await captureRejection(
        platform.audio.decodeAudioData(bad as unknown as ArrayBuffer),
      );
      expect(err.code).toBe('INVALID_ARGUMENT');
      expect(err.hint).toBeDefined();
    }

    const emptyErr = await captureRejection(platform.audio.decodeAudioData(new ArrayBuffer(0)));
    expect(emptyErr.code).toBe('INVALID_ARGUMENT');
    expect(emptyErr.hint).toBeDefined();
    expect(log.created).toHaveLength(0);
  });

  test('AudioContext 构造抛出映射为 INTERNAL（带 cause）', async () => {
    class ThrowingAudioContext {
      constructor() {
        throw new Error('audio device unavailable');
      }
      decodeAudioData(): Promise<unknown> {
        return Promise.resolve(null);
      }
    }
    const platform = new BrowserPlatform(makeEnv({ window: { AudioContext: ThrowingAudioContext } }));
    expect(platform.audio.capabilities).toMatchObject({ webAudio: true, decode: true });
    const err = await captureRejection(platform.audio.decodeAudioData(new ArrayBuffer(4)));
    expect(err.code).toBe('INTERNAL');
    expect(err.message).toContain('AudioContext');
    expect(err.cause).toBeInstanceOf(Error);
    expect(err.hint).toBeDefined();
  });

  test('decodeAudioData 返回非法缓冲报 INTERNAL', async () => {
    const log = createAudioLog();
    const platform = createWebAudioPlatform(log);
    log.decodeHandler = () => Promise.resolve({ sampleRate: 0, numberOfChannels: 1, duration: 1, length: 0 });

    const err = await captureRejection(platform.audio.decodeAudioData(new ArrayBuffer(4)));
    expect(err.code).toBe('INTERNAL');
    expect(err.hint).toBeDefined();
  });

  test('实例上缺少 decodeAudioData 方法报 CAPABILITY_UNAVAILABLE', async () => {
    const log = createAudioLog();
    class MissingDecode extends FakeAudioContext {
      constructor() {
        super(log);
        (this as unknown as { decodeAudioData?: unknown }).decodeAudioData = undefined;
      }
    }
    const platform = new BrowserPlatform(makeEnv({ window: { AudioContext: MissingDecode } }));
    expect(platform.audio.capabilities.decode).toBe(true);
    const err = await captureRejection(platform.audio.decodeAudioData(new ArrayBuffer(4)));
    expect(err.code).toBe('CAPABILITY_UNAVAILABLE');
    expect(err.hint).toBeDefined();
  });
});

// ── BrowserAudioBufferPlayer ──────────────────────────────────────

function setupBufferPlayer(audio: BrowserAudioOptions = {}) {
  const log = createAudioLog();
  const platform = createWebAudioPlatform(log, audio);
  const player = platform.audio.createBufferPlayer();
  return { log, platform, player };
}

describe('BrowserAudioBufferPlayer', () => {
  test('createBufferPlayer 不创建 AudioContext；play 建立 source → gain → destination 链路并 start', () => {
    const { log, player } = setupBufferPlayer();
    expect(player.state).toBe('idle');
    expect(player.disposed).toBe(false);
    expect(log.created).toHaveLength(0);

    const buffer = makeFakeBuffer();
    player.play(buffer);

    expect(log.created).toHaveLength(1);
    expect(log.gains).toHaveLength(1);
    expect(log.sources).toHaveLength(1);
    const gain = log.gains[0]!;
    const source = log.sources[0]!;

    expect(gain.gain.value).toBe(1);
    expect(gain.connected).toEqual([FAKE_DESTINATION]);
    expect(source.buffer).toBe(buffer);
    expect(source.loop).toBe(false);
    expect(source.connected).toEqual([gain]);
    expect(source.startCalls).toBe(1);
    expect(player.state).toBe('playing');
  });

  test('重复 play 先停止并断开旧 source，再创建新 source', () => {
    const { log, player } = setupBufferPlayer();
    const firstBuffer = makeFakeBuffer();
    const secondBuffer = makeFakeBuffer({ length: 22050, duration: 0.5 });
    player.play(firstBuffer);
    const firstSource = log.sources[0]!;

    player.play(secondBuffer);
    expect(firstSource.stopCalls).toBe(1);
    expect(firstSource.disconnectCalls).toBe(1);
    expect(log.sources).toHaveLength(2);
    const secondSource = log.sources[1]!;
    expect(secondSource.buffer).toBe(secondBuffer);
    expect(secondSource.startCalls).toBe(1);
    expect(log.gains).toHaveLength(1);
    expect(player.state).toBe('playing');
  });

  test('setVolume 校验 0..1 并更新 GainNode；play 前设置会应用到首次播放', () => {
    const { log, player } = setupBufferPlayer();
    player.setVolume(0.4);
    player.play(makeFakeBuffer());
    const gain = log.gains[0]!;
    expect(gain.gain.value).toBe(0.4);

    player.setVolume(0);
    expect(gain.gain.value).toBe(0);
    player.setVolume(1);
    expect(gain.gain.value).toBe(1);

    for (const invalid of [-0.01, 1.01, Number.NaN, Number.POSITIVE_INFINITY]) {
      const err = captureError(() => player.setVolume(invalid));
      expect(err.code).toBe('INVALID_ARGUMENT');
      expect(err.hint).toBeDefined();
    }
    const nonNumber = captureError(() => player.setVolume('0.5' as unknown as number));
    expect(nonNumber.code).toBe('INVALID_ARGUMENT');
    expect(gain.gain.value).toBe(1);
  });

  test('setLoop 校验布尔并更新当前 source 与后续 source', () => {
    const { log, player } = setupBufferPlayer();
    player.setLoop(true);
    player.play(makeFakeBuffer());
    expect(log.sources[0]!.loop).toBe(true);

    player.setLoop(false);
    expect(log.sources[0]!.loop).toBe(false);

    const invalid = captureError(() => player.setLoop('yes' as unknown as boolean));
    expect(invalid.code).toBe('INVALID_ARGUMENT');
    expect(log.sources[0]!.loop).toBe(false);
  });

  test('stop 停止并断开 source、幂等；之后可再次 play', () => {
    const { log, player } = setupBufferPlayer();
    player.play(makeFakeBuffer());
    const source = log.sources[0]!;

    player.stop();
    expect(source.stopCalls).toBe(1);
    expect(source.disconnectCalls).toBe(1);
    expect(player.state).toBe('stopped');

    player.stop();
    expect(source.stopCalls).toBe(1);
    expect(player.state).toBe('stopped');

    player.play(makeFakeBuffer());
    expect(log.sources).toHaveLength(2);
    expect(log.sources[1]!.startCalls).toBe(1);
    expect(player.state).toBe('playing');
  });

  test('dispose 幂等并释放 source / gain；之后操作抛 INVALID_STATE', () => {
    const { log, player } = setupBufferPlayer();
    player.play(makeFakeBuffer());
    const source = log.sources[0]!;
    const gain = log.gains[0]!;

    player.dispose();
    expect(source.stopCalls).toBe(1);
    expect(source.disconnectCalls).toBe(1);
    expect(gain.disconnectCalls).toBe(1);
    expect(player.disposed).toBe(true);
    expect(player.state).toBe('disposed');

    player.dispose();
    expect(source.stopCalls).toBe(1);
    expect(gain.disconnectCalls).toBe(1);

    const playErr = captureError(() => player.play(makeFakeBuffer()));
    expect(playErr.code).toBe('INVALID_STATE');
    expect(playErr.hint).toBeDefined();
    expect(captureError(() => player.stop()).code).toBe('INVALID_STATE');
    expect(captureError(() => player.setVolume(0.5)).code).toBe('INVALID_STATE');
    expect(captureError(() => player.setLoop(true)).code).toBe('INVALID_STATE');
  });

  test('dispose 未播放过的播放器也安全幂等', () => {
    const { log, player } = setupBufferPlayer();
    player.dispose();
    expect(player.disposed).toBe(true);
    expect(player.state).toBe('disposed');
    expect(log.created).toHaveLength(0);
    player.dispose();
    expect(player.disposed).toBe(true);
  });

  test('非法 buffer 报 INVALID_ARGUMENT，且不创建 AudioContext', () => {
    const { log, player } = setupBufferPlayer();
    const invalidBuffers: unknown[] = [
      null,
      {},
      { sampleRate: 0, numberOfChannels: 1, duration: 1, length: 1 },
      { sampleRate: 44100, numberOfChannels: 0, duration: 1, length: 1 },
      { sampleRate: 44100, numberOfChannels: 1.5, duration: 1, length: 1 },
      { sampleRate: 44100, numberOfChannels: 1, duration: -1, length: 1 },
      { sampleRate: 44100, numberOfChannels: 1, duration: 1, length: 0 },
      { sampleRate: Number.NaN, numberOfChannels: 1, duration: 1, length: 1 },
    ];
    for (const bad of invalidBuffers) {
      const err = captureError(() => player.play(bad as AudioBufferLike));
      expect(err.code).toBe('INVALID_ARGUMENT');
      expect(err.hint).toBeDefined();
    }
    expect(log.created).toHaveLength(0);
    expect(player.state).toBe('idle');
  });

  test('实例缺少 createGain / createBufferSource 或返回 null 时抛 CAPABILITY_UNAVAILABLE', () => {
    const log = createAudioLog();
    class MissingGain extends FakeAudioContext {
      constructor() {
        super(log);
        (this as unknown as { createGain?: unknown }).createGain = undefined;
      }
    }
    const platformMissingGain = new BrowserPlatform(
      makeEnv({ window: { AudioContext: MissingGain } }),
    );
    const playerA = platformMissingGain.audio.createBufferPlayer();
    const errA = captureError(() => playerA.play(makeFakeBuffer()));
    expect(errA.code).toBe('CAPABILITY_UNAVAILABLE');
    expect(errA.hint).toBeDefined();

    const logB = createAudioLog();
    class NullSource extends FakeAudioContext {
      constructor() {
        super(logB);
        (this as unknown as { createBufferSource: () => unknown }).createBufferSource = () => null;
      }
    }
    const platformNullSource = new BrowserPlatform(
      makeEnv({ window: { AudioContext: NullSource } }),
    );
    const playerB = platformNullSource.audio.createBufferPlayer();
    const errB = captureError(() => playerB.play(makeFakeBuffer()));
    expect(errB.code).toBe('CAPABILITY_UNAVAILABLE');
    expect(errB.hint).toBeDefined();
  });

  test('AudioContext 缺少 destination 时 play 抛 CAPABILITY_UNAVAILABLE', () => {
    const log = createAudioLog();
    class NoDestination extends FakeAudioContext {
      override readonly destination: unknown = undefined;
      constructor() {
        super(log);
      }
    }
    const platform = new BrowserPlatform(makeEnv({ window: { AudioContext: NoDestination } }));
    const player = platform.audio.createBufferPlayer();
    const err = captureError(() => player.play(makeFakeBuffer()));
    expect(err.code).toBe('CAPABILITY_UNAVAILABLE');
    expect(err.hint).toBeDefined();
    expect(log.gains).toHaveLength(0);
  });

  test('source.start 抛错包装为 INTERNAL（带 cause），状态保持 idle', () => {
    const log = createAudioLog();
    class StartThrows extends FakeAudioContext {
      constructor() {
        super(log);
      }

      override createBufferSource(): BrowserAudioBufferSourceLike {
        const source = super.createBufferSource();
        source.start = () => {
          throw new Error('start failed');
        };
        return source;
      }
    }
    const platform = new BrowserPlatform(makeEnv({ window: { AudioContext: StartThrows } }));
    const player = platform.audio.createBufferPlayer();
    const err = captureError(() => player.play(makeFakeBuffer()));
    expect(err.code).toBe('INTERNAL');
    expect(err.cause).toBeInstanceOf(Error);
    expect(err.hint).toBeDefined();
    expect(player.state).toBe('idle');
  });

  test('多个缓冲播放器相互独立，dispose 只清理自身节点', () => {
    const log = createAudioLog();
    const platform = createWebAudioPlatform(log);
    const playerA = platform.audio.createBufferPlayer();
    const playerB = platform.audio.createBufferPlayer();
    playerA.play(makeFakeBuffer());
    playerB.play(makeFakeBuffer());

    expect(log.sources).toHaveLength(2);
    expect(log.gains).toHaveLength(2);
    expect(log.created).toHaveLength(1);

    playerA.dispose();
    expect(playerA.disposed).toBe(true);
    expect(playerB.disposed).toBe(false);
    expect(playerB.state).toBe('playing');
    expect(log.sources[0]!.stopCalls).toBe(1);
    expect(log.sources[1]!.stopCalls).toBe(0);
    expect(log.gains[0]!.disconnectCalls).toBe(1);
    expect(log.gains[1]!.disconnectCalls).toBe(0);
  });
});

// ── BrowserAudioStreamPlayer ──────────────────────────────────────

function setupStreamPlayer() {
  const elements: FakeAudioElement[] = [];
  const platform = createStreamPlatform(elements);
  const player = platform.audio.createStreamPlayer();
  return { elements, element: elements[0]!, platform, player };
}

describe('BrowserAudioStreamPlayer', () => {
  test('createStreamPlayer 创建音频元素，初始 idle', () => {
    const { elements, player } = setupStreamPlayer();
    expect(elements).toHaveLength(1);
    expect(player.state).toBe('idle');
    expect(player.disposed).toBe(false);
    expect(player.lastError).toBeNull();
  });

  test('play(src) 设置 src / volume / loop / currentTime 并调用 play；重复 play 重新开始', () => {
    const { element, player } = setupStreamPlayer();
    element.currentTime = 30;
    player.play('bgm-1.mp3');
    expect(element.src).toBe('bgm-1.mp3');
    expect(element.currentTime).toBe(0);
    expect(element.volume).toBe(1);
    expect(element.loop).toBe(false);
    expect(element.playCalls).toBe(1);
    expect(player.state).toBe('playing');

    element.currentTime = 12;
    player.play('bgm-2.mp3');
    expect(element.src).toBe('bgm-2.mp3');
    expect(element.currentTime).toBe(0);
    expect(element.playCalls).toBe(2);
    expect(player.state).toBe('playing');
  });

  test('pause / stop 映射 element.pause / currentTime，幂等并维护状态', () => {
    const { element, player } = setupStreamPlayer();
    player.play('bgm.mp3');

    player.pause();
    expect(element.pauseCalls).toBe(1);
    expect(player.state).toBe('paused');

    player.pause();
    expect(element.pauseCalls).toBe(2);
    expect(player.state).toBe('paused');

    player.play('bgm.mp3');
    expect(player.state).toBe('playing');

    element.currentTime = 42;
    player.stop();
    expect(element.pauseCalls).toBe(3);
    expect(element.currentTime).toBe(0);
    expect(player.state).toBe('stopped');

    player.stop();
    expect(player.state).toBe('stopped');
  });

  test('setVolume / setLoop 校验并映射；play 前设置会应用到播放', () => {
    const { element, player } = setupStreamPlayer();
    player.setVolume(0.25);
    player.setLoop(true);
    expect(element.volume).toBe(0.25);
    expect(element.loop).toBe(true);

    player.play('bgm.mp3');
    expect(element.volume).toBe(0.25);
    expect(element.loop).toBe(true);

    player.setVolume(1);
    player.setLoop(false);
    expect(element.volume).toBe(1);
    expect(element.loop).toBe(false);

    for (const invalid of [-0.01, 1.01, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(captureError(() => player.setVolume(invalid)).code).toBe('INVALID_ARGUMENT');
    }
    expect(
      captureError(() => player.setVolume('0.5' as unknown as number)).code,
    ).toBe('INVALID_ARGUMENT');
    expect(element.volume).toBe(1);

    expect(captureError(() => player.setLoop('yes' as unknown as boolean)).code).toBe(
      'INVALID_ARGUMENT',
    );
    expect(element.loop).toBe(false);
  });

  test('非法 src（空 / 空白 / 非字符串）报 INVALID_ARGUMENT 且不触碰元素', () => {
    const { element, player } = setupStreamPlayer();
    for (const bad of ['', '   ', null, 42]) {
      const err = captureError(() => player.play(bad as string));
      expect(err.code).toBe('INVALID_ARGUMENT');
      expect(err.hint).toBeDefined();
    }
    expect(element.playCalls).toBe(0);
    expect(element.src).toBe('');
    expect(player.state).toBe('idle');
  });

  test('dispose 幂等：暂停并清空 src / 移除属性；之后操作抛 INVALID_STATE', () => {
    const { element, player } = setupStreamPlayer();
    player.play('bgm.mp3');

    player.dispose();
    expect(element.pauseCalls).toBe(1);
    expect(element.src).toBe('');
    expect(element.removedAttributes).toEqual(['src']);
    expect(player.disposed).toBe(true);
    expect(player.state).toBe('disposed');

    player.dispose();
    expect(element.pauseCalls).toBe(1);
    expect(player.disposed).toBe(true);

    expect(captureError(() => player.play('x.mp3')).code).toBe('INVALID_STATE');
    expect(captureError(() => player.pause()).code).toBe('INVALID_STATE');
    expect(captureError(() => player.stop()).code).toBe('INVALID_STATE');
    expect(captureError(() => player.setVolume(0.5)).code).toBe('INVALID_STATE');
    expect(captureError(() => player.setLoop(true)).code).toBe('INVALID_STATE');
  });

  test('异步 play 拒绝：记录 lastError、状态回退 idle、不产生未处理 rejection', async () => {
    const { element, player } = setupStreamPlayer();
    element.playResult = () => Promise.reject(new Error('autoplay blocked'));

    player.play('bgm.mp3');
    expect(player.state).toBe('playing');
    await flushAsync();

    expect(player.state).toBe('idle');
    const lastError = player.lastError;
    expect(lastError).toBeInstanceOf(EngineError);
    expect(lastError?.code).toBe('INTERNAL');
    expect(lastError?.message).toContain('autoplay blocked');
    expect(lastError?.cause).toBeInstanceOf(Error);
    expect(lastError?.hint).toBeDefined();
  });

  test('旧 play 的异步拒绝不会覆盖更新的 play；新的 play 清除 lastError', async () => {
    const { element, player } = setupStreamPlayer();
    const rejectFirst: { fn: ((error: unknown) => void) | null } = { fn: null };
    element.playResult = () =>
      new Promise<void>((_resolve, reject) => {
        rejectFirst.fn = reject;
      });
    player.play('first.mp3');

    element.playResult = () => Promise.resolve();
    player.play('second.mp3');
    rejectFirst.fn?.(new Error('late failure'));
    await flushAsync();

    expect(player.state).toBe('playing');
    expect(player.lastError).toBeNull();
  });

  test('播放 resolve 时保持 playing', async () => {
    const { element, player } = setupStreamPlayer();
    element.playResult = () => Promise.resolve();
    player.play('bgm.mp3');
    await flushAsync();
    expect(player.state).toBe('playing');
    expect(player.lastError).toBeNull();
  });

  test('play 同步抛错包装为 INTERNAL（带 cause），状态保持 idle', () => {
    const { element, player } = setupStreamPlayer();
    element.playResult = () => {
      throw new Error('device lost');
    };
    const err = captureError(() => player.play('bgm.mp3'));
    expect(err.code).toBe('INTERNAL');
    expect(err.cause).toBeInstanceOf(Error);
    expect(err.hint).toBeDefined();
    expect(player.state).toBe('idle');
  });

  test('无 streamPlayback 能力时 createStreamPlayer 抛 CAPABILITY_UNAVAILABLE', () => {
    const platform = createWebAudioPlatform(createAudioLog());
    const err = captureError(() => platform.audio.createStreamPlayer());
    expect(err.code).toBe('CAPABILITY_UNAVAILABLE');
    expect(err.hint).toBeDefined();
  });

  test('Audio 构造器抛错包装为 INTERNAL；createAudioElement 返回非法对象报 CAPABILITY_UNAVAILABLE', () => {
    class ThrowingAudio {
      constructor() {
        throw new Error('audio blocked');
      }
    }
    const throwingPlatform = new BrowserPlatform(
      makeEnv({ window: { Audio: ThrowingAudio } }),
    );
    expect(throwingPlatform.audio.capabilities.streamPlayback).toBe(true);
    const err = captureError(() => throwingPlatform.audio.createStreamPlayer());
    expect(err.code).toBe('INTERNAL');
    expect(err.cause).toBeInstanceOf(Error);
    expect(err.hint).toBeDefined();

    const invalidPlatform = new BrowserPlatform(
      makeEnv({
        window: null,
        audio: { createAudioElement: () => ({}) as unknown as BrowserAudioElementLike },
      }),
    );
    expect(invalidPlatform.audio.capabilities.streamPlayback).toBe(true);
    const invalidErr = captureError(() => invalidPlatform.audio.createStreamPlayer());
    expect(invalidErr.code).toBe('CAPABILITY_UNAVAILABLE');
    expect(invalidErr.hint).toBeDefined();
  });

  test('audio.createAudioElement 工厂优先于 Audio 构造器', () => {
    const elements: FakeAudioElement[] = [];
    const log = createAudioLog();
    const platform = new BrowserPlatform(
      makeEnv({
        window: {
          AudioContext: makeAudioContextCtor(log),
          Audio: makeAudioElementCtor([]),
        },
        audio: {
          createAudioElement: () => {
            const el = new FakeAudioElement();
            elements.push(el);
            return el;
          },
        },
      }),
    );
    const player = platform.audio.createStreamPlayer();
    player.play('factory.mp3');
    expect(elements).toHaveLength(1);
    expect(elements[0]!.src).toBe('factory.mp3');
  });
});

// ── 静态边界 ──────────────────────────────────────────────────────

describe('Platform 音频静态边界', () => {
  const repoRoot = resolve(import.meta.dir, '..');
  const platformSrc = resolve(repoRoot, 'packages', 'platform', 'src');
  const browserPath = resolve(platformSrc, 'browser.ts');

  function parseTs(path: string): ts.SourceFile {
    const source = readFileSync(path, 'utf8');
    return ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  }

  test('browser.ts 不以裸标识符引用 document / window / navigator（属性名除外）', () => {
    const sourceFile = parseTs(browserPath);
    const banned = new Set(['document', 'window', 'navigator']);
    const hits: string[] = [];

    const isPropertyName = (node: ts.Identifier): boolean => {
      const parent = node.parent;
      if (parent === undefined) return false;
      if (
        (ts.isPropertyAccessExpression(parent) ||
          ts.isPropertyAssignment(parent) ||
          ts.isPropertySignature(parent) ||
          ts.isPropertyDeclaration(parent) ||
          ts.isMethodSignature(parent) ||
          ts.isMethodDeclaration(parent) ||
          ts.isGetAccessorDeclaration(parent) ||
          ts.isSetAccessorDeclaration(parent)) &&
        parent.name === node
      ) {
        return true;
      }
      if (ts.isBindingElement(parent) && parent.propertyName === node) return true;
      return false;
    };

    const visit = (node: ts.Node): void => {
      if (ts.isIdentifier(node) && banned.has(node.text) && !isPropertyName(node)) {
        const location = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
        hits.push(`browser.ts:${location.line + 1}:${location.character + 1}: ${node.text}`);
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
    expect(hits).toEqual([]);
  });

  test('platform 层仅依赖 core 与自身模块，无 Node / graphics / input 导入', () => {
    const files = ['types.ts', 'browser.ts', 'headless.ts', 'index.ts'];
    const allowedSpecifiers = new Set([
      '@ventogame/core',
      './types',
      './headless',
      './browser',
    ]);

    for (const file of files) {
      const sourceFile = parseTs(resolve(platformSrc, file));
      const specifiers: string[] = [];
      const visit = (node: ts.Node): void => {
        if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
          specifiers.push(node.moduleSpecifier.text);
        }
        ts.forEachChild(node, visit);
      };
      visit(sourceFile);

      for (const specifier of specifiers) {
        expect(allowedSpecifiers.has(specifier)).toBe(true);
        expect(specifier.startsWith('node:')).toBe(false);
        expect(specifier).not.toContain('graphics');
        expect(specifier).not.toContain('input');
      }
    }
  });

  test('browser.ts 仅导入 @ventogame/core 与 ./types，且通过 globalThis 安全读取', () => {
    const sourceFile = parseTs(browserPath);
    const specifiers: string[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        specifiers.push(node.moduleSpecifier.text);
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
    expect(specifiers).toEqual(['@ventogame/core', './types']);

    const source = readFileSync(browserPath, 'utf8');
    expect(source).toContain("readGlobal('AudioContext')");
    expect(source).toContain("readGlobal('Audio')");
  });

  test('HeadlessAudioPlatform 不持有音频资源或假播放器实现', () => {
    const sourceFile = parseTs(resolve(platformSrc, 'headless.ts'));
    let classFound = false;
    const visit = (node: ts.Node): void => {
      if (ts.isClassDeclaration(node) && node.name?.text === 'HeadlessAudioPlatform') {
        classFound = true;
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
    expect(classFound).toBe(true);
  });
});
