/**
 * RPG Visual Demo spike — 静态契约测试（不启动 Chrome / 不需要 GPU）。
 *
 * 覆盖：
 * - 示例 / 驱动 / 校验器 / README 文件齐全；无 package.json、无第三方依赖导入；
 * - 示例与 tools 源码中无手写 GLSL / WGSL 字面量、无运行时转译、无按后端名分支；
 * - 驱动 Chrome flags / CLI / 信号与清理 / 临时目录约束 / CDP 轮询；
 * - 页面标记（navigator.gpu 真实设备、双后端、rpg 业务、tilemap、SpriteBatch/SpriteAnimation、
 *   text atlas/layout/Typewriter、RenderGraph 两 Pass、readPixels/compare/hash、截图、清理、
 *   6 个阶段、控制 API）；
 * - ASCII-only 限制与无本机敏感路径；
 * - README 证据等级 2、2026-12-16 实测结果、6 阶段 hash / 阶段差 / 限制声明；
 * - `validateRpgDemoPageResult` / `validateRpgDemoReport` 正例、负例与 `runSelfTest`；
 * - `parseDriverOptions` CLI 解析。
 *
 * 真实浏览器 / 双后端像素对比由 `bun run tools/spikes/rpg-demo/run.ts` 负责。
 */

import { describe, expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createRpgDemoPageFixture,
  createRpgDemoReportFixture,
  runSelfTest,
  validateRpgDemoPageResult,
  validateRpgDemoReport,
} from '../tools/spikes/rpg-demo/check-json';
import { parseDriverOptions } from '../tools/spikes/rpg-demo/run';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const EXAMPLE_DIR = join(REPO_ROOT, 'examples', 'rpg-demo');
const SPIKE_DIR = join(REPO_ROOT, 'tools', 'spikes', 'rpg-demo');
const EXAMPLE_MAIN = join(EXAMPLE_DIR, 'main.ts');
const EXAMPLE_HTML = join(EXAMPLE_DIR, 'index.html');
const EXAMPLE_README = join(EXAMPLE_DIR, 'README.md');
const RUN_TS = join(SPIKE_DIR, 'run.ts');
const CHECK_JSON_TS = join(SPIKE_DIR, 'check-json.ts');
const SPIKE_README = join(SPIKE_DIR, 'README.md');

const STAGE_NAMES = ['world', 'walk', 'dialogue-partial', 'dialogue-full', 'combat', 'reward'] as const;
const STAGE_HASHES = [
  'd2a80097bebff63c',
  '670a5478f3fceba0',
  '197c4d9bc1a061cd',
  '90a6c54d72e33bf2',
  'eee014c873498ca8',
  '288f216cd79fa506',
] as const;

function read(path: string): string {
  return readFileSync(path, 'utf8');
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`expected record, got ${typeof value}`);
  }
  return value as Record<string, unknown>;
}

function stripCommentsAndStrings(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\/\/[^\n]*/g, ' ')
    .replace(/'(?:\\.|[^'\\])*'/g, "''")
    .replace(/"(?:\\.|[^"\\])*"/g, '""')
    .replace(/`(?:\\.|[^`\\])*`/g, '``');
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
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

const ALLOWED_EXAMPLE_SPECIFIERS = new Set([
  '@ventogame/graphics',
  '@ventogame/renderer-2d',
  '@ventogame/renderer-tilemap',
  '@ventogame/text',
  '@ventogame/rpg',
]);

function isAllowedToolSpecifier(specifier: string): boolean {
  return specifier.startsWith('node:') || specifier.startsWith('./') || specifier.startsWith('../');
}

function setAt(root: Record<string, unknown>, path: readonly (string | number)[], value: unknown): void {
  let current: unknown = root;
  for (let index = 0; index < path.length - 1; index += 1) {
    const key = path[index]!;
    current = typeof key === 'number' ? (current as unknown[])[key] : (current as Record<string, unknown>)[key];
  }
  const last = path[path.length - 1]!;
  if (typeof last === 'number') (current as unknown[])[last] = value;
  else (current as Record<string, unknown>)[last] = value;
}

describe('rpg-demo 静态契约 — 文件与零第三方依赖', () => {
  test('示例、驱动、校验器、README 全部存在且非空', () => {
    for (const path of [EXAMPLE_MAIN, EXAMPLE_HTML, EXAMPLE_README, RUN_TS, CHECK_JSON_TS, SPIKE_README]) {
      expect(existsSync(path)).toBe(true);
      expect(read(path).trim().length).toBeGreaterThan(200);
    }
  });

  test('examples/rpg-demo 与 tools/spikes/rpg-demo 没有 package.json，且示例无 shaders/** 新增文件', () => {
    expect(existsSync(join(EXAMPLE_DIR, 'package.json'))).toBe(false);
    expect(existsSync(join(SPIKE_DIR, 'package.json'))).toBe(false);
    expect(readdirSync(EXAMPLE_DIR).filter((name) => name.endsWith('.wgsl') || name.endsWith('.glsl'))).toEqual([]);
    expect(existsSync(join(EXAMPLE_DIR, 'shaders'))).toBe(false);
  });

  test('示例只导入允许的 @ventogame/* 包，tools 只导入 node: / 相对路径', () => {
    for (const specifier of importSpecifiers(read(EXAMPLE_MAIN))) {
      expect(ALLOWED_EXAMPLE_SPECIFIERS.has(specifier)).toBe(true);
    }
    for (const file of [RUN_TS, CHECK_JSON_TS]) {
      for (const specifier of importSpecifiers(read(file))) {
        expect(isAllowedToolSpecifier(specifier)).toBe(true);
      }
    }
    expect(/from\s+['"](?!node:|\.\.?\/)/.test(read(RUN_TS))).toBe(false);
    expect(/from\s+['"](?!node:|\.\.?\/)/.test(read(CHECK_JSON_TS))).toBe(false);
  });

  test('示例与 tools 源码不含本机敏感路径', () => {
    for (const path of [EXAMPLE_MAIN, EXAMPLE_HTML, RUN_TS, CHECK_JSON_TS, EXAMPLE_README, SPIKE_README]) {
      const source = read(path);
      expect(source.includes('/Users/')).toBe(false);
      expect(source.includes('/home/')).toBe(false);
      expect(source.includes('/private/var/')).toBe(false);
      expect(source.includes('C:\\Users')).toBe(false);
    }
  });
});

describe('rpg-demo 静态契约 — 无手写着色器 / 无运行时转译 / 无后端分支', () => {
  test('example main.ts 不含手写 GLSL / WGSL 字面量与着色器源码标记', () => {
    const main = read(EXAMPLE_MAIN);
    for (const pattern of [
      /#version\s+300\s+es/,
      /gl_Position/,
      /gl_FragColor/,
      /@vertex/,
      /@fragment/,
      /\bfn\s+vs_main\b/,
      /\bfn\s+fs_main\b/,
      /textureSample\s*\(/,
      /@group\s*\(/,
      /@binding\s*\(/,
    ]) {
      expect(pattern.test(main)).toBe(false);
    }
    const code = stripCommentsAndStrings(main);
    expect(code).not.toMatch(/\bnaga\b/i);
    expect(code).not.toMatch(/\bglslang\b/i);
    expect(code).not.toMatch(/\btranspile\b/i);
  });

  test('WGSL / GLSL 只通过 bundle-time define 注入，并使用官方 Loader API 与语言变体', () => {
    const main = read(EXAMPLE_MAIN);
    expect(main).toContain('__VENTO_SPRITE_SHADER__');
    expect(main).toContain('__VENTO_SPRITE_WGSL__');
    expect(main).toContain('declare const __VENTO_SPRITE_SHADER__');
    expect(main).toContain('declare const __VENTO_SPRITE_WGSL__');
    expect(main).toContain('spriteBatchShaderFromGenerated');
    expect(main).toContain('spriteBatchShaderFromWgsl');
    expect(main).toContain('assets/shaders/sprite-batch.wgsl');
    const run = read(RUN_TS);
    expect(run).toContain('buildEngineShaders');
    expect(run).toContain('sprite-batch.vertex.webgl2.glsl');
    expect(run).toContain('sprite-batch.fragment.webgl2.glsl');
    expect(run).toContain('sprite-batch.webgl2.meta.json');
    expect(run).toContain('sprite-batch.wgsl');
    expect(run).toContain('__VENTO_SPRITE_SHADER__');
    expect(run).toContain('__VENTO_SPRITE_WGSL__');
  });

  test('tools 不含 naga 转译实现（只调用构建期 buildEngineShaders）；页面无 glslang / 运行时转译', () => {
    for (const path of [RUN_TS, CHECK_JSON_TS]) {
      const code = stripCommentsAndStrings(read(path));
      expect(/\bglslang\b/i.test(code)).toBe(false);
      expect(/\bnaga\b/i.test(code)).toBe(false);
      expect(/\btranspile\b/i.test(code)).toBe(false);
    }
    const main = read(EXAMPLE_MAIN);
    expect(/WebGL2GraphicsDevice/.test(main)).toBe(true);
    expect(/WebGPUDevice/.test(main)).toBe(true);
  });

  test('不存在按后端名选择渲染路径的 backend 分支', () => {
    const main = read(EXAMPLE_MAIN);
    expect(/\.backend\s*(?:===|!==|==|!=)/.test(main)).toBe(false);
    expect(/switch\s*\([^)]*\bbackend\b/.test(main)).toBe(false);
    expect(/if\s*\([^)]*\bbackend\s*(?:===|!==|==|!=)/.test(main)).toBe(false);
    expect(/backend\s*['"]?\]?\s*\?/.test(main)).toBe(false);
    // The only backend-specific value passed anywhere is the shader variant, chosen at the
    // two createBackendRuntime call sites (WebGPU: wgslShader, WebGL2: glShader).
    expect(main).toContain("createBackendRuntime('webgpu', webgpuDevice, wgslShader");
    expect(main).toContain("createBackendRuntime('webgl2', glDevice, glShader");
  });

  test('示例只使用 ASCII 显示文案（不含 CJK 字符），面向内置 5×7 字体', () => {
    const main = read(EXAMPLE_MAIN);
    expect(/[\u4e00-\u9fff]/.test(main)).toBe(false);
    for (const text of [
      'Elder: Bandits stole our herbs and block the east road. Will you help?',
      'Elder: Will you clear the east road and bring back peace?',
      '1. Accept   2. Decline',
      'Victory! +',
    ]) {
      expect(main).toContain(text);
    }
    // Combat log / reward panel strings are assembled at runtime from rpg defs + outcome events.
    for (const fragment of [' used ', '! -', ' HP', 'Got ', 'Iron Sword', 'Healing Salve', 'Quest: ']) {
      expect(main).toContain(fragment);
    }
  });
});

describe('rpg-demo 静态契约 — 驱动与页面标记', () => {
  test('驱动包含真实 WebGPU Chrome flags、CDP 轮询、零依赖服务与清理', () => {
    const run = read(RUN_TS);
    expect(run).toContain('--headless=new');
    expect(run).toContain('--enable-unsafe-webgpu');
    expect(run).toContain('--remote-debugging-port=0');
    expect(run).toContain('DevToolsActivePort');
    expect(run).toContain('/json/list');
    expect(run).toContain('Runtime.enable');
    expect(run).toContain('Runtime.evaluate');
    expect(run).toContain('window.__ventoRpgDemoResult__');
    expect(run).toContain('validateRpgDemoPageResult');
    expect(run).toContain('validateRpgDemoReport');
    expect(run).toContain('Bun.build');
    expect(run).toContain('Bun.serve');
    expect(run).toContain('127.0.0.1');
    expect(run).toContain('vento-rpg-demo-');
    expect(run).toContain('rmSync');
    expect(run).toContain('SIGINT');
    expect(run).toContain('SIGTERM');
    expect(run).toContain('CHROME_PATH');
    expect(run).toContain('CHROME_FLAGS');
    expect(run).toContain('import.meta.main');
    // No literal --disable-gpu flag passed to Chrome.
    const flagLines = run
      .split('\n')
      .filter((line) => line.includes("'--disable-gpu") || line.includes('"--disable-gpu'));
    expect(flagLines).toEqual([]);
  });

  test('驱动支持全部 CLI 选项，--json 只输出单个 JSON 对象且摘要写 stderr', () => {
    const run = read(RUN_TS);
    for (const option of ['--json', '--out', '--headless', '--keep-temp', '--help']) {
      expect(run).toContain(option);
    }
    expect(run).toContain("PAGE_TIMEOUT_MS = 90_000");
    expect(run).toContain('emitJsonReport');
    expect(run).toContain('console.error(line)');
    expect(run).toContain("evidence level 2");
    expect(run).toContain('NOT WeChat MiniGame WebGPU / Android WebView / iOS / real-device validation');
    expect(run).toContain('headless-browser-dual-backend');
  });

  test('校验器导出 validate 函数、fixture、runSelfTest，并支持 --self-test / --report / spawn', () => {
    const check = read(CHECK_JSON_TS);
    expect(check).toContain('export function validateRpgDemoPageResult');
    expect(check).toContain('export function validateRpgDemoReport');
    expect(check).toContain('export function runSelfTest');
    expect(check).toContain('export function createRpgDemoPageFixture');
    expect(check).toContain('export function createRpgDemoReportFixture');
    expect(check).toContain('--self-test');
    expect(check).toContain('--report');
    expect(check).toContain("Bun.spawn([process.execPath, 'run', RUN_TS_FILE, ...args, '--json']");
    expect(check).toContain('json ok (ok=');
    expect(check).toContain('headless-browser-dual-backend');
  });

  test('index.html：可见 320×180 WebGPU 画布 + 隐藏 WebGL2 参考画布 + main.js', () => {
    const html = read(EXAMPLE_HTML);
    expect(html).toContain('id="game-canvas"');
    expect(html).toContain('id="webgl2-canvas"');
    expect(html).toContain('width="320"');
    expect(html).toContain('height="180"');
    expect(html).toContain('width: 640px');
    expect(html).toContain('height: 360px');
    expect(html).toContain('image-rendering: pixelated');
    expect(html).toContain('left: -10000px');
    expect(html).toContain('<script src="./main.js"></script>');
    expect(html).toContain('aria-hidden="true"');
  });

  test('main.ts 包含真实双后端设备 / 资源 / 原生桥接标记', () => {
    const main = read(EXAMPLE_MAIN);
    for (const marker of [
      'requestAdapter',
      'requestDevice',
      "getContext('webgpu')",
      'configure(',
      'rgba8unorm',
      "alphaMode: 'opaque'",
      'WebGPUTextureUsage.RENDER_ATTACHMENT | WebGPUTextureUsage.COPY_SRC',
      'addEventListener?.(\'uncapturederror\'',
      'pushErrorScope',
      'popErrorScope',
      'raw.lost',
      "raw.addEventListener?.('uncapturederror'",
      "getContext('webgl2'",
      'preserveDrawingBuffer: true',
      'new WebGPUDevice',
      'new WebGL2GraphicsDevice',
      'new WebGPUScreenProvider'.replace('new WebGPUScreenProvider', 'WebGPUScreenProvider'),
      'raw.destroy',
      'unconfigure',
    ]) {
      expect(main).toContain(marker);
    }
  });

  test('main.ts 包含 RPG / tilemap / SpriteBatch / SpriteAnimation / text / RenderGraph / 像素对比 / 截图标记', () => {
    const main = read(EXAMPLE_MAIN);
    for (const marker of [
      'createWuxiaSampleDefs',
      'new RpgGame',
      'WUXIA_SAMPLE_POINTS',
      'findPath(',
      'moveTo(',
      'interact(',
      'advanceDialogue(',
      'chooseDialogue(',
      'skipDialogue(',
      'combatAction(',
      'performEnemyAction(',
      'endCombat()',
      'drawTileMap',
      'buildTileMapSprites',
      'atlasPixelsToUvRect',
      'gridToWorld(',
      'new SpriteBatch',
      'new SpriteAnimation',
      'toSprite(',
      'new OrthographicCamera2D',
      'buildGlyphAtlas',
      'uploadFontAtlas',
      'layoutText(',
      'new Typewriter',
      'addTextToBatch',
      'new RenderGraph',
      "name: PASS_NAMES[0]",
      "name: PASS_NAMES[1]",
      'colorTexture',
      'compareRgbaImages',
      'hashRgbaImage',
      'readPixelsAsync',
      'readPixels(',
      'captureScreenshotAsync',
      'toDataURL',
      'decodePngPixels',
      'getImageData',
      'createImageBitmap',
      'advance(deltaMs',
      'runSequence',
      'renderStage',
      'window',
    ]) {
      expect(main).toContain(marker);
    }
    expect(main).toContain('__ventoRpgDemoResult__');
    expect(main).toContain('__ventoRpgDemo');
    expect(main).toContain('__ventoRpgDemoError');
  });

  test('main.ts 包含 6 个阶段、阈值、清理与诊断标记', () => {
    const main = read(EXAMPLE_MAIN);
    for (const stage of STAGE_NAMES) {
      expect(main).toContain(`'${stage}'`);
    }
    expect(main).toContain('DUAL_BACKEND_TOLERANCE = 0');
    expect(main).toContain('STAGE_DIFF_MIN_MISMATCH_PIXELS = 500');
    expect(main).toContain('STAGE_DIFF_MIN_MAX_CHANNEL_DELTA = 16');
    expect(main).toContain('STAGE_NAMES.map');
    expect(main).toContain('mismatchPixels');
    expect(main).toContain('maxChannelDelta');
    expect(main).toContain('mismatchRatio');
    expect(main).toContain('destroyedCount');
    expect(main).toContain('idempotentDispose');
    expect(main).toContain('batchesDisposed');
    expect(main).toContain('fontAtlasesDisposed');
    expect(main).toContain('screenTargetsDestroyed');
    expect(main).toContain('uncapturedErrors');
    expect(main).toContain('deviceLostBeforeCleanup');
    expect(main).toContain('glErrors');
    expect(main).toContain('runtimeErrors');
    expect(main).toContain('NOT a device performance baseline');
    expect(main).toContain('checkGlyphMask');
    expect(main).toContain('flippedMismatches');
    expect(main).toContain('evaluateTileLandmarks');
    expect(main).toContain('verifyBusinessSemanticsPreserved');
    expect(main).toContain('interpolateGridPath');
    expect(main).toContain('perf.now()');
  });

  test('main.ts 的 stage 列表 / 阶段说明 / 显示文本与文档一致', () => {
    const main = read(EXAMPLE_MAIN);
    expect(main).toContain("  'world',\n  'walk',\n  'dialogue-partial',\n  'dialogue-full',\n  'combat',\n  'reward',");
    for (const hashLike of ['d2a80097bebff63c', '670a5478f3fceba0']) {
      // hashes are runtime-computed, never hardcoded in the page
      expect(main.includes(hashLike)).toBe(false);
    }
    for (const text of ['Hero', 'Elder', 'Bandit', 'Herbalist', 'village-elder', 'bandit-camp']) {
      expect(main).toContain(text);
    }
  });
});

describe('rpg-demo 静态契约 — README 证据与实测数字', () => {
  test('两份 README 记录证据等级 2、2026-12-16 实测、双后端与未覆盖范围', () => {
    for (const path of [EXAMPLE_README, SPIKE_README]) {
      const readme = read(path);
      expect(readme).toContain('2026-12-16');
      expect(readme).toContain('证据等级 2');
      expect(readme).toContain('Google Chrome 159.0.8154.59');
      expect(readme).toContain('apple');
      expect(readme).toContain('metal-3');
      expect(readme).toContain('WebKit WebGL');
      expect(readme).toContain('WeChat');
      expect(readme).toContain('Android WebView');
      expect(readme).toContain('iOS');
      expect(readme).toContain('真机');
      expect(readme).toContain('headless-browser-dual-backend');
      expect(readme).toContain('tolerance 0');
      expect(readme).toContain('41/41');
    }
  });

  test('README 中的 6 阶段 hash / 差异数字与实际运行时一致', () => {
    for (const path of [EXAMPLE_README, SPIKE_README]) {
      const readme = read(path);
      for (const hash of STAGE_HASHES) expect(readme).toContain(hash);
      for (const stage of STAGE_NAMES) expect(readme).toContain(stage);
      expect(readme).toContain('727');
      expect(readme).toContain('897');
      expect(readme).toContain('11498');
      expect(readme).toContain('3464');
      expect(readme).toContain('3339');
      expect(readme).toContain('235');
      expect(readme).toContain('500');
      expect(readme).toContain('mismatchPixels: 0');
      expect(readme).toContain('maxChannelDelta: 0');
    }
  });

  test('README 如实声明限制：ASCII-only、程序化占位美术、非性能基线、未修改包源码', () => {
    const example = read(EXAMPLE_README);
    const spike = read(SPIKE_README);
    expect(example).toContain('仅支持 ASCII 点阵字体');
    expect(example).toContain('不支持中文/Unicode 渲染');
    expect(example).toContain('程序化占位美术');
    expect(example).toContain('不是任何设备性能基线');
    expect(example).toContain('仅本机 headless Chrome');
    expect(spike).toContain('ASCII-only');
    expect(spike).toContain('程序化占位美术');
    expect(spike).toContain('NOT a device performance baseline');
    expect(spike).toContain('未修改 `@ventogame/text` / `renderer-tilemap` / `renderer-2d` 源码');
    expect(spike).toContain('未新增 WGSL/GLSL 文件');
  });

  test('README 记录动画 / 打字机 / RPG / 截图 / 清理实测细节', () => {
    for (const path of [EXAMPLE_README, SPIKE_README]) {
      const readme = read(path);
      expect(readme).toContain('Typewriter');
      expect(readme).toContain('21/70');
      expect(readme).toContain('57/57');
      expect(readme).toContain('framesVisited');
      expect(readme).toContain('bandit-trouble');
      expect(readme).toContain('+50 EXP');
      expect(readme).toContain('Iron Sword x1');
      expect(readme).toContain('Healing Salve x2');
      expect(readme).toContain('destroyedCount: 14');
      expect(readme).toContain('mismatchPixels: 0');
    }
  });
});

describe('rpg-demo — parseDriverOptions', () => {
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
    expect(parseDriverOptions(['--json', '--out', '/tmp/a.json', '--keep-temp'])).toEqual({
      json: true,
      out: '/tmp/a.json',
      headless: true,
      keepTemp: true,
      help: false,
    });
    expect(parseDriverOptions(['--out=/tmp/b.json', '--headless=false', '--json'])).toEqual({
      json: true,
      out: '/tmp/b.json',
      headless: false,
      keepTemp: false,
      help: false,
    });
    expect(parseDriverOptions(['--headless', '--help'])).toEqual({
      json: false,
      out: null,
      headless: true,
      keepTemp: false,
      help: true,
    });
    expect(parseDriverOptions(['-h']).help).toBe(true);
  });

  test('非法参数抛错：未知参数、缺失 --out、空 --out=、非法 --headless 值', () => {
    expect(() => parseDriverOptions(['--unknown'])).toThrow(/Unknown argument/);
    expect(() => parseDriverOptions(['--out'])).toThrow(/--out requires a file path/);
    expect(() => parseDriverOptions(['--out', '--json'])).toThrow(/--out requires a file path/);
    expect(() => parseDriverOptions(['--out='])).toThrow(/--out requires a file path/);
    expect(() => parseDriverOptions(['--headless=maybe'])).toThrow(/Invalid --headless value/);
  });
});

describe('rpg-demo — validateRpgDemoPageResult 正负例', () => {
  test('合法成功页面 fixture 通过校验', () => {
    const result = validateRpgDemoPageResult(createRpgDemoPageFixture());
    expect(result.errors).toEqual([]);
    expect(result.valid).toBe(true);
  });

  test('合法失败页面结果（ok=false + error）通过校验', () => {
    const page = clone(createRpgDemoPageFixture());
    page['ok'] = false;
    page['error'] = 'fatal: fixture';
    expect(validateRpgDemoPageResult(page).valid).toBe(true);
    const noError = clone(page);
    delete noError['error'];
    expect(validateRpgDemoPageResult(noError).valid).toBe(false);
  });

  const pageMutations: Array<[string, (page: Record<string, unknown>) => void]> = [
    ['stage mismatch pixels > 0 at tolerance 0', (page) => setAt(page, ['stages', 1, 'comparison', 'mismatchPixels'], 5)],
    ['stage tolerance 2', (page) => setAt(page, ['stages', 1, 'comparison', 'tolerance'], 2)],
    ['stage maxChannelDelta 3', (page) => setAt(page, ['stages', 0, 'comparison', 'maxChannelDelta'], 3)],
    ['stage expectedHash mismatch', (page) => setAt(page, ['stages', 2, 'comparison', 'expectedHash'], 'ffffffffffffffff')],
    ['missing stage', (page) => (page['stages'] as unknown[]).pop()],
    ['duplicate stage hash', (page) => {
      const first = record((page['stages'] as unknown[])[0] as Record<string, unknown>);
      const firstHash = record(first['webgpu'])['hash'];
      setAt(page, ['stages', 1, 'webgpu', 'hash'], firstHash);
      setAt(page, ['stages', 1, 'webgl2', 'hash'], firstHash);
      setAt(page, ['stages', 1, 'comparison', 'actualHash'], firstHash);
      setAt(page, ['stages', 1, 'comparison', 'expectedHash'], firstHash);
      setAt(page, ['stages', 1, 'presentComparison', 'actualHash'], firstHash);
      setAt(page, ['stages', 1, 'presentComparison', 'expectedHash'], firstHash);
    }],
    ['stage statsValid false', (page) => setAt(page, ['stages', 3, 'statsValid'], false)],
    ['stage graph skipped', (page) => setAt(page, ['stages', 4, 'webgpu', 'graph', 'skipped'], ['x'])],
    ['stage present drawCalls 2', (page) => setAt(page, ['stages', 0, 'webgpu', 'presentStats', 'drawCalls'], 2)],
    ['stage tile culled > 0', (page) => setAt(page, ['stages', 0, 'webgl2', 'tileStats', 'culledTiles'], 1)],
    ['world hud wrong', (page) => setAt(page, ['stages', 0, 'state', 'hud', 'line1'], 'HP 1/1')],
    ['world tile landmark mismatch', (page) => setAt(page, ['stages', 0, 'tileLandmarks', 'webgpu', 'samples', 'water.top-wave', 'matches'], false)],
    ['walk frame wrong', (page) => setAt(page, ['stages', 1, 'state', 'hero', 'anim', 'frameIndex'], 0)],
    ['walk grid wrong', (page) => setAt(page, ['stages', 1, 'state', 'walk', 'grid', 'x'], 4)],
    ['dialogue-partial visibleChars wrong', (page) => setAt(page, ['stages', 2, 'state', 'typewriter', 'visibleChars'], 22)],
    ['dialogue-partial glyph mismatch', (page) => setAt(page, ['stages', 2, 'textOrientation', 'webgpu', 'mismatches'], 1)],
    ['dialogue-partial flipped mismatches 0', (page) => setAt(page, ['stages', 2, 'textOrientation', 'webgl2', 'flippedMismatches'], 0)],
    ['dialogue-full choice wrong', (page) => setAt(page, ['stages', 3, 'state', 'rpgDialogue', 'choices', 1, 'text'], 'Nope')],
    ['dialogue-full main lines wrong', (page) => setAt(page, ['stages', 3, 'state', 'dialoguePanel', 'mainLines'], 1)],
    ['combat bandit hp wrong', (page) => setAt(page, ['stages', 4, 'state', 'combat', 'bandit', 'hp'], 13)],
    ['combat log line wrong', (page) => setAt(page, ['stages', 4, 'state', 'combat', 'logLine'], 'Bandit attacks.')],
    ['reward items line wrong', (page) => setAt(page, ['stages', 5, 'state', 'rewardPanel', 'itemsLine'], 'Got nothing')],
    ['reward characters count wrong', (page) => setAt(page, ['stages', 5, 'expected', 'characters'], 4)],
    ['stageDifferences threshold too high', (page) => setAt(page, ['stageDifferences', 'thresholds', 'minMismatchPixels'], 1000)],
    ['stageDifferences allPairsDiffer false', (page) => setAt(page, ['stageDifferences', 'allPairsDiffer'], false)],
    ['stageDifferences missing pair', (page) => {
      const diffs = record(page['stageDifferences']);
      diffs['pairs'] = (diffs['pairs'] as unknown[]).slice(0, 14);
    }],
    ['animation framesVisited missing frame', (page) => setAt(page, ['animation', 'heroWalk', 'framesVisited'], [0, 1, 2])],
    ['animation stage tick wrong', (page) => setAt(page, ['animation', 'heroWalk', 'stageTickRecord', 'frameIndex'], 0)],
    ['typewriter partial count wrong', (page) => setAt(page, ['typewriter', 'partial', 'visibleChars'], 30)],
    ['typewriter control traces differ', (page) => setAt(page, ['typewriter', 'control', 'traceB', 2], 40)],
    ['typewriter glyph counts equal', (page) => setAt(page, ['typewriter', 'partial', 'glyphs'], 47)],
    ['rpg rounds wrong', (page) => setAt(page, ['rpg', 'combat', 'rounds'], 5)],
    ['rpg rewards exp wrong', (page) => setAt(page, ['rpg', 'rewards', 'exp'], 60)],
    ['rpg hero damage sum wrong', (page) => setAt(page, ['rpg', 'combat', 'heroDamageDealt'], [12, 8, 8, 4])],
    ['rpg final gold wrong', (page) => setAt(page, ['rpg', 'player', 'gold'], 30)],
    ['rpg quest progress wrong', (page) => setAt(page, ['rpg', 'quest', 'progress', 'defeat-bandit'], 0)],
    ['rpg chosen choice wrong', (page) => setAt(page, ['rpg', 'dialogue', 'chosen', 'choiceId'], 'decline')],
    ['rpg dialogue flag met_elder missing', (page) => setAt(page, ['rpg', 'dialogue', 'dialogueVariables', 'flags', 'met_elder'], false)],
    ['rpg exploration steps wrong', (page) => setAt(page, ['rpg', 'exploration', 'moveToElder', 'steps'], 5)],
    ['screenshot canvas mismatch', (page) => setAt(page, ['screenshot', 'canvasToDataURL', 'decodedPixelsMatch'], false)],
    ['screenshot offscreen mismatch', (page) => setAt(page, ['screenshot', 'offscreenPng', 'mismatchPixels'], 4)],
    ['cleanup destroy errors', (page) => setAt(page, ['cleanup', 'destroyErrors'], ['boom'])],
    ['cleanup destroyedCount wrong', (page) => setAt(page, ['cleanup', 'destroyedCount'], 10)],
    ['cleanup idempotent false', (page) => setAt(page, ['cleanup', 'idempotentDispose'], false)],
    ['diagnostics uncaptured error', (page) => setAt(page, ['diagnostics', 'uncapturedErrors'], ['GPU boom'])],
    ['diagnostics errorScope error', (page) => setAt(page, ['diagnostics', 'errorScope', 'error'], 'Validation')],
    ['diagnostics deviceLost set', (page) => setAt(page, ['diagnostics', 'deviceLostBeforeCleanup'], { reason: 'lost' })],
    ['profile note missing disclaimer', (page) => setAt(page, ['profile', 'note'], 'fast')],
    ['font atlas characters wrong', (page) => setAt(page, ['atlases', 'fontAtlas', 'characters'], 94)],
    ['tile projection mismatch', (page) => setAt(page, ['tiles', 'projectionMismatches'], 1)],
    ['shader glsl language wrong', (page) => setAt(page, ['shader', 'glsl', 'language'], 'glsl-es-100')],
    ['check pass false', (page) => setAt(page, ['checks', 0, 'pass'], false)],
    ['checks duplicate id', (page) => {
      const checks = page['checks'] as Record<string, unknown>[];
      checks.push({ ...checks[0]! });
    }],
    ['checks missing required id', (page) => {
      page['checks'] = (page['checks'] as Record<string, unknown>[]).filter((check) => check['id'] !== 'cleanup.resources');
    }],
  ];

  for (const [label, mutate] of pageMutations) {
    test(`页面负例：${label}`, () => {
      const page = clone(createRpgDemoPageFixture());
      mutate(page);
      const result = validateRpgDemoPageResult(page);
      expect(result.valid).toBe(false);
      expect(result.errors.length).toBeGreaterThan(0);
    });
  }
});

describe('rpg-demo — validateRpgDemoReport 正负例', () => {
  test('合法成功报告通过校验（含 exitCode 匹配）', () => {
    const report = createRpgDemoReportFixture();
    expect(validateRpgDemoReport(report, 0).errors).toEqual([]);
    expect(validateRpgDemoReport(report, 0).valid).toBe(true);
  });

  test('exitCode 参数与报告 exitCode 不一致时失败', () => {
    expect(validateRpgDemoReport(createRpgDemoReportFixture(), 1).valid).toBe(false);
  });

  test('合法失败报告通过校验（ok=false + error + 非零 exitCode）', () => {
    const report = clone(createRpgDemoReportFixture());
    report['ok'] = false;
    report['exitCode'] = 1;
    report['error'] = 'browser failed';
    expect(validateRpgDemoReport(report, 1).valid).toBe(true);
    expect(validateRpgDemoReport(report, 0).valid).toBe(false);
    delete report['error'];
    expect(validateRpgDemoReport(report, 1).valid).toBe(false);
  });

  const reportMutations: Array<[string, (report: Record<string, unknown>) => void]> = [
    ['spike wrong', (report) => setAt(report, ['spike'], 'other-demo')],
    ['evidenceLevel wrong', (report) => setAt(report, ['evidenceLevel'], 'level-1')],
    ['ok true exitCode 1', (report) => setAt(report, ['exitCode'], 1)],
    ['ok true with error', (report) => setAt(report, ['error'], 'x')],
    ['top-level page duplicate', (report) => setAt(report, ['page'], { ok: true })],
    ['missing runtime', (report) => {
      delete report['runtime'];
    }],
    ['missing browser', (report) => {
      delete report['browser'];
    }],
    ['chrome flags disable gpu', (report) => (report['chromeFlags'] as string[]).push('--disable-gpu')],
    ['chrome flags missing webgpu', (report) => {
      report['chromeFlags'] = (report['chromeFlags'] as string[]).filter((flag) => flag !== '--enable-unsafe-webgpu');
    }],
    ['pageUrl not local', (report) => setAt(report, ['pageUrl'], 'https://example.com/')],
    ['shader artifacts incomplete', (report) => setAt(report, ['shaderArtifacts', 'allPresent'], false)],
    ['shader artifacts files empty', (report) => setAt(report, ['shaderArtifacts', 'files'], [])],
    ['bundleBytes zero', (report) => setAt(report, ['bundleBytes'], 0)],
    ['summary stagesPassed wrong', (report) => setAt(report, ['summary', 'stagesPassed'], 5)],
    ['summary checksPassed wrong', (report) => setAt(report, ['summary', 'checksPassed'], 1)],
    ['summary diagnosticsEmpty false', (report) => setAt(report, ['summary', 'diagnosticsEmpty'], false)],
    ['summary wgslAssetHashMatch false', (report) => setAt(report, ['summary', 'wgslAssetHashMatch'], false)],
    ['summary allStagePairsDiffer false', (report) => setAt(report, ['summary', 'allStagePairsDiffer'], false)],
    ['summary min diff mismatch', (report) => setAt(report, ['summary', 'minStageDiffMismatchPixels'], 1)],
    ['diagnostics non-empty', (report) => setAt(report, ['diagnostics'], ['something'])],
    ['pageDiagnostics exceptions', (report) => setAt(report, ['pageDiagnostics', 'exceptions'], ['TypeError'])],
    ['pageDiagnostics wgslAssetHashMatch false', (report) => setAt(report, ['pageDiagnostics', 'wgslAssetHashMatch'], false)],
    ['pageDiagnostics page uncapturedErrors', (report) => setAt(report, ['pageDiagnostics', 'page', 'uncapturedErrors'], ['boom'])],
    ['pageDiagnostics page errorScope error', (report) => setAt(report, ['pageDiagnostics', 'page', 'errorScope', 'error'], 'Validation')],
    ['stage mismatch pixels > 0', (report) => setAt(report, ['stages', 0, 'comparison', 'mismatchPixels'], 1)],
    ['stage duplicate hash', (report) => {
      const first = record((report['stages'] as unknown[])[0] as Record<string, unknown>);
      const firstHash = record(first['webgpu'])['hash'];
      setAt(report, ['stages', 1, 'webgpu', 'hash'], firstHash);
      setAt(report, ['stages', 1, 'webgl2', 'hash'], firstHash);
      setAt(report, ['stages', 1, 'comparison', 'actualHash'], firstHash);
      setAt(report, ['stages', 1, 'comparison', 'expectedHash'], firstHash);
      setAt(report, ['stages', 1, 'presentComparison', 'actualHash'], firstHash);
      setAt(report, ['stages', 1, 'presentComparison', 'expectedHash'], firstHash);
    }],
    ['check failed', (report) => setAt(report, ['checks', 0, 'pass'], false)],
    ['checks dup', (report) => {
      const checks = report['checks'] as Record<string, unknown>[];
      checks.push({ ...checks[0]! });
    }],
    ['cleanup destroyedCount', (report) => setAt(report, ['cleanup', 'destroyedCount'], 1)],
    ['screenshot mismatch', (report) => setAt(report, ['screenshot', 'offscreenPng', 'maxChannelDelta'], 1)],
    ['rpg rewards gold wrong', (report) => setAt(report, ['rpg', 'rewards', 'gold'], 10)],
    ['typewriter full incomplete', (report) => setAt(report, ['typewriter', 'full', 'isComplete'], false)],
    ['animation heroIdle frame same', (report) => setAt(report, ['animation', 'heroIdle', 'dialoguePartialFrame'], 0)],
    ['tempDir not matching prefix', (report) => setAt(report, ['tempDir'], '/tmp/other-dir')],
    ['profile framesRendered wrong', (report) => setAt(report, ['profile', 'framesRendered'], 10)],
  ];

  for (const [label, mutate] of reportMutations) {
    test(`报告负例：${label}`, () => {
      const report = clone(createRpgDemoReportFixture());
      mutate(report);
      const result = validateRpgDemoReport(report, 0);
      expect(result.valid).toBe(false);
      expect(result.errors.length).toBeGreaterThan(0);
    });
  }

  test('内部 runSelfTest 全部通过', () => {
    const result = runSelfTest();
    expect(result.failures).toEqual([]);
    expect(result.failed).toBe(0);
    expect(result.passed).toBeGreaterThanOrEqual(60);
  });
});
