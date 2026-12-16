/**
 * `@ventogame/environment-renderer` — P3 环境渲染包（后端无关）。
 *
 * 消费 `@ventogame/environment` 的全局环境参数块（96 字节 UBO），提供：
 * - `environmentShaderFromGenerated` / `environmentShaderFromWgsl`：天空 / 天气 pass 着色器描述 helper；
 * - `EnvironmentUniformBuffer`：按 `uniformVersion` 只在变化时上传一次的显式 UBO；
 * - `EnvironmentSkyRenderer` / `EnvironmentWeatherRenderer`：全屏三角形 Sky / Weather pass。
 *
 * 只依赖 `@ventogame/core` / `@ventogame/environment` / `@ventogame/graphics`；
 * 无 DOM / 平台 API / 文件系统 / 后端名分支 / 手写 GLSL / 运行时转译。
 */

export {
  environmentShaderFromGenerated,
  environmentShaderFromWgsl,
} from './shader';
export type {
  EnvironmentShader,
  EnvironmentWgslShaderOptions,
} from './shader';

export { EnvironmentUniformBuffer } from './uniform-buffer';
export type { EnvironmentUniformBufferOptions } from './uniform-buffer';

export {
  EnvironmentSkyRenderer,
  EnvironmentSurfaceRenderer,
  EnvironmentWeatherRenderer,
  EnvironmentFullscreenPassRenderer,
  createEnvironmentSkyRenderer,
  createEnvironmentSurfaceRenderer,
  createEnvironmentWeatherRenderer,
  createEnvironmentFullscreenPassRenderer,
} from './pass-renderer';
export type {
  EnvironmentPassOptions,
  EnvironmentPassRenderer,
  EnvironmentPassStats,
} from './pass-renderer';
