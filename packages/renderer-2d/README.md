# @ventogame/renderer-2d

VentoGame 的 2D 渲染基础包：正交相机 `OrthographicCamera2D`、精灵批处理 `SpriteBatch` 与
确定性帧动画状态机 `SpriteAnimation`。**纯 TypeScript、后端无关、确定性**，只依赖统一
`GraphicsDevice` / `RenderPass` API，不按后端名分支、不手写 shader。

## 依赖方向与边界

```text
@ventogame/core（EngineError）─┐
@ventogame/graphics（GraphicsDevice / PassEncoder / 句柄类型）─┼─→ @ventogame/renderer-2d
```

- 只依赖 `@ventogame/core` 与 `@ventogame/graphics`；不依赖平台适配器、渠道、RPG / 业务层、
  DOM / Node API、第三方库。
- 不直接引用 WebGL2 / WebGPU / Null 后端类型，不按后端名分支；不手写 GLSL / WGSL，
  shader 由调用方注入（GLSL ES 3.00 为构建期 naga 生成物，WGSL 为唯一事实来源）。
- 无 wall clock / 随机数 / 定时器 / `Date` / `performance`；动画完全由调用方传入 `deltaMs` 手动推进。
- GPU 资源由 `SpriteBatch` 显式拥有并通过 `dispose()` 幂等释放，不依赖 GC；不销毁调用方纹理。

## 目录结构

```text
packages/renderer-2d/
  package.json
  tsconfig.json
  README.md
  src/
    index.ts            入口 barrel
    camera.ts           OrthographicCamera2D
    sprite-batch.ts     SpriteBatch / Sprite / SpriteUvRect / 顶点计算
    sprite-animation.ts SpriteAnimation（帧动画状态机）、clip 校验与规范化
    validation.ts       有限数 / 正数 / 对象校验辅助
```

## SpriteAnimation（2D 帧动画状态机）

纯 TS 确定性帧动画，不依赖图集 / 纹理 / GPU 设备；调用方在 clip 中提供每帧的
`uvRect`（引擎 UV 空间，v 向上），动画状态机只维护当前帧与时间，输出 `uvRect` 与事件。

### 数据模型

- `SpriteAnimationFrame`：`{ uvRect: SpriteUvRect, durationMs: number, event?: string }`
  - `uvRect` 必须满足 `0 <= u0 < u1 <= 1`、`0 <= v0 < v1 <= 1`（图集区域在 `[0,1]` 内）；
  - `durationMs` 必须是有限正数（> 0）；
  - `event` 可选，非空字符串。
- `SpriteAnimationClip`：`{ name, frames, loop?, playbackRate?, loopStartIndex? }`
  - `name` 非空且在动画集合内唯一；`frames` 非空；
  - `loop` 缺省 `true`；`playbackRate` 缺省 `1`（有限正数）；
  - `loopStartIndex` 缺省 `0`，必须是 `[0, frames.length - 1]` 内的安全整数；循环回绕时进入该帧，
    索引小于它的帧只在首次播放时作为前导帧播放一次（`loop: false` 时校验范围但不使用）。
- `SpriteAnimationSet`：`{ clips: SpriteAnimationClip[] }`（非空、名称唯一）。
- `validateAnimationClip` / `createSpriteAnimationClip` / `validateAnimationSet` /
  `createSpriteAnimationSet`：完整校验并返回规范化后的不可变副本（填充缺省值、不修改输入、
  拒绝未知字段）；非法规格抛 `EngineError('INVALID_ARGUMENT')`，带 `details.path` 与 `hint`。
  普通 JSON 定义可直接传入（可序列化）。

### 状态与初始化

- `new SpriteAnimation(clips, options?)`（别名 `SpriteAnimator` / 工厂 `createSpriteAnimator`）：
  - `clips` 可为 clip 数组或 `{ clips }` 集合；`options.initialClip` 缺省为第一个 clip，
    未知名称抛 `EngineError('NOT_FOUND')`（`details.clipName` / `availableClips`）；
  - `options.autoplay` 缺省 `true`；`false` 时停在首帧（`playing: false, paused: true`），
    等待 `play()` / `resume()`。
- 状态：`currentClip`、`frameIndex`、`frame` / `currentFrame`、`uvRect` / `getSpriteUvRect()`、
  `elapsedMs`、`playing`、`paused`、`finished`、`completedLoops`（别名 `loopCount`）、
  `speed`（别名 `playbackRate`）、`clips`。
- 有效速率 = `speed × clip.playbackRate`；`update(deltaMs)` 推进的动画时间为
  `deltaMs × 有效速率`（与 `durationMs` 同量纲）。`elapsedMs` 是当前帧已累计的动画时间
  （已乘有效速率），正常播放时 `0 <= elapsedMs < frame.durationMs`；非循环完成后停在最后一帧且
  `elapsedMs === 最后一帧.durationMs`。
- 无内部时钟 / 定时器：`update(deltaMs)` 是唯一推进入口；`deltaMs` 必须为有限非负数，
  非法值抛 `EngineError('INVALID_ARGUMENT')` 且不修改状态；`deltaMs === 0` 为 no-op。

### 播放语义与事件规则

- `play(clipName, { restart?, speed? })`：
  - 未知 clip 抛 `EngineError('NOT_FOUND')`，不修改状态；
  - 切换 clip：从目标 clip 第 0 帧开始播放并重置进度 / 循环计数 / 完成标记；
  - 同一 clip：`restart` 缺省 `true`（回到第 0 帧重播）；`restart: false` 保留当前帧 / 进度，
    未完成时进入播放状态（可从暂停 / 停止恢复），已完成时保持 `finished`；
  - 可选 `speed` 在全部校验通过后持久应用（等同 `setSpeed`）。
- `pause()` 冻结当前帧与 `elapsedMs`，暂停期间 `update()` 不推进、不触发事件、返回
  `changedFrame: false`；`resume()` 从原位置继续；`stop()` 回到当前 clip 第 0 帧、
  清空进度 / 循环计数 / 完成标记并停止；`setSpeed(rate)` 仅接受有限正数（暂停用 `pause()`）。
- 精确边界：一次 `update` 恰好到达帧末尾（`elapsedMs + 推进量 === durationMs`）时进入下一帧，
  循环 clip 回绕到 `loopStartIndex`，新帧 `elapsedMs = 0`。
- 非循环 clip 完成后 `playing = false`、`finished = true`，后续 `update()` 不再推进 / 不触发事件 /
  `uvRect` 停在最后一帧，直到 `play()` / `stop()` 重置。
- **事件**：`update()` 返回 `{ changedFrame, frameIndex, currentClip, finished, events }`。
  事件只在 `update()` 推进**进入**带 `event` 的帧时触发一次（含循环回绕；循环每轮重复进入每轮都会触发）。
  初始进入（构造 / `play()` / `stop()` 重置到第 0 帧）**不触发**事件。单次大 `deltaMs`
  跨多帧 / 多轮时按时间顺序收集全部事件，循环使用周期数学批量推进（无事件时 O(1) 跨任意轮数）；
  若单次 `update()` 需触发的事件数超过 `MAX_SPRITE_ANIMATION_EVENTS_PER_UPDATE`（65536），
  抛 `EngineError('INVALID_ARGUMENT')` 且状态完全不变。
- `toSprite(baseSprite)`：返回替换为当前 `uvRect` 的新 `Sprite`（浅拷贝，不修改输入，uvRect 为副本），
  复用 `SpriteBatch` 的 Sprite 校验规则。常见用法：
  `batch.add(animator.toSprite({ texture, x, y, width, height }))`。

### 证据等级

- 模块逻辑为纯 TypeScript 内存状态机，**无 GPU / 宿主设备参与**；`tests/renderer-2d-sprite-animation.test.ts`
  以确定性单元测试（等级 1）覆盖校验矩阵、循环 / 非循环边界、大 delta 事件顺序、暂停 / 恢复 / 停止 /
  播放 / 速度、`toSprite` 与静态边界；另以 `NullGraphicsDevice` + 真实 `SpriteBatch` 验证提交与资源释放
  （等级 1，Headless，非真实驱动 / 真机）。
- 尚未在真实 WebGL2 / WebGPU 设备、微信小游戏或手机真机上进行动画 Demo 验收（等级 2+ 待后续）。

### 限制（当前不做）

- 不做混合 / 交叉淡入（cross-fade）、状态机过渡混合；
- 不做骨骼动画、蒙皮、网格变形；
- 不做反向播放（负播放速率被拒绝）、ping-pong 循环；
- 不做根运动（root motion）/ 位移曲线，位移由业务层根据事件或状态另行驱动；
- 不做动画图 / 状态机转移表 / UI 状态机；clip 切换由调用方显式 `play()`；
- 事件仅为字符串（无事件参数、无回调）；伤害 / 碰撞 / 脚步音效等业务逻辑由调用方处理；
- 不依赖图集 / 纹理资源系统，`uvRect` 由调用方提供；不提供资源加载与释放；
- 不提供序列化运行时状态（`toJSON`）/ `clone()`；clip 定义本身是可序列化普通 JSON。

## 其他模块

- `OrthographicCamera2D`：正交相机（位置 / 缩放 / 旋转 / 视口），`worldToScreen` / `screenToWorld` /
  `getVisibleBounds` / `getViewProjectionMatrix`。
- `SpriteBatch`：校验并缓存 Sprite 顶点，严格按提交顺序按相邻同纹理 run 分组（不重排），
  按 `maxSpritesPerDraw` 拆块绘制；显式 `dispose()` 自有句柄，不销毁调用方纹理。
- `spriteBatchShaderFromGenerated` / `spriteBatchShaderFromWgsl`：从构建期 naga 生成物或 WGSL 源码
  构造 `SpriteBatchShader`（不读文件系统、不运行时转译、不嵌入 shader 字面量）。
