// ─────────────────────────────────────────────────────────────────────────────
// 本文件由 tools/gen-schema-types.ts 自动生成。
// 禁止手改：修改 specs/ 下的 Schema 后运行 `bun run gen:schema-types` 重新生成。
// 同步检查：`bun run check:schema-types`（产物与 Schema 不一致时以非零退出码失败）。
// ─────────────────────────────────────────────────────────────────────────────

import type { AssetRef } from './asset-ref';

/** scenes/*.scene.json 场景文件（docs/architecture/09-project-structure.md §6）。 */
export type VentoScene = {
  /** 可选的 Schema 自描述指针。 */
  "$schema"?: string;
  /** 场景文件格式版本，用于 Schema Migration（ADR-0005 §4）。 */
  "version": number;
  /** 场景稳定 ID。 */
  "id": string;
  /** 场景显示名。 */
  "name"?: string;
  /** 环境预设引用（env/*.env.json）。 */
  "environment"?: AssetRef;
  /** 初始相机。 */
  "camera"?: VentoSceneCamera;
  /** 实体列表（扁平存储，父子关系由 parent 表达）。 */
  "entities"?: VentoSceneEntity[];
};

/** 场景初始相机。 */
export type VentoSceneCamera = {
  /** 投影类型。 */
  "type"?: "orthographic" | "perspective";
  /** 缩放倍率。 */
  "zoom"?: number;
  /** 相机位置 [x, y, z]。 */
  "position"?: number[];
};

/** 场景实体。 */
export type VentoSceneEntity = {
  /** 实体稳定 ID，重命名实体不改 id。 */
  "id": string;
  /** 实体显示名。 */
  "name"?: string;
  /** 父实体 id；顶层实体省略或写 null。 */
  "parent"?: string | null;
  /** 组件类型名 → 组件实例。实例的精确校验由 Validator 结合组件注册表完成，本 Schema 只保证是 object。 */
  "components"?: Record<string, Record<string, unknown>>;
};
