/**
 * Static contract tests for the remote-assets local HTTP + real filesystem spike.
 *
 * These tests NEVER start Bun.serve, never touch the filesystem (read-only source
 * inspection), and never depend on network/ports. They inspect source files and
 * README claims, exercise pure helpers (`parseDriverOptions`, `parseRangeHeader`,
 * `validateRemoteAssetsHttpReport`) and validate positive/negative report fixtures.
 * Real HTTP + filesystem execution is performed by `run.ts` and documented in
 * `tools/spikes/remote-assets-http/README.md`.
 */

import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseRangeHeader } from '../tools/spikes/remote-assets-http/cdn-server';
import {
  validateRemoteAssetsHttpReport,
  type ValidationResult,
} from '../tools/spikes/remote-assets-http/check-json';
import { parseDriverOptions } from '../tools/spikes/remote-assets-http/run';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(TEST_DIR, '..');
const SPIKE_DIR = join(REPO_ROOT, 'tools', 'spikes', 'remote-assets-http');

const SOURCE_FILES = [
  'run.ts',
  'check-json.ts',
  'cdn-server.ts',
  'file-storage.ts',
  'fixture.ts',
  'types.ts',
] as const;
const ALL_FILES = [...SOURCE_FILES, 'README.md'] as const;

function readSpikeFile(name: string): string {
  return readFileSync(join(SPIKE_DIR, name), 'utf8');
}

function readSource(name: (typeof SOURCE_FILES)[number]): string {
  return readSpikeFile(name);
}

function readAllSources(): string {
  return SOURCE_FILES.map((name) => readSource(name)).join('\n');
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

function expectValid(result: ValidationResult): void {
  expect(result.errors).toEqual([]);
  expect(result.valid).toBe(true);
}

function expectInvalid(report: unknown, pattern: RegExp, exitCode?: number): void {
  const result = validateRemoteAssetsHttpReport(report, exitCode);
  expect(result.valid).toBe(false);
  expect(result.errors.length).toBeGreaterThan(0);
  expect(result.errors.join('\n')).toMatch(pattern);
}

function cloneRecord(value: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
}

interface SummaryFixture {
  firstFetch: Record<string, unknown>;
  resume: Record<string, unknown>;
  checksumRollback: Record<string, unknown>;
  versionMismatch: Record<string, unknown>;
  storageBudget: Record<string, unknown>;
  atomicRollback: Record<string, unknown>;
  persistence: Record<string, unknown>;
  httpProtocol: Record<string, unknown>;
}

function summaryOf(report: Record<string, unknown>): SummaryFixture {
  return report.summary as SummaryFixture;
}

function checksOf(report: Record<string, unknown>): Array<Record<string, unknown>> {
  return report.checks as Array<Record<string, unknown>>;
}

function serverOf(report: Record<string, unknown>): Record<string, unknown> {
  return report.server as Record<string, unknown>;
}

function compilerOf(report: Record<string, unknown>): Record<string, unknown> {
  return report.compiler as Record<string, unknown>;
}

function validReportFixture(): Record<string, unknown> {
  return {
    spike: 'remote-assets-http',
    evidenceLevel: 'local-http-and-filesystem',
    ok: true,
    exitCode: 0,
    runtime: { bun: '1.4.5', platform: 'darwin', arch: 'arm64' },
    server: {
      url: 'http://127.0.0.1:60229',
      hostname: '127.0.0.1',
      port: 60229,
      requests: 201,
      totalBytesSent: 22268,
      statusCounts: { '200': 23, '206': 172, '404': 3, '416': 2, '500': 1 },
    },
    compiler: {
      packs: 2,
      assets: 7,
      files: 7,
      packIds: ['base', 'chapter-1'],
      totalBytes: 766,
    },
    checks: [
      {
        id: 'http.range-206-content-range',
        pass: true,
        expected: { status: 206 },
        actual: { status: 206 },
      },
      {
        id: 'resume.range-from-offset',
        pass: true,
        expected: { start: 32 },
        actual: { start: 32 },
      },
    ],
    summary: {
      firstFetch: {
        packId: 'base',
        payloadBytes: 430,
        fileRequests: 16,
        rangeRequests: 16,
        manifestRequests: 1,
        status206Count: 16,
        progressEvents: 17,
        finalLoaded: 430,
        total: 430,
        usedBytes: 430,
        secondFetchSource: 'already-present',
        secondFetchFileRequests: 0,
        diskFiles: 6,
      },
      resume: {
        packId: 'chapter-1',
        filePath: 'maps/level-1.bin',
        failedRequestRange: 'bytes=32-63',
        failedStatusCode: 500,
        failureCode: 'NETWORK_FAILED',
        partialBytesOnDisk: 32,
        resumeStartOffset: 32,
        resumeRangeHeader: 'bytes=32-63',
        firstFetchRequests: 6,
        secondFetchRequests: 9,
        completedChunks: 8,
        finalLoaded: 336,
        totalBytes: 336,
        incomingResidue: 0,
        backupResidue: 0,
      },
      checksumRollback: {
        packId: 'base',
        failureCode: 'PACK_CHECKSUM_MISMATCH',
        failedPath: 'config/game.json',
        expectedChecksum: 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        actualChecksum: 'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        oldPackPreserved: true,
        incomingResidueAfterFailure: 0,
        backupResidueAfterFailure: 0,
        usedBytesAfterFailure: 430,
        retrySource: 'downloaded',
        oldFileRemovedAfterReplace: true,
        usedBytesAfterRetry: 517,
      },
      versionMismatch: {
        packId: 'chapter-1',
        failureCode: 'PACK_VERSION_MISMATCH',
        fileRequests: 0,
        manifestRequests: 1,
        localPackPreserved: true,
        plainFailureCodeWithNoLocal: 'PACK_VERSION_MISMATCH',
        noLocalPackDirCreated: true,
      },
      storageBudget: {
        packId: 'chapter-1',
        failureCode: 'PACK_STORAGE_BUDGET_EXCEEDED',
        fileRequestsOnReject: 0,
        oldPackPreserved: true,
        usedBytesBeforeEvict: 517,
        usedBytesAfterEvict: 0,
        evictIdempotent: true,
        fetchAfterEvictSucceeded: true,
        refreshUsedBytes: 336,
        freshBudgetFailureCode: 'PACK_STORAGE_BUDGET_EXCEEDED',
        usedAfterHigherBudgetFetch: 853,
      },
      atomicRollback: {
        packId: 'chapter-1',
        failureCode: 'INTERNAL',
        storageCode: 'INJECTED_FAILURE',
        renameFailureInjected: 1,
        backupRestores: 1,
        oldPackPreserved: true,
        incomingResidueAfterFailure: 0,
        backupResidueAfterFailure: 0,
        retrySource: 'downloaded',
        incomingResidueAfterRetry: 0,
        backupResidueAfterRetry: 0,
      },
      persistence: {
        packId: 'base',
        refreshUsedBytes: 430,
        hasPackPresent: true,
        fetchSource: 'already-present',
        storageRootsChecked: 10,
        incomingResidue: 0,
        backupResidue: 0,
        installedPackDirs: 8,
      },
      httpProtocol: {
        range206Status: 206,
        rangeContentRange: 'bytes 4-9/200',
        rangeBodyLength: 6,
        unsatisfiableStatus: 416,
        unsatisfiableContentRange: 'bytes */200',
        invalidRangeStatus: 416,
        invalidRangeContentRange: 'bytes */200',
        fullStatus: 200,
        fullContentLength: 1132,
        headStatus: 200,
        headContentLength: 200,
        missingStatus: 404,
        ignoreRangeFetchSource: 'downloaded',
        ignoreRangeStatus: 200,
        ignoreRangeBytesSent: 200,
        clientNotFoundCode: 'PACK_NOT_FOUND',
      },
    },
    diagnostics: { notes: ['local CDN server: http://127.0.0.1:60229'] },
    durationMs: 126,
  };
}

describe('remote-assets-http spike files and dependencies', () => {
  test('expected spike files exist and no package.json / node_modules are added', () => {
    for (const name of ALL_FILES) {
      expect(existsSync(join(SPIKE_DIR, name))).toBe(true);
    }
    expect(readdirSync(SPIKE_DIR).sort()).toEqual([...ALL_FILES].sort());
    expect(existsSync(join(SPIKE_DIR, 'package.json'))).toBe(false);
    expect(existsSync(join(SPIKE_DIR, 'node_modules'))).toBe(false);
  });

  test('imports stay within Node built-ins, @ventogame/remote-assets, relative helpers and tools/asset-compiler', () => {
    for (const name of SOURCE_FILES) {
      const specifiers = extractImportSpecifiers(readSource(name));
      expect(specifiers.length).toBeGreaterThan(0);
      for (const specifier of specifiers) {
        const allowed =
          specifier.startsWith('node:') ||
          specifier === '@ventogame/remote-assets' ||
          specifier.startsWith('./') ||
          specifier === '../../asset-compiler/lib';
        expect({ file: name, specifier, allowed }).toEqual({ file: name, specifier, allowed: true });
      }
    }
  });

  test('sources contain no third-party/network endpoints, no mock transport/storage and no sensitive absolute paths', () => {
    const sources = readAllSources();
    expect(sources).not.toMatch(/https:\/\//);
    for (const match of sources.matchAll(/https?:\/\/[^\s'"`)]+/g)) {
      expect(match[0].startsWith('http://127.0.0.1:')).toBe(true);
    }
    expect(sources).not.toMatch(/\bFakePackTransport\b/);
    expect(sources).not.toMatch(/\bMemoryPackStorage\b/);
    expect(sources).not.toMatch(/\bfetchImpl\b/);
    expect(sources).not.toMatch(/from\s+['"]@ventogame\/(?:platform-services|graphics|engine|core|assets)['"]/);
    expect(sources).not.toMatch(/\/Users\//);
    expect(sources).not.toMatch(/BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY/);
    const readme = readSpikeFile('README.md');
    expect(readme).not.toMatch(/\/Users\//);
    expect(readme).not.toMatch(/\/private\/var\//);
    expect(readme).not.toMatch(/\/var\/folders\//);
    for (const match of readme.matchAll(/https?:\/\/[^\s'"`)]+/g)) {
      expect(match[0].startsWith('http://127.0.0.1:')).toBe(true);
    }
  });
});

describe('remote-assets-http real HTTP + filesystem implementation markers', () => {
  const all = readAllSources();
  const run = readSource('run.ts');
  const cdn = readSource('cdn-server.ts');
  const storage = readSource('file-storage.ts');
  const fixture = readSource('fixture.ts');

  test('driver uses the real production stack (no fake transport/storage)', () => {
    const required = [
      'new RemoteAssetClient',
      'new HttpPackTransport()',
      'new FilePackStorage',
      'compileAssets',
      'startLocalCdnServer',
      'rangeChunkBytes',
      'onProgress',
      'hasPack(',
      'evictPack(',
      'refreshBudget(',
      'PACK_CHECKSUM_MISMATCH',
      'PACK_VERSION_MISMATCH',
      'PACK_STORAGE_BUDGET_EXCEEDED',
      'NETWORK_FAILED',
      'INTERNAL',
      'already-present',
      'downloaded',
      'renamePrefix',
      'injectRenameFailure',
      'after-backup',
      'INJECTED_FAILURE',
    ];
    for (const token of required) {
      expect({ token, present: all.includes(token) }).toEqual({ token, present: true });
    }
  });

  test('local CDN server implements Range/206/Content-Range/416/fault injection/logging on 127.0.0.1 random port', () => {
    const required = [
      'Bun.serve',
      "hostname: '127.0.0.1'",
      'port: 0',
      "'content-range'",
      "'content-length'",
      "'accept-ranges'",
      'bytes */',
      '206',
      '416',
      'injectFault',
      'ignore-range',
      'CdnRequestLogEntry',
      'rangeHeader',
      'bytesSent',
      'parseRangeHeader',
      'server.stop(true)',
    ];
    for (const token of required) {
      expect(cdn).toContain(token);
    }
    expect(all).toContain('Content-Range');
    expect(all).toContain('Range:');
  });

  test('FilePackStorage implements the full PackStorage contract with real fs and backup/restore atomic rename', () => {
    const required = [
      'implements PackStorage',
      'supportsAppend = true',
      'supportsAtomicReplace = true',
      'async read(',
      'async write(',
      'async append(',
      'async stat(',
      'async remove(',
      'async removePrefix(',
      'async renamePrefix(',
      'async list(',
      'assertNoSymlinkComponents',
      'PackStorageError',
      'INVALID_PATH',
      'SOURCE_NOT_FOUND',
      'backupDir',
      'rename(toDir, backupDir)',
      'rename(backupDir, toDir)',
      'rm(backupDir',
      'backupRestores',
      'injectedRenameFailures',
      'appends',
    ];
    for (const token of required) {
      if (token === 'appends') {
        expect(storage).toContain('appendFile');
      } else {
        expect(storage).toContain(token);
      }
    }
  });

  test('fixture uses real compileAssets and disk inspection helpers without shaderSrcDir', () => {
    for (const token of [
      'compileFixture',
      'compileAssets',
      'sourcePath',
      'rootDir',
      'outDir',
      'publishPackToCdn',
      'corruptFileSameSize',
      'writePackManifestVersions',
      'inspectInstalledPack',
      'findStorageResidue',
      'snapshotTreeSync',
      'walkFilesSync',
      '.vento-backup-',
      '.incoming',
    ]) {
      expect(fixture).toContain(token);
    }
    expect(fixture).not.toContain('shaderSrcDir');
  });

  test('driver implements CLI flags, timeout, cleanup, signals and JSON report contract', () => {
    const required = [
      "'--json'",
      "'--out'",
      "'--keep-temp'",
      "'--help'",
      "'-h'",
      "RUN_DIR_PREFIX = 'vento-remote-assets-http-'",
      'RUN_TIMEOUT_MS',
      'withTimeout',
      'mkdtempSync',
      'cleanupRunDir',
      'rmSync',
      'dirname(absolute) !== root',
      'name.startsWith(RUN_DIR_PREFIX)',
      "process.on('SIGINT'",
      "process.on('SIGTERM'",
      '130',
      '143',
      'state.cleanup()',
      'server.stop',
      'writeReportFile',
      'emitJsonReport',
      'process.exit(await main())',
      'evidenceLevel',
      'REMOTE_ASSETS_HTTP_EVIDENCE_LEVEL',
      'requestLogTail',
      'durationMs',
      'tempDir',
    ];
    for (const token of required) {
      expect(run).toContain(token);
    }
    expect(all).toContain('SIGINT');
    expect(all).toContain('SIGTERM');
    expect(all).toContain('local-http-and-filesystem');
  });
});

describe('parseDriverOptions', () => {
  test('defaults and all supported flags', () => {
    expect(parseDriverOptions([])).toEqual({ json: false, out: null, keepTemp: false, help: false });
    expect(parseDriverOptions(['--json'])).toEqual({
      json: true,
      out: null,
      keepTemp: false,
      help: false,
    });
    expect(parseDriverOptions(['--json', '--out', '/tmp/r.json', '--keep-temp'])).toEqual({
      json: true,
      out: '/tmp/r.json',
      keepTemp: true,
      help: false,
    });
    expect(parseDriverOptions(['--out=/tmp/r.json', '--help'])).toEqual({
      json: false,
      out: '/tmp/r.json',
      keepTemp: false,
      help: true,
    });
    expect(parseDriverOptions(['-h'])).toEqual({
      json: false,
      out: null,
      keepTemp: false,
      help: true,
    });
  });

  test('rejects unknown flags and missing --out value', () => {
    expect(() => parseDriverOptions(['--nope'])).toThrow(/Unknown argument/);
    expect(() => parseDriverOptions(['--out'])).toThrow(/--out requires/);
    expect(() => parseDriverOptions(['--out', '--json'])).toThrow(/--out requires/);
    expect(() => parseDriverOptions(['--out='])).toThrow(/--out requires/);
  });
});

describe('parseRangeHeader (pure, no server)', () => {
  test('parses single byte ranges and open-ended ranges', () => {
    expect(parseRangeHeader(null, 200)).toEqual({ kind: 'none' });
    expect(parseRangeHeader('bytes=0-3', 200)).toEqual({ kind: 'valid', start: 0, end: 3 });
    expect(parseRangeHeader('bytes=4-', 200)).toEqual({ kind: 'valid', start: 4, end: 199 });
    expect(parseRangeHeader('bytes=8-999', 10)).toEqual({ kind: 'valid', start: 8, end: 9 });
    expect(parseRangeHeader('bytes=-4', 10)).toEqual({ kind: 'valid', start: 6, end: 9 });
    expect(parseRangeHeader('bytes=-999', 10)).toEqual({ kind: 'valid', start: 0, end: 9 });
  });

  test('rejects malformed, multi-range and unsatisfiable ranges', () => {
    expect(parseRangeHeader('', 200)).toEqual({ kind: 'invalid' });
    expect(parseRangeHeader('items=0-3', 200)).toEqual({ kind: 'invalid' });
    expect(parseRangeHeader('bytes=abc', 200)).toEqual({ kind: 'invalid' });
    expect(parseRangeHeader('bytes=5-4', 200)).toEqual({ kind: 'invalid' });
    expect(parseRangeHeader('bytes=-0', 200)).toEqual({ kind: 'invalid' });
    expect(parseRangeHeader('bytes=0-1,3-4', 200)).toEqual({ kind: 'invalid' });
    expect(parseRangeHeader('bytes=200-', 200)).toEqual({ kind: 'unsatisfiable' });
    expect(parseRangeHeader('bytes=0-0', 0)).toEqual({ kind: 'unsatisfiable' });
  });
});

describe('README evidence level, actual results and risks', () => {
  const readme = readSpikeFile('README.md');

  test('declares local-only evidence level, actual 2026-12-16 results and non-device limits', () => {
    const required = [
      '2026-12-16',
      '49 / 49',
      '退出码 0',
      'Bun 1.4.5',
      'local-http-and-filesystem',
      '等级 2',
      '仅限本机',
      '本地回环 HTTP',
      '不是远程 CDN',
      '不是微信小游戏',
      '真机',
      '未覆盖',
      '风险提示',
      '零第三方依赖',
    ];
    for (const token of required) {
      expect({ token, present: readme.includes(token) }).toEqual({ token, present: true });
    }
  });

  test('documents real HTTP/FS mechanics, scenarios, commands and platform adapter risks', () => {
    const required = [
      'HttpPackTransport',
      'FilePackStorage',
      'RemoteAssetClient',
      'compileAssets',
      'Range',
      '206',
      '416',
      'Content-Range',
      '断点续传',
      'PACK_CHECKSUM_MISMATCH',
      'PACK_VERSION_MISMATCH',
      'PACK_STORAGE_BUDGET_EXCEEDED',
      'renamePrefix',
      'Storage Budget',
      'refreshBudget',
      '--json',
      '--out',
      '--keep-temp',
      '--help',
      'check-json.ts',
      'validateRemoteAssetsHttpReport',
      '小游戏',
      'headers',
      'rename',
      '支持原子性',
    ];
    for (const token of required) {
      expect({ token, present: readme.includes(token) }).toEqual({ token, present: true });
    }
    // Actual measured numbers from the 2026-12-16 run are recorded.
    for (const value of ['430', '336', '517', '353', '201', '131', 'bytes=32-63', '61010']) {
      expect(readme).toContain(value);
    }
  });
});

describe('validateRemoteAssetsHttpReport', () => {
  test('accepts a consistent success report and a minimal valid failure report', () => {
    const report = validReportFixture();
    expectValid(validateRemoteAssetsHttpReport(report));
    expectValid(validateRemoteAssetsHttpReport(report, 0));
    expectValid(
      validateRemoteAssetsHttpReport(
        {
          spike: 'remote-assets-http',
          evidenceLevel: 'local-http-and-filesystem',
          ok: false,
          exitCode: 1,
          error: 'boom',
          runtime: { bun: '1.4.5', platform: 'darwin', arch: 'arm64' },
          checks: [],
          durationMs: 0,
        },
        1,
      ),
    );
  });

  test('rejects top-level identity / exit-code / error / checks violations', () => {
    let report = cloneRecord(validReportFixture());
    report.spike = 'other';
    expectInvalid(report, /spike must be "remote-assets-http"/);

    report = cloneRecord(validReportFixture());
    report.evidenceLevel = 'remote-cdn';
    expectInvalid(report, /evidenceLevel must be "local-http-and-filesystem"/);

    report = cloneRecord(validReportFixture());
    expectInvalid(report, /does not match process exit/, 1);

    report = cloneRecord(validReportFixture());
    report.exitCode = 2;
    expectInvalid(report, /exitCode must be 0 or 1/);

    report = cloneRecord(validReportFixture());
    report.ok = false;
    expectInvalid(report, /ok must agree with report.exitCode === 0/);

    report = cloneRecord(validReportFixture());
    report.ok = false;
    report.exitCode = 1;
    expectInvalid(report, /must include a non-empty string error/);

    report = cloneRecord(validReportFixture());
    report.ok = false;
    report.exitCode = 1;
    report.error = 42;
    expectInvalid(report, /report.error must be a string/);

    report = cloneRecord(validReportFixture());
    report.checks = [];
    expectInvalid(report, /checks must not be empty/);

    report = cloneRecord(validReportFixture());
    checksOf(report).push({ ...checksOf(report)[0] });
    expectInvalid(report, /duplicates/);

    report = cloneRecord(validReportFixture());
    checksOf(report)[0]!.pass = false;
    expectInvalid(report, /checks failed/);

    report = cloneRecord(validReportFixture());
    checksOf(report)[0]!.expected = undefined;
    delete checksOf(report)[0]!.expected;
    expectInvalid(report, /expected is required/);

    report = cloneRecord(validReportFixture());
    delete report.runtime;
    expectInvalid(report, /runtime is required/);

    report = cloneRecord(validReportFixture());
    delete report.summary;
    expectInvalid(report, /summary is required/);

    report = cloneRecord(validReportFixture());
    delete report.durationMs;
    expectInvalid(report, /durationMs is required/);
  });

  test('rejects report.server / compiler violations, including non-loopback hosts', () => {
    let report = cloneRecord(validReportFixture());
    serverOf(report).hostname = 'example.com';
    expectInvalid(report, /hostname must be "127\.0\.0\.1"/);

    report = cloneRecord(validReportFixture());
    serverOf(report).url = 'http://localhost:60229';
    expectInvalid(report, /url must be "http:\/\/127\.0\.0\.1:60229"/);

    report = cloneRecord(validReportFixture());
    serverOf(report).port = 0;
    expectInvalid(report, /server\.port has invalid value/);

    report = cloneRecord(validReportFixture());
    compilerOf(report).packs = 0;
    expectInvalid(report, /compiler\.packs has invalid value/);

    report = cloneRecord(validReportFixture());
    compilerOf(report).packIds = [];
    expectInvalid(report, /compiler\.packIds has invalid value/);
  });

  test('rejects summary consistency violations for each scenario', () => {
    let report = cloneRecord(validReportFixture());
    summaryOf(report).firstFetch.finalLoaded = 999;
    expectInvalid(report, /firstFetch\.finalLoaded must equal total/);

    report = cloneRecord(validReportFixture());
    summaryOf(report).firstFetch.rangeRequests = 3;
    expectInvalid(report, /firstFetch\.rangeRequests must equal fileRequests/);

    report = cloneRecord(validReportFixture());
    summaryOf(report).firstFetch.secondFetchSource = 'downloaded';
    expectInvalid(report, /firstFetch\.secondFetchSource must be "already-present"/);

    report = cloneRecord(validReportFixture());
    summaryOf(report).resume.resumeStartOffset = 0;
    expectInvalid(report, /resume\.resumeStartOffset must equal partialBytesOnDisk/);

    report = cloneRecord(validReportFixture());
    summaryOf(report).resume.failureCode = 'INTERNAL';
    expectInvalid(report, /resume\.failureCode must be "NETWORK_FAILED"/);

    report = cloneRecord(validReportFixture());
    summaryOf(report).checksumRollback.failureCode = 'INTERNAL';
    expectInvalid(report, /checksumRollback\.failureCode must be "PACK_CHECKSUM_MISMATCH"/);

    report = cloneRecord(validReportFixture());
    summaryOf(report).checksumRollback.oldPackPreserved = false;
    expectInvalid(report, /checksumRollback\.oldPackPreserved must be true/);

    report = cloneRecord(validReportFixture());
    summaryOf(report).checksumRollback.incomingResidueAfterFailure = 1;
    expectInvalid(report, /checksumRollback residue counts must be 0/);

    report = cloneRecord(validReportFixture());
    summaryOf(report).versionMismatch.fileRequests = 1;
    expectInvalid(report, /versionMismatch\.fileRequests must be 0/);

    report = cloneRecord(validReportFixture());
    summaryOf(report).versionMismatch.localPackPreserved = false;
    expectInvalid(report, /versionMismatch\.localPackPreserved must be true/);

    report = cloneRecord(validReportFixture());
    summaryOf(report).storageBudget.fileRequestsOnReject = 2;
    expectInvalid(report, /storageBudget\.fileRequestsOnReject must be 0/);

    report = cloneRecord(validReportFixture());
    summaryOf(report).storageBudget.usedBytesAfterEvict = 5;
    expectInvalid(report, /storageBudget\.usedBytesAfterEvict must be 0/);

    report = cloneRecord(validReportFixture());
    summaryOf(report).atomicRollback.backupRestores = 0;
    expectInvalid(report, /atomicRollback\.backupRestores must be >= 1/);

    report = cloneRecord(validReportFixture());
    summaryOf(report).atomicRollback.storageCode = 123;
    expectInvalid(report, /atomicRollback\.storageCode has invalid value/);

    report = cloneRecord(validReportFixture());
    summaryOf(report).atomicRollback.backupResidueAfterRetry = 1;
    expectInvalid(report, /atomicRollback residue counts must be 0/);

    report = cloneRecord(validReportFixture());
    summaryOf(report).persistence.fetchSource = 'downloaded';
    expectInvalid(report, /persistence\.fetchSource must be "already-present"/);

    report = cloneRecord(validReportFixture());
    summaryOf(report).persistence.backupResidue = 1;
    expectInvalid(report, /persistence residue counts must be 0/);
  });

  test('rejects HTTP protocol summary violations', () => {
    let report = cloneRecord(validReportFixture());
    summaryOf(report).httpProtocol.range206Status = 200;
    expectInvalid(report, /range206Status must be 206/);

    report = cloneRecord(validReportFixture());
    summaryOf(report).httpProtocol.unsatisfiableStatus = 200;
    expectInvalid(report, /statuses must be 416/);

    report = cloneRecord(validReportFixture());
    summaryOf(report).httpProtocol.invalidRangeContentRange = 'bytes 0-1/200';
    expectInvalid(report, /invalidRangeContentRange must start with "bytes \*\/"/);

    report = cloneRecord(validReportFixture());
    summaryOf(report).httpProtocol.rangeContentRange = '0-1/200';
    expectInvalid(report, /rangeContentRange must start with "bytes "/);

    report = cloneRecord(validReportFixture());
    summaryOf(report).httpProtocol.missingStatus = 200;
    expectInvalid(report, /missingStatus must be 404/);

    report = cloneRecord(validReportFixture());
    summaryOf(report).httpProtocol.clientNotFoundCode = 'NETWORK_FAILED';
    expectInvalid(report, /clientNotFoundCode must be "PACK_NOT_FOUND"/);

    report = cloneRecord(validReportFixture());
    summaryOf(report).httpProtocol.ignoreRangeStatus = 206;
    expectInvalid(report, /ignore-range result must be a successful 200 download/);
  });
});
