/**
 * G2d — WebGL2 `readPixels` 像素回读契约测试（fake GL 单测）。
 *
 * 覆盖 ADR-0020 §1：
 * - 屏幕 / 离屏 RGBA8 目标、缺省与显式区域、左上原点 → GL 左下坐标换算；
 * - GL 行序（自下而上）→ 结果行序（自上而下）翻转；
 * - 非法区域（负数 / 小数 / 0 / 越界）、foreign / destroyed / 未知目标；
 * - R8 / RG8 / RGBA16F → CAPABILITY_UNAVAILABLE（details.format）；
 * - 帧打开期间 INVALID_STATE、submit 后 present 前允许；
 * - context loss 终态 INVALID_STATE 且不调用 GL readPixels，GRAPHICS_CONTEXT_LOST 只发一次；
 * - Null 后端一律 CAPABILITY_UNAVAILABLE。
 */

import { describe, expect, test } from 'bun:test';

import { EngineError } from '../packages/core/src/index';
import {
  EXT_COLOR_BUFFER_FLOAT,
  FRAMEBUFFER,
  NullGraphicsDevice,
  RGBA,
  UNSIGNED_BYTE,
  WEBGL2_L0_IMPLEMENTED_CAPABILITIES,
  WebGL2GraphicsDevice,
  type RenderTarget,
  type RenderTargetId,
} from '../packages/graphics/src/index';
import {
  FakeWebGL2Context,
  type FakeGLCall,
  type FakeReadPixelsHandler,
} from './fixtures/webgl2-fake-context';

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

function callsOf(gl: FakeWebGL2Context, method: string): readonly FakeGLCall[] {
  return gl.calls.filter((call) => call.method === method);
}

function readPixelsCall(gl: FakeWebGL2Context): FakeGLCall {
  const calls = callsOf(gl, 'readPixels');
  expect(calls).toHaveLength(1);
  const call = calls[0];
  if (call === undefined) throw new Error('missing readPixels call');
  return call;
}

/**
 * 在 `readPixels` 的 `pixels` 视图里按 GL 行序（第 0 行 = 最底行）填充每个像素：
 * `[glRow * 16 + col, glRow, col, 128 + glRow]`。
 */
function fillByGlRow(width: number, height: number): FakeReadPixelsHandler {
  return (_glX, _glY, callWidth, callHeight, _format, _type, pixels) => {
    expect(callWidth).toBe(width);
    expect(callHeight).toBe(height);
    const bytes = new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength);
    expect(bytes.length).toBe(width * height * 4);
    for (let row = 0; row < callHeight; row += 1) {
      for (let col = 0; col < callWidth; col += 1) {
        const offset = (row * callWidth + col) * 4;
        bytes[offset] = row * 16 + col;
        bytes[offset + 1] = row;
        bytes[offset + 2] = col;
        bytes[offset + 3] = 128 + row;
      }
    }
  };
}

describe('WebGL2 readPixels — 屏幕与离屏 RGBA8 目标', () => {
  test('屏幕目标（默认帧缓冲）：缺省区域整屏，绑定 null framebuffer，调用 RGBA/UNSIGNED_BYTE', () => {
    const gl = new FakeWebGL2Context({ drawingBufferWidth: 4, drawingBufferHeight: 3 });
    const device = new WebGL2GraphicsDevice(gl);
    const screen = device.getScreenRenderTarget();

    gl.clearCalls();
    const result = device.readPixels(screen.id);

    expect(result.width).toBe(4);
    expect(result.height).toBe(3);
    expect(result.data).toBeInstanceOf(Uint8Array);
    expect(result.data.length).toBe(4 * 3 * 4);
    expect(result.data.every((byte) => byte === 0)).toBe(true);

    const bindCalls = callsOf(gl, 'bindFramebuffer');
    expect(bindCalls[bindCalls.length - 1]?.args).toEqual([FRAMEBUFFER, null]);

    const call = readPixelsCall(gl);
    expect(call.args.slice(0, 6)).toEqual([0, 0, 4, 3, RGBA, UNSIGNED_BYTE]);
    expect(call.args[6]).toBeInstanceOf(Uint8Array);
    expect((call.args[6] as Uint8Array).length).toBe(48);
    expect(callsOf(gl, 'getError')).toHaveLength(0);
  });

  test('离屏 RGBA8 目标：绑定目标 FBO 与 GL 参数', () => {
    const gl = new FakeWebGL2Context({ drawingBufferWidth: 8, drawingBufferHeight: 8 });
    const device = new WebGL2GraphicsDevice(gl);
    const target = device.createRenderTarget({ width: 4, height: 3, colorFormat: 'RGBA8' });
    const createdFramebuffers = gl.createdHandles.filter((record) => record.kind === 'framebuffer');
    const framebuffer = createdFramebuffers[createdFramebuffers.length - 1];
    expect(framebuffer).toBeDefined();

    gl.clearCalls();
    const result = device.readPixels(target.id);

    expect(result.width).toBe(4);
    expect(result.height).toBe(3);
    expect(result.data.length).toBe(48);
    const bindCalls = callsOf(gl, 'bindFramebuffer');
    expect(bindCalls).toHaveLength(1);
    expect(bindCalls[0]?.args).toEqual([FRAMEBUFFER, framebuffer?.handle]);
    const call = readPixelsCall(gl);
    expect(call.args.slice(0, 6)).toEqual([0, 0, 4, 3, RGBA, UNSIGNED_BYTE]);
    expect(callsOf(gl, 'getError')).toHaveLength(0);
  });

  test('屏幕目标尺寸实时跟随 drawingBuffer（readPixels 不缓存旧尺寸）', () => {
    const gl = new FakeWebGL2Context({ drawingBufferWidth: 4, drawingBufferHeight: 3 });
    const device = new WebGL2GraphicsDevice(gl);
    const screen = device.getScreenRenderTarget();
    gl.setDrawingBufferSize(2, 2);
    gl.clearCalls();

    const result = device.readPixels(screen.id);
    expect(result.width).toBe(2);
    expect(result.height).toBe(2);
    expect(readPixelsCall(gl).args.slice(0, 6)).toEqual([0, 0, 2, 2, RGBA, UNSIGNED_BYTE]);
  });

  test('非零区域：x/y 左上原点换算为 GL 的 targetHeight - y - height，行序翻转为自上而下', () => {
    const gl = new FakeWebGL2Context({ drawingBufferWidth: 8, drawingBufferHeight: 8 });
    const device = new WebGL2GraphicsDevice(gl);
    const target = device.createRenderTarget({ width: 5, height: 4, colorFormat: 'RGBA8' });
    gl.setReadPixelsHandler(fillByGlRow(3, 2));
    gl.clearCalls();

    const result = device.readPixels(target.id, { x: 1, y: 1, width: 3, height: 2 });
    expect(result.width).toBe(3);
    expect(result.height).toBe(2);
    expect(result.data.length).toBe(3 * 2 * 4);

    const call = readPixelsCall(gl);
    // targetHeight(4) - y(1) - height(2) = 1
    expect(call.args.slice(0, 6)).toEqual([1, 1, 3, 2, RGBA, UNSIGNED_BYTE]);

    // GL 返回两行：GL row 0（区域最底行）、GL row 1（区域最上行）。
    // 结果第一行 = GL row 1：col 0..2 => [16,1,0,129] [17,1,1,129] [18,1,2,129]
    // 结果第二行 = GL row 0：col 0..2 => [0,0,0,128] [1,0,1,128] [2,0,2,128]
    expect(Array.from(result.data)).toEqual([
      16, 1, 0, 129, 17, 1, 1, 129, 18, 1, 2, 129,
      0, 0, 0, 128, 1, 0, 1, 128, 2, 0, 2, 128,
    ]);
  });

  test('多行完整翻转：2×3 目标 GL 底→顶行对应结果顶→底行', () => {
    const gl = new FakeWebGL2Context({ drawingBufferWidth: 2, drawingBufferHeight: 3 });
    const device = new WebGL2GraphicsDevice(gl);
    const screen = device.getScreenRenderTarget();
    gl.setReadPixelsHandler(fillByGlRow(2, 3));
    gl.clearCalls();

    const result = device.readPixels(screen.id);
    expect(result.width).toBe(2);
    expect(result.height).toBe(3);
    const rows = (row: number): number[] =>
      Array.from(result.data.slice(row * 8, (row + 1) * 8));
    // 结果第 0 行 = GL 最后一行（glRow 2）
    expect(rows(0)).toEqual([32, 2, 0, 130, 33, 2, 1, 130]);
    // 结果第 1 行 = GL 中间行（glRow 1）
    expect(rows(1)).toEqual([16, 1, 0, 129, 17, 1, 1, 129]);
    // 结果第 2 行 = GL 第 0 行（glRow 0）
    expect(rows(2)).toEqual([0, 0, 0, 128, 1, 0, 1, 128]);
  });

  test('缺省 x/y = 0，缺省 width/height = 目标剩余范围', () => {
    const gl = new FakeWebGL2Context({ drawingBufferWidth: 8, drawingBufferHeight: 8 });
    const device = new WebGL2GraphicsDevice(gl);
    const target = device.createRenderTarget({ width: 5, height: 4, colorFormat: 'RGBA8' });

    const cases: readonly {
      readonly options?: { x?: number; y?: number; width?: number; height?: number };
      readonly expected: number[];
      readonly result: readonly [number, number];
    }[] = [
      { options: undefined, expected: [0, 0, 5, 4], result: [5, 4] },
      { options: { x: 2, y: 1 }, expected: [2, 0, 3, 3], result: [3, 3] },
      { options: { x: 1 }, expected: [1, 0, 4, 4], result: [4, 4] },
      { options: { width: 2, height: 1 }, expected: [0, 3, 2, 1], result: [2, 1] },
      { options: { y: 2 }, expected: [0, 0, 5, 2], result: [5, 2] },
      { options: { x: 4, y: 3, width: 1, height: 1 }, expected: [4, 0, 1, 1], result: [1, 1] },
    ];

    for (const entry of cases) {
      gl.clearCalls();
      const result =
        entry.options === undefined
          ? device.readPixels(target.id)
          : device.readPixels(target.id, entry.options);
      expect(result.width).toBe(entry.result[0]);
      expect(result.height).toBe(entry.result[1]);
      expect(result.data.length).toBe(entry.result[0] * entry.result[1] * 4);
      expect(readPixelsCall(gl).args.slice(0, 4)).toEqual(entry.expected);
    }
  });
});

describe('WebGL2 readPixels — 区域校验 INVALID_ARGUMENT', () => {
  const INVALID_CASES: readonly {
    readonly label: string;
    readonly options: Record<string, unknown>;
  }[] = [
    { label: 'x 为负', options: { x: -1 } },
    { label: 'y 为负', options: { y: -1 } },
    { label: 'x 为小数', options: { x: 0.5 } },
    { label: 'y 为小数', options: { y: 1.2 } },
    { label: 'width 为 0', options: { width: 0 } },
    { label: 'height 为 0', options: { height: 0 } },
    { label: 'width 为负', options: { width: -2 } },
    { label: 'height 为负', options: { height: -1 } },
    { label: 'width 为小数', options: { width: 1.5 } },
    { label: 'height 为小数', options: { height: 2.5 } },
    { label: 'x + width 越界', options: { x: 3, width: 2 } },
    { label: 'y + height 越界', options: { y: 2, height: 2 } },
    { label: 'x == target.width 且 width 缺省为 0', options: { x: 4 } },
    { label: 'x > target.width 且 width 缺省为负', options: { x: 5 } },
    { label: 'y == target.height 且 height 缺省为 0', options: { y: 3 } },
    { label: 'width 为 NaN', options: { width: Number.NaN } },
    { label: 'height 为 Infinity', options: { height: Number.POSITIVE_INFINITY } },
    { label: 'x 超过安全整数', options: { x: Number.MAX_SAFE_INTEGER + 1 } },
  ];

  test('负数 / 小数 / 0 / 越界 / 非安全整数均为 INVALID_ARGUMENT，且不调用 GL readPixels', () => {
    const gl = new FakeWebGL2Context({ drawingBufferWidth: 8, drawingBufferHeight: 8 });
    const device = new WebGL2GraphicsDevice(gl);
    const target = device.createRenderTarget({ width: 4, height: 3, colorFormat: 'RGBA8' });

    for (const entry of INVALID_CASES) {
      gl.clearCalls();
      expectEngineError(
        () => device.readPixels(target.id, entry.options as never),
        'INVALID_ARGUMENT',
      );
      expect(callsOf(gl, 'readPixels'), entry.label).toHaveLength(0);
    }
  });
});

describe('WebGL2 readPixels — 目标解析 NOT_FOUND', () => {
  test('未知 id / 其他设备的目标 / 已销毁的目标均为 NOT_FOUND 且不调用 GL readPixels', () => {
    const glA = new FakeWebGL2Context({ drawingBufferWidth: 4, drawingBufferHeight: 4 });
    const glB = new FakeWebGL2Context({ drawingBufferWidth: 4, drawingBufferHeight: 4 });
    const deviceA = new WebGL2GraphicsDevice(glA);
    const deviceB = new WebGL2GraphicsDevice(glB);
    const targetB: RenderTarget = deviceB.createRenderTarget({
      width: 4,
      height: 4,
      colorFormat: 'RGBA8',
    });

    glA.clearCalls();
    expectEngineError(() => deviceA.readPixels(999_999 as RenderTargetId), 'NOT_FOUND');
    expectEngineError(() => deviceA.readPixels(targetB.id), 'NOT_FOUND');
    expect(callsOf(glA, 'readPixels')).toHaveLength(0);

    const targetA = deviceA.createRenderTarget({ width: 4, height: 4, colorFormat: 'RGBA8' });
    targetA.destroy();
    glA.clearCalls();
    expectEngineError(() => deviceA.readPixels(targetA.id), 'NOT_FOUND');
    expect(callsOf(glA, 'readPixels')).toHaveLength(0);
  });
});

describe('WebGL2 readPixels — 格式限制 CAPABILITY_UNAVAILABLE', () => {
  test('R8 / RG8 目标返回 CAPABILITY_UNAVAILABLE，details 含 format，不调用 GL readPixels', () => {
    const gl = new FakeWebGL2Context({ drawingBufferWidth: 4, drawingBufferHeight: 4 });
    const device = new WebGL2GraphicsDevice(gl);

    for (const format of ['R8', 'RG8'] as const) {
      const target = device.createRenderTarget({ width: 4, height: 4, colorFormat: format });
      gl.clearCalls();
      const error = expectEngineError(() => device.readPixels(target.id), 'CAPABILITY_UNAVAILABLE');
      expect(error.details?.format).toBe(format);
      expect(error.hint).toContain('RGBA8');
      expect(callsOf(gl, 'readPixels')).toHaveLength(0);
    }
  });

  test('RGBA16F 目标返回 CAPABILITY_UNAVAILABLE，details 含 format', () => {
    const gl = new FakeWebGL2Context({
      drawingBufferWidth: 4,
      drawingBufferHeight: 4,
      extensions: [EXT_COLOR_BUFFER_FLOAT],
    });
    const device = new WebGL2GraphicsDevice(gl, {
      implementedCapabilities: {
        ...WEBGL2_L0_IMPLEMENTED_CAPABILITIES,
        floatRenderTarget: true,
      },
    });
    expect(device.caps.floatRenderTarget).toBe(true);
    const target = device.createRenderTarget({ width: 4, height: 4, colorFormat: 'RGBA16F' });
    gl.clearCalls();

    const error = expectEngineError(() => device.readPixels(target.id), 'CAPABILITY_UNAVAILABLE');
    expect(error.details?.format).toBe('RGBA16F');
    expect(error.hint).toContain('RGBA8');
    expect(callsOf(gl, 'readPixels')).toHaveLength(0);
  });
});

describe('WebGL2 readPixels — 帧状态', () => {
  test('帧打开期间 INVALID_STATE；abortFrame 后可读回；读回不改变帧状态机', () => {
    const gl = new FakeWebGL2Context({ drawingBufferWidth: 4, drawingBufferHeight: 4 });
    const device = new WebGL2GraphicsDevice(gl);
    const screen = device.getScreenRenderTarget();

    const frame = device.beginFrame();
    gl.clearCalls();
    expectEngineError(() => device.readPixels(screen.id), 'INVALID_STATE');
    expect(callsOf(gl, 'readPixels')).toHaveLength(0);

    // 帧仍处于打开状态：仍可 submit（读回失败未破坏状态）。
    const pass = frame.beginPass({ targets: [screen.id] });
    gl.clearCalls();
    expectEngineError(() => device.readPixels(screen.id), 'INVALID_STATE');
    expect(callsOf(gl, 'readPixels')).toHaveLength(0);
    frame.endPass();
    expect(typeof pass).toBe('object');

    device.abortFrame(frame);
    gl.clearCalls();
    const afterAbort = device.readPixels(screen.id);
    expect(afterAbort.width).toBe(4);
    expect(readPixelsCall(gl).args.slice(0, 4)).toEqual([0, 0, 4, 4]);
  });

  test('submit 后 present 前允许读回；读回不消耗待 present 状态', () => {
    const gl = new FakeWebGL2Context({ drawingBufferWidth: 3, drawingBufferHeight: 2 });
    const device = new WebGL2GraphicsDevice(gl);
    const screen = device.getScreenRenderTarget();

    const frame = device.beginFrame();
    device.submit(frame);

    gl.clearCalls();
    const beforePresent = device.readPixels(screen.id);
    expect(beforePresent.width).toBe(3);
    expect(beforePresent.height).toBe(2);
    expect(readPixelsCall(gl).args.slice(0, 4)).toEqual([0, 0, 3, 2]);

    // 已提交未 present：beginFrame 仍被拒绝（状态未被读回改变）。
    expectEngineError(() => device.beginFrame(), 'INVALID_STATE');
    device.present();

    gl.clearCalls();
    expect(device.readPixels(screen.id).width).toBe(3);
    // present 后没有打开帧：可开始下一帧。
    const next = device.beginFrame();
    device.abortFrame(next);
    expect(readPixelsCall(gl).args.slice(0, 4)).toEqual([0, 0, 3, 2]);
  });
});

describe('WebGL2 readPixels — context loss', () => {
  test('context 丢失后 INVALID_STATE 且不调用 GL readPixels；事件只发一次且 backend 正确', () => {
    const gl = new FakeWebGL2Context({ drawingBufferWidth: 4, drawingBufferHeight: 4 });
    const device = new WebGL2GraphicsDevice(gl);
    const screen = device.getScreenRenderTarget();
    const events: { readonly backend: string }[] = [];
    device.events.on('GRAPHICS_CONTEXT_LOST', (event) => {
      events.push({ backend: event.backend });
    });

    gl.setContextLost(true);
    gl.clearCalls();
    expectEngineError(() => device.readPixels(screen.id), 'INVALID_STATE');
    expect(callsOf(gl, 'readPixels')).toHaveLength(0);
    expect(events).toEqual([{ backend: 'webgl2' }]);

    // 再次操作不重复发事件；GL readPixels 仍未被调用。
    gl.clearCalls();
    expectEngineError(() => device.readPixels(screen.id), 'INVALID_STATE');
    expect(callsOf(gl, 'readPixels')).toHaveLength(0);
    expect(events).toHaveLength(1);

    // isContextLost 恢复 false 也不原地恢复，且不重复发事件。
    gl.setContextLost(false);
    gl.clearCalls();
    expectEngineError(() => device.readPixels(screen.id), 'INVALID_STATE');
    expect(callsOf(gl, 'readPixels')).toHaveLength(0);
    expect(events).toHaveLength(1);
  });

  test('事件处理函数内再次调用设备不会递归重复发事件', () => {
    const gl = new FakeWebGL2Context({ drawingBufferWidth: 2, drawingBufferHeight: 2 });
    const device = new WebGL2GraphicsDevice(gl);
    const screen = device.getScreenRenderTarget();
    let emissions = 0;
    let handlerErrors = 0;
    device.events.on('GRAPHICS_CONTEXT_LOST', () => {
      emissions += 1;
      try {
        device.readPixels(screen.id);
      } catch (error) {
        if (error instanceof EngineError && error.code === 'INVALID_STATE') handlerErrors += 1;
        else throw error;
      }
    });

    gl.setContextLost(true);
    expectEngineError(() => device.readPixels(screen.id), 'INVALID_STATE');
    expect(emissions).toBe(1);
    expect(handlerErrors).toBe(1);
  });

  test('构造期已丢失直接抛 INVALID_STATE', () => {
    const gl = new FakeWebGL2Context({ contextLost: true });
    expectEngineError(() => new WebGL2GraphicsDevice(gl), 'INVALID_STATE');
  });
});

describe('Null 后端 readPixels', () => {
  test('一律 CAPABILITY_UNAVAILABLE：不验证区域、不返回空图、不发出 context lost 事件', () => {
    const device = new NullGraphicsDevice();
    const screen = device.getScreenRenderTarget();
    const lostEvents: unknown[] = [];
    device.events.on('GRAPHICS_CONTEXT_LOST', (event) => lostEvents.push(event));

    const screenError = expectEngineError(() => device.readPixels(screen.id), 'CAPABILITY_UNAVAILABLE');
    expect(screenError.hint).toContain('readPixels');
    expect(screenError.hint).toContain('Headless');

    // 非法目标 / 非法区域也直接是 CAPABILITY_UNAVAILABLE（Null 不验证区域）。
    const error = expectEngineError(
      () =>
        device.readPixels(123_456 as RenderTargetId, {
          x: -1,
          y: 0.5,
          width: 0,
          height: -3,
        }),
      'CAPABILITY_UNAVAILABLE',
    );
    expect(error.details?.operation).toBe('readPixels');

    // 帧打开期间同样如此（Null 一律 CAPABILITY_UNAVAILABLE）。
    const frame = device.beginFrame();
    expectEngineError(() => device.readPixels(screen.id), 'CAPABILITY_UNAVAILABLE');
    device.abortFrame(frame);

    expect(lostEvents).toHaveLength(0);
    expect(device.events.listenerCount('GRAPHICS_CONTEXT_LOST')).toBe(1);
  });
});
