/**
 * 测试夹具用的本地 `defineComponent`。
 *
 * 目的：证明组件 Schema 派生层**按结构识别**组件定义（`type` + `schema` + `defaults`），
 * 不依赖任何具体包（不 import `@ventogame/scene` / `core`）。
 *
 * 注意：本文件**不在**被扫描的组件目录里（`shared/` 不参与 `loadComponentCatalog`）。
 */

export interface FixtureComponentDefinition {
  readonly type: string;
  readonly schema: Record<string, unknown>;
  readonly defaults: Record<string, unknown>;
  readonly serialize?: (props: Record<string, unknown>) => unknown;
  readonly deserialize?: (data: unknown) => Record<string, unknown>;
}

export function defineComponent(definition: FixtureComponentDefinition): FixtureComponentDefinition {
  return Object.freeze({ ...definition });
}
