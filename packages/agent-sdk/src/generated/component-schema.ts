// ─────────────────────────────────────────────────────────────────────────────
// 本文件由 tools/gen-schema-types.ts 自动生成。
// 禁止手改：修改 specs/ 下的 Schema 后运行 `bun run gen:schema-types` 重新生成。
// 同步检查：`bun run check:schema-types`（产物与 Schema 不一致时以非零退出码失败）。
// ─────────────────────────────────────────────────────────────────────────────

/** 元 Schema：校验 defineComponent({ schema }) 声明（packages/scene/src/component.ts 的 JsonSchema 接口）。只接受引擎实际支持的 JSON Schema 关键字子集；出现子集外的关键字一律报错，与 agent-sdk 校验器「不支持即报错」策略一致。 */
export type ComponentSchema = {
  /** JSON 值类型；可以是单个类型名或类型名数组。 */
  "type"?: ComponentSchemaTypeName | ComponentSchemaTypeName[];
  /** 人类/AI 可读说明。 */
  "description"?: string;
  /** 取值枚举。 */
  "enum"?: unknown[];
  /** 数值下限（含）。 */
  "minimum"?: number;
  /** 数值上限（含）。 */
  "maximum"?: number;
  /** 数组元素 Schema。 */
  "items"?: ComponentSchema;
  /** 对象属性名 → 属性 Schema。 */
  "properties"?: Record<string, ComponentSchema>;
  /** 必填属性名列表。 */
  "required"?: string[];
  /** 是否允许声明外的属性。引擎组件 Schema 只支持 boolean。 */
  "additionalProperties"?: boolean;
  /** 缺省值。 */
  "default"?: unknown;
};

export type ComponentSchemaTypeName = "string" | "number" | "integer" | "boolean" | "object" | "array" | "null";
