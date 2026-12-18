#!/usr/bin/env bun
/**
 * Validation helpers + --json stdout contract self-check for the WebGPU 2D Demo spike.
 *
 * `validateWebGPU2DDemoResult` / `validateWebGPU2DDemoReport` are pure functions exported
 * for the static contract tests (no Chrome launch). Running this file directly spawns run.ts
 * with --json and verifies stdout is exactly one JSON object whose ok/exitCode agree with the
 * child exit code and page checks.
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

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isNonNegativeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isRgbaTuple(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length === 4 &&
    value.every(
      (channel) =>
        typeof channel === 'number' &&
        Number.isInteger(channel) &&
        channel >= 0 &&
        channel <= 255,
    )
  );
}

function validateMipmapWgslInfo(
  value: unknown,
  prefix: string,
  requirePassed: boolean,
  errors: string[],
): void {
  if (!isRecord(value)) {
    errors.push(`${prefix} must be an object`);
    return;
  }
  if (typeof value['source'] !== 'string') errors.push(`${prefix}.source must be a string`);
  if (typeof value['define'] !== 'string') errors.push(`${prefix}.define must be a string`);
  if (typeof value['injected'] !== 'boolean') errors.push(`${prefix}.injected must be boolean`);
  if (!isNonNegativeInteger(value['bytes'])) errors.push(`${prefix}.bytes must be a non-negative integer`);
  if (!isNonNegativeInteger(value['charLength'])) {
    errors.push(`${prefix}.charLength must be a non-negative integer`);
  }
  if (typeof value['hash'] !== 'string') errors.push(`${prefix}.hash must be a string`);
  if (typeof value['hasVertexEntryPoint'] !== 'boolean') {
    errors.push(`${prefix}.hasVertexEntryPoint must be boolean`);
  }
  if (typeof value['hasFragmentEntryPoint'] !== 'boolean') {
    errors.push(`${prefix}.hasFragmentEntryPoint must be boolean`);
  }
  if (requirePassed) {
    if (value['source'] !== 'assets/shaders/mipmap-blit.wgsl') {
      errors.push(`${prefix}.source must be "assets/shaders/mipmap-blit.wgsl" when ok is true`);
    }
    if (value['define'] !== '__VENTO_MIPMAP_BLIT_WGSL__') {
      errors.push(`${prefix}.define must be "__VENTO_MIPMAP_BLIT_WGSL__" when ok is true`);
    }
    if (value['injected'] !== true) errors.push(`${prefix}.injected must be true when ok is true`);
    if (!isPositiveInteger(value['bytes'])) errors.push(`${prefix}.bytes must be positive when ok is true`);
    if (!isNonEmptyString(value['hash'])) errors.push(`${prefix}.hash must be non-empty when ok is true`);
    if (value['hasVertexEntryPoint'] !== true || value['hasFragmentEntryPoint'] !== true) {
      errors.push(`${prefix} must record vertex + fragment entry point presence when ok is true`);
    }
  }
}

function validateMipmap(
  value: unknown,
  prefix: string,
  requirePassed: boolean,
  errors: string[],
): void {
  if (!isRecord(value)) {
    errors.push(`${prefix} must be an object`);
    return;
  }
  if (!(value['error'] === null || typeof value['error'] === 'string')) {
    errors.push(`${prefix}.error must be null or a string`);
  }
  if (requirePassed && value['error'] !== null) {
    errors.push(`${prefix}.error must be null when ok is true`);
  }
  validateMipmapWgslInfo(value['wgsl'], `${prefix}.wgsl`, requirePassed, errors);

  const texture = value['texture'];
  if (!isRecord(texture)) {
    errors.push(`${prefix}.texture must be an object`);
  } else {
    if (texture['width'] !== 4 || texture['height'] !== 4) {
      errors.push(`${prefix}.texture must be 4x4`);
    }
    if (texture['format'] !== 'rgba8unorm') errors.push(`${prefix}.texture.format must be "rgba8unorm"`);
    if (texture['mipLevelCount'] !== 3) errors.push(`${prefix}.texture.mipLevelCount must be 3`);
    if (!isPositiveInteger(texture['usage'])) errors.push(`${prefix}.texture.usage must be a positive integer`);
    if (!Array.isArray(texture['usageFlags'])) errors.push(`${prefix}.texture.usageFlags must be an array`);
    if (typeof texture['sourceLayout'] !== 'string') errors.push(`${prefix}.texture.sourceLayout must be a string`);
  }

  const pipeline = value['pipeline'];
  if (!isRecord(pipeline)) {
    errors.push(`${prefix}.pipeline must be an object`);
  } else {
    for (const key of ['shaderModule', 'bindGroupLayout', 'pipelineLayout', 'sampler', 'renderPipeline', 'texture']) {
      if (typeof pipeline[key] !== 'boolean') errors.push(`${prefix}.pipeline.${key} must be boolean`);
      else if (requirePassed && pipeline[key] !== true) {
        errors.push(`${prefix}.pipeline.${key} must be true when ok is true`);
      }
    }
    for (const key of ['bindGroups', 'renderPasses', 'commandBuffersSubmitted']) {
      if (!isNonNegativeInteger(pipeline[key])) {
        errors.push(`${prefix}.pipeline.${key} must be a non-negative integer`);
      }
    }
    if (requirePassed) {
      if (pipeline['bindGroups'] !== 2) errors.push(`${prefix}.pipeline.bindGroups must be 2 when ok is true`);
      if (pipeline['renderPasses'] !== 2) errors.push(`${prefix}.pipeline.renderPasses must be 2 when ok is true`);
      if (pipeline['commandBuffersSubmitted'] !== 2) {
        errors.push(`${prefix}.pipeline.commandBuffersSubmitted must be 2 when ok is true`);
      }
    }
  }

  const passes = value['passes'];
  if (!Array.isArray(passes)) {
    errors.push(`${prefix}.passes must be an array`);
  } else if (requirePassed) {
    if (passes.length !== 2) errors.push(`${prefix}.passes must contain 2 mip passes when ok is true`);
    passes.forEach((pass, index) => {
      const passAt = `${prefix}.passes[${index}]`;
      if (!isRecord(pass)) {
        errors.push(`${passAt} must be an object`);
        return;
      }
      if (pass['sourceMip'] !== index || pass['targetMip'] !== index + 1) {
        errors.push(`${passAt} must map mip ${index} -> ${index + 1}`);
      }
      if (pass['drawVertices'] !== 3) errors.push(`${passAt}.drawVertices must be 3`);
      const expectedSize = index === 0 ? 2 : 1;
      if (pass['targetWidth'] !== expectedSize || pass['targetHeight'] !== expectedSize) {
        errors.push(`${passAt} target size must be ${expectedSize}x${expectedSize}`);
      }
    });
  }

  const mip1 = value['mip1'];
  if (!isRecord(mip1)) {
    errors.push(`${prefix}.mip1 must be an object`);
  } else {
    if (mip1['width'] !== 2 || mip1['height'] !== 2) errors.push(`${prefix}.mip1 must be 2x2`);
    if (!Array.isArray(mip1['pixels']) || mip1['pixels'].length !== 4) {
      errors.push(`${prefix}.mip1.pixels must contain 4 pixels`);
    } else if (requirePassed) {
      for (let index = 0; index < 4; index += 1) {
        if (!isRgbaTuple(mip1['pixels'][index])) errors.push(`${prefix}.mip1.pixels[${index}] must be RGBA`);
      }
    }
    if (!Array.isArray(mip1['expected']) || mip1['expected'].length !== 4) {
      errors.push(`${prefix}.mip1.expected must contain 4 pixels`);
    }
    if (typeof mip1['matches'] !== 'boolean') errors.push(`${prefix}.mip1.matches must be boolean`);
    else if (requirePassed && mip1['matches'] !== true) {
      errors.push(`${prefix}.mip1.matches must be true when ok is true`);
    }
    if (!(mip1['maxChannelDelta'] === null || isNonNegativeInteger(mip1['maxChannelDelta']))) {
      errors.push(`${prefix}.mip1.maxChannelDelta must be null or a non-negative integer`);
    }
  }

  const mip2 = value['mip2'];
  if (!isRecord(mip2)) {
    errors.push(`${prefix}.mip2 must be an object`);
  } else {
    if (mip2['width'] !== 1 || mip2['height'] !== 1) errors.push(`${prefix}.mip2 must be 1x1`);
    if (requirePassed && !isRgbaTuple(mip2['pixel'])) {
      errors.push(`${prefix}.mip2.pixel must be RGBA when ok is true`);
    }
    if (!isRgbaTuple(mip2['expected'])) errors.push(`${prefix}.mip2.expected must be RGBA`);
    if (typeof mip2['matches'] !== 'boolean') errors.push(`${prefix}.mip2.matches must be boolean`);
    else if (requirePassed && mip2['matches'] !== true) {
      errors.push(`${prefix}.mip2.matches must be true when ok is true`);
    }
    if (!(mip2['maxChannelDelta'] === null || isNonNegativeInteger(mip2['maxChannelDelta']))) {
      errors.push(`${prefix}.mip2.maxChannelDelta must be null or a non-negative integer`);
    }
  }

  if (typeof value['noMirror'] !== 'boolean') errors.push(`${prefix}.noMirror must be boolean`);
  else if (requirePassed && value['noMirror'] !== true) {
    errors.push(`${prefix}.noMirror must be true when ok is true`);
  }

  const readback = value['readback'];
  if (!isRecord(readback)) {
    errors.push(`${prefix}.readback must be an object`);
  } else {
    if (!isPositiveInteger(readback['bytesPerRow'])) {
      errors.push(`${prefix}.readback.bytesPerRow must be a positive integer`);
    }
    if (!isPositiveInteger(readback['stagingBytes'])) {
      errors.push(`${prefix}.readback.stagingBytes must be a positive integer`);
    }
    if (typeof readback['mapped'] !== 'boolean') errors.push(`${prefix}.readback.mapped must be boolean`);
    if (!isNonNegativeInteger(readback['bytes'])) {
      errors.push(`${prefix}.readback.bytes must be a non-negative integer`);
    }
    if (requirePassed) {
      if (readback['bytesPerRow'] !== 256) {
        errors.push(`${prefix}.readback.bytesPerRow must be 256 when ok is true`);
      }
      if (readback['mapped'] !== true) errors.push(`${prefix}.readback.mapped must be true when ok is true`);
      if (readback['bytes'] !== readback['stagingBytes']) {
        errors.push(`${prefix}.readback.bytes must equal stagingBytes when ok is true`);
      }
    }
  }

  const validation = value['validation'];
  if (!isRecord(validation)) {
    errors.push(`${prefix}.validation must be an object`);
  } else {
    if (typeof validation['pushed'] !== 'boolean') errors.push(`${prefix}.validation.pushed must be boolean`);
    if (typeof validation['popped'] !== 'boolean') errors.push(`${prefix}.validation.popped must be boolean`);
    if (!(validation['error'] === null || typeof validation['error'] === 'string')) {
      errors.push(`${prefix}.validation.error must be null or a string`);
    }
    if (!(validation['popError'] === null || typeof validation['popError'] === 'string')) {
      errors.push(`${prefix}.validation.popError must be null or a string`);
    }
    if (requirePassed) {
      if (
        validation['pushed'] !== true ||
        validation['popped'] !== true ||
        validation['error'] !== null ||
        validation['popError'] !== null
      ) {
        errors.push(`${prefix}.validation must be a clean pushed/popped validation scope when ok is true`);
      }
    }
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

function validateComparison(value: unknown, prefix: string, errors: string[]): void {
  if (!isRecord(value)) {
    errors.push(`${prefix} must be an object`);
    return;
  }
  if (typeof value['passed'] !== 'boolean') errors.push(`${prefix}.passed must be boolean`);
  if (typeof value['dimensionsMatch'] !== 'boolean') {
    errors.push(`${prefix}.dimensionsMatch must be boolean`);
  }
  if (!isPositiveInteger(value['width']) || !isPositiveInteger(value['height'])) {
    errors.push(`${prefix}.width / height must be positive integers`);
  }
  if (!isNonNegativeInteger(value['mismatchPixels'])) {
    errors.push(`${prefix}.mismatchPixels must be a non-negative integer`);
  }
  if (!(value['maxChannelDelta'] === null || isNonNegativeInteger(value['maxChannelDelta']))) {
    errors.push(`${prefix}.maxChannelDelta must be null or a non-negative integer`);
  }
  if (!isNonEmptyString(value['actualHash'])) errors.push(`${prefix}.actualHash must be a non-empty string`);
  if (!isNonEmptyString(value['expectedHash'])) errors.push(`${prefix}.expectedHash must be a non-empty string`);
  if (typeof value['hashesMatch'] !== 'boolean') errors.push(`${prefix}.hashesMatch must be boolean`);
  if (value['passed'] === true && value['mismatchPixels'] !== 0) {
    errors.push(`${prefix}.passed is true but mismatchPixels is ${String(value['mismatchPixels'])}`);
  }
  if (value['hashesMatch'] === true && value['actualHash'] !== value['expectedHash']) {
    errors.push(`${prefix}.hashesMatch is true but actualHash and expectedHash differ`);
  }
}

function validateGolden(value: unknown, prefix: string, requirePassed: boolean, errors: string[]): void {
  if (!isRecord(value)) {
    errors.push(`${prefix} must be an object`);
    return;
  }
  if (typeof value['passed'] !== 'boolean') errors.push(`${prefix}.passed must be boolean`);
  if (typeof value['dimensionsMatch'] !== 'boolean') errors.push(`${prefix}.dimensionsMatch must be boolean`);
  if (!isNonNegativeInteger(value['mismatchPixels'])) {
    errors.push(`${prefix}.mismatchPixels must be a non-negative integer`);
  }
  if (!(value['maxChannelDelta'] === null || isNonNegativeInteger(value['maxChannelDelta']))) {
    errors.push(`${prefix}.maxChannelDelta must be null or a non-negative integer`);
  }
  if (!isNonNegativeInteger(value['tolerance'])) {
    errors.push(`${prefix}.tolerance must be a non-negative integer`);
  }
  if (requirePassed) {
    if (value['passed'] !== true) errors.push(`${prefix}.passed must be true when ok is true`);
    if (value['dimensionsMatch'] !== true) errors.push(`${prefix}.dimensionsMatch must be true when ok is true`);
    if (value['mismatchPixels'] !== 0) errors.push(`${prefix}.mismatchPixels must be 0 when ok is true`);
    if (value['maxChannelDelta'] !== 0) errors.push(`${prefix}.maxChannelDelta must be 0 when ok is true`);
  }
  const comparisons = value['comparisons'];
  if (!isRecord(comparisons)) {
    errors.push(`${prefix}.comparisons must be an object`);
  } else {
    for (const key of [
      'rt-a-scene.webgpu-vs-webgl2',
      'rt-b-sampled.webgpu-vs-webgl2',
      'rt-a-vs-rt-b.webgpu',
      'rt-a-vs-rt-b.webgl2',
    ]) {
      if (!(key in comparisons)) {
        errors.push(`${prefix}.comparisons.${key} is required`);
      } else {
        validateComparison(comparisons[key], `${prefix}.comparisons.${key}`, errors);
        if (requirePassed && isRecord(comparisons[key])) {
          if (comparisons[key]['passed'] !== true) {
            errors.push(`${prefix}.comparisons.${key}.passed must be true when ok is true`);
          }
          if (comparisons[key]['hashesMatch'] !== true) {
            errors.push(`${prefix}.comparisons.${key}.hashesMatch must be true when ok is true`);
          }
        }
      }
    }
  }
  const hashes = value['hashes'];
  if (!isRecord(hashes)) {
    errors.push(`${prefix}.hashes must be an object`);
  } else {
    for (const key of ['rtAEqual', 'rtBEqual', 'webgpuRtIdentity', 'webgl2RtIdentity']) {
      if (typeof hashes[key] !== 'boolean') errors.push(`${prefix}.hashes.${key} must be boolean`);
      if (requirePassed && hashes[key] !== true) {
        errors.push(`${prefix}.hashes.${key} must be true when ok is true`);
      }
    }
  }
  const scenarios = value['scenarios'];
  if (!isRecord(scenarios)) {
    errors.push(`${prefix}.scenarios must be an object`);
  } else {
    for (const key of ['uploadedTextureSampling', 'renderTargetColorSampling', 'finalOffscreen']) {
      if (!isRecord(scenarios[key]) || typeof scenarios[key]['passed'] !== 'boolean') {
        errors.push(`${prefix}.scenarios.${key}.passed must be boolean`);
      } else if (requirePassed && scenarios[key]['passed'] !== true) {
        errors.push(`${prefix}.scenarios.${key}.passed must be true when ok is true`);
      }
    }
  }
}

function validateScreenshot(value: unknown, prefix: string, requirePassed: boolean, errors: string[]): void {
  if (!isRecord(value)) {
    errors.push(`${prefix} must be an object`);
    return;
  }
  if (!isPositiveInteger(value['bytes'])) errors.push(`${prefix}.bytes must be a positive integer`);
  if (!isPositiveInteger(value['width']) || !isPositiveInteger(value['height'])) {
    errors.push(`${prefix}.width / height must be positive integers`);
  }
  if (typeof value['pngSignatureOk'] !== 'boolean') errors.push(`${prefix}.pngSignatureOk must be boolean`);
  if (!isNonNegativeInteger(value['bitDepth'])) errors.push(`${prefix}.bitDepth must be a non-negative integer`);
  if (!isNonNegativeInteger(value['colorType'])) errors.push(`${prefix}.colorType must be a non-negative integer`);
  if (typeof value['decodedPixelsMatch'] !== 'boolean') {
    errors.push(`${prefix}.decodedPixelsMatch must be boolean`);
  }
  if (!isNonNegativeInteger(value['decodedMismatchPixels'])) {
    errors.push(`${prefix}.decodedMismatchPixels must be a non-negative integer`);
  }
  if (requirePassed) {
    if (value['width'] !== 320 || value['height'] !== 180) {
      errors.push(`${prefix} dimensions must be 320x180 when ok is true`);
    }
    if (value['pngSignatureOk'] !== true) errors.push(`${prefix}.pngSignatureOk must be true when ok is true`);
    if (value['bitDepth'] !== 8 || value['colorType'] !== 6) {
      errors.push(`${prefix}.bitDepth / colorType must be 8 / 6 when ok is true`);
    }
    if (value['decodedPixelsMatch'] !== true || value['decodedMismatchPixels'] !== 0) {
      errors.push(`${prefix} decoded pixels must match readPixels when ok is true`);
    }
  }
  const canvas = value['canvasToDataURL'];
  if (!isRecord(canvas)) {
    errors.push(`${prefix}.canvasToDataURL must be an object`);
  } else {
    if (typeof canvas['attempted'] !== 'boolean') {
      errors.push(`${prefix}.canvasToDataURL.attempted must be boolean`);
    }
    if (typeof canvas['ok'] !== 'boolean') {
      errors.push(`${prefix}.canvasToDataURL.ok must be boolean`);
    }
    if (requirePassed) {
      if (canvas['attempted'] !== true || canvas['ok'] !== true) {
        errors.push(`${prefix}.canvasToDataURL must succeed when ok is true`);
      }
      if (canvas['passed'] !== true || canvas['mismatchPixels'] !== 0) {
        errors.push(`${prefix}.canvasToDataURL must match rtA pixels when ok is true`);
      }
    }
  }
}

function validatePixels(value: unknown, prefix: string, requirePassed: boolean, errors: string[]): void {
  if (!isRecord(value)) {
    errors.push(`${prefix} must be an object`);
    return;
  }
  const samples = value['samples'];
  if (!isRecord(samples)) {
    errors.push(`${prefix}.samples must be an object`);
    return;
  }
  for (const backend of ['webgpu', 'webgl2']) {
    const entry = samples[backend];
    if (!isRecord(entry)) {
      errors.push(`${prefix}.samples.${backend} must be an object`);
      continue;
    }
    if (typeof entry['passed'] !== 'boolean') {
      errors.push(`${prefix}.samples.${backend}.passed must be boolean`);
    }
    if (!isRecord(entry['samples'])) errors.push(`${prefix}.samples.${backend}.samples must be an object`);
    if (!Array.isArray(entry['mismatches'])) {
      errors.push(`${prefix}.samples.${backend}.mismatches must be an array`);
    }
    if (requirePassed && entry['passed'] !== true) {
      errors.push(`${prefix}.samples.${backend}.passed must be true when ok is true`);
    }
  }
}

function validateAdvanced(value: unknown, prefix: string, requirePassed: boolean, errors: string[]): void {
  if (!isRecord(value)) {
    errors.push(`${prefix} must be an object`);
    return;
  }
  for (const key of ['mesh3d', 'builtinProbe']) {
    const entry = value[key];
    if (!isRecord(entry)) {
      errors.push(`${prefix}.${key} must be an object`);
      continue;
    }
    const comparison = entry['comparison'];
    if (!isRecord(comparison)) {
      errors.push(`${prefix}.${key}.comparison must be an object`);
      continue;
    }
    if (typeof comparison['passed'] !== 'boolean') {
      errors.push(`${prefix}.${key}.comparison.passed must be boolean`);
    }
    if (!isNonNegativeInteger(comparison['mismatchPixels'])) {
      errors.push(`${prefix}.${key}.comparison.mismatchPixels must be a non-negative integer`);
    }
    if (!(comparison['maxChannelDelta'] === null || isNonNegativeInteger(comparison['maxChannelDelta']))) {
      errors.push(`${prefix}.${key}.comparison.maxChannelDelta must be null or a non-negative integer`);
    }
    if (requirePassed) {
      if (comparison['passed'] !== true) {
        errors.push(`${prefix}.${key}.comparison.passed must be true when ok is true`);
      }
      if (comparison['mismatchPixels'] !== 0) {
        errors.push(`${prefix}.${key}.comparison.mismatchPixels must be 0 when ok is true`);
      }
      if (comparison['maxChannelDelta'] !== 0) {
        errors.push(`${prefix}.${key}.comparison.maxChannelDelta must be 0 when ok is true`);
      }
    }
  }
  if (!requirePassed) return;
  const builtin = value['builtinProbe'];
  if (!isRecord(builtin)) return;
  if (
    !isNonEmptyString(builtin['webgpu']) ||
    !isNonEmptyString(builtin['webgl2']) ||
    builtin['webgpu'] !== builtin['webgl2']
  ) {
    errors.push(`${prefix}.builtinProbe webgpu/webgl2 hashes must be equal non-empty strings when ok is true`);
  }
  const draw = builtin['draw'];
  if (!isRecord(draw)) {
    errors.push(`${prefix}.builtinProbe.draw must be an object when ok is true`);
  } else {
    for (const field of ['firstIndex', 'baseVertex', 'firstInstance']) {
      if (!isPositiveInteger(draw[field])) {
        errors.push(`${prefix}.builtinProbe.draw.${field} must be a positive integer when ok is true (non-zero offset probe)`);
      }
    }
  }
  const columns = builtin['columns'];
  if (
    !Array.isArray(columns) ||
    columns.length !== 3 ||
    columns.some((column) => !isRgbaTuple(column))
  ) {
    errors.push(`${prefix}.builtinProbe.columns must be 3 RGBA tuples when ok is true`);
  }
}

function validateDiagnostics(value: unknown, prefix: string, requirePassed: boolean, errors: string[]): void {
  if (!isRecord(value)) {
    errors.push(`${prefix} must be an object`);
    return;
  }
  if (!Array.isArray(value['uncapturedErrors'])) {
    errors.push(`${prefix}.uncapturedErrors must be an array`);
  } else if (requirePassed && value['uncapturedErrors'].length !== 0) {
    errors.push(`${prefix}.uncapturedErrors must be empty when ok is true`);
  }
  if (!Array.isArray(value['glErrors'])) {
    errors.push(`${prefix}.glErrors must be an array`);
  } else if (requirePassed && value['glErrors'].length !== 0) {
    errors.push(`${prefix}.glErrors must be empty when ok is true`);
  }
  if (!isRecord(value['errorScope'])) {
    errors.push(`${prefix}.errorScope must be an object`);
  } else if (requirePassed) {
    const scope = value['errorScope'];
    if (scope['pushed'] !== true || scope['popped'] !== true || scope['error'] !== null || scope['popError'] !== null) {
      errors.push(`${prefix}.errorScope must report a clean validation scope when ok is true`);
    }
  }
  if (!isRecord(value['cleanup'])) {
    errors.push(`${prefix}.cleanup must be an object`);
  } else if (requirePassed) {
    const cleanup = value['cleanup'];
    if (!Array.isArray(cleanup['destroyErrors']) || cleanup['destroyErrors'].length !== 0) {
      errors.push(`${prefix}.cleanup.destroyErrors must be empty when ok is true`);
    }
    if (!isPositiveInteger(cleanup['destroyedCount'])) {
      errors.push(`${prefix}.cleanup.destroyedCount must be positive when ok is true`);
    }
    if (cleanup['webgpuBatchDisposed'] !== true || cleanup['webgl2BatchDisposed'] !== true) {
      errors.push(`${prefix}.cleanup batches must be disposed when ok is true`);
    }
  }
  if (!isRecord(value['screenReadbackProbe'])) {
    errors.push(`${prefix}.screenReadbackProbe must be an object`);
  } else if (requirePassed && value['screenReadbackProbe']['attempted'] !== true) {
    errors.push(`${prefix}.screenReadbackProbe.attempted must be true when ok is true`);
  }
}

/**
 * Structural validation of the page result stored in
 * `window.__VENTO_WEB_GPU_DEMO_RESULT__`.
 */
export function validateWebGPU2DDemoResult(value: unknown): ValidationResult {
  const errors: string[] = [];
  if (!isRecord(value)) {
    return { valid: false, errors: [`.page must be an object (got ${describe(value)})`] };
  }
  if (typeof value['ok'] !== 'boolean') errors.push('.page.ok must be boolean');
  if (value['error'] !== undefined && typeof value['error'] !== 'string') {
    errors.push('.page.error must be a string when present');
  }
  validateCheckList(value['checks'], '.page.checks', errors);
  const ok = value['ok'] === true;
  if (value['ok'] === false && !isNonEmptyString(value['error'])) {
    errors.push('.page.ok is false but .page.error is missing');
  }
  if (ok) {
    if (isNonEmptyString(value['error'])) errors.push('.page.ok is true but .page.error is present');
    if (Array.isArray(value['checks'])) {
      const failed = value['checks']
        .filter((check) => isRecord(check) && check['pass'] !== true)
        .map((check) => String((check as Record<string, unknown>)['id'] ?? '?'));
      if (failed.length > 0) {
        errors.push(`.page.ok is true but checks failed: ${failed.join(', ')}`);
      }
    }
    for (const field of ['adapter', 'shader', 'device', 'webgl2', 'frames', 'readback', 'pixels', 'golden', 'screenshot', 'mipmap', 'advanced', 'diagnostics']) {
      if (!isRecord(value[field])) errors.push(`.page.${field} must be an object when ok is true`);
    }
  }
  if (isRecord(value['adapter'])) {
    const adapter = value['adapter'];
    if (adapter['available'] !== true) errors.push('.page.adapter.available must be true');
    if (!isNonEmptyString(adapter['preferredCanvasFormat'])) {
      errors.push('.page.adapter.preferredCanvasFormat must be a non-empty string');
    }
    if (!Array.isArray(adapter['features'])) errors.push('.page.adapter.features must be an array');
    if (!isRecord(adapter['limits'])) errors.push('.page.adapter.limits must be an object');
    if (!isRecord(adapter['canvas'])) {
      errors.push('.page.adapter.canvas must be an object');
    } else if (ok) {
      const canvas = adapter['canvas'];
      if (canvas['width'] !== 320 || canvas['height'] !== 180) {
        errors.push('.page.adapter.canvas must be 320x180 when ok is true');
      }
      if (canvas['format'] !== 'rgba8unorm') {
        errors.push('.page.adapter.canvas.format must be "rgba8unorm" when ok is true');
      }
      if (canvas['alphaMode'] !== 'opaque') {
        errors.push('.page.adapter.canvas.alphaMode must be "opaque" when ok is true');
      }
      if (!Array.isArray(canvas['usageFlags']) || !canvas['usageFlags'].includes('COPY_SRC')) {
        errors.push('.page.adapter.canvas.usageFlags must include COPY_SRC when ok is true');
      }
    }
  } else if (ok) {
    errors.push('.page.adapter must be an object when ok is true');
  }
  if (isRecord(value['shader'])) {
    const shader = value['shader'];
    if (!isRecord(shader['wgsl']) || !isRecord(shader['glsl'])) {
      errors.push('.page.shader must contain wgsl and glsl objects');
    } else if (ok) {
      const wgsl = shader['wgsl'];
      if (!isPositiveInteger(wgsl['bytes'])) errors.push('.page.shader.wgsl.bytes must be positive');
      if (!isNonEmptyString(wgsl['hash'])) errors.push('.page.shader.wgsl.hash must be non-empty');
      if (wgsl['sharedVertexFragmentSource'] !== true) {
        errors.push('.page.shader.wgsl.sharedVertexFragmentSource must be true');
      }
      if (!Array.isArray(wgsl['entryPoints']) || wgsl['entryPoints'].length !== 2) {
        errors.push('.page.shader.wgsl.entryPoints must contain vertex + fragment entry points');
      }
      const glsl = shader['glsl'];
      if (!isPositiveInteger(glsl['vertexBytes']) || !isPositiveInteger(glsl['fragmentBytes'])) {
        errors.push('.page.shader.glsl vertexBytes / fragmentBytes must be positive');
      }
      validateMipmapWgslInfo(shader['mipmapWgsl'], '.page.shader.mipmapWgsl', true, errors);
    }
    if (!isRecord(shader['mipmapWgsl'])) {
      errors.push('.page.shader.mipmapWgsl must be an object when ok is true');
    } else if (!ok) {
      validateMipmapWgslInfo(shader['mipmapWgsl'], '.page.shader.mipmapWgsl', false, errors);
    }
  } else if (ok) {
    errors.push('.page.shader must be an object when ok is true');
  }
  if (isRecord(value['webgl2'])) {
    const webgl2 = value['webgl2'];
    if (!isNonEmptyString(webgl2['renderer']) || !isNonEmptyString(webgl2['version'])) {
      errors.push('.page.webgl2.renderer / version must be non-empty strings');
    }
    if (webgl2['contextLost'] !== false) errors.push('.page.webgl2.contextLost must be false');
  } else if (ok) {
    errors.push('.page.webgl2 must be an object when ok is true');
  }
  if (isRecord(value['frames']) && ok) {
    const frames = value['frames'];
    for (const backend of ['webgpu', 'webgl2']) {
      const snapshot = frames[backend];
      if (!isRecord(snapshot) || !isRecord(snapshot['passStats']) || !isRecord(snapshot['graphReport'])) {
        errors.push(`.page.frames.${backend} must contain passStats and graphReport`);
        continue;
      }
      const executed = snapshot['graphReport']['executed'];
      if (!Array.isArray(executed) || executed.length !== 3) {
        errors.push(`.page.frames.${backend}.graphReport.executed must have 3 passes`);
      }
    }
  }
  if (isRecord(value['readback']) && ok) {
    const readback = value['readback'];
    for (const backend of ['webgpu', 'webgl2']) {
      const entry = readback[backend];
      if (!isRecord(entry)) {
        errors.push(`.page.readback.${backend} must be an object`);
        continue;
      }
      for (const target of ['rtA', 'rtB']) {
        const image = entry[target];
        if (
          !isRecord(image) ||
          image['width'] !== 320 ||
          image['height'] !== 180 ||
          image['bytes'] !== 320 * 180 * 4 ||
          !isNonEmptyString(image['hash'])
        ) {
          errors.push(`.page.readback.${backend}.${target} must describe a 320x180 RGBA8 image with hash`);
        }
      }
    }
  }
  if (value['pixels'] !== undefined || ok) {
    if (!isRecord(value['pixels'])) errors.push('.page.pixels must be an object');
    else validatePixels(value['pixels'], '.page.pixels', ok, errors);
  }
  if (value['golden'] !== undefined || ok) {
    if (!isRecord(value['golden'])) errors.push('.page.golden must be an object');
    else validateGolden(value['golden'], '.page.golden', ok, errors);
  }
  if (value['screenshot'] !== undefined || ok) {
    if (!isRecord(value['screenshot'])) errors.push('.page.screenshot must be an object');
    else validateScreenshot(value['screenshot'], '.page.screenshot', ok, errors);
  }
  if (value['mipmap'] !== undefined || ok) {
    if (!isRecord(value['mipmap'])) errors.push('.page.mipmap must be an object');
    else validateMipmap(value['mipmap'], '.page.mipmap', ok, errors);
  }
  if (value['advanced'] !== undefined || ok) {
    if (!isRecord(value['advanced'])) errors.push('.page.advanced must be an object');
    else validateAdvanced(value['advanced'], '.page.advanced', ok, errors);
  }
  if (value['diagnostics'] !== undefined || ok) {
    if (!isRecord(value['diagnostics'])) errors.push('.page.diagnostics must be an object');
    else validateDiagnostics(value['diagnostics'], '.page.diagnostics', ok, errors);
  }
  return { valid: errors.length === 0, errors };
}

/**
 * Structural validation of the driver's top-level JSON report (`run.ts --json`).
 */
export function validateWebGPU2DDemoReport(value: unknown, exitCode?: number): ValidationResult {
  const errors: string[] = [];
  if (!isRecord(value)) {
    return { valid: false, errors: [`report must be an object (got ${describe(value)})`] };
  }
  if (value['spike'] !== 'web-gpu-demo') {
    errors.push(`report.spike must be "web-gpu-demo" (got ${JSON.stringify(value['spike'])})`);
  }
  if (value['evidenceLevel'] !== 'headless-browser-webgpu') {
    errors.push(
      `report.evidenceLevel must be "headless-browser-webgpu" (got ${JSON.stringify(value['evidenceLevel'])})`,
    );
  }
  if (typeof value['ok'] !== 'boolean') errors.push('report.ok must be boolean');
  if (typeof value['exitCode'] !== 'number' || !Number.isInteger(value['exitCode'])) {
    errors.push('report.exitCode must be an integer');
  }
  if (exitCode !== undefined && value['exitCode'] !== exitCode) {
    errors.push(`report.exitCode (${String(value['exitCode'])}) does not match process exit (${exitCode})`);
  }
  if (typeof value['ok'] === 'boolean' && typeof value['exitCode'] === 'number') {
    if (value['ok'] !== (value['exitCode'] === 0)) {
      errors.push('report.ok must agree with report.exitCode === 0');
    }
  }
  if (value['ok'] === false && !isNonEmptyString(value['error'])) {
    errors.push('failure report must include a string error');
  }
  if (value['headless'] !== undefined && typeof value['headless'] !== 'boolean') {
    errors.push('report.headless must be boolean when present');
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
  }
  if (value['chromeFlags'] !== undefined) {
    if (!Array.isArray(value['chromeFlags']) || value['chromeFlags'].some((flag) => typeof flag !== 'string')) {
      errors.push('report.chromeFlags must be an array of strings when present');
    }
  }
  if (value['pageUrl'] !== undefined && typeof value['pageUrl'] !== 'string') {
    errors.push('report.pageUrl must be a string when present');
  }
  if (value['tempDir'] !== undefined && typeof value['tempDir'] !== 'string') {
    errors.push('report.tempDir must be a string when present');
  }
  if (value['bundleBytes'] !== undefined && !isPositiveInteger(value['bundleBytes'])) {
    errors.push('report.bundleBytes must be a positive integer when present');
  }
  if (value['durationMs'] !== undefined && !isNonNegativeNumber(value['durationMs'])) {
    errors.push('report.durationMs must be a non-negative number when present');
  }
  if (value['shaderArtifacts'] !== undefined) {
    const artifacts = value['shaderArtifacts'];
    if (!isRecord(artifacts)) {
      errors.push('report.shaderArtifacts must be an object when present');
    } else {
      if (typeof artifacts['allPresent'] !== 'boolean') {
        errors.push('report.shaderArtifacts.allPresent must be boolean');
      }
      if (!isRecord(artifacts['wgsl']) || !isNonEmptyString(artifacts['wgsl']['hash'])) {
        errors.push('report.shaderArtifacts.wgsl.hash must be a non-empty string');
      }
      if (
        !isRecord(artifacts['mipmapWgsl']) ||
        !isNonEmptyString(artifacts['mipmapWgsl']['hash']) ||
        !isPositiveInteger(artifacts['mipmapWgsl']['bytes'])
      ) {
        errors.push('report.shaderArtifacts.mipmapWgsl must have positive bytes and non-empty hash');
      }
    }
  }
  if (value['diagnostics'] !== undefined) {
    if (!isRecord(value['diagnostics'])) {
      errors.push('report.diagnostics must be an object when present');
    } else {
      if (!Array.isArray(value['diagnostics']['consoleLines'])) {
        errors.push('report.diagnostics.consoleLines must be an array');
      }
      if (!Array.isArray(value['diagnostics']['exceptions'])) {
        errors.push('report.diagnostics.exceptions must be an array');
      }
      if (
        value['diagnostics']['mipmapWgslAssetHashMatch'] !== undefined &&
        typeof value['diagnostics']['mipmapWgslAssetHashMatch'] !== 'boolean'
      ) {
        errors.push('report.diagnostics.mipmapWgslAssetHashMatch must be boolean when present');
      }
      if (value['ok'] === true && value['diagnostics']['mipmapWgslAssetHashMatch'] !== true) {
        errors.push('report.diagnostics.mipmapWgslAssetHashMatch must be true when ok is true');
      }
    }
  }
  if (value['checks'] !== undefined) validateCheckList(value['checks'], 'report.checks', errors);
  if (value['adapter'] !== undefined && !isRecord(value['adapter'])) {
    errors.push('report.adapter must be an object when present');
  }
  if (value['pixels'] !== undefined && !isRecord(value['pixels'])) {
    errors.push('report.pixels must be an object when present');
  }
  if (value['golden'] !== undefined) {
    if (!isRecord(value['golden'])) errors.push('report.golden must be an object when present');
    else validateGolden(value['golden'], 'report.golden', value['ok'] === true, errors);
  }
  if (value['screenshot'] !== undefined) {
    if (!isRecord(value['screenshot'])) errors.push('report.screenshot must be an object when present');
    else validateScreenshot(value['screenshot'], 'report.screenshot', value['ok'] === true, errors);
  }
  if (value['mipmap'] !== undefined) {
    if (!isRecord(value['mipmap'])) errors.push('report.mipmap must be an object when present');
    else validateMipmap(value['mipmap'], 'report.mipmap', value['ok'] === true, errors);
  }
  if (value['page'] !== undefined) {
    const pageValidation = validateWebGPU2DDemoResult(value['page']);
    errors.push(...pageValidation.errors);
    if (value['ok'] === true && isRecord(value['page']) && value['page']['ok'] !== true) {
      errors.push('report.ok is true but report.page.ok is not true');
    }
  } else if (value['ok'] === true) {
    errors.push('report.ok is true but report.page is missing');
  }
  if (value['ok'] === true) {
    for (const field of [
      'browser',
      'chromeFlags',
      'adapter',
      'checks',
      'pixels',
      'golden',
      'screenshot',
      'mipmap',
      'advanced',
      'bundleBytes',
      'durationMs',
      'diagnostics',
      'page',
    ]) {
      if (value[field] === undefined) errors.push(`report.ok is true but report.${field} is missing`);
    }
    if (isRecord(value['page']) && Array.isArray(value['page']['checks'])) {
      const pageChecks = value['page']['checks'];
      if (Array.isArray(value['checks'])) {
        if (value['checks'].length !== pageChecks.length) {
          errors.push('report.checks must mirror report.page.checks length');
        } else {
          for (let index = 0; index < pageChecks.length; index += 1) {
            const top = value['checks'][index];
            const nested = pageChecks[index];
            if (!isRecord(top) || !isRecord(nested) || top['id'] !== nested['id'] || top['pass'] !== nested['pass']) {
              errors.push(`report.checks[${index}] must mirror report.page.checks[${index}] (id/pass)`);
            }
          }
        }
      }
    } else {
      errors.push('report.ok is true but report.page.checks is missing');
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
  const validation = validateWebGPU2DDemoReport(report, exitCode);
  if (!validation.valid) {
    fail(`validation failed:\n  - ${validation.errors.join('\n  - ')}`, stderr, stdout);
  }
  if (isRecord(report) && isRecord(report['page'])) {
    const pageValidation = validateWebGPU2DDemoResult(report['page']);
    if (!pageValidation.valid) {
      fail(`page validation failed:\n  - ${pageValidation.errors.join('\n  - ')}`, stderr, stdout);
    }
  }
  const ok = isRecord(report) ? report['ok'] : false;
  console.log(`json ok (ok=${String(ok)}, exit=${exitCode})`);
  return exitCode;
}

if (import.meta.main) {
  process.exit(await main());
}
