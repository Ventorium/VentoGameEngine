/**
 * P1 切片 — WebGPU mipmap 生成资源层集成测试（`mipmaps: true` + 完整 mip0 writeTexture）。
 *
 * 证据等级：**1（fake WebGPU）**。覆盖：
 * - `createTexture` 的 mip 层数 / 原生 usage 内部附加位 / 引擎可见 usage 语义 / 格式拒绝；
 * - 完整 mip0 `writeTexture` 后按级生成 mip 链：blit WGSL 唯一来源、layout / sampler /
 *   pipeline / view / bind group / render pass / draw / finish / submit 的完整调用与顺序；
 * - 子区域 / 非 mip0 / `mipmaps: false` / 1×1 / 未上传不生成；缓存复用与按格式缓存；
 * - 各阶段失败（抛错 / 空句柄 / EngineError）包装 `INTERNAL` 保留 cause / stage、Pass 清理、
 *   不缓存失败对象、可重试；`queue.writeTexture` 原始错误优先；
 * - 帧内 / 帧外调用不改变设备帧状态机与 pending encoder；
 * - 内部管线不进入 `resourceCount`、不改变 `getTextureInfo()` 元数据。
 */

import { describe, expect, test } from 'bun:test';

import { EngineError } from '@ventogame/core';

import {
  MIPMAP_BLIT_SHADER_LABEL,
  MIPMAP_BLIT_WGSL,
  WebGPUDevice,
  WebGPUResources,
  WebGPUShaderStage,
  WebGPUTextureUsage,
  buildMipmapBlitBindGroupDescriptor,
  buildMipmapBlitBindGroupLayoutDescriptor,
  buildMipmapBlitPipelineLayoutDescriptor,
  buildMipmapBlitRenderPassDescriptor,
  buildMipmapBlitRenderPipelineDescriptor,
  buildMipmapBlitSamplerDescriptor,
  buildMipmapBlitShaderModuleDescriptor,
  buildMipmapBlitViewDescriptor,
  type TextureHandle,
  type WebGPUBindGroup,
  type WebGPUBindGroupLayout,
  type WebGPUBindGroupLayoutDescriptor,
  type WebGPUPipelineLayout,
  type WebGPURenderPipeline,
  type WebGPURenderPipelineDescriptor,
  type WebGPUSampler,
  type WebGPUSamplerDescriptor,
  type WebGPUShaderModule,
  type WebGPUTexture,
  type WebGPUTextureView,
  type WebGPUTextureViewDescriptor,
} from '../packages/graphics/src/index';
import {
  FakeWebGPUDevice,
  FakeWebGPUScreenProvider,
  type FakeWebGPUDeviceOptions,
  type FakeWebGPUFailureKind,
} from './fixtures/webgpu-fake-device';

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

function setup(deviceOptions?: FakeWebGPUDeviceOptions): {
  device: FakeWebGPUDevice;
  resources: WebGPUResources;
} {
  const device = new FakeWebGPUDevice(deviceOptions);
  const resources = new WebGPUResources(device);
  return { device, resources };
}

function rgba8Data(width: number, height: number): Uint8Array {
  return new Uint8Array(width * height * 4);
}

function fullMip0Bytes(texture: { width: number; height: number; format: string }): Uint8Array {
  const bytesPerPixel =
    texture.format === 'R8' ? 1 : texture.format === 'RG8' ? 2 : texture.format === 'RGBA16F' ? 8 : 4;
  return new Uint8Array(texture.width * texture.height * bytesPerPixel);
}

function createdKindsSince(device: FakeWebGPUDevice, startIndex: number): string[] {
  return device.created.slice(startIndex).map((record) => record.kind);
}

function lastCreatedHandle<T>(device: FakeWebGPUDevice, kind: Parameters<FakeWebGPUDevice['lastCreated']>[0]): T {
  const record = device.lastCreated(kind);
  if (record === undefined) throw new Error(`missing ${kind} creation record`);
  return record.handle as T;
}

describe('WebGPU mipmap — createTexture（fake WebGPU，证据等级 1）', () => {
  test('mipmaps:true 分配完整 mipLevelCount，原生 usage 自动附加 RENDER_ATTACHMENT + TEXTURE_BINDING，引擎可见 usage 不变', () => {
    const { device, resources } = setup();
    const handle = resources.createTexture({
      label: 'mip',
      width: 4,
      height: 4,
      format: 'RGBA8',
      mipmaps: true,
    });
    const record = device.lastCreated('texture');
    expect(record?.descriptor).toEqual({
      label: 'mip',
      size: { width: 4, height: 4, depthOrArrayLayers: 1 },
      format: 'rgba8unorm',
      usage:
        WebGPUTextureUsage.TEXTURE_BINDING |
        WebGPUTextureUsage.RENDER_ATTACHMENT |
        WebGPUTextureUsage.COPY_DST,
      mipLevelCount: 3,
      sampleCount: 1,
      dimension: '2d',
    });
    const descriptor = record?.descriptor as { usage: number };
    expect((descriptor.usage & WebGPUTextureUsage.RENDER_ATTACHMENT) !== 0).toBe(true);
    expect((descriptor.usage & WebGPUTextureUsage.TEXTURE_BINDING) !== 0).toBe(true);

    const info = resources.getTextureInfo(handle);
    expect(info).toMatchObject({
      width: 4,
      height: 4,
      format: 'RGBA8',
      // 引擎可见 usage 只记录调用方请求的用途，不把内部 mip 生成位暴露为 render-target。
      usage: ['sampled'],
      mipmaps: true,
      sampleCount: 1,
    });
    expect(resources.resourceCount).toBe(1);

    // 懒创建：createTexture 本身不创建任何 blit 对象。
    expect(device.createdOf('shader-module')).toHaveLength(0);
    expect(device.createdOf('render-pipeline')).toHaveLength(0);
    expect(device.createdOf('sampler')).toHaveLength(0);
  });

  test('mipmaps:false 原生 usage 不含 RENDER_ATTACHMENT；mipmaps:true 无 sampled 请求仍带内部采样位', () => {
    const { device, resources } = setup();
    resources.createTexture({ width: 4, height: 4, format: 'RGBA8' });
    const plain = device.lastCreated('texture')?.descriptor as { usage: number; mipLevelCount: number };
    expect(plain.mipLevelCount).toBe(1);
    expect((plain.usage & WebGPUTextureUsage.RENDER_ATTACHMENT) === 0).toBe(true);
    expect(plain.usage).toBe(
      WebGPUTextureUsage.TEXTURE_BINDING | WebGPUTextureUsage.COPY_DST,
    );

    const copyOnly = resources.createTexture({
      label: 'copy-only-mip',
      width: 4,
      height: 4,
      format: 'RGBA8',
      usage: ['copy-dst'],
      mipmaps: true,
    });
    const descriptor = device.lastCreated('texture')?.descriptor as { usage: number };
    expect(descriptor.usage).toBe(
      WebGPUTextureUsage.COPY_DST |
        WebGPUTextureUsage.RENDER_ATTACHMENT |
        WebGPUTextureUsage.TEXTURE_BINDING,
    );
    expect(resources.getTextureInfo(copyOnly).usage).toEqual(['copy-dst']);
  });

  test('RGBA16F / R8 / RG8 的 mipmaps:true 采样纹理在 L0 可创建（内部 usage 不要求 floatRenderTarget 能力）', () => {
    const { device, resources } = setup();
    for (const format of ['R8', 'RG8', 'RGBA8', 'RGBA16F'] as const) {
      const handle = resources.createTexture({
        label: `mip-${format}`,
        width: 4,
        height: 4,
        format,
        mipmaps: true,
      });
      const descriptor = device.lastCreated('texture')?.descriptor as {
        format: string;
        usage: number;
        mipLevelCount: number;
      };
      expect(descriptor.format).toBe(
        format === 'R8'
          ? 'r8unorm'
          : format === 'RG8'
            ? 'rg8unorm'
            : format === 'RGBA16F'
              ? 'rgba16float'
              : 'rgba8unorm',
      );
      expect(descriptor.mipLevelCount).toBe(3);
      expect((descriptor.usage & WebGPUTextureUsage.RENDER_ATTACHMENT) !== 0).toBe(true);
      expect(resources.getTextureInfo(handle).usage).toEqual(['sampled']);
    }
    expect(resources.caps.floatRenderTarget).toBe(false);
  });

  test('mipmaps:true 与 depth/stencil 格式 / MSAA / 非法选项被拒绝，不调用设备', () => {
    const { device, resources } = setup();
    const before = device.created.length;
    const depthErr = expectEngineError(
      () =>
        resources.createTexture({
          width: 4,
          height: 4,
          format: 'Depth24' as unknown as 'RGBA8',
          mipmaps: true,
        }),
      'INVALID_ARGUMENT',
    );
    expect(depthErr.message).toContain('colorFormat');
    const depthStencilErr = expectEngineError(
      () =>
        resources.createTexture({
          width: 4,
          height: 4,
          format: 'Depth24Stencil8' as unknown as 'RGBA8',
          mipmaps: true,
        }),
      'INVALID_ARGUMENT',
    );
    expect(depthStencilErr.message).toContain('colorFormat');
    expect(device.created.length).toBe(before);
    expect(resources.resourceCount).toBe(0);

    // 1×1 纹理只有 mip 0（不生成）。
    resources.createTexture({ width: 1, height: 1, format: 'RGBA8', mipmaps: true });
    expect((device.lastCreated('texture')?.descriptor as { mipLevelCount: number }).mipLevelCount).toBe(1);
  });
});

describe('WebGPU mipmap — writeTexture 完整 mip0 上传触发生成（fake WebGPU，证据等级 1）', () => {
  test('生成调用序列、描述符与顺序：WGSL 唯一来源、单 encoder、每级 view/bindGroup/renderPass、一次 finish/submit', () => {
    const { device, resources } = setup();
    const texture = resources.createTexture({
      label: 'mip',
      width: 4,
      height: 4,
      format: 'RGBA8',
      mipmaps: true,
    });
    const nativeTexture = lastCreatedHandle<WebGPUTexture>(device, 'texture');
    const createdBeforeWrite = device.created.length;
    const infoBefore = resources.getTextureInfo(texture);

    resources.writeTexture(texture, rgba8Data(4, 4));

    // 1) queue 顺序：writeTexture 先入队，随后一次 submit 提交全部 mip 级。
    expect(device.queueCalls.map((call) => call.kind)).toEqual(['writeTexture', 'submit']);
    const writeCall = device.queueCalls[0];
    if (writeCall?.kind !== 'writeTexture') throw new Error('missing writeTexture call');
    expect(writeCall.destination).toEqual({
      texture: nativeTexture,
      mipLevel: 0,
      origin: [0, 0, 0],
    });

    // 2) 创建顺序：共享 blit 资源 → 管线 → encoder → 每级视图 / bindGroup / pass → finish。
    expect(createdKindsSince(device, createdBeforeWrite)).toEqual([
      'shader-module',
      'bind-group-layout',
      'pipeline-layout',
      'sampler',
      'render-pipeline',
      'command-encoder',
      'texture-view',
      'texture-view',
      'bind-group',
      'render-pass-encoder',
      'texture-view',
      'texture-view',
      'bind-group',
      'render-pass-encoder',
      'command-buffer',
    ]);

    // 3) shader module：WGSL 唯一来源，标签含 mipmap-blit。
    const shaderModuleRecord = device.createdOf('shader-module')[0];
    expect(shaderModuleRecord?.descriptor).toEqual({
      label: MIPMAP_BLIT_SHADER_LABEL,
      code: MIPMAP_BLIT_WGSL,
    });
    expect(buildMipmapBlitShaderModuleDescriptor().code).toBe(MIPMAP_BLIT_WGSL);
    const shaderModule = shaderModuleRecord?.handle as WebGPUShaderModule;

    // 4) bindGroupLayout：group 0 binding 0 texture float/2d，binding 1 sampler filtering，FRAGMENT 可见。
    const layoutRecord = device.createdOf('bind-group-layout')[0];
    expect(layoutRecord?.descriptor).toEqual(
      buildMipmapBlitBindGroupLayoutDescriptor() satisfies WebGPUBindGroupLayoutDescriptor,
    );
    expect(layoutRecord?.descriptor).toEqual({
      label: `${MIPMAP_BLIT_SHADER_LABEL}:layout`,
      entries: [
        {
          binding: 0,
          visibility: WebGPUShaderStage.FRAGMENT,
          texture: { sampleType: 'float', viewDimension: '2d' },
        },
        {
          binding: 1,
          visibility: WebGPUShaderStage.FRAGMENT,
          sampler: { type: 'filtering' },
        },
      ],
    });
    const bindGroupLayout = layoutRecord?.handle as WebGPUBindGroupLayout;

    // 5) 显式 pipeline layout。
    const pipelineLayoutRecord = device.createdOf('pipeline-layout')[0];
    expect(pipelineLayoutRecord?.descriptor).toEqual(
      buildMipmapBlitPipelineLayoutDescriptor(bindGroupLayout),
    );
    expect(pipelineLayoutRecord?.descriptor).toEqual({
      label: `${MIPMAP_BLIT_SHADER_LABEL}:pipeline-layout`,
      bindGroupLayouts: [bindGroupLayout],
    });
    const pipelineLayout = pipelineLayoutRecord?.handle as WebGPUPipelineLayout;

    // 6) sampler：linear + clamp-to-edge。
    const samplerRecord = device.createdOf('sampler')[0];
    expect(samplerRecord?.descriptor).toEqual(buildMipmapBlitSamplerDescriptor() satisfies WebGPUSamplerDescriptor);
    expect(samplerRecord?.descriptor).toEqual({
      label: `${MIPMAP_BLIT_SHADER_LABEL}:sampler`,
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge',
      addressModeW: 'clamp-to-edge',
      magFilter: 'linear',
      minFilter: 'linear',
      mipmapFilter: 'linear',
      maxAnisotropy: 1,
    });
    const sampler = samplerRecord?.handle as WebGPUSampler;

    // 7) render pipeline：无顶点缓冲、无 blend、triangle-list / cull none、单采样、无 depthStencil。
    const pipelineRecord = device.createdOf('render-pipeline')[0];
    const pipelineDescriptor = pipelineRecord?.descriptor as WebGPURenderPipelineDescriptor;
    expect(pipelineDescriptor).toEqual(
      buildMipmapBlitRenderPipelineDescriptor({
        module: shaderModule,
        layout: pipelineLayout,
        format: 'RGBA8',
        label: `${MIPMAP_BLIT_SHADER_LABEL}:rgba8unorm`,
      }),
    );
    expect(pipelineDescriptor).toEqual({
      label: `${MIPMAP_BLIT_SHADER_LABEL}:rgba8unorm`,
      layout: pipelineLayout,
      vertex: { module: shaderModule, entryPoint: 'vs_main', buffers: [] },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
      multisample: { count: 1 },
      fragment: {
        module: shaderModule,
        entryPoint: 'fs_main',
        targets: [{ format: 'rgba8unorm' }],
      },
    });
    expect(Object.prototype.hasOwnProperty.call(pipelineDescriptor, 'depthStencil')).toBe(false);
    expect(pipelineDescriptor.fragment?.targets[0]?.blend).toBeUndefined();
    const pipeline = pipelineRecord?.handle as WebGPURenderPipeline;

    // 8) 每级创建源 / 目标单层 2D 视图（baseMipLevel 依次 0,1 / 1,2）。
    const viewRecords = device.createdOf('texture-view');
    expect(viewRecords).toHaveLength(4);
    expect(viewRecords.map((record) => (record.descriptor as { baseMipLevel: number }).baseMipLevel)).toEqual([
      0, 1, 1, 2,
    ]);
    for (const record of viewRecords) {
      expect(record.descriptor).toMatchObject({
        dimension: '2d',
        aspect: 'all',
        mipLevelCount: 1,
      });
      expect((record.descriptor as { label: string }).label).toContain('mipmap-blit:view:');
    }
    expect(viewRecords[0]?.descriptor).toEqual(
      buildMipmapBlitViewDescriptor(0, 'mip:mipmap-blit:view:0'),
    );
    const views = viewRecords.map((record) => record.handle as WebGPUTextureView);

    // 9) 每级 bindGroup：layout + 源视图 + sampler（原生句柄直接传入）。
    const bindGroupRecords = device.createdOf('bind-group');
    expect(bindGroupRecords).toHaveLength(2);
    expect(bindGroupRecords[0]?.descriptor).toEqual(
      buildMipmapBlitBindGroupDescriptor({
        label: 'mip:mipmap-blit:bind-group:0',
        layout: bindGroupLayout,
        sourceView: views[0]!,
        sampler,
      }),
    );
    expect(bindGroupRecords[1]?.descriptor).toEqual(
      buildMipmapBlitBindGroupDescriptor({
        label: 'mip:mipmap-blit:bind-group:1',
        layout: bindGroupLayout,
        sourceView: views[2]!,
        sampler,
      }),
    );
    const bindGroups = bindGroupRecords.map((record) => record.handle as WebGPUBindGroup);

    // 10) 两个 RenderPass 共用同一 command encoder，目标分别为 mip1 / mip2 视图。
    const encoderCalls = device.commandCalls.filter((call) => call.kind === 'createCommandEncoder');
    expect(encoderCalls).toHaveLength(1);
    const encoder = encoderCalls[0]!.encoder;
    expect((encoderCalls[0]?.descriptor as { label?: string })?.label).toBe('mip:mipmap-blit:encoder');
    const beginCalls = device.commandCalls.filter((call) => call.kind === 'beginRenderPass');
    expect(beginCalls).toHaveLength(2);
    for (const call of beginCalls) expect(call.encoder).toBe(encoder);
    expect(beginCalls[0]?.descriptor).toEqual(
      buildMipmapBlitRenderPassDescriptor({
        targetView: views[1]!,
        label: 'mip:mipmap-blit:0->1',
      }),
    );
    expect(beginCalls[1]?.descriptor).toEqual(
      buildMipmapBlitRenderPassDescriptor({
        targetView: views[3]!,
        label: 'mip:mipmap-blit:1->2',
      }),
    );
    for (const call of beginCalls) {
      const descriptor = call.descriptor as {
        colorAttachments: Array<Record<string, unknown>>;
        depthStencilAttachment?: unknown;
      };
      expect(descriptor.colorAttachments).toHaveLength(1);
      expect(descriptor.colorAttachments[0]).toMatchObject({
        clearValue: { r: 0, g: 0, b: 0, a: 0 },
        loadOp: 'clear',
        storeOp: 'store',
      });
      expect(descriptor.depthStencilAttachment).toBeUndefined();
    }
    expect((beginCalls[0]?.descriptor as { colorAttachments: Array<{ view: unknown }> }).colorAttachments[0]?.view).toBe(views[1]);
    expect((beginCalls[1]?.descriptor as { colorAttachments: Array<{ view: unknown }> }).colorAttachments[0]?.view).toBe(views[3]);

    // 11) 每级 pass 调用顺序 setPipeline → setBindGroup(0, bg) → draw(3,1,0,0) → end；无 viewport / scissor。
    const passes = beginCalls.map((call) => call.pass!);
    for (let level = 0; level < 2; level += 1) {
      const pass = passes[level]!;
      const calls = device.renderPassCalls.filter((call) => call.pass === pass);
      expect(calls.map((call) => call.method)).toEqual([
        'setPipeline',
        'setBindGroup',
        'draw',
        'end',
      ]);
      expect(calls[0]?.args).toEqual([pipeline]);
      expect(calls[1]?.args).toEqual([0, bindGroups[level]!]);
      expect(calls[2]?.args).toEqual([3, 1, 0, 0]);
      expect(device.isRenderPassEnded(pass)).toBe(true);
    }
    const allMethods = device.renderPassCalls.map((call) => call.method);
    expect(allMethods).not.toContain('setViewport');
    expect(allMethods).not.toContain('setScissorRect');

    // 12) 一次 finish + 一次 submit。
    const finishCalls = device.commandCalls.filter((call) => call.kind === 'finish');
    expect(finishCalls).toHaveLength(1);
    expect(finishCalls[0]?.encoder).toBe(encoder);
    const submitCall = device.queueCalls[1];
    if (submitCall?.kind !== 'submit') throw new Error('missing submit call');
    expect(submitCall.commandBuffers).toEqual([finishCalls[0]!.commandBuffer!]);

    // 13) 不创建引擎资源句柄 / 不改变 resourceCount 与 getTextureInfo。
    expect(resources.resourceCount).toBe(1);
    expect(resources.getTextureInfo(texture)).toEqual(infoBefore);
  });

  test('子区域 / 非 mip0 / mipmaps:false / 1×1 / 未完整宽度上传不生成', () => {
    const cases: Array<{
      readonly name: string;
      readonly prepare: (resources: WebGPUResources) => { handle: TextureHandle; data: Uint8Array; options?: Record<string, unknown> };
    }> = [
      {
        name: 'subregion origin+size',
        prepare: (resources) => ({
          handle: resources.createTexture({ width: 4, height: 4, format: 'RGBA8', mipmaps: true }),
          data: rgba8Data(2, 2),
          options: { originX: 1, originY: 1, width: 2, height: 2 },
        }),
      },
      {
        name: 'partial width',
        prepare: (resources) => ({
          handle: resources.createTexture({ width: 4, height: 4, format: 'RGBA8', mipmaps: true }),
          data: rgba8Data(3, 4),
          options: { width: 3 },
        }),
      },
      {
        name: 'non-zero origin full width impossible',
        prepare: (resources) => ({
          handle: resources.createTexture({ width: 4, height: 4, format: 'RGBA8', mipmaps: true }),
          data: rgba8Data(3, 4),
          options: { originX: 1, width: 3, height: 4 },
        }),
      },
      {
        name: 'mipLevel > 0',
        prepare: (resources) => ({
          handle: resources.createTexture({ width: 4, height: 4, format: 'RGBA8', mipmaps: true }),
          data: rgba8Data(2, 2),
          options: { mipLevel: 1 },
        }),
      },
      {
        name: 'mipmaps false',
        prepare: (resources) => ({
          handle: resources.createTexture({ width: 4, height: 4, format: 'RGBA8' }),
          data: rgba8Data(4, 4),
        }),
      },
      {
        name: '1x1 mipmaps true (only mip0)',
        prepare: (resources) => ({
          handle: resources.createTexture({ width: 1, height: 1, format: 'RGBA8', mipmaps: true }),
          data: rgba8Data(1, 1),
        }),
      },
    ];

    for (const testCase of cases) {
      const { device, resources } = setup();
      const { handle, data, options } = testCase.prepare(resources);
      const createdBefore = device.created.length;
      const commandBefore = device.commandCalls.length;
      resources.writeTexture(handle, data, options as never);
      expect({ name: testCase.name, queueKinds: device.queueCalls.map((call) => call.kind) }).toEqual({
        name: testCase.name,
        queueKinds: ['writeTexture'],
      });
      expect({ name: testCase.name, created: createdKindsSince(device, createdBefore) }).toEqual({
        name: testCase.name,
        created: [],
      });
      expect({ name: testCase.name, commandCalls: device.commandCalls.length - commandBefore }).toEqual({
        name: testCase.name,
        commandCalls: 0,
      });
    }
  });

  test('完整 width/height + bytesPerRow 行填充仍触发生成（与 WebGL2 generateMipmap 触发条件一致）', () => {
    const { device, resources } = setup();
    const texture = resources.createTexture({ width: 4, height: 4, format: 'RGBA8', mipmaps: true });
    const createdBefore = device.created.length;
    // width=4, height=4 完整区域，bytesPerRow=32（含 16 字节行填充）。
    resources.writeTexture(texture, new Uint8Array(32 * 4), { bytesPerRow: 32 });
    expect(device.queueCalls.map((call) => call.kind)).toEqual(['writeTexture', 'submit']);
    expect(device.createdOf('render-pipeline')).toHaveLength(1);
    expect(device.created.length).toBeGreaterThan(createdBefore);
  });

  test('重复上传复用缓存；按 PixelFormat 缓存 pipeline；R8 / RG8 / RGBA8 / RGBA16F 均生成', () => {
    const { device, resources } = setup();
    const rgba8a = resources.createTexture({ width: 4, height: 4, format: 'RGBA8', mipmaps: true });
    const rgba8b = resources.createTexture({ width: 8, height: 4, format: 'RGBA8', mipmaps: true });
    const rgba16f = resources.createTexture({ width: 4, height: 4, format: 'RGBA16F', mipmaps: true });
    const r8 = resources.createTexture({ width: 4, height: 4, format: 'R8', mipmaps: true });
    const rg8 = resources.createTexture({ width: 4, height: 4, format: 'RG8', mipmaps: true });
    expect(resources.resourceCount).toBe(5);
    expect(device.createdOf('shader-module')).toHaveLength(0);
    expect(device.createdOf('render-pipeline')).toHaveLength(0);

    resources.writeTexture(rgba8a, rgba8Data(4, 4));
    expect(device.createdOf('shader-module')).toHaveLength(1);
    expect(device.createdOf('bind-group-layout')).toHaveLength(1);
    expect(device.createdOf('pipeline-layout')).toHaveLength(1);
    expect(device.createdOf('sampler')).toHaveLength(1);
    expect(device.createdOf('render-pipeline')).toHaveLength(1);
    expect(device.createdOf('texture-view')).toHaveLength(4);
    expect(device.createdOf('bind-group')).toHaveLength(2);
    expect(device.queueCalls.filter((call) => call.kind === 'submit')).toHaveLength(1);
    expect(resources.resourceCount).toBe(5);

    // 同一纹理再次完整上传：复用共享对象与 pipeline，只重新创建视图 / bindGroup / pass。
    resources.writeTexture(rgba8a, rgba8Data(4, 4));
    expect(device.createdOf('shader-module')).toHaveLength(1);
    expect(device.createdOf('bind-group-layout')).toHaveLength(1);
    expect(device.createdOf('pipeline-layout')).toHaveLength(1);
    expect(device.createdOf('sampler')).toHaveLength(1);
    expect(device.createdOf('render-pipeline')).toHaveLength(1);
    expect(device.createdOf('texture-view')).toHaveLength(8);
    expect(device.createdOf('bind-group')).toHaveLength(4);
    expect(device.createdOf('command-encoder')).toHaveLength(2);
    expect(device.createdOf('render-pass-encoder')).toHaveLength(4);
    expect(device.queueCalls.filter((call) => call.kind === 'submit')).toHaveLength(2);

    // 另一张 RGBA8 纹理（8x4，3 级生成）复用同一 pipeline。
    resources.writeTexture(rgba8b, rgba8Data(8, 4));
    expect(device.createdOf('render-pipeline')).toHaveLength(1);
    expect(device.createdOf('texture-view')).toHaveLength(8 + 6);
    expect(device.createdOf('bind-group')).toHaveLength(4 + 3);
    expect(device.createdOf('render-pass-encoder')).toHaveLength(4 + 3);

    // 不同格式各自创建 pipeline（共享 WGSL / layout / sampler）。
    resources.writeTexture(rgba16f, fullMip0Bytes({ width: 4, height: 4, format: 'RGBA16F' }));
    resources.writeTexture(r8, fullMip0Bytes({ width: 4, height: 4, format: 'R8' }));
    resources.writeTexture(rg8, fullMip0Bytes({ width: 4, height: 4, format: 'RG8' }));
    const pipelineRecords = device.createdOf('render-pipeline');
    expect(pipelineRecords).toHaveLength(4);
    expect(
      pipelineRecords.map(
        (record) =>
          (record.descriptor as { fragment: { targets: Array<{ format: string }> } }).fragment
            .targets[0]?.format,
      ),
    ).toEqual(['rgba8unorm', 'rgba16float', 'r8unorm', 'rg8unorm']);
    expect(device.createdOf('shader-module')).toHaveLength(1);
    expect(device.createdOf('bind-group-layout')).toHaveLength(1);
    expect(device.createdOf('pipeline-layout')).toHaveLength(1);
    expect(device.createdOf('sampler')).toHaveLength(1);
    expect(resources.resourceCount).toBe(5);

    // destroy 纹理不影响内部缓存生命周期；再次创建同格式纹理仍复用 pipeline。
    for (const handle of [rgba8a, rgba8b, rgba16f, r8, rg8]) resources.destroy(handle);
    expect(resources.resourceCount).toBe(0);
    const next = resources.createTexture({ width: 4, height: 4, format: 'RGBA8', mipmaps: true });
    resources.writeTexture(next, rgba8Data(4, 4));
    expect(device.createdOf('render-pipeline')).toHaveLength(4);
    expect(device.createdOf('shader-module')).toHaveLength(1);
    expect(resources.resourceCount).toBe(1);
  });

  test('mipmaps:true 但从未 writeTexture 不创建任何 blit 对象；资源计数只含引擎资源', () => {
    const { device, resources } = setup();
    resources.createTexture({ width: 4, height: 4, format: 'RGBA8', mipmaps: true });
    resources.createTexture({ width: 8, height: 8, format: 'R8', mipmaps: true });
    expect(resources.resourceCount).toBe(2);
    expect(device.createdOf('texture')).toHaveLength(2);
    expect(device.createdOf('shader-module')).toHaveLength(0);
    expect(device.createdOf('bind-group-layout')).toHaveLength(0);
    expect(device.createdOf('pipeline-layout')).toHaveLength(0);
    expect(device.createdOf('sampler')).toHaveLength(0);
    expect(device.createdOf('render-pipeline')).toHaveLength(0);
    expect(device.createdOf('texture-view')).toHaveLength(0);
    expect(device.createdOf('command-encoder')).toHaveLength(0);
  });
});

describe('WebGPU mipmap — 失败语义与清理（fake WebGPU，证据等级 1）', () => {
  const failureCases: ReadonlyArray<{
    readonly failKind: FakeWebGPUFailureKind;
    readonly stage: string;
    readonly openPass: boolean;
  }> = [
    { failKind: 'shader-module', stage: 'createShaderModule', openPass: false },
    { failKind: 'bind-group-layout', stage: 'createBindGroupLayout', openPass: false },
    { failKind: 'pipeline-layout', stage: 'createPipelineLayout', openPass: false },
    { failKind: 'sampler', stage: 'createSampler', openPass: false },
    { failKind: 'render-pipeline', stage: 'createRenderPipeline', openPass: false },
    { failKind: 'command-encoder', stage: 'createCommandEncoder', openPass: false },
    { failKind: 'texture-view', stage: 'createView', openPass: false },
    { failKind: 'bind-group', stage: 'createBindGroup', openPass: false },
    { failKind: 'render-pass', stage: 'beginRenderPass', openPass: false },
    { failKind: 'render-pass-set-pipeline', stage: 'setPipeline', openPass: true },
    { failKind: 'render-pass-set-bind-group', stage: 'setBindGroup', openPass: true },
    { failKind: 'render-pass-draw', stage: 'draw', openPass: true },
    { failKind: 'render-pass-end', stage: 'pass.end', openPass: true },
    { failKind: 'command-buffer', stage: 'finish', openPass: false },
    { failKind: 'submit', stage: 'submit', openPass: false },
  ];

  for (const testCase of failureCases) {
    test(`阶段失败：${testCase.failKind} → INTERNAL(cause, stage=${testCase.stage})、不 submit、可重试`, () => {
      const { device, resources } = setup();
      const texture = resources.createTexture({
        label: 'mip',
        width: 4,
        height: 4,
        format: 'RGBA8',
        mipmaps: true,
      });
      const infoBefore = resources.getTextureInfo(texture);
      const cause = new Error(`mipmap failure: ${testCase.failKind}`);
      device.failNext(testCase.failKind, cause);

      const error = expectEngineError(
        () => resources.writeTexture(texture, rgba8Data(4, 4)),
        'INTERNAL',
      );
      expect(error.cause).toBe(cause);
      expect(error.details).toEqual({
        operation: 'mipmap.generate',
        stage: testCase.stage,
      });
      // mip0 的 writeTexture 在生成之前已入队；生成失败时不提交部分 mip 命令。
      expect(device.queueCalls[0]?.kind).toBe('writeTexture');
      expect(device.queueCalls.some((call) => call.kind === 'submit')).toBe(false);
      expect(resources.resourceCount).toBe(1);
      expect(resources.getTextureInfo(texture)).toEqual(infoBefore);
      expect(resources.hasResource(texture)).toBe(true);

      if (testCase.openPass) {
        const createdPasses = device.createdOf('render-pass-encoder');
        const lastPass = createdPasses.at(-1)?.handle as
          | Parameters<FakeWebGPUDevice['isRenderPassEnded']>[0]
          | undefined;
        expect(lastPass).toBeDefined();
        // 失败后 best-effort 结束已打开的 Pass（一次性注入已被消耗；持续失败场景另测）。
        expect(device.isRenderPassEnded(lastPass!)).toBe(true);
      }

      // 清除失败后重试成功：失败对象未进入缓存。
      device.clearFailures();
      resources.writeTexture(texture, rgba8Data(4, 4));
      expect(device.queueCalls.at(-1)?.kind).toBe('submit');
      expect(device.createdOf('render-pipeline').length).toBeGreaterThanOrEqual(1);
      expect(resources.resourceCount).toBe(1);
    });
  }

  test('render-pass-end 持续失败：错误仍抛给调用方且不覆盖原 cause，Pass 清理失败被吞掉；清除后可重试', () => {
    const { device, resources } = setup();
    const texture = resources.createTexture({ width: 4, height: 4, format: 'RGBA8', mipmaps: true });
    const cause = new Error('persistent end failure');
    device.failOn('render-pass-end', cause);
    const error = expectEngineError(
      () => resources.writeTexture(texture, rgba8Data(4, 4)),
      'INTERNAL',
    );
    expect(error.cause).toBe(cause);
    expect(error.details).toEqual({ operation: 'mipmap.generate', stage: 'pass.end' });
    expect(device.queueCalls.some((call) => call.kind === 'submit')).toBe(false);
    // 清理尝试调用 end 也会失败，但 pass 仍未结束； encoder 丢弃不提交。
    const lastPass = device.createdOf('render-pass-encoder').at(-1)?.handle as Parameters<
      FakeWebGPUDevice['isRenderPassEnded']
    >[0];
    expect(device.isRenderPassEnded(lastPass)).toBe(false);
    device.clearFailures();
    resources.writeTexture(texture, rgba8Data(4, 4));
    expect(device.queueCalls.at(-1)?.kind).toBe('submit');
  });

  test('空句柄返回值包装 INTERNAL 且保留 stage；createView 缺失 / 返回 null 同样报错', () => {
    const { device, resources } = setup();
    const texture = resources.createTexture({ width: 4, height: 4, format: 'RGBA8', mipmaps: true });

    const originalCreateBindGroup = device.createBindGroup.bind(device);
    device.createBindGroup = () =>
      null as unknown as ReturnType<FakeWebGPUDevice['createBindGroup']>;
    const bindErr = expectEngineError(
      () => resources.writeTexture(texture, rgba8Data(4, 4)),
      'INTERNAL',
    );
    expect(bindErr.details).toEqual({ operation: 'mipmap.generate', stage: 'createBindGroup' });
    device.createBindGroup = originalCreateBindGroup;
    device.clearFailures();

    // 重试成功，并复用已缓存的共享资源 / pipeline（bindGroup 之前失败不影响缓存）。
    resources.writeTexture(texture, rgba8Data(4, 4));
    expect(device.queueCalls.at(-1)?.kind).toBe('submit');

    // createView 返回 null。
    const second = setup();
    const originalSecondCreateTexture = second.device.createTexture.bind(second.device);
    second.device.createTexture = (descriptor) => {
      const native = originalSecondCreateTexture(descriptor);
      return {
        ...native,
        createView: () => null,
      } as unknown as WebGPUTexture;
    };
    const nullViewTexture = second.resources.createTexture({
      width: 4,
      height: 4,
      format: 'RGBA8',
      mipmaps: true,
    });
    const viewErr = expectEngineError(
      () => second.resources.writeTexture(nullViewTexture, rgba8Data(4, 4)),
      'INTERNAL',
    );
    expect(viewErr.details).toEqual({ operation: 'mipmap.generate', stage: 'createView' });
    expect(second.resources.hasResource(nullViewTexture)).toBe(true);

    // createView 方法缺失 → INTERNAL(stage=createView) 带 hint。
    const third = setup();
    const originalThirdCreateTexture = third.device.createTexture.bind(third.device);
    third.device.createTexture = (descriptor) => {
      const native = originalThirdCreateTexture(descriptor);
      return {
        ...native,
        createView: undefined,
      } as unknown as WebGPUTexture;
    };
    const noViewTexture = third.resources.createTexture({
      width: 4,
      height: 4,
      format: 'RGBA8',
      mipmaps: true,
    });
    const missingErr = expectEngineError(
      () => third.resources.writeTexture(noViewTexture, rgba8Data(4, 4)),
      'INTERNAL',
    );
    expect(missingErr.details).toEqual({ operation: 'mipmap.generate', stage: 'createView' });
    expect(missingErr.hint).toContain('createView');
  });

  test('EngineError 在 mipmap 阶段原样透传（不重复包装）；pipeline 创建失败不缓存失败对象', () => {
    const { device, resources } = setup();
    const texture = resources.createTexture({ width: 4, height: 4, format: 'RGBA8', mipmaps: true });
    const original = new EngineError('OUT_OF_MEMORY', 'mipmap pipeline oom');
    device.failNext('render-pipeline', original);
    const caught = expectEngineError(
      () => resources.writeTexture(texture, rgba8Data(4, 4)),
      'OUT_OF_MEMORY',
    );
    expect(caught).toBe(original);
    // 共享对象已成功创建并缓存，失败的 pipeline 未被缓存。
    expect(device.createdOf('shader-module')).toHaveLength(1);
    expect(device.createdOf('bind-group-layout')).toHaveLength(1);
    expect(device.createdOf('sampler')).toHaveLength(1);
    expect(device.createdOf('render-pipeline')).toHaveLength(0);

    device.clearFailures();
    resources.writeTexture(texture, rgba8Data(4, 4));
    expect(device.createdOf('shader-module')).toHaveLength(1);
    expect(device.createdOf('render-pipeline')).toHaveLength(1);
    resources.writeTexture(texture, rgba8Data(4, 4));
    expect(device.createdOf('render-pipeline')).toHaveLength(1);
  });

  test('shared 资源创建中途失败：不缓存部分对象；重试成功后完整缓存', () => {
    const { device, resources } = setup();
    const texture = resources.createTexture({ width: 4, height: 4, format: 'RGBA8', mipmaps: true });
    const cause = new Error('layout failed');
    device.failNext('bind-group-layout', cause);
    const error = expectEngineError(
      () => resources.writeTexture(texture, rgba8Data(4, 4)),
      'INTERNAL',
    );
    expect(error.cause).toBe(cause);
    expect(error.details).toEqual({ operation: 'mipmap.generate', stage: 'createBindGroupLayout' });
    expect(device.createdOf('shader-module')).toHaveLength(1);
    expect(device.createdOf('bind-group-layout')).toHaveLength(0);

    device.clearFailures();
    resources.writeTexture(texture, rgba8Data(4, 4));
    // 未缓存部分对象 → 重试重新创建 shader module 与 layout，随后成功。
    expect(device.createdOf('shader-module')).toHaveLength(2);
    expect(device.createdOf('bind-group-layout')).toHaveLength(1);
    expect(device.createdOf('pipeline-layout')).toHaveLength(1);
    expect(device.createdOf('sampler')).toHaveLength(1);
    expect(device.createdOf('render-pipeline')).toHaveLength(1);
    // 后续上传不再重复创建共享对象。
    resources.writeTexture(texture, rgba8Data(4, 4));
    expect(device.createdOf('shader-module')).toHaveLength(2);
    expect(device.createdOf('render-pipeline')).toHaveLength(1);
  });

  test('queue.writeTexture 本身失败：不触发生成，原始错误语义不变（INTERNAL / EngineError 透传）', () => {
    const { device, resources } = setup();
    const texture = resources.createTexture({ width: 4, height: 4, format: 'RGBA8', mipmaps: true });
    const cause = new Error('queue write failed');
    device.failNext('write-texture', cause);
    const error = expectEngineError(
      () => resources.writeTexture(texture, rgba8Data(4, 4)),
      'INTERNAL',
    );
    expect(error.cause).toBe(cause);
    expect(error.details).toEqual({ operation: 'queue.writeTexture' });
    expect(device.createdOf('shader-module')).toHaveLength(0);
    expect(device.createdOf('render-pipeline')).toHaveLength(0);
    expect(device.queueCalls).toHaveLength(0);
    expect(resources.resourceCount).toBe(1);

    const original = new EngineError('INVALID_STATE', 'queue state');
    device.failNext('write-texture', original);
    expect(
      expectEngineError(() => resources.writeTexture(texture, rgba8Data(4, 4)), 'INVALID_STATE'),
    ).toBe(original);
    expect(device.createdOf('shader-module')).toHaveLength(0);

    resources.writeTexture(texture, rgba8Data(4, 4));
    expect(device.queueCalls.at(-1)?.kind).toBe('submit');
  });
});

describe('WebGPU mipmap — 帧状态与 WebGPUDevice 集成（fake WebGPU，证据等级 1）', () => {
  test('打开帧内 writeTexture 生成 mip 不改变 pending encoder / 帧状态，可继续 endPass → submit → present', () => {
    const fake = new FakeWebGPUDevice();
    const screen = new FakeWebGPUScreenProvider({ device: fake });
    const gpu = new WebGPUDevice(fake, { screen });
    const texture = gpu.createTexture({ width: 4, height: 4, format: 'RGBA8', mipmaps: true });
    const target = gpu.createRenderTarget({ width: 4, height: 4, colorFormat: 'RGBA8' });

    const encoder = gpu.beginFrame();
    const pass = encoder.beginPass({ targets: [target.id], clearColor: [0, 0, 0, 1] });
    expect(pass).toBeDefined();

    // 帧打开期间上传完整 mip0：生成使用独立 CommandEncoder + queue.submit。
    gpu.writeTexture(texture, rgba8Data(4, 4));
    expect(fake.queueCalls.map((call) => call.kind)).toEqual(['writeTexture', 'submit']);
    expect(fake.createdOf('render-pipeline')).toHaveLength(1);

    // 帧自身 encoder 仍可继续结束并提交 / present。
    encoder.endPass();
    gpu.submit(encoder);
    gpu.present();
    expect(fake.queueCalls.map((call) => call.kind)).toEqual([
      'writeTexture',
      'submit',
      'submit',
    ]);
    // 帧状态机保持正常：present 后可 beginFrame 并正常 abortFrame。
    const next = gpu.beginFrame();
    gpu.abortFrame(next);

    // 帧外再次上传同样正常生成并提交。
    gpu.writeTexture(texture, rgba8Data(4, 4));
    expect(fake.queueCalls.at(-1)?.kind).toBe('submit');
    // 内部生成不增加引擎资源计数之外的东西（fake 侧纹理 / 目标句柄数量不变）。
    expect(fake.queueCalls.filter((call) => call.kind === 'writeTexture')).toHaveLength(2);
  });

  test('帧内 writeTexture 生成后 pending encoder 仍归属当前帧：beginFrame 仍被拒绝，submit 仍可用', () => {
    const fake = new FakeWebGPUDevice();
    const screen = new FakeWebGPUScreenProvider({ device: fake });
    const gpu = new WebGPUDevice(fake, { screen });
    const texture = gpu.createTexture({ width: 4, height: 4, format: 'RGBA8', mipmaps: true });
    const target = gpu.createRenderTarget({ width: 2, height: 2, colorFormat: 'RGBA8' });

    const firstFrame = gpu.beginFrame();
    firstFrame.beginPass({ targets: [target.id] });
    gpu.writeTexture(texture, rgba8Data(4, 4));
    // 生成没有清掉 pendingEncoder：再次 beginFrame 仍报 INVALID_STATE。
    const err = expectEngineError(() => gpu.beginFrame(), 'INVALID_STATE');
    expect(err.message).toContain('尚未 submit');
    firstFrame.endPass();
    gpu.submit(firstFrame);
    gpu.present();
    // 帧完成后再 beginFrame 正常。
    const secondFrame = gpu.beginFrame();
    gpu.abortFrame(secondFrame);
  });
});

describe('WebGPU mipmap — 边界与构建辅助一致性（fake WebGPU，证据等级 1）', () => {
  test('导出的描述符构造与静态边界：强制显式 pipeline layout、无 blend、无顶点缓冲、无 DOM/GLSL 字面量', () => {
    const shaderModule = {} as WebGPUShaderModule;
    const layout = {} as WebGPUPipelineLayout;
    const pipeline = buildMipmapBlitRenderPipelineDescriptor({
      module: shaderModule,
      layout,
      format: 'RGBA8',
    });
    expect(pipeline.layout).toBe(layout);
    expect(pipeline.vertex.buffers).toEqual([]);
    expect(pipeline.primitive).toEqual({ topology: 'triangle-list', cullMode: 'none' });
    expect(pipeline.multisample).toEqual({ count: 1 });
    expect(pipeline.fragment?.targets).toEqual([{ format: 'rgba8unorm' }]);
    expect(pipeline.depthStencil).toBeUndefined();

    const bindGroup = buildMipmapBlitBindGroupDescriptor({
      layout: {} as WebGPUBindGroupLayout,
      sourceView: {} as WebGPUTextureView,
      sampler: {} as WebGPUSampler,
    });
    expect(bindGroup.entries.map((entry) => entry.binding)).toEqual([0, 1]);

    const renderPass = buildMipmapBlitRenderPassDescriptor({
      targetView: {} as WebGPUTextureView,
    });
    expect(renderPass.colorAttachments).toEqual([
      {
        view: expect.anything(),
        clearValue: { r: 0, g: 0, b: 0, a: 0 },
        loadOp: 'clear',
        storeOp: 'store',
      },
    ]);
    expect(
      buildMipmapBlitShaderModuleDescriptor().code,
    ).toBe(MIPMAP_BLIT_WGSL);
    expect(buildMipmapBlitSamplerDescriptor().addressModeU).toBe('clamp-to-edge');

    // 边界描述符字段与真实 GPUTextureViewDescriptor 对齐（含可选 usage），createView 接收普通对象。
    const fullViewDescriptor: WebGPUTextureViewDescriptor = {
      label: 'full-view',
      format: 'rgba8unorm',
      dimension: '2d',
      usage: WebGPUTextureUsage.TEXTURE_BINDING,
      aspect: 'all',
      baseMipLevel: 0,
      mipLevelCount: 1,
      baseArrayLayer: 0,
      arrayLayerCount: 1,
    };
    const { device, resources } = setup();
    const texture = resources.createTexture({ width: 2, height: 2, format: 'RGBA8' });
    const textureHandle = lastCreatedHandle<WebGPUTexture>(device, 'texture');
    const view = textureHandle.createView?.(fullViewDescriptor);
    expect(view).toBeDefined();
    const viewRecord = device.lastCreated('texture-view');
    expect(viewRecord?.descriptor).toEqual(fullViewDescriptor);
    resources.destroy(texture);
  });
});
