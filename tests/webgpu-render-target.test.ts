/**
 * G4b-2a — WebGPU RenderTarget 与屏幕目标测试（ADR-0018 / ADR-0017）。
 *
 * 证据等级：**1（fake WebGPU）**。验证颜色 / 深度附件创建映射、usage、视图、能力门控
 * （RGBA16F / MSAA）、colorTexture 稳定句柄与归属、resize 原子替换 / 失败回滚、destroy
 * 清理、屏幕目标动态尺寸与 provider 缓存；不证明真实 WebGPU 交换链 / 驱动校验（等级 2+）。
 */

import { describe, expect, test } from 'bun:test';

import { EngineError } from '@ventogame/core';

import {
  WebGPUDevice,
  WebGPUTextureUsage,
  type BindGroupLayoutHandle,
  type TextureHandle,
  type WebGPUDeviceOptions,
} from '../packages/graphics/src/index';
import {
  FakeWebGPUDevice,
  FakeWebGPUScreenProvider,
  type FakeWebGPUCreatedRecord,
} from './fixtures/webgpu-fake-device';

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

function setup(
  screenOptions: ConstructorParameters<typeof FakeWebGPUScreenProvider>[0] = {},
  deviceOptions: Omit<WebGPUDeviceOptions, 'screen'> = {},
): {
  fake: FakeWebGPUDevice;
  screen: FakeWebGPUScreenProvider;
  gpu: WebGPUDevice;
} {
  const fake = new FakeWebGPUDevice();
  const screen = new FakeWebGPUScreenProvider({ device: fake, ...screenOptions });
  const gpu = new WebGPUDevice(fake, { screen, ...deviceOptions });
  return { fake, screen, gpu };
}

interface TextureDescriptorSnapshot {
  readonly size: { readonly width: number; readonly height: number; readonly depthOrArrayLayers: number };
  readonly format: string;
  readonly usage: number;
  readonly mipLevelCount: number;
  readonly sampleCount: number;
  readonly dimension: string;
  readonly label?: string;
}

function textureRecords(fake: FakeWebGPUDevice): readonly FakeWebGPUCreatedRecord[] {
  return fake.createdOf('texture');
}

function descriptorOf(record: FakeWebGPUCreatedRecord | undefined): TextureDescriptorSnapshot {
  if (record === undefined) throw new Error('missing texture creation record');
  return record.descriptor as TextureDescriptorSnapshot;
}

function createSamplingLayout(gpu: WebGPUDevice): BindGroupLayoutHandle {
  return gpu.createBindGroupLayout({
    entries: [{ binding: 0, visibility: ['fragment'], kind: 'texture' }],
  });
}

describe('G4b-2a — 离屏 RenderTarget 创建映射（fake WebGPU，证据等级 1）', () => {
  test('createRenderTarget 颜色附件：size / format / usage / mip / sampleCount / 2d，并预创建视图', () => {
    const { fake, gpu } = setup();
    const target = gpu.createRenderTarget({
      label: 'off',
      width: 16,
      height: 8,
      colorFormat: 'RGBA8',
    });

    expect(target.isScreen).toBe(false);
    expect(target.width).toBe(16);
    expect(target.height).toBe(8);
    expect(target.colorFormat).toBe('RGBA8');
    expect(target.depthFormat).toBeNull();
    expect(target.sampleCount).toBe(1);
    expect(target.mipmaps).toBe(false);
    expect(target.filter).toBe('linear');
    expect(target.wrap).toBe('clamp-to-edge');
    expect(target.destroyed).toBe(false);
    expect(target.estimatedBytes).toBe(16 * 8 * 4);
    expect(target.colorTexture).not.toBeNull();
    expect(typeof target.colorTexture).toBe('number');
    expect(gpu.ownsRenderTarget(target)).toBe(true);

    const textures = textureRecords(fake);
    expect(textures).toHaveLength(1);
    const color = descriptorOf(textures[0]);
    expect(color).toEqual({
      label: 'off:color',
      size: { width: 16, height: 8, depthOrArrayLayers: 1 },
      format: 'rgba8unorm',
      usage:
        WebGPUTextureUsage.RENDER_ATTACHMENT |
        WebGPUTextureUsage.TEXTURE_BINDING |
        WebGPUTextureUsage.COPY_SRC |
        WebGPUTextureUsage.COPY_DST,
      mipLevelCount: 1,
      sampleCount: 1,
      dimension: '2d',
    });
    const views = fake.createdOf('texture-view');
    expect(views).toHaveLength(1);
    expect(views[0]?.descriptor).toEqual({});
  });

  test('颜色格式映射（R8 / RG8 / RGBA8 / RGBA16F 在 caps.floatRenderTarget=true）与 mipmaps 语义', () => {
    const { fake, gpu } = setup({}, { caps: { floatRenderTarget: true } });
    const r8 = gpu.createRenderTarget({ width: 4, height: 4, colorFormat: 'R8' });
    const rg8 = gpu.createRenderTarget({ width: 4, height: 4, colorFormat: 'RG8' });
    const rgba16f = gpu.createRenderTarget({
      width: 16,
      height: 8,
      colorFormat: 'RGBA16F',
      mipmaps: true,
    });
    expect(r8.colorFormat).toBe('R8');
    expect(rg8.colorFormat).toBe('RG8');
    expect(rgba16f.colorFormat).toBe('RGBA16F');
    expect(rgba16f.mipmaps).toBe(true);

    const textures = textureRecords(fake).map(descriptorOf);
    expect(textures[0]?.format).toBe('r8unorm');
    expect(textures[1]?.format).toBe('rg8unorm');
    expect(textures[2]?.format).toBe('rgba16float');
    expect(textures[2]?.mipLevelCount).toBe(5); // floor(log2(16)) + 1
    // 无 label 时 descriptors 不写 label。
    expect(Object.prototype.hasOwnProperty.call(textures[0] ?? {}, 'label')).toBe(false);
    expect(textures[0]?.mipLevelCount).toBe(1);
  });

  test('深度 / 模板附件：格式映射、仅 RENDER_ATTACHMENT、与颜色同 sampleCount，独立视图', () => {
    const { fake, gpu } = setup();
    const d16 = gpu.createRenderTarget({
      width: 8,
      height: 8,
      colorFormat: 'RGBA8',
      depthFormat: 'Depth16',
    });
    const d24 = gpu.createRenderTarget({
      width: 8,
      height: 8,
      colorFormat: 'RGBA8',
      depthFormat: 'Depth24',
    });
    const d24s8 = gpu.createRenderTarget({
      width: 8,
      height: 8,
      colorFormat: 'RGBA8',
      depthFormat: 'Depth24Stencil8',
    });
    expect(d16.depthFormat).toBe('Depth16');
    expect(d24.depthFormat).toBe('Depth24');
    expect(d24s8.depthFormat).toBe('Depth24Stencil8');
    // 每个目标：1 颜色 + 1 深度纹理，2 个视图。
    expect(textureRecords(fake)).toHaveLength(6);
    expect(fake.createdOf('texture-view')).toHaveLength(6);
    const depths = textureRecords(fake).filter((_record, index) => index % 2 === 1).map(descriptorOf);
    expect(depths.map((desc) => desc.format)).toEqual([
      'depth16unorm',
      'depth24plus',
      'depth24plus-stencil8',
    ]);
    for (const desc of depths) {
      expect(desc.usage).toBe(WebGPUTextureUsage.RENDER_ATTACHMENT);
      expect(desc.mipLevelCount).toBe(1);
      expect(desc.sampleCount).toBe(1);
      expect(desc.dimension).toBe('2d');
    }
    expect(d16.estimatedBytes).toBe(8 * 8 * 4 + 8 * 8 * 2);
    expect(d24.estimatedBytes).toBe(8 * 8 * 4 + 8 * 8 * 4);
    expect(d24s8.estimatedBytes).toBe(8 * 8 * 4 + 8 * 8 * 4);
  });

  test('colorTexture 可作为采样纹理创建 BindGroup（textureView 为颜色视图），也可作为 writeTexture 目标', () => {
    const { fake, gpu } = setup();
    const target = gpu.createRenderTarget({
      label: 'off',
      width: 4,
      height: 4,
      colorFormat: 'RGBA8',
    });
    const colorTexture = target.colorTexture;
    if (colorTexture === null) throw new Error('expected colorTexture');
    const layout = createSamplingLayout(gpu);
    const group = gpu.createBindGroup({
      label: 'sample-target',
      layout,
      entries: [{ binding: 0, texture: colorTexture }],
    });
    const groupRecord = fake.lastCreated('bind-group');
    const colorView = fake.createdOf('texture-view')[0]?.handle;
    expect(groupRecord?.descriptor).toEqual({
      label: 'sample-target',
      layout: fake.lastCreated('bind-group-layout')?.handle,
      entries: [{ binding: 0, resource: { textureView: colorView } }],
    });
    expect(typeof group).toBe('number');

    const data = new Uint8Array(4 * 4 * 4);
    gpu.writeTexture(colorTexture, data);
    const writeCalls = fake.queueCalls.filter((call) => call.kind === 'writeTexture');
    expect(writeCalls).toHaveLength(1);
    const write = writeCalls[0];
    if (write === undefined || write.kind !== 'writeTexture') throw new Error('missing writeTexture');
    expect(write.destination).toMatchObject({ texture: fake.createdOf('texture')[0]?.handle });
    expect(write.size).toEqual({ width: 4, height: 4, depthOrArrayLayers: 1 });
  });

  test('createRenderTarget 校验：isScreen:true 拒绝、尺寸 / 格式 / 采样 / filter / wrap / 上限，失败不创建资源', () => {
    const { fake, gpu } = setup();
    const error = expectEngineError(
      () =>
        gpu.createRenderTarget({
          width: 8,
          height: 8,
          colorFormat: 'RGBA8',
          isScreen: true,
        }),
      'INVALID_ARGUMENT',
    );
    expect(error.hint).toContain('getScreenRenderTarget');

    const invalidCases: (() => unknown)[] = [
      () => gpu.createRenderTarget({ width: 0, height: 8, colorFormat: 'RGBA8' }),
      () => gpu.createRenderTarget({ width: 8, height: -1, colorFormat: 'RGBA8' }),
      () => gpu.createRenderTarget({ width: 8.5, height: 8, colorFormat: 'RGBA8' }),
      () => gpu.createRenderTarget({ width: 8, height: 8, colorFormat: 'NOPE' as never }),
      () =>
        gpu.createRenderTarget({
          width: 8,
          height: 8,
          colorFormat: 'RGBA8',
          depthFormat: 'Depth999' as never,
        }),
      () =>
        gpu.createRenderTarget({
          width: 8,
          height: 8,
          colorFormat: 'RGBA8',
          sampleCount: 3 as never,
        }),
      () =>
        gpu.createRenderTarget({
          width: 8,
          height: 8,
          colorFormat: 'RGBA8',
          filter: 'cubic' as never,
        }),
      () =>
        gpu.createRenderTarget({
          width: 8,
          height: 8,
          colorFormat: 'RGBA8',
          wrap: 'mirror' as never,
        }),
      () => gpu.createRenderTarget({ width: 8193, height: 8, colorFormat: 'RGBA8' }),
    ];
    for (const action of invalidCases) {
      expectEngineError(action, 'INVALID_ARGUMENT');
    }
    expect(fake.created).toHaveLength(0);
  });

  test('RGBA16F 默认 caps 被拒 CAPABILITY_UNAVAILABLE（details.required）；caps.floatRenderTarget=true 允许', () => {
    const { fake, gpu } = setup();
    const error = expectEngineError(
      () => gpu.createRenderTarget({ width: 8, height: 8, colorFormat: 'RGBA16F' }),
      'CAPABILITY_UNAVAILABLE',
    );
    expect(error.details?.required).toBe('floatRenderTarget');
    expect(fake.created).toHaveLength(0);

    const { fake: fake2, gpu: gpu2 } = setup({}, { caps: { floatRenderTarget: true } });
    const target = gpu2.createRenderTarget({
      width: 8,
      height: 8,
      colorFormat: 'RGBA16F',
    });
    expect(target.colorFormat).toBe('RGBA16F');
    expect(descriptorOf(textureRecords(fake2)[0]).format).toBe('rgba16float');
    expect(target.colorTexture).not.toBeNull();
  });

  test('sampleCount 门控：L0 默认拒绝 >1；caps.msaa=4 仅允许 4x 且要求 mipmaps=false；MSAA colorTexture=null', () => {
    const { fake, gpu } = setup();
    for (const sampleCount of [2, 4] as const) {
      const error = expectEngineError(
        () =>
          gpu.createRenderTarget({
            width: 8,
            height: 8,
            colorFormat: 'RGBA8',
            sampleCount,
          }),
        'CAPABILITY_UNAVAILABLE',
      );
      expect(error.details?.requested).toBe(sampleCount);
      expect(error.details?.available).toBe(1);
    }
    expect(fake.created).toHaveLength(0);

    const { fake: fake2, gpu: gpu2 } = setup({}, { caps: { msaa: 4 } });
    // WebGPU 规范合法 sampleCount 只有 1 / 4：2x 即使 caps.msaa=4 也不合法。
    const err2 = expectEngineError(
      () =>
        gpu2.createRenderTarget({
          width: 8,
          height: 8,
          colorFormat: 'RGBA8',
          sampleCount: 2,
        }),
      'CAPABILITY_UNAVAILABLE',
    );
    expect(err2.details?.requested).toBe(2);
    expect(fake2.created).toHaveLength(0);

    const mipError = expectEngineError(
      () =>
        gpu2.createRenderTarget({
          width: 8,
          height: 8,
          colorFormat: 'RGBA8',
          sampleCount: 4,
          mipmaps: true,
        }),
      'INVALID_ARGUMENT',
    );
    expect(mipError.hint).toContain('mipmaps');
    expect(fake2.created).toHaveLength(0);

    const msaa = gpu2.createRenderTarget({
      label: 'msaa',
      width: 8,
      height: 8,
      colorFormat: 'RGBA8',
      depthFormat: 'Depth24',
      sampleCount: 4,
    });
    expect(msaa.sampleCount).toBe(4);
    expect(msaa.colorTexture).toBeNull();
    expect(msaa.estimatedBytes).toBe(8 * 8 * 4 * 4 + 8 * 8 * 4 * 4);
    const textures = textureRecords(fake2).map(descriptorOf);
    expect(textures).toHaveLength(2);
    expect(textures[0]?.sampleCount).toBe(4);
    expect(textures[1]?.sampleCount).toBe(4);
  });

  test('创建失败清理：view 失败销毁已创建颜色纹理；深度纹理创建失败销毁颜色纹理与视图；不泄漏句柄', () => {
    // 1. 颜色纹理创建成功、createView 失败：清理颜色纹理原生对象，不登记目标。
    const { fake, gpu } = setup();
    const error = new Error('view failed');
    fake.failNext('texture-view', error);
    const err = expectEngineError(
      () => gpu.createRenderTarget({ width: 8, height: 8, colorFormat: 'RGBA8' }),
      'INTERNAL',
    );
    expect(err.cause).toBe(error);
    expect(textureRecords(fake)).toHaveLength(1);
    expect(fake.destroyed).toHaveLength(1);
    expect(fake.destroyed[0]?.id).toBe(textureRecords(fake)[0]?.id);
    expect(fake.destroyed[0]?.kind).toBe('texture');
    // 失败后目标未登记，ownsRenderTarget 无法为 true；下次创建正常。
    const created = gpu.createRenderTarget({ width: 8, height: 8, colorFormat: 'RGBA8' });
    expect(gpu.ownsRenderTarget(created)).toBe(true);

    // 2. 颜色纹理 + 视图成功、深度纹理创建失败：清理颜色纹理，目标未登记。
    const { fake: fake2, gpu: gpu2 } = setup();
    let textureCalls = 0;
    const originalCreateTexture = fake2.createTexture.bind(fake2);
    fake2.createTexture = (descriptor) => {
      textureCalls += 1;
      if (textureCalls === 2) {
        throw new Error('depth texture failed');
      }
      return originalCreateTexture(descriptor);
    };
    const err2 = expectEngineError(
      () =>
        gpu2.createRenderTarget({
          width: 8,
          height: 8,
          colorFormat: 'RGBA8',
          depthFormat: 'Depth24',
        }),
      'INTERNAL',
    );
    expect(err2.cause).toBeInstanceOf(Error);
    expect(textureRecords(fake2)).toHaveLength(1);
    expect(fake2.destroyed).toHaveLength(1);
    expect(fake2.destroyed[0]?.id).toBe(textureRecords(fake2)[0]?.id);
    // 恢复 createTexture 后正常创建。
    fake2.createTexture = originalCreateTexture;
    const created2 = gpu2.createRenderTarget({
      width: 8,
      height: 8,
      colorFormat: 'RGBA8',
      depthFormat: 'Depth24',
    });
    expect(gpu2.ownsRenderTarget(created2)).toBe(true);
  });

  test('colorTexture 归属：device.destroy(colorTexture) → INVALID_ARGUMENT（ADR-0018 hint），目标仍可用', () => {
    const { fake, gpu } = setup();
    const target = gpu.createRenderTarget({ width: 8, height: 8, colorFormat: 'RGBA8' });
    const colorTexture = target.colorTexture;
    if (colorTexture === null) throw new Error('expected colorTexture');
    const error = expectEngineError(
      () => gpu.destroy(colorTexture),
      'INVALID_ARGUMENT',
    );
    expect(error.hint).toContain('RenderTarget.destroy()');
    expect(error.hint).toContain('ADR-0018');
    expect(fake.destroyed).toHaveLength(0);
    // 目标仍可 resize / 使用。
    target.resize(16, 16);
    expect(target.width).toBe(16);
    expect(target.colorTexture).toBe(colorTexture);
  });
});

describe('G4b-2a — RenderTarget resize / destroy 生命周期（fake WebGPU，证据等级 1）', () => {
  test('resize 原子替换：句柄 id 不变、新建颜色 / 深度纹理与视图、旧原生纹理 destroy、元数据更新', () => {
    const { fake, gpu } = setup();
    const target = gpu.createRenderTarget({
      label: 'off',
      width: 8,
      height: 8,
      colorFormat: 'RGBA8',
      depthFormat: 'Depth24',
    });
    const oldHandle = target.colorTexture;
    if (oldHandle === null) throw new Error('expected colorTexture');
    const oldTextures = textureRecords(fake).slice();
    const oldViews = fake.createdOf('texture-view').slice();
    expect(oldTextures).toHaveLength(2);
    expect(oldViews).toHaveLength(2);
    expect(target.estimatedBytes).toBe(8 * 8 * 4 + 8 * 8 * 4);

    target.resize(32, 16);
    expect(target.width).toBe(32);
    expect(target.height).toBe(16);
    expect(target.colorTexture).toBe(oldHandle);
    expect(target.estimatedBytes).toBe(32 * 16 * 4 + 32 * 16 * 4);
    expect(target.destroyed).toBe(false);

    const allTextures = textureRecords(fake);
    expect(allTextures).toHaveLength(4);
    const newTextures = allTextures.slice(2);
    expect(newTextures.map((record) => descriptorOf(record).size)).toEqual([
      { width: 32, height: 16, depthOrArrayLayers: 1 },
      { width: 32, height: 16, depthOrArrayLayers: 1 },
    ]);
    expect(newTextures[0]?.descriptor).toMatchObject({
      label: 'off:color',
      format: 'rgba8unorm',
    });
    expect(newTextures[1]?.descriptor).toMatchObject({
      label: 'off:depth',
      format: 'depth24plus',
    });
    expect(fake.createdOf('texture-view')).toHaveLength(4);
    // 旧原生颜色与深度纹理各 destroy 一次；新纹理未 destroy。
    expect(fake.destroyed.map((record) => record.id).sort((a, b) => a - b)).toEqual(
      oldTextures.map((record) => record.id).sort((a, b) => a - b),
    );

    // 句柄仍可用于 writeTexture，并且使用新尺寸 / 新原生纹理。
    const data = new Uint8Array(32 * 16 * 4);
    gpu.writeTexture(oldHandle, data);
    const writeCalls = fake.queueCalls.filter((call) => call.kind === 'writeTexture');
    expect(writeCalls).toHaveLength(1);
    const write = writeCalls[0];
    if (write === undefined || write.kind !== 'writeTexture') throw new Error('missing writeTexture');
    expect(write.destination).toMatchObject({ texture: newTextures[0]?.handle });
    expect(write.size).toEqual({ width: 32, height: 16, depthOrArrayLayers: 1 });
  });

  test('resize 后新创建的 BindGroup 使用新颜色视图（旧 BindGroup 在 draw 时重建，见 draw 测试）', () => {
    const { fake, gpu } = setup();
    const target = gpu.createRenderTarget({ width: 8, height: 8, colorFormat: 'RGBA8' });
    const colorTexture = target.colorTexture;
    if (colorTexture === null) throw new Error('expected colorTexture');
    const layout = createSamplingLayout(gpu);
    gpu.createBindGroup({
      layout,
      entries: [{ binding: 0, texture: colorTexture }],
    });
    const firstGroupDescriptor = fake.createdOf('bind-group')[0]?.descriptor as {
      entries: { resource: { textureView: unknown } }[];
    };
    const firstView = firstGroupDescriptor.entries[0]?.resource.textureView;
    expect(firstView).toBe(fake.createdOf('texture-view')[0]?.handle);

    target.resize(16, 16);
    gpu.createBindGroup({
      layout,
      entries: [{ binding: 0, texture: colorTexture }],
    });
    const secondGroupDescriptor = fake.createdOf('bind-group')[1]?.descriptor as {
      entries: { resource: { textureView: unknown } }[];
    };
    const newView = secondGroupDescriptor.entries[0]?.resource.textureView;
    expect(newView).toBe(fake.createdOf('texture-view')[1]?.handle);
    expect(newView).not.toBe(firstView);
  });

  test('resize 失败（视图创建失败）回滚：新颜色纹理被清理、旧尺寸 / 旧原生纹理 / 视图 / 句柄保持可用', () => {
    const { fake, gpu } = setup();
    const target = gpu.createRenderTarget({
      width: 8,
      height: 8,
      colorFormat: 'RGBA8',
      depthFormat: 'Depth24',
    });
    const handle = target.colorTexture;
    if (handle === null) throw new Error('expected colorTexture');
    const oldTextures = textureRecords(fake).slice();
    const oldViews = fake.createdOf('texture-view').slice();
    const destroyedBefore = fake.destroyed.length;

    const error = new Error('resize view failed');
    // 顺序：新颜色纹理 → 新颜色视图（这里失败）→ 清理新颜色纹理。
    fake.failNext('texture-view', error);
    const err = expectEngineError(() => target.resize(32, 16), 'INTERNAL');
    expect(err.cause).toBe(error);

    expect(target.width).toBe(8);
    expect(target.height).toBe(8);
    expect(target.colorTexture).toBe(handle);
    expect(target.destroyed).toBe(false);
    // 新颜色纹理已创建并立即 destroy；旧颜色 / 深度纹理未被 destroy。
    expect(textureRecords(fake)).toHaveLength(3);
    const failedNew = textureRecords(fake)[2];
    expect(fake.destroyed.slice(destroyedBefore)).toHaveLength(1);
    expect(fake.destroyed[destroyedBefore]?.id).toBe(failedNew?.id);
    expect(fake.createdOf('texture-view')).toHaveLength(oldViews.length);
    // 旧句柄仍可 writeTexture（旧尺寸）。
    gpu.writeTexture(handle, new Uint8Array(8 * 8 * 4));
    const writes = fake.queueCalls.filter((call) => call.kind === 'writeTexture');
    expect(writes).toHaveLength(1);
    const write = writes[0];
    if (write === undefined || write.kind !== 'writeTexture') throw new Error('missing write');
    expect(write.destination).toMatchObject({ texture: oldTextures[0]?.handle });
    expect(write.size).toEqual({ width: 8, height: 8, depthOrArrayLayers: 1 });
  });

  test('resize 失败（深度纹理创建失败）回滚：新颜色纹理被清理、旧目标不变', () => {
    const { fake, gpu } = setup();
    const target = gpu.createRenderTarget({
      width: 8,
      height: 8,
      colorFormat: 'RGBA8',
      depthFormat: 'Depth24',
    });
    const oldTextures = textureRecords(fake).slice();
    let textureCalls = 0;
    const original = fake.createTexture.bind(fake);
    fake.createTexture = (descriptor) => {
      textureCalls += 1;
      // resize 第 1 次：新颜色纹理成功；第 2 次：新深度纹理失败。
      if (textureCalls === 2) throw new Error('resize depth failed');
      return original(descriptor);
    };
    const err = expectEngineError(() => target.resize(16, 16), 'INTERNAL');
    expect(err.cause).toBeInstanceOf(Error);
    expect(target.width).toBe(8);
    expect(target.height).toBe(8);
    expect(fake.destroyed).toHaveLength(1);
    expect(fake.destroyed[0]?.id).toBe(textureRecords(fake)[2]?.id);
    expect(oldTextures).toHaveLength(2);
    fake.createTexture = original;
  });

  test('resize 校验失败（尺寸非法 / 超上限）不创建资源、不改状态', () => {
    const { fake, gpu } = setup();
    const target = gpu.createRenderTarget({
      width: 8,
      height: 8,
      colorFormat: 'RGBA8',
      depthFormat: 'Depth24',
    });
    const textureCount = textureRecords(fake).length;
    const viewCount = fake.createdOf('texture-view').length;
    expectEngineError(() => target.resize(0, 8), 'INVALID_ARGUMENT');
    expectEngineError(() => target.resize(8, -1), 'INVALID_ARGUMENT');
    expectEngineError(() => target.resize(8.5, 8), 'INVALID_ARGUMENT');
    expectEngineError(() => target.resize(8193, 8), 'INVALID_ARGUMENT');
    expect(textureRecords(fake)).toHaveLength(textureCount);
    expect(fake.createdOf('texture-view')).toHaveLength(viewCount);
    expect(fake.destroyed).toHaveLength(0);
    expect(target.width).toBe(8);
    expect(target.height).toBe(8);
  });

  test('MSAA 目标 resize：colorTexture 保持 null，按 4x 重建颜色 / 深度并销毁旧纹理', () => {
    const { fake, gpu } = setup({}, { caps: { msaa: 4 } });
    const target = gpu.createRenderTarget({
      width: 8,
      height: 8,
      colorFormat: 'RGBA8',
      depthFormat: 'Depth24',
      sampleCount: 4,
    });
    const oldTextures = textureRecords(fake).slice();
    expect(target.colorTexture).toBeNull();
    target.resize(16, 8);
    expect(target.width).toBe(16);
    expect(target.height).toBe(8);
    expect(target.colorTexture).toBeNull();
    const textures = textureRecords(fake);
    expect(textures).toHaveLength(4);
    expect(textures.slice(2).map((record) => descriptorOf(record).sampleCount)).toEqual([4, 4]);
    expect(fake.destroyed.map((record) => record.id).sort((a, b) => a - b)).toEqual(
      oldTextures.map((record) => record.id).sort((a, b) => a - b),
    );
  });

  test('destroy：幂等、清理颜色 / 深度原生纹理、colorTexture 句柄失效（writeTexture / createBindGroup / device.destroy → NOT_FOUND）', () => {
    const { fake, gpu } = setup();
    const target = gpu.createRenderTarget({
      width: 8,
      height: 8,
      colorFormat: 'RGBA8',
      depthFormat: 'Depth24',
    });
    const handle = target.colorTexture;
    if (handle === null) throw new Error('expected colorTexture');
    const textures = textureRecords(fake).slice();
    const layout = createSamplingLayout(gpu);

    target.destroy();
    expect(target.destroyed).toBe(true);
    expect(target.estimatedBytes).toBe(0);
    expect(gpu.ownsRenderTarget(target)).toBe(false);
    expect(fake.destroyed).toHaveLength(2);
    expect(fake.destroyed.map((record) => record.id).sort((a, b) => a - b)).toEqual(
      textures.map((record) => record.id).sort((a, b) => a - b),
    );

    // destroy 幂等：再次调用不重复销毁原生纹理。
    target.destroy();
    expect(fake.destroyed).toHaveLength(2);

    expectEngineError(() => target.resize(16, 16), 'INVALID_STATE');
    expectEngineError(
      () => gpu.writeTexture(handle, new Uint8Array(8 * 8 * 4)),
      'NOT_FOUND',
    );
    expectEngineError(
      () =>
        gpu.createBindGroup({
          layout,
          entries: [{ binding: 0, texture: handle as TextureHandle }],
        }),
      'NOT_FOUND',
    );
    // 已经从 owned 集合移除，device.destroy 走常规资源查找 → NOT_FOUND。
    expectEngineError(() => gpu.destroy(handle), 'NOT_FOUND');
  });

  test('destroy 后目标 id 不再被 Pass 接受：beginPass 报 NOT_FOUND，不创建 RenderPass', () => {
    const { fake, gpu } = setup();
    const target = gpu.createRenderTarget({ width: 8, height: 8, colorFormat: 'RGBA8' });
    const id = target.id;
    target.destroy();
    const encoder = gpu.beginFrame();
    expectEngineError(() => encoder.beginPass({ targets: [id] }), 'NOT_FOUND');
    expect(fake.commandCalls.some((call) => call.kind === 'beginRenderPass')).toBe(false);
    gpu.abortFrame(encoder);
  });
});


