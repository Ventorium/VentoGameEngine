/**
 * 操作日志（`docs/architecture/06-agent-api.md` §2.1）。
 *
 * 落盘形态（全部在 `.vento/` 下，经 `canonicalStringify` 写出）：
 * - `.vento/oplog.json`      索引：`{ version, entries: [{ operationId, seq, kind, createdAt,
 *                            changedFiles, before, after, snapshot, snapshotBytes, rollbackOf? }] }`
 * - `.vento/oplog/<operationId>.json`  快照：改动文件的 **before / after 原文** + 本次新建的目录，
 *                            `rollback(operationId)` 据此逐字节恢复。
 *
 * 为什么这样切分：索引小、可快速列操作；快照按操作分文件，裁剪时直接删文件，
 * 不需要重写历史（避免「裁剪日志本身也要进事务」的递归）。
 *
 * 版本管理决策：`.vento/uids.json` **纳入**版本管理（09 §4），
 * 操作日志**不纳入** —— 它包含改动文件的完整前后原文，体积大、每次操作都变、
 * 且是机器本地状态，纳入版本管理会污染 diff。`init` 因此生成 `.vento/.gitignore`。
 */

import { canonicalStringify, parseJsonStrict } from '../json';

import type { ProjectStateDigest } from './digest';
import { projectError, type ProjectError } from './errors';
import { OPERATION_LOG_PATH, OPERATION_SNAPSHOT_DIRECTORY } from './layout';

export type OperationKind =
  | 'init'
  | 'format'
  | 'fix-refs'
  | 'rollback'
  /** 未分类的通用事务（兜底；具体操作应优先用下面的细分 kind） */
  | 'transaction'
  | 'scene.create'
  | 'scene.update'
  | 'entity.add'
  | 'entity.remove'
  | 'entity.update'
  | 'component.add'
  | 'component.update'
  | 'component.remove';

export interface OperationSnapshotFile {
  readonly path: string;
  /** 操作前原文；`null` 表示操作前文件不存在。 */
  readonly before: string | null;
  /** 操作后原文；`null` 表示操作删除了该文件。 */
  readonly after: string | null;
}

export interface OperationSnapshot {
  readonly version: 1;
  readonly operationId: string;
  readonly kind: OperationKind;
  readonly createdAt: string;
  readonly rollbackOf?: string;
  readonly files: readonly OperationSnapshotFile[];
  /** 本次操作新建的目录（回滚时尝试删除，仅在目录为空时删除）。 */
  readonly createdDirectories: readonly string[];
}

export interface OperationLogEntry {
  readonly operationId: string;
  readonly seq: number;
  readonly kind: OperationKind;
  readonly createdAt: string;
  readonly changedFiles: readonly string[];
  readonly before: ProjectStateDigest;
  readonly after: ProjectStateDigest;
  /** 快照文件路径（项目内相对路径）。 */
  readonly snapshot: string;
  readonly snapshotBytes: number;
  readonly rollbackOf?: string;
}

export interface OperationLogDocument {
  readonly version: 1;
  readonly entries: readonly OperationLogEntry[];
}

export interface OperationLogLimits {
  /** 索引最多保留多少条操作。 */
  readonly maxEntries: number;
  /** 全部快照的总字节上限。 */
  readonly maxBytes: number;
}

/** 默认裁剪策略：最多 32 条操作、快照总量 8 MiB，超出时丢弃最旧的操作。 */
export const DEFAULT_OPERATION_LOG_LIMITS: OperationLogLimits = {
  maxEntries: 32,
  maxBytes: 8 * 1024 * 1024,
};

const OPERATION_LOG_VERSION = 1;

export function operationSnapshotPath(operationId: string): string {
  return `${OPERATION_SNAPSHOT_DIRECTORY}/${operationId}.json`;
}

/** `op-000012` 形式的稳定 operationId（按序号单调递增）。 */
export function formatOperationId(seq: number): string {
  return `op-${String(seq).padStart(6, '0')}`;
}

export function serializeOperationLog(document: OperationLogDocument): string {
  return canonicalStringify(document);
}

export function serializeOperationSnapshot(snapshot: OperationSnapshot): string {
  return canonicalStringify(snapshot);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 解析索引；`undefined`（文件不存在）视为空日志。 */
export function parseOperationLog(
  text: string | undefined,
): { readonly ok: true; readonly document: OperationLogDocument } | { readonly ok: false; readonly errors: readonly ProjectError[] } {
  if (text === undefined) {
    return { ok: true, document: { version: OPERATION_LOG_VERSION, entries: [] } };
  }
  const parsed = parseJsonStrict(text);
  if (!parsed.ok) {
    return {
      ok: false,
      errors: parsed.errors.map((issue) =>
        projectError('VALIDATION_FAILED', `操作日志索引无法解析：${issue.line}:${issue.column} ${issue.message}`, {
          path: OPERATION_LOG_PATH,
          pointer: issue.path,
          hint: '操作日志损坏；确认无外部工具改写后删除 .vento/oplog.json 与 .vento/oplog/ 以重置（会丢失回滚能力）',
        }),
      ),
    };
  }
  const document = parsed.value;
  if (!isPlainObject(document) || !Array.isArray(document['entries'])) {
    return {
      ok: false,
      errors: [
        projectError('VALIDATION_FAILED', '操作日志索引缺少 entries 数组', {
          path: OPERATION_LOG_PATH,
          hint: '期望形态：{ "version": 1, "entries": [...] }；可删除 .vento/oplog.json 重置',
        }),
      ],
    };
  }
  const entries: OperationLogEntry[] = [];
  for (const raw of document['entries']) {
    if (!isPlainObject(raw)) {
      continue;
    }
    const operationId = raw['operationId'];
    const seq = raw['seq'];
    const kind = raw['kind'];
    const snapshot = raw['snapshot'];
    if (typeof operationId !== 'string' || typeof seq !== 'number' || typeof kind !== 'string' || typeof snapshot !== 'string') {
      return {
        ok: false,
        errors: [
          projectError('VALIDATION_FAILED', '操作日志条目字段缺失（operationId / seq / kind / snapshot）', {
            path: OPERATION_LOG_PATH,
            hint: '可删除 .vento/oplog.json 与 .vento/oplog/ 重置操作日志',
          }),
        ],
      };
    }
    entries.push(raw as unknown as OperationLogEntry);
  }
  return { ok: true, document: { version: OPERATION_LOG_VERSION, entries } };
}

/** 解析快照文件。 */
export function parseOperationSnapshot(
  text: string,
  path: string,
): { readonly ok: true; readonly snapshot: OperationSnapshot } | { readonly ok: false; readonly errors: readonly ProjectError[] } {
  const parsed = parseJsonStrict(text);
  if (!parsed.ok) {
    return {
      ok: false,
      errors: parsed.errors.map((issue) =>
        projectError('VALIDATION_FAILED', `操作快照无法解析：${issue.line}:${issue.column} ${issue.message}`, {
          path,
          pointer: issue.path,
        }),
      ),
    };
  }
  const value = parsed.value;
  if (!isPlainObject(value) || !Array.isArray(value['files'])) {
    return {
      ok: false,
      errors: [projectError('VALIDATION_FAILED', '操作快照缺少 files 数组', { path })],
    };
  }
  return { ok: true, snapshot: value as unknown as OperationSnapshot };
}

/**
 * 追加一条操作并按上限裁剪。
 *
 * 裁剪策略：**丢弃最旧的操作**（索引条目 + 快照文件一并删除），直到条数与总字节都在上限内；
 * 永远保留最新一条（刚提交的操作必须可回滚）。被裁剪的 operationId 之后调用 `rollback`
 * 会得到 `VALIDATION_FAILED`（含「已被裁剪」提示），不会静默失败。
 */
export function appendOperation(
  document: OperationLogDocument,
  entry: OperationLogEntry,
  limits: OperationLogLimits,
): { readonly document: OperationLogDocument; readonly prunedSnapshots: readonly string[] } {
  const entries = [...document.entries, entry];
  const prunedSnapshots: string[] = [];
  let totalBytes = entries.reduce((sum, item) => sum + item.snapshotBytes, 0);
  let start = 0;
  while (entries.length - start > 1 && (entries.length - start > limits.maxEntries || totalBytes > limits.maxBytes)) {
    const dropped = entries[start];
    if (dropped === undefined) {
      break;
    }
    totalBytes -= dropped.snapshotBytes;
    prunedSnapshots.push(dropped.snapshot);
    start += 1;
  }
  return { document: { version: OPERATION_LOG_VERSION, entries: entries.slice(start) }, prunedSnapshots };
}

/** 索引里最后一条操作的序号（空日志为 0）。 */
export function lastSequence(document: OperationLogDocument): number {
  let max = 0;
  for (const entry of document.entries) {
    if (entry.seq > max) {
      max = entry.seq;
    }
  }
  return max;
}
