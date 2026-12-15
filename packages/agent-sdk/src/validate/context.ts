/**
 * 校验上下文：各检查函数共享的只读输入 + 收集器。
 *
 * 每个检查函数都是「读 context → 往 `issues` / `stats` / `skipped` 里写」的独立单元，
 * 便于单独测试与未来扩展（新增检查项 = 新增一个函数 + 在 `CHECKS` 里登记）。
 */

import type { ProjectFs } from '../project/fs';
import type { SchemaRegistry } from '../schema/registry';

import type { CheckId } from './checks';
import { IssueCollector, StatsAccumulator } from './issues';
import type { ProjectSnapshot } from './snapshot';
import type { SkippedCheck, ValidateProjectOptions } from './types';

export class ValidationContext {
  readonly issues = new IssueCollector();
  readonly stats = new StatsAccumulator();
  private readonly skippedChecks: SkippedCheck[] = [];

  constructor(
    readonly fs: ProjectFs,
    readonly registry: SchemaRegistry | undefined,
    readonly snapshot: ProjectSnapshot,
    readonly options: ValidateProjectOptions,
  ) {}

  /** 登记一项**显式跳过**的检查（同 id 只登记一次）。 */
  skip(check: CheckId, reason: string): void {
    if (this.skippedChecks.some((item) => item.check === check)) {
      return;
    }
    this.skippedChecks.push({ check, reason });
  }

  skipped(): readonly SkippedCheck[] {
    return this.skippedChecks;
  }
}

/** 检查函数签名。 */
export type CheckFunction = (context: ValidationContext) => void | Promise<void>;
