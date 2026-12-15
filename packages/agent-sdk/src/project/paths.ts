/**
 * 项目内路径工具。
 *
 * 约定（`docs/architecture/09-project-structure.md` §2、ADR-0014 §3）：
 * - **所有路径都是相对项目根的 POSIX 风格路径**（`scenes/main.scene.json`）。
 * - 禁止绝对路径、禁止 `\`、禁止 `.` / `..` 段 —— 宿主路径拼接由 `ProjectFs` 实现内部负责，
 *   绝对路径不得泄漏进项目数据或错误信息。
 */

import { isValidUidPath } from '../uid/registry';

/** 是否是合法的项目内相对路径。 */
export function isValidProjectPath(path: string): boolean {
  return isValidUidPath(path);
}

/** 去掉前导 `./`；其余部分不做任何改写（非法路径原样返回，由调用方校验）。 */
export function normalizeProjectPath(path: string): string {
  let result = path;
  while (result.startsWith('./')) {
    result = result.slice(2);
  }
  return result;
}

/** 父目录；根级文件返回 `""`。 */
export function parentProjectPath(path: string): string {
  const index = path.lastIndexOf('/');
  return index === -1 ? '' : path.slice(0, index);
}

/** 全部祖先目录（含自身），由浅到深；根级路径返回 `[path]`。 */
export function ancestorProjectPaths(path: string): string[] {
  const segments = path.split('/');
  const result: string[] = [];
  for (let index = 1; index <= segments.length; index += 1) {
    result.push(segments.slice(0, index).join('/'));
  }
  return result;
}

/** 路径深度（根级为 1）。 */
export function projectPathDepth(path: string): number {
  return path === '' ? 0 : path.split('/').length;
}

/** `path` 是否位于 `directory` 之下（含自身）；`directory === ''` 表示项目根。 */
export function isProjectPathInside(path: string, directory: string): boolean {
  if (directory === '') {
    return true;
  }
  return path === directory || path.startsWith(`${directory}/`);
}

/** 按 POSIX 字典序排序路径（UTF-16 码元序，保证输出稳定）。 */
export function sortProjectPaths(paths: readonly string[]): string[] {
  return [...paths].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}
