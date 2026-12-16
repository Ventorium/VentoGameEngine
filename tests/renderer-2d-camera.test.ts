/**
 * renderer-2d：OrthographicCamera2D 契约测试（ADR-0022 §2）。
 *
 * 覆盖：默认矩阵 / 列主序索引 / worldToScreen 与矩阵一致 / screenToWorld 互逆 /
 * 平移缩放旋转解析案例 / getVisibleBounds（含旋转）/ resize / 非法参数 INVALID_ARGUMENT。
 */

import { describe, expect, test } from 'bun:test';

import { EngineError } from '../packages/core/src/index';
import { OrthographicCamera2D } from '../packages/renderer-2d/src/index';

function expectEngineError(fn: () => unknown, code: EngineError['code']): EngineError {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(EngineError);
  const engineError = caught as EngineError;
  expect(engineError.code).toBe(code);
  expect(engineError.hint).toBeTruthy();
  return engineError;
}

function expectClose(actual: number, expected: number, tolerance = 1e-4): void {
  expect(Math.abs(actual - expected)).toBeLessThanOrEqual(tolerance);
}

function expectPointClose(
  actual: { readonly x: number; readonly y: number },
  expected: { readonly x: number; readonly y: number },
  tolerance = 1e-4,
): void {
  expectClose(actual.x, expected.x, tolerance);
  expectClose(actual.y, expected.y, tolerance);
}

function applyMatrix(matrix: Float32Array, x: number, y: number) {
  // 列主序 mat4：clip.x = m0*x + m4*y + m8*z + m12；clip.y = m1*x + m5*y + m9*z + m13。
  return {
    x: matrix[0]! * x + matrix[4]! * y + matrix[12]!,
    y: matrix[1]! * x + matrix[5]! * y + matrix[13]!,
    z: matrix[2]! * x + matrix[6]! * y + matrix[14]!,
    w: matrix[3]! * x + matrix[7]! * y + matrix[15]!,
  };
}

function expectMatrixMatchesWorldToScreen(camera: OrthographicCamera2D): void {
  const matrix = camera.getViewProjectionMatrix();
  expect(matrix).toBeInstanceOf(Float32Array);
  expect(matrix).toHaveLength(16);
  const points: readonly [number, number][] = [
    [camera.position.x, camera.position.y],
    [camera.position.x + 37, camera.position.y - 19],
    [camera.position.x - 123.5, camera.position.y + 42.25],
    [0, 0],
    [640, 360],
  ];
  for (const [x, y] of points) {
    const screen = camera.worldToScreen(x, y);
    const clip = applyMatrix(matrix, x, y);
    const expectedClipX = ((screen.x - camera.viewportWidth / 2) * 2) / camera.viewportWidth;
    const expectedClipY = (-(screen.y - camera.viewportHeight / 2) * 2) / camera.viewportHeight;
    expectClose(clip.x, expectedClipX, Math.max(1e-4, Math.abs(expectedClipX) * 1e-4));
    expectClose(clip.y, expectedClipY, Math.max(1e-4, Math.abs(expectedClipY) * 1e-4));
    expectClose(clip.z, 0, 1e-6);
    expectClose(clip.w, 1, 1e-6);
  }
}

describe('OrthographicCamera2D', () => {
  test('缺省构造：position(0,0) / zoom 1 / rotation 0 / viewport 1280x720', () => {
    const camera = new OrthographicCamera2D();
    expect(camera.position).toEqual({ x: 0, y: 0 });
    expect(camera.zoom).toBe(1);
    expect(camera.rotation).toBe(0);
    expect(camera.viewportWidth).toBe(1280);
    expect(camera.viewportHeight).toBe(720);
    expectPointClose(camera.worldToScreen(0, 0), { x: 640, y: 360 });
  });

  test('列主序矩阵数值与映射：平移 / 缩放，列索引严格对应', () => {
    const camera = new OrthographicCamera2D({
      position: { x: 10, y: 20 },
      zoom: 2,
      viewportWidth: 100,
      viewportHeight: 50,
    });
    const matrix = camera.getViewProjectionMatrix();
    const expected = [
      0.04, 0, 0, 0,
      0, -0.08, 0, 0,
      0, 0, 0, 0,
      -0.4, 1.6, 0, 1,
    ];
    expect(matrix).toHaveLength(16);
    for (let i = 0; i < expected.length; i += 1) {
      expectClose(matrix[i]!, expected[i]!, 1e-6);
    }
    expectMatrixMatchesWorldToScreen(camera);
    // 视口中心映射到 clip (0,0)、屏幕中心。
    expectPointClose(camera.worldToScreen(10, 20), { x: 50, y: 25 });
    const centerClip = applyMatrix(matrix, 10, 20);
    expectClose(centerClip.x, 0, 1e-6);
    expectClose(centerClip.y, 0, 1e-6);
    expectClose(centerClip.w, 1, 1e-6);
  });

  test('默认矩阵与 worldToScreen / screenToWorld 多点一致', () => {
    const camera = new OrthographicCamera2D({ viewportWidth: 800, viewportHeight: 600 });
    expectMatrixMatchesWorldToScreen(camera);
    const samples: readonly [number, number][] = [
      [0, 0],
      [400, 300],
      [100, 50],
      [-250, 125.5],
      [799, 599],
    ];
    for (const [x, y] of samples) {
      const screen = camera.worldToScreen(x, y);
      const back = camera.screenToWorld(screen.x, screen.y);
      expectClose(back.x, x, 1e-9);
      expectClose(back.y, y, 1e-9);
    }
    expectPointClose(camera.worldToScreen(0, 0), { x: 400, y: 300 });
    expectPointClose(camera.worldToScreen(100, 50), { x: 500, y: 350 });
    expectPointClose(camera.worldToScreen(400, 300), { x: 800, y: 600 });
  });

  test('rotation = 90° 解析案例（y 向下世界坐标）', () => {
    const camera = new OrthographicCamera2D({
      position: { x: 10, y: 20 },
      zoom: 2,
      rotation: Math.PI / 2,
      viewportWidth: 100,
      viewportHeight: 50,
    });
    // 中心点仍在屏幕中心。
    expectPointClose(camera.worldToScreen(10, 20), { x: 50, y: 25 });
    // 世界 +x（右）在相机旋转 90° 后到屏幕上方。
    expectPointClose(camera.worldToScreen(11, 20), { x: 50, y: 23 });
    // 世界 +y（下）到屏幕右方。
    expectPointClose(camera.worldToScreen(10, 21), { x: 52, y: 25 });
    expectMatrixMatchesWorldToScreen(camera);

    const screen = camera.worldToScreen(13, 17);
    const back = camera.screenToWorld(screen.x, screen.y);
    expectClose(back.x, 13, 1e-9);
    expectClose(back.y, 17, 1e-9);
  });

  test('任意旋转 / 缩放 / 平移下屏幕与世界互逆、矩阵与映射一致', () => {
    for (const rotation of [0, Math.PI / 6, Math.PI / 3, Math.PI, -Math.PI / 2, 2.5]) {
      for (const zoom of [0.25, 1, 3.75]) {
        const camera = new OrthographicCamera2D({
          position: { x: -17.5, y: 33.25 },
          zoom,
          rotation,
          viewportWidth: 320,
          viewportHeight: 180,
        });
        expectMatrixMatchesWorldToScreen(camera);
        const samples: readonly [number, number][] = [
          [0, 0],
          [160, 90],
          [-40.5, 120.25],
          [512, -256],
        ];
        for (const [x, y] of samples) {
          const screen = camera.worldToScreen(x, y);
          const back = camera.screenToWorld(screen.x, screen.y);
          expectClose(back.x, x, 1e-7);
          expectClose(back.y, y, 1e-7);
        }
        // 屏幕四角反变换再正变换应回到屏幕角。
        for (const [sx, sy] of [
          [0, 0],
          [320, 0],
          [320, 180],
          [0, 180],
        ] as const) {
          const world = camera.screenToWorld(sx, sy);
          const screen = camera.worldToScreen(world.x, world.y);
          expectClose(screen.x, sx, 1e-7);
          expectClose(screen.y, sy, 1e-7);
        }
      }
    }
  });

  test('getVisibleBounds：无旋转与 90° 旋转解析案例', () => {
    const plain = new OrthographicCamera2D({
      position: { x: 10, y: 20 },
      viewportWidth: 200,
      viewportHeight: 100,
    });
    expect(plain.getVisibleBounds()).toEqual({
      minX: -90,
      maxX: 110,
      minY: -30,
      maxY: 70,
    });

    const rotated = new OrthographicCamera2D({
      viewportWidth: 200,
      viewportHeight: 100,
      rotation: Math.PI / 2,
    });
    const bounds = rotated.getVisibleBounds();
    expectClose(bounds.minX, -50, 1e-4);
    expectClose(bounds.maxX, 50, 1e-4);
    expectClose(bounds.minY, -100, 1e-4);
    expectClose(bounds.maxY, 100, 1e-4);

    // 45° 旋转：四角反变换后的 AABB 应包含世界原点且关于原点对称。
    const diagonal = new OrthographicCamera2D({
      viewportWidth: 200,
      viewportHeight: 100,
      rotation: Math.PI / 4,
    });
    const diagBounds = diagonal.getVisibleBounds();
    expect(diagBounds.minX).toBeLessThan(0);
    expect(diagBounds.maxX).toBeGreaterThan(0);
    expectClose(diagBounds.minX, -diagBounds.maxX, 1e-4);
    expectClose(diagBounds.minY, -diagBounds.maxY, 1e-4);
    expectClose(diagBounds.maxX, (100 * Math.SQRT1_2 + 50 * Math.SQRT1_2), 1e-4);
    expectClose(diagBounds.maxY, (100 * Math.SQRT1_2 + 50 * Math.SQRT1_2), 1e-4);
  });

  test('resize / 可变属性 setter / 修改后矩阵与边界同步', () => {
    const camera = new OrthographicCamera2D({ viewportWidth: 200, viewportHeight: 100 });
    expectPointClose(camera.worldToScreen(0, 0), { x: 100, y: 50 });
    camera.resize(400, 300);
    expect(camera.viewportWidth).toBe(400);
    expect(camera.viewportHeight).toBe(300);
    expectPointClose(camera.worldToScreen(0, 0), { x: 200, y: 150 });
    expectMatrixMatchesWorldToScreen(camera);

    camera.setPosition(25, -10);
    expect(camera.position).toEqual({ x: 25, y: -10 });
    expectPointClose(camera.worldToScreen(25, -10), { x: 200, y: 150 });

    camera.setZoom(0.5);
    expect(camera.zoom).toBe(0.5);
    camera.setRotation(Math.PI / 2);
    expect(camera.rotation).toBe(Math.PI / 2);
    expectMatrixMatchesWorldToScreen(camera);

    camera.position = { x: 3, y: 4 };
    camera.zoom = 4;
    camera.rotation = 0;
    camera.viewportWidth = 80;
    camera.viewportHeight = 40;
    expectPointClose(camera.worldToScreen(3, 4), { x: 40, y: 20 });
    expectMatrixMatchesWorldToScreen(camera);
  });

  test('zoom 极大 / 极小有限值不产生 NaN / Infinity', () => {
    for (const zoom of [1e-9, 1e-3, 1e3, 1e9]) {
      const camera = new OrthographicCamera2D({
        viewportWidth: 640,
        viewportHeight: 360,
        zoom,
        position: { x: 12, y: -34 },
        rotation: 0.7,
      });
      const matrix = camera.getViewProjectionMatrix();
      for (const value of matrix) {
        expect(Number.isFinite(value)).toBe(true);
      }
      const screen = camera.worldToScreen(12, -34);
      expect(Number.isFinite(screen.x)).toBe(true);
      expect(Number.isFinite(screen.y)).toBe(true);
      expectPointClose(screen, { x: 320, y: 180 });
    }
  });

  test('非法参数 INVALID_ARGUMENT（带 hint），且失败不修改当前状态', () => {
    const camera = new OrthographicCamera2D({
      viewportWidth: 200,
      viewportHeight: 100,
      zoom: 2,
      rotation: 0.5,
      position: { x: 1, y: 2 },
    });

    expectEngineError(() => new OrthographicCamera2D({ viewportWidth: 0 }), 'INVALID_ARGUMENT');
    expectEngineError(() => new OrthographicCamera2D({ viewportWidth: -1 }), 'INVALID_ARGUMENT');
    expectEngineError(() => new OrthographicCamera2D({ viewportHeight: NaN }), 'INVALID_ARGUMENT');
    expectEngineError(() => new OrthographicCamera2D({ viewportHeight: Infinity }), 'INVALID_ARGUMENT');
    expectEngineError(() => new OrthographicCamera2D({ zoom: 0 }), 'INVALID_ARGUMENT');
    expectEngineError(() => new OrthographicCamera2D({ zoom: -2 }), 'INVALID_ARGUMENT');
    expectEngineError(() => new OrthographicCamera2D({ zoom: Infinity }), 'INVALID_ARGUMENT');
    expectEngineError(() => new OrthographicCamera2D({ zoom: NaN }), 'INVALID_ARGUMENT');
    expectEngineError(() => new OrthographicCamera2D({ rotation: NaN }), 'INVALID_ARGUMENT');
    expectEngineError(() => new OrthographicCamera2D({ rotation: Infinity }), 'INVALID_ARGUMENT');
    expectEngineError(() => new OrthographicCamera2D({ position: { x: NaN, y: 0 } }), 'INVALID_ARGUMENT');
    expectEngineError(() => new OrthographicCamera2D({ position: { x: 0, y: Infinity } }), 'INVALID_ARGUMENT');
    expectEngineError(
      () => new OrthographicCamera2D({ position: null as unknown as { x: number; y: number } }),
      'INVALID_ARGUMENT',
    );

    expectEngineError(() => camera.resize(0, 100), 'INVALID_ARGUMENT');
    expectEngineError(() => camera.resize(100, -1), 'INVALID_ARGUMENT');
    expectEngineError(() => camera.resize(NaN, 100), 'INVALID_ARGUMENT');
    expect(camera.viewportWidth).toBe(200);
    expect(camera.viewportHeight).toBe(100);

    expectEngineError(() => camera.setZoom(0), 'INVALID_ARGUMENT');
    expectEngineError(() => camera.setZoom(Infinity), 'INVALID_ARGUMENT');
    expect(camera.zoom).toBe(2);

    expectEngineError(() => camera.setRotation(NaN), 'INVALID_ARGUMENT');
    expect(camera.rotation).toBe(0.5);

    expectEngineError(() => camera.setPosition(NaN, 0), 'INVALID_ARGUMENT');
    expectEngineError(() => camera.setPosition(0, Infinity), 'INVALID_ARGUMENT');
    expect(camera.position).toEqual({ x: 1, y: 2 });

    expectEngineError(() => {
      camera.zoom = -1;
    }, 'INVALID_ARGUMENT');
    expectEngineError(() => {
      camera.viewportHeight = 0;
    }, 'INVALID_ARGUMENT');
    expectEngineError(() => {
      camera.rotation = Infinity;
    }, 'INVALID_ARGUMENT');
    expectEngineError(() => {
      camera.position = { x: 0, y: NaN };
    }, 'INVALID_ARGUMENT');
    expect(camera.zoom).toBe(2);
    expect(camera.viewportHeight).toBe(100);

    expectEngineError(() => camera.worldToScreen(NaN, 0), 'INVALID_ARGUMENT');
    expectEngineError(() => camera.worldToScreen(0, Infinity), 'INVALID_ARGUMENT');
    expectEngineError(() => camera.screenToWorld(NaN, 0), 'INVALID_ARGUMENT');
    expectEngineError(() => camera.screenToWorld(0, -Infinity), 'INVALID_ARGUMENT');
  });
});
