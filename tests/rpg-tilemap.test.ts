import { describe, expect, test } from 'bun:test';

import { EngineError, isEngineError } from '../packages/core/src/index';
import {
  PathWalker,
  TileMap,
  createTileMap,
  validatePathOptions,
  validateProjection,
} from '../packages/rpg/src/index';
import type { GridPoint } from '../packages/rpg/src/index';

function expectInvalid(fn: () => unknown, path?: string): EngineError {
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
  if (path !== undefined) expect(err.details?.['path']).toBe(path);
  expect(typeof err.hint).toBe('string');
  expect((err.hint ?? '').length).toBeGreaterThan(0);
  return err;
}

function baseMap(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'test-map',
    width: 4,
    height: 3,
    tileTypes: [
      { id: 'grass', walkable: true },
      { id: 'water', walkable: false },
    ],
    tiles: [0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0],
    ...overrides,
  };
}

function openMap(width = 5, height = 4): TileMap {
  return createTileMap({
    id: 'open',
    width,
    height,
    tileTypes: [{ id: 'grass', walkable: true }],
    tiles: new Array<number>(width * height).fill(0),
  });
}

describe('tilemap 定义校验与投影', () => {
  test('创建有效正交地图并返回默认投影', () => {
    const map = createTileMap(baseMap());
    expect(map.id).toBe('test-map');
    expect(map.width).toBe(4);
    expect(map.height).toBe(3);
    expect(map.projection).toEqual({
      mode: 'ortho',
      tileWidth: 32,
      tileHeight: 32,
      elevationStep: 0,
      offsetX: 0,
      offsetY: 0,
    });
  });

  test('validateProjection 缺省与 iso 默认尺寸', () => {
    expect(validateProjection(undefined)).toEqual({
      mode: 'ortho',
      tileWidth: 32,
      tileHeight: 32,
      elevationStep: 0,
      offsetX: 0,
      offsetY: 0,
    });
    expect(validateProjection({ mode: 'iso' })).toEqual({
      mode: 'iso',
      tileWidth: 64,
      tileHeight: 32,
      elevationStep: 0,
      offsetX: 0,
      offsetY: 0,
    });
  });

  test('validateProjection 非法输入', () => {
    expectInvalid(() => validateProjection('x'), 'projection');
    expectInvalid(() => validateProjection({ mode: 'perspective' }), 'projection.mode');
    expectInvalid(() => validateProjection({ tileWidth: 0 }), 'projection.tileWidth');
    expectInvalid(() => validateProjection({ tileHeight: -1 }), 'projection.tileHeight');
    expectInvalid(() => validateProjection({ elevationStep: -2 }), 'projection.elevationStep');
    expectInvalid(() => validateProjection({ offsetX: 'a' }), 'projection.offsetX');
    expectInvalid(() => validateProjection({ extra: 1 }), 'projection.extra');
  });

  test('地图定义错误矩阵（tiles / tileTypes / 未知字段 / id 不等）', () => {
    expectInvalid(() => createTileMap(null), 'map');
    expectInvalid(() => createTileMap(baseMap({ tiles: [0, 0] })), 'map.tiles');
    expectInvalid(() => createTileMap(baseMap({ tileTypes: [] })), 'map.tileTypes');
    expectInvalid(() => createTileMap(baseMap({ tileTypes: [{ id: 'a', walkable: true }, { id: 'a', walkable: false }] })), 'map.tileTypes[1].id');
    expectInvalid(() => createTileMap(baseMap({ tiles: [0, 0, 0, 0, 0, 9, 0, 0, 0, 0, 0, 0] })), 'map.tiles[5]');
    expectInvalid(() => createTileMap(baseMap({ width: 0 })), 'map.width');
    expectInvalid(() => createTileMap(baseMap({ height: 1.5 })), 'map.height');
    expectInvalid(() => createTileMap(baseMap({ extra: true })), 'map.extra');
    expectInvalid(() => createTileMap(baseMap({ id: 'Bad Id' })), 'map.id');
    expectInvalid(() => createTileMap(baseMap({ elevation: [0, 0] })), 'map.elevation');
  });

  test('marker 校验：越界、不可通行、重复 id、重叠位置、字段类型', () => {
    expectInvalid(
      () => createTileMap(baseMap({ markers: [{ id: 'm1', kind: 'npc', x: 1, y: 1 }] })),
      'map.markers[0]',
    );
    expectInvalid(
      () => createTileMap(baseMap({ markers: [{ id: 'm1', kind: 'npc', x: 9, y: 0 }] })),
      'map.markers[0].x',
    );
    expectInvalid(
      () => createTileMap(baseMap({ markers: [{ id: 'm1', kind: 'bad', x: 0, y: 0 }] })),
      'map.markers[0].kind',
    );
    expectInvalid(
      () =>
        createTileMap(
          baseMap({
            markers: [
              { id: 'm1', kind: 'npc', x: 0, y: 0 },
              { id: 'm1', kind: 'enemy', x: 1, y: 0 },
            ],
          }),
        ),
      'map.markers[1].id',
    );
    expectInvalid(
      () =>
        createTileMap(
          baseMap({
            markers: [
              { id: 'm1', kind: 'npc', x: 0, y: 0 },
              { id: 'm2', kind: 'enemy', x: 0, y: 0 },
            ],
          }),
        ),
      'map.markers[1]',
    );
  });

  test('marker 合法创建与查询', () => {
    const map = createTileMap(
      baseMap({
        markers: [
          { id: 'elder', kind: 'npc', x: 0, y: 0, targetId: 'npc-elder', label: '村长' },
          { id: 'camp', kind: 'enemy', x: 2, y: 0, targetId: 'bandit' },
        ],
      }),
    );
    expect(map.markers).toHaveLength(2);
    expect(map.markerById('elder')?.targetId).toBe('npc-elder');
    expect(map.markerAt(2, 0)?.kind).toBe('enemy');
    expect(map.markerAt(1, 0)).toBeNull();
    expect(map.markerById('missing')).toBeNull();
  });

  test('TileMap.fromDef 等价 createTileMap', () => {
    const map = TileMap.fromDef(baseMap());
    expect(map.id).toBe('test-map');
  });
});

describe('tilemap 坐标转换', () => {
  test('正交投影中心、偏移与仰角', () => {
    const map = createTileMap(
      baseMap({
        projection: { mode: 'ortho', tileWidth: 10, tileHeight: 20, elevationStep: 5, offsetX: 100, offsetY: 200 },
        elevation: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 0],
      }),
    );
    expect(map.gridToWorld({ x: 0, y: 0 })).toEqual({ x: 105, y: 210 });
    expect(map.gridToWorld({ x: 2, y: 0 })).toEqual({ x: 125, y: 210 });
    expect(map.gridToWorld({ x: 1, y: 2 })).toEqual({ x: 115, y: 250 });
    // (2,2) 仰角 2 => y 减 2*5
    expect(map.gridToWorld({ x: 2, y: 2 })).toEqual({ x: 125, y: 240 });
    expect(map.worldToGrid(105, 210)).toEqual({ x: 0, y: 0 });
    expect(map.worldToGrid(125, 240, 2)).toEqual({ x: 2, y: 2 });
  });

  test('等距投影中心与往返一致', () => {
    const map = createTileMap(
      baseMap({
        width: 5,
        height: 5,
        tiles: new Array<number>(25).fill(0),
        elevation: new Array<number>(25).fill(0),
        projection: { mode: 'iso', tileWidth: 64, tileHeight: 32, elevationStep: 16, offsetX: 10, offsetY: 20 },
      }),
    );
    expect(map.gridToWorld({ x: 0, y: 0 })).toEqual({ x: 10, y: 20 });
    expect(map.gridToWorld({ x: 1, y: 0 })).toEqual({ x: 42, y: 36 });
    expect(map.gridToWorld({ x: 0, y: 1 })).toEqual({ x: -22, y: 36 });
    for (const point of [
      { x: 0, y: 0 },
      { x: 1, y: 0 },
      { x: 0, y: 1 },
      { x: 4, y: 3 },
      { x: 3, y: 4 },
    ] as GridPoint[]) {
      const world = map.gridToWorld(point);
      expect(map.worldToGrid(world.x, world.y)).toEqual(point);
    }
  });

  test('等距仰角：worldToGrid 传入仰角可还原格子', () => {
    const map = createTileMap(
      baseMap({
        width: 4,
        height: 4,
        tiles: new Array<number>(16).fill(0),
        elevation: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 3, 0, 0, 0, 0, 0],
        projection: { mode: 'iso', tileWidth: 64, tileHeight: 32, elevationStep: 16 },
      }),
    );
    const world = map.gridToWorld({ x: 2, y: 2 });
    expect(world.y).toBe(((2 + 2) * 32) / 2 - 3 * 16);
    expect(map.worldToGrid(world.x, world.y, 3)).toEqual({ x: 2, y: 2 });
  });

  test('worldToGrid 不做边界检查，可返回负数/越界坐标', () => {
    const map = createTileMap(baseMap({ projection: { mode: 'ortho', tileWidth: 10, tileHeight: 10 } }));
    expect(map.worldToGrid(-1, -1)).toEqual({ x: -1, y: -1 });
    expect(map.worldToGrid(999, 999)).toEqual({ x: 99, y: 99 });
  });

  test('坐标转换非法输入抛 INVALID_ARGUMENT', () => {
    const map = createTileMap(baseMap());
    expectInvalid(() => map.gridToWorld({ x: -1, y: 0 }), 'grid.x');
    expectInvalid(() => map.gridToWorld({ x: 4, y: 0 }), 'grid');
    expectInvalid(() => map.gridToWorld({ x: 1.5, y: 0 }), 'grid.x');
    expectInvalid(() => map.gridToWorld({ x: 0, y: 3 }), 'grid');
    expectInvalid(() => map.worldToGrid(Number.NaN, 0), 'worldX');
    expectInvalid(() => map.worldToGrid(0, Number.POSITIVE_INFINITY), 'worldY');
    expectInvalid(() => map.worldToGrid(0, 0, Number.NaN), 'elevation');
  });

  test('tileAt / isWalkable / elevationAt 越界行为明确', () => {
    const map = createTileMap(baseMap());
    expect(map.tileAt(0, 0)?.id).toBe('grass');
    expect(map.tileAt(1, 1)?.id).toBe('water');
    expect(map.tileAt(-1, 0)).toBeNull();
    expect(map.tileAt(4, 0)).toBeNull();
    expect(map.tileAt(1.5, 0)).toBeNull();
    expect(map.isWalkable(0, 0)).toBe(true);
    expect(map.isWalkable(1, 1)).toBe(false);
    expect(map.isWalkable(-1, 0)).toBe(false);
    expect(map.elevationAt(0, 0)).toBe(0);
    expectInvalid(() => map.elevationAt(99, 0), 'position');
    expect(map.isInBounds(3, 2)).toBe(true);
    expect(map.isInBounds(4, 2)).toBe(false);
    expect(map.isInBounds(1.5, 1)).toBe(false);
  });
});

describe('A* 寻路', () => {
  test('4 向最短路径包含起点与终点且确定性', () => {
    const map = openMap(5, 4);
    const path = map.findPath({ x: 0, y: 0 }, { x: 3, y: 2 });
    expect(path).not.toBeNull();
    expect(path?.[0]).toEqual({ x: 0, y: 0 });
    expect(path?.[path.length - 1]).toEqual({ x: 3, y: 2 });
    expect(path?.length).toBe(6);
    expect(path).toEqual(map.findPath({ x: 0, y: 0 }, { x: 3, y: 2 }));
  });

  test('起点等于终点返回单点路径', () => {
    const map = openMap();
    expect(map.findPath({ x: 1, y: 1 }, { x: 1, y: 1 })).toEqual([{ x: 1, y: 1 }]);
  });

  test('绕开障碍物且最短', () => {
    const map = createTileMap({
      id: 'wall',
      width: 5,
      height: 5,
      tileTypes: [
        { id: 'floor', walkable: true },
        { id: 'wall', walkable: false },
      ],
      tiles: [
        0, 0, 1, 0, 0,
        0, 0, 1, 0, 0,
        0, 0, 1, 0, 0,
        0, 0, 1, 0, 0,
        0, 0, 0, 0, 0,
      ],
    });
    const path = map.findPath({ x: 0, y: 0 }, { x: 4, y: 0 });
    expect(path).not.toBeNull();
    expect(path?.length).toBe(13);
    for (const point of path ?? []) expect(map.isWalkable(point.x, point.y)).toBe(true);
  });

  test('不可达 / 起点或终点不可通行返回 null', () => {
    const map = createTileMap({
      id: 'island',
      width: 3,
      height: 3,
      tileTypes: [
        { id: 'floor', walkable: true },
        { id: 'water', walkable: false },
      ],
      tiles: [0, 1, 0, 1, 1, 1, 0, 1, 0],
    });
    expect(map.findPath({ x: 0, y: 0 }, { x: 2, y: 2 })).toBeNull();
    expect(map.findPath({ x: 0, y: 0 }, { x: 1, y: 0 })).toBeNull();
    expect(map.findPath({ x: 1, y: 0 }, { x: 0, y: 0 })).toBeNull();
  });

  test('寻路非法坐标 / 未知选项抛 INVALID_ARGUMENT', () => {
    const map = openMap();
    expectInvalid(() => map.findPath({ x: -1, y: 0 }, { x: 0, y: 0 }), 'start.x')
    expectInvalid(() => map.findPath({ x: 0, y: 0 }, { x: 9, y: 0 }), 'goal');
    expectInvalid(() => map.findPath({ x: 0.5, y: 0 }, { x: 0, y: 0 }), 'start.x');
    expectInvalid(() => map.findPath({ x: 0, y: 0 }, { x: 1, y: 1 }, { extra: true } as never), 'pathOptions.extra');
    expect(validatePathOptions(undefined)).toEqual({ allowDiagonal: false });
    expect(validatePathOptions({ allowDiagonal: true })).toEqual({ allowDiagonal: true });
  });

  test('8 向寻路更短且不穿角', () => {
    const map = openMap(4, 4);
    const path4 = map.findPath({ x: 0, y: 0 }, { x: 2, y: 2 });
    const path8 = map.findPath({ x: 0, y: 0 }, { x: 2, y: 2 }, { allowDiagonal: true });
    expect(path4?.length).toBe(5);
    expect(path8?.length).toBe(3);
    expect(path8).toEqual([
      { x: 0, y: 0 },
      { x: 1, y: 1 },
      { x: 2, y: 2 },
    ]);

    const blockedCorner = createTileMap({
      id: 'corner',
      width: 3,
      height: 3,
      tileTypes: [
        { id: 'floor', walkable: true },
        { id: 'wall', walkable: false },
      ],
      tiles: [0, 1, 0, 0, 0, 0, 0, 0, 0],
    });
    const around = blockedCorner.findPath({ x: 0, y: 0 }, { x: 1, y: 1 }, { allowDiagonal: true });
    expect(around).not.toBeNull();
    expect(around).not.toContainEqual({ x: 1, y: 0 });
    expect(around?.length).toBe(3);
  });

  test('neighbors 确定性顺序与 4/8 向规则', () => {
    const map = openMap(3, 3);
    expect(map.neighbors({ x: 1, y: 1 })).toEqual([
      { x: 1, y: 0 },
      { x: 2, y: 1 },
      { x: 1, y: 2 },
      { x: 0, y: 1 },
    ]);
    expect(map.neighbors({ x: 1, y: 1 }, { allowDiagonal: true })).toEqual([
      { x: 1, y: 0 },
      { x: 2, y: 1 },
      { x: 1, y: 2 },
      { x: 0, y: 1 },
      { x: 2, y: 0 },
      { x: 2, y: 2 },
      { x: 0, y: 2 },
      { x: 0, y: 0 },
    ]);
    expectInvalid(() => map.neighbors({ x: 5, y: 0 }), 'point');
  });
});

describe('PathWalker 逐步移动', () => {
  test('沿路径逐格移动，不穿透障碍', () => {
    const map = createTileMap({
      id: 'path',
      width: 4,
      height: 4,
      tileTypes: [
        { id: 'floor', walkable: true },
        { id: 'wall', walkable: false },
      ],
      tiles: [
        0, 0, 0, 0,
        1, 1, 0, 0,
        0, 0, 0, 0,
        0, 0, 0, 0,
      ],
    });
    const walker = new PathWalker(map, { x: 0, y: 0 });
    const path = walker.followPath({ x: 0, y: 2 });
    expect(path).not.toBeNull();
    expect(walker.isMoving).toBe(true);
    expect(walker.remainingPath.length).toBe(path!.length - 1);
    const steps = [];
    while (walker.isMoving) {
      const result = walker.step();
      expect(result.kind).toBe('moved');
      steps.push(result);
    }
    expect(walker.position).toEqual({ x: 0, y: 2 });
    expect(walker.steps).toBe(path!.length - 1);
    expect(steps[steps.length - 1]).toMatchObject({ kind: 'moved', arrived: true, remaining: 0 });
    expect(walker.step()).toEqual({ kind: 'idle', position: { x: 0, y: 2 } });
  });

  test('setPath 校验起点、连续性、障碍与斜向穿角', () => {
    const map = createTileMap({
      id: 'path',
      width: 3,
      height: 3,
      tileTypes: [
        { id: 'floor', walkable: true },
        { id: 'wall', walkable: false },
      ],
      tiles: [0, 1, 0, 1, 0, 0, 0, 0, 0],
    });
    const walker = new PathWalker(map, { x: 1, y: 1 });
    expectInvalid(() => walker.setPath([{ x: 2, y: 1 }, { x: 1, y: 1 }]), 'path[0]');
    expectInvalid(() => walker.setPath([{ x: 1, y: 1 }, { x: 0, y: 0 }]), 'path[1]');
    expectInvalid(() => walker.setPath([{ x: 1, y: 1 }, { x: 1, y: 0 }]), 'path[1]');
    expectInvalid(() => walker.setPath([{ x: 1, y: 1 }, { x: 2, y: 1 }, { x: 0, y: 2 }]), 'path[2]');
    expectInvalid(() => walker.setPath([{ x: 1, y: 1 }, { x: 2, y: 2 }, { x: 0, y: 0 }]), 'path[2]');
    expectInvalid(() => walker.setPath([]), 'path');
  });

  test('followPath 不可达返回 null 并清空路径', () => {
    const map = createTileMap({
      id: 'wall',
      width: 3,
      height: 1,
      tileTypes: [
        { id: 'floor', walkable: true },
        { id: 'wall', walkable: false },
      ],
      tiles: [0, 1, 0],
    });
    const map2 = createTileMap({
      id: 'wall2',
      width: 3,
      height: 2,
      tileTypes: [
        { id: 'floor', walkable: true },
        { id: 'wall', walkable: false },
      ],
      tiles: [0, 1, 0, 0, 1, 0],
    });
    expect(map.findPath({ x: 0, y: 0 }, { x: 2, y: 0 })).toBeNull();
    const walker = new PathWalker(map2, { x: 0, y: 0 });
    walker.setPath([{ x: 0, y: 0 }, { x: 0, y: 1 }]);
    expect(walker.isMoving).toBe(true);
    expect(walker.followPath({ x: 2, y: 1 })).toBeNull();
    expect(walker.isMoving).toBe(false);
    expect(walker.position).toEqual({ x: 0, y: 0 });
  });

  test('构造 PathWalker 校验起点，blocked 结果防御无效路径', () => {
    const map = createTileMap(baseMap());
    expectInvalid(() => new PathWalker(map, { x: 1, y: 1 }), 'start');
    expectInvalid(() => new PathWalker(map, { x: 9, y: 0 }), 'start');
    const walker = new PathWalker(map, { x: 0, y: 0 });
    expect(walker.followRemaining()).toEqual([]);
    walker.clearPath();
    expect(walker.step()).toEqual({ kind: 'idle', position: { x: 0, y: 0 } });
  });
});
