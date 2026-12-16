/**
 * `@ventogame/text` — 图集上传、文本精灵与 SpriteBatch 集成测试（证据等级 1）。
 *
 * 覆盖：
 * - `uploadFontAtlas` / `FontAtlasTexture`：Null 设备参数记录、WebGL2 fake GL 上传
 *   （RGBA8、texStorage2D / texSubImage2D 逐字节、UNPACK_ROW_LENGTH、deleteTexture）、
 *   WebGPU fake 设备（描述符 / writeTexture / 设备层行序归一化 / destroy）、
 *   上传失败先销毁再重抛、destroy 失败不覆盖原错误、createTexture 失败无残留、
 *   dispose 幂等与释放后 INVALID_STATE 访问语义；
 * - `buildTextSprites`：顺序、uvRect、tint、偏移、锚点、缩放、空格 / 空文本跳过、参数校验；
 * - UV 方向：`computeSpriteQuad` 的 TL=(u0,v1) 采样到图集字形顶部行（非镜像）；
 * - `addTextToBatch` 与真实 `SpriteBatch` + Null 设备渲染一帧（统计 / 资源生命周期）；
 * - Typewriter → layoutVisible → buildTextSprites 集成。
 */

import { describe, expect, test } from 'bun:test';

import { EngineError } from '../packages/core/src/index';
import {
  NullGraphicsDevice,
  WebGL2GraphicsDevice,
  WebGPUDevice,
  WebGPUTextureUsage,
  type GraphicsDevice,
  type ResourceHandle,
  type TextureDesc,
  type TextureHandle,
  type TextureWriteOptions,
} from '../packages/graphics/src/index';
import {
  OrthographicCamera2D,
  SpriteBatch,
  computeSpriteQuad,
  type SpriteBatchShader,
} from '../packages/renderer-2d/src/index';
import {
  BUILTIN_5X7_FONT,
  Typewriter,
  addTextToBatch,
  buildGlyphAtlas,
  buildTextSprites,
  layoutText,
  uploadFontAtlas,
  uvRectOfGlyph,
  type FontAtlas,
} from '../packages/text/src/index';
import { FakeWebGL2Context, type FakeGLCall } from './fixtures/webgl2-fake-context';
import { FakeWebGPUDevice, FakeWebGPUScreenProvider } from './fixtures/webgpu-fake-device';

function expectEngineError(fn: () => unknown, code: EngineError['code'] = 'INVALID_ARGUMENT'): EngineError {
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

function expectThrows(fn: () => unknown): unknown {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeDefined();
  return caught;
}

function glCalls(gl: FakeWebGL2Context, method: string): readonly FakeGLCall[] {
  return gl.calls.filter((call) => call.method === method);
}

function glCreatedCount(gl: FakeWebGL2Context, kind: 'texture' | 'buffer'): number {
  return gl.createdHandles.filter((record) => record.kind === kind).length;
}

function glDeletedCount(gl: FakeWebGL2Context, kind: 'texture' | 'buffer'): number {
  return gl.deletedHandles.filter((record) => record.kind === kind).length;
}

function glLiveCount(gl: FakeWebGL2Context, kind: 'texture' | 'buffer'): number {
  let live = 0;
  for (const record of gl.createdHandles) {
    if (record.kind !== kind) continue;
    if (!gl.isHandleDeleted(record.handle)) live += 1;
  }
  return live;
}

class RecordingNullDevice extends NullGraphicsDevice {
  readonly textureDescs: TextureDesc[] = [];
  readonly textureWrites: {
    readonly handle: TextureHandle;
    readonly data: ArrayBuffer | ArrayBufferView;
    readonly options: TextureWriteOptions | undefined;
  }[] = [];
  readonly destroyed: ResourceHandle[] = [];

  override createTexture(desc: TextureDesc): TextureHandle {
    this.textureDescs.push(desc);
    return super.createTexture(desc);
  }

  override writeTexture(
    handle: TextureHandle,
    data: ArrayBuffer | ArrayBufferView,
    options?: TextureWriteOptions,
  ): void {
    this.textureWrites.push({ handle, data, options });
    super.writeTexture(handle, data, options);
  }

  override destroy(handle: ResourceHandle): void {
    this.destroyed.push(handle);
    super.destroy(handle);
  }
}

class WriteFailNullDevice extends NullGraphicsDevice {
  readonly writeError = new Error('text-write-fail');
  readonly destroyError = new Error('text-destroy-fail');
  failDestroy = false;
  createCount = 0;
  destroyCount = 0;

  override createTexture(desc: TextureDesc): TextureHandle {
    this.createCount += 1;
    return super.createTexture(desc);
  }

  override writeTexture(): void {
    throw this.writeError;
  }

  override destroy(handle: ResourceHandle): void {
    this.destroyCount += 1;
    if (this.failDestroy) throw this.destroyError;
    super.destroy(handle);
  }
}

class CreateFailNullDevice extends NullGraphicsDevice {
  readonly createError = new Error('text-create-fail');

  override createTexture(): TextureHandle {
    throw this.createError;
  }
}

const GLSL_STUB_VERTEX = 'void main() { gl_Position = vec4(0.0); }';
const GLSL_STUB_FRAGMENT = 'out vec4 color; void main() { color = vec4(1.0); }';

const STUB_SHADER: SpriteBatchShader = {
  vertexCode: GLSL_STUB_VERTEX,
  fragmentCode: GLSL_STUB_FRAGMENT,
  vertexBindings: { uniformBlocks: [], textures: [] },
  fragmentBindings: { uniformBlocks: [], textures: [] },
};

function webgpuEnv(): { fake: FakeWebGPUDevice; device: WebGPUDevice } {
  const fake = new FakeWebGPUDevice();
  const screen = new FakeWebGPUScreenProvider({ device: fake });
  return { fake, device: new WebGPUDevice(fake, { screen }) };
}

function sampleAtlasNearest(atlas: FontAtlas, u: number, v: number): number {
  const x = Math.min(atlas.width - 1, Math.max(0, Math.floor(u * atlas.width)));
  const row = Math.min(atlas.height - 1, Math.max(0, Math.floor(v * atlas.height)));
  return atlas.data[(row * atlas.width + x) * 4 + 3]!;
}

describe('uploadFontAtlas — Null 设备参数与显式生命周期', () => {
  test('createTexture / writeTexture 参数、uvRectOf / glyph、dispose 幂等与释放后访问', () => {
    const device = new RecordingNullDevice();
    const atlas = buildGlyphAtlas({ characters: 'AB' });
    const resource = uploadFontAtlas(device, atlas, { label: 'hud-font' });

    expect(resource).toBeInstanceOf(Object);
    expect(resource.disposed).toBe(false);
    expect(resource.width).toBe(13);
    expect(resource.height).toBe(9);
    expect(resource.label).toBe('hud-font');
    expect(resource.atlas).toBe(atlas);
    const handle = resource.texture;
    expect(typeof handle).toBe('number');
    expect(Number.isSafeInteger(handle)).toBe(true);
    expect(handle).toBeGreaterThan(0);
    expect(device.getStats().resourcesLive).toBe(1);

    expect(device.textureDescs).toHaveLength(1);
    const desc = device.textureDescs[0]!;
    expect(desc).toMatchObject({
      label: 'hud-font',
      width: 13,
      height: 9,
      format: 'RGBA8',
      sampleCount: 1,
      usage: ['sampled', 'copy-dst'],
    });
    expect(desc.mipmaps).toBeUndefined();

    expect(device.textureWrites).toHaveLength(1);
    const write = device.textureWrites[0]!;
    expect(write.handle).toBe(handle);
    expect(write.options).toEqual({
      mipLevel: 0,
      width: 13,
      height: 9,
      bytesPerRow: 13 * 4,
    });
    expect(Array.from(write.data as Uint8Array)).toEqual(Array.from(atlas.data));

    expect(resource.uvRectOf('A')).toEqual(uvRectOfGlyph(atlas, 'A'));
    expect(resource.glyph('B')).toEqual(atlas.glyphs.get('B')!);
    expectEngineError(() => resource.uvRectOf('Z'));
    expectEngineError(() => resource.glyph('Z'));
    expectEngineError(() => resource.glyph('AB'));

    resource.dispose();
    expect(resource.disposed).toBe(true);
    expect(device.destroyed).toEqual([handle]);
    expect(device.getStats().resourcesLive).toBe(0);
    // 幂等：第二次 dispose 不重复 destroy
    resource.dispose();
    expect(device.destroyed).toEqual([handle]);

    // 释放后元数据仍可读；句柄 / UV / glyph / assertAlive 抛 INVALID_STATE
    expect(resource.width).toBe(13);
    expect(resource.height).toBe(9);
    expect(resource.label).toBe('hud-font');
    expect(resource.atlas).toBe(atlas);
    expectEngineError(() => resource.texture, 'INVALID_STATE');
    expectEngineError(() => resource.uvRectOf('A'), 'INVALID_STATE');
    expectEngineError(() => resource.glyph('A'), 'INVALID_STATE');
    expectEngineError(() => resource.assertAlive(), 'INVALID_STATE');
  });

  test('缺省 label / 自定义 usage / 非法选项与设备 / 尺寸预检', () => {
    const device = new RecordingNullDevice();
    const atlas = buildGlyphAtlas({ characters: 'A' });
    const defaulted = uploadFontAtlas(device, atlas);
    expect(defaulted.label).toBe('font-atlas');
    expect(device.textureDescs[0]!.usage).toEqual(['sampled', 'copy-dst']);
    defaulted.dispose();

    const custom = uploadFontAtlas(device, atlas, {
      label: '',
      usage: ['sampled'],
    });
    expect(custom.label).toBe('font-atlas');
    expect(device.textureDescs[1]!.usage).toEqual(['sampled']);
    custom.dispose();

    expectEngineError(() => uploadFontAtlas(null as never, atlas));
    expectEngineError(() => uploadFontAtlas({} as never, atlas));
    expectEngineError(() => uploadFontAtlas(device, null as never));
    expectEngineError(() => uploadFontAtlas(device, {} as never));
    expectEngineError(() => uploadFontAtlas(device, atlas, null as never));
    expectEngineError(() => uploadFontAtlas(device, atlas, [] as never));
    expectEngineError(() => uploadFontAtlas(device, atlas, { label: 123 as never }));
    expectEngineError(() => uploadFontAtlas(device, atlas, { usage: 'sampled' as never }));
    expectEngineError(() => uploadFontAtlas(device, atlas, { usage: [123 as never] }));
    expect(device.textureDescs).toHaveLength(2);

    // 设备 maxTextureDimension2D 不足：在 createTexture 之前拒绝
    const tinyDevice = {
      limits: { maxTextureDimension2D: 4 },
      createTexture: () => {
        throw new Error('should not create');
      },
      writeTexture: () => undefined,
      destroy: () => undefined,
    } as unknown as GraphicsDevice;
    const error = expectEngineError(() => uploadFontAtlas(tinyDevice, atlas));
    expect(error.message).toContain('maxTextureDimension2D');

    // 设备不支持的 usage 由设备层拒绝（透传，不创建资源）
    expectEngineError(() =>
      uploadFontAtlas(device, atlas, { usage: ['bogus' as never] }),
    );
    expect(device.getStats().resourcesLive).toBe(0);
  });

  test('writeTexture 失败先销毁并重抛原错误；destroy 失败不覆盖原错误；createTexture 失败无残留', () => {
    const atlas = buildGlyphAtlas({ characters: 'A' });

    const writeFail = new WriteFailNullDevice();
    const err1 = expectThrows(() => uploadFontAtlas(writeFail, atlas));
    expect(err1).toBe(writeFail.writeError);
    expect(writeFail.createCount).toBe(1);
    expect(writeFail.destroyCount).toBe(1);
    expect(writeFail.getStats().resourcesLive).toBe(0);

    const bothFail = new WriteFailNullDevice();
    bothFail.failDestroy = true;
    const err2 = expectThrows(() => uploadFontAtlas(bothFail, atlas));
    expect(err2).toBe(bothFail.writeError);
    expect(bothFail.createCount).toBe(1);
    expect(bothFail.destroyCount).toBe(1);

    const createFail = new CreateFailNullDevice();
    const err3 = expectThrows(() => uploadFontAtlas(createFail, atlas));
    expect(err3).toBe(createFail.createError);
    expect(createFail.getStats().resourcesLive).toBe(0);
  });
});

describe('uploadFontAtlas — WebGL2 fake GL（证据等级 1）', () => {
  test('RGBA8 纹理创建 / texSubImage2D 逐字节 / UNPACK_ROW_LENGTH / dispose deleteTexture 幂等', () => {
    const gl = new FakeWebGL2Context();
    const device = new WebGL2GraphicsDevice(gl);
    const atlas = buildGlyphAtlas({ characters: 'A', padding: 1 });
    const resource = uploadFontAtlas(device, atlas, { label: 'gl-atlas' });

    expect(glCreatedCount(gl, 'texture')).toBe(1);
    expect(glCreatedCount(gl, 'buffer')).toBe(0);
    expect(glCalls(gl, 'createTexture')).toHaveLength(1);
    const storage = glCalls(gl, 'texStorage2D');
    expect(storage).toHaveLength(1);
    expect(storage[0]?.args[1]).toBe(1); // mip levels
    expect(storage[0]?.args[3]).toBe(atlas.width);
    expect(storage[0]?.args[4]).toBe(atlas.height);

    const upload = glCalls(gl, 'texSubImage2D');
    expect(upload).toHaveLength(1);
    expect(upload[0]?.args[1]).toBe(0); // mipLevel
    expect(upload[0]?.args[2]).toBe(0);
    expect(upload[0]?.args[3]).toBe(0);
    expect(upload[0]?.args[4]).toBe(atlas.width);
    expect(upload[0]?.args[5]).toBe(atlas.height);
    expect(Array.from(upload[0]?.args[8] as Uint8Array)).toEqual(Array.from(atlas.data));
    const rowLengthCalls = glCalls(gl, 'pixelStorei').filter((call) => call.args[1] !== 1);
    expect(rowLengthCalls.some((call) => call.args[1] === atlas.width)).toBe(true);
    expect(glCalls(gl, 'generateMipmap')).toHaveLength(0);
    expect(glDeletedCount(gl, 'texture')).toBe(0);

    resource.dispose();
    expect(glDeletedCount(gl, 'texture')).toBe(1);
    expect(glLiveCount(gl, 'texture')).toBe(0);
    expect(glCalls(gl, 'deleteTexture')).toHaveLength(1);
    resource.dispose();
    expect(glCalls(gl, 'deleteTexture')).toHaveLength(1);
  });

  test('WebGL2 fake GL：writeTexture 失败销毁纹理；createTexture 失败无 delete；delete 失败保留原错误', () => {
    const atlas = buildGlyphAtlas({ characters: 'A' });

    class FailingWriteGL extends FakeWebGL2Context {
      failDelete = false;
      readonly writeError = new Error('gl-text-write-fail');
      readonly deleteError = new Error('gl-text-delete-fail');

      override texSubImage2D(
        ..._args: Parameters<FakeWebGL2Context['texSubImage2D']>
      ): void {
        throw this.writeError;
      }

      override deleteTexture(
        texture: Parameters<FakeWebGL2Context['deleteTexture']>[0],
      ): void {
        if (this.failDelete) throw this.deleteError;
        super.deleteTexture(texture);
      }
    }

    const gl = new FailingWriteGL();
    const device = new WebGL2GraphicsDevice(gl);
    const err = expectThrows(() => uploadFontAtlas(device, atlas));
    expect(err).toBe(gl.writeError);
    expect(glCreatedCount(gl, 'texture')).toBe(1);
    expect(glDeletedCount(gl, 'texture')).toBe(1);
    expect(glLiveCount(gl, 'texture')).toBe(0);

    gl.failDelete = true;
    const err2 = expectThrows(() => uploadFontAtlas(device, atlas));
    expect(err2).toBe(gl.writeError);

    class FailingCreateGL extends FakeWebGL2Context {
      readonly createError = new Error('gl-text-create-fail');
      override createTexture(): ReturnType<FakeWebGL2Context['createTexture']> {
        throw this.createError;
      }
    }
    const glCreate = new FailingCreateGL();
    const err3 = expectThrows(() => uploadFontAtlas(new WebGL2GraphicsDevice(glCreate), atlas));
    expect(err3).toBe(glCreate.createError);
    expect(glCreatedCount(glCreate, 'texture')).toBe(0);
    expect(glDeletedCount(glCreate, 'texture')).toBe(0);
  });
});

describe('uploadFontAtlas — WebGPU fake 设备（证据等级 1）', () => {
  test('纹理描述符 / writeTexture（数据不预翻转，由设备层归一化）/ dispose destroy 幂等', () => {
    const { fake, device } = webgpuEnv();
    const atlas = buildGlyphAtlas({ characters: 'A', padding: 1 });
    expect(atlas.height).toBeGreaterThan(1);
    const resource = uploadFontAtlas(device, atlas, { label: 'gpu-atlas' });

    const creation = fake.createdOf('texture');
    expect(creation).toHaveLength(1);
    const descriptor = creation[0]!.descriptor as {
      label: string;
      size: { width: number; height: number; depthOrArrayLayers: number };
      format: string;
      usage: number;
      mipLevelCount: number;
      sampleCount: number;
    };
    expect(descriptor.label).toBe('gpu-atlas');
    expect(descriptor.size).toEqual({
      width: atlas.width,
      height: atlas.height,
      depthOrArrayLayers: 1,
    });
    expect(descriptor.format).toBe('rgba8unorm');
    expect(descriptor.mipLevelCount).toBe(1);
    expect(descriptor.sampleCount).toBe(1);
    expect((descriptor.usage & WebGPUTextureUsage.TEXTURE_BINDING) !== 0).toBe(true);
    expect((descriptor.usage & WebGPUTextureUsage.COPY_DST) !== 0).toBe(true);
    expect((descriptor.usage & WebGPUTextureUsage.RENDER_ATTACHMENT) === 0).toBe(true);

    const writes = fake.queueCalls.filter((call) => call.kind === 'writeTexture');
    expect(writes).toHaveLength(1);
    const write = writes[0];
    if (write === undefined || write.kind !== 'writeTexture') throw new Error('missing writeTexture');
    expect(write.dataLayout).toEqual({
      offset: 0,
      bytesPerRow: atlas.width * 4,
      rowsPerImage: atlas.height,
    });
    expect(write.size).toEqual({
      width: atlas.width,
      height: atlas.height,
      depthOrArrayLayers: 1,
    });
    expect(write.destination.mipLevel).toBe(0);
    expect(write.destination.origin).toEqual([0, 0, 0]);
    // 设备层按 ADR-0026 对写入区域翻转行序：上传字节第 0 行 = atlas.data 最后一行。
    const uploaded = write.data as Uint8Array;
    const rowBytes = atlas.width * 4;
    expect(uploaded.length).toBe(atlas.data.length);
    expect(Array.from(uploaded.subarray(0, rowBytes))).toEqual(
      Array.from(atlas.data.subarray((atlas.height - 1) * rowBytes, atlas.height * rowBytes)),
    );
    expect(fake.destroyed.filter((record) => record.kind === 'texture')).toHaveLength(0);

    resource.dispose();
    expect(fake.destroyed.filter((record) => record.kind === 'texture')).toHaveLength(1);
    resource.dispose();
    expect(fake.destroyed.filter((record) => record.kind === 'texture')).toHaveLength(1);
  });

  test('WebGPU fake：writeTexture 失败销毁已创建纹理并重抛', () => {
    const { fake, device } = webgpuEnv();
    const atlas = buildGlyphAtlas({ characters: 'A' });
    fake.failNext('write-texture', new Error('gpu-text-write-fail'));
    const error = expectThrows(() => uploadFontAtlas(device, atlas));
    expect(error).toBeInstanceOf(EngineError);
    expect(fake.createdOf('texture')).toHaveLength(1);
    expect(fake.destroyed.filter((record) => record.kind === 'texture')).toHaveLength(1);
  });
});

describe('buildTextSprites — 精灵生成、UV 方向与参数校验', () => {
  const atlas = buildGlyphAtlas();
  const texture = 77 as TextureHandle;

  test('每字形一个 sprite（空格跳过）、顺序与 uvRect 与 layout 一致', () => {
    const layout = layoutText('A B\nCD', { atlas });
    const sprites = buildTextSprites(layout, texture);
    expect(sprites).toHaveLength(4);
    expect(sprites.map((sprite) => sprite.texture)).toEqual([texture, texture, texture, texture]);
    expect(sprites.map((sprite) => [sprite.x, sprite.y, sprite.width, sprite.height])).toEqual([
      [0, 0, 5, 7],
      [12, 0, 5, 7],
      [0, 9, 5, 7],
      [6, 9, 5, 7],
    ]);
    for (let i = 0; i < sprites.length; i += 1) {
      const glyph = layout.glyphs[i]!;
      expect(sprites[i]!.uvRect).toEqual({
        u0: glyph.uvRect.u0,
        v0: glyph.uvRect.v0,
        u1: glyph.uvRect.u1,
        v1: glyph.uvRect.v1,
      });
      expect(sprites[i]!.tint).toEqual([1, 1, 1, 1]);
    }
    // 空格不产生 sprite
    expect(sprites.map((sprite) => sprite.uvRect)).not.toContainEqual(
      uvRectOfGlyph(atlas, ' '),
    );
  });

  test('tint / 世界偏移 / 锚点 / 缩放', () => {
    const layout = layoutText('AB', { atlas }); // width 12, height 9, glyph A x0 B x6
    expect(layout.width).toBe(12);
    expect(layout.height).toBe(9);

    const tinted = buildTextSprites(layout, texture, {
      x: 100,
      y: 50,
      tint: [1, 0.5, 0.25, 0.8],
    });
    expect(tinted.map((sprite) => [sprite.x, sprite.y])).toEqual([
      [100, 50],
      [106, 50],
    ]);
    expect(tinted[0]!.tint).toEqual([1, 0.5, 0.25, 0.8]);
    expect(tinted[1]!.tint).toEqual([1, 0.5, 0.25, 0.8]);

    const bottomRight = buildTextSprites(layout, texture, {
      x: 100,
      y: 50,
      anchorX: 1,
      anchorY: 1,
    });
    expect(bottomRight.map((sprite) => [sprite.x, sprite.y])).toEqual([
      [88, 41],
      [94, 41],
    ]);

    const centered = buildTextSprites(layout, texture, {
      x: 100,
      y: 50,
      anchorX: 0.5,
      anchorY: 0.5,
    });
    expect(centered.map((sprite) => [sprite.x, sprite.y])).toEqual([
      [94, 45.5],
      [100, 45.5],
    ]);

    const scaled = buildTextSprites(layout, texture, { x: 10, y: 20, scale: 2 });
    expect(scaled.map((sprite) => [sprite.x, sprite.y, sprite.width, sprite.height])).toEqual([
      [10, 20, 10, 14],
      [22, 20, 10, 14],
    ]);
    expect(scaled[0]!.uvRect).toEqual(uvRectOfGlyph(atlas, 'A'));

    const scaledAnchored = buildTextSprites(layout, texture, {
      x: 100,
      y: 100,
      anchorX: 1,
      anchorY: 1,
      scale: 2,
    });
    expect(scaledAnchored.map((sprite) => [sprite.x, sprite.y, sprite.width, sprite.height])).toEqual([
      [76, 82, 10, 14],
      [88, 82, 10, 14],
    ]);
  });

  test('空文本 / 仅空格 / 仅换行不产生 sprite；返回独立数组', () => {
    expect(buildTextSprites(layoutText('', { atlas }), texture)).toEqual([]);
    expect(buildTextSprites(layoutText('   ', { atlas }), texture)).toEqual([]);
    expect(buildTextSprites(layoutText('\n\n', { atlas }), texture)).toEqual([]);
    const layout = layoutText('A', { atlas });
    const first = buildTextSprites(layout, texture);
    const second = buildTextSprites(layout, texture);
    expect(first).not.toBe(second);
    expect(first[0]).not.toBe(second[0]);
    expect(first[0]!.uvRect).not.toBe(second[0]!.uvRect);
  });

  test('UV 方向：Sprite 四边形 TL 取 (u0,v1) 并采样到图集字形顶部行（非镜像）', () => {
    const localAtlas = buildGlyphAtlas({ characters: 'A', padding: 1 });
    const layout = layoutText('A', { atlas: localAtlas });
    const sprites = buildTextSprites(layout, texture);
    expect(sprites).toHaveLength(1);
    const sprite = sprites[0]!;
    const quad = computeSpriteQuad(sprite);
    // 顶点顺序 TL → TR → BR → BL；每顶点 8 float [x,y,u,v,r,g,b,a]
    const tlU = quad[2]!;
    const tlV = quad[3]!;
    const brU = quad[16 + 2]!;
    const brV = quad[16 + 3]!;
    // computeSpriteQuad 输出 Float32Array：按 float32 精度比较 UV
    expect(tlU).toBeCloseTo(sprite.uvRect!.u0, 6);
    expect(tlV).toBeCloseTo(sprite.uvRect!.v1, 6);
    expect(brU).toBeCloseTo(sprite.uvRect!.u1, 6);
    expect(brV).toBeCloseTo(sprite.uvRect!.v0, 6);
    expect(tlV).toBeGreaterThan(brV);

    const glyph = localAtlas.glyphs.get('A')!;
    const px = 1 / localAtlas.width;
    const py = 1 / localAtlas.height;
    // 屏幕顶部顶点（TL）向内半像素采样 = 字形自上而下顶行 col0（'.' 灭）
    expect(sampleAtlasNearest(localAtlas, tlU + 0.5 * px, tlV - 0.5 * py)).toBe(0);
    // 顶行 col1（'#' 亮）
    expect(sampleAtlasNearest(localAtlas, glyph.u0 + 1.5 * px, glyph.v1 - 0.5 * py)).toBe(255);
    // 屏幕底部区域（v0 附近）= 字形底行 col0（'#' 亮）
    expect(sampleAtlasNearest(localAtlas, brU - 4.5 * px, brV + 0.5 * py)).toBe(255);
  });

  test('非法 layout / texture / options 抛 INVALID_ARGUMENT', () => {
    const layout = layoutText('A', { atlas });
    expectEngineError(() => buildTextSprites(null as never, texture));
    expectEngineError(() => buildTextSprites({} as never, texture));
    expectEngineError(() => buildTextSprites({ ...layout, width: -1 } as never, texture));
    expectEngineError(() => buildTextSprites({ ...layout, glyphs: null } as never, texture));
    expectEngineError(() =>
      buildTextSprites(
        { ...layout, glyphs: [{ ...layout.glyphs[0]!, width: 0 }] } as never,
        texture,
      ),
    );
    expectEngineError(() =>
      buildTextSprites(
        { ...layout, glyphs: [{ ...layout.glyphs[0]!, uvRect: undefined }] } as never,
        texture,
      ),
    );
    for (const badTexture of [0, -1, 1.5, Number.NaN]) {
      expectEngineError(() => buildTextSprites(layout, badTexture as never));
    }
    expectEngineError(() => buildTextSprites(layout, texture, null as never));
    expectEngineError(() => buildTextSprites(layout, texture, [] as never));
    expectEngineError(() => buildTextSprites(layout, texture, { x: Number.NaN }));
    expectEngineError(() => buildTextSprites(layout, texture, { y: Number.POSITIVE_INFINITY }));
    expectEngineError(() => buildTextSprites(layout, texture, { scale: 0 }));
    expectEngineError(() => buildTextSprites(layout, texture, { scale: -1 }));
    expectEngineError(() => buildTextSprites(layout, texture, { scale: Number.NaN }));
    expectEngineError(() => buildTextSprites(layout, texture, { anchorX: -0.1 }));
    expectEngineError(() => buildTextSprites(layout, texture, { anchorX: 1.1 }));
    expectEngineError(() => buildTextSprites(layout, texture, { anchorY: Number.NaN }));
    expectEngineError(() => buildTextSprites(layout, texture, { tint: [1, 1, 1] as never }));
    expectEngineError(() => buildTextSprites(layout, texture, { tint: [1, 1, 1, Number.NaN] }));
  });
});

describe('addTextToBatch — 与 SpriteBatch / Null 设备集成', () => {
  test('生成 sprite 按顺序加入 batch；一帧渲染统计正确；释放后资源归零', () => {
    const device = new NullGraphicsDevice({ screenWidth: 320, screenHeight: 240 });
    const camera = new OrthographicCamera2D({ viewportWidth: 320, viewportHeight: 240 });
    const batch = new SpriteBatch(device, { shader: STUB_SHADER, label: 'text-batch' });
    const atlas = buildGlyphAtlas({ characters: 'AB ' });
    const atlasTexture = uploadFontAtlas(device, atlas, { label: 'text-atlas' });
    const layout = layoutText('AB\nA', { atlas });

    const added = addTextToBatch(batch, layout, atlasTexture.texture, {
      x: 10,
      y: 20,
      tint: [1, 1, 1, 1],
    });
    expect(added).toBe(3);
    expect(batch.getStats().pending).toBe(3);

    const encoder = device.beginFrame();
    const pass = encoder.beginPass({ targets: [device.getScreenRenderTarget().id] });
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
        // 已无打开 Pass
      }
      try {
        device.abortFrame(encoder);
      } catch {
        // best-effort
      }
      throw error;
    }
    expect(stats).toEqual({
      sprites: 3,
      batches: 1,
      drawCalls: 1,
      vertices: 12,
      indices: 18,
    });
    expect(device.getStats().drawCalls).toBe(1);
    // Null 设备对 drawIndexed 的 vertices 计数按索引数估算（3 sprites × 6 = 18）。
    expect(device.getStats().vertices).toBe(18);
    expect(batch.getStats().pending).toBe(0);

    // 空排版不加入任何 sprite
    const emptyLayout = layoutText('', { atlas });
    expect(addTextToBatch(batch, emptyLayout, atlasTexture.texture)).toBe(0);
    expect(batch.getStats().pending).toBe(0);

    // Typewriter → layoutVisible → sprites
    const tw = new Typewriter('AB', { msPerChar: 100 });
    tw.advance(100);
    expect(
      buildTextSprites(tw.layoutVisible({ atlas }), atlasTexture.texture).map(
        (sprite) => sprite.uvRect,
      ),
    ).toEqual([uvRectOfGlyph(atlas, 'A')]);
    tw.advance(100);
    expect(tw.layoutVisible({ atlas }).glyphs.map((glyph) => glyph.char)).toEqual(['A', 'B']);

    // 显式释放顺序：先 batch 后纹理 → 设备无残留资源
    batch.dispose();
    expect(device.getStats().resourcesLive).toBe(1); // 仅剩图集纹理
    atlasTexture.dispose();
    expect(device.getStats().resourcesLive).toBe(0);
    expect(device.getStats().resourcesDestroyed).toBe(device.getStats().resourcesCreated);
  });

  test('非法 batch / 已 dispose batch 的行为', () => {
    const device = new NullGraphicsDevice();
    const batch = new SpriteBatch(device, { shader: STUB_SHADER });
    const atlas = buildGlyphAtlas({ characters: 'A' });
    const atlasTexture = uploadFontAtlas(device, atlas);
    const layout = layoutText('A', { atlas });

    expectEngineError(() => addTextToBatch(null as never, layout, atlasTexture.texture));
    expectEngineError(() => addTextToBatch({} as never, layout, atlasTexture.texture));
    // 先校验 layout/texture 再触碰 batch
    expectEngineError(() => addTextToBatch(batch, {} as never, atlasTexture.texture));

    batch.dispose();
    expectEngineError(
      () => addTextToBatch(batch, layout, atlasTexture.texture),
      'INVALID_STATE',
    );
    atlasTexture.dispose();
  });
});

/** 确认内置字体在本测试的 ASCII 子集中可用。 */
describe('测试夹具自检', () => {
  test('BUILTIN_5X7_FONT 可用于子集构建', () => {
    expect(BUILTIN_5X7_FONT.glyphs.has('A')).toBe(true);
    expect(buildGlyphAtlas({ characters: 'AB ' }).glyphs.size).toBe(3);
  });
});
