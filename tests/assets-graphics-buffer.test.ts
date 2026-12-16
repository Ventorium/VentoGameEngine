/**
 * `@ventogame/assets-graphics` — 缓冲上传适配器测试。
 *
 * 证据等级：**等级 1（fake 驱动）**：真实 `WebGL2GraphicsDevice` + `FakeWebGL2Context`、
 * 真实 `WebGPUDevice` + `FakeWebGPUDevice`、`NullGraphicsDevice`；无真实驱动 / 真机 / 定时器。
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
  WebGPUBufferUsage,
} from '../packages/graphics/src/index';
import type {
  BufferHandle,
  GraphicsDevice,
} from '../packages/graphics/src/index';
import {
  createGraphicsAssetUploader,
  isGraphicsUploadedResource,
} from '../packages/assets-graphics/src/index';
import { FakeWebGL2Context } from './fixtures/webgl2-fake-context';
import type { FakeGLCall } from './fixtures/webgl2-fake-context';
import {
  FakeWebGPUDevice,
  FakeWebGPUScreenProvider,
} from './fixtures/webgpu-fake-device';

const BUFFER_BYTES = Uint8Array.from([
  1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16,
]);

function definitionFor(id: string): NormalizedAssetDefinition {
  return { id, type: 'geometry', dependencies: [], category: 'geometry' };
}

function uploadContext(id: string, signal?: CancellationSignal): AssetUploadContext {
  return {
    assetId: id,
    definition: definitionFor(id),
    signal: signal ?? createCancellationController().signal,
    attempt: 1,
  };
}

function decoded(value: unknown, bytes?: number): DecodedPayload {
  return { value, ...(bytes === undefined ? {} : { bytes }) };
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

class FailingBufferGL extends FakeWebGL2Context {
  readonly mode: 'create' | 'write';
  failWrite = true;
  readonly writeError = new Error('gl-write-buffer-fail');

  constructor(mode: 'create' | 'write') {
    super();
    this.mode = mode;
  }

  override createBuffer(): ReturnType<FakeWebGL2Context['createBuffer']> {
    if (this.mode === 'create') throw new Error('gl-create-buffer-fail');
    return super.createBuffer();
  }

  override bufferSubData(
    ...args: Parameters<FakeWebGL2Context['bufferSubData']>
  ): void {
    if (this.mode === 'write' && this.failWrite) throw this.writeError;
    super.bufferSubData(...args);
  }
}

describe('缓冲上传 — WebGL2（fake GL，证据等级 1）', () => {
  test('上传 vertex+index 缓冲：按用途创建/写入/销毁，release 幂等', async () => {
    const { gl, device } = webgl2Env();
    const uploader = createGraphicsAssetUploader(device);
    const result = await uploader.upload(
      'buf/mesh',
      decoded({ kind: 'buffer', data: BUFFER_BYTES, usage: ['vertex', 'index'] }, 16),
      uploadContext('buf/mesh'),
    );

    expect(result.estimatedBytes).toBe(16);
    expect(result.confidence).toBe('high');
    expect(result.gpuResourceType).toBe('buffer');
    expect(result.label).toBe('buf/mesh');
    expect(result.measuredBytes).toBeUndefined();
    expect(isGraphicsUploadedResource(result.resource)).toBe(true);
    const resource = result.resource;
    if (!isGraphicsUploadedResource(resource) || resource.kind !== 'buffer') {
      throw new Error('expected buffer resource');
    }
    expect(resource.assetId).toBe('buf/mesh');
    expect(resource.size).toBe(16);
    expect(resource.bytes).toBe(16);
    expect(resource.usage).toEqual(['vertex', 'index']);
    expect(typeof resource.handle).toBe('number');

    // 一个引擎 Buffer 含 vertex + index 两个 GL 绑定目标 → 两个 GL buffer。
    expect(glCreatedCount(gl, 'buffer')).toBe(2);
    expect(glCalls(gl, 'bufferData')).toHaveLength(2);
    const writes = glCalls(gl, 'bufferSubData');
    expect(writes).toHaveLength(2);
    for (const write of writes) {
      expect(write.args[1]).toBe(0); // dstByteOffset
      const view = write.args[2] as Uint8Array;
      expect(Array.from(new Uint8Array(view.buffer, view.byteOffset, view.byteLength))).toEqual(
        Array.from(BUFFER_BYTES),
      );
    }
    expect(uploader.getStats()).toEqual({ uploads: 1, releases: 0, tracked: 1, destroyFailures: 0 });

    uploader.release('buf/mesh', result.resource);
    expect(glDeletedCount(gl, 'buffer')).toBe(2);
    expect(glLiveCount(gl, 'buffer')).toBe(0);
    expect(uploader.getStats()).toEqual({ uploads: 1, releases: 1, tracked: 0, destroyFailures: 0 });
    uploader.release('buf/mesh', result.resource);
    expect(glDeletedCount(gl, 'buffer')).toBe(2);
  });

  test('单个 usage 字符串与带 byteOffset 的视图正确透传', async () => {
    const { gl, device } = webgl2Env();
    const uploader = createGraphicsAssetUploader(device);
    const backing = new Uint8Array(24);
    backing.set(BUFFER_BYTES, 4);
    backing.fill(0xee, 0, 4);
    backing.fill(0xdd, 20, 24);
    const view = new Uint8Array(backing.buffer, 4, 16);
    const result = await uploader.upload(
      'buf/offset',
      decoded({ kind: 'buffer', data: view, usage: 'uniform' }, 16),
      uploadContext('buf/offset'),
    );
    expect(glCalls(gl, 'createBuffer')).toHaveLength(1);
    expect(glCalls(gl, 'bufferData')[0]?.args[1]).toBe(16);
    const write = glCalls(gl, 'bufferSubData')[0];
    const passed = write?.args[2] as Uint8Array;
    expect(passed.byteOffset).toBe(4);
    expect(passed.byteLength).toBe(16);
    expect(Array.from(new Uint8Array(passed.buffer, passed.byteOffset, passed.byteLength))).toEqual(
      Array.from(BUFFER_BYTES),
    );
    const resource = result.resource;
    if (!isGraphicsUploadedResource(resource) || resource.kind !== 'buffer') {
      throw new Error('expected buffer resource');
    }
    expect(resource.usage).toEqual(['uniform']);
    uploader.release('buf/offset', result.resource);
    expect(glLiveCount(gl, 'buffer')).toBe(0);
  });
});

describe('缓冲上传 — WebGPU（fake WebGPU，证据等级 1）', () => {
  test('创建 Buffer 用途包含请求位与 COPY_DST；queue.writeBuffer 数据一致；release 销毁', async () => {
    const { fake, device } = webgpuEnv();
    const uploader = createGraphicsAssetUploader(device);
    const result = await uploader.upload(
      'buf/mesh',
      decoded({ kind: 'buffer', data: BUFFER_BYTES, usage: ['vertex'] }, 16),
      uploadContext('buf/mesh'),
    );
    expect(result.estimatedBytes).toBe(16);
    expect(result.gpuResourceType).toBe('buffer');
    const create = fake.lastCreated('buffer');
    const descriptor = create?.descriptor as { label: string; size: number; usage: number };
    expect(descriptor.label).toBe('buf/mesh');
    expect(descriptor.size).toBe(16);
    expect((descriptor.usage & WebGPUBufferUsage.VERTEX) !== 0).toBe(true);
    expect((descriptor.usage & WebGPUBufferUsage.COPY_DST) !== 0).toBe(true);
    expect((descriptor.usage & WebGPUBufferUsage.INDEX) === 0).toBe(true);

    const writes = fake.queueCalls.filter((call) => call.kind === 'writeBuffer');
    expect(writes).toHaveLength(1);
    const write = writes[0];
    if (write === undefined || write.kind !== 'writeBuffer') throw new Error('missing writeBuffer');
    expect(write.bufferOffset).toBe(0);
    const data = write.data as Uint8Array;
    expect(Array.from(new Uint8Array(data.buffer, data.byteOffset, data.byteLength))).toEqual(
      Array.from(BUFFER_BYTES),
    );

    uploader.release('buf/mesh', result.resource);
    expect(fake.destroyed.filter((record) => record.kind === 'buffer')).toHaveLength(1);
    expect(fake.destroyed.filter((record) => record.kind === 'texture')).toHaveLength(0);
    expect(uploader.getStats()).toEqual({ uploads: 1, releases: 1, tracked: 0, destroyFailures: 0 });
    uploader.release('buf/mesh', result.resource);
    expect(fake.destroyed.filter((record) => record.kind === 'buffer')).toHaveLength(1);
  });

  test('WebGPU 带 byteOffset 的视图：写入字节与视图一致', async () => {
    const { fake, device } = webgpuEnv();
    const uploader = createGraphicsAssetUploader(device);
    const backing = new Uint8Array(24);
    backing.set(BUFFER_BYTES, 4);
    const view = new Uint8Array(backing.buffer, 4, 16);
    const result = await uploader.upload(
      'buf/offset',
      decoded({ kind: 'buffer', data: view, usage: ['index'] }, 16),
      uploadContext('buf/offset'),
    );
    const create = fake.lastCreated('buffer');
    const descriptor = create?.descriptor as { size: number; usage: number };
    expect(descriptor.size).toBe(16);
    expect((descriptor.usage & WebGPUBufferUsage.INDEX) !== 0).toBe(true);
    const write = fake.queueCalls.find((call) => call.kind === 'writeBuffer');
    if (write === undefined || write.kind !== 'writeBuffer') throw new Error('missing writeBuffer');
    const data = write.data as Uint8Array;
    expect(Array.from(new Uint8Array(data.buffer, data.byteOffset, data.byteLength))).toEqual(
      Array.from(BUFFER_BYTES),
    );
    uploader.release('buf/offset', result.resource);
    expect(fake.destroyed.filter((record) => record.kind === 'buffer')).toHaveLength(1);
  });
});

describe('缓冲上传 — 校验、失败清理、取消（证据等级 1）', () => {
  test('非法缓冲 payload：INVALID_ARGUMENT 且不创建 GPU 资源', async () => {
    const { gl, device } = webgl2Env();
    const uploader = createGraphicsAssetUploader(device);
    const ctx = uploadContext('buf/bad');
    const cases: { name: string; value: unknown }[] = [
      { name: '非对象 value', value: 'buffer' },
      { name: '缺 data', value: { kind: 'buffer', usage: ['vertex'] } },
      { name: 'data 非法类型', value: { kind: 'buffer', data: [1, 2, 3, 4], usage: ['vertex'] } },
      { name: '空 data', value: { kind: 'buffer', data: new Uint8Array(0), usage: ['vertex'] } },
      { name: '非 4 字节倍数', value: { kind: 'buffer', data: new Uint8Array(6), usage: ['vertex'] } },
      { name: '缺 usage', value: { kind: 'buffer', data: new Uint8Array(16) } },
      { name: '空 usage', value: { kind: 'buffer', data: new Uint8Array(16), usage: [] } },
      { name: '非法 usage', value: { kind: 'buffer', data: new Uint8Array(16), usage: ['mystery'] } },
      { name: 'usage 类型非法', value: { kind: 'buffer', data: new Uint8Array(16), usage: 3 } },
      { name: 'label 为空', value: { kind: 'buffer', data: new Uint8Array(16), usage: ['vertex'], label: '' } },
    ];
    for (const item of cases) {
      const error = await expectEngineError(
        () => uploader.upload('buf/bad', decoded(item.value), ctx),
        'INVALID_ARGUMENT',
      );
      expect(error.details?.assetId).toBe('buf/bad');
    }
    // 超出 maxBufferSize：使用 Null 设备的小上限，避免分配大缓冲。
    const smallNull = new NullGraphicsDevice({ limits: { maxBufferSize: 8 } });
    const smallUploader = createGraphicsAssetUploader(smallNull);
    const tooLarge = await expectEngineError(
      () => smallUploader.upload('buf/big', decoded({ kind: 'buffer', data: new Uint8Array(12), usage: ['vertex'] }), uploadContext('buf/big')),
      'INVALID_ARGUMENT',
    );
    expect(tooLarge.details?.maxBufferSize).toBe(8);
    expect(smallNull.getStats().resourcesCreated).toBe(0);

    expect(glCreatedCount(gl, 'buffer')).toBe(0);
    expect(glCreatedCount(gl, 'texture')).toBe(0);
    expect(uploader.getStats().tracked).toBe(0);
  });

  test('WebGL2 createBuffer / bufferSubData 失败：清理并重抛原始错误', async () => {
    const createGl = new FailingBufferGL('create');
    const createUploader = createGraphicsAssetUploader(new WebGL2GraphicsDevice(createGl));
    const createError = await expectRejects(() =>
      createUploader.upload(
        'buf/create-fail',
        decoded({ kind: 'buffer', data: BUFFER_BYTES, usage: ['vertex'] }),
        uploadContext('buf/create-fail'),
      ),
    );
    expect((createError as Error).message).toBe('gl-create-buffer-fail');
    expect(createGl.createdHandles).toHaveLength(0);
    expect(createUploader.getStats().tracked).toBe(0);

    const writeGl = new FailingBufferGL('write');
    const writeUploader = createGraphicsAssetUploader(new WebGL2GraphicsDevice(writeGl));
    const writeError = await expectRejects(() =>
      writeUploader.upload(
        'buf/write-fail',
        decoded({ kind: 'buffer', data: BUFFER_BYTES, usage: ['vertex'] }),
        uploadContext('buf/write-fail'),
      ),
    );
    expect(writeError).toBe(writeGl.writeError);
    expect(glCreatedCount(writeGl, 'buffer')).toBe(1);
    expect(glDeletedCount(writeGl, 'buffer')).toBe(1);
    expect(glLiveCount(writeGl, 'buffer')).toBe(0);
    expect(writeUploader.getStats()).toEqual({ uploads: 0, releases: 0, tracked: 0, destroyFailures: 0 });
  });

  test('WebGPU 创建/写入/销毁失败：清理半成品、保留原始错误', async () => {
    const { fake, device } = webgpuEnv();
    const uploader = createGraphicsAssetUploader(device);

    const createCause = new Error('gpu-buffer-create');
    fake.failNext('buffer', createCause);
    const createFail = await expectRejects(() =>
      uploader.upload(
        'buf/create-fail',
        decoded({ kind: 'buffer', data: BUFFER_BYTES, usage: ['vertex'] }),
        uploadContext('buf/create-fail'),
      ),
    );
    expect(createFail).toBeInstanceOf(EngineError);
    expect((createFail as EngineError).cause).toBe(createCause);
    expect(fake.createdOf('buffer')).toHaveLength(0);

    const writeCause = new Error('gpu-buffer-write');
    fake.failNext('write-buffer', writeCause);
    const writeFail = await expectRejects(() =>
      uploader.upload(
        'buf/write-fail',
        decoded({ kind: 'buffer', data: BUFFER_BYTES, usage: ['vertex'] }),
        uploadContext('buf/write-fail'),
      ),
    );
    expect(writeFail).toBeInstanceOf(EngineError);
    expect((writeFail as EngineError).cause).toBe(writeCause);
    expect(fake.createdOf('buffer')).toHaveLength(1);
    expect(fake.destroyed.filter((record) => record.kind === 'buffer')).toHaveLength(1);

    const writeCause2 = new Error('gpu-buffer-write-2');
    fake.failNext('write-buffer', writeCause2);
    fake.failNext('buffer-destroy', new Error('gpu-buffer-destroy'));
    const bothFail = await expectRejects(() =>
      uploader.upload(
        'buf/both-fail',
        decoded({ kind: 'buffer', data: BUFFER_BYTES, usage: ['vertex'] }),
        uploadContext('buf/both-fail'),
      ),
    );
    expect(bothFail).toBeInstanceOf(EngineError);
    expect((bothFail as EngineError).cause).toBe(writeCause2);
    expect(uploader.getStats()).toEqual({ uploads: 0, releases: 0, tracked: 0, destroyFailures: 1 });
  });

  test('取消：预取消不创建缓冲；写入后取消销毁半成品并抛 cancelled 错误', async () => {
    const { gl, device } = webgl2Env();
    const uploader = createGraphicsAssetUploader(device);
    const pre = createCancellationController();
    pre.abort('pre');
    const preError = await expectRejects(() =>
      uploader.upload(
        'buf/pre-cancel',
        decoded({ kind: 'buffer', data: BUFFER_BYTES, usage: ['vertex'] }),
        uploadContext('buf/pre-cancel', pre.signal),
      ),
    );
    expect(isAssetCancelledError(preError)).toBe(true);
    expect(glCreatedCount(gl, 'buffer')).toBe(0);

    const late = createCancellationController();
    const abortingDevice: GraphicsDevice = new Proxy(device, {
      get(target, prop) {
        if (prop === 'writeBuffer') {
          return (
            handle: BufferHandle,
            data: ArrayBuffer | ArrayBufferView,
            offsetBytes?: number,
          ): void => {
            target.writeBuffer(handle, data, offsetBytes);
            late.abort('late');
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
        'buf/late-cancel',
        decoded({ kind: 'buffer', data: BUFFER_BYTES, usage: ['vertex'] }),
        uploadContext('buf/late-cancel', late.signal),
      ),
    );
    expect(isAssetCancelledError(lateError)).toBe(true);
    expect(glCreatedCount(gl, 'buffer')).toBe(1);
    expect(glDeletedCount(gl, 'buffer')).toBe(1);
    expect(glLiveCount(gl, 'buffer')).toBe(0);
    expect(lateUploader.getStats()).toEqual({ uploads: 0, releases: 0, tracked: 0, destroyFailures: 0 });
  });

  test('Null 设备可用：缓冲创建与释放计数归零', async () => {
    const device = new NullGraphicsDevice();
    const uploader = createGraphicsAssetUploader(device);
    const result = await uploader.upload(
      'buf/null',
      decoded({ kind: 'buffer', data: BUFFER_BYTES, usage: ['vertex'] }),
      uploadContext('buf/null'),
    );
    expect(result.estimatedBytes).toBe(16);
    expect(device.getStats().resourcesLive).toBe(1);
    uploader.release('buf/null', result.resource);
    expect(device.getStats().resourcesLive).toBe(0);
    expect(device.getStats().resourcesDestroyed).toBe(1);
  });
});
