#!/usr/bin/env bun
/**
 * VentoGame RPG Visual Demo real-browser driver (spike, P4 slice).
 *
 * What this proves:
 *   A real Chromium running headless on THIS host (launch flag --enable-unsafe-webgpu)
 *   loads the Bun-bundled examples/rpg-demo page. The page requests a real GPUDevice and
 *   creates two real graphics devices from it: the DOM-free WebGPUDevice (visible canvas,
 *   rgba8unorm / opaque) and a hidden WebGL2 canvas (WebGL2GraphicsDevice). The same scene
 *   script drives @ventogame/rpg (sample village + RpgGame), @ventogame/renderer-tilemap
 *   (isometric tiles), @ventogame/renderer-2d (SpriteBatch / SpriteAnimation / camera) and
 *   @ventogame/text (5×7 glyph atlas / layout / Typewriter), renders six deterministic
 *   320×180 stages through a two-pass RenderGraph on BOTH backends, reads pixels back and
 *   compares them at tolerance 0 (compareRgbaImages + hashRgbaImage). Stages: world → walk
 *   → dialogue-partial → dialogue-full → combat → reward.
 *
 *   The driver:
 *     - builds the engine sprite-batch shaders into a fresh temp directory via
 *       tools/build-engine-shaders.ts and reads the naga-generated GLSL + meta + WGSL asset,
 *     - bundles examples/rpg-demo/main.ts with define-injected shader assets,
 *     - serves it over 127.0.0.1 and launches Chrome with zero npm dependencies
 *       (CDP over Bun's built-in WebSocket + fetch),
 *     - validates the page result + top-level JSON report contract.
 *
 * What this does NOT prove:
 *   WeChat MiniGame WebGPU / Android WebView / iOS / real devices, performance, or other
 *   engines. Evidence level 2 = headless Chrome real WebGPU + real WebGL2 on this host.
 *   See README.md.
 *
 * Usage:
 *   bun run tools/spikes/rpg-demo/run.ts [--json] [--out <file>] [--headless=true|false] [--keep-temp]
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
import { validateRpgDemoPageResult, validateRpgDemoReport } from './check-json';

const SPIKE_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SPIKE_DIR, '..', '..', '..');
const EXAMPLE_DIR = join(REPO_ROOT, 'examples', 'rpg-demo');
const MAIN_TS_FILE = join(EXAMPLE_DIR, 'main.ts');
const INDEX_HTML_FILE = join(EXAMPLE_DIR, 'index.html');
const SHADER_SRC_DIR = join(REPO_ROOT, 'assets', 'shaders');
const SPRITE_WGSL_FILE = 'sprite-batch.wgsl';
const SPRITE_SHADER_FILES = {
  vertex: 'sprite-batch.vertex.webgl2.glsl',
  fragment: 'sprite-batch.fragment.webgl2.glsl',
  meta: 'sprite-batch.webgl2.meta.json',
} as const;
const SHADER_DIR_NAME = 'shaders';
const RUN_DIR_PREFIX = 'vento-rpg-demo-';
const PROFILE_DIR_NAME = 'profile';
const BROWSER_START_TIMEOUT_MS = 20_000;
const PAGE_TIMEOUT_MS = 90_000;
const SPIKE_NAME = 'rpg-demo' as const;
const EVIDENCE_LEVEL = 'headless-browser-dual-backend' as const;
const PAGE_RESULT_EXPRESSION = 'window.__ventoRpgDemoResult__';
const STAGE_NAMES = ['world', 'walk', 'dialogue-partial', 'dialogue-full', 'combat', 'reward'] as const;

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
  console.log(`VentoGame RPG Visual Demo real-browser driver (spike)

Usage:
  bun run tools/spikes/rpg-demo/run.ts [--json] [--out <file>] [--headless=true|false] [--keep-temp]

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

What it runs:
  Real-browser WebGPU vs WebGL2 pixel comparison of six deterministic 320x180 RPG stages
  (world, walk, dialogue-partial, dialogue-full, combat, reward) built from @ventogame/rpg
  sample data + @ventogame/renderer-tilemap + @ventogame/renderer-2d + @ventogame/text.
  Evidence level 2: headless Chrome real WebGPU + WebGL2 on this host only.

Prerequisites:
  Bun, a Chromium/Chrome executable, cargo + the build-time shader compiler
  (tools/build-engine-shaders.ts builds sprite-batch outputs into a temp directory).

Exit code:
  0   page ok with every check passing and report contract valid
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

interface ShaderArtifacts {
  readonly dir: string;
  readonly files: readonly ShaderArtifactFile[];
  readonly allPresent: boolean;
  readonly wgsl: {
    readonly bytes: number;
    readonly hash: string;
  };
}

interface SpriteShaderBundle {
  readonly meta: unknown;
  readonly files: Readonly<Record<string, string>>;
}

async function buildAndReadShaderArtifacts(shaderDir: string): Promise<{
  readonly bundle: SpriteShaderBundle;
  readonly artifacts: ShaderArtifacts;
  readonly wgslSource: string;
}> {
  const cargoCheck = Bun.which('cargo');
  try {
    await buildEngineShaders({ outputDir: shaderDir, verbose: false });
  } catch (error) {
    const hint =
      cargoCheck === null
        ? ' (cargo was not found on PATH; the build-time shader compiler requires cargo)'
        : '';
    throw new Error(
      `failed to build sprite-batch shaders via tools/build-engine-shaders.ts${hint}: ${errorMessage(error)}`,
    );
  }

  const generatedNames = [SPRITE_SHADER_FILES.vertex, SPRITE_SHADER_FILES.fragment, SPRITE_SHADER_FILES.meta];
  const files: ShaderArtifactFile[] = generatedNames.map((name) => {
    const path = join(shaderDir, name);
    let present = false;
    let bytes: number | null = null;
    try {
      const info = statSync(path);
      present = info.isFile();
      if (present) bytes = info.size;
    } catch {
      // missing artifact reported as present=false
    }
    return { name, present, bytes };
  });
  const wgslPath = join(SHADER_SRC_DIR, SPRITE_WGSL_FILE);
  let wgslSource = '';
  try {
    wgslSource = readFileSync(wgslPath, 'utf8');
  } catch (error) {
    throw new Error(`failed to read WGSL asset ${wgslPath}: ${errorMessage(error)}`);
  }
  const wgslFile: ShaderArtifactFile = {
    name: SPRITE_WGSL_FILE,
    present: wgslSource.length > 0,
    bytes: Buffer.byteLength(wgslSource, 'utf8'),
  };
  const allFiles = [...files, wgslFile];
  const allPresent = allFiles.every((file) => file.present && (file.bytes ?? 0) > 0);
  if (!allPresent) {
    throw new Error(
      `shader artifacts are incomplete under ${shaderDir}: ` +
        allFiles
          .filter((file) => !file.present || (file.bytes ?? 0) === 0)
          .map((file) => file.name)
          .join(', '),
    );
  }
  const metaText = readFileSync(join(shaderDir, SPRITE_SHADER_FILES.meta), 'utf8');
  let meta: unknown;
  try {
    meta = JSON.parse(metaText);
  } catch (error) {
    throw new Error(`failed to parse ${SPRITE_SHADER_FILES.meta}: ${errorMessage(error)}`);
  }
  const glslFiles: Record<string, string> = {
    [SPRITE_SHADER_FILES.vertex]: readFileSync(join(shaderDir, SPRITE_SHADER_FILES.vertex), 'utf8'),
    [SPRITE_SHADER_FILES.fragment]: readFileSync(join(shaderDir, SPRITE_SHADER_FILES.fragment), 'utf8'),
  };
  return {
    bundle: { meta, files: glslFiles },
    wgslSource,
    artifacts: {
      dir: shaderDir,
      files: allFiles,
      allPresent: true,
      wgsl: {
        bytes: Buffer.byteLength(wgslSource, 'utf8'),
        hash: hashText(wgslSource),
      },
    },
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
  shaderBundle: SpriteShaderBundle,
  wgslSource: string,
): Promise<{ readonly file: string; readonly bytes: number }> {
  const shaderDefine = JSON.stringify(shaderBundle);
  const wgslDefine = JSON.stringify(wgslSource);
  let result: Awaited<ReturnType<typeof Bun.build>>;
  try {
    result = await Bun.build({
      entrypoints: [MAIN_TS_FILE],
      target: 'browser',
      format: 'iife',
      minify: false,
      sourcemap: 'none',
      splitting: false,
      define: {
        __VENTO_SPRITE_SHADER__: shaderDefine,
        __VENTO_SPRITE_WGSL__: wgslDefine,
      },
    });
  } catch (error) {
    throw new Error(`Bun.build threw while bundling examples/rpg-demo/main.ts: ${errorMessage(error)}`);
  }
  if (!result.success) {
    const logs = result.logs
      .map((log) => {
        if (isRecord(log) && typeof log.message === 'string') return log.message;
        return String(log);
      })
      .join('\n');
    throw new Error(
      `Bun.build failed for examples/rpg-demo/main.ts${logs.length > 0 ? `:\n${logs}` : ''}`,
    );
  }
  if (result.outputs.length !== 1) {
    throw new Error(`Bun.build must emit exactly one JS bundle, got ${result.outputs.length} outputs`);
  }
  const output = result.outputs[0];
  if (output === undefined) {
    throw new Error('Bun.build produced no output for examples/rpg-demo/main.ts');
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
      const response = await withTimeout(
        client.send('Runtime.evaluate', {
          expression: PAGE_RESULT_EXPRESSION,
          returnByValue: true,
        }),
        15_000,
        'Runtime.evaluate',
      );
      if (!isRecord(response)) {
        lastError = 'malformed Runtime.evaluate response';
      } else if (response.exceptionDetails !== undefined) {
        lastError = describeExceptionDetails(response.exceptionDetails);
      } else {
        const remote = response.result;
        if (isRecord(remote) && remote.type === 'object' && 'value' in remote) {
          const validation = validateRpgDemoPageResult(remote.value);
          if (validation.valid) return remote.value as Record<string, unknown>;
          lastError = `page result failed validation: ${validation.errors.join('; ')}`;
        } else if (isRecord(remote) && remote.type !== 'undefined') {
          lastError = `unexpected Runtime.evaluate result type: ${String(remote.type ?? 'unknown')}`;
        }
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

class RpgDemoRun {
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

function installSignalHandlers(run: RpgDemoRun): () => void {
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

export interface RpgDemoJsonReport {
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
  readonly shaderArtifacts?: ShaderArtifacts;
  readonly bundleBytes?: number;
  readonly durationMs?: number;
  readonly tempDir?: string;
  readonly adapter?: unknown;
  readonly stages?: readonly unknown[];
  readonly stageDifferences?: unknown;
  readonly animation?: unknown;
  readonly typewriter?: unknown;
  readonly rpg?: unknown;
  readonly checks?: unknown;
  readonly screenshot?: unknown;
  readonly cleanup?: unknown;
  readonly profile?: unknown;
  readonly summary?: Record<string, unknown>;
  readonly diagnostics?: readonly string[];
  readonly pageDiagnostics?: Record<string, unknown>;
}

function writeReportFile(outPath: string, report: RpgDemoJsonReport): string {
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
  report: RpgDemoJsonReport,
  extra: {
    readonly stderrTail: readonly string[];
    readonly failure: string | null;
    readonly outPath: string | null;
  },
  write: (line: string) => void,
): void {
  write('== VentoGame RPG Visual Demo real-browser suite (spike) ==');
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
  if (report.shaderArtifacts !== undefined) {
    write(
      `shader artifacts: ${report.shaderArtifacts.dir} (${report.shaderArtifacts.files
        .map((file) => `${file.name}:${file.bytes ?? 'missing'}`)
        .join(', ')}; wgslHash=${report.shaderArtifacts.wgsl.hash})`,
    );
  }
  if (report.bundleBytes !== undefined) write(`bundled main.js: ${report.bundleBytes} bytes`);
  if (report.durationMs !== undefined) write(`duration: ${report.durationMs} ms`);
  if (report.tempDir !== undefined) write(`temp dir kept: ${report.tempDir}`);
  if (Array.isArray(report.stages)) {
    write(`stages: ${report.stages.length}`);
    for (const stage of report.stages) {
      if (!isRecord(stage)) continue;
      const comparison = isRecord(stage['comparison']) ? stage['comparison'] : {};
      const webgpu = isRecord(stage['webgpu']) ? stage['webgpu'] : {};
      const webgl2 = isRecord(stage['webgl2']) ? stage['webgl2'] : {};
      write(
        `  [${String(stage['name'] ?? '?')}] webgpu=${String(webgpu['hash'] ?? '?')} webgl2=${String(webgl2['hash'] ?? '?')} ` +
          `mismatchPixels=${String(comparison['mismatchPixels'] ?? '?')} maxChannelDelta=${String(comparison['maxChannelDelta'] ?? '?')} ` +
          `tolerance=${String(comparison['tolerance'] ?? '?')} passed=${String(comparison['passed'] ?? '?')}`,
      );
    }
  }
  if (isRecord(report.stageDifferences)) {
    write(
      `stage differences: minMismatchPixels=${String(report.stageDifferences['minMismatchPixels'] ?? '?')} ` +
        `minMaxChannelDelta=${String(report.stageDifferences['minMaxChannelDelta'] ?? '?')} ` +
        `uniqueWebgpu=${String(report.stageDifferences['webgpuUniqueHashes'] ?? '?')} ` +
        `uniqueWebgl2=${String(report.stageDifferences['webgl2UniqueHashes'] ?? '?')} allPairsDiffer=${String(report.stageDifferences['allPairsDiffer'] ?? '?')}`,
    );
  }
  if (report.screenshot !== undefined) write(`screenshot: ${formatValue(report.screenshot)}`);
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
  if (report.summary !== undefined) write(`summary: ${formatValue(report.summary)}`);
  if (report.error !== undefined) write(`error: ${report.error}`);
  if (extra.failure !== null && report.stages === undefined) {
    write(`failure: ${extra.failure}`);
    write(`--- chrome stderr tail ---\n${formatStderrTail(extra.stderrTail)}`);
  }
  if (report.pageDiagnostics !== undefined) {
    const lines = Array.isArray(report.pageDiagnostics['consoleLines']) ? report.pageDiagnostics['consoleLines'] : [];
    const exceptions = Array.isArray(report.pageDiagnostics['exceptions']) ? report.pageDiagnostics['exceptions'] : [];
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
    'evidence level 2 — real headless Chrome WebGPU + WebGL2 on this host. ' +
      'NOT WeChat MiniGame WebGPU / Android WebView / iOS / real-device validation.',
  );
  write(`result: ${report.ok ? 'PASS' : 'FAIL'}`);
}

interface SummaryInput {
  readonly page: Record<string, unknown> | null;
  readonly checks: readonly Record<string, unknown>[];
  readonly stages: readonly Record<string, unknown>[];
  readonly stageDifferences: Record<string, unknown> | null;
  readonly wgslAssetHashMatch: boolean | null;
  readonly pageIssues: readonly string[];
  readonly hashes: { readonly webgpu: string[]; readonly webgl2: string[] };
}

function buildSummary(input: SummaryInput): Record<string, unknown> {
  const { checks, stages, stageDifferences } = input;
  const checksPassed = checks.filter((check) => check['pass'] === true).length;
  const stageOk = (stage: Record<string, unknown>): boolean => {
    const comparison = isRecord(stage['comparison']) ? stage['comparison'] : null;
    const present = isRecord(stage['presentComparison']) ? stage['presentComparison'] : null;
    return (
      comparison !== null &&
      comparison['passed'] === true &&
      present !== null &&
      present['passed'] === true &&
      stage['statsValid'] === true &&
      stage['graphValid'] === true &&
      stage['tileStatsValid'] === true
    );
  };
  const stagesPassed = stages.filter(stageOk).length;
  const groupOk = (group: string): boolean => {
    const inGroup = checks.filter((check) => check['group'] === group);
    return inGroup.length > 0 && inGroup.every((check) => check['pass'] === true);
  };
  const threshold = isRecord(stageDifferences?.['thresholds']) ? stageDifferences['thresholds'] : null;
  return {
    stagesTotal: stages.length,
    stagesPassed,
    checksTotal: checks.length,
    checksPassed,
    uniqueStageHashesWebgpu: new Set(input.hashes.webgpu).size,
    uniqueStageHashesWebgl2: new Set(input.hashes.webgl2).size,
    minStageDiffMismatchPixels: stageDifferences?.['minMismatchPixels'] ?? null,
    minStageDiffMaxChannelDelta: stageDifferences?.['minMaxChannelDelta'] ?? null,
    stageDiffThresholdMismatchPixels: threshold?.['minMismatchPixels'] ?? null,
    allStagePairsDiffer: stageDifferences?.['allPairsDiffer'] === true,
    animationOk: groupOk('animation'),
    typewriterOk: groupOk('text') || groupOk('typewriter'),
    rpgOk: groupOk('rpg'),
    screenshotOk: groupOk('screenshot'),
    cleanupOk: groupOk('cleanup'),
    diagnosticsEmpty: input.pageIssues.length === 0,
    wgslAssetHashMatch: input.wgslAssetHashMatch,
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
        diagnostics: [],
      });
    }
    return 1;
  }
  if (options.help) {
    printHelp();
    return 0;
  }

  const run = new RpgDemoRun();
  run.keepTemp = options.keepTemp;
  const uninstallSignals = installSignalHandlers(run);
  let browserPath: string | null = null;
  let browserVersion: string | null = null;
  let shaderArtifacts: ShaderArtifacts | null = null;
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
    const { bundle, artifacts, wgslSource } = await buildAndReadShaderArtifacts(shaderDir);
    shaderArtifacts = artifacts;
    if (wgslSource.length === 0) throw new Error('WGSL asset is empty');

    const bundleInfo = await buildPageBundle(runDir, bundle, wgslSource);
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

  const pageChecks =
    page !== null && Array.isArray(page['checks'])
      ? (page['checks'].filter(isRecord) as Array<Record<string, unknown>>)
      : [];
  const failedChecks = pageChecks
    .filter((check) => check['pass'] !== true)
    .map((check) => String(check['id'] ?? '?'));
  const pageOk = failure === null && page !== null && page['ok'] === true;
  const pageStages =
    page !== null && Array.isArray(page['stages'])
      ? (page['stages'].filter(isRecord) as Array<Record<string, unknown>>)
      : [];
  const stageDifferences =
    page !== null && isRecord(page['stageDifferences']) ? page['stageDifferences'] : null;
  const pageDiagnostics =
    page !== null && isRecord(page['diagnostics']) ? page['diagnostics'] : null;

  const shaderCheck =
    page !== null &&
    isRecord(page['shader']) &&
    isRecord(page['shader']['wgsl']) &&
    typeof page['shader']['wgsl']['hash'] === 'string'
      ? page['shader']['wgsl']['hash']
      : null;
  const wgslAssetHashMatch =
    shaderArtifacts !== null && shaderCheck !== null ? shaderArtifacts.wgsl.hash === shaderCheck : null;

  const diagnostics: string[] = [];
  if (run.exceptions.length > 0) diagnostics.push(`page exceptions: ${run.exceptions.length}`);
  for (const line of run.consoleLines) {
    if (line.startsWith('[error]')) diagnostics.push(`console error: ${line}`);
  }
  if (pageDiagnostics !== null) {
    for (const key of ['uncapturedErrors', 'glErrors', 'runtimeErrors'] as const) {
      const list = pageDiagnostics[key];
      if (Array.isArray(list) && list.length > 0) diagnostics.push(`page diagnostics.${key}: ${list.length}`);
    }
    const scope = isRecord(pageDiagnostics['errorScope']) ? pageDiagnostics['errorScope'] : null;
    if (scope !== null && scope['error'] !== null && scope['error'] !== undefined) {
      diagnostics.push(`page error scope: ${String(scope['error'])}`);
    }
    if (pageDiagnostics['deviceLostBeforeCleanup'] !== null && pageDiagnostics['deviceLostBeforeCleanup'] !== undefined) {
      diagnostics.push('page reported deviceLost before cleanup');
    }
    if (pageDiagnostics['deviceLostBeforeRawDestroy'] !== null && pageDiagnostics['deviceLostBeforeRawDestroy'] !== undefined) {
      diagnostics.push('page reported deviceLost before raw.destroy');
    }
  }
  if (wgslAssetHashMatch === false) diagnostics.push('WGSL asset hash mismatch between driver and page');

  const hashes = {
    webgpu: pageStages
      .map((stage) => (isRecord(stage['webgpu']) ? stage['webgpu']['hash'] : null))
      .filter((hash): hash is string => typeof hash === 'string'),
    webgl2: pageStages
      .map((stage) => (isRecord(stage['webgl2']) ? stage['webgl2']['hash'] : null))
      .filter((hash): hash is string => typeof hash === 'string'),
  };
  const summary = buildSummary({
    page,
    checks: pageChecks,
    stages: pageStages,
    stageDifferences,
    wgslAssetHashMatch,
    pageIssues: diagnostics,
    hashes,
  });

  const ok =
    pageOk &&
    diagnostics.length === 0 &&
    wgslAssetHashMatch !== false &&
    pageStages.length === STAGE_NAMES.length &&
    summary['stagesPassed'] === STAGE_NAMES.length &&
    summary['checksPassed'] === summary['checksTotal'] &&
    pageChecks.length > 0 &&
    summary['allStagePairsDiffer'] === true &&
    summary['uniqueStageHashesWebgpu'] === STAGE_NAMES.length &&
    summary['uniqueStageHashesWebgl2'] === STAGE_NAMES.length;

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
    } else if (diagnostics.length > 0) {
      error = `diagnostics not empty: ${diagnostics.slice(0, 5).join('; ')}`;
    } else {
      error = 'RPG demo spike did not pass.';
    }
  }

  const durationMs = Date.now() - startedAt;
  const pageDiagnosticsReport = {
    consoleLines: run.consoleLines.slice(-60),
    exceptions: run.exceptions.slice(-30),
    page: pageDiagnostics,
    ...(wgslAssetHashMatch === null ? {} : { wgslAssetHashMatch }),
  };

  const report: RpgDemoJsonReport = {
    spike: SPIKE_NAME,
    evidenceLevel: EVIDENCE_LEVEL,
    ok,
    exitCode: ok ? 0 : 1,
    ...(error === null ? {} : { error }),
    ...(browserPath === null
      ? {}
      : {
          runtime: {
            bun: Bun.version,
            platform: process.platform,
            arch: process.arch,
            chromeVersion: browserVersion ?? 'unknown',
          },
          browser: { path: browserPath, version: browserVersion ?? 'unknown' },
        }),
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
          ...(page['adapter'] === undefined ? {} : { adapter: page['adapter'] }),
          ...(page['webgl2'] === undefined ? {} : { webgl2: page['webgl2'] }),
          ...(page['devices'] === undefined ? {} : { devices: page['devices'] }),
          ...(page['shader'] === undefined ? {} : { shader: page['shader'] }),
          ...(page['atlases'] === undefined ? {} : { atlases: page['atlases'] }),
          ...(page['tiles'] === undefined ? {} : { tiles: page['tiles'] }),
          ...(page['assetUploads'] === undefined ? {} : { assetUploads: page['assetUploads'] }),
          ...(page['canvas'] === undefined ? {} : { canvas: page['canvas'] }),
          ...(page['walkToElder'] === undefined ? {} : { walkToElder: page['walkToElder'] }),
          ...(page['dialogue'] === undefined ? {} : { dialogue: page['dialogue'] }),
          ...(Array.isArray(page['stages']) ? { stages: page['stages'] } : {}),
          ...(page['stageDifferences'] === undefined ? {} : { stageDifferences: page['stageDifferences'] }),
          ...(page['animation'] === undefined ? {} : { animation: page['animation'] }),
          ...(page['typewriter'] === undefined ? {} : { typewriter: page['typewriter'] }),
          ...(page['rpg'] === undefined ? {} : { rpg: page['rpg'] }),
          ...(page['screenshot'] === undefined ? {} : { screenshot: page['screenshot'] }),
          ...(page['cleanup'] === undefined ? {} : { cleanup: page['cleanup'] }),
          ...(page['profile'] === undefined ? {} : { profile: page['profile'] }),
          checks: page['checks'],
        }),
    summary,
    diagnostics,
    pageDiagnostics: pageDiagnosticsReport,
  };

  // Validate the top-level JSON report contract; a contract failure is a spike failure.
  const reportValidation = validateRpgDemoReport(report, report.exitCode);
  let finalReport: RpgDemoJsonReport = report;
  if (!reportValidation.valid) {
    const contractError = `report contract invalid: ${reportValidation.errors.slice(0, 8).join('; ')}`;
    finalReport = {
      ...report,
      ok: false,
      exitCode: 1,
      error: report.error === undefined ? contractError : `${report.error}; ${contractError}`,
    };
  }

  let outPath: string | null = null;
  if (options.out !== null) {
    try {
      outPath = writeReportFile(options.out, finalReport);
    } catch (writeError) {
      const message = `failed to write --out file ${options.out}: ${errorMessage(writeError)}`;
      console.error(`FAIL: ${message}`);
      finalReport = {
        ...finalReport,
        ok: false,
        exitCode: 1,
        error: finalReport.error === undefined ? message : `${finalReport.error}; ${message}`,
      };
    }
  }

  if (options.json) {
    emitJsonReport(finalReport);
    printSummary(finalReport, { stderrTail: run.stderrTail, failure, outPath }, (line) => console.error(line));
  } else {
    printSummary(finalReport, { stderrTail: run.stderrTail, failure, outPath }, (line) => console.log(line));
  }
  return finalReport.exitCode;
}

if (import.meta.main) {
  const exitCode = await main();
  process.exit(exitCode);
}
