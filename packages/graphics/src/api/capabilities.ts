/**
 * 图形能力与 Feature Level。
 *
 * 约束（ADR-0007 / `docs/architecture/07-graphics-abstraction.md`）：
 * **Feature Level 只由 Capability 集合推导，不由后端名推导。**
 * 同一后端在不同宿主上的能力不同（例如微信小游戏 WebGPU 无 MRT），
 * 所以任何"WebGPU 就是 L2"之类的映射都是错误的。
 */

export type GraphicsBackendKind = 'webgpu' | 'webgl2' | 'null';
export type FeatureLevel = 0 | 1 | 2 | 3;
export type ShaderLanguage = 'wgsl' | 'glsl-es-300';

/**
 * Capability 集合。每一项都描述"当前 GraphicsDevice 实际具备的能力"，
 * 缺失时必须为 false / 保守值，供上层走降级路径或报 `CAPABILITY_UNAVAILABLE`。
 *
 * L0 基线要求 `uniformBuffer`、`instancing`、`nonPowerOfTwoMipmap` 为 true；
 * 不满足 L0 的设备不具备交付资格。
 */
export interface GraphicsCapabilities {
  // ── L0 Baseline ──
  readonly uniformBuffer: boolean;
  readonly instancing: boolean;
  readonly nonPowerOfTwoMipmap: boolean;
  // ── L1 ──
  /** RGBA16F 可作为渲染目标（WebGL2 需要 EXT_color_buffer_float）。 */
  readonly floatRenderTarget: boolean;
  /** 深度纹理可作为采样输入（阴影等）。 */
  readonly depthTextureSampling: boolean;
  readonly msaa: 1 | 2 | 4;
  /** 最大 Color Attachment 数。微信小游戏 WebGPU 为 1（无 MRT）。 */
  readonly mrt: number;
  // ── L2 ──
  readonly compute: boolean;
  readonly storageBuffer: boolean;
  readonly storageTexture: boolean;
  readonly indirectDraw: boolean;
  readonly timestampQuery: boolean;
  // ── 其它 ──
  /** 微信小游戏 WebGPU 为 false（无 createRenderPipelineAsync / createComputePipelineAsync）。 */
  readonly asyncPipelineCompile: boolean;
  /** 微信小游戏 WebGPU 为 false（popErrorScope 恒返回 null）。 */
  readonly errorScope: boolean;
  readonly shaderLanguage: readonly ShaderLanguage[];
  /** 已发现的后端扩展特性名（L3），逐项探测、逐项降级。 */
  readonly extensions: readonly string[];
}

/**
 * L0 基线能力。Null 后端与测试夹具的默认值；
 * WebGL2 / WebGPU 后端必须按真实探测结果填写，不得直接复用此常量。
 */
export const L0_CAPABILITIES: GraphicsCapabilities = Object.freeze({
  uniformBuffer: true,
  instancing: true,
  nonPowerOfTwoMipmap: true,
  floatRenderTarget: false,
  depthTextureSampling: false,
  msaa: 1,
  mrt: 1,
  compute: false,
  storageBuffer: false,
  storageTexture: false,
  indirectDraw: false,
  timestampQuery: false,
  asyncPipelineCompile: false,
  errorScope: false,
  shaderLanguage: Object.freeze(['wgsl', 'glsl-es-300'] as const),
  extensions: Object.freeze([] as const),
});

/** 是否满足 L0 基线的三项硬性能力。 */
export function hasBaselineCapabilities(caps: GraphicsCapabilities): boolean {
  return caps.uniformBuffer && caps.instancing && caps.nonPowerOfTwoMipmap;
}

/**
 * 按 platform 顺序求两个只读字符串列表的交集（去重、冻结，不修改入参）。
 * 用于 `shaderLanguage` 与 `extensions`：平台声明了但后端未实现的能力不得出现在设备 caps 中。
 */
function intersectOrdered<T>(platform: readonly T[], implemented: readonly T[]): readonly T[] {
  const allowed = new Set(implemented);
  const result: T[] = [];
  for (const item of platform) {
    if (allowed.has(item) && !result.includes(item)) {
      result.push(item);
    }
  }
  return Object.freeze(result);
}

/**
 * 计算"平台具备的能力 ∩ 后端已实现的能力"。
 *
 * 设备创建时的 `GraphicsDevice.caps` 必须是这个交集：探针返回的是平台事实
 * （例如 `probeWebGL2Capabilities` 可能报告 L1），但当前后端可能只实现了 L0 的一部分。
 * 只声明平台能力和已实现能力同时成立的那部分，不得把"平台支持"直接当成"设备可用"
 * （AGENTS 红线 14）。
 *
 * 保守交集规则（不新增字段）：
 * - boolean 字段：`platform && implemented`；
 * - `msaa`：`min`（合法值为 1 / 2 / 4，取较小者仍是合法值）；
 * - `mrt`：`min`；
 * - `shaderLanguage` / `extensions`：交集，保留 platform 顺序并去重。
 *
 * 返回新对象（结果冻结），不修改两个入参。
 */
export function intersectGraphicsCapabilities(
  platform: GraphicsCapabilities,
  implemented: GraphicsCapabilities,
): GraphicsCapabilities {
  const caps: GraphicsCapabilities = {
    uniformBuffer: platform.uniformBuffer && implemented.uniformBuffer,
    instancing: platform.instancing && implemented.instancing,
    nonPowerOfTwoMipmap: platform.nonPowerOfTwoMipmap && implemented.nonPowerOfTwoMipmap,
    floatRenderTarget: platform.floatRenderTarget && implemented.floatRenderTarget,
    depthTextureSampling: platform.depthTextureSampling && implemented.depthTextureSampling,
    msaa: Math.min(platform.msaa, implemented.msaa) as 1 | 2 | 4,
    mrt: Math.min(platform.mrt, implemented.mrt),
    compute: platform.compute && implemented.compute,
    storageBuffer: platform.storageBuffer && implemented.storageBuffer,
    storageTexture: platform.storageTexture && implemented.storageTexture,
    indirectDraw: platform.indirectDraw && implemented.indirectDraw,
    timestampQuery: platform.timestampQuery && implemented.timestampQuery,
    asyncPipelineCompile: platform.asyncPipelineCompile && implemented.asyncPipelineCompile,
    errorScope: platform.errorScope && implemented.errorScope,
    shaderLanguage: intersectOrdered(platform.shaderLanguage, implemented.shaderLanguage),
    extensions: intersectOrdered(platform.extensions, implemented.extensions),
  };
  return Object.freeze(caps);
}

/**
 * 从 Capability 集合推导 Feature Level。
 *
 * 规则（`docs/architecture/07-graphics-abstraction.md` §3.3）：
 * - L0：基线能力三段必须具备；
 * - L1：L0 + RGBA16F 渲染目标 + 深度纹理采样 + MSAA 4x + MRT（≥2 个附件）；
 * - L2：L1 + Compute + Storage Buffer/Texture + Indirect Draw + Timestamp Query；
 * - L3：L2 + 至少一项扩展（`extensions` 非空）。
 *
 * L1 / L2 是"整组能力"，低一级缺失时级别封顶在下级（连续推导）。
 * 单项能力是否可用一律看 `caps` 本身，不要看 level 数字。
 */
export function deriveFeatureLevel(caps: GraphicsCapabilities): FeatureLevel {
  if (!hasBaselineCapabilities(caps)) return 0;

  const supportsL1 =
    caps.floatRenderTarget &&
    caps.depthTextureSampling &&
    caps.msaa === 4 &&
    caps.mrt >= 2;
  if (!supportsL1) return 0;

  const supportsL2 =
    caps.compute &&
    caps.storageBuffer &&
    caps.storageTexture &&
    caps.indirectDraw &&
    caps.timestampQuery;
  if (!supportsL2) return 1;

  return caps.extensions.length > 0 ? 3 : 2;
}
