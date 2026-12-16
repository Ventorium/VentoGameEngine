/**
 * 瓦片图集与 UV 约定。
 *
 * 引擎 UV 空间（ADR-0026）：`v` 向上——`v0` 是底边、`v1` 是顶边；Sprite 四边形
 * 左上角 UV = `(u0, v1)`、右下角 = `(u1, v0)`。纹理上传数据第 0 行对应 `v = 0`；
 * 上传自上而下的像素图时由调用方按需反转行序。
 *
 * `atlasPixelsToUvRect` 接收「自上而下、y 向下」的像素矩形并换算到引擎 UV（v 向上）：
 * - `u0 = x / atlasWidth`，`u1 = (x + width) / atlasWidth`；
 * - `v0 = 1 - (y + height) / atlasHeight`（底边），`v1 = 1 - y / atlasHeight`（顶边）。
 */

import type { TextureHandle } from '@ventogame/graphics';
import type { SpriteUvRect } from '@ventogame/renderer-2d';

import {
  assertNoUnknownKeys,
  fail,
  isRecord,
  readFiniteNumber,
  readNonNegativeFinite,
  readPositiveFinite,
} from './validation';

/** 一个图集瓦片定义：静态 `uvRect` 或动画 `frames` 至少提供一个；两者都给时 `frames` 优先。 */
export type TileAtlasTileDef =
  | { readonly uvRect: SpriteUvRect; readonly frames?: readonly SpriteUvRect[] }
  | { readonly uvRect?: undefined; readonly frames: readonly SpriteUvRect[] };

export interface TileAtlas {
  /** 调用方拥有的图集纹理句柄；渲染器只透传，不创建 / 不销毁。 */
  readonly texture: TextureHandle;
  /** tile id 或 gid 字符串 → 图集区域。 */
  readonly tiles: Readonly<Record<string, TileAtlasTileDef>>;
}

export interface PixelRect {
  /** 图集内左边界（像素，原点左上）。 */
  readonly x: number;
  /** 图集内上边界（像素，原点左上）。 */
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface ResolvedTileAtlasTile {
  readonly uvRect: SpriteUvRect | null;
  readonly frames: readonly SpriteUvRect[];
}

export interface ResolvedTileAtlas {
  readonly texture: TextureHandle;
  readonly tiles: ReadonlyMap<string, ResolvedTileAtlasTile>;
}

const ATLAS_KEYS = ['texture', 'tiles'] as const;
const ATLAS_TILE_KEYS = ['uvRect', 'frames'] as const;
const UV_RECT_KEYS = ['u0', 'v0', 'u1', 'v1'] as const;
const PIXEL_RECT_KEYS = ['x', 'y', 'width', 'height'] as const;

const UV_RECT_HINT =
  'uvRect 必须是 { u0, v0, u1, v1 }，四个分量有限且满足 0 <= u0 < u1 <= 1、0 <= v0 < v1 <= 1（引擎 UV v 向上）';
const PIXEL_RECT_HINT =
  'rect 是图集内像素矩形 { x, y, width, height }（原点左上、y 向下），必须完全落在图集内';

export function readUvRect(raw: unknown, path: string): SpriteUvRect {
  if (!isRecord(raw)) {
    fail(path, 'uvRect must be an object { u0, v0, u1, v1 }', UV_RECT_HINT);
  }
  assertNoUnknownKeys(raw, UV_RECT_KEYS, path);
  const u0 = readFiniteNumber(raw['u0'], `${path}.u0`, UV_RECT_HINT);
  const v0 = readFiniteNumber(raw['v0'], `${path}.v0`, UV_RECT_HINT);
  const u1 = readFiniteNumber(raw['u1'], `${path}.u1`, UV_RECT_HINT);
  const v1 = readFiniteNumber(raw['v1'], `${path}.v1`, UV_RECT_HINT);
  if (u0 < 0 || u0 > 1) {
    fail(`${path}.u0`, `must be within [0, 1] (got ${String(u0)})`, UV_RECT_HINT);
  }
  if (u1 < 0 || u1 > 1) {
    fail(`${path}.u1`, `must be within [0, 1] (got ${String(u1)})`, UV_RECT_HINT);
  }
  if (v0 < 0 || v0 > 1) {
    fail(`${path}.v0`, `must be within [0, 1] (got ${String(v0)})`, UV_RECT_HINT);
  }
  if (v1 < 0 || v1 > 1) {
    fail(`${path}.v1`, `must be within [0, 1] (got ${String(v1)})`, UV_RECT_HINT);
  }
  if (u0 >= u1) {
    fail(`${path}.u0`, `must satisfy u0 < u1 (got ${String(u0)} >= ${String(u1)})`, UV_RECT_HINT);
  }
  if (v0 >= v1) {
    fail(`${path}.v0`, `must satisfy v0 < v1 (got ${String(v0)} >= ${String(v1)})`, UV_RECT_HINT);
  }
  return { u0, v0, u1, v1 };
}

/**
 * 校验并解析图集：纹理句柄必须是正整数（不访问设备、不创建 / 销毁资源），
 * 所有瓦片定义都会被校验（即使未被网格引用），返回按 tile id 排序的只读 Map。
 */
export function resolveTileAtlas(raw: unknown, path = 'atlas'): ResolvedTileAtlas {
  if (!isRecord(raw)) {
    fail(path, 'atlas must be an object { texture, tiles }', '传入 { texture: TextureHandle, tiles: { [tileId]: { uvRect } } }');
  }
  assertNoUnknownKeys(raw, ATLAS_KEYS, path);
  const rawTexture = raw['texture'];
  if (typeof rawTexture !== 'number' || !Number.isSafeInteger(rawTexture) || rawTexture <= 0) {
    fail(
      `${path}.texture`,
      `atlas.texture must be a positive safe integer TextureHandle (got ${String(rawTexture)})`,
      '传入调用方已创建图集纹理的 TextureHandle；本渲染器不创建 / 不销毁纹理',
    );
  }
  const rawTiles = raw['tiles'];
  if (!isRecord(rawTiles)) {
    fail(`${path}.tiles`, 'atlas.tiles must be an object mapping tile id to region', '例如 { grass: { uvRect: { u0: 0, v0: 0, u1: 1, v1: 1 } } }');
  }
  const tiles = new Map<string, ResolvedTileAtlasTile>();
  for (const id of Object.keys(rawTiles).sort()) {
    if (id.length === 0) {
      fail(`${path}.tiles`, 'tile id must not be empty', 'use a non-empty tile id or gid string as key');
    }
    const tilePath = `${path}.tiles[${JSON.stringify(id)}]`;
    const def = rawTiles[id];
    if (!isRecord(def)) {
      fail(tilePath, 'tile atlas entry must be an object { uvRect?, frames? }', 'provide uvRect or non-empty frames');
    }
    assertNoUnknownKeys(def, ATLAS_TILE_KEYS, tilePath);
    const hasUvRect = def['uvRect'] !== undefined;
    const hasFrames = def['frames'] !== undefined;
    if (!hasUvRect && !hasFrames) {
      fail(tilePath, 'must provide uvRect or frames', 'provide a static uvRect or a non-empty frames array');
    }
    const uvRect = hasUvRect ? readUvRect(def['uvRect'], `${tilePath}.uvRect`) : null;
    let frames: SpriteUvRect[] = [];
    if (hasFrames) {
      const rawFrames = def['frames'];
      if (!Array.isArray(rawFrames) || rawFrames.length === 0) {
        fail(`${tilePath}.frames`, 'frames must be a non-empty array of uvRect', 'provide one or more animation frames');
      }
      frames = rawFrames.map((frame, index) => readUvRect(frame, `${tilePath}.frames[${index}]`));
    }
    tiles.set(id, { uvRect, frames });
  }
  return { texture: rawTexture as TextureHandle, tiles };
}

/**
 * 按确定性帧索引选取 UV：有非空 `frames` 时取 `frames[animationFrame % frames.length]`；
 * 否则取静态 `uvRect`。不读取任何时钟或随机源。
 */
export function selectAtlasUvRect(tile: ResolvedTileAtlasTile, animationFrame: number): SpriteUvRect {
  if (tile.frames.length > 0) {
    const frame = tile.frames[animationFrame % tile.frames.length];
    if (frame !== undefined) return frame;
  }
  if (tile.uvRect !== null) return tile.uvRect;
  fail('atlas', 'tile has neither uvRect nor frames', 'provide a static uvRect or a non-empty frames array');
}

/**
 * 图集像素矩形 → 引擎 UV 矩形（v 向上）。
 *
 * 输入 `rect` 采用图像像素坐标（原点左上、y 向下）；假设图集纹理按自上而下图像准备
 * （上传时由调用方按 `writeTexture` 契约处理行序）。输出可直接作为 `Sprite.uvRect`。
 *
 * 公式：`u0 = x/W`、`u1 = (x+width)/W`、`v0 = 1 - (y+height)/H`、`v1 = 1 - y/H`。
 * 非法尺寸、非有限坐标、越界矩形或未知字段抛 `EngineError('INVALID_ARGUMENT')`（带 path/hint）。
 */
export function atlasPixelsToUvRect(
  rect: PixelRect,
  atlasWidth: number,
  atlasHeight: number,
): SpriteUvRect {
  const width = readPositiveFinite(atlasWidth, 'atlasWidth', 'atlasWidth 必须是 > 0 的有限像素宽度');
  const height = readPositiveFinite(atlasHeight, 'atlasHeight', 'atlasHeight 必须是 > 0 的有限像素高度');
  if (!isRecord(rect)) {
    fail('rect', 'pixel rect must be an object { x, y, width, height }', PIXEL_RECT_HINT);
  }
  assertNoUnknownKeys(rect, PIXEL_RECT_KEYS, 'rect');
  const x = readNonNegativeFinite(rect['x'], 'rect.x', PIXEL_RECT_HINT);
  const y = readNonNegativeFinite(rect['y'], 'rect.y', PIXEL_RECT_HINT);
  const pixelWidth = readPositiveFinite(rect['width'], 'rect.width', PIXEL_RECT_HINT);
  const pixelHeight = readPositiveFinite(rect['height'], 'rect.height', PIXEL_RECT_HINT);
  if (x + pixelWidth > width) {
    fail(
      'rect.width',
      `rect x + width (${String(x + pixelWidth)}) exceeds atlasWidth (${String(width)})`,
      PIXEL_RECT_HINT,
    );
  }
  if (y + pixelHeight > height) {
    fail(
      'rect.height',
      `rect y + height (${String(y + pixelHeight)}) exceeds atlasHeight (${String(height)})`,
      PIXEL_RECT_HINT,
    );
  }
  return {
    u0: x / width,
    v0: 1 - (y + pixelHeight) / height,
    u1: (x + pixelWidth) / width,
    v1: 1 - y / height,
  };
}
