# tools/spikes/web-gpu-demo

真实浏览器 **WebGPU 2D Demo + WebGL2 参考后端逐像素 golden 对齐**的无依赖 CDP 驱动（P1 切片）。
它加载 [`examples/web-gpu-demo`](../../../examples/web-gpu-demo) 页面，在真实 headless Chrome
里跑真实 `GPUDevice` + 真实 WebGL2，并输出可机读的 JSON 报告。

- **证据等级 2**：本机 headless Chrome 的真实 WebGPU + 真实 WebGL2；
- **不是**微信小游戏 WebGPU、Android WebView、iOS 或真机证据；也不是性能结论。

零第三方 npm 依赖：仅 Bun / Node 内置模块、Bun 内置 WebSocket / fetch 与 Bun.serve。

## 文件

| 文件 | 职责 |
|---|---|
| `run.ts` | CDP 驱动：构建着色器产物 → Bun.build 打成浏览器 bundle → 本地 HTTP 服务 → 启动 headless Chrome → 收集控制台 / 异常 → 等待并校验 `window.__VENTO_WEB_GPU_DEMO_RESULT__` → 生成报告 / JSON / 清理 |
| `check-json.ts` | 纯函数校验器 `validateWebGPU2DDemoResult` / `validateWebGPU2DDemoReport`；`import.meta.main` 自检时 spawn `run.ts --json`，校验 stdout 恰好一个 JSON 对象且 ok / exitCode 与子进程退出码一致 |
| `README.md` | 本文件 |

## 用法

```bash
bun run tools/spikes/web-gpu-demo/run.ts \
  [--json] [--out <file>] [--headless=true|false] [--keep-temp] [--help]

# 例：JSON 报告落盘（P1 验收命令）
bun run tools/spikes/web-gpu-demo/run.ts --json --out /tmp/web-gpu-demo-report.json

# 只做 --json 契约自检（会实际跑一次驱动）
bun run tools/spikes/web-gpu-demo/check-json.ts
```

| 选项 / 环境变量 | 说明 |
|---|---|
| `--json` | stdout **只输出一个 JSON 对象**；人类可读摘要与页面 console / 异常尾部写到 stderr（`--out` 仍写入完整报告） |
| `--out <file>` / `--out=<file>` | 把 JSON 报告写到文件（目录不存在会创建），成功/失败都会写（参数解析失败除外） |
| `--headless=true\|false` | 默认 `true`（`--headless=new`）；`false` 时有头启动（用于人工观察 / 调试） |
| `--keep-temp` | 保留临时目录（打包后的 `main.js` / `index.html`、shader 产物、Chrome profile）；报告顶层 `tempDir` 写出路径 |
| `--help` / `-h` | 打印帮助并退出 0（优先于其他选项与 `--json`） |
| `CHROME_PATH` | 指定 Chrome / Chromium 可执行文件；必须存在，否则报错（候选路径查找仍会给出列表） |
| `CHROME_FLAGS` | 追加空白分隔的 Chrome flags，例如 `CHROME_FLAGS="--use-angle=metal"` |

退出码：`0` = 页面 `ok: true` 且所有 checks 通过；`1` = 参数 / 构建 / 浏览器 / 页面 / check /
清理 / 写报告失败；`130` = SIGINT；`143` = SIGTERM（收到信号会先清理 Chrome、本地 server、
临时目录，再以对应码退出）。

### 前提条件

- Bun；
- 可执行 Chromium / Chrome（macOS / Linux / Windows 常见路径、Playwright 缓存或 `CHROME_PATH`；
  需要支持真实 WebGPU，本机验证版本为 Chrome `159.0.8154.59`）；
- `cargo` 与 `tools/shader-compiler`（`buildEngineShaders` 会把 `sprite-batch` 的 GLSL / meta
  构建到**本次运行的临时目录**；驱动只读取这些 `sprite-batch.*` 产物与
  `assets/shaders/sprite-batch.wgsl`、`assets/shaders/mipmap-blit.wgsl`，不依赖已有
  `dist/shaders`）；
- 不需要安装任何 npm 依赖，不修改仓库内其他产物。

## 驱动流程

1. 创建 `vento-web-gpu-demo-*` 临时目录，`mkdir shaders/`；
2. 调 `tools/build-engine-shaders.ts` 的 `buildEngineShaders({ outputDir: <temp>/shaders })`；
   校验 `sprite-batch.vertex.webgl2.glsl`、`sprite-batch.fragment.webgl2.glsl`、
   `sprite-batch.webgl2.meta.json` 存在且非空，读取 `assets/shaders/sprite-batch.wgsl` 与
   `assets/shaders/mipmap-blit.wgsl`，分别计算文本 bytes / hash；
3. `Bun.build({ entrypoints: ['examples/web-gpu-demo/main.ts'], target: 'browser', format: 'iife' })`，
   通过 `define` 注入 `__VENTO_SPRITE_SHADER__`（`{ meta, files }`）、`__VENTO_SPRITE_WGSL__`
   （WGSL 源文本）与 `__VENTO_MIPMAP_BLIT_WGSL__`（mipmap blit WGSL 源文本），把 `main.js`
   与 `index.html` 写入临时目录；
4. `Bun.serve({ hostname: '127.0.0.1', port: 0 })` 提供 `/` 与 `/main.js`（`cache-control: no-store`）；
5. 启动 Chrome：`--headless=new`（`--headless=false` 时省略）、`--enable-unsafe-webgpu`、
   `--remote-debugging-port=0`、`--user-data-dir=<temp>/profile`、`--no-first-run`、
   `--no-default-browser-check`、`--disable-background-networking`、`--disable-component-update`、
   `--disable-sync`、`--disable-extensions`、`--disable-default-apps`、`--mute-audio`、
   `--hide-scrollbars`、`--window-size=1000,700`（**不禁用 GPU**），再追加 `CHROME_FLAGS`；
6. 从 `<profile>/DevToolsActivePort` 读端口，`/json/list` 找页面 target，用 Bun 内置 WebSocket
   连 CDP（无需 ws 包）；
7. `Runtime.enable`，订阅 `Runtime.consoleAPICalled`（保留最后 120 行）与
   `Runtime.exceptionThrown`（保留最后 80 条），轮询 `window.__VENTO_WEB_GPU_DEMO_RESULT__`，
   直到 `validateWebGPU2DDemoResult` 通过（超时 60s）；
8. 清理：关 CDP、SIGTERM → 3s 后 SIGKILL 停 Chrome、停 server、删除临时目录（`--keep-temp`
   时保留）；
9. 生成报告，校验 WGSL hash 与页面报告一致（`diagnostics.wgslAssetHashMatch` 与
   `diagnostics.mipmapWgslAssetHashMatch`，任一不一致都令 `ok: false`），写 `--out`，
   输出摘要 / JSON，返回 `ok ? 0 : 1`（或信号退出码）。

## JSON 报告字段

顶层（`spike: "web-gpu-demo"`、`evidenceLevel: "headless-browser-webgpu"`）：

| 字段 | 说明 |
|---|---|
| `spike` | 固定 `"web-gpu-demo"` |
| `evidenceLevel` | 固定 `"headless-browser-webgpu"` |
| `ok` | 页面 ok 且所有 checks 通过、驱动无失败 |
| `exitCode` | 0 / 1（与进程退出码一致；`ok === (exitCode === 0)`） |
| `error?` | 失败时的错误文本（成功时缺省） |
| `browser?` | `{ path, version }`（`<exe> --version` 首行） |
| `chromeFlags?` | 实际传给 Chrome 的参数数组（含 `--user-data-dir` 临时路径） |
| `headless` | 是否 headless |
| `pageUrl?` | 本地页面 URL |
| `shaderArtifacts?` | `{ dir, files: [{ name, present, bytes }], allPresent, wgsl: { bytes, hash }, mipmapWgsl: { bytes, hash } }`（sprite-batch 三个构建产物 + 两份 WGSL 源） |
| `bundleBytes?` | 打包后 `main.js` 字节数 |
| `durationMs` | 驱动总耗时（ms） |
| `tempDir?` | 仅 `--keep-temp` 时的保留目录 |
| `adapter?` | 页面记录的 adapter / limits / canvas 配置（成功或页面执行到 adapter 时） |
| `checks?` | 与 `page.checks` 镜像的检查列表 |
| `pixels?` | 与 `page.pixels` 相同（命名像素采样、屏幕读回探针、WebGL2 屏幕 vs 离屏、hash） |
| `golden?` | 与 `page.golden` 相同（4 组 `compareRgbaImages` 对比、scenarios、hashes） |
| `screenshot?` | 与 `page.screenshot` 相同（`captureScreenshotAsync` PNG 与 `canvas.toDataURL` 校验） |
| `mipmap?` | 与 `page.mipmap` 相同（raw 真实设备 mipmap blit 的 WGSL / 管线 / mip 像素 / 回读 / validation） |
| `diagnostics` | `{ consoleLines: string[], exceptions: string[], page: <页面 diagnostics> | null, wgslAssetHashMatch?: boolean, mipmapWgslAssetHashMatch?: boolean }` |
| `page?` | 页面完整结果对象（`window.__VENTO_WEB_GPU_DEMO_RESULT__`） |

页面结果（`page`）：

- `ok`（boolean）、`error?`（string；`ok: false` 必有，`ok: true` 必无）；
- `checks[]`：每项 `{ id, group, pass, detail, expected, actual }`；`id` 非空且唯一，
  `group` / `detail` 非空，`expected` / `actual` 键必须存在；`ok: true` 要求全部 pass；
- 成功时必有对象：`adapter`、`shader`、`device`、`webgl2`、`frames`、`readback`、`pixels`、
  `golden`、`screenshot`、`mipmap`、`diagnostics`、`canvas`；
- `adapter`：`available: true`、`info`、`features[]`、`limits`、`preferredCanvasFormat`、
  `canvas: { width, height, context, format: 'rgba8unorm', alphaMode: 'opaque', usage, usageFlags }`；
- `shader`：`wgsl: { bytes (UTF-8), charLength, hash, entryPoints, language, sharedVertexFragmentSource, vertexBindings, fragmentBindings }`，
  `glsl: { vertexBytes, fragmentBytes, language, vertexEntryPoint, fragmentEntryPoint, vertexBindings, fragmentBindings, metaBytes, metaFiles }`，
  `mipmapWgsl: { source: 'assets/shaders/mipmap-blit.wgsl', define: '__VENTO_MIPMAP_BLIT_WGSL__', injected, bytes (UTF-8), charLength, hash, hasVertexEntryPoint, hasFragmentEntryPoint }`；
- `frames`：`webgpu` / `webgl2` 各自的 `passStats`（`scene-rt` / `sample-rt` / `screen`）与
  `graphReport { executed, skipped, degradations }`（3 个 Pass 按序执行）；
- `readback`：`webgpu { rtA, rtB, error, api: 'readPixelsAsync' }`、`webgl2 { rtA, rtB, screen, screenError, api: 'readPixels' }`，
  每个图像记录 `{ width: 320, height: 180, bytes: 230400, hash }`；
- `pixels`：`samples { webgpu, webgl2, tolerance: 1 }`、`screenReadbackProbe`、
  `webgl2ScreenVsRtA`、`hashes`；
- `golden`：`{ passed, dimensionsMatch, mismatchPixels, maxChannelDelta, tolerance, comparisons, scenarios, hashes }`；
  `comparisons` 含 `rt-a-scene.webgpu-vs-webgl2`、`rt-b-sampled.webgpu-vs-webgl2`、
  `rt-a-vs-rt-b.webgpu`、`rt-a-vs-rt-b.webgl2`（`compareRgbaImages` 完整结果 + `actualHash` /
  `expectedHash` / `hashesMatch`）；`scenarios` 含 `uploadedTextureSampling` /
  `renderTargetColorSampling` / `finalOffscreen`；`hashes` 含 `rtAEqual` / `rtBEqual` /
  `webgpuRtIdentity` / `webgl2RtIdentity`；
- `mipmap`：`wgsl`（同 `shader.mipmapWgsl`）、`texture { width: 4, height: 4, format: 'rgba8unorm', mipLevelCount: 3, usage: 23, usageFlags, sourceLayout: 'top-down-physical-raw' }`、
  `pipeline { shaderModule, bindGroupLayout, pipelineLayout, sampler, renderPipeline, texture, bindGroups: 2, renderPasses: 2, commandBuffersSubmitted: 2 }`、
  `passes[]`（mip 0→1、1→2，`drawVertices: 3`，目标 2×2 / 1×1）、
  `mip1 { width: 2, height: 2, order: ['top-left','top-right','bottom-left','bottom-right'], pixels[4], expected[4], matches, maxChannelDelta }`、
  `mip2 { width: 1, height: 1, pixel, expected, matches, maxChannelDelta }`、`noMirror`、
  `readback { bytesPerRow: 256, stagingBytes: 768, mapped, bytes }`、
  `validation { pushed, popped, error, popError }`、`error`（成功时为 `null`）；
- `screenshot`：`source: 'webgpu-offscreen-rtB'`、`bytes`、`width`、`height`、`pngSignatureOk`、
  `bitDepth`、`colorType`、`decodedPixelsMatch`、`decodedMismatchPixels`、`decodedMaxChannelDelta`、
  `canvasToDataURL { attempted, ok, bytes, width, height, pngSignatureOk, bitDepth, colorType, passed, mismatchPixels, maxChannelDelta, actualHash, expectedHash, hashesMatch }`；
- `diagnostics`：`uncapturedErrors[]`、`errorScope { pushed, popped, error, popError }`、
  `deviceLostBeforeCleanup`、`deviceLostBeforeRawDestroy`、`glErrors[]`、`cleanup { destroyErrors[],
  destroyedCount, webgpuBatchDisposed, webgl2BatchDisposed, webgpuBatchTotals, webgl2BatchTotals,
  rawDeviceDestroyed, canvasUnconfigured }`；
- `pixels.screenReadbackProbe`：`{ attempted, beforePresent, afterPresent, error? }`，每个 attempt
  记录 `{ attempted, ok, width, height, byteLength, hash, matchesOffscreen, mismatchPixels, maxChannelDelta }`
  或 `{ attempted, ok: false, error }`。

`check-json.ts` 的校验器对上述结构做严格非空 / 类型 / 一致性检查（`ok`、`exitCode`、失败必须
有 `error`、checks 唯一且镜像、golden 通过时 `mismatchPixels === 0` 且 `maxChannelDelta === 0`、
截图尺寸 / 解码一致、bundle / duration 类型、诊断空错误等）；负例由
`tests/web-gpu-demo-spike.test.ts` 覆盖。

## 检查项（26 项，`checks[]`）

| 组 | id | 验证内容 |
|---|---|---|
| environment | `env.navigator-gpu` | 真实浏览器 `navigator.gpu` 暴露 `requestAdapter` / `getPreferredCanvasFormat` |
| shader | `shader.injected-assets` | 注入的 WGSL 与构建期 GLSL/meta 来自资产；WGSL 单源、meta 恰一 vertex/fragment、无运行时转译；页面 WGSL hash 与驱动读取资产一致 |
| environment | `env.webgpu-device` | 真实 `GPUDevice` 通过 `WebGPUDeviceLike` 边界；`caps.shaderLanguage` 含 `wgsl`；`backend === 'webgpu'` 由设备报告 |
| environment | `env.webgl2-device` | 隐藏 canvas 创建 `WebGL2GraphicsDevice`，renderer/version 非空、context 未丢失 |
| scene | `scene.webgpu-graph-stats` | WebGPU RenderGraph 按 `scene-rt → sample-rt → screen` 执行，SpriteBatch stats 符合预期（7 sprites/4 batches/4 draws/28v/42i 等） |
| scene | `scene.webgl2-graph-stats` | WebGL2 使用同一套 RenderGraph / 场景代码与完全相同的 stats |
| readback | `readback.webgpu-async` | `readPixelsAsync(rtA/rtB)` 返回 320×180 top-down RGBA8，长度 230,400 字节 |
| readback | `readback.webgl2-sync` | WebGL2 同步 `readPixels(rtA/rtB)` 返回同尺寸同长度图像 |
| screenshot | `screenshot.webgpu-png` | `captureScreenshotAsync(device, { target: rtB, format: 'png' })` 产出合法 PNG（320×180、8-bit RGBA），解码像素与 `readPixelsAsync(rtB)` 0 mismatch |
| screenshot | `screenshot.canvas-presentation` | 第 2 帧呈现后 `canvas.toDataURL('image/png')` 解码像素与 `readPixelsAsync(rtA)` 0 mismatch |
| pixels | `pixels.webgpu-samples` | WebGPU 离屏 rtA 的背景 / 四象限 / tint / 旋转 / uvRect / alpha blend 命名采样匹配期望（±1，实际 0 误差） |
| pixels | `pixels.webgl2-samples` | WebGL2 参考在同一组命名采样上匹配期望（±1） |
| golden | `golden.rt-scene-webgpu-vs-webgl2` | `compareRgbaImages(webgpu rtA, webgl2 rtA, { tolerance: 0 })`：上传纹理 / tint / 旋转 / uvRect / alpha / clear 全画面逐字节相等 |
| golden | `golden.rt-sampled-webgpu-vs-webgl2` | `compareRgbaImages(webgpu rtB, webgl2 rtB, { tolerance: 0 })`：多 Pass 采样 RenderTarget `colorTexture` 逐字节相等 |
| golden | `golden.rt-sampling-identity` | 每个后端内部 `rtB`（全屏采样 `rtA.colorTexture`）与 `rtA` 逐字节相等（1:1 采样恒等） |
| golden | `golden.hashes` | 四张图像 `hashRgbaImage` 全部一致 / 跨后端一致；hash 相同且 0 mismatch |
| readback | `readback.screen-probe` | **观察项**：仅在 `submit` 后、`present` 前调用 `readPixelsAsync(screenTarget.id)`；`present` 后的读回显式记为 skipped（浏览器接管 swapchain 纹理，避免与合成竞态/validation error），离屏读回与 `canvas.toDataURL` 才是权威检查 |
| pixels | `pixels.webgl2-screen-vs-offscreen` | WebGL2 隐藏 canvas 屏幕目标 `readPixels` 与 `rtA` 逐字节相等（当屏幕读回可用时） |
| cleanup | `cleanup.resources` | 两个 batch dispose、显式 destroy 纹理/目标/屏幕目标、`rawDevice.destroy()`、`canvas.unconfigure()`，无 destroy 抛错、无 GL error |
| diagnostics | `diagnostics.uncaptured-errors` | 真实 `GPUDevice.addEventListener('uncapturederror')` 运行期间无错误 |
| diagnostics | `diagnostics.error-scope` | 真实设备 validation error scope push 一次、pop 一次且无 `GPUValidationError`（记录实际 pop 结果） |
| diagnostics | `diagnostics.device-lost` | `device.lost` 监听在清理前未观察到设备丢失 |
| diagnostics | `diagnostics.gl-errors` | WebGL2 `getError()` 在初始化 / 渲染 / 清理后排空 |
| shader | `shader.mipmap-blit-injected-asset` | `assets/shaders/mipmap-blit.wgsl` 经 `__VENTO_MIPMAP_BLIT_WGSL__` 注入；记录 bytes / FNV-1a hash / `vs_main` / `fs_main` 入口存在；驱动校验 `mipmapWgslAssetHashMatch` |
| mipmap | `mipmap-blit.raw-real-webgpu` | 真实 `GPUDevice` 创建 mipmap blit shader / layout / sampler / pipeline / 4×4×3 RGBA8 纹理 / 2 bind groups；2 个 RenderPass 共用同一 encoder，一次 submit 生成 + 一次 submit 读回拷贝；staging `bytesPerRow: 256` 映射成功；内层 validation scope 干净、无 uncaptured error |
| mipmap | `mipmap-blit.mip-pixels` | mip1 2×2 四像素等于 top-down 四象限色（不镜像，TL/TR/BL/BR 对应）；mip2 1×1 等于四象限平均（±1，本次实测 0）；raw 物理行序不走引擎 `writeTexture` 行翻转 |

> 原有 23 项检查的语义、golden 像素与 hash 保持不变；新增 3 项 mipmap 检查追加在末尾。
> 页面 check 的 `expected` / `actual` 都写入报告，失败时可直接看差异；驱动另有 WGSL 资产 hash
> 一致性检查（`report.diagnostics.wgslAssetHashMatch` 与
> `report.diagnostics.mipmapWgslAssetHashMatch`，任一不一致会使 `ok: false`）。

## 2026-12-16 实际运行结果

命令：

```bash
bun run tools/spikes/web-gpu-demo/run.ts --json --out /tmp/web-gpu-demo-report.json
bun run tools/spikes/web-gpu-demo/check-json.ts
```

环境：macOS arm64，Bun 1.4.5，Chrome `Google Chrome 159.0.8154.59`（
`/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`），
`--headless=new --enable-unsafe-webgpu`。

驱动 / 页面结果：

- `ok: true`，`exitCode: 0`；页面 checks **31/31 pass**（原有 26 项 + 新增 5 项 3D/builtin）；
  2026-12-17 收窄 screen probe 后本机连续 3 次复跑均为 26/26（加入 3D/builtin 前）、退出码 0、失败项为空；
  同日加入 3D/builtin 套件后本机复跑 31/31、退出码 0、失败项为空；
  随后 builtin 探针强化为非零 `firstIndex=2 / baseVertex=4 / firstInstance=2` + 带前缀顶点/实例/索引缓冲
  （两后端 hash `8b919e7f280adfe4`，红/绿/蓝通道 `99/85/95`、`0/128/255`、`64/128/191`），复跑仍 31/31、退出码 0；
- adapter：`{ vendor: "apple", architecture: "metal-3", device: "", description: "",
  isFallbackAdapter: false }`；`preferredCanvasFormat: "bgra8unorm"`；显式
  `configure({ format: "rgba8unorm", alphaMode: "opaque", usage: 17 })` 成功；
  limits 含 `maxTextureDimension2D: 16384`、`maxBindGroups: 4`、`maxColorAttachments: 8`、
  `minUniformBufferOffsetAlignment: 256`、`maxBufferSize: 4294967292`（页面报告原始值）；
  features 含 `core-features-and-limits` 等 27 项（完整列表见报告 `adapter.features`）；
- WebGL2：`WebKit WebGL` / `WebGL 2.0 (OpenGL ES 3.0 Chromium)`；
- shader 产物：`sprite-batch.vertex.webgl2.glsl` 1096 bytes、`sprite-batch.fragment.webgl2.glsl`
  630 bytes、`sprite-batch.webgl2.meta.json` 850 bytes、`sprite-batch.wgsl` 1319 bytes、
  `mipmap-blit.wgsl` 4186 bytes；WGSL hash `01d80a64`（驱动与页面一致，
  `wgslAssetHashMatch: true`）；mipmap WGSL hash `d7223e94`（驱动与页面一致，
  `mipmapWgslAssetHashMatch: true`）；页面 `shader.wgsl.bytes: 1319`（UTF-8）/
  `charLength: 1121`，`shader.mipmapWgsl.bytes: 4186`（UTF-8）/ `charLength: 2878`；
- bundle：`main.js` 437,938 bytes（Bun.build，未压缩）；`durationMs` 约 2.3–5.6 s
  （取决于 cargo 增量构建与机器负载）；
- Golden（`compareRgbaImages` tolerance 0）：
  - `rt-a-scene.webgpu-vs-webgl2`：`passed: true`，`mismatchPixels: 0`，`maxChannelDelta: 0`，
    `dimensionsMatch: true`，`actualHash === expectedHash === "9551f4fcf4fb7280"`；
  - `rt-b-sampled.webgpu-vs-webgl2`：同上（0 mismatch / delta 0 / hash `9551f4fcf4fb7280`）；
  - `rt-a-vs-rt-b.webgpu` / `rt-a-vs-rt-b.webgl2`：均 0 mismatch / delta 0；
  - 四张图像（WebGPU rtA/rtB、WebGL2 rtA/rtB）hash 全部 `9551f4fcf4fb7280`
    （57,600 像素 / 230,400 字节）；
- 命名像素采样：两后端 21 个采样全部落在期望 ±1 内（实际值即期望值，如背景
  `[51,102,153,255]`、tint 左下 `[0,64,0,255]`、右下 `[255,64,255,255]`、旋转四角
  `[0,255,0,255]` / `[0,0,255,255]` / `[255,255,255,255]` / `[255,0,0,255]`、uvRect
  `[0,0,255,255]` / `[255,255,255,255]`、alpha blend `[102,140,115,255]`）；
- `readback`：WebGPU `rtA` / `rtB` 与 WebGL2 `rtA` / `rtB` / `screen` 均为 320×180、230,400 字节、
  hash `9551f4fcf4fb7280`；
- `screenshot`：`captureScreenshotAsync` PNG 230,663 bytes（PNG IHDR 320×180、bitDepth 8、
  colorType 6），解码像素与 WebGPU rtB 0 mismatch；`canvas.toDataURL` PNG 约 2.1–2.2 KB，
  解码像素与 rtA 0 mismatch（hash `9551f4fcf4fb7280`）；
- `screenReadbackProbe`：`beforePresent`（submit 后、present 前）可读且 hash `9551f4fcf4fb7280`
  （与离屏一致）；`afterPresent` 可读但 hash `447a682c1fda3e80`（57,600 像素不同，maxDelta 255）——
  present 后 provider 的当前纹理不再是刚呈现帧缓冲（引擎 `submit` / `present` 会清空屏幕纹理
  缓存），因此屏幕读回只在 submit 后、present 前（或读离屏目标）代表该帧内容；
- raw mipmap blit 真实设备验证：
  - 纹理 4×4 RGBA8、`mipLevelCount: 3`、usage 23（`RENDER_ATTACHMENT | TEXTURE_BINDING |
    COPY_SRC | COPY_DST`）；raw `queue.writeTexture` 使用 top-down 物理行序上传四象限纯色
    `[32,0,0,255]` / `[96,64,0,255]` / `[160,128,64,255]` / `[224,192,128,255]`；
  - 真实设备创建 shader module / bind group layout / pipeline layout / linear+clamp 采样器 /
    `rgba8unorm` render pipeline / 2 bind groups；2 个 RenderPass 在同一 encoder 中绘制，
    `commandBuffersSubmitted: 2`（生成 + 读回拷贝）；
  - `copyTextureToBuffer` 读回（`bytesPerRow: 256`、staging 768 字节映射成功）：
    mip1 2×2 像素按 top-left / top-right / bottom-left / bottom-right 顺序为
    `[32,0,0,255]` / `[96,64,0,255]` / `[160,128,64,255]` / `[224,192,128,255]`（与期望
    完全一致，`maxChannelDelta: 0`，`noMirror: true`）；mip2 1×1 为 `[128,96,48,255]`
    （四象限精确平均，`maxChannelDelta: 0`）；
  - 内层 validation error scope `pushed: true, popped: true, error: null, popError: null`，
    `uncapturedErrors: []`；
- `glErrors: []`、`uncapturedErrors: []`、`errorScope { pushed: true, popped: true, error: null,
  popError: null }`、`deviceLostBeforeCleanup: null`；清理 12 个显式资源无错误，
  `rawDeviceDestroyed: true`、`canvasUnconfigured: true`。

`check-json.ts` 自检输出：`json ok (ok=true, exit=0)`，退出码 0。

## 结论与 ADR 输入：坐标 / 纹理 / 写入约定修复

真实 GPU 运行不是“直接把 fake 接到真设备”就通过，而是暴露并修复了 4 个引擎边界问题
（均落在 `packages/graphics/src/webgpu/**` 与 `packages/renderer-2d/**`；建议主 Agent 写入
ADR-0026 并同步 ADR-0022 / 07-graphics-abstraction 文档）：

1. **WGSL 变体的裁剪空间 Y 与纹理 UV（`SpriteBatch`）**：
   - `OrthographicCamera2D.getViewProjectionMatrix()` 输出 clip.y = 2·screenY/H − 1（屏幕顶部
     y=0 → clip.y=−1）；构建期 naga 生成的 GLSL 顶点着色器自带 Y 翻转，GLSL 路径原样使用矩阵；
     WGSL 变体没有该翻转，因此 `SpriteBatch` 对 `shader.language === 'wgsl'` 在 UBO 中把矩阵
     索引 1/5/9/13 取负；GLSL 路径（含 `spriteBatchShaderFromGenerated` / 默认）不变。
   - 引擎 Sprite UV 约定 v 向上（左上 `(u0,v1)`、右下 `(u1,v0)`）；WGSL `textureSample` 的 v=0
     在物理顶部，因此 WGSL 变体写顶点 UV 时取 `v' = 1 − v`；GLSL 路径与公开
     `computeSpriteQuad()` 不变。
   - 已由 `tests/renderer-2d-sprite-batch-wgsl.test.ts`（fake WebGPU）锁定 UBO / 顶点数据。
2. **`writeTexture` 行序 + origin 镜像（WebGPU 资源层）**：
   - 引擎 `writeTexture` 数据第 0 行 = v=0（WebGL2 布局），两个后端上传同一份字节；
   - WebGPU 上传前按写入区域翻转行序（保留 `bytesPerRow` 行填充），目标 `origin.y` 镜像为
     `mipHeight − (originY + height)`；布局校验 / `byteLength` 契约不变；
   - 已由 `tests/webgpu-resources.test.ts` 锁定（含子区域 / 行填充 / 单行）。
3. **BindGroup 条目传原生句柄（WebGPU 资源层）**：
   - 真实 `GPUDevice.createBindGroup` 只接受原生 `GPUTextureView` / `GPUSampler` /
     `GPUBufferBinding`；旧实现把 `{ textureView }` / `{ sampler }` 包装对象传进去，fake 测试
     发现不了，真实 Chrome 会校验失败（或绑定错误）。现改为 `WebGPUBindingResource =
     WebGPUBufferBinding | WebGPUSampler | WebGPUTextureView`，资源层直接透传原生句柄；
     fake 夹具测试已同步。
4. **帧内 `writeBuffer` 的队列时间线（WebGPU 资源层 + 设备层）**：
   - 现象：第一次真实运行 golden 全部大偏差（WebGPU rtA 变成整屏最后一块全屏 quad 的贴图），
     但 sampler / bind group / pass 附件 / `writeTexture` 目标标签均正确；
   - 根因：WebGPU `queue.writeBuffer` 是**队列时间线操作**，全部先于同帧 `queue.submit` 的命令
     缓冲执行；SpriteBatch 在同一帧内对同一 vertex buffer 多次写（多个 run）并写 UBO，导致
     所有 draw 都读取最后一次写入的顶点数据（真实浏览器中整个场景变成 screen pass 的全屏
     quad 采样 rtB，而 rtB 又采样到同样被覆盖的 rtA）；WebGL2 `bufferSubData` 按命令流顺序
     生效所以参考实现正确；
   - 修复：`WebGPUResources` 在 `beginWriteTracking()`（`WebGPUDevice.beginFrame` 调用）到
     `endWriteTracking()`（`submit` 成功 / `abortFrame`）期间跟踪已被 draw 引用的 Buffer
     （`getBufferInfo` / `resolveBindGroupForDraw` 标记）；对已引用 Buffer 的再次 `writeBuffer`
     执行写时复制：用 CPU 影子副本（旧内容 + 新数据，尺寸按 4 字节对齐）创建新原生 Buffer 并
     `queue.writeBuffer` 完整上传，替换资源记录的原生句柄；先前编码的 draw 保留旧原生 Buffer，
     后续 draw 通过 `getBufferInfo` / `resolveBindGroupForDraw` 取到新原生；旧原生在帧结束后
     释放。未打开帧 / 未被引用的 Buffer / 0 长度写入保持直接 `queue.writeBuffer`（既有调用与
     测试不变）；上传失败回滚并销毁新 Buffer（INTERNAL 包装）；`writeTexture` 在打开帧内的
     同类问题尚未实现写时复制（已知限制）。
   - 已由 `tests/webgpu-resources.test.ts`（3 项：COW、不触发场景、失败回滚）与
     `tests/webgpu-draw.test.ts`（同 Pass 两 draw 绑定不同原生 Buffer、submit 后释放旧原生）锁定；
     真实 GPU 上四张图像 hash 全部 `9551f4fcf4fb7280`。

其他实际观察：

- `getPreferredCanvasFormat()` 返回 `bgra8unorm`，显式 `configure rgba8unorm` 可用，管道
  target `RGBA8` 映射 `rgba8unorm` 后像素通道正确（未验证 BGRA8 管线路径）；
- `readPixelsAsync(screen)` 在 submit 后、present 前与刚提交内容一致；present 后引擎清空
  `screenFrameTexture` 缓存，浏览器接管 swapchain 纹理。早期版本在 present 后再读一次曾出现
  一次 `GPUValidationError` + `canvas-presentation` 全画面不一致的独立复核结果，因此现在只记录
  after-present 为 skipped，不再读取该纹理；`canvas.toDataURL` 在重新渲染一帧后单独验证呈现结果。
- 真实设备支持 `pushErrorScope/popErrorScope`，但引擎 `caps.errorScope` 仍按 L0 profile 报告
  false（页面直接使用原生设备做错误作用域）；
- `captureScreenshotAsync` 的 PNG 编码器输出 230,663 bytes（包含大量未压缩 deflate 数据），
  解码像素正确。

## 未覆盖范围 / 证据等级声明

本 spike 的证据等级是 **2（本机 headless Chrome 真实 WebGPU + WebGL2）**。历史记录中的
“31/31”（含新增 5 项 3D/builtin）是本机多次运行的通过结果，不是跨驱动或真机稳定性承诺；present 后读回探针已改成
skipped，需在后续多次重跑中确认。以下**未覆盖**，不能据此宣称通过：

- 微信小游戏 WebGPU（`wx.getGPU()`）：需微信 ≥ 8.0.79 / 基础库 ≥ 3.17.3 / Android ≥ 10.0，
  仅 Android；**无 MRT、无异步管线编译、无 `importExternalTexture`、无 `timestampWrites`、
  无 `popErrorScope`**；单 device；`requiredFeatures` / `requiredLimits` 当前无效；device 需先
  `context.configure` 后创建资源；同一 Canvas 不能同时用 `webgpu` 与 `webgl`；发布时关闭
  `uncapturederror` 回调。本 spike 的 `errorScope` / `device.lost` / `readPixelsAsync` /
  `captureScreenshotAsync` 路径不能直接假定微信可用。
- Android WebView、iOS、鸿蒙、真机 GPU / 驱动差异（Apple Metal 3 通过不代表其他驱动）；
- 其他浏览器（Firefox / Safari / 旧 Chromium）与有头模式（`--headless=false` 仅提供开关，未在
  本次验收中运行）；
- BGRA8 画布管线、MSAA resolve、MRT、storage buffer / storage texture、compute；
- 引擎资源层 mipmap 生成的端到端真实设备验证：真实 Chrome 只验证 raw `GPUDevice` 上的
  RGBA8 mipmap blit（WGSL / 管线 / mip1+mip2 像素 / 无镜像 / 无 validation error），
  `WebGPUResources` 的完整 mip0 `writeTexture` 触发、缓存、失败语义与 R8 / RG8 目标管线由
  `tests/webgpu-mipmaps.test.ts`（fake WebGPU，证据等级 1）覆盖；真实驱动上的 R8 / RG8
  mipmap 目标兼容性与引擎路径 mipmap 采样未验证；
- 性能结论（无 benchmark；`writeBuffer` 写时复制为正确性优先实现，未做环形 / 分块缓冲优化）；
- device lost 恢复、context restore、swapchain resize / DPR、字体 / 文本、图集等；
- `writeTexture` 在打开帧内的写时复制、跨帧并发写同一 Buffer 的极端时序；
- 大场景 / 多纹理压力、真实游戏帧循环与主循环集成。

## 复现与排查建议

- 失败时先看 `--json` 的 stderr 摘要（逐 check 输出 expected/actual）与
  `report.diagnostics.consoleLines / exceptions / page`；`--keep-temp` 可保留 `main.js`、
  `index.html`、shader 产物与 Chrome profile。
- `--headless=false` 可人工观察页面；`CHROME_PATH` 可指向指定 Chrome；`CHROME_FLAGS` 追加
  `--use-angle=metal` / `--enable-logging=stderr --v=1` 等排查。
- 修改 `assets/shaders/sprite-batch.wgsl` 后必须重新由 `buildEngineShaders` 生成 GLSL / meta
  （驱动每次都会重建到临时目录）；页面 WGSL hash 与驱动 `shaderArtifacts.wgsl.hash` 必须一致。
- 静态契约测试见 `tests/web-gpu-demo-spike.test.ts`（不启动 Chrome）：检查文件存在、无第三方
  依赖 / package.json、example / tools 中无手写 GLSL 字面量与运行时转译、无 `.backend ===`
  分支、驱动 flags / CLI / 清理、页面标记、README 证据等级与日期结果、校验器正负例。
