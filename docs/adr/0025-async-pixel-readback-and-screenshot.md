# ADR-0025 — 异步像素回读与截图（`readPixelsAsync` / `captureScreenshotAsync`）

> 状态：已生效 ｜ 日期：2026-12-16
> 关联：[ADR-0020](0020-l0-pixel-readback-and-screenshot.md)（同步 `readPixels` / `captureScreenshot`，本 ADR 扩展而不替代）、[ADR-0024](0024-webgpu-context-boundary-and-probe.md)、[ADR-0007](0007-unified-renderer-multi-backend.md)
> 影响文档：[architecture/01-render-target.md](../architecture/01-render-target.md)、[architecture/07-graphics-abstraction.md](../architecture/07-graphics-abstraction.md)、[roadmap.md](../roadmap.md)、[README.md](../README.md)

## 背景

ADR-0020 固定了同步 `GraphicsDevice.readPixels(target, options?): ReadPixelsResult` 与同步 `captureScreenshot`，WebGL2 后端可直接用 `gl.readPixels` 满足，Null 后端报 `CAPABILITY_UNAVAILABLE`。WebGPU 的像素回读必须经 `copyTextureToBuffer` + `buffer.mapAsync()`，API 本身是异步的，浏览器主线程不存在同步等待的合法路径；若强行轮询会阻塞或违反 WebGPU 调用约定。P1 的 golden image 双后端一致性（WebGL2 vs WebGPU）与截图都需要在 WebGPU 上读回像素，因此必须补一个跨后端的异步回读契约，同时保持既有同步 `readPixels` / `captureScreenshot` 的语义与测试不变。

## 决策

### 1. `GraphicsDevice.readPixelsAsync`

在 `packages/graphics/src/api/device.ts` 的 `GraphicsDevice` 上新增**必需**方法：

```ts
readPixelsAsync(
  target: RenderTargetId,
  options?: ReadPixelsOptions,
): Promise<ReadPixelsResult>;
```

- 输入/输出契约与同步 `readPixels` 完全相同（ADR-0020 §1）：`Options` / `Result` 复用同一类型；坐标为**左上原点**、RGBA8、返回行序自上而下；缺省区域为剩余范围；非负/正安全整数与越界校验一致；目标必须由当前设备拥有且存活（否则 `NOT_FOUND`）；仅支持 `RGBA8`（其他 `CAPABILITY_UNAVAILABLE`）；帧打开期间（`beginFrame()` 之后、`submit()` / `abortFrame()` 之前）`INVALID_STATE`；允许在 `submit()` 之后、`present()` 之前或之后调用；context/device 丢失 `INVALID_STATE`；调用不改变设备帧状态机。
- **错误一律以 rejected Promise 返回**：同步参数错误也通过 `async` 方法变成 rejection（不出现“有时同步抛、有时 reject”的混合行为）。`EngineError` 的 `code` / `hint` / `details` 与同步路径一致。
- **Null 后端**：`readPixelsAsync` 一律 reject `CAPABILITY_UNAVAILABLE`（与同步一致，不验证区域、不返回空图）。
- **WebGL2 后端**：由同步 `readPixels` 实现委托（`async readPixelsAsync(...) { return this.readPixels(...); }`），结果字节与同步路径一致；异步版本只改变返回形态，不改变像素/行序/校验规则。同步 `readPixels` 继续可用，不弃用。
- **WebGPU 后端**：异步路径使用 `copyTextureToBuffer` + staging `WebGPUBuffer`（`MAP_READ | COPY_DST`）+ `mapAsync` / `getMappedRange` / `unmap`，去掉 256 字节行对齐填充后返回紧密排列的 RGBA8 字节；WebGPU 纹理坐标本身就是左上原点，不需要额外翻转。仅 `RGBA8` 目标；屏幕目标回读当前帧的 swapchain 纹理（由屏幕源提供），离屏目标回读其颜色纹理；staging buffer 与 command encoder 必须显式释放/结束，失败路径不得泄漏已创建资源（WebGPU 无 `destroy` 时也必须 `unmap` / 让对象可回收）。
- **WebGPU 同步 `readPixels`**：不能同步读回，固定抛 `EngineError('CAPABILITY_UNAVAILABLE', ..., { hint: '使用 readPixelsAsync(...) 或 captureScreenshotAsync()' })`；不得在同步方法里阻塞等待或返回伪造/空图像。同步 `captureScreenshot` 在 WebGPU 上因调用同步 `readPixels` 自然得到同一错误；异步截图请用 `captureScreenshotAsync`。

### 2. `captureScreenshotAsync`

在 `packages/graphics/src/api/screenshot.ts` 新增：

```ts
export async function captureScreenshotAsync(
  device: GraphicsDevice,
  options: ScreenshotOptions = {},
): Promise<Uint8Array>;
```

- `ScreenshotOptions` 复用 `captureScreenshot` 的 `{ target?: RenderTargetId; format?: 'png' | 'jpeg' }`，缺省屏幕目标 + PNG；`format: 'jpeg'` 仍 `CAPABILITY_UNAVAILABLE`，未知格式 `INVALID_ARGUMENT`；PNG 编码复用 `encodePngRgba8`（确定性输出；与同步 `captureScreenshot` 对同一像素字节编码结果完全一致）。
- 不修改同步 `captureScreenshot` 的语义/签名；同步版本保留用于 WebGL2/测试等同步场景。
- 错误与 `readPixelsAsync` 一致通过 rejection 返回（参数校验、能力缺失、设备错误）。

### 3. 测试与证据

- Null：`readPixelsAsync` reject `CAPABILITY_UNAVAILABLE`；`captureScreenshotAsync` 同样 reject `CAPABILITY_UNAVAILABLE`。
- WebGL2（fake GL）：`readPixelsAsync` 与同步 `readPixels` 结果逐字节一致（含区域、屏幕/离屏目标、帧打开 `INVALID_STATE`、目标失效 `NOT_FOUND`、非 RGBA8 `CAPABILITY_UNAVAILABLE`、context 丢失 `INVALID_STATE`）；同步校验错误变为 rejected Promise（`await expect(...).rejects` 形式），不出现同步抛出。
- `captureScreenshotAsync`：PNG 字节与同步 `captureScreenshot` 相同；默认屏幕/PNG；`jpeg` / 未知格式 / Null 的错误语义。
- WebGPU：G4b-2a 先提供 `readPixelsAsync` 的 `CAPABILITY_UNAVAILABLE` 占位（待 G4b-2b 接入真实 copy/map 路径时替换为真实实现与 fake WebGPU 测试）；G4b-2b 的真实异步回读需有 fake WebGPU 验证（行填充去除、行序、资源释放、失败路径）并在真实浏览器 WebGPU 可用时补等级 2 验证。本 ADR 不对尚未实现的 WebGPU 读回声称通过。
- 受影响的既有 fake `GraphicsDevice` 测试夹具仅做最小同步（补齐 `readPixelsAsync` 成员），不改变既有测试断言。

## 理由

- 保持同步 API 的既有契约和 WebGL2 路径不变，最小化对已验证实现的影响。
- 用显式异步方法匹配 WebGPU 真实能力，避免同步阻塞或后端名分支；调用方按场景选择同步/异步路径（web 截图、golden image 测试统一走异步）。
- 错误统一为 Promise rejection，便于 `await` 处理且与 Web API 习惯一致。

## 后果

### 正面

- WebGPU 后端可以实现真实的 L0 像素回读与截图，golden image 双后端对比拥有共同入口。
- 同步/异步两条路径共享 `ReadPixelsOptions` / `ReadPixelsResult` / PNG 编码与全部区域校验规则，语义不会漂移。

### 负面 / 代价

- `GraphicsDevice` 接口面增加一个必需方法；自定义/测试 fake 设备需补齐实现（已在本切片同步）。
- 两套入口（同步/异步）增加少量 API 表面积；文档需明确“同步仅 WebGL2/支持同步读回的后端可用，WebGPU 走异步”。
- WebGPU 异步回读涉及 staging buffer 生命周期与设备丢失/失败清理，必须在 G4b-2b 用 fake WebGPU 与真实浏览器补足证据。

### 约束

- 禁止把 `readPixelsAsync` 实现为同步阻塞轮询；禁止在 WebGPU 同步 `readPixels` 中返回空/伪造像素。
- 禁止后端按名称分支决定 API 存在性；能力缺失以 `CAPABILITY_UNAVAILABLE` + hint 表达。
- 禁止改变同步 `readPixels` / `captureScreenshot` 的既有语义（ADR-0020 继续有效）。

## 实现状态

- 2026-12-16 真实浏览器补充（[ADR-0026](0026-cross-backend-2d-coordinates-and-webgpu-device-semantics.md)）：真实 WebGPU 上 `readPixelsAsync(screen)` 在 `submit()` 后、`present()` 前读取与离屏目标一致；`present()` 后 provider 返回新的/空白交换链纹理，屏幕目标回读不再代表刚呈现帧（`captureScreenshotAsync` 同此时序约束）；需要已呈现画布截图应使用平台画布捕获。
- 2026-12-16：契约定稿并落地：`GraphicsDevice.readPixelsAsync`（`api/device.ts`）、`captureScreenshotAsync`（`api/screenshot.ts`，复用格式校验/默认目标/PNG 编码；`api/index.ts` 导出）、Null reject `CAPABILITY_UNAVAILABLE`、WebGL2 委托同步 `readPixels`（同步错误统一为 rejection）；`tests/graphics-readpixels-async.test.ts` 28 项，fake `GraphicsDevice` 夹具同步补齐。`WebGPUDevice`（G4b-2a）的占位已由 **G4b-2b** 替换：`readPixelsAsync` 实现真实 `copyTextureToBuffer` + staging buffer（`MAP_READ | COPY_DST`）+ `mapAsync(READ)` + 行去填充，离屏/屏幕目标（经 `WebGPUScreenProvider.getCurrentTexture()`）、校验顺序对齐 WebGL2、错误一律 rejection、失败路径 `unmap`/`destroy` 清理；同步 `readPixels` 诚实报 `CAPABILITY_UNAVAILABLE`（hint 指向异步 API）；`tests/webgpu-readpixels.test.ts` 35 项（fake WebGPU，等级 1）。真实浏览器 WebGPU 平台事实与 raw WebGPU 回读/对齐/WGSL 绘制由 `tools/spikes/webgpu-feasibility` 验证（2026-12-16，本机 headless Chrome 159 / Apple Metal，38/38 checks，等级 2）；`WebGPUDevice` 完整真实浏览器集成与屏幕 swapchain 回读时序仍待后续真实 WebGPU Demo 验证。
