/**
 * WebGPU 边界层（G4a + G4b-1，ADR-0024）：DOM-free 结构化设备边界、数值常量、
 * 格式 / 枚举映射、Capability / Limits 探测与求交，以及资源 / 着色器 / 管线 /
 * BindGroup 层（`WebGPUResources`）。
 *
 * WebGPU `GraphicsDevice` 后端（帧状态机、RenderPassEncoder / draw、RenderTarget /
 * 屏幕目标、readPixels / 截图、mipmap 生成）与真实浏览器 / 真机验证属 G4b-2+。
 */

export * from './context';
export * from './constants';
export * from './formats';
export {
  WebGPUResources,
} from './resources';
export type { WebGPUResourcesOptions } from './resources';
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
