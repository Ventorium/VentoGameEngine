/**
 * renderer-tilemap：瓦片 → Sprite 组装、图集 UV、层次 / 深度排序、裁剪、提交与错误语义。
 *
 * 证据等级 1（纯数据 / 逻辑 + fake batch + Null 设备真实 SpriteBatch 提交验证）。
 * 不验证真实浏览器 / 真机像素渲染。
 */

import { describe, expect, test } from 'bun:test';

import { EngineError, isEngineError } from '../packages/core/src/index';
import {
  NullGraphicsDevice,
  type PassEncoder,
  type TextureHandle,
} from '../packages/graphics/src/index';
import {
  OrthographicCamera2D,
  SpriteBatch,
  type Sprite,
  type SpriteBatchShader,
  type SpriteBatchStats,
} from '../packages/renderer-2d/src/index';
import {
  buildTileMapSprites,
  drawTileMap,
  gridToWorld,
  submitTileMapSprites,
  TileMapRenderer,
  type TileAtlas,
  type TileCellValue,
  type TileMapRenderOptions,
  type TileMapRenderResult,
  type TileMapSpriteSink,
} from '../packages/renderer-tilemap/src/index';

function expectEngineError(
  fn: () => unknown,
  code: EngineError['code'],
  expectedPath?: string,
): EngineError {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(isEngineError(caught)).toBe(true);
  const err = caught as EngineError;
  expect(err.code).toBe(code);
  expect(typeof err.details?.['path']).toBe('string');
  if (expectedPath !== undefined) {
    expect(err.details?.['path']).toBe(expectedPath);
  }
  expect(typeof err.hint).toBe('string');
  expect((err.hint ?? '').length).toBeGreaterThan(0);
  return err;
}

function expectInvalid(fn: () => unknown, expectedPath?: string): EngineError {
  return expectEngineError(fn, 'INVALID_ARGUMENT', expectedPath);
}

function expectClose(actual: number, expected: number, tolerance = 1e-9): void {
  expect(Math.abs(actual - expected)).toBeLessThanOrEqual(tolerance);
}

const UV_GRASS = { u0: 0, v0: 0, u1: 0.2, v1: 1 } as const;
const UV_WATER = { u0: 0.2, v0: 0, u1: 0.4, v1: 1 } as const;
const UV_SAND = { u0: 0.4, v0: 0, u1: 0.6, v1: 1 } as const;
const UV_GID7 = { u0: 0.6, v0: 0, u1: 0.8, v1: 1 } as const;
const UV_DECO = { u0: 0.8, v0: 0, u1: 1, v1: 1 } as const;

const ATLAS: TileAtlas = {
  texture: 7 as TextureHandle,
  tiles: {
    grass: { uvRect: UV_GRASS },
    water: { uvRect: UV_WATER },
    sand: { uvRect: UV_SAND },
    '7': { uvRect: UV_GID7 },
    deco: { uvRect: UV_DECO },
    anim: {
      frames: [
        { u0: 0, v0: 0, u1: 0.25, v1: 1 },
        { u0: 0.25, v0: 0, u1: 0.5, v1: 1 },
        { u0: 0.5, v0: 0, u1: 0.75, v1: 1 },
      ],
    },
    both: {
      uvRect: { u0: 0, v0: 0, u1: 0.1, v1: 1 },
      frames: [{ u0: 0.9, v0: 0, u1: 1, v1: 1 }],
    },
  },
};

function rawOptions(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    projection: 'orthographic',
    tileWidth: 16,
    tileHeight: 16,
    originX: 0,
    originY: 0,
    rows: 1,
    columns: 2,
    tiles: ['grass', 'water'],
    atlas: ATLAS,
    ...overrides,
  };
}

function options(overrides: Partial<TileMapRenderOptions> = {}): TileMapRenderOptions {
  return { ...(rawOptions() as unknown as TileMapRenderOptions), ...overrides };
}

function buildRaw(overrides: Record<string, unknown> = {}): TileMapRenderResult {
  return buildTileMapSprites(rawOptions(overrides) as unknown as TileMapRenderOptions);
}

function expectBuildInvalid(overrides: Record<string, unknown>, expectedPath?: string): EngineError {
  return expectInvalid(
    () => buildTileMapSprites(rawOptions(overrides) as unknown as TileMapRenderOptions),
    expectedPath,
  );
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) {
      deepFreeze(child);
    }
  }
  return value;
}

function atlasWith(tiles: Record<string, unknown>, texture = 7): Record<string, unknown> {
  return { texture, tiles };
}

function centerOf(sprite: Sprite): { x: number; y: number } {
  return { x: sprite.x + sprite.width / 2, y: sprite.y + sprite.height / 2 };
}

class RecordingBatch implements TileMapSpriteSink {
  readonly added: Sprite[] = [];
  add(sprite: Sprite): this {
    this.added.push(sprite);
    return this;
  }
}

describe('基础瓦片组装：正交 / 等距 / 缩放 / 锚点', () => {
  test('正交：行主序、左上角定位、格子中心对齐 gridToWorld、空瓦片跳过', () => {
    const result = buildRaw({
      originX: 10,
      originY: 20,
      rows: 2,
      columns: 2,
      tiles: ['grass', 'water', 'sand', 0],
    });
    expect(result.stats).toEqual({
      totalTiles: 3,
      emittedTiles: 3,
      culledTiles: 0,
      emptyTiles: 1,
      layers: 1,
    });
    expect(result.projection).toEqual({
      projection: 'orthographic',
      tileWidth: 16,
      tileHeight: 16,
      elevationStep: 0,
      originX: 10,
      originY: 20,
      scale: 1,
    });
    expect(result.sprites).toHaveLength(3);

    const [first, second, third] = result.sprites;
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    expect(third).toBeDefined();
    if (first === undefined || second === undefined || third === undefined) return;

    expect([first.x, first.y]).toEqual([10, 20]);
    expect([second.x, second.y]).toEqual([26, 20]);
    expect([third.x, third.y]).toEqual([10, 36]);
    for (const sprite of [first, second, third]) {
      expect(sprite.texture).toBe(7 as TextureHandle);
      expect(sprite.width).toBe(16);
      expect(sprite.height).toBe(16);
      expect(sprite.originX).toBe(0);
      expect(sprite.originY).toBe(0);
      expect(sprite.rotation).toBe(0);
      expect(sprite.tint).toEqual([1, 1, 1, 1]);
    }
    expect(first.uvRect).toEqual(UV_GRASS);
    expect(second.uvRect).toEqual(UV_WATER);
    expect(third.uvRect).toEqual(UV_SAND);

    // 中心严格等于 gridToWorld 返回的格子中心。
    const config = {
      projection: 'orthographic' as const,
      tileWidth: 16,
      tileHeight: 16,
      originX: 10,
      originY: 20,
    };
    expect(centerOf(first)).toEqual(gridToWorld(0, 0, config));
    expect(centerOf(second)).toEqual(gridToWorld(1, 0, config));
    expect(centerOf(third)).toEqual(gridToWorld(0, 1, config));
    // 正交下 Sprite 左上角 == (originX + col*tw, originY + row*th - elevation*step)
    expect(first.x).toBe(10 + 0 * 16);
    expect(third.y).toBe(20 + 1 * 16);
  });

  test('等距：菱形纹理中心对齐 gridToWorld，depth 排序与 tie-break（depth → column → row）', () => {
    const result = buildRaw({
      projection: 'isometric',
      tileWidth: 64,
      tileHeight: 32,
      originX: 100,
      originY: 40,
      rows: 2,
      columns: 2,
      tiles: ['grass', 'grass', 'grass', 'grass'],
    });
    expect(result.stats.totalTiles).toBe(4);
    expect(result.sprites).toHaveLength(4);
    const centers = result.sprites.map(centerOf);
    // (0,0) depth0；(0,1) 与 (1,0) depth1 按 column 升序；(1,1) depth2。
    expect(centers).toEqual([
      { x: 100, y: 40 },
      { x: 68, y: 56 },
      { x: 132, y: 56 },
      { x: 100, y: 72 },
    ]);
    const [s0, s1, s2, s3] = result.sprites;
    expect([s0?.x, s0?.y]).toEqual([68, 24]);
    expect([s1?.x, s1?.y]).toEqual([36, 40]);
    expect([s2?.x, s2?.y]).toEqual([100, 40]);
    expect([s3?.x, s3?.y]).toEqual([68, 56]);
    expect(s0?.width).toBe(64);
    expect(s0?.height).toBe(32);

    const config = {
      projection: 'isometric' as const,
      tileWidth: 64,
      tileHeight: 32,
      originX: 100,
      originY: 40,
    };
    const coords: readonly (readonly [number, number])[] = [
      [0, 0],
      [0, 1],
      [1, 0],
      [1, 1],
    ];
    coords.forEach(([column, row], index) => {
      const sprite = result.sprites[index];
      expect(sprite).toBeDefined();
      if (sprite !== undefined) {
        expect(centerOf(sprite)).toEqual(gridToWorld(column, row, config));
      }
    });

    // sort: 'row-major' 覆盖等距 depth 排序：row 升序 → column 升序。
    const rowMajor = buildRaw({
      projection: 'isometric',
      tileWidth: 64,
      tileHeight: 32,
      originX: 100,
      originY: 40,
      rows: 2,
      columns: 2,
      tiles: ['grass', 'grass', 'grass', 'grass'],
      sort: 'row-major',
    });
    expect(rowMajor.sprites.map(centerOf)).toEqual([
      { x: 100, y: 40 },
      { x: 132, y: 56 },
      { x: 68, y: 56 },
      { x: 100, y: 72 },
    ]);
  });

  test('等距多列深度排序：3x2 行列顺序确定', () => {
    const result = buildRaw({
      projection: 'isometric',
      tileWidth: 64,
      tileHeight: 32,
      originX: 0,
      originY: 0,
      rows: 2,
      columns: 3,
      tiles: ['grass', 'grass', 'grass', 'grass', 'grass', 'grass'],
    });
    expect(result.sprites.map(centerOf)).toEqual([
      { x: 0, y: 0 },
      { x: -32, y: 16 },
      { x: 32, y: 16 },
      { x: 0, y: 32 },
      { x: 64, y: 32 },
      { x: 32, y: 48 },
    ]);
  });

  test('elevation 只偏移 y（减 elevation * elevationStep），Sprite 中心与 gridToWorld 一致', () => {
    const result = buildRaw({
      projection: 'isometric',
      tileWidth: 64,
      tileHeight: 32,
      elevationStep: 8,
      originX: 10,
      originY: 20,
      rows: 2,
      columns: 2,
      tiles: ['grass', 'grass', 'grass', 'sand'],
      elevation: [0, 1, 2, 3],
    });
    const config = {
      projection: 'isometric' as const,
      tileWidth: 64,
      tileHeight: 32,
      elevationStep: 8,
      originX: 10,
      originY: 20,
    };
    const expectedByCell: readonly (readonly [number, number, number])[] = [
      [0, 0, 0],
      [0, 1, 2],
      [1, 0, 1],
      [1, 1, 3],
    ];
    expectedByCell.forEach(([column, row, elevation], index) => {
      const sprite = result.sprites[index];
      expect(sprite).toBeDefined();
      if (sprite !== undefined) {
        expect(centerOf(sprite)).toEqual(gridToWorld(column, row, config, elevation));
      }
    });
    // (1,1) elev=3：基础中心 (10, 20+32=52) → y=52-24=28，sprite y=28-16=12。
    expect([result.sprites[3]?.x, result.sprites[3]?.y]).toEqual([10 - 32, 52 - 24 - 16]);
  });

  test('scale 缩放瓦片尺寸、位置与仰角步长，保持原点不缩放', () => {
    const ortho = buildRaw({
      tileWidth: 10,
      tileHeight: 20,
      originX: 5,
      originY: 7,
      scale: 2,
      rows: 1,
      columns: 2,
      tiles: ['grass', 'water'],
    });
    expect(ortho.sprites.map((sprite) => [sprite.x, sprite.y, sprite.width, sprite.height])).toEqual([
      [5, 7, 20, 40],
      [25, 7, 20, 40],
    ]);

    const iso = buildRaw({
      projection: 'isometric',
      tileWidth: 64,
      tileHeight: 32,
      originX: 0,
      originY: 0,
      scale: 2,
      rows: 1,
      columns: 2,
      tiles: ['grass', 'water'],
    });
    expect(iso.sprites.map((sprite) => [sprite.x, sprite.y, sprite.width, sprite.height])).toEqual([
      [-64, -32, 128, 64],
      [0, 0, 128, 64],
    ]);
  });

  test('空瓦片形式（null / undefined / "" / 0）跳过并计数；gid 映射到图集字符串 key', () => {
    const result = buildRaw({
      rows: 1,
      columns: 5,
      tiles: [null, undefined, '', 0, 'grass'],
    });
    expect(result.sprites).toHaveLength(1);
    expect(result.stats).toEqual({
      totalTiles: 1,
      emittedTiles: 1,
      culledTiles: 0,
      emptyTiles: 4,
      layers: 1,
    });
    expect(result.sprites[0]?.x).toBe(4 * 16);
    expect(result.sprites[0]?.uvRect).toEqual(UV_GRASS);

    const gid = buildRaw({
      rows: 1,
      columns: 3,
      tiles: [7, 'grass', 0],
    });
    expect(gid.sprites).toHaveLength(2);
    expect(gid.sprites[0]?.uvRect).toEqual(UV_GID7);
    expect(gid.sprites[1]?.uvRect).toEqual(UV_GRASS);
    expect(gid.stats.emptyTiles).toBe(1);
  });

  test('负原点 / 负世界坐标生成合法 Sprite', () => {
    const result = buildRaw({
      projection: 'isometric',
      tileWidth: 64,
      tileHeight: 32,
      originX: -100,
      originY: -50,
      rows: 2,
      columns: 2,
      tiles: ['grass', 'grass', 'grass', 'grass'],
    });
    const first = result.sprites[0];
    expect(first).toBeDefined();
    if (first === undefined) return;
    expect(centerOf(first)).toEqual({ x: -100, y: -50 });
    expect(first.x).toBe(-132);
    expect(first.y).toBe(-66);
    for (const sprite of result.sprites) {
      expect(Number.isFinite(sprite.x)).toBe(true);
      expect(Number.isFinite(sprite.y)).toBe(true);
    }
  });
});

describe('多层 / 排序 / tint / opacity / 动画', () => {
  test('图层顺序：layer 升序；同值基础层先于叠加层，叠加层按数组顺序稳定', () => {
    const result = buildRaw({
      rows: 1,
      columns: 2,
      tiles: ['grass', 'water'],
      layer: 10,
      layers: [
        { id: 'top', layer: 0, tiles: ['sand', 'sand'] },
        { id: 'same-order', layer: 10, tiles: [7, 7] },
        { id: 'bottom', layer: -5, rows: 1, columns: 1, tiles: ['deco'] },
      ],
    });
    expect(result.stats.layers).toBe(4);
    expect(result.stats.totalTiles).toBe(7);
    const order = result.sprites.map((sprite) => sprite.uvRect?.u0);
    expect(order).toEqual([0.8, 0.4, 0.4, 0, 0.2, 0.6, 0.6]);

    // 缺省 layer = 0：基础层先，然后按 layers 数组顺序。
    const defaultOrder = buildRaw({
      rows: 1,
      columns: 1,
      tiles: ['grass'],
      layers: [
        { id: 'first', tiles: ['water'] },
        { id: 'second', tiles: ['sand'] },
      ],
    });
    expect(defaultOrder.sprites.map((sprite) => sprite.uvRect?.u0)).toEqual([0, 0.2, 0.4]);
  });

  test('叠加层继承基础层 rows/columns，也可独立覆盖行列数', () => {
    const result = buildRaw({
      rows: 2,
      columns: 3,
      tiles: ['grass', 'grass', 'grass', 'grass', 'grass', 'grass'],
      layers: [
        { id: 'inherit', tiles: ['water', 'water', 'water', 'water', 'water', 'water'] },
        { id: 'small', rows: 1, columns: 1, tiles: ['sand'] },
      ],
    });
    expect(result.stats.totalTiles).toBe(13);
    expect(result.sprites).toHaveLength(13);
    expect(result.sprites[0]?.uvRect).toEqual(UV_GRASS); // 基础层第 6 个在 index 5
    expect(result.sprites[5]?.x).toBe(2 * 16);
    expect(result.sprites[6]?.uvRect).toEqual(UV_WATER);
    expect(result.sprites[12]?.uvRect).toEqual(UV_SAND);
    expect(result.sprites[12]?.x).toBe(0);
    expect(result.sprites[12]?.y).toBe(0);
  });

  test('层内排序可按层覆盖；同层按 row/column 升序', () => {
    const result = buildRaw({
      projection: 'isometric',
      tileWidth: 64,
      tileHeight: 32,
      rows: 2,
      columns: 2,
      tiles: ['grass', 'water', 'sand', 'sand'],
      layers: [{ id: 'row-major-layer', layer: 1, sort: 'row-major', tiles: ['grass', 'water', 'sand', 'sand'] }],
    });
    const uvOrder = result.sprites.map((sprite) => sprite.uvRect?.u0);
    // 基础层 iso depth 顺序： (0,0)grass, (0,1)sand, (1,0)water, (1,1)sand
    // 叠加层 row-major 顺序：grass, water, sand, sand
    expect(uvOrder).toEqual([0, 0.4, 0.2, 0.4, 0, 0.2, 0.4, 0.4]);
  });

  test('tint / opacity：基础层与叠加层分别生效，alpha = tint[3] * opacity', () => {
    const inputTint: readonly [number, number, number, number] = [0.5, 0.25, 0.75, 0.8];
    const result = buildRaw({
      rows: 1,
      columns: 1,
      tiles: ['grass'],
      tint: inputTint,
      opacity: 0.5,
      layers: [
        {
          id: 'translucent',
          layer: 1,
          tiles: ['water'],
          tint: [1, 0.5, 0.25, 1],
          opacity: 0.25,
        },
        {
          id: 'invisible',
          layer: 2,
          tiles: ['sand'],
          opacity: 0,
        },
      ],
    });
    expect(result.sprites).toHaveLength(3);
    const [base, overlay, invisible] = result.sprites;
    expect(base?.tint?.[0]).toBe(0.5);
    expect(base?.tint?.[1]).toBe(0.25);
    expect(base?.tint?.[2]).toBe(0.75);
    expectClose(base?.tint?.[3] ?? Number.NaN, 0.4);
    expect(overlay?.tint).toEqual([1, 0.5, 0.25, 0.25]);
    expect(invisible?.tint).toEqual([1, 1, 1, 0]);
    // tint 不共享输入数组引用。
    expect(base?.tint).not.toBe(inputTint);

    const opacityOnly = buildRaw({
      rows: 1,
      columns: 2,
      tiles: ['grass', 'water'],
      opacity: 0.3,
    });
    expect(opacityOnly.sprites[0]?.tint).toEqual([1, 1, 1, 0.3]);
  });

  test('动画帧：frames[animationFrame % frames.length]，确定性无时钟；frames 优先于 uvRect', () => {
    const base = {
      rows: 1,
      columns: 3,
      tiles: ['anim', 'both', 'deco'],
    };
    const frame0 = buildRaw({ ...base, animationFrame: 0 });
    const defaultFrame = buildRaw(base);
    expect(frame0.sprites.map((sprite) => sprite.uvRect?.u0)).toEqual([0, 0.9, 0.8]);
    expect(defaultFrame.sprites.map((sprite) => sprite.uvRect)).toEqual(
      frame0.sprites.map((sprite) => sprite.uvRect),
    );
    expect(buildRaw({ ...base, animationFrame: 1 }).sprites.map((sprite) => sprite.uvRect?.u0)).toEqual([
      0.25, 0.9, 0.8,
    ]);
    expect(buildRaw({ ...base, animationFrame: 2 }).sprites[0]?.uvRect?.u0).toBe(0.5);
    expect(buildRaw({ ...base, animationFrame: 3 }).sprites[0]?.uvRect?.u0).toBe(0);
    expect(buildRaw({ ...base, animationFrame: 4 }).sprites[0]?.uvRect?.u0).toBe(0.25);
    expect(buildRaw({ ...base, animationFrame: 100 }).sprites[0]?.uvRect?.u0).toBe(0.25);
  });

  test('排序与构建确定性：重复构建输出逐字段一致', () => {
    const raw = rawOptions({
      projection: 'isometric',
      rows: 3,
      columns: 3,
      tiles: ['grass', 'water', 0, 'sand', 'deco', 'grass', 'water', 0, 'sand'],
      elevation: [0, 1, 0, 2, 0, 0, 0, 3, 1],
      animationFrame: 2,
    });
    const first = buildRaw(raw);
    const second = buildRaw(raw);
    expect(JSON.stringify(first)).toBe(JSON.stringify(second));
  });
});

describe('视锥裁剪与统计', () => {
  function grid3x2(extra: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      projection: 'orthographic',
      tileWidth: 10,
      tileHeight: 10,
      originX: 0,
      originY: 0,
      rows: 2,
      columns: 3,
      tiles: ['grass', 'grass', 'grass', 'grass', 'grass', 'grass'],
      ...extra,
    };
  }

  test('半覆盖保留、完全在外剔除；边界相交（含相切）保留', () => {
    // 3x2，每格 10x10，Sprite 矩形：col c → x∈[10c, 10c+10]，row r → y∈[10r, 10r+10]。
    const half = buildRaw(grid3x2({ culling: { bounds: { minX: 5, minY: -1, maxX: 14.9, maxY: 9.9 } } }));
    expect(half.stats).toEqual({
      totalTiles: 6,
      emittedTiles: 2,
      culledTiles: 4,
      emptyTiles: 0,
      layers: 1,
    });
    expect(half.sprites.map((sprite) => [sprite.x, sprite.y])).toEqual([
      [0, 0],
      [10, 0],
    ]);

    // 竖线 bounds minX=maxX=10, y∈[1,9]：col0 与 col1 第一行都与 x=10 相切 → 保留。
    const edge = buildRaw(grid3x2({ culling: { bounds: { minX: 10, minY: 1, maxX: 10, maxY: 9 } } }));
    expect(edge.stats.emittedTiles).toBe(2);
    expect(edge.stats.culledTiles).toBe(4);
    expect(edge.sprites.map((sprite) => sprite.x)).toEqual([0, 10]);

    // 点 bounds (10,10)：只有四个对角相接的瓦片保留（闭区间相切）。
    const point = buildRaw(grid3x2({ culling: { bounds: { minX: 10, minY: 10, maxX: 10, maxY: 10 } } }));
    expect(point.stats.emittedTiles).toBe(4);
    expect(point.stats.culledTiles).toBe(2);
    expect(point.sprites.map((sprite) => [sprite.x, sprite.y])).toEqual([
      [0, 0],
      [10, 0],
      [0, 10],
      [10, 10],
    ]);

    // 完全在外的范围：全部剔除，仍返回合法空列表与统计。
    const outside = buildRaw(grid3x2({ culling: { bounds: { minX: 100, minY: 100, maxX: 200, maxY: 200 } } }));
    expect(outside.sprites).toEqual([]);
    expect(outside.stats).toEqual({
      totalTiles: 6,
      emittedTiles: 0,
      culledTiles: 6,
      emptyTiles: 0,
      layers: 1,
    });

    // 覆盖全图：全部保留。
    const full = buildRaw(grid3x2({ culling: { bounds: { minX: -100, minY: -100, maxX: 100, maxY: 100 } } }));
    expect(full.stats.emittedTiles).toBe(6);
    expect(full.stats.culledTiles).toBe(0);

    // culling null / 省略等价：不裁剪。
    expect(buildRaw(grid3x2({ culling: null })).stats.culledTiles).toBe(0);
    expect(buildRaw(grid3x2()).stats.culledTiles).toBe(0);
  });

  test('等距裁剪按 Sprite AABB 计算（保守保留，不剔除可见菱形）', () => {
    const iso = {
      projection: 'isometric',
      tileWidth: 64,
      tileHeight: 32,
      originX: 0,
      originY: 0,
      rows: 1,
      columns: 2,
      tiles: ['grass', 'grass'],
    };
    // (0,0) Sprite 矩形 [-32,32]×[-16,16]；(1,0) 矩形 [0,64]×[0,32]。
    const onlyFirst = buildRaw({
      ...iso,
      culling: { bounds: { minX: -30, minY: -15, maxX: -20, maxY: -5 } },
    });
    expect(onlyFirst.stats.totalTiles).toBe(2);
    expect(onlyFirst.stats.emittedTiles).toBe(1);
    expect(onlyFirst.stats.culledTiles).toBe(1);
    expect(centerOf(onlyFirst.sprites[0]!)).toEqual({ x: 0, y: 0 });

    // 只覆盖第一个菱形 AABB 的一角（透明区域）也会保守保留该瓦片。
    const corner = buildRaw({
      ...iso,
      culling: { bounds: { minX: 20, minY: 10, maxX: 30, maxY: 15 } },
    });
    expect(corner.stats.emittedTiles).toBe(2);
    expect(corner.stats.culledTiles).toBe(0);
  });

  test('相机移动后视口裁剪与暴力过滤一致，不漏画可见瓦片；旋转相机 AABB 同样正确', () => {
    const base = grid3x2({
      rows: 6,
      columns: 8,
      tiles: new Array<TileCellValue>(48).fill('grass'),
    });
    const unculled = buildRaw({ ...base, tiles: new Array<TileCellValue>(48).fill('grass') }).sprites;
    const camera = new OrthographicCamera2D({
      viewportWidth: 30,
      viewportHeight: 20,
      position: { x: 20, y: 20 },
    });
    const positions: readonly (readonly [number, number])[] = [
      [20, 20],
      [45, 30],
      [-10, -10],
      [1000, 1000],
      [20, 20],
    ];
    for (const [x, y] of positions) {
      camera.setPosition(x, y);
      const bounds = camera.getVisibleBounds();
      const result = buildRaw({
        ...base,
        culling: { bounds },
      });
      const expected = unculled.filter(
        (sprite) =>
          !(
            sprite.x > bounds.maxX ||
            sprite.x + sprite.width < bounds.minX ||
            sprite.y > bounds.maxY ||
            sprite.y + sprite.height < bounds.minY
          ),
      );
      expect(result.sprites).toEqual(expected);
      expect(result.stats.emittedTiles).toBe(expected.length);
      expect(result.stats.culledTiles).toBe(unculled.length - expected.length);
      expect(result.stats.totalTiles).toBe(unculled.length);
      expect(result.stats.totalTiles).toBe(result.stats.emittedTiles + result.stats.culledTiles);
    }

    camera.setPosition(25, 25);
    camera.setRotation(0.35);
    const rotatedBounds = camera.getVisibleBounds();
    const rotated = buildRaw({ ...base, culling: { bounds: rotatedBounds } });
    const expectedRotated = unculled.filter(
      (sprite) =>
        !(
          sprite.x > rotatedBounds.maxX ||
          sprite.x + sprite.width < rotatedBounds.minX ||
          sprite.y > rotatedBounds.maxY ||
          sprite.y + sprite.height < rotatedBounds.minY
        ),
    );
    expect(rotated.sprites).toEqual(expectedRotated);
  });

  test('大图：100x100 构建与裁剪、确定性、统计不变式', () => {
    const tiles = new Array<TileCellValue>(10000).fill('grass');
    const raw = rawOptions({
      rows: 100,
      columns: 100,
      tileWidth: 10,
      tileHeight: 10,
      tiles,
    });
    const full = buildRaw(raw);
    expect(full.sprites).toHaveLength(10000);
    expect(full.stats).toEqual({
      totalTiles: 10000,
      emittedTiles: 10000,
      culledTiles: 0,
      emptyTiles: 0,
      layers: 1,
    });
    const again = buildRaw(raw);
    expect(JSON.stringify(again)).toBe(JSON.stringify(full));

    const culled = buildRaw({
      ...raw,
      culling: { bounds: { minX: 0, minY: 0, maxX: 500, maxY: 500 } },
    });
    // 与 [0,500] 闭区间相交的 col/row 为 0..50（col 50 的矩形 [500,510] 相切保留）→ 51*51。
    expect(culled.stats.emittedTiles).toBe(2601);
    expect(culled.stats.culledTiles).toBe(7399);
    expect(culled.stats.totalTiles).toBe(10000);
    expect(culled.sprites[0]?.x).toBe(0);
    expect(culled.sprites[culled.sprites.length - 1]?.x).toBe(500);
  });
});

describe('提交 SpriteBatch / 资源所有权 / 错误传播', () => {
  test('submitTileMapSprites 按顺序调用 fake batch.add，保持对象与顺序', () => {
    const result = buildTileMapSprites(options());
    const batch = new RecordingBatch();
    expect(submitTileMapSprites(batch, result.sprites)).toBe(2);
    expect(batch.added).toHaveLength(2);
    expect(batch.added[0]).toBe(result.sprites[0]);
    expect(batch.added[1]).toBe(result.sprites[1]);

    const empty = new RecordingBatch();
    expect(submitTileMapSprites(empty, [])).toBe(0);
    expect(empty.added).toEqual([]);
  });

  test('drawTileMap 先校验后提交：非法输入不调用任何 batch.add', () => {
    const batch = new RecordingBatch();
    const error = expectInvalid(
      () =>
        drawTileMap(
          batch,
          rawOptions({
            rows: 2,
            columns: 2,
            tiles: ['grass', 'water', 'sand', 'lava'],
          }) as unknown as TileMapRenderOptions,
        ),
      'options.tiles[3]',
    );
    expect(error.message).toContain('unknown tile id');
    expect(batch.added).toHaveLength(0);

    const ok = drawTileMap(batch, options());
    expect(ok.sprites).toHaveLength(2);
    expect(batch.added).toHaveLength(2);
    expect(batch.added.map((sprite) => sprite.uvRect?.u0)).toEqual([0, 0.2]);
  });

  test('batch.add 抛出的错误原样传播（不包装、不吞掉）', () => {
    const sentinel = new Error('batch exploded');
    let attempts = 0;
    const throwing: TileMapSpriteSink = {
      add(): unknown {
        attempts += 1;
        throw sentinel;
      },
    };
    let caught: unknown;
    try {
      drawTileMap(throwing, options());
    } catch (error) {
      caught = error;
    }
    expect(caught).toBe(sentinel);
    expect(attempts).toBe(1);

    const secondSentinel = new Error('second add failed');
    const added: Sprite[] = [];
    const failSecond: TileMapSpriteSink = {
      add(sprite: Sprite): unknown {
        if (added.length === 1) throw secondSentinel;
        added.push(sprite);
        return this;
      },
    };
    let secondCaught: unknown;
    try {
      drawTileMap(failSecond, options());
    } catch (error) {
      secondCaught = error;
    }
    expect(secondCaught).toBe(secondSentinel);
    expect(added).toHaveLength(1);
  });

  test('非法 batch / sprites 形状抛 INVALID_ARGUMENT（带 path/hint）', () => {
    const batch = new RecordingBatch();
    const sprites = buildTileMapSprites(options()).sprites;
    expectInvalid(() => submitTileMapSprites(null as unknown as TileMapSpriteSink, sprites), 'batch');
    expectInvalid(() => submitTileMapSprites({} as unknown as TileMapSpriteSink, sprites), 'batch');
    expectInvalid(
      () => submitTileMapSprites({ add: 1 } as unknown as TileMapSpriteSink, sprites),
      'batch',
    );
    expectInvalid(
      () => submitTileMapSprites(batch, null as unknown as readonly Sprite[]),
      'sprites',
    );
    expectInvalid(
      () => submitTileMapSprites(batch, { length: 1 } as unknown as readonly Sprite[]),
      'sprites',
    );
    expectInvalid(() => drawTileMap(null as unknown as TileMapSpriteSink, options()), 'batch');
  });

  test('真实 SpriteBatch（Null 设备）接受生成的 Sprite，可渲染并统计；dispose 错误原样传播', () => {
    const device = new NullGraphicsDevice({ screenWidth: 320, screenHeight: 240 });
    const atlasTexture = device.createTexture({
      label: 'tilemap-atlas',
      width: 32,
      height: 16,
      format: 'RGBA8',
      usage: ['sampled'],
    });
    const shader: SpriteBatchShader = {
      vertexCode: 'void main() { gl_Position = vec4(0.0); }',
      fragmentCode: 'out vec4 color; void main() { color = vec4(1.0); }',
      vertexBindings: { uniformBlocks: [], textures: [] },
      fragmentBindings: { uniformBlocks: [], textures: [] },
    };
    const batch = new SpriteBatch(device, { shader, label: 'tilemap-test' });
    const sink: TileMapSpriteSink = batch;
    expect(sink).toBe(batch);

    const mapOptions: TileMapRenderOptions = {
      projection: 'isometric',
      tileWidth: 32,
      tileHeight: 16,
      originX: 160,
      originY: 80,
      rows: 2,
      columns: 2,
      tiles: ['grass', 'water', 'sand', 0],
      atlas: {
        texture: atlasTexture,
        tiles: {
          grass: { uvRect: { u0: 0, v0: 0, u1: 0.25, v1: 1 } },
          water: { uvRect: { u0: 0.25, v0: 0, u1: 0.5, v1: 1 } },
          sand: { uvRect: { u0: 0.5, v0: 0, u1: 0.75, v1: 1 } },
        },
      },
    };
    const result = drawTileMap(batch, mapOptions);
    expect(result.stats.emittedTiles).toBe(3);
    expect(batch.getStats().pending).toBe(3);

    const camera = new OrthographicCamera2D({ viewportWidth: 320, viewportHeight: 240 });
    const encoder = device.beginFrame();
    const pass: PassEncoder = encoder.beginPass({ targets: [device.getScreenRenderTarget().id] });
    let stats: SpriteBatchStats;
    try {
      stats = batch.render(pass, camera);
      encoder.endPass();
      device.submit(encoder);
      device.present();
    } catch (error) {
      try {
        encoder.endPass();
      } catch {
        // 已无打开 Pass。
      }
      try {
        device.abortFrame(encoder);
      } catch {
        // best-effort 清理测试帧。
      }
      throw error;
    }
    expect(stats).toEqual({
      sprites: 3,
      batches: 1,
      drawCalls: 1,
      vertices: 12,
      indices: 18,
    });
    expect(batch.getStats().pending).toBe(0);

    // 本渲染器不拥有任何 batch / 纹理资源：只销毁自己创建的 SpriteBatch 后，
    // 调用方图集纹理仍存活；随后由调用方显式销毁图集纹理。
    batch.dispose();
    expect(device.getStats().resourcesLive).toBe(1);

    // SpriteBatch 已 dispose：错误（INVALID_STATE）原样传播，不包装成新错误、不提交任何 Sprite。
    let disposedCaught: unknown;
    try {
      drawTileMap(batch, mapOptions);
    } catch (error) {
      disposedCaught = error;
    }
    expect(isEngineError(disposedCaught)).toBe(true);
    const disposedError = disposedCaught as EngineError;
    expect(disposedError.code).toBe('INVALID_STATE');
    expect(disposedError.message).toContain('SpriteBatch');
    expect(disposedError.hint).toBeTruthy();
    expect(batch.getStats().pending).toBe(0);

    device.destroy(atlasTexture);
    expect(device.getStats().resourcesLive).toBe(0);
  });

  test('TileMapRenderer 是薄门面：不拥有资源、dispose 幂等、dispose 后 INVALID_STATE', () => {
    const renderer = new TileMapRenderer();
    expect(renderer.isDisposed).toBe(false);
    const built = renderer.buildSprites(options());
    expect(built.sprites).toHaveLength(2);

    const batch = new RecordingBatch();
    const drawn = renderer.draw(batch, options());
    expect(drawn.sprites).toHaveLength(2);
    expect(batch.added).toHaveLength(2);

    renderer.dispose();
    renderer.dispose();
    expect(renderer.isDisposed).toBe(true);

    const buildErr = expectEngineError(() => renderer.buildSprites(options()), 'INVALID_STATE', 'renderer');
    expect(buildErr.hint).toContain('不拥有');
    expectEngineError(() => renderer.draw(batch, options()), 'INVALID_STATE', 'renderer');
    expect(batch.added).toHaveLength(2);
    // renderer.dispose 不影响调用方 batch：它仍可正常接收 Sprite。
    expect(batch.add(built.sprites[0]!)).toBe(batch);
    expect(batch.added).toHaveLength(3);
  });
});

describe('非法输入与原子性（INVALID_ARGUMENT + path/hint）', () => {
  test('基础选项 / 投影 / 网格尺寸 / 排序 / 动画帧 / 缩放 / 图层顺序', () => {
    expectInvalid(() => buildTileMapSprites(null as unknown as TileMapRenderOptions), 'options');
    expectInvalid(() => buildTileMapSprites([] as unknown as TileMapRenderOptions), 'options');
    expectBuildInvalid({ extra: true }, 'options.extra');
    expectBuildInvalid({ projection: 'perspective' }, 'options.projection');
    expectBuildInvalid({ tileWidth: 0 }, 'options.tileWidth');
    expectBuildInvalid({ tileWidth: Number.NaN }, 'options.tileWidth');
    expectBuildInvalid({ tileHeight: -1 }, 'options.tileHeight');
    expectBuildInvalid({ tileHeight: Number.POSITIVE_INFINITY }, 'options.tileHeight');
    expectBuildInvalid({ elevationStep: -1 }, 'options.elevationStep');
    expectBuildInvalid({ elevationStep: Number.NaN }, 'options.elevationStep');
    expectBuildInvalid({ originX: Number.NaN }, 'options.originX');
    expectBuildInvalid({ originY: Number.POSITIVE_INFINITY }, 'options.originY');
    expectBuildInvalid({ scale: 0 }, 'options.scale');
    expectBuildInvalid({ scale: Number.NaN }, 'options.scale');
    expectBuildInvalid({ rows: 0 }, 'options.rows');
    expectBuildInvalid({ rows: 1.5 }, 'options.rows');
    expectBuildInvalid({ columns: 0 }, 'options.columns');
    expectBuildInvalid({ columns: '3' }, 'options.columns');
    expectBuildInvalid({ rows: 1e9, columns: 1e9 }, 'options.rows');
    expectBuildInvalid({ sort: 'diagonal' }, 'options.sort');
    expectBuildInvalid({ animationFrame: -1 }, 'options.animationFrame');
    expectBuildInvalid({ animationFrame: 1.5 }, 'options.animationFrame');
    expectBuildInvalid({ animationFrame: Number.NaN }, 'options.animationFrame');
    expectBuildInvalid({ animationFrame: '0' }, 'options.animationFrame');
    expectBuildInvalid({ layer: Number.NaN }, 'options.layer');
    expectBuildInvalid({ tint: [1, 1, 1] }, 'options.tint');
    expectBuildInvalid({ tint: [1, 1, 1, 1, 1] }, 'options.tint');
    expectBuildInvalid({ tint: [1, Number.NaN, 1, 1] }, 'options.tint[1]');
    expectBuildInvalid({ opacity: -0.1 }, 'options.opacity');
    expectBuildInvalid({ opacity: 1.1 }, 'options.opacity');
    expectBuildInvalid({ opacity: Number.NaN }, 'options.opacity');
  });

  test('瓦片数组形状 / 单元类型 / 未知 tile / 越界行列 / elevation', () => {
    expectBuildInvalid({ tiles: null }, 'options.tiles');
    expectBuildInvalid({ tiles: 'grass' }, 'options.tiles');
    expectBuildInvalid({ tiles: ['grass'] }, 'options.tiles');
    expectBuildInvalid({ rows: 2, columns: 2, tiles: ['grass', 'water'] }, 'options.tiles');
    expectBuildInvalid({ tiles: ['grass', true] }, 'options.tiles[1]');
    expectBuildInvalid({ tiles: ['grass', {}] }, 'options.tiles[1]');
    expectBuildInvalid({ tiles: [-1, 'water'] }, 'options.tiles[0]');
    expectBuildInvalid({ tiles: [1.5, 'water'] }, 'options.tiles[0]');
    expectBuildInvalid({ tiles: [Number.NaN, 'water'] }, 'options.tiles[0]');
    expectBuildInvalid({ tiles: [Number.POSITIVE_INFINITY, 'water'] }, 'options.tiles[0]');
    const unknownString = expectBuildInvalid({ tiles: ['grass', 'lava'] }, 'options.tiles[1]');
    expect(unknownString.hint).toContain('grass');
    const unknownGid = expectBuildInvalid({ tiles: [99, 'water'] }, 'options.tiles[0]');
    expect(unknownGid.hint).toContain('known ids');
    expectBuildInvalid({ elevation: [0] }, 'options.elevation');
    expectBuildInvalid({ elevation: '0,0' }, 'options.elevation');
    expectBuildInvalid({ elevation: [0, -1] }, 'options.elevation[1]');
    expectBuildInvalid({ elevation: [0, Number.NaN] }, 'options.elevation[1]');
    // 全空瓦片地图是合法输入：不生成 Sprite，统计保留空格子数。
    const emptyMap = buildRaw({ tiles: [0, 0], elevation: [1, 2] });
    expect(emptyMap.sprites).toEqual([]);
    expect(emptyMap.stats).toEqual({
      totalTiles: 0,
      emittedTiles: 0,
      culledTiles: 0,
      emptyTiles: 2,
      layers: 1,
    });
  });

  test('图集：纹理句柄 / 区域缺失 / frames / uvRect 范围与未知字段', () => {
    expectBuildInvalid({ atlas: null }, 'options.atlas');
    expectBuildInvalid({ atlas: [] }, 'options.atlas');
    expectBuildInvalid({ atlas: atlasWith({ grass: { uvRect: UV_GRASS } }, 0) }, 'options.atlas.texture');
    expectBuildInvalid({ atlas: atlasWith({ grass: { uvRect: UV_GRASS } }, 1.5) }, 'options.atlas.texture');
    expectBuildInvalid({ atlas: { texture: 7, tiles: [] } }, 'options.atlas.tiles');
    expectBuildInvalid({ atlas: atlasWith({ grass: null }) }, 'options.atlas.tiles["grass"]');
    expectBuildInvalid({ atlas: atlasWith({ grass: {} }) }, 'options.atlas.tiles["grass"]');
    expectBuildInvalid(
      { atlas: atlasWith({ grass: { uvRect: UV_GRASS, extra: 1 } }) },
      'options.atlas.tiles["grass"].extra',
    );
    expectBuildInvalid(
      { atlas: atlasWith({ '': { uvRect: UV_GRASS } }) },
      'options.atlas.tiles',
    );
    expectBuildInvalid(
      { atlas: atlasWith({ grass: { frames: [] } }) },
      'options.atlas.tiles["grass"].frames',
    );
    expectBuildInvalid(
      { atlas: atlasWith({ grass: { frames: 'uv' } }) },
      'options.atlas.tiles["grass"].frames',
    );
    expectBuildInvalid(
      { atlas: atlasWith({ grass: { frames: [UV_GRASS, null] } }) },
      'options.atlas.tiles["grass"].frames[1]',
    );
    expectBuildInvalid(
      { atlas: atlasWith({ grass: { uvRect: { u0: Number.NaN, v0: 0, u1: 1, v1: 1 } } }) },
      'options.atlas.tiles["grass"].uvRect.u0',
    );
    expectBuildInvalid(
      { atlas: atlasWith({ grass: { uvRect: { u0: 0, v0: 0, u1: 1, v1: Infinity } } }) },
      'options.atlas.tiles["grass"].uvRect.v1',
    );
    expectBuildInvalid(
      { atlas: atlasWith({ grass: { uvRect: { u0: 0, v0: 0, u1: 1, v1: 1, w: 1 } } }) },
      'options.atlas.tiles["grass"].uvRect.w',
    );
    expectBuildInvalid(
      { atlas: atlasWith({ grass: { uvRect: { u0: 0.5, v0: 0, u1: 0.5, v1: 1 } } }) },
      'options.atlas.tiles["grass"].uvRect.u0',
    );
    expectBuildInvalid(
      { atlas: atlasWith({ grass: { uvRect: { u0: -0.1, v0: 0, u1: 0.5, v1: 1 } } }) },
      'options.atlas.tiles["grass"].uvRect.u0',
    );
    expectBuildInvalid(
      { atlas: atlasWith({ grass: { uvRect: { u0: 0, v0: 0, u1: 1.1, v1: 1 } } }) },
      'options.atlas.tiles["grass"].uvRect.u1',
    );
    expectBuildInvalid(
      { atlas: atlasWith({ grass: { uvRect: { u0: 0, v0: 0.6, u1: 1, v1: 0.2 } } }) },
      'options.atlas.tiles["grass"].uvRect.v0',
    );
    expectBuildInvalid(
      { atlas: atlasWith({ grass: { uvRect: { u0: 0, v0: 0, u1: 1, v1: 1.2 } } }) },
      'options.atlas.tiles["grass"].uvRect.v1',
    );
    // 未被网格引用的非法图集条目同样在构建前被拒绝。
    expectBuildInvalid(
      {
        tiles: ['grass', 'grass'],
        atlas: atlasWith({
          grass: { uvRect: UV_GRASS },
          unused: { uvRect: { u0: 0, v0: 0, u1: 0, v1: 1 } },
        }),
      },
      'options.atlas.tiles["unused"].uvRect.u0',
    );
  });

  test('叠加层：类型 / 未知字段 / id / 行列 / tiles 形状 / elevation / sort / tint', () => {
    expectBuildInvalid({ layers: null }, 'options.layers');
    expectBuildInvalid({ layers: {} }, 'options.layers');
    expectBuildInvalid({ layers: [null] }, 'options.layers[0]');
    expectBuildInvalid({ layers: [{ tiles: ['grass'], extra: 1 }] }, 'options.layers[0].extra');
    expectBuildInvalid({ layers: [{ id: '', tiles: ['grass'] }] }, 'options.layers[0].id');
    expectBuildInvalid({ layers: [{ rows: 0, tiles: [] }] }, 'options.layers[0].rows');
    expectBuildInvalid({ layers: [{ columns: 1.5, tiles: [] }] }, 'options.layers[0].columns');
    expectBuildInvalid({ layers: [{ tiles: ['grass'] }] }, 'options.layers[0].tiles');
    expectBuildInvalid({ layers: [{ tiles: ['grass', 'lava'] }] }, 'options.layers[0].tiles[1]');
    expectBuildInvalid(
      { layers: [{ tiles: ['grass', 'grass'], elevation: [0] }] },
      'options.layers[0].elevation',
    );
    expectBuildInvalid(
      { layers: [{ tiles: ['grass', 'grass'], elevation: [0, -1] }] },
      'options.layers[0].elevation[1]',
    );
    expectBuildInvalid({ layers: [{ tiles: ['grass', 'grass'], sort: 'bad' }] }, 'options.layers[0].sort');
    expectBuildInvalid({ layers: [{ tiles: ['grass', 'grass'], tint: [1, 1] }] }, 'options.layers[0].tint');
    expectBuildInvalid(
      { layers: [{ tiles: ['grass', 'grass'], opacity: 2 }] },
      'options.layers[0].opacity',
    );
    expectBuildInvalid({ layers: [{ tiles: ['grass', 'grass'], layer: Number.NaN }] }, 'options.layers[0].layer');
  });

  test('culling 形状 / bounds 校验', () => {
    expectBuildInvalid({ culling: 'visible' }, 'options.culling');
    expectBuildInvalid({ culling: {} }, 'options.culling.bounds');
    expectBuildInvalid({ culling: { bounds: null } }, 'options.culling.bounds');
    expectBuildInvalid({ culling: { bounds: { minX: 0, minY: 0, maxX: 10 } } }, 'options.culling.bounds.maxY');
    expectBuildInvalid(
      { culling: { bounds: { minX: 10, minY: 0, maxX: 0, maxY: 10 } } },
      'options.culling.bounds.minX',
    );
    expectBuildInvalid(
      { culling: { bounds: { minX: 0, minY: 10, maxX: 10, maxY: 0 } } },
      'options.culling.bounds.minY',
    );
    expectBuildInvalid(
      { culling: { bounds: { minX: Number.NaN, minY: 0, maxX: 10, maxY: 10 } } },
      'options.culling.bounds.minX',
    );
    expectBuildInvalid(
      { culling: { bounds: { minX: 0, minY: 0, maxX: 10, maxY: 10, extra: true } } },
      'options.culling.bounds.extra',
    );
    expectBuildInvalid(
      { culling: { bounds: { minX: 0, minY: 0, maxX: 10, maxY: 10 }, extra: true } },
      'options.culling.extra',
    );
  });

  test('构建是原子的：不修改冻结输入对象；错误发生在最后一格时不产生副作用', () => {
    const input = options({
      rows: 2,
      columns: 2,
      tiles: ['grass', 'water', 'sand', 'grass'],
      elevation: [0, 1, 2, 3],
      tint: [0.5, 0.5, 0.5, 0.8],
      opacity: 0.5,
      animationFrame: 1,
      layers: [
        {
          id: 'overlay',
          layer: 1,
          rows: 1,
          columns: 2,
          tiles: ['deco', 7],
          tint: [1, 0.5, 0.25, 1],
          opacity: 0.75,
        },
      ],
      culling: { bounds: { minX: -100, minY: -100, maxX: 100, maxY: 100 } },
    });
    const snapshot = JSON.stringify(input);
    deepFreeze(input);
    const result = buildTileMapSprites(input);
    expect(result.sprites).toHaveLength(6);
    expect(JSON.stringify(input)).toBe(snapshot);

    const batch = new RecordingBatch();
    const invalidWithLayers = rawOptions({
      rows: 2,
      columns: 2,
      tiles: ['grass', 'water', 'sand', 'grass'],
      layers: [{ layer: 1, rows: 1, columns: 2, tiles: ['deco', 'missing'] }],
    });
    expectInvalid(
      () =>
        drawTileMap(batch, invalidWithLayers as unknown as TileMapRenderOptions),
      'options.layers[0].tiles[1]',
    );
    expect(batch.added).toHaveLength(0);
  });
});
