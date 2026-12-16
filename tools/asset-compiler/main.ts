/**
 * `asset-compiler` CLI。
 *
 * 用法：
 *   bun run tools/asset-compiler/main.ts --input <source.json> --out <dir> [--root <dir>]
 *     [--shader-src-dir <dir>] [--skip-cargo-build] [--json] [--quiet]
 *   bun run tools/asset-compiler/main.ts --check <outDir> [--json] [--quiet]
 *   bun run tools/asset-compiler/main.ts --help
 *
 * 退出码：0 成功 / 1 编译或校验失败 / 2 用法错误。
 * `--json`：stdout 只输出单个 JSON 对象；诊断走 stderr。
 */

import { join, resolve } from 'node:path';

import { validateCompiledOutput } from './check-output';
import { AssetCompilerError, compileAssets } from './lib';
import type { BuildAssetEntry } from './lib';

export interface CliIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

const defaultIo: CliIo = {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
};

class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}

const HELP_TEXT = [
  '用法:',
  '  bun run tools/asset-compiler/main.ts --input <source.json> --out <dir> [--root <dir>]',
  '      [--shader-src-dir <dir>] [--skip-cargo-build] [--json] [--quiet]',
  '  bun run tools/asset-compiler/main.ts --check <outDir> [--json] [--quiet]',
  '  bun run tools/asset-compiler/main.ts --help',
  '',
  '编译模式（默认）:',
  '  --input <path>         规范化输入 manifest JSON（必填）',
  '  --out <dir>            输出目录；成功后原子替换，失败保留旧 outDir（必填）',
  '  --root <dir>           解析 assets[].source 的根目录（默认 --input 所在目录）',
  '  --shader-src-dir <dir> 可选 WGSL 源目录（只允许 .wgsl）；调用构建期 buildShaders 生成 GLSL 变体到 shaders/',
  '  --skip-cargo-build     传给 buildShaders，跳过 cargo build（需已有 target/release/vento-shader-compiler）',
  '',
  '校验模式:',
  '  --check <dir>          校验编译产物（manifest、pack、文件大小/sha256、shader 变体）',
  '',
  '通用:',
  '  --json                 stdout 只输出单个 JSON 对象；诊断走 stderr',
  '  --quiet                成功时不输出文本（错误仍写 stderr）',
  '  --help, -h             显示本帮助（不执行构建）',
  '',
  '退出码：0 成功 / 1 编译或校验失败 / 2 用法错误。',
  '输入/输出格式、确定性、校验和与原子写入语义见 tools/asset-compiler/README.md。',
].join('\n');

interface CompileCliOptions {
  readonly mode: 'compile';
  readonly input: string;
  readonly out: string;
  readonly root: string | undefined;
  readonly shaderSrcDir: string | undefined;
  readonly skipCargoBuild: boolean;
  readonly json: boolean;
  readonly quiet: boolean;
}

interface CheckModeCliOptions {
  readonly mode: 'check';
  readonly outDir: string;
  readonly json: boolean;
  readonly quiet: boolean;
}

type CliOptions = CompileCliOptions | CheckModeCliOptions;

function parseCli(argv: readonly string[]): CliOptions {
  let input: string | undefined;
  let out: string | undefined;
  let root: string | undefined;
  let shaderSrcDir: string | undefined;
  let checkDir: string | undefined;
  let skipCargoBuild = false;
  let json = false;
  let quiet = false;

  const readValue = (flag: string, inlineValue: string | undefined, index: number): [string, number] => {
    if (inlineValue !== undefined) {
      if (inlineValue.length === 0) throw new UsageError(`flag ${flag} requires a non-empty value`);
      return [inlineValue, index];
    }
    const next = argv[index + 1];
    if (next === undefined || next.startsWith('--')) {
      throw new UsageError(`flag ${flag} requires a value`);
    }
    return [next, index + 1];
  };

  let index = 0;
  while (index < argv.length) {
    const token = argv[index];
    if (token === undefined) break;
    if (!token.startsWith('-')) {
      throw new UsageError(`unexpected positional argument: ${token}`);
    }
    let flag = token;
    let inlineValue: string | undefined;
    const equalsIndex = token.indexOf('=');
    if (equalsIndex >= 0) {
      flag = token.slice(0, equalsIndex);
      inlineValue = token.slice(equalsIndex + 1);
    }

    switch (flag) {
      case '--json':
      case '--quiet':
      case '--skip-cargo-build': {
        if (inlineValue !== undefined) {
          throw new UsageError(`boolean flag ${flag} does not accept a value`);
        }
        if (flag === '--json') json = true;
        if (flag === '--quiet') quiet = true;
        if (flag === '--skip-cargo-build') skipCargoBuild = true;
        break;
      }
      case '--input': {
        if (input !== undefined) throw new UsageError('flag --input specified more than once');
        const [value, nextIndex] = readValue(flag, inlineValue, index);
        input = value;
        index = nextIndex;
        break;
      }
      case '--out': {
        if (out !== undefined) throw new UsageError('flag --out specified more than once');
        const [value, nextIndex] = readValue(flag, inlineValue, index);
        out = value;
        index = nextIndex;
        break;
      }
      case '--root': {
        if (root !== undefined) throw new UsageError('flag --root specified more than once');
        const [value, nextIndex] = readValue(flag, inlineValue, index);
        root = value;
        index = nextIndex;
        break;
      }
      case '--shader-src-dir': {
        if (shaderSrcDir !== undefined) {
          throw new UsageError('flag --shader-src-dir specified more than once');
        }
        const [value, nextIndex] = readValue(flag, inlineValue, index);
        shaderSrcDir = value;
        index = nextIndex;
        break;
      }
      case '--check': {
        if (checkDir !== undefined) throw new UsageError('flag --check specified more than once');
        const [value, nextIndex] = readValue(flag, inlineValue, index);
        checkDir = value;
        index = nextIndex;
        break;
      }
      default: {
        throw new UsageError(`unknown argument: ${token}`);
      }
    }
    index += 1;
  }

  if (checkDir !== undefined) {
    if (input !== undefined) throw new UsageError('--check cannot be combined with --input');
    if (out !== undefined) throw new UsageError('--check cannot be combined with --out');
    if (root !== undefined) throw new UsageError('--check cannot be combined with --root');
    if (shaderSrcDir !== undefined) {
      throw new UsageError('--check cannot be combined with --shader-src-dir');
    }
    if (skipCargoBuild) throw new UsageError('--check cannot be combined with --skip-cargo-build');
    return { mode: 'check', outDir: resolve(checkDir), json, quiet };
  }

  if (input === undefined) throw new UsageError('missing required flag --input (or use --check <outDir>)');
  if (out === undefined) throw new UsageError('missing required flag --out');
  return { mode: 'compile', input, out, root, shaderSrcDir, skipCargoBuild, json, quiet };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function failurePayload(
  command: 'compile' | 'check',
  exitCode: number,
  code: string,
  message: string,
  details: unknown,
): Record<string, unknown> {
  const errorObject: Record<string, unknown> = { code, message };
  if (details !== undefined) errorObject.details = details;
  return {
    ok: false,
    command,
    exitCode,
    code,
    message,
    ...(details !== undefined ? { details } : {}),
    error: errorObject,
  };
}

/** 执行 CLI（不调用 process.exit，返回退出码），便于测试与嵌入。 */
export async function runCli(argv: readonly string[], io: CliIo = defaultIo): Promise<number> {
  if (argv.includes('--help') || argv.includes('-h')) {
    io.stdout(`${HELP_TEXT}\n`);
    return 0;
  }
  const jsonRequested = argv.includes('--json');
  const checkRequested = argv.includes('--check') || argv.some((arg) => arg.startsWith('--check='));
  const command: 'compile' | 'check' = checkRequested ? 'check' : 'compile';

  let options: CliOptions;
  try {
    options = parseCli(argv);
  } catch (error) {
    const isUsage = error instanceof UsageError;
    const code = isUsage ? 'USAGE_ERROR' : 'INTERNAL_ERROR';
    const message = errorMessage(error);
    const exitCode = isUsage ? 2 : 1;
    if (jsonRequested) {
      io.stdout(`${JSON.stringify(failurePayload(command, exitCode, code, message, undefined))}\n`);
    }
    io.stderr(`✗ [${code}] ${message}\n`);
    if (isUsage) io.stderr('运行 --help 查看用法。\n');
    return exitCode;
  }

  if (options.mode === 'check') {
    const validation = validateCompiledOutput(options.outDir);
    const manifestPath = join(options.outDir, 'manifest.json');
    if (options.json) {
      if (validation.ok) {
        io.stdout(
          `${JSON.stringify({
            ok: true,
            command: 'check',
            exitCode: 0,
            outDir: options.outDir,
            manifestPath,
            errors: [],
          })}\n`,
        );
      } else {
        const message = `compiled output validation failed with ${validation.errors.length} error(s)`;
        const payload = {
          ...failurePayload('check', 1, 'OUTPUT_INVALID', message, {
            errors: validation.errors,
          }),
          errors: validation.errors,
        };
        io.stdout(`${JSON.stringify(payload)}\n`);
      }
    } else if (validation.ok) {
      if (!options.quiet) {
        io.stdout(`✓ output valid: ${options.outDir}\n`);
      }
    }
    if (!validation.ok) {
      if (!options.json) {
        for (const issue of validation.errors) {
          const where = issue.path === undefined ? '' : ` (${issue.path})`;
          io.stderr(`✗ [${issue.code}] ${issue.message}${where}\n`);
        }
      }
      io.stderr(`✗ [OUTPUT_INVALID] validation failed: ${validation.errors.length} error(s)\n`);
      return 1;
    }
    return 0;
  }

  try {
    const result = await compileAssets({
      sourcePath: options.input,
      outDir: options.out,
      ...(options.root !== undefined ? { rootDir: options.root } : {}),
      ...(options.shaderSrcDir !== undefined ? { shaderSrcDir: options.shaderSrcDir } : {}),
      skipCargoBuild: options.skipCargoBuild,
      verbose: false,
    });

    const assetList = Object.keys(result.assets)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
      .map((id) => {
        const entry = result.assets[id];
        if (entry === undefined) {
          throw new AssetCompilerError('INTERNAL_ERROR', `missing build asset entry for "${id}"`);
        }
        return { id, ...entry };
      }) as readonly (BuildAssetEntry & { readonly id: string })[];

    if (options.json) {
      io.stdout(
        `${JSON.stringify({
          ok: true,
          command: 'compile',
          exitCode: 0,
          outDir: result.outDir,
          manifestPath: result.manifestPath,
          packs: result.packs,
          assets: assetList,
          files: result.fileCount,
          shaderVariants: result.shaderVariants ?? null,
        })}\n`,
      );
    } else if (!options.quiet) {
      let totalBytes = 0;
      for (const pack of result.packs) totalBytes += pack.totalBytes;
      const lines: string[] = [
        `✓ compiled ${assetList.length} asset(s) into ${result.packs.length} pack(s) → ${result.outDir}`,
        `  manifest: ${result.manifestPath}`,
        `  files: ${result.fileCount} (${totalBytes} bytes)`,
      ];
      if (result.shaderVariants !== undefined) {
        lines.push(
          `  shader variants: ${result.shaderVariants.files.length} file(s) from ${result.shaderVariants.sourceDir}`,
        );
      }
      io.stdout(`${lines.join('\n')}\n`);
    }
    return 0;
  } catch (error) {
    const code = error instanceof AssetCompilerError ? error.code : 'INTERNAL_ERROR';
    const message = errorMessage(error);
    const details = error instanceof AssetCompilerError ? error.details : undefined;
    if (options.json) {
      io.stdout(`${JSON.stringify(failurePayload('compile', 1, code, message, details))}\n`);
    }
    io.stderr(`✗ [${code}] ${message}\n`);
    return 1;
  }
}

export { AssetCompilerError, compileAssets, formatCompiledJson, validateCompiledOutput } from './lib';
export type {
  BuildAssetEntry,
  BuildPackSummary,
  CompiledManifest,
  CompiledPackManifest,
  CompileAssetsOptions,
  CompileAssetsResult,
  ShaderVariantsInfo,
  ValidationIssue,
  ValidationResult,
} from './lib';

if (import.meta.main) {
  const argv = process.argv.slice(2);
  runCli(argv)
    .then((exitCode) => {
      process.exitCode = exitCode;
    })
    .catch((error: unknown) => {
      const message = errorMessage(error);
      if (argv.includes('--json')) {
        process.stdout.write(
          `${JSON.stringify(failurePayload('compile', 1, 'INTERNAL_ERROR', message, undefined))}\n`,
        );
      }
      process.stderr.write(`✗ [INTERNAL_ERROR] ${message}\n`);
      process.exitCode = 1;
    });
}
