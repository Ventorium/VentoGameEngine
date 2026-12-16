/**
 * WeChat 文件系统实现（FilePlatform）。
 *
 * 映射镜像核实的同步文件 API：
 * - `getFileSystemManager()` → `readFileSync` / `writeFileSync` / `unlinkSync` / `accessSync` /
 *   `statSync`（`env.USER_DATA_PATH` 为用户文件根目录）；
 * - 代码包文件只读，路径从项目根目录写起（镜像：`/a/b/c`、`a/b/c` 合法，`./a/b/c`
 *   与 `../a/b/c` 非法），适配器规范化为无前导 `/` 的根相对路径；
 * - 用户文件路径必须是相对路径（不含协议 / 绝对路径 / `.` / `..`），一律以
 *   `runtime.env.USER_DATA_PATH` 拼接，**不硬编码 `平台文件协议` 或 `http://`**；
 * - 底层微信错误码映射：1300002 → `NOT_FOUND`，1300202 → `OUT_OF_MEMORY`，其余 `INTERNAL`
 *   并保留 cause / errno / errMsg；
 * - `getQuota()` 通过 `statSync(USER_DATA_PATH, true)` 递归估算已用字节；总配额默认
 *   200MB（镜像文档；可申请提升至 1G），可由构造选项 `userFileQuotaBytes` 覆盖。
 */

import { EngineError } from '@ventogame/core';

import type { FilePlatform, FileScope } from '@ventogame/platform';

import {
  capabilityUnavailable,
  describeValue,
  errorMessage,
  invalidArgument,
  isArrayBufferLike,
  isArrayBufferViewLike,
  isRecord,
  readNonNegativeNumber,
  wrapRuntimeError,
} from './internal';

import type { WeChatFileSystemManagerLike, WeChatRuntime } from './runtime';

/** 镜像文档默认用户文件空间 200MB（可申请提升至 1G；无查询 API）。 */
export const DEFAULT_WECHAT_USER_FILE_QUOTA_BYTES = 200 * 1024 * 1024;

const FS_METHOD_FIELDS = [
  'readFileSync',
  'writeFileSync',
  'unlinkSync',
  'accessSync',
  'statSync',
  'readdirSync',
] as const;

function normalizePackagePath(path: unknown): string {
  if (typeof path !== 'string' || path.trim().length === 0) {
    throw invalidArgument('package file path must be a non-empty string', {
      path: 'path',
      received: describeValue(path),
    });
  }
  if (path.includes('://')) {
    throw invalidArgument('package file path must not include a protocol', { path });
  }
  const segments = path.split('/');
  const cleaned: string[] = [];
  for (const segment of segments) {
    if (segment === '') continue;
    if (segment === '.' || segment === '..') {
      throw invalidArgument(
        'package file path must not contain relative segments "." or ".."',
        { path },
        '代码包路径从项目根目录写起，例如 assets/a.bin；不支持 ./ 或 ../ 相对写法',
      );
    }
    cleaned.push(segment);
  }
  if (cleaned.length === 0) {
    throw invalidArgument('package file path must not be empty', { path });
  }
  return cleaned.join('/');
}

function normalizeUserRelativePath(path: unknown): string {
  if (typeof path !== 'string' || path.trim().length === 0) {
    throw invalidArgument('user file path must be a non-empty string', {
      path: 'path',
      received: describeValue(path),
    });
  }
  if (path.includes('://') || path.startsWith('/') || path.startsWith('\\')) {
    throw invalidArgument(
      'user file path must be relative and must not include a protocol or absolute path',
      { path },
      '传入相对用户文件路径；由 FilePlatform 使用 userDataPath 拼接，禁止硬编码 平台文件协议 等协议',
    );
  }
  if (/^[a-zA-Z]:/.test(path)) {
    throw invalidArgument('user file path must not include a drive prefix', { path });
  }
  const segments = path.split('/');
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw invalidArgument(
        'user file path must not contain empty, "." or ".." segments',
        { path },
        '传入形如 save/slot1.json 的相对路径',
      );
    }
  }
  return segments.join('/');
}

function joinUserPath(root: string, relative: string): string {
  const trimmed = root.replace(/\/+$/, '');
  return `${trimmed}/${relative}`;
}

function readErrCode(err: unknown): number | string | null {
  if (!isRecord(err)) return null;
  const raw = err.errno ?? err.errCode ?? err.code;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string') {
    if (/^\d+$/.test(raw)) return Number(raw);
    if (raw === 'ENOENT') return raw;
  }
  return null;
}

function isNotFoundFsError(err: unknown): boolean {
  if (readErrCode(err) === 1300002 || readErrCode(err) === 'ENOENT') return true;
  const msg = errorMessage(err).toLowerCase();
  return msg.includes('no such file') || msg.includes('not found') || msg.includes('not exist');
}

function mapFsError(
  operation: string,
  err: unknown,
  details: Readonly<Record<string, unknown>>,
): EngineError {
  if (err instanceof EngineError) return err;
  const code = readErrCode(err);
  const errMsg = errorMessage(err);
  const mergedDetails: Record<string, unknown> = {
    operation,
    ...details,
    errMsg,
    ...(code === null ? {} : { errno: code }),
  };
  if (code === 1300002 || isNotFoundFsError(err)) {
    return new EngineError('NOT_FOUND', `wechat fs ${operation} failed: file not found`, {
      cause: err,
      details: mergedDetails,
      hint: '确认路径是否存在；代码包路径相对项目根目录，用户文件路径由 userDataPath 拼接',
    });
  }
  if (code === 1300202) {
    return new EngineError('OUT_OF_MEMORY', `wechat fs ${operation} failed: storage limit exceeded`, {
      cause: err,
      details: mergedDetails,
      hint: '释放不再使用的用户文件，或在平台侧申请更高存储空间（默认 200MB，可申请提升至 1G）',
    });
  }
  return new EngineError('INTERNAL', `wechat fs ${operation} failed: ${errMsg}`, {
    cause: err,
    details: mergedDetails,
    hint: '检查微信文件系统状态、路径权限与错误码（镜像 FileSystemManager 文档）',
  });
}

function ensureArrayBuffer(
  data: unknown,
  operation: string,
  details: Readonly<Record<string, unknown>>,
): ArrayBuffer {
  if (isArrayBufferLike(data)) return data;
  if (isArrayBufferViewLike(data)) {
    const copy = new Uint8Array(data.byteLength);
    copy.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    return copy.buffer;
  }
  throw new EngineError('INTERNAL', `wechat fs ${operation} did not return an ArrayBuffer`, {
    details: { ...details, received: describeValue(data) },
    hint: 'FileSystemManager.readFileSync 不传 encoding 时应返回 ArrayBuffer',
  });
}

export class WeChatFilePlatform implements FilePlatform {
  readonly userDataPath: string;
  private readonly manager: WeChatFileSystemManagerLike | null;
  private readonly managerError: EngineError | null;
  private readonly quotaBytes: number;

  constructor(runtime: WeChatRuntime, quotaBytes?: number) {
    const env = runtime.env;
    const rawPath = isRecord(env) && typeof env.USER_DATA_PATH === 'string' ? env.USER_DATA_PATH : '';
    this.userDataPath = rawPath;
    this.quotaBytes = quotaBytes ?? DEFAULT_WECHAT_USER_FILE_QUOTA_BYTES;

    const getManager = runtime.getFileSystemManager;
    if (typeof getManager !== 'function') {
      this.manager = null;
      this.managerError = null;
      return;
    }
    let raw: unknown;
    try {
      raw = getManager.call(runtime);
    } catch (err) {
      // 构造阶段只校验注入边界，不因宿主 FS 初始化失败阻断其他子平台；
      // 错误保留到具体 FS 调用时如实抛出（INTERNAL + cause），能力字段同时为 false。
      this.manager = null;
      this.managerError = wrapRuntimeError('getFileSystemManager', err);
      return;
    }
    if (!isRecord(raw)) {
      this.manager = null;
      this.managerError = new EngineError(
        'INTERNAL',
        'wechat runtime.getFileSystemManager() did not return an object',
        { hint: 'getFileSystemManager 应返回带 readFileSync / writeFileSync 等方法的 FileSystemManager' },
      );
      return;
    }
    for (const field of FS_METHOD_FIELDS) {
      const value = raw[field];
      if (value === undefined || value === null) continue;
      if (typeof value !== 'function') {
        this.manager = null;
        this.managerError = invalidArgument(
          `wechat FileSystemManager.${field} must be a function when provided`,
          { path: `runtime.getFileSystemManager().${field}`, received: describeValue(value) },
        );
        return;
      }
    }
    this.manager = raw as WeChatFileSystemManagerLike;
    this.managerError = null;
  }

  /** 能否读取代码包内文件（需要 readFileSync）。 */
  get packageFilesAvailable(): boolean {
    return this.manager !== null && typeof this.manager.readFileSync === 'function';
  }

  /** 能否读写用户文件（需要 USER_DATA_PATH 以及 readFileSync / writeFileSync）。 */
  get userFileSystemAvailable(): boolean {
    return (
      this.manager !== null &&
      this.userDataPath.length > 0 &&
      typeof this.manager.readFileSync === 'function' &&
      typeof this.manager.writeFileSync === 'function'
    );
  }

  async readPackageFile(path: string): Promise<ArrayBuffer> {
    this.requirePackageFiles('readPackageFile');
    const normalized = normalizePackagePath(path);
    const manager = this.manager;
    if (manager === null || typeof manager.readFileSync !== 'function') {
      throw this.unavailable('readPackageFile');
    }
    let data: unknown;
    try {
      data = manager.readFileSync.call(manager, normalized);
    } catch (err) {
      throw mapFsError('readFileSync', err, { path: normalized, scope: 'package' });
    }
    return ensureArrayBuffer(data, 'readPackageFile', { path: normalized, scope: 'package' });
  }

  async readUserFile(path: string): Promise<ArrayBuffer> {
    this.requireUserFileSystem('readUserFile');
    const relative = normalizeUserRelativePath(path);
    const manager = this.manager;
    if (manager === null || typeof manager.readFileSync !== 'function') {
      throw this.unavailable('readUserFile');
    }
    const fullPath = joinUserPath(this.userDataPath, relative);
    let data: unknown;
    try {
      data = manager.readFileSync.call(manager, fullPath);
    } catch (err) {
      throw mapFsError('readFileSync', err, { path: relative, resolvedPath: fullPath, scope: 'user' });
    }
    return ensureArrayBuffer(data, 'readUserFile', {
      path: relative,
      resolvedPath: fullPath,
      scope: 'user',
    });
  }

  async writeUserFile(path: string, data: ArrayBuffer): Promise<void> {
    this.requireUserFileSystem('writeUserFile');
    const relative = normalizeUserRelativePath(path);
    if (!isArrayBufferLike(data)) {
      throw invalidArgument('user file data must be an ArrayBuffer', {
        path: 'data',
        received: describeValue(data),
      });
    }
    const manager = this.manager;
    if (manager === null || typeof manager.writeFileSync !== 'function') {
      throw this.unavailable('writeUserFile');
    }
    const fullPath = joinUserPath(this.userDataPath, relative);
    try {
      manager.writeFileSync.call(manager, fullPath, data);
    } catch (err) {
      throw mapFsError('writeFileSync', err, { path: relative, resolvedPath: fullPath, scope: 'user' });
    }
  }

  async removeUserFile(path: string): Promise<void> {
    this.requireUserFileSystem('removeUserFile');
    const relative = normalizeUserRelativePath(path);
    const manager = this.manager;
    if (manager === null || typeof manager.unlinkSync !== 'function') {
      throw this.unavailable('removeUserFile');
    }
    const fullPath = joinUserPath(this.userDataPath, relative);
    try {
      manager.unlinkSync.call(manager, fullPath);
    } catch (err) {
      throw mapFsError('unlinkSync', err, { path: relative, resolvedPath: fullPath, scope: 'user' });
    }
  }

  async exists(path: string, scope: FileScope = 'user'): Promise<boolean> {
    if (scope !== 'package' && scope !== 'user') {
      throw invalidArgument('file scope must be "package" or "user"', {
        path: 'scope',
        received: describeValue(scope),
      });
    }
    let target: string;
    if (scope === 'package') {
      this.requirePackageFiles('exists');
      target = normalizePackagePath(path);
    } else {
      this.requireUserFileSystem('exists');
      const relative = normalizeUserRelativePath(path);
      target = joinUserPath(this.userDataPath, relative);
    }
    const manager = this.manager;
    if (manager === null || typeof manager.accessSync !== 'function') {
      throw capabilityUnavailable(
        'filesystem.exists',
        'wechat FileSystemManager does not provide accessSync',
        '注入提供 accessSync 的 FileSystemManager（真实接入 getFileSystemManager().accessSync）',
        { path, scope },
      );
    }
    try {
      manager.accessSync.call(manager, target);
      return true;
    } catch (err) {
      if (isNotFoundFsError(err)) return false;
      throw mapFsError('accessSync', err, { path: target, scope });
    }
  }

  async getQuota(): Promise<{ total: number; used: number }> {
    this.requireUserFileSystem('getQuota');
    const manager = this.manager;
    if (manager === null || typeof manager.statSync !== 'function') {
      throw capabilityUnavailable(
        'filesystem.getQuota',
        'wechat FileSystemManager does not provide statSync',
        '注入提供 statSync 的 FileSystemManager（真实接入 getFileSystemManager().statSync）',
      );
    }
    let stats: unknown;
    try {
      stats = manager.statSync.call(manager, this.userDataPath, true);
    } catch (err) {
      throw mapFsError('statSync', err, { path: this.userDataPath, scope: 'user' });
    }
    let used = 0;
    if (Array.isArray(stats)) {
      for (const entry of stats) {
        if (!isRecord(entry)) continue;
        const entryStats = entry.stats;
        if (!isRecord(entryStats)) continue;
        if (typeof entryStats.isDirectory === 'function') {
          const dirFn = entryStats.isDirectory;
          if (dirFn.call(entryStats) === true) continue;
        }
        used += readNonNegativeNumber(entryStats.size) ?? 0;
      }
    } else if (isRecord(stats)) {
      const isDirFn = stats.isDirectory;
      const isDir = typeof isDirFn === 'function' && isDirFn.call(stats) === true;
      if (!isDir) used = readNonNegativeNumber(stats.size) ?? 0;
    } else {
      throw new EngineError('INTERNAL', 'wechat FileSystemManager.statSync() returned an unexpected value', {
        details: { received: describeValue(stats), path: this.userDataPath },
        hint: 'statSync(path, true) 对目录应返回 FileStats 数组（{ path, stats }）',
      });
    }
    return { total: this.quotaBytes, used };
  }

  private requirePackageFiles(operation: string): void {
    if (this.managerError !== null) throw this.managerError;
    if (!this.packageFilesAvailable) {
      throw capabilityUnavailable(
        'packageFiles',
        `wechat runtime does not provide package file read capability for ${operation}`,
        '注入提供 getFileSystemManager().readFileSync 的 WeChatRuntime（真实接入映射 getFileSystemManager）',
      );
    }
  }

  private requireUserFileSystem(operation: string): void {
    if (this.managerError !== null) throw this.managerError;
    if (!this.userFileSystemAvailable) {
      throw capabilityUnavailable(
        'userFileSystem',
        `wechat runtime does not provide user file system capability for ${operation}`,
        '注入提供 getFileSystemManager().readFileSync / writeFileSync 与 env.USER_DATA_PATH 的 WeChatRuntime',
      );
    }
  }

  private unavailable(operation: string): EngineError {
    return capabilityUnavailable(
      'filesystem',
      `wechat file system does not provide ${operation}`,
      '注入提供所需 FileSystemManager 同步方法的 WeChatRuntime（真实接入映射 getFileSystemManager()）',
    );
  }
}
