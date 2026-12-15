/**
 * P1 切片 D 第二轮独立验收 — 最小着色器构建链。
 *
 * 只读检查 + 向临时目录真实运行 `bun run build:shaders`，不修改仓库内生成物/文档。
 * 覆盖：
 * - 真实运行 `bun run build:shaders` 生成 vertex / fragment GLSL ES 3.00 与 meta；
 * - meta 含 stages / uniformBlocks / textures，且名字与 GLSL 实际声明一致；
 * - linter 拒绝 @compute / storage buffer / storage texture / enable / vertex textureSample；
 * - 生成 GLSL 不入库（git 未跟踪 GLSL、dist/shaders 被忽略、工作区非生成物无 GLSL）；
 * - naga 仅出现在构建期 Rust 工具，AGENTS §7 已登记版本 / 许可证 / 范围 / 日期。
 */

import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { REPO_ROOT } from '../tools/build-shaders';
import { formatWgslDiagnostics, lintWgsl } from '../tools/shaders/lint-wgsl';
import type { WgslLintCode } from '../tools/shaders/lint-wgsl';

interface BindingRef {
  readonly group: number;
  readonly binding: number;
  readonly name: string;
}

interface StageMeta {
  readonly stage: 'vertex' | 'fragment';
  readonly entryPoint: string;
  readonly file: string;
  readonly uniformBlocks: readonly {
    readonly group: number;
    readonly binding: number;
    readonly name: string;
    readonly glslName: string;
  }[];
  readonly textures: readonly {
    readonly kind: string;
    readonly glslName: string;
    readonly texture: BindingRef;
    readonly sampler: BindingRef | null;
  }[];
}

interface ShaderMeta {
  readonly schemaVersion: number;
  readonly generator: string;
  readonly nagaVersion: string;
  readonly source: string;
  readonly language: string;
  readonly glslVersion: number;
  readonly stages: readonly StageMeta[];
}

function run(command: readonly string[]): {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
} {
  const result = Bun.spawnSync({
    cmd: [...command],
    cwd: REPO_ROOT,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return {
    exitCode: result.exitCode,
    stdout: result.stdout === undefined ? '' : result.stdout.toString(),
    stderr: result.stderr === undefined ? '' : result.stderr.toString(),
  };
}

const FIXTURE_ROOT = join(REPO_ROOT, 'tests', 'fixtures', 'shaders');

describe('第二轮验收 — 着色器构建链', () => {
  test('bun run build:shaders 真实生成 GLSL ES 3.00 vertex/fragment 与含 stages/uniformBlocks/textures 的 meta', () => {
    const workDir = mkdtempSync(join(tmpdir(), 'vento-verify2-shaders-'));
    const outDir = join(workDir, 'shaders');
    try {
      const result = run(['bun', 'run', 'build:shaders', '--out-dir', outDir]);
      if (result.exitCode !== 0) {
        throw new Error(
          `bun run build:shaders failed (exit ${result.exitCode})\n` +
            `${result.stdout}\n${result.stderr}`,
        );
      }

      const vertexPath = join(outDir, 'basic.vertex.webgl2.glsl');
      const fragmentPath = join(outDir, 'basic.fragment.webgl2.glsl');
      const metaPath = join(outDir, 'basic.webgl2.meta.json');
      for (const path of [vertexPath, fragmentPath, metaPath]) {
        expect(existsSync(path)).toBe(true);
      }

      const vertex = readFileSync(vertexPath, 'utf8');
      const fragment = readFileSync(fragmentPath, 'utf8');
      expect(vertex.split('\n')[0]).toBe('#version 300 es');
      expect(fragment.split('\n')[0]).toBe('#version 300 es');
      expect(vertex).not.toContain('#version 310 es');
      expect(fragment).not.toContain('#version 310 es');
      expect(vertex).toContain('precision highp float;');
      expect(fragment).toContain('precision highp float;');

      const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as ShaderMeta;
      expect(meta.language).toBe('glsl-es-300');
      expect(meta.glslVersion).toBe(300);
      expect(meta.nagaVersion).toBe('31.0.1');
      expect(meta.generator).toContain('vento-shader-compiler');
      expect(meta.source).toBe('tests/fixtures/shaders/valid/basic.wgsl');
      expect(meta.stages.map((stage) => stage.stage)).toEqual(['vertex', 'fragment']);

      for (const stage of meta.stages) {
        expect(Array.isArray(stage.uniformBlocks)).toBe(true);
        expect(Array.isArray(stage.textures)).toBe(true);
        expect(stage.entryPoint.length).toBeGreaterThan(0);
        // meta 指向的 GLSL 文件必须真实存在且与 stage 对应。
        expect(stage.file.endsWith(`.${stage.stage}.webgl2.glsl`)).toBe(true);
        expect(existsSync(join(outDir, stage.file))).toBe(true);
      }

      const vertexStage = meta.stages.find((stage) => stage.stage === 'vertex')!;
      const fragmentStage = meta.stages.find((stage) => stage.stage === 'fragment')!;

      // meta 的绑定名必须能在实际 GLSL 中找到，而不是编造的。
      expect(vertexStage.uniformBlocks.length).toBeGreaterThan(0);
      for (const block of vertexStage.uniformBlocks) {
        expect(vertex).toContain(`uniform ${block.glslName} {`);
      }
      expect(fragmentStage.uniformBlocks.length).toBeGreaterThan(0);
      for (const block of fragmentStage.uniformBlocks) {
        expect(fragment).toContain(`uniform ${block.glslName} {`);
      }
      expect(fragmentStage.textures.length).toBeGreaterThan(0);
      for (const texture of fragmentStage.textures) {
        expect(fragment).toContain(texture.glslName);
      }
      // vertex / fragment 两个 stage 都声明了 uniform block，且名不同（naga 按 stage 加后缀）。
      expect(vertexStage.uniformBlocks[0]?.glslName).not.toBe(
        fragmentStage.uniformBlocks[0]?.glslName,
      );
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  test('linter 拒绝 compute / storage / 扩展等非法 fixture，并放行合法 fixture', () => {
    const invalid: readonly (readonly [string, WgslLintCode])[] = [
      ['compute.wgsl', 'WGSL_COMPUTE_FORBIDDEN'],
      ['storage-buffer.wgsl', 'WGSL_STORAGE_FORBIDDEN'],
      ['storage-texture.wgsl', 'WGSL_STORAGE_TEXTURE_FORBIDDEN'],
      ['enable-extension.wgsl', 'WGSL_EXTENSION_FORBIDDEN'],
      ['texture-sample-vertex.wgsl', 'WGSL_TEXTURE_SAMPLE_IN_VERTEX'],
    ];

    for (const [file, expectedCode] of invalid) {
      const source = readFileSync(join(FIXTURE_ROOT, 'invalid', file), 'utf8');
      const diagnostics = lintWgsl(source);
      expect(diagnostics.length).toBeGreaterThan(0);
      expect(diagnostics.map((diagnostic) => diagnostic.code)).toContain(expectedCode);
      // 报错需带可定位的行列号。
      for (const diagnostic of diagnostics) {
        expect(diagnostic.line).toBeGreaterThanOrEqual(1);
        expect(diagnostic.column).toBeGreaterThanOrEqual(1);
      }
      expect(formatWgslDiagnostics(file, diagnostics)).toContain(`${file}:`);
    }

    expect(lintWgsl(readFileSync(join(FIXTURE_ROOT, 'valid', 'basic.wgsl'), 'utf8'))).toEqual([]);
  });

  test('生成 GLSL 不入库：git 未跟踪 GLSL、dist/shaders 被忽略、工作区无手写 GLSL', () => {
    const trackedGlsl = run(['git', 'ls-files', '--', '*.glsl', '*.vert', '*.frag']);
    expect(trackedGlsl.exitCode).toBe(0);
    expect(trackedGlsl.stdout.trim()).toBe('');

    const trackedDist = run(['git', 'ls-files', '--', 'dist']);
    expect(trackedDist.exitCode).toBe(0);
    expect(trackedDist.stdout.trim()).toBe('');

    const ignore = run(['git', 'check-ignore', '-v', 'dist/shaders/basic.vertex.webgl2.glsl']);
    expect(ignore.exitCode).toBe(0);
    expect(ignore.stdout).toContain('dist/shaders/');

    const gitignore = readFileSync(join(REPO_ROOT, '.gitignore'), 'utf8');
    expect(gitignore).toContain('dist/shaders/');

    // 未跟踪且未被忽略的文件中也不得有 GLSL（仓库外生成物除外）。
    const untracked = run(['git', 'ls-files', '--others', '--exclude-standard']);
    expect(untracked.exitCode).toBe(0);
    const untrackedGlsl = untracked.stdout
      .split('\n')
      .filter((line) => /\.(glsl|vert|frag)$/.test(line));
    expect(untrackedGlsl).toEqual([]);
  });

  test('naga 仅在构建期 Rust 工具中使用，AGENTS §7 登记版本 / 许可证 / 范围 / 日期', () => {
    const compilerCargo = readFileSync(
      join(REPO_ROOT, 'tools', 'shader-compiler', 'Cargo.toml'),
      'utf8',
    );
    expect(compilerCargo).toContain('naga = { version = "=31.0.1"');
    expect(compilerCargo).toContain('"wgsl-in", "glsl-out"');

    const rootCargo = readFileSync(join(REPO_ROOT, 'Cargo.toml'), 'utf8');
    expect(rootCargo).toContain('"tools/shader-compiler"');

    // 所有 workspace 的 package.json 都不声明 naga 依赖（不进入运行时）。
    const packageRoots = [
      join(REPO_ROOT, 'package.json'),
      ...readdirSync(join(REPO_ROOT, 'packages'), { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => join(REPO_ROOT, 'packages', entry.name, 'package.json'))
        .filter((path) => existsSync(path)),
    ];
    for (const path of packageRoots) {
      const manifest = JSON.parse(readFileSync(path, 'utf8')) as Record<
        string,
        Record<string, string> | undefined
      >;
      for (const section of [
        'dependencies',
        'devDependencies',
        'optionalDependencies',
        'peerDependencies',
      ]) {
        expect(JSON.stringify(manifest[section] ?? {})).not.toContain('naga');
      }
    }

    const agents = readFileSync(join(REPO_ROOT, 'AGENTS.md'), 'utf8');
    const row = agents.split('\n').find((line) => line.includes('naga 31.0.1'));
    expect(row).toBeDefined();
    expect(row).toContain('MIT OR Apache-2.0');
    expect(row).toContain('仅构建期工具链');
    expect(row).toContain('不进入运行时');
    expect(row).toContain('tools/shader-compiler');
    expect(row).toContain('2026-12-15');
  });
});
