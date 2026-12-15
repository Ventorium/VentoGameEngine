/**
 * WebGL2 能力（Capability）与设备限制（Limits）探测（G0 / G2a）。
 *
 * 规则（`docs/architecture/07-graphics-abstraction.md` §3）：
 * - Feature Level 由 Capability 集合推导，不由后端名推导；本模块不得用
 *   `L0_CAPABILITIES` 或任何"WebGL2 = 某个级别"的常量表作为 oracle；
 * - 可探测的项必须来自当前 context 的 getParameter / getExtension 结果；
 * - WebGL2 核心规范保证的项按规范如实填写（但不得据此伪造 L1+ 能力）；
 * - 能力缺失必须如实报告，不得为了方便上层而抬高。
 *
 * 除 `getExtension` 按 WebGL 语义启用被测扩展外，探测过程只做查询：不调用 getError
 * （避免消费调用方的错误队列），不写其它 GL 状态。
 * 两个 probe 入口都会先检查 `gl.isContextLost()`；已丢失时抛
 * `EngineError('INVALID_STATE')`，不做任何 getParameter / getExtension。
 *
 * 核验日期：2026-12-15（MAX_* / EXT_color_buffer_float / stride）；
 * 2026-12-16 补充核对 G2a 新增 limits 常量与各向异性扩展常量。
 * 规范：Khronos WebGL 2.0 / OpenGL ES 3.0 / EXT_texture_filter_anisotropic；
 * 本机 headless Chrome 159（SwiftShader）实测：新增 limits 常量值与规范一致，
 * `EXT_texture_filter_anisotropic` 存在且 MAX_TEXTURE_MAX_ANISOTROPY_EXT=16。
 */

import { EngineError } from '@ventogame/core';

import type { GraphicsCapabilities, GraphicsLimits, ShaderLanguage } from '../api';
import { intersectGraphicsCapabilities } from '../api/capabilities';
import {
  EXT_COLOR_BUFFER_FLOAT,
  EXT_TEXTURE_FILTER_ANISOTROPIC,
  MAX_COLOR_ATTACHMENTS,
  MAX_COMBINED_TEXTURE_IMAGE_UNITS,
  MAX_DRAW_BUFFERS,
  MAX_FRAGMENT_UNIFORM_BLOCKS,
  MAX_SAMPLES,
  MAX_TEXTURE_IMAGE_UNITS,
  MAX_TEXTURE_MAX_ANISOTROPY_EXT,
  MAX_TEXTURE_SIZE,
  MAX_UNIFORM_BLOCK_SIZE,
  MAX_UNIFORM_BUFFER_BINDINGS,
  MAX_VERTEX_ATTRIBS,
  MAX_VERTEX_TEXTURE_IMAGE_UNITS,
  MAX_VERTEX_UNIFORM_BLOCKS,
  UNIFORM_BUFFER_OFFSET_ALIGNMENT,
  WEBGL2_MAX_VERTEX_ATTRIB_STRIDE,
  WEBKIT_EXT_TEXTURE_FILTER_ANISOTROPIC,
} from './constants';
import type { WebGL2Context } from './context';

/** WebGL2 只执行 GLSL ES 3.00；WGSL 源只用于 WebGPU 与构建期转译。 */
const WEBGL2_SHADER_LANGUAGES: readonly ShaderLanguage[] = Object.freeze([
  'glsl-es-300',
] as const);

/**
 * L3 扩展注册表尚未建立：`getExtension` 成功只说明浏览器/驱动支持该扩展，
 * 不代表引擎已把它建模成一项扩展能力。因此如实返回空数组，不伪造扩展名。
 */
const WEBGL2_EXTENSIONS: readonly string[] = Object.freeze([]);

/**
 * 引擎侧 `maxBufferSize` 保守默认值（64 MiB）。
 *
 * WebGL2 没有可直接查询“Buffer 总大小上限”的 getParameter（MAX_UNIFORM_BLOCK_SIZE 只是
 * 单个 uniform block 的大小，不是 Buffer 上限）；这个值只是引擎侧保守限制，不是平台能力。
 * 需要更大 Buffer 的宿主由上层通过 `options.maxBufferSize` 显式覆盖。
 */
export const WEBGL2_DEFAULT_MAX_BUFFER_SIZE = 64 * 1024 * 1024;

/**
 * 引擎 ABI 的 BindGroup 槽位数默认上限。
 *
 * WebGL2 没有“绑定组”概念；这是引擎命令流的 ABI 限制（group index 0..3），
 * 不是从 GL 查询到的平台能力。上层可通过 `options.maxBindGroups` 覆盖。
 */
export const WEBGL2_DEFAULT_MAX_BIND_GROUPS = 4;

/**
 * 当前 WebGL2 **L0 后端已实现**的能力（不是平台能力）。
 *
 * 设备创建时 `GraphicsDevice.caps` 必须是
 * `resolveWebGL2DeviceCapabilities(probeWebGL2Capabilities(gl))`，
 * 即平台事实与这份已实现 profile 的交集。当前 L0 后端尚未实现 L1 的
 * float render target / depth texture sampling / MSAA / MRT，因此这里如实为 L0；
 * 后续实现 L1 时再逐项抬升本 profile，不得提前声称。
 */
export const WEBGL2_L0_IMPLEMENTED_CAPABILITIES: GraphicsCapabilities = Object.freeze({
  uniformBuffer: true,
  instancing: true,
  nonPowerOfTwoMipmap: true,
  // L1 尚未实现（平台可能支持，但设备仍不得声称）。
  floatRenderTarget: false,
  depthTextureSampling: false,
  msaa: 1,
  mrt: 1,
  // L2 不在 WebGL2 范围内。
  compute: false,
  storageBuffer: false,
  storageTexture: false,
  indirectDraw: false,
  timestampQuery: false,
  asyncPipelineCompile: false,
  errorScope: false,
  shaderLanguage: Object.freeze(['glsl-es-300'] as const),
  extensions: Object.freeze([] as const),
});

/**
 * 计算 WebGL2 设备的真实 Capability：平台探测结果 ∩ 后端已实现能力。
 *
 * `implemented` 默认为 `WEBGL2_L0_IMPLEMENTED_CAPABILITIES`；测试 / 后续切片可传入
 * 已实现的 L1+ profile。**绝不能**直接把 `probeWebGL2Capabilities` 的返回值当作
 * `GraphicsDevice.caps`（那会把平台 L1 虚报成设备 L1）。
 */
export function resolveWebGL2DeviceCapabilities(
  platformCaps: GraphicsCapabilities,
  implemented: GraphicsCapabilities = WEBGL2_L0_IMPLEMENTED_CAPABILITIES,
): GraphicsCapabilities {
  return intersectGraphicsCapabilities(platformCaps, implemented);
}

/** WebGL2 后端已实现的 limits profile（与平台探测事实求交，与 caps 同一原则）。 */
export interface WebGL2ImplementedLimitsProfile {
  /**
   * 后端已实现的最大各向异性倍数上限；1 表示后端尚未实现各向异性采样。
   * 平台探测值高于该上限时设备只声称到该上限（不得声称未实现的能力）。
   */
  readonly maxAnisotropy: number;
}

/**
 * WebGL2 L0 后端已实现的 limits profile。
 *
 * `maxAnisotropy: 16`：G2b 的 `createSampler` 在 `EXT_texture_filter_anisotropic` 可用时
 * 通过 `samplerParameterf(TEXTURE_MAX_ANISOTROPY_EXT, …)` 实现各向异性过滤；16 是引擎实现的
 * 保守上限。扩展缺失时平台探测值即为 1，求交后仍为 1。
 */
export const WEBGL2_L0_IMPLEMENTED_LIMITS_PROFILE: WebGL2ImplementedLimitsProfile =
  Object.freeze({
    maxAnisotropy: 16,
  });

/**
 * 计算 WebGL2 设备的 limits：平台探测事实 ∩ 后端已实现 profile。
 *
 * 目前只有 `maxAnisotropy` 参与求交（其余 limits 要么是平台事实，要么是引擎覆盖值）。
 * 与 `resolveWebGL2DeviceCapabilities` 同一原则：设备不得声称后端尚未实现的能力。
 */
export function resolveWebGL2DeviceLimits(
  platformLimits: GraphicsLimits,
  implemented: WebGL2ImplementedLimitsProfile = WEBGL2_L0_IMPLEMENTED_LIMITS_PROFILE,
): GraphicsLimits {
  const implementedMax =
    Number.isSafeInteger(implemented.maxAnisotropy) && implemented.maxAnisotropy >= 1
      ? implemented.maxAnisotropy
      : 1;
  const platformMax =
    Number.isSafeInteger(platformLimits.maxAnisotropy) && platformLimits.maxAnisotropy >= 1
      ? platformLimits.maxAnisotropy
      : 1;
  return Object.freeze({
    ...platformLimits,
    maxAnisotropy: Math.min(platformMax, implementedMax),
  });
}

/**
 * 读取一个 WebGL2 整数参数并做健壮性处理。
 *
 * 只接受安全整数；null / undefined / NaN / 非数字 / 小数都回退到调用方给出的 fallback。
 * 不在这里做下限 clamp，由调用方按语义决定（能力探测要保守，limits 至少为 1）。
 */
function readIntegerParameter(gl: WebGL2Context, pname: number, fallback: number): number {
  const value = gl.getParameter(pname);
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : fallback;
}

/** 读取 limits 参数：非法值回退到规范最小值，合法值下限 clamp 到 1。 */
function readLimitParameter(gl: WebGL2Context, pname: number, fallback: number): number {
  return Math.max(1, readIntegerParameter(gl, pname, fallback));
}

/**
 * MAX_SAMPLES → 引擎支持的 MSAA 采样数。
 *
 * 引擎 L1 只定义 1x / 2x / 4x；报告不超过 MAX_SAMPLES 的最大合法档位（最多 4）。
 * 例如 MAX_SAMPLES=3 报 2（不报 4），MAX_SAMPLES=8 报 4。
 */
function mapMsaa(maxSamples: number): 1 | 2 | 4 {
  if (maxSamples >= 4) return 4;
  if (maxSamples >= 2) return 2;
  return 1;
}

/**
 * MAX_DRAW_BUFFERS / MAX_COLOR_ATTACHMENTS → 引擎 MRT 的 Color Attachment 上限。
 *
 * L1 把 MRT 定义为 ≤4 个 color attachment，取 `min(MAX_DRAW_BUFFERS,
 * MAX_COLOR_ATTACHMENTS, 4)`（至少 1）。
 * 注意 `GraphicsLimits.maxColorAttachments` 仍如实报告 MAX_COLOR_ATTACHMENTS 的原始值，
 * 两者语义不同：caps.mrt 是引擎能力上限，limits 是平台限制。
 */
function clampMrt(maxDrawBuffers: number, maxColorAttachments: number): number {
  return Math.max(1, Math.min(4, maxDrawBuffers, maxColorAttachments));
}

/** 引擎侧 limits 覆盖值：非法（非正整数）时回退默认值，不抛错、不产生无效 limits。 */
function resolveEngineLimit(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

/**
 * 探测 WebGL2 **平台**能力集合。
 *
 * ⚠️ 返回值是当前 context 的 WebGL2 平台事实，**不能直接作为 `GraphicsDevice.caps`**；
 * 设备创建时必须与后端已实现能力求交（见 `resolveWebGL2DeviceCapabilities`）。
 *
 * - L0：uniformBuffer / instancing / nonPowerOfTwoMipmap 为 WebGL2 核心保证，直接 true；
 * - L1：floatRenderTarget ← `EXT_color_buffer_float`（RGBA16F color-renderable）；
 *   depthTextureSampling 为 WebGL2 核心（WEBGL_depth_texture 已并入 WebGL2，无需扩展）；
 *   msaa ← MAX_SAMPLES 映射到 1/2/4；mrt ← min(MAX_DRAW_BUFFERS, MAX_COLOR_ATTACHMENTS, 4)；
 * - L2：compute / storageBuffer / storageTexture / indirectDraw / timestampQuery 在 WebGL2
 *   核心中均不存在，固定 false；
 * - asyncPipelineCompile / errorScope：WebGL2 无对应能力，固定 false；
 * - shaderLanguage：仅 `glsl-es-300`；
 * - extensions：L3 注册表未建立，空数组。
 *
 * 入口先检查 `gl.isContextLost()`；已丢失抛 `EngineError('INVALID_STATE')`，
 * 不做任何探测查询。
 *
 * 关于 floatRenderTarget 是否还需要其它扩展：Khronos `EXT_color_buffer_float` 规范把
 * RGBA16F / RGBA32F 等列为 color-renderable；RGB(A)16F 的线性过滤在 WebGL2 中已是核心
 * （OES_texture_half_float_linear 并入核心），所以引擎所需的 RGBA16F render target 只依赖
 * 这一个扩展。32F 的线性过滤（OES_texture_float_linear）与 EXT_float_blend 不在本能力定义内。
 */
export function probeWebGL2Capabilities(gl: WebGL2Context): GraphicsCapabilities {
  if (gl.isContextLost()) {
    throw new EngineError('INVALID_STATE', 'WebGL2 context 已丢失，无法探测能力', {
      hint: 'context 丢失后设备不可用；需要重建 context 与所有 GPU 资源',
    });
  }
  const floatRenderTarget = gl.getExtension(EXT_COLOR_BUFFER_FLOAT) !== null;
  const maxSamples = readIntegerParameter(gl, MAX_SAMPLES, 1);
  const maxDrawBuffers = readIntegerParameter(gl, MAX_DRAW_BUFFERS, 1);
  const maxColorAttachments = readIntegerParameter(gl, MAX_COLOR_ATTACHMENTS, 4);

  const caps: GraphicsCapabilities = {
    // L0：WebGL2（ES 3.0）核心保证。
    uniformBuffer: true,
    instancing: true,
    nonPowerOfTwoMipmap: true,
    // L1。
    floatRenderTarget,
    depthTextureSampling: true,
    msaa: mapMsaa(maxSamples),
    mrt: clampMrt(maxDrawBuffers, maxColorAttachments),
    // L2：WebGL2 核心不具备。
    compute: false,
    storageBuffer: false,
    storageTexture: false,
    indirectDraw: false,
    timestampQuery: false,
    // 其它：WebGL2 没有 WebGPU 风格的异步管线编译 / error scope。
    asyncPipelineCompile: false,
    errorScope: false,
    shaderLanguage: WEBGL2_SHADER_LANGUAGES,
    // L3：扩展注册表未建立。
    extensions: WEBGL2_EXTENSIONS,
  };
  return Object.freeze(caps);
}

/** `probeWebGL2Limits` 的引擎侧覆盖项。 */
export interface WebGL2LimitsOptions {
  /**
   * 覆盖引擎侧 `maxBufferSize`（字节）。WebGL2 无直接查询，默认 64 MiB（引擎保守值）。
   * 非正整数会被忽略并回退默认值。
   */
  readonly maxBufferSize?: number;
  /**
   * 覆盖引擎 ABI 的 BindGroup 槽位数（默认 4）。WebGL2 没有原生绑定组，不是平台能力。
   * 非正整数会被忽略并回退默认值。
   */
  readonly maxBindGroups?: number;
}

/**
 * 各向异性过滤最大倍数探测。
 *
 * 先探测标准扩展名 `EXT_texture_filter_anisotropic`，再兼容旧别名
 * `WEBKIT_EXT_texture_filter_anisotropic`（扩展探测，不是按后端名分支）。
 * 扩展不存在 → 1；扩展存在但 `MAX_TEXTURE_MAX_ANISOTROPY_EXT` 缺失 / 非法 → 1；
 * 合法值下限 clamp 到 1。
 */
function probeMaxAnisotropy(gl: WebGL2Context): number {
  const ext =
    gl.getExtension(EXT_TEXTURE_FILTER_ANISOTROPIC) ??
    gl.getExtension(WEBKIT_EXT_TEXTURE_FILTER_ANISOTROPIC);
  if (ext === null) {
    return 1;
  }
  return readLimitParameter(gl, MAX_TEXTURE_MAX_ANISOTROPY_EXT, 1);
}

/**
 * 探测 WebGL2 的设备限制。
 *
 * - maxTextureDimension2D = MAX_TEXTURE_SIZE（非法值回退 WebGL2 规范最小值 2048，至少 1）；
 * - maxVertexAttributes = MAX_VERTEX_ATTRIBS（非法值回退 16，至少 1）；
 * - maxVertexBuffers = maxVertexAttributes：WebGL2 没有独立的顶点缓冲槽位上限，每个槽位至少
 *   需要一个 attribute，所以引擎以 MAX_VERTEX_ATTRIBS 为槽位上限；
 * - maxColorAttachments = MAX_COLOR_ATTACHMENTS（非法值回退 4，至少 1）；MRT 的引擎能力上限
 *   另由 caps.mrt 表达（clamp 到 4）；
 * - maxVertexBufferArrayStride = 255：WebGL2 规范把 stride 上限固定为 255（无查询 pname）；
 *   引擎还要求 4 字节对齐，因此有效最大 arrayStride 是 252；
 * - maxTextureImageUnits = min(MAX_TEXTURE_IMAGE_UNITS, MAX_VERTEX_TEXTURE_IMAGE_UNITS)：
 *   单个 shader 阶段的保守纹理单元上限（两阶段共享纹理单元；两者各回退 16，至少 1）。
 *   这是平台值，与引擎 ABI 的 `maxBindGroups`（4）不是同一概念；
 * - maxCombinedTextureImageUnits = MAX_COMBINED_TEXTURE_IMAGE_UNITS（回退 32，至少 1）；
 * - maxUniformBufferBindings = MAX_UNIFORM_BUFFER_BINDINGS（回退 24，至少 1）；
 * - maxUniformBlockSize = MAX_UNIFORM_BLOCK_SIZE（回退 16384 字节，至少 1）；
 * - maxVertexUniformBlocks / maxFragmentUniformBlocks = MAX_VERTEX_UNIFORM_BLOCKS /
 *   MAX_FRAGMENT_UNIFORM_BLOCKS（各回退 12，至少 1）；
 * - uniformBufferOffsetAlignment = UNIFORM_BUFFER_OFFSET_ALIGNMENT（回退 256 字节，至少 1）；
 * - maxAnisotropy：`EXT_texture_filter_anisotropic`（或 WebKit 别名）存在时读取
 *   MAX_TEXTURE_MAX_ANISOTROPY_EXT（回退 / clamp 至至少 1），否则 1；
 * - maxBindGroups = options.maxBindGroups ?? 4（引擎 ABI 限制，不是平台能力）；
 * - maxBufferSize = options.maxBufferSize ?? 64 MiB（引擎侧保守限制，不是平台能力）。
 *
 * 以上回退值均为 WebGL2 / OpenGL ES 3.0 规范最小值（Khronos WebGL 2.0 spec 的
 * MAX_* / UNIFORM_BUFFER_OFFSET_ALIGNMENT 表：16 / 16 / 32 / 24 / 16384 / 12 / 12 / 256）。
 *
 * 注意：`probeWebGL2Limits` 会读取上列 constraints 对应的 WebGL2 getParameter，并探测
 * 各向异性扩展；它**刻意不查询** MAX_VERTEX_ATTRIB_STRIDE（0x82E5 不是 WebGL2 pname，
 * 会返回 null 并产生 INVALID_ENUM），且**不调用 getError**（不消费调用方错误队列）。
 * 入口先检查 `gl.isContextLost()`；已丢失抛 `EngineError('INVALID_STATE')`。
 */
export function probeWebGL2Limits(
  gl: WebGL2Context,
  options: WebGL2LimitsOptions = {},
): GraphicsLimits {
  if (gl.isContextLost()) {
    throw new EngineError('INVALID_STATE', 'WebGL2 context 已丢失，无法探测设备限制', {
      hint: 'context 丢失后设备不可用；需要重建 context 与所有 GPU 资源',
    });
  }
  const maxTextureDimension2D = readLimitParameter(gl, MAX_TEXTURE_SIZE, 2048);
  const maxVertexAttributes = readLimitParameter(gl, MAX_VERTEX_ATTRIBS, 16);
  const maxColorAttachments = readLimitParameter(gl, MAX_COLOR_ATTACHMENTS, 4);
  const maxTextureImageUnits = Math.min(
    readLimitParameter(gl, MAX_TEXTURE_IMAGE_UNITS, 16),
    readLimitParameter(gl, MAX_VERTEX_TEXTURE_IMAGE_UNITS, 16),
  );
  const maxCombinedTextureImageUnits = readLimitParameter(
    gl,
    MAX_COMBINED_TEXTURE_IMAGE_UNITS,
    32,
  );
  const maxUniformBufferBindings = readLimitParameter(gl, MAX_UNIFORM_BUFFER_BINDINGS, 24);
  const maxUniformBlockSize = readLimitParameter(gl, MAX_UNIFORM_BLOCK_SIZE, 16384);
  const maxVertexUniformBlocks = readLimitParameter(gl, MAX_VERTEX_UNIFORM_BLOCKS, 12);
  const maxFragmentUniformBlocks = readLimitParameter(gl, MAX_FRAGMENT_UNIFORM_BLOCKS, 12);
  const uniformBufferOffsetAlignment = readLimitParameter(
    gl,
    UNIFORM_BUFFER_OFFSET_ALIGNMENT,
    256,
  );
  const maxAnisotropy = probeMaxAnisotropy(gl);

  const limits: GraphicsLimits = {
    maxTextureDimension2D,
    maxBufferSize: resolveEngineLimit(options.maxBufferSize, WEBGL2_DEFAULT_MAX_BUFFER_SIZE),
    maxVertexBuffers: maxVertexAttributes,
    maxVertexAttributes,
    maxVertexBufferArrayStride: WEBGL2_MAX_VERTEX_ATTRIB_STRIDE,
    maxColorAttachments,
    maxBindGroups: resolveEngineLimit(options.maxBindGroups, WEBGL2_DEFAULT_MAX_BIND_GROUPS),
    maxTextureImageUnits,
    maxCombinedTextureImageUnits,
    maxUniformBufferBindings,
    maxUniformBlockSize,
    maxVertexUniformBlocks,
    maxFragmentUniformBlocks,
    uniformBufferOffsetAlignment,
    maxAnisotropy,
  };
  return Object.freeze(limits);
}
