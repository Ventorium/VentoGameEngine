/**
 * `@ventogame/assets-graphics` — `@ventogame/assets` 的 `AssetUploader` 生产化适配器。
 *
 * 依赖方向：本包 → `@ventogame/assets`（`AssetUploader` 契约）、`@ventogame/graphics`
 * （后端无关 `GraphicsDevice`）、`@ventogame/core`（`EngineError`）。
 */

export {
  createGraphicsAssetUploader,
  GraphicsAssetUploader,
} from './uploader';
export { isGraphicsUploadedResource } from './types';
export type {
  GraphicsAssetPayload,
  GraphicsAssetUploaderOptions,
  GraphicsAssetUploaderStats,
  GraphicsBufferPayload,
  GraphicsBufferResource,
  GraphicsTextureDataSource,
  GraphicsTexturePayload,
  GraphicsTexturePayloadInput,
  GraphicsTexturePixelsPayload,
  GraphicsTextureResource,
  GraphicsUploadedResource,
} from './types';
export { estimateTextureAllocationBytes } from './validation';
