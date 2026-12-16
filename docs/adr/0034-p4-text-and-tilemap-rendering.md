# ADR-0034：P4 2D 文字渲染与瓦片地图渲染模块

- 状态：已生效
- 日期：2026-12-16
- 相关：[00-overview.md](../architecture/00-overview.md)、[07-graphics-abstraction.md](../architecture/07-graphics-abstraction.md)、[ADR-0022](0022-2d-camera-and-sprite-batch.md)、[ADR-0026](0026-cross-backend-2d-coordinates-and-webgpu-device-semantics.md)、[ADR-0032](0032-p4-rpg-framework-and-sprite-animation.md)

## 背景

P4 需要文字渲染（字体子集/glyph atlas/排版/打字机）与 TileMap/Isometric 渲染；既有 `@ventogame/renderer-2d` 的 `SpriteBatch` 已支持逐精灵 tint 与引擎 UV 约定（ADR-0022/0026），可在其上构建文字与瓦片渲染而不新增着色器、不按后端名分支、不手写 GLSL。战斗/对话/任务业务逻辑在 `@ventogame/rpg`（ADR-0032），渲染模块不得依赖 RPG/平台服务/渠道/业务语义。

## 决策

### 1. 文字渲染 `@ventogame/text`

- 依赖仅 `@ventogame/core`、`@ventogame/graphics`、`@ventogame/renderer-2d`（后者仅类型导入）；复用调用方传入的 SpriteBatch 着色器，不新增/嵌入 WGSL/GLSL，不创建 GPU pipeline/shader/bind group，不拥有设备/纹理；无 DOM/Node/平台/渠道/后端名分支/wall clock/随机/第三方依赖。
- **字体与子集**：内置确定性 5×7 ASCII 点阵字体 `BUILTIN_5X7_FONT`（ASCII 32–126 共 95 字符，等宽单元格宽 5 高 7，`advance=6`，`ascent=7`、`lineHeight=9`；纯数据、冻结）；`createFontSubset(font, characters?)` 去重保序/拒绝空集/控制字符/不支持字符（中文/emoji 等，`INVALID_ARGUMENT` 带 hint）；支持自定义 `BitmapFont` 扩展。
- **字形图集**：`buildGlyphAtlas({font?, characters?, subset?, padding?=1, maxWidth?=256, maxHeight?=1024})` 确定性行式紧凑打包（非 2 的幂；默认 95 字符 253×25）；RGBA8（覆盖像素白色+alpha，未覆盖透明）；字形像素坐标自上而下（y 向下），`FontAtlas.data` 为 **bottom-up**，数据第 0 行对应引擎 UV `v=0`（底边），`v0=(height-(y+h))/height`、`v1=(height-y)/height`，直接匹配 ADR-0026 的 `writeTexture` 契约与 SpriteBatch 左上顶点 `(u0,v1)` 采样字形顶部；溢出/空集/非法参数 `INVALID_ARGUMENT` 不部分生成。
- **GPU 上传**：`uploadFontAtlas(device, atlas)` 创建 RGBA8 `sampleCount:1`、usage 默认 `['sampled','copy-dst']` 纹理并 `writeTexture` RGBA8（`bytesPerRow=width*4`，不伪造 padding）；写入失败先 destroy 再重抛（destroy 失败不覆盖原错误），创建失败无残留；`FontAtlasTexture` 显式 `dispose()` 幂等仅销毁自有纹理，释放后 texture/uvRect/glyph 访问 `INVALID_STATE`，不拥有设备。
- **排版**：`measureText`（不需要图集/不生成 glyph，内容宽度/高度/行数）与 `layoutText`（`TextLayout {width,height,lineCount,lineHeightPx,lines,glyphs}`）；样式 `scale>0`（建议整数）、`maxWidth`、`align:left|center|right`、`lineHeight` 倍率、`letterSpacing`、`tabWidth`；CRLF/CR→LF、`\t` 扩展；显式换行保留；优先在可断空格处换行（无空格/超长单词按字符硬断）；空文本无行 0×0、`"\n"` 两空行；行宽不含尾随字距；对齐基准块宽（有 maxWidth 时为 maxWidth，否则最宽行宽）；空格不需在图集内；非法样式/不支持字符 `INVALID_ARGUMENT`。
- **打字机**：`Typewriter(text, {charsPerSecond?=30 | msPerChar?, startVisibleChars?})`（两者互斥）；按 Unicode 码点计数/截取不截断代理对；`advance(deltaMs)` 校验非负有限、累加余数、超大 delta 一次完成、0 不推进；`skip/reset/visibleText/progress/isComplete/layoutVisible`；无 timers/wall clock/random。与 RPG DialogueSession 的对话专用打字机独立（通用文字模块）。
- **精灵批处理**：`buildTextSprites(layout, texture, {x,y,tint,anchorX,anchorY,scale})` 每字形一 Sprite（空格/空文本不产生，顺序=layout 顺序，不重排；anchor 相对 layout 尺寸；tint 默认白）；`addTextToBatch(batch, ...)` 先完整校验/生成再顺序 `batch.add`，不拥有资源；错误传播（含 batch 已 dispose）。
- 测试 `tests/text-*.test.ts` 76 项（字体/图集/方向/上传/排版/打字机/精灵/静态边界），fake GL/WebGPU/Null 等级 1；限制：不支持中文/非 ASCII/复杂 shaping/kerning/双向文本/grapheme 合并/富文本/多页图集/动态字形/SDF/字体文件加载，无缓存增量排版；**未真实浏览器像素验证**。

### 2. 瓦片地图渲染 `@ventogame/renderer-tilemap`

- 依赖仅 `@ventogame/core`、`@ventogame/graphics`、`@ventogame/renderer-2d`（`Sprite`/`TextureHandle` 仅类型导入）；不依赖 `@ventogame/rpg`（测试中仅相对导入其 TileMap 对投影公式做对照）；不创建/销毁/拥有纹理/batch/设备，不写 UBO/draw，不按后端名分支，不新增 shader。
- 导出 `buildTileMapSprites(options)`、`submitTileMapSprites(batch, sprites)`、`drawTileMap(batch, options)`、薄门面 `TileMapRenderer`（`buildSprites/draw/dispose/isDisposed`；不缓存 GPU 资源）、`gridToWorld`/`worldToGrid`/`resolveTileProjection`、`atlasPixelsToUvRect`。
- 投影类型 `'orthographic' | 'isometric'`，返回格子中心/菱形中心：正交 `x=originX+(col+0.5)*tw, y=originY+(row+0.5)*th - elevation*es`；等距 `x=originX+((col-row)*tw)/2, y=originY+((col+row)*th)/2 - elevation*es`（与 `@ventogame/rpg` TileMap 在相同缩放下逐点一致）；tile Sprite 左上锚点 `x=center.x-tw/2, y=center.y-th/2`、width=tw、height=th、rotation=0（等距菱形依赖图集菱形透明纹理，不做非均匀几何旋转）；`scale` 缩放 tile 尺寸不缩放 origin。
- 图集：`TileAtlas {texture, tiles: Record<key,{uvRect} | {frames}>}`；帧数为 `animationFrame % frames.length` 由调用方传非负整数（无内部时钟）；空瓦片 `null/undefined/''/0` 跳过计 `emptyTiles`；未知/非法 tile id `INVALID_ARGUMENT` 带 path/hint；`atlasPixelsToUvRect` 按左上原点像素矩形换算引擎 v 向上 UV；支持 `tint` 与 `opacity`（最终 alpha=tint[3]*opacity）。
- 层/排序：基础层 + 可选 `layers` 覆盖 rows/columns/layer/sort/tint/opacity/elevation；按 `layer` 升序，同层基础层先、`layers` 顺序稳定；层内默认 `'depth'`（正交 row→column；等距 row+column→column→row），可选 `'row-major'`；确定性 tie-break。
- 裁剪：可选 `culling.bounds`（如 `camera.visibleBounds`）；按 Sprite AABB 与 bounds 闭区间相交，完全外才剔除（相切/部分保留，等距保守 AABB 不漏画）；统计 `{totalTiles, emittedTiles, culledTiles, emptyTiles, layers}`（`totalTiles=emittedTiles+culledTiles`）。
- 校验/原子性：`buildTileMapSprites`/`drawTileMap` 先完整校验全部选项/图集/层/瓦片/仰角/裁剪，不修改输入，非法不调用任何 `batch.add`；`batch.add` 错误原样传播；`TileMapRenderer.dispose()` 幂等，之后方法 `INVALID_STATE`。
- 测试 50 项（投影对照/UV 方向/排序/裁剪/大图/fake batch/Null 设备真实 SpriteBatch 提交与资源归零/生命周期/非法输入/静态边界），等级 1；限制：无实例化/GPU 批处理优化、无自动动画时钟、无多层混合/视差、无 Tiled 导入、无光照/碰撞、elevation 不参与排序、裁剪为保守 AABB、瓦片尺寸统一；**未真实浏览器像素验证**。

## 后续

- 2026-12-16 后续验证：`examples/rpg-demo` + `tools/spikes/rpg-demo` 在真实 headless Chrome 159.0.8154.59 / Apple Metal 3（等级 2 仅本机，非真机/微信）上完成 6 阶段 WebGL2/WebGPU 双后端对比（41/41 checks、全部 tolerance 0 `mismatchPixels:0`）：等距瓦片 7 地标双后端命中、5×7 字模逐像素对照 0 误差（上下翻转对照 166/548 误差）、打字机/动画/战斗/奖励状态联动；字图集与瓦片方向、UV 约定在真实驱动上验证通过，未修改包源码。
