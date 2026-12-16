/**
 * 文本排版：字符度量、自动换行、对齐、测量与可渲染 glyph 列表（纯 CPU、确定性）。
 *
 * 坐标与单位：
 * - 世界坐标 `x` 向右、`y` 向下；文本块原点 `(0, 0)` 在左上角；`line.y` 是行框顶部，
 *   glyph 的 `y` 由字形 `bearingY` 与字体 `ascent` 决定（内置字体为行顶部）。
 * - `scale` 为任意正有限数字（> 0，缺省 1）；点阵字体建议使用整数倍保持像素清晰。
 *   `letterSpacing` 以**字体像素**为单位（随 `scale` 缩放），只加在相邻字符之间、
 *   不计在行尾；`lineHeight` 是字体 `lineHeight` 的倍率（> 0，缺省 1），行距 = `font.lineHeight × lineHeight × scale`。
 * - 所有输出尺寸 / 坐标均为缩放后的逻辑像素。
 *
 * 文本规范化：
 * - `\r\n` 与单独的 `\r` 规范化为 `\n`；
 * - `\t` 展开为 `tabWidth` 个空格（`tabWidth` 默认 4，正安全整数）；
 * - 其余 C0 控制字符（< 0x20，`\n` 除外）与 DEL(0x7f) 抛 `INVALID_ARGUMENT`；
 * - 不支持字符（不在图集 / 字体中，例如中文 / emoji）抛 `INVALID_ARGUMENT`（带 hint）。
 *
 * 换行规则（`maxWidth` 提供时）：
 * - 按字符贪心填充；超过 `maxWidth` 时优先在**当前行最后一个可断空格**处断行
 *   （该空格被消耗；其后的内容与溢出的字符一起移到下一行；断点前的连续尾随空格被裁剪）；
 * - 当前行没有可断空格（超长单词 / 无空格文本 / 行首只有空格）时按字符硬断；
 * - 单个字形本身宽于 `maxWidth` 时独占一行（行宽可超过 `maxWidth`，不静默截断字形）；
 * - 显式 `\n` 始终换行（空段落产生空行）；行首前导空格保留并计入行宽，显式行尾空格也保留并计入行宽；
 * - 空字符串 `""` 表示**没有行**：`lines=[]`、`width=0`、`height=0`、`glyphs=[]`；
 *   `"\n"` 表示 2 个空行（高度 = 2 × 行距）。
 *
 * 行宽与对齐：
 * - 行宽 = Σ(字符 advance × scale) + (字符数 - 1) × letterSpacing × scale（不含尾随字距）；
 * - 空格计入行宽与字符数，但**不产生 layout glyph / sprite**；
 * - 对齐基准是**块宽**：`maxWidth` 提供时块宽 = `maxWidth`，否则块宽 = 最宽行宽；
 *   空文本（0 行）块宽 = 0；
 * - `align: 'left'` → 行 x = 0；`'center'` → 行 x = (块宽 - 行宽) / 2；
 *   `'right'` → 行 x = 块宽 - 行宽；
 * - `layoutText(...).width` 返回块宽；`measureText(...).width` 返回**内容宽度**（最宽行宽，0 行时为 0）；
 * - `height = 行数 × 行距`（空文本为 0）。
 */

import type { SpriteUvRect } from '@ventogame/renderer-2d';

import { assertFontAtlas, type FontAtlas, type GlyphMetrics } from './atlas';
import {
  assertBitmapFont,
  BUILTIN_5X7_FONT,
  type BitmapFont,
} from './font';
import {
  assertNonNegativeFinite,
  assertPositiveFinite,
  assertPositiveInteger,
  invalidArgument,
  isRecord,
} from './validation';

export type TextAlign = 'left' | 'center' | 'right';

/** 排版样式（不含图集；用于 `measureText` 或 `layoutText` 的样式部分）。 */
export interface TextStyle {
  /** 字体；`layoutText` 中必须与 `atlas.font` 为同一对象（或省略）。缺省内置 5×7 字体。 */
  readonly font?: BitmapFont;
  /** 缩放倍率（正有限数字，缺省 1）；点阵字体建议整数倍。 */
  readonly scale?: number;
  /** 自动换行最大行宽（正有限数字）；省略表示不自动换行。 */
  readonly maxWidth?: number;
  /** 对齐方式；缺省 `'left'`。 */
  readonly align?: TextAlign;
  /** 行高倍率（正有限数字，缺省 1）；行距 = `font.lineHeight * lineHeight * scale`。 */
  readonly lineHeight?: number;
  /** 字距（>= 0 有限数字，字体像素，随 scale 缩放，缺省 0）。 */
  readonly letterSpacing?: number;
  /** 制表符展开为空格数（正安全整数，缺省 4）。 */
  readonly tabWidth?: number;
}

/** `layoutText` 的选项：样式 + 必填图集。 */
export interface TextLayoutOptions extends TextStyle {
  readonly atlas: FontAtlas;
}

/** 排版后的单个可绘制字形（空格不产生 glyph）。 */
export interface TextLayoutGlyph {
  readonly char: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  /** 引擎 UV 空间（v 向上）的图集子矩形，可直接用于 `Sprite.uvRect`。 */
  readonly uvRect: SpriteUvRect;
  /** 该字形缩放后的笔位前进距离（不含 letterSpacing）。 */
  readonly advance: number;
  readonly lineIndex: number;
}

/** 排版后的一行。 */
export interface TextLayoutLine {
  readonly text: string;
  readonly width: number;
  /** 相对文本块左边的对齐偏移。 */
  readonly x: number;
  /** 行框顶部 y（自文本块顶向下）。 */
  readonly y: number;
  readonly glyphs: readonly TextLayoutGlyph[];
}

/** `layoutText` 的结果。 */
export interface TextLayout {
  /** 块宽：提供 `maxWidth` 时为 `maxWidth`，否则为最宽行宽；0 行时为 0。 */
  readonly width: number;
  /** 行数 × 行距；0 行时为 0。 */
  readonly height: number;
  readonly lineCount: number;
  readonly lineHeightPx: number;
  readonly lines: readonly TextLayoutLine[];
  readonly glyphs: readonly TextLayoutGlyph[];
}

/** `measureText` 的结果（不生成 glyph 对象 / UV）。 */
export interface TextMeasure {
  /** 内容宽度 = 最宽行宽（0 行时为 0）。 */
  readonly width: number;
  /** 行数 × 行距（0 行时为 0）。 */
  readonly height: number;
  readonly lineCount: number;
  readonly lineHeightPx: number;
}

interface ResolvedStyle {
  readonly font: BitmapFont;
  readonly scale: number;
  readonly maxWidth: number | undefined;
  readonly align: TextAlign;
  readonly lineHeightMultiplier: number;
  readonly letterSpacing: number;
  readonly tabWidth: number;
}

const STYLE_HINT =
  'style 取值：scale>0、maxWidth>0、lineHeight>0、letterSpacing>=0、tabWidth 正安全整数、align ∈ left|center|right';
const TEXT_HINT = 'text 必须是字符串（支持 \\n 换行、\\r\\n 规范化、\\t 展开；内置字体仅支持可打印 ASCII 32–126）';
const MISSING_CHAR_HINT =
  '内置字体只覆盖可打印 ASCII 32–126；请先用包含该字符的字符子集 buildGlyphAtlas，或过滤掉不支持的字符';

function resolveStyle(raw: Readonly<Record<string, unknown>>, font: BitmapFont): ResolvedStyle {
  const rawScale = raw['scale'];
  const scale = rawScale === undefined ? 1 : assertPositiveFinite(rawScale, 'style.scale', STYLE_HINT);

  const rawMaxWidth = raw['maxWidth'];
  const maxWidth =
    rawMaxWidth === undefined
      ? undefined
      : assertPositiveFinite(rawMaxWidth, 'style.maxWidth', STYLE_HINT);

  const rawAlign = raw['align'];
  let align: TextAlign = 'left';
  if (rawAlign !== undefined) {
    if (rawAlign !== 'left' && rawAlign !== 'center' && rawAlign !== 'right') {
      invalidArgument(
        `style.align 必须是 'left' | 'center' | 'right'，收到 ${String(rawAlign)}`,
        STYLE_HINT,
      );
    }
    align = rawAlign;
  }

  const rawLineHeight = raw['lineHeight'];
  const lineHeightMultiplier =
    rawLineHeight === undefined
      ? 1
      : assertPositiveFinite(rawLineHeight, 'style.lineHeight', STYLE_HINT);

  const rawLetterSpacing = raw['letterSpacing'];
  const letterSpacing =
    rawLetterSpacing === undefined
      ? 0
      : assertNonNegativeFinite(rawLetterSpacing, 'style.letterSpacing', STYLE_HINT);

  const rawTabWidth = raw['tabWidth'];
  const tabWidth =
    rawTabWidth === undefined
      ? 4
      : assertPositiveInteger(rawTabWidth, 'style.tabWidth', STYLE_HINT);

  return {
    font,
    scale,
    maxWidth,
    align,
    lineHeightMultiplier,
    letterSpacing,
    tabWidth,
  };
}

function normalizeText(text: string, tabWidth: number): string {
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i]!;
    if (char === '\r') {
      if (text[i + 1] === '\n') i += 1;
      out += '\n';
    } else if (char === '\t') {
      out += ' '.repeat(tabWidth);
    } else {
      out += char;
    }
  }
  return out;
}

function validateAndCollectAdvance(
  normalized: string,
  font: BitmapFont,
  atlas: FontAtlas | undefined,
): ReadonlyMap<string, number> {
  const advances = new Map<string, number>();
  for (const char of Array.from(normalized)) {
    if (char === '\n') continue;
    if (advances.has(char)) continue;
    const codePoint = char.codePointAt(0)!;
    if (codePoint < 0x20 || codePoint === 0x7f) {
      invalidArgument(
        `文本包含不支持的控制字符 U+${codePoint.toString(16).toUpperCase().padStart(4, '0')}`,
        '只支持可打印字符、空格、换行（\\n / \\r\\n）与制表符（\\t）；其他控制字符请先清洗',
      );
    }
    if (char === ' ') {
      const spaceGlyph = font.glyphs.get(' ');
      const advance = spaceGlyph?.advance;
      if (typeof advance !== 'number' || !Number.isFinite(advance) || advance <= 0) {
        invalidArgument(
          `字体 ${font.id} 缺少有效的空格字形度量（glyphs.get(' ').advance）`,
          '为 BitmapFont 提供空格字形（内置字体已包含），或省略 font 使用 BUILTIN_5X7_FONT',
        );
      }
      advances.set(char, advance);
      continue;
    }
    if (atlas !== undefined) {
      const glyph = atlas.glyphs.get(char);
      if (glyph === undefined) {
        invalidArgument(
          `字符 ${JSON.stringify(char)} 不在图集子集中，无法排版`,
          MISSING_CHAR_HINT,
        );
      }
      assertUsableAtlasGlyph(glyph, char);
      advances.set(char, glyph.advance);
    } else {
      const glyph = font.glyphs.get(char);
      if (glyph === undefined) {
        invalidArgument(
          `字符 ${JSON.stringify(char)} 不在字体 ${font.id} 中，无法测量`,
          MISSING_CHAR_HINT,
        );
      }
      const advance = glyph.advance;
      if (typeof advance !== 'number' || !Number.isFinite(advance) || advance <= 0) {
        invalidArgument(
          `字体 ${font.id} 中字符 ${JSON.stringify(char)} 的 advance 非法（需为正有限数字）`,
          '检查自定义 BitmapFont 的字形度量',
        );
      }
      advances.set(char, advance);
    }
  }
  return advances;
}

function assertUsableAtlasGlyph(glyph: GlyphMetrics, char: string): void {
  const numbers: readonly (readonly [unknown, string])[] = [
    [glyph.x, 'x'],
    [glyph.y, 'y'],
    [glyph.width, 'width'],
    [glyph.height, 'height'],
    [glyph.advance, 'advance'],
    [glyph.bearingX, 'bearingX'],
    [glyph.bearingY, 'bearingY'],
    [glyph.u0, 'u0'],
    [glyph.v0, 'v0'],
    [glyph.u1, 'u1'],
    [glyph.v1, 'v1'],
  ];
  for (const [value, field] of numbers) {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      invalidArgument(
        `图集字形 ${JSON.stringify(char)} 的 ${field} 非法（需为有限数字）`,
        '通过 buildGlyphAtlas 重新生成图集，不要手工伪造 GlyphMetrics',
      );
    }
  }
  if (glyph.width <= 0 || glyph.height <= 0 || glyph.advance <= 0) {
    invalidArgument(
      `图集字形 ${JSON.stringify(char)} 的 width / height / advance 必须 > 0`,
      '通过 buildGlyphAtlas 重新生成图集',
    );
  }
}

function advanceOf(advances: ReadonlyMap<string, number>, char: string): number {
  const value = advances.get(char);
  if (value === undefined) {
    // validateAndCollectAdvance 已保证存在；防御性兜底。
    invalidArgument(`内部缺少字符 ${JSON.stringify(char)} 的 advance`, MISSING_CHAR_HINT);
  }
  return value;
}

function measureCharsWidth(
  chars: readonly string[],
  advances: ReadonlyMap<string, number>,
  scale: number,
  letterSpacingPx: number,
): number {
  let width = 0;
  for (let i = 0; i < chars.length; i += 1) {
    if (i > 0) width += letterSpacingPx;
    width += advanceOf(advances, chars[i]!) * scale;
  }
  return width;
}

function wrapParagraph(
  paragraph: string,
  maxWidth: number | undefined,
  advances: ReadonlyMap<string, number>,
  scale: number,
  letterSpacingPx: number,
): string[] {
  if (maxWidth === undefined) return [paragraph];

  const lines: string[] = [];
  let pending = Array.from(paragraph);
  let pos = 0;
  let current: string[] = [];
  let currentWidth = 0;

  while (pos < pending.length) {
    const char = pending[pos]!;
    pos += 1;
    const charAdvance = advanceOf(advances, char) * scale;
    if (current.length === 0) {
      current.push(char);
      currentWidth = charAdvance;
      continue;
    }
    const candidateWidth = currentWidth + letterSpacingPx + charAdvance;
    if (candidateWidth <= maxWidth) {
      current.push(char);
      currentWidth = candidateWidth;
      continue;
    }

    // 空格本身放不下：在此断行并消耗该空格及紧随其后的空格（不把它们带到下一行行首）。
    if (char === ' ') {
      let beforeEnd = current.length;
      while (beforeEnd > 0 && current[beforeEnd - 1] === ' ') beforeEnd -= 1;
      if (beforeEnd > 0) {
        lines.push(current.slice(0, beforeEnd).join(''));
      }
      while (pos < pending.length && pending[pos] === ' ') pos += 1;
      current = [];
      currentWidth = 0;
      continue;
    }

    // 溢出：优先在当前行最后一个「前面有非空格内容」的空格处断行。
    let firstNonSpace = -1;
    for (let i = 0; i < current.length; i += 1) {
      if (current[i] !== ' ') {
        firstNonSpace = i;
        break;
      }
    }
    let breakIndex = -1;
    if (firstNonSpace >= 0) {
      for (let i = current.length - 1; i > firstNonSpace; i -= 1) {
        if (current[i] === ' ') {
          breakIndex = i;
          break;
        }
      }
    }

    if (breakIndex >= 0) {
      let beforeEnd = breakIndex;
      while (beforeEnd > 0 && current[beforeEnd - 1] === ' ') beforeEnd -= 1;
      lines.push(current.slice(0, beforeEnd).join(''));
      const remainder = current.slice(breakIndex + 1);
      pending = [...remainder, char, ...pending.slice(pos)];
      pos = 0;
      current = [];
      currentWidth = 0;
    } else {
      // 没有可断空格：字符级硬断。
      lines.push(current.join(''));
      pending = [char, ...pending.slice(pos)];
      pos = 0;
      current = [];
      currentWidth = 0;
    }
  }

  if (current.length > 0 || lines.length === 0) {
    lines.push(current.join(''));
  }
  return lines;
}

interface PreparedText {
  readonly rawLines: readonly string[];
  readonly advances: ReadonlyMap<string, number>;
}

function prepareText(
  text: string,
  style: ResolvedStyle,
  atlas: FontAtlas | undefined,
): PreparedText {
  if (typeof text !== 'string') {
    invalidArgument(`text 必须是字符串，收到 ${typeof text}`, TEXT_HINT);
  }
  const normalized = normalizeText(text, style.tabWidth);
  const advances = validateAndCollectAdvance(normalized, style.font, atlas);
  const letterSpacingPx = style.letterSpacing * style.scale;
  const rawLines: string[] = [];
  if (normalized.length > 0) {
    for (const paragraph of normalized.split('\n')) {
      for (const line of wrapParagraph(
        paragraph,
        style.maxWidth,
        advances,
        style.scale,
        letterSpacingPx,
      )) {
        rawLines.push(line);
      }
    }
  }
  return { rawLines, advances };
}

function resolveMeasureFont(raw: Readonly<Record<string, unknown>>): BitmapFont {
  const rawFont = raw['font'];
  return rawFont === undefined ? BUILTIN_5X7_FONT : assertBitmapFont(rawFont, 'style.font');
}

/**
 * 测量文本（不生成 glyph / UV；不需要图集）。
 *
 * - `width` = 最宽行宽（内容宽度；0 行时为 0）；
 * - `height` = 行数 × 行距（0 行时为 0）；
 * - 换行 / 对齐 / 规范化规则与 `layoutText` 相同（`align` 不影响测量结果）。
 */
export function measureText(text: string, options: TextStyle = {}): TextMeasure {
  if (!isRecord(options)) {
    invalidArgument('measureText 的 options 必须是对象', '传入 { font?, scale?, maxWidth?, lineHeight?, letterSpacing?, tabWidth? }');
  }
  const raw = options as Readonly<Record<string, unknown>>;
  const font = resolveMeasureFont(raw);
  const style = resolveStyle(raw, font);
  const prepared = prepareText(text, style, undefined);
  const letterSpacingPx = style.letterSpacing * style.scale;
  let maxLineWidth = 0;
  for (const line of prepared.rawLines) {
    const width = measureCharsWidth(Array.from(line), prepared.advances, style.scale, letterSpacingPx);
    if (width > maxLineWidth) maxLineWidth = width;
  }
  const lineHeightPx = style.font.lineHeight * style.lineHeightMultiplier * style.scale;
  const lineCount = prepared.rawLines.length;
  return Object.freeze({
    width: lineCount === 0 ? 0 : maxLineWidth,
    height: lineCount === 0 ? 0 : lineCount * lineHeightPx,
    lineCount,
    lineHeightPx,
  });
}

/**
 * 排版文本，生成行 / 字形位置与引擎 UV 空间 `uvRect`。
 *
 * 需要 `options.atlas`（由 `buildGlyphAtlas` 生成）；文本中每个非空格字符必须存在于图集。
 * 非法样式 / 字符 / 图集抛 `INVALID_ARGUMENT`。
 */
export function layoutText(text: string, options: TextLayoutOptions): TextLayout {
  if (!isRecord(options)) {
    invalidArgument(
      'layoutText 的 options 必须是对象',
      '传入 { atlas, scale?, maxWidth?, align?, lineHeight?, letterSpacing?, tabWidth? }',
    );
  }
  const raw = options as Readonly<Record<string, unknown>>;
  const atlas = assertFontAtlas(raw['atlas']);
  const rawFont = raw['font'];
  if (rawFont !== undefined) {
    if (rawFont !== atlas.font) {
      invalidArgument(
        'layoutText 的 style.font 必须与 options.atlas.font 为同一对象（或省略）',
        '图集字形度量属于 atlas.font；不要混用其他字体；需要换字体时重新 buildGlyphAtlas',
      );
    }
  }
  const style = resolveStyle(raw, atlas.font);
  const prepared = prepareText(text, style, atlas);
  const letterSpacingPx = style.letterSpacing * style.scale;
  const lineHeightPx = style.font.lineHeight * style.lineHeightMultiplier * style.scale;

  const lineWidths = prepared.rawLines.map((line) =>
    measureCharsWidth(Array.from(line), prepared.advances, style.scale, letterSpacingPx),
  );
  let maxLineWidth = 0;
  for (const width of lineWidths) {
    if (width > maxLineWidth) maxLineWidth = width;
  }
  const hasLines = prepared.rawLines.length > 0;
  const blockWidth = !hasLines ? 0 : style.maxWidth !== undefined ? style.maxWidth : maxLineWidth;
  const height = hasLines ? prepared.rawLines.length * lineHeightPx : 0;

  const allGlyphs: TextLayoutGlyph[] = [];
  const lines: TextLayoutLine[] = [];
  for (let lineIndex = 0; lineIndex < prepared.rawLines.length; lineIndex += 1) {
    const lineText = prepared.rawLines[lineIndex]!;
    const lineWidth = lineWidths[lineIndex]!;
    const lineY = lineIndex * lineHeightPx;
    let offsetX: number;
    if (style.align === 'left') {
      offsetX = 0;
    } else if (style.align === 'center') {
      offsetX = (blockWidth - lineWidth) / 2;
    } else {
      offsetX = blockWidth - lineWidth;
    }
    const lineChars = Array.from(lineText);
    const lineGlyphs: TextLayoutGlyph[] = [];
    let penX = offsetX;
    for (let charIndex = 0; charIndex < lineChars.length; charIndex += 1) {
      const char = lineChars[charIndex]!;
      const charAdvance = advanceOf(prepared.advances, char) * style.scale;
      if (char !== ' ') {
        const metrics = atlas.glyphs.get(char);
        if (metrics === undefined) {
          invalidArgument(
            `字符 ${JSON.stringify(char)} 不在图集子集中，无法生成 glyph`,
            MISSING_CHAR_HINT,
          );
        }
        const glyphX = penX + metrics.bearingX * style.scale;
        const glyphY = lineY + (style.font.ascent - metrics.bearingY) * style.scale;
        const glyphWidth = metrics.width * style.scale;
        const glyphHeight = metrics.height * style.scale;
        const uvRect: SpriteUvRect = Object.freeze({
          u0: metrics.u0,
          v0: metrics.v0,
          u1: metrics.u1,
          v1: metrics.v1,
        });
        const glyph: TextLayoutGlyph = Object.freeze({
          char,
          x: glyphX,
          y: glyphY,
          width: glyphWidth,
          height: glyphHeight,
          uvRect,
          advance: charAdvance,
          lineIndex,
        });
        lineGlyphs.push(glyph);
        allGlyphs.push(glyph);
      }
      penX += charAdvance;
      if (charIndex < lineChars.length - 1) penX += letterSpacingPx;
    }
    lines.push(
      Object.freeze({
        text: lineText,
        width: lineWidth,
        x: offsetX,
        y: lineY,
        glyphs: Object.freeze(lineGlyphs),
      }),
    );
  }

  return Object.freeze({
    width: blockWidth,
    height,
    lineCount: lines.length,
    lineHeightPx,
    lines: Object.freeze(lines),
    glyphs: Object.freeze(allGlyphs),
  });
}
