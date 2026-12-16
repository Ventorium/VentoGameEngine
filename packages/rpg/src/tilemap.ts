/**
 * 网格 TileMap、正交/等距坐标转换、A* 寻路与逐步探索移动（纯逻辑，无渲染）。
 *
 * 坐标约定：
 * - 网格坐标 (x, y) 为整数，x 向右、y 向下，范围 [0,width-1] × [0,height-1]。
 * - gridToWorld 返回格子世界锚点：正交为格中心，等距为菱形中心；
 *   仰角（elevation）使 y 减小 elevation * elevationStep。
 * - worldToGrid 将任意世界坐标向下取整为所在格（等距按菱形格），不做边界检查；
 *   非有限输入抛 INVALID_ARGUMENT。
 * - gridToWorld / findPath / PathWalker 对非整数或越界坐标抛 INVALID_ARGUMENT。
 * - 寻路：默认 4 向，可选 8 向但禁止穿角；起点/终点不可通行或不可达返回 null；
 *   路径包含起点与终点；平局顺序固定为 f → h → y → x。
 */

import { EngineError } from '@ventogame/core';

import type { GridPoint } from './types';
import {
  assertNoUnknownKeys,
  fail,
  isRecord,
  readBoolean,
  readFiniteNumber,
  readId,
  readInteger,
  readString,
} from './validate';

export type ProjectionMode = 'ortho' | 'iso';

export interface ProjectionOptions {
  readonly mode?: ProjectionMode;
  readonly tileWidth?: number;
  readonly tileHeight?: number;
  readonly elevationStep?: number;
  readonly offsetX?: number;
  readonly offsetY?: number;
}

export interface TileMapProjection {
  readonly mode: ProjectionMode;
  readonly tileWidth: number;
  readonly tileHeight: number;
  readonly elevationStep: number;
  readonly offsetX: number;
  readonly offsetY: number;
}

export interface TileDef {
  readonly id: string;
  readonly name?: string;
  readonly walkable: boolean;
  readonly terrain?: string;
  readonly elevation?: number;
}

export type MapMarkerKind = 'npc' | 'enemy' | 'interactable' | 'exit';

export interface MapMarkerDef {
  readonly id: string;
  readonly kind: MapMarkerKind;
  readonly x: number;
  readonly y: number;
  readonly targetId?: string;
  readonly label?: string;
}

export interface MapMarker {
  readonly id: string;
  readonly kind: MapMarkerKind;
  readonly position: GridPoint;
  readonly targetId?: string;
  readonly label?: string;
}

export interface TileMapDef {
  readonly id: string;
  readonly width: number;
  readonly height: number;
  readonly tiles: readonly number[];
  readonly tileTypes: readonly TileDef[];
  readonly elevation?: readonly number[];
  readonly projection?: ProjectionOptions;
  readonly markers?: readonly MapMarkerDef[];
}

export interface PathOptions {
  readonly allowDiagonal?: boolean;
}

export interface WorldPoint {
  readonly x: number;
  readonly y: number;
}

export interface WalkStepMoved {
  readonly kind: 'moved';
  readonly from: GridPoint;
  readonly to: GridPoint;
  readonly remaining: number;
  readonly arrived: boolean;
}

export interface WalkStepBlocked {
  readonly kind: 'blocked';
  readonly position: GridPoint;
  readonly next: GridPoint;
}

export interface WalkStepIdle {
  readonly kind: 'idle';
  readonly position: GridPoint;
}

export type WalkStepResult = WalkStepMoved | WalkStepBlocked | WalkStepIdle;

const TILE_KEYS = ['id', 'name', 'walkable', 'terrain', 'elevation'] as const;
const MAP_KEYS = [
  'id',
  'width',
  'height',
  'tiles',
  'tileTypes',
  'elevation',
  'projection',
  'markers',
] as const;
const MARKER_KINDS: readonly MapMarkerKind[] = ['npc', 'enemy', 'interactable', 'exit'];
const MARKER_KEYS = ['id', 'kind', 'x', 'y', 'targetId', 'label'] as const;
const PROJECTION_KEYS = [
  'mode',
  'tileWidth',
  'tileHeight',
  'elevationStep',
  'offsetX',
  'offsetY',
] as const;

export function validateProjection(raw: unknown, path = 'projection'): TileMapProjection {
  if (raw === undefined) {
    return { mode: 'ortho', tileWidth: 32, tileHeight: 32, elevationStep: 0, offsetX: 0, offsetY: 0 };
  }
  if (!isRecord(raw)) {
    fail(path, 'projection must be an object', 'provide projection options or omit it');
  }
  assertNoUnknownKeys(raw, PROJECTION_KEYS, path);
  let mode: ProjectionMode = 'ortho';
  if (raw['mode'] !== undefined) {
    if (raw['mode'] !== 'ortho' && raw['mode'] !== 'iso') {
      fail(`${path}.mode`, `invalid projection mode "${String(raw['mode'])}"`, 'use "ortho" or "iso"');
    }
    mode = raw['mode'];
  }
  const defaultWidth = mode === 'iso' ? 64 : 32;
  const defaultHeight = mode === 'iso' ? 32 : 32;
  const tileWidth =
    raw['tileWidth'] === undefined
      ? defaultWidth
      : readFiniteNumber(raw['tileWidth'], `${path}.tileWidth`, { min: 0, exclusiveMin: true });
  const tileHeight =
    raw['tileHeight'] === undefined
      ? defaultHeight
      : readFiniteNumber(raw['tileHeight'], `${path}.tileHeight`, { min: 0, exclusiveMin: true });
  const elevationStep =
    raw['elevationStep'] === undefined
      ? 0
      : readFiniteNumber(raw['elevationStep'], `${path}.elevationStep`, { min: 0 });
  const offsetX =
    raw['offsetX'] === undefined
      ? 0
      : readFiniteNumber(raw['offsetX'], `${path}.offsetX`);
  const offsetY =
    raw['offsetY'] === undefined
      ? 0
      : readFiniteNumber(raw['offsetY'], `${path}.offsetY`);
  return { mode, tileWidth, tileHeight, elevationStep, offsetX, offsetY };
}

function validateTileDef(raw: unknown, path: string): TileDef {
  if (!isRecord(raw)) {
    fail(path, 'tile type must be an object', 'provide { id, walkable, ... }');
  }
  assertNoUnknownKeys(raw, TILE_KEYS, path);
  const id = readId(raw['id'], `${path}.id`);
  const name = raw['name'] === undefined ? undefined : readString(raw['name'], `${path}.name`, { maxLength: 64 });
  const walkable = readBoolean(raw['walkable'], `${path}.walkable`);
  const terrain = raw['terrain'] === undefined ? undefined : readString(raw['terrain'], `${path}.terrain`, { maxLength: 64 });
  const elevation = raw['elevation'] === undefined ? undefined : readInteger(raw['elevation'], `${path}.elevation`, 0, 999);
  return {
    id,
    ...(name === undefined ? {} : { name }),
    walkable,
    ...(terrain === undefined ? {} : { terrain }),
    ...(elevation === undefined ? {} : { elevation }),
  };
}

function validateMarker(
  raw: unknown,
  path: string,
  width: number,
  height: number,
  tileIndex: readonly number[],
  tileTypes: readonly TileDef[],
): MapMarkerDef {
  if (!isRecord(raw)) {
    fail(path, 'marker must be an object', 'provide { id, kind, x, y }');
  }
  assertNoUnknownKeys(raw, MARKER_KEYS, path);
  const id = readId(raw['id'], `${path}.id`);
  const kindRaw = raw['kind'];
  if (typeof kindRaw !== 'string' || !(MARKER_KINDS as readonly string[]).includes(kindRaw)) {
    fail(`${path}.kind`, `invalid marker kind "${String(kindRaw)}"`, `allowed kinds: ${MARKER_KINDS.join(', ')}`, {
      allowed: [...MARKER_KINDS],
    });
  }
  const kind = kindRaw as MapMarkerKind;
  const x = readInteger(raw['x'], `${path}.x`, 0, width - 1);
  const y = readInteger(raw['y'], `${path}.y`, 0, height - 1);
  const index = tileIndex[y * width + x];
  const tile = index === undefined ? undefined : tileTypes[index];
  if (tile === undefined || !tile.walkable) {
    fail(`${path}`, 'marker must be placed on a walkable tile', 'move the marker to a walkable tile');
  }
  const targetId = raw['targetId'] === undefined ? undefined : readId(raw['targetId'], `${path}.targetId`);
  const label = raw['label'] === undefined ? undefined : readString(raw['label'], `${path}.label`, { maxLength: 128 });
  return {
    id,
    kind,
    x,
    y,
    ...(targetId === undefined ? {} : { targetId }),
    ...(label === undefined ? {} : { label }),
  };
}

function pointKey(x: number, y: number): string {
  return `${x},${y}`;
}

function readGridPointStrict(value: unknown, path: string): GridPoint {
  if (!isRecord(value)) {
    fail(path, 'must be a grid point { x, y }', 'provide integer grid coordinates');
  }
  assertNoUnknownKeys(value, ['x', 'y'], path);
  const x = readInteger(value['x'], `${path}.x`, 0, Number.MAX_SAFE_INTEGER);
  const y = readInteger(value['y'], `${path}.y`, 0, Number.MAX_SAFE_INTEGER);
  return { x, y };
}

export function validatePathOptions(raw: unknown): PathOptions {
  if (raw === undefined) return { allowDiagonal: false };
  if (!isRecord(raw)) {
    fail('pathOptions', 'must be an object', 'provide { allowDiagonal?: boolean }');
  }
  assertNoUnknownKeys(raw, ['allowDiagonal'], 'pathOptions');
  return {
    allowDiagonal: raw['allowDiagonal'] === undefined ? false : readBoolean(raw['allowDiagonal'], 'pathOptions.allowDiagonal'),
  };
}

const DIRECTIONS_4: readonly { readonly dx: number; readonly dy: number }[] = [
  { dx: 0, dy: -1 },
  { dx: 1, dy: 0 },
  { dx: 0, dy: 1 },
  { dx: -1, dy: 0 },
];

const DIRECTIONS_DIAGONAL: readonly { readonly dx: number; readonly dy: number }[] = [
  { dx: 1, dy: -1 },
  { dx: 1, dy: 1 },
  { dx: -1, dy: 1 },
  { dx: -1, dy: -1 },
];

export class TileMap {
  readonly id: string;
  readonly width: number;
  readonly height: number;
  readonly projection: TileMapProjection;
  readonly tileTypes: readonly TileDef[];
  readonly markers: readonly MapMarker[];

  private readonly tileIndex: readonly number[];
  private readonly elevation: readonly number[];

  private constructor(
    id: string,
    width: number,
    height: number,
    projection: TileMapProjection,
    tileTypes: readonly TileDef[],
    tileIndex: readonly number[],
    elevation: readonly number[],
    markers: readonly MapMarker[],
  ) {
    this.id = id;
    this.width = width;
    this.height = height;
    this.projection = projection;
    this.tileTypes = tileTypes;
    this.tileIndex = tileIndex;
    this.elevation = elevation;
    this.markers = markers;
  }

  static fromDef(raw: unknown): TileMap {
    if (!isRecord(raw)) {
      fail('map', 'map definition must be an object', 'provide a TileMapDef object');
    }
    assertNoUnknownKeys(raw, MAP_KEYS, 'map');
    const id = readId(raw['id'], 'map.id');
    const width = readInteger(raw['width'], 'map.width', 1, 256);
    const height = readInteger(raw['height'], 'map.height', 1, 256);
    if (!Array.isArray(raw['tileTypes']) || raw['tileTypes'].length === 0) {
      fail('map.tileTypes', 'must be a non-empty array', 'define at least one tile type');
    }
    const tileTypes: TileDef[] = [];
    const tileTypeIds = new Set<string>();
    for (let i = 0; i < raw['tileTypes'].length; i += 1) {
      const tile = validateTileDef(raw['tileTypes'][i], `map.tileTypes[${i}]`);
      if (tileTypeIds.has(tile.id)) {
        fail(`map.tileTypes[${i}].id`, `duplicate tile type id "${tile.id}"`, 'use unique tile type ids');
      }
      tileTypeIds.add(tile.id);
      tileTypes.push(tile);
    }
    if (!Array.isArray(raw['tiles'])) {
      fail('map.tiles', 'must be an array of tile type indices', 'provide a flat array of length width * height');
    }
    const expected = width * height;
    if (raw['tiles'].length !== expected) {
      fail(
        'map.tiles',
        `expected ${expected} tiles, got ${raw['tiles'].length}`,
        `provide a flat tiles array of length ${width} * ${height}`,
      );
    }
    const tileIndex: number[] = [];
    for (let i = 0; i < expected; i += 1) {
      tileIndex.push(readInteger(raw['tiles'][i], `map.tiles[${i}]`, 0, tileTypes.length - 1));
    }
    let elevation: number[] = new Array<number>(expected).fill(0);
    if (raw['elevation'] !== undefined) {
      if (!Array.isArray(raw['elevation']) || raw['elevation'].length !== expected) {
        fail('map.elevation', `must be an array of length ${expected}`, 'provide one elevation per tile');
      }
      elevation = raw['elevation'].map((entry, index) => readInteger(entry, `map.elevation[${index}]`, 0, 999));
    } else {
      elevation = elevation.map((_, index) => {
        const tile = tileTypes[tileIndex[index] as number];
        return tile?.elevation ?? 0;
      });
    }
    const projection = validateProjection(raw['projection'], 'map.projection');
    const markers: MapMarker[] = [];
    if (raw['markers'] !== undefined) {
      if (!Array.isArray(raw['markers'])) {
        fail('map.markers', 'must be an array', 'provide an array of marker definitions');
      }
      const markerIds = new Set<string>();
      const markerPositions = new Set<string>();
      for (let i = 0; i < raw['markers'].length; i += 1) {
        const markerDef = validateMarker(
          raw['markers'][i],
          `map.markers[${i}]`,
          width,
          height,
          tileIndex,
          tileTypes,
        );
        if (markerIds.has(markerDef.id)) {
          fail(`map.markers[${i}].id`, `duplicate marker id "${markerDef.id}"`, 'use unique marker ids');
        }
        markerIds.add(markerDef.id);
        const posKey = pointKey(markerDef.x, markerDef.y);
        if (markerPositions.has(posKey)) {
          fail(
            `map.markers[${i}]`,
            `marker overlaps another marker at (${markerDef.x}, ${markerDef.y})`,
            'place markers on distinct walkable tiles',
          );
        }
        markerPositions.add(posKey);
        markers.push({
          id: markerDef.id,
          kind: markerDef.kind,
          position: { x: markerDef.x, y: markerDef.y },
          ...(markerDef.targetId === undefined ? {} : { targetId: markerDef.targetId }),
          ...(markerDef.label === undefined ? {} : { label: markerDef.label }),
        });
      }
    }
    return new TileMap(id, width, height, projection, tileTypes, tileIndex, elevation, markers);
  }

  isInBounds(x: number, y: number): boolean {
    return (
      Number.isInteger(x) &&
      Number.isInteger(y) &&
      x >= 0 &&
      y >= 0 &&
      x < this.width &&
      y < this.height
    );
  }

  private requireInBounds(x: number, y: number, path: string): void {
    if (!Number.isInteger(x) || !Number.isInteger(y)) {
      fail(path, 'grid coordinates must be integers', 'provide integer x/y grid coordinates');
    }
    if (x < 0 || y < 0 || x >= this.width || y >= this.height) {
      fail(
        path,
        `grid coordinate (${x}, ${y}) is outside map ${this.width}x${this.height}`,
        `use x in [0, ${this.width - 1}] and y in [0, ${this.height - 1}]`,
        { x, y, width: this.width, height: this.height },
      );
    }
  }

  tileAt(x: number, y: number): TileDef | null {
    if (!this.isInBounds(x, y)) return null;
    const index = this.tileIndex[y * this.width + x];
    if (index === undefined) return null;
    return this.tileTypes[index] ?? null;
  }

  tileTypeIndexAt(x: number, y: number): number | null {
    if (!this.isInBounds(x, y)) return null;
    return this.tileIndex[y * this.width + x] ?? null;
  }

  isWalkable(x: number, y: number): boolean {
    const tile = this.tileAt(x, y);
    return tile !== null && tile.walkable;
  }

  elevationAt(x: number, y: number): number {
    this.requireInBounds(x, y, 'position');
    return this.elevation[y * this.width + x] ?? 0;
  }

  markerAt(x: number, y: number): MapMarker | null {
    for (const marker of this.markers) {
      if (marker.position.x === x && marker.position.y === y) return marker;
    }
    return null;
  }

  markerById(id: string): MapMarker | null {
    for (const marker of this.markers) {
      if (marker.id === id) return marker;
    }
    return null;
  }

  gridToWorld(point: GridPoint): WorldPoint {
    const grid = readGridPointStrict(point, 'grid');
    this.requireInBounds(grid.x, grid.y, 'grid');
    const p = this.projection;
    const level = this.elevation[grid.y * this.width + grid.x] ?? 0;
    if (p.mode === 'ortho') {
      return {
        x: p.offsetX + (grid.x + 0.5) * p.tileWidth,
        y: p.offsetY + (grid.y + 0.5) * p.tileHeight - level * p.elevationStep,
      };
    }
    return {
      x: p.offsetX + ((grid.x - grid.y) * p.tileWidth) / 2,
      y: p.offsetY + ((grid.x + grid.y) * p.tileHeight) / 2 - level * p.elevationStep,
    };
  }

  /**
   * 世界坐标 → 所在网格坐标（等距按菱形格，边界按半开区间归属）。
   * 不做边界检查，可能返回负数或越界坐标；传入 elevation 用于抵消格子抬升。
   */
  worldToGrid(worldX: number, worldY: number, elevation = 0): GridPoint {
    const wx = readFiniteNumber(worldX, 'worldX');
    const wy = readFiniteNumber(worldY, 'worldY');
    const elev = readFiniteNumber(elevation, 'elevation');
    const p = this.projection;
    const adjustedY = wy + elev * p.elevationStep;
    if (p.mode === 'ortho') {
      return {
        x: Math.floor((wx - p.offsetX) / p.tileWidth),
        y: Math.floor((adjustedY - p.offsetY) / p.tileHeight),
      };
    }
    const u = (wx - p.offsetX) / (p.tileWidth / 2);
    const v = (adjustedY - p.offsetY) / (p.tileHeight / 2);
    const fx = (u + v) / 2;
    const fy = (v - u) / 2;
    return {
      x: Math.floor(fx + 0.5),
      y: Math.floor(fy + 0.5),
    };
  }

  neighbors(point: GridPoint, options?: PathOptions): GridPoint[] {
    const start = readGridPointStrict(point, 'point');
    this.requireInBounds(start.x, start.y, 'point');
    const opts = validatePathOptions(options);
    const out: GridPoint[] = [];
    for (const dir of DIRECTIONS_4) {
      const nx = start.x + dir.dx;
      const ny = start.y + dir.dy;
      if (this.isWalkable(nx, ny)) out.push({ x: nx, y: ny });
    }
    if (opts.allowDiagonal === true) {
      for (const dir of DIRECTIONS_DIAGONAL) {
        const nx = start.x + dir.dx;
        const ny = start.y + dir.dy;
        if (
          this.isWalkable(nx, ny) &&
          this.isWalkable(start.x + dir.dx, start.y) &&
          this.isWalkable(start.x, start.y + dir.dy)
        ) {
          out.push({ x: nx, y: ny });
        }
      }
    }
    return out;
  }

  findPath(start: GridPoint, goal: GridPoint, options?: PathOptions): GridPoint[] | null {
    const startPoint = readGridPointStrict(start, 'start');
    const goalPoint = readGridPointStrict(goal, 'goal');
    this.requireInBounds(startPoint.x, startPoint.y, 'start');
    this.requireInBounds(goalPoint.x, goalPoint.y, 'goal');
    const opts = validatePathOptions(options);
    const diagonal = opts.allowDiagonal === true;
    if (this.isWalkable(startPoint.x, startPoint.y) === false) return null;
    if (this.isWalkable(goalPoint.x, goalPoint.y) === false) return null;
    if (startPoint.x === goalPoint.x && startPoint.y === goalPoint.y) {
      return [{ x: startPoint.x, y: startPoint.y }];
    }

    const orthCost = diagonal ? 10 : 1;
    const diagCost = 14;
    const heuristic = (x: number, y: number): number => {
      const dx = Math.abs(x - goalPoint.x);
      const dy = Math.abs(y - goalPoint.y);
      if (!diagonal) return dx + dy;
      return 10 * (dx + dy) - 6 * Math.min(dx, dy);
    };

    interface OpenNode {
      readonly x: number;
      readonly y: number;
      readonly g: number;
      readonly h: number;
      readonly f: number;
    }

    const startKey = pointKey(startPoint.x, startPoint.y);
    const goalKey = pointKey(goalPoint.x, goalPoint.y);
    const open: OpenNode[] = [];
    const closed = new Set<string>();
    const gScore = new Map<string, number>();
    const cameFrom = new Map<string, string>();
    const coordByKey = new Map<string, GridPoint>();
    coordByKey.set(startKey, { x: startPoint.x, y: startPoint.y });
    gScore.set(startKey, 0);
    open.push({
      x: startPoint.x,
      y: startPoint.y,
      g: 0,
      h: heuristic(startPoint.x, startPoint.y),
      f: heuristic(startPoint.x, startPoint.y),
    });

    while (open.length > 0) {
      let bestIndex = 0;
      for (let i = 1; i < open.length; i += 1) {
        const a = open[i] as OpenNode;
        const b = open[bestIndex] as OpenNode;
        const better =
          a.f < b.f ||
          (a.f === b.f && a.h < b.h) ||
          (a.f === b.f && a.h === b.h && a.y < b.y) ||
          (a.f === b.f && a.h === b.h && a.y === b.y && a.x < b.x);
        if (better) bestIndex = i;
      }
      const current = open.splice(bestIndex, 1)[0] as OpenNode;
      const currentKey = pointKey(current.x, current.y);
      if (closed.has(currentKey)) continue;
      closed.add(currentKey);
      if (currentKey === goalKey) {
        const path: GridPoint[] = [];
        let cursor: string | undefined = goalKey;
        while (cursor !== undefined) {
          const point = coordByKey.get(cursor);
          if (point !== undefined) path.push({ x: point.x, y: point.y });
          cursor = cameFrom.get(cursor);
        }
        path.reverse();
        return path;
      }
      const neighbourPoints = this.neighbors({ x: current.x, y: current.y }, { allowDiagonal: diagonal });
      for (const next of neighbourPoints) {
        const nextKey = pointKey(next.x, next.y);
        if (closed.has(nextKey)) continue;
        const isDiagonalMove = next.x !== current.x && next.y !== current.y;
        const stepCost = isDiagonalMove ? diagCost : orthCost;
        const tentative = current.g + stepCost;
        const known = gScore.get(nextKey);
        if (known !== undefined && tentative >= known) continue;
        gScore.set(nextKey, tentative);
        cameFrom.set(nextKey, currentKey);
        coordByKey.set(nextKey, { x: next.x, y: next.y });
        const h = heuristic(next.x, next.y);
        open.push({ x: next.x, y: next.y, g: tentative, h, f: tentative + h });
      }
    }
    return null;
  }
}

export function createTileMap(def: unknown): TileMap {
  return TileMap.fromDef(def);
}

function gridEquals(a: GridPoint, b: GridPoint): boolean {
  return a.x === b.x && a.y === b.y;
}

/** 沿寻路结果逐步移动的确定性步行器（固定一次一格）。 */
export class PathWalker {
  readonly map: TileMap;
  private current: GridPoint;
  private remaining: GridPoint[];
  private stepsTaken = 0;

  constructor(map: TileMap, start: GridPoint) {
    const point = readGridPointStrict(start, 'start');
    if (!map.isInBounds(point.x, point.y)) {
      fail('start', `start (${point.x}, ${point.y}) is outside map`, 'provide an in-bounds grid coordinate');
    }
    if (!map.isWalkable(point.x, point.y)) {
      fail('start', `start (${point.x}, ${point.y}) is not walkable`, 'start on a walkable tile');
    }
    this.map = map;
    this.current = point;
    this.remaining = [];
  }

  get position(): GridPoint {
    return { x: this.current.x, y: this.current.y };
  }

  get remainingPath(): GridPoint[] {
    return this.remaining.map((point) => ({ x: point.x, y: point.y }));
  }

  get isMoving(): boolean {
    return this.remaining.length > 0;
  }

  get steps(): number {
    return this.stepsTaken;
  }

  clearPath(): void {
    this.remaining = [];
  }

  setPath(path: readonly GridPoint[]): void {
    if (!Array.isArray(path) || path.length === 0) {
      fail('path', 'path must be a non-empty array of grid points', 'provide a path starting at the current position');
    }
    const validated: GridPoint[] = [];
    for (let i = 0; i < path.length; i += 1) {
      const raw = path[i];
      const point = readGridPointStrict(raw, `path[${i}]`);
      if (!this.map.isInBounds(point.x, point.y)) {
        fail(`path[${i}]`, `path point (${point.x}, ${point.y}) is outside map`, 'keep path points in bounds');
      }
      if (!this.map.isWalkable(point.x, point.y)) {
        fail(`path[${i}]`, `path point (${point.x}, ${point.y}) is not walkable`, 'path must not cross obstacles');
      }
      const previous = validated[i - 1];
      if (previous !== undefined) {
        const dx = point.x - previous.x;
        const dy = point.y - previous.y;
        const manhattan = Math.abs(dx) + Math.abs(dy);
        if (manhattan === 1) {
          // orthogonal step
        } else if (Math.abs(dx) === 1 && Math.abs(dy) === 1) {
          // diagonal step: must not cut corners
          if (!this.map.isWalkable(previous.x + dx, previous.y) || !this.map.isWalkable(previous.x, previous.y + dy)) {
            fail(`path[${i}]`, 'diagonal step cuts across a blocked corner', 'path around obstacles without corner cutting');
          }
        } else {
          fail(`path[${i}]`, 'path points must be adjacent', 'provide contiguous 4- or 8-neighbour steps');
        }
      }
      validated.push(point);
    }
    const first = validated[0] as GridPoint;
    if (!gridEquals(first, this.current)) {
      fail('path[0]', 'path must start at the walker current position', 'prepend the current position to the path');
    }
    this.remaining = validated.slice(1);
    this.stepsTaken = 0;
  }

  followPath(target: GridPoint, options?: PathOptions): GridPoint[] | null {
    const path = this.map.findPath(this.current, target, options);
    if (path === null) {
      this.remaining = [];
      return null;
    }
    this.setPath(path);
    return path.map((point) => ({ x: point.x, y: point.y }));
  }

  step(): WalkStepResult {
    const next = this.remaining[0];
    if (next === undefined) {
      return { kind: 'idle', position: { x: this.current.x, y: this.current.y } };
    }
    if (!this.map.isWalkable(next.x, next.y)) {
      this.remaining = [];
      return {
        kind: 'blocked',
        position: { x: this.current.x, y: this.current.y },
        next: { x: next.x, y: next.y },
      };
    }
    const from: GridPoint = { x: this.current.x, y: this.current.y };
    this.remaining.shift();
    this.current = { x: next.x, y: next.y };
    this.stepsTaken += 1;
    return {
      kind: 'moved',
      from,
      to: { x: this.current.x, y: this.current.y },
      remaining: this.remaining.length,
      arrived: this.remaining.length === 0,
    };
  }

  /** 走完当前路径，返回每一步结果；遇到 blocked 时停止。 */
  followRemaining(): WalkStepResult[] {
    const out: WalkStepResult[] = [];
    while (this.remaining.length > 0) {
      const result = this.step();
      out.push(result);
      if (result.kind !== 'moved') break;
    }
    return out;
  }
}

export function assertWalkable(map: TileMap, point: GridPoint): void {
  if (!map.isInBounds(point.x, point.y) || !map.isWalkable(point.x, point.y)) {
    throw new EngineError('INVALID_STATE', `position (${point.x}, ${point.y}) is not walkable`, {
      details: { path: 'position', x: point.x, y: point.y },
      hint: 'move the character onto a walkable tile',
    });
  }
}
