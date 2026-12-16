# `tools/spikes/environment-demo` — 环境 Demo 真实浏览器 Spike

P3 环境系统验收切片的真实浏览器驱动：构建环境 WGSL / GLSL 资产、打包 `examples/environment-demo`、
启动真实 Chrome（CDP over Bun 内置 WebSocket + fetch，**零第三方依赖**）、收集页面结果与诊断、
校验报告契约并输出单个 JSON 报告。

## 证据等级（如实声明）

- **证据等级 2**（`level 2`）：本机 headless Chrome 真实 WebGPU + 真实 WebGL2。
  证据枚举值：`headless-browser-dual-backend`。
- 实测日期：**2026-12-16**；主机：macOS arm64 / darwin；Bun 1.4.5；
  浏览器：**Google Chrome 159.0.8154.59**（`/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`），
  flags 含 `--headless=new --enable-unsafe-webgpu --remote-debugging-port=0`；
  WebGPU adapter：`apple` / `metal-3` / `isFallbackAdapter: false`；
  WebGL2：`WebKit WebGL` / `WebGL 2.0 (OpenGL ES 3.0 Chromium)`。
- **未验证**：WeChat 小游戏（微信 WebGPU 仅 Android 且无 MRT / 异步管线编译 / `popErrorScope` 等）、
  Android WebView、iOS、真机、真实美术资产、音频、性能基线。headless Chrome 通过 ≠ 真机通过；
  本报告数字不代表任何手机 / 小游戏平台性能。

## 文件

```
tools/spikes/environment-demo/
  run.ts        真实 Chrome 驱动：构建 WGSL→GLSL、Bun.build 打包页面、Bun.serve、CDP、报告、清理
  check-json.ts 报告/页面校验器（validateEnvironmentDemoReport / validateEnvironmentDemoPageResult）
                + --json 自检（spawn run.ts --json 并校验 stdout 为单个 JSON 对象）
  README.md     本文件
```

> 不依赖 puppeteer / playwright / selenium。Chrome 通过可执行文件直接启动，CDP 使用 `fetch`
> 与 `WebSocket`（Bun 内置）。临时目录前缀 `vento-environment-demo-`，默认清理，`--keep-temp` 保留。

## 用法

```bash
bun run tools/spikes/environment-demo/run.ts --help
bun run tools/spikes/environment-demo/run.ts --json --out /tmp/environment-demo-report.json
bun run tools/spikes/environment-demo/run.ts --headless=false --keep-temp
bun run tools/spikes/environment-demo/check-json.ts
```

`--headless=true|false` 控制 headless 或 headed Chrome（默认 `true`）；`--out` 可写任意路径。

### CLI

| 开关 | 说明 |
|---|---|
| `--json` | stdout **只输出**一个 JSON 对象；人类摘要与诊断写 stderr |
| `--out <file>` | 同时把 JSON 报告写到 `<file>`（任意模式；自动创建父目录） |
| `--headless=true\|false` | 启动 headless Chrome（默认 `true`）或 headed |
| `--keep-temp` | 保留临时运行目录（打包页面、着色器产物、Chrome profile） |
| `--help`, `-h` | 打印帮助（`--help` 优先，纯文本 stdout） |

### 环境变量

- `CHROME_PATH`：显式指定 Chrome / Chromium 可执行文件（必须存在，否则报错）。
  否则自动探测：macOS `/Applications/Google Chrome.app` / Chromium / Edge、Linux
  `google-chrome` / `chromium`、Windows Chrome、Playwright 缓存、`PATH`。
- `CHROME_FLAGS`：额外 Chrome flags（空白分隔），例如 `--use-angle=metal`。

### 退出码

- `0`：页面 `ok: true` 且全部 checks 通过（报告 `ok === (exitCode === 0)`）。
- `1`：参数 / 构建 / 浏览器 / 页面检查 / 报告校验 / 清理失败。
- `130` / `143`：收到 `SIGINT` / `SIGTERM`，先清理 Chrome、server、临时目录再退出。

## 驱动流程

1. **临时目录**：`mkdtempSync(join(tmpdir(), 'vento-environment-demo-'))`。
2. **着色器（每次全新构建，不依赖 `dist/`）**：
   - 调用 `tools/build-engine-shaders.ts` 的 `buildEngineShaders({ outputDir: <temp>/shaders })`，
     真实 naga 31.0.1 编译 `assets/shaders/*.wgsl`（含 `environment-sky.wgsl`、`environment-weather.wgsl`）；
   - 调用 `tools/build-shaders.ts` 的 `buildShaders({ inputDir: examples/environment-demo/shaders,
     outputDir: <temp>/shaders, skipCargoBuild: true })` 编译 `environment-surface.wgsl`；
   - 读取每个着色器的 `*.webgl2.meta.json` + 全部 stage GLSL（校验 meta 恰好 1 vertex + 1 fragment 且文件非空）
     + 规范 WGSL 源文件，记录字节数与 FNV-1a 哈希；
   - **WGSL 语言变体（ADR-0026）**：规范 WGSL 按 GL/naga 约定（`clip.y = -1` 顶部，`0.5 + ndc.y * 0.5`）
     编写；WebGL2 用 naga 构建期 GLSL（其顶点 Y 轴翻转使顶部 `uv.y=0`），原生 WebGPU 不翻转，
     因此 `deriveWgslLanguageVariant` 在构建期仅把全屏顶点
     `out.clip_position = vec4<f32>(ndc, 0.0, 1.0);` 替换为
     `out.clip_position = vec4<f32>(ndc.x, -ndc.y, 0.0, 1.0);`（断言恰好一处），注入页面。
     规范 WGSL 仍是唯一事实来源；无手写 GLSL、无运行期转译、渲染器无后端分支。
3. **打包页面**：`Bun.build({ entrypoints: ['examples/environment-demo/main.ts'], target: 'browser',
   format: 'iife', define: { 6 个 __VENTO_ENV_*_SHADER__ / __VENTO_ENV_*_WGSL__ } })`；
   把 `main.js` 与 `index.html` 写入临时目录。
4. **本地服务**：`Bun.serve({ hostname: '127.0.0.1', port: 0 })` 仅服务 `/index.html`、`/`、`/main.js`。
5. **启动 Chrome**：`--headless=new --enable-unsafe-webgpu --remote-debugging-port=0
   --user-data-dir=<temp>/profile --no-first-run --no-default-browser-check --disable-background-networking
   --disable-component-update --disable-sync --disable-extensions --disable-default-apps --mute-audio
   --hide-scrollbars --window-size=1000,700`（**不传 `--disable-gpu`**）。
6. **CDP**：读取 `<profile>/DevToolsActivePort`，`/json/list` 找 page target，连接 WebSocket；
   `Runtime.enable`，收集 `Runtime.exceptionThrown` 与 `Runtime.consoleAPICalled`，
   轮询 `Runtime.evaluate('window.__ventoEnvironmentDemoResult__')`，并用
   `validateEnvironmentDemoPageResult` 校验结构（超时 60s；浏览器启动 20s）。
7. **报告**：汇总 runtime / browser / chromeFlags / shaderArtifacts / bundleBytes / durationMs /
   pageDiagnostics / summary / diagnostics / checks / presets / presetDifferences / transition /
   profile / page。交叉核对 driver 构建的 WGSL 变体 hash 与页面内注入文本 hash
   （`pageDiagnostics.wgslAssetHashMatch`）；`ok: true` 时再跑 `validateEnvironmentDemoReport`，
   不通过则把报告降为 `ok: false / exitCode: 1` 并附错误。
8. **清理**：关闭 CDP WebSocket、Chrome（先 `SIGTERM`，3s 后 `SIGKILL`）、等待 stderr 捕获结束、
   停止 server、删除临时目录（`--keep-temp` 时保留并输出 `tempDir`）。

## 页面测什么（36 checks）

- **真实设备**：`navigator.gpu` 可用；真实 adapter/device + 可见 canvas 配置 `rgba8unorm` / `opaque` /
  `RENDER_ATTACHMENT | COPY_SRC`；隐藏 WebGL2 canvas 真实 `WebKit WebGL` / `WebGL 2.0`；
  `WebGPUDevice` 边界 `caps.shaderLanguage` 含 `wgsl`。
- **着色器注入**：sky / surface / weather 的 GLSL+meta 与 WGSL 在打包期注入；三者 fragment 均含
  group0 binding0 的 96 字节 uniform block。
- **五预设双后端黄金对比**：每个预设 WebGPU vs WebGL2（320×180 RGBA8）`compareRgbaImages`，
  `tolerance 0`、`mismatchPixels: 0`、`maxChannelDelta: 0`；每预设 3 个连续 Pass、每后端 3 draw、
  共享 UBO 1 次上传；五个预设 hash 两两不同；10 对像素差异超过阈值；环境驱动 uniform 不变量。
- **截图**：可见 WebGPU canvas `toDataURL('image/png')` 与离屏 `captureScreenshotAsync(..., 'png')`
  解码后均与 `snow` 预设读回 0 差异。
- **确定性过渡**：4×250ms `update`，progress 0.25/0.5/0.75/1，`uniformVersion` +4，uniform 通知 4，
  每后端上传增量 4 == 版本增量，每帧 3 draw，每步画面变化且跨后端一致，最终与直接 `night-clear` 0 差异。
- **空闲 Profile（120 帧）**：`update(16)` 全 false、版本不变、`idleUploadsDuringIdle: 0`、
  `drawCallsPerFrame: 3`、`sceneObjectIterations: 0`、`materialObjectUpdates: 0`、
  无错误 draw 数 / 上传；`environmentUpdateMs` 平均/最大（仅 headless JS 计时）。
- **清理与诊断**：显式释放全部资源（无 destroy 错误）、WebGPU validation scope 干净、
  `uncapturederror` / `device.lost` 为空、`gl.getError()` 为空、无页面异常 / 未处理 rejection。

## 报告结构（`--json` / `--out`）

顶层：

```jsonc
{
  "spike": "environment-demo",
  "evidenceLevel": "headless-browser-dual-backend",
  "ok": true,
  "exitCode": 0,
  "runtime": { "bun": "1.4.5", "platform": "darwin", "chromeVersion": "Google Chrome 159.0.8154.59" },
  "browser": { "path": "...", "version": "Google Chrome 159.0.8154.59" },
  "chromeFlags": ["--headless=new", "--enable-unsafe-webgpu", "..."],
  "headless": true,
  "pageUrl": "http://127.0.0.1:<port>/",
  "shaderArtifacts": { "dir": "...", "allPresent": true, "files": [...], "shaders": { "sky": {...}, "surface": {...}, "weather": {...} } },
  "bundleBytes": 526848,
  "durationMs": 2096,
  "checks": [{ "id": "...", "group": "...", "pass": true, "detail": "...", "expected": {}, "actual": {} }],
  "presets": [{ "name": "day-clear", "uniforms": {...}, "webgpu": {"hash": "...", "frame": {...}}, "webgl2": {...}, "comparison": {...} }],
  "presetDifferences": { "pairs": [...], "thresholds": {"minMismatchPixels": 500, "minMaxChannelDelta": 16}, "minMismatchPixels": 57600, "minMaxChannelDelta": 104, "webgpuUniqueHashes": 5, "webgl2UniqueHashes": 5, "allPairsDiffer": true },
  "transition": { "from": "day-clear", "to": "night-clear", "versionDelta": 4, "uploadDeltas": {"webgpu": 4, "webgl2": 4}, "frames": [...], "finalConvergence": {...}, "updateMs": {...} },
  "profile": { "idleFrames": 120, "idleUploadsDuringIdle": 0, "drawCallsPerFrame": 3, "sceneObjectIterations": 0, "materialObjectUpdates": 0, "environmentUpdateMs": {...}, "idle": {...}, "transition": {...}, "frames": {...} },
  "summary": { "presetCount": 5, "presetsPassed": 5, "checksTotal": 36, "checksPassed": 36, "distinctPresets": true, "transitionConverged": true, ... },
  "diagnostics": [],
  "pageDiagnostics": { "consoleLines": [], "exceptions": [], "page": {...}, "wgslAssetHashMatch": true },
  "page": { "ok": true, "checks": [...], "presets": [...], "transition": {...}, "profile": {...}, "diagnostics": {...} }
}
```

失败报告允许只含 `spike` / `evidenceLevel` / `ok: false` / `exitCode: 1` / `error` / `runtime` /
`diagnostics`（以及可用的部分字段）；校验器对 `ok: true` 要求完整字段与全部不变量。

## 校验器（`check-json.ts`）

- `validateEnvironmentDemoReport(value): string[]`：`[]` 表示结构合法。校验：
  - `spike` / `evidenceLevel` / `ok` / `exitCode` 一致性（`ok === (exitCode === 0)`），失败必须带
    `error`，成功不得带 `error`，`diagnostics` 成功时必须为空；
  - 5 个预设名称齐全、hash 为 16 位十六进制且两后端各自两两不同；
  - 每个预设比较记录：尺寸 320×180、`tolerance` 只能 0 或 ≤ 1（首选 0）、`passed` 时
    `mismatchPixels === 0`、`tolerance 0` 时 `maxChannelDelta === 0` 且两后端 hash 相同、
    `tolerance 1` 时 `maxChannelDelta <= 1`；
  - 预设差异：10 对齐全、每对 `passed` / `hashesDiffer`、阈值字段、唯一 hash 数 5；
  - 环境驱动 uniform 不变量：day `sunColor.a` / `ambientColor.a` > night、rain `wetness > 0`、
    fog `fogDensity` > clear、snow `snowAmount > 0`、标量范围与 timeOfDay 范围；
  - 过渡：4 步、每步 `updateReturned: true`、progress 范围、版本递增、每步 3 draw、
    每帧比较 passed、每步画面变化、最终收敛、`uploadDeltas` 两后端均等于 `versionDelta`、
    通知数等于版本增量、`maxUploadsPerBackendFrame === 1`；
  - Profile：`idleUploadsDuringIdle === 0`、`drawCallsPerFrame === 3`、`sceneObjectIterations === 0`、
    `materialObjectUpdates === 0`、空闲版本不变 / 无通知 / 上传 during 0 / 每帧 draw 3、
    `frames.observedDrawCalls === observedFrames * 3`、`maxUniformUploadsPerFrame === 1`、
    `environmentUpdateMs` 非负且带说明；
  - 页面 / 报告诊断：无错、error scope 干净、资源全部释放、`wgslAssetHashMatch === true`、
    `checks` 非空且 id 唯一。
- `validateEnvironmentDemoPageResult(value): string[]`：同样的页面结果契约（`window.__ventoEnvironmentDemoResult__`），
  `ok: true` 时也校验预设 / 差异 / 过渡 / Profile / 诊断 / 着色器 / 设备字段。
- `bun run tools/spikes/environment-demo/check-json.ts`：spawn `run.ts --json`（透传 `--out` 等参数），
  断言 stdout 只有一个 JSON 文档、退出码与 `exitCode` 一致、报告与页面结构合法；
  成功打印 `json ok (ok=true, exit=0)`。

## 本机实测结果（2026-12-16）

命令与结果：

```bash
bun run tools/spikes/environment-demo/run.ts --json --out /tmp/environment-demo-report.json
# exit 0 · 36/36 checks · ok=true · 报告 /tmp/environment-demo-report.json
bun run tools/spikes/environment-demo/check-json.ts
# json ok (ok=true, exit=0)
```

预设黄金 hash（两后端完全一致，`tolerance 0`，`mismatchPixels: 0`，`maxChannelDelta: 0`）：

| 预设 | hash | 版本 | 每帧 draw / 每版本上传 |
|---|---|---|---|
| `day-clear` | `2c230211b246e7dd` | 2 | 3 draw / 1 upload |
| `night-clear` | `b41ecbe57118bd0b` | 3 | 3 draw / 1 upload |
| `rain` | `9fbc49542e7fe855` | 4 | 3 draw / 1 upload |
| `fog` | `ac1826c11c0c77ca` | 5 | 3 draw / 1 upload |
| `snow` | `3d6d9aa2f68791e4` | 6 | 3 draw / 1 upload |

- 预设两两差异：10/10 对 `mismatchPixels=57600`，`maxChannelDelta` 范围 104–255；
  `webgpuUniqueHashes: 5`、`webgl2UniqueHashes: 5`、`allPairsDiffer: true`。
- 过渡 `day-clear → night-clear`（1000ms / 4×250ms）：`versionDelta: 4`，通知 4，
  `uploadDeltas: { webgpu: 4, webgl2: 4 }`，`drawsDuring: { webgpu: 12, webgl2: 12 }`，
  `maxDrawsPerBackendFrame: 3`，`maxUploadsPerBackendFrame: 1`，最终收敛 0 差异；
  `updateMs` 平均 0.05 ms / 最大 0.1 ms。
- 空闲 120 帧：`idleUniformVersionStart = idleUniformVersionEnd = 11`，
  `idleUploadCountStart = idleUploadCountEnd = { webgpu: 11, webgl2: 11 }`，
  **`idleUploadsDuringIdle: 0`**、**`drawCallsPerFrame: 3`**、
  **`sceneObjectIterations: 0`**、**`materialObjectUpdates: 0`**；WebGPU draw `48 → 408`，
  WebGL2 draw `30 → 390`（delta 360 = 120×3）；`observedFrames: 266`、`observedDrawCalls: 798`；
  `environmentUpdateMs` 124 样本平均 **0.002 ms** / 最大 **0.1 ms**（headless JS 计时，非设备基线）。
- 截图：canvas PNG 30,811 字节、离屏 PNG 230,663 字节，解码后均与 `snow` 读回 0 差异。
- 诊断为空；cleanup `destroyedCount: 13`、`destroyErrors: []`、`uniformBuffersDisposed` 两后端 true。
- 本次打包 `main.js` 526,848 字节；driver 总耗时 2,096 ms（约 2.1 s，因机器负载略有波动）。
- 同机回归：
  - `bun run tools/spikes/web-gpu-demo/run.ts --json --out /tmp/web-gpu-demo-wave14.json` → 26/26 PASS；
  - `bun run tools/spikes/web-2d-demo/run.ts` → 27/27 PASS；
  - `bun run build:engine-shaders` → 4 source(s) 生成 GLSL + meta。

## 已知限制

- 仅本机 headless Chrome 159 / macOS arm64 / Apple Metal 3 证据；不是 WeChat 小游戏、Android WebView、
  iOS 或真机验证，也不构成性能基线。
- 不测试真机 GPU、微信 WebGPU 限制特性、MSAA / MRT / storage / compute / device-lost 恢复、真实资产管线。
- `environmentUpdateMs` 是 `performance.now()` 的 JS 计时，headless 下分辨率有限（大量 0 值），
  只能证明调用存在与大致量级，不能当性能数据。
- 地图是单 Pass 程序化地表示例：`sceneObjectIterations: 0` / `materialObjectUpdates: 0` 如实反映
  没有场景对象遍历，不代表更复杂场景的 Profiler 数据。
- WebGPU 语言变体由 driver 构建期派生（单行 clip.y 取反），不是运行期转译；未修改 `docs/**`、
  `specs/**`、根配置或其它包 / 示例（例外：`assets/shaders/environment-sky.wgsl` /
  `environment-weather.wgsl` 顶点 uv 行对齐 ADR-0026，见示例 README）。
- 报告校验是结构 + 不变量校验，不能替代真机与手动视觉审查。
