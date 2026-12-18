/**
 * `vento build` —— 平台资源分包打包器 CLI 入口。
 *
 * 职责边界：
 * - 读取项目走 agent-sdk Project API（`Project.open` + `NodeProjectFs`），不手写/不改写项目文件；
 * - 目标/渠道校验、分包规划、预算门禁、产物内容全部委托 `@ventogame/packager`（CLI 不实现第二套逻辑）；
 * - CLI 只负责把 packager 生成的文本产物写入 `builds/<targetName>` 或 `--out` 目录。

 */

import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import {
  DEFAULT_SPECS_DIR,
  NodeProjectFs,
  Project,
  SchemaRegistry,
  projectError,
  type ProjectError,
} from '../../packages/agent-sdk/src/index';
import { isEngineError, type EngineError } from '@ventogame/core';
import {
  planPackage,
  resolveBuildTarget,
  type BuildSelector,
  type PackageBundle,
  type PackagePlan,
  type PackagerManifest,
  type ResolvedBuildTarget,
} from '../../packages/packager/src/index';

import { booleanFlag, flagValue, type ParsedArgs } from './args';
import { failOutcome, okOutcome, type CommandContext, type CommandOutcome } from './context';
import { exitCodeOfErrors, UsageError } from './errors';
import type { TextLine } from './output';

/** 禁止 `--out` 指向的项目源/数据目录（避免覆盖项目文件；默认输出 builds/ 允许）。 */
const PROTECTED_PROJECT_DIRS: ReadonlySet<string> = new Set([
  'scenes',
  'scripts',
  'assets',
  'resources',
  'env',
  'bundles',
  'services',
  'tests',
  '.vento',
  'node_modules',
  'specs',
  'docs',
  'packages',
  'tools',
  'examples',
  'dist',
]);

interface OpenBuildSessionResult {
  readonly ok: true;
  readonly project: Project;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

async function openProjectForBuild(
  ctx: CommandContext,
): Promise<OpenBuildSessionResult | { readonly ok: false; readonly errors: readonly ProjectError[] }> {
  const specsDir = resolve(ctx.specsDir ?? DEFAULT_SPECS_DIR);
  let registry: SchemaRegistry;
  try {
    registry = await SchemaRegistry.load(specsDir);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      errors: [
        projectError('INTERNAL_ERROR', `加载 specs Schema 注册表失败：${message}`, {
          path: '',
          hint: `specs 目录不可用：${specsDir}（用 --specs 指定仓库内 specs/ 目录）`,
        }),
      ],
    };
  }
  const fs = new NodeProjectFs(ctx.root);
  const opened = await Project.open(fs, { registry });
  if (!opened.ok) {
    return opened;
  }
  return { ok: true, project: opened.project };
}

function readBuildInputs(project: Project): {
  readonly manifest: PackagerManifest;
  readonly bundles: readonly PackageBundle[];
} {
  const model = project.getModel();
  const manifestData = model.manifest.data;
  const manifest = (isPlainObject(manifestData) ? manifestData : {}) as PackagerManifest;
  const bundles: PackageBundle[] = [];
  for (const file of model.files.values()) {
    if (file.kind !== 'bundle' || !isPlainObject(file.data)) {
      continue;
    }
    bundles.push({ ...(file.data as PackageBundle), path: file.path });
  }
  bundles.sort((a, b) => compareStrings(a.path ?? '', b.path ?? ''));
  return { manifest, bundles };
}

function selectorFromArgs(args: ParsedArgs): BuildSelector {
  const targetName = flagValue(args, 'target');
  const platform = flagValue(args, 'platform');
  const channel = flagValue(args, 'channel');
  if (targetName !== undefined && (platform !== undefined || channel !== undefined)) {
    throw new UsageError('--target 不能与 --platform/--channel 同时使用', '二选一：--target <name> 或 --platform <platform> [--channel <channel>]');
  }
  if (targetName === undefined && platform === undefined) {
    if (channel !== undefined) {
      throw new UsageError('--channel 必须与 --platform 一起使用', '写法：--platform browser --channel none，或 --target web');
    }
    throw new UsageError(
      'build 需要指定构建目标：--target <name> 或 --platform <platform> [--channel <channel>]',
      '示例：vento build --platform browser --channel none 或 vento build --target wechat',
    );
  }
  return {
    ...(targetName === undefined ? {} : { targetName }),
    ...(platform === undefined ? {} : { platform }),
    ...(channel === undefined ? {} : { channel }),
  };
}

function resolveOutputDir(args: ParsedArgs, ctx: CommandContext, targetName: string): string {
  const out = flagValue(args, 'out');
  const dir = out === undefined ? resolve(ctx.root, 'builds', targetName) : isAbsolute(out) ? out : resolve(process.cwd(), out);
  const rootAbs = resolve(ctx.root);
  const rel = relative(rootAbs, dir);
  const insideProject = rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
  if (insideProject) {
    if (rel === '') {
      throw new UsageError('--out 不能指向项目根目录', `默认输出目录是 builds/${targetName}；请使用 builds/ 子目录或项目外目录`);
    }
    const first = rel.split(sep)[0] ?? '';
    if (PROTECTED_PROJECT_DIRS.has(first)) {
      throw new UsageError(`--out 不能指向项目源目录 "${first}"`, '构建产物应写入 builds/ 下或项目外目录，避免覆盖项目源文件');
    }
  }
  return dir;
}

function packagerErrorToProjectError(error: EngineError): ProjectError {
  const details = isPlainObject(error.details) ? error.details : {};
  const path = typeof details['path'] === 'string' ? details['path'] : '';
  const pointer = typeof details['pointer'] === 'string' ? details['pointer'] : '';
  const code: ProjectError['code'] =
    error.code === 'CAPABILITY_UNAVAILABLE'
      ? 'CAPABILITY_UNAVAILABLE'
      : error.code === 'SCHEMA_VIOLATION'
        ? 'SCHEMA_VIOLATION'
        : error.code === 'DUPLICATE_ID'
          ? 'ID_CONFLICT'
          : 'VALIDATION_FAILED';
  return projectError(code, error.message, {
    path,
    pointer,
    ...(error.hint === undefined ? {} : { hint: error.hint }),
  });
}

/** packager 可能产出的全部文件名；用于清理上一次构建残留，不触碰其它用户文件。 */
const KNOWN_ARTIFACT_NAMES: ReadonlySet<string> = new Set([
  'game.json',
  'build-manifest.json',
  'remote-bundles.json',
]);

/**
 * 先写 staging 目录，再逐文件原子 rename 到输出目录。
 *
 * 保证：单个产物文件不会半写；上一次构建的已知产物不会残留；其它用户文件不删除；
 * rename 失败时尽力把已备份的旧文件恢复，最后清理 staging。
 *
 * 限制：这是**逐文件原子切换**，不是目录级崩溃原子。进程若在多次 rename 之间崩溃，
 * 输出目录可能处于新旧产物混合状态（POSIX 无跨文件原子事务）；需要跨文件一致时
 * 应由上层写入单一版本目录并原子切换指针，当前 CLI 不声称该保证。
 */
async function writeArtifacts(outDir: string, artifacts: Readonly<Record<string, string>>): Promise<readonly string[]> {
  const names = Object.keys(artifacts).sort(compareStrings);
  for (const name of names) {
    const full = resolve(outDir, name);
    const rel = relative(outDir, full);
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel) || basename(name) !== name) {
      throw new Error(`非法产物路径 "${name}"`);
    }
  }
  // staging 与 outDir 同父目录，保证 rename 在同一文件系统内原子完成。
  await mkdir(dirname(outDir), { recursive: true });
  const staging = await mkdtemp(join(dirname(outDir), '.vento-build-'));
  const backupDir = join(staging, '.previous');
  const movedNew: string[] = [];
  const movedOld: string[] = [];
  try {
    await mkdir(backupDir, { recursive: true });
    for (const name of names) {
      const content = artifacts[name];
      if (content !== undefined) await writeFile(join(staging, name), content, 'utf8');
    }
    await mkdir(outDir, { recursive: true });
    // 先备份本次会覆盖或需要清理的旧产物，再切换；失败可回滚。
    const stale = [...new Set([...names, ...KNOWN_ARTIFACT_NAMES])].sort(compareStrings);
    for (const name of stale) {
      const target = join(outDir, name);
      let exists = true;
      try {
        await rename(target, join(backupDir, name));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          exists = false;
        } else {
          throw error;
        }
      }
      if (exists) movedOld.push(name);
    }
    for (const name of names) {
      if (artifacts[name] === undefined) continue;
      await rename(join(staging, name), join(outDir, name));
      movedNew.push(name);
    }
  } catch (error) {
    for (const name of [...movedNew].reverse()) {
      try {
        await rm(join(outDir, name), { force: true });
      } catch {
        // best-effort rollback
      }
    }
    for (const name of movedOld) {
      try {
        await rename(join(backupDir, name), join(outDir, name));
      } catch {
        // best-effort rollback
      }
    }
    throw error;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  return names;
}

interface BuildOutputInfo {
  readonly dir: string;
  readonly written: boolean;
  readonly dryRun: boolean;
  readonly files: readonly string[];
}

function buildResultPayload(plan: PackagePlan, output: BuildOutputInfo): Record<string, unknown> {
  return {
    target: plan.target,
    packages: {
      main: {
        bundles: plan.documents.buildManifest.packages.main.bundles,
        estimatedBytes: plan.budget.mainBytes,
      },
      subpackages: plan.classification.subpackages,
      remote: {
        bundles: plan.documents.buildManifest.packages.remote.bundles,
        estimatedBytes: plan.budget.remoteBytes,
      },
    },
    budget: plan.budget,
    warnings: plan.warnings,
    artifacts: [...output.files],
    output,
  };
}

function humanSummary(plan: PackagePlan, output: BuildOutputInfo): readonly TextLine[] {
  const lines: string[] = [
    `构建目标：${plan.target.targetName}（platform=${plan.target.platform}, channel=${plan.target.channel}）`,
    `估计体积（按声明的 estimatedBytes 估算，非实际文件测量）：主包 ${plan.budget.mainBytes} B，分包合计 ${plan.budget.totalBytes - plan.budget.mainBytes} B，合计 ${plan.budget.totalBytes} B${
      plan.budget.remoteBytes > 0 ? `，远程包（不随包）${plan.budget.remoteBytes} B` : ''
    }`,
  ];
  if (plan.classification.subpackages.length === 0) {
    lines.push('平台分包：无');
  } else {
    lines.push('平台分包：');
    for (const item of plan.classification.subpackages) {
      lines.push(`  - ${item.name} → ${item.root}（${item.estimatedBytes} B${item.independent ? '，独立分包' : ''}）`);
    }
  }
  if (plan.classification.remote.length > 0) {
    lines.push(`远程包（不随包）：${plan.classification.remote.map((bundle) => bundle.id).join(', ')}`);
  }
  if (plan.warnings.length > 0) {
    lines.push('警告：');
    for (const warning of plan.warnings) {
      lines.push(`  - ${warning.code} ${warning.path}: ${warning.message}`);
    }
  }
  if (output.dryRun) {
    lines.push(`dry-run：未写入文件（计划输出到 ${output.dir}）`);
  } else {
    lines.push(`已写入目录：${output.dir}`);
  }
  lines.push(`产物：${output.files.join(', ')}`);
  return lines.map((text) => ({ text }));
}

/** `vento build`：校验目标/渠道，规划分包与预算，生成并写入确定性配置/清单。 */
export async function cmdBuild(args: ParsedArgs, ctx: CommandContext): Promise<CommandOutcome> {
  const command = 'build';
  const selector = selectorFromArgs(args);
  const dryRun = booleanFlag(args, 'dry-run');

  const opened = await openProjectForBuild(ctx);
  if (!opened.ok) {
    return failOutcome(command, opened.errors, exitCodeOfErrors(opened.errors));
  }
  const inputs = readBuildInputs(opened.project);

  let target: ResolvedBuildTarget;
  try {
    target = resolveBuildTarget(inputs.manifest, selector);
  } catch (error) {
    if (isEngineError(error)) {
      return failOutcome(command, [packagerErrorToProjectError(error)], 1);
    }
    throw error;
  }

  // `--out` 是用法层校验：在规划/写盘之前拒绝指向项目根或源目录的路径。
  const outDir = resolveOutputDir(args, ctx, target.targetName);

  let plan: PackagePlan;
  try {
    // targets 的 subpackages 也允许写在旧版 platforms.<target>.subpackages（resolve 已合并）。
    plan = planPackage({ manifest: inputs.manifest, bundles: inputs.bundles, target });
  } catch (error) {
    if (isEngineError(error)) {
      return failOutcome(command, [packagerErrorToProjectError(error)], 1);
    }
    throw error;
  }

  if (!plan.budget.passed) {
    const errors: ProjectError[] = plan.budget.violations.map((violation) =>
      projectError('VALIDATION_FAILED', `${violation.code}: ${violation.message}`, {
        path: violation.path,
        hint: violation.hint,
      }),
    );
    return failOutcome(command, errors, 1);
  }

  const artifactNames = Object.keys(plan.artifacts).sort(compareStrings);
  let written = false;
  if (!dryRun) {
    try {
      await writeArtifacts(outDir, plan.artifacts);
      written = true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return failOutcome(
        command,
        [
          projectError('IO_ERROR', `写入构建产物失败：${message}`, {
            path: '',
            hint: `检查输出目录是否可写：${outDir}`,
          }),
        ],
        1,
      );
    }
  }

  const output: BuildOutputInfo = { dir: outDir, written, dryRun, files: artifactNames };
  const outcome = okOutcome(command, buildResultPayload(plan, output), 0);
  return { ...outcome, human: humanSummary(plan, output) };
}
