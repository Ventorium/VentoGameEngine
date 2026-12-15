import { describe, expect, test } from 'bun:test';

import { MAT2D_LEN, mat2dTransformPoint } from '../packages/core/src/index';
import {
  ComponentRegistry,
  defineComponent,
  deserializeScene,
  Entity,
  Scene,
  TRANSFORM_COMPONENT,
  type ComponentHookContext,
  type SceneData,
} from '../packages/scene/src/index';

interface HealthProps {
  hp: number;
  maxHp: number;
}

const Health = defineComponent<HealthProps>({
  type: 'health',
  schema: {
    type: 'object',
    properties: {
      hp: { type: 'number', minimum: 0 },
      maxHp: { type: 'number', minimum: 1 },
    },
    required: ['hp', 'maxHp'],
    additionalProperties: false,
  },
  defaults: { hp: 10, maxHp: 10 },
});

interface CounterProps {
  value: number;
}

function createRegistry(): ComponentRegistry {
  const registry = new ComponentRegistry();
  registry.register(TRANSFORM_COMPONENT);
  registry.register(Health);
  return registry;
}

function createScene(): Scene {
  return new Scene({ id: 'village', name: '江南小镇', registry: createRegistry() });
}

describe('ComponentRegistry', () => {
  test('重复注册抛 DUPLICATE_ID，未知类型抛 UNKNOWN_COMPONENT', () => {
    const registry = createRegistry();
    expect(() => registry.register(Health)).toThrow(/already registered/);
    expect(() => registry.require('nope')).toThrow(/unknown component type/);
    expect(registry.has('health')).toBe(true);
    expect(registry.list().map((d) => d.type)).toEqual(['transform', 'health']);
  });
});

describe('Scene / Entity', () => {
  test('Entity ID 唯一且稳定', () => {
    const scene = createScene();
    const player = scene.createEntity('player', '玩家');

    expect(player.id).toBe('player');
    expect(player.name).toBe('玩家');
    expect(scene.getEntity('player')).toBe(player);
    expect(() => scene.createEntity('player')).toThrow(/already exists/);
    expect(() => scene.createEntity('')).toThrow(/must not be empty/);
  });

  test('组件可动态增删，同类型只能有一个', () => {
    const scene = createScene();
    const player = scene.createEntity('player');

    const health = player.addComponent(Health, { hp: 5 });
    expect(health.props).toEqual({ hp: 5, maxHp: 10 });
    expect(player.hasComponent(Health)).toBe(true);
    expect(player.getComponent(Health)?.props.hp).toBe(5);

    expect(() => player.addComponent(Health)).toThrow(/already has component/);

    expect(player.removeComponent(Health)).toBe(true);
    expect(player.removeComponent(Health)).toBe(false);
    expect(player.hasComponent(Health)).toBe(false);
    expect(player.componentTypes()).toEqual([]);
  });

  test('查询返回同时拥有全部组件的实体，按创建顺序', () => {
    const scene = createScene();
    const a = scene.createEntity('a');
    const b = scene.createEntity('b');
    const c = scene.createEntity('c');

    a.addComponent(Health);
    b.addComponent(TRANSFORM_COMPONENT);
    b.addComponent(Health);
    c.addComponent(TRANSFORM_COMPONENT);

    expect(scene.query(Health).map((e) => e.id)).toEqual(['a', 'b']);
    expect(scene.query(Health, TRANSFORM_COMPONENT).map((e) => e.id)).toEqual(['b']);
    expect(scene.query('transform').map((e) => e.id)).toEqual(['b', 'c']);
    expect(scene.query().map((e) => e.id)).toEqual(['a', 'b', 'c']);
    expect(scene.query('missing')).toEqual([]);
  });

  test('销毁实体同时销毁子实体并从索引移除', () => {
    const scene = createScene();
    const root = scene.createEntity('root');
    const child = scene.createEntity('child');
    root.addComponent(TRANSFORM_COMPONENT);
    child.addComponent(TRANSFORM_COMPONENT);
    child.setParent(root);

    expect(scene.destroyEntity('root')).toBe(true);

    expect(child.isAlive).toBe(false);
    expect(scene.entityCount).toBe(0);
    expect(scene.query(TRANSFORM_COMPONENT)).toEqual([]);
    expect(scene.transforms.isAlive(0)).toBe(false);
    expect(() => child.addComponent(Health)).toThrow(/destroyed entity/);
  });

  test('父子关系禁止自环与成环', () => {
    const scene = createScene();
    const a = scene.createEntity('a');
    const b = scene.createEntity('b');
    const c = scene.createEntity('c');

    expect(() => a.setParent(a)).toThrow(/own parent/);

    b.setParent(a);
    c.setParent(b);
    expect(() => a.setParent(c)).toThrow(/cycle/);

    expect(a.children.map((e) => e.id)).toEqual(['b']);
    expect(c.parent?.id).toBe('b');
  });
});

describe('Transform（SoA + 脏标记）', () => {
  test('世界矩阵 = 父 × 局部', () => {
    const scene = createScene();
    const parent = scene.createEntity('parent');
    const child = scene.createEntity('child');

    parent.addComponent(TRANSFORM_COMPONENT, { position: { x: 100, y: 0, z: 0 }, rotation: Math.PI / 2 });
    child.addComponent(TRANSFORM_COMPONENT, { position: { x: 10, y: 0, z: 0 } });
    child.setParent(parent);

    const world = scene.transforms.getWorldMatrix(child.transformSlot ?? 0, new Float32Array(MAT2D_LEN));
    const point = { x: 0, y: 0 };
    mat2dTransformPoint(world, 0, 0, 0, point);

    expect(point.x).toBeCloseTo(100, 4);
    expect(point.y).toBeCloseTo(10, 4);
  });

  test('props 是槽位视图：写入直达存储并标记脏', () => {
    const scene = createScene();
    const entity = scene.createEntity('e');
    entity.addComponent(TRANSFORM_COMPONENT);

    const transform = entity.transform!;
    expect(scene.transforms.dirtyCount).toBe(1);

    scene.transforms.updateWorld();
    expect(scene.transforms.dirtyCount).toBe(0);

    transform.position.x = 42;
    expect(scene.transforms.dirtyCount).toBe(1);
    expect(scene.transforms.readPosition(entity.transformSlot ?? 0, 0)).toBe(42);

    transform.position = { x: 1, y: 2, z: 3 };
    expect(transform.position.y).toBe(2);
  });

  test('父节点变化会级联标记子树', () => {
    const scene = createScene();
    const parent = scene.createEntity('parent');
    const child = scene.createEntity('child');
    parent.addComponent(TRANSFORM_COMPONENT);
    child.addComponent(TRANSFORM_COMPONENT);
    child.setParent(parent);

    scene.transforms.updateWorld();

    const world = new Float32Array(MAT2D_LEN);
    scene.transforms.getWorldMatrix(child.transformSlot ?? 0, world);
    expect(world[4]).toBe(0);

    parent.transform!.position.x = 50;
    scene.transforms.getWorldMatrix(child.transformSlot ?? 0, world);
    expect(world[4]).toBe(50);
  });

  test('解除父节点后世界矩阵回到局部值', () => {
    const scene = createScene();
    const parent = scene.createEntity('parent');
    const child = scene.createEntity('child');
    parent.addComponent(TRANSFORM_COMPONENT, { position: { x: 100, y: 0, z: 0 } });
    child.addComponent(TRANSFORM_COMPONENT, { position: { x: 10, y: 0, z: 0 } });
    child.setParent(parent);

    const world = new Float32Array(MAT2D_LEN);
    scene.transforms.getWorldMatrix(child.transformSlot ?? 0, world);
    expect(world[4]).toBe(110);

    child.setParent(null);
    scene.transforms.getWorldMatrix(child.transformSlot ?? 0, world);
    expect(world[4]).toBe(10);
  });
});

describe('组件生命周期', () => {
  test('onAttach / onUpdate / onDetach 按预期触发', () => {
    const calls: string[] = [];
    const Counter = defineComponent<CounterProps>({
      type: 'counter',
      schema: { type: 'object', properties: { value: { type: 'number' } }, required: ['value'] },
      defaults: { value: 0 },
      hooks: {
        onAttach(_ctx: ComponentHookContext, props: CounterProps) {
          calls.push(`attach:${props.value}`);
        },
        onUpdate(_ctx: ComponentHookContext, props: CounterProps, dtMs: number) {
          props.value += dtMs;
          calls.push('update');
        },
        onDetach() {
          calls.push('detach');
        },
      },
    });

    const registry = createRegistry();
    registry.register(Counter);
    const scene = new Scene({ id: 's', registry });

    const entity: Entity = scene.createEntity('e');
    entity.addComponent(Counter, { value: 1 });
    scene.update(16);
    scene.update(16);

    const instance = entity.getComponent(Counter)!;
    expect(instance.props.value).toBe(33);

    instance.enabled = false;
    scene.update(16);
    expect(instance.props.value).toBe(33);

    entity.removeComponent(Counter);
    expect(calls).toEqual(['attach:1', 'update', 'update', 'detach']);
  });
});

describe('序列化', () => {
  function buildScene(): Scene {
    const scene = createScene();
    const player = scene.createEntity('player', '玩家');
    player.addComponent(TRANSFORM_COMPONENT, {
      position: { x: 100, y: 200, z: 0 },
      scale: { x: 2, y: 2, z: 1 },
    });
    player.addComponent(Health, { hp: 8 });

    const sword = scene.createEntity('sword', '剑');
    sword.addComponent(TRANSFORM_COMPONENT, { position: { x: 5, y: 0, z: 0 } });
    sword.setParent(player);

    return scene;
  }

  test('serialize 输出稳定结构，键名即组件类型', () => {
    const data = buildScene().serialize();

    expect(data.version).toBe(1);
    expect(data.id).toBe('village');
    expect(data.entities.map((e) => e.id)).toEqual(['player', 'sword']);

    const player = data.entities[0]!;
    expect(player.parent).toBeUndefined();
    expect(player.components['transform']).toEqual({
      position: [100, 200, 0],
      rotation: 0,
      scale: [2, 2, 1],
    });
    expect(player.components['health']).toEqual({ hp: 8, maxHp: 10 });

    expect(data.entities[1]!.parent).toBe('player');
  });

  test('序列化 → 反序列化 → 再序列化 结果一致（往返稳定）', () => {
    const original = buildScene().serialize();
    const json = JSON.stringify(original);

    const restored = deserializeScene(JSON.parse(json) as SceneData, createRegistry());
    expect(restored.serialize()).toEqual(original);

    const sword = restored.requireEntity('sword');
    expect(sword.parent?.id).toBe('player');
    expect(sword.transform!.position.x).toBe(5);
  });

  test('未知组件类型抛 UNKNOWN_COMPONENT（不是运行时忽略）', () => {
    const data: SceneData = {
      version: 1,
      id: 's',
      entities: [{ id: 'e', components: { mystery: {} } }],
    };
    expect(() => deserializeScene(data, createRegistry())).toThrow(/unknown component type/);
  });

  test('父实体缺失抛 NOT_FOUND，版本不符抛 SCHEMA_VIOLATION', () => {
    const orphan: SceneData = {
      version: 1,
      id: 's',
      entities: [{ id: 'e', parent: 'ghost', components: {} }],
    };
    expect(() => deserializeScene(orphan, createRegistry())).toThrow(/parent entity not found/);

    const wrongVersion = { version: 2, id: 's', entities: [] } as unknown as SceneData;
    expect(() => deserializeScene(wrongVersion, createRegistry())).toThrow(/unsupported scene data version/);
  });

  test('transform 数据非法抛 SCHEMA_VIOLATION', () => {
    const bad: SceneData = {
      version: 1,
      id: 's',
      entities: [{ id: 'e', components: { transform: { position: [1, 2] } } }],
    };
    expect(() => deserializeScene(bad, createRegistry())).toThrow(/must be \[x, y, z\]/);
  });
});
