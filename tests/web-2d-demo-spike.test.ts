/**
 * Static contract tests for the Web 2D Demo real-browser spike (P1 slice).
 *
 * These tests NEVER launch Chrome: they inspect source files / README claims, import the
 * pure driver option parser and JSON validators, and run positive / negative fixtures.
 * Real browser execution is documented in tools/spikes/web-2d-demo/README.md.
 */

import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  validateWebDemoReport,
  validateWebDemoResult,
  type ValidationResult,
} from '../tools/spikes/web-2d-demo/check-json';
import { parseDriverOptions } from '../tools/spikes/web-2d-demo/run';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(TEST_DIR, '..');
const EXAMPLE_DIR = join(REPO_ROOT, 'examples', 'web-2d-demo');
const SPIKE_DIR = join(REPO_ROOT, 'tools', 'spikes', 'web-2d-demo');

const DEMO_FILES = ['index.html', 'main.ts', 'README.md'] as const;
const SPIKE_FILES = ['run.ts', 'check-json.ts', 'README.md'] as const;

const FORBIDDEN_GLSL_TOKENS: readonly { readonly label: string; readonly pattern: RegExp }[] = [
  { label: '#version', pattern: /#version/ },
  { label: 'layout(...)', pattern: /\blayout\s*\(/ },
  { label: 'gl_Position', pattern: /\bgl_Position\b/ },
  { label: 'precision highp/mediump/lowp', pattern: /\bprecision\s+(?:highp|mediump|lowp)\b/ },
  { label: 'sampler2D uniform', pattern: /\buniform\s+(?:highp\s+)?sampler2D\b/ },
  { label: 'GLSL main()', pattern: /\bvoid\s+main\s*\(\s*\)/ },
];

function readText(path: string): string {
  return readFileSync(path, 'utf8');
}

function readExample(name: (typeof DEMO_FILES)[number]): string {
  return readText(join(EXAMPLE_DIR, name));
}

function readSpike(name: (typeof SPIKE_FILES)[number]): string {
  return readText(join(SPIKE_DIR, name));
}

function extractImportSpecifiers(source: string): string[] {
  const specifiers: string[] = [];
  const staticFrom = /\bfrom\s+['"]([^'"]+)['"]/g;
  for (const match of source.matchAll(staticFrom)) {
    if (match[1] !== undefined) specifiers.push(match[1]);
  }
  const sideEffect = /\bimport\s+['"]([^'"]+)['"]/g;
  for (const match of source.matchAll(sideEffect)) {
    if (match[1] !== undefined) specifiers.push(match[1]);
  }
  const dynamicImport = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  for (const match of source.matchAll(dynamicImport)) {
    if (match[1] !== undefined) specifiers.push(match[1]);
  }
  return specifiers;
}

interface CheckFixture {
  name: string;
  pass: boolean;
  expected: unknown;
  actual: unknown;
  detail?: string;
}

interface PageFixture {
  ok: boolean;
  checks: CheckFixture[];
  glRenderer: string | null;
  glVersion: string | null;
  error?: string;
  pixelResults?: Record<string, unknown>;
  browserPlatform?: Record<string, unknown>;
  engine?: Record<string, unknown>;
  input?: Record<string, unknown>;
  screenshot?: Record<string, unknown>;
  renderStats?: unknown;
  batchTotals?: unknown;
  shader?: unknown;
}

function validPageFixture(overrides: Partial<PageFixture> = {}): PageFixture {
  return {
    ok: true,
    checks: [
      {
        name: 'shader.generated-bundle',
        pass: true,
        expected: { vertexBytes: '> 0' },
        actual: { vertexBytes: 1096 },
        detail: 'generated sprite-batch shader from build-time define',
      },
      {
        name: 'screen.background-clear',
        pass: true,
        expected: [51, 102, 153, 255],
        actual: [51, 102, 153, 255],
      },
    ],
    glRenderer: 'ANGLE (Apple, ANGLE Metal Renderer: Apple M3, Unspecified Version)',
    glVersion: 'WebGL 2.0 (OpenGL ES 3.0 Chromium)',
    pixelResults: { 'initial.samples': { background: [51, 102, 153, 255] } },
    browserPlatform: {
      type: 'browser',
      canvasCached: true,
      canvasWidth: 320,
      canvasHeight: 180,
      contextKind: 'webgl2',
    },
    engine: {
      state: 'paused',
      loopFrames: 2,
      engineTicks: 2,
      framesRendered: 2,
      passExecutions: 2,
      lastExecuted: ['scene'],
    },
    input: { delivery: 'cdp-input', final: { pointerDown: false } },
    screenshot: {
      bytes: 230663,
      width: 320,
      height: 180,
      pngSignatureOk: true,
      bitDepth: 8,
      colorType: 6,
      decodedPixelsMatch: true,
      decodedMismatchPixels: 0,
    },
    renderStats: { sprites: 4, batches: 3, drawCalls: 3, vertices: 16, indices: 24 },
    batchTotals: { sprites: 28, batches: 21, drawCalls: 21, pending: 0, disposed: true },
    shader: { vertexBytes: 1096, fragmentBytes: 630 },
    ...overrides,
  };
}

interface ReportFixture {
  spike: string;
  evidenceLevel: string;
  ok: boolean;
  exitCode: number;
  error?: string;
  browser?: { path: string; version: string };
  args?: string[];
  pageUrl?: string;
  headless?: boolean;
  shaderArtifacts?: {
    dir: string;
    files: { name: string; present: boolean; bytes: number | null }[];
    allPresent: boolean;
  };
  bundleBytes?: number;
  inputDelivery?: string;
  tempDir?: string;
  page?: PageFixture;
  diagnostics?: { consoleLines: string[]; exceptions: string[] };
}

function validReportFixture(overrides: Partial<ReportFixture> = {}): ReportFixture {
  return {
    spike: 'web-2d-demo',
    evidenceLevel: 'headless-browser-webgl2-demo',
    ok: true,
    exitCode: 0,
    browser: {
      path: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      version: 'Google Chrome 159.0.8154.59',
    },
    args: [
      '--headless=new',
      '--remote-debugging-port=0',
      '--user-data-dir=/tmp/vento-web-2d-demo-x/profile',
      '--window-size=1000,700',
    ],
    pageUrl: 'http://127.0.0.1:65098/',
    headless: true,
    shaderArtifacts: {
      dir: '/tmp/vento-web-2d-demo-x/shaders',
      files: [
        { name: 'sprite-batch.vertex.webgl2.glsl', present: true, bytes: 1096 },
        { name: 'sprite-batch.fragment.webgl2.glsl', present: true, bytes: 630 },
        { name: 'sprite-batch.webgl2.meta.json', present: true, bytes: 850 },
      ],
      allPresent: true,
    },
    bundleBytes: 351107,
    inputDelivery: 'cdp-input',
    page: validPageFixture(),
    ...overrides,
  };
}

function expectValid(result: ValidationResult): void {
  expect(result.errors).toEqual([]);
  expect(result.valid).toBe(true);
}

function expectInvalid(result: ValidationResult, pattern: RegExp): void {
  expect(result.valid).toBe(false);
  expect(result.errors.length).toBeGreaterThan(0);
  expect(result.errors.join('\n')).toMatch(pattern);
}

describe('web-2d-demo files and dependencies', () => {
  test('all demo and spike files exist', () => {
    for (const name of DEMO_FILES) {
      expect(existsSync(join(EXAMPLE_DIR, name))).toBe(true);
    }
    for (const name of SPIKE_FILES) {
      expect(existsSync(join(SPIKE_DIR, name))).toBe(true);
    }
  });

  test('demo and spike directories do not add package.json / third-party dependencies', () => {
    expect(existsSync(join(EXAMPLE_DIR, 'package.json'))).toBe(false);
    expect(existsSync(join(SPIKE_DIR, 'package.json'))).toBe(false);
    expect(existsSync(join(EXAMPLE_DIR, 'node_modules'))).toBe(false);
    expect(existsSync(join(SPIKE_DIR, 'node_modules'))).toBe(false);

    const mainTs = readExample('main.ts');
    const mainImports = extractImportSpecifiers(mainTs);
    expect(mainImports.length).toBeGreaterThan(0);
    for (const specifier of mainImports) {
      expect(specifier).toMatch(/^@ventogame\/(?:engine|input|platform|graphics|renderer-2d)$/);
    }

    // Driver + validator may only use Node built-ins, the shader build tool and local helpers.
    for (const name of ['run.ts', 'check-json.ts'] as const) {
      const source = readSpike(name);
      const specifiers = extractImportSpecifiers(source);
      expect(specifiers.length).toBeGreaterThan(0);
      for (const specifier of specifiers) {
        const allowed =
          specifier.startsWith('node:') ||
          specifier === './check-json' ||
          specifier === '../../build-engine-shaders';
        expect(allowed).toBe(true);
      }
    }

    // index.html has no external resources / CDN / scripts beyond the local bundle.
    const html = readExample('index.html');
    expect(html).toMatch(/<script\s+src="\.\/main\.js"><\/script>/);
    expect(html).not.toMatch(/https?:\/\//);
    expect(html).not.toMatch(/<script[^>]+src="(?!\.\/main\.js)/);
    expect(html).not.toMatch(/<link\b/i);
    expect(html).not.toMatch(/importmap/i);
  });

  test('no hand-written GLSL in the demo page, driver or validator', () => {
    for (const [label, source] of [
      ['examples/main.ts', readExample('main.ts')],
      ['examples/index.html', readExample('index.html')],
      ['spike/run.ts', readSpike('run.ts')],
      ['spike/check-json.ts', readSpike('check-json.ts')],
    ] as const) {
      for (const token of FORBIDDEN_GLSL_TOKENS) {
        expect({ label, token: token.label, matched: token.pattern.test(source) }).toEqual({
          label,
          token: token.label,
          matched: false,
        });
      }
    }
  });
});

describe('web-2d-demo page integration markers', () => {
  const mainTs = readExample('main.ts');

  test('uses the real production stack required by the P1 slice', () => {
    const required: readonly string[] = [
      'BrowserPlatform',
      'getScreenCanvas()',
      "createGraphicsContext(canvas, 'webgl2'",
      'WebGL2GraphicsDevice',
      'spriteBatchShaderFromGenerated',
      '__VENTO_SPRITE_SHADER__',
      '__VENTO_WEB_2D_DEMO__',
      '__VENTO_WEB_2D_DEMO_RESULT__',
      'OrthographicCamera2D',
      'SpriteBatch',
      'RenderGraph',
      'maxSpritesPerDraw: 2048',
      'InputState',
      'bindPlatformInput',
      'Engine',
      'EngineRenderer',
      'device.readPixels(',
      'captureScreenshot(',
      "format: 'png'",
      'inputState.endFrame()',
      'batch.dispose()',
      'engine.dispose()',
      'device.destroy(',
    ];
    for (const token of required) {
      expect(mainTs).toContain(token);
    }
  });

  test('camera, sprites, textures, render graph pass and size are wired as contracted', () => {
    expect(mainTs).toMatch(/const WIDTH = 320;/);
    expect(mainTs).toMatch(/const HEIGHT = 180;/);
    expect(mainTs).toMatch(/new OrthographicCamera2D\(\{[\s\S]*?position: \{ x: WIDTH \/ 2, y: HEIGHT \/ 2 \}/);
    expect(mainTs).toMatch(/zoom: 1,/);
    expect(mainTs).toMatch(/viewportWidth: WIDTH,/);
    expect(mainTs).toMatch(/viewportHeight: HEIGHT,/);
    expect(mainTs).toContain("name: 'scene'");
    expect(mainTs).toMatch(/const CLEAR_COLOR: readonly \[number, number, number, number\] = \[0\.2, 0\.4, 0\.6, 1\];/);
    expect(mainTs).toContain('textureA');
    expect(mainTs).toContain('textureB');
    expect(mainTs).toContain('SPRITE2_TINT');
    expect(mainTs).toContain('SPRITE4_TINT_POINTER');
    expect(mainTs).toMatch(/const SPRITE2_TINT: FloatRgba = \[1, 0\.5, 1, 1\];/);
    expect(mainTs).toMatch(/const SPRITE4_TINT_POINTER: FloatRgba = \[1, 0\.5, 0\.5, 1\];/);
    expect(mainTs).toContain('ArrowRight');
    expect(mainTs).toContain('ArrowLeft');
    expect(mainTs).toContain('ArrowUp');
    expect(mainTs).toContain('ArrowDown');
    expect(mainTs).toContain('endFrame()');
  });

  test('contract check names and honest diagnostic checks are present', () => {
    const names: readonly string[] = [
      'shader.generated-bundle',
      'browser.platform',
      'engine.initial-frames',
      'sprite.batch-runs',
      'screen.background-clear',
      'sprite.quadrants-texture-a',
      'sprite.tint-multiplication',
      'sprite.texture-switch-b',
      'camera.orientation-probe',
      'input.key-down-edge',
      'input.key-held-after-step',
      'camera.keyboard-position',
      'camera.pixel-shift',
      'input.key-up-edge',
      'input.key-up-cleared',
      'input.pointer.down-edge',
      'input.pointer.coordinate-scale',
      'input.pointer.down-after-step',
      'sprite.pointer-tint-down',
      'input.pointer.move',
      'input.pointer.up-edge',
      'input.pointer.up-after-step',
      'sprite.pointer-tint-up',
      'render.gl-errors',
      'screenshot.png-header',
      'screenshot.decode-matches-readpixels',
      'resources.cleanup',
    ];
    for (const name of names) {
      expect(mainTs).toContain(`'${name}'`);
    }
    // Vacuous-pass guards: pixel shift / pointer tint checks require real pixels to exist.
    expect(mainTs).toContain('nonBackgroundPixelsBefore');
    expect(mainTs).toContain('pointerDownChangedPixels');
    // Root-cause diagnostics are recorded in pixelResults.
    expect(mainTs).toContain("'diagnostic.initial-scan'");
    expect(mainTs).toContain("'diagnostic.webgl-buffer-single-target'");
    expect(mainTs).toContain("'diagnostic.camera-orientation-probe'");
    expect(mainTs).toContain('probeWebGLBufferTargetRule');
  });

  test('demo does not depend on a prebuilt dist/shaders directory', () => {
    expect(mainTs).not.toMatch(/dist\/shaders|from\s+['"][^'"]*dist/);
    const runTs = readSpike('run.ts');
    expect(runTs).not.toMatch(/['"`][^'"`]*dist\/shaders/);
    expect(runTs).toContain('buildEngineShaders');
    expect(runTs).toMatch(/buildEngineShaders\(\{\s*outputDir: dir/);
  });
});

describe('web-2d-demo driver static contract', () => {
  const runTs = readSpike('run.ts');

  test('parseDriverOptions handles supported flags and defaults', () => {
    expect(parseDriverOptions([])).toEqual({
      json: false,
      out: null,
      headless: true,
      keepTemp: false,
      help: false,
    });
    expect(parseDriverOptions(['--json'])).toEqual({
      json: true,
      out: null,
      headless: true,
      keepTemp: false,
      help: false,
    });
    expect(parseDriverOptions(['--json', '--out', '/tmp/report.json', '--keep-temp'])).toEqual({
      json: true,
      out: '/tmp/report.json',
      headless: true,
      keepTemp: true,
      help: false,
    });
    expect(parseDriverOptions(['--out=/tmp/a.json', '--headless=false'])).toEqual({
      json: false,
      out: '/tmp/a.json',
      headless: false,
      keepTemp: false,
      help: false,
    });
    expect(parseDriverOptions(['--headless=true', '--help'])).toEqual({
      json: false,
      out: null,
      headless: true,
      keepTemp: false,
      help: true,
    });
    expect(() => parseDriverOptions(['--out'])).toThrow(/--out requires a file path/);
    expect(() => parseDriverOptions(['--out', '--json'])).toThrow(/--out requires a file path/);
    expect(() => parseDriverOptions(['--out='])).toThrow(/--out requires a file path/);
    expect(() => parseDriverOptions(['--headless=maybe'])).toThrow(/Invalid --headless value/);
    expect(() => parseDriverOptions(['--bogus'])).toThrow(/Unknown argument: --bogus/);
  });

  test('driver uses zero-dependency CDP, temp shader build, bundle define and honest fallback', () => {
    const required: readonly string[] = [
      'buildEngineShaders',
      'Bun.build',
      "target: 'browser'",
      "format: 'iife'",
      'define: { __VENTO_SPRITE_SHADER__: defineValue }',
      'Bun.serve',
      '127.0.0.1',
      "hostname: '127.0.0.1'",
      '--headless=new',
      '--remote-debugging-port=0',
      '--user-data-dir=',
      '--window-size=1000,700',
      'Input.dispatchKeyEvent',
      'Input.dispatchMouseEvent',
      'cdp-input',
      'dom-event-fallback',
      "mixed(cdp-input+dom-event-fallback)",
      'validateWebDemoResult',
      "spike: SPIKE_NAME",
      "evidenceLevel: EVIDENCE_LEVEL",
      'headless-browser-webgl2-demo',
      "'web-2d-demo'",
      'browser:',
      'version: browserVersion',
      'shaderArtifacts',
      'bundleBytes',
      'pageUrl',
      'inputDelivery',
      'tempDir',
      'diagnostics',
      '--keep-temp',
      '--out',
      '--json',
      '--help',
      'CHROME_PATH',
      'CHROME_FLAGS',
      'Runtime.exceptionThrown',
      'Runtime.consoleAPICalled',
      'if (import.meta.main)',
    ];
    for (const token of required) {
      expect(runTs).toContain(token);
    }
    // No npm CDP libraries.
    for (const forbidden of ['playwright', 'puppeteer', 'chrome-remote-interface', 'selenium']) {
      expect(extractImportSpecifiers(runTs).some((spec) => spec.includes(forbidden))).toBe(false);
    }
  });

  test('driver temp dir cleanup is guarded, signals are handled, and stdout is JSON-only in --json', () => {
    const required: readonly string[] = [
      "mkdtempSync(join(tmpdir(), RUN_DIR_PREFIX))",
      "const RUN_DIR_PREFIX = 'vento-web-2d-demo-';",
      'function cleanupRunDir(runDir: string): void {',
      'if (dirname(absolute) !== root || !name.startsWith(RUN_DIR_PREFIX)) {',
      'Skip temp dir cleanup:',
      "rmSync(absolute, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })",
      "process.on('SIGINT', onSigint)",
      "process.on('SIGTERM', onSigterm)",
      'const exitCode = signal === \'SIGINT\' ? 130 : 143;',
      'void run.cleanup().then(',
      'proc.kill(\'SIGTERM\')',
      'proc.kill(\'SIGKILL\')',
      'JSON.stringify(report, null, 2)',
      'options.json ? (line: string) => console.error(line) : (line: string) => console.log(line)',
      'if (options.out !== null)',
      'writeReportFile(options.out, report)',
      'if (options.help) {',
      'printHelp();',
    ];
    for (const token of required) {
      expect(runTs).toContain(token);
    }
    // In --json mode the human summary goes to stderr and only one JSON document goes to stdout.
    expect(runTs).toContain('emitJsonReport(report)');
    expect(runTs).toMatch(/if \(options\.json\) \{\s*emitJsonReport\(report\);\s*\}/);
  });
});

describe('web-2d-demo README evidence claims', () => {
  const readme = readSpike('README.md');
  const exampleReadme = readExample('README.md');

  test('documents usage, prerequisites, JSON fields, scenarios and cleanup', () => {
    const required: readonly string[] = [
      '--json',
      '--out',
      '--headless=true|false',
      '--keep-temp',
      '--help',
      'CHROME_PATH',
      'CHROME_FLAGS',
      'cargo',
      'naga',
      'Bun',
      'browser',
      'args',
      'pageUrl',
      'headless',
      'shaderArtifacts',
      'bundleBytes',
      'inputDelivery',
      'tempDir',
      'page',
      'diagnostics',
      'evidenceLevel',
      'exitCode',
      'spike',
      'validateWebDemoReport',
      'validateWebDemoResult',
      '130',
      '143',
      'sprite.batch-runs',
      'sprite.quadrants-texture-a',
      'sprite.tint-multiplication',
      'sprite.texture-switch-b',
      'camera.keyboard-position',
      'camera.pixel-shift',
      'input.key-down-edge',
      'input.key-up-edge',
      'input.pointer.down-edge',
      'input.pointer.coordinate-scale',
      'sprite.pointer-tint-down',
      'screenshot.png-header',
      'screenshot.decode-matches-readpixels',
      'resources.cleanup',
      'render.gl-errors',
      'camera.orientation-probe',
    ];
    for (const token of required) {
      expect(readme).toContain(token);
    }
  });

  test('records the 2026-12-16 actual run honestly (level 2, two bugs found & fixed, re-run exit code 0)', () => {
    const required: readonly string[] = [
      '2026-12-16',
      'Google Chrome 159.0.8154.59',
      'ANGLE (Apple, ANGLE Metal Renderer: Apple M3, Unspecified Version)',
      'WebGL 2.0 (OpenGL ES 3.0 Chromium)',
      '19/27',
      '27 / 27 PASS',
      '27/27',
      '退出码 0',
      '退出码 1',
      '230663',
      '351107',
      '1096',
      '630',
      '850',
      'cdp-input',
      '0x502',
      'INVALID_OPERATION',
      'drawIndexed',
      'ARRAY_BUFFER',
      'ELEMENT_ARRAY_BUFFER',
      '1282',
      'firstBindError',
      'secondBindError',
      'minY:92',
      'maxY:155',
      'minY:24',
      'maxY:87',
      '16384',
      'glRenderer',
      'headless',
      'webglcontextlost',
      'tests/webgl2-buffer-targets.test.ts',
    ];
    for (const token of required) {
      expect(readme).toContain(token);
    }
    expect(readme).toContain('WebGL2GraphicsDevice');
    expect(readme).toContain('OrthographicCamera2D');
    expect(readme).toContain('getViewProjectionMatrix()');
    expect(readme).toContain('gl_Position.yz');
  });

  test('states evidence level 2 and does not claim real-device / H5 validation', () => {
    const required: readonly string[] = [
      '证据等级 2',
      'level 2',
      '不等于',
      '真机',
      '模拟器',
      'Android WebView',
      'iOS Safari',
      '微信小游戏',
      '抖音小游戏',
      '未覆盖',
      '真实移动设备',
      '触摸',
      'DPR',
      '安全区',
      '性能',
      'WebGPU',
      '上下文丢失',
      '上下文恢复',
    ];
    for (const token of required) {
      expect(readme).toContain(token);
    }
    expect(exampleReadme).toContain('不等于真机');
    expect(exampleReadme).toContain('驱动');
    expect(exampleReadme).toContain('tools/spikes/web-2d-demo/run.ts');
  });
});

describe('validateWebDemoResult fixtures', () => {
  test('accepts a structurally valid page result', () => {
    expectValid(validateWebDemoResult(validPageFixture()));
  });

  test('rejects non-objects and missing / invalid core fields', () => {
    expectInvalid(validateWebDemoResult(null), /must be an object/);
    expectInvalid(validateWebDemoResult([]), /must be an object/);
    expectInvalid(validateWebDemoResult('x'), /must be an object/);
    expectInvalid(validateWebDemoResult(validPageFixture({ ok: 'yes' as unknown as boolean })), /page\.ok must be boolean/);
    expectInvalid(
      validateWebDemoResult(validPageFixture({ glRenderer: 42 as unknown as string | null })),
      /page\.glRenderer must be string or null/,
    );
    expectInvalid(
      validateWebDemoResult(validPageFixture({ glVersion: undefined as unknown as string | null })),
      /page\.glVersion must be string or null/,
    );
    expectInvalid(
      validateWebDemoResult(validPageFixture({ error: 123 as unknown as string })),
      /page\.error must be a string when present/,
    );
    expectInvalid(
      validateWebDemoResult(validPageFixture({ pixelResults: [] as unknown as Record<string, unknown> })),
      /page\.pixelResults must be an object/,
    );
  });

  test('rejects malformed checks and ok=true with failing checks', () => {
    expectInvalid(validateWebDemoResult(validPageFixture({ checks: [] })), /checks must not be empty/);
    expectInvalid(
      validateWebDemoResult(validPageFixture({ checks: undefined as unknown as CheckFixture[] })),
      /checks must be an array/,
    );
    expectInvalid(
      validateWebDemoResult(
        validPageFixture({
          checks: [
            { name: 'a', pass: true, expected: 1, actual: 1 },
            { name: 'a', pass: true, expected: 1, actual: 1 },
          ],
        }),
      ),
      /duplicates "a"/,
    );
    expectInvalid(
      validateWebDemoResult(
        validPageFixture({ checks: [{ name: '', pass: true, expected: 1, actual: 1 }] }),
      ),
      /name must be a non-empty string/,
    );
    expectInvalid(
      validateWebDemoResult(
        validPageFixture({ checks: [{ name: 'a', pass: 'true' as unknown as boolean, expected: 1, actual: 1 }] }),
      ),
      /pass must be boolean/,
    );
    expectInvalid(
      validateWebDemoResult(
        validPageFixture({
          checks: [{ name: 'a', pass: true, actual: 1 } as unknown as CheckFixture],
        }),
      ),
      /expected is required/,
    );
    expectInvalid(
      validateWebDemoResult(
        validPageFixture({
          checks: [{ name: 'a', pass: true, expected: 1 } as unknown as CheckFixture],
        }),
      ),
      /actual is required/,
    );
    expectInvalid(
      validateWebDemoResult(
        validPageFixture({
          checks: [{ name: 'a', pass: true, expected: 1, actual: 1, detail: 5 as unknown as string }],
        }),
      ),
      /detail must be a string/,
    );
    expectInvalid(
      validateWebDemoResult(
        validPageFixture({
          ok: true,
          checks: [{ name: 'a', pass: false, expected: 1, actual: 2 }],
        }),
      ),
      /ok is true but checks are missing\/failing/,
    );
  });

  test('validates screenshot / browserPlatform / engine / input shapes', () => {
    expectValid(
      validateWebDemoResult(
        validPageFixture({
          screenshot: {
            bytes: 230663,
            width: 320,
            height: 180,
            pngSignatureOk: true,
            decodedPixelsMatch: true,
            decodedMismatchPixels: 0,
          },
        }),
      ),
    );
    expectInvalid(
      validateWebDemoResult(validPageFixture({ screenshot: [] as unknown as Record<string, unknown> })),
      /screenshot must be an object/,
    );
    expectInvalid(
      validateWebDemoResult(
        validPageFixture({ screenshot: { bytes: 0, width: 320, height: 180, pngSignatureOk: true } }),
      ),
      /screenshot\.bytes must be a positive integer/,
    );
    expectInvalid(
      validateWebDemoResult(
        validPageFixture({ screenshot: { bytes: 1, width: -1, height: 180, pngSignatureOk: true } }),
      ),
      /screenshot\.width must be a positive integer or null/,
    );
    expectInvalid(
      validateWebDemoResult(
        validPageFixture({ screenshot: { bytes: 1, width: 1, height: 1, pngSignatureOk: 'yes' } }),
      ),
      /screenshot\.pngSignatureOk must be boolean/,
    );
    expectInvalid(
      validateWebDemoResult(
        validPageFixture({
          screenshot: { bytes: 1, width: 1, height: 1, pngSignatureOk: true, decodedPixelsMatch: 'no' },
        }),
      ),
      /decodedPixelsMatch must be boolean or null/,
    );
    expectInvalid(
      validateWebDemoResult(
        validPageFixture({
          screenshot: { bytes: 1, width: 1, height: 1, pngSignatureOk: true, decodedMismatchPixels: -1 },
        }),
      ),
      /decodedMismatchPixels must be a non-negative integer or null/,
    );
    expectInvalid(
      validateWebDemoResult(validPageFixture({ browserPlatform: 'x' as unknown as Record<string, unknown> })),
      /browserPlatform must be an object/,
    );
    expectInvalid(
      validateWebDemoResult(
        validPageFixture({ browserPlatform: { type: 'browser', canvasCached: 'yes', contextKind: 'webgl2' } }),
      ),
      /canvasCached must be boolean/,
    );
    expectInvalid(
      validateWebDemoResult(
        validPageFixture({ browserPlatform: { type: 'browser', canvasCached: true, contextKind: 1 } }),
      ),
      /contextKind must be string/,
    );
    expectInvalid(
      validateWebDemoResult(validPageFixture({ engine: null as unknown as Record<string, unknown> })),
      /engine must be an object/,
    );
    expectInvalid(
      validateWebDemoResult(
        validPageFixture({
          engine: { state: 'paused', loopFrames: 2, engineTicks: 2, framesRendered: 2, passExecutions: -1 },
        }),
      ),
      /engine\.passExecutions must be a non-negative integer/,
    );
    expectInvalid(
      validateWebDemoResult(validPageFixture({ input: [] as unknown as Record<string, unknown> })),
      /input must be an object/,
    );
    expectInvalid(
      validateWebDemoResult(validPageFixture({ input: { delivery: 1, final: {} } })),
      /input\.delivery must be string/,
    );
    expectInvalid(
      validateWebDemoResult(validPageFixture({ input: { delivery: 'cdp-input', final: null } })),
      /input\.final must be an object/,
    );
  });
});

describe('validateWebDemoReport fixtures', () => {
  test('accepts a valid report and checks exitCode agreement', () => {
    expectValid(validateWebDemoReport(validReportFixture()));
    expectValid(validateWebDemoReport(validReportFixture(), 0));

    const keepTemp = validReportFixture({ tempDir: '/tmp/vento-web-2d-demo-x' });
    expectValid(validateWebDemoReport(keepTemp));

    const failure = validReportFixture({
      ok: false,
      exitCode: 1,
      error: 'page checks failed: render.gl-errors',
      page: validPageFixture({
        ok: false,
        checks: [{ name: 'render.gl-errors', pass: false, expected: { total: 0 }, actual: { total: 14 } }],
      }),
    });
    expectValid(validateWebDemoReport(failure));
    expectValid(validateWebDemoReport(failure, 1));
  });

  test('rejects wrong identity / evidence level / exit agreement', () => {
    expectInvalid(validateWebDemoReport(null), /must be an object/);
    expectInvalid(
      validateWebDemoReport(validReportFixture({ spike: 'other' })),
      /report\.spike must be "web-2d-demo"/,
    );
    expectInvalid(
      validateWebDemoReport(validReportFixture({ evidenceLevel: 'real-device' })),
      /report\.evidenceLevel must be "headless-browser-webgl2-demo"/,
    );
    expectInvalid(validateWebDemoReport(validReportFixture({ ok: 'true' as unknown as boolean })), /report\.ok must be boolean/);
    expectInvalid(
      validateWebDemoReport(validReportFixture({ exitCode: '0' as unknown as number })),
      /report\.exitCode must be an integer/,
    );
    expectInvalid(
      validateWebDemoReport(validReportFixture({ ok: true, exitCode: 1 })),
      /report\.ok must agree with report\.exitCode === 0/,
    );
    expectInvalid(validateWebDemoReport(validReportFixture(), 1), /does not match process exit/);
    expectInvalid(
      validateWebDemoReport(
        validReportFixture({
          ok: false,
          exitCode: 1,
          error: undefined,
          page: validPageFixture({ ok: false }),
        }),
      ),
      /failure report must include a string error/,
    );
  });

  test('validates browser, shaderArtifacts, bundle, pageUrl, tempDir, diagnostics fields', () => {
    expectInvalid(
      validateWebDemoReport(validReportFixture({ headless: 'yes' as unknown as boolean })),
      /report\.headless must be boolean/,
    );
    expectInvalid(validateWebDemoReport(validReportFixture({ browser: [] as unknown as { path: string; version: string } })), /report\.browser must be an object/);
    expectInvalid(
      validateWebDemoReport(validReportFixture({ browser: { path: '', version: 'x' } })),
      /report\.browser\.path must be a non-empty string/,
    );
    expectInvalid(
      validateWebDemoReport(validReportFixture({ browser: { path: '/x', version: '  ' } })),
      /report\.browser\.version must be a non-empty string/,
    );
    expectInvalid(
      validateWebDemoReport(validReportFixture({ shaderArtifacts: { dir: '/tmp/x' } as unknown as ReportFixture['shaderArtifacts'] })),
      /report\.shaderArtifacts\.allPresent must be boolean/,
    );
    expectInvalid(
      validateWebDemoReport(validReportFixture({ bundleBytes: 0 })),
      /report\.bundleBytes must be a positive integer or null/,
    );
    expectValid(validateWebDemoReport(validReportFixture({ bundleBytes: null as unknown as number })));
    expectInvalid(
      validateWebDemoReport(validReportFixture({ pageUrl: 1 as unknown as string })),
      /report\.pageUrl must be a string/,
    );
    expectInvalid(
      validateWebDemoReport(validReportFixture({ tempDir: 1 as unknown as string })),
      /report\.tempDir must be a string/,
    );
    expectInvalid(
      validateWebDemoReport(validReportFixture({ diagnostics: [] as unknown as ReportFixture['diagnostics'] })),
      /report\.diagnostics must be an object/,
    );
  });

  test('rejects missing / invalid embedded page and ok=true inconsistencies', () => {
    expectInvalid(
      validateWebDemoReport(validReportFixture({ page: undefined })),
      /report\.ok is true but report\.page is missing/,
    );
    const badPage = validPageFixture({
      ok: true,
      checks: [{ name: 'a', pass: false, expected: 1, actual: 2 }],
    });
    expectInvalid(
      validateWebDemoReport(validReportFixture({ page: badPage })),
      /ok is true but checks are missing\/failing/,
    );
    const pageMarkedNotOk = validPageFixture({ ok: false });
    expectInvalid(
      validateWebDemoReport(validReportFixture({ page: pageMarkedNotOk })),
      /report\.ok is true but report\.page\.ok is not true/,
    );
    expectInvalid(
      validateWebDemoReport(validReportFixture({ page: null as unknown as PageFixture })),
      /page must be an object/,
    );
  });
});
