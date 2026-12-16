/**
 * Real filesystem `PackStorage` adapter for the remote-assets HTTP + filesystem spike.
 *
 * Layout (relative to a temp root created by the driver):
 *   packs/<packId>/manifest.json
 *   packs/<packId>/<path>
 *   packs/<packId>/.incoming/manifest.json
 *   packs/<packId>/.incoming/<path>
 *
 * `renamePrefix(from, to)` uses same-filesystem `rename` with a sibling backup:
 *   1. rename(to, backup)              (old installed pack kept as backup)
 *   2. rename(from, to)                (if `from` is nested under `to`, its new
 *                                       location inside the backup is used)
 *   3. rm(backup)                      (only after step 2 succeeded)
 * If step 2 fails (including injected failure), the backup is renamed back to `to`
 * and the old installed pack is preserved.
 *
 * Scope/evidence: this adapter's `supportsAtomicReplace = true` relies on POSIX
 * same-directory rename semantics on the local filesystem. It is NOT a WeChat /
 * Douyin MiniGame persistence adapter (those must implement and verify their own
 * atomic rename / crash-recovery semantics). See README.md.
 */

import {
  appendFile,
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  rmdir,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { mkdirSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';

import { PackStorageError } from '@ventogame/remote-assets';
import type { PackStorage } from '@ventogame/remote-assets';

export type RenameFailureMode = 'before-backup' | 'after-backup';

export interface FilePackStorageStats {
  readonly readCalls: number;
  readonly writeCalls: number;
  readonly appendCalls: number;
  readonly removePrefixCalls: number;
  readonly renameAttempts: number;
  readonly renameSuccesses: number;
  readonly injectedRenameFailures: number;
  readonly backupRestores: number;
}

function errorCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null) {
    const code = (error as { readonly code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function validatePathSyntax(path: string, allowTrailingSlash: boolean): boolean {
  if (typeof path !== 'string' || path.length === 0) return false;
  if (path.startsWith('/')) return false;
  if (path.includes('\\')) return false;
  if (hasControlCharacter(path)) return false;
  let trimmed = path;
  if (trimmed.endsWith('/')) {
    if (!allowTrailingSlash) return false;
    trimmed = trimmed.slice(0, -1);
    if (trimmed.length === 0 || trimmed.endsWith('/')) return false;
  }
  const segments = trimmed.split('/');
  for (const segment of segments) {
    if (segment.length === 0 || segment === '.' || segment === '..') return false;
  }
  return true;
}

function assertFilePath(path: string): void {
  if (!validatePathSyntax(path, false)) {
    throw new PackStorageError('INVALID_PATH', `Invalid storage path: ${String(path)}`);
  }
}

function assertPrefix(prefix: string, allowEmpty: boolean): void {
  if (prefix === '') {
    if (allowEmpty) return;
    throw new PackStorageError('INVALID_PATH', 'Storage prefix must not be empty');
  }
  if (!validatePathSyntax(prefix, true)) {
    throw new PackStorageError('INVALID_PATH', `Invalid storage prefix: ${String(prefix)}`);
  }
}

function assertBytes(data: Uint8Array): void {
  if (!(data instanceof Uint8Array)) {
    throw new PackStorageError('INVALID_DATA', 'Storage data must be a Uint8Array');
  }
}

function copyBytes(data: Uint8Array): Uint8Array {
  return data.slice();
}

function toPosixRelative(rootDir: string, absolutePath: string): string {
  const relativePath = absolutePath.startsWith(rootDir + sep)
    ? absolutePath.slice(rootDir.length + 1)
    : absolutePath;
  return relativePath.split(sep).join('/');
}

export class FilePackStorage implements PackStorage {
  readonly supportsAppend = true;
  readonly supportsAtomicReplace = true;

  private readonly rootDir: string;
  private backupCounter = 0;
  private readCalls = 0;
  private writeCalls = 0;
  private appendCalls = 0;
  private removePrefixCalls = 0;
  private renameAttempts = 0;
  private renameSuccesses = 0;
  private injectedRenameFailures = 0;
  private backupRestores = 0;
  private failBeforeBackupRemaining = 0;
  private failAfterBackupRemaining = 0;

  constructor(rootDir: string) {
    if (typeof rootDir !== 'string' || rootDir.trim().length === 0) {
      throw new TypeError('FilePackStorage rootDir must be a non-empty string');
    }
    this.rootDir = resolve(rootDir);
    mkdirSync(this.rootDir, { recursive: true });
  }

  get root(): string {
    return this.rootDir;
  }

  get stats(): FilePackStorageStats {
    return {
      readCalls: this.readCalls,
      writeCalls: this.writeCalls,
      appendCalls: this.appendCalls,
      removePrefixCalls: this.removePrefixCalls,
      renameAttempts: this.renameAttempts,
      renameSuccesses: this.renameSuccesses,
      injectedRenameFailures: this.injectedRenameFailures,
      backupRestores: this.backupRestores,
    };
  }

  /** Inject a renamePrefix failure (used to verify atomic replace rollback). */
  injectRenameFailure(mode: RenameFailureMode = 'after-backup', times = 1): void {
    if (!Number.isSafeInteger(times) || times <= 0) {
      throw new RangeError('injectRenameFailure times must be a positive safe integer');
    }
    if (mode === 'before-backup') {
      this.failBeforeBackupRemaining += times;
    } else {
      this.failAfterBackupRemaining += times;
    }
  }

  private assertInsideRoot(absolutePath: string, label: string): void {
    if (absolutePath !== this.rootDir && !absolutePath.startsWith(this.rootDir + sep)) {
      throw new PackStorageError('INVALID_PATH', `${label} escapes storage root: ${absolutePath}`);
    }
  }

  private resolveFilePath(path: string): string {
    assertFilePath(path);
    const absolute = resolve(this.rootDir, ...path.split('/'));
    this.assertInsideRoot(absolute, 'path');
    if (absolute === this.rootDir) {
      throw new PackStorageError('INVALID_PATH', 'Storage path must not resolve to the storage root');
    }
    return absolute;
  }

  private resolveDirectoryPrefix(prefix: string): string {
    assertPrefix(prefix, false);
    if (!prefix.endsWith('/')) {
      throw new PackStorageError(
        'INVALID_PATH',
        `FilePackStorage directory prefix must end with "/": ${String(prefix)}`,
      );
    }
    const trimmed = prefix.slice(0, -1);
    const absolute = resolve(this.rootDir, ...trimmed.split('/'));
    this.assertInsideRoot(absolute, 'prefix');
    if (absolute === this.rootDir) {
      throw new PackStorageError('INVALID_PATH', 'Storage prefix must not resolve to the storage root');
    }
    return absolute;
  }

  /**
   * Reject any existing symlink component under the storage root so file operations
   * cannot escape the temp root even if the directory tree is tampered with.
   */
  private async assertNoSymlinkComponents(absolutePath: string): Promise<void> {
    this.assertInsideRoot(absolutePath, 'path');
    if (absolutePath === this.rootDir) return;
    const segments = toPosixRelative(this.rootDir, absolutePath).split('/');
    let current = this.rootDir;
    for (const segment of segments) {
      current = join(current, segment);
      let info;
      try {
        info = await lstat(current);
      } catch (error) {
        if (errorCode(error) === 'ENOENT') return;
        throw error;
      }
      if (info.isSymbolicLink()) {
        throw new PackStorageError('INVALID_PATH', `Symbolic links are not allowed in storage: ${current}`);
      }
    }
  }

  private async walkFiles(dir: string, prefix: string): Promise<string[]> {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return [];
      throw error;
    }
    const result: string[] = [];
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      const absolute = join(dir, entry.name);
      if (entry.isDirectory()) {
        result.push(...(await this.walkFiles(absolute, relative)));
      } else if (entry.isFile()) {
        result.push(relative);
      }
    }
    return result;
  }

  private async dirHasFiles(dir: string): Promise<boolean> {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return false;
      throw error;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (entry.isFile()) return true;
      if (entry.isDirectory() && (await this.dirHasFiles(join(dir, entry.name)))) return true;
    }
    return false;
  }

  private async pathExists(path: string): Promise<boolean> {
    try {
      await lstat(path);
      return true;
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return false;
      throw error;
    }
  }

  private async pruneEmptyDirs(dir: string, isRoot: boolean): Promise<void> {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
      await this.pruneEmptyDirs(join(dir, entry.name), false);
    }
    if (!isRoot) {
      try {
        const remaining = await readdir(dir);
        if (remaining.length === 0) await rmdir(dir);
      } catch (error) {
        const code = errorCode(error);
        if (code !== 'ENOENT' && code !== 'ENOTEMPTY') throw error;
      }
    }
  }

  private async makeBackupPath(targetDir: string, attempt: number): Promise<string> {
    const suffix = `${process.pid}-${Date.now()}-${attempt}-${this.backupCounter}`;
    this.backupCounter += 1;
    const candidate = join(dirname(targetDir), `.${basename(targetDir)}.vento-backup-${suffix}`);
    if (await this.pathExists(candidate)) return this.makeBackupPath(targetDir, attempt + 1);
    return candidate;
  }

  async read(path: string): Promise<Uint8Array | null> {
    const absolute = this.resolveFilePath(path);
    await this.assertNoSymlinkComponents(absolute);
    this.readCalls += 1;
    try {
      const data = await readFile(absolute);
      return copyBytes(new Uint8Array(data));
    } catch (error) {
      const code = errorCode(error);
      if (code === 'ENOENT' || code === 'EISDIR') return null;
      throw error;
    }
  }

  async write(path: string, data: Uint8Array): Promise<void> {
    const absolute = this.resolveFilePath(path);
    assertBytes(data);
    await this.assertNoSymlinkComponents(absolute);
    this.writeCalls += 1;
    await mkdir(dirname(absolute), { recursive: true });
    await writeFile(absolute, data);
  }

  async append(path: string, data: Uint8Array): Promise<void> {
    const absolute = this.resolveFilePath(path);
    assertBytes(data);
    this.appendCalls += 1;
    if (!this.supportsAppend) {
      throw new PackStorageError('APPEND_UNSUPPORTED', 'Storage does not support append');
    }
    await this.assertNoSymlinkComponents(absolute);
    await mkdir(dirname(absolute), { recursive: true });
    await appendFile(absolute, data);
  }

  async stat(path: string): Promise<{ readonly size: number } | null> {
    const absolute = this.resolveFilePath(path);
    await this.assertNoSymlinkComponents(absolute);
    try {
      const info = await lstat(absolute);
      if (!info.isFile()) return null;
      return { size: info.size };
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return null;
      throw error;
    }
  }

  async remove(path: string): Promise<void> {
    const absolute = this.resolveFilePath(path);
    await this.assertNoSymlinkComponents(absolute);
    try {
      await unlink(absolute);
    } catch (error) {
      const code = errorCode(error);
      if (code === 'ENOENT') return;
      throw error;
    }
  }

  async removePrefix(prefix: string): Promise<void> {
    assertPrefix(prefix, false);
    this.removePrefixCalls += 1;
    const files = await this.walkFiles(this.rootDir, '');
    for (const key of files) {
      if (!key.startsWith(prefix)) continue;
      const absolute = resolve(this.rootDir, ...key.split('/'));
      this.assertInsideRoot(absolute, 'prefix entry');
      try {
        await unlink(absolute);
      } catch (error) {
        if (errorCode(error) !== 'ENOENT') throw error;
      }
    }
    await this.pruneEmptyDirs(this.rootDir, true);
  }

  async renamePrefix(fromPrefix: string, toPrefix: string): Promise<void> {
    assertPrefix(fromPrefix, false);
    assertPrefix(toPrefix, false);
    this.renameAttempts += 1;
    if (!this.supportsAtomicReplace) {
      throw new PackStorageError(
        'ATOMIC_REPLACE_UNSUPPORTED',
        'Storage does not support atomic prefix replacement',
      );
    }
    if (fromPrefix === toPrefix || toPrefix.startsWith(fromPrefix)) {
      throw new PackStorageError(
        'INVALID_PATH',
        `renamePrefix target must not equal or be nested under source: ${fromPrefix} -> ${toPrefix}`,
      );
    }
    const fromDir = this.resolveDirectoryPrefix(fromPrefix);
    const toDir = this.resolveDirectoryPrefix(toPrefix);
    await this.assertNoSymlinkComponents(fromDir);
    await this.assertNoSymlinkComponents(toDir);

    const fromNestedInTo = fromPrefix.startsWith(toPrefix);
    const nestedRelSegments = fromNestedInTo
      ? fromPrefix
          .slice(toPrefix.length)
          .replace(/\/+$/, '')
          .split('/')
          .filter((segment) => segment.length > 0)
      : [];
    const initialSourceDir =
      fromNestedInTo && nestedRelSegments.length > 0
        ? join(toDir, ...nestedRelSegments)
        : fromDir;

    if (!(await this.dirHasFiles(initialSourceDir))) {
      throw new PackStorageError('SOURCE_NOT_FOUND', `No files under prefix: ${fromPrefix}`);
    }

    if (this.failBeforeBackupRemaining > 0) {
      this.failBeforeBackupRemaining -= 1;
      this.injectedRenameFailures += 1;
      throw new PackStorageError(
        'INJECTED_FAILURE',
        `Injected rename failure before backup: ${fromPrefix} -> ${toPrefix}`,
      );
    }

    await mkdir(dirname(toDir), { recursive: true });
    const backupDir = await this.makeBackupPath(toDir, 0);
    let backupCreated = false;
    let actualSource = initialSourceDir;

    try {
      if (await this.pathExists(toDir)) {
        await rename(toDir, backupDir);
        backupCreated = true;
        if (fromNestedInTo && nestedRelSegments.length > 0) {
          actualSource = join(backupDir, ...nestedRelSegments);
        }
      } else if (fromNestedInTo) {
        throw new PackStorageError('SOURCE_NOT_FOUND', `Source prefix missing: ${fromPrefix}`);
      }

      if (!(await this.dirHasFiles(actualSource))) {
        throw new PackStorageError('SOURCE_NOT_FOUND', `No files under prefix: ${fromPrefix}`);
      }

      if (this.failAfterBackupRemaining > 0) {
        this.failAfterBackupRemaining -= 1;
        this.injectedRenameFailures += 1;
        throw new PackStorageError(
          'INJECTED_FAILURE',
          `Injected rename failure after backup: ${fromPrefix} -> ${toPrefix}`,
        );
      }

      await rename(actualSource, toDir);
    } catch (error) {
      if (backupCreated) {
        try {
          await rename(backupDir, toDir);
          this.backupRestores += 1;
        } catch (restoreError) {
          throw new Error(
            `renamePrefix failed (${errorMessage(error)}) and restoring backup ${backupDir} failed (${errorMessage(restoreError)})`,
          );
        }
      }
      throw error;
    }

    this.renameSuccesses += 1;
    if (backupCreated) {
      await rm(backupDir, { recursive: true, force: true });
    }
  }

  async list(prefix: string): Promise<readonly string[]> {
    assertPrefix(prefix, true);
    const files = await this.walkFiles(this.rootDir, '');
    return files.filter((key) => key.startsWith(prefix)).sort();
  }
}
