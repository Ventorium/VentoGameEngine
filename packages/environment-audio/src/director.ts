/**
 * `EnvironmentAudioDirector`：把环境音频计划同步到平台流式播放器。
 *
 * 职责边界：
 * - 只读取 `EnvironmentController` 的 `uniformVersion` / `uniforms` 与 `deriveEnvironmentAudioPlan()` 的纯数据计划；
 *   不推进时间、不调用 `controller.update`、不拥有或销毁 controller；
 * - 只经由 `AudioPlatform` / `AudioStreamPlayer` 接口操作播放器，不实现音频后端、不加载音频资源；
 * - 按环境版本变化工作：版本未变时复用缓存结果、不调用任何播放器方法；不逐帧遍历场景物体（层固定 6 个）；
 * - 懒创建播放器：仅当已配置音源的层计划增益 > 0 且位于活动层上限内时才创建；
 * - 环境版本回到 0 增益时停止并保留播放器以便复用，`dispose()` 时显式释放全部播放器（不依赖 GC）。
 */

import { EngineError, isEngineError } from '@ventogame/core';
import {
  ENVIRONMENT_AUDIO_LAYER_ORDER,
  deriveEnvironmentAudioPlan,
} from '@ventogame/environment';
import type {
  EnvironmentAudioLayerId,
  EnvironmentAudioPlan,
  EnvironmentController,
} from '@ventogame/environment';
import type { AudioPlaybackState, AudioPlatform, AudioStreamPlayer } from '@ventogame/platform';

import type {
  EnvironmentAudioDirectorOptions,
  EnvironmentAudioErrorEvent,
  EnvironmentAudioErrorOperation,
  EnvironmentAudioLayerError,
  EnvironmentAudioLayerState,
  EnvironmentAudioSyncResult,
} from './types';

/**
 * `maxActiveLayers` 截断时的确定性优先级（靠前优先）。
 * 先按计划增益降序排列；增益完全相等时用此顺序打破平局。
 */
export const ENVIRONMENT_AUDIO_LAYER_PRIORITY: readonly EnvironmentAudioLayerId[] = Object.freeze([
  'rain',
  'snow',
  'fog',
  'wind',
  'night',
  'clear',
] as const);

const LAYER_IDS: ReadonlySet<string> = new Set(ENVIRONMENT_AUDIO_LAYER_ORDER);

interface LayerRuntime {
  readonly src: string | null;
  player: AudioStreamPlayer | null;
  loopApplied: boolean;
  appliedVolume: number | null;
}

interface ParsedOptions {
  readonly controller: EnvironmentController;
  readonly sources: Record<EnvironmentAudioLayerId, string | null>;
  readonly maxActiveLayers: number;
  readonly masterGain: number;
  readonly autoSync: boolean;
  readonly createPlayer: () => AudioStreamPlayer;
  readonly onError: ((event: EnvironmentAudioErrorEvent) => void) | undefined;
}

function fail(path: string, message: string, hint: string, extra?: Record<string, unknown>): never {
  throw new EngineError('INVALID_ARGUMENT', `${path}: ${message}`, {
    details: { path, ...(extra ?? {}) },
    hint,
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isLayerId(value: unknown): value is EnvironmentAudioLayerId {
  return typeof value === 'string' && LAYER_IDS.has(value);
}

function normalizeError(rawError: unknown, fallbackMessage: string): EngineError {
  if (isEngineError(rawError)) return rawError;
  const message = rawError instanceof Error ? rawError.message : String(rawError);
  return new EngineError('INTERNAL', `${fallbackMessage}: ${message}`, {
    cause: rawError,
    hint: 'inspect the platform AudioStreamPlayer implementation and the underlying error cause',
  });
}

function readSrc(value: unknown, path: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    fail(path, 'must be a non-empty string', 'provide a non-empty audio source URL or path');
  }
  return value;
}

function readUnitInterval(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    fail(path, 'must be a finite number between 0 and 1', 'provide a finite number in [0, 1] (no clamping)', {
      value,
    });
  }
  return value;
}

function readMaxActiveLayers(value: unknown): number {
  if (value === undefined) return ENVIRONMENT_AUDIO_LAYER_ORDER.length;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    fail(
      'maxActiveLayers',
      'must be an integer >= 1',
      'omit maxActiveLayers (default 6) or provide an integer >= 1; this is an application-level cap, not a platform limit',
      { value },
    );
  }
  return value;
}

function isEnvironmentController(value: unknown): value is EnvironmentController {
  if (!isRecord(value)) return false;
  const version = value['uniformVersion'];
  return (
    typeof value['subscribe'] === 'function' &&
    typeof version === 'number' &&
    Number.isFinite(version) &&
    isRecord(value['uniforms'])
  );
}

function parseAudio(value: unknown): { readonly audio: AudioPlatform; readonly streamPlayback: boolean } {
  if (!isRecord(value)) {
    fail(
      'audio',
      'must be an AudioPlatform object',
      'pass the platform AudioPlatform (platform.audio or an interface-compatible fake)',
    );
  }
  if (typeof value['createStreamPlayer'] !== 'function') {
    fail(
      'audio.createStreamPlayer',
      'must be a function',
      'provide an AudioPlatform implementation with createStreamPlayer()',
    );
  }
  const capabilities = value['capabilities'];
  if (!isRecord(capabilities)) {
    fail(
      'audio.capabilities',
      'must be an object',
      'AudioPlatform.capabilities must describe streamPlayback and other audio capabilities',
    );
  }
  const streamPlayback = capabilities['streamPlayback'];
  if (typeof streamPlayback !== 'boolean') {
    fail(
      'audio.capabilities.streamPlayback',
      'must be a boolean',
      'provide an AudioPlatform whose capabilities.streamPlayback is a boolean fact',
    );
  }
  return { audio: value as unknown as AudioPlatform, streamPlayback };
}

function emptySources(): Record<EnvironmentAudioLayerId, string | null> {
  return {
    clear: null,
    night: null,
    rain: null,
    snow: null,
    fog: null,
    wind: null,
  };
}

function parseSources(sourcesValue: unknown, layersValue: unknown): Record<EnvironmentAudioLayerId, string | null> {
  if (sourcesValue !== undefined && layersValue !== undefined) {
    fail(
      'layers',
      'provide either sources or layers, not both',
      'pass sources: { rain: "..." } or layers: [{ layer: "rain", src: "..." }], not both',
    );
  }
  const byLayer = emptySources();

  if (sourcesValue !== undefined) {
    if (!isRecord(sourcesValue)) {
      fail(
        'sources',
        'must be an object mapping layer ids to src strings',
        'pass sources: Partial<Record<EnvironmentAudioLayerId, string>>',
      );
    }
    for (const key of Object.keys(sourcesValue)) {
      if (!isLayerId(key)) {
        fail(
          `sources.${key}`,
          `unknown audio layer "${key}"`,
          `allowed layers: ${ENVIRONMENT_AUDIO_LAYER_ORDER.join(', ')}`,
          { allowed: [...ENVIRONMENT_AUDIO_LAYER_ORDER] },
        );
      }
      const value = sourcesValue[key];
      if (value === undefined) continue;
      byLayer[key] = readSrc(value, `sources.${key}`);
    }
    return byLayer;
  }

  if (layersValue !== undefined) {
    if (!Array.isArray(layersValue)) {
      fail(
        'layers',
        'must be an array of { layer, src }',
        'pass layers: readonly { layer: EnvironmentAudioLayerId; src: string }[]',
      );
    }
    const seen = new Set<EnvironmentAudioLayerId>();
    for (let index = 0; index < layersValue.length; index += 1) {
      const entry: unknown = layersValue[index];
      if (!isRecord(entry)) {
        fail(
          `layers[${index}]`,
          'must be an object with layer and src',
          'provide { layer: EnvironmentAudioLayerId, src: non-empty string }',
        );
      }
      const layerRaw = entry['layer'];
      if (!isLayerId(layerRaw)) {
        fail(
          `layers[${index}].layer`,
          `unknown audio layer ${JSON.stringify(layerRaw)}`,
          `allowed layers: ${ENVIRONMENT_AUDIO_LAYER_ORDER.join(', ')}`,
          { allowed: [...ENVIRONMENT_AUDIO_LAYER_ORDER] },
        );
      }
      if (seen.has(layerRaw)) {
        fail(
          `layers[${index}].layer`,
          `duplicate source for layer "${layerRaw}"`,
          'configure each layer at most once',
          { layer: layerRaw },
        );
      }
      const src = readSrc(entry['src'], `layers[${index}].src`);
      byLayer[layerRaw] = src;
      seen.add(layerRaw);
    }
    return byLayer;
  }

  return byLayer;
}

function parseOptions(options: EnvironmentAudioDirectorOptions): ParsedOptions {
  if (!isRecord(options)) {
    fail(
      'options',
      'must be an EnvironmentAudioDirectorOptions object',
      'pass { controller, audio, sources? / layers? }',
    );
  }
  const raw = options as unknown as Record<string, unknown>;

  const controllerRaw = raw['controller'];
  if (!isEnvironmentController(controllerRaw)) {
    fail(
      'controller',
      'must be an EnvironmentController',
      'pass an EnvironmentController (subscribe/uniforms/uniformVersion are used)',
    );
  }

  const { audio, streamPlayback } = parseAudio(raw['audio']);
  const sources = parseSources(raw['sources'], raw['layers']);
  const maxActiveLayers = readMaxActiveLayers(raw['maxActiveLayers']);

  const masterGainRaw = raw['masterGain'];
  const masterGain =
    masterGainRaw === undefined ? 1 : readUnitInterval(masterGainRaw, 'masterGain');

  let autoSync = true;
  const autoSyncRaw = raw['autoSync'];
  if (autoSyncRaw !== undefined) {
    if (typeof autoSyncRaw !== 'boolean') {
      fail(
        'autoSync',
        'must be a boolean',
        'pass true (subscribe to controller + initial sync) or false (manual sync only)',
      );
    }
    autoSync = autoSyncRaw;
  }

  let createPlayer: () => AudioStreamPlayer;
  const createPlayerRaw = raw['createPlayer'];
  if (createPlayerRaw === undefined) {
    createPlayer = () => audio.createStreamPlayer();
  } else if (typeof createPlayerRaw === 'function') {
    createPlayer = createPlayerRaw as () => AudioStreamPlayer;
  } else {
    fail(
      'createPlayer',
      'must be a function returning an AudioStreamPlayer',
      'omit createPlayer to use audio.createStreamPlayer()',
    );
  }

  let onError: ((event: EnvironmentAudioErrorEvent) => void) | undefined;
  const onErrorRaw = raw['onError'];
  if (onErrorRaw !== undefined) {
    if (typeof onErrorRaw !== 'function') {
      fail('onError', 'must be a function', 'omit onError or pass (event: EnvironmentAudioErrorEvent) => void');
    }
    onError = onErrorRaw as (event: EnvironmentAudioErrorEvent) => void;
  }

  if (!streamPlayback) {
    throw new EngineError(
      'CAPABILITY_UNAVAILABLE',
      'environment audio requires stream playback, but audio.capabilities.streamPlayback is false',
      {
        details: { capability: 'audio.streamPlayback' },
        hint: 'provide an AudioPlatform with capabilities.streamPlayback === true, or disable environment audio in this environment; no player is created and no fake playback is provided',
      },
    );
  }

  return {
    controller: controllerRaw,
    sources,
    maxActiveLayers,
    masterGain,
    autoSync,
    createPlayer,
    onError,
  };
}

function createRuntimes(
  sources: Record<EnvironmentAudioLayerId, string | null>,
): Record<EnvironmentAudioLayerId, LayerRuntime> {
  return {
    clear: { src: sources.clear, player: null, loopApplied: false, appliedVolume: null },
    night: { src: sources.night, player: null, loopApplied: false, appliedVolume: null },
    rain: { src: sources.rain, player: null, loopApplied: false, appliedVolume: null },
    snow: { src: sources.snow, player: null, loopApplied: false, appliedVolume: null },
    fog: { src: sources.fog, player: null, loopApplied: false, appliedVolume: null },
    wind: { src: sources.wind, player: null, loopApplied: false, appliedVolume: null },
  };
}

function gainsFromPlan(plan: EnvironmentAudioPlan): Record<EnvironmentAudioLayerId, number> {
  const gains: Record<EnvironmentAudioLayerId, number> = {
    clear: 0,
    night: 0,
    rain: 0,
    snow: 0,
    fog: 0,
    wind: 0,
  };
  for (const layer of plan.layers) {
    gains[layer.id] = layer.gain;
  }
  return gains;
}

function layerPriorityIndex(id: EnvironmentAudioLayerId): number {
  const index = ENVIRONMENT_AUDIO_LAYER_PRIORITY.indexOf(id);
  return index < 0 ? ENVIRONMENT_AUDIO_LAYER_PRIORITY.length : index;
}

/**
 * 环绕音频导演。
 *
 * - `autoSync: true`（默认）：构造时立即同步一次并订阅 `controller`；之后仅在环境版本变化时
 *   由订阅回调更新播放器（`controller.update` 触发版本变化时才工作，不要求每帧调用导演）。
 * - `autoSync: false`：构造不创建播放器、不订阅；调用方显式 `sync()`（版本未变时零操作）。
 */
export class EnvironmentAudioDirector {
  private readonly controller: EnvironmentController;
  private readonly createPlayer: () => AudioStreamPlayer;
  private readonly onError: ((event: EnvironmentAudioErrorEvent) => void) | undefined;
  private readonly runtimes: Record<EnvironmentAudioLayerId, LayerRuntime>;
  private readonly maxActiveLayers: number;
  private masterGainMultiplier: number;
  private lastSyncedVersion: number | null = null;
  private currentResult: EnvironmentAudioSyncResult | null = null;
  private unchangedResult: EnvironmentAudioSyncResult | null = null;
  private unsubscribe: (() => void) | null = null;
  private disposedFlag = false;
  private lastErrorValue: EngineError | null = null;
  private errorReportedInSync = false;

  constructor(options: EnvironmentAudioDirectorOptions) {
    const parsed = parseOptions(options);
    this.controller = parsed.controller;
    this.createPlayer = parsed.createPlayer;
    this.onError = parsed.onError;
    this.runtimes = createRuntimes(parsed.sources);
    this.maxActiveLayers = parsed.maxActiveLayers;
    this.masterGainMultiplier = parsed.masterGain;

    if (parsed.autoSync) {
      try {
        this.performSync(this.controller.uniformVersion, true);
        this.unsubscribe = this.controller.subscribe(this.handleUniformsChange);
      } catch (error) {
        this.releasePlayersAfterFailedConstruction();
        throw error;
      }
    }
  }

  /** 是否已释放。 */
  get disposed(): boolean {
    return this.disposedFlag;
  }

  /** 额外的全局增益乘数（0..1，默认 1）。 */
  get masterGain(): number {
    return this.masterGainMultiplier;
  }

  /** 最近一次观察到的错误（同步抛错 / play lastError / dispose 错误）；不会自动清空。 */
  get lastError(): EngineError | null {
    return this.lastErrorValue;
  }

  /** 最近一次实际同步（`changed: true`）的结果快照；未同步或已 dispose 时为 `null`。 */
  get lastSyncResult(): EnvironmentAudioSyncResult | null {
    return this.currentResult;
  }

  /**
   * 手动同步（也用于 `autoSync: false` 或立即重试）。
   *
   * 读取 `controller.uniformVersion`：版本未变且上次同步成功时直接返回缓存的未变化结果
   * （`changed: false`、所有计数字段为 0、不调用任何播放器方法、复用同一冻结对象）。
   * `createStreamPlayer` / `createPlayer` 抛出的错误原样传播；层内播放器方法同步抛错被捕获记录到
   * 结果的 `layerErrors` 并继续处理其他层。
   */
  sync(): EnvironmentAudioSyncResult {
    this.assertNotDisposed('sync');
    return this.performSync(this.controller.uniformVersion, false);
  }

  /**
   * 运行时修改全局增益乘数（校验 0..1 有限数），并在变化时强制重新同步音量
   * （即使环境版本未变）。值未变时等同于一次普通 `sync()`（通常零操作）。
   */
  setMasterGain(gain: number): EnvironmentAudioSyncResult {
    this.assertNotDisposed('setMasterGain');
    const next = readUnitInterval(gain, 'masterGain');
    const version = this.controller.uniformVersion;
    if (next === this.masterGainMultiplier) {
      return this.performSync(version, false);
    }
    this.masterGainMultiplier = next;
    return this.performSync(version, true);
  }

  /**
   * 取消订阅并显式释放全部已创建播放器（每个播放器 `dispose()` 一次，错误隔离并记录）。
   * 幂等；不销毁 controller、不调用 `controller.dispose()`。dispose 后 `sync()` / `setMasterGain()`
   * 抛 `INVALID_STATE`。
   */
  dispose(): void {
    if (this.disposedFlag) return;
    this.disposedFlag = true;

    const unsubscribe = this.unsubscribe;
    this.unsubscribe = null;
    if (unsubscribe !== null) {
      try {
        unsubscribe();
      } catch (error) {
        this.reportDirectorError('unsubscribe', error);
      }
    }

    for (const id of ENVIRONMENT_AUDIO_LAYER_ORDER) {
      const runtime = this.runtimes[id];
      const player = runtime.player;
      runtime.player = null;
      runtime.loopApplied = false;
      runtime.appliedVolume = null;
      if (player === null) continue;
      try {
        player.dispose();
      } catch (error) {
        this.reportLayerError(id, 'dispose-player', error, null);
      }
    }

    this.currentResult = null;
    this.unchangedResult = null;
    this.lastSyncedVersion = null;
    this.errorReportedInSync = false;
  }

  private readonly handleUniformsChange = (): void => {
    if (this.disposedFlag) return;
    try {
      this.performSync(this.controller.uniformVersion, false);
    } catch (error) {
      if (!this.errorReportedInSync) {
        this.errorReportedInSync = true;
        this.reportDirectorError('sync', error);
      }
    }
  };

  private performSync(version: number, force: boolean): EnvironmentAudioSyncResult {
    if (!force && this.lastSyncedVersion === version && this.unchangedResult !== null) {
      return this.unchangedResult;
    }

    this.errorReportedInSync = false;
    this.unchangedResult = null;

    const plan = deriveEnvironmentAudioPlan(this.controller.uniforms);
    const gains = gainsFromPlan(plan);

    const candidates = ENVIRONMENT_AUDIO_LAYER_ORDER.filter(
      (id) => this.runtimes[id].src !== null && gains[id] > 0,
    );
    if (candidates.length > this.maxActiveLayers) {
      candidates.sort((a, b) => {
        const gainDiff = gains[b] - gains[a];
        if (gainDiff !== 0) return gainDiff > 0 ? 1 : -1;
        return layerPriorityIndex(a) - layerPriorityIndex(b);
      });
      candidates.length = this.maxActiveLayers;
    }
    const selected = new Set<EnvironmentAudioLayerId>(candidates);

    const layerErrors: EnvironmentAudioLayerError[] = [];
    const playErrors: Partial<Record<EnvironmentAudioLayerId, string>> = {};
    let createdPlayers = 0;
    let volumeUpdates = 0;
    let playCalls = 0;
    let stopCalls = 0;

    for (const id of ENVIRONMENT_AUDIO_LAYER_ORDER) {
      const runtime = this.runtimes[id];
      const src = runtime.src;
      const gain = gains[id];
      const volume = plan.masterGain * gain * this.masterGainMultiplier;
      if (src === null) continue;

      if (!selected.has(id)) {
        const player = runtime.player;
        if (player !== null) {
          const playerState = player.state;
          if (playerState === 'playing' || playerState === 'paused') {
            stopCalls += 1;
            try {
              player.stop();
            } catch (error) {
              this.reportLayerError(id, 'stop', error, layerErrors);
            }
          }
        }
        continue;
      }

      if (runtime.player === null) {
        let created: AudioStreamPlayer;
        try {
          created = this.createPlayer();
        } catch (error) {
          this.errorReportedInSync = true;
          this.reportLayerError(id, 'create-player', error, layerErrors);
          throw error;
        }
        runtime.player = created;
        runtime.loopApplied = false;
        runtime.appliedVolume = null;
        createdPlayers += 1;
      }

      const player = runtime.player;
      const playerState = player.state;

      if (playerState === 'playing') {
        if (runtime.appliedVolume !== volume) {
          volumeUpdates += 1;
          try {
            player.setVolume(volume);
            runtime.appliedVolume = volume;
          } catch (error) {
            this.reportLayerError(id, 'set-volume', error, layerErrors);
          }
        }
        this.observePlayerLastError(id, player, playErrors);
        continue;
      }

      if (!runtime.loopApplied) {
        try {
          player.setLoop(true);
          runtime.loopApplied = true;
        } catch (error) {
          this.reportLayerError(id, 'set-loop', error, layerErrors);
          continue;
        }
      }

      volumeUpdates += 1;
      try {
        player.setVolume(volume);
        runtime.appliedVolume = volume;
      } catch (error) {
        this.reportLayerError(id, 'set-volume', error, layerErrors);
        continue;
      }

      playCalls += 1;
      let playThrew = false;
      try {
        player.play(src);
      } catch (error) {
        playThrew = true;
        this.reportLayerError(id, 'play', error, layerErrors);
      }
      if (!playThrew) {
        this.observePlayerLastError(id, player, playErrors);
      }
    }

    const layers: EnvironmentAudioLayerState[] = [];
    const activeLayers: EnvironmentAudioLayerId[] = [];
    const unconfiguredLayers: EnvironmentAudioLayerId[] = [];

    for (const id of ENVIRONMENT_AUDIO_LAYER_ORDER) {
      const runtime = this.runtimes[id];
      const gain = gains[id];
      const volume = plan.masterGain * gain * this.masterGainMultiplier;
      const configured = runtime.src !== null;
      const player = runtime.player;
      const playerState: AudioPlaybackState | null = player === null ? null : player.state;
      const active = playerState === 'playing';
      layers.push(
        Object.freeze({
          id,
          gain,
          volume,
          configured,
          active,
          playerCreated: player !== null,
          playerState,
        }),
      );
      if (active) activeLayers.push(id);
      if (!configured && gain > 0) unconfiguredLayers.push(id);
    }

    const frozenLayers = Object.freeze(layers);
    const frozenActive = Object.freeze(activeLayers);
    const frozenUnconfigured = Object.freeze(unconfiguredLayers);
    const frozenPlayErrors = Object.freeze({ ...playErrors });
    const frozenLayerErrors = Object.freeze(layerErrors);

    const result: EnvironmentAudioSyncResult = Object.freeze({
      changed: true,
      uniformVersion: version,
      layers: frozenLayers,
      activeLayers: frozenActive,
      unconfiguredLayers: frozenUnconfigured,
      createdPlayers,
      volumeUpdates,
      playCalls,
      stopCalls,
      playErrors: frozenPlayErrors,
      layerErrors: frozenLayerErrors,
    });

    const unchanged: EnvironmentAudioSyncResult = Object.freeze({
      changed: false,
      uniformVersion: version,
      layers: frozenLayers,
      activeLayers: frozenActive,
      unconfiguredLayers: frozenUnconfigured,
      createdPlayers: 0,
      volumeUpdates: 0,
      playCalls: 0,
      stopCalls: 0,
      playErrors: frozenPlayErrors,
      layerErrors: frozenLayerErrors,
    });

    this.lastSyncedVersion = version;
    this.currentResult = result;
    this.unchangedResult = unchanged;
    return result;
  }

  private observePlayerLastError(
    id: EnvironmentAudioLayerId,
    player: AudioStreamPlayer,
    playErrors: Partial<Record<EnvironmentAudioLayerId, string>>,
  ): void {
    const lastError = player.lastError;
    if (lastError === null) return;
    if (Object.hasOwn(playErrors, id)) return;
    const normalized = isEngineError(lastError)
      ? lastError
      : normalizeError(lastError, 'environment audio play failed');
    playErrors[id] = normalized.message;
    this.lastErrorValue = normalized;
    const event: EnvironmentAudioLayerError = Object.freeze({
      layer: id,
      operation: 'play',
      error: normalized,
    });
    this.notifyOnError(event);
  }

  private reportLayerError(
    layer: EnvironmentAudioLayerId,
    operation: EnvironmentAudioErrorOperation,
    rawError: unknown,
    sink: EnvironmentAudioLayerError[] | null,
  ): void {
    const error = normalizeError(rawError, `environment audio ${operation} failed`);
    const event: EnvironmentAudioLayerError = Object.freeze({ layer, operation, error });
    if (sink !== null) sink.push(event);
    this.lastErrorValue = error;
    this.notifyOnError(event);
  }

  private reportDirectorError(operation: EnvironmentAudioErrorOperation, rawError: unknown): void {
    const error = normalizeError(rawError, `environment audio ${operation} failed`);
    const event: EnvironmentAudioErrorEvent = Object.freeze({ layer: null, operation, error });
    this.lastErrorValue = error;
    this.notifyOnError(event);
  }

  private notifyOnError(event: EnvironmentAudioErrorEvent): void {
    const onError = this.onError;
    if (onError === undefined) return;
    try {
      onError(event);
    } catch {
      // 错误回调本身抛错必须隔离，不得破坏同步、其他层或 controller 订阅。
    }
  }

  private assertNotDisposed(operation: string): void {
    if (!this.disposedFlag) return;
    throw new EngineError(
      'INVALID_STATE',
      `EnvironmentAudioDirector.${operation}() cannot be used after dispose()`,
      {
        details: { operation },
        hint: 'create a new EnvironmentAudioDirector after disposing the previous one',
      },
    );
  }

  private releasePlayersAfterFailedConstruction(): void {
    for (const id of ENVIRONMENT_AUDIO_LAYER_ORDER) {
      const runtime = this.runtimes[id];
      const player = runtime.player;
      runtime.player = null;
      runtime.loopApplied = false;
      runtime.appliedVolume = null;
      if (player === null) continue;
      try {
        player.dispose();
      } catch {
        // 构造已经失败：清理错误不得覆盖导致构造失败的原始错误。
      }
    }
    this.unsubscribe = null;
    this.disposedFlag = true;
  }
}
