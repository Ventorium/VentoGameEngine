# ADR-0017 — 帧生命周期契约：beginFrame / submit / present / abortFrame 与 RenderTarget 存活查询

> 状态：已生效 ｜ 日期：2026-12-15
> 影响文档：[architecture/07-graphics-abstraction.md](../architecture/07-graphics-abstraction.md)、[architecture/01-render-target.md](../architecture/01-render-target.md)、[docs/roadmap.md](../roadmap.md)

## 背景

Renderer API 目前只有 `beginFrame` / `submit` / `present` 三个方法名，语义没有定义：

- 提交后的帧是否必须 present？未 present 的帧能否被下一帧覆盖？
- Pass 抛错时，RenderGraph 当前通过 `submit` 关闭帧，等于提交了半帧；
- WebGL2 是立即执行，无法真正回滚；WebGPU 是延迟提交。两者都需要一套明确、可实现的契约。

同时，`TransientTargetPool` 通过鸭子类型读取 `renderTarget.destroyed` 或 `estimatedBytes === 0` 判断目标存活，但 `RenderTarget` 接口没有承诺这两个字段。

## 决策

### 1. 单帧状态机

- `beginFrame()`：只有在**没有打开帧、且没有已提交未 present 的帧**时允许；否则 `INVALID_STATE`。
- `submit(encoder)`：`encoder` 必须是当前打开帧、且没有打开的 Pass；提交后该帧成为“待 present 帧”。
- `present()`：只对已提交未 present 的帧有效；present 后清空待 present 状态；无提交帧或重复 present 抛 `INVALID_STATE`。
- **新增 `abortFrame(encoder)`**：`encoder` 必须是当前打开帧、且没有打开的 Pass；丢弃未提交帧（不 submit、不 present、不计入 `framesSubmitted`）；之后可开始新帧。

标准循环：`beginFrame → submit → present → beginFrame`；失败路径：`beginFrame → abortFrame → beginFrame`。

**present 失败语义**：present 失败（后端错误）不改变“待 present”状态，调用方可以重试；`abortFrame` 不接受已提交帧。若 present 持续失败，按设备丢失处理（需要重建 GraphicsDevice），不得假设引擎会自动恢复。

### 2. 失败帧的处理

RenderGraph 在 Pass / `beginPass` 抛错时，在 finally 结束当前 Pass 后调用 `device.abortFrame(encoder)`，**不再 submit 半帧**，然后继续抛出原错误。

`abortFrame` 是 **best-effort** 语义：

- WebGL2 的命令已经立即执行，无法回滚已写入的像素；下一个帧需要自己 clear；
- WebGPU 可以不提交 command buffer；
- 业务/渲染器不得假设 abort 会“撤销已经产生的副作用”。

### 3. RenderTarget 存活查询

- `RenderTarget` 接口增加 `readonly destroyed: boolean`；
- `destroy()` 幂等；销毁后 `destroyed === true`、`estimatedBytes === 0`、`resize()` 抛 `INVALID_STATE`；
- `TransientTargetPool` 改为直接读 `target.destroyed`，不再用 `estimatedBytes` 鸭子类型猜测。

### 4. 观测

Null 后端统计增加 `framesAborted`，供验收确认失败帧没有被误计为已提交。

## 理由

- 让 Null、WebGL2、WebGPU 共享同一个可验证的帧生命周期，而不是把 Null 的宽松行为固化成“事实”；
- 失败帧不 submit，避免半帧进入呈现路径；
- 明确 abortFrame 的 best-effort 边界，避免把它当作事务回滚。

## 后果

### 正面

- 帧生命周期确定、可测试；RenderGraph 异常路径语义清晰。
- WebGL2/WebGPU 后端知道需要实现什么；Null 与真实后端可以对同一状态机做一致验证。
- 资源存活查询成为显式接口契约。

### 负面 / 代价

- `GraphicsDevice` 与 `FrameEncoder` 的跨后端实现需要维护帧状态；WebGL2 的 abort 不能撤销像素；
- 每帧必须 present 后才能 beginFrame，不支持一次 present 之间交错多帧提交（当前引擎不需要）。

### 约束

- 禁止把 `abortFrame` 当作回滚保证；禁止在失败帧上提交半帧；
- `RenderTarget.destroyed` 必须有真实实现，不能靠估算值推断；
- 帧状态机在 Null 与后续 WebGL2/WebGPU 后端必须一致，差异只能由已声明的 best-effort 语义解释。

## 实现状态

- 2026-12-15：`GraphicsDevice.abortFrame`、Null 帧状态机、`framesAborted`、RenderGraph 异常路径改走 abort、`RenderTarget.destroyed` 接口、`TransientTargetPool` 改用该字段均已落地并有测试。
