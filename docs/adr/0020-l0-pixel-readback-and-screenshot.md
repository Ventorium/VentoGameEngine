# ADR-0020 — L0 像素回读与截图契约（readPixels / PNG / context loss 事件）

> 状态：已生效 ｜ 日期：2026-12-16
> 关联：[ADR-0007](0007-unified-renderer-multi-backend.md)、[ADR-0017](0017-frame-lifecycle-and-target-liveness.md)、[ADR-0018](0018-rendertarget-color-texture-export.md)、[ADR-0019](0019-renderer-l0-draw-contract.md)
> 影响文档：[architecture/01-render-target.md](../architecture/01-render-target.md)、[architecture/07-graphics-abstraction.md](../architecture/07-graphics-abstraction.md)、[roadmap.md](../roadmap.md)

## 背景

01 §8 / 07 §9 已给出 `game.screenshot` 的目标形态（指定 RenderTarget 取图、默认屏幕目标、Headless 返回 `CAPABILITY_UNAVAILABLE`），但 `GraphicsDevice` 尚缺像素回读原语，且以下语义未固定：

- viewport / scissor 已统一为**左上原点**（ADR-0019 §1），而 WebGL2 `readPixels` 的原点在左下、返回行序自下而上；
- 可回读的颜色格式（L0 仅 `RGBA8`）与非法区域的错误码；
- `readPixels` 与帧状态机的关系（是否会破坏进行中的 Pass / FBO 绑定）；
- 截图编码（PNG / JPEG）放在哪一层、Headless 的行为；
- context 丢失的可观测方式（目前只能通过操作抛 `INVALID_STATE` 被动观察）。

本 ADR 固定 G2d 的回读与截图契约。

## 决策

### 1. `GraphicsDevice.readPixels`

```ts
export interface ReadPixelsOptions {
  /** 目标像素坐标，左上原点；缺省 0。 */
  readonly x?: number;
  readonly y?: number;
  /** 区域尺寸（像素）；缺省为目标的剩余范围。 */
  readonly width?: number;
  readonly height?: number;
}

export interface ReadPixelsResult {
  readonly width: number;
  readonly height: number;
  /** RGBA8，行优先，第一行是区域的最上一行，通道顺序 R,G,B,A。 */
  readonly data: Uint8Array;
}

readPixels(target: RenderTargetId, options?: ReadPixelsOptions): ReadPixelsResult;
```

- **坐标与行序**：`x / y` 为当前目标的像素坐标，**原点左上**（与 viewport / scissor 一致）；返回数据第一行对应区域内最上一行。WebGL2 后端调用 `gl.readPixels(x, targetHeight - y - height, width, height, RGBA, UNSIGNED_BYTE, tmp)` 后把行序翻转为自上而下写入结果。纹理采样原点与 `readPixels` 的跨后端统一在 L0 仅固定本接口；纹理采样坐标（`v` 向上）与截图行序的对应由 2D 渲染器 / golden image 测试负责，不改变本接口。
- **区域规则**：`x / y / width / height` 必须是非负 / 正的安全整数；缺省 `x = y = 0`、`width = target.width - x`、`height = target.height - y`；要求 `x + width <= target.width`、`y + height <= target.height` 且 `width >= 1`、`height >= 1`，否则 `INVALID_ARGUMENT`。返回 `data.length === width * height * 4`。
- **目标解析**：`target` 必须由当前设备拥有且未销毁，否则 `NOT_FOUND`（与 `beginPass` / `RenderGraph.compile` 一致）。屏幕目标同样可用（默认帧缓冲）。
- **格式**：L0 仅支持 `colorFormat === 'RGBA8'` 的目标（屏幕目标按 `RGBA8` 处理）。其他格式（`R8` / `RG8` / `RGBA16F`）返回 `CAPABILITY_UNAVAILABLE`，details 含 `format`；不得静默转换或返回空数据。
- **帧状态**：`readPixels` 只允许在**没有打开的帧**时调用（`beginFrame()` 之后、`submit()` / `abortFrame()` 之前属于打开帧，抛 `INVALID_STATE`）。已提交、待 present 的帧不算打开帧；调用方通常在同帧 `present()` 之后截图。读回不改变设备的帧状态机，也不要求先 present。
- **context 丢失**：按 07 §13 终态规则抛 `INVALID_STATE`，且不调用 GL。
- **Null 后端**：`readPixels` 一律抛 `CAPABILITY_UNAVAILABLE`（不验证区域、不返回空图，符合 07 §9 / 01 §8）。错误 hint 指向使用真实渲染设备或对逻辑状态断言。

### 2. 截图编码与 `captureScreenshot`

- **PNG 编码**放在后端无关的纯函数 `encodePngRgba8(width, height, rgba): Uint8Array`（`api/png.ts`）：8-bit RGBA（color type 6）、filter 0、**未压缩 stored deflate 块**的合法 PNG（含 IHDR / IDAT / IEND、CRC32、zlib Adler32）。不引入第三方依赖、不依赖 Node `zlib`，浏览器 / 小游戏 / Bun 均可用。输出确定性。编码失败（尺寸非法或数据长度不符）抛 `INVALID_ARGUMENT`。
- **截图辅助** `captureScreenshot(device, options?)`（`api/screenshot.ts`）：
  ```ts
  export interface ScreenshotOptions {
    readonly target?: RenderTargetId;      // 缺省：device.getScreenRenderTarget().id
    readonly format?: 'png' | 'jpeg';      // 缺省：'png'
  }
  captureScreenshot(device: GraphicsDevice, options?: ScreenshotOptions): Uint8Array;
  ```
  - 缺省目标取 `device.getScreenRenderTarget()`；指定目标时直接传 id 给 `device.readPixels`。
  - `format: 'png'`（缺省）返回 PNG 字节；`format: 'jpeg'` 在 L0 返回 `CAPABILITY_UNAVAILABLE`（不内置 JPEG 编码器，hint 改用 png）；未知格式 `INVALID_ARGUMENT`。
  - `captureScreenshot` 是同步纯辅助；`game.screenshot` 的异步封装、小游戏 Canvas `toDataURL` 路径与 JPEG 编码在后续 Agent API / 平台切片中实现，不改变本辅助的语义。
  - Headless 下 `captureScreenshot` 由 `device.readPixels` 自然得到 `CAPABILITY_UNAVAILABLE`，不得返回空图。

### 3. context loss 事件

- `GraphicsEvents` 增加：
  ```ts
  GRAPHICS_CONTEXT_LOST: GraphicsContextLostEvent;
  export interface GraphicsContextLostEvent { readonly backend: GraphicsBackendKind; }
  ```
- WebGL2 设备在**首次观察到** `isContextLost() === true` 时发出一次 `GRAPHICS_CONTEXT_LOST`（随后进入永久终态，不重复发）。事件可能在任一触达 GPU 的操作、`destroy()` 清理或显式检查中发出；构造期已丢失时构造函数直接抛 `INVALID_STATE`，不创建可订阅事件的设备。context 丢失后不原地恢复；恢复由上层重建 context + 新建设备 + 重建资源（G3）。
- Null 后端没有 context，不发该事件。事件是诊断信号，不改变“丢失后所有 GPU 操作为 `INVALID_STATE`”的规则。

### 4. present / abort 失败语义

- **present**：WebGL2 / Null 的 `present()` 只推进状态，不触达 GPU，因此在 context 存活时不会失败；context 丢失后按终态抛 `INVALID_STATE`。`present()` 状态规则沿用 ADR-0017（无提交帧 / 重复 present 抛 `INVALID_STATE`）。
- **abort 失败诊断**：`abortFrame(encoder)` 失败时（帧未打开 / encoder 不匹配 / 已提交 / 仍有打开的 Pass）保持原有 `INVALID_STATE` + 可操作 hint，不新增诊断对象。`RenderGraph.execute` 在 Pass 已抛错时仍然执行 best-effort `abortFrame`，但**原始错误优先**，`abortFrame` 的二次错误不覆盖原始错误（与 `endPass` 收尾失败同一规则）。多次 `abort` 失败不会改变设备已关闭帧的状态；调用方按错误 hint 修复后重新 `beginFrame()`。

## 理由

- 将像素回读坐标与 viewport 统一为左上原点，避免每个上层截图/拾取调用各自翻转 Y。
- 只支持 L0 `RGBA8` 并显式报 `CAPABILITY_UNAVAILABLE`，避免驱动在 R8 / RG8 / 浮点 FBO 上对 `readPixels` 格式组合的实现差异。
- PNG 编码采用 stored deflate，代码小、零依赖且跨平台可用；代价是文件体积较大，对截图/测试足够，后续可在有实测与依赖审查后替换压缩实现。
- context loss 事件让平台层 / 调试界面能观测丢失时刻，同时保持“不原地恢复”的终态规则，避免把事件误当作可恢复信号。
- 禁止在打开帧时读回，避免改变当前 FBO 绑定导致 PassEncoder 缓存失配；把读回放在帧边界使语义简单可测。

## 后果

### 正面

- `GraphicsDevice` 拥有可测试的像素回读原语，Renderer / Agent API 截图可以复用。
- 像素行序、区域校验与错误码成为跨后端契约，golden image 与真实浏览器像素验证有统一入口。
- context loss 有显式事件，便于 G3 Browser Adapter 与调试面板。

### 负面 / 代价

- WebGL2 `readPixels` 会同步 GPU→CPU，性能不适合每帧大量调用；调用方应只在截图 / 测试 / 拾取时使用。
- PNG stored deflate 生成的文件体积大于压缩 PNG，编码耗时与体积没有性能声明。
- 帧打开期间禁读回增加了调用约束；需要帧内像素读取的高级功能（例如 GPU 拾取）需另立切片设计帧内回读 API。

### 约束

- 禁止在 `readPixels` 中按目标格式静默转换；格式不支持必须报 `CAPABILITY_UNAVAILABLE`。
- 禁止 Headless / Null 返回空像素数组冒充截图。
- 禁止用 `getError()` 轮询替代明确错误码。
- 禁止修改 ADR-0017 的帧状态机语义来“允许”帧内读回；需要时另立 ADR。

## 实现状态

- 2026-12-16：契约定稿并随 G2d 落地（`GraphicsDevice.readPixels` / `ReadPixelsOptions` / `ReadPixelsResult`、`encodePngRgba8`、`captureScreenshot`、`GRAPHICS_CONTEXT_LOST`；WebGL2 `gl.readPixels` 左上坐标换算与行翻转、`RGBA8` 限制、帧打开期间 `INVALID_STATE`；Null `CAPABILITY_UNAVAILABLE`；fake GL 与 PNG 单测）。真实浏览器像素验证由 G3 辅助切片覆盖。
