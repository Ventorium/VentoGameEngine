/**
 * Static contract tests for the WebGL2 real-browser pixel verification spike (G3 helper).
 *
 * These tests NEVER launch Chrome: they only inspect source files, parse/validate
 * exports and README claims, so CI does not depend on a browser. Real pixel execution
 * is documented in tools/spikes/webgl2-pixels/README.md.
 */

import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { validatePixelReport, validatePixelResult } from '../tools/spikes/webgl2-pixels/check-json';
import { parseDriverOptions } from '../tools/spikes/webgl2-pixels/run';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(TEST_DIR, '..');
const SPIKE_DIR = join(REPO_ROOT, 'tools', 'spikes', 'webgl2-pixels');

const SPIKE_TS_FILES = ['run.ts', 'page.ts', 'check-json.ts'] as const;
const FORBIDDEN_GLSL_TOKENS: readonly { readonly label: string; readonly pattern: RegExp }[] = [
  { label: '#version', pattern: /#version/ },
  { label: 'layout(...)', pattern: /\blayout\s*\(/ },
  { label: 'gl_Position', pattern: /\bgl_Position\b/ },
  { label: 'precision highp/mediump/lowp', pattern: /\bprecision\s+(?:highp|mediump|lowp)\b/ },
  { label: 'sampler2D uniform', pattern: /\buniform\s+(?:highp\s+)?sampler2D\b/ },
];

function readSpike(name: string): string {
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

function isRelative(specifier: string): boolean {
  return specifier.startsWith('./') || specifier.startsWith('../');
}

function isNodeBuiltin(specifier: string): boolean {
  return specifier.startsWith('node:');
}

interface PageFixture {
  ok: boolean;
  checks: { name: string; pass: boolean; expected: unknown; actual: unknown; detail?: string }[];
  glRenderer: string | null;
  glVersion: string | null;
  sampleCount?: number;
  error?: string;
  pixelResults?: Record<string, unknown>;
}

function validPageFixture(overrides: Partial<PageFixture> = {}): PageFixture {
  return {
    ok: true,
    checks: [
      {
        name: 'screen.clear',
        pass: true,
        expected: { topLeft: [64, 128, 191, 255] },
        actual: { topLeft: [64, 128, 191, 255] },
        detail: 'screen target 64x64',
      },
      {
        name: 'fbo.texture.ubo',
        pass: true,
        expected: { topLeft: [0, 0, 255, 255] },
        actual: { topLeft: [0, 0, 255, 255] },
      },
    ],
    glRenderer: 'ANGLE (Apple, ANGLE Metal Renderer: Apple M3, Unspecified Version)',
    glVersion: 'WebGL 2.0 (OpenGL ES 3.0 Chromium)',
    sampleCount: 1,
    pixelResults: { 'screen.clear': { width: 64, height: 64 } },
    ...overrides,
  };
}

describe('webgl2-pixels spike — 文件与零依赖契约', () => {
  test('目录包含驱动、页面入口、JSON 自检与 README，且没有 package.json / 第三方依赖声明', () => {
    for (const name of ['run.ts', 'page.ts', 'check-json.ts', 'README.md']) {
      expect(existsSync(join(SPIKE_DIR, name))).toBe(true);
    }
    expect(existsSync(join(SPIKE_DIR, 'package.json'))).toBe(false);
    expect(existsSync(join(SPIKE_DIR, 'node_modules'))).toBe(false);

    const rootPackage = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const allDeps = { ...(rootPackage.dependencies ?? {}), ...(rootPackage.devDependencies ?? {}) };
    for (const forbidden of ['puppeteer', 'playwright', 'playwright-core', 'chrome-remote-interface']) {
      expect(allDeps[forbidden]).toBeUndefined();
    }
  });

  test('run.ts 只导入 Node 内建与相对仓库模块（含 build-shaders / check-json / page 类型）', () => {
    const source = readSpike('run.ts');
    const specifiers = extractImportSpecifiers(source);
    expect(specifiers.length).toBeGreaterThan(0);
    for (const specifier of specifiers) {
      const allowed =
        isNodeBuiltin(specifier) ||
        specifier === './check-json' ||
        specifier === './page' ||
        specifier === '../../build-shaders';
      expect(allowed, `unexpected import in run.ts: ${specifier}`).toBe(true);
    }
    // No npm dependency / dynamic require escape hatch.
    expect(source).not.toMatch(/\brequire\s*\(/);
  });

  test('page.ts 只导入仓库内 graphics 源码，不依赖 Node 或第三方包', () => {
    const specifiers = extractImportSpecifiers(readSpike('page.ts'));
    expect(specifiers.length).toBeGreaterThan(0);
    for (const specifier of specifiers) {
      expect(isRelative(specifier), `unexpected import in page.ts: ${specifier}`).toBe(true);
      expect(specifier).toBe('../../../packages/graphics/src/index');
    }
    expect(readSpike('page.ts')).not.toMatch(/\brequire\s*\(/);
  });

  test('check-json.ts 只导入 Node 内建模块', () => {
    const specifiers = extractImportSpecifiers(readSpike('check-json.ts'));
    expect(specifiers.length).toBeGreaterThan(0);
    for (const specifier of specifiers) {
      expect(isNodeBuiltin(specifier), `unexpected import in check-json.ts: ${specifier}`).toBe(true);
    }
  });
});

describe('webgl2-pixels spike — 禁止手写 GLSL；只消费构建生成物', () => {
  test('spike 内所有 TS 文件不含手写 GLSL 记号', () => {
    for (const file of SPIKE_TS_FILES) {
      const source = readSpike(file);
      for (const token of FORBIDDEN_GLSL_TOKENS) {
        expect(token.pattern.test(source), `${file} contains forbidden GLSL token ${token.label}`).toBe(
          false,
        );
      }
    }
  });

  test('页面只从打包期 define 的 __VENTO_SHADER_BUNDLE__ 读取生成 GLSL + meta', () => {
    const page = readSpike('page.ts');
    const run = readSpike('run.ts');
    expect(page).toContain('__VENTO_SHADER_BUNDLE__');
    expect(page).toContain('loadNagaShaderMeta');
    expect(run).toContain('__VENTO_SHADER_BUNDLE__');
    expect(run).toContain('Bun.build');
    expect(run).toMatch(/define\s*:/);
    expect(run).toContain('buildShaders');
    expect(run).toContain("'../../build-shaders'");
    // Driver reads shader artifacts from SPIKE_SHADER_DIR / dist/shaders; page has no file reads.
    expect(run).toContain('SPIKE_SHADER_DIR');
    expect(run).toContain('basic.vertex.webgl2.glsl');
    expect(run).toContain('basic.fragment.webgl2.glsl');
    expect(run).toContain('basic.webgl2.meta.json');
    expect(page).not.toContain('readFileSync');
    expect(page).not.toContain('dist/shaders');
  });
});

describe('webgl2-pixels spike — 页面真实驱动 WebGL2GraphicsDevice 的覆盖点', () => {
  test('页面通过 getContext(webgl2) 注入设备并覆盖 FBO/draw/UBO/texture/sampler/viewport/scissor/blend/depth/readPixels', () => {
    const page = readSpike('page.ts');
    for (const token of [
      "getContext('webgl2'",
      'preserveDrawingBuffer: true',
      'new WebGL2GraphicsDevice(',
      'getScreenRenderTarget()',
      'createRenderTarget(',
      'createShader(',
      'createBindGroupLayout(',
      'createRenderPipeline(',
      'createBindGroup(',
      'createTexture(',
      'createSampler(',
      'writeTexture(',
      'writeBuffer(',
      'setViewport(',
      'setScissorRect(',
      "blend: 'alpha'",
      'depthTest: true',
      'readPixels(',
      'target.colorTexture',
      'resize(',
      'destroy(',
      '__VENTO_WEBGL2_PIXELS_RESULT__',
    ]) {
      expect(page, `page.ts is missing ${token}`).toContain(token);
    }
    // Expected check names are part of the reproducible evidence surface.
    for (const checkName of [
      'screen.clear',
      'fbo.texture.ubo',
      'readPixels.region',
      'viewport.bottom-left',
      'scissor.top-right',
      'blend.alpha',
      'depth.test',
      'fbo.color-texture-sample',
      'resize.target',
      'resources.cleanup',
      'pipeline.shared-ubo-meta',
    ]) {
      expect(page, `page.ts is missing check ${checkName}`).toContain(checkName);
    }
    // DOM globals are confined to this spike page (structural context injection).
    expect(page).toContain('globalThis as unknown as GlobalBrowserScope');
  });
});

describe('webgl2-pixels spike — driver CLI、清理与 --json/--out', () => {
  test('parseDriverOptions 默认无头、支持 --json / --out / --headless=true|false', () => {
    expect(parseDriverOptions([])).toEqual({
      json: false,
      out: null,
      headless: true,
      help: false,
    });
    expect(parseDriverOptions(['--json', '--out', 'report.json', '--headless=false'])).toEqual({
      json: true,
      out: 'report.json',
      headless: false,
      help: false,
    });
    expect(parseDriverOptions(['--out=out/report.json', '--headless=true'])).toEqual({
      json: false,
      out: 'out/report.json',
      headless: true,
      help: false,
    });
    expect(parseDriverOptions(['--help']).help).toBe(true);
    expect(() => parseDriverOptions(['--unknown'])).toThrow(/Unknown argument/);
    expect(() => parseDriverOptions(['--out'])).toThrow(/--out requires/);
    expect(() => parseDriverOptions(['--out', '--json'])).toThrow(/--out requires/);
    expect(() => parseDriverOptions(['--headless=maybe'])).toThrow(/Invalid --headless/);
    expect(() => parseDriverOptions(['--out='])).toThrow(/--out requires/);
  });

  test('driver 包含零依赖 CDP、Chrome 查找、超时、信号处理与安全清理', () => {
    const source = readSpike('run.ts');
    for (const token of [
      '--remote-debugging-port=0',
      '--headless=new',
      'CHROME_PATH',
      'CHROME_FLAGS',
      'mkdtempSync',
      'cleanupRunDir',
      'rmSync',
      'resolve(tmpdir())',
      'SIGINT',
      'SIGTERM',
      'SIGKILL',
      'server.stop',
      'DevToolsActivePort',
      'Runtime.evaluate',
      'Runtime.exceptionThrown',
      'Runtime.consoleAPICalled',
      'PAGE_TIMEOUT_MS',
      'writeReportFile',
      '--out',
      '--json',
      '--headless=true|false',
      'import.meta.main',
    ]) {
      expect(source, `run.ts is missing ${token}`).toContain(token);
    }
    expect(extractImportSpecifiers(source).some((s) => /puppeteer|playwright/i.test(s))).toBe(false);
    expect(source).not.toMatch(/require\s*\(\s*['"](?:puppeteer|playwright)/i);
  });
});

describe('webgl2-pixels spike — JSON 结果结构验证器', () => {
  test('validatePixelResult 接受合法结果（含 pixelResults / error 可选字段）', () => {
    expect(validatePixelResult(validPageFixture())).toEqual({ valid: true, errors: [] });
    const failedCheck = validPageFixture({
      ok: false,
      checks: [
        {
          name: 'screen.clear',
          pass: false,
          expected: [64, 128, 191, 255],
          actual: [0, 0, 0, 255],
          detail: 'mismatch',
        },
      ],
      error: 'pixel checks failed',
    });
    expect(validatePixelResult(failedCheck)).toEqual({ valid: true, errors: [] });
  });

  test('validatePixelResult 拒绝缺失/非法字段与 ok=true 但检查失败的结果', () => {
    const cases: readonly [string, unknown][] = [
      ['non-object', null],
      ['array', []],
      ['missing checks', { ok: true, glRenderer: null, glVersion: null }],
      ['empty checks', validPageFixture({ checks: [] })],
      ['bad glRenderer', validPageFixture({ glRenderer: 123 as unknown as string })],
      ['bad glVersion', validPageFixture({ glVersion: undefined as unknown as string })],
      ['bad sampleCount', validPageFixture({ sampleCount: 0 })],
      ['bad error type', validPageFixture({ error: 42 as unknown as string })],
      ['bad pixelResults', validPageFixture({ pixelResults: [] as unknown as Record<string, unknown> })],
      [
        'ok true with failing check',
        validPageFixture({
          ok: true,
          checks: [
            { name: 'x', pass: false, expected: 1, actual: 2 },
          ],
        }),
      ],
      [
        'missing expected/actual',
        validPageFixture({
          checks: [{ name: 'x', pass: true } as unknown as PageFixture['checks'][number]],
        }),
      ],
      [
        'duplicate check names',
        validPageFixture({
          checks: [
            { name: 'dup', pass: true, expected: 1, actual: 1 },
            { name: 'dup', pass: true, expected: 1, actual: 1 },
          ],
        }),
      ],
      [
        'empty check name',
        validPageFixture({
          checks: [{ name: '  ', pass: true, expected: 1, actual: 1 }],
        }),
      ],
    ];
    for (const [label, fixture] of cases) {
      const result = validatePixelResult(fixture);
      expect(result.valid, `fixture "${label}" should be invalid`).toBe(false);
      expect(result.errors.length).toBeGreaterThan(0);
    }
  });

  test('validatePixelReport 接受成功/失败报告并核对 exitCode/ok/error/page', () => {
    const success = {
      spike: 'webgl2-pixels',
      evidenceLevel: 'headless-browser-webgl2',
      ok: true,
      exitCode: 0,
      page: validPageFixture(),
    };
    expect(validatePixelReport(success, 0)).toEqual({ valid: true, errors: [] });

    const failure = {
      spike: 'webgl2-pixels',
      evidenceLevel: 'headless-browser-webgl2',
      ok: false,
      exitCode: 1,
      error: 'pixel checks failed: pipeline.shared-ubo-meta',
      page: validPageFixture({
        ok: false,
        checks: [{ name: 'pipeline.shared-ubo-meta', pass: false, expected: 1, actual: 2 }],
      }),
    };
    expect(validatePixelReport(failure, 1)).toEqual({ valid: true, errors: [] });

    const invalidCases: readonly [string, unknown, number?][] = [
      ['non-object', 'x'],
      ['wrong spike', { ...success, spike: 'other' }, 0],
      ['exit mismatch', success, 1],
      ['ok/exit disagree', { ...success, exitCode: 1 }, 1],
      ['failure without error', { ...failure, error: undefined }, 1],
      ['ok without page', { spike: 'webgl2-pixels', evidenceLevel: 'x', ok: true, exitCode: 0 }, 0],
      [
        'ok true but page not ok',
        { ...success, page: validPageFixture({ ok: false }) },
        0,
      ],
      ['invalid page', { ...failure, page: null }, 1],
    ];
    for (const [label, report, exitCode] of invalidCases) {
      const result = validatePixelReport(report, exitCode);
      expect(result.valid, `report fixture "${label}" should be invalid`).toBe(false);
      expect(result.errors.length).toBeGreaterThan(0);
    }
  });
});

describe('webgl2-pixels spike — README 证据等级与实测声明', () => {
  const readme = readSpike('README.md');

  test('声明等级 2 = 本机 headless Chromium，不等于真机；SwiftShader 仅证明软件语义', () => {
    expect(readme).toMatch(/等级\s*2|level\s*2/i);
    expect(readme).toContain('headless');
    expect(readme).toContain('真机');
    expect(readme).toMatch(/不等于/);
    expect(readme).toContain('SwiftShader');
    expect(readme).toMatch(/软件语义|软件渲染/);
    for (const forbiddenClaim of ['真机通过']) {
      // The phrase may only appear in a negation/警告 line, never as a positive result line.
      const lines = readme.split(/\r?\n/).filter((line) => line.includes(forbiddenClaim));
      for (const line of lines) {
        expect(line).toMatch(/不得|不是|不等于|不能|禁止|不能替代/);
      }
    }
  });

  test('文档涵盖用法、JSON 字段、覆盖/未覆盖与实测结果（2026-12-16）', () => {
    for (const token of [
      '--json',
      '--out',
      '--headless=true|false',
      'checks',
      'glRenderer',
      'glVersion',
      'evidenceLevel',
      'pixelResults',
      '2026-12-16',
      'Google Chrome 159',
      'SwiftShader',
      '未覆盖',
      'pipeline.shared-ubo-meta',
    ]) {
      expect(readme, `README is missing ${token}`).toContain(token);
    }
    expect(readme).toMatch(/FBO/);
    expect(readme).toMatch(/UBO/);
    expect(readme).toMatch(/scissor/i);
    expect(readme).toMatch(/viewport/i);
    expect(readme).toMatch(/blend/i);
    expect(readme).toMatch(/readPixels/);
  });
});
