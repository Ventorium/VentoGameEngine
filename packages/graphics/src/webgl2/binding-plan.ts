/**
 * WebGL2 L0 绑定计划（BindingPlan）与着色器纹理 kind 门控（G2b 前置契约）。
 *
 * 职责：在管线创建（program 链接）后，把 `PipelineDesc.bindGroupLayouts` 与两个阶段的
 * `ShaderBindingMeta` 合成为一份**纯数据**的绑定计划，供 G2c 的绑定/绘制与 G2b 的管线
 * 构建共用。本模块不做任何 GL 调用，可在 fake GL 与单测中独立验证。
 *
 * 规则（`docs/architecture/07-graphics-abstraction.md` §13）：
 * - 每个唯一的 `(group, binding)` uniform block 分配一个 UBO binding point；同一 block 被
 *   vertex / fragment 共用时映射到同一点；校验 `maxUniformBufferBindings`、
 *   `maxVertexUniformBlocks`、`maxFragmentUniformBlocks` 与 `maxUniformBlockSize`
 *   （块大小来自 `UNIFORM_BLOCK_DATA_SIZE` 查询，必须显式提供）；
 * - 纹理条目按唯一的 `(group, binding)` + sampler 绑定位置分配 texture unit；同一纹理
 *   同一 sampler 跨阶段共用同一 unit；同一纹理在 vertex / fragment 使用不同 sampler 时
 *   各自分配独立 texture unit（WebGL2 每个 unit 只有一个 sampler 状态；draw 时两个 unit
 *   都绑定同一纹理对象，分别绑定各自 sampler）；校验每阶段 `maxTextureImageUnits` 与合计
 *   `maxCombinedTextureImageUnits`；
 * - meta 的 `group` 必须落在 `bindGroupLayouts` 的槽位内，binding 必须由对应 layout 声明，
 *   且 layout 的 `visibility` 必须覆盖使用该条目的 stage；layout 中未被 shader 引用的额外
 *   条目允许存在，但不会进入计划；
 * - layout kind 必须与 meta 语义一致：uniform block → `uniform-buffer`；
 *   `sampled-texture` / `depth-texture` → `texture`；`storage-texture` → `storage-texture`；
 *   sampler entry → `sampler`；
 * - 纹理 kind 按设备 Capability 门控：`sampled-texture` 属 L0；`depth-texture` 需要
 *   `caps.depthTextureSampling`（L1）；`storage-texture` 需要 `caps.storageTexture`（L2）；
 *   `external-texture` 不在 WebGL2 L0 范围内。loader 只做格式加载，不在此层拒绝。
 *
 * 分配是 **pipeline 作用域**（不是跨管线全局状态）：每次 draw 由当前 BindGroup 的句柄
 * 重新解析资源。
 */

import { EngineError } from '@ventogame/core';

import type { BindGroupLayoutDesc, BindGroupLayoutEntry } from '../api/bindings';
import type { GraphicsCapabilities } from '../api/capabilities';
import type { GraphicsLimits } from '../api/device';
import type {
  ShaderBindingLocation,
  ShaderBindingMeta,
  ShaderTextureBindingKind,
} from '../api/resources';

/** 参与渲染管线的两个阶段。 */
export type RenderStage = 'vertex' | 'fragment';

/** 计划中的 uniform block 条目。 */
export interface PlannedUniformBlock {
  readonly group: number;
  readonly binding: number;
  /**
   * 首个声明阶段的 naga GLSL uniform block 名（兼容字段；错误消息 / 调试用）。
   * 同一 `(group, binding)` 跨阶段共用时，naga 可能为各阶段生成不同的块名
   * （例如 `Globals_block_0Vertex` / `Globals_block_0Fragment`）；实际逐阶段名见 `glslNames`。
   */
  readonly glslName: string;
  /**
   * 每个使用阶段实际对应的 GLSL uniform block 名（`glGetUniformBlockIndex` 用）。
   * 同一 `(group, binding)` 的所有阶段块都绑定到同一个 `bindingPoint`。
   */
  readonly glslNames: Readonly<Partial<Record<RenderStage, string>>>;
  /** 使用该 block 的阶段（升序：vertex 在前，fragment 在后）。 */
  readonly stages: readonly RenderStage[];
  /** 分配到 GL uniform buffer binding point（0 起连续分配）。 */
  readonly bindingPoint: number;
  /** `UNIFORM_BLOCK_DATA_SIZE` 查询值（字节）。 */
  readonly dataSizeBytes: number;
}

/** 计划中的纹理 / 采样器条目。 */
export interface PlannedTexture {
  readonly group: number;
  readonly binding: number;
  readonly kind: ShaderTextureBindingKind;
  /** naga 生成的 GLSL 采样器 uniform 名（合并采样器 / storage image 名，首个声明阶段）。 */
  readonly glslName: string;
  /**
   * 每个使用阶段实际对应的 GLSL 采样器 uniform 名。
   * 真实 naga 会按阶段加后缀（如 `_group_0_binding_0_vs` / `_group_0_binding_0_fs`），
   * 管线创建时必须逐阶段 `getUniformLocation` 并设置到同一 texture unit。
   */
  readonly glslNames: Readonly<Partial<Record<RenderStage, string>>>;
  /** 对应的 sampler entry 位置（若有）。 */
  readonly sampler: ShaderBindingLocation | undefined;
  /**
   * 分配到 GL texture unit（0 起连续分配）；sampler 绑定到同一 unit。
   * 同一 `(group, binding)` 纹理在不同阶段使用不同 sampler 时会生成多条计划，
   * 各条目共享同一纹理位置，但持有独立 textureUnit / sampler / stages。
   */
  readonly textureUnit: number;
  readonly stages: readonly RenderStage[];
}

/** WebGL2 绑定计划（纯数据，冻结）。 */
export interface WebGL2BindingPlan {
  readonly uniformBlocks: readonly PlannedUniformBlock[];
  readonly textures: readonly PlannedTexture[];
}

/** `buildWebGL2BindingPlan` 的输入。 */
export interface WebGL2BindingPlanInput {
  /** 按 group index 顺序排列的绑定组布局。 */
  readonly layouts: readonly BindGroupLayoutDesc[];
  readonly vertex: ShaderBindingMeta;
  readonly fragment: ShaderBindingMeta;
  readonly caps: GraphicsCapabilities;
  readonly limits: GraphicsLimits;
  /**
   * 每个 uniform block 的 `UNIFORM_BLOCK_DATA_SIZE` 查询结果（字节）。
   * 键为 `${group}:${binding}`；计划中的每个 block 都必须有条目。
   */
  readonly uniformBlockSizes: Readonly<Record<string, number>>;
}

/** uniform block 的键（`group:binding`）。 */
export function bindingPlanKey(group: number, binding: number): string {
  return `${group}:${binding}`;
}

function invalid(message: string, hint?: string, details?: Readonly<Record<string, unknown>>): never {
  throw new EngineError('INVALID_ARGUMENT', message, {
    ...(hint === undefined ? {} : { hint }),
    ...(details === undefined ? {} : { details }),
  });
}

function unavailable(message: string, hint: string, details?: Readonly<Record<string, unknown>>): never {
  throw new EngineError('CAPABILITY_UNAVAILABLE', message, {
    hint,
    ...(details === undefined ? {} : { details }),
  });
}

function assertLocation(location: ShaderBindingLocation, what: string): void {
  if (!Number.isSafeInteger(location.group) || location.group < 0) {
    invalid(`${what} 的 group 必须是非负整数，收到 ${String(location.group)}`);
  }
  if (!Number.isSafeInteger(location.binding) || location.binding < 0) {
    invalid(`${what} 的 binding 必须是非负整数，收到 ${String(location.binding)}`);
  }
}

/**
 * 设备层着色器纹理 kind 门控。
 *
 * 按当前设备 Capability 判断某个 meta 纹理 kind 是否可用；缺失时报
 * `CAPABILITY_UNAVAILABLE`（不得静默忽略，也不得在 loader 里提前拒绝）。
 */
export function assertWebGL2ShaderTextureKind(
  kind: ShaderTextureBindingKind,
  caps: GraphicsCapabilities,
): void {
  switch (kind) {
    case 'sampled-texture':
      return;
    case 'depth-texture':
      if (!caps.depthTextureSampling) {
        unavailable(
          '当前设备不支持深度纹理采样（ShaderTextureBindingKind = depth-texture）',
          '深度纹理采样属于 L1（caps.depthTextureSampling）；降级为普通采样纹理，或使用支持该能力的设备',
          { kind, required: 'depthTextureSampling' },
        );
      }
      return;
    case 'storage-texture':
      if (!caps.storageTexture) {
        unavailable(
          '当前设备不支持 Storage Texture（ShaderTextureBindingKind = storage-texture）',
          'storage-texture 属于 L2（caps.storageTexture）；WebGL2 L0 不可用',
          { kind, required: 'storageTexture' },
        );
      }
      return;
    case 'external-texture':
      unavailable(
        '当前设备不支持 External Texture（ShaderTextureBindingKind = external-texture）',
        'external-texture 不在 WebGL2 L0 能力范围内；使用常规纹理上传路径',
        { kind, required: 'externalTexture' },
      );
    default: {
      // 运行期未知 kind 属于结构化数据错误（与 loader 的结构校验一致）。
      invalid(`未知的 ShaderTextureBindingKind: ${String(kind)}`);
    }
  }
}

function requireLayoutEntry(
  layouts: readonly BindGroupLayoutDesc[],
  location: ShaderBindingLocation,
  stage: RenderStage,
  what: string,
): BindGroupLayoutEntry {
  const layout = layouts[location.group];
  if (layout === undefined) {
    invalid(
      `${what} 引用 group ${location.group}，但管线只声明了 ${layouts.length} 个 bindGroupLayout`,
      '检查 naga meta 的 @group 与 PipelineDesc.bindGroupLayouts 是否一一对应',
    );
  }
  const entry = layout.entries.find((item) => item.binding === location.binding);
  if (entry === undefined) {
    invalid(
      `${what} 引用 (group ${location.group}, binding ${location.binding})，但对应 BindGroupLayout 未声明该 binding`,
      '在 BindGroupLayout 中补齐该 binding，或检查 meta 的 @binding',
    );
  }
  if (!entry.visibility.includes(stage)) {
    invalid(
      `${what} 在 ${stage} 阶段使用 (group ${location.group}, binding ${location.binding})，但 layout 的 visibility 不包含 ${stage}`,
      '把该 stage 加入 BindGroupLayoutEntry.visibility，或从 shader 中移除该绑定',
    );
  }
  return entry;
}

interface MutableBlock {
  readonly group: number;
  readonly binding: number;
  readonly glslName: string;
  readonly glslNames: Partial<Record<RenderStage, string>>;
  /** WGSL 源级 uniform 变量名（meta 提供时用于识别跨阶段同一资源）。 */
  wgslName: string | undefined;
  readonly bindingPoint: number;
  readonly dataSizeBytes: number;
  readonly stages: Set<RenderStage>;
}

interface TextureLocationState {
  readonly kind: ShaderTextureBindingKind;
  wgslName: string | undefined;
  /** 每个 stage 已关联的计划条目键（同一 stage 不允许同一纹理位置出现两次）。 */
  readonly stageEntryKeys: Map<RenderStage, string>;
}

interface MutableTexture {
  readonly group: number;
  readonly binding: number;
  readonly kind: ShaderTextureBindingKind;
  readonly glslName: string;
  readonly glslNames: Partial<Record<RenderStage, string>>;
  /** WGSL 源级纹理变量名（meta 提供时用于识别跨阶段同一资源）。 */
  wgslName: string | undefined;
  readonly sampler: ShaderBindingLocation | undefined;
  /** 对应 sampler 的 WGSL 源级变量名（同一 sampler 位置跨阶段必须同名）。 */
  samplerName: string | undefined;
  readonly textureUnit: number;
  readonly stages: Set<RenderStage>;
}

/**
 * 计算 WebGL2 绑定计划。
 *
 * 纯函数：不调用 GL、不修改入参。任一约束不满足时抛 `EngineError`
 * （能力缺失 `CAPABILITY_UNAVAILABLE`，元数据/布局/限制冲突 `INVALID_ARGUMENT`）。
 */
export function buildWebGL2BindingPlan(input: WebGL2BindingPlanInput): WebGL2BindingPlan {
  const blocks = new Map<string, MutableBlock>();
  const textures = new Map<string, MutableTexture>();
  const textureLocations = new Map<string, TextureLocationState>();
  let nextBindingPoint = 0;
  let nextTextureUnit = 0;

  const stages: readonly { readonly stage: RenderStage; readonly meta: ShaderBindingMeta }[] = [
    { stage: 'vertex', meta: input.vertex },
    { stage: 'fragment', meta: input.fragment },
  ];

  for (const { stage, meta } of stages) {
    for (const block of meta.uniformBlocks) {
      assertLocation(block, `uniform block ${block.glslName}`);
      const what = `uniform block ${block.glslName}`;
      const layoutEntry = requireLayoutEntry(input.layouts, block, stage, what);
      if (layoutEntry.kind !== 'uniform-buffer') {
        invalid(
          `${what} 需要 layout kind 'uniform-buffer'，实际为 '${layoutEntry.kind}'`,
          '检查 BindGroupLayout 与 shader 绑定是否一致',
        );
      }
      const key = bindingPlanKey(block.group, block.binding);
      const existing = blocks.get(key);
      if (existing !== undefined) {
        // naga 对同一 WGSL uniform block 会按 stage 生成不同的 GLSL block 名
        // （如 `Globals_block_0Vertex` / `Globals_block_0Fragment`）；应映射到同一
        // binding point，并在管线创建时逐个 block index 绑定。若能确认 WGSL 源级
        // 变量名不同，则说明 meta 把两个不同资源放到了同一个 (group, binding)。
        if (
          existing.wgslName !== undefined &&
          block.name !== undefined &&
          existing.wgslName !== block.name
        ) {
          invalid(
            `(group ${block.group}, binding ${block.binding}) 在两个阶段映射到不同的 WGSL uniform block（"${existing.wgslName}" 与 "${block.name}"）`,
            '同一个 @group/@binding 必须在所有阶段的 meta 中指向同一个资源',
          );
        }
        if (existing.glslNames[stage] !== undefined) {
          invalid(
            `uniform block (group ${block.group}, binding ${block.binding}) 在 ${stage} 阶段重复出现`,
            '同一 stage 内一个 @group/@binding 只能对应一个 WGSL 资源',
          );
        }
        if (existing.wgslName === undefined && block.name !== undefined) {
          existing.wgslName = block.name;
        }
        existing.glslNames[stage] = block.glslName;
        existing.stages.add(stage);
        continue;
      }
      const size = input.uniformBlockSizes[key];
      if (typeof size !== 'number' || !Number.isSafeInteger(size) || size <= 0) {
        invalid(
          `uniform block ${block.glslName} (group ${block.group}, binding ${block.binding}) 缺少有效的 UNIFORM_BLOCK_DATA_SIZE（收到 ${String(size)}）`,
          '在管线创建时通过 getActiveUniformBlockParameter(..., UNIFORM_BLOCK_DATA_SIZE) 查询并传入',
        );
      }
      if (size > input.limits.maxUniformBlockSize) {
        invalid(
          `uniform block ${block.glslName} 大小 ${size} 字节超过 maxUniformBlockSize=${input.limits.maxUniformBlockSize}`,
          '缩小 uniform block（拆分/复用 UBO）或使用具备更高限制的设备',
          { dataSizeBytes: size, maxUniformBlockSize: input.limits.maxUniformBlockSize },
        );
      }
      blocks.set(key, {
        group: block.group,
        binding: block.binding,
        glslName: block.glslName,
        glslNames: { [stage]: block.glslName },
        wgslName: block.name,
        bindingPoint: nextBindingPoint,
        dataSizeBytes: size,
        stages: new Set([stage]),
      });
      nextBindingPoint += 1;
    }

    for (const texture of meta.textures) {
      assertLocation(texture.texture, `texture ${texture.glslName}`);
      if (texture.sampler !== undefined) {
        assertLocation(texture.sampler, `sampler for ${texture.glslName}`);
      }
      // 设备层 capability 门控（loader 侧不拒绝）。
      assertWebGL2ShaderTextureKind(texture.kind, input.caps);

      const what = `texture ${texture.glslName}`;
      const expectedLayoutKind =
        texture.kind === 'storage-texture' ? 'storage-texture' : 'texture';
      const layoutEntry = requireLayoutEntry(input.layouts, texture.texture, stage, what);
      if (layoutEntry.kind !== expectedLayoutKind) {
        invalid(
          `${what}（kind=${texture.kind}）需要 layout kind '${expectedLayoutKind}'，实际为 '${layoutEntry.kind}'`,
          '检查 BindGroupLayout 与 shader 绑定是否一致',
        );
      }
      if (texture.sampler !== undefined) {
        const samplerEntry = requireLayoutEntry(
          input.layouts,
          texture.sampler,
          stage,
          `sampler for ${texture.glslName}`,
        );
        if (samplerEntry.kind !== 'sampler') {
          invalid(
            `texture ${texture.glslName} 的 sampler 绑定需要 layout kind 'sampler'，实际为 '${samplerEntry.kind}'`,
            '检查 BindGroupLayout 与 shader 绑定是否一致',
          );
        }
      }

      const locationKey = bindingPlanKey(texture.texture.group, texture.texture.binding);
      let locationState = textureLocations.get(locationKey);
      if (locationState === undefined) {
        locationState = {
          kind: texture.kind,
          wgslName: texture.texture.name,
          stageEntryKeys: new Map(),
        };
        textureLocations.set(locationKey, locationState);
      } else {
        if (locationState.kind !== texture.kind) {
          invalid(
            `(group ${texture.texture.group}, binding ${texture.texture.binding}) 在两个阶段的纹理 kind 不一致（"${locationState.kind}" 与 "${texture.kind}"）`,
            '同一个 @group/@binding 必须在所有阶段指向同一种纹理/sampler 类型',
          );
        }
        // 与 uniform block 同理：naga 会按阶段生成不同后缀的 GLSL 名，不能直接比较
        // glslName；能确认 WGSL 源级纹理名不同时才判定为不同资源。
        const textureName = texture.texture.name;
        if (
          locationState.wgslName !== undefined &&
          textureName !== undefined &&
          locationState.wgslName !== textureName
        ) {
          invalid(
            `(group ${texture.texture.group}, binding ${texture.texture.binding}) 在两个阶段映射到不同的 WGSL 纹理（"${locationState.wgslName}" 与 "${textureName}"）`,
            '同一个 @group/@binding 必须在所有阶段的 meta 中指向同一个资源',
          );
        }
        if (locationState.wgslName === undefined && textureName !== undefined) {
          locationState.wgslName = textureName;
        }
      }
      if (locationState.stageEntryKeys.has(stage)) {
        invalid(
          `texture (group ${texture.texture.group}, binding ${texture.texture.binding}) 在 ${stage} 阶段重复出现`,
          '同一 stage 内一个 @group/@binding 只能对应一个 WGSL 资源',
        );
      }

      // 同纹理同 sampler 绑定位置可跨阶段合并到同一 texture unit；不同 sampler 位置必须
      // 拆成独立 unit（WebGL2 每个 unit 只有一个 sampler 状态），draw 时两个 unit 绑定同一
      // 纹理对象并各自绑定 sampler。
      const samplerKey =
        texture.sampler === undefined
          ? 'none'
          : bindingPlanKey(texture.sampler.group, texture.sampler.binding);
      const entryKey = `${locationKey}|sampler:${samplerKey}`;
      const existing = textures.get(entryKey);
      if (existing !== undefined) {
        const samplerName = texture.sampler?.name;
        if (
          existing.samplerName !== undefined &&
          samplerName !== undefined &&
          existing.samplerName !== samplerName
        ) {
          invalid(
            `texture (group ${texture.texture.group}, binding ${texture.texture.binding}) 在同一 sampler 位置 (${samplerKey}) 引用不同的 WGSL sampler（"${existing.samplerName}" 与 "${samplerName}"）`,
            '同一个 sampler 绑定位置必须在所有阶段指向同一个 WGSL sampler 变量',
          );
        }
        if (existing.samplerName === undefined && samplerName !== undefined) {
          existing.samplerName = samplerName;
        }
        existing.glslNames[stage] = texture.glslName;
        existing.stages.add(stage);
        locationState.stageEntryKeys.set(stage, entryKey);
        continue;
      }
      textures.set(entryKey, {
        group: texture.texture.group,
        binding: texture.texture.binding,
        kind: texture.kind,
        glslName: texture.glslName,
        glslNames: { [stage]: texture.glslName },
        wgslName: locationState.wgslName,
        sampler: texture.sampler,
        samplerName: texture.sampler?.name,
        textureUnit: nextTextureUnit,
        stages: new Set([stage]),
      });
      locationState.stageEntryKeys.set(stage, entryKey);
      nextTextureUnit += 1;
    }
  }

  const orderedStages: readonly RenderStage[] = ['vertex', 'fragment'];
  const plannedBlocks: PlannedUniformBlock[] = [...blocks.values()].map((block) =>
    Object.freeze({
      group: block.group,
      binding: block.binding,
      glslName: block.glslName,
      glslNames: Object.freeze({ ...block.glslNames }),
      stages: Object.freeze(orderedStages.filter((stage) => block.stages.has(stage))),
      bindingPoint: block.bindingPoint,
      dataSizeBytes: block.dataSizeBytes,
    }),
  );
  const plannedTextures: PlannedTexture[] = [...textures.values()].map((texture) =>
    Object.freeze({
      group: texture.group,
      binding: texture.binding,
      kind: texture.kind,
      glslName: texture.glslName,
      glslNames: Object.freeze({ ...texture.glslNames }),
      sampler: texture.sampler === undefined ? undefined : Object.freeze({ ...texture.sampler }),
      textureUnit: texture.textureUnit,
      stages: Object.freeze(orderedStages.filter((stage) => texture.stages.has(stage))),
    }),
  );

  // ── 计数限制校验 ──
  const { limits } = input;
  if (plannedBlocks.length > limits.maxUniformBufferBindings) {
    invalid(
      `uniform block 数量 ${plannedBlocks.length} 超过 maxUniformBufferBindings=${limits.maxUniformBufferBindings}`,
      '减少同时使用的 uniform block，或使用具备更高限制的设备',
    );
  }
  const vertexBlockCount = plannedBlocks.filter((block) => block.stages.includes('vertex')).length;
  if (vertexBlockCount > limits.maxVertexUniformBlocks) {
    invalid(
      `vertex 阶段使用的 uniform block 数量 ${vertexBlockCount} 超过 maxVertexUniformBlocks=${limits.maxVertexUniformBlocks}`,
      '减少 vertex 阶段的 uniform block，或使用具备更高限制的设备',
    );
  }
  const fragmentBlockCount = plannedBlocks.filter((block) => block.stages.includes('fragment')).length;
  if (fragmentBlockCount > limits.maxFragmentUniformBlocks) {
    invalid(
      `fragment 阶段使用的 uniform block 数量 ${fragmentBlockCount} 超过 maxFragmentUniformBlocks=${limits.maxFragmentUniformBlocks}`,
      '减少 fragment 阶段的 uniform block，或使用具备更高限制的设备',
    );
  }

  const vertexTextureCount = plannedTextures.filter((texture) => texture.stages.includes('vertex')).length;
  const fragmentTextureCount = plannedTextures.filter((texture) =>
    texture.stages.includes('fragment'),
  ).length;
  if (vertexTextureCount > limits.maxTextureImageUnits) {
    invalid(
      `vertex 阶段使用的纹理单元数量 ${vertexTextureCount} 超过 maxTextureImageUnits=${limits.maxTextureImageUnits}`,
      '减少 vertex 阶段采样的纹理，或使用具备更高限制的设备',
    );
  }
  if (fragmentTextureCount > limits.maxTextureImageUnits) {
    invalid(
      `fragment 阶段使用的纹理单元数量 ${fragmentTextureCount} 超过 maxTextureImageUnits=${limits.maxTextureImageUnits}`,
      '减少 fragment 阶段采样的纹理，或使用具备更高限制的设备',
    );
  }
  if (vertexTextureCount + fragmentTextureCount > limits.maxCombinedTextureImageUnits) {
    invalid(
      `两阶段合计纹理单元数量 ${vertexTextureCount + fragmentTextureCount} 超过 maxCombinedTextureImageUnits=${limits.maxCombinedTextureImageUnits}`,
      '减少跨阶段使用的纹理，或使用具备更高限制的设备',
    );
  }

  return Object.freeze({
    uniformBlocks: Object.freeze(plannedBlocks),
    textures: Object.freeze(plannedTextures),
  });
}

/**
 * 校验并规范化 uniform buffer 的绑定范围（BindGroup 创建 / 绘制绑定用）。
 *
 * - `offsetBytes` 必须是 `uniformBufferOffsetAlignment` 的整数倍；
 * - `sizeBytes` 必须为正；
 * - `offsetBytes + sizeBytes <= bufferSize`。
 *
 * 任一约束不满足抛 `INVALID_ARGUMENT`。返回冻结后的 `{ offsetBytes, sizeBytes }`。
 */
export function resolveWebGL2UniformBindingRange(input: {
  readonly offsetBytes: number;
  readonly sizeBytes: number;
  readonly bufferSize: number;
  readonly alignment: number;
  /**
   * 所属 bind group 槽位；BindGroup 创建时还不知道 group 下标，可省略。
   * 省略时错误消息只带 binding（不伪造 group 0）。
   */
  readonly group?: number;
  readonly binding: number;
}): { readonly offsetBytes: number; readonly sizeBytes: number } {
  const { offsetBytes, sizeBytes, bufferSize, alignment, group, binding } = input;
  const label = group === undefined ? `binding ${binding}` : `group ${group} binding ${binding}`;
  if (!Number.isSafeInteger(offsetBytes) || offsetBytes < 0) {
    invalid(`${label} 的 offsetBytes 必须是非负整数，收到 ${String(offsetBytes)}`);
  }
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes <= 0) {
    invalid(`${label} 的 sizeBytes 必须为正整数，收到 ${String(sizeBytes)}`);
  }
  if (offsetBytes + sizeBytes > bufferSize) {
    invalid(
      `${label} 的绑定范围越界：offset ${offsetBytes} + size ${sizeBytes} 超过 buffer.size ${bufferSize}`,
      '缩小绑定范围或创建更大的 Buffer',
    );
  }
  const safeAlignment =
    Number.isSafeInteger(alignment) && alignment > 0 ? alignment : 1;
  if (offsetBytes % safeAlignment !== 0) {
    invalid(
      `${label} 的 offsetBytes ${offsetBytes} 未按 uniformBufferOffsetAlignment=${safeAlignment} 对齐`,
      'Uniform Buffer 偏移必须是 uniformBufferOffsetAlignment 的整数倍',
      { offsetBytes, alignment: safeAlignment },
    );
  }
  return Object.freeze({ offsetBytes, sizeBytes });
}
