/**
 * EnvironmentSkyRenderer / EnvironmentWeatherRenderer 双后端测试（fake GL / fake WebGPU，等级 1）
 * + 构建期真实 naga GLSL 产物（临时目录）+ 真实 WGSL 资产。
 *
 * 覆盖：
 * - WebGL2（真实 `WebGL2GraphicsDevice` + `FakeWebGL2Context` + naga 生成 GLSL + meta）：
 *   着色器/管线/绑定创建、uniform block 查询与 BindingPlan、全屏三角形 `drawArrays(TRIANGLES,0,3)`、
 *   UBO 绑定同一 buffer、Sky 无混合 / Weather alpha 混合、共享 buffer 只上传一次、
 *   dispose 幂等且不销毁共享 buffer、构造失败清理、语言不匹配 CAPABILITY_UNAVAILABLE；
 * - WebGPU（真实 `WebGPUDevice` + `FakeWebGPUDevice` + 真实 WGSL 资产）：
 *   pipeline 描述（无顶点缓冲、entryPoint、格式、Sky blend 缺省 / Weather alpha 混合）、
 *   layout visibility / bind group 引用同一 uniform buffer、draw(3,1,0,0)、共享 buffer、
 *   dispose / 构造失败清理、语言不匹配；
 * - RenderGraph + 离屏 target 集成一次（Sky + Weather 同一 Pass 内顺序调用）。
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { EngineError } from '../packages/core/src/index';
import {
  EnvironmentController,
  environmentUniformBytes,
} from '../packages/environment/src/index';
import {
  EnvironmentSkyRenderer,
  EnvironmentUniformBuffer,
  EnvironmentWeatherRenderer,
  environmentShaderFromGenerated,
  environmentShaderFromWgsl,
  type EnvironmentShader,
} from '../packages/environment-renderer/src/index';
import {
  BLEND,
  CULL_FACE,
  DEPTH_TEST,
  FUNC_ADD,
  ONE,
  ONE_MINUS_SRC_ALPHA,
  RenderGraph,
  SRC_ALPHA,
  TRIANGLES,
  UNIFORM_BLOCK_DATA_SIZE,
  UNIFORM_BUFFER,
  WebGL2GraphicsDevice,
  WebGPUDevice,
  WebGPUShaderStage,
  type BindGroupDesc,
  type BindGroupHandle,
  type BindGroupLayoutDesc,
  type BindGroupLayoutHandle,
  type BufferDesc,
  type BufferHandle,
  type GraphicsDevice,
  type PassEncoder,
  type PipelineDesc,
  type PipelineHandle,
  type ResourceHandle,
  type ShaderBindingMeta,
  type ShaderDesc,
  type ShaderHandle,
} from '../packages/graphics/src/index';
import { buildShaders, REPO_ROOT } from '../tools/build-shaders';
import { FakeWebGL2Context } from './fixtures/webgl2-fake-context';
import { FakeWebGPUDevice, FakeWebGPUScreenProvider } from './fixtures/webgpu-fake-device';

const SKY_WGSL = readFileSync(join(REPO_ROOT, 'assets', 'shaders', 'environment-sky.wgsl'), 'utf8');
const WEATHER_WGSL = readFileSync(
  join(REPO_ROOT, 'assets', 'shaders', 'environment-weather.wgsl'),
  'utf8',
);
const SHADER_DIR = join(REPO_ROOT, 'assets', 'shaders');

class TrackingWebGL2Device extends WebGL2GraphicsDevice {
  readonly destroyedHandles: ResourceHandle[] = [];
  readonly bufferDescs: BufferDesc[] = [];
  readonly createdShaders: ShaderHandle[] = [];
  readonly createdLayouts: BindGroupLayoutHandle[] = [];
  readonly createdPipelines: PipelineHandle[] = [];
  readonly createdBindGroups: BindGroupHandle[] = [];

  override createBuffer(desc: BufferDesc): BufferHandle {
    this.bufferDescs.push(desc);
    return super.createBuffer(desc);
  }

  override createShader(desc: ShaderDesc): ShaderHandle {
    const handle = super.createShader(desc);
    this.createdShaders.push(handle);
    return handle;
  }

  override createBindGroupLayout(desc: BindGroupLayoutDesc): BindGroupLayoutHandle {
    const handle = super.createBindGroupLayout(desc);
    this.createdLayouts.push(handle);
    return handle;
  }

  override createRenderPipeline(desc: PipelineDesc): PipelineHandle {
    const handle = super.createRenderPipeline(desc);
    this.createdPipelines.push(handle);
    return handle;
  }

  override createBindGroup(desc: BindGroupDesc): BindGroupHandle {
    const handle = super.createBindGroup(desc);
    this.createdBindGroups.push(handle);
    return handle;
  }

  override destroy(handle: ResourceHandle): void {
    this.destroyedHandles.push(handle);
    super.destroy(handle);
  }
}

class TrackingWebGPUDevice extends WebGPUDevice {
  readonly destroyedHandles: ResourceHandle[] = [];
  readonly createdShaders: ShaderHandle[] = [];
  readonly createdLayouts: BindGroupLayoutHandle[] = [];
  readonly createdPipelines: PipelineHandle[] = [];
  readonly createdBindGroups: BindGroupHandle[] = [];

  override createShader(desc: ShaderDesc): ShaderHandle {
    const handle = super.createShader(desc);
    this.createdShaders.push(handle);
    return handle;
  }

  override createBindGroupLayout(desc: BindGroupLayoutDesc): BindGroupLayoutHandle {
    const handle = super.createBindGroupLayout(desc);
    this.createdLayouts.push(handle);
    return handle;
  }

  override createRenderPipeline(desc: PipelineDesc): PipelineHandle {
    const handle = super.createRenderPipeline(desc);
    this.createdPipelines.push(handle);
    return handle;
  }

  override createBindGroup(desc: BindGroupDesc): BindGroupHandle {
    const handle = super.createBindGroup(desc);
    this.createdBindGroups.push(handle);
    return handle;
  }

  override destroy(handle: ResourceHandle): void {
    this.destroyedHandles.push(handle);
    super.destroy(handle);
  }
}

function expectEngineError(action: () => unknown, code: EngineError['code']): EngineError {
  let caught: unknown;
  try {
    action();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(EngineError);
  const engineError = caught as EngineError;
  expect(engineError.code).toBe(code);
  expect(engineError.hint).toBeTruthy();
  return engineError;
}

function glCallsOf(gl: FakeWebGL2Context, method: string): readonly { readonly args: readonly unknown[] }[] {
  return gl.calls.filter((call) => call.method === method);
}

function glCallsSince(
  gl: FakeWebGL2Context,
  mark: number,
  method?: string,
): readonly { readonly method: string; readonly args: readonly unknown[] }[] {
  return gl.calls.slice(mark).filter((call) => method === undefined || call.method === method);
}

function bytesOf(data: ArrayBuffer | ArrayBufferView): Uint8Array {
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return new Uint8Array(data);
}

interface WebGPUWriteRecord {
  readonly bufferOffset: number;
  readonly data: ArrayBuffer | ArrayBufferView;
}

function webgpuWriteCalls(fake: FakeWebGPUDevice): WebGPUWriteRecord[] {
  return fake.queueCalls
    .filter((call): call is Extract<(typeof fake.queueCalls)[number], { kind: 'writeBuffer' }> =>
      call.kind === 'writeBuffer',
    )
    .map((call) => ({ bufferOffset: call.bufferOffset, data: call.data }));
}

function nativePassOf(pass: unknown): unknown {
  const candidate = pass as { readonly nativePass?: unknown } | null;
  if (candidate !== null && typeof candidate === 'object' && candidate.nativePass !== undefined) {
    return candidate.nativePass;
  }
  return pass;
}

function passCallsOf(
  fake: FakeWebGPUDevice,
  pass: unknown,
): readonly { readonly method: string; readonly args: readonly unknown[] }[] {
  const native = nativePassOf(pass);
  return fake.renderPassCalls.filter((call) => call.pass === native);
}

interface FakePipelineDescriptor {
  readonly label?: string;
  readonly vertex: {
    readonly entryPoint?: string;
    readonly buffers?: readonly unknown[];
  };
  readonly fragment: {
    readonly entryPoint?: string;
    readonly targets: readonly {
      readonly format: string;
      readonly blend?: {
        readonly color: {
          readonly operation: string;
          readonly srcFactor: string;
          readonly dstFactor: string;
        };
        readonly alpha: {
          readonly operation: string;
          readonly srcFactor: string;
          readonly dstFactor: string;
        };
      };
    }[];
  };
  readonly primitive: {
    readonly topology: string;
    readonly cullMode: string;
    readonly frontFace: string;
  };
  readonly multisample: { readonly count: number };
  readonly depthStencil?: unknown;
}

interface FakeBindGroupLayoutDescriptor {
  readonly entries: readonly {
    readonly binding: number;
    readonly visibility: number;
    readonly buffer?: { readonly type: string };
  }[];
}

interface FakeBindGroupDescriptor {
  readonly entries: readonly {
    readonly binding: number;
    readonly resource: {
      readonly buffer?: unknown;
      readonly offset?: number;
      readonly size?: number;
    };
  }[];
}

interface FakeShaderModuleDescriptor {
  readonly label?: string;
  readonly code?: string;
}

interface WebGL2EnvHarness {
  readonly gl: FakeWebGL2Context;
  readonly device: TrackingWebGL2Device;
  readonly controller: EnvironmentController;
  readonly uniforms: EnvironmentUniformBuffer;
  readonly skyShader: EnvironmentShader;
  readonly weatherShader: EnvironmentShader;
}

interface WebGPUEnvHarness {
  readonly fake: FakeWebGPUDevice;
  readonly screen: FakeWebGPUScreenProvider;
  readonly device: TrackingWebGPUDevice;
  readonly controller: EnvironmentController;
  readonly uniforms: EnvironmentUniformBuffer;
}

let tempDir = '';
let skyMeta: unknown;
let weatherMeta: unknown;
let skyFiles: Record<string, string>;
let weatherFiles: Record<string, string>;
let skyGlslShader: EnvironmentShader;
let weatherGlslShader: EnvironmentShader;
const skyWgslShader = environmentShaderFromWgsl(SKY_WGSL);
const weatherWgslShader = environmentShaderFromWgsl(WEATHER_WGSL);

beforeAll(async () => {
  tempDir = mkdtempSync(join(tmpdir(), 'vento-env-renderer-pass-'));
  await buildShaders({
    inputDir: SHADER_DIR,
    outputDir: tempDir,
    files: [join(SHADER_DIR, 'environment-sky.wgsl'), join(SHADER_DIR, 'environment-weather.wgsl')],
    verbose: false,
  });
  const load = (name: string): { meta: unknown; files: Record<string, string> } => {
    const meta = JSON.parse(readFileSync(join(tempDir, `${name}.webgl2.meta.json`), 'utf8')) as unknown;
    const files: Record<string, string> = {};
    for (const stage of ['vertex', 'fragment'] as const) {
      const file = `${name}.${stage}.webgl2.glsl`;
      files[file] = readFileSync(join(tempDir, file), 'utf8');
    }
    return { meta, files };
  };
  const sky = load('environment-sky');
  const weather = load('environment-weather');
  skyMeta = sky.meta;
  skyFiles = sky.files;
  weatherMeta = weather.meta;
  weatherFiles = weather.files;
  skyGlslShader = environmentShaderFromGenerated(skyMeta, skyFiles);
  weatherGlslShader = environmentShaderFromGenerated(weatherMeta, weatherFiles);
});

afterAll(() => {
  if (tempDir.length > 0) {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

function makeWebGL2Harness(preset?: unknown): WebGL2EnvHarness {
  const gl = new FakeWebGL2Context({ uniformBlockDataSize: 96 });
  const device = new TrackingWebGL2Device(gl);
  const controller = new EnvironmentController({ initial: preset });
  const uniforms = new EnvironmentUniformBuffer(device, controller);
  return {
    gl,
    device,
    controller,
    uniforms,
    skyShader: skyGlslShader,
    weatherShader: weatherGlslShader,
  };
}

function makeWebGPUHarness(preset?: unknown): WebGPUEnvHarness {
  const fake = new FakeWebGPUDevice();
  const screen = new FakeWebGPUScreenProvider({ device: fake, width: 320, height: 180 });
  const device = new TrackingWebGPUDevice(fake, { screen });
  const controller = new EnvironmentController({ initial: preset });
  const uniforms = new EnvironmentUniformBuffer(device, controller);
  return { fake, screen, device, controller, uniforms };
}

function runFrame(device: GraphicsDevice, draw: (pass: PassEncoder) => void): void {
  runPasses(device, [draw]);
}

/** 同一帧内为每个 draw 回调开启独立 Pass（引擎要求跨管线切换时已绑定槽位 layout 一致）。 */
function runPasses(device: GraphicsDevice, draws: readonly ((pass: PassEncoder) => void)[]): void {
  const encoder = device.beginFrame();
  const targetId = device.getScreenRenderTarget().id;
  const clearColor: readonly [number, number, number, number] = [0, 0, 0, 1];
  draws.forEach((draw, index) => {
    const pass =
      index === 0
        ? encoder.beginPass({ targets: [targetId], clearColor })
        : encoder.beginPass({ targets: [targetId] });
    draw(pass);
    encoder.endPass();
  });
  device.submit(encoder);
  device.present();
}

describe('WebGL2（fake GL + naga GLSL）：Sky / Weather 渲染器', () => {
  test('构造创建 shader / layout / pipeline / bindgroup，block 查询与 BindingPlan 正确', () => {
    const { gl, device, uniforms } = makeWebGL2Harness();
    expect(uniforms.uploadCount).toBe(1);
    const sky = new EnvironmentSkyRenderer(device, uniforms, { shader: skyGlslShader });

    expect(sky.disposed).toBe(false);
    const shaderSources = glCallsOf(gl, 'shaderSource');
    expect(shaderSources).toHaveLength(2);
    expect(shaderSources[0]!.args[1]).toBe(skyGlslShader.vertexCode);
    expect(shaderSources[1]!.args[1]).toBe(skyGlslShader.fragmentCode);
    expect(String(shaderSources[0]!.args[1])).toContain('gl_VertexID');
    expect(String(shaderSources[1]!.args[1])).toContain('layout(std140) uniform EnvironmentUniforms_block_0Fragment');

    expect(glCallsOf(gl, 'createProgram')).toHaveLength(1);
    expect(glCallsOf(gl, 'linkProgram')).toHaveLength(1);
    const blockIndexCalls = glCallsOf(gl, 'getUniformBlockIndex');
    expect(
      blockIndexCalls.some((call) => call.args[1] === 'EnvironmentUniforms_block_0Fragment'),
    ).toBe(true);
    const blockSizeCalls = glCallsOf(gl, 'getActiveUniformBlockParameter');
    expect(blockSizeCalls.some((call) => call.args[2] === UNIFORM_BLOCK_DATA_SIZE)).toBe(true);
    const blockBindings = glCallsOf(gl, 'uniformBlockBinding');
    expect(blockBindings.length).toBeGreaterThanOrEqual(1);
    expect(blockBindings[blockBindings.length - 1]!.args[2]).toBe(0);

    // 只有共享 uniform buffer 一个 Buffer；bind group 引用它（绘制时验证 gl buffer 同一对象）。
    const buffers = gl.createdHandles.filter((record) => record.kind === 'buffer');
    expect(buffers).toHaveLength(1);
    expect(device.bufferDescs).toEqual([
      { label: 'environment-uniforms', size: 96, usage: ['uniform', 'copy-dst'] },
    ]);

    // 构造不应销毁共享 buffer。
    expect(device.destroyedHandles).not.toContain(uniforms.handle);
    sky.dispose();
  });

  test('WebGL2 sky 渲染：drawArrays(TRIANGLES,0,3)、bindBufferRange 共享 UBO、blend none / depth off', () => {
    const { gl, device, uniforms } = makeWebGL2Harness();
    const uniformGlBuffer = gl.createdHandles.find((record) => record.kind === 'buffer')!.handle;
    const sky = new EnvironmentSkyRenderer(device, uniforms, { shader: skyGlslShader });
    const mark = gl.calls.length;

    runFrame(device, (pass) => {
      sky.render(pass);
    });

    const slice = glCallsSince(gl, mark);
    const draws = slice.filter((call) => call.method === 'drawArrays');
    expect(draws).toHaveLength(1);
    expect(draws[0]!.args).toEqual([TRIANGLES, 0, 3]);
    expect(slice.filter((call) => call.method === 'drawArraysInstanced')).toHaveLength(0);
    expect(slice.filter((call) => call.method === 'setVertexBuffer')).toHaveLength(0);

    const ranges = slice.filter((call) => call.method === 'bindBufferRange');
    expect(ranges).toHaveLength(1);
    expect(ranges[0]!.args).toEqual([UNIFORM_BUFFER, 0, uniformGlBuffer, 0, 96]);

    // blend none：disable(BLEND)，不调用 blendFuncSeparate。
    expect(slice.some((call) => call.method === 'disable' && call.args[0] === BLEND)).toBe(true);
    expect(slice.some((call) => call.method === 'enable' && call.args[0] === BLEND)).toBe(false);
    expect(slice.filter((call) => call.method === 'blendFuncSeparate')).toHaveLength(0);
    // depthTest / depthWrite false、cull none。
    expect(slice.some((call) => call.method === 'disable' && call.args[0] === DEPTH_TEST)).toBe(true);
    expect(slice.some((call) => call.method === 'disable' && call.args[0] === CULL_FACE)).toBe(true);
    expect(slice.some((call) => call.method === 'depthMask' && call.args[0] === false)).toBe(true);

    // 环境版本未变化：整个渲染过程不写 UBO（只有构造时的初始上传）。
    expect(slice.filter((call) => call.method === 'bufferSubData')).toHaveLength(0);
    expect(uniforms.uploadCount).toBe(1);
    expect(sky.getStats()).toEqual({ drawCount: 1, uniformUploadCount: 0, disposed: false });
    sky.dispose();
  });

  test('WebGL2 weather 渲染：alpha blend 映射 + 同一共享 UBO', () => {
    const { gl, device, uniforms } = makeWebGL2Harness();
    const uniformGlBuffer = gl.createdHandles.find((record) => record.kind === 'buffer')!.handle;
    const sky = new EnvironmentSkyRenderer(device, uniforms, { shader: skyGlslShader });
    const weather = new EnvironmentWeatherRenderer(device, uniforms, {
      shader: weatherGlslShader,
    });
    const mark = gl.calls.length;

    runPasses(device, [
      (pass) => sky.render(pass),
      (pass) => weather.render(pass),
    ]);

    const slice = glCallsSince(gl, mark);
    const draws = slice.filter((call) => call.method === 'drawArrays');
    expect(draws).toHaveLength(2);
    expect(draws[0]!.args).toEqual([TRIANGLES, 0, 3]);
    expect(draws[1]!.args).toEqual([TRIANGLES, 0, 3]);

    const ranges = slice.filter((call) => call.method === 'bindBufferRange');
    expect(ranges).toHaveLength(2);
    expect(ranges[0]!.args).toEqual([UNIFORM_BUFFER, 0, uniformGlBuffer, 0, 96]);
    expect(ranges[1]!.args).toEqual([UNIFORM_BUFFER, 0, uniformGlBuffer, 0, 96]);

    // Sky Pass 无混合；Weather Pass alpha 混合。
    expect(slice.some((call) => call.method === 'disable' && call.args[0] === BLEND)).toBe(true);
    const blendEnables = slice.filter((call) => call.method === 'enable' && call.args[0] === BLEND);
    expect(blendEnables).toHaveLength(1);
    const blendFuncs = slice.filter((call) => call.method === 'blendFuncSeparate');
    expect(blendFuncs).toHaveLength(1);
    expect(blendFuncs[0]!.args).toEqual([
      SRC_ALPHA,
      ONE_MINUS_SRC_ALPHA,
      ONE,
      ONE_MINUS_SRC_ALPHA,
    ]);
    expect(slice.some((call) => call.method === 'blendEquation' && call.args[0] === FUNC_ADD)).toBe(true);

    // 共享 buffer 同版本：两个 pass 均不上传。
    expect(slice.filter((call) => call.method === 'bufferSubData')).toHaveLength(0);
    expect(uniforms.uploadCount).toBe(1);
    expect(sky.getStats()).toEqual({ drawCount: 1, uniformUploadCount: 0, disposed: false });
    expect(weather.getStats()).toEqual({ drawCount: 1, uniformUploadCount: 0, disposed: false });

    sky.dispose();
    weather.dispose();
  });

  test('WebGL2 多 pass 共享 buffer：同版本只上传一次，版本变化后第一个 pass 上传一次', () => {
    const { gl, device, controller, uniforms } = makeWebGL2Harness();
    const sky = new EnvironmentSkyRenderer(device, uniforms, { shader: skyGlslShader });
    const weather = new EnvironmentWeatherRenderer(device, uniforms, {
      shader: weatherGlslShader,
    });

    expect(glCallsOf(gl, 'bufferSubData')).toHaveLength(1);
    runPasses(device, [
      (pass) => sky.render(pass),
      (pass) => weather.render(pass),
    ]);
    expect(glCallsOf(gl, 'bufferSubData')).toHaveLength(1);
    expect(uniforms.uploadCount).toBe(1);

    controller.setWeather({ type: 'rain', intensity: 0.7, wind: { direction: [1, 0], speed: 2 } });
    expect(uniforms.sync()).toBe(true);
    expect(uniforms.uploadCount).toBe(2);

    // 回到版本一致状态：再次渲染两 pass 不应再上传。
    const mark = gl.calls.length;
    runPasses(device, [
      (pass) => sky.render(pass),
      (pass) => weather.render(pass),
    ]);
    expect(glCallsSince(gl, mark, 'bufferSubData')).toHaveLength(0);
    expect(uniforms.uploadCount).toBe(2);

    // 版本变化后，同一帧两个 pass 中第一个 sync 上传一次，第二个不再上传。
    controller.setAtmosphere(0.6);
    const mark2 = gl.calls.length;
    runPasses(device, [
      (pass) => sky.render(pass),
      (pass) => weather.render(pass),
    ]);
    const writes = glCallsSince(gl, mark2, 'bufferSubData');
    expect(writes).toHaveLength(1);
    expect(writes[0]!.args[0]).toBe(UNIFORM_BUFFER);
    expect(writes[0]!.args[1]).toBe(0);
    const written = bytesOf(writes[0]!.args[2] as ArrayBuffer | ArrayBufferView);
    expect(Array.from(written)).toEqual(Array.from(environmentUniformBytes(controller.uniforms)));
    expect(uniforms.uploadCount).toBe(3);
    expect(sky.getStats()).toEqual({ drawCount: 3, uniformUploadCount: 1, disposed: false });
    expect(weather.getStats()).toEqual({ drawCount: 3, uniformUploadCount: 0, disposed: false });

    sky.dispose();
    weather.dispose();
  });

  test('WebGL2 dispose：幂等销毁自有资源、不销毁共享 buffer、无泄漏、之后 render 抛 INVALID_STATE', () => {
    const gl = new FakeWebGL2Context({ uniformBlockDataSize: 96 });
    const device = new TrackingWebGL2Device(gl);
    const controller = new EnvironmentController();
    const createdMark = gl.createdHandles.length;
    const deletedMark = gl.deletedHandles.length;
    const uniforms = new EnvironmentUniformBuffer(device, controller);
    const sky = new EnvironmentSkyRenderer(device, uniforms, { shader: skyGlslShader });
    const weather = new EnvironmentWeatherRenderer(device, uniforms, {
      shader: weatherGlslShader,
    });

    const uniformsHandle = uniforms.handle;
    const destroyedBefore = device.destroyedHandles.length;
    sky.dispose();
    sky.dispose();
    expect(sky.disposed).toBe(true);
    expect(sky.getStats()).toEqual({ drawCount: 0, uniformUploadCount: 0, disposed: true });
    const skyDestroyed = device.destroyedHandles.slice(destroyedBefore);
    expect(skyDestroyed).toHaveLength(5);
    expect(new Set(skyDestroyed)).toEqual(
      new Set([
        device.createdShaders[0]!,
        device.createdShaders[1]!,
        device.createdLayouts[0]!,
        device.createdPipelines[0]!,
        device.createdBindGroups[0]!,
      ]),
    );
    expect(skyDestroyed).not.toContain(uniformsHandle);
    expect(glCallsOf(gl, 'deleteProgram')).toHaveLength(1);

    const disposedError = expectEngineError(
      () => sky.render({} as PassEncoder),
      'INVALID_STATE',
    );
    expect(disposedError.hint).toContain('dispose');

    // 共享 buffer 与天气 pass 仍然可用。
    runFrame(device, (pass) => weather.render(pass));
    expect(glCallsOf(gl, 'drawArrays')).toHaveLength(1);
    expect(weather.getStats()).toEqual({ drawCount: 1, uniformUploadCount: 0, disposed: false });

    const destroyedBeforeWeather = device.destroyedHandles.length;
    weather.dispose();
    weather.dispose();
    const weatherDestroyed = device.destroyedHandles.slice(destroyedBeforeWeather);
    expect(weatherDestroyed).toHaveLength(5);
    expect(new Set(weatherDestroyed)).toEqual(
      new Set([
        device.createdShaders[2]!,
        device.createdShaders[3]!,
        device.createdLayouts[1]!,
        device.createdPipelines[1]!,
        device.createdBindGroups[1]!,
      ]),
    );
    expect(device.destroyedHandles).not.toContain(uniformsHandle);

    uniforms.dispose();
    uniforms.dispose();

    // 无泄漏：本次创建的 renderer 自有 GL 对象（1 buffer + 4 shader + 2 program）全部删除；
    // 多余的一个 vertex-array 是设备级默认 VAO（跨帧复用，不归 renderer 所有）。
    const createdSince = gl.createdHandles
      .slice(createdMark)
      .filter((record) => record.kind !== 'vertex-array');
    const deletedSince = gl.deletedHandles
      .slice(deletedMark)
      .filter((record) => record.kind !== 'vertex-array');
    expect(createdSince).toHaveLength(7);
    expect(deletedSince).toHaveLength(7);
    expect(new Set(createdSince.map((record) => record.handle))).toEqual(
      new Set(deletedSince.map((record) => record.handle)),
    );
    expect(device.destroyedHandles.filter((handle) => handle === uniformsHandle)).toHaveLength(1);
  });

  test('WebGL2 构造失败清理：pipeline link 失败 / meta 与 layout 不匹配 → 销毁已创建句柄、不销毁共享 buffer', () => {
    // 1) pipeline link 失败（programLinkResult=false）
    const gl = new FakeWebGL2Context({ uniformBlockDataSize: 96, programLinkResult: false });
    const device = new TrackingWebGL2Device(gl);
    const controller = new EnvironmentController();
    const uniforms = new EnvironmentUniformBuffer(device, controller);
    const destroyedBefore = device.destroyedHandles.length;
    const error = expectEngineError(
      () => new EnvironmentSkyRenderer(device, uniforms, { shader: skyGlslShader }),
      'INVALID_ARGUMENT',
    );
    expect(error.message).toContain('链接失败');
    const destroyed = device.destroyedHandles.slice(destroyedBefore);
    expect(destroyed).toHaveLength(3);
    expect(new Set(destroyed)).toEqual(
      new Set([
        device.createdShaders[0]!,
        device.createdShaders[1]!,
        device.createdLayouts[0]!,
      ]),
    );
    expect(destroyed).not.toContain(uniforms.handle);
    expect(glCallsOf(gl, 'deleteShader')).toHaveLength(2);
    expect(gl.createdHandles.filter((record) => record.kind === 'shader')).toHaveLength(2);
    expect(gl.deletedHandles.filter((record) => record.kind === 'shader')).toHaveLength(2);

    // 2) binding meta 引用的 binding 不在 layout → BindingPlan 失败
    const gl2 = new FakeWebGL2Context({ uniformBlockDataSize: 96 });
    const device2 = new TrackingWebGL2Device(gl2);
    const controller2 = new EnvironmentController();
    const uniforms2 = new EnvironmentUniformBuffer(device2, controller2);
    const badBindings: ShaderBindingMeta = {
      uniformBlocks: [
        {
          group: 0,
          binding: 1,
          name: 'environment',
          glslName: 'EnvironmentUniforms_block_0Fragment',
        },
      ],
      textures: [],
    };
    const badShader: EnvironmentShader = {
      ...skyGlslShader,
      fragmentBindings: badBindings,
    };
    const destroyedBefore2 = device2.destroyedHandles.length;
    expectEngineError(
      () => new EnvironmentWeatherRenderer(device2, uniforms2, { shader: badShader }),
      'INVALID_ARGUMENT',
    );
    const destroyed2 = device2.destroyedHandles.slice(destroyedBefore2);
    expect(destroyed2).toHaveLength(3);
    expect(new Set(destroyed2)).toEqual(
      new Set([
        device2.createdShaders[0]!,
        device2.createdShaders[1]!,
        device2.createdLayouts[0]!,
      ]),
    );
    expect(destroyed2).not.toContain(uniforms2.handle);
  });

  test('WebGL2 非法参数 / 语言不匹配：INVALID_ARGUMENT / CAPABILITY_UNAVAILABLE 且不创建或泄漏资源', () => {
    const { gl, device, uniforms } = makeWebGL2Harness();
    const createdBefore = gl.createdHandles.length;
    const destroyedBefore = device.destroyedHandles.length;

    expectEngineError(
      () => new EnvironmentSkyRenderer(null as unknown as GraphicsDevice, uniforms, { shader: skyGlslShader }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        new EnvironmentSkyRenderer(
          device,
          {} as unknown as EnvironmentUniformBuffer,
          { shader: skyGlslShader },
        ),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        new EnvironmentSkyRenderer(
          device,
          uniforms,
          null as unknown as { shader: EnvironmentShader },
        ),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        new EnvironmentSkyRenderer(
          device,
          uniforms,
          { shader: null as unknown as EnvironmentShader },
        ),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        new EnvironmentSkyRenderer(device, uniforms, {
          shader: { ...skyGlslShader, vertexCode: '   ' },
        }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        new EnvironmentSkyRenderer(device, uniforms, {
          shader: {
            ...skyGlslShader,
            vertexBindings: { uniformBlocks: 'bad' } as unknown as ShaderBindingMeta,
          },
        }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        new EnvironmentSkyRenderer(device, uniforms, {
          shader: skyGlslShader,
          blend: 42 as unknown as 'alpha',
        }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        new EnvironmentSkyRenderer(device, uniforms, {
          shader: skyGlslShader,
          label: 42 as unknown as string,
        }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        new EnvironmentSkyRenderer(device, uniforms, {
          shader: skyGlslShader,
          colorFormat: 42 as unknown as 'RGBA8',
        }),
      'INVALID_ARGUMENT',
    );

    // 语言不匹配：WGSL 着色器交给只支持 GLSL 变体的设备 → 设备按 caps.shaderLanguage 拒绝。
    const capabilityError = expectEngineError(
      () => new EnvironmentSkyRenderer(device, uniforms, { shader: skyWgslShader }),
      'CAPABILITY_UNAVAILABLE',
    );
    expect(capabilityError.hint).toBeTruthy();

    expect(gl.createdHandles.slice(createdBefore)).toHaveLength(0);
    expect(device.destroyedHandles.slice(destroyedBefore)).toHaveLength(0);
  });
});

describe('WebGPU（fake WebGPU + 真实 WGSL）：Sky / Weather 渲染器', () => {
  test('构造创建真实 WGSL shader 模块、layout、pipeline、bindgroup，描述符字段正确', () => {
    const { fake, device, uniforms } = makeWebGPUHarness();
    const nativeBuffer = fake.createdOf('buffer')[0]!.handle;
    const sky = new EnvironmentSkyRenderer(device, uniforms, { shader: skyWgslShader });
    const weather = new EnvironmentWeatherRenderer(device, uniforms, {
      shader: weatherWgslShader,
    });

    const modules = fake.createdOf('shader-module');
    expect(modules).toHaveLength(4);
    const moduleDescriptors = modules.map((record) => record.descriptor as FakeShaderModuleDescriptor);
    expect(moduleDescriptors.map((desc) => desc.label)).toEqual([
      'environment-sky:vertex',
      'environment-sky:fragment',
      'environment-weather:vertex',
      'environment-weather:fragment',
    ]);
    expect(moduleDescriptors[0]!.code).toBe(SKY_WGSL);
    expect(moduleDescriptors[1]!.code).toBe(SKY_WGSL);
    expect(moduleDescriptors[2]!.code).toBe(WEATHER_WGSL);
    expect(moduleDescriptors[3]!.code).toBe(WEATHER_WGSL);

    const layouts = fake.createdOf('bind-group-layout');
    expect(layouts).toHaveLength(2);
    for (const layout of layouts) {
      const desc = layout.descriptor as FakeBindGroupLayoutDescriptor;
      expect(desc.entries).toHaveLength(1);
      expect(desc.entries[0]).toMatchObject({
        binding: 0,
        visibility: WebGPUShaderStage.VERTEX | WebGPUShaderStage.FRAGMENT,
      });
      expect(desc.entries[0]!.buffer).toEqual({ type: 'uniform' });
    }

    const pipelines = fake.createdOf('render-pipeline');
    expect(pipelines).toHaveLength(2);
    const skyPipeline = pipelines[0]!.descriptor as FakePipelineDescriptor;
    const weatherPipeline = pipelines[1]!.descriptor as FakePipelineDescriptor;
    expect(skyPipeline.label).toBe('environment-sky:pipeline');
    expect(skyPipeline.vertex.entryPoint).toBe('vs_main');
    expect(skyPipeline.fragment.entryPoint).toBe('fs_main');
    expect(skyPipeline.vertex.buffers ?? []).toEqual([]);
    expect(skyPipeline.primitive).toEqual({
      topology: 'triangle-list',
      frontFace: 'ccw',
      cullMode: 'none',
    });
    expect(skyPipeline.multisample).toEqual({ count: 1 });
    expect(skyPipeline.depthStencil).toBeUndefined();
    expect(skyPipeline.fragment.targets).toHaveLength(1);
    expect(skyPipeline.fragment.targets[0]!.format).toBe('rgba8unorm');
    expect(skyPipeline.fragment.targets[0]!.blend).toBeUndefined();

    expect(weatherPipeline.label).toBe('environment-weather:pipeline');
    expect(weatherPipeline.fragment.targets[0]!.format).toBe('rgba8unorm');
    expect(weatherPipeline.fragment.targets[0]!.blend).toEqual({
      color: { operation: 'add', srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha' },
      alpha: { operation: 'add', srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
    });

    const bindGroups = fake.createdOf('bind-group');
    expect(bindGroups).toHaveLength(2);
    for (const bindGroup of bindGroups) {
      const desc = bindGroup.descriptor as FakeBindGroupDescriptor;
      expect(desc.entries).toHaveLength(1);
      expect(desc.entries[0]).toMatchObject({ binding: 0 });
      expect(desc.entries[0]!.resource).toEqual({ buffer: nativeBuffer, offset: 0, size: 96 });
    }

    // 真实 WGSL 在 WebGPU 设备上被接受（fake 不编译，但源码 / 入口点 / 结构通过设备校验）。
    expect(device.destroyedHandles).toEqual([]);
    sky.dispose();
    weather.dispose();
  });

  test('WebGPU sky / weather 渲染：setPipeline / setBindGroup(0) / draw(3,1,0,0)，无顶点缓冲', () => {
    const { fake, device, uniforms } = makeWebGPUHarness();
    const sky = new EnvironmentSkyRenderer(device, uniforms, { shader: skyWgslShader });
    const weather = new EnvironmentWeatherRenderer(device, uniforms, {
      shader: weatherWgslShader,
    });
    const bindGroupHandles = fake.createdOf('bind-group').map((record) => record.handle);
    const skyBindGroupHandle = bindGroupHandles[0]!;
    const weatherBindGroupHandle = bindGroupHandles[1]!;

    const encoder = device.beginFrame();
    const targetId = device.getScreenRenderTarget().id;
    const skyPass = encoder.beginPass({ targets: [targetId], clearColor: [0, 0, 0, 1] });
    sky.render(skyPass);
    encoder.endPass();
    const weatherPass = encoder.beginPass({ targets: [targetId] });
    weather.render(weatherPass);
    encoder.endPass();
    device.submit(encoder);
    device.present();

    for (const [pass, bindGroupHandle] of [
      [skyPass, skyBindGroupHandle],
      [weatherPass, weatherBindGroupHandle],
    ] as const) {
      const calls = passCallsOf(fake, pass);
      const draws = calls.filter((call) => call.method === 'draw');
      expect(draws).toHaveLength(1);
      expect(draws[0]!.args).toEqual([3, 1, 0, 0]);
      expect(calls.filter((call) => call.method === 'setVertexBuffer')).toHaveLength(0);
      expect(calls.filter((call) => call.method === 'setPipeline')).toHaveLength(1);

      // 每次 draw 前原生绑定 group 0 到对应 bind group（draw 时延迟绑定）。
      const boundGroups = calls.filter((call) => call.method === 'setBindGroup');
      expect(boundGroups.length).toBeGreaterThanOrEqual(1);
      expect(boundGroups[0]!.args[0]).toBe(0);
      expect(boundGroups[0]!.args[1]).toBe(bindGroupHandle);
    }

    // 版本未变：只有构造时的初始上传。
    expect(webgpuWriteCalls(fake)).toHaveLength(1);
    expect(uniforms.uploadCount).toBe(1);
    expect(sky.getStats()).toEqual({ drawCount: 1, uniformUploadCount: 0, disposed: false });
    expect(weather.getStats()).toEqual({ drawCount: 1, uniformUploadCount: 0, disposed: false });

    sky.dispose();
    weather.dispose();
  });

  test('WebGPU 多 pass 共享 buffer：同帧只上传一次，版本变化后第一个 pass 上传一次', () => {
    const { fake, device, controller, uniforms } = makeWebGPUHarness();
    const sky = new EnvironmentSkyRenderer(device, uniforms, { shader: skyWgslShader });
    const weather = new EnvironmentWeatherRenderer(device, uniforms, {
      shader: weatherWgslShader,
    });

    runPasses(device, [
      (pass) => sky.render(pass),
      (pass) => weather.render(pass),
    ]);
    expect(webgpuWriteCalls(fake)).toHaveLength(1);
    expect(uniforms.uploadCount).toBe(1);
    expect(fake.renderPassCalls.filter((call) => call.method === 'draw')).toHaveLength(2);

    controller.setWeather({ type: 'snow', intensity: 0.6, wind: { direction: [0, 1], speed: 2 } });
    expect(uniforms.sync()).toBe(true);
    expect(uniforms.uploadCount).toBe(2);

    // 版本一致时两 pass 均不上传。
    runPasses(device, [
      (pass) => sky.render(pass),
      (pass) => weather.render(pass),
    ]);
    expect(webgpuWriteCalls(fake)).toHaveLength(2);
    expect(uniforms.uploadCount).toBe(2);

    // 版本变化后同一帧两个 pass：第一个 sync 上传一次，第二个不上传。
    controller.setAtmosphere(0.5);
    runPasses(device, [
      (pass) => sky.render(pass),
      (pass) => weather.render(pass),
    ]);
    const writes = webgpuWriteCalls(fake);
    expect(writes).toHaveLength(3);
    const latest = writes[writes.length - 1]!;
    expect(Array.from(bytesOf(latest.data))).toEqual(
      Array.from(environmentUniformBytes(controller.uniforms)),
    );
    expect(uniforms.uploadCount).toBe(3);
    expect(sky.getStats()).toEqual({ drawCount: 3, uniformUploadCount: 1, disposed: false });
    expect(weather.getStats()).toEqual({ drawCount: 3, uniformUploadCount: 0, disposed: false });
    expect(fake.renderPassCalls.filter((call) => call.method === 'draw')).toHaveLength(6);

    sky.dispose();
    weather.dispose();
  });

  test('WebGPU dispose：幂等销毁自有资源、不销毁共享 buffer、之后 render 抛 INVALID_STATE', () => {
    const { fake, device, uniforms } = makeWebGPUHarness();
    const sky = new EnvironmentSkyRenderer(device, uniforms, { shader: skyWgslShader });
    const weather = new EnvironmentWeatherRenderer(device, uniforms, {
      shader: weatherWgslShader,
    });
    const uniformsHandle = uniforms.handle;

    const destroyedBeforeSky = device.destroyedHandles.length;
    sky.dispose();
    sky.dispose();
    expect(sky.disposed).toBe(true);
    expect(sky.getStats()).toEqual({ drawCount: 0, uniformUploadCount: 0, disposed: true });
    const skyDestroyed = device.destroyedHandles.slice(destroyedBeforeSky);
    expect(skyDestroyed).toHaveLength(5);
    expect(new Set(skyDestroyed)).toEqual(
      new Set([
        device.createdShaders[0]!,
        device.createdShaders[1]!,
        device.createdLayouts[0]!,
        device.createdPipelines[0]!,
        device.createdBindGroups[0]!,
      ]),
    );
    expect(skyDestroyed).not.toContain(uniformsHandle);

    const error = expectEngineError(
      () => sky.render({} as PassEncoder),
      'INVALID_STATE',
    );
    expect(error.hint).toContain('dispose');

    // 天气 pass + 共享 buffer 仍可用。
    runFrame(device, (pass) => weather.render(pass));
    expect(fake.renderPassCalls.filter((call) => call.method === 'draw')).toHaveLength(1);
    expect(weather.getStats()).toEqual({ drawCount: 1, uniformUploadCount: 0, disposed: false });

    const destroyedBeforeWeather = device.destroyedHandles.length;
    weather.dispose();
    weather.dispose();
    const weatherDestroyed = device.destroyedHandles.slice(destroyedBeforeWeather);
    expect(weatherDestroyed).toHaveLength(5);
    expect(new Set(weatherDestroyed)).toEqual(
      new Set([
        device.createdShaders[2]!,
        device.createdShaders[3]!,
        device.createdLayouts[1]!,
        device.createdPipelines[1]!,
        device.createdBindGroups[1]!,
      ]),
    );
    expect(device.destroyedHandles).not.toContain(uniformsHandle);

    uniforms.dispose();
    uniforms.dispose();
    expect(fake.destroyed).toHaveLength(1);
    expect(fake.destroyed[0]!.kind).toBe('buffer');
    const allDestroyed = device.destroyedHandles;
    expect(allDestroyed.filter((handle) => handle === uniformsHandle)).toHaveLength(1);
    expect(new Set(allDestroyed).size).toBe(allDestroyed.length);
  });

  test('WebGPU 构造失败清理：pipeline / bind group 创建失败 → 销毁已创建自有句柄、不销毁共享 buffer', () => {
    // 1) pipeline 创建失败
    {
      const { fake, device, uniforms } = makeWebGPUHarness();
      fake.failNext('render-pipeline', new Error('injected pipeline failure'));
      const destroyedBefore = device.destroyedHandles.length;
      const error = expectEngineError(
        () => new EnvironmentSkyRenderer(device, uniforms, { shader: skyWgslShader }),
        'INTERNAL',
      );
      expect(error.message).toContain('createRenderPipeline');
      const destroyed = device.destroyedHandles.slice(destroyedBefore);
      expect(destroyed).toHaveLength(3);
      expect(new Set(destroyed)).toEqual(
        new Set([
          device.createdShaders[0]!,
          device.createdShaders[1]!,
          device.createdLayouts[0]!,
        ]),
      );
      expect(destroyed).not.toContain(uniforms.handle);
      expect(fake.createdOf('shader-module')).toHaveLength(2);
      expect(fake.createdOf('bind-group-layout')).toHaveLength(1);
      expect(fake.createdOf('render-pipeline')).toHaveLength(0);
      expect(fake.createdOf('bind-group')).toHaveLength(0);
      expect(fake.destroyed).toHaveLength(0);
    }

    // 2) bind group 创建失败（pipeline 已创建）
    {
      const { fake, device, uniforms } = makeWebGPUHarness();
      fake.failNext('bind-group', new Error('injected bind group failure'));
      const destroyedBefore = device.destroyedHandles.length;
      const error = expectEngineError(
        () => new EnvironmentWeatherRenderer(device, uniforms, { shader: weatherWgslShader }),
        'INTERNAL',
      );
      expect(error.message).toContain('createBindGroup');
      const destroyed = device.destroyedHandles.slice(destroyedBefore);
      expect(destroyed).toHaveLength(4);
      expect(new Set(destroyed)).toEqual(
        new Set([
          device.createdShaders[0]!,
          device.createdShaders[1]!,
          device.createdLayouts[0]!,
          device.createdPipelines[0]!,
        ]),
      );
      expect(destroyed).not.toContain(uniforms.handle);
      expect(fake.createdOf('render-pipeline')).toHaveLength(1);
      expect(fake.createdOf('bind-group')).toHaveLength(0);
      expect(fake.destroyed).toHaveLength(0);
    }
  });

  test('WebGPU 非法参数 / 语言不匹配：INVALID_ARGUMENT / CAPABILITY_UNAVAILABLE 且不创建资源', () => {
    const { fake, device, uniforms } = makeWebGPUHarness();
    const createdBefore = fake.created.length;
    const destroyedBefore = device.destroyedHandles.length;

    expectEngineError(
      () =>
        new EnvironmentSkyRenderer(
          {} as unknown as GraphicsDevice,
          uniforms,
          { shader: skyWgslShader },
        ),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        new EnvironmentSkyRenderer(
          device,
          null as unknown as EnvironmentUniformBuffer,
          { shader: skyWgslShader },
        ),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        new EnvironmentWeatherRenderer(device, uniforms, {
          shader: { ...weatherWgslShader, fragmentEntryPoint: '' },
        }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        new EnvironmentWeatherRenderer(device, uniforms, {
          shader: weatherWgslShader,
          blend: null as unknown as 'alpha',
        }),
      'INVALID_ARGUMENT',
    );

    // 语言不匹配：GLSL 构建产物交给只支持 WGSL 的设备 → 设备按 caps.shaderLanguage 拒绝。
    const capabilityError = expectEngineError(
      () => new EnvironmentSkyRenderer(device, uniforms, { shader: skyGlslShader }),
      'CAPABILITY_UNAVAILABLE',
    );
    expect(capabilityError.hint).toBeTruthy();

    expect(fake.created.slice(createdBefore)).toHaveLength(0);
    expect(device.destroyedHandles.slice(destroyedBefore)).toHaveLength(0);
  });
});

describe('RenderGraph + 离屏 RenderTarget 集成（WebGPU fake + 真实 WGSL）', () => {
  test('同一离屏 target 上顺序串行 Sky / Weather 两个 Pass，共享 UBO 同版本只上传一次', () => {
    const { fake, device, controller, uniforms } = makeWebGPUHarness();
    const sky = new EnvironmentSkyRenderer(device, uniforms, { shader: skyWgslShader });
    const weather = new EnvironmentWeatherRenderer(device, uniforms, {
      shader: weatherWgslShader,
    });
    const target = device.createRenderTarget({ width: 32, height: 32, colorFormat: 'RGBA8' });
    try {
      const graph = new RenderGraph();
      graph.addPass({
        name: 'environment-sky',
        target,
        inputs: [],
        clearColor: [0.1, 0.2, 0.3, 1],
        execute(context) {
          sky.render(context.passEncoder);
        },
      });
      graph.addPass({
        name: 'environment-weather',
        target,
        inputs: [],
        execute(context) {
          weather.render(context.passEncoder);
        },
      });
      const report = graph.execute(device);
      expect(report.executed).toEqual(['environment-sky', 'environment-weather']);
      expect(report.skipped).toEqual([]);
      expect(report.degradations).toEqual([]);

      const draws = fake.renderPassCalls.filter((call) => call.method === 'draw');
      expect(draws).toHaveLength(2);
      expect(draws[0]!.args).toEqual([3, 1, 0, 0]);
      expect(draws[1]!.args).toEqual([3, 1, 0, 0]);
      // 渲染开始前 controller 未变化：全程只在构造 UniformBuffer 时上传一次。
      expect(uniforms.uploadCount).toBe(1);
      expect(webgpuWriteCalls(fake)).toHaveLength(1);
      expect(sky.getStats()).toEqual({ drawCount: 1, uniformUploadCount: 0, disposed: false });
      expect(weather.getStats()).toEqual({ drawCount: 1, uniformUploadCount: 0, disposed: false });

      // 环境版本变化后再次执行 RenderGraph：同一帧两个 Pass 只由第一个上传一次。
      controller.setTime({ hour: 22 });
      graph.execute(device);
      expect(uniforms.uploadCount).toBe(2);
      expect(webgpuWriteCalls(fake)).toHaveLength(2);
      expect(fake.renderPassCalls.filter((call) => call.method === 'draw')).toHaveLength(4);
      expect(sky.getStats()).toEqual({ drawCount: 2, uniformUploadCount: 1, disposed: false });
      expect(weather.getStats()).toEqual({ drawCount: 2, uniformUploadCount: 0, disposed: false });

      // 两个 Pass 都针对同一离屏 target：sky Pass 先 clear，weather Pass load 保留 sky 输出。
      const passDescs = fake.commandCalls
        .filter((call) => call.kind === 'beginRenderPass')
        .map(
          (call) =>
            call.descriptor as {
              readonly colorAttachments: readonly {
                readonly view?: unknown;
                readonly loadOp?: string;
                readonly clearValue?: unknown;
              }[];
            },
        );
      expect(passDescs).toHaveLength(4);
      for (const frameIndex of [0, 1]) {
        const skyDesc = passDescs[frameIndex * 2]!;
        const weatherDesc = passDescs[frameIndex * 2 + 1]!;
        const skyAttachment = skyDesc.colorAttachments[0]!;
        const weatherAttachment = weatherDesc.colorAttachments[0]!;
        expect(skyAttachment.loadOp).toBe('clear');
        expect(skyAttachment.clearValue).toBeDefined();
        expect(weatherAttachment.loadOp).toBe('load');
        expect(weatherAttachment.clearValue).toBeUndefined();
        expect(weatherAttachment.view).toBe(skyAttachment.view);
      }
    } finally {
      sky.dispose();
      weather.dispose();
      target.destroy();
      uniforms.dispose();
    }
  });
});
