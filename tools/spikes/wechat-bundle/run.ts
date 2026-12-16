#!/usr/bin/env bun
/**
 * VentoGame WeChat MiniGame bundler spike (P1 close-out).
 *
 * What this proves (evidence level: simulated-wechat-sandbox, level 1):
 *   - Bun.build can bundle the workspace TypeScript entry (`entry.ts`, which imports
 *     `@ventogame/core`) into one `game.js` file using CommonJS output format,
 *     with no external imports, no Node built-ins, no dynamic import, no eval/new
 *     Function, and no browser/Node globals referenced.
 *   - The resulting `game.js` executes in a Bun `node:vm` sandbox that provides
 *     only a minimal simulated `wx` / `GameGlobal` / global requestAnimationFrame
 *     surface. It loads, uses `wx.getWindowInfo()` (or `getSystemInfoSync`),
 *     creates the on-screen canvas once and caches it, runs N frames via the
 *     frame loop, uses `@ventogame/core` EventBus/SystemClock, cancels a probe
 *     callback, clears subscriptions and publishes its result to
 *     `GameGlobal.__VENTO_WECHAT_SPIKE_RESULT__`.
 *   - `game.js` stays below the 2MB main-JS limit, and the game.js + minimal
 *     game.json estimate stays below the 4MB main-package limit.
 *
 * What this does NOT prove:
 *   - The real WeChat MiniGame runtime, WeChat DevTools, or a real device.
 *   - Real rendering / WebGL2 / WebGPU, real rAF timing, code-package upload or
 *     review, WASM / WXWebAssembly, audio, input or networking.
 *   See README.md for the evidence ladder and uncovered items.
 *
 * Usage:
 *   bun run tools/spikes/wechat-bundle/run.ts [--json] [--out <file>] [--keep-temp]
 *
 * With --json, stdout contains exactly one JSON object; diagnostics and the human
 * summary go to stderr. Zero third-party dependencies (Node built-ins + Bun only).
 */

import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { validateEntryResult, validateWechatSpikeReport } from './check-json';
export { validateEntryResult, validateWechatSpikeReport };
import { runBundleInSandbox, type SandboxRuntimeResult } from './sandbox';
import type {
  SandboxRuntimeSummary,
  WechatBundleAnalysis,
  WechatBundleOutputInfo,
  WechatBundleReport,
  WechatSpikeCheck,
  WechatSpikeEntryResult,
} from './types';

const SPIKE_DIR = dirname(fileURLToPath(import.meta.url));
const ENTRY_FILE = join(SPIKE_DIR, 'entry.ts');
const SPIKE_NAME = 'wechat-bundle' as const;
const EVIDENCE_LEVEL = 'simulated-wechat-sandbox' as const;

/** WeChat's stricter main-JS limit cited in the local docs mirror (2MB). */
export const GAME_JS_LIMIT_BYTES = 2 * 1024 * 1024;
/** Main package limit cited in guide/base-ability/code-package.md (4MB). */
export const MAIN_PACKAGE_LIMIT_BYTES = 4 * 1024 * 1024;
export const TEMP_DIR_PREFIX = 'vento-wechat-bundle-';
export const SANDBOX_TIMEOUT_MS = 1000;
export const SANDBOX_MAX_FRAMES = 120;

const GAME_JSON_TEXT = `${JSON.stringify({ deviceOrientation: 'portrait' }, null, 2)}\n`;

const NODE_BUILTIN_NAMES = new Set([
  'assert',
  'async_hooks',
  'buffer',
  'child_process',
  'cluster',
  'console',
  'constants',
  'crypto',
  'dgram',
  'diagnostics_channel',
  'dns',
  'domain',
  'events',
  'fs',
  'http',
  'http2',
  'https',
  'inspector',
  'module',
  'net',
  'os',
  'path',
  'perf_hooks',
  'process',
  'punycode',
  'querystring',
  'readline',
  'repl',
  'stream',
  'string_decoder',
  'sys',
  'timers',
  'tls',
  'trace_events',
  'tty',
  'url',
  'util',
  'v8',
  'vm',
  'wasi',
  'worker_threads',
  'zlib',
]);

export interface CliOptions {
  readonly json: boolean;
  readonly out: string | null;
  readonly keepTemp: boolean;
  readonly help: boolean;
}

export interface AnalyzeBundleOptions {
  readonly format: string;
  readonly target: string;
  readonly minify?: boolean;
  readonly additionalMainPackageBytes?: number;
  readonly outputs?: readonly WechatBundleOutputInfo[];
}

export function parseCliOptions(argv: readonly string[]): CliOptions {
  const options: { json: boolean; out: string | null; keepTemp: boolean; help: boolean } = {
    json: false,
    out: null,
    keepTemp: false,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) continue;
    switch (arg) {
      case '--json':
        options.json = true;
        break;
      case '--keep-temp':
        options.keepTemp = true;
        break;
      case '--out': {
        const value = argv[index + 1];
        if (value === undefined || value.startsWith('--')) {
          throw new Error('--out requires a file path');
        }
        options.out = value;
        index += 1;
        break;
      }
      case '--help':
      case '-h':
        options.help = true;
        break;
      default:
        if (arg.startsWith('--out=')) {
          const value = arg.slice('--out='.length);
          if (value.length === 0) throw new Error('--out requires a file path');
          options.out = value;
        } else {
          throw new Error(
            `Unknown argument: ${arg} (supported: --json, --out <file>, --keep-temp, --help)`,
          );
        }
        break;
    }
  }
  return options;
}

function printHelp(): void {
  console.log(`VentoGame WeChat MiniGame bundler spike (simulated sandbox)

Usage:
  bun run tools/spikes/wechat-bundle/run.ts [--json] [--out <file>] [--keep-temp]

Options:
  --json             print ONLY one JSON object to stdout (summary/diagnostics go to stderr)
  --out <file>       also write the JSON report to <file> (all modes)
  --keep-temp        keep the mkdtemp build directory and print its path
  --help, -h         show this help

Exit code:
  0  all bundle + simulated sandbox checks passed
  1  bundle / sandbox / validation / argument failure
  130 interrupted by SIGINT (temp build dir cleaned up first)
  143 terminated by SIGTERM (temp build dir cleaned up first)

Evidence level:
  simulated-wechat-sandbox (level 1) — Bun simulation of wx + module loading.
  NOT WeChat DevTools and NOT a real device. Real rendering / WebGL2 / WebGPU,
  real rAF timing, upload/review, WASM/WXWebAssembly, audio/input/network and
  real-device behavior are NOT covered.
`);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function emitJsonReport(report: WechatBundleReport): void {
  console.log(JSON.stringify(report, null, 2));
}

function isNodeBuiltinSpecifier(specifier: string): boolean {
  if (specifier.startsWith('node:')) return true;
  const root = specifier.split('/')[0] ?? specifier;
  return NODE_BUILTIN_NAMES.has(root);
}

function collectModuleSpecifiers(code: string): readonly string[] {
  const specifiers = new Set<string>();
  const patterns: readonly RegExp[] = [
    /\bimport\s+(?:[^'";]*?\s+from\s+)?['"]([^'"]+)['"]/g,
    /\bexport\s+[^'";]*?\s+from\s+['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];
  for (const pattern of patterns) {
    for (const match of code.matchAll(pattern)) {
      const specifier = match[1];
      if (specifier !== undefined && specifier.length > 0) specifiers.add(specifier);
    }
  }
  return [...specifiers];
}

/**
 * Pure analysis of bundled game.js text against WeChat MiniGame constraints.
 * No file system or Bun runtime dependency; fully unit-testable.
 */
export function analyzeBundle(code: string, options: AnalyzeBundleOptions): WechatBundleAnalysis {
  const bytes = Buffer.byteLength(code, 'utf8');
  const additionalMainPackageBytes = Math.max(0, options.additionalMainPackageBytes ?? 0);
  const mainPackageEstimateBytes = bytes + additionalMainPackageBytes;
  const outputs: readonly WechatBundleOutputInfo[] =
    options.outputs ?? [
      {
        path: 'game.js',
        kind: 'entry-point',
        bytes,
      },
    ];

  const externalImports = collectModuleSpecifiers(code);
  const nodeBuiltins = externalImports.filter(isNodeBuiltinSpecifier);

  const containsStaticImportExport =
    /(?:^|\n)\s*import\s+(?:['"{*]|[\w$])/.test(code) ||
    /(?:^|\n)\s*export\s+(?:default|const|let|var|function|class|async|\{|\*)/.test(code);
  const containsRequireCall = /\brequire\s*\(/.test(code);
  const containsDynamicImport = /\bimport\s*\(/.test(code);
  const containsEval = /\beval\s*\(/.test(code);
  const containsNewFunction =
    /\bnew\s+Function\s*\(/.test(code) || /(?:^|[^\w$.])Function\s*\(\s*['"`]/.test(code);
  const containsProcessRef = /\bprocess\b/.test(code);
  const containsBufferRef = /\bBuffer\b/.test(code);
  const containsWindowRef = /\bwindow\b/.test(code);
  const containsDocumentRef = /\bdocument\b/.test(code);
  const containsImportMeta = /\bimport\.meta\b/.test(code);
  const containsAwait = /\bawait\b/.test(code);
  const containsWXWebAssembly = /\bWXWebAssembly\b/.test(code);
  const containsModuleExports = /\bmodule\.exports\b|\bexports\s*(?:\.|\[)/.test(code);
  const containsResultKey = code.includes('__VENTO_WECHAT_SPIKE_RESULT__');

  const forbiddenGlobals: string[] = [];
  if (containsProcessRef) forbiddenGlobals.push('process');
  if (containsBufferRef) forbiddenGlobals.push('Buffer');
  if (containsWindowRef) forbiddenGlobals.push('window');
  if (containsDocumentRef) forbiddenGlobals.push('document');
  if (containsRequireCall) forbiddenGlobals.push('require');
  if (containsEval) forbiddenGlobals.push('eval');
  if (containsNewFunction) forbiddenGlobals.push('Function');
  if (containsImportMeta) forbiddenGlobals.push('import.meta');
  if (containsAwait) forbiddenGlobals.push('await');
  if (containsWXWebAssembly) forbiddenGlobals.push('WXWebAssembly');

  return {
    format: options.format,
    target: options.target,
    minify: options.minify ?? false,
    bytes,
    gameJsBytes: bytes,
    additionalMainPackageBytes,
    mainPackageEstimateBytes,
    thresholds: {
      gameJsBytes: GAME_JS_LIMIT_BYTES,
      mainPackageBytes: MAIN_PACKAGE_LIMIT_BYTES,
    },
    withinGameJsLimit: bytes <= GAME_JS_LIMIT_BYTES,
    withinMainPackageEstimateLimit: mainPackageEstimateBytes <= MAIN_PACKAGE_LIMIT_BYTES,
    outputCount: outputs.length,
    outputs,
    externalImports,
    nodeBuiltins,
    containsStaticImportExport,
    containsRequireCall,
    containsDynamicImport,
    containsEval,
    containsNewFunction,
    containsProcessRef,
    containsBufferRef,
    containsWindowRef,
    containsDocumentRef,
    containsImportMeta,
    containsAwait,
    containsWXWebAssembly,
    containsModuleExports,
    containsResultKey,
    forbiddenGlobals,
  };
}

/**
 * Pure check builder combining bundle analysis and simulated sandbox runtime data.
 */
export function buildSpikeChecks(
  bundle: WechatBundleAnalysis,
  runtime: SandboxRuntimeResult,
): WechatSpikeCheck[] {
  const checks: WechatSpikeCheck[] = [];
  const addCheck = (check: WechatSpikeCheck): void => {
    checks.push(check);
  };

  addCheck({
    name: 'bundle.format-selection',
    pass:
      bundle.format === 'cjs' &&
      bundle.target === 'browser' &&
      bundle.outputCount === 1 &&
      !bundle.containsStaticImportExport,
    expected: { format: 'cjs', target: 'browser', outputCount: 1, staticImportExport: false },
    actual: {
      format: bundle.format,
      target: bundle.target,
      outputCount: bundle.outputCount,
      staticImportExport: bundle.containsStaticImportExport,
    },
    detail:
      'WeChat docs mirror documents CommonJS modules (module.exports/exports/require); no native ESM loader is documented for game.js, so a single CJS-format game.js is used.',
  });

  addCheck({
    name: 'bundle.game-js-limit',
    pass: bundle.withinGameJsLimit,
    expected: bundle.thresholds.gameJsBytes,
    actual: bundle.gameJsBytes,
    detail: `game.js ${bundle.gameJsBytes} bytes (limit ${bundle.thresholds.gameJsBytes} bytes = 2MB)`,
  });

  addCheck({
    name: 'bundle.main-package-estimate-limit',
    pass: bundle.withinMainPackageEstimateLimit,
    expected: bundle.thresholds.mainPackageBytes,
    actual: bundle.mainPackageEstimateBytes,
    detail:
      'Estimate includes only game.js + minimal game.json; no assets, subpackages or other files are included, so this is NOT a full main-package validation.',
  });

  addCheck({
    name: 'bundle.no-external-imports',
    pass: bundle.externalImports.length === 0,
    expected: [],
    actual: bundle.externalImports,
    detail: 'No unresolved static/dynamic import or require specifiers remain in game.js.',
  });

  addCheck({
    name: 'bundle.no-node-builtins',
    pass: bundle.nodeBuiltins.length === 0,
    expected: [],
    actual: bundle.nodeBuiltins,
  });

  addCheck({
    name: 'bundle.no-static-import-export',
    pass: !bundle.containsStaticImportExport,
    expected: false,
    actual: bundle.containsStaticImportExport,
  });

  addCheck({
    name: 'bundle.no-dynamic-import',
    pass: !bundle.containsDynamicImport,
    expected: false,
    actual: bundle.containsDynamicImport,
  });

  addCheck({
    name: 'bundle.no-require-call',
    pass: !bundle.containsRequireCall,
    expected: false,
    actual: bundle.containsRequireCall,
    detail: 'Single-file bundle must not rely on external require() calls.',
  });

  addCheck({
    name: 'bundle.no-eval-or-new-function',
    pass: !bundle.containsEval && !bundle.containsNewFunction,
    expected: { eval: false, newFunction: false },
    actual: { eval: bundle.containsEval, newFunction: bundle.containsNewFunction },
    detail:
      'docs/vendor/wechat-minigame/.../guide/runtime/js-support.md states eval and new Function are not supported.',
  });

  addCheck({
    name: 'bundle.no-node-globals',
    pass: !bundle.containsProcessRef && !bundle.containsBufferRef,
    expected: { process: false, Buffer: false },
    actual: { process: bundle.containsProcessRef, Buffer: bundle.containsBufferRef },
  });

  addCheck({
    name: 'bundle.no-browser-globals',
    pass: !bundle.containsWindowRef && !bundle.containsDocumentRef,
    expected: { window: false, document: false },
    actual: { window: bundle.containsWindowRef, document: bundle.containsDocumentRef },
    detail:
      'docs/vendor/wechat-minigame/.../guide/runtime/adapter.md states there is no global document/window.',
  });

  addCheck({
    name: 'bundle.no-import-meta-or-await',
    pass: !bundle.containsImportMeta && !bundle.containsAwait,
    expected: { importMeta: false, await: false },
    actual: { importMeta: bundle.containsImportMeta, await: bundle.containsAwait },
  });

  addCheck({
    name: 'bundle.no-wxwebassembly',
    pass: !bundle.containsWXWebAssembly,
    expected: false,
    actual: bundle.containsWXWebAssembly,
    detail: 'This spike does not use WASM; WXWebAssembly is not simulated.',
  });

  addCheck({
    name: 'bundle.contains-result-key',
    pass: bundle.containsResultKey,
    expected: true,
    actual: bundle.containsResultKey,
  });

  const entryValidation = validateEntryResult(runtime.result);
  const entry =
    entryValidation.valid ? (runtime.result as WechatSpikeEntryResult) : null;

  addCheck({
    name: 'runtime.execution',
    pass: runtime.ok,
    expected: {
      timedOut: false,
      exhaustedFrameLimit: false,
      missingResultWithNoPendingFrames: false,
      resultPresent: true,
      sandboxErrors: [],
    },
    actual: {
      ok: runtime.ok,
      timedOut: runtime.timedOut,
      exhaustedFrameLimit: runtime.exhaustedFrameLimit,
      missingResultWithNoPendingFrames: runtime.missingResultWithNoPendingFrames,
      resultPresent: runtime.resultPresent,
      sandboxErrors: runtime.sandboxErrors,
    },
    detail: `sandbox finished in ${runtime.durationMs}ms with ${runtime.frames} frame callbacks`,
  });

  addCheck({
    name: 'runtime.no-forbidden-globals',
    pass: runtime.forbiddenGlobalsPresent.length === 0,
    expected: [],
    actual: runtime.forbiddenGlobalsPresent,
    detail: `absent by construction: ${runtime.checkedForbiddenGlobals.join(', ')}`,
  });

  addCheck({
    name: 'runtime.entry-result-valid',
    pass: entryValidation.valid,
    expected: { valid: true, errors: [] },
    actual: { valid: entryValidation.valid, errors: entryValidation.errors },
  });

  addCheck({
    name: 'runtime.entry-ok',
    pass: entry !== null && entry.ok === true && entry.error === null,
    expected: { ok: true, error: null },
    actual: entry === null ? { ok: null, error: runtime.entryError } : { ok: entry.ok, error: entry.error },
  });

  addCheck({
    name: 'runtime.frames',
    pass:
      entry !== null &&
      runtime.frames === entry.frames &&
      entry.frames === entry.targetFrames &&
      entry.targetFrames > 0,
    expected: entry === null ? null : { runtimeFrames: entry.targetFrames, entryFrames: entry.targetFrames },
    actual: {
      runtimeFrames: runtime.frames,
      entryFrames: entry === null ? null : entry.frames,
      targetFrames: entry === null ? null : entry.targetFrames,
    },
  });

  addCheck({
    name: 'runtime.pending-frames-drained',
    pass:
      runtime.pendingFrames === 0 &&
      runtime.wxCalls.cancelledCallbacksInvoked === 0 &&
      entry !== null &&
      entry.loop.pendingAfterStop === true &&
      entry.loop.busListenersAfterCleanup === 0,
    expected: {
      pendingFrames: 0,
      cancelledCallbacksInvoked: 0,
      pendingAfterStop: true,
      busListenersAfterCleanup: 0,
    },
    actual: {
      pendingFrames: runtime.pendingFrames,
      cancelledCallbacksInvoked: runtime.wxCalls.cancelledCallbacksInvoked,
      pendingAfterStop: entry === null ? null : entry.loop.pendingAfterStop,
      busListenersAfterCleanup: entry === null ? null : entry.loop.busListenersAfterCleanup,
    },
  });

  const cancelProbe = entry === null ? null : entry.loop.cancelProbe;
  addCheck({
    name: 'runtime.cancel-probe',
    pass:
      cancelProbe !== null &&
      cancelProbe.cancelled === true &&
      runtime.wxCalls.cancelAnimationFrame >= 1 &&
      runtime.wxCalls.cancelledFrameIds.includes(cancelProbe.requestId) &&
      runtime.wxCalls.cancelledCallbacksInvoked === 0 &&
      runtime.pendingFrames === 0,
    expected: {
      cancelProbe: 'present and cancelled',
      cancelAnimationFrameCalls: '>= 1',
      cancelledCallbacksInvoked: 0,
      pendingFrames: 0,
    },
    actual: {
      cancelProbe,
      cancelAnimationFrameCalls: runtime.wxCalls.cancelAnimationFrame,
      cancelledFrameIds: runtime.wxCalls.cancelledFrameIds,
      cancelledCallbacksInvoked: runtime.wxCalls.cancelledCallbacksInvoked,
      pendingFrames: runtime.pendingFrames,
    },
  });

  addCheck({
    name: 'wx.system-info-source',
    pass:
      runtime.wxCalls.getWindowInfo === 1 &&
      runtime.wxCalls.getSystemInfoSync === 0 &&
      entry !== null &&
      entry.systemInfo !== null &&
      entry.systemInfo.source === 'wx.getWindowInfo',
    expected: {
      source: 'wx.getWindowInfo',
      getWindowInfoCalls: 1,
      getSystemInfoSyncCalls: 0,
    },
    actual: {
      source: entry === null || entry.systemInfo === null ? null : entry.systemInfo.source,
      getWindowInfoCalls: runtime.wxCalls.getWindowInfo,
      getSystemInfoSyncCalls: runtime.wxCalls.getSystemInfoSync,
    },
    detail:
      'Entry prefers wx.getWindowInfo() (documented from base library 2.20.1) and falls back to wx.getSystemInfoSync() when absent.',
  });

  addCheck({
    name: 'wx.create-canvas-cached',
    pass:
      runtime.wxCalls.createCanvas === 1 &&
      runtime.wxCalls.createCanvasScreenCount === 1 &&
      runtime.wxCalls.createCanvasDistinctObjects === true &&
      entry !== null &&
      entry.screenCanvas !== null &&
      entry.screenCanvas.cached === true &&
      entry.screenCanvas.reads === entry.frames,
    expected: {
      createCanvasCalls: 1,
      screenCanvasCount: 1,
      distinctObjects: true,
      cached: true,
      canvasReads: entry === null ? null : entry.frames,
    },
    actual: {
      createCanvasCalls: runtime.wxCalls.createCanvas,
      screenCanvasCount: runtime.wxCalls.createCanvasScreenCount,
      distinctObjects: runtime.wxCalls.createCanvasDistinctObjects,
      cached: entry === null || entry.screenCanvas === null ? null : entry.screenCanvas.cached,
      canvasReads: entry === null || entry.screenCanvas === null ? null : entry.screenCanvas.reads,
    },
    detail:
      'Entry calls wx.createCanvas() once and reuses the cached on-screen canvas each frame; the simulated wx returns a fresh object for calls after the first (also unit-tested directly).',
  });

  return checks;
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export function isOwnedTempDir(dir: string): boolean {
  const absolute = resolve(dir);
  return (
    dirname(absolute) === resolve(tmpdir()) && basename(absolute).startsWith(TEMP_DIR_PREFIX)
  );
}

export function cleanupTempDir(tempDir: string): boolean {
  const absolute = resolve(tempDir);
  if (!isOwnedTempDir(absolute)) {
    console.warn(
      `Skip temp dir cleanup: ${absolute} is not a ${TEMP_DIR_PREFIX}* directory directly under ${resolve(tmpdir())}`,
    );
    return false;
  }
  try {
    rmSync(absolute, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    return true;
  } catch (error) {
    console.warn(`Failed to remove temp dir ${absolute}: ${errorMessage(error)}`);
    return false;
  }
}

interface BuildArtifacts {
  readonly code: string;
  readonly gameJsonBytes: number;
  readonly outputs: readonly WechatBundleOutputInfo[];
}

async function buildToTempDir(tempDir: string): Promise<BuildArtifacts> {
  let result: Awaited<ReturnType<typeof Bun.build>>;
  try {
    result = await Bun.build({
      entrypoints: [ENTRY_FILE],
      format: 'cjs',
      target: 'browser',
      minify: false,
      sourcemap: 'none',
      splitting: false,
      outdir: tempDir,
      naming: 'game.js',
    });
  } catch (error) {
    throw new Error(`Bun.build threw while bundling entry.ts: ${errorMessage(error)}`);
  }
  if (!result.success) {
    const logs = result.logs
      .map((log) => {
        if (isRecord(log) && typeof log.message === 'string') return log.message;
        return String(log);
      })
      .join('\n');
    throw new Error(`Bun.build failed for entry.ts${logs.length > 0 ? `:\n${logs}` : ''}`);
  }
  if (result.outputs.length !== 1) {
    throw new Error(
      `Bun.build must emit exactly one JS file, got ${result.outputs.length} outputs`,
    );
  }
  const output = result.outputs[0];
  if (output === undefined) throw new Error('Bun.build produced no output for entry.ts');
  if (basename(output.path) !== 'game.js') {
    throw new Error(`unexpected bundle output basename: ${basename(output.path)}`);
  }
  const gameJsPath = join(tempDir, 'game.js');
  if (!isFile(gameJsPath)) {
    throw new Error(`Bun.build did not write ${gameJsPath}`);
  }
  writeFileSync(join(tempDir, 'game.json'), GAME_JSON_TEXT, 'utf8');
  const code = readFileSync(gameJsPath, 'utf8');
  const gameJsonBytes = Buffer.byteLength(GAME_JSON_TEXT, 'utf8');
  const outputs: readonly WechatBundleOutputInfo[] = [
    {
      path: 'game.js',
      kind: output.kind,
      bytes: Buffer.byteLength(code, 'utf8'),
    },
  ];
  return { code, gameJsonBytes, outputs };
}

function writeReportFile(outPath: string, report: WechatBundleReport): string {
  const absolute = resolve(process.cwd(), outPath);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  return absolute;
}

function buildFailureReport(
  message: string,
  startedAt: number,
  extra: { readonly tempDir?: string; readonly checks?: readonly WechatSpikeCheck[] } = {},
): WechatBundleReport {
  return {
    spike: SPIKE_NAME,
    evidenceLevel: EVIDENCE_LEVEL,
    ok: false,
    exitCode: 1,
    error: message,
    bunVersion: Bun.version,
    host: { platform: process.platform, arch: process.arch },
    checks: extra.checks ?? [],
    ...(extra.tempDir === undefined ? {} : { tempDir: extra.tempDir }),
    elapsedMs: Date.now() - startedAt,
  };
}

function summarizeRuntime(runtime: SandboxRuntimeResult): SandboxRuntimeSummary {
  return {
    frames: runtime.frames,
    result: runtime.result,
    consoleLines: runtime.consoleLines,
    entryError: runtime.entryError,
    timedOut: runtime.timedOut,
    exhaustedFrameLimit: runtime.exhaustedFrameLimit,
    missingResultWithNoPendingFrames: runtime.missingResultWithNoPendingFrames,
    pendingFrames: runtime.pendingFrames,
    forbiddenGlobalsPresent: runtime.forbiddenGlobalsPresent,
    checkedForbiddenGlobals: runtime.checkedForbiddenGlobals,
    providedGlobals: runtime.providedGlobals,
    sandboxErrors: runtime.sandboxErrors,
    durationMs: runtime.durationMs,
  };
}

function formatValue(value: unknown): string {
  try {
    const text = JSON.stringify(value);
    if (text === undefined) return String(value);
    return text.length > 240 ? `${text.slice(0, 237)}...` : text;
  } catch {
    return String(value);
  }
}

function printSummary(
  report: WechatBundleReport,
  extra: { readonly outPath: string | null },
  write: (line: string) => void,
): void {
  write('== VentoGame WeChat MiniGame bundler spike (simulated sandbox) ==');
  if (report.bundle !== undefined) {
    const bundle = report.bundle;
    write(
      `bundle: format=${bundle.format} target=${bundle.target} bytes=${bundle.bytes} ` +
        `outputs=${bundle.outputCount} minify=${String(bundle.minify)}`,
    );
    write(
      `  game.js limit (2MB): ${bundle.withinGameJsLimit ? 'PASS' : 'FAIL'} ` +
        `(${bundle.gameJsBytes} / ${bundle.thresholds.gameJsBytes} bytes)`,
    );
    write(
      `  main package estimate (4MB): ${bundle.withinMainPackageEstimateLimit ? 'PASS' : 'FAIL'} ` +
        `(${bundle.mainPackageEstimateBytes} / ${bundle.thresholds.mainPackageBytes} bytes; ` +
        'only game.js + minimal game.json — NOT a full package)',
    );
  }
  if (report.runtime !== undefined) {
    const runtime = report.runtime;
    write(
      `runtime: frames=${runtime.frames} pendingFrames=${runtime.pendingFrames} ` +
        `timedOut=${String(runtime.timedOut)} entryError=${runtime.entryError ?? '(none)'} ` +
        `durationMs=${runtime.durationMs}`,
    );
    if (runtime.consoleLines.length > 0) {
      write('console:');
      for (const line of runtime.consoleLines) write(`  ${line}`);
    }
  }
  if (report.wxCalls !== undefined) {
    const calls = report.wxCalls;
    write(
      `wx calls: getWindowInfo=${calls.getWindowInfo} getSystemInfoSync=${calls.getSystemInfoSync} ` +
        `createCanvas=${calls.createCanvas} rAF=${calls.requestAnimationFrame} ` +
        `cAF=${calls.cancelAnimationFrame} pending=${calls.pendingFrames}`,
    );
  }
  const passed = report.checks.filter((check) => check.pass).length;
  write(`checks: ${passed}/${report.checks.length} passed`);
  for (const check of report.checks) {
    write(`  ${check.pass ? 'PASS' : 'FAIL'} ${check.name}${check.detail ? ` — ${check.detail}` : ''}`);
    if (!check.pass) {
      write(`    expected: ${formatValue(check.expected)}`);
      write(`    actual:   ${formatValue(check.actual)}`);
    }
  }
  if (report.error !== undefined) write(`error: ${report.error}`);
  if (extra.outPath !== null) write(`report written to: ${extra.outPath}`);
  if (report.tempDir !== undefined) write(`kept temp dir: ${report.tempDir}`);
  if (report.elapsedMs !== undefined) write(`elapsed: ${report.elapsedMs}ms`);
  write(
    'evidence level: simulated-wechat-sandbox (level 1) — Bun simulation of wx + module loading. ' +
      'NOT WeChat DevTools and NOT a real device; no real rendering/WebGL2/WebGPU, real rAF timing, ' +
      'upload/review, WASM/WXWebAssembly, audio/input/network validation.',
  );
  write(`result: ${report.ok ? 'PASS' : 'FAIL'}`);
}

async function main(): Promise<number> {
  const rawArgs = process.argv.slice(2);
  const jsonRequested = rawArgs.includes('--json');
  let options: CliOptions;
  try {
    options = parseCliOptions(rawArgs);
  } catch (error) {
    const message = errorMessage(error);
    console.error(message);
    if (jsonRequested) emitJsonReport(buildFailureReport(message, Date.now()));
    return 1;
  }
  if (options.help) {
    printHelp();
    return 0;
  }

  const startedAt = Date.now();
  let tempDir: string | null = null;
  let report: WechatBundleReport;

  const onSignal = (signal: 'SIGINT' | 'SIGTERM'): void => {
    const exitCode = signal === 'SIGINT' ? 130 : 143;
    if (tempDir !== null && !options.keepTemp) cleanupTempDir(tempDir);
    process.exit(exitCode);
  };
  const onSigint = (): void => onSignal('SIGINT');
  const onSigterm = (): void => onSignal('SIGTERM');
  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);

  try {
    tempDir = mkdtempSync(join(tmpdir(), TEMP_DIR_PREFIX));
    const artifacts = await buildToTempDir(tempDir);
    const analysis = analyzeBundle(artifacts.code, {
      format: 'cjs',
      target: 'browser',
      minify: false,
      additionalMainPackageBytes: artifacts.gameJsonBytes,
      outputs: artifacts.outputs,
    });
    const runtime = runBundleInSandbox(artifacts.code, {
      timeoutMs: SANDBOX_TIMEOUT_MS,
      maxFrames: SANDBOX_MAX_FRAMES,
    });
    const checks = buildSpikeChecks(analysis, runtime);
    const ok = checks.length > 0 && checks.every((check) => check.pass);
    const failed = checks.filter((check) => !check.pass).map((check) => check.name);
    const error =
      ok
        ? null
        : runtime.entryError ??
          (failed.length > 0 ? `checks failed: ${failed.join(', ')}` : 'wechat bundle spike did not pass');
    const gameJsonBytes = Buffer.byteLength(GAME_JSON_TEXT, 'utf8');
    report = {
      spike: SPIKE_NAME,
      evidenceLevel: EVIDENCE_LEVEL,
      ok,
      exitCode: ok ? 0 : 1,
      ...(error === null ? {} : { error }),
      bunVersion: Bun.version,
      host: { platform: process.platform, arch: process.arch },
      bundle: analysis,
      runtime: summarizeRuntime(runtime),
      wxCalls: runtime.wxCalls,
      checks,
      files: [
        { name: 'game.js', bytes: Buffer.byteLength(artifacts.code, 'utf8') },
        { name: 'game.json', bytes: gameJsonBytes },
      ],
      ...(options.keepTemp ? { tempDir } : {}),
      elapsedMs: Date.now() - startedAt,
    };
  } catch (error) {
    report = buildFailureReport(errorMessage(error), startedAt, {
      ...(options.keepTemp && tempDir !== null ? { tempDir } : {}),
    });
  } finally {
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onSigterm);
    if (tempDir !== null && !options.keepTemp) {
      cleanupTempDir(tempDir);
    }
  }

  let outPath: string | null = null;
  if (options.out !== null) {
    try {
      outPath = writeReportFile(options.out, report);
    } catch (error) {
      const message = `failed to write --out file ${options.out}: ${errorMessage(error)}`;
      console.error(`FAIL: ${message}`);
      report = {
        ...report,
        ok: false,
        exitCode: 1,
        error: report.error === undefined ? message : `${report.error}; ${message}`,
        checks: [
          ...report.checks,
          {
            name: 'report.out-write',
            pass: false,
            expected: options.out,
            actual: formatValue(errorMessage(error)),
          },
        ],
      };
    }
  }

  const write = options.json
    ? (line: string) => console.error(line)
    : (line: string) => console.log(line);
  printSummary(report, { outPath }, write);
  if (options.json) {
    emitJsonReport(report);
  } else if (!report.ok) {
    console.error(`FAIL: ${report.error ?? 'unknown failure'}`);
  }
  return report.exitCode;
}

if (import.meta.main) {
  process.exit(await main());
}
