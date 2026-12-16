#!/usr/bin/env bun
/**
 * VentoGame WebGL2 real-browser pixel verification driver (spike, G3 helper).
 *
 * What this proves:
 *   A real Chromium running headless(by default) on THIS host loads a Bun-bundled page
 *   that drives the actual WebGL2GraphicsDevice (packages/graphics) through real WebGL2
 *   calls: FBO RenderTargets, generated GLSL ES 3.00 shaders (built by naga at build
 *   time, never hand-written), UBO + texture + sampler bindings, viewport/scissor
 *   (top-left origin), alpha blend, depth test, FBO colorTexture sampling across passes,
 *   RenderTarget resize, and pixel assertions via device.readPixels.
 *
 * What this does NOT prove:
 *   Real-device acceptance (Android WebView / WeChat MiniGame / Douyin MiniGame / iOS
 *   Safari), real mobile GPU driver compatibility, or performance. It is level-2
 *   evidence (headless Chromium on this host); SwiftShader only proves software
 *   semantics. See README.md.
 *
 * Usage:
 *   bun run tools/spikes/webgl2-pixels/run.ts [--json] [--out <file>] [--headless=true|false]
 *
 * Environment:
 *   CHROME_PATH      explicit Chrome/Chromium executable (must exist)
 *   CHROME_FLAGS     extra whitespace-separated Chrome flags (e.g. swiftshader)
 *   SPIKE_SHADER_DIR override dist/shaders (default <repo>/dist/shaders)
 *   PLAYWRIGHT_BROWSERS_PATH override Playwright browser cache discovery
 *
 * Zero npm dependencies: CDP uses Bun's built-in WebSocket + fetch against Chrome's
 * --remote-debugging-port=0; no Playwright / Puppeteer / Chrome driver library.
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

import { buildShaders } from '../../build-shaders';
import { validatePixelResult } from './check-json';
import type { PixelPageResult } from './page';

const SPIKE_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SPIKE_DIR, '..', '..', '..');
const PAGE_TS_FILE = join(SPIKE_DIR, 'page.ts');
const SHADER_DIR = resolve(
  process.env.SPIKE_SHADER_DIR?.trim() || join(REPO_ROOT, 'dist', 'shaders'),
);
const SHADER_FILES = {
  vertex: 'basic.vertex.webgl2.glsl',
  fragment: 'basic.fragment.webgl2.glsl',
  meta: 'basic.webgl2.meta.json',
} as const;
const RUN_DIR_PREFIX = 'vento-webgl2-pixels-';
const PROFILE_DIR_NAME = 'profile';
const BROWSER_START_TIMEOUT_MS = 20_000;
const PAGE_TIMEOUT_MS = 45_000;
const SPIKE_NAME = 'webgl2-pixels';
const EVIDENCE_LEVEL = 'headless-browser-webgl2';

export interface DriverOptions {
  readonly json: boolean;
  readonly out: string | null;
  readonly headless: boolean;
  readonly help: boolean;
}

export function parseDriverOptions(argv: readonly string[]): DriverOptions {
  const options: { json: boolean; out: string | null; headless: boolean; help: boolean } = {
    json: false,
    out: null,
    headless: true,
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
            `Unknown argument: ${arg} (supported: --json, --out <file>, --headless=true|false, --help)`,
          );
        }
        break;
    }
  }
  return options;
}

function printHelp(): void {
  console.log(`VentoGame WebGL2 real-browser pixel verification (spike)

Usage:
  bun run tools/spikes/webgl2-pixels/run.ts [--json] [--out <file>] [--headless=true|false]

Options:
  --json                print ONLY one JSON object to stdout (summary goes to stderr)
  --out <file>          also write the JSON report to <file> (all modes)
  --headless=true|false launch Chrome headless (default true) or headed
  --help, -h            show this help

Environment:
  CHROME_PATH               Chrome/Chromium executable override (must exist)
  CHROME_FLAGS              extra Chrome flags, e.g. "--use-angle=swiftshader --enable-unsafe-swiftshader"
  SPIKE_SHADER_DIR          directory containing generated shader artifacts (default dist/shaders)
  PLAYWRIGHT_BROWSERS_PATH  override the Playwright browser cache root

Exit code:
  0   all pixel checks passed and resources cleaned up
  1   browser/build/page/pixel/argument/cleanup failure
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
          join(
            base,
            sub,
            'Google Chrome for Testing.app',
            'Contents',
            'MacOS',
            'Google Chrome for Testing',
          ),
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

export interface ShaderArtifactStatus {
  readonly dir: string;
  readonly files: readonly ShaderArtifactFile[];
  readonly allPresent: boolean;
}

function inspectShaderArtifacts(): ShaderArtifactStatus {
  const files = Object.values(SHADER_FILES).map((name) => {
    const path = join(SHADER_DIR, name);
    let present = false;
    let bytes: number | null = null;
    try {
      const info = statSync(path);
      present = info.isFile();
      if (present) bytes = info.size;
    } catch {
      // missing artifact: kept as present=false and reported by caller
    }
    return { name, present, bytes };
  });
  return {
    dir: SHADER_DIR,
    files,
    allPresent: files.every((file) => file.present && (file.bytes ?? 0) > 0),
  };
}

async function ensureShaderArtifacts(): Promise<ShaderArtifactStatus> {
  let status = inspectShaderArtifacts();
  if (status.allPresent) return status;
  console.error(
    `Generated shader artifacts missing/incomplete under ${SHADER_DIR}; building via tools/build-shaders.ts...`,
  );
  await buildShaders({ outputDir: SHADER_DIR, skipCargoBuild: false, verbose: false });
  status = inspectShaderArtifacts();
  if (!status.allPresent) {
    throw new Error(
      `Generated shader artifacts are still incomplete under ${SHADER_DIR} after buildShaders(); ` +
        'run "bun run build:shaders" manually and check cargo/vento-shader-compiler.',
    );
  }
  return status;
}

interface ShaderBundle {
  readonly vertex: { readonly file: string; readonly code: string };
  readonly fragment: { readonly file: string; readonly code: string };
  readonly meta: unknown;
}

function readShaderBundle(): ShaderBundle {
  const vertexFile = SHADER_FILES.vertex;
  const fragmentFile = SHADER_FILES.fragment;
  const metaFile = SHADER_FILES.meta;
  const metaText = readFileSync(join(SHADER_DIR, metaFile), 'utf8');
  let meta: unknown;
  try {
    meta = JSON.parse(metaText);
  } catch (error) {
    throw new Error(`failed to parse ${metaFile}: ${errorMessage(error)}`);
  }
  return {
    vertex: { file: vertexFile, code: readFileSync(join(SHADER_DIR, vertexFile), 'utf8') },
    fragment: { file: fragmentFile, code: readFileSync(join(SHADER_DIR, fragmentFile), 'utf8') },
    meta,
  };
}

function createRunDir(): string {
  return mkdtempSync(join(tmpdir(), RUN_DIR_PREFIX));
}

function cleanupRunDir(runDir: string): void {
  const absolute = resolve(runDir);
  const root = resolve(tmpdir());
  const name = basename(absolute);
  // Only delete the exact temp directory this run created (direct child of tmpdir
  // with the spike-specific mkdtemp prefix); never touch a user directory.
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

const PAGE_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>VentoGame WebGL2 pixels</title>
    <style>
      body { margin: 16px; font: 13px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace; background: #111; color: #ddd; }
      canvas { border: 1px solid #555; }
      pre { white-space: pre-wrap; }
    </style>
  </head>
  <body>
    <pre id="status">running…</pre>
    <script src="/page.js"></script>
  </body>
</html>
`;

async function buildPageBundle(
  runDir: string,
  shaderBundle: ShaderBundle,
): Promise<{ readonly file: string; readonly bytes: number }> {
  const defineValue = JSON.stringify(shaderBundle);
  let result: Awaited<ReturnType<typeof Bun.build>>;
  try {
    result = await Bun.build({
      entrypoints: [PAGE_TS_FILE],
      target: 'browser',
      format: 'iife',
      minify: false,
      define: { __VENTO_SHADER_BUNDLE__: defineValue },
    });
  } catch (error) {
    throw new Error(`Bun.build threw while bundling page.ts: ${errorMessage(error)}`);
  }
  if (!result.success) {
    const logs = result.logs
      .map((log) => {
        if (isRecord(log) && typeof log.message === 'string') return log.message;
        return String(log);
      })
      .join('\n');
    throw new Error(`Bun.build failed for page.ts${logs.length > 0 ? `:\n${logs}` : ''}`);
  }
  const output = result.outputs[0];
  if (output === undefined) {
    throw new Error('Bun.build produced no output for page.ts');
  }
  const text = await output.text();
  const file = join(runDir, 'page.js');
  writeFileSync(file, text);
  writeFileSync(join(runDir, 'index.html'), PAGE_HTML);
  return { file, bytes: Buffer.byteLength(text) };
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
      if (url.pathname === '/page.js') {
        return new Response(Bun.file(join(runDir, 'page.js')), {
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
    '--window-size=256,256',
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
            (target): target is Record<string, unknown> =>
              isRecord(target) && target.type === 'page',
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
  throw new Error(
    `Timed out waiting for a CDP page target after ${timeoutMs}ms (${lastError}).`,
  );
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
            new Error(
              `CDP error ${message.error.code ?? '?'}: ${message.error.message ?? 'unknown'}`,
            ),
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
          // closing an already failed socket is best-effort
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
): Promise<PixelPageResult> {
  const deadline = Date.now() + timeoutMs;
  let lastError: string | null = null;
  while (Date.now() < deadline) {
    try {
      const response = await withTimeout(
        client.send('Runtime.evaluate', {
          expression: 'window.__VENTO_WEBGL2_PIXELS_RESULT__',
          returnByValue: true,
        }),
        10_000,
        'Runtime.evaluate',
      );
      if (!isRecord(response)) {
        lastError = 'malformed Runtime.evaluate response';
      } else if (response.exceptionDetails !== undefined) {
        lastError = describeExceptionDetails(response.exceptionDetails);
      } else {
        const remote = response.result;
        if (isRecord(remote) && remote.type === 'object' && 'value' in remote) {
          const validation = validatePixelResult(remote.value);
          if (validation.valid) return remote.value as PixelPageResult;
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
  const errors =
    pageErrors.length > 0 ? `\npage exceptions:\n${pageErrors.slice(-10).join('\n')}` : '';
  const consoleText =
    consoleLines.length > 0
      ? `\npage console (tail):\n${consoleLines.slice(-20).join('\n')}`
      : '';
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

class PixelRun {
  server: ReturnType<typeof Bun.serve> | null = null;
  proc: ChromeProcess | null = null;
  client: CdpClient | null = null;
  runDir: string | null = null;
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
      // best-effort: socket may already be gone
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
        // stderr capture is diagnostic only
      }
    }
    if (this.server !== null) {
      try {
        this.server.stop(true);
      } catch (error) {
        console.warn(`Failed to stop page server: ${errorMessage(error)}`);
      }
    }
    if (this.runDir !== null) {
      cleanupRunDir(this.runDir);
    }
  }
}

function installSignalHandlers(run: PixelRun): () => void {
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

interface Diagnostics {
  readonly consoleLines: readonly string[];
  readonly exceptions: readonly string[];
}

export interface PixelJsonReport {
  readonly spike: typeof SPIKE_NAME;
  readonly evidenceLevel: typeof EVIDENCE_LEVEL;
  readonly ok: boolean;
  readonly exitCode: number;
  readonly error?: string;
  readonly browser?: { readonly path: string; readonly version: string };
  readonly args?: readonly string[];
  readonly pageUrl?: string;
  readonly headless?: boolean;
  readonly shaderArtifacts?: ShaderArtifactStatus;
  readonly bundleBytes?: number;
  readonly page?: PixelPageResult;
  readonly diagnostics?: Diagnostics;
}

function writeReportFile(outPath: string, report: PixelJsonReport): string {
  const absolute = resolve(process.cwd(), outPath);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  return absolute;
}

function formatValue(value: unknown): string {
  try {
    const text = JSON.stringify(value);
    if (text === undefined) return String(value);
    return text.length > 220 ? `${text.slice(0, 217)}...` : text;
  } catch {
    return String(value);
  }
}

function printSummary(
  report: PixelJsonReport,
  extra: {
    readonly stderrTail: readonly string[];
    readonly failure: string | null;
    readonly outPath: string | null;
  },
  write: (line: string) => void,
): void {
  write('== VentoGame WebGL2 real-browser pixel suite (spike) ==');
  if (report.browser !== undefined) {
    write(`browser: ${report.browser.path}`);
    write(`version: ${report.browser.version}`);
  }
  if (report.args !== undefined) {
    write(
      `args (excluding temp --user-data-dir): ${report.args
        .filter((arg) => !arg.startsWith('--user-data-dir='))
        .join(' ')}`,
    );
  }
  if (report.pageUrl !== undefined) write(`page: ${report.pageUrl}`);
  if (report.headless !== undefined) write(`headless: ${String(report.headless)}`);
  if (report.shaderArtifacts !== undefined) {
    write(`shader dir: ${report.shaderArtifacts.dir}`);
    for (const file of report.shaderArtifacts.files) {
      write(
        `  ${file.present ? 'found' : 'MISSING'} ${file.name}${file.bytes !== null ? ` (${file.bytes} bytes)` : ''}`,
      );
    }
  }
  if (report.bundleBytes !== undefined) write(`bundled page.js: ${report.bundleBytes} bytes`);
  const page = report.page;
  if (page !== undefined) {
    write(`glRenderer: ${page.glRenderer ?? '(null)'}`);
    write(`glVersion: ${page.glVersion ?? '(null)'}`);
    if (page.sampleCount !== undefined) write(`sampleCount: ${page.sampleCount}`);
    const passed = page.checks.filter((check) => check.pass).length;
    write(`checks: ${passed}/${page.checks.length} passed`);
    for (const check of page.checks) {
      write(`  ${check.pass ? 'PASS' : 'FAIL'} ${check.name}${check.detail ? ` — ${check.detail}` : ''}`);
      if (!check.pass) {
        write(`    expected: ${formatValue(check.expected)}`);
        write(`    actual:   ${formatValue(check.actual)}`);
      }
    }
    if (page.error !== undefined) write(`page error: ${page.error}`);
  }
  if (report.error !== undefined) write(`error: ${report.error}`);
  if (extra.failure !== null && report.page === undefined) {
    write(`failure: ${extra.failure}`);
    write(`--- chrome stderr tail ---\n${formatStderrTail(extra.stderrTail)}`);
  }
  if (report.diagnostics !== undefined) {
    if (report.diagnostics.consoleLines.length > 0) {
      write('page console (tail):');
      for (const line of report.diagnostics.consoleLines.slice(-20)) write(`  ${line}`);
    }
    if (report.diagnostics.exceptions.length > 0) {
      write('page exceptions:');
      for (const line of report.diagnostics.exceptions.slice(-10)) write(`  ${line}`);
    }
  }
  if (extra.outPath !== null) write(`report written to: ${extra.outPath}`);
  write(
    'evidence level: level 2 — real headless Chromium WebGL2 on this host (CI-level). ' +
      'NOT real-device / WeChat / Android WebView validation.',
  );
  write(`result: ${report.ok ? 'PASS' : 'FAIL'}`);
}

async function main(): Promise<number> {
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

  const run = new PixelRun();
  const uninstallSignals = installSignalHandlers(run);
  let browserPath: string | null = null;
  let browserVersion: string | null = null;
  let artifacts: ShaderArtifactStatus | null = null;
  let chromeArgs: string[] | null = null;
  let pageUrl: string | null = null;
  let bundleBytes: number | null = null;
  let page: PixelPageResult | null = null;
  let failure: string | null = null;

  try {
    browserPath = findBrowser();
    browserVersion = readBrowserVersion(browserPath);
    artifacts = await ensureShaderArtifacts();
    const shaderBundle = readShaderBundle();
    const runDir = createRunDir();
    run.runDir = runDir;
    const bundleInfo = await buildPageBundle(runDir, shaderBundle);
    bundleBytes = bundleInfo.bytes;

    const server = startPageServer(runDir);
    run.server = server;
    const url = `http://127.0.0.1:${server.port}/`;
    pageUrl = url;

    const profileDir = join(runDir, PROFILE_DIR_NAME);
    mkdirSync(profileDir, { recursive: true });
    const args = buildChromeArgs(profileDir, options.headless);
    chromeArgs = args;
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

  const pageFailed = page !== null && page.ok !== true;
  const failedChecks =
    page === null ? [] : page.checks.filter((check) => !check.pass).map((check) => check.name);
  const ok = failure === null && page !== null && page.ok === true && failedChecks.length === 0;
  let error: string | null = null;
  if (!ok) {
    if (failure !== null) {
      error = failure;
    } else if (page === null) {
      error = 'spike did not produce a page result';
    } else if (page.error !== undefined) {
      error = page.error;
    } else if (pageFailed && failedChecks.length > 0) {
      error = `pixel checks failed: ${failedChecks.join(', ')}`;
    } else {
      error = 'WebGL2 pixel suite did not pass.';
    }
  }

  const diagnostics: Diagnostics | null =
    run.consoleLines.length > 0 || run.exceptions.length > 0
      ? { consoleLines: run.consoleLines.slice(-40), exceptions: run.exceptions.slice(-20) }
      : null;

  let report: PixelJsonReport = {
    spike: SPIKE_NAME,
    evidenceLevel: EVIDENCE_LEVEL,
    ok,
    exitCode: ok ? 0 : 1,
    ...(error === null ? {} : { error }),
    ...(browserPath === null
      ? {}
      : { browser: { path: browserPath, version: browserVersion ?? 'unknown' } }),
    ...(chromeArgs === null ? {} : { args: chromeArgs }),
    ...(pageUrl === null ? {} : { pageUrl }),
    headless: options.headless,
    ...(artifacts === null ? {} : { shaderArtifacts: artifacts }),
    ...(bundleBytes === null ? {} : { bundleBytes }),
    ...(page === null ? {} : { page }),
    ...(diagnostics === null ? {} : { diagnostics }),
  };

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

  const write = options.json ? (line: string) => console.error(line) : (line: string) => console.log(line);
  printSummary(report, { stderrTail: run.stderrTail, failure, outPath }, write);
  if (options.json) {
    emitJsonReport(report);
  } else if (!report.ok) {
    console.error(`FAIL: ${report.error ?? 'unknown failure'}`);
  }
  if (report.exitCode !== 0 && report.page === undefined && run.proc !== null) {
    console.error(`--- chrome stderr tail ---\n${formatStderrTail(run.stderrTail)}`);
  }
  return report.exitCode;
}

if (import.meta.main) {
  process.exit(await main());
}
