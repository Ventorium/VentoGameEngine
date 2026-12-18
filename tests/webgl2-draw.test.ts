/**
 * G2c — WebGL2 draw 与状态（fake GL 单测）。
 *
 * 覆盖 ADR-0019 绘制契约：
 * - beginPass（屏幕 / 离屏 FBO、默认 viewport / scissor、clear bits / 值与 depthMask 恢复）；
 * - 左上原点 viewport / scissor → GL 左下换算；
 * - 管线固定状态（primitive / blend / cull / depth / frontFace / program / layout 匹配）；
 * - 顶点输入（VertexFormat 映射、stride / offset / divisor、baseVertex / firstInstance 仿真、
 *   VAO 复用与旧属性关闭）；
 * - draw / drawIndexed 调用、参数与缓冲边界、零计数不出 draw、索引偏移对齐；
 * - draw 时 BindGroup 解析（UBO 范围、纹理 / sampler unit、目标颜色纹理 resize / destroy）；
 * - PassEncoder / FrameEncoder 状态机、context loss 终态；
 * - RenderGraph.execute 最小集成。
 *
 * 证据等级：fake GL（等级 1）只证明 GL 调用映射与参数校验；真实像素 / 驱动接受度仍需
 * 真实浏览器或真机验证（`tools/spikes/webgl2-smoke`）。
 */

import { describe, expect, test } from 'bun:test';

import { EngineError } from '../packages/core/src/index';
import {
  ARRAY_BUFFER,
  BACK,
  BLEND,
  CCW,
  COLOR_BUFFER_BIT,
  CULL_FACE,
  DEPTH_BUFFER_BIT,
  DEPTH_TEST,
  ELEMENT_ARRAY_BUFFER,
  FRAMEBUFFER,
  FRONT,
  FLOAT,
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
  type FrameEncoder,
  type PipelineDesc,
  type PipelineHandle,
  type RenderTargetId,
  type ShaderBindingMeta,
  type ShaderHandle,
  type VertexBufferLayout,
} from '../packages/graphics/src/index';
import { FakeWebGL2Context, type FakeGLCall } from './fixtures/webgl2-fake-context';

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
  } & Omit<Partial<PipelineDesc>, 'vertexShader' | 'fragmentShader'> = {},
): PipelineHandle {
  const vertexShader = makeShader(device, 'vertex', options.vertexMeta ?? emptyMeta());
  const fragmentShader = makeShader(device, 'fragment', options.fragmentMeta ?? emptyMeta());
  const desc: PipelineDesc = {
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
    ...(options.colorFormat === undefined ? {} : { colorFormat: options.colorFormat }),
    ...(options.depthFormat === undefined ? {} : { depthFormat: options.depthFormat }),
    ...(options.sampleCount === undefined ? {} : { sampleCount: options.sampleCount }),
  };
  return device.createRenderPipeline(desc);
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

function lastCreated(gl: FakeWebGL2Context, kind: string): unknown {
  const list = gl.createdHandles.filter((record) => record.kind === kind);
  const record = list[list.length - 1];
  if (record === undefined) throw new Error(`没有创建过 kind=${kind} 的 GL 对象`);
  return record.handle;
}

function createdSince(gl: FakeWebGL2Context, mark: number, kind: string): readonly unknown[] {
  return gl.createdHandles
    .slice(mark)
    .filter((record) => record.kind === kind)
    .map((record) => record.handle);
}

const VERTEX_STRIDE_16: VertexBufferLayout = {
  slot: 0,
  arrayStride: 16,
  attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x4' }],
};

describe('WebGL2 G2c — beginPass 与 clear', () => {
  test('屏幕目标：绑定默认帧缓冲、默认整目标 viewport、关闭 scissor、无 clear 字段时不 clear', () => {
    const { gl, device } = makeDevice({ width: 320, height: 200 });
    gl.clearCalls();
    const frame = device.beginFrame();
    const pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
    expect(callsOf(gl, 'bindFramebuffer')).toEqual([
      { method: 'bindFramebuffer', args: [FRAMEBUFFER, null] },
    ]);
    expect(callsOf(gl, 'viewport')).toEqual([
      { method: 'viewport', args: [0, 0, 320, 200] },
    ]);
    expect(callsOf(gl, 'disable')).toContainEqual({ method: 'disable', args: [SCISSOR_TEST] });
    expect(callsOf(gl, 'clear')).toHaveLength(0);
    expect(callsOf(gl, 'clearColor')).toHaveLength(0);
    expect(callsOf(gl, 'clearDepth')).toHaveLength(0);
    expect(callsOf(gl, 'clearStencil')).toHaveLength(0);
    frame.endPass();
    device.submit(frame);
    device.present();
    expect(pass).toBeDefined();
  });

  test('离屏目标：绑定其当前 FBO；resize 成功替换 FBO 并保持记录正确，失败回滚保持旧 FBO', () => {
    const { gl, device } = makeDevice({ width: 100, height: 100 });
    const beforeCreate = gl.createdHandles.length;
    const target = device.createRenderTarget({
      width: 8,
      height: 4,
      colorFormat: 'RGBA8',
      depthFormat: 'Depth24',
    });
    const fbo1 = createdSince(gl, beforeCreate, 'framebuffer')[0];
    expect(fbo1).toBeDefined();

    let frame = device.beginFrame();
    gl.clearCalls();
    frame.beginPass({ targets: [target.id] });
    expect(lastCall(gl, 'bindFramebuffer')?.args).toEqual([FRAMEBUFFER, fbo1]);
    expect(lastCall(gl, 'viewport')?.args).toEqual([0, 0, 8, 4]);
    frame.endPass();
    device.submit(frame);
    device.present();

    // resize 成功：新 FBO 建立并替换设备记录。
    const beforeResize = gl.createdHandles.length;
    target.resize(16, 8);
    const fbo2 = createdSince(gl, beforeResize, 'framebuffer')[0];
    expect(fbo2).toBeDefined();
    expect(fbo2).not.toBe(fbo1);
    frame = device.beginFrame();
    gl.clearCalls();
    frame.beginPass({ targets: [target.id] });
    expect(lastCall(gl, 'bindFramebuffer')?.args).toEqual([FRAMEBUFFER, fbo2]);
    expect(lastCall(gl, 'viewport')?.args).toEqual([0, 0, 16, 8]);
    frame.endPass();
    device.submit(frame);
    device.present();

    // resize 失败：旧 FBO / 尺寸保持不变，pass 仍绑定 fbo2。
    gl.setFramebufferStatus(0x8cd6);
    expectEngineError(() => target.resize(32, 32), 'INTERNAL');
    gl.setFramebufferStatus(0x8cd5);
    expect(target.width).toBe(16);
    expect(target.height).toBe(8);
    frame = device.beginFrame();
    gl.clearCalls();
    frame.beginPass({ targets: [target.id] });
    expect(lastCall(gl, 'bindFramebuffer')?.args).toEqual([FRAMEBUFFER, fbo2]);
    expect(lastCall(gl, 'viewport')?.args).toEqual([0, 0, 16, 8]);
    frame.endPass();
    device.submit(frame);
    device.present();
  });

  test('clear：color / depth / stencil 组合的 bits、值与 colorMask / depthMask 恢复', () => {
    const { gl, device } = makeDevice({ width: 100, height: 100 });
    // 让设备记住 depthMask=false（上一 Pass 的 depthWrite=false）。
    const depthWriteOff = makePipeline(device, { depthWrite: false });
    let frame = device.beginFrame();
    let pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
    pass.setPipeline(depthWriteOff);
    expect(lastCall(gl, 'depthMask')?.args).toEqual([false]);
    frame.endPass();
    device.submit(frame);
    device.present();

    gl.clearCalls();
    frame = device.beginFrame();
    pass = frame.beginPass({
      targets: [device.getScreenRenderTarget().id],
      clearColor: [0.1, 0.2, 0.3, 0.4],
      clearDepth: 0.75,
      clearStencil: 3,
    });
    expect(callsOf(gl, 'clearColor')[0]?.args).toEqual([0.1, 0.2, 0.3, 0.4]);
    expect(callsOf(gl, 'clearDepth')[0]?.args).toEqual([0.75]);
    expect(callsOf(gl, 'clearStencil')[0]?.args).toEqual([3]);
    expect(callsOf(gl, 'colorMask')).toEqual([
      { method: 'colorMask', args: [true, true, true, true] },
    ]);
    // clearDepth 临时置 depthMask(true)，clear 后恢复到之前的 false。
    const depthMasks = callsOf(gl, 'depthMask');
    expect(depthMasks.map((call) => call.args[0])).toEqual([true, false]);
    expect(callsOf(gl, 'clear')).toEqual([
      {
        method: 'clear',
        args: [COLOR_BUFFER_BIT | DEPTH_BUFFER_BIT | STENCIL_BUFFER_BIT],
      },
    ]);
    const clearIndex = gl.calls.findIndex((call) => call.method === 'clear');
    const depthTrueIndex = gl.calls.findIndex(
      (call) => call.method === 'depthMask' && call.args[0] === true,
    );
    const depthFalseIndex = gl.calls.findIndex(
      (call, index) => index > clearIndex && call.method === 'depthMask' && call.args[0] === false,
    );
    expect(depthTrueIndex).toBeGreaterThan(-1);
    expect(depthTrueIndex).toBeLessThan(clearIndex);
    expect(depthFalseIndex).toBeGreaterThan(clearIndex);
    frame.endPass();
    device.submit(frame);
    device.present();

    // 只清 depth：上一 Pass 遗留 depthMask=false，临时置 true 后恢复 false。
    gl.clearCalls();
    frame = device.beginFrame();
    frame.beginPass({ targets: [device.getScreenRenderTarget().id], clearDepth: 1 });
    expect(callsOf(gl, 'clear').map((call) => call.args[0])).toEqual([DEPTH_BUFFER_BIT]);
    expect(callsOf(gl, 'depthMask').map((call) => call.args[0])).toEqual([true, false]);
    expect(callsOf(gl, 'colorMask')).toEqual([
      { method: 'colorMask', args: [true, true, true, true] },
    ]);
    frame.endPass();
    device.submit(frame);
    device.present();

    // 管线恢复 depthWrite=true 后，只清 depth 恢复 true（两次 depthMask(true)）。
    const depthWriteOn = makePipeline(device);
    frame = device.beginFrame();
    pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
    pass.setPipeline(depthWriteOn);
    frame.endPass();
    device.submit(frame);
    device.present();
    gl.clearCalls();
    frame = device.beginFrame();
    frame.beginPass({ targets: [device.getScreenRenderTarget().id], clearDepth: 1 });
    expect(callsOf(gl, 'depthMask').map((call) => call.args[0])).toEqual([true, true]);
    frame.endPass();
    device.submit(frame);
    device.present();

    // 只清 color：不触碰 depthMask / depth 清除值。
    gl.clearCalls();
    frame = device.beginFrame();
    frame.beginPass({
      targets: [device.getScreenRenderTarget().id],
      clearColor: [0, 0, 0, 1],
    });
    expect(callsOf(gl, 'clear').map((call) => call.args[0])).toEqual([COLOR_BUFFER_BIT]);
    expect(callsOf(gl, 'depthMask')).toHaveLength(0);
    expect(callsOf(gl, 'clearDepth')).toHaveLength(0);
    expect(callsOf(gl, 'colorMask')).toHaveLength(1);
    frame.endPass();
    device.submit(frame);
    device.present();
  });

  test('beginPass 目标与 clear 参数校验（与 Null 一致）', () => {
    const { device } = makeDevice();
    const screen = device.getScreenRenderTarget();
    const targetA = device.createRenderTarget({ width: 4, height: 4, colorFormat: 'RGBA8' });
    const targetB = device.createRenderTarget({ width: 4, height: 4, colorFormat: 'RGBA8' });
    const other = new WebGL2GraphicsDevice(new FakeWebGL2Context({ uniformBlockDataSize: 64 }));

    const frame = device.beginFrame();
    expectEngineError(() => frame.beginPass({ targets: [] }), 'INVALID_ARGUMENT');
    expectEngineError(
      () => frame.beginPass({ targets: [Number.MAX_SAFE_INTEGER as RenderTargetId] }),
      'NOT_FOUND',
    );
    expectEngineError(
      () => frame.beginPass({ targets: [other.getScreenRenderTarget().id] }),
      'NOT_FOUND',
    );
    expectEngineError(() => frame.beginPass({ targets: [screen.id, screen.id] }), 'INVALID_ARGUMENT');
    expectEngineError(
      () => frame.beginPass({ targets: [targetA.id, targetB.id] }),
      'CAPABILITY_UNAVAILABLE',
    );
    expectEngineError(
      () => frame.beginPass({ targets: [screen.id], clearColor: [0, 0, 0] as never }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => frame.beginPass({ targets: [screen.id], clearColor: [0, 0, Number.NaN, 1] }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => frame.beginPass({ targets: [screen.id], clearDepth: Number.POSITIVE_INFINITY }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => frame.beginPass({ targets: [screen.id], clearStencil: -1 }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => frame.beginPass({ targets: [screen.id], clearStencil: 1.5 }),
      'INVALID_ARGUMENT',
    );

    targetA.destroy();
    expectEngineError(() => frame.beginPass({ targets: [targetA.id] }), 'NOT_FOUND');

    // 失败的 beginPass 不破坏帧状态，之后仍可正常 beginPass / endPass。
    const pass = frame.beginPass({ targets: [targetB.id] });
    expect(pass).toBeDefined();
    frame.endPass();
    device.submit(frame);
    device.present();
  });
});

describe('WebGL2 G2c — viewport / scissor 坐标换算与校验', () => {
  test('目标高 100：左上原点 y=10,h=20 → GL y=70；scissor 开启 SCISSOR_TEST', () => {
    const { gl, device } = makeDevice({ width: 120, height: 100 });
    const frame = device.beginFrame();
    const pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
    gl.clearCalls();
    pass.setViewport(5, 10, 30, 20);
    expect(callsOf(gl, 'viewport')).toEqual([{ method: 'viewport', args: [5, 70, 30, 20] }]);

    pass.setScissorRect(8, 10, 16, 20);
    expect(callsOf(gl, 'scissor')).toEqual([{ method: 'scissor', args: [8, 70, 16, 20] }]);
    expect(callsOf(gl, 'enable')).toContainEqual({ method: 'enable', args: [SCISSOR_TEST] });

    // 越界值允许传入，由 GL 裁剪；坐标为负也按公式计算。
    pass.setViewport(-10, 90, 50, 20);
    expect(lastCall(gl, 'viewport')?.args).toEqual([-10, -10, 50, 20]);
    pass.setScissorRect(-4, 200, 0, 0);
    expect(lastCall(gl, 'scissor')?.args).toEqual([-4, -100, 0, 0]);

    // 下一个 Pass 重置默认 viewport 并关闭 scissor。
    frame.endPass();
    gl.clearCalls();
    frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
    expect(callsOf(gl, 'viewport')).toEqual([{ method: 'viewport', args: [0, 0, 120, 100] }]);
    expect(callsOf(gl, 'disable')).toContainEqual({
      method: 'disable',
      args: [SCISSOR_TEST],
    });
    frame.endPass();
    device.submit(frame);
    device.present();
  });

  test('离屏目标高度用于换算；viewport / scissor 参数校验与 Null 一致', () => {
    const { gl, device } = makeDevice({ width: 300, height: 150 });
    const target = device.createRenderTarget({ width: 64, height: 40, colorFormat: 'RGBA8' });
    const frame = device.beginFrame();
    const pass = frame.beginPass({ targets: [target.id] });
    gl.clearCalls();
    pass.setViewport(0, 5, 10, 10);
    expect(lastCall(gl, 'viewport')?.args).toEqual([0, 25, 10, 10]);

    expectEngineError(() => pass.setViewport(Number.NaN, 0, 1, 1), 'INVALID_ARGUMENT');
    expectEngineError(
      () => pass.setViewport(0, Number.POSITIVE_INFINITY, 1, 1),
      'INVALID_ARGUMENT',
    );
    expectEngineError(() => pass.setViewport(0, 0, 0, 1), 'INVALID_ARGUMENT');
    expectEngineError(() => pass.setViewport(0, 0, 1, -1), 'INVALID_ARGUMENT');
    expectEngineError(() => pass.setViewport('0' as never, 0, 1, 1), 'INVALID_ARGUMENT');

    expectEngineError(() => pass.setScissorRect(Number.NaN, 0, 1, 1), 'INVALID_ARGUMENT');
    expectEngineError(() => pass.setScissorRect(0, 0, -1, 1), 'INVALID_ARGUMENT');
    expectEngineError(() => pass.setScissorRect(0, 0, 1, -1), 'INVALID_ARGUMENT');
    expectEngineError(() => pass.setScissorRect(0, 0, 1, '1' as never), 'INVALID_ARGUMENT');
    expect(() => pass.setScissorRect(8, 8, 0, 0)).not.toThrow();

    frame.endPass();
    device.submit(frame);
    device.present();
  });
});

describe('WebGL2 G2c — setPipeline 固定状态', () => {
  test('primitive 映射到 draw mode；program 切换与 frontFace(CCW)', () => {
    const { gl, device } = makeDevice();
    const topologies = [
      ['triangle-list', TRIANGLES],
      ['triangle-strip', TRIANGLE_STRIP],
      ['line-list', LINES],
      ['point-list', POINTS],
    ] as const;
    const pipelines: PipelineHandle[] = [];
    const programs: unknown[] = [];
    for (const [primitive] of topologies) {
      const mark = gl.createdHandles.length;
      pipelines.push(makePipeline(device, { primitive }));
      programs.push(createdSince(gl, mark, 'program')[0]);
    }
    const frame = device.beginFrame();
    const pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
    for (let i = 0; i < pipelines.length; i += 1) {
      const pipeline = pipelines[i]!;
      const mode = topologies[i]![1];
      gl.clearCalls();
      pass.setPipeline(pipeline);
      expect(callsOf(gl, 'frontFace')).toContainEqual({ method: 'frontFace', args: [CCW] });
      expect(lastCall(gl, 'useProgram')?.args[0]).toBe(programs[i]);
      pass.draw(3);
      expect(lastCall(gl, 'drawArrays')?.args).toEqual([mode, 0, 3]);
    }
    frame.endPass();
    device.submit(frame);
    device.present();
  });

  test('blend none / alpha / additive 的 GL 状态公式', () => {
    const { gl, device } = makeDevice();
    const none = makePipeline(device, { blend: 'none' });
    const alpha = makePipeline(device, { blend: 'alpha' });
    const additive = makePipeline(device, { blend: 'additive' });
    const frame = device.beginFrame();
    const pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });

    gl.clearCalls();
    pass.setPipeline(none);
    expect(callsOf(gl, 'enable')).not.toContainEqual({ method: 'enable', args: [BLEND] });
    expect(callsOf(gl, 'disable')).toContainEqual({ method: 'disable', args: [BLEND] });
    expect(callsOf(gl, 'blendFuncSeparate')).toHaveLength(0);
    expect(callsOf(gl, 'blendEquation')).toHaveLength(0);

    gl.clearCalls();
    pass.setPipeline(alpha);
    expect(callsOf(gl, 'enable')).toContainEqual({ method: 'enable', args: [BLEND] });
    expect(callsOf(gl, 'blendEquation')).toEqual([
      { method: 'blendEquation', args: [FUNC_ADD] },
    ]);
    expect(callsOf(gl, 'blendFuncSeparate')).toEqual([
      {
        method: 'blendFuncSeparate',
        args: [SRC_ALPHA, ONE_MINUS_SRC_ALPHA, ONE, ONE_MINUS_SRC_ALPHA],
      },
    ]);

    gl.clearCalls();
    pass.setPipeline(additive);
    expect(callsOf(gl, 'enable')).toContainEqual({ method: 'enable', args: [BLEND] });
    expect(callsOf(gl, 'blendEquation')).toEqual([
      { method: 'blendEquation', args: [FUNC_ADD] },
    ]);
    expect(callsOf(gl, 'blendFuncSeparate')).toEqual([
      { method: 'blendFuncSeparate', args: [SRC_ALPHA, ONE, ONE, ONE] },
    ]);

    frame.endPass();
    device.submit(frame);
    device.present();
  });

  test('cull none / front / back 与 depthTest / depthWrite 默认值及显式值', () => {
    const { gl, device } = makeDevice();
    const defaultPipeline = makePipeline(device);
    const explicit = makePipeline(device, { cullMode: 'back', depthTest: true, depthWrite: false });
    const front = makePipeline(device, { cullMode: 'front', depthTest: false, depthWrite: true });

    const frame = device.beginFrame();
    const pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });

    gl.clearCalls();
    pass.setPipeline(defaultPipeline);
    // 默认：cull none → 关闭 CULL_FACE；depthTest false → 关闭 DEPTH_TEST 且不设 depthFunc；
    // depthWrite true → depthMask(true)。
    expect(callsOf(gl, 'disable')).toContainEqual({ method: 'disable', args: [CULL_FACE] });
    expect(callsOf(gl, 'enable')).not.toContainEqual({ method: 'enable', args: [CULL_FACE] });
    expect(callsOf(gl, 'disable')).toContainEqual({ method: 'disable', args: [DEPTH_TEST] });
    expect(callsOf(gl, 'depthFunc')).toHaveLength(0);
    expect(callsOf(gl, 'depthMask')).toEqual([{ method: 'depthMask', args: [true] }]);

    gl.clearCalls();
    pass.setPipeline(explicit);
    expect(callsOf(gl, 'enable')).toContainEqual({ method: 'enable', args: [CULL_FACE] });
    expect(callsOf(gl, 'cullFace')).toEqual([{ method: 'cullFace', args: [BACK] }]);
    expect(callsOf(gl, 'enable')).toContainEqual({ method: 'enable', args: [DEPTH_TEST] });
    expect(callsOf(gl, 'depthFunc')).toEqual([{ method: 'depthFunc', args: [LESS] }]);
    expect(callsOf(gl, 'depthMask')).toEqual([{ method: 'depthMask', args: [false] }]);

    gl.clearCalls();
    pass.setPipeline(front);
    expect(callsOf(gl, 'cullFace')).toEqual([{ method: 'cullFace', args: [FRONT] }]);
    expect(callsOf(gl, 'disable')).toContainEqual({ method: 'disable', args: [DEPTH_TEST] });
    expect(callsOf(gl, 'depthMask')).toEqual([{ method: 'depthMask', args: [true] }]);

    frame.endPass();
    device.submit(frame);
    device.present();

    // resolvePipelineOptions：depthTest / depthWrite 非 boolean 拒绝。
    expectEngineError(
      () =>
        makePipeline(device, {
          depthTest: 'yes' as never,
        }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        makePipeline(device, {
          depthWrite: 0 as never,
        }),
      'INVALID_ARGUMENT',
    );
  });

  test('bind group layout 匹配校验：setPipeline / setBindGroup 不匹配报 INVALID_ARGUMENT', () => {
    const { device } = makeDevice();
    const layoutA = createLayout(device, [
      { binding: 0, visibility: ['fragment'], kind: 'texture' },
    ]);
    const layoutB = createLayout(device, [
      { binding: 0, visibility: ['fragment'], kind: 'texture' },
    ]);
    const texture = device.createTexture({ width: 2, height: 2, format: 'RGBA8' });
    const groupA = createGroup(device, {
      layout: layoutA,
      entries: [{ binding: 0, texture }],
    });
    const groupB = createGroup(device, {
      layout: layoutB,
      entries: [{ binding: 0, texture }],
    });
    const pipelineA = makePipeline(device, { bindGroupLayouts: [layoutA] });
    const pipelineB = makePipeline(device, { bindGroupLayouts: [layoutB] });
    const pipelineNoLayout = makePipeline(device);

    const frame = device.beginFrame();
    const pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });

    // 先绑定再切到 layout 不匹配的管线。
    pass.setBindGroup(0, groupA);
    expectEngineError(() => pass.setPipeline(pipelineB), 'INVALID_ARGUMENT');
    pass.setPipeline(pipelineA);
    expectEngineError(() => pass.setBindGroup(0, groupB), 'INVALID_ARGUMENT');
    expectEngineError(() => pass.setBindGroup(1, groupA), 'INVALID_ARGUMENT');

    // index 越界（>= maxBindGroups）。
    expectEngineError(() => pass.setBindGroup(-1, groupA), 'INVALID_ARGUMENT');
    expectEngineError(() => pass.setBindGroup(4, groupA), 'INVALID_ARGUMENT');
    expectEngineError(() => pass.setBindGroup(1.5, groupA), 'INVALID_ARGUMENT');
    frame.endPass();

    // 已绑定槽位超出新管线布局数量。
    const pass2 = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
    pass2.setBindGroup(0, groupA);
    expectEngineError(() => pass2.setPipeline(pipelineNoLayout), 'INVALID_ARGUMENT');
    frame.endPass();

    device.submit(frame);
    device.present();
  });
});

describe('WebGL2 G2c — 顶点输入映射与指针偏移', () => {
  test('所有 VertexFormat 映射：float* → vertexAttribPointer；uint* → vertexAttribIPointer（normalized=false）', () => {
    const { gl, device } = makeDevice();
    const layout: VertexBufferLayout = {
      slot: 0,
      arrayStride: 64,
      attributes: [
        { shaderLocation: 0, offset: 0, format: 'float32' },
        { shaderLocation: 1, offset: 4, format: 'float32x2' },
        { shaderLocation: 2, offset: 12, format: 'float32x3' },
        { shaderLocation: 3, offset: 24, format: 'float32x4' },
        { shaderLocation: 4, offset: 40, format: 'uint8x4' },
        { shaderLocation: 5, offset: 44, format: 'uint16x2' },
        { shaderLocation: 6, offset: 48, format: 'uint16x4' },
      ],
    };
    const pipeline = makePipeline(device, { vertexBuffers: [layout] });
    const buffer = device.createBuffer({ size: 64, usage: ['vertex'] });
    const bufferGL = lastCreated(gl, 'buffer');

    const frame = device.beginFrame();
    const pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
    pass.setPipeline(pipeline);
    pass.setVertexBuffer(0, buffer);
    gl.clearCalls();
    pass.draw(1);

    expect(callsOf(gl, 'createVertexArray')).toHaveLength(1);
    expect(callsOf(gl, 'bindVertexArray')).toHaveLength(1);
    expect(callsOf(gl, 'bindBuffer')).toContainEqual({
      method: 'bindBuffer',
      args: [ARRAY_BUFFER, bufferGL],
    });
    expect(callsOf(gl, 'enableVertexAttribArray').map((call) => call.args[0])).toEqual([
      0, 1, 2, 3, 4, 5, 6,
    ]);
    expect(callsOf(gl, 'vertexAttribPointer')).toEqual([
      { method: 'vertexAttribPointer', args: [0, 1, FLOAT, false, 64, 0] },
      { method: 'vertexAttribPointer', args: [1, 2, FLOAT, false, 64, 4] },
      { method: 'vertexAttribPointer', args: [2, 3, FLOAT, false, 64, 12] },
      { method: 'vertexAttribPointer', args: [3, 4, FLOAT, false, 64, 24] },
    ]);
    expect(callsOf(gl, 'vertexAttribIPointer')).toEqual([
      { method: 'vertexAttribIPointer', args: [4, 4, UNSIGNED_BYTE, 64, 40] },
      { method: 'vertexAttribIPointer', args: [5, 2, UNSIGNED_SHORT, 64, 44] },
      { method: 'vertexAttribIPointer', args: [6, 4, UNSIGNED_SHORT, 64, 48] },
    ]);
    expect(callsOf(gl, 'vertexAttribDivisor')).toEqual(
      [0, 1, 2, 3, 4, 5, 6].map((location) => ({
        method: 'vertexAttribDivisor',
        args: [location, 0],
      })),
    );
    frame.endPass();
    device.submit(frame);
    device.present();
  });

  test('setVertexBuffer offset 计入属性指针；容量按 offset 校验', () => {
    const { gl, device } = makeDevice();
    const pipeline = makePipeline(device, {
      vertexBuffers: [
        {
          slot: 0,
          arrayStride: 8,
          attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x2' }],
        },
      ],
    });
    const buffer = device.createBuffer({ size: 24, usage: ['vertex'] });
    const frame = device.beginFrame();
    const pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
    pass.setPipeline(pipeline);
    expectEngineError(() => pass.setVertexBuffer(0, buffer, 2), 'INVALID_ARGUMENT');
    expectEngineError(() => pass.setVertexBuffer(0, buffer, -4), 'INVALID_ARGUMENT');
    pass.setVertexBuffer(0, buffer, 8);
    gl.clearCalls();
    pass.draw(2);
    expect(callsOf(gl, 'vertexAttribPointer')[0]?.args).toEqual([
      0,
      2,
      FLOAT,
      false,
      8,
      8,
    ]);
    expectEngineError(() => pass.draw(3), 'INVALID_ARGUMENT');
    frame.endPass();
    device.submit(frame);
    device.present();
  });

  test('非索引 drawArrays / drawArraysInstanced 参数；firstVertex 不改变属性指针', () => {
    const { gl, device } = makeDevice();
    const pipeline = makePipeline(device, { vertexBuffers: [VERTEX_STRIDE_16] });
    const buffer = device.createBuffer({ size: 256, usage: ['vertex'] });
    const frame = device.beginFrame();
    const pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
    pass.setPipeline(pipeline);
    pass.setVertexBuffer(0, buffer, 0);

    gl.clearCalls();
    pass.draw(3);
    expect(callsOf(gl, 'drawArrays')).toEqual([{ method: 'drawArrays', args: [TRIANGLES, 0, 3] }]);
    expect(callsOf(gl, 'drawArraysInstanced')).toHaveLength(0);

    gl.clearCalls();
    pass.draw(4, 2, 5, 0);
    expect(callsOf(gl, 'drawArrays')).toHaveLength(0);
    expect(callsOf(gl, 'drawArraysInstanced')).toEqual([
      { method: 'drawArraysInstanced', args: [TRIANGLES, 5, 4, 2] },
    ]);
    expect(callsOf(gl, 'vertexAttribPointer')[0]?.args[5]).toBe(0);

    // firstVertex 只作为 first 参数传入，不叠加到顶点属性指针。
    gl.clearCalls();
    pass.draw(2, 1, 3);
    expect(callsOf(gl, 'drawArrays')).toEqual([{ method: 'drawArrays', args: [TRIANGLES, 3, 2] }]);
    expect(callsOf(gl, 'vertexAttribPointer')[0]?.args[5]).toBe(0);

    frame.endPass();
    device.submit(frame);
    device.present();
  });

  test('索引 drawElements / drawElementsInstanced 参数、index offset / type 与 ELEMENT_ARRAY_BUFFER', () => {
    const { gl, device } = makeDevice();
    const pipeline = makePipeline(device, { vertexBuffers: [VERTEX_STRIDE_16] });
    const vertexBuffer = device.createBuffer({ size: 128, usage: ['vertex'] });
    const indexBuffer = device.createBuffer({ size: 32, usage: ['index'] });
    const indexGL = lastCreated(gl, 'buffer');

    const frame = device.beginFrame();
    const pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
    pass.setPipeline(pipeline);
    pass.setVertexBuffer(0, vertexBuffer);

    pass.setIndexBuffer(indexBuffer, 'uint16');
    gl.clearCalls();
    pass.drawIndexed(6);
    expect(callsOf(gl, 'drawElements')).toEqual([
      { method: 'drawElements', args: [TRIANGLES, 6, UNSIGNED_SHORT, 0] },
    ]);
    expect(callsOf(gl, 'drawElementsInstanced')).toHaveLength(0);
    expect(callsOf(gl, 'bindBuffer')).toContainEqual({
      method: 'bindBuffer',
      args: [ELEMENT_ARRAY_BUFFER, indexGL],
    });

    gl.clearCalls();
    pass.drawIndexed(3, 2, 1);
    expect(callsOf(gl, 'drawElements')).toHaveLength(0);
    expect(callsOf(gl, 'drawElementsInstanced')).toEqual([
      { method: 'drawElementsInstanced', args: [TRIANGLES, 3, UNSIGNED_SHORT, 2, 2] },
    ]);

    pass.setIndexBuffer(indexBuffer, 'uint32', 4);
    gl.clearCalls();
    pass.drawIndexed(2, 1, 1);
    expect(callsOf(gl, 'drawElements')).toEqual([
      { method: 'drawElements', args: [TRIANGLES, 2, UNSIGNED_INT, 8] },
    ]);
    expectEngineError(() => pass.drawIndexed(8), 'INVALID_ARGUMENT');

    frame.endPass();
    device.submit(frame);
    device.present();
  });

  test('baseVertex / firstInstance 仿真：vertex-step 与 instance-step 指针偏移分别计算', () => {
    const { gl, device } = makeDevice();
    const pipeline = makePipeline(device, {
      vertexBuffers: [
        {
          slot: 0,
          arrayStride: 16,
          attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x4' }],
        },
        {
          slot: 1,
          arrayStride: 8,
          stepMode: 'instance',
          attributes: [{ shaderLocation: 1, offset: 0, format: 'float32x2' }],
        },
      ],
    });
    const vertexBuffer = device.createBuffer({ size: 128, usage: ['vertex'] });
    const instanceBuffer = device.createBuffer({ size: 64, usage: ['vertex'] });
    const indexBuffer = device.createBuffer({ size: 32, usage: ['index'] });

    const frame = device.beginFrame();
    const pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
    pass.setPipeline(pipeline);
    pass.setVertexBuffer(0, vertexBuffer, 4);
    pass.setVertexBuffer(1, instanceBuffer, 8);
    pass.setIndexBuffer(indexBuffer, 'uint16', 2);

    gl.clearCalls();
    pass.drawIndexed(4, 2, 1, 3, 2);
    // vertex-step：offset 4 + baseVertex 3 × stride 16 = 52（不含 firstInstance）。
    // instance-step：offset 8 + firstInstance 2 × stride 8 = 24（不含 baseVertex）。
    const pointers = callsOf(gl, 'vertexAttribPointer');
    expect(pointers).toEqual([
      { method: 'vertexAttribPointer', args: [0, 4, FLOAT, false, 16, 52] },
      { method: 'vertexAttribPointer', args: [1, 2, FLOAT, false, 8, 24] },
    ]);
    expect(callsOf(gl, 'vertexAttribDivisor')).toEqual([
      { method: 'vertexAttribDivisor', args: [0, 0] },
      { method: 'vertexAttribDivisor', args: [1, 1] },
    ]);
    expect(callsOf(gl, 'drawElementsInstanced')).toEqual([
      { method: 'drawElementsInstanced', args: [TRIANGLES, 4, UNSIGNED_SHORT, 4, 2] },
    ]);

    // 非索引：firstVertex=5 不改变 vertex-step 指针；firstInstance=3 仍作用于 instance-step。
    gl.clearCalls();
    pass.draw(2, 2, 5, 3);
    const indexedPointers = callsOf(gl, 'vertexAttribPointer');
    expect(indexedPointers).toEqual([
      { method: 'vertexAttribPointer', args: [0, 4, FLOAT, false, 16, 4] },
      { method: 'vertexAttribPointer', args: [1, 2, FLOAT, false, 8, 32] },
    ]);
    expect(callsOf(gl, 'drawArraysInstanced')).toEqual([
      { method: 'drawArraysInstanced', args: [TRIANGLES, 5, 2, 2] },
    ]);

    // baseVertex 越界按最小顶点访问范围拒绝（与 Null 一致）。
    expectEngineError(() => pass.drawIndexed(4, 2, 1, 7, 2), 'INVALID_ARGUMENT');
    // 负值一律拒绝。
    expectEngineError(() => pass.drawIndexed(1, 1, 0, -1), 'INVALID_ARGUMENT');
    expectEngineError(() => pass.draw(1, 1, 0, -1), 'INVALID_ARGUMENT');

    frame.endPass();
    device.submit(frame);
    device.present();
  });

  test('VAO 复用、旧属性位置关闭；createVertexArray 返回 null 报 OUT_OF_MEMORY', () => {
    const { gl, device } = makeDevice();
    const pipelineA = makePipeline(device, {
      vertexBuffers: [
        {
          slot: 0,
          arrayStride: 8,
          attributes: [
            { shaderLocation: 0, offset: 0, format: 'float32x2' },
            { shaderLocation: 1, offset: 4, format: 'float32' },
          ],
        },
      ],
    });
    const pipelineB = makePipeline(device, {
      vertexBuffers: [
        {
          slot: 0,
          arrayStride: 4,
          attributes: [{ shaderLocation: 2, offset: 0, format: 'float32' }],
        },
      ],
    });
    const buffer = device.createBuffer({ size: 32, usage: ['vertex'] });
    const frame = device.beginFrame();
    const pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });

    pass.setPipeline(pipelineA);
    pass.setVertexBuffer(0, buffer);
    gl.clearCalls();
    pass.draw(1);
    expect(callsOf(gl, 'createVertexArray')).toHaveLength(1);
    expect(callsOf(gl, 'disableVertexAttribArray')).toHaveLength(0);

    gl.clearCalls();
    pass.setPipeline(pipelineB);
    pass.draw(1);
    expect(callsOf(gl, 'createVertexArray')).toHaveLength(0);
    expect(callsOf(gl, 'bindVertexArray')).toHaveLength(1);
    expect(callsOf(gl, 'disableVertexAttribArray').map((call) => call.args[0])).toEqual([0, 1]);
    expect(callsOf(gl, 'enableVertexAttribArray').map((call) => call.args[0])).toEqual([2]);

    gl.clearCalls();
    pass.setPipeline(pipelineA);
    pass.draw(1);
    expect(callsOf(gl, 'disableVertexAttribArray').map((call) => call.args[0])).toEqual([2]);

    frame.endPass();
    device.submit(frame);
    device.present();

    // createVertexArray 返回 null → OUT_OF_MEMORY。
    const broken = makeDevice();
    const p2 = makePipeline(broken.device);
    broken.gl.createVertexArray = () => null;
    const f2 = broken.device.beginFrame();
    const pass2 = f2.beginPass({ targets: [broken.device.getScreenRenderTarget().id] });
    pass2.setPipeline(p2);
    expectEngineError(() => pass2.draw(1), 'OUT_OF_MEMORY');
    f2.endPass();
    broken.device.submit(f2);
    broken.device.present();
  });
});

describe('WebGL2 G2c — draw 时绑定解析', () => {
  test('UBO 多 block：跨阶段共用 bindingPoint；BindGroup offset / size 传给 bindBufferRange', () => {
    const { gl, device } = makeDevice({ uniformBlockDataSize: 64 });
    const layout = createLayout(device, [
      {
        binding: 0,
        visibility: ['vertex', 'fragment'],
        kind: 'uniform-buffer',
      },
      { binding: 1, visibility: ['fragment'], kind: 'uniform-buffer' },
    ]);
    const pipeline = makePipeline(device, {
      bindGroupLayouts: [layout],
      vertexMeta: { uniformBlocks: [{ group: 0, binding: 0, glslName: 'Globals' }], textures: [] },
      fragmentMeta: {
        uniformBlocks: [
          { group: 0, binding: 0, glslName: 'Globals' },
          { group: 0, binding: 1, glslName: 'Material' },
        ],
        textures: [],
      },
    });
    const buffer = device.createBuffer({ size: 512, usage: ['uniform'] });
    const bufferGL = lastCreated(gl, 'buffer');
    const group = createGroup(device, {
      layout,
      entries: [
        { binding: 0, buffer, offsetBytes: 0, sizeBytes: 256 },
        { binding: 1, buffer, offsetBytes: 256, sizeBytes: 128 },
      ],
    });

    const frame = device.beginFrame();
    const pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    gl.clearCalls();
    pass.draw(3);
    expect(callsOf(gl, 'bindBufferRange')).toEqual([
      {
        method: 'bindBufferRange',
        args: [UNIFORM_BUFFER, 0, bufferGL, 0, 256],
      },
      {
        method: 'bindBufferRange',
        args: [UNIFORM_BUFFER, 1, bufferGL, 256, 128],
      },
    ]);
    expect(callsOf(gl, 'drawArrays')).toHaveLength(1);
    frame.endPass();
    device.submit(frame);
    device.present();
  });

  test('UBO 绑定范围小于 block UNIFORM_BLOCK_DATA_SIZE 报 INVALID_ARGUMENT', () => {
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
    const buffer = device.createBuffer({ size: 512, usage: ['uniform'] });
    const group = createGroup(device, {
      layout,
      entries: [{ binding: 0, buffer, offsetBytes: 0, sizeBytes: 32 }],
    });
    const frame = device.beginFrame();
    const pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    gl.clearCalls();
    expectEngineError(() => pass.draw(3), 'INVALID_ARGUMENT');
    expect(callsOf(gl, 'drawArrays')).toHaveLength(0);
    expect(callsOf(gl, 'bindBufferRange')).toHaveLength(0);

    // 零计数 draw 也完成绑定校验（仍抛 INVALID_ARGUMENT）。
    expectEngineError(() => pass.draw(0), 'INVALID_ARGUMENT');
    frame.endPass();
    device.submit(frame);
    device.present();
  });

  test('纹理 + sampler unit 分配；无 sampler 条目时 bindSampler(unit, null)', () => {
    const { gl, device } = makeDevice();
    const layout = createLayout(device, [
      { binding: 0, visibility: ['fragment'], kind: 'texture' },
      { binding: 1, visibility: ['fragment'], kind: 'texture' },
      { binding: 2, visibility: ['fragment'], kind: 'sampler' },
    ]);
    const pipeline = makePipeline(device, {
      bindGroupLayouts: [layout],
      fragmentMeta: {
        uniformBlocks: [],
        textures: [
          {
            kind: 'sampled-texture',
            glslName: 'u_albedo',
            texture: { group: 0, binding: 0 },
            sampler: { group: 0, binding: 2 },
          },
          {
            kind: 'sampled-texture',
            glslName: 'u_normal',
            texture: { group: 0, binding: 1 },
          },
        ],
      },
    });
    const markTexture = gl.createdHandles.length;
    const textureA = device.createTexture({ width: 2, height: 2, format: 'RGBA8' });
    const textureB = device.createTexture({ width: 2, height: 2, format: 'RGBA8' });
    const [textureAGL, textureBGL] = createdSince(gl, markTexture, 'texture');
    const markSampler = gl.createdHandles.length;
    const sampler = device.createSampler({});
    const [samplerGL] = createdSince(gl, markSampler, 'sampler');
    const group = createGroup(device, {
      layout,
      entries: [
        { binding: 0, texture: textureA },
        { binding: 1, texture: textureB },
        { binding: 2, sampler },
      ],
    });

    const frame = device.beginFrame();
    const pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    gl.clearCalls();
    pass.draw(3);

    expect(callsOf(gl, 'activeTexture').map((call) => call.args[0])).toEqual([
      TEXTURE0,
      TEXTURE0 + 1,
    ]);
    expect(callsOf(gl, 'bindTexture')).toEqual([
      { method: 'bindTexture', args: [TEXTURE_2D, textureAGL] },
      { method: 'bindTexture', args: [TEXTURE_2D, textureBGL] },
    ]);
    expect(callsOf(gl, 'bindSampler')).toEqual([
      { method: 'bindSampler', args: [0, samplerGL] },
      { method: 'bindSampler', args: [1, null] },
    ]);
    const activeIndex = gl.calls.findIndex((call) => call.method === 'activeTexture');
    const bindIndex = gl.calls.findIndex((call) => call.method === 'bindTexture');
    expect(activeIndex).toBeLessThan(bindIndex);

    frame.endPass();
    device.submit(frame);
    device.present();
  });

  test('同一纹理在 vertex/fragment 使用不同 sampler：两个 unit 绑定同一纹理与各自 sampler', () => {
    const { gl, device } = makeDevice();
    const layout = createLayout(device, [
      { binding: 0, visibility: ['vertex', 'fragment'], kind: 'texture' },
      { binding: 1, visibility: ['vertex'], kind: 'sampler' },
      { binding: 2, visibility: ['fragment'], kind: 'sampler' },
    ]);
    const pipeline = makePipeline(device, {
      bindGroupLayouts: [layout],
      vertexMeta: {
        uniformBlocks: [],
        textures: [
          {
            kind: 'sampled-texture',
            glslName: '_group_0_binding_0_vs',
            texture: { group: 0, binding: 0, name: 'albedo' },
            sampler: { group: 0, binding: 1, name: 'sampA' },
          },
        ],
      },
      fragmentMeta: {
        uniformBlocks: [],
        textures: [
          {
            kind: 'sampled-texture',
            glslName: '_group_0_binding_0_fs',
            texture: { group: 0, binding: 0, name: 'albedo' },
            sampler: { group: 0, binding: 2, name: 'sampB' },
          },
        ],
      },
    });
    const markTexture = gl.createdHandles.length;
    const texture = device.createTexture({ width: 2, height: 2, format: 'RGBA8' });
    const [textureGL] = createdSince(gl, markTexture, 'texture');
    const markSampler = gl.createdHandles.length;
    const samplerA = device.createSampler({});
    const samplerB = device.createSampler({});
    const [samplerAGL, samplerBGL] = createdSince(gl, markSampler, 'sampler');
    const group = createGroup(device, {
      layout,
      entries: [
        { binding: 0, texture },
        { binding: 1, sampler: samplerA },
        { binding: 2, sampler: samplerB },
      ],
    });

    const frame = device.beginFrame();
    const pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    gl.clearCalls();
    pass.draw(3);

    expect(callsOf(gl, 'activeTexture').map((call) => call.args[0])).toEqual([
      TEXTURE0,
      TEXTURE0 + 1,
    ]);
    expect(callsOf(gl, 'bindTexture')).toEqual([
      { method: 'bindTexture', args: [TEXTURE_2D, textureGL] },
      { method: 'bindTexture', args: [TEXTURE_2D, textureGL] },
    ]);
    expect(callsOf(gl, 'bindSampler')).toEqual([
      { method: 'bindSampler', args: [0, samplerAGL] },
      { method: 'bindSampler', args: [1, samplerBGL] },
    ]);

    frame.endPass();
    device.submit(frame);
    device.present();
  });

  test('RenderTarget colorTexture 绑定：resize 后使用新 GL 纹理（无需重建 BindGroup），destroy 后 draw 报 NOT_FOUND', () => {
    const { gl, device } = makeDevice();
    const layout = createLayout(device, [
      { binding: 0, visibility: ['fragment'], kind: 'texture' },
    ]);
    const pipeline = makePipeline(device, {
      bindGroupLayouts: [layout],
      fragmentMeta: {
        uniformBlocks: [],
        textures: [
          {
            kind: 'sampled-texture',
            glslName: 'u_input',
            texture: { group: 0, binding: 0 },
          },
        ],
      },
    });
    const markTarget = gl.createdHandles.length;
    const target = device.createRenderTarget({ width: 4, height: 4, colorFormat: 'RGBA8' });
    const colorTexture = target.colorTexture;
    if (colorTexture === null) throw new Error('离屏目标应有 colorTexture');
    const [firstGLTexture] = createdSince(gl, markTarget, 'texture');
    const group = createGroup(device, {
      layout,
      entries: [{ binding: 0, texture: colorTexture }],
    });

    let frame = device.beginFrame();
    let pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    gl.clearCalls();
    pass.draw(3);
    expect(callsOf(gl, 'bindTexture')).toEqual([
      { method: 'bindTexture', args: [TEXTURE_2D, firstGLTexture] },
    ]);
    frame.endPass();
    device.submit(frame);
    device.present();

    const markResize = gl.createdHandles.length;
    target.resize(8, 8);
    const [secondGLTexture] = createdSince(gl, markResize, 'texture');
    expect(secondGLTexture).not.toBe(firstGLTexture);

    frame = device.beginFrame();
    pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    gl.clearCalls();
    pass.draw(3);
    expect(callsOf(gl, 'bindTexture')).toEqual([
      { method: 'bindTexture', args: [TEXTURE_2D, secondGLTexture] },
    ]);
    frame.endPass();
    device.submit(frame);
    device.present();

    target.destroy();
    frame = device.beginFrame();
    pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    gl.clearCalls();
    expectEngineError(() => pass.draw(3), 'NOT_FOUND');
    expect(callsOf(gl, 'drawArrays')).toHaveLength(0);
    frame.endPass();
    device.submit(frame);
    device.present();
  });

  test('Buffer / Texture / Sampler 在 BindGroup 创建后 destroy，draw 报 NOT_FOUND', () => {
    // ── Buffer ──
    {
      const { device } = makeDevice({ uniformBlockDataSize: 64 });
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
      expectEngineError(() => pass.draw(3), 'NOT_FOUND');
      frame.endPass();
      device.submit(frame);
      device.present();
    }

    // ── Texture ──
    {
      const { device } = makeDevice();
      const layout = createLayout(device, [
        { binding: 0, visibility: ['fragment'], kind: 'texture' },
      ]);
      const pipeline = makePipeline(device, {
        bindGroupLayouts: [layout],
        fragmentMeta: {
          uniformBlocks: [],
          textures: [
            {
              kind: 'sampled-texture',
              glslName: 'u_tex',
              texture: { group: 0, binding: 0 },
            },
          ],
        },
      });
      const texture = device.createTexture({ width: 2, height: 2, format: 'RGBA8' });
      const group = createGroup(device, {
        layout,
        entries: [{ binding: 0, texture }],
      });
      device.destroy(texture);
      const frame = device.beginFrame();
      const pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, group);
      expectEngineError(() => pass.draw(3), 'NOT_FOUND');
      frame.endPass();
      device.submit(frame);
      device.present();
    }

    // ── Sampler ──
    {
      const { device } = makeDevice();
      const layout = createLayout(device, [
        { binding: 0, visibility: ['fragment'], kind: 'texture' },
        { binding: 1, visibility: ['fragment'], kind: 'sampler' },
      ]);
      const pipeline = makePipeline(device, {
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
      const texture = device.createTexture({ width: 2, height: 2, format: 'RGBA8' });
      const sampler = device.createSampler({});
      const group = createGroup(device, {
        layout,
        entries: [
          { binding: 0, texture },
          { binding: 1, sampler },
        ],
      });
      device.destroy(sampler);
      const frame = device.beginFrame();
      const pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, group);
      expectEngineError(() => pass.draw(3), 'NOT_FOUND');
      frame.endPass();
      device.submit(frame);
      device.present();
    }
  });
});

describe('WebGL2 G2c — 绘制前置校验、索引偏移对齐与零计数', () => {
  test('缺 pipeline / bind group / vertex buffer / index buffer → INVALID_STATE', () => {
    const { gl, device } = makeDevice();
    const layout = createLayout(device, [
      { binding: 0, visibility: ['fragment'], kind: 'texture' },
    ]);
    const texture = device.createTexture({ width: 2, height: 2, format: 'RGBA8' });
    const group = createGroup(device, {
      layout,
      entries: [{ binding: 0, texture }],
    });
    const pipeline = makePipeline(device, {
      bindGroupLayouts: [layout],
      vertexBuffers: [VERTEX_STRIDE_16],
    });
    const vertexBuffer = device.createBuffer({ size: 48, usage: ['vertex'] });
    const indexBuffer = device.createBuffer({ size: 16, usage: ['index'] });

    const frame = device.beginFrame();
    const pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });

    expectEngineError(() => pass.draw(3), 'INVALID_STATE');
    expectEngineError(() => pass.drawIndexed(3), 'INVALID_STATE');

    pass.setPipeline(pipeline);
    // 缺 bind group 槽位 0。
    expectEngineError(() => pass.draw(3), 'INVALID_STATE');
    pass.setBindGroup(0, group);
    // 缺 vertex buffer 槽位 0。
    expectEngineError(() => pass.draw(3), 'INVALID_STATE');
    pass.setVertexBuffer(0, vertexBuffer);
    // 未 setIndexBuffer。
    expectEngineError(() => pass.drawIndexed(3), 'INVALID_STATE');
    pass.setIndexBuffer(indexBuffer, 'uint16');

    gl.clearCalls();
    pass.draw(3);
    expect(callsOf(gl, 'drawArrays')).toHaveLength(1);
    pass.drawIndexed(3);
    expect(callsOf(gl, 'drawElements')).toHaveLength(1);

    // usage 校验。
    const wrongUsage = device.createBuffer({ size: 16, usage: ['uniform'] });
    expectEngineError(() => pass.setVertexBuffer(0, wrongUsage), 'INVALID_ARGUMENT');
    expectEngineError(() => pass.setIndexBuffer(wrongUsage, 'uint16'), 'INVALID_ARGUMENT');
    expectEngineError(() => pass.setVertexBuffer(-1, vertexBuffer), 'INVALID_ARGUMENT');
    expectEngineError(() => pass.setVertexBuffer(16, vertexBuffer), 'INVALID_ARGUMENT');
    expectEngineError(
      () => pass.setIndexBuffer(indexBuffer, 'uint8' as never),
      'INVALID_ARGUMENT',
    );

    frame.endPass();
    device.submit(frame);
    device.present();
  });

  test('参数非负整数与缓冲边界校验（与 Null 一致）', () => {
    const { device } = makeDevice();
    const pipeline = makePipeline(device, { vertexBuffers: [VERTEX_STRIDE_16] });
    const vertexBuffer = device.createBuffer({ size: 32, usage: ['vertex'] });
    const indexBuffer = device.createBuffer({ size: 8, usage: ['index'] });
    const frame = device.beginFrame();
    const pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
    pass.setPipeline(pipeline);
    pass.setVertexBuffer(0, vertexBuffer);
    pass.setIndexBuffer(indexBuffer, 'uint16');

    // 2 个顶点 × 16 = 32 刚好；3 个越界；firstVertex 1 + 2 个越界。
    expect(() => pass.draw(2)).not.toThrow();
    expectEngineError(() => pass.draw(3), 'INVALID_ARGUMENT');
    expectEngineError(() => pass.draw(2, 1, 1), 'INVALID_ARGUMENT');
    expectEngineError(() => pass.draw(-1), 'INVALID_ARGUMENT');
    expectEngineError(() => pass.draw(1.5), 'INVALID_ARGUMENT');
    expectEngineError(() => pass.draw(1, -1), 'INVALID_ARGUMENT');
    expectEngineError(() => pass.draw(1, 1, -1), 'INVALID_ARGUMENT');
    expectEngineError(() => pass.draw(1, 1, 0, -1), 'INVALID_ARGUMENT');
    expectEngineError(() => pass.draw('1' as never), 'INVALID_ARGUMENT');

    // 索引缓冲 8 字节：4 × uint16 刚好，5 越界；firstIndex 1 + 4 = 10 越界。
    expect(() => pass.drawIndexed(4)).not.toThrow();
    expectEngineError(() => pass.drawIndexed(5), 'INVALID_ARGUMENT');
    expectEngineError(() => pass.drawIndexed(4, 1, 1), 'INVALID_ARGUMENT');
    expectEngineError(() => pass.drawIndexed(-1), 'INVALID_ARGUMENT');
    expectEngineError(() => pass.drawIndexed(1, 1, -1), 'INVALID_ARGUMENT');

    pass.setVertexBuffer(0, vertexBuffer, 8);
    // offset 8 + 2 顶点 = 8 + 16 + 16? (2-1)*16 + 16 = 40 > 32。
    expectEngineError(() => pass.draw(2), 'INVALID_ARGUMENT');
    // offset 8 + 1 顶点 = 8 + 0 + 16 = 24 <= 32。
    expect(() => pass.draw(1)).not.toThrow();

    frame.endPass();
    device.submit(frame);
    device.present();
  });

  test('索引 offset 对齐：uint16 → 2 的倍数，uint32 → 4 的倍数（WebGL2 与 Null 一致）', () => {
    const { device } = makeDevice();
    const indexBuffer = device.createBuffer({ size: 16, usage: ['index'] });
    const frame = device.beginFrame();
    const pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
    expectEngineError(() => pass.setIndexBuffer(indexBuffer, 'uint16', 1), 'INVALID_ARGUMENT');
    expectEngineError(() => pass.setIndexBuffer(indexBuffer, 'uint16', 3), 'INVALID_ARGUMENT');
    expectEngineError(() => pass.setIndexBuffer(indexBuffer, 'uint32', 2), 'INVALID_ARGUMENT');
    expectEngineError(() => pass.setIndexBuffer(indexBuffer, 'uint32', 6), 'INVALID_ARGUMENT');
    expect(() => pass.setIndexBuffer(indexBuffer, 'uint16', 2)).not.toThrow();
    expect(() => pass.setIndexBuffer(indexBuffer, 'uint32', 4)).not.toThrow();
    expectEngineError(() => pass.setIndexBuffer(indexBuffer, 'uint16', -2), 'INVALID_ARGUMENT');
    frame.endPass();
    device.submit(frame);
    device.present();

    const nullDevice = new NullGraphicsDevice();
    const nullIndex = nullDevice.createBuffer({ size: 16, usage: ['index'] });
    const nullFrame = nullDevice.beginFrame();
    const nullPass = nullFrame.beginPass({ targets: [nullDevice.getScreenRenderTarget().id] });
    expectEngineError(
      () => nullPass.setIndexBuffer(nullIndex, 'uint16', 1),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => nullPass.setIndexBuffer(nullIndex, 'uint32', 2),
      'INVALID_ARGUMENT',
    );
    expect(() => nullPass.setIndexBuffer(nullIndex, 'uint16', 2)).not.toThrow();
    expect(() => nullPass.setIndexBuffer(nullIndex, 'uint32', 4)).not.toThrow();
    nullFrame.endPass();
    nullDevice.submit(nullFrame);
    nullDevice.present();
  });

  test('零计数 draw / drawIndexed 完成校验但不发 GL 绘制调用', () => {
    const { gl, device } = makeDevice();
    const pipeline = makePipeline(device, { vertexBuffers: [VERTEX_STRIDE_16] });
    const vertexBuffer = device.createBuffer({ size: 64, usage: ['vertex'] });
    const indexBuffer = device.createBuffer({ size: 8, usage: ['index'] });
    const frame = device.beginFrame();
    const pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
    pass.setPipeline(pipeline);
    pass.setVertexBuffer(0, vertexBuffer);
    pass.setIndexBuffer(indexBuffer, 'uint16');

    gl.clearCalls();
    pass.draw(0);
    pass.draw(3, 0);
    pass.drawIndexed(0);
    pass.drawIndexed(4, 0);
    expect(callsOf(gl, 'drawArrays')).toHaveLength(0);
    expect(callsOf(gl, 'drawArraysInstanced')).toHaveLength(0);
    expect(callsOf(gl, 'drawElements')).toHaveLength(0);
    expect(callsOf(gl, 'drawElementsInstanced')).toHaveLength(0);

    // 零计数仍做边界校验。
    expectEngineError(() => pass.draw(5, 0), 'INVALID_ARGUMENT');
    expectEngineError(
      () => {
        pass.setVertexBuffer(0, vertexBuffer, 64);
        pass.draw(1, 0);
      },
      'INVALID_ARGUMENT',
    );

    frame.endPass();
    device.submit(frame);
    device.present();
  });

  test('endPass 后任何 PassEncoder 指令抛 INVALID_STATE', () => {
    const { device } = makeDevice();
    const layout = createLayout(device, []);
    const pipeline = makePipeline(device, {
      bindGroupLayouts: [layout],
      vertexBuffers: [VERTEX_STRIDE_16],
    });
    const group = createGroup(device, { layout, entries: [] });
    const vertexBuffer = device.createBuffer({ size: 16, usage: ['vertex'] });
    const indexBuffer = device.createBuffer({ size: 8, usage: ['index'] });
    const frame = device.beginFrame();
    const pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.setVertexBuffer(0, vertexBuffer);
    pass.setIndexBuffer(indexBuffer, 'uint16');
    frame.endPass();

    expectEngineError(() => pass.setPipeline(pipeline), 'INVALID_STATE');
    expectEngineError(() => pass.setBindGroup(0, group), 'INVALID_STATE');
    expectEngineError(() => pass.setVertexBuffer(0, vertexBuffer), 'INVALID_STATE');
    expectEngineError(() => pass.setIndexBuffer(indexBuffer, 'uint16'), 'INVALID_STATE');
    expectEngineError(() => pass.setViewport(0, 0, 1, 1), 'INVALID_STATE');
    expectEngineError(() => pass.setScissorRect(0, 0, 1, 1), 'INVALID_STATE');
    expectEngineError(() => pass.draw(1), 'INVALID_STATE');
    expectEngineError(() => pass.drawIndexed(1), 'INVALID_STATE');

    device.submit(frame);
    device.present();
  });
});

describe('WebGL2 G2c — 帧状态机与 context loss', () => {
  test('标准循环 + 非法状态：重复 present / 未 submit present / pending beginFrame / active pass', () => {
    const { device } = makeDevice();
    const screen = device.getScreenRenderTarget();

    const frame = device.beginFrame();
    expectEngineError(() => device.beginFrame(), 'INVALID_STATE');
    expectEngineError(() => device.present(), 'INVALID_STATE');
    expectEngineError(
      () => device.abortFrame({ beginPass: () => { throw new Error('x'); }, endPass: () => {} }),
      'INVALID_STATE',
    );

    frame.beginPass({ targets: [screen.id] });
    expectEngineError(
      () => frame.beginPass({ targets: [screen.id] }),
      'INVALID_STATE',
    );
    expectEngineError(() => device.submit(frame), 'INVALID_STATE');
    expectEngineError(() => device.abortFrame(frame), 'INVALID_STATE');
    frame.endPass();
    expectEngineError(() => frame.endPass(), 'INVALID_STATE');

    const foreign: FrameEncoder = {
      beginPass: () => {
        throw new Error('unused');
      },
      endPass: () => {},
    };
    expectEngineError(() => device.submit(foreign), 'INVALID_STATE');
    device.submit(frame);
    expectEngineError(() => device.beginFrame(), 'INVALID_STATE');
    device.present();
    expectEngineError(() => device.present(), 'INVALID_STATE');

    // 提交后的 encoder 不能再次 submit / beginPass。
    expectEngineError(() => device.submit(frame), 'INVALID_STATE');
    expectEngineError(() => frame.beginPass({ targets: [screen.id] }), 'INVALID_STATE');

    // 下一帧可正常开始。
    const next = device.beginFrame();
    next.beginPass({ targets: [screen.id] });
    next.endPass();
    device.submit(next);
    device.present();
  });

  test('abortFrame：有打开 Pass 时拒绝；成功后不可 submit / 不可 beginPass；可开新帧', () => {
    const { device } = makeDevice();
    const screen = device.getScreenRenderTarget();
    const frame = device.beginFrame();
    frame.beginPass({ targets: [screen.id] });
    expectEngineError(() => device.abortFrame(frame), 'INVALID_STATE');
    frame.endPass();
    const foreign: FrameEncoder = { beginPass: () => { throw new Error('x'); }, endPass: () => {} };
    expectEngineError(() => device.abortFrame(foreign), 'INVALID_STATE');
    device.abortFrame(frame);
    expectEngineError(() => device.submit(frame), 'INVALID_STATE');
    expectEngineError(() => frame.beginPass({ targets: [screen.id] }), 'INVALID_STATE');
    expectEngineError(() => device.present(), 'INVALID_STATE');
    // 新帧可开始。
    const next = device.beginFrame();
    next.beginPass({ targets: [screen.id] });
    next.endPass();
    device.submit(next);
    device.present();
  });

  test('context loss 后 PassEncoder / FrameEncoder / 帧接口全部 INVALID_STATE；destroy 仍可清理', () => {
    const { gl, device } = makeDevice();
    const layout = createLayout(device, [
      { binding: 0, visibility: ['fragment'], kind: 'texture' },
      { binding: 1, visibility: ['fragment'], kind: 'sampler' },
    ]);
    const pipeline = makePipeline(device, {
      bindGroupLayouts: [layout],
      vertexBuffers: [VERTEX_STRIDE_16],
    });
    const fragmentPipeline = makePipeline(device, {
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
      vertexBuffers: [VERTEX_STRIDE_16],
    });
    const texture = device.createTexture({ width: 2, height: 2, format: 'RGBA8' });
    const sampler = device.createSampler({});
    const group = createGroup(device, {
      layout,
      entries: [
        { binding: 0, texture },
        { binding: 1, sampler },
      ],
    });
    const vertexBuffer = device.createBuffer({ size: 32, usage: ['vertex'] });
    const indexBuffer = device.createBuffer({ size: 16, usage: ['index'] });
    const screen = device.getScreenRenderTarget();

    const frame = device.beginFrame();
    const pass = frame.beginPass({ targets: [screen.id] });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.setVertexBuffer(0, vertexBuffer);
    pass.setIndexBuffer(indexBuffer, 'uint16');
    void fragmentPipeline;

    gl.setContextLost(true);
    gl.clearCalls();
    expectEngineError(() => pass.setPipeline(pipeline), 'INVALID_STATE');
    expectEngineError(() => pass.setBindGroup(0, group), 'INVALID_STATE');
    expectEngineError(() => pass.setVertexBuffer(0, vertexBuffer), 'INVALID_STATE');
    expectEngineError(() => pass.setIndexBuffer(indexBuffer, 'uint16'), 'INVALID_STATE');
    expectEngineError(() => pass.setViewport(0, 0, 1, 1), 'INVALID_STATE');
    expectEngineError(() => pass.setScissorRect(0, 0, 1, 1), 'INVALID_STATE');
    expectEngineError(() => pass.draw(1), 'INVALID_STATE');
    expectEngineError(() => pass.drawIndexed(1), 'INVALID_STATE');
    expectEngineError(() => frame.beginPass({ targets: [screen.id] }), 'INVALID_STATE');
    expectEngineError(() => frame.endPass(), 'INVALID_STATE');
    expectEngineError(() => device.beginFrame(), 'INVALID_STATE');
    expectEngineError(() => device.submit(frame), 'INVALID_STATE');
    expectEngineError(() => device.present(), 'INVALID_STATE');
    expectEngineError(() => device.abortFrame(frame), 'INVALID_STATE');

    // destroy 仍可清理句柄表，且不发 GL delete。
    device.destroy(group);
    device.destroy(pipeline);
    device.destroy(fragmentPipeline);
    device.destroy(sampler);
    device.destroy(texture);
    device.destroy(indexBuffer);
    device.destroy(vertexBuffer);
    expect(callsOf(gl, 'deleteBuffer')).toHaveLength(0);
    expect(callsOf(gl, 'deleteTexture')).toHaveLength(0);
    expect(callsOf(gl, 'deleteSampler')).toHaveLength(0);
    expect(callsOf(gl, 'deleteProgram')).toHaveLength(0);
    expectEngineError(() => device.destroy(pipeline), 'NOT_FOUND');
  });
});

describe('WebGL2 G2c — RenderGraph 集成', () => {
  test('RenderGraph.execute 在 WebGL2 fake 设备上执行 clear + setPipeline + draw', () => {
    const { gl, device } = makeDevice({ width: 200, height: 100 });
    const pipeline = makePipeline(device, {
      vertexBuffers: [
        {
          slot: 0,
          arrayStride: 8,
          attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x2' }],
        },
      ],
    });
    const vertexBuffer = device.createBuffer({ size: 24, usage: ['vertex'] });
    const screen = device.getScreenRenderTarget();
    const graph = new RenderGraph();
    graph.addPass({
      name: 'minimal',
      target: screen,
      inputs: [],
      clearColor: [0.25, 0.5, 0.75, 1],
      execute(context) {
        context.passEncoder.setPipeline(pipeline);
        context.passEncoder.setVertexBuffer(0, vertexBuffer);
        context.passEncoder.draw(3);
      },
    });

    gl.clearCalls();
    const report = graph.execute(device);
    expect(report.executed).toEqual(['minimal']);
    expect(report.degradations).toEqual([]);
    expect(callsOf(gl, 'bindFramebuffer')).toContainEqual({
      method: 'bindFramebuffer',
      args: [FRAMEBUFFER, null],
    });
    expect(callsOf(gl, 'clearColor')[0]?.args).toEqual([0.25, 0.5, 0.75, 1]);
    expect(callsOf(gl, 'clear')[0]?.args).toEqual([COLOR_BUFFER_BIT]);
    expect(callsOf(gl, 'drawArrays')).toEqual([
      { method: 'drawArrays', args: [TRIANGLES, 0, 3] },
    ]);
  });
});
