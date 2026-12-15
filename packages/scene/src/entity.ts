/**
 * Entity：稳定 ID + 组件集合 + 父子层级。
 *
 * 硬性要求（`docs/architecture/05-entity-component.md` §2.2）：
 * - ID 在场景内唯一且稳定，跨保存 / 加载保持一致（AI 与存档依赖它定位对象）。
 * - 组件可动态增删、可运行时查询。
 */

import { EngineError } from '@ventogame/core';

import type {
  AnyComponentDefinition,
  AnyComponentInstance,
  ComponentDefinition,
  ComponentInstance,
} from './component';
import type { Scene } from './scene';
import { TRANSFORM_COMPONENT, type TransformProps } from './transform';

export class Entity {
  readonly id: string;
  name: string;

  /**
   * 组件实例列表（按添加顺序）。
   *
   * @internal 供 Scene 遍历；外部请用 `getComponent` / `hasComponent`。
   */
  readonly componentList: AnyComponentInstance[] = [];

  private readonly instances = new Map<string, AnyComponentInstance>();
  private parentEntity: Entity | null = null;
  private readonly childEntities: Entity[] = [];
  private alive = true;

  /**
   * Transform 在 `TransformStore` 中的槽位；未挂 Transform 时为 null。
   *
   * @internal 供场景与测试读取存储槽位。
   */
  transformSlot: number | null = null;

  /** @internal 由 Scene.createEntity 创建。 */
  constructor(
    private readonly sceneRef: Scene,
    id: string,
    name: string,
  ) {
    this.id = id;
    this.name = name;
  }

  get scene(): Scene {
    return this.sceneRef;
  }

  get parent(): Entity | null {
    return this.parentEntity;
  }

  get children(): readonly Entity[] {
    return this.childEntities;
  }

  get isAlive(): boolean {
    return this.alive;
  }

  /** Transform 组件的 props 视图；未挂 Transform 时为 null。 */
  get transform(): TransformProps | null {
    const instance = this.instances.get(TRANSFORM_COMPONENT.type);
    return instance ? (instance.props as TransformProps) : null;
  }

  /**
   * 挂载组件。
   *
   * - 同类型组件只能有一个，重复挂载抛 `DUPLICATE_ID`。
   * - Transform 走场景的 SoA 存储，props 是绑定槽位的视图。
   */
  addComponent<TProps extends object>(
    definition: ComponentDefinition<TProps>,
    overrides?: Partial<TProps>,
  ): ComponentInstance<TProps> {
    this.assertAlive('addComponent');

    if (this.instances.has(definition.type)) {
      throw new EngineError('DUPLICATE_ID', `entity "${this.id}" already has component "${definition.type}"`, {
        details: { entityId: this.id, type: definition.type },
        hint: '一个实体同一类型只能有一个组件；需要多个请用子实体',
      });
    }

    let instance: ComponentInstance<TProps>;
    if (definition.type === TRANSFORM_COMPONENT.type) {
      const store = this.sceneRef.transforms;
      const slot = store.allocate();
      this.transformSlot = slot;
      store.setParent(slot, this.parentEntity?.transformSlot ?? -1);
      const view = store.createPropsView(slot);
      if (overrides) {
        store.applyProps(slot, overrides as Partial<TransformProps>);
      }
      instance = { type: definition.type, props: view as unknown as TProps, enabled: true };
    } else {
      instance = {
        type: definition.type,
        props: { ...definition.defaults, ...(overrides ?? {}) },
        enabled: true,
      };
    }

    this.instances.set(definition.type, instance);
    this.componentList.push(instance);
    this.sceneRef.indexAdd(this, definition.type);

    definition.hooks?.onAttach?.({ scene: this.sceneRef, entity: this }, instance.props);
    return instance;
  }

  getComponent<TProps extends object>(
    definition: ComponentDefinition<TProps>,
  ): ComponentInstance<TProps> | undefined {
    return this.instances.get(definition.type) as ComponentInstance<TProps> | undefined;
  }

  requireComponent<TProps extends object>(
    definition: ComponentDefinition<TProps>,
  ): ComponentInstance<TProps> {
    const instance = this.getComponent(definition);
    if (!instance) {
      throw new EngineError('NOT_FOUND', `entity "${this.id}" has no component "${definition.type}"`, {
        details: { entityId: this.id, type: definition.type },
      });
    }
    return instance;
  }

  hasComponent(definition: AnyComponentDefinition | string): boolean {
    return this.instances.has(typeof definition === 'string' ? definition : definition.type);
  }

  componentTypes(): string[] {
    return [...this.instances.keys()];
  }

  removeComponent(definition: AnyComponentDefinition | string): boolean {
    this.assertAlive('removeComponent');

    const type = typeof definition === 'string' ? definition : definition.type;
    const instance = this.instances.get(type);
    if (!instance) return false;

    this.sceneRef.registry.get(type)?.hooks?.onDetach?.({ scene: this.sceneRef, entity: this }, instance.props);

    this.instances.delete(type);
    const index = this.componentList.indexOf(instance);
    if (index >= 0) this.componentList.splice(index, 1);
    this.sceneRef.indexRemove(this, type);

    if (type === TRANSFORM_COMPONENT.type && this.transformSlot !== null) {
      this.sceneRef.transforms.release(this.transformSlot);
      this.transformSlot = null;
    }

    return true;
  }

  /** 设置父节点。传 null 提升为根节点。禁止自环与成环。 */
  setParent(parent: Entity | null): void {
    this.assertAlive('setParent');

    if (parent === this) {
      throw new EngineError('INVALID_ARGUMENT', `entity "${this.id}" cannot be its own parent`);
    }
    if (parent && parent.scene !== this.sceneRef) {
      throw new EngineError('INVALID_ARGUMENT', 'cannot parent an entity to an entity of another scene');
    }
    for (let cursor = parent; cursor !== null; cursor = cursor.parent) {
      if (cursor === this) {
        throw new EngineError('INVALID_ARGUMENT', `parent assignment would create a cycle at "${this.id}"`);
      }
    }
    if (this.parentEntity === parent) return;

    if (this.parentEntity) {
      const siblings = this.parentEntity.childEntities;
      const index = siblings.indexOf(this);
      if (index >= 0) siblings.splice(index, 1);
    }

    this.parentEntity = parent;
    if (parent) {
      parent.childEntities.push(this);
    }

    if (this.transformSlot !== null) {
      this.sceneRef.transforms.setParent(this.transformSlot, parent?.transformSlot ?? -1);
    }
  }

  /** 销毁实体及其全部子实体，并释放其持有的存储槽位。 */
  destroy(): void {
    if (!this.alive) return;

    for (const child of [...this.childEntities]) {
      child.destroy();
    }

    if (this.parentEntity) {
      const siblings = this.parentEntity.childEntities;
      const index = siblings.indexOf(this);
      if (index >= 0) siblings.splice(index, 1);
      this.parentEntity = null;
    }

    for (const type of [...this.instances.keys()]) {
      this.removeComponent(type);
    }

    this.alive = false;
    this.sceneRef.removeEntityInternal(this);
  }

  private assertAlive(operation: string): void {
    if (!this.alive) {
      throw new EngineError('INVALID_STATE', `cannot call ${operation} on destroyed entity "${this.id}"`, {
        details: { entityId: this.id, operation },
      });
    }
  }
}
