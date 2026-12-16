/**
 * 内置确定性点阵字体 `BUILTIN_5X7_FONT`（纯数据，无第三方字体文件）。
 *
 * 规格：
 * - 单元格 `5 × 7` 像素（`glyphWidth=5`、`glyphHeight=7`），等宽布局；
 * - 覆盖可打印 ASCII 32–126（95 个字符：空格、标点、数字、大写/小写字母）；
 * - 每个字符的 `advance = 6`（5 列字形 + 1 列字距），`bearingX = 0`，`bearingY = 7`；
 * - 行度量：`ascent = 7`、`descent = 0`、`lineHeight = 9`（7 行字形 + 2 行默认行间距）；
 * - 字形位图以行掩码 `rows[7]` 存储：`bit (width - 1 - x)` 为 1 表示第 `x` 列像素点亮
 *   （即 5 位掩码的 bit 4 是最左列）。
 *
 * 不支持中文 / Unicode 组合 / 字形 shaping / 字体文件加载：这些属于后续扩展
 * （见 README「限制与后续」）。拉丁扩展可通过传入自定义 `BitmapFont` 实现，
 * 本模块的子集 / 图集 / 排版 / 打字机逻辑不绑定内置字体表。
 */

import { invalidArgument, isRecord } from './validation';

export interface BitmapGlyph {
  readonly char: string;
  /** 字形位图宽度（像素，> 0）。 */
  readonly width: number;
  /** 字形位图高度（像素，> 0）。 */
  readonly height: number;
  /** 笔位前进距离（字体像素，> 0）。 */
  readonly advance: number;
  /** 笔位到字形左边缘的偏移（字体像素）。 */
  readonly bearingX: number;
  /** 基线到字形顶部的距离（字体像素，向上为正）。 */
  readonly bearingY: number;
  /**
   * 自上而下的行掩码，长度等于 `height`。
   * 每行 `bit (width - 1 - x)` 为 1 表示第 `x` 列像素被覆盖。
   */
  readonly rows: readonly number[];
}

export interface BitmapFont {
  readonly id: string;
  /** 字体单元格宽度（像素）。 */
  readonly glyphWidth: number;
  /** 字体单元格高度（像素）。 */
  readonly glyphHeight: number;
  /** 基线到字形顶部（字体像素，向上为正）。 */
  readonly ascent: number;
  /** 基线到字形底部（字体像素，向下为正）。 */
  readonly descent: number;
  /** 默认行高（字体像素；排版行距 = lineHeight × lineHeight 倍率 × scale）。 */
  readonly lineHeight: number;
  readonly glyphs: ReadonlyMap<string, BitmapGlyph>;
}

export const BUILTIN_5X7_FONT_ID = 'builtin-5x7';

const BUILTIN_GLYPH_WIDTH = 5;
const BUILTIN_GLYPH_HEIGHT = 7;
const BUILTIN_GLYPH_ADVANCE = 6;
const BUILTIN_ASCENT = 7;
const BUILTIN_DESCENT = 0;
const BUILTIN_LINE_HEIGHT = 9;

type GlyphRowStrings = readonly [string, string, string, string, string, string, string];

/** 5×7 点阵字形表：字符按 ASCII 32–126 升序排列；'#' 亮、'.' 灭。 */
const RAW_GLYPHS: readonly (readonly [string, GlyphRowStrings])[] = [
  [' ', ['.....', '.....', '.....', '.....', '.....', '.....', '.....']],
  ['!', ['..#..', '..#..', '..#..', '..#..', '..#..', '.....', '..#..']],
  ['"', ['.#.#.', '.#.#.', '.....', '.....', '.....', '.....', '.....']],
  ['#', ['.#.#.', '.#.#.', '#####', '.#.#.', '#####', '.#.#.', '.#.#.']],
  ['$', ['..#..', '.####', '#.#..', '.###.', '..#.#', '####.', '..#..']],
  ['%', ['##..#', '##..#', '...#.', '..#..', '.#...', '#..##', '#..##']],
  ['&', ['.##..', '#..#.', '#.#..', '.#...', '#.#.#', '#..#.', '.##.#']],
  ["'", ['..#..', '..#..', '.....', '.....', '.....', '.....', '.....']],
  ['(', ['...#.', '..#..', '.#...', '.#...', '.#...', '..#..', '...#.']],
  [')', ['.#...', '..#..', '...#.', '...#.', '...#.', '..#..', '.#...']],
  ['*', ['.....', '..#..', '#.#.#', '.###.', '#.#.#', '..#..', '.....']],
  ['+', ['.....', '..#..', '..#..', '#####', '..#..', '..#..', '.....']],
  [',', ['.....', '.....', '.....', '.....', '..#..', '..#..', '.#...']],
  ['-', ['.....', '.....', '.....', '#####', '.....', '.....', '.....']],
  ['.', ['.....', '.....', '.....', '.....', '.....', '.#...', '.#...']],
  ['/', ['....#', '....#', '...#.', '..#..', '.#...', '#....', '#....']],
  ['0', ['.###.', '#...#', '#..##', '#.#.#', '##..#', '#...#', '.###.']],
  ['1', ['..#..', '.##..', '..#..', '..#..', '..#..', '..#..', '.###.']],
  ['2', ['.###.', '#...#', '....#', '...#.', '..#..', '.#...', '#####']],
  ['3', ['#####', '...#.', '..#..', '...#.', '....#', '#...#', '.###.']],
  ['4', ['...#.', '..##.', '.#.#.', '#..#.', '#####', '...#.', '...#.']],
  ['5', ['#####', '#....', '####.', '....#', '....#', '#...#', '.###.']],
  ['6', ['..##.', '.#...', '#....', '####.', '#...#', '#...#', '.###.']],
  ['7', ['#####', '....#', '...#.', '..#..', '.#...', '.#...', '.#...']],
  ['8', ['.###.', '#...#', '#...#', '.###.', '#...#', '#...#', '.###.']],
  ['9', ['.###.', '#...#', '#...#', '.####', '....#', '...#.', '.##..']],
  [':', ['.....', '.#...', '.#...', '.....', '.#...', '.#...', '.....']],
  [';', ['.....', '.#...', '.#...', '.....', '.#...', '.#...', '#....']],
  ['<', ['...#.', '..#..', '.#...', '#....', '.#...', '..#..', '...#.']],
  ['=', ['.....', '.....', '#####', '.....', '#####', '.....', '.....']],
  ['>', ['.#...', '..#..', '...#.', '....#', '...#.', '..#..', '.#...']],
  ['?', ['.###.', '#...#', '....#', '...#.', '..#..', '.....', '..#..']],
  ['@', ['.###.', '#...#', '#.###', '#.#.#', '#.###', '#....', '.###.']],
  ['A', ['.###.', '#...#', '#...#', '#####', '#...#', '#...#', '#...#']],
  ['B', ['####.', '#...#', '#...#', '####.', '#...#', '#...#', '####.']],
  ['C', ['.###.', '#...#', '#....', '#....', '#....', '#...#', '.###.']],
  ['D', ['###..', '#..#.', '#...#', '#...#', '#...#', '#..#.', '###..']],
  ['E', ['#####', '#....', '#....', '####.', '#....', '#....', '#####']],
  ['F', ['#####', '#....', '#....', '####.', '#....', '#....', '#....']],
  ['G', ['.###.', '#...#', '#....', '#.###', '#...#', '#...#', '.####']],
  ['H', ['#...#', '#...#', '#...#', '#####', '#...#', '#...#', '#...#']],
  ['I', ['.###.', '..#..', '..#..', '..#..', '..#..', '..#..', '.###.']],
  ['J', ['..###', '...#.', '...#.', '...#.', '...#.', '#..#.', '.##..']],
  ['K', ['#...#', '#..#.', '#.#..', '##...', '#.#..', '#..#.', '#...#']],
  ['L', ['#....', '#....', '#....', '#....', '#....', '#....', '#####']],
  ['M', ['#...#', '##.##', '#.#.#', '#.#.#', '#...#', '#...#', '#...#']],
  ['N', ['#...#', '##..#', '#.#.#', '#..##', '#...#', '#...#', '#...#']],
  ['O', ['.###.', '#...#', '#...#', '#...#', '#...#', '#...#', '.###.']],
  ['P', ['####.', '#...#', '#...#', '####.', '#....', '#....', '#....']],
  ['Q', ['.###.', '#...#', '#...#', '#...#', '#.#.#', '#..#.', '.##.#']],
  ['R', ['####.', '#...#', '#...#', '####.', '#.#..', '#..#.', '#...#']],
  ['S', ['.####', '#....', '#....', '.###.', '....#', '....#', '####.']],
  ['T', ['#####', '..#..', '..#..', '..#..', '..#..', '..#..', '..#..']],
  ['U', ['#...#', '#...#', '#...#', '#...#', '#...#', '#...#', '.###.']],
  ['V', ['#...#', '#...#', '#...#', '#...#', '#...#', '.#.#.', '..#..']],
  ['W', ['#...#', '#...#', '#...#', '#.#.#', '#.#.#', '##.##', '#...#']],
  ['X', ['#...#', '#...#', '.#.#.', '..#..', '.#.#.', '#...#', '#...#']],
  ['Y', ['#...#', '#...#', '.#.#.', '..#..', '..#..', '..#..', '..#..']],
  ['Z', ['#####', '....#', '...#.', '..#..', '.#...', '#....', '#####']],
  ['[', ['.###.', '.#...', '.#...', '.#...', '.#...', '.#...', '.###.']],
  ['\\', ['#....', '#....', '.#...', '..#..', '...#.', '....#', '....#']],
  [']', ['.###.', '...#.', '...#.', '...#.', '...#.', '...#.', '.###.']],
  ['^', ['..#..', '.#.#.', '#...#', '.....', '.....', '.....', '.....']],
  ['_', ['.....', '.....', '.....', '.....', '.....', '.....', '#####']],
  ['`', ['.#...', '..#..', '.....', '.....', '.....', '.....', '.....']],
  ['a', ['.....', '.....', '.###.', '....#', '.####', '#...#', '.####']],
  ['b', ['#....', '#....', '####.', '#...#', '#...#', '#...#', '####.']],
  ['c', ['.....', '.....', '.###.', '#....', '#....', '#...#', '.###.']],
  ['d', ['....#', '....#', '.####', '#...#', '#...#', '#...#', '.####']],
  ['e', ['.....', '.....', '.###.', '#...#', '#####', '#....', '.###.']],
  ['f', ['..##.', '.#...', '.#...', '###..', '.#...', '.#...', '.#...']],
  ['g', ['.....', '.####', '#...#', '#...#', '.####', '....#', '.###.']],
  ['h', ['#....', '#....', '####.', '#...#', '#...#', '#...#', '#...#']],
  ['i', ['..#..', '.....', '.##..', '..#..', '..#..', '..#..', '.###.']],
  ['j', ['...#.', '.....', '..##.', '...#.', '...#.', '#..#.', '.##..']],
  ['k', ['#....', '#....', '#..#.', '#.#..', '##...', '#.#..', '#..#.']],
  ['l', ['.##..', '..#..', '..#..', '..#..', '..#..', '..#..', '.###.']],
  ['m', ['.....', '.....', '##.#.', '#.#.#', '#.#.#', '#.#.#', '#.#.#']],
  ['n', ['.....', '.....', '####.', '#...#', '#...#', '#...#', '#...#']],
  ['o', ['.....', '.....', '.###.', '#...#', '#...#', '#...#', '.###.']],
  ['p', ['.....', '####.', '#...#', '#...#', '####.', '#....', '#....']],
  ['q', ['.....', '.####', '#...#', '#...#', '.####', '....#', '....#']],
  ['r', ['.....', '.....', '#.##.', '##...', '#....', '#....', '#....']],
  ['s', ['.....', '.....', '.####', '#....', '.###.', '....#', '####.']],
  ['t', ['.....', '.#...', '###..', '.#...', '.#...', '.#...', '..##.']],
  ['u', ['.....', '.....', '#...#', '#...#', '#...#', '#...#', '.####']],
  ['v', ['.....', '.....', '#...#', '#...#', '#...#', '.#.#.', '..#..']],
  ['w', ['.....', '.....', '#...#', '#...#', '#.#.#', '#.#.#', '.#.#.']],
  ['x', ['.....', '.....', '#...#', '.#.#.', '..#..', '.#.#.', '#...#']],
  ['y', ['.....', '#...#', '#...#', '#...#', '.####', '....#', '.###.']],
  ['z', ['.....', '.....', '#####', '...#.', '..#..', '.#...', '#####']],
  ['{', ['...##', '..#..', '..#..', '.#...', '..#..', '..#..', '...##']],
  ['|', ['..#..', '..#..', '..#..', '..#..', '..#..', '..#..', '..#..']],
  ['}', ['##...', '..#..', '..#..', '...#.', '..#..', '..#..', '##...']],
  ['~', ['.....', '.....', '.#...', '#.#.#', '...#.', '.....', '.....']],
];

function compileGlyph(char: string, rowStrings: GlyphRowStrings): BitmapGlyph {
  if (rowStrings.length !== BUILTIN_GLYPH_HEIGHT) {
    throw new Error(`内置字形 ${JSON.stringify(char)} 行数错误`);
  }
  const masks: number[] = [];
  for (const row of rowStrings) {
    if (row.length !== BUILTIN_GLYPH_WIDTH) {
      throw new Error(`内置字形 ${JSON.stringify(char)} 行宽错误`);
    }
    let mask = 0;
    for (let x = 0; x < BUILTIN_GLYPH_WIDTH; x += 1) {
      const cell = row.charAt(x);
      if (cell === '#') {
        mask |= 1 << (BUILTIN_GLYPH_WIDTH - 1 - x);
      } else if (cell !== '.') {
        throw new Error(`内置字形 ${JSON.stringify(char)} 含非法像素字符`);
      }
    }
    masks.push(mask);
  }
  return Object.freeze({
    char,
    width: BUILTIN_GLYPH_WIDTH,
    height: BUILTIN_GLYPH_HEIGHT,
    advance: BUILTIN_GLYPH_ADVANCE,
    bearingX: 0,
    bearingY: BUILTIN_ASCENT,
    rows: Object.freeze(masks),
  });
}

/** 可打印 ASCII 32–126 字符表（95 个，升序，冻结）。 */
export const PRINTABLE_ASCII: readonly string[] = Object.freeze(
  Array.from({ length: 95 }, (_, index) => String.fromCharCode(32 + index)),
);

function buildBuiltinFont(): BitmapFont {
  const map = new Map<string, BitmapGlyph>();
  for (const [char, rows] of RAW_GLYPHS) {
    map.set(char, compileGlyph(char, rows));
  }
  return Object.freeze({
    id: BUILTIN_5X7_FONT_ID,
    glyphWidth: BUILTIN_GLYPH_WIDTH,
    glyphHeight: BUILTIN_GLYPH_HEIGHT,
    ascent: BUILTIN_ASCENT,
    descent: BUILTIN_DESCENT,
    lineHeight: BUILTIN_LINE_HEIGHT,
    glyphs: map,
  });
}

/**
 * 内置 5×7 点阵字体（可打印 ASCII 32–126，等宽 advance=6）。
 * 对象与每个字形均冻结；地图为只读约定（`ReadonlyMap`）。
 */
export const BUILTIN_5X7_FONT: BitmapFont = buildBuiltinFont();

const FONT_SHAPE_HINT =
  '传入 BitmapFont：{ id, glyphWidth, glyphHeight, ascent, descent, lineHeight, glyphs: ReadonlyMap<string, BitmapGlyph> }；或省略以使用 BUILTIN_5X7_FONT';

/** 校验 BitmapFont 结构，返回原对象；非法时抛 INVALID_ARGUMENT（带 hint）。 */
export function assertBitmapFont(value: unknown, what = 'font'): BitmapFont {
  if (!isRecord(value)) {
    invalidArgument(`${what} 必须是 BitmapFont 对象`, FONT_SHAPE_HINT);
  }
  const raw = value as Readonly<Record<string, unknown>>;
  if (typeof raw['id'] !== 'string' || raw['id'].length === 0) {
    invalidArgument(`${what}.id 必须是非空字符串`, FONT_SHAPE_HINT);
  }
  const glyphWidth = raw['glyphWidth'];
  const glyphHeight = raw['glyphHeight'];
  if (typeof glyphWidth !== 'number' || !Number.isSafeInteger(glyphWidth) || glyphWidth <= 0) {
    invalidArgument(`${what}.glyphWidth 必须是正安全整数`, FONT_SHAPE_HINT);
  }
  if (typeof glyphHeight !== 'number' || !Number.isSafeInteger(glyphHeight) || glyphHeight <= 0) {
    invalidArgument(`${what}.glyphHeight 必须是正安全整数`, FONT_SHAPE_HINT);
  }
  const ascent = raw['ascent'];
  const descent = raw['descent'];
  if (typeof ascent !== 'number' || !Number.isFinite(ascent) || ascent < 0) {
    invalidArgument(`${what}.ascent 必须是非负有限数字`, FONT_SHAPE_HINT);
  }
  if (typeof descent !== 'number' || !Number.isFinite(descent) || descent < 0) {
    invalidArgument(`${what}.descent 必须是非负有限数字`, FONT_SHAPE_HINT);
  }
  const lineHeight = raw['lineHeight'];
  if (typeof lineHeight !== 'number' || !Number.isFinite(lineHeight) || lineHeight <= 0) {
    invalidArgument(`${what}.lineHeight 必须是正的有限数字`, FONT_SHAPE_HINT);
  }
  const glyphs = raw['glyphs'];
  if (
    !isRecord(glyphs) ||
    typeof (glyphs as unknown as ReadonlyMap<string, BitmapGlyph>).get !== 'function' ||
    typeof (glyphs as unknown as ReadonlyMap<string, BitmapGlyph>).has !== 'function' ||
    typeof (glyphs as unknown as ReadonlyMap<string, BitmapGlyph>).forEach !== 'function' ||
    typeof glyphs['size'] !== 'number'
  ) {
    invalidArgument(`${what}.glyphs 必须是 ReadonlyMap<string, BitmapGlyph>`, FONT_SHAPE_HINT);
  }
  return value as unknown as BitmapFont;
}

/** 校验单个字形条目的尺寸 / 度量字段；返回原对象。 */
export function assertBitmapGlyph(value: unknown, what: string): BitmapGlyph {
  const GLYPH_HINT =
    'BitmapGlyph 需含 char、width/height>0、advance>0、有限 bearingX/bearingY、rows[height] 行掩码';
  if (!isRecord(value)) {
    invalidArgument(`${what} 必须是 BitmapGlyph 对象`, GLYPH_HINT);
  }
  const raw = value as Readonly<Record<string, unknown>>;
  if (typeof raw['char'] !== 'string' || Array.from(raw['char']).length !== 1) {
    invalidArgument(`${what}.char 必须是单个 Unicode 码点字符串`, GLYPH_HINT);
  }
  const width = raw['width'];
  const height = raw['height'];
  if (typeof width !== 'number' || !Number.isSafeInteger(width) || width <= 0) {
    invalidArgument(`${what}.width 必须是正安全整数`, GLYPH_HINT);
  }
  if (typeof height !== 'number' || !Number.isSafeInteger(height) || height <= 0) {
    invalidArgument(`${what}.height 必须是正安全整数`, GLYPH_HINT);
  }
  const advance = raw['advance'];
  if (typeof advance !== 'number' || !Number.isFinite(advance) || advance <= 0) {
    invalidArgument(`${what}.advance 必须是正的有限数字`, GLYPH_HINT);
  }
  const bearingX = raw['bearingX'];
  const bearingY = raw['bearingY'];
  if (typeof bearingX !== 'number' || !Number.isFinite(bearingX)) {
    invalidArgument(`${what}.bearingX 必须是有限数字`, GLYPH_HINT);
  }
  if (typeof bearingY !== 'number' || !Number.isFinite(bearingY)) {
    invalidArgument(`${what}.bearingY 必须是有限数字`, GLYPH_HINT);
  }
  const rows = raw['rows'];
  if (!Array.isArray(rows) || rows.length !== height) {
    invalidArgument(`${what}.rows 必须是长度为 height 的数组`, GLYPH_HINT);
  }
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (typeof row !== 'number' || !Number.isSafeInteger(row) || row < 0) {
      invalidArgument(`${what}.rows[${i}] 必须是非负整数位掩码`, GLYPH_HINT);
    }
  }
  return value as unknown as BitmapGlyph;
}
