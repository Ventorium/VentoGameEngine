import { describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  buildShaders,
  DEFAULT_SHADER_OUT_DIR,
  REPO_ROOT,
} from '../tools/build-shaders';

interface BindingRef {
  group: number;
  binding: number;
  name: string;
}

interface StageMeta {
  stage: 'vertex' | 'fragment';
  entryPoint: string;
  file: string;
  uniformBlocks: { group: number; binding: number; name: string; glslName: string }[];
  textures: {
    kind: string;
    glslName: string;
    texture: BindingRef;
    sampler: BindingRef | null;
  }[];
}

interface ShaderMeta {
  schemaVersion: number;
  generator: string;
  nagaVersion: string;
  source: string;
  language: string;
  glslVersion: number;
  stages: StageMeta[];
}

const FIXTURE = join(
  REPO_ROOT,
  'tests',
  'fixtures',
  'shaders',
  'valid',
  'basic.wgsl',
);

// 测试自身触发构建：不依赖事先存在的生成物，同时验证 linter → naga 的完整链路。
// 先跑一次，让后续断言只读文件；cargo 在增量状态下很快。
const buildResult = await buildShaders({ verbose: false });

function readOutput(name: string): string {
  return readFileSync(join(DEFAULT_SHADER_OUT_DIR, name), 'utf8');
}

describe('shader build — 生成物', () => {
  test('生成 vertex / fragment 两段 GLSL ES 3.00 与 meta', () => {
    expect(buildResult.inputs).toEqual([FIXTURE]);
    for (const name of [
      'basic.vertex.webgl2.glsl',
      'basic.fragment.webgl2.glsl',
      'basic.webgl2.meta.json',
    ]) {
      expect(existsSync(join(DEFAULT_SHADER_OUT_DIR, name))).toBe(true);
    }

    const vertex = readOutput('basic.vertex.webgl2.glsl');
    const fragment = readOutput('basic.fragment.webgl2.glsl');

    expect(vertex.split('\n')[0]).toBe('#version 300 es');
    expect(fragment.split('\n')[0]).toBe('#version 300 es');
    expect(vertex).not.toContain('#version 310 es');
    expect(fragment).not.toContain('#version 310 es');
    expect(vertex).toContain('precision highp float;');
    expect(vertex).toContain('void main()');
    expect(fragment).toContain('void main()');
    // naga 默认 ADJUST_COORDINATE_SPACE：把 WebGPU clip space 调整到 GL 约定。
    expect(vertex).toContain('gl_Position.yz');
  });

  test('meta 记录 stage / entry point / binding → GLSL 映射，且与 GLSL 实际声明一致', () => {
    const meta = JSON.parse(readOutput('basic.webgl2.meta.json')) as ShaderMeta;
    expect(meta.schemaVersion).toBe(1);
    expect(meta.generator).toContain('vento-shader-compiler');
    expect(meta.nagaVersion).toBe('31.0.1');
    expect(meta.source).toBe('tests/fixtures/shaders/valid/basic.wgsl');
    expect(meta.language).toBe('glsl-es-300');
    expect(meta.glslVersion).toBe(300);

    expect(meta.stages.map((stage) => stage.stage)).toEqual(['vertex', 'fragment']);
    const vertex = meta.stages.find((stage) => stage.stage === 'vertex')!;
    const fragment = meta.stages.find((stage) => stage.stage === 'fragment')!;

    expect(vertex.entryPoint).toBe('vs_main');
    expect(vertex.file).toBe('basic.vertex.webgl2.glsl');
    expect(fragment.entryPoint).toBe('fs_main');
    expect(fragment.file).toBe('basic.fragment.webgl2.glsl');

    const vertexGlsl = readOutput('basic.vertex.webgl2.glsl');
    const fragmentGlsl = readOutput('basic.fragment.webgl2.glsl');

    const vertexBlock = vertex.uniformBlocks[0]!;
    expect({ group: vertexBlock.group, binding: vertexBlock.binding }).toEqual({
      group: 0,
      binding: 0,
    });
    expect(vertexBlock.name).toBe('globals');
    expect(vertexBlock.glslName.startsWith('Globals_block_')).toBe(true);
    expect(vertexGlsl).toContain(`uniform ${vertexBlock.glslName} {`);

    const fragmentBlock = fragment.uniformBlocks[0]!;
    expect(fragmentBlock.glslName.startsWith('Globals_block_')).toBe(true);
    expect(fragmentGlsl).toContain(`uniform ${fragmentBlock.glslName} {`);

    expect(fragment.textures).toHaveLength(1);
    const texture = fragment.textures[0]!;
    expect(texture.kind).toBe('sampled-texture');
    expect(texture.texture.group).toBe(0);
    expect(texture.texture.binding).toBe(1);
    expect(texture.texture.name).toBe('albedo');
    expect(texture.sampler).not.toBeNull();
    expect(texture.sampler!.group).toBe(0);
    expect(texture.sampler!.binding).toBe(2);
    expect(texture.sampler!.name).toBe('albedoSampler');
    // naga 把 texture + sampler 合并成一个 GLSL sampler uniform；meta 中的名字
    // 必须能在 GLSL 里找到对应声明，不能是编造的。
    expect(fragmentGlsl).toContain(`sampler2D ${texture.glslName}`);
  });

  test('没有生成物时重新运行构建脚本可以重新生成', async () => {
    for (const name of [
      'basic.vertex.webgl2.glsl',
      'basic.fragment.webgl2.glsl',
      'basic.webgl2.meta.json',
    ]) {
      rmSync(join(DEFAULT_SHADER_OUT_DIR, name), { force: true });
    }
    expect(existsSync(join(DEFAULT_SHADER_OUT_DIR, 'basic.vertex.webgl2.glsl'))).toBe(false);

    await buildShaders({ verbose: false });

    for (const name of [
      'basic.vertex.webgl2.glsl',
      'basic.fragment.webgl2.glsl',
      'basic.webgl2.meta.json',
    ]) {
      expect(existsSync(join(DEFAULT_SHADER_OUT_DIR, name))).toBe(true);
    }
  });
});

describe('shader build — linter 拦截', () => {
  test('非法共享着色器在调用 naga 前失败，且不产生输出', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'vento-shader-lint-'));
    try {
      const inputDir = join(workDir, 'src');
      const outputDir = join(workDir, 'out');
      const invalidSource = readFileSync(
        join(REPO_ROOT, 'tests', 'fixtures', 'shaders', 'invalid', 'compute.wgsl'),
        'utf8',
      );
      mkdirSync(inputDir, { recursive: true });
      writeFileSync(join(inputDir, 'bad.wgsl'), invalidSource);

      await expect(
        buildShaders({
          inputDir,
          outputDir,
          skipCargoBuild: true,
          verbose: false,
        }),
      ).rejects.toThrow(/lint error/);
      expect(existsSync(outputDir)).toBe(false);
      expect(existsSync(join(workDir, 'bad.vertex.webgl2.glsl'))).toBe(false);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });
});
