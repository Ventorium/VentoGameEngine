/**
 * 资源包存储抽象与 Headless 内存实现。
 *
 * 路径约定：所有键都是存储根下的 POSIX 相对路径（无绝对路径、反斜杠、空段、`.`/`..` 段）。
 * 前缀操作（`list` / `removePrefix` / `renamePrefix`）按原始字符串前缀匹配；
 * 目录语义请带结尾 `/`（例如 `packs/`、`packs/foo/`）。
 */

/** 存储错误码。 */
export type PackStorageErrorCode =
  | 'INVALID_PATH'
  | 'INVALID_DATA'
  | 'APPEND_UNSUPPORTED'
  | 'ATOMIC_REPLACE_UNSUPPORTED'
  | 'SOURCE_NOT_FOUND'
  | 'CAPACITY_EXCEEDED'
  | 'INJECTED_FAILURE';

/** 存储层错误（实现可在失败时抛出；服务层负责转换为 `ServiceResult` 错误）。 */
export class PackStorageError extends Error {
  readonly code: PackStorageErrorCode;

  constructor(code: PackStorageErrorCode, message: string) {
    super(message);
    this.name = 'PackStorageError';
    this.code = code;
  }
}

/**
 * 异步文件/前缀存储抽象。
 *
 * 实现约定：
 * - `append`：`supportsAppend === false` 时抛出 `PackStorageError('APPEND_UNSUPPORTED')`；支持时若文件不存在则创建；
 * - `remove`：不存在时幂等成功；`removePrefix`：删除所有以 `prefix` 开头的键，幂等；
 * - `renamePrefix(from, to)`：**逻辑原子替换目标前缀**——所有 `from` 下的键移动到 `to` 下同名后缀，
 *   原 `to` 下所有键（含嵌套在 `to` 下的 `from` 自身）被替换；失败时 `to` 必须保持原样（`supportsAtomicReplace` 保证）；
 *   若 `from` 下无键抛出 `SOURCE_NOT_FOUND` 且不修改目标；
 * - `list(prefix)`：返回所有以 `prefix` 开头的键，按字典序升序。
 */
export interface PackStorage {
  readonly supportsAppend: boolean;
  readonly supportsAtomicReplace: boolean;

  read(path: string): Promise<Uint8Array | null>;
  write(path: string, data: Uint8Array): Promise<void>;
  append(path: string, data: Uint8Array): Promise<void>;
  stat(path: string): Promise<{ readonly size: number } | null>;
  remove(path: string): Promise<void>;
  removePrefix(prefix: string): Promise<void>;
  renamePrefix(fromPrefix: string, toPrefix: string): Promise<void>;
  list(prefix: string): Promise<readonly string[]>;
}

function validatePathSyntax(path: string, allowTrailingSlash: boolean): boolean {
  if (typeof path !== 'string' || path.length === 0) return false;
  if (path.startsWith('/')) return false;
  if (path.includes('\\')) return false;
  for (let i = 0; i < path.length; i += 1) {
    const code = path.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  let trimmed = path;
  if (trimmed.endsWith('/')) {
    if (!allowTrailingSlash) return false;
    trimmed = trimmed.slice(0, -1);
    if (trimmed.length === 0) return false;
  }
  if (trimmed.endsWith('/')) return false;
  const segments = trimmed.split('/');
  for (const segment of segments) {
    if (segment.length === 0) return false;
    if (segment === '.' || segment === '..') return false;
  }
  return true;
}

function assertStoragePath(path: string): void {
  if (!validatePathSyntax(path, false)) {
    throw new PackStorageError('INVALID_PATH', `Invalid storage path: ${String(path)}`);
  }
}

function assertStoragePrefix(prefix: string, allowEmpty: boolean): void {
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

/** `MemoryPackStorage` 支持的操作名。 */
export type MemoryStorageOperation =
  | 'read'
  | 'write'
  | 'append'
  | 'stat'
  | 'remove'
  | 'removePrefix'
  | 'renamePrefix'
  | 'list';

/** 操作记录（按调用顺序追加；失败尝试也会记录）。 */
export interface MemoryStorageOperationRecord {
  readonly operation: MemoryStorageOperation;
  readonly path?: string;
  readonly prefix?: string;
  readonly fromPrefix?: string;
  readonly toPrefix?: string;
  readonly byteLength?: number;
}

/** 失败注入规则。 */
export interface MemoryStorageFailureRule {
  readonly operation: MemoryStorageOperation;
  /** 仅当本次操作的主路径/前缀以该字符串开头时匹配（缺省匹配全部）。 */
  readonly pathPrefix?: string;
  /** 匹配时失败的次数（默认 1）。 */
  readonly times?: number;
  readonly message?: string;
}

/** 快照条目（数据为副本）。 */
export interface MemoryPackStorageSnapshotEntry {
  readonly path: string;
  readonly data: Uint8Array;
}

/** `MemoryPackStorage` 构造选项。 */
export interface MemoryPackStorageOptions {
  /** 默认 `true`。设为 `false` 用于测试能力降级。 */
  readonly supportsAppend?: boolean;
  /** 默认 `true`。设为 `false` 用于测试能力降级；原子替换始终失败且不修改目标。 */
  readonly supportsAtomicReplace?: boolean;
  /** 可选模拟容量上限（字节）；`write`/`append`/`renamePrefix` 超出时抛 `CAPACITY_EXCEEDED` 且不修改。 */
  readonly capacityBytes?: number;
  /** 初始化失败注入规则。 */
  readonly failures?: readonly MemoryStorageFailureRule[];
}

interface FailureState {
  readonly rule: MemoryStorageFailureRule;
  remaining: number;
}

/**
 * Headless 内存存储：`Map<string, Uint8Array>` 实现。
 *
 * - 支持 append 与原子 `renamePrefix`（基于整表构建后一次性提交；失败时旧状态完全不变）；
 * - 可配置 `supportsAppend` / `supportsAtomicReplace` 为 `false` 测试能力降级；
 * - 可注入失败、记录操作顺序、读取快照用于断言"无半成品/旧包保留"。
 */
export class MemoryPackStorage implements PackStorage {
  private files = new Map<string, Uint8Array>();
  private readonly operationsLog: MemoryStorageOperationRecord[] = [];
  private readonly failureStates: FailureState[] = [];
  private readonly appendEnabled: boolean;
  private readonly atomicReplaceEnabled: boolean;
  private readonly capacityBytes: number | undefined;

  constructor(options: MemoryPackStorageOptions = {}) {
    this.appendEnabled = options.supportsAppend ?? true;
    this.atomicReplaceEnabled = options.supportsAtomicReplace ?? true;
    if (options.capacityBytes !== undefined) {
      if (
        typeof options.capacityBytes !== 'number' ||
        !Number.isSafeInteger(options.capacityBytes) ||
        options.capacityBytes < 0
      ) {
        throw new RangeError('capacityBytes must be a non-negative safe integer');
      }
      this.capacityBytes = options.capacityBytes;
    }
    for (const rule of options.failures ?? []) this.injectFailure(rule);
  }

  get supportsAppend(): boolean {
    return this.appendEnabled;
  }

  get supportsAtomicReplace(): boolean {
    return this.atomicReplaceEnabled;
  }

  /** 当前存储的总字节数（所有键的数据长度之和）。 */
  get usedBytes(): number {
    let total = 0;
    for (const value of this.files.values()) total += value.length;
    return total;
  }

  /** 已记录的操作（副本）。 */
  get operations(): readonly MemoryStorageOperationRecord[] {
    return this.operationsLog.slice();
  }

  clearOperations(): void {
    this.operationsLog.length = 0;
  }

  /** 追加一条失败注入规则（测试用）。 */
  injectFailure(rule: MemoryStorageFailureRule): void {
    this.failureStates.push({ rule, remaining: rule.times ?? 1 });
  }

  clearFailures(): void {
    this.failureStates.length = 0;
  }

  /** 读取全部文件快照（路径升序，数据为副本；不记录操作）。 */
  snapshot(): readonly MemoryPackStorageSnapshotEntry[] {
    const paths = [...this.files.keys()].sort();
    return paths.map((path) => ({
      path,
      data: copyBytes(this.files.get(path) ?? new Uint8Array(0)),
    }));
  }

  private record(entry: MemoryStorageOperationRecord): void {
    this.operationsLog.push(entry);
  }

  private maybeFail(operation: MemoryStorageOperation, primaryPath: string): void {
    for (const state of this.failureStates) {
      if (state.remaining <= 0) continue;
      if (state.rule.operation !== operation) continue;
      if (state.rule.pathPrefix !== undefined && !primaryPath.startsWith(state.rule.pathPrefix)) {
        continue;
      }
      state.remaining -= 1;
      throw new PackStorageError(
        'INJECTED_FAILURE',
        state.rule.message ?? `Injected storage failure: ${operation}(${primaryPath})`,
      );
    }
  }

  private checkCapacity(nextTotal: number): void {
    if (this.capacityBytes !== undefined && nextTotal > this.capacityBytes) {
      throw new PackStorageError(
        'CAPACITY_EXCEEDED',
        `Storage capacity ${this.capacityBytes} bytes exceeded (need ${nextTotal} bytes)`,
      );
    }
  }

  async read(path: string): Promise<Uint8Array | null> {
    assertStoragePath(path);
    this.record({ operation: 'read', path });
    this.maybeFail('read', path);
    const value = this.files.get(path);
    return value === undefined ? null : copyBytes(value);
  }

  async write(path: string, data: Uint8Array): Promise<void> {
    assertStoragePath(path);
    assertBytes(data);
    this.record({ operation: 'write', path, byteLength: data.length });
    this.maybeFail('write', path);
    const previous = this.files.get(path);
    const delta = data.length - (previous?.length ?? 0);
    this.checkCapacity(this.usedBytes + delta);
    this.files.set(path, copyBytes(data));
  }

  async append(path: string, data: Uint8Array): Promise<void> {
    assertStoragePath(path);
    assertBytes(data);
    this.record({ operation: 'append', path, byteLength: data.length });
    if (!this.appendEnabled) {
      throw new PackStorageError('APPEND_UNSUPPORTED', 'Storage does not support append');
    }
    this.maybeFail('append', path);
    this.checkCapacity(this.usedBytes + data.length);
    const previous = this.files.get(path);
    if (previous === undefined) {
      this.files.set(path, copyBytes(data));
      return;
    }
    const combined = new Uint8Array(previous.length + data.length);
    combined.set(previous, 0);
    combined.set(data, previous.length);
    this.files.set(path, combined);
  }

  async stat(path: string): Promise<{ readonly size: number } | null> {
    assertStoragePath(path);
    this.record({ operation: 'stat', path });
    this.maybeFail('stat', path);
    const value = this.files.get(path);
    return value === undefined ? null : { size: value.length };
  }

  async remove(path: string): Promise<void> {
    assertStoragePath(path);
    this.record({ operation: 'remove', path });
    this.maybeFail('remove', path);
    this.files.delete(path);
  }

  async removePrefix(prefix: string): Promise<void> {
    assertStoragePrefix(prefix, false);
    this.record({ operation: 'removePrefix', prefix });
    this.maybeFail('removePrefix', prefix);
    const next = new Map(this.files);
    for (const key of this.files.keys()) {
      if (key.startsWith(prefix)) next.delete(key);
    }
    this.files = next;
  }

  async renamePrefix(fromPrefix: string, toPrefix: string): Promise<void> {
    assertStoragePrefix(fromPrefix, false);
    assertStoragePrefix(toPrefix, false);
    this.record({ operation: 'renamePrefix', fromPrefix, toPrefix });
    if (!this.atomicReplaceEnabled) {
      throw new PackStorageError(
        'ATOMIC_REPLACE_UNSUPPORTED',
        'Storage does not support atomic prefix replacement',
      );
    }
    this.maybeFail('renamePrefix', fromPrefix);
    if (fromPrefix === toPrefix || toPrefix.startsWith(fromPrefix)) {
      throw new PackStorageError(
        'INVALID_PATH',
        `renamePrefix target must not equal or be nested under source: ${fromPrefix} -> ${toPrefix}`,
      );
    }

    const sourceEntries: [string, Uint8Array][] = [];
    for (const [key, value] of this.files) {
      if (key.startsWith(fromPrefix)) sourceEntries.push([key, value]);
    }
    if (sourceEntries.length === 0) {
      throw new PackStorageError('SOURCE_NOT_FOUND', `No entries under prefix: ${fromPrefix}`);
    }

    // 整表构建后一次性提交：任何异常都发生在 this.files 替换之前，旧目标保持不变。
    const next = new Map<string, Uint8Array>();
    for (const [key, value] of this.files) {
      if (key.startsWith(fromPrefix)) continue;
      if (key.startsWith(toPrefix)) continue;
      next.set(key, value);
    }
    for (const [key, value] of sourceEntries) {
      const suffix = key.slice(fromPrefix.length);
      next.set(toPrefix + suffix, value);
    }

    let nextTotal = 0;
    for (const value of next.values()) nextTotal += value.length;
    this.checkCapacity(nextTotal);
    this.files = next;
  }

  async list(prefix: string): Promise<readonly string[]> {
    assertStoragePrefix(prefix, true);
    this.record({ operation: 'list', prefix });
    this.maybeFail('list', prefix);
    return [...this.files.keys()].filter((key) => key.startsWith(prefix)).sort();
  }
}
