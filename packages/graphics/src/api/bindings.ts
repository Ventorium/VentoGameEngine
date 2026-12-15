/**
 * 绑定组（BindGroup）与绑定组布局（BindGroupLayout）。
 *
 * 绑定描述全部是可序列化的纯数据，只引用句柄，不携带平台对象；
 * 命名与语义与 WebGPU 的 `@group` / `@binding` 模型对齐（WGSL 是唯一事实来源）。
 */

import type { BufferHandle, BindGroupLayoutHandle, SamplerHandle, TextureHandle } from './handles';

export type ShaderStage = 'vertex' | 'fragment' | 'compute';

export type BindGroupLayoutEntryKind =
  | 'uniform-buffer'
  | 'texture'
  | 'sampler'
  | 'storage-buffer'
  | 'storage-texture';

/** 单个绑定点的声明。`visibility` 至少包含一个着色器阶段。 */
export interface BindGroupLayoutEntry {
  /** 绑定号（`@binding`），非负整数；同一 layout 内唯一。 */
  readonly binding: number;
  readonly visibility: readonly ShaderStage[];
  readonly kind: BindGroupLayoutEntryKind;
}

/** 管线布局：一组绑定点的声明，按 group index 传给 `PipelineDesc.bindGroupLayouts`。 */
export interface BindGroupLayoutDesc {
  readonly label?: string;
  readonly entries: readonly BindGroupLayoutEntry[];
}

export interface BindGroupBufferEntry {
  readonly binding: number;
  readonly buffer: BufferHandle;
  /** 相对 buffer 起点的字节偏移，缺省 0。 */
  readonly offsetBytes?: number;
  /** 绑定的字节长度，缺省为 `buffer.size - offsetBytes`；必须大于 0。 */
  readonly sizeBytes?: number;
}

export interface BindGroupTextureEntry {
  readonly binding: number;
  readonly texture: TextureHandle;
}

export interface BindGroupSamplerEntry {
  readonly binding: number;
  readonly sampler: SamplerHandle;
}

/**
 * 按 binding 绑定 buffer / texture / sampler 的联合。
 * 布局声明的 kind 决定应采用哪一个分支。
 */
export type BindGroupEntry =
  | BindGroupBufferEntry
  | BindGroupTextureEntry
  | BindGroupSamplerEntry;

export interface BindGroupDesc {
  readonly label?: string;
  readonly layout: BindGroupLayoutHandle;
  readonly entries: readonly BindGroupEntry[];
}
