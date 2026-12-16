/**
 * Pack ID / 包内文件路径 / URL 路径段的安全校验与编码。
 *
 * 约定：
 * - `packId` 是单个安全路径段：`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`（禁止 `/`、`\`、空白与 `.`/`..`）；
 * - 包内文件路径为 POSIX 相对路径：不允许绝对路径、空段、`.`/`..` 段、反斜杠、控制字符；
 *   保留段 `.incoming` 与保留文件 `manifest.json` 不可用作包内文件（避免与 staging / 已安装布局冲突）；
 * - 默认 URL 构造逐段 `encodeURIComponent`，保留 `/` 分隔。
 */

/** 包内文件路径问题码。 */
export type PackFilePathIssue =
  | 'not-string'
  | 'empty'
  | 'too-long'
  | 'absolute'
  | 'backslash'
  | 'control-character'
  | 'empty-segment'
  | 'dot-segment'
  | 'reserved-incoming'
  | 'reserved-manifest';

const MAX_PACK_ID_LENGTH = 128;
const MAX_PACK_FILE_PATH_LENGTH = 1024;
const PACK_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** 校验 packId 是否为安全路径段。 */
export function isValidPackId(packId: string): boolean {
  if (typeof packId !== 'string') return false;
  if (packId.length === 0 || packId.length > MAX_PACK_ID_LENGTH) return false;
  return PACK_ID_PATTERN.test(packId);
}

/** 返回包内文件路径的问题原因；合法返回 `null`。 */
export function packFilePathIssue(path: string): PackFilePathIssue | null {
  if (typeof path !== 'string') return 'not-string';
  if (path.length === 0) return 'empty';
  if (path.length > MAX_PACK_FILE_PATH_LENGTH) return 'too-long';
  if (path.startsWith('/')) return 'absolute';
  if (path.includes('\\')) return 'backslash';
  for (let i = 0; i < path.length; i += 1) {
    const code = path.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return 'control-character';
  }
  if (path.endsWith('/')) return 'empty-segment';

  const segments = path.split('/');
  let hasReservedIncoming = false;
  for (const segment of segments) {
    if (segment.length === 0) return 'empty-segment';
    if (segment === '.' || segment === '..') return 'dot-segment';
    if (segment === '.incoming') hasReservedIncoming = true;
  }
  if (hasReservedIncoming) return 'reserved-incoming';
  if (path === 'manifest.json') return 'reserved-manifest';
  return null;
}

/** 包内文件路径是否合法。 */
export function isValidPackFilePath(path: string): boolean {
  return packFilePathIssue(path) === null;
}

/**
 * 将包内文件路径逐段 URL 编码（保留 `/`）。
 *
 * 非法路径抛出 `RangeError`（调用前 manifest 已经过校验，正常不会触发）。
 */
export function encodePackFilePath(path: string): string {
  const issue = packFilePathIssue(path);
  if (issue !== null) {
    throw new RangeError(`Invalid pack file path (${issue}): ${path}`);
  }
  return path
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}
