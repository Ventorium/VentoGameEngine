# WebGL2 真实浏览器冒烟 spike

> 状态：spike（可运行、可验证，未接入 CI / package.json）｜ 实测日期：2026-12-15（initial）/ 2026-12-16（limits + stride）
> 目的：为 WebGL2 L0 后端的「真实浏览器像素测试」验证一条**零新增 npm 依赖**的可行路线，并把 WebGL2 limits / stride 平台事实固化成可复现的 JSON 证据。
> 不在本目录之外修改任何仓库文件；不实现 WebGL2 后端；不接 `packages/graphics`。

## 文件

| 文件 | 作用 |
|---|---|
| `run.ts` | Bun 驱动：静态服务 + 启动 headless Chromium + 原生 CDP（Bun 内置 WebSocket）+ 断言 + 退出码 |
| `check-json.ts` | `--json` stdout 契约自检：运行 `run.ts --json`，用 `JSON.parse` 验证 stdout 只有一个 JSON 对象，并核对 `ok` / `exitCode` 与进程退出码一致；WebGL2 可用时还校验 limits / caps / stride 证据字段存在且已实际查询 |
| `page.js` | 在真实浏览器里创建 `webgl2` context、探测 limits / caps / stride、清屏、`readPixels`、编译/链接生成物 GLSL |
| `index.html` | 最小宿主页面（脚本同源加载） |
| `README.md` | 本文件：用法、实测结果、限制与证据等级 |

没有任何第三方依赖：没有 Playwright / Puppeteer / Chrome 驱动库，也没有修改 `bun.lock`。
CDP 由 Chrome 自带的 `--remote-debugging-port` 提供，驱动侧只用 Bun 内置的 `WebSocket` 和 `fetch`。

## 运行

前置条件：

- Bun（本机 1.4.5）
- 一个真实 Chromium/Chrome 可执行文件
- 生成物着色器（`dist/shaders/`，已 gitignore）。缺失时先运行：

  ```sh
  bun run build:shaders
  ```

运行：

```sh
bun tools/spikes/webgl2-smoke/run.ts
# 机器可读完整报告（stdout 只有一个 JSON 对象；人类摘要走 stderr）
bun tools/spikes/webgl2-smoke/run.ts --json
# CI 严格要求着色器编译/链接通过（生成物缺失也算失败）
bun tools/spikes/webgl2-smoke/run.ts --require-shaders
# 自检 --json stdout 是否可被 JSON.parse 且退出码一致（可转发驱动参数）
bun tools/spikes/webgl2-smoke/check-json.ts --require-shaders
```

## `--json` 输出契约

- `--json` 时 **stdout 只包含一个 JSON 对象**（2 空格缩进，无人类摘要、无日志）。
  人类摘要与所有诊断（Chrome stderr 尾部、警告、失败说明）改走 **stderr**。
- 无 `--json` 的默认模式保持原样：人类摘要仍输出到 stdout。
- 只要 `--json` 被识别，**任何失败也输出一个 JSON 对象**（参数错误、找不到浏览器、
  Chrome 启动失败、页面/像素/着色器失败等）；退出码与报告里的 `exitCode` 一致。
- 报告字段：`spike`、`evidenceLevel`、`ok`、`exitCode`、`error?`、`browser?`、
  `args?`、`pageUrl?`、`shaderArtifacts?`、`page?`。成功和页面级失败时 `page` 是
  `page.js` 的完整结果（`webgl2` / `pixel` / `shaders` / `failure`）；
  `webgl2` 内新增 `limits` / `caps` / `stride`（见下一节）。
- `--help` 优先于 `--json`：它仍向 stdout 打印纯文本帮助。CI 不要把两者混用。
- 验证 stdout 纯净性的最小命令（不新增依赖）：

  ```sh
  bun tools/spikes/webgl2-smoke/run.ts --json --require-shaders |
    bun -e 'const t=await Bun.stdin.text(); const r=JSON.parse(t); console.log("json ok", r.ok, r.exitCode)'
  ```

  或运行同目录自检脚本（它把驱动子进程的退出码作为自己的退出码，
  所以 `--disable-webgl2` 这类反向用例仍可验证“失败 JSON 可解析”）：

  ```sh
  bun tools/spikes/webgl2-smoke/check-json.ts --require-shaders
  # 反向：退出码 1，但 stdout 仍是可解析的失败报告
  CHROME_FLAGS="--disable-webgl2" bun tools/spikes/webgl2-smoke/check-json.ts
  ```

`--json` 的成功只代表**本机 headless Chromium 的 CI 级证据**，不代表真机通过（见下文证据等级）。

## limits / caps / stride 报告字段（2026-12-16 新增）

新增字段都挂在 `page.webgl2` 下（保持既有顶层结构不变）。所有值都来自真实
`WebGL2RenderingContext` 的调用结果，**没有把期望值写死**；查询失败时记录 `null`、
`glError` 或 `threw`。

- `limits`：`{ tested, source: 'gl.getParameter', parameters }`。
  `parameters` 的键是 WebGL2 常量名，值是
  `{ pname, constantPresent, value, glError, threw?, extraErrors?, extension?, extensionAvailable? }`。
  采集的 13 个参数：`MAX_TEXTURE_SIZE`、`MAX_VERTEX_ATTRIBS`、`MAX_TEXTURE_IMAGE_UNITS`、
  `MAX_VERTEX_TEXTURE_IMAGE_UNITS`、`MAX_COMBINED_TEXTURE_IMAGE_UNITS`、
  `MAX_UNIFORM_BUFFER_BINDINGS`、`MAX_UNIFORM_BLOCK_SIZE`、`MAX_VERTEX_UNIFORM_BLOCKS`、
  `MAX_FRAGMENT_UNIFORM_BLOCKS`、`UNIFORM_BUFFER_OFFSET_ALIGNMENT`、`MAX_COLOR_ATTACHMENTS`、
  `MAX_DRAW_BUFFERS`、`MAX_SAMPLES`。另有 `MAX_TEXTURE_MAX_ANISOTROPY_EXT`：
  只有在 `EXT_texture_filter_anisotropic` 可用（`extensionAvailable: true`）时才会查询。
- `caps`：`{ tested, extensions }`。`extensions.EXT_color_buffer_float` 与
  `extensions.EXT_texture_filter_anisotropic` 各自记录
  `{ extension, available, glError, threw }`；`available` 来自真实的 `gl.getExtension(name) !== null`。
- `stride`：`{ tested, maxVertexAttribStrideConstant, getParameterQuery, attempts, setup, cleanup }`。
  - `maxVertexAttribStrideConstant`：`gl.MAX_VERTEX_ATTRIB_STRIDE` 的实测存在性
    （`{ name, constant: 0x82E5, present, type, value }`）。
  - `getParameterQuery`：在同一个 context 上实际调用 `gl.getParameter(0x82E5)` 的结果
    （`{ pname, queried: true, value, returnedNull, glError, threw }`），随后立即用
    `getError()` 记录并清空该错误。0x82E5 是 GLES 3.1 / GL 4.4 的常量，
    此查询**只用于取证**，不是推荐查询路径。
  - `attempts`：在临时 VAO + ARRAY_BUFFER（4096 字节）上对
    `vertexAttribPointer(0, 4, FLOAT, false, stride, 0)` 依次尝试
    `stride = 252 / 255 / 256`；每项记录 `stride`、`call`、`glError`、`accepted`、
    `errorsBefore`、`leftoverErrors`。
  - `setup` / `cleanup`：临时 VAO、buffer 的创建与删除结果，以及清理后的
    `glErrorAfterCleanup` 数组（应为空）。探测结束会清空 GL 错误队列，
    后面的 `clear` / `readPixels` / GLSL 检查只观察自身的错误。

退出码：

- `0`：获得真实 WebGL2 context，`readPixels` 精确等于 `[12, 34, 56, 255]`；生成物着色器编译/链接通过（若生成物缺失则状态为 `SKIPPED`，默认仍 exit 0，`--require-shaders` 下 exit 1）。
- `1`：找不到浏览器、启动失败、无 WebGL2、像素不一致、着色器编译/链接失败或参数错误。
- `130`：收到 `SIGINT`（清理 Chrome / 本地服务 / 临时 profile 后退出）。
- `143`：收到 `SIGTERM`（清理后退出）。

环境变量：

| 变量 | 说明 |
|---|---|
| `CHROME_PATH` | 显式指定浏览器可执行文件（Chrome / Chromium / Chrome for Testing 等）；指向不存在或不可执行文件时直接失败，不回退到自动发现 |
| `CHROME_FLAGS` | 追加 Chrome 参数（空白分隔），如 `--use-angle=swiftshader --enable-unsafe-swiftshader` |
| `SPIKE_SHADER_DIR` | 覆盖生成物目录（默认 `<repo>/dist/shaders`） |
| `PLAYWRIGHT_BROWSERS_PATH` | 覆盖 Playwright 缓存根目录（默认 `~/Library/Caches/ms-playwright`） |

浏览器自动发现顺序：macOS `/Applications` 下的 Chrome / Chromium / Edge → Playwright 缓存中的
`chromium-*/chrome-mac*`（Chrome for Testing / Chromium）→ Linux/Windows 常见安装路径与 `PATH`。
缓存目录里的 Chrome for Testing 可以直接使用，**不需要安装 Playwright 包**。

浏览器启动参数（固定部分）：

```text
--headless=new --remote-debugging-port=0 --user-data-dir=<temp>
--no-first-run --no-default-browser-check --disable-background-networking
--disable-component-update --disable-sync --disable-extensions
--disable-default-apps --mute-audio --hide-scrollbars --window-size=64,64
```

页面通过同源 `fetch` 读取 `<repo>/dist/shaders/basic.{vertex,fragment}.webgl2.glsl` 和
`basic.webgl2.meta.json`。页面**不包含任何手写 GLSL**；driver 每次运行使用新的临时 profile 目录，
结束后终止 Chromium 并清理该目录。

## 清理与信号处理

- 每次运行用 `mkdtempSync` 在系统临时目录创建专属 profile：`vento-webgl2-spike-XXXXXX`，
  Chrome 通过 `--user-data-dir` 使用它，不触碰用户现有的 Chrome profile。
- 正常结束、异常、`Bun.spawn` 同步抛错、页面超时、以及 `SIGINT` / `SIGTERM`，都走同一套
  幂等清理：关闭 DevTools WebSocket → `SIGTERM` Chrome（3 秒未退出则 `SIGKILL`）→
  关闭本地静态服务 → 删除临时 profile（删除带重试）。
- 删除前会校验目标必须是 `os.tmpdir()` 的**直接子目录**且 basename 以
  `vento-webgl2-spike-` 开头；否则拒绝删除。因此不会清理用户原有目录（即使传错路径）。
- 收到信号后先清理再退出：`SIGINT` → 130，`SIGTERM` → 143。第二次信号会立即退出
  （此时不保证清理完成）。
- **无法保证的情况**：`SIGKILL`、进程崩溃、断电等绕过了清理逻辑；这种情况下可能需要手工
  结束 Chrome 并删除 `vento-webgl2-spike-*` 目录。
- 清理失败只打印警告，不覆盖原本的通过/失败退出码。

## 实测结果（2026-12-15 / 2026-12-16，本机 macOS / Apple M3）

### 1. 系统 Chrome，默认参数

```sh
bun tools/spikes/webgl2-smoke/run.ts --json
```

- 浏览器：`/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`
- 版本：`Google Chrome 159.0.8154.59`（页面 UA 为 `HeadlessChrome/159.0.0.0`）
- 参数：上面的固定参数，无额外 `CHROME_FLAGS`
- `getContext('webgl2')`：**可用**
  - `VERSION`：`WebGL 2.0 (OpenGL ES 3.0 Chromium)`
  - `SHADING_LANGUAGE_VERSION`：`WebGL GLSL ES 3.00 (OpenGL ES GLSL ES 3.0 Chromium)`
  - `WEBGL_debug_renderer_info`：`Google Inc. (Apple) / ANGLE (Apple, ANGLE Metal Renderer: Apple M3, Unspecified Version)`
  - 支持的扩展：37 个
- `readPixels`：期望 `[12, 34, 56, 255]`，实际 `[12, 34, 56, 255]`，`gl.getError()` = `NO_ERROR`
- 生成物着色器：
  - vertex `basic.vertex.webgl2.glsl`（898 bytes）：`#version 300 es`，编译通过，info log 为空
  - fragment `basic.fragment.webgl2.glsl`（685 bytes）：`#version 300 es`，编译通过，info log 为空
  - program 链接通过，info log 为空
  - 反射结果与 meta 对得上：顶点属性 `_p2vs_location0` (location 0) / `_p2vs_location1` (location 1)；
    UBO `Globals_block_0Vertex` (index 0) 与 `Globals_block_0Fragment` (index 1)，两者 `UNIFORM_BLOCK_DATA_SIZE = 80`；
    sampler `_group_0_binding_1_fs` 的 `UNIFORM_BLOCK_INDEX = -1`
- 退出码：**0**

### 2. Playwright 缓存里的 Chrome for Testing，默认参数

```sh
CHROME_PATH="$HOME/Library/Caches/ms-playwright/chromium-1234/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing" \
  bun tools/spikes/webgl2-smoke/run.ts
```

- 浏览器：`~/Library/Caches/ms-playwright/chromium-1234/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`
- 版本：`Google Chrome for Testing 151.0.7922.34`
- `getContext('webgl2')`：可用；renderer 同为 `ANGLE (Apple, ANGLE Metal Renderer: Apple M3, Unspecified Version)`；扩展 36 个
- `readPixels`：`[12, 34, 56, 255]` → `[12, 34, 56, 255]`；着色器编译/链接通过
- 退出码：**0**

### 3. SwiftShader 软件渲染兜底（CI 无 GPU 时）

```sh
CHROME_FLAGS="--use-gl=angle --use-angle=swiftshader --enable-unsafe-swiftshader" \
  bun tools/spikes/webgl2-smoke/run.ts
```

- 浏览器：系统 Chrome 159.0.8154.59
- renderer：`ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (LLVM 10.0.0) (0x0000C0DE)), SwiftShader driver)`
- WebGL2 可用；`readPixels` 精确通过；着色器编译/链接通过；退出码 **0**

> SwiftShader 只能证明命令语义与着色器编译可用，**不能**用于性能或目标 GPU 驱动兼容性的结论。

### 4. 失败诊断（反向验证）

- `CHROME_FLAGS="--disable-webgl2"`：
  `getContext('webgl2')` 返回 `null`；`webglcontextcreationerror` 给出
  `disabled by enterprise policy or commandline switch`；pixel 为 `NOT RUN`，result `FAIL`，退出码 **1**。
- `CHROME_PATH=/nonexistent/Chrome`：打印 `CHROME_PATH does not point to a file`，退出码 **1**。
- `SPIKE_SHADER_DIR=<空目录>`：context/像素仍通过；shader 状态 `SKIPPED` 并提示
  `Run "bun run build:shaders"`，退出码 **0**；同一命令加 `--require-shaders` 后退出码 **1**。

### 5. `--json` 与清理加固的实测（2026-12-15）

- `bun tools/spikes/webgl2-smoke/run.ts --json --require-shaders | bun -e '...JSON.parse...'`：
  stdout 可被 `JSON.parse`，报告 `ok=true` / `exitCode=0`，管道退出码 **0**；人类摘要只在 stderr。
- 默认模式：人类摘要仍完整输出到 stdout，退出码 **0**；`--help` 退出码 **0**，输出与原来一致。
- 失败时的 JSON：
  - `CHROME_PATH=/nonexistent/Chrome --json`：stdout 仍是单个 JSON 对象（`ok=false`、
    `exitCode=1`、`error` 字段），退出码 **1**，stderr 为诊断；没有创建 profile、没有 Chrome 进程。
  - `CHROME_FLAGS="--disable-webgl2" --json`：退出码 **1**，报告 `webgl2.available=false`、
    shader `SKIPPED`；运行后无 `vento-webgl2-spike-*` 目录、无残留 Chrome 进程。
  - `CHROME_PATH` 指向不可执行文件（`Bun.spawn` 同步抛错）：退出码 **1**，临时 profile 已删除、
    本地静态服务端口已关闭（加固前这种情况下服务和 profile 会残留）。
- 信号：用仅用于测试的“慢启动 Chrome 替身”（不提交到仓库）让驱动停留在等待阶段，
  发送 `SIGINT` / `SIGTERM`，退出码分别为 **130** / **143**；退出后临时 profile 已删除、
  本地探测端口已关闭、被启动的子进程已结束。
- 检查方式：`find "$TMPDIR" -maxdepth 1 -name 'vento-webgl2-spike-*'` 无结果；
  `pgrep -fl 'vento-webgl2-spike-'` 无结果；`lsof -a -p <driver pid> -iTCP -sTCP:LISTEN`
  在退出后检查端口已关闭。

### 6. limits / caps / stride 实测（2026-12-16）

运行方式（宿主 GPU 与 SwiftShader 各跑一次）：

```sh
bun tools/spikes/webgl2-smoke/run.ts --json --require-shaders
CHROME_FLAGS="--use-gl=angle --use-angle=swiftshader --enable-unsafe-swiftshader" \
  bun tools/spikes/webgl2-smoke/run.ts --json --require-shaders
```

环境：系统 `Google Chrome 159.0.8154.59`，`--headless=new`；宿主 GPU 的
`WEBGL_debug_renderer_info` 为 `Google Inc. (Apple) / ANGLE (Apple, ANGLE Metal Renderer: Apple M3, Unspecified Version)`，
SwiftShader 为 `Google Inc. (Google) / ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (LLVM 10.0.0) (0x0000C0DE)), SwiftShader driver)`。
以下数值都是 `page.webgl2.limits.parameters.<name>.value` 的实际输出：

| 参数 | Chrome 159 headless，ANGLE Metal (Apple M3) | Chrome 159 headless，SwiftShader |
|---|---:|---:|
| `MAX_TEXTURE_SIZE` | 16384 | 8192 |
| `MAX_VERTEX_ATTRIBS` | 16 | 16 |
| `MAX_TEXTURE_IMAGE_UNITS` | 16 | 32 |
| `MAX_VERTEX_TEXTURE_IMAGE_UNITS` | 16 | 32 |
| `MAX_COMBINED_TEXTURE_IMAGE_UNITS` | 32 | 64 |
| `MAX_UNIFORM_BUFFER_BINDINGS` | 32 | 72 |
| `MAX_UNIFORM_BLOCK_SIZE` | 16384 | 65536 |
| `MAX_VERTEX_UNIFORM_BLOCKS` | 16 | 14 |
| `MAX_FRAGMENT_UNIFORM_BLOCKS` | 16 | 14 |
| `UNIFORM_BUFFER_OFFSET_ALIGNMENT` | 16 | 256 |
| `MAX_COLOR_ATTACHMENTS` | 8 | 6 |
| `MAX_DRAW_BUFFERS` | 8 | 6 |
| `MAX_SAMPLES` | 4 | 4 |
| `MAX_TEXTURE_MAX_ANISOTROPY_EXT` | 16 | 16 |

`caps`：两个 renderer 的 `EXT_color_buffer_float` 与 `EXT_texture_filter_anisotropic` 均为 `available: true`。
**这些 limits 是驱动/渲染器相关值，不能把某一台的数字当成平台常量**（上表两列已经不同）。

`stride` 证据（两个 renderer 结果一致）：

- `gl.MAX_VERTEX_ATTRIB_STRIDE`：`present: false`、`type: "undefined"`、`value: null`。
- `gl.getParameter(0x82E5)`：返回 `null`，`glError: "INVALID_ENUM"`；错误已被记录并清空。
- `vertexAttribPointer(0, 4, FLOAT, false, stride, 0)`：

  | stride | `glError` | `accepted` |
  |---:|---|---|
  | 252 | `NO_ERROR` | true |
  | 255 | `INVALID_OPERATION` | false |
  | 256 | `INVALID_VALUE` | false |

- 临时 VAO / ARRAY_BUFFER 均已删除，`cleanup.glErrorAfterCleanup: []`，随后 `pixel.glError` 仍为 `NO_ERROR`。

与仓库文档的关系：`docs/architecture/07-graphics-abstraction.md` §13 与
`docs/platform/web-and-android.md` 记录「WebGL2 stride 上限 255，按引擎 4 字节对齐后有效 252，
查询 `MAX_VERTEX_ATTRIB_STRIDE` 会 `INVALID_ENUM`」。本次实测与这些结论一致，并补充了**旧文档未记录的
错误码细节**：stride=255 虽然数值上不超过 WebGL2 的 255 硬上限，但 `FLOAT` 属性要求 stride 4 字节对齐，
实际调用返回 `INVALID_OPERATION`（不是 `NO_ERROR`）；因此引擎取 252 是必要的，不是保守取整。
依据：[WebGL 2.0 §Vertex Attribute Data Stride](https://registry.khronos.org/webgl/specs/latest/2.0/#VERTEX_STRIDE)
与 [WebGL §Buffer Offset and Stride Requirements](https://registry.khronos.org/webgl/specs/latest/1.0/#BUFFER_OFFSET_AND_STRIDE)
（stride 必须是数据类型大小的倍数）。
255/252 与 `INVALID_OPERATION` 错误码已同步到 `docs/platform/web-and-android.md` 与 `docs/architecture/07-graphics-abstraction.md` §13。

## 证据等级（重要）

本 spike 的结论**严格限定**为：

> 本机 headless Chrome（Chromium 151/159）的真实 WebGL2 实现可以创建 context、执行 clear/readPixels，
> 读取 limits、记录 stride 错误行为，并编译/链接当前构建链生成的 GLSL ES 3.00 着色器。

它**不等于**以下任何一项：

- 真机 / Android WebView 验证；
- 微信小游戏 / 抖音小游戏验证；
- iOS Safari / 移动端 GPU 驱动验证；
- 性能验收（尤其 SwiftShader 路径）。

后续验收分级建议（由弱到强）：

| 等级 | 形态 | 能证明什么 | 不能证明什么 |
|---|---|---|---|
| 0 | Null 后端 / Headless 逻辑模拟 | 状态机、数据结构、命令记录 | 任何 GPU/像素事实 |
| 1 | 单测 fake GL / mock GL | API 调用映射、参数校验、错误路径 | 真实 GLSL 编译、驱动接受度、真实像素 |
| 2 | **本 spike：headless 真实浏览器 + WebGL2** | 浏览器真实 WebGL2 管线、着色器编译器、readPixels；CI 级可重复门槛 | 目标手机/微信/WebView、真实 GPU 驱动、性能 |
| 3 | 目标真机（Android WebView / 微信 / 抖音 / iOS Safari 等） | 目标平台、GPU 驱动、内存/热/后台节流等实际行为 | — |

注意：等级 2 中**软件渲染**（SwiftShader）与**宿主 GPU**（本机为 ANGLE Metal）应分别记录；前者对驱动兼容性和
性能的证据力更弱。等级 3 的通过必须附设备/系统/WebView 版本、GPU 驱动（或 renderer 字符串）和运行日期。
不得把等级 0/1/2 的结果写成"真机通过"（AGENTS.md 红线）。

## 已知限制

- 渲染路径仍只覆盖**默认帧缓冲的 clear + readPixels**；未覆盖 Framebuffer + Texture 的 RenderTarget、纹理上传、
  draw call、Blend、深度、MSAA、扩展行为。2026-12-16 新增的 limits / caps / stride 只是
  `getParameter` / `getExtension` / `vertexAttribPointer` 探测，不代表 WebGL2 后端实现通过。
- 着色器只验证**编译/链接和反射**，没有用生成的 program 实际绘制并回读；UBO/sampler 的绑定语义尚未验证。
- 着色器源是当前仓库唯一的共享 fixture（`tests/fixtures/shaders/valid/basic.wgsl`）经 naga 生成的 GLSL，
  不是未来全部真实着色器集合；它验证的是"构建链生成物 + 真实 WebGL2 编译器"的兼容性。
- 页面使用 `alpha: false, antialias: false, preserveDrawingBuffer: true` 的测试导向上下文属性，
  不代表生产 WebGL2 后端的最终属性选择。
- 未接入测试框架 / package.json / CI；没有 golden image 双后端比对。
- 未验证 context loss/restore、多 GPU、CPU/热节流等场景。
- `WEBGL_debug_renderer_info` 在部分 Chromium 构建中可能不可用；驱动会把该情况如实记录为 `unavailable`，
  不会用 `vendor/renderer` 的通用值冒充具体 GPU。
- 本目录的 HTML/JS 直接使用 DOM；它不属于 `packages/graphics`，也没有违反"graphics 不得依赖 DOM"的边界。

## 后续建议

1. **上下文注入边界**：WebGL2 后端应接受外部注入的 `WebGL2RenderingContext`（由 Browser Platform Adapter 创建），
   `packages/graphics` 不触碰 DOM；本 spike 的页面逻辑应留作黑盒验收脚本，不直接变成后端代码。
2. **扩展像素测试**：加入 FBO/Texture RenderTarget 的 clear+readPixels、用生成物 UBO+sampler 绘制并回读、
   viewport/scissor/blend/depth 等 L0 行为；失败时打印 `readPixels`、`gl.getError()` 与 shader info log。
3. **CI 化**：固定 Chrome for Testing 版本（例如复用/预置 Playwright 缓存，或系统包），设置 `CHROME_PATH`，
   先 `bun run build:shaders`，再运行 `run.ts --require-shaders --json > report.json`（stdout 是纯 JSON，
   人类诊断在 stderr），用 `JSON.parse` 或 `check-json.ts` 校验报告与退出码；
   至少保留一个 SwiftShader 任务和一个宿主 GPU 任务。CI 通过仍只是证据等级 2，不等于真机。
4. **真机验收**：单独维护 Android WebView / 微信 / 抖音 / iOS 的真机矩阵，记录 WebView 版本、系统版本、
   GPU renderer 字符串、日期和失败诊断；headless 结果不能替代这些验收。
5. **双后端 golden image**：等 WebGPU 后端落地后，用相同场景在 WebGL2 与 WebGPU 上做像素一致性比较，
   并把色彩空间/精度/采样差异写清。
