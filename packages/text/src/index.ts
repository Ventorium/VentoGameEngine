/**
 * `@ventogame/text` — P4 文字渲染模块（后端无关、确定性、无 DOM / Node / 平台依赖）。
 *
 * 提供：
 * - 内置 5×7 点阵字体 `BUILTIN_5X7_FONT`（可打印 ASCII 32–126，等宽 advance=6）；
 * - 字体子集 `createFontSubset` 与确定性字形图集 `buildGlyphAtlas` / `uvRectOfGlyph`；
 *   RGBA8 数据按 ADR-0026 `writeTexture` 契约（数据第 0 行 = v=0，bottom-up）组织；
 * - GPU 图集上传 `uploadFontAtlas` / `FontAtlasTexture`（仅经统一 `GraphicsDevice`，
 *   显式幂等 `dispose()`，上传失败先销毁纹理再重抛）；
 * - 排版 `layoutText`（换行 / 对齐 / 字距 / 行高 / 缩放 / 制表符）与 `measureText`；
 * - 打字机 `Typewriter`（按 Unicode 码点推进，无 timers / wall clock）；
 * - 文本精灵 `buildTextSprites` / `addTextToBatch`（复用 `SpriteBatch`，本包不建管线/shader）。
 *
 * 限制：不支持中文 / 复杂字形 shaping / 富文本 / 字体文件加载；详见 README。
 */

export {
  BUILTIN_5X7_FONT,
  BUILTIN_5X7_FONT_ID,
  PRINTABLE_ASCII,
} from './font';
export type { BitmapFont, BitmapGlyph } from './font';

export {
  buildGlyphAtlas,
  createFontSubset,
  uvRectOfGlyph,
} from './atlas';
export type {
  BuildGlyphAtlasOptions,
  FontAtlas,
  FontSubset,
  GlyphMetrics,
} from './atlas';

export { FontAtlasTexture, uploadFontAtlas } from './upload';
export type { UploadFontAtlasOptions } from './upload';

export { layoutText, measureText } from './layout';
export type {
  TextAlign,
  TextStyle,
  TextLayout,
  TextLayoutGlyph,
  TextLayoutLine,
  TextLayoutOptions,
  TextMeasure,
} from './layout';

export { Typewriter } from './typewriter';
export type { TypewriterOptions } from './typewriter';

export { addTextToBatch, buildTextSprites } from './sprites';
export type { TextSpriteOptions } from './sprites';
