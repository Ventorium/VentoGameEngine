/**
 * G2b — WebGL2 资源与管线（fake GL 单测）。
 *
 * 证据等级：fake GL（等级 1）只证明 GL 调用映射、参数校验、BindingPlan 应用与资源
 * 生命周期（含失败清理 / context loss 终态）；真实驱动编译与像素结果仍需真实浏览器 /
 * 真机验证（`tools/spikes/webgl2-smoke`）。
 */

import { describe, expect, test } from 'bun:test';

import { EngineError } from '../packages/core/src/index';
import {
  ARRAY_BUFFER,
  COLOR_ATTACHMENT0,
  COMPILE_STATUS,
  DEPTH24_STENCIL8,
  DEPTH_ATTACHMENT,
  DEPTH_COMPONENT16,
  DEPTH_COMPONENT24,
  DEPTH_STENCIL_ATTACHMENT,
  EXT_COLOR_BUFFER_FLOAT,
  EXT_TEXTURE_FILTER_ANISOTROPIC,
  FRAGMENT_SHADER,
  FRAMEBUFFER,
  FRAMEBUFFER_COMPLETE,
  HALF_FLOAT,
  LINK_STATUS,
  MAX_TEXTURE_MAX_ANISOTROPY_EXT,
  MAX_TEXTURE_SIZE,
  R8,
  RED,
  RG,
  RG8,
  RGBA,
  RGBA16F,
  RGBA8,
  RENDERBUFFER,
  STATIC_DRAW,
  TEXTURE_2D,
  TEXTURE_MAG_FILTER,
  TEXTURE_MAX_ANISOTROPY_EXT,
  TEXTURE_MIN_FILTER,
  TEXTURE_WRAP_S,
  TEXTURE_WRAP_T,
  UNIFORM_BLOCK_DATA_SIZE,
  UNPACK_ALIGNMENT,
  UNPACK_ROW_LENGTH,
  UNSIGNED_BYTE,
  VERTEX_SHADER,
  WebGL2GraphicsDevice,
  type BindGroupLayoutDesc,
  type FrameEncoder,
  type GraphicsCapabilities,
  type PipelineHandle,
  type ShaderBindingMeta,
  type ShaderHandle,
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

function callsOf(gl: FakeWebGL2Context, method: string): readonly FakeGLCall[] {
  return gl.calls.filter((call) => call.method === method);
}

function lastCall(gl: FakeWebGL2Context, method: string): FakeGLCall | undefined {
  const list = callsOf(gl, method);
  return list[list.length - 1];
}

function emptyMeta(): ShaderBindingMeta {
  return { uniformBlocks: [], textures: [] };
}

const PLAN_VERTEX_META: ShaderBindingMeta = {
  uniformBlocks: [{ group: 0, binding: 0, glslName: 'Globals' }],
  textures: [],
};

const PLAN_FRAGMENT_META: ShaderBindingMeta = {
  uniformBlocks: [
    { group: 0, binding: 0, glslName: 'Globals' },
    { group: 0, binding: 1, glslName: 'Material' },
  ],
  textures: [
    {
      kind: 'sampled-texture',
      glslName: 'u_albedo',
      texture: { group: 0, binding: 2 },
      sampler: { group: 0, binding: 3 },
    },
  ],
};

const PLAN_LAYOUT: BindGroupLayoutDesc = {
  entries: [
    { binding: 0, visibility: ['vertex', 'fragment'], kind: 'uniform-buffer' },
    { binding: 1, visibility: ['fragment'], kind: 'uniform-buffer' },
    { binding: 2, visibility: ['fragment'], kind: 'texture' },
    { binding: 3, visibility: ['fragment'], kind: 'sampler' },
  ],
};

function makeDevice(
  gl: FakeWebGL2Context = new FakeWebGL2Context({ uniformBlockDataSize: 64 }),
): { readonly gl: FakeWebGL2Context; readonly device: WebGL2GraphicsDevice } {
  return { gl, device: new WebGL2GraphicsDevice(gl) };
}

function makeShader(
  device: WebGL2GraphicsDevice,
  stage: 'vertex' | 'fragment',
  bindings: ShaderBindingMeta = emptyMeta(),
): ShaderHandle {
  return device.createShader({
    language: 'glsl-es-300',
    stage,
    code: 'void main() {}',
    bindings,
  });
}

function makeEmptyPipeline(device: WebGL2GraphicsDevice): PipelineHandle {
  const vs = makeShader(device, 'vertex');
  const fs = makeShader(device, 'fragment');
  return device.createRenderPipeline({ vertexShader: vs, fragmentShader: fs });
}

describe('WebGL2GraphicsDevice — 构造与设备元数据', () => {
  test('context 已丢失时构造抛 INVALID_STATE', () => {
    const gl = new FakeWebGL2Context({ contextLost: true });
    expectEngineError(() => new WebGL2GraphicsDevice(gl), 'INVALID_STATE');
  });

  test('caps = 平台探测 ∩ 已实现 profile：平台 L1 不虚报为设备 L1', () => {
    const gl = new FakeWebGL2Context({
      extensions: [EXT_COLOR_BUFFER_FLOAT],
      parameters: { [MAX_TEXTURE_SIZE]: 4096 },
      uniformBlockDataSize: 64,
    });
    const device = new WebGL2GraphicsDevice(gl);
    expect(device.backend).toBe('webgl2');
    // 平台探测到 floatRenderTarget / msaa 4 / depthTextureSampling true，
    // 但 L0 已实现 profile 只声明 L0，设备不得声称 L1。
    expect(device.caps.floatRenderTarget).toBe(false);
    expect(device.caps.depthTextureSampling).toBe(false);
    expect(device.caps.msaa).toBe(1);
    expect(device.featureLevel).toBe(0);
    expect(device.limits.maxTextureDimension2D).toBe(4096);
    expect(device.limits.maxBindGroups).toBe(4);
    expect(device.limits.maxBufferSize).toBe(64 * 1024 * 1024);
  });

  test('options.maxBufferSize / maxBindGroups 覆盖引擎侧 limits', () => {
    const gl = new FakeWebGL2Context({ uniformBlockDataSize: 64 });
    const device = new WebGL2GraphicsDevice(gl, { maxBufferSize: 1024, maxBindGroups: 2 });
    expect(device.limits.maxBufferSize).toBe(1024);
    expect(device.limits.maxBindGroups).toBe(2);
    expectEngineError(
      () => device.createBuffer({ size: 2048, usage: ['vertex'] }),
      'INVALID_ARGUMENT',
    );
  });

  test('drawingBuffer 尺寸为 0 时拒绝构造', () => {
    const gl = new FakeWebGL2Context({ drawingBufferWidth: 0, drawingBufferHeight: 0 });
    expectEngineError(() => new WebGL2GraphicsDevice(gl), 'INVALID_ARGUMENT');
  });

  test('帧接口实现 ADR-0017 状态机（beginFrame → beginPass → endPass → submit → present）', () => {
    const { gl, device } = makeDevice();
    const frame = device.beginFrame();
    const pass = frame.beginPass({ targets: [device.getScreenRenderTarget().id] });
    expect(typeof pass.draw).toBe('function');
    frame.endPass();
    device.submit(frame);
    device.present();

    // 重复 present / 未 submit 时 present / 帧未结束时 beginFrame 都按 ADR-0017 报 INVALID_STATE。
    expectEngineError(() => device.present(), 'INVALID_STATE');

    const next = device.beginFrame();
    expectEngineError(() => device.present(), 'INVALID_STATE');
    expectEngineError(() => device.beginFrame(), 'INVALID_STATE');
    const foreign: FrameEncoder = {
      beginPass: () => {
        throw new Error('unused');
      },
      endPass: () => {},
    };
    expectEngineError(() => device.submit(foreign), 'INVALID_STATE');

    device.abortFrame(next);
    expectEngineError(() => device.submit(next), 'INVALID_STATE');

    const fresh = device.beginFrame();
    device.submit(fresh);
    expectEngineError(() => device.beginFrame(), 'INVALID_STATE');
    device.present();
    expect(gl.calls.some((call) => call.method === 'bindFramebuffer')).toBe(true);
  });

  test('anisotropy limits 与 implemented profile 求交', () => {
    const gl = new FakeWebGL2Context({
      extensions: [EXT_TEXTURE_FILTER_ANISOTROPIC],
      parameters: { [MAX_TEXTURE_MAX_ANISOTROPY_EXT]: 8 },
      uniformBlockDataSize: 64,
    });
    const device = new WebGL2GraphicsDevice(gl);
    expect(device.limits.maxAnisotropy).toBe(8);
    // implemented profile 覆盖压低上限（平台 8 ∩ 已实现 2 → 2）
    const limited = new WebGL2GraphicsDevice(gl, {
      implementedLimits: { maxAnisotropy: 2 },
    });
    expect(limited.limits.maxAnisotropy).toBe(2);
  });
});

describe('WebGL2GraphicsDevice — Buffer 与 writeBuffer', () => {
  test('createBuffer 分配 GL buffer 并记录 usage / size', () => {
    const { gl, device } = makeDevice();
    gl.clearCalls();
    const handle = device.createBuffer({ size: 16, usage: ['vertex'] });
    expect(callsOf(gl, 'createBuffer')).toHaveLength(1);
    const bind = lastCall(gl, 'bindBuffer');
    expect(bind?.args[0]).toBe(ARRAY_BUFFER);
    const data = lastCall(gl, 'bufferData');
    expect(data?.args).toEqual([ARRAY_BUFFER, 16, STATIC_DRAW]);

    gl.clearCalls();
    device.writeBuffer(handle, new Uint8Array([1, 2, 3, 4]), 4);
    const sub = lastCall(gl, 'bufferSubData');
    expect(sub?.args[0]).toBe(ARRAY_BUFFER);
    expect(sub?.args[1]).toBe(4);
    expect((sub?.args[2] as Uint8Array).byteLength).toBe(4);

    gl.clearCalls();
    device.destroy(handle);
    expect(callsOf(gl, 'deleteBuffer')).toHaveLength(1);
    expectEngineError(() => device.destroy(handle), 'NOT_FOUND');
  });

  test('createBuffer / writeBuffer 参数校验', () => {
    const { device } = makeDevice();
    expectEngineError(() => device.createBuffer({ size: 0, usage: ['vertex'] }), 'INVALID_ARGUMENT');
    expectEngineError(() => device.createBuffer({ size: 16, usage: [] }), 'INVALID_ARGUMENT');
    const handle = device.createBuffer({ size: 16, usage: ['vertex', 'copy-dst'] });

    expectEngineError(
      () => device.writeBuffer(handle, new Uint8Array(8), 12),
      'INVALID_ARGUMENT',
    );
    expectEngineError(() => device.writeBuffer(handle, new Uint8Array(4), -1), 'INVALID_ARGUMENT');
    expectEngineError(
      () => device.writeBuffer(handle, null as unknown as ArrayBuffer),
      'INVALID_ARGUMENT',
    );
    expectEngineError(() => device.writeBuffer(999999 as never, new Uint8Array(4)), 'NOT_FOUND');

    const texture = device.createTexture({ width: 2, height: 2, format: 'RGBA8' });
    expectEngineError(
      () => device.writeBuffer(texture as unknown as never, new Uint8Array(4)),
      'INVALID_ARGUMENT',
    );
  });
});

describe('WebGL2GraphicsDevice — Texture 与 writeTexture', () => {
  test('createTexture 用 texStorage2D 分配不可变存储并设置默认采样参数', () => {
    const { gl, device } = makeDevice();
    gl.clearCalls();
    const handle = device.createTexture({ width: 4, height: 2, format: 'RGBA8' });
    const storage = lastCall(gl, 'texStorage2D');
    expect(storage?.args).toEqual([TEXTURE_2D, 1, RGBA8, 4, 2]);
    const params = callsOf(gl, 'texParameteri');
    expect(params.some((call) => call.args[1] === TEXTURE_MIN_FILTER)).toBe(true);
    expect(params.some((call) => call.args[1] === TEXTURE_MAG_FILTER)).toBe(true);
    expect(params.some((call) => call.args[1] === TEXTURE_WRAP_S)).toBe(true);
    expect(params.some((call) => call.args[1] === TEXTURE_WRAP_T)).toBe(true);
    expect(lastCall(gl, 'bindTexture')?.args).toEqual([TEXTURE_2D, null]);

    gl.clearCalls();
    device.destroy(handle);
    expect(callsOf(gl, 'deleteTexture')).toHaveLength(1);
  });

  test('createTexture 的格式映射、mip 层数、尺寸与能力门控', () => {
    const { gl, device } = makeDevice();
    device.createTexture({ width: 4, height: 4, format: 'R8' });
    expect(lastCall(gl, 'texStorage2D')?.args[2]).toBe(R8);
    device.createTexture({ width: 4, height: 4, format: 'RG8' });
    expect(lastCall(gl, 'texStorage2D')?.args[2]).toBe(RG8);
    device.createTexture({ width: 4, height: 4, format: 'RGBA8', mipmaps: true });
    expect(lastCall(gl, 'texStorage2D')?.args).toEqual([TEXTURE_2D, 3, RGBA8, 4, 4]);
    // 采样用的 RGBA16F 纹理属于核心 WebGL2（不需要 EXT_color_buffer_float）
    device.createTexture({ width: 2, height: 2, format: 'RGBA16F' });
    expect(lastCall(gl, 'texStorage2D')?.args[2]).toBe(RGBA16F);

    expectEngineError(
      () => device.createTexture({ width: 2, height: 2, format: 'RGBA16F', usage: ['render-target'] }),
      'CAPABILITY_UNAVAILABLE',
    );
    expectEngineError(
      () => device.createTexture({ width: 2, height: 2, format: 'RGBA8', sampleCount: 2 }),
      'CAPABILITY_UNAVAILABLE',
    );
    expectEngineError(
      () => device.createTexture({ width: 2, height: 2, format: 'RGBA8', usage: ['storage'] }),
      'CAPABILITY_UNAVAILABLE',
    );
    expectEngineError(
      () => device.createTexture({ width: 2, height: 2, format: 'RGBA8', usage: [] }),
      'INVALID_ARGUMENT',
    );

    const small = new FakeWebGL2Context({
      parameters: { [MAX_TEXTURE_SIZE]: 8 },
      drawingBufferWidth: 8,
      drawingBufferHeight: 8,
      uniformBlockDataSize: 64,
    });
    const smallDevice = new WebGL2GraphicsDevice(small);
    expectEngineError(
      () => smallDevice.createTexture({ width: 9, height: 8, format: 'RGBA8' }),
      'INVALID_ARGUMENT',
    );
    expect(gl.calls.length).toBeGreaterThan(0);
  });

  test('writeTexture：RGBA8 上传、UNPACK 状态设置与恢复', () => {
    const { gl, device } = makeDevice();
    const texture = device.createTexture({ width: 4, height: 4, format: 'RGBA8' });
    gl.clearCalls();
    const pixels = new Uint8Array(4 * 4 * 4);
    device.writeTexture(texture, pixels);
    const sub = lastCall(gl, 'texSubImage2D');
    expect(sub?.args.slice(0, 8)).toEqual([
      TEXTURE_2D,
      0, // level
      0, // x
      0, // y
      4, // width
      4, // height
      RGBA,
      UNSIGNED_BYTE,
    ]);
    expect((sub?.args[8] as Uint8Array).byteLength).toBe(64);
    const stores = callsOf(gl, 'pixelStorei');
    expect(stores.map((call) => call.args)).toEqual([
      [UNPACK_ALIGNMENT, 1],
      [UNPACK_ROW_LENGTH, 4],
      [UNPACK_ROW_LENGTH, 0],
      [UNPACK_ALIGNMENT, 4],
    ]);
  });

  test('writeTexture：区域 + bytesPerRow 行填充映射到 UNPACK_ROW_LENGTH', () => {
    const { gl, device } = makeDevice();
    const texture = device.createTexture({ width: 4, height: 4, format: 'RGBA8' });
    gl.clearCalls();
    device.writeTexture(texture, new Uint8Array(12 + 8), {
      originX: 1,
      originY: 1,
      width: 2,
      height: 2,
      bytesPerRow: 12,
    });
    expect(callsOf(gl, 'pixelStorei')[1]?.args).toEqual([UNPACK_ROW_LENGTH, 3]);
    const sub = lastCall(gl, 'texSubImage2D');
    expect(sub?.args.slice(1, 8)).toEqual([0, 1, 1, 2, 2, RGBA, UNSIGNED_BYTE]);

    // 非整像素 bytesPerRow / 数据不足 / 越界 / 非多重采样外的 mip 越界都报 INVALID_ARGUMENT
    expectEngineError(
      () => device.writeTexture(texture, new Uint8Array(64), { bytesPerRow: 10 }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => device.writeTexture(texture, new Uint8Array(10)),
      'INVALID_ARGUMENT',
    );
    expectEngineError(() => device.writeTexture(texture, new Uint8Array(16), { mipLevel: 1 }), 'INVALID_ARGUMENT');
    expectEngineError(
      () => device.writeTexture(texture, new Uint8Array(64), { originX: 3, width: 2 }),
      'INVALID_ARGUMENT',
    );
  });

  test('writeTexture：RGBA16F 使用 HALF_FLOAT + Uint16Array 视图；R8/RG8 使用 RED/RG', () => {
    const { gl, device } = makeDevice();
    const hdr = device.createTexture({ width: 2, height: 2, format: 'RGBA16F' });
    gl.clearCalls();
    // 2x2 RGBA16F = 4 px × 8 字节 = 32 字节 = 16 个半浮点
    device.writeTexture(hdr, new Uint8Array(32));
    const sub = lastCall(gl, 'texSubImage2D');
    expect(sub?.args[6]).toBe(RGBA);
    expect(sub?.args[7]).toBe(HALF_FLOAT);
    const uploaded = sub?.args[8];
    expect(uploaded).toBeInstanceOf(Uint16Array);
    expect((uploaded as Uint16Array).length).toBe(16);

    const r8 = device.createTexture({ width: 2, height: 1, format: 'R8' });
    gl.clearCalls();
    device.writeTexture(r8, new Uint8Array(2));
    expect(lastCall(gl, 'texSubImage2D')?.args.slice(6, 8)).toEqual([RED, UNSIGNED_BYTE]);

    const rg8 = device.createTexture({ width: 2, height: 1, format: 'RG8' });
    gl.clearCalls();
    device.writeTexture(rg8, new Uint8Array(4));
    expect(lastCall(gl, 'texSubImage2D')?.args.slice(6, 8)).toEqual([RG, UNSIGNED_BYTE]);
  });

  test('writeTexture：mipmaps=true 时完整 mip0 上传后生成 mip 链，子区域上传不生成', () => {
    const { gl, device } = makeDevice();
    const texture = device.createTexture({ width: 4, height: 4, format: 'RGBA8', mipmaps: true });
    gl.clearCalls();
    device.writeTexture(texture, new Uint8Array(64));
    expect(callsOf(gl, 'generateMipmap')).toHaveLength(1);

    gl.clearCalls();
    device.writeTexture(texture, new Uint8Array(16), {
      originX: 1,
      originY: 1,
      width: 2,
      height: 2,
    });
    expect(callsOf(gl, 'generateMipmap')).toHaveLength(0);

    gl.clearCalls();
    // 写 mip 1（2x2）不触发 generateMipmap
    device.writeTexture(texture, new Uint8Array(16), { mipLevel: 1 });
    expect(callsOf(gl, 'texSubImage2D')?.[0]?.args[1]).toBe(1);
    expect(callsOf(gl, 'generateMipmap')).toHaveLength(0);
  });
});

describe('WebGL2GraphicsDevice — Sampler 与各向异性', () => {
  test('sampler 参数设置（nearest / repeat / mirror-repeat）', () => {
    const { gl, device } = makeDevice();
    gl.clearCalls();
    device.createSampler({ filter: 'nearest', wrap: 'repeat' });
    const params = callsOf(gl, 'samplerParameteri').map((call) => call.args);
    expect(params).toEqual([
      [expect.anything(), TEXTURE_MIN_FILTER, expect.any(Number)],
      [expect.anything(), TEXTURE_MAG_FILTER, expect.any(Number)],
      [expect.anything(), TEXTURE_WRAP_S, expect.any(Number)],
      [expect.anything(), TEXTURE_WRAP_T, expect.any(Number)],
    ]);
    // nearest → NEAREST (0x2600)、repeat → REPEAT (0x2901)
    expect(params[0]?.[2]).toBe(0x2600);
    expect(params[2]?.[2]).toBe(0x2901);
    gl.clearCalls();
    device.createSampler({ wrap: 'mirror-repeat' });
    expect(callsOf(gl, 'samplerParameteri')[2]?.args[2]).toBe(0x8370);
  });

  test('anisotropy > 1 需要扩展；超过 limits 报 CAPABILITY_UNAVAILABLE 不 clamp', () => {
    const plain = makeDevice();
    plain.device.createSampler({ anisotropy: 1 });
    expectEngineError(
      () => plain.device.createSampler({ anisotropy: 2 }),
      'CAPABILITY_UNAVAILABLE',
    );

    const gl = new FakeWebGL2Context({
      extensions: [EXT_TEXTURE_FILTER_ANISOTROPIC],
      parameters: { [MAX_TEXTURE_MAX_ANISOTROPY_EXT]: 8 },
      uniformBlockDataSize: 64,
    });
    const device = new WebGL2GraphicsDevice(gl);
    gl.clearCalls();
    const handle = device.createSampler({ anisotropy: 8 });
    expect(callsOf(gl, 'samplerParameterf')).toHaveLength(1);
    expect(callsOf(gl, 'samplerParameterf')[0]?.args[1]).toBe(TEXTURE_MAX_ANISOTROPY_EXT);
    expect(callsOf(gl, 'samplerParameterf')[0]?.args[2]).toBe(8);
    expectEngineError(() => device.createSampler({ anisotropy: 9 }), 'CAPABILITY_UNAVAILABLE');
    device.destroy(handle);
    expect(callsOf(gl, 'deleteSampler')).toHaveLength(1);
  });

  test('sampler 参数校验（非法 filter / wrap / anisotropy）', () => {
    const { device } = makeDevice();
    expectEngineError(
      () => device.createSampler({ filter: 'bogus' as 'linear' }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => device.createSampler({ wrap: 'bogus' as 'repeat' }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(() => device.createSampler({ anisotropy: 0 }), 'INVALID_ARGUMENT');
    expectEngineError(() => device.createSampler({ anisotropy: 1.5 }), 'INVALID_ARGUMENT');
  });
});

describe('WebGL2GraphicsDevice — Shader 编译与门控', () => {
  test('glsl-es-300 shader 编译成功；记录阶段、bindings clone', () => {
    const { gl, device } = makeDevice();
    gl.clearCalls();
    const meta = emptyMeta();
    const handle = device.createShader({
      language: 'glsl-es-300',
      stage: 'vertex',
      code: 'void main() {}',
      bindings: meta,
    });
    expect(callsOf(gl, 'createShader')[0]?.args[0]).toBe(VERTEX_SHADER);
    expect(callsOf(gl, 'shaderSource')[0]?.args[1]).toBe('void main() {}');
    expect(callsOf(gl, 'compileShader')).toHaveLength(1);
    expect(callsOf(gl, 'getShaderParameter')[0]?.args[1]).toBe(COMPILE_STATUS);

    gl.clearCalls();
    device.destroy(handle);
    expect(callsOf(gl, 'deleteShader')).toHaveLength(1);
    expectEngineError(() => device.destroy(handle), 'NOT_FOUND');
  });

  test('编译失败：报 INVALID_ARGUMENT（带 info log）并释放 GL shader', () => {
    const gl = new FakeWebGL2Context({
      shaderCompileResult: false,
      shaderInfoLog: 'ERROR: 0:1 syntax error',
      uniformBlockDataSize: 64,
    });
    const device = new WebGL2GraphicsDevice(gl);
    gl.clearCalls();
    const error = expectEngineError(
      () =>
        device.createShader({
          language: 'glsl-es-300',
          stage: 'fragment',
          code: 'void main() {',
          bindings: emptyMeta(),
        }),
      'INVALID_ARGUMENT',
    );
    expect(error.message).toContain('syntax error');
    expect(callsOf(gl, 'createShader')[0]?.args[0]).toBe(FRAGMENT_SHADER);
    expect(callsOf(gl, 'deleteShader')).toHaveLength(1);
  });

  test('wgsl / compute / 缺失 bindings / 非法结构 / 非 L0 纹理 kind 都被拒绝', () => {
    const { device } = makeDevice();
    expectEngineError(
      () =>
        device.createShader({
          language: 'wgsl',
          stage: 'vertex',
          entryPoint: 'vs_main',
          code: '@vertex fn vs_main() {}',
        }),
      'CAPABILITY_UNAVAILABLE',
    );
    expectEngineError(
      () =>
        device.createShader({
          language: 'glsl-es-300',
          stage: 'compute',
          code: 'void main() {}',
          bindings: emptyMeta(),
        }),
      'CAPABILITY_UNAVAILABLE',
    );
    expectEngineError(
      () => device.createShader({ language: 'glsl-es-300', stage: 'vertex', code: 'void main() {}' }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => device.createShader({ language: 'glsl-es-300', stage: 'vertex', code: '', bindings: emptyMeta() }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        device.createShader({
          language: 'glsl-es-300',
          stage: 'vertex',
          code: 'void main() {}',
          entryPoint: '  ',
          bindings: emptyMeta(),
        }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        device.createShader({
          language: 'glsl-es-300',
          stage: 'fragment',
          code: 'void main() {}',
          bindings: { uniformBlocks: [], textures: [{ kind: 'bogus' }] } as never,
        }),
      'INVALID_ARGUMENT',
    );
    for (const kind of ['depth-texture', 'storage-texture', 'external-texture'] as const) {
      expectEngineError(
        () =>
          device.createShader({
            language: 'glsl-es-300',
            stage: 'fragment',
            code: 'void main() {}',
            bindings: {
              uniformBlocks: [],
              textures: [
                {
                  kind,
                  glslName: 'u_tex',
                  texture: { group: 0, binding: 0 },
                },
              ],
            },
          }),
        'CAPABILITY_UNAVAILABLE',
      );
    }
    // sampled-texture 属 L0，允许
    const ok = makeShader(device, 'fragment', {
      uniformBlocks: [],
      textures: [
        { kind: 'sampled-texture', glslName: 'u_tex', texture: { group: 0, binding: 0 } },
      ],
    });
    expect(typeof ok).toBe('number');
  });
});

describe('WebGL2GraphicsDevice — RenderPipeline 与 BindingPlan 应用', () => {
  test('program 链接 + BindingPlan：UBO 绑定到计划 binding point，sampler uniform 固定纹理单元', () => {
    const { gl, device } = makeDevice();
    const vs = makeShader(device, 'vertex', PLAN_VERTEX_META);
    const fs = makeShader(device, 'fragment', PLAN_FRAGMENT_META);
    const layout = device.createBindGroupLayout(PLAN_LAYOUT);
    gl.clearCalls();
    device.createRenderPipeline({
      vertexShader: vs,
      fragmentShader: fs,
      bindGroupLayouts: [layout],
    });

    expect(callsOf(gl, 'createProgram')).toHaveLength(1);
    expect(callsOf(gl, 'attachShader')).toHaveLength(2);
    expect(callsOf(gl, 'linkProgram')).toHaveLength(1);
    expect(callsOf(gl, 'getProgramParameter')[0]?.args[1]).toBe(LINK_STATUS);

    const blockNames = callsOf(gl, 'getUniformBlockIndex').map((call) => call.args[1]);
    expect(blockNames).toEqual(['Globals', 'Material']);
    const blockSizeParams = callsOf(gl, 'getActiveUniformBlockParameter');
    expect(blockSizeParams).toHaveLength(2);
    expect(blockSizeParams[0]?.args[2]).toBe(UNIFORM_BLOCK_DATA_SIZE);

    // 跨阶段共用的 Globals 只分配一个点（0）；Material 分配点 1。
    const bindings = callsOf(gl, 'uniformBlockBinding').map((call) => call.args.slice(1));
    expect(bindings).toEqual([
      [0, 0],
      [1, 1],
    ]);

    // 采样器 uniform 固定到纹理单元 0
    expect(callsOf(gl, 'getUniformLocation')[0]?.args[1]).toBe('u_albedo');
    const uniform1i = lastCall(gl, 'uniform1i');
    expect(uniform1i?.args[1]).toBe(0);

    // useProgram 成对使用（设置 uniform → 还原 null）
    const usePrograms = callsOf(gl, 'useProgram').map((call) => call.args[0]);
    expect(usePrograms[usePrograms.length - 1]).toBeNull();
  });

  test('跨阶段共用纹理：naga per-stage uniform 名（_vs / _fs）都设置到同一 texture unit', () => {
    const { gl, device } = makeDevice();
    const sharedLayout: BindGroupLayoutDesc = {
      entries: [
        { binding: 2, visibility: ['vertex', 'fragment'], kind: 'texture' },
        { binding: 3, visibility: ['vertex', 'fragment'], kind: 'sampler' },
      ],
    };
    const vs = makeShader(device, 'vertex', {
      uniformBlocks: [],
      textures: [
        {
          kind: 'sampled-texture',
          glslName: '_group_0_binding_2_vs',
          texture: { group: 0, binding: 2, name: 'albedo' },
          sampler: { group: 0, binding: 3, name: 'albedoSampler' },
        },
      ],
    });
    const fs = makeShader(device, 'fragment', {
      uniformBlocks: [],
      textures: [
        {
          kind: 'sampled-texture',
          glslName: '_group_0_binding_2_fs',
          texture: { group: 0, binding: 2, name: 'albedo' },
          sampler: { group: 0, binding: 3, name: 'albedoSampler' },
        },
      ],
    });
    const layout = device.createBindGroupLayout(sharedLayout);
    gl.clearCalls();
    device.createRenderPipeline({ vertexShader: vs, fragmentShader: fs, bindGroupLayouts: [layout] });

    const queried = callsOf(gl, 'getUniformLocation').map((call) => call.args[1]);
    expect(queried).toEqual(['_group_0_binding_2_vs', '_group_0_binding_2_fs']);
    const units = callsOf(gl, 'uniform1i').map((call) => call.args[1]);
    expect(units).toEqual([0, 0]);
  });

  test('跨阶段同纹理不同 sampler：拆成两个 texture unit 并分别设置逐阶段 sampler uniform', () => {
    const { gl, device } = makeDevice();
    const splitLayout: BindGroupLayoutDesc = {
      entries: [
        { binding: 2, visibility: ['vertex', 'fragment'], kind: 'texture' },
        { binding: 3, visibility: ['vertex'], kind: 'sampler' },
        { binding: 4, visibility: ['fragment'], kind: 'sampler' },
      ],
    };
    const vs = makeShader(device, 'vertex', {
      uniformBlocks: [],
      textures: [
        {
          kind: 'sampled-texture',
          glslName: '_group_0_binding_2_vs',
          texture: { group: 0, binding: 2, name: 'albedo' },
          sampler: { group: 0, binding: 3, name: 'sampA' },
        },
      ],
    });
    const fs = makeShader(device, 'fragment', {
      uniformBlocks: [],
      textures: [
        {
          kind: 'sampled-texture',
          glslName: '_group_0_binding_2_fs',
          texture: { group: 0, binding: 2, name: 'albedo' },
          sampler: { group: 0, binding: 4, name: 'sampB' },
        },
      ],
    });
    const layout = device.createBindGroupLayout(splitLayout);
    gl.clearCalls();
    device.createRenderPipeline({ vertexShader: vs, fragmentShader: fs, bindGroupLayouts: [layout] });

    const queried = callsOf(gl, 'getUniformLocation').map((call) => call.args[1]);
    expect(queried).toEqual(['_group_0_binding_2_vs', '_group_0_binding_2_fs']);
    const units = callsOf(gl, 'uniform1i').map((call) => call.args[1]);
    expect(units).toEqual([0, 1]);
  });

  test('采样器 uniform 被编译器优化掉（location 为 null）时跳过 uniform1i', () => {
    const gl = new FakeWebGL2Context({
      missingUniformNames: ['u_albedo'],
      uniformBlockDataSize: 64,
    });
    const device = new WebGL2GraphicsDevice(gl);
    const vs = makeShader(device, 'vertex', PLAN_VERTEX_META);
    const fs = makeShader(device, 'fragment', PLAN_FRAGMENT_META);
    const layout = device.createBindGroupLayout(PLAN_LAYOUT);
    gl.clearCalls();
    device.createRenderPipeline({ vertexShader: vs, fragmentShader: fs, bindGroupLayouts: [layout] });
    expect(callsOf(gl, 'uniform1i')).toHaveLength(0);
  });

  test('无绑定的空管线也能创建', () => {
    const { gl, device } = makeDevice();
    gl.clearCalls();
    const pipeline = makeEmptyPipeline(device);
    expect(typeof pipeline).toBe('number');
    expect(callsOf(gl, 'uniformBlockBinding')).toHaveLength(0);
    expect(callsOf(gl, 'uniform1i')).toHaveLength(0);
    gl.clearCalls();
    device.destroy(pipeline);
    expect(callsOf(gl, 'deleteProgram')).toHaveLength(1);
  });

  test('阶段不匹配 / 非法 layout 数量 / 非法顶点布局 / L1 格式门控', () => {
    const { device } = makeDevice();
    const vs = makeShader(device, 'vertex');
    const fs = makeShader(device, 'fragment');
    expectEngineError(
      () => device.createRenderPipeline({ vertexShader: vs, fragmentShader: vs }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        device.createRenderPipeline({
          vertexShader: vs,
          fragmentShader: fs,
          vertexBuffers: [{ slot: 0, arrayStride: 3, attributes: [] }],
        }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        device.createRenderPipeline({
          vertexShader: vs,
          fragmentShader: fs,
          vertexBuffers: [{ slot: 0, arrayStride: 256, attributes: [] }],
        }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        device.createRenderPipeline({
          vertexShader: vs,
          fragmentShader: fs,
          colorFormat: 'RGBA16F',
        }),
      'CAPABILITY_UNAVAILABLE',
    );
    expectEngineError(
      () =>
        device.createRenderPipeline({
          vertexShader: vs,
          fragmentShader: fs,
          sampleCount: 2,
        }),
      'CAPABILITY_UNAVAILABLE',
    );
    // 超过 maxBindGroups
    const gl = new FakeWebGL2Context({ uniformBlockDataSize: 64 });
    const limited = new WebGL2GraphicsDevice(gl, { maxBindGroups: 1 });
    const lvs = makeShader(limited, 'vertex');
    const lfs = makeShader(limited, 'fragment');
    const layoutA = limited.createBindGroupLayout({ entries: [] });
    const layoutB = limited.createBindGroupLayout({ entries: [] });
    expectEngineError(
      () =>
        limited.createRenderPipeline({
          vertexShader: lvs,
          fragmentShader: lfs,
          bindGroupLayouts: [layoutA, layoutB],
        }),
      'INVALID_ARGUMENT',
    );
  });

  test('失败清理：链接失败 / uniform block 缺失 / UBO 大小非法 / 布局 kind 不匹配都释放 program', () => {
    // 链接失败
    const linkGl = new FakeWebGL2Context({
      programLinkResult: false,
      programInfoLog: 'link error: varying mismatch',
      uniformBlockDataSize: 64,
    });
    const linkDevice = new WebGL2GraphicsDevice(linkGl);
    const vs1 = makeShader(linkDevice, 'vertex');
    const fs1 = makeShader(linkDevice, 'fragment');
    linkGl.clearCalls();
    const linkError = expectEngineError(
      () => linkDevice.createRenderPipeline({ vertexShader: vs1, fragmentShader: fs1 }),
      'INVALID_ARGUMENT',
    );
    expect(linkError.message).toContain('varying mismatch');
    expect(callsOf(linkGl, 'deleteProgram')).toHaveLength(1);

    // uniform block 缺失
    const missingGl = new FakeWebGL2Context({
      missingUniformBlockNames: ['Globals'],
      uniformBlockDataSize: 64,
    });
    const missingDevice = new WebGL2GraphicsDevice(missingGl);
    const vs2 = makeShader(missingDevice, 'vertex', PLAN_VERTEX_META);
    const fs2 = makeShader(missingDevice, 'fragment', PLAN_FRAGMENT_META);
    const layout2 = missingDevice.createBindGroupLayout(PLAN_LAYOUT);
    missingGl.clearCalls();
    const missingError = expectEngineError(
      () =>
        missingDevice.createRenderPipeline({
          vertexShader: vs2,
          fragmentShader: fs2,
          bindGroupLayouts: [layout2],
        }),
      'INVALID_ARGUMENT',
    );
    expect(missingError.message).toContain('Globals');
    expect(callsOf(missingGl, 'deleteProgram')).toHaveLength(1);

    // UBO 大小非法（默认 0）
    const zeroGl = new FakeWebGL2Context(); // uniformBlockDataSize 缺省 0
    const zeroDevice = new WebGL2GraphicsDevice(zeroGl);
    const vs3 = makeShader(zeroDevice, 'vertex', PLAN_VERTEX_META);
    const fs3 = makeShader(zeroDevice, 'fragment', PLAN_FRAGMENT_META);
    const layout3 = zeroDevice.createBindGroupLayout(PLAN_LAYOUT);
    zeroGl.clearCalls();
    const sizeError = expectEngineError(
      () =>
        zeroDevice.createRenderPipeline({
          vertexShader: vs3,
          fragmentShader: fs3,
          bindGroupLayouts: [layout3],
        }),
      'INVALID_ARGUMENT',
    );
    expect(sizeError.message).toContain('UNIFORM_BLOCK_DATA_SIZE');
    expect(callsOf(zeroGl, 'deleteProgram')).toHaveLength(1);

    // 布局 kind 与 meta 不一致（uniform block 需要 uniform-buffer）
    const { gl, device } = makeDevice();
    const vs4 = makeShader(device, 'vertex');
    const fs4 = makeShader(device, 'fragment', {
      uniformBlocks: [{ group: 0, binding: 0, glslName: 'Globals' }],
      textures: [],
    });
    const wrongLayout = device.createBindGroupLayout({
      entries: [{ binding: 0, visibility: ['fragment'], kind: 'texture' }],
    });
    gl.clearCalls();
    expectEngineError(
      () =>
        device.createRenderPipeline({
          vertexShader: vs4,
          fragmentShader: fs4,
          bindGroupLayouts: [wrongLayout],
        }),
      'INVALID_ARGUMENT',
    );
    expect(callsOf(gl, 'deleteProgram')).toHaveLength(1);
  });
});

describe('WebGL2GraphicsDevice — BindGroupLayout / BindGroup', () => {
  test('layout 校验与能力门控', () => {
    const { device } = makeDevice();
    device.createBindGroupLayout({ entries: [] });
    expectEngineError(
      () =>
        device.createBindGroupLayout({
          entries: [
            { binding: 0, visibility: ['vertex'], kind: 'uniform-buffer' },
            { binding: 0, visibility: ['vertex'], kind: 'uniform-buffer' },
          ],
        }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        device.createBindGroupLayout({
          entries: [{ binding: 0, visibility: [], kind: 'uniform-buffer' }],
        }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        device.createBindGroupLayout({
          entries: [{ binding: 0, visibility: ['compute'], kind: 'uniform-buffer' }],
        }),
      'CAPABILITY_UNAVAILABLE',
    );
    expectEngineError(
      () =>
        device.createBindGroupLayout({
          entries: [{ binding: 0, visibility: ['fragment'], kind: 'storage-buffer' }],
        }),
      'CAPABILITY_UNAVAILABLE',
    );
    expectEngineError(
      () =>
        device.createBindGroupLayout({
          entries: [{ binding: 0, visibility: ['fragment'], kind: 'storage-texture' }],
        }),
      'CAPABILITY_UNAVAILABLE',
    );
  });

  test('BindGroup 校验：binding 完整性、资源类型 / usage、UBO 对齐、无 GL 对象创建', () => {
    const { gl, device } = makeDevice();
    const layout = device.createBindGroupLayout(PLAN_LAYOUT);
    const uniformBuffer = device.createBuffer({ size: 512, usage: ['uniform'] });
    const texture = device.createTexture({ width: 2, height: 2, format: 'RGBA8' });
    const sampler = device.createSampler({});
    const validEntries = [
      { binding: 0, buffer: uniformBuffer, offsetBytes: 256, sizeBytes: 128 },
      { binding: 1, buffer: uniformBuffer, offsetBytes: 0, sizeBytes: 64 },
      { binding: 2, texture },
      { binding: 3, sampler },
    ] as const;

    gl.clearCalls();
    const group = device.createBindGroup({ layout, entries: validEntries });
    expect(typeof group).toBe('number');
    // BindGroup 是纯描述，不创建原生 GL 对象（只在 draw 时解析并绑定）
    expect(callsOf(gl, 'createBuffer')).toHaveLength(0);
    expect(callsOf(gl, 'createTexture')).toHaveLength(0);
    expect(gl.calls.every((call) => call.method === 'isContextLost')).toBe(true);

    // 缺 binding
    expectEngineError(
      () => device.createBindGroup({ layout, entries: validEntries.slice(0, 3) }),
      'INVALID_ARGUMENT',
    );
    // 多出 layout 没有的 binding
    expectEngineError(
      () =>
        device.createBindGroup({
          layout,
          entries: [...validEntries, { binding: 9, buffer: uniformBuffer }],
        }),
      'INVALID_ARGUMENT',
    );
    // 重复 binding
    expectEngineError(
      () =>
        device.createBindGroup({
          layout,
          entries: [...validEntries, { binding: 0, buffer: uniformBuffer }],
        }),
      'INVALID_ARGUMENT',
    );
    // 资源类型与 layout kind 不匹配（binding 2 是 texture，这里给 buffer）
    expectEngineError(
      () =>
        device.createBindGroup({
          layout,
          entries: [
            validEntries[0],
            validEntries[1],
            { binding: 2, buffer: uniformBuffer },
            validEntries[3],
          ],
        }),
      'INVALID_ARGUMENT',
    );
    // usage 不匹配：vertex buffer 不能绑到 uniform-buffer
    const vertexBuffer = device.createBuffer({ size: 512, usage: ['vertex'] });
    expectEngineError(
      () =>
        device.createBindGroup({
          layout,
          entries: [
            { binding: 0, buffer: vertexBuffer },
            validEntries[1],
            validEntries[2],
            validEntries[3],
          ],
        }),
      'INVALID_ARGUMENT',
    );
    // WebGL2 UBO 对齐：offset 128 不是 256 的倍数
    const alignError = expectEngineError(
      () =>
        device.createBindGroup({
          layout,
          entries: [
            { binding: 0, buffer: uniformBuffer, offsetBytes: 128, sizeBytes: 128 },
            validEntries[1],
            validEntries[2],
            validEntries[3],
          ],
        }),
      'INVALID_ARGUMENT',
    );
    expect(alignError.message).toContain('uniformBufferOffsetAlignment');
    // 越界
    expectEngineError(
      () =>
        device.createBindGroup({
          layout,
          entries: [
            { binding: 0, buffer: uniformBuffer, offsetBytes: 256, sizeBytes: 512 },
            validEntries[1],
            validEntries[2],
            validEntries[3],
          ],
        }),
      'INVALID_ARGUMENT',
    );
    // 已销毁资源不可用于新 BindGroup
    device.destroy(texture);
    expectEngineError(
      () => device.createBindGroup({ layout, entries: validEntries }),
      'NOT_FOUND',
    );
  });
});

describe('WebGL2GraphicsDevice — RenderTarget（FBO / colorTexture / resize / destroy）', () => {
  test('屏幕目标：唯一、尺寸跟随 drawingBuffer、无 colorTexture、不可 resize', () => {
    const { gl, device } = makeDevice();
    const screen = device.getScreenRenderTarget();
    expect(device.getScreenRenderTarget()).toBe(screen);
    expect(screen.isScreen).toBe(true);
    expect(screen.colorTexture).toBeNull();
    expect(screen.width).toBe(300);
    expect(screen.height).toBe(150);
    expect(screen.estimatedBytes).toBe(300 * 150 * 4 + 300 * 150 * 4);

    gl.setDrawingBufferSize(640, 360);
    expect(screen.width).toBe(640);
    expect(screen.height).toBe(360);

    expectEngineError(() => screen.resize(100, 100), 'CAPABILITY_UNAVAILABLE');
    expectEngineError(
      () => device.createRenderTarget({ width: 4, height: 4, colorFormat: 'RGBA8', isScreen: true }),
      'INVALID_ARGUMENT',
    );

    screen.destroy();
    expectEngineError(() => device.getScreenRenderTarget(), 'INVALID_STATE');
  });

  test('离屏目标：FBO + 颜色纹理 + 深度 renderbuffer，colorTexture 归目标所有', () => {
    const { gl, device } = makeDevice();
    gl.clearCalls();
    const target = device.createRenderTarget({
      width: 16,
      height: 8,
      colorFormat: 'RGBA8',
      depthFormat: 'Depth24',
    });
    expect(target.isScreen).toBe(false);
    expect(target.colorTexture).not.toBeNull();
    expect(target.colorFormat).toBe('RGBA8');
    expect(target.depthFormat).toBe('Depth24');
    expect(target.estimatedBytes).toBe(16 * 8 * 4 + 16 * 8 * 4);

    expect(callsOf(gl, 'createTexture')).toHaveLength(1);
    expect(lastCall(gl, 'texStorage2D')?.args).toEqual([TEXTURE_2D, 1, RGBA8, 16, 8]);
    expect(lastCall(gl, 'createRenderbuffer')).toBeDefined();
    expect(lastCall(gl, 'renderbufferStorage')?.args).toEqual([
      RENDERBUFFER,
      DEPTH_COMPONENT24,
      16,
      8,
    ]);
    const texAttach = callsOf(gl, 'framebufferTexture2D');
    expect(texAttach[0]?.args[1]).toBe(COLOR_ATTACHMENT0);
    expect(texAttach[0]?.args[2]).toBe(TEXTURE_2D);
    expect(texAttach[0]?.args[4]).toBe(0);
    const rbAttach = callsOf(gl, 'framebufferRenderbuffer');
    expect(rbAttach[0]?.args[1]).toBe(DEPTH_ATTACHMENT);
    expect(rbAttach[0]?.args[2]).toBe(RENDERBUFFER);
    expect(callsOf(gl, 'checkFramebufferStatus')[0]?.args[0]).toBe(FRAMEBUFFER);

    // colorTexture 可作 writeTexture 目标
    gl.clearCalls();
    device.writeTexture(target.colorTexture!, new Uint8Array(16 * 8 * 4));
    expect(callsOf(gl, 'texSubImage2D')).toHaveLength(1);

    // 不能单独 destroy 目标颜色纹理（ADR-0018）
    expectEngineError(
      () => device.destroy(target.colorTexture! as never),
      'INVALID_ARGUMENT',
    );

    // 深度格式映射：Depth16 / Depth24Stencil8 / null
    gl.clearCalls();
    device.createRenderTarget({
      width: 4,
      height: 4,
      colorFormat: 'RGBA8',
      depthFormat: 'Depth24Stencil8',
    });
    expect(lastCall(gl, 'renderbufferStorage')?.args[1]).toBe(DEPTH24_STENCIL8);
    expect(callsOf(gl, 'framebufferRenderbuffer')[0]?.args[1]).toBe(DEPTH_STENCIL_ATTACHMENT);

    gl.clearCalls();
    device.createRenderTarget({ width: 4, height: 4, colorFormat: 'RGBA8', depthFormat: 'Depth16' });
    expect(lastCall(gl, 'renderbufferStorage')?.args[1]).toBe(DEPTH_COMPONENT16);

    gl.clearCalls();
    const noDepth = device.createRenderTarget({ width: 4, height: 4, colorFormat: 'RGBA8' });
    expect(noDepth.depthFormat).toBeNull();
    expect(callsOf(gl, 'createRenderbuffer')).toHaveLength(0);
    expect(callsOf(gl, 'framebufferRenderbuffer')).toHaveLength(0);
  });

  test('FBO 不完整：报 INTERNAL 并清理全部已创建 GL 对象，不留下目标', () => {
    const gl = new FakeWebGL2Context({
      framebufferStatus: 0x8cd6, // FRAMEBUFFER_INCOMPLETE_ATTACHMENT
      uniformBlockDataSize: 64,
    });
    const device = new WebGL2GraphicsDevice(gl);
    gl.clearCalls();
    const error = expectEngineError(
      () => device.createRenderTarget({ width: 8, height: 8, colorFormat: 'RGBA8', depthFormat: 'Depth24' }),
      'INTERNAL',
    );
    expect(error.details?.status).toBe(0x8cd6);
    expect(callsOf(gl, 'deleteFramebuffer')).toHaveLength(1);
    expect(callsOf(gl, 'deleteRenderbuffer')).toHaveLength(1);
    expect(callsOf(gl, 'deleteTexture')).toHaveLength(1);
  });

  test('L1 门控：RGBA16F 渲染目标与 MSAA 在 L0 拒绝，自定义已实现 profile 才放行', () => {
    const gl = new FakeWebGL2Context({
      extensions: [EXT_COLOR_BUFFER_FLOAT],
      uniformBlockDataSize: 64,
    });
    const device = new WebGL2GraphicsDevice(gl);
    expectEngineError(
      () => device.createRenderTarget({ width: 8, height: 8, colorFormat: 'RGBA16F' }),
      'CAPABILITY_UNAVAILABLE',
    );
    expectEngineError(
      () => device.createRenderTarget({ width: 8, height: 8, colorFormat: 'RGBA8', sampleCount: 2 }),
      'CAPABILITY_UNAVAILABLE',
    );
    expectEngineError(
      () => device.createRenderTarget({ width: 0, height: 8, colorFormat: 'RGBA8' }),
      'INVALID_ARGUMENT',
    );

    const l1Caps: GraphicsCapabilities = {
      ...device.caps,
      floatRenderTarget: true,
    };
    const l1Device = new WebGL2GraphicsDevice(gl, { implementedCapabilities: l1Caps });
    gl.clearCalls();
    const hdr = l1Device.createRenderTarget({ width: 8, height: 8, colorFormat: 'RGBA16F' });
    expect(hdr.colorFormat).toBe('RGBA16F');
    expect(lastCall(gl, 'texStorage2D')?.args[2]).toBe(RGBA16F);
  });

  test('resize：重建 FBO 并立即释放旧 GL 对象，colorTexture 句柄稳定', () => {
    const { gl, device } = makeDevice();
    const target = device.createRenderTarget({
      width: 16,
      height: 16,
      colorFormat: 'RGBA8',
      depthFormat: 'Depth24',
    });
    const colorHandle = target.colorTexture!;
    const oldHandles = gl.createdHandles.map((record) => record.handle);

    gl.clearCalls();
    target.resize(8, 4);
    expect(target.width).toBe(8);
    expect(target.height).toBe(4);
    expect(target.colorTexture).toBe(colorHandle);
    expect(target.estimatedBytes).toBe(8 * 4 * 4 + 8 * 4 * 4);
    expect(lastCall(gl, 'texStorage2D')?.args).toEqual([TEXTURE_2D, 1, RGBA8, 8, 4]);
    // 旧的 FBO / 颜色纹理 / 深度 renderbuffer 全部立即释放
    for (const oldHandle of oldHandles) {
      expect(gl.isHandleDeleted(oldHandle)).toBe(true);
    }
    // 新尺寸下 writeTexture 生效（句柄不变）
    gl.clearCalls();
    device.writeTexture(colorHandle, new Uint8Array(8 * 4 * 4));
    expect(lastCall(gl, 'texSubImage2D')?.args.slice(4, 6)).toEqual([8, 4]);
  });

  test('resize 失败回滚：旧 FBO / 尺寸保持不变；恢复后再次 resize 成功', () => {
    const { gl, device } = makeDevice();
    const target = device.createRenderTarget({
      width: 8,
      height: 8,
      colorFormat: 'RGBA8',
      depthFormat: 'Depth24',
    });
    const colorHandle = target.colorTexture!;
    const oldHandles = gl.createdHandles.map((record) => record.handle);

    gl.setFramebufferStatus(0x8cd6);
    expectEngineError(() => target.resize(32, 32), 'INTERNAL');
    expect(target.width).toBe(8);
    expect(target.height).toBe(8);
    // 旧资源保持存活、新创建的失败对象已清理
    for (const oldHandle of oldHandles) {
      expect(gl.isHandleDeleted(oldHandle)).toBe(false);
    }
    const liveHandles = gl.createdHandles
      .map((record) => record.handle)
      .filter((handle) => !gl.isHandleDeleted(handle));
    expect(liveHandles.length).toBe(oldHandles.length);
    // colorTexture 句柄仍可写
    device.writeTexture(colorHandle, new Uint8Array(8 * 8 * 4));

    gl.setFramebufferStatus(FRAMEBUFFER_COMPLETE);
    target.resize(32, 32);
    expect(target.width).toBe(32);
    expect(target.height).toBe(32);

    // resize 参数非法不改变状态
    expectEngineError(() => target.resize(0, 32), 'INVALID_ARGUMENT');
    expect(target.width).toBe(32);
  });

  test('destroy：释放 FBO / 颜色纹理 / 深度 renderbuffer，幂等且使 colorTexture 失效', () => {
    const { gl, device } = makeDevice();
    const target = device.createRenderTarget({
      width: 8,
      height: 8,
      colorFormat: 'RGBA8',
      depthFormat: 'Depth24',
    });
    const colorHandle = target.colorTexture!;
    const handles = gl.createdHandles.map((record) => record.handle);
    gl.clearCalls();
    target.destroy();
    expect(target.destroyed).toBe(true);
    expect(target.estimatedBytes).toBe(0);
    expect(callsOf(gl, 'deleteFramebuffer')).toHaveLength(1);
    expect(callsOf(gl, 'deleteTexture')).toHaveLength(1);
    expect(callsOf(gl, 'deleteRenderbuffer')).toHaveLength(1);
    for (const handle of handles) {
      expect(gl.isHandleDeleted(handle)).toBe(true);
    }

    // destroy 幂等：不再发 GL delete
    gl.clearCalls();
    target.destroy();
    expect(callsOf(gl, 'deleteFramebuffer')).toHaveLength(0);
    expectEngineError(() => target.resize(4, 4), 'INVALID_STATE');

    // colorTexture 句柄失效
    expectEngineError(() => device.writeTexture(colorHandle, new Uint8Array(4)), 'NOT_FOUND');
    const layout = device.createBindGroupLayout({
      entries: [{ binding: 0, visibility: ['fragment'], kind: 'texture' }],
    });
    expectEngineError(
      () => device.createBindGroup({ layout, entries: [{ binding: 0, texture: colorHandle }] }),
      'NOT_FOUND',
    );
  });

  test('目标颜色纹理可绑定到 BindGroup（ADR-0018）', () => {
    const { device } = makeDevice();
    const target = device.createRenderTarget({ width: 4, height: 4, colorFormat: 'RGBA8' });
    const layout = device.createBindGroupLayout({
      entries: [{ binding: 0, visibility: ['fragment'], kind: 'texture' }],
    });
    const group = device.createBindGroup({
      layout,
      entries: [{ binding: 0, texture: target.colorTexture! }],
    });
    expect(typeof group).toBe('number');
  });
});

describe('WebGL2GraphicsDevice — context loss 终态规则', () => {
  test('运行期丢失：所有触达 GPU 的操作抛 INVALID_STATE，destroy 仍允许且不发 GL delete', () => {
    const { gl, device } = makeDevice();
    const buffer = device.createBuffer({ size: 16, usage: ['vertex', 'uniform'] });
    const texture = device.createTexture({ width: 4, height: 4, format: 'RGBA8' });
    const target = device.createRenderTarget({ width: 4, height: 4, colorFormat: 'RGBA8' });
    const screen = device.getScreenRenderTarget();

    gl.setContextLost(true);
    expectEngineError(() => device.createBuffer({ size: 4, usage: ['vertex'] }), 'INVALID_STATE');
    expectEngineError(() => device.writeBuffer(buffer, new Uint8Array(4)), 'INVALID_STATE');
    expectEngineError(() => device.createTexture({ width: 2, height: 2, format: 'RGBA8' }), 'INVALID_STATE');
    expectEngineError(() => device.writeTexture(texture, new Uint8Array(64)), 'INVALID_STATE');
    expectEngineError(() => device.createSampler({}), 'INVALID_STATE');
    expectEngineError(
      () => device.createShader({ language: 'glsl-es-300', stage: 'vertex', code: 'void main() {}', bindings: emptyMeta() }),
      'INVALID_STATE',
    );
    expectEngineError(
      () => device.createBindGroupLayout({ entries: [] }),
      'INVALID_STATE',
    );
    expectEngineError(
      () => device.createRenderTarget({ width: 4, height: 4, colorFormat: 'RGBA8' }),
      'INVALID_STATE',
    );
    expectEngineError(() => target.resize(8, 8), 'INVALID_STATE');
    expectEngineError(() => device.beginFrame(), 'INVALID_STATE');

    // 只读元数据仍可读
    expect(device.caps.msaa).toBe(1);
    expect(device.limits.maxTextureDimension2D).toBeGreaterThan(0);
    expect(screen.width).toBe(300);

    // destroy 允许且不发 GL delete（context 已丢失）
    gl.clearCalls();
    device.destroy(buffer);
    device.destroy(texture);
    target.destroy();
    expect(callsOf(gl, 'deleteBuffer')).toHaveLength(0);
    expect(callsOf(gl, 'deleteTexture')).toHaveLength(0);
    expect(callsOf(gl, 'deleteFramebuffer')).toHaveLength(0);
    expect(target.destroyed).toBe(true);
    expectEngineError(() => device.destroy(buffer), 'NOT_FOUND');
  });

  test('终态不可原地恢复：isContextLost 恢复 false 后设备仍拒绝 GPU 操作', () => {
    const { gl, device } = makeDevice();
    const buffer = device.createBuffer({ size: 8, usage: ['vertex'] });
    gl.setContextLost(true);
    expectEngineError(() => device.writeBuffer(buffer, new Uint8Array(4)), 'INVALID_STATE');
    gl.setContextLost(false);
    expectEngineError(() => device.writeBuffer(buffer, new Uint8Array(4)), 'INVALID_STATE');
    expectEngineError(() => device.createBuffer({ size: 8, usage: ['vertex'] }), 'INVALID_STATE');
    // destroy 仍可清理
    device.destroy(buffer);
  });
});

describe('WebGL2GraphicsDevice — 完整生命周期无 GL 对象泄漏', () => {
  test('创建全部资源与离屏目标后逐个 destroy / 目标 destroy，所有 GL 对象都被删除', () => {
    const { gl, device } = makeDevice();
    const vertexShader = makeShader(device, 'vertex', PLAN_VERTEX_META);
    const fragmentShader = makeShader(device, 'fragment', PLAN_FRAGMENT_META);
    const layout = device.createBindGroupLayout(PLAN_LAYOUT);
    const pipeline = device.createRenderPipeline({
      vertexShader,
      fragmentShader,
      bindGroupLayouts: [layout],
    });
    const buffer = device.createBuffer({ size: 512, usage: ['uniform', 'vertex'] });
    const texture = device.createTexture({ width: 4, height: 4, format: 'RGBA8' });
    const sampler = device.createSampler({});
    const group = device.createBindGroup({
      layout,
      entries: [
        { binding: 0, buffer, offsetBytes: 0, sizeBytes: 256 },
        { binding: 1, buffer, offsetBytes: 256, sizeBytes: 256 },
        { binding: 2, texture },
        { binding: 3, sampler },
      ],
    });
    const target = device.createRenderTarget({
      width: 8,
      height: 8,
      colorFormat: 'RGBA8',
      depthFormat: 'Depth24',
    });

    device.destroy(group);
    device.destroy(pipeline);
    device.destroy(sampler);
    device.destroy(texture);
    device.destroy(buffer);
    device.destroy(layout);
    device.destroy(vertexShader);
    device.destroy(fragmentShader);
    target.destroy();

    // uniform-location 由 getUniformLocation 返回，GL 没有删除入口（随 program 释放）；
    // 其余由设备创建的 GL 对象必须全部显式删除。
    const leaked = gl.createdHandles.filter(
      (record) => record.kind !== 'uniform-location' && !gl.isHandleDeleted(record.handle),
    );
    expect(leaked).toEqual([]);
  });
});
