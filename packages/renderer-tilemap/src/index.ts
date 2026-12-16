/**
 * `@ventogame/renderer-tilemap` — 通用 2D 瓦片地图渲染器（后端无关、纯数据 + Sprite 组装）。
 *
 * 只依赖 `@ventogame/core`（错误）、`@ventogame/renderer-2d`（`Sprite` / `SpriteUvRect` 类型）
 * 与 `@ventogame/graphics`（`TextureHandle` 类型）；不依赖游戏业务层、平台 / DOM / Node。
 */

export {
  buildTileMapSprites,
  drawTileMap,
  submitTileMapSprites,
  TileMapRenderer,
} from './tilemap-renderer';
export type {
  TileBounds,
  TileCellValue,
  TileCullingOptions,
  TileMapLayerOptions,
  TileMapRenderOptions,
  TileMapRenderResult,
  TileMapRenderStats,
  TileMapSpriteSink,
  TileSortMode,
} from './tilemap-renderer';

export { gridToWorld, resolveTileProjection, worldToGrid } from './projection';
export type {
  GridPosition,
  ResolvedTileProjection,
  TileProjection,
  TileProjectionConfig,
  WorldPosition,
} from './projection';

export { atlasPixelsToUvRect } from './atlas';
export type { PixelRect, TileAtlas, TileAtlasTileDef } from './atlas';
