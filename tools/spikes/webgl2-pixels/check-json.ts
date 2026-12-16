#!/usr/bin/env bun
/**
 * Validation helpers + --json stdout contract self-check for the WebGL2 pixel spike.
 *
 * `validatePixelResult` / `validatePixelReport` are pure functions exported for the
 * static contract tests (no Chrome launch). Running this file directly spawns run.ts
 * with --json and verifies that stdout is exactly one JSON object whose ok/exitCode
 * agree with the child process exit code and with the page-level checks.
 *
 * Zero npm dependencies: only Node built-ins and Bun globals.
 */

import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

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

/**
 * Structural validation of the page result stored in
 * `window.__VENTO_WEBGL2_PIXELS_RESULT__`.
 */
export function validatePixelResult(value: unknown): ValidationResult {
  const errors: string[] = [];
  if (!isRecord(value)) {
    return { valid: false, errors: [`.page must be an object (got ${describe(value)})`] };
  }
  if (typeof value.ok !== 'boolean') errors.push('.page.ok must be boolean');
  if (!(value.glRenderer === null || typeof value.glRenderer === 'string')) {
    errors.push('.page.glRenderer must be string or null');
  }
  if (!(value.glVersion === null || typeof value.glVersion === 'string')) {
    errors.push('.page.glVersion must be string or null');
  }
  if (
    value.sampleCount !== undefined &&
    (typeof value.sampleCount !== 'number' ||
      !Number.isSafeInteger(value.sampleCount) ||
      value.sampleCount < 1)
  ) {
    errors.push('.page.sampleCount must be a positive integer when present');
  }
  if (value.error !== undefined && typeof value.error !== 'string') {
    errors.push('.page.error must be a string when present');
  }
  if (value.pixelResults !== undefined && !isRecord(value.pixelResults)) {
    errors.push('.page.pixelResults must be an object when present');
  }

  let allChecksPass = true;
  if (!Array.isArray(value.checks)) {
    errors.push('.page.checks must be an array');
    allChecksPass = false;
  } else {
    if (value.checks.length === 0) errors.push('.page.checks must not be empty');
    const seenNames = new Set<string>();
    value.checks.forEach((check, index) => {
      const prefix = `.page.checks[${index}]`;
      if (!isRecord(check)) {
        errors.push(`${prefix} must be an object (got ${describe(check)})`);
        allChecksPass = false;
        return;
      }
      if (typeof check.name !== 'string' || check.name.trim().length === 0) {
        errors.push(`${prefix}.name must be a non-empty string`);
      } else if (seenNames.has(check.name)) {
        errors.push(`${prefix}.name duplicates "${check.name}"`);
      } else {
        seenNames.add(check.name);
      }
      if (typeof check.pass !== 'boolean') {
        errors.push(`${prefix}.pass must be boolean`);
        allChecksPass = false;
      } else if (!check.pass) {
        allChecksPass = false;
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
  }
  if (value.ok === true && typeof value.ok === 'boolean' && !allChecksPass) {
    errors.push('.page.ok is true but checks are missing/failing');
  }
  return { valid: errors.length === 0, errors };
}

/**
 * Structural validation of the driver's top-level JSON report
 * (`run.ts --json`). When `exitCode` is supplied, it must match `report.exitCode`.
 */
export function validatePixelReport(value: unknown, exitCode?: number): ValidationResult {
  const errors: string[] = [];
  if (!isRecord(value)) {
    return { valid: false, errors: [`report must be an object (got ${describe(value)})`] };
  }
  if (value.spike !== 'webgl2-pixels') {
    errors.push(`report.spike must be "webgl2-pixels" (got ${JSON.stringify(value.spike)})`);
  }
  if (typeof value.evidenceLevel !== 'string' || value.evidenceLevel.length === 0) {
    errors.push('report.evidenceLevel must be a non-empty string');
  }
  if (typeof value.ok !== 'boolean') errors.push('report.ok must be boolean');
  if (typeof value.exitCode !== 'number' || !Number.isInteger(value.exitCode)) {
    errors.push('report.exitCode must be an integer');
  }
  if (exitCode !== undefined && value.exitCode !== exitCode) {
    errors.push(`report.exitCode (${String(value.exitCode)}) does not match process exit (${exitCode})`);
  }
  if (typeof value.ok === 'boolean' && typeof value.exitCode === 'number') {
    if (value.ok !== (value.exitCode === 0)) {
      errors.push('report.ok must agree with report.exitCode === 0');
    }
  }
  if (value.ok === false && typeof value.error !== 'string') {
    errors.push('failure report must include a string error');
  }
  if (value.page !== undefined) {
    const pageValidation = validatePixelResult(value.page);
    errors.push(...pageValidation.errors);
    if (value.ok === true && isRecord(value.page) && value.page.ok !== true) {
      errors.push('report.ok is true but report.page.ok is not true');
    }
  } else if (value.ok === true) {
    errors.push('report.ok is true but report.page is missing');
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
  const [stdout, stderr, exitCode] = await Promise.all([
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
  const validation = validatePixelReport(report, exitCode);
  if (!validation.valid) {
    fail(`validation failed:\n  - ${validation.errors.join('\n  - ')}`, stderr, stdout);
  }
  if (isRecord(report) && isRecord(report.page)) {
    const pageValidation = validatePixelResult(report.page);
    if (!pageValidation.valid) {
      fail(`page validation failed:\n  - ${pageValidation.errors.join('\n  - ')}`, stderr, stdout);
    }
  }
  const ok = isRecord(report) ? report.ok : false;
  console.log(`json ok (ok=${String(ok)}, exit=${exitCode})`);
  return exitCode;
}

if (import.meta.main) {
  process.exit(await main());
}
