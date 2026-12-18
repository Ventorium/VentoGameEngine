/**
 * 第七轮独立验收 — G2c 切片（WebGL2 draw 与状态 + RenderGraph inputs 校验 + Engine 渲染回调）。
 *
 * 目标：用公共入口与 fake GL 夹具独立复核 ADR-0019 / ADR-0017 / ADR-0018 / 07 §13 的契约，
 * 重点覆盖既有 `tests/webgl2-draw.test.ts` 等未覆盖的边界、跨子系统一致性与静态红线。
 *
 * 本文件只读生产代码；独立复核 ADR-0019 / ADR-0017 / ADR-0018 / 07 §13 的契约，
 * 重点覆盖既有 `tests/webgl2-draw.test.ts` 等未覆盖的边界、跨子系统一致性与静态红线。
 * 首轮发现的 3 个契约问题（clearColor 非数组 / 稀疏数组、Pass 内目标 resize、RenderGraph
 * 原始错误保留）已修复，对应测试保留为回归测试。
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import * as ts from 'typescript';

import { EngineError } from '../packages/core/src/index';
import {
  Engine,
  type EngineRenderContext,
} from '../packages/engine/src/index';
import {
  ARRAY_BUFFER,
  BACK,
  BLEND,
  CCW,
  COLOR_BUFFER_BIT,
  CULL_FACE,
  DEPTH_TEST,
  FLOAT,
  FRAMEBUFFER,
  FRONT,
  FUNC_ADD,
  LESS,
  LINES,
  NullGraphicsDevice,
  ONE,
  ONE_MINUS_SRC_ALPHA,
  POINTS,
  RenderGraph,
  SCISSOR_TEST,
  SRC_ALPHA,
  STENCIL_BUFFER_BIT,
  TEXTURE0,
  TEXTURE_2D,
  TRIANGLES,
  TRIANGLE_STRIP,
  UNIFORM_BUFFER,
  UNSIGNED_BYTE,
  UNSIGNED_INT,
  UNSIGNED_SHORT,
  WebGL2GraphicsDevice,
  type BindGroupDesc,
  type BindGroupHandle,
  type BindGroupLayoutDesc,
  type BindGroupLayoutHandle,
  type PipelineDesc,
  type PipelineHandle,
  type RenderTarget,
  type RenderTargetId,
  type ShaderBindingMeta,
  type ShaderHandle,
  type VertexBufferLayout,
} from '../packages/graphics/src/index';
import { HeadlessPlatform } from '../packages/platform/src/index';
import { FakeWebGL2Context, type FakeGLCall } from './fixtures/webgl2-fake-context';

// ── 通用辅助 ───────────────────────────────────────────────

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

function lastCall(gl: FakeWebGL2Context, method: string): FakeGLCall | undefined {
  const list = callsOf(gl, method);
  return list[list.length - 1];
}

function callsExceptContextLoss(gl: FakeWebGL2Context): readonly FakeGLCall[] {
  return gl.calls.filter((call) => call.method !== 'isContextLost');
}

function createdSince(gl: FakeWebGL2Context, mark: number, kind: string): readonly unknown[] {
  return gl.createdHandles
    .slice(mark)
    .filter((record) => record.kind === kind)
    .map((record) => record.handle);
}

function emptyMeta(): ShaderBindingMeta {
  return { uniformBlocks: [], textures: [] };
}

function makeDevice(
  options: {
    readonly width?: number;
    readonly height?: number;
    readonly uniformBlockDataSize?: number;
  } = {},
): { readonly gl: FakeWebGL2Context; readonly device: WebGL2GraphicsDevice } {
  const gl = new FakeWebGL2Context({
    drawingBufferWidth: options.width ?? 300,
    drawingBufferHeight: options.height ?? 150,
    uniformBlockDataSize: options.uniformBlockDataSize ?? 64,
  });
  return { gl, device: new WebGL2GraphicsDevice(gl) };
}

function makeShader(
  device: WebGL2GraphicsDevice,
  stage: 'vertex' | 'fragment',
  bindings: ShaderBindingMeta = emptyMeta(),
): ShaderHandle {
  return device.createShader({
    language: 'glsl-es-300',
    stage,
    code: 'void main() {}',
    bindings,
  });
}

function makePipeline(
  device: WebGL2GraphicsDevice,
  options: {
    readonly vertexMeta?: ShaderBindingMeta;
    readonly fragmentMeta?: ShaderBindingMeta;
    readonly bindGroupLayouts?: readonly BindGroupLayoutHandle[];
    readonly vertexBuffers?: readonly VertexBufferLayout[];
    readonly primitive?: PipelineDesc['primitive'];
    readonly blend?: PipelineDesc['blend'];
    readonly cullMode?: PipelineDesc['cullMode'];
    readonly depthTest?: PipelineDesc['depthTest'];
    readonly depthWrite?: PipelineDesc['depthWrite'];
  } = {},
): PipelineHandle {
  const vertexShader = makeShader(device, 'vertex', options.vertexMeta ?? emptyMeta());
  const fragmentShader = makeShader(device, 'fragment', options.fragmentMeta ?? emptyMeta());
  return device.createRenderPipeline({
    vertexShader,
    fragmentShader,
    ...(options.bindGroupLayouts === undefined
      ? {}
      : { bindGroupLayouts: options.bindGroupLayouts }),
    ...(options.vertexBuffers === undefined ? {} : { vertexBuffers: options.vertexBuffers }),
    ...(options.primitive === undefined ? {} : { primitive: options.primitive }),
    ...(options.blend === undefined ? {} : { blend: options.blend }),
    ...(options.cullMode === undefined ? {} : { cullMode: options.cullMode }),
    ...(options.depthTest === undefined ? {} : { depthTest: options.depthTest }),
    ...(options.depthWrite === undefined ? {} : { depthWrite: options.depthWrite }),
  });
}

function createLayout(
  device: WebGL2GraphicsDevice,
  entries: BindGroupLayoutDesc['entries'],
): BindGroupLayoutHandle {
  return device.createBindGroupLayout({ entries });
}

function createGroup(
  device: WebGL2GraphicsDevice,
  desc: Omit<BindGroupDesc, 'entries'> & { readonly entries: BindGroupDesc['entries'] },
): BindGroupHandle {
  return device.createBindGroup(desc);
}

const VERTEX_STRIDE_16: VertexBufferLayout = {
  slot: 0,
  arrayStride: 16,
  attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x4' }],
};

function makeNullDevice(): NullGraphicsDevice {
  return new NullGraphicsDevice({ screenWidth: 100, screenHeight: 80 });
}

function makeNullShader(
  device: NullGraphicsDevice,
  stage: 'vertex' | 'fragment',
): ShaderHandle {
  return device.createShader({
    language: 'wgsl',
    stage,
    code: stage === 'vertex' ? '@vertex fn vs() -> vec4<f32> { return vec4<f32>(0.0); }' : '@fragment fn fs() -> vec4<f32> { return vec4<f32>(0.0); }',
    entryPoint: stage === 'vertex' ? 'vs' : 'fs',
  });
}

function makeNullPipeline(
  device: NullGraphicsDevice,
  options: {
    readonly bindGroupLayouts?: readonly BindGroupLayoutHandle[];
    readonly vertexBuffers?: readonly VertexBufferLayout[];
  } = {},
): PipelineHandle {
  return device.createRenderPipeline({
    vertexShader: makeNullShader(device, 'vertex'),
    fragmentShader: makeNullShader(device, 'fragment'),
    ...(options.bindGroupLayouts === undefined
      ? {}
      : { bindGroupLayouts: options.bindGroupLayouts }),
    ...(options.vertexBuffers === undefined ? {} : { vertexBuffers: options.vertexBuffers }),
  });
}

function expectNullError(fn: () => unknown, code: EngineError['code']): void {
  expectEngineError(fn, code);
}

// ── ADR-0019 §1：viewport / scissor ───────────────────────

describe('第七轮验收 — ADR-0019 §1 viewport / scissor', () => {
  test('屏幕目标 drawingBuffer 尺寸变化后，新 Pass 的默认视口与 y 换算使用新高度；下一 Pass 仍重置 scissor', () => {
    const { gl, device } = makeDevice({ width: 100, height: 80 });
    const screen = device.getScreenRenderTarget();

    let frame = device.beginFrame();
    let pass = frame.beginPass({ targets: [screen.id] });
    expect(lastCall(gl, 'viewport')?.args).toEqual([0, 0, 100, 80]);
    expect(callsOf(gl, 'disable')).toContainEqual({ method: 'disable', args: [SCISSOR_TEST] });

    gl.clearCalls();
    pass.setViewport(10, 25, 40, 15);
    expect(lastCall(gl, 'viewport')?.args).toEqual([10, 40, 40, 15]);
    pass.setScissorRect(5, 10, 20, 30);
    expect(lastCall(gl, 'scissor')?.args).toEqual([5, 40, 20, 30]);
    expect(callsOf(gl, 'enable')).toContainEqual({ method: 'enable', args: [SCISSOR_TEST] });
    frame.endPass();
    device.submit(frame);
    device.present();

    // 平台调整画布尺寸：屏幕目标的 width/height 实时跟随 drawingBuffer。
    gl.setDrawingBufferSize(240, 160);
    gl.clearCalls();
    frame = device.beginFrame();
    pass = frame.beginPass({ targets: [screen.id] });
    expect(lastCall(gl, 'viewport')?.args).toEqual([0, 0, 240, 160]);
    expect(callsOf(gl, 'disable')).toContainEqual({ method: 'disable', args: [SCISSOR_TEST] });

    gl.clearCalls();
    pass.setViewport(10, 25, 50, 15);
    expect(lastCall(gl, 'viewport')?.args).toEqual([10, 120, 50, 15]);
    pass.setScissorRect(5, 10, 20, 30);
    expect(lastCall(gl, 'scissor')?.args).toEqual([5, 120, 20, 30]);

    // 同一帧的下一 Pass 必须再次恢复默认视口并关闭 scissor。
    frame.endPass();
    gl.clearCalls();
    frame.beginPass({ targets: [screen.id] });
    expect(lastCall(gl, 'viewport')?.args).toEqual([0, 0, 240, 160]);
    expect(callsOf(gl, 'disable')).toContainEqual({ method: 'disable', args: [SCISSOR_TEST] });
    frame.endPass();
    device.submit(frame);
    device.present();
  });

  test('离屏目标 resize 后新 Pass 的 y 换算使用新高度；非法 viewport/scissor 校验与 Null 一致且不发 GL 状态调用', () => {
    const { gl, device } = makeDevice({ width: 300, height: 150 });
    const target = device.createRenderTarget({ width: 10, height: 30, colorFormat: 'RGBA8' });

    let frame = device.beginFrame();
    let pass = frame.beginPass({ targets: [target.id] });
    gl.clearCalls();
    pass.setViewport(0, 10, 5, 5);
    expect(lastCall(gl, 'viewport')?.args).toEqual([0, 15, 5, 5]);
    frame.endPass();
    device.submit(frame);
    device.present();

    target.resize(40, 90);
    gl.clearCalls();
    frame = device.beginFrame();
    pass = frame.beginPass({ targets: [target.id] });
    expect(lastCall(gl, 'viewport')?.args).toEqual([0, 0, 40, 90]);
    gl.clearCalls();
    pass.setViewport(0, 10, 5, 5);
    expect(lastCall(gl, 'viewport')?.args).toEqual([0, 75, 5, 5]);
    pass.setScissorRect(2, 80, 4, 10);
    expect(lastCall(gl, 'scissor')?.args).toEqual([2, 0, 4, 10]);

    // WebGL2 非法参数：错误码与 Null 一致，且不发出 viewport/scissor/enable 调用。
    const nullDevice = makeNullDevice();
    const nullTarget = nullDevice.createRenderTarget({ width: 40, height: 90, colorFormat: 'RGBA8' });
    const nullFrame = nullDevice.beginFrame();
    const nullPass = nullFrame.beginPass({ targets: [nullTarget.id] });
    gl.clearCalls();
    const invalidCalls: Array<[string, () => unknown, () => unknown]> = [
      [
        'viewport width 0',
        () => pass.setViewport(0, 0, 0, 1),
        () => nullPass.setViewport(0, 0, 0, 1),
      ],
      [
        'viewport height -1',
        () => pass.setViewport(0, 0, 1, -1),
        () => nullPass.setViewport(0, 0, 1, -1),
      ],
      [
        'viewport NaN',
        () => pass.setViewport(Number.NaN, 0, 1, 1),
        () => nullPass.setViewport(Number.NaN, 0, 1, 1),
      ],
      [
        'scissor width -1',
        () => pass.setScissorRect(0, 0, -1, 1),
        () => nullPass.setScissorRect(0, 0, -1, 1),
      ],
      [
        'scissor height Infinity',
        () => pass.setScissorRect(0, 0, 1, Number.POSITIVE_INFINITY),
        () => nullPass.setScissorRect(0, 0, 1, Number.POSITIVE_INFINITY),
      ],
    ];
    for (const [, webglFn, nullFn] of invalidCalls) {
      expectEngineError(webglFn, 'INVALID_ARGUMENT');
      expectNullError(nullFn, 'INVALID_ARGUMENT');
    }
    expect(callsExceptContextLoss(gl)).toEqual([]);
    nullFrame.endPass();
    nullDevice.submit(nullFrame);
    nullDevice.present();

    frame.endPass();
    device.submit(frame);
    device.present();
  });

  test('Pass 进行中 resize 目标后 setViewport / setScissorRect 按新高度换算，draw 前重绑新 FBO', () => {
    const { gl, device } = makeDevice({ width: 100, height: 100 });
    const target = device.createRenderTarget({ width: 10, height: 20, colorFormat: 'RGBA8' });
    const frame = device.beginFrame();
    const pass = frame.beginPass({ targets: [target.id] });

    const mark = gl.createdHandles.length;
    target.resize(10, 60);
    const newFramebuffer = createdSince(gl, mark, 'framebuffer')[0];
    expect(newFramebuffer).toBeDefined();

    gl.clearCalls();
    pass.setViewport(0, 10, 5, 10);
    // 当前写目标高度已变为 60：按 ADR-0019 §1 的“当前 Pass 写目标”应得 60 - 10 - 10 = 40。
    expect(lastCall(gl, 'viewport')?.args).toEqual([0, 40, 5, 10]);
    pass.setScissorRect(0, 10, 5, 10);
    expect(lastCall(gl, 'scissor')?.args).toEqual([0, 40, 5, 10]);
    expect(callsOf(gl, 'bindFramebuffer')).toEqual([]);

    // 下一次绘制前重绑 resize 后的新 FBO（旧 FBO 已被释放）。
    pass.setPipeline(makePipeline(device));
    pass.draw(3);
    expect(lastCall(gl, 'bindFramebuffer')?.args).toEqual([FRAMEBUFFER, newFramebuffer]);
    expect(lastCall(gl, 'drawArrays')?.args).toEqual([TRIANGLES, 0, 3]);
    frame.endPass();
    device.submit(frame);
    device.present();
  });
});

// ── ADR-0019 §2：Pass 开始与 clear ───────────────────────

describe('第七轮验收 — ADR-0019 §2 clear 与目标校验', () => {
  test('仅 stencil 清除只发 STENCIL_BUFFER_BIT；无 clear 字段时额外不调用 colorMask / depthMask', () => {
    const { gl, device } = makeDevice({ width: 64, height: 64 });
    const screen = device.getScreenRenderTarget();

    let frame = device.beginFrame();
    gl.clearCalls();
    frame.beginPass({ targets: [screen.id], clearStencil: 255 });
    expect(callsOf(gl, 'clearStencil')).toEqual([
      { method: 'clearStencil', args: [255] },
    ]);
    expect(callsOf(gl, 'clear')).toEqual([
      { method: 'clear', args: [STENCIL_BUFFER_BIT] },
    ]);
    expect(callsOf(gl, 'colorMask')).toEqual([
      { method: 'colorMask', args: [true, true, true, true] },
    ]);
    expect(callsOf(gl, 'clearColor')).toHaveLength(0);
    expect(callsOf(gl, 'clearDepth')).toHaveLength(0);
    expect(callsOf(gl, 'depthMask')).toHaveLength(0);
    frame.endPass();
    device.submit(frame);
    device.present();

    frame = device.beginFrame();
    gl.clearCalls();
    frame.beginPass({ targets: [screen.id] });
    expect(callsOf(gl, 'clear')).toHaveLength(0);
    expect(callsOf(gl, 'colorMask')).toHaveLength(0);
    expect(callsOf(gl, 'depthMask')).toHaveLength(0);
    expect(callsOf(gl, 'clearColor')).toHaveLength(0);
    expect(callsOf(gl, 'clearDepth')).toHaveLength(0);
    expect(callsOf(gl, 'clearStencil')).toHaveLength(0);
    frame.endPass();
    device.submit(frame);
    device.present();
  });

  test('targets / clear 非法类型与取值校验失败时不发出任何 FBO / viewport / clear 调用，帧仍可继续', () => {
    const { gl, device } = makeDevice({ width: 64, height: 64 });
    const screen = device.getScreenRenderTarget();
    const targetA = device.createRenderTarget({ width: 4, height: 4, colorFormat: 'RGBA8' });
    const targetB = device.createRenderTarget({ width: 4, height: 4, colorFormat: 'RGBA8' });
    const targetC = device.createRenderTarget({ width: 4, height: 4, colorFormat: 'RGBA8' });
    const targetD = device.createRenderTarget({ width: 4, height: 4, colorFormat: 'RGBA8' });
    const other = new WebGL2GraphicsDevice(new FakeWebGL2Context({ uniformBlockDataSize: 64 }));
    const destroyed = device.createRenderTarget({ width: 4, height: 4, colorFormat: 'RGBA8' });
    destroyed.destroy();

    const frame = device.beginFrame();
    const cases: Array<{ readonly label: string; readonly run: () => unknown; readonly code: EngineError['code'] }> = [
      {
        label: 'targets 非数组',
        run: () => frame.beginPass({ targets: screen.id as unknown as RenderTargetId[] }),
        code: 'INVALID_ARGUMENT',
      },
      {
        label: 'targets 含其他设备目标',
        run: () => frame.beginPass({ targets: [screen.id, other.getScreenRenderTarget().id] }),
        code: 'NOT_FOUND',
      },
      {
        label: 'targets 含已销毁目标',
        run: () => frame.beginPass({ targets: [destroyed.id] }),
        code: 'NOT_FOUND',
      },
      {
        label: '2 个目标超过 L0 caps.mrt=1',
        run: () => frame.beginPass({ targets: [screen.id, targetA.id] }),
        code: 'CAPABILITY_UNAVAILABLE',
      },
      {
        label: 'clearColor 长度 5',
        run: () =>
          frame.beginPass({
            targets: [screen.id],
            clearColor: [0, 0, 0, 1, 2] as unknown as readonly [number, number, number, number],
          }),
        code: 'INVALID_ARGUMENT',
      },
      {
        label: 'clearColor 长度 0',
        run: () =>
          frame.beginPass({
            targets: [screen.id],
            clearColor: [] as unknown as readonly [number, number, number, number],
          }),
        code: 'INVALID_ARGUMENT',
      },
      {
        label: 'clearColor 含 Infinity',
        run: () => frame.beginPass({ targets: [screen.id], clearColor: [0, Number.POSITIVE_INFINITY, 0, 1] }),
        code: 'INVALID_ARGUMENT',
      },
      {
        label: 'clearColor 含字符串',
        run: () =>
          frame.beginPass({
            targets: [screen.id],
            clearColor: [0, '0.5', 0, 1] as unknown as readonly [number, number, number, number],
          }),
        code: 'INVALID_ARGUMENT',
      },
      {
        label: 'clearDepth 字符串',
        run: () =>
          frame.beginPass({ targets: [screen.id], clearDepth: '0.5' as unknown as number }),
        code: 'INVALID_ARGUMENT',
      },
      {
        label: 'clearDepth NaN',
        run: () => frame.beginPass({ targets: [screen.id], clearDepth: Number.NaN }),
        code: 'INVALID_ARGUMENT',
      },
      {
        label: 'clearStencil NaN',
        run: () => frame.beginPass({ targets: [screen.id], clearStencil: Number.NaN }),
        code: 'INVALID_ARGUMENT',
      },
      {
        label: 'clearStencil Infinity',
        run: () => frame.beginPass({ targets: [screen.id], clearStencil: Number.POSITIVE_INFINITY }),
        code: 'INVALID_ARGUMENT',
      },
      {
        label: 'clearStencil 字符串',
        run: () =>
          frame.beginPass({ targets: [screen.id], clearStencil: '3' as unknown as number }),
        code: 'INVALID_ARGUMENT',
      },
    ];

    for (const item of cases) {
      gl.clearCalls();
      const error = expectEngineError(item.run, item.code);
      expect(error.hint).toBeTruthy();
      expect(callsExceptContextLoss(gl), item.label).toEqual([]);
    }

    // 超过 maxColorAttachments（4）的 5 个不同目标：与 Null 一致报 INVALID_ARGUMENT。
    const nullDevice = makeNullDevice();
    const nullTargets = [0, 1, 2, 3, 4].map(() =>
      nullDevice.createRenderTarget({ width: 4, height: 4, colorFormat: 'RGBA8' }),
    );
    const nullFrame = nullDevice.beginFrame();
    expectEngineError(
      () => nullFrame.beginPass({ targets: nullTargets.map((target) => target.id) }),
      'INVALID_ARGUMENT',
    );
    gl.clearCalls();
    expectEngineError(
      () => frame.beginPass({ targets: [targetA.id, targetB.id, targetC.id, targetD.id, screen.id] }),
      'INVALID_ARGUMENT',
    );
    expect(callsExceptContextLoss(gl)).toEqual([]);
    // 失败的 beginPass 不破坏 Null 帧状态。
    const nullTarget = nullTargets[0];
    if (nullTarget === undefined) throw new Error('null target missing');
    nullFrame.beginPass({ targets: [nullTarget.id] });
    nullFrame.endPass();
    nullDevice.submit(nullFrame);
    nullDevice.present();

    // 失败的 beginPass 不破坏帧状态。
    frame.beginPass({ targets: [targetA.id] });
    frame.endPass();
    device.submit(frame);
    device.present();
  });

  test('clearColor 非数组 / null / 稀疏数组统一报 INVALID_ARGUMENT（WebGL2 与 Null）', () => {
    const cases: readonly unknown[] = [
      'rgba',
      null,
      new Array<number>(4),
      [0, , 0, 0],
    ];

    const webglOutcomes = cases.map((clearColor) => {
      const { device } = makeDevice({ width: 32, height: 32 });
      const frame = device.beginFrame();
      try {
        frame.beginPass({
          targets: [device.getScreenRenderTarget().id],
          clearColor: clearColor as readonly [number, number, number, number],
        });
        frame.endPass();
        device.submit(frame);
        device.present();
        return 'ACCEPTED';
      } catch (error) {
        if (error instanceof EngineError) return error.code;
        return error instanceof Error ? error.constructor.name : typeof error;
      }
    });

    const nullOutcomes = cases.map((clearColor) => {
      const device = makeNullDevice();
      const frame = device.beginFrame();
      try {
        frame.beginPass({
          targets: [device.getScreenRenderTarget().id],
          clearColor: clearColor as readonly [number, number, number, number],
        });
        frame.endPass();
        device.submit(frame);
        device.present();
        return 'ACCEPTED';
      } catch (error) {
        if (error instanceof EngineError) return error.code;
        return error instanceof Error ? error.constructor.name : typeof error;
      }
    });

    expect({ webgl: webglOutcomes, null: nullOutcomes }).toEqual({
      webgl: ['INVALID_ARGUMENT', 'INVALID_ARGUMENT', 'INVALID_ARGUMENT', 'INVALID_ARGUMENT'],
      null: ['INVALID_ARGUMENT', 'INVALID_ARGUMENT', 'INVALID_ARGUMENT', 'INVALID_ARGUMENT'],
    });
  });
});

// ── ADR-0019 §3：管线固定状态 ─────────────────────────────

describe('第七轮验收 — ADR-0019 §3 管线固定状态切换', () => {
  test('同一 Pass 内反复切换管线：blend / cull / depth / depthWrite 各方向互相覆盖，draw 使用最新 program 与 primitive', () => {
    const { gl, device } = makeDevice();
    const markAdd = gl.createdHandles.length;
    const pAdd = makePipeline(device, {
      blend: 'additive',
      cullMode: 'back',
      depthTest: true,
      depthWrite: false,
      primitive: 'line-list',
    });
    const programAdd = createdSince(gl, markAdd, 'program')[0];
    const markNone = gl.createdHandles.length;
    const pNone = makePipeline(device, {
      blend: 'none',
      cullMode: 'none',
      depthTest: false,
      depthWrite: true,
      primitive: 'point-list',
    });
    const programNone = createdSince(gl, markNone, 'program')[0];
    const pAlphaFront = makePipeline(device, {
      blend: 'alpha',
      cullMode: 'front',
      depthTest: true,
      depthWrite: false,
      primitive: 'triangle-strip',
    });
    const pDefault = makePipeline(device);

    const frame = device.beginFrame();
    const pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
    pass.setPipeline(pAdd);

    // additive/back/depth true/depthWrite false → none/none/depth false/depthWrite true
    gl.clearCalls();
    pass.setPipeline(pNone);
    expect(lastCall(gl, 'useProgram')?.args[0]).toBe(programNone);
    expect(programNone).not.toBe(programAdd);
    expect(callsOf(gl, 'frontFace')).toEqual([{ method: 'frontFace', args: [CCW] }]);
    expect(callsOf(gl, 'disable')).toEqual(
      expect.arrayContaining([
        { method: 'disable', args: [BLEND] },
        { method: 'disable', args: [CULL_FACE] },
        { method: 'disable', args: [DEPTH_TEST] },
      ]),
    );
    expect(callsOf(gl, 'enable')).toHaveLength(0);
    expect(callsOf(gl, 'blendFuncSeparate')).toHaveLength(0);
    expect(callsOf(gl, 'blendEquation')).toHaveLength(0);
    expect(callsOf(gl, 'cullFace')).toHaveLength(0);
    expect(callsOf(gl, 'depthFunc')).toHaveLength(0);
    expect(callsOf(gl, 'depthMask')).toEqual([{ method: 'depthMask', args: [true] }]);
    pass.draw(3);
    expect(lastCall(gl, 'drawArrays')?.args).toEqual([POINTS, 0, 3]);

    // none/none/false/true → alpha/front/true/false
    gl.clearCalls();
    pass.setPipeline(pAlphaFront);
    expect(callsOf(gl, 'enable')).toEqual(
      expect.arrayContaining([
        { method: 'enable', args: [BLEND] },
        { method: 'enable', args: [CULL_FACE] },
        { method: 'enable', args: [DEPTH_TEST] },
      ]),
    );
    expect(callsOf(gl, 'blendEquation')).toEqual([{ method: 'blendEquation', args: [FUNC_ADD] }]);
    expect(callsOf(gl, 'blendFuncSeparate')).toEqual([
      {
        method: 'blendFuncSeparate',
        args: [SRC_ALPHA, ONE_MINUS_SRC_ALPHA, ONE, ONE_MINUS_SRC_ALPHA],
      },
    ]);
    expect(callsOf(gl, 'cullFace')).toEqual([{ method: 'cullFace', args: [FRONT] }]);
    expect(callsOf(gl, 'depthFunc')).toEqual([{ method: 'depthFunc', args: [LESS] }]);
    expect(callsOf(gl, 'depthMask')).toEqual([{ method: 'depthMask', args: [false] }]);
    expect(callsOf(gl, 'disable')).toHaveLength(0);
    pass.draw(2, 2);
    expect(lastCall(gl, 'drawArraysInstanced')?.args).toEqual([TRIANGLE_STRIP, 0, 2, 2]);

    // alpha/front/true/false → additive/back/true/false
    gl.clearCalls();
    pass.setPipeline(pAdd);
    expect(callsOf(gl, 'blendEquation')).toEqual([{ method: 'blendEquation', args: [FUNC_ADD] }]);
    expect(callsOf(gl, 'blendFuncSeparate')).toEqual([
      { method: 'blendFuncSeparate', args: [SRC_ALPHA, ONE, ONE, ONE] },
    ]);
    expect(callsOf(gl, 'cullFace')).toEqual([{ method: 'cullFace', args: [BACK] }]);
    expect(callsOf(gl, 'depthFunc')).toEqual([{ method: 'depthFunc', args: [LESS] }]);
    expect(callsOf(gl, 'depthMask')).toEqual([{ method: 'depthMask', args: [false] }]);
    pass.draw(1);
    expect(lastCall(gl, 'drawArrays')?.args).toEqual([LINES, 0, 1]);

    // 默认管线：triangle-list / none / 无 cull / depth false / depthWrite true。
    gl.clearCalls();
    pass.setPipeline(pDefault);
    expect(callsOf(gl, 'disable')).toEqual(
      expect.arrayContaining([
        { method: 'disable', args: [BLEND] },
        { method: 'disable', args: [CULL_FACE] },
        { method: 'disable', args: [DEPTH_TEST] },
      ]),
    );
    expect(callsOf(gl, 'depthFunc')).toHaveLength(0);
    expect(callsOf(gl, 'depthMask')).toEqual([{ method: 'depthMask', args: [true] }]);
    pass.draw(3);
    expect(lastCall(gl, 'drawArrays')?.args).toEqual([TRIANGLES, 0, 3]);

    frame.endPass();
    device.submit(frame);
    device.present();
  });

  test('setPipeline 因 layout 不匹配失败时保持上一管线与绑定组状态；同 layout 切管线保留绑定组', () => {
    const { gl, device } = makeDevice();
    const layoutA = createLayout(device, [
      { binding: 0, visibility: ['fragment'], kind: 'texture' },
    ]);
    const layoutB = createLayout(device, [
      { binding: 0, visibility: ['fragment'], kind: 'texture' },
    ]);
    const texture = device.createTexture({ width: 2, height: 2, format: 'RGBA8' });
    const groupA = createGroup(device, { layout: layoutA, entries: [{ binding: 0, texture }] });
    const pipelineA = makePipeline(device, {
      bindGroupLayouts: [layoutA],
      primitive: 'line-list',
    });
    const pipelineA2 = makePipeline(device, {
      bindGroupLayouts: [layoutA],
      primitive: 'triangle-strip',
      depthWrite: false,
    });
    const pipelineB = makePipeline(device, {
      bindGroupLayouts: [layoutB],
      primitive: 'point-list',
    });

    const frame = device.beginFrame();
    const pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
    pass.setBindGroup(0, groupA);
    pass.setPipeline(pipelineA);

    gl.clearCalls();
    expectEngineError(() => pass.setPipeline(pipelineB), 'INVALID_ARGUMENT');
    expect(callsExceptContextLoss(gl)).toEqual([]);
    pass.draw(1);
    expect(lastCall(gl, 'drawArrays')?.args).toEqual([LINES, 0, 1]);

    // 同一 layout 句柄的新管线：绑定组 0 保持有效，program 与固定状态更新。
    gl.clearCalls();
    pass.setPipeline(pipelineA2);
    expect(lastCall(gl, 'useProgram')?.args[0]).toBeDefined();
    expect(callsOf(gl, 'depthMask')).toEqual([{ method: 'depthMask', args: [false] }]);
    pass.draw(2);
    expect(lastCall(gl, 'drawArrays')?.args).toEqual([TRIANGLE_STRIP, 0, 2]);

    frame.endPass();
    device.submit(frame);
    device.present();
  });
});

// ── ADR-0019 §4 / §6：顶点输入与仿真 ──────────────────────

describe('第七轮验收 — ADR-0019 §4 / §6 顶点输入与 baseVertex / firstInstance 仿真', () => {
  test('整数格式走 vertexAttribIPointer，与实例布局组合 baseVertex/firstInstance 和非零 setVertexBuffer offset', () => {
    const { gl, device } = makeDevice();
    const pipeline = makePipeline(device, {
      vertexBuffers: [
        {
          slot: 0,
          arrayStride: 16,
          attributes: [{ shaderLocation: 0, offset: 0, format: 'uint8x4' }],
        },
        {
          slot: 1,
          arrayStride: 12,
          stepMode: 'instance',
          attributes: [
            { shaderLocation: 1, offset: 0, format: 'uint16x2' },
            { shaderLocation: 2, offset: 4, format: 'uint16x4' },
          ],
        },
      ],
    });
    const vertexBuffer = device.createBuffer({ size: 256, usage: ['vertex'] });
    const instanceBuffer = device.createBuffer({ size: 256, usage: ['vertex'] });
    const indexBuffer = device.createBuffer({ size: 16, usage: ['index'] });

    const frame = device.beginFrame();
    const pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
    pass.setPipeline(pipeline);
    pass.setVertexBuffer(0, vertexBuffer, 4);
    pass.setVertexBuffer(1, instanceBuffer, 8);
    pass.setIndexBuffer(indexBuffer, 'uint16', 2);

    gl.clearCalls();
    pass.drawIndexed(2, 2, 1, 3, 2);
    expect(callsOf(gl, 'vertexAttribIPointer')).toEqual([
      { method: 'vertexAttribIPointer', args: [0, 4, UNSIGNED_BYTE, 16, 52] },
      { method: 'vertexAttribIPointer', args: [1, 2, UNSIGNED_SHORT, 12, 32] },
      { method: 'vertexAttribIPointer', args: [2, 4, UNSIGNED_SHORT, 12, 36] },
    ]);
    expect(callsOf(gl, 'vertexAttribPointer')).toHaveLength(0);
    expect(callsOf(gl, 'vertexAttribDivisor')).toEqual([
      { method: 'vertexAttribDivisor', args: [0, 0] },
      { method: 'vertexAttribDivisor', args: [1, 1] },
      { method: 'vertexAttribDivisor', args: [2, 1] },
    ]);
    expect(callsOf(gl, 'drawElementsInstanced')).toEqual([
      { method: 'drawElementsInstanced', args: [TRIANGLES, 2, UNSIGNED_SHORT, 4, 2] },
    ]);
    expect(callsOf(gl, 'createVertexArray')).toHaveLength(1);
    expect(callsOf(gl, 'bindVertexArray')).toHaveLength(1);

    // 非索引：firstVertex 不改 vertex-step 指针；firstInstance 只改 instance-step 指针。
    gl.clearCalls();
    pass.draw(2, 2, 5, 3);
    expect(callsOf(gl, 'vertexAttribIPointer')).toEqual([
      { method: 'vertexAttribIPointer', args: [0, 4, UNSIGNED_BYTE, 16, 4] },
      { method: 'vertexAttribIPointer', args: [1, 2, UNSIGNED_SHORT, 12, 44] },
      { method: 'vertexAttribIPointer', args: [2, 4, UNSIGNED_SHORT, 12, 48] },
    ]);
    expect(callsOf(gl, 'drawArraysInstanced')).toEqual([
      { method: 'drawArraysInstanced', args: [TRIANGLES, 5, 2, 2] },
    ]);
    // VAO 全局复用，只重新绑定不重建。
    expect(callsOf(gl, 'createVertexArray')).toHaveLength(0);
    expect(callsOf(gl, 'bindVertexArray')).toHaveLength(1);

    frame.endPass();
    device.submit(frame);
    device.present();
  });

  test('连续 draw 切换布局与属性数量：旧 location 关闭、公共 location 重新指向新 buffer/offset/divisor，VAO 跨帧复用', () => {
    const { gl, device } = makeDevice();
    const pipelineA = makePipeline(device, {
      vertexBuffers: [
        {
          slot: 0,
          arrayStride: 8,
          attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x2' }],
        },
        {
          slot: 1,
          arrayStride: 32,
          stepMode: 'instance',
          attributes: [
            { shaderLocation: 1, offset: 0, format: 'float32x4' },
            { shaderLocation: 2, offset: 16, format: 'float32x4' },
          ],
        },
      ],
    });
    const pipelineB = makePipeline(device, {
      vertexBuffers: [
        {
          slot: 0,
          arrayStride: 12,
          attributes: [{ shaderLocation: 1, offset: 0, format: 'float32x3' }],
        },
      ],
    });
    const bufferMark = gl.createdHandles.length;
    const bufferA = device.createBuffer({ size: 64, usage: ['vertex'] });
    const bufferB = device.createBuffer({ size: 128, usage: ['vertex'] });
    const bufferC = device.createBuffer({ size: 64, usage: ['vertex'] });
    const glBuffers = createdSince(gl, bufferMark, 'buffer');
    expect(glBuffers).toHaveLength(3);

    let frame = device.beginFrame();
    let pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
    pass.setPipeline(pipelineA);
    pass.setVertexBuffer(0, bufferA, 4);
    pass.setVertexBuffer(1, bufferB, 8);
    gl.clearCalls();
    pass.draw(1, 2);
    expect(callsOf(gl, 'createVertexArray')).toHaveLength(1);
    expect(callsOf(gl, 'enableVertexAttribArray').map((call) => call.args[0])).toEqual([0, 1, 2]);
    expect(callsOf(gl, 'vertexAttribPointer')).toEqual([
      { method: 'vertexAttribPointer', args: [0, 2, FLOAT, false, 8, 4] },
      { method: 'vertexAttribPointer', args: [1, 4, FLOAT, false, 32, 8] },
      { method: 'vertexAttribPointer', args: [2, 4, FLOAT, false, 32, 24] },
    ]);
    expect(callsOf(gl, 'vertexAttribDivisor')).toEqual([
      { method: 'vertexAttribDivisor', args: [0, 0] },
      { method: 'vertexAttribDivisor', args: [1, 1] },
      { method: 'vertexAttribDivisor', args: [2, 1] },
    ]);

    gl.clearCalls();
    pass.setPipeline(pipelineB);
    pass.setVertexBuffer(0, bufferC, 8);
    pass.draw(2);
    expect(callsOf(gl, 'createVertexArray')).toHaveLength(0);
    expect(callsOf(gl, 'bindVertexArray')).toHaveLength(1);
    expect(callsOf(gl, 'disableVertexAttribArray').map((call) => call.args[0])).toEqual([0, 2]);
    expect(callsOf(gl, 'enableVertexAttribArray').map((call) => call.args[0])).toEqual([1]);
    expect(callsOf(gl, 'bindBuffer')).toContainEqual({
      method: 'bindBuffer',
      args: [ARRAY_BUFFER, glBuffers[2]],
    });
    expect(callsOf(gl, 'vertexAttribPointer')).toEqual([
      { method: 'vertexAttribPointer', args: [1, 3, FLOAT, false, 12, 8] },
    ]);
    expect(callsOf(gl, 'vertexAttribDivisor')).toEqual([
      { method: 'vertexAttribDivisor', args: [1, 0] },
    ]);
    expect(callsOf(gl, 'drawArrays')).toEqual([
      { method: 'drawArrays', args: [TRIANGLES, 0, 2] },
    ]);
    frame.endPass();
    device.submit(frame);
    device.present();

    // 新帧继续复用同一个 VAO，不重新创建也不重复关闭。
    const next = device.beginFrame();
    const nextPass = next.beginPass({ targets: [device.getScreenRenderTarget().id] });
    nextPass.setPipeline(pipelineB);
    nextPass.setVertexBuffer(0, bufferC, 8);
    gl.clearCalls();
    nextPass.draw(1);
    expect(callsOf(gl, 'createVertexArray')).toHaveLength(0);
    expect(callsOf(gl, 'bindVertexArray')).toHaveLength(1);
    expect(callsOf(gl, 'disableVertexAttribArray')).toHaveLength(0);
    expect(callsOf(gl, 'enableVertexAttribArray').map((call) => call.args[0])).toEqual([1]);
    next.endPass();
    device.submit(next);
    device.present();
  });
});

// ── ADR-0019 §5：索引绘制与零计数 ─────────────────────────

describe('第七轮验收 — ADR-0019 §5 索引绘制与零计数', () => {
  test('uint32 offset/firstIndex 组合、零计数索引越界校验，以及零计数不发任何 GL 状态调用', () => {
    const { gl, device } = makeDevice();
    const pipeline = makePipeline(device, { vertexBuffers: [VERTEX_STRIDE_16] });
    const vertexBuffer = device.createBuffer({ size: 256, usage: ['vertex'] });
    const indexBuffer = device.createBuffer({ size: 32, usage: ['index'] });
    const frame = device.beginFrame();
    const pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
    pass.setPipeline(pipeline);
    pass.setVertexBuffer(0, vertexBuffer);

    pass.setIndexBuffer(indexBuffer, 'uint32', 4);
    gl.clearCalls();
    pass.drawIndexed(2, 1, 3);
    // 索引范围：4 + (3 + 2) * 4 = 24 <= 32；GL 偏移 = 4 + 3 * 4 = 16。
    expect(callsOf(gl, 'drawElements')).toEqual([
      { method: 'drawElements', args: [TRIANGLES, 2, UNSIGNED_INT, 16] },
    ]);

    pass.setIndexBuffer(indexBuffer, 'uint16', 2);
    // 零计数仍校验索引缓冲边界：2 + (20 + 0) * 2 = 42 > 32。
    expectEngineError(() => pass.drawIndexed(0, 1, 20), 'INVALID_ARGUMENT');
    expectEngineError(() => pass.drawIndexed(0, 1, 16), 'INVALID_ARGUMENT');

    // 2 + 15 * 2 = 32 正好等于 buffer.size，零计数接受且完全不发 GL 状态/绘制调用。
    gl.clearCalls();
    pass.drawIndexed(0, 1, 15);
    expect(callsExceptContextLoss(gl)).toEqual([]);
    pass.drawIndexed(4, 0);
    expect(callsExceptContextLoss(gl)).toEqual([]);
    pass.draw(0);
    expect(callsExceptContextLoss(gl)).toEqual([]);

    // Null 与 WebGL2 对零计数索引越界结论一致。
    const nullDevice = makeNullDevice();
    const nullPipeline = makeNullPipeline(nullDevice, { vertexBuffers: [VERTEX_STRIDE_16] });
    const nullVertex = nullDevice.createBuffer({ size: 256, usage: ['vertex'] });
    const nullIndex = nullDevice.createBuffer({ size: 32, usage: ['index'] });
    const nullFrame = nullDevice.beginFrame();
    const nullPass = nullFrame.beginPass({ targets: [nullDevice.getScreenRenderTarget().id] });
    nullPass.setPipeline(nullPipeline);
    nullPass.setVertexBuffer(0, nullVertex);
    nullPass.setIndexBuffer(nullIndex, 'uint16', 2);
    expectEngineError(() => nullPass.drawIndexed(0, 1, 20), 'INVALID_ARGUMENT');
    expectEngineError(() => nullPass.drawIndexed(0, 1, 16), 'INVALID_ARGUMENT');
    expect(() => nullPass.drawIndexed(0, 1, 15)).not.toThrow();
    nullFrame.endPass();
    nullDevice.submit(nullFrame);
    nullDevice.present();

    frame.endPass();
    device.submit(frame);
    device.present();
  });
});

// ── Null 与 WebGL2 一致性 ─────────────────────────────────

describe('第七轮验收 — Null 与 WebGL2 绘制校验一致性', () => {
  test('索引 offset 对齐、负 baseVertex / firstInstance 等非法操作的错误码一致，且不发 GL 绘制 / 不计入 Null drawCalls', () => {
    const { gl, device } = makeDevice();
    const pipeline = makePipeline(device, { vertexBuffers: [VERTEX_STRIDE_16] });
    const vertexBuffer = device.createBuffer({ size: 64, usage: ['vertex'] });
    const indexBuffer = device.createBuffer({ size: 32, usage: ['index'] });
    const frame = device.beginFrame();
    const pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
    pass.setPipeline(pipeline);
    pass.setVertexBuffer(0, vertexBuffer);

    const nullDevice = makeNullDevice();
    const nullLayout = nullDevice.createBindGroupLayout({ entries: [] });
    const nullPipeline = nullDevice.createRenderPipeline({
      vertexShader: nullDevice.createShader({
        language: 'wgsl',
        stage: 'vertex',
        code: 'void main() {}',
        entryPoint: 'vs',
      }),
      fragmentShader: nullDevice.createShader({
        language: 'wgsl',
        stage: 'fragment',
        code: 'void main() {}',
        entryPoint: 'fs',
      }),
      bindGroupLayouts: [nullLayout],
      vertexBuffers: [VERTEX_STRIDE_16],
    });
    const nullGroup = nullDevice.createBindGroup({ layout: nullLayout, entries: [] });
    const nullVertex = nullDevice.createBuffer({ size: 64, usage: ['vertex'] });
    const nullIndex = nullDevice.createBuffer({ size: 32, usage: ['index'] });
    const nullFrame = nullDevice.beginFrame();
    const nullPass = nullFrame.beginPass({ targets: [nullDevice.getScreenRenderTarget().id] });
    nullPass.setPipeline(nullPipeline);
    nullPass.setBindGroup(0, nullGroup);
    nullPass.setVertexBuffer(0, nullVertex);

    // WebGL2 侧还需要一个空 layout 的 bind group 以匹配管线吗？此处 pipeline 未声明 layout，无需绑定。
    const record = (fn: () => unknown): string => {
      try {
        fn();
        return 'OK';
      } catch (error) {
        return error instanceof EngineError ? error.code : 'OTHER';
      }
    };

    const operations: ReadonlyArray<{
      readonly name: string;
      readonly webgl: () => unknown;
      readonly null: () => unknown;
    }> = [
      {
        name: 'uint16 奇数 offset',
        webgl: () => pass.setIndexBuffer(indexBuffer, 'uint16', 1),
        null: () => nullPass.setIndexBuffer(nullIndex, 'uint16', 1),
      },
      {
        name: 'uint32 非 4 倍 offset',
        webgl: () => pass.setIndexBuffer(indexBuffer, 'uint32', 2),
        null: () => nullPass.setIndexBuffer(nullIndex, 'uint32', 2),
      },
      {
        name: '负 baseVertex',
        webgl: () => {
          pass.setIndexBuffer(indexBuffer, 'uint16', 0);
          pass.drawIndexed(1, 1, 0, -1);
        },
        null: () => {
          nullPass.setIndexBuffer(nullIndex, 'uint16', 0);
          nullPass.drawIndexed(1, 1, 0, -1);
        },
      },
      {
        name: '负 firstInstance（draw）',
        webgl: () => pass.draw(1, 1, 0, -1),
        null: () => nullPass.draw(1, 1, 0, -1),
      },
      {
        name: '负 firstInstance（drawIndexed）',
        webgl: () => pass.drawIndexed(1, 1, 0, 0, -1),
        null: () => nullPass.drawIndexed(1, 1, 0, 0, -1),
      },
      {
        name: '负 firstVertex',
        webgl: () => pass.draw(1, 1, -1),
        null: () => nullPass.draw(1, 1, -1),
      },
      {
        name: '负 firstIndex',
        webgl: () => pass.drawIndexed(1, 1, -1),
        null: () => nullPass.drawIndexed(1, 1, -1),
      },
      {
        name: '负 instanceCount（draw）',
        webgl: () => pass.draw(1, -1),
        null: () => nullPass.draw(1, -1),
      },
      {
        name: '负 instanceCount（drawIndexed）',
        webgl: () => pass.drawIndexed(1, -1),
        null: () => nullPass.drawIndexed(1, -1),
      },
    ];

    const webglCodes: string[] = [];
    const nullCodes: string[] = [];
    for (const operation of operations) {
      gl.clearCalls();
      const webglCode = record(operation.webgl);
      const nullCode = record(operation.null);
      webglCodes.push(webglCode);
      nullCodes.push(nullCode);
      expect(webglCode, operation.name).toBe('INVALID_ARGUMENT');
      expect(nullCode, operation.name).toBe('INVALID_ARGUMENT');
      expect(
        gl.calls.some((call) =>
          ['drawArrays', 'drawArraysInstanced', 'drawElements', 'drawElementsInstanced'].includes(
            call.method,
          ),
        ),
        operation.name,
      ).toBe(false);
    }
    expect(webglCodes).toEqual(nullCodes);
    expect(nullDevice.getStats().drawCalls).toBe(0);

    frame.endPass();
    device.submit(frame);
    device.present();
    nullFrame.endPass();
    nullDevice.submit(nullFrame);
    nullDevice.present();
  });

  test('未绑定 pipeline / bind group / vertex buffer / index buffer 在零计数 draw 下同样报 INVALID_STATE（Null 与 WebGL2 一致）', () => {
    const { device } = makeDevice();
    const layout = createLayout(device, []);
    const pipeline = makePipeline(device, {
      bindGroupLayouts: [layout],
      vertexBuffers: [VERTEX_STRIDE_16],
    });
    const group = createGroup(device, { layout, entries: [] });
    const vertexBuffer = device.createBuffer({ size: 64, usage: ['vertex'] });
    const indexBuffer = device.createBuffer({ size: 16, usage: ['index'] });
    const frame = device.beginFrame();
    const pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });

    const nullDevice = makeNullDevice();
    const nullLayout = nullDevice.createBindGroupLayout({ entries: [] });
    const nullPipeline = makeNullPipeline(nullDevice, {
      bindGroupLayouts: [nullLayout],
      vertexBuffers: [VERTEX_STRIDE_16],
    });
    const nullGroup = nullDevice.createBindGroup({ layout: nullLayout, entries: [] });
    const nullVertex = nullDevice.createBuffer({ size: 64, usage: ['vertex'] });
    const nullIndex = nullDevice.createBuffer({ size: 16, usage: ['index'] });
    const nullFrame = nullDevice.beginFrame();
    const nullPass = nullFrame.beginPass({ targets: [nullDevice.getScreenRenderTarget().id] });

    const both = (webglFn: () => unknown, nullFn: () => unknown): void => {
      expectEngineError(webglFn, 'INVALID_STATE');
      expectEngineError(nullFn, 'INVALID_STATE');
    };

    // 缺 pipeline（零计数也一样）。
    both(() => pass.draw(0), () => nullPass.draw(0));
    both(() => pass.drawIndexed(0), () => nullPass.drawIndexed(0));

    pass.setPipeline(pipeline);
    nullPass.setPipeline(nullPipeline);
    // 缺 bind group 槽位 0。
    both(() => pass.draw(0), () => nullPass.draw(0));
    pass.setBindGroup(0, group);
    nullPass.setBindGroup(0, nullGroup);
    // 缺 vertex buffer 槽位 0。
    both(() => pass.draw(0), () => nullPass.draw(0));
    pass.setVertexBuffer(0, vertexBuffer);
    nullPass.setVertexBuffer(0, nullVertex);
    // 缺 index buffer。
    both(() => pass.drawIndexed(0), () => nullPass.drawIndexed(0));
    pass.setIndexBuffer(indexBuffer, 'uint16');
    nullPass.setIndexBuffer(nullIndex, 'uint16');
    // 全部齐全后零计数通过。
    expect(() => pass.draw(0)).not.toThrow();
    expect(() => pass.drawIndexed(0)).not.toThrow();
    expect(() => nullPass.draw(0)).not.toThrow();
    expect(() => nullPass.drawIndexed(0)).not.toThrow();

    frame.endPass();
    device.submit(frame);
    device.present();
    nullFrame.endPass();
    nullDevice.submit(nullFrame);
    nullDevice.present();
  });
});

// ── ADR-0019 §7：BindGroup draw 时解析 ────────────────────

describe('第七轮验收 — ADR-0019 §7 BindGroup draw 时解析', () => {
  test('多 BindGroup、多 UBO、多纹理/采样器与跨组 sampler：bindingPoint / textureUnit 分配与绑定调用一致', () => {
    const { gl, device } = makeDevice({ uniformBlockDataSize: 64 });
    const layout0 = createLayout(device, [
      { binding: 0, visibility: ['vertex', 'fragment'], kind: 'uniform-buffer' },
      { binding: 1, visibility: ['fragment'], kind: 'uniform-buffer' },
      { binding: 2, visibility: ['vertex', 'fragment'], kind: 'texture' },
      { binding: 3, visibility: ['fragment'], kind: 'sampler' },
      { binding: 4, visibility: ['fragment'], kind: 'texture' },
    ]);
    const layout1 = createLayout(device, [
      { binding: 0, visibility: ['fragment'], kind: 'uniform-buffer' },
      { binding: 1, visibility: ['fragment'], kind: 'texture' },
      { binding: 2, visibility: ['fragment'], kind: 'sampler' },
      { binding: 3, visibility: ['fragment'], kind: 'sampler' },
    ]);
    const pipeline = makePipeline(device, {
      bindGroupLayouts: [layout0, layout1],
      vertexMeta: {
        uniformBlocks: [{ group: 0, binding: 0, glslName: 'Shared' }],
        textures: [
          { kind: 'sampled-texture', glslName: 'v_tex', texture: { group: 0, binding: 2 } },
        ],
      },
      fragmentMeta: {
        uniformBlocks: [
          { group: 0, binding: 0, glslName: 'Shared' },
          { group: 0, binding: 1, glslName: 'Mat' },
          { group: 1, binding: 0, glslName: 'Extra' },
        ],
        textures: [
          {
            kind: 'sampled-texture',
            glslName: 'v_tex',
            texture: { group: 0, binding: 2 },
            sampler: { group: 0, binding: 3 },
          },
          {
            kind: 'sampled-texture',
            glslName: 'u_tex',
            texture: { group: 1, binding: 1 },
            sampler: { group: 1, binding: 2 },
          },
          {
            kind: 'sampled-texture',
            glslName: 'w_tex',
            texture: { group: 0, binding: 4 },
            sampler: { group: 1, binding: 3 },
          },
        ],
      },
    });

    const bufferMark = gl.createdHandles.length;
    const uboA = device.createBuffer({ size: 1024, usage: ['uniform'] });
    const uboB = device.createBuffer({ size: 1024, usage: ['uniform'] });
    const uboC = device.createBuffer({ size: 1024, usage: ['uniform'] });
    const [glUboA, glUboB, glUboC] = createdSince(gl, bufferMark, 'buffer');

    const textureMark = gl.createdHandles.length;
    const texA = device.createTexture({ width: 2, height: 2, format: 'RGBA8' });
    const texB = device.createTexture({ width: 2, height: 2, format: 'RGBA8' });
    const texC = device.createTexture({ width: 2, height: 2, format: 'RGBA8' });
    const [glTexA, glTexB, glTexC] = createdSince(gl, textureMark, 'texture');

    const samplerMark = gl.createdHandles.length;
    const sampler0 = device.createSampler({});
    const sampler1 = device.createSampler({});
    const sampler2 = device.createSampler({});
    const [glSampler0, glSampler1, glSampler2] = createdSince(gl, samplerMark, 'sampler');

    const group0 = createGroup(device, {
      layout: layout0,
      entries: [
        { binding: 0, buffer: uboA, offsetBytes: 0, sizeBytes: 64 },
        { binding: 1, buffer: uboB, offsetBytes: 256, sizeBytes: 128 },
        { binding: 2, texture: texA },
        { binding: 3, sampler: sampler0 },
        { binding: 4, texture: texC },
      ],
    });
    const group1 = createGroup(device, {
      layout: layout1,
      entries: [
        { binding: 0, buffer: uboC, offsetBytes: 256, sizeBytes: 64 },
        { binding: 1, texture: texB },
        { binding: 2, sampler: sampler1 },
        { binding: 3, sampler: sampler2 },
      ],
    });

    const frame = device.beginFrame();
    const pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group0);
    pass.setBindGroup(1, group1);
    gl.clearCalls();
    pass.draw(3);

    expect(callsOf(gl, 'bindBufferRange')).toEqual([
      { method: 'bindBufferRange', args: [UNIFORM_BUFFER, 0, glUboA, 0, 64] },
      { method: 'bindBufferRange', args: [UNIFORM_BUFFER, 1, glUboB, 256, 128] },
      { method: 'bindBufferRange', args: [UNIFORM_BUFFER, 2, glUboC, 256, 64] },
    ]);
    // 同一纹理 (group 0, binding 2) 在 vertex 阶段无 sampler、fragment 阶段用 sampler0：
    // WebGL2 每个 unit 只有一个 sampler 状态，必须拆成两个 unit——vertex unit 显式
    // bindSampler(0, null) 使用纹理自身采样参数，fragment unit 绑定 sampler0。
    expect(
      gl.calls.filter((call) =>
        ['activeTexture', 'bindTexture', 'bindSampler'].includes(call.method),
      ),
    ).toEqual([
      { method: 'activeTexture', args: [TEXTURE0] },
      { method: 'bindTexture', args: [TEXTURE_2D, glTexA] },
      { method: 'bindSampler', args: [0, null] },
      { method: 'activeTexture', args: [TEXTURE0 + 1] },
      { method: 'bindTexture', args: [TEXTURE_2D, glTexA] },
      { method: 'bindSampler', args: [1, glSampler0] },
      { method: 'activeTexture', args: [TEXTURE0 + 2] },
      { method: 'bindTexture', args: [TEXTURE_2D, glTexB] },
      { method: 'bindSampler', args: [2, glSampler1] },
      { method: 'activeTexture', args: [TEXTURE0 + 3] },
      { method: 'bindTexture', args: [TEXTURE_2D, glTexC] },
      { method: 'bindSampler', args: [3, glSampler2] },
    ]);
    expect(callsOf(gl, 'drawArrays')).toHaveLength(1);

    frame.endPass();
    device.submit(frame);
    device.present();
  });

  test('UBO 绑定范围边界：sizeBytes 正好等于 DATA_SIZE 通过、小于则 draw(3)/draw(0) 都报 INVALID_ARGUMENT，省略时用剩余长度', () => {
    const { gl, device } = makeDevice({ uniformBlockDataSize: 64 });
    const layout = createLayout(device, [
      { binding: 0, visibility: ['fragment'], kind: 'uniform-buffer' },
    ]);
    const pipeline = makePipeline(device, {
      bindGroupLayouts: [layout],
      fragmentMeta: {
        uniformBlocks: [{ group: 0, binding: 0, glslName: 'Globals' }],
        textures: [],
      },
    });
    const bufferMark = gl.createdHandles.length;
    const buffer = device.createBuffer({ size: 512, usage: ['uniform'] });
    const glBuffer = createdSince(gl, bufferMark, 'buffer')[0];
    const exactGroup = createGroup(device, {
      layout,
      entries: [{ binding: 0, buffer, offsetBytes: 256, sizeBytes: 64 }],
    });
    const smallGroup = createGroup(device, {
      layout,
      entries: [{ binding: 0, buffer, offsetBytes: 0, sizeBytes: 63 }],
    });
    const omittedGroup = createGroup(device, {
      layout,
      entries: [{ binding: 0, buffer, offsetBytes: 256 }],
    });

    const frame = device.beginFrame();
    const pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
    pass.setPipeline(pipeline);

    pass.setBindGroup(0, exactGroup);
    gl.clearCalls();
    pass.draw(3);
    expect(callsOf(gl, 'bindBufferRange')).toEqual([
      { method: 'bindBufferRange', args: [UNIFORM_BUFFER, 0, glBuffer, 256, 64] },
    ]);
    expect(callsOf(gl, 'drawArrays')).toHaveLength(1);

    pass.setBindGroup(0, smallGroup);
    gl.clearCalls();
    expectEngineError(() => pass.draw(3), 'INVALID_ARGUMENT');
    expect(callsExceptContextLoss(gl)).toEqual([]);
    gl.clearCalls();
    expectEngineError(() => pass.draw(0), 'INVALID_ARGUMENT');
    expect(callsExceptContextLoss(gl)).toEqual([]);

    pass.setBindGroup(0, omittedGroup);
    gl.clearCalls();
    pass.draw(3);
    expect(callsOf(gl, 'bindBufferRange')).toEqual([
      { method: 'bindBufferRange', args: [UNIFORM_BUFFER, 0, glBuffer, 256, 256] },
    ]);
    expect(callsOf(gl, 'drawArrays')).toHaveLength(1);

    frame.endPass();
    device.submit(frame);
    device.present();
  });

  test('管线创建阶段拒绝 layout 与 ShaderBindingMeta 不一致（layout kind / sampler kind / visibility / group 越界）并释放 program', () => {
    const { gl, device } = makeDevice({ uniformBlockDataSize: 64 });
    const cases: Array<{
      readonly label: string;
      readonly layoutEntries: BindGroupLayoutDesc['entries'];
      readonly fragmentMeta: ShaderBindingMeta;
      readonly vertexMeta?: ShaderBindingMeta;
    }> = [
      {
        label: 'sampled-texture 指向 sampler layout',
        layoutEntries: [{ binding: 0, visibility: ['fragment'], kind: 'sampler' }],
        fragmentMeta: {
          uniformBlocks: [],
          textures: [
            { kind: 'sampled-texture', glslName: 'u_tex', texture: { group: 0, binding: 0 } },
          ],
        },
      },
      {
        label: 'sampler 位置指向 texture layout',
        layoutEntries: [
          { binding: 0, visibility: ['fragment'], kind: 'texture' },
          { binding: 1, visibility: ['fragment'], kind: 'texture' },
        ],
        fragmentMeta: {
          uniformBlocks: [],
          textures: [
            {
              kind: 'sampled-texture',
              glslName: 'u_tex',
              texture: { group: 0, binding: 0 },
              sampler: { group: 0, binding: 1 },
            },
          ],
        },
      },
      {
        label: 'visibility 不覆盖使用阶段',
        layoutEntries: [{ binding: 0, visibility: ['fragment'], kind: 'texture' }],
        vertexMeta: {
          uniformBlocks: [],
          textures: [
            { kind: 'sampled-texture', glslName: 'v_tex', texture: { group: 0, binding: 0 } },
          ],
        },
        fragmentMeta: emptyMeta(),
      },
      {
        label: 'meta group 超出 bindGroupLayouts 槽位',
        layoutEntries: [{ binding: 0, visibility: ['fragment'], kind: 'texture' }],
        fragmentMeta: {
          uniformBlocks: [],
          textures: [
            { kind: 'sampled-texture', glslName: 'u_tex', texture: { group: 1, binding: 0 } },
          ],
        },
      },
    ];

    for (const item of cases) {
      const layout = createLayout(device, item.layoutEntries);
      gl.clearCalls();
      expectEngineError(
        () =>
          makePipeline(device, {
            bindGroupLayouts: [layout],
            ...(item.vertexMeta === undefined ? {} : { vertexMeta: item.vertexMeta }),
            fragmentMeta: item.fragmentMeta,
          }),
        'INVALID_ARGUMENT',
      );
      expect(callsOf(gl, 'deleteProgram'), item.label).toHaveLength(1);
    }
  });

  test('多 Pass 同帧：Pass A 写目标后 Pass B 采样其 colorTexture；resize 后同一 BindGroup 绑定新 GL 纹理；destroy 后 RenderGraph 提前 NOT_FOUND', () => {
    const { gl, device } = makeDevice({ width: 200, height: 100 });
    const markTarget = gl.createdHandles.length;
    const targetA = device.createRenderTarget({ width: 16, height: 8, colorFormat: 'RGBA8' });
    const colorHandle = targetA.colorTexture;
    if (colorHandle === null) throw new Error('离屏目标应有 colorTexture');
    const [fboA, firstColorGL] = [
      createdSince(gl, markTarget, 'framebuffer')[0],
      createdSince(gl, markTarget, 'texture')[0],
    ];

    // Pass A 写目标 A 的管线（不使用 A.colorTexture，避免反馈回路）。
    const writePipeline = makePipeline(device, { vertexBuffers: [VERTEX_STRIDE_16] });
    const vertexBuffer = device.createBuffer({ size: 64, usage: ['vertex'] });
    // Pass B 采样 A.colorTexture 的管线。
    const sampleLayout = createLayout(device, [
      { binding: 0, visibility: ['fragment'], kind: 'texture' },
    ]);
    const samplePipeline = makePipeline(device, {
      bindGroupLayouts: [sampleLayout],
      fragmentMeta: {
        uniformBlocks: [],
        textures: [
          { kind: 'sampled-texture', glslName: 'u_src', texture: { group: 0, binding: 0 } },
        ],
      },
    });
    const sampleGroup = createGroup(device, {
      layout: sampleLayout,
      entries: [{ binding: 0, texture: colorHandle }],
    });

    const graph = new RenderGraph()
      .addPass({
        name: 'write',
        target: targetA,
        inputs: [],
        clearColor: [0.1, 0.2, 0.3, 1],
        execute(context) {
          context.passEncoder.setPipeline(writePipeline);
          context.passEncoder.setVertexBuffer(0, vertexBuffer);
          context.passEncoder.draw(3);
        },
      })
      .addPass({
        name: 'sample',
        target: device.getScreenRenderTarget(),
        inputs: [targetA],
        execute(context) {
          context.passEncoder.setPipeline(samplePipeline);
          context.passEncoder.setBindGroup(0, sampleGroup);
          context.passEncoder.draw(3);
        },
      });

    gl.clearCalls();
    const report = graph.execute(device);
    expect(report.executed).toEqual(['write', 'sample']);
    expect(callsOf(gl, 'bindFramebuffer').map((call) => call.args)).toEqual([
      [FRAMEBUFFER, fboA],
      [FRAMEBUFFER, null],
    ]);
    expect(callsOf(gl, 'bindTexture')).toEqual([
      { method: 'bindTexture', args: [TEXTURE_2D, firstColorGL] },
    ]);
    expect(callsOf(gl, 'activeTexture')).toEqual([
      { method: 'activeTexture', args: [TEXTURE0] },
    ]);
    expect(callsOf(gl, 'bindSampler')).toEqual([{ method: 'bindSampler', args: [0, null] }]);
    expect(callsOf(gl, 'drawArrays')).toHaveLength(2);
    expect(callsOf(gl, 'clear')).toEqual([
      { method: 'clear', args: [COLOR_BUFFER_BIT] },
    ]);

    // resize：句柄稳定，同一 BindGroup 不重建；新帧写入新 FBO 并采样新 GL 纹理。
    const markResize = gl.createdHandles.length;
    targetA.resize(32, 16);
    expect(targetA.colorTexture).toBe(colorHandle);
    const fboA2 = createdSince(gl, markResize, 'framebuffer')[0];
    const secondColorGL = createdSince(gl, markResize, 'texture')[0];
    expect(secondColorGL).not.toBe(firstColorGL);

    gl.clearCalls();
    const report2 = graph.execute(device);
    expect(report2.executed).toEqual(['write', 'sample']);
    expect(callsOf(gl, 'bindFramebuffer').map((call) => call.args)).toEqual([
      [FRAMEBUFFER, fboA2],
      [FRAMEBUFFER, null],
    ]);
    expect(callsOf(gl, 'bindTexture')).toEqual([
      { method: 'bindTexture', args: [TEXTURE_2D, secondColorGL] },
    ]);

    // destroy 后：采样 input 在 compile 阶段报 NOT_FOUND，execute 不开启帧、不发 GL 命令。
    targetA.destroy();
    const sampleOnly = new RenderGraph().addPass({
      name: 'sample-only',
      target: device.getScreenRenderTarget(),
      inputs: [targetA],
      execute() {},
    });
    const compileError = expectEngineError(() => sampleOnly.compile(device), 'NOT_FOUND');
    expect(compileError.message).toContain('sample-only');
    expect(compileError.message).toContain('input');

    gl.clearCalls();
    expectEngineError(() => sampleOnly.execute(device), 'NOT_FOUND');
    expect(callsExceptContextLoss(gl)).toEqual([]);
    // 失败没有留下未关闭的帧，仍可立刻 beginFrame。
    const recovery = device.beginFrame();
    device.abortFrame(recovery);
  });

  test('BindGroup 引用资源 destroy 后零计数 draw 仍报 NOT_FOUND；setVertexBuffer 后 destroy 顶点缓冲 draw 报 NOT_FOUND', () => {
    // BindGroup UBO destroy + draw(0)
    {
      const { gl, device } = makeDevice({ uniformBlockDataSize: 64 });
      const layout = createLayout(device, [
        { binding: 0, visibility: ['fragment'], kind: 'uniform-buffer' },
      ]);
      const pipeline = makePipeline(device, {
        bindGroupLayouts: [layout],
        fragmentMeta: {
          uniformBlocks: [{ group: 0, binding: 0, glslName: 'Globals' }],
          textures: [],
        },
      });
      const buffer = device.createBuffer({ size: 128, usage: ['uniform'] });
      const group = createGroup(device, {
        layout,
        entries: [{ binding: 0, buffer, offsetBytes: 0, sizeBytes: 64 }],
      });
      device.destroy(buffer);
      const frame = device.beginFrame();
      const pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, group);
      gl.clearCalls();
      expectEngineError(() => pass.draw(0), 'NOT_FOUND');
      expect(callsExceptContextLoss(gl)).toEqual([]);
      frame.endPass();
      device.submit(frame);
      device.present();
    }

    // 顶点缓冲 destroy + draw
    {
      const { gl, device } = makeDevice();
      const pipeline = makePipeline(device, { vertexBuffers: [VERTEX_STRIDE_16] });
      const vertexBuffer = device.createBuffer({ size: 64, usage: ['vertex'] });
      const frame = device.beginFrame();
      const pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
      pass.setPipeline(pipeline);
      pass.setVertexBuffer(0, vertexBuffer);
      device.destroy(vertexBuffer);
      gl.clearCalls();
      expectEngineError(() => pass.draw(1), 'NOT_FOUND');
      expect(callsExceptContextLoss(gl)).toEqual([]);
      frame.endPass();
      device.submit(frame);
      device.present();
    }
  });

  test('切换管线后无 sampler 的纹理必须显式 bindSampler(unit, null)，不得遗留上一管线的 sampler', () => {
    const { gl, device } = makeDevice();
    const layout = createLayout(device, [
      { binding: 0, visibility: ['fragment'], kind: 'texture' },
      { binding: 1, visibility: ['fragment'], kind: 'sampler' },
    ]);
    const pipelineWithSampler = makePipeline(device, {
      bindGroupLayouts: [layout],
      fragmentMeta: {
        uniformBlocks: [],
        textures: [
          {
            kind: 'sampled-texture',
            glslName: 'u_tex',
            texture: { group: 0, binding: 0 },
            sampler: { group: 0, binding: 1 },
          },
        ],
      },
    });
    const pipelineNoSampler = makePipeline(device, {
      bindGroupLayouts: [layout],
      fragmentMeta: {
        uniformBlocks: [],
        textures: [
          { kind: 'sampled-texture', glslName: 'u_tex', texture: { group: 0, binding: 0 } },
        ],
      },
    });
    const textureMark = gl.createdHandles.length;
    const texture = device.createTexture({ width: 2, height: 2, format: 'RGBA8' });
    const glTexture = createdSince(gl, textureMark, 'texture')[0];
    const samplerMark = gl.createdHandles.length;
    const sampler = device.createSampler({});
    const glSampler = createdSince(gl, samplerMark, 'sampler')[0];
    const group = createGroup(device, {
      layout,
      entries: [
        { binding: 0, texture },
        { binding: 1, sampler },
      ],
    });

    const frame = device.beginFrame();
    const pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
    pass.setPipeline(pipelineWithSampler);
    pass.setBindGroup(0, group);
    gl.clearCalls();
    pass.draw(3);
    expect(callsOf(gl, 'bindTexture')).toEqual([
      { method: 'bindTexture', args: [TEXTURE_2D, glTexture] },
    ]);
    expect(callsOf(gl, 'bindSampler')).toEqual([
      { method: 'bindSampler', args: [0, glSampler] },
    ]);

    // 同一 layout 句柄、同一 BindGroup，仅切换管线：新管线 meta 不含 sampler。
    pass.setPipeline(pipelineNoSampler);
    gl.clearCalls();
    pass.draw(3);
    expect(callsOf(gl, 'bindTexture')).toEqual([
      { method: 'bindTexture', args: [TEXTURE_2D, glTexture] },
    ]);
    expect(callsOf(gl, 'bindSampler')).toEqual([{ method: 'bindSampler', args: [0, null] }]);

    frame.endPass();
    device.submit(frame);
    device.present();
  });
});

// ── ADR-0019 §8：帧状态机 ─────────────────────────────────

describe('第七轮验收 — ADR-0019 §8 帧状态机边界', () => {
  test('已提交帧不可 abortFrame；present 后可开新帧；旧 encoder 在下一帧 submit / abortFrame 被拒绝且不破坏新帧', () => {
    const { device } = makeDevice();
    const screen = device.getScreenRenderTarget();

    const frame1 = device.beginFrame();
    frame1.beginPass({ targets: [screen.id] });
    frame1.endPass();
    device.submit(frame1);

    // 已提交未 present：abortFrame 拒绝，beginFrame 拒绝。
    expectEngineError(() => device.abortFrame(frame1), 'INVALID_STATE');
    expectEngineError(() => device.beginFrame(), 'INVALID_STATE');
    device.present();
    // present 后重复 present / abort 都拒绝。
    expectEngineError(() => device.present(), 'INVALID_STATE');
    expectEngineError(() => device.abortFrame(frame1), 'INVALID_STATE');

    // 下一帧打开后，旧 encoder 的 submit / abortFrame / beginPass 都被拒绝且不影响新帧。
    const frame2 = device.beginFrame();
    expectEngineError(() => device.submit(frame1), 'INVALID_STATE');
    expectEngineError(() => device.abortFrame(frame1), 'INVALID_STATE');
    expectEngineError(() => frame1.beginPass({ targets: [screen.id] }), 'INVALID_STATE');
    frame2.beginPass({ targets: [screen.id] });
    frame2.endPass();
    device.submit(frame2);
    device.present();

    // abort 后的 encoder 也不可再 endPass / beginPass / submit。
    const frame3 = device.beginFrame();
    device.abortFrame(frame3);
    expectEngineError(() => frame3.endPass(), 'INVALID_STATE');
    expectEngineError(() => frame3.beginPass({ targets: [screen.id] }), 'INVALID_STATE');
    expectEngineError(() => device.submit(frame3), 'INVALID_STATE');
    const frame4 = device.beginFrame();
    frame4.beginPass({ targets: [screen.id] });
    frame4.endPass();
    device.submit(frame4);
    device.present();
  });

  test('context loss 后帧接口与 PassEncoder 指令 INVALID_STATE，destroy 清理句柄表不发 GL delete', () => {
    const { gl, device } = makeDevice();
    const pipeline = makePipeline(device, { vertexBuffers: [VERTEX_STRIDE_16] });
    const vertexBuffer = device.createBuffer({ size: 64, usage: ['vertex'] });
    const indexBuffer = device.createBuffer({ size: 16, usage: ['index'] });
    const screen = device.getScreenRenderTarget();

    const frame = device.beginFrame();
    const pass = frame.beginPass({ targets: [screen.id] });
    pass.setPipeline(pipeline);
    pass.setVertexBuffer(0, vertexBuffer);
    pass.setIndexBuffer(indexBuffer, 'uint16');

    gl.setContextLost(true);
    gl.clearCalls();
    expectEngineError(() => pass.setViewport(0, 0, 1, 1), 'INVALID_STATE');
    expectEngineError(() => pass.draw(0), 'INVALID_STATE');
    expectEngineError(() => pass.drawIndexed(0), 'INVALID_STATE');
    expectEngineError(() => frame.beginPass({ targets: [screen.id] }), 'INVALID_STATE');
    expectEngineError(() => frame.endPass(), 'INVALID_STATE');
    expectEngineError(() => device.beginFrame(), 'INVALID_STATE');
    expectEngineError(() => device.submit(frame), 'INVALID_STATE');
    expectEngineError(() => device.present(), 'INVALID_STATE');
    expectEngineError(() => device.abortFrame(frame), 'INVALID_STATE');

    // destroy 仍可清理句柄表且不调用 GL delete；重复 destroy 报 NOT_FOUND。
    device.destroy(vertexBuffer);
    device.destroy(indexBuffer);
    device.destroy(pipeline);
    expect(callsOf(gl, 'deleteBuffer')).toHaveLength(0);
    expect(callsOf(gl, 'deleteProgram')).toHaveLength(0);
    expectEngineError(() => device.destroy(vertexBuffer), 'NOT_FOUND');
  });
});

// ── RenderGraph inputs 校验（WebGL2 设备 + 补充边界） ─────

describe('第七轮验收 — RenderGraph inputs 校验与执行', () => {
  test('WebGL2 设备：已销毁 input / 跨设备 target / 伪造对象在 compile 与 execute 均 NOT_FOUND；失败不开启帧、不发 GL 命令', () => {
    const { gl, device } = makeDevice();
    const screen = device.getScreenRenderTarget();

    // 已销毁 input。
    const deadInput = device.createRenderTarget({ width: 4, height: 4, colorFormat: 'RGBA8' });
    deadInput.destroy();
    const deadInputGraph = new RenderGraph().addPass({
      name: 'dead-input',
      target: screen,
      inputs: [deadInput],
      execute() {},
    });
    const inputError = expectEngineError(() => deadInputGraph.compile(device), 'NOT_FOUND');
    expect(inputError.message).toContain('input');
    expect(inputError.message).toContain('dead-input');

    gl.clearCalls();
    expectEngineError(() => deadInputGraph.execute(device), 'NOT_FOUND');
    expect(callsExceptContextLoss(gl)).toEqual([]);
    // 失败没有留下打开的帧。
    const probeFrame = device.beginFrame();
    device.abortFrame(probeFrame);

    // 跨设备 target。
    const otherGl = new FakeWebGL2Context({
      drawingBufferWidth: 10,
      drawingBufferHeight: 10,
      uniformBlockDataSize: 64,
    });
    const otherDevice = new WebGL2GraphicsDevice(otherGl);
    const foreignTarget = otherDevice.createRenderTarget({
      width: 4,
      height: 4,
      colorFormat: 'RGBA8',
    });
    const foreignGraph = new RenderGraph().addPass({
      name: 'foreign-target',
      target: foreignTarget,
      inputs: [],
      execute() {},
    });
    expectEngineError(() => foreignGraph.compile(device), 'NOT_FOUND');

    // 伪造对象冒用当前设备存活目标 id。
    const forged = { id: screen.id, destroyed: false } as unknown as RenderTarget;
    const forgedGraph = new RenderGraph().addPass({
      name: 'forged-target',
      target: forged,
      inputs: [],
      execute() {},
    });
    expectEngineError(() => forgedGraph.compile(device), 'NOT_FOUND');
  });

  test('addPass 的 target/input 重叠校验对 disabled Pass 同样生效；disabled Pass 跳过归属/存活校验且不阻塞执行', () => {
    const { device } = makeDevice();
    const screen = device.getScreenRenderTarget();
    expectEngineError(
      () =>
        new RenderGraph().addPass({
          name: 'disabled-overlap',
          target: screen,
          inputs: [screen],
          enabled: false,
          execute() {},
        }),
      'INVALID_ARGUMENT',
    );

    const deadDisabledTarget = device.createRenderTarget({
      width: 4,
      height: 4,
      colorFormat: 'RGBA8',
    });
    deadDisabledTarget.destroy();
    const eventCount: string[] = [];
    const graph = new RenderGraph()
      .addPass({
        name: 'disabled',
        target: deadDisabledTarget,
        inputs: [],
        enabled: false,
        execute() {
          eventCount.push('disabled');
        },
      })
      .addPass({
        name: 'live',
        target: screen,
        inputs: [],
        execute() {
          eventCount.push('live');
        },
      });
    const report = graph.execute(device);
    expect(report.executed).toEqual(['live']);
    expect(report.skipped).toEqual(['disabled']);
    expect(eventCount).toEqual(['live']);
  });

  test('RenderGraph.execute 在 Pass 抛错且 context 丢失时仍应收尾并继续抛出原错误', () => {
    const { gl, device } = makeDevice();
    const original = new Error('original render failure');
    const graph = new RenderGraph().addPass({
      name: 'lose-context-then-throw',
      target: device.getScreenRenderTarget(),
      inputs: [],
      execute() {
        // Pass 执行中发生 context loss，随后业务自身抛错。
        // ADR-0017 §2：失败路径必须在 finally 结束 Pass、尽力 abort 帧，然后继续抛出原错误。
        gl.setContextLost(true);
        throw original;
      },
    });

    let caught: unknown;
    try {
      graph.execute(device);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBe(original);
  });
});

// ── Engine 渲染回调 ───────────────────────────────────────

describe('第七轮验收 — Engine 渲染回调边界', () => {
  test('多帧 + 帧间隔钳制：renderer 与 frame 事件收到一致的 frame / timeMs / deltaMs，顺序仍为 fixed → frame 任务 → renderer → frame 事件', () => {
    const platform = new HeadlessPlatform({ frameDeltaMs: 50 });
    const log: string[] = [];
    const contexts: EngineRenderContext[] = [];
    const frameEvents: Array<{ readonly frame: number; readonly timeMs: number; readonly deltaMs: number }> = [];

    const engine = new Engine({
      platform,
      logSink: { write(): void {} },
      loop: { fixedStepMs: 10, maxFrameDeltaMs: 20 },
      renderer: {
        render(context) {
          contexts.push(context);
          log.push(`render:${context.frame}`);
        },
      },
    });
    engine.scheduler.add(
      () => {
        log.push('fixed');
      },
      { phase: 'fixed', name: 'verify-fixed', priority: 0 },
    );
    engine.scheduler.add(
      () => {
        log.push('frame-task');
      },
      { phase: 'frame', name: 'verify-frame', priority: -100 },
    );
    engine.events.on('frame', (event) => {
      frameEvents.push({ frame: event.frame, timeMs: event.timeMs, deltaMs: event.deltaMs });
      log.push(`event:${event.frame}`);
    });

    engine.start();
    platform.pump(3);

    expect(contexts.map((context) => ({
      frame: context.frame,
      timeMs: context.timeMs,
      deltaMs: context.deltaMs,
    }))).toEqual([
      { frame: 1, timeMs: 0, deltaMs: 0 },
      { frame: 2, timeMs: 20, deltaMs: 20 },
      { frame: 3, timeMs: 40, deltaMs: 20 },
    ]);
    expect(contexts.every((context) => context.platform === platform)).toBe(true);
    expect(frameEvents).toEqual([
      { frame: 1, timeMs: 0, deltaMs: 0 },
      { frame: 2, timeMs: 20, deltaMs: 20 },
      { frame: 3, timeMs: 40, deltaMs: 20 },
    ]);
    // 每帧 delta 钳制为 20ms → 2 次固定步（10ms），固定任务在 frame 任务与 renderer 之前。
    expect(log).toEqual([
      'frame-task',
      'render:1',
      'event:1',
      'fixed',
      'fixed',
      'frame-task',
      'render:2',
      'event:2',
      'fixed',
      'fixed',
      'frame-task',
      'render:3',
      'event:3',
    ]);
    expect(engine.loop.stats.fixedSteps).toBe(4);
    expect(engine.loop.stats.timeMs).toBe(40);
    expect(engine.loop.stats.lastFrameMs).toBe(20);

    engine.dispose();
  });

  test('EngineError 作为渲染异常：运行帧暂停并保留错误码，step() 原样重抛；paused step 抛错后仍保持 paused 且可恢复', () => {
    // 运行帧路径（onFrame）
    {
      const platform = new HeadlessPlatform({ frameDeltaMs: 10 });
      const original = new EngineError('CAPABILITY_UNAVAILABLE', 'render cap', { hint: '降级路径' });
      let shouldThrow = true;
      const engine = new Engine({
        platform,
        logSink: { write(): void {} },
        loop: { fixedStepMs: 10 },
        renderer: {
          render() {
            if (shouldThrow) throw original;
          },
        },
      });
      const errors: EngineError[] = [];
      let frameEvents = 0;
      engine.events.on('error', (event) => errors.push(event.error));
      engine.events.on('frame', () => {
        frameEvents += 1;
      });

      engine.start();
      platform.pump(1);
      expect(errors).toEqual([original]);
      expect(errors[0]).toBe(original);
      expect(engine.state).toBe('paused');
      expect(frameEvents).toBe(0);

      // paused 后平台 pump 不再推进。
      platform.pump(1);
      expect(errors).toHaveLength(1);

      shouldThrow = false;
      engine.resume();
      platform.pump(1);
      expect(engine.state).toBe('running');
      expect(frameEvents).toBe(1);
      engine.dispose();
    }

    // paused 状态下 step() 抛错
    {
      const platform = new HeadlessPlatform({ frameDeltaMs: 10 });
      const original = new EngineError('NOT_FOUND', 'render step', { hint: '检查资源' });
      let shouldThrow = true;
      const engine = new Engine({
        platform,
        logSink: { write(): void {} },
        loop: { fixedStepMs: 10 },
        renderer: {
          render() {
            if (shouldThrow) throw original;
          },
        },
      });
      const errors: EngineError[] = [];
      let frameEvents = 0;
      engine.events.on('error', (event) => errors.push(event.error));
      engine.events.on('frame', () => {
        frameEvents += 1;
      });

      engine.start();
      engine.pause();
      let caught: unknown;
      try {
        engine.step(0);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBe(original);
      expect(errors).toEqual([original]);
      expect(engine.state).toBe('paused');
      expect(frameEvents).toBe(0);
      // loop.tick 在本帧已完成，帧数已推进，但 frame 事件被跳过。
      expect(engine.loop.frameCount).toBe(1);

      shouldThrow = false;
      engine.step(10);
      expect(engine.state).toBe('paused');
      expect(frameEvents).toBe(1);
      expect(engine.loop.frameCount).toBe(2);
      engine.dispose();
    }
  });
});

// ── Null draw 时资源存活与零计数统计（G2c 加固） ─────────────

describe('第七轮验收 — Null draw 时 BindGroup 存活与零计数统计', () => {
  test('Null 的 draw 在 BindGroup 或其 Buffer / Texture / Sampler / 目标颜色纹理 destroy 后报 NOT_FOUND', () => {
    interface Fixture {
      readonly device: NullGraphicsDevice;
      readonly group: BindGroupHandle;
      readonly buffer: ReturnType<NullGraphicsDevice['createBuffer']>;
      readonly texture: ReturnType<NullGraphicsDevice['createTexture']>;
      readonly sampler: ReturnType<NullGraphicsDevice['createSampler']>;
      readonly target: RenderTarget;
      readonly pipeline: PipelineHandle;
    }
    const setup = (withTargetTexture: boolean): Fixture => {
      const device = makeNullDevice();
      const layout = device.createBindGroupLayout({
        entries: [
          { binding: 0, visibility: ['vertex'], kind: 'uniform-buffer' },
          { binding: 1, visibility: ['fragment'], kind: 'texture' },
          { binding: 2, visibility: ['fragment'], kind: 'sampler' },
        ],
      });
      const buffer = device.createBuffer({ size: 16, usage: ['uniform'] });
      const target = device.createRenderTarget({ width: 4, height: 4, colorFormat: 'RGBA8' });
      const texture = withTargetTexture
        ? (target.colorTexture as Fixture['texture'])
        : device.createTexture({ width: 4, height: 4, format: 'RGBA8' });
      const sampler = device.createSampler({ filter: 'linear', wrap: 'clamp-to-edge' });
      const group = device.createBindGroup({
        layout,
        entries: [
          { binding: 0, buffer },
          { binding: 1, texture },
          { binding: 2, sampler },
        ],
      });
      const pipeline = makeNullPipeline(device, { bindGroupLayouts: [layout] });
      return { device, group, buffer, texture, sampler, target, pipeline };
    };
    const drawOnce = (fixture: Fixture): void => {
      const { device, group, pipeline } = fixture;
      const frame = device.beginFrame();
      try {
        const pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
        try {
          pass.setPipeline(pipeline);
          pass.setBindGroup(0, group);
          pass.draw(3);
        } finally {
          frame.endPass();
        }
        device.submit(frame);
        device.present();
      } catch (error) {
        try {
          device.abortFrame(frame);
        } catch {
          // 原始错误优先。
        }
        throw error;
      }
    };

    const baseline = setup(false);
    expect(() => drawOnce(baseline)).not.toThrow();

    const cases: ReadonlyArray<{
      readonly name: string;
      readonly withTargetTexture?: boolean;
      readonly destroy: (fixture: Fixture) => void;
    }> = [
      { name: 'BindGroup', destroy: (fixture) => fixture.device.destroy(fixture.group) },
      { name: 'Buffer', destroy: (fixture) => fixture.device.destroy(fixture.buffer) },
      { name: 'Texture', destroy: (fixture) => fixture.device.destroy(fixture.texture) },
      { name: 'Sampler', destroy: (fixture) => fixture.device.destroy(fixture.sampler) },
      {
        name: '目标 colorTexture',
        withTargetTexture: true,
        destroy: (fixture) => fixture.target.destroy(),
      },
    ];
    for (const testCase of cases) {
      const fixture = setup(testCase.withTargetTexture === true);
      expect(() => drawOnce(fixture)).not.toThrow();
      testCase.destroy(fixture);
      expectEngineError(() => drawOnce(fixture), 'NOT_FOUND');
    }
  });

  test('Null 零计数 draw / drawIndexed 完成校验但不计入绘制统计（与 WebGL2 不发绘制调用一致）', () => {
    const device = makeNullDevice();
    const pipeline = makeNullPipeline(device);
    const indexBuffer = device.createBuffer({ size: 16, usage: ['index'] });
    const frame = device.beginFrame();
    const pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
    pass.setPipeline(pipeline);
    pass.setIndexBuffer(indexBuffer, 'uint16');
    pass.draw(3);
    pass.draw(0);
    pass.draw(3, 0);
    pass.drawIndexed(0);
    pass.drawIndexed(3, 0);
    frame.endPass();
    device.submit(frame);
    device.present();
    expect(device.getStats()).toMatchObject({
      framesSubmitted: 1,
      passesExecuted: 1,
      drawCalls: 1,
      instances: 1,
      vertices: 3,
    });
  });
});

// ── 架构红线静态扫描 ─────────────────────────────────────

const REPO_ROOT = resolve(import.meta.dir, '..');
const GRAPHICS_SRC = resolve(REPO_ROOT, 'packages', 'graphics', 'src');
const ENGINE_SRC = resolve(REPO_ROOT, 'packages', 'engine', 'src');

function collectTsFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...collectTsFiles(full));
    else if (entry.name.endsWith('.ts')) files.push(full);
  }
  return files.sort();
}

function parseSource(file: string): {
  readonly sourceFile: ts.SourceFile;
  readonly label: string;
  readonly lineOf: (node: ts.Node) => number;
} {
  const sourceFile = ts.createSourceFile(
    file,
    readFileSync(file, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  return {
    sourceFile,
    label: relative(REPO_ROOT, file),
    lineOf: (node) => sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1,
  };
}

describe('第七轮验收 — 架构红线静态扫描（G2c 相关范围）', () => {
  test('webgl2/** 与 api/render-graph.ts 不访问 DOM/window/document/rAF、不调用 getError、不做运行时着色器转译', () => {
    const files = [
      ...collectTsFiles(join(GRAPHICS_SRC, 'webgl2')),
      join(GRAPHICS_SRC, 'api', 'render-graph.ts'),
    ];
    const violations: string[] = [];
    const forbiddenGlobals = new Set([
      'window',
      'document',
      'navigator',
      'requestAnimationFrame',
      'cancelAnimationFrame',
    ]);
    const suspiciousCallNames = new Set([
      'getError',
      'requestAnimationFrame',
      'cancelAnimationFrame',
      'translate',
      'transpile',
    ]);

    for (const file of files) {
      const { sourceFile, label, lineOf } = parseSource(file);
      const visit = (node: ts.Node): void => {
        if (ts.isIdentifier(node) && forbiddenGlobals.has(node.text)) {
          violations.push(`${label}:${lineOf(node)} 全局/DOM 标识符 ${node.text}`);
        }
        if (ts.isCallExpression(node)) {
          const callee = node.expression;
          const name = ts.isIdentifier(callee)
            ? callee.text
            : ts.isPropertyAccessExpression(callee)
              ? callee.name.text
              : '';
          if (suspiciousCallNames.has(name) || /naga/i.test(name)) {
            violations.push(`${label}:${lineOf(node)} 禁止的调用 ${name}()`);
          }
        }
        if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
          const specifier = node.moduleSpecifier.text;
          if (
            specifier === 'node:child_process' ||
            specifier === 'child_process' ||
            specifier.includes('shader-compiler') ||
            specifier.includes('/tools/') ||
            /naga/i.test(specifier)
          ) {
            violations.push(`${label}:${lineOf(node)} 疑似运行时着色器转译依赖 ${specifier}`);
          }
        }
        if (ts.isCallExpression(node)) {
          const callee = node.expression;
          if (callee.kind === ts.SyntaxKind.ImportKeyword && node.arguments.length > 0) {
            const argument = node.arguments[0];
            if (argument !== undefined && ts.isStringLiteralLike(argument)) {
              const specifier = argument.text;
              if (
                specifier.includes('shader-compiler') ||
                specifier.includes('/tools/') ||
                /naga/i.test(specifier)
              ) {
                violations.push(`${label}:${lineOf(node)} 动态导入 ${specifier}`);
              }
            }
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sourceFile);
    }

    // 扫描非空，确保真的读到了目标源码。
    expect(files.length).toBeGreaterThanOrEqual(8);
    expect(violations).toEqual([]);
  });

  test('packages/engine 不依赖 @ventogame/graphics，engine/src 无手写 GLSL 与直接 rAF / DOM 访问', () => {
    const enginePkg = JSON.parse(
      readFileSync(resolve(REPO_ROOT, 'packages', 'engine', 'package.json'), 'utf8'),
    ) as {
      readonly dependencies?: Record<string, string>;
      readonly devDependencies?: Record<string, string>;
      readonly peerDependencies?: Record<string, string>;
      readonly optionalDependencies?: Record<string, string>;
    };
    const allDeps = [
      ...Object.keys(enginePkg.dependencies ?? {}),
      ...Object.keys(enginePkg.devDependencies ?? {}),
      ...Object.keys(enginePkg.peerDependencies ?? {}),
      ...Object.keys(enginePkg.optionalDependencies ?? {}),
    ];
    expect(allDeps.includes('@ventogame/graphics')).toBe(false);

    const files = collectTsFiles(ENGINE_SRC);
    const violations: string[] = [];
    const glslPatterns: readonly { readonly label: string; readonly pattern: RegExp }[] = [
      { label: '#version 300 es', pattern: /#version\s+300\s+es\b/ },
      { label: 'precision 限定符', pattern: /\bprecision\s+(?:highp|mediump|lowp)\b/ },
      { label: 'gl_Position', pattern: /\bgl_Position\b/ },
      { label: 'gl_FragColor', pattern: /\bgl_FragColor\b/ },
    ];
    const forbiddenGlobals = new Set([
      'window',
      'document',
      'navigator',
      'requestAnimationFrame',
      'cancelAnimationFrame',
    ]);

    for (const file of files) {
      const { sourceFile, label, lineOf } = parseSource(file);
      const visit = (node: ts.Node): void => {
        if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
          const specifier = node.moduleSpecifier.text;
          if (specifier === '@ventogame/graphics' || specifier.startsWith('@ventogame/graphics/')) {
            violations.push(`${label}:${lineOf(node)} 禁止依赖 ${specifier}`);
          }
          if (specifier.startsWith('.')) {
            const resolved = resolve(dirname(file), specifier);
            if (!(resolved === ENGINE_SRC || resolved.startsWith(ENGINE_SRC + sep))) {
              violations.push(`${label}:${lineOf(node)} 相对导入越出 packages/engine/src：${specifier}`);
            }
          }
        }
        if (ts.isIdentifier(node) && forbiddenGlobals.has(node.text)) {
          violations.push(`${label}:${lineOf(node)} 禁止的全局/DOM 标识符 ${node.text}`);
        }
        if (
          (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) &&
          glslPatterns.some(({ pattern }) => pattern.test(node.text))
        ) {
          violations.push(`${label}:${lineOf(node)} 疑似手写 GLSL 字面量`);
        }
        ts.forEachChild(node, visit);
      };
      visit(sourceFile);
    }

    expect(files.length).toBeGreaterThan(0);
    expect(violations).toEqual([]);
  });
});
