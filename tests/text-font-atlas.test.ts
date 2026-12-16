/**
 * `@ventogame/text` — 字体、子集与字形图集测试（纯 CPU，证据等级 1）。
 *
 * 覆盖：
 * - 内置 5×7 字体 ASCII 32–126 覆盖、度量、冻结与确定性；
 * - 字体子集校验（去重、顺序、空子集、控制字符、非 ASCII、非法输入）；
 * - 图集打包（紧致尺寸、padding、maxWidth 换行、maxHeight / 单字形溢出）；
 * - RGBA8 数据、白色 RGB + alpha 覆盖、未使用区域透明；
 * - UV 方向与 bottom-up 数据行序（ADR-0026：数据第 0 行 = v=0；字形顶部对应 v1），
 *   以及 `uvRectOfGlyph`；
 * - 自定义 BitmapFont 兼容。
 */

import { describe, expect, test } from 'bun:test';

import { EngineError } from '../packages/core/src/index';
import {
  BUILTIN_5X7_FONT,
  BUILTIN_5X7_FONT_ID,
  buildGlyphAtlas,
  createFontSubset,
  PRINTABLE_ASCII,
  uvRectOfGlyph,
  type BitmapFont,
  type FontAtlas,
} from '../packages/text/src/index';

function expectEngineError(fn: () => unknown, code: EngineError['code'] = 'INVALID_ARGUMENT'): EngineError {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(EngineError);
  const engineError = caught as EngineError;
  expect(engineError.code).toBe(code);
  expect(engineError.hint).toBeTruthy();
  return engineError;
}

function sampleNearest(atlas: FontAtlas, u: number, v: number): readonly [number, number, number, number] {
  const x = Math.min(atlas.width - 1, Math.max(0, Math.floor(u * atlas.width)));
  const row = Math.min(atlas.height - 1, Math.max(0, Math.floor(v * atlas.height)));
  const offset = (row * atlas.width + x) * 4;
  return [
    atlas.data[offset]!,
    atlas.data[offset + 1]!,
    atlas.data[offset + 2]!,
    atlas.data[offset + 3]!,
  ];
}

function popcount(value: number): number {
  let count = 0;
  let v = value;
  while (v > 0) {
    count += v & 1;
    v >>>= 1;
  }
  return count;
}

describe('BUILTIN_5X7_FONT', () => {
  test('覆盖可打印 ASCII 32–126 共 95 个字符，度量与行结构一致', () => {
    expect(PRINTABLE_ASCII).toHaveLength(95);
    expect(PRINTABLE_ASCII[0]).toBe(' ');
    expect(PRINTABLE_ASCII[94]).toBe('~');
    expect(BUILTIN_5X7_FONT.id).toBe(BUILTIN_5X7_FONT_ID);
    expect(BUILTIN_5X7_FONT.glyphs.size).toBe(95);
    expect(BUILTIN_5X7_FONT.glyphWidth).toBe(5);
    expect(BUILTIN_5X7_FONT.glyphHeight).toBe(7);
    expect(BUILTIN_5X7_FONT.ascent).toBe(7);
    expect(BUILTIN_5X7_FONT.descent).toBe(0);
    expect(BUILTIN_5X7_FONT.lineHeight).toBe(9);

    for (let code = 32; code <= 126; code += 1) {
      const char = String.fromCharCode(code);
      const glyph = BUILTIN_5X7_FONT.glyphs.get(char);
      expect(glyph).toBeDefined();
      if (glyph === undefined) continue;
      expect(glyph.char).toBe(char);
      expect(glyph.width).toBe(5);
      expect(glyph.height).toBe(7);
      expect(glyph.advance).toBe(6);
      expect(glyph.bearingX).toBe(0);
      expect(glyph.bearingY).toBe(7);
      expect(glyph.rows).toHaveLength(7);
      for (const row of glyph.rows) {
        expect(Number.isInteger(row)).toBe(true);
        expect(row).toBeGreaterThanOrEqual(0);
        expect(row).toBeLessThan(32);
      }
      expect(Object.isFrozen(glyph)).toBe(true);
      expect(Object.isFrozen(glyph.rows)).toBe(true);
    }
    expect(Object.isFrozen(BUILTIN_5X7_FONT)).toBe(true);
  });

  test('关键字形位图掩码正确（"A"、空格、"!"）', () => {
    const a = BUILTIN_5X7_FONT.glyphs.get('A')!;
    // '.###.' / '#...#' / '#...#' / '#####' / '#...#' / '#...#' / '#...#'
    expect(Array.from(a.rows)).toEqual([14, 17, 17, 31, 17, 17, 17]);
    const space = BUILTIN_5X7_FONT.glyphs.get(' ')!;
    expect(Array.from(space.rows)).toEqual([0, 0, 0, 0, 0, 0, 0]);
    const bang = BUILTIN_5X7_FONT.glyphs.get('!')!;
    // '..#..' / '..#..' / '..#..' / '..#..' / '..#..' / '.....' / '..#..'
    expect(Array.from(bang.rows)).toEqual([4, 4, 4, 4, 4, 0, 4]);
  });

  test('除空格外每个内置字形至少有一个点亮像素', () => {
    for (const char of PRINTABLE_ASCII) {
      if (char === ' ') continue;
      const glyph = BUILTIN_5X7_FONT.glyphs.get(char)!;
      const lit = glyph.rows.reduce((sum, row) => sum + popcount(row), 0);
      expect(lit).toBeGreaterThan(0);
    }
  });
});

describe('createFontSubset', () => {
  test('缺省返回全部 ASCII 升序；显式字符去重并保留首次出现顺序', () => {
    const full = createFontSubset(BUILTIN_5X7_FONT);
    expect(full.characters).toHaveLength(95);
    expect(full.characters[0]).toBe(' ');
    expect(full.characters[94]).toBe('~');
    expect(full.font).toBe(BUILTIN_5X7_FONT);

    const custom = createFontSubset(BUILTIN_5X7_FONT, 'bAa bB!');
    expect(custom.characters).toEqual(['b', 'A', 'a', ' ', 'B', '!']);
    expect(Object.isFrozen(custom)).toBe(true);
    expect(Object.isFrozen(custom.characters)).toBe(true);

    const fromIterable = createFontSubset(BUILTIN_5X7_FONT, ['x', 'y', 'x']);
    expect(fromIterable.characters).toEqual(['x', 'y']);
  });

  test('空子集 / 控制字符 / 非 ASCII / 非法元素均抛 INVALID_ARGUMENT', () => {
    expectEngineError(() => createFontSubset(BUILTIN_5X7_FONT, ''));
    expectEngineError(() => createFontSubset(BUILTIN_5X7_FONT, []));
    expectEngineError(() => createFontSubset(BUILTIN_5X7_FONT, new Set<string>()));
    expectEngineError(() => createFontSubset(BUILTIN_5X7_FONT, '\n'));
    expectEngineError(() => createFontSubset(BUILTIN_5X7_FONT, '\t'));
    expectEngineError(() => createFontSubset(BUILTIN_5X7_FONT, '\u0000'));
    expectEngineError(() => createFontSubset(BUILTIN_5X7_FONT, '\u007f'));
    expectEngineError(() => createFontSubset(BUILTIN_5X7_FONT, '中'));
    expectEngineError(() => createFontSubset(BUILTIN_5X7_FONT, '😀'));
    expectEngineError(() => createFontSubset(BUILTIN_5X7_FONT, ['AB']));
    expectEngineError(() => createFontSubset(BUILTIN_5X7_FONT, [123 as never]));
    expectEngineError(() => createFontSubset(BUILTIN_5X7_FONT, 42 as never));
    expectEngineError(() => createFontSubset(BUILTIN_5X7_FONT, null as never));
  });

  test('非法字体对象抛 INVALID_ARGUMENT', () => {
    expectEngineError(() => createFontSubset(null as never));
    expectEngineError(() => createFontSubset({} as never));
    expectEngineError(() =>
      createFontSubset({ ...BUILTIN_5X7_FONT, glyphs: [] } as unknown as BitmapFont),
    );
  });
});

describe('buildGlyphAtlas — 默认与打包', () => {
  test('默认图集确定性：两次构建逐字节一致、95 字形、紧致尺寸 253×25', () => {
    const first = buildGlyphAtlas();
    const second = buildGlyphAtlas();
    expect(first.width).toBe(253);
    expect(first.height).toBe(25);
    expect(first.padding).toBe(1);
    expect(first.characters).toEqual(PRINTABLE_ASCII);
    expect(first.glyphs.size).toBe(95);
    expect(first.data.length).toBe(253 * 25 * 4);
    expect(first.font).toBe(BUILTIN_5X7_FONT);
    expect(Array.from(first.data)).toEqual(Array.from(second.data));
    expect(Object.isFrozen(first)).toBe(true);
    for (const char of PRINTABLE_ASCII) {
      expect(first.glyphs.get(char)).toEqual(second.glyphs.get(char));
      expect(Object.isFrozen(first.glyphs.get(char))).toBe(true);
    }
    // 渲染用数据数组独立（不共享缓冲）。
    expect(first.data).not.toBe(second.data);
  });

  test('padding 0 / 1 / 2 与紧致尺寸、字形坐标、UV 计算', () => {
    const atlas0 = buildGlyphAtlas({ characters: 'AB', padding: 0 });
    expect(atlas0.width).toBe(10);
    expect(atlas0.height).toBe(7);
    expect(atlas0.glyphs.get('A')).toMatchObject({
      char: 'A',
      x: 0,
      y: 0,
      width: 5,
      height: 7,
      u0: 0,
      u1: 0.5,
      v0: 0,
      v1: 1,
    });
    expect(atlas0.glyphs.get('B')).toMatchObject({ x: 5, y: 0, u0: 0.5, u1: 1 });

    const atlas1 = buildGlyphAtlas({ characters: 'AB', padding: 1 });
    expect(atlas1.width).toBe(13);
    expect(atlas1.height).toBe(9);
    const a1 = atlas1.glyphs.get('A')!;
    const b1 = atlas1.glyphs.get('B')!;
    expect(a1.x).toBe(1);
    expect(a1.y).toBe(1);
    expect(a1.u0).toBeCloseTo(1 / 13, 12);
    expect(a1.u1).toBeCloseTo(6 / 13, 12);
    expect(a1.v0).toBeCloseTo(1 / 9, 12);
    expect(a1.v1).toBeCloseTo(8 / 9, 12);
    expect(a1.v1).toBeGreaterThan(a1.v0);
    expect(b1.x).toBe(7);
    expect(b1.y).toBe(1);

    const atlas2 = buildGlyphAtlas({ characters: 'A', padding: 2 });
    expect(atlas2.width).toBe(9);
    expect(atlas2.height).toBe(11);
    expect(atlas2.glyphs.get('A')).toMatchObject({ x: 2, y: 2 });
  });

  test('maxWidth 行式换行确定性；超出 maxWidth / maxHeight 抛 INVALID_ARGUMENT 带 hint', () => {
    const wrapped = buildGlyphAtlas({ characters: 'ABCDEF', padding: 0, maxWidth: 10 });
    expect(wrapped.width).toBe(10);
    expect(wrapped.height).toBe(21);
    expect(wrapped.glyphs.get('A')).toMatchObject({ x: 0, y: 0 });
    expect(wrapped.glyphs.get('B')).toMatchObject({ x: 5, y: 0 });
    expect(wrapped.glyphs.get('C')).toMatchObject({ x: 0, y: 7 });
    expect(wrapped.glyphs.get('D')).toMatchObject({ x: 5, y: 7 });
    expect(wrapped.glyphs.get('E')).toMatchObject({ x: 0, y: 14 });
    expect(wrapped.glyphs.get('F')).toMatchObject({ x: 5, y: 14 });

    const paddedWrap = buildGlyphAtlas({ characters: 'ABCD', padding: 1, maxWidth: 13 });
    expect(paddedWrap.width).toBe(13);
    expect(paddedWrap.height).toBe(17);
    expect(paddedWrap.glyphs.get('C')).toMatchObject({ x: 1, y: 9 });

    // 单字形加 padding 超宽
    const tooNarrow = expectEngineError(() =>
      buildGlyphAtlas({ characters: 'A', padding: 1, maxWidth: 6 }),
    );
    expect(tooNarrow.message).toContain('maxWidth');
    // 单字形加 padding 超高
    const tooShort = expectEngineError(() =>
      buildGlyphAtlas({ characters: 'A', padding: 1, maxHeight: 8 }),
    );
    expect(tooShort.message).toContain('maxHeight');
    // 多行高度溢出
    const heightOverflow = expectEngineError(() =>
      buildGlyphAtlas({ characters: 'ABCD', padding: 1, maxWidth: 13, maxHeight: 10 }),
    );
    expect(heightOverflow.message).toContain('maxHeight');
  });

  test('子集选项：重复字符、subset 复用、互斥与非法选项', () => {
    const dup = buildGlyphAtlas({ characters: 'AAA' });
    expect(dup.characters).toEqual(['A']);
    expect(dup.glyphs.size).toBe(1);
    expect(dup.width).toBe(7);
    expect(dup.height).toBe(9);

    const subset = createFontSubset(BUILTIN_5X7_FONT, 'Hi!');
    const fromSubset = buildGlyphAtlas({ subset });
    expect(fromSubset.characters).toEqual(['H', 'i', '!']);
    expect(fromSubset.glyphs.size).toBe(3);

    expectEngineError(() =>
      buildGlyphAtlas({ subset, characters: 'A' }),
    );
    expectEngineError(() =>
      buildGlyphAtlas({ subset, font: BUILTIN_5X7_FONT }),
    );
    expectEngineError(() => buildGlyphAtlas(null as never));
    expectEngineError(() => buildGlyphAtlas([] as never));
    expectEngineError(() => buildGlyphAtlas({ characters: '' }));
    expectEngineError(() => buildGlyphAtlas({ characters: '中' }));
    expectEngineError(() => buildGlyphAtlas({ padding: -1 }));
    expectEngineError(() => buildGlyphAtlas({ padding: 1.5 }));
    expectEngineError(() => buildGlyphAtlas({ maxWidth: 0 }));
    expectEngineError(() => buildGlyphAtlas({ maxWidth: -5 }));
    expectEngineError(() => buildGlyphAtlas({ maxWidth: 12.5 }));
    expectEngineError(() => buildGlyphAtlas({ maxHeight: 0 }));
    expectEngineError(() => buildGlyphAtlas({ maxHeight: Number.NaN }));
    expectEngineError(() => buildGlyphAtlas({ subset: { font: BUILTIN_5X7_FONT, characters: [] } }));
  });
});

describe('buildGlyphAtlas — RGBA8 数据与 UV 方向', () => {
  test('RGBA8 白色 + alpha；未使用区域透明；覆盖像素总数与位图一致', () => {
    const atlas = buildGlyphAtlas();
    let opaque = 0;
    let expectedOpaque = 0;
    for (let offset = 0; offset < atlas.data.length; offset += 4) {
      const r = atlas.data[offset]!;
      const g = atlas.data[offset + 1]!;
      const b = atlas.data[offset + 2]!;
      const a = atlas.data[offset + 3]!;
      if (a === 0) {
        expect([r, g, b, a]).toEqual([0, 0, 0, 0]);
      } else {
        expect([r, g, b, a]).toEqual([255, 255, 255, 255]);
        opaque += 1;
      }
    }
    for (const char of PRINTABLE_ASCII) {
      const glyph = BUILTIN_5X7_FONT.glyphs.get(char)!;
      for (const row of glyph.rows) expectedOpaque += popcount(row);
    }
    expect(opaque).toBe(expectedOpaque);
  });

  test('图集数据 bottom-up（数据第 0 行 = v=0）；字形顶部对应 v1，底部对应 v0', () => {
    const atlas = buildGlyphAtlas({ characters: 'A', padding: 1 });
    expect(atlas.width).toBe(7);
    expect(atlas.height).toBe(9);
    const glyph = atlas.glyphs.get('A')!;
    expect(glyph).toMatchObject({ x: 1, y: 1 });
    const { u0, u1, v0, v1 } = glyph;
    const px = 1 / atlas.width;
    const py = 1 / atlas.height;

    // 自上而下字形顶行 y=1（'.###.'）→ 数据行 9-1-1 = 7；字形底行 y+6=7（'#...#'）→ 数据行 1。
    const topDataRow = 7;
    const bottomDataRow = 1;
    const alphaAt = (col: number, row: number): number =>
      atlas.data[(row * atlas.width + col) * 4 + 3]!;
    // top row: cols 1,2,3 of glyph (data x = 1+1..1+3 = 2..4) on; col 0 (x=1) off
    expect(alphaAt(1, topDataRow)).toBe(0);
    expect(alphaAt(2, topDataRow)).toBe(255);
    expect(alphaAt(3, topDataRow)).toBe(255);
    expect(alphaAt(4, topDataRow)).toBe(255);
    expect(alphaAt(5, topDataRow)).toBe(0);
    // bottom row '#...#': data x=1 and x=5 on
    expect(alphaAt(1, bottomDataRow)).toBe(255);
    expect(alphaAt(2, bottomDataRow)).toBe(0);
    expect(alphaAt(5, bottomDataRow)).toBe(255);
    // 四周 1px padding 透明
    for (let x = 0; x < atlas.width; x += 1) {
      expect(alphaAt(x, 0)).toBe(0);
      expect(alphaAt(x, atlas.height - 1)).toBe(0);
    }
    for (let row = 0; row < atlas.height; row += 1) {
      expect(alphaAt(0, row)).toBe(0);
      expect(alphaAt(atlas.width - 1, row)).toBe(0);
    }

    // 用引擎 UV（v 向上）采样：v1 附近 = 字形顶行，v0 附近 = 字形底行。
    expect(sampleNearest(atlas, u0 + 0.5 * px, v1 - 0.5 * py)[3]).toBe(0); // 顶行 col0 灭
    expect(sampleNearest(atlas, u0 + 1.5 * px, v1 - 0.5 * py)[3]).toBe(255); // 顶行 col1 亮
    expect(sampleNearest(atlas, u0 + 0.5 * px, v0 + 0.5 * py)[3]).toBe(255); // 底行 col0 亮
    expect(sampleNearest(atlas, u1 - 0.5 * px, v0 + 0.5 * py)[3]).toBe(255); // 底行 col4 亮
    expect(v1).toBeGreaterThan(v0);
    expect(u1).toBeGreaterThan(u0);
    // UV 位于 [0,1]
    expect(u0).toBeGreaterThanOrEqual(0);
    expect(v0).toBeGreaterThanOrEqual(0);
    expect(u1).toBeLessThanOrEqual(1);
    expect(v1).toBeLessThanOrEqual(1);
  });

  test('uvRectOfGlyph 返回图集 UV；缺失 / 非单字符抛 INVALID_ARGUMENT', () => {
    const atlas = buildGlyphAtlas({ characters: 'A ' });
    const uv = uvRectOfGlyph(atlas, 'A');
    const glyph = atlas.glyphs.get('A')!;
    expect(uv).toEqual({ u0: glyph.u0, v0: glyph.v0, u1: glyph.u1, v1: glyph.v1 });
    expect(uvRectOfGlyph(atlas, ' ')).toEqual({
      u0: atlas.glyphs.get(' ')!.u0,
      v0: atlas.glyphs.get(' ')!.v0,
      u1: atlas.glyphs.get(' ')!.u1,
      v1: atlas.glyphs.get(' ')!.v1,
    });
    expectEngineError(() => uvRectOfGlyph(atlas, 'B'));
    expectEngineError(() => uvRectOfGlyph(atlas, 'AB'));
    expectEngineError(() => uvRectOfGlyph(atlas, ''));
    expectEngineError(() => uvRectOfGlyph(null as never, 'A'));
  });

  test('自定义 BitmapFont（可变字形尺寸）可生成图集', () => {
    const glyphs = new Map([
      [
        'A',
        {
          char: 'A',
          width: 2,
          height: 2,
          advance: 3,
          bearingX: 0,
          bearingY: 2,
          rows: [3, 2], // 顶行双像素；底行左像素（bit (width-1-x)：x=0 → bit1）
        },
      ],
    ]);
    const font: BitmapFont = {
      id: 'custom-2x2',
      glyphWidth: 2,
      glyphHeight: 2,
      ascent: 2,
      descent: 0,
      lineHeight: 3,
      glyphs,
    };
    const atlas = buildGlyphAtlas({ font, characters: 'A', padding: 1 });
    expect(atlas.width).toBe(4);
    expect(atlas.height).toBe(4);
    const glyph = atlas.glyphs.get('A')!;
    expect(glyph).toMatchObject({ x: 1, y: 1, width: 2, height: 2, advance: 3 });
    // 数据行：字形顶行 y=1 → 行 4-1-1=2；底行 → 行 1
    const alphaAt = (x: number, row: number): number => atlas.data[(row * 4 + x) * 4 + 3]!;
    expect(alphaAt(1, 2)).toBe(255);
    expect(alphaAt(2, 2)).toBe(255);
    expect(alphaAt(1, 1)).toBe(255);
    expect(alphaAt(2, 1)).toBe(0);
  });
});
