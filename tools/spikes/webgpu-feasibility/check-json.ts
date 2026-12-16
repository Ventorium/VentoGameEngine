#!/usr/bin/env bun
/**
 * Validation helpers + --json stdout contract self-check for the WebGPU
 * feasibility spike.
 *
 * `validateWebGPUFeasibilityResult` / `validateWebGPUFeasibilityReport` are pure
 * functions exported for the static contract tests (no Chrome launch). Running this
 * file directly spawns run.ts with --json and verifies that stdout is exactly one
 * JSON object whose ok/exitCode agree with the child exit code and page checks.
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

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isNonNegativeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function validateCheckList(value: unknown, errors: string[]): void {
  if (!Array.isArray(value)) {
    errors.push('.page.checks must be an array');
    return;
  }
  if (value.length === 0) errors.push('.page.checks must not be empty');
  const seenNames = new Set<string>();
  let requiredCount = 0;
  value.forEach((check, index) => {
    const prefix = `.page.checks[${index}]`;
    if (!isRecord(check)) {
      errors.push(`${prefix} must be an object (got ${describe(check)})`);
      return;
    }
    if (!isNonEmptyString(check.name)) {
      errors.push(`${prefix}.name must be a non-empty string`);
    } else if (seenNames.has(check.name)) {
      errors.push(`${prefix}.name duplicates "${check.name}"`);
    } else {
      seenNames.add(check.name);
    }
    if (check.category !== 'required' && check.category !== 'observation') {
      errors.push(`${prefix}.category must be "required" or "observation"`);
    }
    if (check.category === 'required') requiredCount += 1;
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
  if (value.length > 0 && requiredCount === 0) {
    errors.push('.page.checks must include at least one required check');
  }
}

/**
 * Structural validation of the page result stored in
 * `window.__VENTO_WEBGPU_FEASIBILITY_RESULT__`.
 *
 * `ok` is only allowed to be true when the page has no error and every `required`
 * check passes; `observation` checks record platform facts and do not fail `ok`.
 */
export function validateWebGPUFeasibilityResult(value: unknown): ValidationResult {
  const errors: string[] = [];
  if (!isRecord(value)) {
    return { valid: false, errors: [`.page must be an object (got ${describe(value)})`] };
  }
  if (typeof value.ok !== 'boolean') errors.push('.page.ok must be boolean');
  if (value.error !== undefined && typeof value.error !== 'string') {
    errors.push('.page.error must be a string when present');
  }
  for (const field of ['facts', 'canvasFormat', 'offscreenReadback', 'uploads', 'spriteWgsl', 'pixels', 'diagnostics']) {
    if (!isRecord(value[field])) {
      errors.push(`.page.${field} must be an object`);
    }
  }
  validateCheckList(value.checks, errors);
  if (Array.isArray(value.checks) && typeof value.ok === 'boolean') {
    const checks = value.checks.filter(isRecord);
    const failedRequired = checks
      .filter((check) => check.category === 'required' && check.pass !== true)
      .map((check) => String(check.name));
    const allPass = failedRequired.length === 0;
    if (value.ok === true) {
      if (typeof value.error === 'string' && value.error.length > 0) {
        errors.push('.page.ok is true but .page.error is present');
      }
      if (!allPass) {
        errors.push(`.page.ok is true but required checks failed: ${failedRequired.join(', ')}`);
      }
    }
  }
  return { valid: errors.length === 0, errors };
}

/**
 * Structural validation of the driver's top-level JSON report (`run.ts --json`).
 * When `exitCode` is supplied, it must match `report.exitCode`.
 */
export function validateWebGPUFeasibilityReport(value: unknown, exitCode?: number): ValidationResult {
  const errors: string[] = [];
  if (!isRecord(value)) {
    return { valid: false, errors: [`report must be an object (got ${describe(value)})`] };
  }
  if (value.spike !== 'webgpu-feasibility') {
    errors.push(`report.spike must be "webgpu-feasibility" (got ${JSON.stringify(value.spike)})`);
  }
  if (value.evidenceLevel !== 'headless-browser-webgpu') {
    errors.push(
      `report.evidenceLevel must be "headless-browser-webgpu" (got ${JSON.stringify(value.evidenceLevel)})`,
    );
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
  if (value.headless !== undefined && typeof value.headless !== 'boolean') {
    errors.push('report.headless must be boolean when present');
  }
  if (value.browser !== undefined) {
    if (!isRecord(value.browser)) {
      errors.push('report.browser must be an object when present');
    } else {
      if (!isNonEmptyString(value.browser.path)) {
        errors.push('report.browser.path must be a non-empty string');
      }
      if (!isNonEmptyString(value.browser.version)) {
        errors.push('report.browser.version must be a non-empty string');
      }
    }
  }
  if (value.chromeFlags !== undefined) {
    if (
      !Array.isArray(value.chromeFlags) ||
      value.chromeFlags.length === 0 ||
      value.chromeFlags.some((flag) => !isNonEmptyString(flag))
    ) {
      errors.push('report.chromeFlags must be an array of non-empty strings when present');
    }
  }
  if (value.pageUrl !== undefined && typeof value.pageUrl !== 'string') {
    errors.push('report.pageUrl must be a string when present');
  }
  if (value.shaderAssets !== undefined) {
    if (!isRecord(value.shaderAssets)) {
      errors.push('report.shaderAssets must be an object when present');
    } else {
      if (typeof value.shaderAssets.allWgsl !== 'boolean') {
        errors.push('report.shaderAssets.allWgsl must be boolean');
      }
      if (!isPositiveInteger(value.shaderAssets.spriteWgslBytes)) {
        errors.push('report.shaderAssets.spriteWgslBytes must be a positive integer');
      }
    }
  }
  if (value.bundleBytes !== undefined && !isPositiveInteger(value.bundleBytes)) {
    errors.push('report.bundleBytes must be a positive integer when present');
  }
  if (value.durationMs !== undefined && !isNonNegativeNumber(value.durationMs)) {
    errors.push('report.durationMs must be a non-negative number when present');
  }
  if (value.tempDir !== undefined && typeof value.tempDir !== 'string') {
    errors.push('report.tempDir must be a string when present');
  }
  if (value.diagnostics !== undefined) {
    if (!isRecord(value.diagnostics)) {
      errors.push('report.diagnostics must be an object when present');
    } else {
      if (!Array.isArray(value.diagnostics.consoleLines)) {
        errors.push('report.diagnostics.consoleLines must be an array');
      }
      if (!Array.isArray(value.diagnostics.exceptions)) {
        errors.push('report.diagnostics.exceptions must be an array');
      }
    }
  }
  if (value.page !== undefined) {
    const pageValidation = validateWebGPUFeasibilityResult(value.page);
    errors.push(...pageValidation.errors);
    if (value.ok === true && isRecord(value.page) && value.page.ok !== true) {
      errors.push('report.ok is true but report.page.ok is not true');
    }
  } else if (value.ok === true) {
    errors.push('report.ok is true but report.page is missing');
  }
  if (value.ok === true) {
    for (const field of ['browser', 'chromeFlags', 'pageUrl', 'bundleBytes', 'durationMs']) {
      if (value[field] === undefined) {
        errors.push(`report.ok is true but report.${field} is missing`);
      }
    }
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
  const validation = validateWebGPUFeasibilityReport(report, exitCode);
  if (!validation.valid) {
    fail(`validation failed:\n  - ${validation.errors.join('\n  - ')}`, stderr, stdout);
  }
  if (isRecord(report) && isRecord(report.page)) {
    const pageValidation = validateWebGPUFeasibilityResult(report.page);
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
