/**
 * `@ventogame/renderer-3d` 公共 API（P6 首个 3D 垂直切片）。
 *
 * 模块边界：仅依赖 `@ventogame/core` 与 `@ventogame/graphics`，所有 GPU 操作都经统一
 * `GraphicsDevice` API；不包含 DOM / Node / 文件系统 / 网络 / 墙钟 / 随机 / 平台 / 渠道代码，
 * 不按后端名分支，不包含手写 GLSL 或运行时着色器转译。
 */

export * from './validation';
export * from './math3d';
export * from './mesh';
export * from './material';
export * from './shader';
export * from './renderer';
export * from './gltf';
