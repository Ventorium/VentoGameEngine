#!/usr/bin/env bun
/**
 * Validation helpers + `--json` stdout contract self-check for the remote-assets
 * local HTTP + real filesystem spike.
 *
 * `validateRemoteAssetsHttpReport` is a pure structural/consistency validator used
 * by the static contract tests (no server / no filesystem writes). Running this
 * file directly spawns run.ts with `--json`, verifies stdout is exactly one JSON
 * document, validates it against the child exit code, and runs a small negative
 * mutation check on the validator itself.
 *
 * Zero npm dependencies: Node built-ins + Bun globals only.
 */

import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { RemoteAssetsHttpReport } from './types';

export interface ValidationResult {
  readonly valid: boolean;
  readonly errors: readonly string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function describe(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isStringOrNull(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

type FieldValidator = (value: unknown) => boolean;

function validateFields(
  value: Record<string, unknown>,
  prefix: string,
  fields: Readonly<Record<string, FieldValidator>>,
  errors: string[],
): void {
  for (const [name, validator] of Object.entries(fields)) {
    if (!Object.prototype.hasOwnProperty.call(value, name)) {
      errors.push(`${prefix}.${name} is required`);
      continue;
    }
    if (!validator(value[name])) {
      errors.push(`${prefix}.${name} has invalid value (${describe(value[name])})`);
    }
  }
}

const NON_EMPTY_STRING: FieldValidator = isNonEmptyString;
const NON_NEG_INT: FieldValidator = isNonNegativeInteger;
const POS_INT: FieldValidator = isPositiveInteger;
const BOOLEAN: FieldValidator = (value) => typeof value === 'boolean';
const STRING_OR_NULL: FieldValidator = isStringOrNull;

function validateCheckList(value: unknown, ok: boolean, errors: string[]): void {
  if (!Array.isArray(value)) {
    errors.push('report.checks must be an array');
    return;
  }
  const seenIds = new Set<string>();
  value.forEach((check, index) => {
    const prefix = `report.checks[${index}]`;
    if (!isRecord(check)) {
      errors.push(`${prefix} must be an object (got ${describe(check)})`);
      return;
    }
    if (!isNonEmptyString(check.id)) {
      errors.push(`${prefix}.id must be a non-empty string`);
    } else if (seenIds.has(check.id)) {
      errors.push(`${prefix}.id duplicates "${check.id}"`);
    } else {
      seenIds.add(check.id);
    }
    if (typeof check.pass !== 'boolean') {
      errors.push(`${prefix}.pass must be boolean`);
    }
    if (!Object.prototype.hasOwnProperty.call(check, 'expected')) {
      errors.push(`${prefix}.expected is required`);
    }
    if (!Object.prototype.hasOwnProperty.call(check, 'actual')) {
      errors.push(`${prefix}.actual is required`);
    }
    if (check.detail !== undefined && typeof check.detail !== 'string') {
      errors.push(`${prefix}.detail must be a string when present`);
    }
  });
  if (ok) {
    if (value.length === 0) {
      errors.push('report.checks must not be empty when report.ok is true');
    }
    const failed = value
      .filter((check) => isRecord(check) && check.pass !== true)
      .map((check) => (isRecord(check) ? String(check.id) : '?'));
    if (failed.length > 0) {
      errors.push(`report.ok is true but checks failed: ${failed.join(', ')}`);
    }
  }
}

function validateRuntime(value: unknown, prefix: string, errors: string[]): void {
  if (!isRecord(value)) {
    errors.push(`${prefix} must be an object`);
    return;
  }
  validateFields(
    value,
    prefix,
    { bun: NON_EMPTY_STRING, platform: NON_EMPTY_STRING, arch: NON_EMPTY_STRING },
    errors,
  );
}

function validateServer(value: unknown, prefix: string, errors: string[]): void {
  if (!isRecord(value)) {
    errors.push(`${prefix} must be an object`);
    return;
  }
  validateFields(
    value,
    prefix,
    {
      url: NON_EMPTY_STRING,
      hostname: NON_EMPTY_STRING,
      port: POS_INT,
      requests: NON_NEG_INT,
      totalBytesSent: NON_NEG_INT,
      statusCounts: (field) => isRecord(field),
    },
    errors,
  );
  if (value.hostname !== '127.0.0.1') {
    errors.push(`${prefix}.hostname must be "127.0.0.1"`);
  }
  if (isNonEmptyString(value.url) && isPositiveInteger(value.port)) {
    const expectedUrl = `http://127.0.0.1:${value.port}`;
    if (value.url !== expectedUrl) {
      errors.push(`${prefix}.url must be "${expectedUrl}" (got ${JSON.stringify(value.url)})`);
    }
  }
  if (isRecord(value.statusCounts)) {
    for (const [status, count] of Object.entries(value.statusCounts)) {
      if (!/^\d+$/.test(status) || !isNonNegativeInteger(count)) {
        errors.push(`${prefix}.statusCounts[${status}] must be a non-negative integer`);
      }
    }
  }
}

function validateCompiler(value: unknown, prefix: string, errors: string[]): void {
  if (!isRecord(value)) {
    errors.push(`${prefix} must be an object`);
    return;
  }
  validateFields(
    value,
    prefix,
    {
      packs: POS_INT,
      assets: POS_INT,
      files: POS_INT,
      packIds: (field) =>
        Array.isArray(field) && field.length > 0 && field.every((entry) => isNonEmptyString(entry)),
      totalBytes: NON_NEG_INT,
    },
    errors,
  );
}

function validateScenarioObject(
  value: unknown,
  prefix: string,
  fields: Readonly<Record<string, FieldValidator>>,
  errors: string[],
): Record<string, unknown> | null {
  if (!isRecord(value)) {
    errors.push(`${prefix} must be an object`);
    return null;
  }
  validateFields(value, prefix, fields, errors);
  return value;
}

function validateFirstFetch(value: unknown, errors: string[]): Record<string, unknown> | null {
  const prefix = 'report.summary.firstFetch';
  return validateScenarioObject(
    value,
    prefix,
    {
      packId: NON_EMPTY_STRING,
      payloadBytes: NON_NEG_INT,
      fileRequests: POS_INT,
      rangeRequests: POS_INT,
      manifestRequests: POS_INT,
      status206Count: NON_NEG_INT,
      progressEvents: POS_INT,
      finalLoaded: NON_NEG_INT,
      total: NON_NEG_INT,
      usedBytes: NON_NEG_INT,
      secondFetchSource: NON_EMPTY_STRING,
      secondFetchFileRequests: NON_NEG_INT,
      diskFiles: POS_INT,
    },
    errors,
  );
}

function validateResume(value: unknown, errors: string[]): Record<string, unknown> | null {
  const prefix = 'report.summary.resume';
  return validateScenarioObject(
    value,
    prefix,
    {
      packId: NON_EMPTY_STRING,
      filePath: NON_EMPTY_STRING,
      failedRequestRange: NON_EMPTY_STRING,
      failedStatusCode: POS_INT,
      failureCode: NON_EMPTY_STRING,
      partialBytesOnDisk: POS_INT,
      resumeStartOffset: POS_INT,
      resumeRangeHeader: NON_EMPTY_STRING,
      firstFetchRequests: POS_INT,
      secondFetchRequests: POS_INT,
      completedChunks: POS_INT,
      finalLoaded: NON_NEG_INT,
      totalBytes: NON_NEG_INT,
      incomingResidue: NON_NEG_INT,
      backupResidue: NON_NEG_INT,
    },
    errors,
  );
}

function validateChecksumRollback(value: unknown, errors: string[]): Record<string, unknown> | null {
  const prefix = 'report.summary.checksumRollback';
  return validateScenarioObject(
    value,
    prefix,
    {
      packId: NON_EMPTY_STRING,
      failureCode: NON_EMPTY_STRING,
      failedPath: NON_EMPTY_STRING,
      expectedChecksum: NON_EMPTY_STRING,
      actualChecksum: NON_EMPTY_STRING,
      oldPackPreserved: BOOLEAN,
      incomingResidueAfterFailure: NON_NEG_INT,
      backupResidueAfterFailure: NON_NEG_INT,
      usedBytesAfterFailure: NON_NEG_INT,
      retrySource: NON_EMPTY_STRING,
      oldFileRemovedAfterReplace: BOOLEAN,
      usedBytesAfterRetry: NON_NEG_INT,
    },
    errors,
  );
}

function validateVersionMismatch(value: unknown, errors: string[]): Record<string, unknown> | null {
  const prefix = 'report.summary.versionMismatch';
  return validateScenarioObject(
    value,
    prefix,
    {
      packId: NON_EMPTY_STRING,
      failureCode: NON_EMPTY_STRING,
      fileRequests: NON_NEG_INT,
      manifestRequests: POS_INT,
      localPackPreserved: BOOLEAN,
      plainFailureCodeWithNoLocal: NON_EMPTY_STRING,
      noLocalPackDirCreated: BOOLEAN,
    },
    errors,
  );
}

function validateStorageBudget(value: unknown, errors: string[]): Record<string, unknown> | null {
  const prefix = 'report.summary.storageBudget';
  return validateScenarioObject(
    value,
    prefix,
    {
      packId: NON_EMPTY_STRING,
      failureCode: NON_EMPTY_STRING,
      fileRequestsOnReject: NON_NEG_INT,
      oldPackPreserved: BOOLEAN,
      usedBytesBeforeEvict: NON_NEG_INT,
      usedBytesAfterEvict: NON_NEG_INT,
      evictIdempotent: BOOLEAN,
      fetchAfterEvictSucceeded: BOOLEAN,
      refreshUsedBytes: NON_NEG_INT,
      freshBudgetFailureCode: NON_EMPTY_STRING,
      usedAfterHigherBudgetFetch: NON_NEG_INT,
    },
    errors,
  );
}

function validateAtomicRollback(value: unknown, errors: string[]): Record<string, unknown> | null {
  const prefix = 'report.summary.atomicRollback';
  return validateScenarioObject(
    value,
    prefix,
    {
      packId: NON_EMPTY_STRING,
      failureCode: NON_EMPTY_STRING,
      storageCode: STRING_OR_NULL,
      renameFailureInjected: POS_INT,
      backupRestores: POS_INT,
      oldPackPreserved: BOOLEAN,
      incomingResidueAfterFailure: NON_NEG_INT,
      backupResidueAfterFailure: NON_NEG_INT,
      retrySource: NON_EMPTY_STRING,
      incomingResidueAfterRetry: NON_NEG_INT,
      backupResidueAfterRetry: NON_NEG_INT,
    },
    errors,
  );
}

function validatePersistence(value: unknown, errors: string[]): Record<string, unknown> | null {
  const prefix = 'report.summary.persistence';
  return validateScenarioObject(
    value,
    prefix,
    {
      packId: NON_EMPTY_STRING,
      refreshUsedBytes: NON_NEG_INT,
      hasPackPresent: BOOLEAN,
      fetchSource: NON_EMPTY_STRING,
      storageRootsChecked: POS_INT,
      incomingResidue: NON_NEG_INT,
      backupResidue: NON_NEG_INT,
      installedPackDirs: POS_INT,
    },
    errors,
  );
}

function validateHttpProtocol(value: unknown, errors: string[]): Record<string, unknown> | null {
  const prefix = 'report.summary.httpProtocol';
  return validateScenarioObject(
    value,
    prefix,
    {
      range206Status: POS_INT,
      rangeContentRange: NON_EMPTY_STRING,
      rangeBodyLength: POS_INT,
      unsatisfiableStatus: POS_INT,
      unsatisfiableContentRange: NON_EMPTY_STRING,
      invalidRangeStatus: POS_INT,
      invalidRangeContentRange: NON_EMPTY_STRING,
      fullStatus: POS_INT,
      fullContentLength: POS_INT,
      headStatus: POS_INT,
      headContentLength: POS_INT,
      missingStatus: POS_INT,
      ignoreRangeFetchSource: NON_EMPTY_STRING,
      ignoreRangeStatus: POS_INT,
      ignoreRangeBytesSent: POS_INT,
      clientNotFoundCode: NON_EMPTY_STRING,
    },
    errors,
  );
}

function validateSummary(value: unknown, ok: boolean, errors: string[]): void {
  if (value === undefined) {
    if (ok) errors.push('report.summary is required when report.ok is true');
    return;
  }
  if (!isRecord(value)) {
    errors.push('report.summary must be an object');
    return;
  }
  const validators: readonly [string, (input: unknown, errors: string[]) => Record<string, unknown> | null][] = [
    ['firstFetch', validateFirstFetch],
    ['resume', validateResume],
    ['checksumRollback', validateChecksumRollback],
    ['versionMismatch', validateVersionMismatch],
    ['storageBudget', validateStorageBudget],
    ['atomicRollback', validateAtomicRollback],
    ['persistence', validatePersistence],
    ['httpProtocol', validateHttpProtocol],
  ];
  const parsed: Record<string, Record<string, unknown> | null | undefined> = {};
  for (const [key, validator] of validators) {
    if (value[key] === undefined) {
      if (ok) errors.push(`report.summary.${key} is required when report.ok is true`);
      parsed[key] = null;
      continue;
    }
    parsed[key] = validator(value[key], errors);
  }
  if (!ok) return;

  const firstFetch = parsed.firstFetch;
  if (firstFetch !== undefined && firstFetch !== null) {
    if (firstFetch.finalLoaded !== firstFetch.total) {
      errors.push('report.summary.firstFetch.finalLoaded must equal total');
    }
    if (firstFetch.rangeRequests !== firstFetch.fileRequests) {
      errors.push('report.summary.firstFetch.rangeRequests must equal fileRequests');
    }
    if (firstFetch.status206Count !== firstFetch.fileRequests) {
      errors.push('report.summary.firstFetch.status206Count must equal fileRequests');
    }
    if (firstFetch.secondFetchSource !== 'already-present') {
      errors.push('report.summary.firstFetch.secondFetchSource must be "already-present"');
    }
    if (firstFetch.secondFetchFileRequests !== 0) {
      errors.push('report.summary.firstFetch.secondFetchFileRequests must be 0');
    }
  }
  const resume = parsed.resume;
  if (resume !== undefined && resume !== null) {
    if (resume.resumeStartOffset !== resume.partialBytesOnDisk) {
      errors.push('report.summary.resume.resumeStartOffset must equal partialBytesOnDisk');
    }
    if (resume.incomingResidue !== 0 || resume.backupResidue !== 0) {
      errors.push('report.summary.resume residue counts must be 0');
    }
    if (resume.failureCode !== 'NETWORK_FAILED') {
      errors.push('report.summary.resume.failureCode must be "NETWORK_FAILED"');
    }
  }
  const checksum = parsed.checksumRollback;
  if (checksum !== undefined && checksum !== null) {
    if (checksum.failureCode !== 'PACK_CHECKSUM_MISMATCH') {
      errors.push('report.summary.checksumRollback.failureCode must be "PACK_CHECKSUM_MISMATCH"');
    }
    if (checksum.oldPackPreserved !== true) {
      errors.push('report.summary.checksumRollback.oldPackPreserved must be true');
    }
    if (checksum.incomingResidueAfterFailure !== 0 || checksum.backupResidueAfterFailure !== 0) {
      errors.push('report.summary.checksumRollback residue counts must be 0');
    }
    if (checksum.retrySource !== 'downloaded') {
      errors.push('report.summary.checksumRollback.retrySource must be "downloaded"');
    }
  }
  const version = parsed.versionMismatch;
  if (version !== undefined && version !== null) {
    if (version.failureCode !== 'PACK_VERSION_MISMATCH') {
      errors.push('report.summary.versionMismatch.failureCode must be "PACK_VERSION_MISMATCH"');
    }
    if (version.fileRequests !== 0) {
      errors.push('report.summary.versionMismatch.fileRequests must be 0');
    }
    if (version.localPackPreserved !== true) {
      errors.push('report.summary.versionMismatch.localPackPreserved must be true');
    }
    if (version.noLocalPackDirCreated !== true) {
      errors.push('report.summary.versionMismatch.noLocalPackDirCreated must be true');
    }
  }
  const budget = parsed.storageBudget;
  if (budget !== undefined && budget !== null) {
    if (budget.failureCode !== 'PACK_STORAGE_BUDGET_EXCEEDED') {
      errors.push('report.summary.storageBudget.failureCode must be "PACK_STORAGE_BUDGET_EXCEEDED"');
    }
    if (budget.fileRequestsOnReject !== 0) {
      errors.push('report.summary.storageBudget.fileRequestsOnReject must be 0');
    }
    if (budget.oldPackPreserved !== true) {
      errors.push('report.summary.storageBudget.oldPackPreserved must be true');
    }
    if (budget.usedBytesAfterEvict !== 0) {
      errors.push('report.summary.storageBudget.usedBytesAfterEvict must be 0');
    }
    if (budget.fetchAfterEvictSucceeded !== true) {
      errors.push('report.summary.storageBudget.fetchAfterEvictSucceeded must be true');
    }
  }
  const atomic = parsed.atomicRollback;
  if (atomic !== undefined && atomic !== null) {
    if (atomic.failureCode !== 'INTERNAL') {
      errors.push('report.summary.atomicRollback.failureCode must be "INTERNAL"');
    }
    if (typeof atomic.backupRestores !== 'number' || atomic.backupRestores < 1) {
      errors.push('report.summary.atomicRollback.backupRestores must be >= 1');
    }
    if (atomic.oldPackPreserved !== true) {
      errors.push('report.summary.atomicRollback.oldPackPreserved must be true');
    }
    if (
      atomic.incomingResidueAfterFailure !== 0 ||
      atomic.backupResidueAfterFailure !== 0 ||
      atomic.incomingResidueAfterRetry !== 0 ||
      atomic.backupResidueAfterRetry !== 0
    ) {
      errors.push('report.summary.atomicRollback residue counts must be 0');
    }
    if (atomic.retrySource !== 'downloaded') {
      errors.push('report.summary.atomicRollback.retrySource must be "downloaded"');
    }
  }
  const persistence = parsed.persistence;
  if (persistence !== undefined && persistence !== null) {
    if (persistence.hasPackPresent !== true) {
      errors.push('report.summary.persistence.hasPackPresent must be true');
    }
    if (persistence.fetchSource !== 'already-present') {
      errors.push('report.summary.persistence.fetchSource must be "already-present"');
    }
    if (persistence.incomingResidue !== 0 || persistence.backupResidue !== 0) {
      errors.push('report.summary.persistence residue counts must be 0');
    }
  }
  const protocol = parsed.httpProtocol;
  if (protocol !== undefined && protocol !== null) {
    if (protocol.range206Status !== 206) {
      errors.push('report.summary.httpProtocol.range206Status must be 206');
    }
    if (protocol.unsatisfiableStatus !== 416 || protocol.invalidRangeStatus !== 416) {
      errors.push('report.summary.httpProtocol invalid/unsatisfiable statuses must be 416');
    }
    if (protocol.fullStatus !== 200 || protocol.headStatus !== 200) {
      errors.push('report.summary.httpProtocol full/head statuses must be 200');
    }
    if (protocol.missingStatus !== 404) {
      errors.push('report.summary.httpProtocol.missingStatus must be 404');
    }
    if (protocol.clientNotFoundCode !== 'PACK_NOT_FOUND') {
      errors.push('report.summary.httpProtocol.clientNotFoundCode must be "PACK_NOT_FOUND"');
    }
    if (protocol.ignoreRangeStatus !== 200 || protocol.ignoreRangeFetchSource !== 'downloaded') {
      errors.push('report.summary.httpProtocol ignore-range result must be a successful 200 download');
    }
    if (
      typeof protocol.rangeContentRange === 'string' &&
      !protocol.rangeContentRange.startsWith('bytes ')
    ) {
      errors.push('report.summary.httpProtocol.rangeContentRange must start with "bytes "');
    }
    if (
      typeof protocol.unsatisfiableContentRange === 'string' &&
      !protocol.unsatisfiableContentRange.startsWith('bytes */')
    ) {
      errors.push('report.summary.httpProtocol.unsatisfiableContentRange must start with "bytes */"');
    }
    if (
      typeof protocol.invalidRangeContentRange === 'string' &&
      !protocol.invalidRangeContentRange.startsWith('bytes */')
    ) {
      errors.push('report.summary.httpProtocol.invalidRangeContentRange must start with "bytes */"');
    }
  }
}

function validateDiagnostics(value: unknown, errors: string[]): void {
  if (!isRecord(value)) {
    errors.push('report.diagnostics must be an object when present');
    return;
  }
  if (
    !Array.isArray(value.notes) ||
    value.notes.some((note) => typeof note !== 'string')
  ) {
    errors.push('report.diagnostics.notes must be an array of strings');
  }
  if (value.requestLogTail !== undefined && !Array.isArray(value.requestLogTail)) {
    errors.push('report.diagnostics.requestLogTail must be an array when present');
  }
}

/**
 * Validate the driver report (`run.ts --json`). When `exitCode` is supplied it must
 * match `report.exitCode`; `ok` must agree with `exitCode === 0` and (when true) all
 * checks must pass and all summary/runtime/server/compiler fields must be present
 * with scenario-consistent values.
 */
export function validateRemoteAssetsHttpReport(value: unknown, exitCode?: number): ValidationResult {
  const errors: string[] = [];
  if (!isRecord(value)) {
    return { valid: false, errors: [`report must be an object (got ${describe(value)})`] };
  }
  if (value.spike !== 'remote-assets-http') {
    errors.push(`report.spike must be "remote-assets-http" (got ${JSON.stringify(value.spike)})`);
  }
  if (value.evidenceLevel !== 'local-http-and-filesystem') {
    errors.push(
      `report.evidenceLevel must be "local-http-and-filesystem" (got ${JSON.stringify(value.evidenceLevel)})`,
    );
  }
  if (typeof value.ok !== 'boolean') errors.push('report.ok must be boolean');
  if (typeof value.exitCode !== 'number' || !Number.isInteger(value.exitCode)) {
    errors.push('report.exitCode must be an integer');
  } else if (value.exitCode !== 0 && value.exitCode !== 1) {
    errors.push('report.exitCode must be 0 or 1');
  }
  if (exitCode !== undefined && value.exitCode !== exitCode) {
    errors.push(`report.exitCode (${String(value.exitCode)}) does not match process exit (${exitCode})`);
  }
  if (typeof value.ok === 'boolean' && typeof value.exitCode === 'number') {
    if (value.ok !== (value.exitCode === 0)) {
      errors.push('report.ok must agree with report.exitCode === 0');
    }
  }
  if (value.error !== undefined && typeof value.error !== 'string') {
    errors.push('report.error must be a string when present');
  }
  if (value.ok === false && !isNonEmptyString(value.error)) {
    errors.push('failure report must include a non-empty string error');
  }
  if (value.ok === true && value.error !== undefined && String(value.error).length > 0) {
    errors.push('report.ok is true but report.error is present');
  }
  const ok = value.ok === true;

  validateCheckList(value.checks, ok, errors);

  if (value.runtime !== undefined) validateRuntime(value.runtime, 'report.runtime', errors);
  if (value.server !== undefined) validateServer(value.server, 'report.server', errors);
  if (value.compiler !== undefined) validateCompiler(value.compiler, 'report.compiler', errors);
  validateSummary(value.summary, ok, errors);
  if (value.diagnostics !== undefined) validateDiagnostics(value.diagnostics, errors);
  if (value.durationMs !== undefined && (typeof value.durationMs !== 'number' || !Number.isFinite(value.durationMs) || value.durationMs < 0)) {
    errors.push('report.durationMs must be a non-negative finite number when present');
  }
  if (value.tempDir !== undefined && typeof value.tempDir !== 'string') {
    errors.push('report.tempDir must be a string when present');
  }
  if (ok) {
    if (value.runtime === undefined) errors.push('report.runtime is required when report.ok is true');
    if (value.server === undefined) errors.push('report.server is required when report.ok is true');
    if (value.compiler === undefined) errors.push('report.compiler is required when report.ok is true');
    if (value.durationMs === undefined) errors.push('report.durationMs is required when report.ok is true');
  }
  return { valid: errors.length === 0, errors };
}

function fail(message: string, stderr: string, stdout: string): never {
  console.error(`JSON self-check FAIL: ${message}`);
  if (stderr.length > 0) console.error(`--- driver stderr ---\n${stderr}`);
  console.error(`--- driver stdout (first 400 chars) ---\n${stdout.slice(0, 400)}`);
  process.exit(1);
}

async function main(): Promise<number> {
  const spikeDir = dirname(fileURLToPath(import.meta.url));
  const driver = join(spikeDir, 'run.ts');
  const forwarded = process.argv.slice(2).filter((arg) => arg !== '--json');

  const child = Bun.spawn([process.execPath, driver, '--json', ...forwarded], {
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, childExit] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);

  if (stdout.trim().length === 0) fail('stdout is empty', stderr, stdout);
  let report: unknown;
  try {
    report = JSON.parse(stdout);
  } catch (error) {
    fail(
      `stdout is not one JSON document (${error instanceof Error ? error.message : String(error)})`,
      stderr,
      stdout,
    );
  }
  const validation = validateRemoteAssetsHttpReport(report, childExit);
  if (!validation.valid) {
    fail(`validation failed:\n  - ${validation.errors.join('\n  - ')}`, stderr, stdout);
  }
  if (!isRecord(report)) fail('report is not an object', stderr, stdout);

  const negativeEvidence = validateRemoteAssetsHttpReport({
    ...report,
    evidenceLevel: 'not-local',
  });
  if (negativeEvidence.valid) fail('validator accepted a wrong evidenceLevel', stderr, stdout);
  const negativeOk = validateRemoteAssetsHttpReport({
    ...report,
    ok: !(report as Record<string, unknown>).ok,
  });
  if (negativeOk.valid) fail('validator accepted a flipped ok flag', stderr, stdout);

  const summary = report as unknown as RemoteAssetsHttpReport;
  const passed = summary.checks.filter((check) => check.pass).length;
  console.log(
    `json ok (ok=${String(report.ok)}, exit=${childExit}, checks=${passed}/${summary.checks.length})`,
  );
  return childExit;
}

if (import.meta.main) {
  process.exit(await main());
}
