/**
 * 八态资源状态机（`docs/architecture/04-asset-lifecycle.md` §1）。
 *
 * ```text
 * Unloaded → Queued → Loading → Decoded → GpuReady → InUse → Idle → Released
 * ```
 *
 * 合法转移的明确语义（`ASSET_STATE_TRANSITIONS` 是唯一权威表）：
 *
 * | from       | to                          | 触发 |
 * |------------|-----------------------------|------|
 * | Unloaded   | Queued                      | 新的 load/preload 请求 |
 * | Queued     | Loading                     | 取得调度槽位，开始调用 loader |
 * | Queued     | Unloaded                    | 排队/等待依赖阶段取消（尚未调用 loader，无资源可释放） |
 * | Queued     | Released                    | 等待依赖失败（记录 lastError/failedStage=`dependency`） |
 * | Loading    | Decoded                     | loader + decoder 成功（解码产物就绪） |
 * | Loading    | Released                    | 下载或解码失败 / 活跃阶段取消（资源已清理） |
 * | Decoded    | GpuReady                    | uploader 成功（返回的 GPU 资源已登记或为 no-op） |
 * | Decoded    | Released                    | 上传失败 / 上传阶段取消（已清理 CPU 数据与迟到的 GPU 资源） |
 * | GpuReady   | InUse                       | 仍有引用（≥1），资源可交付使用 |
 * | GpuReady   | Idle                        | 预加载完成且引用计数为 0，进入 LRU 缓存 |
 * | GpuReady   | Released                    | 上传后、交付前的强制清理（防御性路径） |
 * | InUse      | Idle                        | 引用计数归零，进入 LRU 缓存，不立即销毁 |
 * | Idle       | InUse                       | 缓存命中（load 或依赖引用重新获取） |
 * | Idle       | Released                    | LRU 淘汰 / 预算 / 压力释放 / 显式 `evict` |
 * | Released   | Queued                      | 释放（或失败/取消）后再次 load：资源保留注册信息、无内存，可复用 |
 *
 * 注意：
 * - `Unloaded` 是注册后的初始态；`Released` 是一次生命周期结束且可再次进入加载的“可复用终态”。
 *   释放后状态保持为 `Released`（可观察），再次 `load` 走 `Released → Queued`，不新增第九态。
 * - `InUse → Released` **不在**正常转移表中：只有 `AssetManager.dispose()` 的强制清理允许
 *   （通过内部 force 路径，并记录 reason=`dispose`）。引用计数归零必须经过 `Idle`。
 * - 非 GPU 资源（json/binary/audio 等）也完整经历 `Decoded → GpuReady → InUse`：
 *   uploader 返回无 GPU 资源（`resource` 为 `null`/`undefined`）即视为上传阶段完成，不跳过阶段、不伪造 GPU 资源。
 */

import { invalidState } from './errors';
import { ASSET_STATES } from './types';
import type { AssetState } from './types';

export const ASSET_STATE_TRANSITIONS: Readonly<Record<AssetState, readonly AssetState[]>> =
  Object.freeze({
    Unloaded: Object.freeze(['Queued'] as const),
    Queued: Object.freeze(['Loading', 'Unloaded', 'Released'] as const),
    Loading: Object.freeze(['Decoded', 'Released'] as const),
    Decoded: Object.freeze(['GpuReady', 'Released'] as const),
    GpuReady: Object.freeze(['InUse', 'Idle', 'Released'] as const),
    InUse: Object.freeze(['Idle'] as const),
    Idle: Object.freeze(['InUse', 'Released'] as const),
    Released: Object.freeze(['Queued'] as const),
  });

export function isAssetState(value: unknown): value is AssetState {
  return typeof value === 'string' && (ASSET_STATES as readonly string[]).includes(value);
}

export function getAllowedTransitions(from: AssetState): readonly AssetState[] {
  return ASSET_STATE_TRANSITIONS[from];
}

export function canTransitionAssetState(from: AssetState, to: AssetState): boolean {
  return ASSET_STATE_TRANSITIONS[from].includes(to);
}

/** 非法转移抛 `EngineError('INVALID_STATE')`，details 带 from/to/context。 */
export function assertAssetStateTransition(from: AssetState, to: AssetState, context?: string): void {
  if (canTransitionAssetState(from, to)) return;
  throw invalidState(
    `Illegal asset state transition: ${from} → ${to}${context === undefined ? '' : ` (${context})`}`,
    {
      details: { from, to, ...(context === undefined ? {} : { context }) },
      hint: '检查状态机调用顺序；合法转移表见 ASSET_STATE_TRANSITIONS（不可跳过阶段或从 InUse 直接 Released）',
    },
  );
}

/** 向状态机模块说明所有状态都存在合法出边（供静态/结构检查使用）。 */
export function describeStateMachine(): Readonly<Record<AssetState, readonly AssetState[]>> {
  return ASSET_STATE_TRANSITIONS;
}
