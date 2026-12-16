# Web 2D Demo Spike（PC Web / H5 2D Demo + 真实浏览器端到端验证）

这是 VentoGame P1 切片的可运行演示与验证驱动：把已实现的 2D 渲染 / 输入 / 引擎栈在
**真实 Chromium（headless WebGL2）** 里串起来跑一遍，读取真实像素与截图，并驱动真实浏览器输入事件。

> **证据等级 2（level 2）**：本 spike 只能证明「本机实际启动的 headless Chromium（Google Chrome 159）
> 通过 WebGL2 跑通了 BrowserPlatform → WebGL2GraphicsDevice → 生成的 sprite-batch GLSL →
> OrthographicCamera2D / SpriteBatch / RenderGraph → Engine / EngineRenderer → InputState →
> readPixels / PNG screenshot」这条链路。
> **它不等于移动 H5、Android WebView、iOS Safari、微信小游戏 / 抖音小游戏真机验证**；
> 模拟器 / 桌面浏览器通过 ≠ 真机通过（AGENTS.md §6.4）。真机、触摸手势、DPR / 安全区、性能与
> 上下文恢复均 **未覆盖**（见文末「未覆盖范围」）。

## 0. 2026-12-16 实测结论（先看这里）

**结论：本 spike 初测发现 2 个生产代码（`packages/**`）缺陷（19/27 项通过、退出码 1），两个缺陷已在本切片内修复并加入回归测试；修复后重新实测 27/27 项检查通过，`run.ts` 退出码 0。** 初测失败证据与修复记录保留在「生产缺陷与修复（已修复）」；真实浏览器 27/27 通过仍只属证据等级 2（本机 headless Chromium），不等于手机 H5 / 真机。

- 环境：macOS arm64（Apple M3），Bun 1.4.5，cargo 1.92.0，`Google Chrome 159.0.8154.59`（headless=new）
- `glRenderer`: `ANGLE (Apple, ANGLE Metal Renderer: Apple M3, Unspecified Version)`
- `glVersion`: `WebGL 2.0 (OpenGL ES 3.0 Chromium)`
- 输入投放：**真实 CDP 输入**（`Input.dispatchKeyEvent` / `Input.dispatchMouseEvent`），
  `inputDelivery: "cdp-input"`（未触发 DOM 事件回退）
- 生成的 sprite-batch shader（构建期 naga 31.0.1 现场编译到临时目录）：
  `sprite-batch.vertex.webgl2.glsl` 1096 bytes、`sprite-batch.fragment.webgl2.glsl` 630 bytes、
  `sprite-batch.webgl2.meta.json` 850 bytes
- Bun.build 浏览器 bundle：`main.js` **351107 bytes**（IIFE，注入了 `__VENTO_SPRITE_SHADER__`）
- 检查：**27 / 27 PASS**（初测 19/27，8 项失败全部由下面两个生产缺陷导致；修复后重新运行全部通过）
  - 初测失败项：`sprite.quadrants-texture-a`、`sprite.tint-multiplication`、`sprite.texture-switch-b`、`camera.orientation-probe`、`camera.pixel-shift`、`sprite.pointer-tint-down`、`sprite.pointer-tint-up`、`render.gl-errors`
- 通过的检查覆盖：BrowserPlatform real globals / `#game-canvas` 缓存 / CSS 640×360 → 后备缓冲 320×180、
  Engine.start → pause → step(2) 驱动 EngineRenderer → RenderGraph pass `scene`、
  SpriteBatch 提交 4 sprites / 3 runs（相邻同纹理合并 + 非相邻 A 另起 run）/ 3 次 `drawIndexed`、
  clearColor → `[51,102,153,255]`、真实键盘按键按下 / 保持 / 抬起与 `endFrame()` 边沿清理、
  ArrowRight 每帧相机 +8px、真实指针按下 / 移动 / 抬起与 CSS→backing 坐标换算（640×360 → 320×180）、
  指针 pressed/released 边沿清理、PNG 截图头校验 + 浏览器 `createImageBitmap` + OffscreenCanvas 2D 解码
  与 `readPixels` 逐像素一致（0 mismatch）、显式资源清理（input unbind / engine.dispose / batch.dispose /
  textureA/B / screenTarget，无 destroy 异常，清理后无残留 GL 错误）。
- 截图：`captureScreenshot(device, { format: "png" })` → **230663 bytes**，PNG 320×180、bitDepth 8、
  colorType 6、签名正确，浏览器解码与 `readPixels` 全帧一致（0 mismatch）。
- 引擎最终状态：7 帧（2 帧启动 + 1 帧恢复 probe 后场景 + 键盘按下/抬起 2 帧 + 指针按下/抬起 2 帧），
  7 次 EngineRenderer → 7 次 `scene` pass；单帧 `renderStats = {sprites:4, batches:3, drawCalls:3,
  vertices:16, indices:24}`；累计 `batchTotals = {sprites:28, batches:21, drawCalls:21, ...}`。
- **实际渲染像素（修复后）**：SpriteBatch 场景非背景像素 **16384** 个，bbox
  `{minX:24,minY:24,maxX:263,maxY:175}`（`pixelResults["diagnostic.initial-scan"]`）；四象限纹理
  TL 蓝 `[0,0,255,255]` / TR 红 `[255,0,0,255]` / BL 绿 `[0,255,0,255]` / BR 白 `[255,255,255,255]`、
  tint `[1,0.5,1,1]` 副本（BL `[0,128,0,255]` / BR `[255,128,255,255]`）、第二纹理棋盘格
  （TL/BR 黄 `[255,255,0,255]`、TR/BL 青 `[0,255,255,255]`）全部符合预期；`render.gl-errors` PASS
  （每帧结束 `gl.getError()` 为空，GL 错误 0 次）。初测（修复前）为全背景且 7 帧共 14 次 `0x502`。

### 生产缺陷 #1（阻断级，已修复）：WebGL2GraphicsDevice 的 Buffer 目标冲突使 `drawIndexed` / SpriteBatch 完全不渲染

- 位置：
  - `packages/graphics/src/webgl2/device.ts:406-425` `createBuffer()` 无论 usage 是什么都
    `gl.bindBuffer(ARRAY_BUFFER, glBuffer)`；
  - `packages/graphics/src/webgl2/device.ts:849-865` `writeBuffer()` 也固定
    `gl.bindBuffer(ARRAY_BUFFER, ...)` 上传；
  - `packages/graphics/src/webgl2/pass-encoder.ts:559-617` `drawIndexed()` 在绘制前
    `gl.bindBuffer(ELEMENT_ARRAY_BUFFER, indexBufferState.glBuffer)`。
- 规则（WebGL / WebGL2 规范，MDN `bindBuffer()` Exceptions）：
  **一个 `WebGLBuffer` 只能绑定到一个 target；再次绑定到另一 target 会产生 `INVALID_OPERATION`
  （0x502）且保持原绑定**。
  （参考 MDN: <https://developer.mozilla.org/en-US/docs/Web/API/WebGLRenderingContext/bindBuffer>，
  WebGL 2.0 spec §4.7.1）
- 后果：任何通过 `WebGL2GraphicsDevice` `createBuffer()` 创建的顶点 / 索引 / uniform buffer，
  在创建时就被永久绑定到 `ARRAY_BUFFER`；`drawIndexed()` 再把它绑到 `ELEMENT_ARRAY_BUFFER` 必然
  `INVALID_OPERATION`，紧接着 `drawElements` 因没有元素数组缓冲再次 `INVALID_OPERATION`，**索引绘制
  不会光栅化任何像素**。`SpriteBatch` 的所有绘制都走 `drawIndexed`，因此 WebGL2 下 SpriteBatch 全黑/空白。
  现有 `tools/spikes/webgl2-pixels` 只用了非索引 `draw()`，所以之前没有暴露该问题。
- 最小复现（页面内真实 Chrome 159 实测，无需生产代码；demo 的
  `pixelResults["diagnostic.webgl-buffer-single-target"]` 每次运行都会现场复测）：

  ```ts
  const gl = canvas.getContext('webgl2');
  const buffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);        // 0
  gl.getError();
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, buffer); // 同一 WebGLBuffer 换 target
  gl.getError();                                  // Chrome 159: 1282 (0x502 INVALID_OPERATION)
  ```

  实测 JSON：
  `{ created: true, firstBindError: 0, secondBindError: 1282, secondBindErrorHex: "0x502" }`。
  反过来先绑 `ELEMENT_ARRAY_BUFFER` 再绑 `ARRAY_BUFFER` 同样得到 1282。
- 本 demo 的端到端证据：
  - `sprite.batch-runs` PASS：`{sprites:4, batches:3, drawCalls:3, vertices:16, indices:24}`（命令流确实发出 3 次 `drawIndexed`）；
  - `render.gl-errors` FAIL：`{ total: 14, counts: { "0x502": 14 } }`（7 帧，`gl.getError()` 在每帧结束时清空队列）；
  - 排查时逐调用插桩（临时诊断，已从 demo 移除）定位到错误紧跟在
    `bindBuffer(0x8893 ELEMENT_ARRAY_BUFFER, …)` 与随后 `drawElements(...)` 之后（每个 draw call 各一次）；
    最终 demo 只在每帧结束 drain `gl.getError()`，Chrome 对排队同类错误有合并，7 帧共记录 14 次 `0x502`；
  - `diagnostic.initial-scan.nonBackgroundPixels = 0`，所有 sprite 采样点均为背景色 `[51,102,153,255]`；
    `camera.pixel-shift` 与 pointer tint 检查因此也无法产生任何像素变化。
- 影响面：P1 2D Demo 的真实 SpriteBatch 上屏、任何使用 `drawIndexed` 的 WebGL2 渲染路径都不可用。
- **修复（2026-12-16，已合并本切片）**：
  - `packages/graphics/src/webgl2/device.ts`：`resolveWebGL2BufferTargets(usage)` 按 usage 为每个实际 GL
    绑定目标（vertex → `ARRAY_BUFFER`、index → `ELEMENT_ARRAY_BUFFER`、uniform → `UNIFORM_BUFFER`）
    分配独立 `WebGLBuffer` 副本（`glBuffers` 映射），`createBuffer` 以对应 target `bufferData`，失败时删除已创建副本；
    `writeBuffer` 向全部副本同步写入；`destroy` 删除全部副本；避免任何 `WebGLBuffer` 跨 target 绑定。
  - `packages/graphics/src/webgl2/pass-encoder.ts`：draw 路径按目标取用副本（vertex/index/uniform）。
  - 回归测试：`tests/webgl2-buffer-targets.test.ts` 6 项（单 target / 多 target / 失败清理 / 目标映射与删除）；
    `tests/renderer-2d-sprite-batch.test.ts` 更新 fake GL 绑定断言；真实浏览器回归由本 spike 的
    SpriteBatch 场景 + `camera.pixel-shift` + `sprite.pointer-tint-*` 覆盖。

### 生产缺陷 #2（阻断级，独立于 #1，已修复）：OrthographicCamera2D 投影与生成 GLSL 的 Y 约定相反，世界「上」被画到屏幕「下」

- 位置：
  - `packages/renderer-2d/src/camera.ts:245-282` `getViewProjectionMatrix()`；
  - `docs/adr/0022` §「相机」写的是 `clip.y = -viewY * zoom * 2 / viewportHeight`
    且 **`clip.y = -1` 为屏幕顶部**（声称与 naga 生成 GLSL 的坐标约定一致）；
  - 构建期 naga 31.0.1 生成的 `sprite-batch.vertex.webgl2.glsl` 末尾：
    `gl_Position.yz = vec2(-gl_Position.y, gl_Position.z * 2.0 - gl_Position.w);`
    （`ADJUST_COORDINATE_SPACE`：再翻转一次 Y，并把 z 从 WebGPU [0,1] 映到 GL [-1,1]）。
- 算术与实测：`OrthographicCamera2D({ position:{x:160,y:90}, viewportWidth:320, viewportHeight:180, zoom:1 })`
  的矩阵输出为
  `m[5] = -2/180 = -0.011111111380159855`、`m[13] = +1`，即世界 `(0,0)`（屏幕左上 / 世界顶部）
  → `clip.y = +1`；生成 GLSL 再把 `gl_Position.y` 取反成 `-1`（GL 读回图像的底部）。
  demo 里的**非索引诊断绘制**（`camera.orientation-probe`，使用同一份生成 shader + 公共
  `WebGL2GraphicsDevice` API，完全绕开缺陷 #1，且 `glErrors: []`）把世界矩形 `(24,24)-(88,88)`
  实际画到 `readPixels` 的 `bbox = {minX:24, minY:92, maxX:87, maxY:155}`（正确契约应为 `minY:24, maxY:87`）；
  契约采样点 `(40,40)/(72,40)/(40,72)/(72,72)` 全是背景色；
  上下镜像位置采样为：
  - `(40,140) = [0,0,255,255]`（世界 TL 蓝色）
  - `(72,140) = [255,0,0,255]`（世界 TR 红色）
  - `(40,108) = [0,255,0,255]`（世界 BL 绿色）
  - `(72,108) = [255,255,255,255]`（世界 BR 白色）

  即 4 个纹理象限颜色、UV、tint、混合与纹理采样全部正确，**只有屏幕 Y 方向整体上下颠倒**：
  世界 `y=24` 出现在读回图 `y≈155`，与 `camera.worldToScreen(24,24) = (24,24)` 及指针坐标契约相反。
- 最小复现：本 demo 的 `camera.orientation-probe`（结果见 `pixelResults["diagnostic.camera-orientation-probe"]`）。
  也可在纯数学层复现：`camera.getViewProjectionMatrix()` 对世界 `(0,0)` 算出 `clip.y = +1`，
  与 ADR-0022「`clip.y=-1` 为屏幕顶部」直接矛盾；生成的 GLSL 又对 `gl_Position.y` 取反，
  因此最终像素上下颠倒。
- 影响面：一旦缺陷 #1 修复，所有 `SpriteBatch` 场景在 WebGL2 上都会相对 `worldToScreen` /
  `screenToWorld` / 指针拾取上下镜像；`rotation` 方向等也会跟着反。需要统一相机矩阵 / ADR 描述与
  naga 生成 GLSL 的 Y 约定。
- **修复（2026-12-16，已合并本切片）**：
  - `packages/renderer-2d/src/camera.ts`：`clip.y = +sy * viewY`（即 `clip.y = 2 * screenY / H - 1`，
    屏幕左上 = `(-1,-1)`），矩阵元素 `m[1] = -sy*s`、`m[5] = +sy*c`、`m[13] = sy*(s*px - c*py)`；
    naga 生成的 GLSL 再将 Y 取反，使屏幕顶部落到 WebGL NDC `+1`。
  - `docs/adr/0022`：更正投影公式与约定说明，记录初版符号错误与修正。
  - 回归测试：`tests/renderer-2d-camera.test.ts` 更新矩阵/映射断言；真实浏览器回归由本 spike 的
    `camera.orientation-probe`（修复后 bbox `{minX:24,minY:24,maxX:87,maxY:87}`）、`sprite.*` 与
    `camera.pixel-shift` 共同门禁。

> 备注：`camera.orientation-probe` 是 demo 内的诊断用非索引绘制（同一生成 shader，通过公共
> `WebGL2GraphicsDevice` 创建临时 pipeline/buffer，不涉及手写 GLSL，运行后销毁临时资源）；
> 它不会替代主场景的 `SpriteBatch` 路径，只是为了在缺陷 #1 阻断索引绘制时仍能独立定位 Y 方向问题。
> 主场景仍严格使用 `SpriteBatch` + `RenderGraph` pass `scene` + `Engine` + `EngineRenderer`。

---

## 1. 目录与文件

| 路径 | 职责 |
|---|---|
| `examples/web-2d-demo/index.html` | 静态页面：`<canvas id="game-canvas" width="320" height="180">`（CSS 640×360），无外部资源 |
| `examples/web-2d-demo/main.ts` | 浏览器胶水层（示例，不属于 `packages/**`）：BrowserPlatform → WebGL2 设备 → 生成 shader → 相机 / SpriteBatch / RenderGraph / Engine / InputState → 像素 / 截图 / cleanup；安装 `window.__VENTO_WEB_2D_DEMO__` 测试句柄 |
| `tools/spikes/web-2d-demo/run.ts` | 真实浏览器驱动：构建 shader 到临时目录 → Bun.build bundle → 临时本地 HTTP 服务 → 零依赖 CDP 启动 headless Chrome → 发送真实键盘 / 指针输入 → 调用页面测试句柄 → 校验 JSON → 清理 |
| `tools/spikes/web-2d-demo/check-json.ts` | JSON 报告 / 页面结果结构校验纯函数（`validateWebDemoResult` / `validateWebDemoReport`）+ `--json` stdout 自检 |
| `tools/spikes/web-2d-demo/README.md` | 本文档 |
| `tests/web-2d-demo-spike.test.ts` | 静态契约测试（不启动 Chrome）：文件 / 无依赖 / 禁止手写 GLSL / 关键接入标记 / 文档证据等级与实测记录 / JSON 校验函数 / CLI 解析 / 安全清理 |

零第三方依赖：驱动只用 Bun 内置 WebSocket + fetch 直接讲 Chrome DevTools Protocol，不使用 Playwright /
Puppeteer / chrome-remote-interface；不修改根 `package.json` / 无新 `package.json`。

## 2. 集成架构（demo 实际路径）

```
BrowserPlatform()                                  读取真实 window / document / navigator / localStorage / fetch
  → graphics.getScreenCanvas()                     找到并缓存 #game-canvas（宽 320 高 180，CSS 640×360）
  → graphics.createGraphicsContext(canvas,'webgl2') 返回 { kind:'webgl2', raw }
  → raw as WebGL2Context                           仅示例胶水层做 raw 适配（不改 packages/**）
  → new WebGL2GraphicsDevice(gl)
  → spriteBatchShaderFromGenerated(meta, files)    meta/files 来自 bundle 时注入的 __VENTO_SPRITE_SHADER__
  → 纹理 A / B（createTexture + writeTexture；top-down 数据按 WebGL v 向上约定反转行上传）
  → OrthographicCamera2D({ position:{x:160,y:90}, zoom:1, viewportWidth:320, viewportHeight:180 })
  → SpriteBatch(device, { shader, maxSpritesPerDraw: 2048 })
  → RenderGraph().addPass({ name:'scene', target: screenTarget, clearColor:[0.2,0.4,0.6,1], execute → batch.render })
  → InputState + bindPlatformInput(platform.input, inputState)
  → Engine({ platform, renderer, loop:{fixedStepMs:1000/60} })
       renderer.render():
         applyHeldCameraInput(inputState)   ← ArrowLeft/Right/Up/Down 每帧移动相机 8 世界 px
         SpriteBatch.add × 4                ← A(24,24,64,64) 白 / A(104,24) tint[1,0.5,1,1] /
                                             B(200,24) / A(24,112) tint 随指针按下变为 [1,0.5,0.5,1]
         graph.execute(device)              ← RenderGraph begin/clear/pass/submit/present
         inputState.endFrame()              ← 清理 pressed / released / wheel / events，保留 held 状态
  → device.readPixels(screenTarget.id)              顶行优先 RGBA8，做背景 / 象限 / tint / 相机位移校验
  → captureScreenshot(device, { format:'png' })     校验 PNG 头 + 浏览器 createImageBitmap + OffscreenCanvas 2D 解码对拍
  → finalize(): 显式回收 input unbind → engine.dispose → batch.dispose → textureA/B → screenTarget
```

Sprite 顺序（验证批处理合并）：`A`、`A(tint)`、`B`、`A(tint by pointer)` → 前两个相邻 A 合并为 1 run，
B 切换纹理另起 run，末尾 A 与前面 A 非相邻再起 run → `batches = 3`、`drawCalls = 3`。

页面测试句柄：`window.__VENTO_WEB_2D_DEMO__`（`getState` / `pause` / `resume` / `step` / 输入校验 /
`finalize`）；最终结果同时写入 `window.__VENTO_WEB_2D_DEMO_RESULT__`。页面启动后 `engine.start()` →
`engine.pause()`，随后由驱动用 `engine.step()` 确定性推进帧，避免 headless 下 rAF 竞态。

## 3. 前置条件

- Bun（实测 1.4.5）
- cargo 与构建期 naga 编译器（`tools/build-engine-shaders.ts` 每次运行都现场把 `assets/shaders/`
  下全部 WGSL（含 `sprite-batch.wgsl` 与 `mipmap-blit.wgsl`）编译到临时目录的 `shaders/`；
  页面只消费 `sprite-batch` 产物；**不读取 `dist/`**，无 `cargo` 时会在 stderr 给出明确提示）
- 本机 Chromium / Chrome（自动探测 `/Applications/Google Chrome.app/...`、Chromium、Edge、
  Playwright 缓存与 PATH；也可用 `CHROME_PATH=/abs/path` 显式指定）
- 可选 `CHROME_FLAGS="--use-angle=swiftshader --enable-unsafe-swiftshader"` 切换软件渲染（如果 Metal
  / 硬件 WebGL2 不可用）；默认保留硬件 ANGLE Metal

## 4. 使用

```bash
export PATH="$HOME/.bun/bin:$HOME/.cargo/bin:$PATH"

# 人类可读摘要（stdout）+ 退出码
bun run tools/spikes/web-2d-demo/run.ts

# --json：stdout 只输出一个 JSON 报告，摘要与诊断走 stderr；--out 另存 JSON 文件
bun run tools/spikes/web-2d-demo/run.ts --json --out /tmp/web-2d-demo-report.json

# 有头模式（调试用）
bun run tools/spikes/web-2d-demo/run.ts --headless=false

# 保留临时目录（bundle 页面、shader 生成物、Chrome profile）便于排查
bun run tools/spikes/web-2d-demo/run.ts --keep-temp --out /tmp/web-2d-demo-report.json

# 帮助
bun run tools/spikes/web-2d-demo/run.ts --help

# 校验 --json stdout 契约（内部同样会真实启动 Chrome；静态测试不调用它）
bun run tools/spikes/web-2d-demo/check-json.ts

# 静态契约测试（不启动 Chrome）
bun test tests/web-2d-demo-spike.test.ts
```

参数：`--json`、`--out <file>`（或 `--out=<file>`）、`--headless=true|false`、`--keep-temp`、`--help`/`-h`。
`--help` 优先于其他参数，只输出纯文本帮助并以 0 退出。未知参数或非法 `--headless=` 值报错并以 1 退出
（带 `--json` 时 stdout 仍输出一个失败 JSON）。

临时目录：`mkdtemp(join(tmpdir(), 'vento-web-2d-demo-'))`，内含 `shaders/`、`main.js`、`index.html`、
`profile/`。清理前校验目标必须是 `tmpdir()` 的直接子目录且以 `vento-web-2d-demo-` 开头，否则跳过并警告；
SIGINT → 退出码 130，SIGTERM → 退出码 143，均先关闭 WebSocket、结束 Chrome（SIGTERM 后必要时 SIGKILL）、
停止本地 HTTP 服务、删除临时目录（`--keep-temp` 除外）。

## 5. JSON 报告字段

`run.ts --json` 的 stdout 是**恰好一个** 2 空格缩进的 JSON 对象（`--help` 除外）；诊断、摘要与错误说明走 stderr。
`--out` 写入同一对象。退出码：`0` = 页面检查全部通过且清理成功；`1` = 构建 / 浏览器 / 输入 / 检查 /
参数 / 清理失败；`130` / `143` = 信号中断。

| 字段 | 类型 | 含义 |
|---|---|---|
| `spike` | `"web-2d-demo"` | 固定标识 |
| `evidenceLevel` | `"headless-browser-webgl2-demo"` | 证据等级标识（level 2，不等于真机） |
| `ok` | boolean | 是否成功；必须与 `exitCode === 0` 一致 |
| `exitCode` | 0 / 1 | 进程退出码 |
| `error` | string? | 失败时必填的错误说明 |
| `browser` | `{path, version}` | 实际启动的浏览器路径与 `--version` 首行（如 `Google Chrome 159.0.8154.59`） |
| `args` | string[] | 实际 Chrome 启动参数（含 `--headless=new` / `--window-size=1000,700` / 额外 `CHROME_FLAGS`） |
| `pageUrl` | string | 临时本地服务地址 `http://127.0.0.1:<port>/` |
| `headless` | boolean | 是否 headless 模式 |
| `shaderArtifacts` | `{dir, files:[{name,present,bytes}], allPresent}` | 本次现场构建的 sprite-batch 生成物 |
| `bundleBytes` | number | Bun.build 输出的 `main.js` 字节数 |
| `inputDelivery` | string | `"cdp-input"` / `"dom-event-fallback"` / `"mixed(cdp-input+dom-event-fallback)"` / `"none"`；如实记录输入投放方式 |
| `tempDir` | string? | 仅 `--keep-temp` 时出现，指向保留的临时目录 |
| `page` | object | 页面结果：`ok`、`checks[]`（`name`/`pass`/`expected`/`actual`/`detail?`）、`glRenderer`、`glVersion`、`error?`、`pixelResults`、`browserPlatform`、`engine`、`renderStats`、`batchTotals`、`input:{delivery,final}`、`screenshot:{bytes,width,height,pngSignatureOk,bitDepth,colorType,decodedPixelsMatch,decodedMismatchPixels}`、`shader` |
| `diagnostics` | `{consoleLines, exceptions}`? | 页面 console / 未捕获异常尾部（有则出现） |

`page.pixelResults` 含：`initial.samples`（约定采样点颜色）、`diagnostic.initial-scan`（非背景像素数 / bbox /
主色 / 已观察到的 GL 错误）、`diagnostic.webgl-buffer-single-target`（浏览器 buffer 单目标规则现场复测）、
`diagnostic.camera-contract`（`worldToScreen` 期望位置）、`diagnostic.camera-orientation-probe`
（非索引诊断绘制：采样、翻转 Y 采样、bbox、矩阵；修复后用于 Y 约定回归）、`camera.pixel-shift`、
`sprite.pointer-tint-down`、`sprite.pointer-tint-up`、`screenshot.decode`。

`validateWebDemoReport(report, exitCode?)` / `validateWebDemoResult(result)`（见 `check-json.ts`）校验：
spike / 证据等级 / ok 与 exitCode 一致 / 失败必有 error / 浏览器与 shader 产物结构 / checks 非空、
名称不重复、expected/actual 必填 / 通过时 page.ok 必须为 true 等。

## 6. 覆盖场景与检查清单（当前 27 项）

| 分类 | 检查名 | 本次结果 | 说明 |
|---|---|---|---|
| 构建期生成物 | `shader.generated-bundle` | PASS | `spriteBatchShaderFromGenerated` + `__VENTO_SPRITE_SHADER__`；1 uniform block + 1 texture + 入口点 |
| BrowserPlatform | `browser.platform` | PASS | 真实浏览器全局；`#game-canvas` 缓存；CSS 640×360 ↔ backing 320×180；input capability |
| Engine / RenderGraph | `engine.initial-frames` | PASS | `start() → pause() → step(2)` 驱动 `EngineRenderer` → `RenderGraph.execute(device)` → pass `scene` |
| SpriteBatch 批处理 | `sprite.batch-runs` | PASS | 4 sprites → 3 runs（相邻 A 合并、B 切换、非相邻 A 另起 run）；3 次 `drawIndexed` |
| 清屏 | `screen.background-clear` | PASS | clearColor `[0.2,0.4,0.6,1]` → `[51,102,153,255]` |
| 纹理 A 象限 | `sprite.quadrants-texture-a` | PASS（修复后） | 期望 TL 蓝 / TR 红 / BL 绿 / BR 白；实测采样四象限一致 |
| Tint | `sprite.tint-multiplication` | PASS（修复后） | tint `[1,0.5,1,1]` × 四象限；实测 BL `[0,128,0,255]` / BR `[255,128,255,255]` |
| 纹理切换 B | `sprite.texture-switch-b` | PASS（修复后） | B 棋盘格（TL/BR 黄 `[255,255,0,255]`，TR/BL 青 `[0,255,255,255]`），不同 TextureHandle 另起 run |
| 相机 Y 约定 | `camera.orientation-probe` | PASS（修复后） | 非索引诊断绘制 bbox `{minX:24,minY:24,maxX:87,maxY:87}`；翻转 Y 采样均为背景 |
| 键盘按下边沿 | `input.key-down-edge` | PASS | 真实 CDP `rawKeyDown` → BrowserPlatform window listener → `InputState.wasKeyPressed` |
| 键盘保持 | `input.key-held-after-step` | PASS | `endFrame()` 后 keyDown 仍为 true，pressed 边沿清除 |
| 相机键盘移动 | `camera.keyboard-position` | PASS | ArrowRight 每帧相机 +8 世界 px |
| 相机像素位移 | `camera.pixel-shift` | PASS（修复后） | 位移前非背景像素 16384；56160 像素比对 0 mismatch，腾出 8px 边缘为 clearColor |
| 键盘抬起 | `input.key-up-edge` / `input.key-up-cleared` | PASS | released 边沿出现，再经 `endFrame()` 清除 |
| 指针按下 | `input.pointer.down-edge` / `input.pointer.down-after-step` | PASS | CDP `mousePressed` → pointerDown + wasPointerPressed；step 后 pressed 清除、held 保留 |
| 指针坐标换算 | `input.pointer.coordinate-scale` | PASS | 640×360 CSS 坐标（如逻辑 80,40 → CSS 160+left, 80+top）→ 320×180 逻辑坐标，误差 ≤ 0.75 |
| 指针 tint | `sprite.pointer-tint-down` / `sprite.pointer-tint-up` | PASS（修复后） | 指针按下改 Sprite 4 tint `[1,0.5,0.5,1]` 且像素按 tint 变化；抬起恢复后全帧与 baseline 一致 |
| 指针移动 / 抬起 | `input.pointer.move` / `input.pointer.up-edge` / `input.pointer.up-after-step` | PASS | move 保持 pointerDown 且坐标更新；up 清 down 并出 released 边沿；step 后清边沿 |
| GL 错误 | `render.gl-errors` | PASS（修复后） | 每帧结束 drain `gl.getError()`：修复前 7 帧共 14 次 `0x502`，修复后 0 次 |
| PNG 截图 | `screenshot.png-header` / `screenshot.decode-matches-readpixels` | PASS | PNG 230663 bytes / 320×180 / colorType 6；浏览器解码逐像素等于 `readPixels`（0 mismatch） |
| 资源清理 | `resources.cleanup` | PASS | input unbind、engine.dispose、batch.dispose、textureA/B、screenTarget 无异常，清理后无残留 GL 错误 |

### 输入投放说明

- 键盘：CDP `Input.dispatchKeyEvent`（`rawKeyDown` / `keyUp`，带 `code`/`key`/`windowsVirtualKeyCode`）。
- 指针：CDP `Input.dispatchMouseEvent`（`mousePressed` / `mouseMoved` / `mouseReleased`，坐标为页面
  CSS 像素；驱动按 `canvas.getBoundingClientRect()` 把逻辑坐标换算成 CSS 坐标，再由 BrowserPlatform
  用同一 rect 换算回 320×180 逻辑坐标，从而真实验证缩放置换）。
- 回退：若 CDP 输入在轮询窗口（1.5s / 事件）内未观察到页面 InputState 变化，驱动会退回在页面内
  `window.dispatchEvent(new KeyboardEvent(...))` / `canvas.dispatchEvent(new PointerEvent(...))`，
  并把 `inputDelivery` 如实记为 `dom-event-fallback` 或 `mixed(...)`。本次实测全程走 CDP（`cdp-input`）。
- `Emulation.setFocusEmulationEnabled` / `Page.bringToFront` 为尽力而为的焦点辅助；失败不影响判定。

## 7. 本次实测原始数据摘要（2026-12-16）

- 运行命令：`bun run tools/spikes/web-2d-demo/run.ts --json --out /tmp/web-2d-demo-report.json`
- 进程退出码：`0`；`ok: true`（修复后最终实测；初测为退出码 `1` / `ok: false`，失败项见上表）
- `browser`: `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome` — `Google Chrome 159.0.8154.59`
- `glRenderer`: `ANGLE (Apple, ANGLE Metal Renderer: Apple M3, Unspecified Version)`
- `glVersion`: `WebGL 2.0 (OpenGL ES 3.0 Chromium)`
- `headless: true`；`inputDelivery: "cdp-input"`；`bundleBytes: 351107`
- 检查：27/27 PASS（初测 19/27；修复后最终实测全部通过）
- 截图：230663 bytes，320×180，bitDepth 8，colorType 6，`decodedPixelsMatch: true`，0 mismatch
- 资源清理：`destroyErrors: []`、`destroyedCount: 4`、`batchDisposed: true`、清理后 `glErrors: []`
- 初始场景像素扫描（修复后）：`nonBackgroundPixels: 16384`、`bbox: {minX:24,minY:24,maxX:263,maxY:175}`、`glErrors: []`（初测 `nonBackgroundPixels: 0`、`bbox: null`）
- buffer 规则诊断（浏览器规则现场复测，仍返回错误是预期）：`firstBindError: 0`、`secondBindError: 1282 (0x502)`
- 相机 probe（修复后）：`glErrors: []`、`nonBackgroundPixels: 4096`、`bbox: {minX:24,minY:24,maxX:87,maxY:87}`；
  翻转 Y 采样 `(40,140)/(72,140)/(40,108)/(72,108)` 均为背景色（初测 bbox y 92..155、镜像位置显示蓝/红/绿/白）；
  修复后矩阵 `[0.00625, 0, 0, 0, 0, 0.011111, 0, 0, 0, 0, 0, 0, -1, -1, 0, 1]`
- 相机位移（修复后）：`camera.pixel-shift` 检查 56160 像素，mismatches 0，edgeBackgroundMismatches 0，nonBackgroundPixelsBefore 16384

## 8. 未覆盖范围（不要把这些当作已验收）

- **真实移动设备**：未在 Android 真机 / Android WebView / iOS Safari / 微信小游戏 / 抖音小游戏上运行；
  本证据仅为本机 headless Chromium（level 2），模拟器 / 桌面浏览器通过 ≠ 真机通过。
- **真实触摸手势**：仅覆盖鼠标指针事件（pointerdown/move/up）与键盘；没有 touchstart/move/end、
  多点触控、手势取消（pointercancel）与手掌 / 滑动识别。
- **DPR / 安全区**：固定 CSS 640×360（隐含 DPR=1）与固定 320×180 backing；未覆盖 devicePixelRatio≠1、
  `visualViewport`、刘海 / 安全区、横竖屏旋转与 resize 自适应。
- **性能**：未测帧时间、draw call 上限、内存 / GPU 资源峰值或移动端性能；`maxSpritesPerDraw: 2048`
  仅验证配置有效，无压力 / 基准数据。
- **WebGPU 路径**：WebGPU 后端尚未实现（G4a 仅落地 DOM-free 上下文边界与 L0 能力/限制探测，ADR-0024；本切片不涉及，不伪造 WebGPU 能力）；本 demo 固定 WebGL2。
- **上下文丢失 / 恢复**：未覆盖 `webglcontextlost` / `webglcontextrestored`、资源重建与状态恢复。
- **音频 / 资源加载 / 场景系统 / 真实网络**：demo 只有内联生成的小纹理与本地静态服务，未涉及远程资源、
  资源包、音频、项目文件或场景切换。
- **跨浏览器**：仅在 Chrome 159 / ANGLE Metal 上实测；未验证 Firefox、Safari、Edge 或 SwiftShader 软件路径
  （`CHROME_FLAGS` 可切换但本次未跑）。
- **视觉断言范围**：SpriteBatch 的纹理四象限、tint、纹理切换、相机位移与 pointer tint 像素断言已在
  headless Chrome 159 / ANGLE Metal 上通过（27/27）；仍未覆盖真实移动 GPU / 驱动、色彩空间 / gamma、
  混合精度细节与性能。PNG 解码与 `readPixels` 全帧一致（0 mismatch）。

## 9. 复现与排查提示

- `--keep-temp` 会打印/写入 `tempDir`；目录内 `shaders/` 是本次 naga 生成的 GLSL + meta，
  `main.js` 是注入了 `__VENTO_SPRITE_SHADER__` 的 bundle，`profile/` 是 Chrome 临时用户目录。
- 如果失败且报告里没有 `page`，错误通常来自浏览器启动 / shader 构建 / bundling；stderr 摘要会附带
  Chrome stderr 尾部（最多 40 行）与 shader 构建提示（含 cargo 是否在 PATH 的提醒）。
- 页面 console / 未捕获异常会自动进入报告的 `diagnostics` 字段。
- 页面结果若因导航 / 异常丢失，驱动会报 `page evaluate exception` 或超时，并同样输出失败 JSON 与退出码 1。
