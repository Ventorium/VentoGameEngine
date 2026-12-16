/**
 * Environment Demo spike（P3 验收切片）静态契约测试 + 报告校验器测试 + CLI 选项测试。
 *
 * 本文件不启动真实 Chrome（真实浏览器证据由 `bun run tools/spikes/environment-demo/run.ts`
 * 产生，见 tools/spikes/environment-demo/README.md）。覆盖：
 * - 新增文件存在、依赖边界（examples/spikes 不引入第三方包）、无手写 GLSL / 运行时转译；
 * - 示例地表 WGSL 与 assets sky / weather 的 ADR-0026 全屏顶点约定、共享 linter、uniform 消费；
 * - driver 的 WGSL 语言变体派生（仅取反全屏三角形 clip.y，恰好一次）；
 * - `parseDriverOptions` CLI 解析与错误；
 * - `validateEnvironmentDemoReport` / `validateEnvironmentDemoPageResult` 正反用例与失败报告；
 * - README 记录实际日期 / 证据等级 2 / 实际哈希 / 实际 profile / 限制。
 */

import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

import {
  EXPECTED_EVIDENCE_LEVEL,
  EXPECTED_PASS_NAMES,
  EXPECTED_PRESET_NAMES,
  validateEnvironmentDemoPageResult,
  validateEnvironmentDemoReport,
} from '../tools/spikes/environment-demo/check-json';
import {
  deriveWgslLanguageVariant,
  parseDriverOptions,
} from '../tools/spikes/environment-demo/run';
import { lintWgsl } from '../tools/shaders/lint-wgsl';

const REPO_ROOT = join(import.meta.dir, '..');
const EXAMPLE_DIR = join(REPO_ROOT, 'examples', 'environment-demo');
const SPIKE_DIR = join(REPO_ROOT, 'tools', 'spikes', 'environment-demo');
const ASSET_SHADER_DIR = join(REPO_ROOT, 'assets', 'shaders');

const read = (path: string): string => readFileSync(path, 'utf8');
const readJson = (path: string): Record<string, unknown> =>
  JSON.parse(read(path)) as Record<string, unknown>;

function collectFiles(dir: string, suffix?: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectFiles(full, suffix));
    else if (suffix === undefined || entry.name.endsWith(suffix)) out.push(full);
  }
  return out.sort();
}

function importSpecifiers(source: string): string[] {
  const out: string[] = [];
  for (const match of source.matchAll(/(?:from\s+|import\s*\(\s*|import\s+)['"]([^'"]+)['"]/g)) {
    const specifier = match[1];
    if (specifier !== undefined) out.push(specifier);
  }
  return out;
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

// ── Fixture builders (mirror the real page / report shapes) ─────────────────

function uniformsOf(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    sunDirection: [0.5, 0.85, 0.2],
    sunColor: [1, 0.95, 0.85, 0.972],
    ambientColor: [0.55, 0.7, 1, 0.896],
    fogColor: [0.6, 0.7, 0.8, 1],
    fogDensity: 0,
    timeOfDay: 0.5,
    wetness: 0,
    snowAmount: 0,
    wind: [0.6, 0, 0.6, 0],
    ...overrides,
  };
}

const PRESET_UNIFORMS: Record<string, Record<string, unknown>> = {
  'day-clear': uniformsOf({}),
  'night-clear': uniformsOf({
    sunDirection: [-0.4, -0.6, 0.3],
    sunColor: [0.3, 0.4, 0.7, 0.08],
    ambientColor: [0.12, 0.16, 0.3, 0.26],
    fogColor: [0.05, 0.07, 0.14, 1],
    timeOfDay: 0.9167,
    wind: [0.3, 0, 0.3, 0],
  }),
  rain: uniformsOf({ timeOfDay: 0.5833, wetness: 0.85, fogDensity: 0.15, wind: [2.4, -3.2, 4, 0] }),
  fog: uniformsOf({ timeOfDay: 0.375, fogDensity: 0.8, wind: [0.5, 0, 0.5, 0] }),
  snow: uniformsOf({ timeOfDay: 0.4583, snowAmount: 0.85, fogDensity: 0.1, wind: [-0.8, 1.8, 2, 0] }),
};

const PRESET_HASHES: Record<string, string> = {
  'day-clear': '2c230211b246e7dd',
  'night-clear': 'b41ecbe57118bd0b',
  rain: '9fbc49542e7fe855',
  fog: 'ac1826c11c0c77ca',
  snow: '3d6d9aa2f68791e4',
};

function frameOf(uniformUploads = 1): Record<string, unknown> {
  return {
    drawCalls: 3,
    uniformUploads,
    executed: [...EXPECTED_PASS_NAMES],
    skipped: [],
    degradations: 0,
  };
}

function comparisonOf(hash: string): Record<string, unknown> {
  return {
    passed: true,
    width: 320,
    height: 180,
    expectedWidth: 320,
    expectedHeight: 180,
    dimensionsMatch: true,
    mismatchPixels: 0,
    mismatchRatio: 0,
    maxChannelDelta: 0,
    tolerance: 0,
    actualHash: hash,
    expectedHash: hash,
    hashesMatch: true,
  };
}

function imageOf(hash: string, uploads = 1): Record<string, unknown> {
  return {
    hash,
    width: 320,
    height: 180,
    bytes: 230400,
    frame: frameOf(uploads),
  };
}

function shaderInfoOf(): Record<string, unknown> {
  return {
    sky: {
      name: 'sky',
      wgsl: { bytes: 100, hash: '11111111', entryPoints: ['vs_main', 'fs_main'], sharedVertexFragmentSource: true },
      glsl: { vertexBytes: 10, fragmentBytes: 20, fragmentUniformBlocks: 1, vertexUniformBlocks: 0 },
    },
    surface: {
      name: 'surface',
      wgsl: { bytes: 110, hash: '22222222', entryPoints: ['vs_main', 'fs_main'], sharedVertexFragmentSource: true },
      glsl: { vertexBytes: 11, fragmentBytes: 21, fragmentUniformBlocks: 1, vertexUniformBlocks: 0 },
    },
    weather: {
      name: 'weather',
      wgsl: { bytes: 120, hash: '33333333', entryPoints: ['vs_main', 'fs_main'], sharedVertexFragmentSource: true },
      glsl: { vertexBytes: 12, fragmentBytes: 22, fragmentUniformBlocks: 1, vertexUniformBlocks: 0 },
    },
  };
}

function makeValidPage(): Record<string, unknown> {
  const presets = EXPECTED_PRESET_NAMES.map((name) => {
    const hash = PRESET_HASHES[name]!;
    return {
      name,
      uniforms: clone(PRESET_UNIFORMS[name]!),
      version: 2 + EXPECTED_PRESET_NAMES.indexOf(name),
      webgl2: imageOf(hash),
      webgpu: { ...imageOf(hash), presentation: frameOf(0) },
      comparison: comparisonOf(hash),
    };
  });
  const pairs = [];
  for (let i = 0; i < EXPECTED_PRESET_NAMES.length; i += 1) {
    for (let j = i + 1; j < EXPECTED_PRESET_NAMES.length; j += 1) {
      const a = EXPECTED_PRESET_NAMES[i]!;
      const b = EXPECTED_PRESET_NAMES[j]!;
      pairs.push({
        a,
        b,
        mismatchPixels: 57600,
        mismatchRatio: 1,
        maxChannelDelta: 100,
        hashA: PRESET_HASHES[a],
        hashB: PRESET_HASHES[b],
        hashesDiffer: true,
        passed: true,
      });
    }
  }
  const transitionFrames = [1, 2, 3, 4].map((step) => {
    const hash = 'aaaaaaaaaaaaaaa' + String(step);
    const version = 7 + step;
    return {
      step,
      deltaMs: 250,
      updateReturned: true,
      progress: step / 4,
      transitioning: step < 4,
      version,
      versionDelta: step,
      updateMs: 0.1,
      uniforms: clone(PRESET_UNIFORMS['night-clear']!),
      uploads: {
        webgpu: { frameDelta: 1, cumulative: version },
        webgl2: { frameDelta: 1, cumulative: version },
      },
      draws: { webgpu: 3, webgl2: 3 },
      webgpu: imageOf(hash),
      webgl2: imageOf(hash),
      comparison: comparisonOf(hash),
      changedFromPrevious: { mismatchPixels: 57600, maxChannelDelta: 20, hashChanged: true },
    };
  });
  const comparison = comparisonOf(PRESET_HASHES['night-clear']!);
  const page: Record<string, unknown> = {
    ok: true,
    checks: [
      {
        id: 'fixture.check',
        group: 'golden',
        pass: true,
        detail: 'fixture check',
        expected: { passed: true },
        actual: { passed: true },
      },
    ],
    shaders: shaderInfoOf(),
    adapter: {
      available: true,
      preferredCanvasFormat: 'bgra8unorm',
      info: { vendor: 'apple', architecture: 'metal-3', isFallbackAdapter: false },
      features: [],
      limits: { maxTextureDimension2D: 8192 },
    },
    webgl2: {
      available: true,
      renderer: 'WebKit WebGL',
      version: 'WebGL 2.0 (OpenGL ES 3.0 Chromium)',
      contextLost: false,
      device: { backend: 'webgl2' },
    },
    devices: { webgpu: { backend: 'webgpu' }, webgl2: { backend: 'webgl2' } },
    presets,
    presetDifferences: {
      pairs,
      thresholds: { minMismatchPixels: 500, minMaxChannelDelta: 16 },
      minMismatchPixels: 57600,
      minMaxChannelDelta: 100,
      webgpuUniqueHashes: 5,
      webgl2UniqueHashes: 5,
      allPairsDiffer: true,
    },
    transition: {
      from: 'day-clear',
      to: 'night-clear',
      transitionMs: 1000,
      stepMs: 250,
      steps: 4,
      versionBefore: 7,
      versionAfterSchedule: 7,
      versionAfter: 11,
      versionDelta: 4,
      notificationsDuringTransition: 4,
      uploadsBefore: { webgpu: 7, webgl2: 7 },
      uploadsAfter: { webgpu: 11, webgl2: 11 },
      uploadDeltas: { webgpu: 4, webgl2: 4 },
      uploadDeltaEqualsVersionDelta: true,
      drawsBefore: { webgpu: 36, webgl2: 18 },
      drawsDuring: { webgpu: 12, webgl2: 12 },
      maxDrawsPerBackendFrame: 3,
      maxUploadsPerBackendFrame: 1,
      progressValues: [0.25, 0.5, 0.75, 1],
      uniformsSmooth: true,
      imagesChangedDuringTransition: true,
      crossBackendAllPassed: true,
      frames: transitionFrames,
      finalConvergence: {
        passed: true,
        webgpu: comparison,
        webgl2: comparison,
        directTargetHashes: { webgpu: PRESET_HASHES['night-clear'], webgl2: PRESET_HASHES['night-clear'] },
      },
      updateMs: { samples: [0.1, 0.1, 0.1, 0.1], average: 0.1, max: 0.2 },
    },
    profile: {
      idleFrames: 120,
      idleUniformVersionStart: 11,
      idleUniformVersionEnd: 11,
      idleUploadCountStart: { webgpu: 11, webgl2: 11 },
      idleUploadCountEnd: { webgpu: 11, webgl2: 11 },
      idleUploadsDuringIdle: 0,
      drawCallsPerFrame: 3,
      sceneObjectIterations: 0,
      materialObjectUpdates: 0,
      environmentUpdateMs: {
        samples: [0.1, 0.2],
        averageMs: 0.1,
        maxMs: 0.2,
        sampleCount: 2,
        scope: 'controller.update() calls',
        note: 'performance.now() in headless Chrome; NOT a device performance baseline',
      },
      idle: {
        frames: 120,
        deltaMs: 16,
        updateReturnedTrueCount: 0,
        uniformVersionStart: 11,
        uniformVersionEnd: 11,
        uniformVersionChanged: false,
        uniformVersionNotifications: 0,
        uploads: {
          webgpu: { start: 11, end: 11, during: 0 },
          webgl2: { start: 11, end: 11, during: 0 },
        },
        idleUploadsDuringIdle: 0,
        draws: {
          webgpu: { start: 48, end: 408, delta: 360, perFrame: 3 },
          webgl2: { start: 30, end: 390, delta: 360, perFrame: 3 },
        },
        framesWithWrongDrawCount: 0,
        framesWithUnexpectedUploads: 0,
        maxUniformUploadsPerFrame: 0,
        updateMs: { samples: [0], average: 0, max: 0 },
      },
      transition: {
        versionDelta: 4,
        notifications: 4,
        uploadDelta: { webgpu: 4, webgl2: 4 },
        drawDelta: { webgpu: 12, webgl2: 12 },
        maxDrawsPerFrame: 3,
        maxUploadsPerFrame: 1,
        uploadDeltaEqualsVersionDelta: true,
      },
      frames: {
        observedFrames: 266,
        observedDrawCalls: 798,
        framesWithWrongDrawCount: 0,
        framesWithUnexpectedUploads: 0,
        maxUniformUploadsPerFrame: 1,
      },
      sceneGraphModel: {
        type: 'procedural-fullscreen-surface',
        passes: [...EXPECTED_PASS_NAMES],
        sceneObjects: 0,
        perObjectMaterialUpdates: 0,
        uniformScope: 'global-ubo-96b',
      },
    },
    diagnostics: {
      uncapturedErrors: [],
      errorScope: { pushed: true, popped: true, error: null, popError: null },
      deviceLostBeforeCleanup: null,
      deviceLostBeforeRawDestroy: null,
      glErrors: [],
      runtimeErrors: [],
      cleanup: {
        destroyErrors: [],
        destroyedCount: 13,
        uniformBuffersDisposed: { webgpu: true, webgl2: true },
        renderersDisposed: {
          webgpu: { sky: true, surface: true, weather: true },
          webgl2: { sky: true, surface: true, weather: true },
        },
      },
    },
  };
  return page;
}

function makeValidReport(): Record<string, unknown> {
  const page = makeValidPage();
  return {
    spike: 'environment-demo',
    evidenceLevel: EXPECTED_EVIDENCE_LEVEL,
    ok: true,
    exitCode: 0,
    runtime: { bun: '1.4.5', platform: 'darwin', chromeVersion: 'Google Chrome 159.0.8154.59' },
    browser: {
      path: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      version: 'Google Chrome 159.0.8154.59',
    },
    headless: true,
    checks: page['checks'],
    presets: page['presets'],
    presetDifferences: page['presetDifferences'],
    transition: page['transition'],
    profile: page['profile'],
    summary: {
      presetCount: 5,
      presetsPassed: 5,
      checksTotal: 1,
      checksPassed: 1,
      distinctPresets: true,
      transitionConverged: true,
      idleUploadsDuringIdle: 0,
      drawCallsPerFrame: 3,
      sceneObjectIterations: 0,
      evidenceLevel: EXPECTED_EVIDENCE_LEVEL,
    },
    diagnostics: [],
    pageDiagnostics: {
      consoleLines: [],
      exceptions: [],
      page: page['diagnostics'],
      wgslAssetHashMatch: true,
    },
    shaderArtifacts: {
      dir: '/tmp/vento-environment-demo-xxx/shaders',
      allPresent: true,
      files: [
        { name: 'environment-sky.vertex.webgl2.glsl', present: true, bytes: 915 },
        { name: 'environment-surface.fragment.webgl2.glsl', present: true, bytes: 23650 },
      ],
      shaders: {
        sky: { wgsl: { file: 'assets/shaders/environment-sky.wgsl', bytes: 5371, hash: 'b45aa987' } },
        surface: { wgsl: { file: 'examples/environment-demo/shaders/environment-surface.wgsl', bytes: 13747, hash: '8163c162' } },
        weather: { wgsl: { file: 'assets/shaders/environment-weather.wgsl', bytes: 6046, hash: '6238a107' } },
      },
    },
    page,
  };
}

// ── Static contract tests ───────────────────────────────────────────────────

describe('environment-demo 文件与静态边界', () => {
  test('必需文件存在且非空（示例 / spike / 测试）', () => {
    for (const path of [
      join(EXAMPLE_DIR, 'index.html'),
      join(EXAMPLE_DIR, 'main.ts'),
      join(EXAMPLE_DIR, 'README.md'),
      join(EXAMPLE_DIR, 'shaders', 'environment-surface.wgsl'),
      join(SPIKE_DIR, 'run.ts'),
      join(SPIKE_DIR, 'check-json.ts'),
      join(SPIKE_DIR, 'README.md'),
      join(REPO_ROOT, 'tests', 'environment-demo-spike.test.ts'),
    ]) {
      expect(existsSync(path)).toBe(true);
      expect(statSync(path).isFile()).toBe(true);
      expect(statSync(path).size).toBeGreaterThan(0);
    }
  });

  test('示例目录与 spike 目录不提交手写 GLSL / 转译产物（只有 .wgsl 源）', () => {
    const exampleFiles = collectFiles(EXAMPLE_DIR);
    expect(exampleFiles.some((file) => file.endsWith('.glsl'))).toBe(false);
    expect(exampleFiles.some((file) => file.endsWith('.meta.json'))).toBe(false);
    const spikeFiles = collectFiles(SPIKE_DIR);
    expect(spikeFiles.some((file) => file.endsWith('.glsl'))).toBe(false);
    expect(spikeFiles.some((file) => file.endsWith('.meta.json'))).toBe(false);
  });

  test('示例 main.ts 只依赖 @ventogame 包；driver / check-json 只用 Node/Bun 内置与仓库相对导入（零第三方依赖）', () => {
    const mainImports = importSpecifiers(read(join(EXAMPLE_DIR, 'main.ts')));
    expect(mainImports.length).toBeGreaterThan(0);
    const allowedMain = [
      '@ventogame/graphics',
      '@ventogame/environment',
      '@ventogame/environment-renderer',
    ];
    for (const specifier of mainImports) {
      expect(allowedMain).toContain(specifier);
    }
    const driverImports = importSpecifiers(read(join(SPIKE_DIR, 'run.ts')));
    expect(driverImports.length).toBeGreaterThan(0);
    for (const specifier of driverImports) {
      const ok =
        specifier.startsWith('node:') ||
        specifier.startsWith('./') ||
        specifier === '../../build-engine-shaders' ||
        specifier === '../../build-shaders';
      expect({ specifier, ok }).toEqual({ specifier, ok: true });
    }
    const checkJsonImports = importSpecifiers(read(join(SPIKE_DIR, 'check-json.ts')));
    expect(checkJsonImports.length).toBeGreaterThan(0);
    for (const specifier of checkJsonImports) {
      expect(specifier.startsWith('node:')).toBe(true);
    }
    // package.json 未被本切片改动：不存在 environment-demo 第三方依赖声明。
    const rootPackage = readJson(join(REPO_ROOT, 'package.json'));
    const deps = rootPackage['dependencies'];
    if (deps !== undefined) {
      expect(JSON.stringify(deps)).not.toContain('puppeteer');
      expect(JSON.stringify(deps)).not.toContain('playwright');
    }
  });

  test('main.ts 不嵌入 WGSL / GLSL 源码文本（着色器资产由构建期 define 注入）', () => {
    const main = read(join(EXAMPLE_DIR, 'main.ts'));
    for (const pattern of [
      /@vertex\b/,
      /@fragment\b/,
      /fn\s+vs_main\s*\(/,
      /struct\s+EnvironmentUniforms\b/,
      /#version\b/,
      /gl_Position\b/,
      /layout\s*\(/,
      /void\s+main\s*\(/,
      /precision\s+(?:highp|mediump|lowp)\b/,
    ]) {
      expect(pattern.test(main)).toBe(false);
    }
    for (const defineName of [
      '__VENTO_ENV_SKY_SHADER__',
      '__VENTO_ENV_SKY_WGSL__',
      '__VENTO_ENV_SURFACE_SHADER__',
      '__VENTO_ENV_SURFACE_WGSL__',
      '__VENTO_ENV_WEATHER_SHADER__',
      '__VENTO_ENV_WEATHER_WGSL__',
    ]) {
      expect(main).toContain(defineName);
    }
    expect(main).toContain('environmentShaderFromGenerated');
    expect(main).toContain('environmentShaderFromWgsl');
    expect(main).toContain('EnvironmentSurfaceRenderer');
    expect(main).not.toMatch(/\bany\b/);
    expect(main).not.toMatch(/@ts-ignore|@ts-expect-error/);
  });

  test('driver 不含手写 GLSL、只含文档化的单行 WGSL 语言变体；包含真实 Chrome 必需 flag 与 CLI 开关', () => {
    const driver = read(join(SPIKE_DIR, 'run.ts'));
    for (const pattern of [/#version\b/, /gl_Position\b/, /layout\s*\(/, /void\s+main\s*\(/, /@vertex\b/, /fn\s+vs_main\s*\(/]) {
      expect(pattern.test(driver)).toBe(false);
    }
    expect(driver).toContain('out.clip_position = vec4<f32>(ndc, 0.0, 1.0);');
    expect(driver).toContain('out.clip_position = vec4<f32>(ndc.x, -ndc.y, 0.0, 1.0);');
    for (const expected of [
      '--enable-unsafe-webgpu',
      '--headless=new',
      '--remote-debugging-port=0',
      '--user-data-dir=',
      '--json',
      '--out',
      '--headless',
      '--keep-temp',
      '--help',
      'EXPECTED_EVIDENCE_LEVEL',
      'buildEngineShaders',
      'buildShaders',
      'validateEnvironmentDemoReport',
      'validateEnvironmentDemoPageResult',
      'Runtime.evaluate',
      'Bun.serve',
    ]) {
      expect(driver).toContain(expected);
    }
    expect(driver).not.toMatch(/puppeteer|selenium|webdriverio|require\(['"]playwright/);
    const checkJson = read(join(SPIKE_DIR, 'check-json.ts'));
    expect(checkJson).toContain('export function validateEnvironmentDemoReport');
    expect(checkJson).toContain('export function validateEnvironmentDemoPageResult');
    expect(checkJson).toContain("'headless-browser-dual-backend'");
    expect(checkJson).toContain("'--json'");
    expect(checkJson).toContain('import.meta.main');
  });

  test('index.html 同时提供可见 WebGPU canvas 与隐藏 WebGL2 canvas，加载 ./main.js', () => {
    const html = read(join(EXAMPLE_DIR, 'index.html'));
    expect(html).toContain('id="game-canvas"');
    expect(html).toContain('id="webgl2-canvas"');
    expect(html).toContain('./main.js');
    expect(html).toContain('320');
    expect(html).toContain('180');
  });
});

// ── WGSL / shader convention ────────────────────────────────────────────────

describe('环境 WGSL 全屏顶点约定（ADR-0026）与共享 linter', () => {
  const sources = {
    sky: read(join(ASSET_SHADER_DIR, 'environment-sky.wgsl')),
    weather: read(join(ASSET_SHADER_DIR, 'environment-weather.wgsl')),
    surface: read(join(EXAMPLE_DIR, 'shaders', 'environment-surface.wgsl')),
  };

  test('三个 WGSL 通过共享 linter 且无手写 GLSL 关键字', () => {
    for (const [name, source] of Object.entries(sources)) {
      expect({ name, diagnostics: lintWgsl(source) }).toEqual({ name, diagnostics: [] });
      for (const pattern of [/#version\b/, /layout\s*\(/, /gl_Position\b/, /precision\s+(?:highp|mediump|lowp)\b/, /void\s+main\s*\(/]) {
        expect({ name, matched: pattern.test(source) }).toEqual({ name, matched: false });
      }
    }
  });

  test('统一使用 clip.y=-1 顶部规范 + 0.5 + ndc.y * 0.5（构建期 GLSL Y 翻转让 WebGL2 顶部 uv.y=0）', () => {
    for (const [name, source] of Object.entries(sources)) {
      expect({ name, hasClip: source.includes('out.clip_position = vec4<f32>(ndc, 0.0, 1.0);') }).toEqual({
        name,
        hasClip: true,
      });
      expect({ name, hasUv: source.includes('0.5 + ndc.y * 0.5') }).toEqual({ name, hasUv: true });
      expect({ name, oldUv: source.includes('0.5 - ndc.y * 0.5') }).toEqual({ name, oldUv: false });
    }
  });

  test('surface WGSL：EnvironmentUniforms group0 binding0、全屏三角形入口、消费全部环境字段并保留天空 alpha 0', () => {
    const surface = sources.surface;
    expect(surface).toContain('@group(0) @binding(0) var<uniform> environment: EnvironmentUniforms;');
    expect(surface).toContain('@builtin(vertex_index)');
    expect(surface).toContain('select(-1.0, 3.0, vertex_index == 1u)');
    expect(surface).toContain('select(-1.0, 3.0, vertex_index == 2u)');
    expect(surface).toMatch(/@vertex\s+fn\s+vs_main\s*\(/);
    expect(surface).toMatch(/@fragment\s+fn\s+fs_main\s*\(/);
    for (const field of [
      'environment.sunDirection',
      'environment.sunColor',
      'environment.ambientColor',
      'environment.fogColor',
      'environment.fogDensity',
      'environment.timeOfDay',
      'environment.wetness',
      'environment.snowAmount',
      'environment.wind',
    ]) {
      expect(surface).toContain(field);
    }
    expect(surface).toContain('return vec4<f32>(0.0, 0.0, 0.0, 0.0);');
    expect(surface).toMatch(/return vec4<f32>\([^)]*1\.0\);/);
    expect(surface).not.toMatch(/@group\(0\)\s*@binding\([1-9]\d*\)/);
    expect(surface).not.toMatch(/@group\([1-9]\d*\)/);
  });

  test('deriveWgslLanguageVariant 仅取反全屏顶点 clip.y（恰好一处）并保留其余字节', () => {
    for (const name of ['sky', 'weather', 'surface'] as const) {
      const canonical = sources[name];
      const variant = deriveWgslLanguageVariant(canonical, name);
      expect(variant.replacements).toBe(1);
      expect(variant.code).not.toBe(canonical);
      expect(variant.code).toContain('out.clip_position = vec4<f32>(ndc.x, -ndc.y, 0.0, 1.0);');
      expect(variant.code).toContain('0.5 + ndc.y * 0.5');
      expect(variant.code.length).toBeGreaterThan(canonical.length);
      // 每个 WGSL 源中只存在一处全屏顶点 clip 赋值；变体只替换该语句。
      expect(canonical.split('out.clip_position = vec4<f32>(ndc, 0.0, 1.0);').length - 1).toBe(1);
    }
    expect(() => deriveWgslLanguageVariant('fn nothing() {}', 'broken')).toThrow(/exactly one/);
    expect(() =>
      deriveWgslLanguageVariant(
        'out.clip_position = vec4<f32>(ndc, 0.0, 1.0);\nout.clip_position = vec4<f32>(ndc, 0.0, 1.0);',
        'dup',
      ),
    ).toThrow(/found 2/);
  });
});

// ── CLI options ─────────────────────────────────────────────────────────────

describe('parseDriverOptions', () => {
  test('缺省值：json=false, out=null, headless=true, keepTemp=false, help=false', () => {
    expect(parseDriverOptions([])).toEqual({
      json: false,
      out: null,
      headless: true,
      keepTemp: false,
      help: false,
    });
  });

  test('解析 --json --out file --headless=false --keep-temp --help', () => {
    expect(
      parseDriverOptions(['--json', '--out', '/tmp/report.json', '--headless=false', '--keep-temp']),
    ).toEqual({
      json: true,
      out: '/tmp/report.json',
      headless: false,
      keepTemp: true,
      help: false,
    });
    expect(parseDriverOptions(['--out=/tmp/a.json', '--headless=true'])).toEqual({
      json: false,
      out: '/tmp/a.json',
      headless: true,
      keepTemp: false,
      help: false,
    });
    expect(parseDriverOptions(['--help']).help).toBe(true);
    expect(parseDriverOptions(['-h']).help).toBe(true);
  });

  test('错误参数：--out 缺值、--headless=maybe、未知参数', () => {
    expect(() => parseDriverOptions(['--out'])).toThrow(/--out requires/);
    expect(() => parseDriverOptions(['--out', '--json'])).toThrow(/--out requires/);
    expect(() => parseDriverOptions(['--out='])).toThrow(/--out requires/);
    expect(() => parseDriverOptions(['--headless=maybe'])).toThrow(/Invalid --headless/);
    expect(() => parseDriverOptions(['--wat'])).toThrow(/Unknown argument/);
  });
});

// ── Report / page validator ─────────────────────────────────────────────────

describe('validateEnvironmentDemoReport / validateEnvironmentDemoPageResult', () => {
  test('完整成功报告与页面结果通过校验（errors 为空）', () => {
    const report = makeValidReport();
    expect(validateEnvironmentDemoReport(report)).toEqual([]);
    expect(validateEnvironmentDemoPageResult(report['page'])).toEqual([]);
    expect(EXPECTED_PRESET_NAMES).toEqual(['day-clear', 'night-clear', 'rain', 'fog', 'snow']);
    expect(EXPECTED_PASS_NAMES).toEqual([
      'environment-sky',
      'environment-surface',
      'environment-weather',
    ]);
  });

  test('失败报告（单 JSON 契约）：ok=false + exitCode=1 + error + 空/部分页面合法', () => {
    const page = {
      ok: false,
      error: 'boom',
      checks: [
        { id: 'fatal', group: 'fatal', pass: false, detail: 'failed', expected: null, actual: 'boom' },
      ],
      diagnostics: { uncapturedErrors: [], glErrors: [], runtimeErrors: [], errorScope: null, cleanup: null },
    };
    const report = {
      spike: 'environment-demo',
      evidenceLevel: 'headless-browser-dual-backend',
      ok: false,
      exitCode: 1,
      error: 'boom',
      runtime: { bun: '1.4.5', platform: 'darwin' },
      diagnostics: ['exception: boom'],
      page,
    };
    expect(validateEnvironmentDemoPageResult(page)).toEqual([]);
    expect(validateEnvironmentDemoReport(report)).toEqual([]);
  });

  test('拒绝错误 spike / evidenceLevel / ok-exitCode 不一致 / ok=true 带 error', () => {
    expect(validateEnvironmentDemoReport({ ...makeValidReport(), spike: 'web-gpu-demo' }).some((e) => e.includes('report.spike'))).toBe(true);
    expect(validateEnvironmentDemoReport({ ...makeValidReport(), evidenceLevel: 'level-1' }).some((e) => e.includes('report.evidenceLevel'))).toBe(true);
    const mismatch = { ...makeValidReport(), exitCode: 1 };
    expect(validateEnvironmentDemoReport(mismatch).some((e) => e.includes('report.ok must agree'))).toBe(true);
    const withError = { ...makeValidReport(), error: 'unexpected' };
    expect(validateEnvironmentDemoReport(withError).some((e) => e.includes('report.error'))).toBe(true);
    const failureNoError = {
      spike: 'environment-demo',
      evidenceLevel: EXPECTED_EVIDENCE_LEVEL,
      ok: false,
      exitCode: 1,
      runtime: { bun: '1.4.5', platform: 'darwin' },
      diagnostics: [],
    };
    expect(validateEnvironmentDemoReport(failureNoError).some((e) => e.includes('error'))).toBe(true);
  });

  test('拒绝跨后端容差 > 1、tolerance 0 却 mismatchPixels > 0、tolerance 0 hashes 不同', () => {
    const tol2 = makeValidReport();
    (tol2['presets'] as Record<string, unknown>[])[0]!['comparison'] = {
      ...((tol2['presets'] as Record<string, unknown>[])[0]!['comparison'] as Record<string, unknown>),
      tolerance: 2,
    };
    expect(validateEnvironmentDemoReport(tol2).some((e) => e.includes('tolerance must be <= 1'))).toBe(true);

    const mismatch = makeValidReport();
    const preset = (mismatch['presets'] as Record<string, unknown>[])[0]!;
    preset['comparison'] = { ...(preset['comparison'] as Record<string, unknown>), mismatchPixels: 3 };
    expect(validateEnvironmentDemoReport(mismatch).some((e) => e.includes('mismatchPixels'))).toBe(true);

    const hashMismatch = makeValidReport();
    const preset2 = (hashMismatch['presets'] as Record<string, unknown>[])[0]!;
    preset2['webgl2'] = { ...(preset2['webgl2'] as Record<string, unknown>), hash: 'ffffffffffffffff' };
    const errors = validateEnvironmentDemoReport(hashMismatch);
    expect(errors.some((e) => e.includes('hashes differ'))).toBe(true);
  });

  test('拒绝预设哈希重复、预设差异不足、uniform 驱动不变量错误', () => {
    const dup = makeValidReport();
    const presets = dup['presets'] as Record<string, unknown>[];
    presets[1]!['webgl2'] = { ...(presets[1]!['webgl2'] as Record<string, unknown>), hash: PRESET_HASHES['day-clear'] };
    expect(validateEnvironmentDemoReport(dup).some((e) => e.includes('pairwise distinct'))).toBe(true);

    const diff = makeValidReport();
    const pairs = (diff['presetDifferences'] as Record<string, unknown>)['pairs'] as Record<string, unknown>[];
    pairs[0] = { ...pairs[0]!, passed: false };
    expect(validateEnvironmentDemoReport(diff).some((e) => e.includes('passed must be true'))).toBe(true);

    const sun = makeValidReport();
    const wrongSun = (sun['presets'] as Record<string, unknown>[])[0]!;
    wrongSun['uniforms'] = {
      ...(wrongSun['uniforms'] as Record<string, unknown>),
      sunColor: [1, 1, 1, 0.01],
    };
    expect(validateEnvironmentDemoReport(sun).some((e) => e.includes('sunColor.a'))).toBe(true);

    const fog = makeValidReport();
    const fogPreset = (fog['presets'] as Record<string, unknown>[])[3]!;
    fogPreset['uniforms'] = { ...(fogPreset['uniforms'] as Record<string, unknown>), fogDensity: 0 };
    expect(validateEnvironmentDemoReport(fog).some((e) => e.includes('fogDensity'))).toBe(true);
  });

  test('拒绝 Profile 伪造 / 上传不匹配 / 过渡不收敛', () => {
    const idleUpload = makeValidReport();
    (idleUpload['profile'] as Record<string, unknown>)['idleUploadsDuringIdle'] = 1;
    expect(validateEnvironmentDemoReport(idleUpload).some((e) => e.includes('idleUploadsDuringIdle must be 0'))).toBe(true);

    const draws = makeValidReport();
    (draws['profile'] as Record<string, unknown>)['drawCallsPerFrame'] = 2;
    expect(validateEnvironmentDemoReport(draws).some((e) => e.includes('drawCallsPerFrame must be 3'))).toBe(true);

    const sceneObjects = makeValidReport();
    (sceneObjects['profile'] as Record<string, unknown>)['sceneObjectIterations'] = 1;
    expect(validateEnvironmentDemoReport(sceneObjects).some((e) => e.includes('sceneObjectIterations must be 0'))).toBe(true);

    const material = makeValidReport();
    (material['profile'] as Record<string, unknown>)['materialObjectUpdates'] = 1;
    expect(validateEnvironmentDemoReport(material).some((e) => e.includes('materialObjectUpdates must be 0'))).toBe(true);

    const upload = makeValidReport();
    const transition = upload['transition'] as Record<string, unknown>;
    transition['uploadDeltas'] = { webgpu: 3, webgl2: 4 };
    expect(validateEnvironmentDemoReport(upload).some((e) => e.includes('uploadDeltas.webgpu must equal versionDelta'))).toBe(true);

    const converge = makeValidReport();
    const convergence = (converge['transition'] as Record<string, unknown>)['finalConvergence'] as Record<string, unknown>;
    convergence['passed'] = false;
    expect(validateEnvironmentDemoReport(converge).some((e) => e.includes('finalConvergence.passed must be true'))).toBe(true);

    const transitionProgress = makeValidReport();
    const frames = (transitionProgress['transition'] as Record<string, unknown>)['frames'] as Record<string, unknown>[];
    frames[0]!['updateReturned'] = false;
    expect(validateEnvironmentDemoReport(transitionProgress).some((e) => e.includes('updateReturned must be true'))).toBe(true);
  });

  test('拒绝页面检查失败 / id 重复、wgslAssetHashMatch=false、诊断非空', () => {
    const failedCheck = makeValidReport();
    const page = failedCheck['page'] as Record<string, unknown>;
    (page['checks'] as Record<string, unknown>[])[0]!['pass'] = false;
    expect(validateEnvironmentDemoReport(failedCheck).some((e) => e.includes('checks failed'))).toBe(true);

    const duplicate = makeValidReport();
    const dupPage = duplicate['page'] as Record<string, unknown>;
    (dupPage['checks'] as Record<string, unknown>[]).push({
      id: 'fixture.check',
      group: 'golden',
      pass: true,
      detail: 'dup',
      expected: null,
      actual: null,
    });
    (duplicate['checks'] as Record<string, unknown>[]).push({
      id: 'fixture.check',
      group: 'golden',
      pass: true,
      detail: 'dup',
      expected: null,
      actual: null,
    });
    expect(validateEnvironmentDemoReport(duplicate).some((e) => e.includes('duplicates'))).toBe(true);

    const hashMismatch = makeValidReport();
    (hashMismatch['pageDiagnostics'] as Record<string, unknown>)['wgslAssetHashMatch'] = false;
    expect(validateEnvironmentDemoReport(hashMismatch).some((e) => e.includes('wgslAssetHashMatch'))).toBe(true);

    const diag = makeValidReport();
    diag['diagnostics'] = ['glError: 0x502'];
    expect(validateEnvironmentDemoReport(diag).some((e) => e.includes('diagnostics must be empty'))).toBe(true);
  });
});

// ── README evidence documentation ───────────────────────────────────────────

describe('README 记录实际证据与限制（2026-12-16 本机 headless Chrome 159）', () => {
  const readmes = {
    example: read(join(EXAMPLE_DIR, 'README.md')),
    spike: read(join(SPIKE_DIR, 'README.md')),
  };

  test('两份 README 都写明实际日期、证据等级 2、Chrome 版本、未验证平台与限制', () => {
    for (const [name, readme] of Object.entries(readmes)) {
      for (const expected of [
        '2026-12-16',
        '159.0.8154.59',
        '证据等级 2',
        'level 2',
        'WeChat',
        'Android',
        'iOS',
        '真机',
        '36/36',
        'tolerance 0',
        'mismatchPixels: 0',
        'maxChannelDelta: 0',
        'idleUploadsDuringIdle: 0',
        'drawCallsPerFrame: 3',
        'sceneObjectIterations: 0',
        'materialObjectUpdates: 0',
      ]) {
        expect({ name, expected, present: readme.includes(expected) }).toEqual({
          name,
          expected,
          present: true,
        });
      }
    }
  });

  test('两份 README 记录五个预设的实际黄金 hash 与过渡 / Profiler 实测数字', () => {
    for (const [name, readme] of Object.entries(readmes)) {
      for (const hash of [
        '2c230211b246e7dd',
        'b41ecbe57118bd0b',
        '9fbc49542e7fe855',
        'ac1826c11c0c77ca',
        '3d6d9aa2f68791e4',
      ]) {
        expect({ name, hash, present: readme.includes(hash) }).toEqual({ name, hash, present: true });
      }
      for (const expected of ['versionDelta', 'uploadDeltas', '0.002', '0.1', '120']) {
        expect({ name, expected, present: readme.includes(expected) }).toEqual({ name, expected, present: true });
      }
    }
  });

  test('README 记录运行命令、check-json 自检与驱动 CLI 开关；示例 README 记录浏览器 Demo 用法', () => {
    for (const [name, readme] of Object.entries(readmes)) {
      expect({ name, hasRun: readme.includes('bun run tools/spikes/environment-demo/run.ts') }).toEqual({ name, hasRun: true });
    }
    const spike = readmes.spike;
    for (const expected of ['check-json.ts', '--json', '--out', '--headless=true|false', '--keep-temp', '--help', 'CHROME_PATH']) {
      expect(spike).toContain(expected);
    }
    const example = readmes.example;
    for (const expected of ['environment-surface.wgsl', 'EnvironmentSurfaceRenderer', 'EnvironmentUniformBuffer', 'day-clear', 'night-clear']) {
      expect(example).toContain(expected);
    }
  });
});
