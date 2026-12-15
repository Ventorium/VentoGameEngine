/**
 * 组件模型。
 *
 * 硬性要求（`docs/architecture/05-entity-component.md` §2.2、AGENTS.md 红线 6）：
 * - 每个组件必须声明 Schema，且**可序列化属性只能在 `defineComponent({ schema })` 里声明一份**。
 * - 组件可动态增删、可运行时查询、有生命周期钩子。
 *
 * 校验时机：Schema 校验只在工具链执行（CLI / MCP / Validator），Runtime 不携带校验器
 * （ADR-0005 §3）。这里的 Schema 是**声明**，供工具链读取，不是运行时校验器。
 */

import { EngineError } from '@ventogame/core';

import type { Entity } from './entity';
import type { Scene } from './scene';

export type JsonSchemaTypeName =
  | 'string'
  | 'number'
  | 'integer'
  | 'boolean'
  | 'object'
  | 'array'
  | 'null';

/** JSON Schema 子集：只声明引擎实际用到的关键字。 */
export interface JsonSchema {
  readonly type?: JsonSchemaTypeName | readonly JsonSchemaTypeName[];
  readonly description?: string;
  readonly enum?: readonly (string | number | boolean | null)[];
  readonly minimum?: number;
  readonly maximum?: number;
  readonly items?: JsonSchema;
  readonly properties?: Readonly<Record<string, JsonSchema>>;
  readonly required?: readonly string[];
  readonly additionalProperties?: boolean;
  readonly default?: unknown;
}

export interface ComponentHookContext {
  readonly scene: Scene;
  readonly entity: Entity;
}

export interface ComponentHooks<TProps extends object> {
  onAttach?(ctx: ComponentHookContext, props: TProps): void;
  onUpdate?(ctx: ComponentHookContext, props: TProps, dtMs: number): void;
  onDetach?(ctx: ComponentHookContext, props: TProps): void;
}

export interface ComponentDefinition<TProps extends object> {
  /** 组件类型标识，即场景 JSON 里的键名。必须唯一。 */
  readonly type: string;
  readonly schema: JsonSchema;
  readonly defaults: TProps;
  readonly hooks?: ComponentHooks<TProps>;
  /** 自定义序列化。默认直接输出 props。 */
  serialize?(props: TProps): unknown;
  /** 自定义反序列化，把 JSON 数据规整为 props 覆盖值。 */
  deserialize?(data: unknown): Partial<TProps>;
}

/** 任意组件定义（注册表内部使用）。 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- 组件 props 类型各异，注册表需要擦除类型
export type AnyComponentDefinition = ComponentDefinition<any>;

export interface ComponentInstance<TProps extends object = Record<string, unknown>> {
  readonly type: string;
  props: TProps;
  enabled: boolean;
}

/** 任意组件实例（实体与场景内部遍历用）。 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- 组件 props 类型各异，容器需要擦除类型
export type AnyComponentInstance = ComponentInstance<any>;

/**
 * 声明一个组件。
 *
 * 组件的可序列化属性**只能**在这里声明一份（AGENTS.md 红线 6），
 * 避免 Schema 与 TS 类型各写一遍导致漂移。
 */
export function defineComponent<TProps extends object>(
  definition: ComponentDefinition<TProps>,
): ComponentDefinition<TProps> {
  if (definition.type.length === 0) {
    throw new EngineError('INVALID_ARGUMENT', 'component type must not be empty');
  }
  return Object.freeze({ ...definition });
}

/** 组件类型注册表。场景通过它把 JSON 里的组件键名解析为定义。 */
export class ComponentRegistry {
  private readonly definitions = new Map<string, AnyComponentDefinition>();

  get size(): number {
    return this.definitions.size;
  }

  register<TProps extends object>(definition: ComponentDefinition<TProps>): void {
    if (this.definitions.has(definition.type)) {
      throw new EngineError('DUPLICATE_ID', `component type already registered: ${definition.type}`, {
        details: { type: definition.type },
      });
    }
    this.definitions.set(definition.type, definition);
  }

  has(type: string): boolean {
    return this.definitions.has(type);
  }

  get(type: string): AnyComponentDefinition | undefined {
    return this.definitions.get(type);
  }

  /** 取定义，缺失时抛 `UNKNOWN_COMPONENT`。 */
  require(type: string): AnyComponentDefinition {
    const definition = this.definitions.get(type);
    if (!definition) {
      throw new EngineError('UNKNOWN_COMPONENT', `unknown component type: ${type}`, {
        details: { type },
        hint: '组件类型必须先注册到 ComponentRegistry；未知类型应在 Validator 阶段报错，而不是运行时忽略',
      });
    }
    return definition;
  }

  list(): AnyComponentDefinition[] {
    return [...this.definitions.values()];
  }
}
