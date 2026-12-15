/**
 * CLI 输出层：`--json` 下 stdout 只输出**单个 JSON 对象**，人类可读模式输出简洁文本。
 *
 * 硬约束：
 * - stdout 是数据通道，日志/诊断只能进 stderr（本 CLI 的 stderr 只在异常兜底时使用）；
 * - `--json` 下同一命令永远输出**同构的字段集合**，便于 AI 稳定解析：
 *   `{ command, ok, exitCode, result?, errors? }`；
 * - 错误结构直接复用 agent-sdk 的 `ProjectError` / Validator 的 `ValidationIssue`，
 *   不另发明一套（06 §2.2）。
 */

import { renderError, type ErrorLike, type ExitCode } from './errors';

/** 命令输出载荷（`--json` 下挂到 `result` 字段）。 */
export type CommandResult = unknown;

/** 单个命令的完整输出（机器可读形态）。 */
export interface JsonEnvelope {
  readonly command: string;
  readonly ok: boolean;
  readonly exitCode: ExitCode;
  /** 成功时的结果；失败时省略。 */
  readonly result?: CommandResult;
  /** 失败时的结构化错误列表；成功时省略。 */
  readonly errors?: readonly ErrorLike[];
}

/** 人类可读模式的一行输出（可带前缀缩进）。 */
export interface TextLine {
  readonly text: string;
  /** 为 true 时写到 stderr，否则写到 stdout。 */
  readonly stderr?: boolean;
}

/** 成功输出。 */
export function successEnvelope(command: string, result: CommandResult, exitCode: ExitCode = 0): JsonEnvelope {
  return { command, ok: true, exitCode, result };
}

/** 失败输出。 */
export function failureEnvelope(command: string, errors: readonly ErrorLike[], exitCode: ExitCode): JsonEnvelope {
  return { command, ok: false, exitCode, errors };
}

/**
 * 把输出载荷写向正确的通道。
 *
 * `--json`：stdout 单行 JSON（末尾一个换行），stderr 保持干净；
 * 人类模式：逐行输出，`TextLine.stderr` 为真的行走 stderr。
 */
export function emit(json: boolean, envelope: JsonEnvelope, humanLines: readonly TextLine[]): void {
  if (json) {
    process.stdout.write(`${JSON.stringify(envelope)}\n`);
    return;
  }
  for (const line of humanLines) {
    const stream = line.stderr === true ? process.stderr : process.stdout;
    stream.write(`${line.text}\n`);
  }
}

/** 把一组结构化错误渲染成人类可读文本行（走 stderr）。 */
export function errorLines(errors: readonly ErrorLike[]): readonly TextLine[] {
  const lines: TextLine[] = [];
  for (const error of errors) {
    for (const text of renderError(error)) {
      lines.push({ text, stderr: true });
    }
  }
  return lines;
}

/** 把任意 JSON 值渲染成人类可读的多行文本（`JSON.stringify` 缩进 2）。 */
export function prettyLines(value: unknown): readonly TextLine[] {
  return JSON.stringify(value, null, 2)
    .split('\n')
    .map((text) => ({ text }));
}
