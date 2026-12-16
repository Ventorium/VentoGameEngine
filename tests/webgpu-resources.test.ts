/**
 * G4b-1 — WebGPU 资源 / 着色器 / 上传层测试。
 *
 * 证据等级：**1（fake WebGPU）**。所有测试只使用 `FakeWebGPUDevice` 记录调用与注入失败，
 * 证明资源层自身的参数校验、WebGPU 描述符 / 调用映射与生命周期；不代表真实 GPU 驱动
 * 校验、管线编译或浏览器 / 真机结果（等级 2+，由 G4b-2+ 的真实宿主测试负责）。
 */

import { describe, expect, test } from 'bun:test';

import { EngineError } from '@ventogame/core';

import {
  WEBGPU_L0_IMPLEMENTED_CAPABILITIES,
  WebGPUBufferUsage,
  WebGPUResources,
  WebGPUShaderStage,
  WebGPUTextureUsage,
  blendModeToWebGPU,
  cullModeToWebGPU,
  depthFormatToWebGPUFormat,
  filterModeToWebGPU,
  pixelFormatToWebGPUFormat,
  primitiveTopologyToWebGPU,
  vertexFormatToWebGPUFormat,
  webgpuMipLevelCount,
  wrapModeToWebGPU,
  type BufferHandle,
  type ShaderHandle,
  type TextureHandle,
  type WebGPUDeviceLike,
  type WebGPUBuffer,
  type WebGPUTexture,
  type WebGPUResourcesOptions,
} from '../packages/graphics/src/index';
import {
  FakeWebGPUDevice,
  type FakeWebGPUDeviceOptions,
} from './fixtures/webgpu-fake-device';

const WGSL_VERTEX =
  '@vertex fn vs_main(@location(0) pos: vec2<f32>) -> @builtin(position) vec4<f32> { return vec4<f32>(pos, 0.0, 1.0); }';
const WGSL_FRAGMENT =
  '@fragment fn fs_main() -> @location(0) vec4<f32> { return vec4<f32>(1.0, 0.0, 0.0, 1.0); }';

function expectEngineError(action: () => unknown, code: EngineError['code']): EngineError {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(EngineError);
    const engineError = error as EngineError;
    expect(engineError.code).toBe(code);
    return engineError;
  }
  throw new Error(`expected EngineError(${code}) to be thrown`);
}

function setup(
  resourcesOptions?: WebGPUResourcesOptions,
  deviceOptions?: FakeWebGPUDeviceOptions,
): { device: FakeWebGPUDevice; resources: WebGPUResources } {
  const device = new FakeWebGPUDevice(deviceOptions);
  const resources = new WebGPUResources(device, resourcesOptions);
  return { device, resources };
}

function makeVertexShader(resources: WebGPUResources): ShaderHandle {
  return resources.createShader({
    label: 'vs',
    language: 'wgsl',
    stage: 'vertex',
    entryPoint: 'vs_main',
    code: WGSL_VERTEX,
  });
}

describe('G4b-1 — 导出、常量与资源层构造（fake WebGPU，证据等级 1）', () => {
  test('WebGPU 常量数值与规范一致且冻结；格式 / 枚举映射完整', () => {
    expect(WebGPUBufferUsage).toEqual({
      MAP_READ: 0x0001,
      MAP_WRITE: 0x0002,
      COPY_SRC: 0x0004,
      COPY_DST: 0x0008,
      INDEX: 0x0010,
      VERTEX: 0x0020,
      UNIFORM: 0x0040,
      STORAGE: 0x0080,
      INDIRECT: 0x0100,
      QUERY_RESOLVE: 0x0200,
    });
    expect(WebGPUTextureUsage).toEqual({
      COPY_SRC: 0x01,
      COPY_DST: 0x02,
      TEXTURE_BINDING: 0x04,
      STORAGE_BINDING: 0x08,
      RENDER_ATTACHMENT: 0x10,
    });
    expect(WebGPUShaderStage).toEqual({ VERTEX: 0x1, FRAGMENT: 0x2, COMPUTE: 0x4 });
    expect(Object.isFrozen(WebGPUBufferUsage)).toBe(true);
    expect(Object.isFrozen(WebGPUTextureUsage)).toBe(true);
    expect(Object.isFrozen(WebGPUShaderStage)).toBe(true);

    expect(pixelFormatToWebGPUFormat('R8')).toBe('r8unorm');
    expect(pixelFormatToWebGPUFormat('RG8')).toBe('rg8unorm');
    expect(pixelFormatToWebGPUFormat('RGBA8')).toBe('rgba8unorm');
    expect(pixelFormatToWebGPUFormat('RGBA16F')).toBe('rgba16float');
    expect(depthFormatToWebGPUFormat('Depth16')).toBe('depth16unorm');
    expect(depthFormatToWebGPUFormat('Depth24')).toBe('depth24plus');
    expect(depthFormatToWebGPUFormat('Depth24Stencil8')).toBe('depth24plus-stencil8');

    expect(vertexFormatToWebGPUFormat('float32')).toBe('float32');
    expect(vertexFormatToWebGPUFormat('float32x2')).toBe('float32x2');
    expect(vertexFormatToWebGPUFormat('float32x3')).toBe('float32x3');
    expect(vertexFormatToWebGPUFormat('float32x4')).toBe('float32x4');
    expect(vertexFormatToWebGPUFormat('uint8x4')).toBe('uint8x4');
    expect(vertexFormatToWebGPUFormat('uint16x2')).toBe('uint16x2');
    expect(vertexFormatToWebGPUFormat('uint16x4')).toBe('uint16x4');

    expect(primitiveTopologyToWebGPU('triangle-list')).toBe('triangle-list');
    expect(primitiveTopologyToWebGPU('triangle-strip')).toBe('triangle-strip');
    expect(primitiveTopologyToWebGPU('line-list')).toBe('line-list');
    expect(primitiveTopologyToWebGPU('point-list')).toBe('point-list');
    expect(cullModeToWebGPU('none')).toBe('none');
    expect(cullModeToWebGPU('front')).toBe('front');
    expect(cullModeToWebGPU('back')).toBe('back');
    expect(filterModeToWebGPU('nearest')).toBe('nearest');
    expect(filterModeToWebGPU('linear')).toBe('linear');
    expect(wrapModeToWebGPU('clamp-to-edge')).toBe('clamp-to-edge');
    expect(wrapModeToWebGPU('repeat')).toBe('repeat');
    expect(wrapModeToWebGPU('mirror-repeat')).toBe('mirror-repeat');

    expect(blendModeToWebGPU('none')).toBeUndefined();
    expect(blendModeToWebGPU('alpha')).toEqual({
      color: { operation: 'add', srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha' },
      alpha: { operation: 'add', srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
    });
    expect(blendModeToWebGPU('additive')).toEqual({
      color: { operation: 'add', srcFactor: 'src-alpha', dstFactor: 'one' },
      alpha: { operation: 'add', srcFactor: 'one', dstFactor: 'one' },
    });

    expect(webgpuMipLevelCount(8, 4, false)).toBe(1);
    expect(webgpuMipLevelCount(8, 4, true)).toBe(4);
    expect(webgpuMipLevelCount(3, 5, true)).toBe(3);
    expect(webgpuMipLevelCount(1, 1, true)).toBe(1);
  });

  test('默认构造：caps = platform ∩ L0 profile，limits 求交，featureLevel = 0，结果冻结', () => {
    const { device, resources } = setup();
    expect(resources.caps).toEqual(WEBGPU_L0_IMPLEMENTED_CAPABILITIES);
    expect(resources.featureLevel).toBe(0);
    expect(Object.isFrozen(resources.caps)).toBe(true);
    expect(Object.isFrozen(resources.limits)).toBe(true);
    expect(resources.limits.maxBufferSize).toBe(64 * 1024 * 1024);
    expect(resources.limits.maxBindGroups).toBe(4);
    expect(resources.limits.maxTextureDimension2D).toBe(8192);
    expect(resources.limits.uniformBufferOffsetAlignment).toBe(256);
    expect(resources.limits.maxUniformBlockSize).toBe(65536);
    expect(resources.resourceCount).toBe(0);
    expect(resources.hasResource(1)).toBe(false);
    // 只探测，不创建任何资源。
    expect(device.created).toEqual([]);
    expect(device.queueCalls).toEqual([]);
    expect(device.destroyed).toEqual([]);
  });

  test('构造从设备 limits 求交（低端宿主上限不会被 profile 抬高）', () => {
    const { resources } = setup(undefined, {
      limits: { maxTextureDimension2D: 2048, maxBufferSize: 4096, maxBindGroups: 1 },
    });
    expect(resources.limits.maxTextureDimension2D).toBe(2048);
    expect(resources.limits.maxBufferSize).toBe(4096);
    expect(resources.limits.maxBindGroups).toBe(1);
  });

  test('options 可覆盖 caps / limits 用于 L1 / L2 门控与仿真（不修改入参）', () => {
    const capsOption = {
      floatRenderTarget: true,
      depthTextureSampling: true,
      msaa: 4 as const,
      mrt: 2,
    };
    const limitsOption = { maxTextureDimension2D: 64, maxUniformBlockSize: 512 };
    const { resources } = setup({ caps: capsOption, limits: limitsOption });
    expect(resources.caps.floatRenderTarget).toBe(true);
    expect(resources.caps.msaa).toBe(4);
    expect(resources.caps.compute).toBe(false);
    expect(resources.featureLevel).toBe(1);
    expect(resources.limits.maxTextureDimension2D).toBe(64);
    expect(resources.limits.maxUniformBlockSize).toBe(512);
    expect(resources.limits.maxBufferSize).toBe(64 * 1024 * 1024);
    expect(capsOption).toEqual({
      floatRenderTarget: true,
      depthTextureSampling: true,
      msaa: 4,
      mrt: 2,
    });

    const fullL2 = setup({
      caps: {
        floatRenderTarget: true,
        depthTextureSampling: true,
        msaa: 4,
        mrt: 4,
        compute: true,
        storageBuffer: true,
        storageTexture: true,
        indirectDraw: true,
        timestampQuery: true,
      },
    });
    expect(fullL2.resources.featureLevel).toBe(2);
    const l3 = setup({
      caps: {
        floatRenderTarget: true,
        depthTextureSampling: true,
        msaa: 4,
        mrt: 4,
        compute: true,
        storageBuffer: true,
        storageTexture: true,
        indirectDraw: true,
        timestampQuery: true,
        extensions: ['ext-demo'],
      },
    });
    expect(l3.resources.featureLevel).toBe(3);
  });

  test('不满足 L0 基线或非法设备：INVALID_ARGUMENT（不伪造能力）', () => {
    const device = new FakeWebGPUDevice();
    const err = expectEngineError(
      () => new WebGPUResources(device, { caps: { uniformBuffer: false } }),
      'INVALID_ARGUMENT',
    );
    expect(err.hint).toContain('L0');
    expectEngineError(
      () => new WebGPUResources(null as unknown as WebGPUDeviceLike),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => new WebGPUResources({} as unknown as WebGPUDeviceLike),
      'INVALID_ARGUMENT',
    );
  });
});

describe('G4b-1 — Buffer 与 writeBuffer（fake WebGPU，证据等级 1）', () => {
  test('createBuffer 映射 label / size / usage 位标志，并自动附加 COPY_DST 供 host 上传', () => {
    const { device, resources } = setup();
    const handle = resources.createBuffer({
      label: 'vertices',
      size: 12,
      usage: ['vertex', 'copy-src'],
    });
    expect(typeof handle).toBe('number');
    const record = device.lastCreated('buffer');
    expect(record).toBeDefined();
    expect(record?.descriptor).toEqual({
      label: 'vertices',
      size: 12,
      usage:
        WebGPUBufferUsage.VERTEX | WebGPUBufferUsage.COPY_SRC | WebGPUBufferUsage.COPY_DST,
    });
    expect(record?.handle).toEqual(
      expect.objectContaining({ __webgpuObjectKind: 'buffer' }),
    );
    expect(resources.resourceCount).toBe(1);
    expect(resources.hasResource(handle)).toBe(true);
  });

  test('createBuffer 缺省 label 不写入描述符；size 不要求 4 的倍数（普通 buffer）', () => {
    const { device, resources } = setup();
    resources.createBuffer({ size: 7, usage: ['copy-dst'] });
    const record = device.lastCreated('buffer');
    expect(record?.descriptor).toEqual({
      size: 7,
      usage: WebGPUBufferUsage.COPY_DST,
    });
    expect(Object.prototype.hasOwnProperty.call(record?.descriptor ?? {}, 'label')).toBe(false);
  });

  test('createBuffer 全 usage 映射与校验失败（不调用设备、不登记资源）', () => {
    const { device, resources } = setup();
    resources.createBuffer({
      size: 64,
      usage: ['vertex', 'index', 'uniform', 'storage', 'copy-src', 'copy-dst'],
    });
    expect(device.lastCreated('buffer')?.descriptor).toEqual({
      size: 64,
      usage:
        WebGPUBufferUsage.VERTEX |
        WebGPUBufferUsage.INDEX |
        WebGPUBufferUsage.UNIFORM |
        WebGPUBufferUsage.STORAGE |
        WebGPUBufferUsage.COPY_SRC |
        WebGPUBufferUsage.COPY_DST,
    });

    const before = device.created.length;
    expectEngineError(() => resources.createBuffer({ size: 0, usage: ['vertex'] }), 'INVALID_ARGUMENT');
    expectEngineError(() => resources.createBuffer({ size: -4, usage: ['vertex'] }), 'INVALID_ARGUMENT');
    expectEngineError(() => resources.createBuffer({ size: 1.5, usage: ['vertex'] }), 'INVALID_ARGUMENT');
    expectEngineError(
      () => resources.createBuffer({ size: 16, usage: [] }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => resources.createBuffer({ size: 16, usage: ['bogus'] as unknown as [] }),
      'INVALID_ARGUMENT',
    );
    expect(device.created.length).toBe(before);
    expect(resources.resourceCount).toBe(1);

    const bounded = setup({ limits: { maxBufferSize: 16 } });
    const err = expectEngineError(
      () => bounded.resources.createBuffer({ size: 17, usage: ['vertex'] }),
      'INVALID_ARGUMENT',
    );
    expect(err.message).toContain('超过上限');
    expect(bounded.device.created).toEqual([]);
  });

  test('writeBuffer 映射到 queue.writeBuffer（保留数据视图引用、offset），并支持 0 长度写入', () => {
    const { device, resources } = setup();
    const buffer = resources.createBuffer({ size: 16, usage: ['uniform'] });
    const data = new Float32Array([1, 2, 3, 4]);
    resources.writeBuffer(buffer, data);
    expect(device.queueCalls).toHaveLength(1);
    const call = device.queueCalls[0];
    expect(call?.kind).toBe('writeBuffer');
    if (call?.kind !== 'writeBuffer') throw new Error('unreachable');
    expect(call.buffer).toBe(device.lastCreated('buffer')?.handle as WebGPUBuffer);
    expect(call.bufferOffset).toBe(0);
    expect(call.data).toBe(data);
    expect(call.dataOffset).toBeUndefined();
    expect(call.size).toBeUndefined();

    const raw = new ArrayBuffer(16);
    const view = new Uint8Array(raw, 4, 4);
    resources.writeBuffer(buffer, view, 4);
    const second = device.queueCalls[1];
    if (second?.kind !== 'writeBuffer') throw new Error('unreachable');
    expect(second.data).toBe(view);
    expect(second.bufferOffset).toBe(4);

    resources.writeBuffer(buffer, new Uint8Array(0), 16);
    expect(device.queueCalls).toHaveLength(3);
    const third = device.queueCalls[2];
    if (third?.kind !== 'writeBuffer') throw new Error('unreachable');
    expect(third.bufferOffset).toBe(16);
  });

  test('writeBuffer 校验 offset / 边界 / WebGPU 4 字节对齐，失败不调用 queue', () => {
    const { device, resources } = setup();
    const buffer = resources.createBuffer({ size: 16, usage: ['uniform'] });
    const before = device.queueCalls.length;

    expectEngineError(() => resources.writeBuffer(buffer, 'bad' as unknown as ArrayBuffer), 'INVALID_ARGUMENT');
    expectEngineError(() => resources.writeBuffer(buffer, new Uint8Array(4), -4), 'INVALID_ARGUMENT');
    expectEngineError(() => resources.writeBuffer(buffer, new Uint8Array(4), 1.5), 'INVALID_ARGUMENT');
    expectEngineError(() => resources.writeBuffer(buffer, new Uint8Array(4), 16), 'INVALID_ARGUMENT');
    expectEngineError(() => resources.writeBuffer(buffer, new Uint8Array(8), 12), 'INVALID_ARGUMENT');

    const misalignedOffset = expectEngineError(
      () => resources.writeBuffer(buffer, new Uint8Array(4), 2),
      'INVALID_ARGUMENT',
    );
    expect(misalignedOffset.message).toContain('4 字节');
    const misalignedLength = expectEngineError(
      () => resources.writeBuffer(buffer, new Uint8Array(6), 0),
      'INVALID_ARGUMENT',
    );
    expect(misalignedLength.message).toContain('4 的倍数');

    expect(device.queueCalls.length).toBe(before);
  });

  test('帧内写时复制（ADR-0026）：已被 draw 引用的 Buffer 在打开帧内再写入时换新原生 Buffer 并上传完整影子', () => {
    const { device, resources } = setup();
    const buffer = resources.createBuffer({ label: 'cow', size: 6, usage: ['uniform'] });
    const firstNative = resources.getBufferInfo(buffer).native;
    // 未打开帧跟踪：直接 queue.writeBuffer，保留调用方数据引用。
    const first = new Uint8Array([1, 2, 3, 4]);
    resources.writeBuffer(buffer, first);
    const firstCall = device.queueCalls.filter((call) => call.kind === 'writeBuffer').at(-1);
    expect(firstCall?.data).toBe(first);
    expect(firstCall?.buffer).toBe(firstNative);

    resources.beginWriteTracking();
    // getBufferInfo 是 draw 时解析顶点 / 索引 / BindGroup Buffer 的同一入口 → 标记为已引用。
    expect(resources.getBufferInfo(buffer).native).toBe(firstNative);
    const writesBefore = device.queueCalls.filter((call) => call.kind === 'writeBuffer').length;
    resources.writeBuffer(buffer, new Uint8Array([9, 9, 9, 9]), 0);

    const createdBuffers = device.created.filter((record) => record.kind === 'buffer');
    expect(createdBuffers).toHaveLength(2);
    expect(createdBuffers[1]?.descriptor).toEqual({
      size: 8,
      usage: WebGPUBufferUsage.COPY_DST | WebGPUBufferUsage.UNIFORM,
    });
    const newNative = resources.getBufferInfo(buffer).native;
    expect(createdBuffers[1]?.handle).toBe(newNative);
    expect(newNative).not.toBe(firstNative);
    expect(resources.getBufferInfo(buffer).size).toBe(6);

    const writes = device.queueCalls.filter((call) => call.kind === 'writeBuffer');
    expect(writes).toHaveLength(writesBefore + 1);
    const cowCall = writes.at(-1);
    expect(cowCall?.buffer).toBe(newNative);
    expect(cowCall?.bufferOffset).toBe(0);
    expect(cowCall?.data).toBeInstanceOf(Uint8Array);
    expect([...(cowCall?.data as Uint8Array)]).toEqual([9, 9, 9, 9, 0, 0, 0, 0]);

    resources.endWriteTracking();
    expect(
      device.destroyed.some((entry) => entry.kind === 'buffer' && entry.handle === firstNative),
    ).toBe(true);
    // 跟踪结束后写入直接命中当前原生 Buffer，不再触发写时复制。
    resources.writeBuffer(buffer, new Uint8Array([7, 7, 7, 7]), 0);
    expect(device.created.filter((record) => record.kind === 'buffer')).toHaveLength(2);
    expect(resources.getBufferInfo(buffer).native).toBe(newNative);
  });

  test('帧内未参与 draw 的 Buffer、0 长度写入与帧外写入保持直接 queue.writeBuffer（不触发写时复制）', () => {
    const { device, resources } = setup();
    const buffer = resources.createBuffer({ size: 8, usage: ['vertex'] });
    const native = resources.getBufferInfo(buffer).native;
    resources.beginWriteTracking();
    resources.writeBuffer(buffer, new Float32Array([1, 2]), 0);
    const firstCall = device.queueCalls.filter((call) => call.kind === 'writeBuffer').at(-1);
    expect(firstCall?.buffer).toBe(native);
    expect(firstCall?.data).toBeInstanceOf(Float32Array);
    expect(resources.getBufferInfo(buffer).native).toBe(native);

    // 已被 draw 引用后，0 长度写入不改变内容、不触发 COW，仍直接调用 queue。
    const writesBefore = device.queueCalls.filter((call) => call.kind === 'writeBuffer').length;
    resources.writeBuffer(buffer, new Uint8Array(0), 4);
    expect(device.queueCalls.filter((call) => call.kind === 'writeBuffer')).toHaveLength(
      writesBefore + 1,
    );
    expect(resources.getBufferInfo(buffer).native).toBe(native);

    resources.endWriteTracking();
    resources.writeBuffer(buffer, new Uint8Array([4, 4, 4, 4]), 0);
    expect(resources.getBufferInfo(buffer).native).toBe(native);
    expect(device.created.filter((record) => record.kind === 'buffer')).toHaveLength(1);
    expect(device.destroyed).toHaveLength(0);
  });

  test('帧内写时复制上传失败：包装 INTERNAL、销毁失败的新 Buffer、保留旧原生与影子', () => {
    const { device, resources } = setup();
    const buffer = resources.createBuffer({ size: 8, usage: ['uniform'] });
    resources.beginWriteTracking();
    resources.writeBuffer(buffer, new Uint8Array([1, 1, 1, 1]), 0);
    const native = resources.getBufferInfo(buffer).native;
    device.failNext('write-buffer', new Error('upload failed'));
    let caught: unknown;
    try {
      resources.writeBuffer(buffer, new Uint8Array([2, 2, 2, 2]), 0);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(EngineError);
    expect((caught as EngineError).code).toBe('INTERNAL');
    expect(resources.getBufferInfo(buffer).native).toBe(native);

    const createdBuffers = device.created.filter((record) => record.kind === 'buffer');
    expect(createdBuffers).toHaveLength(2);
    expect(
      device.destroyed.some(
        (entry) => entry.kind === 'buffer' && entry.handle === createdBuffers[1]?.handle,
      ),
    ).toBe(true);

    // 失败写入不污染影子：后续成功 COW 上传 [旧影子 + 新数据]。
    resources.writeBuffer(buffer, new Uint8Array([3, 3, 3, 3]), 4);
    const cowCall = device.queueCalls.filter((call) => call.kind === 'writeBuffer').at(-1);
    expect(cowCall?.buffer).not.toBe(native);
    expect([...(cowCall?.data as Uint8Array)]).toEqual([1, 1, 1, 1, 3, 3, 3, 3]);
    resources.endWriteTracking();
  });

  test('writeBuffer / 设备失败错误语义：非 EngineError 包装为 INTERNAL(cause)，EngineError 透传', () => {
    const { device, resources } = setup();
    const buffer = resources.createBuffer({ size: 8, usage: ['uniform'] });
    const cause = new Error('queue lost');
    device.failNext('write-buffer', cause);
    const err = expectEngineError(
      () => resources.writeBuffer(buffer, new Uint8Array(4)),
      'INTERNAL',
    );
    expect(err.cause).toBe(cause);
    expect(err.details).toEqual({ operation: 'queue.writeBuffer' });

    const original = new EngineError('OUT_OF_MEMORY', 'engine queue error');
    device.failNext('write-buffer', original);
    const passed = expectEngineError(
      () => resources.writeBuffer(buffer, new Uint8Array(4)),
      'OUT_OF_MEMORY',
    );
    expect(passed).toBe(original);
  });

  test('buffer 句柄类型 / 已销毁 / 未知句柄：INVALID_ARGUMENT 或 NOT_FOUND', () => {
    const { resources } = setup();
    const buffer = resources.createBuffer({ size: 8, usage: ['uniform'] });
    const sampler = resources.createSampler({});
    expectEngineError(
      () => resources.writeBuffer(sampler as unknown as BufferHandle, new Uint8Array(4)),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => resources.writeBuffer(999_999 as BufferHandle, new Uint8Array(4)),
      'NOT_FOUND',
    );
    resources.destroy(buffer);
    expectEngineError(
      () => resources.writeBuffer(buffer, new Uint8Array(4)),
      'NOT_FOUND',
    );
  });
});

describe('G4b-1 — Texture、TextureView 缓存与 writeTexture（fake WebGPU，证据等级 1）', () => {
  test('createTexture 默认映射：size / format / usage（自动 COPY_DST）/ mip / sampleCount / 2d', () => {
    const { device, resources } = setup();
    const handle = resources.createTexture({
      label: 'albedo',
      width: 8,
      height: 4,
      format: 'RGBA8',
    });
    const record = device.lastCreated('texture');
    expect(record?.descriptor).toEqual({
      label: 'albedo',
      size: { width: 8, height: 4, depthOrArrayLayers: 1 },
      format: 'rgba8unorm',
      usage: WebGPUTextureUsage.TEXTURE_BINDING | WebGPUTextureUsage.COPY_DST,
      mipLevelCount: 1,
      sampleCount: 1,
      dimension: '2d',
    });
    expect(record?.handle).toEqual(expect.objectContaining({ __webgpuObjectKind: 'texture' }));
    expect(resources.hasResource(handle)).toBe(true);
  });

  test('createTexture 颜色格式映射；RGBA16F 采样纹理在 L0 可用，render-target 需 floatRenderTarget', () => {
    const { device, resources } = setup();
    resources.createTexture({ width: 2, height: 2, format: 'R8' });
    resources.createTexture({ width: 2, height: 2, format: 'RG8' });
    resources.createTexture({ width: 2, height: 2, format: 'RGBA16F' });
    expect(device.createdOf('texture').map((r) => (r.descriptor as { format: string }).format)).toEqual([
      'r8unorm',
      'rg8unorm',
      'rgba16float',
    ]);

    const before = device.created.length;
    const err = expectEngineError(
      () =>
        resources.createTexture({
          width: 2,
          height: 2,
          format: 'RGBA16F',
          usage: ['render-target', 'sampled'],
        }),
      'CAPABILITY_UNAVAILABLE',
    );
    expect(err.details).toEqual({ required: 'floatRenderTarget' });
    expect(device.created.length).toBe(before);

    const l1 = setup({ caps: { floatRenderTarget: true } });
    l1.resources.createTexture({
      width: 2,
      height: 2,
      format: 'RGBA16F',
      usage: ['render-target', 'sampled'],
    });
    expect(l1.device.lastCreated('texture')?.descriptor).toEqual(
      expect.objectContaining({
        format: 'rgba16float',
        usage:
          WebGPUTextureUsage.RENDER_ATTACHMENT |
          WebGPUTextureUsage.TEXTURE_BINDING |
          WebGPUTextureUsage.COPY_DST,
      }),
    );
  });

  test('createTexture usage 映射（全部用途）与 storage 能力门控', () => {
    const { device, resources } = setup();
    const before = device.created.length;
    const storageErr = expectEngineError(
      () =>
        resources.createTexture({
          width: 2,
          height: 2,
          format: 'RGBA8',
          usage: ['storage'],
        }),
      'CAPABILITY_UNAVAILABLE',
    );
    expect(storageErr.details).toEqual({ required: 'storageTexture' });
    expect(device.created.length).toBe(before);

    const l2 = setup({ caps: { storageTexture: true } });
    l2.resources.createTexture({
      width: 2,
      height: 2,
      format: 'RGBA8',
      usage: ['sampled', 'render-target', 'storage', 'copy-src', 'copy-dst'],
    });
    expect(l2.device.lastCreated('texture')?.descriptor).toEqual(
      expect.objectContaining({
        usage:
          WebGPUTextureUsage.TEXTURE_BINDING |
          WebGPUTextureUsage.RENDER_ATTACHMENT |
          WebGPUTextureUsage.STORAGE_BINDING |
          WebGPUTextureUsage.COPY_SRC |
          WebGPUTextureUsage.COPY_DST,
      }),
    );
  });

  test('createTexture mipLevelCount 与 mipmaps 语义（mipmaps:true 原生 usage 附加 RENDER_ATTACHMENT）', () => {
    const { device, resources } = setup();
    resources.createTexture({ width: 8, height: 4, format: 'RGBA8', mipmaps: true });
    resources.createTexture({ width: 3, height: 5, format: 'RGBA8', mipmaps: true });
    resources.createTexture({ width: 8, height: 4, format: 'RGBA8' });
    const records = device.createdOf('texture');
    expect(
      records.map((r) => (r.descriptor as { mipLevelCount: number }).mipLevelCount),
    ).toEqual([4, 3, 1]);
    // mipmap 生成需要把 mip 1..N-1 作为颜色附件：原生 usage 含 RENDER_ATTACHMENT；
    // 无 mipmaps 的纹理不附加该内部位。
    const usages = records.map((r) => (r.descriptor as { usage: number }).usage);
    expect(usages[0]! & WebGPUTextureUsage.RENDER_ATTACHMENT).toBe(
      WebGPUTextureUsage.RENDER_ATTACHMENT,
    );
    expect(usages[1]! & WebGPUTextureUsage.RENDER_ATTACHMENT).toBe(
      WebGPUTextureUsage.RENDER_ATTACHMENT,
    );
    expect(usages[2]! & WebGPUTextureUsage.RENDER_ATTACHMENT).toBe(0);
  });

  test('createTexture 参数校验：尺寸 / 格式 / usage / 上限（失败不调用设备）', () => {
    const { device, resources } = setup({ limits: { maxTextureDimension2D: 4 } });
    expectEngineError(
      () => resources.createTexture({ width: 0, height: 2, format: 'RGBA8' }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => resources.createTexture({ width: 2, height: 1.5, format: 'RGBA8' }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        resources.createTexture({
          width: 2,
          height: 2,
          format: 'RGB8' as unknown as 'RGBA8',
        }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        resources.createTexture({
          width: 2,
          height: 2,
          format: 'RGBA8',
          usage: ['bogus' as unknown as 'sampled'],
        }),
      'INVALID_ARGUMENT',
    );
    const sizeErr = expectEngineError(
      () => resources.createTexture({ width: 5, height: 4, format: 'RGBA8' }),
      'INVALID_ARGUMENT',
    );
    expect(sizeErr.message).toContain('maxTextureDimension2D');
    expect(device.created).toEqual([]);
  });

  test('sampleCount 门控：L0 拒绝 >1；caps.msaa=4 时只接受 WebGPU 合法的 4x 组合', () => {
    const l0 = setup();
    const l0Err = expectEngineError(
      () => l0.resources.createTexture({ width: 2, height: 2, format: 'RGBA8', sampleCount: 4 }),
      'CAPABILITY_UNAVAILABLE',
    );
    expect(l0Err.details).toEqual({ requested: 4, available: 1 });
    expectEngineError(
      () => l0.resources.createTexture({ width: 2, height: 2, format: 'RGBA8', sampleCount: 2 }),
      'CAPABILITY_UNAVAILABLE',
    );
    expect(l0.device.created).toEqual([]);

    const l1 = setup({ caps: { msaa: 4, storageTexture: true } });
    l1.resources.createTexture({
      width: 4,
      height: 4,
      format: 'RGBA8',
      sampleCount: 4,
      usage: ['render-target', 'sampled'],
    });
    expect(l1.device.lastCreated('texture')?.descriptor).toEqual(
      expect.objectContaining({
        sampleCount: 4,
        mipLevelCount: 1,
        usage:
          WebGPUTextureUsage.RENDER_ATTACHMENT |
          WebGPUTextureUsage.TEXTURE_BINDING |
          WebGPUTextureUsage.COPY_DST,
      }),
    );

    const before = l1.device.created.length;
    // WebGPU 规范要求 sampleCount > 1 时：mip 只有 1 层、必须 RENDER_ATTACHMENT、不能 storage。
    expectEngineError(
      () =>
        l1.resources.createTexture({
          width: 2,
          height: 2,
          format: 'RGBA8',
          sampleCount: 4,
        }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        l1.resources.createTexture({
          width: 2,
          height: 2,
          format: 'RGBA8',
          sampleCount: 4,
          mipmaps: true,
          usage: ['render-target', 'sampled'],
        }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        l1.resources.createTexture({
          width: 2,
          height: 2,
          format: 'RGBA8',
          sampleCount: 4,
          usage: ['render-target', 'storage'],
        }),
      'INVALID_ARGUMENT',
    );
    // WebGPU 合法采样数只有 1 / 4；引擎 SampleCount 2 即使 caps.msaa=4 也不能映射。
    const twoErr = expectEngineError(
      () =>
        l1.resources.createTexture({
          width: 2,
          height: 2,
          format: 'RGBA8',
          sampleCount: 2,
          usage: ['render-target', 'sampled'],
        }),
      'CAPABILITY_UNAVAILABLE',
    );
    expect(twoErr.details).toEqual({ requested: 2 });
    expect(l1.device.created.length).toBe(before);
  });

  test('getTextureView 懒创建并缓存；重复读取不重复调用 createView', () => {
    const { device, resources } = setup();
    const texture = resources.createTexture({ width: 2, height: 2, format: 'RGBA8' });
    const first = resources.getTextureView(texture);
    const second = resources.getTextureView(texture);
    expect(second).toBe(first);
    expect(first.__webgpuObjectKind).toBe('texture-view');
    const viewRecords = device.createdOf('texture-view');
    expect(viewRecords).toHaveLength(1);
    expect(viewRecords[0]?.handle).toBe(first);

    expectEngineError(
      () => resources.getTextureView(999_999 as TextureHandle),
      'NOT_FOUND',
    );
    const buffer = resources.createBuffer({ size: 4, usage: ['vertex'] });
    expectEngineError(
      () => resources.getTextureView(buffer as unknown as TextureHandle),
      'INVALID_ARGUMENT',
    );
  });

  test('getTextureView 失败：缺少 createView → INTERNAL；createView 抛错包装 INTERNAL 且不写缓存（重试可成功）', () => {
    const missing = setup();
    const missingDevice = missing.device;
    missingDevice.createTexture = () =>
      ({
        __webgpuObjectKind: 'texture',
      }) as unknown as ReturnType<FakeWebGPUDevice['createTexture']>;
    const textureWithoutView = missing.resources.createTexture({
      width: 2,
      height: 2,
      format: 'RGBA8',
    });
    const missingErr = expectEngineError(
      () => missing.resources.getTextureView(textureWithoutView),
      'INTERNAL',
    );
    expect(missingErr.hint).toContain('createView');

    const failed = setup();
    const texture = failed.resources.createTexture({ width: 2, height: 2, format: 'RGBA8' });
    const cause = new Error('view creation failed');
    failed.device.failNext('texture-view', cause);
    const viewErr = expectEngineError(
      () => failed.resources.getTextureView(texture),
      'INTERNAL',
    );
    expect(viewErr.cause).toBe(cause);
    expect(failed.device.createdOf('texture-view')).toHaveLength(0);
    const view = failed.resources.getTextureView(texture);
    expect(failed.device.createdOf('texture-view')).toHaveLength(1);
    expect(failed.resources.getTextureView(texture)).toBe(view);
  });

  test('writeTexture 默认布局映射到 queue.writeTexture（texture / mipLevel / origin / dataLayout / size），并按行序归一化', () => {
    const { device, resources } = setup();
    const texture = resources.createTexture({ width: 2, height: 2, format: 'RGBA8' });
    const data = new Uint8Array(16);
    for (let i = 0; i < data.length; i += 1) data[i] = i;
    resources.writeTexture(texture, data);
    expect(device.queueCalls).toHaveLength(1);
    const call = device.queueCalls[0];
    if (call?.kind !== 'writeTexture') throw new Error('unreachable');
    const textureHandle = device.lastCreated('texture')?.handle as WebGPUTexture;
    expect(call.destination).toEqual({ texture: textureHandle, mipLevel: 0, origin: [0, 0, 0] });
    // ADR-0026：引擎第 0 行 = v=0；WebGPU 上传前翻转行序（数据是副本，不修改调用方数组）。
    expect(call.data).not.toBe(data);
    expect(Array.from(call.data as Uint8Array)).toEqual([
      ...data.subarray(8, 16),
      ...data.subarray(0, 8),
    ]);
    expect(Array.from(data)).toEqual(Array.from({ length: 16 }, (_, index) => index));
    expect(call.dataLayout).toEqual({ offset: 0, bytesPerRow: 8, rowsPerImage: 2 });
    expect(call.size).toEqual({ width: 2, height: 2, depthOrArrayLayers: 1 });
  });

  test('writeTexture 支持子区域 / 指定 mip / bytesPerRow 行填充，且不要求 256 字节对齐', () => {
    const { device, resources } = setup();
    const texture = resources.createTexture({
      width: 4,
      height: 4,
      format: 'RGBA8',
      mipmaps: true,
    });
    const data = new Uint8Array(12);
    data.set([1, 2, 3, 4], 0);
    resources.writeTexture(texture, data, {
      mipLevel: 1,
      originX: 1,
      originY: 0,
      width: 1,
      height: 1,
      bytesPerRow: 4,
    });
    const call = device.queueCalls[0];
    if (call?.kind !== 'writeTexture') throw new Error('unreachable');
    expect(call.destination).toEqual({
      texture: device.lastCreated('texture')?.handle as WebGPUTexture,
      mipLevel: 1,
      // mip 1 为 2x2；height=1, originY=0 → 2 - (0 + 1) = 1（行序归一化镜像 origin.y）。
      origin: [1, 1, 0],
    });
    expect(call.dataLayout).toEqual({ offset: 0, bytesPerRow: 4, rowsPerImage: 1 });
    expect(call.size).toEqual({ width: 1, height: 1, depthOrArrayLayers: 1 });
    expect(Array.from(call.data as Uint8Array)).toEqual([1, 2, 3, 4]);

    // 8x4 RGBA8 的紧凑 bytesPerRow = 32（不是 256 的倍数）也能上传；
    // 规范明确 writeTexture 不对 bytesPerRow / dataLayout.offset 要求 256 字节对齐。
    const second = resources.createTexture({ width: 8, height: 4, format: 'RGBA8' });
    const rows = new Uint8Array(8 * 4 * 4);
    resources.writeTexture(second, rows);
    const secondCall = device.queueCalls[1];
    if (secondCall?.kind !== 'writeTexture') throw new Error('unreachable');
    expect(secondCall.dataLayout).toEqual({ offset: 0, bytesPerRow: 32, rowsPerImage: 4 });

    // R8（bpp=1）height=2, bytesPerRow=1：非 4 字节对齐的行步进仍被 WebGPU writeTexture 允许。
    const r8 = resources.createTexture({ width: 1, height: 2, format: 'R8' });
    resources.writeTexture(r8, new Uint8Array(2), { bytesPerRow: 1 });
    const r8Call = device.queueCalls[2];
    if (r8Call?.kind !== 'writeTexture') throw new Error('unreachable');
    expect(r8Call.dataLayout).toEqual({ offset: 0, bytesPerRow: 1, rowsPerImage: 2 });
  });

  test('writeTexture 行序归一化：按写入区域翻转行、镜像 origin.y、保留 bytesPerRow 行填充（ADR-0026）', () => {
    const { device, resources } = setup();
    const texture = resources.createTexture({ width: 4, height: 4, format: 'RGBA8' });
    const handle = device.lastCreated('texture')?.handle as WebGPUTexture;
    const data = new Uint8Array(24);
    for (let i = 0; i < data.length; i += 1) data[i] = i;
    // 写入区域 origin (1,1) 2x2，bytesPerRow=12（宽度 2*4=8 + 4 字节行填充）。
    resources.writeTexture(texture, data, {
      originX: 1,
      originY: 1,
      width: 2,
      height: 2,
      bytesPerRow: 12,
    });
    const call = device.queueCalls[0];
    if (call?.kind !== 'writeTexture') throw new Error('unreachable');
    expect(call.destination).toEqual({
      texture: handle,
      mipLevel: 0,
      origin: [1, 1, 0], // 4 - (1 + 2) = 1
    });
    expect(call.dataLayout).toEqual({ offset: 0, bytesPerRow: 12, rowsPerImage: 2 });
    expect(call.size).toEqual({ width: 2, height: 2, depthOrArrayLayers: 1 });
    expect(Array.from(call.data as Uint8Array)).toEqual([
      // 原第 2 行（data[12..19]）写到行步进的第一行，填充字节置 0。
      12, 13, 14, 15, 16, 17, 18, 19, 0, 0, 0, 0,
      // 原第 1 行（data[0..7]）写到第二行。
      0, 1, 2, 3, 4, 5, 6, 7, 0, 0, 0, 0,
    ]);

    // 单行写入行序不变，但 origin.y 仍按 mipHeight - (originY + height) 镜像。
    resources.writeTexture(texture, new Uint8Array([9, 8, 7, 6]), {
      originX: 0,
      originY: 1,
      width: 1,
      height: 1,
      bytesPerRow: 4,
    });
    const single = device.queueCalls[1];
    if (single?.kind !== 'writeTexture') throw new Error('unreachable');
    expect(single.destination).toEqual({ texture: handle, mipLevel: 0, origin: [0, 2, 0] });
    expect(single.dataLayout).toEqual({ offset: 0, bytesPerRow: 4, rowsPerImage: 1 });
    expect(Array.from(single.data as Uint8Array)).toEqual([9, 8, 7, 6]);
  });

  test('writeTexture 校验数据长度 / 布局 / mip / sampleCount；失败不调用 queue', () => {
    const { device, resources } = setup();
    const texture = resources.createTexture({ width: 2, height: 2, format: 'RGBA8' });
    const before = device.queueCalls.length;
    expectEngineError(
      () => resources.writeTexture(texture, 'bad' as unknown as Uint8Array),
      'INVALID_ARGUMENT',
    );
    expectEngineError(() => resources.writeTexture(texture, new Uint8Array(15)), 'INVALID_ARGUMENT');
    expectEngineError(
      () => resources.writeTexture(texture, new Uint8Array(16), { mipLevel: 1 }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => resources.writeTexture(texture, new Uint8Array(16), { originX: 2 }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => resources.writeTexture(texture, new Uint8Array(16), { bytesPerRow: 6 }),
      'INVALID_ARGUMENT',
    );
    expect(
      expectEngineError(
        () => resources.writeTexture(texture, new Uint8Array(16), { bytesPerRow: 4 }),
        'INVALID_ARGUMENT',
      ).message,
    ).toContain('bytesPerRow');
    expect(device.queueCalls.length).toBe(before);

    const msaa = setup({ caps: { msaa: 4 } });
    const msaaTexture = msaa.resources.createTexture({
      width: 2,
      height: 2,
      format: 'RGBA8',
      sampleCount: 4,
      usage: ['render-target', 'sampled'],
    });
    expectEngineError(
      () => msaa.resources.writeTexture(msaaTexture, new Uint8Array(16)),
      'INVALID_ARGUMENT',
    );
    expect(msaa.device.queueCalls).toEqual([]);
  });

  test('writeTexture 的数据视图 byteOffset 不影响长度计算；queue 抛错包装 INTERNAL / 透传 EngineError', () => {
    const { device, resources } = setup();
    const texture = resources.createTexture({ width: 2, height: 2, format: 'RGBA8' });
    const raw = new ArrayBuffer(20);
    const full = new Uint8Array(raw);
    for (let i = 0; i < full.length; i += 1) full[i] = i;
    const view = new Uint8Array(raw, 4, 16);
    resources.writeTexture(texture, view);
    const call = device.queueCalls[0];
    if (call?.kind !== 'writeTexture') throw new Error('unreachable');
    // 只读取视图范围 [4, 20) 的字节，并按 2x2 行序翻转（副本不影响原视图）。
    expect(call.data).not.toBe(view);
    expect(Array.from(call.data as Uint8Array)).toEqual([
      ...full.subarray(12, 20),
      ...full.subarray(4, 12),
    ]);

    const cause = new Error('device lost');
    device.failNext('write-texture', cause);
    const wrapped = expectEngineError(
      () => resources.writeTexture(texture, new Uint8Array(16)),
      'INTERNAL',
    );
    expect(wrapped.cause).toBe(cause);
    expect(wrapped.details).toEqual({ operation: 'queue.writeTexture' });

    const original = new EngineError('INVALID_STATE', 'engine state error');
    device.failNext('write-texture', original);
    expect(expectEngineError(() => resources.writeTexture(texture, new Uint8Array(16)), 'INVALID_STATE')).toBe(
      original,
    );
  });

  test('writeTexture 句柄类型 / 已销毁 / 未知：INVALID_ARGUMENT 或 NOT_FOUND', () => {
    const { resources } = setup();
    const texture = resources.createTexture({ width: 2, height: 2, format: 'RGBA8' });
    const buffer = resources.createBuffer({ size: 4, usage: ['vertex'] });
    expectEngineError(
      () => resources.writeTexture(buffer as unknown as TextureHandle, new Uint8Array(16)),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => resources.writeTexture(999_999 as TextureHandle, new Uint8Array(16)),
      'NOT_FOUND',
    );
    resources.destroy(texture);
    expectEngineError(
      () => resources.writeTexture(texture, new Uint8Array(16)),
      'NOT_FOUND',
    );
  });
});

describe('G4b-1 — Sampler 与 Shader（fake WebGPU，证据等级 1）', () => {
  test('createSampler 默认映射与自定义 filter / wrap / anisotropy', () => {
    const { device, resources } = setup();
    resources.createSampler({});
    expect(device.lastCreated('sampler')?.descriptor).toEqual({
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge',
      addressModeW: 'clamp-to-edge',
      magFilter: 'linear',
      minFilter: 'linear',
      mipmapFilter: 'linear',
      maxAnisotropy: 1,
    });
    expect(
      Object.prototype.hasOwnProperty.call(device.lastCreated('sampler')?.descriptor ?? {}, 'label'),
    ).toBe(false);

    resources.createSampler({
      label: 'nearest-rep',
      filter: 'nearest',
      wrap: 'repeat',
    });
    expect(device.lastCreated('sampler')?.descriptor).toEqual({
      label: 'nearest-rep',
      addressModeU: 'repeat',
      addressModeV: 'repeat',
      addressModeW: 'repeat',
      magFilter: 'nearest',
      minFilter: 'nearest',
      mipmapFilter: 'nearest',
      maxAnisotropy: 1,
    });

    resources.createSampler({ filter: 'linear', wrap: 'mirror-repeat', anisotropy: 8 });
    expect(device.lastCreated('sampler')?.descriptor).toEqual(
      expect.objectContaining({
        addressModeU: 'mirror-repeat',
        addressModeV: 'mirror-repeat',
        addressModeW: 'mirror-repeat',
        maxAnisotropy: 8,
      }),
    );
  });

  test('createSampler 校验：anisotropy 上限、各向异性要求三个 filter 均 linear、非法参数', () => {
    const { device, resources } = setup();
    const over = expectEngineError(
      () => resources.createSampler({ anisotropy: 17 }),
      'CAPABILITY_UNAVAILABLE',
    );
    expect(over.details).toEqual({ requested: 17, maxAnisotropy: 16 });
    expect(device.created).toEqual([]);

    const nearest = expectEngineError(
      () => resources.createSampler({ filter: 'nearest', anisotropy: 2 }),
      'INVALID_ARGUMENT',
    );
    expect(nearest.hint).toContain('linear');
    // anisotropy=1 时允许 nearest（不是各向异性采样）。
    resources.createSampler({ filter: 'nearest', anisotropy: 1 });
    resources.createSampler({ filter: 'linear', anisotropy: 2 });

    expectEngineError(() => resources.createSampler({ anisotropy: 0 }), 'INVALID_ARGUMENT');
    expectEngineError(() => resources.createSampler({ anisotropy: 1.5 }), 'INVALID_ARGUMENT');
    expectEngineError(
      () => resources.createSampler({ filter: 'bogus' as unknown as 'linear' }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => resources.createSampler({ wrap: 'bogus' as unknown as 'repeat' }),
      'INVALID_ARGUMENT',
    );

    const capped = setup({ limits: { maxAnisotropy: 4 } });
    const cappedErr = expectEngineError(
      () => capped.resources.createSampler({ anisotropy: 5 }),
      'CAPABILITY_UNAVAILABLE',
    );
    expect(cappedErr.details).toEqual({ requested: 5, maxAnisotropy: 4 });
  });

  test('createShader 只接受 WGSL：代码 / entryPoint 原样映射，不运行期转译 GLSL', () => {
    const { device, resources } = setup();
    const shader = resources.createShader({
      label: 'vs',
      language: 'wgsl',
      stage: 'vertex',
      entryPoint: 'vs_main',
      code: WGSL_VERTEX,
    });
    expect(typeof shader).toBe('number');
    expect(device.lastCreated('shader-module')?.descriptor).toEqual({
      label: 'vs',
      code: WGSL_VERTEX,
    });

    // 即使人为把 caps.shaderLanguage 注入成包含 glsl-es-300，WebGPU 资源层仍拒绝 GLSL。
    const injected = setup({ caps: { shaderLanguage: ['wgsl', 'glsl-es-300'] } });
    const glslErr = expectEngineError(
      () =>
        injected.resources.createShader({
          language: 'glsl-es-300',
          stage: 'vertex',
          entryPoint: 'main',
          code: 'void main() {}',
        }),
      'CAPABILITY_UNAVAILABLE',
    );
    expect(glslErr.hint).toContain('WGSL');
    expect(glslErr.hint).toContain('转译');
    expect(injected.device.created).toEqual([]);

    const unknownLang = expectEngineError(
      () =>
        resources.createShader({
          language: 'glsl-es-300',
          stage: 'vertex',
          entryPoint: 'main',
          code: 'void main() {}',
        }),
      'CAPABILITY_UNAVAILABLE',
    );
    expect(unknownLang.details).toEqual(
      expect.objectContaining({ requested: 'glsl-es-300', supported: ['wgsl'] }),
    );
  });

  test('createShader 校验 code / entryPoint / stage / compute 门控', () => {
    const { device, resources } = setup();
    expectEngineError(
      () => resources.createShader({ language: 'wgsl', stage: 'vertex', entryPoint: 'main', code: '' }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => resources.createShader({ language: 'wgsl', stage: 'vertex', entryPoint: 'main', code: '   ' }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => resources.createShader({ language: 'wgsl', stage: 'vertex', code: WGSL_VERTEX }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => resources.createShader({ language: 'wgsl', stage: 'vertex', entryPoint: '  ', code: WGSL_VERTEX }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        resources.createShader({
          language: 'wgsl',
          stage: 'geometry' as unknown as 'vertex',
          entryPoint: 'main',
          code: WGSL_VERTEX,
        }),
      'INVALID_ARGUMENT',
    );

    const computeErr = expectEngineError(
      () =>
        resources.createShader({
          language: 'wgsl',
          stage: 'compute',
          entryPoint: 'cs_main',
          code: '@compute @workgroup_size(1) fn cs_main() {}',
        }),
      'CAPABILITY_UNAVAILABLE',
    );
    expect(computeErr.details).toEqual({ required: 'compute' });
    expect(device.created).toEqual([]);

    const l2 = setup({ caps: { compute: true } });
    l2.resources.createShader({
      label: 'cs',
      language: 'wgsl',
      stage: 'compute',
      entryPoint: 'cs_main',
      code: '@compute @workgroup_size(1) fn cs_main() {}',
    });
    expect(l2.device.lastCreated('shader-module')?.descriptor).toEqual({
      label: 'cs',
      code: '@compute @workgroup_size(1) fn cs_main() {}',
    });
  });

  test('createShader bindings meta：校验结构并按 texture kind 做能力门控', () => {
    const { device, resources } = setup();
    const validMeta = {
      uniformBlocks: [{ group: 0, binding: 0, glslName: 'Globals' }],
      textures: [
        {
          kind: 'sampled-texture' as const,
          glslName: 'uTex',
          texture: { group: 0, binding: 1 },
          sampler: { group: 0, binding: 2 },
        },
      ],
    };
    resources.createShader({
      language: 'wgsl',
      stage: 'fragment',
      entryPoint: 'fs_main',
      code: WGSL_FRAGMENT,
      bindings: validMeta,
    });
    expect(device.createdOf('shader-module')).toHaveLength(1);

    // 结构非法的 meta 被共享校验拒绝。
    expectEngineError(
      () =>
        resources.createShader({
          language: 'wgsl',
          stage: 'fragment',
          entryPoint: 'fs_main',
          code: WGSL_FRAGMENT,
          bindings: {
            uniformBlocks: [{ group: -1, binding: 0, glslName: 'Bad' }],
            textures: [],
          },
        }),
      'INVALID_ARGUMENT',
    );

    const metaWithKind = (kind: 'sampled-texture' | 'depth-texture' | 'storage-texture' | 'external-texture') => ({
      uniformBlocks: [],
      textures: [
        {
          kind,
          glslName: 'uTex',
          texture: { group: 0, binding: 1 },
          sampler: { group: 0, binding: 2 },
        },
      ],
    });

    const depthErr = expectEngineError(
      () =>
        resources.createShader({
          language: 'wgsl',
          stage: 'fragment',
          entryPoint: 'fs_main',
          code: WGSL_FRAGMENT,
          bindings: metaWithKind('depth-texture'),
        }),
      'CAPABILITY_UNAVAILABLE',
    );
    expect(depthErr.details).toEqual(expect.objectContaining({ required: 'depthTextureSampling' }));

    const storageErr = expectEngineError(
      () =>
        resources.createShader({
          language: 'wgsl',
          stage: 'fragment',
          entryPoint: 'fs_main',
          code: WGSL_FRAGMENT,
          bindings: metaWithKind('storage-texture'),
        }),
      'CAPABILITY_UNAVAILABLE',
    );
    expect(storageErr.details).toEqual(expect.objectContaining({ required: 'storageTexture' }));

    const externalErr = expectEngineError(
      () =>
        resources.createShader({
          language: 'wgsl',
          stage: 'fragment',
          entryPoint: 'fs_main',
          code: WGSL_FRAGMENT,
          bindings: metaWithKind('external-texture'),
        }),
      'CAPABILITY_UNAVAILABLE',
    );
    expect(externalErr.details).toEqual(expect.objectContaining({ kind: 'external-texture' }));

    const l1 = setup({ caps: { depthTextureSampling: true, storageTexture: true } });
    l1.resources.createShader({
      language: 'wgsl',
      stage: 'fragment',
      entryPoint: 'fs_main',
      code: WGSL_FRAGMENT,
      bindings: metaWithKind('depth-texture'),
    });
    l1.resources.createShader({
      language: 'wgsl',
      stage: 'fragment',
      entryPoint: 'fs_main',
      code: WGSL_FRAGMENT,
      bindings: metaWithKind('storage-texture'),
    });
    expect(l1.device.createdOf('shader-module')).toHaveLength(2);
  });

  test('Sampler / Shader 设备失败语义与 destroy（无原生 destroy，仅移除记录）', () => {
    const { device, resources } = setup();
    const cause = new Error('shader compile threw');
    device.failNext('shader-module', cause);
    const err = expectEngineError(
      () => makeVertexShader(resources),
      'INTERNAL',
    );
    expect(err.cause).toBe(cause);
    expect(device.createdOf('shader-module')).toHaveLength(0);

    device.failNext('sampler', new EngineError('OUT_OF_MEMORY', 'sampler oom'));
    expectEngineError(() => resources.createSampler({}), 'OUT_OF_MEMORY');
    expect(device.createdOf('sampler')).toHaveLength(0);

    const sampler = resources.createSampler({});
    const shader = makeVertexShader(resources);
    expect(resources.resourceCount).toBe(2);
    resources.destroy(sampler);
    resources.destroy(shader);
    expect(resources.resourceCount).toBe(0);
    expect(resources.hasResource(sampler)).toBe(false);
    expect(resources.hasResource(shader)).toBe(false);
    expect(device.destroyed).toEqual([]);
  });
});

describe('G4b-1 — 销毁、句柄语义与 fake 失败注入（fake WebGPU，证据等级 1）', () => {
  test('buffer / texture destroy：调用底层 destroy 一次、移除记录、二次 destroy NOT_FOUND', () => {
    const { device, resources } = setup();
    const buffer = resources.createBuffer({ size: 8, usage: ['uniform'] });
    const texture = resources.createTexture({ width: 2, height: 2, format: 'RGBA8' });
    const bufferRecord = device.lastCreated('buffer');
    const textureRecord = device.lastCreated('texture');
    expect(bufferRecord).toBeDefined();
    expect(textureRecord).toBeDefined();
    const bufferId = bufferRecord?.id as number;
    const textureId = textureRecord?.id as number;
    const textureHandle = textureRecord?.handle as WebGPUTexture;
    expect(resources.resourceCount).toBe(2);

    resources.destroy(buffer);
    expect(resources.resourceCount).toBe(1);
    expect(resources.hasResource(buffer)).toBe(false);
    expect(device.destroyed).toEqual([
      { id: bufferId, kind: 'buffer', handle: bufferRecord?.handle },
    ]);

    resources.destroy(texture);
    expect(resources.resourceCount).toBe(0);
    expect(device.destroyed).toEqual([
      { id: bufferId, kind: 'buffer', handle: bufferRecord?.handle },
      { id: textureId, kind: 'texture', handle: textureHandle },
    ]);

    expectEngineError(() => resources.destroy(buffer), 'NOT_FOUND');
    expectEngineError(() => resources.destroy(texture), 'NOT_FOUND');
    expectEngineError(() => resources.destroy(999_999 as BufferHandle), 'NOT_FOUND');
    expect(device.destroyed).toHaveLength(2);
  });

  test('destroy 失败：非 EngineError 包装 INTERNAL(cause)，记录已移除且不重复调用原生 destroy', () => {
    const { device, resources } = setup();
    const buffer = resources.createBuffer({ size: 8, usage: ['uniform'] });
    const texture = resources.createTexture({ width: 2, height: 2, format: 'RGBA8' });
    const cause = new Error('destroy failed');
    device.failOn('buffer-destroy', cause);
    const bufferErr = expectEngineError(() => resources.destroy(buffer), 'INTERNAL');
    expect(bufferErr.cause).toBe(cause);
    expect(bufferErr.details).toEqual({ operation: 'Buffer.destroy' });
    expect(resources.hasResource(buffer)).toBe(false);
    expect(device.destroyed).toHaveLength(0);
    expectEngineError(() => resources.destroy(buffer), 'NOT_FOUND');
    expect(device.destroyed).toHaveLength(0);

    const original = new EngineError('INVALID_STATE', 'texture destroy state');
    device.failNext('texture-destroy', original);
    expect(expectEngineError(() => resources.destroy(texture), 'INVALID_STATE')).toBe(original);
    expect(resources.hasResource(texture)).toBe(false);
    expect(device.destroyed).toHaveLength(0);
  });

  test('destroy 后纹理视图缓存失效：再次 getTextureView NOT_FOUND；destroy 不调用 view.destroy', () => {
    const { device, resources } = setup();
    const texture = resources.createTexture({ width: 2, height: 2, format: 'RGBA8' });
    const view = resources.getTextureView(texture);
    expect(view.__webgpuObjectKind).toBe('texture-view');
    resources.destroy(texture);
    expectEngineError(() => resources.getTextureView(texture), 'NOT_FOUND');
    expect(device.destroyed).toHaveLength(1);
  });

  test('句柄跨资源表 / 外部句柄：NOT_FOUND，不影响原资源表', () => {
    const first = setup();
    const second = setup();
    const buffer = first.resources.createBuffer({ size: 8, usage: ['uniform'] });
    expectEngineError(() => second.resources.destroy(buffer), 'NOT_FOUND');
    expect(first.resources.hasResource(buffer)).toBe(true);
    expectEngineError(
      () => second.resources.writeBuffer(buffer, new Uint8Array(4)),
      'NOT_FOUND',
    );
    expect(second.resources.resourceCount).toBe(0);
  });

  test('fake 失败注入 API：failNext 一次性、failOn 持续、clearFailures 清除、构造 failures 生效', () => {
    const { device, resources } = setup();
    device.failNext('buffer', new Error('once'));
    expectEngineError(() => resources.createBuffer({ size: 4, usage: ['uniform'] }), 'INTERNAL');
    const ok = resources.createBuffer({ size: 4, usage: ['uniform'] });
    expect(resources.hasResource(ok)).toBe(true);

    device.failOn('sampler', new Error('always'));
    expectEngineError(() => resources.createSampler({}), 'INTERNAL');
    expectEngineError(() => resources.createSampler({}), 'INTERNAL');
    device.clearFailures();
    resources.createSampler({});
    expect(device.createdOf('sampler')).toHaveLength(1);

    const constructed = setup(undefined, {
      failures: { texture: new EngineError('OUT_OF_MEMORY', 'preconfigured') },
    });
    expectEngineError(
      () => constructed.resources.createTexture({ width: 2, height: 2, format: 'RGBA8' }),
      'OUT_OF_MEMORY',
    );
    expect(constructed.device.created).toEqual([]);
  });

  test('设备创建返回 null / undefined：视为 INTERNAL（不登记坏句柄）', () => {
    const { device, resources } = setup();
    device.createBuffer = () =>
      null as unknown as ReturnType<FakeWebGPUDevice['createBuffer']>;
    const err = expectEngineError(
      () => resources.createBuffer({ size: 4, usage: ['uniform'] }),
      'INTERNAL',
    );
    expect(err.details).toEqual({ operation: 'createBuffer' });
    expect(resources.resourceCount).toBe(0);
  });

  test('非 EngineError 设备创建失败包装 INTERNAL(cause)，不登记资源；EngineError 保留原实例', () => {
    const { device, resources } = setup();
    const cause = new Error('native failure');
    device.failNext('texture', cause);
    const err = expectEngineError(
      () => resources.createTexture({ width: 2, height: 2, format: 'RGBA8' }),
      'INTERNAL',
    );
    expect(err.cause).toBe(cause);
    expect(err.details).toEqual({ operation: 'createTexture' });
    expect(resources.resourceCount).toBe(0);

    const original = new EngineError('OUT_OF_MEMORY', 'texture allocation failed');
    device.failNext('texture', original);
    const passed = expectEngineError(
      () => resources.createTexture({ width: 2, height: 2, format: 'RGBA8' }),
      'OUT_OF_MEMORY',
    );
    expect(passed).toBe(original);
    expect(resources.resourceCount).toBe(0);
  });

  test('G4b-1 范围边界：WebGPUResources 只提供资源层，不实现 GraphicsDevice 帧 / 绘制 / 读回入口', () => {
    const { resources } = setup();
    for (const method of [
      'beginFrame',
      'endFrame',
      'beginRenderPass',
      'submit',
      'draw',
      'drawIndexed',
      'readPixels',
      'captureScreenshot',
      'createRenderTarget',
      'resize',
    ]) {
      expect((resources as unknown as Record<string, unknown>)[method]).toBeUndefined();
    }
    expect(Object.isFrozen(resources.caps)).toBe(true);
    expect(Object.isFrozen(resources.limits)).toBe(true);
  });

  test('fake 仅记录调用、不模拟真实驱动校验（证据等级 1 边界说明）', () => {
    const device = new FakeWebGPUDevice();
    // 直接对 fake 传违反 WebGPU 规范的描述符也会成功：fake 不是 GPU 驱动。
    const handle = device.createBuffer({ size: 3, usage: 0 });
    expect(handle.__webgpuObjectKind).toBe('buffer');
    expect(device.lastCreated('buffer')?.descriptor).toEqual({ size: 3, usage: 0 });
    // 资源层的同等非法输入会在到达设备前被拒绝。
    const resources = new WebGPUResources(device);
    expectEngineError(() => resources.createBuffer({ size: 3, usage: [] }), 'INVALID_ARGUMENT');
  });
});
