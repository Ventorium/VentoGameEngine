/**
 * 正交 / 等距网格投影（纯数学，与业务层瓦片地图的投影公式对齐）。
 *
 * 坐标约定（与业务层 `TileMap` 的 `gridToWorld` / `worldToGrid` 在 `scale = 1` 时逐点一致）：
 * - 网格坐标 `(column, row)`：column 向右、row 向下；
 * - `gridToWorld` 返回格子中心（正交格中心 / 等距菱形中心），世界坐标 x 向右、y 向下；
 * - 正交：`x = originX + (column + 0.5) * tileWidth * scale`，
 *   `y = originY + (row + 0.5) * tileHeight * scale - elevation * elevationStep * scale`；
 * - 等距：`x = originX + ((column - row) * tileWidth * scale) / 2`，
 *   `y = originY + ((column + row) * tileHeight * scale) / 2 - elevation * elevationStep * scale`；
 * - `scale` 只缩放瓦片尺寸、仰角步长与网格相对原点，不缩放 `originX/originY`；
 * - `worldToGrid` 不做边界检查，按半开区间向下取整归属格子；传入 `elevation` 抵消抬升。
 */

import {
  assertNoUnknownKeys,
  fail,
  isRecord,
  readFiniteNumber,
  readNonNegativeFinite,
  readPositiveFinite,
} from './validation';

export type TileProjection = 'orthographic' | 'isometric';

export interface TileProjectionConfig {
  readonly projection: TileProjection;
  readonly tileWidth: number;
  readonly tileHeight: number;
  readonly elevationStep?: number;
  readonly originX?: number;
  readonly originY?: number;
  readonly scale?: number;
}

export interface ResolvedTileProjection {
  readonly projection: TileProjection;
  readonly tileWidth: number;
  readonly tileHeight: number;
  readonly elevationStep: number;
  readonly originX: number;
  readonly originY: number;
  readonly scale: number;
}

export interface WorldPosition {
  readonly x: number;
  readonly y: number;
}

export interface GridPosition {
  readonly column: number;
  readonly row: number;
}

const PROJECTION_KEYS = [
  'projection',
  'tileWidth',
  'tileHeight',
  'elevationStep',
  'originX',
  'originY',
  'scale',
] as const;

const PROJECTION_HINT = 'use "orthographic" or "isometric"';
const TILE_SIZE_HINT = 'tileWidth / tileHeight 必须是 > 0 的有限数字（世界单位）';
const ELEVATION_STEP_HINT = 'elevationStep 必须是 >= 0 的有限数字；省略时为 0';
const ORIGIN_HINT = 'originX / originY 必须是有限数字（世界单位，缺省 0）';
const SCALE_HINT = 'scale 必须是 > 0 的有限数字（缺省 1）；缩放瓦片尺寸与仰角步长，不缩放原点';
const COLUMN_HINT = 'column / row 必须是有限数字（网格坐标，可为负数或越界）';
const ELEVATION_HINT = 'elevation 必须是 >= 0 的有限数字（省略时为 0）';
const WORLD_HINT = 'worldX / worldY 必须是有限数字（世界坐标）';

/**
 * 从记录中读取并校验投影字段（供独立投影配置与 `TileMapRenderOptions` 共用）。
 * 调用方负责先确认 `raw` 是对象且已处理未知字段。
 */
export function readProjectionFields(
  raw: Readonly<Record<string, unknown>>,
  path: string,
): ResolvedTileProjection {
  const rawProjection = raw['projection'];
  if (rawProjection !== 'orthographic' && rawProjection !== 'isometric') {
    fail(
      `${path}.projection`,
      `invalid projection "${String(rawProjection)}"`,
      PROJECTION_HINT,
      { received: rawProjection },
    );
  }
  const tileWidth = readPositiveFinite(raw['tileWidth'], `${path}.tileWidth`, TILE_SIZE_HINT);
  const tileHeight = readPositiveFinite(raw['tileHeight'], `${path}.tileHeight`, TILE_SIZE_HINT);
  const elevationStep =
    raw['elevationStep'] === undefined
      ? 0
      : readNonNegativeFinite(raw['elevationStep'], `${path}.elevationStep`, ELEVATION_STEP_HINT);
  const originX =
    raw['originX'] === undefined ? 0 : readFiniteNumber(raw['originX'], `${path}.originX`, ORIGIN_HINT);
  const originY =
    raw['originY'] === undefined ? 0 : readFiniteNumber(raw['originY'], `${path}.originY`, ORIGIN_HINT);
  const scale =
    raw['scale'] === undefined ? 1 : readPositiveFinite(raw['scale'], `${path}.scale`, SCALE_HINT);

  const scaledWidth = tileWidth * scale;
  const scaledHeight = tileHeight * scale;
  if (!Number.isFinite(scaledWidth) || scaledWidth <= 0) {
    fail(`${path}.scale`, 'tileWidth * scale overflows to a non-finite value', SCALE_HINT);
  }
  if (!Number.isFinite(scaledHeight) || scaledHeight <= 0) {
    fail(`${path}.scale`, 'tileHeight * scale overflows to a non-finite value', SCALE_HINT);
  }
  if (elevationStep !== 0 && !Number.isFinite(elevationStep * scale)) {
    fail(`${path}.scale`, 'elevationStep * scale overflows to a non-finite value', SCALE_HINT);
  }

  return { projection: rawProjection, tileWidth, tileHeight, elevationStep, originX, originY, scale };
}

/**
 * 校验独立投影配置（严格拒绝未知字段）并填入默认值：
 * `elevationStep = 0`、`originX = 0`、`originY = 0`、`scale = 1`。
 */
export function resolveTileProjection(raw: unknown, path = 'projection'): ResolvedTileProjection {
  if (!isRecord(raw)) {
    fail(path, 'projection config must be an object', 'provide { projection, tileWidth, tileHeight, ... }');
  }
  assertNoUnknownKeys(raw, PROJECTION_KEYS, path);
  return readProjectionFields(raw, path);
}

/** 使用已校验投影配置计算格子中心世界坐标（内部快速路径，不重复校验）。 */
export function gridToWorldResolved(
  column: number,
  row: number,
  projection: ResolvedTileProjection,
  elevation: number,
): WorldPosition {
  const tileWidth = projection.tileWidth * projection.scale;
  const tileHeight = projection.tileHeight * projection.scale;
  const elevationStep = projection.elevationStep * projection.scale;
  if (projection.projection === 'orthographic') {
    return {
      x: projection.originX + (column + 0.5) * tileWidth,
      y: projection.originY + (row + 0.5) * tileHeight - elevation * elevationStep,
    };
  }
  return {
    x: projection.originX + ((column - row) * tileWidth) / 2,
    y: projection.originY + ((column + row) * tileHeight) / 2 - elevation * elevationStep,
  };
}

/** 使用已校验投影配置把世界坐标映射到所在网格（内部快速路径，不重复校验）。 */
export function worldToGridResolved(
  worldX: number,
  worldY: number,
  projection: ResolvedTileProjection,
  elevation: number,
): GridPosition {
  const tileWidth = projection.tileWidth * projection.scale;
  const tileHeight = projection.tileHeight * projection.scale;
  const elevationStep = projection.elevationStep * projection.scale;
  const adjustedY = worldY + elevation * elevationStep;
  if (projection.projection === 'orthographic') {
    return {
      column: Math.floor((worldX - projection.originX) / tileWidth),
      row: Math.floor((adjustedY - projection.originY) / tileHeight),
    };
  }
  const u = (worldX - projection.originX) / (tileWidth / 2);
  const v = (adjustedY - projection.originY) / (tileHeight / 2);
  const fx = (u + v) / 2;
  const fy = (v - u) / 2;
  return {
    column: Math.floor(fx + 0.5),
    row: Math.floor(fy + 0.5),
  };
}

/**
 * 网格坐标 `(column, row)` + 仰角 → 格子中心世界坐标。
 *
 * - 正交：格中心 `(originX + (column + 0.5) * tw, originY + (row + 0.5) * th - elevation * step)`；
 * - 等距：菱形中心 `(originX + ((column - row) * tw) / 2, originY + ((column + row) * th) / 2 - elevation * step)`；
 * - 不做地图边界检查；非有限参数或非法配置抛 `EngineError('INVALID_ARGUMENT')`（带 path/hint）。
 */
export function gridToWorld(
  column: number,
  row: number,
  config: TileProjectionConfig,
  elevation = 0,
): WorldPosition {
  const projection = resolveTileProjection(config, 'projection');
  const col = readFiniteNumber(column, 'column', COLUMN_HINT);
  const gridRow = readFiniteNumber(row, 'row', COLUMN_HINT);
  const level = readNonNegativeFinite(elevation, 'elevation', ELEVATION_HINT);
  return gridToWorldResolved(col, gridRow, projection, level);
}

/**
 * 世界坐标 → 所在网格坐标（正交按矩形格、等距按菱形格，边界按半开区间归属）。
 *
 * 不做边界检查，可能返回负数或越界坐标；传入 `elevation` 抵消对应格子的抬升。
 * 与 `gridToWorld` 在相同投影配置与相同仰角下互逆（等距按业务层约定四舍五入到最近格中心）。
 */
export function worldToGrid(
  worldX: number,
  worldY: number,
  config: TileProjectionConfig,
  elevation = 0,
): GridPosition {
  const projection = resolveTileProjection(config, 'projection');
  const wx = readFiniteNumber(worldX, 'worldX', WORLD_HINT);
  const wy = readFiniteNumber(worldY, 'worldY', WORLD_HINT);
  const level = readNonNegativeFinite(elevation, 'elevation', ELEVATION_HINT);
  return worldToGridResolved(wx, wy, projection, level);
}
