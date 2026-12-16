#!/usr/bin/env bun
/**
 * VentoGame Environment Demo real-browser driver (spike, P3 acceptance slice).
 *
 * What this proves:
 *   A real Chromium running headless on THIS host (launch flag --enable-unsafe-webgpu)
 *   loads the Bun-bundled examples/environment-demo page. The page creates a real GPUDevice
 *   (WebGPUDevice boundary) and a real WebGL2 context (WebGL2GraphicsDevice), drives a real
 *   EnvironmentController + five VentoEnv-shaped presets (day-clear / night-clear / rain /
 *   fog / snow), renders the SAME deterministic 320×180 procedural map with three serial
 *   fullscreen passes (Sky clear → Surface alpha-load → Weather alpha-load) on both backends
 *   using one shared 96-byte EnvironmentUniforms UBO per backend, reads pixels via
 *   readPixelsAsync / readPixels, compares WebGPU vs WebGL2 with compareRgbaImages, renders
 *   a deterministic day→night transition (4×250ms), an idle loop (120 frames, no uploads)
 *   and records real Profiler counters (3 draws per frame, 0 scene-object iterations,
 *   uploadCount deltas == uniformVersion deltas). The driver:
 *     - builds engine shaders + examples/environment-demo/shaders/environment-surface.wgsl
 *       into a fresh temp directory (never relies on an existing dist/),
 *     - bundles examples/environment-demo/main.ts with define-injected shader assets,
 *     - serves it locally and drives Chrome with zero npm dependencies (CDP over Bun's
 *       built-in WebSocket + fetch),
 *     - validates the page result + top-level JSON report contract.
 *
 * What this does NOT prove:
 *   WeChat MiniGame / Android WebView / iOS / real devices, real art assets, GPU-instanced
 *   weather particles, real audio playback, or performance baselines. Evidence level 2 =
 *   real headless Chrome WebGPU + real WebGL2 on this host. See README.md.
 *
 * Usage:
 *   bun run tools/spikes/environment-demo/run.ts [--json] [--out <file>] [--headless=true|false] [--keep-temp]
 *
 * Environment:
 *   CHROME_PATH      explicit Chrome/Chromium executable (must exist)
 *   CHROME_FLAGS     extra whitespace-separated Chrome flags
 *
 * Zero npm dependencies: only Node/Bun built-ins.
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildEngineShaders } from '../../build-engine-shaders';
import { buildShaders } from '../../build-shaders';
import {
  EXPECTED_EVIDENCE_LEVEL,
  validateEnvironmentDemoPageResult,
  validateEnvironmentDemoReport,
} from './check-json';

const SPIKE_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SPIKE_DIR, '..', '..', '..');
const EXAMPLE_DIR = join(REPO_ROOT, 'examples', 'environment-demo');
const MAIN_TS_FILE = join(EXAMPLE_DIR, 'main.ts');
const INDEX_HTML_FILE = join(EXAMPLE_DIR, 'index.html');
const EXAMPLE_SHADER_DIR = join(EXAMPLE_DIR, 'shaders');
const SHADER_SRC_DIR = join(REPO_ROOT, 'assets', 'shaders');
const SHADER_DIR_NAME = 'shaders';
const RUN_DIR_PREFIX = 'vento-environment-demo-';
const PROFILE_DIR_NAME = 'profile';
const BROWSER_START_TIMEOUT_MS = 20_000;
const PAGE_TIMEOUT_MS = 60_000;
const SPIKE_NAME = 'environment-demo' as const;
const EVIDENCE_LEVEL = EXPECTED_EVIDENCE_LEVEL;

interface ShaderSetSpec {
  readonly key: 'sky' | 'surface' | 'weather';
  readonly name: string;
  readonly wgslPath: string;
  readonly shaderDefineName: string;
  readonly wgslDefineName: string;
}

const SHADER_SETS: readonly ShaderSetSpec[] = [
  {
    key: 'sky',
    name: 'environment-sky',
    wgslPath: join(SHADER_SRC_DIR, 'environment-sky.wgsl'),
    shaderDefineName: '__VENTO_ENV_SKY_SHADER__',
    wgslDefineName: '__VENTO_ENV_SKY_WGSL__',
  },
  {
    key: 'surface',
    name: 'environment-surface',
    wgslPath: join(EXAMPLE_SHADER_DIR, 'environment-surface.wgsl'),
    shaderDefineName: '__VENTO_ENV_SURFACE_SHADER__',
    wgslDefineName: '__VENTO_ENV_SURFACE_WGSL__',
  },
  {
    key: 'weather',
    name: 'environment-weather',
    wgslPath: join(SHADER_SRC_DIR, 'environment-weather.wgsl'),
    shaderDefineName: '__VENTO_ENV_WEATHER_SHADER__',
    wgslDefineName: '__VENTO_ENV_WEATHER_WGSL__',
  },
];

export interface DriverOptions {
  readonly json: boolean;
  readonly out: string | null;
  readonly headless: boolean;
  readonly keepTemp: boolean;
  readonly help: boolean;
}

export function parseDriverOptions(argv: readonly string[]): DriverOptions {
  const options: {
    json: boolean;
    out: string | null;
    headless: boolean;
    keepTemp: boolean;
    help: boolean;
  } = {
    json: false,
    out: null,
    headless: true,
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
      case '--headless':
      case '--headless=true':
        options.headless = true;
        break;
      case '--headless=false':
        options.headless = false;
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
        if (arg.startsWith('--headless=')) {
          const value = arg.slice('--headless='.length);
          if (value !== 'true' && value !== 'false') {
            throw new Error(`Invalid --headless value: ${value} (expected true or false)`);
          }
          options.headless = value === 'true';
        } else if (arg.startsWith('--out=')) {
          const value = arg.slice('--out='.length);
          if (value.length === 0) throw new Error('--out requires a file path');
          options.out = value;
        } else {
          throw new Error(
            `Unknown argument: ${arg} (supported: --json, --out <file>, --headless=true|false, --keep-temp, --help)`,
          );
        }
        break;
    }
  }
  return options;
}

function printHelp(): void {
  console.log(`VentoGame Environment Demo real-browser driver (spike, P3)

Usage:
  bun run tools/spikes/environment-demo/run.ts [--json] [--out <file>] [--headless=true|false] [--keep-temp]

Options:
  --json                print ONLY one JSON object to stdout (summary goes to stderr)
  --out <file>          also write the JSON report to <file> (all modes)
  --headless=true|false launch Chrome headless (default true) or headed
  --keep-temp           keep the temp run dir (bundled page, shader artifacts, profile)
  --help, -h            show this help

Environment:
  CHROME_PATH               Chrome/Chromium executable override (must exist)
  CHROME_FLAGS              extra Chrome flags, e.g. "--use-angle=metal"

Chrome flags:
  The driver always passes --headless=new (unless --headless=false) and
  --enable-unsafe-webgpu. GPU is NOT disabled.

Prerequisites:
  Bun, a Chromium/Chrome executable, cargo + the build-time shader compiler.
  The driver builds assets/shaders/*.wgsl (sky/weather/...) and
  examples/environment-demo/shaders/environment-surface.wgsl into a temp directory.

Evidence level:
  level 2 — real headless Chrome WebGPU + real WebGL2 on THIS host.
  NOT WeChat MiniGame / Android WebView / iOS / real-device validation, not a
  performance baseline.

Exit code:
  0   page ok with every check passing
  1   browser/build/page/check/argument/cleanup failure
  130 interrupted by SIGINT (Chrome/server/temp dir cleaned up first)
  143 terminated by SIGTERM (Chrome/server/temp dir cleaned up first)

With --json, stdout is exactly one JSON object; diagnostics and the human summary go
to stderr. --help takes precedence and prints plain text to stdout.
`);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function emitJsonReport(report: unknown): void {
  console.log(JSON.stringify(report, null, 2));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function safeReaddir(path: string): string[] {
  try {
    return readdirSync(path).sort();
  } catch {
    return [];
  }
}

function hashText(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index) & 0xff;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/**
 * Shader-language variant derivation (ADR-0026):
 * The canonical WGSL sources are authored in the engine's GL/naga convention
 * (clip.y = -1 is the top of the screen; the build-time naga GLSL writer flips
 * the vertex Y axis so WebGL2 has the top at clip.y = +1 and uv.y = 0 at the top).
 * Native WebGPU does not apply that flip, so the runtime WGSL variant for the
 * `wgsl` shader language negates just the fullscreen vertex clip_position.y.
 * The canonical WGSL file stays the single source of truth; the GLSL ES 3.00
 * artifact is compiled from it at build time, and this one-line variant is
 * injected into the page bundle at build time (never transpiled at runtime).
 */
const CLIP_ASSIGNMENT_LINE = 'out.clip_position = vec4<f32>(ndc, 0.0, 1.0);';
const CLIP_VARIANT_LINE = 'out.clip_position = vec4<f32>(ndc.x, -ndc.y, 0.0, 1.0);';

export function deriveWgslLanguageVariant(source: string, name: string): {
  readonly code: string;
  readonly replacements: number;
} {
  const occurrences = source.split(CLIP_ASSIGNMENT_LINE).length - 1;
  if (occurrences !== 1) {
    throw new Error(
      `${name}: expected exactly one fullscreen clip assignment for the WGSL language variant, found ${occurrences}`,
    );
  }
  return { code: source.replace(CLIP_ASSIGNMENT_LINE, CLIP_VARIANT_LINE), replacements: occurrences };
}

function playwrightCacheRoot(): string {
  const override = process.env.PLAYWRIGHT_BROWSERS_PATH?.trim();
  if (override) return override;
  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Caches', 'ms-playwright');
  }
  if (process.platform === 'win32') {
    return join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'ms-playwright');
  }
  return join(process.env.XDG_CACHE_HOME ?? join(homedir(), '.cache'), 'ms-playwright');
}

function discoverPlaywrightChromium(root: string): string[] {
  const result: string[] = [];
  const entries = safeReaddir(root)
    .filter((entry) => entry.startsWith('chromium-'))
    .sort()
    .reverse();
  for (const entry of entries) {
    const base = join(root, entry);
    if (process.platform === 'darwin') {
      for (const sub of safeReaddir(base)) {
        if (!sub.startsWith('chrome-mac')) continue;
        result.push(
          join(base, sub, 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
        );
        result.push(join(base, sub, 'Chromium.app', 'Contents', 'MacOS', 'Chromium'));
      }
    } else if (process.platform === 'linux') {
      result.push(join(base, 'chrome-linux64', 'chrome'));
      result.push(join(base, 'chrome-linux', 'chrome'));
    } else if (process.platform === 'win32') {
      result.push(join(base, 'chrome-win64', 'chrome.exe'));
      result.push(join(base, 'chrome-win', 'chrome.exe'));
    }
  }
  return result;
}

function discoverBrowserCandidates(): string[] {
  const candidates: string[] = [];
  if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    );
  } else if (process.platform === 'linux') {
    candidates.push(
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
    );
  } else if (process.platform === 'win32') {
    for (const base of [
      process.env.PROGRAMFILES,
      process.env['PROGRAMFILES(X86)'],
      process.env.LOCALAPPDATA,
    ]) {
      if (!base) continue;
      candidates.push(
        join(base, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        join(base, 'Chromium', 'Application', 'chrome.exe'),
      );
    }
  }
  candidates.push(...discoverPlaywrightChromium(playwrightCacheRoot()));
  const pathNames =
    process.platform === 'win32'
      ? ['chrome', 'chromium', 'msedge']
      : ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'chrome'];
  for (const name of pathNames) {
    const found = Bun.which(name);
    if (found) candidates.push(found);
  }
  return [...new Set(candidates)];
}

function findBrowser(): string {
  const explicit = process.env.CHROME_PATH?.trim();
  if (explicit) {
    const absolute = resolve(explicit);
    if (!isFile(absolute)) {
      throw new Error(`CHROME_PATH does not point to a file: ${absolute}`);
    }
    return absolute;
  }
  const candidates = discoverBrowserCandidates();
  for (const candidate of candidates) {
    if (isFile(candidate)) return candidate;
  }
  throw new Error(
    'No Chromium/Chrome executable found. Checked:\n' +
      (candidates.length > 0
        ? candidates.map((candidate) => `  - ${candidate}`).join('\n')
        : '  (no candidates)') +
      '\nSet CHROME_PATH to a Chromium/Chrome executable.',
  );
}

function readBrowserVersion(executable: string): string {
  try {
    const proc = Bun.spawnSync([executable, '--version'], {
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    });
    if (proc.exitCode !== 0) return 'unknown';
    const output = `${proc.stdout.toString()} ${proc.stderr.toString()}`.trim();
    const firstLine = output.split(/\r?\n/, 1)[0]?.trim();
    return firstLine || 'unknown';
  } catch {
    return 'unknown';
  }
}

interface ShaderArtifactFile {
  readonly name: string;
  readonly present: boolean;
  readonly bytes: number | null;
}

interface ShaderSetBundle {
  readonly meta: unknown;
  readonly files: Readonly<Record<string, string>>;
}

interface InjectedShaderSet {
  readonly bundle: ShaderSetBundle;
  readonly wgslSource: string;
}

interface EnvironmentShaderArtifacts {
  readonly dir: string;
  readonly files: readonly ShaderArtifactFile[];
  readonly allPresent: boolean;
  readonly shaders: Record<string, unknown>;
}

function fileArtifact(path: string, displayName?: string): ShaderArtifactFile {
  try {
    const info = statSync(path);
    return {
      name: displayName ?? basename(path),
      present: info.isFile() && info.size > 0,
      bytes: info.isFile() ? info.size : null,
    };
  } catch {
    return { name: displayName ?? basename(path), present: false, bytes: null };
  }
}

function stageFilesFromMeta(meta: unknown, name: string): { vertex: string; fragment: string } {
  const record = isRecord(meta) ? meta : null;
  const stages = record !== null && Array.isArray(record['stages']) ? record['stages'] : [];
  let vertex: string | null = null;
  let fragment: string | null = null;
  for (const stage of stages) {
    if (!isRecord(stage)) continue;
    if (typeof stage['file'] !== 'string') continue;
    if (stage['stage'] === 'vertex') vertex = stage['file'];
    if (stage['stage'] === 'fragment') fragment = stage['file'];
  }
  if (vertex === null || fragment === null) {
    throw new Error(`${name} meta must contain one vertex and one fragment stage file`);
  }
  return { vertex, fragment };
}

async function buildAndReadShaderArtifacts(
  shaderDir: string,
): Promise<{ readonly sets: Readonly<Record<'sky' | 'surface' | 'weather', InjectedShaderSet>>; readonly artifacts: EnvironmentShaderArtifacts }> {
  const cargoCheck = Bun.which('cargo');
  try {
    await buildEngineShaders({ outputDir: shaderDir, verbose: false });
  } catch (error) {
    const hint =
      cargoCheck === null
        ? ' (cargo was not found on PATH; the build-time shader compiler requires cargo)'
        : '';
    throw new Error(
      `failed to build engine shaders via tools/build-engine-shaders.ts${hint}: ${errorMessage(error)}`,
    );
  }
  try {
    await buildShaders({
      inputDir: EXAMPLE_SHADER_DIR,
      outputDir: shaderDir,
      verbose: false,
      skipCargoBuild: true,
    });
  } catch (error) {
    throw new Error(
      `failed to build examples/environment-demo/shaders/environment-surface.wgsl: ${errorMessage(error)}`,
    );
  }

  const files: ShaderArtifactFile[] = [];
  const shaders: Record<string, unknown> = {};
  const sets: Record<string, InjectedShaderSet> = {};
  for (const spec of SHADER_SETS) {
    const metaFile = `${spec.name}.webgl2.meta.json`;
    const metaPath = join(shaderDir, metaFile);
    const metaArtifact = fileArtifact(metaPath, metaFile);
    files.push(metaArtifact);
    if (!metaArtifact.present) {
      throw new Error(`shader meta artifact missing or empty: ${metaPath}`);
    }
    const metaText = readFileSync(metaPath, 'utf8');
    let meta: unknown;
    try {
      meta = JSON.parse(metaText);
    } catch (error) {
      throw new Error(`failed to parse ${metaFile}: ${errorMessage(error)}`);
    }
    const stageFiles = stageFilesFromMeta(meta, spec.name);
    const glslFiles: Record<string, string> = {};
    const stageArtifacts: Record<string, ShaderArtifactFile> = {};
    for (const [stageName, file] of [
      ['vertex', stageFiles.vertex],
      ['fragment', stageFiles.fragment],
    ] as const) {
      const path = join(shaderDir, file);
      const artifact = fileArtifact(path, file);
      files.push(artifact);
      if (!artifact.present) {
        throw new Error(`shader stage artifact missing or empty: ${path}`);
      }
      const text = readFileSync(path, 'utf8');
      glslFiles[file] = text;
      stageArtifacts[stageName] = artifact;
    }
    const wgslDisplayName = spec.wgslPath.replace(`${REPO_ROOT}/`, '');
    const wgslArtifact = fileArtifact(spec.wgslPath, wgslDisplayName);
    files.push(wgslArtifact);
    if (!wgslArtifact.present) {
      throw new Error(`WGSL source missing or empty: ${spec.wgslPath}`);
    }
    const canonicalWgsl = readFileSync(spec.wgslPath, 'utf8');
    if (canonicalWgsl.trim().length === 0) throw new Error(`WGSL source is empty: ${spec.wgslPath}`);
    const runtimeVariant = deriveWgslLanguageVariant(canonicalWgsl, spec.name);
    sets[spec.key] = { bundle: { meta, files: glslFiles }, wgslSource: runtimeVariant.code };
    shaders[spec.key] = {
      wgsl: {
        file: wgslDisplayName,
        bytes: Buffer.byteLength(runtimeVariant.code, 'utf8'),
        hash: hashText(runtimeVariant.code),
        assetBytes: Buffer.byteLength(canonicalWgsl, 'utf8'),
        assetHash: hashText(canonicalWgsl),
        variant: 'clip-space-y-negated',
        variantReplacements: runtimeVariant.replacements,
      },
      meta: { file: metaFile, bytes: Buffer.byteLength(metaText, 'utf8') },
      glsl: {
        vertex: stageArtifacts['vertex'],
        fragment: stageArtifacts['fragment'],
      },
    };
  }
  const allPresent = files.length > 0 && files.every((file) => file.present && (file.bytes ?? 0) > 0);
  if (!allPresent) {
    throw new Error(
      `shader artifacts are incomplete under ${shaderDir}: ` +
        files
          .filter((file) => !file.present || (file.bytes ?? 0) === 0)
          .map((file) => file.name)
          .join(', '),
    );
  }
  return {
    sets: sets as Record<'sky' | 'surface' | 'weather', InjectedShaderSet>,
    artifacts: { dir: shaderDir, files, allPresent: true, shaders },
  };
}

function createRunDir(): string {
  return mkdtempSync(join(tmpdir(), RUN_DIR_PREFIX));
}

function cleanupRunDir(runDir: string): void {
  const absolute = resolve(runDir);
  const root = resolve(tmpdir());
  const name = basename(absolute);
  if (dirname(absolute) !== root || !name.startsWith(RUN_DIR_PREFIX)) {
    console.warn(
      `Skip temp dir cleanup: ${absolute} is not a ${RUN_DIR_PREFIX}* directory directly under ${root}`,
    );
    return;
  }
  try {
    rmSync(absolute, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch (error) {
    console.warn(`Failed to remove temp dir ${absolute}: ${errorMessage(error)}`);
  }
}

async function buildPageBundle(
  runDir: string,
  sets: Readonly<Record<'sky' | 'surface' | 'weather', InjectedShaderSet>>,
): Promise<{ readonly file: string; readonly bytes: number }> {
  const define: Record<string, string> = {};
  for (const spec of SHADER_SETS) {
    const set = sets[spec.key];
    define[spec.shaderDefineName] = JSON.stringify(set.bundle);
    define[spec.wgslDefineName] = JSON.stringify(set.wgslSource);
  }
  let result: Awaited<ReturnType<typeof Bun.build>>;
  try {
    result = await Bun.build({
      entrypoints: [MAIN_TS_FILE],
      target: 'browser',
      format: 'iife',
      minify: false,
      sourcemap: 'none',
      splitting: false,
      define,
    });
  } catch (error) {
    throw new Error(`Bun.build threw while bundling examples/environment-demo/main.ts: ${errorMessage(error)}`);
  }
  if (!result.success) {
    const logs = result.logs
      .map((log) => {
        if (isRecord(log) && typeof log.message === 'string') return log.message;
        return String(log);
      })
      .join('\n');
    throw new Error(
      `Bun.build failed for examples/environment-demo/main.ts${logs.length > 0 ? `:\n${logs}` : ''}`,
    );
  }
  if (result.outputs.length !== 1) {
    throw new Error(`Bun.build must emit exactly one JS bundle, got ${result.outputs.length} outputs`);
  }
  const output = result.outputs[0];
  if (output === undefined) {
    throw new Error('Bun.build produced no output for examples/environment-demo/main.ts');
  }
  const text = await output.text();
  const html = readFileSync(INDEX_HTML_FILE, 'utf8');
  const file = join(runDir, 'main.js');
  writeFileSync(file, text, 'utf8');
  writeFileSync(join(runDir, 'index.html'), html, 'utf8');
  return { file, bytes: Buffer.byteLength(text, 'utf8') };
}

function startPageServer(runDir: string) {
  return Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return new Response('Method Not Allowed', { status: 405 });
      }
      if (url.pathname === '/' || url.pathname === '/index.html') {
        return new Response(Bun.file(join(runDir, 'index.html')), {
          headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
        });
      }
      if (url.pathname === '/main.js') {
        return new Response(Bun.file(join(runDir, 'main.js')), {
          headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' },
        });
      }
      return new Response('Not Found', { status: 404 });
    },
  });
}

function pushTail(lines: string[], line: string): void {
  if (!line) return;
  lines.push(line);
  if (lines.length > 120) lines.splice(0, lines.length - 120);
}

async function captureStderr(stream: ReadableStream<Uint8Array>, tail: string[]): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      buffer += decoder.decode(value, { stream: true });
      let newlineIndex = buffer.indexOf('\n');
      while (newlineIndex >= 0) {
        pushTail(tail, buffer.slice(0, newlineIndex).replace(/\r$/, ''));
        buffer = buffer.slice(newlineIndex + 1);
        newlineIndex = buffer.indexOf('\n');
      }
    }
    buffer += decoder.decode();
    const rest = buffer.trim();
    if (rest) pushTail(tail, rest);
  } catch {
    // stderr capture is diagnostic only
  } finally {
    reader.releaseLock();
  }
}

function formatStderrTail(tail: readonly string[]): string {
  return tail.length > 0 ? tail.slice(-40).join('\n') : '(empty)';
}

function buildChromeArgs(profileDir: string, headless: boolean): string[] {
  const args = [
    ...(headless ? ['--headless=new'] : []),
    '--enable-unsafe-webgpu',
    '--remote-debugging-port=0',
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-sync',
    '--disable-extensions',
    '--disable-default-apps',
    '--mute-audio',
    '--hide-scrollbars',
    '--window-size=1000,700',
  ];
  const extra = (process.env.CHROME_FLAGS ?? '')
    .trim()
    .split(/\s+/)
    .filter((flag) => flag.length > 0);
  return [...args, ...extra];
}

type ChromeProcess = Bun.Subprocess<'ignore', 'ignore', 'pipe'>;

function isProcessExited(proc: ChromeProcess): boolean {
  return proc.exitCode !== null || proc.signalCode !== null;
}

async function waitForDevToolsPort(
  profileDir: string,
  proc: ChromeProcess,
  stderrTail: readonly string[],
): Promise<number> {
  const portFile = join(profileDir, 'DevToolsActivePort');
  const deadline = Date.now() + BROWSER_START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (existsSync(portFile)) {
      const firstLine = readFileSync(portFile, 'utf8').split(/\r?\n/, 1)[0] ?? '';
      const port = Number(firstLine);
      if (Number.isInteger(port) && port > 0) return port;
    }
    if (isProcessExited(proc)) {
      const status = proc.exitCode ?? proc.signalCode ?? 'unknown';
      throw new Error(
        `Chrome exited before DevTools was ready (exit ${status}).\n` +
          `--- chrome stderr tail ---\n${formatStderrTail(stderrTail)}`,
      );
    }
    await Bun.sleep(100);
  }
  throw new Error(
    `Timed out waiting for ${portFile} after ${BROWSER_START_TIMEOUT_MS}ms.\n` +
      `--- chrome stderr tail ---\n${formatStderrTail(stderrTail)}`,
  );
}

async function findPageTarget(port: number, pageUrl: string, timeoutMs: number): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  let lastError = 'no page target listed by /json/list';
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`, {
        signal: AbortSignal.timeout(2000),
      });
      if (!response.ok) {
        lastError = `GET /json/list returned HTTP ${response.status}`;
      } else {
        const targets: unknown = await response.json();
        if (Array.isArray(targets)) {
          const pages = targets.filter(
            (target): target is Record<string, unknown> => isRecord(target) && target.type === 'page',
          );
          const matching = pages.find(
            (target) => typeof target.url === 'string' && target.url.startsWith(pageUrl),
          );
          const page = matching ?? pages[0];
          if (page && typeof page.webSocketDebuggerUrl === 'string') {
            return page.webSocketDebuggerUrl;
          }
        }
      }
    } catch (error) {
      lastError = errorMessage(error);
    }
    await Bun.sleep(100);
  }
  throw new Error(`Timed out waiting for a CDP page target after ${timeoutMs}ms (${lastError}).`);
}

interface CdpMessage {
  readonly id?: number;
  readonly method?: string;
  readonly params?: unknown;
  readonly result?: unknown;
  readonly error?: { readonly code?: number; readonly message?: string };
}

type CdpEventHandler = (params: unknown) => void;

class CdpClient {
  private readonly ws: WebSocket;
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  private readonly handlers = new Map<string, CdpEventHandler[]>();

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.onmessage = (event) => {
      if (typeof event.data !== 'string') return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(event.data);
      } catch {
        return;
      }
      if (!isRecord(parsed)) return;
      const message = parsed as CdpMessage;
      if (typeof message.id === 'number') {
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id);
        if (message.error) {
          pending.reject(
            new Error(`CDP error ${message.error.code ?? '?'}: ${message.error.message ?? 'unknown'}`),
          );
        } else {
          pending.resolve(message.result);
        }
        return;
      }
      if (typeof message.method === 'string') {
        const listeners = this.handlers.get(message.method);
        if (listeners) {
          for (const listener of listeners) listener(message.params);
        }
      }
    };
    ws.onclose = () => {
      for (const pending of this.pending.values()) {
        pending.reject(new Error('DevTools WebSocket closed before the command completed'));
      }
      this.pending.clear();
    };
  }

  static async connect(url: string, timeoutMs = 10_000): Promise<CdpClient> {
    const ws = new WebSocket(url);
    await new Promise<void>((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        ws.onopen = null;
        ws.onerror = null;
        try {
          ws.close();
        } catch {
          // best-effort close
        }
        rejectPromise(new Error(`Timed out opening DevTools WebSocket after ${timeoutMs}ms`));
      }, timeoutMs);
      ws.onopen = () => {
        clearTimeout(timer);
        ws.onerror = null;
        resolvePromise();
      };
      ws.onerror = () => {
        clearTimeout(timer);
        ws.onopen = null;
        rejectPromise(new Error('Failed to open DevTools WebSocket'));
      };
    });
    return new CdpClient(ws);
  }

  on(method: string, handler: CdpEventHandler): void {
    const existing = this.handlers.get(method) ?? [];
    existing.push(handler);
    this.handlers.set(method, existing);
  }

  send(method: string, params?: Record<string, unknown>): Promise<unknown> {
    const id = this.nextId++;
    return new Promise<unknown>((resolvePromise, rejectPromise) => {
      this.pending.set(id, { resolve: resolvePromise, reject: rejectPromise });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        this.pending.delete(id);
        rejectPromise(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      // best-effort close
    }
  }
}

function describeExceptionDetails(details: unknown): string {
  if (!isRecord(details)) return 'unknown exception';
  const exception = details.exception;
  if (isRecord(exception) && typeof exception.description === 'string') {
    return exception.description;
  }
  if (typeof details.text === 'string') return details.text;
  return 'unknown exception';
}

function describeConsoleArg(arg: unknown): string {
  if (!isRecord(arg)) return String(arg);
  if (typeof arg.value === 'string') return arg.value;
  if (typeof arg.value === 'number' || typeof arg.value === 'boolean') return String(arg.value);
  if (typeof arg.description === 'string') return arg.description;
  return '(console argument)';
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolvePromise, rejectPromise) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      rejectPromise(new Error(`${label} timed out after ${ms}ms`));
    }, ms);
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolvePromise(value);
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        rejectPromise(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

async function evaluateValue(client: CdpClient, expression: string): Promise<unknown> {
  const response = await withTimeout(
    client.send('Runtime.evaluate', { expression, returnByValue: true }),
    10_000,
    'Runtime.evaluate',
  );
  if (!isRecord(response)) throw new Error('malformed Runtime.evaluate response');
  if (response['exceptionDetails'] !== undefined) {
    throw new Error(describeExceptionDetails(response['exceptionDetails']));
  }
  const remote = response['result'];
  if (isRecord(remote) && 'value' in remote) return remote['value'];
  return undefined;
}

async function waitForPageResult(
  client: CdpClient,
  timeoutMs: number,
  pageErrors: readonly string[],
  consoleLines: readonly string[],
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  let lastError: string | null = null;
  while (Date.now() < deadline) {
    try {
      const value = await evaluateValue(client, 'window.__ventoEnvironmentDemoResult__');
      if (isRecord(value)) {
        const validation = validateEnvironmentDemoPageResult(value);
        if (validation.length === 0) return value;
        lastError = `page result failed validation: ${validation.join('; ')}`;
      } else if (value !== undefined && value !== null) {
        lastError = `unexpected Runtime.evaluate result type: ${typeof value}`;
      }
    } catch (error) {
      lastError = errorMessage(error);
    }
    if (Date.now() >= deadline) break;
    await Bun.sleep(100);
  }
  const errors = pageErrors.length > 0 ? `\npage exceptions:\n${pageErrors.slice(-10).join('\n')}` : '';
  const consoleText =
    consoleLines.length > 0 ? `\npage console (tail):\n${consoleLines.slice(-20).join('\n')}` : '';
  throw new Error(
    `Page did not produce a valid result within ${timeoutMs}ms` +
      `${lastError ? ` (last error: ${lastError})` : ''}.${errors}${consoleText}`,
  );
}

async function stopChrome(proc: ChromeProcess): Promise<void> {
  if (isProcessExited(proc)) return;
  try {
    proc.kill('SIGTERM');
  } catch {
    // already gone
  }
  let outcome = await Promise.race([
    proc.exited.then(() => 'exited' as const),
    Bun.sleep(3000).then(() => 'timeout' as const),
  ]);
  if (outcome === 'timeout' && !isProcessExited(proc)) {
    try {
      proc.kill('SIGKILL');
    } catch {
      // already gone
    }
    outcome = await Promise.race([
      proc.exited.then(() => 'exited' as const),
      Bun.sleep(3000).then(() => 'timeout' as const),
    ]);
    if (outcome === 'timeout') {
      console.warn(`WARNING: Chrome process ${proc.pid} did not exit after SIGKILL.`);
    }
  }
}

class EnvironmentDemoRun {
  server: ReturnType<typeof Bun.serve> | null = null;
  proc: ChromeProcess | null = null;
  client: CdpClient | null = null;
  runDir: string | null = null;
  keepTemp = false;
  stderrTail: string[] = [];
  stderrCapture: Promise<void> | null = null;
  consoleLines: string[] = [];
  exceptions: string[] = [];
  interrupted = false;
  signalExitCode = 1;
  private cleanupPromise: Promise<void> | null = null;

  cleanup(): Promise<void> {
    if (this.cleanupPromise === null) {
      this.cleanupPromise = this.cleanupResources();
    }
    return this.cleanupPromise;
  }

  private async cleanupResources(): Promise<void> {
    try {
      this.client?.close();
    } catch {
      // best-effort
    }
    if (this.proc !== null) {
      try {
        await stopChrome(this.proc);
      } catch (error) {
        console.warn(`Failed to stop Chrome: ${errorMessage(error)}`);
      }
    }
    if (this.stderrCapture !== null) {
      try {
        await Promise.race([this.stderrCapture, Bun.sleep(1000)]);
      } catch {
        // diagnostic only
      }
    }
    if (this.server !== null) {
      try {
        this.server.stop(true);
      } catch (error) {
        console.warn(`Failed to stop page server: ${errorMessage(error)}`);
      }
    }
    if (this.runDir !== null && !this.keepTemp) {
      cleanupRunDir(this.runDir);
    }
  }
}

function installSignalHandlers(run: EnvironmentDemoRun): () => void {
  let handlingSignal = false;
  const handle = (signal: 'SIGINT' | 'SIGTERM'): void => {
    const exitCode = signal === 'SIGINT' ? 130 : 143;
    run.interrupted = true;
    run.signalExitCode = exitCode;
    if (handlingSignal) process.exit(exitCode);
    handlingSignal = true;
    console.error(`\nReceived ${signal}; cleaning up Chrome, server and temp dir...`);
    void run.cleanup().then(
      () => process.exit(exitCode),
      () => process.exit(exitCode),
    );
  };
  const onSigint = (): void => handle('SIGINT');
  const onSigterm = (): void => handle('SIGTERM');
  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);
  return () => {
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onSigterm);
  };
}

export interface EnvironmentDemoJsonReport {
  readonly spike: typeof SPIKE_NAME;
  readonly evidenceLevel: typeof EVIDENCE_LEVEL;
  readonly ok: boolean;
  readonly exitCode: number;
  readonly error?: string;
  readonly runtime?: Record<string, unknown>;
  readonly browser?: { readonly path: string; readonly version: string };
  readonly chromeFlags?: readonly string[];
  readonly headless?: boolean;
  readonly pageUrl?: string;
  readonly shaderArtifacts?: EnvironmentShaderArtifacts;
  readonly bundleBytes?: number;
  readonly durationMs?: number;
  readonly tempDir?: string;
  readonly checks?: unknown;
  readonly presets?: unknown;
  readonly presetDifferences?: unknown;
  readonly transition?: unknown;
  readonly profile?: unknown;
  readonly summary?: unknown;
  readonly diagnostics?: readonly string[];
  readonly pageDiagnostics?: unknown;
  readonly page?: Record<string, unknown>;
}

function writeReportFile(outPath: string, report: EnvironmentDemoJsonReport): string {
  const absolute = resolve(process.cwd(), outPath);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  return absolute;
}

function formatValue(value: unknown): string {
  try {
    const text = JSON.stringify(value);
    if (text === undefined) return String(value);
    return text.length > 260 ? `${text.slice(0, 257)}...` : text;
  } catch {
    return String(value);
  }
}

function printSummary(
  report: EnvironmentDemoJsonReport,
  extra: {
    readonly stderrTail: readonly string[];
    readonly failure: string | null;
    readonly outPath: string | null;
  },
  write: (line: string) => void,
): void {
  write('== VentoGame Environment Demo real-browser suite (spike, P3) ==');
  if (report.runtime !== undefined) {
    write(
      `runtime: bun ${String(report.runtime['bun'] ?? '?')} / ${String(report.runtime['platform'] ?? '?')} / chrome ${String(report.runtime['chromeVersion'] ?? '?')}`,
    );
  }
  if (report.browser !== undefined) {
    write(`browser: ${report.browser.path}`);
    write(`version: ${report.browser.version}`);
  }
  if (report.chromeFlags !== undefined) {
    write(
      `chromeFlags: ${report.chromeFlags
        .filter((flag) => !flag.startsWith('--user-data-dir='))
        .join(' ')}`,
    );
  }
  if (report.pageUrl !== undefined) write(`page: ${report.pageUrl}`);
  if (report.headless !== undefined) write(`headless: ${String(report.headless)}`);
  if (report.bundleBytes !== undefined) write(`bundled main.js: ${report.bundleBytes} bytes`);
  if (report.durationMs !== undefined) write(`duration: ${report.durationMs} ms`);
  if (report.tempDir !== undefined) write(`temp dir kept: ${report.tempDir}`);
  if (Array.isArray(report.presets)) {
    write('presets:');
    for (const preset of report.presets) {
      if (!isRecord(preset)) continue;
      const comparison = isRecord(preset['comparison']) ? preset['comparison'] : {};
      const webgpu = isRecord(preset['webgpu']) ? preset['webgpu'] : {};
      const webgl2 = isRecord(preset['webgl2']) ? preset['webgl2'] : {};
      write(
        `  ${String(preset['name'])}: webgpu=${String(webgpu['hash'])} webgl2=${String(webgl2['hash'])} mismatch=${String(comparison['mismatchPixels'])} maxDelta=${String(comparison['maxChannelDelta'])} tol=${String(comparison['tolerance'])} passed=${String(comparison['passed'])}`,
      );
    }
  }
  if (isRecord(report.profile)) {
    const idle = isRecord(report.profile['idle']) ? report.profile['idle'] : {};
    write(
      `profile: drawCallsPerFrame=${String(report.profile['drawCallsPerFrame'])} sceneObjectIterations=${String(report.profile['sceneObjectIterations'])} materialObjectUpdates=${String(report.profile['materialObjectUpdates'])} idleFrames=${String(report.profile['idleFrames'])} idleUploadsDuringIdle=${String(report.profile['idleUploadsDuringIdle'])} idleVersionStart=${String(report.profile['idleUniformVersionStart'])} idleVersionEnd=${String(report.profile['idleUniformVersionEnd'])}`,
    );
    if (isRecord(idle['draws'])) write(`  idle draws: ${formatValue(idle['draws'])}`);
    if (isRecord(report.profile['environmentUpdateMs'])) {
      write(`  environmentUpdateMs: ${formatValue(report.profile['environmentUpdateMs'])}`);
    }
  }
  if (isRecord(report.transition)) {
    const convergence = isRecord(report.transition['finalConvergence'])
      ? report.transition['finalConvergence']
      : {};
    write(
      `transition: ${String(report.transition['from'])} -> ${String(report.transition['to'])} versionDelta=${String(report.transition['versionDelta'])} uploadDeltas=${formatValue(report.transition['uploadDeltas'])} converged=${String(convergence['passed'])}`,
    );
  }
  const checks = Array.isArray(report.checks)
    ? (report.checks.filter(isRecord) as Array<Record<string, unknown>>)
    : [];
  if (checks.length > 0) {
    const passed = checks.filter((check) => check['pass'] === true).length;
    write(`checks: ${passed}/${checks.length} pass`);
    for (const check of checks) {
      write(
        `  ${check['pass'] === true ? 'PASS' : 'FAIL'} [${String(check['group'] ?? '?')}] ${String(check['id'] ?? '?')} — ${String(check['detail'] ?? '')}`,
      );
      if (check['pass'] !== true) {
        write(`    expected: ${formatValue(check['expected'])}`);
        write(`    actual:   ${formatValue(check['actual'])}`);
      }
    }
  }
  if (Array.isArray(report.diagnostics) && report.diagnostics.length > 0) {
    write('diagnostics:');
    for (const line of report.diagnostics.slice(-30)) write(`  ${line}`);
  }
  if (report.error !== undefined) write(`error: ${report.error}`);
  if (extra.failure !== null && report.page === undefined) {
    write(`failure: ${extra.failure}`);
    write(`--- chrome stderr tail ---\n${formatStderrTail(extra.stderrTail)}`);
  }
  if (isRecord(report.pageDiagnostics)) {
    const lines = Array.isArray(report.pageDiagnostics['consoleLines'])
      ? report.pageDiagnostics['consoleLines']
      : [];
    const exceptions = Array.isArray(report.pageDiagnostics['exceptions'])
      ? report.pageDiagnostics['exceptions']
      : [];
    if (lines.length > 0) {
      write('page console (tail):');
      for (const line of lines.slice(-20)) write(`  ${String(line)}`);
    }
    if (exceptions.length > 0) {
      write('page exceptions:');
      for (const line of exceptions.slice(-10)) write(`  ${String(line)}`);
    }
  }
  if (extra.outPath !== null) write(`report written to: ${extra.outPath}`);
  write(
    'evidence level: level 2 — real headless Chrome WebGPU + WebGL2 on this host. ' +
      'NOT WeChat MiniGame / Android WebView / iOS / real-device validation; not a performance baseline.',
  );
  write(`result: ${report.ok ? 'PASS' : 'FAIL'}`);
}

function buildDiagnosticsList(
  exceptions: readonly string[],
  page: Record<string, unknown> | null,
): string[] {
  const lines: string[] = [];
  for (const exception of exceptions) lines.push(`exception: ${exception}`);
  if (page !== null && isRecord(page['diagnostics'])) {
    const diag = page['diagnostics'];
    for (const field of ['uncapturedErrors', 'glErrors', 'runtimeErrors']) {
      const list = diag[field];
      if (Array.isArray(list)) {
        for (const item of list) lines.push(`${field}: ${String(item)}`);
      }
    }
    if (isRecord(diag['cleanup']) && Array.isArray(diag['cleanup']['destroyErrors'])) {
      for (const item of diag['cleanup']['destroyErrors']) {
        lines.push(`cleanup.destroyErrors: ${String(item)}`);
      }
    }
    if (isRecord(diag['errorScope'])) {
      if (diag['errorScope']['error'] !== null && diag['errorScope']['error'] !== undefined) {
        lines.push(`errorScope.error: ${String(diag['errorScope']['error'])}`);
      }
      if (diag['errorScope']['popError'] !== null && diag['errorScope']['popError'] !== undefined) {
        lines.push(`errorScope.popError: ${String(diag['errorScope']['popError'])}`);
      }
    }
    if (diag['deviceLostBeforeCleanup'] !== null && diag['deviceLostBeforeCleanup'] !== undefined) {
      lines.push(`deviceLost: ${formatValue(diag['deviceLostBeforeCleanup'])}`);
    }
  }
  return lines;
}

function buildSummary(page: Record<string, unknown> | null): Record<string, unknown> {
  if (page === null) {
    return {
      presetCount: 0,
      presetsPassed: 0,
      checksTotal: 0,
      checksPassed: 0,
      distinctPresets: false,
      transitionConverged: false,
      idleUploadsDuringIdle: null,
      drawCallsPerFrame: null,
      sceneObjectIterations: null,
    };
  }
  const checks = Array.isArray(page['checks']) ? page['checks'] : [];
  const checksPassed = checks.filter((check) => isRecord(check) && check['pass'] === true).length;
  const presets = Array.isArray(page['presets']) ? page['presets'] : [];
  const presetsPassed = presets.filter(
    (preset) =>
      isRecord(preset) &&
      isRecord(preset['comparison']) &&
      preset['comparison']['passed'] === true,
  ).length;
  const diffs = isRecord(page['presetDifferences']) ? page['presetDifferences'] : {};
  const transition = isRecord(page['transition']) ? page['transition'] : {};
  const convergence = isRecord(transition['finalConvergence'])
    ? transition['finalConvergence']
    : {};
  const profile = isRecord(page['profile']) ? page['profile'] : {};
  return {
    presetCount: presets.length,
    presetsPassed,
    checksTotal: checks.length,
    checksPassed,
    distinctPresets: diffs['allPairsDiffer'] === true,
    transitionConverged: convergence['passed'] === true,
    idleUploadsDuringIdle:
      typeof profile['idleUploadsDuringIdle'] === 'number' ? profile['idleUploadsDuringIdle'] : null,
    drawCallsPerFrame:
      typeof profile['drawCallsPerFrame'] === 'number' ? profile['drawCallsPerFrame'] : null,
    sceneObjectIterations:
      typeof profile['sceneObjectIterations'] === 'number'
        ? profile['sceneObjectIterations']
        : null,
    evidenceLevel: EVIDENCE_LEVEL,
  };
}

async function main(): Promise<number> {
  const startedAt = Date.now();
  const rawArgs = process.argv.slice(2);
  const jsonRequested = rawArgs.includes('--json');
  let options: DriverOptions;
  try {
    options = parseDriverOptions(rawArgs);
  } catch (error) {
    const message = errorMessage(error);
    console.error(message);
    if (jsonRequested) {
      emitJsonReport({
        spike: SPIKE_NAME,
        evidenceLevel: EVIDENCE_LEVEL,
        ok: false,
        exitCode: 1,
        error: message,
      });
    }
    return 1;
  }
  if (options.help) {
    printHelp();
    return 0;
  }

  const run = new EnvironmentDemoRun();
  run.keepTemp = options.keepTemp;
  const uninstallSignals = installSignalHandlers(run);
  let browserPath: string | null = null;
  let browserVersion: string | null = null;
  let shaderArtifacts: EnvironmentShaderArtifacts | null = null;
  let chromeFlags: string[] | null = null;
  let pageUrl: string | null = null;
  let bundleBytes: number | null = null;
  let page: Record<string, unknown> | null = null;
  let failure: string | null = null;

  try {
    browserPath = findBrowser();
    browserVersion = readBrowserVersion(browserPath);

    const runDir = createRunDir();
    run.runDir = runDir;
    const shaderDir = join(runDir, SHADER_DIR_NAME);
    mkdirSync(shaderDir, { recursive: true });
    const { sets, artifacts } = await buildAndReadShaderArtifacts(shaderDir);
    shaderArtifacts = artifacts;

    const bundleInfo = await buildPageBundle(runDir, sets);
    bundleBytes = bundleInfo.bytes;

    const server = startPageServer(runDir);
    run.server = server;
    const url = `http://127.0.0.1:${server.port}/`;
    pageUrl = url;

    const profileDir = join(runDir, PROFILE_DIR_NAME);
    mkdirSync(profileDir, { recursive: true });
    const args = buildChromeArgs(profileDir, options.headless);
    chromeFlags = args;
    const proc = Bun.spawn([browserPath, ...args, url], {
      stdin: 'ignore',
      stdout: 'ignore',
      stderr: 'pipe',
    });
    run.proc = proc;
    run.stderrCapture = captureStderr(proc.stderr, run.stderrTail);

    const port = await waitForDevToolsPort(profileDir, proc, run.stderrTail);
    const targetUrl = await findPageTarget(port, url, 15_000);
    const client = await CdpClient.connect(targetUrl);
    run.client = client;

    const consoleLines: string[] = [];
    const exceptions: string[] = [];
    run.consoleLines = consoleLines;
    run.exceptions = exceptions;
    client.on('Runtime.exceptionThrown', (params) => {
      if (isRecord(params)) {
        exceptions.push(describeExceptionDetails(params.exceptionDetails));
        if (exceptions.length > 80) exceptions.splice(0, exceptions.length - 80);
      }
    });
    client.on('Runtime.consoleAPICalled', (params) => {
      if (!isRecord(params)) return;
      const type = typeof params.type === 'string' ? params.type : 'log';
      const args = Array.isArray(params.args) ? params.args : [];
      const text = args.map(describeConsoleArg).join(' ');
      consoleLines.push(`[${type}] ${text}`);
      if (consoleLines.length > 120) consoleLines.splice(0, consoleLines.length - 120);
    });
    await client.send('Runtime.enable');
    page = await waitForPageResult(client, PAGE_TIMEOUT_MS, exceptions, consoleLines);
  } catch (error) {
    failure = errorMessage(error);
  } finally {
    await run.cleanup();
    uninstallSignals();
  }

  if (run.interrupted) {
    return run.signalExitCode;
  }

  const pageChecks = page !== null && Array.isArray(page['checks']) ? page['checks'] : [];
  const failedChecks = pageChecks
    .filter((check): check is Record<string, unknown> => isRecord(check) && check['pass'] !== true)
    .map((check) => String(check['id'] ?? '?'));
  let ok = failure === null && page !== null && page['ok'] === true;
  let error: string | null = null;
  if (!ok) {
    if (failure !== null) {
      error = failure;
    } else if (page === null) {
      error = 'spike did not produce a page result';
    } else if (typeof page['error'] === 'string' && page['error'].length > 0) {
      error = page['error'];
    } else if (failedChecks.length > 0) {
      error = `page checks failed: ${failedChecks.join(', ')}`;
    } else {
      error = 'Environment demo spike did not pass.';
    }
  }

  const diagnosticsList = buildDiagnosticsList(run.exceptions.slice(-30), page);
  const pageDiagnostics = page !== null && isRecord(page['diagnostics']) ? page['diagnostics'] : null;
  const driverShaderArtifacts = shaderArtifacts;
  let wgslAssetHashMatch: boolean | null = null;
  if (driverShaderArtifacts !== null && page !== null && isRecord(page['shaders'])) {
    const pageShaders = page['shaders'];
    const driverShaders = driverShaderArtifacts.shaders;
    let allMatch = true;
    let compared = 0;
    for (const key of ['sky', 'surface', 'weather']) {
      const driverSet = isRecord(driverShaders[key]) ? driverShaders[key] : null;
      const pageSet = isRecord(pageShaders[key]) ? pageShaders[key] : null;
      const driverHash =
        driverSet !== null && isRecord(driverSet['wgsl']) && typeof driverSet['wgsl']['hash'] === 'string'
          ? driverSet['wgsl']['hash']
          : null;
      const pageHash =
        pageSet !== null && isRecord(pageSet['wgsl']) && typeof pageSet['wgsl']['hash'] === 'string'
          ? pageSet['wgsl']['hash']
          : null;
      if (driverHash !== null && pageHash !== null) {
        compared += 1;
        if (driverHash !== pageHash) allMatch = false;
      }
    }
    wgslAssetHashMatch = compared === 3 ? allMatch : null;
  }

  const durationMs = Date.now() - startedAt;
  const runtimeInfo = {
    bun: Bun.version,
    platform: process.platform,
    ...(browserVersion === null ? {} : { chromeVersion: browserVersion }),
  };
  let report: EnvironmentDemoJsonReport = {
    spike: SPIKE_NAME,
    evidenceLevel: EVIDENCE_LEVEL,
    ok,
    exitCode: ok ? 0 : 1,
    ...(error === null ? {} : { error }),
    runtime: runtimeInfo,
    ...(browserPath === null
      ? {}
      : { browser: { path: browserPath, version: browserVersion ?? 'unknown' } }),
    ...(chromeFlags === null ? {} : { chromeFlags }),
    headless: options.headless,
    ...(pageUrl === null ? {} : { pageUrl }),
    ...(shaderArtifacts === null ? {} : { shaderArtifacts }),
    ...(bundleBytes === null ? {} : { bundleBytes }),
    durationMs,
    ...(options.keepTemp && run.runDir !== null ? { tempDir: run.runDir } : {}),
    ...(page === null
      ? {}
      : {
          checks: page['checks'],
          presets: page['presets'],
          presetDifferences: page['presetDifferences'],
          transition: page['transition'],
          profile: page['profile'],
          page,
        }),
    summary: buildSummary(page),
    diagnostics: diagnosticsList,
    pageDiagnostics: {
      consoleLines: run.consoleLines.slice(-60),
      exceptions: run.exceptions.slice(-30),
      page: pageDiagnostics,
      wgslAssetHashMatch,
    },
  };

  if (wgslAssetHashMatch === false) {
    const hashError = 'WGSL asset hash mismatch between driver and page';
    report = {
      ...report,
      ok: false,
      exitCode: 1,
      error: report.error === undefined ? hashError : `${report.error}; ${hashError}`,
    };
  }
  if (report.ok) {
    const validationErrors = validateEnvironmentDemoReport(report);
    if (validationErrors.length > 0) {
      report = {
        ...report,
        ok: false,
        exitCode: 1,
        error: `report validation failed: ${validationErrors.join('; ')}`,
      };
    }
  }

  let outPath: string | null = null;
  if (options.out !== null) {
    try {
      outPath = writeReportFile(options.out, report);
    } catch (writeError) {
      const message = `failed to write --out file ${options.out}: ${errorMessage(writeError)}`;
      console.error(`FAIL: ${message}`);
      report = {
        ...report,
        ok: false,
        exitCode: 1,
        error: report.error === undefined ? message : `${report.error}; ${message}`,
      };
    }
  }

  if (options.json) {
    emitJsonReport(report);
    printSummary(report, { stderrTail: run.stderrTail, failure, outPath }, (line) => console.error(line));
  } else {
    printSummary(report, { stderrTail: run.stderrTail, failure, outPath }, (line) => console.log(line));
  }
  return report.exitCode;
}

if (import.meta.main) {
  const exitCode = await main();
  process.exit(exitCode);
}
