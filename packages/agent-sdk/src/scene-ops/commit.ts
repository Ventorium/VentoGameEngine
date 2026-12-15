/**
 * 提交辅助：把暂存好的场景改动交给 C1 的事务，并刷新 Project 内存模型。
 *
 * 硬约束（06 §2.1、AGENTS.md 红线 15）：
 * - **所有写操作必须走 `Project.beginTransaction()` + `Transaction.writeJson`**，
 *   由事务统一做 canonical 序列化 + Schema 校验 + 原子提交 + 操作日志；
 * - 校验失败不产生任何磁盘写入；
 * - 提交成功后 `project.reload()` 刷新模型，重载失败只进 `warnings`（数据已落盘，不能谎报失败）。
 */

import { Project, type OperationResult, type Transaction } from '../project';

/** 提交事务并刷新模型。 */
export async function commitAndRefresh(project: Project, transaction: Transaction): Promise<OperationResult> {
  const result = await transaction.commit();
  if (!result.ok) {
    return result;
  }
  const reloadErrors = await project.reload();
  if (reloadErrors.length === 0) {
    return result;
  }
  return { ...result, warnings: [...result.warnings, ...reloadErrors] };
}
