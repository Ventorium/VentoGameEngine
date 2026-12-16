# WebGL2 真实浏览器像素验证 spike（G3 辅助）

> 状态：spike（可运行、可复现 JSON 报告，未接入 CI / package.json）｜ 实测日期：2026-12-16
> 目的：用本机 headless Chrome + 零新增 npm 依赖，加载 Bun 打包后的页面，直接驱动
> `WebGL2GraphicsDevice` 做 FBO / draw / UBO / 纹理+sampler / viewport / scissor / blend /
> depth / readPixels 的真实像素断言，并固化可复现的 JSON 证据。
> 本 spike 在首次运行时发现并推动修复了真实 naga meta 跨阶段共享 UBO 的生产 bug
> （见下文「测试发现并修复的生产实现问题」）；修复后 11/11 检查通过。
> 本目录不修改 `packages/**`、`docs/**`、`tools/spikes/webgl2-smoke/**` 与 `package.json`。

## 文件

| 文件 | 作用 |
|---|---|
| `run.ts` | Bun 驱动：校验/按需构建 `dist/shaders`、用 `Bun.build` 打包 `page.ts`（内嵌生成的 GLSL + naga meta）、本地静态服务、启动 headless Chrome、原生 CDP（Bun 内置 `WebSocket` + `fetch`）、等待页面结果、校验 JSON 结构、`--json` / `--out`、超时与清理 |
| `page.ts` | 浏览器入口（由 `Bun.build` 打成单文件 IIFE）：创建 canvas + `webgl2` context，注入 `new WebGL2GraphicsDevice(raw as unknown as WebGL2Context)`，执行全部真实像素场景与断言，结果挂到 `window.__VENTO_WEBGL2_PIXELS_RESULT__` |
| `check-json.ts` | 导出纯函数 `validatePixelResult` / `validatePixelReport`（供静态测试复用）；直接运行时等价于 `run.ts --json` 的 stdout/exitCode 契约自检 |
| `README.md` | 本文件：用法、JSON 字段、覆盖/未覆盖、证据等级、实测结果与回归记录 |

没有任何第三方依赖（无 Playwright / Puppeteer / Chrome 驱动库，未修改 `bun.lock`）。
CDP 使用 Chrome 自带 `--remote-debugging-port=0`，驱动侧只用 Bun 内置 `WebSocket` 与 `fetch`。

**禁止手写 GLSL**：`page.ts` / `run.ts` / `check-json.ts` 中不包含任何 GLSL 源码（静态测试检查
`#version`、`layout(`、`gl_Position` 等记号）。页面只消费由 `tools/build-shaders.ts`
（naga 31.0.1 构建期转译 `tests/fixtures/shaders/valid/basic.wgsl`）生成的
`dist/shaders/basic.{vertex,fragment}.webgl2.glsl` 与 `basic.webgl2.meta.json`；
`run.ts` 通过 `Bun.build` 的 `define` 把生成物作为 `__VENTO_SHADER_BUNDLE__` 注入页面。

DOM 全局标识符（`document` / canvas / raw `webgl2` context）只出现在本目录的 `page.ts`，
不在 `packages/graphics` 内；`packages/graphics` 仍只接收结构化 `WebGL2Context`。

## 运行

前置条件：

- Bun（本机 1.4.5）
- 一个真实 Chromium/Chrome 可执行文件（本机 `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`，Chrome 159）
- 生成物着色器：`dist/shaders/`（已 gitignore）。缺失或为空时，driver 会调用
  `tools/build-shaders.ts` 的 `buildShaders({ skipCargoBuild: false, verbose: false })`
  自动构建（需要 `cargo` 在 PATH，首次会编译 `tools/shader-compiler`）；也可手动先运行：

  ```sh
  bun run build:shaders
  ```

运行：

```sh
# 用法
bun run tools/spikes/webgl2-pixels/run.ts [--json] [--out <file>] [--headless=true|false]

# 默认无头 Chrome，输出人类可读摘要
bun run tools/spikes/webgl2-pixels/run.ts

# stdout 只有一个 JSON 对象（人类摘要/诊断走 stderr）
bun run tools/spikes/webgl2-pixels/run.ts --json

# 同时把同一份 JSON 报告写入文件（任意模式都写）
bun run tools/spikes/webgl2-pixels/run.ts --json --out report.json

# 显式控制无头（默认 true）
bun run tools/spikes/webgl2-pixels/run.ts --headless=true
bun run tools/spikes/webgl2-pixels/run.ts --headless=false

# --json stdout 契约自检（转发参数；11/11 通过时退出 0）
bun run tools/spikes/webgl2-pixels/check-json.ts
```

环境变量：

| 变量 | 说明 |
|---|---|
| `CHROME_PATH` | 显式指定 Chrome/Chromium 可执行文件；指向不存在文件时直接失败，不回退 |
| `CHROME_FLAGS` | 追加 Chrome 参数（空白分隔），如 `--use-gl=angle --use-angle=swiftshader --enable-unsafe-swiftshader` |
| `SPIKE_SHADER_DIR` | 覆盖生成物目录（默认 `<repo>/dist/shaders`） |
| `PLAYWRIGHT_BROWSERS_PATH` | 覆盖 Playwright 浏览器缓存根目录（仅用于查找 Chrome for Testing） |

退出码：

- `0`：所有检查通过且资源清理成功；
- `1`：浏览器 / 构建 / 页面 / 像素断言 / 参数 / 清理失败；
- `130`：`SIGINT`（清理 Chrome / 本地服务 / 临时目录后退出）；
- `143`：`SIGTERM`（清理后退出）。

清理：每次运行在系统临时目录创建 `vento-webgl2-pixels-XXXXXX`（内含 `profile/` 与打包后的
`index.html` / `page.js`），Chrome 使用 `--user-data-dir=<runDir>/profile`。正常结束、异常、
超时、`SIGINT` / `SIGTERM` 都走同一套幂等清理：关闭 DevTools WebSocket → `SIGTERM` Chrome
（3 秒未退出则 `SIGKILL`）→ 停止本地服务 → 删除临时目录。删除前校验目标必须是 `tmpdir()`
直接子目录且名字以 `vento-webgl2-pixels-` 开头。

## JSON 输出契约

`--json` 时 stdout 只有单个 JSON 对象（2 空格缩进）；摘要与诊断走 stderr。失败时也输出单个
JSON 对象，退出码与 `exitCode` 字段一致。`--out <file>` 写入同一对象（自动创建父目录）。

顶层字段：

| 字段 | 说明 |
|---|---|
| `spike` | 固定 `"webgl2-pixels"` |
| `evidenceLevel` | 固定 `"headless-browser-webgl2"`（见证据等级） |
| `ok` / `exitCode` | 结果与进程退出码一致（`exitCode` 0 当且仅当 `ok === true`） |
| `error?` | 失败原因（失败报告必有） |
| `browser?` | `{ path, version }` |
| `args?` | 实际 Chrome 参数（含临时 `--user-data-dir`） |
| `pageUrl?` / `headless?` | 本地页面 URL 与本轮是否无头 |
| `shaderArtifacts?` | `{ dir, files: [{ name, present, bytes }], allPresent }` |
| `bundleBytes?` | `Bun.build` 产物字节数 |
| `page?` | 页面结果（见下） |
| `diagnostics?` | 仅当有内容时出现：`{ consoleLines, exceptions }`（页面 console/异常尾部，便于调试） |

页面结果 `page`（即 `window.__VENTO_WEBGL2_PIXELS_RESULT__`）：

```jsonc
{
  "ok": true,
  "checks": [
    {
      "name": "fbo.texture.ubo",
      "pass": true,
      "expected": { "topLeft": [0, 0, 255, 255], "topRight": [255, 128, 255, 255],
                    "bottomLeft": [255, 0, 0, 255], "bottomRight": [0, 128, 0, 255] },
      "actual": { "width": 32, "height": 32, "quadrants": { /* 同上 */ } },
      "detail": "2x2 RGBA8 pattern * UBO tint [1, 0.5, 1, 1]; readPixels top-left origin"
    }
    // ... 其他检查按名称列出
  ],
  "glRenderer": "ANGLE (Apple, ANGLE Metal Renderer: Apple M3, Unspecified Version)",
  "glVersion": "WebGL 2.0 (OpenGL ES 3.0 Chromium)",
  "sampleCount": 1,
  "error": "（可选）设置阶段/致命错误",
  "pixelResults": {
    "screen.clear": { "width": 64, "height": 64, "topLeft": [64,128,191,255] },
    "fbo.texture.ubo": { "width": 32, "height": 32, "quadrants": { /* ... */ } }
    // 每个像素检查的采样结果；不保存整张 64x64 原始数组，保持报告体积小
  }
}
```

`validatePixelResult` 校验：`ok` 为 boolean、`glRenderer` / `glVersion` 为 string 或 null、
`checks` 非空数组且每项有非空唯一 `name`、boolean `pass`、存在 `expected` 与 `actual` 键、
可选 `detail` 为 string；`ok === true` 时所有 check 必须通过；可选 `sampleCount` 为正整数、
`error` 为 string、`pixelResults` 为对象。`validatePixelReport` 额外校验 `spike`、
`evidenceLevel`、`ok` / `exitCode` 一致、失败报告必须有 `error`、`ok === true` 必须有合法
`page` 且 `page.ok === true`。

## 覆盖场景

页面用 `WebGL2GraphicsDevice` 真实执行，并用 `device.readPixels`（左上原点、行优先、自上而下，
ADR-0020）断言；像素比较允许 ±1 的 UNORM 舍入误差。屏幕 canvas 64×64，离屏目标 32×32 /
24×20；上下文属性 `{ antialias: false, alpha: true, preserveDrawingBuffer: true }`。

| check 名称 | 场景 | 关键断言 |
|---|---|---|
| `pipeline.shared-ubo-meta` | 忠实使用 naga meta 的 `createRenderPipeline` | 期望共享 `@group(0)/@binding(0)` 的 UBO 可创建管线；**本机失败（生产 bug）**，见下文 |
| `screen.clear` | screen target：`beginPass(clearColor:[0.25,0.5,0.75,1])` → submit/present → `readPixels(screen.id)` | 左上 / 中心 / 右下均为 `[64,128,191,255]` |
| `fbo.texture.ubo` | 离屏 32×32 RGBA8；2×2 纹理（GL 底行红/绿，顶行蓝/白）+ nearest/clamp sampler；UBO 80B 单位阵 + `tint=[1,0.5,1,1]`；生成着色器顶点 Y 翻转/UV 映射 | 四象限：TL 蓝 `[0,0,255,255]`、TR `[255,128,255,255]`、BL 红 `[255,0,0,255]`、BR `[0,128,0,255]` |
| `readPixels.region` | 同上目标读取 `{x:8,y:8,width:16,height:16}` | 16×16 区域四角分别命中四个象限（验证左上坐标换算与行序翻转） |
| `viewport.bottom-left` | 清黑后 `setViewport(0,16,16,16)` 绘制全屏 quad | 左下象限黄 `[255,255,0,255]`，其余三象限黑（验证 `glY = H - y - h`） |
| `scissor.top-right` | 清黑后 `setScissorRect(16,0,16,16)` 绘制全屏 quad | 右上象限黄，其余黑（验证 scissor 左上原点换算与裁剪） |
| `blend.alpha` | 清蓝 `[0,0,1,1]`；`blend:'alpha'` + 1×1 白纹理 + `tint=[1,0,0,0.5]` | 中心 `[128,0,128,255]`（RGB = src*srcA + dst*(1-srcA)，alpha = srcA + dstA*(1-srcA)） |
| `depth.test` | Depth24 目标，清深度 1；`depthTest:true` + `depthWrite:true`，先画 NDC z=-0.5 红、再画 z=+0.5 蓝（同一 Pass 内两次 draw，改 UBO） | 中心红 `[255,0,0,255]`（LESS 拒绝后画的蓝） |
| `fbo.color-texture-sample` | 同一帧两个 Pass：Pass A 写离屏 32×32，Pass B 用同一管线采样 `target.colorTexture`（nearest）输出到 64×64 屏幕 | 屏幕四象限 TL 蓝 / TR 白 / BL 红 / BR 绿，与 Pass A 图案一致（验证 ADR-0018 绑定与多 Pass 帧） |
| `resize.target` | 16×16 目标绘制读取 → `resize(24,20)` → 再绘制读取 | 前后四象限图案一致；新尺寸 24×20；`colorTexture` 句柄跨 resize 稳定 |
| `resources.cleanup` | 结束前按 owner 显式销毁所有资源 / 目标 | `destroyErrors: []`、`glErrors: []`，实际销毁 21 个句柄/目标 |

每个场景前后调用 `gl.getError()` 排空并记录错误（页面测试代码允许；生产代码不调用），
任何 GL 错误都会使对应检查失败并写入 `detail`。shader 编译 / program 链接失败会通过
`createShader` / `createRenderPipeline` 抛出的 `EngineError`（含 info log）进入 `page.error`、
`console.error` 与 `diagnostics`。

### 坐标 / Y 翻转 / UV 推导（已由实测确认）

生成的自定义 fixture（`basic.wgsl`）经 naga 输出的顶点着色器末尾有
`gl_Position.yz = vec2(-gl_Position.y, gl_Position.z * 2.0 - gl_Position.w);`
（WebGPU y 向下 → GL y 向上）。因此：

- 输入顶点 `position=(-1,-1)`（单位矩阵下）经着色器变成 GL NDC 左上角；
- 页面把顶点位置当作「左上原点 clip 坐标」使用；
- 纹理 2×2 以 GL 行序上传（第 0 行 = v=0 底行）；页面把屏幕左上顶点的 UV 设为 `(0,1)`，
  所以屏幕上方采样 GL 纹理顶行；nearest + clamp 下四象限中心稳定命中 4 个 texel；
- `readPixels` 返回行序为左上原点（由 `fbo.texture.ubo` 上下不同色 + `readPixels.region` 四角验证）。

## 实测结果（2026-12-16，本机 macOS / Apple M3，bug 修复后复测）

### 1. 系统 Chrome 159，默认无头（ANGLE Metal）

```sh
bun run tools/spikes/webgl2-pixels/run.ts --json --out /tmp/pixels-report-fixed.json
```

- 浏览器：`/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`
- 版本：`Google Chrome 159.0.8154.59`
- `glRenderer`：`ANGLE (Apple, ANGLE Metal Renderer: Apple M3, Unspecified Version)`
- `glVersion`：`WebGL 2.0 (OpenGL ES 3.0 Chromium)`
- `sampleCount`：`1`
- 页面使用**未经修改的构建期 naga meta** 创建全部管线（无 normalized-meta 回退）。
- 检查结果：**11/11 通过**
- 进程退出码：**0**（`ok: true`）
- 生成物：`basic.vertex.webgl2.glsl` 898 B、`basic.fragment.webgl2.glsl` 685 B、
  `basic.webgl2.meta.json` 943 B；打包 `page.js` 约 180 KB

逐项结果与关键像素（`pixelResults` 实测值）：

| check | 结果 | 实测像素 / 说明 |
|---|---|---|
| `pipeline.shared-ubo-meta` | PASS | 真实 naga meta（vertex `Globals_block_0Vertex` / fragment `Globals_block_0Fragment`）创建管线成功，两个 block index 绑定到同一 binding point |
| `screen.clear` | PASS | TL/center/BR = `[64,128,191,255]`，64×64 |
| `fbo.texture.ubo` | PASS | TL `[0,0,255,255]`、TR `[255,128,255,255]`、BL `[255,0,0,255]`、BR `[0,128,0,255]` |
| `readPixels.region` | PASS | 16×16：TL `[0,0,255,255]`、TR `[255,128,255,255]`、BL `[255,0,0,255]`、BR `[0,128,0,255]` |
| `viewport.bottom-left` | PASS | TL/TR/BR `[0,0,0,255]`，BL `[255,255,0,255]` |
| `scissor.top-right` | PASS | TR `[255,255,0,255]`，其余 `[0,0,0,255]` |
| `blend.alpha` | PASS | center `[128,0,128,255]` |
| `depth.test` | PASS | center `[255,0,0,255]` |
| `fbo.color-texture-sample` | PASS | TL `[0,0,255,255]`、TR `[255,255,255,255]`、BL `[255,0,0,255]`、BR `[0,255,0,255]` |
| `resize.target` | PASS | 16×16 → 24×20；四象限图案一致；`colorTextureHandleStable: true` |
| `resources.cleanup` | PASS | `destroyedCount: 21`，`destroyErrors: []`，`glErrors: []` |

JSON 摘要（真实 stdout 解析）：

```json
{
  "spike": "webgl2-pixels",
  "evidenceLevel": "headless-browser-webgl2",
  "ok": true,
  "exitCode": 0,
  "page": {
    "ok": true,
    "glRenderer": "ANGLE (Apple, ANGLE Metal Renderer: Apple M3, Unspecified Version)",
    "glVersion": "WebGL 2.0 (OpenGL ES 3.0 Chromium)",
    "sampleCount": 1,
    "checks": [
      { "name": "pipeline.shared-ubo-meta", "pass": true },
      { "name": "screen.clear", "pass": true },
      { "name": "fbo.texture.ubo", "pass": true },
      { "name": "readPixels.region", "pass": true },
      { "name": "viewport.bottom-left", "pass": true },
      { "name": "scissor.top-right", "pass": true },
      { "name": "blend.alpha", "pass": true },
      { "name": "depth.test", "pass": true },
      { "name": "fbo.color-texture-sample", "pass": true },
      { "name": "resize.target", "pass": true },
      { "name": "resources.cleanup", "pass": true }
    ]
  }
}
```

### 2. SwiftShader 软件渲染兜底

```sh
CHROME_FLAGS="--use-gl=angle --use-angle=swiftshader --enable-unsafe-swiftshader" \
  bun run tools/spikes/webgl2-pixels/run.ts --json --out /tmp/pixels-report-swiftshader-fixed.json
```

- `glRenderer`：`ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (LLVM 10.0.0) (0x0000C0DE)), SwiftShader driver)`
- `glVersion`：`WebGL 2.0 (OpenGL ES 3.0 Chromium)`
- 检查结果：**11/11 通过**；所有 `pixelResults` 与 Metal 路径逐字节一致；退出码 **0**。
- SwiftShader 只能证明软件语义与着色器编译/绘制流程，不能用于性能或目标 GPU 驱动兼容性结论。

### 3. 契约自检与失败路径

- `bun run tools/spikes/webgl2-pixels/check-json.ts`：stdout 为 `json ok (ok=true, exit=0)`，
  退出码 **0**（报告可被 `JSON.parse`，`ok/exitCode` 与子进程退出码一致，`page` 结构合法）。
- `CHROME_PATH=/nonexistent/Chrome bun run ... --json`：stdout 仍是单个合法 JSON
  （`ok:false`, `exitCode:1`, `error` 指向不存在文件），退出码 **1**；未创建临时目录/Chrome。
- 运行后检查：`find "${TMPDIR:-/tmp}" -maxdepth 1 -name 'vento-webgl2-pixels-*'` 无结果；
  `pgrep -fl 'vento-webgl2-pixels-'` 无结果。
- `--headless=false` 仅完成参数解析与参数构造的静态/单测覆盖，本机未实际拉起有界面 Chrome；
  未覆盖 headed 模式渲染差异。

## 测试发现并修复的生产实现问题（回归记录）

### bug：真实 naga meta 下，跨 vertex/fragment 共享的 UBO 无法创建渲染管线

**首次运行现象**：使用构建期生成的 `dist/shaders/basic.webgl2.meta.json`（以及对应 GLSL）创建
`createShader` 成功（两阶段都编译通过），但 `device.createRenderPipeline` 抛出：

```text
EngineError INVALID_ARGUMENT: (group 0, binding 0) 在两个阶段映射到不同的 uniform block（"Globals_block_0Vertex" 与 "Globals_block_0Fragment"）
```

真实 naga 输出中，同一 WGSL `Globals` UBO 在 vertex / fragment 阶段分别命名为
`Globals_block_0Vertex` / `Globals_block_0Fragment`，但 `@group(0) @binding(0)` 是同一个资源。
ADR-0019 §7 要求同一 `(group, binding)` 跨阶段映射到同一 binding point；该场景是 L0 绘制契约的
常规路径，不是非法输入。

**根因与修复（已落地）**：

- `packages/graphics/src/webgl2/binding-plan.ts`：`PlannedUniformBlock` 增加逐阶段 `glslNames`
  映射（保留 `glslName` 兼容字段）；同一 `(group, binding)` 允许不同阶段的 GLSL block 名不同，
  但若能确认 WGSL 源级 `name` 不同仍报 `INVALID_ARGUMENT`（防止 meta 把不同资源绑到同一位置）。
- `packages/graphics/src/webgl2/device.ts`：`createRenderPipeline` 对每个阶段实际的 GLSL block 名
  分别 `getUniformBlockIndex` / 查询 `UNIFORM_BLOCK_DATA_SIZE`；各阶段 size 不一致报
  `INVALID_ARGUMENT`；把同一 `(group, binding)` 的所有 block index（按 index 去重）分别
  `uniformBlockBinding` 到同一 binding point。
- 回归测试：`tests/webgl2-shared-ubo.test.ts`（4 项：真实 per-stage 名、每阶段查询与绑定、
  不同 WGSL 名拒绝、size 不一致拒绝）与 `tests/graphics-g2b-preconditions.test.ts` 的
  `glslNames` 断言；`tests/webgl2-device.test.ts` 既有同名 UBO 路径保持通过。
- 页面已删除首次运行时的临时 normalized-meta 回退，直接使用未修改的 naga meta；
  修复后本 spike 在 Metal 与 SwiftShader 两条路径均为 **11/11 通过、退出码 0**。

## 证据等级（重要）

本 spike 的结论**严格限定**为：

> 等级 2：本机 headless Chrome（Chrome 159 / Chromium）的真实 WebGL2 实现 + 本机 ANGLE Metal
> （或 SwiftShader）可以加载 Bun 打包页面、编译/链接构建期生成的 GLSL ES 3.00、驱动
> `WebGL2GraphicsDevice` 完成 FBO/UBO/texture/sampler/viewport/scissor/blend/depth/多 Pass/
> resize/readPixels 的真实像素行为。

它**不等于**以下任何一项（不得把本结果写成真机通过）：

- 真机 / Android WebView 验证；
- 微信小游戏 / 抖音小游戏 / iOS Safari 验证；
- 目标移动 GPU 驱动兼容性、内存/热/后台节流等真机行为；
- 性能验收（SwiftShader 尤其不能用于性能结论）。

等级 2 中宿主 GPU（本机 ANGLE Metal）与软件渲染（SwiftShader）分别记录；软件渲染只证明
软件语义与着色器/命令流程，对驱动兼容性与性能的证据力更弱。等级 3 真机验收必须另附设备 /
系统 / WebView 版本、GPU renderer 字符串与日期。

## 未覆盖 / 已知限制

- 未覆盖 Android WebView / 微信 / 抖音 / iOS 真机；未做多设备 / 多 GPU 矩阵。
- 未覆盖 context loss / restore、MSAA、MRT、RGBA16F/R8/RG8 目标与 readPixels 格式限制、
  storage texture / compute / depth texture sampling。
- 未覆盖 L1+ 管线特性：`cullMode` front/back、`additive` blend、非 `triangle-list` 图元、
  `depthWrite:false`、索引绘制 `drawIndexed`、`baseVertex` / `firstInstance` / instancing、
  多 vertex buffer / 多 bind group / 多 UBO binding point（这些目前由 fake GL 单测覆盖，
  证据等级 1，不能替代真实浏览器像素）。
- 未覆盖纹理 linear 过滤、repeat / mirror-repeat、mipmaps、部分区域 `writeTexture`、
  非 RGBA8 纹理解包对齐等。
- shader 仅使用当前唯一共享 fixture `basic.wgsl` 的构建生成物；不代表未来全部真实着色器。
- 页面使用测试导向上下文属性 `{ antialias:false, alpha:true, preserveDrawingBuffer:true }`，
  不代表生产 Browser Platform Adapter 的最终属性选择。
- 未做 WebGPU / WebGL2 双后端 golden image 对比（WebGPU 后端尚未落地）。
- 设备没有整体 `dispose/destroy` API；页面通过 `device.destroy(handle)` 与
  `RenderTarget.destroy()` 显式释放所有自有资源，但 `WebGL2GraphicsDevice` 内部动态 VAO
  没有公开释放接口（随 context / device 生命周期回收）；这是当前 API 的已知清理缺口。
- 未接入 `package.json` / CI；`bun test` 静态契约测试不会启动 Chrome。
- SwiftShader 与宿主 GPU 结果本次一致，但不代表移动端驱动/真机一致。

## 后续建议

1. 在 CI 中固定 Chrome for Testing 版本（`CHROME_PATH`）并保留宿主 GPU 与 SwiftShader 两个
   任务；先 `bun run build:shaders`，再运行 `run.ts --json --out report.json` 与 `check-json.ts`。
2. 扩展像素场景到索引绘制 / instancing / cull / additive blend / 多 UBO binding point /
   线性过滤与 mipmap / 部分区域上传；继续保持禁止手写 GLSL。
3. 单独维护 Android WebView / 微信 / 抖音 / iOS 等级 3 真机验收矩阵，不能用本 spike 替代。
