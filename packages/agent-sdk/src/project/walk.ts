/**
 * 目录遍历（基于 `ProjectFs`，供加载 / inspect / format / fixRefs 共用）。
 *
 * 「目录不存在」是合法情况（可选目录可缺），返回空列表；读失败才是错误。
 */

import type { ProjectFs } from './fs';
import { sortProjectPaths } from './paths';

export type WalkResult =
  | { readonly ok: true; readonly files: readonly string[] }
  | { readonly ok: false; readonly code: string; readonly message: string; readonly path: string };

/** 递归列出一棵目录下的全部文件（相对项目根的 POSIX 路径，升序）。 */
export async function walkFiles(fs: ProjectFs, directory: string): Promise<WalkResult> {
  const listed = await fs.listDir(directory);
  if (!listed.ok) {
    if (listed.reason === 'NOT_FOUND') {
      return { ok: true, files: [] };
    }
    return { ok: false, code: listed.code, message: listed.message, path: directory };
  }
  const files: string[] = [];
  for (const entry of listed.entries) {
    const child = directory === '' ? entry.name : `${directory}/${entry.name}`;
    if (entry.kind === 'directory') {
      const nested = await walkFiles(fs, child);
      if (!nested.ok) {
        return nested;
      }
      files.push(...nested.files);
    } else {
      files.push(child);
    }
  }
  return { ok: true, files: sortProjectPaths(files) };
}
