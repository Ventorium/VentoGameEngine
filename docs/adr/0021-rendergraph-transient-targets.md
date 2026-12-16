# ADR-0021 — RenderGraph 与 TransientTargetPool 集成（临时目标声明与帧内生命周期）

> 状态：已生效 ｜ 日期：2026-12-16
> 关联：[ADR-0001](0001-rendertarget-as-core-abstraction.md)、[ADR-0015](0015-rendergraph-serialization-boundary.md)、[ADR-0017](0017-frame-lifecycle-and-target-liveness.md)、[ADR-0018](0018-rendertarget-color-texture-export.md)、[ADR-0019](0019-renderer-l0-draw-contract.md)
> 影响文档：[architecture/01-render-target.md](../architecture/01-render-target.md)、[architecture/07-graphics-abstraction.md](../architecture/07-graphics-abstraction.md)、[roadmap.md](../roadmap.md)

## 背景

`TransientTargetPool` 已独立实现（按规范化描述符跨帧复用、同帧不复用刚释放目标、显式销毁、统计），但 `RenderGraph` 仍需调用方在每次执行前手动 `pool.beginFrame()` / `acquire()` / `release()` / `endFrame()`，并在 Pass 声明里持有具体 `RenderTarget`。临时目标跨帧会被复用或销毁，不能在 `addPass` 时按对象身份静态绑定。

同时，RenderGraph 已有 target / input 依赖排序、重叠检测与归属 / 存活校验（`compile(device)`）。集成必须保留这些语义：同一帧内多条 Pass 引用同一份临时目标描述符时应解析为**同一个** `RenderTarget`，并正确形成“先写后读”的依赖边；执行结束（成功或失败）后临时目标必须归还池并显式释放旧目标，不依赖 GC（AGENTS.md 红线 5）。

## 决策

### 1. 声明类型

在 `api/render-graph.ts` 增加：

```ts
export interface TransientTargetSpec {
  /** 由 TransientTargetPool 在帧内按此描述符 acquire / 复用。 */
  readonly transient: RenderTargetDescriptor;
}

export type RenderTargetRef = RenderTarget | TransientTargetSpec;
export type RenderPassTarget = RenderTargetRef | readonly RenderTargetRef[];
```

- `RenderPass.target` 类型扩展为 `RenderPassTarget`；`RenderPass.inputs` 扩展为 `readonly RenderTargetRef[]`。
- `RenderContext.target` / `RenderContext.inputs` 保持**具体 `RenderTarget`**（临时规格已在执行前解析），Pass 的 `execute` 不需要知道目标是 concrete 还是 transient。
- 识别规则：对象包含 `transient` 对象字段且无 `id` 数字字段视为 `TransientTargetSpec`；其余按 `RenderTarget` 校验。形状校验失败报 `INVALID_ARGUMENT`。

### 2. 身份与复用键

- 临时目标的身份 = 规范化描述符的匹配键（与 `TransientTargetPool` 的 `matchKey` 完全一致：`width/height/colorFormat/depthFormat/sampleCount/mipmaps/filter/wrap`；`label` / `isScreen` 不参与）。该函数由 `api/transient-targets.ts` 导出为 `transientTargetMatchKey(...)`，池与 RenderGraph 共用**唯一实现**，避免两处规则漂移。
- 同一帧内，同一匹配键的多个 `TransientTargetSpec` 引用解析为同一个 `RenderTarget`（RenderGraph 每个唯一键只 `acquire` 一次）；它们构成同一个依赖节点：先写该键的 Pass 是后读该键 Pass 的前驱，同一键的多次写入按声明顺序串行（与 concrete 目标 `id` 相同语义）。
- 重叠检测（`addPass`）：同一 Pass 的 `targets` 与 `inputs` 出现同一身份（concrete id 相同，或 transient 匹配键相同）报 `INVALID_ARGUMENT`；同 Pass 重复 target 同样按身份判断。`isScreen: true` 的描述符在 `addPass` 即报 `INVALID_ARGUMENT`（临时池不接受屏幕目标）。

### 3. 配置与校验时机

- `RenderGraphOptions` 增加 `readonly transientPool?: TransientTargetPool`。
- `TransientTargetPool` 暴露 `readonly device: GraphicsDevice`（构造时注入），用于绑定校验。
- 使用 `TransientTargetSpec` 但未配置 `transientPool` → `addPass` 阶段报 `INVALID_ARGUMENT`（hint 指明在 RenderGraphOptions 传入池）。
- `addPass` 仍拒绝 target/input 重叠、重复 target、非法形状等结构错误；`compile(device)` 仍保持纯计划语义（不 acquire、不改池统计、不产生事件、不改设备状态）：
  - 对 concrete target / input 校验归属与存活（`NOT_FOUND`，沿用现有实现）；
  - 对 transient spec 只校验形状与池存在，不在 compile 阶段 acquire；
  - 若配置了 `transientPool` 但其 `device !== device`（execute / compile 传入的设备与池绑定的设备不同），`compile(device)` 报 `INVALID_ARGUMENT`（details 含两边 backend，hint 指示使用同一设备创建池并执行图），且不开启帧 / 不改池状态。
- disabled Pass 与未选中的 fallback 不参与 concrete 归属校验，也不 acquire 其 transient spec。

### 4. execute 生命周期

`RenderGraph.execute(device)` 的执行顺序：

1. `compile(device)`（纯计划；若含 transient，校验池绑定设备）。
2. 无启用 Pass 时直接返回（不开启池帧、不开启设备帧）。
3. 上报降级事件（保持现有去重与总线规则）。
4. 若选中 Pass 含 transient spec：`pool.beginFrame()`；按选中 Pass 执行顺序、先 target 后 inputs 的稳定顺序，对每个唯一键 `pool.acquire(desc)`，建立键→`RenderTarget` 映射；每个键只 acquire 一次。
5. 将选中 Pass 解析为具体目标（`target`/`inputs` 中 spec 替换为映射到的 `RenderTarget`），随后 `device.beginFrame()` 并按拓扑顺序逐 Pass 执行（与现有失败路径一致：Pass 失败时结束 Pass、`abortFrame` 丢弃半帧、继续抛出原始错误）。
6. 成功路径 `submit(encoder)` → `present()`；失败路径（帧开始后）`abortFrame`。
7. **无论成功或失败**，在设备帧结束后：对每个本帧 acquire 的目标调用一次 `pool.release(target)`，然后 `pool.endFrame()`。若 Pass 执行已抛错，release / endFrame 的二次错误不得覆盖原始错误（与 ADR-0017 / ADR-0020 的错误优先级一致）；若帧阶段无原始错误而池收尾失败，则抛出池错误（此时设备帧已结束或已 abort）。
8. 若 `pool.beginFrame()` / `acquire()` 在 `device.beginFrame()` 之前失败（例如池已 dispose 或设备创建目标失败）：按已 acquire 的目标逆序 release（若池帧已开）、`endFrame()`（若池帧已开），不开启设备帧，抛原始错误。

- 临时目标只在**本次 `execute()` 调用内**有效：返回后目标已归还池，下一帧可能被复用或销毁。Pass 不得把 `RenderTarget` / `colorTexture` 句柄缓存到帧外长期使用。
- 同一帧内 `acquire` 失败后的 release 必须保证不重复 release；池的现有 `beginFrame/acquire/release/endFrame` 状态规则不变（仍可独立使用）。

## 理由

- 用“描述符 → 身份键”把临时目标纳入现有依赖图与拓扑排序，不改变 RenderGraph 的静态 Pass 契约与降级逻辑。
- 在 `execute` 才 acquire 并集中释放，避免调用方遗漏 release 导致池内目标泄漏或 `endFrame` 报 inUse。
- `compile` 保持纯计划可检查，不把资源分配塞进计划阶段；池与设备的绑定错误提前在 `compile` 以 `INVALID_ARGUMENT` 暴露。
- 同一匹配键共享一个目标，保证写后读在同一帧看到同一块物理目标，且避免重复分配。

## 后果

### 正面

- `RenderGraph` 可以在 Pass 声明中直接使用临时 RenderTarget，无需每帧手工 acquire/release。
- 临时目标生命周期与帧生命周期绑定，执行异常路径同样归还并清理旧目标。
- 池与图共享唯一匹配键函数，desc 匹配规则只有一份。

### 负面 / 代价

- `RenderPass` 与 `RenderGraphPlan` 中的 `target` / `inputs` 类型变为联合类型，调用方读取时需要类型守卫。
- `compile(device)` 对 transient spec 不做归属 / 存活校验（因为尚未 acquire）；真正的归属由池创建目标与设备帧校验保证。
- 多目标（MRT）规格中混用 concrete / transient 时，数组解析与重叠检测开销增加（每帧一次，可忽略；性能声明需实测）。
- 临时目标跨帧引用失效是调用方约束，误用会在下一帧 `NOT_FOUND` 或读到被复用目标；文档与 Pass 约定必须写明。

### 约束

- 禁止在 RenderGraph 中按后端名分支；池与设备校验一律通过 `GraphicsDevice` 接口。
- 禁止使用 GC / FinalizationRegistry 代替 release / endFrame。
- 禁止在 `compile` 阶段 acquire 或修改池统计。
- 禁止为 transient spec 绕过 target/input 重叠检测或依赖拓扑排序。

## 实现状态

- 2026-12-16：契约定稿并随 P1 集成切片落地（`api/transient-targets.ts` 导出共享匹配键与 `device` 字段；`api/render-graph.ts` 支持 `TransientTargetSpec`、池配置、compile 校验与 execute 生命周期；Null 后端测试覆盖 acquire/release/复用/异常路径/禁用与 fallback 跳过）。
