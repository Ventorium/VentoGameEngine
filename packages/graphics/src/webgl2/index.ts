/**
 * WebGL2 边界层（G0）：DOM-free 结构化 context、GL 常量与 Capability / Limits 探测。
 *
 * 这里不包含 WebGL2 GraphicsDevice / Renderer 后端实现；后端将在后续切片接入本边界。
 */

export * from './context';
export * from './constants';
/** 常量命名空间：`GL.TRIANGLES`、`GL.ARRAY_BUFFER` 等（与具名 export 等价）。 */
export * as GL from './constants';
export {
  probeWebGL2Capabilities,
  probeWebGL2Limits,
  resolveWebGL2DeviceCapabilities,
  WEBGL2_L0_IMPLEMENTED_CAPABILITIES,
  WEBGL2_DEFAULT_MAX_BIND_GROUPS,
  WEBGL2_DEFAULT_MAX_BUFFER_SIZE,
} from './capabilities';
export type { WebGL2LimitsOptions } from './capabilities';
