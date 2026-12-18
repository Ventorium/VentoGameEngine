/**
 * WebGPU 2D Demo spike — 静态契约测试（不启动 Chrome / 不需要 GPU）。
 *
 * 覆盖：
 * - 示例 / 驱动 / 校验器 / README 文件齐全；无 package.json、无第三方依赖导入；
 * - 示例与 tools 源码中无手写 GLSL 字面量、无 WGSL 字面量、无运行时 WGSL→GLSL 转译；
 * - 无按 `.backend ===` 的渲染分支；
 * - 驱动的 Chrome flags / CLI / 信号与清理 / 临时目录约束；
 * - 页面标记（navigator.gpu、真实设备、configure rgba8unorm、WebGPUDevice、SpriteBatch、
 *   WebGL2 参考、compareRgbaImages、readPixelsAsync、captureScreenshotAsync 等）；
 * - README 的证据等级（等级 2 / headless-browser-webgpu）、2026-12-16 实际结果、未覆盖范围；
 * - `validateWebGPU2DDemoResult` / `validateWebGPU2DDemoReport` 正例与负例；
 * - `parseDriverOptions` CLI 解析。
 *
 * 真实浏览器 / 像素 golden 验证由 `bun run tools/spikes/web-gpu-demo/run.ts` 负责。
 */

import { describe, expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  validateWebGPU2DDemoReport,
  validateWebGPU2DDemoResult,
} from '../tools/spikes/web-gpu-demo/check-json';
import { parseDriverOptions } from '../tools/spikes/web-gpu-demo/run';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const EXAMPLE_DIR = join(REPO_ROOT, 'examples', 'web-gpu-demo');
const SPIKE_DIR = join(REPO_ROOT, 'tools', 'spikes', 'web-gpu-demo');
const EXAMPLE_MAIN = join(EXAMPLE_DIR, 'main.ts');
const EXAMPLE_HTML = join(EXAMPLE_DIR, 'index.html');
const EXAMPLE_README = join(EXAMPLE_DIR, 'README.md');
const RUN_TS = join(SPIKE_DIR, 'run.ts');
const CHECK_JSON_TS = join(SPIKE_DIR, 'check-json.ts');
const SPIKE_README = join(SPIKE_DIR, 'README.md');

function read(path: string): string {
  return readFileSync(path, 'utf8');
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`expected record, got ${typeof value}`);
  }
  return value as Record<string, unknown>;
}

function list(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error(`expected array, got ${typeof value}`);
  return value;
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir)
    .filter((name) => name.endsWith('.ts'))
    .sort()
    .map((name) => join(dir, name));
}

function importSpecifiers(source: string): string[] {
  const result: string[] = [];
  const patterns = [
    /\bfrom\s+['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) {
      const specifier = match[1];
      if (specifier !== undefined) result.push(specifier);
    }
  }
  return result;
}

function isAllowedExampleSpecifier(specifier: string): boolean {
  return (
    specifier === '@ventogame/graphics' ||
    specifier === '@ventogame/renderer-2d' ||
    specifier === '@ventogame/renderer-3d' ||
    specifier.startsWith('./') ||
    (specifier.startsWith('../') && specifier.includes('/packages/renderer-3d/'))
  );
}

function isAllowedToolSpecifier(specifier: string): boolean {
  return (
    specifier.startsWith('node:') ||
    specifier.startsWith('./') ||
    specifier.startsWith('../')
  );
}

// ── 校验器 fixture ───────────────────────────────────────────────────────────

const COMPARISON_KEYS = [
  'rt-a-scene.webgpu-vs-webgl2',
  'rt-b-sampled.webgpu-vs-webgl2',
  'rt-a-vs-rt-b.webgpu',
  'rt-a-vs-rt-b.webgl2',
] as const;

function makeCheck(id: string, group: string, pass = true): Record<string, unknown> {
  return {
    id,
    group,
    pass,
    detail: `${id} detail`,
    expected: { ok: true },
    actual: { ok: pass },
  };
}

function makeComparison(): Record<string, unknown> {
  return {
    passed: true,
    width: 320,
    height: 180,
    expectedWidth: 320,
    expectedHeight: 180,
    dimensionsMatch: true,
    mismatchPixels: 0,
    maxChannelDelta: 0,
    actualHash: '9551f4fcf4fb7280',
    expectedHash: '9551f4fcf4fb7280',
    hashesMatch: true,
  };
}

function makeImage(): Record<string, unknown> {
  return { width: 320, height: 180, bytes: 230400, hash: '9551f4fcf4fb7280' };
}

function makeMipmapWgsl(): Record<string, unknown> {
  return {
    source: 'assets/shaders/mipmap-blit.wgsl',
    define: '__VENTO_MIPMAP_BLIT_WGSL__',
    injected: true,
    bytes: 3600,
    charLength: 3500,
    hash: 'mipmaphash',
    hasVertexEntryPoint: true,
    hasFragmentEntryPoint: true,
  };
}

function makeMipmap(): Record<string, unknown> {
  const quadrants = [
    [32, 0, 0, 255],
    [96, 64, 0, 255],
    [160, 128, 64, 255],
    [224, 192, 128, 255],
  ];
  const average = [128, 96, 48, 255];
  return {
    wgsl: makeMipmapWgsl(),
    texture: {
      width: 4,
      height: 4,
      format: 'rgba8unorm',
      mipLevelCount: 3,
      usage: 23,
      usageFlags: ['RENDER_ATTACHMENT', 'TEXTURE_BINDING', 'COPY_SRC', 'COPY_DST'],
      sourceLayout: 'top-down-physical-raw',
    },
    pipeline: {
      shaderModule: true,
      bindGroupLayout: true,
      pipelineLayout: true,
      sampler: true,
      renderPipeline: true,
      texture: true,
      bindGroups: 2,
      renderPasses: 2,
      commandBuffersSubmitted: 2,
    },
    passes: [
      { level: 0, sourceMip: 0, targetMip: 1, drawVertices: 3, targetWidth: 2, targetHeight: 2 },
      { level: 1, sourceMip: 1, targetMip: 2, drawVertices: 3, targetWidth: 1, targetHeight: 1 },
    ],
    mip1: {
      width: 2,
      height: 2,
      order: ['top-left', 'top-right', 'bottom-left', 'bottom-right'],
      pixels: quadrants,
      expected: quadrants,
      matches: true,
      maxChannelDelta: 0,
    },
    mip2: {
      width: 1,
      height: 1,
      pixel: average,
      expected: average,
      matches: true,
      maxChannelDelta: 0,
    },
    noMirror: true,
    readback: { bytesPerRow: 256, stagingBytes: 768, mapped: true, bytes: 768 },
    validation: { pushed: true, popped: true, error: null, popError: null },
    error: null,
  };
}

function makePage(): Record<string, unknown> {
  const comparisons: Record<string, unknown> = {};
  for (const key of COMPARISON_KEYS) comparisons[key] = makeComparison();
  return {
    ok: true,
    checks: [makeCheck('env.navigator-gpu', 'environment'), makeCheck('golden.hashes', 'golden')],
    adapter: {
      available: true,
      preferredCanvasFormat: 'bgra8unorm',
      features: ['core-features-and-limits'],
      limits: { maxBindGroups: 4 },
      canvas: {
        width: 320,
        height: 180,
        format: 'rgba8unorm',
        alphaMode: 'opaque',
        usageFlags: ['RENDER_ATTACHMENT', 'COPY_SRC'],
      },
    },
    shader: {
      wgsl: {
        bytes: 1319,
        hash: '01d80a64',
        sharedVertexFragmentSource: true,
        entryPoints: ['vs_main', 'fs_main'],
      },
      glsl: { vertexBytes: 1096, fragmentBytes: 630 },
      mipmapWgsl: makeMipmapWgsl(),
    },
    device: { webgpu: {}, webgl2: {} },
    webgl2: { renderer: 'WebKit WebGL', version: 'WebGL 2.0 (OpenGL ES 3.0 Chromium)', contextLost: false },
    frames: {
      webgpu: { passStats: {}, graphReport: { executed: ['scene-rt', 'sample-rt', 'screen'] } },
      webgl2: { passStats: {}, graphReport: { executed: ['scene-rt', 'sample-rt', 'screen'] } },
    },
    readback: {
      webgpu: { rtA: makeImage(), rtB: makeImage() },
      webgl2: { rtA: makeImage(), rtB: makeImage() },
    },
    pixels: {
      samples: {
        webgpu: { passed: true, samples: {}, mismatches: [] },
        webgl2: { passed: true, samples: {}, mismatches: [] },
      },
    },
    golden: {
      passed: true,
      dimensionsMatch: true,
      mismatchPixels: 0,
      maxChannelDelta: 0,
      tolerance: 0,
      comparisons,
      hashes: { rtAEqual: true, rtBEqual: true, webgpuRtIdentity: true, webgl2RtIdentity: true },
      scenarios: {
        uploadedTextureSampling: { passed: true },
        renderTargetColorSampling: { passed: true },
        finalOffscreen: { passed: true },
      },
    },
    mipmap: makeMipmap(),
    advanced: {
      mesh3d: {
        webgpu: { hash: '77be7c916fa74929', drawCalls: 2 },
        webgl2: { hash: '77be7c916fa74929', drawCalls: 2 },
        comparison: { passed: true, mismatchPixels: 0, maxChannelDelta: 0 },
        center: [255, 13, 13, 255],
      },
      builtinProbe: {
        comparison: { passed: true, mismatchPixels: 0, maxChannelDelta: 0 },
        webgpu: '8b919e7f280adfe4',
        webgl2: '8b919e7f280adfe4',
        draw: { firstIndex: 2, baseVertex: 4, firstInstance: 2 },
        columns: [
          [99, 0, 64, 255],
          [85, 128, 128, 255],
          [95, 255, 191, 255],
        ],
      },
    },
    screenshot: {
      bytes: 230663,
      width: 320,
      height: 180,
      pngSignatureOk: true,
      bitDepth: 8,
      colorType: 6,
      decodedPixelsMatch: true,
      decodedMismatchPixels: 0,
      canvasToDataURL: { attempted: true, ok: true, passed: true, mismatchPixels: 0 },
    },
    diagnostics: {
      uncapturedErrors: [],
      glErrors: [],
      errorScope: { pushed: true, popped: true, error: null, popError: null },
      cleanup: {
        destroyErrors: [],
        destroyedCount: 12,
        webgpuBatchDisposed: true,
        webgl2BatchDisposed: true,
      },
      screenReadbackProbe: { attempted: true },
    },
  };
}

function makeReport(): Record<string, unknown> {
  const page = makePage();
  return {
    spike: 'web-gpu-demo',
    evidenceLevel: 'headless-browser-webgpu',
    ok: true,
    exitCode: 0,
    browser: { path: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', version: 'Google Chrome 159.0.8154.59' },
    chromeFlags: ['--headless=new', '--enable-unsafe-webgpu'],
    headless: true,
    adapter: structuredClone(page['adapter']),
    checks: structuredClone(page['checks']),
    pixels: structuredClone(page['pixels']),
    golden: structuredClone(page['golden']),
    screenshot: structuredClone(page['screenshot']),
    mipmap: structuredClone(page['mipmap']),
    advanced: structuredClone(page['advanced']),
    bundleBytes: 402644,
    durationMs: 1234,
    diagnostics: {
      consoleLines: [],
      exceptions: [],
      page: structuredClone(page['diagnostics']),
      wgslAssetHashMatch: true,
      mipmapWgslAssetHashMatch: true,
    },
    page: structuredClone(page),
  };
}

function expectValidPage(page: Record<string, unknown>): void {
  const result = validateWebGPU2DDemoResult(page);
  expect(result.errors).toEqual([]);
  expect(result.valid).toBe(true);
}

function expectInvalidPage(mutator: (page: Record<string, unknown>) => void, fragment: string): void {
  const page = makePage();
  mutator(page);
  const result = validateWebGPU2DDemoResult(page);
  expect(result.valid).toBe(false);
  expect(result.errors.some((error) => error.includes(fragment))).toBe(true);
}

function expectValidReport(report: Record<string, unknown>, exitCode?: number): void {
  const result = validateWebGPU2DDemoReport(report, exitCode);
  expect(result.errors).toEqual([]);
  expect(result.valid).toBe(true);
}

function expectInvalidReport(
  mutator: (report: Record<string, unknown>) => void,
  fragment: string,
  exitCode?: number,
): void {
  const report = makeReport();
  mutator(report);
  const result = validateWebGPU2DDemoReport(report, exitCode);
  expect(result.valid).toBe(false);
  expect(result.errors.some((error) => error.includes(fragment))).toBe(true);
}

// ── 1. 文件 / 依赖约束 ───────────────────────────────────────────────────────

describe('web-gpu-demo 静态契约 — 文件与零第三方依赖', () => {
  test('示例、驱动、校验器、README 全部存在且非空', () => {
    for (const file of [
      EXAMPLE_HTML,
      EXAMPLE_MAIN,
      EXAMPLE_README,
      RUN_TS,
      CHECK_JSON_TS,
      SPIKE_README,
    ]) {
      expect(existsSync(file)).toBe(true);
      expect(read(file).trim().length).toBeGreaterThan(0);
    }
  });

  test('examples/web-gpu-demo 与 tools/spikes/web-gpu-demo 没有 package.json，且只依赖允许来源', () => {
    expect(existsSync(join(EXAMPLE_DIR, 'package.json'))).toBe(false);
    expect(existsSync(join(SPIKE_DIR, 'package.json'))).toBe(false);

    for (const file of sourceFiles(EXAMPLE_DIR)) {
      const source = read(file);
      const specifiers = importSpecifiers(source);
      expect(specifiers.length).toBeGreaterThan(0);
      for (const specifier of specifiers) {
        expect(isAllowedExampleSpecifier(specifier)).toBe(true);
      }
    }
    for (const file of sourceFiles(SPIKE_DIR)) {
      const source = read(file);
      const specifiers = importSpecifiers(source);
      for (const specifier of specifiers) {
        expect(isAllowedToolSpecifier(specifier)).toBe(true);
      }
      expect(/from\s+['"](?!node:|\.\.?\/)/.test(source)).toBe(false);
    }
    // 目录中不出现 node_modules / 额外 JS 包清单。
    expect(existsSync(join(EXAMPLE_DIR, 'node_modules'))).toBe(false);
    expect(existsSync(join(SPIKE_DIR, 'node_modules'))).toBe(false);
  });
});

// ── 2. 着色器 / 后端分支静态约束 ─────────────────────────────────────────────

describe('web-gpu-demo 静态契约 — 无手写 GLSL / WGSL / 运行时转译 / 后端分支', () => {
  const forbiddenGlslLiterals = [
    '#version',
    'layout(',
    'gl_Position',
    'gl_FragColor',
    'precision highp',
    'precision mediump',
    'precision lowp',
    'uniform sampler2D',
    'void main()',
  ];

  test('example 与 tools 的 .ts 源码不含手写 GLSL 字面量、WGSL 字面量', () => {
    for (const file of [...sourceFiles(EXAMPLE_DIR), ...sourceFiles(SPIKE_DIR)]) {
      const source = read(file);
      for (const token of forbiddenGlslLiterals) {
        expect(source.includes(token)).toBe(false);
      }
      for (const token of ['@vertex', '@fragment', '@group(', 'textureSample(']) {
        expect(source.includes(token)).toBe(false);
      }
    }
  });

  test('WGSL 只通过 bundle-time define 从资产注入，页面不内嵌 WGSL', () => {
    const main = read(EXAMPLE_MAIN);
    const run = read(RUN_TS);
    expect(main).toContain('__VENTO_SPRITE_WGSL__');
    expect(main).toContain('__VENTO_SPRITE_SHADER__');
    expect(main).toContain('__VENTO_MIPMAP_BLIT_WGSL__');
    expect(main).toContain('spriteBatchShaderFromWgsl');
    expect(main).toContain('spriteBatchShaderFromGenerated');
    expect(main).toContain('loadNagaShaderMeta');
    expect(main).toContain('buildMipmapBlitShaderModuleDescriptor');
    expect(main).toContain('executeRawMipmapBlit');
    expect(main).toContain('__VENTO_MESH_LIT_WGSL__');
    expect(main).toContain('__VENTO_BUILTIN_PROBE_WGSL__');
    expect(main).toContain('runAdvancedSuites');
    const advancedSuites = read(join(EXAMPLE_DIR, 'advanced-suites.ts'));
    expect(advancedSuites).toContain('firstIndex: 2');
    expect(advancedSuites).toContain('baseVertex: 4');
    expect(advancedSuites).toContain('firstInstance: 2');
    expect(advancedSuites).toContain("stepMode: 'instance'");
    expect(advancedSuites).toContain('PROBE_INSTANCE_PREFIX');
    const builtinProbeWgsl = read(join(REPO_ROOT, 'assets', 'shaders', 'builtin-probe.wgsl'));
    expect(builtinProbeWgsl).toContain('@location(1) instanceMarker');

    expect(run).toContain('__VENTO_SPRITE_WGSL__');
    expect(run).toContain('__VENTO_SPRITE_SHADER__');
    expect(run).toContain('__VENTO_MIPMAP_BLIT_WGSL__');
    expect(run).toContain("SPRITE_WGSL_FILE = 'sprite-batch.wgsl'");
    expect(run).toContain("MIPMAP_BLIT_WGSL_FILE = 'mipmap-blit.wgsl'");
    expect(run).toContain("'sprite-batch.wgsl'");
    expect(run).toContain('mipmapWgslSource');
    expect(run).toContain("MESH_LIT_WGSL_FILE = 'mesh-lit.wgsl'");
    expect(run).toContain("BUILTIN_PROBE_WGSL_FILE = 'builtin-probe.wgsl'");
    expect(run).toContain('meshLitShaderText');
    expect(run).toContain('builtinProbeShaderText');
    expect(run).toContain("'assets', 'shaders'");
    expect(run).toContain('buildEngineShaders');
    expect(run).toContain('define:');
    expect(run).toContain("format: 'iife'");
    expect(run).toContain("target: 'browser'");
  });

  test('无运行时 WGSL→GLSL 转译：tools 不出现 naga / glslang / 转译调用；examples 只出现 loadNagaShaderMeta API 名', () => {
    const transpilePatterns = [/transpil/i, /glslang/i, /twgsl/i, /\bshaderc\b/i];
    for (const file of [...sourceFiles(EXAMPLE_DIR), ...sourceFiles(SPIKE_DIR)]) {
      const source = read(file);
      for (const pattern of transpilePatterns) {
        expect(pattern.test(source)).toBe(false);
      }
    }
    for (const file of sourceFiles(SPIKE_DIR)) {
      const source = read(file);
      expect(/\bnaga\b/i.test(source)).toBe(false);
    }
    for (const file of sourceFiles(EXAMPLE_DIR)) {
      const source = read(file).replace(/loadNagaShaderMeta/g, '');
      expect(/\bnaga\b/i.test(source)).toBe(false);
    }
  });

  test('不存在按后端名选择渲染路径的 `.backend ===` / switch(backend) 分支', () => {
    for (const file of [...sourceFiles(EXAMPLE_DIR), ...sourceFiles(SPIKE_DIR)]) {
      const source = read(file);
      expect(/\.backend\s*(?:===|!==|==|!=)/.test(source)).toBe(false);
      expect(/switch\s*\([^)]*\bbackend\b/.test(source)).toBe(false);
      expect(/if\s*\([^)]*\bbackend\s*(?:===|!==|==|!=)/.test(source)).toBe(false);
    }
    const main = read(EXAMPLE_MAIN);
    // 设备元数据快照可以读取 backend 字段，但不用于分支；仅核实没有三目/条件表达式按后端名分流。
    expect(/backend\s*['"]?\]?\s*\?/.test(main)).toBe(false);
  });
});

// ── 3. 驱动 CLI / flags / 清理 / 页面标记 ────────────────────────────────────

describe('web-gpu-demo 静态契约 — 驱动与页面标记', () => {
  test('驱动包含真实 WebGPU Chrome flags、零依赖 CDP、页面结果轮询与超时', () => {
    const run = read(RUN_TS);
    for (const marker of [
      "'--headless=new'",
      "'--enable-unsafe-webgpu'",
      "'--remote-debugging-port=0'",
      "'--user-data-dir=",
      "'--no-first-run'",
      "'--no-default-browser-check'",
      "'--disable-background-networking'",
      "'--disable-component-update'",
      "'--disable-sync'",
      "'--disable-extensions'",
      "'--disable-default-apps'",
      "'--mute-audio'",
      "'--hide-scrollbars'",
      "'--window-size=1000,700'",
      'CHROME_PATH',
      'CHROME_FLAGS',
      'Bun.spawn(',
      'Bun.serve(',
      'Bun.build(',
      'WebSocket',
      '/json/list',
      'DevToolsActivePort',
      'Runtime.enable',
      'Runtime.evaluate',
      'Runtime.consoleAPICalled',
      'Runtime.exceptionThrown',
      '__VENTO_WEB_GPU_DEMO_RESULT__',
      'validateWebGPU2DDemoResult',
      'PAGE_TIMEOUT_MS',
      'BROWSER_START_TIMEOUT_MS',
    ]) {
      expect(run).toContain(marker);
    }
    // GPU 不能被禁用。
    expect(run).not.toContain("'--disable-gpu'");
  });

  test('驱动支持全部 CLI 选项，并包含信号清理 / 临时目录保护', () => {
    const run = read(RUN_TS);
    for (const marker of [
      "'--json'",
      "'--out'",
      "'--headless=true'",
      "'--headless=false'",
      "'--keep-temp'",
      "'--help'",
      'parseDriverOptions',
      "'--out='",
      "'--headless='",
      'Unknown argument',
      'if (import.meta.main)',
      'SIGINT',
      'SIGTERM',
      'SIGKILL',
      '130',
      '143',
      'mkdtempSync',
      'rmSync',
      'RUN_DIR_PREFIX',
      'cleanupRunDir',
      'stopChrome',
      'cleanupPromise',
      'installSignalHandlers',
      '.stop(true)',
      'finally {',
      'report written to:',
    ]) {
      expect(run).toContain(marker);
    }
    // --json 时 stdout 只输出一个 JSON，摘要走 stderr。
    expect(run).toContain('emitJsonReport(report)');
    expect(run).toContain('printSummary(report, { stderrTail: run.stderrTail, failure, outPath }, (line) => console.error(line))');
  });

  test('驱动只读取 sprite-batch 构建期产物 + WGSL 资产（不依赖已有 dist）', () => {
    const run = read(RUN_TS);
    expect(run).toContain("sprite-batch.vertex.webgl2.glsl");
    expect(run).toContain("sprite-batch.fragment.webgl2.glsl");
    expect(run).toContain("sprite-batch.webgl2.meta.json");
    expect(run).toContain("sprite-batch.wgsl");
    expect(run).toContain('mipmap-blit.wgsl');
    expect(run).toContain('buildEngineShaders({ outputDir: shaderDir, verbose: false })');
    expect(run).toContain('wgslAssetHashMatch');
    expect(run).toContain('mipmapWgslAssetHashMatch');
    expect(run).not.toContain('dist/shaders');
  });

  test('校验器导出两个 validate 函数，自检模式 spawn run.ts --json 并校验退出码', () => {
    const check = read(CHECK_JSON_TS);
    for (const marker of [
      'export function validateWebGPU2DDemoResult',
      'export function validateWebGPU2DDemoReport',
      'ValidationResult',
      'if (import.meta.main)',
      'Bun.spawn(',
      "'--json'",
      'JSON.parse(',
      'json ok (ok=',
      'child.exited',
      'report.exitCode',
      'report.ok must agree',
      'spike must be "web-gpu-demo"',
      'evidenceLevel must be "headless-browser-webgpu"',
    ]) {
      expect(check).toContain(marker);
    }
  });

  test('index.html：可见 320x180 WebGPU 画布 + 隐藏 WebGL2 参考画布 + main.js', () => {
    const html = read(EXAMPLE_HTML);
    expect(html).toContain('<canvas id="game-canvas" width="320" height="180"></canvas>');
    expect(html).toContain('<canvas id="webgl2-canvas" width="320" height="180" aria-hidden="true"></canvas>');
    expect(html).toContain('<script src="./main.js"></script>');
    expect(html).toContain('position: absolute');
    expect(html).toContain('left: -10000px');
  });

  test('main.ts 包含真实 WebGPU 桥接、双后端场景、读回 / 截图 / 像素比较、错误监听与控制句柄标记', () => {
    const main = read(EXAMPLE_MAIN);
    for (const marker of [
      'navigator.gpu',
      'requestAdapter',
      'requestDevice',
      'getPreferredCanvasFormat',
      "getContext('webgpu')",
      'configure(',
      "const canvasFormat = 'rgba8unorm';",
      'format: canvasFormat',
      "alphaMode: 'opaque'",
      'WebGPUTextureUsage.RENDER_ATTACHMENT | WebGPUTextureUsage.COPY_SRC',
      'WebGPUScreenProvider',
      'new WebGPUDevice(raw as unknown as WebGPUDeviceLike',
      'new WebGL2GraphicsDevice',
      'new SpriteBatch',
      'new OrthographicCamera2D',
      'new RenderGraph',
      'spriteBatchShaderFromWgsl',
      'spriteBatchShaderFromGenerated',
      'loadNagaShaderMeta',
      'compareRgbaImages',
      'hashRgbaImage',
      'readPixelsAsync',
      "captureScreenshotAsync(device, { target: webgpuRuntime.rtB.id, format: 'png' })",
      'glDevice.readPixels',
      'gl.getError()',
      'uncapturederror',
      'pushErrorScope',
      'popErrorScope',
      'lost',
      'toDataURL',
      'OffscreenCanvas',
      'createImageBitmap',
      'writeTexture',
      'uvRect',
      'rotation',
      'tint',
      'clearColor',
      'inputs: [rtA]',
      'inputs: [rtB]',
      'probeScreenReadback',
      '__VENTO_WEB_GPU_DEMO__',
      '__VENTO_WEB_GPU_DEMO_RESULT__',
      'getState',
      'finalize',
      'BrowserGlobalScope',
      '__VENTO_MIPMAP_BLIT_WGSL__',
      'buildMipmapBlitShaderModuleDescriptor',
      'buildMipmapBlitRenderPipelineDescriptor',
      'executeRawMipmapBlit',
      'copyTextureToBuffer',
      'shader.mipmap-blit-injected-asset',
      'mipmap-blit.raw-real-webgpu',
      'mipmap-blit.mip-pixels',
      'mipmapWgsl',
    ]) {
      expect(main).toContain(marker);
    }
    // 无 DOM lib：浏览器类型通过结构类型声明在 globalThis 上。
    expect(main).toContain('interface BrowserGlobalScope');
    expect(main).toContain('(globalThis as unknown as BrowserGlobalScope)');
  });

  test('README 记录证据等级 2、2026-12-16 实际结果、golden hash 与未覆盖范围', () => {
    const exampleReadme = read(EXAMPLE_README);
    const spikeReadme = read(SPIKE_README);
    for (const doc of [exampleReadme, spikeReadme]) {
      expect(doc).toContain('2026-12-16');
      expect(doc).toMatch(/等级 2|level 2/i);
      expect(doc).toContain('31/31');
      expect(doc).toContain('原有 26 项');
      expect(doc).toContain('9551f4fcf4fb7280');
      expect(doc).toMatch(/mismatchPixels[^\n]*0|0 mismatch/);
      expect(doc).toContain('微信');
      expect(doc).toContain('Android');
      expect(doc).toContain('iOS');
      expect(doc).toContain('ADR-0026');
      expect(doc).toContain('clip.y');
      expect(doc).toContain('writeTexture');
      expect(doc).toContain('origin.y');
      expect(doc).toContain('mipmap-blit.wgsl');
      expect(doc).toContain('__VENTO_MIPMAP_BLIT_WGSL__');
      expect(doc).toContain('mipmapWgslAssetHashMatch');
      expect(doc).toContain('mipmapWgsl');
    }
    expect(spikeReadme).toContain('未覆盖范围');
    expect(spikeReadme).toContain('## JSON 报告字段');
    for (const field of [
      'spike',
      'evidenceLevel',
      'exitCode',
      'browser',
      'chromeFlags',
      'adapter',
      'checks',
      'pixels',
      'golden',
      'screenshot',
      'mipmap',
      'bundleBytes',
      'durationMs',
      'diagnostics',
    ]) {
      expect(spikeReadme).toContain(field);
    }
    for (const token of [
      '--json',
      '--out',
      '--headless',
      '--keep-temp',
      '--help',
      'CHROME_PATH',
      'CHROME_FLAGS',
      'check-json.ts',
      'run.ts',
      'WebGPU 2D Demo',
      '写时复制',
      'queue.writeBuffer',
      '原生句柄',
      '__VENTO_MIPMAP_BLIT_WGSL__',
      'mipmap-blit.raw-real-webgpu',
      'mipmap-blit.mip-pixels',
      'mipmapWgslAssetHashMatch',
      'copyTextureToBuffer',
    ]) {
      expect(spikeReadme).toContain(token);
    }
  });

  test('README 中的 golden / 采样数字与页面实现阈值一致（容忍 0 用于 golden，±1 仅用于采样）', () => {
    const main = read(EXAMPLE_MAIN);
    expect(main).toContain('const GOLDEN_TOLERANCE = 0;');
    expect(main).toContain('const SAMPLE_TOLERANCE = 1;');
    expect(main).toContain('tolerance: GOLDEN_TOLERANCE');
    const spikeReadme = read(SPIKE_README);
    expect(spikeReadme).toContain('tolerance 0');
    expect(spikeReadme).toContain('230,400');
  });
});

// ── 4. CLI 解析 ──────────────────────────────────────────────────────────────

describe('web-gpu-demo — parseDriverOptions', () => {
  test('默认值：json=false / out=null / headless=true / keepTemp=false / help=false', () => {
    expect(parseDriverOptions([])).toEqual({
      json: false,
      out: null,
      headless: true,
      keepTemp: false,
      help: false,
    });
  });

  test('全部选项与 = 形式解析', () => {
    expect(parseDriverOptions(['--json', '--out', '/tmp/report.json', '--headless=false', '--keep-temp'])).toEqual({
      json: true,
      out: '/tmp/report.json',
      headless: false,
      keepTemp: true,
      help: false,
    });
    expect(parseDriverOptions(['--out=/tmp/a.json', '--headless', '--json'])).toEqual({
      json: true,
      out: '/tmp/a.json',
      headless: true,
      keepTemp: false,
      help: false,
    });
    expect(parseDriverOptions(['--headless=true'])).toEqual({
      json: false,
      out: null,
      headless: true,
      keepTemp: false,
      help: false,
    });
    expect(parseDriverOptions(['--help']).help).toBe(true);
    expect(parseDriverOptions(['-h']).help).toBe(true);
  });

  test('非法参数抛错：未知参数、缺失 --out、空 --out=、非法 --headless 值', () => {
    expect(() => parseDriverOptions(['--bogus'])).toThrow(/Unknown argument/);
    expect(() => parseDriverOptions(['--out'])).toThrow(/--out requires a file path/);
    expect(() => parseDriverOptions(['--out', '--json'])).toThrow(/--out requires a file path/);
    expect(() => parseDriverOptions(['--out='])).toThrow(/--out requires a file path/);
    expect(() => parseDriverOptions(['--headless=maybe'])).toThrow(/Invalid --headless value/);
  });
});

// ── 5. 校验器正负例 ──────────────────────────────────────────────────────────

describe('web-gpu-demo — validateWebGPU2DDemoResult 正负例', () => {
  test('合法成功页面结果通过校验', () => {
    expectValidPage(makePage());
  });

  test('合法失败页面结果（ok=false + error + 失败 check）通过校验', () => {
    const page: Record<string, unknown> = {
      ok: false,
      error: 'page checks failed: pixels.webgpu-samples',
      checks: [makeCheck('pixels.webgpu-samples', 'pixels', false)],
    };
    expectValidPage(page);
  });

  test('页面结果负例：基本字段 / checks 结构', () => {
    expect(validateWebGPU2DDemoResult(null).valid).toBe(false);
    expect(validateWebGPU2DDemoResult([]).valid).toBe(false);
    expectInvalidPage((page) => {
      page['ok'] = 'true';
    }, '.page.ok must be boolean');
    expectInvalidPage((page) => {
      page['ok'] = false;
    }, '.page.ok is false but .page.error is missing');
    expectInvalidPage((page) => {
      page['ok'] = true;
      page['error'] = 'stale';
    }, '.page.ok is true but .page.error is present');
    expectInvalidPage((page) => {
      list(page['checks']).push(makeCheck('env.navigator-gpu', 'environment'));
    }, 'duplicates');
    expectInvalidPage((page) => {
      record(list(page['checks'])[0])['detail'] = '';
    }, '.detail must be a non-empty string');
    expectInvalidPage((page) => {
      delete record(list(page['checks'])[0])['expected'];
    }, '.expected is required');
    expectInvalidPage((page) => {
      delete record(list(page['checks'])[0])['actual'];
    }, '.actual is required');
    expectInvalidPage((page) => {
      page['checks'] = [];
    }, '.page.checks must not be empty');
    expectInvalidPage((page) => {
      record(list(page['checks'])[0])['pass'] = false;
    }, 'checks failed');
    expectInvalidPage((page) => {
      delete page['adapter'];
    }, '.page.adapter must be an object');
  });

  test('页面结果负例：adapter / shader / webgl2 / frames / readback', () => {
    expectInvalidPage((page) => {
      record(page['adapter'])['preferredCanvasFormat'] = '';
    }, 'preferredCanvasFormat');
    expectInvalidPage((page) => {
      record(record(page['adapter'])['canvas'])['format'] = 'bgra8unorm';
    }, 'canvas.format must be "rgba8unorm"');
    expectInvalidPage((page) => {
      record(record(page['adapter'])['canvas'])['usageFlags'] = ['RENDER_ATTACHMENT'];
    }, 'usageFlags must include COPY_SRC');
    expectInvalidPage((page) => {
      record(record(page['shader'])['wgsl'])['sharedVertexFragmentSource'] = false;
    }, 'sharedVertexFragmentSource');
    expectInvalidPage((page) => {
      record(record(page['shader'])['wgsl'])['entryPoints'] = ['vs_main'];
    }, 'entryPoints must contain vertex + fragment');
    expectInvalidPage((page) => {
      record(record(page['shader'])['glsl'])['vertexBytes'] = 0;
    }, 'vertexBytes / fragmentBytes must be positive');
    expectInvalidPage((page) => {
      record(page['webgl2'])['contextLost'] = true;
    }, 'contextLost must be false');
    expectInvalidPage((page) => {
      record(record(page['frames'])['webgpu'])['graphReport'] = { executed: ['scene-rt'] };
    }, 'executed must have 3 passes');
    expectInvalidPage((page) => {
      record(record(record(page['readback'])['webgpu'])['rtA'])['bytes'] = 1;
    }, 'must describe a 320x180 RGBA8 image');
  });

  test('页面结果负例：pixels / golden / screenshot / diagnostics', () => {
    expectInvalidPage((page) => {
      record(record(record(page['pixels'])['samples'])['webgpu'])['passed'] = false;
    }, 'samples.webgpu.passed must be true');
    expectInvalidPage((page) => {
      record(page['golden'])['mismatchPixels'] = 1;
    }, 'golden.mismatchPixels must be 0');
    expectInvalidPage((page) => {
      record(page['golden'])['maxChannelDelta'] = 1;
    }, 'golden.maxChannelDelta must be 0');
    expectInvalidPage((page) => {
      delete record(record(page['golden'])['comparisons'])['rt-b-sampled.webgpu-vs-webgl2'];
    }, 'comparisons.rt-b-sampled.webgpu-vs-webgl2 is required');
    expectInvalidPage((page) => {
      const comparison = record(record(record(page['golden'])['comparisons'])['rt-a-scene.webgpu-vs-webgl2']);
      comparison['passed'] = false;
      comparison['mismatchPixels'] = 2;
    }, 'rt-a-scene.webgpu-vs-webgl2.passed must be true');
    expectInvalidPage((page) => {
      record(record(record(page['golden'])['comparisons'])['rt-a-scene.webgpu-vs-webgl2'])['mismatchPixels'] = 2;
    }, 'passed is true but mismatchPixels is 2');
    expectInvalidPage((page) => {
      record(record(record(page['golden'])['comparisons'])['rt-a-scene.webgpu-vs-webgl2'])['hashesMatch'] = false;
    }, 'rt-a-scene.webgpu-vs-webgl2.hashesMatch must be true');
    expectInvalidPage((page) => {
      record(record(page['golden'])['hashes'])['rtAEqual'] = false;
    }, 'hashes.rtAEqual must be true');
    expectInvalidPage((page) => {
      record(record(page['golden'])['scenarios'])['uploadedTextureSampling'] = { passed: false };
    }, 'scenarios.uploadedTextureSampling.passed must be true');
    expectInvalidPage((page) => {
      record(page['screenshot'])['bytes'] = 0;
    }, 'screenshot.bytes must be a positive integer');
    expectInvalidPage((page) => {
      record(page['screenshot'])['decodedMismatchPixels'] = 3;
    }, 'decoded pixels must match');
    expectInvalidPage((page) => {
      record(record(page['screenshot'])['canvasToDataURL'])['ok'] = false;
    }, 'canvasToDataURL must succeed');
    expectInvalidPage((page) => {
      record(record(page['screenshot'])['canvasToDataURL'])['mismatchPixels'] = 5;
    }, 'canvasToDataURL must match rtA pixels');
    expectInvalidPage((page) => {
      record(page['diagnostics'])['uncapturedErrors'] = ['GPUValidationError'];
    }, 'uncapturedErrors must be empty');
    expectInvalidPage((page) => {
      record(page['diagnostics'])['glErrors'] = [1280];
    }, 'glErrors must be empty');
    expectInvalidPage((page) => {
      record(record(page['diagnostics'])['errorScope'])['error'] = 'GPUValidationError';
    }, 'clean validation scope');
    expectInvalidPage((page) => {
      record(record(page['diagnostics'])['cleanup'])['destroyErrors'] = ['boom'];
    }, 'destroyErrors must be empty');
    expectInvalidPage((page) => {
      record(record(page['diagnostics'])['cleanup'])['webgpuBatchDisposed'] = false;
    }, 'batches must be disposed');
    expectInvalidPage((page) => {
      record(record(page['diagnostics'])['screenReadbackProbe'])['attempted'] = false;
    }, 'screenReadbackProbe.attempted must be true');
  });
  test('页面结果负例：mipmap / mipmapWgsl 校验', () => {
    expectInvalidPage((page) => {
      record(page['mipmap'])['pipeline'] = {
        ...record(record(page['mipmap'])['pipeline']),
        renderPasses: 1,
      };
    }, 'pipeline.renderPasses must be 2');
    expectInvalidPage((page) => {
      record(record(page['mipmap'])['mip1'])['matches'] = false;
    }, 'mip1.matches must be true');
    expectInvalidPage((page) => {
      record(record(page['mipmap'])['validation'])['error'] = 'validation boom';
    }, 'validation must be a clean');
    expectInvalidPage((page) => {
      record(page['mipmap'])['noMirror'] = false;
    }, 'noMirror must be true');
    expectInvalidPage((page) => {
      record(record(page['shader'])['mipmapWgsl'])['hash'] = '';
    }, 'mipmapWgsl.hash');
    expectInvalidPage((page) => {
      delete page['mipmap'];
    }, '.page.mipmap must be an object');
  });

  test('页面结果负例：advanced 3D/builtin 双后端证据与零偏移回退', () => {
    expectInvalidPage((page) => {
      record(record(record(page['advanced'])['builtinProbe'])['comparison'])['passed'] = false;
    }, 'advanced.builtinProbe.comparison.passed must be true');
    expectInvalidPage((page) => {
      record(record(page['advanced'])['mesh3d'])['comparison'] = {
        passed: true,
        mismatchPixels: 3,
        maxChannelDelta: 0,
      };
    }, 'advanced.mesh3d.comparison.mismatchPixels must be 0');
    expectInvalidPage((page) => {
      record(record(record(page['advanced'])['builtinProbe'])['draw'])['baseVertex'] = 0;
    }, 'builtinProbe.draw.baseVertex must be a positive integer');
    expectInvalidPage((page) => {
      record(record(record(page['advanced'])['builtinProbe'])['draw'])['firstInstance'] = 0;
    }, 'builtinProbe.draw.firstInstance must be a positive integer');
    expectInvalidPage((page) => {
      record(record(page['advanced'])['builtinProbe'])['webgl2'] = 'different';
    }, 'webgpu/webgl2 hashes must be equal');
    expectInvalidPage((page) => {
      delete page['advanced'];
    }, '.page.advanced must be an object');
  });
});

describe('web-gpu-demo — validateWebGPU2DDemoReport 正负例', () => {
  test('合法成功报告通过校验（含 exitCode 匹配）', () => {
    expectValidReport(makeReport());
    expectValidReport(makeReport(), 0);
  });

  test('合法失败报告（最小字段）与带 error 的失败报告通过校验', () => {
    expectValidReport({
      spike: 'web-gpu-demo',
      evidenceLevel: 'headless-browser-webgpu',
      ok: false,
      exitCode: 1,
      error: 'Chrome not found',
    });
    expectValidReport(
      {
        spike: 'web-gpu-demo',
        evidenceLevel: 'headless-browser-webgpu',
        ok: false,
        exitCode: 1,
        error: 'page checks failed: golden.hashes',
        checks: [makeCheck('golden.hashes', 'golden', false)],
        page: {
          ok: false,
          error: 'page checks failed: golden.hashes',
          checks: [makeCheck('golden.hashes', 'golden', false)],
        },
        diagnostics: { consoleLines: [], exceptions: [] },
      },
      1,
    );
  });

  test('报告负例：标识、ok/exitCode、错误、exitCode 参数', () => {
    expect(validateWebGPU2DDemoReport(null).valid).toBe(false);
    expectInvalidReport((report) => {
      report['spike'] = 'web-2d-demo';
    }, 'spike must be "web-gpu-demo"');
    expectInvalidReport((report) => {
      report['evidenceLevel'] = 'fake';
    }, 'evidenceLevel must be "headless-browser-webgpu"');
    expectInvalidReport((report) => {
      report['ok'] = 'yes';
    }, 'report.ok must be boolean');
    expectInvalidReport((report) => {
      report['ok'] = false;
      report['error'] = 'failed';
    }, 'report.ok must agree');
    expectInvalidReport((report) => {
      report['ok'] = false;
      report['exitCode'] = 1;
      delete report['error'];
    }, 'must include a string error');
    const report = makeReport();
    const mismatch = validateWebGPU2DDemoReport(report, 1);
    expect(mismatch.valid).toBe(false);
    expect(mismatch.errors.some((error) => error.includes('does not match process exit (1)'))).toBe(true);
  });

  test('报告负例：成功报告必需字段缺失', () => {
    for (const field of [
      'browser',
      'chromeFlags',
      'adapter',
      'checks',
      'pixels',
      'golden',
      'screenshot',
      'bundleBytes',
      'durationMs',
      'diagnostics',
      'page',
    ]) {
      expectInvalidReport((report) => {
        delete report[field];
      }, `report.${field} is missing`);
    }
  });

  test('报告负例：字段类型 / checks 镜像 / page ok 一致性', () => {
    expectInvalidReport((report) => {
      report['browser'] = { path: '', version: 'x' };
    }, 'browser.path must be a non-empty string');
    expectInvalidReport((report) => {
      report['chromeFlags'] = '--headless=new';
    }, 'chromeFlags must be an array of strings');
    expectInvalidReport((report) => {
      report['bundleBytes'] = 0;
    }, 'bundleBytes must be a positive integer');
    expectInvalidReport((report) => {
      report['durationMs'] = -1;
    }, 'durationMs must be a non-negative number');
    expectInvalidReport((report) => {
      report['diagnostics'] = { consoleLines: [], exceptions: 'boom' };
    }, 'diagnostics.exceptions must be an array');
    expectInvalidReport((report) => {
      list(report['checks']).pop();
    }, 'report.checks must mirror report.page.checks length');
    expectInvalidReport((report) => {
      record(list(report['checks'])[0])['pass'] = false;
    }, 'report.checks[0] must mirror');
    expectInvalidReport((report) => {
      record(report['page'])['ok'] = false;
      record(report['page'])['error'] = 'failed';
    }, 'report.ok is true but report.page.ok is not true');
    expectInvalidReport((report) => {
      record(record(report['golden'])['comparisons'])['rt-a-vs-rt-b.webgpu'] = {
        ...makeComparison(),
        passed: false,
        mismatchPixels: 4,
      };
    }, 'comparisons.rt-a-vs-rt-b.webgpu.passed must be true');
    expectInvalidReport((report) => {
      record(report['screenshot'])['width'] = 100;
    }, 'dimensions must be 320x180');
    expectInvalidReport((report) => {
      report['shaderArtifacts'] = { allPresent: false, wgsl: { hash: '' } };
    }, 'shaderArtifacts');
    expectInvalidReport((report) => {
      report['shaderArtifacts'] = {
        allPresent: true,
        wgsl: { bytes: 1319, hash: '01d80a64' },
      };
    }, 'shaderArtifacts.mipmapWgsl');
    expectInvalidReport((report) => {
      record(report['diagnostics'])['mipmapWgslAssetHashMatch'] = false;
    }, 'mipmapWgslAssetHashMatch must be true');
    expectInvalidReport((report) => {
      record(report['mipmap'])['mip2'] = {
        ...record(record(report['mipmap'])['mip2']),
        matches: false,
      };
    }, 'mip2.matches must be true');
  });
});
