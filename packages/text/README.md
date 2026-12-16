# `@ventogame/text` — 文字渲染模块（P4 垂直切片）

> 状态：已实现（2026-12-16）｜ 证据等级：**等级 1**（纯核心 / Null 设备 / fake 设备单测；未在真实浏览器渲染，未做真机验证）

## 1. 职责

`@ventogame/text` 是引擎级通用文字能力（不包含任何 RPG 对话/武侠业务），包含：

- **内置点阵字体**：确定性 5×7 像素字体 `BUILTIN_5X7_FONT`，覆盖可打印 ASCII 32–126（95 个字符），纯数据、无第三方字体文件；
- **字体子集与字形图集**：`createFontSubset` 校验/去重字符集合，`buildGlyphAtlas` 生成确定性紧致打包的 RGBA8 字形图集与字形度量/UV；
- **图集上传**：`uploadFontAtlas` / `FontAtlasTexture` 经统一 `GraphicsDevice` 创建 RGBA8 纹理、`writeTexture` 上传并显式 `dispose()`；
- **排版**：`layoutText`（测量、自动换行、对齐、缩放/字距/行高/制表符）与 `measureText`；
- **打字机**：`Typewriter` 按 `deltaMs` 确定性推进可见字符数（Unicode 码点粒度，无 timers / wall clock / 随机数）；
- **文本批处理**：`buildTextSprites` / `addTextToBatch` 生成 `Sprite[]` 并复用现有 `SpriteBatch` 2D 渲染链路。

**不负责**：GPU pipeline / shader / bind group 创建（复用调用方传入的 `SpriteBatch` 与 `sprite-batch` 着色器）、设备/纹理生命周期管理（图集纹理与 SpriteBatch 均由调用方显式释放）、中文/复杂字形 shaping/富文本/字体文件加载（见 §11）。

## 2. 依赖与边界

```text
@ventogame/text
├── @ventogame/core            EngineError / 错误码
├── @ventogame/graphics        GraphicsDevice / TextureHandle / TextureUsage 类型与接口
└── @ventogame/renderer-2d     Sprite / SpriteUvRect / SpriteBatch 类型（仅类型导入）
```

- 不依赖 DOM / Node / `node:*` / 平台适配器 / 渠道 / RPG / engine / assets / 第三方库；
- 无 `Date.now` / `Math.random` / timers / wall clock；无 `any`；无手写 WGSL/GLSL；
- **不按后端名分支**，不读取 `device.backend`；只调用统一 Renderer API（`createTexture` / `writeTexture` / `destroy`）；
- 图集数据与 `Sprite` 描述始终使用引擎 UV 空间（v 向上），跨后端行序适配由设备层按 ADR-0026 与 `SpriteBatch` 着色器变体负责；
- 显式释放，不依赖 GC：`FontAtlasTexture.dispose()`、`SpriteBatch.dispose()`、设备 `destroy()` 由调用方按顺序调用。

## 3. 目录结构

```text
packages/text/
├── package.json
├── tsconfig.json
├── README.md
└── src/
    ├── index.ts        公共导出
    ├── validation.ts   INVALID_ARGUMENT / INVALID_STATE 校验辅助
    ├── font.ts         内置 5x7 点阵字体数据与 BitmapFont 校验
    ├── atlas.ts        字体子集、图集打包、RGBA8 数据、uvRectOfGlyph
    ├── upload.ts       FontAtlasTexture / uploadFontAtlas
    ├── layout.ts       measureText / layoutText
    ├── typewriter.ts   Typewriter
    └── sprites.ts      buildTextSprites / addTextToBatch
```

## 4. 内置字体与度量

`BUILTIN_5X7_FONT`（`id = 'builtin-5x7'`，`BUILTIN_5X7_FONT_ID`）：

| 度量 | 值 | 说明 |
|---|---|---|
| 字符集 | ASCII 32–126（95 个） | `PRINTABLE_ASCII` 升序；不支持中文 / 组合字符 / shaping |
| `glyphWidth × glyphHeight` | 5 × 7 | 单元格像素尺寸，等宽 |
| `advance` | 6 | 5 列字形 + 1 列字距（等宽，包括空格） |
| `bearingX` / `bearingY` | 0 / 7 | `bearingY` 为基线到字形顶部距离 |
| `ascent` / `descent` | 7 / 0 | 基线在字形底部 |
| `lineHeight` | 9 | 7 行字形 + 2 行默认行间距 |

- 每个字形 `BitmapGlyph` 为纯数据：`{ char, width, height, advance, bearingX, bearingY, rows: number[7] }`；
- `rows[y]` 是行掩码：`bit (width - 1 - x)` 为 1 表示第 `x` 列像素点亮（5 位掩码 bit 4 = 最左列）；
- 字体对象、每个字形与 `rows` 数组均 `Object.freeze`；`glyphs` 类型为 `ReadonlyMap<string, BitmapGlyph>`；
- 可通过实现 `BitmapFont` 接口扩展拉丁扩展 / 自定义点阵字体；子集、图集、排版、打字机算法均不绑定内置字体表。

## 5. 字体子集与字形图集

### 5.1 API

```ts
createFontSubset(font: BitmapFont, characters?: string | Iterable<string>): FontSubset
buildGlyphAtlas(options?: {
  font?: BitmapFont;                // 缺省 BUILTIN_5X7_FONT；与 subset 互斥
  characters?: string | Iterable<string>; // 缺省全部字形码点升序（内置即 ASCII 32–126）；与 subset 互斥
  subset?: FontSubset;              // createFontSubset 结果；不能与 font/characters 同传
  padding?: number;                 // 非负整数，缺省 1
  maxWidth?: number;                // 正安全整数，缺省 256
  maxHeight?: number;               // 正安全整数，缺省 1024
}): FontAtlas
uvRectOfGlyph(atlas: FontAtlas, char: string): SpriteUvRect
```

`FontAtlas`：

```ts
interface FontAtlas {
  font: BitmapFont;
  characters: readonly string[];        // 子集字符（去重、确定性顺序）
  padding: number;
  width: number;                        // 实际占用宽度（紧致，非 2 的幂）
  height: number;
  data: Uint8Array;                     // RGBA8，length = width * height * 4
  glyphs: ReadonlyMap<string, GlyphMetrics>;
}
interface GlyphMetrics {
  char: string;
  x: number; y: number;                 // 图集内像素坐标（自上而下，y 向下；y 为字形顶部行）
  width: number; height: number;        // 字形像素尺寸
  advance: number; bearingX: number; bearingY: number;
  u0: number; v0: number; u1: number; v1: number; // 引擎 UV 空间（v 向上，v0 < v1）
}
```

### 5.2 子集规则

- `characters` 缺省为字体全部字符按 Unicode 码点升序（内置字体 = ASCII 32–126）；
- 每个元素必须是恰好 1 个 Unicode 码点；重复字符**去重并保留首次出现顺序**（不报错）；
- 控制字符（`< 0x20` 或 `0x7f`，含 `\n` / `\t`）、不在字体中的字符（内置字体之外的非 ASCII，如中文 / emoji）抛 `EngineError('INVALID_ARGUMENT')`（带 hint）；
- **空子集拒绝**：`""` / `[]` / 空迭代器抛 `INVALID_ARGUMENT`；
- 传入非字符串 / 非可迭代对象 / 多码点元素抛 `INVALID_ARGUMENT`。

### 5.3 图集打包策略（确定性）

- 字符顺序 = 子集顺序；行式紧凑打包：从左到右排列，放不下换行；
- 左上从 `(padding, padding)` 开始，字形之间与四周保留 `padding` 像素透明间距（防止采样渗色）；
- 图集尺寸取实际占用范围（紧致，不补齐到 2 的幂）：
  `width = max(glyph.x + glyph.width + padding)`、`height = max(glyph.y + glyph.height + padding)`；
- 默认参数（95 字符、padding=1、maxWidth=256）确定性地得到 **253×25**；
- 溢出校验：单个字形加两侧 padding 超过 `maxWidth` / `maxHeight`，或行打包后高度超过 `maxHeight`，抛 `INVALID_ARGUMENT`（带 hint，指明当前限制与调整建议）；
- 相同字体/子集/选项中重复构建逐字节一致（`data` 为新分配数组）。

### 5.4 图集数据与 UV 方向约定（重要）

- `FontAtlas.data` 是 RGBA8，覆盖像素 = `[255, 255, 255, 255]`（白色 + alpha 覆盖），未覆盖/未使用 = `[0, 0, 0, 0]`；
- **数据行序遵循引擎 `writeTexture` 契约（ADR-0026）：数据第 0 行对应 `v=0`（底边），即图集数据为 bottom-up（自下而上）行序**：
  自上而下字形坐标行 `y` 写入数据行 `height - 1 - y`。这与 `examples/web-2d-demo` 上传 top-down 图像前的 `reverseRows` 约定一致；
- 引擎 UV 约定 `v` 向上：字形 `u0 = x / width`、`u1 = (x + w) / width`、`v0 = (height - (y + h)) / height`（底边，较小）、`v1 = (height - y) / height`（顶边，较大）；因此 `v0 < v1`，与 `Sprite.uvRect`（`v0` 底边、`v1` 顶边）一致；
- `SpriteBatch` 四边形左上顶点取 `(u0, v1)`，采样到图集字形顶部行；字形顶部显示在屏幕顶部，不镜像；
- 上传时直接传 `atlas.data`（**不预先翻转行**），不伪造行填充；设备层按 ADR-0026 处理自己的物理行序（`SpriteBatch` 的着色器变体在内部适配 v 方向），本包不按后端名分支。

## 6. GPU 上传：`uploadFontAtlas` / `FontAtlasTexture`

```ts
uploadFontAtlas(
  device: GraphicsDevice,
  atlas: FontAtlas,
  options?: { label?: string; usage?: readonly TextureUsage[] },
): FontAtlasTexture

class FontAtlasTexture {
  get texture(): TextureHandle;       // dispose 后抛 INVALID_STATE
  get atlas(): FontAtlas;
  get width(): number;
  get height(): number;
  get label(): string;                // 缺省 'font-atlas'
  get disposed(): boolean;
  assertAlive(): void;                // disposed 时抛 INVALID_STATE
  uvRectOf(char: string): SpriteUvRect; // dispose 后 INVALID_STATE；字符缺失 INVALID_ARGUMENT
  glyph(char: string): GlyphMetrics;
  dispose(): void;                    // 幂等
}
```

- 纹理描述：`{ label, width, height, format: 'RGBA8', sampleCount: 1, usage }`，缺省 `usage = ['sampled', 'copy-dst']`，`mipmaps` 缺省 `false`；
- `writeTexture` 显式传 `{ mipLevel: 0, width, height, bytesPerRow: width * 4 }`，上传 `atlas.data` 原字节；不要求 256 字节行对齐（由 `resolveTextureWriteLayout` 与设备层处理）；
- 创建前校验 `device` / `atlas` / `options` 与设备 `maxTextureDimension2D`；非法参数抛 `INVALID_ARGUMENT`，不创建纹理；
- **失败清理**：`writeTexture` 失败时先调用 `device.destroy(handle)` 释放刚创建的纹理，再重抛**原始错误**；清理失败不覆盖原始错误；`createTexture` 失败时无资源可清理；
- **显式释放**：`dispose()` 幂等，仅第一次调用 `device.destroy(texture)`；释放后 `texture` / `uvRectOf` / `glyph` / `assertAlive` 抛 `INVALID_STATE`，`atlas` / `width` / `height` / `label` / `disposed` 仍可读取；不拥有设备；
- 不覆盖/不销毁调用方其他纹理；不依赖 GC。

## 7. 排版：`layoutText` / `measureText`

```ts
interface TextStyle {
  font?: BitmapFont;       // measureText 缺省 BUILTIN_5X7_FONT；layoutText 中必须与 atlas.font 为同一对象或省略
  scale?: number;          // > 0 有限数字，缺省 1（点阵字体建议整数倍）
  maxWidth?: number;       // > 0 有限数字；省略不自动换行
  align?: 'left' | 'center' | 'right'; // 缺省 'left'
  lineHeight?: number;     // 行高倍率 > 0，缺省 1；行距 = font.lineHeight * lineHeight * scale
  letterSpacing?: number;  // >= 0 有限数字，字体像素（随 scale 缩放），缺省 0；仅加在相邻字符之间
  tabWidth?: number;       // 正安全整数，缺省 4
}
layoutText(text: string, options: TextStyle & { atlas: FontAtlas }): TextLayout
measureText(text: string, options?: TextStyle): TextMeasure
```

`TextLayout`：`{ width, height, lineCount, lineHeightPx, lines, glyphs }`

- `lines[i] = { text, width, x, y, glyphs }`；`glyphs[i] = { char, x, y, width, height, uvRect, advance, lineIndex }`；
- 坐标为缩放后的逻辑像素；世界坐标 `x` 向右、`y` 向下；文本块原点 `(0,0)` 在左上角；
- 空格计入行宽与 `line.text`，但**不产生 layout glyph / sprite**；空格度量取自字体的空格字形（不要求空格出现在图集子集中）；其他字符必须存在于图集（或 `measureText` 的字体中），否则 `INVALID_ARGUMENT`；
- `layout.width` 为**块宽**（见下）；`layout.height = 行数 × 行距`；
- `measureText` 不生成 glyph / UV、不需要图集；`width` 为**内容宽度**（最宽行宽），`height = 行数 × 行距`，`lineHeightPx` 总是返回。

### 7.1 规范化

- `\r\n` 与单独 `\r` 规范化为 `\n`；`\t` 展开为 `tabWidth` 个空格；
- 其他控制字符（`< 0x20` 且非 `\n`，或 `0x7f`）抛 `INVALID_ARGUMENT`；
- 不支持字符（图集/字体之外的字符，如中文、emoji）抛 `INVALID_ARGUMENT`（带 hint）。

### 7.2 自动换行（提供 `maxWidth` 时）

- 字符贪心填充；超过 `maxWidth` 时优先在当前行**最后一个前面有非空格内容的空格**处断行；
- 断行处的空格被消耗（不计入上一行末尾，也不带入下一行行首）；断点前的连续尾随空格被裁剪；
- 若溢出字符本身是空格：在此断行，消耗该空格及紧随其后的连续空格；
- 特殊边角：如果整行只有放不下的空格（没有可绘制内容），不会产生空行，这些空格在断点被消耗；
- 当前行没有可断空格（超长单词 / 无空格文本 / 行首只有空格）时按字符硬断；
- 单个字形本身宽于 `maxWidth` 时独占一行（行宽可超过 `maxWidth`，不静默截断字形）；
- 显式 `\n` 始终换行，空段落产生空行（`"A\n\nB"` 3 行）；`"\n"` 2 个空行；
- 前导空格保留并计入行宽；显式行尾空格保留并计入行宽；
- **空字符串 `""` 表示没有行**：`lines = []`、`width = 0`、`height = 0`、`lineCount = 0`、`glyphs = []`（即使提供 `maxWidth` 也是 0×0）。

### 7.3 行宽与对齐基准

- 行宽 = `Σ(字符 advance × scale) + (字符数 - 1) × letterSpacing × scale`（**含字距、不含尾随字距**）；空格按空格 advance 计；
- 对齐基准是**块宽**：提供 `maxWidth` 时块宽 = `maxWidth`（即使所有行更短）；否则块宽 = 最宽行宽；空文本（0 行）块宽 = 0；
- `left` → 行 x = 0；`center` → 行 x = `(块宽 - 行宽) / 2`；`right` → 行 x = `块宽 - 行宽`；
- 因此 `layoutText(...).width` 是**块宽**（提供 `maxWidth` 时等于 `maxWidth`），`measureText(...).width` 是**内容宽度**（最宽行宽）；
- glyph 位置：`x = 行偏移 + pen + bearingX × scale`；`y = 行顶 + (font.ascent - bearingY) × scale`；`advance` 字段为缩放后的字形前进距离（不含字距）。

### 7.4 非法样式

`scale <= 0` / `maxWidth <= 0` / `lineHeight <= 0` / `letterSpacing < 0` / `tabWidth` 非正整数 / `align` 不在三值内 / NaN / Infinity 均抛 `INVALID_ARGUMENT`（带 hint）。

## 8. 打字机：`Typewriter`

```ts
new Typewriter(text: string, options?: {
  charsPerSecond?: number;     // > 0 有限数字，缺省 30
  msPerChar?: number;          // > 0 有限数字；与 charsPerSecond 互斥
  startVisibleChars?: number;  // 非负安全整数，<= 总码点数，缺省 0；reset() 恢复到此值
})
```

| 成员 | 语义 |
|---|---|
| `text` / `totalChars` | 原始文本 / 按 **Unicode 码点**（`Array.from`）计数的总字符数 |
| `visibleChars` / `visibleText` | 当前可见码点数 / 前 `visibleChars` 个码点拼成的字符串（不截断 UTF-16 代理对） |
| `progress` / `isComplete` | `visibleChars / totalChars`（空文本为 1）/ 是否已显示全部（空文本为 true） |
| `msPerChar` / `startVisibleChars` | 每码点毫秒间隔 / 初始及 `reset()` 可见码点数 |
| `advance(deltaMs)` | 校验 `deltaMs` 为非负有限数字（否则 `INVALID_ARGUMENT` 且**不修改状态**）；按毫秒累加器推进，返回推进后的可见码点总数 |
| `skip()` | 立即显示全部并清空余数 |
| `reset()` | 恢复到 `startVisibleChars` 并清空余数 |
| `layoutVisible(options)` | 等价于 `layoutText(this.visibleText, options)` |

- 速度参数：`charsPerSecond` 与 `msPerChar` **只能提供一个**，同时提供抛 `INVALID_ARGUMENT`；缺省 `charsPerSecond = 30`（`msPerChar = 1000 / 30`）；
- 推进语义：`pendingMs += deltaMs`；`steps = floor(pendingMs / msPerChar)`；每步显示 1 码点，余数保留到下次；一次超大 `deltaMs` 可直接完成并清零余数；`deltaMs = 0` 不推进；完成后 `advance` 返回 `totalChars` 且不改变状态；
- 所有码点（包括换行 `\n`、空格）都计入速度，1 码点 = 1 步；组合字符 / ZWJ emoji 序列按码点逐个计数，**不做 grapheme cluster 合并**；
- 确定性：只依赖构造参数与 `advance` 调用序列，不依赖定时器 / `Date` / `performance` / 随机数；`startVisibleChars` 超过总码点数或非法抛 `INVALID_ARGUMENT`。

## 9. 文本精灵与 `SpriteBatch` 集成

```ts
interface TextSpriteOptions {
  x?: number;              // 锚点映射到的世界坐标，缺省 0
  y?: number;
  tint?: readonly [number, number, number, number]; // 缺省 [1,1,1,1]
  anchorX?: number;        // [0,1]，相对排版块宽，缺省 0（左）
  anchorY?: number;        // [0,1]，相对排版块高，缺省 0（上）
  scale?: number;          // 以锚点为中心的额外缩放 > 0，缺省 1
}
buildTextSprites(layout: TextLayout, texture: TextureHandle, options?: TextSpriteOptions): Sprite[]
addTextToBatch(batch: SpriteBatch, layout: TextLayout, texture: TextureHandle, options?: TextSpriteOptions): number
```

- 每字形 1 个 `Sprite`（空格 / 空文本 / 仅换行不产生 sprite），顺序 = layout 顺序（行序 → 字符序），不重排；
- 锚点：排版块矩形上的 `(anchorX × layout.width, anchorY × layout.height)` 映射到世界 `(x, y)`；`scale` 以锚点为中心缩放字形位置、尺寸与偏移；
- 生成 `{ texture, x, y, width, height, tint, uvRect }`，`uvRect` 直接来自 layout glyph（引擎 UV 空间 v 向上，左上顶点在 SpriteBatch 内取 `(u0, v1)`，与图集 bottom-up 数据匹配）；
- `addTextToBatch` 先完整校验并生成全部精灵，再按顺序调用 `batch.add(sprite)`；不创建 pipeline / shader / bind group，不拥有设备 / 纹理；返回新增 sprite 数（`batch` 已 dispose 时由 `SpriteBatch.add` 抛 `INVALID_STATE`）；
- 调用方使用现有 `SpriteBatch`（传入构建期生成或 WGSL 的 `sprite-batch` 着色器）渲染；释放顺序建议：`batch.dispose()` → `atlasTexture.dispose()`。

典型用法：

```ts
const atlas = buildGlyphAtlas({ characters: 'HP: 100/100\nPress A' });
const atlasTexture = uploadFontAtlas(device, atlas, { label: 'hud-font' });
const layout = layoutText('HP: 100/100\nPress A', { atlas, maxWidth: 160, align: 'center' });

// 在 RenderPass 中每帧：
addTextToBatch(spriteBatch, layout, atlasTexture.texture, { x: 20, y: 16, tint: [1, 0.9, 0.7, 1] });
spriteBatch.render(pass, camera);

// 退出时显式释放（不依赖 GC）：
spriteBatch.dispose();
atlasTexture.dispose();
```

## 10. 测试与证据等级

- **证据等级：等级 1**（纯核心 + Null 设备 + fake 设备单测），不涉及真实浏览器 / 真实 GPU 驱动 / 真机 / 定时器 / 网络；
- 测试文件：
  - `tests/text-font-atlas.test.ts` — 字体覆盖/度量/冻结、子集校验、图集打包/溢出/确定性、RGBA8/透明区域、bottom-up 数据与 UV 方向采样、自定义字体；
  - `tests/text-layout.test.ts` — 测量/缩放/字距/行高/制表符/CRLF/空文本、换行（空格优先/硬断/超长字形/空格消耗）、对齐基准、glyph 坐标与 uvRect、大文本、非法输入；
  - `tests/text-typewriter.test.ts` — 速度/累加器/0 与超大 delta、skip/reset/startVisibleChars、空文本、Unicode 码点与代理对、非法 delta 不部分修改状态、layoutVisible；
  - `tests/text-render.test.ts` — `uploadFontAtlas` 在 Null / fake WebGL2 / fake WebGPU 上的描述符、`writeTexture` 参数与逐字节数据、上传失败清理、destroy 失败保留原错误、dispose 幂等与释放后 `INVALID_STATE`；`buildTextSprites` 的 tint/锚点/缩放/偏移/uvRect 与 `computeSpriteQuad` 方向验证；真实 `SpriteBatch` + Null 设备一帧渲染统计与资源归零；
  - `tests/text-boundary-static.test.ts` — 模块边界 / 依赖 / 无 DOM/平台标识符 / 无后端/渠道名 / 无嵌入着色器 / 无 any / 无定时器随机时间 / package.json / tsconfig / README 约束。

验证命令：

```bash
bunx tsc -p packages/text/tsconfig.json --noEmit
bun test tests/text-*.test.ts
```

**未做真实浏览器渲染验证**：图集行序与 UV 方向由 ADR-0026 契约、fake WebGL2/WebGPU 上传断言、`computeSpriteQuad` 采样测试与现有 `examples/web-2d-demo` / `web-gpu-demo` 的同一行序约定推导；真实浏览器像素渲染留待主智能体在 RPG visual demo 中接入验证。

## 11. 限制与后续

- **不支持中文 / 非 ASCII / 复杂字形 shaping / 双向文本 / 字偶距（kerning）/ grapheme cluster**；内置字体只有 ASCII 32–126，其他字符在子集/排版/测量中抛 `INVALID_ARGUMENT`；扩展需提供自定义 `BitmapFont`（拉丁扩展）或后续接入 glyph shaping / 字体文件加载；
- **不支持富文本**（多字体/多颜色 runs）、下划线/描边/阴影/裁剪、文本选择、输入法；
- 点阵字体建议使用整数 `scale`；非整数缩放由采样器（默认 nearest）光栅化，可能产生像素粗细不均；
- 合成/缓存未做：`layoutText` 对大文本为单次线性/贪心排版（测试 2000 字符约数毫秒），未实现增量排版或布局缓存；
- 打字机不绑定主循环 / 定时器：由调用方每帧传入 `deltaMs`；`startVisibleChars` 的 `reset()` 语义为回到初始值（不是回到 0）；
- 图集使用紧致尺寸（非 2 的幂）与行式打包；没有多页图集 / 动态字形上传 / SDF 字体；
- 本包未修改根 `tsconfig.json`（尚无 `@ventogame/text` path 映射与 `typecheck` 脚本入口）、`docs/roadmap.md`、`docs/architecture/00-overview.md` 与 ADR（由主智能体按仓库流程同步）；
- 后续：主智能体在真实浏览器 RPG Demo 中接入 `uploadFontAtlas` + `layoutText` + `Typewriter` + `SpriteBatch`，验证双后端像素方向与中文/多字体扩展评估。
