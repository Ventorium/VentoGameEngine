/**
 * `@ventogame/remote-assets` — 远程资源包核心实现（P2 切片）。
 *
 * 纯 TypeScript：无 DOM / 平台 API / 第三方依赖；只依赖 `@ventogame/platform-services` 类型
 * 并实现其 `RemoteAssetService` 接口。传输与存储通过接口注入（`PackTransport` / `PackStorage`）。
 */

export {
  ChecksumParseError,
  PACK_CHECKSUM_PREFIX,
  formatSha256Checksum,
  parseChecksum,
  parseChecksumOrThrow,
  sha256Hex,
  verifyPackFileChecksum,
} from './sha256';
export type { ChecksumAlgorithm, ChecksumErrorCode, ParsedChecksum } from './sha256';

export {
  encodePackFilePath,
  isValidPackFilePath,
  isValidPackId,
  packFilePathIssue,
} from './path';
export type { PackFilePathIssue } from './path';

export {
  packManifestsEqual,
  packPayloadBytes,
  parsePackManifest,
  serializePackManifest,
  validatePackManifest,
} from './manifest';
export type {
  PackManifestIssue,
  PackManifestIssueCode,
  PackManifestValidation,
} from './manifest';

export { utf8Decode, utf8Encode } from './utf8';

export { MemoryPackStorage, PackStorageError } from './storage';
export type {
  MemoryPackStorageOptions,
  MemoryPackStorageSnapshotEntry,
  MemoryStorageFailureRule,
  MemoryStorageOperation,
  MemoryStorageOperationRecord,
  PackStorage,
  PackStorageErrorCode,
} from './storage';

export type {
  PackTransport,
  PackTransportRange,
  PackTransportRequestOptions,
  PackTransportResponse,
  PackTransportResponseHeaders,
} from './transport';

export { HttpPackTransport } from './http-transport';
export type {
  FetchHeadersLike,
  FetchInitLike,
  FetchLike,
  FetchResponseLike,
  HttpPackTransportOptions,
} from './http-transport';

export { parseContentRangeHeader } from './content-range';
export type { ParsedContentRange } from './content-range';

export {
  DEFAULT_RANGE_CHUNK_BYTES,
  DEFAULT_STORAGE_BUDGET_BYTES,
  PACKS_STORAGE_PREFIX,
  defaultPackFileUrl,
  defaultPackManifestUrl,
  packIncomingPrefix,
  packInstalledPrefix,
} from './urls';

export type { FileUrlBuilder, ManifestUrlBuilder, RemoteAssetClientOptions } from './remote-asset-client';
export { RemoteAssetClient } from './remote-asset-client';
