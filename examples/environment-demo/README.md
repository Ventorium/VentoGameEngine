# Environment Demo（P3 环境系统真实浏览器 Demo）

P3 验收切片的环境系统真实浏览器演示：同一张确定性程序化地图（320×180）在**真实 WebGPU** 与
**真实 WebGL2** 双后端上渲染，覆盖 `day-clear` / `night-clear` / `rain` / `fog` / `snow` 五个预设、
`day-clear → night-clear` 确定性过渡、空闲 120 帧 Profile 与截图校验。

## 证据等级（如实声明）

- **证据等级 2**（`level 2`）：本机 headless Chrome 真实 WebGPU + 真实 WebGL2。
- 实测日期：**2026-12-16**；平台：macOS arm64 / darwin；运行时：Bun 1.4.5；
  浏览器：**Google Chrome 159.0.8154.59**（`--headless=new --enable-unsafe-webgpu`）；
  WebGPU adapter：`apple` / `metal-3` / `isFallbackAdapter: false`；
  WebGL2：`WebKit WebGL` / `WebGL 2.0 (OpenGL ES 3.0 Chromium)`。
- **未验证**：WeChat 小游戏（微信 WebGPU 仅 Android 且限制 MRT / 异步管线编译 / `popErrorScope` 等）、
  Android WebView、iOS、真机、真实美术资产、真实音频、性能基线。模拟器 / 本机 headless Chrome
  通过 ≠ 真机通过，也不是性能数据。
- 本 Demo 的像素与 Profile 数据只代表**本机本次运行**；哈希跨运行确定，时间数字不构成基线。

## 目录结构

```
examples/environment-demo/
  index.html                              页面骨架（可见 WebGPU canvas + 隐藏 WebGL2 canvas）
  main.ts                                 浏览器 glue（由 spike driver 打包为 main.js，不提交产物）
  shaders/environment-surface.wgsl        地图地表 WGSL（WGSL 单一事实来源，构建期经 naga 生成 GLSL）
  README.md                               本文件
```

> 页面脚本与 GLSL 产物**不提交**：`tools/spikes/environment-demo/run.ts` 在临时目录里
> `Bun.build` 打包 `main.ts`（define 注入 6 个着色器资产）并构建 GLSL / meta，再启动 Chrome。
> 本切片没有修改根 `package.json` 脚本；请直接运行下列命令。

## 实现说明

### 页面与渲染管线

- `index.html`：320×180 可见 `#game-canvas`（WebGPU，`rgba8unorm` / `opaque`，
  usage `RENDER_ATTACHMENT | COPY_SRC`）；320×180 隐藏 `#webgl2-canvas`（`preserveDrawingBuffer: true`）。
- `main.ts`（tsconfig lib 是 ES2022、无 DOM）：通过 `globalThis` 结构化类型调用真实
  `navigator.gpu.requestAdapter/requestDevice`，把原生 `GPUDevice` 传入 DOM-free 的
  `WebGPUDevice` + `WebGPUScreenProvider` 边界；同时把隐藏 canvas 的真实 `webgl2` 上下文交给
  `WebGL2GraphicsDevice`。不按后端名在渲染器内分支——WebGPU 走 `wgsl` 着色器语言变体，
  WebGL2 走构建期 naga 生成的 `glsl-es-300` 产物。
- 每后端一个 `EnvironmentController` 共享源 + 一个 `EnvironmentUniformBuffer`
  （96 字节 / 24 floats，`uniformVersion` 驱动上传）。同一目标上通过 `RenderGraph` 顺序串行
  **三个 Pass**（`PassEncoder.setPipeline` 不允许同一 Pass 内切换不同 layout 的管线）：
  1. `environment-sky`：`EnvironmentSkyRenderer`，`clearColor: [0, 0, 0, 1]`，blend `none`；
  2. `environment-surface`：`EnvironmentSurfaceRenderer`（新增），load 方式，blend `alpha`；
     天空区域（`uv.y < 0.29`）输出 `vec4(0, 0, 0, 0)` 保留天空；
  3. `environment-weather`：`EnvironmentWeatherRenderer`，load 方式，blend `alpha`；
     无雨 / 雪 / 雾时 alpha 精确为 0。
  三个渲染器共享同一 `EnvironmentUniformBuffer`：每个 `uniformVersion` 只上传一次（首次渲染
  检查到版本变化后上传，后续 Pass `sync()` 返回 `false`）。
- 离屏目标：320×180 RGBA8；WebGPU 用 `readPixelsAsync`、WebGL2 用 `readPixels` 回读；
  `compareRgbaImages` / `hashRgbaImage` 来自 `@ventogame/graphics`。
  WebGPU 另外用同一三 Pass 图渲染可见 canvas（`WebGPUScreenProvider`）并用
  `canvas.toDataURL('image/png')` 截图，离屏截图用 `captureScreenshotAsync`。
- 页面暴露 `window.__ventoEnvironmentDemo`（`getState/run/renderAllPresets/finalize/getResult/dispose`）
  与 `window.__ventoEnvironmentDemoResult__` / `__ventoEnvironmentDemoError` 供 driver 轮询。

### 地图地表 WGSL（`shaders/environment-surface.wgsl`）

- 与 sky / weather 完全一致的 `EnvironmentUniforms` struct、`@group(0) @binding(0)` 绑定与
  全屏三角形（`@builtin(vertex_index)`，`draw(3, 1, 0, 0)`），无顶点缓冲、无纹理、无随机、
  不读 wall clock。
- 确定性 80×45 瓦片网格（320×180 下每格恰好 4×4 像素，像素中心落在 `0.125` 偏移，避免
  `floor/fract` 边界抖动）：草地棋盘、道路 / 路缘 / 车道线、水塘与波纹、三座带屋顶 / 烟囱 /
  门窗的房屋、六棵树（树冠随风偏移）、房屋投影（由 `sunDirection.x` 决定方向）。
- 全部环境字段参与调制：`sunDirection` / `sunColor` / `ambientColor` 驱动昼夜与方向光，
  `timeOfDay` 参与 daylight 混合（与 sky 公式一致），夜窗自发光（`1 - daylight`），
  `wetness` 压暗偏冷 + 高光，`fogDensity` 按距离混入 `fogColor`，`snowAmount` 去饱和并提亮积雪，
  `wind` 推动树冠。
- 顶点遵循 **ADR-0026** 规范：规范 WGSL 以 `clip.y = -1` 为屏幕顶部，顶点
  `uv.y = 0.5 + ndc.y * 0.5`；构建期 naga 生成的 GLSL ES 3.00 会把顶点 Y 轴取反，因此
  WebGL2 上 `uv.y = 0` 位于屏幕顶部；原生 WebGPU 不翻转，所以 driver 在构建期为 `wgsl`
  语言变体派生一份**仅取反全屏顶点 `clip_position.y`** 的 WGSL（`run.ts` 的
  `deriveWgslLanguageVariant`，恰好替换一处），保证两后端屏幕方向一致、同一张地图。
  这是真实浏览器首次运行暴露的竖直镜像问题的最小修复；规范 WGSL 文件仍是唯一事实来源，
  未手写 GLSL、未运行时转译、渲染器未按后端名分支。

### 预设与确定性

| 预设 | 时间 / 天气 / 光照 / 雾 | 关键派生 uniform（实测） | WebGPU & WebGL2 hash | 跨后端对比 |
|---|---|---|---|---|
| `day-clear` | 12:00 / clear 0 / bright-day / fog 0 | `sunColor.a=0.972`，`ambientColor.a=0.896` | `2c230211b246e7dd` | tolerance 0，mismatchPixels: 0，maxChannelDelta: 0 |
| `night-clear` | 22:00 / clear 0 / auto / fog 0 | `sunColor.a=0.08`，`ambientColor.a=0.26` | `b41ecbe57118bd0b` | tolerance 0，mismatchPixels: 0，maxChannelDelta: 0 |
| `rain` | 14:00 / rain 0.85 / overcast-soft / fog 0.15 | `wetness=0.85` | `9fbc49542e7fe855` | tolerance 0，mismatchPixels: 0，maxChannelDelta: 0 |
| `fog` | 09:00 / fog 0.65 / overcast-soft / fog 0.15 | `fogDensity=0.8` | `ac1826c11c0c77ca` | tolerance 0，mismatchPixels: 0，maxChannelDelta: 0 |
| `snow` | 11:00 / snow 0.85 / overcast-soft / fog 0.1 | `snowAmount=0.85` | `3d6d9aa2f68791e4` | tolerance 0，mismatchPixels: 0，maxChannelDelta: 0 |

- 两后端每个预设均在 `tolerance 0` 下 `passed: true`、`mismatchPixels: 0`、`maxChannelDelta: 0`，
  且 WebGPU 与 WebGL2 hash 完全相同（节点哈希为 `hashRgbaImage` 的 16 位十六进制）。
- 预设视觉差异（以 WebGPU 图像做 10 对两两对比，阈值 `minMismatchPixels=500`、
  `minMaxChannelDelta=16`）：10/10 对 `hashesDiffer: true`、`passed: true`；每对均
  `mismatchPixels=57600`（320×180 全像素），`maxChannelDelta` 范围 104–255（最小 104 出现在
  `fog/snow`），两后端各自 5 个唯一 hash。

### 确定性过渡（`day-clear → night-clear`）

- `controller.setPreset(night-clear, { transitionMs: 1000 })` 后执行 4 次 `update(250)`：
  progress 依次 `0.25 / 0.5 / 0.75 / 1`，`updateReturned` 均为 `true`，`uniformVersion`
  `7 → 11`（`versionDelta: 4`），uniform 通知 4 次；每步均匀变化（`uniformsSmooth: true`）。
- 共享 UBO 上传：`uploadDeltas: { webgpu: 4, webgl2: 4 }`，`versionDelta: 4`——**每版本每后端只上传一次**
  （三 Pass 共享，`maxUploadsPerBackendFrame: 1`）；每帧每后端 `drawCalls` 恒为 3
  （过渡 4 帧共 `drawsDuring: { webgpu: 12, webgl2: 12 }`）。
- 每步像素相对上一步都变化（`changedFromPrevious.mismatchPixels` 依次 57520 / 57600 / 57600 / 57600，
  `maxChannelDelta` 145 / 206 / 132 / 10）；每步跨后端对比均 `passed: true`、0 差异。
- 4 步结束后与直接设置 `night-clear` 预设的画面逐像素一致：两后端 `finalConvergence` 均为
  `passed: true`、`mismatchPixels: 0`。
- `controller.update(250)` 实测耗时（`performance.now()`，本机 headless）：平均 0.05 ms，最大 0.1 ms。

### Profiler / 空闲循环（无逐对象遍历 / 无逐帧空闲上传）

- 120 帧空闲模拟（每帧 `controller.update(16)`，`updateReturned` 全为 `false`×120）：
  - `uniformVersion` `11 → 11`（`idleUniformVersionStart` / `idleUniformVersionEnd`），
    uniform 通知 `0`；
  - `idleUploadCountStart` / `idleUploadCountEnd` 两后端均 `{ webgpu: 11, webgl2: 11 }`，
    **`idleUploadsDuringIdle: 0`**（`idle.uploads.*.during: 0`）；
  - 绘制计数（`getStats().drawCount` 实测增量）：WebGPU `48 → 408`（delta 360）、
    WebGL2 `30 → 390`（delta 360），**`drawCallsPerFrame: 3`**；
    `sky / surface / weather` 每个渲染器每帧各 1 次 draw；
  - **`sceneObjectIterations: 0`**、**`materialObjectUpdates: 0`**：地图是一个程序化全屏
    surface Pass，帧循环中没有场景对象列表遍历，也没有逐对象材质更新；
  - `framesWithWrongDrawCount: 0`、`framesWithUnexpectedUploads: 0`、`maxUniformUploadsPerFrame: 1`；
  - 全部观测帧 `observedFrames: 266`、`observedDrawCalls: 798`（恒为 3×）。
- `environmentUpdateMs`（4 次过渡 + 120 次空闲共 124 个 `controller.update()` 样本，
  本机 headless Chrome `performance.now()`）：平均 **0.002 ms**，最大 **0.1 ms**；
  空闲 120 次平均 0 / 最大 0（计时分辨率有限，向下取整为 0）。**这是 headless JS 计时，
  不是真机性能基线；未测 GPU 时间。**
- 这是「每版本共享 UBO 只上传一次 + 三全屏 draw、无逐对象遍历」的实测证据，不是通用
  Profiler 产品；不含场景对象 / 材质系统（Demo 无此概念）。

### 截图

- 可见 canvas `toDataURL('image/png')`（present 后等待 80ms）：PNG 30,811 字节，320×180 RGBA8，
  解码后与 `snow` 预设离屏 `readPixelsAsync` 逐像素 0 差异（hash `3d6d9aa2f68791e4`）。
- `captureScreenshotAsync(webgpuOffscreenTarget, { format: 'png' })`：PNG 230,663 字节，
  解码后同样 0 差异。

### 清理与错误诊断

- 显式释放：两后端各 sky / surface / weather / shared UBO / offscreen target + 屏幕目标 +
  controller + 原始 `GPUDevice.destroy()` + `unconfigure()`；`destroyedCount: 13`、
  `destroyErrors: []`、`uniformBuffersDisposed` 两后端 `true`、renderer stats `disposed: true`。
- WebGPU validation error scope、`uncapturederror`、`device.lost` 均无错误；
  WebGL2 `gl.getError()` 全程为空；无 window error / unhandledrejection。

## 本机实测结果（2026-12-16）

运行命令：

```bash
bun run tools/spikes/environment-demo/run.ts --json --out /tmp/environment-demo-report.json
```

实际结果（本机 headless Chrome 159.0.8154.59 / Apple Metal 3）：

- `exit code: 0`；`ok: true`；**checks 36/36 pass**；无 error / 诊断列表为空。
- 报告：`/tmp/environment-demo-report.json`；`--json` stdout 为单个 JSON 对象，摘要写 stderr。
- 打包 `main.js` 526,848 字节；本次运行耗时 2,096 ms（约 2.1 s，包含预置五预设、过渡、120 空闲帧与截图；因机器负载略有波动）。
- 同样本机验证：
  - `bun run tools/spikes/environment-demo/check-json.ts` → `json ok (ok=true, exit=0)`；
  - `bun run tools/spikes/web-gpu-demo/run.ts --json --out /tmp/web-gpu-demo-wave14.json` → 26/26 PASS；
  - `bun run tools/spikes/web-2d-demo/run.ts` → 27/27 PASS；
  - `bun run build:engine-shaders` → 4 source(s) 全部生成 GLSL + meta（临时/构建输出，不提交）。

## 已知限制

- 仅本机 macOS arm64 headless Chrome 159 + Apple Metal 3 证据；不是微信小游戏（WeChat MiniGame
  WebGPU 仅 Android 且无 MRT / 异步管线编译 / `popErrorScope`）、Android WebView、iOS 或任何真机验证，
  也不是性能基线。
- 天气是 L0 全屏程序化覆盖层（雨丝 / 雪花 / 雾带），不是 GPU 实例化粒子；无遮挡、深度交互与音频。
- 地图是单 Pass 确定性程序化地表示例，不是真实 Tilemap / 场景对象 / 材质系统；`sceneObjectIterations: 0`
  与 `materialObjectUpdates: 0` 如实反映 Demo 无场景对象遍历，不代表通用场景渲染器性能。
- 交互有限：页面加载后自动跑完整序列；可用 `--headless=false` 观察可见 canvas，但没有手工控件。
- WebGPU 语言变体由 spike driver 在构建期派生（单行 clip.y 取反），不是运行期转译；
  该约定只在 `environment-demo` 验证，未改动 `docs/**`、`specs/**` 或其它包/示例。
- 真实驱动只验证本机 Chrome 的 RGBA8 离屏 / canvas 呈现路径；MSAA / MRT / storage / compute /
  真实 device lost 恢复未覆盖。
