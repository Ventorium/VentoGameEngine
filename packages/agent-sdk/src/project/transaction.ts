/**
 * 事务（`docs/architecture/06-agent-api.md` §2.1）。
 *
 * 写时复制 + 原子替换：
 * 1. `beginTransaction()` → 所有修改只写进**内存 overlay**；
 * 2. `commit()` 先对 overlay 里的全部 JSON 做 **canonical 序列化 + Schema 校验**，
 *    **任何一条失败都不产生任何磁盘写入**；
 * 3. 全部通过后，把「数据文件 + 操作快照 + 日志索引 + 裁剪删除」作为**同一个提交计划**
 *    交给 `applyCommitPlan` 一次性落盘（临时文件 + rename，失败整体撤销）；
 * 4. 返回 `OperationResult`（`operationId` + `before` / `after` 摘要 + `changedFiles`）。
 *
 * 「无变化」的操作（例如对已规范化项目执行 `format`）**不写任何字节**，
 * 返回 `ok: true` 且 `operationId === ''`（表示没有产生可回滚的操作记录）。
 */

import type { SchemaRegistry } from '../schema/registry';

import { applyCommitPlan, type CommitDelete, type CommitWrite } from './commit';
import { createStateDigest, digestOfText, type ProjectStateDigest } from './digest';
import { projectError, type ProjectError } from './errors';
import type { ProjectFs } from './fs';
import { OPERATION_LOG_PATH, classifyProjectFile } from './layout';
import {
  appendOperation,
  DEFAULT_OPERATION_LOG_LIMITS,
  formatOperationId,
  lastSequence,
  operationSnapshotPath,
  parseOperationLog,
  serializeOperationLog,
  serializeOperationSnapshot,
  type OperationKind,
  type OperationLogLimits,
  type OperationSnapshotFile,
} from './oplog';
import { ancestorProjectPaths, parentProjectPath, projectPathDepth, sortProjectPaths } from './paths';
import { stringifyProjectJson, validateProjectJson } from './schema-utils';

export type OperationResult =
  | {
      readonly ok: true;
      /** 空串表示无磁盘写入（幂等操作），因此没有可回滚的操作记录。 */
      readonly operationId: string;
      readonly kind: OperationKind;
      readonly changedFiles: readonly string[];
      readonly before: ProjectStateDigest;
      readonly after: ProjectStateDigest;
      readonly warnings: readonly ProjectError[];
      readonly rollbackOf?: string;
    }
  | { readonly ok: false; readonly errors: readonly ProjectError[] };

export interface TransactionOptions {
  readonly fs: ProjectFs;
  readonly registry: SchemaRegistry;
  readonly kind: OperationKind;
  readonly rollbackOf?: string;
  readonly limits?: OperationLogLimits;
  /** 时间戳来源（测试可注入固定值）。 */
  readonly now?: () => string;
}

type StagedEntry =
  | { readonly mode: 'json'; readonly path: string; readonly value: unknown }
  | { readonly mode: 'text'; readonly path: string; readonly text: string }
  | { readonly mode: 'delete'; readonly path: string };

function noopResult(kind: OperationKind, rollbackOf: string | undefined): OperationResult {
  const digest = createStateDigest([]);
  return {
    ok: true,
    operationId: '',
    kind,
    changedFiles: [],
    before: digest,
    after: digest,
    warnings: [],
    ...(rollbackOf === undefined ? {} : { rollbackOf }),
  };
}

export class Transaction {
  private readonly staged = new Map<string, StagedEntry>();
  private readonly directories = new Set<string>();
  private readonly removedDirectories = new Set<string>();
  private aborted = false;
  private committed = false;

  constructor(private readonly options: TransactionOptions) {}

  /** 暂存一个项目 JSON（提交时 canonical 序列化 + Schema 校验）。 */
  writeJson(path: string, value: unknown): void {
    this.assertOpen();
    this.staged.set(path, { mode: 'json', path, value });
  }

  /** 暂存一个纯文本文件（`.gitignore` 等非 JSON 文件）。 */
  writeText(path: string, text: string): void {
    this.assertOpen();
    this.staged.set(path, { mode: 'text', path, text });
  }

  /** 暂存删除一个文件。 */
  deleteFile(path: string): void {
    this.assertOpen();
    this.staged.set(path, { mode: 'delete', path });
  }

  /** 暂存创建目录（空目录也要存在，`init` 的强制目录靠它）。 */
  createDirectory(path: string): void {
    this.assertOpen();
    this.directories.add(path);
  }

  /** 暂存删除目录（提交末尾尝试删除，仅在为空时删除，失败只记 warning）。 */
  removeDirectory(path: string): void {
    this.assertOpen();
    this.removedDirectories.add(path);
  }

  /** 已暂存的文件路径（升序）。 */
  stagedPaths(): readonly string[] {
    return sortProjectPaths([...this.staged.keys()]);
  }

  /** 放弃事务（不产生任何磁盘写入）。 */
  abort(): void {
    this.aborted = true;
    this.staged.clear();
    this.directories.clear();
    this.removedDirectories.clear();
  }

  private assertOpen(): void {
    if (this.aborted || this.committed) {
      throw new Error('transaction 已结束（commit / abort 之后不可继续修改）');
    }
  }

  /** 提交：全部校验通过才落盘。 */
  async commit(): Promise<OperationResult> {
    if (this.aborted) {
      return {
        ok: false,
        errors: [projectError('INTERNAL_ERROR', '事务已 abort，不能再 commit')],
      };
    }
    if (this.committed) {
      return {
        ok: false,
        errors: [projectError('INTERNAL_ERROR', '事务已 commit，不能重复提交')],
      };
    }
    this.committed = true;

    const { fs, registry, kind } = this.options;
    const errors: ProjectError[] = [];

    // ── 1. 序列化 + Schema 校验（内存，零磁盘写入） ──
    const texts = new Map<string, string>();
    for (const entry of this.staged.values()) {
      if (entry.mode === 'text') {
        texts.set(entry.path, entry.text);
        continue;
      }
      if (entry.mode === 'delete') {
        continue;
      }
      const schemaId = classifyProjectFile(entry.path)?.schemaId;
      const serialized = stringifyProjectJson(registry, schemaId, entry.value, entry.path);
      if (!serialized.ok) {
        errors.push(...serialized.errors);
        continue;
      }
      if (schemaId !== undefined) {
        errors.push(...validateProjectJson(registry, schemaId, entry.value, entry.path));
      }
      texts.set(entry.path, serialized.text);
    }
    if (errors.length > 0) {
      return { ok: false, errors };
    }

    // ── 2. 读盘取 before 原文（before 以磁盘为准，保证回滚精确） ──
    const beforeTexts = new Map<string, string | null>();
    for (const path of this.staged.keys()) {
      const read = await fs.readText(path);
      if (read.ok) {
        beforeTexts.set(path, read.text);
      } else if (read.reason === 'NOT_FOUND') {
        beforeTexts.set(path, null);
      } else {
        errors.push(projectError('IO_ERROR', `读取改动前状态失败：${read.message}`, { path }));
      }
    }
    if (errors.length > 0) {
      return { ok: false, errors };
    }

    // ── 3. 计算实际改动（内容未变的文件不写盘） ──
    const fileChanges: OperationSnapshotFile[] = [];
    for (const [path, after] of texts) {
      const before = beforeTexts.get(path) ?? null;
      if (before !== after) {
        fileChanges.push({ path, before, after });
      }
    }
    for (const entry of this.staged.values()) {
      if (entry.mode !== 'delete') {
        continue;
      }
      const before = beforeTexts.get(entry.path) ?? null;
      if (before !== null) {
        fileChanges.push({ path: entry.path, before, after: null });
      }
    }

    // ── 4. 计算需要新建的目录 ──
    const directoryCandidates = new Set<string>(this.directories);
    for (const change of fileChanges) {
      if (change.after !== null) {
        directoryCandidates.add(parentProjectPath(change.path));
      }
    }
    const createdDirectories: string[] = [];
    const seenDirectories = new Set<string>();
    const orderedCandidates = [...directoryCandidates].sort((a, b) => projectPathDepth(a) - projectPathDepth(b));
    for (const directory of orderedCandidates) {
      for (const ancestor of ancestorProjectPaths(directory)) {
        if (ancestor === '' || seenDirectories.has(ancestor)) {
          continue;
        }
        seenDirectories.add(ancestor);
        if (!(await fs.exists(ancestor))) {
          createdDirectories.push(ancestor);
        }
      }
    }

    if (fileChanges.length === 0 && createdDirectories.length === 0 && this.removedDirectories.size === 0) {
      return noopResult(kind, this.options.rollbackOf);
    }

    // ── 5. 操作日志：快照 + 索引（含裁剪） ──
    const logRead = await fs.readText(OPERATION_LOG_PATH);
    if (!logRead.ok && logRead.reason === 'IO_ERROR') {
      return {
        ok: false,
        errors: [projectError('IO_ERROR', `读取操作日志失败：${logRead.message}`, { path: OPERATION_LOG_PATH })],
      };
    }
    const parsedLog = parseOperationLog(logRead.ok ? logRead.text : undefined);
    if (!parsedLog.ok) {
      return { ok: false, errors: parsedLog.errors };
    }

    const seq = lastSequence(parsedLog.document) + 1;
    const operationId = formatOperationId(seq);
    const createdAt = (this.options.now ?? ((): string => new Date().toISOString()))();
    const snapshotPath = operationSnapshotPath(operationId);
    const snapshot = {
      version: 1 as const,
      operationId,
      kind,
      createdAt,
      ...(this.options.rollbackOf === undefined ? {} : { rollbackOf: this.options.rollbackOf }),
      files: fileChanges,
      createdDirectories: sortProjectPaths(createdDirectories),
    };
    const snapshotText = serializeOperationSnapshot(snapshot);
    const before = createStateDigest(fileChanges.map((change) => digestOfText(change.path, change.before)));
    const after = createStateDigest(fileChanges.map((change) => digestOfText(change.path, change.after)));

    const appended = appendOperation(
      parsedLog.document,
      {
        operationId,
        seq,
        kind,
        createdAt,
        changedFiles: sortProjectPaths(fileChanges.map((change) => change.path)),
        before,
        after,
        snapshot: snapshotPath,
        snapshotBytes: snapshotText.length,
        ...(this.options.rollbackOf === undefined ? {} : { rollbackOf: this.options.rollbackOf }),
      },
      this.options.limits ?? DEFAULT_OPERATION_LOG_LIMITS,
    );

    // ── 6. 组装提交计划（顺序固定：快照 → 数据 → 索引 → 裁剪删除） ──
    const writes: CommitWrite[] = [
      { path: snapshotPath, text: snapshotText, before: null },
      ...fileChanges
        .filter((change) => change.after !== null)
        .map((change) => ({ path: change.path, text: change.after as string, before: change.before })),
      { path: OPERATION_LOG_PATH, text: serializeOperationLog(appended.document), before: logRead.ok ? logRead.text : null },
    ];
    const deletes: CommitDelete[] = [
      ...fileChanges
        .filter((change) => change.after === null)
        .map((change) => ({ path: change.path, before: change.before })),
      ...appended.prunedSnapshots.map((path) => ({ path, before: null })),
    ];

    const outcome = await applyCommitPlan(fs, {
      operationId,
      writes,
      deletes,
      // 日志自身的目录（`.vento/oplog/`）不属于项目数据，不记进快照，回滚时也不删除。
      directories: sortProjectPaths([
        ...directoryCandidates,
        parentProjectPath(snapshotPath),
        parentProjectPath(OPERATION_LOG_PATH),
      ]),
      removeDirectories: sortProjectPaths([...this.removedDirectories]),
    });
    if (!outcome.ok) {
      return { ok: false, errors: outcome.errors };
    }

    return {
      ok: true,
      operationId,
      kind,
      changedFiles: sortProjectPaths(fileChanges.map((change) => change.path)),
      before,
      after,
      warnings: outcome.warnings,
      ...(this.options.rollbackOf === undefined ? {} : { rollbackOf: this.options.rollbackOf }),
    };
  }
}
