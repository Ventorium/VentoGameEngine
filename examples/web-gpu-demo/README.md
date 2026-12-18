# VentoGame WebGPU 2D Demo（真实浏览器验证页）

`examples/web-gpu-demo` 是 P1 切片的**真实 WebGPU 2D Demo**：在真实浏览器里通过
`canvas.getContext('webgpu')` 拿到真实 `GPUDevice`，桥接进 DOM-free 的 `WebGPUDevice`
边界，用共享的 `OrthographicCamera2D` / `SpriteBatch` / `RenderGraph` 渲染确定性 2D 场景；
同时用隐藏的 WebGL2 canvas + `WebGL2GraphicsDevice` 跑**同一套场景参数与同一套
RenderGraph 代码路径**，作为参考实现做逐像素 golden 对齐（容忍度 0）。

配套的无依赖 CDP 驱动在 [`tools/spikes/web-gpu-demo`](../../tools/spikes/web-gpu-demo)；
页面本身不依赖任何 npm 包，由驱动用 Bun 打包并把**构建期生成**的着色器产物以 define 注入。

## 运行

```bash
# 真实 headless Chrome 运行 + JSON 报告（推荐）
bun run tools/spikes/web-gpu-demo/run.ts --json --out /tmp/web-gpu-demo-report.json

# 只校验 --json 契约（自动 spawn 驱动）
bun run tools/spikes/web-gpu-demo/check-json.ts

# 任意静态服务器托管本目录也可以（需要先由驱动注入 __VENTO_SPRITE_SHADER__ / __VENTO_SPRITE_WGSL__ / __VENTO_MIPMAP_BLIT_WGSL__）
```

`main.ts` 里声明了三个 bundle-time define：

- `__VENTO_SPRITE_SHADER__`：`{ meta, files: { [文件名]: GLSL 源 } }`，来自
  `tools/build-engine-shaders.ts` 的构建期 `sprite-batch.*` 产物（不含任何手写 GLSL）；
- `__VENTO_SPRITE_WGSL__`：`assets/shaders/sprite-batch.wgsl` 源文件文本（WGSL 唯一事实来源）；
- `__VENTO_MIPMAP_BLIT_WGSL__`：`assets/shaders/mipmap-blit.wgsl` 源文件文本（mipmap blit 的
  WGSL 唯一事实来源；页面记录其 UTF-8 bytes / FNV-1a hash，驱动另外读取资产并校验
  `diagnostics.mipmapWgslAssetHashMatch`）。
- `__VENTO_MESH_LIT_SHADER__` / `__VENTO_MESH_LIT_WGSL__`：构建期 `mesh-lit.*` GLSL/meta 与
  `assets/shaders/mesh-lit.wgsl`，供 3D 真实双后端像素验收。
- `__VENTO_BUILTIN_SHADER__` / `__VENTO_BUILTIN_PROBE_WGSL__`：`builtin-probe.*` GLSL/meta 与
  `assets/shaders/builtin-probe.wgsl`，供 `vertex_index` / `instance_index` 像素验收。

页面不会在运行时转译着色器，也不会按后端名分支；WGSL / GLSL 两个 `SpriteBatchShader`
只是从同一份 WGSL + 构建期 meta 得到的两个语言变体，由 `SpriteBatch` 按 shader language
选择对应语言变体。

## 页面结构

| 文件 | 说明 |
|---|---|
| `index.html` | 可见 WebGPU 画布 `<canvas id="game-canvas" width="320" height="180">` + 隐藏 WebGL2 参考画布 `#webgl2-canvas`（同 320×180，`aria-hidden`，定位到屏幕外） |
| `main.ts` | 浏览器胶水（结构类型声明 `globalThis.navigator.gpu` 等，不引用 DOM lib）；真实设备桥接、着色器注入、双后端场景、读回、截图、逐像素对比、清理与诊断 |

### 真实 WebGPU 设备桥接

- `navigator.gpu.requestAdapter()` → `adapter.requestDevice()` 得到真实 `GPUDevice`；
- `canvas.getContext('webgpu')` → `context.configure({ device: rawDevice, format: 'rgba8unorm',
  alphaMode: 'opaque', usage: WebGPUTextureUsage.RENDER_ATTACHMENT | WebGPUTextureUsage.COPY_SRC })`
  （显式 `rgba8unorm`，而非 `getPreferredCanvasFormat()` 的 `bgra8unorm`）；
- `WebGPUScreenProvider`（`width: 320, height: 180, format: 'RGBA8',
  getCurrentTexture: () => context.getCurrentTexture()`）→
  `new WebGPUDevice(rawDevice as unknown as WebGPUDeviceLike, { screen, label })`；
- 真实 `uncapturederror` 监听、`device.lost` 监听与 `pushErrorScope('validation')` /
  `popErrorScope()` 都直接挂在原生 `GPUDevice` 上（引擎 `caps.errorScope` 仍按 L0 profile 为
  false，页面不把真实设备能力伪装成引擎能力）。

### Raw WebGPU mipmap blit 真实设备验证（不经过 WebGPUResources）

在创建引擎 `WebGPUDevice` 之前，页面直接在真实原生 `GPUDevice` 上验证 mipmap blit 的
WGSL / 描述符 / 管线 / 像素映射（引擎 `WebGPUResources` 的 wiring 由 fake 设备测试覆盖）：

- 使用共享的描述符构造器（`buildMipmapBlit*`，与引擎资源层同一份）与注入的
  `__VENTO_MIPMAP_BLIT_WGSL__` 创建 shader module、bind group layout（group 0 binding 0
  float/2d 纹理 + binding 1 filtering 采样器，fragment 可见）、显式 pipeline layout、
  linear + clamp-to-edge 采样器与 `rgba8unorm` 渲染管线（无顶点缓冲、无混合、单采样、无深度）；
- 创建 4×4 RGBA8 纹理，`mipLevelCount: 3`，usage
  `RENDER_ATTACHMENT | TEXTURE_BINDING | COPY_SRC | COPY_DST`（数值 23）；
- 用原生 `queue.writeTexture` 上传 **top-down 物理行序**的四象限纯色（raw 路径不走引擎
  `writeTexture` 的行翻转）：左 `[32,0,0,255]`、右上 `[96,64,0,255]`、
  左下 `[160,128,64,255]`、右下 `[224,192,128,255]`（每通道为 4 的倍数，平均可整除）；
- 为 mip 0 / 1 / 2 创建 `mipLevelCount: 1` 的单层 2D 视图与两个 bind group；
- 在同一个 `GPUCommandEncoder` 中打开两个 RenderPass（分别以 mip1 / mip2 视图为目标，
  clear + store，全屏 3 顶点绘制），`finish()` 后一次 `queue.submit`；
- 用 `copyTextureToBuffer` 读回 mip1（2×2，目标 offset 0）与 mip2（1×1，目标 offset 512），
  `bytesPerRow: 256`（WebGPU 行对齐），staging buffer 768 字节，`mapAsync(READ)` 读取像素；
- 断言 mip1 四个像素（按物理 top-left / top-right / bottom-left / bottom-right 顺序）等于
  四象限颜色（**不镜像**），mip2 单个像素等于四象限平均 `[128,96,48,255]`（8-bit 通道
  容忍 ±1，本次实测 0 误差）；内层 `validation` error scope push / pop 干净，无
  validation / uncaptured error。

> 该 raw 验证只证明真实 Chrome / Apple Metal 3 上 RGBA8 mipmap blit 的 WGSL、描述符、
> 管线和像素映射正确；引擎资源层的 `writeTexture` 完整 mip0 触发、缓存、失败语义由
> `tests/webgpu-mipmaps.test.ts`（fake WebGPU）覆盖。R8 / RG8 的 mipmap 目标管线目前仅
> fake 设备测试覆盖，未在真实驱动上验证；真实引擎路径（`WebGPUResources`）的 mipmap 采样
> 也未在本页做端到端验证。

### 确定性 2D 场景（同一份代码跑两个后端）

- 320×180，清屏色 `[0.2, 0.4, 0.6, 1]`；
- 4×4 两张测试纹理：`A`（四象限蓝/红/绿/白）、`B`（2×2 块 checker 黄/青），同一份
  `writeTexture` 字节上传到两个后端（数据行序按引擎约定：第 0 行 = v=0，即逻辑底部）；
- 相机 `OrthographicCamera2D({ position: { x: 160, y: 90 }, zoom: 1, viewport 320×180 })`；
- `SpriteBatch({ shader, maxSpritesPerDraw: 2048 })`，7 个 sprite 覆盖：
  - 贴图采样与四象限定位（`s1`）
  - `tint` 乘法（`s2`，tint `[1, 0.25, 1, 1]`，非平局舍入值）
  - checker 采样（`s3`）
  - `origin` + `rotation: π/2`（`s4`）
  - `uvRect` 子区域（`s5` / `s6`）
  - alpha blend（`s7`，tint alpha 0.25，覆盖清屏色）；
- 三 Pass RenderGraph：
  1. `scene-rt` → 离屏 `rtA`（RGBA8 320×180），clear + 7 sprites；统计 `7 sprites / 4 batches / 4 drawCalls / 28 vertices / 42 indices`
  2. `sample-rt` → 离屏 `rtB`（RGBA8 320×180），输入 `rtA`，全屏 sprite 采样 `rtA.colorTexture`；统计 `1/1/1/4/6`
  3. `screen` → 屏幕目标，输入 `rtB`，全屏 sprite 采样 `rtB.colorTexture`；统计 `1/1/1/4/6`
- 第 1 帧同时跑 WebGPU 与 WebGL2；第 2 帧在屏幕探针后重放，用于 `canvas.toDataURL('image/png')`
  上屏呈现校验。

### 读回、截图与逐像素对比

- WebGPU：
  - `device.readPixelsAsync(rtA.id)` / `readPixelsAsync(rtB.id)`（异步、top-down RGBA8）；
  - `captureScreenshotAsync(device, { target: rtB.id, format: 'png' })` → 解析 PNG 头 +
    浏览器 `createImageBitmap` / `OffscreenCanvas` 解码为 RGBA 像素，与 `readPixelsAsync(rtB)` 对比；
  - `canvas.toDataURL('image/png')` 解码后与 `readPixelsAsync(rtA)` 对比（上屏呈现验证）；
  - 屏幕目标读回时机探针：`submit` 后 `present` 前 / `present` 后各调用一次
    `readPixelsAsync(screenTarget.id)`，记录实际事实（见下文“实际结果”）。
- WebGL2（隐藏 canvas）：
  - 同步 `glDevice.readPixels(rtA.id)` / `readPixels(rtB.id)`，以及 `readPixels(screenTarget.id)`；
- 跨后端对比全部使用 `packages/graphics/src/testing` 的 `compareRgbaImages` 与 `hashRgbaImage`：
  - `rtA` WebGPU vs WebGL2、`rtB` WebGPU vs WebGL2：tolerance **0**（逐字节相等）；
  - 每个后端内部 `rtA` vs `rtB`：tolerance 0（全屏 1:1 采样恒等）；
  - 命名像素采样（背景 / 四象限 / tint / 旋转 / uvRect / alpha blend）允许 ±1（仅用于定位，
    不用于放宽 golden：golden 仍是 0 容忍）；
  - WebGL2 `screen` 读回 vs WebGL2 `rtA`：tolerance 0。
- 场景覆盖：上传纹理（Data 模式）采样、RenderTarget `colorTexture` 采样（多 Pass）、离屏最终
  图像与上屏最终图像。

### 清理与诊断

- 两个 `SpriteBatch.dispose()`；显式 `device.destroy` 纹理、`rtA.destroy()` / `rtB.destroy()` /
  两个屏幕目标 `destroy()`；`rawDevice.destroy()`；`context.unconfigure()`；清空 GL error；
  弹出 validation error scope；记录 `uncapturederror`、`errorScope`、`device.lost`、`gl.getError()`
  与销毁错误列表。
- 结果对象写入 `window.__VENTO_WEB_GPU_DEMO_RESULT__`；控制句柄：

```ts
window.__VENTO_WEB_GPU_DEMO__ = {
  getState(): { phase, resultReady, running, hasResult },
  run(): Promise<Record<string, unknown>>,   // 幂等返回同一次运行结果
  finalize(): Record<string, unknown>,       // 结束并冻结结果（设置 __VENTO_WEB_GPU_DEMO_RESULT__）
  getResult(): Record<string, unknown> | null,
}
```

结果顶层字段：`ok`、`error?`、`checks[]`（`{ id, group, pass, detail, expected, actual }`）、
`adapter`、`webgl2`、`device`、`shader`（含 `mipmapWgsl` 注入记录）、`frames`、`readback`、`pixels`、
`advanced`（2026-12-17 新增：3D/builtin 双后端像素与哈希）、
`golden`、`screenshot`、`mipmap`（raw mipmap blit 验证的 WGSL / 管线 / mip 像素 / 回读 / validation
记录）、`cleanup`（顶层；`diagnostics.cleanup` 内为同一份清理记录）、`diagnostics`、`canvas`、
`batchTotals`。

## 坐标 / 纹理 / 写入约定（ADR-0026 摘要）

本页真实运行暴露了 2D 双后端对齐需要的三类约定差异，修复落在引擎层（`SpriteBatch` /
`packages/graphics/src/webgpu`），页面只使用统一后的 API：

1. **裁剪空间 Y**：`OrthographicCamera2D.getViewProjectionMatrix()` 沿用引擎约定（屏幕顶部对应
   clip.y = -1）；GLSL ES 3.00 变体（构建期 naga 输出）自带 Y 翻转，而 WGSL 变体直接使用矩阵。
   `SpriteBatch` 在 shader language 为 `wgsl` 时对 UBO 矩阵第 1/5/9/13 分量取负（翻转 clip.y），
   GLSL 路径保持不变。
2. **纹理 V 方向**：引擎 Sprite UV 约定为 v 向上（WebGL2）：左上 `(u0, v1)`、右下 `(u1, v0)`；
   WebGPU `textureSample` 的 v=0 在物理顶部。`SpriteBatch` 在 WGSL 变体中写顶点 UV 时使用
   `v' = 1 - v`，GLSL 路径保持原值；公开的 `computeSpriteQuad()` 仍返回引擎 GL 约定。
3. **`writeTexture` 数据行序**：引擎 `writeTexture` 数据第 0 行对应 v=0（WebGL2 布局），两个
   后端接收相同字节。WebGPU 后端在上传前按写入区域翻转行序，并把 `origin.y` 镜像为
   `mipHeight - (originY + height)`；布局校验 / `byteLength` / `bytesPerRow` 语义不变。
   这样**上传纹理采样**与 **RenderTarget `colorTexture` 采样**（WebGL2 FBO 与 WebGPU 附件
   的物理行方向不同）在两个后端得到同样的 v 方向。
4. **BindGroup 资源边界**：真实 `GPUDevice.createBindGroup` 要求条目 `resource` 是原生
   `GPUTextureView` / `GPUSampler` / `GPUBufferBinding`；引擎资源层已改为直接传递原生句柄
   （此前包裹的 `{ textureView }` / `{ sampler }` 仅 fake 接受）。
5. **帧内 `writeBuffer` 时间线**：WebGPU `queue.writeBuffer` 是队列时间线操作，先于同帧
   `queue.submit` 的命令缓冲执行，无法按 draw 顺序区分同一 Buffer 的多次写入；WebGL2
   `bufferSubData` 则按命令流顺序生效。引擎 WebGPU 资源层在打开帧内跟踪已被 draw 引用的
   Buffer，对再次写入执行写时复制（新原生 Buffer + CPU 影子完整上传 + 替换记录，旧原生在
   submit/abort 后释放）。否则 SpriteBatch 在同帧多次写顶点 / UBO 时所有 draw 都读到最后一次
   写入（真实浏览器中表现为整个场景变成最后一块全屏 quad 的贴图）。`writeTexture` 在打开帧
   内的同类时间线问题尚未做写时复制（已知限制，纹理上传应在 `beginFrame` 前完成）。

## 2026-12-16 实际结果（本机 headless Chrome 真实 WebGPU + WebGL2）

环境：macOS arm64，Chrome `159.0.8154.59`，`--headless=new --enable-unsafe-webgpu`；
adapter `apple / metal-3`（`vendor: apple`, `architecture: metal-3`），
`preferredCanvasFormat: bgra8unorm`，显式配置 `rgba8unorm` 成功；WebGL2 参考环境
`WebKit WebGL / WebGL 2.0 (OpenGL ES 3.0 Chromium)`。

- 页面 checks：**31/31 pass**（原有 26 项语义与 golden 像素完全不变 + 新增 5 项 3D/builtin 双后端像素检查），
  `ok: true`，驱动 exit code **0**；
- Golden（`compareRgbaImages`，tolerance 0）：
  - `rt-a-scene.webgpu-vs-webgl2`：`mismatchPixels: 0`，`maxChannelDelta: 0`，
    `dimensionsMatch: true`，hash `9551f4fcf4fb7280`（两后端相同）；
  - `rt-b-sampled.webgpu-vs-webgl2`：`mismatchPixels: 0`，`maxChannelDelta: 0`，hash 同上；
  - 后端内 `rtA vs rtB`：WebGPU 与 WebGL2 均 0 mismatch；四张 320×180 图像 hash 全部
    `9551f4fcf4fb7280`（共 57,600 像素 / 230,400 字节）；
  - 命名像素采样：WebGPU 与 WebGL2 均与期望值完全一致（在 ±1 容忍内）；
- `captureScreenshotAsync(device, { target: rtB, format: 'png' })`：PNG 320×180、8-bit RGBA
  （colorType 6），解码像素与 `readPixelsAsync(rtB)` 0 mismatch；
- `canvas.toDataURL('image/png')`（第 2 帧呈现后）：解码像素与 `readPixelsAsync(rtA)` 0 mismatch，
  hash `9551f4fcf4fb7280`；
- WebGL2 隐藏 canvas 屏幕目标 `readPixels` 与 `rtA` 0 mismatch；
- WebGPU 屏幕读回探针（仅记录事实，不作通过条件）：`submit` 后 `present` 前
  `readPixelsAsync(screen)` 可读，hash `9551f4fcf4fb7280`（与离屏一致）；`present` 后再次读取
  得到 `447a682c1fda3e80`（57,600 像素不同，provider 当前纹理在 present 后已更换 / 不再指向
  刚呈现帧缓冲）。因此屏幕最终呈现以 `present` 后的 canvas 捕获为准；需要屏幕像素时应在
  `submit` 后、`present` 前读取（或读离屏 RT）；
- Raw mipmap blit 真实设备验证（新增 3 项 checks）：
  - `shader.mipmap-blit-injected-asset`：注入的 `assets/shaders/mipmap-blit.wgsl` 为 4,186 UTF-8
    bytes（charLength 2,878），FNV-1a hash `d7223e94`，与驱动读取资产一致
    （`diagnostics.mipmapWgslAssetHashMatch: true`），记录 `vs_main` / `fs_main` 入口存在；
  - `mipmap-blit.raw-real-webgpu`：真实 `GPUDevice` 创建 shader module / bind group layout /
    pipeline layout / sampler / `rgba8unorm` render pipeline / 4×4×3 纹理 / 2 个 bind group，
    2 个 RenderPass 共用同一 command encoder 并 2 次 submit（生成 + 读回拷贝）；staging
    `copyTextureToBuffer`（`bytesPerRow: 256`、768 字节）`mapAsync` 成功，内层 validation
    error scope push / pop 干净（`error: null`、`popError: null`），无 uncaptured error；
  - `mipmap-blit.mip-pixels`：mip1 2×2 读回像素按 top-left / top-right / bottom-left /
    bottom-right 顺序精确等于 `[32,0,0,255]` / `[96,64,0,255]` / `[160,128,64,255]` /
    `[224,192,128,255]`（不镜像，maxChannelDelta 0）；mip2 1×1 读回 `[128,96,48,255]`
    （四象限精确平均，maxChannelDelta 0，容忍 ±1）；
- 诊断：`uncapturedErrors: []`；`errorScope` push/pop 干净（`error: null`、`popError: null`）；
  `deviceLostBeforeCleanup: null`；`glErrors: []`；清理 12 个显式资源无错误，
  `rawDeviceDestroyed: true`、`canvasUnconfigured: true`；bundle `main.js` 437,938 bytes；
  shader 产物另含 `mipmap-blit.wgsl` 4,186 bytes（hash `d7223e94`）。

> 证据等级：**等级 2（本机 headless Chrome 真实 WebGPU + 真实 WebGL2）**。
> 不等于微信小游戏 WebGPU、Android WebView、iOS 或真机通过；也不代表性能结论。
> 详见 `tools/spikes/web-gpu-demo/README.md` 的“未覆盖范围”。

## 未覆盖范围 / 已知限制

- 只验证 Chrome 159 / Apple Metal 3 本机环境；其他 GPU / 驱动 / 浏览器未验证。
- 不覆盖微信小游戏 `wx.getGPU()`（无 `popErrorScope`、无 MRT、无异步管线编译、仅 Android 等）、
  Android WebView、iOS、真机与性能。
- 页面未实现 MSAA resolve、MRT、storage/compute、device lost 恢复；
- 真实 Chrome 只验证了 raw `GPUDevice` 上的 RGBA8 mipmap blit WGSL / 管线 / 像素映射；
  引擎 `WebGPUResources` 的 mipmap 生成 / 缓存 / 失败语义由 fake 测试覆盖，未在本页做真实
  引擎路径的 mipmap 采样端到端验证；R8 / RG8 的 mipmap 目标尚未在真实驱动上验证；
- `writeTexture` 在打开帧内多次覆盖的写时复制未实现（mipmap 生成的独立 encoder + queue.submit
  不会改动帧状态机，但 `writeTexture` 本身的帧内时间线限制仍在）；`writeBuffer` 写时复制按
  整个 Buffer 影子上传（正确性优先，未做环形/分块缓冲的性能优化）；
- 屏幕读回探针在 `present` 后读到的是 provider 新纹理内容，不能当作上屏像素证明。
- 3D/builtin 套件只覆盖本机 headless Chrome 的一种 GPU/驱动组合，不覆盖手机真机与其他驱动。

## 3D / builtin 真实双后端像素验收（2026-12-17，ADR-0038）

- `advanced.mesh3d-dual-backend-pixels`：同一 MeshLit 场景在 WebGPU/WGSL 与 WebGL2/GLSL 变体
  离屏渲染，160×160 RGBA8 共 25,600 像素 `mismatchPixels:0` / `maxChannelDelta:0`，
  两后端 hash 均为 `77be7c916fa74929`，每帧 `drawCalls:2`。
- `advanced.mesh3d-front-face-and-depth`：中心像素 `[255,13,13,255]`，证明 GLSL 变体 flip clip.y
  后正面未被剔除，近处盒体覆盖地面。
- `advanced.builtin-dual-backend-pixels`：3 实例 × 6 索引四边形以非零
  `firstIndex=2 / baseVertex=4 / firstInstance=2` 绘制，顶点/索引/实例缓冲前均带前缀数据
  （前缀顶点在裁剪空间外、前缀实例 marker=1.0）；两后端逐像素一致，hash 均为
  `8b919e7f280adfe4`，`mismatchPixels:0`，蓝色通道实测 `64 / 128 / 191` 证明 instance-step
  属性缓冲按 `firstInstance` 偏移且未漏偏移。
- `advanced.builtin-instance-index` / `advanced.builtin-vertex-index`：三列绿色通道实测
  `0 / 128 / 255`，红色通道随 `vertex_index` 插值（列中心实测 `99 / 85 / 95`，均在 40–190），
  证明 builtin 契约（`vertex_index` 不含 `baseVertex`、`instance_index` 从 0 起）在真实驱动
  上成立；旧的「原生直接透传 baseVertex/firstInstance」实现会得到越界的红/绿通道而失败。
