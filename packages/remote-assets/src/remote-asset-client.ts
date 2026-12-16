/**
 * `RemoteAssetClient` — remote-assets 服务的纯核心实现（`RemoteAssetService` 接口）。
 *
 * 依赖通过接口注入（`PackTransport` / `PackStorage`），不依赖 DOM、真实文件系统、定时器或平台 API。
 *
 * 生命周期：
 * 1. 拉取并校验 manifest（版本不匹配 → `PACK_VERSION_MISMATCH`，不动本地）；
 * 2. 本地已持有且内容完全一致 → `ready / already-present`（不下载、不进度）；
 * 3. Storage Budget 预检查（超限 → `PACK_STORAGE_BUDGET_EXCEEDED`，不下载、不改存储）；
 * 4. 下载到 `packs/<packId>/.incoming/`（支持 Range 分块断点续传；每个文件校验 SHA-256 与大小）；
 * 5. 校验失败 → 清理 `.incoming` 并返回 `PACK_CHECKSUM_MISMATCH`（旧已安装包保留）；
 * 6. 全部通过 → 写入 staging manifest → `renamePrefix` 原子替换 `packs/<packId>/` → 返回 `ready / downloaded`。
 *
 * 失败语义（详见 README）：
 * - manifest / 参数 / 版本 / 预算失败：不触碰存储（包含不创建 `.incoming`）；
 * - 校验失败 / 存储失败 / 原子替换失败：清理 `.incoming`，已安装旧包保持原样；
 * - 网络失败（下载阶段）：`resume` 能力可用时保留 `.incoming` 供下次 `fetchPack` 续传（`hasPack` 仍为 `false`），
 *   不可用时清理 `.incoming` 并整体重来。
 */

import type {
  Capability,
  FetchPackOptions,
  PackFileEntry,
  PackPresence,
  PackResult,
  RemoteAssetCapabilities,
  RemoteAssetService,
  ServiceError,
  ServiceErrorCode,
  ServiceName,
  ServiceProgress,
  ServiceResult,
  StorageBudget,
} from '@ventogame/platform-services';

import { parseContentRangeHeader } from './content-range';
import {
  packManifestsEqual,
  packPayloadBytes,
  parsePackManifest,
  serializePackManifest,
} from './manifest';
import { isValidPackId } from './path';
import { formatSha256Checksum } from './sha256';
import { PackStorageError } from './storage';
import type { PackStorage } from './storage';
import type { PackTransport, PackTransportResponse } from './transport';
import { utf8Decode, utf8Encode } from './utf8';
import {
  DEFAULT_RANGE_CHUNK_BYTES,
  DEFAULT_STORAGE_BUDGET_BYTES,
  PACKS_STORAGE_PREFIX,
  defaultPackFileUrl,
  defaultPackManifestUrl,
  packIncomingPrefix,
  packInstalledPrefix,
} from './urls';

const SERVICE_NAME: ServiceName = 'remote-assets';
const STAGING_MANIFEST_FILE = 'manifest.json';

/** manifest URL 构造器（自定义覆盖默认 `${baseUrl}/packs/<packId>/manifest.json`）。 */
export type ManifestUrlBuilder = (packId: string) => string;

/** 包文件 URL 构造器（自定义覆盖默认 `${baseUrl}/packs/<packId>/<encoded path>`）。 */
export type FileUrlBuilder = (packId: string, path: string) => string;

/** `RemoteAssetClient` 构造选项。 */
export interface RemoteAssetClientOptions {
  readonly transport: PackTransport;
  readonly storage: PackStorage;
  /** 当前引擎版本；必须为非空字符串，与 manifest.engineVersion 精确比较。 */
  readonly engineVersion: string;
  /** 当前资源版本；必须为非空字符串，与 manifest.assetVersion 精确比较。 */
  readonly assetVersion: string;
  /** 资源根 URL；缺省时必须同时提供 `manifestUrl` 与 `fileUrl` 构造器。 */
  readonly baseUrl?: string;
  readonly manifestUrl?: ManifestUrlBuilder;
  readonly fileUrl?: FileUrlBuilder;
  /** Storage Budget 总配额（字节）；默认 200 MiB（仅默认值，不代表平台实测配额）。 */
  readonly storageBudgetBytes?: number;
  /** 默认进度回调；单次 `fetchPack` 传入的 `onProgress` 会覆盖它。回调抛错会被忽略，不中断下载。 */
  readonly onProgress?: (progress: ServiceProgress) => void;
  /** 断点续传时单次 Range 请求的最大字节数；默认 64 KiB。 */
  readonly rangeChunkBytes?: number;
}

type ProgressCallback = (progress: ServiceProgress) => void;

interface InFlightEntry {
  readonly callbacks: Set<ProgressCallback>;
  readonly promise: Promise<ServiceResult<PackResult>>;
}

interface ThrownDetails {
  readonly message: string;
  readonly platformCode?: string | number;
  readonly platformMessage?: string;
}

interface StageFileContext {
  readonly packId: string;
  readonly file: PackFileEntry;
  readonly incomingPrefix: string;
  readonly resumeSupported: boolean;
  readonly url: string;
  readonly completedBytes: number;
  readonly report: (loaded: number) => void;
}

function describeThrown(error: unknown): ThrownDetails {
  if (error instanceof Error) {
    const withCode = error as Error & { readonly code?: unknown };
    const platformCode =
      typeof withCode.code === 'string' || typeof withCode.code === 'number'
        ? withCode.code
        : error.name;
    const message = error.message.length > 0 ? error.message : error.name;
    return { message, platformCode, platformMessage: message };
  }
  if (typeof error === 'object' && error !== null) {
    const record = error as {
      readonly code?: unknown;
      readonly name?: unknown;
      readonly message?: unknown;
    };
    const message =
      typeof record.message === 'string'
        ? record.message
        : record.name !== undefined
          ? String(record.name)
          : 'Unknown error';
    const codeCandidate = record.code ?? record.name;
    const platformCode =
      typeof codeCandidate === 'string' || typeof codeCandidate === 'number'
        ? codeCandidate
        : undefined;
    return { message, platformCode, platformMessage: message };
  }
  const message = String(error);
  return { message, platformCode: 'UNKNOWN', platformMessage: message };
}

function makeServiceError(
  code: ServiceErrorCode,
  message: string,
  details?: Readonly<Record<string, unknown>>,
  thrown?: ThrownDetails,
  hint?: string,
): ServiceError {
  return {
    code,
    service: SERVICE_NAME,
    message,
    ...(hint !== undefined ? { hint } : {}),
    ...(details !== undefined ? { details } : {}),
    ...(thrown?.platformCode !== undefined ? { platformCode: thrown.platformCode } : {}),
    ...(thrown?.platformMessage !== undefined ? { platformMessage: thrown.platformMessage } : {}),
  };
}

function fail<T>(
  code: ServiceErrorCode,
  message: string,
  details?: Readonly<Record<string, unknown>>,
  thrown?: ThrownDetails,
  hint?: string,
): ServiceResult<T> {
  return { ok: false, error: makeServiceError(code, message, details, thrown, hint) };
}

function ok<T>(value: T): ServiceResult<T> {
  return { ok: true, value };
}

function storageFailureError(
  context: string,
  details: Readonly<Record<string, unknown>>,
  error: unknown,
): ServiceError {
  const info = describeThrown(error);
  const storageCode = error instanceof PackStorageError ? error.code : undefined;
  return makeServiceError(
    'INTERNAL',
    `Storage failure while ${context}: ${info.message}`,
    {
      stage: 'storage',
      ...details,
      ...(storageCode !== undefined ? { storageCode } : {}),
    },
    info,
  );
}

function httpStatusError(status: number): ThrownDetails {
  return { message: `HTTP ${status}`, platformCode: status, platformMessage: `HTTP ${status}` };
}

/**
 * remote-assets 服务实现：manifest 校验 + SHA-256 + 断点续传 + 原子替换/回滚 + Storage Budget。
 */
export class RemoteAssetClient implements RemoteAssetService {
  readonly caps: RemoteAssetCapabilities;

  private readonly transport: PackTransport;
  private readonly storage: PackStorage;
  private readonly engineVersion: string;
  private readonly assetVersion: string;
  private readonly totalBytes: number;
  private readonly rangeChunkBytes: number;
  private readonly defaultOnProgress: ProgressCallback | undefined;
  private readonly resolveManifestUrl: ManifestUrlBuilder;
  private readonly resolveFileUrl: FileUrlBuilder;

  /** 最近一次刷新/操作后跟踪的已安装包载荷大小（不含 manifest.json 与 `.incoming`）。 */
  private readonly packBytes = new Map<string, number>();
  private usedBytes = 0;
  private queue: Promise<void> = Promise.resolve();
  private readonly inFlight = new Map<string, InFlightEntry>();

  constructor(options: RemoteAssetClientOptions) {
    if (options === null || typeof options !== 'object') {
      throw new TypeError('RemoteAssetClientOptions is required');
    }
    if (typeof options.engineVersion !== 'string' || options.engineVersion.trim().length === 0) {
      throw new TypeError('engineVersion must be a non-empty string');
    }
    if (typeof options.assetVersion !== 'string' || options.assetVersion.trim().length === 0) {
      throw new TypeError('assetVersion must be a non-empty string');
    }
    if (typeof options.transport !== 'object' || options.transport === null) {
      throw new TypeError('transport must be provided');
    }
    if (typeof options.storage !== 'object' || options.storage === null) {
      throw new TypeError('storage must be provided');
    }

    const budget = options.storageBudgetBytes ?? DEFAULT_STORAGE_BUDGET_BYTES;
    if (typeof budget !== 'number' || !Number.isSafeInteger(budget) || budget < 0) {
      throw new RangeError('storageBudgetBytes must be a non-negative safe integer');
    }
    const chunkBytes = options.rangeChunkBytes ?? DEFAULT_RANGE_CHUNK_BYTES;
    if (typeof chunkBytes !== 'number' || !Number.isSafeInteger(chunkBytes) || chunkBytes <= 0) {
      throw new RangeError('rangeChunkBytes must be a positive safe integer');
    }
    if (options.onProgress !== undefined && typeof options.onProgress !== 'function') {
      throw new TypeError('onProgress must be a function');
    }
    if (options.manifestUrl !== undefined && typeof options.manifestUrl !== 'function') {
      throw new TypeError('manifestUrl must be a function');
    }
    if (options.fileUrl !== undefined && typeof options.fileUrl !== 'function') {
      throw new TypeError('fileUrl must be a function');
    }

    const baseUrl = options.baseUrl;
    if (baseUrl !== undefined && (typeof baseUrl !== 'string' || baseUrl.trim().length === 0)) {
      throw new TypeError('baseUrl must be a non-empty string when provided');
    }
    if (
      baseUrl === undefined &&
      (options.manifestUrl === undefined || options.fileUrl === undefined)
    ) {
      throw new TypeError('Provide baseUrl or both manifestUrl and fileUrl builders');
    }

    this.transport = options.transport;
    this.storage = options.storage;
    this.engineVersion = options.engineVersion;
    this.assetVersion = options.assetVersion;
    this.totalBytes = budget;
    this.rangeChunkBytes = chunkBytes;
    this.defaultOnProgress = options.onProgress;
    const resolvedBaseUrl = baseUrl ?? '';
    const manifestBuilder = options.manifestUrl;
    const fileBuilder = options.fileUrl;
    this.resolveManifestUrl =
      manifestBuilder !== undefined
        ? manifestBuilder
        : (packId: string) => defaultPackManifestUrl(resolvedBaseUrl, packId);
    this.resolveFileUrl =
      fileBuilder !== undefined
        ? fileBuilder
        : (packId: string, path: string) => defaultPackFileUrl(resolvedBaseUrl, packId, path);

    const resumeAvailable = this.transport.supportsRange && this.storage.supportsAppend;
    const atomicReplaceAvailable = this.storage.supportsAtomicReplace;
    const remotePackCap: Capability = { status: 'available' };
    const resumeCap: Capability = resumeAvailable
      ? { status: 'available' }
      : {
          status: 'unavailable',
          reason: 'NOT_SUPPORTED',
          detail: 'resume requires transport.supportsRange and storage.supportsAppend',
        };
    const atomicReplaceCap: Capability = atomicReplaceAvailable
      ? { status: 'available' }
      : {
          status: 'unavailable',
          reason: 'NOT_SUPPORTED',
          detail: 'storage.supportsAtomicReplace is false',
        };
    this.caps = Object.freeze({
      remotePack: remotePackCap,
      resume: resumeCap,
      atomicReplace: atomicReplaceCap,
    });
  }

  /** 最近跟踪的本地缓存配额快照（初始 `usedBytes = 0`；复用已有存储前先调用 `refreshBudget()`）。 */
  get budget(): StorageBudget {
    return { totalBytes: this.totalBytes, usedBytes: this.usedBytes };
  }

  /**
   * 扫描已安装包并重算 `usedBytes`（不统计 `.incoming` staging 与 `manifest.json` 自身字节）。
   *
   * `usedBytes` 表示已安装包文件载荷总字节数（与 `fetchPack` 的预算口径一致）。
   */
  async refreshBudget(): Promise<ServiceResult<StorageBudget>> {
    return this.enqueue(async () => {
      try {
        const keys = await this.storage.list(PACKS_STORAGE_PREFIX);
        const packIds = new Set<string>();
        for (const key of keys) {
          if (!key.startsWith(PACKS_STORAGE_PREFIX)) continue;
          const rest = key.slice(PACKS_STORAGE_PREFIX.length);
          const slash = rest.indexOf('/');
          if (slash <= 0) continue;
          const packId = rest.slice(0, slash);
          if (isValidPackId(packId)) packIds.add(packId);
        }
        const nextSizes = new Map<string, number>();
        let total = 0;
        for (const packId of [...packIds].sort()) {
          const bytes = await this.measureInstalledPayloadBytes(packId);
          if (bytes > 0) nextSizes.set(packId, bytes);
          total += bytes;
        }
        this.packBytes.clear();
        for (const [packId, bytes] of nextSizes) this.packBytes.set(packId, bytes);
        this.usedBytes = total;
        return ok(this.budget);
      } catch (error) {
        return {
          ok: false,
          error: storageFailureError('refresh budget', { operation: 'refreshBudget' }, error),
        };
      }
    });
  }

  /** 查询本地是否完整持有资源包（读取 manifest 并对每个文件做完整 SHA-256 与大小校验；损坏视为 `present: false`）。 */
  async hasPack(packId: string): Promise<ServiceResult<PackPresence>> {
    if (typeof packId !== 'string' || !isValidPackId(packId)) {
      return fail('INVALID_ARGUMENT', 'packId must be a non-empty safe path segment', { packId });
    }
    try {
      return ok(await this.inspectInstalledPack(packId));
    } catch (error) {
      return { ok: false, error: storageFailureError('inspect installed pack', { packId }, error) };
    }
  }

  /** 驱逐本地资源包（已安装前缀与 `.incoming`），释放配额；不存在时幂等成功。 */
  async evictPack(packId: string): Promise<ServiceResult<void>> {
    if (typeof packId !== 'string' || !isValidPackId(packId)) {
      return fail('INVALID_ARGUMENT', 'packId must be a non-empty safe path segment', { packId });
    }
    return this.enqueue(async () => {
      try {
        await this.storage.removePrefix(packIncomingPrefix(packId));
        await this.storage.removePrefix(packInstalledPrefix(packId));
        const previous = this.packBytes.get(packId) ?? 0;
        this.packBytes.delete(packId);
        this.usedBytes = Math.max(0, this.usedBytes - previous);
        return ok(undefined);
      } catch (error) {
        return {
          ok: false,
          error: storageFailureError('evict pack', { packId }, error),
        };
      }
    });
  }

  /**
   * 取包：拉取 manifest → 版本校验 → 本地一致性 → 预算检查 → 下载/续传 → 逐文件校验 → 原子替换。
   *
   * 同一 `packId` 的并发调用共享一次下载（in-flight 去重），各自的 `onProgress` 回调都会收到后续进度。
   */
  async fetchPack(
    packId: string,
    options?: FetchPackOptions,
  ): Promise<ServiceResult<PackResult>> {
    if (typeof packId !== 'string' || !isValidPackId(packId)) {
      return fail('INVALID_ARGUMENT', 'packId must be a non-empty safe path segment', { packId });
    }
    if (options !== undefined) {
      if (typeof options !== 'object' || options === null) {
        return fail('INVALID_ARGUMENT', 'fetchPack options must be an object', { packId });
      }
      if (options.onProgress !== undefined && typeof options.onProgress !== 'function') {
        return fail('INVALID_ARGUMENT', 'options.onProgress must be a function', {
          packId,
          option: 'onProgress',
        });
      }
    }
    if (!this.storage.supportsAtomicReplace) {
      return fail(
        'CAPABILITY_UNAVAILABLE',
        'Storage does not support atomic replacement; fetchPack is unavailable',
        { packId, capability: 'atomicReplace', reason: 'atomic-replace-unsupported' },
      );
    }

    const providedCallback = options?.onProgress ?? this.defaultOnProgress;
    const alreadyInFlight = this.inFlight.get(packId);
    if (alreadyInFlight !== undefined) {
      if (providedCallback !== undefined) alreadyInFlight.callbacks.add(providedCallback);
      return alreadyInFlight.promise;
    }

    const callbacks = new Set<ProgressCallback>();
    if (providedCallback !== undefined) callbacks.add(providedCallback);

    const promise = this.enqueue(async (): Promise<ServiceResult<PackResult>> => {
      try {
        return await this.runFetchPack(packId, callbacks);
      } catch (error) {
        return {
          ok: false,
          error: makeServiceError(
            'INTERNAL',
            'Unexpected internal error while fetching pack',
            { packId },
            describeThrown(error),
          ),
        };
      } finally {
        if (this.inFlight.get(packId)?.callbacks === callbacks) {
          this.inFlight.delete(packId);
        }
      }
    });
    this.inFlight.set(packId, { callbacks, promise });
    return promise;
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private emitProgress(
    callbacks: ReadonlySet<ProgressCallback>,
    loaded: number,
    total: number,
  ): void {
    for (const callback of callbacks) {
      try {
        callback({ loaded, total });
      } catch {
        // 进度回调异常不得破坏下载流程。
      }
    }
  }

  private async cleanupIncoming(incomingPrefix: string): Promise<void> {
    try {
      await this.storage.removePrefix(incomingPrefix);
    } catch {
      // 清理尽力而为；错误路径不应掩盖原始失败。
    }
  }

  private async inspectInstalledPack(packId: string): Promise<PackPresence> {
    const installedPrefix = packInstalledPrefix(packId);
    const manifestRaw = await this.storage.read(`${installedPrefix}${STAGING_MANIFEST_FILE}`);
    if (manifestRaw === null) return { present: false };
    const parsed = parsePackManifest(utf8Decode(manifestRaw), packId);
    if (!parsed.ok) return { present: false };
    const manifest = parsed.manifest;
    for (const file of manifest.files) {
      const data = await this.storage.read(`${installedPrefix}${file.path}`);
      if (data === null) return { present: false };
      if (data.length !== file.sizeBytes) return { present: false };
      if (formatSha256Checksum(data) !== file.checksum) return { present: false };
    }
    return { present: true, manifest };
  }

  private async measureInstalledPayloadBytes(packId: string): Promise<number> {
    const installedPrefix = packInstalledPrefix(packId);
    const keys = await this.storage.list(installedPrefix);
    let total = 0;
    for (const key of keys) {
      if (!key.startsWith(installedPrefix)) continue;
      const rest = key.slice(installedPrefix.length);
      if (rest.startsWith('.incoming/')) continue;
      if (rest === STAGING_MANIFEST_FILE) continue;
      const info = await this.storage.stat(key);
      if (info !== null) total += info.size;
    }
    return total;
  }

  private async runFetchPack(
    packId: string,
    callbacks: ReadonlySet<ProgressCallback>,
  ): Promise<ServiceResult<PackResult>> {
    const manifestUrl = this.resolveManifestUrl(packId);
    let manifestResponse: PackTransportResponse;
    try {
      manifestResponse = await this.transport.fetch(manifestUrl);
    } catch (error) {
      const info = describeThrown(error);
      return fail(
        'NETWORK_FAILED',
        `Remote pack manifest request failed: ${info.message}`,
        { packId, url: manifestUrl, stage: 'manifest' },
        info,
      );
    }

    if (manifestResponse.status === 404 || manifestResponse.status === 410) {
      return fail(
        'PACK_NOT_FOUND',
        `Remote pack manifest not found (HTTP ${manifestResponse.status})`,
        { packId, url: manifestUrl, status: manifestResponse.status },
      );
    }
    if (manifestResponse.status < 200 || manifestResponse.status >= 300) {
      const status = manifestResponse.status;
      return fail(
        'NETWORK_FAILED',
        `Remote pack manifest request failed with HTTP ${status}`,
        { packId, url: manifestUrl, stage: 'manifest', status },
        httpStatusError(status),
      );
    }

    const validation = parsePackManifest(utf8Decode(manifestResponse.body), packId);
    if (!validation.ok) {
      return fail(
        'INVALID_ARGUMENT',
        `Invalid remote pack manifest: ${validation.issue.message}`,
        {
          packId,
          stage: 'manifest',
          reason: validation.issue.code,
          ...(validation.issue.path !== undefined ? { path: validation.issue.path } : {}),
          ...(validation.issue.index !== undefined ? { index: validation.issue.index } : {}),
        },
      );
    }
    const remoteManifest = validation.manifest;

    if (
      remoteManifest.engineVersion !== this.engineVersion ||
      remoteManifest.assetVersion !== this.assetVersion
    ) {
      return fail(
        'PACK_VERSION_MISMATCH',
        'Remote pack manifest version does not match client versions; falling back to local pack',
        {
          packId,
          expected: {
            engineVersion: this.engineVersion,
            assetVersion: this.assetVersion,
          },
          actual: {
            engineVersion: remoteManifest.engineVersion,
            assetVersion: remoteManifest.assetVersion,
          },
        },
      );
    }

    let local: PackPresence;
    try {
      local = await this.inspectInstalledPack(packId);
    } catch (error) {
      return {
        ok: false,
        error: storageFailureError('inspect installed pack', { packId }, error),
      };
    }

    if (local.present && packManifestsEqual(local.manifest, remoteManifest)) {
      return ok({ status: 'ready', manifest: remoteManifest, source: 'already-present' });
    }

    let oldBytes: number;
    try {
      oldBytes = await this.measureInstalledPayloadBytes(packId);
    } catch (error) {
      return {
        ok: false,
        error: storageFailureError('measure installed pack', { packId }, error),
      };
    }

    const newBytes = packPayloadBytes(remoteManifest);
    const trackedOld = this.packBytes.has(packId) ? (this.packBytes.get(packId) ?? 0) : oldBytes;
    const usedExcludingOld = Math.max(0, this.usedBytes - trackedOld);
    const projectedUsed = usedExcludingOld + newBytes;
    if (projectedUsed > this.totalBytes) {
      return fail(
        'PACK_STORAGE_BUDGET_EXCEEDED',
        `Pack ${packId} requires ${newBytes} bytes and would exceed storage budget`,
        {
          packId,
          requiredBytes: newBytes,
          availableBytes: Math.max(0, this.totalBytes - usedExcludingOld),
          totalBytes: this.totalBytes,
          usedBytes: this.usedBytes,
          oldPackBytes: oldBytes,
          projectedUsed,
        },
      );
    }

    const resumeSupported = this.transport.supportsRange && this.storage.supportsAppend;
    const installedPrefix = packInstalledPrefix(packId);
    const incomingPrefix = packIncomingPrefix(packId);
    const stagingManifestPath = `${incomingPrefix}${STAGING_MANIFEST_FILE}`;
    const manifestBytes = utf8Encode(serializePackManifest(remoteManifest));

    try {
      if (!resumeSupported) {
        await this.storage.removePrefix(incomingPrefix);
        await this.storage.write(stagingManifestPath, manifestBytes);
      } else {
        let keepPartial = false;
        const stagedManifestRaw = await this.storage.read(stagingManifestPath);
        if (stagedManifestRaw !== null) {
          const stagedValidation = parsePackManifest(utf8Decode(stagedManifestRaw), packId);
          if (
            stagedValidation.ok &&
            packManifestsEqual(stagedValidation.manifest, remoteManifest)
          ) {
            keepPartial = true;
          }
        }
        if (!keepPartial) {
          await this.storage.removePrefix(incomingPrefix);
          await this.storage.write(stagingManifestPath, manifestBytes);
        }
      }
    } catch (error) {
      await this.cleanupIncoming(incomingPrefix);
      return {
        ok: false,
        error: storageFailureError('prepare staging prefix', { packId }, error),
      };
    }

    const totalBytes = newBytes;
    const report = (loaded: number): void => {
      if (loaded >= 0 && loaded < totalBytes) {
        this.emitProgress(callbacks, loaded, totalBytes);
      }
    };

    let completedBytes = 0;
    for (const file of remoteManifest.files) {
      const url = this.resolveFileUrl(packId, file.path);
      const error = await this.stageOneFile({
        packId,
        file,
        incomingPrefix,
        resumeSupported,
        url,
        completedBytes,
        report,
      });
      if (error !== null) return { ok: false, error };
      completedBytes += file.sizeBytes;
    }

    try {
      await this.storage.write(stagingManifestPath, manifestBytes);
    } catch (error) {
      await this.cleanupIncoming(incomingPrefix);
      return {
        ok: false,
        error: storageFailureError('write staging manifest', { packId }, error),
      };
    }

    try {
      await this.storage.renamePrefix(incomingPrefix, installedPrefix);
    } catch (error) {
      await this.cleanupIncoming(incomingPrefix);
      return {
        ok: false,
        error: storageFailureError(
          'atomic replace pack',
          { packId, stage: 'atomic-replace' },
          error,
        ),
      };
    }

    this.packBytes.set(packId, newBytes);
    this.usedBytes = usedExcludingOld + newBytes;
    this.emitProgress(callbacks, totalBytes, totalBytes);
    return ok({ status: 'ready', manifest: remoteManifest, source: 'downloaded' });
  }

  private async stageOneFile(context: StageFileContext): Promise<ServiceError | null> {
    const { packId, file, incomingPrefix, resumeSupported, url, completedBytes, report } = context;
    const stagingPath = `${incomingPrefix}${file.path}`;

    const cleanup = async (): Promise<void> => {
      await this.cleanupIncoming(incomingPrefix);
    };
    const onTransferFailure = async (): Promise<void> => {
      if (!resumeSupported) await cleanup();
    };

    let existingSize = 0;
    try {
      const info = await this.storage.stat(stagingPath);
      if (info !== null) {
        if (!resumeSupported || info.size > file.sizeBytes) {
          await this.storage.remove(stagingPath);
          existingSize = 0;
        } else {
          existingSize = info.size;
        }
      }
    } catch (error) {
      await cleanup();
      return storageFailureError('inspect staged file', { packId, path: file.path }, error);
    }

    if (file.sizeBytes === 0) {
      try {
        await this.storage.write(stagingPath, new Uint8Array(0));
      } catch (error) {
        await cleanup();
        return storageFailureError('create empty staged file', { packId, path: file.path }, error);
      }
      const verifyError = await this.verifyStagedFile(packId, stagingPath, file, incomingPrefix);
      if (verifyError !== null) return verifyError;
      report(completedBytes);
      return null;
    }

    if (existingSize === file.sizeBytes) {
      const verifyError = await this.verifyStagedFile(packId, stagingPath, file, incomingPrefix);
      if (verifyError !== null) return verifyError;
      report(completedBytes + file.sizeBytes);
      return null;
    }

    if (!resumeSupported) {
      let response: PackTransportResponse;
      try {
        response = await this.transport.fetch(url);
      } catch (error) {
        const info = describeThrown(error);
        await cleanup();
        return makeServiceError(
          'NETWORK_FAILED',
          `Pack file request failed: ${info.message}`,
          { packId, path: file.path, url, stage: 'download' },
          info,
        );
      }
      const status = response.status;
      if (status === 404 || status === 410) {
        await cleanup();
        return makeServiceError(
          'PACK_NOT_FOUND',
          `Remote pack file not found (HTTP ${status})`,
          { packId, path: file.path, url, status },
        );
      }
      if (status === 206 || status < 200 || status >= 300) {
        await cleanup();
        return makeServiceError(
          'NETWORK_FAILED',
          `Pack file request failed with unexpected HTTP ${status}`,
          {
            packId,
            path: file.path,
            url,
            stage: 'download',
            status,
            ...(status === 206 ? { reason: 'unexpected-partial-response' } : {}),
          },
          httpStatusError(status),
        );
      }
      if (response.body.length !== file.sizeBytes) {
        await cleanup();
        return makeServiceError(
          'PACK_CHECKSUM_MISMATCH',
          `Pack file size mismatch: ${file.path}`,
          {
            packId,
            path: file.path,
            expected: file.checksum,
            actual: formatSha256Checksum(response.body),
            sizeBytes: file.sizeBytes,
            actualSize: response.body.length,
            reason: 'size-mismatch',
          },
        );
      }
      try {
        await this.storage.write(stagingPath, response.body);
      } catch (error) {
        await cleanup();
        return storageFailureError('write staged file', { packId, path: file.path }, error);
      }
      report(completedBytes + file.sizeBytes);
      const verifyError = await this.verifyStagedFile(packId, stagingPath, file, incomingPrefix);
      if (verifyError !== null) return verifyError;
      return null;
    }

    let offset = existingSize;
    let fallbackUsed = false;
    while (offset < file.sizeBytes) {
      const rangeStart = offset;
      const rangeEnd = Math.min(file.sizeBytes - 1, offset + this.rangeChunkBytes - 1);
      let response: PackTransportResponse;
      try {
        response = await this.transport.fetch(url, {
          range: { start: rangeStart, end: rangeEnd },
        });
      } catch (error) {
        const info = describeThrown(error);
        await onTransferFailure();
        return makeServiceError(
          'NETWORK_FAILED',
          `Pack file request failed: ${info.message}`,
          { packId, path: file.path, url, stage: 'download', offset },
          info,
        );
      }

      const status = response.status;

      if (status === 416) {
        if (fallbackUsed) {
          await onTransferFailure();
          return makeServiceError(
            'NETWORK_FAILED',
            'Pack file range request failed with HTTP 416 after fallback',
            { packId, path: file.path, url, stage: 'download', status },
            httpStatusError(status),
          );
        }
        fallbackUsed = true;
        try {
          await this.storage.remove(stagingPath);
        } catch (error) {
          await cleanup();
          return storageFailureError(
            'remove unreadable partial file',
            { packId, path: file.path },
            error,
          );
        }
        return this.downloadFullAfterRangeFallback(
          packId,
          file,
          url,
          stagingPath,
          incomingPrefix,
          completedBytes,
          report,
        );
      }

      if (status === 200) {
        if (response.body.length !== file.sizeBytes) {
          await cleanup();
          return makeServiceError(
            'PACK_CHECKSUM_MISMATCH',
            `Pack file size mismatch: ${file.path}`,
            {
              packId,
              path: file.path,
              expected: file.checksum,
              actual: formatSha256Checksum(response.body),
              sizeBytes: file.sizeBytes,
              actualSize: response.body.length,
              reason: 'size-mismatch',
            },
          );
        }
        try {
          await this.storage.write(stagingPath, response.body);
        } catch (error) {
          await cleanup();
          return storageFailureError('write staged file', { packId, path: file.path }, error);
        }
        offset = file.sizeBytes;
        report(completedBytes + offset);
        break;
      }

      if (status !== 206) {
        await onTransferFailure();
        if (status === 404 || status === 410) {
          return makeServiceError(
            'PACK_NOT_FOUND',
            `Remote pack file not found (HTTP ${status})`,
            { packId, path: file.path, url, status },
          );
        }
        return makeServiceError(
          'NETWORK_FAILED',
          `Pack file request failed with unexpected HTTP ${status}`,
          { packId, path: file.path, url, stage: 'download', status, offset },
          httpStatusError(status),
        );
      }

      const parsedRange = parseContentRangeHeader(response.headers?.contentRange);
      if (parsedRange === null) {
        await onTransferFailure();
        return makeServiceError(
          'NETWORK_FAILED',
          'Pack file range response is missing a valid Content-Range header',
          {
            packId,
            path: file.path,
            url,
            stage: 'download',
            reason: 'invalid-content-range',
            status,
            offset,
            contentRange: response.headers?.contentRange ?? null,
          },
          httpStatusError(status),
        );
      }
      const totalOk = parsedRange.total === undefined || parsedRange.total === file.sizeBytes;
      const startOk = parsedRange.start === rangeStart;
      const endOk =
        parsedRange.end >= parsedRange.start &&
        parsedRange.end < file.sizeBytes &&
        parsedRange.end <= rangeEnd;
      const lengthOk =
        response.body.length > 0 &&
        response.body.length === parsedRange.end - parsedRange.start + 1;
      if (!totalOk || !startOk || !endOk || !lengthOk) {
        await onTransferFailure();
        return makeServiceError(
          'NETWORK_FAILED',
          'Pack file range response Content-Range does not match request',
          {
            packId,
            path: file.path,
            url,
            stage: 'download',
            reason: 'content-range-mismatch',
            status,
            offset,
            expectedStart: rangeStart,
            expectedEnd: rangeEnd,
            expectedTotal: file.sizeBytes,
            contentRange: response.headers?.contentRange ?? null,
            bodyLength: response.body.length,
          },
          httpStatusError(status),
        );
      }

      try {
        await this.storage.append(stagingPath, response.body);
      } catch (error) {
        await cleanup();
        return storageFailureError('append staged file', { packId, path: file.path }, error);
      }
      offset += response.body.length;
      report(completedBytes + offset);
    }

    const verifyError = await this.verifyStagedFile(packId, stagingPath, file, incomingPrefix);
    if (verifyError !== null) return verifyError;
    return null;
  }

  private async downloadFullAfterRangeFallback(
    packId: string,
    file: PackFileEntry,
    url: string,
    stagingPath: string,
    incomingPrefix: string,
    completedBytes: number,
    report: (loaded: number) => void,
  ): Promise<ServiceError | null> {
    let response: PackTransportResponse;
    try {
      response = await this.transport.fetch(url);
    } catch (error) {
      const info = describeThrown(error);
      return makeServiceError(
        'NETWORK_FAILED',
        `Pack file full retry failed: ${info.message}`,
        { packId, path: file.path, url, stage: 'download', reason: 'range-fallback' },
        info,
      );
    }
    const status = response.status;
    if (status === 404 || status === 410) {
      return makeServiceError(
        'PACK_NOT_FOUND',
        `Remote pack file not found (HTTP ${status})`,
        { packId, path: file.path, url, status },
      );
    }
    if (status !== 200) {
      return makeServiceError(
        'NETWORK_FAILED',
        `Pack file full retry failed with unexpected HTTP ${status}`,
        { packId, path: file.path, url, stage: 'download', status, reason: 'range-fallback' },
        httpStatusError(status),
      );
    }
    if (response.body.length !== file.sizeBytes) {
      await this.cleanupIncoming(incomingPrefix);
      return makeServiceError(
        'PACK_CHECKSUM_MISMATCH',
        `Pack file size mismatch: ${file.path}`,
        {
          packId,
          path: file.path,
          expected: file.checksum,
          actual: formatSha256Checksum(response.body),
          sizeBytes: file.sizeBytes,
          actualSize: response.body.length,
          reason: 'size-mismatch',
        },
      );
    }
    try {
      await this.storage.write(stagingPath, response.body);
    } catch (error) {
      await this.cleanupIncoming(incomingPrefix);
      return storageFailureError('write staged file', { packId, path: file.path }, error);
    }
    report(completedBytes + file.sizeBytes);
    return this.verifyStagedFile(packId, stagingPath, file, incomingPrefix);
  }

  private async verifyStagedFile(
    packId: string,
    stagingPath: string,
    file: PackFileEntry,
    incomingPrefix: string,
  ): Promise<ServiceError | null> {
    let data: Uint8Array | null;
    try {
      data = await this.storage.read(stagingPath);
    } catch (error) {
      await this.cleanupIncoming(incomingPrefix);
      return storageFailureError('read staged file', { packId, path: file.path }, error);
    }
    if (data === null) {
      await this.cleanupIncoming(incomingPrefix);
      return makeServiceError(
        'INTERNAL',
        `Staged file missing during verification: ${file.path}`,
        { packId, path: file.path },
      );
    }
    const actual = formatSha256Checksum(data);
    if (data.length !== file.sizeBytes || actual !== file.checksum) {
      await this.cleanupIncoming(incomingPrefix);
      return makeServiceError(
        'PACK_CHECKSUM_MISMATCH',
        `Pack file checksum mismatch: ${file.path}`,
        {
          packId,
          path: file.path,
          expected: file.checksum,
          actual,
          sizeBytes: file.sizeBytes,
          actualSize: data.length,
        },
      );
    }
    return null;
  }
}
