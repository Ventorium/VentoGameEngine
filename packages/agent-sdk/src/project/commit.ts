/**
 * 多文件提交（原子替换 + 失败回滚）。
 *
 * 方案：**全部临时文件先落盘 → 依次 rename → 任一步失败即整体撤销**。
 *
 * 1. 创建缺失的父目录（记录本次新建的目录）；
 * 2. 把每个待写文件写成同目录下的 `<path>.vento-tmp-<operationId>`；
 * 3. 逐个 `rename` 到最终路径（POSIX 上 rename 是原子的，且覆盖旧文件）；
 * 4. 逐个删除待删文件；
 * 5. 任何一步失败：撤销已 rename 的文件（恢复 before 原文或删除新建文件）、
 *    恢复已删除的文件、清理全部临时文件、删除本次新建的空目录，然后返回 `IO_ERROR`。
 *
 * 残留风险（必须写进报告）：
 * - **进程在 rename 序列中途崩溃**（kill -9 / 断电）会留下「部分文件已替换」的中间态。
 *   POSIX 没有跨文件原子事务，这是所有「临时文件 + rename」方案的固有限制。
 *   缓解：提交顺序固定为「快照 → 数据文件 → 日志索引 → 裁剪删除」，崩溃后快照文件通常已在，
 *   可据此手工恢复；本切片不实现崩溃日志重放（`recover`），列为已知问题。
 * - 撤销阶段本身失败（例如磁盘写保护）会留下残留；此时返回的 `IO_ERROR` 会列出失败路径，
 *   临时文件不会泄漏到项目数据（它们带 `.vento-tmp-` 标记，不被任何发现逻辑识别）。
 */

import { projectError, type ProjectError } from './errors';
import type { ProjectFs } from './fs';
import { TEMP_FILE_MARKER } from './layout';
import { ancestorProjectPaths, projectPathDepth, sortProjectPaths } from './paths';

export interface CommitWrite {
  readonly path: string;
  readonly text: string;
  /** 提交前原文；`null` 表示文件此前不存在（撤销时删除）。 */
  readonly before: string | null;
}

export interface CommitDelete {
  readonly path: string;
  /** 删除前原文；`null` 表示文件本就不存在。 */
  readonly before: string | null;
}

export interface CommitPlan {
  readonly operationId: string;
  readonly writes: readonly CommitWrite[];
  readonly deletes: readonly CommitDelete[];
  /** 需要确保存在的目录（缺失则创建，失败时回滚删除）。 */
  readonly directories: readonly string[];
  /** 提交末尾尝试删除的目录（仅在为空时删除，失败不算错误）。 */
  readonly removeDirectories: readonly string[];
}

export type CommitOutcome =
  | { readonly ok: true; readonly warnings: readonly ProjectError[] }
  | { readonly ok: false; readonly errors: readonly ProjectError[] };

function tempPathFor(path: string, operationId: string): string {
  return `${path}${TEMP_FILE_MARKER}${operationId}`;
}

async function ensureDirectories(
  fs: ProjectFs,
  directories: readonly string[],
  created: string[],
): Promise<ProjectError | undefined> {
  const ordered = sortProjectPaths([...new Set(directories)]).sort(
    (a, b) => projectPathDepth(a) - projectPathDepth(b),
  );
  for (const directory of ordered) {
    if (directory === '') {
      continue;
    }
    for (const ancestor of ancestorProjectPaths(directory)) {
      if (await fs.exists(ancestor)) {
        continue;
      }
      const result = await fs.mkdir(ancestor);
      if (!result.ok) {
        return projectError('IO_ERROR', `创建目录失败：${result.message}`, {
          path: ancestor,
          hint: '检查项目目录的写权限',
        });
      }
      created.push(ancestor);
    }
  }
  return undefined;
}

/** 执行提交计划；失败时整体撤销并返回结构化错误（磁盘回到提交前状态）。 */
export async function applyCommitPlan(fs: ProjectFs, plan: CommitPlan): Promise<CommitOutcome> {
  const createdDirectories: string[] = [];
  const written: CommitWrite[] = [];
  const removed: CommitDelete[] = [];
  const temps: string[] = [];
  const warnings: ProjectError[] = [];

  const undo = async (): Promise<void> => {
    for (const write of [...written].reverse()) {
      if (write.before === null) {
        await fs.removeFile(write.path);
      } else {
        await fs.writeTextAtomic(write.path, write.before);
      }
    }
    for (const remove of [...removed].reverse()) {
      if (remove.before !== null) {
        await fs.writeTextAtomic(remove.path, remove.before);
      }
    }
    for (const temp of temps) {
      await fs.removeFile(temp);
    }
    for (const directory of [...createdDirectories].reverse()) {
      await fs.removeDirectoryIfEmpty(directory);
    }
  };

  const directoryError = await ensureDirectories(fs, plan.directories, createdDirectories);
  if (directoryError !== undefined) {
    await undo();
    return { ok: false, errors: [directoryError] };
  }

  for (const write of plan.writes) {
    const temp = tempPathFor(write.path, plan.operationId);
    const result = await fs.writeText(temp, write.text);
    if (!result.ok) {
      await undo();
      return {
        ok: false,
        errors: [
          projectError('IO_ERROR', `写入临时文件失败：${result.message}`, {
            path: write.path,
            hint: '校验已全部通过，失败发生在落盘阶段；磁盘未发生任何改动',
          }),
        ],
      };
    }
    temps.push(temp);
  }

  for (const write of plan.writes) {
    const temp = tempPathFor(write.path, plan.operationId);
    const result = await fs.rename(temp, write.path);
    if (!result.ok) {
      await undo();
      return {
        ok: false,
        errors: [
          projectError('IO_ERROR', `原子替换失败：${result.message}`, {
            path: write.path,
            hint: '已撤销本次操作的全部改动；请检查磁盘空间与文件权限后重试',
          }),
        ],
      };
    }
    temps.push(temp);
    written.push(write);
  }

  for (const remove of plan.deletes) {
    const result = await fs.removeFile(remove.path);
    if (!result.ok) {
      await undo();
      return {
        ok: false,
        errors: [projectError('IO_ERROR', `删除文件失败：${result.message}`, { path: remove.path })],
      };
    }
    removed.push(remove);
  }

  const removeOrder = [...plan.removeDirectories].sort((a, b) => projectPathDepth(b) - projectPathDepth(a));
  for (const directory of removeOrder) {
    const result = await fs.removeDirectoryIfEmpty(directory);
    if (!result.ok) {
      warnings.push(
        projectError('IO_ERROR', `目录未删除（可能非空）：${result.message}`, {
          path: directory,
          hint: '回滚只删除空目录；目录中仍有后续操作产生的文件时保留',
        }),
      );
    }
  }

  return { ok: true, warnings };
}
