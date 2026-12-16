/**
 * WebGPU mipmap 生成全屏 blit 的固定描述符构造（DOM-free，P1 切片）。
 *
 * 职责：集中构造 `WebGPUResources` 内部 mip 链生成与真实浏览器 raw 验证共用的
 * bind group layout / sampler / pipeline layout / render pipeline / bind group /
 * render pass / texture view 描述符，保证引擎集成与真实设备验证使用的描述一致，
 * 避免两处漂移。
 *
 * 约束：
 * - WGSL 唯一来源是 `assets/shaders/mipmap-blit.wgsl`（经 `mipmap-blit-wgsl.ts` 提供），
 *   不在此处写任何手写着色器文本，也不做运行时转译；
 * - 描述符字段名 / 枚举值与真实 WebGPU 规范一致；纯数据对象，不接触设备 / DOM；
 * - 不按后端名分支；不记录 / 缓存设备对象（缓存由 `WebGPUResources` 管理）。
 */

import type { PixelFormat } from '../api/render-target';
import { WebGPUShaderStage } from './constants';
import type {
  WebGPUBindGroupDescriptor,
  WebGPUBindGroupLayout,
  WebGPUBindGroupLayoutDescriptor,
  WebGPUPipelineLayout,
  WebGPUPipelineLayoutDescriptor,
  WebGPURenderPassDescriptor,
  WebGPURenderPipeline,
  WebGPURenderPipelineDescriptor,
  WebGPUSampler,
  WebGPUSamplerDescriptor,
  WebGPUShaderModule,
  WebGPUShaderModuleDescriptor,
  WebGPUTextureView,
  WebGPUTextureViewDescriptor,
} from './context';
import { pixelFormatToWebGPUFormat } from './formats';
import { MIPMAP_BLIT_WGSL } from './mipmap-blit-wgsl';

/** 内部 blit 着色器模块 / 资源标签前缀（诊断用途）。 */
export const MIPMAP_BLIT_SHADER_LABEL = 'webgpu:mipmap-blit';

/** `assets/shaders/mipmap-blit.wgsl` 的固定入口点。 */
export const MIPMAP_BLIT_ENTRY_POINTS = Object.freeze({
  vertex: 'vs_main',
  fragment: 'fs_main',
} as const);

/** `createShaderModule` 描述符：默认使用生成的 `MIPMAP_BLIT_WGSL`。 */
export function buildMipmapBlitShaderModuleDescriptor(
  code: string = MIPMAP_BLIT_WGSL,
): WebGPUShaderModuleDescriptor {
  return {
    label: MIPMAP_BLIT_SHADER_LABEL,
    code,
  };
}

/**
 * group 0 binding 0 = 源纹理（float / 2d，fragment 可见），
 * group 0 binding 1 = 采样器（filtering，fragment 可见）。
 */
export function buildMipmapBlitBindGroupLayoutDescriptor(): WebGPUBindGroupLayoutDescriptor {
  return {
    label: `${MIPMAP_BLIT_SHADER_LABEL}:layout`,
    entries: [
      {
        binding: 0,
        visibility: WebGPUShaderStage.FRAGMENT,
        texture: { sampleType: 'float', viewDimension: '2d' },
      },
      {
        binding: 1,
        visibility: WebGPUShaderStage.FRAGMENT,
        sampler: { type: 'filtering' },
      },
    ],
  };
}

/** 显式 pipeline layout（group 0 使用 mipmap blit bind group layout）。 */
export function buildMipmapBlitPipelineLayoutDescriptor(
  bindGroupLayout: WebGPUBindGroupLayout,
): WebGPUPipelineLayoutDescriptor {
  return {
    label: `${MIPMAP_BLIT_SHADER_LABEL}:pipeline-layout`,
    bindGroupLayouts: [bindGroupLayout],
  };
}

/**
 * 源采样器：linear + clamp-to-edge。
 *
 * 片段着色器用 `textureSampleLevel(..., 0.0)` 固定采样源 mip 视图的 LOD 0；
 * 目标像素中心恰好落在源 2×2 texel 块中心，linear 过滤得到 2×2 平均。
 */
export function buildMipmapBlitSamplerDescriptor(): WebGPUSamplerDescriptor {
  return {
    label: `${MIPMAP_BLIT_SHADER_LABEL}:sampler`,
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
    addressModeW: 'clamp-to-edge',
    magFilter: 'linear',
    minFilter: 'linear',
    mipmapFilter: 'linear',
    maxAnisotropy: 1,
  };
}

/** 源 / 目标 mip 单层 2D 视图描述（`baseMipLevel`，`mipLevelCount: 1`）。 */
export function buildMipmapBlitViewDescriptor(
  baseMipLevel: number,
  label?: string,
): WebGPUTextureViewDescriptor {
  return {
    ...(label === undefined ? {} : { label }),
    dimension: '2d',
    aspect: 'all',
    baseMipLevel,
    mipLevelCount: 1,
  };
}

/** 单个格式的 blit 渲染管线描述（无顶点缓冲 / 无混合 / 单采样 / 无深度）。 */
export interface MipmapBlitRenderPipelineOptions {
  readonly module: WebGPUShaderModule;
  readonly layout: WebGPUPipelineLayout;
  readonly format: PixelFormat;
  readonly label?: string;
}

/** `GPURenderPipelineDescriptor`：全屏三角形（vertex_index）+ 复制式片段输出。 */
export function buildMipmapBlitRenderPipelineDescriptor(
  options: MipmapBlitRenderPipelineOptions,
): WebGPURenderPipelineDescriptor {
  const targetFormat = pixelFormatToWebGPUFormat(options.format);
  return {
    label: options.label ?? `${MIPMAP_BLIT_SHADER_LABEL}:${targetFormat}`,
    layout: options.layout,
    vertex: {
      module: options.module,
      entryPoint: MIPMAP_BLIT_ENTRY_POINTS.vertex,
      buffers: [],
    },
    primitive: {
      topology: 'triangle-list',
      cullMode: 'none',
    },
    multisample: { count: 1 },
    fragment: {
      module: options.module,
      entryPoint: MIPMAP_BLIT_ENTRY_POINTS.fragment,
      targets: [{ format: targetFormat }],
    },
  };
}

/** `createBindGroup` 描述符选项（资源为原生句柄，ADR-0026）。 */
export interface MipmapBlitBindGroupOptions {
  readonly layout: WebGPUBindGroupLayout;
  readonly sourceView: WebGPUTextureView;
  readonly sampler: WebGPUSampler;
  readonly label?: string;
}

/** group 0：binding 0 = 源 mip 视图，binding 1 = blit 采样器。 */
export function buildMipmapBlitBindGroupDescriptor(
  options: MipmapBlitBindGroupOptions,
): WebGPUBindGroupDescriptor {
  return {
    ...(options.label === undefined ? {} : { label: options.label }),
    layout: options.layout,
    entries: [
      { binding: 0, resource: options.sourceView },
      { binding: 1, resource: options.sampler },
    ],
  };
}

/** RenderPass 选项：单个目标 mip 视图作为颜色附件。 */
export interface MipmapBlitRenderPassOptions {
  readonly targetView: WebGPUTextureView;
  readonly label?: string;
}

/**
 * 单级 blit 的 RenderPass 描述：clear + store，全屏三角形覆盖整个目标 mip；
 * 无深度 / 模板附件，不设置显式视口（WebGPU 默认视口即整个附件）。
 */
export function buildMipmapBlitRenderPassDescriptor(
  options: MipmapBlitRenderPassOptions,
): WebGPURenderPassDescriptor {
  return {
    ...(options.label === undefined ? {} : { label: options.label }),
    colorAttachments: [
      {
        view: options.targetView,
        clearValue: { r: 0, g: 0, b: 0, a: 0 },
        loadOp: 'clear',
        storeOp: 'store',
      },
    ],
  };
}

/** 供调用方引用的管线句柄类型别名（避免重复导入）。 */
export type MipmapBlitRenderPipeline = WebGPURenderPipeline;
