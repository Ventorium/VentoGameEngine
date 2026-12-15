/**
 * 项目级 CLI 命令：init / inspect / validate / get-schema / fmt / fix-refs / rollback / log。
 *
 * 全部走 agent-sdk 的 Project API；CLI 不自己读写项目文件、不做场景操作。
 */

import {
  NodeProjectFs,
  OPERATION_LOG_PATH,
  Project,
  SCHEMA_KINDS,
  parseOperationLog,
  projectError,
  validateProject,
  type OperationResult,
} from '../../packages/agent-sdk/src/index';

import { booleanFlag, flagValue, requireFlag, requireNonNegativeInteger, requirePositional } from './args';
import { exitCodeOfErrors, type ErrorLike } from './errors';
import { loadRegistry } from '../shared/session';
import { failOutcome, getSession, okOutcome, type CommandContext, type CommandOutcome, type SessionResult } from './context';
import type { ParsedArgs } from './args';

/** `vento init`：在空目录生成合法项目骨架。 */
export async function cmdInit(args: ParsedArgs, ctx: CommandContext): Promise<CommandOutcome> {
  const command = 'init';
  const id = requireFlag(args, command, 'id');
  const name = requireFlag(args, command, 'name');
  const force = booleanFlag(args, 'force');
  const specsDir = ctx.specsDir;

  const fs = new NodeProjectFs(ctx.root);
  const result: OperationResult = await Project.init(fs, {
    id,
    name,
    allowNonEmpty: force,
    ...(specsDir === undefined ? {} : { specsDir }),
  });
  return operationOutcome(command, result);
}

/** `vento inspect`：输出机器可读的项目摘要。 */
export async function cmdInspect(_args: ParsedArgs, ctx: CommandContext): Promise<CommandOutcome> {
  const command = 'inspect';
  const session = await sessionOrOutcome(ctx, command);
  if (!session.ok) {
    return session.outcome;
  }
  const summary = await session.session.project.inspect();
  return okOutcome(command, summary);
}

/** `vento validate`：跑完全部检查并原样透出 skipped。 */
export async function cmdValidate(args: ParsedArgs, ctx: CommandContext): Promise<CommandOutcome> {
  const command = 'validate';
  const session = await sessionOrOutcome(ctx, command);
  if (!session.ok) {
    return session.outcome;
  }
  const bundleBudgetArg = flagValue(args, 'bundle-budget');
  const bundleBudgetBytes = bundleBudgetArg === undefined ? undefined : requireNonNegativeInteger(args, command, 'bundle-budget');
  const includeScriptWarnings = booleanFlag(args, 'include-script-warnings');

  const result = await validateProject(session.session.fs, {
    registry: session.session.registry,
    projectRoot: session.session.root,
    componentCatalog: session.session.catalog,
    componentIssues: session.session.componentIssues,
    includeScriptWarnings,
    ...(bundleBudgetBytes === undefined ? {} : { bundleBudgetBytes }),
  });
  return okOutcome(command, result, result.ok ? 0 : 1);
}

/** `vento get-schema <kind> [name]`：输出 JSON Schema 文档（不要求项目已打开）。 */
export async function cmdGetSchema(args: ParsedArgs, ctx: CommandContext): Promise<CommandOutcome> {
  const command = 'get-schema';
  const kind = requirePositional(args, command, 0);
  const name = args.positionals[1];
  if (!SCHEMA_KINDS.includes(kind)) {
    return failOutcome(
      command,
      [
        projectError('VALIDATION_FAILED', `未知的 Schema kind "${kind}"`, {
          path: '',
          hint: `可选值：${SCHEMA_KINDS.join(' / ')}`,
        }),
      ],
      1,
    );
  }
  try {
    const registry = await loadRegistry(ctx.specsDir);
    const schemaId = name === undefined ? `${kind}.schema.json` : `${name}.schema.json`;
    if (!registry.has(schemaId)) {
      return failOutcome(
        command,
        [
          projectError('VALIDATION_FAILED', `未注册的 Schema "${schemaId}"`, {
            path: '',
            hint: `已注册：${registry.listIds().join(' ') || '(空)'}`,
          }),
        ],
        1,
      );
    }
    return okOutcome(command, { schemaId, document: registry.getDocument(schemaId) });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return failOutcome(
      command,
      [projectError('INTERNAL_ERROR', `加载 specs 失败：${reason}`, { path: '', hint: '用 --specs 指定仓库内 specs/ 目录' })],
      3,
    );
  }
}

/** `vento fmt`：规范化全部项目 JSON（已是 canonical 的文件不写盘）。 */
export async function cmdFormat(_args: ParsedArgs, ctx: CommandContext): Promise<CommandOutcome> {
  const command = 'fmt';
  const session = await sessionOrOutcome(ctx, command);
  if (!session.ok) {
    return session.outcome;
  }
  return operationOutcome(command, await session.session.project.format());
}

/** `vento fix-refs`：以 UID 为准修复所有 path 引用。 */
export async function cmdFixRefs(_args: ParsedArgs, ctx: CommandContext): Promise<CommandOutcome> {
  const command = 'fix-refs';
  const session = await sessionOrOutcome(ctx, command);
  if (!session.ok) {
    return session.outcome;
  }
  return operationOutcome(command, await session.session.project.fixRefs());
}

/** `vento rollback <operationId>`：回滚到某次写操作之前的状态。 */
export async function cmdRollback(args: ParsedArgs, ctx: CommandContext): Promise<CommandOutcome> {
  const command = 'rollback';
  const operationId = requirePositional(args, command, 0);
  const session = await sessionOrOutcome(ctx, command);
  if (!session.ok) {
    return session.outcome;
  }
  return operationOutcome(command, await session.session.project.rollback(operationId));
}

/** `vento log`：列出操作日志（operationId / kind / changedFiles）。 */
export async function cmdLog(_args: ParsedArgs, ctx: CommandContext): Promise<CommandOutcome> {
  const command = 'log';
  const session = await sessionOrOutcome(ctx, command);
  if (!session.ok) {
    return session.outcome;
  }
  const read = await session.session.fs.readText(OPERATION_LOG_PATH);
  if (!read.ok && read.reason === 'NOT_FOUND') {
    return okOutcome(command, { path: OPERATION_LOG_PATH, entries: [] });
  }
  if (!read.ok) {
    const errors: ErrorLike[] = [
      projectError('IO_ERROR', `读取操作日志失败：${read.message}`, {
        path: OPERATION_LOG_PATH,
        hint: '检查 .vento/ 目录权限',
      }),
    ];
    return failOutcome(command, errors, exitCodeOfErrors(errors));
  }
  const parsed = parseOperationLog(read.text);
  if (!parsed.ok) {
    return failOutcome(command, parsed.errors, exitCodeOfErrors(parsed.errors));
  }
  const entries = parsed.document.entries.map((entry) => ({
    operationId: entry.operationId,
    seq: entry.seq,
    kind: entry.kind,
    createdAt: entry.createdAt,
    changedFiles: entry.changedFiles,
    ...(entry.rollbackOf === undefined ? {} : { rollbackOf: entry.rollbackOf }),
  }));
  return okOutcome(command, { path: OPERATION_LOG_PATH, entries });
}

/** 把 `OperationResult` 映射为命令输出。 */
function operationOutcome(command: string, result: OperationResult): CommandOutcome {
  if (!result.ok) {
    return failOutcome(command, result.errors, exitCodeOfErrors(result.errors));
  }
  return okOutcome(command, {
    ok: true,
    operationId: result.operationId,
    kind: result.kind,
    changedFiles: result.changedFiles,
    before: result.before,
    after: result.after,
    ...(result.rollbackOf === undefined ? {} : { rollbackOf: result.rollbackOf }),
    ...(result.warnings.length === 0 ? {} : { warnings: result.warnings }),
  });
}

async function sessionOrOutcome(ctx: CommandContext, command: string): Promise<SessionResult> {
  return getSession(ctx, command);
}
