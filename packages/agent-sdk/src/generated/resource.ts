// ─────────────────────────────────────────────────────────────────────────────
// 本文件由 tools/gen-schema-types.ts 自动生成。
// 禁止手改：修改 specs/ 下的 Schema 后运行 `bun run gen:schema-types` 重新生成。
// 同步检查：`bun run check:schema-types`（产物与 Schema 不一致时以非零退出码失败）。
// ─────────────────────────────────────────────────────────────────────────────

import type { AssetRef } from './asset-ref';

/** resources/*.res.json 数据资源通用基类（docs/architecture/09-project-structure.md §7.2）。每类资源有独立 Schema（同样放在 specs/），通过 allOf 引用本基类并追加自己的字段。 */
export type VentoResource = {
  /** 可选的 Schema 自描述指针。 */
  "$schema"?: string;
  /** 文件格式版本，用于 Migration（ADR-0005 §4）。 */
  "version": number;
  /** 稳定 ID。 */
  "id": string;
  /** 显示名。 */
  "name": string;
  /** 资源类型（由具体资源 Schema 收窄为 enum）。 */
  "type"?: string;
  /** 对其他资源的引用（UID + path 双轨）。 */
  "refs"?: AssetRef[];
} & Record<string, unknown>;
