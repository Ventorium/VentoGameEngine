/**
 * `@ventogame/assets-graphics` — 纹理上传适配器测试。
 *
 * 证据等级：**等级 1（fake 驱动）**。使用真实 `WebGL2GraphicsDevice` + `FakeWebGL2Context`、
 * 真实 `WebGPUDevice` + `FakeWebGPUDevice`、`NullGraphicsDevice`；不涉及真实浏览器 / 驱动 /
 * 真机 / 定时器 / 网络。像素行序在 WebGPU 路径由设备层按 ADR-0026 翻转，上传器本身不翻转。
 */

import { describe, expect, test } from 'bun:test';

import { EngineError } from '../packages/core/src/index';
import {
  createCancellationController,
  isAssetCancelledError,
} from '../packages/assets/src/index';
import type {
  AssetUploadContext,
  CancellationSignal,
  DecodedPayload,
  NormalizedAssetDefinition,
} from '../packages/assets/src/index';
import {
  NullGraphicsDevice,
  WebGL2GraphicsDevice,
  WebGPUDevice,
  WebGPUTextureUsage,
} from '../packages/graphics/src/index';
import type {
  GraphicsDevice,
  TextureHandle,
  TextureWriteOptions,
} from '../packages/graphics/src/index';
import {
  createGraphicsAssetUploader,
  GraphicsAssetUploader,
  isGraphicsUploadedResource,
} from '../packages/assets-graphics/src/index';
import type { GraphicsAssetUploaderOptions, GraphicsTexturePayload } from '../packages/assets-graphics/src/index';
import { FakeWebGL2Context } from './fixtures/webgl2-fake-context';
import type { FakeGLCall } from './fixtures/webgl2-fake-context';
import {
  FakeWebGPUDevice,
  FakeWebGPUScreenProvider,
} from './fixtures/webgpu-fake-device';

const MISSING = Symbol('missing');

/** 2×2 RGBA8：第 0 行（v=0）红/绿，第 1 行蓝/白。行内容不对称，可检测行序是否被翻转。 */
const PIXELS_2X2 = Uint8Array.from([
  255, 0, 0, 255, 0, 255, 0, 255,
  0, 0, 255, 255, 255, 255, 255, 255,
]);

function definitionFor(id: string, type = 'texture'): NormalizedAssetDefinition {
  return {
    id,
    type,
    dependencies: [],
    category: type === 'geometry' ? 'geometry' : 'textures',
  };
}

function uploadContext(
  id: string,
  signal?: CancellationSignal,
  type = 'texture',
): AssetUploadContext {
  return {
    assetId: id,
    definition: definitionFor(id, type),
    signal: signal ?? createCancellationController().signal,
    attempt: 1,
  };
}

function textureDecoded(
  payload: unknown,
  bytes?: number,
): DecodedPayload {
  return {
    value: payload,
    ...(bytes === undefined ? {} : { bytes }),
  };
}

async function expectRejects(action: () => Promise<unknown>): Promise<unknown> {
  try {
    await action();
  } catch (error) {
    return error;
  }
  throw new Error('expected promise to reject');
}

async function expectEngineError(
  action: () => Promise<unknown>,
  code: EngineError['code'],
): Promise<EngineError> {
  const error = await expectRejects(action);
  expect(error).toBeInstanceOf(EngineError);
  const engineError = error as EngineError;
  expect(engineError.code).toBe(code);
  expect(engineError.hint).toBeTruthy();
  return engineError;
}

function webgl2Env(): { gl: FakeWebGL2Context; device: WebGL2GraphicsDevice } {
  const gl = new FakeWebGL2Context();
  return { gl, device: new WebGL2GraphicsDevice(gl) };
}

function webgpuEnv(): { fake: FakeWebGPUDevice; device: WebGPUDevice } {
  const fake = new FakeWebGPUDevice();
  const screen = new FakeWebGPUScreenProvider({ device: fake });
  return { fake, device: new WebGPUDevice(fake, { screen }) };
}

function glCalls(gl: FakeWebGL2Context, method: string): readonly FakeGLCall[] {
  return gl.calls.filter((call) => call.method === method);
}

function glCreatedCount(gl: FakeWebGL2Context, kind: 'texture' | 'buffer'): number {
  return gl.createdHandles.filter((record) => record.kind === kind).length;
}

function glDeletedCount(gl: FakeWebGL2Context, kind: 'texture' | 'buffer'): number {
  return gl.deletedHandles.filter((record) => record.kind === kind).length;
}

function glLiveCount(gl: FakeWebGL2Context, kind: 'texture' | 'buffer'): number {
  let live = 0;
  for (const record of gl.createdHandles) {
    if (record.kind !== kind) continue;
    if (!gl.isHandleDeleted(record.handle)) live += 1;
  }
  return live;
}

function expectFlippedRows(source: Uint8Array, widthBytes: number, height: number): Uint8Array {
  const out = new Uint8Array(source.length);
  for (let row = 0; row < height; row += 1) {
    const targetRow = height - 1 - row;
    out.set(
      source.subarray(row * widthBytes, (row + 1) * widthBytes),
      targetRow * widthBytes,
    );
  }
  return out;
}

class FailingCreateGL extends FakeWebGL2Context {
  override createTexture(): ReturnType<FakeWebGL2Context['createTexture']> {
    throw new Error('gl-create-texture-fail');
  }
}

class FailingWriteGL extends FakeWebGL2Context {
  failDelete = false;
  readonly writeError = new Error('gl-write-texture-fail');
  readonly deleteError = new Error('gl-delete-texture-fail');

  override texSubImage2D(
    ..._args: Parameters<FakeWebGL2Context['texSubImage2D']>
  ): void {
    throw this.writeError;
  }

  override deleteTexture(
    texture: Parameters<FakeWebGL2Context['deleteTexture']>[0],
  ): void {
    if (this.failDelete) throw this.deleteError;
    super.deleteTexture(texture);
  }
}

describe('纹理上传 — WebGL2（fake GL，证据等级 1）', () => {
  test('上传 RGBA8 2×2：createTexture / texStorage2D / texSubImage2D 参数与逐字节数据一致；release 显式销毁且幂等', async () => {
    const { gl, device } = webgl2Env();
    const uploader = createGraphicsAssetUploader(device);
    expect(uploader).toBeInstanceOf(GraphicsAssetUploader);
    const payload: GraphicsTexturePayload = {
      kind: 'texture',
      width: 2,
      height: 2,
      format: 'RGBA8',
      data: PIXELS_2X2,
    };
    const result = await uploader.upload(
      'tex/hero',
      textureDecoded(payload, 16),
      uploadContext('tex/hero'),
    );

    expect(result.estimatedBytes).toBe(16);
    expect(result.confidence).toBe('high');
    expect(result.gpuResourceType).toBe('texture');
    expect(result.label).toBe('tex/hero');
    expect(result.measuredBytes).toBeUndefined();
    expect(result.gpuScope).toBeUndefined();
    expect(isGraphicsUploadedResource(result.resource)).toBe(true);
    const resource = result.resource;
    if (!isGraphicsUploadedResource(resource)) throw new Error('resource missing');
    expect(resource.kind).toBe('texture');
    expect(resource.assetId).toBe('tex/hero');
    expect(resource.bytes).toBe(16);
    if (resource.kind !== 'texture') throw new Error('expected texture resource');
    expect(resource.width).toBe(2);
    expect(resource.height).toBe(2);
    expect(resource.format).toBe('RGBA8');
    expect(resource.mipmaps).toBe(false);
    expect(resource.usage).toEqual(['sampled', 'copy-dst']);
    expect(typeof resource.handle).toBe('number');

    expect(glCreatedCount(gl, 'texture')).toBe(1);
    expect(glCreatedCount(gl, 'buffer')).toBe(0);
    expect(glCalls(gl, 'createTexture')).toHaveLength(1);
    const storage = glCalls(gl, 'texStorage2D');
    expect(storage).toHaveLength(1);
    expect(storage[0]?.args[1]).toBe(1); // levels = 1（mipmaps: false）
    expect(storage[0]?.args[3]).toBe(2); // width
    expect(storage[0]?.args[4]).toBe(2); // height

    const upload = glCalls(gl, 'texSubImage2D');
    expect(upload).toHaveLength(1);
    expect(upload[0]?.args[1]).toBe(0); // mipLevel
    expect(upload[0]?.args[2]).toBe(0); // xOffset
    expect(upload[0]?.args[3]).toBe(0); // yOffset
    expect(upload[0]?.args[4]).toBe(2); // width
    expect(upload[0]?.args[5]).toBe(2); // height
    expect(Array.from(upload[0]?.args[8] as Uint8Array)).toEqual(Array.from(PIXELS_2X2));
    expect(glCalls(gl, 'pixelStorei').some((call) => call.args[1] === 2)).toBe(true); // UNPACK_ROW_LENGTH = 2
    expect(glCalls(gl, 'generateMipmap')).toHaveLength(0);

    expect(uploader.getStats()).toEqual({ uploads: 1, releases: 0, tracked: 1, destroyFailures: 0 });
    expect(uploader.getTrackedResources()).toHaveLength(1);

    uploader.release('tex/hero', result.resource);
    expect(glDeletedCount(gl, 'texture')).toBe(1);
    expect(glLiveCount(gl, 'texture')).toBe(0);
    expect(uploader.getStats()).toEqual({ uploads: 1, releases: 1, tracked: 0, destroyFailures: 0 });

    // 重复 release 幂等：不再调用 device.destroy。
    uploader.release('tex/hero', result.resource);
    expect(glDeletedCount(gl, 'texture')).toBe(1);
    expect(glCalls(gl, 'deleteTexture')).toHaveLength(1);
    expect(uploader.getStats().releases).toBe(1);
  });

  test('兼容字段 pixels 与默认格式 RGBA8 可上传', async () => {
    const { gl, device } = webgl2Env();
    const uploader = createGraphicsAssetUploader(device);
    const result = await uploader.upload(
      'tex/alias',
      textureDecoded({
        kind: 'texture',
        width: 2,
        height: 2,
        pixels: PIXELS_2X2,
      }),
      uploadContext('tex/alias'),
    );
    expect(result.estimatedBytes).toBe(16);
    expect(glCalls(gl, 'texSubImage2D')[0]?.args[4]).toBe(2);
    uploader.release('tex/alias', result.resource);
    expect(glLiveCount(gl, 'texture')).toBe(0);
  });

  test('bytesPerRow padding：ROW_LENGTH 反映整像素步进；数据可包含末行 padding', async () => {
    const { gl, device } = webgl2Env();
    const uploader = createGraphicsAssetUploader(device);
    // width=2 RGBA8 => 8 字节/行；bytesPerRow=12（多 4 字节 padding/行），整行补齐共 24 字节。
    const padded = new Uint8Array(24);
    padded.set(PIXELS_2X2.subarray(0, 8), 0);
    padded.fill(0xaa, 8, 12);
    padded.set(PIXELS_2X2.subarray(8, 16), 12);
    padded.fill(0xbb, 20, 24);

    const result = await uploader.upload(
      'tex/padded',
      textureDecoded({
        kind: 'texture',
        width: 2,
        height: 2,
        data: padded,
        bytesPerRow: 12,
      }),
      uploadContext('tex/padded'),
    );
    expect(result.estimatedBytes).toBe(16); // GPU 分配仍是 2*2*4，不含源行 padding
    const upload = glCalls(gl, 'texSubImage2D')[0];
    expect(upload?.args[4]).toBe(2);
    expect(upload?.args[5]).toBe(2);
    expect(Array.from(upload?.args[8] as Uint8Array)).toEqual(Array.from(padded));
    expect(
      glCalls(gl, 'pixelStorei').some((call) => call.args[1] === 3),
    ).toBe(true); // UNPACK_ROW_LENGTH = 12 / 4 = 3
    uploader.release('tex/padded', result.resource);
    expect(glLiveCount(gl, 'texture')).toBe(0);

    // 末行不补齐（requiredBytes = 12*(2-1)+8 = 20）同样合法。
    const trimmed = padded.subarray(0, 20);
    const result2 = await uploader.upload(
      'tex/padded2',
      textureDecoded({
        kind: 'texture',
        width: 2,
        height: 2,
        data: trimmed,
        bytesPerRow: 12,
      }),
      uploadContext('tex/padded2'),
    );
    expect(result2.estimatedBytes).toBe(16);
    uploader.release('tex/padded2', result2.resource);
    expect(glLiveCount(gl, 'texture')).toBe(0);
  });

  test('mipmaps:true：分配完整 mip 层并在完整 mip0 上传后触发设备层 generateMipmap；估算包含 mip 链', async () => {
    const { gl, device } = webgl2Env();
    const uploader = createGraphicsAssetUploader(device);
    const pixels = new Uint8Array(4 * 2 * 4).fill(9);
    const result = await uploader.upload(
      'tex/mip',
      textureDecoded({
        kind: 'texture',
        width: 4,
        height: 2,
        data: pixels,
        mipmaps: true,
      }),
      uploadContext('tex/mip'),
    );
    // 4x2: 32 + 2x1: 8 + 1x1: 4 = 44
    expect(result.estimatedBytes).toBe(44);
    const resource = result.resource;
    if (!isGraphicsUploadedResource(resource) || resource.kind !== 'texture') {
      throw new Error('expected texture resource');
    }
    expect(resource.mipmaps).toBe(true);
    expect(glCalls(gl, 'texStorage2D')[0]?.args[1]).toBe(3);
    expect(glCalls(gl, 'generateMipmap')).toHaveLength(1);
    uploader.release('tex/mip', result.resource);
    expect(glLiveCount(gl, 'texture')).toBe(0);
  });

  test('options.generateMipmaps 作为 payload 缺省值；payload.mipmaps:false 可覆盖', async () => {
    const { gl, device } = webgl2Env();
    const uploader = createGraphicsAssetUploader(device, { generateMipmaps: true });
    const pixels = new Uint8Array(2 * 2 * 4);
    const result = await uploader.upload(
      'tex/default-mip',
      textureDecoded({ kind: 'texture', width: 2, height: 2, data: pixels }),
      uploadContext('tex/default-mip'),
    );
    expect(glCalls(gl, 'generateMipmap')).toHaveLength(1);
    expect(result.estimatedBytes).toBe(20); // 16 + 4
    uploader.release('tex/default-mip', result.resource);

    gl.clearCalls();
    const noMip = await uploader.upload(
      'tex/no-mip',
      textureDecoded({
        kind: 'texture',
        width: 2,
        height: 2,
        data: pixels,
        mipmaps: false,
      }),
      uploadContext('tex/no-mip'),
    );
    expect(noMip.estimatedBytes).toBe(16);
    expect(glCalls(gl, 'generateMipmap')).toHaveLength(0);
    uploader.release('tex/no-mip', noMip.resource);
    expect(glLiveCount(gl, 'texture')).toBe(0);
  });

  test('格式 R8 / RG8 / RGBA8 / RGBA16F 按字节数校验与估算；自定义 usage 透传', async () => {
    const { gl, device } = webgl2Env();
    const uploader = createGraphicsAssetUploader(device);
    const cases: { id: string; format: 'R8' | 'RG8' | 'RGBA8' | 'RGBA16F'; bytes: number }[] = [
      { id: 'fmt/r8', format: 'R8', bytes: 2 },
      { id: 'fmt/rg8', format: 'RG8', bytes: 4 },
      { id: 'fmt/rgba8', format: 'RGBA8', bytes: 8 },
      { id: 'fmt/rgba16f', format: 'RGBA16F', bytes: 16 },
    ];
    for (const item of cases) {
      const result = await uploader.upload(
        item.id,
        textureDecoded({
          kind: 'texture',
          width: 2,
          height: 1,
          format: item.format,
          data: new Uint8Array(item.bytes),
          usage: ['sampled', 'copy-src'],
        }),
        uploadContext(item.id),
      );
      expect(result.estimatedBytes).toBe(item.bytes);
      const resource = result.resource;
      if (!isGraphicsUploadedResource(resource) || resource.kind !== 'texture') {
        throw new Error('expected texture resource');
      }
      expect(resource.usage).toEqual(['sampled', 'copy-src']);
      uploader.release(item.id, result.resource);
    }
    expect(glLiveCount(gl, 'texture')).toBe(0);
    expect(uploader.getStats()).toEqual({ uploads: 4, releases: 4, tracked: 0, destroyFailures: 0 });
  });

  test('gpuScope 选项写入 GpuUploadResult.gpuScope', async () => {
    const { device } = webgl2Env();
    const uploader = createGraphicsAssetUploader(device, { gpuScope: 'scene-a' });
    const result = await uploader.upload(
      'tex/scoped',
      textureDecoded({ kind: 'texture', width: 1, height: 1, data: new Uint8Array(4) }),
      uploadContext('tex/scoped'),
    );
    expect(result.gpuScope).toBe('scene-a');
    uploader.release('tex/scoped', result.resource);
  });
});

describe('纹理上传 — WebGPU（fake WebGPU，证据等级 1）', () => {
  test('上传 RGBA8 2×2：描述符/写入调用正确，数据由设备层翻转行序（上传器不翻转）；release 销毁且幂等', async () => {
    const { fake, device } = webgpuEnv();
    const uploader = createGraphicsAssetUploader(device);
    const payload: GraphicsTexturePayload = {
      kind: 'texture',
      width: 2,
      height: 2,
      format: 'RGBA8',
      data: PIXELS_2X2,
    };
    const result = await uploader.upload(
      'tex/hero',
      textureDecoded(payload, 16),
      uploadContext('tex/hero'),
    );
    expect(result.estimatedBytes).toBe(16);
    expect(result.confidence).toBe('high');
    expect(result.gpuResourceType).toBe('texture');

    const textureCreate = fake.lastCreated('texture');
    expect(textureCreate).toBeDefined();
    const descriptor = textureCreate?.descriptor as {
      label: string;
      size: { width: number; height: number; depthOrArrayLayers: number };
      format: string;
      usage: number;
      mipLevelCount: number;
      sampleCount: number;
      dimension: string;
    };
    expect(descriptor.label).toBe('tex/hero');
    expect(descriptor.size).toEqual({ width: 2, height: 2, depthOrArrayLayers: 1 });
    expect(descriptor.format).toBe('rgba8unorm');
    expect(descriptor.mipLevelCount).toBe(1);
    expect(descriptor.sampleCount).toBe(1);
    expect((descriptor.usage & WebGPUTextureUsage.TEXTURE_BINDING) !== 0).toBe(true);
    expect((descriptor.usage & WebGPUTextureUsage.COPY_DST) !== 0).toBe(true);
    expect((descriptor.usage & WebGPUTextureUsage.RENDER_ATTACHMENT) === 0).toBe(true);

    const writes = fake.queueCalls.filter((call) => call.kind === 'writeTexture');
    expect(writes).toHaveLength(1);
    const write = writes[0];
    if (write === undefined || write.kind !== 'writeTexture') throw new Error('missing writeTexture');
    expect(write.dataLayout).toEqual({ offset: 0, bytesPerRow: 8, rowsPerImage: 2 });
    expect(write.size).toEqual({ width: 2, height: 2, depthOrArrayLayers: 1 });
    expect(write.destination.mipLevel).toBe(0);
    expect(write.destination.origin).toEqual([0, 0, 0]);
    const uploadedBytes = write.data as Uint8Array;
    expect(Array.from(uploadedBytes)).toEqual(
      Array.from(expectFlippedRows(PIXELS_2X2, 8, 2)),
    );
    expect(fake.createdOf('texture')).toHaveLength(1);
    expect(fake.destroyed).toHaveLength(0);

    uploader.release('tex/hero', result.resource);
    expect(fake.destroyed.filter((record) => record.kind === 'texture')).toHaveLength(1);
    expect(fake.destroyed.filter((record) => record.kind === 'buffer')).toHaveLength(0);
    expect(uploader.getStats()).toEqual({ uploads: 1, releases: 1, tracked: 0, destroyFailures: 0 });
    uploader.release('tex/hero', result.resource);
    expect(fake.destroyed.filter((record) => record.kind === 'texture')).toHaveLength(1);
  });

  test('bytesPerRow padding 透传设备层（保留 row stride，padding 由设备层清零）', async () => {
    const { fake, device } = webgpuEnv();
    const uploader = createGraphicsAssetUploader(device);
    const padded = new Uint8Array(24);
    padded.set(PIXELS_2X2.subarray(0, 8), 0);
    padded.fill(0xaa, 8, 12);
    padded.set(PIXELS_2X2.subarray(8, 16), 12);
    padded.fill(0xbb, 20, 24);
    const result = await uploader.upload(
      'tex/padded',
      textureDecoded({
        kind: 'texture',
        width: 2,
        height: 2,
        data: padded,
        bytesPerRow: 12,
      }),
      uploadContext('tex/padded'),
    );
    const write = fake.queueCalls.find((call) => call.kind === 'writeTexture');
    if (write === undefined || write.kind !== 'writeTexture') throw new Error('missing writeTexture');
    expect(write.dataLayout).toEqual({ offset: 0, bytesPerRow: 12, rowsPerImage: 2 });
    const bytes = write.data as Uint8Array;
    expect(bytes).toHaveLength(24);
    expect(Array.from(bytes.subarray(0, 8))).toEqual(Array.from(PIXELS_2X2.subarray(8, 16)));
    expect(Array.from(bytes.subarray(8, 12))).toEqual([0, 0, 0, 0]);
    expect(Array.from(bytes.subarray(12, 20))).toEqual(Array.from(PIXELS_2X2.subarray(0, 8)));
    expect(Array.from(bytes.subarray(20, 24))).toEqual([0, 0, 0, 0]);
    expect(result.estimatedBytes).toBe(16);
    uploader.release('tex/padded', result.resource);
    expect(fake.destroyed.filter((record) => record.kind === 'texture')).toHaveLength(1);
  });

  test('mipmaps:true：描述符分配完整 mip 链、设备层内部 blit 管线生成 mip；release 仅销毁纹理句柄', async () => {
    const { fake, device } = webgpuEnv();
    const uploader = createGraphicsAssetUploader(device);
    const result = await uploader.upload(
      'tex/mip',
      textureDecoded({
        kind: 'texture',
        width: 4,
        height: 2,
        data: new Uint8Array(4 * 2 * 4),
        mipmaps: true,
      }),
      uploadContext('tex/mip'),
    );
    expect(result.estimatedBytes).toBe(44);
    const create = fake.lastCreated('texture');
    const descriptor = create?.descriptor as { mipLevelCount: number; usage: number };
    expect(descriptor.mipLevelCount).toBe(3); // 4x2 → levels: 4x2, 2x1, 1x1
    expect((descriptor.usage & WebGPUTextureUsage.RENDER_ATTACHMENT) !== 0).toBe(true);
    expect(fake.createdOf('render-pipeline').length).toBeGreaterThanOrEqual(1);
    expect(fake.queueCalls.some((call) => call.kind === 'submit')).toBe(true);
    expect(fake.createdOf('texture')).toHaveLength(1);
    uploader.release('tex/mip', result.resource);
    expect(fake.destroyed.filter((record) => record.kind === 'texture')).toHaveLength(1);
    expect(uploader.getStats().tracked).toBe(0);
  });

  test('options.generateMipmaps 缺省生效，payload.mipmaps:false 覆盖', async () => {
    const { fake, device } = webgpuEnv();
    const uploader = createGraphicsAssetUploader(device, { generateMipmaps: true });
    const result = await uploader.upload(
      'tex/mip-default',
      textureDecoded({ kind: 'texture', width: 2, height: 2, data: new Uint8Array(16) }),
      uploadContext('tex/mip-default'),
    );
    expect(result.estimatedBytes).toBe(20);
    expect((fake.lastCreated('texture')?.descriptor as { mipLevelCount: number }).mipLevelCount).toBe(2);
    uploader.release('tex/mip-default', result.resource);

    const noMip = await uploader.upload(
      'tex/no-mip',
      textureDecoded({
        kind: 'texture',
        width: 2,
        height: 2,
        data: new Uint8Array(16),
        mipmaps: false,
      }),
      uploadContext('tex/no-mip'),
    );
    expect(noMip.estimatedBytes).toBe(16);
    expect((fake.lastCreated('texture')?.descriptor as { mipLevelCount: number }).mipLevelCount).toBe(1);
    uploader.release('tex/no-mip', noMip.resource);
    expect(fake.destroyed.filter((record) => record.kind === 'texture')).toHaveLength(2);
  });
});

describe('纹理上传 — 校验、失败清理与取消（证据等级 1）', () => {
  test('非法/不支持 payload：抛明确 EngineError 且不创建任何 GPU 资源', async () => {
    const { gl, device } = webgl2Env();
    const uploader = createGraphicsAssetUploader(device);
    const ctx = uploadContext('tex/bad');

    const invalidPayloads: { name: string; value: unknown }[] = [
      { name: 'decoded 缺失 value', value: MISSING },
      { name: 'value 非对象', value: 42 },
      { name: '缺少 kind', value: { width: 1, height: 1, data: new Uint8Array(4) } },
      { name: 'width=0', value: { kind: 'texture', width: 0, height: 1, data: new Uint8Array(4) } },
      { name: 'width 负数', value: { kind: 'texture', width: -2, height: 1, data: new Uint8Array(4) } },
      { name: 'width 小数', value: { kind: 'texture', width: 1.5, height: 1, data: new Uint8Array(4) } },
      { name: 'height 超限', value: { kind: 'texture', width: 1, height: 999999, data: new Uint8Array(4) } },
      { name: '不支持的 format', value: { kind: 'texture', width: 1, height: 1, format: 'RGB8', data: new Uint8Array(4) } },
      { name: '缺少数据', value: { kind: 'texture', width: 1, height: 1 } },
      { name: 'data 类型非法', value: { kind: 'texture', width: 1, height: 1, data: [1, 2, 3, 4] } },
      { name: 'data 与 pixels 同时提供', value: { kind: 'texture', width: 1, height: 1, data: new Uint8Array(4), pixels: new Uint8Array(4) } },
      { name: '数据字节不足', value: { kind: 'texture', width: 2, height: 2, data: new Uint8Array(15) } },
      { name: '数据字节过多（紧凑）', value: { kind: 'texture', width: 2, height: 2, data: new Uint8Array(17) } },
      { name: 'bytesPerRow 小于宽', value: { kind: 'texture', width: 2, height: 2, data: new Uint8Array(16), bytesPerRow: 4 } },
      { name: 'bytesPerRow 非整像素', value: { kind: 'texture', width: 2, height: 2, data: new Uint8Array(20), bytesPerRow: 10 } },
      { name: 'bytesPerRow 非整数', value: { kind: 'texture', width: 2, height: 2, data: new Uint8Array(16), bytesPerRow: 8.5 } },
      { name: 'usage 空数组', value: { kind: 'texture', width: 1, height: 1, data: new Uint8Array(4), usage: [] } },
      { name: 'usage 非法值', value: { kind: 'texture', width: 1, height: 1, data: new Uint8Array(4), usage: ['texture-binding'] } },
      { name: 'mipmaps 非布尔', value: { kind: 'texture', width: 1, height: 1, data: new Uint8Array(4), mipmaps: 'yes' } },
      { name: 'label 为空', value: { kind: 'texture', width: 1, height: 1, data: new Uint8Array(4), label: '  ' } },
    ];

    for (const item of invalidPayloads) {
      const decoded: DecodedPayload =
        item.value === MISSING
          ? ({ bytes: 4 } as unknown as DecodedPayload)
          : textureDecoded(item.value);
      const error = await expectEngineError(
        () => uploader.upload('tex/bad', decoded, ctx),
        'INVALID_ARGUMENT',
      );
      expect(error.message.length).toBeGreaterThan(0);
      expect(error.details?.assetId).toBe('tex/bad');
    }

    const unknownKind = await expectEngineError(
      () => uploader.upload('audio/x', textureDecoded({ kind: 'audio', byteLength: 4 }), uploadContext('audio/x', undefined, 'audio')),
      'CAPABILITY_UNAVAILABLE',
    );
    expect(unknownKind.details?.assetId).toBe('audio/x');
    expect(unknownKind.details?.kind).toBe('audio');

    expect(glCreatedCount(gl, 'texture')).toBe(0);
    expect(glCreatedCount(gl, 'buffer')).toBe(0);
    expect(uploader.getStats()).toEqual({ uploads: 0, releases: 0, tracked: 0, destroyFailures: 0 });
  });

  test('createTexture 失败：直接透传错误、无资源残留', async () => {
    const gl = new FailingCreateGL();
    const device = new WebGL2GraphicsDevice(gl);
    const uploader = createGraphicsAssetUploader(device);
    const error = await expectRejects(() =>
      uploader.upload(
        'tex/create-fail',
        textureDecoded({ kind: 'texture', width: 1, height: 1, data: new Uint8Array(4) }),
        uploadContext('tex/create-fail'),
      ),
    );
    expect((error as Error).message).toBe('gl-create-texture-fail');
    expect(gl.createdHandles).toHaveLength(0);
    expect(gl.deletedHandles).toHaveLength(0);
    expect(uploader.getStats().tracked).toBe(0);
  });

  test('writeTexture 失败：销毁已创建纹理并重抛原始错误；destroy 失败不覆盖原错误', async () => {
    const gl = new FailingWriteGL();
    const device = new WebGL2GraphicsDevice(gl);
    const uploader = createGraphicsAssetUploader(device);
    const error = await expectRejects(() =>
      uploader.upload(
        'tex/write-fail',
        textureDecoded({ kind: 'texture', width: 2, height: 2, data: PIXELS_2X2 }),
        uploadContext('tex/write-fail'),
      ),
    );
    expect(error).toBe(gl.writeError);
    expect(glCreatedCount(gl, 'texture')).toBe(1);
    expect(glDeletedCount(gl, 'texture')).toBe(1);
    expect(glLiveCount(gl, 'texture')).toBe(0);
    expect(uploader.getStats()).toEqual({ uploads: 0, releases: 0, tracked: 0, destroyFailures: 0 });

    // destroy 也失败：原始写入错误仍然被保留，destroy 失败只计数。
    gl.failDelete = true;
    const error2 = await expectRejects(() =>
      uploader.upload(
        'tex/write-fail-2',
        textureDecoded({ kind: 'texture', width: 2, height: 2, data: PIXELS_2X2 }),
        uploadContext('tex/write-fail-2'),
      ),
    );
    expect(error2).toBe(gl.writeError);
    expect(uploader.getStats()).toEqual({ uploads: 0, releases: 0, tracked: 0, destroyFailures: 1 });
  });

  test('WebGPU 创建失败 / 写入失败 / 销毁失败：清理计数与原始错误保留', async () => {
    const { fake, device } = webgpuEnv();
    const uploader = createGraphicsAssetUploader(device);

    const createError = new Error('gpu-create-fail');
    fake.failNext('texture', createError);
    const createdFail = await expectRejects(() =>
      uploader.upload(
        'tex/create-fail',
        textureDecoded({ kind: 'texture', width: 1, height: 1, data: new Uint8Array(4) }),
        uploadContext('tex/create-fail'),
      ),
    );
    expect(createdFail).toBeInstanceOf(EngineError);
    expect((createdFail as EngineError).code).toBe('INTERNAL');
    expect((createdFail as EngineError).cause).toBe(createError);
    expect(fake.createdOf('texture')).toHaveLength(0);

    fake.failNext('write-texture', new Error('gpu-write-fail'));
    const writeFail = await expectRejects(() =>
      uploader.upload(
        'tex/write-fail',
        textureDecoded({ kind: 'texture', width: 2, height: 2, data: PIXELS_2X2 }),
        uploadContext('tex/write-fail'),
      ),
    );
    expect(writeFail).toBeInstanceOf(EngineError);
    expect((writeFail as EngineError).details?.operation).toBe('queue.writeTexture');
    expect(fake.createdOf('texture')).toHaveLength(1);
    expect(fake.destroyed.filter((record) => record.kind === 'texture')).toHaveLength(1);

    const writeError = new Error('gpu-write-fail-2');
    fake.failNext('write-texture', writeError);
    fake.failNext('texture-destroy', new Error('gpu-destroy-fail'));
    const bothFail = await expectRejects(() =>
      uploader.upload(
        'tex/both-fail',
        textureDecoded({ kind: 'texture', width: 2, height: 2, data: PIXELS_2X2 }),
        uploadContext('tex/both-fail'),
      ),
    );
    expect(bothFail).toBeInstanceOf(EngineError);
    expect((bothFail as EngineError).cause).toBe(writeError);
    expect(fake.destroyed.filter((record) => record.kind === 'texture')).toHaveLength(1);
    expect(uploader.getStats()).toEqual({
      uploads: 0,
      releases: 0,
      tracked: 0,
      destroyFailures: 1,
    });
  });

  test('显式 release 时 destroy 失败：不抛出、计数增加、跟踪表清空', async () => {
    const { fake, device } = webgpuEnv();
    const uploader = createGraphicsAssetUploader(device);
    const result = await uploader.upload(
      'tex/release-fail',
      textureDecoded({ kind: 'texture', width: 1, height: 1, data: new Uint8Array(4) }),
      uploadContext('tex/release-fail'),
    );
    fake.failNext('texture-destroy', new Error('destroy-boom'));
    expect(() => uploader.release('tex/release-fail', result.resource)).not.toThrow();
    expect(uploader.getStats()).toEqual({
      uploads: 1,
      releases: 1,
      tracked: 0,
      destroyFailures: 1,
    });
    expect(fake.destroyed).toHaveLength(0);
  });

  test('取消：预取消不创建资源；写入后取消销毁半成品并抛 cancelled 错误', async () => {
    const { gl, device } = webgl2Env();
    const uploader = createGraphicsAssetUploader(device);

    const pre = createCancellationController();
    pre.abort('pre-cancel');
    const preError = await expectRejects(() =>
      uploader.upload(
        'tex/pre-cancel',
        textureDecoded({ kind: 'texture', width: 1, height: 1, data: new Uint8Array(4) }),
        uploadContext('tex/pre-cancel', pre.signal),
      ),
    );
    expect(isAssetCancelledError(preError)).toBe(true);
    expect((preError as EngineError).details?.reason).toBe('cancelled');
    expect(glCreatedCount(gl, 'texture')).toBe(0);

    const late = createCancellationController();
    const base = new WebGL2GraphicsDevice(gl);
    const abortingDevice: GraphicsDevice = new Proxy(base, {
      get(target, prop) {
        if (prop === 'writeTexture') {
          return (
            handle: TextureHandle,
            data: ArrayBuffer | ArrayBufferView,
            options?: TextureWriteOptions,
          ): void => {
            target.writeTexture(handle, data, options);
            late.abort('late-cancel');
          };
        }
        const value: unknown = Reflect.get(target, prop, target);
        return typeof value === 'function'
          ? (value as (...args: unknown[]) => unknown).bind(target)
          : value;
      },
    });
    const lateUploader = createGraphicsAssetUploader(abortingDevice);
    const lateError = await expectRejects(() =>
      lateUploader.upload(
        'tex/late-cancel',
        textureDecoded({ kind: 'texture', width: 2, height: 2, data: PIXELS_2X2 }),
        uploadContext('tex/late-cancel', late.signal),
      ),
    );
    expect(isAssetCancelledError(lateError)).toBe(true);
    expect((lateError as EngineError).details?.reason).toBe('cancelled');
    expect(glCreatedCount(gl, 'texture')).toBe(1);
    expect(glDeletedCount(gl, 'texture')).toBe(1);
    expect(glLiveCount(gl, 'texture')).toBe(0);
    expect(lateUploader.getStats()).toEqual({
      uploads: 0,
      releases: 0,
      tracked: 0,
      destroyFailures: 0,
    });
  });

  test('dispose() 兜底销毁仍跟踪的纹理（幂等）；重复释放不会再销毁', async () => {
    const { gl, device } = webgl2Env();
    const uploader = createGraphicsAssetUploader(device);
    const r1 = await uploader.upload(
      'tex/dispose-1',
      textureDecoded({ kind: 'texture', width: 1, height: 1, data: new Uint8Array(4) }),
      uploadContext('tex/dispose-1'),
    );
    await uploader.upload(
      'tex/dispose-2',
      textureDecoded({ kind: 'texture', width: 1, height: 1, data: new Uint8Array(4) }),
      uploadContext('tex/dispose-2'),
    );
    expect(uploader.getStats().tracked).toBe(2);
    uploader.dispose();
    expect(glLiveCount(gl, 'texture')).toBe(0);
    expect(uploader.getStats()).toEqual({ uploads: 2, releases: 2, tracked: 0, destroyFailures: 0 });
    uploader.dispose();
    expect(glDeletedCount(gl, 'texture')).toBe(2);
    // 已由 dispose 销毁的 resource 再 release 为空操作。
    uploader.release('tex/dispose-1', r1.resource);
    expect(glDeletedCount(gl, 'texture')).toBe(2);
  });

  test('构造参数校验：非法 device / options 抛 INVALID_ARGUMENT', () => {
    expect(() =>
      createGraphicsAssetUploader(null as unknown as GraphicsDevice),
    ).toThrow(EngineError);
    try {
      createGraphicsAssetUploader({} as GraphicsDevice);
      throw new Error('expected throw');
    } catch (error) {
      expect(error).toBeInstanceOf(EngineError);
      expect((error as EngineError).code).toBe('INVALID_ARGUMENT');
      expect((error as EngineError).hint).toBeTruthy();
    }
    const { device } = webgl2Env();
    try {
      createGraphicsAssetUploader(device, {
        generateMipmaps: 'yes',
      } as unknown as GraphicsAssetUploaderOptions);
      throw new Error('expected throw');
    } catch (error) {
      expect(error).toBeInstanceOf(EngineError);
      expect((error as EngineError).code).toBe('INVALID_ARGUMENT');
    }
    try {
      createGraphicsAssetUploader(device, { gpuScope: '  ' });
      throw new Error('expected throw');
    } catch (error) {
      expect(error).toBeInstanceOf(EngineError);
      expect((error as EngineError).code).toBe('INVALID_ARGUMENT');
    }
  });

  test('Null 设备可用：接口调用成功、release 后 resourcesLive 归零', async () => {
    const device = new NullGraphicsDevice();
    const uploader = createGraphicsAssetUploader(device);
    const result = await uploader.upload(
      'tex/null',
      textureDecoded({ kind: 'texture', width: 2, height: 1, data: new Uint8Array(8) }),
      uploadContext('tex/null'),
    );
    expect(device.getStats().resourcesLive).toBe(1);
    uploader.release('tex/null', result.resource);
    expect(device.getStats().resourcesLive).toBe(0);
    expect(device.getStats().resourcesDestroyed).toBe(1);
  });
});
