/**
 * 引擎着色器构建入口：`assets/shaders/*.wgsl`（WGSL 唯一事实来源）→
 * `dist/shaders/`（GLSL ES 3.00 变体 + naga binding meta，生成物不入库）。
 *
 * 复用 `tools/build-shaders.ts` 的共享 WGSL linter + naga 构建流水线（ADR-0008）；
 * 这里的默认输入不再是测试 fixture，而是仓库真实的 `assets/shaders/`。
 *
 * 用法：
 *   bun run tools/build-engine-shaders.ts [--src-dir <dir>] [--out-dir <dir>] [--quiet]
 *
 * 作为模块导入时暴露 `buildEngineShaders()`，供示例与测试复用同一套逻辑。
 */

import { join, resolve } from 'node:path';

import {
  REPO_ROOT,
  buildShaders,
  type BuildShadersOptions,
  type BuildShadersResult,
} from './build-shaders';

/** 真实引擎着色器源目录（只允许 `.wgsl`）。 */
export const ENGINE_SHADER_SRC_DIR = join(REPO_ROOT, 'assets', 'shaders');
/** 引擎着色器默认输出目录（`dist/` 已在 .gitignore 中）。 */
export const ENGINE_SHADER_OUT_DIR = join(REPO_ROOT, 'dist', 'shaders');

export interface BuildEngineShadersOptions {
  /** 输入 WGSL 目录（默认 `assets/shaders`）。 */
  readonly inputDir?: string;
  /** 输出目录（默认 `dist/shaders`）。 */
  readonly outputDir?: string;
  /** 是否打印构建日志。默认 true。 */
  readonly verbose?: boolean;
  /** 跳过 cargo build（测试或已手动构建时）。默认 false。 */
  readonly skipCargoBuild?: boolean;
}

export type BuildEngineShadersResult = BuildShadersResult;

/**
 * 构建全部引擎着色器。任一 lint / naga 错误都会抛错（不产生半套变体）。
 *
 * 默认输出到 `dist/shaders`；测试应传入临时 `outputDir`，不依赖已有 `dist`。
 */
export async function buildEngineShaders(
  options: BuildEngineShadersOptions = {},
): Promise<BuildEngineShadersResult> {
  const buildOptions: BuildShadersOptions = {
    inputDir: options.inputDir ?? ENGINE_SHADER_SRC_DIR,
    outputDir: options.outputDir ?? ENGINE_SHADER_OUT_DIR,
    verbose: options.verbose ?? true,
  };
  if (options.skipCargoBuild !== undefined) {
    return buildShaders({ ...buildOptions, skipCargoBuild: options.skipCargoBuild });
  }
  return buildShaders(buildOptions);
}

interface CliOptions {
  readonly inputDir: string;
  readonly outputDir: string;
  readonly verbose: boolean;
  readonly skipCargoBuild: boolean;
}

function parseCli(argv: readonly string[]): CliOptions | null {
  let inputDir = ENGINE_SHADER_SRC_DIR;
  let outputDir = ENGINE_SHADER_OUT_DIR;
  let verbose = true;
  let skipCargoBuild = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--help' || arg === '-h') {
      console.log(
        [
          '用法: bun run tools/build-engine-shaders.ts [--src-dir <dir>] [--out-dir <dir>] [--quiet] [--skip-cargo]',
          '',
          `默认输入: ${ENGINE_SHADER_SRC_DIR}`,
          `默认输出: ${ENGINE_SHADER_OUT_DIR}（dist/ 已被 gitignore）`,
          'WGSL 是唯一事实来源；GLSL ES 3.00 + meta 由 naga 构建期生成，禁止手写 GLSL。',
        ].join('\n'),
      );
      return null;
    }
    if (arg === '--src-dir') {
      const value = argv[++i];
      if (!value) {
        throw new Error('--src-dir requires a directory');
      }
      inputDir = resolve(value);
      continue;
    }
    if (arg === '--out-dir') {
      const value = argv[++i];
      if (!value) {
        throw new Error('--out-dir requires a directory');
      }
      outputDir = resolve(value);
      continue;
    }
    if (arg === '--quiet' || arg === '-q') {
      verbose = false;
      continue;
    }
    if (arg === '--skip-cargo') {
      skipCargoBuild = true;
      continue;
    }
    throw new Error(`unknown argument: ${arg}`);
  }
  return { inputDir, outputDir, verbose, skipCargoBuild };
}

if (import.meta.main) {
  try {
    const cli = parseCli(process.argv.slice(2));
    if (cli) {
      await buildEngineShaders({
        inputDir: cli.inputDir,
        outputDir: cli.outputDir,
        verbose: cli.verbose,
        skipCargoBuild: cli.skipCargoBuild,
      });
    }
  } catch (error) {
    console.error(`\n✗ engine shader build failed: ${(error as Error).message}`);
    process.exit(1);
  }
}
