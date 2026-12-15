/**
 * 组件 Schema 派生层（P0 切片 C2）。
 *
 * 职责：从项目 `scripts/components/*.ts` 声明的组件定义派生可校验的 JSON Schema，
 * 并对场景里的组件实例做校验（含「schema 外的字段即报错」）、默认值补齐、定义一致性检查。
 *
 * 依赖方向：只依赖本包 `schema/`（切片 A）与 Node/Bun 标准库；
 * **不 import `@ventogame/core` / `scene` / `platform` / `engine`**（与 `packages/scene` 只做结构兼容）。
 *
 * 本切片**不做**：Project API、场景读写、Validator 编排、CLI / MCP。
 */

export { ComponentCatalog, createComponentCatalog } from './catalog';
export type { CreateComponentCatalogOptions, CreateComponentCatalogResult } from './catalog';

export { loadComponentCatalog } from './load';
export type { LoadComponentCatalogOptions } from './load';

export {
  cloneJsonValue,
  deriveComponentSchema,
  describeValue,
  isComponentDefinition,
  isObjectNode,
  isPlainObject,
  looksLikePropertyMap,
} from './definition';

export { ComponentError, isComponentError } from './types';
export type {
  ComponentDefinition,
  ComponentEntry,
  ComponentErrorOptions,
  ComponentIssue,
  ComponentIssueCode,
  ComponentSource,
  ValidateInstanceOptions,
} from './types';
