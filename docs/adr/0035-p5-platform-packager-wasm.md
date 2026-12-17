# ADR-0035：P5 平台适配器、分包打包器与可选 WASM 寻路模块

- 状态：已生效（等级 1 实现；真机/目标平台验证未完成）
- 日期：2026-12-16
- 相关：[02-platform-adapter.md](../architecture/02-platform-adapter.md)、[03-wasm-boundary.md](../architecture/03-wasm-boundary.md)、[08-platform-services.md](../architecture/08-platform-services.md)、[09-project-structure.md](../architecture/09-project-structure.md)、[ADR-0012](0012-distribution-channel.md)、[ADR-0013](0013-commercialization-interface-only.md)、[ADR-0033](0033-p4-commercialization-runtime.md)

## 背景

P5 需要：微信小游戏 Platform Adapter（第一阶段 WebGL2 默认、WebGPU 实验开关）、平台资源分包与 `game.json` 生成、按项目 `targets` 校验平台/渠道组合、WASM 可选模块与性能证据。真机（Android WebView / 微信 / 抖音）当前不可用，因此本切片只落地可在本机验证的边界与工具链，所有结论保持等级 1，不把模拟器/宿主机当平台证据。

## 决策

### 1. 微信小游戏 Platform Adapter `@ventogame/platform-wechat`

- 依赖仅 `@ventogame/core`、`@ventogame/platform`；纯 TS、无 DOM/Node/全局 `wx`/`tt`/`globalThis`；**注入式 `WeChatRuntime` 结构边界**（只声明按本地镜像核实的 `createCanvas`、`getWindowInfo/getSystemInfoSync`、`onShow/onHide`、存储/FS/网络/触摸/音频/rAF/`getGPU`/`loadSubpackage` 等可选方法）；不直接调用全局 `wx`，真实微信胶水层由入口注入实现（尚未提供/真机未验证）。
- 实现 `Platform`：`type:'wechat'`，`info {name:'wechat', headless:false}`，子平台 `graphics/frame/clock/lifecycle/storage/fs/network/input/audio`，显式 `dispose()` 幂等并取消监听/帧/播放器。
- **图形**：`getScreenCanvas()` 首次调用 `runtime.createCanvas()` 并缓存唯一上屏 Canvas；`createCanvas(w,h)` 建离屏 Canvas；薄包装保持原生对象可经 `unwrapWeChatCanvas` 取回。**WebGL2 为第一阶段默认**：`createGraphicsContext(canvas,'webgl2',options)` 调用原生 `getContext('webgl2', options)`，返回 `{kind:'webgl2', raw}` 或 `null`；**WebGPU 为显式实验开关**（`enableExperimentalWebGPU` 默认 `false`）：关闭时 `probeGPU()`/`createGraphicsContext(...,'webgpu')` 均返回 `null` 且不触碰 runtime；开启时 `probeGPU()` 映射 `runtime.getGPU()`、`createGraphicsContext` 仅在 GPU 入口可用且 `canvas.getContext('webgpu')` 非空时返回 raw。适配器不创建/不 `configure` 设备（上层按微信要求先 `context.configure({device, format: getPreferredCanvasFormat()})` 再建资源）、不自动降级；同一原生 Canvas 上下文 kind 互斥（不同 kind 返回 `null` 不重复调用 `getContext`，同 kind 返回缓存）；不把 raw 声称为 `WebGL2Context`。微信 WebGPU 限制（仅 Android/版本要求/无 MRT/异步管线/timestampWrites/popErrorScope 等）仍由上层能力模型表达。
- **屏幕信息**：`getWindowInfo` 优先，失败/缺失回退 `getSystemInfoSync`，两者都缺 `CAPABILITY_UNAVAILABLE`；`safeArea` 映射为逻辑像素内边距 `{top, right=width-safe.right, bottom=height-safe.bottom, left}`（缺失按 0，不乘 DPR）；orientation 优先 `deviceOrientation` 否则宽高比较；横屏 safeArea（镜像称竖屏正方向安全区）待真机复核。
- **帧/生命周期**：帧源优先 `runtime.requestAnimationFrame`，回退已创建上屏 Canvas 的 `requestAnimationFrame`；取消后适配器阻止迟到回调；`setPreferredFPS` 1–60；无注入时钟回退 `SystemClock`。生命周期惰性注册 `onShow/onHide/onMemoryWarning/onResize`（映射 visible/critical-moderate/ScreenInfo），`off*` 缺失时保留包装监听但停止投递，`onAudioInterruptionEnd` 扩展，dispose 取消。
- **存储/文件/网络/输入/音频**：JSON 序列化存储（缺失 key undefined、不可序列化删除、损坏 JSON 错误）；FS 包内路径与 `USER_DATA_PATH` 相对用户路径规范化（拒绝 `..`/协议/绝对路径），错误码映射 `NOT_FOUND`/`OUT_OF_MEMORY`/`INTERNAL`，配额估算 `statSync` 递归；网络 `wx.request` 回调/Promise 双支持（`responseType:'arraybuffer'`，纯 JS UTF-8 编解码，HTTP 非 2xx → `ok:false`，失败/超时/中止 reject `INTERNAL` + reason）；分包 `loadSubpackage`（不实现当前镜像仅 workers 支持的 `preDownloadPackage`）；输入四触点齐全才声明 pointer/touch/multiTouch，归一化多指事件（坐标按 Canvas/屏幕比例换算后备）；音频流式 `InnerAudioContext`（惰性工厂）+ 构造期一次性探测并复用 `WebAudioContext`（工厂失败/能力缺失降级为不可用、按上下文形状声明 `bufferPlayback`/`decode`、不阻断构造）、错误隔离、`dispose` 释放。
- **Capabilities 如实**：各能力由注入 runtime 方法存在性推导（packageFiles/userFileSystem/persistentStorage/network/subpackages/worker/音频双轨等），不伪造；缺失调用 `CAPABILITY_UNAVAILABLE`；`accurateProcessMemory`/`accurateGpuMemory` 恒 false。
- 测试 65 项（fake runtime，等级 1）；`docs/platform/wechat-minigame.md` 已记录能力映射状态；**未在微信开发者工具/真机验证**，真实胶水层、rAF 时间戳/锁帧、safeArea 横竖屏、触摸 DPR、音频/WebAudio、Android WebGPU 实验初始化顺序待真机复核。

### 2. 打包器 `@ventogame/packager` 与 `vento build`

- 纯 TS 包（依赖 `@ventogame/core`、`@ventogame/agent-sdk`，无 Node/DOM/fs/第三方/时钟/随机）：`resolveBuildTarget(manifest, selector)`、`planPackage({manifest,bundles,target?,selector?})`、`buildPackage(...)`；错误 `EngineError` 带 path/pointer/hint；输入不可变；确定性输出（canonical JSON、键排序、无时间戳/绝对路径）；不写盘（CLI 写 `builds/<target>` 或 `--out`）。
- **项目 Schema 对齐**：`specs/project.schema.json` 新增 `targets`（目标名 → `{platform, channel?, backend?, minFeatureLevel?, subpackages?, independentSubpackages?, deviceOrientation?, orientation?}`，`additionalProperties:false`）以及顶层 `deviceOrientation`/`orientation` 和 `platformConfig` 朝向字段；生成 `packages/agent-sdk/src/generated/project.ts`（`check:schema-types` 通过）；`tools/cli/commands-build.ts` 的临时 schema shim 已删除，`vento build` 通过 Project API 正常校验 `targets` 清单。
- **已实现构建矩阵**（`BUILD_TARGET_MATRIX`，诚实边界）：
  - `browser + none`：已实现（无平台分包；无商业化渠道服务；等级 1）。
  - `wechat + wechat`：已实现（平台分包支持；仅 `ads` 服务由 `@ventogame/channel-wechat` fake SDK 等级 1 提供；`@ventogame/platform-wechat` 注入式等级 1；真机未验证；其他 WeChat 服务如登录/更新/合规/开放数据/远程资源未实现，项目声明即报 `CAPABILITY_UNAVAILABLE`）。
  - `android-webview`、`douyin`、`admob-webview`、所有 Web 门户渠道（adsense/poki/crazygames/gamedistribution/yandex/等）未实现；未登记组合报 `CAPABILITY_UNAVAILABLE` 并在 hint 列出可用组合；manifest 未声明目标/平台渠道不匹配报 `NOT_FOUND` 并列出已声明目标与可用组合；不静默产出跑不通组合。
  - `--channel` 缺省 `none`；支持 `--target <name>` 或 `--platform X --channel Y`（二选一）；兼容 `platforms.<name>` 作为 `backend/minFeatureLevel/subpackages` 回退；browser target 声明分包或存在 `delivery:'subpackage'` bundle → `CAPABILITY_UNAVAILABLE`（不伪造分包）。
- **Bundle/分包与产物**：
  - `bundles/*.bundle.json` 经 Project API 读取（Schema 校验由 Project API/agent-sdk 完成），再校验 bundle 关键字段/唯一 id/`delivery`/`preloadWith`（引用存在、非自引用、无环、不跨 remote/bundled；独立分包不得 `preloadWith`）；`bundled` 入主包、`subpackage` 必须列入 target `subpackages` 且列出者必须为 subpackage、所有 subpackage bundle 必须声明；`remote` 不进包输出 `remote-bundles.json`。
  - 分包约定：`name=<bundle id>`、`root=subpackages/<bundle id>/`、按 root/name 排序；`independentSubpackages` 命中输出 `independent:true`。微信 `game.json` 仅生成已核实字段 `deviceOrientation` 与 `subpackages[{name,root,independent?}]`（为空省略 `subpackages`）；`build-manifest.json` 含 `schemaVersion/generator/project/target/packages/budget/artifacts/warnings`；`remote-bundles.json` 为远程清单；浏览器目标仅生成 `build-manifest.json`/`remote-bundles.json`（无 game.json）；不打包真实二进制资源/不复制 assets/不编译 WGSL/不生成 game.js/不产出可运行完整小游戏包。
  - 预算按声明 `estimatedBytes` 估算（明确非实际文件测量；缺失按 0 并 warning；remote 不计入整包总字节）：主包 ≤4,194,304 B、整包 ≤31,457,280 B、独立分包 ≤4,194,304 B、普通分包不限（镜像事实；`game.js ≤2MB` 记录为常量但本切片不生成/不强制执行）；`planPackage` 返回 violations，`buildPackage`/CLI 失败退出不写产物。来源：`docs/vendor/wechat-minigame/` 的 `useSubPackage.md`/`app.md`/`independent-sub-packages.md`（镜像抓取 2026-12-15，读取 2026-12-16，官方站点/真机待复核；独立分包 root 前导 `/` 兼容性待复核）。
- **CLI `vento build`**：`tools/cli/commands-build.ts` 只负责参数/输出目录保护（拒绝 `--out` 指向项目根或源目录）/调用 packager/写产物；支持 `--target`、`--platform`、`--channel`、`--out`、`--dry-run`、`--json`、`--project`、`--specs`；退出码 0/1/2/3（成功/校验规划预算 IO/用法/内部）；`--json` 输出 `{command:'build',ok,exitCode,result/errors}`；不修改项目源文件；不含第二套打包逻辑。测试 `tests/packager-*.test.ts` + `tests/cli-build.test.ts`（实测聚焦套件 80 项，含真实临时项目 CLI 运行成功/失败路径、预算超限、目标/服务错误、输出保护）。
- **限制/未验证**：产物只是配置/清单，非完整可运行包；未接真实资源二进制/shader 编译/game.js；Android WebView、抖音、门户渠道及渠道构建变体（压缩/sitelock/SDK 注入）未实现；真机/微信开发者工具未验证。

### 3. 可选 WASM 寻路模块 `@ventogame/wasm-path`

- 新 Rust crate `packages/wasm/path`（`vento-wasm-path`，手写 C ABI，无 wasm-bindgen/第三方 Rust 依赖，无 SIMD/pthreads/SharedArrayBuffer/Global 导出）：`vento_path_find`（单查询）与 `vento_path_find_batch`（批量），4/8 向 A*，整数代价（直走 1/10/14），8 向禁止穿角，tie-break f→h→索引（与 `@ventogame/rpg` `findPath` 逐格一致）；索引 `y*width+x`；状态码 `0 OK / 1 INVALID_ARGUMENT / 2 BUFFER_TOO_SMALL / 3 INTERNAL / 4 NO_PATH`（按 `03-wasm-boundary.md` §3 保留 2=容量不足）；最大 512×512（262144 格），批量上限 65536 查询；所有入口长度/指针/对齐/溢出校验，不 panic、不越界写。
- 构建：`tools/build-wasm.ts` 增加 `path` 模块（`packages/wasm/path/dist/path.wasm` 23.94 KB、`.wasm.br` 8.67 KB；剥离 `__data_end`/`__heap_base`，导出 `memory/vento_abi_version/vento_alloc/vento_free/vento_path_find/vento_path_find_batch`；生成物被根 `.gitignore` 忽略，与既有 math dist 一致；`bun run test` 会先构建）。
- TS API：`TsPathfinder`/`findPathTs`/`findPathsTs`（纯 TS 回退，非法输入 `EngineError('INVALID_ARGUMENT')`，确定性）；`WasmPathfinder.create(loader,'path',{maxPoolBytes?})`（ABI 校验、带预算缓冲池、重新获取 memory.buffer、批量 >2MiB 自动分块）；`createPathfinder(loader,'path',{onFallback})`（WASM 失败/ABI 不匹配显式上报后回退 TS）；结果 `{found,path:Uint32Array,visited,cost:number|null}`；错误类 `WasmPathAbiMismatchError`/`WasmPathCallError`/`WasmPathOutOfMemoryError`；测试 23 项（TS/WASM 逐项一致、与 rpg `TileMap.findPath` 32×32 80 查询一致、独立 Dijkstra 最短性、非法输入/ABI 错误/批量分块/静态边界）。
- **性能实测（2026-12-16，Bun 1.4.5，macOS arm64，宿主机基准，非平台/真机证据）**：`bun run tools/bench-wasm-path.ts` 覆盖 open/sparse/dense/unreachable 及 single/batch 20 组场景，TS/WASM mismatch=0；WASM 加速比仅 **1.07x–1.37x**，低于 `03-wasm-boundary.md` §6 的 ≥2x 启用门槛；`single` 与 `batch` 差距小，热点在 A* 计算/内存而非边界拷贝。因此**未将 rpg/核心迁移或依赖本模块，保持可选、默认 TS 回退**。既有 `math` 宿主机基准复跑：1000 点 5.53x，10k–1M 点 0.73x–0.84x（不构成平台结论；未改 math）。
- **未验证/限制**：未在 Web 目标浏览器与微信小游戏真机实测（按 §03 §6 启用前必须完成且确认 ≥2x）；微信 `WXWebAssembly.instantiate(path)` 加载路径未实测；宿主机收益不足 2x，不应用于业务；后续优化方向（常驻网格零拷贝、JIT/堆微优化、JPS/流场）未做；`docs/architecture/03` 原模块清单中的 `navigation` 命名与此处 `path` 映射需在文档中注明。

### 4. 验证与证据等级

- 聚焦测试：platform-wechat 65 项、packager+CLI 80 项、wasm-path 23 项；全量 `bun test` **2977 pass / 0 fail（153 文件）**，`bun run typecheck` 通过，`bun run check:schema-types` 通过，`bun run tools/build-wasm.ts path` / `cargo test --workspace` / `bun run tools/bench-wasm-path.ts` 实际运行通过（数字见上）。
- **证据等级 1**：fake runtime/fake SDK/临时项目/宿主机基准；不是微信开发者工具、真机、Web 浏览器目标实测或平台性能基线。P5 真机验收项（同一项目运行 Web/Android/微信、抖音兼容、真机清单、Android P95/P99）仍未完成。

## 实现修正（2026-12-17）

- `@ventogame/platform-wechat` 的 `createCanvas(width, height)` 申请离屏画布前先调用 `getScreenCanvas()` 锁定唯一上屏画布，防止调用顺序反转时首次 `runtime.createCanvas()` 被误当作离屏缓存。新增反向顺序回归测试；不改变“首次 createCanvas 返回上屏画布”的平台事实。

## 后续

- 微信真实胶水层 + 真机验证清单（`docs/platform/wechat-minigame.md` §12）；Android WebView Kotlin 容器 + AdMob 桥接与 P95/P99 基线；抖音官方文档核验与适配器；WeChat 渠道登录/更新/合规/开放数据域/远程资源实现；完整资源/二进制/shader 打包与 `game.js`；Web 门户渠道构建变体；WASM 目标平台基准（≥2x 才启用）；Studio/P6 3D/P7 待后续。
