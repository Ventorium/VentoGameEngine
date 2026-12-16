/**
 * Simulated WeChat MiniGame runtime for the bundler spike (Bun-side, level 1).
 *
 * This module loads a bundled `game.js` inside a fresh `node:vm` context and
 * exposes ONLY a small simulated WeChat surface:
 *   wx, GameGlobal, requestAnimationFrame, cancelAnimationFrame, console,
 *   module, exports (+ a sandbox-internal frame driver helper).
 *
 * Deliberately absent: browser globals (window/document/navigator) and Node
 * globals (process/Buffer/require/global), plus WXWebAssembly. The VM context
 * provides standard ECMAScript built-ins only.
 *
 * What this is NOT: the real WeChat runtime, WeChat DevTools, or a device.
 * It does not render, does not implement Canvas contexts, and does not simulate
 * real frame timing, audio, input, networking or WASM.
 */

import { createContext, runInContext } from 'node:vm';

import type { SandboxRuntimeSummary, WechatWxCalls } from './types';

export const WECHAT_SPIKE_RESULT_KEY = '__VENTO_WECHAT_SPIKE_RESULT__';
export const DEFAULT_SANDBOX_MAX_FRAMES = 120;
export const DEFAULT_SANDBOX_TIMEOUT_MS = 1000;
export const DEFAULT_FRAME_STEP_MS = 1000 / 60;

/** Globals that must NOT exist inside the simulated context. */
export const FORBIDDEN_SANDBOX_GLOBALS = [
  'window',
  'document',
  'process',
  'Buffer',
  'require',
  'global',
  'WXWebAssembly',
] as const;

export const PROVIDED_SANDBOX_GLOBALS = [
  'wx',
  'GameGlobal',
  'requestAnimationFrame',
  'cancelAnimationFrame',
  'console',
  'module',
  'exports',
] as const;

export interface SimulatedSafeArea {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
  readonly width: number;
  readonly height: number;
}

export interface SimulatedWindowInfo {
  readonly pixelRatio: number;
  readonly screenWidth: number;
  readonly screenHeight: number;
  readonly windowWidth: number;
  readonly windowHeight: number;
  readonly statusBarHeight: number;
  readonly safeArea: SimulatedSafeArea;
  readonly screenTop: number;
}

export interface SimulatedSystemInfo extends SimulatedWindowInfo {
  readonly brand: string;
  readonly model: string;
  readonly platform: string;
  readonly system: string;
  readonly version: string;
  readonly language: string;
  readonly SDKVersion: string;
  readonly benchmarkLevel: number;
  readonly deviceOrientation: 'portrait' | 'landscape';
}

export interface SimulatedWxCanvas {
  readonly id: string;
  width: number;
  height: number;
  readonly isScreenCanvas: boolean;
}

export interface SimulatedWechatApi {
  readonly getWindowInfo?: () => SimulatedWindowInfo;
  readonly getSystemInfoSync: () => SimulatedSystemInfo;
  readonly createCanvas: () => SimulatedWxCanvas;
}

export interface SimulatedWechatOptions {
  readonly provideWindowInfo?: boolean;
  readonly screenWidth?: number;
  readonly screenHeight?: number;
  readonly windowWidth?: number;
  readonly windowHeight?: number;
  readonly pixelRatio?: number;
  readonly statusBarHeight?: number;
  readonly safeArea?: {
    readonly left?: number;
    readonly right?: number;
    readonly top?: number;
    readonly bottom?: number;
  };
  readonly platform?: string;
  readonly sdkVersion?: string;
}

export interface ExecuteBundleResult {
  readonly error: string | null;
  readonly timedOut: boolean;
}

export interface FrameStepResult {
  readonly invoked: number;
  readonly timedOut: boolean;
  readonly error: string | null;
}

export interface SimulatedWechatHost {
  readonly wx: SimulatedWechatApi;
  readonly gameGlobal: Record<string, unknown>;
  readonly consoleLines: readonly string[];
  readonly providedGlobals: readonly string[];
  execute(code: string, timeoutMs: number): ExecuteBundleResult;
  runNextFrame(timeMs: number, timeoutMs: number): FrameStepResult;
  readResult(): unknown;
  pendingFrameCount(): number;
  detectForbiddenGlobals(): readonly string[];
  getCalls(): WechatWxCalls;
  getCanvases(): readonly SimulatedWxCanvas[];
}

export interface SandboxRunOptions extends SimulatedWechatOptions {
  readonly maxFrames?: number;
  readonly timeoutMs?: number;
  readonly frameStepMs?: number;
  readonly initialTimeMs?: number;
}

export interface SandboxRuntimeResult extends SandboxRuntimeSummary {
  readonly ok: boolean;
  readonly resultPresent: boolean;
  readonly frameBatches: number;
  readonly wxCalls: WechatWxCalls;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function formatConsoleArg(value: unknown): string {
  if (typeof value === 'string') return value;
  if (
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    value === null ||
    value === undefined
  ) {
    return String(value);
  }
  try {
    const json = JSON.stringify(value);
    return json === undefined ? String(value) : json;
  } catch {
    return String(value);
  }
}

function isTimeoutError(error: unknown): boolean {
  if (!isRecord(error) && !(error instanceof Error)) return false;
  const record = error as { readonly code?: unknown; readonly message?: unknown };
  if (record.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') return true;
  return typeof record.message === 'string' && /timed out/i.test(record.message);
}

function describeError(error: unknown): string {
  if (typeof error === 'object' && error !== null) {
    const record = error as { readonly name?: unknown; readonly message?: unknown };
    const name = typeof record.name === 'string' ? record.name : 'Error';
    const message = typeof record.message === 'string' ? record.message : String(error);
    return `${name}: ${message}`;
  }
  return String(error);
}

export function createSimulatedWechatHost(
  options: SimulatedWechatOptions = {},
): SimulatedWechatHost {
  const screenWidth = options.screenWidth ?? 390;
  const screenHeight = options.screenHeight ?? 844;
  const windowWidth = options.windowWidth ?? screenWidth;
  const windowHeight = options.windowHeight ?? screenHeight;
  const pixelRatio = options.pixelRatio ?? 2;
  const statusBarHeight = options.statusBarHeight ?? 47;
  const safeLeft = options.safeArea?.left ?? 0;
  const safeRight = options.safeArea?.right ?? screenWidth;
  const safeTop = options.safeArea?.top ?? statusBarHeight;
  const safeBottom = options.safeArea?.bottom ?? screenHeight - 34;

  const windowInfo: SimulatedWindowInfo = {
    pixelRatio,
    screenWidth,
    screenHeight,
    windowWidth,
    windowHeight,
    statusBarHeight,
    safeArea: {
      left: safeLeft,
      right: safeRight,
      top: safeTop,
      bottom: safeBottom,
      width: Math.max(0, safeRight - safeLeft),
      height: Math.max(0, safeBottom - safeTop),
    },
    screenTop: 0,
  };
  const systemInfo: SimulatedSystemInfo = {
    ...windowInfo,
    brand: 'VentoSim',
    model: 'SimulatedWeChatDevice',
    platform: options.platform ?? 'devtools',
    system: 'simulated',
    version: '8.0.0',
    language: 'zh_CN',
    SDKVersion: options.sdkVersion ?? '3.17.3',
    benchmarkLevel: -1,
    deviceOrientation: screenWidth >= screenHeight ? 'landscape' : 'portrait',
  };

  const cloneWindowInfo = (): SimulatedWindowInfo => ({
    ...windowInfo,
    safeArea: { ...windowInfo.safeArea },
  });
  const cloneSystemInfo = (): SimulatedSystemInfo => ({
    ...systemInfo,
    safeArea: { ...systemInfo.safeArea },
  });

  let getWindowInfoCalls = 0;
  let getSystemInfoSyncCalls = 0;
  let createCanvasCalls = 0;
  const canvases: SimulatedWxCanvas[] = [];

  const createCanvas = (): SimulatedWxCanvas => {
    createCanvasCalls += 1;
    const isScreenCanvas = createCanvasCalls === 1;
    const canvas: SimulatedWxCanvas = {
      id: isScreenCanvas ? 'screen-canvas-1' : `offscreen-canvas-${createCanvasCalls}`,
      width: isScreenCanvas ? screenWidth : 300,
      height: isScreenCanvas ? screenHeight : 150,
      isScreenCanvas,
    };
    canvases.push(canvas);
    return canvas;
  };

  const provideWindowInfo = options.provideWindowInfo ?? true;
  const wx: SimulatedWechatApi = {
    ...(provideWindowInfo
      ? {
          getWindowInfo: (): SimulatedWindowInfo => {
            getWindowInfoCalls += 1;
            return cloneWindowInfo();
          },
        }
      : {}),
    getSystemInfoSync: (): SimulatedSystemInfo => {
      getSystemInfoSyncCalls += 1;
      return cloneSystemInfo();
    },
    createCanvas,
  };

  const consoleLines: string[] = [];
  const pushConsole = (level: string, args: readonly unknown[]): void => {
    consoleLines.push(`[${level}] ${args.map(formatConsoleArg).join(' ')}`);
  };
  const simulatedConsole: Record<string, (...args: readonly unknown[]) => void> = {
    log: (...args: readonly unknown[]) => pushConsole('log', args),
    info: (...args: readonly unknown[]) => pushConsole('info', args),
    warn: (...args: readonly unknown[]) => pushConsole('warn', args),
    error: (...args: readonly unknown[]) => pushConsole('error', args),
    debug: (...args: readonly unknown[]) => pushConsole('debug', args),
  };

  const gameGlobal: Record<string, unknown> = {};
  const moduleObject: { exports: Record<string, unknown> } = { exports: {} };
  const exportsObject = moduleObject.exports;

  let nextFrameId = 1;
  let requestAnimationFrameCalls = 0;
  let cancelAnimationFrameCalls = 0;
  let invokedFrameCallbacks = 0;
  // Cancelled ids are skipped before invocation in runNextFrame, so this must stay 0.
  const cancelledCallbacksInvoked = 0;
  const pendingFrames = new Map<number, (timeMs: number) => void>();
  const cancelledFrameIds: number[] = [];
  const cancelledFrameIdSet = new Set<number>();

  const requestAnimationFrame = (callback: (timeMs: number) => void): number => {
    const id = nextFrameId;
    nextFrameId += 1;
    requestAnimationFrameCalls += 1;
    pendingFrames.set(id, callback);
    return id;
  };
  const cancelAnimationFrame = (requestId: number): void => {
    cancelAnimationFrameCalls += 1;
    cancelledFrameIds.push(requestId);
    cancelledFrameIdSet.add(requestId);
    pendingFrames.delete(requestId);
  };

  let activeCallback: ((timeMs: number) => void) | null = null;
  let activeTimeMs = 0;

  const sandboxGlobals: Record<string, unknown> = {
    wx,
    GameGlobal: gameGlobal,
    requestAnimationFrame,
    cancelAnimationFrame,
    console: simulatedConsole,
    module: moduleObject,
    exports: exportsObject,
    // Sandbox-internal trampoline so callback execution also runs under vm timeout.
    __ventoInvokeFrame: (): void => {
      const callback = activeCallback;
      activeCallback = null;
      if (callback !== null) callback(activeTimeMs);
    },
  };

  const context = createContext(sandboxGlobals);

  const detectForbiddenGlobals = (): readonly string[] => {
    const found: string[] = [];
    for (const name of FORBIDDEN_SANDBOX_GLOBALS) {
      const result: unknown = runInContext(`typeof ${name}`, context, { timeout: 100 });
      if (result !== 'undefined') found.push(name);
    }
    return found;
  };

  const execute = (code: string, timeoutMs: number): ExecuteBundleResult => {
    try {
      runInContext(code, context, {
        filename: 'game.js',
        timeout: Math.max(1, timeoutMs),
      });
      return { error: null, timedOut: false };
    } catch (error) {
      const timedOut = isTimeoutError(error);
      return {
        error: timedOut ? null : describeError(error),
        timedOut,
      };
    }
  };

  const runNextFrame = (timeMs: number, timeoutMs: number): FrameStepResult => {
    const batch = [...pendingFrames.entries()];
    pendingFrames.clear();
    if (batch.length === 0) return { invoked: 0, timedOut: false, error: null };

    const deadline = Date.now() + Math.max(1, timeoutMs);
    let invoked = 0;
    for (const [id, callback] of batch) {
      if (cancelledFrameIdSet.has(id)) continue;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return { invoked, timedOut: true, error: null };
      activeCallback = callback;
      activeTimeMs = timeMs;
      try {
        runInContext('__ventoInvokeFrame()', context, {
          filename: 'game.js#frame',
          timeout: remaining,
        });
      } catch (error) {
        activeCallback = null;
        const timedOut = isTimeoutError(error);
        return {
          invoked,
          timedOut,
          error: timedOut ? null : describeError(error),
        };
      }
      activeCallback = null;
      invoked += 1;
      invokedFrameCallbacks += 1;
    }
    return { invoked, timedOut: false, error: null };
  };

  const getCalls = (): WechatWxCalls => {
    return {
      getWindowInfo: getWindowInfoCalls,
      getSystemInfoSync: getSystemInfoSyncCalls,
      createCanvas: createCanvasCalls,
      requestAnimationFrame: requestAnimationFrameCalls,
      cancelAnimationFrame: cancelAnimationFrameCalls,
      cancelledFrameIds: [...cancelledFrameIds],
      cancelledCallbacksInvoked,
      invokedFrameCallbacks,
      pendingFrames: pendingFrames.size,
      createCanvasDistinctObjects:
        canvases.length > 0 && new Set(canvases).size === canvases.length,
      createCanvasScreenCount: canvases.filter((canvas) => canvas.isScreenCanvas).length,
    };
  };

  return {
    wx,
    gameGlobal,
    consoleLines,
    providedGlobals: PROVIDED_SANDBOX_GLOBALS,
    execute,
    runNextFrame,
    readResult: (): unknown => gameGlobal[WECHAT_SPIKE_RESULT_KEY],
    pendingFrameCount: (): number => pendingFrames.size,
    detectForbiddenGlobals,
    getCalls,
    getCanvases: (): readonly SimulatedWxCanvas[] => [...canvases],
  };
}

function extractEntryError(value: unknown): string | null {
  if (!isRecord(value)) return null;
  return typeof value.error === 'string' ? value.error : null;
}

export function runBundleInSandbox(
  code: string,
  options: SandboxRunOptions = {},
): SandboxRuntimeResult {
  const maxFrames = options.maxFrames ?? DEFAULT_SANDBOX_MAX_FRAMES;
  const timeoutMs = options.timeoutMs ?? DEFAULT_SANDBOX_TIMEOUT_MS;
  const frameStepMs = options.frameStepMs ?? DEFAULT_FRAME_STEP_MS;
  const initialTimeMs = options.initialTimeMs ?? 0;

  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  const host = createSimulatedWechatHost(options);
  const sandboxErrors: string[] = [];

  let forbiddenGlobalsPresent: readonly string[] = [];
  try {
    forbiddenGlobalsPresent = host.detectForbiddenGlobals();
  } catch (error) {
    sandboxErrors.push(`forbidden-global probe failed before run: ${describeError(error)}`);
  }

  let timedOut = false;
  let error: string | null = null;
  const exec = host.execute(code, Math.max(1, deadline - Date.now()));
  if (exec.timedOut) {
    timedOut = true;
  } else if (exec.error !== null) {
    error = exec.error;
  }

  let frameBatches = 0;
  let exhaustedFrameLimit = false;
  let missingResultWithNoPendingFrames = false;
  let simulatedTime = initialTimeMs;

  if (!timedOut && error === null) {
    for (;;) {
      if (host.readResult() !== undefined) break;
      if (host.pendingFrameCount() === 0) {
        missingResultWithNoPendingFrames = true;
        break;
      }
      if (frameBatches >= maxFrames) {
        exhaustedFrameLimit = true;
        break;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        timedOut = true;
        break;
      }
      simulatedTime += frameStepMs;
      const step = host.runNextFrame(simulatedTime, remaining);
      if (step.timedOut) {
        timedOut = true;
        break;
      }
      if (step.error !== null) {
        error = step.error;
        break;
      }
      frameBatches += 1;
      if (host.readResult() !== undefined) break;
    }
  }

  let forbiddenAfter: readonly string[] = [];
  try {
    forbiddenAfter = host.detectForbiddenGlobals();
  } catch (probeError) {
    sandboxErrors.push(`forbidden-global probe failed after run: ${describeError(probeError)}`);
  }
  const forbiddenSet = new Set<string>([...forbiddenGlobalsPresent, ...forbiddenAfter]);

  if (error !== null) sandboxErrors.push(error);
  if (timedOut) sandboxErrors.push(`sandbox timed out after ${timeoutMs}ms`);
  if (exhaustedFrameLimit) {
    sandboxErrors.push(`sandbox exhausted frame limit after ${maxFrames} frames`);
  }
  if (missingResultWithNoPendingFrames) {
    sandboxErrors.push('bundle stopped scheduling frames without publishing a result');
  }

  const rawResult = host.readResult();
  const resultPresent = rawResult !== undefined;
  const wxCalls = host.getCalls();
  const result = resultPresent ? rawResult : null;
  const entryError = extractEntryError(result);
  const forbiddenGlobalsPresentList = [...forbiddenSet];

  const ok =
    error === null &&
    !timedOut &&
    !exhaustedFrameLimit &&
    !missingResultWithNoPendingFrames &&
    resultPresent &&
    forbiddenGlobalsPresentList.length === 0 &&
    sandboxErrors.length === 0;

  return {
    ok,
    resultPresent,
    frameBatches,
    frames: wxCalls.invokedFrameCallbacks,
    result,
    consoleLines: [...host.consoleLines],
    entryError,
    timedOut,
    exhaustedFrameLimit,
    missingResultWithNoPendingFrames,
    pendingFrames: wxCalls.pendingFrames,
    forbiddenGlobalsPresent: forbiddenGlobalsPresentList,
    checkedForbiddenGlobals: [...FORBIDDEN_SANDBOX_GLOBALS],
    providedGlobals: [...host.providedGlobals],
    sandboxErrors,
    durationMs: Date.now() - startedAt,
    wxCalls,
  };
}
