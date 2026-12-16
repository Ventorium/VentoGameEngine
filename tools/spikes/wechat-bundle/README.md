# 微信小游戏 bundler spike（P1 收尾项）

> 状态：spike（可运行、可复现 JSON 报告，未接入 CI / package.json）｜ 实测日期：2026-12-16
> 目的：验证 Bun bundler（`Bun.build`）把仓库 TypeScript 源码打成单个 `game.js` 后，
> 能否在微信小游戏运行环境约束下加载并跑通最小主循环；同时给出可复现证据与**诚实的证据等级**。
> 本目录不修改 `packages/**`、`docs/**`、既有 spike、根配置；不新增第三方依赖。
>
> **证据等级：`simulated-wechat-sandbox` = 等级 1（Bun 中模拟 `wx` API 与模块加载）。**
> **它不等于微信开发者工具，不等于真机，也不等于真机通过。**

## 文件

| 文件 | 作用 |
|---|---|
| `entry.ts` | 最小被测入口：使用 `@ventogame/core` 的 `EventBus` / `SystemClock` / `EngineError`；通过运行时全局 `wx`、`GameGlobal`、`requestAnimationFrame` / `cancelAnimationFrame` 读取系统信息、首次 `wx.createCanvas()` 并缓存上屏画布、运行 5 帧主循环、取消探针回调、清理订阅，结果写入 `GameGlobal.__VENTO_WECHAT_SPIKE_RESULT__` |
| `sandbox.ts` | Bun `node:vm` 模拟运行时：最小模拟 `wx`（`getWindowInfo` / `getSystemInfoSync` / `createCanvas`）、`GameGlobal`、全局 `requestAnimationFrame` / `cancelAnimationFrame`、`console`、`module` / `exports` 外壳；手动虚拟时钟驱动帧循环、超时/帧数上限、禁用全局检查；不提供 DOM / Node 全局 / `WXWebAssembly` |
| `run.ts` | Bun 驱动：`mkdtemp` 临时目录 + `Bun.build` 产出 `game.js` + 最小 `game.json`、`analyzeBundle` 纯函数分析、在沙箱中执行、23 项检查、`--json` / `--out` / `--keep-temp`、安全清理、`--help` |
| `check-json.ts` | 导出纯函数 `validateEntryResult` / `validateWechatSpikeReport`；直接运行时为 `run.ts --json` 的 stdout / 退出码契约自检 |
| `types.ts` | 入口结果、bundle 分析、沙箱运行时、报告的结构化类型（无任何运行时逻辑） |
| `README.md` | 本文件：用法、JSON 字段、检查项、实测结果、镜像依据、证据等级、未覆盖与后续真机验证项 |

零第三方依赖：只用 Node 内建模块（`node:fs` / `node:os` / `node:path` / `node:url` / `node:vm`）与 Bun 内建 API。
不需要 Chrome、不需要微信开发者工具、不修改 `package.json` / `bun.lock`。

## 运行

前置条件：Bun（实测 **Bun 1.4.5**）。无需 Chrome / 微信开发者工具 / 模拟器。

```sh
# 人类可读摘要 + 退出码（0 通过 / 1 失败）
bun run tools/spikes/wechat-bundle/run.ts

# stdout 只有一个 JSON 对象（摘要与诊断走 stderr）
bun run tools/spikes/wechat-bundle/run.ts --json

# 同时把同一份 JSON 报告写入文件（自动创建父目录）
bun run tools/spikes/wechat-bundle/run.ts --json --out /tmp/wechat-bundle-report.json

# 保留本次 mkdtemp 构建目录并打印路径（排障用；默认自动安全清理）
bun run tools/spikes/wechat-bundle/run.ts --keep-temp

# --json stdout / 退出码契约自检（可转发参数）
bun run tools/spikes/wechat-bundle/check-json.ts

# 帮助
bun run tools/spikes/wechat-bundle/run.ts --help
```

退出码：

- `0`：全部 bundle + 模拟沙箱检查通过；
- `1`：打包 / 沙箱 / 结果校验 / 参数 / `--out` 写入失败；
- `130` / `143`：收到 `SIGINT` / `SIGTERM`（先清理本次临时构建目录；`--keep-temp` 时不清理）。

清理规则：每次运行用 `mkdtempSync` 在系统临时目录创建 `vento-wechat-bundle-XXXXXX`；
默认在正常结束、异常、构建失败时都删除该目录。删除前校验目标必须是 `os.tmpdir()` 的**直接子目录**且
basename 以 `vento-wechat-bundle-` 开头（`isOwnedTempDir`），不会删除其他目录。
`--keep-temp` 保留目录并在报告/摘要中打印路径。

`--json` 时 stdout 只包含一个 JSON 对象（2 空格缩进，无人类摘要、无日志）；失败时（包括参数错误）
stdout 仍是单个 JSON 对象，退出码与报告 `exitCode` 一致；人类摘要与诊断输出到 stderr。
`--help` 优先并打印纯文本帮助。若 `--out` 写入失败，报告会追加一个失败的 `report.out-write` 检查
并返回退出码 1（正常成功运行为上列 23 项检查）。

## 打包器选型与约束（基于本地镜像）

`run.ts` 调用：

```ts
Bun.build({
  entrypoints: [entry.ts],
  format: 'cjs',
  target: 'browser',
  minify: false,
  sourcemap: 'none',
  splitting: false,
  outdir: tempDir,
  naming: 'game.js',
});
```

- **单文件、不拆分**：`splitting: false`，断言 `outputs.length === 1` 且输出文件名为 `game.js`。
  微信小游戏 `game.js` 是主入口（见下方镜像依据）。
- **`format: 'cjs'` 的依据**：本地镜像的模块文档只描述 CommonJS 模块（`module.exports` / `exports` / `require`），
  没有声明 `game.js` 原生 ESM `import` 加载器（详见「镜像未查到/待核验」）。因此选择 CJS 格式单文件，
  不依赖原生 ESM。实测本入口（无 `export`）由 Bun 产出的 `game.js` 是一个直接执行的单脚本，
  不含 `require`、`module.exports`、`exports`、静态 `import/export` 或动态 `import()`。
- **不注入 banner / define**：不通过 `banner` 注入 `process` / `Buffer` 等受限全局；入口自身不引用它们。
- **入口不使用** `import.meta`、top-level await、动态 `import()`、`eval`、`new Function`、`WXWebAssembly`。
- **工作区 TS 源码**：`entry.ts` 通过 `@ventogame/core` 导入 `EventBus` / `SystemClock` / `EngineError`，
  `Bun.build` 从仓库 `tsconfig.json` 的 `paths` 解析并内联打包（输出约为 8.5KB）。
- **目录结构**：临时目录只放 `game.js` 与最小 `game.json`（`{ "deviceOrientation": "portrait" }`，
  字段见镜像 `reference/configuration/app.md`）。**不生成** `project.config.json` /
  `project.private.config.json`，不伪造完整小游戏项目结构。
- **大小检查**：
  - `game.js` ≤ 2MB（`2,097,152` 字节）——硬指标，来自镜像引擎适配文档与 AGENTS；
  - 主包估算 ≤ 4MB（`4,194,304` 字节）——估算值**仅包含 `game.js` + 最小 `game.json`**，
    不含资源、分包、其它文件，**不得把该估算冒充完整主包验证**；总包 ≤ 30MB 未在本 spike 中验证。
- **语法兼容风险**：Bun 输出保留现代 JS 语法（`class` 字段、可选链、`const` / 箭头函数等）。
  镜像 `devtools/codecompile.md` 提供「将 JS 代码编译成 ES5」（Babel 7，目标 chrome53/ios8）
  这一开发者工具选项；本 spike 未启用、也未在真实客户端验证。低版本 iOS/Android 是否需要
  Babel 转译属于真机待验证项。

## 模拟运行时（`sandbox.ts`）

在 Bun 中用 `node:vm` 创建新上下文并执行生成的 `game.js`（`filename: 'game.js'`），
仅暴露最小模拟表面：

- `wx`：`getWindowInfo()`（默认屏幕 390×844、dpr 2、safeArea top 47 / bottom 810）、
  `getSystemInfoSync()`（作为 `getWindowInfo` 不存在时的回退）、`createCanvas()`；
- `GameGlobal`：普通对象，入口把结果写到 `GameGlobal.__VENTO_WECHAT_SPIKE_RESULT__`；
- 全局 `requestAnimationFrame(callback)` / `cancelAnimationFrame(id)`（按镜像：基础库提供全局方法，
  Canvas 实例也有同名方法；镜像中未查到 `wx.requestAnimationFrame`，本 spike 不提供）；
- `console`（`log` / `info` / `warn` / `error` / `debug`，捕获到 `runtime.consoleLines`）；
- `module` / `exports` 最小模块外壳（入口与产物实际都不使用；不提供 `require`）；
- 内部驱动函数 `__ventoInvokeFrame`（让每个 rAF 回调也在 `vm` timeout 下执行）。

模拟 `wx.createCanvas()` 的约定：**首次**调用返回唯一上屏 canvas（`isScreenCanvas: true`，
390×844），**后续**调用返回新的离屏 canvas 对象（300×150，`isScreenCanvas: false`，
对象身份不同）。模拟 canvas 只有 `width` / `height` / `id` / `isScreenCanvas`，
**不提供 `getContext` / WebGL2 / 2D 渲染 stub**，也不伪造渲染成功。

**不提供**（并在运行前后用 `typeof` 断言不存在）：`window`、`document`、`process`、`Buffer`、
`require`、`global`、`WXWebAssembly`。额外提供 `navigator` 等也没有；本 spike 只检查上述列表。
若入口依赖被禁止的全局会抛 `ReferenceError` 并被记录为失败。

驱动方式：手动虚拟时钟，每帧步进 `1000/60 ms`，逐个调用排队的 rAF 回调，直到入口写入结果、
无待执行回调、达到帧上限（默认 120 帧）或超时（默认 1000ms）；每次 `vm.runInContext` 带 `timeout`。
入口的取消探针（`requestAnimationFrame` 后立即 `cancelAnimationFrame`）应永不执行，
运行结束时 `pendingFrames` 必须为 0。

注意：`node:vm` 是 **Bun 侧模拟加载器**，不是微信的真实模块加载器/基础库；
入口不产生 `require`，所以本 spike 也不验证真实 `require` 行为。

## `--json` 报告字段

| 字段 | 说明 |
|---|---|
| `spike` | 固定 `"wechat-bundle"` |
| `evidenceLevel` | 固定 `"simulated-wechat-sandbox"`（等级 1，见下） |
| `ok` / `exitCode` | 结果与进程退出码一致（`exitCode` 0 当且仅当 `ok === true`） |
| `error?` | 失败原因（失败报告必有） |
| `bunVersion` / `host` | Bun 版本与宿主 `{ platform, arch }` |
| `bundle` | `format`、`target`、`minify`、`bytes`、`gameJsBytes`、`additionalMainPackageBytes`、`mainPackageEstimateBytes`、`thresholds`、`withinGameJsLimit`、`withinMainPackageEstimateLimit`、`outputCount`、`outputs`、`externalImports`、`nodeBuiltins`、`containsStaticImportExport`、`containsRequireCall`、`containsDynamicImport`、`containsEval`、`containsNewFunction`、`containsProcessRef`、`containsBufferRef`、`containsWindowRef`、`containsDocumentRef`、`containsImportMeta`、`containsAwait`、`containsWXWebAssembly`、`containsModuleExports`、`containsResultKey`、`forbiddenGlobals` |
| `runtime` | `frames`、`result`（入口写入的对象）、`consoleLines`、`entryError`、`timedOut`、`exhaustedFrameLimit`、`missingResultWithNoPendingFrames`、`pendingFrames`、`forbiddenGlobalsPresent`、`checkedForbiddenGlobals`、`providedGlobals`、`sandboxErrors`、`durationMs` |
| `wxCalls` | `getWindowInfo`、`getSystemInfoSync`、`createCanvas`、`requestAnimationFrame`、`cancelAnimationFrame`、`cancelledFrameIds`、`cancelledCallbacksInvoked`、`invokedFrameCallbacks`、`pendingFrames`、`createCanvasDistinctObjects`、`createCanvasScreenCount` |
| `checks` | `[{ name, pass, expected, actual, detail? }]`（见下） |
| `files?` | `[{ name: "game.js" | "game.json", bytes }]` |
| `tempDir?` | 仅 `--keep-temp` 时出现 |
| `elapsedMs?` | 驱动总耗时（毫秒） |

入口结果（`runtime.result`）字段：`schema`、`ok`、`targetFrames`、`frames`、`systemInfo`
（`source`、`screenWidth`、`screenHeight`、`windowWidth`、`windowHeight`、`pixelRatio`、`safeArea`）、
`screenCanvas`（`width`、`height`、`cached`、`reads`）、`loop`（`started`、`stopped`、
`eventBusEvents`、`frameIndexSum`、`cancelProbe`、`pendingAfterStop`、`busListenersAfterCleanup`）、
`clockElapsedMs`、`error`。

`validateEntryResult` 校验入口结果结构与成功不变量（`ok === true` 时要求
`frames === targetFrames`、`screenCanvas.reads === frames`、`loop` 事件计数与帧索引和匹配、
取消探针已取消、无待执行请求、订阅已清空、`error === null`）。
`validateWechatSpikeReport` 校验顶层结构、`spike` / `evidenceLevel`、`ok` 与 `exitCode` 一致、
失败必须有 `error`、`checks` 非空且唯一命名、成功时所有检查通过且 `bundle` / `runtime` /
`wxCalls` 齐全、成功时入口结果有效且 `pendingFrames === 0` / 无禁用全局 / 无沙箱错误。

## 检查项（23 项）

Bundle 分析（14 项）：

| 名称 | 断言 |
|---|---|
| `bundle.format-selection` | `format=cjs`、`target=browser`、单输出、无静态 `import/export` |
| `bundle.game-js-limit` | `game.js` 字节数 ≤ 2MB |
| `bundle.main-package-estimate-limit` | `game.js + 最小 game.json` 估算 ≤ 4MB（注明非完整主包） |
| `bundle.no-external-imports` | 无未解析的静态 / 动态 `import` 或 `require` 说明符 |
| `bundle.no-node-builtins` | 无 Node 内建模块引用 |
| `bundle.no-static-import-export` | 无静态 `import` / `export` 语句 |
| `bundle.no-dynamic-import` | 无 `import()` |
| `bundle.no-require-call` | 无 `require(` 调用 |
| `bundle.no-eval-or-new-function` | 无 `eval(` 与 `new Function` |
| `bundle.no-node-globals` | 无 `process` / `Buffer` 引用 |
| `bundle.no-browser-globals` | 无 `window` / `document` 引用 |
| `bundle.no-import-meta-or-await` | 无 `import.meta` 与 `await` |
| `bundle.no-wxwebassembly` | 不引用 `WXWebAssembly` |
| `bundle.contains-result-key` | 产物包含 `__VENTO_WECHAT_SPIKE_RESULT__`（确认入口被打入） |

模拟沙箱运行时（9 项）：

| 名称 | 断言 |
|---|---|
| `runtime.execution` | 未超时、未耗尽帧上限、无 runtime 错误、结果已发布、无沙箱错误 |
| `runtime.no-forbidden-globals` | 上下文内不存在 `window` / `document` / `process` / `Buffer` / `require` / `global` / `WXWebAssembly` |
| `runtime.entry-result-valid` | `validateEntryResult` 通过 |
| `runtime.entry-ok` | 入口 `ok === true` 且 `error === null` |
| `runtime.frames` | 入口 `frames === targetFrames` 且与沙箱执行的回调次数一致（5 帧） |
| `runtime.pending-frames-drained` | `pendingFrames === 0`、取消回调未执行、`pendingAfterStop === true`、订阅清理后为 0 |
| `runtime.cancel-probe` | 取消探针已请求并取消、`cancelAnimationFrame` 被调用、被取消回调未执行、无待执行帧 |
| `wx.system-info-source` | 入口调用 `wx.getWindowInfo()` 一次、`getSystemInfoSync()` 0 次（回退路径由单测覆盖） |
| `wx.create-canvas-cached` | `wx.createCanvas()` 仅调用 1 次、上屏画布 1 个、缓存 `reads === frames`（5） |

## 实测结果（2026-12-16，本机 macOS arm64 / Bun 1.4.5）

命令：

```sh
bun run tools/spikes/wechat-bundle/run.ts --json --out /tmp/wechat-bundle-report.json
```

实际结果：

- **退出码**：`0`
- **Bun**：`1.4.5`（宿主 `darwin` / `arm64`）
- **bundle**：`format: "cjs"`、`target: "browser"`、`minify: false`、单输出 `game.js`
- **`game.js` 大小**：`8485` 字节（约 8.3KB；上限 `2,097,152` 字节 = 2MB，通过）
- **最小 `game.json`**：`38` 字节（`{ "deviceOrientation": "portrait" }`）
- **主包估算**：`8523` 字节（仅 `game.js` + 最小 `game.json`；上限 `4,194,304` 字节 = 4MB，通过；
  **不是**完整主包验证，不含资源 / 分包 / 其它文件）
- **静态扫描**：`externalImports: []`、`nodeBuiltins: []`、`containsStaticImportExport: false`、
  `containsRequireCall: false`、`containsDynamicImport: false`、`containsEval: false`、
  `containsNewFunction: false`、`containsProcessRef: false`、`containsBufferRef: false`、
  `containsWindowRef: false`、`containsDocumentRef: false`、`containsImportMeta: false`、
  `containsAwait: false`、`containsWXWebAssembly: false`、`containsModuleExports: false`、
  `containsResultKey: true`、`forbiddenGlobals: []`
- **入口运行**：`5` 帧（rAF 实际回调 5 次；累计请求 6 次，第 6 次为取消探针并已取消）
  - `systemInfo.source: "wx.getWindowInfo"`（390×844、dpr 2、safeArea top 47 / bottom 810）
  - `screenCanvas: { width: 390, height: 844, cached: true, reads: 5 }`
  - `loop: { started: true, stopped: true, eventBusEvents: 5, frameIndexSum: 15, cancelProbe: { requestId: 6, cancelled: true }, pendingAfterStop: true, busListenersAfterCleanup: 0 }`
  - `result.ok: true`、`error: null`
- **`wx` 调用**：`getWindowInfo: 1`、`getSystemInfoSync: 0`、`createCanvas: 1`、
  `requestAnimationFrame: 6`、`cancelAnimationFrame: 1`、`cancelledCallbacksInvoked: 0`、
  `invokedFrameCallbacks: 5`、`pendingFrames: 0`、`createCanvasDistinctObjects: true`、
  `createCanvasScreenCount: 1`
- **禁用全局**：`forbiddenGlobalsPresent: []`（检查 `window, document, process, Buffer, require, global, WXWebAssembly`）
- **console**（沙箱捕获 2 行）：
  - `[vento-wechat-spike] loop scheduled targetFrames=5`
  - `[vento-wechat-spike] loop complete frames=5 busEvents=5`
- **检查**：**23/23 通过**（`checked` 全部 PASS）
- **耗时**：报告 `elapsedMs` 约 `5-6ms`（本次运行；机器相关；`runtime.durationMs` 约 `1-2ms`）

`--json` stdout 可被 `JSON.parse` 为单个对象；`--out` 写入文件与 stdout 内容一致；
`check-json.ts` 契约自检通过（退出码 0）。运行结束后临时目录 `vento-wechat-bundle-*` 已安全清理
（可用 `--keep-temp` 观察保留行为）。

> 以上数字是本次本机运行的实际输出；入口或代码变化后需重新运行并更新本节。
> 这些数字**只证明 Bun 打包 + Bun `node:vm` 模拟沙箱路径**，不能当作微信客户端或真机结果。

## 镜像依据（`docs/vendor/wechat-minigame/`，快照抓取 2026-12-15，核验日期 2026-12-16）

> 下表“镜像文件与标题”列中的路径**相对 `docs/vendor/wechat-minigame/`**（即完整仓库路径为
> `docs/vendor/wechat-minigame/minigame/dev/...`）；标题取自各 Markdown 首行。

| 事实 | 镜像文件与标题 | 核验内容 |
|---|---|---|
| `game.js` 是主入口；项目核心结构 | `minigame/dev/guide/develop/start.md` —《学习新手教程》 | “`game.js`是游戏执行逻辑的主入口”；主结构 `game.js` / `game.json` / `project.config.json` / `project.private.config.json`；`wx.createCanvas()` 首次上屏、之后离屏 |
| 无 DOM/BOM；基础库提供全局方法 | `minigame/dev/guide/runtime/adapter.md` —《Adapter》 | “都是没有 BOM 和 DOM 的运行环境，没有全局的 document 和 window 对象”；基础库只提供 `wx.createCanvas`、`wx.createImage` 等 `wx` API 以及 `setTimeout/setInterval/requestAnimationFrame` 等常用 JS 方法；weapp-adapter 不是基础库的一部分 |
| 运行环境 | `minigame/dev/guide/runtime/env.md` —《小游戏的运行环境》 | iOS JavaScriptCore、Android V8、开发者工具 NW.js；“开发者工具仅供调试使用，最终的表现以客户端为准” |
| `GameGlobal` 全局对象 | `minigame/dev/guide/base-ability/module.md` —《模块化》 | 小游戏也有一个全局对象 `GameGlobal`，可在多个文件间传递变量；模块通过 `module.exports` / `exports` 暴露接口 |
| 模块格式：CommonJS | `minigame/dev/guide/base-ability/module.md` —《模块化》；`minigame/dev/reference/api/require.md` —《any require(string path)》；`minigame/dev/reference/api/module.md` —《Object module》；`minigame/dev/reference/api/exports.md` —《Object exports》 | 描述 `require(path)`、`module.exports`、`exports`；`require` 参数为相对路径 / npm 模块名 / npm 模块路径，不支持绝对路径 |
| 全局 `wx` / `console` | `minigame/dev/reference/api/wx.md` —《Object wx》；`minigame/dev/reference/api/console.md` —《console》 | `wx` 是小游戏 API 全局对象；`console` 是全局对象（log/info/warn/error/debug/group/groupEnd） |
| 上屏 canvas 唯一性 | `minigame/dev/api/render/canvas/wx.createCanvas.md` —《[Canvas] wx.createCanvas()》 | “首次调用创建的是显示在屏幕上的画布，之后调用创建的都是离屏画布” |
| Canvas 属性/方法 | `minigame/dev/api/render/canvas/Canvas.md` —《Canvas》；`minigame/dev/api/render/canvas/Canvas.getContext.md` —《Canvas.getContext》 | `width` / `height`；`getContext` 支持 `2d` / `webgl` / `webgl2`（2.24.0）；列出 `Canvas.requestAnimationFrame` / `Canvas.cancelAnimationFrame`（实例方法）；本 spike 不调用 `getContext` |
| 系统信息 API | `minigame/dev/api/base/system/wx.getWindowInfo.md` —《Object wx.getWindowInfo()》；`minigame/dev/api/base/system/wx.getSystemInfoSync.md` —《Object wx.getSystemInfoSync()》 | `getWindowInfo` 基础库 2.20.1 起支持，返回 `pixelRatio` / `screenWidth` / `screenHeight` / `windowWidth` / `windowHeight` / `statusBarHeight` / `safeArea` 等；`getSystemInfoSync` 自 2.20.1 停止维护，建议改用 `getWindowInfo` 等；错误时可能返回空对象 |
| rAF / cAF 挂载方式 | `minigame/dev/api/render/frame/requestAnimationFrame.md` —《number requestAnimationFrame(function callback)》；`minigame/dev/api/render/frame/cancelAnimationFrame.md` —《cancelAnimationFrame(number requestID)》；`minigame/dev/guide/runtime/adapter.md` —《Adapter》；`minigame/dev/api/render/canvas/Canvas.md` —《Canvas》 | 镜像把 `requestAnimationFrame` / `cancelAnimationFrame` 记为全局函数（返回 request ID）；基础库提供全局 rAF；`Canvas` 实例也有同名实例方法。**镜像未查到 `wx.requestAnimationFrame`**；本 spike 使用全局函数 |
| 禁止 `eval` / `new Function` | `minigame/dev/guide/runtime/js-support.md` —《JavaScript 支持情况》 | “基于安全考虑，小程序中不支持动态执行 JS 代码，即：不支持使用 eval 执行 JS 代码；不支持使用 new Function 创建函数”；基础库内置 core-js polyfill；平台语法差异需代码转换工具；`Proxy` 无法 polyfill；iOS 15 及以下 Promise 时序与标准有差异 |
| JS 编译成 ES5 选项 | `minigame/dev/devtools/codecompile.md` —《代码编译》 | 开发者工具可用 Babel 7（`preset-env`，目标 `{chrome:53, ios:8}`）把 JS 编译成 ES5；本 spike 未启用 |
| 代码包大小 | `minigame/dev/guide/base-ability/code-package.md` —《代码包》 | “代码包总大小不能超过 30M，单个分包不限制大小，主包不超过 4M” |
| `game.js` ≤ 2MB | `minigame/dev/guide/game-engine/common-adaptation/Design/CustomEngineExport.md` —《自研引擎导出》；`Cocos2dxExport.md` —《Cocos2d-x 导出》；`EmscriptenExport.md` —《典型引擎适配》；`UE4Export.md` —《UE4 导出》 | 均明确“`game.js` 文件大小不能超过 2MB。微信小游戏对主包 JS 文件有严格的大小限制” |
| `WXWebAssembly` 只能 `instantiate(path)` | `minigame/dev/guide/performance/perf-webassembly.md` —《WXWebAssembly》；`minigame/dev/reference/api/WXWebAssembly.md` —《Object WXWebAssembly》 | 基础库 v2.13.0 起全局可用；`WXWebAssembly.instantiate(path, imports)` 第一个参数只接受字符串类型的代码包路径（支持 `.wasm` / `.wasm.br`）；支持 Memory / Table / Global（iOS 暂不支持 Global）；Worker 内使用需 2.15.0 且 `.wasm` 放在 worker 目录外 |
| `game.json` 配置 | `minigame/dev/reference/configuration/app.md` —《小游戏配置》 | `game.json` 是根目录 JSON 对象配置；`deviceOrientation` 合法值含 `portrait`；本 spike 只写最小 `{ "deviceOrientation": "portrait" }` |
| 打包为单文件与 Source Map | `minigame/dev/guide/runtime/debug/SourceMap.md` —《Source Map》 | 小程序/小游戏打包时会将所有 js 打包成一个文件；`.map` 文件不计入代码包大小、不包含在体验版/正式版中 |

### 镜像未查到 / 待核验（诚实记录）

- **原生 ES Module `import` 支持**：镜像没有明确说明 `game.js` 运行时支持原生 ESM；模块文档只描述
  CommonJS（`module.exports` / `exports` / `require`）。但《学习新手教程》（`guide/develop/start.md`）
  和 `guide/game-engine/common-adaptation/Design/LaunchProcess.md` 的源码示例出现 `import` / `export`
  语法，未说明是否由开发者工具转译或运行时直接支持——**镜像未查到明确结论，待核验**。
  本 spike 因此选择 `format: 'cjs'` 单文件并断言产物无静态/动态 `import`。
- **动态 `import()`**：镜像未查到小游戏支持动态 `import()` 的说明（且 `js-support.md` 禁止动态执行 JS）——
  **镜像未查到/待核验**；本 spike 产物不包含。
- **`process` / `Buffer` 在小游戏逻辑层的可用性**：镜像的运行环境/模块/JS 支持文档未声明这两个 Node 全局可用
  （镜像中 `process.env` / `Buffer` 的示例出现在 wxcloud / Node.js 服务端示例语境，如
  `guide/open-ability/ad/iaa.md` 的 Node.js 小节，而不是小游戏逻辑层）——**镜像未查到其在小游戏运行时可用，
  按不可用/禁止处理，待核验**；本 spike 入口与产物均不引用，沙箱也不提供。
- **`WXWebAssembly.compile` / `validate` 不支持**：`perf-webassembly.md` 只记录了 `instantiate(path, imports)`
  与 Memory / Table / Global，**镜像未查到**关于 `compile` / `validate` 的明确表述。
  `AGENTS.md` 与 `docs/platform/wechat-minigame.md` 记录了“不支持 compile / validate”（社区反馈），
  引用该结论前需回官方站点复核（**待核验**）。本 spike 不触碰 WASM，也不在沙箱里提供 `WXWebAssembly`。
- **`wx.requestAnimationFrame`**：镜像只登记了全局 `requestAnimationFrame` 与 Canvas 实例方法；
  **未查到** `wx.requestAnimationFrame`，本 spike 不伪造它。
- **`globalThis` 的可用性**：镜像未查到关于 `globalThis` 在小游戏基础库中可用性的明确说明（待核验）。
  本 spike 入口与 Bun 产物通过标准 `globalThis` 读取运行时全局；若低版本客户端缺失，需要改为
  `GameGlobal` / 直接全局标识符适配。基础库内置 core-js polyfill 可能补齐该标准 API，但尚未在真机/开发者工具验证。
- **Canvas 2D / WebGL2 / WebGPU 真实渲染能力**：本 spike 不读取也不验证 `getContext`；
  `Canvas.getContext.md` 镜像列出 `2d` / `webgl` / `webgl2`，未在本次核验中进一步验证 WebGPU（文档中 WebGPU 能力
  见 `docs/platform/wechat-minigame.md` 与 `guide/performance/WebGPU.md`，不在本 spike 范围）。
- 本地镜像是 2026-12-15 的快照，**会过期**；引用平台数字前必须回官方站点复核（见镜像 `README.md`）。

## 证据等级（重要）

本 spike 的报告固定声明 `evidenceLevel: "simulated-wechat-sandbox"`，即**等级 1**：

> 在 Bun 中运行 `Bun.build` 产出，并用 `node:vm` 模拟最小 `wx` / `GameGlobal` / 全局 rAF /
> `console` / 模块外壳，验证捆绑格式、模块加载、核心循环与清理行为。

证据等级参考（与仓库其他 spike 一致的分级）：

| 等级 | 形态 | 能证明什么 | 不能证明什么 |
|---|---|---|---|
| 0 | Null 后端 / Headless 逻辑模拟 | 状态机、数据结构 | 任何平台/渲染事实 |
| 1 | **本 spike：Bun 中模拟 `wx` + VM 加载 `game.js`** | Bundler 产物约束（单文件、无外部依赖、无禁用语法/全局、体积）、`Bun.build` 能打包工作区 TS、模拟 API 调用顺序、主循环/取消/清理逻辑 | 真实微信模块系统、真实 `wx` API、真实 rAF 时序、真实渲染、真实 JSC/V8 语法支持、真机行为 |
| 2 | 微信开发者工具 / 真实浏览器等更接近目标的环境 | 更多真实 API/渲染行为（仍不等于真机） | 目标手机型号、系统版本、真实 GPU 驱动、性能/内存/热节流 |
| 3 | 目标真机（Android / iOS，含微信客户端版本与基础库版本） | 真实平台行为与性能 | — |

**本 spike 明确不等于以下任何一项：**

- 不等于微信开发者工具运行结果；
- 不等于真机通过（Android / iOS / 鸿蒙 / PC 微信）；
- 未验证真实渲染、WebGL2 / WebGPU、着色器编译与像素输出；
- 未验证真实 `requestAnimationFrame` 时序、帧率、后台挂起/恢复；
- 未验证真实代码包上传、审核、主包 4MB / 总包 30MB 的完整包体测量；
- 未验证 WASM / `WXWebAssembly.instantiate(path)`、`.wasm.br`、Worker；
- 未验证音频、输入/触摸、网络、文件系统、本地存储、生命周期、广告/合规等；
- 未验证 iOS 高性能 / 高性能+ 模式、iOS 15 及以下 Promise 时序、真实内存/性能。

## 未覆盖与后续真机验证项

未覆盖（本 spike 不做）：

- 真实 Canvas 2D / WebGL2 / WebGPU context 与渲染（入口只读取上屏 canvas 的 `width` / `height`）；
- 真实 `wx.createCanvas()` 行为（第二次调用的离屏对象仅在沙箱模拟中被单测验证，未在真机验证）；
- `wx.getWindowInfo()` / `wx.getSystemInfoSync()` 在真机上的实际返回字段与空对象错误场景；
- `wx.getSystemInfoSync` 低基础库回退路径在真实客户端的版本兼容；
- 真实代码包大小压缩、开发者工具「将 JS 代码编译成 ES5」后的体积与兼容性；
- 分包（`subPackages`）、Worker、开放数据域；
- 真实模块加载器的 CommonJS `require` 行为（本 spike 产物没有 `require`）；
- WASM、`WXWebAssembly`、音频、输入、网络、文件/存储、生命周期、广告/实名等。

后续真机/开发者工具验证建议（与 `docs/platform/wechat-minigame.md` §12 对齐）：

1. 用微信开发者工具导入本 spike 生成的目录（`game.js` + 最小 `game.json`，再按需补 `project.config.json`），
   确认 `game.js` 作为入口加载、`GameGlobal.__VENTO_WECHAT_SPIKE_RESULT__` 可读；这一步属于等级 2，仍不等于真机。
2. Android（V8）与 iOS（JavaScriptCore）真机分别运行，记录微信版本、基础库版本、系统版本、设备型号与日期；
   检查 `@ventogame/core` 产出的现代语法是否需要开发者工具 ES5 转译。
3. 真机验证 `wx.createCanvas()` 首次上屏画布唯一性、Adapter 缓存策略（只调用一次）、`screenWidth`/`screenHeight`/
   `safeArea`/`pixelRatio` 返回值。
4. 真机验证全局 `requestAnimationFrame` / `cancelAnimationFrame` 的时序、取消语义、后台挂起与恢复；
   与 `wx.setPreferredFramesPerSecond` 的关系。
5. 真实渲染路径（WebGL2 / WebGPU）单独验证：上下文创建、生成 GLSL 着色器编译/绘制/readPixels、降级行为
   （本 spike 不涉及，参见 `tools/spikes/webgl2-pixels` 与 `docs/platform/wechat-minigame.md`）。
6. 真实代码包上传/审核流程与完整包体测量（主包 ≤ 4MB、总包 ≤ 30MB、`game.js` ≤ 2MB；含资源/分包）。
7. 若后续引入 WASM：真机验证 `WXWebAssembly.instantiate(path)`、`.wasm.br`、无 `compile`/`validate` 的约束、
   iOS 不支持 `Global` export、WASM 内存增长策略；并回官方站点复核 `compile`/`validate` 限制。
8. 音频双轨、输入/触摸、网络、文件系统/存储、生命周期、iOS 高性能/高性能+ 模式、低端机内存与性能。
