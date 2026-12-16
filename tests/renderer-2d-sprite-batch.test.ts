/**
 * renderer-2d：SpriteBatch 契约测试（ADR-0022 §2–§4）。
 *
 * 覆盖：
 * - 真实构建 `assets/shaders/sprite-batch.wgsl`（临时目录，不依赖已有 dist）→ GLSL + meta，
 *   `spriteBatchShaderFromGenerated` 加载成功与错误路径；
 * - `computeSpriteQuad`（锚点 / 旋转 / UV / tint）与 Sprite 参数校验；
 * - Null 后端：batching 顺序、相邻同纹理合并 / 不同纹理与非相邻不合并 / 拆批、
 *   单次与累计统计、pending 清空、clear、dispose 幂等与资源无泄漏、构造失败清理、
 *   销毁纹理时设备错误 `NOT_FOUND` 不被吞掉、dispose 后 `INVALID_STATE`；
 * - fake GL（`WebGL2GraphicsDevice` + `FakeWebGL2Context`，证据等级 1）：
 *   真实 naga meta 建管线（UBO size 64 / BindingPlan）、UBO 与顶点上传字节、
 *   drawElements 次数与索引数、bindBufferRange offset/0/64、纹理 / sampler 绑定、
 *   dispose 释放全部自有 GL 对象且不销毁调用方纹理；
 * - 静态边界：renderer-2d 不引用具体后端 / 平台 / node API，不手写 GLSL，
 *   `assets/shaders` 只有 `.wgsl` 源。
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { EngineError } from '../packages/core/src/index';
import {
  ARRAY_BUFFER,
  BLEND,
  CLAMP_TO_EDGE,
  CULL_FACE,
  DEPTH_TEST,
  ELEMENT_ARRAY_BUFFER,
  FLOAT,
  NEAREST,
  NullGraphicsDevice,
  TEXTURE0,
  TEXTURE_2D,
  TEXTURE_MAG_FILTER,
  TEXTURE_MIN_FILTER,
  TEXTURE_WRAP_S,
  TEXTURE_WRAP_T,
  TRIANGLES,
  UNIFORM_BLOCK_DATA_SIZE,
  UNIFORM_BUFFER,
  UNSIGNED_INT,
  WebGL2GraphicsDevice,
  loadNagaShaderMeta,
  type BufferDesc,
  type BufferHandle,
  type GraphicsDevice,
  type LoadedNagaShaderStage,
  type PassEncoder,
  type PipelineDesc,
  type PipelineHandle,
  type TextureHandle,
} from '../packages/graphics/src/index';
import {
  OrthographicCamera2D,
  SpriteBatch,
  computeSpriteQuad,
  spriteBatchShaderFromGenerated,
  type Sprite,
  type SpriteBatchOptions,
  type SpriteBatchShader,
  type SpriteBatchStats,
} from '../packages/renderer-2d/src/index';
import { buildEngineShaders } from '../tools/build-engine-shaders';
import { REPO_ROOT } from '../tools/build-shaders';
import { FakeWebGL2Context, type FakeGLCall } from './fixtures/webgl2-fake-context';

// ── 真实构建 fixture（每个测试文件构建到自己的临时目录） ─────────────

let tempDir = '';
let meta: unknown;
let loadedStages: readonly LoadedNagaShaderStage[] = [];
let generatedFiles: Readonly<Record<string, string>> = {};
let shader!: SpriteBatchShader;
let vertexStage!: LoadedNagaShaderStage;
let fragmentStage!: LoadedNagaShaderStage;

beforeAll(async () => {
  tempDir = mkdtempSync(join(tmpdir(), 'vento-renderer2d-shaders-'));
  await buildEngineShaders({ outputDir: tempDir, verbose: false });
  meta = JSON.parse(readFileSync(join(tempDir, 'sprite-batch.webgl2.meta.json'), 'utf8')) as unknown;
  loadedStages = loadNagaShaderMeta(meta);
  vertexStage = loadedStages.find((stage) => stage.stage === 'vertex')!;
  fragmentStage = loadedStages.find((stage) => stage.stage === 'fragment')!;
  generatedFiles = {
    [vertexStage.file]: readFileSync(join(tempDir, vertexStage.file), 'utf8'),
    [fragmentStage.file]: readFileSync(join(tempDir, fragmentStage.file), 'utf8'),
  };
  shader = spriteBatchShaderFromGenerated(meta, generatedFiles);
});

afterAll(() => {
  if (tempDir.length > 0) {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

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

function expectClose(actual: number, expected: number, tolerance = 1e-4): void {
  expect(Math.abs(actual - expected)).toBeLessThanOrEqual(tolerance);
}

type BatchOverrides = Omit<Partial<SpriteBatchOptions>, 'shader'>;

function createBatch(device: GraphicsDevice, overrides: BatchOverrides = {}): SpriteBatch {
  return new SpriteBatch(device, { shader, ...overrides });
}

function createTexture(device: GraphicsDevice, label: string): TextureHandle {
  return device.createTexture({
    label,
    width: 2,
    height: 2,
    format: 'RGBA8',
    usage: ['sampled'],
  });
}

function makeSprite(texture: TextureHandle, overrides: Partial<Sprite> = {}): Sprite {
  return { texture, x: 0, y: 0, width: 10, height: 10, ...overrides };
}

function makeNullSetup(overrides: BatchOverrides = {}) {
  const device = new NullGraphicsDevice({ screenWidth: 800, screenHeight: 600 });
  const batch = createBatch(device, overrides);
  const camera = new OrthographicCamera2D({ viewportWidth: 800, viewportHeight: 600 });
  return { device, batch, camera };
}

function renderFrame(
  device: GraphicsDevice,
  _camera: OrthographicCamera2D,
  action: (pass: PassEncoder) => SpriteBatchStats,
): SpriteBatchStats {
  const encoder = device.beginFrame();
  const pass = encoder.beginPass({ targets: [device.getScreenRenderTarget().id] });
  try {
    const stats = action(pass);
    encoder.endPass();
    device.submit(encoder);
    device.present();
    return stats;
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
}

function callsOf(gl: FakeWebGL2Context, method: string): readonly FakeGLCall[] {
  return gl.calls.filter((call) => call.method === method);
}

function createdOfKind(gl: FakeWebGL2Context, kind: string) {
  return gl.createdHandles.filter((record) => record.kind === kind);
}

/**
 * fake GL 的 `bufferSubData` 记录的是传入视图的引用；SpriteBatch 复用 scratch
 * 上传多个块，因此测试夹具在调用前做一次字节快照，保证每条调用都可独立断言。
 */
class SnapshotFakeWebGL2Context extends FakeWebGL2Context {
  override bufferSubData(
    target: number,
    dstByteOffset: number,
    srcData: ArrayBuffer | ArrayBufferView,
    srcOffset?: number,
    length?: number,
  ): void {
    let snapshot: ArrayBuffer | ArrayBufferView;
    if (ArrayBuffer.isView(srcData)) {
      snapshot = new Uint8Array(srcData.buffer, srcData.byteOffset, srcData.byteLength).slice();
    } else {
      snapshot = (srcData as ArrayBuffer).slice(0);
    }
    super.bufferSubData(target, dstByteOffset, snapshot, srcOffset, length);
  }
}

function uploadBytes(call: FakeGLCall): Uint8Array {
  const view = call.args[2] as ArrayBufferView;
  return new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
}

function bytesAsFloat32(bytes: Uint8Array): Float32Array {
  const copy = bytes.slice();
  return new Float32Array(copy.buffer, copy.byteOffset, copy.byteLength / 4);
}

function bytesAsUint32(bytes: Uint8Array): Uint32Array {
  const copy = bytes.slice();
  return new Uint32Array(copy.buffer, copy.byteOffset, copy.byteLength / 4);
}

function listFilesRecursive(dir: string): string[] {
  const result: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      result.push(...listFilesRecursive(full));
    } else {
      result.push(full);
    }
  }
  return result;
}

function stripTsComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
}

class FailingPipelineDevice extends NullGraphicsDevice {
  override createRenderPipeline(_desc: PipelineDesc): PipelineHandle {
    throw new EngineError('INVALID_ARGUMENT', 'injected pipeline failure', { hint: 'test only' });
  }
}

class FailingSecondBufferDevice extends NullGraphicsDevice {
  private bufferCalls = 0;

  override createBuffer(desc: BufferDesc): BufferHandle {
    this.bufferCalls += 1;
    if (this.bufferCalls === 2) {
      throw new Error('injected buffer failure');
    }
    return super.createBuffer(desc);
  }
}

// ── 1. 着色器构建物与加载辅助 ────────────────────────────────────────

describe('sprite-batch 构建期着色器与 spriteBatchShaderFromGenerated', () => {
  test('buildEngineShaders 在临时目录生成 vertex/fragment GLSL + meta（不依赖 dist）', () => {
    const vertexPath = join(tempDir, 'sprite-batch.vertex.webgl2.glsl');
    const fragmentPath = join(tempDir, 'sprite-batch.fragment.webgl2.glsl');
    const metaPath = join(tempDir, 'sprite-batch.webgl2.meta.json');
    expect(existsSync(vertexPath)).toBe(true);
    expect(existsSync(fragmentPath)).toBe(true);
    expect(existsSync(metaPath)).toBe(true);
    expect(tempDir.startsWith(REPO_ROOT)).toBe(false);

    expect(generatedFiles[vertexStage.file]).toContain('#version 300 es');
    expect(generatedFiles[fragmentStage.file]).toContain('#version 300 es');
    expect(vertexStage.entryPoint).toBe('vs_main');
    expect(fragmentStage.entryPoint).toBe('fs_main');
    expect(vertexStage.file).toBe('sprite-batch.vertex.webgl2.glsl');
    expect(fragmentStage.file).toBe('sprite-batch.fragment.webgl2.glsl');

    // 实际 meta：Globals 只被 vertex 引用；fragment 只有 sampled texture + sampler。
    expect(loadedStages).toHaveLength(2);
    expect(vertexStage.bindings).toEqual({
      uniformBlocks: [
        {
          group: 0,
          binding: 0,
          name: 'globals',
          glslName: 'Globals_block_0Vertex',
        },
      ],
      textures: [],
    });
    expect(fragmentStage.bindings).toEqual({
      uniformBlocks: [],
      textures: [
        {
          kind: 'sampled-texture',
          glslName: '_group_0_binding_1_fs',
          texture: { group: 0, binding: 1, name: 'albedo' },
          sampler: { group: 0, binding: 2, name: 'albedoSampler' },
        },
      ],
    });
  });

  test('spriteBatchShaderFromGenerated 从 meta + files 正确构造 SpriteBatchShader', () => {
    expect(shader.vertexCode).toBe(generatedFiles[vertexStage.file]!);
    expect(shader.fragmentCode).toBe(generatedFiles[fragmentStage.file]!);
    expect(shader.vertexBindings).toEqual(vertexStage.bindings);
    expect(shader.fragmentBindings).toEqual(fragmentStage.bindings);
    expect(shader.vertexEntryPoint).toBe('vs_main');
    expect(shader.fragmentEntryPoint).toBe('fs_main');
  });

  test('缺文件 / 空代码 / 坏 meta / 非对象 files → INVALID_ARGUMENT（带 hint）', () => {
    const missingFragment = { [vertexStage.file]: generatedFiles[vertexStage.file]! };
    const missingError = expectEngineError(
      () => spriteBatchShaderFromGenerated(meta, missingFragment),
      'INVALID_ARGUMENT',
    );
    expect(missingError.message).toContain(fragmentStage.file);

    const emptyFragment = { ...generatedFiles, [fragmentStage.file]: '   ' };
    expectEngineError(
      () => spriteBatchShaderFromGenerated(meta, emptyFragment),
      'INVALID_ARGUMENT',
    );

    expectEngineError(
      () => spriteBatchShaderFromGenerated(meta, null as unknown as Record<string, string>),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => spriteBatchShaderFromGenerated(meta, [] as unknown as Record<string, string>),
      'INVALID_ARGUMENT',
    );

    expectEngineError(() => spriteBatchShaderFromGenerated(null, generatedFiles), 'INVALID_ARGUMENT');
    expectEngineError(() => spriteBatchShaderFromGenerated({}, generatedFiles), 'INVALID_ARGUMENT');
    expectEngineError(
      () => spriteBatchShaderFromGenerated({ ...(meta as object), schemaVersion: 2 }, generatedFiles),
      'INVALID_ARGUMENT',
    );

    const metaWithoutFragment = {
      ...(meta as Record<string, unknown>),
      stages: loadedStages
        .filter((stage) => stage.stage !== 'fragment')
        .map((stage) => ({
          stage: stage.stage,
          entryPoint: stage.entryPoint,
          file: stage.file,
          uniformBlocks: stage.bindings.uniformBlocks,
          textures: stage.bindings.textures,
        })),
    };
    expectEngineError(
      () => spriteBatchShaderFromGenerated(metaWithoutFragment, generatedFiles),
      'INVALID_ARGUMENT',
    );

    const metaWithoutVertex = {
      ...(meta as Record<string, unknown>),
      stages: loadedStages
        .filter((stage) => stage.stage !== 'vertex')
        .map((stage) => ({
          stage: stage.stage,
          entryPoint: stage.entryPoint,
          file: stage.file,
          uniformBlocks: stage.bindings.uniformBlocks,
          textures: stage.bindings.textures,
        })),
    };
    expectEngineError(
      () => spriteBatchShaderFromGenerated(metaWithoutVertex, generatedFiles),
      'INVALID_ARGUMENT',
    );
  });

  test('静态边界：renderer-2d 无后端 / 平台 / node 依赖与手写 GLSL；assets/shaders 只有 .wgsl', () => {
    const sourceFiles = listFilesRecursive(join(REPO_ROOT, 'packages', 'renderer-2d', 'src')).filter(
      (file) => file.endsWith('.ts'),
    );
    expect(sourceFiles.length).toBeGreaterThanOrEqual(3);
    for (const file of sourceFiles) {
      const raw = readFileSync(file, 'utf8');
      const code = stripTsComments(raw);
      expect(code, file).not.toMatch(/\bWebGL2Context\b/);
      expect(code, file).not.toMatch(/\bWebGL2GraphicsDevice\b/);
      expect(code, file).not.toMatch(/\bNullGraphicsDevice\b/);
      expect(code, file).not.toMatch(/\bnavigator\b/);
      expect(code, file).not.toMatch(/\bdocument\b/);
      expect(code, file).not.toMatch(/\bwindow\b/);
      expect(code, file).not.toMatch(/\bgetError\b/);
      expect(code, file).not.toMatch(/@ventogame\/platform/);
      expect(code, file).not.toMatch(/\bfrom\s+['"]node:/);
      expect(code, file).not.toMatch(/\bimport\s*\(\s*['"]node:/);
      expect(code, file).not.toMatch(/#version\b/);
      // 禁止按后端名分支（例如 backend === 'webgl2' / 'webgpu' / 'null'）。
      expect(code, file).not.toMatch(/(?:backend|Backend)\s*===?\s*['"`]/);
      expect(code, file).not.toMatch(/['"`](?:webgpu|webgl2|null)['"`]\s*===?/);
      expect(code, file).not.toMatch(/===\s*['"`](?:webgpu|webgl2|null)['"`]/);
    }

    const shaderFiles = listFilesRecursive(join(REPO_ROOT, 'assets', 'shaders'));
    expect(shaderFiles.length).toBeGreaterThanOrEqual(1);
    for (const file of shaderFiles) {
      expect(file.endsWith('.wgsl')).toBe(true);
    }
    expect(shaderFiles.some((file) => file.endsWith('sprite-batch.wgsl'))).toBe(true);
  });
});

// ── 2. 顶点计算与参数校验 ────────────────────────────────────────────

describe('Sprite 顶点计算（computeSpriteQuad）与参数校验', () => {
  test('默认锚点左上：TL/TR/BR/BL 顺序、UV v 向上映射、tint 四通道', () => {
    const quad = computeSpriteQuad({
      texture: 1 as TextureHandle,
      x: 10,
      y: 20,
      width: 100,
      height: 50,
      tint: [0.25, 0.5, 0.75, 1],
    });
    expect(quad).toBeInstanceOf(Float32Array);
    expect(quad).toHaveLength(32);
    expect([...quad]).toEqual([
      // TL: (u0, v1) = (0, 1)
      10, 20, 0, 1, 0.25, 0.5, 0.75, 1,
      // TR: (u1, v1) = (1, 1)
      110, 20, 1, 1, 0.25, 0.5, 0.75, 1,
      // BR: (u1, v0) = (1, 0)
      110, 70, 1, 0, 0.25, 0.5, 0.75, 1,
      // BL: (u0, v0) = (0, 0)
      10, 70, 0, 0, 0.25, 0.5, 0.75, 1,
    ]);
  });

  test('缺省 tint 为 [1,1,1,1]、缺省 uvRect 为 0..1；自定义 origin 与 uvRect', () => {
    const centered = computeSpriteQuad({
      texture: 1 as TextureHandle,
      x: 60,
      y: 45,
      width: 100,
      height: 50,
      originX: 0.5,
      originY: 0.5,
    });
    expect([...centered]).toEqual([
      10, 20, 0, 1, 1, 1, 1, 1,
      110, 20, 1, 1, 1, 1, 1, 1,
      110, 70, 1, 0, 1, 1, 1, 1,
      10, 70, 0, 0, 1, 1, 1, 1,
    ]);

    const customUv = computeSpriteQuad({
      texture: 1 as TextureHandle,
      x: 0,
      y: 0,
      width: 8,
      height: 4,
      originX: 1,
      originY: 1,
      uvRect: { u0: 0.25, v0: 0.5, u1: 0.75, v1: 1 },
    });
    expect([...customUv]).toEqual([
      -8, -4, 0.25, 1, 1, 1, 1, 1,
      0, -4, 0.75, 1, 1, 1, 1, 1,
      0, 0, 0.75, 0.5, 1, 1, 1, 1,
      -8, 0, 0.25, 0.5, 1, 1, 1, 1,
    ]);
  });

  test('rotation = 90°（y 向下世界坐标中顺时针）：绕左上角与绕中心', () => {
    const aroundTopLeft = computeSpriteQuad({
      texture: 1 as TextureHandle,
      x: 0,
      y: 0,
      width: 2,
      height: 4,
      rotation: Math.PI / 2,
    });
    // TL(0,0)→(0,0)；TR(2,0)→(0,2)；BR(2,4)→(-4,2)；BL(0,4)→(-4,0)。
    const expectedTopLeft: readonly [number, number][] = [
      [0, 0],
      [0, 2],
      [-4, 2],
      [-4, 0],
    ];
    for (let i = 0; i < 4; i += 1) {
      expectClose(aroundTopLeft[i * 8 + 0]!, expectedTopLeft[i]![0]);
      expectClose(aroundTopLeft[i * 8 + 1]!, expectedTopLeft[i]![1]);
    }

    const aroundCenter = computeSpriteQuad({
      texture: 1 as TextureHandle,
      x: 100,
      y: 100,
      width: 10,
      height: 20,
      originX: 0.5,
      originY: 0.5,
      rotation: Math.PI / 2,
    });
    const expectedCenter: readonly [number, number][] = [
      [110, 95],
      [110, 105],
      [90, 105],
      [90, 95],
    ];
    for (let i = 0; i < 4; i += 1) {
      expectClose(aroundCenter[i * 8 + 0]!, expectedCenter[i]![0]);
      expectClose(aroundCenter[i * 8 + 1]!, expectedCenter[i]![1]);
    }
    // UV 与 tint 不受旋转影响。
    expect([aroundCenter[2], aroundCenter[3]]).toEqual([0, 1]);
    expect([aroundCenter[4], aroundCenter[5], aroundCenter[6], aroundCenter[7]]).toEqual([
      1, 1, 1, 1,
    ]);
  });

  test('非法 Sprite 参数全部 INVALID_ARGUMENT（带 hint），不静默 clamp', () => {
    const base = { texture: 1 as TextureHandle, x: 0, y: 0, width: 10, height: 10 };
    const invalidSprites: readonly unknown[] = [
      null,
      { ...base, texture: 0 },
      { ...base, texture: -1 },
      { ...base, texture: 1.5 },
      { ...base, texture: '1' },
      { ...base, x: NaN },
      { ...base, y: Infinity },
      { ...base, width: 0 },
      { ...base, width: -1 },
      { ...base, width: NaN },
      { ...base, width: Infinity },
      { ...base, height: 0 },
      { ...base, height: -3 },
      { ...base, originX: -0.001 },
      { ...base, originX: 1.001 },
      { ...base, originX: NaN },
      { ...base, originY: -1 },
      { ...base, originY: 2 },
      { ...base, originY: Infinity },
      { ...base, rotation: Infinity },
      { ...base, rotation: NaN },
      { ...base, tint: [1, 1, 1] },
      { ...base, tint: [1, 1, 1, 1, 1] },
      { ...base, tint: 'red' },
      { ...base, tint: [1, NaN, 1, 1] },
      { ...base, tint: [1, 1, 1, Infinity] },
      { ...base, uvRect: null },
      { ...base, uvRect: { u0: 0, v0: 0, u1: 1 } },
      { ...base, uvRect: { u0: 0, v0: 0, u1: NaN, v1: 1 } },
      { ...base, uvRect: { u0: 0, v0: Infinity, u1: 1, v1: 1 } },
    ];
    for (const value of invalidSprites) {
      expectEngineError(() => computeSpriteQuad(value as Sprite), 'INVALID_ARGUMENT');
    }

    // add 校验失败时不得进入 pending。
    const { device, batch } = makeNullSetup();
    expectEngineError(() => batch.add({ ...base, width: 0 } as Sprite), 'INVALID_ARGUMENT');
    expect(batch.getStats().pending).toBe(0);
    batch.dispose();
    expect(device.getStats().resourcesLive).toBe(0);  });
});

// ── 3. Null 后端 batching / 统计 / 生命周期 ─────────────────────────

describe('SpriteBatch（Null 后端）', () => {
  test('构造参数校验：maxSpritesPerDraw / shader / sampler 非法 → INVALID_ARGUMENT', () => {
    const device = new NullGraphicsDevice();
    for (const badMax of [0, -1, 1.5, NaN, Infinity, '16']) {
      expectEngineError(
        () => new SpriteBatch(device, { shader, maxSpritesPerDraw: badMax as number }),
        'INVALID_ARGUMENT',
      );
    }
    expectEngineError(
      () => new SpriteBatch(device, { shader, maxSpritesPerDraw: 600_000 }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => new SpriteBatch(device, null as unknown as SpriteBatchOptions),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => new SpriteBatch(device, { shader: null as unknown as SpriteBatchShader }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        new SpriteBatch(device, {
          shader: { ...shader, vertexCode: '' },
        }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        new SpriteBatch(device, {
          shader: {
            ...shader,
            vertexBindings: null as unknown as SpriteBatchShader['vertexBindings'],
          },
        }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => new SpriteBatch(device, { shader, sampler: null as never }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => new SpriteBatch(device, { shader, sampler: { filter: 'bogus' as never } }),
      'INVALID_ARGUMENT',
    );
    // 构造失败不得残留设备资源（sampler 创建失败时 shaders / layout 已回滚）。
    const failedStats = device.getStats();
    expect(failedStats.resourcesLive).toBe(0);
    expect(failedStats.resourcesDestroyed).toBe(failedStats.resourcesCreated);
  });

  test('空 batch render 返回零统计、不产生绘制调用、不发 GPU 命令', () => {
    const { device, batch, camera } = makeNullSetup();
    const before = device.getStats();
    const stats = renderFrame(device, camera, (pass) => batch.render(pass, camera));
    expect(stats).toEqual({ sprites: 0, batches: 0, drawCalls: 0, vertices: 0, indices: 0 });
    const after = device.getStats();
    expect(after.drawCalls).toBe(before.drawCalls);
    expect(after.vertices).toBe(before.vertices);
    expect(batch.getStats()).toEqual({
      sprites: 0,
      batches: 0,
      drawCalls: 0,
      vertices: 0,
      indices: 0,
      pending: 0,
      disposed: false,
    });
    batch.dispose();
    expect(device.getStats().resourcesLive).toBe(0);
  });

  test('相邻同纹理合并、不同纹理不合并、非相邻同纹理不重排；统计与累计', () => {
    const { device, batch, camera } = makeNullSetup();
    const texA = createTexture(device, 'A');
    const texB = createTexture(device, 'B');

    batch
      .add(makeSprite(texA, { x: 0 }))
      .add(makeSprite(texA, { x: 10 }))
      .add(makeSprite(texB, { x: 20 }))
      .add(makeSprite(texA, { x: 30 }));

    expect(batch.getStats().pending).toBe(4);
    const before = device.getStats();
    const stats = renderFrame(device, camera, (pass) => batch.render(pass, camera));
    // Runs: A(2), B(1), A(1) → 3 逻辑 batches / 3 draws。
    expect(stats).toEqual({
      sprites: 4,
      batches: 3,
      drawCalls: 3,
      vertices: 16,
      indices: 24,
    });
    const after = device.getStats();
    expect(after.drawCalls - before.drawCalls).toBe(3);
    // Null 对 drawIndexed 的 vertices 计数为索引数。
    expect(after.vertices - before.vertices).toBe(24);
    expect(batch.getStats()).toEqual({
      sprites: 4,
      batches: 3,
      drawCalls: 3,
      vertices: 16,
      indices: 24,
      pending: 0,
      disposed: false,
    });

    // 渲染后 pending 清空；空 render 不累加、不 draw。
    const empty = renderFrame(device, camera, (pass) => batch.render(pass, camera));
    expect(empty).toEqual({ sprites: 0, batches: 0, drawCalls: 0, vertices: 0, indices: 0 });
    expect(device.getStats().drawCalls - after.drawCalls).toBe(0);

    // 复用 batch：累计统计继续增长。
    batch.add(makeSprite(texB, { x: 40 }));
    const second = renderFrame(device, camera, (pass) => batch.render(pass, camera));
    expect(second).toEqual({
      sprites: 1,
      batches: 1,
      drawCalls: 1,
      vertices: 4,
      indices: 6,
    });
    expect(batch.getStats()).toEqual({
      sprites: 5,
      batches: 4,
      drawCalls: 4,
      vertices: 20,
      indices: 30,
      pending: 0,
      disposed: false,
    });

    batch.dispose();
    expect(device.getStats().resourcesLive).toBe(2); // 两个调用方纹理仍在
    device.destroy(texA);
    device.destroy(texB);
    expect(device.getStats().resourcesLive).toBe(0);
  });

  test('单个纹理 run 超过 maxSpritesPerDraw 拆块：5 sprites / 上限 2 → 1 batch、3 draws', () => {
    const { device, batch, camera } = makeNullSetup({ maxSpritesPerDraw: 2 });
    const tex = createTexture(device, 'atlas');
    for (let i = 0; i < 5; i += 1) {
      batch.add(makeSprite(tex, { x: i * 10 }));
    }
    const before = device.getStats();
    const stats = renderFrame(device, camera, (pass) => batch.render(pass, camera));
    expect(stats).toEqual({
      sprites: 5,
      batches: 1,
      drawCalls: 3,
      vertices: 20,
      indices: 30,
    });
    expect(device.getStats().drawCalls - before.drawCalls).toBe(3);
    expect(batch.getStats().pending).toBe(0);
    batch.dispose();
    device.destroy(tex);
    expect(device.getStats().resourcesLive).toBe(0);
  });

  test('clear() 清空 pending、不影响累计统计与资源；dispose 后 clear/add/render INVALID_STATE', () => {
    const { device, batch, camera } = makeNullSetup();
    const tex = createTexture(device, 'tex');
    batch.add(makeSprite(tex)).add(makeSprite(tex, { x: 20 }));
    expect(batch.getStats().pending).toBe(2);
    batch.clear();
    batch.clear(); // 幂等
    expect(batch.getStats().pending).toBe(0);

    const empty = renderFrame(device, camera, (pass) => batch.render(pass, camera));
    expect(empty).toEqual({ sprites: 0, batches: 0, drawCalls: 0, vertices: 0, indices: 0 });

    const liveBeforeDispose = device.getStats().resourcesLive;
    expect(liveBeforeDispose).toBe(1 /* texture */ + 8 /* batch 自有句柄 */);
    batch.dispose();
    batch.dispose(); // 幂等
    expect(batch.getStats()).toEqual({
      sprites: 0,
      batches: 0,
      drawCalls: 0,
      vertices: 0,
      indices: 0,
      pending: 0,
      disposed: true,
    });
    expect(device.getStats().resourcesLive).toBe(1);

    expectEngineError(() => batch.add(makeSprite(tex)), 'INVALID_STATE');
    expectEngineError(() => batch.clear(), 'INVALID_STATE');
    expectEngineError(
      () =>
        renderFrame(device, camera, (pass) => batch.render(pass, camera)),
      'INVALID_STATE',
    );
    // 调用方纹理未被 batch.dispose 销毁。
    device.destroy(tex);
    expect(device.getStats().resourcesLive).toBe(0);
  });

  test('dispose 清理缓存的 BindGroup（无设备句柄泄漏）且不销毁纹理', () => {
    const { device, batch, camera } = makeNullSetup();
    const texA = createTexture(device, 'A');
    const texB = createTexture(device, 'B');
    batch.add(makeSprite(texA)).add(makeSprite(texB));
    renderFrame(device, camera, (pass) => batch.render(pass, camera));
    // textures(2) + batch 8 + 两个纹理 BindGroup(2)
    expect(device.getStats().resourcesLive).toBe(12);
    batch.dispose();
    expect(device.getStats().resourcesLive).toBe(2);
    device.destroy(texA);
    device.destroy(texB);
    expect(device.getStats().resourcesLive).toBe(0);
  });

  test('构造中途失败（pipeline / buffer）清理已创建句柄，无泄漏', () => {
    const failPipeline = new FailingPipelineDevice();
    expect(() => createBatch(failPipeline)).toThrow('injected pipeline failure');
    const stats1 = failPipeline.getStats();
    expect(stats1.resourcesLive).toBe(0);
    expect(stats1.resourcesCreated).toBe(4); // vertex shader / fragment shader / layout / sampler
    expect(stats1.resourcesDestroyed).toBe(4);

    const failBuffer = new FailingSecondBufferDevice();
    expect(() => createBatch(failBuffer)).toThrow('injected buffer failure');
    const stats2 = failBuffer.getStats();
    expect(stats2.resourcesLive).toBe(0);
    // shaders(2) + layout + sampler + pipeline + 第一个 buffer(UBO)
    expect(stats2.resourcesCreated).toBe(6);
    expect(stats2.resourcesDestroyed).toBe(6);
  });

  test('已销毁纹理：createBindGroup / draw 的设备错误 NOT_FOUND 不被吞掉', () => {
    const { device, batch, camera } = makeNullSetup();
    const tex = createTexture(device, 'tex');

    // 情形 1：纹理在任何 bind group 创建前销毁 → createBindGroup 抛 NOT_FOUND。
    device.destroy(tex);
    batch.add(makeSprite(tex));
    const error1 = expectEngineError(
      () => renderFrame(device, camera, (pass) => batch.render(pass, camera)),
      'NOT_FOUND',
    );
    expect(error1.code).toBe('NOT_FOUND');
    expect(batch.getStats().pending).toBe(0);

    // 情形 2：已有缓存 BindGroup，之后纹理被销毁 → draw 时校验资源存活抛 NOT_FOUND。
    const tex2 = createTexture(device, 'tex2');
    batch.add(makeSprite(tex2));
    renderFrame(device, camera, (pass) => batch.render(pass, camera));
    device.destroy(tex2);
    batch.add(makeSprite(tex2));
    expectEngineError(
      () => renderFrame(device, camera, (pass) => batch.render(pass, camera)),
      'NOT_FOUND',
    );
    expect(batch.getStats().pending).toBe(0);

    batch.dispose();
    expect(device.getStats().resourcesLive).toBe(0);
  });

  test('render 校验 camera 必须是 OrthographicCamera2D 实例', () => {
    const { device, batch, camera } = makeNullSetup();
    batch.add(makeSprite(createTexture(device, 't')));
    expectEngineError(
      () =>
        renderFrame(device, camera, (pass) =>
          batch.render(pass, null as unknown as OrthographicCamera2D),
        ),
      'INVALID_ARGUMENT',
    );
    // 参数校验失败不应消费 pending（尚未开始 GPU 操作）。
    expect(batch.getStats().pending).toBe(1);
    batch.dispose();
  });
});

// ── 4. fake GL（WebGL2 调用映射，证据等级 1） ───────────────────────

describe('SpriteBatch（fake GL / WebGL2GraphicsDevice，证据等级 1）', () => {
  test('构造：真实 naga meta 建管线（BindingPlan UBO size 64）、sampler 默认值、索引图案', () => {
    const gl = new SnapshotFakeWebGL2Context({
      uniformBlockDataSize: 64,
      drawingBufferWidth: 640,
      drawingBufferHeight: 360,
    });
    const device = new WebGL2GraphicsDevice(gl);
    gl.clearCalls();

    const batch = createBatch(device, { maxSpritesPerDraw: 4 });

    // 实际 meta：fragment 不引用 Globals，因此 BindingPlan 只有一个 vertex UBO block。
    expect(fragmentStage.bindings.uniformBlocks).toHaveLength(0);
    expect(vertexStage.bindings.uniformBlocks).toHaveLength(1);
    expect(callsOf(gl, 'getUniformBlockIndex').map((call) => call.args[1])).toEqual([
      'Globals_block_0Vertex',
    ]);
    const sizeCalls = callsOf(gl, 'getActiveUniformBlockParameter').filter(
      (call) => call.args[2] === UNIFORM_BLOCK_DATA_SIZE,
    );
    expect(sizeCalls).toHaveLength(1);
    expect(callsOf(gl, 'uniformBlockBinding').map((call) => [call.args[1], call.args[2]])).toEqual([
      [0, 0],
    ]);

    // sampler 默认 nearest + clamp-to-edge。
    const samplerRecords = createdOfKind(gl, 'sampler');
    expect(samplerRecords).toHaveLength(1);
    const samplerHandle = samplerRecords[0]!.handle;
    const samplerParams = callsOf(gl, 'samplerParameteri')
      .filter((call) => call.args[0] === samplerHandle)
      .map((call) => [call.args[1], call.args[2]]);
    expect(samplerParams).toEqual([
      [TEXTURE_MIN_FILTER, NEAREST],
      [TEXTURE_MAG_FILTER, NEAREST],
      [TEXTURE_WRAP_S, CLAMP_TO_EDGE],
      [TEXTURE_WRAP_T, CLAMP_TO_EDGE],
    ]);

    // 3 个 buffer：UBO 64 / vertex 4*4*32=512 / index 4*6*4=96；索引图案一次写入。
    expect(createdOfKind(gl, 'buffer')).toHaveLength(3);
    const bufferDataSizes = callsOf(gl, 'bufferData').map((call) => call.args[1]);
    expect(bufferDataSizes).toEqual([64, 512, 96]);
    const indexWrites = callsOf(gl, 'bufferSubData');
    expect(indexWrites).toHaveLength(1);
    expect(indexWrites[0]!.args[1]).toBe(0);
    expect(bytesAsUint32(uploadBytes(indexWrites[0]!))).toEqual(
      new Uint32Array([
        0, 1, 2, 2, 3, 0,
        4, 5, 6, 6, 7, 4,
        8, 9, 10, 10, 11, 8,
        12, 13, 14, 14, 15, 12,
      ]),
    );

    // 2 个 shader（真实 GLSL 源码）+ 1 program。
    expect(createdOfKind(gl, 'shader')).toHaveLength(2);
    expect(createdOfKind(gl, 'program')).toHaveLength(1);
    const shaderSources = callsOf(gl, 'shaderSource').map((call) => call.args[1]);
    expect(shaderSources).toContain(shader.vertexCode);
    expect(shaderSources).toContain(shader.fragmentCode);

    // dispose 释放 batch 创建的所有 GL 对象（uniform-location 为查询结果，不是需 delete 的对象）。
    const batchObjects = gl.createdHandles.filter((record) =>
      ['buffer', 'shader', 'program', 'sampler'].includes(record.kind),
    );
    expect(batchObjects.length).toBe(7);
    batch.dispose();
    for (const record of batchObjects) {
      expect(gl.isHandleDeleted(record.handle)).toBe(true);
    }
    expect(callsOf(gl, 'deleteBuffer')).toHaveLength(3);
    expect(callsOf(gl, 'deleteShader')).toHaveLength(2);
    expect(callsOf(gl, 'deleteProgram')).toHaveLength(1);
    expect(callsOf(gl, 'deleteSampler')).toHaveLength(1);
  });

  test('渲染：UBO 64 字节 / 顶点块字节 / drawElements 次数与索引数 / 绑定与纹理 sampler', () => {
    const gl = new SnapshotFakeWebGL2Context({
      uniformBlockDataSize: 64,
      drawingBufferWidth: 640,
      drawingBufferHeight: 360,
    });
    const device = new WebGL2GraphicsDevice(gl);

    const texA = createTexture(device, 'A');
    const texAObject = createdOfKind(gl, 'texture')[0]!.handle;
    const texB = createTexture(device, 'B');
    const texBObject = createdOfKind(gl, 'texture')[1]!.handle;

    const camera = new OrthographicCamera2D({
      position: { x: 10, y: 20 },
      zoom: 2,
      rotation: Math.PI / 2,
      viewportWidth: 640,
      viewportHeight: 360,
    });

    const bufferCountBefore = createdOfKind(gl, 'buffer').length;
    const batch = createBatch(device, { maxSpritesPerDraw: 4 });
    const batchBuffers = createdOfKind(gl, 'buffer').slice(bufferCountBefore);
    expect(batchBuffers).toHaveLength(3);
    const uboHandle = batchBuffers[0]!.handle;
    const vertexHandle = batchBuffers[1]!.handle;
    const indexHandle = batchBuffers[2]!.handle;
    const samplerHandle = createdOfKind(gl, 'sampler')[0]!.handle;

    const spriteA1 = makeSprite(texA, { x: 5, y: 6, width: 10, height: 20, tint: [1, 0.5, 0.25, 1] });
    const spriteA2 = makeSprite(texA, { x: 40, y: 0, originX: 0.5, originY: 0.5, rotation: Math.PI / 2 });
    const spriteB1 = makeSprite(texB, { x: 100, y: 50, uvRect: { u0: 0, v0: 0, u1: 0.5, v1: 0.5 } });
    batch.add(spriteA1).add(spriteA2).add(spriteB1);

    const encoder = device.beginFrame();
    const pass = encoder.beginPass({
      targets: [device.getScreenRenderTarget().id],
      clearColor: [0, 0, 0, 1],
    });
    gl.clearCalls();

    const stats = batch.render(pass, camera);
    expect(stats).toEqual({
      sprites: 3,
      batches: 2,
      drawCalls: 2,
      vertices: 12,
      indices: 18,
    });

    encoder.endPass();
    device.submit(encoder);
    device.present();

    // 上传：1 次 UBO（64 字节）+ 2 次顶点块（A run 2 sprites = 256 字节；B run 1 sprite = 128 字节）。
    const uploads = callsOf(gl, 'bufferSubData');
    expect(uploads).toHaveLength(3);
    expect(uploads.map((call) => call.args[1])).toEqual([0, 0, 0]);
    expect(uploads.map((call) => uploadBytes(call).byteLength)).toEqual([64, 256, 128]);

    const uboMatrix = bytesAsFloat32(uploadBytes(uploads[0]!));
    expect([...uboMatrix]).toEqual([...camera.getViewProjectionMatrix()]);

    const expectedVerticesA = new Float32Array(64);
    expectedVerticesA.set(computeSpriteQuad(spriteA1), 0);
    expectedVerticesA.set(computeSpriteQuad(spriteA2), 32);
    expect([...bytesAsFloat32(uploadBytes(uploads[1]!))]).toEqual([...expectedVerticesA]);
    expect([...bytesAsFloat32(uploadBytes(uploads[2]!))]).toEqual([
      ...computeSpriteQuad(spriteB1),
    ]);

    // UBO / 顶点缓冲写入绑定到正确的 GL buffer（写一遍 bufferSubData 前的 bindBuffer）。
    const arrayBufferBinds = callsOf(gl, 'bindBuffer')
      .filter((call) => call.args[0] === ARRAY_BUFFER)
      .map((call) => call.args[1]);
    expect(arrayBufferBinds).toContain(vertexHandle);
    expect(arrayBufferBinds).not.toContain(uboHandle);
    expect(arrayBufferBinds).not.toContain(indexHandle);
    const uniformBufferBinds = callsOf(gl, 'bindBuffer')
      .filter((call) => call.args[0] === UNIFORM_BUFFER)
      .map((call) => call.args[1]);
    expect(uniformBufferBinds).toContain(uboHandle);

    // drawElements：2 次，索引数 12 / 6，uint32，offset 0，三角形。
    const draws = callsOf(gl, 'drawElements');
    expect(draws).toHaveLength(2);
    expect(callsOf(gl, 'drawElementsInstanced')).toHaveLength(0);
    expect(draws.map((call) => [call.args[0], call.args[1], call.args[2], call.args[3]])).toEqual([
      [TRIANGLES, 12, UNSIGNED_INT, 0],
      [TRIANGLES, 6, UNSIGNED_INT, 0],
    ]);

    // 每次 draw 解析 BindGroup：UBO bindBufferRange(offset 0, size 64) + 纹理/sampler 绑定。
    const ranges = callsOf(gl, 'bindBufferRange');
    expect(ranges).toHaveLength(2);
    for (const call of ranges) {
      expect(call.args[0]).toBe(UNIFORM_BUFFER);
      expect(call.args[1]).toBe(0);
      expect(call.args[2]).toBe(uboHandle);
      expect(call.args[3]).toBe(0);
      expect(call.args[4]).toBe(64);
    }
    const elementBufferBinds = callsOf(gl, 'bindBuffer').filter(
      (call) => call.args[0] === ELEMENT_ARRAY_BUFFER,
    );
    expect(elementBufferBinds).toHaveLength(2);
    expect(elementBufferBinds.map((call) => call.args[1])).toEqual([indexHandle, indexHandle]);
    expect(callsOf(gl, 'activeTexture').map((call) => call.args[0])).toEqual([TEXTURE0, TEXTURE0]);
    const textureBinds = callsOf(gl, 'bindTexture');
    expect(textureBinds.map((call) => [call.args[0], call.args[1]])).toEqual([
      [TEXTURE_2D, texAObject],
      [TEXTURE_2D, texBObject],
    ]);
    expect(callsOf(gl, 'bindSampler').map((call) => [call.args[0], call.args[1]])).toEqual([
      [0, samplerHandle],
      [0, samplerHandle],
    ]);

    // 顶点输入布局：location 0/1/2, float32x2/float32x2/float32x4, stride 32, offset 0/8/16。
    const attribPointers = callsOf(gl, 'vertexAttribPointer');
    expect(attribPointers.length).toBeGreaterThanOrEqual(3);
    expect(
      attribPointers.slice(0, 3).map((call) => [
        call.args[0],
        call.args[1],
        call.args[2],
        call.args[4],
        call.args[5],
      ]),
    ).toEqual([
      [0, 2, FLOAT, 32, 0],
      [1, 2, FLOAT, 32, 8],
      [2, 4, FLOAT, 32, 16],
    ]);

    // 管线固定状态（ADR-0022 §3）：alpha blend、cull none、depth test off。
    expect(callsOf(gl, 'blendFuncSeparate')[0]!.args).toEqual([0x0302, 0x0303, 0x0001, 0x0303]);
    expect(callsOf(gl, 'disable').map((call) => call.args[0])).toContain(CULL_FACE);
    expect(callsOf(gl, 'disable').map((call) => call.args[0])).toContain(DEPTH_TEST);
    expect(callsOf(gl, 'enable').map((call) => call.args[0])).toContain(BLEND);

    // dispose：释放 batch 自有对象，但不销毁调用方纹理（VAO 是设备级共享状态，不归 batch）。
    const batchObjects = gl.createdHandles.filter((record) =>
      ['buffer', 'shader', 'program', 'sampler'].includes(record.kind),
    );
    expect(batchObjects.length).toBe(7);
    batch.dispose();
    for (const record of batchObjects) {
      expect(gl.isHandleDeleted(record.handle)).toBe(true);
    }
    expect(gl.calls.filter((call) => call.method === 'deleteBuffer')).toHaveLength(3);
    expect(gl.calls.filter((call) => call.method === 'deleteShader')).toHaveLength(2);
    expect(gl.calls.filter((call) => call.method === 'deleteProgram')).toHaveLength(1);
    expect(gl.calls.filter((call) => call.method === 'deleteSampler')).toHaveLength(1);
    expect(gl.isHandleDeleted(texAObject)).toBe(false);
    expect(gl.isHandleDeleted(texBObject)).toBe(false);
    device.destroy(texA);
    device.destroy(texB);
    expect(gl.isHandleDeleted(texAObject)).toBe(true);
    expect(gl.isHandleDeleted(texBObject)).toBe(true);
  });

  test('拆块渲染：maxSpritesPerDraw=2、5 个同纹理 sprite → 3 次 draw（12/12/6），顶点上传 3 块', () => {
    const gl = new SnapshotFakeWebGL2Context({
      uniformBlockDataSize: 64,
      drawingBufferWidth: 640,
      drawingBufferHeight: 360,
    });
    const device = new WebGL2GraphicsDevice(gl);
    const tex = createTexture(device, 'atlas');
    const camera = new OrthographicCamera2D({ viewportWidth: 640, viewportHeight: 360 });
    const batch = createBatch(device, { maxSpritesPerDraw: 2 });

    const sprites: Sprite[] = [];
    for (let i = 0; i < 5; i += 1) {
      const item = makeSprite(tex, { x: i * 32, y: i * 4 });
      sprites.push(item);
      batch.add(item);
    }

    const encoder = device.beginFrame();
    const pass = encoder.beginPass({ targets: [device.getScreenRenderTarget().id] });
    gl.clearCalls();
    const stats = batch.render(pass, camera);
    encoder.endPass();
    device.submit(encoder);
    device.present();

    expect(stats).toEqual({
      sprites: 5,
      batches: 1,
      drawCalls: 3,
      vertices: 20,
      indices: 30,
    });
    const uploads = callsOf(gl, 'bufferSubData');
    expect(uploads.map((call) => uploadBytes(call).byteLength)).toEqual([64, 256, 256, 128]);
    expect(bytesAsFloat32(uploadBytes(uploads[1]!))).toEqual(
      new Float32Array([...computeSpriteQuad(sprites[0]!), ...computeSpriteQuad(sprites[1]!)]),
    );
    expect(bytesAsFloat32(uploadBytes(uploads[2]!))).toEqual(
      new Float32Array([...computeSpriteQuad(sprites[2]!), ...computeSpriteQuad(sprites[3]!)]),
    );
    expect(bytesAsFloat32(uploadBytes(uploads[3]!))).toEqual(computeSpriteQuad(sprites[4]!));

    expect(callsOf(gl, 'drawElements').map((call) => call.args[1])).toEqual([12, 12, 6]);
    expect(callsOf(gl, 'drawElements').map((call) => call.args[3])).toEqual([0, 0, 0]);
    expect(callsOf(gl, 'bindBufferRange')).toHaveLength(3);

    batch.dispose();
    device.destroy(tex);
  });

  test('空 batch 在 fake GL 上不产生绘制 / 上传 / 绑定调用', () => {
    const gl = new SnapshotFakeWebGL2Context({
      uniformBlockDataSize: 64,
      drawingBufferWidth: 640,
      drawingBufferHeight: 360,
    });
    const device = new WebGL2GraphicsDevice(gl);
    const camera = new OrthographicCamera2D({ viewportWidth: 640, viewportHeight: 360 });
    const batch = createBatch(device);

    const encoder = device.beginFrame();
    const pass = encoder.beginPass({ targets: [device.getScreenRenderTarget().id] });
    gl.clearCalls();
    const stats = batch.render(pass, camera);
    encoder.endPass();
    device.submit(encoder);
    device.present();

    expect(stats).toEqual({ sprites: 0, batches: 0, drawCalls: 0, vertices: 0, indices: 0 });
    // endPass / submit / present 只做设备状态查询（isContextLost）；batch 本身不得发任何 GL 命令。
    expect(gl.calls.filter((call) => call.method !== 'isContextLost')).toHaveLength(0);

    batch.dispose();
  });
});
