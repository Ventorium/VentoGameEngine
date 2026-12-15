/**
 * Null 后端 draw 边界校验（WebGL2 前置收口）。
 *
 * 覆盖：
 * - 非索引 draw 按顶点 / 实例布局、stride、firstVertex / vertexCount /
 *   firstInstance / instanceCount 与 setVertexBuffer offset 校验缓冲容量；
 * - 索引 draw 校验索引缓冲容量 `offset + (firstIndex + indexCount) * indexSize`，
 *   以及实例布局与最小顶点（baseVertex）的顶点缓冲边界；
 * - 已知限制：命令流不读回索引值，无法验证索引引用的最大顶点是否越界，
 *   该限制在测试中明确断言（不伪装为已校验）。
 */

import { describe, expect, test } from 'bun:test';

import { EngineError } from '../packages/core/src/index';
import {
  NullGraphicsDevice,
  type BufferHandle,
  type PipelineHandle,
  type ShaderHandle,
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

function createShaders(device: NullGraphicsDevice): {
  readonly vertexShader: ShaderHandle;
  readonly fragmentShader: ShaderHandle;
} {
  return {
    vertexShader: device.createShader({
      language: 'wgsl',
      stage: 'vertex',
      entryPoint: 'vs',
      code: '@vertex fn vs() -> @builtin(position) vec4<f32> { return vec4<f32>(0.0); }',
    }),
    fragmentShader: device.createShader({
      language: 'wgsl',
      stage: 'fragment',
      entryPoint: 'fs',
      code: '@fragment fn fs() -> @location(0) vec4<f32> { return vec4<f32>(1.0); }',
    }),
  };
}

function createPipeline(
  device: NullGraphicsDevice,
  vertexBuffers: readonly VertexBufferLayout[],
): PipelineHandle {
  return device.createRenderPipeline({
    ...createShaders(device),
    vertexBuffers,
  });
}

const VERTEX_STRIDE_8: VertexBufferLayout = {
  slot: 0,
  arrayStride: 8,
  attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x2' }],
};

const VERTEX_STRIDE_16: VertexBufferLayout = {
  slot: 0,
  arrayStride: 16,
  attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x4' }],
};

describe('Null draw 边界 — 非索引 draw 顶点缓冲容量', () => {
  test('按 stride / firstVertex / vertexCount / setVertexBuffer offset 校验顶点缓冲', () => {
    const device = new NullGraphicsDevice();
    const pipeline = createPipeline(device, [VERTEX_STRIDE_8]);
    const vertexBuffer = device.createBuffer({ size: 16, usage: ['vertex'] });

    const frame = device.beginFrame();
    const pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
    pass.setPipeline(pipeline);
    pass.setVertexBuffer(0, vertexBuffer); // offset 0

    // 2 个顶点 × stride 8 = 16 字节，刚好放下。
    expect(() => pass.draw(2)).not.toThrow();
    // 3 个顶点需要 24 字节。
    expectEngineError(() => pass.draw(3), 'INVALID_ARGUMENT');
    // firstVertex 1 + 2 个顶点：最大访问端点 = (1 + 2 - 1) × 8 + 8 = 24。
    expectEngineError(() => pass.draw(2, 1, 1), 'INVALID_ARGUMENT');
    // firstVertex 1 + 1 个顶点：最大访问端点 = 8 + 8 = 16。
    expect(() => pass.draw(1, 1, 1)).not.toThrow();

    pass.setVertexBuffer(0, vertexBuffer, 8);
    // offset 8 + 2 个顶点：8 + (2 - 1) × 8 + 8 = 24 > 16。
    expectEngineError(() => pass.draw(2), 'INVALID_ARGUMENT');
    // offset 8 + 1 个顶点：8 + 0 + 8 = 16。
    expect(() => pass.draw(1)).not.toThrow();

    frame.endPass();
    device.submit(frame);
    device.present();
    // 失败的 draw 不计入统计。
    expect(device.getStats()).toMatchObject({ drawCalls: 3, vertices: 2 + 1 + 1 });
  });

  test('实例布局按 firstInstance / instanceCount 校验，不受 vertexCount 放大', () => {
    const device = new NullGraphicsDevice();
    const pipeline = createPipeline(device, [
      {
        slot: 0,
        arrayStride: 16,
        stepMode: 'instance',
        attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x4' }],
      },
    ]);
    const instanceBuffer = device.createBuffer({ size: 32, usage: ['vertex'] });

    const frame = device.beginFrame();
    const pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
    pass.setPipeline(pipeline);
    pass.setVertexBuffer(0, instanceBuffer);

    // 2 个实例 × 16 = 32。
    expect(() => pass.draw(3, 2)).not.toThrow();
    // 3 个实例需要 48。
    expectEngineError(() => pass.draw(3, 3), 'INVALID_ARGUMENT');
    // firstInstance 1 + 1 个实例：最大端点 = (1 + 1 - 1) × 16 + 16 = 32。
    expect(() => pass.draw(3, 1, 0, 1)).not.toThrow();
    // firstInstance 1 + 2 个实例：48。
    expectEngineError(() => pass.draw(3, 2, 0, 1), 'INVALID_ARGUMENT');

    frame.endPass();
    device.submit(frame);
    device.present();
    expect(device.getStats()).toMatchObject({ drawCalls: 2 });
  });
});

describe('Null draw 边界 — 索引 draw 容量与已知限制', () => {
  test('索引缓冲按 format / offset / firstIndex / indexCount 校验，缺 index buffer 报 INVALID_STATE', () => {
    const device = new NullGraphicsDevice();
    const pipeline = createPipeline(device, [VERTEX_STRIDE_16]);
    const vertexBuffer = device.createBuffer({ size: 16, usage: ['vertex'] });
    const indexBuffer = device.createBuffer({ size: 12, usage: ['index'] });

    const frame = device.beginFrame();
    const pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
    pass.setPipeline(pipeline);
    pass.setVertexBuffer(0, vertexBuffer);

    // drawIndexed 之前必须 setIndexBuffer。
    expectEngineError(() => pass.drawIndexed(1), 'INVALID_STATE');

    pass.setIndexBuffer(indexBuffer, 'uint16');
    // 6 × 2 = 12 字节。
    expect(() => pass.drawIndexed(6)).not.toThrow();
    expectEngineError(() => pass.drawIndexed(7), 'INVALID_ARGUMENT');
    // firstIndex 1 + indexCount 6 = 7 × 2 = 14 > 12。
    expectEngineError(() => pass.drawIndexed(6, 1, 1), 'INVALID_ARGUMENT');

    pass.setIndexBuffer(indexBuffer, 'uint32');
    // 3 × 4 = 12 字节。
    expect(() => pass.drawIndexed(3)).not.toThrow();
    expectEngineError(() => pass.drawIndexed(4), 'INVALID_ARGUMENT');

    pass.setIndexBuffer(indexBuffer, 'uint16', 4);
    // offset 4 + 4 × 2 = 12。
    expect(() => pass.drawIndexed(4)).not.toThrow();
    // offset 4 + 5 × 2 = 14。
    expectEngineError(() => pass.drawIndexed(5), 'INVALID_ARGUMENT');

    frame.endPass();
    device.submit(frame);
    device.present();
    expect(device.getStats()).toMatchObject({ drawCalls: 3 });
  });

  test('索引 draw 校验实例布局与最小顶点（baseVertex）边界；实例不足被拒绝', () => {
    const device = new NullGraphicsDevice();
    const vertexPipeline = createPipeline(device, [VERTEX_STRIDE_16]);
    const instancePipeline = createPipeline(device, [
      {
        slot: 0,
        arrayStride: 16,
        stepMode: 'instance',
        attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x4' }],
      },
    ]);
    const oneVertexBuffer = device.createBuffer({ size: 16, usage: ['vertex'] });
    const oneInstanceBuffer = device.createBuffer({ size: 16, usage: ['vertex'] });
    const indexBuffer = device.createBuffer({ size: 4, usage: ['index'] });

    const frame = device.beginFrame();
    const pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });

    // 顶点布局：baseVertex 1 时最小顶点访问范围 = (1 + 1 - 1) × 16 + 16 = 32 > 16。
    pass.setPipeline(vertexPipeline);
    pass.setVertexBuffer(0, oneVertexBuffer);
    pass.setIndexBuffer(indexBuffer, 'uint16');
    expectEngineError(() => pass.drawIndexed(1, 1, 0, 1), 'INVALID_ARGUMENT');
    expect(() => pass.drawIndexed(1)).not.toThrow();

    // 实例布局：drawIndexed(1, 2) 需要 2 个实例 = 32 字节 > 16。
    pass.setPipeline(instancePipeline);
    pass.setVertexBuffer(0, oneInstanceBuffer);
    expectEngineError(() => pass.drawIndexed(1, 2), 'INVALID_ARGUMENT');
    expect(() => pass.drawIndexed(1, 1)).not.toThrow();

    frame.endPass();
    device.submit(frame);
    device.present();
    expect(device.getStats()).toMatchObject({ drawCalls: 2 });
  });

  test('已知限制：不读索引值，索引引用越界顶点不会被 Null 检测到', () => {
    const device = new NullGraphicsDevice();
    const pipeline = createPipeline(device, [VERTEX_STRIDE_16]);
    // 只有 1 个顶点（16 字节）。
    const vertexBuffer: BufferHandle = device.createBuffer({ size: 16, usage: ['vertex'] });
    const indexBuffer = device.createBuffer({ size: 4, usage: ['index'] });
    // 索引内容指向顶点 1（需要 16..32 字节），但 Null 命令流不读回索引值。
    device.writeBuffer(indexBuffer, new Uint16Array([1, 0]));

    const frame = device.beginFrame();
    const pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
    pass.setPipeline(pipeline);
    pass.setVertexBuffer(0, vertexBuffer);
    pass.setIndexBuffer(indexBuffer, 'uint16');
    // 索引缓冲容量足够、baseVertex=0 最小顶点可容纳；索引值指向越界顶点，
    // 但 Null 无法验证（已知限制），因此这里不会抛错。
    expect(() => pass.drawIndexed(2)).not.toThrow();
    frame.endPass();
    device.submit(frame);
    device.present();
    expect(device.getStats()).toMatchObject({ drawCalls: 1 });
  });
});
