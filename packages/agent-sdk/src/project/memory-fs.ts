/**
 * `MemoryProjectFs` —— 内存实现（测试 + 未来 MCP 沙箱）。
 *
 * 额外提供**失败注入**，用于验证「原子写入 / 校验失败不落盘 / 回滚无残留」：
 * `injectFailure('write', 'scenes/main.scene.json')` 之后，对应操作返回 `IO_ERROR`。
 */

import {
  fsInvalidPath,
  fsIoError,
  fsNotFound,
  type FsDirEntry,
  type FsFailure,
  type FsListResult,
  type FsReadResult,
  type FsWriteResult,
  type ProjectFs,
} from './fs';
import { ancestorProjectPaths, isValidProjectPath, normalizeProjectPath, sortProjectPaths } from './paths';

export type MemoryFsOperation = 'read' | 'write' | 'rename' | 'mkdir' | 'removeFile' | 'removeDirectory';

interface FailureRule {
  readonly operation: MemoryFsOperation;
  readonly match: string;
  remaining: number;
}

export class MemoryProjectFs implements ProjectFs {
  private readonly files = new Map<string, string>();
  private readonly directories = new Set<string>(['']);
  private readonly failures: FailureRule[] = [];

  constructor(initial: Readonly<Record<string, string>> = {}) {
    for (const [path, text] of Object.entries(initial)) {
      this.seed(path, text);
    }
  }

  /** 直接投放一个文件（测试夹具 / 模拟外部改动）。 */
  seed(path: string, text: string): void {
    const normalized = this.checked(path);
    if (normalized === undefined) {
      throw new Error(`非法项目内路径：${path}`);
    }
    this.files.set(normalized, text);
    for (const ancestor of ancestorProjectPaths(normalized).slice(0, -1)) {
      this.directories.add(ancestor);
    }
  }

  /**
   * 注入失败。
   *
   * @param operation 失败的操作类型
   * @param match 路径子串匹配（空串匹配全部）
   * @param times 触发次数，缺省为永久
   */
  injectFailure(operation: MemoryFsOperation, match = '', times = Number.POSITIVE_INFINITY): void {
    this.failures.push({ operation, match, remaining: times });
  }

  /** 当前全部文件（相对路径 → 文本），键升序。 */
  snapshot(): Record<string, string> {
    const result: Record<string, string> = {};
    for (const path of sortProjectPaths([...this.files.keys()])) {
      const text = this.files.get(path);
      if (text !== undefined) {
        result[path] = text;
      }
    }
    return result;
  }

  /** 全部文件路径（升序）。 */
  listFiles(): string[] {
    return sortProjectPaths([...this.files.keys()]);
  }

  /** 全部目录路径（升序，含根 `""`）。 */
  listDirectories(): string[] {
    return sortProjectPaths([...this.directories]);
  }

  /** 是否存在目录。 */
  hasDirectory(path: string): boolean {
    return this.directories.has(normalizeProjectPath(path));
  }

  /** 残留的临时文件（`*.vento-tmp-*`）。 */
  listTempFiles(): string[] {
    return this.listFiles().filter((path) => path.includes('.vento-tmp-'));
  }

  private checked(path: string): string | undefined {
    const normalized = normalizeProjectPath(path);
    if (normalized === '') {
      return '';
    }
    return isValidProjectPath(normalized) ? normalized : undefined;
  }

  private failureFor(operation: MemoryFsOperation, path: string): FsFailure | undefined {
    for (const rule of this.failures) {
      if (rule.operation === operation && rule.remaining > 0 && path.includes(rule.match)) {
        rule.remaining -= 1;
        return fsIoError(path, 'EIO', '注入的失败');
      }
    }
    return undefined;
  }

  async readText(path: string): Promise<FsReadResult> {
    const normalized = this.checked(path);
    if (normalized === undefined) {
      return fsInvalidPath(path);
    }
    const injected = this.failureFor('read', normalized);
    if (injected !== undefined) {
      return injected;
    }
    const text = this.files.get(normalized);
    if (text === undefined) {
      return fsNotFound(normalized);
    }
    return { ok: true, text };
  }

  async writeText(path: string, text: string): Promise<FsWriteResult> {
    const normalized = this.checked(path);
    if (normalized === undefined || normalized === '') {
      return fsInvalidPath(path);
    }
    const injected = this.failureFor('write', normalized);
    if (injected !== undefined) {
      return injected;
    }
    const parent = ancestorProjectPaths(normalized).slice(0, -1);
    for (const ancestor of parent) {
      if (!this.directories.has(ancestor)) {
        return fsIoError(path, 'ENOENT', '父目录不存在');
      }
    }
    this.files.set(normalized, text);
    return { ok: true };
  }

  async writeTextAtomic(path: string, text: string): Promise<FsWriteResult> {
    const normalized = this.checked(path);
    if (normalized === undefined || normalized === '') {
      return fsInvalidPath(path);
    }
    const temp = `${normalized}.vento-tmp-mem`;
    const written = await this.writeText(temp, text);
    if (!written.ok) {
      return written;
    }
    const renamed = await this.rename(temp, normalized);
    if (!renamed.ok) {
      await this.removeFile(temp);
      return renamed;
    }
    return { ok: true };
  }

  async rename(from: string, to: string): Promise<FsWriteResult> {
    const normalizedFrom = this.checked(from);
    const normalizedTo = this.checked(to);
    if (normalizedFrom === undefined || normalizedTo === undefined || normalizedTo === '') {
      return fsInvalidPath(from);
    }
    const injected = this.failureFor('rename', normalizedTo);
    if (injected !== undefined) {
      return injected;
    }
    const text = this.files.get(normalizedFrom);
    if (text === undefined) {
      return fsIoError(from, 'ENOENT', '重命名失败（源文件不存在）');
    }
    this.files.delete(normalizedFrom);
    this.files.set(normalizedTo, text);
    for (const ancestor of ancestorProjectPaths(normalizedTo).slice(0, -1)) {
      this.directories.add(ancestor);
    }
    return { ok: true };
  }

  async exists(path: string): Promise<boolean> {
    const normalized = this.checked(path);
    if (normalized === undefined) {
      return false;
    }
    return this.files.has(normalized) || this.directories.has(normalized);
  }

  async listDir(path: string): Promise<FsListResult> {
    const normalized = this.checked(path);
    if (normalized === undefined) {
      return fsInvalidPath(path);
    }
    if (!this.directories.has(normalized)) {
      return fsNotFound(normalized);
    }
    const prefix = normalized === '' ? '' : `${normalized}/`;
    const names = new Map<string, 'file' | 'directory'>();
    for (const file of this.files.keys()) {
      if (!file.startsWith(prefix)) {
        continue;
      }
      const rest = file.slice(prefix.length);
      const slash = rest.indexOf('/');
      if (slash === -1) {
        names.set(rest, 'file');
      } else {
        const head = rest.slice(0, slash);
        if (!names.has(head)) {
          names.set(head, 'directory');
        }
      }
    }
    for (const directory of this.directories) {
      if (directory === normalized || !directory.startsWith(prefix)) {
        continue;
      }
      const rest = directory.slice(prefix.length);
      const slash = rest.indexOf('/');
      const head = slash === -1 ? rest : rest.slice(0, slash);
      if (!names.has(head)) {
        names.set(head, 'directory');
      }
    }
    const entries: FsDirEntry[] = [...names.entries()]
      .map(([name, kind]) => ({ name, kind }))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return { ok: true, entries };
  }

  async mkdir(path: string): Promise<FsWriteResult> {
    const normalized = this.checked(path);
    if (normalized === undefined) {
      return fsInvalidPath(path);
    }
    const injected = this.failureFor('mkdir', normalized);
    if (injected !== undefined) {
      return injected;
    }
    if (normalized === '') {
      return { ok: true };
    }
    if (this.files.has(normalized)) {
      return fsIoError(path, 'EEXIST', '创建目录失败（同名文件已存在）');
    }
    for (const ancestor of ancestorProjectPaths(normalized)) {
      this.directories.add(ancestor);
    }
    return { ok: true };
  }

  async removeFile(path: string): Promise<FsWriteResult> {
    const normalized = this.checked(path);
    if (normalized === undefined) {
      return fsInvalidPath(path);
    }
    const injected = this.failureFor('removeFile', normalized);
    if (injected !== undefined) {
      return injected;
    }
    this.files.delete(normalized);
    return { ok: true };
  }

  async removeDirectoryIfEmpty(path: string): Promise<FsWriteResult> {
    const normalized = this.checked(path);
    if (normalized === undefined) {
      return fsInvalidPath(path);
    }
    const injected = this.failureFor('removeDirectory', normalized);
    if (injected !== undefined) {
      return injected;
    }
    if (normalized === '' || !this.directories.has(normalized)) {
      return { ok: true };
    }
    const prefix = `${normalized}/`;
    for (const file of this.files.keys()) {
      if (file.startsWith(prefix)) {
        return fsIoError(path, 'ENOTEMPTY', '删除目录失败（目录非空）');
      }
    }
    for (const directory of this.directories) {
      if (directory !== normalized && directory.startsWith(prefix)) {
        return fsIoError(path, 'ENOTEMPTY', '删除目录失败（目录非空）');
      }
    }
    this.directories.delete(normalized);
    return { ok: true };
  }
}
