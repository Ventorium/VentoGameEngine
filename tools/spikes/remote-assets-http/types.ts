/**
 * Report types for the remote-assets local HTTP + real filesystem spike.
 *
 * Evidence level: local Bun HTTP server + temp filesystem on this host (level 2,
 * local-only). Not a remote CDN, not a WeChat / Douyin MiniGame runtime, not a
 * real device. See README.md.
 */

import type { CdnRequestLogEntry } from './cdn-server';

export const REMOTE_ASSETS_HTTP_SPIKE_NAME = 'remote-assets-http' as const;
export const REMOTE_ASSETS_HTTP_EVIDENCE_LEVEL = 'local-http-and-filesystem' as const;

export interface RemoteAssetsHttpCheck {
  readonly id: string;
  readonly pass: boolean;
  readonly expected: unknown;
  readonly actual: unknown;
  readonly detail?: string;
}

export interface RemoteAssetsHttpRuntime {
  readonly bun: string;
  readonly platform: string;
  readonly arch: string;
}

export interface RemoteAssetsHttpServerSummary {
  readonly url: string;
  readonly hostname: string;
  readonly port: number;
  readonly requests: number;
  readonly totalBytesSent: number;
  readonly statusCounts: Readonly<Record<string, number>>;
}

export interface RemoteAssetsHttpCompilerSummary {
  readonly packs: number;
  readonly assets: number;
  readonly files: number;
  readonly packIds: readonly string[];
  readonly totalBytes: number;
}

export interface FirstFetchSummary {
  readonly packId: string;
  readonly payloadBytes: number;
  readonly fileRequests: number;
  readonly rangeRequests: number;
  readonly manifestRequests: number;
  readonly status206Count: number;
  readonly progressEvents: number;
  readonly finalLoaded: number;
  readonly total: number;
  readonly usedBytes: number;
  readonly secondFetchSource: string;
  readonly secondFetchFileRequests: number;
  readonly diskFiles: number;
}

export interface ResumeSummary {
  readonly packId: string;
  readonly filePath: string;
  readonly failedRequestRange: string;
  readonly failedStatusCode: number;
  readonly failureCode: string;
  readonly partialBytesOnDisk: number;
  readonly resumeStartOffset: number;
  readonly resumeRangeHeader: string;
  readonly firstFetchRequests: number;
  readonly secondFetchRequests: number;
  readonly completedChunks: number;
  readonly finalLoaded: number;
  readonly totalBytes: number;
  readonly incomingResidue: number;
  readonly backupResidue: number;
}

export interface ChecksumRollbackSummary {
  readonly packId: string;
  readonly failureCode: string;
  readonly failedPath: string;
  readonly expectedChecksum: string;
  readonly actualChecksum: string;
  readonly oldPackPreserved: boolean;
  readonly incomingResidueAfterFailure: number;
  readonly backupResidueAfterFailure: number;
  readonly usedBytesAfterFailure: number;
  readonly retrySource: string;
  readonly oldFileRemovedAfterReplace: boolean;
  readonly usedBytesAfterRetry: number;
}

export interface VersionMismatchSummary {
  readonly packId: string;
  readonly failureCode: string;
  readonly fileRequests: number;
  readonly manifestRequests: number;
  readonly localPackPreserved: boolean;
  readonly plainFailureCodeWithNoLocal: string;
  readonly noLocalPackDirCreated: boolean;
}

export interface StorageBudgetSummary {
  readonly packId: string;
  readonly failureCode: string;
  readonly fileRequestsOnReject: number;
  readonly oldPackPreserved: boolean;
  readonly usedBytesBeforeEvict: number;
  readonly usedBytesAfterEvict: number;
  readonly evictIdempotent: boolean;
  readonly fetchAfterEvictSucceeded: boolean;
  readonly refreshUsedBytes: number;
  readonly freshBudgetFailureCode: string;
  readonly usedAfterHigherBudgetFetch: number;
}

export interface AtomicRollbackSummary {
  readonly packId: string;
  readonly failureCode: string;
  readonly storageCode: string | null;
  readonly renameFailureInjected: number;
  readonly backupRestores: number;
  readonly oldPackPreserved: boolean;
  readonly incomingResidueAfterFailure: number;
  readonly backupResidueAfterFailure: number;
  readonly retrySource: string;
  readonly incomingResidueAfterRetry: number;
  readonly backupResidueAfterRetry: number;
}

export interface FilesystemPersistenceSummary {
  readonly packId: string;
  readonly refreshUsedBytes: number;
  readonly hasPackPresent: boolean;
  readonly fetchSource: string;
  readonly storageRootsChecked: number;
  readonly incomingResidue: number;
  readonly backupResidue: number;
  readonly installedPackDirs: number;
}

export interface HttpProtocolSummary {
  readonly range206Status: number;
  readonly rangeContentRange: string;
  readonly rangeBodyLength: number;
  readonly unsatisfiableStatus: number;
  readonly unsatisfiableContentRange: string;
  readonly invalidRangeStatus: number;
  readonly invalidRangeContentRange: string;
  readonly fullStatus: number;
  readonly fullContentLength: number;
  readonly headStatus: number;
  readonly headContentLength: number;
  readonly missingStatus: number;
  readonly ignoreRangeFetchSource: string;
  readonly ignoreRangeStatus: number;
  readonly ignoreRangeBytesSent: number;
  readonly clientNotFoundCode: string;
}

export interface RemoteAssetsHttpSummary {
  readonly firstFetch: FirstFetchSummary;
  readonly resume: ResumeSummary;
  readonly checksumRollback: ChecksumRollbackSummary;
  readonly versionMismatch: VersionMismatchSummary;
  readonly storageBudget: StorageBudgetSummary;
  readonly atomicRollback: AtomicRollbackSummary;
  readonly persistence: FilesystemPersistenceSummary;
  readonly httpProtocol: HttpProtocolSummary;
}

export interface RemoteAssetsHttpDiagnostics {
  readonly notes: readonly string[];
  readonly requestLogTail?: readonly CdnRequestLogEntry[];
}

export interface RemoteAssetsHttpReport {
  readonly spike: typeof REMOTE_ASSETS_HTTP_SPIKE_NAME;
  readonly evidenceLevel: typeof REMOTE_ASSETS_HTTP_EVIDENCE_LEVEL;
  readonly ok: boolean;
  readonly exitCode: number;
  readonly error?: string;
  readonly runtime?: RemoteAssetsHttpRuntime;
  readonly server?: RemoteAssetsHttpServerSummary;
  readonly compiler?: RemoteAssetsHttpCompilerSummary;
  readonly checks: readonly RemoteAssetsHttpCheck[];
  readonly summary?: RemoteAssetsHttpSummary;
  readonly diagnostics?: RemoteAssetsHttpDiagnostics;
  readonly durationMs?: number;
  readonly tempDir?: string;
}
