/**
 * Android WebView 文件系统实现（FilePlatform）。
 *
 * 映射注入原生桥的文件方法（真实容器操作 app 私有目录与只读 assets）：
 * - `getUserDataPath()` → 用户文件根目录（app 私有目录下的子目录）；
 * - `readFile(path, scope)` → 读取资源包（只读）或用户文件，内容以 base64 文本
 *   传输（兼容 `@JavascriptInterface` 只传字符串的限制），也接受字节缓冲；
 * - `writeFile(path, base64)` / `deleteFile(path)` / `fileExists(path, scope)` /
 *   `stat(path, scope)` / `getQuota()`。
 *
 * 路径与安全：
 * - 资源包路径规范化为无前导 `/` 的根相对路径，拒绝 `.` / `..` / 协议 / 反斜杠；
 * - 用户文件必须是相对路径，拒绝绝对路径、盘符、协议、`.` / `..` / 空段；
 *   一律以 `userDataPath` 拼接后交给桥，桥侧（容器）仍需以规范路径校验私有目录边界；
 * - 适配器不使用任何全局文件 / 编码 API，base64 为纯 JS 实现。
 */

import { EngineError } from '@ventogame/core';

import type { FilePlatform, FileScope } from '@ventogame/platform';

import {
  capabilityUnavailable,
  decodeBase64,
  describeValue,
  encodeBase64,
  errorMessage,
  invalidArgument,
  isArrayBufferLike,
  isArrayBufferViewLike,
  isRecord,
  readNonNegativeNumber,
  wrapRuntimeError,
} from './internal';

import type {
  AndroidWebViewBridgeLike,
  AndroidWebViewFileScope,
  AndroidWebViewRuntime,
  AndroidWebViewStatLike,
} from './runtime';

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
  if (path.includes('\\')) {
    throw invalidArgument('package file path must not contain backslashes', { path });
  }
  const segments = path.split('/');
  const cleaned: string[] = [];
  for (const segment of segments) {
    if (segment === '') continue;
    if (segment === '.' || segment === '..') {
      throw invalidArgument(
        'package file path must not contain relative segments "." or ".."',
        { path },
        '资源包路径从包根目录写起，例如 assets/a.bin；不支持 ./ 或 ../ 相对写法',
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
  if (path.includes('://') || path.startsWith('/') || path.includes('\\')) {
    throw invalidArgument(
      'user file path must be relative and must not include a protocol, absolute path or backslash',
      { path },
      '传入相对用户文件路径；由 FilePlatform 使用 userDataPath 拼接，禁止硬编码平台路径协议或绝对路径',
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
  return trimmed.length === 0 ? `/${relative}` : `${trimmed}/${relative}`;
}

function readErrorCode(err: unknown): string | number | null {
  if (!isRecord(err)) return null;
  const raw = err.code ?? err.errno ?? err.errorCode;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string') return raw;
  return null;
}

function errorName(err: unknown): string {
  if (err instanceof Error) return err.name;
  if (isRecord(err) && typeof err.name === 'string') return err.name;
  return '';
}

function isNotFoundFsError(err: unknown): boolean {
  const code = readErrorCode(err);
  if (code === 'NOT_FOUND' || code === 'ENOENT' || code === 1300002) return true;
  const name = errorName(err);
  if (name === 'NotFoundError' || name === 'FileNotFoundException') return true;
  const msg = errorMessage(err).toLowerCase();
  return (
    msg.includes('not found') ||
    msg.includes('no such file') ||
    msg.includes('not exist') ||
    msg.includes('enoent')
  );
}

function isOutOfMemoryFsError(err: unknown): boolean {
  const code = readErrorCode(err);
  if (code === 'OUT_OF_MEMORY' || code === 'ENOSPC' || code === 'ENOMEM') return true;
  const msg = errorMessage(err).toLowerCase();
  return (
    msg.includes('no space left') ||
    msg.includes('quota exceeded') ||
    msg.includes('out of memory')
  );
}

function mapFsError(
  operation: string,
  err: unknown,
  details: Readonly<Record<string, unknown>>,
): EngineError {
  if (err instanceof EngineError) return err;
  const code = readErrorCode(err);
  const errMsg = errorMessage(err);
  const mergedDetails: Record<string, unknown> = {
    operation,
    ...details,
    errMsg,
    ...(code === null ? {} : { code }),
  };
  if (isNotFoundFsError(err)) {
    return new EngineError('NOT_FOUND', `android webview fs ${operation} failed: file not found`, {
      cause: err,
      details: mergedDetails,
      hint: '确认路径是否存在；资源包路径相对资源根目录，用户文件路径由 userDataPath 拼接',
    });
  }
  if (isOutOfMemoryFsError(err)) {
    return new EngineError('OUT_OF_MEMORY', `android webview fs ${operation} failed: storage limit exceeded`, {
      cause: err,
      details: mergedDetails,
      hint: '释放不再使用的用户文件，或检查设备可用存储空间',
    });
  }
  return new EngineError('INTERNAL', `android webview fs ${operation} failed: ${errMsg}`, {
    cause: err,
    details: mergedDetails,
    hint: '检查原生桥文件实现、私有目录权限与路径边界校验',
  });
}

function decodeFileData(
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
  if (typeof data === 'string') {
    const decoded = decodeBase64(data);
    if (decoded === null) {
      throw new EngineError('INTERNAL', `android webview fs ${operation} returned invalid base64 file data`, {
        details: { ...details, length: data.length },
        hint: '原生桥 readFile 以 base64 字符串返回文件内容时必须为合法标准 base64',
      });
    }
    return decoded;
  }
  throw new EngineError('INTERNAL', `android webview fs ${operation} did not return file data`, {
    details: { ...details, received: describeValue(data) },
    hint: 'bridge.readFile 应返回 base64 字符串、ArrayBuffer 或 ArrayBufferView',
  });
}

export class AndroidWebViewFilePlatform implements FilePlatform {
  readonly userDataPath: string;
  private readonly bridge: AndroidWebViewBridgeLike | null;
  private readonly initError: EngineError | null;

  constructor(runtime: AndroidWebViewRuntime) {
    const bridge = runtime.bridge ?? null;
    this.bridge = bridge;
    const getUserDataPath = bridge?.getUserDataPath;
    if (bridge === null || typeof getUserDataPath !== 'function') {
      this.userDataPath = '';
      this.initError = null;
      return;
    }
    let rawPath: unknown;
    try {
      rawPath = getUserDataPath.call(bridge);
    } catch (err) {
      this.userDataPath = '';
      this.initError = wrapRuntimeError(
        'getUserDataPath',
        err,
        undefined,
        '检查原生桥是否已初始化 app 私有目录；用户文件能力将如实不可用',
      );
      return;
    }
    if (typeof rawPath !== 'string' || rawPath.length === 0) {
      this.userDataPath = '';
      this.initError = new EngineError(
        'INTERNAL',
        'android webview bridge.getUserDataPath() did not return a non-empty string',
        {
          details: { received: describeValue(rawPath) },
          hint: 'getUserDataPath 应同步返回 app 私有目录下用户文件根目录的绝对路径字符串',
        },
      );
      return;
    }
    this.userDataPath = rawPath;
    this.initError = null;
  }

  /** 能否读取资源包内文件（需要 bridge.readFile）。 */
  get packageFilesAvailable(): boolean {
    return this.bridge !== null && typeof this.bridge.readFile === 'function';
  }

  /** 能否读写用户文件（需要 getUserDataPath 成功、readFile 与 writeFile）。 */
  get userFileSystemAvailable(): boolean {
    const bridge = this.bridge;
    return (
      this.initError === null &&
      this.userDataPath.length > 0 &&
      bridge !== null &&
      typeof bridge.readFile === 'function' &&
      typeof bridge.writeFile === 'function'
    );
  }

  async readPackageFile(path: string): Promise<ArrayBuffer> {
    const bridge = this.requirePackageFiles('readPackageFile');
    const normalized = normalizePackagePath(path);
    return await this.readRawFile(bridge, normalized, 'package', 'readPackageFile', {
      path: normalized,
      scope: 'package',
    });
  }

  async readUserFile(path: string): Promise<ArrayBuffer> {
    const bridge = this.requireUserFileSystem('readUserFile');
    const relative = normalizeUserRelativePath(path);
    const fullPath = joinUserPath(this.userDataPath, relative);
    return await this.readRawFile(bridge, fullPath, 'user', 'readUserFile', {
      path: relative,
      resolvedPath: fullPath,
      scope: 'user',
    });
  }

  async writeUserFile(path: string, data: ArrayBuffer): Promise<void> {
    const bridge = this.requireUserFileSystem('writeUserFile');
    const relative = normalizeUserRelativePath(path);
    if (!isArrayBufferLike(data)) {
      throw invalidArgument('user file data must be an ArrayBuffer', {
        path: 'data',
        received: describeValue(data),
      });
    }
    if (typeof bridge.writeFile !== 'function') {
      throw capabilityUnavailable(
        'filesystem.writeUserFile',
        'android webview runtime.bridge does not provide writeFile',
        '注入提供 bridge.writeFile 的 AndroidWebViewRuntime（真实接入由容器写入 app 私有目录）',
      );
    }
    const fullPath = joinUserPath(this.userDataPath, relative);
    const base64 = encodeBase64(data);
    try {
      await bridge.writeFile.call(bridge, fullPath, base64);
    } catch (err) {
      throw mapFsError('writeFile', err, { path: relative, resolvedPath: fullPath, scope: 'user' });
    }
  }

  async removeUserFile(path: string): Promise<void> {
    const bridge = this.requireUserFileSystem('removeUserFile');
    const relative = normalizeUserRelativePath(path);
    if (typeof bridge.deleteFile !== 'function') {
      throw capabilityUnavailable(
        'filesystem.removeUserFile',
        'android webview runtime.bridge does not provide deleteFile',
        '注入提供 bridge.deleteFile 的 AndroidWebViewRuntime（真实接入由容器删除 app 私有目录文件）',
      );
    }
    const fullPath = joinUserPath(this.userDataPath, relative);
    try {
      await bridge.deleteFile.call(bridge, fullPath);
    } catch (err) {
      throw mapFsError('deleteFile', err, { path: relative, resolvedPath: fullPath, scope: 'user' });
    }
  }

  async exists(path: string, scope: FileScope = 'user'): Promise<boolean> {
    if (scope !== 'package' && scope !== 'user') {
      throw invalidArgument('file scope must be "package" or "user"', {
        path: 'scope',
        received: describeValue(scope),
      });
    }
    const fileScope: AndroidWebViewFileScope = scope;
    let bridge: AndroidWebViewBridgeLike;
    let target: string;
    if (scope === 'package') {
      bridge = this.requirePackageFiles('exists');
      target = normalizePackagePath(path);
    } else {
      bridge = this.requireUserFileSystem('exists');
      target = joinUserPath(this.userDataPath, normalizeUserRelativePath(path));
    }

    if (typeof bridge.fileExists === 'function') {
      let value: unknown;
      try {
        value = await bridge.fileExists.call(bridge, target, fileScope);
      } catch (err) {
        if (isNotFoundFsError(err)) return false;
        throw mapFsError('fileExists', err, { path: target, scope });
      }
      if (typeof value !== 'boolean') {
        throw new EngineError('INTERNAL', 'android webview bridge.fileExists() did not return a boolean', {
          details: { path: target, scope, received: describeValue(value) },
          hint: 'fileExists 必须返回 boolean',
        });
      }
      return value;
    }

    if (typeof bridge.stat === 'function') {
      let value: unknown;
      try {
        value = await bridge.stat.call(bridge, target, fileScope);
      } catch (err) {
        if (isNotFoundFsError(err)) return false;
        throw mapFsError('stat', err, { path: target, scope });
      }
      if (value === null || value === undefined) return false;
      if (!isRecord(value)) {
        throw new EngineError('INTERNAL', 'android webview bridge.stat() did not return an object or null', {
          details: { path: target, scope, received: describeValue(value) },
          hint: 'stat 应返回 { size?, exists?, isDirectory? } 或 null',
        });
      }
      const stat = value as AndroidWebViewStatLike;
      if (stat.exists !== undefined) {
        if (typeof stat.exists !== 'boolean') {
          throw new EngineError('INTERNAL', 'android webview bridge.stat() exists field must be a boolean', {
            details: { path: target, scope, received: describeValue(stat.exists) },
          });
        }
        return stat.exists;
      }
      return true;
    }

    throw capabilityUnavailable(
      'filesystem.exists',
      'android webview runtime.bridge does not provide fileExists or stat',
      '注入提供 bridge.fileExists 或 bridge.stat 的 AndroidWebViewRuntime',
      { path: target, scope },
    );
  }

  async getQuota(): Promise<{ total: number; used: number }> {
    const bridge = this.requireUserFileSystem('getQuota');
    if (typeof bridge.getQuota !== 'function') {
      throw capabilityUnavailable(
        'filesystem.getQuota',
        'android webview runtime.bridge does not provide getQuota',
        '注入提供 bridge.getQuota 的 AndroidWebViewRuntime（真实接入可返回设备分区容量与用户目录已用字节）',
      );
    }
    let raw: unknown;
    try {
      raw = await bridge.getQuota.call(bridge);
    } catch (err) {
      throw mapFsError('getQuota', err, { scope: 'user' });
    }
    if (!isRecord(raw)) {
      throw new EngineError('INTERNAL', 'android webview bridge.getQuota() did not return an object', {
        details: { received: describeValue(raw) },
        hint: 'getQuota 应返回 { total, used }（字节，非负有限数）',
      });
    }
    const total = readNonNegativeNumber(raw.total);
    const used = readNonNegativeNumber(raw.used);
    if (total === null || used === null) {
      throw new EngineError('INTERNAL', 'android webview bridge.getQuota() returned invalid total / used', {
        details: { total: raw.total, used: raw.used },
        hint: 'total 与 used 必须是非负有限数（字节）',
      });
    }
    return { total, used };
  }

  private async readRawFile(
    bridge: AndroidWebViewBridgeLike,
    targetPath: string,
    scope: AndroidWebViewFileScope,
    operation: string,
    details: Readonly<Record<string, unknown>>,
  ): Promise<ArrayBuffer> {
    if (typeof bridge.readFile !== 'function') {
      throw capabilityUnavailable(
        'filesystem',
        `android webview runtime.bridge does not provide readFile for ${operation}`,
        '注入提供 bridge.readFile 的 AndroidWebViewRuntime（真实接入由容器读取私有目录或 assets）',
      );
    }
    let data: unknown;
    try {
      data = await bridge.readFile.call(bridge, targetPath, scope);
    } catch (err) {
      throw mapFsError('readFile', err, details);
    }
    return decodeFileData(data, operation, details);
  }

  private requirePackageFiles(operation: string): AndroidWebViewBridgeLike {
    const bridge = this.bridge;
    if (bridge === null || typeof bridge.readFile !== 'function') {
      throw capabilityUnavailable(
        'packageFiles',
        `android webview runtime.bridge does not provide package file read capability for ${operation}`,
        '注入提供 bridge.readFile 的 AndroidWebViewRuntime（真实接入由容器读取 assets 内的资源包）',
      );
    }
    return bridge;
  }

  private requireUserFileSystem(operation: string): AndroidWebViewBridgeLike {
    if (this.initError !== null) throw this.initError;
    const bridge = this.bridge;
    if (!this.userFileSystemAvailable || bridge === null) {
      throw capabilityUnavailable(
        'userFileSystem',
        `android webview runtime.bridge does not provide user file system capability for ${operation}`,
        '注入提供 bridge.getUserDataPath + readFile + writeFile 的 AndroidWebViewRuntime（真实接入操作 app 私有目录）',
      );
    }
    return bridge;
  }
}
