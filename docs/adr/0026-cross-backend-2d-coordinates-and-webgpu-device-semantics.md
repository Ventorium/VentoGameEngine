# ADR-0026 — 2D 跨后端坐标与纹理行序约定、WebGPU 真实设备语义修正（writeTexture 行序 / writeBuffer 帧内 COW / 原生 BindGroup）

> 状态：已生效 ｜ 日期：2026-12-16
> 关联：[ADR-0022](0022-2d-camera-and-sprite-batch.md)（§2/§3 约定；本 ADR 落实其"WebGPU 纹理上传/坐标统一在 golden image 切片解决"）、[ADR-0024](0024-webgpu-context-boundary-and-probe.md)、[ADR-0025](0025-async-pixel-readback-and-screenshot.md)、[ADR-0019](0019-renderer-l0-draw-contract.md)
> 影响文档：[architecture/00-overview.md](../architecture/00-overview.md)、[architecture/07-graphics-abstraction.md](../architecture/07-graphics-abstraction.md)、[roadmap.md](../roadmap.md)、[README.md](../README.md)

## 背景

`tools/spikes/web-gpu-demo`（2026-12-16，本机 headless Chrome 159.0.8154.59 / Apple Metal 3）首次把 `WebGPUDevice`、`WebGPUScreenProvider`、`spriteBatchShaderFromWgsl`、`SpriteBatch`、`RenderGraph` 与 `readPixelsAsync` / `captureScreenshotAsync` 接到真实 WebGPU 上，并在同一页面并行运行真实 WebGL2 参考渲染做逐像素 golden 对比。真实驱动/浏览器暴露了以下在 fake WebGPU 证据（等级 1）中不可能发现的问题：

1. **NDC Y 约定**：WebGPU 原生 NDC `y=+1` 是屏幕顶部；naga 31.0.1 生成的 GLSL ES 3.00 会把 `gl_Position.y` 取反（`ADJUST_COORDINATE_SPACE`），因此同一份 WGSL 源在 WebGL2 上以 `clip.y=-1` 为顶部显示正确，在原生 WebGPU 上几何会上下翻转。
2. **RenderTarget colorTexture 的 V 原点**：WebGL2 FBO 纹理 `v=1` 是画面顶部；WebGPU 渲染目标物理 `v=0` 是画面顶部。上传纹理按 `v` 坐标采样在两个后端一致，但采样 `RenderTarget.colorTexture` 时 `v` 方向相反，多 Pass 场景会上下颠倒。
3. **BindGroup 资源形状**：G4b-1 构造 `createBindGroup` 时把引擎包装的 `{ buffer }` / `{ sampler }` / `{ textureView }` 记录对象直接传给原生 `createBindGroup`；真实 WebGPU 要求原生 `GPUBuffer` / `GPUSampler` / `GPUTextureView`。fake 设备不校验形状，真实设备抛出 validation error。
4. **`queue.writeBuffer` 队列时间线**：WebGPU `queue.writeBuffer` 是队列时间线操作，不属于某个 render pass；同一帧内 `SpriteBatch` 多次写 UBO/顶点缓冲（每批更新）时，所有写入都会先于同帧 render pass 执行，结果所有 draw 看到最后一次写入（四张不同纹理的 Sprite 全变成最后一张纹理的 checker）。WebGL2 的 `bufferSubData` 在命令流中按 draw 顺序生效，语义不同。
5. **屏幕交换链回读时序**：真实 WebGPU 上 `readPixelsAsync(screenTarget)` 在 `submit()` 后、`present()` 前读到的帧与离屏目标一致；`present()` 之后 provider `getCurrentTexture()` 返回新的/空白纹理（实测 57,600 像素不同）。`captureScreenshotAsync` 的屏幕目标回读同样受此时序约束。
6. **Mipmap 生成缺口**：G4b-1 对 `mipmaps:true` 只分配层数，不生成 mip 链（`nonPowerOfTwoMipmap` 能力声明与实际行为不一致），需内部 blit WGSL 着色器；本轮先准备资产与生成模块（见 §6），资源层集成留下一切片。

## 决策

### 1. 引擎逻辑约定（跨后端不变）

- 2D 世界坐标 `x` 向右、`y` 向下；屏幕/目标/viewport/scissor/`readPixels` 原点左上。
- 相机投影 `getViewProjectionMatrix()` 保持 ADR-0022 定义：`clip.x = 2*screenX/W - 1`、`clip.y = 2*screenY/H - 1`（屏幕顶部 `clip.y=-1`）、`clip.w=1`、`clip.z=0`；GLSL ES 3.00 由 naga 做 Y 翻转/Z 调整，仍为此约定。
- 引擎 UV 约定 `v` 向上：`uvRect` 的 `v0` 为底边、`v1` 为顶边；Sprite 四边形 `TL=(u0,v1)`、`TR=(u1,v1)`、`BR=(u1,v0)`、`BL=(u0,v0)`；`uvRect` 与 Sprite 描述始终使用引擎 UV 空间，调用方不因后端改变。
- `writeTexture` 数据行约定：**第 0 行对应 `v=0`**（与 WebGL2 `texSubImage2D` 物理布局一致）；上传 top-down 图像时由调用方按需 `reverseRows`（现有 `examples/web-2d-demo` 已如此）。`writeTexture` 的 `mipLevel/origin/bytesPerRow` 校验与 `resolveTextureWriteLayout` 不变。

### 2. 着色器变体约定（不按后端名分支）

差异显式绑定在 `SpriteBatchShader.language`（着色器语言/变体）上，渲染器只依据着色器语言做数据适配，不读取 `device.backend`：

- **`'glsl-es-300'`（WebGL2，naga 构建期产物）**：保持原有行为——UBO 写入相机原始矩阵（naga 负责 `gl_Position.y` 翻转与 Z 映射）；顶点 UV 保持 `(u0,v1)/(u1,v1)/(u1,v0)/(u0,v0)`；纹理数据按 GL 物理布局上传。
- **`'wgsl'`（原生 WebGPU）**：
  - `SpriteBatch` 写入 UBO 前对 view-projection 矩阵的 `clip.y` 行取反（列主序 `m[1]`、`m[5]`、`m[9]`、`m[13]`），等价 naga 的 Y 翻转，使世界顶部落到 WebGPU 屏幕顶部；返回新数组，不修改相机矩阵。
  - `SpriteBatch` 写顶点 UV 时应用 `v' = 1 - v`（`topV = 1 - v1`、`bottomV = 1 - v0`），与 WebGPU 后端 `writeTexture` 行序归一化配套：上传纹理与 `RenderTarget.colorTexture` 在 WGSL 变体下采样结果与 GLSL 变体逐像素一致。
  - `computeSpriteQuad` / 公开的 `Sprite` 语义仍使用引擎 UV（保持 `'gl'` 约定输出），WGSL 适配只在 `SpriteBatch` 内部 GPU 数据路径；`spriteBatchShaderFromWgsl` 默认入口点 `vs_main`/`fs_main`。
  - 未采用"改 naga WriterFlags 去掉 Y 翻转"的方案：那会同时改变 Z 映射与所有既有 GLSL 资产/测试；将差异封装在着色器变体 + 后端上传归一化内，对 WebGL2 已验证路径零改动。

### 3. WebGPU `writeTexture` 行序归一化

`WebGPUResources.writeTexture` 在把数据写入 `queue.writeTexture` 前，对**写入区域**做行序翻转（保留 `bytesPerRow` 行间距与 padding，末尾行按实际行宽），并把目标 `origin.y` 镜像为 `mipHeight - (originY + height)`，使引擎"数据第 0 行 = v=0"的语义落到 WebGPU 物理纹理布局上。`mipmaps:true` 的完整 mip0 上传仍只写 mip0；mip 链生成见 §6。该归一化仅影响 WebGPU 后端的物理行布局，不改变 `writeTexture` API 契约、行宽/对齐校验与 `resolveTextureWriteLayout` 结果。**已知限制**：帧内 `writeTexture` 的写时复制尚未实现（见 §5）。

### 4. WebGPU BindGroup 使用原生资源句柄

`WebGPUResources.createBindGroup` 解析引擎句柄后，把原生 `WebGPUBuffer` / `WebGPUSampler` / `WebGPUTextureView` 传给设备 `createBindGroup`（`WebGPUBindingResource` 类型更新）；校验（归属、范围、uniform/storage offset 对齐、存活）仍在引擎层完成。draw-time 解析在目标 resize 后按原 layout/entries 用当前原生视图/缓冲重建 native bind group（G4b-2a 规则不变）。

### 5. WebGPU `writeBuffer` 帧作用域写时复制（COW）

- `WebGPUDevice.beginFrame` 开启资源层写入跟踪；`submit` / `abortFrame` 结束跟踪并释放被替换的旧原生 Buffer。
- 帧内当某 Buffer 已被当前帧提交的绘制/绑定引用后再次 `writeBuffer`：分配新的原生 Buffer（同大小/同 usage），把最新 CPU shadow 数据全量上传，更新资源记录的原生句柄（后续 draw/BindGroup 解析使用新句柄），旧原生 Buffer 退出并被记录待销毁；同一帧后续 draw 看到新数据，先前已记录的 draw 仍指向旧原生 Buffer（提交时仍在生命周期内），从而复现 WebGL2 命令流语义。
- 帧内未使用过的 Buffer 写入仍走 `queue.writeBuffer`（无需复制）；写入失败/大小变化按既有错误处理并回滚跟踪状态；`abortFrame` 同样回收被替换的原生 Buffer；帧外 `writeBuffer` 直接写入当前原生 Buffer。
- **代价与限制**：帧内 COW 保留 CPU shadow 副本并按需分配额外原生 Buffer（帧结束回收）；**`writeTexture` 帧内 COW 尚未实现**（同一帧内对同一纹理多次 `writeTexture` 后 draw 仍受队列时间线影响），文档/README 明示；需在后续切片补齐或避免同帧重复写纹理。

### 6. Mipmap 生成资产（准备，未集成）

- 新增 `assets/shaders/mipmap-blit.wgsl`（WGSL 唯一来源；`vs_main`/`fs_main`；`@builtin(vertex_index)` 全屏三角形；绑定 `@group(0) @binding(0)` 源纹理、`@binding(1)` 采样器；`textureSampleLevel(..., 0.0)`；UV 公式保证源/目标 texel 对应、不镜像不翻转；推导见资产注释）。
- 生成模块 `packages/graphics/src/webgpu/mipmap-blit-wgsl.ts`（`MIPMAP_BLIT_WGSL`，由 `bun run tools/build-engine-shaders.ts --emit-mipmap-blit-module` 从资产生成；`tests/mipmap-blit-wgsl.test.ts` 验证逐字节同步、naga 31.0.1 编译通过、静态边界）。naga 构建链已将 `mipmap-blit.wgsl` 编译生成 GLSL/meta（构建产物验证；运行时仅 WebGPU 使用 WGSL）。
- 2026-12-16：**mipmap 生成已接入 `WebGPUResources.writeTexture`**（见 `packages/graphics/src/webgpu/mipmap-blit.ts`、`tests/webgpu-mipmaps.test.ts` 32 项）：`mipmaps:true` 原生 usage 自动附加 `RENDER_ATTACHMENT | TEXTURE_BINDING`；完整 mip0 上传后懒创建/缓存 blit pipeline（按格式缓存）、每级单层 view/bind group、独立 command encoder 多 render pass `draw(3,1,0,0)`、一次 finish+submit；失败包装 `INTERNAL` 保留 stage/cause 且不缓存失败对象；子区域/非 mip0/`mipmaps:false` 不触发生成；`web-gpu-demo` 真实 headless Chrome raw mipmap 验证（4×4 RGBA8、mipLevelCount 3）mip1 四像素 `[32,0,0,255]/[96,64,0,255]/[160,128,64,255]/[224,192,128,255]`、mip2 `[128,96,48,255]` 全部 0 误差、不镜像、无 validation/uncaptured error（当时 checks 26/26；后续加入 3D/builtin 检查后当前为 31/31，golden hash 仍 `9551f4fcf4fb7280`）。真实驱动仅验证 RGBA8 raw 路径；R8/RG8/RGBA16F 与真实引擎采样链路由 fake 覆盖；`writeTexture` 帧内 COW 仍未实现。

### 7. 屏幕目标回读时序（真实 WebGPU 实测）

- 真实 WebGPU 上 `readPixelsAsync(screenTarget)` 在 `submit()` 之后、`present()` 之前有效且与离屏目标一致；`present()` 之后 `WebGPUScreenProvider.getCurrentTexture()` 返回新的/空白交换链纹理，屏幕目标回读不再代表刚呈现的帧。`captureScreenshotAsync` 的屏幕目标路径继承同一时序约束；需要截图已呈现画布的调用方应在 `present` 前读回，或使用平台画布捕获（浏览器 `canvas.toDataURL` / 小游戏 `canvasToTempFilePath` 等上层接口）。
- 屏幕目标仍不拥有纹理、`resize()` 由 provider 控制；`readPixelsAsync` 不触发 `beginFrame/submit/present`；打开帧期间仍 `INVALID_STATE`。

## 理由

- 保持 WebGL2 已验证路径（22 项+27/27 真实 Demo）零回归，同时让原生 WebGPU 以真实驱动语义运行。
- 把 NDC/UV 差异绑定在着色器语言变体上，保持渲染器不按后端名分支；把纹理物理行序差异封装在 WebGPU 资源层，API 逻辑约定（v 向上、row0=v0）跨后端统一。
- BindGroup 原生句柄与写时复制是真实 WebGPU 驱动/队列语义的必需修正，否则真实 Demo 无法通过或不正确。

## 后果

### 正面

- `tools/spikes/web-gpu-demo` 在真实 headless Chrome 159（Apple Metal）上当前通过 **31/31 checks**（初版 23/23；后续加入 mipmap 与 3D/builtin 检查）；WebGL2 与 WebGPU 逐像素对比（`compareRgbaImages`，`tolerance: 0`）：`rt-a-scene.webgpu-vs-webgl2` 与多 Pass `rt-b-sampled.webgpu-vs-webgl2` 均 `passed:true`、`mismatchPixels:0`、`maxChannelDelta:0`，hash `9551f4fcf4fb7280`；同页 WebGL2 既有 Demo 回归 27/27；`captureScreenshotAsync` PNG 与离屏像素 0 差异；`canvas.toDataURL` 与渲染结果 0 差异；无 uncaptured/GL 错误。证据等级 2（本机 headless 浏览器），不等于微信/Android/iOS/真机。
- 跨后端约定有可复现的单测与用例（`tests/renderer-2d-sprite-batch-wgsl.test.ts`、`tests/webgpu-*.test.ts`、`tests/web-gpu-demo-spike.test.ts`）。

### 负面 / 约束

- `SpriteBatch` WGSL/GLSL 两套内部数据适配增大渲染器实现复杂度；新增着色器语言时必须显式声明其坐标/纹理约定，不能默认沿用。
- WebGPU `writeBuffer` 帧内 COW 增加内存与原生 Buffer 分配；`writeTexture` 帧内 COW 未实现（需后续补齐）。
- WebGPU 屏幕回读受 present 时序限制（见 §7）。
- 真实 WebGPU 证据仅覆盖本机 macOS Chrome 159 Apple Metal；微信小游戏 WebGPU（仅 Android，无 `popErrorScope`/MRT/异步管线编译等限制）、Android WebView、iOS Safari、真机仍未验证。
- mipmap 生成已接入资源层并在真实 Chrome 验证 RGBA8 raw 路径；R8/RG8/RGBA16F mipmap 渲染与真实引擎采样链路未在真实驱动端到端验证；MSAA/MRT/storage/compute/device lost 事件仍待后续切片。

## 实现状态

- 2026-12-16：已落地 `SpriteBatch` WGSL 约定适配（UBO clip.y 行取反 + 顶点 `v'=1-v`）、WebGPU `writeTexture` 行序归一化（区域翻转 + origin.y 镜像）、原生 BindGroup 资源句柄、`writeBuffer` 帧内 COW（`beginWriteTracking`/`endWriteTracking`）、`WebGPUDevice` 帧生命周期接入；`examples/web-gpu-demo` + `tools/spikes/web-gpu-demo`（真实 WebGPU + WebGL2 双后端对比）与 `tests/web-gpu-demo-spike.test.ts` 27 项；`tests/mipmap-blit-wgsl.test.ts` 9 项；实际验证：`bun run tools/spikes/web-gpu-demo/run.ts` exit 0 / 23 checks / golden 0 mismatch；`web-2d-demo` 27/27；`webgpu-feasibility` 38/38；全量 `bun test` 1481 passed / 0 failed（81 文件），`bun run typecheck` 通过。
