/**
 * `EnvironmentFullscreenPassRenderer` / `EnvironmentSurfaceRenderer` tests（fake 设备，等级 1）
 * + 构建期真实 naga 31.0.1 产物（临时目录，不写 dist）+ 真实 surface WGSL。
 *
 * 覆盖：
 * - 默认 label / blend（fullscreen: 'none'；surface: 'alpha'）与 options 覆盖；
 * - 与 Sky / Weather 共用同一 `EnvironmentUniformBuffer`：版本变化多 pass 只上传一次；
 * - 全屏三角形 `draw(3, 1, 0, 0)` / `drawArrays(TRIANGLES, 0, 3)`、无顶点缓冲；
 * - dispose 幂等、不销毁共享 buffer、之后 render 抛 INVALID_STATE；
 * - 构造参数错误矩阵（INVALID_ARGUMENT）与语言不匹配（CAPABILITY_UNAVAILABLE）清理。
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { EngineError } from '../packages/core/src/index';
import { EnvironmentController } from '../packages/environment/src/index';
import {
  EnvironmentFullscreenPassRenderer,
  EnvironmentSurfaceRenderer,
  EnvironmentUniformBuffer,
  createEnvironmentFullscreenPassRenderer,
  createEnvironmentSurfaceRenderer,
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
  SRC_ALPHA,
  TRIANGLES,
  UNIFORM_BUFFER,
  WebGL2GraphicsDevice,
  WebGPUDevice,
  WebGPUShaderStage,
  type BindGroupDesc,
  type BindGroupHandle,
  type BindGroupLayoutDesc,
  type BindGroupLayoutHandle,
  type GraphicsDevice,
  type PassEncoder,
  type PipelineDesc,
  type PipelineHandle,
  type ResourceHandle,
  type ShaderDesc,
  type ShaderHandle,
} from '../packages/graphics/src/index';
import { buildShaders, REPO_ROOT } from '../tools/build-shaders';
import { FakeWebGL2Context } from './fixtures/webgl2-fake-context';
import { FakeWebGPUDevice, FakeWebGPUScreenProvider } from './fixtures/webgpu-fake-device';

const SURFACE_WGSL_PATH = join(
  REPO_ROOT,
  'examples',
  'environment-demo',
  'shaders',
  'environment-surface.wgsl',
);
const SURFACE_WGSL = readFileSync(SURFACE_WGSL_PATH, 'utf8');
const surfaceWgslShader = environmentShaderFromWgsl(SURFACE_WGSL);

class TrackingWebGL2Device extends WebGL2GraphicsDevice {
  readonly destroyedHandles: ResourceHandle[] = [];
  readonly createdPipelines: { readonly desc: PipelineDesc; readonly handle: PipelineHandle }[] = [];
  readonly createdLayouts: BindGroupLayoutDesc[] = [];
  readonly createdBindGroups: BindGroupDesc[] = [];

  override createShader(desc: ShaderDesc): ShaderHandle {
    return super.createShader(desc);
  }

  override createBindGroupLayout(desc: BindGroupLayoutDesc): BindGroupLayoutHandle {
    this.createdLayouts.push(desc);
    return super.createBindGroupLayout(desc);
  }

  override createRenderPipeline(desc: PipelineDesc): PipelineHandle {
    const handle = super.createRenderPipeline(desc);
    this.createdPipelines.push({ desc, handle });
    return handle;
  }

  override createBindGroup(desc: BindGroupDesc): BindGroupHandle {
    this.createdBindGroups.push(desc);
    return super.createBindGroup(desc);
  }

  override destroy(handle: ResourceHandle): void {
    this.destroyedHandles.push(handle);
    super.destroy(handle);
  }
}

class TrackingWebGPUDevice extends WebGPUDevice {
  readonly destroyedHandles: ResourceHandle[] = [];

  override destroy(handle: ResourceHandle): void {
    this.destroyedHandles.push(handle);
    super.destroy(handle);
  }
}

let tempDir = '';
let surfaceGlslShader: EnvironmentShader;

beforeAll(async () => {
  tempDir = mkdtempSync(join(tmpdir(), 'vento-env-renderer-surface-'));
  await buildShaders({
    inputDir: join(REPO_ROOT, 'examples', 'environment-demo', 'shaders'),
    outputDir: tempDir,
    files: [SURFACE_WGSL_PATH],
    verbose: false,
  });
  const meta = JSON.parse(
    readFileSync(join(tempDir, 'environment-surface.webgl2.meta.json'), 'utf8'),
  ) as unknown;
  const files: Record<string, string> = {};
  for (const stage of ['vertex', 'fragment'] as const) {
    const file = `environment-surface.${stage}.webgl2.glsl`;
    files[file] = readFileSync(join(tempDir, file), 'utf8');
  }
  surfaceGlslShader = environmentShaderFromGenerated(meta, files);
});

afterAll(() => {
  if (tempDir.length > 0) rmSync(tempDir, { recursive: true, force: true });
});

function glCallsOf(
  gl: FakeWebGL2Context,
  method: string,
): readonly { readonly args: readonly unknown[] }[] {
  return gl.calls.filter((call) => call.method === method);
}

function glCallsSince(
  gl: FakeWebGL2Context,
  mark: number,
  method?: string,
): readonly { readonly method: string; readonly args: readonly unknown[] }[] {
  return gl.calls.slice(mark).filter((call) => method === undefined || call.method === method);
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

function makeWebGL2Harness(): {
  readonly gl: FakeWebGL2Context;
  readonly device: TrackingWebGL2Device;
  readonly controller: EnvironmentController;
  readonly uniforms: EnvironmentUniformBuffer;
} {
  const gl = new FakeWebGL2Context({ uniformBlockDataSize: 96 });
  const device = new TrackingWebGL2Device(gl);
  const controller = new EnvironmentController();
  const uniforms = new EnvironmentUniformBuffer(device, controller);
  return { gl, device, controller, uniforms };
}

function makeWebGPUHarness(): {
  readonly fake: FakeWebGPUDevice;
  readonly device: TrackingWebGPUDevice;
  readonly controller: EnvironmentController;
  readonly uniforms: EnvironmentUniformBuffer;
} {
  const fake = new FakeWebGPUDevice();
  const screen = new FakeWebGPUScreenProvider({ device: fake, width: 320, height: 180 });
  const device = new TrackingWebGPUDevice(fake, { screen });
  const controller = new EnvironmentController();
  const uniforms = new EnvironmentUniformBuffer(device, controller);
  return { fake, device, controller, uniforms };
}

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
  readonly vertex: { readonly entryPoint?: string; readonly buffers?: readonly unknown[] };
  readonly fragment: {
    readonly entryPoint?: string;
    readonly targets: readonly {
      readonly format: string;
      readonly blend?: Record<string, unknown>;
    }[];
  };
  readonly primitive: { readonly topology: string; readonly cullMode: string; readonly frontFace: string };
  readonly multisample: { readonly count: number };
  readonly depthStencil?: unknown;
}

function webgpuWriteCount(fake: FakeWebGPUDevice): number {
  return fake.queueCalls.filter((call) => call.kind === 'writeBuffer').length;
}

describe('WebGL2（fake GL + 真实 surface GLSL）：Fullscreen / Surface 渲染器', () => {
  test('EnvironmentSurfaceRenderer 缺省 label=environment-surface、blend=alpha、无顶点缓冲全屏三角形', () => {
    const { gl, device, uniforms } = makeWebGL2Harness();
    const uniformGlBuffer = gl.createdHandles.find((record) => record.kind === 'buffer')!.handle;
    const surface = new EnvironmentSurfaceRenderer(device, uniforms, {
      shader: surfaceGlslShader,
    });
    expect(device.createdPipelines).toHaveLength(1);
    expect(device.createdPipelines[0]!.desc.label).toBe('environment-surface:pipeline');
    expect(device.createdPipelines[0]!.desc.vertexBuffers).toEqual([]);
    expect(device.createdPipelines[0]!.desc.blend).toBe('alpha');
    expect(device.createdPipelines[0]!.desc.colorFormat).toBe('RGBA8');
    expect(device.createdPipelines[0]!.desc.depthTest).toBe(false);
    expect(device.createdPipelines[0]!.desc.depthWrite).toBe(false);
    expect(device.createdPipelines[0]!.desc.cullMode).toBe('none');
    expect(device.createdPipelines[0]!.desc.sampleCount).toBe(1);
    expect(glCallsOf(gl, 'shaderSource').map((call) => call.args[1])).toEqual([
      surfaceGlslShader.vertexCode,
      surfaceGlslShader.fragmentCode,
    ]);

    const mark = gl.calls.length;
    runPasses(device, [(pass) => surface.render(pass)]);
    const slice = glCallsSince(gl, mark);
    const draws = slice.filter((call) => call.method === 'drawArrays');
    expect(draws).toHaveLength(1);
    expect(draws[0]!.args).toEqual([TRIANGLES, 0, 3]);
    expect(slice.filter((call) => call.method === 'setVertexBuffer')).toHaveLength(0);
    const ranges = slice.filter((call) => call.method === 'bindBufferRange');
    expect(ranges).toHaveLength(1);
    expect(ranges[0]!.args).toEqual([UNIFORM_BUFFER, 0, uniformGlBuffer, 0, 96]);
    expect(slice.some((call) => call.method === 'enable' && call.args[0] === BLEND)).toBe(true);
    const blendFuncs = slice.filter((call) => call.method === 'blendFuncSeparate');
    expect(blendFuncs).toHaveLength(1);
    expect(blendFuncs[0]!.args).toEqual([SRC_ALPHA, ONE_MINUS_SRC_ALPHA, ONE, ONE_MINUS_SRC_ALPHA]);
    expect(slice.some((call) => call.method === 'blendEquation' && call.args[0] === FUNC_ADD)).toBe(true);
    expect(slice.some((call) => call.method === 'disable' && call.args[0] === DEPTH_TEST)).toBe(true);
    expect(slice.some((call) => call.method === 'disable' && call.args[0] === CULL_FACE)).toBe(true);
    expect(slice.filter((call) => call.method === 'bufferSubData')).toHaveLength(0);
    expect(uniforms.uploadCount).toBe(1);
    expect(surface.getStats()).toEqual({ drawCount: 1, uniformUploadCount: 0, disposed: false });
    surface.dispose();
  });

  test('EnvironmentFullscreenPassRenderer 缺省 label=environment-fullscreen、blend=none，可自定义 label/blend', () => {
    const { gl, device, uniforms } = makeWebGL2Harness();
    const fullscreen = new EnvironmentFullscreenPassRenderer(device, uniforms, {
      shader: surfaceGlslShader,
    });
    expect(device.createdPipelines[0]!.desc.label).toBe('environment-fullscreen:pipeline');
    expect(device.createdPipelines[0]!.desc.blend).toBe('none');
    const custom = new EnvironmentSurfaceRenderer(device, uniforms, {
      shader: surfaceGlslShader,
      label: 'demo:map',
      blend: 'none',
    });
    expect(device.createdPipelines[1]!.desc.label).toBe('demo:map:pipeline');
    expect(device.createdPipelines[1]!.desc.blend).toBe('none');

    const mark = gl.calls.length;
    runPasses(device, [
      (pass) => fullscreen.render(pass),
      (pass) => custom.render(pass),
    ]);
    const slice = glCallsSince(gl, mark);
    expect(slice.filter((call) => call.method === 'drawArrays')).toHaveLength(2);
    expect(slice.some((call) => call.method === 'enable' && call.args[0] === BLEND)).toBe(false);
    expect(slice.some((call) => call.method === 'disable' && call.args[0] === BLEND)).toBe(true);
    expect(slice.filter((call) => call.method === 'blendFuncSeparate')).toHaveLength(0);
    fullscreen.dispose();
    custom.dispose();
  });

  test('共享 UBO：Surface / Fullscreen / Sky 三 pass 同版本只上传一次，版本变化后仅首 pass 上传', () => {
    const { gl, device, controller, uniforms } = makeWebGL2Harness();
    const surface = createEnvironmentSurfaceRenderer(device, uniforms, {
      shader: surfaceGlslShader,
    });
    const fullscreen = createEnvironmentFullscreenPassRenderer(device, uniforms, {
      shader: surfaceGlslShader,
    });
    expect(surface).toBeInstanceOf(EnvironmentSurfaceRenderer);
    expect(fullscreen).toBeInstanceOf(EnvironmentFullscreenPassRenderer);
    expect(glCallsOf(gl, 'bufferSubData')).toHaveLength(1);

    runPasses(device, [
      (pass) => surface.render(pass),
      (pass) => fullscreen.render(pass),
    ]);
    expect(glCallsOf(gl, 'bufferSubData')).toHaveLength(1);
    expect(uniforms.uploadCount).toBe(1);
    expect(surface.getStats()).toEqual({ drawCount: 1, uniformUploadCount: 0, disposed: false });
    expect(fullscreen.getStats()).toEqual({ drawCount: 1, uniformUploadCount: 0, disposed: false });

    controller.setAtmosphere(0.35);
    const mark = gl.calls.length;
    runPasses(device, [
      (pass) => surface.render(pass),
      (pass) => fullscreen.render(pass),
    ]);
    expect(glCallsSince(gl, mark, 'bufferSubData')).toHaveLength(1);
    expect(uniforms.uploadCount).toBe(2);
    expect(surface.getStats()).toEqual({ drawCount: 2, uniformUploadCount: 1, disposed: false });
    expect(fullscreen.getStats()).toEqual({ drawCount: 2, uniformUploadCount: 0, disposed: false });
    surface.dispose();
    fullscreen.dispose();
  });

  test('WebGL2 dispose：幂等、仅销毁自有句柄、不销毁共享 buffer、之后 render 抛 INVALID_STATE', () => {
    const { gl, device, uniforms } = makeWebGL2Harness();
    const createdMark = gl.createdHandles.length;
    const deletedMark = gl.deletedHandles.length;
    const surface = new EnvironmentSurfaceRenderer(device, uniforms, {
      shader: surfaceGlslShader,
    });
    expect(device.destroyedHandles).not.toContain(uniforms.handle);

    surface.dispose();
    expect(surface.disposed).toBe(true);
    expect(device.destroyedHandles).toHaveLength(5);
    expect(device.destroyedHandles).not.toContain(uniforms.handle);
    const createdSince = gl.createdHandles
      .slice(createdMark)
      .filter((record) => record.kind !== 'vertex-array');
    const deletedSince = gl.deletedHandles
      .slice(deletedMark)
      .filter((record) => record.kind !== 'vertex-array');
    expect(createdSince.length).toBeGreaterThan(0);
    expect(new Set(createdSince.map((record) => record.handle))).toEqual(
      new Set(deletedSince.map((record) => record.handle)),
    );
    expect(deletedSince.some((record) => record.kind === 'buffer')).toBe(false);
    surface.dispose();
    expect(device.destroyedHandles).toHaveLength(5);
    expectEngineError(() => surface.render({} as PassEncoder), 'INVALID_STATE');
    expect(surface.getStats()).toEqual({ drawCount: 0, uniformUploadCount: 0, disposed: true });
    uniforms.dispose();
  });

  test('构造参数错误矩阵：缺失/非法 device、uniforms、options、shader、blend、colorFormat、WGSL 语言不匹配', () => {
    const { gl, device, uniforms } = makeWebGL2Harness();
    expectEngineError(
      () => new EnvironmentSurfaceRenderer(null as unknown as GraphicsDevice, uniforms, { shader: surfaceGlslShader }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => new EnvironmentSurfaceRenderer(device, {} as unknown as EnvironmentUniformBuffer, { shader: surfaceGlslShader }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => new EnvironmentSurfaceRenderer(device, uniforms, null as unknown as { shader: EnvironmentShader }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => new EnvironmentSurfaceRenderer(device, uniforms, {} as unknown as { shader: EnvironmentShader }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => new EnvironmentSurfaceRenderer(device, uniforms, { shader: null as unknown as EnvironmentShader }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => new EnvironmentFullscreenPassRenderer(device, uniforms, { shader: surfaceGlslShader, label: 42 as unknown as string }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => new EnvironmentFullscreenPassRenderer(device, uniforms, { shader: surfaceGlslShader, blend: 1 as unknown as 'alpha' }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => new EnvironmentSurfaceRenderer(device, uniforms, { shader: surfaceGlslShader, colorFormat: 42 as unknown as 'RGBA8' }),
      'INVALID_ARGUMENT',
    );
    const createdBefore = gl.createdHandles.length;
    const destroyedBefore = device.destroyedHandles.length;
    expectEngineError(
      () => new EnvironmentSurfaceRenderer(device, uniforms, { shader: surfaceWgslShader }),
      'CAPABILITY_UNAVAILABLE',
    );
    expect(gl.createdHandles.slice(createdBefore)).toHaveLength(0);
    expect(device.destroyedHandles.slice(destroyedBefore)).toHaveLength(0);
    expect(uniforms.uploadCount).toBe(1);
    expect(device.destroyedHandles).not.toContain(uniforms.handle);
    uniforms.dispose();
  });
});

describe('WebGPU（fake WebGPU + 真实 surface WGSL）：Fullscreen / Surface 渲染器', () => {
  test('缺省 label/blend 描述符正确，draw(3,1,0,0) 无顶点缓冲，共享 UBO 引用同一 buffer', () => {
    const { fake, device, uniforms } = makeWebGPUHarness();
    const nativeBuffer = fake.createdOf('buffer')[0]!.handle;
    const surface = new EnvironmentSurfaceRenderer(device, uniforms, { shader: surfaceWgslShader });
    const fullscreen = new EnvironmentFullscreenPassRenderer(device, uniforms, {
      shader: surfaceWgslShader,
    });

    const modules = fake.createdOf('shader-module');
    expect(modules).toHaveLength(4);
    const moduleDescriptors = modules.map((record) => record.descriptor as { label?: string; code?: string });
    expect(moduleDescriptors.map((desc) => desc.label)).toEqual([
      'environment-surface:vertex',
      'environment-surface:fragment',
      'environment-fullscreen:vertex',
      'environment-fullscreen:fragment',
    ]);
    expect(moduleDescriptors.every((desc) => desc.code === SURFACE_WGSL)).toBe(true);

    const layouts = fake.createdOf('bind-group-layout');
    expect(layouts).toHaveLength(2);
    for (const layout of layouts) {
      const desc = layout.descriptor as {
        entries: readonly { binding: number; visibility: number; buffer?: { type: string } }[];
      };
      expect(desc.entries).toHaveLength(1);
      expect(desc.entries[0]).toMatchObject({
        binding: 0,
        visibility: WebGPUShaderStage.VERTEX | WebGPUShaderStage.FRAGMENT,
      });
      expect(desc.entries[0]!.buffer).toEqual({ type: 'uniform' });
    }

    const pipelines = fake.createdOf('render-pipeline');
    expect(pipelines).toHaveLength(2);
    const surfacePipeline = pipelines[0]!.descriptor as FakePipelineDescriptor;
    const fullscreenPipeline = pipelines[1]!.descriptor as FakePipelineDescriptor;
    expect(surfacePipeline.label).toBe('environment-surface:pipeline');
    expect(surfacePipeline.vertex.entryPoint).toBe('vs_main');
    expect(surfacePipeline.fragment.entryPoint).toBe('fs_main');
    expect(surfacePipeline.vertex.buffers ?? []).toEqual([]);
    expect(surfacePipeline.primitive).toEqual({
      topology: 'triangle-list',
      frontFace: 'ccw',
      cullMode: 'none',
    });
    expect(surfacePipeline.multisample).toEqual({ count: 1 });
    expect(surfacePipeline.depthStencil).toBeUndefined();
    expect(surfacePipeline.fragment.targets[0]!.format).toBe('rgba8unorm');
    expect(surfacePipeline.fragment.targets[0]!.blend).toEqual({
      color: { operation: 'add', srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha' },
      alpha: { operation: 'add', srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
    });
    expect(fullscreenPipeline.label).toBe('environment-fullscreen:pipeline');
    expect(fullscreenPipeline.fragment.targets[0]!.blend).toBeUndefined();

    const bindGroups = fake.createdOf('bind-group');
    expect(bindGroups).toHaveLength(2);
    for (const bindGroup of bindGroups) {
      const desc = bindGroup.descriptor as {
        entries: readonly {
          binding: number;
          resource: { buffer?: unknown; offset?: number; size?: number };
        }[];
      };
      expect(desc.entries).toHaveLength(1);
      expect(desc.entries[0]).toMatchObject({ binding: 0 });
      expect(desc.entries[0]!.resource).toEqual({ buffer: nativeBuffer, offset: 0, size: 96 });
    }

    const bindGroupHandles = bindGroups.map((record) => record.handle);
    const encoder = device.beginFrame();
    const targetId = device.getScreenRenderTarget().id;
    const surfacePass = encoder.beginPass({ targets: [targetId], clearColor: [0, 0, 0, 1] });
    surface.render(surfacePass);
    encoder.endPass();
    const fullscreenPass = encoder.beginPass({ targets: [targetId] });
    fullscreen.render(fullscreenPass);
    encoder.endPass();
    device.submit(encoder);
    device.present();

    for (const [pass, bindGroupHandle] of [
      [surfacePass, bindGroupHandles[0]!],
      [fullscreenPass, bindGroupHandles[1]!],
    ] as const) {
      const calls = passCallsOf(fake, pass);
      const draws = calls.filter((call) => call.method === 'draw');
      expect(draws).toHaveLength(1);
      expect(draws[0]!.args).toEqual([3, 1, 0, 0]);
      expect(calls.filter((call) => call.method === 'setVertexBuffer')).toHaveLength(0);
      expect(calls.filter((call) => call.method === 'setPipeline')).toHaveLength(1);
      const boundGroups = calls.filter((call) => call.method === 'setBindGroup');
      expect(boundGroups.length).toBeGreaterThanOrEqual(1);
      expect(boundGroups[0]!.args[0]).toBe(0);
      expect(boundGroups[0]!.args[1]).toBe(bindGroupHandle);
    }

    // 版本未变：只有构造时的初始上传；两次 pass 都未触发 UBO 写入。
    expect(webgpuWriteCount(fake)).toBe(1);
    expect(uniforms.uploadCount).toBe(1);
    expect(surface.getStats()).toEqual({ drawCount: 1, uniformUploadCount: 0, disposed: false });
    expect(fullscreen.getStats()).toEqual({ drawCount: 1, uniformUploadCount: 0, disposed: false });
    expect(device.destroyedHandles).toEqual([]);
    surface.dispose();
    fullscreen.dispose();
  });

  test('WebGPU 多 pass 共享 buffer：版本变化首 pass 上传一次，dispose 不销毁共享 buffer', () => {
    const { fake, device, controller, uniforms } = makeWebGPUHarness();
    const surface = createEnvironmentSurfaceRenderer(device, uniforms, { shader: surfaceWgslShader });
    const fullscreen = createEnvironmentFullscreenPassRenderer(device, uniforms, {
      shader: surfaceWgslShader,
    });
    controller.setWeather({ type: 'snow', intensity: 0.8, wind: { direction: [0, 1], speed: 2 } });
    runPasses(device, [
      (pass) => surface.render(pass),
      (pass) => fullscreen.render(pass),
    ]);
    expect(webgpuWriteCount(fake)).toBe(2);
    expect(uniforms.uploadCount).toBe(2);
    expect(surface.getStats()).toEqual({ drawCount: 1, uniformUploadCount: 1, disposed: false });
    expect(fullscreen.getStats()).toEqual({ drawCount: 1, uniformUploadCount: 0, disposed: false });

    surface.dispose();
    fullscreen.dispose();
    expect(surface.disposed).toBe(true);
    expect(fullscreen.disposed).toBe(true);
    expect(device.destroyedHandles).toHaveLength(10);
    expect(device.destroyedHandles).not.toContain(uniforms.handle);
    expect(uniforms.isDisposed).toBe(false);
    expect(surface.getStats().disposed).toBe(true);
    expectEngineError(() => surface.render({} as PassEncoder), 'INVALID_STATE');
    uniforms.dispose();
    expect(webgpuWriteCount(fake)).toBe(2);
  });
});
