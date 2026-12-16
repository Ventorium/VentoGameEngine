/**
 * WebGL2 边界层：DOM-free 结构化 context、GL 常量、Capability / Limits 探测，
 * 以及 G2b 前置的 BindingPlan 与纹理 kind 门控契约。
 *
 * WebGL2 GraphicsDevice / Renderer 后端实现（G2b）接入本边界。
 */

export * from './context';
export * from './constants';
/** 常量命名空间：`GL.TRIANGLES`、`GL.ARRAY_BUFFER` 等（与具名 export 等价）。 */
export * as GL from './constants';
export {
  probeWebGL2Capabilities,
  probeWebGL2Limits,
  resolveWebGL2DeviceCapabilities,
  resolveWebGL2DeviceLimits,
  WEBGL2_DEFAULT_MAX_BIND_GROUPS,
  WEBGL2_DEFAULT_MAX_BUFFER_SIZE,
  WEBGL2_L0_IMPLEMENTED_CAPABILITIES,
  WEBGL2_L0_IMPLEMENTED_LIMITS_PROFILE,
} from './capabilities';
export type { WebGL2LimitsOptions, WebGL2ImplementedLimitsProfile } from './capabilities';
export {
  assertWebGL2ShaderTextureKind,
  bindingPlanKey,
  buildWebGL2BindingPlan,
  resolveWebGL2UniformBindingRange,
} from './binding-plan';
export type {
  PlannedTexture,
  PlannedUniformBlock,
  RenderStage,
  WebGL2BindingPlan,
  WebGL2BindingPlanInput,
} from './binding-plan';

export { WebGL2GraphicsDevice } from './device';
export type { WebGL2GraphicsDeviceOptions } from './device';
export { WebGL2RenderTarget } from './render-target';
export type { WebGL2RenderTargetHooks } from './render-target';
