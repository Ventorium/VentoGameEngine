// ─────────────────────────────────────────────────────────────────────────────
// 本文件由 tools/gen-schema-types.ts 自动生成。
// 禁止手改：修改 specs/ 下的 Schema 后运行 `bun run gen:schema-types` 重新生成。
// 同步检查：`bun run check:schema-types`（产物与 Schema 不一致时以非零退出码失败）。
// ─────────────────────────────────────────────────────────────────────────────

/** env/*.env.json 环境预设（docs/architecture/09-project-structure.md §9）。 */
export type VentoEnv = {
  /** 可选的 Schema 自描述指针。 */
  "$schema"?: string;
  /** 文件格式版本，用于 Migration（ADR-0005 §4）。 */
  "version": number;
  /** 稳定 ID。 */
  "id": string;
  /** 显示名。 */
  "name"?: string;
  /** 时间设定。 */
  "time"?: VentoEnvTimeOfDay;
  /** 天气设定。 */
  "weather"?: VentoEnvWeather;
  /** 光照预设。 */
  "lighting"?: {
    /** 光照预设名。 */
    "preset"?: string;
  } & Record<string, unknown>;
  /** 氛围参数。 */
  "atmosphere"?: {
    /** 雾浓度 0–1。 */
    "fog"?: number;
  } & Record<string, unknown>;
} & Record<string, unknown>;

/** 游戏内时间。 */
export type VentoEnvTimeOfDay = {
  "hour"?: number;
  "minute"?: number;
  "day"?: number;
  "season"?: "spring" | "summer" | "autumn" | "winter";
};

/** 天气。 */
export type VentoEnvWeather = {
  /** 天气类型。 */
  "type"?: string;
  /** 强度 0–1。 */
  "intensity"?: number;
  /** 风。 */
  "wind"?: {
    /** 风向单位向量 [x, y]。 */
    "direction"?: number[];
    /** 风速。 */
    "speed"?: number;
  };
};
