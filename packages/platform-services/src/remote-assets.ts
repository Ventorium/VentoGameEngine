/**
 * remote-assets 服务接口（远程资源包 / 按需加载）。
 *
 * ## 硬规则
 *
 * 1. **远程资源包就是 Asset Group**（`docs/architecture/04-asset-lifecycle.md`）：
 *    必须走 Asset Manager 同一套生命周期（引用计数、LRU、内存预算、显式释放），
 *    **禁止另起缓存逻辑**。本接口只描述"取包"这件事。
 * 2. **manifest 必须带引擎版本 + 资源版本 + 每文件校验和**；版本不匹配则拒绝加载并回退本地。
 * 3. **下载 → 校验 → 临时文件 → 原子替换**，失败可回滚。
 *    **禁止"下载一半算成功"**——接口上由 `atomicReplace` 能力与 `PackResult` 的
 *    "只有校验通过才 ready"语义共同约束。
 * 4. **断点续传是能力，不是假设**：由 `RemoteAssetCapabilities.resume` 表达。
 * 5. **纳入 Storage Budget**，不允许无限制预加载。
 * 6. 实现推迟到 P2/P5，本切片只落形状（ADR-0013 §1）。
 */

import type { Capability } from './capability';
import type { ServiceProgress } from './common';
import type { ServiceResult } from './errors';

/** 资源包内的单个文件条目。 */
export interface PackFileEntry {
  /** 包内相对路径。 */
  readonly path: string;
  readonly sizeBytes: number;
  /** 校验和（算法由 manifest 声明，实现不得跳过校验）。 */
  readonly checksum: string;
}

/**
 * 资源包清单。
 *
 * `engineVersion` / `assetVersion` 不匹配时必须返回 `PACK_VERSION_MISMATCH` 并回退本地，
 * 不得"尽力加载"。
 */
export interface PackManifest {
  readonly packId: string;
  readonly engineVersion: string;
  readonly assetVersion: string;
  readonly files: readonly PackFileEntry[];
}

/** 本地是否已持有资源包。 */
export type PackPresence =
  | { readonly present: true; readonly manifest: PackManifest }
  | { readonly present: false };

/**
 * 取包结果。
 *
 * 只有校验通过并完成原子替换后才可能返回 `ready`。
 * `source` 区分"本次下载"与"本地已有"，业务据此决定是否需要重新加载资源组。
 */
export type PackResult =
  | { readonly status: 'ready'; readonly manifest: PackManifest; readonly source: 'downloaded' | 'already-present' };

/** 本地缓存配额与已用（字节）。 */
export interface StorageBudget {
  readonly totalBytes: number;
  readonly usedBytes: number;
}

/** 取包选项。 */
export interface FetchPackOptions {
  /** 进度回调。实现不得为了"让进度好看"而伪造 `total`。 */
  readonly onProgress?: (progress: ServiceProgress) => void;
}

/** remote-assets 服务能力。 */
export interface RemoteAssetCapabilities {
  /** 是否支持远程资源包。 */
  readonly remotePack: Capability;
  /** 是否支持断点续传。不支持时中断必须整体重来，且不得留下半成品。 */
  readonly resume: Capability;
  /** 是否能保证原子替换（失败可回滚）。不支持时不得声明该能力，只能整体失败。 */
  readonly atomicReplace: Capability;
}

/**
 * remote-assets 服务。
 *
 * 所有方法可选。整个服务未提供时由 `registry.ts` 的 `ServiceRef` 表达。
 */
export interface RemoteAssetService {
  readonly caps: RemoteAssetCapabilities;

  /** 本地缓存配额快照。实现应保证读取时是最新值。 */
  readonly budget: StorageBudget;

  /** 查询本地是否已持有资源包（不做下载）。 */
  hasPack?(packId: string): Promise<ServiceResult<PackPresence>>;

  /** 取包：下载 → 校验 → 临时文件 → 原子替换。失败必须可回滚。 */
  fetchPack?(packId: string, options?: FetchPackOptions): Promise<ServiceResult<PackResult>>;

  /** 驱逐本地资源包，释放配额。 */
  evictPack?(packId: string): Promise<ServiceResult<void>>;
}
