/**
 * CLI 命令的共享上下文与结果模型。
 *
 * 所有命令 handler 都返回 `CommandOutcome`（机器可读 envelope + 人类可读文本行），
 * 由 `main.ts` 统一按 `--json` 选择输出通道。handler 内部不直接碰 stdout。
 */

import type { ParsedArgs } from './args';
import { exitCodeOfErrors, type ErrorLike, type ExitCode } from './errors';
import {
  failureEnvelope,
  prettyLines,
  successEnvelope,
  type CommandResult,
  type JsonEnvelope,
  type TextLine,
} from './output';
import { openProjectSession, type ProjectSession } from '../shared/session';

/** 命令执行上下文（由 main 从全局参数解析得到）。 */
export interface CommandContext {
  /** 项目根绝对路径（`init` 是 --dir，其他命令是 --project；缺省 cwd）。 */
  readonly root: string;
  /** specs/ 目录；缺省用仓库内置。 */
  readonly specsDir: string | undefined;
}

/** 单个命令的执行结果。 */
export interface CommandOutcome {
  readonly exitCode: ExitCode;
  readonly envelope: JsonEnvelope;
  readonly human: readonly TextLine[];
}

/** 命令处理函数。 */
export type CommandHandler = (args: ParsedArgs, ctx: CommandContext) => Promise<CommandOutcome>;

/** 成功结果。 */
export function okOutcome(command: string, result: CommandResult, exitCode: ExitCode = 0): CommandOutcome {
  return {
    exitCode,
    envelope: successEnvelope(command, result, exitCode),
    human: prettyLines(result),
  };
}

/** 失败结果。 */
export function failOutcome(command: string, errors: readonly ErrorLike[], exitCode: ExitCode): CommandOutcome {
  return {
    exitCode,
    envelope: failureEnvelope(command, errors, exitCode),
    human: [
      { text: `命令 "${command}" 失败（退出码 ${exitCode}）：`, stderr: true },
      ...errors.flatMap((error) => {
        const location = [error.path, error.pointer].filter((part) => part !== '').join(' ');
        const lines = [`  ${error.code}${location === '' ? '' : `  ${location}`}`, `    ${error.message}`];
        if (error.hint !== undefined && error.hint !== '') {
          lines.push(`    hint: ${error.hint}`);
        }
        return lines.map((text): TextLine => ({ text, stderr: true }));
      }),
    ],
  };
}

/** 会话获取结果：成功携带会话，失败携带可直接返回的 outcome。 */
export type SessionResult =
  | { readonly ok: true; readonly session: ProjectSession }
  | { readonly ok: false; readonly outcome: CommandOutcome };

/** 打开项目会话；失败时转成适合返回的 outcome（不抛异常）。 */
export async function getSession(ctx: CommandContext, command: string): Promise<SessionResult> {
  const opened = await openProjectSession(ctx.root, ctx.specsDir === undefined ? {} : { specsDir: ctx.specsDir });
  if (!opened.ok) {
    return {
      ok: false,
      outcome: failOutcome(command, opened.errors, exitCodeOfErrors(opened.errors)),
    };
  }
  return { ok: true, session: opened.session };
}
