#!/usr/bin/env bun
/**
 * Validation helpers + `--json` stdout contract self-check for the Environment Demo spike.
 *
 * `validateEnvironmentDemoReport(value): string[]` returns `[]` when the driver JSON report
 * is structurally valid (both success and failure reports), otherwise a list of errors.
 * `validateEnvironmentDemoPageResult(value): string[]` validates the page result stored in
 * `window.__ventoEnvironmentDemoResult__`. Both are pure functions (no Chrome launch).
 *
 * Running this file directly spawns run.ts with --json and verifies stdout is exactly one
 * JSON object whose ok / exitCode agree with the child exit code and the report contract.
 *
 * Zero npm dependencies: only Node built-ins and Bun globals.
 */

import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const EXPECTED_PRESET_NAMES = ['day-clear', 'night-clear', 'rain', 'fog', 'snow'] as const;
export const EXPECTED_EVIDENCE_LEVEL = 'headless-browser-dual-backend' as const;
export const EXPECTED_PASS_NAMES = ['environment-sky', 'environment-surface', 'environment-weather'] as const;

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

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isNonNegativeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isHash16(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{16}$/.test(value);
}

function isNumberArray(value: unknown, length: number): value is number[] {
  return (
    Array.isArray(value) &&
    value.length === length &&
    value.every((item) => typeof item === 'number' && Number.isFinite(item))
  );
}

function validateUniforms(value: unknown, prefix: string, errors: string[]): void {
  if (!isRecord(value)) {
    errors.push(`${prefix} must be an object`);
    return;
  }
  if (!isNumberArray(value['sunDirection'], 3)) {
    errors.push(`${prefix}.sunDirection must be 3 finite numbers`);
  }
  for (const field of ['sunColor', 'ambientColor', 'fogColor', 'wind']) {
    if (!isNumberArray(value[field], 4)) {
      errors.push(`${prefix}.${field} must be 4 finite numbers`);
    }
  }
  for (const field of ['fogDensity', 'timeOfDay', 'wetness', 'snowAmount']) {
    if (!isFiniteNumber(value[field])) {
      errors.push(`${prefix}.${field} must be a finite number`);
    }
  }
  for (const field of ['fogDensity', 'wetness', 'snowAmount']) {
    const scalar = value[field];
    if (isFiniteNumber(scalar) && (scalar < 0 || scalar > 1)) {
      errors.push(`${prefix}.${field} must be in [0, 1]`);
    }
  }
  const timeOfDay = value['timeOfDay'];
  if (isFiniteNumber(timeOfDay) && (timeOfDay < 0 || timeOfDay >= 1)) {
    errors.push(`${prefix}.timeOfDay must be in [0, 1)`);
  }
}

function validateCheckList(value: unknown, prefix: string, errors: string[]): void {
  if (!Array.isArray(value)) {
    errors.push(`${prefix} must be an array`);
    return;
  }
  if (value.length === 0) errors.push(`${prefix} must not be empty`);
  const seen = new Set<string>();
  value.forEach((check, index) => {
    const at = `${prefix}[${index}]`;
    if (!isRecord(check)) {
      errors.push(`${at} must be an object (got ${describe(check)})`);
      return;
    }
    if (!isNonEmptyString(check['id'])) {
      errors.push(`${at}.id must be a non-empty string`);
    } else if (seen.has(check['id'])) {
      errors.push(`${at}.id duplicates "${check['id']}"`);
    } else {
      seen.add(check['id']);
    }
    if (!isNonEmptyString(check['group'])) errors.push(`${at}.group must be a non-empty string`);
    if (typeof check['pass'] !== 'boolean') errors.push(`${at}.pass must be boolean`);
    if (!isNonEmptyString(check['detail'])) errors.push(`${at}.detail must be a non-empty string`);
    if (!Object.prototype.hasOwnProperty.call(check, 'expected')) {
      errors.push(`${at}.expected is required`);
    }
    if (!Object.prototype.hasOwnProperty.call(check, 'actual')) {
      errors.push(`${at}.actual is required`);
    }
  });
}

function validateComparison(value: unknown, prefix: string, errors: string[], requireHashes = true): void {
  if (!isRecord(value)) {
    errors.push(`${prefix} must be an object`);
    return;
  }
  if (typeof value['passed'] !== 'boolean') errors.push(`${prefix}.passed must be boolean`);
  if (!isPositiveInteger(value['width']) || !isPositiveInteger(value['height'])) {
    errors.push(`${prefix}.width / height must be positive integers`);
  }
  if (!isNonNegativeInteger(value['mismatchPixels'])) {
    errors.push(`${prefix}.mismatchPixels must be a non-negative integer`);
  }
  if (!(value['maxChannelDelta'] === null || isNonNegativeInteger(value['maxChannelDelta']))) {
    errors.push(`${prefix}.maxChannelDelta must be null or a non-negative integer`);
  }
  if (!isNonNegativeInteger(value['tolerance'])) {
    errors.push(`${prefix}.tolerance must be a non-negative integer`);
  } else if (value['tolerance'] > 1) {
    errors.push(`${prefix}.tolerance must be <= 1 (preferred 0; <= 1 only with reported deltas)`);
  }
  if (value['dimensionsMatch'] !== undefined && typeof value['dimensionsMatch'] !== 'boolean') {
    errors.push(`${prefix}.dimensionsMatch must be boolean when present`);
  }
  if (
    value['width'] !== undefined &&
    value['height'] !== undefined &&
    (value['width'] !== 320 || value['height'] !== 180)
  ) {
    errors.push(`${prefix} dimensions must be 320x180`);
  }
  const passed = value['passed'] === true;
  const tolerance = isNonNegativeInteger(value['tolerance']) ? value['tolerance'] : 0;
  const mismatchPixels = isNonNegativeInteger(value['mismatchPixels']) ? value['mismatchPixels'] : -1;
  const maxChannelDelta = value['maxChannelDelta'];
  if (passed && mismatchPixels !== 0) {
    errors.push(`${prefix}.passed is true but mismatchPixels is ${String(value['mismatchPixels'])}`);
  }
  if (passed && value['dimensionsMatch'] === false) {
    errors.push(`${prefix}.passed is true but dimensionsMatch is false`);
  }
  if (passed && tolerance === 0 && maxChannelDelta !== 0) {
    errors.push(`${prefix}.passed with tolerance 0 requires maxChannelDelta === 0`);
  }
  if (
    passed &&
    tolerance === 1 &&
    maxChannelDelta !== null &&
    typeof maxChannelDelta === 'number' &&
    maxChannelDelta > 1
  ) {
    errors.push(`${prefix}.passed with tolerance 1 requires maxChannelDelta <= 1`);
  }
  if (requireHashes) {
    if (!isNonEmptyString(value['actualHash'])) errors.push(`${prefix}.actualHash must be a non-empty string`);
    if (!isNonEmptyString(value['expectedHash'])) {
      errors.push(`${prefix}.expectedHash must be a non-empty string`);
    }
    if (typeof value['hashesMatch'] !== 'boolean') {
      errors.push(`${prefix}.hashesMatch must be boolean`);
    } else if (
      value['hashesMatch'] === true &&
      value['actualHash'] !== value['expectedHash']
    ) {
      errors.push(`${prefix}.hashesMatch is true but actualHash and expectedHash differ`);
    }
    if (passed && tolerance === 0 && value['hashesMatch'] !== true) {
      errors.push(`${prefix}.passed with tolerance 0 requires hashesMatch === true`);
    }
  }
}

function validateImageEntry(value: unknown, prefix: string, errors: string[]): void {
  if (!isRecord(value)) {
    errors.push(`${prefix} must be an object`);
    return;
  }
  if (!isHash16(value['hash'])) errors.push(`${prefix}.hash must be a 16-hex hashRgbaImage hash`);
  if (!isPositiveInteger(value['width']) || !isPositiveInteger(value['height'])) {
    errors.push(`${prefix}.width / height must be positive integers`);
  }
  if (!isPositiveInteger(value['bytes'])) errors.push(`${prefix}.bytes must be a positive integer`);
}

interface PresetEntry {
  readonly name: string;
  readonly uniforms: Record<string, unknown>;
  readonly comparison: Record<string, unknown>;
  readonly webgpu: Record<string, unknown>;
  readonly webgl2: Record<string, unknown>;
}

function validatePresets(value: unknown, prefix: string, requirePassed: boolean, errors: string[]): PresetEntry[] {
  const entries: PresetEntry[] = [];
  if (!Array.isArray(value)) {
    errors.push(`${prefix} must be an array`);
    return entries;
  }
  if (requirePassed && value.length !== EXPECTED_PRESET_NAMES.length) {
    errors.push(`${prefix} must contain exactly ${EXPECTED_PRESET_NAMES.length} presets`);
  }
  const seen = new Set<string>();
  value.forEach((preset, index) => {
    const at = `${prefix}[${index}]`;
    if (!isRecord(preset)) {
      errors.push(`${at} must be an object`);
      return;
    }
    if (!isNonEmptyString(preset['name'])) errors.push(`${at}.name must be a non-empty string`);
    else if (seen.has(preset['name'])) errors.push(`${at}.name duplicates "${preset['name']}"`);
    else seen.add(preset['name']);
    validateUniforms(preset['uniforms'], `${at}.uniforms`, errors);
    validateImageEntry(preset['webgl2'], `${at}.webgl2`, errors);
    validateImageEntry(preset['webgpu'], `${at}.webgpu`, errors);
    validateComparison(preset['comparison'], `${at}.comparison`, errors);
    if (isRecord(preset['comparison']) && isRecord(preset['webgl2']) && isRecord(preset['webgpu'])) {
      const comparison = preset['comparison'];
      if (comparison['passed'] === true) {
        const tol = comparison['tolerance'];
        const hashesEqual = preset['webgl2']['hash'] === preset['webgpu']['hash'];
        if (tol === 0 && !hashesEqual) {
          errors.push(`${at}.comparison passed at tolerance 0 but WebGPU/WebGL2 hashes differ`);
        }
      }
      if (requirePassed && comparison['passed'] !== true) {
        errors.push(`${at}.comparison.passed must be true when ok is true`);
      }
    }
    if (requirePassed && isRecord(preset['webgl2']) && isRecord(preset['webgpu'])) {
      const wg = preset['webgpu']['frame'];
      const glw = preset['webgl2']['frame'];
      for (const [label, frame] of [
        ['webgpu', wg],
        ['webgl2', glw],
      ] as const) {
        if (!isRecord(frame)) {
          errors.push(`${at}.${label}.frame must be an object`);
          continue;
        }
        if (frame['drawCalls'] !== 3) errors.push(`${at}.${label}.frame.drawCalls must be 3 when ok is true`);
        const executed = frame['executed'];
        if (!Array.isArray(executed) || executed.length !== 3) {
          errors.push(`${at}.${label}.frame.executed must list 3 passes when ok is true`);
        } else if (
          EXPECTED_PASS_NAMES.some((name, passIndex) => executed[passIndex] !== name)
        ) {
          errors.push(`${at}.${label}.frame.executed must be sky → surface → weather when ok is true`);
        }
      }
    }
    if (isNonEmptyString(preset['name']) && isRecord(preset['uniforms']) && isRecord(preset['comparison'])) {
      entries.push({
        name: preset['name'],
        uniforms: preset['uniforms'],
        comparison: preset['comparison'],
        webgpu: isRecord(preset['webgpu']) ? preset['webgpu'] : {},
        webgl2: isRecord(preset['webgl2']) ? preset['webgl2'] : {},
      });
    }
  });
  if (requirePassed) {
    for (const name of EXPECTED_PRESET_NAMES) {
      if (!seen.has(name)) errors.push(`${prefix} is missing preset "${name}"`);
    }
  }
  return entries;
}

function validatePresetInvariants(entries: readonly PresetEntry[], prefix: string, errors: string[]): void {
  const byName = new Map(entries.map((entry) => [entry.name, entry]));
  const day = byName.get('day-clear');
  const night = byName.get('night-clear');
  const rain = byName.get('rain');
  const fog = byName.get('fog');
  const snow = byName.get('snow');
  if (!day || !night || !rain || !fog || !snow) return;
  const sunA = (entry: PresetEntry): number => {
    const color = entry.uniforms['sunColor'];
    return Array.isArray(color) && typeof color[3] === 'number' ? color[3] : NaN;
  };
  const ambientA = (entry: PresetEntry): number => {
    const color = entry.uniforms['ambientColor'];
    return Array.isArray(color) && typeof color[3] === 'number' ? color[3] : NaN;
  };
  if (!(sunA(day) > sunA(night))) {
    errors.push(`${prefix}: day-clear sunColor.a must be greater than night-clear sunColor.a`);
  }
  if (!(ambientA(day) > ambientA(night))) {
    errors.push(`${prefix}: day-clear ambientColor.a must be greater than night-clear ambientColor.a`);
  }
  if (!(isFiniteNumber(rain.uniforms['wetness']) && rain.uniforms['wetness'] > 0)) {
    errors.push(`${prefix}: rain.wetness must be > 0`);
  }
  if (
    !(
      isFiniteNumber(fog.uniforms['fogDensity']) &&
      typeof day.uniforms['fogDensity'] === 'number' &&
      fog.uniforms['fogDensity'] > day.uniforms['fogDensity']
    )
  ) {
    errors.push(`${prefix}: fog.fogDensity must be greater than day-clear fogDensity`);
  }
  if (!(isFiniteNumber(snow.uniforms['snowAmount']) && snow.uniforms['snowAmount'] > 0)) {
    errors.push(`${prefix}: snow.snowAmount must be > 0`);
  }
  const backendHashes = {
    webgl2: entries.map((entry) => entry.webgl2['hash']),
    webgpu: entries.map((entry) => entry.webgpu['hash']),
  };
  for (const backend of ['webgl2', 'webgpu'] as const) {
    const hashes = backendHashes[backend];
    if (hashes.every((hash) => typeof hash === 'string')) {
      if (new Set(hashes).size !== EXPECTED_PRESET_NAMES.length) {
        errors.push(`${prefix}: ${backend} preset hashes must be pairwise distinct`);
      }
    }
  }
}

function validatePresetDifferences(value: unknown, prefix: string, requirePassed: boolean, errors: string[]): void {
  if (!isRecord(value)) {
    errors.push(`${prefix} must be an object`);
    return;
  }
  const pairs = value['pairs'];
  if (!Array.isArray(pairs) || pairs.length !== 10) {
    errors.push(`${prefix}.pairs must contain the 10 pairwise preset comparisons`);
  } else {
    pairs.forEach((pair, index) => {
      const at = `${prefix}.pairs[${index}]`;
      if (!isRecord(pair)) {
        errors.push(`${at} must be an object`);
        return;
      }
      if (!isNonEmptyString(pair['a']) || !isNonEmptyString(pair['b'])) {
        errors.push(`${at}.a / .b must be non-empty preset names`);
      }
      if (!isNonNegativeInteger(pair['mismatchPixels'])) {
        errors.push(`${at}.mismatchPixels must be a non-negative integer`);
      }
      if (!(pair['maxChannelDelta'] === null || isNonNegativeInteger(pair['maxChannelDelta']))) {
        errors.push(`${at}.maxChannelDelta must be null or a non-negative integer`);
      }
      if (typeof pair['hashesDiffer'] !== 'boolean') {
        errors.push(`${at}.hashesDiffer must be boolean`);
      }
      if (typeof pair['passed'] !== 'boolean') errors.push(`${at}.passed must be boolean`);
      if (requirePassed && pair['passed'] !== true) {
        errors.push(`${at}.passed must be true when ok is true`);
      }
      if (requirePassed && pair['hashesDiffer'] !== true) {
        errors.push(`${at}.hashesDiffer must be true when ok is true`);
      }
    });
  }
  if (!isRecord(value['thresholds'])) {
    errors.push(`${prefix}.thresholds must be an object`);
  } else {
    const thresholds = value['thresholds'];
    if (!isPositiveInteger(thresholds['minMismatchPixels'])) {
      errors.push(`${prefix}.thresholds.minMismatchPixels must be a positive integer`);
    }
    if (!isPositiveInteger(thresholds['minMaxChannelDelta'])) {
      errors.push(`${prefix}.thresholds.minMaxChannelDelta must be a positive integer`);
    }
  }
  if (!isPositiveInteger(value['minMismatchPixels'])) {
    errors.push(`${prefix}.minMismatchPixels must be a positive integer`);
  }
  if (!isPositiveInteger(value['minMaxChannelDelta'])) {
    errors.push(`${prefix}.minMaxChannelDelta must be a positive integer`);
  }
  if (!isNonNegativeInteger(value['webgpuUniqueHashes'])) {
    errors.push(`${prefix}.webgpuUniqueHashes must be a non-negative integer`);
  }
  if (!isNonNegativeInteger(value['webgl2UniqueHashes'])) {
    errors.push(`${prefix}.webgl2UniqueHashes must be a non-negative integer`);
  }
  if (typeof value['allPairsDiffer'] !== 'boolean') {
    errors.push(`${prefix}.allPairsDiffer must be boolean`);
  }
  if (requirePassed) {
    if (value['allPairsDiffer'] !== true) errors.push(`${prefix}.allPairsDiffer must be true when ok is true`);
    if (value['webgpuUniqueHashes'] !== EXPECTED_PRESET_NAMES.length) {
      errors.push(`${prefix}.webgpuUniqueHashes must be ${EXPECTED_PRESET_NAMES.length} when ok is true`);
    }
    if (value['webgl2UniqueHashes'] !== EXPECTED_PRESET_NAMES.length) {
      errors.push(`${prefix}.webgl2UniqueHashes must be ${EXPECTED_PRESET_NAMES.length} when ok is true`);
    }
  }
}

function validateTransition(value: unknown, prefix: string, requirePassed: boolean, errors: string[]): void {
  if (!isRecord(value)) {
    errors.push(`${prefix} must be an object`);
    return;
  }
  if (!isNonEmptyString(value['from'])) errors.push(`${prefix}.from must be a non-empty string`);
  if (!isNonEmptyString(value['to'])) errors.push(`${prefix}.to must be a non-empty string`);
  if (!isPositiveInteger(value['transitionMs'])) errors.push(`${prefix}.transitionMs must be a positive integer`);
  if (!isPositiveInteger(value['stepMs'])) errors.push(`${prefix}.stepMs must be a positive integer`);
  if (value['steps'] !== 4) errors.push(`${prefix}.steps must be 4`);
  if (!isPositiveInteger(value['versionDelta'])) errors.push(`${prefix}.versionDelta must be a positive integer`);
  if (!isNonNegativeInteger(value['notificationsDuringTransition'])) {
    errors.push(`${prefix}.notificationsDuringTransition must be a non-negative integer`);
  }
  for (const key of ['uploadsBefore', 'uploadsAfter']) {
    if (!isRecord(value[key])) {
      errors.push(`${prefix}.${key} must be an object`);
    } else {
      for (const backend of ['webgpu', 'webgl2']) {
        if (!isNonNegativeInteger((value[key] as Record<string, unknown>)[backend])) {
          errors.push(`${prefix}.${key}.${backend} must be a non-negative integer`);
        }
      }
    }
  }
  for (const key of ['uploadDeltas', 'drawsBefore', 'drawsDuring']) {
    if (!isRecord(value[key])) {
      errors.push(`${prefix}.${key} must be an object`);
    } else {
      for (const backend of ['webgpu', 'webgl2']) {
        if (!isNonNegativeInteger((value[key] as Record<string, unknown>)[backend])) {
          errors.push(`${prefix}.${key}.${backend} must be a non-negative integer`);
        }
      }
    }
  }
  if (typeof value['uploadDeltaEqualsVersionDelta'] !== 'boolean') {
    errors.push(`${prefix}.uploadDeltaEqualsVersionDelta must be boolean`);
  }
  if (value['maxDrawsPerBackendFrame'] !== 3 && requirePassed) {
    errors.push(`${prefix}.maxDrawsPerBackendFrame must be 3 when ok is true`);
  }
  if (value['maxUploadsPerBackendFrame'] !== 1 && requirePassed) {
    errors.push(`${prefix}.maxUploadsPerBackendFrame must be 1 when ok is true`);
  }
  if (typeof value['uniformsSmooth'] !== 'boolean') errors.push(`${prefix}.uniformsSmooth must be boolean`);
  if (typeof value['imagesChangedDuringTransition'] !== 'boolean') {
    errors.push(`${prefix}.imagesChangedDuringTransition must be boolean`);
  }
  if (typeof value['crossBackendAllPassed'] !== 'boolean') {
    errors.push(`${prefix}.crossBackendAllPassed must be boolean`);
  }
  if (!Array.isArray(value['frames']) || value['frames'].length !== 4) {
    errors.push(`${prefix}.frames must contain 4 transition frames`);
  } else {
    value['frames'].forEach((frame, index) => {
      const at = `${prefix}.frames[${index}]`;
      if (!isRecord(frame)) {
        errors.push(`${at} must be an object`);
        return;
      }
      if (frame['step'] !== index + 1) errors.push(`${at}.step must be ${index + 1}`);
      if (!isPositiveInteger(frame['deltaMs'])) errors.push(`${at}.deltaMs must be a positive integer`);
      if (typeof frame['updateReturned'] !== 'boolean') errors.push(`${at}.updateReturned must be boolean`);
      if (!isFiniteNumber(frame['progress']) || frame['progress'] < 0 || frame['progress'] > 1) {
        errors.push(`${at}.progress must be a finite number in [0, 1]`);
      }
      if (!isPositiveInteger(frame['version'])) errors.push(`${at}.version must be a positive integer`);
      if (!isFiniteNumber(frame['versionDelta'])) errors.push(`${at}.versionDelta must be a finite number`);
      if (!isNonNegativeNumber(frame['updateMs'])) errors.push(`${at}.updateMs must be a non-negative number`);
      validateUniforms(frame['uniforms'], `${at}.uniforms`, errors);
      if (!isRecord(frame['uploads'])) {
        errors.push(`${at}.uploads must be an object`);
      } else {
        for (const backend of ['webgpu', 'webgl2']) {
          const entry = frame['uploads'][backend];
          if (!isRecord(entry)) {
            errors.push(`${at}.uploads.${backend} must be an object`);
          } else {
            if (!isNonNegativeInteger(entry['frameDelta'])) {
              errors.push(`${at}.uploads.${backend}.frameDelta must be a non-negative integer`);
            }
            if (!isNonNegativeInteger(entry['cumulative'])) {
              errors.push(`${at}.uploads.${backend}.cumulative must be a non-negative integer`);
            }
          }
        }
      }
      if (!isRecord(frame['draws'])) {
        errors.push(`${at}.draws must be an object`);
      } else {
        for (const backend of ['webgpu', 'webgl2']) {
          if (!isNonNegativeInteger(frame['draws'][backend])) {
            errors.push(`${at}.draws.${backend} must be a non-negative integer`);
          } else if (requirePassed && frame['draws'][backend] !== 3) {
            errors.push(`${at}.draws.${backend} must be 3 when ok is true`);
          }
        }
      }
      validateImageEntry(frame['webgpu'], `${at}.webgpu`, errors);
      validateImageEntry(frame['webgl2'], `${at}.webgl2`, errors);
      validateComparison(frame['comparison'], `${at}.comparison`, errors);
      if (!isRecord(frame['changedFromPrevious'])) {
        errors.push(`${at}.changedFromPrevious must be an object`);
      } else {
        const changed = frame['changedFromPrevious'];
        if (!isNonNegativeInteger(changed['mismatchPixels'])) {
          errors.push(`${at}.changedFromPrevious.mismatchPixels must be a non-negative integer`);
        } else if (requirePassed && changed['mismatchPixels'] === 0) {
          errors.push(`${at}.changedFromPrevious.mismatchPixels must be > 0 when ok is true`);
        }
        if (!(changed['maxChannelDelta'] === null || isNonNegativeInteger(changed['maxChannelDelta']))) {
          errors.push(`${at}.changedFromPrevious.maxChannelDelta must be null or a non-negative integer`);
        }
        if (typeof changed['hashChanged'] !== 'boolean') {
          errors.push(`${at}.changedFromPrevious.hashChanged must be boolean`);
        }
      }
      if (requirePassed && frame['updateReturned'] !== true) {
        errors.push(`${at}.updateReturned must be true when ok is true`);
      }
      if (requirePassed && frame['comparison'] && isRecord(frame['comparison']) && frame['comparison']['passed'] !== true) {
        errors.push(`${at}.comparison.passed must be true when ok is true`);
      }
    });
  }
  const convergence = value['finalConvergence'];
  if (!isRecord(convergence)) {
    errors.push(`${prefix}.finalConvergence must be an object`);
  } else {
    if (typeof convergence['passed'] !== 'boolean') {
      errors.push(`${prefix}.finalConvergence.passed must be boolean`);
    } else if (requirePassed && convergence['passed'] !== true) {
      errors.push(`${prefix}.finalConvergence.passed must be true when ok is true`);
    }
    validateComparison(convergence['webgpu'], `${prefix}.finalConvergence.webgpu`, errors);
    validateComparison(convergence['webgl2'], `${prefix}.finalConvergence.webgl2`, errors);
    if (requirePassed && isRecord(convergence['webgpu']) && convergence['webgpu']['passed'] !== true) {
      errors.push(`${prefix}.finalConvergence.webgpu.passed must be true when ok is true`);
    }
    if (requirePassed && isRecord(convergence['webgl2']) && convergence['webgl2']['passed'] !== true) {
      errors.push(`${prefix}.finalConvergence.webgl2.passed must be true when ok is true`);
    }
  }
  if (!isRecord(value['updateMs'])) {
    errors.push(`${prefix}.updateMs must be an object`);
  } else {
    if (!isNonNegativeNumber(value['updateMs']['average'])) {
      errors.push(`${prefix}.updateMs.average must be a non-negative number`);
    }
    if (!isNonNegativeNumber(value['updateMs']['max'])) {
      errors.push(`${prefix}.updateMs.max must be a non-negative number`);
    }
    if (!Array.isArray(value['updateMs']['samples'])) {
      errors.push(`${prefix}.updateMs.samples must be an array`);
    }
  }
  if (requirePassed) {
    if (value['uploadDeltaEqualsVersionDelta'] !== true) {
      errors.push(`${prefix}.uploadDeltaEqualsVersionDelta must be true when ok is true`);
    }
    if (value['uniformsSmooth'] !== true) errors.push(`${prefix}.uniformsSmooth must be true when ok is true`);
    if (value['imagesChangedDuringTransition'] !== true) {
      errors.push(`${prefix}.imagesChangedDuringTransition must be true when ok is true`);
    }
    if (value['crossBackendAllPassed'] !== true) {
      errors.push(`${prefix}.crossBackendAllPassed must be true when ok is true`);
    }
    if (isRecord(value['uploadDeltas'])) {
      if (value['uploadDeltas']['webgpu'] !== value['versionDelta']) {
        errors.push(`${prefix}.uploadDeltas.webgpu must equal versionDelta when ok is true`);
      }
      if (value['uploadDeltas']['webgl2'] !== value['versionDelta']) {
        errors.push(`${prefix}.uploadDeltas.webgl2 must equal versionDelta when ok is true`);
      }
    }
    if (value['notificationsDuringTransition'] !== value['versionDelta']) {
      errors.push(`${prefix}.notificationsDuringTransition must equal versionDelta when ok is true`);
    }
  }
}

function validateProfile(value: unknown, prefix: string, requirePassed: boolean, errors: string[]): void {
  if (!isRecord(value)) {
    errors.push(`${prefix} must be an object`);
    return;
  }
  if (!isPositiveInteger(value['idleFrames'])) errors.push(`${prefix}.idleFrames must be a positive integer`);
  if (!isNonNegativeInteger(value['idleUniformVersionStart'])) {
    errors.push(`${prefix}.idleUniformVersionStart must be a non-negative integer`);
  }
  if (!isNonNegativeInteger(value['idleUniformVersionEnd'])) {
    errors.push(`${prefix}.idleUniformVersionEnd must be a non-negative integer`);
  }
  for (const key of ['idleUploadCountStart', 'idleUploadCountEnd']) {
    if (!isRecord(value[key])) {
      errors.push(`${prefix}.${key} must be an object`);
    } else {
      for (const backend of ['webgpu', 'webgl2']) {
        if (!isNonNegativeInteger((value[key] as Record<string, unknown>)[backend])) {
          errors.push(`${prefix}.${key}.${backend} must be a non-negative integer`);
        }
      }
    }
  }
  if (!isNonNegativeInteger(value['idleUploadsDuringIdle'])) {
    errors.push(`${prefix}.idleUploadsDuringIdle must be a non-negative integer`);
  } else if (requirePassed && value['idleUploadsDuringIdle'] !== 0) {
    errors.push(`${prefix}.idleUploadsDuringIdle must be 0 when ok is true`);
  }
  if (!isNonNegativeInteger(value['drawCallsPerFrame'])) {
    errors.push(`${prefix}.drawCallsPerFrame must be a non-negative integer`);
  } else if (requirePassed && value['drawCallsPerFrame'] !== 3) {
    errors.push(`${prefix}.drawCallsPerFrame must be 3 when ok is true`);
  }
  if (!isNonNegativeInteger(value['sceneObjectIterations'])) {
    errors.push(`${prefix}.sceneObjectIterations must be a non-negative integer`);
  } else if (requirePassed && value['sceneObjectIterations'] !== 0) {
    errors.push(`${prefix}.sceneObjectIterations must be 0 when ok is true`);
  }
  if (!isNonNegativeInteger(value['materialObjectUpdates'])) {
    errors.push(`${prefix}.materialObjectUpdates must be a non-negative integer`);
  } else if (requirePassed && value['materialObjectUpdates'] !== 0) {
    errors.push(`${prefix}.materialObjectUpdates must be 0 when ok is true`);
  }
  const updateMs = value['environmentUpdateMs'];
  if (!isRecord(updateMs)) {
    errors.push(`${prefix}.environmentUpdateMs must be an object`);
  } else {
    if (!isNonNegativeNumber(updateMs['averageMs'])) {
      errors.push(`${prefix}.environmentUpdateMs.averageMs must be a non-negative number`);
    }
    if (!isNonNegativeNumber(updateMs['maxMs'])) {
      errors.push(`${prefix}.environmentUpdateMs.maxMs must be a non-negative number`);
    }
    if (!isNonEmptyString(updateMs['note'])) {
      errors.push(`${prefix}.environmentUpdateMs.note must be a non-empty string`);
    }
    if (!Array.isArray(updateMs['samples'])) {
      errors.push(`${prefix}.environmentUpdateMs.samples must be an array`);
    }
  }
  const idle = value['idle'];
  if (!isRecord(idle)) {
    errors.push(`${prefix}.idle must be an object`);
  } else {
    if (!isPositiveInteger(idle['frames'])) errors.push(`${prefix}.idle.frames must be a positive integer`);
    if (!isNonNegativeInteger(idle['updateReturnedTrueCount'])) {
      errors.push(`${prefix}.idle.updateReturnedTrueCount must be a non-negative integer`);
    } else if (requirePassed && idle['updateReturnedTrueCount'] !== 0) {
      errors.push(`${prefix}.idle.updateReturnedTrueCount must be 0 when ok is true`);
    }
    if (!isNonNegativeInteger(idle['uniformVersionStart'])) {
      errors.push(`${prefix}.idle.uniformVersionStart must be a non-negative integer`);
    }
    if (!isNonNegativeInteger(idle['uniformVersionEnd'])) {
      errors.push(`${prefix}.idle.uniformVersionEnd must be a non-negative integer`);
    }
    if (typeof idle['uniformVersionChanged'] !== 'boolean') {
      errors.push(`${prefix}.idle.uniformVersionChanged must be boolean`);
    } else if (requirePassed && idle['uniformVersionChanged'] !== false) {
      errors.push(`${prefix}.idle.uniformVersionChanged must be false when ok is true`);
    }
    if (!isNonNegativeInteger(idle['uniformVersionNotifications'])) {
      errors.push(`${prefix}.idle.uniformVersionNotifications must be a non-negative integer`);
    } else if (requirePassed && idle['uniformVersionNotifications'] !== 0) {
      errors.push(`${prefix}.idle.uniformVersionNotifications must be 0 when ok is true`);
    }
    if (!isNonNegativeInteger(idle['idleUploadsDuringIdle'])) {
      errors.push(`${prefix}.idle.idleUploadsDuringIdle must be a non-negative integer`);
    } else if (requirePassed && idle['idleUploadsDuringIdle'] !== 0) {
      errors.push(`${prefix}.idle.idleUploadsDuringIdle must be 0 when ok is true`);
    }
    if (!isNonNegativeInteger(idle['framesWithWrongDrawCount'])) {
      errors.push(`${prefix}.idle.framesWithWrongDrawCount must be a non-negative integer`);
    } else if (requirePassed && idle['framesWithWrongDrawCount'] !== 0) {
      errors.push(`${prefix}.idle.framesWithWrongDrawCount must be 0 when ok is true`);
    }
    if (!isNonNegativeInteger(idle['framesWithUnexpectedUploads'])) {
      errors.push(`${prefix}.idle.framesWithUnexpectedUploads must be a non-negative integer`);
    } else if (requirePassed && idle['framesWithUnexpectedUploads'] !== 0) {
      errors.push(`${prefix}.idle.framesWithUnexpectedUploads must be 0 when ok is true`);
    }
    if (!isNonNegativeInteger(idle['maxUniformUploadsPerFrame'])) {
      errors.push(`${prefix}.idle.maxUniformUploadsPerFrame must be a non-negative integer`);
    } else if (requirePassed && idle['maxUniformUploadsPerFrame'] !== 0) {
      errors.push(`${prefix}.idle.maxUniformUploadsPerFrame must be 0 when ok is true`);
    }
    if (!isRecord(idle['uploads'])) {
      errors.push(`${prefix}.idle.uploads must be an object`);
    } else {
      for (const backend of ['webgpu', 'webgl2']) {
        const entry = idle['uploads'][backend];
        if (!isRecord(entry)) {
          errors.push(`${prefix}.idle.uploads.${backend} must be an object`);
        } else {
          for (const field of ['start', 'end', 'during']) {
            if (!isNonNegativeInteger(entry[field])) {
              errors.push(`${prefix}.idle.uploads.${backend}.${field} must be a non-negative integer`);
            }
          }
          if (requirePassed && entry['during'] !== 0) {
            errors.push(`${prefix}.idle.uploads.${backend}.during must be 0 when ok is true`);
          }
        }
      }
    }
    if (!isRecord(idle['draws'])) {
      errors.push(`${prefix}.idle.draws must be an object`);
    } else {
      for (const backend of ['webgpu', 'webgl2']) {
        const entry = idle['draws'][backend];
        if (!isRecord(entry)) {
          errors.push(`${prefix}.idle.draws.${backend} must be an object`);
        } else {
          if (!isPositiveInteger(entry['start'])) errors.push(`${prefix}.idle.draws.${backend}.start must be a positive integer`);
          if (!isPositiveInteger(entry['end'])) errors.push(`${prefix}.idle.draws.${backend}.end must be a positive integer`);
          if (!isNonNegativeInteger(entry['delta'])) {
            errors.push(`${prefix}.idle.draws.${backend}.delta must be a non-negative integer`);
          }
          if (!isFiniteNumber(entry['perFrame'])) {
            errors.push(`${prefix}.idle.draws.${backend}.perFrame must be a finite number`);
          } else if (requirePassed && entry['perFrame'] !== 3) {
            errors.push(`${prefix}.idle.draws.${backend}.perFrame must be 3 when ok is true`);
          }
        }
      }
    }
    if (!isRecord(idle['updateMs'])) {
      errors.push(`${prefix}.idle.updateMs must be an object`);
    } else {
      if (!isNonNegativeNumber(idle['updateMs']['average'])) {
        errors.push(`${prefix}.idle.updateMs.average must be a non-negative number`);
      }
      if (!isNonNegativeNumber(idle['updateMs']['max'])) {
        errors.push(`${prefix}.idle.updateMs.max must be a non-negative number`);
      }
    }
  }
  const transition = value['transition'];
  if (!isRecord(transition)) {
    errors.push(`${prefix}.transition must be an object`);
  } else {
    if (!isNonNegativeInteger(transition['versionDelta'])) {
      errors.push(`${prefix}.transition.versionDelta must be a non-negative integer`);
    }
    if (!isNonNegativeInteger(transition['notifications'])) {
      errors.push(`${prefix}.transition.notifications must be a non-negative integer`);
    }
    if (!isRecord(transition['uploadDelta'])) {
      errors.push(`${prefix}.transition.uploadDelta must be an object`);
    }
    if (!isRecord(transition['drawDelta'])) {
      errors.push(`${prefix}.transition.drawDelta must be an object`);
    }
    if (typeof transition['uploadDeltaEqualsVersionDelta'] !== 'boolean') {
      errors.push(`${prefix}.transition.uploadDeltaEqualsVersionDelta must be boolean`);
    }
    if (requirePassed && transition['uploadDeltaEqualsVersionDelta'] !== true) {
      errors.push(`${prefix}.transition.uploadDeltaEqualsVersionDelta must be true when ok is true`);
    }
    if (requirePassed && transition['maxDrawsPerFrame'] !== 3) {
      errors.push(`${prefix}.transition.maxDrawsPerFrame must be 3 when ok is true`);
    }
    if (requirePassed && transition['maxUploadsPerFrame'] !== 1) {
      errors.push(`${prefix}.transition.maxUploadsPerFrame must be 1 when ok is true`);
    }
  }
  const frames = value['frames'];
  if (!isRecord(frames)) {
    errors.push(`${prefix}.frames must be an object`);
  } else {
    if (!isPositiveInteger(frames['observedFrames'])) {
      errors.push(`${prefix}.frames.observedFrames must be a positive integer`);
    }
    if (!isPositiveInteger(frames['observedDrawCalls'])) {
      errors.push(`${prefix}.frames.observedDrawCalls must be a positive integer`);
    } else if (
      requirePassed &&
      isPositiveInteger(frames['observedFrames']) &&
      frames['observedDrawCalls'] !== frames['observedFrames'] * 3
    ) {
      errors.push(`${prefix}.frames.observedDrawCalls must equal observedFrames * 3 when ok is true`);
    }
    for (const field of ['framesWithWrongDrawCount', 'framesWithUnexpectedUploads']) {
      if (!isNonNegativeInteger(frames[field])) {
        errors.push(`${prefix}.frames.${field} must be a non-negative integer`);
      } else if (requirePassed && frames[field] !== 0) {
        errors.push(`${prefix}.frames.${field} must be 0 when ok is true`);
      }
    }
    if (!isNonNegativeInteger(frames['maxUniformUploadsPerFrame'])) {
      errors.push(`${prefix}.frames.maxUniformUploadsPerFrame must be a non-negative integer`);
    } else if (requirePassed && frames['maxUniformUploadsPerFrame'] !== 1) {
      errors.push(`${prefix}.frames.maxUniformUploadsPerFrame must be 1 when ok is true`);
    }
  }
  const model = value['sceneGraphModel'];
  if (!isRecord(model)) {
    errors.push(`${prefix}.sceneGraphModel must be an object`);
  } else {
    if (!isNonEmptyString(model['type'])) errors.push(`${prefix}.sceneGraphModel.type must be a non-empty string`);
    if (!Array.isArray(model['passes']) || model['passes'].length !== 3) {
      errors.push(`${prefix}.sceneGraphModel.passes must list 3 passes`);
    }
    if (model['sceneObjects'] !== 0) {
      errors.push(`${prefix}.sceneGraphModel.sceneObjects must be 0`);
    }
    if (model['perObjectMaterialUpdates'] !== 0) {
      errors.push(`${prefix}.sceneGraphModel.perObjectMaterialUpdates must be 0`);
    }
    if (!isNonEmptyString(model['uniformScope'])) {
      errors.push(`${prefix}.sceneGraphModel.uniformScope must be a non-empty string`);
    }
  }
}

function validateDiagnosticsObject(value: unknown, prefix: string, requireClean: boolean, errors: string[]): void {
  if (!isRecord(value)) {
    errors.push(`${prefix} must be an object`);
    return;
  }
  for (const field of ['uncapturedErrors', 'glErrors', 'runtimeErrors']) {
    if (!Array.isArray(value[field])) {
      errors.push(`${prefix}.${field} must be an array`);
    } else if (requireClean && value[field].length !== 0) {
      errors.push(`${prefix}.${field} must be empty when ok is true`);
    }
  }
  if (value['errorScope'] === undefined || value['errorScope'] === null) {
    if (requireClean) errors.push(`${prefix}.errorScope must be an object when ok is true`);
  } else if (!isRecord(value['errorScope'])) {
    errors.push(`${prefix}.errorScope must be an object`);
  } else if (requireClean) {
    const scope = value['errorScope'];
    if (
      scope['pushed'] !== true ||
      scope['popped'] !== true ||
      scope['error'] !== null ||
      scope['popError'] !== null
    ) {
      errors.push(`${prefix}.errorScope must be a clean pushed/popped validation scope when ok is true`);
    }
  }
  if (value['deviceLostBeforeCleanup'] !== null && value['deviceLostBeforeCleanup'] !== undefined) {
    if (requireClean) errors.push(`${prefix}.deviceLostBeforeCleanup must be null when ok is true`);
  }
  if (value['cleanup'] === undefined || value['cleanup'] === null) {
    if (requireClean) errors.push(`${prefix}.cleanup must be an object when ok is true`);
  } else if (!isRecord(value['cleanup'])) {
    errors.push(`${prefix}.cleanup must be an object`);
  } else if (requireClean) {
    const cleanup = value['cleanup'];
    if (!Array.isArray(cleanup['destroyErrors']) || cleanup['destroyErrors'].length !== 0) {
      errors.push(`${prefix}.cleanup.destroyErrors must be empty when ok is true`);
    }
    if (!isPositiveInteger(cleanup['destroyedCount'])) {
      errors.push(`${prefix}.cleanup.destroyedCount must be positive when ok is true`);
    }
    if (!isRecord(cleanup['uniformBuffersDisposed']) || cleanup['uniformBuffersDisposed']['webgpu'] !== true || cleanup['uniformBuffersDisposed']['webgl2'] !== true) {
      errors.push(`${prefix}.cleanup.uniformBuffersDisposed must be true for both backends when ok is true`);
    }
    if (!isRecord(cleanup['renderersDisposed'])) {
      errors.push(`${prefix}.cleanup.renderersDisposed must be an object when ok is true`);
    }
  }
}

function validateShadersInfo(value: unknown, prefix: string, requireComplete: boolean, errors: string[]): void {
  if (!isRecord(value)) {
    errors.push(`${prefix} must be an object`);
    return;
  }
  for (const name of ['sky', 'surface', 'weather']) {
    const entry = value[name];
    const at = `${prefix}.${name}`;
    if (!isRecord(entry)) {
      errors.push(`${at} must be an object`);
      continue;
    }
    if (!isRecord(entry['wgsl'])) {
      errors.push(`${at}.wgsl must be an object`);
    } else if (requireComplete) {
      if (!isPositiveInteger(entry['wgsl']['bytes'])) errors.push(`${at}.wgsl.bytes must be positive`);
      if (!isNonEmptyString(entry['wgsl']['hash'])) errors.push(`${at}.wgsl.hash must be non-empty`);
      if (entry['wgsl']['sharedVertexFragmentSource'] !== true) {
        errors.push(`${at}.wgsl.sharedVertexFragmentSource must be true`);
      }
    }
    if (!isRecord(entry['glsl'])) {
      errors.push(`${at}.glsl must be an object`);
    } else if (requireComplete) {
      if (!isPositiveInteger(entry['glsl']['vertexBytes'])) errors.push(`${at}.glsl.vertexBytes must be positive`);
      if (!isPositiveInteger(entry['glsl']['fragmentBytes'])) errors.push(`${at}.glsl.fragmentBytes must be positive`);
      if (entry['glsl']['fragmentUniformBlocks'] !== 1) {
        errors.push(`${at}.glsl.fragmentUniformBlocks must be 1`);
      }
    }
  }
}

function validatePresetWebgpuFrame(preset: Record<string, unknown>, prefix: string, errors: string[]): void {
  if (!isRecord(preset['webgpu'])) {
    errors.push(`${prefix}.webgpu must be an object`);
    return;
  }
  const frame = preset['webgpu']['frame'];
  if (!isRecord(frame)) {
    errors.push(`${prefix}.webgpu.frame must be an object`);
    return;
  }
  if (frame['drawCalls'] !== 3) errors.push(`${prefix}.webgpu.frame.drawCalls must be 3`);
  const uniformUploads = frame['uniformUploads'];
  if (!isNonNegativeInteger(uniformUploads)) {
    errors.push(`${prefix}.webgpu.frame.uniformUploads must be a non-negative integer`);
  } else if (uniformUploads > 1) {
    errors.push(`${prefix}.webgpu.frame.uniformUploads must be <= 1 (shared UBO uploads once per version)`);
  }
  if (!Array.isArray(frame['executed']) || frame['executed'].length !== 3) {
    errors.push(`${prefix}.webgpu.frame.executed must list 3 passes`);
  }
}

function validateWebgl2Device(value: unknown, prefix: string, requireComplete: boolean, errors: string[]): void {
  if (!isRecord(value)) {
    errors.push(`${prefix} must be an object`);
    return;
  }
  if (!isNonEmptyString(value['renderer'])) errors.push(`${prefix}.renderer must be a non-empty string`);
  if (!isNonEmptyString(value['version'])) errors.push(`${prefix}.version must be a non-empty string`);
  if (value['contextLost'] !== false) errors.push(`${prefix}.contextLost must be false`);
  if (requireComplete && !isRecord(value['device'])) {
    errors.push(`${prefix}.device must be an object when ok is true`);
  }
}

/**
 * Structural validation of the page result stored in
 * `window.__ventoEnvironmentDemoResult__`.
 */
export function validateEnvironmentDemoPageResult(value: unknown): string[] {
  const errors: string[] = [];
  if (!isRecord(value)) {
    return [`page must be an object (got ${describe(value)})`];
  }
  if (typeof value['ok'] !== 'boolean') errors.push('page.ok must be boolean');
  if (value['error'] !== undefined && typeof value['error'] !== 'string') {
    errors.push('page.error must be a string when present');
  }
  validateCheckList(value['checks'], 'page.checks', errors);
  const ok = value['ok'] === true;
  if (value['ok'] === false && !isNonEmptyString(value['error'])) {
    errors.push('page.ok is false but page.error is missing');
  }
  if (ok) {
    if (isNonEmptyString(value['error'])) errors.push('page.ok is true but page.error is present');
    if (Array.isArray(value['checks'])) {
      const failed = value['checks']
        .filter((check) => isRecord(check) && check['pass'] !== true)
        .map((check) => String((check as Record<string, unknown>)['id'] ?? '?'));
      if (failed.length > 0) errors.push(`page.ok is true but checks failed: ${failed.join(', ')}`);
    }
    for (const field of ['shaders', 'adapter', 'devices', 'presets', 'transition', 'profile', 'diagnostics']) {
      if (!isRecord(value[field]) && !Array.isArray(value[field])) {
        errors.push(`page.${field} must be present when ok is true`);
      }
    }
    if (!Array.isArray(value['presets'])) errors.push('page.presets must be an array when ok is true');
  }
  if (isRecord(value['diagnostics'])) {
    validateDiagnosticsObject(value['diagnostics'], 'page.diagnostics', ok, errors);
  } else if (ok) {
    errors.push('page.diagnostics must be an object when ok is true');
  }
  if (value['shaders'] !== undefined || ok) {
    validateShadersInfo(value['shaders'], 'page.shaders', ok, errors);
  }
  if (value['adapter'] !== undefined) {
    if (!isRecord(value['adapter'])) {
      errors.push('page.adapter must be an object when present');
    } else if (ok) {
      if (value['adapter']['available'] !== true) errors.push('page.adapter.available must be true');
      if (!isNonEmptyString(value['adapter']['preferredCanvasFormat'])) {
        errors.push('page.adapter.preferredCanvasFormat must be a non-empty string');
      }
    }
  } else if (ok) {
    errors.push('page.adapter must be present when ok is true');
  }
  if (value['webgl2'] !== undefined || ok) {
    validateWebgl2Device(value['webgl2'], 'page.webgl2', ok, errors);
  }
  if (value['presets'] !== undefined) {
    const presets = Array.isArray(value['presets']) ? value['presets'] : [];
    const entries = validatePresets(presets, 'page.presets', ok, errors);
    if (ok) {
      validatePresetInvariants(entries, 'page.presets', errors);
      for (let index = 0; index < presets.length; index += 1) {
        const preset = presets[index];
        if (isRecord(preset)) validatePresetWebgpuFrame(preset, `page.presets[${index}]`, errors);
      }
    }
  }
  if (value['presetDifferences'] !== undefined) {
    validatePresetDifferences(value['presetDifferences'], 'page.presetDifferences', ok, errors);
  } else if (ok) {
    errors.push('page.presetDifferences must be present when ok is true');
  }
  if (value['transition'] !== undefined && value['transition'] !== null) {
    validateTransition(value['transition'], 'page.transition', ok, errors);
  } else if (ok) {
    errors.push('page.transition must be present when ok is true');
  }
  if (value['profile'] !== undefined && value['profile'] !== null) {
    validateProfile(value['profile'], 'page.profile', ok, errors);
  } else if (ok) {
    errors.push('page.profile must be present when ok is true');
  }
  return errors;
}

/**
 * Structural validation of the driver's top-level JSON report (`run.ts --json`).
 * Returns `[]` when valid; otherwise a list of human-readable errors.
 */
export function validateEnvironmentDemoReport(value: unknown): string[] {
  const errors: string[] = [];
  if (!isRecord(value)) {
    return [`report must be an object (got ${describe(value)})`];
  }
  if (value['spike'] !== 'environment-demo') {
    errors.push(`report.spike must be "environment-demo" (got ${JSON.stringify(value['spike'])})`);
  }
  if (value['evidenceLevel'] !== EXPECTED_EVIDENCE_LEVEL) {
    errors.push(
      `report.evidenceLevel must be "${EXPECTED_EVIDENCE_LEVEL}" (got ${JSON.stringify(value['evidenceLevel'])})`,
    );
  }
  if (typeof value['ok'] !== 'boolean') errors.push('report.ok must be boolean');
  if (typeof value['exitCode'] !== 'number' || !Number.isInteger(value['exitCode'])) {
    errors.push('report.exitCode must be an integer');
  }
  if (typeof value['ok'] === 'boolean' && typeof value['exitCode'] === 'number') {
    if (value['ok'] !== (value['exitCode'] === 0)) {
      errors.push('report.ok must agree with report.exitCode === 0');
    }
  }
  if (value['ok'] === false && !isNonEmptyString(value['error'])) {
    errors.push('failure report must include a string error');
  }
  if (value['ok'] === true && isNonEmptyString(value['error'])) {
    errors.push('report.ok is true but report.error is present');
  }
  if (!isRecord(value['runtime'])) {
    errors.push('report.runtime must be an object');
  } else {
    if (!isNonEmptyString(value['runtime']['bun'])) errors.push('report.runtime.bun must be a non-empty string');
    if (!isNonEmptyString(value['runtime']['platform'])) {
      errors.push('report.runtime.platform must be a non-empty string');
    }
    if (
      value['runtime']['chromeVersion'] !== undefined &&
      !isNonEmptyString(value['runtime']['chromeVersion'])
    ) {
      errors.push('report.runtime.chromeVersion must be a non-empty string when present');
    }
  }
  if (value['browser'] !== undefined) {
    if (!isRecord(value['browser'])) {
      errors.push('report.browser must be an object when present');
    } else {
      if (!isNonEmptyString(value['browser']['path'])) errors.push('report.browser.path must be a non-empty string');
      if (!isNonEmptyString(value['browser']['version'])) {
        errors.push('report.browser.version must be a non-empty string');
      }
    }
  } else if (value['ok'] === true) {
    errors.push('report.browser must be present when ok is true');
  }
  if (value['headless'] !== undefined && typeof value['headless'] !== 'boolean') {
    errors.push('report.headless must be boolean when present');
  }
  if (!Array.isArray(value['diagnostics'])) {
    errors.push('report.diagnostics must be an array');
  } else if (value['ok'] === true && value['diagnostics'].length !== 0) {
    errors.push('report.diagnostics must be empty when ok is true');
  } else if (value['diagnostics'].some((line) => typeof line !== 'string')) {
    errors.push('report.diagnostics must contain strings');
  }
  if (value['checks'] !== undefined) {
    validateCheckList(value['checks'], 'report.checks', errors);
  } else if (value['ok'] === true) {
    errors.push('report.checks must be present when ok is true');
  }
  if (value['page'] !== undefined) {
    const pageErrors = validateEnvironmentDemoPageResult(value['page']);
    for (const error of pageErrors) errors.push(`report.page: ${error}`);
    if (value['ok'] === true && isRecord(value['page']) && value['page']['ok'] !== true) {
      errors.push('report.ok is true but report.page.ok is not true');
    }
  } else if (value['ok'] === true) {
    errors.push('report.page must be present when ok is true');
  }
  if (value['presets'] !== undefined) {
    const entries = validatePresets(value['presets'], 'report.presets', value['ok'] === true, errors);
    if (value['ok'] === true) validatePresetInvariants(entries, 'report.presets', errors);
  } else if (value['ok'] === true) {
    errors.push('report.presets must be present when ok is true');
  }
  if (value['presetDifferences'] !== undefined) {
    validatePresetDifferences(value['presetDifferences'], 'report.presetDifferences', value['ok'] === true, errors);
  } else if (value['ok'] === true) {
    errors.push('report.presetDifferences must be present when ok is true');
  }
  if (value['transition'] !== undefined && value['transition'] !== null) {
    validateTransition(value['transition'], 'report.transition', value['ok'] === true, errors);
  } else if (value['ok'] === true) {
    errors.push('report.transition must be present when ok is true');
  }
  if (value['profile'] !== undefined && value['profile'] !== null) {
    validateProfile(value['profile'], 'report.profile', value['ok'] === true, errors);
  } else if (value['ok'] === true) {
    errors.push('report.profile must be present when ok is true');
  }
  if (value['summary'] !== undefined) {
    if (!isRecord(value['summary'])) {
      errors.push('report.summary must be an object when present');
    } else if (value['ok'] === true) {
      const summary = value['summary'];
      if (!isPositiveInteger(summary['presetCount'])) {
        errors.push('report.summary.presetCount must be a positive integer');
      }
      if (!isNonNegativeInteger(summary['checksPassed']) || !isPositiveInteger(summary['checksTotal'])) {
        errors.push('report.summary checks counts must be integers');
      } else if (Array.isArray(value['checks']) && summary['checksTotal'] !== value['checks'].length) {
        errors.push('report.summary.checksTotal must equal report.checks.length');
      }
      if (summary['presetsPassed'] !== EXPECTED_PRESET_NAMES.length) {
        errors.push('report.summary.presetsPassed must be 5 when ok is true');
      }
    }
  } else if (value['ok'] === true) {
    errors.push('report.summary must be present when ok is true');
  }
  if (value['shaderArtifacts'] !== undefined) {
    const artifacts = value['shaderArtifacts'];
    if (!isRecord(artifacts)) {
      errors.push('report.shaderArtifacts must be an object when present');
    } else {
      if (typeof artifacts['allPresent'] !== 'boolean') {
        errors.push('report.shaderArtifacts.allPresent must be boolean');
      } else if (value['ok'] === true && artifacts['allPresent'] !== true) {
        errors.push('report.shaderArtifacts.allPresent must be true when ok is true');
      }
      if (!Array.isArray(artifacts['files']) || artifacts['files'].length === 0) {
        errors.push('report.shaderArtifacts.files must be a non-empty array');
      }
      if (!isRecord(artifacts['shaders'])) {
        errors.push('report.shaderArtifacts.shaders must be an object');
      }
    }
  } else if (value['ok'] === true) {
    errors.push('report.shaderArtifacts must be present when ok is true');
  }
  if (value['pageDiagnostics'] !== undefined && !isRecord(value['pageDiagnostics'])) {
    errors.push('report.pageDiagnostics must be an object when present');
  }
  if (value['ok'] === true) {
    for (const field of ['browser', 'checks', 'presets', 'presetDifferences', 'transition', 'profile', 'summary', 'diagnostics', 'page']) {
      if (value[field] === undefined) errors.push(`report.ok is true but report.${field} is missing`);
    }
    if (isRecord(value['pageDiagnostics']) && value['pageDiagnostics']['wgslAssetHashMatch'] !== true) {
      errors.push('report.pageDiagnostics.wgslAssetHashMatch must be true when ok is true');
    }
  }
  if (typeof value['exitCode'] === 'number' && typeof value['ok'] === 'boolean' && value['exitCode'] !== (value['ok'] ? 0 : 1)) {
    if (value['exitCode'] !== 0 && value['exitCode'] !== 1) {
      errors.push('report.exitCode must be 0 or 1');
    }
  }
  return errors;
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
  const validationErrors = validateEnvironmentDemoReport(report);
  if (validationErrors.length > 0) {
    fail(`validation failed:\n  - ${validationErrors.join('\n  - ')}`, stderr, stdout);
  }
  if (isRecord(report) && isRecord(report['page'])) {
    const pageErrors = validateEnvironmentDemoPageResult(report['page']);
    if (pageErrors.length > 0) {
      fail(`page validation failed:\n  - ${pageErrors.join('\n  - ')}`, stderr, stdout);
    }
    if (report['exitCode'] !== exitCode) {
      fail(
        `report.exitCode (${String(report['exitCode'])}) does not match child exit (${exitCode})`,
        stderr,
        stdout,
      );
    }
  }
  const ok = isRecord(report) ? report['ok'] : false;
  console.log(`json ok (ok=${String(ok)}, exit=${exitCode})`);
  return exitCode;
}

if (import.meta.main) {
  process.exit(await main());
}
