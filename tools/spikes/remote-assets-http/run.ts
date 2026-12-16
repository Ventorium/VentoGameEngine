#!/usr/bin/env bun
/**
 * VentoGame remote-assets local HTTP + real filesystem spike driver.
 *
 * What this proves (local integration only):
 *   - The real `@ventogame/remote-assets` `RemoteAssetClient` + `HttpPackTransport`
 *     (global fetch, no fake transport) download compiled packs from a real local
 *     Bun.serve HTTP server on 127.0.0.1:<random port> serving a real directory
 *     compiled by `tools/asset-compiler` `compileAssets`, using real HTTP Range /
 *     206 / Content-Range / 416 and real network failure injection.
 *   - A real filesystem `FilePackStorage` (`node:fs/promises` under a temp root)
 *     provides read/write/append/stat/remove/removePrefix/renamePrefix/list,
 *     nested `.incoming` staging, same-filesystem backup/restore atomic replace and
 *     failure-injection rollback.
 *   - First fetch, multi-chunk Range downloads, interruption + resume from partial
 *     `.incoming`, checksum mismatch rollback (old pack preserved), version mismatch
 *     fallback to local, Storage Budget reject / evict / refresh, atomic replace
 *     failure rollback, and filesystem persistence/residue checks all run against
 *     real bytes on disk and a real local HTTP server.
 *
 * What this does NOT prove:
 *   Remote CDN / TLS / real network jitter, WeChat / Douyin MiniGame persistence,
 *   real devices, concurrency, large files or compression/diff packs. Evidence
 *   level = local HTTP + temp filesystem (level 2, local-only). See README.md.
 *
 * Usage:
 *   bun run tools/spikes/remote-assets-http/run.ts [--json] [--out <file>] [--keep-temp] [--help]
 *
 * Zero npm dependencies: only Bun built-ins, Node built-ins, repo packages
 * (@ventogame/remote-assets) and tools/asset-compiler. No Chrome / CDP required.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

import {
  HttpPackTransport,
  RemoteAssetClient,
  packManifestsEqual,
} from '@ventogame/remote-assets';

import { startLocalCdnServer } from './cdn-server';
import type { CdnRequestLogEntry, LocalCdnServer } from './cdn-server';
import { FilePackStorage } from './file-storage';
import {
  FIXTURE_ASSET_VERSION,
  FIXTURE_ENGINE_VERSION,
  cdnPackPath,
  compileFixture,
  copyCdnRoot,
  corruptFileSameSize,
  findStorageResidue,
  inspectInstalledPack,
  listInstalledPackDirs,
  loadPackFromCompiledDir,
  pathExistsSync,
  publishPackToCdn,
  sha256ChecksumSync,
  snapshotsEqual,
  snapshotTreeSync,
  walkFilesSync,
  writePackManifestVersions,
} from './fixture';
import type { ExpectedPack, PackManifestView } from './fixture';
import {
  REMOTE_ASSETS_HTTP_EVIDENCE_LEVEL,
  REMOTE_ASSETS_HTTP_SPIKE_NAME,
} from './types';
import type {
  AtomicRollbackSummary,
  ChecksumRollbackSummary,
  FilesystemPersistenceSummary,
  FirstFetchSummary,
  HttpProtocolSummary,
  RemoteAssetsHttpCheck,
  RemoteAssetsHttpCompilerSummary,
  RemoteAssetsHttpDiagnostics,
  RemoteAssetsHttpReport,
  RemoteAssetsHttpServerSummary,
  RemoteAssetsHttpSummary,
  ResumeSummary,
  StorageBudgetSummary,
  VersionMismatchSummary,
} from './types';

const RUN_DIR_PREFIX = 'vento-remote-assets-http-';
const CHUNK_BYTES = 32;
const RUN_TIMEOUT_MS = 60_000;
const REQUEST_LOG_TAIL_SIZE = 16;
const MISMATCH_ENGINE_VERSION = 'engine-9.9.9';
const MISMATCH_ASSET_VERSION = 'asset-9.9.9';

export interface DriverOptions {
  readonly json: boolean;
  readonly out: string | null;
  readonly keepTemp: boolean;
  readonly help: boolean;
}

export function parseDriverOptions(argv: readonly string[]): DriverOptions {
  const options: {
    json: boolean;
    out: string | null;
    keepTemp: boolean;
    help: boolean;
  } = {
    json: false,
    out: null,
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
      case '--keep-temp':
        options.keepTemp = true;
        break;
      case '--help':
      case '-h':
        options.help = true;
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
      default:
        if (arg.startsWith('--out=')) {
          const value = arg.slice('--out='.length);
          if (value.length === 0) throw new Error('--out requires a file path');
          options.out = value;
        } else {
          throw new Error(
            `Unknown argument: ${arg} (supported: --json, --out <file>, --keep-temp, --help)`,
          );
        }
        break;
    }
  }
  return options;
}

function printHelp(): void {
  console.log(`VentoGame remote-assets local HTTP + real filesystem spike

Usage:
  bun run tools/spikes/remote-assets-http/run.ts [--json] [--out <file>] [--keep-temp]

Options:
  --json            print ONLY one JSON object to stdout (summary/diagnostics go to stderr)
  --out <file>      also write the JSON report to <file> (all modes)
  --keep-temp       keep the temp run dir (compiled CDN, storage roots) and print its path
  --help, -h        show this help

What it does:
  Compiles a tiny 2-pack fixture with tools/asset-compiler compileAssets (no shaders),
  serves it over a real Bun.serve HTTP server on 127.0.0.1:<random port> with real
  Range/206/Content-Range/416 handling and fault injection, and runs the real
  RemoteAssetClient + HttpPackTransport + FilePackStorage (real node:fs/promises temp
  files) through first fetch, interruption/resume, checksum rollback, version mismatch,
  Storage Budget, atomic replace failure rollback and filesystem persistence checks.

Prerequisites:
  Bun only. No Chrome / CDP, no npm dependencies, no cargo (shaderSrcDir is omitted).

Exit code:
  0    all checks passed and resources cleaned up
  1    usage error or any check / runtime / cleanup failure
  130  interrupted by SIGINT (server stopped, temp dir cleaned up first)
  143  terminated by SIGTERM (server stopped, temp dir cleaned up first)

With --json, stdout is exactly one JSON object; diagnostics and the human summary go
to stderr. --help takes precedence and prints plain text to stdout.

Evidence level: local HTTP + temp filesystem (level 2, local-only). NOT a remote CDN,
NOT WeChat / Douyin MiniGame, NOT a real device.
`);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function emitJsonReport(report: unknown): void {
  console.log(JSON.stringify(report, null, 2));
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

class CheckCollector {
  readonly checks: RemoteAssetsHttpCheck[] = [];

  add(id: string, pass: boolean, expected: unknown, actual: unknown, detail?: string): void {
    if (this.checks.some((check) => check.id === id)) {
      throw new Error(`duplicate check id: ${id}`);
    }
    this.checks.push({
      id,
      pass: Boolean(pass),
      expected,
      actual,
      ...(detail !== undefined ? { detail } : {}),
    });
  }
}

class SpikeRunState {
  server: LocalCdnServer | null = null;
  runDir: string | null = null;
  keepTemp = false;
  interrupted = false;
  signalExitCode = 1;
  compilerSummary: RemoteAssetsHttpCompilerSummary | null = null;
  summary: RemoteAssetsHttpSummary | null = null;
  readonly notes: string[] = [];
  readonly storageRoots: string[] = [];
  private cleanupPromise: Promise<void> | null = null;

  cleanup(): Promise<void> {
    if (this.cleanupPromise === null) {
      this.cleanupPromise = this.cleanupResources();
    }
    return this.cleanupPromise;
  }

  private async cleanupResources(): Promise<void> {
    if (this.server !== null) {
      try {
        this.server.stop();
      } catch (error) {
        console.warn(`Failed to stop local CDN server: ${errorMessage(error)}`);
      }
    }
    if (this.runDir !== null && !this.keepTemp) {
      cleanupRunDir(this.runDir);
    }
  }
}

function installSignalHandlers(state: SpikeRunState): () => void {
  let handlingSignal = false;
  const handle = (signal: 'SIGINT' | 'SIGTERM'): void => {
    const exitCode = signal === 'SIGINT' ? 130 : 143;
    state.interrupted = true;
    state.signalExitCode = exitCode;
    if (handlingSignal) process.exit(exitCode);
    handlingSignal = true;
    console.error(`\nReceived ${signal}; stopping local CDN server and cleaning temp dir...`);
    void state.cleanup().then(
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

// ---------------------------------------------------------------------------
// Shared scenario helpers
// ---------------------------------------------------------------------------

type FetchPackResult = Awaited<ReturnType<RemoteAssetClient['fetchPack']>>;
type HasPackResult = Awaited<ReturnType<RemoteAssetClient['hasPack']>>;

interface ProgressSample {
  readonly loaded: number;
  readonly total: number;
}

interface ClientOverrides {
  readonly storageBudgetBytes?: number;
  readonly rangeChunkBytes?: number;
  readonly onProgress?: (progress: { readonly loaded: number; readonly total: number | undefined }) => void;
}

function makeClient(server: LocalCdnServer, storage: FilePackStorage, overrides: ClientOverrides = {}): RemoteAssetClient {
  return new RemoteAssetClient({
    transport: new HttpPackTransport(),
    storage,
    engineVersion: FIXTURE_ENGINE_VERSION,
    assetVersion: FIXTURE_ASSET_VERSION,
    baseUrl: server.url,
    rangeChunkBytes: overrides.rangeChunkBytes ?? CHUNK_BYTES,
    ...(overrides.storageBudgetBytes !== undefined
      ? { storageBudgetBytes: overrides.storageBudgetBytes }
      : {}),
    ...(overrides.onProgress !== undefined ? { onProgress: overrides.onProgress } : {}),
  });
}

interface FixtureContext {
  readonly runDir: string;
  readonly cdnLiveDir: string;
  readonly cdnV1Dir: string;
  readonly cdnV2Dir: string;
  readonly server: LocalCdnServer;
  readonly checks: CheckCollector;
  readonly notes: string[];
  readonly storageRoots: string[];
  readonly baseV1: ExpectedPack;
  readonly baseV2: ExpectedPack;
  readonly chapterV1: ExpectedPack;
  readonly chapterV2: ExpectedPack;
}

function requireFile(manifest: PackManifestView, path: string): PackManifestView['files'][number] {
  const entry = manifest.files.find((file) => file.path === path);
  if (entry === undefined) throw new Error(`manifest ${manifest.packId} has no file ${path}`);
  return entry;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) if (a[index] !== b[index]) return false;
  return true;
}

function readBytesIfExists(path: string): Uint8Array | null {
  if (!pathExistsSync(path)) return null;
  return new Uint8Array(readFileSync(path));
}

function manifestPathOf(packId: string): string {
  return cdnPackPath(packId, 'manifest.json');
}

function manifestRequestsFor(log: readonly CdnRequestLogEntry[], packId: string): CdnRequestLogEntry[] {
  return log.filter((entry) => entry.path === manifestPathOf(packId));
}

function fileRequestsFor(log: readonly CdnRequestLogEntry[], packId: string): CdnRequestLogEntry[] {
  const prefix = `packs/${packId}/`;
  const manifestPath = manifestPathOf(packId);
  return log.filter((entry) => entry.path.startsWith(prefix) && entry.path !== manifestPath);
}

interface RangeRequest {
  readonly start: number;
  readonly end: number;
}

function parseRequestRange(header: string | null): RangeRequest | null {
  if (header === null) return null;
  const match = /^bytes=(\d+)-(\d+)$/.exec(header.trim());
  if (match === null) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start) return null;
  return { start, end };
}

interface ResponseContentRange {
  readonly start: number;
  readonly end: number;
  readonly total: number | null;
}

function parseResponseContentRange(header: string | null): ResponseContentRange | null {
  if (header === null) return null;
  const match = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(header.trim());
  if (match === null) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  const totalText = match[3] ?? '*';
  const total = totalText === '*' ? null : Number(totalText);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start) return null;
  if (total !== null && !Number.isSafeInteger(total)) return null;
  return { start, end, total };
}

function expectedChunks(sizeBytes: number, chunkBytes: number, startOffset = 0): RangeRequest[] {
  const chunks: RangeRequest[] = [];
  for (let offset = startOffset; offset < sizeBytes; offset += chunkBytes) {
    chunks.push({ start: offset, end: Math.min(sizeBytes - 1, offset + chunkBytes - 1) });
  }
  return chunks;
}

interface FileRangeAnalysis {
  readonly requests: number;
  readonly all206: boolean;
  readonly headersValid: boolean;
  readonly sequenceMatches: boolean;
  readonly actualRanges: readonly RangeRequest[];
  readonly expectedRanges: readonly RangeRequest[];
  readonly bytesSent: number;
}

function analyzeFileRangeRequests(
  log: readonly CdnRequestLogEntry[],
  packId: string,
  filePath: string,
  sizeBytes: number,
  chunkBytes: number,
  startOffset = 0,
): FileRangeAnalysis {
  const target = cdnPackPath(packId, filePath);
  const entries = log.filter((entry) => entry.path === target);
  const actualRanges: RangeRequest[] = [];
  let all206 = entries.length > 0;
  let headersValid = entries.length > 0;
  let bytesSent = 0;
  for (const entry of entries) {
    if (entry.status !== 206) all206 = false;
    const requestRange = parseRequestRange(entry.rangeHeader);
    const contentRange = parseResponseContentRange(entry.contentRange);
    if (requestRange !== null) actualRanges.push(requestRange);
    if (
      requestRange === null ||
      contentRange === null ||
      entry.status !== 206 ||
      contentRange.start !== requestRange.start ||
      contentRange.end !== requestRange.end ||
      (contentRange.total !== null && contentRange.total !== sizeBytes) ||
      entry.bytesSent !== requestRange.end - requestRange.start + 1 ||
      entry.contentLength !== entry.bytesSent
    ) {
      headersValid = false;
    }
    bytesSent += entry.bytesSent;
  }
  const expected = expectedChunks(sizeBytes, chunkBytes, startOffset);
  const sequenceMatches =
    actualRanges.length === expected.length &&
    expected.every(
      (chunk, index) =>
        actualRanges[index]?.start === chunk.start && actualRanges[index]?.end === chunk.end,
    );
  return {
    requests: entries.length,
    all206,
    headersValid,
    sequenceMatches,
    actualRanges,
    expectedRanges: expected,
    bytesSent,
  };
}

interface ProgressAnalysis {
  readonly count: number;
  readonly monotonic: boolean;
  readonly totalConsistent: boolean;
  readonly finalLoaded: number;
  readonly finalTotal: number;
  readonly lastIsComplete: boolean;
  readonly intermediateCount: number;
}

function analyzeProgress(events: readonly ProgressSample[], expectedTotal: number): ProgressAnalysis {
  let monotonic = true;
  let totalConsistent = true;
  let previous = -1;
  let intermediateCount = 0;
  for (const event of events) {
    if (event.loaded < previous) monotonic = false;
    if (event.total !== expectedTotal) totalConsistent = false;
    if (event.loaded < event.total) intermediateCount += 1;
    previous = event.loaded;
  }
  const last = events.length > 0 ? events[events.length - 1] : undefined;
  const finalLoaded = last?.loaded ?? -1;
  const finalTotal = last?.total ?? -1;
  return {
    count: events.length,
    monotonic,
    totalConsistent,
    finalLoaded,
    finalTotal,
    lastIsComplete: finalLoaded === expectedTotal && finalTotal === expectedTotal,
    intermediateCount,
  };
}

function hasPresenceMatches(result: HasPackResult, expected: ExpectedPack): boolean {
  if (!result.ok) return false;
  if (!result.value.present) return false;
  return packManifestsEqual(result.value.manifest, expected.manifest);
}

interface FailureInfo {
  readonly code: string | null;
  readonly details: Readonly<Record<string, unknown>>;
  readonly platformCode: unknown;
}

function fetchFailureInfo(result: FetchPackResult): FailureInfo {
  if (result.ok) return { code: null, details: {}, platformCode: undefined };
  return {
    code: result.error.code,
    details: result.error.details ?? {},
    platformCode: result.error.platformCode,
  };
}

function fetchSuccess(result: FetchPackResult): { readonly status: string; readonly source: string; readonly manifestMatches: boolean; readonly manifest: PackManifestView | null } {
  if (!result.ok) {
    return { status: 'error', source: 'error', manifestMatches: false, manifest: null };
  }
  return {
    status: result.value.status,
    source: result.value.source,
    manifestMatches: false,
    manifest: result.value.manifest,
  };
}

interface PackState {
  readonly dirExists: boolean;
  readonly snapshot: Readonly<Record<string, string>>;
}

function capturePackState(storageRoot: string, packId: string): PackState {
  const packDir = join(storageRoot, 'packs', packId);
  return {
    dirExists: pathExistsSync(packDir),
    snapshot: snapshotTreeSync(packDir),
  };
}

function packStateUnchanged(storageRoot: string, packId: string, before: PackState): boolean {
  const packDir = join(storageRoot, 'packs', packId);
  return (
    pathExistsSync(packDir) === before.dirExists &&
    snapshotsEqual(snapshotTreeSync(packDir), before.snapshot)
  );
}

// ---------------------------------------------------------------------------
// Scenario 0: local HTTP protocol checks (Range / 206 / 416 / full / HEAD / 404)
// ---------------------------------------------------------------------------

async function runHttpProtocolScenario(ctx: FixtureContext): Promise<HttpProtocolSummary> {
  const { server, checks, baseV1, runDir } = ctx;
  const playerFile = requireFile(baseV1.manifest, 'textures/player.bin');
  const playerBytes = baseV1.files.get('textures/player.bin');
  if (playerBytes === undefined) throw new Error('fixture player bytes missing');
  const playerUrl = `${server.url}/packs/base/textures/player.bin`;
  const manifestUrl = `${server.url}/packs/base/manifest.json`;

  const fullRes = await fetch(manifestUrl);
  const fullBytes = new Uint8Array(await fullRes.arrayBuffer());
  const fullContentLength = Number(fullRes.headers.get('content-length') ?? '0');
  const fullAcceptRanges = fullRes.headers.get('accept-ranges');
  checks.add(
    'http.full-200-manifest',
    fullRes.status === 200 &&
      fullContentLength === baseV1.manifestBytes.length &&
      bytesEqual(fullBytes, baseV1.manifestBytes) &&
      fullAcceptRanges === 'bytes',
    {
      status: 200,
      contentLength: baseV1.manifestBytes.length,
      bodyMatches: true,
      acceptRanges: 'bytes',
    },
    {
      status: fullRes.status,
      contentLength: fullContentLength,
      bodyMatches: bytesEqual(fullBytes, baseV1.manifestBytes),
      acceptRanges: fullAcceptRanges,
    },
  );

  const rangeLogStart = server.requests.length;
  const rangeRes = await fetch(playerUrl, { headers: { Range: 'bytes=4-9' } });
  const rangeBody = new Uint8Array(await rangeRes.arrayBuffer());
  const rangeContentRange = rangeRes.headers.get('content-range') ?? '';
  const rangeContentLengthHeader = rangeRes.headers.get('content-length') ?? '';
  const expectedSlice = playerBytes.slice(4, 10);
  const rangeLogEntry = server.requests.slice(rangeLogStart)[0];
  const fullRange = `bytes 4-9/${playerFile.sizeBytes}`;
  checks.add(
    'http.range-206-content-range',
    rangeRes.status === 206 &&
      rangeContentRange === fullRange &&
      rangeContentLengthHeader === '6' &&
      rangeBody.length === 6 &&
      bytesEqual(rangeBody, expectedSlice),
    {
      status: 206,
      contentRange: fullRange,
      contentLength: 6,
      bodyLength: 6,
      bodyMatchesSlice: true,
    },
    {
      status: rangeRes.status,
      contentRange: rangeContentRange,
      contentLength: rangeContentLengthHeader,
      bodyLength: rangeBody.length,
      bodyMatchesSlice: bytesEqual(rangeBody, expectedSlice),
    },
  );
  checks.add(
    'http.range-206-logged',
    rangeLogEntry !== undefined &&
      rangeLogEntry.rangeHeader === 'bytes=4-9' &&
      rangeLogEntry.status === 206 &&
      rangeLogEntry.contentRange === fullRange &&
      rangeLogEntry.bytesSent === 6,
    { rangeHeader: 'bytes=4-9', status: 206, contentRange: fullRange, bytesSent: 6 },
    rangeLogEntry === undefined
      ? null
      : {
          rangeHeader: rangeLogEntry.rangeHeader,
          status: rangeLogEntry.status,
          contentRange: rangeLogEntry.contentRange,
          bytesSent: rangeLogEntry.bytesSent,
        },
  );

  const unsatisfiableRange = `bytes ${playerFile.sizeBytes}-`;
  const unsatRes = await fetch(playerUrl, { headers: { Range: unsatisfiableRange } });
  const unsatBody = new Uint8Array(await unsatRes.arrayBuffer());
  const unsatContentRange = unsatRes.headers.get('content-range') ?? '';
  checks.add(
    'http.range-416-unsatisfiable',
    unsatRes.status === 416 &&
      unsatContentRange === `bytes */${playerFile.sizeBytes}` &&
      unsatBody.length === 0,
    { status: 416, contentRange: `bytes */${playerFile.sizeBytes}`, bodyLength: 0 },
    { status: unsatRes.status, contentRange: unsatContentRange, bodyLength: unsatBody.length },
  );

  const invalidRes = await fetch(playerUrl, { headers: { Range: 'bytes=9-4' } });
  const invalidBody = new Uint8Array(await invalidRes.arrayBuffer());
  const invalidContentRange = invalidRes.headers.get('content-range') ?? '';
  checks.add(
    'http.range-416-invalid',
    invalidRes.status === 416 &&
      invalidContentRange === `bytes */${playerFile.sizeBytes}` &&
      invalidBody.length === 0,
    { status: 416, contentRange: `bytes */${playerFile.sizeBytes}`, bodyLength: 0 },
    { status: invalidRes.status, contentRange: invalidContentRange, bodyLength: invalidBody.length },
  );

  const headRes = await fetch(playerUrl, { method: 'HEAD' });
  const headBody = new Uint8Array(await headRes.arrayBuffer());
  const headContentLength = Number(headRes.headers.get('content-length') ?? '0');
  checks.add(
    'http.head-200',
    headRes.status === 200 && headContentLength === playerFile.sizeBytes && headBody.length === 0,
    { status: 200, contentLength: playerFile.sizeBytes, bodyLength: 0 },
    { status: headRes.status, contentLength: headContentLength, bodyLength: headBody.length },
  );

  const missingFileRes = await fetch(`${server.url}/packs/base/does-not-exist.bin`);
  const missingManifestRes = await fetch(`${server.url}/packs/missing-pack/manifest.json`);
  checks.add(
    'http.404-missing',
    missingFileRes.status === 404 && missingManifestRes.status === 404,
    { fileStatus: 404, manifestStatus: 404 },
    { fileStatus: missingFileRes.status, manifestStatus: missingManifestRes.status },
  );

  const missingRoot = join(runDir, 'storage-missing-pack');
  ctx.storageRoots.push(missingRoot);
  const missingStorage = new FilePackStorage(missingRoot);
  const missingClient = makeClient(server, missingStorage);
  const missingLogStart = server.requests.length;
  const missingResult = await missingClient.fetchPack('missing-pack');
  const missingLog = server.requests.slice(missingLogStart);
  const missingManifestRequests = manifestRequestsFor(missingLog, 'missing-pack');
  const missingFileRequests = fileRequestsFor(missingLog, 'missing-pack');
  const missingFailure = fetchFailureInfo(missingResult);
  const missingHasPack = await missingClient.hasPack('missing-pack');
  const missingHasPackFalse = missingHasPack.ok && !missingHasPack.value.present;
  const missingResidue = findStorageResidue(missingRoot);
  checks.add(
    'http.client-404-pack-not-found',
    missingFailure.code === 'PACK_NOT_FOUND' &&
      missingLog.length === 1 &&
      missingManifestRequests.length === 1 &&
      missingManifestRequests[0]?.status === 404 &&
      missingFileRequests.length === 0 &&
      walkFilesSync(missingRoot).length === 0 &&
      missingHasPackFalse &&
      missingResidue.incomingDirs.length === 0 &&
      missingResidue.backupEntries.length === 0,
    {
      code: 'PACK_NOT_FOUND',
      requests: 1,
      manifestStatus: 404,
      fileRequests: 0,
      diskFiles: 0,
      hasPack: false,
    },
    {
      code: missingFailure.code,
      requests: missingLog.length,
      manifestStatus: missingManifestRequests[0]?.status ?? null,
      fileRequests: missingFileRequests.length,
      diskFiles: walkFilesSync(missingRoot).length,
      hasPack: missingHasPackFalse,
    },
  );

  // Server ignores Range once -> returns 200 full body; client must overwrite from 0 and succeed.
  const ignoreRoot = join(runDir, 'storage-ignore-range');
  ctx.storageRoots.push(ignoreRoot);
  const ignoreStorage = new FilePackStorage(ignoreRoot);
  const ignoreClient = makeClient(server, ignoreStorage, { rangeChunkBytes: CHUNK_BYTES });
  const ignorePath = cdnPackPath('base', 'textures/player.bin');
  server.injectFault({ path: ignorePath, mode: 'ignore-range', after: 0, times: 1 });
  const ignoreLogStart = server.requests.length;
  const ignoreResult = await ignoreClient.fetchPack('base');
  const ignoreLog = server.requests.slice(ignoreLogStart);
  const ignoreEntries = ignoreLog.filter((entry) => entry.path === ignorePath);
  const ignoreEntry = ignoreEntries[0];
  const ignoreInspection = inspectInstalledPack(ignoreRoot, baseV1);
  const ignoreResidue = findStorageResidue(ignoreRoot);
  const ignoreSummary = fetchSuccess(ignoreResult);
  const ignoreFirstExpectedRange = expectedChunks(playerFile.sizeBytes, CHUNK_BYTES, 0)[0];
  const ignoreExpectedRangeHeader =
    ignoreFirstExpectedRange === undefined
      ? ''
      : `bytes=${ignoreFirstExpectedRange.start}-${ignoreFirstExpectedRange.end}`;
  checks.add(
    'http.ignore-range-200-overwrite',
    ignoreResult.ok &&
      ignoreSummary.status === 'ready' &&
      ignoreSummary.source === 'downloaded' &&
      ignoreEntries.length === 1 &&
      ignoreEntry !== undefined &&
      ignoreEntry.rangeHeader === ignoreExpectedRangeHeader &&
      ignoreEntry.status === 200 &&
      ignoreEntry.bytesSent === playerFile.sizeBytes &&
      ignoreEntry.fault === 'ignore-range' &&
      ignoreInspection.clean &&
      ignoreResidue.incomingDirs.length === 0 &&
      ignoreResidue.backupEntries.length === 0,
    {
      source: 'downloaded',
      rangeHeader: ignoreExpectedRangeHeader,
      status: 200,
      bytesSent: playerFile.sizeBytes,
      fault: 'ignore-range',
      diskClean: true,
    },
    {
      source: ignoreSummary.source,
      rangeHeader: ignoreEntry?.rangeHeader ?? null,
      status: ignoreEntry?.status ?? 0,
      bytesSent: ignoreEntry?.bytesSent ?? 0,
      fault: ignoreEntry?.fault ?? null,
      diskClean: ignoreInspection.clean,
    },
  );

  const allLog = server.requests;
  const seqOk = allLog.every((entry, index) => entry.seq === index + 1);
  const sumBytes = allLog.reduce((sum, entry) => sum + entry.bytesSent, 0);
  checks.add(
    'http.request-log-consistent',
    server.totalRequests === allLog.length && seqOk && server.totalBytesSent === sumBytes,
    { requests: allLog.length, sequentialSeq: true, totalBytesSent: sumBytes },
    {
      requests: server.totalRequests,
      sequentialSeq: seqOk,
      totalBytesSent: server.totalBytesSent,
      logLength: allLog.length,
    },
  );

  ctx.notes.push(
    `local CDN URL: ${server.url}; manifest=${manifestUrl}; requests so far=${server.totalRequests}`,
  );

  return {
    range206Status: rangeRes.status,
    rangeContentRange,
    rangeBodyLength: rangeBody.length,
    unsatisfiableStatus: unsatRes.status,
    unsatisfiableContentRange: unsatContentRange,
    invalidRangeStatus: invalidRes.status,
    invalidRangeContentRange: invalidContentRange,
    fullStatus: fullRes.status,
    fullContentLength,
    headStatus: headRes.status,
    headContentLength,
    missingStatus: missingFileRes.status,
    ignoreRangeFetchSource: ignoreSummary.source,
    ignoreRangeStatus: ignoreEntry?.status ?? 0,
    ignoreRangeBytesSent: ignoreEntry?.bytesSent ?? 0,
    clientNotFoundCode: missingFailure.code ?? 'none',
  };
}

// ---------------------------------------------------------------------------
// Scenario 1: first fetch (multi-chunk Range + progress + disk + already-present)
// ---------------------------------------------------------------------------

async function runFirstFetchScenario(ctx: FixtureContext): Promise<FirstFetchSummary> {
  const { runDir, server, checks, baseV1 } = ctx;
  const storageRoot = join(runDir, 'storage-first');
  ctx.storageRoots.push(storageRoot);
  const storage = new FilePackStorage(storageRoot);
  const client = makeClient(server, storage, { rangeChunkBytes: CHUNK_BYTES });

  checks.add(
    'firstFetch.capabilities',
    new HttpPackTransport().supportsRange &&
      storage.supportsAppend &&
      storage.supportsAtomicReplace &&
      client.caps.remotePack.status === 'available' &&
      client.caps.resume.status === 'available' &&
      client.caps.atomicReplace.status === 'available',
    {
      transportSupportsRange: true,
      storageAppend: true,
      storageAtomicReplace: true,
      capRemotePack: 'available',
      capResume: 'available',
      capAtomicReplace: 'available',
    },
    {
      transportSupportsRange: new HttpPackTransport().supportsRange,
      storageAppend: storage.supportsAppend,
      storageAtomicReplace: storage.supportsAtomicReplace,
      capRemotePack: client.caps.remotePack.status,
      capResume: client.caps.resume.status,
      capAtomicReplace: client.caps.atomicReplace.status,
    },
  );

  const progress: ProgressSample[] = [];
  const logStart = server.requests.length;
  const result = await client.fetchPack('base', {
    onProgress: (sample) =>
      progress.push({ loaded: sample.loaded, total: sample.total ?? -1 }),
  });
  const log = server.requests.slice(logStart);
  const manifestEntries = manifestRequestsFor(log, 'base');
  const fileEntries = fileRequestsFor(log, 'base');
  const expectedFileRequests = baseV1.manifest.files
    .filter((file) => file.sizeBytes > 0)
    .reduce((sum, file) => sum + Math.ceil(file.sizeBytes / CHUNK_BYTES), 0);
  const nonzeroFileCount = baseV1.manifest.files.filter((file) => file.sizeBytes > 0).length;
  const rangeRequests = fileEntries.filter(
    (entry) => entry.rangeHeader !== null && entry.rangeHeader.startsWith('bytes='),
  ).length;
  const status206Count = fileEntries.filter((entry) => entry.status === 206).length;
  const success = fetchSuccess(result);

  checks.add(
    'firstFetch.result-downloaded',
    result.ok &&
      success.status === 'ready' &&
      success.source === 'downloaded' &&
      success.manifest !== null &&
      packManifestsEqual(success.manifest, baseV1.manifest),
    { status: 'ready', source: 'downloaded', manifestMatches: true },
    {
      status: success.status,
      source: success.source,
      manifestMatches: success.manifest !== null && packManifestsEqual(success.manifest, baseV1.manifest),
    },
  );

  checks.add(
    'firstFetch.http-range-206',
    manifestEntries.length === 1 &&
      manifestEntries[0]?.status === 200 &&
      manifestEntries[0]?.rangeHeader === null &&
      fileEntries.length === expectedFileRequests &&
      fileEntries.length > nonzeroFileCount &&
      rangeRequests === fileEntries.length &&
      status206Count === fileEntries.length &&
      fileEntries.every((entry) => entry.contentRange !== null && entry.bytesSent > 0),
    {
      manifestRequests: 1,
      manifestRange: null,
      fileRequests: expectedFileRequests,
      allFileRangeHeaders: true,
      allFile206: true,
      multiChunk: true,
    },
    {
      manifestRequests: manifestEntries.length,
      manifestRange: manifestEntries[0]?.rangeHeader ?? null,
      fileRequests: fileEntries.length,
      rangeRequests,
      status206Count,
      expectedFileRequests,
    },
  );

  const fileAnalyses = baseV1.manifest.files.map((file) => ({
    path: file.path,
    sizeBytes: file.sizeBytes,
    analysis:
      file.sizeBytes === 0
        ? null
        : analyzeFileRangeRequests(log, 'base', file.path, file.sizeBytes, CHUNK_BYTES, 0),
  }));
  const zeroByteRequests = baseV1.manifest.files
    .filter((file) => file.sizeBytes === 0)
    .reduce((sum, file) => sum + log.filter((entry) => entry.path === cdnPackPath('base', file.path)).length, 0);
  const totalBytesSent = fileEntries.reduce((sum, entry) => sum + entry.bytesSent, 0);
  const rangesCoverFiles =
    zeroByteRequests === 0 &&
    totalBytesSent === baseV1.payloadBytes &&
    fileAnalyses.every(
      (item) =>
        item.sizeBytes === 0 ||
        (item.analysis !== null &&
          item.analysis.sequenceMatches &&
          item.analysis.all206 &&
          item.analysis.headersValid &&
          item.analysis.bytesSent === item.sizeBytes),
    );
  checks.add(
    'firstFetch.range-coverage',
    rangesCoverFiles,
    {
      zeroByteRequests: 0,
      totalBytesSent: baseV1.payloadBytes,
      everyFileRangeSequenceMatches: true,
      contentRangeHeadersValid: true,
    },
    {
      zeroByteRequests,
      totalBytesSent,
      files: fileAnalyses.map((item) => ({
        path: item.path,
        sizeBytes: item.sizeBytes,
        requests: item.analysis?.requests ?? 0,
        sequenceMatches: item.analysis?.sequenceMatches ?? true,
        headersValid: item.analysis?.headersValid ?? true,
      })),
    },
  );

  const encodedSpaceRequest = log.some(
    (entry) => entry.urlPath === '/packs/base/texts/hello%20world.txt',
  );
  checks.add(
    'firstFetch.url-path-encoding',
    encodedSpaceRequest,
    { encodedUrlPath: '/packs/base/texts/hello%20world.txt' },
    { encodedUrlPathFound: encodedSpaceRequest },
  );

  const progressAnalysis = analyzeProgress(progress, baseV1.payloadBytes);
  checks.add(
    'firstFetch.progress',
    progressAnalysis.count > 1 &&
      progressAnalysis.monotonic &&
      progressAnalysis.totalConsistent &&
      progressAnalysis.lastIsComplete &&
      progressAnalysis.intermediateCount > 0,
    {
      monotonic: true,
      totalConsistent: true,
      finalLoaded: baseV1.payloadBytes,
      finalTotal: baseV1.payloadBytes,
      intermediateEvents: '> 0',
    },
    {
      count: progressAnalysis.count,
      monotonic: progressAnalysis.monotonic,
      totalConsistent: progressAnalysis.totalConsistent,
      finalLoaded: progressAnalysis.finalLoaded,
      finalTotal: progressAnalysis.finalTotal,
      intermediateCount: progressAnalysis.intermediateCount,
    },
  );

  const inspection = inspectInstalledPack(storageRoot, baseV1);
  const hasPackResult = await client.hasPack('base');
  const hasPackOk = hasPresenceMatches(hasPackResult, baseV1);
  const residue = findStorageResidue(storageRoot);
  const diskFiles = inspection.files.length;
  checks.add(
    'firstFetch.disk-installed',
    inspection.clean &&
      hasPackOk &&
      client.budget.usedBytes === baseV1.payloadBytes &&
      residue.incomingDirs.length === 0 &&
      residue.backupEntries.length === 0,
    {
      clean: true,
      hasPack: true,
      usedBytes: baseV1.payloadBytes,
      residue: 0,
      diskFiles: baseV1.manifest.files.length + 1,
    },
    {
      clean: inspection.clean,
      hasPack: hasPackOk,
      usedBytes: client.budget.usedBytes,
      residue: {
        incomingDirs: residue.incomingDirs.length,
        backupEntries: residue.backupEntries.length,
      },
      diskFiles,
      inspection,
    },
  );

  const snapshotBeforeSecond = snapshotTreeSync(storageRoot);
  const secondProgress: ProgressSample[] = [];
  const secondLogStart = server.requests.length;
  const secondResult = await client.fetchPack('base', {
    onProgress: (sample) =>
      secondProgress.push({ loaded: sample.loaded, total: sample.total ?? -1 }),
  });
  const secondLog = server.requests.slice(secondLogStart);
  const secondManifestEntries = manifestRequestsFor(secondLog, 'base');
  const secondFileEntries = fileRequestsFor(secondLog, 'base');
  const secondSuccess = fetchSuccess(secondResult);
  const snapshotAfterSecond = snapshotTreeSync(storageRoot);
  checks.add(
    'firstFetch.already-present',
    secondResult.ok &&
      secondSuccess.status === 'ready' &&
      secondSuccess.source === 'already-present' &&
      secondManifestEntries.length === 1 &&
      secondManifestEntries[0]?.status === 200 &&
      secondFileEntries.length === 0 &&
      secondLog.length === 1 &&
      secondProgress.length === 0 &&
      snapshotsEqual(snapshotBeforeSecond, snapshotAfterSecond) &&
      client.budget.usedBytes === baseV1.payloadBytes,
    {
      source: 'already-present',
      manifestRequests: 1,
      fileRequests: 0,
      progressEvents: 0,
      diskUnchanged: true,
      usedBytes: baseV1.payloadBytes,
    },
    {
      source: secondSuccess.source,
      manifestRequests: secondManifestEntries.length,
      fileRequests: secondFileEntries.length,
      totalRequests: secondLog.length,
      progressEvents: secondProgress.length,
      diskUnchanged: snapshotsEqual(snapshotBeforeSecond, snapshotAfterSecond),
      usedBytes: client.budget.usedBytes,
    },
  );

  return {
    packId: 'base',
    payloadBytes: baseV1.payloadBytes,
    fileRequests: fileEntries.length,
    rangeRequests,
    manifestRequests: manifestEntries.length,
    status206Count,
    progressEvents: progressAnalysis.count,
    finalLoaded: progressAnalysis.finalLoaded,
    total: progressAnalysis.finalTotal,
    usedBytes: client.budget.usedBytes,
    secondFetchSource: secondSuccess.source,
    secondFetchFileRequests: secondFileEntries.length,
    diskFiles,
  };
}

// ---------------------------------------------------------------------------
// Scenario 2: real interruption + resume from `.incoming` partial
// ---------------------------------------------------------------------------

async function runResumeScenario(ctx: FixtureContext): Promise<ResumeSummary> {
  const { runDir, server, checks, chapterV1 } = ctx;
  const storageRoot = join(runDir, 'storage-resume');
  ctx.storageRoots.push(storageRoot);
  const storage = new FilePackStorage(storageRoot);
  const client = makeClient(server, storage, { rangeChunkBytes: CHUNK_BYTES });

  const targetPath = 'maps/level-1.bin';
  const targetEntry = requireFile(chapterV1.manifest, targetPath);
  const targetBytes = chapterV1.files.get(targetPath);
  if (targetBytes === undefined) throw new Error('fixture target bytes missing');
  const introPath = 'dialogue/intro.txt';
  const introIndex = chapterV1.manifest.files.findIndex((file) => file.path === targetPath);
  const precedingBytes = chapterV1.manifest.files
    .slice(0, Math.max(0, introIndex))
    .reduce((sum, file) => sum + file.sizeBytes, 0);
  const targetRel = cdnPackPath('chapter-1', targetPath);
  const introRel = cdnPackPath('chapter-1', introPath);
  const firstChunk = expectedChunks(targetEntry.sizeBytes, CHUNK_BYTES, 0)[0];
  const secondChunk = expectedChunks(targetEntry.sizeBytes, CHUNK_BYTES, 0)[1];
  if (firstChunk === undefined || secondChunk === undefined) {
    throw new Error('resume fixture target file is too small for two chunks');
  }

  server.injectFault({ path: targetRel, mode: 'status', status: 500, after: 1, times: 1 });
  const progressFirst: ProgressSample[] = [];
  const firstLogStart = server.requests.length;
  const firstResult = await client.fetchPack('chapter-1', {
    onProgress: (sample) =>
      progressFirst.push({ loaded: sample.loaded, total: sample.total ?? -1 }),
  });
  const firstLog = server.requests.slice(firstLogStart);
  const targetEntriesFirst = firstLog.filter((entry) => entry.path === targetRel);
  const firstTargetEntry = targetEntriesFirst.find((entry) => entry.status === 206);
  const failedEntry = targetEntriesFirst.find((entry) => entry.status === 500);
  const firstFailure = fetchFailureInfo(firstResult);

  checks.add(
    'resume.first-fetch-network-failed',
    firstFailure.code === 'NETWORK_FAILED' &&
      firstFailure.details.stage === 'download' &&
      firstFailure.details.status === 500 &&
      firstFailure.details.offset === CHUNK_BYTES &&
      firstFailure.details.path === targetPath,
    {
      code: 'NETWORK_FAILED',
      stage: 'download',
      status: 500,
      offset: CHUNK_BYTES,
      path: targetPath,
    },
    {
      code: firstFailure.code,
      stage: firstFailure.details.stage ?? null,
      status: firstFailure.details.status ?? null,
      offset: firstFailure.details.offset ?? null,
      path: firstFailure.details.path ?? null,
    },
  );

  const expectedFailedRange = `bytes=${secondChunk.start}-${secondChunk.end}`;
  const expectedFirstRange = `bytes=${firstChunk.start}-${firstChunk.end}`;
  checks.add(
    'resume.failed-request-range',
    targetEntriesFirst.length === 2 &&
      firstTargetEntry !== undefined &&
      firstTargetEntry.status === 206 &&
      firstTargetEntry.rangeHeader === expectedFirstRange &&
      failedEntry !== undefined &&
      failedEntry.status === 500 &&
      failedEntry.rangeHeader === expectedFailedRange &&
      failedEntry.bytesSent === 0,
    {
      targetRequests: 2,
      firstRange: expectedFirstRange,
      firstStatus: 206,
      failedRange: expectedFailedRange,
      failedStatus: 500,
      failedBytesSent: 0,
    },
    {
      targetRequests: targetEntriesFirst.length,
      firstRange: firstTargetEntry?.rangeHeader ?? null,
      firstStatus: firstTargetEntry?.status ?? 0,
      failedRange: failedEntry?.rangeHeader ?? null,
      failedStatus: failedEntry?.status ?? 0,
      failedBytesSent: failedEntry?.bytesSent ?? null,
    },
  );

  const partialPath = join(storageRoot, 'packs', 'chapter-1', '.incoming', ...targetPath.split('/'));
  const partialBytes = readBytesIfExists(partialPath);
  const partialSize = partialBytes?.length ?? 0;
  const partialMatches =
    partialBytes !== null && bytesEqual(partialBytes, targetBytes.slice(0, partialSize));
  const incomingManifestExists = pathExistsSync(
    join(storageRoot, 'packs', 'chapter-1', '.incoming', 'manifest.json'),
  );
  const stagedIntro = readBytesIfExists(
    join(storageRoot, 'packs', 'chapter-1', '.incoming', ...introPath.split('/')),
  );
  const expectedIntro = chapterV1.files.get(introPath);
  const stagedIntroComplete =
    stagedIntro !== null && expectedIntro !== undefined && bytesEqual(stagedIntro, expectedIntro);
  const installedManifestExists = pathExistsSync(
    join(storageRoot, 'packs', 'chapter-1', 'manifest.json'),
  );
  const hasPackFirst = await client.hasPack('chapter-1');
  const hasPackFalse = hasPackFirst.ok && !hasPackFirst.value.present;
  const progressFirstAnalysis = analyzeProgress(progressFirst, chapterV1.payloadBytes);
  checks.add(
    'resume.partial-retained',
    partialMatches &&
      partialSize === CHUNK_BYTES &&
      incomingManifestExists &&
      stagedIntroComplete &&
      !installedManifestExists &&
      hasPackFalse &&
      client.budget.usedBytes === 0 &&
      progressFirstAnalysis.monotonic &&
      progressFirstAnalysis.totalConsistent &&
      progressFirst.every((sample) => sample.loaded < sample.total),
    {
      partialBytes: CHUNK_BYTES,
      partialMatchesPrefix: true,
      incomingManifest: true,
      stagedIntroComplete: true,
      installedManifest: false,
      hasPack: false,
      usedBytes: 0,
      completedProgressEmitted: false,
    },
    {
      partialBytes: partialSize,
      partialMatchesPrefix: partialMatches,
      incomingManifest: incomingManifestExists,
      stagedIntroComplete,
      installedManifest: installedManifestExists,
      hasPack: hasPackFalse,
      usedBytes: client.budget.usedBytes,
      progress: progressFirst,
    },
  );

  server.clearFaults();
  const progressSecond: ProgressSample[] = [];
  const secondLogStart = server.requests.length;
  const secondResult = await client.fetchPack('chapter-1', {
    onProgress: (sample) =>
      progressSecond.push({ loaded: sample.loaded, total: sample.total ?? -1 }),
  });
  const secondLog = server.requests.slice(secondLogStart);
  const secondManifestEntries = manifestRequestsFor(secondLog, 'chapter-1');
  const secondTargetEntries = secondLog.filter((entry) => entry.path === targetRel);
  const secondIntroEntries = secondLog.filter((entry) => entry.path === introRel);
  const targetAnalysis = analyzeFileRangeRequests(
    secondLog,
    'chapter-1',
    targetPath,
    targetEntry.sizeBytes,
    CHUNK_BYTES,
    CHUNK_BYTES,
  );
  const secondSuccess = fetchSuccess(secondResult);
  const resumeRangeHeader = secondTargetEntries[0]?.rangeHeader ?? '';
  const parsedResumeRange = parseRequestRange(secondTargetEntries[0]?.rangeHeader ?? null);
  const resumeStartOffset = parsedResumeRange?.start ?? 0;
  const completedChunks = secondTargetEntries.length;
  const expectedRemaining = expectedChunks(targetEntry.sizeBytes, CHUNK_BYTES, CHUNK_BYTES);

  checks.add(
    'resume.second-fetch-downloaded',
    secondResult.ok &&
      secondSuccess.status === 'ready' &&
      secondSuccess.source === 'downloaded' &&
      secondSuccess.manifest !== null &&
      packManifestsEqual(secondSuccess.manifest, chapterV1.manifest),
    { status: 'ready', source: 'downloaded', manifestMatches: true },
    {
      status: secondSuccess.status,
      source: secondSuccess.source,
      manifestMatches:
        secondSuccess.manifest !== null &&
        packManifestsEqual(secondSuccess.manifest, chapterV1.manifest),
    },
  );

  checks.add(
    'resume.range-from-offset',
    secondManifestEntries.length === 1 &&
      secondManifestEntries[0]?.status === 200 &&
      secondIntroEntries.length === 0 &&
      completedChunks === expectedRemaining.length &&
      targetAnalysis.all206 &&
      targetAnalysis.headersValid &&
      targetAnalysis.sequenceMatches &&
      resumeStartOffset === CHUNK_BYTES &&
      resumeRangeHeader === `bytes=${CHUNK_BYTES}-${secondChunk.end}` &&
      secondLog.length === 1 + completedChunks,
    {
      manifestRequests: 1,
      completedIntroFileRequests: 0,
      resumeStartOffset: CHUNK_BYTES,
      resumeRangeHeader: `bytes=${CHUNK_BYTES}-${secondChunk.end}`,
      remainingChunks: expectedRemaining.length,
      totalRequests: 1 + expectedRemaining.length,
      allRanges206: true,
    },
    {
      manifestRequests: secondManifestEntries.length,
      completedIntroFileRequests: secondIntroEntries.length,
      resumeStartOffset,
      resumeRangeHeader,
      completedChunks,
      remainingChunks: expectedRemaining.length,
      totalRequests: secondLog.length,
      all206: targetAnalysis.all206,
      headersValid: targetAnalysis.headersValid,
      sequenceMatches: targetAnalysis.sequenceMatches,
      actualRanges: targetAnalysis.actualRanges,
    },
  );

  const progressSecondAnalysis = analyzeProgress(progressSecond, chapterV1.payloadBytes);
  const firstResumedChunk = targetAnalysis.actualRanges[0];
  const firstResumedChunkLength =
    firstResumedChunk === undefined ? 0 : firstResumedChunk.end - firstResumedChunk.start + 1;
  const expectedFirstResumedLoaded =
    precedingBytes + resumeStartOffset + firstResumedChunkLength;
  const firstLoadedAfterPreceding = progressSecond.find(
    (sample) => sample.loaded > precedingBytes,
  )?.loaded;
  checks.add(
    'resume.progress-includes-resume-offset',
    progressSecondAnalysis.monotonic &&
      progressSecondAnalysis.totalConsistent &&
      progressSecondAnalysis.lastIsComplete &&
      resumeStartOffset > 0 &&
      firstLoadedAfterPreceding === expectedFirstResumedLoaded &&
      progressSecond.some((sample) => sample.loaded >= precedingBytes + resumeStartOffset),
    {
      monotonic: true,
      totalConsistent: true,
      finalLoaded: chapterV1.payloadBytes,
      expectedFirstResumedLoaded,
    },
    {
      monotonic: progressSecondAnalysis.monotonic,
      totalConsistent: progressSecondAnalysis.totalConsistent,
      finalLoaded: progressSecondAnalysis.finalLoaded,
      firstResumedLoaded: firstLoadedAfterPreceding ?? null,
      progress: progressSecond,
    },
  );

  const finalInspection = inspectInstalledPack(storageRoot, chapterV1);
  const hasPackFinal = await client.hasPack('chapter-1');
  const hasPackFinalOk = hasPresenceMatches(hasPackFinal, chapterV1);
  const finalResidue = findStorageResidue(storageRoot);
  checks.add(
    'resume.disk-installed-clean',
    finalInspection.clean &&
      hasPackFinalOk &&
      client.budget.usedBytes === chapterV1.payloadBytes &&
      finalResidue.incomingDirs.length === 0 &&
      finalResidue.backupEntries.length === 0,
    {
      clean: true,
      hasPack: true,
      usedBytes: chapterV1.payloadBytes,
      incomingResidue: 0,
      backupResidue: 0,
    },
    {
      clean: finalInspection.clean,
      hasPack: hasPackFinalOk,
      usedBytes: client.budget.usedBytes,
      incomingResidue: finalResidue.incomingDirs.length,
      backupResidue: finalResidue.backupEntries.length,
      inspection: finalInspection,
    },
  );

  return {
    packId: 'chapter-1',
    filePath: targetPath,
    failedRequestRange: failedEntry?.rangeHeader ?? '',
    failedStatusCode: failedEntry?.status ?? 0,
    failureCode: firstFailure.code ?? 'none',
    partialBytesOnDisk: partialSize,
    resumeStartOffset,
    resumeRangeHeader,
    firstFetchRequests: firstLog.length,
    secondFetchRequests: secondLog.length,
    completedChunks,
    finalLoaded: progressSecondAnalysis.finalLoaded,
    totalBytes: chapterV1.payloadBytes,
    incomingResidue: finalResidue.incomingDirs.length,
    backupResidue: finalResidue.backupEntries.length,
  };
}

// ---------------------------------------------------------------------------
// Scenario 3: checksum mismatch rollback + retry replacement
// ---------------------------------------------------------------------------

async function runChecksumRollbackScenario(ctx: FixtureContext): Promise<ChecksumRollbackSummary> {
  const { runDir, server, checks, cdnLiveDir, cdnV2Dir, baseV1, baseV2 } = ctx;
  const storageRoot = join(runDir, 'storage-rollback');
  ctx.storageRoots.push(storageRoot);
  const storage = new FilePackStorage(storageRoot);
  const client = makeClient(server, storage, { rangeChunkBytes: CHUNK_BYTES });

  const baseline = await client.fetchPack('base');
  const baselineSuccess = fetchSuccess(baseline);
  const baselineInspection = inspectInstalledPack(storageRoot, baseV1);
  checks.add(
    'checksum.baseline-v1-installed',
    baseline.ok &&
      baselineSuccess.source === 'downloaded' &&
      baselineInspection.clean &&
      client.budget.usedBytes === baseV1.payloadBytes,
    { source: 'downloaded', clean: true, usedBytes: baseV1.payloadBytes },
    {
      source: baselineSuccess.source,
      clean: baselineInspection.clean,
      usedBytes: client.budget.usedBytes,
    },
  );

  const beforeState = capturePackState(storageRoot, 'base');
  const tamperedPath = 'config/game.json';
  const tamperedEntry = requireFile(baseV2.manifest, tamperedPath);
  publishPackToCdn(cdnLiveDir, cdnV2Dir, 'base');
  const tamperedFileAbs = join(cdnLiveDir, 'packs', 'base', ...tamperedPath.split('/'));
  const tamperedBytes = corruptFileSameSize(tamperedFileAbs);
  const expectedChecksum = tamperedEntry.checksum;
  const actualChecksum = sha256ChecksumSync(tamperedBytes);

  const logStart = server.requests.length;
  const failedResult = await client.fetchPack('base');
  const failedLog = server.requests.slice(logStart);
  const failure = fetchFailureInfo(failedResult);
  checks.add(
    'checksum.failure-code-details',
    failure.code === 'PACK_CHECKSUM_MISMATCH' &&
      failure.details.path === tamperedPath &&
      failure.details.expected === expectedChecksum &&
      failure.details.actual === actualChecksum &&
      failure.details.sizeBytes === tamperedEntry.sizeBytes &&
      failure.details.actualSize === tamperedBytes.length &&
      expectedChecksum !== actualChecksum,
    {
      code: 'PACK_CHECKSUM_MISMATCH',
      path: tamperedPath,
      expected: expectedChecksum,
      actual: actualChecksum,
      sizeBytes: tamperedEntry.sizeBytes,
      actualSize: tamperedBytes.length,
    },
    {
      code: failure.code,
      path: failure.details.path ?? null,
      expected: failure.details.expected ?? null,
      actual: failure.details.actual ?? null,
      sizeBytes: failure.details.sizeBytes ?? null,
      actualSize: failure.details.actualSize ?? null,
    },
  );

  const tamperedLogEntries = failedLog.filter(
    (entry) => entry.path === cdnPackPath('base', tamperedPath),
  );
  const laterFileEntries = failedLog.filter((entry) =>
    ['maps/new-area.bin', 'textures/player.bin', 'texts/hello world.txt'].some(
      (path) => entry.path === cdnPackPath('base', path),
    ),
  );
  checks.add(
    'checksum.stops-after-mismatch',
    tamperedLogEntries.length > 0 &&
      tamperedLogEntries.some((entry) => entry.status === 206) &&
      laterFileEntries.length === 0,
    { tamperedFileRequested: true, laterFilesRequested: 0 },
    {
      tamperedFileRequests: tamperedLogEntries.length,
      laterFileRequests: laterFileEntries.length,
    },
  );

  const unchangedAfterFailure = packStateUnchanged(storageRoot, 'base', beforeState);
  const inspectionAfterFailure = inspectInstalledPack(storageRoot, baseV1);
  const hasPackAfterFailure = await client.hasPack('base');
  const hasPackPreserved = hasPresenceMatches(hasPackAfterFailure, baseV1);
  const residueAfterFailure = findStorageResidue(storageRoot);
  const usedBytesAfterFailure = client.budget.usedBytes;
  const oldPackPreserved =
    unchangedAfterFailure &&
    inspectionAfterFailure.clean &&
    hasPackPreserved &&
    residueAfterFailure.incomingDirs.length === 0 &&
    residueAfterFailure.backupEntries.length === 0 &&
    usedBytesAfterFailure === baseV1.payloadBytes;
  checks.add(
    'checksum.old-pack-preserved',
    oldPackPreserved,
    {
      diskUnchanged: true,
      v1InspectionClean: true,
      hasPack: true,
      incomingResidue: 0,
      backupResidue: 0,
      usedBytes: baseV1.payloadBytes,
    },
    {
      diskUnchanged: unchangedAfterFailure,
      v1InspectionClean: inspectionAfterFailure.clean,
      hasPack: hasPackPreserved,
      incomingResidue: residueAfterFailure.incomingDirs.length,
      backupResidue: residueAfterFailure.backupEntries.length,
      usedBytes: usedBytesAfterFailure,
      inspection: inspectionAfterFailure,
    },
  );

  publishPackToCdn(cdnLiveDir, cdnV2Dir, 'base');
  const retryResult = await client.fetchPack('base');
  const retrySuccess = fetchSuccess(retryResult);
  const inspectionAfterRetry = inspectInstalledPack(storageRoot, baseV2);
  const residueAfterRetry = findStorageResidue(storageRoot);
  const hasPackAfterRetry = await client.hasPack('base');
  const hasPackV2 = hasPresenceMatches(hasPackAfterRetry, baseV2);
  const usedBytesAfterRetry = client.budget.usedBytes;
  const retryFiles = walkFilesSync(join(storageRoot, 'packs', 'base'));
  const oldFileRemoved = !retryFiles.includes('legacy/only-v1.txt');
  checks.add(
    'checksum.retry-replaces-with-v2',
    retryResult.ok &&
      retrySuccess.status === 'ready' &&
      retrySuccess.source === 'downloaded' &&
      retrySuccess.manifest !== null &&
      packManifestsEqual(retrySuccess.manifest, baseV2.manifest) &&
      inspectionAfterRetry.clean &&
      hasPackV2 &&
      oldFileRemoved &&
      retryFiles.includes('maps/new-area.bin') &&
      residueAfterRetry.incomingDirs.length === 0 &&
      residueAfterRetry.backupEntries.length === 0 &&
      usedBytesAfterRetry === baseV2.payloadBytes,
    {
      source: 'downloaded',
      v2InspectionClean: true,
      hasPack: true,
      oldV1FileRemoved: true,
      newV2FilePresent: true,
      residue: 0,
      usedBytes: baseV2.payloadBytes,
    },
    {
      source: retrySuccess.source,
      v2InspectionClean: inspectionAfterRetry.clean,
      hasPack: hasPackV2,
      oldV1FileRemoved: oldFileRemoved,
      newV2FilePresent: retryFiles.includes('maps/new-area.bin'),
      incomingResidue: residueAfterRetry.incomingDirs.length,
      backupResidue: residueAfterRetry.backupEntries.length,
      usedBytes: usedBytesAfterRetry,
      inspection: inspectionAfterRetry,
    },
  );

  return {
    packId: 'base',
    failureCode: failure.code ?? 'none',
    failedPath: typeof failure.details.path === 'string' ? failure.details.path : '',
    expectedChecksum,
    actualChecksum,
    oldPackPreserved,
    incomingResidueAfterFailure: residueAfterFailure.incomingDirs.length,
    backupResidueAfterFailure: residueAfterFailure.backupEntries.length,
    usedBytesAfterFailure,
    retrySource: retrySuccess.source,
    oldFileRemovedAfterReplace: oldFileRemoved,
    usedBytesAfterRetry,
  };
}

// ---------------------------------------------------------------------------
// Scenario 4: version mismatch falls back to local pack
// ---------------------------------------------------------------------------

async function runVersionMismatchScenario(ctx: FixtureContext): Promise<VersionMismatchSummary> {
  const { runDir, server, checks, cdnLiveDir, cdnV1Dir, chapterV1 } = ctx;
  const storageRoot = join(runDir, 'storage-version');
  ctx.storageRoots.push(storageRoot);
  const storage = new FilePackStorage(storageRoot);
  const client = makeClient(server, storage, { rangeChunkBytes: CHUNK_BYTES });

  const installResult = await client.fetchPack('chapter-1');
  const installSuccess = fetchSuccess(installResult);
  const beforeState = capturePackState(storageRoot, 'chapter-1');
  const usedBefore = client.budget.usedBytes;
  checks.add(
    'version.baseline-local-installed',
    installResult.ok &&
      installSuccess.source === 'downloaded' &&
      usedBefore === chapterV1.payloadBytes &&
      inspectInstalledPack(storageRoot, chapterV1).clean,
    { source: 'downloaded', usedBytes: chapterV1.payloadBytes, clean: true },
    { source: installSuccess.source, usedBytes: usedBefore },
  );

  writePackManifestVersions(cdnLiveDir, 'chapter-1', {
    engineVersion: MISMATCH_ENGINE_VERSION,
    assetVersion: MISMATCH_ASSET_VERSION,
  });

  const logStart = server.requests.length;
  const mismatchResult = await client.fetchPack('chapter-1');
  const mismatchLog = server.requests.slice(logStart);
  const manifestEntries = manifestRequestsFor(mismatchLog, 'chapter-1');
  const fileEntries = fileRequestsFor(mismatchLog, 'chapter-1');
  const failure = fetchFailureInfo(mismatchResult);
  const expectedVersions = {
    engineVersion: FIXTURE_ENGINE_VERSION,
    assetVersion: FIXTURE_ASSET_VERSION,
  };
  const actualVersions = {
    engineVersion: MISMATCH_ENGINE_VERSION,
    assetVersion: MISMATCH_ASSET_VERSION,
  };
  const detailsExpected = failure.details.expected;
  const detailsActual = failure.details.actual;
  const expectedMatch =
    typeof detailsExpected === 'object' &&
    detailsExpected !== null &&
    (detailsExpected as Record<string, unknown>).engineVersion === expectedVersions.engineVersion &&
    (detailsExpected as Record<string, unknown>).assetVersion === expectedVersions.assetVersion;
  const actualMatch =
    typeof detailsActual === 'object' &&
    detailsActual !== null &&
    (detailsActual as Record<string, unknown>).engineVersion === actualVersions.engineVersion &&
    (detailsActual as Record<string, unknown>).assetVersion === actualVersions.assetVersion;
  checks.add(
    'version.failure-code',
    failure.code === 'PACK_VERSION_MISMATCH' && expectedMatch && actualMatch,
    {
      code: 'PACK_VERSION_MISMATCH',
      expected: expectedVersions,
      actual: actualVersions,
    },
    {
      code: failure.code,
      expected: detailsExpected ?? null,
      actual: detailsActual ?? null,
    },
  );

  checks.add(
    'version.only-manifest-requested',
    mismatchLog.length === 1 &&
      manifestEntries.length === 1 &&
      manifestEntries[0]?.status === 200 &&
      manifestEntries[0]?.rangeHeader === null &&
      fileEntries.length === 0,
    { totalRequests: 1, manifestRequests: 1, fileRequests: 0 },
    {
      totalRequests: mismatchLog.length,
      manifestRequests: manifestEntries.length,
      fileRequests: fileEntries.length,
      manifestStatus: manifestEntries[0]?.status ?? null,
    },
  );

  const unchanged = packStateUnchanged(storageRoot, 'chapter-1', beforeState);
  const inspectionV1 = inspectInstalledPack(storageRoot, chapterV1);
  const hasPackPreserved = hasPresenceMatches(await client.hasPack('chapter-1'), chapterV1);
  const residue = findStorageResidue(storageRoot);
  const localPackPreserved =
    unchanged &&
    inspectionV1.clean &&
    hasPackPreserved &&
    residue.incomingDirs.length === 0 &&
    residue.backupEntries.length === 0 &&
    client.budget.usedBytes === usedBefore;
  checks.add(
    'version.local-pack-preserved',
    localPackPreserved,
    {
      diskUnchanged: true,
      v1InspectionClean: true,
      hasPack: true,
      residue: 0,
      usedBytes: usedBefore,
    },
    {
      diskUnchanged: unchanged,
      v1InspectionClean: inspectionV1.clean,
      hasPack: hasPackPreserved,
      incomingResidue: residue.incomingDirs.length,
      backupResidue: residue.backupEntries.length,
      usedBytes: client.budget.usedBytes,
    },
  );

  const emptyRoot = join(runDir, 'storage-version-empty');
  ctx.storageRoots.push(emptyRoot);
  const emptyStorage = new FilePackStorage(emptyRoot);
  const emptyClient = makeClient(server, emptyStorage, { rangeChunkBytes: CHUNK_BYTES });
  const emptyLogStart = server.requests.length;
  const emptyResult = await emptyClient.fetchPack('chapter-1');
  const emptyLog = server.requests.slice(emptyLogStart);
  const emptyManifestEntries = manifestRequestsFor(emptyLog, 'chapter-1');
  const emptyFileEntries = fileRequestsFor(emptyLog, 'chapter-1');
  const emptyFailure = fetchFailureInfo(emptyResult);
  const emptyPackDirAbsent = !pathExistsSync(join(emptyRoot, 'packs', 'chapter-1'));
  const emptyHasPack = await emptyClient.hasPack('chapter-1');
  const emptyHasPackFalse = emptyHasPack.ok && !emptyHasPack.value.present;
  const emptyResidue = findStorageResidue(emptyRoot);
  const noLocalPackDirCreated =
    emptyPackDirAbsent &&
    walkFilesSync(emptyRoot).length === 0 &&
    emptyHasPackFalse &&
    emptyResidue.incomingDirs.length === 0 &&
    emptyResidue.backupEntries.length === 0;
  checks.add(
    'version.no-local-no-disk-changes',
    emptyFailure.code === 'PACK_VERSION_MISMATCH' &&
      emptyLog.length === 1 &&
      emptyManifestEntries.length === 1 &&
      emptyFileEntries.length === 0 &&
      noLocalPackDirCreated,
    {
      code: 'PACK_VERSION_MISMATCH',
      manifestRequests: 1,
      fileRequests: 0,
      diskFiles: 0,
      packDirExists: false,
      hasPack: false,
    },
    {
      code: emptyFailure.code,
      manifestRequests: emptyManifestEntries.length,
      fileRequests: emptyFileEntries.length,
      diskFiles: walkFilesSync(emptyRoot).length,
      packDirExists: !emptyPackDirAbsent,
      hasPack: !emptyHasPackFalse,
    },
  );

  publishPackToCdn(cdnLiveDir, cdnV1Dir, 'chapter-1');

  return {
    packId: 'chapter-1',
    failureCode: failure.code ?? 'none',
    fileRequests: fileEntries.length,
    manifestRequests: manifestEntries.length,
    localPackPreserved,
    plainFailureCodeWithNoLocal: emptyFailure.code ?? 'none',
    noLocalPackDirCreated,
  };
}

// ---------------------------------------------------------------------------
// Scenario 5: Storage Budget reject / evict / refresh / higher budget
// ---------------------------------------------------------------------------

async function runStorageBudgetScenario(ctx: FixtureContext): Promise<StorageBudgetSummary> {
  const { runDir, server, checks, baseV2, chapterV1 } = ctx;
  const baseBytes = baseV2.payloadBytes;
  const chapterBytes = chapterV1.payloadBytes;

  const freshRoot = join(runDir, 'storage-budget-fresh');
  ctx.storageRoots.push(freshRoot);
  const freshStorage = new FilePackStorage(freshRoot);
  const freshClient = makeClient(server, freshStorage, {
    storageBudgetBytes: 1,
    rangeChunkBytes: CHUNK_BYTES,
  });
  const freshLogStart = server.requests.length;
  const freshResult = await freshClient.fetchPack('chapter-1');
  const freshLog = server.requests.slice(freshLogStart);
  const freshManifestEntries = manifestRequestsFor(freshLog, 'chapter-1');
  const freshFileEntries = fileRequestsFor(freshLog, 'chapter-1');
  const freshFailure = fetchFailureInfo(freshResult);
  const freshResidue = findStorageResidue(freshRoot);
  const freshHasPack = await freshClient.hasPack('chapter-1');
  const freshHasPackFalse = freshHasPack.ok && !freshHasPack.value.present;
  checks.add(
    'budget.fresh-below-pack-size',
    freshFailure.code === 'PACK_STORAGE_BUDGET_EXCEEDED' &&
      freshLog.length === 1 &&
      freshManifestEntries.length === 1 &&
      freshFileEntries.length === 0 &&
      walkFilesSync(freshRoot).length === 0 &&
      freshHasPackFalse &&
      freshResidue.incomingDirs.length === 0 &&
      freshResidue.backupEntries.length === 0,
    {
      code: 'PACK_STORAGE_BUDGET_EXCEEDED',
      manifestRequests: 1,
      fileRequests: 0,
      diskFiles: 0,
      hasPack: false,
    },
    {
      code: freshFailure.code,
      manifestRequests: freshManifestEntries.length,
      fileRequests: freshFileEntries.length,
      diskFiles: walkFilesSync(freshRoot).length,
      hasPack: !freshHasPackFalse,
    },
  );

  const storageRoot = join(runDir, 'storage-budget');
  ctx.storageRoots.push(storageRoot);
  const storageA = new FilePackStorage(storageRoot);
  const clientA = makeClient(server, storageA, {
    storageBudgetBytes: baseBytes + chapterBytes + 1024,
    rangeChunkBytes: CHUNK_BYTES,
  });
  const installBase = await clientA.fetchPack('base');
  const installBaseSuccess = fetchSuccess(installBase);
  checks.add(
    'budget.baseline-base-installed',
    installBase.ok &&
      installBaseSuccess.source === 'downloaded' &&
      inspectInstalledPack(storageRoot, baseV2).clean &&
      clientA.budget.usedBytes === baseBytes,
    { source: 'downloaded', clean: true, usedBytes: baseBytes },
    {
      source: installBaseSuccess.source,
      usedBytes: clientA.budget.usedBytes,
      clean: inspectInstalledPack(storageRoot, baseV2).clean,
    },
  );

  const budgetTotal = baseBytes + chapterBytes - 1;
  const storageB = new FilePackStorage(storageRoot);
  const clientB = makeClient(server, storageB, {
    storageBudgetBytes: budgetTotal,
    rangeChunkBytes: CHUNK_BYTES,
  });
  const refreshB = await clientB.refreshBudget();
  const refreshUsed = refreshB.ok ? refreshB.value.usedBytes : -1;
  checks.add(
    'budget.refresh-reopens-storage',
    refreshB.ok &&
      refreshUsed === baseBytes &&
      clientB.budget.usedBytes === baseBytes &&
      clientB.budget.totalBytes === budgetTotal,
    { usedBytes: baseBytes, totalBytes: budgetTotal },
    {
      ok: refreshB.ok,
      usedBytes: refreshUsed,
      budgetUsed: clientB.budget.usedBytes,
      totalBytes: clientB.budget.totalBytes,
    },
  );

  const snapshotBeforeReject = snapshotTreeSync(storageRoot);
  const rejectLogStart = server.requests.length;
  const rejectResult = await clientB.fetchPack('chapter-1');
  const rejectLog = server.requests.slice(rejectLogStart);
  const rejectManifestEntries = manifestRequestsFor(rejectLog, 'chapter-1');
  const rejectFileEntries = fileRequestsFor(rejectLog, 'chapter-1');
  const rejectFailure = fetchFailureInfo(rejectResult);
  const expectedProjected = baseBytes + chapterBytes;
  checks.add(
    'budget.reject-code-and-requests',
    rejectFailure.code === 'PACK_STORAGE_BUDGET_EXCEEDED' &&
      rejectFailure.details.requiredBytes === chapterBytes &&
      rejectFailure.details.totalBytes === budgetTotal &&
      rejectFailure.details.usedBytes === baseBytes &&
      rejectFailure.details.availableBytes === budgetTotal - baseBytes &&
      rejectFailure.details.projectedUsed === expectedProjected &&
      rejectFailure.details.oldPackBytes === 0 &&
      rejectLog.length === 1 &&
      rejectManifestEntries.length === 1 &&
      rejectFileEntries.length === 0,
    {
      code: 'PACK_STORAGE_BUDGET_EXCEEDED',
      requiredBytes: chapterBytes,
      totalBytes: budgetTotal,
      usedBytes: baseBytes,
      availableBytes: budgetTotal - baseBytes,
      projectedUsed: expectedProjected,
      manifestRequests: 1,
      fileRequests: 0,
    },
    {
      code: rejectFailure.code,
      requiredBytes: rejectFailure.details.requiredBytes ?? null,
      totalBytes: rejectFailure.details.totalBytes ?? null,
      usedBytes: rejectFailure.details.usedBytes ?? null,
      availableBytes: rejectFailure.details.availableBytes ?? null,
      projectedUsed: rejectFailure.details.projectedUsed ?? null,
      manifestRequests: rejectManifestEntries.length,
      fileRequests: rejectFileEntries.length,
    },
  );

  const unchanged = snapshotsEqual(snapshotBeforeReject, snapshotTreeSync(storageRoot));
  const baseInspection = inspectInstalledPack(storageRoot, baseV2);
  const hasBase = hasPresenceMatches(await clientB.hasPack('base'), baseV2);
  const chapterDirAbsent = !pathExistsSync(join(storageRoot, 'packs', 'chapter-1'));
  const hasChapter = await clientB.hasPack('chapter-1');
  const chapterAbsent = hasChapter.ok && !hasChapter.value.present;
  const rejectResidue = findStorageResidue(storageRoot);
  const oldPackPreserved =
    unchanged &&
    baseInspection.clean &&
    hasBase &&
    chapterDirAbsent &&
    chapterAbsent &&
    rejectResidue.incomingDirs.length === 0 &&
    rejectResidue.backupEntries.length === 0 &&
    clientB.budget.usedBytes === baseBytes;
  checks.add(
    'budget.reject-keeps-old-pack',
    oldPackPreserved,
    {
      diskUnchanged: true,
      baseClean: true,
      hasBase: true,
      chapterDirAbsent: true,
      usedBytes: baseBytes,
      residue: 0,
    },
    {
      diskUnchanged: unchanged,
      baseClean: baseInspection.clean,
      hasBase,
      chapterDirAbsent,
      chapterAbsent,
      usedBytes: clientB.budget.usedBytes,
      incomingResidue: rejectResidue.incomingDirs.length,
      backupResidue: rejectResidue.backupEntries.length,
    },
  );

  const usedBytesBeforeEvict = clientB.budget.usedBytes;
  const evictResult = await clientB.evictPack('base');
  const baseDirRemoved = !pathExistsSync(join(storageRoot, 'packs', 'base'));
  const hasBaseAfterEvict = await clientB.hasPack('base');
  const baseAbsentAfterEvict = hasBaseAfterEvict.ok && !hasBaseAfterEvict.value.present;
  const usedBytesAfterEvict = clientB.budget.usedBytes;
  const evictAgainResult = await clientB.evictPack('base');
  const evictIdempotent =
    evictResult.ok &&
    baseDirRemoved &&
    baseAbsentAfterEvict &&
    usedBytesAfterEvict === 0 &&
    evictAgainResult.ok &&
    clientB.budget.usedBytes === 0;
  checks.add(
    'budget.evict-frees-budget-idempotent',
    evictIdempotent,
    {
      evictOk: true,
      baseDirRemoved: true,
      hasBase: false,
      usedBytesAfterEvict: 0,
      secondEvictOk: true,
      secondEvictUsedBytes: 0,
    },
    {
      evictOk: evictResult.ok,
      baseDirRemoved,
      hasBase: !baseAbsentAfterEvict,
      usedBytesAfterEvict,
      secondEvictOk: evictAgainResult.ok,
      secondEvictUsedBytes: clientB.budget.usedBytes,
    },
  );

  const chapterLogStart = server.requests.length;
  const chapterResult = await clientB.fetchPack('chapter-1');
  const chapterSuccess = fetchSuccess(chapterResult);
  const chapterInspection = inspectInstalledPack(storageRoot, chapterV1);
  const chapterResidue = findStorageResidue(storageRoot);
  const fetchAfterEvictSucceeded =
    chapterResult.ok &&
    chapterSuccess.source === 'downloaded' &&
    chapterInspection.clean &&
    clientB.budget.usedBytes === chapterBytes &&
    chapterResidue.incomingDirs.length === 0 &&
    chapterResidue.backupEntries.length === 0 &&
    server.requests.length > chapterLogStart;
  checks.add(
    'budget.fetch-succeeds-after-evict',
    fetchAfterEvictSucceeded,
    {
      source: 'downloaded',
      clean: true,
      usedBytes: chapterBytes,
      residue: 0,
    },
    {
      source: chapterSuccess.source,
      clean: chapterInspection.clean,
      usedBytes: clientB.budget.usedBytes,
      incomingResidue: chapterResidue.incomingDirs.length,
      backupResidue: chapterResidue.backupEntries.length,
    },
  );

  const higherTotal = baseBytes + chapterBytes + 128;
  const storageC = new FilePackStorage(storageRoot);
  const clientC = makeClient(server, storageC, {
    storageBudgetBytes: higherTotal,
    rangeChunkBytes: CHUNK_BYTES,
  });
  const refreshC = await clientC.refreshBudget();
  const refreshUsedBytes = refreshC.ok ? refreshC.value.usedBytes : -1;
  const higherBaseResult = await clientC.fetchPack('base');
  const higherBaseSuccess = fetchSuccess(higherBaseResult);
  const higherBaseInspection = inspectInstalledPack(storageRoot, baseV2);
  const higherChapterInspection = inspectInstalledPack(storageRoot, chapterV1);
  const higherResidue = findStorageResidue(storageRoot);
  const usedAfterHigherBudgetFetch = clientC.budget.usedBytes;
  checks.add(
    'budget.higher-budget-refresh-and-install',
    refreshC.ok &&
      refreshUsedBytes === chapterBytes &&
      higherBaseResult.ok &&
      higherBaseSuccess.source === 'downloaded' &&
      higherBaseInspection.clean &&
      higherChapterInspection.clean &&
      higherResidue.incomingDirs.length === 0 &&
      higherResidue.backupEntries.length === 0 &&
      usedAfterHigherBudgetFetch === chapterBytes + baseBytes &&
      clientC.budget.totalBytes === higherTotal,
    {
      refreshUsedBytes: chapterBytes,
      source: 'downloaded',
      baseClean: true,
      chapterClean: true,
      usedBytes: chapterBytes + baseBytes,
      totalBytes: higherTotal,
    },
    {
      refreshUsedBytes,
      source: higherBaseSuccess.source,
      baseClean: higherBaseInspection.clean,
      chapterClean: higherChapterInspection.clean,
      usedBytes: usedAfterHigherBudgetFetch,
      totalBytes: clientC.budget.totalBytes,
      incomingResidue: higherResidue.incomingDirs.length,
      backupResidue: higherResidue.backupEntries.length,
    },
  );

  return {
    packId: 'chapter-1',
    failureCode: rejectFailure.code ?? 'none',
    fileRequestsOnReject: rejectFileEntries.length,
    oldPackPreserved,
    usedBytesBeforeEvict,
    usedBytesAfterEvict,
    evictIdempotent,
    fetchAfterEvictSucceeded,
    refreshUsedBytes,
    freshBudgetFailureCode: freshFailure.code ?? 'none',
    usedAfterHigherBudgetFetch,
  };
}

// ---------------------------------------------------------------------------
// Scenario 6: atomic replace failure rollback via FilePackStorage injection
// ---------------------------------------------------------------------------

async function runAtomicRollbackScenario(ctx: FixtureContext): Promise<AtomicRollbackSummary> {
  const { runDir, server, checks, cdnLiveDir, cdnV2Dir, chapterV1, chapterV2 } = ctx;
  const storageRoot = join(runDir, 'storage-atomic');
  ctx.storageRoots.push(storageRoot);
  const storage = new FilePackStorage(storageRoot);
  const client = makeClient(server, storage, { rangeChunkBytes: CHUNK_BYTES });

  const installResult = await client.fetchPack('chapter-1');
  const installSuccess = fetchSuccess(installResult);
  const installInspection = inspectInstalledPack(storageRoot, chapterV1);
  checks.add(
    'atomic.baseline-v1-installed',
    installResult.ok &&
      installSuccess.source === 'downloaded' &&
      installInspection.clean &&
      client.budget.usedBytes === chapterV1.payloadBytes,
    { source: 'downloaded', clean: true, usedBytes: chapterV1.payloadBytes },
    {
      source: installSuccess.source,
      clean: installInspection.clean,
      usedBytes: client.budget.usedBytes,
    },
  );

  const beforeState = capturePackState(storageRoot, 'chapter-1');
  const usedBefore = client.budget.usedBytes;
  publishPackToCdn(cdnLiveDir, cdnV2Dir, 'chapter-1');
  storage.injectRenameFailure('after-backup', 1);

  const logStart = server.requests.length;
  const failedResult = await client.fetchPack('chapter-1');
  const failure = fetchFailureInfo(failedResult);
  const statsAfterFailure = storage.stats;
  const failedLog = server.requests.slice(logStart);
  checks.add(
    'atomic.rename-failure-injected',
    failure.code === 'INTERNAL' &&
      failure.details.stage === 'atomic-replace' &&
      failure.details.storageCode === 'INJECTED_FAILURE' &&
      failure.platformCode === 'INJECTED_FAILURE' &&
      statsAfterFailure.injectedRenameFailures >= 1 &&
      statsAfterFailure.backupRestores >= 1 &&
      failedLog.length > 0,
    {
      code: 'INTERNAL',
      stage: 'atomic-replace',
      storageCode: 'INJECTED_FAILURE',
      injected: '>= 1',
      backupRestores: '>= 1',
    },
    {
      code: failure.code,
      stage: failure.details.stage ?? null,
      storageCode: failure.details.storageCode ?? null,
      platformCode: failure.platformCode ?? null,
      injectedRenameFailures: statsAfterFailure.injectedRenameFailures,
      backupRestores: statsAfterFailure.backupRestores,
    },
  );

  const unchanged = packStateUnchanged(storageRoot, 'chapter-1', beforeState);
  const inspectionAfterFailure = inspectInstalledPack(storageRoot, chapterV1);
  const hasPackAfterFailure = await client.hasPack('chapter-1');
  const hasPackPreserved = hasPresenceMatches(hasPackAfterFailure, chapterV1);
  const residueAfterFailure = findStorageResidue(storageRoot);
  const usedAfterFailure = client.budget.usedBytes;
  const oldPackPreserved =
    unchanged &&
    inspectionAfterFailure.clean &&
    hasPackPreserved &&
    residueAfterFailure.incomingDirs.length === 0 &&
    residueAfterFailure.backupEntries.length === 0 &&
    usedAfterFailure === usedBefore;
  checks.add(
    'atomic.old-pack-restored-after-failure',
    oldPackPreserved,
    {
      diskUnchanged: true,
      v1InspectionClean: true,
      hasPack: true,
      incomingResidue: 0,
      backupResidue: 0,
      usedBytes: usedBefore,
    },
    {
      diskUnchanged: unchanged,
      v1InspectionClean: inspectionAfterFailure.clean,
      hasPack: hasPackPreserved,
      incomingResidue: residueAfterFailure.incomingDirs.length,
      backupResidue: residueAfterFailure.backupEntries.length,
      usedBytes: usedAfterFailure,
      inspection: inspectionAfterFailure,
    },
  );

  const retryResult = await client.fetchPack('chapter-1');
  const retrySuccess = fetchSuccess(retryResult);
  const inspectionAfterRetry = inspectInstalledPack(storageRoot, chapterV2);
  const residueAfterRetry = findStorageResidue(storageRoot);
  const hasPackAfterRetry = await client.hasPack('chapter-1');
  const hasPackV2 = hasPresenceMatches(hasPackAfterRetry, chapterV2);
  const usedAfterRetry = client.budget.usedBytes;
  const statsAfterRetry = storage.stats;
  checks.add(
    'atomic.retry-replaces-with-v2',
    retryResult.ok &&
      retrySuccess.status === 'ready' &&
      retrySuccess.source === 'downloaded' &&
      retrySuccess.manifest !== null &&
      packManifestsEqual(retrySuccess.manifest, chapterV2.manifest) &&
      inspectionAfterRetry.clean &&
      hasPackV2 &&
      residueAfterRetry.incomingDirs.length === 0 &&
      residueAfterRetry.backupEntries.length === 0 &&
      usedAfterRetry === chapterV2.payloadBytes &&
      statsAfterRetry.renameSuccesses >= 2,
    {
      source: 'downloaded',
      v2InspectionClean: true,
      hasPack: true,
      residue: 0,
      usedBytes: chapterV2.payloadBytes,
    },
    {
      source: retrySuccess.source,
      v2InspectionClean: inspectionAfterRetry.clean,
      hasPack: hasPackV2,
      incomingResidue: residueAfterRetry.incomingDirs.length,
      backupResidue: residueAfterRetry.backupEntries.length,
      usedBytes: usedAfterRetry,
      renameSuccesses: statsAfterRetry.renameSuccesses,
      inspection: inspectionAfterRetry,
    },
  );

  return {
    packId: 'chapter-1',
    failureCode: failure.code ?? 'none',
    storageCode: typeof failure.details.storageCode === 'string' ? failure.details.storageCode : null,
    renameFailureInjected: statsAfterFailure.injectedRenameFailures,
    backupRestores: statsAfterFailure.backupRestores,
    oldPackPreserved,
    incomingResidueAfterFailure: residueAfterFailure.incomingDirs.length,
    backupResidueAfterFailure: residueAfterFailure.backupEntries.length,
    retrySource: retrySuccess.source,
    incomingResidueAfterRetry: residueAfterRetry.incomingDirs.length,
    backupResidueAfterRetry: residueAfterRetry.backupEntries.length,
  };
}

// ---------------------------------------------------------------------------
// Scenario 7: filesystem persistence across new storage/client instances + final residue
// ---------------------------------------------------------------------------

interface PersistenceRestartData {
  readonly refreshUsedBytes: number;
  readonly hasPackPresent: boolean;
  readonly fetchSource: string;
}

async function runPersistenceRestartScenario(ctx: FixtureContext): Promise<PersistenceRestartData> {
  const { runDir, server, checks, baseV1 } = ctx;
  const storageRoot = join(runDir, 'storage-first');
  const storage = new FilePackStorage(storageRoot);
  const client = makeClient(server, storage, { rangeChunkBytes: CHUNK_BYTES });
  const refresh = await client.refreshBudget();
  const refreshUsedBytes = refresh.ok ? refresh.value.usedBytes : -1;
  const hasPackResult = await client.hasPack('base');
  const hasPackPresent = hasPresenceMatches(hasPackResult, baseV1);
  const snapshotBefore = snapshotTreeSync(storageRoot);
  const progress: ProgressSample[] = [];
  const logStart = server.requests.length;
  const result = await client.fetchPack('base', {
    onProgress: (sample) =>
      progress.push({ loaded: sample.loaded, total: sample.total ?? -1 }),
  });
  const log = server.requests.slice(logStart);
  const manifestEntries = manifestRequestsFor(log, 'base');
  const fileEntries = fileRequestsFor(log, 'base');
  const success = fetchSuccess(result);
  const snapshotAfter = snapshotTreeSync(storageRoot);
  const residue = findStorageResidue(storageRoot);
  const inspection = inspectInstalledPack(storageRoot, baseV1);

  checks.add(
    'persistence.restart-already-present',
    refresh.ok &&
      refreshUsedBytes === baseV1.payloadBytes &&
      hasPackPresent &&
      result.ok &&
      success.source === 'already-present' &&
      manifestEntries.length === 1 &&
      manifestEntries[0]?.status === 200 &&
      fileEntries.length === 0 &&
      progress.length === 0 &&
      snapshotsEqual(snapshotBefore, snapshotAfter) &&
      inspection.clean &&
      residue.incomingDirs.length === 0 &&
      residue.backupEntries.length === 0,
    {
      refreshUsedBytes: baseV1.payloadBytes,
      hasPack: true,
      source: 'already-present',
      manifestRequests: 1,
      fileRequests: 0,
      progressEvents: 0,
      diskUnchanged: true,
      residue: 0,
    },
    {
      refreshUsedBytes,
      hasPack: hasPackPresent,
      source: success.source,
      manifestRequests: manifestEntries.length,
      fileRequests: fileEntries.length,
      progressEvents: progress.length,
      diskUnchanged: snapshotsEqual(snapshotBefore, snapshotAfter),
      incomingResidue: residue.incomingDirs.length,
      backupResidue: residue.backupEntries.length,
      clean: inspection.clean,
    },
  );

  return {
    refreshUsedBytes,
    hasPackPresent,
    fetchSource: success.source,
  };
}

interface FinalResidueData {
  readonly storageRootsChecked: number;
  readonly incomingResidue: number;
  readonly backupResidue: number;
  readonly installedPackDirs: number;
}

function runFinalResidueChecks(ctx: FixtureContext): FinalResidueData {
  const uniqueRoots = [...new Set(ctx.storageRoots)];
  let incomingResidue = 0;
  let backupResidue = 0;
  let installedPackDirs = 0;
  const perRoot: Array<{
    root: string;
    incoming: number;
    backup: number;
    installed: string[];
  }> = [];
  for (const root of uniqueRoots) {
    const residue = findStorageResidue(root);
    const installed = listInstalledPackDirs(root);
    incomingResidue += residue.incomingDirs.length;
    backupResidue += residue.backupEntries.length;
    installedPackDirs += installed.length;
    perRoot.push({
      root,
      incoming: residue.incomingDirs.length,
      backup: residue.backupEntries.length,
      installed,
    });
  }
  const pass =
    incomingResidue === 0 &&
    backupResidue === 0 &&
    installedPackDirs > 0 &&
    uniqueRoots.length > 0;
  ctx.checks.add(
    'persistence.final-residue-free',
    pass,
    {
      incomingResidue: 0,
      backupResidue: 0,
      installedPackDirs: '> 0',
    },
    {
      storageRootsChecked: uniqueRoots.length,
      incomingResidue,
      backupResidue,
      installedPackDirs,
    },
    'All storage roots scanned for .incoming dirs and .vento-backup-* entries',
  );
  ctx.notes.push(`storage roots checked for residue: ${uniqueRoots.length}`);
  return {
    storageRootsChecked: uniqueRoots.length,
    incomingResidue,
    backupResidue,
    installedPackDirs,
  };
}

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

async function runSpike(state: SpikeRunState, collector: CheckCollector): Promise<void> {
  const runDir = createRunDir();
  state.runDir = runDir;
  state.notes.push(`temp run dir: ${runDir}`);

  const compiledV1 = await compileFixture({ runDir, version: 'v1' });
  const compiledV2 = await compileFixture({ runDir, version: 'v2' });
  const cdnLiveDir = join(runDir, 'cdn-live');
  copyCdnRoot(compiledV1.outDir, cdnLiveDir);

  state.compilerSummary = {
    packs: compiledV1.result.packs.length,
    assets: Object.keys(compiledV1.result.assets).length,
    files: compiledV1.result.fileCount,
    packIds: compiledV1.result.packs.map((pack) => pack.packId),
    totalBytes: compiledV1.result.packs.reduce((sum, pack) => sum + pack.totalBytes, 0),
  };

  const baseV1 = loadPackFromCompiledDir(compiledV1.outDir, 'base');
  const baseV2 = loadPackFromCompiledDir(compiledV2.outDir, 'base');
  const chapterV1 = loadPackFromCompiledDir(compiledV1.outDir, 'chapter-1');
  const chapterV2 = loadPackFromCompiledDir(compiledV2.outDir, 'chapter-1');

  const server = await startLocalCdnServer(cdnLiveDir);
  state.server = server;
  state.notes.push(
    `local CDN server: ${server.url} (127.0.0.1:${server.port}); base v1 payload=${baseV1.payloadBytes}, chapter-1 v1 payload=${chapterV1.payloadBytes}, base v2 payload=${baseV2.payloadBytes}, chapter-1 v2 payload=${chapterV2.payloadBytes}`,
  );

  const ctx: FixtureContext = {
    runDir,
    cdnLiveDir,
    cdnV1Dir: compiledV1.outDir,
    cdnV2Dir: compiledV2.outDir,
    server,
    checks: collector,
    notes: state.notes,
    storageRoots: state.storageRoots,
    baseV1,
    baseV2,
    chapterV1,
    chapterV2,
  };

  const httpProtocol = await runHttpProtocolScenario(ctx);
  const firstFetch = await runFirstFetchScenario(ctx);
  const resume = await runResumeScenario(ctx);
  const persistenceRestart = await runPersistenceRestartScenario(ctx);
  const checksumRollback = await runChecksumRollbackScenario(ctx);
  const versionMismatch = await runVersionMismatchScenario(ctx);
  const storageBudget = await runStorageBudgetScenario(ctx);
  const atomicRollback = await runAtomicRollbackScenario(ctx);
  const finalResidue = runFinalResidueChecks(ctx);

  const persistence: FilesystemPersistenceSummary = {
    packId: 'base',
    refreshUsedBytes: persistenceRestart.refreshUsedBytes,
    hasPackPresent: persistenceRestart.hasPackPresent,
    fetchSource: persistenceRestart.fetchSource,
    storageRootsChecked: finalResidue.storageRootsChecked,
    incomingResidue: finalResidue.incomingResidue,
    backupResidue: finalResidue.backupResidue,
    installedPackDirs: finalResidue.installedPackDirs,
  };

  state.summary = {
    firstFetch,
    resume,
    checksumRollback,
    versionMismatch,
    storageBudget,
    atomicRollback,
    persistence,
    httpProtocol,
  };
  state.notes.push(`total HTTP requests handled by local CDN: ${server.totalRequests}`);
  state.notes.push(`compiler packs: ${compiledV1.result.packs.map((pack) => `${pack.packId}(${pack.files} files, ${pack.totalBytes}B)`).join(', ')}`);
}

function buildServerSummary(server: LocalCdnServer | null): RemoteAssetsHttpServerSummary | undefined {
  if (server === null) return undefined;
  const statusCounts: Record<string, number> = {};
  for (const entry of server.requests) {
    const key = String(entry.status);
    statusCounts[key] = (statusCounts[key] ?? 0) + 1;
  }
  return {
    url: server.url,
    hostname: server.hostname,
    port: server.port,
    requests: server.totalRequests,
    totalBytesSent: server.totalBytesSent,
    statusCounts,
  };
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

function writeReportFile(outPath: string, report: RemoteAssetsHttpReport): string {
  const absolute = resolve(process.cwd(), outPath);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  return absolute;
}

function printSummary(
  report: RemoteAssetsHttpReport,
  extra: { readonly failure: string | null; readonly outPath: string | null },
  write: (line: string) => void,
): void {
  write('== VentoGame remote-assets local HTTP + real filesystem spike ==');
  if (report.runtime !== undefined) {
    write(`runtime: bun ${report.runtime.bun}, ${report.runtime.platform}/${report.runtime.arch}`);
  }
  if (report.server !== undefined) {
    write(
      `local CDN: ${report.server.url} (requests=${report.server.requests}, bytesSent=${report.server.totalBytesSent}, statuses=${formatValue(report.server.statusCounts)})`,
    );
  }
  if (report.compiler !== undefined) {
    write(
      `compiler: packs=${report.compiler.packs} assets=${report.compiler.assets} files=${report.compiler.files} bytes=${report.compiler.totalBytes} (${report.compiler.packIds.join(', ')})`,
    );
  }
  const passed = report.checks.filter((check) => check.pass).length;
  write(`checks: ${passed}/${report.checks.length} pass`);
  for (const check of report.checks) {
    write(`  ${check.pass ? 'PASS' : 'FAIL'} ${check.id}${check.detail !== undefined ? ` — ${check.detail}` : ''}`);
    if (!check.pass) {
      write(`    expected: ${formatValue(check.expected)}`);
      write(`    actual:   ${formatValue(check.actual)}`);
    }
  }
  const summary = report.summary;
  if (summary !== undefined) {
    write(
      `first fetch: payload=${summary.firstFetch.payloadBytes}B fileRequests=${summary.firstFetch.fileRequests} range=${summary.firstFetch.rangeRequests} 206s=${summary.firstFetch.status206Count} used=${summary.firstFetch.usedBytes}B second=${summary.firstFetch.secondFetchSource}/${summary.firstFetch.secondFetchFileRequests} fileRequests`,
    );
    write(
      `resume: failedRange=${summary.resume.failedRequestRange} status=${summary.resume.failedStatusCode} partial=${summary.resume.partialBytesOnDisk}B resumeStart=${summary.resume.resumeStartOffset} range=${summary.resume.resumeRangeHeader} chunks=${summary.resume.completedChunks} requests=${summary.resume.firstFetchRequests}->${summary.resume.secondFetchRequests} final=${summary.resume.finalLoaded}/${summary.resume.totalBytes}`,
    );
    write(
      `checksum rollback: code=${summary.checksumRollback.failureCode} path=${summary.checksumRollback.failedPath} oldPreserved=${String(summary.checksumRollback.oldPackPreserved)} used=${summary.checksumRollback.usedBytesAfterFailure}->${summary.checksumRollback.usedBytesAfterRetry} retry=${summary.checksumRollback.retrySource} oldFileRemoved=${String(summary.checksumRollback.oldFileRemovedAfterReplace)}`,
    );
    write(
      `version mismatch: code=${summary.versionMismatch.failureCode} manifestRequests=${summary.versionMismatch.manifestRequests} fileRequests=${summary.versionMismatch.fileRequests} localPreserved=${String(summary.versionMismatch.localPackPreserved)} noLocalCode=${summary.versionMismatch.plainFailureCodeWithNoLocal}`,
    );
    write(
      `storage budget: code=${summary.storageBudget.failureCode} rejectFileRequests=${summary.storageBudget.fileRequestsOnReject} oldPreserved=${String(summary.storageBudget.oldPackPreserved)} used=${summary.storageBudget.usedBytesBeforeEvict}->${summary.storageBudget.usedBytesAfterEvict} refresh=${summary.storageBudget.refreshUsedBytes} afterEvict=${String(summary.storageBudget.fetchAfterEvictSucceeded)} higherBudgetUsed=${summary.storageBudget.usedAfterHigherBudgetFetch}`,
    );
    write(
      `atomic rollback: code=${summary.atomicRollback.failureCode}/${summary.atomicRollback.storageCode} injected=${summary.atomicRollback.renameFailureInjected} restores=${summary.atomicRollback.backupRestores} oldPreserved=${String(summary.atomicRollback.oldPackPreserved)} retry=${summary.atomicRollback.retrySource} residue=${summary.atomicRollback.incomingResidueAfterRetry}/${summary.atomicRollback.backupResidueAfterRetry}`,
    );
    write(
      `persistence: refreshUsed=${summary.persistence.refreshUsedBytes} hasPack=${String(summary.persistence.hasPackPresent)} source=${summary.persistence.fetchSource} roots=${summary.persistence.storageRootsChecked} installedDirs=${summary.persistence.installedPackDirs} residue=${summary.persistence.incomingResidue}/${summary.persistence.backupResidue}`,
    );
    write(
      `http protocol: range=${summary.httpProtocol.range206Status} ${summary.httpProtocol.rangeContentRange} (${summary.httpProtocol.rangeBodyLength}B) unsat=${summary.httpProtocol.unsatisfiableStatus} invalid=${summary.httpProtocol.invalidRangeStatus} full=${summary.httpProtocol.fullStatus}/${summary.httpProtocol.fullContentLength} head=${summary.httpProtocol.headStatus}/${summary.httpProtocol.headContentLength} missing=${summary.httpProtocol.missingStatus} ignoreRange=${summary.httpProtocol.ignoreRangeStatus}/${summary.httpProtocol.ignoreRangeFetchSource}`,
    );
  }
  if (report.error !== undefined) write(`error: ${report.error}`);
  if (extra.failure !== null && report.error === undefined) write(`failure: ${extra.failure}`);
  if (report.diagnostics !== undefined && report.diagnostics.notes.length > 0) {
    write('diagnostics:');
    for (const note of report.diagnostics.notes) write(`  ${note}`);
  }
  if (report.tempDir !== undefined) write(`temp dir kept: ${report.tempDir}`);
  if (extra.outPath !== null) write(`report written to: ${extra.outPath}`);
  write(`duration: ${report.durationMs ?? 0} ms`);
  write(
    'evidence level: local Bun.serve HTTP on 127.0.0.1 + real temp filesystem on this host ' +
      '(level 2, local-only) — NOT a remote CDN, NOT WeChat / Douyin MiniGame, NOT a real device.',
  );
  write(`result: ${report.ok ? 'PASS' : 'FAIL'}`);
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
        spike: REMOTE_ASSETS_HTTP_SPIKE_NAME,
        evidenceLevel: REMOTE_ASSETS_HTTP_EVIDENCE_LEVEL,
        ok: false,
        exitCode: 1,
        error: message,
        runtime: { bun: Bun.version, platform: process.platform, arch: process.arch },
        checks: [],
        durationMs: 0,
      } satisfies RemoteAssetsHttpReport);
    }
    return 1;
  }
  if (options.help) {
    printHelp();
    return 0;
  }

  const state = new SpikeRunState();
  state.keepTemp = options.keepTemp;
  const collector = new CheckCollector();
  const uninstallSignals = installSignalHandlers(state);
  let failure: string | null = null;

  try {
    await withTimeout(runSpike(state, collector), RUN_TIMEOUT_MS, 'remote-assets-http spike');
  } catch (error) {
    failure = errorMessage(error);
  } finally {
    await state.cleanup();
    uninstallSignals();
  }

  if (state.interrupted) {
    return state.signalExitCode;
  }

  const failedCheckIds = collector.checks.filter((check) => !check.pass).map((check) => check.id);
  let error: string | null = null;
  if (failure !== null) {
    error = failure;
  } else if (failedCheckIds.length > 0) {
    error = `failed checks: ${failedCheckIds.join(', ')}`;
  } else if (state.summary === null) {
    error = 'spike did not produce a summary';
  }
  const ok = error === null && state.summary !== null;
  const diagnostics: RemoteAssetsHttpDiagnostics = {
    notes: state.notes,
    ...(state.server !== null
      ? { requestLogTail: state.server.requests.slice(-REQUEST_LOG_TAIL_SIZE) }
      : {}),
  };
  let report: RemoteAssetsHttpReport = {
    spike: REMOTE_ASSETS_HTTP_SPIKE_NAME,
    evidenceLevel: REMOTE_ASSETS_HTTP_EVIDENCE_LEVEL,
    ok,
    exitCode: ok ? 0 : 1,
    ...(error === null ? {} : { error }),
    runtime: { bun: Bun.version, platform: process.platform, arch: process.arch },
    ...(buildServerSummary(state.server) !== undefined
      ? { server: buildServerSummary(state.server) }
      : {}),
    ...(state.compilerSummary !== null ? { compiler: state.compilerSummary } : {}),
    checks: collector.checks,
    ...(state.summary !== null ? { summary: state.summary } : {}),
    diagnostics,
    durationMs: Date.now() - startedAt,
    ...(options.keepTemp && state.runDir !== null ? { tempDir: state.runDir } : {}),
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

  const write = options.json
    ? (line: string) => console.error(line)
    : (line: string) => console.log(line);
  printSummary(report, { failure, outPath }, write);
  if (options.json) {
    emitJsonReport(report);
  } else if (!report.ok) {
    console.error(`FAIL: ${report.error ?? 'unknown failure'}`);
  }
  return report.exitCode;
}

if (import.meta.main) {
  process.exit(await main());
}
