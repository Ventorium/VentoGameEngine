/**
 * Static contract + offline runtime tests for the WeChat MiniGame bundler spike.
 *
 * These tests never launch Chrome, WeChat DevTools or a device: they inspect
 * spike sources, test pure functions, exercise the Bun `node:vm` simulated
 * sandbox directly, and run the CLI end-to-end against a temp directory.
 * The evidence level remains `simulated-wechat-sandbox` (level 1).
 */

import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as ts from 'typescript';

import {
  validateEntryResult,
  validateWechatSpikeReport,
} from '../tools/spikes/wechat-bundle/check-json';
import {
  GAME_JS_LIMIT_BYTES,
  MAIN_PACKAGE_LIMIT_BYTES,
  analyzeBundle,
  cleanupTempDir,
  isOwnedTempDir,
  parseCliOptions,
  type AnalyzeBundleOptions,
} from '../tools/spikes/wechat-bundle/run';
import {
  FORBIDDEN_SANDBOX_GLOBALS,
  PROVIDED_SANDBOX_GLOBALS,
  createSimulatedWechatHost,
  runBundleInSandbox,
} from '../tools/spikes/wechat-bundle/sandbox';
import type {
  WechatBundleAnalysis,
  WechatBundleReport,
  WechatSpikeEntryResult,
} from '../tools/spikes/wechat-bundle/types';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(TEST_DIR, '..');
const SPIKE_DIR = join(REPO_ROOT, 'tools', 'spikes', 'wechat-bundle');

const SPIKE_TS_FILES = ['run.ts', 'entry.ts', 'sandbox.ts', 'check-json.ts', 'types.ts'] as const;

const FORBIDDEN_GLSL_PATTERNS: readonly { readonly label: string; readonly pattern: RegExp }[] = [
  { label: '#version', pattern: /#version/ },
  { label: 'layout(...)', pattern: /\blayout\s*\(/ },
  { label: 'gl_Position', pattern: /\bgl_Position\b/ },
  { label: 'precision highp/mediump/lowp', pattern: /\bprecision\s+(?:highp|mediump|lowp)\b/ },
  { label: 'uniform sampler2D', pattern: /\buniform\s+(?:highp\s+)?sampler2D\b/ },
  { label: 'gl_FragColor', pattern: /\bgl_FragColor\b/ },
];

function readSpike(name: string): string {
  return readFileSync(join(SPIKE_DIR, name), 'utf8');
}

function parseTs(filePath: string): ts.SourceFile {
  return ts.createSourceFile(
    filePath,
    readFileSync(filePath, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
}

function walk(node: ts.Node, visitor: (node: ts.Node) => void): void {
  visitor(node);
  ts.forEachChild(node, (child) => walk(child, visitor));
}

function collectImportSpecifiers(filePath: string): string[] {
  const sourceFile = parseTs(filePath);
  const specifiers: string[] = [];
  walk(sourceFile, (node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      specifiers.push(node.moduleSpecifier.text);
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      specifiers.push(node.moduleSpecifier.text);
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const [argument] = node.arguments;
      if (argument !== undefined && ts.isStringLiteral(argument)) {
        specifiers.push(argument.text);
      }
    }
  });
  return specifiers;
}

function isRelative(specifier: string): boolean {
  return specifier.startsWith('./') || specifier.startsWith('../');
}

function isAllowedNodeBuiltin(specifier: string): boolean {
  return ['node:fs', 'node:os', 'node:path', 'node:url', 'node:vm'].includes(specifier);
}

interface EntrySourceScan {
  readonly forbiddenIdentifiers: readonly string[];
  readonly dynamicImports: readonly string[];
  readonly awaitExpressions: number;
  readonly evalCalls: number;
  readonly newFunctionCalls: number;
  readonly importMetaReferences: number;
  readonly createCanvasCalls: number;
  readonly wxPropertyAccesses: readonly string[];
}

function scanEntrySource(filePath: string): EntrySourceScan {
  const sourceFile = parseTs(filePath);
  const forbiddenIdentifiers = new Set<string>();
  const dynamicImports: string[] = [];
  const wxPropertyAccesses = new Set<string>();
  let awaitExpressions = 0;
  let evalCalls = 0;
  let newFunctionCalls = 0;
  let importMetaReferences = 0;
  let createCanvasCalls = 0;

  const forbiddenNames = new Set([
    'window',
    'document',
    'process',
    'Buffer',
    'require',
    'eval',
    'Function',
    'WXWebAssembly',
    'navigator',
    'global',
  ]);

  walk(sourceFile, (node) => {
    if (ts.isIdentifier(node) && forbiddenNames.has(node.text)) {
      forbiddenIdentifiers.add(node.text);
    }
    if (ts.isAwaitExpression(node)) awaitExpressions += 1;
    if (ts.isMetaProperty(node) && node.keywordToken === ts.SyntaxKind.ImportKeyword) {
      importMetaReferences += 1;
    }
    if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const [argument] = node.arguments;
        dynamicImports.push(argument !== undefined && ts.isStringLiteral(argument) ? argument.text : '<non-literal>');
      }
      if (ts.isIdentifier(node.expression) && node.expression.text === 'eval') evalCalls += 1;
      if (ts.isPropertyAccessExpression(node.expression)) {
        const receiver = node.expression.expression;
        const property = node.expression.name.text;
        if (ts.isIdentifier(receiver) && receiver.text === 'wx') {
          wxPropertyAccesses.add(property);
          if (property === 'createCanvas') createCanvasCalls += 1;
        }
      }
    }
    if (ts.isNewExpression(node)) {
      if (ts.isIdentifier(node.expression) && node.expression.text === 'Function') {
        newFunctionCalls += 1;
      }
    }
  });

  return {
    forbiddenIdentifiers: [...forbiddenIdentifiers],
    dynamicImports,
    awaitExpressions,
    evalCalls,
    newFunctionCalls,
    importMetaReferences,
    createCanvasCalls,
    wxPropertyAccesses: [...wxPropertyAccesses],
  };
}

function validEntryResultFixture(
  overrides: Partial<WechatSpikeEntryResult> = {},
): WechatSpikeEntryResult {
  const base: WechatSpikeEntryResult = {
    schema: 1,
    ok: true,
    targetFrames: 5,
    frames: 5,
    systemInfo: {
      source: 'wx.getWindowInfo',
      screenWidth: 390,
      screenHeight: 844,
      windowWidth: 390,
      windowHeight: 844,
      pixelRatio: 2,
      safeArea: { top: 47, right: 390, bottom: 810, left: 0 },
    },
    screenCanvas: { width: 390, height: 844, cached: true, reads: 5 },
    loop: {
      started: true,
      stopped: true,
      eventBusEvents: 5,
      frameIndexSum: 15,
      cancelProbe: { requestId: 6, cancelled: true },
      pendingAfterStop: true,
      busListenersAfterCleanup: 0,
    },
    clockElapsedMs: 1,
    error: null,
  };
  return { ...base, ...overrides };
}

function validBundleAnalysisFixture(): WechatBundleAnalysis {
  return analyzeBundle('var vento = 1; GameGlobal.__VENTO_WECHAT_SPIKE_RESULT__ = vento;', {
    format: 'cjs',
    target: 'browser',
    additionalMainPackageBytes: 38,
  });
}

function validReportFixture(): WechatBundleReport {
  return {
    spike: 'wechat-bundle',
    evidenceLevel: 'simulated-wechat-sandbox',
    ok: true,
    exitCode: 0,
    bunVersion: Bun.version,
    host: { platform: process.platform, arch: process.arch },
    bundle: validBundleAnalysisFixture(),
    runtime: {
      frames: 5,
      result: validEntryResultFixture(),
      consoleLines: ['[log] ok'],
      entryError: null,
      timedOut: false,
      exhaustedFrameLimit: false,
      missingResultWithNoPendingFrames: false,
      pendingFrames: 0,
      forbiddenGlobalsPresent: [],
      checkedForbiddenGlobals: [...FORBIDDEN_SANDBOX_GLOBALS],
      providedGlobals: [...PROVIDED_SANDBOX_GLOBALS],
      sandboxErrors: [],
      durationMs: 1,
    },
    wxCalls: {
      getWindowInfo: 1,
      getSystemInfoSync: 0,
      createCanvas: 1,
      requestAnimationFrame: 6,
      cancelAnimationFrame: 1,
      cancelledFrameIds: [6],
      cancelledCallbacksInvoked: 0,
      invokedFrameCallbacks: 5,
      pendingFrames: 0,
      createCanvasDistinctObjects: true,
      createCanvasScreenCount: 1,
    },
    checks: [
      {
        name: 'runtime.execution',
        pass: true,
        expected: { ok: true },
        actual: { ok: true },
      },
    ],
  };
}

describe('wechat-bundle spike — 文件与零依赖契约', () => {
  test('目录包含驱动/入口/沙箱/校验/类型/README，无 package.json / node_modules / 第三方依赖', () => {
    for (const name of [
      'run.ts',
      'entry.ts',
      'sandbox.ts',
      'check-json.ts',
      'types.ts',
      'README.md',
    ]) {
      expect(existsSync(join(SPIKE_DIR, name)), `missing ${name}`).toBe(true);
    }
    expect(existsSync(join(SPIKE_DIR, 'package.json'))).toBe(false);
    expect(existsSync(join(SPIKE_DIR, 'node_modules'))).toBe(false);

    const rootPackage = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as {
      readonly dependencies?: Readonly<Record<string, string>>;
      readonly devDependencies?: Readonly<Record<string, string>>;
    };
    const deps = new Set([
      ...Object.keys(rootPackage.dependencies ?? {}),
      ...Object.keys(rootPackage.devDependencies ?? {}),
    ]);
    for (const forbidden of [
      'esbuild',
      'webpack',
      'rollup',
      'vite',
      'playwright',
      'puppeteer',
      'weapp-adapter',
      'miniprogram-automator',
    ]) {
      expect(deps.has(forbidden), `unexpected dependency ${forbidden}`).toBe(false);
    }
  });

  test('所有 spike TS 文件只导入 Node 内建与允许的仓库相对模块（entry 使用 @ventogame/core）', () => {
    const allowed: Readonly<Record<string, readonly string[]>> = {
      'entry.ts': ['@ventogame/core', './types'],
      'sandbox.ts': ['node:vm', './types'],
      'check-json.ts': ['node:path', 'node:url'],
      'run.ts': ['node:fs', 'node:os', 'node:path', 'node:url', './check-json', './sandbox', './types'],
      'types.ts': [],
    };
    for (const name of SPIKE_TS_FILES) {
      const specifiers = collectImportSpecifiers(join(SPIKE_DIR, name));
      for (const specifier of specifiers) {
        const allowList = allowed[name] ?? [];
        expect(
          allowList.includes(specifier),
          `unexpected import in ${name}: ${specifier}`,
        ).toBe(true);
      }
    }
    const entrySpecifiers = collectImportSpecifiers(join(SPIKE_DIR, 'entry.ts'));
    expect(entrySpecifiers).toContain('@ventogame/core');
    const sandboxSpecifiers = collectImportSpecifiers(join(SPIKE_DIR, 'sandbox.ts'));
    expect(sandboxSpecifiers).toContain('node:vm');
    for (const name of SPIKE_TS_FILES) {
      const specifiers = collectImportSpecifiers(join(SPIKE_DIR, name));
      for (const specifier of specifiers) {
        if (isRelative(specifier)) continue;
        expect(
          isAllowedNodeBuiltin(specifier) || specifier === '@ventogame/core',
          `${name} imports non-whitelisted module ${specifier}`,
        ).toBe(true);
      }
    }
  });

  test('spike 内所有 TS 文件不含手写 GLSL，不使用 WXWebAssembly.compile / 运行时着色器转译', () => {
    for (const name of SPIKE_TS_FILES) {
      const source = readSpike(name);
      for (const token of FORBIDDEN_GLSL_PATTERNS) {
        expect(token.pattern.test(source), `${name} contains GLSL token ${token.label}`).toBe(false);
      }
      expect(source).not.toContain('WXWebAssembly.compile');
      expect(source).not.toContain('WXWebAssembly.validate');
    }
  });
});

describe('wechat-bundle spike — 入口静态契约', () => {
  test('entry.ts 不引用 DOM/Node 全局、动态 import、eval/new Function、import.meta 或 top-level await', () => {
    const entryPath = join(SPIKE_DIR, 'entry.ts');
    const source = readFileSync(entryPath, 'utf8');
    const scan = scanEntrySource(entryPath);
    expect(scan.forbiddenIdentifiers).toEqual([]);
    expect(scan.dynamicImports).toEqual([]);
    expect(scan.awaitExpressions).toBe(0);
    expect(scan.evalCalls).toBe(0);
    expect(scan.newFunctionCalls).toBe(0);
    expect(scan.importMetaReferences).toBe(0);

    for (const rawPattern of [
      /\bwindow\b/,
      /\bdocument\b/,
      /\bprocess\b/,
      /\bBuffer\b/,
      /\brequire\s*\(/,
      /\bWXWebAssembly\b/,
      /\beval\s*\(/,
      /\bnew\s+Function\b/,
      /import\.meta/,
      /\bawait\b/,
    ]) {
      expect(rawPattern.test(source), `entry.ts matches forbidden pattern ${String(rawPattern)}`).toBe(
        false,
      );
    }
  });

  test('entry.ts 使用 EventBus/SystemClock、全局 wx/GameGlobal/rAF，只调用一次 wx.createCanvas()，不调用 getContext', () => {
    const entryPath = join(SPIKE_DIR, 'entry.ts');
    const source = readFileSync(entryPath, 'utf8');
    const scan = scanEntrySource(entryPath);

    expect(source).toContain("from '@ventogame/core'");
    expect(source).toContain('new EventBus<');
    expect(source).toContain('new SystemClock()');
    expect(source).toContain('GameGlobal');
    expect(source).toContain('__VENTO_WECHAT_SPIKE_RESULT__');
    expect(source).toContain('wx.getWindowInfo');
    expect(source).toContain('wx.getSystemInfoSync');
    expect(source).toContain('requestAnimationFrame');
    expect(source).toContain('cancelAnimationFrame');
    expect(source).toContain('const TARGET_FRAMES = 5;');
    expect(source).not.toContain('getContext');
    expect(scan.createCanvasCalls).toBe(1);
    expect(scan.wxPropertyAccesses).toEqual(
      expect.arrayContaining(['getWindowInfo', 'getSystemInfoSync', 'createCanvas']),
    );
  });
});

describe('wechat-bundle spike — 模拟 wx 与沙箱运行时', () => {
  test('模拟 wx.createCanvas() 首次返回唯一上屏画布，后续返回不同的离屏画布对象', () => {
    const host = createSimulatedWechatHost();
    expect('requestAnimationFrame' in host.wx).toBe(false);
    expect('cancelAnimationFrame' in host.wx).toBe(false);

    const first = host.wx.createCanvas();
    const second = host.wx.createCanvas();
    const third = host.wx.createCanvas();
    expect(first).not.toBe(second);
    expect(second).not.toBe(third);
    expect(first.isScreenCanvas).toBe(true);
    expect(second.isScreenCanvas).toBe(false);
    expect(third.isScreenCanvas).toBe(false);
    expect(first.width).toBe(390);
    expect(first.height).toBe(844);
    expect('getContext' in first).toBe(false);

    const calls = host.getCalls();
    expect(calls.createCanvas).toBe(3);
    expect(calls.createCanvasScreenCount).toBe(1);
    expect(calls.createCanvasDistinctObjects).toBe(true);
    expect(calls.getWindowInfo).toBe(0);
    expect(calls.getSystemInfoSync).toBe(0);

    const windowInfo = host.wx.getWindowInfo?.();
    expect(windowInfo?.screenWidth).toBe(390);
    expect(windowInfo?.pixelRatio).toBe(2);
    expect(windowInfo?.safeArea.top).toBe(47);
    const systemInfo = host.wx.getSystemInfoSync();
    expect(systemInfo.windowHeight).toBe(844);
    expect(systemInfo.platform).toBe('devtools');
  });

  test('provideWindowInfo=false 时不提供 wx.getWindowInfo，保留 getSystemInfoSync 回退', () => {
    const host = createSimulatedWechatHost({ provideWindowInfo: false });
    expect(host.wx.getWindowInfo).toBeUndefined();
    expect(host.wx.getSystemInfoSync().screenWidth).toBe(390);
  });

  test('沙箱上下文不提供禁用全局，且仅提供 listing 中的最小表面', () => {
    const host = createSimulatedWechatHost();
    expect(host.detectForbiddenGlobals()).toEqual([]);
    expect(FORBIDDEN_SANDBOX_GLOBALS).toEqual(
      expect.arrayContaining(['window', 'document', 'process', 'Buffer', 'require', 'global', 'WXWebAssembly']),
    );
    expect(host.providedGlobals).toEqual([...PROVIDED_SANDBOX_GLOBALS]);

    const result = runBundleInSandbox(
      `GameGlobal.__VENTO_WECHAT_SPIKE_RESULT__ = { ok: true, frames: 0 };`,
      { timeoutMs: 200 },
    );
    expect(result.ok).toBe(true);
    expect(result.forbiddenGlobalsPresent).toEqual([]);
    expect(result.checkedForbiddenGlobals).toEqual([...FORBIDDEN_SANDBOX_GLOBALS]);
    expect(result.providedGlobals).toEqual([...PROVIDED_SANDBOX_GLOBALS]);
  });

  test('沙箱手动驱动 rAF：运行帧、取消回调不执行、无待执行帧', () => {
    const code = `
      var cancelledRan = false;
      var cancelledId = requestAnimationFrame(function () { cancelledRan = true; });
      cancelAnimationFrame(cancelledId);
      var frames = 0;
      function frame() {
        frames += 1;
        if (frames < 3) {
          requestAnimationFrame(frame);
          return;
        }
        GameGlobal.__VENTO_WECHAT_SPIKE_RESULT__ = {
          ok: true,
          frames: frames,
          cancelledRan: cancelledRan,
          cancelId: cancelledId
        };
      }
      requestAnimationFrame(frame);
    `;
    const runtime = runBundleInSandbox(code, { maxFrames: 20, timeoutMs: 500 });
    expect(runtime.ok).toBe(true);
    expect(runtime.frames).toBe(3);
    expect(runtime.pendingFrames).toBe(0);
    expect(runtime.wxCalls.cancelAnimationFrame).toBe(1);
    expect(runtime.wxCalls.cancelledCallbacksInvoked).toBe(0);
    expect(runtime.wxCalls.cancelledFrameIds).toHaveLength(1);
    const result = runtime.result as { ok?: unknown; frames?: unknown; cancelledRan?: unknown };
    expect(result.ok).toBe(true);
    expect(result.frames).toBe(3);
    expect(result.cancelledRan).toBe(false);
  });

  test('沙箱保护：帧上限耗尽、初始脚本超时、无结果且无待执行帧分别报告失败', () => {
    const endless = runBundleInSandbox(
      `function loop() { requestAnimationFrame(loop); } requestAnimationFrame(loop);`,
      { maxFrames: 3, timeoutMs: 500 },
    );
    expect(endless.ok).toBe(false);
    expect(endless.exhaustedFrameLimit).toBe(true);
    expect(endless.frames).toBe(3);
    expect(endless.pendingFrames).toBe(1);
    expect(endless.resultPresent).toBe(false);

    const timedOut = runBundleInSandbox(`while (true) {}`, {
      maxFrames: 5,
      timeoutMs: 60,
    });
    expect(timedOut.ok).toBe(false);
    expect(timedOut.timedOut).toBe(true);
    expect(timedOut.resultPresent).toBe(false);

    const noResult = runBundleInSandbox(`var onlyDeclared = 1;`, {
      maxFrames: 5,
      timeoutMs: 200,
    });
    expect(noResult.ok).toBe(false);
    expect(noResult.missingResultWithNoPendingFrames).toBe(true);
    expect(noResult.resultPresent).toBe(false);
  });

  test('入口若触碰禁用全局（如 window）会抛错并被记录，不会静默成功', () => {
    const runtime = runBundleInSandbox(
      `window.someValue = 1; GameGlobal.__VENTO_WECHAT_SPIKE_RESULT__ = { ok: true };`,
      { timeoutMs: 200 },
    );
    expect(runtime.ok).toBe(false);
    expect(runtime.resultPresent).toBe(false);
    expect(runtime.forbiddenGlobalsPresent).toEqual([]);
    expect(runtime.sandboxErrors.length).toBeGreaterThan(0);
    expect(runtime.sandboxErrors.join('\n')).toMatch(/window/i);
  });

  test('沙箱源码提供 node:vm timeout 与禁用全局常量', () => {
    const source = readSpike('sandbox.ts');
    for (const token of [
      "from 'node:vm'",
      'createContext',
      'runInContext',
      'timeout',
      'FORBIDDEN_SANDBOX_GLOBALS',
      'PROVIDED_SANDBOX_GLOBALS',
      'WECHAT_SPIKE_RESULT_KEY',
    ]) {
      expect(source, `sandbox.ts missing ${token}`).toContain(token);
    }
  });
});

describe('wechat-bundle spike — analyzeBundle 纯函数', () => {
  test('干净单文件：无外部导入/Node 内建/禁用语法，体积阈值一致', () => {
    const code = 'var x = 1; GameGlobal.__VENTO_WECHAT_SPIKE_RESULT__ = { ok: true, x: x };';
    const analysis = analyzeBundle(code, {
      format: 'cjs',
      target: 'browser',
      additionalMainPackageBytes: 38,
    });
    expect(analysis.bytes).toBe(Buffer.byteLength(code, 'utf8'));
    expect(analysis.gameJsBytes).toBe(analysis.bytes);
    expect(analysis.mainPackageEstimateBytes).toBe(analysis.bytes + 38);
    expect(analysis.outputCount).toBe(1);
    expect(analysis.outputs).toEqual([
      { path: 'game.js', kind: 'entry-point', bytes: analysis.bytes },
    ]);
    expect(analysis.externalImports).toEqual([]);
    expect(analysis.nodeBuiltins).toEqual([]);
    expect(analysis.forbiddenGlobals).toEqual([]);
    expect(analysis.containsStaticImportExport).toBe(false);
    expect(analysis.containsRequireCall).toBe(false);
    expect(analysis.containsDynamicImport).toBe(false);
    expect(analysis.containsEval).toBe(false);
    expect(analysis.containsNewFunction).toBe(false);
    expect(analysis.containsProcessRef).toBe(false);
    expect(analysis.containsBufferRef).toBe(false);
    expect(analysis.containsWindowRef).toBe(false);
    expect(analysis.containsDocumentRef).toBe(false);
    expect(analysis.containsImportMeta).toBe(false);
    expect(analysis.containsAwait).toBe(false);
    expect(analysis.containsWXWebAssembly).toBe(false);
    expect(analysis.containsModuleExports).toBe(false);
    expect(analysis.containsResultKey).toBe(true);
    expect(analysis.withinGameJsLimit).toBe(true);
    expect(analysis.withinMainPackageEstimateLimit).toBe(true);
  });

  test('检测外部导入、Node 内建、动态 import、require、eval/new Function 与禁用全局', () => {
    const bad = [
      "import fs from 'node:fs';",
      "const p = require('path');",
      "const d = import('dynamic-pkg');",
      "eval('1');",
      "new Function('return 1');",
      "process.env.X = '1';",
      "Buffer.from('x');",
      'window.foo = 1;',
      'document.body.appendChild(null);',
      "WXWebAssembly.instantiate('a.wasm');",
      'const meta = import.meta.url;',
      'await something();',
    ].join('\n');
    const analysis = analyzeBundle(bad, { format: 'esm', target: 'browser' });
    expect(analysis.format).toBe('esm');
    expect(analysis.externalImports).toEqual(
      expect.arrayContaining(['node:fs', 'path', 'dynamic-pkg']),
    );
    expect(analysis.nodeBuiltins).toEqual(expect.arrayContaining(['node:fs', 'path']));
    expect(analysis.nodeBuiltins).not.toContain('dynamic-pkg');
    expect(analysis.containsStaticImportExport).toBe(true);
    expect(analysis.containsRequireCall).toBe(true);
    expect(analysis.containsDynamicImport).toBe(true);
    expect(analysis.containsEval).toBe(true);
    expect(analysis.containsNewFunction).toBe(true);
    expect(analysis.containsProcessRef).toBe(true);
    expect(analysis.containsBufferRef).toBe(true);
    expect(analysis.containsWindowRef).toBe(true);
    expect(analysis.containsDocumentRef).toBe(true);
    expect(analysis.containsImportMeta).toBe(true);
    expect(analysis.containsAwait).toBe(true);
    expect(analysis.containsWXWebAssembly).toBe(true);
    expect(analysis.containsResultKey).toBe(false);
    expect(analysis.forbiddenGlobals).toEqual(
      expect.arrayContaining([
        'process',
        'Buffer',
        'window',
        'document',
        'require',
        'eval',
        'Function',
        'import.meta',
        'await',
        'WXWebAssembly',
      ]),
    );
  });

  test('game.js 2MB 阈值边界与主包估算 4MB 阈值边界均在纯函数中可测', () => {
    const atLimit = analyzeBundle('a'.repeat(GAME_JS_LIMIT_BYTES), {
      format: 'cjs',
      target: 'browser',
    });
    expect(atLimit.withinGameJsLimit).toBe(true);

    const overLimit = analyzeBundle('a'.repeat(GAME_JS_LIMIT_BYTES + 1), {
      format: 'cjs',
      target: 'browser',
    });
    expect(overLimit.withinGameJsLimit).toBe(false);

    const mainAtLimit: AnalyzeBundleOptions = {
      format: 'cjs',
      target: 'browser',
      additionalMainPackageBytes: MAIN_PACKAGE_LIMIT_BYTES - 1,
    };
    const mainOk = analyzeBundle('x', mainAtLimit); // 1 byte game.js + (4MB - 1) = 4MB
    expect(mainOk.withinGameJsLimit).toBe(true);
    expect(mainOk.mainPackageEstimateBytes).toBe(MAIN_PACKAGE_LIMIT_BYTES);
    expect(mainOk.withinMainPackageEstimateLimit).toBe(true);

    const mainOver = analyzeBundle('x', {
      format: 'cjs',
      target: 'browser',
      additionalMainPackageBytes: MAIN_PACKAGE_LIMIT_BYTES,
    });
    expect(mainOver.withinGameJsLimit).toBe(true);
    expect(mainOver.mainPackageEstimateBytes).toBe(MAIN_PACKAGE_LIMIT_BYTES + 1);
    expect(mainOver.withinMainPackageEstimateLimit).toBe(false);
  });
});

describe('wechat-bundle spike — 入口结果与报告验证器', () => {
  test('validateEntryResult 接受成功与失败结果', () => {
    expect(validateEntryResult(validEntryResultFixture())).toEqual({ valid: true, errors: [] });

    const failedEntry = validEntryResultFixture({
      ok: false,
      frames: 0,
      systemInfo: null,
      screenCanvas: null,
      loop: {
        started: false,
        stopped: false,
        eventBusEvents: 0,
        frameIndexSum: 0,
        cancelProbe: null,
        pendingAfterStop: false,
        busListenersAfterCleanup: 0,
      },
      clockElapsedMs: 0,
      error: 'boom',
    });
    expect(validateEntryResult(failedEntry)).toEqual({ valid: true, errors: [] });
  });

  test('validateEntryResult 拒绝缺失/非法字段与违反成功不变量的结果', () => {
    const base = validEntryResultFixture();
    const cases: readonly [string, unknown][] = [
      ['null', null],
      ['array', []],
      ['bad schema', { ...base, schema: 2 }],
      ['bad ok type', { ...base, ok: 'yes' }],
      ['ok true with error', { ...base, error: 'nope' }],
      ['ok true frames mismatch', { ...base, frames: 4 }],
      ['ok true reads mismatch', { ...base, screenCanvas: { ...base.screenCanvas!, reads: 4 } }],
      ['ok true missing systemInfo', { ...base, systemInfo: null }],
      ['ok true missing screenCanvas', { ...base, screenCanvas: null }],
      ['bad systemInfo source', {
        ...base,
        systemInfo: { ...base.systemInfo!, source: 'window' },
      }],
      ['bad safeArea', {
        ...base,
        systemInfo: { ...base.systemInfo!, safeArea: { top: 47, right: 390, bottom: 810 } },
      }],
      ['ok true cancelProbe null', {
        ...base,
        loop: { ...base.loop, cancelProbe: null },
      }],
      ['ok true cancelProbe uncancelled', {
        ...base,
        loop: { ...base.loop, cancelProbe: { requestId: 6, cancelled: false } },
      }],
      ['ok true pendingAfterStop false', {
        ...base,
        loop: { ...base.loop, pendingAfterStop: false },
      }],
      ['ok true listeners remain', {
        ...base,
        loop: { ...base.loop, busListenersAfterCleanup: 1 },
      }],
      ['ok true eventBusEvents mismatch', {
        ...base,
        loop: { ...base.loop, eventBusEvents: 4 },
      }],
      ['ok true frameIndexSum mismatch', {
        ...base,
        loop: { ...base.loop, frameIndexSum: 14 },
      }],
      ['ok false without error', {
        ...base,
        ok: false,
        error: null,
      }],
      ['ok false empty error', {
        ...base,
        ok: false,
        error: '   ',
      }],
      ['bad clockElapsedMs', { ...base, clockElapsedMs: -1 }],
    ];
    for (const [label, fixture] of cases) {
      const result = validateEntryResult(fixture);
      expect(result.valid, `entry fixture "${label}" should be invalid`).toBe(false);
      expect(result.errors.length).toBeGreaterThan(0);
    }
  });

  test('validateWechatSpikeReport 接受成功报告与失败报告', () => {
    const success = validReportFixture();
    expect(validateWechatSpikeReport(success, 0)).toEqual({ valid: true, errors: [] });

    const failure = {
      spike: 'wechat-bundle',
      evidenceLevel: 'simulated-wechat-sandbox',
      ok: false,
      exitCode: 1,
      error: 'bundle failed',
      bunVersion: Bun.version,
      host: { platform: process.platform, arch: process.arch },
      checks: [],
    };
    expect(validateWechatSpikeReport(failure, 1)).toEqual({ valid: true, errors: [] });
  });

  test('validateWechatSpikeReport 拒绝错误证据等级、退出码不一致、缺失字段与成功不变量违规', () => {
    const success = validReportFixture();
    const failedCheckReport = {
      ...success,
      ok: true,
      checks: [{ name: 'x', pass: false, expected: 1, actual: 2 }],
    };
    const duplicateChecks = {
      ...success,
      checks: [
        { name: 'dup', pass: true, expected: 1, actual: 1 },
        { name: 'dup', pass: true, expected: 1, actual: 1 },
      ],
    };
    const invalidCases: readonly [string, unknown, number?][] = [
      ['non-object', 'x'],
      ['wrong spike', { ...success, spike: 'other' }, 0],
      ['wrong evidence level', { ...success, evidenceLevel: 'headless-browser-webgl2' }, 0],
      ['exit mismatch', success, 1],
      ['ok/exit disagree', { ...success, exitCode: 1 }, 1],
      ['failure without error', { ...success, ok: false, exitCode: 1 }, 1],
      ['ok true with failing check', failedCheckReport, 0],
      ['duplicate checks', duplicateChecks, 0],
      ['check missing expected/actual', {
        ...success,
        checks: [{ name: 'x', pass: true }],
      }, 0],
      ['ok true missing bundle', { ...success, bundle: undefined }, 0],
      ['ok true missing runtime', { ...success, runtime: undefined }, 0],
      ['ok true missing wxCalls', { ...success, wxCalls: undefined }, 0],
      ['ok true but empty checks', { ...success, checks: [] }, 0],
      ['ok false with all checks passing', {
        ...success,
        ok: false,
        exitCode: 1,
        error: 'x',
        checks: [{ name: 'x', pass: true, expected: 1, actual: 1 }],
      }, 1],
      ['bad bundle bytes', {
        ...success,
        bundle: { ...success.bundle!, gameJsBytes: (success.bundle?.bytes ?? 0) + 1 },
      }, 0],
      ['bad bundle threshold math', {
        ...success,
        bundle: { ...success.bundle!, mainPackageEstimateBytes: 999999999 },
      }, 0],
      ['bad wxCalls cancelledFrameIds', {
        ...success,
        wxCalls: { ...success.wxCalls!, cancelledFrameIds: '6' },
      }, 0],
      ['ok true invalid entry result', {
        ...success,
        runtime: {
          ...success.runtime!,
          result: validEntryResultFixture({ frames: 4 }),
        },
      }, 0],
      ['ok true pending frames non-zero', {
        ...success,
        runtime: { ...success.runtime!, pendingFrames: 1 },
      }, 0],
      ['ok true forbidden globals present', {
        ...success,
        runtime: { ...success.runtime!, forbiddenGlobalsPresent: ['window'] },
      }, 0],
      ['ok true sandbox errors present', {
        ...success,
        runtime: { ...success.runtime!, sandboxErrors: ['boom'] },
      }, 0],
      ['bad files entry', { ...success, files: [{ name: 'game.js', bytes: -1 }] }, 0],
    ];
    for (const [label, report, exitCode] of invalidCases) {
      const result = validateWechatSpikeReport(report, exitCode);
      expect(result.valid, `report fixture "${label}" should be invalid`).toBe(false);
      expect(result.errors.length).toBeGreaterThan(0);
    }
  });
});

describe('wechat-bundle spike — CLI、安全清理与超时保护', () => {
  test('parseCliOptions 支持默认/--json/--out/--out=/--keep-temp/--help，并拒绝非法参数', () => {
    expect(parseCliOptions([])).toEqual({ json: false, out: null, keepTemp: false, help: false });
    expect(parseCliOptions(['--json', '--out', 'report.json', '--keep-temp'])).toEqual({
      json: true,
      out: 'report.json',
      keepTemp: true,
      help: false,
    });
    expect(parseCliOptions(['--out=out/report.json'])).toEqual({
      json: false,
      out: 'out/report.json',
      keepTemp: false,
      help: false,
    });
    expect(parseCliOptions(['--help']).help).toBe(true);
    expect(parseCliOptions(['-h']).help).toBe(true);
    expect(() => parseCliOptions(['--unknown'])).toThrow(/Unknown argument/);
    expect(() => parseCliOptions(['--out'])).toThrow(/--out requires/);
    expect(() => parseCliOptions(['--out', '--json'])).toThrow(/--out requires/);
    expect(() => parseCliOptions(['--out='])).toThrow(/--out requires/);
  });

  test('isOwnedTempDir / cleanupTempDir 只认领并删除本次 mkdtemp 前缀目录', () => {
    expect(isOwnedTempDir(join(tmpdir(), 'vento-wechat-bundle-abc'))).toBe(true);
    expect(isOwnedTempDir(join(tmpdir(), 'other-abc'))).toBe(false);
    expect(isOwnedTempDir(resolve(tmpdir(), '..', 'vento-wechat-bundle-abc'))).toBe(false);
    expect(isOwnedTempDir(join(REPO_ROOT, 'tools', 'spikes', 'wechat-bundle'))).toBe(false);

    const otherDir = mkdtempSync(join(tmpdir(), 'vento-wechat-other-'));
    try {
      expect(cleanupTempDir(otherDir)).toBe(false);
      expect(existsSync(otherDir)).toBe(true);
    } finally {
      rmSync(otherDir, { recursive: true, force: true });
    }
  });

  test('run.ts / check-json.ts 源码包含安全清理、超时保护、--json/--out/--keep-temp 与自检入口', () => {
    const runSource = readSpike('run.ts');
    for (const token of [
      'Bun.build',
      "format: 'cjs'",
      "target: 'browser'",
      'splitting: false',
      "naming: 'game.js'",
      'mkdtempSync',
      'TEMP_DIR_PREFIX',
      'isOwnedTempDir',
      'cleanupTempDir',
      'resolve(tmpdir())',
      'rmSync',
      '--json',
      '--out',
      '--keep-temp',
      '--help',
      'writeReportFile',
      'SANDBOX_TIMEOUT_MS',
      'SANDBOX_MAX_FRAMES',
      'timeoutMs',
      'maxFrames',
      'SIGINT',
      'SIGTERM',
      'import.meta.main',
    ]) {
      expect(runSource, `run.ts missing ${token}`).toContain(token);
    }
    const checkSource = readSpike('check-json.ts');
    for (const token of [
      'validateEntryResult',
      'validateWechatSpikeReport',
      'Bun.spawn',
      'import.meta.main',
    ]) {
      expect(checkSource, `check-json.ts missing ${token}`).toContain(token);
    }
  });

  test('端到端：run.ts --json --out 退出码 0、stdout 单个 JSON、报告通过校验并可写文件', async () => {
    const outDir = mkdtempSync(join(tmpdir(), 'vento-wechat-bundle-test-'));
    try {
      const outFile = join(outDir, 'report.json');
      const child = Bun.spawn(
        [process.execPath, join(SPIKE_DIR, 'run.ts'), '--json', '--out', outFile],
        {
          stdin: 'ignore',
          stdout: 'pipe',
          stderr: 'pipe',
        },
      );
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);

      expect(exitCode, `driver stderr:\n${stderr}`).toBe(0);
      let stdoutReport: unknown;
      expect(() => {
        stdoutReport = JSON.parse(stdout);
      }).not.toThrow();
      expect(validateWechatSpikeReport(stdoutReport, exitCode)).toEqual({
        valid: true,
        errors: [],
      });

      const fileReport: unknown = JSON.parse(readFileSync(outFile, 'utf8'));
      expect(validateWechatSpikeReport(fileReport, 0)).toEqual({ valid: true, errors: [] });
      expect(fileReport).toEqual(stdoutReport);

      const report = stdoutReport as WechatBundleReport;
      expect(report.ok).toBe(true);
      expect(report.evidenceLevel).toBe('simulated-wechat-sandbox');
      expect(report.bundle).toBeDefined();
      expect(report.bundle?.format).toBe('cjs');
      expect(report.bundle?.bytes).toBeLessThanOrEqual(GAME_JS_LIMIT_BYTES);
      expect(report.bundle?.mainPackageEstimateBytes).toBeLessThanOrEqual(MAIN_PACKAGE_LIMIT_BYTES);
      expect(report.bundle?.externalImports).toEqual([]);
      expect(report.bundle?.nodeBuiltins).toEqual([]);
      expect(report.bundle?.containsDynamicImport).toBe(false);
      expect(report.bundle?.containsRequireCall).toBe(false);
      expect(report.bundle?.containsEval).toBe(false);
      expect(report.bundle?.containsNewFunction).toBe(false);

      expect(report.runtime).toBeDefined();
      expect(report.runtime?.frames).toBe(5);
      expect(report.runtime?.pendingFrames).toBe(0);
      expect(report.runtime?.timedOut).toBe(false);
      expect(report.runtime?.forbiddenGlobalsPresent).toEqual([]);
      expect(report.runtime?.sandboxErrors).toEqual([]);
      const entryResultValidation = validateEntryResult(report.runtime?.result);
      expect(entryResultValidation).toEqual({ valid: true, errors: [] });
      const entryResult = report.runtime?.result as WechatSpikeEntryResult;
      expect(entryResult.ok).toBe(true);
      expect(entryResult.frames).toBe(5);
      expect(entryResult.targetFrames).toBe(5);
      expect(entryResult.systemInfo?.source).toBe('wx.getWindowInfo');
      expect(entryResult.screenCanvas?.cached).toBe(true);
      expect(entryResult.screenCanvas?.reads).toBe(5);
      expect(entryResult.loop.busListenersAfterCleanup).toBe(0);
      expect(entryResult.loop.cancelProbe?.cancelled).toBe(true);

      expect(report.wxCalls).toBeDefined();
      expect(report.wxCalls?.createCanvas).toBe(1);
      expect(report.wxCalls?.getWindowInfo).toBe(1);
      expect(report.wxCalls?.getSystemInfoSync).toBe(0);
      expect(report.wxCalls?.invokedFrameCallbacks).toBe(5);
      expect(report.wxCalls?.cancelledCallbacksInvoked).toBe(0);
      expect(report.wxCalls?.pendingFrames).toBe(0);
      expect(report.wxCalls?.createCanvasDistinctObjects).toBe(true);
      expect(report.wxCalls?.createCanvasScreenCount).toBe(1);

      expect(report.checks.length).toBe(23);
      expect(report.checks.every((check) => check.pass)).toBe(true);
      expect(report.runtime?.consoleLines.join('\n')).toContain('loop complete frames=5');
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });
});

describe('wechat-bundle spike — README 证据等级、实测与镜像声明', () => {
  const readme = readSpike('README.md');

  test('声明 simulated-wechat-sandbox = 等级 1，明确不等于微信开发者工具/真机/真机通过', () => {
    expect(readme).toContain('simulated-wechat-sandbox');
    expect(readme).toMatch(/等级\s*1/);
    expect(readme).toContain('不等于');
    expect(readme).toContain('微信开发者工具');
    expect(readme).toContain('真机');
    for (const forbiddenClaim of ['真机通过']) {
      const lines = readme.split(/\r?\n/).filter((line) => line.includes(forbiddenClaim));
      expect(lines.length).toBeGreaterThan(0); // appears in negation context
      for (const line of lines) {
        expect(line).toMatch(/不等于|不是|不能|禁止|不得|未/);
      }
    }
  });

  test('包含用法、JSON 字段、检查项、2026-12-16 实测结果与未覆盖项', () => {
    for (const token of [
      '--json',
      '--out',
      '--keep-temp',
      '--help',
      'checks',
      'evidenceLevel',
      'wxCalls',
      'bundle',
      'runtime',
      '2026-12-16',
      'Bun 1.4.5',
      '8485',
      '8523',
      '23/23',
      'cjs',
      '2MB',
      '4MB',
      '30MB',
      '未覆盖',
      'WebGL2',
      'WebGPU',
      'WXWebAssembly',
      'rAF',
      'GameGlobal',
      'wx.createCanvas()',
      '待核验',
      '镜像未查到',
    ]) {
      expect(readme, `README is missing ${token}`).toContain(token);
    }
    expect(readme).toContain('证据等级');
    expect(readme).toContain('后续真机验证项');
  });

  test('引用本地微信文档镜像的具体路径与事实（含未查到项的诚实标注）', () => {
    for (const pathFragment of [
      'docs/vendor/wechat-minigame/',
      'minigame/dev/guide/runtime/adapter.md',
      'minigame/dev/guide/base-ability/module.md',
      'minigame/dev/api/render/canvas/wx.createCanvas.md',
      'minigame/dev/api/render/frame/requestAnimationFrame.md',
      'minigame/dev/api/base/system/wx.getWindowInfo.md',
      'minigame/dev/api/base/system/wx.getSystemInfoSync.md',
      'minigame/dev/guide/runtime/js-support.md',
      'minigame/dev/guide/performance/perf-webassembly.md',
      'minigame/dev/guide/base-ability/code-package.md',
      'minigame/dev/guide/game-engine/common-adaptation/Design/CustomEngineExport.md',
      'minigame/dev/reference/configuration/app.md',
    ]) {
      expect(readme, `README missing mirror path ${pathFragment}`).toContain(pathFragment);
    }
    expect(readme).toMatch(/WXWebAssembly\.compile/);
    expect(readme).toContain('原生 ES Module');
    expect(readme).toContain('process');
    expect(readme).toContain('Buffer');
  });
});
