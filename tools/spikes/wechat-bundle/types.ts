/**
 * Shared types for the WeChat MiniGame bundler spike.
 *
 * Evidence level: `simulated-wechat-sandbox` (level 1) — a Bun-side simulation of
 * the WeChat MiniGame runtime surface. These types describe the spike's own
 * observable data; they do NOT model the complete WeChat runtime.
 */

export interface WechatSpikeCheck {
  readonly name: string;
  readonly pass: boolean;
  readonly expected: unknown;
  readonly actual: unknown;
  readonly detail?: string;
}

export interface WechatEntrySafeArea {
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly left: number;
}

export interface WechatEntrySystemInfo {
  readonly source: 'wx.getWindowInfo' | 'wx.getSystemInfoSync';
  readonly screenWidth: number;
  readonly screenHeight: number;
  readonly windowWidth: number;
  readonly windowHeight: number;
  readonly pixelRatio: number;
  readonly safeArea: WechatEntrySafeArea;
}

export interface WechatEntryScreenCanvas {
  readonly width: number;
  readonly height: number;
  readonly cached: true;
  readonly reads: number;
}

export interface WechatEntryCancelProbe {
  readonly requestId: number;
  readonly cancelled: boolean;
}

export interface WechatEntryLoop {
  readonly started: boolean;
  readonly stopped: boolean;
  readonly eventBusEvents: number;
  readonly frameIndexSum: number;
  readonly cancelProbe: WechatEntryCancelProbe | null;
  readonly pendingAfterStop: boolean;
  readonly busListenersAfterCleanup: number;
}

/** Result written by the bundled `game.js` entry to `GameGlobal.__VENTO_WECHAT_SPIKE_RESULT__`. */
export interface WechatSpikeEntryResult {
  readonly schema: 1;
  readonly ok: boolean;
  readonly targetFrames: number;
  readonly frames: number;
  readonly systemInfo: WechatEntrySystemInfo | null;
  readonly screenCanvas: WechatEntryScreenCanvas | null;
  readonly loop: WechatEntryLoop;
  readonly clockElapsedMs: number;
  readonly error: string | null;
}

/** Observable calls made against the simulated `wx` / frame scheduler. */
export interface WechatWxCalls {
  readonly getWindowInfo: number;
  readonly getSystemInfoSync: number;
  readonly createCanvas: number;
  readonly requestAnimationFrame: number;
  readonly cancelAnimationFrame: number;
  readonly cancelledFrameIds: readonly number[];
  readonly cancelledCallbacksInvoked: number;
  readonly invokedFrameCallbacks: number;
  readonly pendingFrames: number;
  readonly createCanvasDistinctObjects: boolean;
  readonly createCanvasScreenCount: number;
}

export interface WechatBundleOutputInfo {
  readonly path: string;
  readonly kind: string;
  readonly bytes: number;
}

export interface WechatBundleThresholds {
  readonly gameJsBytes: number;
  readonly mainPackageBytes: number;
}

/** Pure analysis of a Bun-bundled `game.js` text against WeChat MiniGame constraints. */
export interface WechatBundleAnalysis {
  readonly format: string;
  readonly target: string;
  readonly minify: boolean;
  readonly bytes: number;
  readonly gameJsBytes: number;
  readonly additionalMainPackageBytes: number;
  readonly mainPackageEstimateBytes: number;
  readonly thresholds: WechatBundleThresholds;
  readonly withinGameJsLimit: boolean;
  readonly withinMainPackageEstimateLimit: boolean;
  readonly outputCount: number;
  readonly outputs: readonly WechatBundleOutputInfo[];
  readonly externalImports: readonly string[];
  readonly nodeBuiltins: readonly string[];
  readonly containsStaticImportExport: boolean;
  readonly containsRequireCall: boolean;
  readonly containsDynamicImport: boolean;
  readonly containsEval: boolean;
  readonly containsNewFunction: boolean;
  readonly containsProcessRef: boolean;
  readonly containsBufferRef: boolean;
  readonly containsWindowRef: boolean;
  readonly containsDocumentRef: boolean;
  readonly containsImportMeta: boolean;
  readonly containsAwait: boolean;
  readonly containsWXWebAssembly: boolean;
  readonly containsModuleExports: boolean;
  readonly containsResultKey: boolean;
  readonly forbiddenGlobals: readonly string[];
}

export interface SandboxRuntimeSummary {
  readonly frames: number;
  readonly result: unknown;
  readonly consoleLines: readonly string[];
  readonly entryError: string | null;
  readonly timedOut: boolean;
  readonly exhaustedFrameLimit: boolean;
  readonly missingResultWithNoPendingFrames: boolean;
  readonly pendingFrames: number;
  readonly forbiddenGlobalsPresent: readonly string[];
  readonly checkedForbiddenGlobals: readonly string[];
  readonly providedGlobals: readonly string[];
  readonly sandboxErrors: readonly string[];
  readonly durationMs: number;
}

export interface WechatBundleReport {
  readonly spike: 'wechat-bundle';
  readonly evidenceLevel: 'simulated-wechat-sandbox';
  readonly ok: boolean;
  readonly exitCode: number;
  readonly error?: string;
  readonly bunVersion: string;
  readonly host: {
    readonly platform: string;
    readonly arch: string;
  };
  readonly bundle?: WechatBundleAnalysis;
  readonly runtime?: SandboxRuntimeSummary;
  readonly wxCalls?: WechatWxCalls;
  readonly checks: readonly WechatSpikeCheck[];
  readonly files?: readonly { readonly name: string; readonly bytes: number }[];
  readonly tempDir?: string;
  readonly elapsedMs?: number;
}
