/**
 * 第三轮独立验收 — WebGL2 前置 API 切片（仅新增测试，不改生产代码）。
 *
 * 只通过公共入口 `packages/graphics/src/index` 驱动，覆盖：
 * - ADR-0016 阶段化 shader + binding meta + 顶点输入布局 + `writeTexture` + BindGroup
 *   的端到端管线，一条 submit/present 合法帧与一条 abortFrame 丢弃帧；
 * - `framesAborted` / `framesSubmitted` / `framesPresented` 与资源显式释放；
 * - `writeTexture` 组合边界与 `formatBytesPerPixel` / RenderTarget 显存估算共享字节表；
 * - 顶点布局未声明 slot 允许、失败 setVertexBuffer 不标记槽位；
 * - `RenderTarget.destroyed` 与 `TransientTargetPool` 在 in-use 目标被外部销毁时的联动；
 * - RenderGraph 已执行 Pass 后 beginPass 抛错：半帧不提交、下一帧正常；
 * - 静态契约：PipelineDesc 不再有 shader / 入口点字段，命令 API 无函数类型参数，
 *   `destroyed` / `abortFrame` / `framesAborted` 已进入接口，池直接读 `destroyed`，
 *   像素格式字节表只有一份。
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as ts from 'typescript';

import { EngineError } from '../packages/core/src/index';
import {
  estimateRenderTargetBytes,
  formatBytesPerPixel,
  NullGraphicsDevice,
  RenderGraph,
  TransientTargetPool,
  type FrameEncoder,
  type PassDesc,
  type PassEncoder,
  type PipelineHandle,
  type RenderPass,
  type RenderTarget,
  type ResourceHandle,
  type ShaderBindingMeta,
  type VertexBufferLayout,
} from '../packages/graphics/src/index';

function expectEngineError(fn: () => unknown, code: EngineError['code']): EngineError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(EngineError);
    const engineError = error as EngineError;
    expect(engineError.code).toBe(code);
    return engineError;
  }
  throw new Error(`expected EngineError(${code}) to be thrown`);
}

const REPO_ROOT = resolve(import.meta.dir, '..');

function parseSource(relativePath: string): ts.SourceFile {
  const path = resolve(REPO_ROOT, relativePath);
  return ts.createSourceFile(
    path,
    readFileSync(path, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
}

function interfaceDecl(source: ts.SourceFile, name: string): ts.InterfaceDeclaration {
  for (const statement of source.statements) {
    if (ts.isInterfaceDeclaration(statement) && statement.name.text === name) return statement;
  }
  throw new Error(`找不到 interface ${name}`);
}

function propertySignature(
  iface: ts.InterfaceDeclaration,
  name: string,
): ts.PropertySignature {
  for (const member of iface.members) {
    if (
      ts.isPropertySignature(member) &&
      ts.isIdentifier(member.name) &&
      member.name.text === name
    ) {
      return member;
    }
  }
  throw new Error(`interface ${iface.name.text} 缺少属性 ${name}`);
}

function methodSignature(
  iface: ts.InterfaceDeclaration,
  name: string,
): ts.MethodSignature {
  for (const member of iface.members) {
    if (
      ts.isMethodSignature(member) &&
      ts.isIdentifier(member.name) &&
      member.name.text === name
    ) {
      return member;
    }
  }
  throw new Error(`interface ${iface.name.text} 缺少方法 ${name}`);
}

function interfaceMemberNames(iface: ts.InterfaceDeclaration): string[] {
  return iface.members.flatMap((member) => {
    if (
      (ts.isPropertySignature(member) || ts.isMethodSignature(member)) &&
      ts.isIdentifier(member.name)
    ) {
      return [member.name.text];
    }
    return [];
  });
}

function countFunctionTypeNodes(source: ts.SourceFile): number {
  let count = 0;
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionTypeNode(node)) count += 1;
    ts.forEachChild(node, visit);
  };
  visit(source);
  return count;
}

describe('第三轮验收 — 端到端：阶段化 shader / 顶点布局 / writeTexture / BindGroup（ADR-0016 + ADR-0017）', () => {
  test('合法帧 submit→present、abortFrame 丢弃半帧、新帧可继续，并显式释放全部资源', () => {
    // 显式声明 GLSL 变体能力：ADR-0016 的阶段化 + naga binding meta 是该能力下的路径。
    const device = new NullGraphicsDevice({
      capabilities: { shaderLanguage: ['glsl-es-300'] },
    });
    expect(device.featureLevel).toBe(0);
    expect(device.caps.shaderLanguage).toEqual(['glsl-es-300']);

    const layout = device.createBindGroupLayout({
      label: 'round3-layout',
      entries: [
        { binding: 0, visibility: ['vertex', 'fragment'], kind: 'uniform-buffer' },
        { binding: 1, visibility: ['fragment'], kind: 'texture' },
        { binding: 2, visibility: ['fragment'], kind: 'sampler' },
      ],
    });

    const uniformBuffer = device.createBuffer({ size: 64, usage: ['uniform'] });
    device.writeBuffer(uniformBuffer, new Float32Array([1, 2, 3, 4]));

    const vertices = device.createBuffer({ size: 64, usage: ['vertex'] });
    device.writeBuffer(vertices, new Float32Array(16));
    const instances = device.createBuffer({ size: 64, usage: ['vertex'] });
    device.writeBuffer(instances, new Float32Array(16));

    const texture = device.createTexture({
      width: 4,
      height: 4,
      format: 'RGBA8',
      usage: ['sampled'],
    });
    const sampler = device.createSampler({});
    // 全量上传，再对同一纹理做子区域 + 自定义 bytesPerRow + 带 byteOffset 的视图上传。
    device.writeTexture(texture, new Uint8Array(64));
    device.writeTexture(texture, new Uint8Array(new ArrayBuffer(28), 8, 20), {
      originX: 1,
      originY: 1,
      width: 2,
      height: 2,
      bytesPerRow: 12,
    });

    const bindGroup = device.createBindGroup({
      layout,
      entries: [
        { binding: 0, buffer: uniformBuffer, offsetBytes: 0, sizeBytes: 16 },
        { binding: 1, texture },
        { binding: 2, sampler },
      ],
    });

    const vertexBindings: ShaderBindingMeta = {
      uniformBlocks: [
        { group: 0, binding: 0, name: 'Globals', glslName: 'Globals_block_0Vertex' },
      ],
      textures: [],
    };
    const fragmentBindings: ShaderBindingMeta = {
      uniformBlocks: [
        { group: 0, binding: 0, name: 'Globals', glslName: 'Globals_block_0Fragment' },
      ],
      textures: [
        {
          kind: 'sampled-texture',
          glslName: '_group_0_binding_1_fs',
          texture: { group: 0, binding: 1, name: 'albedo' },
          sampler: { group: 0, binding: 2, name: 'albedoSampler' },
        },
      ],
    };
    const vertexShader = device.createShader({
      label: 'round3-vs',
      language: 'glsl-es-300',
      stage: 'vertex',
      entryPoint: 'vs_main',
      code: '#version 300 es\nprecision highp float;',
      bindings: vertexBindings,
    });
    const fragmentShader = device.createShader({
      label: 'round3-fs',
      language: 'glsl-es-300',
      stage: 'fragment',
      entryPoint: 'fs_main',
      code: '#version 300 es\nprecision highp float;',
      bindings: fragmentBindings,
    });

    const vertexBuffers: readonly VertexBufferLayout[] = [
      {
        slot: 0,
        arrayStride: 20,
        attributes: [
          { shaderLocation: 0, offset: 0, format: 'float32x3' },
          { shaderLocation: 1, offset: 12, format: 'float32x2' },
        ],
      },
      {
        slot: 1,
        arrayStride: 16,
        stepMode: 'instance',
        attributes: [{ shaderLocation: 2, offset: 0, format: 'float32x4' }],
      },
    ];
    const pipeline = device.createRenderPipeline({
      label: 'round3-pipeline',
      vertexShader,
      fragmentShader,
      bindGroupLayouts: [layout],
      vertexBuffers,
    });
    expect(device.getStats().resourcesCreated).toBe(10);

    const draw = (pass: PassEncoder): void => {
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, bindGroup);
      pass.setVertexBuffer(0, vertices);
      pass.setVertexBuffer(1, instances);
      pass.draw(3, 2);
    };

    // 第 1 帧：合法 beginFrame → beginPass → submit → present。
    const frame1 = device.beginFrame();
    const pass1 = frame1.beginPass({
      targets: [device.getScreenRenderTarget().id],
      clearColor: [0.1, 0.2, 0.3, 1],
    });
    draw(pass1);
    frame1.endPass();
    device.submit(frame1);
    device.present();
    expect(device.getStats()).toMatchObject({
      framesStarted: 1,
      framesSubmitted: 1,
      framesPresented: 1,
      framesAborted: 0,
      passesExecuted: 1,
      drawCalls: 1,
      vertices: 6,
      instances: 2,
    });

    // 第 2 帧：beginFrame → abortFrame，丢弃未提交帧（含其 Pass / draw 统计）。
    const frame2 = device.beginFrame();
    const pass2 = frame2.beginPass({ targets: [device.getScreenRenderTarget().id] });
    draw(pass2);
    frame2.endPass();
    device.abortFrame(frame2);
    expect(device.getStats()).toMatchObject({
      framesStarted: 2,
      framesSubmitted: 1,
      framesPresented: 1,
      framesAborted: 1,
      passesExecuted: 1,
      drawCalls: 1,
      vertices: 6,
      instances: 2,
    });
    // 被 abort 的旧 encoder 不得再用于 Pass / submit / abort。
    expectEngineError(
      () => frame2.beginPass({ targets: [device.getScreenRenderTarget().id] }),
      'INVALID_STATE',
    );
    expectEngineError(() => device.submit(frame2), 'INVALID_STATE');
    expectEngineError(() => device.abortFrame(frame2), 'INVALID_STATE');

    // 第 3 帧：abort 之后仍可开始并完成新帧。
    const frame3 = device.beginFrame();
    const pass3 = frame3.beginPass({ targets: [device.getScreenRenderTarget().id] });
    draw(pass3);
    frame3.endPass();
    device.submit(frame3);
    device.present();
    expect(device.getStats()).toMatchObject({
      framesStarted: 3,
      framesSubmitted: 2,
      framesPresented: 2,
      framesAborted: 1,
      passesExecuted: 2,
      drawCalls: 2,
      vertices: 12,
      instances: 4,
    });

    // 显式释放（不依赖 GC）：所有创建过的资源与屏幕目标。
    const handles: readonly ResourceHandle[] = [
      pipeline,
      bindGroup,
      layout,
      uniformBuffer,
      texture,
      sampler,
      vertices,
      instances,
      vertexShader,
      fragmentShader,
    ];
    for (const handle of handles) device.destroy(handle);
    device.getScreenRenderTarget().destroy();
    expect(device.getStats()).toMatchObject({
      resourcesCreated: 10,
      resourcesDestroyed: 10,
      resourcesLive: 0,
      renderTargetsLive: 0,
    });
  });
});

describe('第三轮验收 — writeTexture 边界与共享格式字节表', () => {
  test('各格式写入所需字节数与 RenderTarget 估算共用同一张每像素字节表', () => {
    const device = new NullGraphicsDevice();
    const formats = ['R8', 'RG8', 'RGBA8', 'RGBA16F'] as const;

    for (const format of formats) {
      const bytesPerPixel = formatBytesPerPixel(format);
      const needed = 2 * 3 * bytesPerPixel;
      // RenderTarget 估算与 writeTexture 使用同一个每像素字节数。
      expect(
        estimateRenderTargetBytes({ width: 2, height: 3, colorFormat: format }),
      ).toBe(needed);

      const texture = device.createTexture({ width: 2, height: 3, format });
      expect(() => device.writeTexture(texture, new Uint8Array(needed))).not.toThrow();
      expectEngineError(
        () => device.writeTexture(texture, new Uint8Array(needed - 1)),
        'INVALID_ARGUMENT',
      );
      device.destroy(texture);
    }
  });

  test('mip + 子区域 + 自定义 bytesPerRow + 带 byteOffset 视图的组合边界', () => {
    const device = new NullGraphicsDevice();
    const mipmapped = device.createTexture({
      width: 8,
      height: 8,
      format: 'RGBA8',
      mipmaps: true,
    });

    // mip 1 为 4×4；子区域 (1,1) 2×2，bytesPerRow=12，需要 12*(2-1)+2*4=20 字节。
    const view = new Uint8Array(new ArrayBuffer(28), 8, 20);
    expect(() =>
      device.writeTexture(mipmapped, view, {
        mipLevel: 1,
        originX: 1,
        originY: 1,
        width: 2,
        height: 2,
        bytesPerRow: 12,
      }),
    ).not.toThrow();
    expectEngineError(
      () =>
        device.writeTexture(mipmapped, new Uint8Array(19), {
          mipLevel: 1,
          originX: 1,
          originY: 1,
          width: 2,
          height: 2,
          bytesPerRow: 12,
        }),
      'INVALID_ARGUMENT',
    );
    // 8×8 的最大 mip 为 3；mip 4 越界。
    expectEngineError(
      () => device.writeTexture(mipmapped, new Uint8Array(4), { mipLevel: 4 }),
      'INVALID_ARGUMENT',
    );

    // mipmaps: false 的纹理只允许 mip 0。
    const singleMip = device.createTexture({ width: 2, height: 2, format: 'RGBA8' });
    expectEngineError(
      () => device.writeTexture(singleMip, new Uint8Array(4), { mipLevel: 1 }),
      'INVALID_ARGUMENT',
    );

    device.destroy(mipmapped);
    device.destroy(singleMip);
  });
});

describe('第三轮验收 — 顶点输入布局边界', () => {
  test('额外未声明 slot 允许；失败的 setVertexBuffer 不标记槽位；声明槽位缺失仍拒绝 draw', () => {
    const device = new NullGraphicsDevice();
    const vertexShader = device.createShader({
      language: 'wgsl',
      stage: 'vertex',
      entryPoint: 'main',
      code: 'fn main() {}',
    });
    const fragmentShader = device.createShader({
      language: 'wgsl',
      stage: 'fragment',
      entryPoint: 'main',
      code: 'fn main() {}',
    });
    const pipeline = device.createRenderPipeline({
      vertexShader,
      fragmentShader,
      vertexBuffers: [
        {
          slot: 0,
          arrayStride: 16,
          attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x4' }],
        },
      ],
    });
    const vertexBuffer = device.createBuffer({ size: 64, usage: ['vertex'] });
    const wrongUsage = device.createBuffer({ size: 64, usage: ['uniform'] });

    const frame = device.beginFrame();
    const pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
    pass.setPipeline(pipeline);

    // 槽位 0 尚未设置 → draw 拒绝。
    expectEngineError(() => pass.draw(3), 'INVALID_STATE');
    // usage 不满足 → 失败且不标记槽位。
    expectEngineError(() => pass.setVertexBuffer(0, wrongUsage), 'INVALID_ARGUMENT');
    expectEngineError(() => pass.draw(3), 'INVALID_STATE');

    // 未在 vertexBuffers 中声明的 slot 3 允许绑定（额外槽位不算错误）。
    expect(() => pass.setVertexBuffer(3, vertexBuffer, 16)).not.toThrow();
    // 越界 slot 被拒绝，且不影响已经绑定的槽位。
    expectEngineError(
      () => pass.setVertexBuffer(device.limits.maxVertexBuffers, vertexBuffer),
      'INVALID_ARGUMENT',
    );
    expectEngineError(() => pass.draw(3), 'INVALID_STATE');

    pass.setVertexBuffer(0, vertexBuffer);
    expect(() => pass.draw(3)).not.toThrow();
    frame.endPass();
    device.submit(frame);
    device.present();
    expect(device.getStats()).toMatchObject({ drawCalls: 1, vertices: 3 });

    device.destroy(vertexBuffer);
    device.destroy(wrongUsage);
    device.destroy(pipeline);
    device.destroy(vertexShader);
    device.destroy(fragmentShader);
    device.getScreenRenderTarget().destroy();
  });
});

describe('第三轮验收 — RenderTarget.destroyed 与 TransientTargetPool 联动', () => {
  test('in-use 目标被外部销毁：destroyed/estimatedBytes/resize 契约、池移除并替换、跨帧复用', () => {
    const device = new NullGraphicsDevice();
    const pool = new TransientTargetPool(device);
    const desc = { width: 32, height: 32, colorFormat: 'RGBA8' as const };

    pool.beginFrame();
    const target = pool.acquire(desc);
    expect(target.destroyed).toBe(false);
    expect(target.estimatedBytes).toBe(4096);

    // 调用方绕过池直接销毁正在使用的目标。
    target.destroy();
    target.destroy(); // destroy 幂等
    expect(target.destroyed).toBe(true);
    expect(target.estimatedBytes).toBe(0);
    expectEngineError(() => target.resize(8, 8), 'INVALID_STATE');

    // 池直接读取 destroyed：目标不再计入存活；release 时从池中移除。
    expect(pool.getStats()).toMatchObject({ live: 0, bytes: 0, inUse: 0, destroyed: 0 });
    pool.release(target);
    expect(pool.getStats()).toMatchObject({ live: 0, bytes: 0, inUse: 0, destroyed: 0 });

    const replacement = pool.acquire(desc);
    expect(replacement).not.toBe(target);
    expect(replacement.destroyed).toBe(false);
    pool.release(replacement);
    pool.endFrame();

    // 下一帧必须复用替换后的存活目标，而不是被外部销毁的目标。
    pool.beginFrame();
    expect(pool.acquire(desc)).toBe(replacement);
    pool.release(replacement);
    pool.endFrame();
    expect(pool.getStats()).toMatchObject({
      live: 1,
      bytes: 4096,
      inUse: 0,
      created: 2,
      reused: 1,
      released: 3,
      destroyed: 0,
    });

    pool.dispose();
    expect(pool.getStats()).toMatchObject({ live: 0, destroyed: 1, disposed: true });
    device.getScreenRenderTarget().destroy();
    expect(device.getStats().renderTargetsLive).toBe(0);
  });
});

describe('第三轮验收 — RenderGraph 半帧异常路径', () => {
  test('首个 Pass 已执行但后续 beginPass 抛错：abort 不提交半帧、统计不落账，下一帧正常', () => {
    // RenderGraph 的归属 / 存活校验已前移到 compile；这里注入第二个 beginPass 失败，
    // 专门覆盖「Pass 已执行后 beginPass 抛错 → abortFrame」的异常路径（ADR-0017）。
    class SecondBeginPassFailingDevice extends NullGraphicsDevice {
      private inner: FrameEncoder | null = null;
      private wrapper: FrameEncoder | null = null;
      private passCalls = 0;

      override beginFrame(): FrameEncoder {
        const inner = super.beginFrame();
        this.inner = inner;
        this.passCalls = 0;
        const wrapper: FrameEncoder = {
          beginPass: (desc: PassDesc): PassEncoder => {
            this.passCalls += 1;
            if (this.passCalls === 2) {
              throw new EngineError('INVALID_STATE', 'injected beginPass failure', {
                hint: '模拟第二个 Pass 的 beginPass 失败',
              });
            }
            return inner.beginPass(desc);
          },
          endPass: () => inner.endPass(),
        };
        this.wrapper = wrapper;
        return wrapper;
      }

      private unwrap(encoder: FrameEncoder): FrameEncoder {
        return encoder === this.wrapper && this.inner !== null ? this.inner : encoder;
      }

      override submit(encoder: FrameEncoder): void {
        super.submit(this.unwrap(encoder));
      }

      override abortFrame(encoder: FrameEncoder): void {
        super.abortFrame(this.unwrap(encoder));
      }
    }

    const device = new SecondBeginPassFailingDevice();
    const validTarget = device.createRenderTarget({ width: 8, height: 8, colorFormat: 'RGBA8' });
    const secondTarget = device.createRenderTarget({ width: 8, height: 8, colorFormat: 'RGBA8' });
    const vertexShader = device.createShader({
      language: 'wgsl',
      stage: 'vertex',
      entryPoint: 'main',
      code: 'fn main() {}',
    });
    const fragmentShader = device.createShader({
      language: 'wgsl',
      stage: 'fragment',
      entryPoint: 'main',
      code: 'fn main() {}',
    });
    const pipeline: PipelineHandle = device.createRenderPipeline({ vertexShader, fragmentShader });
    const observed: string[] = [];

    const drawingPass = (name: string, target: RenderTarget): RenderPass => ({
      name,
      target,
      inputs: [],
      execute: (context) => {
        observed.push(name);
        context.passEncoder.setPipeline(pipeline);
        context.passEncoder.draw(3);
      },
    });

    const graph = new RenderGraph()
      .addPass(drawingPass('first', validTarget))
      .addPass({
        name: 'second',
        target: secondTarget,
        inputs: [],
        execute: () => {
          observed.push('second');
        },
      });

    // 第 1 个 Pass 完整执行，但第 2 个 beginPass 被注入失败（由 finally 结束前一个 Pass 后 abort）。
    expectEngineError(() => graph.execute(device), 'INVALID_STATE');
    expect(observed).toEqual(['first']);
    expect(device.getStats()).toMatchObject({
      framesStarted: 1,
      framesSubmitted: 0,
      framesPresented: 0,
      framesAborted: 1,
      passesExecuted: 0,
      drawCalls: 0,
      vertices: 0,
    });

    // 设备未卡在半帧；下一帧可以正常提交与 present。
    const nextGraph = new RenderGraph().addPass(drawingPass('ok', validTarget));
    expect(nextGraph.execute(device).executed).toEqual(['ok']);
    expect(device.getStats()).toMatchObject({
      framesStarted: 2,
      framesSubmitted: 1,
      framesPresented: 1,
      framesAborted: 1,
      passesExecuted: 1,
      drawCalls: 1,
      vertices: 3,
    });

    device.destroy(pipeline);
    device.destroy(vertexShader);
    device.destroy(fragmentShader);
    validTarget.destroy();
    secondTarget.destroy();
    device.getScreenRenderTarget().destroy();
  });

  test('compile 前移校验：失效 target / input 在 beginFrame 前报 NOT_FOUND，不开启帧', () => {
    const device = new NullGraphicsDevice();
    const liveTarget = device.createRenderTarget({ width: 8, height: 8, colorFormat: 'RGBA8' });
    const deadTarget = device.createRenderTarget({ width: 8, height: 8, colorFormat: 'RGBA8' });
    deadTarget.destroy();

    const graph = new RenderGraph().addPass({
      name: 'dead-target',
      target: deadTarget,
      inputs: [],
      execute: () => {},
    });
    expectEngineError(() => graph.execute(device), 'NOT_FOUND');
    expect(device.getStats()).toMatchObject({
      framesStarted: 0,
      framesSubmitted: 0,
      framesPresented: 0,
      framesAborted: 0,
    });

    const ok = new RenderGraph().addPass({
      name: 'ok',
      target: liveTarget,
      inputs: [],
      execute: () => {},
    });
    expect(ok.execute(device).executed).toEqual(['ok']);
    expect(device.getStats()).toMatchObject({
      framesStarted: 1,
      framesSubmitted: 1,
      framesPresented: 1,
    });

    liveTarget.destroy();
    device.getScreenRenderTarget().destroy();
  });
});

describe('第三轮验收 — 静态契约（ADR-0016 / ADR-0017）', () => {
  test('ShaderDesc 阶段必填、bindings 可选；PipelineDesc 只链接两个阶段，无 shader / 入口点字段', () => {
    const resources = parseSource('packages/graphics/src/api/resources.ts');
    const shaderDesc = interfaceDecl(resources, 'ShaderDesc');
    const pipelineDesc = interfaceDecl(resources, 'PipelineDesc');
    const bindingMeta = interfaceDecl(resources, 'ShaderBindingMeta');

    const stage = propertySignature(shaderDesc, 'stage');
    expect(stage.questionToken).toBeUndefined();
    expect(stage.type?.getText()).toBe('ShaderStage');

    const bindings = propertySignature(shaderDesc, 'bindings');
    expect(bindings.questionToken).toBeDefined();
    expect(bindings.type?.getText()).toBe('ShaderBindingMeta');

    const entryPoint = propertySignature(shaderDesc, 'entryPoint');
    expect(entryPoint.questionToken).toBeDefined();
    expect(entryPoint.type?.getText()).toBe('string');

    expect(interfaceMemberNames(bindingMeta)).toContain('uniformBlocks');
    expect(interfaceMemberNames(bindingMeta)).toContain('textures');

    const pipelineNames = interfaceMemberNames(pipelineDesc);
    expect(pipelineNames).toContain('vertexShader');
    expect(pipelineNames).toContain('fragmentShader');
    for (const oldField of ['shader', 'entryPoint', 'vertexEntryPoint', 'fragmentEntryPoint']) {
      expect(pipelineNames).not.toContain(oldField);
    }
    expect(propertySignature(pipelineDesc, 'vertexShader').type?.getText()).toBe('ShaderHandle');
    expect(propertySignature(pipelineDesc, 'fragmentShader').type?.getText()).toBe('ShaderHandle');
  });

  test('GraphicsDevice.abortFrame / RenderTarget.destroyed / NullGraphicsStats.framesAborted 已进入接口', () => {
    const deviceSource = parseSource('packages/graphics/src/api/device.ts');
    const device = interfaceDecl(deviceSource, 'GraphicsDevice');
    const abortFrame = methodSignature(device, 'abortFrame');
    expect(abortFrame.parameters).toHaveLength(1);
    expect(abortFrame.parameters[0]?.type?.getText()).toBe('FrameEncoder');

    const targetSource = parseSource('packages/graphics/src/api/render-target.ts');
    const target = interfaceDecl(targetSource, 'RenderTarget');
    const destroyed = propertySignature(target, 'destroyed');
    expect(destroyed.questionToken).toBeUndefined();
    expect(destroyed.type?.getText()).toBe('boolean');
    expect(
      destroyed.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ReadonlyKeyword) ?? false,
    ).toBe(true);

    const nullSource = parseSource('packages/graphics/src/null/null-device.ts');
    const stats = interfaceDecl(nullSource, 'NullGraphicsStats');
    expect(interfaceMemberNames(stats)).toContain('framesAborted');
    expect(propertySignature(stats, 'framesAborted').type?.getText()).toBe('number');
  });

  test('命令描述符与编码器没有函数类型成员（无回调命令流）', () => {
    expect(countFunctionTypeNodes(parseSource('packages/graphics/src/api/device.ts'))).toBe(0);
    expect(countFunctionTypeNodes(parseSource('packages/graphics/src/api/resources.ts'))).toBe(0);
  });

  test('像素字节表唯一，TransientTargetPool 直接读 destroyed，RenderGraph 异常路径调用 abortFrame', () => {
    const renderTargetSource = readFileSync(
      resolve(REPO_ROOT, 'packages/graphics/src/api/render-target.ts'),
      'utf8',
    );
    const nullDeviceSource = readFileSync(
      resolve(REPO_ROOT, 'packages/graphics/src/null/null-device.ts'),
      'utf8',
    );
    const transientSource = readFileSync(
      resolve(REPO_ROOT, 'packages/graphics/src/api/transient-targets.ts'),
      'utf8',
    );
    const graphSource = readFileSync(
      resolve(REPO_ROOT, 'packages/graphics/src/api/render-graph.ts'),
      'utf8',
    );

    // 同一张 COLOR_BYTES_PER_PIXEL 同时供 formatBytesPerPixel 与显存估算使用。
    expect(renderTargetSource).toContain('COLOR_BYTES_PER_PIXEL');
    expect(renderTargetSource).toContain('return COLOR_BYTES_PER_PIXEL[format]');
    expect(renderTargetSource).toContain('COLOR_BYTES_PER_PIXEL[desc.colorFormat]');
    // writeTexture 复用共享解析器（resolveTextureWriteLayout 内部走 formatBytesPerPixel），
    // 不在 Null 后端再建第二张像素字节表。
    // 2026-12-16 G2b 前置：writeTexture 布局校验从 Null 后端上移到 api/texture-write.ts 的
    // resolveTextureWriteLayout（WebGL2 与 Null 共用），因此这里断言共享解析器的调用而不是
    // 直接调用 formatBytesPerPixel。
    expect(nullDeviceSource).toContain('resolveTextureWriteLayout(');
    expect(nullDeviceSource).not.toContain('formatBytesPerPixel');
    expect(nullDeviceSource).not.toContain('COLOR_BYTES_PER_PIXEL');

    // 池的存活判断直接读接口字段，不再用 estimatedBytes 估算值猜。
    expect(transientSource).toContain('target.destroyed');
    expect(transientSource).not.toMatch(/estimatedBytes\s*===?\s*0/);

    // RenderGraph 的失败路径不调用 submit，而是 abortFrame；present 在 submit 成功之后。
    expect(graphSource).toContain('device.abortFrame(encoder)');
    expect(graphSource.indexOf('device.present();')).toBeGreaterThan(
      graphSource.indexOf('device.submit(encoder);'),
    );
  });
});
