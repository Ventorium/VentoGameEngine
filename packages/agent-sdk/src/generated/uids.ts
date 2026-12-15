// ─────────────────────────────────────────────────────────────────────────────
// 本文件由 tools/gen-schema-types.ts 自动生成。
// 禁止手改：修改 specs/ 下的 Schema 后运行 `bun run gen:schema-types` 重新生成。
// 同步检查：`bun run check:schema-types`（产物与 Schema 不一致时以非零退出码失败）。
// ─────────────────────────────────────────────────────────────────────────────

/** .vento/uids.json：UID ↔ path 映射表（docs/architecture/09-project-structure.md §4）。用数组承载，使「同一 uid 指向两个 path」「同一 path 被两个 uid 占用」在文件层面可表达、可检测。 */
export type UidTable = {
  /** 可选的 Schema 自描述指针。 */
  "$schema"?: string;
  /** 映射表格式版本，用于 Migration（ADR-0005 §4）。 */
  "version": number;
  /** UID 条目，写盘时按 uid 升序排列以保证 diff 稳定。 */
  "entries": UidTableUidEntry[];
};

/** 单条 UID ↔ path 映射。 */
export type UidTableUidEntry = {
  /** 稳定资源 ID（8 位小写十六进制），由 crypto.getRandomValues 生成，与路径解耦。 */
  "uid": string;
  /** 项目内相对路径（POSIX 分隔符）。 */
  "path": string;
};
