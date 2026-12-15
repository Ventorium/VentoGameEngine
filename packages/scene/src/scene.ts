/**
 * Scene：实体容器 + 组件索引 + 序列化。
 *
 * 存储模型（`docs/architecture/05-entity-component.md` §4）：
 * - 对外面向对象 API；
 * - Transform 数据在 `TransformStore`（SoA）中，组件实例只持有槽位视图；
 * - 序列化输出按 Schema 声明的结构，键名即组件类型标识。
 */

import { EngineError, type Logger } from '@ventogame/core';

import { Entity } from './entity';
import type { AnyComponentDefinition, ComponentRegistry } from './component';
import { TransformStore } from './transform';

/** 场景 JSON 的实体描述。 */
export interface EntityData {
  readonly id: string;
  readonly name?: string;
  /** 父实体 ID；缺省表示根节点。 */
  readonly parent?: string;
  readonly components: Readonly<Record<string, unknown>>;
}

export interface SceneData {
  readonly version: 1;
  readonly id: string;
  readonly name?: string;
  readonly entities: readonly EntityData[];
}

export interface SceneOptions {
  readonly id: string;
  readonly name?: string;
  readonly registry: ComponentRegistry;
  readonly logger?: Logger;
}

export class Scene {
  readonly id: string;
  name: string;
  readonly registry: ComponentRegistry;
  readonly transforms = new TransformStore();

  private readonly entityMap = new Map<string, Entity>();
  /** 创建顺序。查询与序列化都以它为准，保证输出确定性。 */
  private readonly order: Entity[] = [];
  private readonly typeIndex = new Map<string, Set<Entity>>();
  private readonly logger: Logger | undefined;

  constructor(options: SceneOptions) {
    if (options.id.length === 0) {
      throw new EngineError('INVALID_ARGUMENT', 'scene id must not be empty');
    }
    this.id = options.id;
    this.name = options.name ?? options.id;
    this.registry = options.registry;
    this.logger = options.logger;
  }

  get entityCount(): number {
    return this.order.length;
  }

  createEntity(id: string, name?: string): Entity {
    if (id.length === 0) {
      throw new EngineError('INVALID_ARGUMENT', 'entity id must not be empty');
    }
    if (this.entityMap.has(id)) {
      throw new EngineError('DUPLICATE_ID', `entity id already exists in scene "${this.id}": ${id}`, {
        details: { sceneId: this.id, entityId: id },
        hint: 'Entity ID 必须稳定且唯一；AI 与存档都依赖它定位对象',
      });
    }

    const entity = new Entity(this, id, name ?? id);
    this.entityMap.set(id, entity);
    this.order.push(entity);
    this.logger?.debug('entity created', { sceneId: this.id, entityId: id });
    return entity;
  }

  /** 销毁实体（含子实体）。返回是否确实销毁了实体。 */
  destroyEntity(target: Entity | string): boolean {
    const entity = typeof target === 'string' ? this.entityMap.get(target) : target;
    if (!entity || !entity.isAlive || entity.scene !== this) return false;
    entity.destroy();
    return true;
  }

  getEntity(id: string): Entity | undefined {
    return this.entityMap.get(id);
  }

  requireEntity(id: string): Entity {
    const entity = this.entityMap.get(id);
    if (!entity) {
      throw new EngineError('NOT_FOUND', `entity not found in scene "${this.id}": ${id}`, {
        details: { sceneId: this.id, entityId: id },
      });
    }
    return entity;
  }

  hasEntity(id: string): boolean {
    return this.entityMap.has(id);
  }

  /** 全部实体，按创建顺序。返回副本，外部修改不影响内部顺序。 */
  entities(): Entity[] {
    return [...this.order];
  }

  /**
   * 查询同时拥有全部给定组件的实体，结果按创建顺序。
   *
   * 不传参数时返回全部实体。
   */
  query(...definitions: readonly (AnyComponentDefinition | string)[]): Entity[] {
    if (definitions.length === 0) return [...this.order];

    const types = definitions.map((d) => (typeof d === 'string' ? d : d.type));
    let smallest: Set<Entity> | undefined;
    for (const type of types) {
      const set = this.typeIndex.get(type);
      if (!set || set.size === 0) return [];
      if (!smallest || set.size < smallest.size) smallest = set;
    }

    const result: Entity[] = [];
    for (const entity of this.order) {
      if (!smallest!.has(entity)) continue;
      if (types.every((type) => entity.hasComponent(type))) {
        result.push(entity);
      }
    }
    return result;
  }

  /** 推进组件的 `onUpdate` 钩子。只调用 enabled 的组件。 */
  update(dtMs: number): void {
    for (const entity of this.order) {
      const components = entity.componentList;
      for (let i = 0; i < components.length; i += 1) {
        const instance = components[i]!;
        if (!instance.enabled) continue;
        const definition = this.registry.get(instance.type);
        definition?.hooks?.onUpdate?.({ scene: this, entity }, instance.props, dtMs);
      }
    }
  }

  /** 序列化为场景 JSON 数据。 */
  serialize(): SceneData {
    const entities: EntityData[] = [];
    for (const entity of this.order) {
      const components: Record<string, unknown> = {};
      for (const instance of entity.componentList) {
        const definition = this.registry.require(instance.type);
        components[instance.type] = definition.serialize
          ? definition.serialize(instance.props)
          : (JSON.parse(JSON.stringify(instance.props)) as unknown);
      }

      const parent = entity.parent;
      entities.push({
        id: entity.id,
        name: entity.name,
        ...(parent ? { parent: parent.id } : {}),
        components,
      });
    }

    return { version: 1, id: this.id, name: this.name, entities };
  }

  /** 销毁全部实体并释放存储。 */
  clear(): void {
    for (const entity of [...this.order]) {
      entity.destroy();
    }
    this.entityMap.clear();
    this.order.length = 0;
    this.typeIndex.clear();
    this.transforms.clear();
  }

  /** @internal 由 Entity 维护组件索引。 */
  indexAdd(entity: Entity, type: string): void {
    let set = this.typeIndex.get(type);
    if (!set) {
      set = new Set();
      this.typeIndex.set(type, set);
    }
    set.add(entity);
  }

  /** @internal */
  indexRemove(entity: Entity, type: string): void {
    const set = this.typeIndex.get(type);
    if (!set) return;
    set.delete(entity);
    if (set.size === 0) this.typeIndex.delete(type);
  }

  /** @internal 由 Entity.destroy 调用。 */
  removeEntityInternal(entity: Entity): void {
    this.entityMap.delete(entity.id);
    const index = this.order.indexOf(entity);
    if (index >= 0) this.order.splice(index, 1);
    for (const set of this.typeIndex.values()) {
      set.delete(entity);
    }
    this.logger?.debug('entity destroyed', { sceneId: this.id, entityId: entity.id });
  }
}

export interface DeserializeSceneOptions {
  readonly id?: string;
  readonly name?: string;
  readonly logger?: Logger;
}

/**
 * 从场景 JSON 数据构建场景。
 *
 * 未知组件类型抛 `UNKNOWN_COMPONENT`（不是运行时忽略）：
 * 未知类型应在 Validator 阶段报错（`docs/architecture/05-entity-component.md` §6）。
 */
export function deserializeScene(
  data: SceneData,
  registry: ComponentRegistry,
  options: DeserializeSceneOptions = {},
): Scene {
  if (data.version !== 1) {
    throw new EngineError('SCHEMA_VIOLATION', `unsupported scene data version: ${String(data.version)}`, {
      details: { version: data.version },
      hint: '场景数据需要 Migration；请用对应版本的工具链重新导出',
    });
  }

  const scene = new Scene({
    id: options.id ?? data.id,
    name: options.name ?? data.name,
    registry,
    ...(options.logger === undefined ? {} : { logger: options.logger }),
  });

  for (const entityData of data.entities) {
    const entity = scene.createEntity(entityData.id, entityData.name);
    for (const [type, raw] of Object.entries(entityData.components)) {
      const definition = registry.require(type);
      const overrides = definition.deserialize
        ? definition.deserialize(raw)
        : (raw as Record<string, unknown>);
      entity.addComponent(definition, overrides);
    }
  }

  for (const entityData of data.entities) {
    if (entityData.parent === undefined) continue;
    const child = scene.requireEntity(entityData.id);
    const parent = scene.getEntity(entityData.parent);
    if (!parent) {
      throw new EngineError('NOT_FOUND', `parent entity not found: ${entityData.parent}`, {
        details: { entityId: entityData.id, parentId: entityData.parent },
      });
    }
    child.setParent(parent);
  }

  return scene;
}
