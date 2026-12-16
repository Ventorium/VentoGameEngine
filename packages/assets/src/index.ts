/**
 * `@ventogame/assets` — Resource Manager 核心包。
 *
 * 纯 TypeScript：无 DOM / 平台 API / 第三方依赖；仅依赖 `@ventogame/core`。
 * 下载、解码、GPU 上传与释放通过 `AssetLoader` / `AssetDecoder` / `AssetUploader` 注入适配。
 */

export * from './types';
export * from './errors';
export * from './cancellation';
export {
  ASSET_STATE_TRANSITIONS,
  assertAssetStateTransition,
  canTransitionAssetState,
  describeStateMachine,
  getAllowedTransitions,
  isAssetState,
} from './state';
export {
  MAX_ASSET_ID_LENGTH,
  normalizeAssetManifest,
  validateAssetId,
} from './manifest';
export {
  DependencyGraph,
  findDependencyCycle,
} from './dependency-graph';
export {
  DEFAULT_LRU_MAX_ENTRIES,
  DEFAULT_MEMORY_BUDGET,
  addStatToAccumulator,
  addUnknownToAccumulator,
  createMemoryStat,
  createStatBucketAccumulator,
  emptyCategoryBudgets,
  emptyStatBucket,
  estimatedStat,
  estimateResidentBytes,
  finalizeStatBucket,
  measuredStat,
  normalizeMemoryStat,
  resolveLruOptions,
  resolveMemoryBudget,
  totalCategoryBudget,
} from './memory';
export type { StatBucketAccumulator } from './memory';
export { LruTracker } from './lru';
export type { LruEntryView } from './lru';
export { GpuResourceTable } from './gpu-resource-table';
export type { GpuResourceTableOptions } from './gpu-resource-table';
export { AssetManager } from './asset-manager';
export type {
  AssetManagerOptions,
  PreloadBudgetCheck,
} from './asset-manager';
