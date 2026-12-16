/**
 * `@ventogame/assets-graphics` — 与真实 `AssetManager` 的端到端集成测试。
 *
 * 证据等级：**等级 1（fake 驱动）**：`AssetManager`（真实 `@ventogame/assets`）+
 * `GraphicsAssetUploader` + 真实 `WebGL2GraphicsDevice`（fake GL）/ 真实 `WebGPUDevice`
 * （fake WebGPU）。验证状态机、自动 GPU 资源表登记、释放计数与泄漏检测、并发去重、失败/
 * 重试/取消清理与 20 轮反复 load/release 稳定基线；不涉及真实驱动 / 真机 / 定时器 / 网络。
 */

import { describe, expect, test } from 'bun:test';

import { EngineError } from '../packages/core/src/index';
import {
  AssetManager,
  createCancellationController,
  isAssetCancelledError,
} from '../packages/assets/src/index';
import type {
  AssetDecoder,
  AssetId,
  AssetLoader,
  AssetManifest,
  AssetUploader,
  DecodedPayload,
  MemoryBudgetInput,
  RetryOptions,
} from '../packages/assets/src/index';
import {
  WebGL2GraphicsDevice,
  WebGPUDevice,
} from '../packages/graphics/src/index';
import type { GraphicsDevice } from '../packages/graphics/src/index';
import {
  createGraphicsAssetUploader,
  GraphicsAssetUploader,
} from '../packages/assets-graphics/src/index';
import type { GraphicsAssetUploaderOptions } from '../packages/assets-graphics/src/index';
import { FakeWebGL2Context } from './fixtures/webgl2-fake-context';
import {
  FakeWebGPUDevice,
  FakeWebGPUScreenProvider,
} from './fixtures/webgpu-fake-device';

const PIXELS_2X2 = Uint8Array.from([
  255, 0, 0, 255, 0, 255, 0, 255,
  0, 0, 255, 255, 255, 255, 255, 255,
]);
const BUFFER_DATA = Uint8Array.from([
  10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120, 130, 140, 150, 160,
]);

const MANIFEST: AssetManifest = {
  version: 1,
  assets: {
    'tex/hero': { type: 'texture' },
    'buf/mesh': { type: 'geometry' },
    'audio/theme': { type: 'audio' },
  },
};

type BackendName = 'webgl2' | 'webgpu';
type ResourceKind = 'texture' | 'buffer';
type AfterWriteHook = (kind: ResourceKind) => void;

interface DeviceHarness {
  readonly device: GraphicsDevice;
  created(kind: ResourceKind): number;
  destroyed(kind: ResourceKind): number;
  live(kind: ResourceKind): number;
  failNextCreate(kind: ResourceKind, error?: Error): void;
  failNextWrite(kind: ResourceKind, error?: Error): void;
  failOnWrite(kind: ResourceKind, error?: Error): void;
  clearWriteFailures(): void;
  setAfterWriteHook(hook: AfterWriteHook | undefined): void;
}

class FaultInjectingGL extends FakeWebGL2Context {
  nextCreateTextureError: Error | undefined;
  nextCreateBufferError: Error | undefined;
  nextTexSubImageError: Error | undefined;
  nextBufferSubDataError: Error | undefined;
  persistentTexSubImageError: Error | undefined;
  persistentBufferSubDataError: Error | undefined;
  afterTexSubImage: (() => void) | undefined;
  afterBufferSubData: (() => void) | undefined;

  override createTexture(): ReturnType<FakeWebGL2Context['createTexture']> {
    if (this.nextCreateTextureError !== undefined) {
      const error = this.nextCreateTextureError;
      this.nextCreateTextureError = undefined;
      throw error;
    }
    return super.createTexture();
  }

  override createBuffer(): ReturnType<FakeWebGL2Context['createBuffer']> {
    if (this.nextCreateBufferError !== undefined) {
      const error = this.nextCreateBufferError;
      this.nextCreateBufferError = undefined;
      throw error;
    }
    return super.createBuffer();
  }

  override texSubImage2D(
    ...args: Parameters<FakeWebGL2Context['texSubImage2D']>
  ): void {
    if (this.nextTexSubImageError !== undefined) {
      const error = this.nextTexSubImageError;
      this.nextTexSubImageError = undefined;
      throw error;
    }
    if (this.persistentTexSubImageError !== undefined) throw this.persistentTexSubImageError;
    super.texSubImage2D(...args);
    this.afterTexSubImage?.();
  }

  override bufferSubData(
    ...args: Parameters<FakeWebGL2Context['bufferSubData']>
  ): void {
    if (this.nextBufferSubDataError !== undefined) {
      const error = this.nextBufferSubDataError;
      this.nextBufferSubDataError = undefined;
      throw error;
    }
    if (this.persistentBufferSubDataError !== undefined) {
      throw this.persistentBufferSubDataError;
    }
    super.bufferSubData(...args);
    this.afterBufferSubData?.();
  }
}

function wrapDevice(
  base: GraphicsDevice,
  getHook: () => AfterWriteHook | undefined,
): GraphicsDevice {
  return new Proxy(base, {
    get(target, prop) {
      if (prop === 'writeTexture') {
        return (
          handle: unknown,
          data: ArrayBuffer | ArrayBufferView,
          options?: unknown,
        ): void => {
          const write = target.writeTexture as (
            h: unknown,
            d: ArrayBuffer | ArrayBufferView,
            o?: unknown,
          ) => void;
          write.call(target, handle, data, options);
          getHook()?.('texture');
        };
      }
      if (prop === 'writeBuffer') {
        return (
          handle: unknown,
          data: ArrayBuffer | ArrayBufferView,
          offsetBytes?: number,
        ): void => {
          const write = target.writeBuffer as (
            h: unknown,
            d: ArrayBuffer | ArrayBufferView,
            off?: number,
          ) => void;
          write.call(target, handle, data, offsetBytes);
          getHook()?.('buffer');
        };
      }
      const value: unknown = Reflect.get(target, prop, target);
      return typeof value === 'function'
        ? (value as (...args: unknown[]) => unknown).bind(target)
        : value;
    },
  });
}

function createHarness(backend: BackendName): DeviceHarness {
  let hook: AfterWriteHook | undefined;
  const setAfterWriteHook = (next: AfterWriteHook | undefined): void => {
    hook = next;
  };
  const getHook = (): AfterWriteHook | undefined => hook;

  if (backend === 'webgl2') {
    const gl = new FaultInjectingGL();
    const base = new WebGL2GraphicsDevice(gl);
    const device = wrapDevice(base, getHook);
    return {
      device,
      created(kind) {
        return gl.createdHandles.filter((record) => record.kind === kind).length;
      },
      destroyed(kind) {
        return gl.deletedHandles.filter((record) => record.kind === kind).length;
      },
      live(kind) {
        let live = 0;
        for (const record of gl.createdHandles) {
          if (record.kind !== kind) continue;
          if (!gl.isHandleDeleted(record.handle)) live += 1;
        }
        return live;
      },
      failNextCreate(kind, error = new Error(`gl-create-${kind}-fail`)) {
        if (kind === 'texture') gl.nextCreateTextureError = error;
        else gl.nextCreateBufferError = error;
      },
      failNextWrite(kind, error = new Error(`gl-write-${kind}-fail`)) {
        if (kind === 'texture') gl.nextTexSubImageError = error;
        else gl.nextBufferSubDataError = error;
      },
      failOnWrite(kind, error = new Error(`gl-write-${kind}-fail`)) {
        if (kind === 'texture') gl.persistentTexSubImageError = error;
        else gl.persistentBufferSubDataError = error;
      },
      clearWriteFailures() {
        gl.nextTexSubImageError = undefined;
        gl.nextBufferSubDataError = undefined;
        gl.persistentTexSubImageError = undefined;
        gl.persistentBufferSubDataError = undefined;
      },
      setAfterWriteHook(next) {
        setAfterWriteHook(next);
        gl.afterTexSubImage = next === undefined ? undefined : () => next('texture');
        gl.afterBufferSubData = next === undefined ? undefined : () => next('buffer');
      },
    };
  }

  const fake = new FakeWebGPUDevice();
  const screen = new FakeWebGPUScreenProvider({ device: fake });
  const base = new WebGPUDevice(fake, { screen });
  const device = wrapDevice(base, getHook);
  return {
    device,
    created(kind) {
      return fake.createdOf(kind).length;
    },
    destroyed(kind) {
      return fake.destroyed.filter((record) => record.kind === kind).length;
    },
    live(kind) {
      return (
        fake.createdOf(kind).length - fake.destroyed.filter((record) => record.kind === kind).length
      );
    },
    failNextCreate(kind, error = new Error(`gpu-create-${kind}-fail`)) {
      fake.failNext(kind, error);
    },
    failNextWrite(kind, error = new Error(`gpu-write-${kind}-fail`)) {
      fake.failNext(kind === 'texture' ? 'write-texture' : 'write-buffer', error);
    },
    failOnWrite(kind, error = new Error(`gpu-write-${kind}-fail`)) {
      fake.failOn(kind === 'texture' ? 'write-texture' : 'write-buffer', error);
    },
    clearWriteFailures() {
      fake.clearFailures();
    },
    setAfterWriteHook(next) {
      setAfterWriteHook(next);
    },
  };
}

interface Calls {
  readonly load: AssetId[];
  readonly decode: AssetId[];
  readonly upload: AssetId[];
  readonly release: AssetId[];
}

interface ManagerEnvOptions {
  readonly uploaderOptions?: GraphicsAssetUploaderOptions;
  readonly retry?: RetryOptions;
  readonly budget?: MemoryBudgetInput;
}

interface ManagerEnv {
  readonly backend: BackendName;
  readonly harness: DeviceHarness;
  readonly uploader: GraphicsAssetUploader;
  readonly manager: AssetManager;
  readonly calls: Calls;
}

async function expectRejects(action: () => Promise<unknown>): Promise<unknown> {
  try {
    await action();
  } catch (error) {
    return error;
  }
  throw new Error('expected promise to reject');
}

function createEnv(backend: BackendName, options: ManagerEnvOptions = {}): ManagerEnv {
  const harness = createHarness(backend);
  const uploader = createGraphicsAssetUploader(harness.device, options.uploaderOptions);
  const calls: Calls = { load: [], decode: [], upload: [], release: [] };

  const loader: AssetLoader = {
    async load(id) {
      calls.load.push(id);
      return { data: new Uint8Array(8), bytes: 8 };
    },
  };
  const decoder: AssetDecoder = {
    async decode(id): Promise<DecodedPayload> {
      calls.decode.push(id);
      if (id === 'tex/hero') {
        return {
          value: {
            kind: 'texture',
            width: 2,
            height: 2,
            format: 'RGBA8',
            data: PIXELS_2X2,
          },
          bytes: 16,
        };
      }
      if (id === 'buf/mesh') {
        return {
          value: {
            kind: 'buffer',
            data: BUFFER_DATA.slice(),
            usage: ['vertex'],
          },
          bytes: 16,
        };
      }
      if (id === 'audio/theme') {
        return { value: { kind: 'audio', byteLength: 12 }, bytes: 12 };
      }
      throw new Error(`unexpected asset id ${id}`);
    },
  };
  const spyUploader: AssetUploader = {
    upload(id, decoded, context) {
      calls.upload.push(id);
      return uploader.upload(id, decoded, context);
    },
    release(id, resource) {
      calls.release.push(id);
      uploader.release(id, resource);
    },
    dispose() {
      uploader.dispose();
    },
  };

  let tick = 0;
  const manager = new AssetManager({
    manifest: MANIFEST,
    loader,
    decoder,
    uploader: spyUploader,
    retry: options.retry ?? { maxAttempts: 1, sleep: async () => {} },
    ...(options.budget === undefined ? {} : { budget: options.budget }),
    clock: () => {
      tick += 1;
      return tick;
    },
  });
  return { backend, harness, uploader, manager, calls };
}

for (const backend of ['webgl2', 'webgpu'] as const) {
  describe(`AssetManager 端到端 — ${backend}（fake 驱动，证据等级 1）`, () => {
    test('加载纹理/缓冲 → InUse + 自动登记 GPU 表与估算字节；releaseScope → Idle；evict/pressure 释放并销毁、泄漏归零', async () => {
      const env = createEnv(backend);
      const { manager, uploader, harness, calls } = env;

      const texHandle = await manager.load('tex/hero', { scope: 'scene-a' });
      const bufHandle = await manager.load('buf/mesh', { scope: 'scene-a' });

      expect(texHandle.state).toBe('InUse');
      expect(bufHandle.state).toBe('InUse');
      expect(manager.getState('tex/hero')).toBe('InUse');
      expect(manager.getState('buf/mesh')).toBe('InUse');
      expect(calls.load).toEqual(['tex/hero', 'buf/mesh']);
      expect(calls.decode).toEqual(['tex/hero', 'buf/mesh']);
      expect(calls.upload).toEqual(['tex/hero', 'buf/mesh']);
      expect(calls.release).toEqual([]);

      expect(harness.created('texture')).toBe(1);
      expect(harness.created('buffer')).toBe(1);
      expect(harness.live('texture')).toBe(1);
      expect(harness.live('buffer')).toBe(1);
      expect(uploader.getTrackedResources()).toHaveLength(2);
      expect(uploader.getStats()).toEqual({
        uploads: 2,
        releases: 0,
        tracked: 2,
        destroyFailures: 0,
      });

      // 自动登记 GPU 资源表：类型、label、category、估算字节（estimated/high，不伪造 measured）。
      const liveEntries = manager.getGpuResources().listLive();
      expect(liveEntries).toHaveLength(2);
      const texEntry = liveEntries.find((entry) => entry.label === 'tex/hero');
      const bufEntry = liveEntries.find((entry) => entry.label === 'buf/mesh');
      expect(texEntry?.type).toBe('texture');
      expect(texEntry?.category).toBe('textures');
      expect(texEntry?.bytes).toEqual({ value: 16, source: 'estimated', confidence: 'high' });
      expect(bufEntry?.type).toBe('buffer');
      expect(bufEntry?.category).toBe('geometry');
      expect(bufEntry?.bytes).toEqual({ value: 16, source: 'estimated', confidence: 'high' });
      expect(manager.getGpuLeaks()).toHaveLength(2);
      expect(manager.getGpuStats().liveCount).toBe(2);
      expect(manager.getGpuStats().byType.texture?.count).toBe(1);
      expect(manager.getGpuStats().byType.buffer?.count).toBe(1);

      const info = manager.getAssetInfo('tex/hero');
      expect(info.gpuResourceId).toBeDefined();
      expect(info.memory.gpu).toEqual({ value: 16, source: 'estimated', confidence: 'high' });
      expect(manager.getUnreleasedHandles()).toHaveLength(2);
      expect(manager.getScopeList()).toEqual(['scene-a']);
      expect(manager.getRefCount('tex/hero')).toBe(1);

      // releaseScope 只释放引用（InUse → Idle），GPU 资源仍登记/存活。
      expect(manager.releaseScope('scene-a')).toBe(2);
      expect(manager.getState('tex/hero')).toBe('Idle');
      expect(manager.getState('buf/mesh')).toBe('Idle');
      expect(manager.releaseScope('scene-a')).toBe(0);
      expect(manager.getUnreleasedHandles()).toEqual([]);
      expect(harness.live('texture')).toBe(1);
      expect(harness.live('buffer')).toBe(1);
      expect(uploader.getStats().tracked).toBe(2);
      expect(calls.release).toEqual([]);

      // evict 仅允许 Idle；释放纹理，缓冲仍存活。
      manager.evict('tex/hero');
      expect(manager.getState('tex/hero')).toBe('Released');
      expect(manager.getState('buf/mesh')).toBe('Idle');
      expect(calls.release).toEqual(['tex/hero']);
      expect(harness.live('texture')).toBe(0);
      expect(harness.destroyed('texture')).toBe(1);
      expect(harness.live('buffer')).toBe(1);
      expect(uploader.getStats().tracked).toBe(1);
      expect(manager.getGpuLeaks()).toHaveLength(1);
      const releasedTexEntry = manager
        .getGpuResources()
        .list()
        .find((entry) => entry.label === 'tex/hero');
      expect(releasedTexEntry?.released).toBe(true);

      // critical 压力淘汰剩余 Idle 缓冲 → uploader.release → device.destroy。
      manager.setPressure('critical');
      expect(manager.getState('buf/mesh')).toBe('Released');
      expect(calls.release).toEqual(['tex/hero', 'buf/mesh']);
      expect(harness.live('buffer')).toBe(0);
      expect(harness.destroyed('buffer')).toBe(1);
      expect(manager.getGpuLeaks()).toEqual([]);
      expect(manager.getGpuStats().liveCount).toBe(0);
      expect(manager.getMemoryStats().residentAssets).toBe(0);
      expect(uploader.getStats()).toEqual({
        uploads: 2,
        releases: 2,
        tracked: 0,
        destroyFailures: 0,
      });

      manager.dispose();
      expect(harness.created('texture')).toBe(1);
      expect(harness.destroyed('texture')).toBe(1);
      expect(harness.created('buffer')).toBe(1);
      expect(harness.destroyed('buffer')).toBe(1);
      expect(uploader.getStats().destroyFailures).toBe(0);
    });

    test('并发 load 同一资产去重为一次 upload/一次 GPU 创建；每个等待者独立引用，全部释放后 Idle', async () => {
      const env = createEnv(backend);
      const { manager, uploader, harness, calls } = env;
      const handles = await Promise.all([
        manager.load('tex/hero'),
        manager.load('tex/hero'),
        manager.load('tex/hero'),
      ]);
      expect(handles).toHaveLength(3);
      expect(new Set(handles.map((handle) => handle.handleId)).size).toBe(3);
      for (const handle of handles) expect(handle.state).toBe('InUse');
      expect(calls.load).toEqual(['tex/hero']);
      expect(calls.decode).toEqual(['tex/hero']);
      expect(calls.upload).toEqual(['tex/hero']);
      expect(harness.created('texture')).toBe(1);
      expect(harness.live('texture')).toBe(1);
      expect(manager.getRefCount('tex/hero')).toBe(3);
      expect(uploader.getStats()).toEqual({
        uploads: 1,
        releases: 0,
        tracked: 1,
        destroyFailures: 0,
      });

      handles[0]?.release();
      handles[1]?.release();
      expect(manager.getState('tex/hero')).toBe('InUse');
      expect(manager.getRefCount('tex/hero')).toBe(1);
      expect(harness.live('texture')).toBe(1);
      handles[2]?.release();
      expect(manager.getState('tex/hero')).toBe('Idle');
      expect(manager.getGpuLeaks()).toHaveLength(1);
      expect(calls.release).toEqual([]);

      manager.evict('tex/hero');
      expect(manager.getState('tex/hero')).toBe('Released');
      expect(calls.release).toEqual(['tex/hero']);
      expect(harness.live('texture')).toBe(0);
      expect(harness.destroyed('texture')).toBe(1);
      expect(uploader.getTrackedResources()).toHaveLength(0);
      expect(manager.getGpuLeaks()).toEqual([]);
    });

    test('预加载完成进入 Idle；critical 压力清空 Idle 并销毁 GPU 资源；压力下新释放资源立刻淘汰', async () => {
      const env = createEnv(backend);
      const { manager, uploader, harness, calls } = env;

      await manager.preload(['tex/hero']);
      expect(manager.getState('tex/hero')).toBe('Idle');
      expect(calls.upload).toEqual(['tex/hero']);
      expect(harness.created('texture')).toBe(1);
      expect(harness.live('texture')).toBe(1);
      expect(manager.getGpuLeaks()).toHaveLength(1);

      manager.setPressure('critical');
      expect(manager.getState('tex/hero')).toBe('Released');
      expect(calls.release).toEqual(['tex/hero']);
      expect(harness.live('texture')).toBe(0);
      expect(harness.destroyed('texture')).toBe(1);
      expect(manager.getGpuLeaks()).toEqual([]);
      expect(uploader.getStats()).toEqual({
        uploads: 1,
        releases: 1,
        tracked: 0,
        destroyFailures: 0,
      });

      const handle = await manager.load('tex/hero');
      expect(handle.state).toBe('InUse');
      expect(harness.live('texture')).toBe(1);
      handle.release();
      // critical 下释放归零的 Idle 立即被淘汰 → Released + 销毁。
      expect(manager.getState('tex/hero')).toBe('Released');
      expect(harness.live('texture')).toBe(0);
      expect(harness.destroyed('texture')).toBe(2);
      expect(calls.release).toEqual(['tex/hero', 'tex/hero']);
      expect(manager.getGpuLeaks()).toEqual([]);
    });

    test('20 轮 load → release → evict（纹理 + 缓冲）：创建/销毁计数一致、无泄漏、无持续增长', async () => {
      const env = createEnv(backend);
      const { manager, uploader, harness } = env;
      for (let round = 0; round < 20; round += 1) {
        const texHandle = await manager.load('tex/hero');
        const bufHandle = await manager.load('buf/mesh');
        expect(texHandle.state).toBe('InUse');
        expect(bufHandle.state).toBe('InUse');
        expect(harness.live('texture')).toBe(1);
        expect(harness.live('buffer')).toBe(1);
        texHandle.release();
        bufHandle.release();
        expect(manager.getState('tex/hero')).toBe('Idle');
        expect(manager.getState('buf/mesh')).toBe('Idle');
        manager.evict('tex/hero');
        manager.evict('buf/mesh');
        expect(manager.getState('tex/hero')).toBe('Released');
        expect(manager.getState('buf/mesh')).toBe('Released');
        expect(harness.live('texture')).toBe(0);
        expect(harness.live('buffer')).toBe(0);
      }

      expect(harness.created('texture')).toBe(20);
      expect(harness.destroyed('texture')).toBe(20);
      expect(harness.created('buffer')).toBe(20);
      expect(harness.destroyed('buffer')).toBe(20);
      expect(uploader.getStats()).toEqual({
        uploads: 40,
        releases: 40,
        tracked: 0,
        destroyFailures: 0,
      });
      expect(manager.getGpuLeaks()).toEqual([]);
      expect(manager.getGpuStats().liveCount).toBe(0);
      expect(manager.getGpuStats().releasedCount).toBe(40);
      expect(manager.getUnreleasedHandles()).toEqual([]);
      expect(manager.getMemoryStats().residentAssets).toBe(0);
      expect(manager.getLoadStats().loadsSucceeded).toBe(40);
      expect(manager.getLoadStats().loadsFailed).toBe(0);
    });

    test('上传写入失败：销毁半成品、failedStage=upload、无泄漏；移除故障后可重新加载成功', async () => {
      const env = createEnv(backend);
      const { manager, uploader, harness, calls } = env;

      harness.failNextWrite('texture', new Error('write-boom'));
      const error = await expectRejects(() => manager.load('tex/hero'));
      expect(error).toBeInstanceOf(EngineError);
      const engineError = error as EngineError;
      expect(engineError.code).toBe('INTERNAL');
      expect(engineError.details?.assetId).toBe('tex/hero');
      expect(engineError.details?.stage).toBe('upload');
      expect(engineError.details?.attempts).toBe(1);

      expect(manager.getState('tex/hero')).toBe('Released');
      expect(manager.getAssetInfo('tex/hero').failedStage).toBe('upload');
      expect(manager.getAssetInfo('tex/hero').gpuResourceId).toBeUndefined();
      expect(calls.upload).toEqual(['tex/hero']);
      expect(calls.release).toEqual([]);
      expect(harness.created('texture')).toBe(1);
      expect(harness.destroyed('texture')).toBe(1);
      expect(harness.live('texture')).toBe(0);
      expect(uploader.getStats()).toEqual({
        uploads: 0,
        releases: 0,
        tracked: 0,
        destroyFailures: 0,
      });
      expect(manager.getGpuLeaks()).toEqual([]);
      expect(manager.getGpuStats().liveCount).toBe(0);
      expect(manager.getUnreleasedHandles()).toEqual([]);

      // 移除故障后再次 load 成功。
      const handle = await manager.load('tex/hero');
      expect(handle.state).toBe('InUse');
      expect(harness.created('texture')).toBe(2);
      expect(harness.destroyed('texture')).toBe(1);
      expect(harness.live('texture')).toBe(1);
      expect(manager.getGpuLeaks()).toHaveLength(1);
      handle.release();
      manager.evict('tex/hero');
      expect(harness.live('texture')).toBe(0);
      expect(harness.destroyed('texture')).toBe(2);
      expect(manager.getGpuLeaks()).toEqual([]);

      // 创建失败：无任何资源被创建/销毁。
      harness.failNextCreate('buffer', new Error('create-buffer-boom'));
      const createError = await expectRejects(() => manager.load('buf/mesh'));
      expect(createError).toBeInstanceOf(EngineError);
      expect((createError as EngineError).details?.stage).toBe('upload');
      expect(manager.getState('buf/mesh')).toBe('Released');
      expect(harness.created('buffer')).toBe(0);
      expect(harness.destroyed('buffer')).toBe(0);
      expect(manager.getGpuLeaks()).toEqual([]);
    });

    test('上传阶段重试：第一次写入失败清理半成品，第二次成功只登记 1 条 GPU 资源', async () => {
      const env = createEnv(backend, {
        retry: { maxAttempts: 2, sleep: async () => {} },
      });
      const { manager, uploader, harness, calls } = env;
      harness.failNextWrite('texture', new Error('transient-write-failure'));

      const handle = await manager.load('tex/hero');
      expect(handle.state).toBe('InUse');
      expect(calls.upload).toEqual(['tex/hero', 'tex/hero']);
      expect(harness.created('texture')).toBe(2);
      expect(harness.destroyed('texture')).toBe(1);
      expect(harness.live('texture')).toBe(1);
      expect(uploader.getStats()).toEqual({
        uploads: 1,
        releases: 0,
        tracked: 1,
        destroyFailures: 0,
      });
      expect(manager.getGpuResources().list()).toHaveLength(1);
      expect(manager.getGpuLeaks()).toHaveLength(1);
      expect(manager.getLoadStats().retries).toBe(1);
      expect(manager.getLoadStats().loadsSucceeded).toBe(1);

      handle.release();
      manager.evict('tex/hero');
      expect(harness.destroyed('texture')).toBe(2);
      expect(harness.live('texture')).toBe(0);
      expect(uploader.getStats().tracked).toBe(0);
      expect(uploader.getStats().releases).toBe(1);
      expect(manager.getGpuLeaks()).toEqual([]);
      expect(calls.release).toEqual(['tex/hero']);
    });

    test('上传写入期间取消：销毁半成品、isAssetCancelledError、状态 Released、无泄漏', async () => {
      const env = createEnv(backend);
      const { manager, uploader, harness, calls } = env;
      const controller = createCancellationController();
      harness.setAfterWriteHook(() => {
        controller.abort('user-cancel');
      });

      const error = await expectRejects(() =>
        manager.load('tex/hero', { signal: controller.signal }),
      );
      expect(isAssetCancelledError(error)).toBe(true);
      expect((error as EngineError).details?.reason).toBe('cancelled');
      expect(manager.getState('tex/hero')).toBe('Released');
      expect(harness.created('texture')).toBe(1);
      expect(harness.destroyed('texture')).toBe(1);
      expect(harness.live('texture')).toBe(0);
      expect(uploader.getStats()).toEqual({
        uploads: 0,
        releases: 0,
        tracked: 0,
        destroyFailures: 0,
      });
      expect(calls.release).toEqual([]);
      expect(manager.getGpuLeaks()).toEqual([]);
      expect(manager.getUnreleasedHandles()).toEqual([]);
      expect(manager.getLoadStats().loadsCancelled).toBe(1);
    });

    test('不支持的 payload kind（audio）：CAPABILITY_UNAVAILABLE、不创建 GPU 资源、无泄漏', async () => {
      const env = createEnv(backend);
      const { manager, uploader, harness, calls } = env;
      const error = await expectRejects(() => manager.load('audio/theme'));
      expect(error).toBeInstanceOf(EngineError);
      const engineError = error as EngineError;
      expect(engineError.code).toBe('CAPABILITY_UNAVAILABLE');
      expect(engineError.details?.assetId).toBe('audio/theme');
      expect(engineError.details?.stage).toBe('upload');
      expect(manager.getState('audio/theme')).toBe('Released');
      expect(manager.getAssetInfo('audio/theme').failedStage).toBe('upload');
      expect(calls.upload).toEqual(['audio/theme']);
      expect(harness.created('texture')).toBe(0);
      expect(harness.created('buffer')).toBe(0);
      expect(uploader.getStats()).toEqual({
        uploads: 0,
        releases: 0,
        tracked: 0,
        destroyFailures: 0,
      });
      expect(manager.getGpuLeaks()).toEqual([]);
      expect(manager.getUnreleasedHandles()).toEqual([]);
      expect(manager.getLoadStats().loadsFailed).toBe(1);

      // 同一 manager 继续加载合法纹理不受影响。
      const handle = await manager.load('tex/hero');
      expect(handle.state).toBe('InUse');
      expect(harness.created('texture')).toBe(1);
      handle.release();
      manager.evict('tex/hero');
      expect(manager.getGpuLeaks()).toEqual([]);
      expect(harness.live('texture')).toBe(0);
    });

    test('gpuScope 选项登记到 GPU 表 byScope；manager.dispose 释放 InUse 资源且无残留', async () => {
      const env = createEnv(backend, { uploaderOptions: { gpuScope: 'group-1' } });
      const { manager, uploader, harness, calls } = env;
      const texHandle = await manager.load('tex/hero');
      const bufHandle = await manager.load('buf/mesh');
      expect(texHandle.state).toBe('InUse');
      expect(bufHandle.state).toBe('InUse');
      expect(manager.getGpuStats().byScope['group-1']?.count).toBe(2);
      const entries = manager.getGpuResources().listLive();
      expect(entries.every((entry) => entry.scope === 'group-1')).toBe(true);

      manager.dispose();
      expect(harness.live('texture')).toBe(0);
      expect(harness.live('buffer')).toBe(0);
      expect(harness.destroyed('texture')).toBe(1);
      expect(harness.destroyed('buffer')).toBe(1);
      expect(calls.release.sort()).toEqual(['buf/mesh', 'tex/hero']);
      expect(uploader.getStats()).toEqual({
        uploads: 2,
        releases: 2,
        tracked: 0,
        destroyFailures: 0,
      });
      expect(uploader.getTrackedResources()).toHaveLength(0);
      expect(manager.getGpuLeaks()).toEqual([]);
      expect(manager.getUnreleasedHandles()).toEqual([]);

      const afterDispose = await expectRejects(() => manager.load('tex/hero'));
      expect(afterDispose).toBeInstanceOf(EngineError);
      expect((afterDispose as EngineError).code).toBe('INVALID_STATE');
      // 直接调用 uploader.dispose 幂等、不抛错。
      expect(() => uploader.dispose()).not.toThrow();
      expect(harness.destroyed('texture')).toBe(1);
    });
  });
}
