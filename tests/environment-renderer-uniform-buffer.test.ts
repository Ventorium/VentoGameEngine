/**
 * `EnvironmentUniformBuffer` 双后端（fake GL / fake WebGPU，等级 1）测试。
 *
 * 覆盖：
 * - 构造创建 96 字节、usage 含 uniform + copy-dst 的 Buffer，并立即上传当前 controller uniforms 一次；
 * - `sync()` 仅在 `controller.uniformVersion` 变化时写一次：版本未变返回 false（不写 GPU、不分配、不建资源）；
 * - 立即变更 / 多帧过渡 update 后每帧 version 变化上传一次（仅 controller.update 返回 true 后）；
 * - 同一 controller 状态下两种 fake 后端上传的 96 字节逐字节一致；
 * - dispose 幂等销毁自有 buffer、之后 sync 抛 `INVALID_STATE`、无资源泄漏；
 * - 初始上传失败时释放已创建 buffer；非法构造参数 `INVALID_ARGUMENT` 且不创建 GPU 资源。
 */

import { describe, expect, test } from 'bun:test';

import { EngineError } from '../packages/core/src/index';
import {
  EnvironmentController,
  ENVIRONMENT_UNIFORM_BYTES,
  environmentUniformBytes,
} from '../packages/environment/src/index';
import { EnvironmentUniformBuffer } from '../packages/environment-renderer/src/index';
import {
  UNIFORM_BUFFER,
  WebGL2GraphicsDevice,
  WebGPUDevice,
  WebGPUBufferUsage,
  type BufferDesc,
  type BufferHandle,
  type GraphicsDevice,
} from '../packages/graphics/src/index';
import { FakeWebGL2Context } from './fixtures/webgl2-fake-context';
import { FakeWebGPUDevice, FakeWebGPUScreenProvider } from './fixtures/webgpu-fake-device';

const SAMPLE_PRESET = {
  version: 1,
  id: 'rainy-morning',
  time: { hour: 7, minute: 15 },
  weather: { type: 'rain', intensity: 0.65, wind: { direction: [0.3, -0.8], speed: 4 } },
  lighting: { preset: 'overcast-soft' },
  atmosphere: { fog: 0.25 },
} as const;

class RecordingWebGL2Device extends WebGL2GraphicsDevice {
  readonly bufferDescs: BufferDesc[] = [];

  override createBuffer(desc: BufferDesc): BufferHandle {
    this.bufferDescs.push(desc);
    return super.createBuffer(desc);
  }
}

class RecordingWebGPUDevice extends WebGPUDevice {
  readonly bufferDescs: BufferDesc[] = [];

  override createBuffer(desc: BufferDesc): BufferHandle {
    this.bufferDescs.push(desc);
    return super.createBuffer(desc);
  }
}

interface WebGL2Harness {
  readonly gl: FakeWebGL2Context;
  readonly device: RecordingWebGL2Device;
}

interface WebGPUHarness {
  readonly fake: FakeWebGPUDevice;
  readonly screen: FakeWebGPUScreenProvider;
  readonly device: RecordingWebGPUDevice;
}

function makeWebGL2Harness(): WebGL2Harness {
  const gl = new FakeWebGL2Context({ uniformBlockDataSize: 96 });
  return { gl, device: new RecordingWebGL2Device(gl) };
}

function makeWebGPUHarness(): WebGPUHarness {
  const fake = new FakeWebGPUDevice();
  const screen = new FakeWebGPUScreenProvider({ device: fake });
  return { fake, screen, device: new RecordingWebGPUDevice(fake, { screen }) };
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

function bytesOf(data: ArrayBuffer | ArrayBufferView): Uint8Array {
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return new Uint8Array(data);
}

function glSubDataCalls(gl: FakeWebGL2Context): readonly unknown[][] {
  return gl.calls
    .filter((call) => call.method === 'bufferSubData')
    .map((call) => [...call.args]);
}

interface WriteBufferRecord {
  readonly buffer: unknown;
  readonly bufferOffset: number;
  readonly data: ArrayBuffer | ArrayBufferView;
}

function webgpuWriteBufferCalls(fake: FakeWebGPUDevice): WriteBufferRecord[] {
  return fake.queueCalls
    .filter((call): call is Extract<(typeof fake.queueCalls)[number], { kind: 'writeBuffer' }> =>
      call.kind === 'writeBuffer',
    )
    .map((call) => ({
      buffer: call.buffer,
      bufferOffset: call.bufferOffset,
      data: call.data,
    }));
}

function webgl2LatestUploadBytes(gl: FakeWebGL2Context): Uint8Array {
  const calls = glSubDataCalls(gl);
  expect(calls.length).toBeGreaterThan(0);
  const last = calls[calls.length - 1]!;
  return new Uint8Array(bytesOf(last[2] as ArrayBuffer | ArrayBufferView));
}

function webgpuLatestUploadBytes(fake: FakeWebGPUDevice): Uint8Array {
  const calls = webgpuWriteBufferCalls(fake);
  expect(calls.length).toBeGreaterThan(0);
  const last = calls[calls.length - 1]!;
  return new Uint8Array(bytesOf(last.data));
}

function expectBytesEqual(actual: Uint8Array, expected: Uint8Array): void {
  expect(actual.byteLength).toBe(expected.byteLength);
  expect(Array.from(actual)).toEqual(Array.from(expected));
}

describe('EnvironmentUniformBuffer — 创建与初始上传（双后端）', () => {
  test('WebGL2 fake：96B buffer、usage uniform+copy-dst、初始上传一次与字节 LE 布局一致', () => {
    const { gl, device } = makeWebGL2Harness();
    const controller = new EnvironmentController({ initial: SAMPLE_PRESET });
    const uniformBuffer = new EnvironmentUniformBuffer(device, controller, {
      label: 'env-uniforms-test',
    });

    expect(uniformBuffer.byteLength).toBe(ENVIRONMENT_UNIFORM_BYTES);
    expect(uniformBuffer.byteLength).toBe(96);
    expect(uniformBuffer.uploadCount).toBe(1);
    expect(uniformBuffer.lastUploadedVersion).toBe(controller.uniformVersion);
    expect(uniformBuffer.isDisposed).toBe(false);

    expect(device.bufferDescs).toEqual([
      { label: 'env-uniforms-test', size: 96, usage: ['uniform', 'copy-dst'] },
    ]);
    const createdBuffers = gl.createdHandles.filter((record) => record.kind === 'buffer');
    expect(createdBuffers).toHaveLength(1);

    const writes = glSubDataCalls(gl);
    expect(writes).toHaveLength(1);
    expect(writes[0]![0]).toBe(UNIFORM_BUFFER);
    expect(writes[0]![1]).toBe(0);
    const uploaded = bytesOf(writes[0]![2] as ArrayBuffer | ArrayBufferView);
    expect(uploaded.byteLength).toBe(96);
    expectBytesEqual(uploaded, environmentUniformBytes(controller.uniforms));
    expect(uniformBuffer.handle).toBeGreaterThan(0);
  });

  test('WebGPU fake：96B buffer、usage UNIFORM|COPY_DST、初始 queue.writeBuffer 一次且字节一致', () => {
    const { fake, device } = makeWebGPUHarness();
    const controller = new EnvironmentController({ initial: SAMPLE_PRESET });
    const uniformBuffer = new EnvironmentUniformBuffer(device, controller);

    expect(uniformBuffer.byteLength).toBe(96);
    expect(uniformBuffer.uploadCount).toBe(1);
    expect(uniformBuffer.lastUploadedVersion).toBe(controller.uniformVersion);
    expect(device.bufferDescs).toEqual([
      { label: 'environment-uniforms', size: 96, usage: ['uniform', 'copy-dst'] },
    ]);

    const createdBuffers = fake.createdOf('buffer');
    expect(createdBuffers).toHaveLength(1);
    expect(createdBuffers[0]!.descriptor).toMatchObject({
      label: 'environment-uniforms',
      size: 96,
      usage: WebGPUBufferUsage.UNIFORM | WebGPUBufferUsage.COPY_DST,
    });

    const writes = webgpuWriteBufferCalls(fake);
    expect(writes).toHaveLength(1);
    expect(writes[0]!.bufferOffset).toBe(0);
    expect(writes[0]!.buffer).toBe(createdBuffers[0]!.handle);
    const uploaded = bytesOf(writes[0]!.data);
    expect(uploaded.byteLength).toBe(96);
    expectBytesEqual(uploaded, environmentUniformBytes(controller.uniforms));
  });

  test('初始上传失败：释放已创建的 buffer、保留原始错误、不泄漏', () => {
    const fake = new FakeWebGPUDevice();
    const screen = new FakeWebGPUScreenProvider({ device: fake });
    const device = new WebGPUDevice(fake, { screen });
    const controller = new EnvironmentController();
    fake.failNext('write-buffer', new Error('injected initial upload failure'));

    const error = expectEngineError(
      () => new EnvironmentUniformBuffer(device, controller),
      'INTERNAL',
    );
    expect(error.message).toContain('queue.writeBuffer');
    const created = fake.createdOf('buffer');
    expect(created).toHaveLength(1);
    expect(fake.destroyed).toHaveLength(1);
    expect(fake.destroyed[0]!.kind).toBe('buffer');
    expect(fake.destroyed[0]!.handle).toBe(created[0]!.handle);
  });

  test('非法 device / controller / options → INVALID_ARGUMENT + hint，不创建 GPU 资源', () => {
    const { fake, device } = makeWebGPUHarness();
    const controller = new EnvironmentController();
    expectEngineError(
      () => new EnvironmentUniformBuffer(null as unknown as GraphicsDevice, controller),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => new EnvironmentUniformBuffer({} as unknown as GraphicsDevice, controller),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        new EnvironmentUniformBuffer(
          device,
          {} as unknown as EnvironmentController,
        ),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        new EnvironmentUniformBuffer(
          device,
          controller,
          { label: 42 } as unknown as { label?: string },
        ),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        new EnvironmentUniformBuffer(
          device,
          controller,
          null as unknown as { label?: string },
        ),
      'INVALID_ARGUMENT',
    );
    expect(fake.createdOf('buffer')).toHaveLength(0);
    expect(fake.destroyed).toHaveLength(0);
  });
});

describe('EnvironmentUniformBuffer — sync 仅在 uniformVersion 变化时上传（双后端）', () => {
  for (const backend of ['webgl2', 'webgpu'] as const) {
    test(`${backend}：版本不变返回 false 且不写 GPU；立即变更后第一次 sync 上传一次`, () => {
      if (backend === 'webgl2') {
        const { gl, device } = makeWebGL2Harness();
        const controller = new EnvironmentController({ initial: SAMPLE_PRESET });
        const uniformBuffer = new EnvironmentUniformBuffer(device, controller);
        const initialWrites = glSubDataCalls(gl).length;
        const initialCreatedBuffers = gl.createdHandles.filter((r) => r.kind === 'buffer').length;

        expect(uniformBuffer.sync()).toBe(false);
        expect(uniformBuffer.sync()).toBe(false);
        expect(glSubDataCalls(gl)).toHaveLength(initialWrites);
        expect(gl.createdHandles.filter((r) => r.kind === 'buffer')).toHaveLength(
          initialCreatedBuffers,
        );
        expect(uniformBuffer.uploadCount).toBe(1);

        controller.setTime({ hour: 0 });
        expect(controller.uniformVersion).toBe(2);
        expect(uniformBuffer.sync()).toBe(true);
        expect(uniformBuffer.uploadCount).toBe(2);
        expect(uniformBuffer.lastUploadedVersion).toBe(2);
        expect(glSubDataCalls(gl)).toHaveLength(initialWrites + 1);
        expectBytesEqual(webgl2LatestUploadBytes(gl), environmentUniformBytes(controller.uniforms));

        expect(uniformBuffer.sync()).toBe(false);
        expect(uniformBuffer.uploadCount).toBe(2);
        expect(glSubDataCalls(gl)).toHaveLength(initialWrites + 1);
      } else {
        const { fake, device } = makeWebGPUHarness();
        const controller = new EnvironmentController({ initial: SAMPLE_PRESET });
        const uniformBuffer = new EnvironmentUniformBuffer(device, controller);
        const initialWrites = webgpuWriteBufferCalls(fake).length;
        const initialCreatedBuffers = fake.createdOf('buffer').length;

        expect(uniformBuffer.sync()).toBe(false);
        expect(uniformBuffer.sync()).toBe(false);
        expect(webgpuWriteBufferCalls(fake)).toHaveLength(initialWrites);
        expect(fake.createdOf('buffer')).toHaveLength(initialCreatedBuffers);
        expect(uniformBuffer.uploadCount).toBe(1);

        controller.setWeather({
          type: 'snow',
          intensity: 0.8,
          wind: { direction: [1, 0], speed: 3 },
        });
        expect(controller.uniformVersion).toBe(2);
        expect(uniformBuffer.sync()).toBe(true);
        expect(uniformBuffer.uploadCount).toBe(2);
        expect(uniformBuffer.lastUploadedVersion).toBe(2);
        expect(webgpuWriteBufferCalls(fake)).toHaveLength(initialWrites + 1);
        expectBytesEqual(webgpuLatestUploadBytes(fake), environmentUniformBytes(controller.uniforms));

        expect(uniformBuffer.sync()).toBe(false);
        expect(uniformBuffer.uploadCount).toBe(2);
        expect(webgpuWriteBufferCalls(fake)).toHaveLength(initialWrites + 1);
      }
    });
  }

  for (const backend of ['webgl2', 'webgpu'] as const) {
    test(`${backend}：多帧过渡每个 version 变化上传一次，空闲 / update(0) 不上传`, () => {
      const initial = { version: 1, id: 'transition-start', time: { hour: 12 } };
      const controller = new EnvironmentController({ initial, transitionMs: 80 });
      const harness =
        backend === 'webgl2' ? makeWebGL2Harness() : makeWebGPUHarness();
      const uniformBuffer = new EnvironmentUniformBuffer(harness.device, controller);
      const writeCount = (): number =>
        backend === 'webgl2'
          ? glSubDataCalls((harness as WebGL2Harness).gl).length
          : webgpuWriteBufferCalls((harness as WebGPUHarness).fake).length;
      const latestBytes = (): Uint8Array =>
        backend === 'webgl2'
          ? webgl2LatestUploadBytes((harness as WebGL2Harness).gl)
          : webgpuLatestUploadBytes((harness as WebGPUHarness).fake);

      expect(writeCount()).toBe(1);
      expect(uniformBuffer.uploadCount).toBe(1);

      controller.setTime({ hour: 0 }, { transitionMs: 80 });
      expect(controller.uniformVersion).toBe(1);
      expect(uniformBuffer.sync()).toBe(false);
      expect(writeCount()).toBe(1);

      // 过渡中 update(0)：返回 true 但不改变内容 / 版本，不应上传。
      expect(controller.update(0)).toBe(true);
      expect(controller.uniformVersion).toBe(1);
      expect(uniformBuffer.sync()).toBe(false);
      expect(writeCount()).toBe(1);

      let versionChanges = 0;
      for (let step = 0; step < 4; step += 1) {
        const versionBefore = controller.uniformVersion;
        expect(controller.update(20)).toBe(true);
        const changed = controller.uniformVersion !== versionBefore;
        if (changed) versionChanges += 1;
        expect(controller.uniformVersion).toBe(versionBefore + (changed ? 1 : 0));
        expect(uniformBuffer.sync()).toBe(changed);
        if (changed) {
          expectBytesEqual(latestBytes(), environmentUniformBytes(controller.uniforms));
        }
      }
      expect(versionChanges).toBe(4);
      expect(controller.transitioning).toBe(false);
      expect(uniformBuffer.uploadCount).toBe(1 + versionChanges);
      expect(writeCount()).toBe(1 + versionChanges);
      expect(uniformBuffer.lastUploadedVersion).toBe(controller.uniformVersion);

      // 过渡完成后空闲 update 返回 false，版本不再变化，不再上传。
      expect(controller.update(20)).toBe(false);
      expect(uniformBuffer.sync()).toBe(false);
      expect(writeCount()).toBe(1 + versionChanges);
    });
  }
});

describe('EnvironmentUniformBuffer — 双后端字节一致性', () => {
  test('同一 controller 状态序列下 WebGL2 与 WebGPU 上传的 96 字节逐字节相同', () => {
    const controllerA = new EnvironmentController({ initial: SAMPLE_PRESET });
    const controllerB = new EnvironmentController({ initial: SAMPLE_PRESET });
    const webgl2 = makeWebGL2Harness();
    const webgpu = makeWebGPUHarness();
    const bufferA = new EnvironmentUniformBuffer(webgl2.device, controllerA);
    const bufferB = new EnvironmentUniformBuffer(webgpu.device, controllerB);

    const compare = (): void => {
      const bytesA = webgl2LatestUploadBytes(webgl2.gl);
      const bytesB = webgpuLatestUploadBytes(webgpu.fake);
      expect(bytesA.byteLength).toBe(96);
      expect(bytesB.byteLength).toBe(96);
      expectBytesEqual(bytesA, bytesB);
      expectBytesEqual(bytesA, environmentUniformBytes(controllerA.uniforms));
      expectBytesEqual(bytesB, environmentUniformBytes(controllerB.uniforms));
    };

    compare();

    const applyBoth = (action: (controller: EnvironmentController) => void): void => {
      action(controllerA);
      action(controllerB);
      expect(controllerA.uniformVersion).toBe(controllerB.uniformVersion);
      expect(bufferA.sync()).toBe(true);
      expect(bufferB.sync()).toBe(true);
      compare();
    };

    applyBoth((controller) =>
      controller.setWeather({
        type: 'snow',
        intensity: 0.9,
        wind: { direction: [-0.5, 0.25], speed: 2 },
      }),
    );
    applyBoth((controller) => controller.setTime({ hour: 19, minute: 45 }));
    applyBoth((controller) => controller.setLighting('night-blue'));
    applyBoth((controller) => controller.setAtmosphere(0.7));
    applyBoth((controller) =>
      controller.setPreset({
        version: 1,
        id: 'foggy-dawn',
        time: { hour: 6, minute: 10 },
        weather: { type: 'fog', intensity: 0.85, wind: { direction: [0, 1], speed: 1 } },
        lighting: { preset: 'sunset-warm' },
        atmosphere: { fog: 0.2 },
      }),
    );
    applyBoth((controller) => controller.setWeather({ type: 'clear', intensity: 0 }));
    expect(bufferA.uploadCount).toBe(bufferB.uploadCount);
  });
});

describe('EnvironmentUniformBuffer — dispose 与生命周期（双后端）', () => {
  test('WebGL2 fake：dispose 幂等销毁 buffer、无泄漏、sync 抛 INVALID_STATE', () => {
    const { gl, device } = makeWebGL2Harness();
    const controller = new EnvironmentController();
    const createdMark = gl.createdHandles.length;
    const deletedMark = gl.deletedHandles.length;
    const uniformBuffer = new EnvironmentUniformBuffer(device, controller);

    const handle = uniformBuffer.handle;
    const deletedBufferCallsBefore = gl.calls.filter((c) => c.method === 'deleteBuffer').length;
    uniformBuffer.dispose();
    uniformBuffer.dispose();
    expect(uniformBuffer.isDisposed).toBe(true);
    expect(gl.calls.filter((c) => c.method === 'deleteBuffer')).toHaveLength(
      deletedBufferCallsBefore + 1,
    );

    const createdSince = gl.createdHandles.slice(createdMark);
    const deletedSince = gl.deletedHandles.slice(deletedMark);
    expect(createdSince).toHaveLength(1);
    expect(createdSince[0]!.kind).toBe('buffer');
    expect(createdSince[0]!.handle).toBe(deletedSince[0]!.handle);
    expect(deletedSince).toHaveLength(1);
    expect(handle).toBeGreaterThan(0);

    const error = expectEngineError(() => uniformBuffer.sync(), 'INVALID_STATE');
    expect(error.hint).toContain('EnvironmentUniformBuffer');
    // 只读诊断在 dispose 后仍可查询。
    expect(uniformBuffer.uploadCount).toBe(1);
    expect(uniformBuffer.lastUploadedVersion).toBe(controller.uniformVersion);
  });

  test('WebGPU fake：dispose 幂等销毁 buffer（native destroy 一次）、sync 抛 INVALID_STATE', () => {
    const { fake, device } = makeWebGPUHarness();
    const controller = new EnvironmentController();
    const uniformBuffer = new EnvironmentUniformBuffer(device, controller);
    const createdBuffer = fake.createdOf('buffer')[0]!.handle;

    uniformBuffer.dispose();
    uniformBuffer.dispose();
    expect(uniformBuffer.isDisposed).toBe(true);
    expect(fake.destroyed).toHaveLength(1);
    expect(fake.destroyed[0]!.kind).toBe('buffer');
    expect(fake.destroyed[0]!.handle).toBe(createdBuffer);
    expect(fake.destroyed[0]!.id).toBeGreaterThan(0);

    const error = expectEngineError(() => uniformBuffer.sync(), 'INVALID_STATE');
    expect(error.hint).toContain('EnvironmentUniformBuffer');
    expect(uniformBuffer.uploadCount).toBe(1);
    expect(uniformBuffer.lastUploadedVersion).toBe(controller.uniformVersion);
  });
});
