/**
 * WebGPU 能力（Capability）与设备限制（Limits）探测（G4a，ADR-0024）。
 *
 * 规则：
 * - Feature Level 由 Capability 集合推导，不由后端名推导；
 * - `probeWebGPUPlatformCapabilities` / `probeWebGPUPlatformLimits` 只返回当前
 *   `WebGPUDeviceLike` 暴露的平台事实，不得直接当作 `GraphicsDevice.caps / limits`；
 * - 设备创建时必须与 `WEBGPU_L0_IMPLEMENTED_CAPABILITIES` /
 *   `WEBGPU_L0_IMPLEMENTED_LIMITS_PROFILE` 求交（`resolveWebGPUDevice*`）；
 * - 不得假定 WebGPU 一定有 MRT / 异步管线编译 / timestamp query / errorScope；
 * - 探测只读 `deviceLike.features` / `deviceLike.limits` 并检查可选方法是否存在，
 *   不创建资源、不修改设备、不轮询全局错误。
 *
 * 规范事实与引擎假设的区分（核验日期 2026-12-16）：
 * - WebGPU 核心基线（平台事实）：`rgba16float` 为可渲染格式（color renderable，无需
 *   feature）；深度纹理可采样（depth texture binding 属核心）；`sampleCount` 合法值为
 *   1 / 4；compute、storage buffer / storage texture、indirect draw 属核心；
 *   `GPUSamplerDescriptor.maxAnisotropy` 合法范围 1..16；仅 WGSL 为 WebGPU 着色器语言；
 * - 可选 feature：`timestamp-query` 仅在 `features` 包含时报告；
 * - 引擎保守映射：见 `probeWebGPUPlatformLimits` 各字段注释与 `WEBGPU_L0_IMPLEMENTED_*`。
 * - 微信小游戏 WebGPU 的 MRT / 异步管线编译 / popErrorScope 限制由适配器如实报告：
 *   limits.maxColorAttachments = 1、省略异步管线方法、省略 push/popErrorScope。
 *   真实宿主值仍待 G4b+ 浏览器 / 真机核验（fake 单测只证明映射与求交，等级 1）。
 */

import { EngineError } from '@ventogame/core';

import type { GraphicsCapabilities, GraphicsLimits, ShaderLanguage } from '../api';
import { intersectGraphicsCapabilities } from '../api/capabilities';
import { hasWebGPUFeature } from './context';
import type { WebGPUDeviceLike, WebGPULimitsLike } from './context';

/** WebGPU 只执行 WGSL；GLSL ES 3.00 变体不携带进 WebGPU 路径（ADR-0008）。 */
const WEBGPU_SHADER_LANGUAGES: readonly ShaderLanguage[] = Object.freeze(['wgsl'] as const);

/** L3 扩展注册表尚未建立：如实返回空数组，不伪造扩展名。 */
const WEBGPU_EXTENSIONS: readonly string[] = Object.freeze([] as const);

/**
 * 引擎侧 `maxBufferSize` 保守默认值（64 MiB）。
 *
 * 与 WebGL2 / Null 的引擎默认上限一致。WebGPU 的 `limits.maxBufferSize` 是平台值
 * （规范默认 256 MiB），探测结果取 `min(平台值, 该引擎上限)`；需要更大 Buffer 的
 * 宿主可在后续切片通过设备选项显式覆盖。
 */
export const WEBGPU_DEFAULT_MAX_BUFFER_SIZE = 64 * 1024 * 1024;

/**
 * 引擎 ABI 的 BindGroup 槽位数默认上限（group index 0..3）。
 *
 * WebGPU `limits.maxBindGroups` 规范默认值为 4；引擎命令流 ABI 也以 4 为上限。
 * 探测结果取 `min(平台值, 该引擎上限)`。
 */
export const WEBGPU_DEFAULT_MAX_BIND_GROUPS = 4;

/**
 * WebGPU 核心 `GPUSamplerDescriptor.maxAnisotropy` 规范允许的最大值。
 *
 * WebGPU 没有对应的 `GPUSupportedLimits` 查询项，但核心规范保证采样器描述允许
 * 1..16；各向异性过滤属核心能力，不依赖额外 feature。
 */
export const WEBGPU_MAX_ANISOTROPY = 16;

/**
 * WebGPU 规范 `GPUSupportedLimits` 默认 limits 值（缺失 / 非法字段的回退表）。
 *
 * 来源：WebGPU 规范 Supported limits 表（默认值）；宿主可报告更高的值，低端实现 /
 * 裁剪环境也可能更低或缺失字段。因此这些只用于回退，绝不能在探测时覆盖设备实际报告值，
 * 也不得用 WebGL2 / OpenGL ES 数值冒充。
 *
 * 注意 `maxColorAttachments` 在能力 / limits 探测中采用更保守的回退（见探测函数）：
 * 缺失或非法时报告 1，不按规范默认 8 虚报 MRT。
 */
export const WEBGPU_SPEC_LIMIT_DEFAULTS: Readonly<Required<WebGPULimitsLike>> = Object.freeze({
  maxTextureDimension2D: 8192,
  maxTextureDimension3D: 2048,
  maxTextureArrayLayers: 256,
  maxBindGroups: 4,
  maxBindingsPerBindGroup: 1000,
  maxVertexAttributes: 16,
  maxVertexBuffers: 8,
  maxVertexBufferArrayStride: 2048,
  maxColorAttachments: 8,
  maxSampledTexturesPerShaderStage: 16,
  maxSamplersPerShaderStage: 16,
  maxUniformBuffersPerShaderStage: 12,
  maxUniformBufferBindingSize: 65536,
  minUniformBufferOffsetAlignment: 256,
  maxStorageBuffersPerShaderStage: 8,
  maxStorageTexturesPerShaderStage: 4,
  maxStorageBufferBindingSize: 128 * 1024 * 1024,
  minStorageBufferOffsetAlignment: 256,
  maxComputeWorkgroupsPerDimension: 65535,
  maxBufferSize: 256 * 1024 * 1024,
});

/**
 * 当前 WebGPU **L0 后端已实现**的能力（不是平台能力）。
 *
 * G4a 只固定 profile：后端实现（G4b）尚未落地，因此这里只承诺 L0 三项；
 * 平台即使探测出 L1 / L2，求交后的设备 caps 仍不得声称未实现的能力。
 * 后续实现 L1 / L2 时再逐项抬升本 profile，不得提前声称。
 */
export const WEBGPU_L0_IMPLEMENTED_CAPABILITIES: GraphicsCapabilities = Object.freeze({
  // L0 基线（WebGPU 核心规范保证）。
  uniformBuffer: true,
  instancing: true,
  nonPowerOfTwoMipmap: true,
  // L1 尚未实现（平台可能支持，但设备仍不得声称）。
  floatRenderTarget: false,
  depthTextureSampling: false,
  msaa: 1,
  mrt: 1,
  // L2 尚未实现。
  compute: false,
  storageBuffer: false,
  storageTexture: false,
  indirectDraw: false,
  timestampQuery: false,
  // 其它：WebGPU 渲染路径的异步管线编译 / errorScope 属后续实现。
  asyncPipelineCompile: false,
  errorScope: false,
  shaderLanguage: Object.freeze(['wgsl'] as const),
  extensions: Object.freeze([] as const),
});

/**
 * WebGPU 后端已实现的 limits profile（与平台探测事实求交，与 caps 同一原则）。
 *
 * 与 `GraphicsLimits` 同形：求交时逐字段取 `min(平台值, profile)`，平台更低时取平台值
 * （不虚报），平台更高时压到 profile（不声称未实现的容量）。当前 profile 只声明 L0
 * 所需 / WebGPU 核心默认基线数值：
 * - maxTextureDimension2D 8192 / maxVertexAttributes 16 / maxVertexBuffers 8 /
 *   maxVertexBufferArrayStride 2048：WebGPU 规范默认 limits；
 * - maxBufferSize 64 MiB：引擎保守上限（与 WebGL2 / Null 默认值一致）；
 * - maxColorAttachments 4：引擎 MRT 上限（L0 caps.mrt=1 仍约束实际渲染目标数）；
 * - maxBindGroups 4：引擎 ABI 上限；
 * - maxTextureImageUnits 16 / maxCombinedTextureImageUnits 32：每阶段采样纹理与引擎
 *   两阶段保守合计值；
 * - maxUniformBufferBindings / maxVertexUniformBlocks / maxFragmentUniformBlocks 12：
 *   WebGPU `maxUniformBuffersPerShaderStage` 规范默认值；
 * - maxUniformBlockSize 65536：WebGPU `maxUniformBufferBindingSize` 规范默认值；
 * - uniformBufferOffsetAlignment 256：WebGPU `minUniformBufferOffsetAlignment` 默认值；
 * - maxAnisotropy 16：WebGPU 核心采样器各向异性上限。
 */
export type WebGPUImplementedLimitsProfile = GraphicsLimits;

export const WEBGPU_L0_IMPLEMENTED_LIMITS_PROFILE: WebGPUImplementedLimitsProfile = Object.freeze({
  maxTextureDimension2D: 8192,
  maxBufferSize: WEBGPU_DEFAULT_MAX_BUFFER_SIZE,
  maxVertexBuffers: 8,
  maxVertexAttributes: 16,
  maxVertexBufferArrayStride: 2048,
  maxColorAttachments: 4,
  maxBindGroups: WEBGPU_DEFAULT_MAX_BIND_GROUPS,
  maxTextureImageUnits: 16,
  maxCombinedTextureImageUnits: 32,
  maxUniformBufferBindings: 12,
  maxUniformBlockSize: 65536,
  maxVertexUniformBlocks: 12,
  maxFragmentUniformBlocks: 12,
  uniformBufferOffsetAlignment: 256,
  maxAnisotropy: WEBGPU_MAX_ANISOTROPY,
});

/**
 * 校验传入的 deviceLike 至少具备结构化的 `features` 与 `limits`。
 *
 * 失败统一抛 `EngineError('INVALID_ARGUMENT')` 并带 hint；不尝试从疑似对象上读取
 * 未知属性，也不回退成"空能力"以避免把非法输入静默当成 L0 设备。
 */
function assertWebGPUDeviceLike(
  device: WebGPUDeviceLike,
  operation: string,
): asserts device is WebGPUDeviceLike {
  const candidate: unknown = device;
  if (candidate === null || typeof candidate !== 'object') {
    throw new EngineError('INVALID_ARGUMENT', `${operation}：deviceLike 必须是结构化对象`, {
      hint: '需要结构化 WebGPUDeviceLike（含 features、limits 与 queue）',
    });
  }
  const record = candidate as { readonly features?: unknown; readonly limits?: unknown };
  const limits = record.limits;
  if (limits === null || typeof limits !== 'object' || Array.isArray(limits)) {
    throw new EngineError('INVALID_ARGUMENT', `${operation}：deviceLike.limits 必须是数值对象`, {
      hint: '需要结构化 WebGPUDeviceLike，limits 为 WebGPULimitsLike 数值表',
    });
  }
  const features = record.features;
  const featuresValid =
    Array.isArray(features) ||
    (features !== null &&
      typeof features === 'object' &&
      typeof (features as { readonly has?: unknown }).has === 'function');
  if (!featuresValid) {
    throw new EngineError(
      'INVALID_ARGUMENT',
      `${operation}：deviceLike.features 必须是特征集合或字符串数组`,
      {
        hint: '需要结构化 WebGPUDeviceLike，features 提供 has(name) 或为 readonly string[]',
      },
    );
  }
}

/** 读取正安全整数 limit；缺失 / 非法 / 非正数回退到调用方给出的规范默认值。 */
function readPositiveLimit(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

/**
 * 读取 `maxColorAttachments` 并映射到引擎 MRT 上限 1..4。
 *
 * 缺失 / 非法 / 非正数一律保守回退 1（不虚报 ≥2）；合法值向下取整后 clamp 到 1..4。
 */
function readColorAttachmentLimit(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) {
    return 1;
  }
  return Math.max(1, Math.min(4, Math.floor(value)));
}

/**
 * 探测 WebGPU **平台**能力集合。
 *
 * ⚠️ 返回值是当前 deviceLike 的 WebGPU 平台事实，**不能直接作为 `GraphicsDevice.caps`**；
 * 设备创建时必须与 `WEBGPU_L0_IMPLEMENTED_CAPABILITIES` 求交。
 *
 * - L0：uniformBuffer / instancing / nonPowerOfTwoMipmap 为 WebGPU 核心基线，true；
 * - L1：`floatRenderTarget` = true（核心 `rgba16float` 可渲染，无需 feature；引擎是否
 *   实现由求交处理）；`depthTextureSampling` = true（核心深度纹理可采样）；
 *   `msaa` = 4（核心支持 `sampleCount = 4`；当前 limits 无采样数查询项）；
 *   `mrt` ← `clamp(floor(limits.maxColorAttachments ?? 1), 1, 4)`，缺失 / 非法保守 1；
 * - L2：compute / storageBuffer / storageTexture / indirectDraw 为 WebGPU 核心基线 true；
 *   `timestampQuery` 仅当 features 含 `'timestamp-query'`；
 * - 其它：`asyncPipelineCompile` 仅当设备提供 `createRenderPipelineAsync` 或
 *   `createComputePipelineAsync`；`errorScope` 仅当同时提供 `pushErrorScope` 与
 *   `popErrorScope`（不支持的平台适配器应省略方法）；`shaderLanguage` 仅 `['wgsl']`；
 *   `extensions` 为空数组（L3 注册表未建立）。
 *
 * 不修改设备；返回冻结对象。非法 deviceLike 抛 `EngineError('INVALID_ARGUMENT')`。
 */
export function probeWebGPUPlatformCapabilities(device: WebGPUDeviceLike): GraphicsCapabilities {
  assertWebGPUDeviceLike(device, 'probeWebGPUPlatformCapabilities');

  const timestampQuery = hasWebGPUFeature(device.features, 'timestamp-query');
  const asyncPipelineCompile =
    typeof device.createRenderPipelineAsync === 'function' ||
    typeof device.createComputePipelineAsync === 'function';
  const errorScope =
    typeof device.pushErrorScope === 'function' && typeof device.popErrorScope === 'function';

  const caps: GraphicsCapabilities = {
    // L0：WebGPU 核心规范基线。
    uniformBuffer: true,
    instancing: true,
    nonPowerOfTwoMipmap: true,
    // L1：WebGPU 核心平台事实；引擎实现状态由 implemented profile 表达。
    floatRenderTarget: true,
    depthTextureSampling: true,
    msaa: 4,
    mrt: readColorAttachmentLimit(device.limits.maxColorAttachments),
    // L2：WebGPU 核心基线；可选 feature 单独判定。
    compute: true,
    storageBuffer: true,
    storageTexture: true,
    indirectDraw: true,
    timestampQuery,
    // 其它。
    asyncPipelineCompile,
    errorScope,
    shaderLanguage: WEBGPU_SHADER_LANGUAGES,
    // L3：扩展注册表未建立。
    extensions: WEBGPU_EXTENSIONS,
  };
  return Object.freeze(caps);
}

/**
 * 探测 WebGPU 的**平台**设备限制。
 *
 * 只从 `deviceLike.limits` 读取并对缺失 / 非法 / 非正数按 WebGPU 规范默认值回退；
 * 不使用 WebGL2 / OpenGL ES 上限冒充。
 *
 * 字段映射与保守规则：
 * - `maxTextureDimension2D` ← `limits.maxTextureDimension2D`（回退 8192）；
 * - `maxBufferSize` ← `min(limits.maxBufferSize, 64 MiB)`（规范默认 256 MiB 回退；
 *   与引擎上限取 min，与 WebGL2 / Null 引擎保守值一致）；
 * - `maxVertexBuffers` ← `limits.maxVertexBuffers`（回退 8）；
 * - `maxVertexAttributes` ← `limits.maxVertexAttributes`（回退 16）；
 * - `maxVertexBufferArrayStride` ← `limits.maxVertexBufferArrayStride`（回退 2048）；
 * - `maxColorAttachments` ← `clamp(floor(limits.maxColorAttachments ?? 1), 1, 4)`
 *   （缺失 / 非法保守 1；合法值 clamp 到引擎 MRT 上限 4）；
 * - `maxBindGroups` ← `min(limits.maxBindGroups, 4)`（回退 4；引擎 ABI 上限 4）；
 * - `maxTextureImageUnits` ← `limits.maxSampledTexturesPerShaderStage`（每阶段保守值，回退 16）；
 * - `maxCombinedTextureImageUnits` ← `maxTextureImageUnits * 2`（WebGPU 无 combined 限制，
 *   这是引擎两阶段保守映射，规范默认对应 32）；
 * - `maxUniformBufferBindings` / `maxVertexUniformBlocks` / `maxFragmentUniformBlocks`
 *   ← `limits.maxUniformBuffersPerShaderStage`（WebGPU 按阶段限制，无独立 vertex/fragment
 *   或总绑定查询；用每阶段值作保守映射，回退 12）；
 * - `maxUniformBlockSize` ← `limits.maxUniformBufferBindingSize`（回退 65536）；
 * - `uniformBufferOffsetAlignment` ← `limits.minUniformBufferOffsetAlignment`（回退 256）；
 * - `maxAnisotropy` = 16（WebGPU 核心采样器 `maxAnisotropy` 合法上限；无 limits 查询项）。
 *
 * 不修改设备；返回冻结对象。非法 deviceLike 抛 `EngineError('INVALID_ARGUMENT')`。
 */
export function probeWebGPUPlatformLimits(device: WebGPUDeviceLike): GraphicsLimits {
  assertWebGPUDeviceLike(device, 'probeWebGPUPlatformLimits');
  const limits = device.limits;

  const maxTextureDimension2D = readPositiveLimit(
    limits.maxTextureDimension2D,
    WEBGPU_SPEC_LIMIT_DEFAULTS.maxTextureDimension2D,
  );
  const maxVertexBuffers = readPositiveLimit(
    limits.maxVertexBuffers,
    WEBGPU_SPEC_LIMIT_DEFAULTS.maxVertexBuffers,
  );
  const maxVertexAttributes = readPositiveLimit(
    limits.maxVertexAttributes,
    WEBGPU_SPEC_LIMIT_DEFAULTS.maxVertexAttributes,
  );
  const maxVertexBufferArrayStride = readPositiveLimit(
    limits.maxVertexBufferArrayStride,
    WEBGPU_SPEC_LIMIT_DEFAULTS.maxVertexBufferArrayStride,
  );
  const maxColorAttachments = readColorAttachmentLimit(limits.maxColorAttachments);
  const maxBindGroups = Math.min(
    readPositiveLimit(limits.maxBindGroups, WEBGPU_SPEC_LIMIT_DEFAULTS.maxBindGroups),
    WEBGPU_DEFAULT_MAX_BIND_GROUPS,
  );
  const maxSampledTextures = readPositiveLimit(
    limits.maxSampledTexturesPerShaderStage,
    WEBGPU_SPEC_LIMIT_DEFAULTS.maxSampledTexturesPerShaderStage,
  );
  const maxUniformBuffers = readPositiveLimit(
    limits.maxUniformBuffersPerShaderStage,
    WEBGPU_SPEC_LIMIT_DEFAULTS.maxUniformBuffersPerShaderStage,
  );
  const maxUniformBufferBindingSize = readPositiveLimit(
    limits.maxUniformBufferBindingSize,
    WEBGPU_SPEC_LIMIT_DEFAULTS.maxUniformBufferBindingSize,
  );
  const uniformBufferOffsetAlignment = readPositiveLimit(
    limits.minUniformBufferOffsetAlignment,
    WEBGPU_SPEC_LIMIT_DEFAULTS.minUniformBufferOffsetAlignment,
  );
  const platformMaxBufferSize = readPositiveLimit(
    limits.maxBufferSize,
    WEBGPU_SPEC_LIMIT_DEFAULTS.maxBufferSize,
  );
  const maxBufferSize = Math.min(platformMaxBufferSize, WEBGPU_DEFAULT_MAX_BUFFER_SIZE);

  const resolved: GraphicsLimits = {
    maxTextureDimension2D,
    maxBufferSize,
    maxVertexBuffers,
    maxVertexAttributes,
    maxVertexBufferArrayStride,
    maxColorAttachments,
    maxBindGroups,
    maxTextureImageUnits: maxSampledTextures,
    maxCombinedTextureImageUnits: Math.min(Number.MAX_SAFE_INTEGER, maxSampledTextures * 2),
    maxUniformBufferBindings: maxUniformBuffers,
    maxUniformBlockSize: maxUniformBufferBindingSize,
    maxVertexUniformBlocks: maxUniformBuffers,
    maxFragmentUniformBlocks: maxUniformBuffers,
    uniformBufferOffsetAlignment,
    maxAnisotropy: WEBGPU_MAX_ANISOTROPY,
  };
  return Object.freeze(resolved);
}

/**
 * 计算 WebGPU 设备的真实 Capability：平台探测结果 ∩ 后端已实现能力。
 *
 * `implemented` 默认为 `WEBGPU_L0_IMPLEMENTED_CAPABILITIES`；后续切片 / 测试可传入更高的
 * 已实现 profile。**绝不能**直接把 `probeWebGPUPlatformCapabilities` 的返回值当作
 * `GraphicsDevice.caps`（那会把平台 L1 / L2 虚报成设备能力）。
 */
export function resolveWebGPUDeviceCapabilities(
  platformCaps: GraphicsCapabilities,
  implemented: GraphicsCapabilities = WEBGPU_L0_IMPLEMENTED_CAPABILITIES,
): GraphicsCapabilities {
  return intersectGraphicsCapabilities(platformCaps, implemented);
}

/** 求交单个 limits 字段：双方非法时保守回退 1，避免产生 NaN / 负数。 */
function intersectLimit(platformValue: number, implementedValue: number): number {
  const platform = readPositiveLimit(platformValue, 1);
  const implemented = readPositiveLimit(implementedValue, 1);
  return Math.min(platform, implemented);
}

/**
 * 计算 WebGPU 设备的 limits：平台探测事实 ∩ 后端已实现 profile。
 *
 * 与 `resolveWebGPUDeviceCapabilities` / `resolveWebGL2DeviceLimits` 同一原则：
 * 逐字段取 `min(平台值, profile)`；平台更低时保留平台值（不虚报），平台更高时压到
 * profile。非法字段保守回退 1。返回新冻结对象，不修改两个入参。
 */
export function resolveWebGPUDeviceLimits(
  platformLimits: GraphicsLimits,
  implemented: WebGPUImplementedLimitsProfile = WEBGPU_L0_IMPLEMENTED_LIMITS_PROFILE,
): GraphicsLimits {
  const resolved: GraphicsLimits = {
    maxTextureDimension2D: intersectLimit(
      platformLimits.maxTextureDimension2D,
      implemented.maxTextureDimension2D,
    ),
    maxBufferSize: intersectLimit(platformLimits.maxBufferSize, implemented.maxBufferSize),
    maxVertexBuffers: intersectLimit(platformLimits.maxVertexBuffers, implemented.maxVertexBuffers),
    maxVertexAttributes: intersectLimit(
      platformLimits.maxVertexAttributes,
      implemented.maxVertexAttributes,
    ),
    maxVertexBufferArrayStride: intersectLimit(
      platformLimits.maxVertexBufferArrayStride,
      implemented.maxVertexBufferArrayStride,
    ),
    maxColorAttachments: intersectLimit(
      platformLimits.maxColorAttachments,
      implemented.maxColorAttachments,
    ),
    maxBindGroups: intersectLimit(platformLimits.maxBindGroups, implemented.maxBindGroups),
    maxTextureImageUnits: intersectLimit(
      platformLimits.maxTextureImageUnits,
      implemented.maxTextureImageUnits,
    ),
    maxCombinedTextureImageUnits: intersectLimit(
      platformLimits.maxCombinedTextureImageUnits,
      implemented.maxCombinedTextureImageUnits,
    ),
    maxUniformBufferBindings: intersectLimit(
      platformLimits.maxUniformBufferBindings,
      implemented.maxUniformBufferBindings,
    ),
    maxUniformBlockSize: intersectLimit(
      platformLimits.maxUniformBlockSize,
      implemented.maxUniformBlockSize,
    ),
    maxVertexUniformBlocks: intersectLimit(
      platformLimits.maxVertexUniformBlocks,
      implemented.maxVertexUniformBlocks,
    ),
    maxFragmentUniformBlocks: intersectLimit(
      platformLimits.maxFragmentUniformBlocks,
      implemented.maxFragmentUniformBlocks,
    ),
    uniformBufferOffsetAlignment: intersectLimit(
      platformLimits.uniformBufferOffsetAlignment,
      implemented.uniformBufferOffsetAlignment,
    ),
    maxAnisotropy: intersectLimit(platformLimits.maxAnisotropy, implemented.maxAnisotropy),
  };
  return Object.freeze(resolved);
}
