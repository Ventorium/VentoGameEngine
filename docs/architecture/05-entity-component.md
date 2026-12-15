# 05 — Scene / Entity / Component 模型

> 状态：已生效 ｜ 更新日期：2026-12-14

## 1. 定位

采用 **Scene Graph + Entity Component**。第一阶段**不引入完整 ECS**，但组件数据存储必须对批量处理友好（见 §4）。

理由：回合制 RPG + 2D 渲染的场景，层级关系（父子变换、UI 树）比纯 ECS 的数据导向更常用；但碰撞、寻路、粒子等热点需要批量访问能力。

## 2. 基础 API

```ts
const player = scene.createEntity('player');
player.addComponent(Transform);
player.addComponent(SpriteRenderer);
player.addComponent(Animator);
player.addComponent(Collider);
```

### 2.1 基础组件

`Transform` / `SpriteRenderer` / `MeshRenderer` / `Animator` / `Collider` / `Camera` / `Light` / `AudioSource` / `ParticleEmitter` / `Script`

### 2.2 硬性要求

| 要求 | 说明 |
|---|---|
| 稳定 ID | Entity ID 在场景内唯一且稳定，跨保存/加载保持一致。AI 依赖 ID 定位对象 |
| 组件有 Schema | 每个组件声明 JSON Schema（[ADR-0005](../adr/0005-json-schema-single-source.md)） |
| 可序列化 | 组件状态可完整序列化为 JSON |
| 动态增删 | 运行时可添加/移除组件 |
| 运行时查询 | 支持按组件类型查询实体 |
| 脏标记 | 组件变更标记脏，避免每帧全量更新 |
| 生命周期 | `onAttach` / `onEnable` / `onUpdate` / `onDisable` / `onDetach` |

## 3. Scene Graph

```text
Scene
├── Entity (root)
│   ├── Transform（local / world）
│   └── children[]
│        └── Entity
│             ├── Transform
│             └── SpriteRenderer
```

- 父子变换级联：world = parent.world × local。
- Transform 变更标记脏，子节点按需重算（不每帧全量计算世界矩阵）。
- 层级同时用于渲染排序分组与 Scope 释放。

## 4. 存储模型：面向对象 API + 数据导向存储

这是对原始方案的一处补强。

**问题**：如果组件数据散落在 JS 对象里，WASM 批量处理（批量碰撞、批量寻路）需要先把数据从对象树里"抽"出来，序列化开销会吃掉 WASM 的收益。

**方案**：

```text
对外：面向对象 API（Entity.getComponent / addComponent）
对内：组件数据按类型存储在连续 TypedArray 中（SoA）
```

```ts
// 概念示意
class TransformStore {
  // 每个字段一个连续数组
  positionX: Float32Array;
  positionY: Float32Array;
  positionZ: Float32Array;
  rotation: Float32Array;
  scaleX: Float32Array;
  ...
  add(): number;         // 返回 slot index
  remove(slot: number): void;
}
```

- 组件通过 `slot index` 关联到 Entity。
- WASM 需要批量数据时，直接把对应的 TypedArray 视图交给线性内存（拷贝或共享），无需遍历对象。
- 脏标记按 slot 维护（bitmask 或脏列表）。

**约束**：

- 第一阶段只需对**热点组件**（Transform / Collider / 粒子）采用 SoA 存储，其余组件可用普通对象。
- 不为了 SoA 而牺牲 Schema 与可序列化性 —— 序列化仍按 Schema 输出 JSON。

## 5. 组件生命周期与调度

| 组件类型 | 更新方式 |
|---|---|
| Transform | 脏标记触发（父节点变化级联） |
| SpriteRenderer | 渲染阶段批量提交 |
| Animator | 按需更新（动画播放中才更新） |
| Collider | 脏标记 + 批量检测（固定步进） |
| Script | 固定步进 / 可变步进（由脚本声明） |
| Camera | 跟随目标时更新 |
| ParticleEmitter | 粒子数超阈值时可切 WASM |

Scheduler 负责按类型分派，避免所有组件每帧 60 次全量执行（见 [00 §6](00-overview.md)）。

## 6. 序列化与 Schema

```json
{
  "id": "player",
  "name": "玩家",
  "components": {
    "transform": { "position": [100, 200, 0] },
    "sprite": { "asset": "characters/player" }
  }
}
```

- 组件键名即组件类型标识，与 `component.get_schema` 对应。
- 序列化输出必须通过 Schema 校验。
- 未知组件类型在 Validator 阶段报错（不是运行时忽略）。

## 7. 与 Agent API 的关系

- `entity.create` / `component.add` 等 MCP 工具**不直接操作存储**，而是调用 Project API 修改场景描述，再由运行时加载（见 [06](06-agent-api.md)）。
- 运行时查询（`game.inspect_entity`）读取的是运行态存储，不回写描述。

## 8. 禁止事项

- 禁止 Entity ID 不稳定或可复用（会导致 AI 与存档引用错乱）。
- 禁止组件没有 Schema。
- 禁止每帧全量遍历所有组件。
- 禁止在 Runtime Core 中引入 RPG 业务组件。
