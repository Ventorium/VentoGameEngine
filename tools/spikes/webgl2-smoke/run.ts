#!/usr/bin/env bun
/**
 * VentoGame WebGL2 real-browser smoke (spike driver) — no third-party dependency.
 *
 * What this proves:
 *   A real Chromium (system Chrome or Playwright-cached Chrome for Testing) running
 *   headless on THIS host can create a WebGL2 context, clear the default framebuffer
 *   and read back exact RGBA bytes with readPixels. If generated shader artifacts
 *   exist under dist/shaders, it also compiles and links the generated GLSL ES 3.00
 *   vertex/fragment pair (no hand-written GLSL).
 *
 * What this does NOT prove:
 *   Real-device acceptance. It is not an Android WebView, WeChat MiniGame or
 *   Douyin MiniGame validation, and a software renderer result is not a performance
 *   result. See README.md for the evidence ladder.
 *
 * Usage:
 *   bun tools/spikes/webgl2-smoke/run.ts [--json] [--require-shaders]
 *
 * Output:
 *   Default mode prints the human summary to stdout.
 *   With --json, stdout contains exactly one JSON object (no human summary);
 *   the human summary and diagnostics go to stderr. Help text is plain text.
 *
 * Environment:
 *   CHROME_PATH        explicit Chromium/Chrome executable (fails if it does not exist)
 *   CHROME_FLAGS       extra whitespace-separated flags, e.g. "--use-angle=swiftshader"
 *   SPIKE_SHADER_DIR   override dist/shaders (default: <repo>/dist/shaders)
 *   PLAYWRIGHT_BROWSERS_PATH  override ~/Library/Caches/ms-playwright discovery
 *
 * The driver launches Chrome with --remote-debugging-port=0 and talks to it over
 * the built-in Bun WebSocket (raw CDP). It intentionally adds no npm dependency.
 */

import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const SPIKE_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SPIKE_DIR, '..', '..', '..');
const INDEX_FILE = join(SPIKE_DIR, 'index.html');
const PAGE_JS_FILE = join(SPIKE_DIR, 'page.js');
const SHADER_DIR = resolve(
  process.env.SPIKE_SHADER_DIR?.trim() || join(REPO_ROOT, 'dist', 'shaders'),
);
const SHADER_FILES = [
  'basic.vertex.webgl2.glsl',
  'basic.fragment.webgl2.glsl',
  'basic.webgl2.meta.json',
] as const;
const BROWSER_START_TIMEOUT_MS = 20_000;
const PAGE_TIMEOUT_MS = 30_000;
const PROFILE_PREFIX = 'vento-webgl2-spike-';

interface Options {
  json: boolean;
  requireShaders: boolean;
  help: boolean;
}

interface LimitParameterResult {
  readonly pname: number | null;
  readonly constantPresent: boolean;
  readonly value: number | null;
  readonly glError: string | null;
  readonly threw?: string | null;
  readonly extraErrors?: readonly string[];
  readonly extension?: string;
  readonly extensionAvailable?: boolean;
}

interface LimitsResult {
  readonly tested: boolean;
  readonly source: string;
  readonly parameters: Readonly<Record<string, LimitParameterResult>>;
}

interface CapsExtensionResult {
  readonly extension: string;
  readonly available: boolean;
  readonly glError: string | null;
  readonly threw?: string | null;
}

interface CapsResult {
  readonly tested: boolean;
  readonly extensions: Readonly<Record<string, CapsExtensionResult>>;
}

interface StrideAttemptResult {
  readonly stride: number;
  readonly call: string;
  readonly glError: string;
  readonly accepted: boolean;
  readonly threw?: string | null;
  readonly errorsBefore: readonly string[];
  readonly leftoverErrors: readonly string[];
}

interface StrideResult {
  readonly tested: boolean;
  readonly maxVertexAttribStrideConstant: {
    readonly name: string;
    readonly constant: number;
    readonly present: boolean | null;
    readonly type: string | null;
    readonly value: number | null;
  };
  readonly getParameterQuery: {
    readonly pname: number;
    readonly queried: boolean;
    readonly value: number | null;
    readonly returnedNull: boolean | null;
    readonly glError: string | null;
    readonly threw?: string | null;
  };
  readonly attempts: readonly StrideAttemptResult[];
  readonly setup: {
    readonly vaoCreated: boolean;
    readonly bufferCreated: boolean;
    readonly bufferBytes?: number;
    readonly attributeIndex?: number;
    readonly componentCount?: number;
    readonly glError: string | null;
    readonly threw?: string | null;
  } | null;
  readonly cleanup: {
    readonly tested: boolean;
    readonly vaoDeleted?: boolean;
    readonly bufferDeleted?: boolean;
    readonly threw?: string | null;
    readonly glErrorAfterCleanup: readonly string[];
  };
}

interface PageResult {
  readonly ok: boolean;
  readonly failure: string | null;
  readonly diagnostics: { readonly userAgent?: string };
  readonly webgl2: {
    readonly available: boolean;
    readonly contextCreationError: string | null;
    readonly version: string | null;
    readonly shadingLanguageVersion: string | null;
    readonly vendor: string | null;
    readonly renderer: string | null;
    readonly debugRendererInfo: {
      readonly available?: boolean;
      readonly vendor?: string | null;
      readonly renderer?: string | null;
    };
    readonly extensions: readonly string[];
    readonly limits?: LimitsResult;
    readonly caps?: CapsResult;
    readonly stride?: StrideResult;
  };
  readonly pixel: {
    readonly tested: boolean;
    readonly passed: boolean;
    readonly expected: readonly number[];
    readonly actual: readonly number[] | null;
    readonly glError: string | null;
  };
  readonly shaders: {
    readonly status: 'passed' | 'failed' | 'skipped';
    readonly error: string | null;
  };
}

interface ShaderArtifactStatus {
  readonly dir: string;
  readonly files: readonly { readonly name: string; readonly present: boolean; readonly bytes: number | null }[];
  readonly allPresent: boolean;
}

interface JsonReport {
  readonly spike: 'webgl2-real-browser';
  readonly evidenceLevel: 'headless-browser-webgl2';
  readonly ok: boolean;
  readonly exitCode: number;
  readonly error?: string;
  readonly browser?: { readonly path: string; readonly version: string };
  readonly args?: readonly string[];
  readonly pageUrl?: string;
  readonly shaderArtifacts?: ShaderArtifactStatus;
  readonly page?: PageResult;
}

interface CdpMessage {
  readonly id?: number;
  readonly method?: string;
  readonly params?: unknown;
  readonly result?: unknown;
  readonly error?: { readonly code?: number; readonly message?: string };
}

type ChromeProcess = Bun.Subprocess<'ignore', 'ignore', 'pipe'>;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function emitJsonReport(report: JsonReport): void {
  // stdout must stay machine-readable: exactly one JSON object, nothing else.
  console.log(JSON.stringify(report, null, 2));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function parseOptions(argv: readonly string[]): Options {
  const options: Options = { json: false, requireShaders: false, help: false };
  for (const arg of argv) {
    switch (arg) {
      case '--json':
        options.json = true;
        break;
      case '--require-shaders':
        options.requireShaders = true;
        break;
      case '--help':
      case '-h':
        options.help = true;
        break;
      default:
        throw new Error(
          `Unknown argument: ${arg} (supported: --json, --require-shaders, --help)`,
        );
    }
  }
  return options;
}

function printHelp(): void {
  console.log(`VentoGame WebGL2 real-browser smoke (spike)

Usage:
  bun tools/spikes/webgl2-smoke/run.ts [--json] [--require-shaders]

Options:
  --json             print ONLY one JSON object to stdout (human summary goes to stderr)
  --require-shaders  fail if generated shader artifacts are missing/skipped
  --help, -h         show this help

Environment:
  CHROME_PATH        Chromium/Chrome executable override (must exist)
  CHROME_FLAGS       extra Chrome flags, e.g. "--use-angle=swiftshader --enable-unsafe-swiftshader"
  SPIKE_SHADER_DIR   directory containing the generated shader artifacts
  PLAYWRIGHT_BROWSERS_PATH  override the Playwright browser cache root

Exit code:
  0  WebGL2 + exact readPixels passed (and shaders passed, or were skipped unless
     --require-shaders is set)
  1  browser/launch/page/pixel/shader/argument failure
  130  interrupted by SIGINT (Chrome/server/temp profile are cleaned up first)
  143  terminated by SIGTERM (Chrome/server/temp profile are cleaned up first)

With --json, stdout is exactly one JSON object; diagnostics and the human summary
go to stderr. --help takes precedence and prints plain text to stdout.
`);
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

function inspectShaderArtifacts(): ShaderArtifactStatus {
  const files = SHADER_FILES.map((name) => {
    const path = join(SHADER_DIR, name);
    let present = false;
    let bytes: number | null = null;
    try {
      const info = statSync(path);
      present = info.isFile();
      if (present) bytes = info.size;
    } catch {
      // missing artifact: kept as present=false and reported by the caller
    }
    return { name, present, bytes };
  });
  return {
    dir: SHADER_DIR,
    files,
    allPresent: files.every((file) => file.present),
  };
}

function contentTypeForShader(name: string): string {
  if (name.endsWith('.json')) return 'application/json; charset=utf-8';
  return 'text/plain; charset=utf-8';
}

function handleRequest(request: Request, shaderDir: string): Response {
  const url = new URL(request.url);
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method Not Allowed', { status: 405 });
  }
  if (url.pathname === '/' || url.pathname === '/index.html') {
    return new Response(Bun.file(INDEX_FILE), {
      headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
    });
  }
  if (url.pathname === '/page.js') {
    return new Response(Bun.file(PAGE_JS_FILE), {
      headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' },
    });
  }
  if (url.pathname.startsWith('/shaders/')) {
    const name = url.pathname.slice('/shaders/'.length);
    if (
      name.length === 0 ||
      name === '.' ||
      name === '..' ||
      name.includes('..') ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)
    ) {
      return new Response('Bad shader path', { status: 400 });
    }
    const absolute = resolve(shaderDir, name);
    if (!absolute.startsWith(resolve(shaderDir) + sep) || !isFile(absolute)) {
      return new Response('Shader artifact not found', { status: 404 });
    }
    return new Response(Bun.file(absolute), {
      headers: { 'content-type': contentTypeForShader(name), 'cache-control': 'no-store' },
    });
  }
  return new Response('Not Found', { status: 404 });
}

function startSpikeServer(shaderDir: string) {
  return Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      return handleRequest(request, shaderDir);
    },
  });
}

function pushTail(lines: string[], line: string): void {
  if (!line) return;
  lines.push(line);
  if (lines.length > 120) lines.splice(0, lines.length - 120);
}

async function captureStderr(
  stream: ReadableStream<Uint8Array>,
  tail: string[],
): Promise<void> {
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
    // stderr capture is diagnostic only; never fail the spike because of it
  } finally {
    reader.releaseLock();
  }
}

function formatStderrTail(tail: readonly string[]): string {
  return tail.length > 0 ? tail.slice(-40).join('\n') : '(empty)';
}

function buildChromeArgs(profileDir: string): string[] {
  const args = [
    '--headless=new',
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
    '--window-size=64,64',
  ];
  const extra = (process.env.CHROME_FLAGS ?? '')
    .trim()
    .split(/\s+/)
    .filter((flag) => flag.length > 0);
  return [...args, ...extra];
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

async function findPageTarget(
  port: number,
  pageUrl: string,
  timeoutMs: number,
): Promise<string> {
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

function isPageResult(value: unknown): value is PageResult {
  if (!isRecord(value)) return false;
  if (typeof value.ok !== 'boolean') return false;
  if (!isRecord(value.webgl2) || !isRecord(value.pixel) || !isRecord(value.shaders)) return false;
  return true;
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
): Promise<PageResult> {
  const deadline = Date.now() + timeoutMs;
  let lastError: string | null = null;
  while (Date.now() < deadline) {
    try {
      const response = await withTimeout(
        client.send('Runtime.evaluate', {
          expression: 'window.__SPIKE_RESULT__',
          awaitPromise: true,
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
          if (isPageResult(remote.value)) return remote.value;
          lastError = 'window.__SPIKE_RESULT__ resolved but does not look like a spike result';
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
    pageErrors.length > 0
      ? `\npage exceptions:\n${pageErrors.slice(-10).join('\n')}`
      : '';
  throw new Error(
    `Page did not produce a result within ${timeoutMs}ms` +
      `${lastError ? ` (last error: ${lastError})` : ''}.${errors}`,
  );
}

function isProcessExited(proc: ChromeProcess): boolean {
  return proc.exitCode !== null || proc.signalCode !== null;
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

function cleanupProfile(profileDir: string): void {
  const absolute = resolve(profileDir);
  const root = resolve(tmpdir());
  const name = basename(absolute);
  // Only ever delete the profile directory this spike created: a direct child of
  // the OS temp dir whose name carries the spike-specific mkdtemp prefix. Never
  // touch a user directory, even if a path is passed here by mistake.
  if (dirname(absolute) !== root || !name.startsWith(PROFILE_PREFIX)) {
    console.warn(
      `Skip temp profile cleanup: ${absolute} is not a ${PROFILE_PREFIX}* directory directly under ${root}`,
    );
    return;
  }
  try {
    rmSync(absolute, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch (error) {
    console.warn(`Failed to remove temp profile ${absolute}: ${errorMessage(error)}`);
  }
}

/**
 * Tracks everything this run created so normal exits, thrown errors and
 * SIGINT/SIGTERM all end in the same idempotent cleanup.
 */
class SpikeRun {
  server: ReturnType<typeof Bun.serve> | null = null;
  proc: ChromeProcess | null = null;
  client: CdpClient | null = null;
  profileDir: string | null = null;
  stderrTail: string[] = [];
  stderrCapture: Promise<void> | null = null;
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
      // best-effort: the DevTools socket may already be gone
    }
    if (this.proc !== null) {
      try {
        await stopChrome(this.proc);
      } catch (error) {
        console.warn(`Failed to stop Chrome: ${errorMessage(error)}`);
      }
    }
    if (this.stderrCapture !== null) {
      // Give the pipe a moment to drain after Chrome exits; never let a stuck
      // stderr reader keep the cleanup from reaching the server/profile steps.
      try {
        await Promise.race([this.stderrCapture, Bun.sleep(1000)]);
      } catch {
        // stderr capture is diagnostic only; cleanup must continue
      }
    }
    if (this.server !== null) {
      try {
        this.server.stop(true);
      } catch (error) {
        console.warn(`Failed to stop spike server: ${errorMessage(error)}`);
      }
    }
    if (this.profileDir !== null) {
      cleanupProfile(this.profileDir);
    }
  }
}

function installSignalHandlers(run: SpikeRun): () => void {
  let handlingSignal = false;
  const handle = (signal: 'SIGINT' | 'SIGTERM'): void => {
    const exitCode = signal === 'SIGINT' ? 130 : 143;
    run.interrupted = true;
    run.signalExitCode = exitCode;
    if (handlingSignal) {
      // A second signal means the user does not want to wait for cleanup.
      process.exit(exitCode);
    }
    handlingSignal = true;
    console.error(`\nReceived ${signal}; cleaning up Chrome, server and temp profile...`);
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

function printSummary(info: {
  browserPath: string;
  browserVersion: string;
  args: readonly string[];
  pageUrl: string;
  artifacts: ShaderArtifactStatus;
  page: PageResult;
  requireShaders: boolean;
  ok: boolean;
}, write: (line: string) => void): void {
  const { page } = info;
  write('== VentoGame WebGL2 real-browser smoke (spike) ==');
  write(`browser: ${info.browserPath}`);
  write(`version: ${info.browserVersion}`);
  write(
    `args (excluding temp --user-data-dir): ${info.args
      .filter((arg) => !arg.startsWith('--user-data-dir='))
      .join(' ')}`,
  );
  write(`page: ${info.pageUrl}`);
  write(`shader dir: ${info.artifacts.dir}`);
  for (const file of info.artifacts.files) {
    write(
      `  ${file.present ? 'found' : 'MISSING'} ${file.name}${file.bytes !== null ? ` (${file.bytes} bytes)` : ''}`,
    );
  }
  write(`webgl2 context: ${page.webgl2.available ? 'AVAILABLE' : 'UNAVAILABLE'}`);
  if (!page.webgl2.available) {
    write(
      `  context creation error: ${page.webgl2.contextCreationError ?? '(none reported)'}`,
    );
  } else {
    write(`  version: ${page.webgl2.version ?? '(null)'}`);
    write(`  GLSL: ${page.webgl2.shadingLanguageVersion ?? '(null)'}`);
    write(
      `  vendor/renderer: ${page.webgl2.vendor ?? '(null)'} / ${page.webgl2.renderer ?? '(null)'}`,
    );
    const debug = page.webgl2.debugRendererInfo;
    write(
      `  WEBGL_debug_renderer_info: ${
        debug.available
          ? `${debug.vendor ?? '?'} / ${debug.renderer ?? '?'}`
          : 'unavailable'
      }`,
    );
    write(`  extensions: ${page.webgl2.extensions.length}`);
    const limits = page.webgl2.limits;
    if (limits?.tested) {
      write('limits (gl.getParameter, actual values):');
      for (const [name, entry] of Object.entries(limits.parameters)) {
        const value = entry.value === null ? '(null)' : String(entry.value);
        const error =
          entry.glError !== null && entry.glError !== 'NO_ERROR'
            ? ` glError=${entry.glError}`
            : '';
        write(`  ${name}: ${value}${error}`);
      }
    } else {
      write('limits: NOT PROBED');
    }
    const caps = page.webgl2.caps;
    if (caps?.tested) {
      for (const entry of Object.values(caps.extensions)) {
        write(`cap ${entry.extension}: ${entry.available ? 'available' : 'unavailable'}`);
      }
    } else {
      write('caps: NOT PROBED');
    }
    const stride = page.webgl2.stride;
    if (stride?.tested) {
      const constant = stride.maxVertexAttribStrideConstant;
      write('stride probe:');
      write(
        `  gl.MAX_VERTEX_ATTRIB_STRIDE: present=${String(constant.present)} ` +
          `type=${constant.type ?? '(unknown)'} ` +
          `value=${constant.value === null ? '(null)' : String(constant.value)}`,
      );
      write(
        `  getParameter(0x82e5): queried=${String(stride.getParameterQuery.queried)} ` +
          `value=${stride.getParameterQuery.value === null ? '(null)' : String(stride.getParameterQuery.value)} ` +
          `glError=${stride.getParameterQuery.glError ?? '(not queried)'}`,
      );
      for (const attempt of stride.attempts) {
        write(`  ${attempt.call}: glError=${attempt.glError} accepted=${String(attempt.accepted)}`);
      }
      const cleanup = stride.cleanup;
      write(
        `  cleanup: tested=${String(cleanup.tested)} ` +
          `vaoDeleted=${String(cleanup.vaoDeleted ?? false)} ` +
          `bufferDeleted=${String(cleanup.bufferDeleted ?? false)} ` +
          `glErrorAfterCleanup=${
            cleanup.glErrorAfterCleanup.length > 0
              ? cleanup.glErrorAfterCleanup.join(',')
              : 'none'
          }`,
      );
    } else {
      write('stride probe: NOT RUN');
    }
  }
  write(
    `pixel test: ${page.pixel.tested ? (page.pixel.passed ? 'PASS' : 'FAIL') : 'NOT RUN'}`,
  );
  if (page.pixel.tested) {
    write(`  expected: [${page.pixel.expected.join(', ')}]`);
    write(`  actual:   [${page.pixel.actual?.join(', ') ?? '(no data)'}]`);
    write(`  glError: ${page.pixel.glError ?? '(not queried)'}`);
  }
  write(`shader compile/link: ${page.shaders.status.toUpperCase()}`);
  if (page.shaders.error) write(`  error: ${page.shaders.error}`);
  if (page.failure) write(`page failure: ${page.failure}`);
  if (!info.artifacts.allPresent) {
    write(
      'WARNING: generated shader artifacts are incomplete; run `bun run build:shaders` to enable shader verification.',
    );
  }
  write(
    'evidence level: real headless Chromium WebGL2 on this host (CI-level). ' +
      'NOT real-device / WeChat / Android WebView validation.',
  );
  write(`userAgent: ${page.diagnostics.userAgent ?? '(unavailable)'}`);
  write(`result: ${info.ok ? 'PASS' : 'FAIL'}`);
}

async function main(): Promise<number> {
  const rawArgs = process.argv.slice(2);
  const jsonRequested = rawArgs.includes('--json');
  let options: Options;
  try {
    options = parseOptions(rawArgs);
  } catch (error) {
    const message = errorMessage(error);
    console.error(message);
    if (jsonRequested) {
      emitJsonReport({
        spike: 'webgl2-real-browser',
        evidenceLevel: 'headless-browser-webgl2',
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

  try {
    const run = new SpikeRun();
    const uninstallSignals = installSignalHandlers(run);

    let browserPath: string | null = null;
    let browserVersion: string | null = null;
    let artifacts: ShaderArtifactStatus | null = null;
    let chromeArgs: string[] | null = null;
    let pageUrl: string | null = null;
    let page: PageResult | null = null;
    let failure: string | null = null;

    try {
      browserPath = findBrowser();
      browserVersion = readBrowserVersion(browserPath);
      artifacts = inspectShaderArtifacts();
      if (!artifacts.allPresent) {
        console.warn(
          `WARNING: generated shader artifacts are incomplete under ${SHADER_DIR}; ` +
            'shader verification will be skipped. Run `bun run build:shaders`.',
        );
      }

      const server = startSpikeServer(SHADER_DIR);
      run.server = server;
      const url = `http://127.0.0.1:${server.port}/`;
      pageUrl = url;
      const profileDir = mkdtempSync(join(tmpdir(), PROFILE_PREFIX));
      run.profileDir = profileDir;
      const args = buildChromeArgs(profileDir);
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
      const pageErrors: string[] = [];
      client.on('Runtime.exceptionThrown', (params) => {
        if (isRecord(params)) {
          pageErrors.push(describeExceptionDetails(params.exceptionDetails));
        }
      });
      await client.send('Runtime.enable');
      page = await waitForPageResult(client, PAGE_TIMEOUT_MS, pageErrors);
    } catch (error) {
      failure = errorMessage(error);
    } finally {
      await run.cleanup();
      uninstallSignals();
    }

    if (run.interrupted) {
      // The signal handler owns the process exit (130/143) after cleanup.
      return run.signalExitCode;
    }

    if (
      page !== null &&
      failure === null &&
      browserPath !== null &&
      browserVersion !== null &&
      artifacts !== null &&
      chromeArgs !== null &&
      pageUrl !== null
    ) {
      const shadersRequiredAndMissing = options.requireShaders && page.shaders.status !== 'passed';
      const ok = page.ok && !shadersRequiredAndMissing;
      const failureMessage = ok
        ? null
        : shadersRequiredAndMissing
          ? '--require-shaders was set but shader compile/link did not pass.'
          : (page.failure ?? 'WebGL2 smoke did not pass.');
      if (!options.json) {
        printSummary(
          {
            browserPath,
            browserVersion,
            args: chromeArgs,
            pageUrl,
            artifacts,
            page,
            requireShaders: options.requireShaders,
            ok,
          },
          (line) => console.log(line),
        );
      } else {
        printSummary(
          {
            browserPath,
            browserVersion,
            args: chromeArgs,
            pageUrl,
            artifacts,
            page,
            requireShaders: options.requireShaders,
            ok,
          },
          (line) => console.error(line),
        );
        emitJsonReport({
          spike: 'webgl2-real-browser',
          evidenceLevel: 'headless-browser-webgl2',
          ok,
          exitCode: ok ? 0 : 1,
          ...(failureMessage !== null ? { error: failureMessage } : {}),
          browser: { path: browserPath, version: browserVersion },
          args: chromeArgs,
          pageUrl,
          shaderArtifacts: artifacts,
          page,
        });
      }
      if (shadersRequiredAndMissing) {
        console.error('FAIL: --require-shaders was set but shader compile/link did not pass.');
      }
      return ok ? 0 : 1;
    }

    const error = failure ?? 'spike did not produce a page result';
    console.error(`FAIL: ${error}`);
    if (run.proc !== null) {
      console.error(`--- chrome stderr tail ---\n${formatStderrTail(run.stderrTail)}`);
    }
    if (options.json) {
      emitJsonReport({
        spike: 'webgl2-real-browser',
        evidenceLevel: 'headless-browser-webgl2',
        ok: false,
        exitCode: 1,
        error,
        ...(browserPath !== null
          ? { browser: { path: browserPath, version: browserVersion ?? 'unknown' } }
          : {}),
        ...(chromeArgs !== null ? { args: chromeArgs } : {}),
        ...(pageUrl !== null ? { pageUrl } : {}),
        ...(artifacts !== null ? { shaderArtifacts: artifacts } : {}),
        ...(page !== null ? { page } : {}),
      });
    }
    return 1;
  } catch (error) {
    // Last-resort guard: cleanup lives in the inner try/finally, so this only
    // catches bugs in the reporting path. Still emit a JSON object when asked.
    const message = errorMessage(error);
    console.error(`FAIL: ${message}`);
    if (jsonRequested) {
      emitJsonReport({
        spike: 'webgl2-real-browser',
        evidenceLevel: 'headless-browser-webgl2',
        ok: false,
        exitCode: 1,
        error: message,
      });
    }
    return 1;
  }
}

process.exit(await main());
