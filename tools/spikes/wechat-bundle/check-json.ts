#!/usr/bin/env bun
/**
 * Validation helpers + `--json` stdout contract self-check for the WeChat
 * MiniGame bundler spike.
 *
 * `validateEntryResult` validates the object written by the bundled entry to
 * `GameGlobal.__VENTO_WECHAT_SPIKE_RESULT__`.
 *
 * `validateWechatSpikeReport` validates the top-level `run.ts --json` report.
 * Both are pure functions exported for the static contract tests.
 *
 * Running this file directly spawns `run.ts --json` and verifies that stdout is
 * exactly one JSON object whose ok/exitCode agree with the child exit code.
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

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string');
}

function validateSystemInfo(value: unknown, prefix: string, errors: string[]): void {
  if (!isRecord(value)) {
    errors.push(`${prefix} must be an object`);
    return;
  }
  if (value.source !== 'wx.getWindowInfo' && value.source !== 'wx.getSystemInfoSync') {
    errors.push(`${prefix}.source must be wx.getWindowInfo or wx.getSystemInfoSync`);
  }
  for (const field of [
    'screenWidth',
    'screenHeight',
    'windowWidth',
    'windowHeight',
    'pixelRatio',
  ] as const) {
    const entry = value[field];
    if (!isFiniteNumber(entry) || entry <= 0) {
      errors.push(`${prefix}.${field} must be a positive number`);
    }
  }
  if (!isRecord(value.safeArea)) {
    errors.push(`${prefix}.safeArea must be an object`);
  } else {
    for (const side of ['top', 'right', 'bottom', 'left'] as const) {
      if (!isFiniteNumber(value.safeArea[side])) {
        errors.push(`${prefix}.safeArea.${side} must be a finite number`);
      }
    }
  }
}

function validateScreenCanvas(value: unknown, prefix: string, errors: string[]): void {
  if (!isRecord(value)) {
    errors.push(`${prefix} must be an object`);
    return;
  }
  if (!isFiniteNumber(value.width) || value.width <= 0) {
    errors.push(`${prefix}.width must be a positive number`);
  }
  if (!isFiniteNumber(value.height) || value.height <= 0) {
    errors.push(`${prefix}.height must be a positive number`);
  }
  if (value.cached !== true) errors.push(`${prefix}.cached must be true`);
  if (!isNonNegativeInteger(value.reads)) {
    errors.push(`${prefix}.reads must be a non-negative integer`);
  }
}

function validateLoop(value: unknown, prefix: string, errors: string[]): void {
  if (!isRecord(value)) {
    errors.push(`${prefix} must be an object`);
    return;
  }
  if (typeof value.started !== 'boolean') errors.push(`${prefix}.started must be boolean`);
  if (typeof value.stopped !== 'boolean') errors.push(`${prefix}.stopped must be boolean`);
  if (!isNonNegativeInteger(value.eventBusEvents)) {
    errors.push(`${prefix}.eventBusEvents must be a non-negative integer`);
  }
  if (!isNonNegativeInteger(value.frameIndexSum)) {
    errors.push(`${prefix}.frameIndexSum must be a non-negative integer`);
  }
  if (value.cancelProbe !== null) {
    if (!isRecord(value.cancelProbe)) {
      errors.push(`${prefix}.cancelProbe must be null or an object`);
    } else {
      if (!isPositiveInteger(value.cancelProbe.requestId)) {
        errors.push(`${prefix}.cancelProbe.requestId must be a positive integer`);
      }
      if (typeof value.cancelProbe.cancelled !== 'boolean') {
        errors.push(`${prefix}.cancelProbe.cancelled must be boolean`);
      }
    }
  }
  if (typeof value.pendingAfterStop !== 'boolean') {
    errors.push(`${prefix}.pendingAfterStop must be boolean`);
  }
  if (!isNonNegativeInteger(value.busListenersAfterCleanup)) {
    errors.push(`${prefix}.busListenersAfterCleanup must be a non-negative integer`);
  }
}

/**
 * Structural + invariant validation of `GameGlobal.__VENTO_WECHAT_SPIKE_RESULT__`.
 */
export function validateEntryResult(value: unknown): ValidationResult {
  const errors: string[] = [];
  if (!isRecord(value)) {
    return { valid: false, errors: [`entry result must be an object (got ${describe(value)})`] };
  }
  if (value.schema !== 1) errors.push('entry result.schema must be 1');
  if (typeof value.ok !== 'boolean') errors.push('entry result.ok must be boolean');
  if (!isPositiveInteger(value.targetFrames)) {
    errors.push('entry result.targetFrames must be a positive integer');
  }
  if (!isNonNegativeInteger(value.frames)) {
    errors.push('entry result.frames must be a non-negative integer');
  }
  if (value.systemInfo !== null) {
    validateSystemInfo(value.systemInfo, 'entry result.systemInfo', errors);
  }
  if (value.screenCanvas !== null) {
    validateScreenCanvas(value.screenCanvas, 'entry result.screenCanvas', errors);
  }
  validateLoop(value.loop, 'entry result.loop', errors);
  if (!isFiniteNumber(value.clockElapsedMs) || value.clockElapsedMs < 0) {
    errors.push('entry result.clockElapsedMs must be a finite non-negative number');
  }
  if (value.error !== null && typeof value.error !== 'string') {
    errors.push('entry result.error must be null or a string');
  }

  if (value.ok === true) {
    if (value.error !== null) errors.push('entry result.ok is true but error is not null');
    if (value.systemInfo === null) errors.push('entry result.ok is true but systemInfo is null');
    if (value.screenCanvas === null) errors.push('entry result.ok is true but screenCanvas is null');
    if (isPositiveInteger(value.targetFrames) && value.frames !== value.targetFrames) {
      errors.push('entry result.ok is true but frames !== targetFrames');
    }
    if (isRecord(value.screenCanvas) && value.screenCanvas.reads !== value.frames) {
      errors.push('entry result.screenCanvas.reads must equal frames when ok is true');
    }
    if (isRecord(value.loop)) {
      if (value.loop.started !== true) errors.push('entry result.loop.started must be true when ok');
      if (value.loop.stopped !== true) errors.push('entry result.loop.stopped must be true when ok');
      if (value.loop.eventBusEvents !== value.frames) {
        errors.push('entry result.loop.eventBusEvents must equal frames when ok');
      }
      if (
        isNonNegativeInteger(value.frames) &&
        value.loop.frameIndexSum !== (value.frames * (value.frames + 1)) / 2
      ) {
        errors.push('entry result.loop.frameIndexSum must be 1+...+frames when ok');
      }
      if (!isRecord(value.loop.cancelProbe) || value.loop.cancelProbe.cancelled !== true) {
        errors.push('entry result.loop.cancelProbe must be present and cancelled when ok');
      }
      if (value.loop.pendingAfterStop !== true) {
        errors.push('entry result.loop.pendingAfterStop must be true when ok');
      }
      if (value.loop.busListenersAfterCleanup !== 0) {
        errors.push('entry result.loop.busListenersAfterCleanup must be 0 when ok');
      }
    }
  } else if (value.ok === false) {
    if (typeof value.error !== 'string' || value.error.trim().length === 0) {
      errors.push('entry result.ok is false but error is not a non-empty string');
    }
  }
  return { valid: errors.length === 0, errors };
}

function validateCheckList(value: unknown, errors: string[]): void {
  if (!Array.isArray(value)) {
    errors.push('report.checks must be an array');
    return;
  }
  const seen = new Set<string>();
  value.forEach((check, index) => {
    const prefix = `report.checks[${index}]`;
    if (!isRecord(check)) {
      errors.push(`${prefix} must be an object (got ${describe(check)})`);
      return;
    }
    if (typeof check.name !== 'string' || check.name.trim().length === 0) {
      errors.push(`${prefix}.name must be a non-empty string`);
    } else if (seen.has(check.name)) {
      errors.push(`${prefix}.name duplicates "${check.name}"`);
    } else {
      seen.add(check.name);
    }
    if (typeof check.pass !== 'boolean') errors.push(`${prefix}.pass must be boolean`);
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

function validateBundle(value: unknown, errors: string[]): void {
  if (!isRecord(value)) {
    errors.push('report.bundle must be an object');
    return;
  }
  if (typeof value.format !== 'string' || value.format.length === 0) {
    errors.push('report.bundle.format must be a non-empty string');
  }
  if (typeof value.target !== 'string' || value.target.length === 0) {
    errors.push('report.bundle.target must be a non-empty string');
  }
  if (typeof value.minify !== 'boolean') errors.push('report.bundle.minify must be boolean');
  if (!isNonNegativeInteger(value.bytes)) {
    errors.push('report.bundle.bytes must be a non-negative integer');
  }
  if (!isNonNegativeInteger(value.gameJsBytes)) {
    errors.push('report.bundle.gameJsBytes must be a non-negative integer');
  }
  if (value.gameJsBytes !== value.bytes) {
    errors.push('report.bundle.gameJsBytes must equal bytes');
  }
  if (!isNonNegativeInteger(value.additionalMainPackageBytes)) {
    errors.push('report.bundle.additionalMainPackageBytes must be a non-negative integer');
  }
  if (!isNonNegativeInteger(value.mainPackageEstimateBytes)) {
    errors.push('report.bundle.mainPackageEstimateBytes must be a non-negative integer');
  }
  if (
    isNonNegativeInteger(value.bytes) &&
    isNonNegativeInteger(value.additionalMainPackageBytes) &&
    value.mainPackageEstimateBytes !== value.bytes + value.additionalMainPackageBytes
  ) {
    errors.push('report.bundle.mainPackageEstimateBytes must equal bytes + additionalMainPackageBytes');
  }
  if (!isRecord(value.thresholds)) {
    errors.push('report.bundle.thresholds must be an object');
  } else {
    if (!isPositiveInteger(value.thresholds.gameJsBytes)) {
      errors.push('report.bundle.thresholds.gameJsBytes must be a positive integer');
    }
    if (!isPositiveInteger(value.thresholds.mainPackageBytes)) {
      errors.push('report.bundle.thresholds.mainPackageBytes must be a positive integer');
    }
  }
  if (typeof value.withinGameJsLimit !== 'boolean') {
    errors.push('report.bundle.withinGameJsLimit must be boolean');
  }
  if (typeof value.withinMainPackageEstimateLimit !== 'boolean') {
    errors.push('report.bundle.withinMainPackageEstimateLimit must be boolean');
  }
  if (!isStringArray(value.externalImports)) {
    errors.push('report.bundle.externalImports must be a string array');
  }
  if (!isStringArray(value.nodeBuiltins)) {
    errors.push('report.bundle.nodeBuiltins must be a string array');
  }
  if (!isStringArray(value.forbiddenGlobals)) {
    errors.push('report.bundle.forbiddenGlobals must be a string array');
  }
  if (!Array.isArray(value.outputs)) {
    errors.push('report.bundle.outputs must be an array');
  } else {
    value.outputs.forEach((output, index) => {
      if (!isRecord(output)) {
        errors.push(`report.bundle.outputs[${index}] must be an object`);
        return;
      }
      if (typeof output.path !== 'string' || typeof output.kind !== 'string') {
        errors.push(`report.bundle.outputs[${index}] must have string path/kind`);
      }
      if (!isNonNegativeInteger(output.bytes)) {
        errors.push(`report.bundle.outputs[${index}].bytes must be a non-negative integer`);
      }
    });
  }
  if (!isNonNegativeInteger(value.outputCount)) {
    errors.push('report.bundle.outputCount must be a non-negative integer');
  }
  const booleanFields = [
    'containsStaticImportExport',
    'containsRequireCall',
    'containsDynamicImport',
    'containsEval',
    'containsNewFunction',
    'containsProcessRef',
    'containsBufferRef',
    'containsWindowRef',
    'containsDocumentRef',
    'containsImportMeta',
    'containsAwait',
    'containsWXWebAssembly',
    'containsModuleExports',
    'containsResultKey',
  ] as const;
  for (const field of booleanFields) {
    if (typeof value[field] !== 'boolean') {
      errors.push(`report.bundle.${field} must be boolean`);
    }
  }
}

function validateRuntime(value: unknown, reportOk: boolean, errors: string[]): void {
  if (!isRecord(value)) {
    errors.push('report.runtime must be an object');
    return;
  }
  if (!isNonNegativeInteger(value.frames)) {
    errors.push('report.runtime.frames must be a non-negative integer');
  }
  if (!isStringArray(value.consoleLines)) {
    errors.push('report.runtime.consoleLines must be a string array');
  }
  if (!(value.entryError === null || typeof value.entryError === 'string')) {
    errors.push('report.runtime.entryError must be null or a string');
  }
  for (const field of [
    'timedOut',
    'exhaustedFrameLimit',
    'missingResultWithNoPendingFrames',
  ] as const) {
    if (typeof value[field] !== 'boolean') {
      errors.push(`report.runtime.${field} must be boolean`);
    }
  }
  if (!isNonNegativeInteger(value.pendingFrames)) {
    errors.push('report.runtime.pendingFrames must be a non-negative integer');
  }
  for (const field of [
    'forbiddenGlobalsPresent',
    'checkedForbiddenGlobals',
    'providedGlobals',
    'sandboxErrors',
  ] as const) {
    if (!isStringArray(value[field])) {
      errors.push(`report.runtime.${field} must be a string array`);
    }
  }
  if (!isFiniteNumber(value.durationMs) || value.durationMs < 0) {
    errors.push('report.runtime.durationMs must be a finite non-negative number');
  }
  if (reportOk) {
    const entry = validateEntryResult(value.result);
    errors.push(...entry.errors.map((message) => `runtime.result: ${message}`));
    if (isRecord(value.result) && value.result.ok !== true) {
      errors.push('report.ok is true but runtime.result.ok is not true');
    }
    if (value.pendingFrames !== 0) errors.push('report.ok is true but runtime.pendingFrames !== 0');
    if (isStringArray(value.forbiddenGlobalsPresent) && value.forbiddenGlobalsPresent.length > 0) {
      errors.push('report.ok is true but forbidden globals were present');
    }
    if (isStringArray(value.sandboxErrors) && value.sandboxErrors.length > 0) {
      errors.push('report.ok is true but sandboxErrors is not empty');
    }
  }
}

function validateWxCalls(value: unknown, errors: string[]): void {
  if (!isRecord(value)) {
    errors.push('report.wxCalls must be an object');
    return;
  }
  for (const field of [
    'getWindowInfo',
    'getSystemInfoSync',
    'createCanvas',
    'requestAnimationFrame',
    'cancelAnimationFrame',
    'cancelledCallbacksInvoked',
    'invokedFrameCallbacks',
    'pendingFrames',
    'createCanvasScreenCount',
  ] as const) {
    if (!isNonNegativeInteger(value[field])) {
      errors.push(`report.wxCalls.${field} must be a non-negative integer`);
    }
  }
  if (
    !Array.isArray(value.cancelledFrameIds) ||
    !value.cancelledFrameIds.every((id) => isNonNegativeInteger(id))
  ) {
    errors.push('report.wxCalls.cancelledFrameIds must contain non-negative integers');
  }
  if (typeof value.createCanvasDistinctObjects !== 'boolean') {
    errors.push('report.wxCalls.createCanvasDistinctObjects must be boolean');
  }
}

/**
 * Structural + invariant validation of the driver's top-level JSON report.
 * When `exitCode` is supplied, it must match `report.exitCode`.
 */
export function validateWechatSpikeReport(
  value: unknown,
  exitCode?: number,
): ValidationResult {
  const errors: string[] = [];
  if (!isRecord(value)) {
    return { valid: false, errors: [`report must be an object (got ${describe(value)})`] };
  }
  if (value.spike !== 'wechat-bundle') {
    errors.push(`report.spike must be "wechat-bundle" (got ${JSON.stringify(value.spike)})`);
  }
  if (value.evidenceLevel !== 'simulated-wechat-sandbox') {
    errors.push(
      `report.evidenceLevel must be "simulated-wechat-sandbox" (got ${JSON.stringify(value.evidenceLevel)})`,
    );
  }
  if (typeof value.ok !== 'boolean') errors.push('report.ok must be boolean');
  if (typeof value.exitCode !== 'number' || !Number.isInteger(value.exitCode)) {
    errors.push('report.exitCode must be an integer');
  }
  if (exitCode !== undefined && value.exitCode !== exitCode) {
    errors.push(
      `report.exitCode (${String(value.exitCode)}) does not match process exit (${exitCode})`,
    );
  }
  if (typeof value.ok === 'boolean' && typeof value.exitCode === 'number') {
    if (value.ok !== (value.exitCode === 0)) {
      errors.push('report.ok must agree with report.exitCode === 0');
    }
  }
  if (typeof value.bunVersion !== 'string' || value.bunVersion.length === 0) {
    errors.push('report.bunVersion must be a non-empty string');
  }
  if (!isRecord(value.host)) {
    errors.push('report.host must be an object');
  } else {
    if (typeof value.host.platform !== 'string') errors.push('report.host.platform must be a string');
    if (typeof value.host.arch !== 'string') errors.push('report.host.arch must be a string');
  }
  if (value.ok === false && (typeof value.error !== 'string' || value.error.trim().length === 0)) {
    errors.push('failure report must include a non-empty string error');
  }
  validateCheckList(value.checks, errors);

  if (value.bundle !== undefined) validateBundle(value.bundle, errors);
  if (value.runtime !== undefined) validateRuntime(value.runtime, value.ok === true, errors);
  if (value.wxCalls !== undefined) validateWxCalls(value.wxCalls, errors);
  if (value.files !== undefined) {
    if (!Array.isArray(value.files)) {
      errors.push('report.files must be an array when present');
    } else {
      value.files.forEach((file, index) => {
        if (!isRecord(file) || typeof file.name !== 'string' || !isNonNegativeInteger(file.bytes)) {
          errors.push(`report.files[${index}] must be { name: string, bytes: non-negative integer }`);
        }
      });
    }
  }
  if (value.tempDir !== undefined && typeof value.tempDir !== 'string') {
    errors.push('report.tempDir must be a string when present');
  }
  if (value.elapsedMs !== undefined && (!isFiniteNumber(value.elapsedMs) || value.elapsedMs < 0)) {
    errors.push('report.elapsedMs must be a finite non-negative number when present');
  }

  if (value.ok === true) {
    const checks = Array.isArray(value.checks) ? value.checks : [];
    if (checks.length === 0) errors.push('report.ok is true but checks is empty');
    const failing = checks.filter(
      (check): check is Record<string, unknown> => isRecord(check) && check.pass === false,
    );
    if (failing.length > 0) {
      errors.push(
        `report.ok is true but checks failed: ${failing.map((check) => String(check.name)).join(', ')}`,
      );
    }
    if (value.bundle === undefined) errors.push('report.ok is true but bundle is missing');
    if (value.runtime === undefined) errors.push('report.ok is true but runtime is missing');
    if (value.wxCalls === undefined) errors.push('report.ok is true but wxCalls is missing');
  } else if (value.ok === false && Array.isArray(value.checks) && value.checks.length > 0) {
    const hasFailure = value.checks.some((check) => isRecord(check) && check.pass === false);
    if (!hasFailure) {
      errors.push('report.ok is false with non-empty checks but no check failed');
    }
  }
  return { valid: errors.length === 0, errors };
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

  const fail = (message: string): never => {
    console.error(`JSON self-check FAIL: ${message}`);
    if (stderr.length > 0) console.error(`--- driver stderr ---\n${stderr}`);
    console.error(`--- driver stdout (first 400 chars) ---\n${stdout.slice(0, 400)}`);
    process.exit(1);
  };

  if (stdout.trim().length === 0) fail('stdout is empty');
  let report: unknown;
  try {
    report = JSON.parse(stdout);
  } catch (error) {
    fail(
      `stdout is not one JSON document (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  const validation = validateWechatSpikeReport(report, exitCode);
  if (!validation.valid) {
    fail(`validation failed:\n  - ${validation.errors.join('\n  - ')}`);
  }
  const ok = isRecord(report) ? report.ok : false;
  console.log(`json ok (ok=${String(ok)}, exit=${exitCode})`);
  return exitCode;
}

if (import.meta.main) {
  process.exit(await main());
}
