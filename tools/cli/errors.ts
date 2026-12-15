/**
 * CLI 的错误模型与退出码（`docs/architecture/06-agent-api.md` §2.2 / §4）。
 *
 * 硬约束：
 * - **不另发明错误码**：所有结构化错误都是 agent-sdk 的 `ProjectError`
 *   （`{ code, path, pointer, message, hint? }`）；
 * - **退出码语义固定**：`0` 成功 / `1` 校验或操作失败 / `2` 用法错误 / `3` 内部错误；
 * - 用法错误（未知命令、缺参数、参数非法）也用 `ProjectError` 形状承载，
 *   code 取 `VALIDATION_FAILED`（参数非法）/ `CAPABILITY_UNAVAILABLE`（本波未实现的命令），
 *   `path` / `pointer` 为空串（与具体文件、数据位置无关）。
 */

import { projectError, type ProjectError } from '../../packages/agent-sdk/src/index';

/** 退出码（06 §4）。 */
export type ExitCode = 0 | 1 | 2 | 3;

/** 用法错误（退出码 2）。 */
export class UsageError extends Error {
  readonly errors: readonly ProjectError[];

  constructor(message: string, hint?: string) {
    super(message);
    this.name = 'UsageError';
    this.errors = [
      projectError('VALIDATION_FAILED', message, {
        path: '',
        pointer: '',
        ...(hint === undefined ? {} : { hint }),
      }),
    ];
  }
}

/** 本波未实现的命令（退出码 2，`CAPABILITY_UNAVAILABLE`）。 */
export class UnimplementedError extends Error {
  readonly errors: readonly ProjectError[];

  constructor(command: string, reason: string) {
    super(`命令 "${command}" 在本版本未实现`);
    this.name = 'UnimplementedError';
    this.errors = [
      projectError('CAPABILITY_UNAVAILABLE', `命令 "${command}" 在本版本未实现`, {
        path: '',
        pointer: '',
        hint: reason,
      }),
    ];
  }
}

/** 内部错误（退出码 3）。 */
export function internalErrors(error: unknown): readonly ProjectError[] {
  const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return [
    projectError('INTERNAL_ERROR', `CLI 内部错误：${text}`, {
      path: '',
      pointer: '',
      hint: '这是工具链缺陷（不是项目数据问题）；请附完整命令行与 stderr 上报',
    }),
  ];
}

/**
 * 错误渲染所需的最小形状。
 *
 * `ProjectError`（agent-sdk）与 `ValidationIssue`（Validator）都满足它；
 * 输出层只认这个结构，避免把某个包的具体类型泄漏进 CLI 输出层。
 */
export interface ErrorLike {
  readonly code: string;
  readonly path: string;
  readonly pointer: string;
  readonly message: string;
  readonly hint?: string;
}

/** 失败结果的退出码：含 `INTERNAL_ERROR` → 3，否则 1。 */
export function exitCodeOfErrors(errors: readonly ErrorLike[]): ExitCode {
  return errors.some((error) => error.code === 'INTERNAL_ERROR') ? 3 : 1;
}

/** 把一条结构化错误渲染成人类可读的多行文本（含路径、原因、修复提示）。 */
export function renderError(error: ErrorLike): readonly string[] {
  const location = [error.path === '' ? '' : error.path, error.pointer === '' ? '' : error.pointer]
    .filter((part) => part !== '')
    .join(' ');
  const lines = [`error  ${error.code}${location === '' ? '' : `  ${location}`}`, `       ${error.message}`];
  if (error.hint !== undefined && error.hint !== '') {
    lines.push(`       hint: ${error.hint}`);
  }
  return lines;
}
