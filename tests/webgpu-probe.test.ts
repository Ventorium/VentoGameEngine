/**
 * G4a — WebGPU 上下文注入边界与 L0 能力/限制探测测试（ADR-0024）。
 *
 * 覆盖：
 * - `packages/graphics/src/webgpu/**` 静态边界（只依赖 core + 相对模块、DOM-free、
 *   无 `window`/`document`/`navigator`/WebGPU 全局类型名、无手写 GLSL、无渠道名、
 *   不按 backend 分支）；
 * - fake WebGPU 夹具默认值与可配置性；
 * - `probeWebGPUPlatformCapabilities` / `probeWebGPUPlatformLimits` 的映射、保守回退、
 *   可选方法 / feature 判定、非法输入错误与不可变性；
 * - `resolveWebGPUDeviceCapabilities` / `resolveWebGPUDeviceLimits` 的"平台事实 ∩ 已实现
 *   profile"求交、Feature Level 推导与 L0 profile 约束。
 *
 * 证据等级：本文件全部基于 fake 设备，只证明探测映射、求交与错误处理（等级 1）；
 * 真实浏览器 / 真机 WebGPU 验证属 G4b+。
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import * as ts from 'typescript';

import { EngineError } from '@ventogame/core';
import type { EngineErrorCode } from '@ventogame/core';

import {
  deriveFeatureLevel,
  hasBaselineCapabilities,
  L0_CAPABILITIES,
  type GraphicsCapabilities,
  type GraphicsLimits,
} from '../packages/graphics/src/index';
import {
  hasWebGPUFeature,
  probeWebGPUPlatformCapabilities,
  probeWebGPUPlatformLimits,
  resolveWebGPUDeviceCapabilities,
  resolveWebGPUDeviceLimits,
  WEBGPU_DEFAULT_MAX_BIND_GROUPS,
  WEBGPU_DEFAULT_MAX_BUFFER_SIZE,
  WEBGPU_L0_IMPLEMENTED_CAPABILITIES,
  WEBGPU_L0_IMPLEMENTED_LIMITS_PROFILE,
  WEBGPU_MAX_ANISOTROPY,
  WEBGPU_SPEC_LIMIT_DEFAULTS,
  type WebGPUDeviceLike,
  type WebGPUSupportedFeaturesLike,
} from '../packages/graphics/src/webgpu';
import {
  FAKE_WEBGPU_DEFAULT_LIMITS,
  FakeWebGPUDevice,
} from './fixtures/webgpu-fake-device';

const REPO_ROOT = resolve(import.meta.dir, '..');
const GRAPHICS_SRC = join(REPO_ROOT, 'packages', 'graphics', 'src');
const WEBGPU_SRC = join(GRAPHICS_SRC, 'webgpu');

function collectTsFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectTsFiles(full));
    } else if (entry.name.endsWith('.ts')) {
      files.push(full);
    }
  }
  return files.sort();
}

function parseSource(file: string): {
  readonly sourceFile: ts.SourceFile;
  readonly label: string;
  readonly lineOf: (node: ts.Node) => number;
} {
  const text = readFileSync(file, 'utf8');
  const sourceFile = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const label = relative(REPO_ROOT, file);
  const lineOf = (node: ts.Node): number =>
    sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
  return { sourceFile, label, lineOf };
}

function expectEngineError(fn: () => unknown, code: EngineErrorCode): EngineError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(EngineError);
    expect((error as EngineError).code).toBe(code);
    return error as EngineError;
  }
  throw new Error(`期望抛 EngineError(${code})，但没有抛错`);
}

function snapshotDeviceInputs(device: FakeWebGPUDevice): string {
  const features = Array.isArray(device.features)
    ? [...(device.features as readonly string[])]
    : Array.from(device.features as unknown as ReadonlySet<string>);
  return JSON.stringify({ features, limits: { ...device.limits } });
}

function assertPositiveSafeIntegers(limits: GraphicsLimits): void {
  for (const value of Object.values(limits)) {
    expect(Number.isSafeInteger(value)).toBe(true);
    expect(value).toBeGreaterThan(0);
  }
}

describe('webgpu/** 静态边界', () => {
  test('源码只导入 @ventogame/core 与 packages/graphics/src 内的相对模块', () => {
    const files = collectTsFiles(WEBGPU_SRC);
    expect(files.length).toBeGreaterThanOrEqual(3);
    const violations: string[] = [];

    for (const file of files) {
      const { sourceFile, label, lineOf } = parseSource(file);
      const checkSpecifier = (specifier: string, node: ts.Node): void => {
        if (specifier === '@ventogame/core') return;
        if (specifier.startsWith('.')) {
          const resolved = resolve(dirname(file), specifier);
          if (resolved === GRAPHICS_SRC || resolved.startsWith(GRAPHICS_SRC + sep)) return;
          violations.push(`${label}:${lineOf(node)} 相对导入越出 packages/graphics/src：${specifier}`);
          return;
        }
        violations.push(`${label}:${lineOf(node)} 未登记外部依赖：${specifier}`);
      };

      const visit = (node: ts.Node): void => {
        if (
          (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
          node.moduleSpecifier !== undefined &&
          ts.isStringLiteral(node.moduleSpecifier)
        ) {
          checkSpecifier(node.moduleSpecifier.text, node.moduleSpecifier);
        }
        ts.forEachChild(node, visit);
      };
      visit(sourceFile);
    }

    expect(violations).toEqual([]);
  });

  test('不出现 DOM/WebGPU 全局类型、window/document/navigator、平台 API、手写 GLSL、渠道名或 backend 分支', () => {
    const files = collectTsFiles(WEBGPU_SRC);
    expect(files.length).toBeGreaterThanOrEqual(3);
    const forbiddenIdentifiers = new Set([
      'window',
      'document',
      'navigator',
      'requestAnimationFrame',
      'cancelAnimationFrame',
      'GPUDevice',
      'GPUAdapter',
      'GPUQueue',
      'GPUCanvasContext',
      'WebGL2RenderingContext',
      'WebGLRenderingContext',
      'HTMLCanvasElement',
      'OffscreenCanvas',
      'ImageBitmap',
    ]);
    const platformGlobals = new Set(['wx', 'tt', 'document', 'window']);
    const suspiciousCalls = new Set(['getError', 'translate', 'transpile']);
    const channelPattern =
      /\b(wechat|weixin|poki|adsense|crazygames|gamedistribution|yandex|playgama|admob|douyin|bytedance)\b/i;
    const glslPatterns: readonly RegExp[] = [
      /#version\s+300\s+es\b/,
      /\bprecision\s+(?:highp|mediump|lowp)\b/,
    ];
    const violations: string[] = [];

    for (const file of files) {
      const { sourceFile, label, lineOf } = parseSource(file);
      const visit = (node: ts.Node): void => {
        if (ts.isIdentifier(node) && forbiddenIdentifiers.has(node.text)) {
          violations.push(`${label}:${lineOf(node)} 禁止的全局/类型标识符 ${node.text}`);
        }
        if (
          ts.isPropertyAccessExpression(node) &&
          ts.isIdentifier(node.expression) &&
          platformGlobals.has(node.expression.text)
        ) {
          violations.push(`${label}:${lineOf(node)} 平台全局访问 ${node.getText(sourceFile)}`);
        }
        if (ts.isPropertyAccessExpression(node) && node.name.text === 'backend') {
          violations.push(`${label}:${lineOf(node)} 访问 .backend`);
        }
        if (ts.isCallExpression(node)) {
          const callee = node.expression;
          const name = ts.isIdentifier(callee)
            ? callee.text
            : ts.isPropertyAccessExpression(callee)
              ? callee.name.text
              : '';
          if (suspiciousCalls.has(name) || /naga/i.test(name)) {
            violations.push(`${label}:${lineOf(node)} 禁止的调用 ${name}()`);
          }
        }
        if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
          const text = node.text;
          if (channelPattern.test(text)) {
            violations.push(`${label}:${lineOf(node)} 字符串字面量含渠道名：${text.slice(0, 60)}`);
          }
          for (const pattern of glslPatterns) {
            if (pattern.test(text)) {
              violations.push(`${label}:${lineOf(node)} 字符串字面量含手写 GLSL：${text.slice(0, 60)}`);
            }
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sourceFile);
    }

    expect(violations).toEqual([]);
  });
});

describe('G4a — FakeWebGPUDevice 夹具', () => {
  test('默认实现全部必需成员、规范默认 limits、空 features 与可选方法存在', () => {
    const device = new FakeWebGPUDevice();
    expect(typeof device.createBuffer).toBe('function');
    expect(typeof device.createTexture).toBe('function');
    expect(typeof device.createSampler).toBe('function');
    expect(typeof device.createShaderModule).toBe('function');
    expect(typeof device.createBindGroupLayout).toBe('function');
    expect(typeof device.createBindGroup).toBe('function');
    expect(typeof device.createRenderPipeline).toBe('function');
    expect(typeof device.createCommandEncoder).toBe('function');
    expect(typeof device.queue.writeBuffer).toBe('function');
    expect(typeof device.queue.writeTexture).toBe('function');
    expect(typeof device.queue.submit).toBe('function');

    expect(Array.isArray(device.features)).toBe(true);
    expect([...(device.features as readonly string[])]).toEqual([]);
    expect(device.limits).toEqual(FAKE_WEBGPU_DEFAULT_LIMITS);
    expect(FAKE_WEBGPU_DEFAULT_LIMITS).toEqual(WEBGPU_SPEC_LIMIT_DEFAULTS);

    expect(typeof device.createRenderPipelineAsync).toBe('function');
    expect(typeof device.createComputePipelineAsync).toBe('function');
    expect(typeof device.pushErrorScope).toBe('function');
    expect(typeof device.popErrorScope).toBe('function');
  });

  test('开关可移除可选方法；features 支持 Set 并保留形态', () => {
    const noOptional = new FakeWebGPUDevice({ asyncPipelineCompile: false, errorScope: false });
    expect(typeof noOptional.createRenderPipelineAsync).toBe('undefined');
    expect(typeof noOptional.createComputePipelineAsync).toBe('undefined');
    expect(typeof noOptional.pushErrorScope).toBe('undefined');
    expect(typeof noOptional.popErrorScope).toBe('undefined');

    const features = new Set(['timestamp-query']);
    const setDevice = new FakeWebGPUDevice({ features });
    expect(setDevice.features).toBe(features);
    expect(hasWebGPUFeature(setDevice.features, 'timestamp-query')).toBe(true);

    const arrayDevice = new FakeWebGPUDevice({ features: ['timestamp-query'] });
    expect(Array.isArray(arrayDevice.features)).toBe(true);
    expect(Object.isFrozen(arrayDevice.features)).toBe(true);
    expect(hasWebGPUFeature(arrayDevice.features, 'timestamp-query')).toBe(true);
  });

  test('创建方法返回带种类的 opaque 句柄，编码器具备最小方法', async () => {
    const device = new FakeWebGPUDevice();
    const buffer = device.createBuffer({});
    expect(buffer.__webgpuObjectKind).toBe('buffer');
    expect(device.createBuffer({})).not.toBe(buffer);
    expect(device.createTexture({}).__webgpuObjectKind).toBe('texture');
    expect(device.createSampler({}).__webgpuObjectKind).toBe('sampler');
    expect(device.createShaderModule({}).__webgpuObjectKind).toBe('shader-module');
    expect(device.createBindGroupLayout({}).__webgpuObjectKind).toBe('bind-group-layout');
    expect(device.createBindGroup({}).__webgpuObjectKind).toBe('bind-group');
    expect(device.createRenderPipeline({}).__webgpuObjectKind).toBe('render-pipeline');

    const encoder = device.createCommandEncoder();
    expect(encoder.__webgpuObjectKind).toBe('command-encoder');
    const pass = encoder.beginRenderPass({});
    expect(pass.__webgpuObjectKind).toBe('render-pass-encoder');
    pass.end();
    expect(encoder.finish().__webgpuObjectKind).toBe('command-buffer');

    const asyncPipeline = await device.createRenderPipelineAsync?.({});
    expect(asyncPipeline?.__webgpuObjectKind).toBe('render-pipeline');
    const asyncCompute = await device.createComputePipelineAsync?.({});
    expect(asyncCompute?.__webgpuObjectKind).toBe('compute-pipeline');
  });

  test('limits 支持部分覆盖（传 undefined 可模拟字段缺失）', () => {
    const device = new FakeWebGPUDevice({
      limits: { maxTextureDimension2D: 16384, maxColorAttachments: undefined },
    });
    expect(device.limits.maxTextureDimension2D).toBe(16384);
    expect(device.limits.maxColorAttachments).toBeUndefined();
    expect(device.limits.maxVertexAttributes).toBe(FAKE_WEBGPU_DEFAULT_LIMITS.maxVertexAttributes);
    expect(Object.isFrozen(device.limits)).toBe(true);
  });
});

describe('G4a — hasWebGPUFeature', () => {
  test('支持数组与 has() 集合，非法 / 抛错输入保守返回 false', () => {
    expect(hasWebGPUFeature(['timestamp-query'], 'timestamp-query')).toBe(true);
    expect(hasWebGPUFeature(['other'], 'timestamp-query')).toBe(false);
    expect(hasWebGPUFeature(new Set(['timestamp-query']), 'timestamp-query')).toBe(true);
    expect(
      hasWebGPUFeature({ has: (name: string) => name === 'timestamp-query' }, 'timestamp-query'),
    ).toBe(true);
    expect(hasWebGPUFeature(null, 'timestamp-query')).toBe(false);
    expect(hasWebGPUFeature(undefined, 'timestamp-query')).toBe(false);
    expect(
      hasWebGPUFeature(
        { has: () => { throw new Error('feature query failed'); } },
        'timestamp-query',
      ),
    ).toBe(false);
    expect(
      hasWebGPUFeature({} as unknown as WebGPUSupportedFeaturesLike, 'timestamp-query'),
    ).toBe(false);
  });
});

describe('G4a — probeWebGPUPlatformCapabilities', () => {
  test('标准设备：L0/L1/L2 规范基线 + features / 方法探测', () => {
    const device = new FakeWebGPUDevice({ features: ['timestamp-query'] });
    const before = snapshotDeviceInputs(device);
    const caps = probeWebGPUPlatformCapabilities(device);

    expect(caps).toEqual({
      uniformBuffer: true,
      instancing: true,
      nonPowerOfTwoMipmap: true,
      floatRenderTarget: true,
      depthTextureSampling: true,
      msaa: 4,
      mrt: 4,
      compute: true,
      storageBuffer: true,
      storageTexture: true,
      indirectDraw: true,
      timestampQuery: true,
      asyncPipelineCompile: true,
      errorScope: true,
      shaderLanguage: ['wgsl'],
      extensions: [],
    });
    expect(Object.isFrozen(caps)).toBe(true);
    expect(Object.isFrozen(caps.shaderLanguage)).toBe(true);
    expect(Object.isFrozen(caps.extensions)).toBe(true);
    expect(snapshotDeviceInputs(device)).toBe(before);
  });

  test('受限平台（无 MRT / 异步管线 / errorScope / timestamp）：如实报告不虚报', () => {
    const device = new FakeWebGPUDevice({
      features: [],
      limits: { maxColorAttachments: 1 },
      asyncPipelineCompile: false,
      errorScope: false,
    });
    const caps = probeWebGPUPlatformCapabilities(device);

    expect(caps.uniformBuffer).toBe(true);
    expect(caps.instancing).toBe(true);
    expect(caps.nonPowerOfTwoMipmap).toBe(true);
    expect(caps.floatRenderTarget).toBe(true);
    expect(caps.depthTextureSampling).toBe(true);
    expect(caps.msaa).toBe(4);
    expect(caps.mrt).toBe(1);
    expect(caps.compute).toBe(true);
    expect(caps.storageBuffer).toBe(true);
    expect(caps.storageTexture).toBe(true);
    expect(caps.indirectDraw).toBe(true);
    expect(caps.timestampQuery).toBe(false);
    expect(caps.asyncPipelineCompile).toBe(false);
    expect(caps.errorScope).toBe(false);
    expect(caps.shaderLanguage).toEqual(['wgsl']);
    expect(caps.extensions).toEqual([]);
  });

  test('timestampQuery 仅当 features 含 timestamp-query（数组 / Set 形态均支持）', () => {
    expect(
      probeWebGPUPlatformCapabilities(new FakeWebGPUDevice({ features: [] })).timestampQuery,
    ).toBe(false);
    expect(
      probeWebGPUPlatformCapabilities(new FakeWebGPUDevice({ features: ['timestamp-query'] }))
        .timestampQuery,
    ).toBe(true);
    expect(
      probeWebGPUPlatformCapabilities(
        new FakeWebGPUDevice({ features: new Set(['timestamp-query']) }),
      ).timestampQuery,
    ).toBe(true);
    expect(
      probeWebGPUPlatformCapabilities(
        new FakeWebGPUDevice({ features: new Set(['depth-clip-control']) }),
      ).timestampQuery,
    ).toBe(false);
  });

  test('asyncPipelineCompile 取决于渲染 / 计算异步管线方法是否存在（任一）', () => {
    expect(
      probeWebGPUPlatformCapabilities(new FakeWebGPUDevice({ asyncPipelineCompile: false }))
        .asyncPipelineCompile,
    ).toBe(false);
    expect(
      probeWebGPUPlatformCapabilities(
        new FakeWebGPUDevice({ renderPipelineAsync: false, computePipelineAsync: true }),
      ).asyncPipelineCompile,
    ).toBe(true);
    expect(
      probeWebGPUPlatformCapabilities(
        new FakeWebGPUDevice({ renderPipelineAsync: true, computePipelineAsync: false }),
      ).asyncPipelineCompile,
    ).toBe(true);
    expect(
      probeWebGPUPlatformCapabilities(
        new FakeWebGPUDevice({ renderPipelineAsync: false, computePipelineAsync: false }),
      ).asyncPipelineCompile,
    ).toBe(false);
  });

  test('errorScope 取决于 pushErrorScope 与 popErrorScope 是否同时存在', () => {
    expect(
      probeWebGPUPlatformCapabilities(new FakeWebGPUDevice({ errorScope: false })).errorScope,
    ).toBe(false);
    expect(
      probeWebGPUPlatformCapabilities(new FakeWebGPUDevice({ popErrorScope: false })).errorScope,
    ).toBe(false);
    expect(
      probeWebGPUPlatformCapabilities(new FakeWebGPUDevice({ pushErrorScope: false })).errorScope,
    ).toBe(false);
    expect(probeWebGPUPlatformCapabilities(new FakeWebGPUDevice()).errorScope).toBe(true);
  });

  test('mrt 由 maxColorAttachments 映射到 1..4；缺失 / 非法 / 非正保守为 1', () => {
    const cases: readonly (readonly [number | undefined, number])[] = [
      [undefined, 1],
      [0, 1],
      [-2, 1],
      [Number.NaN, 1],
      [Number.POSITIVE_INFINITY, 1],
      [1, 1],
      [2, 2],
      [4, 4],
      [8, 4],
      [3.9, 3],
      [5.5, 4],
    ];
    for (const [value, expected] of cases) {
      const device = new FakeWebGPUDevice({ limits: { maxColorAttachments: value } });
      expect(probeWebGPUPlatformCapabilities(device).mrt).toBe(expected);
    }
  });

  test('非法 deviceLike 抛 INVALID_ARGUMENT（带 hint），不返回伪造能力', () => {
    const invalidInputs: readonly unknown[] = [
      null,
      undefined,
      42,
      'device',
      {},
      { features: [], limits: null },
      { features: [], limits: 42 },
      { features: [], limits: [] },
      { features: [], limits: 'limits' },
      { features: 'timestamp-query', limits: {} },
      { features: {}, limits: {} },
      { features: { has: true }, limits: {} },
      { features: null, limits: {} },
    ];
    for (const input of invalidInputs) {
      const error = expectEngineError(
        () => probeWebGPUPlatformCapabilities(input as WebGPUDeviceLike),
        'INVALID_ARGUMENT',
      );
      expect(error.hint ?? '').toContain('WebGPUDeviceLike');
    }
  });
});

describe('G4a — probeWebGPUPlatformLimits', () => {
  test('规范默认 limits 的完整映射', () => {
    const device = new FakeWebGPUDevice();
    const before = snapshotDeviceInputs(device);
    const limits = probeWebGPUPlatformLimits(device);

    expect(limits).toEqual({
      maxTextureDimension2D: 8192,
      maxBufferSize: 64 * 1024 * 1024,
      maxVertexBuffers: 8,
      maxVertexAttributes: 16,
      maxVertexBufferArrayStride: 2048,
      maxColorAttachments: 4,
      maxBindGroups: 4,
      maxTextureImageUnits: 16,
      maxCombinedTextureImageUnits: 32,
      maxUniformBufferBindings: 12,
      maxUniformBlockSize: 65536,
      maxVertexUniformBlocks: 12,
      maxFragmentUniformBlocks: 12,
      uniformBufferOffsetAlignment: 256,
      maxAnisotropy: 16,
    });
    expect(WEBGPU_DEFAULT_MAX_BUFFER_SIZE).toBe(64 * 1024 * 1024);
    expect(WEBGPU_DEFAULT_MAX_BIND_GROUPS).toBe(4);
    expect(WEBGPU_MAX_ANISOTROPY).toBe(16);
    expect(Object.isFrozen(limits)).toBe(true);
    assertPositiveSafeIntegers(limits);
    expect(snapshotDeviceInputs(device)).toBe(before);
  });

  test('自定义平台 limits 按规则映射与 clamp', () => {
    const device = new FakeWebGPUDevice({
      limits: {
        maxTextureDimension2D: 16384,
        maxBufferSize: 32 * 1024 * 1024,
        maxVertexBuffers: 12,
        maxVertexAttributes: 20,
        maxVertexBufferArrayStride: 4096,
        maxColorAttachments: 6,
        maxBindGroups: 8,
        maxSampledTexturesPerShaderStage: 8,
        maxUniformBuffersPerShaderStage: 6,
        maxUniformBufferBindingSize: 131072,
        minUniformBufferOffsetAlignment: 64,
      },
    });
    expect(probeWebGPUPlatformLimits(device)).toEqual({
      maxTextureDimension2D: 16384,
      maxBufferSize: 32 * 1024 * 1024,
      maxVertexBuffers: 12,
      maxVertexAttributes: 20,
      maxVertexBufferArrayStride: 4096,
      maxColorAttachments: 4,
      maxBindGroups: 4,
      maxTextureImageUnits: 8,
      maxCombinedTextureImageUnits: 16,
      maxUniformBufferBindings: 6,
      maxUniformBlockSize: 131072,
      maxVertexUniformBlocks: 6,
      maxFragmentUniformBlocks: 6,
      uniformBufferOffsetAlignment: 64,
      maxAnisotropy: 16,
    });
  });

  test('maxBufferSize 与引擎上限取 min；maxBindGroups 不超过引擎上限；maxColorAttachments clamp 1..4', () => {
    const high = probeWebGPUPlatformLimits(
      new FakeWebGPUDevice({
        limits: { maxBufferSize: 1024 * 1024 * 1024, maxBindGroups: 8, maxColorAttachments: 8 },
      }),
    );
    expect(high.maxBufferSize).toBe(WEBGPU_DEFAULT_MAX_BUFFER_SIZE);
    expect(high.maxBindGroups).toBe(WEBGPU_DEFAULT_MAX_BIND_GROUPS);
    expect(high.maxColorAttachments).toBe(4);

    const low = probeWebGPUPlatformLimits(
      new FakeWebGPUDevice({
        limits: { maxBufferSize: 16 * 1024 * 1024, maxBindGroups: 2, maxColorAttachments: 1 },
      }),
    );
    expect(low.maxBufferSize).toBe(16 * 1024 * 1024);
    expect(low.maxBindGroups).toBe(2);
    expect(low.maxColorAttachments).toBe(1);

    expect(
      probeWebGPUPlatformLimits(new FakeWebGPUDevice({ limits: { maxColorAttachments: 3 } }))
        .maxColorAttachments,
    ).toBe(3);
  });

  test('缺失 / 非法 / 非正字段回退规范默认值（maxColorAttachments 保守为 1）', () => {
    const device = new FakeWebGPUDevice({
      limits: {
        maxTextureDimension2D: 0,
        maxBufferSize: -5,
        maxVertexBuffers: -1,
        maxVertexAttributes: Number.NaN,
        maxVertexBufferArrayStride: 1.5,
        maxColorAttachments: Number.NaN,
        maxBindGroups: 0,
        maxSampledTexturesPerShaderStage: Number.POSITIVE_INFINITY,
        maxUniformBuffersPerShaderStage: 0,
        maxUniformBufferBindingSize: 0,
        minUniformBufferOffsetAlignment: 0,
      },
    });
    const limits = probeWebGPUPlatformLimits(device);
    expect(limits).toEqual({
      maxTextureDimension2D: WEBGPU_SPEC_LIMIT_DEFAULTS.maxTextureDimension2D,
      maxBufferSize: WEBGPU_DEFAULT_MAX_BUFFER_SIZE,
      maxVertexBuffers: WEBGPU_SPEC_LIMIT_DEFAULTS.maxVertexBuffers,
      maxVertexAttributes: WEBGPU_SPEC_LIMIT_DEFAULTS.maxVertexAttributes,
      maxVertexBufferArrayStride: WEBGPU_SPEC_LIMIT_DEFAULTS.maxVertexBufferArrayStride,
      maxColorAttachments: 1,
      maxBindGroups: WEBGPU_DEFAULT_MAX_BIND_GROUPS,
      maxTextureImageUnits: WEBGPU_SPEC_LIMIT_DEFAULTS.maxSampledTexturesPerShaderStage,
      maxCombinedTextureImageUnits: WEBGPU_SPEC_LIMIT_DEFAULTS.maxSampledTexturesPerShaderStage * 2,
      maxUniformBufferBindings: WEBGPU_SPEC_LIMIT_DEFAULTS.maxUniformBuffersPerShaderStage,
      maxUniformBlockSize: WEBGPU_SPEC_LIMIT_DEFAULTS.maxUniformBufferBindingSize,
      maxVertexUniformBlocks: WEBGPU_SPEC_LIMIT_DEFAULTS.maxUniformBuffersPerShaderStage,
      maxFragmentUniformBlocks: WEBGPU_SPEC_LIMIT_DEFAULTS.maxUniformBuffersPerShaderStage,
      uniformBufferOffsetAlignment: WEBGPU_SPEC_LIMIT_DEFAULTS.minUniformBufferOffsetAlignment,
      maxAnisotropy: WEBGPU_MAX_ANISOTROPY,
    });
    assertPositiveSafeIntegers(limits);
    expect(Object.isFrozen(limits)).toBe(true);
  });

  test('limits 字段全部缺失时按规范默认值回退，且不产生 NaN / 负数', () => {
    const bareDevice = {
      ...new FakeWebGPUDevice(),
      limits: {},
    } as unknown as WebGPUDeviceLike;
    const limits = probeWebGPUPlatformLimits(bareDevice);
    expect(limits).toEqual({
      maxTextureDimension2D: 8192,
      maxBufferSize: 64 * 1024 * 1024,
      maxVertexBuffers: 8,
      maxVertexAttributes: 16,
      maxVertexBufferArrayStride: 2048,
      maxColorAttachments: 1,
      maxBindGroups: 4,
      maxTextureImageUnits: 16,
      maxCombinedTextureImageUnits: 32,
      maxUniformBufferBindings: 12,
      maxUniformBlockSize: 65536,
      maxVertexUniformBlocks: 12,
      maxFragmentUniformBlocks: 12,
      uniformBufferOffsetAlignment: 256,
      maxAnisotropy: 16,
    });
    assertPositiveSafeIntegers(limits);
  });

  test('非法 deviceLike 抛 INVALID_ARGUMENT（带 hint）', () => {
    const invalidInputs: readonly unknown[] = [
      null,
      undefined,
      7,
      {},
      { features: [], limits: undefined },
      { features: [], limits: 0 },
      { features: [], limits: [] },
      { features: 123, limits: {} },
    ];
    for (const input of invalidInputs) {
      const error = expectEngineError(
        () => probeWebGPUPlatformLimits(input as WebGPUDeviceLike),
        'INVALID_ARGUMENT',
      );
      expect(error.hint ?? '').toContain('WebGPUDeviceLike');
    }
  });
});

describe('G4a — WEBGPU_L0_IMPLEMENTED_CAPABILITIES 与能力求交', () => {
  test('L0 profile 只声明 L0 基线，不声称 L1 / L2，shaderLanguage 仅 wgsl', () => {
    const caps = WEBGPU_L0_IMPLEMENTED_CAPABILITIES;
    expect(caps.uniformBuffer).toBe(true);
    expect(caps.instancing).toBe(true);
    expect(caps.nonPowerOfTwoMipmap).toBe(true);
    expect(caps.floatRenderTarget).toBe(false);
    expect(caps.depthTextureSampling).toBe(false);
    expect(caps.msaa).toBe(1);
    expect(caps.mrt).toBe(1);
    expect(caps.compute).toBe(false);
    expect(caps.storageBuffer).toBe(false);
    expect(caps.storageTexture).toBe(false);
    expect(caps.indirectDraw).toBe(false);
    expect(caps.timestampQuery).toBe(false);
    expect(caps.asyncPipelineCompile).toBe(false);
    expect(caps.errorScope).toBe(false);
    expect(caps.shaderLanguage).toEqual(['wgsl']);
    expect(caps.extensions).toEqual([]);
    expect(hasBaselineCapabilities(caps)).toBe(true);
    expect(deriveFeatureLevel(caps)).toBe(0);
    expect(Object.isFrozen(caps)).toBe(true);
    expect(Object.isFrozen(caps.shaderLanguage)).toBe(true);
    expect(Object.isFrozen(caps.extensions)).toBe(true);
  });

  test('平台 L1/L2 能力 ∩ L0 profile → 设备 caps 为 L0、featureLevel 0', () => {
    const platform = probeWebGPUPlatformCapabilities(
      new FakeWebGPUDevice({ features: ['timestamp-query'] }),
    );
    expect(deriveFeatureLevel(platform)).toBe(2);
    const platformBefore = JSON.stringify(platform);
    const resolved = resolveWebGPUDeviceCapabilities(platform);

    expect(resolved).toEqual(WEBGPU_L0_IMPLEMENTED_CAPABILITIES);
    expect(resolved.msaa).toBe(1);
    expect(resolved.mrt).toBe(1);
    expect(resolved.compute).toBe(false);
    expect(resolved.timestampQuery).toBe(false);
    expect(resolved.asyncPipelineCompile).toBe(false);
    expect(resolved.errorScope).toBe(false);
    expect(resolved.shaderLanguage).toEqual(['wgsl']);
    expect(deriveFeatureLevel(resolved)).toBe(0);
    expect(Object.isFrozen(resolved)).toBe(true);
    // 不修改平台探测结果。
    expect(JSON.stringify(platform)).toBe(platformBefore);
  });

  test('L0_CAPABILITIES（含 glsl-es-300）与 L0 profile 求交：shaderLanguage 只剩 wgsl', () => {
    const resolved = resolveWebGPUDeviceCapabilities(L0_CAPABILITIES);
    expect(resolved).toEqual(WEBGPU_L0_IMPLEMENTED_CAPABILITIES);
    expect(resolved.shaderLanguage).toEqual(['wgsl']);
    expect(deriveFeatureLevel(resolved)).toBe(0);
  });

  test('自定义 implemented 开启 L1：boolean AND、msaa/mrt min 与 featureLevel 推导', () => {
    const platform = probeWebGPUPlatformCapabilities(
      new FakeWebGPUDevice({ features: ['timestamp-query'] }),
    );
    const l1Implemented: GraphicsCapabilities = {
      ...WEBGPU_L0_IMPLEMENTED_CAPABILITIES,
      floatRenderTarget: true,
      depthTextureSampling: true,
      msaa: 4,
      mrt: 4,
    };
    const resolved = resolveWebGPUDeviceCapabilities(platform, l1Implemented);
    expect(resolved.floatRenderTarget).toBe(true);
    expect(resolved.depthTextureSampling).toBe(true);
    expect(resolved.msaa).toBe(4);
    expect(resolved.mrt).toBe(4);
    expect(resolved.compute).toBe(false);
    expect(resolved.timestampQuery).toBe(false);
    expect(deriveFeatureLevel(resolved)).toBe(1);

    // 平台 mrt=1（如小游戏）即使 implemented 支持 4，求交后仍为 1 → 不能推到 L1。
    const restricted = probeWebGPUPlatformCapabilities(
      new FakeWebGPUDevice({ limits: { maxColorAttachments: 1 } }),
    );
    const partial = resolveWebGPUDeviceCapabilities(restricted, l1Implemented);
    expect(partial.msaa).toBe(4);
    expect(partial.mrt).toBe(1);
    expect(deriveFeatureLevel(partial)).toBe(0);

    // 平台缺少某项 boolean 时，即使 implemented 开启也为 false。
    const noDepth = { ...platform, depthTextureSampling: false };
    expect(resolveWebGPUDeviceCapabilities(noDepth, l1Implemented).depthTextureSampling).toBe(
      false,
    );
  });

  test('自定义 implemented 开启 L2：compute / storage / indirect / timestamp 逐项求交', () => {
    const platform = probeWebGPUPlatformCapabilities(
      new FakeWebGPUDevice({ features: ['timestamp-query'] }),
    );
    const l2Implemented: GraphicsCapabilities = {
      ...WEBGPU_L0_IMPLEMENTED_CAPABILITIES,
      floatRenderTarget: true,
      depthTextureSampling: true,
      msaa: 4,
      mrt: 4,
      compute: true,
      storageBuffer: true,
      storageTexture: true,
      indirectDraw: true,
      timestampQuery: true,
    };
    const resolved = resolveWebGPUDeviceCapabilities(platform, l2Implemented);
    expect(resolved.compute).toBe(true);
    expect(resolved.storageBuffer).toBe(true);
    expect(resolved.storageTexture).toBe(true);
    expect(resolved.indirectDraw).toBe(true);
    expect(resolved.timestampQuery).toBe(true);
    expect(deriveFeatureLevel(resolved)).toBe(2);

    const platformWithoutTimestamp = probeWebGPUPlatformCapabilities(
      new FakeWebGPUDevice({ features: [] }),
    );
    const noTimestamp = resolveWebGPUDeviceCapabilities(platformWithoutTimestamp, l2Implemented);
    expect(noTimestamp.timestampQuery).toBe(false);
    expect(deriveFeatureLevel(noTimestamp)).toBe(1);

    const platformWithoutCompute = { ...platform, compute: false };
    const noCompute = resolveWebGPUDeviceCapabilities(platformWithoutCompute, l2Implemented);
    expect(noCompute.compute).toBe(false);
    expect(noCompute.storageBuffer).toBe(true);
    expect(deriveFeatureLevel(noCompute)).toBe(1);
  });

  test('shaderLanguage / extensions 取交集并保留 platform 顺序', () => {
    const platform = probeWebGPUPlatformCapabilities(new FakeWebGPUDevice());
    const platformWithBothLangs = {
      ...platform,
      shaderLanguage: ['glsl-es-300', 'wgsl'] as const,
    };
    expect(resolveWebGPUDeviceCapabilities(platformWithBothLangs).shaderLanguage).toEqual([
      'wgsl',
    ]);

    const implementedWithBoth = {
      ...WEBGPU_L0_IMPLEMENTED_CAPABILITIES,
      shaderLanguage: ['glsl-es-300', 'wgsl'] as const,
    };
    expect(resolveWebGPUDeviceCapabilities(platform, implementedWithBoth).shaderLanguage).toEqual([
      'wgsl',
    ]);

    const platformOnlyGlsl = { ...platform, shaderLanguage: ['glsl-es-300'] as const };
    expect(resolveWebGPUDeviceCapabilities(platformOnlyGlsl).shaderLanguage).toEqual([]);

    const platformWithExtensions = { ...platform, extensions: ['a', 'b'] as const };
    expect(resolveWebGPUDeviceCapabilities(platformWithExtensions).extensions).toEqual([]);
    const implementedWithExtensions = {
      ...WEBGPU_L0_IMPLEMENTED_CAPABILITIES,
      extensions: ['b', 'c'] as const,
    };
    expect(
      resolveWebGPUDeviceCapabilities(platformWithExtensions, implementedWithExtensions).extensions,
    ).toEqual(['b']);
    expect(
      deriveFeatureLevel(
        resolveWebGPUDeviceCapabilities(
          { ...platform, extensions: ['b'] as const },
          { ...WEBGPU_L0_IMPLEMENTED_CAPABILITIES, extensions: ['b'] as const },
        ),
      ),
    ).toBe(0);
  });
});

describe('G4a — WEBGPU_L0_IMPLEMENTED_LIMITS_PROFILE 与 limits 求交', () => {
  test('L0 implemented limits profile 所有字段为正安全整数且覆盖全部 GraphicsLimits 字段', () => {
    const limits = WEBGPU_L0_IMPLEMENTED_LIMITS_PROFILE;
    assertPositiveSafeIntegers(limits);
    expect(Object.keys(limits).sort()).toEqual([
      'maxAnisotropy',
      'maxBindGroups',
      'maxBufferSize',
      'maxColorAttachments',
      'maxCombinedTextureImageUnits',
      'maxFragmentUniformBlocks',
      'maxTextureDimension2D',
      'maxTextureImageUnits',
      'maxUniformBlockSize',
      'maxUniformBufferBindings',
      'maxVertexAttributes',
      'maxVertexBufferArrayStride',
      'maxVertexBuffers',
      'maxVertexUniformBlocks',
      'uniformBufferOffsetAlignment',
    ]);
    expect(limits.maxTextureDimension2D).toBe(8192);
    expect(limits.maxBufferSize).toBe(WEBGPU_DEFAULT_MAX_BUFFER_SIZE);
    expect(limits.maxBindGroups).toBe(WEBGPU_DEFAULT_MAX_BIND_GROUPS);
    expect(limits.maxUniformBlockSize).toBe(65536);
    expect(limits.uniformBufferOffsetAlignment).toBe(256);
    expect(limits.maxAnisotropy).toBe(WEBGPU_MAX_ANISOTROPY);
    expect(Object.isFrozen(limits)).toBe(true);
  });

  test('平台高于 profile 时取 profile；平台低于 profile 时保留平台值（逐字段 min）', () => {
    const profile = WEBGPU_L0_IMPLEMENTED_LIMITS_PROFILE;
    const platformHigh = Object.fromEntries(
      Object.entries(profile).map(([key, value]) => [key, value * 2]),
    ) as unknown as GraphicsLimits;
    expect(resolveWebGPUDeviceLimits(platformHigh)).toEqual(profile);

    const platformLow = Object.fromEntries(
      Object.entries(profile).map(([key, value]) => [key, Math.max(1, Math.floor(value / 2))]),
    ) as unknown as GraphicsLimits;
    expect(resolveWebGPUDeviceLimits(platformLow)).toEqual(platformLow);
  });

  test('逐字段混合高 / 低值与自定义 implemented profile', () => {
    const profile = WEBGPU_L0_IMPLEMENTED_LIMITS_PROFILE;
    const platformMixed: GraphicsLimits = {
      ...profile,
      maxTextureDimension2D: 16384,
      maxBufferSize: 16 * 1024 * 1024,
      maxVertexAttributes: 32,
      maxColorAttachments: 2,
      maxBindGroups: 2,
      maxAnisotropy: 32,
      uniformBufferOffsetAlignment: 128,
    };
    const resolved = resolveWebGPUDeviceLimits(platformMixed);
    expect(resolved.maxTextureDimension2D).toBe(8192);
    expect(resolved.maxBufferSize).toBe(16 * 1024 * 1024);
    expect(resolved.maxVertexAttributes).toBe(16);
    expect(resolved.maxColorAttachments).toBe(2);
    expect(resolved.maxBindGroups).toBe(2);
    expect(resolved.maxAnisotropy).toBe(16);
    expect(resolved.uniformBufferOffsetAlignment).toBe(128);

    const customProfile: GraphicsLimits = {
      ...profile,
      maxAnisotropy: 1,
      maxBufferSize: 32 * 1024 * 1024,
      maxColorAttachments: 1,
      maxTextureDimension2D: 4096,
    };
    const capped = resolveWebGPUDeviceLimits(platformMixed, customProfile);
    expect(capped.maxAnisotropy).toBe(1);
    expect(capped.maxBufferSize).toBe(16 * 1024 * 1024);
    expect(capped.maxColorAttachments).toBe(1);
    expect(capped.maxTextureDimension2D).toBe(4096);
    expect(capped.maxBindGroups).toBe(2);
  });

  test('非法字段保守回退为 1，结果冻结、不产生 NaN / 负数、不修改入参', () => {
    const profile = WEBGPU_L0_IMPLEMENTED_LIMITS_PROFILE;
    const broken: GraphicsLimits = {
      ...profile,
      maxTextureDimension2D: Number.NaN,
      maxBindGroups: 0,
      maxColorAttachments: -1,
      maxBufferSize: Number.POSITIVE_INFINITY,
      maxVertexAttributes: 1.5,
    };
    const brokenSnapshot = JSON.stringify(broken);
    const resolved = resolveWebGPUDeviceLimits(broken);
    expect(resolved.maxTextureDimension2D).toBe(1);
    expect(resolved.maxBindGroups).toBe(1);
    expect(resolved.maxColorAttachments).toBe(1);
    expect(resolved.maxBufferSize).toBe(1);
    expect(resolved.maxVertexAttributes).toBe(1);
    expect(resolved.maxTextureImageUnits).toBe(profile.maxTextureImageUnits);
    assertPositiveSafeIntegers(resolved);
    expect(Object.isFrozen(resolved)).toBe(true);
    expect(JSON.stringify(broken)).toBe(brokenSnapshot);

    const invalidImplemented: GraphicsLimits = {
      ...profile,
      maxAnisotropy: Number.NaN,
      maxBindGroups: 0,
      maxUniformBlockSize: -4,
    };
    const capped = resolveWebGPUDeviceLimits(profile, invalidImplemented);
    expect(capped.maxAnisotropy).toBe(1);
    expect(capped.maxBindGroups).toBe(1);
    expect(capped.maxUniformBlockSize).toBe(1);
    assertPositiveSafeIntegers(capped);
    expect(Object.isFrozen(capped)).toBe(true);
  });

  test('probe → resolve 端到端：标准设备与受限设备均得到合法的 L0 limits', () => {
    const standardPlatform = probeWebGPUPlatformLimits(new FakeWebGPUDevice());
    const standard = resolveWebGPUDeviceLimits(standardPlatform);
    expect(standard).toEqual(WEBGPU_L0_IMPLEMENTED_LIMITS_PROFILE);
    expect(Object.isFrozen(standard)).toBe(true);
    assertPositiveSafeIntegers(standard);

    const restrictedPlatform = probeWebGPUPlatformLimits(
      new FakeWebGPUDevice({
        limits: {
          maxTextureDimension2D: 2048,
          maxBufferSize: 8 * 1024 * 1024,
          maxColorAttachments: 1,
          maxBindGroups: 2,
          maxSampledTexturesPerShaderStage: 4,
          maxUniformBuffersPerShaderStage: 4,
          maxUniformBufferBindingSize: 16384,
          minUniformBufferOffsetAlignment: 64,
        },
      }),
    );
    const restricted = resolveWebGPUDeviceLimits(restrictedPlatform);
    expect(restricted.maxTextureDimension2D).toBe(2048);
    expect(restricted.maxBufferSize).toBe(8 * 1024 * 1024);
    expect(restricted.maxColorAttachments).toBe(1);
    expect(restricted.maxBindGroups).toBe(2);
    expect(restricted.maxTextureImageUnits).toBe(4);
    expect(restricted.maxCombinedTextureImageUnits).toBe(8);
    expect(restricted.maxUniformBufferBindings).toBe(4);
    expect(restricted.maxUniformBlockSize).toBe(16384);
    expect(restricted.uniformBufferOffsetAlignment).toBe(64);
    assertPositiveSafeIntegers(restricted);
  });
});
