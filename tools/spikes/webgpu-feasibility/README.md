# WebGPU Feasibility Spike（真实浏览器原生 WebGPU 可行性探测）

这是 **真实 headless Chrome WebGPU** 上的可行性 spike：用**原生 WebGPU API**（不经过引擎
`WebGPUDevice`，也不依赖并行实现中的 `packages/graphics/src/webgpu/**` 编译）验证本机平台事实、
canvas 格式、离屏/画布像素回读、上传对齐行为，以及引擎 `assets/shaders/sprite-batch.wgsl` 在真实
WebGPU 驱动下能否编译、建管线、绘制并读回像素，为后续 WebGPU 后端真实浏览器验证与双后端 golden image
提供实测依据。

> **证据等级 2（level 2）**：本 spike 只证明**本机 headless Chrome 159（Apple Metal）真实 WebGPU** 的
> 事实与结果。**它不等于微信小游戏 WebGPU**（仅 Android，且存在 WGSL-only / 无 MRT / 无异步管线编译 /
> 无 `popErrorScope` / 必须先 `context.configure` 等限制，见 `AGENTS.md §6.1`、`docs/adr/0024`、
> `docs/vendor/wechat-minigame/`，映射与假设见 `docs/architecture/07-graphics-abstraction.md §13`），**也不等于 Android WebView / iOS Safari / 真机验证**；
> 同时**没有验证引擎 `WebGPUDevice` 完整集成**（G4b-2a 设备/绘制逻辑已有 fake WebGPU 单测；本 spike
> 仅按 G4b-1 描述符映射手工构造等价原生描述符验证 WGSL 与映射策略）。模拟器/桌面浏览器通过 ≠ 真机通过。

## 0. 2026-12-16 实测结论（先看这里）

**结论：38 / 38 项检查全部通过（required 15/15，observation 23/23），`run.ts` 退出码 0。**
真实 headless Chrome 159 + `--enable-unsafe-webgpu` 下原生 WebGPU 可用，`sprite-batch.wgsl` 零错误编译，
按 G4b-1 映射的管线/绑定/`drawIndexed` 绘制与像素回读全部符合预期；同时记录了若干关键平台事实与引擎风险
（见「关键发现」）。

- 环境：macOS arm64（Apple Metal），Bun 1.4.5，`/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`
  — **`Google Chrome 159.0.8154.59`**
- 实际 Chrome flags：
  `--headless=new --enable-unsafe-webgpu --remote-debugging-port=0 --user-data-dir=<temp>/profile --no-first-run --no-default-browser-check --disable-background-networking --disable-component-update --disable-sync --disable-extensions --disable-default-apps --mute-audio --hide-scrollbars --window-size=640,480`
  （**不加 `--disable-gpu`**；默认保留 GPU/Metal）
- `--enable-unsafe-webgpu` 必要性：driver 默认始终传该 flag。另做了一次性手动探测（`--headless=new --dump-dom`
  打开本地 `file://` 页面）：Chrome 159 macOS 上**去掉该 flag 时 `navigator.gpu` 仍为 `object`**
  （`isSecureContext: true`），加 flag 结果相同；因此本机该 flag 非必需，但 driver 仍保留以兼容其他环境。
- Adapter：`adapter.info` 可用；`vendor: "apple"`、`architecture: "metal-3"`、`device: ""`、
  `description: ""`、`subgroupMinSize: 32`、`subgroupMaxSize: 32`、`isFallbackAdapter: false`
- Features：`["core-features-and-limits"]`；`preferredCanvasFormat: "bgra8unorm"`
- 关键 limits（实测）：
  `maxColorAttachments: 8`、`maxTextureDimension2D: 8192`、`maxTextureArrayLayers: 256`、
  `maxBindGroups: 4`、`maxBindingsPerBindGroup: 1000`、`maxVertexAttributes: 16`、`maxVertexBuffers: 8`、
  `maxVertexBufferArrayStride: 2048`、`maxSampledTexturesPerShaderStage: 16`、
  `maxUniformBuffersPerShaderStage: 12`、`maxUniformBufferBindingSize: 65536`、
  `minUniformBufferOffsetAlignment: 256`、`maxBufferSize: 268435456`、
  `maxStorageBuffersPerShaderStage: 8`、`maxComputeWorkgroupStorageSize: 16384`、
  `maxTextureDimension1D: 8192`、`maxTextureDimension3D: 2048`
- 方法存在性：`pushErrorScope` / `popErrorScope` 存在且可用；`createRenderPipelineAsync` 存在且成功；
  `device.lost` Promise 存在；`uncapturederror` 监听可挂载
- 构建：`assets/shaders` 含 2 个 `.wgsl`：`sprite-batch.wgsl`（1319 bytes）与
  `mipmap-blit.wgsl`（4186 bytes；P1 WebGPU mipmap 生成准备，本 spike 不注入、不参与页面编译）；
  Bun.build IIFE 仍只注入 `sprite-batch.wgsl` 为 `__VENTO_SPRITE_WGSL__`，bundle `page.js`
  **90340 bytes**
- 诊断：页面无 console 异常、无未捕获异常、`uncapturedErrors: []`、`deviceLost: null`、清理 17 个资源 0 错误
- 退出码：**0**（`ok: true`）

### 关键发现（逐条对应实测）

1. **Canvas 格式（`rgba8unorm` vs `bgra8unorm`）**
   - 64×32 画布：`getContext('webgpu')` 成功；`configure({ format: 'rgba8unorm', alphaMode: 'opaque',
     usage: RENDER_ATTACHMENT | COPY_SRC })` **成功且无 validation error**；`getCurrentTexture()` 返回
     64×32 / `rgba8unorm`；clear `{r:0.25,g:0.5,b:0.75,a:1}` 后读回字节 **RGBA `[64,128,191,255]`**
     （top-left / center / bottom-right 一致）。
   - `format: 'bgra8unorm'`（本机 preferred）同样 configure 成功；相同 clear 读回字节
     **`[191,128,64,255]`**（即内存/回读字节序为 B,G,R,A）。两个格式的 `configure` 都未被 validation 拒绝。
   - 结论：`rgba8unorm`（引擎 `PixelFormat RGBA8` → `rgba8unorm`）在当前 Chrome 159 macOS 可直接配置
     canvas，且回读通道顺序为 RGBA；若配置为 preferred `bgra8unorm`，则管线 target format 必须匹配
     `bgra8unorm`，且读回字节是 BGRA（引擎当前 `PixelFormat` 只有 R8/RG8/RGBA8/RGBA16F，无 BGRA8）。
   - 浏览器中**无需**先 `context.configure` 才能创建设备资源：在 configure 之前创建 buffer + texture 成功
     （`canvas.resources-before-configure`）；这是浏览器事实，**微信 WebGPU 的先 configure 限制仍以仓库文档为准**。

2. **Nearest sampler + `'filtering'` layout（G4b-1 遗留风险）**
   - `createBindGroupLayout` 按 G4b-1 固定声明 `sampler: { type: 'filtering' }`；
     `createBindGroup` 绑定 **nearest**（min/mag/mipmap 均 nearest、clamp-to-edge）采样器在 Chrome 159
     **创建成功，无 validation error**；绑定 linear 采样器同样成功；`'non-filtering'` layout + nearest 也成功。
   - 使用 nearest + `'filtering'` 的 BindGroup 实际绘制：四象限像素符合预期，中心像素为
     `[0,128,0,255]`（nearest；linear 时为 `[96,80,120,255]`），证明采样器确实按 nearest 生效。
   - 结论：本机 Chrome 159 Apple Metal **未复现**“nearest + filtering 被校验拒绝”的风险；G4b-1 固定
     `filtering` 的布局在本机可用。其他实现/平台（尤其微信 WebGPU 真机）未验证，仍待真机证据。

3. **回读对齐与行序（copyTextureToBuffer / mapAsync）**
   - `copyTextureToBuffer` 强制 `bytesPerRow` 为 256 的倍数：请求 `bytesPerRow: 16`（4×4）被 validation
     error 拒绝，信息为 `bytesPerRow (16) is not a multiple of 256.`；buffer 本身仍可 `mapAsync`（返回
     mapped 64 字节），因此 G4b-2b 需以 errorScope 判定 copy 失败而不是仅凭 mapAsync 成功。
   - 宽度 3 / 4 / 5 的 RGBA8 纹理（行字节 12 / 16 / 20）均以 `bytesPerRow: 256` 读回：`bufferSize` 512、
     `rowPadding` 244 / 240 / 236，像素位于每行前 `width*4` 字节，行尾 padding 全 0。
   - 子区域：4×4 纹理 `origin {x:1,y:1}`、`width:2,height:2` 读回 `bytesPerRow: 256`、`bufferSize: 512`、
     `rowPadding: 248`，4 个像素值与期望逐字节一致（行 0 在 buffer 偏移 0，行 1 在偏移 256）。
   - 行序：4×4 顶向下上传行（红/绿/蓝/白）读回采样仍为红/绿/蓝/白（**top-left 行优先、无翻转**），
     与 ADR-0025「WebGPU 纹理坐标左上原点、不需要额外翻转」一致。
   - `mapAsync(1, 0, size)`（mode READ=1 + offset/size）与 `getMappedRange` / `unmap` 正常；对未提交
     copy 的 `MAP_READ` buffer 调 `mapAsync(1)` 立即 resolve，首字节 `[0,0,0,0]`。
   - **实践事实**：回读 staging buffer 的 usage 必须是 `MAP_READ | COPY_DST`；本次初测误用
     `MAP_READ | COPY_SRC` 时真实驱动报 `[Invalid Buffer ...] is invalid due to a previous error`

4. **上传对齐**
   - `queue.writeTexture` 4×4 RGBA8 使用 `bytesPerRow: 16`、`rowsPerImage: 4`（非 256 倍数）**成功**，
     随后 `copyTextureToBuffer`（bytesPerRow 256）读回行序与像素一致 → 验证 G4b-1「writeTexture 无 256
     字节对齐要求」假设。
   - `queue.writeBuffer` offset 0 / 16 bytes 成功并 round-trip 逐字节一致；offset 2 被 validation error
     拒绝：`BufferOffset (2) is not a multiple of 4.`；byteLength 6 被**同步抛出** `TypeError`：
     `Failed to execute 'writeBuffer' on 'GPUQueue': Number of bytes to write must be a multiple of 4`
     （不是通过 errorScope 捕获）。引擎 G4b-1 在调用原生前显式校验 4 字节对齐的做法与真实驱动一致。
   - `rgba16float` 8×8 离屏纹理作为 render target 清屏（clear-only）无 validation error（未做像素回读）。

5. **`sprite-batch.wgsl` 真实编译与绘制（核心）**
   - 源码 `assets/shaders/sprite-batch.wgsl`（1319 bytes）经 Bun.build define 注入页面；
     `device.createShaderModule({ code })` 成功，入口点 `vs_main` / `fs_main`，`getCompilationInfo()` 可用，
     `messages: []`、0 error。
   - 全部 3 个 pipeline 经真实 `createRenderPipelineAsync` 创建成功（无 validation error）：
     `linear-filtering`、`nearest-filtering`、`nearest-non-filtering`；描述符按 G4b-1：顶点 stride 32
     （position float32x2 @0、uv float32x2 @8、color float32x4 @16）、`uint32` 索引
     `[0,1,2,2,3,0]`、`drawIndexed(6,1,0,0,0)`、target `rgba8unorm`、alpha blend
     （color src-alpha/one-minus-src-alpha；alpha one/one-minus-src-alpha；add）、`triangle-list`、
     `cullMode: 'none'`、`frontFace: 'ccw'`、无 depthStencil。
   - 离屏 16×16 目标 clear `{0.2,0.4,0.6,1}` → 背景 `[51,102,153,255]`；纹理 2×2 按顶向下上传
     （row0 = 蓝/红，row1 = 绿/白），顶点 color 为 tint `[1,0.5,1,1]`：
     - **引擎注释的 GL UV 约定**（左上角 UV=(0,1)、右下角=(1,0)）实测四象限：
       **TL `[0,128,0,255]`（绿×tint）、TR `[255,128,255,255]`（白×tint）、
       BL `[0,0,255,255]`（蓝×tint）、BR `[255,0,0,255]`（红×tint）**；
       中心（linear）`[96,80,120,255]`，与线性过滤期望一致。即**相对顶向下纹理数据上下翻转**
       （TL 显示绿、BL 显示蓝）。
     - **WebGPU UV 约定**（左上角 UV=(0,0)、右下角=(1,1)）实测四象限：
       **TL `[0,0,255,255]`（蓝×tint）、TR `[255,0,0,255]`（红×tint）、
       BL `[0,128,0,255]`（绿×tint）、BR `[255,128,255,255]`（白×tint）**；中心 `[96,48,135,255]`。
       即顶向下纹理数据**不翻转**。WGSL 源本身只是透传 UV，`textureSample` 在 WebGPU 下 **v=0 为纹理顶部**。
     - Tint 乘法（texture × vertex color）与 alpha blend 均验证：白色 1×1 纹理 × 顶点色
       `[1,1,1,0.5]` 画在纯蓝背景上得到 `[128,128,255,255]`（与
       `src*srcA + dst*(1-srcA)`、alpha `0.5 + 1*0.5 = 1` 一致）。
   - 结论：**WGSL 与 G4b-1 描述符策略真实 WebGPU 可行性成立**（编译、布局、管线、bind group、索引绘制、
     tint/blend、linear/nearest 采样、异步读回全通过）。但 **UV/y 方向**是共享前端（renderer-2d/camera）
     与 WebGPU 纹理上传约定需要对齐的真实风险，见下。

### 对引擎后续工作的结论 / 风险（未修改 packages/assets/docs）

- **G4b-2b 真实异步回读**：staging buffer 使用 `MAP_READ | COPY_DST`；`copyTextureToBuffer` 的
  `bytesPerRow = align256(width*4)`、`rowsPerImage = height`；去 padding 按行拷贝 `width*4` 字节；输出已是
  top-left 行序，**不需要翻转**；必须用 errorScope 判断 copy 是否被校验拒绝（copy 失败后 buffer 仍可 map）。
  读回屏幕目标时 canvas 纹理需在 `configure` 时带 `COPY_SRC`（本次 `rgba8unorm` / `bgra8unorm` 均成功）。
- **Canvas 格式 / PixelFormat**：`rgba8unorm` 在 Chrome 159 macOS 可用且回读为 RGBA（当前引擎
  `RGBA8 → rgba8unorm` 映射在 canvas 上可用）；preferred 是 `bgra8unorm`，若未来直接使用 preferred 格式，
  需要 BGRA8 目标格式支持或转换（管线 target format 必须与 canvas format 相同），读回字节序为 BGRA。
  其他浏览器/微信是否允许非 preferred 的 `rgba8unorm` 画布需真机确认。
- **Sampler layout**：本机 Chrome 159 接受 nearest 采样器绑定 `'filtering'` layout 且行为是 nearest；
  G4b-1 的 `filtering` 固定映射在本机不构成阻断。微信/其他实现若拒绝，再考虑按 sampler filter 细化
  layout（需真机证据，不凭推测改）。
- **writeBuffer 对齐**：真实驱动对 offset 非 4 倍数报 validation error，对 byteLength 非 4 倍数同步抛
  TypeError；引擎层继续保留显式 `INVALID_ARGUMENT` 预检（不静默补齐），不要把这类错误只依赖 errorScope。
- **UV / v 方向**：WebGPU `textureSample` 的 v=0 在纹理顶行；若 `renderer-2d` / SpriteBatch 沿用以 GL/WebGL2
  为基准的 UV（左上 (0,1)）并配顶向下上传的纹理数据，WebGPU 下画面会上下翻转（本 spike 实测 TL 绿/BL 蓝）。
  后续 WebGPU 后端需要在共享 UV 约定、顶点 UV 翻转或纹理上传行序之间做统一决策，并用双后端 golden image
  锁定；WGSL 注释目前写的是 GL v 向上约定（`assets/shaders/sprite-batch.wgsl` 未修改）。
- **证据范围**：以上均为本机 headless Chrome 159（Apple Metal，level 2）事实，不是微信 WebGPU
  （仅 Android，限制见 `AGENTS.md §6.1` / `docs/adr/0024` / `docs/vendor/wechat-minigame/`）、
  Android WebView、iOS 或真机结论。

---

## 1. 目录与文件

| 路径 | 职责 |
|---|---|
| `tools/spikes/webgpu-feasibility/run.ts` | 零依赖 CDP driver：读取 `assets/shaders`（校验仅 WGSL）→ Bun.build 注入 `__VENTO_SPRITE_WGSL__` → 本地 HTTP 服务 → headless Chrome（`--enable-unsafe-webgpu`）→ 等待页面结果 → 校验 JSON → 清理；支持 `--json` / `--out` / `--headless=true\|false` / `--keep-temp` / `--help` |
| `tools/spikes/webgpu-feasibility/page.ts` | 浏览器入口（打包为 IIFE）：原生 WebGPU 平台探测、canvas 格式/回读、离屏读回与对齐、上传行为、`sprite-batch.wgsl` 编译/管线/绑定/绘制/读回；结果写入 `window.__VENTO_WEBGPU_FEASIBILITY_RESULT__` |
| `tools/spikes/webgpu-feasibility/types.ts` | 页面/报告用的结构 WebGPU 接口（tsconfig 无 DOM/WebGPU lib 类型；无 `any`） |
| `tools/spikes/webgpu-feasibility/check-json.ts` | `validateWebGPUFeasibilityResult` / `validateWebGPUFeasibilityReport` 纯函数 + `--json` stdout 自检 |
| `tools/spikes/webgpu-feasibility/README.md` | 本文档 |
| `tests/webgpu-feasibility-spike.test.ts` | 静态契约测试（不启动 Chrome）：文件/无依赖/import 白名单/无手写 GLSL/关键探测标记/CLI 解析/安全清理/README 证据等级与实测记录/JSON 校验正反例 |

零第三方依赖：driver 仅用 Node 内置模块 + Bun 内置 WebSocket/fetch 直连 Chrome DevTools Protocol
（`--remote-debugging-port=0`），不使用 Playwright / Puppeteer；不新增 `package.json`，不修改根配置、
生产 packages、docs、assets 或既有 spike/tests。页面不手写 GLSL、不做运行时 WGSL→GLSL 转译：本 spike
注入的 WGSL 唯一来源是 `assets/shaders/sprite-batch.wgsl`（driver 读取并在构建期以 JSON 字符串 define
注入；`assets/shaders` 中的 `mipmap-blit.wgsl` 仅计入 `shaderAssets` 资产列表与 `allWgsl` 校验）。

## 2. 前置条件

- Bun（实测 1.4.5）
- Chrome/Chromium（实测 macOS `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`，
  `Google Chrome 159.0.8154.59`）；可用 `CHROME_PATH=/abs/path` 覆盖；额外 flags 用 `CHROME_FLAGS`
- GPU/WebGPU 可用（本机 Apple Metal）；driver 默认传 `--headless=new` 与 `--enable-unsafe-webgpu`，
  **不传 `--disable-gpu`**
- 不需要 cargo / naga，不读取 `dist/`

## 3. 使用

```bash
export PATH="$HOME/.bun/bin:$HOME/.cargo/bin:$PATH"

# 人类可读摘要 + 退出码
bun run tools/spikes/webgpu-feasibility/run.ts

# JSON 报告（stdout 仅一个 JSON 对象，摘要/诊断走 stderr；--out 另存）
bun run tools/spikes/webgpu-feasibility/run.ts --json --out /tmp/webgpu-feasibility-report.json

# 有头模式 / 保留临时目录 / 帮助
bun run tools/spikes/webgpu-feasibility/run.ts --headless=false
bun run tools/spikes/webgpu-feasibility/run.ts --keep-temp --out /tmp/webgpu-feasibility-report.json
bun run tools/spikes/webgpu-feasibility/run.ts --help

# --json stdout 契约自检（会真实启动 Chrome；静态测试不调用）
bun run tools/spikes/webgpu-feasibility/check-json.ts

# 静态契约测试（不启动 Chrome）
bun test tests/webgpu-feasibility-spike.test.ts
```

行为：参数含 `--json`、`--out <file>`（或 `--out=<file>`）、`--headless=true|false`、`--keep-temp`、
`--help`/`-h`。`--help` 优先并只输出纯文本；未知参数/非法 `--headless=` 值报错退出 1（带 `--json` 时
stdout 仍输出失败 JSON）。临时目录 `mkdtemp(tmpdir()/vento-webgpu-feasibility-*)`，内含 `page.js`、
`index.html`、`profile/`；清理前校验必须是 `tmpdir()` 直接子目录且以 `vento-webgpu-feasibility-` 开头，
否则跳过并警告。SIGINT → 130，SIGTERM → 143，均先关闭 CDP/Chrome/服务/临时目录（`--keep-temp` 除外）。
超时：浏览器启动 20s，页面结果 60s。

## 4. JSON 报告字段

`run.ts --json` 的 stdout 是恰好一个 2 空格缩进的 JSON 对象（`--help` 除外）；诊断、摘要与错误说明走 stderr。

| 字段 | 类型 | 含义 |
|---|---|---|
| `spike` | `"webgpu-feasibility"` | 固定标识 |
| `evidenceLevel` | `"headless-browser-webgpu"` | 证据等级标识（level 2，不等于微信/Android/iOS/真机） |
| `ok` | boolean | 所有 `required` 检查通过且无页面错误；必须与 `exitCode === 0` 一致 |
| `exitCode` | 0 / 1 | 进程退出码 |
| `error` | string? | 失败时必填 |
| `browser` | `{path, version}` | 实际启动的浏览器与 `--version` 首行（`Google Chrome 159.0.8154.59`） |
| `chromeFlags` | string[] | 实际 Chrome 启动参数（含 `--headless=new`、`--enable-unsafe-webgpu`、`--user-data-dir=...`、`--window-size=640,480` 等，不含 URL） |
| `headless` | boolean | 是否 headless 模式 |
| `pageUrl` | string | 临时本地服务地址 `http://127.0.0.1:<port>/` |
| `shaderAssets` | `{dir, files:[{name,bytes}], allWgsl, spriteWgslBytes}` | 实际读取的 `assets/shaders`（校验仅 WGSL）与 `sprite-batch.wgsl` 字节数 |
| `bundleBytes` | number | Bun.build 输出的 `page.js` 字节数 |
| `durationMs` | number | 本次运行耗时（毫秒） |
| `tempDir` | string? | 仅 `--keep-temp` 时出现 |
| `page` | object | 页面结果：`ok`、`checks[]`、`facts`、`canvasFormat`、`offscreenReadback`、`uploads`、`spriteWgsl`、`pixels`、`diagnostics`、`error?` |
| `diagnostics` | `{consoleLines, exceptions}`? | 页面 console / 未捕获异常尾部（有则出现） |

`page.checks[]` 每项 `{name, category: 'required' | 'observation', pass, expected, actual, detail?}`。
`page.ok = true` 仅要求所有 `required` 检查通过且无 `error`；`observation` 检查的 `pass` 表示「探测完成」，
其真实支持/拒绝事实记录在 `actual` 中（如 canvas 格式是否可用、nearest sampler 是否被拒绝、对齐错误信息）。
`validateWebGPUFeasibilityReport(report, exitCode?)` / `validateWebGPUFeasibilityResult(result)` 校验
spike/证据等级/ok 与 exitCode 一致/失败含 error/必需字段与结构/checks 非空且名称不重复/required 失败不得
`ok: true` 等。

## 5. 检查项清单（当前 38 项：15 required + 23 observation，2026-12-16 全部通过）

| 分类 | 检查名 | 本次 |
|---|---|---|
| required | `env.navigator-gpu`、`env.adapter`、`env.device` | PASS |
| observation | `env.preferred-canvas-format`、`env.error-scope`、`env.create-render-pipeline-async` | PASS |
| observation | `canvas.resources-before-configure`、`canvas.context-webgpu`、`canvas.configure-rgba8unorm`、`canvas.configure-bgra8unorm`、`canvas.readback-rgba8unorm`、`canvas.readback-bgra8unorm` | PASS |
| required | `offscreen.readback-rgba8-clear` | PASS |
| required | `async-readback.row-order-top-left`、`async-readback.subregion-origin`、`async-readback.padding-width-3`、`async-readback.padding-width-4`、`async-readback.padding-width-5` | PASS |
| observation | `async-readback.bytes-per-row-not-256`、`async-readback.map-without-copy` | PASS |
| required | `upload.write-buffer-aligned-4` | PASS |
| observation | `upload.write-texture-unpadded-row`、`upload.write-buffer-unaligned-offset`、`upload.write-buffer-unaligned-length`、`offscreen.rgba16float-renderable` | PASS |
| required | `sprite-wgsl.shader-module`、`sprite-wgsl.pipeline-linear-filtering`、`sprite-wgsl.bindgroup-linear-filtering`、`sprite-wgsl.draw-gl-uv-convention`、`sprite-wgsl.alpha-blend` | PASS |
| observation | `sprite-wgsl.pipeline-nearest-filtering`、`sprite-wgsl.pipeline-nearest-non-filtering`、`sprite-wgsl.bindgroup-nearest-filtering`、`sprite-wgsl.bindgroup-nearest-non-filtering`、`sprite-wgsl.linear-filter-center`、`sprite-wgsl.draw-webgpu-uv-convention`、`sprite-wgsl.nearest-non-filtering-draw`、`sprite-wgsl.nearest-filtering-draw` | PASS |

`page.facts` 记录 adapter info、features、limits、preferredCanvasFormat、errorScope/async pipeline 方法存在性、
userAgent、`uncapturederror` 监听等；`page.canvasFormat` 记录 canvas 尺寸、当前纹理信息、rgba8unorm /
bgra8unorm 的 configure 与读回结果/错误/通道字节；`page.offscreenReadback` 记录离屏清屏、行序、子区域、
宽度 3/4/5 padding、非 256 bytesPerRow 拒绝、map-without-copy 等；`page.uploads` 记录 writeTexture /
writeBuffer 对齐 / rgba16float；`page.spriteWgsl` 记录编译信息、sampler 布局/管线/BindGroup/绘制像素/
blend/UV 约定；`page.pixels` 保存关键像素样本；`page.diagnostics` 记录 uncaptured errors、device lost、清理。

## 6. 本次实测原始数据摘要（2026-12-16）

- 运行命令：`bun run tools/spikes/webgpu-feasibility/run.ts --json --out /tmp/webgpu-feasibility-report.json`
- 进程退出码：`0`；`ok: true`；checks **38/38 PASS**（required 15/15）；`browser.version: "Google Chrome 159.0.8154.59"`；
  `bundleBytes: 90340`；`shaderAssets: {files:[{name:"mipmap-blit.wgsl", bytes:4186},{name:"sprite-batch.wgsl", bytes:1319}], allWgsl:true, spriteWgslBytes:1319}`
- `--json` 自检：`bun run tools/spikes/webgpu-feasibility/check-json.ts` → `json ok (ok=true, exit=0)`
- canvas `rgba8unorm` / `bgra8unorm`：configure 均无 error；读回 topLeft/center/bottomRight 分别
  `[64,128,191,255]` / `[191,128,64,255]`；当前纹理 64×32、format 与配置一致
- 离屏：64×32 rgba8unorm clear 读回 `[64,128,191,255]`；width 3/4/5 padding 244/240/236（`bytesPerRow=256`,
  `bufferSize=512`，padding 全 0）；subregion origin (1,1) 2×2 像素全部匹配；行序红/绿/蓝/白无翻转
- 对齐/错误：`bytesPerRow=16` → `bytesPerRow (16) is not a multiple of 256.`；writeTexture bytesPerRow 16
  成功；writeBuffer offset 2 → `BufferOffset (2) is not a multiple of 4.`；byteLength 6 → 同步 TypeError
- WGSL：`compilationInfo` messages `[]`、0 error；3 个 pipeline 经 `createRenderPipelineAsync` 创建成功；
  nearest + filtering bindGroup 创建成功无 error；GL UV 四象限 `[0,128,0,255]` / `[255,128,255,255]` /
  `[0,0,255,255]` / `[255,0,0,255]`，中心 `[96,80,120,255]`；WebGPU UV 四象限 `[0,0,255,255]` /
  `[255,0,0,255]` / `[0,128,0,255]` / `[255,128,255,255]`，中心 `[96,48,135,255]`；nearest filtering
  draw 中心 `[0,128,0,255]`；alpha blend `[128,128,255,255]`
- 清理：`destroyedCount: 17`、`errors: []`、`uncapturedErrors: []`、`deviceLost: null`

## 7. 未覆盖范围（不要把这些当作已验收）

- **微信小游戏 WebGPU**：仅 Android、WGSL-only、无 MRT/异步管线编译/`timestampWrites`/`popErrorScope`、
  单 device、必须先 `context.configure` 创建资源、同 Canvas 不能与 WebGL 共存等限制（见 `AGENTS.md §6.1`、
  `docs/adr/0024`、`docs/vendor/wechat-minigame/`）；本 spike 未运行微信开发者工具或真机。
- **其他平台/浏览器**：未验证 Android WebView、iOS Safari、Firefox/Safari/Edge、SwiftShader/其他 GPU 驱动；
  仅 Chrome 159 macOS Apple Metal。
- **引擎 `WebGPUDevice` 集成**：未经过 `packages/graphics` 的 `WebGPUDevice` / `readPixelsAsync` / 截图 /
  RenderGraph，仅以原始 WebGPU API 按 G4b-1 描述符契约验证；G4b-2b 真实异步回读实现尚未验证。
- **渲染特性**：MSAA、MRT、depth/stencil（含采样）、mipmap 生成、storage buffer/texture、compute、
  indirect draw、timestamp query、多帧 swapchain present / resize、device lost 恢复均未覆盖；
  `rgba16float` 仅 clear-only 验证，未做像素回读；`bgra8unorm` 未做绘制（仅 canvas clear 回读）。
- **性能与跨设备**：无帧时间/draw call/内存数据；Apple Metal 桌面 GPU 结果不代表中低端移动 GPU。
- **`--enable-unsafe-webgpu` 必要性**：未纳入 driver 自动对比；仅手动一次性 `--dump-dom` 探测显示 Chrome 159
  macOS 去掉 flag 仍暴露 `navigator.gpu`。

## 8. 复现与排查提示

- 若 `navigator.gpu` 不可用，确认 Chrome 版本/GPU 与 flags（默认含 `--enable-unsafe-webgpu`，勿加
  `--disable-gpu`）；可尝试 `CHROME_FLAGS="--use-angle=metal"`。
- 报告无 `page` 时通常是 Chrome 启动/打包失败，stderr 摘要会附带 Chrome stderr 尾部；页面 console/异常
  进入 `diagnostics`。
- `--keep-temp` 保留 `page.js`（可检查注入的 WGSL 字符串）、`index.html`、`profile/` 便于排查。
- 页面与驱动均无第三方依赖；`assets/shaders` 出现非 `.wgsl` 文件时 driver 会报错退出（保证 WGSL 单一事实来源）。
