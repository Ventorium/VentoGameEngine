/**
 * 项目文件系统抽象（`ProjectFs`）。
 *
 * 为什么要抽象：
 * - CLI / MCP 走 `NodeProjectFs`（真实磁盘）；
 * - 测试与未来的 MCP 沙箱走 `MemoryProjectFs`（内存），两者共享同一套事务与回滚逻辑；
 * - **绝对路径不泄漏**：接口只接受项目内相对 POSIX 路径，宿主路径拼接在实现内部完成。
 *
 * 失败一律返回结构化结果，**不抛裸异常**；`NOT_FOUND` 与 `IO_ERROR` 必须可区分
 * （可选目录缺失是合法的，读失败是错误）。
 */

export type FsFailureReason = 'NOT_FOUND' | 'IO_ERROR';

export interface FsFailure {
  readonly ok: false;
  readonly reason: FsFailureReason;
  /** 宿主错误码（如 `EACCES`），**不含宿主路径**。 */
  readonly code: string;
  /** 面向 AI 的说明，**不含宿主绝对路径**。 */
  readonly message: string;
}

export type FsReadResult = { readonly ok: true; readonly text: string } | FsFailure;

export type FsWriteResult = { readonly ok: true } | FsFailure;

export interface FsDirEntry {
  readonly name: string;
  readonly kind: 'file' | 'directory';
}

export type FsListResult = { readonly ok: true; readonly entries: readonly FsDirEntry[] } | FsFailure;

/**
 * 项目文件系统。
 *
 * 所有 `path` 参数都是**相对项目根的 POSIX 路径**；`""` 表示项目根目录本身。
 * 实现不得把宿主绝对路径放进返回值或错误信息。
 */
export interface ProjectFs {
  /** 读文本文件；不存在返回 `NOT_FOUND`。 */
  readText(path: string): Promise<FsReadResult>;
  /** 直接写文本（**非原子**，仅用于事务内部的临时文件）。父目录必须已存在。 */
  writeText(path: string, text: string): Promise<FsWriteResult>;
  /** 原子写：临时文件 + rename。 */
  writeTextAtomic(path: string, text: string): Promise<FsWriteResult>;
  /** rename（POSIX 上覆盖目标）。 */
  rename(from: string, to: string): Promise<FsWriteResult>;
  /** 路径是否存在（文件或目录）。 */
  exists(path: string): Promise<boolean>;
  /** 列目录；目录不存在返回 `NOT_FOUND`。 */
  listDir(path: string): Promise<FsListResult>;
  /** 递归创建目录（已存在视为成功）。 */
  mkdir(path: string): Promise<FsWriteResult>;
  /** 删除文件；不存在视为成功。 */
  removeFile(path: string): Promise<FsWriteResult>;
  /** 删除**空**目录；不存在视为成功；非空返回 `IO_ERROR`。 */
  removeDirectoryIfEmpty(path: string): Promise<FsWriteResult>;
}

/** 构造 `NOT_FOUND` 失败。 */
export function fsNotFound(path: string, code = 'ENOENT'): FsFailure {
  return { ok: false, reason: 'NOT_FOUND', code, message: `文件或目录不存在：${path === '' ? '(项目根)' : path}` };
}

/** 构造 `IO_ERROR` 失败（消息里只出现项目内相对路径）。 */
export function fsIoError(path: string, code: string, detail?: string): FsFailure {
  const target = path === '' ? '(项目根)' : path;
  return {
    ok: false,
    reason: 'IO_ERROR',
    code,
    message: detail === undefined ? `文件系统操作失败（${code}）：${target}` : `${detail}（${code}）：${target}`,
  };
}

/** 非法项目内路径的失败（实现内部防御，绝不落到宿主路径）。 */
export function fsInvalidPath(path: string): FsFailure {
  return {
    ok: false,
    reason: 'IO_ERROR',
    code: 'EINVAL',
    message: `非法项目内路径：${JSON.stringify(path)}（必须是相对项目根的 POSIX 路径，无前导 /、无 .. 段）`,
  };
}
