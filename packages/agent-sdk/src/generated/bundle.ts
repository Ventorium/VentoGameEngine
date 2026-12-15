// ─────────────────────────────────────────────────────────────────────────────
// 本文件由 tools/gen-schema-types.ts 自动生成。
// 禁止手改：修改 specs/ 下的 Schema 后运行 `bun run gen:schema-types` 重新生成。
// 同步检查：`bun run check:schema-types`（产物与 Schema 不一致时以非零退出码失败）。
// ─────────────────────────────────────────────────────────────────────────────

import type { AssetRef } from './asset-ref';

/** bundles/*.bundle.json 资源分组定义（docs/architecture/09-project-structure.md §8）。 */
export type VentoBundle = {
  /** 可选的 Schema 自描述指针。 */
  "$schema"?: string;
  /** 文件格式版本，用于 Migration（ADR-0005 §4）。 */
  "version": number;
  /** 稳定 ID。 */
  "id": string;
  /** 显示名。 */
  "name": string;
  /** 交付方式：bundled 随包 / subpackage 平台分包 / remote CDN 远程包。 */
  "delivery"?: "bundled" | "subpackage" | "remote";
  /** 加载优先级，数值越小越先加载。 */
  "priority"?: number;
  /** 预估体积，纳入 Memory Budget（§8：不允许无限制预加载）。 */
  "estimatedBytes"?: number;
  /** 本组包含的资源（UID + path 双轨）。 */
  "includes"?: AssetRef[];
  /** 随本组一起预加载的另一个 bundle 引用；无则省略。 */
  "preloadWith"?: {
    "uid": string;
    "path": string;
  } | null;
} & Record<string, unknown>;
