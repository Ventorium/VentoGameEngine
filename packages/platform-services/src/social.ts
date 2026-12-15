/**
 * social 服务接口（分享 / 排行榜 / 关系链）。
 *
 * ## 硬规则
 *
 * 1. **关系链数据可能必须在隔离上下文处理，主域读不到**（`docs/architecture/08-platform-services.md` §3.7）。
 *    因此本接口**没有** `getFriends()` 之类的主域关系链读取方法——
 *    关系链只能通过 `SocialCapabilities` 的两个能力表达：
 *    - `relationshipChainInMainContext`：主域是否可读；
 *    - `relationshipChainInIsolatedContext`：是否可在隔离上下文处理。
 *    主域不可读时必须声明 `unavailable` + `REQUIRES_ISOLATED_CONTEXT`，
 *    业务要走显式 opt-in 的扩展能力，并注意隔离上下文的产物是**平台原生画布叠加层**，
 *    不走引擎 RenderGraph。
 * 2. **不得伪造关系链能力**（红线 14）：渠道没有就是 `unavailable`。
 * 3. 分享失败 / 用户取消不得影响游戏逻辑。
 * 4. 接口里不出现任何渠道名（红线 22）。
 */

import type { Capability } from './capability';
import type { ServiceError, ServiceResult } from './errors';

/** 分享负载。字段缺失即为 `undefined`，不得用占位值填充。 */
export interface SharePayload {
  readonly title?: string;
  readonly text?: string;
  readonly imageUrl?: string;
  readonly url?: string;
}

/** 分享结果。判别联合：用户取消与失败对业务的意义不同。 */
export type ShareResult =
  | { readonly status: 'shared' }
  | { readonly status: 'cancelled' }
  | { readonly status: 'failed'; readonly error: ServiceError };

/** 排行榜条目。 */
export interface LeaderboardEntry {
  readonly rank: number;
  readonly displayName: string;
  readonly score: number;
  /** 是否为当前玩家。平台不提供时为 `undefined`，不得伪造。 */
  readonly isSelf?: boolean;
}

/** social 服务能力。 */
export interface SocialCapabilities {
  /** 是否能调起分享。 */
  readonly share: Capability;
  /** 是否能读取排行榜。 */
  readonly leaderboard: Capability;
  /**
   * 关系链 / 好友数据在**主域**是否可读。
   *
   * 必须在隔离上下文处理时为 `unavailable` + `REQUIRES_ISOLATED_CONTEXT`，
   * 此时主域**不得**提供任何关系链读取方法。
   */
  readonly relationshipChainInMainContext: Capability;
  /** 关系链数据是否可在隔离上下文中处理（主域通过叠加层间接呈现）。 */
  readonly relationshipChainInIsolatedContext: Capability;
}

/**
 * social 服务。
 *
 * 所有方法可选。整个服务未提供时由 `registry.ts` 的 `ServiceRef` 表达。
 * **本接口不提供主域关系链读取方法**——见上方硬规则 1。
 */
export interface SocialService {
  readonly caps: SocialCapabilities;

  /** 调起分享。 */
  share?(payload: SharePayload): Promise<ServiceResult<ShareResult>>;

  /** 读取排行榜。 */
  getLeaderboard?(leaderboardId: string): Promise<ServiceResult<readonly LeaderboardEntry[]>>;
}
