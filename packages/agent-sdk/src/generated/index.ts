// ─────────────────────────────────────────────────────────────────────────────
// 本文件由 tools/gen-schema-types.ts 自动生成。
// 禁止手改：修改 specs/ 下的 Schema 后运行 `bun run gen:schema-types` 重新生成。
// 同步检查：`bun run check:schema-types`（产物与 Schema 不一致时以非零退出码失败）。
// ─────────────────────────────────────────────────────────────────────────────

export type { VentoAds, VentoAdsPlacement, VentoAdsReward, VentoAdsRewardGrantPolicy, VentoAdsFrequencyCap } from './ads';
export type { AssetRef } from './asset-ref';
export type { VentoBundle } from './bundle';
export type { ComponentSchema, ComponentSchemaTypeName } from './component-schema';
export type { VentoEnv, VentoEnvTimeOfDay, VentoEnvWeather } from './env';
export type { VentoProject, VentoProjectPlatformConfig, VentoProjectQualityConfig, VentoProjectTargetConfig } from './project';
export type { VentoResource } from './resource';
export type { VentoScene, VentoSceneCamera, VentoSceneEntity } from './scene';
export type { UidTable, UidTableUidEntry } from './uids';
