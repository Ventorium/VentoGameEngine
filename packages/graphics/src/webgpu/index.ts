/**
 * WebGPU 边界层（G4a + G4b-1 + G4b-2a + G4b-2b + mipmap 生成，ADR-0024 / ADR-0025 / ADR-0026）：
 * DOM-free 结构化设备边界、数值常量、格式 / 枚举映射、Capability / Limits 探测与求交，
 * 资源 / 着色器 / 管线 / BindGroup 层（`WebGPUResources`，含 `mipmaps: true` 纹理在
 * 完整 mip0 上传后的内部 blit mip 链生成与缓存），以及 L0 `GraphicsDevice` 实现
 * （`WebGPUDevice`：RenderTarget / 屏幕目标、帧状态机、RenderPassEncoder / draw、
 * BindGroup 绘制时解析、异步像素回读 `readPixelsAsync`）。
 *
 * 本切片仍不包括：MSAA resolve / readback、MRT、device lost 事件与微信 / Android / iOS /
 * 真机 WebGPU 验证（真实 headless Chrome 的 raw blit 验证见 examples/web-gpu-demo）。
 */

export * from './context';
export * from './constants';
export * from './formats';
export { MIPMAP_BLIT_WGSL } from './mipmap-blit-wgsl';
export {
  MIPMAP_BLIT_ENTRY_POINTS,
  MIPMAP_BLIT_SHADER_LABEL,
  buildMipmapBlitBindGroupDescriptor,
  buildMipmapBlitBindGroupLayoutDescriptor,
  buildMipmapBlitPipelineLayoutDescriptor,
  buildMipmapBlitRenderPassDescriptor,
  buildMipmapBlitRenderPipelineDescriptor,
  buildMipmapBlitSamplerDescriptor,
  buildMipmapBlitShaderModuleDescriptor,
  buildMipmapBlitViewDescriptor,
} from './mipmap-blit';
export type {
  MipmapBlitBindGroupOptions,
  MipmapBlitRenderPassOptions,
  MipmapBlitRenderPipeline,
  MipmapBlitRenderPipelineOptions,
} from './mipmap-blit';
export {
  WebGPUResources,
} from './resources';
export type {
  WebGPUBindGroupInfo,
  WebGPUBufferInfo,
  WebGPUPipelineInfo,
  WebGPUResourcesOptions,
  WebGPUTargetColorTextureDescriptor,
  WebGPUTargetDepthTextureDescriptor,
  WebGPUTextureInfo,
} from './resources';
export {
  WebGPUDevice,
} from './device';
export type {
  WebGPUDeviceOptions,
  WebGPUScreenProvider,
} from './device';
export {
  WebGPURenderTarget,
} from './render-target';
export type { WebGPURenderTargetHooks } from './render-target';
export {
  WebGPUFrameEncoder,
} from './pass-encoder';
export type {
  WebGPUFrameHost,
  WebGPUPassClearValues,
  WebGPUPassTargetInfo,
} from './pass-encoder';
export {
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
} from './capabilities';
export type { WebGPUImplementedLimitsProfile } from './capabilities';
