# RPG Visual Demo（P4 视觉验收切片真实浏览器 Demo）

P4 视觉验收切片：用 `@ventogame/rpg` 的样例村庄与 `RpgGame` 真实玩法驱动，
`@ventogame/renderer-tilemap` 渲染等距瓦片地图、`@ventogame/renderer-2d` 渲染角色帧动画与 HUD、
`@ventogame/text` 渲染 5×7 点阵文字/打字机/选项，经 `RenderGraph` 渲染 **6 个确定性 320×180 阶段**
（`world → walk → dialogue-partial → dialogue-full → combat → reward`），在**真实 WebGPU** 与
**真实 WebGL2** 双后端逐像素对比（tolerance 0），并验证截图与资源释放。
真实浏览器 spike 实测：`stages 6/6`、`checks 41/41` 通过、`diagnostics: []`（详见
`tools/spikes/rpg-demo/README.md` 与 `/tmp/rpg-demo-report.json`）。

## 证据等级（如实声明）

- **证据等级 2**（`level 2`）：本机 headless Chrome 真实 WebGPU + 真实 WebGL2。
  报告枚举值：`evidenceLevel: "headless-browser-dual-backend"`。
- 实测日期：**2026-12-16**；主机：macOS arm64 / darwin；运行时：Bun 1.4.5；
  浏览器：**Google Chrome 159.0.8154.59**（`--headless=new --enable-unsafe-webgpu`；
  GPU 未禁用）；
  WebGPU adapter：`apple` / `metal-3` / `isFallbackAdapter: false`；
  WebGL2：`WebKit WebGL` / `WebGL 2.0 (OpenGL ES 3.0 Chromium)`。
- **未验证**：WeChat 小游戏（微信 WebGPU 仅 Android 且无 MRT / 异步管线编译 / `popErrorScope` 等）、
  Android WebView、iOS、真机、真实美术资产、音频、性能基线。headless Chrome 通过 ≠ 真机通过；
  本 Demo 的时间数字只是本机 headless JS 计时，**不是任何设备性能基线**。

## 目录结构

```
examples/rpg-demo/
  index.html   页面骨架（320×180 可见 WebGPU canvas + 隐藏 WebGL2 canvas）
  main.ts      浏览器 glue（由 spike driver 打包为 main.js，不提交产物）
  README.md    本文件
```

- 没有新增任何 WGSL / GLSL 文件，也没有手写着色器源：`main.ts` 只消费构建期注入的
  `assets/shaders/sprite-batch.wgsl` 与 `tools/build-engine-shaders.ts` 生成的
  GLSL / meta（`__VENTO_SPRITE_SHADER__`、`__VENTO_SPRITE_WGSL__`），
  用 `spriteBatchShaderFromGenerated` / `spriteBatchShaderFromWgsl` 构造 `SpriteBatchShader`。
  唯一后端差异是 `SpriteBatchShader.language`（`glsl-es-300` / `wgsl`），渲染器与业务代码
  均未按后端名分支。
- 本切片未修改根 `package.json` 脚本，请直接运行下列命令。

## 渲染链路

1. **真实设备**：`navigator.gpu.requestAdapter/requestDevice` → `WebGPUDevice` +
   `WebGPUScreenProvider`（可见 canvas `rgba8unorm` / `opaque` / `RENDER_ATTACHMENT | COPY_SRC`）；
   隐藏 `#webgl2-canvas` 的 `webgl2` 上下文 → `WebGL2GraphicsDevice`
   （`antialias:false, alpha:true, preserveDrawingBuffer:true`）。
2. **RPG 业务**：`createWuxiaSampleDefs()` 的确定性样例数据 → `RpgGame`；本地化只覆盖**显示字符串**
   （玩家/敌人/NPC 名称、技能/道具/任务标题、对话节点文本与选项文本），地图瓦片、marker、
   属性、奖励、种子、对话节点 id / `next` / `onEnter` / 条件 / 分支结构完全保留，
   由 `verifyBusinessSemanticsPreserved` 逐项核对并记录 `semanticsPreserved: true`。
   - 种子 8×6 等距村庄（`tileTypes: [grass, water, path]`，48 个瓦片）。
3. **瓦片渲染**：`buildTileMapSprites` / `drawTileMap`（`projection:'isometric', tileWidth:64,
   tileHeight:32, elevationStep:16, origin:144,40, scale:0.5`，`sort:'depth'`）；
   基础层映射 rpg 48 格，叠加层 `decor`（`layer:1`）放 3 个装饰：`(6,0) building`、
   `(7,1) tree`、`(0,3) tree` → 共 51 个瓦片、2 层、0 剔除。`renderer-tilemap` 的 `gridToWorld`
   与 `@ventogame/rpg` `TileMap.gridToWorld` 在全部 48 格逐格核对一致（`projectionMatches: 48`）。
4. **纹理（全部程序化、确定性、RGB8/RGBA8 字节）**：
   - 瓦片图集 `96×32`（5 个 32×16 菱形：`grass/path/water/building/tree`），按 ADR-0026 先按
     顶向下绘制、`reverseRows` 后 `writeTexture`（数据 row 0 = v=0）。地标像素用于方向校验：
     `water` 顶部亮波纹 / 底部深水、`building` 屋顶 / 墙 / 门、`tree` 树冠 / 树干。
   - 角色图集 `120×96`（4 行 × 6 帧，20×24/帧；帧 0..3 行走、4..5 待机；行 hero/elder/bandit/herbalist），
     同样 `reverseRows` 后上传；首帧不透明像素数 hero 268 / elder 276 / bandit 279 / herbalist 266（另含 2 行半透明脚影）。
   - 字体图集：`buildGlyphAtlas({})` → `253×25`、95 个可打印 ASCII 字形、padding 1；
     由 `uploadFontAtlas` 按其 bottom-up（row 0 = v=0）约定直接上传。
   - `1×1` 白色纹理用于 HUD/面板/边框/血条等 UI 矩形（最相邻过滤、clamp-to-edge）。
5. **角色动画**：`SpriteAnimation`（hero: `idle` 2 帧 ×300ms 循环、`walk` 4 帧 ×120ms 循环；
   其他角色 `idle` 2 帧 ×300ms），渲染前经 `toSprite` 取得校验后的 `uvRect`。
   所有推进由显式 `advance(deltaMs)` 完成（无 rAF / wall-clock 断言）。
6. **文字**：`layoutText`（`scale:1, lineHeight:1`，面板 `maxWidth:296`）→ `addTextToBatch`；
   `Typewriter`（20ms/字符）与 `rpg` `DialogueSession.advanceDialogue(deltaMs)` 同步推进。
7. **RenderGraph**（两个 Pass，双后端同一代码路径）：
   - `rpg-scene` → 每后端 320×180 RGBA8 离屏目标，`clearColor [0.08,0.09,0.12,1]`；
     依次 `drawTileMap` → 角色（按 `footY`、id 排序）→ UI 白纹理矩形 → 字体 glyph；
     相邻同纹理自动合并为 **4 个 run / 4 次 draw**（tile → char → white → font）。
   - `rpg-present` → 屏幕目标，`inputs:[rt]`，全屏 sprite 采样 `rt.colorTexture`（1 sprite / 1 draw）。
8. **回读与对比**：WebGPU `readPixelsAsync`、WebGL2 `readPixels` + 屏幕目标回读；
   `compareRgbaImages(a,b,{tolerance:0})` 与 `hashRgbaImage` 来自 `@ventogame/graphics`。
   每阶段还校验 WebGL2 屏幕回读与离屏回读一致（tolerance 0），
   以及 `sceneStats`（WebGPU 与 WebGL2 完全相等）、`tileStats`、`graph.executed`。
9. **页面 API**：`window.__ventoRpgDemo`（`getState/run/runSequence/renderStage/advance/finalize/getResult/dispose`）、
   `window.__ventoRpgDemoResult__`、`window.__ventoRpgDemoError`。`runSequence()` 运行完整确定性剧本；
   资源在剧本末尾显式释放，因此 `renderStage(name)` 在释放后返回该阶段缓存记录（`cached: true`），
   `dispose()` 幂等。

## 六个阶段（实测）

`advanceMs` 为确定性推进累计；每阶段均 `tolerance: 0`、`mismatchPixels: 0`、`maxChannelDelta: 0`、
WebGPU 与 WebGL2 hash 相同；`batches: 4` / `drawCalls: 4`，present Pass `1/1`。

| 阶段 | 内容 | WebGPU = WebGL2 hash | mismatch / maxΔ | scene sprites | glyphs | ui | chars | advanceMs |
|---|---|---|---|---|---|---|---|---|
| `world` | 等距村庄 + 4 角色待机帧 0 + 顶部 HUD（HP/MP/Gold/EXP、Quest: none） | `d2a80097bebff63c` | 0 / 0 | 94 | 37 | 2 | 4 | 0 |
| `walk` | hero 沿真实 6 步路径行走（tick 5：grid `(2.5,0)`、world `(184,60)`、walk 帧 3、HUD `Walk 3/6`） | `670a5478f3fceba0` | 0 / 0 | 101 | 44 | 2 | 4 | 400 |
| `dialogue-partial` | 长老 `start` 节点：Typewriter 420ms → 21/70 字符（`Elder: Bandits stole `），1 行；HUD 同 world | `197c4d9bc1a061cd` | 0 / 0 | 117 | 55 | 7 | 4 | 1380 |
| `dialogue-full` | `offer` 节点 57/57 字符完成，2 行左对齐 + 居中选项 `1. Accept   2. Decline`（47+17 glyph） | `90a6c54d72e33bf2` | 0 / 0 | 163 | 101 | 7 | 4 | 2580 |
| `combat` | 真实战斗第 4 轮结束（8 次动作）：Bandit HP 14/34、Hero HP 46/60、MP 21/24、血条、`Bandit used Fierce Chop! -7 HP` | `eee014c873498ca8` | 0 / 0 | 183 | 117 | 11 | 4 | 3860 |
| `reward` | `endCombat` 胜利结算：+50 EXP / +30 Gold、任务 Defeat 1/1、Iron Sword x1 / Healing Salve x2；bandit 消失 | `288f216cd79fa506` | 0 / 0 | 201 | 140 | 7 | 3 | 4460 |

> 每阶段 WebGPU 与 WebGL2 的 `sceneStats` 完全相等，`tileStats` 均为
> `totalTiles 51 / emittedTiles 51 / culledTiles 0 / emptyTiles 45 / layers 2`；
> `graph.executed = ["rpg-scene","rpg-present"]`、`skipped: []`、`degradations: []`；
> `rpg-present` 的 WebGL2 屏幕回读与离屏回读 6/6 逐像素一致。

### 阶段间像素差异（WebGPU 图像，15 对全量）

阈值：`minMismatchPixels = 500`、`minMaxChannelDelta = 16`；15/15 对 `passed: true`、
`hashesDiffer: true`，两后端各 6 个唯一 hash。实测最小 `mismatchPixels = 727`
（`dialogue-partial → dialogue-full`，纯文字差异），最小 `maxChannelDelta = 235`。

| 相邻阶段（consecutive） | mismatchPixels | 比例 | maxChannelDelta |
|---|---|---|---|
| `world → walk` | 897 | 1.56% | 241 |
| `walk → dialogue-partial` | 11498 | 19.96% | 241 |
| `dialogue-partial → dialogue-full` | 727 | 1.26% | 246 |
| `dialogue-full → combat` | 3464 | 6.01% | 247 |
| `combat → reward` | 3339 | 5.80% | 247 |

其余 10 对非相邻阶段差异更大（2294–12034 像素，`maxChannelDelta` 235–247），
全部记录在报告 `stageDifferences.pairs`。

### 动画 / 打字机 / RPG 数据（实测）

- **SpriteAnimation**：`hero idle` world 帧 0 → dialogue-partial 帧 1（`frameChanged: true`，
  `usedToSprite: true`）；`walk` 12 tick × 80ms 覆盖全部 4 帧（`framesVisited: [0,1,2,3]`，
  `changedFrames: 8`）；阶段 tick 5：`totalAdvanceMs 400`、`grid (2.5,0)`、`world (184,60)`、
  `clip: walk`、`frameIndex: 3`、帧内 `elapsedMs: 40`、`completedLoops: 0`；
  走完 960ms 后 `finalGrid (4,2)` 与 rpg `moveResult.finalPosition` 一致、`finalHeroFrame 0`、
  `completedLoops: 2`；第二段 6 tick 到 `(4,4)`。
- **Typewriter**：partial `Elder: Bandits stole `（21/70，progress 0.3，18 glyph，1 行）；
  full offer 57/57 完成（progress 1，主文字 47 glyph / 2 行，选项 17 glyph / 1 行）；
  对照两次同输入 trace `[6,18,39,57]` 完全一致；`advanceLog` 同步记录两次打字机采样。
- **RPG 探索**：`findPath`/`moveTo` `(0,0)→(4,2)` 6 步、路径 7 点、`arrived: true`、
  `reachedMarkers: [village-elder]`；第二段 `(4,2)→(4,4)` 2 步。
- **RPG 对话**：`interact('village-elder')` → 节点 `start → offer → accept`，
  `chosen: { nodeId: 'offer', choiceIndex: 0, choiceId: 'accept' }`；
  `onEnter` 写入对话变量 `flags.met_elder: true` 并接受任务 `bandit-trouble`
  （`active`，`defeat-bandit: 0` / `consult-herbalist: 0`）。
- **RPG 战斗**：固定动作序列 11 次（4 轮 + 第 5 轮 + 第 6 轮）：swift-strike / defend /
  healing-salve / attack×4，敌人 `performEnemyAction()`；第 8 次动作后为 `combat` 阶段：
  round 5、`currentActorId: hero`、status `active`、Bandit HP 14/34、Hero HP 46/60、MP 21/24，
  hero 对 bandit 伤害序列 `[12, 8, 8, 8]`（合计 36）；第 11 次动作胜利（round 6）。
  `endCombat()` 奖励：`+50 EXP / +30 Gold / Iron Sword x1 / Healing Salve x2`（`levelUps: []`，
  任务 delta `defeat-bandit 1/1`）；玩家最终 `HP 42 / MP 21 / Gold 40 / EXP 50 / Lv 1`；
  背包 `cloth-robe x1 / healing-salve x3 / iron-sword x1`；`worldFlags: { defeated:bandit-camp: true }`。

### 文字方向与字形校验

- 对 `dialogue-partial`（18 glyph）与 `dialogue-full`（47 glyph）在主面板背景 `(8,173)` 上
  按 5×7 字模逐像素比对（每 glyph 35 像素）：
  - partial：630 像素、`mismatches: 0`；若把字模上下翻转则 `flippedMismatches: 166`。
  - full：1645 像素、`mismatches: 0`；上下翻转 `flippedMismatches: 548`。
  - 双后端结果相同，证明字体 atlas 上传方向、glyph UV 与 `SpriteBatch` 采样在真实 WebGPU 与
    WebGL2 上均正向、非镜像、1× 清晰。
- 瓦片地标 7 点（water 顶波纹/底深水、building 屋顶/墙/门、tree 树冠/树干）在双后端均
  逐像素命中期望 RGBA，验证了瓦片图集 row 顺序、等距投影与 tile sprite 定位方向正确。

### 截图、清理与诊断（实测）

- **截图**（最终 `reward` 阶段）：
  - 可见 WebGPU canvas `toDataURL('image/png')` → 14401 bytes、PNG 签名正确、320×180、
    bitDepth 8、colorType 6，解码后与离屏回读逐像素一致（`mismatchPixels: 0`）。
  - `captureScreenshotAsync(off target, png)` → 230663 bytes、PNG 签名正确、320×180、
    bitDepth 8、colorType 6，解码后与 `readPixelsAsync` 逐像素一致（`mismatchPixels: 0`）。
- **显式清理**：两后端各释放 7 项（`batch.dispose`、`fontAtlasTexture.dispose`、tile/char/white
  纹理、离屏 `rt.destroy`、屏幕目标 `destroy`）→ `destroyedCount: 14`、`destroyErrors: []`；
  `batchesDisposed: {webgpu:true, webgl2:true}`、`batchPending: {0,0}`、
  `batchTotals.*.pending: 0`、`fontAtlasesDisposed: true`、`screenTargetsDestroyed: true`；
  重复 `dispose()` 幂等（`idempotentDispose: true`）；`glErrorsAfterCleanup: []`；
  `raw.destroy()` + `canvasContext.unconfigure()` 已执行。
- **诊断**：`uncapturedErrors: []`；WebGPU validation error scope 正常 push/pop 且无错误；
  cleanup 前 `device.lost` 与 `raw.destroy()` 前均未触发（`null`）；
  全程 `gl.getError()` 为空；页面 `error`/`unhandledrejection` 为空；
  driver 顶层 `diagnostics: []`、`pageDiagnostics.exceptions: []`、`wgslAssetHashMatch: true`。
- **本机 JS 计时（仅供参考，非性能基线）**：6 阶段 12 帧（两后端）渲染+回读总计
  `totalStageRenderMs` 82.1–93.7 ms（单阶段 12–26 ms，冷/热运行有波动，`performance.now()`）。

## 已知限制

- **仅支持 ASCII 点阵字体**：`@ventogame/text` 内置 5×7 字体只覆盖可打印 ASCII（95 字形），
  因此样例对话/UI 采用英文 ASCII 显示文案（仅显示字符串层本地化，rpg 业务语义不变），
  不支持中文/Unicode 渲染。
- **程序化占位美术**：瓦片与角色均为代码生成的确定性像素占位图，不代表最终美术资产或
  真实美术管线（PNG/WebP/KTX2 导入、图集打包、字体资产）。
- **演示脚本固定**：6 个阶段与战斗动作序列是为验收写死的确定性剧本；不是完整游戏循环 /
  输入系统 / 存档系统；`advance(deltaMs)` 为手动步进，不验证 rAF 主循环帧率。
- **证据范围**：仅本机 headless Chrome（真实 WebGPU + 真实 WebGL2）；不覆盖微信小游戏、
  Android WebView、iOS、真机与性能基线。真实设备需按 `docs/platform/` 清单另行验证。
- 本切片未修改 `@ventogame/text`、`@ventogame/renderer-tilemap`、`@ventogame/renderer-2d`
  任何源码：真实浏览器首轮运行未暴露这些包的渲染/方向缺陷（仅 Demo 自身的角色图集高度常量与
  菱形行宽公式在首次运行时修正）。
