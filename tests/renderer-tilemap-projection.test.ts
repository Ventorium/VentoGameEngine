/**
 * renderer-tilemap：投影公式、与 RPG TileMap 的公式一致性、UV 像素方向。
 *
 * 证据等级 1（纯数据 / 逻辑）。本文件只做只读对照，import rpg 仅存在于测试中；
 * 生产包 `@ventogame/renderer-tilemap` 不依赖 `@ventogame/rpg`。
 */

import { describe, expect, test } from 'bun:test';

import { EngineError, isEngineError } from '../packages/core/src/index';
import type { TextureHandle } from '../packages/graphics/src/index';
import { computeSpriteQuad } from '../packages/renderer-2d/src/index';
import {
  TileMap as RpgTileMap,
  createTileMap,
} from '../packages/rpg/src/index';
import {
  atlasPixelsToUvRect,
  gridToWorld,
  resolveTileProjection,
  worldToGrid,
  type TileProjectionConfig,
  type WorldPosition,
} from '../packages/renderer-tilemap/src/index';

function expectInvalid(fn: () => unknown, expectedPath?: string): EngineError {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(isEngineError(caught)).toBe(true);
  const err = caught as EngineError;
  expect(err.code).toBe('INVALID_ARGUMENT');
  expect(typeof err.details?.['path']).toBe('string');
  if (expectedPath !== undefined) {
    expect(err.details?.['path']).toBe(expectedPath);
  }
  expect(typeof err.hint).toBe('string');
  expect((err.hint ?? '').length).toBeGreaterThan(0);
  return err;
}

function expectClose(actual: number, expected: number, tolerance = 1e-9): void {
  expect(Math.abs(actual - expected)).toBeLessThanOrEqual(tolerance);
}

const ORTHO_CONFIG: TileProjectionConfig = {
  projection: 'orthographic',
  tileWidth: 16,
  tileHeight: 24,
  elevationStep: 4,
  originX: 100,
  originY: 50,
};

const ISO_CONFIG: TileProjectionConfig = {
  projection: 'isometric',
  tileWidth: 64,
  tileHeight: 32,
  elevationStep: 16,
  originX: 10,
  originY: 20,
};

describe('投影：正交与等距坐标公式', () => {
  test('正交返回格子中心：origin + (col/row + 0.5) * tileSize - elevation * step', () => {
    expect(gridToWorld(0, 0, { ...ORTHO_CONFIG, elevationStep: 0 })).toEqual({ x: 108, y: 62 });
    expect(gridToWorld(2, 0, { ...ORTHO_CONFIG, elevationStep: 0 })).toEqual({ x: 140, y: 62 });
    expect(gridToWorld(0, 1, { ...ORTHO_CONFIG, elevationStep: 0 })).toEqual({ x: 108, y: 86 });
    expect(gridToWorld(2, 1, ORTHO_CONFIG, 3)).toEqual({ x: 140, y: 74 });
    expect(gridToWorld(2, 1, ORTHO_CONFIG, 0)).toEqual({ x: 140, y: 86 });
    // 缺省 elevation = 0、elevationStep = 0、origin = 0。
    expect(
      gridToWorld(1, 2, { projection: 'orthographic', tileWidth: 10, tileHeight: 20 }),
    ).toEqual({ x: 15, y: 50 });
  });

  test('等距返回菱形中心：((col-row)*tw/2, (col+row)*th/2 - elevation*step)', () => {
    expect(gridToWorld(0, 0, ISO_CONFIG)).toEqual({ x: 10, y: 20 });
    expect(gridToWorld(1, 0, ISO_CONFIG)).toEqual({ x: 42, y: 36 });
    expect(gridToWorld(0, 1, ISO_CONFIG)).toEqual({ x: -22, y: 36 });
    expect(gridToWorld(1, 1, ISO_CONFIG, 2)).toEqual({ x: 10, y: 20 });
    expect(gridToWorld(1, 1, ISO_CONFIG, 0)).toEqual({ x: 10, y: 52 });
    expect(
      gridToWorld(1, 2, { projection: 'isometric', tileWidth: 64, tileHeight: 32 }),
    ).toEqual({ x: -32, y: 48 });
  });

  test('scale 缩放瓦片尺寸 / 仰角步长 / 相对网格原点，但不缩放 origin', () => {
    const ortho: TileProjectionConfig = {
      projection: 'orthographic',
      tileWidth: 10,
      tileHeight: 20,
      elevationStep: 5,
      originX: 100,
      originY: 200,
      scale: 2,
    };
    // x = 100 + (1 + 0.5) * 20 = 130；y = 200 + (2 + 0.5) * 40 - 3 * 10 = 270
    expect(gridToWorld(1, 2, ortho, 3)).toEqual({ x: 130, y: 270 });
    expect(worldToGrid(130, 270, ortho, 3)).toEqual({ column: 1, row: 2 });

    const iso: TileProjectionConfig = {
      projection: 'isometric',
      tileWidth: 64,
      tileHeight: 32,
      elevationStep: 8,
      originX: 10,
      originY: 20,
      scale: 2,
    };
    // tw=128, th=64, es=16；x = 10 + (1 * 128)/2 = 74；y = 20 + (1 * 64)/2 = 52
    expect(gridToWorld(1, 0, iso)).toEqual({ x: 74, y: 52 });
    expect(gridToWorld(0, 1, iso)).toEqual({ x: -54, y: 52 });
    expect(gridToWorld(1, 1, iso, 2)).toEqual({ x: 10, y: 52 });
    expect(worldToGrid(74, 52, iso)).toEqual({ column: 1, row: 0 });
    expect(worldToGrid(10, 20, iso, 2)).toEqual({ column: 1, row: 1 });
  });

  test('负网格坐标 / 负世界坐标与越界（不做边界检查）', () => {
    expect(gridToWorld(-2, 3, { projection: 'isometric', tileWidth: 10, tileHeight: 20 })).toEqual({
      x: -25,
      y: 10,
    });
    const iso: TileProjectionConfig = {
      projection: 'isometric',
      tileWidth: 64,
      tileHeight: 32,
    };
    const world = gridToWorld(0, 3, iso);
    expect(world).toEqual({ x: -96, y: 48 });
    expect(worldToGrid(world.x, world.y, iso)).toEqual({ column: 0, row: 3 });
    expect(worldToGrid(-1, -1, { projection: 'orthographic', tileWidth: 10, tileHeight: 10 })).toEqual({
      column: -1,
      row: -1,
    });
  });

  test('worldToGrid 是 gridToWorld 的逆（正交 / 等距，含 elevation 抵消）', () => {
    const configs: readonly TileProjectionConfig[] = [
      ORTHO_CONFIG,
      ISO_CONFIG,
      { ...ISO_CONFIG, scale: 1.5 },
      { ...ORTHO_CONFIG, scale: 0.5, originX: -40, originY: -30 },
    ];
    for (const config of configs) {
      for (let row = 0; row < 6; row += 1) {
        for (let column = 0; column < 6; column += 1) {
          const elevation = (column + row * 2) % 3;
          const world = gridToWorld(column, row, config, elevation);
          expect(worldToGrid(world.x, world.y, config, elevation)).toEqual({ column, row });
        }
      }
    }
  });

  test('大量坐标确定性：重复计算结果逐位一致，不依赖随机 / 时钟', () => {
    for (let row = 0; row < 50; row += 1) {
      for (let column = 0; column < 50; column += 1) {
        const first = gridToWorld(column, row, ISO_CONFIG, (column + row) % 4);
        const second = gridToWorld(column, row, ISO_CONFIG, (column + row) % 4);
        expect(first).toEqual(second);
        expect(Number.isFinite(first.x)).toBe(true);
        expect(Number.isFinite(first.y)).toBe(true);
        expect(worldToGrid(first.x, first.y, ISO_CONFIG, (column + row) % 4)).toEqual({
          column,
          row,
        });
      }
    }
  });

  test('resolveTileProjection 填入默认值并校验', () => {
    expect(
      resolveTileProjection({ projection: 'isometric', tileWidth: 64, tileHeight: 32 }),
    ).toEqual({
      projection: 'isometric',
      tileWidth: 64,
      tileHeight: 32,
      elevationStep: 0,
      originX: 0,
      originY: 0,
      scale: 1,
    });
    expectInvalid(() => resolveTileProjection(null), 'projection');
    expectInvalid(
      () => resolveTileProjection({ projection: 'perspective', tileWidth: 8, tileHeight: 8 }),
      'projection.projection',
    );
    expectInvalid(
      () => resolveTileProjection({ projection: 'orthographic', tileWidth: 8, tileHeight: 8, extra: 1 }),
      'projection.extra',
    );
    expectInvalid(
      () =>
        resolveTileProjection({
          projection: 'orthographic',
          tileWidth: 1e308,
          tileHeight: 8,
          scale: 10,
        }),
      'projection.scale',
    );
  });

  test('gridToWorld / worldToGrid 非法参数抛 INVALID_ARGUMENT（带 path 与 hint）', () => {
    const base = { projection: 'orthographic' as const, tileWidth: 8, tileHeight: 8 };
    expectInvalid(() => gridToWorld(0, 0, { ...base, projection: 'bad' as never }), 'projection.projection');
    expectInvalid(() => gridToWorld(0, 0, { ...base, tileWidth: 0 }), 'projection.tileWidth');
    expectInvalid(() => gridToWorld(0, 0, { ...base, tileWidth: Number.NaN }), 'projection.tileWidth');
    expectInvalid(() => gridToWorld(0, 0, { ...base, tileHeight: -1 }), 'projection.tileHeight');
    expectInvalid(
      () => gridToWorld(0, 0, { ...base, tileHeight: Number.POSITIVE_INFINITY }),
      'projection.tileHeight',
    );
    expectInvalid(() => gridToWorld(0, 0, { ...base, elevationStep: -1 }), 'projection.elevationStep');
    expectInvalid(() => gridToWorld(0, 0, { ...base, elevationStep: Number.NaN }), 'projection.elevationStep');
    expectInvalid(() => gridToWorld(0, 0, { ...base, originX: Number.NaN }), 'projection.originX');
    expectInvalid(() => gridToWorld(0, 0, { ...base, originY: Number.POSITIVE_INFINITY }), 'projection.originY');
    expectInvalid(() => gridToWorld(0, 0, { ...base, scale: 0 }), 'projection.scale');
    expectInvalid(() => gridToWorld(0, 0, { ...base, scale: Number.NaN }), 'projection.scale');
    expectInvalid(() => gridToWorld(Number.NaN, 0, base), 'column');
    expectInvalid(() => gridToWorld(0, Number.POSITIVE_INFINITY, base), 'row');
    expectInvalid(() => gridToWorld(0, 0, base, -1), 'elevation');
    expectInvalid(() => gridToWorld(0, 0, base, Number.NaN), 'elevation');
    expectInvalid(() => worldToGrid(Number.NaN, 0, base), 'worldX');
    expectInvalid(() => worldToGrid(0, Number.POSITIVE_INFINITY, base), 'worldY');
    expectInvalid(() => worldToGrid(0, 0, base, -2), 'elevation');
    expectInvalid(() => worldToGrid(0, 0, { ...base, tileHeight: 0 }), 'projection.tileHeight');
  });
});

describe('投影与 @ventogame/rpg TileMap 公式逐点一致（测试仅作对照）', () => {
  function buildElevation(width: number, height: number): number[] {
    const out: number[] = [];
    for (let i = 0; i < width * height; i += 1) out.push(i % 4);
    return out;
  }

  function buildRpgMap(
    mode: 'ortho' | 'iso',
    tileWidth: number,
    tileHeight: number,
    elevationStep: number,
    offsetX: number,
    offsetY: number,
    elevation: readonly number[],
  ): RpgTileMap {
    return createTileMap({
      id: 'projection-compare',
      width: 6,
      height: 5,
      tileTypes: [{ id: 'floor', walkable: true }],
      tiles: new Array<number>(30).fill(0),
      elevation: [...elevation],
      projection: { mode, tileWidth, tileHeight, elevationStep, offsetX, offsetY },
    });
  }

  for (const scenario of [
    {
      label: '正交',
      mode: 'ortho' as const,
      projection: 'orthographic' as const,
      tileWidth: 32,
      tileHeight: 24,
      elevationStep: 8,
      originX: 10,
      originY: -20,
    },
    {
      label: '等距',
      mode: 'iso' as const,
      projection: 'isometric' as const,
      tileWidth: 64,
      tileHeight: 32,
      elevationStep: 16,
      originX: -12,
      originY: 30,
    },
  ]) {
    test(`${scenario.label}：gridToWorld 与 worldToGrid 对齐 rpg TileMap`, () => {
      const elevation = buildElevation(6, 5);
      const rpg = buildRpgMap(
        scenario.mode,
        scenario.tileWidth,
        scenario.tileHeight,
        scenario.elevationStep,
        scenario.originX,
        scenario.originY,
        elevation,
      );
      const config: TileProjectionConfig = {
        projection: scenario.projection,
        tileWidth: scenario.tileWidth,
        tileHeight: scenario.tileHeight,
        elevationStep: scenario.elevationStep,
        originX: scenario.originX,
        originY: scenario.originY,
      };

      for (let row = 0; row < 5; row += 1) {
        for (let column = 0; column < 6; column += 1) {
          const expected = rpg.gridToWorld({ x: column, y: row });
          const actual = gridToWorld(column, row, config, elevation[row * 6 + column] ?? 0);
          expect(actual).toEqual(expected);

          const rpgBack = rpg.worldToGrid(actual.x, actual.y, elevation[row * 6 + column] ?? 0);
          const actualBack = worldToGrid(
            actual.x,
            actual.y,
            config,
            elevation[row * 6 + column] ?? 0,
          );
          expect({ x: actualBack.column, y: actualBack.row }).toEqual(rpgBack);
          expect(actualBack).toEqual({ column, row });
        }
      }

      // 任意世界坐标（含负数、半格边界附近）与 rpg worldToGrid 完全一致。
      const samplePoints: readonly (readonly [number, number])[] = [
        [-200.5, -137.25],
        [-1, -1],
        [0, 0],
        [0.25, 0.75],
        [scenario.originX, scenario.originY],
        [scenario.originX + 0.5 * scenario.tileWidth, scenario.originY + 0.5 * scenario.tileHeight],
        [17.5, 63.25],
        [123.75, -45.5],
        [500, 500],
      ];
      for (const [wx, wy] of samplePoints) {
        for (const elev of [0, 1, 3]) {
          const expected = rpg.worldToGrid(wx, wy, elev);
          const actual = worldToGrid(wx, wy, config, elev);
          expect({ x: actual.column, y: actual.row }).toEqual(expected);
        }
      }
    });
  }

  test('rpg 对照覆盖 elevation 抬升：等距 (2,2) elev=3 与 rpg 一致', () => {
    const elevation = new Array<number>(25).fill(0);
    elevation[2 * 5 + 2] = 3;
    const rpg = createTileMap({
      id: 'iso-elevation',
      width: 5,
      height: 5,
      tileTypes: [{ id: 'floor', walkable: true }],
      tiles: new Array<number>(25).fill(0),
      elevation,
      projection: { mode: 'iso', tileWidth: 64, tileHeight: 32, elevationStep: 16 },
    });
    const config: TileProjectionConfig = {
      projection: 'isometric',
      tileWidth: 64,
      tileHeight: 32,
      elevationStep: 16,
    };
    const expected: WorldPosition = rpg.gridToWorld({ x: 2, y: 2 });
    expect(gridToWorld(2, 2, config, 3)).toEqual(expected);
    expect(expected).toEqual({ x: 0, y: 64 - 48 });
    expect(worldToGrid(expected.x, expected.y, config, 3)).toEqual({ column: 2, row: 2 });
  });
});

describe('UV：atlasPixelsToUvRect 与引擎 v 向上约定', () => {
  function uvToPixel(u: number, v: number, width: number, height: number): WorldPosition {
    return { x: u * width, y: (1 - v) * height };
  }

  test('像素矩形（原点左上、y 向下）→ uvRect（v 向上）', () => {
    expect(
      atlasPixelsToUvRect({ x: 32, y: 16, width: 32, height: 32 }, 256, 64),
    ).toEqual({ u0: 0.125, v0: 0.25, u1: 0.25, v1: 0.75 });
    expect(
      atlasPixelsToUvRect({ x: 0, y: 0, width: 64, height: 32 }, 256, 64),
    ).toEqual({ u0: 0, v0: 0.5, u1: 0.25, v1: 1 });
    expect(
      atlasPixelsToUvRect({ x: 0, y: 0, width: 256, height: 64 }, 256, 64),
    ).toEqual({ u0: 0, v0: 0, u1: 1, v1: 1 });
    expect(
      atlasPixelsToUvRect({ x: 192, y: 32, width: 64, height: 32 }, 256, 64),
    ).toEqual({ u0: 0.75, v0: 0, u1: 1, v1: 0.5 });
  });

  test('像素采样方向：区域左上角对应 Sprite 四边形 TL 的 (u0, v1)', () => {
    const atlasWidth = 64;
    const atlasHeight = 32;
    const rect = { x: 16, y: 8, width: 16, height: 16 };
    const uvRect = atlasPixelsToUvRect(rect, atlasWidth, atlasHeight);
    expect(uvRect).toEqual({ u0: 0.25, v0: 0.25, u1: 0.5, v1: 0.75 });

    // 引擎 UV (u, v) → 自上而下图像像素坐标 (u*W, (1-v)*H)。
    const topLeftSample = uvToPixel(uvRect.u0, uvRect.v1, atlasWidth, atlasHeight);
    const bottomRightSample = uvToPixel(uvRect.u1, uvRect.v0, atlasWidth, atlasHeight);
    expect(topLeftSample).toEqual({ x: rect.x, y: rect.y });
    expect(bottomRightSample).toEqual({ x: rect.x + rect.width, y: rect.y + rect.height });

    // 与 SpriteBatch 的顶点 UV 约定一致：TL=(u0,v1)、TR=(u1,v1)、BR=(u1,v0)、BL=(u0,v0)。
    const quad = computeSpriteQuad({
      texture: 1 as TextureHandle,
      x: 0,
      y: 0,
      width: rect.width,
      height: rect.height,
      uvRect,
    });
    expect([quad[2], quad[3]]).toEqual([uvRect.u0, uvRect.v1]);
    expect([quad[10], quad[11]]).toEqual([uvRect.u1, uvRect.v1]);
    expect([quad[18], quad[19]]).toEqual([uvRect.u1, uvRect.v0]);
    expect([quad[26], quad[27]]).toEqual([uvRect.u0, uvRect.v0]);
    expect(uvToPixel(quad[2]!, quad[3]!, atlasWidth, atlasHeight)).toEqual({ x: rect.x, y: rect.y });
    expect(uvToPixel(quad[18]!, quad[19]!, atlasWidth, atlasHeight)).toEqual({
      x: rect.x + rect.width,
      y: rect.y + rect.height,
    });
  });

  test('atlasPixelsToUvRect 非法输入（越界 / 非有限 / 未知字段）抛 INVALID_ARGUMENT', () => {
    expectInvalid(() => atlasPixelsToUvRect({ x: 0, y: 0, width: 8, height: 8 }, 0, 16), 'atlasWidth');
    expectInvalid(() => atlasPixelsToUvRect({ x: 0, y: 0, width: 8, height: 8 }, -32, 16), 'atlasWidth');
    expectInvalid(() => atlasPixelsToUvRect({ x: 0, y: 0, width: 8, height: 8 }, Number.NaN, 16), 'atlasWidth');
    expectInvalid(() => atlasPixelsToUvRect({ x: 0, y: 0, width: 8, height: 8 }, 16, 0), 'atlasHeight');
    expectInvalid(
      () => atlasPixelsToUvRect({ x: 0, y: 0, width: 8, height: 8 }, 16, Number.POSITIVE_INFINITY),
      'atlasHeight',
    );
    expectInvalid(
      () => atlasPixelsToUvRect(null as never, 16, 16),
      'rect',
    );
    expectInvalid(
      () => atlasPixelsToUvRect({ x: 0, y: 0, width: 8, height: 8, extra: true } as never, 16, 16),
      'rect.extra',
    );
    expectInvalid(() => atlasPixelsToUvRect({ x: -1, y: 0, width: 8, height: 8 }, 16, 16), 'rect.x');
    expectInvalid(() => atlasPixelsToUvRect({ x: 0, y: -1, width: 8, height: 8 }, 16, 16), 'rect.y');
    expectInvalid(() => atlasPixelsToUvRect({ x: 0, y: 0, width: 0, height: 8 }, 16, 16), 'rect.width');
    expectInvalid(() => atlasPixelsToUvRect({ x: 0, y: 0, width: 8, height: -1 }, 16, 16), 'rect.height');
    expectInvalid(
      () => atlasPixelsToUvRect({ x: 12, y: 0, width: 8, height: 8 }, 16, 16),
      'rect.width',
    );
    expectInvalid(
      () => atlasPixelsToUvRect({ x: 0, y: 12, width: 8, height: 8 }, 16, 16),
      'rect.height',
    );
    expectInvalid(
      () => atlasPixelsToUvRect({ x: Number.NaN, y: 0, width: 8, height: 8 }, 16, 16),
      'rect.x',
    );
    expectClose(
      atlasPixelsToUvRect({ x: 0, y: 0, width: 1, height: 1 }, 3, 3).u1,
      1 / 3,
    );
  });
});
