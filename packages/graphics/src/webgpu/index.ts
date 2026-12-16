/**
 * WebGPU 边界层（G4a + G4b-1 + G4b-2a，ADR-0024）：DOM-free 结构化设备边界、数值常量、
 * 格式 / 枚举映射、Capability / Limits 探测与求交，资源 / 着色器 / 管线 / BindGroup 层
 * （`WebGPUResources`），以及 L0 `GraphicsDevice` 实现（`WebGPUDevice`：RenderTarget /
 * 屏幕目标、帧状态机、RenderPassEncoder / draw、BindGroup 绘制时解析）。
 *
 * 异步像素回读（G4b-2b）、mipmap 生成、MSAA resolve、MRT 与真实浏览器 / 真机验证不在本切片。
 */

export * from './context';
export * from './constants';
export * from './formats';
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
