// ─────────────────────────────────────────────────────────────────────────────
// 本文件由 tools/gen-schema-types.ts 自动生成。
// 禁止手改：修改 specs/ 下的 Schema 后运行 `bun run gen:schema-types` 重新生成。
// 同步检查：`bun run check:schema-types`（产物与 Schema 不一致时以非零退出码失败）。
// ─────────────────────────────────────────────────────────────────────────────

import type { AssetRef } from './asset-ref';

/** vento.project.json 项目清单（docs/architecture/09-project-structure.md §3）。 */
export type VentoProject = {
  /** 可选的 Schema 自描述指针。 */
  "$schema"?: string;
  /** 项目清单格式版本（与 Schema version 对应），用于 Migration。 */
  "vento": string;
  /** 项目稳定 ID。 */
  "id": string;
  /** 项目显示名。 */
  "name": string;
  /** 入口场景引用（UID + path 双轨）。 */
  "entry": AssetRef;
  /** 按运行平台覆盖后端选择与最低 Feature Level。不覆盖能力检测本身。 */
  "platforms"?: {
    "web"?: VentoProjectPlatformConfig;
    "android"?: VentoProjectPlatformConfig;
    "wechat"?: VentoProjectPlatformConfig;
    "douyin"?: VentoProjectPlatformConfig;
  } & Record<string, VentoProjectPlatformConfig>;
  /** 项目依赖的平台服务。vento build --platform X 校验该平台是否满足，缺失则报错。 */
  "services"?: Array<"account" | "ads" | "commerce" | "update" | "remote-assets" | "compliance" | "social" | "analytics" | "gameplay-state">;
  /** 画质与性能目标。 */
  "quality"?: VentoProjectQualityConfig;
  /** 约定目录之外的扩展目录登记，必须写明用途（§2.1）。 */
  "extensions"?: Record<string, unknown>;
};

/** 单个运行平台的配置。 */
export type VentoProjectPlatformConfig = {
  /**
   * 渲染后端选择。auto 仍会做能力检测；显式指定 webgpu 时失败即报错，不静默降级。
   * @default "auto"
   */
  "backend"?: "auto" | "webgpu" | "webgl2";
  /**
   * 项目声明的最低 Feature Level（L0–L3）。运行时检测不满足则报错。
   * @default 0
   */
  "minFeatureLevel"?: number;
  /** 平台分包边界（微信 game.json 的 subpackages 由它生成）。 */
  "subpackages"?: string[];
};

/** 画质与性能目标。 */
export type VentoProjectQualityConfig = {
  /** 目标帧率。 */
  "targetFPS"?: number;
};
