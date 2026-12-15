/**
 * WebGL2 前置 — L0 纹理上传 `writeTexture` 契约测试。
 *
 * 覆盖：
 * - 全量上传 / 子区域 / 自定义 bytesPerRow / 缺省范围；
 * - ArrayBuffer、DataView、TypedArray、带 byteOffset 的子视图；
 * - mipLevel（mipmaps false / true、最大级别、非 2 的幂尺寸）；
 * - 各像素格式的每像素字节数（与 formatBytesPerPixel 共享）；
 * - 越界、非法参数、短数据、非法 data、多重采样纹理拒绝；
 * - 本轮不要求 texture usage 含 'copy-dst'（与 writeBuffer 的 host-upload 语义一致）。
 */

import { describe, expect, test } from 'bun:test';

import { EngineError } from '../packages/core/src/index';
import {
  formatBytesPerPixel,
  NullGraphicsDevice,
  type BufferHandle,
  type TextureHandle,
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

function textureRGBA8(device: NullGraphicsDevice, width = 4, height = 4): TextureHandle {
  return device.createTexture({ width, height, format: 'RGBA8' });
}

describe('writeTexture — 全量与数据视图', () => {
  test('接受 ArrayBuffer / DataView / TypedArray / 带 byteOffset 的子视图，允许数据长于所需', () => {
    const device = new NullGraphicsDevice();
    const texture = textureRGBA8(device); // 4×4 RGBA8 = 64 字节

    expect(() => device.writeTexture(texture, new Uint8Array(64))).not.toThrow();
    expect(() => device.writeTexture(texture, new ArrayBuffer(64))).not.toThrow();
    expect(() => device.writeTexture(texture, new DataView(new ArrayBuffer(64)))).not.toThrow();
    expect(() =>
      device.writeTexture(texture, new Uint8Array(new ArrayBuffer(80), 8, 64)),
    ).not.toThrow();
    // 数据长度 >= 所需字节数即可（不要求恰好相等）。
    expect(() => device.writeTexture(texture, new Uint8Array(128))).not.toThrow();
    expect(device.getStats().resourcesLive).toBe(1);
  });

  test('所需字节数按 format 的每像素字节数计算', () => {
    const device = new NullGraphicsDevice();
    expect(formatBytesPerPixel('R8')).toBe(1);
    expect(formatBytesPerPixel('RG8')).toBe(2);
    expect(formatBytesPerPixel('RGBA8')).toBe(4);
    expect(formatBytesPerPixel('RGBA16F')).toBe(8);
    expectEngineError(
      () => formatBytesPerPixel('RGB8' as never),
      'INVALID_ARGUMENT',
    );

    const cases: readonly (readonly [string, number])[] = [
      ['R8', 4], // 2×2 × 1
      ['RG8', 8], // 2×2 × 2
      ['RGBA8', 16], // 2×2 × 4
      ['RGBA16F', 32], // 2×2 × 8
    ];

    for (const [format, needed] of cases) {
      const texture = device.createTexture({
        width: 2,
        height: 2,
        format: format as never,
      });
      expect(() => device.writeTexture(texture, new Uint8Array(needed))).not.toThrow();
      expectEngineError(
        () => device.writeTexture(texture, new Uint8Array(needed - 1)),
        'INVALID_ARGUMENT',
      );
    }
  });
});

describe('writeTexture — 子区域、bytesPerRow 与缺省范围', () => {
  test('缺省 origin=0，缺省 width/height 为 mip 边界的剩余范围', () => {
    const device = new NullGraphicsDevice();
    const texture = textureRGBA8(device, 4, 4);

    // 默认整张 4×4：bytesPerRow 缺省 16，所需 64。
    expect(() => device.writeTexture(texture, new Uint8Array(64))).not.toThrow();
    expectEngineError(
      () => device.writeTexture(texture, new Uint8Array(63)),
      'INVALID_ARGUMENT',
    );

    // originX=2：width 缺省 = 4-2 = 2，height 缺省 4，bytesPerRow 缺省 8。
    // 所需 = 8 * (4-1) + 2*4 = 32。
    expect(() =>
      device.writeTexture(texture, new Uint8Array(32), { originX: 2 }),
    ).not.toThrow();
    expectEngineError(
      () => device.writeTexture(texture, new Uint8Array(31), { originX: 2 }),
      'INVALID_ARGUMENT',
    );
  });

  test('子区域与自定义 bytesPerRow', () => {
    const device = new NullGraphicsDevice();
    const texture = textureRGBA8(device, 4, 4);

    // 2×2 子区域，缺省 bytesPerRow = 2*4 = 8；所需 = 8*(2-1) + 8 = 16。
    expect(() =>
      device.writeTexture(texture, new Uint8Array(16), {
        originX: 1,
        originY: 1,
        width: 2,
        height: 2,
      }),
    ).not.toThrow();
    expectEngineError(
      () =>
        device.writeTexture(texture, new Uint8Array(15), {
          originX: 1,
          originY: 1,
          width: 2,
          height: 2,
        }),
      'INVALID_ARGUMENT',
    );

    // 自定义 bytesPerRow = 12（>= 2*4）；所需 = 12*(2-1) + 8 = 20。
    expect(() =>
      device.writeTexture(texture, new Uint8Array(20), {
        width: 2,
        height: 2,
        bytesPerRow: 12,
      }),
    ).not.toThrow();
    expectEngineError(
      () =>
        device.writeTexture(texture, new Uint8Array(19), {
          width: 2,
          height: 2,
          bytesPerRow: 12,
        }),
      'INVALID_ARGUMENT',
    );

    // bytesPerRow 必须 >= width * bytesPerPixel。
    expectEngineError(
      () =>
        device.writeTexture(texture, new Uint8Array(64), {
          width: 2,
          height: 2,
          bytesPerRow: 7,
        }),
      'INVALID_ARGUMENT',
    );
  });

  test('origin / size 越界与非法数值报 INVALID_ARGUMENT', () => {
    const device = new NullGraphicsDevice();
    const texture = textureRGBA8(device, 4, 4);
    const data = new Uint8Array(64);

    const invalidOptions: readonly unknown[] = [
      { originX: -1 },
      { originY: -1 },
      { originX: 1.5 },
      { originY: 1.5 },
      { width: 0 },
      { height: 0 },
      { width: -1 },
      { height: -1 },
      { width: 1.5 },
      { height: 1.5 },
      { originX: 4 }, // 缺省 width = 0
      { originY: 4 },
      { originX: 3, width: 2 }, // 3 + 2 > 4
      { originY: 3, height: 2 },
      { width: 5 },
      { height: 5 },
      { bytesPerRow: -1 },
      { bytesPerRow: 1.5 },
      { bytesPerRow: 15 }, // < 4*4
      { originX: '0' },
      { width: '1' },
    ];

    for (const options of invalidOptions) {
      expectEngineError(
        () => device.writeTexture(texture, data, options as never),
        'INVALID_ARGUMENT',
      );
    }
    expectEngineError(
      () => device.writeTexture(texture, data, null as never),
      'INVALID_ARGUMENT',
    );
  });
});

describe('writeTexture — mipLevel', () => {
  test('mipmaps: false 只允许 mipLevel 0', () => {
    const device = new NullGraphicsDevice();
    const texture = textureRGBA8(device, 4, 4);

    expect(() => device.writeTexture(texture, new Uint8Array(64))).not.toThrow();
    expectEngineError(
      () => device.writeTexture(texture, new Uint8Array(16), { mipLevel: 1 }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => device.writeTexture(texture, new Uint8Array(64), { mipLevel: -1 }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => device.writeTexture(texture, new Uint8Array(64), { mipLevel: 1.5 }),
      'INVALID_ARGUMENT',
    );
  });

  test('mipmaps: true 允许 0..floor(log2(max(width,height)))，尺寸按 mip 计算', () => {
    const device = new NullGraphicsDevice();
    const texture = device.createTexture({
      width: 8,
      height: 8,
      format: 'RGBA8',
      mipmaps: true,
    });

    // mip 0: 8×8 = 256 字节
    expect(() => device.writeTexture(texture, new Uint8Array(256), { mipLevel: 0 })).not.toThrow();
    // mip 1: 4×4 = 64 字节
    expect(() => device.writeTexture(texture, new Uint8Array(64), { mipLevel: 1 })).not.toThrow();
    // mip 3: 1×1 = 4 字节
    expect(() => device.writeTexture(texture, new Uint8Array(4), { mipLevel: 3 })).not.toThrow();
    // mip 4 超过最大级别 floor(log2(8)) = 3。
    expectEngineError(
      () => device.writeTexture(texture, new Uint8Array(4), { mipLevel: 4 }),
      'INVALID_ARGUMENT',
    );
    // mip 1 至少需要 64 字节。
    expectEngineError(
      () => device.writeTexture(texture, new Uint8Array(63), { mipLevel: 1 }),
      'INVALID_ARGUMENT',
    );

    // 子区域按 mip 尺寸校验：mip 1 是 4×4，originX=3 + width=2 越界。
    expectEngineError(
      () =>
        device.writeTexture(texture, new Uint8Array(64), {
          mipLevel: 1,
          originX: 3,
          width: 2,
          height: 1,
        }),
      'INVALID_ARGUMENT',
    );
    expect(() =>
      device.writeTexture(texture, new Uint8Array(16), {
        mipLevel: 1,
        originX: 2,
        originY: 2,
        width: 2,
        height: 2,
      }),
    ).not.toThrow();
  });

  test('非 2 的幂尺寸：mip 尺寸按 max(1, size >> mipLevel) 计算', () => {
    const device = new NullGraphicsDevice();
    const texture = device.createTexture({
      width: 4,
      height: 2,
      format: 'RGBA8',
      mipmaps: true,
    });

    // 最大 mip = floor(log2(4)) = 2；mip 2 为 1×1，需要 4 字节。
    expect(() => device.writeTexture(texture, new Uint8Array(4), { mipLevel: 2 })).not.toThrow();
    expectEngineError(
      () => device.writeTexture(texture, new Uint8Array(3), { mipLevel: 2 }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => device.writeTexture(texture, new Uint8Array(4), { mipLevel: 3 }),
      'INVALID_ARGUMENT',
    );
  });
});

describe('writeTexture — 拒绝条件与句柄校验', () => {
  test('非法 data 类型与数据不足报 INVALID_ARGUMENT', () => {
    const device = new NullGraphicsDevice();
    const texture = textureRGBA8(device, 2, 2);

    const badData: readonly unknown[] = [
      'abc',
      null,
      undefined,
      42,
      { byteLength: 16 },
      {},
    ];
    for (const data of badData) {
      expectEngineError(
        () => device.writeTexture(texture, data as never),
        'INVALID_ARGUMENT',
      );
    }
    expectEngineError(
      () => device.writeTexture(texture, new Uint8Array(15)),
      'INVALID_ARGUMENT',
    );
  });

  test('多重采样纹理拒绝直接上传，sampleCount: 1 纹理可上传', () => {
    const device = new NullGraphicsDevice({ capabilities: { msaa: 4 } });
    const msaaTexture = device.createTexture({
      width: 4,
      height: 4,
      format: 'RGBA8',
      sampleCount: 4,
    });
    expectEngineError(
      () => device.writeTexture(msaaTexture, new Uint8Array(64)),
      'INVALID_ARGUMENT',
    );

    const singleSample = device.createTexture({
      width: 4,
      height: 4,
      format: 'RGBA8',
      sampleCount: 1,
    });
    expect(() => device.writeTexture(singleSample, new Uint8Array(64))).not.toThrow();
  });

  test('本轮不要求 texture usage 含 copy-dst，沿用 host-upload 语义', () => {
    const device = new NullGraphicsDevice();
    const renderTargetTexture = device.createTexture({
      width: 2,
      height: 2,
      format: 'RGBA8',
      usage: ['render-target'],
    });
    expect(() =>
      device.writeTexture(renderTargetTexture, new Uint8Array(16)),
    ).not.toThrow();

    const sampledTexture = device.createTexture({
      width: 2,
      height: 2,
      format: 'RGBA8',
      usage: ['sampled'],
    });
    expect(() => device.writeTexture(sampledTexture, new Uint8Array(16))).not.toThrow();
  });

  test('句柄不存在 / 类型错误 / 已销毁报对应错误码', () => {
    const device = new NullGraphicsDevice();
    const texture = textureRGBA8(device, 2, 2);
    const buffer: BufferHandle = device.createBuffer({ size: 16, usage: ['vertex'] });

    expectEngineError(
      () => device.writeTexture(999999 as TextureHandle, new Uint8Array(16)),
      'NOT_FOUND',
    );
    expectEngineError(
      () => device.writeTexture(buffer as unknown as TextureHandle, new Uint8Array(16)),
      'INVALID_ARGUMENT',
    );

    device.destroy(texture);
    expectEngineError(
      () => device.writeTexture(texture, new Uint8Array(16)),
      'NOT_FOUND',
    );
  });
});
