#!/usr/bin/env bun
/**
 * Self-check for the WebGL2 spike's --json stdout contract.
 *
 * This runs run.ts in --json mode and verifies that stdout is exactly one valid
 * JSON object whose ok/exitCode fields agree with the child process exit code.
 * Extra arguments are forwarded to the driver, e.g. --require-shaders.
 *
 * It uses only Bun built-ins and Node built-in modules; no npm dependency and no
 * Playwright. The driver's own stderr (summary + diagnostics) is shown only when
 * this self-check fails, so the stdout contract can be tested in isolation.
 */

import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SPIKE_DIR = dirname(fileURLToPath(import.meta.url));
const DRIVER = join(SPIKE_DIR, 'run.ts');
const forwarded = process.argv.slice(2).filter((arg) => arg !== '--json');

const child = Bun.spawn([process.execPath, DRIVER, '--json', ...forwarded], {
  stdin: 'ignore',
  stdout: 'pipe',
  stderr: 'pipe',
});
const [stdout, stderr, exitCode] = await Promise.all([
  new Response(child.stdout).text(),
  new Response(child.stderr).text(),
  child.exited,
]);

function fail(message: string): never {
  console.error(`JSON self-check FAIL: ${message}`);
  if (stderr.length > 0) console.error(`--- driver stderr ---\n${stderr}`);
  console.error(`--- driver stdout (first 400 chars) ---\n${stdout.slice(0, 400)}`);
  process.exit(1);
}

function expectRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    fail(`${label} is not an object`);
  }
  return value as Record<string, unknown>;
}

const REQUIRED_LIMIT_NAMES = [
  'MAX_TEXTURE_SIZE',
  'MAX_VERTEX_ATTRIBS',
  'MAX_TEXTURE_IMAGE_UNITS',
  'MAX_VERTEX_TEXTURE_IMAGE_UNITS',
  'MAX_COMBINED_TEXTURE_IMAGE_UNITS',
  'MAX_UNIFORM_BUFFER_BINDINGS',
  'MAX_UNIFORM_BLOCK_SIZE',
  'MAX_VERTEX_UNIFORM_BLOCKS',
  'MAX_FRAGMENT_UNIFORM_BLOCKS',
  'UNIFORM_BUFFER_OFFSET_ALIGNMENT',
  'MAX_COLOR_ATTACHMENTS',
  'MAX_DRAW_BUFFERS',
  'MAX_SAMPLES',
] as const;

if (stdout.trim().length === 0) fail('stdout is empty');
let report: unknown;
try {
  report = JSON.parse(stdout);
} catch (error) {
  fail(
    `stdout is not one JSON document (${error instanceof Error ? error.message : String(error)})`,
  );
}
if (typeof report !== 'object' || report === null || Array.isArray(report)) {
  fail('stdout JSON is not an object');
}
const record = report as Record<string, unknown>;
if (record.spike !== 'webgl2-real-browser') {
  fail(`unexpected "spike" value: ${String(record.spike)}`);
}
if (typeof record.ok !== 'boolean') fail('missing boolean "ok"');
if (typeof record.exitCode !== 'number') fail('missing numeric "exitCode"');
if (record.exitCode !== exitCode) {
  fail(`report exitCode ${record.exitCode} does not match process exit ${exitCode}`);
}
if (record.ok !== (exitCode === 0)) {
  fail(`report ok ${String(record.ok)} disagrees with process exit ${exitCode}`);
}
if (exitCode !== 0 && typeof record.error !== 'string') {
  fail('failure report is missing "error"');
}

// When a WebGL2 context was actually created, the limits/stride evidence must
// be present and non-empty. Values themselves are browser facts: this only
// checks that they were really queried and recorded (never hard-coded).
if (record.page !== undefined) {
  const page = expectRecord(record.page, 'report.page');
  const webgl2 = expectRecord(page.webgl2, 'report.page.webgl2');
  if (webgl2.available === true) {
    const limits = expectRecord(webgl2.limits, 'report.page.webgl2.limits');
    if (limits.tested !== true) fail('limits probe was not tested');
    const parameters = expectRecord(limits.parameters, 'report.page.webgl2.limits.parameters');
    for (const name of REQUIRED_LIMIT_NAMES) {
      const entry = expectRecord(
        parameters[name],
        `report.page.webgl2.limits.parameters.${name}`,
      );
      if (typeof entry.value !== 'number') {
        fail(`limits parameter ${name} has no numeric value`);
      }
      if (entry.glError !== 'NO_ERROR') {
        fail(`limits parameter ${name} recorded glError ${String(entry.glError)}`);
      }
    }
    expectRecord(
      parameters.MAX_TEXTURE_MAX_ANISOTROPY_EXT,
      'report.page.webgl2.limits.parameters.MAX_TEXTURE_MAX_ANISOTROPY_EXT',
    );

    const caps = expectRecord(webgl2.caps, 'report.page.webgl2.caps');
    if (caps.tested !== true) fail('caps probe was not tested');
    const extensions = expectRecord(caps.extensions, 'report.page.webgl2.caps.extensions');
    const colorBufferFloat = expectRecord(
      extensions.EXT_color_buffer_float,
      'report.page.webgl2.caps.extensions.EXT_color_buffer_float',
    );
    if (typeof colorBufferFloat.available !== 'boolean') {
      fail('EXT_color_buffer_float capability is not a boolean');
    }

    const stride = expectRecord(webgl2.stride, 'report.page.webgl2.stride');
    if (stride.tested !== true) fail('stride probe was not tested');
    const query = expectRecord(
      stride.getParameterQuery,
      'report.page.webgl2.stride.getParameterQuery',
    );
    if (query.queried !== true) fail('0x82E5 getParameter query was not run');
    if (typeof query.glError !== 'string') fail('0x82E5 query has no recorded glError');
    const attempts = stride.attempts;
    if (!Array.isArray(attempts)) fail('stride.attempts is not an array');
    for (const expectedStride of [252, 255, 256]) {
      const attempt = attempts.find(
        (candidate): candidate is Record<string, unknown> =>
          typeof candidate === 'object' &&
          candidate !== null &&
          (candidate as Record<string, unknown>).stride === expectedStride,
      );
      if (!attempt) fail(`stride probe did not record stride ${expectedStride}`);
      if (typeof attempt.glError !== 'string') {
        fail(`stride ${expectedStride} has no recorded glError`);
      }
    }
    const cleanup = expectRecord(stride.cleanup, 'report.page.webgl2.stride.cleanup');
    if (!Array.isArray(cleanup.glErrorAfterCleanup)) {
      fail('stride cleanup did not record glErrorAfterCleanup');
    }
    if (cleanup.glErrorAfterCleanup.length !== 0) {
      fail(
        `stride probe left GL errors: ${cleanup.glErrorAfterCleanup.map(String).join(', ')}`,
      );
    }
  }
}

console.log(`json ok (ok=${String(record.ok)}, exit=${exitCode})`);
process.exit(exitCode);
