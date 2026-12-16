/**
 * P1 收尾切片 — WebGPU `writeTexture` 帧内写时复制（COW）测试（fake WebGPU，证据等级 1）。
 *
 * 对齐 ADR-0026 §3/§5 与 WebGL2 命令流语义：
 * - 帧外 / 帧内未被引用的纹理写入保持直接 `queue.writeTexture`（不额外分配原生纹理）；
 * - 帧内纹理被 BindGroup 解析 / draw / RenderPass 附件使用后再次写入：创建同描述符新原生
 *   纹理，以 CPU 影子全量重放（含 partial 区域合并 / 行序归一化 / mip 链重建 / 显式
 *   mipLevel>0 写入重放），旧原生在帧结束（submit / abortFrame）后销毁；
 * - BindGroup 在 draw 时按新视图重建，先前 draw 保持旧原生、后续 draw 使用新原生；
 * - mipmap 生成与新原生兼容（缓存复用、独立 encoder / submit、不破坏帧状态机）；
 * - 失败回滚保留旧原生与 shadow，清理新原生并可重试；
 * - abort / 多帧 / destroy 清理 retired 纹理与 shadow；
 * - RenderTarget 自有颜色纹理帧内使用后写入显式报 `INVALID_STATE`（不静默错误）；
 * - 与 `writeBuffer` 帧内 COW 共用帧跟踪生命周期与 retired 释放。
 *
 * 证据等级：**1（fake WebGPU）**。fake 记录调用序列 / 描述符 / 原生句柄与销毁时机，
 * 不做真实 GPU 渲染或像素采样；真实驱动像素结果仍需真实 WebGPU 验证。
 */

import { describe, expect, test } from 'bun:test';

import { EngineError } from '@ventogame/core';

import {
  WebGPUDevice,
  WebGPUResources,
  type BindGroupHandle,
  type BindGroupLayoutHandle,
  type PipelineHandle,
  type WebGPUTexture,
  type WebGPUTextureView,
} from '../packages/graphics/src/index';
import {
  FakeWebGPUDevice,
  FakeWebGPUScreenProvider,
  type FakeWebGPUDeviceOptions,
  type FakeWebGPURenderPassCall,
} from './fixtures/webgpu-fake-device';

const WGSL_VERTEX =
  '@vertex fn vs_main(@location(0) pos: vec2<f32>) -> @builtin(position) vec4<f32> { return vec4<f32>(pos, 0.0, 1.0); }';
const WGSL_FRAGMENT =
  '@fragment fn fs_main() -> @location(0) vec4<f32> { return vec4<f32>(1.0, 0.0, 0.0, 1.0); }';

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

function setupResources(deviceOptions?: FakeWebGPUDeviceOptions): {
  device: FakeWebGPUDevice;
  resources: WebGPUResources;
} {
  const device = new FakeWebGPUDevice(deviceOptions);
  const resources = new WebGPUResources(device);
  return { device, resources };
}

function setupDevice(): {
  fake: FakeWebGPUDevice;
  screen: FakeWebGPUScreenProvider;
  gpu: WebGPUDevice;
} {
  const fake = new FakeWebGPUDevice();
  const screen = new FakeWebGPUScreenProvider({ device: fake });
  const gpu = new WebGPUDevice(fake, { screen });
  return { fake, screen, gpu };
}

function patternBytes(length: number, seed = 1): Uint8Array {
  const bytes = new Uint8Array(length);
  for (let index = 0; index < length; index += 1) {
    bytes[index] = (seed + index * 7) % 251;
  }
  return bytes;
}

function textureRecords(
  device: FakeWebGPUDevice,
  label?: string,
): readonly { readonly id: number; readonly descriptor: unknown; readonly handle: unknown }[] {
  return device.createdOf('texture').filter((record) => {
    if (label === undefined) return true;
    const descriptor = record.descriptor as { readonly label?: unknown } | null;
    return descriptor !== null && typeof descriptor === 'object' && descriptor.label === label;
  });
}

function lastTextureHandle(device: FakeWebGPUDevice): WebGPUTexture {
  const record = device.lastCreated('texture');
  if (record === undefined) throw new Error('missing texture creation record');
  return record.handle as WebGPUTexture;
}

function writeTextureCalls(device: FakeWebGPUDevice) {
  return device.queueCalls.filter((call) => call.kind === 'writeTexture');
}

function queueKinds(device: FakeWebGPUDevice): string[] {
  return device.queueCalls.map((call) => call.kind);
}

function isDestroyed(device: FakeWebGPUDevice, native: WebGPUTexture): boolean {
  return device.destroyed.some((entry) => entry.kind === 'texture' && entry.handle === native);
}

function destroyedTextureCount(device: FakeWebGPUDevice): number {
  return device.destroyed.filter((entry) => entry.kind === 'texture').length;
}

/** 把完整逻辑行序（row0=v0）数据按 ADR-0026 行序归一化为 WebGPU 物理上传布局。 */
function flipRowsFull(data: Uint8Array, width: number, height: number, bytesPerPixel: number): Uint8Array {
  const bytesPerRow = width * bytesPerPixel;
  const output = new Uint8Array(bytesPerRow * height);
  for (let row = 0; row < height; row += 1) {
    const targetRow = height - 1 - row;
    output.set(
      data.subarray(row * bytesPerRow, (row + 1) * bytesPerRow),
      targetRow * bytesPerRow,
    );
  }
  return output;
}

function createSamplingPipeline(
  gpu: WebGPUDevice,
  layout: BindGroupLayoutHandle,
): PipelineHandle {
  const vertexShader = gpu.createShader({
    label: 'vs',
    language: 'wgsl',
    stage: 'vertex',
    entryPoint: 'vs_main',
    code: WGSL_VERTEX,
  });
  const fragmentShader = gpu.createShader({
    label: 'fs',
    language: 'wgsl',
    stage: 'fragment',
    entryPoint: 'fs_main',
    code: WGSL_FRAGMENT,
  });
  return gpu.createRenderPipeline({
    label: 'sampling-pipeline',
    vertexShader,
    fragmentShader,
    bindGroupLayouts: [layout],
    vertexBuffers: [
      {
        slot: 0,
        arrayStride: 8,
        stepMode: 'vertex',
        attributes: [{ format: 'float32x2', offset: 0, shaderLocation: 0 }],
      },
    ],
  });
}

function nativePassOf(pass: unknown): unknown {
  // 设备返回的 PassEncoder 是内部包装器；其 nativePass 字段为真实 fake RenderPassEncoder。
  const candidate = pass as { readonly nativePass?: unknown } | null;
  if (candidate !== null && typeof candidate === 'object' && candidate.nativePass !== undefined) {
    return candidate.nativePass;
  }
  return pass;
}

function passCallsFor(
  fake: FakeWebGPUDevice,
  pass: unknown,
  method: FakeWebGPURenderPassCall['method'],
): readonly FakeWebGPURenderPassCall[] {
  const nativePass = nativePassOf(pass);
  return fake.renderPassCalls.filter(
    (call) => call.pass === nativePass && call.method === method,
  );
}

function nativeTextureOfBindGroup(
  fake: FakeWebGPUDevice,
  bindGroup: BindGroupHandle,
  binding = 0,
): WebGPUTexture {
  const record = fake.createdOf('bind-group').find((item) => item.handle === bindGroup);
  if (record === undefined) throw new Error(`missing bind-group creation record for handle ${bindGroup}`);
  const descriptor = record.descriptor as {
    readonly entries?: readonly { readonly binding: number; readonly resource: unknown }[];
  };
  const entry = descriptor.entries?.find((item) => item.binding === binding);
  if (entry === undefined) throw new Error(`missing binding ${binding}`);
  const texture = fake.textureOfView(entry.resource as WebGPUTextureView);
  if (texture === undefined) throw new Error(`view is not owned by a fake texture`);
  return texture;
}

describe('WebGPU writeTexture 帧内 COW — 直接写入与影子合并（fake WebGPU，证据等级 1）', () => {
  test('帧外 writeTexture 直接写当前原生纹理；部分区域写入合并进影子且不额外分配原生纹理', () => {
    const { device, resources } = setupResources();
    const texture = resources.createTexture({ label: 'base', width: 4, height: 2, format: 'RGBA8' });
    const native = lastTextureHandle(device);
    const full = patternBytes(32, 1);
    resources.writeTexture(texture, full);
    expect(textureRecords(device)).toHaveLength(1);
    const firstCall = writeTextureCalls(device)[0];
    if (firstCall?.kind !== 'writeTexture') throw new Error('missing writeTexture');
    expect(firstCall.destination).toEqual({ texture: native, mipLevel: 0, origin: [0, 0, 0] });
    expect(Array.from(firstCall.data as Uint8Array)).toEqual(
      Array.from(flipRowsFull(full, 4, 2, 4)),
    );

    // 帧外部分区域写入（bytesPerRow=12 带 padding）：只合并有效像素，padding 不进入影子。
    const patch = new Uint8Array([
      200, 201, 202, 203, 204, 205, 206, 207, 99, 99, 99, 99,
    ]);
    resources.writeTexture(texture, patch, {
      originX: 1,
      originY: 0,
      width: 2,
      height: 1,
      bytesPerRow: 12,
    });
    expect(textureRecords(device)).toHaveLength(1);
    const secondCall = writeTextureCalls(device)[1];
    if (secondCall?.kind !== 'writeTexture') throw new Error('missing second writeTexture');
    expect(secondCall.destination).toEqual({ texture: native, mipLevel: 0, origin: [1, 1, 0] });
    expect(Array.from(secondCall.data as Uint8Array)).toEqual([
      200, 201, 202, 203, 204, 205, 206, 207, 0, 0, 0, 0,
    ]);
    expect(resources.getTextureInfo(texture).native).toBe(native);
    expect(resources.resourceCount).toBe(1);
    resources.endWriteTracking();
    expect(device.destroyed).toEqual([]);
  });

  test('帧内未被使用的纹理多次 writeTexture 直接写当前原生纹理，不触发 COW / 不产生额外资源', () => {
    const { device, resources } = setupResources();
    const texture = resources.createTexture({ label: 'unused', width: 2, height: 2, format: 'RGBA8' });
    const native = lastTextureHandle(device);
    const first = patternBytes(16, 3);
    const second = patternBytes(16, 9);

    resources.beginWriteTracking();
    resources.writeTexture(texture, first);
    resources.writeTexture(texture, second);
    resources.endWriteTracking();

    expect(textureRecords(device)).toHaveLength(1);
    const writes = writeTextureCalls(device);
    expect(writes).toHaveLength(2);
    for (const call of writes) {
      if (call.kind !== 'writeTexture') throw new Error('unreachable');
      expect(call.destination).toMatchObject({ texture: native, mipLevel: 0, origin: [0, 0, 0] });
    }
    expect(Array.from(writes[1]?.data as Uint8Array)).toEqual(
      Array.from(flipRowsFull(second, 2, 2, 4)),
    );
    expect(resources.getTextureInfo(texture).native).toBe(native);
    expect(device.destroyed).toEqual([]);
    expect(resources.resourceCount).toBe(1);
  });
});

describe('WebGPU writeTexture 帧内 COW — 核心语义（fake WebGPU，证据等级 1）', () => {
  test('帧内使用后写入：创建同描述符新原生、全量重放 merged shadow、旧原生帧结束后销毁', () => {
    const { device, resources } = setupResources();
    const texture = resources.createTexture({ label: 'cow', width: 4, height: 2, format: 'RGBA8' });
    const nativeV1 = lastTextureHandle(device);
    const initial = patternBytes(32, 1);
    resources.writeTexture(texture, initial);

    const viewV1 = resources.getTextureView(texture);
    resources.beginWriteTracking();
    // getTextureView 是 BindGroup / draw 解析的实际视图入口：在本帧使用后标记为已引用。
    expect(resources.getTextureView(texture)).toBe(viewV1);

    const patch = new Uint8Array([
      210, 211, 212, 213, 214, 215, 216, 217, 88, 88, 88, 88,
    ]);
    resources.writeTexture(texture, patch, {
      originX: 1,
      originY: 0,
      width: 2,
      height: 1,
      bytesPerRow: 12,
    });

    const records = textureRecords(device, 'cow');
    expect(records).toHaveLength(2);
    const nativeV2 = records[1]?.handle as WebGPUTexture;
    expect(nativeV2).not.toBe(nativeV1);
    expect(records[1]?.descriptor).toEqual(records[0]?.descriptor);
    expect(resources.getTextureInfo(texture).native).toBe(nativeV2);
    // COW 内部原生替换不增加引擎资源句柄 / resourceCount。
    expect(resources.resourceCount).toBe(1);

    const expectedShadow = new Uint8Array(initial);
    expectedShadow.set(patch.subarray(0, 8), 4);

    const writes = writeTextureCalls(device);
    expect(writes).toHaveLength(2);
    const cowCall = writes[1];
    if (cowCall?.kind !== 'writeTexture') throw new Error('missing COW writeTexture');
    expect(cowCall.destination).toEqual({ texture: nativeV2, mipLevel: 0, origin: [0, 0, 0] });
    expect(cowCall.dataLayout).toEqual({ offset: 0, bytesPerRow: 16, rowsPerImage: 2 });
    expect(cowCall.size).toEqual({ width: 4, height: 2, depthOrArrayLayers: 1 });
    expect(Array.from(cowCall.data as Uint8Array)).toEqual(
      Array.from(flipRowsFull(expectedShadow, 4, 2, 4)),
    );

    // 视图缓存失效并在新原生纹理上重建。
    const viewV2 = resources.getTextureView(texture);
    expect(viewV2).not.toBe(viewV1);
    expect(device.textureOfView(viewV2)).toBe(nativeV2);
    expect(device.textureOfView(viewV1)).toBe(nativeV1);

    // 提交前旧原生必须仍存活（先前 draw 还引用它）；帧结束后销毁。
    expect(isDestroyed(device, nativeV1)).toBe(false);
    expect(isDestroyed(device, nativeV2)).toBe(false);
    resources.endWriteTracking();
    expect(isDestroyed(device, nativeV1)).toBe(true);
    expect(isDestroyed(device, nativeV2)).toBe(false);
    expect(destroyedTextureCount(device)).toBe(1);

    // 后续帧外写入直接命中新原生，不再分配。
    resources.writeTexture(texture, patternBytes(32, 5));
    expect(textureRecords(device, 'cow')).toHaveLength(2);
    const afterCall = writeTextureCalls(device).at(-1);
    if (afterCall?.kind !== 'writeTexture') throw new Error('missing post-COW writeTexture');
    expect(afterCall.destination).toMatchObject({ texture: nativeV2, mipLevel: 0 });
  });

  test('R8 / RGBA16F 按 bytesPerPixel 维护影子并全量重放（含 bytesPerRow 行填充忽略）', () => {
    const { device, resources } = setupResources();
    const r8 = resources.createTexture({ label: 'r8-cow', width: 4, height: 2, format: 'R8' });
    const r8V1 = lastTextureHandle(device);
    const r8Data = patternBytes(8, 1);
    resources.writeTexture(r8, r8Data);
    resources.beginWriteTracking();
    resources.getTextureView(r8);
    // bytesPerRow=3（行填充 1 字节）只合并前 2 字节。
    resources.writeTexture(r8, new Uint8Array([201, 202, 203]), {
      originX: 1,
      originY: 1,
      width: 2,
      height: 1,
      bytesPerRow: 3,
    });
    const r8V2 = lastTextureHandle(device);
    expect(r8V2).not.toBe(r8V1);
    const r8Write = writeTextureCalls(device).at(-1);
    if (r8Write?.kind !== 'writeTexture') throw new Error('missing R8 COW write');
    expect(r8Write.destination).toEqual({ texture: r8V2, mipLevel: 0, origin: [0, 0, 0] });
    expect(r8Write.dataLayout).toEqual({ offset: 0, bytesPerRow: 4, rowsPerImage: 2 });
    const expectedR8 = new Uint8Array(r8Data);
    expectedR8.set([201, 202], 5);
    expect(Array.from(r8Write.data as Uint8Array)).toEqual(Array.from(flipRowsFull(expectedR8, 4, 2, 1)));
    resources.endWriteTracking();
    expect(isDestroyed(device, r8V1)).toBe(true);

    const rgba16f = resources.createTexture({ label: 'f16-cow', width: 2, height: 1, format: 'RGBA16F' });
    const f16V1 = lastTextureHandle(device);
    const f16Data = patternBytes(16, 2);
    resources.writeTexture(rgba16f, f16Data);
    resources.beginWriteTracking();
    resources.getTextureView(rgba16f);
    const f16Patch = patternBytes(8, 9);
    resources.writeTexture(rgba16f, f16Patch, {
      originX: 1,
      originY: 0,
      width: 1,
      height: 1,
      bytesPerRow: 8,
    });
    const f16V2 = lastTextureHandle(device);
    expect(f16V2).not.toBe(f16V1);
    const f16Write = writeTextureCalls(device).at(-1);
    if (f16Write?.kind !== 'writeTexture') throw new Error('missing RGBA16F COW write');
    expect(f16Write.destination).toEqual({ texture: f16V2, mipLevel: 0, origin: [0, 0, 0] });
    expect(f16Write.dataLayout).toEqual({ offset: 0, bytesPerRow: 16, rowsPerImage: 1 });
    const expectedF16 = new Uint8Array(f16Data);
    expectedF16.set(f16Patch, 8);
    expect(Array.from(f16Write.data as Uint8Array)).toEqual(
      Array.from(flipRowsFull(expectedF16, 2, 1, 8)),
    );
    resources.endWriteTracking();
    expect(isDestroyed(device, f16V1)).toBe(true);
  });

  test('仅写 mipLevel>0（无 mip0 写入）COW 只重放显式 mip 写入；随后完整 mip0 写入触发新生成并清空旧 mip 记录', () => {
    const { device, resources } = setupResources();
    const texture = resources.createTexture({
      label: 'mip-only',
      width: 4,
      height: 4,
      format: 'RGBA8',
      mipmaps: true,
    });
    const nativeV1 = lastTextureHandle(device);
    resources.beginWriteTracking();
    resources.getTextureView(texture);
    const mipPatch = new Uint8Array([11, 12, 13, 14]);
    resources.writeTexture(texture, mipPatch, {
      mipLevel: 1,
      originX: 0,
      originY: 0,
      width: 1,
      height: 1,
      bytesPerRow: 4,
    });
    const nativeV2 = lastTextureHandle(device);
    expect(nativeV2).not.toBe(nativeV1);
    expect(queueKinds(device)).toEqual(['writeTexture']);
    const mipWrite = writeTextureCalls(device)[0];
    if (mipWrite?.kind !== 'writeTexture') throw new Error('missing mip COW write');
    expect(mipWrite.destination).toEqual({ texture: nativeV2, mipLevel: 1, origin: [0, 1, 0] });
    expect(Array.from(mipWrite.data as Uint8Array)).toEqual(Array.from(mipPatch));

    // 再次完整写入 mip0：触发 mip 生成，旧显式 mip 写入应被生成覆盖（不重放）。
    const dataA = patternBytes(64, 2);
    resources.writeTexture(texture, dataA);
    const nativeV3 = lastTextureHandle(device);
    expect(nativeV3).not.toBe(nativeV2);
    expect(queueKinds(device)).toEqual(['writeTexture', 'writeTexture', 'submit']);
    const baseWrite = writeTextureCalls(device).at(-1);
    if (baseWrite?.kind !== 'writeTexture') throw new Error('missing base COW write');
    expect(baseWrite.destination).toEqual({ texture: nativeV3, mipLevel: 0, origin: [0, 0, 0] });
    expect(Array.from(baseWrite.data as Uint8Array)).toEqual(
      Array.from(flipRowsFull(dataA, 4, 4, 4)),
    );
    resources.endWriteTracking();
    expect(isDestroyed(device, nativeV1)).toBe(true);
    expect(isDestroyed(device, nativeV2)).toBe(true);
    expect(isDestroyed(device, nativeV3)).toBe(false);
  });

  test('BindGroup draw 解析：COW 后按新视图重建 native BindGroup，旧 BindGroup 仍引用旧原生', () => {
    const { device, resources } = setupResources();
    const texture = resources.createTexture({ label: 'sample', width: 2, height: 2, format: 'RGBA8' });
    const nativeV1 = lastTextureHandle(device);
    resources.writeTexture(texture, patternBytes(16, 1));
    const layout = resources.createBindGroupLayout({
      label: 'bg-layout',
      entries: [
        { binding: 0, visibility: ['fragment'], kind: 'texture' },
        { binding: 1, visibility: ['fragment'], kind: 'sampler' },
      ],
    });
    const sampler = resources.createSampler({ label: 'sampler' });
    const group = resources.createBindGroup({
      layout,
      entries: [
        { binding: 0, texture },
        { binding: 1, sampler },
      ],
    });
    const initialBindGroup = device.lastCreated('bind-group');
    if (initialBindGroup === undefined) throw new Error('missing initial bind-group');
    expect(device.createdOf('bind-group')).toHaveLength(1);

    resources.beginWriteTracking();
    const firstNativeGroup = resources.resolveBindGroupForDraw(group);
    expect(firstNativeGroup as unknown).toBe(initialBindGroup.handle);
    expect(device.createdOf('bind-group')).toHaveLength(1);

    resources.writeTexture(texture, patternBytes(16, 7));
    const records = textureRecords(device, 'sample');
    expect(records).toHaveLength(2);
    const nativeV2 = records[1]?.handle as WebGPUTexture;
    expect(nativeV2).not.toBe(nativeV1);

    const rebuiltNativeGroup = resources.resolveBindGroupForDraw(group);
    expect(rebuiltNativeGroup).not.toBe(firstNativeGroup);
    expect(device.createdOf('bind-group')).toHaveLength(2);
    const rebuilt = device.lastCreated('bind-group');
    const entries = (rebuilt?.descriptor as { entries: { binding: number; resource: unknown }[] })
      .entries;
    const viewEntry = entries.find((entry) => entry.binding === 0);
    expect(device.textureOfView(viewEntry?.resource as WebGPUTextureView)).toBe(nativeV2);
    const samplerEntry = entries.find((entry) => entry.binding === 1);
    expect(samplerEntry?.resource).toBe(device.lastCreated('sampler')?.handle);
    // 旧 native bind group descriptor 仍指向旧视图 / 旧原生（提交前旧原生仍存活）。
    const oldEntries = (initialBindGroup.descriptor as { entries: { binding: number; resource: unknown }[] }).entries;
    expect(
      device.textureOfView(oldEntries.find((entry) => entry.binding === 0)?.resource as WebGPUTextureView),
    ).toBe(nativeV1);
    expect(device.destroyed).toEqual([]);
    resources.endWriteTracking();
    expect(isDestroyed(device, nativeV1)).toBe(true);
  });

  test('帧内多次写入 / 多原生替换：每次 COW 都基于最新 shadow，所有旧原生按顺序 retired', () => {
    const { device, resources } = setupResources();
    const texture = resources.createTexture({ label: 'multi', width: 2, height: 2, format: 'RGBA8' });
    const native1 = lastTextureHandle(device);
    resources.writeTexture(texture, patternBytes(16, 1));
    resources.beginWriteTracking();
    resources.getTextureView(texture);

    const writeA = patternBytes(16, 2);
    resources.writeTexture(texture, writeA);
    const native2 = lastTextureHandle(device);
    expect(native2).not.toBe(native1);
    expect(writeTextureCalls(device).at(-1)?.kind).toBe('writeTexture');
    const call2 = writeTextureCalls(device).at(-1);
    if (call2?.kind !== 'writeTexture') throw new Error('missing write');
    expect(call2.destination).toMatchObject({ texture: native2 });
    expect(Array.from(call2.data as Uint8Array)).toEqual(
      Array.from(flipRowsFull(writeA, 2, 2, 4)),
    );

    // 第二次写入基于最新 shadow（writeA）叠加部分区域。
    const patch = new Uint8Array([1, 2, 3, 4]);
    resources.writeTexture(texture, patch, {
      originX: 1,
      originY: 1,
      width: 1,
      height: 1,
      bytesPerRow: 4,
    });
    const native3 = lastTextureHandle(device);
    expect(native3).not.toBe(native2);
    const call3 = writeTextureCalls(device).at(-1);
    if (call3?.kind !== 'writeTexture') throw new Error('missing write');
    const expectedShadow = new Uint8Array(writeA);
    expectedShadow.set(patch, 12);
    expect(Array.from(call3.data as Uint8Array)).toEqual(
      Array.from(flipRowsFull(expectedShadow, 2, 2, 4)),
    );
    expect(isDestroyed(device, native1)).toBe(false);
    expect(isDestroyed(device, native2)).toBe(false);

    resources.endWriteTracking();
    expect(isDestroyed(device, native1)).toBe(true);
    expect(isDestroyed(device, native2)).toBe(true);
    expect(isDestroyed(device, native3)).toBe(false);
    expect(resources.getTextureInfo(texture).native).toBe(native3);
    expect(resources.resourceCount).toBe(1);
  });
});

describe('WebGPU writeTexture 帧内 COW — mipmap 与 mipLevel>0（fake WebGPU，证据等级 1）', () => {
  test('mipmaps:true 帧内 COW：新原生完整上传 base 并重新生成 mip 链，缓存管线复用', () => {
    const { device, resources } = setupResources();
    const texture = resources.createTexture({
      label: 'mip-cow',
      width: 4,
      height: 4,
      format: 'RGBA8',
      mipmaps: true,
    });
    const nativeV1 = lastTextureHandle(device);
    const dataA = patternBytes(64, 1);
    resources.writeTexture(texture, dataA);
    expect(queueKinds(device)).toEqual(['writeTexture', 'submit']);
    expect(device.createdOf('render-pipeline')).toHaveLength(1);
    const passCountAfterFirst = device.commandCalls.filter(
      (call) => call.kind === 'beginRenderPass',
    ).length;
    expect(passCountAfterFirst).toBe(2);

    resources.beginWriteTracking();
    resources.getTextureView(texture);
    const dataB = patternBytes(64, 13);
    resources.writeTexture(texture, dataB);

    const records = textureRecords(device, 'mip-cow');
    expect(records).toHaveLength(2);
    const nativeV2 = records[1]?.handle as WebGPUTexture;
    expect(nativeV2).not.toBe(nativeV1);
    expect(records[1]?.descriptor).toEqual(records[0]?.descriptor);
    expect(device.createdOf('render-pipeline')).toHaveLength(1);

    // 队列顺序：旧帧外 writeTexture + 旧 mipgen submit；COW 时为 new native 上传 base + mipgen submit。
    expect(queueKinds(device)).toEqual(['writeTexture', 'submit', 'writeTexture', 'submit']);
    const writes = writeTextureCalls(device);
    expect(writes).toHaveLength(2);
    const cowWrite = writes[1];
    if (cowWrite?.kind !== 'writeTexture') throw new Error('missing COW writeTexture');
    expect(cowWrite.destination).toEqual({ texture: nativeV2, mipLevel: 0, origin: [0, 0, 0] });
    expect(cowWrite.dataLayout).toEqual({ offset: 0, bytesPerRow: 16, rowsPerImage: 4 });
    expect(Array.from(cowWrite.data as Uint8Array)).toEqual(
      Array.from(flipRowsFull(dataB, 4, 4, 4)),
    );

    // 新一轮 mip 生成（最后 2 个 render pass）视图均属于新原生纹理。
    const renderPasses = device.commandCalls.filter((call) => call.kind === 'beginRenderPass');
    expect(renderPasses).toHaveLength(4);
    for (const pass of renderPasses.slice(2)) {
      const descriptor = pass.descriptor as {
        colorAttachments: { view: WebGPUTextureView }[];
      };
      expect(device.textureOfView(descriptor.colorAttachments[0]!.view)).toBe(nativeV2);
    }
    // 新生成使用的 bind group 源视图也必须指向新原生（按 mip 级 view）。
    const newBindGroups = device.createdOf('bind-group').slice(-2);
    expect(newBindGroups).toHaveLength(2);
    for (const group of newBindGroups) {
      const entries = (group.descriptor as { entries: { resource: unknown }[] }).entries;
      expect(device.textureOfView(entries[0]!.resource as WebGPUTextureView)).toBe(nativeV2);
    }

    expect(isDestroyed(device, nativeV1)).toBe(false);
    resources.endWriteTracking();
    expect(isDestroyed(device, nativeV1)).toBe(true);
    expect(isDestroyed(device, nativeV2)).toBe(false);
  });

  test('mipLevel>0 显式写入与旧 mip 快照精确重放：先按生成快照重建 mip 链，再覆盖当前 mip0 与显式 mip 写入', () => {
    const { device, resources } = setupResources();
    const texture = resources.createTexture({
      label: 'mip-stale',
      width: 4,
      height: 4,
      format: 'RGBA8',
      mipmaps: true,
    });
    const nativeV1 = lastTextureHandle(device);
    const baseA = patternBytes(64, 1);
    resources.writeTexture(texture, baseA); // 生成 mip 链（快照 = baseA）

    // 帧外部分写 mip0（不触发重新生成）：mip 链保持 baseA 的生成结果（stale）。
    const patchB = new Uint8Array([41, 42, 43, 44]);
    resources.writeTexture(texture, patchB, {
      originX: 0,
      originY: 0,
      width: 1,
      height: 1,
      bytesPerRow: 4,
    });
    // 帧外显式写 mip1 单像素（mip1 为 2x2）。
    const mipPatch = new Uint8Array([91, 92, 93, 94]);
    resources.writeTexture(texture, mipPatch, {
      mipLevel: 1,
      originX: 0,
      originY: 0,
      width: 1,
      height: 1,
      bytesPerRow: 4,
    });
    const baselineCalls = device.queueCalls.length;
    expect(queueKinds(device)).toEqual(['writeTexture', 'submit', 'writeTexture', 'writeTexture']);

    resources.beginWriteTracking();
    resources.getTextureView(texture);
    const patchC = new Uint8Array([51, 52, 53, 54]);
    resources.writeTexture(texture, patchC, {
      originX: 3,
      originY: 3,
      width: 1,
      height: 1,
      bytesPerRow: 4,
    });

    const records = textureRecords(device, 'mip-stale');
    expect(records).toHaveLength(2);
    const nativeV2 = records[1]?.handle as WebGPUTexture;
    expect(nativeV2).not.toBe(nativeV1);

    const expectedShadow = new Uint8Array(baseA);
    expectedShadow.set(patchB, 0);
    expectedShadow.set(patchC, 60);

    const cowCalls = device.queueCalls.slice(baselineCalls);
    // 重放顺序：旧快照生成 mip 链 → 当前 mip0（含 B/C）→ 显式 mip1 写入。
    expect(cowCalls.map((call) => call.kind)).toEqual([
      'writeTexture',
      'submit',
      'writeTexture',
      'writeTexture',
    ]);
    const [snapshotWrite, , currentWrite, mipWrite] = cowCalls;
    if (
      snapshotWrite?.kind !== 'writeTexture' ||
      currentWrite?.kind !== 'writeTexture' ||
      mipWrite?.kind !== 'writeTexture'
    ) {
      throw new Error('missing COW replay calls');
    }
    expect(snapshotWrite.destination).toEqual({
      texture: nativeV2,
      mipLevel: 0,
      origin: [0, 0, 0],
    });
    expect(Array.from(snapshotWrite.data as Uint8Array)).toEqual(
      Array.from(flipRowsFull(baseA, 4, 4, 4)),
    );
    expect(currentWrite.destination).toEqual({
      texture: nativeV2,
      mipLevel: 0,
      origin: [0, 0, 0],
    });
    expect(Array.from(currentWrite.data as Uint8Array)).toEqual(
      Array.from(flipRowsFull(expectedShadow, 4, 4, 4)),
    );
    expect(mipWrite.destination).toEqual({
      texture: nativeV2,
      mipLevel: 1,
      origin: [0, 1, 0],
    });
    expect(Array.from(mipWrite.data as Uint8Array)).toEqual(Array.from(mipPatch));
    expect(mipWrite.dataLayout).toEqual({ offset: 0, bytesPerRow: 4, rowsPerImage: 1 });

    // 重放的 mip 生成 render pass 视图属于新原生。
    const newPasses = device.commandCalls
      .filter((call) => call.kind === 'beginRenderPass')
      .slice(-2);
    expect(newPasses).toHaveLength(2);
    for (const pass of newPasses) {
      const descriptor = pass.descriptor as {
        colorAttachments: { view: WebGPUTextureView }[];
      };
      expect(device.textureOfView(descriptor.colorAttachments[0]!.view)).toBe(nativeV2);
    }
    expect(isDestroyed(device, nativeV1)).toBe(false);
    resources.endWriteTracking();
    expect(isDestroyed(device, nativeV1)).toBe(true);
  });

  test('mipmaps:true 帧内全量写入后为新原生生成本帧 mip 链：不破坏帧状态机 / 旧原生提交后销毁', () => {
    const { fake, gpu } = setupDevice();
    const texture = gpu.createTexture({ label: 'mip-frame', width: 4, height: 4, format: 'RGBA8', mipmaps: true });
    const nativeV1 = lastTextureHandle(fake);
    const dataA = patternBytes(64, 1);
    gpu.writeTexture(texture, dataA);
    expect(queueKinds(fake)).toEqual(['writeTexture', 'submit']);

    const sampler = gpu.createSampler({});
    const layout = gpu.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: ['fragment'], kind: 'texture' },
        { binding: 1, visibility: ['fragment'], kind: 'sampler' },
      ],
    });
    const group = gpu.createBindGroup({
      layout,
      entries: [
        { binding: 0, texture },
        { binding: 1, sampler },
      ],
    });
    const pipeline = createSamplingPipeline(gpu, layout);
    const vertexBuffer = gpu.createBuffer({ size: 32, usage: ['vertex'] });
    const target = gpu.createRenderTarget({ width: 4, height: 4, colorFormat: 'RGBA8' });

    const encoder = gpu.beginFrame();
    const pass = encoder.beginPass({ targets: [target.id] });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.setVertexBuffer(0, vertexBuffer);
    pass.draw(2);
    const firstSet = passCallsFor(fake, pass, 'setBindGroup');
    expect(firstSet).toHaveLength(1);
    expect(nativeTextureOfBindGroup(fake, firstSet[0]!.args[1] as BindGroupHandle)).toBe(nativeV1);

    const dataB = patternBytes(64, 9);
    gpu.writeTexture(texture, dataB);
    expect(queueKinds(fake)).toEqual([
      'writeTexture',
      'submit',
      'writeTexture',
      'submit',
    ]);

    pass.draw(2);
    const setCalls = passCallsFor(fake, pass, 'setBindGroup');
    expect(setCalls).toHaveLength(2);
    const nativeV2 = nativeTextureOfBindGroup(fake, setCalls[1]!.args[1] as BindGroupHandle);
    expect(nativeV2).not.toBe(nativeV1);
    expect(nativeV2).toBe(lastTextureHandle(fake));

    encoder.endPass();
    expect(isDestroyed(fake, nativeV1)).toBe(false);
    gpu.submit(encoder);
    gpu.present();
    expect(isDestroyed(fake, nativeV1)).toBe(true);
    expect(isDestroyed(fake, nativeV2)).toBe(false);
    // 帧 mip 生成 submit 在帧 submit 之前（避免打乱 pending encoder）。
    expect(queueKinds(fake)).toEqual([
      'writeTexture',
      'submit',
      'writeTexture',
      'submit',
      'submit',
    ]);
  });
});

describe('WebGPU writeTexture 帧内 COW — 失败回滚与可重试（fake WebGPU，证据等级 1）', () => {
  test('新原生纹理创建失败：INTERNAL(cause) 保留旧原生与 shadow、不 retired，可重试成功', () => {
    const { device, resources } = setupResources();
    const texture = resources.createTexture({ label: 'fail-create', width: 2, height: 2, format: 'RGBA8' });
    const nativeV1 = lastTextureHandle(device);
    const dataA = patternBytes(16, 1);
    resources.writeTexture(texture, dataA);
    resources.beginWriteTracking();
    resources.getTextureView(texture);

    const cause = new Error('createTexture failed');
    device.failNext('texture', cause);
    const error = expectEngineError(
      () => resources.writeTexture(texture, patternBytes(16, 2)),
      'INTERNAL',
    );
    expect(error.cause).toBe(cause);
    expect(error.details).toEqual({ operation: 'createTexture' });
    expect(textureRecords(device, 'fail-create')).toHaveLength(1);
    expect(resources.getTextureInfo(texture).native).toBe(nativeV1);
    expect(writeTextureCalls(device)).toHaveLength(1);
    expect(device.destroyed).toEqual([]);

    const dataC = patternBytes(16, 5);
    resources.writeTexture(texture, dataC);
    expect(textureRecords(device, 'fail-create')).toHaveLength(2);
    const nativeV2 = lastTextureHandle(device);
    expect(resources.getTextureInfo(texture).native).toBe(nativeV2);
    const cowWrite = writeTextureCalls(device)[1];
    if (cowWrite?.kind !== 'writeTexture') throw new Error('missing COW writeTexture');
    expect(cowWrite.destination).toMatchObject({ texture: nativeV2 });
    expect(Array.from(cowWrite.data as Uint8Array)).toEqual(
      Array.from(flipRowsFull(dataC, 2, 2, 4)),
    );
    resources.endWriteTracking();
    expect(isDestroyed(device, nativeV1)).toBe(true);
    expect(isDestroyed(device, nativeV2)).toBe(false);
  });

  test('COW 重放 queue.writeTexture 失败：销毁新原生、保留旧原生与 shadow，后续重试合并正确', () => {
    const { device, resources } = setupResources();
    const texture = resources.createTexture({ label: 'fail-replay', width: 2, height: 2, format: 'RGBA8' });
    const nativeV1 = lastTextureHandle(device);
    const dataA = patternBytes(16, 1);
    resources.writeTexture(texture, dataA);
    resources.beginWriteTracking();
    resources.getTextureView(texture);

    const cause = new Error('replay upload failed');
    device.failNext('write-texture', cause);
    const failedWrite = patternBytes(16, 3);
    const error = expectEngineError(
      () => resources.writeTexture(texture, failedWrite),
      'INTERNAL',
    );
    expect(error.cause).toBe(cause);
    expect(error.details).toEqual({ operation: 'queue.writeTexture' });
    const createdAfterFailure = textureRecords(device, 'fail-replay');
    expect(createdAfterFailure).toHaveLength(2);
    const failedNative = createdAfterFailure[1]?.handle as WebGPUTexture;
    expect(isDestroyed(device, failedNative)).toBe(true);
    expect(isDestroyed(device, nativeV1)).toBe(false);
    expect(resources.getTextureInfo(texture).native).toBe(nativeV1);
    expect(writeTextureCalls(device)).toHaveLength(1);

    // 失败的写入不得污染 shadow：重试部分写入基于旧 shadow A 合并。
    const patch = new Uint8Array([77, 78, 79, 80]);
    resources.writeTexture(texture, patch, {
      originX: 1,
      originY: 1,
      width: 1,
      height: 1,
      bytesPerRow: 4,
    });
    const retryWrites = writeTextureCalls(device);
    expect(retryWrites).toHaveLength(2);
    const retryCall = retryWrites[1];
    if (retryCall?.kind !== 'writeTexture') throw new Error('missing retry writeTexture');
    const nativeV2 = lastTextureHandle(device);
    expect(nativeV2).not.toBe(nativeV1);
    expect(nativeV2).not.toBe(failedNative);
    expect(retryCall.destination).toMatchObject({ texture: nativeV2 });
    const expectedShadow = new Uint8Array(dataA);
    expectedShadow.set(patch, 12);
    expect(Array.from(retryCall.data as Uint8Array)).toEqual(
      Array.from(flipRowsFull(expectedShadow, 2, 2, 4)),
    );
    resources.endWriteTracking();
    expect(isDestroyed(device, nativeV1)).toBe(true);
    expect(isDestroyed(device, nativeV2)).toBe(false);
  });

  test('COW 中 mipmap 生成失败：销毁新原生、保留旧原生与 shadow、错误保留 stage/cause，可重试', () => {
    const { device, resources } = setupResources();
    const texture = resources.createTexture({
      label: 'fail-mip',
      width: 4,
      height: 4,
      format: 'RGBA8',
      mipmaps: true,
    });
    const nativeV1 = lastTextureHandle(device);
    const dataA = patternBytes(64, 1);
    resources.writeTexture(texture, dataA);
    resources.beginWriteTracking();
    resources.getTextureView(texture);

    const cause = new Error('mip submit failed');
    device.failNext('submit', cause);
    const dataB = patternBytes(64, 5);
    const error = expectEngineError(() => resources.writeTexture(texture, dataB), 'INTERNAL');
    expect(error.cause).toBe(cause);
    expect(error.details).toEqual({ operation: 'mipmap.generate', stage: 'submit' });
    const created = textureRecords(device, 'fail-mip');
    expect(created).toHaveLength(2);
    const failedNative = created[1]?.handle as WebGPUTexture;
    expect(isDestroyed(device, failedNative)).toBe(true);
    expect(isDestroyed(device, nativeV1)).toBe(false);
    expect(resources.getTextureInfo(texture).native).toBe(nativeV1);

    // 重试成功：新原生上传 dataB 并生成 mip 链。
    resources.writeTexture(texture, dataB);
    const records = textureRecords(device, 'fail-mip');
    expect(records).toHaveLength(3);
    const nativeV2 = records[2]?.handle as WebGPUTexture;
    expect(nativeV2).not.toBe(nativeV1);
    expect(nativeV2).not.toBe(failedNative);
    expect(resources.getTextureInfo(texture).native).toBe(nativeV2);
    expect(queueKinds(device).at(-1)).toBe('submit');
    const lastWrite = writeTextureCalls(device).at(-1);
    if (lastWrite?.kind !== 'writeTexture') throw new Error('missing writeTexture');
    expect(lastWrite.destination).toMatchObject({ texture: nativeV2, mipLevel: 0 });
    expect(Array.from(lastWrite.data as Uint8Array)).toEqual(
      Array.from(flipRowsFull(dataB, 4, 4, 4)),
    );
    resources.endWriteTracking();
    expect(isDestroyed(device, nativeV1)).toBe(true);
    expect(isDestroyed(device, nativeV2)).toBe(false);
  });

  test('帧内 COW 失败不破坏帧状态机：失败后旧原生继续可用、后续重试与 draw / submit 正常', () => {
    const { fake, gpu } = setupDevice();
    const texture = gpu.createTexture({ label: 'fail-frame', width: 2, height: 2, format: 'RGBA8' });
    const nativeV1 = lastTextureHandle(fake);
    gpu.writeTexture(texture, patternBytes(16, 1));
    const sampler = gpu.createSampler({});
    const layout = gpu.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: ['fragment'], kind: 'texture' },
        { binding: 1, visibility: ['fragment'], kind: 'sampler' },
      ],
    });
    const group = gpu.createBindGroup({
      layout,
      entries: [
        { binding: 0, texture },
        { binding: 1, sampler },
      ],
    });
    const pipeline = createSamplingPipeline(gpu, layout);
    const vertexBuffer = gpu.createBuffer({ size: 32, usage: ['vertex'] });
    const target = gpu.createRenderTarget({ width: 2, height: 2, colorFormat: 'RGBA8' });

    const encoder = gpu.beginFrame();
    const pass = encoder.beginPass({ targets: [target.id] });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.setVertexBuffer(0, vertexBuffer);
    pass.draw(2);
    expect(nativeTextureOfBindGroup(fake, passCallsFor(fake, pass, 'setBindGroup')[0]!.args[1] as BindGroupHandle)).toBe(nativeV1);

    const cause = new Error('cow create failed');
    fake.failNext('texture', cause);
    const err = expectEngineError(() => gpu.writeTexture(texture, patternBytes(16, 2)), 'INTERNAL');
    expect(err.cause).toBe(cause);

    // 失败后同一 Pass 继续 draw 仍绑定旧原生。
    pass.draw(2);
    const setCallsAfterFail = passCallsFor(fake, pass, 'setBindGroup');
    expect(setCallsAfterFail).toHaveLength(1);
    expect(nativeTextureOfBindGroup(fake, setCallsAfterFail[0]!.args[1] as BindGroupHandle)).toBe(nativeV1);

    // 重试成功：COW 新原生并在同一 Pass 的后续 draw 切换绑定。
    gpu.writeTexture(texture, patternBytes(16, 3));
    pass.draw(2);
    const setCalls = passCallsFor(fake, pass, 'setBindGroup');
    expect(setCalls).toHaveLength(2);
    const nativeV2 = nativeTextureOfBindGroup(fake, setCalls[1]!.args[1] as BindGroupHandle);
    expect(nativeV2).not.toBe(nativeV1);
    encoder.endPass();
    gpu.submit(encoder);
    gpu.present();
    expect(isDestroyed(fake, nativeV1)).toBe(true);
    expect(isDestroyed(fake, nativeV2)).toBe(false);
  });
});

describe('WebGPU writeTexture 帧内 COW — 帧生命周期、目标与 writeBuffer 共存（fake WebGPU，证据等级 1）', () => {
  test('abortFrame / 多帧语义：当前原生保留最新内容、旧 retired 销毁、后续帧不泄漏', () => {
    const { device, resources } = setupResources();
    const texture = resources.createTexture({ label: 'frames', width: 2, height: 2, format: 'RGBA8' });
    const native1 = lastTextureHandle(device);
    resources.writeTexture(texture, patternBytes(16, 1));

    // 帧 1：使用后写入 → COW 到 native2；abort 结束跟踪仍保留最新原生、销毁旧原生。
    resources.beginWriteTracking();
    resources.getTextureView(texture);
    resources.writeTexture(texture, patternBytes(16, 2));
    const native2 = lastTextureHandle(device);
    expect(native2).not.toBe(native1);
    resources.endWriteTracking();
    expect(isDestroyed(device, native1)).toBe(true);
    expect(isDestroyed(device, native2)).toBe(false);
    expect(resources.getTextureInfo(texture).native).toBe(native2);

    // abort 后帧外写入直接命中当前原生 native2。
    resources.writeTexture(texture, patternBytes(16, 3));
    expect(textureRecords(device, 'frames')).toHaveLength(2);
    const directCall = writeTextureCalls(device).at(-1);
    if (directCall?.kind !== 'writeTexture') throw new Error('missing direct write');
    expect(directCall.destination).toMatchObject({ texture: native2 });

    // 帧 2：再次使用后写入 → COW 到 native3，native2 retired 并销毁。
    resources.beginWriteTracking();
    resources.getTextureView(texture);
    resources.writeTexture(texture, patternBytes(16, 4));
    const native3 = lastTextureHandle(device);
    expect(native3).not.toBe(native2);
    resources.endWriteTracking();
    expect(isDestroyed(device, native2)).toBe(true);
    expect(isDestroyed(device, native3)).toBe(false);
    expect(isDestroyed(device, native1)).toBe(true);
    expect(destroyedTextureCount(device)).toBe(2);
    expect(resources.getTextureInfo(texture).native).toBe(native3);
    expect(resources.resourceCount).toBe(1);
  });

  test('destroy(texture) 清理当前原生 + retired 旧原生 + shadow，endWriteTracking 不重复销毁', () => {
    const { device, resources } = setupResources();
    const texture = resources.createTexture({ label: 'destroy', width: 2, height: 2, format: 'RGBA8' });
    const native1 = lastTextureHandle(device);
    resources.writeTexture(texture, patternBytes(16, 1));
    resources.beginWriteTracking();
    resources.getTextureView(texture);
    resources.writeTexture(texture, patternBytes(16, 2));
    const native2 = lastTextureHandle(device);
    expect(isDestroyed(device, native1)).toBe(false);
    expect(isDestroyed(device, native2)).toBe(false);

    resources.destroy(texture);
    expect(resources.hasResource(texture)).toBe(false);
    expect(resources.resourceCount).toBe(0);
    expect(isDestroyed(device, native2)).toBe(true);
    expect(isDestroyed(device, native1)).toBe(true);
    expect(destroyedTextureCount(device)).toBe(2);

    resources.endWriteTracking();
    expect(destroyedTextureCount(device)).toBe(2);
    expectEngineError(() => resources.writeTexture(texture, patternBytes(16, 3)), 'NOT_FOUND');
  });

  test('与 writeBuffer 帧内 COW 共存：共享 begin/endWriteTracking 生命周期，旧 Buffer / Texture 一并释放', () => {
    const { device, resources } = setupResources();
    const buffer = resources.createBuffer({ label: 'buf', size: 8, usage: ['uniform'] });
    const texture = resources.createTexture({ label: 'tex', width: 2, height: 2, format: 'RGBA8' });
    const bufferV1 = resources.getBufferInfo(buffer).native;
    const textureV1 = lastTextureHandle(device);
    resources.writeBuffer(buffer, new Uint8Array([1, 1, 1, 1]), 0);
    resources.writeTexture(texture, patternBytes(16, 1));

    resources.beginWriteTracking();
    // 通过公开解析入口标记两者在本帧被使用。
    expect(resources.getBufferInfo(buffer).native).toBe(bufferV1);
    resources.getTextureView(texture);
    resources.writeBuffer(buffer, new Uint8Array([2, 2, 2, 2]), 0);
    resources.writeTexture(texture, patternBytes(16, 2));

    const bufferV2 = resources.getBufferInfo(buffer).native;
    const textureV2 = lastTextureHandle(device);
    expect(bufferV2).not.toBe(bufferV1);
    expect(textureV2).not.toBe(textureV1);
    expect(device.destroyed).toEqual([]);
    resources.endWriteTracking();
    expect(
      device.destroyed.some((entry) => entry.kind === 'buffer' && entry.handle === bufferV1),
    ).toBe(true);
    expect(isDestroyed(device, textureV1)).toBe(true);
    expect(device.destroyed.some((entry) => entry.kind === 'buffer' && entry.handle === bufferV2)).toBe(false);
    expect(isDestroyed(device, textureV2)).toBe(false);
    expect(resources.resourceCount).toBe(2);
  });

  test('RenderTarget colorTexture：帧内使用前写入直接生效；作为附件 / 采样使用后再次写入显式 INVALID_STATE', () => {
    const { fake, gpu } = setupDevice();
    const target = gpu.createRenderTarget({ label: 'rt', width: 4, height: 4, colorFormat: 'RGBA8' });
    const colorTexture = target.colorTexture;
    if (colorTexture === null) throw new Error('expected colorTexture');
    const createdColorTexture = fake.createdOf('texture')[0];
    if (createdColorTexture === undefined) throw new Error('missing target color texture');
    const colorNative = createdColorTexture.handle as WebGPUTexture;

    const encoder = gpu.beginFrame();
    // 目标尚未被任何 Pass / draw 使用：直接写入当前原生（不 COW）。
    gpu.writeTexture(colorTexture, new Uint8Array(4 * 4 * 4));
    expect(fake.createdOf('texture')).toHaveLength(1);
    const directWrite = writeTextureCalls(fake)[0];
    if (directWrite?.kind !== 'writeTexture') throw new Error('missing direct writeTexture');
    expect(directWrite.destination).toMatchObject({ texture: colorNative });
    expect(writeTextureCalls(fake)).toHaveLength(1);

    // 开始 Pass 作为附件使用：buildRenderPassDescriptor 获取视图并标记已使用。
    const pass = encoder.beginPass({ targets: [target.id], clearColor: [0, 0, 0, 1] });
    const createdBefore = fake.createdOf('texture').length;
    const error = expectEngineError(
      () => gpu.writeTexture(colorTexture, new Uint8Array(4 * 4 * 4)),
      'INVALID_STATE',
    );
    expect(error.message).toContain('RenderTarget');
    expect(error.hint).toBeTruthy();
    expect(fake.createdOf('texture')).toHaveLength(createdBefore);
    expect(writeTextureCalls(fake)).toHaveLength(1);

    // 显式错误不破坏帧状态机：Pass 正常结束、提交、下一帧继续。
    pass.setViewport(0, 0, 4, 4);
    encoder.endPass();
    gpu.submit(encoder);
    gpu.present();
  });

  test('RenderTarget colorTexture 被 BindGroup 采样使用后 writeTexture 同样显式 INVALID_STATE（不静默错误）', () => {
    const { fake, gpu } = setupDevice();
    const sampled = gpu.createRenderTarget({ width: 4, height: 4, colorFormat: 'RGBA8' });
    const sampler = gpu.createSampler({});
    const texture = sampled.colorTexture;
    if (texture === null) throw new Error('expected colorTexture');
    const layout = gpu.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: ['fragment'], kind: 'texture' },
        { binding: 1, visibility: ['fragment'], kind: 'sampler' },
      ],
    });
    const group = gpu.createBindGroup({
      layout,
      entries: [
        { binding: 0, texture },
        { binding: 1, sampler },
      ],
    });
    const pipeline = createSamplingPipeline(gpu, layout);
    const vertexBuffer = gpu.createBuffer({ size: 32, usage: ['vertex'] });
    const drawTarget = gpu.createRenderTarget({ width: 4, height: 4, colorFormat: 'RGBA8' });

    const encoder = gpu.beginFrame();
    const pass = encoder.beginPass({ targets: [drawTarget.id] });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.setVertexBuffer(0, vertexBuffer);
    pass.draw(2);
    const createdBefore = fake.createdOf('texture').length;
    const error = expectEngineError(() => gpu.writeTexture(texture, new Uint8Array(4 * 4 * 4)), 'INVALID_STATE');
    expect(error.message).toContain('RenderTarget');
    expect(fake.createdOf('texture')).toHaveLength(createdBefore);
    encoder.endPass();
    gpu.abortFrame(encoder);
  });

  test('WebGPUDevice 端到端：同帧两次 draw 绑定新旧原生，提交前旧原生存活、提交后销毁，下一帧复用新原生', () => {
    const { fake, gpu } = setupDevice();
    const texture = gpu.createTexture({ label: 'e2e', width: 4, height: 2, format: 'RGBA8' });
    const nativeV1 = lastTextureHandle(fake);
    const dataA = patternBytes(32, 1);
    gpu.writeTexture(texture, dataA);

    const sampler = gpu.createSampler({});
    const layout = gpu.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: ['fragment'], kind: 'texture' },
        { binding: 1, visibility: ['fragment'], kind: 'sampler' },
      ],
    });
    const group = gpu.createBindGroup({
      layout,
      entries: [
        { binding: 0, texture },
        { binding: 1, sampler },
      ],
    });
    const pipeline = createSamplingPipeline(gpu, layout);
    const vertexBuffer = gpu.createBuffer({ size: 32, usage: ['vertex'] });
    const target = gpu.createRenderTarget({ width: 4, height: 2, colorFormat: 'RGBA8' });

    const encoder = gpu.beginFrame();
    const pass = encoder.beginPass({ targets: [target.id], clearColor: [0, 0, 0, 1] });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.setVertexBuffer(0, vertexBuffer);
    pass.draw(2);

    const firstSetCalls = passCallsFor(fake, pass, 'setBindGroup');
    expect(firstSetCalls).toHaveLength(1);
    const firstNativeGroup = firstSetCalls[0]!.args[1] as BindGroupHandle;
    expect(nativeTextureOfBindGroup(fake, firstNativeGroup)).toBe(nativeV1);

    const dataB = patternBytes(32, 15);
    gpu.writeTexture(texture, dataB);
    const cowTextures = textureRecords(fake, 'e2e');
    expect(cowTextures).toHaveLength(2);
    const nativeV2 = cowTextures[1]?.handle as WebGPUTexture;
    expect(nativeV2).not.toBe(nativeV1);
    expect(cowTextures[1]?.descriptor).toEqual(cowTextures[0]?.descriptor);

    // 同一 Pass 后续 draw 触发 BindGroup 按新视图重建并原生 setBindGroup。
    pass.draw(2);
    const setCalls = passCallsFor(fake, pass, 'setBindGroup');
    expect(setCalls).toHaveLength(2);
    const secondNativeGroup = setCalls[1]!.args[1] as BindGroupHandle;
    expect(secondNativeGroup).not.toBe(firstNativeGroup);
    expect(nativeTextureOfBindGroup(fake, firstNativeGroup)).toBe(nativeV1);
    expect(nativeTextureOfBindGroup(fake, secondNativeGroup)).toBe(nativeV2);
    expect(fake.createdOf('bind-group')).toHaveLength(2);
    const nativePass = nativePassOf(pass);
    const firstDrawIndex = fake.renderPassCalls.findIndex(
      (call) => call.pass === nativePass && call.method === 'draw',
    );
    const secondBindGroupIndex = fake.renderPassCalls.findIndex(
      (call) =>
        call.pass === nativePass &&
        call.method === 'setBindGroup' &&
        call.args[1] === secondNativeGroup,
    );
    expect(firstDrawIndex).toBeGreaterThanOrEqual(0);
    expect(secondBindGroupIndex).toBeGreaterThan(firstDrawIndex);
    expect(textureRecords(fake, 'e2e')).toHaveLength(2);

    expect(isDestroyed(fake, nativeV1)).toBe(false);
    encoder.endPass();
    gpu.submit(encoder);
    gpu.present();
    expect(isDestroyed(fake, nativeV1)).toBe(true);
    expect(isDestroyed(fake, nativeV2)).toBe(false);

    // 下一帧继续使用新原生，不产生额外纹理 / BindGroup 重建。
    const encoder2 = gpu.beginFrame();
    const pass2 = encoder2.beginPass({ targets: [target.id], clearColor: [0, 0, 0, 1] });
    pass2.setPipeline(pipeline);
    pass2.setBindGroup(0, group);
    pass2.setVertexBuffer(0, vertexBuffer);
    pass2.draw(2);
    const setCalls2 = passCallsFor(fake, pass2, 'setBindGroup');
    expect(setCalls2).toHaveLength(1);
    expect(nativeTextureOfBindGroup(fake, setCalls2[0]!.args[1] as BindGroupHandle)).toBe(nativeV2);
    expect(textureRecords(fake, 'e2e')).toHaveLength(2);
    expect(fake.createdOf('bind-group')).toHaveLength(2);
    encoder2.endPass();
    gpu.abortFrame(encoder2);
    expect(isDestroyed(fake, nativeV2)).toBe(false);
  });

  test('WebGPUDevice abortFrame 后当前原生保留最新写入，旧 retired 在 abort 时销毁，后续帧绑定新原生', () => {
    const { fake, gpu } = setupDevice();
    const texture = gpu.createTexture({ label: 'abort-e2e', width: 2, height: 2, format: 'RGBA8' });
    const nativeV1 = lastTextureHandle(fake);
    gpu.writeTexture(texture, patternBytes(16, 1));
    const sampler = gpu.createSampler({});
    const layout = gpu.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: ['fragment'], kind: 'texture' },
        { binding: 1, visibility: ['fragment'], kind: 'sampler' },
      ],
    });
    const group = gpu.createBindGroup({
      layout,
      entries: [
        { binding: 0, texture },
        { binding: 1, sampler },
      ],
    });
    const pipeline = createSamplingPipeline(gpu, layout);
    const vertexBuffer = gpu.createBuffer({ size: 32, usage: ['vertex'] });
    const target = gpu.createRenderTarget({ width: 2, height: 2, colorFormat: 'RGBA8' });

    const encoder = gpu.beginFrame();
    const pass = encoder.beginPass({ targets: [target.id] });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.setVertexBuffer(0, vertexBuffer);
    pass.draw(2);
    gpu.writeTexture(texture, patternBytes(16, 5));
    const nativeV2 = lastTextureHandle(fake);
    expect(nativeV2).not.toBe(nativeV1);
    expect(isDestroyed(fake, nativeV1)).toBe(false);
    pass.draw(2);
    encoder.endPass();
    gpu.abortFrame(encoder);
    expect(isDestroyed(fake, nativeV1)).toBe(true);
    expect(isDestroyed(fake, nativeV2)).toBe(false);
    // abort 不提交帧 encoder（只可能有此前 mipmap 生成 submit；本用例无 mipmap）。
    expect(fake.queueCalls.some((call) => call.kind === 'submit')).toBe(false);

    const encoder2 = gpu.beginFrame();
    const pass2 = encoder2.beginPass({ targets: [target.id] });
    pass2.setPipeline(pipeline);
    pass2.setBindGroup(0, group);
    pass2.setVertexBuffer(0, vertexBuffer);
    pass2.draw(2);
    const setCalls2 = passCallsFor(fake, pass2, 'setBindGroup');
    expect(setCalls2).toHaveLength(1);
    expect(nativeTextureOfBindGroup(fake, setCalls2[0]!.args[1] as BindGroupHandle)).toBe(nativeV2);
    encoder2.endPass();
    gpu.submit(encoder2);
    gpu.present();
    expect(isDestroyed(fake, nativeV2)).toBe(false);
  });
});
