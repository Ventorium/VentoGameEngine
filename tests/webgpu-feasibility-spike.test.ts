/**
 * Static contract tests for the WebGPU feasibility real-browser spike.
 *
 * These tests NEVER launch Chrome: they inspect source files / README claims, import
 * the pure driver option parser and JSON validators, and run positive / negative
 * fixtures. Real browser execution is documented in
 * tools/spikes/webgpu-feasibility/README.md (2026-12-16 run, exit code 0).
 */

import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  validateWebGPUFeasibilityReport,
  validateWebGPUFeasibilityResult,
  type ValidationResult,
} from '../tools/spikes/webgpu-feasibility/check-json';
import { parseDriverOptions } from '../tools/spikes/webgpu-feasibility/run';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(TEST_DIR, '..');
const SPIKE_DIR = join(REPO_ROOT, 'tools', 'spikes', 'webgpu-feasibility');

const SPIKE_FILES = ['run.ts', 'page.ts', 'check-json.ts', 'types.ts', 'README.md'] as const;
type SpikeFile = (typeof SPIKE_FILES)[number];

const FORBIDDEN_GLSL_TOKENS: readonly { readonly label: string; readonly pattern: RegExp }[] = [
  { label: '#version', pattern: /#version/ },
  { label: 'layout(...)', pattern: /\blayout\s*\(/ },
  { label: 'gl_Position', pattern: /\bgl_Position\b/ },
  { label: 'precision highp/mediump/lowp', pattern: /\bprecision\s+(?:highp|mediump|lowp)\b/ },
  { label: 'sampler2D uniform', pattern: /\buniform\s+(?:highp\s+)?sampler2D\b/ },
  { label: 'GLSL main()', pattern: /\bvoid\s+main\s*\(\s*\)/ },
];

const FORBIDDEN_TRANSPILE_PATTERNS: readonly { readonly label: string; readonly pattern: RegExp }[] = [
  { label: 'naga runtime', pattern: /\bnaga\b/i },
  { label: 'WGSL-to-GLSL call', pattern: /wgsl\s*(?:->|→|to)\s*glsl/i },
  { label: 'glsl transpiler helper', pattern: /transpile\w*glsl/i },
];

function readSpike(name: SpikeFile): string {
  return readFileSync(join(SPIKE_DIR, name), 'utf8');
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
  category: 'required' | 'observation';
  pass: boolean;
  expected: unknown;
  actual: unknown;
  detail?: string;
}

interface PageFixture {
  ok: boolean;
  checks: CheckFixture[];
  facts: Record<string, unknown>;
  canvasFormat: Record<string, unknown>;
  offscreenReadback: Record<string, unknown>;
  uploads: Record<string, unknown>;
  spriteWgsl: Record<string, unknown>;
  pixels: Record<string, unknown>;
  diagnostics: Record<string, unknown>;
  error?: string;
}

function validPageFixture(overrides: Partial<PageFixture> = {}): PageFixture {
  return {
    ok: true,
    checks: [
      {
        name: 'env.navigator-gpu',
        category: 'required',
        pass: true,
        expected: true,
        actual: true,
      },
      {
        name: 'sprite-wgsl.bindgroup-nearest-filtering',
        category: 'observation',
        pass: true,
        expected: 'record whether nearest sampler is accepted by filtering layout',
        actual: { created: true, validationError: null, threw: null },
      },
    ],
    facts: { preferredCanvasFormat: 'bgra8unorm' },
    canvasFormat: { canvasWidth: 64, canvasHeight: 32 },
    offscreenReadback: { rgba8Clear: { topLeft: [64, 128, 191, 255] } },
    uploads: { writeBufferAligned: { offset: 0, byteLength: 16 } },
    spriteWgsl: { shaderModule: { created: true, errorCount: 0 } },
    pixels: { 'sprite-wgsl.gl-uv-convention': { center: [96, 80, 120, 255] } },
    diagnostics: { uncapturedErrors: [], deviceLost: null, cleanup: { destroyedCount: 17, errors: [] } },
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
  chromeFlags?: string[];
  headless?: boolean;
  pageUrl?: string;
  shaderAssets?: {
    dir: string;
    files: { name: string; bytes: number }[];
    allWgsl: boolean;
    spriteWgslBytes: number;
  };
  bundleBytes?: number;
  durationMs?: number;
  tempDir?: string;
  page?: PageFixture;
  diagnostics?: { consoleLines: string[]; exceptions: string[] };
}

function validReportFixture(overrides: Partial<ReportFixture> = {}): ReportFixture {
  return {
    spike: 'webgpu-feasibility',
    evidenceLevel: 'headless-browser-webgpu',
    ok: true,
    exitCode: 0,
    browser: {
      path: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      version: 'Google Chrome 159.0.8154.59',
    },
    chromeFlags: [
      '--headless=new',
      '--enable-unsafe-webgpu',
      '--remote-debugging-port=0',
      '--user-data-dir=/tmp/vento-webgpu-feasibility-x/profile',
      '--window-size=640,480',
    ],
    headless: true,
    pageUrl: 'http://127.0.0.1:50000/',
    shaderAssets: {
      dir: '/repo/assets/shaders',
      files: [
        { name: 'mipmap-blit.wgsl', bytes: 4186 },
        { name: 'sprite-batch.wgsl', bytes: 1319 },
      ],
      allWgsl: true,
      spriteWgslBytes: 1319,
    },
    bundleBytes: 90340,
    durationMs: 988,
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

describe('webgpu-feasibility files and dependencies', () => {
  test('all spike files exist and assets/shaders contains only WGSL', () => {
    for (const name of SPIKE_FILES) {
      expect(existsSync(join(SPIKE_DIR, name))).toBe(true);
    }
    expect(existsSync(join(SPIKE_DIR, 'package.json'))).toBe(false);
    expect(existsSync(join(SPIKE_DIR, 'node_modules'))).toBe(false);
    const shaderDir = join(REPO_ROOT, 'assets', 'shaders');
    const shaderFiles = readdirSync(shaderDir).sort();
    expect(shaderFiles.length).toBeGreaterThan(0);
    expect(shaderFiles.every((name) => name.endsWith('.wgsl'))).toBe(true);
    expect(shaderFiles).toContain('sprite-batch.wgsl');
    expect(shaderFiles).toContain('mipmap-blit.wgsl');
  });

  test('spike files add no third-party dependencies (import whitelist)', () => {
    const allowedByFile: Readonly<Record<string, readonly string[]>> = {
      'run.ts': ['node:', './check-json', './types'],
      'check-json.ts': ['node:'],
      'page.ts': ['./types'],
      'types.ts': [],
    };
    for (const [name, allowed] of Object.entries(allowedByFile)) {
      const source = readSpike(name as SpikeFile);
      const specifiers = extractImportSpecifiers(source);
      for (const specifier of specifiers) {
        const ok = allowed.some((prefix) =>
          prefix.endsWith(':') ? specifier.startsWith(prefix) : specifier === prefix,
        );
        expect({ file: name, specifier, allowed: ok }).toEqual({ file: name, specifier, allowed: true });
      }
      for (const forbidden of ['playwright', 'puppeteer', 'chrome-remote-interface', 'selenium']) {
        expect(specifiers.some((spec) => spec.includes(forbidden))).toBe(false);
      }
    }
    // Page uses only raw WebGPU APIs: never imports the engine graphics package.
    expect(readSpike('page.ts')).not.toMatch(/from\s+['"][^'"]*packages\//);
  });
});

describe('webgpu-feasibility no hand-written GLSL or runtime transpilation', () => {
  test('page / driver / validator / types contain no GLSL literals', () => {
    for (const name of ['page.ts', 'run.ts', 'check-json.ts', 'types.ts'] as const) {
      const source = readSpike(name);
      for (const token of FORBIDDEN_GLSL_TOKENS) {
        expect({ file: name, token: token.label, matched: token.pattern.test(source) }).toEqual({
          file: name,
          token: token.label,
          matched: false,
        });
      }
    }
  });

  test('page uses only the build-time injected WGSL source (no runtime transpilation)', () => {
    const page = readSpike('page.ts');
    expect(page).toContain('declare const __VENTO_SPRITE_WGSL__: string;');
    expect(page).toContain('const wgsl = __VENTO_SPRITE_WGSL__;');
    expect(page).toContain('code: wgsl');
    expect(page).toContain('assets/shaders/sprite-batch.wgsl');
    for (const forbidden of FORBIDDEN_TRANSPILE_PATTERNS) {
      expect({ token: forbidden.label, matched: forbidden.pattern.test(page) }).toEqual({
        token: forbidden.label,
        matched: false,
      });
    }
    const run = readSpike('run.ts');
    expect(run).toContain("const SPRITE_WGSL_FILE = 'sprite-batch.wgsl';");
    expect(run).toContain("join(REPO_ROOT, 'assets', 'shaders')");
    expect(run).toContain('__VENTO_SPRITE_WGSL__: defineValue');
    expect(run).not.toMatch(/dist\/shaders/);
  });
});

describe('webgpu-feasibility page probes', () => {
  const page = readSpike('page.ts');

  test('probes real navigator.gpu environment and platform facts', () => {
    const required: readonly string[] = [
      '__VENTO_WEBGPU_FEASIBILITY_RESULT__',
      'navigator.gpu',
      'requestAdapter',
      'requestDevice',
      'getPreferredCanvasFormat',
      'adapter.info',
      'requestAdapterInfo',
      'adapterInfo',
      'maxColorAttachments',
      'maxTextureDimension2D',
      'maxTextureArrayLayers',
      'maxBindGroups',
      'maxBindingsPerBindGroup',
      'maxVertexAttributes',
      'maxVertexBuffers',
      'maxVertexBufferArrayStride',
      'maxSampledTexturesPerShaderStage',
      'maxUniformBuffersPerShaderStage',
      'maxUniformBufferBindingSize',
      'minUniformBufferOffsetAlignment',
      'maxBufferSize',
      'pushErrorScope',
      'popErrorScope',
      'createRenderPipelineAsync',
      'uncapturederror',
      'features',
    ];
    for (const token of required) expect(page).toContain(token);
  });

  test('probes canvas rgba8unorm / bgra8unorm configure + clear + readback', () => {
    const required: readonly string[] = [
      "getContext('webgpu')",
      "probeCanvasFormat(activeDevice, doc, 'rgba8unorm'",
      "probeCanvasFormat(activeDevice, doc, 'bgra8unorm'",
      'configure',
      'getCurrentTexture',
      'RENDER_ATTACHMENT',
      'COPY_SRC',
      'canvas.configure-rgba8unorm',
      'canvas.configure-bgra8unorm',
      'canvas.readback-rgba8unorm',
      'canvas.readback-bgra8unorm',
      'canvas.resources-before-configure',
      'classifyChannels',
      'bgra(B,G,R,A bytes)',
      'rgba(R,G,B,A)',
    ];
    for (const token of required) expect(page).toContain(token);
  });

  test('probes offscreen readback, alignment, padding, sub-region and row order', () => {
    const required: readonly string[] = [
      'copyTextureToBuffer',
      'mapAsync',
      'getMappedRange',
      'unmap',
      'bytesPerRow',
      'align256',
      'rowsPerImage',
      'GPU_MAP_MODE_READ = 1',
      'rowPadding',
      'paddingAllZero',
      'origin: { x: region.x, y: region.y, z: 0 }',
      'async-readback.padding-width-${width}',
      'async-readback.subregion-origin',
      'async-readback.row-order-top-left',
      'async-readback.bytes-per-row-not-256',
      'async-readback.map-without-copy',
      'offscreen.readback-rgba8-clear',
      'GPU_BUFFER_USAGE.MAP_READ | GPU_BUFFER_USAGE.COPY_DST',
    ];
    for (const token of required) expect(page).toContain(token);
  });

  test('probes writeTexture / writeBuffer alignment and rgba16float render target', () => {
    const required: readonly string[] = [
      'writeTexture',
      'writeBuffer',
      'bytesPerRow: 16',
      'upload.write-texture-unpadded-row',
      'upload.write-buffer-aligned-4',
      'upload.write-buffer-unaligned-offset',
      'upload.write-buffer-unaligned-length',
      'copyBufferToBuffer',
      "format: 'rgba16float'",
      'offscreen.rgba16float-renderable',
    ];
    for (const token of required) expect(page).toContain(token);
  });

  test('compiles and draws the real sprite-batch WGSL with G4b-1 descriptors', () => {
    const required: readonly string[] = [
      'createShaderModule',
      'getCompilationInfo',
      'vs_main',
      'fs_main',
      'createBindGroupLayout',
      "sampler: { type: 'filtering' }",
      "sampler: { type: 'non-filtering' }",
      'sampleType',
      'viewDimension',
      'createPipelineLayout',
      'createRenderPipelineAsync',
      "entryPoint: 'vs_main'",
      "entryPoint: 'fs_main'",
      'arrayStride: 32',
      "format: 'float32x2'",
      "format: 'float32x4'",
      "format: 'rgba8unorm'",
      "topology: 'triangle-list'",
      "cullMode: 'none'",
      "frontFace: 'ccw'",
      "srcFactor: 'src-alpha'",
      "dstFactor: 'one-minus-src-alpha'",
      "srcFactor: 'one'",
      'multisample: { count: 1 }',
      'createBindGroup',
      'setPipeline',
      'setBindGroup',
      'setVertexBuffer',
      'setIndexBuffer',
      "setIndexBuffer(indexBuffer, 'uint32')",
      'drawIndexed(6, 1, 0, 0, 0)',
      'sprite-wgsl.shader-module',
      'sprite-wgsl.pipeline-linear-filtering',
      'sprite-wgsl.pipeline-nearest-filtering',
      'sprite-wgsl.bindgroup-nearest-filtering',
      'sprite-wgsl.bindgroup-linear-filtering',
      'sprite-wgsl.bindgroup-nearest-non-filtering',
      'sprite-wgsl.draw-gl-uv-convention',
      'sprite-wgsl.draw-webgpu-uv-convention',
      'sprite-wgsl.alpha-blend',
      'sprite-wgsl.nearest-filtering-draw',
      'sprite-wgsl.nearest-non-filtering-draw',
    ];
    for (const token of required) expect(page).toContain(token);
  });

  test('classifies required vs observation checks and gates page.ok on required only', () => {
    const required: readonly string[] = [
      "category: 'required'",
      "category: 'observation'",
      'const requiredChecks = checks.filter((check) => check.category === \'required\');',
      'const requiredFailed = requiredChecks.filter((check) => !check.pass).map((check) => check.name);',
      'const ok = error === undefined && requiredChecks.length > 0 && requiredFailed.length === 0;',
    ];
    for (const token of required) expect(page).toContain(token);
  });
});

describe('webgpu-feasibility driver static contract', () => {
  const run = readSpike('run.ts');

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

  test('driver launches headless Chrome with WebGPU flags, no --disable-gpu, zero-dependency CDP', () => {
    const required: readonly string[] = [
      '--headless=new',
      '--enable-unsafe-webgpu',
      '--remote-debugging-port=0',
      '--user-data-dir=',
      '--window-size=640,480',
      'CHROME_PATH',
      'CHROME_FLAGS',
      'Bun.build',
      "target: 'browser'",
      "format: 'iife'",
      'define: { __VENTO_SPRITE_WGSL__: defineValue }',
      'Bun.serve',
      'hostname: \'127.0.0.1\'',
      'validateWebGPUFeasibilityResult',
      '__VENTO_WEBGPU_FEASIBILITY_RESULT__',
      'spike: SPIKE_NAME',
      'evidenceLevel: EVIDENCE_LEVEL',
      "const SPIKE_NAME = 'webgpu-feasibility' as const;",
      "const EVIDENCE_LEVEL = 'headless-browser-webgpu' as const;",
      'chromeFlags',
      'bundleBytes',
      'durationMs',
      'pageUrl',
      'headless',
      'shaderAssets',
      'tempDir',
      'diagnostics',
      'allWgsl',
      'Runtime.exceptionThrown',
      'Runtime.consoleAPICalled',
      'if (import.meta.main)',
    ];
    for (const token of required) expect(run).toContain(token);
    expect(run).not.toMatch(/['"`]--disable-gpu['"`]/);
    expect(run).toContain('GPU is NOT disabled');
    expect(run).toContain('--enable-unsafe-webgpu');
  });

  test('driver uses guarded temp cleanup, handles signals/timeouts and keeps stdout JSON-only in --json', () => {
    const required: readonly string[] = [
      "const RUN_DIR_PREFIX = 'vento-webgpu-feasibility-';",
      'function cleanupRunDir(runDir: string): void {',
      'if (dirname(absolute) !== root || !name.startsWith(RUN_DIR_PREFIX)) {',
      'Skip temp dir cleanup:',
      'rmSync(absolute, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })',
      'const BROWSER_START_TIMEOUT_MS = 20_000;',
      'const PAGE_TIMEOUT_MS = 60_000;',
      "process.on('SIGINT', onSigint)",
      "process.on('SIGTERM', onSigterm)",
      "const exitCode = signal === 'SIGINT' ? 130 : 143;",
      'void run.cleanup().then(',
      "proc.kill('SIGTERM')",
      "proc.kill('SIGKILL')",
      'JSON.stringify(report, null, 2)',
      'options.json ? (line: string) => console.error(line) : (line: string) => console.log(line)',
      'if (options.out !== null)',
      'writeReportFile(options.out, report)',
      'if (options.help) {',
      'printHelp();',
      'emitJsonReport(report)',
    ];
    for (const token of required) expect(run).toContain(token);
    expect(run).toMatch(/if \(options\.json\) \{\s*emitJsonReport\(report\);\s*\}/);
  });
});

describe('webgpu-feasibility README evidence claims', () => {
  const readme = readSpike('README.md');

  test('documents usage, prerequisites, flags, JSON fields and checks', () => {
    const required: readonly string[] = [
      '--json',
      '--out',
      '--headless=true|false',
      '--keep-temp',
      '--help',
      'CHROME_PATH',
      'CHROME_FLAGS',
      '--enable-unsafe-webgpu',
      '--disable-gpu',
      'Bun',
      'Google Chrome 159.0.8154.59',
      'Apple Metal',
      'browser',
      'chromeFlags',
      'pageUrl',
      'headless',
      'shaderAssets',
      'bundleBytes',
      'durationMs',
      'tempDir',
      'page',
      'diagnostics',
      'evidenceLevel',
      'exitCode',
      'spike',
      'validateWebGPUFeasibilityReport',
      'validateWebGPUFeasibilityResult',
      '130',
      '143',
      '38 / 38',
      '38/38',
      'required 15/15',
      '退出码 0',
      '2026-12-16',
      '90340',
      '1319',
      '4186',
      'sprite-batch.wgsl',
      'mipmap-blit.wgsl',
      'assets/shaders',
    ];
    for (const token of required) expect(readme).toContain(token);
  });

  test('records actual 2026-12-16 findings with concrete measured values', () => {
    const required: readonly string[] = [
      'apple',
      'metal-3',
      'core-features-and-limits',
      'preferredCanvasFormat: "bgra8unorm"',
      'maxColorAttachments: 8',
      'maxTextureDimension2D: 8192',
      'maxBufferSize: 268435456',
      'minUniformBufferOffsetAlignment: 256',
      'rgba8unorm',
      'bgra8unorm',
      '[64,128,191,255]',
      '[191,128,64,255]',
      'RGBA',
      'BGRA',
      'nearest',
      'filtering',
      'non-filtering',
      '[0,128,0,255]',
      '[255,128,255,255]',
      '[0,0,255,255]',
      '[255,0,0,255]',
      '[96,80,120,255]',
      '[96,48,135,255]',
      '[128,128,255,255]',
      'bytesPerRow',
      '256',
      'bytesPerRow (16) is not a multiple of 256.',
      'BufferOffset (2) is not a multiple of 4.',
      'Number of bytes to write must be a multiple of 4',
      'MAP_READ | COPY_DST',
      'writeTexture',
      'writeBuffer',
      'rgba16float',
      'vs_main',
      'fs_main',
      'drawIndexed',
      'createRenderPipelineAsync',
      'getCompilationInfo',
      'v=0',
      'GL UV',
      'WebGPU UV',
      'golden image',
    ];
    for (const token of required) expect(readme).toContain(token);
  });

  test('states evidence level 2 and does not claim WeChat / mobile / real-device or WebGPUDevice integration', () => {
    const required: readonly string[] = [
      '证据等级 2',
      'level 2',
      '不等于',
      '微信小游戏 WebGPU',
      '微信 WebGPU',
      'Android WebView',
      'iOS',
      '真机',
      '模拟器',
      '未覆盖',
      'WebGPUDevice',
      'AGENTS.md',
      'docs/adr/0024',
      'docs/architecture/07-graphics-abstraction.md',
      'docs/vendor/wechat-minigame/',
      'G4b-1',
      'G4b-2b',
    ];
    for (const token of required) expect(readme).toContain(token);
    expect(readme).not.toContain('微信真机通过');
  });
});

describe('validateWebGPUFeasibilityResult fixtures', () => {
  test('accepts a structurally valid page result (including observation pass=false)', () => {
    expectValid(validateWebGPUFeasibilityResult(validPageFixture()));
    const observationFact = validPageFixture({
      checks: [
        { name: 'env.navigator-gpu', category: 'required', pass: true, expected: true, actual: true },
        {
          name: 'canvas.configure-rgba8unorm',
          category: 'observation',
          pass: false,
          expected: 'record',
          actual: { configured: false, validationError: 'boom' },
        },
      ],
    });
    expectValid(validateWebGPUFeasibilityResult(observationFact));
  });

  test('rejects non-objects, missing sections, malformed checks and ok/required inconsistencies', () => {
    expectInvalid(validateWebGPUFeasibilityResult(null), /must be an object/);
    expectInvalid(validateWebGPUFeasibilityResult([]), /must be an object/);
    expectInvalid(validateWebGPUFeasibilityResult(validPageFixture({ ok: 'yes' as unknown as boolean })), /page\.ok must be boolean/);
    expectInvalid(validateWebGPUFeasibilityResult(validPageFixture({ error: 123 as unknown as string })), /page\.error must be a string/);
    expectInvalid(validateWebGPUFeasibilityResult(validPageFixture({ facts: [] as unknown as Record<string, unknown> })), /page\.facts must be an object/);
    expectInvalid(validateWebGPUFeasibilityResult(validPageFixture({ canvasFormat: null as unknown as Record<string, unknown> })), /page\.canvasFormat must be an object/);
    expectInvalid(validateWebGPUFeasibilityResult(validPageFixture({ checks: [] })), /checks must not be empty/);
    expectInvalid(
      validateWebGPUFeasibilityResult(validPageFixture({ checks: undefined as unknown as CheckFixture[] })),
      /checks must be an array/,
    );
    expectInvalid(
      validateWebGPUFeasibilityResult(
        validPageFixture({
          checks: [
            { name: 'a', category: 'required', pass: true, expected: 1, actual: 1 },
            { name: 'a', category: 'required', pass: true, expected: 1, actual: 1 },
          ],
        }),
      ),
      /duplicates "a"/,
    );
    expectInvalid(
      validateWebGPUFeasibilityResult(
        validPageFixture({
          checks: [{ name: 'a', category: 'bogus' as unknown as 'required', pass: true, expected: 1, actual: 1 }],
        }),
      ),
      /category must be "required" or "observation"/,
    );
    expectInvalid(
      validateWebGPUFeasibilityResult(
        validPageFixture({
          checks: [{ name: 'a', category: 'observation', pass: true, expected: 1, actual: 1 }],
        }),
      ),
      /at least one required check/,
    );
    expectInvalid(
      validateWebGPUFeasibilityResult(
        validPageFixture({
          checks: [{ name: 'a', category: 'required', pass: 'true' as unknown as boolean, expected: 1, actual: 1 }],
        }),
      ),
      /pass must be boolean/,
    );
    expectInvalid(
      validateWebGPUFeasibilityResult(
        validPageFixture({
          checks: [{ name: 'a', category: 'required', pass: true, actual: 1 } as unknown as CheckFixture],
        }),
      ),
      /expected is required/,
    );
    expectInvalid(
      validateWebGPUFeasibilityResult(
        validPageFixture({
          checks: [{ name: 'a', category: 'required', pass: true, expected: 1 } as unknown as CheckFixture],
        }),
      ),
      /actual is required/,
    );
    expectInvalid(
      validateWebGPUFeasibilityResult(
        validPageFixture({
          ok: true,
          checks: [{ name: 'a', category: 'required', pass: false, expected: 1, actual: 2 }],
        }),
      ),
      /ok is true but required checks failed: a/,
    );
    expectInvalid(
      validateWebGPUFeasibilityResult(validPageFixture({ ok: true, error: 'fatal' })),
      /ok is true but \.page\.error is present/,
    );
    expectValid(validateWebGPUFeasibilityResult(validPageFixture({
      ok: false,
      error: 'fatal',
      checks: [{ name: 'a', category: 'required', pass: false, expected: 1, actual: 2 }],
    })));
  });
});

describe('validateWebGPUFeasibilityReport fixtures', () => {
  test('accepts valid report and checks exitCode agreement', () => {
    expectValid(validateWebGPUFeasibilityReport(validReportFixture()));
    expectValid(validateWebGPUFeasibilityReport(validReportFixture(), 0));
    expectValid(validateWebGPUFeasibilityReport(validReportFixture({ tempDir: '/tmp/vento-webgpu-feasibility-x' })));
    const failure = validReportFixture({
      ok: false,
      exitCode: 1,
      error: 'required page checks failed: sprite-wgsl.draw-gl-uv-convention',
      page: validPageFixture({
        ok: false,
        checks: [{ name: 'sprite-wgsl.draw-gl-uv-convention', category: 'required', pass: false, expected: [], actual: [] }],
      }),
    });
    expectValid(validateWebGPUFeasibilityReport(failure));
    expectValid(validateWebGPUFeasibilityReport(failure, 1));
    const minimalFailure = {
      spike: 'webgpu-feasibility',
      evidenceLevel: 'headless-browser-webgpu',
      ok: false,
      exitCode: 1,
      error: 'Unknown argument: --bogus',
    };
    expectValid(validateWebGPUFeasibilityReport(minimalFailure, 1));
  });

  test('rejects wrong identity / evidence level / exit agreement / missing error', () => {
    expectInvalid(validateWebGPUFeasibilityReport(null), /must be an object/);
    expectInvalid(validateWebGPUFeasibilityReport(validReportFixture({ spike: 'other' })), /report\.spike must be "webgpu-feasibility"/);
    expectInvalid(
      validateWebGPUFeasibilityReport(validReportFixture({ evidenceLevel: 'real-device' })),
      /report\.evidenceLevel must be "headless-browser-webgpu"/,
    );
    expectInvalid(validateWebGPUFeasibilityReport(validReportFixture({ ok: 'true' as unknown as boolean })), /report\.ok must be boolean/);
    expectInvalid(validateWebGPUFeasibilityReport(validReportFixture({ exitCode: '0' as unknown as number })), /report\.exitCode must be an integer/);
    expectInvalid(validateWebGPUFeasibilityReport(validReportFixture({ ok: true, exitCode: 1 })), /report\.ok must agree with report\.exitCode === 0/);
    expectInvalid(validateWebGPUFeasibilityReport(validReportFixture(), 1), /does not match process exit/);
    expectInvalid(
      validateWebGPUFeasibilityReport(validReportFixture({ ok: false, exitCode: 1, error: undefined, page: validPageFixture({ ok: false }) })),
      /failure report must include a string error/,
    );
  });

  test('validates browser, chromeFlags, shaderAssets, bundleBytes, durationMs, pageUrl, tempDir, diagnostics', () => {
    expectInvalid(validateWebGPUFeasibilityReport(validReportFixture({ headless: 'yes' as unknown as boolean })), /report\.headless must be boolean/);
    expectInvalid(validateWebGPUFeasibilityReport(validReportFixture({ browser: [] as unknown as ReportFixture['browser'] })), /report\.browser must be an object/);
    expectInvalid(validateWebGPUFeasibilityReport(validReportFixture({ browser: { path: '', version: 'x' } })), /report\.browser\.path must be a non-empty string/);
    expectInvalid(validateWebGPUFeasibilityReport(validReportFixture({ browser: { path: '/x', version: '  ' } })), /report\.browser\.version must be a non-empty string/);
    expectInvalid(validateWebGPUFeasibilityReport(validReportFixture({ chromeFlags: [] })), /report\.chromeFlags must be an array of non-empty strings/);
    expectInvalid(validateWebGPUFeasibilityReport(validReportFixture({ chromeFlags: [''] })), /report\.chromeFlags must be an array of non-empty strings/);
    expectInvalid(validateWebGPUFeasibilityReport(validReportFixture({ pageUrl: 1 as unknown as string })), /report\.pageUrl must be a string/);
    expectInvalid(validateWebGPUFeasibilityReport(validReportFixture({ tempDir: 1 as unknown as string })), /report\.tempDir must be a string/);
    expectInvalid(validateWebGPUFeasibilityReport(validReportFixture({ bundleBytes: 0 })), /report\.bundleBytes must be a positive integer/);
    expectInvalid(validateWebGPUFeasibilityReport(validReportFixture({ durationMs: -1 })), /report\.durationMs must be a non-negative number/);
    expectInvalid(validateWebGPUFeasibilityReport(validReportFixture({ durationMs: 'fast' as unknown as number })), /report\.durationMs must be a non-negative number/);
    expectInvalid(
      validateWebGPUFeasibilityReport(validReportFixture({ shaderAssets: { dir: '/x' } as unknown as ReportFixture['shaderAssets'] })),
      /report\.shaderAssets\.allWgsl must be boolean/,
    );
    expectInvalid(
      validateWebGPUFeasibilityReport(
        validReportFixture({
          shaderAssets: { dir: '/x', files: [], allWgsl: true, spriteWgslBytes: 0 },
        }),
      ),
      /report\.shaderAssets\.spriteWgslBytes must be a positive integer/,
    );
    expectInvalid(validateWebGPUFeasibilityReport(validReportFixture({ diagnostics: [] as unknown as ReportFixture['diagnostics'] })), /report\.diagnostics must be an object/);
    expectInvalid(
      validateWebGPUFeasibilityReport(validReportFixture({ diagnostics: { consoleLines: 'x' as unknown as string[], exceptions: [] } })),
      /report\.diagnostics\.consoleLines must be an array/,
    );
  });

  test('rejects missing / invalid embedded page and ok=true required report fields', () => {
    expectInvalid(validateWebGPUFeasibilityReport(validReportFixture({ page: undefined })), /report\.ok is true but report\.page is missing/);
    expectInvalid(validateWebGPUFeasibilityReport(validReportFixture({ browser: undefined })), /report\.ok is true but report\.browser is missing/);
    expectInvalid(validateWebGPUFeasibilityReport(validReportFixture({ chromeFlags: undefined })), /report\.ok is true but report\.chromeFlags is missing/);
    expectInvalid(validateWebGPUFeasibilityReport(validReportFixture({ pageUrl: undefined })), /report\.ok is true but report\.pageUrl is missing/);
    expectInvalid(validateWebGPUFeasibilityReport(validReportFixture({ bundleBytes: undefined })), /report\.ok is true but report\.bundleBytes is missing/);
    expectInvalid(validateWebGPUFeasibilityReport(validReportFixture({ durationMs: undefined })), /report\.ok is true but report\.durationMs is missing/);
    const pageMarkedNotOk = validPageFixture({ ok: false });
    expectInvalid(validateWebGPUFeasibilityReport(validReportFixture({ page: pageMarkedNotOk })), /report\.ok is true but report\.page\.ok is not true/);
    expectInvalid(validateWebGPUFeasibilityReport(validReportFixture({ page: null as unknown as PageFixture })), /page must be an object/);
    const badPage = validPageFixture({
      checks: [{ name: 'env.navigator-gpu', category: 'required', pass: false, expected: true, actual: false }],
    });
    expectInvalid(validateWebGPUFeasibilityReport(validReportFixture({ page: badPage })), /ok is true but required checks failed/);
  });
});
