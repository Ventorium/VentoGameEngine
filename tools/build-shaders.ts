/**
 * 构建期着色器流水线：共享 WGSL → linter → naga（Rust）→ GLSL ES 3.00 + meta。
 *
 * 这是 ADR-0008 的「构建期转译」入口，**不是运行时转译**：
 * - 输入：WGSL（唯一事实来源），默认扫描 `tests/fixtures/shaders/valid/*.wgsl`。
 * - 处理：先跑共享 WGSL linter；通过后调用构建期 Rust 工具
 *   `tools/shader-compiler`（naga 31.0.1），逐入口输出 GLSL ES 3.00。
 * - 输出：`dist/shaders/`（已被 .gitignore 的 `dist/` 忽略，不进入版本库）：
 *     `<name>.vertex.webgl2.glsl`
 *     `<name>.fragment.webgl2.glsl`
 *     `<name>.webgl2.meta.json`
 *   同一 stage 有多个入口时为 `<name>.<stage>.<entryPoint>.webgl2.glsl`。
 * - 生成物缺失时直接重跑本脚本即可（cargo 会按需编译工具）。
 *
 * 用法：
 *   bun run tools/build-shaders.ts [--src-dir <dir>] [--out-dir <dir>]
 *
 * 作为模块导入时暴露 `buildShaders()`，供测试复用同一套逻辑。
 */

import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { formatWgslDiagnostics, lintWgsl } from './shaders/lint-wgsl';

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** 默认输入：当前切片的最小 WGSL fixture（未来真实着色器来源是 assets/shaders/）。 */
export const DEFAULT_SHADER_SRC_DIR = join(REPO_ROOT, 'tests', 'fixtures', 'shaders', 'valid');
/** 默认输出：构建产物目录；`dist/` 在 .gitignore 中，GLSL 不入库。 */
export const DEFAULT_SHADER_OUT_DIR = join(REPO_ROOT, 'dist', 'shaders');

const SHADER_COMPILER_CRATE = 'vento-shader-compiler';
const SHADER_COMPILER_BIN = join(
  REPO_ROOT,
  'target',
  'release',
  process.platform === 'win32'
    ? `${SHADER_COMPILER_CRATE}.exe`
    : SHADER_COMPILER_CRATE,
);

export interface BuildShadersOptions {
  /** 输入 WGSL 目录（默认 tests/fixtures/shaders/valid）。 */
  readonly inputDir?: string;
  /** 输出目录（默认 dist/shaders）。 */
  readonly outputDir?: string;
  /** 只处理这些 WGSL 文件；提供后忽略 inputDir。 */
  readonly files?: readonly string[];
  /** 跳过 cargo build（测试或已手动构建时）。默认 false。 */
  readonly skipCargoBuild?: boolean;
  /** 是否打印构建日志。默认 true。 */
  readonly verbose?: boolean;
}

export interface BuildShadersResult {
  readonly inputs: readonly string[];
  readonly outputs: readonly string[];
}

function run(cmd: string[], cwd: string, verbose: boolean): void {
  const result = Bun.spawnSync({
    cmd,
    cwd,
    stdout: verbose ? 'inherit' : 'pipe',
    stderr: verbose ? 'inherit' : 'pipe',
  });
  if (result.exitCode !== 0) {
    const stderr = verbose ? '' : `\n${result.stderr?.toString().trim() ?? ''}`;
    throw new Error(`command failed (exit ${result.exitCode}): ${cmd.join(' ')}${stderr}`);
  }
}

/** 仓库内文件用相对路径写入 meta，方便跨机器复现；仓库外保留绝对路径。 */
function sourceDisplayPath(absolutePath: string): string {
  const rel = relative(REPO_ROOT, absolutePath);
  if (rel && !rel.startsWith('..') && !rel.startsWith(sep)) {
    return rel.split(sep).join('/');
  }
  return absolutePath.split(sep).join('/');
}

function listWgslFiles(inputDir: string): string[] {
  return readdirSync(inputDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && extname(entry.name) === '.wgsl')
    .map((entry) => join(inputDir, entry.name))
    .sort();
}

/**
 * 执行完整构建：lint → 编译 Rust 工具（如需）→ 转译所有输入。
 * 任何 lint 错误都会在调用 naga 之前失败，并带上 `file:line:column`。
 */
export async function buildShaders(options: BuildShadersOptions = {}): Promise<BuildShadersResult> {
  const verbose = options.verbose ?? true;
  const inputDir = resolve(options.inputDir ?? DEFAULT_SHADER_SRC_DIR);
  const outputDir = resolve(options.outputDir ?? DEFAULT_SHADER_OUT_DIR);
  const files = options.files
    ? options.files.map((file) => resolve(file))
    : listWgslFiles(inputDir);

  if (files.length === 0) {
    throw new Error(`no .wgsl files found in ${inputDir}`);
  }

  // 1) linter：在昂贵/可能产生半成品的 naga 转译之前先失败。
  let lintErrors = 0;
  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    const diagnostics = lintWgsl(source);
    if (diagnostics.length > 0) {
      lintErrors += diagnostics.length;
      console.error(formatWgslDiagnostics(sourceDisplayPath(file), diagnostics));
    }
  }
  if (lintErrors > 0) {
    throw new Error(`${lintErrors} shared-WGSL lint error(s); build aborted before naga translation`);
  }

  // 2) Rust 构建期工具（naga 只在这里出现，不进入运行时）。
  if (!options.skipCargoBuild) {
    if (verbose) {
      console.log(`\n▸ building ${SHADER_COMPILER_CRATE} (naga, build-time only)`);
    }
    run(['cargo', 'build', '--release', '-p', SHADER_COMPILER_CRATE], REPO_ROOT, verbose);
  }

  // 3) 逐文件转译；输出名用文件名去扩展名。
  mkdirSync(outputDir, { recursive: true });
  const outputs: string[] = [];
  for (const file of files) {
    const name = file.slice(file.lastIndexOf(sep) + 1).replace(/\.wgsl$/, '');
    if (verbose) {
      console.log(`\n▸ translating ${sourceDisplayPath(file)}`);
    }
    run(
      [
        SHADER_COMPILER_BIN,
        '--input',
        sourceDisplayPath(file),
        '--output-dir',
        outputDir,
        '--name',
        name,
      ],
      REPO_ROOT,
      verbose,
    );
    // 工具按 WGSL 实际入口输出（可能只有 vertex 或只有 fragment）；以目录为准收集。
    for (const generated of readdirSync(outputDir)) {
      const generatedPath = join(outputDir, generated);
      if (
        generated.startsWith(`${name}.`) &&
        (generated.endsWith('.webgl2.glsl') || generated.endsWith('.webgl2.meta.json'))
      ) {
        outputs.push(generatedPath);
      }
    }
  }

  if (verbose) {
    console.log(`\n✓ shader build complete: ${files.length} source(s) → ${outputDir}`);
  }
  return { inputs: files, outputs };
}

interface CliOptions {
  readonly inputDir: string;
  readonly outputDir: string;
}

function parseCli(argv: readonly string[]): CliOptions | null {
  let inputDir = DEFAULT_SHADER_SRC_DIR;
  let outputDir = DEFAULT_SHADER_OUT_DIR;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--help' || arg === '-h') {
      console.log(
        [
          '用法: bun run tools/build-shaders.ts [--src-dir <dir>] [--out-dir <dir>]',
          '',
          `默认输入: ${DEFAULT_SHADER_SRC_DIR}`,
          `默认输出: ${DEFAULT_SHADER_OUT_DIR}（dist/ 已被 gitignore）`,
          '共享 WGSL 禁止 @compute / storage / storage texture / enable 扩展 / vertex 中的 textureSample。',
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
    throw new Error(`unknown argument: ${arg}`);
  }
  return { inputDir, outputDir };
}

if (import.meta.main) {
  try {
    const cli = parseCli(process.argv.slice(2));
    if (cli) {
      await buildShaders({ inputDir: cli.inputDir, outputDir: cli.outputDir });
    }
  } catch (error) {
    console.error(`\n✗ shader build failed: ${(error as Error).message}`);
    process.exit(1);
  }
}
