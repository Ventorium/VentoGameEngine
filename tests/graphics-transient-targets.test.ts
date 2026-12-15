/**
 * P1 切片：Transient RenderTarget 池测试。
 *
 * 覆盖：跨帧匹配复用、同帧禁止别名复用、描述符匹配键、
 * 生命周期状态机与真实错误码、空闲目标显式销毁、统计字段。
 */

import { describe, expect, test } from 'bun:test';

import { EngineError } from '../packages/core/src/index';
import {
  estimateRenderTargetBytes,
  NullGraphicsDevice,
  TransientTargetPool,
  type GraphicsCapabilities,
  type RenderTarget,
  type RenderTargetDescriptor,
} from '../packages/graphics/src/index';

const L1_CAPS: Partial<GraphicsCapabilities> = {
  floatRenderTarget: true,
  depthTextureSampling: true,
  msaa: 4,
  mrt: 4,
};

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

function targetDesc(overrides: Partial<RenderTargetDescriptor> = {}): RenderTargetDescriptor {
  return { width: 64, height: 64, colorFormat: 'RGBA8', ...overrides };
}

describe('TransientTargetPool — 匹配与复用', () => {
  test('第一帧新建，跨帧 release 后相同描述符复用同一对象', () => {
    const device = new NullGraphicsDevice();
    const pool = new TransientTargetPool(device);
    const desc = targetDesc();
    const bytes = estimateRenderTargetBytes(desc);

    pool.beginFrame();
    const first = pool.acquire(desc);
    expect(first.isScreen).toBe(false);
    expect(pool.getStats()).toEqual({
      frameOpen: true,
      live: 1,
      bytes,
      inUse: 1,
      created: 1,
      reused: 0,
      released: 0,
      destroyed: 0,
      disposed: false,
    });
    pool.release(first);
    expect(pool.getStats()).toMatchObject({ live: 1, inUse: 0, released: 1, created: 1 });
    pool.endFrame();

    pool.beginFrame();
    const second = pool.acquire(desc);
    expect(second).toBe(first);
    expect(pool.getStats()).toMatchObject({
      frameOpen: true,
      live: 1,
      inUse: 1,
      created: 1,
      reused: 1,
      released: 1,
    });
    pool.release(second);
    pool.endFrame();
    expect(pool.getStats()).toMatchObject({
      frameOpen: false,
      live: 1,
      inUse: 0,
      bytes,
      created: 1,
      reused: 1,
      released: 2,
      destroyed: 0,
    });
  });

  test('同一帧内 release 后立即 acquire 相同描述符，不复用刚释放的目标', () => {
    const device = new NullGraphicsDevice();
    const pool = new TransientTargetPool(device);
    const desc = targetDesc();

    pool.beginFrame();
    const first = pool.acquire(desc);
    pool.release(first);
    const second = pool.acquire(desc);

    expect(second).not.toBe(first);
    expect(pool.getStats()).toMatchObject({
      live: 2,
      inUse: 1,
      created: 2,
      reused: 0,
      released: 1,
    });
    pool.release(second);
    pool.endFrame();
  });

  test('不同颜色格式不匹配复用（RGBA8 vs RGBA16F）', () => {
    const device = new NullGraphicsDevice({ capabilities: L1_CAPS });
    const pool = new TransientTargetPool(device);

    pool.beginFrame();
    const base = pool.acquire({ width: 32, height: 32, colorFormat: 'RGBA8' });
    pool.release(base);
    pool.endFrame();

    pool.beginFrame();
    const hdr = pool.acquire({ width: 32, height: 32, colorFormat: 'RGBA16F' });
    expect(hdr).not.toBe(base);
    expect(pool.getStats()).toMatchObject({ created: 2, reused: 0, live: 2 });
    pool.release(hdr);
    pool.endFrame();
  });

  test('不同 sampleCount 不匹配复用（1x vs 4x）', () => {
    const device = new NullGraphicsDevice({ capabilities: L1_CAPS });
    const pool = new TransientTargetPool(device);

    pool.beginFrame();
    const single = pool.acquire({ width: 32, height: 32, colorFormat: 'RGBA8', sampleCount: 1 });
    pool.release(single);
    pool.endFrame();

    pool.beginFrame();
    const msaa = pool.acquire({ width: 32, height: 32, colorFormat: 'RGBA8', sampleCount: 4 });
    expect(msaa).not.toBe(single);
    expect(pool.getStats()).toMatchObject({ created: 2, reused: 0 });
    pool.release(msaa);
    pool.endFrame();
  });

  test('depthFormat / mipmaps / filter / wrap 也参与匹配', () => {
    const device = new NullGraphicsDevice({ capabilities: L1_CAPS });
    const pool = new TransientTargetPool(device);
    const base = targetDesc({ width: 16, height: 16 });
    const variants: readonly RenderTargetDescriptor[] = [
      { ...base, depthFormat: 'Depth24' },
      { ...base, mipmaps: true },
      { ...base, filter: 'nearest' },
      { ...base, wrap: 'repeat' },
    ];

    pool.beginFrame();
    let previous: RenderTarget = pool.acquire(base);
    pool.release(previous);
    pool.endFrame();

    for (const variant of variants) {
      pool.beginFrame();
      const next = pool.acquire(variant);
      expect(next).not.toBe(previous);
      pool.release(next);
      pool.endFrame();
      previous = next;
    }
    expect(pool.getStats()).toMatchObject({ created: 5, reused: 0 });
  });

  test('label 不参与匹配，缺省值与显式默认值等价', () => {
    const device = new NullGraphicsDevice();
    const pool = new TransientTargetPool(device);

    pool.beginFrame();
    const first = pool.acquire({ width: 32, height: 16, colorFormat: 'RGBA8', label: 'a' });
    pool.release(first);
    pool.endFrame();

    pool.beginFrame();
    const second = pool.acquire({
      width: 32,
      height: 16,
      colorFormat: 'RGBA8',
      label: 'b',
      depthFormat: null,
      sampleCount: 1,
      mipmaps: false,
      filter: 'linear',
      wrap: 'clamp-to-edge',
    });
    expect(second).toBe(first);
    expect(pool.getStats()).toMatchObject({ created: 1, reused: 1 });
    pool.release(second);
    pool.endFrame();
  });
});

describe('TransientTargetPool — 销毁与统计', () => {
  test('本帧未 acquire 的旧空闲目标在 endFrame 被显式销毁', () => {
    const device = new NullGraphicsDevice();
    const pool = new TransientTargetPool(device);
    const desc = targetDesc({ width: 100, height: 100, depthFormat: 'Depth24' });
    const bytes = estimateRenderTargetBytes(desc);

    pool.beginFrame();
    const target = pool.acquire(desc);
    pool.release(target);
    pool.endFrame();
    expect(pool.getStats()).toMatchObject({ live: 1, bytes, destroyed: 0 });
    expect(device.getStats().renderTargetsLive).toBe(2);

    pool.beginFrame();
    pool.endFrame();
    expect(pool.getStats()).toMatchObject({
      frameOpen: false,
      live: 0,
      bytes: 0,
      inUse: 0,
      created: 1,
      reused: 0,
      released: 1,
      destroyed: 1,
      disposed: false,
    });
    expect(target.estimatedBytes).toBe(0);
    expect(device.getStats().renderTargetsLive).toBe(1);
  });

  test('统计字段在关键节点如实反映', () => {
    const device = new NullGraphicsDevice();
    const pool = new TransientTargetPool(device);
    const desc = targetDesc({ width: 100, height: 50, colorFormat: 'RGBA8' });
    const bytes = estimateRenderTargetBytes(desc);

    expect(pool.getStats()).toEqual({
      frameOpen: false,
      live: 0,
      bytes: 0,
      inUse: 0,
      created: 0,
      reused: 0,
      released: 0,
      destroyed: 0,
      disposed: false,
    });

    pool.beginFrame();
    expect(pool.getStats()).toEqual({
      frameOpen: true,
      live: 0,
      bytes: 0,
      inUse: 0,
      created: 0,
      reused: 0,
      released: 0,
      destroyed: 0,
      disposed: false,
    });

    const target = pool.acquire(desc);
    expect(pool.getStats()).toEqual({
      frameOpen: true,
      live: 1,
      bytes,
      inUse: 1,
      created: 1,
      reused: 0,
      released: 0,
      destroyed: 0,
      disposed: false,
    });

    pool.release(target);
    expect(pool.getStats()).toEqual({
      frameOpen: true,
      live: 1,
      bytes,
      inUse: 0,
      created: 1,
      reused: 0,
      released: 1,
      destroyed: 0,
      disposed: false,
    });

    pool.endFrame();
    expect(pool.getStats()).toEqual({
      frameOpen: false,
      live: 1,
      bytes,
      inUse: 0,
      created: 1,
      reused: 0,
      released: 1,
      destroyed: 0,
      disposed: false,
    });

    pool.beginFrame();
    const reused = pool.acquire(desc);
    expect(reused).toBe(target);
    expect(pool.getStats()).toEqual({
      frameOpen: true,
      live: 1,
      bytes,
      inUse: 1,
      created: 1,
      reused: 1,
      released: 1,
      destroyed: 0,
      disposed: false,
    });
    pool.release(reused);
    pool.endFrame();
    pool.dispose();
    expect(pool.getStats()).toEqual({
      frameOpen: false,
      live: 0,
      bytes: 0,
      inUse: 0,
      created: 1,
      reused: 1,
      released: 2,
      destroyed: 1,
      disposed: true,
    });
  });

  test('调用方绕过池销毁空闲目标后，池检测到并改为新建', () => {
    const device = new NullGraphicsDevice();
    const pool = new TransientTargetPool(device);
    const desc = targetDesc({ width: 32, height: 32 });

    pool.beginFrame();
    const target = pool.acquire(desc);
    pool.release(target);
    pool.endFrame();

    pool.beginFrame();
    target.destroy(); // 绕过池直接销毁
    expect(pool.getStats()).toMatchObject({ live: 0, bytes: 0, inUse: 0, destroyed: 0 });

    const replacement = pool.acquire(desc);
    expect(replacement).not.toBe(target);
    expect(replacement.estimatedBytes).toBeGreaterThan(0);
    expect(pool.getStats()).toMatchObject({
      live: 1,
      inUse: 1,
      created: 2,
      reused: 0,
      destroyed: 0,
    });
    pool.release(replacement);
    pool.endFrame();
  });
});

describe('TransientTargetPool — 生命周期状态机与错误码', () => {
  test('帧外 acquire / release / endFrame 均抛 INVALID_STATE', () => {
    const device = new NullGraphicsDevice();
    const pool = new TransientTargetPool(device);
    const desc = targetDesc();

    expectEngineError(() => pool.acquire(desc), 'INVALID_STATE');
    const external = device.createRenderTarget(desc);
    expectEngineError(() => pool.release(external), 'INVALID_STATE');
    expectEngineError(() => pool.endFrame(), 'INVALID_STATE');
    expect(pool.getStats()).toEqual({
      frameOpen: false,
      live: 0,
      bytes: 0,
      inUse: 0,
      created: 0,
      reused: 0,
      released: 0,
      destroyed: 0,
      disposed: false,
    });
  });

  test('重复 beginFrame 抛 INVALID_STATE', () => {
    const device = new NullGraphicsDevice();
    const pool = new TransientTargetPool(device);

    pool.beginFrame();
    expectEngineError(() => pool.beginFrame(), 'INVALID_STATE');
    pool.endFrame();
    expect(pool.getStats().frameOpen).toBe(false);
  });

  test('endFrame 时仍有 inUse 目标：抛 INVALID_STATE，帧保持开启，可 release 后重试', () => {
    const device = new NullGraphicsDevice();
    const pool = new TransientTargetPool(device);
    const desc = targetDesc();

    pool.beginFrame();
    const target = pool.acquire(desc);
    expectEngineError(() => pool.endFrame(), 'INVALID_STATE');
    expect(pool.getStats()).toMatchObject({ frameOpen: true, inUse: 1, live: 1 });
    expectEngineError(() => pool.beginFrame(), 'INVALID_STATE');

    pool.release(target);
    pool.endFrame();
    expect(pool.getStats()).toMatchObject({ frameOpen: false, inUse: 0, live: 1 });
  });

  test('重复 release 与 release 空闲目标均抛 INVALID_STATE', () => {
    const device = new NullGraphicsDevice();
    const pool = new TransientTargetPool(device);
    const desc = targetDesc();

    pool.beginFrame();
    const target = pool.acquire(desc);
    pool.release(target);
    expectEngineError(() => pool.release(target), 'INVALID_STATE');
    pool.endFrame();

    pool.beginFrame();
    // 上一帧释放的空闲目标当前不在使用中。
    expectEngineError(() => pool.release(target), 'INVALID_STATE');
    pool.endFrame();
  });

  test('release 外部 target 抛 INVALID_ARGUMENT', () => {
    const device = new NullGraphicsDevice();
    const pool = new TransientTargetPool(device);
    const desc = targetDesc();

    pool.beginFrame();
    const external = device.createRenderTarget(desc);
    expectEngineError(() => pool.release(external), 'INVALID_ARGUMENT');

    const pooled = pool.acquire(desc);
    expect(pooled).not.toBe(external);
    pool.release(pooled);
    pool.endFrame();
  });

  test('acquire 传入 isScreen: true 的描述符抛 INVALID_ARGUMENT', () => {
    const device = new NullGraphicsDevice();
    const pool = new TransientTargetPool(device);

    pool.beginFrame();
    expectEngineError(() => pool.acquire({ ...targetDesc(), isScreen: true }), 'INVALID_ARGUMENT');
    expect(pool.getStats()).toMatchObject({ live: 0, created: 0, inUse: 0 });
    pool.endFrame();
  });

  test('有进行中帧或 inUse 目标时 dispose 抛 INVALID_STATE；帧结束后可 dispose 并销毁目标', () => {
    const device = new NullGraphicsDevice();
    const pool = new TransientTargetPool(device);
    const desc = targetDesc();

    pool.beginFrame();
    const target = pool.acquire(desc);
    expectEngineError(() => pool.dispose(), 'INVALID_STATE');
    expect(pool.getStats()).toMatchObject({ frameOpen: true, disposed: false, inUse: 1 });

    pool.release(target);
    expectEngineError(() => pool.dispose(), 'INVALID_STATE'); // 帧仍开启
    pool.endFrame();

    pool.dispose();
    expect(pool.getStats()).toMatchObject({
      disposed: true,
      frameOpen: false,
      live: 0,
      bytes: 0,
      created: 1,
      destroyed: 1,
    });
    expect(target.estimatedBytes).toBe(0);
    expect(device.getStats().renderTargetsLive).toBe(1);
  });

  test('dispose 后 beginFrame / acquire / release / endFrame / dispose 均抛 INVALID_STATE', () => {
    const device = new NullGraphicsDevice();
    const pool = new TransientTargetPool(device);
    const desc = targetDesc();

    pool.beginFrame();
    const target = pool.acquire(desc);
    pool.release(target);
    pool.endFrame();
    pool.dispose();

    expectEngineError(() => pool.beginFrame(), 'INVALID_STATE');
    expectEngineError(() => pool.acquire(desc), 'INVALID_STATE');
    expectEngineError(() => pool.release(target), 'INVALID_STATE');
    expectEngineError(() => pool.endFrame(), 'INVALID_STATE');
    expectEngineError(() => pool.dispose(), 'INVALID_STATE');
    expect(pool.getStats()).toEqual({
      frameOpen: false,
      live: 0,
      bytes: 0,
      inUse: 0,
      created: 1,
      reused: 0,
      released: 1,
      destroyed: 1,
      disposed: true,
    });
  });
});
