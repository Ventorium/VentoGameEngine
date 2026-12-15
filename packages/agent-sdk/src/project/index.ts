/**
 * Project API 内核（P0 切片 C1）子导出。
 *
 * 调度方在本波结束后统一接线到 `packages/agent-sdk/src/index.ts`。
 *
 * 依赖方向：`project/` → `schema/` + `json/` + `uid/`（切片 A）；**不依赖任何 Runtime 包**。
 */

export { PROJECT_ERROR_CODES, projectError } from './errors';
export type { ProjectError, ProjectErrorCode, ProjectErrorOptions } from './errors';

export { fsInvalidPath, fsIoError, fsNotFound } from './fs';
export type {
  FsDirEntry,
  FsFailure,
  FsFailureReason,
  FsListResult,
  FsReadResult,
  FsWriteResult,
  ProjectFs,
} from './fs';

export { NodeProjectFs } from './node-fs';
export { MemoryProjectFs } from './memory-fs';
export type { MemoryFsOperation } from './memory-fs';

export {
  ancestorProjectPaths,
  isProjectPathInside,
  isValidProjectPath,
  normalizeProjectPath,
  parentProjectPath,
  projectPathDepth,
  sortProjectPaths,
} from './paths';

export {
  DATA_DIRECTORIES,
  OPERATION_LOG_PATH,
  OPERATION_SNAPSHOT_DIRECTORY,
  PROJECT_MANIFEST_PATH,
  REQUIRED_DIRECTORIES,
  SCHEMA_ID_BY_KIND,
  SUMMARY_FILE_GROUPS,
  TEMP_FILE_MARKER,
  UID_TABLE_PATH,
  classifyProjectFile,
  isProjectJsonFile,
} from './layout';
export type { ProjectFileClassification, ProjectFileKind } from './layout';

export { createStateDigest, digestOfText, hashText } from './digest';
export type { FileDigest, ProjectStateDigest } from './digest';

export {
  DEFAULT_OPERATION_LOG_LIMITS,
  appendOperation,
  formatOperationId,
  lastSequence,
  operationSnapshotPath,
  parseOperationLog,
  parseOperationSnapshot,
  serializeOperationLog,
  serializeOperationSnapshot,
} from './oplog';
export type {
  OperationKind,
  OperationLogDocument,
  OperationLogEntry,
  OperationLogLimits,
  OperationSnapshot,
  OperationSnapshotFile,
} from './oplog';

export { applyCommitPlan } from './commit';
export type { CommitDelete, CommitOutcome, CommitPlan, CommitWrite } from './commit';

export { Transaction } from './transaction';
export type { OperationResult, TransactionOptions } from './transaction';

export { DEFAULT_SPECS_DIR, SUPPORTED_VENTO_VERSIONS, loadProject } from './load';
export type { LoadProjectOptions, ProjectLoadResult } from './load';

export type { ProjectFile, ProjectModel } from './model';

export { initProject } from './init';
export type { InitOptions, InitPlatformConfig } from './init';

export { collectReferences, setReferencePath } from './refs';
export type { ReferenceSite } from './refs';

export { Project, SCHEMA_KINDS } from './project';
export type { ProjectOpenOptions, ProjectOpenResult, ProjectSummary, SchemaQueryResult } from './project';

export { walkFiles } from './walk';
export type { WalkResult } from './walk';
