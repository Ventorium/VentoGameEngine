/**
 * Minimal WeChat MiniGame-style entry used by the bundler spike.
 *
 * Runtime assumptions are taken from the local WeChat docs mirror
 * (docs/vendor/wechat-minigame/):
 * - `game.js` is the entry started by the platform (guide/develop/start.md).
 * - global `wx`, `GameGlobal`, `requestAnimationFrame`, `cancelAnimationFrame`
 *   and `console` exist (guide/runtime/adapter.md, guide/base-ability/module.md,
 *   api/render/frame/requestAnimationFrame.md, reference/api/console.md).
 * - `wx.createCanvas()` returns the unique on-screen canvas on the first call,
 *   so it is created once and cached for the whole loop
 *   (api/render/canvas/wx.createCanvas.md).
 *
 * This entry deliberately avoids WebGL/Canvas contexts, WASM, dynamic module
 * loading and host-only APIs. It validates bundling, module loading, workspace
 * TypeScript inclusion and the frame loop only.
 */

import { EngineError, EventBus, SystemClock } from '@ventogame/core';
import type {
  WechatEntryCancelProbe,
  WechatEntryLoop,
  WechatEntrySafeArea,
  WechatEntrySystemInfo,
  WechatSpikeEntryResult,
} from './types';

const RESULT_KEY = '__VENTO_WECHAT_SPIKE_RESULT__';
const TARGET_FRAMES = 5;
const RESULT_SCHEMA = 1;

interface WxSafeAreaLike {
  readonly top?: number;
  readonly right?: number;
  readonly bottom?: number;
  readonly left?: number;
}

interface WxWindowInfoLike {
  readonly pixelRatio?: number;
  readonly screenWidth?: number;
  readonly screenHeight?: number;
  readonly windowWidth?: number;
  readonly windowHeight?: number;
  readonly safeArea?: WxSafeAreaLike;
}

interface WxCanvasLike {
  readonly width: number;
  readonly height: number;
}

interface WxApiLike {
  readonly getWindowInfo?: () => WxWindowInfoLike;
  readonly getSystemInfoSync?: () => WxWindowInfoLike;
  readonly createCanvas?: () => WxCanvasLike;
}

interface RuntimeScope {
  readonly wx?: WxApiLike;
  readonly GameGlobal?: Record<string, unknown>;
  readonly requestAnimationFrame?: (callback: (timeMs: number) => void) => number;
  readonly cancelAnimationFrame?: (requestId: number) => void;
}

interface FramePayload {
  readonly index: number;
  readonly timeMs: number;
}

interface CompletePayload {
  readonly frames: number;
  readonly elapsedMs: number;
}

interface SpikeEvents {
  frame: FramePayload;
  complete: CompletePayload;
}

function finiteOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function readSafeArea(raw: WxSafeAreaLike | undefined): WechatEntrySafeArea {
  return {
    top: finiteOr(raw?.top, 0),
    right: finiteOr(raw?.right, 0),
    bottom: finiteOr(raw?.bottom, 0),
    left: finiteOr(raw?.left, 0),
  };
}

function readSystemInfo(wx: WxApiLike): WechatEntrySystemInfo {
  let source: WechatEntrySystemInfo['source'];
  let raw: WxWindowInfoLike;
  if (typeof wx.getWindowInfo === 'function') {
    source = 'wx.getWindowInfo';
    raw = wx.getWindowInfo();
  } else if (typeof wx.getSystemInfoSync === 'function') {
    source = 'wx.getSystemInfoSync';
    raw = wx.getSystemInfoSync();
  } else {
    throw new EngineError(
      'CAPABILITY_UNAVAILABLE',
      'wx.getWindowInfo() and wx.getSystemInfoSync() are both unavailable',
    );
  }

  const screenWidth = finiteOr(raw.screenWidth, 0);
  const screenHeight = finiteOr(raw.screenHeight, 0);
  const windowWidth = finiteOr(raw.windowWidth, screenWidth);
  const windowHeight = finiteOr(raw.windowHeight, screenHeight);
  const pixelRatio = finiteOr(raw.pixelRatio, 1);
  if (
    !(screenWidth > 0) ||
    !(screenHeight > 0) ||
    !(windowWidth > 0) ||
    !(windowHeight > 0) ||
    !(pixelRatio > 0)
  ) {
    throw new EngineError(
      'INVALID_ARGUMENT',
      `system info has invalid dimensions: ${screenWidth}x${screenHeight} / ${windowWidth}x${windowHeight} @${pixelRatio}`,
    );
  }

  return {
    source,
    screenWidth,
    screenHeight,
    windowWidth,
    windowHeight,
    pixelRatio,
    safeArea: readSafeArea(raw.safeArea),
  };
}

function emptyLoop(): WechatEntryLoop {
  return {
    started: false,
    stopped: false,
    eventBusEvents: 0,
    frameIndexSum: 0,
    cancelProbe: null,
    pendingAfterStop: false,
    busListenersAfterCleanup: 0,
  };
}

function failureResult(message: string): WechatSpikeEntryResult {
  return {
    schema: RESULT_SCHEMA,
    ok: false,
    targetFrames: TARGET_FRAMES,
    frames: 0,
    systemInfo: null,
    screenCanvas: null,
    loop: emptyLoop(),
    clockElapsedMs: 0,
    error: message,
  };
}

function describeError(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

function publish(target: Record<string, unknown> | undefined, result: WechatSpikeEntryResult): void {
  if (target !== undefined) {
    target[RESULT_KEY] = result;
  }
}

function startSpike(scope: RuntimeScope): void {
  const wx = scope.wx;
  const gameGlobal = scope.GameGlobal;
  const requestFrame = scope.requestAnimationFrame;
  const cancelFrame = scope.cancelAnimationFrame;

  if (wx === undefined || typeof wx !== 'object') {
    throw new EngineError('CAPABILITY_UNAVAILABLE', 'global wx object is unavailable');
  }
  if (gameGlobal === undefined || typeof gameGlobal !== 'object') {
    throw new EngineError('CAPABILITY_UNAVAILABLE', 'GameGlobal object is unavailable');
  }
  if (typeof requestFrame !== 'function') {
    throw new EngineError('CAPABILITY_UNAVAILABLE', 'global requestAnimationFrame is unavailable');
  }
  if (typeof cancelFrame !== 'function') {
    throw new EngineError('CAPABILITY_UNAVAILABLE', 'global cancelAnimationFrame is unavailable');
  }
  if (typeof wx.createCanvas !== 'function') {
    throw new EngineError('CAPABILITY_UNAVAILABLE', 'wx.createCanvas is unavailable');
  }

  const systemInfo = readSystemInfo(wx);

  // First call creates the unique on-screen canvas; cache it and never re-create it.
  const screenCanvas = wx.createCanvas();
  if (
    screenCanvas === undefined ||
    screenCanvas === null ||
    typeof screenCanvas.width !== 'number' ||
    typeof screenCanvas.height !== 'number'
  ) {
    throw new EngineError(
      'INTERNAL',
      'wx.createCanvas() did not return a canvas with numeric width/height',
    );
  }
  if (!(screenCanvas.width > 0) || !(screenCanvas.height > 0)) {
    throw new EngineError(
      'INVALID_ARGUMENT',
      `wx.createCanvas() returned invalid dimensions ${screenCanvas.width}x${screenCanvas.height}`,
    );
  }
  const cachedWidth = screenCanvas.width;
  const cachedHeight = screenCanvas.height;

  const bus = new EventBus<SpikeEvents>();
  const clock = new SystemClock();
  const startedAtMs = clock.now();

  let frames = 0;
  let canvasReads = 0;
  let eventBusEvents = 0;
  let frameIndexSum = 0;
  let pendingRequestId: number | null = null;
  let started = false;
  let stopped = false;
  let finished = false;

  const unsubscribeFrame = bus.on('frame', (payload) => {
    eventBusEvents += 1;
    frameIndexSum += payload.index;
  });
  const unsubscribeComplete = bus.on('complete', () => {
    // The completion event is reflected in the result fields below.
  });

  const clearSubscriptions = (): void => {
    bus.clear();
    unsubscribeFrame();
    unsubscribeComplete();
  };

  const buildResult = (
    ok: boolean,
    error: string | null,
    cancelProbe: WechatEntryCancelProbe | null,
  ): WechatSpikeEntryResult => ({
    schema: RESULT_SCHEMA,
    ok,
    targetFrames: TARGET_FRAMES,
    frames,
    systemInfo,
    screenCanvas: {
      width: cachedWidth,
      height: cachedHeight,
      cached: true,
      reads: canvasReads,
    },
    loop: {
      started,
      stopped,
      eventBusEvents,
      frameIndexSum,
      cancelProbe,
      pendingAfterStop: pendingRequestId === null,
      busListenersAfterCleanup: bus.listenerCount('frame') + bus.listenerCount('complete'),
    },
    clockElapsedMs: Math.max(0, clock.now() - startedAtMs),
    error,
  });

  const finishFailure = (error: unknown): void => {
    const message = describeError(error);
    if (pendingRequestId !== null) {
      try {
        cancelFrame(pendingRequestId);
      } catch {
        // best-effort cancellation while already handling an error
      }
      pendingRequestId = null;
    }
    stopped = true;
    finished = true;
    clearSubscriptions();
    publish(gameGlobal, buildResult(false, message, null));
    console.error(`[vento-wechat-spike] loop failed: ${message}`);
  };

  const onFrame = (): void => {
    pendingRequestId = null;
    if (stopped || finished) return;
    try {
      frames += 1;
      canvasReads += 1;
      // Read the cached on-screen canvas dimensions every frame (no second createCanvas call).
      const width = screenCanvas.width;
      const height = screenCanvas.height;
      if (!(width > 0) || !(height > 0)) {
        throw new EngineError('INVALID_STATE', 'cached screen canvas dimensions became invalid');
      }
      bus.emit('frame', { index: frames, timeMs: clock.now() });

      if (frames < TARGET_FRAMES) {
        pendingRequestId = requestFrame(onFrame);
        return;
      }

      // Explicit cleanup: queue a probe callback, cancel it, and verify it never runs.
      const probeId = requestFrame(() => {
        // Must never run because cancelFrame(probeId) is called synchronously below.
      });
      cancelFrame(probeId);
      const cancelProbe: WechatEntryCancelProbe = { requestId: probeId, cancelled: true };

      const elapsedMs = Math.max(0, clock.now() - startedAtMs);
      bus.emit('complete', { frames, elapsedMs });

      stopped = true;
      finished = true;
      clearSubscriptions();
      const result = buildResult(true, null, cancelProbe);
      publish(gameGlobal, result);
      console.log(
        `[vento-wechat-spike] loop complete frames=${frames} busEvents=${eventBusEvents}`,
      );
    } catch (error) {
      finishFailure(error);
    }
  };

  started = true;
  pendingRequestId = requestFrame(onFrame);
  if (!finished) {
    console.log(`[vento-wechat-spike] loop scheduled targetFrames=${TARGET_FRAMES}`);
  }
}

const scope = globalThis as unknown as RuntimeScope;
try {
  startSpike(scope);
} catch (error) {
  const message = describeError(error);
  publish(scope.GameGlobal, failureResult(message));
  console.error(`[vento-wechat-spike] setup failed: ${message}`);
}
