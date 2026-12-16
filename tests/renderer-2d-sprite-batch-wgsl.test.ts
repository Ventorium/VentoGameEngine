/**
 * renderer-2d：SpriteBatch WGSL 着色器语言支持测试（ADR-0008 / ADR-0016 / ADR-0022 / ADR-0024）。
 *
 * 覆盖：
 * - `spriteBatchShaderFromWgsl`：language='wgsl'、vertex/fragment 共用同一 WGSL 源、
 *   默认入口点 vs_main/fs_main 与显式覆盖、bindings 保留且不修改输入、非法参数错误；
 * - 缺省语言兼容：手写 shader 不传 language 与 `spriteBatchShaderFromGenerated` 生成物
 *   都在 `createShader` 收到 `language: 'glsl-es-300'`；
 * - WGSL 路径：同一 Null 设备（L0 caps 含 wgsl）上两次 `createShader` 均收到
 *   `language: 'wgsl'`、相同 WGSL 源码、各自 stage/entryPoint/bindings meta，
 *   `add`/`render` 正常统计、dispose 无资源泄漏；
 * - 设备层校验不由 renderer 重复实现：WGSL 缺入口点 → 设备 `INVALID_ARGUMENT`；
 *   未知语言 → 设备 `CAPABILITY_UNAVAILABLE`；
 * - 静态边界：renderer-2d 源码不嵌入 WGSL 字面量、不按后端名分支。
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { EngineError } from '../packages/core/src/index';
import {
  NullGraphicsDevice,
  WebGPUDevice,
  type PassEncoder,
  type ShaderBindingMeta,
  type ShaderDesc,
  type TextureHandle,
} from '../packages/graphics/src/index';
import {
  OrthographicCamera2D,
  SpriteBatch,
  computeSpriteQuad,
  spriteBatchShaderFromGenerated,
  spriteBatchShaderFromWgsl,
  type SpriteBatchShader,
  type SpriteBatchWgslShaderOptions,
} from '../packages/renderer-2d/src/index';
import { REPO_ROOT } from '../tools/build-shaders';
import { FakeWebGPUDevice, FakeWebGPUScreenProvider } from './fixtures/webgpu-fake-device';

const VERTEX_BINDINGS: ShaderBindingMeta = {
  uniformBlocks: [
    {
      group: 0,
      binding: 0,
      name: 'globals',
      glslName: 'Globals_block_0Vertex',
    },
  ],
  textures: [],
};

const FRAGMENT_BINDINGS: ShaderBindingMeta = {
  uniformBlocks: [],
  textures: [
    {
      kind: 'sampled-texture',
      glslName: '_group_0_binding_1_fs',
      texture: { group: 0, binding: 1, name: 'albedo' },
      sampler: { group: 0, binding: 2, name: 'albedoSampler' },
    },
  ],
};

const WGSL_SOURCE = readFileSync(join(REPO_ROOT, 'assets', 'shaders', 'sprite-batch.wgsl'), 'utf8');

const GLSL_STUB_VERTEX = 'void main() { gl_Position = vec4(0.0); }';
const GLSL_STUB_FRAGMENT = 'out vec4 color; void main() { color = vec4(1.0); }';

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

/** 记录 `createShader` 描述符后转发给真实 Null 校验 / 分配的测试设备。 */
class RecordingNullDevice extends NullGraphicsDevice {
  readonly shaderDescs: ShaderDesc[] = [];

  override createShader(desc: ShaderDesc): ReturnType<NullGraphicsDevice['createShader']> {
    this.shaderDescs.push(desc);
    return super.createShader(desc);
  }
}

function manualGlslShader(): SpriteBatchShader {
  return {
    vertexCode: GLSL_STUB_VERTEX,
    fragmentCode: GLSL_STUB_FRAGMENT,
    vertexBindings: { uniformBlocks: [], textures: [] },
    fragmentBindings: { uniformBlocks: [], textures: [] },
  };
}

function syntheticMeta(): unknown {
  return {
    schemaVersion: 1,
    language: 'glsl-es-300',
    glslVersion: 300,
    stages: [
      {
        stage: 'vertex',
        entryPoint: 'vs_main',
        file: 'sprite-batch.vertex.webgl2.glsl',
        uniformBlocks: [],
        textures: [],
      },
      {
        stage: 'fragment',
        entryPoint: 'fs_main',
        file: 'sprite-batch.fragment.webgl2.glsl',
        uniformBlocks: [],
        textures: [],
      },
    ],
  };
}

function renderOneSprite(device: NullGraphicsDevice, batch: SpriteBatch): void {
  const texture = device.createTexture({
    label: 'wgsl-test-texture',
    width: 2,
    height: 2,
    format: 'RGBA8',
    usage: ['sampled'],
  });
  const camera = new OrthographicCamera2D({ viewportWidth: 320, viewportHeight: 240 });
  batch.add({ texture, x: 0, y: 0, width: 10, height: 10 });

  const encoder = device.beginFrame();
  const pass: PassEncoder = encoder.beginPass({ targets: [device.getScreenRenderTarget().id] });
  let stats;
  try {
    stats = batch.render(pass, camera);
    encoder.endPass();
    device.submit(encoder);
    device.present();
  } catch (error) {
    try {
      encoder.endPass();
    } catch {
      // 已无打开 Pass。
    }
    try {
      device.abortFrame(encoder);
    } catch {
      // best-effort 清理测试帧。
    }
    throw error;
  }
  expect(stats).toEqual({
    sprites: 1,
    batches: 1,
    drawCalls: 1,
    vertices: 4,
    indices: 6,
  });
  batch.dispose();
  device.destroy(texture as TextureHandle);
}

describe('spriteBatchShaderFromWgsl', () => {
  test('返回 language=wgsl、vertex/fragment 共用传入 WGSL 源、默认入口点与 bindings 保留', () => {
    const options: SpriteBatchWgslShaderOptions = {
      vertexBindings: VERTEX_BINDINGS,
      fragmentBindings: FRAGMENT_BINDINGS,
    };
    const before = JSON.stringify(options);

    const shader = spriteBatchShaderFromWgsl(WGSL_SOURCE, options);

    expect(shader.language).toBe('wgsl');
    expect(shader.vertexCode).toBe(WGSL_SOURCE);
    expect(shader.fragmentCode).toBe(WGSL_SOURCE);
    expect(shader.vertexCode).toBe(shader.fragmentCode);
    expect(shader.vertexEntryPoint).toBe('vs_main');
    expect(shader.fragmentEntryPoint).toBe('fs_main');
    expect(shader.vertexBindings).toEqual(VERTEX_BINDINGS);
    expect(shader.fragmentBindings).toEqual(FRAGMENT_BINDINGS);
    // bindings 原样保留（不克隆 / 不修改输入）。
    expect(shader.vertexBindings).toBe(VERTEX_BINDINGS);
    expect(shader.fragmentBindings).toBe(FRAGMENT_BINDINGS);
    expect(JSON.stringify(options)).toBe(before);
  });

  test('显式 vertexEntryPoint / fragmentEntryPoint 覆盖默认入口点', () => {
    const shader = spriteBatchShaderFromWgsl(WGSL_SOURCE, {
      vertexBindings: VERTEX_BINDINGS,
      fragmentBindings: FRAGMENT_BINDINGS,
      vertexEntryPoint: 'vertMain',
      fragmentEntryPoint: 'fragMain',
    });
    expect(shader.language).toBe('wgsl');
    expect(shader.vertexEntryPoint).toBe('vertMain');
    expect(shader.fragmentEntryPoint).toBe('fragMain');
    expect(shader.vertexCode).toBe(WGSL_SOURCE);
    expect(shader.fragmentCode).toBe(WGSL_SOURCE);
  });

  test('空 / 非字符串 code、非法 options / bindings / 入口点 → INVALID_ARGUMENT（带 hint）', () => {
    const options: SpriteBatchWgslShaderOptions = {
      vertexBindings: VERTEX_BINDINGS,
      fragmentBindings: FRAGMENT_BINDINGS,
    };

    for (const badCode of ['', '   \n\t', null, undefined, 42, {}, []]) {
      expectEngineError(
        () => spriteBatchShaderFromWgsl(badCode as unknown as string, options),
        'INVALID_ARGUMENT',
      );
    }

    expectEngineError(
      () => spriteBatchShaderFromWgsl(WGSL_SOURCE, null as unknown as SpriteBatchWgslShaderOptions),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => spriteBatchShaderFromWgsl(WGSL_SOURCE, [] as unknown as SpriteBatchWgslShaderOptions),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        spriteBatchShaderFromWgsl(WGSL_SOURCE, {
          vertexBindings: null,
        } as unknown as SpriteBatchWgslShaderOptions),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        spriteBatchShaderFromWgsl(WGSL_SOURCE, {
          vertexBindings: VERTEX_BINDINGS,
          fragmentBindings: { uniformBlocks: [] } as unknown as ShaderBindingMeta,
        }),
      'INVALID_ARGUMENT',
    );
    for (const badEntry of ['', '   ', null, 42]) {
      expectEngineError(
        () =>
          spriteBatchShaderFromWgsl(WGSL_SOURCE, {
            vertexBindings: VERTEX_BINDINGS,
            fragmentBindings: FRAGMENT_BINDINGS,
            vertexEntryPoint: badEntry as unknown as string,
          }),
        'INVALID_ARGUMENT',
      );
      expectEngineError(
        () =>
          spriteBatchShaderFromWgsl(WGSL_SOURCE, {
            vertexBindings: VERTEX_BINDINGS,
            fragmentBindings: FRAGMENT_BINDINGS,
            fragmentEntryPoint: badEntry as unknown as string,
          }),
        'INVALID_ARGUMENT',
      );
    }
  });
});

describe('SpriteBatch 着色器语言传递（默认 GLSL ES 3.00 与 WGSL）', () => {
  test('缺省 language 的手写 shader → 两次 createShader 仍为 glsl-es-300', () => {
    const device = new RecordingNullDevice({ screenWidth: 320, screenHeight: 240 });
    const batch = new SpriteBatch(device, { shader: manualGlslShader(), label: 'manual' });

    expect(device.shaderDescs).toHaveLength(2);
    expect(device.shaderDescs.map((desc) => desc.language)).toEqual(['glsl-es-300', 'glsl-es-300']);
    expect(device.shaderDescs.map((desc) => desc.stage)).toEqual(['vertex', 'fragment']);
    expect(device.shaderDescs[0]!.label).toBe('manual:vertex');
    expect(device.shaderDescs[1]!.label).toBe('manual:fragment');
    expect(device.shaderDescs[0]!.code).toBe(GLSL_STUB_VERTEX);
    expect(device.shaderDescs[1]!.code).toBe(GLSL_STUB_FRAGMENT);

    batch.dispose();
    expect(device.getStats().resourcesLive).toBe(0);
  });

  test('spriteBatchShaderFromGenerated 明确返回 language=glsl-es-300 并用于 createShader', () => {
    const shader = spriteBatchShaderFromGenerated(syntheticMeta(), {
      'sprite-batch.vertex.webgl2.glsl': GLSL_STUB_VERTEX,
      'sprite-batch.fragment.webgl2.glsl': GLSL_STUB_FRAGMENT,
    });
    expect(shader.language).toBe('glsl-es-300');
    expect(shader.vertexEntryPoint).toBe('vs_main');
    expect(shader.fragmentEntryPoint).toBe('fs_main');

    const device = new RecordingNullDevice({ screenWidth: 320, screenHeight: 240 });
    const batch = new SpriteBatch(device, { shader });
    expect(device.shaderDescs.map((desc) => desc.language)).toEqual(['glsl-es-300', 'glsl-es-300']);
    expect(device.shaderDescs.map((desc) => desc.entryPoint)).toEqual(['vs_main', 'fs_main']);

    batch.dispose();
    expect(device.getStats().resourcesLive).toBe(0);
  });

  test('WGSL 路径：两次 createShader 均 language=wgsl、同一源码、对应 stage 入口点与 bindings；渲染正常', () => {
    const shader = spriteBatchShaderFromWgsl(WGSL_SOURCE, {
      vertexBindings: VERTEX_BINDINGS,
      fragmentBindings: FRAGMENT_BINDINGS,
    });
    const device = new RecordingNullDevice({ screenWidth: 320, screenHeight: 240 });
    const batch = new SpriteBatch(device, { shader });

    expect(device.shaderDescs).toHaveLength(2);
    const [vertexDesc, fragmentDesc] = device.shaderDescs;
    expect(vertexDesc!.language).toBe('wgsl');
    expect(fragmentDesc!.language).toBe('wgsl');
    expect(vertexDesc!.code).toBe(WGSL_SOURCE);
    expect(fragmentDesc!.code).toBe(WGSL_SOURCE);
    expect(vertexDesc!.stage).toBe('vertex');
    expect(fragmentDesc!.stage).toBe('fragment');
    expect(vertexDesc!.entryPoint).toBe('vs_main');
    expect(fragmentDesc!.entryPoint).toBe('fs_main');
    expect(vertexDesc!.bindings).toEqual(VERTEX_BINDINGS);
    expect(fragmentDesc!.bindings).toEqual(FRAGMENT_BINDINGS);
    expect(vertexDesc!.label).toBe('sprite-batch:vertex');
    expect(fragmentDesc!.label).toBe('sprite-batch:fragment');

    renderOneSprite(device, batch);
    expect(device.getStats().resourcesLive).toBe(0);
    expect(device.getStats().drawCalls).toBeGreaterThanOrEqual(1);
  });

  test('WGSL 显式入口点透传到两次 createShader', () => {
    const shader = spriteBatchShaderFromWgsl(WGSL_SOURCE, {
      vertexBindings: VERTEX_BINDINGS,
      fragmentBindings: FRAGMENT_BINDINGS,
      vertexEntryPoint: 'vertMain',
      fragmentEntryPoint: 'fragMain',
    });
    const device = new RecordingNullDevice({ screenWidth: 320, screenHeight: 240 });
    const batch = new SpriteBatch(device, { shader });

    expect(device.shaderDescs.map((desc) => desc.entryPoint)).toEqual(['vertMain', 'fragMain']);
    expect(device.shaderDescs.map((desc) => desc.language)).toEqual(['wgsl', 'wgsl']);

    batch.dispose();
  });

  test('WGSL 缺入口点由设备层拒绝（INVALID_ARGUMENT），renderer 不重复校验且无资源泄漏', () => {
    const device = new RecordingNullDevice({ screenWidth: 320, screenHeight: 240 });
    const shader: SpriteBatchShader = {
      language: 'wgsl',
      vertexCode: WGSL_SOURCE,
      fragmentCode: WGSL_SOURCE,
      vertexBindings: VERTEX_BINDINGS,
      fragmentBindings: FRAGMENT_BINDINGS,
    };

    const error = expectEngineError(
      () => new SpriteBatch(device, { shader }),
      'INVALID_ARGUMENT',
    );
    expect(error.message).toContain('entryPoint');
    // 设备已收到 createShader 调用（说明 renderer 把缺省入口点原样交给设备校验）。
    expect(device.shaderDescs).toHaveLength(1);
    expect(device.shaderDescs[0]!.language).toBe('wgsl');
    expect(device.getStats().resourcesLive).toBe(0);
  });

  test('未知 language 由设备按 caps.shaderLanguage 拒绝（CAPABILITY_UNAVAILABLE）', () => {
    const device = new RecordingNullDevice({ screenWidth: 320, screenHeight: 240 });
    const shader: SpriteBatchShader = {
      ...manualGlslShader(),
      language: 'metal' as unknown as SpriteBatchShader['language'],
    };
    const error = expectEngineError(
      () => new SpriteBatch(device, { shader }),
      'CAPABILITY_UNAVAILABLE',
    );
    expect(error.message).toContain('metal');
    expect(device.shaderDescs).toHaveLength(1);
    expect(device.shaderDescs[0]!.language).toBe('metal' as never);
    expect(device.getStats().resourcesLive).toBe(0);
  });

  test('静态边界：renderer-2d 源码不嵌入 WGSL 字面量 / 后端分支 / node API', () => {
    const raw = readFileSync(
      join(REPO_ROOT, 'packages', 'renderer-2d', 'src', 'sprite-batch.ts'),
      'utf8',
    );
    const code = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    expect(code).not.toMatch(/@vertex\b/);
    expect(code).not.toMatch(/@fragment\b/);
    expect(code).not.toMatch(/\bfn\s+vs_main\b/);
    expect(code).not.toMatch(/\bfn\s+fs_main\b/);
    expect(code).not.toMatch(/\btextureSample\b/);
    expect(code).not.toMatch(/#version\b/);
    expect(code).not.toMatch(/\bfrom\s+['"]node:/);
    expect(code).not.toMatch(/(?:backend|Backend)\s*===?\s*['"`]/);
  });
});

describe('SpriteBatch WGSL 坐标 / UV 约定（ADR-0026）', () => {
  test('WGSL 变体：UBO clip.y 行翻转（等价 naga GL Y flip）、顶点 UV 应用 v=1-v、GL 路径 computeSpriteQuad 不变', () => {
    const camera = new OrthographicCamera2D({ viewportWidth: 320, viewportHeight: 180 });
    const baseMatrix = camera.getViewProjectionMatrix();
    const expectedUbo = new Float32Array(baseMatrix);
    expectedUbo[1] = -expectedUbo[1]!;
    expectedUbo[5] = -expectedUbo[5]!;
    expectedUbo[9] = -expectedUbo[9]!;
    expectedUbo[13] = -expectedUbo[13]!;

    const fake = new FakeWebGPUDevice();
    const screen = new FakeWebGPUScreenProvider({ device: fake, width: 320, height: 180 });
    const gpu = new WebGPUDevice(fake, { screen });
    const texture = gpu.createTexture({
      label: 'wgsl-uv-convention',
      width: 4,
      height: 4,
      format: 'RGBA8',
      usage: ['sampled'],
    });
    const shader = spriteBatchShaderFromWgsl(WGSL_SOURCE, {
      vertexBindings: VERTEX_BINDINGS,
      fragmentBindings: FRAGMENT_BINDINGS,
    });
    const batch = new SpriteBatch(gpu, { shader });
    const sprite = {
      texture,
      x: 10,
      y: 20,
      width: 30,
      height: 40,
      uvRect: { u0: 0.25, v0: 0.125, u1: 0.75, v1: 0.875 },
    };
    // 公开辅助函数仍返回引擎 UV 约定（GL 路径不变）：TL=(u0,v1) / BR=(u1,v0)。
    const engineQuad = computeSpriteQuad(sprite);
    expect(Array.from(engineQuad.subarray(2, 4))).toEqual([0.25, 0.875]);
    expect(Array.from(engineQuad.subarray(18, 20))).toEqual([0.75, 0.125]);

    batch.add(sprite);
    const encoder = gpu.beginFrame();
    const pass = encoder.beginPass({ targets: [gpu.getScreenRenderTarget().id] });
    const stats = batch.render(pass, camera);
    encoder.endPass();
    gpu.submit(encoder);
    gpu.present();
    expect(stats).toEqual({ sprites: 1, batches: 1, drawCalls: 1, vertices: 4, indices: 6 });

    const writes = fake.queueCalls.filter(
      (call): call is Extract<(typeof fake.queueCalls)[number], { kind: 'writeBuffer' }> =>
        call.kind === 'writeBuffer',
    );
    const uboWrite = writes.find((call) => {
      const data = call.data as ArrayBufferView;
      return data.byteLength === 64;
    });
    const vertexWrite = writes.find((call) => {
      const data = call.data as ArrayBufferView;
      return data.byteLength === 4 * 32;
    });
    expect(uboWrite).toBeDefined();
    expect(vertexWrite).toBeDefined();
    expect(Array.from(uboWrite!.data as Float32Array)).toEqual(Array.from(expectedUbo));
    // 确认与相机原始矩阵不同（GL 路径仍写原始矩阵，见 fake GL 测试）。
    expect(Array.from(uboWrite!.data as Float32Array)).not.toEqual(Array.from(baseMatrix));
    expect(Array.from(vertexWrite!.data as Float32Array)).toEqual([
      // TL：x, y, u0, 1 - v1, tint
      10, 20, 0.25, 0.125, 1, 1, 1, 1,
      // TR：u1, 1 - v1
      40, 20, 0.75, 0.125, 1, 1, 1, 1,
      // BR：u1, 1 - v0
      40, 60, 0.75, 0.875, 1, 1, 1, 1,
      // BL：u0, 1 - v0
      10, 60, 0.25, 0.875, 1, 1, 1, 1,
    ]);

    batch.dispose();
    gpu.destroy(texture);
  });
});
