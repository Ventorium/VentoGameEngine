// ─────────────────────────────────────────────────────────────────────────────
// 本文件由 tools/gen-schema-types.ts 自动生成。
// 禁止手改：修改 specs/ 下的 Schema 后运行 `bun run gen:schema-types` 重新生成。
// 同步检查：`bun run check:schema-types`（产物与 Schema 不一致时以非零退出码失败）。
// ─────────────────────────────────────────────────────────────────────────────

/** 资源引用：UID + path 双轨（docs/architecture/09-project-structure.md §4）。uid 是权威引用，path 是可读提示。 */
export type AssetRef = {
  /** 稳定资源 ID（8 位小写十六进制），文件改名/移动后不变。 */
  "uid": string;
  /** 项目内相对路径（POSIX 分隔符）。validate 校验 uid 与 path 一致，不一致时以 uid 为准。 */
  "path": string;
};
