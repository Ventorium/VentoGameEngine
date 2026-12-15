/**
 * 统一 issue 构造与收集（Validator 内部）。
 *
 * 排序规则固定（`path` → `pointer` → `code` → `check` → `line` → `column` → `message`），
 * 保证同一项目两次校验的输出逐字节一致，便于 diff 与断言。
 */

import type { ProjectError, ProjectErrorCode } from '../project/errors';

import type { CheckId } from './checks';
import type { ValidationIssue, ValidationSeverity } from './types';

export interface IssueInput {
  readonly path?: string;
  readonly pointer?: string;
  readonly hint?: string;
  readonly line?: number;
  readonly column?: number;
}

/** 构造一条 issue（字段顺序稳定；`undefined` 字段直接省略）。 */
export function makeIssue(
  check: CheckId,
  severity: ValidationSeverity,
  code: ProjectErrorCode,
  message: string,
  input: IssueInput = {},
): ValidationIssue {
  return {
    code,
    check,
    severity,
    path: input.path ?? '',
    pointer: input.pointer ?? '',
    message,
    ...(input.hint === undefined ? {} : { hint: input.hint }),
    ...(input.line === undefined ? {} : { line: input.line }),
    ...(input.column === undefined ? {} : { column: input.column }),
  };
}

/** 把 C1 的 `ProjectError` 映射成 `ValidationIssue`（保留 path / pointer / hint）。 */
export function fromProjectError(
  check: CheckId,
  severity: ValidationSeverity,
  error: ProjectError,
  extra: { readonly line?: number; readonly column?: number } = {},
): ValidationIssue {
  return makeIssue(check, severity, error.code, error.message, {
    path: error.path,
    pointer: error.pointer,
    ...(error.hint === undefined ? {} : { hint: error.hint }),
    ...(extra.line === undefined ? {} : { line: extra.line }),
    ...(extra.column === undefined ? {} : { column: extra.column }),
  });
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** 稳定排序。 */
export function sortIssues(issues: readonly ValidationIssue[]): ValidationIssue[] {
  return [...issues].sort((a, b) => {
    return (
      compareText(a.path, b.path) ||
      compareText(a.pointer, b.pointer) ||
      compareText(a.code, b.code) ||
      compareText(a.check, b.check) ||
      (a.line ?? 0) - (b.line ?? 0) ||
      (a.column ?? 0) - (b.column ?? 0) ||
      compareText(a.message, b.message)
    );
  });
}

/** 收集器：各检查函数只管往里加，不关心最终顺序与分组。 */
export class IssueCollector {
  private readonly items: ValidationIssue[] = [];

  add(issue: ValidationIssue): void {
    this.items.push(issue);
  }

  error(check: CheckId, code: ProjectErrorCode, message: string, input: IssueInput = {}): void {
    this.items.push(makeIssue(check, 'error', code, message, input));
  }

  warning(check: CheckId, code: ProjectErrorCode, message: string, input: IssueInput = {}): void {
    this.items.push(makeIssue(check, 'warning', code, message, input));
  }

  fromProjectError(
    check: CheckId,
    severity: ValidationSeverity,
    error: ProjectError,
    extra: { readonly line?: number; readonly column?: number } = {},
  ): void {
    this.items.push(fromProjectError(check, severity, error, extra));
  }

  /** 追加一批（保持原顺序）。 */
  addAll(issues: readonly ValidationIssue[]): void {
    for (const issue of issues) {
      this.items.push(issue);
    }
  }

  all(): readonly ValidationIssue[] {
    return this.items;
  }
}

/** 统计累加器（各检查函数写入，`validateProject` 最后快照成不可变对象）。 */
export class StatsAccumulator {
  filesScanned = 0;
  dataFiles = 0;
  scenes = 0;
  entities = 0;
  componentInstances = 0;
  references = 0;
  scripts = 0;
  uidEntries = 0;
}
