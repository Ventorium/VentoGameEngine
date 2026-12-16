/**
 * 环境渲染着色器资产契约 + 构建期 naga 31.0.1 真实编译 + 着色器 helper 测试。
 *
 * 覆盖：
 * - `assets/shaders/environment-sky.wgsl` / `environment-weather.wgsl` 存在、仅 WGSL 源、
 *   通过共享 WGSL linter、含精确 `EnvironmentUniforms` struct / group0 binding0 / 入口点，
 *   不含手写 GLSL token；
 * - WGSL struct 字段顺序与 `@ventogame/environment` 的 96 字节 std140 / uniform 布局一致；
 * - `buildShaders(...)` 在临时目录经 naga 31.0.1 真实生成 GLSL ES 3.00 + meta（不写 dist），
 *   meta 记录 1 vertex + 1 fragment、fragment uniform block group0 binding0 name `environment`，
 *   生成 GLSL 含 `layout(std140)`、struct 字段顺序与关键计算；
 * - `environmentShaderFromGenerated` / `environmentShaderFromWgsl` 正例与错误矩阵
 *   （`INVALID_ARGUMENT` + hint，不读文件系统、不嵌入 / 转译 WGSL）。
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import { EngineError } from '../packages/core/src/index';
import {
  ENVIRONMENT_UNIFORM_BYTES,
  ENVIRONMENT_UNIFORM_LAYOUT,
  type EnvironmentUniforms,
} from '../packages/environment/src/index';
import {
  environmentShaderFromGenerated,
  environmentShaderFromWgsl,
  type EnvironmentShader,
} from '../packages/environment-renderer/src/index';
import {
  loadNagaShaderMeta,
  type ShaderBindingMeta,
} from '../packages/graphics/src/index';
import { buildShaders, REPO_ROOT } from '../tools/build-shaders';
import { lintWgsl } from '../tools/shaders/lint-wgsl';

const SHADER_DIR = join(REPO_ROOT, 'assets', 'shaders');
const SKY_PATH = join(SHADER_DIR, 'environment-sky.wgsl');
const WEATHER_PATH = join(SHADER_DIR, 'environment-weather.wgsl');
const SKY_SOURCE = readFileSync(SKY_PATH, 'utf8');
const WEATHER_SOURCE = readFileSync(WEATHER_PATH, 'utf8');

const FORBIDDEN_GLSL_TOKENS: readonly { readonly label: string; readonly pattern: RegExp }[] = [
  { label: '#version', pattern: /#version\b/ },
  { label: 'layout(...)', pattern: /\blayout\s*\(/ },
  { label: 'gl_Position', pattern: /\bgl_Position\b/ },
  { label: 'precision highp/mediump/lowp', pattern: /\bprecision\s+(?:highp|mediump|lowp)\b/ },
  { label: 'uniform sampler2D', pattern: /\buniform\s+(?:highp\s+)?sampler2D\b/ },
  { label: 'GLSL void main()', pattern: /\bvoid\s+main\s*\(\s*\)/ },
];

const EXPECTED_FIELDS: readonly { readonly name: string; readonly type: string }[] = [
  { name: 'sunDirection', type: 'vec3<f32>' },
  { name: 'sunColor', type: 'vec4<f32>' },
  { name: 'ambientColor', type: 'vec4<f32>' },
  { name: 'fogColor', type: 'vec4<f32>' },
  { name: 'fogDensity', type: 'f32' },
  { name: 'timeOfDay', type: 'f32' },
  { name: 'wetness', type: 'f32' },
  { name: 'snowAmount', type: 'f32' },
  { name: 'wind', type: 'vec4<f32>' },
];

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

function expectNoGlslTokens(text: string, label: string): void {
  for (const token of FORBIDDEN_GLSL_TOKENS) {
    expect({ label, token: token.label, matched: token.pattern.test(text) }).toEqual({
      label,
      token: token.label,
      matched: false,
    });
  }
}

interface ParsedUniformField {
  readonly name: string;
  readonly type: string;
  readonly offsetBytes: number;
  readonly components: number;
}

function parseUniformStruct(source: string): {
  readonly fields: readonly ParsedUniformField[];
  readonly totalBytes: number;
} {
  const match = /struct\s+EnvironmentUniforms\s*\{([\s\S]*?)\}\s*;/.exec(source);
  expect(match).not.toBeNull();
  const rawFields = match![1]!
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  const fields: ParsedUniformField[] = [];
  let offset = 0;
  for (const raw of rawFields) {
    const parsed = /^([A-Za-z_]\w*)\s*:\s*(vec[234]<f32>|f32)$/.exec(raw);
    expect(parsed).not.toBeNull();
    const name = parsed![1]!;
    const type = parsed![2]!;
    const size = type === 'f32' ? 4 : type === 'vec3<f32>' ? 12 : 16;
    const align = type === 'f32' ? 4 : 16;
    offset = Math.ceil(offset / align) * align;
    fields.push({ name, type, offsetBytes: offset, components: size / 4 });
    offset += size;
  }
  const totalBytes = Math.ceil(offset / 16) * 16;
  return { fields, totalBytes };
}

function parseGlslStructFieldNames(glsl: string): string[] {
  const match = /struct\s+EnvironmentUniforms\s*\{([\s\S]*?)\}\s*;/.exec(glsl);
  expect(match).not.toBeNull();
  return match![1]!
    .split(';')
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
    .map((item) => {
      const parts = item.split(/\s+/);
      return parts[parts.length - 1]!;
    });
}

/** 从 naga meta 的 stage 形状构造可被 loadNagaShaderMeta 接受的原始对象。 */
function rawMetaStagesFromBindings(
  loaded: ReturnType<typeof loadNagaShaderMeta>,
): {
  readonly stage: string;
  readonly entryPoint: string;
  readonly file: string;
  readonly uniformBlocks: ShaderBindingMeta['uniformBlocks'];
  readonly textures: ShaderBindingMeta['textures'];
}[] {
  return loaded.map((stage) => ({
    stage: stage.stage,
    entryPoint: stage.entryPoint,
    file: stage.file,
    uniformBlocks: stage.bindings.uniformBlocks,
    textures: stage.bindings.textures,
  }));
}

describe('assets/shaders/environment-*.wgsl 资产契约', () => {
  test('两个 WGSL 存在、非空、通过共享 WGSL linter；assets/shaders 只有 .wgsl', () => {
    for (const file of [SKY_PATH, WEATHER_PATH]) {
      expect(existsSync(file)).toBe(true);
      expect(statSync(file).isFile()).toBe(true);
    }
    expect(SKY_SOURCE.trim().length).toBeGreaterThan(0);
    expect(WEATHER_SOURCE.trim().length).toBeGreaterThan(0);
    expect(lintWgsl(SKY_SOURCE)).toEqual([]);
    expect(lintWgsl(WEATHER_SOURCE)).toEqual([]);

    const files = readdirSync(SHADER_DIR).sort();
    expect(files.every((name) => name.endsWith('.wgsl'))).toBe(true);
    for (const name of [
      'environment-sky.wgsl',
      'environment-weather.wgsl',
      'sprite-batch.wgsl',
      'mipmap-blit.wgsl',
    ]) {
      expect(files).toContain(name);
    }
  });

  test('精确 EnvironmentUniforms struct 字段顺序 / 类型、group0 binding0、入口点与全屏三角形', () => {
    for (const [label, source] of [
      ['sky', SKY_SOURCE],
      ['weather', WEATHER_SOURCE],
    ] as const) {
      expect(source).toContain('@group(0) @binding(0) var<uniform> environment: EnvironmentUniforms;');
      expect(source).not.toMatch(/@group\(0\)\s*@binding\([1-9]\d*\)/);
      expect(source).not.toMatch(/@group\([1-9]\d*\)/);
      expect(source).toMatch(/@vertex\s+fn\s+vs_main\s*\(/);
      expect(source).toMatch(/@fragment\s+fn\s+fs_main\s*\(/);
      expect(source).toContain('@builtin(vertex_index)');
      expect(source).toContain('select(-1.0, 3.0, vertex_index == 1u)');
      expect(source).toContain('select(-1.0, 3.0, vertex_index == 2u)');
      // 顶点不声明 @location 输入（无顶点缓冲）。
      expect(source).not.toMatch(/fn\s+vs_main\s*\([^)]*@location\s*\(/);
      // fragment 消费 environment（每个 pass 至少引用多个字段）。
      expect(source).toContain('environment.fogColor');
      expect(source).toContain('environment.fogDensity');
      expect(source).toContain('environment.wind');
      expectNoGlslTokens(source, label);

      const parsed = parseUniformStruct(source);
      expect(parsed.fields.map((field) => ({ name: field.name, type: field.type }))).toEqual(
        EXPECTED_FIELDS.map((field) => ({ name: field.name, type: field.type })),
      );
      expect(parsed.totalBytes).toBe(ENVIRONMENT_UNIFORM_BYTES);
      for (const field of parsed.fields) {
        const layout = ENVIRONMENT_UNIFORM_LAYOUT[field.name as keyof typeof ENVIRONMENT_UNIFORM_LAYOUT];
        expect(layout.offsetFloats * 4).toBe(field.offsetBytes);
        expect(field.components).toBe(layout.components as number);
      }
      // 字段顺序与 ENVIRONMENT_UNIFORM_LAYOUT 键顺序一致。
      expect(parsed.fields.map((field) => field.name)).toEqual(Object.keys(ENVIRONMENT_UNIFORM_LAYOUT));
    }

    // 天气覆盖层消费雨 / 雪 / 雾驱动字段与风。
    expect(WEATHER_SOURCE).toContain('environment.wetness');
    expect(WEATHER_SOURCE).toContain('environment.snowAmount');
    expect(WEATHER_SOURCE).toContain('environment.fogDensity');
    expect(WEATHER_SOURCE).toContain('environment.wind');
    expect(WEATHER_SOURCE).toContain('environment.ambientColor');
    // 无雨雪雾时返回 alpha=0。
    expect(WEATHER_SOURCE).toContain('return vec4<f32>(0.0, 0.0, 0.0, 0.0);');
    // 天空消费太阳 / 昼夜 / 天气字段。
    expect(SKY_SOURCE).toContain('environment.sunDirection');
    expect(SKY_SOURCE).toContain('environment.sunColor');
    expect(SKY_SOURCE).toContain('environment.ambientColor');
    expect(SKY_SOURCE).toContain('environment.timeOfDay');
    expect(SKY_SOURCE).toContain('environment.wetness');
    expect(SKY_SOURCE).toContain('environment.snowAmount');
    expect(SKY_SOURCE).toContain('environment.wind');
  });

  test('WGSL 无手写 GLSL 关键字与运行时 / 非确定性依赖', () => {
    for (const source of [SKY_SOURCE, WEATHER_SOURCE]) {
      expectNoGlslTokens(source, 'wgsl');
      expect(source).not.toContain('textureSample');
      expect(source).not.toMatch(/\btexture_2d\b/);
      expect(source).not.toMatch(/\b@group\(0\)\s*@binding\(1\)/);
    }
  });
});

describe('buildShaders 真实 naga 31.0.1 编译（临时目录，不写 dist）', () => {
  let tempDir = '';
  let skyMeta: unknown;
  let weatherMeta: unknown;
  let skyFiles: Record<string, string>;
  let weatherFiles: Record<string, string>;

  beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'vento-env-renderer-shaders-'));
    const result = await buildShaders({
      inputDir: SHADER_DIR,
      outputDir: tempDir,
      files: [SKY_PATH, WEATHER_PATH],
      verbose: false,
    });
    expect(result.inputs.length).toBe(2);

    const readShaderArtifacts = (name: string) => {
      const metaPath = join(tempDir, `${name}.webgl2.meta.json`);
      const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as unknown;
      const loaded = loadNagaShaderMeta(meta);
      const files: Record<string, string> = {};
      for (const stage of loaded) {
        files[stage.file] = readFileSync(join(tempDir, stage.file), 'utf8');
      }
      return { meta, files, loaded };
    };
    const sky = readShaderArtifacts('environment-sky');
    const weather = readShaderArtifacts('environment-weather');
    skyMeta = sky.meta;
    weatherMeta = weather.meta;
    skyFiles = sky.files;
    weatherFiles = weather.files;
  });

  afterAll(() => {
    if (tempDir.length > 0) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test('生成 vertex/fragment GLSL + meta，meta 记录 group0 binding0 uniform block 并匹配布局', () => {
    expect(tempDir.startsWith(REPO_ROOT)).toBe(false);
    const names = readdirSync(tempDir).sort();
    expect(names).toEqual(
      [
        'environment-sky.fragment.webgl2.glsl',
        'environment-sky.vertex.webgl2.glsl',
        'environment-sky.webgl2.meta.json',
        'environment-weather.fragment.webgl2.glsl',
        'environment-weather.vertex.webgl2.glsl',
        'environment-weather.webgl2.meta.json',
      ].sort(),
    );

    for (const [name, meta, files] of [
      ['environment-sky', skyMeta, skyFiles],
      ['environment-weather', weatherMeta, weatherFiles],
    ] as const) {
      const parsed = meta as {
        schemaVersion: number;
        nagaVersion: string;
        source: string;
        language: string;
        glslVersion: number;
        stages: {
          stage: string;
          entryPoint: string;
          file: string;
          uniformBlocks: { group: number; binding: number; name?: string; glslName: string }[];
          textures: unknown[];
        }[];
      };
      expect(parsed.schemaVersion).toBe(1);
      expect(parsed.nagaVersion).toBe('31.0.1');
      expect(parsed.source).toBe(`assets/shaders/${name}.wgsl`);
      expect(parsed.language).toBe('glsl-es-300');
      expect(parsed.glslVersion).toBe(300);
      expect(parsed.stages.map((stage) => [stage.stage, stage.entryPoint])).toEqual([
        ['vertex', 'vs_main'],
        ['fragment', 'fs_main'],
      ]);

      const vertex = parsed.stages[0]!;
      const fragment = parsed.stages[1]!;
      expect(vertex.uniformBlocks).toEqual([]);
      expect(vertex.textures).toEqual([]);
      expect(fragment.textures).toEqual([]);
      expect(fragment.uniformBlocks).toHaveLength(1);
      expect(fragment.uniformBlocks[0]).toMatchObject({
        group: 0,
        binding: 0,
        name: 'environment',
      });
      expect(fragment.uniformBlocks[0]!.glslName.length).toBeGreaterThan(0);

      const vertexGlsl = files[vertex.file]!;
      const fragmentGlsl = files[fragment.file]!;
      expect(basename(vertex.file)).toBe(`${name}.vertex.webgl2.glsl`);
      expect(basename(fragment.file)).toBe(`${name}.fragment.webgl2.glsl`);
      expect(vertexGlsl).toContain('#version 300 es');
      expect(fragmentGlsl).toContain('#version 300 es');
      expect(vertexGlsl).toContain('gl_VertexID');
      expect(vertexGlsl).toContain('gl_Position.yz = vec2(-gl_Position.y');
      expect(vertexGlsl).not.toContain('layout(std140) uniform');
      expect(vertexGlsl).not.toContain('_group_0_binding_0');
      expect(fragmentGlsl).toContain('layout(std140) uniform EnvironmentUniforms_block_0Fragment');
      expect(fragmentGlsl).toContain('vec3 sunDirection;');
      expect(fragmentGlsl).toContain('vec4 sunColor;');
      expect(fragmentGlsl).toContain('vec4 ambientColor;');
      expect(fragmentGlsl).toContain('vec4 fogColor;');
      expect(fragmentGlsl).toContain('float fogDensity;');
      expect(fragmentGlsl).toContain('float timeOfDay;');
      expect(fragmentGlsl).toContain('float wetness;');
      expect(fragmentGlsl).toContain('float snowAmount;');
      expect(fragmentGlsl).toContain('vec4 wind;');
      expect(parseGlslStructFieldNames(fragmentGlsl)).toEqual(
        EXPECTED_FIELDS.map((field) => field.name),
      );
    }

    const skyFragment = skyFiles['environment-sky.fragment.webgl2.glsl']!;
    expect(skyFragment).toContain('smoothstep');
    expect(skyFragment).toContain('sunColor');
    expect(skyFragment).toContain('fogDensity');
    const weatherFragment = weatherFiles['environment-weather.fragment.webgl2.glsl']!;
    expect(weatherFragment).toContain('hash21_');
    expect(weatherFragment).toContain('wetness');
    expect(weatherFragment).toContain('snowAmount');
    expect(weatherFragment).toContain('fogDensity');
  });

  test('environmentShaderFromGenerated：真实 meta + files 构造 GLSL shader 描述', () => {
    for (const [meta, files, name] of [
      [skyMeta, skyFiles, 'environment-sky'],
      [weatherMeta, weatherFiles, 'environment-weather'],
    ] as const) {
      const shader = environmentShaderFromGenerated(meta, files);
      expect(shader.language).toBe('glsl-es-300');
      expect(shader.vertexCode).toBe(files[`${name}.vertex.webgl2.glsl`]!);
      expect(shader.fragmentCode).toBe(files[`${name}.fragment.webgl2.glsl`]!);
      expect(shader.vertexEntryPoint).toBe('vs_main');
      expect(shader.fragmentEntryPoint).toBe('fs_main');
      const loaded = loadNagaShaderMeta(meta);
      const vertexStage = loaded.find((stage) => stage.stage === 'vertex')!;
      const fragmentStage = loaded.find((stage) => stage.stage === 'fragment')!;
      expect(shader.vertexBindings).toEqual(vertexStage.bindings);
      expect(shader.fragmentBindings).toEqual(fragmentStage.bindings);
      expect(shader.fragmentBindings?.uniformBlocks).toHaveLength(1);
      expect(shader.fragmentBindings?.uniformBlocks[0]).toMatchObject({
        group: 0,
        binding: 0,
        name: 'environment',
      });
    }
  });

  test('environmentShaderFromGenerated 错误矩阵：缺文件 / 空代码 / 非法 meta / 阶段数错误 → INVALID_ARGUMENT + hint', () => {
    const loaded = loadNagaShaderMeta(skyMeta);
    const vertexFile = loaded.find((stage) => stage.stage === 'vertex')!.file;
    const fragmentFile = loaded.find((stage) => stage.stage === 'fragment')!.file;

    const missingFragmentError = expectEngineError(
      () => environmentShaderFromGenerated(skyMeta, { [vertexFile]: skyFiles[vertexFile]! }),
      'INVALID_ARGUMENT',
    );
    expect(missingFragmentError.message).toContain(fragmentFile);

    const missingVertexError = expectEngineError(
      () => environmentShaderFromGenerated(skyMeta, { [fragmentFile]: skyFiles[fragmentFile]! }),
      'INVALID_ARGUMENT',
    );
    expect(missingVertexError.message).toContain(vertexFile);

    const emptyFragment = { ...skyFiles, [fragmentFile]: '   ' };
    expectEngineError(() => environmentShaderFromGenerated(skyMeta, emptyFragment), 'INVALID_ARGUMENT');
    const emptyVertex = { ...skyFiles, [vertexFile]: '' };
    expectEngineError(() => environmentShaderFromGenerated(skyMeta, emptyVertex), 'INVALID_ARGUMENT');

    expectEngineError(
      () => environmentShaderFromGenerated(skyMeta, null as unknown as Record<string, string>),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => environmentShaderFromGenerated(skyMeta, [] as unknown as Record<string, string>),
      'INVALID_ARGUMENT',
    );
    expectEngineError(() => environmentShaderFromGenerated(null, skyFiles), 'INVALID_ARGUMENT');
    expectEngineError(() => environmentShaderFromGenerated({}, skyFiles), 'INVALID_ARGUMENT');
    expectEngineError(
      () => environmentShaderFromGenerated({ ...(skyMeta as object), schemaVersion: 2 }, skyFiles),
      'INVALID_ARGUMENT',
    );

    const rawMeta = skyMeta as Record<string, unknown>;
    const stages = rawMetaStagesFromBindings(loaded);
    expectEngineError(
      () =>
        environmentShaderFromGenerated(
          { ...rawMeta, stages: stages.filter((stage) => stage.stage !== 'fragment') },
          skyFiles,
        ),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        environmentShaderFromGenerated(
          { ...rawMeta, stages: stages.filter((stage) => stage.stage !== 'vertex') },
          skyFiles,
        ),
      'INVALID_ARGUMENT',
    );
    // 两个 vertex 阶段但缺 fragment：entryPoint / file 唯一，loadNagaShaderMeta 接受，helper 拒绝。
    const vertexStage = stages.find((stage) => stage.stage === 'vertex')!;
    expectEngineError(
      () =>
        environmentShaderFromGenerated(
          {
            ...rawMeta,
            stages: [
              vertexStage,
              { ...vertexStage, entryPoint: 'vs_alt', file: 'environment-sky.vertex.alt.glsl' },
            ],
          },
          skyFiles,
        ),
      'INVALID_ARGUMENT',
    );
  });

  test('environmentShaderFromGenerated 纯辅助：内存中的合成 meta + 文件即可工作（不读文件系统）', () => {
    const syntheticMeta = {
      schemaVersion: 1,
      language: 'glsl-es-300',
      glslVersion: 300,
      stages: [
        {
          stage: 'vertex',
          entryPoint: 'vs_main',
          file: 'syn.vertex.glsl',
          uniformBlocks: [],
          textures: [],
        },
        {
          stage: 'fragment',
          entryPoint: 'fs_main',
          file: 'syn.fragment.glsl',
          uniformBlocks: [
            {
              group: 0,
              binding: 0,
              name: 'environment',
              glslName: 'EnvironmentUniforms_block_0Fragment',
            },
          ],
          textures: [],
        },
      ],
    };
    const shader = environmentShaderFromGenerated(syntheticMeta, {
      'syn.vertex.glsl': 'VERTEX_STUB',
      'syn.fragment.glsl': 'FRAGMENT_STUB',
    });
    expect(shader.language).toBe('glsl-es-300');
    expect(shader.vertexCode).toBe('VERTEX_STUB');
    expect(shader.fragmentCode).toBe('FRAGMENT_STUB');
    expect(shader.vertexBindings).toEqual({ uniformBlocks: [], textures: [] });
    expect(shader.fragmentBindings?.uniformBlocks[0]).toMatchObject({
      group: 0,
      binding: 0,
      name: 'environment',
    });
  });
});

describe('environmentShaderFromWgsl', () => {
  test('返回 language wgsl、vertex/fragment 共用传入 WGSL 源、默认入口点、不嵌入/转译', () => {
    const shader: EnvironmentShader = environmentShaderFromWgsl(SKY_SOURCE);
    expect(shader.language).toBe('wgsl');
    expect(shader.vertexCode).toBe(SKY_SOURCE);
    expect(shader.fragmentCode).toBe(SKY_SOURCE);
    expect(shader.vertexEntryPoint).toBe('vs_main');
    expect(shader.fragmentEntryPoint).toBe('fs_main');
    expect(shader.vertexBindings).toBeUndefined();
    expect(shader.fragmentBindings).toBeUndefined();
    // 同一输入文本原样引用，未做任何转译。
    expect(shader.vertexCode).not.toContain('#version 300 es');
    expect(shader.fragmentCode).toContain('struct EnvironmentUniforms');

    const weather = environmentShaderFromWgsl(WEATHER_SOURCE, {
      vertexEntryPoint: 'vs_custom',
      fragmentEntryPoint: 'fs_custom',
    });
    expect(weather.vertexCode).toBe(WEATHER_SOURCE);
    expect(weather.fragmentCode).toBe(WEATHER_SOURCE);
    expect(weather.vertexEntryPoint).toBe('vs_custom');
    expect(weather.fragmentEntryPoint).toBe('fs_custom');
  });

  test('空代码 / 非字符串 / 非法 options / 非法入口点 → INVALID_ARGUMENT + hint', () => {
    for (const bad of ['', '   \n\t', null, undefined, 42, {}]) {
      expectEngineError(
        () => environmentShaderFromWgsl(bad as unknown as string),
        'INVALID_ARGUMENT',
      );
    }
    expectEngineError(
      () => environmentShaderFromWgsl(SKY_SOURCE, null as unknown as undefined),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => environmentShaderFromWgsl(SKY_SOURCE, [] as unknown as undefined),
      'INVALID_ARGUMENT',
    );
    for (const badEntry of ['', '   ', 123, null, {}]) {
      expectEngineError(
        () =>
          environmentShaderFromWgsl(SKY_SOURCE, {
            vertexEntryPoint: badEntry as unknown as string,
          }),
        'INVALID_ARGUMENT',
      );
      expectEngineError(
        () =>
          environmentShaderFromWgsl(SKY_SOURCE, {
            fragmentEntryPoint: badEntry as unknown as string,
          }),
        'INVALID_ARGUMENT',
      );
    }
  });
});

// 仅用于确认类型可从公共入口导入（EnvironmentUniforms 与 ENVIRONMENT_UNIFORM_BYTES 对齐）。
void (null as unknown as EnvironmentUniforms);
