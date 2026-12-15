/**
 * WebGL2 前置 — 顶点输入布局与 step mode 契约测试。
 *
 * 覆盖：
 * - VertexBufferLayout / VertexAttribute 结构校验（slot / stride / stepMode /
 *   shaderLocation / offset + formatByteSize）；
 * - 管线声明 vertexBuffers 后，draw / drawIndexed 前必须为每个声明 slot 设置 vertex buffer；
 * - 先 setVertexBuffer 后 setPipeline、失败调用保持原状态、切换管线后槽位状态保留；
 * - 未声明 vertexBuffers 的既有管线行为不受影响。
 */

import { describe, expect, test } from 'bun:test';

import { EngineError } from '../packages/core/src/index';
import {
  NULL_GRAPHICS_LIMITS,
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
  const code = 'fn main() {}';
  return {
    vertexShader: device.createShader({
      language: 'wgsl',
      stage: 'vertex',
      entryPoint: 'main',
      code,
    }),
    fragmentShader: device.createShader({
      language: 'wgsl',
      stage: 'fragment',
      entryPoint: 'main',
      code,
    }),
  };
}

describe('顶点输入布局 — 合法声明', () => {
  test('接受多槽位、stepMode、空属性布局与 4 字节对齐 stride', () => {
    const device = new NullGraphicsDevice();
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
      // 无属性的布局允许 stride 为 0。
      { slot: 2, arrayStride: 0, attributes: [] },
      // stride 必须是 4 的倍数。
      {
        slot: 3,
        arrayStride: 8,
        stepMode: 'vertex',
        attributes: [{ shaderLocation: 3, offset: 0, format: 'float32' }],
      },
      // 其余合法格式。
      {
        slot: 4,
        arrayStride: 24,
        attributes: [
          { shaderLocation: 4, offset: 0, format: 'uint8x4' },
          { shaderLocation: 5, offset: 4, format: 'uint16x2' },
          { shaderLocation: 6, offset: 8, format: 'uint16x4' },
          { shaderLocation: 7, offset: 16, format: 'float32x2' },
        ],
      },
    ];

    expect(() =>
      device.createRenderPipeline({ ...createShaders(device), vertexBuffers }),
    ).not.toThrow();
  });
});

describe('顶点输入布局 — 非法声明', () => {
  test('slot / stride / stepMode / shaderLocation / offset / format 非法均报 INVALID_ARGUMENT', () => {
    const device = new NullGraphicsDevice();
    const shaderHandles = createShaders(device);
    const validAttribute = { shaderLocation: 0, offset: 0, format: 'float32' };

    const invalidLayouts: readonly unknown[] = [
      // slot
      [{ slot: -1, arrayStride: 16, attributes: [] }],
      [{ slot: 1.5, arrayStride: 16, attributes: [] }],
      [{ slot: NULL_GRAPHICS_LIMITS.maxVertexBuffers, arrayStride: 16, attributes: [] }],
      [{ slot: '0', arrayStride: 16, attributes: [] }],
      [
        { slot: 0, arrayStride: 16, attributes: [] },
        { slot: 0, arrayStride: 16, attributes: [] },
      ],
      // arrayStride
      [{ slot: 0, arrayStride: -1, attributes: [] }],
      [{ slot: 0, arrayStride: 1.5, attributes: [] }],
      [{ slot: 0, arrayStride: 0, attributes: [validAttribute] }],
      // stepMode
      [{ slot: 0, arrayStride: 16, stepMode: 'constant', attributes: [] }],
      // attributes 结构
      [{ slot: 0, arrayStride: 16, attributes: 'not-an-array' }],
      [{ slot: 0, arrayStride: 16, attributes: [null] }],
      // shaderLocation
      [
        {
          slot: 0,
          arrayStride: 16,
          attributes: [{ shaderLocation: -1, offset: 0, format: 'float32' }],
        },
      ],
      [
        {
          slot: 0,
          arrayStride: 16,
          attributes: [{ shaderLocation: 1.5, offset: 0, format: 'float32' }],
        },
      ],
      [
        {
          slot: 0,
          arrayStride: 16,
          attributes: [
            { shaderLocation: 0, offset: 0, format: 'float32' },
            { shaderLocation: 0, offset: 4, format: 'float32' },
          ],
        },
      ],
      // 跨 vertexBuffers 的 shaderLocation 唯一
      [
        {
          slot: 0,
          arrayStride: 16,
          attributes: [{ shaderLocation: 0, offset: 0, format: 'float32' }],
        },
        {
          slot: 1,
          arrayStride: 16,
          attributes: [{ shaderLocation: 0, offset: 0, format: 'float32' }],
        },
      ],
      // offset
      [
        {
          slot: 0,
          arrayStride: 16,
          attributes: [{ shaderLocation: 0, offset: -1, format: 'float32' }],
        },
      ],
      [
        {
          slot: 0,
          arrayStride: 16,
          attributes: [{ shaderLocation: 0, offset: 1.5, format: 'float32' }],
        },
      ],
      // format
      [
        {
          slot: 0,
          arrayStride: 16,
          attributes: [{ shaderLocation: 0, offset: 0, format: 'float16x4' }],
        },
      ],
      // offset + formatByteSize > arrayStride
      [
        {
          slot: 0,
          arrayStride: 20,
          attributes: [{ shaderLocation: 0, offset: 8, format: 'float32x4' }],
        },
      ],
      // layout 不是对象
      [null],
    ];

    for (const layouts of invalidLayouts) {
      expectEngineError(
        () =>
          device.createRenderPipeline({
            ...shaderHandles,
            vertexBuffers: layouts as readonly VertexBufferLayout[],
          }),
        'INVALID_ARGUMENT',
      );
    }
    expectEngineError(
      () =>
        device.createRenderPipeline({
          ...shaderHandles,
          vertexBuffers: 'not-an-array' as never,
        }),
      'INVALID_ARGUMENT',
    );

    // 失败不创建 pipeline 资源（只有两个 shader）。
    expect(device.getStats().resourcesCreated).toBe(2);
  });
});

describe('顶点缓冲槽位完整性 — draw / drawIndexed', () => {
  const layout: readonly VertexBufferLayout[] = [
    { slot: 0, arrayStride: 16, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x4' }] },
    { slot: 1, arrayStride: 8, attributes: [{ shaderLocation: 1, offset: 0, format: 'float32x2' }] },
  ];

  function setup(): {
    readonly device: NullGraphicsDevice;
    readonly pipelineWithSlots: PipelineHandle;
    readonly pipelineWithoutSlots: PipelineHandle;
    readonly vertexBuffer: BufferHandle;
    readonly indexBuffer: BufferHandle;
  } {
    const device = new NullGraphicsDevice();
    const vertexBuffers = layout;
    const pipelineWithSlots = device.createRenderPipeline({
      ...createShaders(device),
      vertexBuffers,
    });
    const pipelineWithoutSlots = device.createRenderPipeline(createShaders(device));
    const vertexBuffer = device.createBuffer({ size: 64, usage: ['vertex'] });
    const indexBuffer = device.createBuffer({ size: 16, usage: ['index'] });
    return {
      device,
      pipelineWithSlots,
      pipelineWithoutSlots,
      vertexBuffer,
      indexBuffer,
    };
  }

  test('未声明 vertexBuffers 的管线不受影响；声明后所有 slot 必须已设置', () => {
    const { device, pipelineWithSlots, pipelineWithoutSlots, vertexBuffer, indexBuffer } = setup();
    const frame = device.beginFrame();

    // 既有管线：无需任何 vertex buffer 也能 draw。
    let pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
    pass.setPipeline(pipelineWithoutSlots);
    expect(() => pass.draw(3)).not.toThrow();
    frame.endPass();

    pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
    pass.setPipeline(pipelineWithSlots);
    pass.setIndexBuffer(indexBuffer, 'uint16');
    expectEngineError(() => pass.draw(3), 'INVALID_STATE');
    expectEngineError(() => pass.drawIndexed(3), 'INVALID_STATE');
    pass.setVertexBuffer(0, vertexBuffer);
    expectEngineError(() => pass.draw(3), 'INVALID_STATE');
    expectEngineError(() => pass.drawIndexed(3), 'INVALID_STATE');
    pass.setVertexBuffer(1, vertexBuffer);
    expect(() => pass.draw(3)).not.toThrow();
    expect(() => pass.drawIndexed(3)).not.toThrow();
    frame.endPass();

    device.submit(frame);
    device.present();
    expect(device.getStats().drawCalls).toBe(3);
  });

  test('先 setVertexBuffer 后 setPipeline 仍可用；失败的 setVertexBuffer 保持原状态', () => {
    const {
      device,
      pipelineWithSlots,
      vertexBuffer,
      indexBuffer,
    } = setup();

    // 先设置 vertex buffer，再设置管线。
    let frame = device.beginFrame();
    let pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
    pass.setVertexBuffer(0, vertexBuffer);
    pass.setVertexBuffer(1, vertexBuffer);
    expect(() => pass.setPipeline(pipelineWithSlots)).not.toThrow();
    expect(() => pass.draw(3)).not.toThrow();
    frame.endPass();
    device.submit(frame);
    device.present();

    // 失败的 setVertexBuffer（index buffer 缺少 vertex usage）不会把槽位标记为已设置。
    frame = device.beginFrame();
    pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
    pass.setPipeline(pipelineWithSlots);
    expectEngineError(() => pass.setVertexBuffer(0, indexBuffer), 'INVALID_ARGUMENT');
    pass.setVertexBuffer(1, vertexBuffer);
    expectEngineError(() => pass.draw(3), 'INVALID_STATE');
    pass.setVertexBuffer(0, vertexBuffer);
    expect(() => pass.draw(3)).not.toThrow();
    frame.endPass();
    device.submit(frame);
    device.present();

    expect(device.getStats().drawCalls).toBe(2);
  });

  test('切换管线后已设置的槽位状态保留，按当前管线声明检查', () => {
    const {
      device,
      pipelineWithSlots,
      pipelineWithoutSlots,
      vertexBuffer,
    } = setup();
    const frame = device.beginFrame();
    const pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });

    pass.setPipeline(pipelineWithSlots);
    pass.setVertexBuffer(0, vertexBuffer);
    // 未声明 vertexBuffers 的管线不要求槽位。
    pass.setPipeline(pipelineWithoutSlots);
    expect(() => pass.draw(3)).not.toThrow();
    // 切回后 slot 1 仍未设置。
    pass.setPipeline(pipelineWithSlots);
    expectEngineError(() => pass.draw(3), 'INVALID_STATE');
    pass.setVertexBuffer(1, vertexBuffer);
    expect(() => pass.draw(3)).not.toThrow();
    frame.endPass();

    device.submit(frame);
    device.present();
    expect(device.getStats().drawCalls).toBe(2);
  });
});

describe('顶点布局 — WebGPU / WebGL2 共同子集 limits 与对齐', () => {
  test('NULL_GRAPHICS_LIMITS 与默认设备暴露 maxVertexAttributes=16 / maxVertexBufferArrayStride=2048', () => {
    expect(NULL_GRAPHICS_LIMITS.maxVertexAttributes).toBe(16);
    expect(NULL_GRAPHICS_LIMITS.maxVertexBufferArrayStride).toBe(2048);
    const device = new NullGraphicsDevice();
    expect(device.limits.maxVertexAttributes).toBe(16);
    expect(device.limits.maxVertexBufferArrayStride).toBe(2048);
  });

  test('arrayStride / offset 必须 4 字节对齐，受 maxVertexBufferArrayStride 限制，shaderLocation 受 maxVertexAttributes 限制', () => {
    const device = new NullGraphicsDevice();
    const shaderHandles = createShaders(device);
    const invalidLayouts: readonly unknown[] = [
      // arrayStride 未 4 字节对齐。
      [
        {
          slot: 0,
          arrayStride: 7,
          attributes: [{ shaderLocation: 0, offset: 0, format: 'float32' }],
        },
      ],
      // arrayStride 4 字节对齐但超过 maxVertexBufferArrayStride。
      [{ slot: 0, arrayStride: 2048 + 4, attributes: [] }],
      // attribute offset 未 4 字节对齐。
      [
        {
          slot: 0,
          arrayStride: 16,
          attributes: [{ shaderLocation: 0, offset: 2, format: 'float32' }],
        },
      ],
      // shaderLocation 达到 maxVertexAttributes（越界）。
      [
        {
          slot: 0,
          arrayStride: 16,
          attributes: [
            {
              shaderLocation: NULL_GRAPHICS_LIMITS.maxVertexAttributes,
              offset: 0,
              format: 'float32',
            },
          ],
        },
      ],
    ];

    for (const layouts of invalidLayouts) {
      expectEngineError(
        () =>
          device.createRenderPipeline({
            ...shaderHandles,
            vertexBuffers: layouts as readonly VertexBufferLayout[],
          }),
        'INVALID_ARGUMENT',
      );
    }
    expect(device.getStats().resourcesCreated).toBe(2);

    const narrow = new NullGraphicsDevice({
      limits: { maxVertexAttributes: 1, maxVertexBufferArrayStride: 8 },
    });
    const narrowShaders = createShaders(narrow);
    expect(() =>
      narrow.createRenderPipeline({
        ...narrowShaders,
        vertexBuffers: [
          {
            slot: 0,
            arrayStride: 8,
            attributes: [{ shaderLocation: 0, offset: 0, format: 'float32' }],
          },
        ],
      }),
    ).not.toThrow();
    expectEngineError(
      () =>
        narrow.createRenderPipeline({
          ...narrowShaders,
          vertexBuffers: [
            {
              slot: 0,
              arrayStride: 12,
              attributes: [{ shaderLocation: 0, offset: 0, format: 'float32' }],
            },
          ],
        }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        narrow.createRenderPipeline({
          ...narrowShaders,
          vertexBuffers: [
            {
              slot: 0,
              arrayStride: 8,
              attributes: [{ shaderLocation: 1, offset: 0, format: 'float32' }],
            },
          ],
        }),
      'INVALID_ARGUMENT',
    );
  });

  test('setVertexBuffer.offsetBytes 必须 4 字节对齐；失败不覆盖已绑定槽位', () => {
    const device = new NullGraphicsDevice();
    const pipeline = device.createRenderPipeline({
      ...createShaders(device),
      vertexBuffers: [
        {
          slot: 0,
          arrayStride: 8,
          attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x2' }],
        },
      ],
    });
    const vertexBuffer = device.createBuffer({ size: 32, usage: ['vertex'] });

    const frame = device.beginFrame();
    const pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
    pass.setPipeline(pipeline);

    // 槽位未绑定前对齐错误也不会让它变成“已绑定”。
    expectEngineError(() => pass.setVertexBuffer(0, vertexBuffer, 2), 'INVALID_ARGUMENT');
    expectEngineError(() => pass.draw(2), 'INVALID_STATE');

    pass.setVertexBuffer(0, vertexBuffer, 0);
    expect(() => pass.draw(2)).not.toThrow();
    // 失败的对齐设置不覆盖原来的 offset=0 绑定。
    expectEngineError(() => pass.setVertexBuffer(0, vertexBuffer, 4 + 2), 'INVALID_ARGUMENT');
    expect(() => pass.draw(2)).not.toThrow();
    // 4 字节对齐的 offset 合法；32 字节 buffer 足够 offset 8 + 2 个顶点 × stride 8。
    pass.setVertexBuffer(0, vertexBuffer, 8);
    expect(() => pass.draw(2)).not.toThrow();

    frame.endPass();
    device.submit(frame);
    device.present();
    expect(device.getStats().drawCalls).toBe(3);
  });
});
