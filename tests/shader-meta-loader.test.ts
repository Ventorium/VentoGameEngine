/**
 * G1 — naga meta → ShaderBindingMeta 加载/归一化层测试。
 *
 * 覆盖：
 * - 真实构建产物：在临时目录跑 `buildShaders`（不依赖 dist/），加载 basic.wgsl 的 meta，
 *   断言 vertex / fragment 两个 stage 的 bindings 与原始 meta 一致，并构造 ShaderDesc
 *   通过 Null 后端结构校验；
 * - 合成 meta 的归一化边界：sampler:null / 缺失 name 被省略、空数组合法、多入口 / compute；
 * - 坏数据：未知字段、缺失必需字段、类型错误、group/binding 负数或小数、未知 stage /
 *   language / version、重复绑定、重复 stage+entryPoint 等均抛 EngineError(INVALID_ARGUMENT)。
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { EngineError, isEngineError } from '../packages/core/src/index';
import {
  findNagaShaderStage,
  loadNagaShaderMeta,
  NullGraphicsDevice,
  shaderBindingMetaFromNaga,
  type NagaShaderMeta,
  type ShaderTextureBindingKind,
} from '../packages/graphics/src/index';
import { buildShaders } from '../tools/build-shaders';

function expectEngineError(fn: () => unknown): EngineError {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(EngineError);
  expect(isEngineError(caught)).toBe(true);
  const engineError = caught as EngineError;
  expect(engineError.code).toBe('INVALID_ARGUMENT');
  expect(engineError.hint).toBeTruthy();
  expect(engineError.message.length).toBeGreaterThan(0);
  return engineError;
}

function expectInvalidMeta(input: unknown): EngineError {
  return expectEngineError(() => loadNagaShaderMeta(input));
}

function minimalStage(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    stage: 'vertex',
    entryPoint: 'vs_main',
    file: 'synthetic.vertex.webgl2.glsl',
    uniformBlocks: [],
    textures: [],
    ...overrides,
  };
}

function minimalMeta(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    generator: 'vento-shader-compiler test',
    nagaVersion: '31.0.1',
    source: 'synthetic.wgsl',
    language: 'glsl-es-300',
    glslVersion: 300,
    stages: [minimalStage()],
    ...overrides,
  };
}

function metaWithStage(stageOverrides: Record<string, unknown>): Record<string, unknown> {
  return minimalMeta({ stages: [minimalStage(stageOverrides)] });
}

function metaWithStageObject(stage: Record<string, unknown>): Record<string, unknown> {
  return minimalMeta({ stages: [stage] });
}

function minimalTexture(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: 'sampled-texture',
    glslName: '_group_0_binding_1_fs',
    texture: { group: 0, binding: 1, name: 'albedo' },
    sampler: null,
    ...overrides,
  };
}

function withoutField(
  record: Record<string, unknown>,
  key: string,
): Record<string, unknown> {
  const copy = { ...record };
  delete copy[key];
  return copy;
}

/** 类型级验证：导出的 NagaShaderMeta 可直接描述真实 meta 形状。 */
const typedMinimalMeta: NagaShaderMeta = {
  schemaVersion: 1,
  generator: 'vento-shader-compiler test',
  nagaVersion: '31.0.1',
  source: 'synthetic.wgsl',
  language: 'glsl-es-300',
  glslVersion: 300,
  stages: [
    {
      stage: 'vertex',
      entryPoint: 'vs_main',
      file: 'synthetic.vertex.webgl2.glsl',
      uniformBlocks: [],
      textures: [],
    },
  ],
};

// 真实构建：输出到临时目录，不依赖 dist/ 是否预先存在；测试结束清理。
const workDir = mkdtempSync(join(tmpdir(), 'vento-shader-meta-'));
const outputDir = join(workDir, 'shaders');
const buildResult = await buildShaders({ outputDir, verbose: false });

afterAll(() => {
  rmSync(workDir, { recursive: true, force: true });
});

interface RawBindingLocation {
  group: number;
  binding: number;
  name: string;
}

interface RawStageMeta {
  stage: string;
  entryPoint: string;
  file: string;
  uniformBlocks: {
    group: number;
    binding: number;
    name: string;
    glslName: string;
  }[];
  textures: {
    kind: ShaderTextureBindingKind;
    glslName: string;
    texture: RawBindingLocation;
    sampler: RawBindingLocation | null;
  }[];
}

interface RawShaderMeta {
  schemaVersion: number;
  generator: string;
  nagaVersion: string;
  source: string;
  language: string;
  glslVersion: number;
  stages: RawStageMeta[];
}

describe('naga meta loader — 真实构建产物', () => {
  const metaPath = join(outputDir, 'basic.webgl2.meta.json');
  const rawMeta = JSON.parse(readFileSync(metaPath, 'utf8')) as RawShaderMeta;
  const loaded = loadNagaShaderMeta(rawMeta);

  test('buildShaders 在临时目录生成了真实 meta（含 generator 字段）', () => {
    expect(buildResult.outputs).toContain(metaPath);
    expect(rawMeta.schemaVersion).toBe(1);
    expect(rawMeta.generator).toContain('vento-shader-compiler');
    expect(rawMeta.nagaVersion).toBe('31.0.1');
    expect(rawMeta.language).toBe('glsl-es-300');
    expect(rawMeta.glslVersion).toBe(300);
    expect(rawMeta.stages.map((stage) => stage.stage)).toEqual(['vertex', 'fragment']);
  });

  test('拆出 vertex / fragment 两个 stage，bindings 与原始 meta 一致', () => {
    expect(loaded).toHaveLength(2);
    expect(loaded.map((stage) => stage.stage)).toEqual(['vertex', 'fragment']);

    for (const loadedStage of loaded) {
      const rawStage = rawMeta.stages.find((stage) => stage.stage === loadedStage.stage);
      expect(rawStage).toBeDefined();
      expect(loadedStage.entryPoint).toBe(rawStage!.entryPoint);
      expect(loadedStage.file).toBe(rawStage!.file);

      expect(loadedStage.bindings.uniformBlocks).toEqual(
        rawStage!.uniformBlocks.map(({ group, binding, name, glslName }) => ({
          group,
          binding,
          name,
          glslName,
        })),
      );
      expect(loadedStage.bindings.textures).toEqual(
        rawStage!.textures.map((texture) => ({
          kind: texture.kind,
          glslName: texture.glslName,
          texture: {
            group: texture.texture.group,
            binding: texture.texture.binding,
            name: texture.texture.name,
          },
          ...(texture.sampler === null
            ? {}
            : {
                sampler: {
                  group: texture.sampler.group,
                  binding: texture.sampler.binding,
                  name: texture.sampler.name,
                },
              }),
        })),
      );
    }

    const vertex = loaded.find((stage) => stage.stage === 'vertex')!;
    expect(vertex.entryPoint).toBe('vs_main');
    expect(vertex.bindings.uniformBlocks).toHaveLength(1);
    expect(vertex.bindings.uniformBlocks[0]).toMatchObject({
      group: 0,
      binding: 0,
      name: 'globals',
    });
    expect(vertex.bindings.uniformBlocks[0]!.glslName.startsWith('Globals_block_')).toBe(true);
    expect(vertex.bindings.textures).toEqual([]);

    const fragment = loaded.find((stage) => stage.stage === 'fragment')!;
    expect(fragment.entryPoint).toBe('fs_main');
    expect(fragment.bindings.textures).toHaveLength(1);
    const texture = fragment.bindings.textures[0]!;
    expect(texture.kind).toBe('sampled-texture');
    expect(texture.texture).toEqual({ group: 0, binding: 1, name: 'albedo' });
    expect(texture.sampler).toEqual({ group: 0, binding: 2, name: 'albedoSampler' });
    expect(fragment.bindings.uniformBlocks[0]!.glslName.endsWith('Fragment')).toBe(true);
  });

  test('loader 输出 + 生成的 GLSL 可通过 NullGraphicsDevice 创建 shader', () => {
    const device = new NullGraphicsDevice({ capabilities: { shaderLanguage: ['glsl-es-300'] } });

    for (const stage of loaded) {
      const code = readFileSync(join(outputDir, stage.file), 'utf8');
      expect(code.trim().length).toBeGreaterThan(0);
      expect(code.startsWith('#version 300 es')).toBe(true);
      expect(() =>
        device.createShader({
          language: 'glsl-es-300',
          stage: stage.stage,
          entryPoint: stage.entryPoint,
          code,
          bindings: stage.bindings,
        }),
      ).not.toThrow();
    }
    expect(device.getStats().resourcesCreated).toBe(loaded.length);
    expect(device.getStats().resourcesCreated).toBe(2);
  });
});

describe('naga meta loader — 归一化', () => {
  test('空 uniformBlocks / textures 合法；溯源字段可省略', () => {
    const loaded = loadNagaShaderMeta(typedMinimalMeta);
    expect(loaded).toHaveLength(1);
    expect(loaded[0]!.stage).toBe('vertex');
    expect(loaded[0]!.bindings).toEqual({ uniformBlocks: [], textures: [] });

    const minimalWithoutProvenance = {
      schemaVersion: 1,
      language: 'glsl-es-300',
      glslVersion: 300,
      stages: [minimalStage()],
    };
    expect(loadNagaShaderMeta(minimalWithoutProvenance)[0]!.bindings).toEqual({
      uniformBlocks: [],
      textures: [],
    });
  });

  test('naga 四种纹理 kind 都被接受并保留原值（loader 不做能力门控）', () => {
    const kinds: readonly ShaderTextureBindingKind[] = [
      'sampled-texture',
      'storage-texture',
      'depth-texture',
      'external-texture',
    ];
    for (const kind of kinds) {
      const loaded = loadNagaShaderMeta(
        metaWithStage({ textures: [minimalTexture({ kind })] }),
      );
      expect(loaded[0]!.bindings.textures[0]!.kind).toBe(kind);
    }
  });

  test('未知纹理 kind 被拒绝（loader 只做格式加载，不按能力拒绝已知 kind）', () => {
    for (const kind of ['texture', 'foo']) {
      const error = expectInvalidMeta(
        metaWithStage({ textures: [minimalTexture({ kind })] }),
      );
      expect(error.message).toContain('NagaShaderMeta.stages[0].textures[0].kind');
      expect(error.hint).toContain('sampled-texture');
    }
  });

  test('sampler:null / 缺失 sampler 被省略；空 name / 缺失 name 被省略', () => {
    const meta = metaWithStage({
      uniformBlocks: [
        { group: 0, binding: 0, name: '', glslName: 'Globals_block_0Vertex' },
        { group: 0, binding: 3, glslName: 'Globals_block_3Vertex' },
      ],
      textures: [
        {
          kind: 'sampled-texture',
          glslName: '_group_0_binding_1_vs',
          texture: { group: 0, binding: 1, name: '' },
          sampler: null,
        },
        {
          kind: 'sampled-texture',
          glslName: '_group_0_binding_2_vs',
          texture: { group: 0, binding: 2 },
          sampler: { group: 0, binding: 4, name: '   ' },
        },
        {
          // 缺失 sampler 字段等价于 sampler: null。
          kind: 'sampled-texture',
          glslName: '_group_0_binding_5_vs',
          texture: { group: 0, binding: 5 },
        },
      ],
    });
    const before = JSON.stringify(meta);
    const loaded = loadNagaShaderMeta(meta);
    expect(JSON.stringify(meta)).toBe(before);

    expect(loaded).toHaveLength(1);
    const bindings = loaded[0]!.bindings;
    expect(bindings).toEqual({
      uniformBlocks: [
        { group: 0, binding: 0, glslName: 'Globals_block_0Vertex' },
        { group: 0, binding: 3, glslName: 'Globals_block_3Vertex' },
      ],
      textures: [
        {
          kind: 'sampled-texture',
          glslName: '_group_0_binding_1_vs',
          texture: { group: 0, binding: 1 },
        },
        {
          kind: 'sampled-texture',
          glslName: '_group_0_binding_2_vs',
          texture: { group: 0, binding: 2 },
          sampler: { group: 0, binding: 4 },
        },
        {
          kind: 'sampled-texture',
          glslName: '_group_0_binding_5_vs',
          texture: { group: 0, binding: 5 },
        },
      ],
    });

    // 归一化结果不能留下空字符串 / null：属性必须真正不存在。
    expect('name' in bindings.uniformBlocks[0]!).toBe(false);
    expect('name' in bindings.uniformBlocks[1]!).toBe(false);
    expect('sampler' in bindings.textures[0]!).toBe(false);
    expect('sampler' in bindings.textures[2]!).toBe(false);
    expect('name' in bindings.textures[0]!.texture).toBe(false);
    expect('name' in bindings.textures[1]!.sampler!).toBe(false);
    // 输出是普通可序列化数据。
    expect(JSON.parse(JSON.stringify(loaded))).toEqual(loaded);
  });

  test('同一 stage 多入口与 compute stage 可加载；查找辅助按 stage+entryPoint 精确选择', () => {
    const vertexA = minimalStage({
      entryPoint: 'vs_a',
      file: 'multi.vertex.vs_a.webgl2.glsl',
      uniformBlocks: [{ group: 0, binding: 0, name: 'globals', glslName: 'Globals_block_0Vertex' }],
    });
    const vertexB = minimalStage({
      entryPoint: 'vs_b',
      file: 'multi.vertex.vs_b.webgl2.glsl',
    });
    const fragment = minimalStage({
      stage: 'fragment',
      entryPoint: 'fs_main',
      file: 'multi.fragment.webgl2.glsl',
      textures: [minimalTexture()],
    });
    const compute = minimalStage({
      stage: 'compute',
      entryPoint: 'cs_main',
      file: 'multi.compute.webgl2.glsl',
    });
    const meta = minimalMeta({ stages: [vertexA, vertexB, fragment, compute] });

    const loaded = loadNagaShaderMeta(meta);
    expect(loaded.map((stage) => `${stage.stage}:${stage.entryPoint}`)).toEqual([
      'vertex:vs_a',
      'vertex:vs_b',
      'fragment:fs_main',
      'compute:cs_main',
    ]);
    expect(loaded[3]!.stage).toBe('compute');

    expect(findNagaShaderStage(meta, 'vertex', 'vs_b')?.file).toBe(
      'multi.vertex.vs_b.webgl2.glsl',
    );
    expect(findNagaShaderStage(meta, 'fragment', 'vs_a')).toBeUndefined();
    expect(shaderBindingMetaFromNaga(meta, 'vertex', 'vs_a')).toEqual({
      uniformBlocks: [
        { group: 0, binding: 0, name: 'globals', glslName: 'Globals_block_0Vertex' },
      ],
      textures: [],
    });
    expect(shaderBindingMetaFromNaga(meta, 'fragment', 'fs_main').textures[0]!.glslName).toBe(
      '_group_0_binding_1_fs',
    );

    const missing = expectEngineError(() => shaderBindingMetaFromNaga(meta, 'fragment', 'nope'));
    expect(missing.message).toContain('fragment');
    expect(missing.message).toContain('nope');
    expect(missing.hint).toContain('fragment:fs_main');
    expect(missing.hint).toContain('compute:cs_main');
  });

  test('共享 sampler 合法：同一 sampler 位置可被多个 texture 引用', () => {
    const meta = metaWithStage({
      textures: [
        {
          kind: 'sampled-texture',
          glslName: 'tex_a',
          texture: { group: 0, binding: 1, name: 'a' },
          sampler: { group: 0, binding: 3, name: 'sharedSampler' },
        },
        {
          kind: 'sampled-texture',
          glslName: 'tex_b',
          texture: { group: 0, binding: 2, name: 'b' },
          sampler: { group: 0, binding: 3, name: 'sharedSampler' },
        },
      ],
    });
    const loaded = loadNagaShaderMeta(meta);
    expect(loaded[0]!.bindings.textures[0]!.sampler).toEqual({
      group: 0,
      binding: 3,
      name: 'sharedSampler',
    });
    expect(loaded[0]!.bindings.textures[1]!.sampler).toEqual({
      group: 0,
      binding: 3,
      name: 'sharedSampler',
    });
  });
});

describe('naga meta loader — 坏数据', () => {
  test('未知字段在校验阶段被拒绝，消息带字段路径', () => {
    const inputs: readonly unknown[] = [
      minimalMeta({ unknownField: 1 }),
      metaWithStage({ unknownField: 1 }),
      metaWithStage({
        uniformBlocks: [{ group: 0, binding: 0, name: 'globals', glslName: 'G', extra: 1 }],
      }),
      metaWithStage({ textures: [{ ...minimalTexture(), extra: 1 }] }),
      metaWithStage({
        textures: [{ ...minimalTexture(), texture: { group: 0, binding: 1, extra: 1 } }],
      }),
      metaWithStage({
        textures: [{ ...minimalTexture(), sampler: { group: 0, binding: 2, extra: 1 } }],
      }),
    ];
    const expectedPaths = [
      'NagaShaderMeta.unknownField',
      'NagaShaderMeta.stages[0].unknownField',
      'NagaShaderMeta.stages[0].uniformBlocks[0].extra',
      'NagaShaderMeta.stages[0].textures[0].extra',
      'NagaShaderMeta.stages[0].textures[0].texture.extra',
      'NagaShaderMeta.stages[0].textures[0].sampler.extra',
    ];
    inputs.forEach((input, index) => {
      const error = expectInvalidMeta(input);
      expect(error.message).toContain(expectedPaths[index]!);
      expect(error.message).toContain('未知字段');
    });
  });

  test('顶层与 stage 的结构、类型、枚举值校验', () => {
    const invalidCases: readonly { readonly input: unknown; readonly path: string }[] = [
      { input: null, path: 'NagaShaderMeta' },
      { input: [], path: 'NagaShaderMeta' },
      { input: '{"schemaVersion":1}', path: 'NagaShaderMeta' },
      { input: minimalMeta({ schemaVersion: 2 }), path: 'NagaShaderMeta.schemaVersion' },
      { input: minimalMeta({ schemaVersion: '1' }), path: 'NagaShaderMeta.schemaVersion' },
      { input: minimalMeta({ language: 'wgsl' }), path: 'NagaShaderMeta.language' },
      { input: minimalMeta({ glslVersion: 310 }), path: 'NagaShaderMeta.glslVersion' },
      { input: withoutField(minimalMeta(), 'language'), path: 'NagaShaderMeta.language' },
      { input: withoutField(minimalMeta(), 'glslVersion'), path: 'NagaShaderMeta.glslVersion' },
      { input: withoutField(minimalMeta(), 'schemaVersion'), path: 'NagaShaderMeta.schemaVersion' },
      { input: withoutField(minimalMeta(), 'stages'), path: 'NagaShaderMeta.stages' },
      { input: minimalMeta({ stages: 'not-an-array' }), path: 'NagaShaderMeta.stages' },
      { input: minimalMeta({ stages: [] }), path: 'NagaShaderMeta.stages' },
      { input: minimalMeta({ nagaVersion: 31 }), path: 'NagaShaderMeta.nagaVersion' },
      { input: minimalMeta({ source: '' }), path: 'NagaShaderMeta.source' },
      { input: minimalMeta({ generator: false }), path: 'NagaShaderMeta.generator' },
      { input: minimalMeta({ stages: [null] }), path: 'NagaShaderMeta.stages[0]' },
      { input: metaWithStage({ stage: 'geometry' }), path: 'NagaShaderMeta.stages[0].stage' },
      { input: metaWithStage({ stage: 1 }), path: 'NagaShaderMeta.stages[0].stage' },
      {
        input: metaWithStageObject(withoutField(minimalStage(), 'stage')),
        path: 'NagaShaderMeta.stages[0].stage',
      },
      {
        input: metaWithStageObject(withoutField(minimalStage(), 'entryPoint')),
        path: 'NagaShaderMeta.stages[0].entryPoint',
      },
      {
        input: metaWithStageObject(withoutField(minimalStage(), 'file')),
        path: 'NagaShaderMeta.stages[0].file',
      },
      { input: metaWithStage({ entryPoint: '' }), path: 'NagaShaderMeta.stages[0].entryPoint' },
      { input: metaWithStage({ entryPoint: '   ' }), path: 'NagaShaderMeta.stages[0].entryPoint' },
      { input: metaWithStage({ file: '' }), path: 'NagaShaderMeta.stages[0].file' },
      {
        input: metaWithStageObject(withoutField(minimalStage(), 'uniformBlocks')),
        path: 'NagaShaderMeta.stages[0].uniformBlocks',
      },
      {
        input: metaWithStage({ uniformBlocks: 'not-an-array' }),
        path: 'NagaShaderMeta.stages[0].uniformBlocks',
      },
      {
        input: metaWithStageObject(withoutField(minimalStage(), 'textures')),
        path: 'NagaShaderMeta.stages[0].textures',
      },
      {
        input: metaWithStage({ textures: null }),
        path: 'NagaShaderMeta.stages[0].textures',
      },
    ];
    for (const testCase of invalidCases) {
      const error = expectInvalidMeta(testCase.input);
      expect(error.message).toContain(testCase.path);
    }
  });

  test('uniformBlocks / textures 条目的类型与取值校验', () => {
    const invalidCases: readonly { readonly input: unknown; readonly path: string }[] = [
      {
        input: metaWithStage({ uniformBlocks: [null] }),
        path: 'NagaShaderMeta.stages[0].uniformBlocks[0]',
      },
      {
        input: metaWithStage({
          uniformBlocks: [{ group: 0, binding: 0, name: 'globals', glslName: 'G', extra: 1 }],
        }),
        path: 'NagaShaderMeta.stages[0].uniformBlocks[0].extra',
      },
      {
        input: metaWithStage({ uniformBlocks: [{ group: -1, binding: 0, glslName: 'G' }] }),
        path: 'NagaShaderMeta.stages[0].uniformBlocks[0].group',
      },
      {
        input: metaWithStage({ uniformBlocks: [{ group: 0, binding: -1, glslName: 'G' }] }),
        path: 'NagaShaderMeta.stages[0].uniformBlocks[0].binding',
      },
      {
        input: metaWithStage({ uniformBlocks: [{ group: 0, binding: 1.5, glslName: 'G' }] }),
        path: 'NagaShaderMeta.stages[0].uniformBlocks[0].binding',
      },
      {
        input: metaWithStage({ uniformBlocks: [{ group: '0', binding: 0, glslName: 'G' }] }),
        path: 'NagaShaderMeta.stages[0].uniformBlocks[0].group',
      },
      {
        input: metaWithStage({ uniformBlocks: [{ group: 0, binding: 0 }] }),
        path: 'NagaShaderMeta.stages[0].uniformBlocks[0].glslName',
      },
      {
        input: metaWithStage({ uniformBlocks: [{ group: 0, binding: 0, glslName: '' }] }),
        path: 'NagaShaderMeta.stages[0].uniformBlocks[0].glslName',
      },
      {
        input: metaWithStage({
          uniformBlocks: [{ group: 0, binding: 0, name: 7, glslName: 'G' }],
        }),
        path: 'NagaShaderMeta.stages[0].uniformBlocks[0].name',
      },
      {
        input: metaWithStage({ uniformBlocks: [{ group: 0, binding: 0, name: null, glslName: 'G' }] }),
        path: 'NagaShaderMeta.stages[0].uniformBlocks[0].name',
      },
      {
        input: metaWithStage({ textures: [null] }),
        path: 'NagaShaderMeta.stages[0].textures[0]',
      },
      {
        input: metaWithStage({ textures: [minimalTexture({ kind: 'texture' })] }),
        path: 'NagaShaderMeta.stages[0].textures[0].kind',
      },
      {
        input: metaWithStage({ textures: [minimalTexture({ kind: 'foo' })] }),
        path: 'NagaShaderMeta.stages[0].textures[0].kind',
      },
      {
        input: metaWithStage({ textures: [minimalTexture({ kind: 1 })] }),
        path: 'NagaShaderMeta.stages[0].textures[0].kind',
      },
      {
        input: metaWithStage({ textures: [withoutField(minimalTexture(), 'kind')] }),
        path: 'NagaShaderMeta.stages[0].textures[0].kind',
      },
      {
        input: metaWithStage({ textures: [withoutField(minimalTexture(), 'glslName')] }),
        path: 'NagaShaderMeta.stages[0].textures[0].glslName',
      },
      {
        input: metaWithStage({ textures: [minimalTexture({ glslName: '' })] }),
        path: 'NagaShaderMeta.stages[0].textures[0].glslName',
      },
      {
        input: metaWithStage({ textures: [withoutField(minimalTexture(), 'texture')] }),
        path: 'NagaShaderMeta.stages[0].textures[0].texture',
      },
      {
        input: metaWithStage({ textures: [minimalTexture({ texture: null })] }),
        path: 'NagaShaderMeta.stages[0].textures[0].texture',
      },
      {
        input: metaWithStage({
          textures: [
            minimalTexture({
              texture: { group: -1, binding: 1, name: 'albedo' },
            }),
          ],
        }),
        path: 'NagaShaderMeta.stages[0].textures[0].texture.group',
      },
      {
        input: metaWithStage({
          textures: [
            minimalTexture({
              texture: { group: 0, binding: 1.5, name: 'albedo' },
            }),
          ],
        }),
        path: 'NagaShaderMeta.stages[0].textures[0].texture.binding',
      },
      {
        input: metaWithStage({
          textures: [
            minimalTexture({
              texture: { group: 0, binding: 1, name: 3 },
            }),
          ],
        }),
        path: 'NagaShaderMeta.stages[0].textures[0].texture.name',
      },
      {
        input: metaWithStage({ textures: [minimalTexture({ sampler: 'not-a-location' })] }),
        path: 'NagaShaderMeta.stages[0].textures[0].sampler',
      },
      {
        input: metaWithStage({
          textures: [minimalTexture({ sampler: { group: 0, binding: -1 } })],
        }),
        path: 'NagaShaderMeta.stages[0].textures[0].sampler.binding',
      },
    ];
    for (const testCase of invalidCases) {
      const error = expectInvalidMeta(testCase.input);
      expect(error.message).toContain(testCase.path);
    }
  });

  test('重复绑定位置 / 重复 glslName / 跨类别位置冲突被拒绝', () => {
    const duplicateUniform = metaWithStage({
      uniformBlocks: [
        { group: 0, binding: 0, name: 'a', glslName: 'BlockA' },
        { group: 0, binding: 0, name: 'b', glslName: 'BlockB' },
      ],
    });
    let error = expectInvalidMeta(duplicateUniform);
    expect(error.message).toContain('NagaShaderMeta.stages[0].uniformBlocks[1]');
    expect(error.message).toContain('重复');

    const duplicateUniformGlslName = metaWithStage({
      uniformBlocks: [
        { group: 0, binding: 0, name: 'a', glslName: 'Same' },
        { group: 0, binding: 1, name: 'b', glslName: 'Same' },
      ],
    });
    error = expectInvalidMeta(duplicateUniformGlslName);
    expect(error.message).toContain('NagaShaderMeta.stages[0].uniformBlocks[1].glslName');
    expect(error.message).toContain('重复');

    const duplicateTextureLocation = metaWithStage({
      textures: [
        {
          kind: 'sampled-texture',
          glslName: 'tex_a',
          texture: { group: 0, binding: 1, name: 'a' },
          sampler: null,
        },
        {
          kind: 'sampled-texture',
          glslName: 'tex_b',
          texture: { group: 0, binding: 1, name: 'b' },
          sampler: null,
        },
      ],
    });
    error = expectInvalidMeta(duplicateTextureLocation);
    expect(error.message).toContain('NagaShaderMeta.stages[0].textures[1].texture');
    expect(error.message).toContain('重复');

    const duplicateTextureGlslName = metaWithStage({
      textures: [
        {
          kind: 'sampled-texture',
          glslName: 'same',
          texture: { group: 0, binding: 1 },
          sampler: null,
        },
        {
          kind: 'sampled-texture',
          glslName: 'same',
          texture: { group: 0, binding: 2 },
          sampler: null,
        },
      ],
    });
    error = expectInvalidMeta(duplicateTextureGlslName);
    expect(error.message).toContain('NagaShaderMeta.stages[0].textures[1].glslName');
    expect(error.message).toContain('重复');

    const duplicateAcrossCategories = metaWithStage({
      uniformBlocks: [{ group: 0, binding: 0, glslName: 'G' }],
      textures: [
        {
          kind: 'sampled-texture',
          glslName: 'G',
          texture: { group: 0, binding: 1 },
          sampler: null,
        },
      ],
    });
    error = expectInvalidMeta(duplicateAcrossCategories);
    expect(error.message).toContain('NagaShaderMeta.stages[0].textures[0].glslName');
    expect(error.message).toContain('重复');

    const locationConflict = metaWithStage({
      uniformBlocks: [{ group: 0, binding: 0, glslName: 'G' }],
      textures: [
        {
          kind: 'sampled-texture',
          glslName: 't',
          texture: { group: 0, binding: 0 },
          sampler: null,
        },
      ],
    });
    error = expectInvalidMeta(locationConflict);
    expect(error.message).toContain('NagaShaderMeta.stages[0].textures[0].texture');
    expect(error.message).toContain('重复');

    const samplerConflict = metaWithStage({
      uniformBlocks: [{ group: 0, binding: 0, glslName: 'G' }],
      textures: [
        {
          kind: 'sampled-texture',
          glslName: 't',
          texture: { group: 0, binding: 1 },
          sampler: { group: 0, binding: 0 },
        },
      ],
    });
    error = expectInvalidMeta(samplerConflict);
    expect(error.message).toContain('NagaShaderMeta.stages[0].textures[0].sampler');
    expect(error.message).toContain('重复');
  });

  test('重复 stage+entryPoint、跨 stage 重复 entryPoint、重复 file 被拒绝', () => {
    const duplicateStageEntryPoint = minimalMeta({
      stages: [
        minimalStage({ file: 'one.vertex.webgl2.glsl' }),
        minimalStage({ file: 'two.vertex.webgl2.glsl' }),
      ],
    });
    let error = expectInvalidMeta(duplicateStageEntryPoint);
    expect(error.message).toContain('stage+entryPoint');
    expect(error.message).toContain('NagaShaderMeta.stages[1]');

    const duplicateEntryPointAcrossStages = minimalMeta({
      stages: [
        minimalStage({ file: 'one.vertex.webgl2.glsl' }),
        minimalStage({
          stage: 'fragment',
          entryPoint: 'vs_main',
          file: 'one.fragment.webgl2.glsl',
        }),
      ],
    });
    error = expectInvalidMeta(duplicateEntryPointAcrossStages);
    expect(error.message).toContain('NagaShaderMeta.stages[1].entryPoint');
    expect(error.message).toContain('重复');

    const duplicateFile = minimalMeta({
      stages: [
        minimalStage({ entryPoint: 'vs_a', file: 'same.webgl2.glsl' }),
        minimalStage({ entryPoint: 'vs_b', file: 'same.webgl2.glsl' }),
      ],
    });
    error = expectInvalidMeta(duplicateFile);
    expect(error.message).toContain('NagaShaderMeta.stages[1].file');
    expect(error.message).toContain('重复');
  });

  test('查找不到 stage 时抛 INVALID_ARGUMENT，hint 列出可用条目', () => {
    const meta = minimalMeta();
    const error = expectEngineError(() => shaderBindingMetaFromNaga(meta, 'fragment', 'fs_main'));
    expect(error.code).toBe('INVALID_ARGUMENT');
    expect(error.message).toContain('NagaShaderMeta.stages');
    expect(error.hint).toContain('vertex:vs_main');
    expect(findNagaShaderStage(meta, 'fragment', 'fs_main')).toBeUndefined();
  });
});
