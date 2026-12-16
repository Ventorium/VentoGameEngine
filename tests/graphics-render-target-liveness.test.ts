/**
 * ADR-0017 §3 — RenderTarget 存活接口测试。
 *
 * 覆盖：
 * - `RenderTarget.destroyed` 是接口契约：销毁前 false、销毁后 true 且 estimatedBytes=0；
 * - `destroy()` 幂等、销毁后 `resize()` 抛 INVALID_STATE；
 * - `TransientTargetPool` 直接读取 `target.destroyed`（不再用 `estimatedBytes === 0` 猜测）；
 * - 调用方绕过池销毁目标后，池仍能检测并新建。
 */

import { describe, expect, test } from 'bun:test';

import { EngineError } from '../packages/core/src/index';
import {
  NullGraphicsDevice,
  TransientTargetPool,
  type GraphicsDevice,
  type RenderTarget,
  type RenderTargetId,
} from '../packages/graphics/src/index';

function expectEngineError(fn: () => unknown, code: EngineError['code']): EngineError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(EngineError);
    const engineError = error as EngineError;
    expect(engineError.code).toBe(code);
    return engineError;
  }
  throw new Error(`expected EngineError(${code}) to be thrown`);
}

/** 用于证明池读取的是 `destroyed` 位而不是显存估算值的假目标。 */
class FakeTarget implements RenderTarget {
  readonly colorFormat = 'RGBA8' as const;
  readonly depthFormat = null;
  readonly sampleCount = 1 as const;
  readonly mipmaps = false;
  readonly filter = 'linear' as const;
  readonly wrap = 'clamp-to-edge' as const;
  readonly isScreen = false;
  readonly colorTexture = null;

  private _width = 64;
  private _height = 64;
  private _destroyed = false;

  constructor(
    readonly id: RenderTargetId,
    private readonly _estimatedBytes: number,
  ) {}

  get width(): number {
    return this._width;
  }

  get height(): number {
    return this._height;
  }

  get estimatedBytes(): number {
    return this._estimatedBytes;
  }

  get destroyed(): boolean {
    return this._destroyed;
  }

  resize(width: number, height: number): void {
    this._width = width;
    this._height = height;
  }

  destroy(): void {
    this._destroyed = true;
  }
}

function fakeDevice(targets: readonly RenderTarget[]): GraphicsDevice {
  let index = 0;
  return {
    createRenderTarget: () => {
      const target = targets[index];
      index += 1;
      if (target === undefined) {
        throw new Error('FakeDevice: no more targets');
      }
      return target;
    },
    readPixelsAsync: async () => {
      throw new EngineError('CAPABILITY_UNAVAILABLE', 'FakeDevice 不支持 readPixelsAsync', {
        hint: '该测试夹具仅用于 TransientTargetPool，不实现像素回读',
      });
    },
  } as unknown as GraphicsDevice;
}

describe('ADR-0017 — RenderTarget.destroyed 与销毁契约', () => {
  test('destroy 前 destroyed=false；destroy 后为 true、estimatedBytes=0、resize 抛 INVALID_STATE', () => {
    const device = new NullGraphicsDevice();
    const target = device.createRenderTarget({ width: 32, height: 16, colorFormat: 'RGBA8' });

    expect(target.destroyed).toBe(false);
    expect(target.estimatedBytes).toBeGreaterThan(0);

    target.destroy();
    expect(target.destroyed).toBe(true);
    expect(target.estimatedBytes).toBe(0);
    expectEngineError(() => target.resize(8, 8), 'INVALID_STATE');

    // destroy 幂等。
    target.destroy();
    expect(target.destroyed).toBe(true);
    expect(device.getStats().renderTargetsLive).toBe(1);
  });

  test('屏幕目标同样满足 destroyed 契约', () => {
    const device = new NullGraphicsDevice();
    const screen = device.getScreenRenderTarget();
    expect(screen.destroyed).toBe(false);
    screen.destroy();
    expect(screen.destroyed).toBe(true);
    expect(screen.estimatedBytes).toBe(0);
    expectEngineError(() => screen.resize(10, 10), 'INVALID_STATE');
  });
});

describe('ADR-0017 — TransientTargetPool 直接读取 target.destroyed', () => {
  test('estimatedBytes === 0 但 destroyed === false 的目标仍被视为存活并可复用', () => {
    const target = new FakeTarget(9001 as RenderTargetId, 0);
    const pool = new TransientTargetPool(fakeDevice([target]));
    const desc = { width: 64, height: 64, colorFormat: 'RGBA8' as const };

    pool.beginFrame();
    const acquired = pool.acquire(desc);
    expect(acquired).toBe(target);
    pool.release(target);
    expect(pool.getStats()).toMatchObject({
      live: 1,
      bytes: 0,
      created: 1,
      reused: 0,
      destroyed: 0,
    });
    pool.endFrame();

    // 下一帧即使 estimatedBytes 仍为 0，也必须复用而不是新建。
    pool.beginFrame();
    expect(pool.acquire(desc)).toBe(target);
    pool.release(target);
    pool.endFrame();
    expect(pool.getStats()).toMatchObject({ live: 1, created: 1, reused: 1 });
  });

  test('destroyed === true 但 estimatedBytes 非 0 的目标会被池识别为已销毁', () => {
    const dead = new FakeTarget(9002 as RenderTargetId, 1024);
    const replacement = new FakeTarget(9003 as RenderTargetId, 1024);
    const pool = new TransientTargetPool(fakeDevice([dead, replacement]));
    const desc = { width: 64, height: 64, colorFormat: 'RGBA8' as const };

    pool.beginFrame();
    const first = pool.acquire(desc);
    expect(first).toBe(dead);
    pool.release(first);
    pool.endFrame();

    // 绕过池销毁：estimatedBytes 故意保持在 1024，只有 destroyed 变化。
    dead.destroy();
    expect(pool.getStats()).toMatchObject({ live: 0, bytes: 0 });

    pool.beginFrame();
    const next = pool.acquire(desc);
    expect(next).toBe(replacement);
    expect(pool.getStats()).toMatchObject({ live: 1, created: 2, reused: 0 });
    pool.release(next);
    pool.endFrame();
  });

  test('NullGraphicsDevice + 外部 destroy：池检测到后改为新建', () => {
    const device = new NullGraphicsDevice();
    const pool = new TransientTargetPool(device);
    const desc = { width: 32, height: 32, colorFormat: 'RGBA8' as const };

    pool.beginFrame();
    const target = pool.acquire(desc);
    pool.release(target);
    pool.endFrame();
    expect(target.destroyed).toBe(false);

    pool.beginFrame();
    target.destroy();
    expect(target.destroyed).toBe(true);
    expect(pool.getStats()).toMatchObject({ live: 0, bytes: 0, inUse: 0, destroyed: 0 });

    const replacement = pool.acquire(desc);
    expect(replacement).not.toBe(target);
    pool.release(replacement);
    pool.endFrame();
    expect(pool.getStats()).toMatchObject({ created: 2, reused: 0, live: 1 });
  });
});
