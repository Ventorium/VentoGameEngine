/**
 * gameplay-state 服务接口（渠道通用生命周期上报）。
 *
 * ## 这不是广告 API
 *
 * `loadingStart/Stop`、`gameplayStart/Stop`、`happytime` 是**发行渠道要求的通用生命周期语义**
 * （AGENTS.md 红线 20 / ADR-0012 §6.5），**不得**塞进 `AdsService`。
 * 多个渠道强制要求，缺失会导致审核不通过或广告不填充。
 *
 * ## 硬规则
 *
 * 1. **必须幂等且不抛错**：渠道 SDK 可能未加载、处于禁用环境、或调用抛错。
 *    因此方法同步返回 `void`、不 throw、不返回结果——业务没有可处理的失败分支。
 * 2. **调用点应集中在主循环 / 场景切换的少数几个位置**，不允许业务代码到处调。
 *    **本切片不在主循环、场景切换、生命周期里插入任何调用点**（红线 24 / ADR-0013 §3）——
 *    钩子的正确位置取决于主循环最终形态，而主循环还没写。
 * 3. `gameplayStart/Stop` 的语义边界（什么算"在游玩"）要在项目里统一约定，
 *    否则渠道的广告时机判定会乱。
 * 4. 不得假设渠道有这些能力：方法可选，能力由 `caps` 如实表达（红线 14）。
 * 5. 接口里不出现任何渠道名（红线 22）。
 */

import type { Capability } from './capability';

/** gameplay-state 服务能力。 */
export interface GameplayStateCapabilities {
  /** 是否要求上报加载开始 / 结束。 */
  readonly loading: Capability;
  /** 是否要求上报游玩开始 / 结束。 */
  readonly gameplay: Capability;
  /** 是否要求上报欢乐时刻。 */
  readonly happyTime: Capability;
}

/**
 * gameplay-state 服务。
 *
 * 所有方法可选：渠道不要求的能力**不得存在方法**。
 * 方法必须幂等、不抛错。调用点由 P4 接入时统一放置，本切片不插桩。
 */
export interface GameplayStateService {
  readonly caps: GameplayStateCapabilities;

  /** 包住加载画面：开始加载。 */
  loadingStart?(): void;

  /** 包住加载画面：可玩时必须调用。 */
  loadingStop?(): void;

  /** 玩家正在游玩（关卡开始、取消暂停）。 */
  gameplayStart?(): void;

  /** 玩家不在游玩（关卡结束、Game Over、暂停、退出到菜单）。 */
  gameplayStop?(): void;

  /** 通关等欢乐时刻，供渠道做数据分析。 */
  happyTime?(): void;
}
