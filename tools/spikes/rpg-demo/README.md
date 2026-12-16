# `tools/spikes/rpg-demo` — RPG 视觉 Demo 真实浏览器 Spike

P4 视觉验收切片的真实浏览器驱动与报告校验器：构建 sprite-batch WGSL / GLSL 资产、打包
`examples/rpg-demo`、启动真实 Chrome（CDP over Bun 内置 WebSocket + fetch，**零第三方依赖**）、
在真实 WebGPU 与真实 WebGL2 上渲染 6 个确定性阶段并逐像素对比、校验报告契约、输出单个 JSON 报告。

## 证据等级（如实声明）

- **证据等级 2**（`level 2`）：本机 headless Chrome 真实 WebGPU + 真实 WebGL2。
  证据枚举值：`headless-browser-dual-backend`。
- 实测日期：**2026-12-16**；主机：macOS arm64 / darwin；Bun 1.4.5；
  浏览器：**Google Chrome 159.0.8154.59**（`--headless=new --enable-unsafe-webgpu`）；
  WebGPU adapter：`apple` / `metal-3` / `isFallbackAdapter: false`（27 个 feature，
  `preferredCanvasFormat: bgra8unorm`）；WebGL2：`WebKit WebGL` /
  `WebGL 2.0 (OpenGL ES 3.0 Chromium)`。
- **未验证**：WeChat 小游戏（微信 WebGPU 仅 Android 且无 MRT / 异步管线编译 / `popErrorScope` 等）、
  Android WebView、iOS、真机、真实美术资产、音频、性能基线。headless Chrome 通过 ≠ 真机通过；
  本报告数字不代表任何手机 / 小游戏平台性能。

## 文件

```
tools/spikes/rpg-demo/
  run.ts        真实 Chrome 驱动：构建 WGSL→GLSL、Bun.build 打包、Bun.serve、CDP、报告、清理
  check-json.ts 报告/页面校验器（validateRpgDemoReport / validateRpgDemoPageResult）
                + 契约自检（spawn run.ts --json）/ --report / --self-test
  README.md     本文件
```

> 不依赖 puppeteer / playwright / selenium。Chrome 通过可执行文件直接启动，CDP 使用 `fetch`
> 与 `WebSocket`（Bun 内置）。临时目录前缀 `vento-rpg-demo-`，默认清理，`--keep-temp` 保留。

## 用法

```bash
bun run tools/spikes/rpg-demo/run.ts --help
bun run tools/spikes/rpg-demo/run.ts --json --out /tmp/rpg-demo-report.json
bun run tools/spikes/rpg-demo/run.ts --headless=false --keep-temp
bun run tools/spikes/rpg-demo/check-json.ts                       # spawn run.ts --json 并校验契约
bun run tools/spikes/rpg-demo/check-json.ts --report /tmp/rpg-demo-report.json
bun run tools/spikes/rpg-demo/check-json.ts --self-test           # 正/负向 fixture 自检（不启动 Chrome）
```

`--headless=true|false` 控制 headless 或 headed Chrome（默认 `true`）；`--out` 可写任意路径。

### CLI（`run.ts`）

| 开关 | 说明 |
|---|---|
| `--json` | stdout **只输出**一个 JSON 对象；人类摘要与诊断写 stderr |
| `--out <file>` | 同时把 JSON 报告写到 `<file>`（任意模式；自动创建父目录） |
| `--headless=true\|false` | 启动 headless Chrome（默认 `true`）或 headed |
| `--keep-temp` | 保留临时运行目录（打包页面、着色器产物、Chrome profile） |
| `--help`, `-h` | 打印帮助（`--help` 优先，纯文本 stdout） |

### 环境变量

- `CHROME_PATH`：显式指定 Chrome / Chromium 可执行文件（必须存在，否则报错）。
  否则自动探测：macOS Chrome / Chromium / Edge、Linux `google-chrome` / `chromium`、
  Windows Chrome、Playwright 缓存、`PATH`。
- `CHROME_FLAGS`：额外 Chrome flags（空白分隔），例如 `--use-angle=metal`。

### 退出码

- `0`：页面 `ok: true`、全部 checks 通过、诊断为空、报告契约有效。
- `1`：参数 / 构建 / 浏览器 / 页面检查 / 报告契约 / 清理失败。
- `130` / `143`：收到 `SIGINT` / `SIGTERM`，先清理 Chrome、server、临时目录再退出。

## 驱动流程（`run.ts`）

1. **临时目录**：`mkdtempSync(join(tmpdir(), 'vento-rpg-demo-'))`。
2. **着色器（每次全新构建，不依赖 `dist/`）**：
   - 调用 `tools/build-engine-shaders.ts` 的 `buildEngineShaders({ outputDir: <temp>/shaders })`，
     真实 naga 31.0.1 编译生成 `sprite-batch.vertex.webgl2.glsl`、
     `sprite-batch.fragment.webgl2.glsl`、`sprite-batch.webgl2.meta.json`；
   - 读取上述 3 个生成物与规范 WGSL `assets/shaders/sprite-batch.wgsl`
     （实测 1319 字节 / `hash 01d80a64`；GLSL 顶点 1096 字节、片元 630 字节、meta 661 字节），
     校验全部存在且非空；**无手写 GLSL、无运行期转译、无新增 WGSL 文件**。
3. **打包页面**：`Bun.build({ entrypoints: ['examples/rpg-demo/main.ts'], target: 'browser',
   format: 'iife', minify: false, splitting: false, define: { __VENTO_SPRITE_SHADER__,
   __VENTO_SPRITE_WGSL__ } })`（实测 817820 字节），把 `main.js` 与 `index.html` 写入临时目录。
4. **本地服务**：`Bun.serve({ hostname: '127.0.0.1', port: 0 })` 仅服务 `/index.html`、`/`、`/main.js`。
5. **启动 Chrome**：`--headless=new --enable-unsafe-webgpu --remote-debugging-port=0
   --user-data-dir=<temp>/profile --no-first-run --no-default-browser-check
   --disable-background-networking --disable-component-update --disable-sync --disable-extensions
   --disable-default-apps --mute-audio --hide-scrollbars --window-size=1000,700`
   （**不传 `--disable-gpu`**）。
6. **CDP**：读取 `<profile>/DevToolsActivePort` → `/json/list` 找 page target → 连接 WebSocket；
   `Runtime.enable`，收集 `Runtime.exceptionThrown` 与 `Runtime.consoleAPICalled`，
   轮询 `Runtime.evaluate('window.__ventoRpgDemoResult__')`，用
   `validateRpgDemoPageResult` 校验结构（页面超时 90s；浏览器启动 20s）。
7. **报告**：汇总 runtime / browser / chromeFlags / shaderArtifacts / bundleBytes / durationMs /
   adapter / webgl2 / devices / shader / atlases / tiles / walkToElder / dialogue / stages /
   stageDifferences / animation / typewriter / rpg / screenshot / cleanup / profile /
   checks / summary / diagnostics / pageDiagnostics。顶层不重复 `page` 字段；
   交叉核对 driver 读到的 WGSL hash 与页面注入文本 hash（`pageDiagnostics.wgslAssetHashMatch`）；
   `ok: true` 时再跑 `validateRpgDemoReport`，不通过则把报告降为 `ok: false / exitCode: 1` 并附错误。
8. **清理**：关闭 CDP WebSocket → Chrome（先 `SIGTERM`，3s 后 `SIGKILL`）→ 等待 stderr 捕获 →
   `server.stop(true)` → 删除临时目录（仅当目录名匹配 `vento-rpg-demo-*` 且直接位于系统临时目录下）。
   正常/失败/信号路径都会执行。

## 页面校验与实测结果（2026-12-16）

`bun run tools/spikes/rpg-demo/run.ts --json --out /tmp/rpg-demo-report.json` 实测
`exit 0`、`ok: true`、`durationMs` 1.4–4.8s（冷/热运行波动）、`diagnostics: []`、`checks: 41/41 pass`、
`stages: 6/6`、两后端各 6 个唯一 hash。

| 阶段 | WebGPU hash | WebGL2 hash | mismatchPixels | maxChannelDelta | tolerance |
|---|---|---|---|---|---|
| `world` | `d2a80097bebff63c` | `d2a80097bebff63c` | 0 | 0 | 0 |
| `walk` | `670a5478f3fceba0` | `670a5478f3fceba0` | 0 | 0 | 0 |
| `dialogue-partial` | `197c4d9bc1a061cd` | `197c4d9bc1a061cd` | 0 | 0 | 0 |
| `dialogue-full` | `90a6c54d72e33bf2` | `90a6c54d72e33bf2` | 0 | 0 | 0 |
| `combat` | `eee014c873498ca8` | `eee014c873498ca8` | 0 | 0 | 0 |
| `reward` | `288f216cd79fa506` | `288f216cd79fa506` | 0 | 0 | 0 |

- **跨后端容差**：初始设为 0，实测全部 6 阶段 `mismatchPixels: 0`、`maxChannelDelta: 0`，
  无需放宽（未使用 tolerance 1）。
- **阶段间差异**：15/15 对 `passed: true`、`hashesDiffer: true`；阈值
  `minMismatchPixels: 500`、`minMaxChannelDelta: 16`；实测最小 `mismatchPixels: 727`
  （`dialogue-partial → dialogue-full`），最小 `maxChannelDelta: 235`；
  5 对相邻阶段：897 / 11498 / 727 / 3464 / 3339 像素。
- **渲染图**：每阶段两后端 `batches: 4`、`drawCalls: 4`；present Pass 1 sprite / 1 batch / 1 draw；
  `graph.executed = ["rpg-scene","rpg-present"]`、`skipped: []`、`degradations: []`；
  WebGPU 与 WebGL2 `sceneStats` 相等；WebGL2 屏幕回读与离屏回读 6/6 一致（tolerance 0）。
- **瓦片**：51 瓦片（48 基础 + 3 装饰）、2 层、0 剔除、45 空；等距投影与 rpg TileMap 48/48 一致；
  7 个地标像素在双后端均命中。
- **文字**：partial 18 glyph / 630 像素、full 47 glyph / 1645 像素，双后端 `mismatches: 0`，
  上下翻转对照 `flippedMismatches` 166 / 548；`Typewriter` 对照 trace `[6,18,39,57]` 一致。
- **动画**：`walk` 12 tick × 80ms 覆盖 4 帧（`framesVisited: [0,1,2,3]`，`changedFrames: 8`），阶段 tick 5 = 帧 3 / 累计 400ms；
  `idle` world 帧 0 → dialogue-partial 帧 1；全部角色经 `toSprite` 取 `uvRect`。
- **RPG**：对话 `start → offer → accept`，选择 `accept`，对话变量 `met_elder: true`，
  任务 `bandit-trouble` active；战斗 11 次动作 6 轮胜利，`endCombat` 奖励
  `+50 EXP / +30 Gold / Iron Sword x1 / Healing Salve x2`，最终玩家 HP 42 / MP 21 / Gold 40 /
  EXP 50 / Lv 1；任务 `defeat-bandit 1/1`；`worldFlags: { defeated:bandit-camp: true }`。
- **截图**：可见 WebGPU canvas `toDataURL` PNG（14401 字节，320×180，8-bit RGBA）与
  `captureScreenshotAsync` PNG（230663 字节，320×180，8-bit RGBA）解码后均与离屏回读 0 差异。
- **清理/诊断**：`destroyedCount: 14`、`destroyErrors: []`、批次 `pending: 0`、`disposed: true`、
  字体 atlas/屏幕目标均已释放、重复 dispose 幂等、`glErrors: []`、`uncapturedErrors: []`、
  error scope 干净、cleanup 前无 device lost、页面无异常。
- **JS 计时（非性能基线）**：`profile.totalStageRenderMs` 82.1–93.7ms / 12 帧（多次运行区间）；报告显式注明
  `performance.now()` JS timing in headless Chrome on this host; NOT a device performance baseline。

## 校验器（`check-json.ts`）

导出纯函数（静态契约测试直接调用，不启动 Chrome）：

- `validateRpgDemoPageResult(value)`：`ok: false` 时要求 `error` 非空、checks 结构合法；
  `ok: true` 时校验 41 个必选 check 全部通过且 id 唯一；6 个阶段（名称顺序、320×180 RGBA8、
  `tolerance ∈ {0,1}`、tolerance 0 ⇒ mismatch 0 / maxΔ 0、hash 一致且 16 位十六进制）、
  scene/present/tile 统计、RenderGraph（`rpg-scene → rpg-present`、无 skipped/degradations）、
  各阶段 state（HUD 文案、角色帧、打字机 21/70 与 57/57、选项、战斗 14/34 与 46/60/21/24、
  奖励文案、bandit 隐藏）、地标像素与字形掩码（0 mismatch 且翻转会 mismatch）、
  15 对阶段差异与阈值、动画/打字机/RPG 数值事实、截图解码一致、清理 14 项与幂等、
  profile 非基线声明、诊断为空、shader/atlas/tile/adapter/webgl2/devices 结构。
- `validateRpgDemoReport(value, exitCode?)`：校验 `spike: "rpg-demo"`、
  `evidenceLevel: "headless-browser-dual-backend"`、`ok ↔ exitCode` 一致、
  runtime / browser / chromeFlags（含 `--enable-unsafe-webgpu`、禁止 `--disable-gpu`）/
  shaderArtifacts / summary（6 阶段、checks 全过、唯一 hash、差值最小值与阈值、各 Ok 标志）/
  diagnostics 为空 / pageDiagnostics 无异常与 WGSL hash 匹配，并复用页面各节校验。

CLI：

- 默认：`Bun.spawn` 运行 `run.ts ... --json`，解析 stdout（必须恰好一个 JSON 对象），
  校验报告并核对 `report.exitCode === 进程退出码`，打印
  `json ok (ok=true, exit=0, stages=6/6, checks=41/41, diagnostics=0)`；失败时列出全部错误并以子进程退出码退出。
- `--report <file>`：只校验已保存报告，打印 `report ok (...)`。
- `--self-test`：不启动 Chrome；正例 fixture（页面 + 报告）+ 67 项负向变异
  （mismatch/tolerance/hash、缺阶段、重复 hash、stats/graph、HUD/角色/打字机/选项/战斗/奖励、
  地标/字形方向、阶段差异阈值与配对数、动画 tick、RPG 数值、截图、清理、诊断、profile、
  atlas、shader、checks 重复/缺失、报告字段与退出码等）全部通过。

## 已知限制

- ASCII-only：内置 5×7 字体只覆盖可打印 ASCII，Demo 使用英文 ASCII 显示文案，不支持中文/Unicode。
- 程序化占位美术；固定 6 阶段演示剧本；手动 `advance(deltaMs)` 步进；不代表完整游戏循环或性能。
- 仅本机 headless Chrome（真实 WebGPU + 真实 WebGL2）；不覆盖微信小游戏、Android WebView、
  iOS、真机与性能基线。时间数字不是性能数据。
- 未修改 `@ventogame/text` / `renderer-tilemap` / `renderer-2d` 源码；未新增 WGSL/GLSL 文件；
  未修改根配置、文档、ADR 或其它示例/工具/测试。
