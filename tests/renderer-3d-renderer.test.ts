/**
 * MeshLitRenderer 双后端测试（fake GL + 构建期真实 naga GLSL；fake WebGPU + 真实 WGSL）
 * + NullGraphicsDevice 逻辑帧测试（等级 1：非真实驱动 / 设备）。
 *
 * 覆盖：
 * - WebGL2：shader / layout / depth pipeline 描述、顶点属性 stride/offset、drawElements、
 *   UBO 写入字节（SceneGlobals 128B / ObjectUniforms 160B）、bindBufferRange、对象池复用、
 *   溢出 / 非法输入 / 已 dispose 网格 / 已 dispose 渲染器错误、构造失败清理、dispose 幂等
 *   且不销毁调用方 Mesh、语言不匹配 CAPABILITY_UNAVAILABLE；
 * - WebGPU：WGSL shader 模块、layout visibility、pipeline 描述（stride 32 / depth / cull）、
 *   writeBuffer 字节、setPipeline / setBindGroup / setVertexBuffer / setIndexBuffer /
 *   drawIndexed、dispose 不销毁 Mesh；
 * - Null：一次完整帧、设备统计、空对象、统计累计。
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { EngineError } from '../packages/core/src/index';
import {
  BACK,
  BLEND,
  CULL_FACE,
  DEPTH_TEST,
  FLOAT,
  LESS,
  NullGraphicsDevice,
  TRIANGLES,
  UNIFORM_BUFFER,
  UNSIGNED_SHORT,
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
  type GraphicsLimits,
  type PassEncoder,
  type PipelineDesc,
  type PipelineHandle,
  type ResourceHandle,
  type ShaderDesc,
  type ShaderHandle,
} from '../packages/graphics/src/index';
import {
  createBoxMesh,
  createMeshData,
  createQuadMesh,
  flipClipYRow,
  meshLitShaderFromGenerated,
  meshLitShaderFromWgsl,
  MESH_VERTEX_LAYOUT,
  MeshLitRenderer,
  objectUniformBytes,
  PerspectiveCamera3D,
  quatFromEuler,
  sceneUniformBytesFromScene,
  uploadMesh,
  type MeshLitObject,
  type MeshLitScene,
  type MeshLitShader,
} from '../packages/renderer-3d/src/index';
import { buildEngineShaders } from '../tools/build-engine-shaders';
import { REPO_ROOT } from '../tools/build-shaders';
import { FakeWebGL2Context } from './fixtures/webgl2-fake-context';
import { FakeWebGPUDevice, FakeWebGPUScreenProvider } from './fixtures/webgpu-fake-device';

const MESH_LIT_WGSL = readFileSync(join(REPO_ROOT, 'assets', 'shaders', 'mesh-lit.wgsl'), 'utf8');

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

function bytesOf(data: unknown): Uint8Array {
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  if (data instanceof ArrayBuffer) {
    return new Uint8Array(data);
  }
  throw new Error('bytesOf 需要 ArrayBuffer 或 ArrayBufferView');
}

function glCallsOf(
  gl: FakeWebGL2Context,
  method: string,
): readonly { readonly method: string; readonly args: readonly unknown[] }[] {
  return gl.calls.filter((call) => call.method === method);
}

function glCallsSince(
  gl: FakeWebGL2Context,
  mark: number,
): readonly { readonly method: string; readonly args: readonly unknown[] }[] {
  return gl.calls.slice(mark);
}

class TrackingWebGL2Device extends WebGL2GraphicsDevice {
  readonly destroyedHandles: ResourceHandle[] = [];
  readonly bufferDescs: BufferDesc[] = [];
  readonly pipelineDescs: PipelineDesc[] = [];
  readonly createdShaders: ShaderHandle[] = [];
  readonly createdLayouts: BindGroupLayoutHandle[] = [];
  readonly createdPipelines: PipelineHandle[] = [];
  readonly createdBindGroups: BindGroupHandle[] = [];
  failPipeline = false;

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
    if (this.failPipeline) {
      throw new Error('injected pipeline failure');
    }
    this.pipelineDescs.push(desc);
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

let tempDir = '';
let meshLitMeta: unknown;
let meshLitFiles: Record<string, string> = {};
let glslShader: MeshLitShader;
let uniformBlockDataSizes: Record<string, number> = {};

beforeAll(async () => {
  tempDir = mkdtempSync(join(tmpdir(), 'vento-renderer-3d-'));
  await buildEngineShaders({ outputDir: tempDir, verbose: false });
  meshLitMeta = JSON.parse(readFileSync(join(tempDir, 'mesh-lit.webgl2.meta.json'), 'utf8')) as unknown;
  meshLitFiles = {
    'mesh-lit.vertex.webgl2.glsl': readFileSync(join(tempDir, 'mesh-lit.vertex.webgl2.glsl'), 'utf8'),
    'mesh-lit.fragment.webgl2.glsl': readFileSync(
      join(tempDir, 'mesh-lit.fragment.webgl2.glsl'),
      'utf8',
    ),
  };
  glslShader = meshLitShaderFromGenerated(meshLitMeta, meshLitFiles);
  // fake GL 的 UNIFORM_BLOCK_DATA_SIZE 按生成 GLSL block 名报告真实结构大小。
  const meta = meshLitMeta as {
    stages: { uniformBlocks: { group: number; glslName: string }[] }[];
  };
  for (const stage of meta.stages) {
    for (const block of stage.uniformBlocks) {
      uniformBlockDataSizes[block.glslName] = block.group === 0 ? 128 : 160;
    }
  }
});

afterAll(() => {
  if (tempDir.length > 0) {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

function makeScene(): MeshLitScene {
  return {
    camera: new PerspectiveCamera3D({ position: [0, 2, 5], target: [0, 0, 0], aspect: 16 / 9 }),
    light: { direction: [1, 2, 3], color: [1, 0.9, 0.8] },
    ambient: { color: [0.1, 0.12, 0.15] },
  };
}

function makeWebGL2Harness(): {
  readonly gl: FakeWebGL2Context;
  readonly device: TrackingWebGL2Device;
} {
  const gl = new FakeWebGL2Context({ uniformBlockDataSizes });
  const device = new TrackingWebGL2Device(gl);
  return { gl, device };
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

function framePass(
  device: GraphicsDevice,
  draw: (pass: PassEncoder) => void,
  clearColor: readonly [number, number, number, number] = [0.02, 0.03, 0.05, 1],
): void {
  const encoder = device.beginFrame();
  const targetId = device.getScreenRenderTarget().id;
  const pass = encoder.beginPass({ targets: [targetId], clearColor, clearDepth: 1 });
  draw(pass);
  encoder.endPass();
  device.submit(encoder);
  device.present();
}

describe('WebGL2（fake GL + 真实 naga GLSL）：MeshLitRenderer', () => {
  test('构造：pipeline 深度 / 剔除 / 混合 / 顶点布局 / shader 与场景 UBO 正确，语言不匹配报错且清理', () => {
    const { gl, device } = makeWebGL2Harness();
    const renderer = new MeshLitRenderer(device, { shader: glslShader });
    expect(renderer.disposed).toBe(false);
    expect(renderer.maxObjectCount).toBe(256);

    expect(device.pipelineDescs).toHaveLength(1);
    const desc = device.pipelineDescs[0]!;
    expect(desc.label).toBe('mesh-lit:pipeline');
    expect(desc.primitive).toBe('triangle-list');
    expect(desc.colorFormat).toBe('RGBA8');
    expect(desc.depthFormat).toBe('Depth24');
    expect(desc.blend).toBe('none');
    expect(desc.cullMode).toBe('back');
    expect(desc.depthTest).toBe(true);
    expect(desc.depthWrite).toBe(true);
    expect(desc.sampleCount).toBe(1);
    expect(desc.vertexBuffers).toEqual([MESH_VERTEX_LAYOUT]);
    expect(desc.bindGroupLayouts).toEqual([device.createdLayouts[0]!, device.createdLayouts[1]!]);

    const sources = glCallsOf(gl, 'shaderSource');
    expect(sources).toHaveLength(2);
    expect(sources[0]!.args[1]).toBe(glslShader.vertexCode);
    expect(sources[1]!.args[1]).toBe(glslShader.fragmentCode);
    const blockNames = glCallsOf(gl, 'getUniformBlockIndex').map((call) => call.args[1]);
    expect(blockNames).toEqual(
      expect.arrayContaining([
        'SceneGlobals_block_0Vertex',
        'ObjectUniforms_block_1Vertex',
        'SceneGlobals_block_0Fragment',
        'ObjectUniforms_block_1Fragment',
      ]),
    );
    // 两个 bind group layout 均各 1 个 uniform-buffer 条目；创建 scene / object layout
    const layouts = glCallsOf(gl, 'uniformBlockBinding');
    expect(layouts.length).toBeGreaterThanOrEqual(2);

    // 构造只创建场景 UBO（对象 UBO 按需池化）；不创建对象缓冲
    expect(device.bufferDescs).toEqual([
      { label: 'mesh-lit:scene-uniforms', size: 128, usage: ['uniform'] },
    ]);
    expect(gl.createdHandles.filter((record) => record.kind === 'buffer')).toHaveLength(1);

    // 选项：depthFormat: null 关闭深度；blend / cullMode / label 透传
    const noDepth = new MeshLitRenderer(device, {
      shader: glslShader,
      depthFormat: null,
      blend: 'alpha',
      cullMode: 'none',
      label: 'custom',
      maxObjects: 4,
    });
    expect(device.pipelineDescs[1]).toMatchObject({
      label: 'custom:pipeline',
      depthFormat: null,
      depthTest: false,
      depthWrite: false,
      blend: 'alpha',
      cullMode: 'none',
    });
    expect(noDepth.maxObjectCount).toBe(4);
    noDepth.dispose();
    renderer.dispose();

    // 语言不匹配：WGSL 交给 WebGL2 设备 → CAPABILITY_UNAVAILABLE（在创建第一个 shader 时失败）
    const countsBefore = {
      shaders: device.createdShaders.length,
      layouts: device.createdLayouts.length,
      pipelines: device.createdPipelines.length,
      bindGroups: device.createdBindGroups.length,
      buffers: device.bufferDescs.length,
    };
    const wgslShader = meshLitShaderFromWgsl(MESH_LIT_WGSL);
    const capability = expectEngineError(
      () => new MeshLitRenderer(device, { shader: wgslShader }),
      'CAPABILITY_UNAVAILABLE',
    );
    expect(capability.hint).toBeTruthy();
    // 失败早于资源创建：没有半创建资源残留
    expect({
      shaders: device.createdShaders.length,
      layouts: device.createdLayouts.length,
      pipelines: device.createdPipelines.length,
      bindGroups: device.createdBindGroups.length,
      buffers: device.bufferDescs.length,
    }).toEqual(countsBefore);
  });

  test('render：两对象写入 UBO 字节、drawElements(6/36)、顶点属性 stride/offset、depth/cull/blend', () => {
    const { gl, device } = makeWebGL2Harness();
    const scene = makeScene();
    const quadData = createQuadMesh();
    const boxData = createBoxMesh();
    const quad = uploadMesh(device, quadData, { label: 'quad' });
    const box = uploadMesh(device, boxData, { label: 'box' });
    const renderer = new MeshLitRenderer(device, { shader: glslShader, maxObjects: 2 });
    const objects: MeshLitObject[] = [
      {
        mesh: quad,
        material: { baseColor: [0.8, 0.2, 0.1, 1], emissive: 0.05 },
        transform: { position: [1, 2, 3], rotation: quatFromEuler(0.1, 0.2, 0.3), scale: [1, 1, 1] },
      },
      { mesh: box, material: { baseColor: [0.2, 0.6, 0.9, 0.75] }, transform: { position: [-2, 0, 1] } },
    ];
    // 构造后对象缓冲池尚未分配：quad 2 + box 2 + scene 1 = 5
    expect(device.bufferDescs).toHaveLength(5);

    const mark = gl.calls.length;
    let frameStats: ReturnType<MeshLitRenderer['render']> | undefined;
    framePass(device, (pass) => {
      frameStats = renderer.render(pass, scene, objects);
    });

    expect(frameStats).toEqual({
      objects: 2,
      drawCalls: 2,
      vertices: 4 + 24,
      triangles: 2 + 12,
      uniformUploads: 3,
    });
    expect(renderer.getStats()).toEqual({
      renderCalls: 1,
      objects: 2,
      drawCalls: 2,
      vertices: 28,
      triangles: 14,
      uniformUploads: 3,
      disposed: false,
    });

    const slice = glCallsSince(gl, mark);
    const draws = slice.filter((call) => call.method === 'drawElements');
    expect(draws).toEqual([
      { method: 'drawElements', args: [TRIANGLES, 6, UNSIGNED_SHORT, 0] },
      { method: 'drawElements', args: [TRIANGLES, 36, UNSIGNED_SHORT, 0] },
    ]);
    expect(slice.filter((call) => call.method === 'drawElementsInstanced')).toHaveLength(0);

    // 顶点属性：slot 0 stride 32；location 0/1/2 偏移 0/12/24
    const pointers = slice.filter((call) => call.method === 'vertexAttribPointer');
    expect(pointers.length).toBeGreaterThanOrEqual(3);
    expect(pointers[0]!.args).toEqual([0, 3, FLOAT, false, 32, 0]);
    expect(pointers[1]!.args).toEqual([1, 3, FLOAT, false, 32, 12]);
    expect(pointers[2]!.args).toEqual([2, 2, FLOAT, false, 32, 24]);
    expect(slice.filter((call) => call.method === 'enableVertexAttribArray').map((c) => c.args[0])).toEqual(
      expect.arrayContaining([0, 1, 2]),
    );

    // depth / cull / blend none
    expect(slice.some((call) => call.method === 'enable' && call.args[0] === DEPTH_TEST)).toBe(true);
    expect(slice.some((call) => call.method === 'depthFunc' && call.args[0] === LESS)).toBe(true);
    expect(slice.some((call) => call.method === 'depthMask' && call.args[0] === true)).toBe(true);
    expect(slice.some((call) => call.method === 'enable' && call.args[0] === CULL_FACE)).toBe(true);
    expect(slice.some((call) => call.method === 'cullFace' && call.args[0] === BACK)).toBe(true);
    expect(slice.some((call) => call.method === 'disable' && call.args[0] === BLEND)).toBe(true);
    expect(slice.filter((call) => call.method === 'blendFuncSeparate')).toHaveLength(0);

    // UBO 写入：scene 128B + object0 160B + object1 160B（写入全走 UNIFORM_BUFFER）
    const writes = slice.filter((call) => call.method === 'bufferSubData');
    expect(writes).toHaveLength(3);
    // ADR-0038：GLSL 变体写 UBO 前 flip clip.y 行，抵消 naga 的 y 翻转。
    const expectedScene = sceneUniformBytesFromScene(scene, 'glsl-es-300');
    expect(Array.from(bytesOf(writes[0]!.args[2]))).toEqual(Array.from(expectedScene));
    expect(bytesOf(writes[0]!.args[2])).toHaveLength(128);
    expect(Array.from(bytesOf(writes[1]!.args[2]))).toEqual(
      Array.from(objectUniformBytes(objects[0]!, 0)),
    );
    expect(bytesOf(writes[1]!.args[2])).toHaveLength(160);
    expect(Array.from(bytesOf(writes[2]!.args[2]))).toEqual(
      Array.from(objectUniformBytes(objects[1]!, 1)),
    );
    expect(bytesOf(writes[2]!.args[2])).toHaveLength(160);

    // 对象缓冲池在 render 时按需创建 2 个 160B uniform buffer
    expect(device.bufferDescs.slice(5)).toEqual([
      { label: 'mesh-lit:object-uniforms:0', size: 160, usage: ['uniform'] },
      { label: 'mesh-lit:object-uniforms:1', size: 160, usage: ['uniform'] },
    ]);

    // bindBufferRange：场景绑定点 0 size 128，对象绑定点 1 size 160
    const glBuffers = gl.createdHandles.filter((record) => record.kind === 'buffer').map((record) => record.handle);
    expect(glBuffers).toHaveLength(7); // 2 mesh (quad) + 2 mesh (box) + scene + 2 object
    const ranges = slice.filter((call) => call.method === 'bindBufferRange').map((call) => call.args);
    expect(ranges).toContainEqual([UNIFORM_BUFFER, 0, glBuffers[4]!, 0, 128]);
    expect(ranges).toContainEqual([UNIFORM_BUFFER, 1, glBuffers[5]!, 0, 160]);
    expect(ranges).toContainEqual([UNIFORM_BUFFER, 1, glBuffers[6]!, 0, 160]);

    // 第二次 render：单对象复用 slot 0，不新增缓冲；统计累计
    const buffersAfterFirst = device.bufferDescs.length;
    const secondMark = gl.calls.length;
    let secondStats: ReturnType<MeshLitRenderer['render']> | undefined;
    framePass(device, (pass) => {
      secondStats = renderer.render(pass, scene, [
        { mesh: quad, material: { baseColor: [0.3, 0.4, 0.5, 1] }, transform: { position: [0, 0, 0] } },
      ]);
    });
    expect(secondStats).toEqual({
      objects: 1,
      drawCalls: 1,
      vertices: 4,
      triangles: 2,
      uniformUploads: 2,
    });
    expect(device.bufferDescs.length).toBe(buffersAfterFirst);
    const secondSlice = glCallsSince(gl, secondMark);
    expect(secondSlice.filter((call) => call.method === 'drawElements')).toEqual([
      { method: 'drawElements', args: [TRIANGLES, 6, UNSIGNED_SHORT, 0] },
    ]);
    expect(secondSlice.filter((call) => call.method === 'bufferSubData')).toHaveLength(2);
    expect(renderer.getStats()).toEqual({
      renderCalls: 2,
      objects: 3,
      drawCalls: 3,
      vertices: 32,
      triangles: 16,
      uniformUploads: 5,
      disposed: false,
    });

    // 空对象列表：不写 GPU、不发 draw；场景仍校验
    const emptyMark = gl.calls.length;
    let emptyStats: ReturnType<MeshLitRenderer['render']> | undefined;
    framePass(device, (pass) => {
      emptyStats = renderer.render(pass, scene, []);
    });
    expect(emptyStats).toEqual({
      objects: 0,
      drawCalls: 0,
      vertices: 0,
      triangles: 0,
      uniformUploads: 0,
    });
    expect(glCallsSince(gl, emptyMark).filter((call) => call.method === 'bufferSubData')).toHaveLength(0);
    expect(glCallsSince(gl, emptyMark).filter((call) => call.method === 'drawElements')).toHaveLength(0);
    expect(renderer.getStats().renderCalls).toBe(2);

    // 超过 maxObjects=2：在写 GPU 前拒绝（使用占位 pass，确保校验先于任何 pass 方法调用）
    const overflowMark = gl.calls.length;
    const overflow = expectEngineError(
      () =>
        renderer.render(
          {} as PassEncoder,
          scene,
          objects.concat(objects.slice(0, 1)),
        ),
      'INVALID_ARGUMENT',
    );
    expect(overflow.details).toMatchObject({ maxObjects: 2, requested: 3 });
    expect(glCallsSince(gl, overflowMark).filter((call) => call.method === 'drawElements')).toHaveLength(0);
    expect(glCallsSince(gl, overflowMark).filter((call) => call.method === 'bufferSubData')).toHaveLength(0);

    // 已 dispose 网格 / 同时提供 model+transform / 奇异缩放 / 非法 scene / 非法 pass：
    // 全部在 GPU 写入前拒绝
    const disposedMesh = uploadMesh(device, createMeshData({
      positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
      indices: new Uint16Array([0, 1, 2]),
    }));
    disposedMesh.dispose();
    const preErrorMark = gl.calls.length;
    const dummyPass = {} as PassEncoder;
    expectEngineError(
      () => renderer.render(dummyPass, scene, [{ mesh: disposedMesh }]),
      'INVALID_STATE',
    );
    expectEngineError(
      () =>
        renderer.render(dummyPass, scene, [
          {
            mesh: quad,
            transform: { position: [0, 0, 0] },
            model: new Float32Array(16),
          },
        ]),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => renderer.render(dummyPass, scene, [{ mesh: quad, transform: { scale: 0 } }]),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        renderer.render(dummyPass, { ...scene, camera: {} as PerspectiveCamera3D }, [{ mesh: quad }]),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => renderer.render(null as unknown as PassEncoder, scene, [{ mesh: quad }]),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => renderer.render(dummyPass, scene, null as unknown as readonly MeshLitObject[]),
      'INVALID_ARGUMENT',
    );
    expect(glCallsSince(gl, preErrorMark).filter((call) => call.method === 'drawElements')).toHaveLength(0);
    expect(glCallsSince(gl, preErrorMark).filter((call) => call.method === 'bufferSubData')).toHaveLength(0);
    renderer.dispose();
    quad.dispose();
    box.dispose();
  });

  test('dispose 幂等、不销毁调用方 Mesh/device；dispose 后 render 抛 INVALID_STATE；统计仍可读', () => {
    const { gl, device } = makeWebGL2Harness();
    const quad = uploadMesh(device, createQuadMesh());
    const renderer = new MeshLitRenderer(device, { shader: glslShader });
    const scene = makeScene();
    framePass(device, (pass) => {
      renderer.render(pass, scene, [{ mesh: quad }]);
    });
    const buffers = gl.createdHandles.filter((record) => record.kind === 'buffer').map((record) => record.handle);
    expect(buffers).toHaveLength(4); // quad 2 + scene + object slot 0
    const deletedBefore = gl.deletedHandles.length;
    renderer.dispose();
    expect(renderer.disposed).toBe(true);
    const deletedAfterFirst = gl.deletedHandles.length;
    expect(deletedAfterFirst).toBeGreaterThan(deletedBefore);
    // 渲染器自有的 scene / object buffer 被销毁；调用方 mesh 的 2 个缓冲不受影响
    const deletedGlHandles = gl.deletedHandles.map((record) => record.handle);
    expect(deletedGlHandles).toContain(buffers[2]!);
    expect(deletedGlHandles).toContain(buffers[3]!);
    expect(deletedGlHandles).not.toContain(buffers[0]);
    expect(deletedGlHandles).not.toContain(buffers[1]);

    renderer.dispose();
    expect(gl.deletedHandles.length).toBe(deletedAfterFirst);
    expect(renderer.getStats()).toEqual({
      renderCalls: 1,
      objects: 1,
      drawCalls: 1,
      vertices: 4,
      triangles: 2,
      uniformUploads: 2,
      disposed: true,
    });
    expectEngineError(
      () => renderer.render({} as PassEncoder, scene, [{ mesh: quad }]),
      'INVALID_STATE',
    );
    // 调用方仍可正常 dispose 自己的 mesh
    quad.dispose();
    expect(device.getScreenRenderTarget().id).toBeDefined();
  });

  test('构造失败清理已创建的自有资源并重抛原错误', () => {
    const { gl, device } = makeWebGL2Harness();
    device.failPipeline = true;
    const glHandlesBefore = gl.createdHandles.length;
    expect(() => new MeshLitRenderer(device, { shader: glslShader })).toThrow('injected pipeline failure');
    // 已创建 2 shader + 2 layout = 4 个引擎句柄，全部被归还
    expect(device.createdShaders).toHaveLength(2);
    expect(device.createdLayouts).toHaveLength(2);
    expect(device.createdPipelines).toHaveLength(0);
    expect(device.destroyedHandles).toEqual([
      ...device.createdLayouts.slice().reverse(),
      ...device.createdShaders.slice().reverse(),
    ]);
    // 所有已创建的底层 GL 对象均在清理阶段销毁（无泄漏）
    expect(gl.deletedHandles.length).toBe(gl.createdHandles.length);
    expect(gl.createdHandles.length).toBeGreaterThanOrEqual(glHandlesBefore);
    expect(device.bufferDescs).toHaveLength(0);
  });

  test('设备限制不足报 CAPABILITY_UNAVAILABLE；options 非法报 INVALID_ARGUMENT 且不创建资源', () => {
    const baseShader = glslShader;
    for (const limits of [
      { maxBindGroups: 1 },
      { maxUniformBlockSize: 64 },
      { maxVertexBufferArrayStride: 16 },
    ] satisfies Partial<GraphicsLimits>[]) {
      const device = new NullGraphicsDevice({ limits });
      const error = expectEngineError(
        () => new MeshLitRenderer(device, { shader: baseShader }),
        'CAPABILITY_UNAVAILABLE',
      );
      expect(error.details).toBeDefined();
      expect(device.getStats().resourcesCreated).toBe(0);
    }
    const device = new NullGraphicsDevice();
    expectEngineError(() => new MeshLitRenderer(null as unknown as GraphicsDevice, { shader: baseShader }), 'INVALID_ARGUMENT');
    expectEngineError(() => new MeshLitRenderer(device, null as unknown as ConstructorParameters<typeof MeshLitRenderer>[1]), 'INVALID_ARGUMENT');
    expectEngineError(() => new MeshLitRenderer(device, { shader: null as unknown as MeshLitShader }), 'INVALID_ARGUMENT');
    expectEngineError(() => new MeshLitRenderer(device, { shader: baseShader, label: 42 as unknown as string }), 'INVALID_ARGUMENT');
    expectEngineError(() => new MeshLitRenderer(device, { shader: baseShader, colorFormat: 42 as unknown as 'RGBA8' }), 'INVALID_ARGUMENT');
    expectEngineError(() => new MeshLitRenderer(device, { shader: baseShader, depthFormat: 42 as unknown as 'Depth24' }), 'INVALID_ARGUMENT');
    expectEngineError(() => new MeshLitRenderer(device, { shader: baseShader, blend: 42 as unknown as 'none' }), 'INVALID_ARGUMENT');
    expectEngineError(() => new MeshLitRenderer(device, { shader: baseShader, cullMode: 42 as unknown as 'back' }), 'INVALID_ARGUMENT');
    expectEngineError(() => new MeshLitRenderer(device, { shader: baseShader, maxObjects: 0 }), 'INVALID_ARGUMENT');
    expectEngineError(() => new MeshLitRenderer(device, { shader: baseShader, maxObjects: 1.5 }), 'INVALID_ARGUMENT');
    expect(device.getStats().resourcesCreated).toBe(0);
  });
});

describe('Null（headless）渲染帧与统计', () => {
  test('跨 device 使用 MeshGpuResource 在 render 前显式拒绝（句柄是 device 本地资源）', () => {
    const owner = new NullGraphicsDevice({ screenWidth: 64, screenHeight: 64 });
    const other = new NullGraphicsDevice({ screenWidth: 64, screenHeight: 64 });
    const mesh = uploadMesh(owner, createBoxMesh());
    const renderer = new MeshLitRenderer(other, { shader: meshLitShaderFromWgsl(MESH_LIT_WGSL) });
    const error = expectEngineError(
      () => framePass(other, (pass) => renderer.render(pass, makeScene(), [{ mesh }])),
      'INVALID_ARGUMENT',
    );
    expect(error.message).toContain('另一个 GraphicsDevice');
    renderer.dispose();
    mesh.dispose();
  });

  test('GLSL / WGSL 两种变体均可经 Null 设备渲染一帧，设备统计与 renderer 统计一致', () => {
    for (const shader of [glslShader, meshLitShaderFromWgsl(MESH_LIT_WGSL)]) {
      const device = new NullGraphicsDevice({ screenWidth: 640, screenHeight: 360 });
      const quad = uploadMesh(device, createQuadMesh({ width: 2, height: 2 }));
      const box = uploadMesh(device, createBoxMesh());
      const renderer = new MeshLitRenderer(device, { shader });
      const scene = makeScene();
      let stats: ReturnType<MeshLitRenderer['render']> | undefined;
      framePass(device, (pass) => {
        stats = renderer.render(pass, scene, [
          { mesh: quad, material: { baseColor: [0.5, 0.5, 0.5, 1] } },
          { mesh: box, transform: { position: [0, -1, 0] } },
        ]);
      });
      expect(stats).toEqual({
        objects: 2,
        drawCalls: 2,
        vertices: 28,
        triangles: 14,
        uniformUploads: 3,
      });
      const deviceStats = device.getStats();
      expect(deviceStats.framesPresented).toBe(1);
      expect(deviceStats.drawCalls).toBe(2);
      expect(deviceStats.vertices).toBe(6 + 36);
      expect(deviceStats.instances).toBe(2);
      expect(renderer.getStats()).toEqual({
        renderCalls: 1,
        objects: 2,
        drawCalls: 2,
        vertices: 28,
        triangles: 14,
        uniformUploads: 3,
        disposed: false,
      });
      renderer.dispose();
      expect(renderer.getStats().disposed).toBe(true);
      quad.dispose();
      box.dispose();
      // 设备仍有 0 个泄漏资源（renderer / mesh 全部显式释放）
      expect(device.getStats().resourcesLive).toBe(0);
    }
  });
});

describe('WebGPU（fake WebGPU + 真实 WGSL）：MeshLitRenderer', () => {
  test('构造 + 渲染两对象：WGSL 模块、layout visibility、pipeline 描述、writeBuffer 字节与 drawIndexed', () => {
    const fake = new FakeWebGPUDevice();
    const screen = new FakeWebGPUScreenProvider({
      device: fake,
      width: 320,
      height: 180,
      depthFormat: 'Depth24',
    });
    const device = new TrackingWebGPUDevice(fake, { screen });
    const scene = makeScene();
    const quad = uploadMesh(device, createQuadMesh(), { label: 'quad' });
    const box = uploadMesh(device, createBoxMesh(), { label: 'box' });
    const shader = meshLitShaderFromWgsl(MESH_LIT_WGSL);
    const renderer = new MeshLitRenderer(device, { shader });

    const modules = fake.createdOf('shader-module');
    expect(modules).toHaveLength(2);
    expect(modules.map((record) => (record.descriptor as { label: string }).label)).toEqual([
      'mesh-lit:vertex',
      'mesh-lit:fragment',
    ]);
    for (const module of modules) {
      expect((module.descriptor as { code: string }).code).toBe(MESH_LIT_WGSL);
    }

    const layouts = fake.createdOf('bind-group-layout');
    expect(layouts).toHaveLength(2);
    for (const layout of layouts) {
      const entries = (layout.descriptor as { entries: { binding: number; visibility: number; buffer?: { type: string } }[] }).entries;
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        binding: 0,
        visibility: WebGPUShaderStage.VERTEX | WebGPUShaderStage.FRAGMENT,
      });
      expect(entries[0]!.buffer).toEqual({ type: 'uniform' });
    }

    const pipelines = fake.createdOf('render-pipeline');
    expect(pipelines).toHaveLength(1);
    const pipeline = pipelines[0]!.descriptor as {
      label: string;
      vertex: {
        entryPoint: string;
        buffers?: { arrayStride: number; stepMode: string; attributes: { format: string; offset: number; shaderLocation: number }[] }[];
      };
      fragment: { entryPoint: string; targets: { format: string; blend?: unknown }[] };
      primitive: { topology: string; cullMode: string; frontFace: string };
      depthStencil?: { format: string; depthWriteEnabled: boolean; depthCompare: string };
      multisample: { count: number };
    };
    expect(pipeline.label).toBe('mesh-lit:pipeline');
    expect(pipeline.vertex.entryPoint).toBe('vs_main');
    expect(pipeline.fragment.entryPoint).toBe('fs_main');
    expect(pipeline.vertex.buffers).toHaveLength(1);
    expect(pipeline.vertex.buffers![0]).toMatchObject({
      arrayStride: 32,
      stepMode: 'vertex',
      attributes: [
        { format: 'float32x3', offset: 0, shaderLocation: 0 },
        { format: 'float32x3', offset: 12, shaderLocation: 1 },
        { format: 'float32x2', offset: 24, shaderLocation: 2 },
      ],
    });
    expect(pipeline.primitive).toEqual({
      topology: 'triangle-list',
      frontFace: 'ccw',
      cullMode: 'back',
    });
    expect(pipeline.depthStencil).toEqual({
      format: 'depth24plus',
      depthWriteEnabled: true,
      depthCompare: 'less',
    });
    expect(pipeline.multisample).toEqual({ count: 1 });
    expect(pipeline.fragment.targets).toHaveLength(1);
    expect(pipeline.fragment.targets[0]!.format).toBe('rgba8unorm');
    expect(pipeline.fragment.targets[0]!.blend).toBeUndefined();

    // 构造后：场景 bind group 1 个；对象 bind group 按需创建
    expect(fake.createdOf('bind-group')).toHaveLength(1);
    const sceneBindGroupDesc = fake.createdOf('bind-group')[0]!.descriptor as {
      entries: { binding: number; resource: { buffer: unknown; offset: number; size: number } }[];
    };
    expect(sceneBindGroupDesc.entries).toHaveLength(1);
    expect(sceneBindGroupDesc.entries[0]).toMatchObject({ binding: 0 });
    expect(sceneBindGroupDesc.entries[0]!.resource.offset).toBe(0);
    expect(sceneBindGroupDesc.entries[0]!.resource.size).toBe(128);

    const objects: MeshLitObject[] = [
      { mesh: quad, material: { baseColor: [0.7, 0.5, 0.3, 1], emissive: 0.02 }, transform: { position: [1, 0, 0] } },
      { mesh: box, material: { baseColor: [0.1, 0.2, 0.9, 1] }, transform: { position: [0, -1, 0], rotation: quatFromEuler(0, 0.5, 0) } },
    ];
    const queueMark = fake.queueCalls.length;
    const encoder = device.beginFrame();
    const targetId = device.getScreenRenderTarget().id;
    const pass = encoder.beginPass({ targets: [targetId], clearColor: [0, 0, 0, 1], clearDepth: 1 });
    let stats: ReturnType<MeshLitRenderer['render']> | undefined;
    stats = renderer.render(pass, scene, objects);
    encoder.endPass();
    device.submit(encoder);
    device.present();

    expect(stats).toEqual({
      objects: 2,
      drawCalls: 2,
      vertices: 28,
      triangles: 14,
      uniformUploads: 3,
    });

    // 队列写入（渲染阶段）：scene 128 + object0 160 + object1 160
    const writes = fake.queueCalls
      .slice(queueMark)
      .filter((call): call is Extract<(typeof fake.queueCalls)[number], { kind: 'writeBuffer' }> => call.kind === 'writeBuffer');
    expect(writes).toHaveLength(3);
    expect(bytesOf(writes[0]!.data)).toHaveLength(128);
    expect(Array.from(bytesOf(writes[0]!.data))).toEqual(Array.from(sceneUniformBytesFromScene(scene)));
    expect(bytesOf(writes[1]!.data)).toHaveLength(160);
    expect(Array.from(bytesOf(writes[1]!.data))).toEqual(Array.from(objectUniformBytes(objects[0]!, 0)));
    expect(bytesOf(writes[2]!.data)).toHaveLength(160);
    expect(Array.from(bytesOf(writes[2]!.data))).toEqual(Array.from(objectUniformBytes(objects[1]!, 1)));

    // 对象 bind group：两个 160B uniform block
    const bindGroups = fake.createdOf('bind-group');
    expect(bindGroups).toHaveLength(3); // scene + object slot 0 + object slot 1
    for (const bindGroup of bindGroups.slice(1)) {
      const desc = bindGroup.descriptor as {
        entries: { binding: number; resource: { offset: number; size: number } }[];
      };
      expect(desc.entries[0]).toMatchObject({ binding: 0 });
      expect(desc.entries[0]!.resource.offset).toBe(0);
      expect(desc.entries[0]!.resource.size).toBe(160);
    }

    const relevantCalls = passCallsOf(fake, pass);
    const draws = relevantCalls.filter((call) => call.method === 'drawIndexed');
    expect(draws.map((call) => call.args)).toEqual([
      [6, 1, 0, 0, 0],
      [36, 1, 0, 0, 0],
    ]);
    expect(relevantCalls.filter((call) => call.method === 'setPipeline')).toHaveLength(1);
    const groupCalls = relevantCalls.filter((call) => call.method === 'setBindGroup');
    expect(groupCalls.some((call) => call.args[0] === 0)).toBe(true);
    expect(groupCalls.some((call) => call.args[0] === 1)).toBe(true);
    const vertexCalls = relevantCalls.filter((call) => call.method === 'setVertexBuffer');
    expect(vertexCalls.length).toBeGreaterThanOrEqual(2);
    expect(vertexCalls.every((call) => call.args[0] === 0)).toBe(true);
    const indexCalls = relevantCalls.filter((call) => call.method === 'setIndexBuffer');
    expect(indexCalls.length).toBeGreaterThanOrEqual(2);
    expect(indexCalls.every((call) => call.args[1] === 'uint16')).toBe(true);

    // 第二次 render 复用对象池，不新增 bind group / buffer
    const bindGroupCount = fake.createdOf('bind-group').length;
    const bufferCount = fake.createdOf('buffer').length;
    const secondMark = fake.queueCalls.length;
    const encoder2 = device.beginFrame();
    const pass2 = encoder2.beginPass({ targets: [targetId], clearDepth: 1 });
    renderer.render(pass2, scene, [{ mesh: quad }]);
    encoder2.endPass();
    device.submit(encoder2);
    device.present();
    expect(fake.createdOf('bind-group').length).toBe(bindGroupCount);
    expect(fake.createdOf('buffer').length).toBe(bufferCount);
    expect(fake.queueCalls.slice(secondMark).filter((call) => call.kind === 'writeBuffer')).toHaveLength(2);

    // dispose：只销毁渲染器自有 buffer（scene + 2 objects），不销毁调用方 mesh 的 buffer
    const meshBufferIds = new Set(
      fake
        .createdOf('buffer')
        .slice(0, 4)
        .map((record) => record.id),
    );
    renderer.dispose();
    const destroyedBuffers = fake.destroyed.filter((record) => record.kind === 'buffer');
    expect(destroyedBuffers).toHaveLength(3);
    for (const record of destroyedBuffers) {
      expect(meshBufferIds.has(record.id)).toBe(false);
    }
    const destroyedAfter = device.destroyedHandles.length;
    renderer.dispose();
    expect(device.destroyedHandles.length).toBe(destroyedAfter);
    expectEngineError(
      () => renderer.render({} as PassEncoder, scene, [{ mesh: quad }]),
      'INVALID_STATE',
    );
    quad.dispose();
    box.dispose();
  });

  test('WebGPU 语言不匹配：GLSL 变体被设备 CAPABILITY_UNAVAILABLE 拒绝并清理', () => {
    const fake = new FakeWebGPUDevice();
    const screen = new FakeWebGPUScreenProvider({ device: fake, width: 320, height: 180, depthFormat: 'Depth24' });
    const device = new TrackingWebGPUDevice(fake, { screen });
    const error = expectEngineError(
      () => new MeshLitRenderer(device, { shader: glslShader }),
      'CAPABILITY_UNAVAILABLE',
    );
    expect(error.hint).toBeTruthy();
    // 失败早于任何 WebGPU 资源创建：无 shader module / pipeline / bind group 残留
    expect(fake.createdOf('shader-module')).toHaveLength(0);
    expect(fake.createdOf('render-pipeline')).toHaveLength(0);
    expect(fake.createdOf('bind-group')).toHaveLength(0);
    expect(device.destroyedHandles).toHaveLength(0);
  });
});

describe('ADR-0038：3D 跨后端 clip.y 补偿（WebGL2 镜像 / 背面剔除修复）', () => {
  test('flipClipYRow 只翻转 clip.y 行 m[1]/m[5]/m[9]/m[13]，不修改输入，其余元素不变', () => {
    const m = new Float32Array(16);
    for (let i = 0; i < 16; i += 1) m[i] = i + 1;
    const before = Array.from(m);
    const flipped = flipClipYRow(m);
    expect(Array.from(m)).toEqual(before); // 不修改输入
    expect(flipped).not.toBe(m);
    for (const i of [1, 5, 9, 13]) expect(flipped[i]).toBe(-before[i]!);
    for (let i = 0; i < 16; i += 1) {
      if (![1, 5, 9, 13].includes(i)) expect(flipped[i]).toBe(before[i]);
    }
  });

  test('两次 flip 恢复原矩阵（GLSL 变体 flip 抵消 naga 的 y 翻转，绕序 det 复原）', () => {
    const m = new Float32Array(16);
    for (let i = 0; i < 16; i += 1) m[i] = (i % 4) + i * 0.5;
    const twice = flipClipYRow(flipClipYRow(m));
    expect(Array.from(twice)).toEqual(Array.from(m));
  });

  test('sceneUniformBytesFromScene：GLSL 变体 viewProjection 的前 64 字节按 clip.y 行翻转，WGSL 不变', () => {
    const scene = makeScene();
    const wgslBytes = sceneUniformBytesFromScene(scene, 'wgsl');
    const glslBytes = sceneUniformBytesFromScene(scene, 'glsl-es-300');
    const defaultBytes = sceneUniformBytesFromScene(scene);
    expect(Array.from(defaultBytes)).toEqual(Array.from(wgslBytes)); // 缺省 = WGSL 规范矩阵
    // 前 64 字节是 viewProjection（16 floats），按列主序 m[1]/m[5]/m[9]/m[13] 取反。
    const view = new DataView(wgslBytes.buffer, wgslBytes.byteOffset, wgslBytes.byteLength);
    const glslView = new DataView(glslBytes.buffer, glslBytes.byteOffset, glslBytes.byteLength);
    for (const floatIndex of [1, 5, 9, 13]) {
      expect(glslView.getFloat32(floatIndex * 4, true)).toBeCloseTo(-view.getFloat32(floatIndex * 4, true), 5);
    }
    for (let i = 0; i < 16; i += 1) {
      if (![1, 5, 9, 13].includes(i)) {
        expect(glslView.getFloat32(i * 4, true)).toBe(view.getFloat32(i * 4, true));
      }
    }
    // 其余 UBO 字段（cameraPosition / light / ambient）不受影响
    for (let byte = 64; byte < 128; byte += 4) {
      expect(glslView.getFloat32(byte, true)).toBe(view.getFloat32(byte, true));
    }
  });

  test('非法矩阵 → INVALID_ARGUMENT', () => {
    expectEngineError(() => flipClipYRow([1, 2, 3] as never), 'INVALID_ARGUMENT');
  });
});
