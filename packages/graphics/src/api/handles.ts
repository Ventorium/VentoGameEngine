/**
 * GPU 资源句柄。
 *
 * 句柄而不是平台对象（`docs/architecture/07-graphics-abstraction.md` §2）：
 * 数字（品牌类型）可序列化、可编码进指令流，是将来走原生后端的前提。
 * 后端内部维护 handle → 平台资源的映射。
 * 句柄 id 进程内全局唯一且不复用，跨设备引用会被本地资源表拒绝。
 */

declare const handleBrand: unique symbol;

export type BufferHandle = number & { readonly [handleBrand]: 'buffer' };
export type TextureHandle = number & { readonly [handleBrand]: 'texture' };
export type SamplerHandle = number & { readonly [handleBrand]: 'sampler' };
export type ShaderHandle = number & { readonly [handleBrand]: 'shader' };
export type PipelineHandle = number & { readonly [handleBrand]: 'pipeline' };
export type BindGroupLayoutHandle = number & { readonly [handleBrand]: 'bind-group-layout' };
export type BindGroupHandle = number & { readonly [handleBrand]: 'bind-group' };

/** 可被 `GraphicsDevice.destroy()` 释放的资源句柄。RenderTarget 走自己的 destroy()。 */
export type ResourceHandle =
  | BufferHandle
  | TextureHandle
  | SamplerHandle
  | ShaderHandle
  | PipelineHandle
  | BindGroupLayoutHandle
  | BindGroupHandle;
