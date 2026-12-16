// ─────────────────────────────────────────────────────────────────────────────
// 本文件由 tools/gen-schema-types.ts 自动生成。
// 禁止手改：修改 specs/ 下的 Schema 后运行 `bun run gen:schema-types` 重新生成。
// 同步检查：`bun run check:schema-types`（产物与 Schema 不一致时以非零退出码失败）。
// ─────────────────────────────────────────────────────────────────────────────

/** services/ads.json 广告点位声明（docs/architecture/08-platform-services.md §3.2 / §6 / §9.4）。点位必须数据化声明，业务禁止随手 show()；频次上限只声明不执行（风控由 P4/P5 实现）。 */
export type VentoAds = {
  /** 可选的 Schema 自描述指针。 */
  "$schema"?: string;
  /** 文件格式版本，用于 Migration（ADR-0005 §4）。 */
  "version": number;
  /** 广告点位声明列表；顺序保留并作为 listPlacements() 的顺序。跨字段规则（点位 id 唯一、rewarded 必须声明 reward、interstitial / banner 不得声明 reward、frequencyCap 至少声明一个字段）由 agent-sdk 的 validateAdsConfig 与渠道适配器构造校验强制执行——本仓库的 JSON Schema 子集不支持 if/then。 */
  "placements": VentoAdsPlacement[];
};

/** 单个广告点位声明（与 platform-services 的 AdPlacementDeclaration 对齐）。 */
export type VentoAdsPlacement = {
  /** 点位稳定 ID；业务调用 showXxx 时只能引用已声明点位。 */
  "id": string;
  /** 广告类型。 */
  "type": "rewarded" | "interstitial" | "banner";
  /** 触发时机描述（业务语义，例如战斗失败后；服务层不解释、不据此做任何判断）。 */
  "trigger": string;
  /** 奖励声明；rewarded 点位必填，interstitial / banner 点位不得声明。 */
  "reward"?: VentoAdsReward;
  /** 单点位频次上限声明（只声明不执行）。 */
  "frequencyCap"?: VentoAdsFrequencyCap;
};

/** 点位奖励声明。服务层不解释 kind 的业务含义。 */
export type VentoAdsReward = {
  /** 奖励标识（业务语义，例如复活一次）。服务层只透传。 */
  "kind": string;
  /** 奖励发放策略。 */
  "grant": VentoAdsRewardGrantPolicy;
};

/** 奖励发放策略：client-acknowledged 仅客户端回调（不得用于高价值奖励）；server-verification-required 必须由业务服务端校验。 */
export type VentoAdsRewardGrantPolicy = {
  /** 只有客户端回调确认。不得用于高价值奖励（红线 19）。 */
  "policy": "client-acknowledged";
} | {
  /** 必须由服务端校验通过后才能发放。 */
  "policy": "server-verification-required";
};

/** 单点位频次上限，字段均为非负整数（0 表示 0 次 / 0ms 间隔，由风控实现解释）；至少声明一个字段（运行时校验强制执行）。 */
export type VentoAdsFrequencyCap = {
  /** 单次会话内最多展示次数（非负整数）。 */
  "maxPerSession"?: number;
  /** 两次展示的最小间隔毫秒数（非负整数）。 */
  "minIntervalMs"?: number;
  /** 自然日内最多展示次数（非负整数）。 */
  "maxPerDay"?: number;
};
