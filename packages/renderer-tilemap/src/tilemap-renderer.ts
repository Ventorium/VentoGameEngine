/**
 * 瓦片地图 → Sprite 列表组装与提交（纯数据 / 逻辑，不创建 GPU 资源）。
 *
 * 职责：
 * - 把正交 / 等距瓦片网格（可多层）按瓦片图集 UV 转成 `@ventogame/renderer-2d` 的 `Sprite`；
 * - 确定性图层 / 深度排序（`SpriteBatch` 按提交顺序绘制、不重排）；
 * - 可选世界 AABB 视锥裁剪（保留与可见矩形相交或相切的瓦片）；
 * - 可选的确定性动画帧选择（调用方传入帧索引，不使用任何时钟）；
 * - 可选的 `SpriteBatch` 兼容提交（仅调用 `add(sprite)`，原样传播 batch 错误）。
 *
 * 不拥有：纹理、`SpriteBatch`、`GraphicsDevice`、shader / pipeline / buffer。
 * 不依赖：游戏业务层、平台 / DOM / Node / 第三方库、后端名分支、时钟 / 随机数 / 定时器。
 */

import { EngineError } from '@ventogame/core';
import type { Sprite } from '@ventogame/renderer-2d';

import {
  resolveTileAtlas,
  selectAtlasUvRect,
  type ResolvedTileAtlas,
  type ResolvedTileAtlasTile,
  type TileAtlas,
} from './atlas';
import {
  gridToWorldResolved,
  readProjectionFields,
  type ResolvedTileProjection,
  type TileProjection,
} from './projection';
import {
  assertNoUnknownKeys,
  fail,
  isRecord,
  readFiniteNumber,
  readNonEmptyString,
  readNonNegativeFinite,
  readNonNegativeSafeInteger,
  readPositiveSafeInteger,
} from './validation';

export type TileCellValue = string | number | null | undefined;

/** 层内瓦片绘制顺序：`'depth'` 按投影画家算法；`'row-major'` 恒按 row 再 column 升序。 */
export type TileSortMode = 'depth' | 'row-major';

export interface TileBounds {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
}

export interface TileCullingOptions {
  /** 可见世界 AABB（例如 `camera.getVisibleBounds()`）；边界相交 / 相切均保留。 */
  readonly bounds: TileBounds;
}

export interface TileMapLayerOptions {
  /** 可选层标识（非空字符串，仅用于描述 / 调试）。 */
  readonly id?: string;
  /** 图层绘制顺序，升序先画；同值按「基础层先、layers 数组顺序」稳定。缺省 0。 */
  readonly layer?: number;
  /** 缺省继承基础层 rows。 */
  readonly rows?: number;
  /** 缺省继承基础层 columns。 */
  readonly columns?: number;
  /** 行主序扁平数组，长度必须等于 rows * columns。 */
  readonly tiles: readonly TileCellValue[];
  /** 与 tiles 同长度的格子抬升（非负有限数字）；省略时全 0。 */
  readonly elevation?: readonly number[];
  /** 图层 tint `[r,g,b,a]`，缺省 `[1,1,1,1]`。 */
  readonly tint?: readonly [number, number, number, number];
  /** 图层不透明度 `[0,1]`，乘到 tint alpha 上；缺省 1。 */
  readonly opacity?: number;
  /** 层内排序，缺省继承 options.sort（最终缺省 `'depth'`）。 */
  readonly sort?: TileSortMode;
}

export interface TileMapRenderOptions {
  readonly projection: TileProjection;
  readonly tileWidth: number;
  readonly tileHeight: number;
  readonly elevationStep?: number;
  readonly originX?: number;
  readonly originY?: number;
  readonly rows: number;
  readonly columns: number;
  /** 基础层扁平瓦片数组（行主序），长度必须等于 rows * columns。 */
  readonly tiles: readonly TileCellValue[];
  /** 基础层格子抬升（非负有限数字）；省略时全 0。 */
  readonly elevation?: readonly number[];
  /** 瓦片图集（纹理句柄 + tile id → UV 区域）。 */
  readonly atlas: TileAtlas;
  /** 叠加层；与基础层共享投影 / 瓦片尺寸 / 原点 / scale。 */
  readonly layers?: readonly TileMapLayerOptions[];
  /** 基础层绘制顺序，升序先画；缺省 0。 */
  readonly layer?: number;
  /** 统一缩放瓦片尺寸、仰角步长与网格相对原点（> 0，缺省 1）；不缩放 originX/Y。 */
  readonly scale?: number;
  /** 基础层 tint `[r,g,b,a]`，缺省 `[1,1,1,1]`。 */
  readonly tint?: readonly [number, number, number, number];
  /** 基础层不透明度 `[0,1]`，乘到 tint alpha 上；缺省 1。 */
  readonly opacity?: number;
  /** 所有层的缺省层内排序（可被 layer.sort 覆盖）；缺省 `'depth'`。 */
  readonly sort?: TileSortMode;
  /** 可选视锥裁剪；省略 / null 表示不裁剪。 */
  readonly culling?: TileCullingOptions | null;
  /** 动画帧索引（非负安全整数，缺省 0）；按 `frames[frame % frames.length]` 选帧。 */
  readonly animationFrame?: number;
}

export interface TileMapRenderStats {
  /** 所有层的非空瓦片总数（= emittedTiles + culledTiles）。 */
  readonly totalTiles: number;
  /** 实际生成的 Sprite 数（未裁剪）。 */
  readonly emittedTiles: number;
  /** 被 culling 剔除的非空瓦片数（未启用 culling 时为 0）。 */
  readonly culledTiles: number;
  /** 被跳过的空瓦片数（null / undefined / '' / gid 0）。 */
  readonly emptyTiles: number;
  /** 参与渲染的图层数（基础层 + 叠加层）。 */
  readonly layers: number;
}

export interface TileMapRenderResult {
  readonly sprites: Sprite[];
  readonly stats: TileMapRenderStats;
  /** 已解析投影配置（含默认值；未乘 scale 的 tileWidth/tileHeight 与 scale 分列）。 */
  readonly projection: ResolvedTileProjection;
}

/** 最小提交目标：真实 `SpriteBatch` 与其他实现 `add(sprite)` 的对象均满足。 */
export interface TileMapSpriteSink {
  add(sprite: Sprite): unknown;
}

const OPTION_KEYS = [
  'projection',
  'tileWidth',
  'tileHeight',
  'elevationStep',
  'originX',
  'originY',
  'rows',
  'columns',
  'tiles',
  'elevation',
  'atlas',
  'layers',
  'layer',
  'scale',
  'tint',
  'opacity',
  'sort',
  'culling',
  'animationFrame',
] as const;

const LAYER_KEYS = [
  'id',
  'layer',
  'rows',
  'columns',
  'tiles',
  'elevation',
  'tint',
  'opacity',
  'sort',
] as const;

const CULLING_KEYS = ['bounds'] as const;
const BOUNDS_KEYS = ['minX', 'minY', 'maxX', 'maxY'] as const;

const ROWS_HINT = 'rows / columns 必须是 >= 1 的安全整数（网格行列数）';
const TILES_HINT = 'tiles 必须是行主序扁平数组，长度等于 rows * columns；空瓦片用 null / undefined / "" / gid 0';
const CELL_HINT =
  '瓦片单元必须是 tile id 字符串、正整数 gid（0 表示空）、null 或 undefined；非空 id 必须存在于 atlas.tiles';
const ELEVATION_HINT =
  'elevation 必须是长度等于 rows * columns 的数组，每项为 >= 0 的有限数字（按行主序）';
const TINT_HINT = 'tint 必须是 4 个有限数字组成的数组 [r, g, b, a]';
const OPACITY_HINT = 'opacity 必须是 [0, 1] 内的有限数字';
const SORT_HINT = 'sort 必须是 "depth" 或 "row-major"';
const LAYER_HINT = 'layer 必须是有限数字（升序先画，缺省 0）';
const ANIMATION_HINT = 'animationFrame 必须是 >= 0 的安全整数（由调用方推进，不使用计时器）';
const CULLING_HINT = 'culling 必须是 { bounds: { minX, minY, maxX, maxY } } 或省略 / null（世界坐标 AABB）';
const BOUNDS_HINT = 'bounds 必须是 { minX, minY, maxX, maxY } 四个有限数字，且 minX <= maxX、minY <= maxY';

interface TileEntry {
  readonly column: number;
  readonly row: number;
  readonly flatIndex: number;
  readonly tileId: string;
  readonly atlasTile: ResolvedTileAtlasTile;
}

interface ValidatedGrid {
  readonly entries: TileEntry[];
  readonly emptyCount: number;
}

interface LayerPlan {
  readonly sourceOrder: number;
  readonly layerOrder: number;
  readonly sort: TileSortMode;
  readonly tint: readonly [number, number, number, number];
  readonly elevation: readonly number[] | null;
  readonly entries: TileEntry[];
  readonly emptyCount: number;
}

interface RenderPlan {
  readonly projection: ResolvedTileProjection;
  readonly atlas: ResolvedTileAtlas;
  readonly culling: TileBounds | null;
  readonly animationFrame: number;
  readonly layers: LayerPlan[];
  readonly totalTiles: number;
  readonly emptyTiles: number;
  readonly spriteWidth: number;
  readonly spriteHeight: number;
}

function knownTileHint(atlas: ResolvedTileAtlas): string {
  const ids = [...atlas.tiles.keys()];
  if (ids.length === 0) {
    return 'atlas.tiles 为空；请为引用的 tile id 添加图集区域';
  }
  const shown = ids.slice(0, 8).join(', ');
  const more = ids.length > 8 ? `, ... (${ids.length} total)` : '';
  return `add the tile id to atlas.tiles; known ids: ${shown}${more}`;
}

function readGridDimension(value: unknown, path: string): number {
  return readPositiveSafeInteger(value, path, ROWS_HINT);
}

function readGridCellCount(rows: number, columns: number, path: string): number {
  const total = rows * columns;
  if (!Number.isSafeInteger(total) || total <= 0) {
    fail(
      path,
      `rows * columns exceeds safe integer range (${String(rows)} * ${String(columns)})`,
      'reduce rows or columns so rows * columns is a safe integer',
    );
  }
  return total;
}

function readSortMode(raw: unknown, path: string): TileSortMode {
  if (raw !== 'depth' && raw !== 'row-major') {
    fail(path, `invalid sort mode "${String(raw)}"`, SORT_HINT);
  }
  return raw;
}

function readTint(raw: unknown, path: string): readonly [number, number, number, number] {
  if (!Array.isArray(raw) || raw.length !== 4) {
    fail(path, `tint must be an array of 4 finite numbers [r,g,b,a]`, TINT_HINT);
  }
  const r = readFiniteNumber(raw[0], `${path}[0]`, TINT_HINT);
  const g = readFiniteNumber(raw[1], `${path}[1]`, TINT_HINT);
  const b = readFiniteNumber(raw[2], `${path}[2]`, TINT_HINT);
  const a = readFiniteNumber(raw[3], `${path}[3]`, TINT_HINT);
  return [r, g, b, a];
}

function readOpacity(raw: unknown, path: string): number {
  const opacity = readFiniteNumber(raw, path, OPACITY_HINT);
  if (opacity < 0 || opacity > 1) {
    fail(path, `opacity must be within [0, 1] (got ${String(opacity)})`, OPACITY_HINT);
  }
  return opacity;
}

function resolveEffectiveTint(
  rawTint: unknown,
  rawOpacity: unknown,
  path: string,
): readonly [number, number, number, number] {
  const tint =
    rawTint === undefined
      ? ([1, 1, 1, 1] as const)
      : readTint(rawTint, `${path}.tint`);
  const opacity = rawOpacity === undefined ? 1 : readOpacity(rawOpacity, `${path}.opacity`);
  return [tint[0], tint[1], tint[2], tint[3] * opacity];
}

function readElevation(raw: unknown, path: string, expected: number): readonly number[] | null {
  if (raw === undefined) return null;
  if (!Array.isArray(raw)) {
    fail(path, 'elevation must be an array', ELEVATION_HINT);
  }
  if (raw.length !== expected) {
    fail(path, `elevation must have length ${expected} (rows * columns), got ${raw.length}`, ELEVATION_HINT);
  }
  const result = new Array<number>(expected);
  for (let i = 0; i < expected; i += 1) {
    result[i] = readNonNegativeFinite(raw[i], `${path}[${i}]`, ELEVATION_HINT);
  }
  return result;
}

interface ResolvedCell {
  readonly tileId: string;
  readonly atlasTile: ResolvedTileAtlasTile;
}

function resolveCell(raw: unknown, path: string, atlas: ResolvedTileAtlas): ResolvedCell | null {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw) || raw < 0) {
      fail(
        path,
        `tile gid must be a non-negative safe integer (0 = empty), got ${String(raw)}`,
        CELL_HINT,
      );
    }
    if (raw === 0) return null;
    const id = String(raw);
    const atlasTile = atlas.tiles.get(id);
    if (atlasTile === undefined) {
      fail(path, `unknown tile gid ${String(raw)}`, knownTileHint(atlas), { tileId: id });
    }
    return { tileId: id, atlasTile };
  }
  if (typeof raw === 'string') {
    const atlasTile = atlas.tiles.get(raw);
    if (atlasTile === undefined) {
      fail(path, `unknown tile id "${raw}"`, knownTileHint(atlas), { tileId: raw });
    }
    return { tileId: raw, atlasTile };
  }
  fail(path, `invalid tile cell of type ${typeof raw}`, CELL_HINT);
}

function resolveGrid(
  rawTiles: unknown,
  path: string,
  columns: number,
  expected: number,
  atlas: ResolvedTileAtlas,
): ValidatedGrid {
  if (!Array.isArray(rawTiles)) {
    fail(path, 'tiles must be an array', TILES_HINT);
  }
  if (rawTiles.length !== expected) {
    fail(
      path,
      `expected ${expected} tiles (rows * columns), got ${rawTiles.length}`,
      TILES_HINT,
    );
  }
  const entries: TileEntry[] = [];
  let emptyCount = 0;
  for (let index = 0; index < expected; index += 1) {
    const cellPath = `${path}[${index}]`;
    const resolved = resolveCell(rawTiles[index], cellPath, atlas);
    if (resolved === null) {
      emptyCount += 1;
      continue;
    }
    entries.push({
      column: index % columns,
      row: Math.floor(index / columns),
      flatIndex: index,
      tileId: resolved.tileId,
      atlasTile: resolved.atlasTile,
    });
  }
  return { entries, emptyCount };
}

function resolveCulling(raw: unknown, path: string): TileBounds | null {
  if (raw === undefined || raw === null) return null;
  if (!isRecord(raw)) {
    fail(path, 'culling must be an object { bounds } or null', CULLING_HINT);
  }
  assertNoUnknownKeys(raw, CULLING_KEYS, path);
  const rawBounds = raw['bounds'];
  const boundsPath = `${path}.bounds`;
  if (!isRecord(rawBounds)) {
    fail(boundsPath, 'bounds must be { minX, minY, maxX, maxY }', BOUNDS_HINT);
  }
  assertNoUnknownKeys(rawBounds, BOUNDS_KEYS, boundsPath);
  const minX = readFiniteNumber(rawBounds['minX'], `${boundsPath}.minX`, BOUNDS_HINT);
  const minY = readFiniteNumber(rawBounds['minY'], `${boundsPath}.minY`, BOUNDS_HINT);
  const maxX = readFiniteNumber(rawBounds['maxX'], `${boundsPath}.maxX`, BOUNDS_HINT);
  const maxY = readFiniteNumber(rawBounds['maxY'], `${boundsPath}.maxY`, BOUNDS_HINT);
  if (minX > maxX) {
    fail(`${boundsPath}.minX`, `minX must be <= maxX (got ${String(minX)} > ${String(maxX)})`, BOUNDS_HINT);
  }
  if (minY > maxY) {
    fail(`${boundsPath}.minY`, `minY must be <= maxY (got ${String(minY)} > ${String(maxY)})`, BOUNDS_HINT);
  }
  return { minX, minY, maxX, maxY };
}

function compareNumbers(a: number, b: number): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareTileEntries(a: TileEntry, b: TileEntry, sort: TileSortMode, projection: TileProjection): number {
  if (sort === 'depth' && projection === 'isometric') {
    const depthA = a.row + a.column;
    const depthB = b.row + b.column;
    const depthComparison = compareNumbers(depthA, depthB);
    if (depthComparison !== 0) return depthComparison;
    const columnComparison = compareNumbers(a.column, b.column);
    if (columnComparison !== 0) return columnComparison;
    return compareNumbers(a.row, b.row);
  }
  const rowComparison = compareNumbers(a.row, b.row);
  if (rowComparison !== 0) return rowComparison;
  return compareNumbers(a.column, b.column);
}

function validateAndPlan(rawOptions: unknown): RenderPlan {
  if (!isRecord(rawOptions)) {
    fail('options', 'render options must be an object', 'provide a TileMapRenderOptions object');
  }
  assertNoUnknownKeys(rawOptions, OPTION_KEYS, 'options');

  const projection = readProjectionFields(rawOptions, 'options');
  const rows = readGridDimension(rawOptions['rows'], 'options.rows');
  const columns = readGridDimension(rawOptions['columns'], 'options.columns');
  const baseCellCount = readGridCellCount(rows, columns, 'options.rows');

  const defaultSort =
    rawOptions['sort'] === undefined ? 'depth' : readSortMode(rawOptions['sort'], 'options.sort');
  const animationFrame =
    rawOptions['animationFrame'] === undefined
      ? 0
      : readNonNegativeSafeInteger(rawOptions['animationFrame'], 'options.animationFrame', ANIMATION_HINT);
  const culling = resolveCulling(rawOptions['culling'], 'options.culling');
  const atlas = resolveTileAtlas(rawOptions['atlas'], 'options.atlas');

  const spriteWidth = projection.tileWidth * projection.scale;
  const spriteHeight = projection.tileHeight * projection.scale;

  const baseLayerOrder =
    rawOptions['layer'] === undefined ? 0 : readFiniteNumber(rawOptions['layer'], 'options.layer', LAYER_HINT);
  const baseTint = resolveEffectiveTint(rawOptions['tint'], rawOptions['opacity'], 'options');
  const baseElevation = readElevation(rawOptions['elevation'], 'options.elevation', baseCellCount);
  const baseGrid = resolveGrid(
    rawOptions['tiles'],
    'options.tiles',
    columns,
    baseCellCount,
    atlas,
  );
  const basePlan: LayerPlan = {
    sourceOrder: 0,
    layerOrder: baseLayerOrder,
    sort: defaultSort,
    tint: baseTint,
    elevation: baseElevation,
    entries: baseGrid.entries,
    emptyCount: baseGrid.emptyCount,
  };

  const rawLayers = rawOptions['layers'];
  const layerPlans: LayerPlan[] = [];
  if (rawLayers !== undefined) {
    if (!Array.isArray(rawLayers)) {
      fail('options.layers', 'layers must be an array', 'provide an array of overlay layer definitions');
    }
    for (let index = 0; index < rawLayers.length; index += 1) {
      const layerPath = `options.layers[${index}]`;
      const rawLayer: unknown = rawLayers[index];
      if (!isRecord(rawLayer)) {
        fail(layerPath, 'layer must be an object', 'provide a TileMapLayerOptions object');
      }
      assertNoUnknownKeys(rawLayer, LAYER_KEYS, layerPath);
      if (rawLayer['id'] !== undefined) {
        readNonEmptyString(rawLayer['id'], `${layerPath}.id`, 'layer.id must be a non-empty string');
      }
      const layerOrder =
        rawLayer['layer'] === undefined
          ? 0
          : readFiniteNumber(rawLayer['layer'], `${layerPath}.layer`, LAYER_HINT);
      const layerRows =
        rawLayer['rows'] === undefined
          ? rows
          : readGridDimension(rawLayer['rows'], `${layerPath}.rows`);
      const layerColumns =
        rawLayer['columns'] === undefined
          ? columns
          : readGridDimension(rawLayer['columns'], `${layerPath}.columns`);
      const layerCellCount = readGridCellCount(layerRows, layerColumns, `${layerPath}.rows`);
      const layerSort =
        rawLayer['sort'] === undefined
          ? defaultSort
          : readSortMode(rawLayer['sort'], `${layerPath}.sort`);
      const layerTint = resolveEffectiveTint(rawLayer['tint'], rawLayer['opacity'], layerPath);
      const layerElevation = readElevation(
        rawLayer['elevation'],
        `${layerPath}.elevation`,
        layerCellCount,
      );
      const layerGrid = resolveGrid(
        rawLayer['tiles'],
        `${layerPath}.tiles`,
        layerColumns,
        layerCellCount,
        atlas,
      );
      layerPlans.push({
        sourceOrder: index + 1,
        layerOrder,
        sort: layerSort,
        tint: layerTint,
        elevation: layerElevation,
        entries: layerGrid.entries,
        emptyCount: layerGrid.emptyCount,
      });
    }
  }

  // 图层顺序：layer 升序；同值按「基础层（sourceOrder 0）先、layers 数组顺序」稳定。
  const orderedLayers = [basePlan, ...layerPlans].sort((a, b) => {
    const layerComparison = compareNumbers(a.layerOrder, b.layerOrder);
    if (layerComparison !== 0) return layerComparison;
    return compareNumbers(a.sourceOrder, b.sourceOrder);
  });

  let totalTiles = 0;
  let emptyTiles = 0;
  for (const layer of orderedLayers) {
    layer.entries.sort((a, b) => compareTileEntries(a, b, layer.sort, projection.projection));
    totalTiles += layer.entries.length;
    emptyTiles += layer.emptyCount;
  }

  return {
    projection,
    atlas,
    culling,
    animationFrame,
    layers: orderedLayers,
    totalTiles,
    emptyTiles,
    spriteWidth,
    spriteHeight,
  };
}

function isOutsideBounds(
  x: number,
  y: number,
  width: number,
  height: number,
  bounds: TileBounds,
): boolean {
  // 相交或相切（闭区间）都保留，只有完全在外侧才剔除。
  return (
    x > bounds.maxX ||
    x + width < bounds.minX ||
    y > bounds.maxY ||
    y + height < bounds.minY
  );
}

/**
 * 把瓦片地图转成 `Sprite[]`（纯函数）。
 *
 * - 先完整校验全部输入（含图集全部区域、全部图层形状 / 瓦片 / 仰角），通过后才生成；
 *   任何错误抛 `EngineError('INVALID_ARGUMENT')`（带 `details.path` 与 `hint`），不返回半成品；
 * - 每个瓦片 Sprite：`x = 格中心.x - width/2`、`y = 格中心.y - height/2`、`originX = originY = 0`、
 *   `width = tileWidth * scale`、`height = tileHeight * scale`，因此 Sprite 中心严格等于
 *   `gridToWorld(column, row, config, elevation)`；
 * - 绘制顺序：先按图层 `(layer 升序, 基础层优先/数组序)`，再按层内排序
 *   （`'depth'`：等距按 `row + column` 升序 → `column` 升序 → `row` 升序；正交与 `'row-major'` 均为
 *   `row` 升序 → `column` 升序）；
 * - 可选 `culling.bounds`：用 Sprite 轴对齐矩形与世界 AABB 做闭区间相交测试，完全在外才剔除；
 * - 空瓦片（null / undefined / '' / gid 0）跳过并计入 `stats.emptyTiles`；
 * - 不修改输入对象，不创建 / 销毁纹理或 GPU 资源。
 */
export function buildTileMapSprites(rawOptions: TileMapRenderOptions): TileMapRenderResult {
  const plan = validateAndPlan(rawOptions);
  const sprites: Sprite[] = [];
  let emittedTiles = 0;
  let culledTiles = 0;
  const width = plan.spriteWidth;
  const height = plan.spriteHeight;

  for (const layer of plan.layers) {
    const tint = layer.tint;
    for (const entry of layer.entries) {
      const elevation =
        layer.elevation === null ? 0 : (layer.elevation[entry.flatIndex] ?? 0);
      const center = gridToWorldResolved(entry.column, entry.row, plan.projection, elevation);
      const x = center.x - width / 2;
      const y = center.y - height / 2;

      if (plan.culling !== null && isOutsideBounds(x, y, width, height, plan.culling)) {
        culledTiles += 1;
        continue;
      }

      const uvRect = selectAtlasUvRect(entry.atlasTile, plan.animationFrame);
      const sprite: Sprite = {
        texture: plan.atlas.texture,
        x,
        y,
        width,
        height,
        originX: 0,
        originY: 0,
        rotation: 0,
        tint: [tint[0], tint[1], tint[2], tint[3]],
        uvRect: { u0: uvRect.u0, v0: uvRect.v0, u1: uvRect.u1, v1: uvRect.v1 },
      };
      sprites.push(sprite);
      emittedTiles += 1;
    }
  }

  return {
    sprites,
    stats: {
      totalTiles: plan.totalTiles,
      emittedTiles,
      culledTiles,
      emptyTiles: plan.emptyTiles,
      layers: plan.layers.length,
    },
    projection: plan.projection,
  };
}

function assertSpriteSink(value: unknown, path: string): TileMapSpriteSink {
  if (!isRecord(value) || typeof value['add'] !== 'function') {
    fail(
      path,
      'batch must provide an add(sprite) method',
      '传入 SpriteBatch 实例或结构兼容的 { add(sprite) } 对象；本渲染器不拥有 batch',
    );
  }
  return value as unknown as TileMapSpriteSink;
}

/**
 * 按顺序把 Sprite 提交到 `SpriteBatch` 兼容对象（仅调用 `batch.add(sprite)`）。
 *
 * - 校验 `batch` 与 `sprites` 数组形状；不创建 / 不释放 batch、纹理或设备；
 * - `batch.add` 抛出的错误（包括已 dispose 的 `INVALID_STATE`、自定义异常）原样传播，不包装、不吞掉；
 * - 返回提交的 Sprite 数。注意：若 `batch.add` 在序列中途抛错，已提交的前缀无法回滚
 *   （`SpriteBatch` 不提供回滚 API）；`drawTileMap` 会先完成全部校验再开始提交。
 */
export function submitTileMapSprites(batch: TileMapSpriteSink, sprites: readonly Sprite[]): number {
  const target = assertSpriteSink(batch, 'batch');
  if (!Array.isArray(sprites)) {
    fail('sprites', 'sprites must be an array of Sprite', '传入 buildTileMapSprites() 返回的 result.sprites');
  }
  for (let index = 0; index < sprites.length; index += 1) {
    target.add(sprites[index]!);
  }
  return sprites.length;
}

/**
 * 组装并提交瓦片地图精灵：先完整校验与构建（纯函数，任何输入错误都不会调用 `batch.add`），
 * 再按序调用 `batch.add(sprite)`。`batch.add` 的错误原样传播；不拥有 batch / 纹理。
 */
export function drawTileMap(batch: TileMapSpriteSink, options: TileMapRenderOptions): TileMapRenderResult {
  const target = assertSpriteSink(batch, 'batch');
  const result = buildTileMapSprites(options);
  submitTileMapSprites(target, result.sprites);
  return result;
}

/**
 * 有状态门面（可选）：不创建 / 不缓存 GPU 资源，也不拥有纹理或 `SpriteBatch`。
 * `dispose()` 幂等，仅把自身标记为已释放；之后 `buildSprites` / `draw` 抛 `INVALID_STATE`。
 */
export class TileMapRenderer {
  private disposed = false;

  get isDisposed(): boolean {
    return this.disposed;
  }

  buildSprites(options: TileMapRenderOptions): TileMapRenderResult {
    this.assertNotDisposed('buildSprites');
    return buildTileMapSprites(options);
  }

  draw(batch: TileMapSpriteSink, options: TileMapRenderOptions): TileMapRenderResult {
    this.assertNotDisposed('draw');
    return drawTileMap(batch, options);
  }

  /** 幂等清理自身状态；不销毁任何纹理、batch 或设备资源。 */
  dispose(): void {
    this.disposed = true;
  }

  private assertNotDisposed(operation: string): void {
    if (this.disposed) {
      throw new EngineError('INVALID_STATE', `TileMapRenderer 已 dispose，不能调用 ${operation}()`, {
        details: { path: 'renderer' },
        hint: 'TileMapRenderer 不拥有纹理或 SpriteBatch；dispose 后重新创建实例，纹理与 SpriteBatch 由调用方各自释放',
      });
    }
  }
}
