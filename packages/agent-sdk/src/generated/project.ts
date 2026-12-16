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
  /** 构建目标声明（目标名 → { platform, channel, ... }）；docs/architecture/08-platform-services.md §6。vento build 按 --target 或 --platform/--channel 解析并校验已实现组合。 */
  "targets"?: Record<string, VentoProjectTargetConfig>;
  /** 屏幕朝向（微信 game.json 的 deviceOrientation 等）。 */
  "deviceOrientation"?: "portrait" | "landscape" | "landscapeLeft" | "landscapeRight";
  /** 项目级默认朝向（别名，target 级 deviceOrientation 优先）。 */
  "orientation"?: "portrait" | "landscape" | "landscapeLeft" | "landscapeRight";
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
  /** 平台级默认朝向（target 级 deviceOrientation 优先）。 */
  "deviceOrientation"?: "portrait" | "landscape" | "landscapeLeft" | "landscapeRight";
};

/** 画质与性能目标。 */
export type VentoProjectQualityConfig = {
  /** 目标帧率。 */
  "targetFPS"?: number;
};

/** 单个构建目标（平台 + 渠道 + 目标级覆盖配置）。字段级约束由 @ventogame/packager 复核并与构建矩阵/服务能力校验结合。 */
export type VentoProjectTargetConfig = {
  /** 运行平台标识（browser / wechat / android-webview / douyin 等）。 */
  "platform": string;
  /** 发行渠道标识（缺省 none）。 */
  "channel"?: string;
  /**
   * 渲染后端选择（auto 仍做能力检测；显式 webgpu 失败不静默降级）。
   * @default "auto"
   */
  "backend"?: "auto" | "webgpu" | "webgl2";
  /**
   * 最低 Feature Level。
   * @default 0
   */
  "minFeatureLevel"?: number;
  /** 平台分包边界（微信 game.json 的 subpackages 由它生成；列出 bundles/*.bundle.json 路径）。 */
  "subpackages"?: string[];
  /** 声明为独立分包的分包 bundle 路径（须为 subpackages 子集；仅支持独立分包的平台）。 */
  "independentSubpackages"?: string[];
  /** 目标朝向（微信 game.json 的 deviceOrientation；缺省 portrait）。 */
  "deviceOrientation"?: "portrait" | "landscape" | "landscapeLeft" | "landscapeRight";
  /** deviceOrientation 的别名（同时给出时必须一致）。 */
  "orientation"?: "portrait" | "landscape" | "landscapeLeft" | "landscapeRight";
};
