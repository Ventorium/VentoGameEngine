/**
 * 状态摘要（`OperationResult.before` / `after`）。
 *
 * 摘要只覆盖**本次操作改动的文件**（体积有界），用于让 AI 自查 diff 与回滚影响面。
 */

import { createHash } from 'node:crypto';

export interface FileDigest {
  readonly path: string;
  /** 内容哈希（16 位十六进制）；文件不存在时为 `'absent'`。 */
  readonly hash: string;
  readonly bytes: number;
}

export interface ProjectStateDigest {
  /** 全部 `files` 的聚合哈希。 */
  readonly digest: string;
  readonly files: readonly FileDigest[];
}

const ABSENT_HASH = 'absent';

const encoder = new TextEncoder();

export function hashText(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16);
}

export function digestOfText(path: string, text: string | null): FileDigest {
  if (text === null) {
    return { path, hash: ABSENT_HASH, bytes: 0 };
  }
  return { path, hash: hashText(text), bytes: encoder.encode(text).length };
}

/** 由一组文件摘要构造状态摘要（按路径升序，字段顺序固定）。 */
export function createStateDigest(files: readonly FileDigest[]): ProjectStateDigest {
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const aggregate = createHash('sha256')
    .update(sorted.map((file) => `${file.path}:${file.hash}:${file.bytes}`).join('\n'), 'utf8')
    .digest('hex')
    .slice(0, 16);
  return { digest: aggregate, files: sorted };
}
