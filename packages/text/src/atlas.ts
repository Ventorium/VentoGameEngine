/**
 * 字体子集与字形图集生成（确定性、纯数据、无 GPU / DOM 依赖）。
 *
 * ── 像素坐标与 UV 方向约定（重要，跨后端一致） ─────────────────────────────
 * - 排版 / 字形度量里的 `x` / `y` 是图集**自上而下**的像素坐标（原点左上，`y` 向下），
 *   便于按字体字形阅读；`y` 是字形顶部行。
 * - `FontAtlas.data` 是可直接交给 `GraphicsDevice.writeTexture` 的 RGBA8 数据，
 *   遵循引擎 `writeTexture` 契约（ADR-0026）：**数据第 0 行对应引擎 UV `v=0`（底边）**，
 *   即图集数据以自下而上（bottom-up）行序存储：`data` 第 `row` 行 = 自上而下坐标
 *   的 `height - 1 - row` 行。这与 `examples/web-2d-demo` 的 `reverseRows` 上传一致。
 * - 引擎 UV 约定 `v` 向上、`u` 向右：字形 `u0 = x / width`、`u1 = (x+w) / width`、
 *   `v0 = (height - (y+h)) / height`（底边，较小）、`v1 = (height - y) / height`（顶边，较大）。
 *   因此 `v1 > v0`，与 `Sprite.uvRect`（`v0` 底边、`v1` 顶边）一致；`SpriteBatch` 的
 *   四边形左上顶点取 `(u0, v1)`，采样到数据中字形的顶部行。设备层按 ADR-0026
 *   归一化上传行序，`SpriteBatch` 按其着色器变体在内部适配 v 方向；
 *   本包不按后端名分支、不做额外翻转。
 * - 图集数据像素：覆盖处 RGBA = `[255, 255, 255, 255]`（白色 + alpha 覆盖），
 *   未覆盖 / 未使用区域 RGBA = `[0, 0, 0, 0]`。
 *
 * ── 打包策略（确定性） ─────────────────────────────────────────────────────
 * - 字符顺序 = 子集顺序（默认 ASCII 32–126 升序；显式传入时按首次出现顺序去重）；
 * - 行式紧凑打包：每行从左到右排列，放不下换行；四周与字形之间保留 `padding`
 *   （默认 1）像素透明间距，防止采样渗色；
 * - 图集宽高取实际占用范围（紧致尺寸，非 2 的幂）：`width = max(glyph.x + glyph.width + padding)`、
 *   `height = max(glyph.y + glyph.height + padding)`；左上从 `(padding, padding)` 开始；
 * - `maxWidth`（默认 256）与 `maxHeight`（默认 1024）限制尺寸，放不下 / 单个字形超限
 *   抛 `INVALID_ARGUMENT`（带 hint）；
 * - 字符子集：非法字符 / 控制字符 / 非 ASCII（内置字体之外）/ 空子集抛 `INVALID_ARGUMENT`；
 *   重复字符去重并保留首次出现顺序（确定性）。
 */

import type { SpriteUvRect } from '@ventogame/renderer-2d';

import {
  assertBitmapFont,
  assertBitmapGlyph,
  BUILTIN_5X7_FONT,
  type BitmapFont,
  type BitmapGlyph,
} from './font';
import {
  assertNonNegativeInteger,
  assertPositiveInteger,
  invalidArgument,
  isRecord,
} from './validation';

/** 图集中单个字形的度量与位置（`x/y` 为自上而下像素坐标；UV 为引擎 v 向上空间）。 */
export interface GlyphMetrics {
  readonly char: string;
  /** 图集内字形左边缘（像素，自上而下坐标）。 */
  readonly x: number;
  /** 图集内字形顶部行（像素，自上而下坐标）。 */
  readonly y: number;
  /** 字形像素宽度（字体像素）。 */
  readonly width: number;
  /** 字形像素高度（字体像素）。 */
  readonly height: number;
  /** 笔位前进距离（字体像素）。 */
  readonly advance: number;
  /** 笔位到字形左边缘偏移（字体像素）。 */
  readonly bearingX: number;
  /** 基线到字形顶部距离（字体像素，向上为正）。 */
  readonly bearingY: number;
  /** 左边界 UV（`u` 向右）。 */
  readonly u0: number;
  /** 底边 UV（引擎 UV v 向上，`v0 < v1`）。 */
  readonly v0: number;
  /** 右边界 UV。 */
  readonly u1: number;
  /** 顶边 UV（引擎 UV v 向上）。 */
  readonly v1: number;
}

/** 字体子集（校验后的字符列表与字体引用，不含位图数据）。 */
export interface FontSubset {
  readonly font: BitmapFont;
  readonly characters: readonly string[];
}

/** 字形图集：可直接上传的 RGBA8 数据 + 字形度量/UV。 */
export interface FontAtlas {
  readonly font: BitmapFont;
  /** 子集字符（去重、确定性顺序）。 */
  readonly characters: readonly string[];
  readonly padding: number;
  readonly width: number;
  readonly height: number;
  /**
   * RGBA8 像素数据，字节数 `width * height * 4`。
   * 数据第 0 行对应 v=0（bottom-up，自下而上），与 `writeTexture` 契约一致。
   */
  readonly data: Uint8Array;
  readonly glyphs: ReadonlyMap<string, GlyphMetrics>;
}

export interface BuildGlyphAtlasOptions {
  /** 字体；缺省 `BUILTIN_5X7_FONT`。与 `subset` 互斥。 */
  readonly font?: BitmapFont;
  /** 需要的字符集合（字符串或单字符可迭代对象）；缺省全可打印 ASCII 32–126。与 `subset` 互斥。 */
  readonly characters?: string | Iterable<string>;
  /** 复用 `createFontSubset` 的结果；与 `font` / `characters` 互斥。 */
  readonly subset?: FontSubset;
  /** 字形四周透明间距（非负整数）；缺省 1。 */
  readonly padding?: number;
  /** 图集最大宽度（正安全整数）；缺省 256。 */
  readonly maxWidth?: number;
  /** 图集最大高度（正安全整数）；缺省 1024。 */
  readonly maxHeight?: number;
}

const DEFAULT_PADDING = 1;
const DEFAULT_MAX_WIDTH = 256;
const DEFAULT_MAX_HEIGHT = 1024;

const SUBSET_HINT =
  '字符必须是字体 glyphs 中的可打印字符；换行 / 制表 / 其他控制字符与非 ASCII 字符不能进入字体子集';
const ATLAS_HINT =
  '通过 buildGlyphAtlas({ font?, characters?, padding?, maxWidth?, maxHeight? }) 生成；数据为 RGBA8（width*height*4）';

function isMapLike(value: unknown): value is ReadonlyMap<string, unknown> {
  return (
    isRecord(value) &&
    typeof (value as unknown as ReadonlyMap<string, unknown>).get === 'function' &&
    typeof (value as unknown as ReadonlyMap<string, unknown>).has === 'function' &&
    typeof (value as unknown as ReadonlyMap<string, unknown>).forEach === 'function' &&
    typeof value['size'] === 'number'
  );
}

/**
 * 校验一个 `FontAtlas` 结构（尺寸、RGBA8 数据长度、glyphs Map、字体）。
 * 非法时抛 `INVALID_ARGUMENT`。
 */
export function assertFontAtlas(value: unknown, what = 'atlas'): FontAtlas {
  if (!isRecord(value)) {
    invalidArgument(`${what} 必须是 FontAtlas 对象`, ATLAS_HINT);
  }
  const raw = value as Readonly<Record<string, unknown>>;
  const width = raw['width'];
  const height = raw['height'];
  if (typeof width !== 'number' || !Number.isSafeInteger(width) || width <= 0) {
    invalidArgument(`${what}.width 必须是正安全整数`, ATLAS_HINT);
  }
  if (typeof height !== 'number' || !Number.isSafeInteger(height) || height <= 0) {
    invalidArgument(`${what}.height 必须是正安全整数`, ATLAS_HINT);
  }
  const expectedBytes = width * height * 4;
  if (!Number.isSafeInteger(expectedBytes)) {
    invalidArgument(`${what} 尺寸过大：width*height*4 超出安全整数范围`, ATLAS_HINT);
  }
  const data = raw['data'];
  if (!(data instanceof Uint8Array)) {
    invalidArgument(`${what}.data 必须是 Uint8Array（RGBA8）`, ATLAS_HINT);
  }
  if (data.length !== expectedBytes) {
    invalidArgument(
      `${what}.data 长度 ${data.length} 与 width*height*4 = ${expectedBytes} 不一致`,
      ATLAS_HINT,
    );
  }
  assertBitmapFont(raw['font'], `${what}.font`);
  if (!isMapLike(raw['glyphs'])) {
    invalidArgument(`${what}.glyphs 必须是 ReadonlyMap<string, GlyphMetrics>`, ATLAS_HINT);
  }
  const padding = raw['padding'];
  assertNonNegativeInteger(padding, `${what}.padding`, ATLAS_HINT);
  const characters = raw['characters'];
  if (!Array.isArray(characters)) {
    invalidArgument(`${what}.characters 必须是只读字符数组`, ATLAS_HINT);
  }
  return value as unknown as FontAtlas;
}

function readCharacterItem(item: unknown, what: string): string {
  if (typeof item !== 'string') {
    invalidArgument(`${what} 的每个元素必须是单字符字符串`, SUBSET_HINT);
  }
  const codePoints = Array.from(item);
  if (codePoints.length !== 1) {
    invalidArgument(
      `${what} 的元素 ${JSON.stringify(item)} 必须恰好是 1 个 Unicode 码点`,
      SUBSET_HINT,
    );
  }
  return codePoints[0]!;
}

function validateSubsetCharacter(font: BitmapFont, char: string): void {
  const codePoint = char.codePointAt(0)!;
  if (codePoint < 0x20 || codePoint === 0x7f) {
    invalidArgument(
      `字符 ${JSON.stringify(char)}（U+${codePoint.toString(16).toUpperCase().padStart(4, '0')}）是控制字符，不能进入字体子集`,
      '换行 / 制表符由排版阶段处理；传入可打印字符（ASCII 32–126）',
    );
  }
  if (!font.glyphs.has(char)) {
    invalidArgument(
      `字符 ${JSON.stringify(char)}（U+${codePoint.toString(16).toUpperCase().padStart(4, '0')}）不在字体 ${font.id} 中`,
      `内置字体只覆盖可打印 ASCII 32–126；中文 / Unicode 需先扩展 BitmapFont，或先从文本中过滤`,
    );
  }
}

/**
 * 创建字体子集：校验字符（单码点、非控制字符、存在于字体）、去重并保留首次出现顺序。
 *
 * - `characters` 缺省 = 字体中全部字符按码点升序（内置字体即 ASCII 32–126）；
 * - 空子集抛 `INVALID_ARGUMENT`；
 * - 重复字符去重（确定性，不报错）。
 */
export function createFontSubset(
  font: BitmapFont,
  characters?: string | Iterable<string>,
): FontSubset {
  const validatedFont = assertBitmapFont(font, 'font');
  let items: unknown[];
  if (characters === undefined) {
    const sorted = Array.from(validatedFont.glyphs.keys()).sort((a, b) => {
      const ca = a.codePointAt(0) ?? 0;
      const cb = b.codePointAt(0) ?? 0;
      return ca - cb;
    });
    items = sorted;
  } else if (typeof characters === 'string') {
    items = Array.from(characters);
  } else if (
    typeof characters === 'object' &&
    characters !== null &&
    typeof (characters as { readonly [Symbol.iterator]?: unknown })[Symbol.iterator] === 'function'
  ) {
    items = Array.from(characters as Iterable<unknown>);
  } else {
    invalidArgument(
      'characters 必须是字符串或单字符可迭代对象',
      '传入例如 "ABC abc 0123" 或 ["A", "B", "C"]',
    );
  }

  if (items.length === 0) {
    invalidArgument(
      '字符子集不能为空',
      '至少传入 1 个字符；省略 characters 使用内置字体的完整 ASCII 32–126',
    );
  }

  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of items) {
    const char = readCharacterItem(item, 'characters');
    validateSubsetCharacter(validatedFont, char);
    if (!seen.has(char)) {
      seen.add(char);
      result.push(char);
    }
  }
  if (result.length === 0) {
    invalidArgument('字符子集不能为空', '至少传入 1 个可打印字符');
  }
  return Object.freeze({
    font: validatedFont,
    characters: Object.freeze(result),
  });
}

interface PackedGlyph {
  readonly glyph: BitmapGlyph;
  readonly x: number;
  readonly y: number;
}

function packGlyphs(
  entries: readonly BitmapGlyph[],
  padding: number,
  maxWidth: number,
  maxHeight: number,
): { readonly placements: readonly PackedGlyph[]; readonly width: number; readonly height: number } {
  const placements: PackedGlyph[] = [];
  let x = padding;
  let y = padding;
  let rowHeight = 0;
  let maxRight = 0;
  let maxBottom = 0;

  for (const glyph of entries) {
    if (padding + glyph.width + padding > maxWidth) {
      invalidArgument(
        `字形 ${JSON.stringify(glyph.char)} 宽 ${glyph.width} 加两侧 padding ${padding} 超过 maxWidth=${maxWidth}`,
        `增大 maxWidth（当前 ${maxWidth}），或减小 padding（当前 ${padding}）`,
      );
    }
    if (padding + glyph.height + padding > maxHeight) {
      invalidArgument(
        `字形 ${JSON.stringify(glyph.char)} 高 ${glyph.height} 加上下 padding ${padding} 超过 maxHeight=${maxHeight}`,
        `增大 maxHeight（当前 ${maxHeight}），或减小 padding（当前 ${padding}）`,
      );
    }
    if (x + glyph.width + padding > maxWidth) {
      x = padding;
      y += rowHeight + padding;
      rowHeight = 0;
    }
    if (y + glyph.height + padding > maxHeight) {
      invalidArgument(
        `图集高度溢出：放置字形 ${JSON.stringify(glyph.char)} 需要底部 ${y + glyph.height + padding} > maxHeight=${maxHeight}`,
        `增大 maxHeight（当前 ${maxHeight}）或 maxWidth（当前 ${maxWidth}），或减少子集字符数 / padding`,
      );
    }
    placements.push({ glyph, x, y });
    const glyphRight = x + glyph.width;
    const glyphBottom = y + glyph.height;
    if (glyphRight + padding > maxRight) maxRight = glyphRight + padding;
    if (glyphBottom + padding > maxBottom) maxBottom = glyphBottom + padding;
    rowHeight = Math.max(rowHeight, glyph.height);
    x = glyphRight + padding;
  }

  return { placements, width: maxRight, height: maxBottom };
}

/**
 * 构建字形图集（确定性、纯 CPU）。
 *
 * 详见文件头部的打包策略与 UV 方向约定。非法选项 / 字符 / 溢出抛 `INVALID_ARGUMENT`。
 */
export function buildGlyphAtlas(options: BuildGlyphAtlasOptions = {}): FontAtlas {
  if (!isRecord(options)) {
    invalidArgument(
      'buildGlyphAtlas 的 options 必须是对象',
      '传入 { font?, characters?, subset?, padding?, maxWidth?, maxHeight? }，或省略使用默认值',
    );
  }
  const raw = options as Readonly<Record<string, unknown>>;

  let subset: FontSubset;
  if (raw['subset'] !== undefined) {
    if (raw['font'] !== undefined || raw['characters'] !== undefined) {
      invalidArgument(
        'buildGlyphAtlas 的 subset 不能与 font / characters 同时传入',
        '二选一：传 subset（createFontSubset 的结果），或传 font + characters',
      );
    }
    const rawSubset = raw['subset'];
    if (!isRecord(rawSubset) || !Array.isArray(rawSubset['characters'])) {
      invalidArgument(
        'options.subset 必须是 createFontSubset 返回的 FontSubset',
        '传入 { font, characters }（可用 createFontSubset 生成）',
      );
    }
    const font = assertBitmapFont(rawSubset['font'], 'options.subset.font');
    subset = createFontSubset(font, rawSubset['characters'] as readonly string[]);
  } else {
    const font =
      raw['font'] === undefined ? BUILTIN_5X7_FONT : assertBitmapFont(raw['font'], 'options.font');
    const rawCharacters = raw['characters'];
    subset = createFontSubset(
      font,
      rawCharacters === undefined
        ? undefined
        : (rawCharacters as string | Iterable<string>),
    );
  }

  const padding =
    raw['padding'] === undefined
      ? DEFAULT_PADDING
      : assertNonNegativeInteger(raw['padding'], 'options.padding', 'padding 必须是 >= 0 的整数像素（缺省 1）');
  const maxWidth =
    raw['maxWidth'] === undefined
      ? DEFAULT_MAX_WIDTH
      : assertPositiveInteger(raw['maxWidth'], 'options.maxWidth', 'maxWidth 必须是正安全整数（缺省 256）');
  const maxHeight =
    raw['maxHeight'] === undefined
      ? DEFAULT_MAX_HEIGHT
      : assertPositiveInteger(raw['maxHeight'], 'options.maxHeight', 'maxHeight 必须是正安全整数（缺省 1024）');

  const glyphEntries: BitmapGlyph[] = [];
  for (const char of subset.characters) {
    const glyph = subset.font.glyphs.get(char);
    if (glyph === undefined) {
      // createFontSubset 已校验，此处为防御性检查。
      invalidArgument(`字符 ${JSON.stringify(char)} 不在字体 ${subset.font.id} 中`, SUBSET_HINT);
    }
    glyphEntries.push(assertBitmapGlyph(glyph, `font.glyphs[${JSON.stringify(char)}]`));
  }

  const { placements, width, height } = packGlyphs(glyphEntries, padding, maxWidth, maxHeight);
  const bytes = width * height * 4;
  if (!Number.isSafeInteger(bytes)) {
    invalidArgument('图集字节数超出安全整数范围', '减小 maxWidth / maxHeight 或字符子集');
  }
  const data = new Uint8Array(bytes);
  const metrics = new Map<string, GlyphMetrics>();

  for (const placement of placements) {
    const { glyph, x, y } = placement;
    // 自上而下位图写入 bottom-up 数据：自上而下行 gy 写到数据行 height - 1 - (y + gy)。
    for (let gy = 0; gy < glyph.height; gy += 1) {
      const rowMask = glyph.rows[gy]!;
      const dataRow = height - 1 - (y + gy);
      for (let gx = 0; gx < glyph.width; gx += 1) {
        const on = (rowMask & (1 << (glyph.width - 1 - gx))) !== 0;
        if (!on) continue;
        const offset = (dataRow * width + (x + gx)) * 4;
        data[offset] = 255;
        data[offset + 1] = 255;
        data[offset + 2] = 255;
        data[offset + 3] = 255;
      }
    }
    const u0 = x / width;
    const u1 = (x + glyph.width) / width;
    const v0 = (height - (y + glyph.height)) / height;
    const v1 = (height - y) / height;
    metrics.set(
      glyph.char,
      Object.freeze({
        char: glyph.char,
        x,
        y,
        width: glyph.width,
        height: glyph.height,
        advance: glyph.advance,
        bearingX: glyph.bearingX,
        bearingY: glyph.bearingY,
        u0,
        v0,
        u1,
        v1,
      }),
    );
  }

  return Object.freeze({
    font: subset.font,
    characters: subset.characters,
    padding,
    width,
    height,
    data,
    glyphs: metrics,
  });
}

/**
 * 取字形在引擎 UV 空间（v 向上）的 `uvRect`：`{ u0, v0, u1, v1 }`。
 * 字符不在图集中时抛 `INVALID_ARGUMENT`。
 */
export function uvRectOfGlyph(atlas: FontAtlas, char: string): SpriteUvRect {
  const validated = assertFontAtlas(atlas);
  if (typeof char !== 'string' || Array.from(char).length !== 1) {
    invalidArgument(
      'uvRectOfGlyph 的 char 必须是单字符字符串',
      '传入图集 glyphs 中的单个可打印字符，例如 "A"',
    );
  }
  const glyph = validated.glyphs.get(char);
  if (glyph === undefined) {
    invalidArgument(
      `字符 ${JSON.stringify(char)} 不在图集子集中`,
      `当前图集字符：${Array.from(validated.glyphs.keys()).join('')}`,
    );
  }
  return { u0: glyph.u0, v0: glyph.v0, u1: glyph.u1, v1: glyph.v1 };
}
