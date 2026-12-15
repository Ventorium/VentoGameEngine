/**
 * `NodeProjectFs` —— 基于 `node:fs/promises` 的真实磁盘实现。
 *
 * 约束：
 * - 宿主路径拼接只在本文件内发生，**绝对路径不进入返回值 / 错误信息**（消息里只用相对路径 + errno code）。
 * - 非法项目内路径直接拒绝（`EINVAL`），防止 `..` 逃逸出项目根。
 */

import { mkdir, readdir, readFile, rename, rmdir, stat, unlink, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { generateUid } from '../uid/registry';

import {
  fsInvalidPath,
  fsIoError,
  fsNotFound,
  type FsDirEntry,
  type FsListResult,
  type FsReadResult,
  type FsWriteResult,
  type ProjectFs,
} from './fs';
import { isValidProjectPath, normalizeProjectPath } from './paths';

function errnoCode(error: unknown): string {
  const code: unknown = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : 'UNKNOWN';
}

function isNotFound(code: string): boolean {
  return code === 'ENOENT';
}

export class NodeProjectFs implements ProjectFs {
  constructor(private readonly root: string) {}

  /** 项目内相对路径 → 宿主路径；非法路径返回 `undefined`。 */
  private host(path: string): string | undefined {
    const normalized = normalizeProjectPath(path);
    if (normalized === '') {
      return resolve(this.root);
    }
    if (!isValidProjectPath(normalized)) {
      return undefined;
    }
    return resolve(this.root, normalized);
  }

  async readText(path: string): Promise<FsReadResult> {
    const host = this.host(path);
    if (host === undefined) {
      return fsInvalidPath(path);
    }
    try {
      const text = await readFile(host, 'utf8');
      return { ok: true, text };
    } catch (error) {
      const code = errnoCode(error);
      return isNotFound(code) ? fsNotFound(normalizeProjectPath(path), code) : fsIoError(path, code, '读取文件失败');
    }
  }

  async writeText(path: string, text: string): Promise<FsWriteResult> {
    const host = this.host(path);
    if (host === undefined) {
      return fsInvalidPath(path);
    }
    try {
      await writeFile(host, text, 'utf8');
      return { ok: true };
    } catch (error) {
      return fsIoError(path, errnoCode(error), '写入文件失败');
    }
  }

  async writeTextAtomic(path: string, text: string): Promise<FsWriteResult> {
    const temp = `${normalizeProjectPath(path)}.vento-tmp-${generateUid()}`;
    const written = await this.writeText(temp, text);
    if (!written.ok) {
      return written;
    }
    const renamed = await this.rename(temp, path);
    if (!renamed.ok) {
      await this.removeFile(temp);
      return renamed;
    }
    return { ok: true };
  }

  async rename(from: string, to: string): Promise<FsWriteResult> {
    const hostFrom = this.host(from);
    const hostTo = this.host(to);
    if (hostFrom === undefined) {
      return fsInvalidPath(from);
    }
    if (hostTo === undefined) {
      return fsInvalidPath(to);
    }
    try {
      await rename(hostFrom, hostTo);
      return { ok: true };
    } catch (error) {
      return fsIoError(to, errnoCode(error), '重命名失败');
    }
  }

  async exists(path: string): Promise<boolean> {
    const host = this.host(path);
    if (host === undefined) {
      return false;
    }
    try {
      await stat(host);
      return true;
    } catch {
      return false;
    }
  }

  async listDir(path: string): Promise<FsListResult> {
    const host = this.host(path);
    if (host === undefined) {
      return fsInvalidPath(path);
    }
    try {
      const entries = await readdir(host, { withFileTypes: true });
      const mapped: FsDirEntry[] = entries
        .map((entry) => ({ name: entry.name, kind: entry.isDirectory() ? ('directory' as const) : ('file' as const) }))
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      return { ok: true, entries: mapped };
    } catch (error) {
      const code = errnoCode(error);
      return isNotFound(code) ? fsNotFound(normalizeProjectPath(path), code) : fsIoError(path, code, '列目录失败');
    }
  }

  async mkdir(path: string): Promise<FsWriteResult> {
    const host = this.host(path);
    if (host === undefined) {
      return fsInvalidPath(path);
    }
    try {
      await mkdir(host, { recursive: true });
      return { ok: true };
    } catch (error) {
      return fsIoError(path, errnoCode(error), '创建目录失败');
    }
  }

  async removeFile(path: string): Promise<FsWriteResult> {
    const host = this.host(path);
    if (host === undefined) {
      return fsInvalidPath(path);
    }
    try {
      await unlink(host);
      return { ok: true };
    } catch (error) {
      const code = errnoCode(error);
      if (isNotFound(code)) {
        return { ok: true };
      }
      return fsIoError(path, code, '删除文件失败');
    }
  }

  async removeDirectoryIfEmpty(path: string): Promise<FsWriteResult> {
    const host = this.host(path);
    if (host === undefined) {
      return fsInvalidPath(path);
    }
    try {
      await rmdir(host);
      return { ok: true };
    } catch (error) {
      const code = errnoCode(error);
      if (isNotFound(code)) {
        return { ok: true };
      }
      return fsIoError(path, code, '删除目录失败（目录可能非空）');
    }
  }
}
