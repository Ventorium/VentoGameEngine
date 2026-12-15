/**
 * Transform：面向对象 API + 数据导向存储（SoA）。
 *
 * 对外是 `props.position.x = 1` 这样的对象 API；对内所有实体的变换数据
 * 连续存放在 TypedArray 中（`docs/architecture/05-entity-component.md` §4），
 * 这样批量碰撞 / 批量寻路可以直接把数组视图交给 WASM，无需遍历对象树。
 *
 * 脏标记：只有被修改的子树才重算世界矩阵，不每帧全量计算。
 */

import { EngineError, MAT2D_LEN, mat2dFromTRS, mat2dMultiply, vec3, type Vec3 } from '@ventogame/core';

import { defineComponent, type ComponentDefinition } from './component';

export interface TransformProps {
  position: Vec3;
  /** 绕 Z 轴旋转（弧度）。 */
  rotation: number;
  scale: Vec3;
}

/** 绑定到存储槽位的向量视图：读写直接落到 SoA 数组。 */
class LiveVec3 implements Vec3 {
  constructor(
    private readonly read: (index: number) => number,
    private readonly write: (index: number, value: number) => void,
  ) {}

  get x(): number {
    return this.read(0);
  }

  set x(value: number) {
    this.write(0, value);
  }

  get y(): number {
    return this.read(1);
  }

  set y(value: number) {
    this.write(1, value);
  }

  get z(): number {
    return this.read(2);
  }

  set z(value: number) {
    this.write(2, value);
  }

  toJSON(): [number, number, number] {
    return [this.x, this.y, this.z];
  }
}

/** 某个槽位的 props 视图。位置 / 缩放 / 旋转的读写都直达存储。 */
export class TransformPropsView implements TransformProps {
  private readonly positionView: Vec3;
  private readonly scaleView: Vec3;

  constructor(
    private readonly store: TransformStore,
    readonly slot: number,
  ) {
    this.positionView = new LiveVec3(
      (i) => store.readPosition(slot, i),
      (i, v) => store.writePosition(slot, i, v),
    );
    this.scaleView = new LiveVec3(
      (i) => store.readScale(slot, i),
      (i, v) => store.writeScale(slot, i, v),
    );
  }

  get position(): Vec3 {
    return this.positionView;
  }

  set position(value: Vec3) {
    this.store.writePosition(this.slot, 0, value.x);
    this.store.writePosition(this.slot, 1, value.y);
    this.store.writePosition(this.slot, 2, value.z);
  }

  get scale(): Vec3 {
    return this.scaleView;
  }

  set scale(value: Vec3) {
    this.store.writeScale(this.slot, 0, value.x);
    this.store.writeScale(this.slot, 1, value.y);
    this.store.writeScale(this.slot, 2, value.z);
  }

  get rotation(): number {
    return this.store.readRotation(this.slot);
  }

  set rotation(value: number) {
    this.store.writeRotation(this.slot, value);
  }
}

const INITIAL_CAPACITY = 16;
const SCRATCH_LOCAL = new Float32Array(MAT2D_LEN);

export class TransformStore {
  private capacity = 0;
  private px: Float32Array = new Float32Array(0);
  private py: Float32Array = new Float32Array(0);
  private pz: Float32Array = new Float32Array(0);
  private rot: Float32Array = new Float32Array(0);
  private sx: Float32Array = new Float32Array(0);
  private sy: Float32Array = new Float32Array(0);
  private sz: Float32Array = new Float32Array(0);
  private parent: Int32Array = new Int32Array(0);
  private alive: Uint8Array = new Uint8Array(0);
  private localDirty: Uint8Array = new Uint8Array(0);
  private worldDirty: Uint8Array = new Uint8Array(0);
  /** 世界矩阵，6 个浮点 / 槽位。 */
  private world: Float32Array = new Float32Array(0);
  private children: (number[] | undefined)[] = [];
  private dirtyRoots: number[] = [];
  private readonly freeSlots: number[] = [];

  get slotCount(): number {
    return this.capacity;
  }

  /** 待重算的脏根数量。 */
  get dirtyCount(): number {
    return this.dirtyRoots.length;
  }

  isAlive(slot: number): boolean {
    return slot >= 0 && slot < this.capacity && this.alive[slot] === 1;
  }

  allocate(): number {
    const reused = this.freeSlots.pop();
    if (reused !== undefined) {
      this.resetSlot(reused);
      return reused;
    }

    const slot = this.capacity;
    this.grow(this.capacity === 0 ? INITIAL_CAPACITY : this.capacity * 2);
    this.resetSlot(slot);
    return slot;
  }

  release(slot: number): void {
    if (!this.isAlive(slot)) return;

    // 子节点提升为根节点，避免悬空父引用
    const children = this.children[slot];
    if (children) {
      for (const child of children) {
        this.parent[child] = -1;
        this.markSubtreeWorldDirty(child);
      }
      this.children[slot] = undefined;
    }

    this.detachFromParent(slot);
    this.alive[slot] = 0;
    this.freeSlots.push(slot);
  }

  getParent(slot: number): number {
    return this.parent[slot]!;
  }

  /** 建立 / 解除父子关系。禁止自环与成环。 */
  setParent(slot: number, parentSlot: number): void {
    if (!this.isAlive(slot)) {
      throw new EngineError('INVALID_ARGUMENT', `transform slot ${slot} is not alive`);
    }
    if (parentSlot === slot) {
      throw new EngineError('INVALID_ARGUMENT', 'an entity cannot be its own parent');
    }
    if (parentSlot >= 0) {
      if (!this.isAlive(parentSlot)) {
        throw new EngineError('INVALID_ARGUMENT', `parent slot ${parentSlot} is not alive`);
      }
      for (let cursor = parentSlot; cursor >= 0; cursor = this.parent[cursor]!) {
        if (cursor === slot) {
          throw new EngineError('INVALID_ARGUMENT', 'parent assignment would create a cycle');
        }
      }
    }

    if (this.parent[slot] === parentSlot) return;

    this.detachFromParent(slot);
    this.parent[slot] = parentSlot;
    if (parentSlot >= 0) {
      const siblings = this.children[parentSlot] ?? [];
      siblings.push(slot);
      this.children[parentSlot] = siblings;
    }
    this.markSubtreeWorldDirty(slot);
  }

  readPosition(slot: number, index: number): number {
    return index === 0 ? this.px[slot]! : index === 1 ? this.py[slot]! : this.pz[slot]!;
  }

  writePosition(slot: number, index: number, value: number): void {
    if (index === 0) this.px[slot] = value;
    else if (index === 1) this.py[slot] = value;
    else this.pz[slot] = value;
    this.markLocalDirty(slot);
  }

  readScale(slot: number, index: number): number {
    return index === 0 ? this.sx[slot]! : index === 1 ? this.sy[slot]! : this.sz[slot]!;
  }

  writeScale(slot: number, index: number, value: number): void {
    if (index === 0) this.sx[slot] = value;
    else if (index === 1) this.sy[slot] = value;
    else this.sz[slot] = value;
    this.markLocalDirty(slot);
  }

  readRotation(slot: number): number {
    return this.rot[slot]!;
  }

  writeRotation(slot: number, value: number): void {
    this.rot[slot] = value;
    this.markLocalDirty(slot);
  }

  /** 创建绑定到槽位的 props 视图。 */
  createPropsView(slot: number): TransformPropsView {
    return new TransformPropsView(this, slot);
  }

  /** 把 props 覆盖值写入槽位。 */
  applyProps(slot: number, props: Partial<TransformProps>): void {
    if (props.position) {
      this.writePosition(slot, 0, props.position.x);
      this.writePosition(slot, 1, props.position.y);
      this.writePosition(slot, 2, props.position.z);
    }
    if (props.scale) {
      this.writeScale(slot, 0, props.scale.x);
      this.writeScale(slot, 1, props.scale.y);
      this.writeScale(slot, 2, props.scale.z);
    }
    if (props.rotation !== undefined) {
      this.writeRotation(slot, props.rotation);
    }
  }

  /**
   * 读取世界矩阵（6 个浮点），按需重算。
   *
   * `out` 长度不足时抛 `INVALID_ARGUMENT`。
   */
  getWorldMatrix(slot: number, out: Float32Array, offset = 0): Float32Array {
    if (out.length - offset < MAT2D_LEN) {
      throw new EngineError('INVALID_ARGUMENT', `out must have at least ${MAT2D_LEN} elements`);
    }
    if (!this.isAlive(slot)) {
      throw new EngineError('INVALID_ARGUMENT', `transform slot ${slot} is not alive`);
    }
    this.resolveWorld(slot);
    const base = slot * MAT2D_LEN;
    for (let i = 0; i < MAT2D_LEN; i += 1) {
      out[offset + i] = this.world[base + i]!;
    }
    return out;
  }

  /** 重算全部脏子树，返回重算的根数量。 */
  updateWorld(): number {
    if (this.dirtyRoots.length === 0) return 0;
    const roots = this.dirtyRoots;
    this.dirtyRoots = [];
    let resolved = 0;
    for (const slot of roots) {
      if (!this.isAlive(slot) || this.localDirty[slot] !== 1) continue;
      this.resolveWorld(slot);
      resolved += 1;
    }
    return resolved;
  }

  clear(): void {
    this.capacity = 0;
    this.px = new Float32Array(0);
    this.py = new Float32Array(0);
    this.pz = new Float32Array(0);
    this.rot = new Float32Array(0);
    this.sx = new Float32Array(0);
    this.sy = new Float32Array(0);
    this.sz = new Float32Array(0);
    this.parent = new Int32Array(0);
    this.alive = new Uint8Array(0);
    this.localDirty = new Uint8Array(0);
    this.worldDirty = new Uint8Array(0);
    this.world = new Float32Array(0);
    this.children = [];
    this.dirtyRoots = [];
    this.freeSlots.length = 0;
  }

  private resetSlot(slot: number): void {
    this.px[slot] = 0;
    this.py[slot] = 0;
    this.pz[slot] = 0;
    this.rot[slot] = 0;
    this.sx[slot] = 1;
    this.sy[slot] = 1;
    this.sz[slot] = 1;
    this.parent[slot] = -1;
    this.alive[slot] = 1;
    this.localDirty[slot] = 1;
    this.children[slot] = undefined;
    this.dirtyRoots.push(slot);
    this.markSubtreeWorldDirty(slot);
  }

  private grow(nextCapacity: number): void {
    const growFloat = (source: Float32Array, size: number): Float32Array => {
      const next = new Float32Array(size);
      next.set(source);
      return next;
    };
    const growInt = (source: Int32Array, size: number, fill: number): Int32Array => {
      const next = new Int32Array(size).fill(fill);
      next.set(source);
      return next;
    };
    const growByte = (source: Uint8Array, size: number): Uint8Array => {
      const next = new Uint8Array(size);
      next.set(source);
      return next;
    };
    this.px = growFloat(this.px, nextCapacity);
    this.py = growFloat(this.py, nextCapacity);
    this.pz = growFloat(this.pz, nextCapacity);
    this.rot = growFloat(this.rot, nextCapacity);
    this.sx = growFloat(this.sx, nextCapacity);
    this.sy = growFloat(this.sy, nextCapacity);
    this.sz = growFloat(this.sz, nextCapacity);
    this.world = growFloat(this.world, nextCapacity * MAT2D_LEN);

    this.parent = growInt(this.parent, nextCapacity, -1);
    this.alive = growByte(this.alive, nextCapacity);
    this.localDirty = growByte(this.localDirty, nextCapacity);
    this.worldDirty = growByte(this.worldDirty, nextCapacity);

    this.children.length = nextCapacity;
    this.capacity = nextCapacity;
  }

  private detachFromParent(slot: number): void {
    const parentSlot = this.parent[slot]!;
    if (parentSlot < 0) return;
    const siblings = this.children[parentSlot];
    if (siblings) {
      const index = siblings.indexOf(slot);
      if (index >= 0) siblings.splice(index, 1);
    }
    this.parent[slot] = -1;
  }

  private markLocalDirty(slot: number): void {
    if (this.localDirty[slot] !== 1) {
      this.localDirty[slot] = 1;
      this.dirtyRoots.push(slot);
    }
    this.markSubtreeWorldDirty(slot);
  }

  /**
   * 标记子树世界矩阵为脏。
   *
   * 不变量：若某槽位 `worldDirty === 1`，其整棵子树都已标记。
   * 因此已标记的槽位可以提前返回（子树必然已标记）。
   */
  private markSubtreeWorldDirty(slot: number): void {
    const stack = [slot];
    while (stack.length > 0) {
      const current = stack.pop()!;
      if (this.worldDirty[current] === 1) continue;
      this.worldDirty[current] = 1;
      const children = this.children[current];
      if (children) {
        for (const child of children) stack.push(child);
      }
    }
  }

  private resolveWorld(slot: number): void {
    if (this.worldDirty[slot] !== 1) return;

    const parentSlot = this.parent[slot]!;
    if (parentSlot >= 0) {
      this.resolveWorld(parentSlot);
    }

    mat2dFromTRS(
      SCRATCH_LOCAL,
      0,
      this.px[slot]!,
      this.py[slot]!,
      this.rot[slot]!,
      this.sx[slot]!,
      this.sy[slot]!,
    );

    const base = slot * MAT2D_LEN;
    if (parentSlot >= 0) {
      mat2dMultiply(this.world, base, this.world, parentSlot * MAT2D_LEN, SCRATCH_LOCAL, 0);
    } else {
      for (let i = 0; i < MAT2D_LEN; i += 1) {
        this.world[base + i] = SCRATCH_LOCAL[i]!;
      }
    }

    this.worldDirty[slot] = 0;
    this.localDirty[slot] = 0;
  }
}

function readVec3(data: unknown, field: string): Vec3 {
  if (!Array.isArray(data) || data.length !== 3 || data.some((v) => typeof v !== 'number')) {
    throw new EngineError('SCHEMA_VIOLATION', `transform.${field} must be [x, y, z] numbers`, {
      details: { field, value: data },
    });
  }
  return vec3(data[0] as number, data[1] as number, data[2] as number);
}

/**
 * Transform 组件定义。
 *
 * 存储由场景的 `TransformStore` 承担，这里的 `defaults` 仅用于 Schema 声明与文档。
 */
export const TRANSFORM_COMPONENT: ComponentDefinition<TransformProps> = defineComponent<TransformProps>({
  type: 'transform',
  schema: {
    type: 'object',
    description: '2D 仿射变换（3D 扩展在 P6 引入）',
    properties: {
      position: { type: 'array', items: { type: 'number' }, description: '[x, y, z]' },
      rotation: { type: 'number', description: '绕 Z 轴旋转（弧度）' },
      scale: { type: 'array', items: { type: 'number' }, description: '[x, y, z]' },
    },
    required: ['position', 'rotation', 'scale'],
    additionalProperties: false,
  },
  defaults: { position: vec3(0, 0, 0), rotation: 0, scale: vec3(1, 1, 1) },
  serialize(props) {
    return {
      position: [props.position.x, props.position.y, props.position.z],
      rotation: props.rotation,
      scale: [props.scale.x, props.scale.y, props.scale.z],
    };
  },
  deserialize(data) {
    if (typeof data !== 'object' || data === null) {
      throw new EngineError('SCHEMA_VIOLATION', 'transform props must be an object', {
        details: { value: data },
      });
    }
    const record = data as Record<string, unknown>;
    const result: Partial<TransformProps> = {};
    if (record['position'] !== undefined) result.position = readVec3(record['position'], 'position');
    if (record['scale'] !== undefined) result.scale = readVec3(record['scale'], 'scale');
    if (record['rotation'] !== undefined) {
      if (typeof record['rotation'] !== 'number') {
        throw new EngineError('SCHEMA_VIOLATION', 'transform.rotation must be a number', {
          details: { value: record['rotation'] },
        });
      }
      result.rotation = record['rotation'];
    }
    return result;
  },
});
