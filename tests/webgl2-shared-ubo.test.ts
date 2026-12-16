/**
 * 真实 naga meta 的跨阶段共享 UBO 回归测试（G2d 发现的生产 bug 修复）。
 *
 * 证据等级：fake GL（等级 1）证明管线创建对每个阶段的 GLSL block 名分别查询、
 * 校验 size 并绑定到同一 binding point；真实驱动接受度与像素结果由
 * `tools/spikes/webgl2-pixels` 的真实 headless Chrome 验证覆盖。
 */

import { describe, expect, test } from 'bun:test';

import { EngineError } from '../packages/core/src/index';
import {
  NULL_GRAPHICS_LIMITS,
  UNIFORM_BLOCK_DATA_SIZE,
  WebGL2GraphicsDevice,
  buildWebGL2BindingPlan,
  L0_CAPABILITIES,
  type BindGroupLayoutDesc,
  type ShaderBindingMeta,
} from '../packages/graphics/src/index';
import { FakeWebGL2Context, type FakeGLCall } from './fixtures/webgl2-fake-context';

function expectEngineError(fn: () => unknown, code: EngineError['code']): EngineError {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(EngineError);
  const engineError = caught as EngineError;
  expect(engineError.code).toBe(code);
  expect(engineError.hint).toBeTruthy();
  return engineError;
}

const SHARED_LAYOUT: BindGroupLayoutDesc = {
  entries: [{ binding: 0, visibility: ['vertex', 'fragment'], kind: 'uniform-buffer' }],
};

const REALISTIC_VERTEX_META: ShaderBindingMeta = {
  uniformBlocks: [
    { group: 0, binding: 0, name: 'globals', glslName: 'Globals_block_0Vertex' },
  ],
  textures: [],
};

const REALISTIC_FRAGMENT_META: ShaderBindingMeta = {
  uniformBlocks: [
    { group: 0, binding: 0, name: 'globals', glslName: 'Globals_block_0Fragment' },
  ],
  textures: [],
};

function makePipeline(gl: FakeWebGL2Context) {
  const device = new WebGL2GraphicsDevice(gl);
  const vs = device.createShader({
    language: 'glsl-es-300',
    stage: 'vertex',
    code: 'void main() {}',
    bindings: REALISTIC_VERTEX_META,
  });
  const fs = device.createShader({
    language: 'glsl-es-300',
    stage: 'fragment',
    code: 'void main() {}',
    bindings: REALISTIC_FRAGMENT_META,
  });
  const layout = device.createBindGroupLayout(SHARED_LAYOUT);
  return {
    device,
    pipeline: device.createRenderPipeline({
      vertexShader: vs,
      fragmentShader: fs,
      bindGroupLayouts: [layout],
    }),
  };
}

describe('WebGL2 跨阶段共享 UBO（真实 naga per-stage block 名）', () => {
  test('BindingPlan 同一 (group,binding) 允许各阶段不同 GLSL block 名，只占一个 binding point', () => {
    const plan = buildWebGL2BindingPlan({
      layouts: [SHARED_LAYOUT],
      vertex: REALISTIC_VERTEX_META,
      fragment: REALISTIC_FRAGMENT_META,
      caps: L0_CAPABILITIES,
      limits: NULL_GRAPHICS_LIMITS,
      uniformBlockSizes: { '0:0': 80 },
    });
    expect(plan.uniformBlocks).toHaveLength(1);
    expect(plan.uniformBlocks[0]).toEqual({
      group: 0,
      binding: 0,
      glslName: 'Globals_block_0Vertex',
      glslNames: {
        vertex: 'Globals_block_0Vertex',
        fragment: 'Globals_block_0Fragment',
      },
      stages: ['vertex', 'fragment'],
      bindingPoint: 0,
      dataSizeBytes: 80,
    });
    expect(Object.isFrozen(plan.uniformBlocks[0]?.glslNames)).toBe(true);
  });

  test('createRenderPipeline 为两个阶段的 block index 分别查询 size 并绑定同一 binding point', () => {
    const gl = new FakeWebGL2Context({ uniformBlockDataSize: 80 });
    const { device, pipeline } = makePipeline(gl);
    expect(pipeline).toBeDefined();
    expect(device.backend).toBe('webgl2');

    const indexCalls = gl.calls.filter((call) => call.method === 'getUniformBlockIndex');
    expect(indexCalls.map((call) => call.args[1])).toEqual([
      'Globals_block_0Vertex',
      'Globals_block_0Fragment',
    ]);

    const sizeCalls = gl.calls.filter(
      (call) => call.method === 'getActiveUniformBlockParameter' && call.args[2] === UNIFORM_BLOCK_DATA_SIZE,
    );
    expect(sizeCalls).toHaveLength(2);
    expect(sizeCalls.map((call) => call.args[1])).toEqual([0, 1]);

    const bindCalls = gl.calls.filter((call) => call.method === 'uniformBlockBinding');
    expect(bindCalls.map((call) => [call.args[1], call.args[2]])).toEqual([
      [0, 0],
      [1, 0],
    ]);
  });

  test('同一 (group,binding) 指向不同 WGSL uniform 变量名 → INVALID_ARGUMENT', () => {
    const gl = new FakeWebGL2Context({ uniformBlockDataSize: 80 });
    const device = new WebGL2GraphicsDevice(gl);
    const vs = device.createShader({
      language: 'glsl-es-300',
      stage: 'vertex',
      code: 'void main() {}',
      bindings: {
        uniformBlocks: [
          { group: 0, binding: 0, name: 'globals', glslName: 'Globals_block_0Vertex' },
        ],
        textures: [],
      },
    });
    const fs = device.createShader({
      language: 'glsl-es-300',
      stage: 'fragment',
      code: 'void main() {}',
      bindings: {
        uniformBlocks: [
          { group: 0, binding: 0, name: 'material', glslName: 'Material_block_0Fragment' },
        ],
        textures: [],
      },
    });
    const layout = device.createBindGroupLayout(SHARED_LAYOUT);
    expectEngineError(
      () =>
        device.createRenderPipeline({
          vertexShader: vs,
          fragmentShader: fs,
          bindGroupLayouts: [layout],
        }),
      'INVALID_ARGUMENT',
    );
  });

  test('各阶段同名 UBO 的 UNIFORM_BLOCK_DATA_SIZE 不一致 → INVALID_ARGUMENT', () => {
    const gl = new FakeWebGL2Context({
      uniformBlockDataSizes: {
        Globals_block_0Vertex: 80,
        Globals_block_0Fragment: 64,
      },
    });
    const device = new WebGL2GraphicsDevice(gl);
    const vs = device.createShader({
      language: 'glsl-es-300',
      stage: 'vertex',
      code: 'void main() {}',
      bindings: REALISTIC_VERTEX_META,
    });
    const fs = device.createShader({
      language: 'glsl-es-300',
      stage: 'fragment',
      code: 'void main() {}',
      bindings: REALISTIC_FRAGMENT_META,
    });
    const layout = device.createBindGroupLayout(SHARED_LAYOUT);
    const error = expectEngineError(
      () =>
        device.createRenderPipeline({
          vertexShader: vs,
          fragmentShader: fs,
          bindGroupLayouts: [layout],
        }),
      'INVALID_ARGUMENT',
    );
    expect(error.message).toContain('UNIFORM_BLOCK_DATA_SIZE');
    expect(error.details).toMatchObject({ existingSize: 80, size: 64 });
    const deleteProgram = gl.calls.filter((call: FakeGLCall) => call.method === 'deleteProgram');
    expect(deleteProgram.length).toBeGreaterThanOrEqual(1);
  });
});
