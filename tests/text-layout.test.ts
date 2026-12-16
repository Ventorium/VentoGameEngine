/**
 * `@ventogame/text` — 排版与测量测试（纯 CPU，证据等级 1）。
 *
 * 覆盖：measureText / layoutText 度量、缩放、字距、行高、制表符、CRLF、空文本、
 * 显式换行、自动换行（词边界 / 硬断 / 超长字形 / 前导尾随空格）、对齐基准（块宽）、
 * glyph 坐标与 uvRect、确定性、大文本、非法样式与不支持字符。
 */

import { describe, expect, test } from 'bun:test';

import { EngineError } from '../packages/core/src/index';
import {
  BUILTIN_5X7_FONT,
  buildGlyphAtlas,
  layoutText,
  measureText,
  uvRectOfGlyph,
  type BitmapFont,
  type TextAlign,
} from '../packages/text/src/index';

const ATLAS = buildGlyphAtlas();

function expectEngineError(fn: () => unknown): EngineError {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(EngineError);
  const engineError = caught as EngineError;
  expect(engineError.code).toBe('INVALID_ARGUMENT');
  expect(engineError.hint).toBeTruthy();
  return engineError;
}

describe('measureText — 基础度量与样式', () => {
  test('单字 / 多字 / 多行 / 空文本 / 纯换行', () => {
    expect(measureText('')).toEqual({
      width: 0,
      height: 0,
      lineCount: 0,
      lineHeightPx: 9,
    });
    expect(measureText('A')).toEqual({ width: 6, height: 9, lineCount: 1, lineHeightPx: 9 });
    expect(measureText('AB')).toEqual({ width: 12, height: 9, lineCount: 1, lineHeightPx: 9 });
    expect(measureText('A B')).toEqual({ width: 18, height: 9, lineCount: 1, lineHeightPx: 9 });
    expect(measureText('A\nBB')).toEqual({ width: 12, height: 18, lineCount: 2, lineHeightPx: 9 });
    expect(measureText('\n')).toEqual({ width: 0, height: 18, lineCount: 2, lineHeightPx: 9 });
    expect(measureText('A\n')).toEqual({ width: 6, height: 18, lineCount: 2, lineHeightPx: 9 });
    expect(measureText('A\n\nB')).toEqual({ width: 6, height: 27, lineCount: 3, lineHeightPx: 9 });
  });

  test('scale / lineHeight / letterSpacing（含缩放与无尾随字距）', () => {
    expect(measureText('AB', { scale: 2 })).toEqual({
      width: 24,
      height: 18,
      lineCount: 1,
      lineHeightPx: 18,
    });
    expect(measureText('AB', { scale: 0.5 })).toEqual({
      width: 6,
      height: 4.5,
      lineCount: 1,
      lineHeightPx: 4.5,
    });
    expect(measureText('A\nB', { lineHeight: 2 })).toEqual({
      width: 6,
      height: 36,
      lineCount: 2,
      lineHeightPx: 18,
    });
    expect(measureText('AB', { letterSpacing: 2 }).width).toBe(14);
    expect(measureText('A', { letterSpacing: 5 }).width).toBe(6);
    expect(measureText('', { letterSpacing: 5 }).width).toBe(0);
    // scale=2：advance 6*2=12，字距 2*2=4 → 12+4+12=28
    expect(measureText('AB', { letterSpacing: 2, scale: 2 })).toEqual({
      width: 28,
      height: 18,
      lineCount: 1,
      lineHeightPx: 18,
    });
    expect(measureText('AB', { scale: 2, lineHeight: 1.5 })).toEqual({
      width: 24,
      height: 27,
      lineCount: 1,
      lineHeightPx: 27,
    });
  });

  test('CRLF / 单独 CR 规范化与制表符展开', () => {
    expect(measureText('A\r\nB')).toEqual(measureText('A\nB'));
    expect(measureText('A\rB')).toEqual(measureText('A\nB'));
    // 默认 tabWidth=4：'A    B' = 6 字符 × 6 = 36
    expect(measureText('A\tB')).toEqual({ width: 36, height: 9, lineCount: 1, lineHeightPx: 9 });
    expect(measureText('A\tB', { tabWidth: 2 }).width).toBe(24);
    expect(measureText('A\tB', { tabWidth: 1 }).width).toBe(18);
  });
});

describe('自动换行与内容宽度', () => {
  test('优先在空格处断行；空格在断点被消耗', () => {
    expect(measureText('AB CD', { maxWidth: 18 })).toEqual({
      width: 12,
      height: 18,
      lineCount: 2,
      lineHeightPx: 9,
    });
    // maxWidth=17：末尾空格本身放不下 → 断行并消耗空格
    expect(measureText('AB CD', { maxWidth: 17 })).toEqual({
      width: 12,
      height: 18,
      lineCount: 2,
      lineHeightPx: 9,
    });
    expect(measureText('A B', { maxWidth: 12 })).toEqual({
      width: 6,
      height: 18,
      lineCount: 2,
      lineHeightPx: 9,
    });
    expect(measureText('AB   CD', { maxWidth: 18 })).toEqual({
      width: 12,
      height: 18,
      lineCount: 2,
      lineHeightPx: 9,
    });
  });

  test('无空格 / 超长单词按字符硬断', () => {
    expect(measureText('ABCDEF', { maxWidth: 18 })).toEqual({
      width: 18,
      height: 18,
      lineCount: 2,
      lineHeightPx: 9,
    });
    expect(measureText('ABCDE', { maxWidth: 12 })).toEqual({
      width: 12,
      height: 27,
      lineCount: 3,
      lineHeightPx: 9,
    });
  });

  test('字距参与换行宽度判断（不计尾随字距）', () => {
    expect(measureText('AB', { maxWidth: 14, letterSpacing: 2 })).toEqual({
      width: 14,
      height: 9,
      lineCount: 1,
      lineHeightPx: 9,
    });
    expect(measureText('AB', { maxWidth: 13, letterSpacing: 2 })).toEqual({
      width: 6,
      height: 18,
      lineCount: 2,
      lineHeightPx: 9,
    });
  });

  test('单个字形宽于 maxWidth 时独占一行（不截断）', () => {
    const measure = measureText('AB', { maxWidth: 10, scale: 7 });
    expect(measure.lineCount).toBe(2);
    expect(measure.width).toBe(42); // advance 6*7，超过 maxWidth 但字形保留
    expect(measure.height).toBe(126); // lineHeight 9*7=63 × 2
  });

  test('显式换行与自动换行组合', () => {
    const measure = measureText('AB CD\nEF', { maxWidth: 18 });
    expect(measure.lineCount).toBe(3);
    expect(measure.width).toBe(12);
    expect(measure.height).toBe(27);
  });
});

describe('layoutText — 对齐与块宽', () => {
  test('未提供 maxWidth：以最宽行宽为块宽，left/center/right 对齐', () => {
    for (const [align, expected] of [
      ['left', [0, 0]],
      ['center', [6, 0]],
      ['right', [12, 0]],
    ] as readonly (readonly [TextAlign, readonly [number, number]])[]) {
      const layout = layoutText('A\nBBB', { atlas: ATLAS, align });
      expect(layout.width).toBe(18);
      expect(layout.height).toBe(18);
      expect(layout.lineCount).toBe(2);
      expect(layout.lines.map((line) => line.x)).toEqual([...expected]);
      expect(layout.lines.map((line) => line.width)).toEqual([6, 18]);
      expect(layout.lines.map((line) => line.y)).toEqual([0, 9]);
    }
  });

  test('提供 maxWidth：块宽 = maxWidth，对齐相对 maxWidth', () => {
    for (const [align, expected] of [
      ['left', [0, 0]],
      ['center', [12, 6]],
      ['right', [24, 12]],
    ] as readonly (readonly [TextAlign, readonly [number, number]])[]) {
      const layout = layoutText('A\nBBB', { atlas: ATLAS, align, maxWidth: 30 });
      expect(layout.width).toBe(30);
      expect(layout.height).toBe(18);
      expect(layout.lines.map((line) => line.x)).toEqual([...expected]);
      // measureText 返回内容宽度，不含块对齐空白
      expect(measureText('A\nBBB', { maxWidth: 30 }).width).toBe(18);
    }
  });

  test('glyph x 随对齐偏移；多行 glyph 顺序与 lineIndex 正确', () => {
    const layout = layoutText('A\nBBB', { atlas: ATLAS, align: 'center' });
    expect(layout.glyphs.map((glyph) => [glyph.char, glyph.x, glyph.y, glyph.lineIndex])).toEqual([
      ['A', 6, 0, 0],
      ['B', 0, 9, 1],
      ['B', 6, 9, 1],
      ['B', 12, 9, 1],
    ]);
    expect(layout.lines[0]!.glyphs).toHaveLength(1);
    expect(layout.lines[1]!.glyphs).toHaveLength(3);
    expect(layout.lines[1]!.glyphs[0]).toBe(layout.glyphs[1]);
  });
});

describe('layoutText — 行内容、glyph 与 uvRect', () => {
  test('空格计入行宽与 line.text，但不产生 glyph；前导/尾随空格规则', () => {
    const layout = layoutText('A B', { atlas: ATLAS });
    expect(layout.lines[0]!.text).toBe('A B');
    expect(layout.lines[0]!.width).toBe(18);
    expect(layout.lines[0]!.glyphs).toHaveLength(2);
    expect(layout.glyphs.map((glyph) => glyph.char)).toEqual(['A', 'B']);
    expect(layout.glyphs[0]).toMatchObject({
      char: 'A',
      x: 0,
      y: 0,
      width: 5,
      height: 7,
      advance: 6,
      lineIndex: 0,
    });
    expect(layout.glyphs[1]).toMatchObject({ char: 'B', x: 12, y: 0, advance: 6 });

    const leading = layoutText(' A', { atlas: ATLAS });
    expect(leading.lines[0]!.text).toBe(' A');
    expect(leading.lines[0]!.width).toBe(12);
    expect(leading.glyphs[0]!.x).toBe(6);

    const trailing = layoutText('A ', { atlas: ATLAS });
    expect(trailing.lines[0]!.text).toBe('A ');
    expect(trailing.lines[0]!.width).toBe(12);
    expect(trailing.glyphs).toHaveLength(1);

    const spacesOnly = layoutText('   ', { atlas: ATLAS });
    expect(spacesOnly.lines[0]!.text).toBe('   ');
    expect(spacesOnly.lines[0]!.width).toBe(18);
    expect(spacesOnly.glyphs).toHaveLength(0);
    expect(spacesOnly.width).toBe(18);
  });

  test('uvRect 与图集 glyph UV 一致，可直接用于 Sprite.uvRect', () => {
    const layout = layoutText('A!', { atlas: ATLAS });
    for (const glyph of layout.glyphs) {
      expect(glyph.uvRect).toEqual(uvRectOfGlyph(ATLAS, glyph.char));
      expect(glyph.uvRect.v1).toBeGreaterThan(glyph.uvRect.v0);
    }
  });

  test('缩放 / 字距 / 行高下的 glyph 位置与尺寸', () => {
    const scaled = layoutText('AB', { atlas: ATLAS, scale: 2, letterSpacing: 2 });
    expect(scaled.width).toBe(28);
    expect(scaled.height).toBe(18);
    expect(scaled.lineHeightPx).toBe(18);
    expect(scaled.glyphs[0]).toMatchObject({
      char: 'A',
      x: 0,
      y: 0,
      width: 10,
      height: 14,
      advance: 12,
    });
    expect(scaled.glyphs[1]).toMatchObject({ char: 'B', x: 16, y: 0, width: 10, height: 14 });

    const tall = layoutText('A\nB', { atlas: ATLAS, lineHeight: 2 });
    expect(tall.lineHeightPx).toBe(18);
    expect(tall.height).toBe(36);
    expect(tall.glyphs.map((glyph) => glyph.y)).toEqual([0, 18]);
  });

  test('自动换行后的行文本 / 宽度 / glyph 位置（含 maxWidth 对齐）', () => {
    const layout = layoutText('AB CD', { atlas: ATLAS, maxWidth: 18, align: 'center' });
    expect(layout.width).toBe(18);
    expect(layout.height).toBe(18);
    expect(layout.lines.map((line) => line.text)).toEqual(['AB', 'CD']);
    expect(layout.lines.map((line) => line.x)).toEqual([3, 3]);
    expect(layout.glyphs.map((glyph) => [glyph.char, glyph.x, glyph.y])).toEqual([
      ['A', 3, 0],
      ['B', 9, 0],
      ['C', 3, 9],
      ['D', 9, 9],
    ]);

    const hard = layoutText('ABCDE', { atlas: ATLAS, maxWidth: 12 });
    expect(hard.lines.map((line) => line.text)).toEqual(['AB', 'CD', 'E']);
    expect(hard.lines.map((line) => line.width)).toEqual([12, 12, 6]);

    const word = layoutText('A B', { atlas: ATLAS, maxWidth: 12 });
    expect(word.lines.map((line) => line.text)).toEqual(['A', 'B']);
  });

  test('制表符展开与 CRLF 规范化后的行文本', () => {
    const tabbed = layoutText('A\tB', { atlas: ATLAS });
    expect(tabbed.lines[0]!.text).toBe('A    B');
    expect(tabbed.glyphs[1]).toMatchObject({ char: 'B', x: 30, y: 0 });

    const tab2 = layoutText('A\tB', { atlas: ATLAS, tabWidth: 2 });
    expect(tab2.lines[0]!.text).toBe('A  B');
    expect(tab2.glyphs[1]!.x).toBe(18);

    const crlf = layoutText('A\r\nB', { atlas: ATLAS });
    const lf = layoutText('A\nB', { atlas: ATLAS });
    expect(crlf.lines.map((line) => line.text)).toEqual(['A', 'B']);
    expect(JSON.stringify(crlf)).toBe(JSON.stringify(lf));
  });

  test('空文本 / 纯换行 / 空段落行为', () => {
    const empty = layoutText('', { atlas: ATLAS });
    expect(empty).toMatchObject({
      width: 0,
      height: 0,
      lineCount: 0,
      lineHeightPx: 9,
    });
    expect(empty.lines).toEqual([]);
    expect(empty.glyphs).toEqual([]);
    expect(Object.isFrozen(empty)).toBe(true);
    expect(Object.isFrozen(empty.lines)).toBe(true);
    expect(Object.isFrozen(empty.glyphs)).toBe(true);

    const emptyWithMax = layoutText('', { atlas: ATLAS, maxWidth: 100 });
    expect(emptyWithMax.width).toBe(0);
    expect(emptyWithMax.height).toBe(0);

    const newline = layoutText('\n', { atlas: ATLAS });
    expect(newline.lineCount).toBe(2);
    expect(newline.width).toBe(0);
    expect(newline.height).toBe(18);
    expect(newline.lines.map((line) => line.text)).toEqual(['', '']);
    expect(newline.lines.map((line) => line.width)).toEqual([0, 0]);

    const newlineCentered = layoutText('\n', { atlas: ATLAS, maxWidth: 100, align: 'center' });
    expect(newlineCentered.width).toBe(100);
    expect(newlineCentered.height).toBe(18);
    expect(newlineCentered.lines.map((line) => line.x)).toEqual([50, 50]);

    const middle = layoutText('A\n\nB', { atlas: ATLAS });
    expect(middle.lines.map((line) => line.text)).toEqual(['A', '', 'B']);
    expect(middle.lines.map((line) => line.y)).toEqual([0, 9, 18]);
    expect(middle.height).toBe(27);
    expect(middle.glyphs.map((glyph) => [glyph.char, glyph.y])).toEqual([
      ['A', 0],
      ['B', 18],
    ]);
  });

  test('确定性：相同输入产生完全相同的布局输出', () => {
    const a = layoutText('Hello, World!\nSecond line.', {
      atlas: ATLAS,
      maxWidth: 60,
      align: 'center',
      scale: 2,
      letterSpacing: 1,
    });
    const b = layoutText('Hello, World!\nSecond line.', {
      atlas: ATLAS,
      maxWidth: 60,
      align: 'center',
      scale: 2,
      letterSpacing: 1,
    });
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    expect(a).not.toBe(b);
  });

  test('空格不要求出现在图集子集中（用字体空格度量）', () => {
    const subsetAtlas = buildGlyphAtlas({ characters: 'AB' });
    expect(subsetAtlas.glyphs.has(' ')).toBe(false);
    const layout = layoutText('A B', { atlas: subsetAtlas });
    expect(layout.width).toBe(18);
    expect(layout.glyphs.map((glyph) => [glyph.char, glyph.x])).toEqual([
      ['A', 0],
      ['B', 12],
    ]);
  });
});

describe('layoutText / measureText — 大文本', () => {
  test('2000 字符按 maxWidth 自动换行（100 行）且确定性', () => {
    const text = 'A'.repeat(2000);
    const layout = layoutText(text, { atlas: ATLAS, maxWidth: 120 });
    expect(layout.lineCount).toBe(100);
    expect(layout.width).toBe(120);
    expect(layout.height).toBe(900);
    expect(layout.glyphs).toHaveLength(2000);
    expect(layout.glyphs[0]).toMatchObject({ char: 'A', x: 0, y: 0, lineIndex: 0 });
    expect(layout.glyphs[1999]).toMatchObject({ char: 'A', x: 114, y: 891, lineIndex: 99 });
    for (const line of layout.lines) expect(line.width).toBe(120);
    expect(measureText(text, { maxWidth: 120 })).toEqual({
      width: 120,
      height: 900,
      lineCount: 100,
      lineHeightPx: 9,
    });
  });

  test('500 字符无空格超长单词按字符硬断（50 行）', () => {
    const text = 'B'.repeat(500);
    const layout = layoutText(text, { atlas: ATLAS, maxWidth: 60 });
    expect(layout.lineCount).toBe(50);
    expect(layout.glyphs).toHaveLength(500);
    for (const line of layout.lines) {
      expect(line.text).toHaveLength(10);
      expect(line.width).toBe(60);
    }
    expect(layout.height).toBe(450);
  });
});

describe('layoutText / measureText — 非法输入', () => {
  test('非法 text / options / 样式参数抛 INVALID_ARGUMENT 且带 hint', () => {
    expectEngineError(() => measureText(123 as never));
    expectEngineError(() => measureText(null as never));
    expectEngineError(() => measureText('A', null as never));
    expectEngineError(() => measureText('A', [] as never));
    expectEngineError(() => layoutText('A', null as never));
    expectEngineError(() => layoutText('A', {} as never)); // 缺 atlas
    expectEngineError(() => layoutText(123 as never, { atlas: ATLAS }));
    expectEngineError(() => layoutText('A', { atlas: {} as never }));

    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expectEngineError(() => measureText('A', { scale: bad }));
      expectEngineError(() => measureText('A', { maxWidth: bad }));
      expectEngineError(() => measureText('A', { lineHeight: bad }));
      expectEngineError(() => layoutText('A', { atlas: ATLAS, scale: bad }));
      expectEngineError(() => layoutText('A', { atlas: ATLAS, maxWidth: bad }));
      expectEngineError(() => layoutText('A', { atlas: ATLAS, lineHeight: bad }));
    }
    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expectEngineError(() => measureText('A', { letterSpacing: bad }));
      expectEngineError(() => layoutText('A', { atlas: ATLAS, letterSpacing: bad }));
    }
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expectEngineError(() => measureText('A', { tabWidth: bad }));
      expectEngineError(() => layoutText('A', { atlas: ATLAS, tabWidth: bad }));
    }
    expectEngineError(() => measureText('A', { align: 'justify' as never }));
    expectEngineError(() => layoutText('A', { atlas: ATLAS, align: 'justify' as never }));
  });

  test('不支持字符 / 控制字符 / 图集缺失字符抛 INVALID_ARGUMENT', () => {
    const subset = buildGlyphAtlas({ characters: 'AB' });
    expectEngineError(() => layoutText('ABC', { atlas: subset }));
    expectEngineError(() => layoutText('中', { atlas: ATLAS }));
    expectEngineError(() => layoutText('😀', { atlas: ATLAS }));
    expectEngineError(() => layoutText('A\u0000B', { atlas: ATLAS }));
    expectEngineError(() => layoutText('A\u007fB', { atlas: ATLAS }));
    expectEngineError(() => measureText('中'));
    expectEngineError(() => measureText('😀'));
    expectEngineError(() => measureText('A\u0000B'));
  });

  test('layoutText 的 font 必须与 atlas.font 一致；measureText 的 font 必须合法', () => {
    expectEngineError(() =>
      layoutText('A', { atlas: ATLAS, font: { ...BUILTIN_5X7_FONT, id: 'other' } as BitmapFont }),
    );
    // 与 atlas.font 为同一对象时允许
    expect(() => layoutText('A', { atlas: ATLAS, font: BUILTIN_5X7_FONT })).not.toThrow();
    expectEngineError(() => measureText('A', { font: {} as never }));
    expectEngineError(() => measureText('A', { font: null as never }));
  });
});
