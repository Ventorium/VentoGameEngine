/**
 * mesh-lit 着色器资产 / 构建期 naga 产物契约 + 材质 / UBO 打包 / Lambert 公式测试。
 * 构建链测试只写临时目录，不修改仓库内生成物。
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { EngineError } from '../packages/core/src/index';
import {
  computeLambertColor,
  meshLitShaderFromGenerated,
  meshLitShaderFromWgsl,
  normalizeMeshLitShader,
  OBJECT_UNIFORMS_BYTES,
  OBJECT_UNIFORMS_LAYOUT,
  packObjectUniforms,
  packSceneUniforms,
  resolveMeshLitMaterial,
  SCENE_GLOBALS_BYTES,
  SCENE_GLOBALS_LAYOUT,
  type MeshLitShader,
  type SceneUniformData,
} from '../packages/renderer-3d/src/index';
import { buildEngineShaders } from '../tools/build-engine-shaders';
import { lintWgsl } from '../tools/shaders/lint-wgsl';
import { REPO_ROOT } from '../tools/build-shaders';

const ASSET_PATH = join(REPO_ROOT, 'assets', 'shaders', 'mesh-lit.wgsl');
const ASSET_TEXT = readFileSync(ASSET_PATH, 'utf8');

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

function bytesToFloats(bytes: Uint8Array): number[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const values: number[] = [];
  for (let offset = 0; offset + 4 <= bytes.byteLength; offset += 4) {
    values.push(view.getFloat32(offset, true));
  }
  return values;
}

describe('assets/shaders/mesh-lit.wgsl 资产契约', () => {
  test('存在、非空、通过 WGSL linter，且资产目录仍只含 .wgsl', () => {
    expect(existsSync(ASSET_PATH)).toBe(true);
    expect(ASSET_TEXT.trim().length).toBeGreaterThan(0);
    const files = readdirSync(join(REPO_ROOT, 'assets', 'shaders')).sort();
    expect(files.every((name) => name.endsWith('.wgsl'))).toBe(true);
    expect(files).toContain('mesh-lit.wgsl');
    expect(lintWgsl(ASSET_TEXT)).toEqual([]);
  });

  test('绑定约定、入口点、顶点输入/输出与 Lambert 公式文本', () => {
    expect(ASSET_TEXT).toContain('@group(0) @binding(0) var<uniform> sceneGlobals: SceneGlobals;');
    expect(ASSET_TEXT).toContain('@group(1) @binding(0) var<uniform> objectUniforms: ObjectUniforms;');
    expect(ASSET_TEXT).not.toMatch(/@group\([^)]*\)\s*@binding\([1-9]\d*\)/);
    expect(ASSET_TEXT).toMatch(/@vertex\s+fn\s+vs_main\s*\(/);
    expect(ASSET_TEXT).toMatch(/@fragment\s+fn\s+fs_main\s*\(/);
    // 顶点输入 location 0/1/2：position / normal / uv
    expect(ASSET_TEXT).toContain('@location(0) position: vec3<f32>');
    expect(ASSET_TEXT).toContain('@location(1) normal: vec3<f32>');
    expect(ASSET_TEXT).toContain('@location(2) uv: vec2<f32>');
    // 输出：clip position + worldNormal + uv
    expect(ASSET_TEXT).toContain('@builtin(position) clipPosition: vec4<f32>');
    expect(ASSET_TEXT).toContain('@location(0) worldNormal: vec3<f32>');
    expect(ASSET_TEXT).toContain('@location(1) uv: vec2<f32>');
    // 光照公式：normalize / Lambert / ambient + lightColor*diffuse + emissive / clamp
    expect(ASSET_TEXT).toContain('normalize(input.worldNormal)');
    expect(ASSET_TEXT).toContain('normalize(sceneGlobals.lightDirection.xyz)');
    expect(ASSET_TEXT).toContain('max(dot(normal, lightDirection), 0.0)');
    expect(ASSET_TEXT).toContain('sceneGlobals.ambientColor.rgb + sceneGlobals.lightColor.rgb * diffuse');
    expect(ASSET_TEXT).toContain('base.rgb * lighting + base.rgb * objectUniforms.params.x');
    expect(ASSET_TEXT).toContain('clamp(rgb, vec3<f32>(0.0), vec3<f32>(1.0))');
    expect(ASSET_TEXT).toContain('clamp(base.a, 0.0, 1.0)');
    // 无纹理 / 采样器
    expect(ASSET_TEXT).not.toMatch(/texture_2d|sampler\b/);
  });
});

describe('构建期 naga 产物与 shader helper（临时目录）', () => {
  let tempDir = '';
  let outputs: readonly string[] = [];
  let meta: unknown;
  let files: Record<string, string> = {};
  let shader: MeshLitShader;

  beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'vento-mesh-lit-build-'));
    const result = await buildEngineShaders({ outputDir: tempDir, verbose: false });
    outputs = result.outputs;
    meta = JSON.parse(readFileSync(join(tempDir, 'mesh-lit.webgl2.meta.json'), 'utf8')) as unknown;
    files = {
      'mesh-lit.vertex.webgl2.glsl': readFileSync(
        join(tempDir, 'mesh-lit.vertex.webgl2.glsl'),
        'utf8',
      ),
      'mesh-lit.fragment.webgl2.glsl': readFileSync(
        join(tempDir, 'mesh-lit.fragment.webgl2.glsl'),
        'utf8',
      ),
    };
    shader = meshLitShaderFromGenerated(meta, files);
  });

  afterAll(() => {
    if (tempDir.length > 0) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test('生成 mesh-lit vertex/fragment GLSL + meta，并在临时目录中', () => {
    expect(tempDir.startsWith(REPO_ROOT)).toBe(false);
    const names = outputs.map((file) => file.split('/').pop());
    expect(names).toContain('mesh-lit.vertex.webgl2.glsl');
    expect(names).toContain('mesh-lit.fragment.webgl2.glsl');
    expect(names).toContain('mesh-lit.webgl2.meta.json');
    const vertex = files['mesh-lit.vertex.webgl2.glsl']!;
    const fragment = files['mesh-lit.fragment.webgl2.glsl']!;
    expect(vertex.startsWith('#version 300 es')).toBe(true);
    expect(fragment.startsWith('#version 300 es')).toBe(true);
    expect(vertex).toContain('layout(location = 0) in vec3');
    expect(vertex).toContain('layout(location = 1) in vec3');
    expect(vertex).toContain('layout(location = 2) in vec2');
    expect(fragment).toContain('normalize(');
    expect(fragment).toContain('clamp(');
    // naga 构建期坐标空间调整：GLSL 后端会翻转 y 并把 z [0,1] 映射到 [-1,1]；
    // 本切片未做双后端真实验证，仅确认构建物的可观察事实。
    expect(vertex).toContain('gl_Position.yz = vec2(-gl_Position.y, gl_Position.z * 2.0 - gl_Position.w);');
  });

  test('meta 记录两个 uniform block（group 0 / group 1），无纹理绑定', () => {
    const parsed = meta as {
      source: string;
      language: string;
      glslVersion: number;
      stages: {
        stage: string;
        entryPoint: string;
        file: string;
        uniformBlocks: { group: number; binding: number; name: string; glslName: string }[];
        textures: unknown[];
      }[];
    };
    expect(parsed.source).toBe('assets/shaders/mesh-lit.wgsl');
    expect(parsed.language).toBe('glsl-es-300');
    expect(parsed.glslVersion).toBe(300);
    expect(parsed.stages.map((s) => [s.stage, s.entryPoint, s.file])).toEqual([
      ['vertex', 'vs_main', 'mesh-lit.vertex.webgl2.glsl'],
      ['fragment', 'fs_main', 'mesh-lit.fragment.webgl2.glsl'],
    ]);
    for (const stage of parsed.stages) {
      expect(stage.uniformBlocks.map((b) => [b.group, b.binding, b.name])).toEqual([
        [0, 0, 'sceneGlobals'],
        [1, 0, 'objectUniforms'],
      ]);
      expect(stage.textures).toEqual([]);
      expect(stage.uniformBlocks[0]!.glslName).toContain('SceneGlobals_block_0');
      expect(stage.uniformBlocks[1]!.glslName).toContain('ObjectUniforms_block_1');
    }
  });

  test('meshLitShaderFromGenerated 组装 GLSL 变体（语言、入口点、bindings、代码）', () => {
    expect(shader.language).toBe('glsl-es-300');
    expect(shader.vertexEntryPoint).toBe('vs_main');
    expect(shader.fragmentEntryPoint).toBe('fs_main');
    expect(shader.vertexCode).toBe(files['mesh-lit.vertex.webgl2.glsl']!);
    expect(shader.fragmentCode).toBe(files['mesh-lit.fragment.webgl2.glsl']!);
    expect(shader.vertexBindings?.uniformBlocks.map((b) => [b.group, b.binding])).toEqual([
      [0, 0],
      [1, 0],
    ]);
    expect(shader.fragmentBindings?.textures).toEqual([]);
  });

  test('meshLitShaderFromGenerated 错误路径：meta 非法、阶段缺失、代码缺失/空、链式错误', () => {
    expectEngineError(() => meshLitShaderFromGenerated({}, files), 'INVALID_ARGUMENT');
    expectEngineError(
      () => meshLitShaderFromGenerated(meta, null as unknown as Record<string, string>),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        meshLitShaderFromGenerated(meta, {
          'mesh-lit.vertex.webgl2.glsl': files['mesh-lit.vertex.webgl2.glsl']!,
        }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        meshLitShaderFromGenerated(meta, {
          ...files,
          'mesh-lit.fragment.webgl2.glsl': '   ',
        }),
      'INVALID_ARGUMENT',
    );
    const metaObj = meta as { stages: unknown[] };
    const onlyVertex = { ...metaObj, stages: [metaObj.stages[0]] };
    expectEngineError(() => meshLitShaderFromGenerated(onlyVertex, files), 'INVALID_ARGUMENT');
  });
});

describe('shader 构造 helper 与归一化', () => {
  test('meshLitShaderFromWgsl：默认入口点、自定义入口点、错误', () => {
    const wgsl = meshLitShaderFromWgsl(ASSET_TEXT);
    expect(wgsl.language).toBe('wgsl');
    expect(wgsl.vertexCode).toBe(ASSET_TEXT);
    expect(wgsl.fragmentCode).toBe(ASSET_TEXT);
    expect(wgsl.vertexEntryPoint).toBe('vs_main');
    expect(wgsl.fragmentEntryPoint).toBe('fs_main');
    expect(wgsl.vertexBindings).toBeUndefined();
    expect(wgsl.fragmentBindings).toBeUndefined();
    const custom = meshLitShaderFromWgsl(ASSET_TEXT, {
      vertexEntryPoint: 'vertexMain',
      fragmentEntryPoint: 'fragmentMain',
    });
    expect(custom.vertexEntryPoint).toBe('vertexMain');
    expect(custom.fragmentEntryPoint).toBe('fragmentMain');
    expectEngineError(() => meshLitShaderFromWgsl(''), 'INVALID_ARGUMENT');
    expectEngineError(() => meshLitShaderFromWgsl('  '), 'INVALID_ARGUMENT');
    expectEngineError(() => meshLitShaderFromWgsl(123 as unknown as string), 'INVALID_ARGUMENT');
    expectEngineError(
      () => meshLitShaderFromWgsl(ASSET_TEXT, { vertexEntryPoint: '' }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => meshLitShaderFromWgsl(ASSET_TEXT, null as unknown as Record<string, string>),
      'INVALID_ARGUMENT',
    );
  });

  test('normalizeMeshLitShader 校验字段、GLSL bindings 必需、固定绑定布局', () => {
    const wgsl = normalizeMeshLitShader(meshLitShaderFromWgsl(ASSET_TEXT));
    expect(wgsl.language).toBe('wgsl');
    expect(wgsl.vertexBindings).toBeUndefined();

    expectEngineError(() => normalizeMeshLitShader(null), 'INVALID_ARGUMENT');
    expectEngineError(() => normalizeMeshLitShader({}), 'INVALID_ARGUMENT');
    const base = {
      language: 'glsl-es-300',
      vertexCode: 'v',
      fragmentCode: 'f',
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
    };
    expectEngineError(() => normalizeMeshLitShader(base), 'INVALID_ARGUMENT');
    const goodMeta = {
      uniformBlocks: [
        { group: 0, binding: 0, name: 'sceneGlobals', glslName: 'S' },
        { group: 1, binding: 0, name: 'objectUniforms', glslName: 'O' },
      ],
      textures: [],
    };
    const valid = normalizeMeshLitShader({
      ...base,
      vertexBindings: goodMeta,
      fragmentBindings: goodMeta,
    });
    expect(valid.vertexBindings?.uniformBlocks).toHaveLength(2);
    // 只给单阶段 bindings
    expectEngineError(
      () => normalizeMeshLitShader({ ...base, vertexBindings: goodMeta }),
      'INVALID_ARGUMENT',
    );
    // 纹理绑定不允许
    expectEngineError(
      () =>
        normalizeMeshLitShader({
          ...base,
          vertexBindings: goodMeta,
          fragmentBindings: { ...goodMeta, textures: [{ kind: 'sampled-texture' }] },
        }),
      'INVALID_ARGUMENT',
    );
    // group / binding 位置不符
    expectEngineError(
      () =>
        normalizeMeshLitShader({
          ...base,
          vertexBindings: {
            ...goodMeta,
            uniformBlocks: [{ ...goodMeta.uniformBlocks[0], binding: 1 }],
          },
          fragmentBindings: goodMeta,
        }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        normalizeMeshLitShader({
          ...base,
          vertexBindings: { ...goodMeta, uniformBlocks: [goodMeta.uniformBlocks[0]] },
          fragmentBindings: goodMeta,
        }),
      'INVALID_ARGUMENT',
    );
  });
});

describe('材质与 UBO 打包（小端、std140 一致布局）', () => {
  test('布局常量：SceneGlobals 128 字节、ObjectUniforms 160 字节', () => {
    expect(SCENE_GLOBALS_BYTES).toBe(128);
    expect(OBJECT_UNIFORMS_BYTES).toBe(160);
    expect(SCENE_GLOBALS_LAYOUT.viewProjection.offsetBytes).toBe(0);
    expect(SCENE_GLOBALS_LAYOUT.cameraPosition.offsetBytes).toBe(64);
    expect(SCENE_GLOBALS_LAYOUT.lightDirection.offsetBytes).toBe(80);
    expect(SCENE_GLOBALS_LAYOUT.lightColor.offsetBytes).toBe(96);
    expect(SCENE_GLOBALS_LAYOUT.ambientColor.offsetBytes).toBe(112);
    expect(OBJECT_UNIFORMS_LAYOUT.model.offsetBytes).toBe(0);
    expect(OBJECT_UNIFORMS_LAYOUT.normalMatrix.offsetBytes).toBe(64);
    expect(OBJECT_UNIFORMS_LAYOUT.baseColor.offsetBytes).toBe(128);
    expect(OBJECT_UNIFORMS_LAYOUT.params.offsetBytes).toBe(144);
  });

  test('packSceneUniforms：逐字段偏移、w 分量、lightDirection 归一化、小端字节序', () => {
    const viewProjection = new Float32Array(16);
    for (let i = 0; i < 16; i += 1) viewProjection[i] = i + 0.5;
    const data: SceneUniformData = {
      viewProjection,
      cameraPosition: [1, 2, 3],
      lightDirection: [0, 3, 4],
      lightColor: [0.5, 0.25, 0.125],
      ambientColor: [0.1, 0.2, 0.3],
    };
    const bytes = packSceneUniforms(data);
    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(bytes.byteLength).toBe(128);
    const floats = bytesToFloats(bytes);
    expect(floats).toHaveLength(32);
    // matrix 0..15
    for (let i = 0; i < 16; i += 1) {
      expect(floats[i]).toBeCloseTo(i + 0.5, 5);
    }
    // cameraPosition offset 64 → float 16..19; w = 1
    expect(floats.slice(16, 20)).toEqual([1, 2, 3, 1]);
    // lightDirection offset 80 → float 20..23; normalized (0, 0.6, 0.8), w = 0
    expect(floats[20]).toBeCloseTo(0, 6);
    expect(floats[21]).toBeCloseTo(0.6, 6);
    expect(floats[22]).toBeCloseTo(0.8, 6);
    expect(floats[23]).toBe(0);
    // lightColor offset 96 → float 24..27; w = 1
    expect(floats.slice(24, 28)).toEqual([0.5, 0.25, 0.125, 1]);
    // ambientColor offset 112 → float 28..31; w = 1
    expect(floats.slice(28, 32).map((v) => Math.fround(v))).toEqual(
      [0.1, 0.2, 0.3, 1].map((v) => Math.fround(v)),
    );
    // 小端：bytes[0..3] 对应 float 0.5 的 little-endian 0x3f000000 → 00 00 00 3f
    expect(Array.from(bytes.slice(0, 4))).toEqual([0x00, 0x00, 0x00, 0x3f]);
    // 确定性
    expect(Array.from(packSceneUniforms(data))).toEqual(Array.from(bytes));
  });

  test('packObjectUniforms：model / normalMatrix / baseColor / params(emissive) 偏移与字节序', () => {
    const model = new Float32Array(16);
    for (let i = 0; i < 16; i += 1) model[i] = i;
    const normalMatrix = new Float32Array(16);
    for (let i = 0; i < 16; i += 1) normalMatrix[i] = 100 + i;
    const bytes = packObjectUniforms({
      model,
      normalMatrix,
      baseColor: [0.25, 0.5, 0.75, 0.8],
      emissive: 0.125,
    });
    expect(bytes.byteLength).toBe(160);
    const floats = bytesToFloats(bytes);
    expect(floats).toHaveLength(40);
    expect(floats.slice(0, 16).map((v) => Math.round(v))).toEqual(Array.from({ length: 16 }, (_, i) => i));
    expect(floats.slice(16, 32).map((v) => Math.round(v))).toEqual(
      Array.from({ length: 16 }, (_, i) => 100 + i),
    );
    expect(floats.slice(32, 36)).toEqual([0.25, 0.5, 0.75, 0.8].map((v) => Math.fround(v)));
    expect(floats.slice(36, 40)).toEqual([0.125, 0, 0, 0]);
    // 缺省 baseColor=white, emissive=0
    const defaults = bytesToFloats(packObjectUniforms({ model, normalMatrix }));
    expect(defaults.slice(32, 36)).toEqual([1, 1, 1, 1]);
    expect(defaults.slice(36, 40)).toEqual([0, 0, 0, 0]);
    // emissive=0.125 在 offset 144 字节：0.125 = 0x3e000000 little-endian 00 00 00 3e
    expect(Array.from(bytes.slice(144, 148))).toEqual([0x00, 0x00, 0x00, 0x3e]);
  });

  test('packSceneUniforms / packObjectUniforms 校验非法输入并带 hint', () => {
    const viewProjection = new Float32Array(16);
    const baseScene: SceneUniformData = {
      viewProjection,
      cameraPosition: [0, 0, 3],
      lightDirection: [0, 1, 0],
      lightColor: [1, 1, 1],
      ambientColor: [0, 0, 0],
    };
    expectEngineError(() => packSceneUniforms(null as unknown as SceneUniformData), 'INVALID_ARGUMENT');
    expectEngineError(
      () => packSceneUniforms({ ...baseScene, viewProjection: new Float32Array(15) }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => packSceneUniforms({ ...baseScene, cameraPosition: [0, NaN, 3] }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => packSceneUniforms({ ...baseScene, lightDirection: [0, 0, 0] }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => packSceneUniforms({ ...baseScene, lightColor: [-1, 1, 1] }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => packSceneUniforms({ ...baseScene, ambientColor: [1, 1] as unknown as [number, number, number] }),
      'INVALID_ARGUMENT',
    );

    const model = new Float32Array(16);
    const baseObject = { model, normalMatrix: new Float32Array(16) };
    expectEngineError(() => packObjectUniforms(null as unknown as Parameters<typeof packObjectUniforms>[0]), 'INVALID_ARGUMENT');
    expectEngineError(
      () => packObjectUniforms({ ...baseObject, normalMatrix: new Float32Array(15).fill(0) }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => packObjectUniforms({ ...baseObject, normalMatrix: new Float32Array(16).fill(NaN) }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => packObjectUniforms({ ...baseObject, baseColor: [1, 1, 1, -0.1] }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => packObjectUniforms({ ...baseObject, emissive: -1 }),
      'INVALID_ARGUMENT',
    );
  });

  test('resolveMeshLitMaterial 默认值与校验、不修改输入', () => {
    expect(resolveMeshLitMaterial()).toEqual({ baseColor: [1, 1, 1, 1], emissive: 0 });
    const material = { baseColor: [0.2, 0.4, 0.6, 0.8] as const, emissive: 0.1 };
    expect(resolveMeshLitMaterial(material)).toEqual({
      baseColor: [0.2, 0.4, 0.6, 0.8],
      emissive: 0.1,
    });
    expect(material.emissive).toBe(0.1);
    expectEngineError(() => resolveMeshLitMaterial(null as unknown as Parameters<typeof resolveMeshLitMaterial>[0]), 'INVALID_ARGUMENT');
    expectEngineError(() => resolveMeshLitMaterial({ baseColor: [1, 1, 1] as unknown as [number, number, number, number] }), 'INVALID_ARGUMENT');
    expectEngineError(() => resolveMeshLitMaterial({ baseColor: [1, 1, 1, NaN] }), 'INVALID_ARGUMENT');
    expectEngineError(() => resolveMeshLitMaterial({ emissive: Infinity }), 'INVALID_ARGUMENT');
  });

  test('computeLambertColor 与 WGSL 公式一致（含背面无直射光、clamp、alpha）', () => {
    const base = {
      normal: [0, 1, 0] as const,
      lightDirection: [0, 2, 0] as const,
      lightColor: [1, 0.5, 0.25] as const,
      ambientColor: [0.1, 0.2, 0.3] as const,
      baseColor: [0.8, 0.4, 0.2, 1] as const,
      emissive: 0.05,
    };
    // diffuse=1：lighting = [1.1, 0.7, 0.55]；rgb = base * lighting + base * 0.05
    const color = computeLambertColor(base);
    expect(color[0]).toBeCloseTo(0.8 * 1.1 + 0.8 * 0.05, 6);
    expect(color[1]).toBeCloseTo(0.4 * 0.7 + 0.4 * 0.05, 6);
    expect(color[2]).toBeCloseTo(0.2 * 0.55 + 0.2 * 0.05, 6);
    expect(color[3]).toBe(1);

    // 背光（normal 与 lightDirection 相反）→ diffuse=0 → 仅 ambient + emissive
    const back = computeLambertColor({ ...base, normal: [0, -1, 0], emissive: 0 });
    expect(back[0]).toBeCloseTo(0.8 * 0.1, 6);
    expect(back[1]).toBeCloseTo(0.4 * 0.2, 6);
    expect(back[2]).toBeCloseTo(0.2 * 0.3, 6);

    // 超亮与 alpha 超界 clamp 到 [0,1]
    const clamped = computeLambertColor({
      ...base,
      lightColor: [10, 10, 10],
      ambientColor: [5, 5, 5],
      emissive: 2,
      baseColor: [1, 1, 1, 3],
    });
    expect(clamped).toEqual([1, 1, 1, 1]);
    // alpha = 0 保留 0；负数颜色分量属于非法输入（INVALID_ARGUMENT）
    expect(computeLambertColor({ ...base, baseColor: [0, 0, 0, 0] })[3]).toBe(0);
    expectEngineError(
      () => computeLambertColor({ ...base, baseColor: [0, 0, 0, -2] }),
      'INVALID_ARGUMENT',
    );

    // 非法输入
    expectEngineError(() => computeLambertColor({ ...base, normal: [0, 0, 0] }), 'INVALID_ARGUMENT');
    expectEngineError(() => computeLambertColor({ ...base, lightDirection: [0, 0, 0] }), 'INVALID_ARGUMENT');
    expectEngineError(() => computeLambertColor({ ...base, lightColor: [-1, 0, 0] }), 'INVALID_ARGUMENT');
    expectEngineError(() => computeLambertColor({ ...base, emissive: -0.1 }), 'INVALID_ARGUMENT');
  });
});
