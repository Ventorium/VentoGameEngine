/**
 * update 服务接口（整包更新）。
 *
 * ## 硬规则
 *
 * 1. **不得暗示存在代码热更**（`docs/architecture/08-platform-services.md` §3.4）：
 *    小游戏代码变更走版本审核，**不存在代码热更**。本接口只有整包更新；
 *    资源增量走 `remote-assets.ts`，它同样不是代码热更。
 *    `UpdateStrategy` 只有 `immediate` / `flexible` 两档，没有"热更"取值。
 * 2. **不得假设平台有更新机制**：Web 刷新即最新，方法可选、能力由 `caps` 表达。
 * 3. **强制更新时由业务/引擎保存状态后重启**，本接口不负责存档。
 * 4. 接口里不出现任何平台名或渠道名（红线 22）。
 */

import type { Capability } from './capability';
import type { Unsubscribe } from './common';
import type { ServiceError, ServiceResult } from './errors';

/**
 * 更新应用策略。
 *
 * - `immediate`：全屏流程，用户确认后下载安装，可能需要重启。
 * - `flexible`：后台下载，下载完成后提示用户。
 *
 * **没有"代码热更"档位**——不要设计依赖代码热更的方案。
 */
export type UpdateStrategy = 'immediate' | 'flexible';

/** 更新检查结果。字段缺失即为 `undefined`，不得用占位值填充。 */
export interface UpdateInfo {
  readonly hasUpdate: boolean;
  readonly version?: string;
  /** 优先级。平台定义 0–5，≥4 视为高优先级；平台不提供时为 `undefined`。 */
  readonly priority?: number;
  /** 当前版本已落后多少天。平台不提供时为 `undefined`。 */
  readonly stalenessDays?: number;
}

/**
 * 应用更新请求的结果。
 *
 * 判别联合：柔性更新下载完成后需要业务决定何时重启，不能与"已重启"混为一谈。
 */
export type UpdateApplyResult =
  /** 新版本已就绪，需要重启才能生效。由业务/引擎保存状态后触发重启。 */
  | { readonly status: 'restart-required' }
  /** 已进入后台下载 / 等待用户确认，结果通过 `onReady` / `onFailed` 通知。 */
  | { readonly status: 'scheduled' };

/** update 服务能力。 */
export interface UpdateCapabilities {
  /** 平台是否提供整包更新机制。Web 刷新即最新，通常为 `unavailable`。 */
  readonly platformUpdate: Capability;
  /** 是否支持强制立即更新（需要重启）。 */
  readonly forceRestart: Capability;
  /** 是否支持后台柔性更新。 */
  readonly flexibleUpdate: Capability;
}

/**
 * update 服务。
 *
 * 所有方法可选。整个服务未提供时由 `registry.ts` 的 `ServiceRef` 表达。
 */
export interface UpdateService {
  readonly caps: UpdateCapabilities;

  /** 检查是否有新版本。 */
  check?(): Promise<ServiceResult<UpdateInfo>>;

  /** 应用更新。`immediate` 策略在部分平台上会直接重启应用。 */
  apply?(strategy: UpdateStrategy): Promise<ServiceResult<UpdateApplyResult>>;

  /** 新版本下载完成、可以重启时触发。 */
  onReady?(callback: () => void): Unsubscribe;

  /** 更新失败时触发。错误统一为 `ServiceError`，业务不解析平台原始错误。 */
  onFailed?(callback: (error: ServiceError) => void): Unsubscribe;
}
