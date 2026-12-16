/**
 * 后端无关的资源 / 管线描述校验（单份实现）。
 *
 * 背景（2026-12-16 G2b）：Null 后端与 WebGL2 后端必须对同一份 Renderer API 描述
 * 给出同样的接受 / 拒绝结论与错误码。这些校验此前内嵌在 Null 设备里；WebGL2 后端
 * 落地时上移到本模块，由两个后端共用，避免两份规则漂移。
 *
 * 约束：本模块只做纯校验 / 规范化（不接触 GL、不做 I/O），失败一律抛 `EngineError`；
 * 不包含任何后端名分支。
 */

import { EngineError, assertArgument } from '@ventogame/core';

import type {
  BindGroupLayoutDesc,
  BindGroupLayoutEntry,
  BindGroupLayoutEntryKind,
  ShaderStage,
} from './bindings';
import type { GraphicsCapabilities } from './capabilities';
import type { GraphicsLimits, ReadPixelsOptions } from './device';
import type {
  BlendMode,
  BufferUsage,
  CullMode,
  IndexFormat,
  PipelineDesc,
  PrimitiveTopology,
  SamplerDesc,
  ShaderBindingMeta,
  ShaderTextureBindingKind,
  TextureUsage,
  VertexAttribute,
  VertexBufferLayout,
  VertexFormat,
} from './resources';
import type { DepthFormat, FilterMode, PixelFormat, SampleCount, WrapMode } from './render-target';
import { resolveRenderTargetDescriptor } from './render-target';

export const BUFFER_USAGES: readonly BufferUsage[] = [
  'vertex',
  'index',
  'uniform',
  'storage',
  'copy-src',
  'copy-dst',
];
export const TEXTURE_USAGES: readonly TextureUsage[] = [
  'sampled',
  'render-target',
  'storage',
  'copy-src',
  'copy-dst',
];
export const FILTER_MODES = ['nearest', 'linear'] as const;
export const WRAP_MODES = ['clamp-to-edge', 'repeat', 'mirror-repeat'] as const;
export const SHADER_STAGES: readonly ShaderStage[] = ['vertex', 'fragment', 'compute'];
export const BIND_GROUP_LAYOUT_ENTRY_KINDS: readonly BindGroupLayoutEntryKind[] = [
  'uniform-buffer',
  'texture',
  'sampler',
  'storage-buffer',
  'storage-texture',
];
export const PRIMITIVE_TOPOLOGIES: readonly PrimitiveTopology[] = [
  'triangle-list',
  'triangle-strip',
  'line-list',
  'point-list',
];
export const BLEND_MODES: readonly BlendMode[] = ['none', 'alpha', 'additive'];
export const CULL_MODES: readonly CullMode[] = ['none', 'front', 'back'];
export const INDEX_FORMATS: readonly IndexFormat[] = ['uint16', 'uint32'];

/** 索引格式的字节大小（uint16 → 2，uint32 → 4）。 */
export const INDEX_FORMAT_BYTE_SIZES: Readonly<Record<IndexFormat, number>> = Object.freeze({
  uint16: 2,
  uint32: 4,
});
export const SHADER_TEXTURE_BINDING_KINDS: readonly ShaderTextureBindingKind[] = [
  'sampled-texture',
  'storage-texture',
  'depth-texture',
  'external-texture',
];

/** VertexFormat → 字节数（仅用于布局边界校验，不做真实格式转换）。 */
export const VERTEX_FORMAT_BYTE_SIZES: Record<VertexFormat, number> = {
  float32: 4,
  'float32x2': 8,
  'float32x3': 12,
  'float32x4': 16,
  uint8x4: 4,
  uint16x2: 4,
  uint16x4: 8,
};

export function assertPositiveInteger(value: number, name: string): void {
  assertArgument(
    Number.isInteger(value) && value > 0,
    `${name} 必须是正整数，收到 ${String(value)}`,
    `${name} 至少为 1，且不能是小数`,
  );
}

export function assertNonNegativeInteger(value: number, name: string): void {
  assertArgument(
    Number.isInteger(value) && value >= 0,
    `${name} 必须是非负整数，收到 ${String(value)}`,
    `${name} 不能是负数或小数`,
  );
}

export function assertFiniteNumber(value: number, name: string): void {
  assertArgument(
    typeof value === 'number' && Number.isFinite(value),
    `${name} 必须是有限数字，收到 ${String(value)}`,
    `${name} 不能是 NaN / Infinity 或非数字`,
  );
}

/**
 * 校验 PassDesc.clearColor：必须是 4 个有限数字组成的有值数组。
 *
 * 显式检查类型与每个下标，避免非数组抛 TypeError，也避免稀疏数组被 `every` 跳过空槽后
 * 把 undefined 送入 gl.clearColor。Null 与 WebGL2 共用本规则（ADR-0019 §2）。
 */
export function assertClearColor(value: unknown): void {
  let valid = Array.isArray(value) && value.length === 4;
  if (valid) {
    for (let index = 0; index < 4; index += 1) {
      const component: unknown = (value as unknown[])[index];
      if (typeof component !== 'number' || !Number.isFinite(component)) {
        valid = false;
        break;
      }
    }
  }
  assertArgument(valid, 'clearColor 必须是 4 个有限数字', '格式：[r, g, b, a]');
}

/**
 * 校验索引缓冲 offsetBytes（ADR-0019 §5）：必须是非负整数，且是索引类型字节数的整数倍。
 *
 * WebGL2 规范要求 `drawElements` 偏移按索引类型（uint16 → 2，uint32 → 4）对齐，否则
 * 产生 `INVALID_OPERATION`；Null 与 WebGL2 共用本规则在 API 层提前拒绝。
 */
export function assertIndexBufferOffset(format: IndexFormat, offsetBytes: number): void {
  assertNonNegativeInteger(offsetBytes, 'offsetBytes');
  const indexSize = INDEX_FORMAT_BYTE_SIZES[format];
  assertArgument(
    offsetBytes % indexSize === 0,
    `setIndexBuffer.offsetBytes ${offsetBytes} 未按索引类型 ${format}（${indexSize} 字节）对齐`,
    `offsetBytes 必须是 ${indexSize} 的整数倍（WebGL2 对未对齐的 drawElements 偏移报 INVALID_OPERATION）`,
  );
}

export function assertUsageList<T extends string>(
  usage: readonly T[] | undefined,
  allowed: readonly T[],
  context: string,
): void {
  const list = usage ?? [];
  assertArgument(
    list.length > 0,
    `${context} 的 usage 不能为空`,
    `可用值：${allowed.join(' / ')}`,
  );
  for (const item of list) {
    assertArgument(
      allowed.includes(item),
      `${context} 不支持的 usage: ${String(item)}`,
      `可用值：${allowed.join(' / ')}`,
    );
  }
}

export function assertNonEmptyString(value: unknown, name: string): void {
  assertArgument(
    typeof value === 'string' && value.trim().length > 0,
    `${name} 必须是非空字符串，收到 ${String(value)}`,
    '绑定映射里的名字必须来自构建期 naga meta',
  );
}

/** 校验 ShaderBindingLocation 结构（group / binding 非负整数，name 若提供则非空）。 */
function assertBindingLocation(value: unknown, context: string): void {
  assertArgument(
    value !== null && typeof value === 'object',
    `${context} 必须是对象`,
    '结构形如 { group, binding, name? }',
  );
  const location = value as {
    readonly group?: unknown;
    readonly binding?: unknown;
    readonly name?: unknown;
  };
  assertArgument(
    typeof location.group === 'number' &&
      Number.isInteger(location.group) &&
      location.group >= 0,
    `${context}.group 必须是非负整数，收到 ${String(location.group)}`,
    'group 对应 WGSL 的 @group',
  );
  assertArgument(
    typeof location.binding === 'number' &&
      Number.isInteger(location.binding) &&
      location.binding >= 0,
    `${context}.binding 必须是非负整数，收到 ${String(location.binding)}`,
    'binding 对应 WGSL 的 @binding',
  );
  if (location.name !== undefined) {
    assertNonEmptyString(location.name, `${context}.name`);
  }
}

/** 校验 ShaderDesc.bindings（ADR-0016）；只校验结构，不做运行时推断。 */
export function assertShaderBindingMeta(meta: unknown): void {
  assertArgument(
    meta !== null && typeof meta === 'object',
    'Shader.bindings 必须是对象',
    '结构形如 { uniformBlocks: [], textures: [] }',
  );
  const raw = meta as { readonly uniformBlocks?: unknown; readonly textures?: unknown };
  assertArgument(
    Array.isArray(raw.uniformBlocks),
    'Shader.bindings.uniformBlocks 必须是数组',
    '传入构建期 naga meta 拆出的 uniform block 映射列表',
  );
  assertArgument(
    Array.isArray(raw.textures),
    'Shader.bindings.textures 必须是数组',
    '传入构建期 naga meta 拆出的 texture 映射列表',
  );

  for (const [index, block] of (raw.uniformBlocks as readonly unknown[]).entries()) {
    const context = `Shader.bindings.uniformBlocks[${index}]`;
    assertArgument(
      block !== null && typeof block === 'object',
      `${context} 必须是对象`,
      '结构形如 { group, binding, name?, glslName }',
    );
    assertBindingLocation(block, context);
    const rawBlock = block as { readonly glslName?: unknown };
    assertNonEmptyString(rawBlock.glslName, `${context}.glslName`);
  }

  for (const [index, texture] of (raw.textures as readonly unknown[]).entries()) {
    const context = `Shader.bindings.textures[${index}]`;
    assertArgument(
      texture !== null && typeof texture === 'object',
      `${context} 必须是对象`,
      '结构形如 { kind, glslName, texture, sampler? }',
    );
    const rawTexture = texture as {
      readonly kind?: unknown;
      readonly glslName?: unknown;
      readonly texture?: unknown;
      readonly sampler?: unknown;
    };
    assertArgument(
      typeof rawTexture.kind === 'string' &&
        (SHADER_TEXTURE_BINDING_KINDS as readonly string[]).includes(rawTexture.kind),
      `${context}.kind 非法：${String(rawTexture.kind)}`,
      `可用类型：${SHADER_TEXTURE_BINDING_KINDS.join(' / ')}`,
    );
    assertNonEmptyString(rawTexture.glslName, `${context}.glslName`);
    assertBindingLocation(rawTexture.texture, `${context}.texture`);
    if (rawTexture.sampler !== undefined) {
      assertBindingLocation(rawTexture.sampler, `${context}.sampler`);
    }
  }
}

/** 复制已校验的 binding meta，避免调用方后续修改影响已创建句柄。 */
export function cloneShaderBindingMeta(meta: ShaderBindingMeta): ShaderBindingMeta {
  return {
    uniformBlocks: meta.uniformBlocks.map((block) => ({ ...block })),
    textures: meta.textures.map((texture) => ({
      ...texture,
      texture: { ...texture.texture },
      ...(texture.sampler === undefined ? {} : { sampler: { ...texture.sampler } }),
    })),
  };
}

/** 管线内规范化后的顶点缓冲布局（供 draw 时做容量校验 / WebGL2 建立 VAO 用）。 */
export interface PipelineVertexBufferLayout {
  readonly slot: number;
  readonly arrayStride: number;
  readonly stepMode: 'vertex' | 'instance';
  readonly attributes: readonly VertexAttribute[];
}

/**
 * 校验顶点输入布局并返回规范化后的布局列表。
 *
 * 共同子集规则（WebGPU / WebGL2）：
 * - slot 非负且 < maxVertexBuffers、管线内唯一；
 * - arrayStride 4 字节对齐、<= maxVertexBufferArrayStride，声明了 attributes 时必须 > 0；
 * - attribute offset 4 字节对齐，offset + 格式字节数 <= arrayStride；
 * - shaderLocation 0..maxVertexAttributes-1 且在管线内唯一；
 * - stepMode 仅 vertex / instance。
 */
export function resolvePipelineVertexBufferLayouts(
  layouts: readonly VertexBufferLayout[] | undefined,
  limits: GraphicsLimits,
): PipelineVertexBufferLayout[] {
  if (layouts === undefined) return [];
  assertArgument(
    Array.isArray(layouts),
    'RenderPipeline.vertexBuffers 必须是数组',
    '按槽位声明 VertexBufferLayout 列表（可以是空数组）',
  );

  const normalized: PipelineVertexBufferLayout[] = [];
  const seenSlots = new Set<number>();
  const seenLocations = new Set<number>();
  for (const [index, layout] of (layouts as readonly unknown[]).entries()) {
    const context = `RenderPipeline.vertexBuffers[${index}]`;
    assertArgument(
      layout !== null && typeof layout === 'object',
      `${context} 必须是对象`,
      '结构形如 { slot, arrayStride, stepMode?, attributes }',
    );
    const raw = layout as {
      readonly slot?: unknown;
      readonly arrayStride?: unknown;
      readonly stepMode?: unknown;
      readonly attributes?: unknown;
    };

    const slot = raw.slot;
    assertArgument(
      typeof slot === 'number' && Number.isInteger(slot) && slot >= 0,
      `${context}.slot 必须是非负整数，收到 ${String(slot)}`,
      'slot 与 setVertexBuffer(slot, ...) 对应',
    );
    assertArgument(
      slot >= 0 && slot < limits.maxVertexBuffers,
      `顶点缓冲槽位 ${String(slot)} 越界（maxVertexBuffers=${limits.maxVertexBuffers}）`,
      `slot 必须是 0–${limits.maxVertexBuffers - 1} 的整数`,
    );
    assertArgument(
      !seenSlots.has(slot),
      `${context}.slot ${slot} 在同一管线内重复声明`,
      '同一 pipeline 内每个 vertex buffer 槽位只能声明一次',
    );
    seenSlots.add(slot);

    const arrayStride = raw.arrayStride;
    assertArgument(
      typeof arrayStride === 'number' && Number.isInteger(arrayStride) && arrayStride >= 0,
      `${context}.arrayStride 必须是非负整数，收到 ${String(arrayStride)}`,
      'arrayStride 不能为负数或小数',
    );
    assertArgument(
      arrayStride % 4 === 0,
      `${context}.arrayStride ${arrayStride} 未 4 字节对齐`,
      'arrayStride 必须是 4 的倍数（WebGPU / WebGL2 共同子集）',
    );
    assertArgument(
      arrayStride <= limits.maxVertexBufferArrayStride,
      `${context}.arrayStride ${arrayStride} 超过 maxVertexBufferArrayStride=${limits.maxVertexBufferArrayStride}`,
      '减小步进或使用具备更高限制的设备',
    );
    assertArgument(
      Array.isArray(raw.attributes),
      `${context}.attributes 必须是数组`,
      '传入该槽位的 VertexAttribute 列表（可以是空数组）',
    );
    const attributes = raw.attributes as readonly unknown[];
    if (attributes.length > 0) {
      assertArgument(
        arrayStride > 0,
        `${context}.arrayStride 在声明 attributes 时必须 > 0，收到 ${arrayStride}`,
        '非零属性的步进必须描述相邻顶点的字节距离',
      );
    }

    const stepMode = raw.stepMode ?? 'vertex';
    assertArgument(
      stepMode === 'vertex' || stepMode === 'instance',
      `${context}.stepMode 非法：${String(stepMode)}`,
      '可用值：vertex / instance',
    );

    for (const [attributeIndex, attribute] of attributes.entries()) {
      const attributeContext = `${context}.attributes[${attributeIndex}]`;
      assertArgument(
        attribute !== null && typeof attribute === 'object',
        `${attributeContext} 必须是对象`,
        '结构形如 { shaderLocation, offset, format }',
      );
      const rawAttribute = attribute as {
        readonly shaderLocation?: unknown;
        readonly offset?: unknown;
        readonly format?: unknown;
      };
      const shaderLocation = rawAttribute.shaderLocation;
      assertArgument(
        typeof shaderLocation === 'number' &&
          Number.isInteger(shaderLocation) &&
          shaderLocation >= 0,
        `${attributeContext}.shaderLocation 必须是非负整数，收到 ${String(shaderLocation)}`,
        'shaderLocation 对应 WGSL 顶点输入的 @location',
      );
      assertArgument(
        shaderLocation < limits.maxVertexAttributes,
        `${attributeContext}.shaderLocation ${shaderLocation} 超过上限（maxVertexAttributes=${limits.maxVertexAttributes}）`,
        `shaderLocation 必须在 0–${limits.maxVertexAttributes - 1} 内`,
      );
      assertArgument(
        !seenLocations.has(shaderLocation),
        `${attributeContext}.shaderLocation ${shaderLocation} 在同一管线内重复`,
        '同一 pipeline 跨所有 vertexBuffers 的 shaderLocation 必须唯一',
      );
      seenLocations.add(shaderLocation);

      const offset = rawAttribute.offset;
      assertArgument(
        typeof offset === 'number' && Number.isInteger(offset) && offset >= 0,
        `${attributeContext}.offset 必须是非负整数，收到 ${String(offset)}`,
        'offset 是相对顶点起点的字节偏移',
      );
      assertArgument(
        offset % 4 === 0,
        `${attributeContext}.offset ${offset} 未 4 字节对齐`,
        'offset 必须是 4 的倍数（WebGPU / WebGL2 共同子集）',
      );

      const format = rawAttribute.format;
      assertArgument(
        typeof format === 'string' &&
          Object.prototype.hasOwnProperty.call(VERTEX_FORMAT_BYTE_SIZES, format),
        `${attributeContext}.format 非法：${String(format)}`,
        `可用格式：${Object.keys(VERTEX_FORMAT_BYTE_SIZES).join(' / ')}`,
      );
      const formatBytes = VERTEX_FORMAT_BYTE_SIZES[format as VertexFormat];
      assertArgument(
        offset + formatBytes <= arrayStride,
        `${attributeContext} 越界：offset ${offset} + 格式字节数 ${formatBytes} 超过 arrayStride ${arrayStride}`,
        'offset + formatByteSize 不能超过 arrayStride',
      );
    }

    normalized.push({
      slot,
      arrayStride,
      stepMode,
      attributes: (attributes as readonly VertexAttribute[]).map((attribute) => ({
        ...attribute,
      })),
    });
  }
  return normalized;
}

/** 规范化后的采样器描述（校验通过后）。 */
export interface ResolvedSamplerDesc {
  readonly filter: FilterMode;
  readonly wrap: WrapMode;
  readonly anisotropy: number;
}

/**
 * 校验并补齐 SamplerDesc 默认值。
 *
 * `anisotropy === 1` 是恒等设置，不需要设备支持；`> 1` 时必须如实受
 * `limits.maxAnisotropy` 约束，不得静默 clamp（AGENTS 红线 14）。
 */
export function resolveSamplerDesc(
  desc: SamplerDesc,
  limits: GraphicsLimits,
): ResolvedSamplerDesc {
  const filter = desc.filter ?? 'linear';
  const wrap = desc.wrap ?? 'clamp-to-edge';
  assertArgument(
    FILTER_MODES.includes(filter),
    `不支持的 Sampler filter: ${String(filter)}`,
    `可用值：${FILTER_MODES.join(' / ')}`,
  );
  assertArgument(
    WRAP_MODES.includes(wrap),
    `不支持的 Sampler wrap: ${String(wrap)}`,
    `可用值：${WRAP_MODES.join(' / ')}`,
  );
  const anisotropy = desc.anisotropy ?? 1;
  assertArgument(
    Number.isInteger(anisotropy) && anisotropy >= 1,
    `Sampler.anisotropy 必须是 >= 1 的整数，收到 ${String(anisotropy)}`,
    'anisotropy 缺省为 1',
  );
  if (anisotropy > 1) {
    const maxAnisotropy = limits.maxAnisotropy;
    if (!Number.isInteger(maxAnisotropy) || maxAnisotropy < 1 || anisotropy > maxAnisotropy) {
      throw new EngineError(
        'CAPABILITY_UNAVAILABLE',
        `当前设备不支持 Sampler.anisotropy=${anisotropy}（maxAnisotropy=${String(maxAnisotropy)}）`,
        {
          details: { requested: anisotropy, maxAnisotropy },
          hint: '降低 anisotropy 至设备上限，或使用支持各向异性过滤的设备/扩展',
        },
      );
    }
  }
  return { filter, wrap, anisotropy };
}

/** RGBA16F 渲染目标 / 管线颜色格式的能力门控（L1 `floatRenderTarget`）。 */
export function assertFloatRenderTargetCapability(
  caps: GraphicsCapabilities,
  context: string,
): void {
  if (caps.floatRenderTarget) return;
  throw new EngineError('CAPABILITY_UNAVAILABLE', `${context} 需要 RGBA16F 渲染目标`, {
    details: { required: 'floatRenderTarget' },
    hint: '降级为 RGBA8，或使用具备该能力的设备',
  });
}

/** MSAA 采样数的能力门控（`caps.msaa`）。 */
export function assertSampleCountCapability(
  caps: GraphicsCapabilities,
  sampleCount: number,
  context: string,
): void {
  if (sampleCount <= caps.msaa) return;
  throw new EngineError(
    'CAPABILITY_UNAVAILABLE',
    `${context} 请求 ${sampleCount}x MSAA，当前设备上限为 ${caps.msaa}x`,
    {
      details: { requested: sampleCount, available: caps.msaa },
      hint: '降低 sampleCount 或使用具备该能力的设备',
    },
  );
}

/** 规范化后的渲染管线固定状态 / 格式（校验通过后）。 */
export interface ResolvedPipelineOptions {
  readonly colorFormat: PixelFormat;
  readonly depthFormat: DepthFormat | null;
  readonly sampleCount: SampleCount;
  readonly primitive: PrimitiveTopology;
  readonly blend: BlendMode;
  readonly cullMode: CullMode;
  readonly depthTest: boolean;
  readonly depthWrite: boolean;
}

/**
 * 校验 PipelineDesc 的格式与固定功能状态并补齐默认值。
 *
 * 覆盖：colorFormat / depthFormat / sampleCount 合法性、RGBA16F 的 L1 门控、
 * MSAA 采样数能力门控、primitive / blend / cullMode 枚举校验。
 */
export function resolvePipelineOptions(
  desc: PipelineDesc,
  caps: GraphicsCapabilities,
): ResolvedPipelineOptions {
  const resolved = resolveRenderTargetDescriptor({
    width: 1,
    height: 1,
    colorFormat: desc.colorFormat ?? 'RGBA8',
    depthFormat: desc.depthFormat ?? null,
    sampleCount: desc.sampleCount ?? 1,
  });
  if (resolved.colorFormat === 'RGBA16F') {
    assertFloatRenderTargetCapability(caps, 'RenderPipeline.colorFormat');
  }
  assertSampleCountCapability(caps, resolved.sampleCount, 'RenderPipeline');

  const primitive = desc.primitive ?? 'triangle-list';
  assertArgument(
    PRIMITIVE_TOPOLOGIES.includes(primitive),
    `不支持的 Pipeline primitive: ${String(primitive)}`,
    `可用值：${PRIMITIVE_TOPOLOGIES.join(' / ')}`,
  );
  const blend = desc.blend ?? 'none';
  assertArgument(
    BLEND_MODES.includes(blend),
    `不支持的 Pipeline blend: ${String(blend)}`,
    `可用值：${BLEND_MODES.join(' / ')}`,
  );
  const cullMode = desc.cullMode ?? 'none';
  assertArgument(
    CULL_MODES.includes(cullMode),
    `不支持的 Pipeline cullMode: ${String(cullMode)}`,
    `可用值：${CULL_MODES.join(' / ')}`,
  );
  const depthTest = desc.depthTest ?? false;
  assertArgument(
    typeof depthTest === 'boolean',
    `Pipeline.depthTest 必须是 boolean，收到 ${String(depthTest)}`,
    'depthTest 缺省为 false',
  );
  const depthWrite = desc.depthWrite ?? true;
  assertArgument(
    typeof depthWrite === 'boolean',
    `Pipeline.depthWrite 必须是 boolean，收到 ${String(depthWrite)}`,
    'depthWrite 缺省为 true',
  );
  return {
    colorFormat: resolved.colorFormat,
    depthFormat: resolved.depthFormat,
    sampleCount: resolved.sampleCount,
    primitive,
    blend,
    cullMode,
    depthTest,
    depthWrite,
  };
}

/**
 * 校验 BindGroupLayoutDesc 并返回按 binding 索引的条目表。
 *
 * 能力门控：`compute` 可见性依赖 `caps.compute`；`storage-buffer` / `storage-texture`
 * 分别依赖 `caps.storageBuffer` / `caps.storageTexture`（缺失报 `CAPABILITY_UNAVAILABLE`）。
 */
export function buildBindGroupLayoutEntries(
  desc: BindGroupLayoutDesc,
  caps: GraphicsCapabilities,
): Map<number, BindGroupLayoutEntry> {
  assertArgument(
    Array.isArray(desc.entries),
    'BindGroupLayout.entries 必须是数组',
    '传入绑定声明列表（可以是空数组）',
  );
  const failCapability = (required: string, context: string): never => {
    throw new EngineError('CAPABILITY_UNAVAILABLE', `${context}，但当前设备不支持 ${required}`, {
      details: { required },
      hint: '按 Capability 走降级路径或使用具备该能力的设备（不得伪造能力）',
    });
  };
  const entries = new Map<number, BindGroupLayoutEntry>();
  for (const entry of desc.entries) {
    assertArgument(
      Number.isInteger(entry.binding) && entry.binding >= 0,
      `BindGroupLayout.entries 的 binding 必须是非负整数，收到 ${String(entry.binding)}`,
      'binding 对应 WGSL 的 @binding，不能为负数或小数',
    );
    assertArgument(
      !entries.has(entry.binding),
      `BindGroupLayout 中 binding ${entry.binding} 重复声明`,
      '同一个 layout 内 binding 必须唯一',
    );
    assertArgument(
      Array.isArray(entry.visibility) && entry.visibility.length > 0,
      `binding ${entry.binding} 的 visibility 不能为空`,
      `可见性至少包含一个阶段：${SHADER_STAGES.join(' / ')}`,
    );
    for (const stage of entry.visibility) {
      assertArgument(
        SHADER_STAGES.includes(stage),
        `binding ${entry.binding} 的 visibility 含有非法阶段 ${String(stage)}`,
        `可用阶段：${SHADER_STAGES.join(' / ')}`,
      );
    }
    assertArgument(
      BIND_GROUP_LAYOUT_ENTRY_KINDS.includes(entry.kind),
      `binding ${entry.binding} 的 kind 非法：${String(entry.kind)}`,
      `可用类型：${BIND_GROUP_LAYOUT_ENTRY_KINDS.join(' / ')}`,
    );
    if (entry.visibility.includes('compute') && !caps.compute) {
      failCapability('compute', `binding ${entry.binding} 声明了 compute 可见性`);
    }
    if (entry.kind === 'storage-buffer' && !caps.storageBuffer) {
      failCapability('storageBuffer', `binding ${entry.binding} 声明了 storage-buffer`);
    }
    if (entry.kind === 'storage-texture' && !caps.storageTexture) {
      failCapability('storageTexture', `binding ${entry.binding} 声明了 storage-texture`);
    }
    entries.set(entry.binding, {
      binding: entry.binding,
      visibility: [...entry.visibility],
      kind: entry.kind,
    });
  }
  return entries;
}

/** 校验 Buffer 绑定范围并返回规范化后的偏移与长度（与 Null 的语义一致）。 */
export function resolveBufferBindingRange(input: {
  readonly bufferSize: number;
  readonly offsetBytes: unknown;
  readonly sizeBytes: unknown;
  readonly binding: number;
}): { readonly offsetBytes: number; readonly sizeBytes: number } {
  const { bufferSize, offsetBytes, sizeBytes, binding } = input;
  const offset = offsetBytes === undefined ? 0 : offsetBytes;
  assertArgument(
    typeof offset === 'number' && Number.isInteger(offset) && offset >= 0,
    `binding ${binding} 的 offsetBytes 必须是非负整数，收到 ${String(offsetBytes)}`,
    'offsetBytes 不能为负数或小数',
  );
  assertArgument(
    offset <= bufferSize,
    `binding ${binding} 的 offsetBytes ${offset} 越过 buffer.size ${bufferSize}`,
    'offsetBytes 不能超过 Buffer 大小',
  );
  const remaining = bufferSize - offset;
  const requestedSize = sizeBytes === undefined ? remaining : sizeBytes;
  assertArgument(
    typeof requestedSize === 'number' && Number.isInteger(requestedSize) && requestedSize >= 0,
    `binding ${binding} 的 sizeBytes 必须是非负整数，收到 ${String(sizeBytes)}`,
    'sizeBytes 不能为负数或小数',
  );
  assertArgument(
    requestedSize > 0,
    `binding ${binding} 的绑定长度为 0（remaining=${remaining}）`,
    'sizeBytes 为 0 非法；省略时按 buffer.size - offsetBytes 计算，同样必须大于 0',
  );
  assertArgument(
    requestedSize <= remaining,
    `binding ${binding} 的绑定区间 [${offset}, ${offset + requestedSize}) 越过 buffer.size ${bufferSize}`,
    'offsetBytes + sizeBytes 不能超过 buffer.size',
  );
  return { offsetBytes: offset, sizeBytes: requestedSize };
}

/**
 * 校验上传数据（ArrayBuffer / ArrayBufferView），返回字节长度。
 *
 * `context` 用于错误消息前缀（例如 `writeBuffer.data`）。
 */
export function assertUploadData(data: unknown, context: string): number {
  const isArrayBuffer =
    data instanceof ArrayBuffer ||
    Object.prototype.toString.call(data) === '[object ArrayBuffer]';
  const isView = ArrayBuffer.isView(data);
  assertArgument(
    isArrayBuffer || isView,
    `${context} 必须是 ArrayBuffer 或 ArrayBufferView`,
    '传入 TypedArray / DataView / ArrayBuffer',
  );
  return isArrayBuffer ? (data as ArrayBuffer).byteLength : (data as ArrayBufferView).byteLength;
}

/** 规范化后的像素回读区域（左上原点，已校验边界）。 */
export interface ResolvedReadPixelsRegion {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/**
 * 校验并补齐 `readPixels` 区域（ADR-0020 §1）。
 *
 * - `x / y` 缺省 0，必须是非负安全整数；
 * - `width / height` 缺省为目标剩余范围，必须是正安全整数；
 * - 区域必须满足 `x + width <= targetWidth`、`y + height <= targetHeight`。
 *
 * 失败一律抛 `INVALID_ARGUMENT`；本函数不接触 GL。
 */
export function resolveReadPixelsRegion(
  targetWidth: number,
  targetHeight: number,
  options: ReadPixelsOptions = {},
): ResolvedReadPixelsRegion {
  const regionOptions = options ?? {};
  const x = regionOptions.x ?? 0;
  const y = regionOptions.y ?? 0;
  assertArgument(
    typeof x === 'number' && Number.isSafeInteger(x) && x >= 0,
    `readPixels.x 必须是非负安全整数，收到 ${String(x)}`,
    'x 是目标像素坐标（左上原点），不能为负数或小数',
  );
  assertArgument(
    typeof y === 'number' && Number.isSafeInteger(y) && y >= 0,
    `readPixels.y 必须是非负安全整数，收到 ${String(y)}`,
    'y 是目标像素坐标（左上原点），不能为负数或小数',
  );
  const width = regionOptions.width ?? targetWidth - x;
  const height = regionOptions.height ?? targetHeight - y;
  assertArgument(
    typeof width === 'number' && Number.isSafeInteger(width) && width >= 1,
    `readPixels.width 必须是正安全整数，收到 ${String(regionOptions.width)}`,
    'width 至少为 1，且不能是小数；省略时取 target.width - x',
  );
  assertArgument(
    typeof height === 'number' && Number.isSafeInteger(height) && height >= 1,
    `readPixels.height 必须是正安全整数，收到 ${String(regionOptions.height)}`,
    'height 至少为 1，且不能是小数；省略时取 target.height - y',
  );
  assertArgument(
    x + width <= targetWidth,
    `readPixels 区域越界：x=${x} + width=${width} 超过目标宽度 ${targetWidth}`,
    `区域必须满足 x + width <= ${targetWidth}`,
  );
  assertArgument(
    y + height <= targetHeight,
    `readPixels 区域越界：y=${y} + height=${height} 超过目标高度 ${targetHeight}`,
    `区域必须满足 y + height <= ${targetHeight}`,
  );
  return { x, y, width, height };
}
