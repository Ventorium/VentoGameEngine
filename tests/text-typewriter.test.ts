/**
 * `@ventogame/text` — 打字机 Typewriter 测试（纯 CPU，确定性，证据等级 1）。
 *
 * 覆盖：缺省速度、charsPerSecond / msPerChar、累加器语义、0 / 超大 delta、skip / reset、
 * startVisibleChars、空文本、Unicode 码点截取（emoji 代理对 / ZWJ 不按 grapheme 合并）、
 * 非法 delta 不部分修改状态、非法选项、layoutVisible 与排版集成、确定性。
 */

import { describe, expect, test } from 'bun:test';

import { EngineError } from '../packages/core/src/index';
import {
  buildGlyphAtlas,
  Typewriter,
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

describe('Typewriter — 速度与推进', () => {
  test('缺省 charsPerSecond=30；初始 / skip / reset', () => {
    const tw = new Typewriter('abc');
    expect(tw.text).toBe('abc');
    expect(tw.totalChars).toBe(3);
    expect(tw.visibleChars).toBe(0);
    expect(tw.visibleText).toBe('');
    expect(tw.progress).toBe(0);
    expect(tw.isComplete).toBe(false);
    expect(tw.msPerChar).toBeCloseTo(1000 / 30, 12);
    expect(tw.startVisibleChars).toBe(0);

    tw.skip();
    expect(tw.visibleChars).toBe(3);
    expect(tw.visibleText).toBe('abc');
    expect(tw.progress).toBe(1);
    expect(tw.isComplete).toBe(true);

    tw.reset();
    expect(tw.visibleChars).toBe(0);
    expect(tw.visibleText).toBe('');
    expect(tw.progress).toBe(0);
    expect(tw.isComplete).toBe(false);
  });

  test('msPerChar 按毫秒累加、保留余数、返回可见总数', () => {
    const tw = new Typewriter('abcdef', { msPerChar: 100 });
    expect(tw.msPerChar).toBe(100);
    expect(tw.advance(0)).toBe(0);
    expect(tw.advance(50)).toBe(0);
    expect(tw.visibleText).toBe('');
    expect(tw.advance(50)).toBe(1);
    expect(tw.visibleText).toBe('a');
    expect(tw.advance(99)).toBe(1);
    expect(tw.advance(1)).toBe(2);
    expect(tw.visibleText).toBe('ab');
    expect(tw.advance(250)).toBe(4); // 2 步 + 余 50ms
    expect(tw.visibleText).toBe('abcd');
    expect(tw.progress).toBeCloseTo(4 / 6, 12);
    expect(tw.isComplete).toBe(false);
    expect(tw.advance(50)).toBe(5);
    expect(tw.visibleText).toBe('abcde');
    expect(tw.advance(1000)).toBe(6);
    expect(tw.visibleText).toBe('abcdef');
    expect(tw.progress).toBe(1);
    expect(tw.isComplete).toBe(true);
    expect(tw.advance(100)).toBe(6);
    expect(tw.advance(0)).toBe(6);
  });

  test('charsPerSecond 换算：cps=10 → 100ms/字符', () => {
    const tw = new Typewriter('abcdef', { charsPerSecond: 10 });
    expect(tw.msPerChar).toBe(100);
    expect(tw.advance(100)).toBe(1);
    expect(tw.advance(200)).toBe(3);
    expect(tw.advance(50)).toBe(3);
    expect(tw.advance(50)).toBe(4);
    expect(tw.advance(100)).toBe(5);
    expect(tw.advance(100)).toBe(6);

    const slow = new Typewriter('abc', { charsPerSecond: 2.5 });
    expect(slow.msPerChar).toBeCloseTo(400, 12);
    expect(slow.advance(399)).toBe(0);
    expect(slow.advance(1)).toBe(1);
  });

  test('0 / 超大 delta：0 不变；超长 delta 一次完成并清空余数', () => {
    const tw = new Typewriter('hello', { msPerChar: 100 });
    expect(tw.advance(50)).toBe(0);
    expect(tw.advance(0)).toBe(0);
    expect(tw.advance(50)).toBe(1); // 0 不改变累加器
    expect(tw.advance(1e9)).toBe(5);
    expect(tw.isComplete).toBe(true);
    expect(tw.advance(100)).toBe(5);

    const huge = new Typewriter('xyz', { msPerChar: 10 });
    expect(huge.advance(Number.MAX_VALUE)).toBe(3);
    expect(huge.isComplete).toBe(true);

    // 完成后 reset 清空余数
    tw.reset();
    expect(tw.advance(100)).toBe(1);
    expect(tw.advance(100)).toBe(2);
  });
});

describe('Typewriter — startVisibleChars / 空文本', () => {
  test('startVisibleChars 初始可见；reset 回到初始值；skip 全部', () => {
    const tw = new Typewriter('abcdef', { msPerChar: 100, startVisibleChars: 2 });
    expect(tw.startVisibleChars).toBe(2);
    expect(tw.visibleChars).toBe(2);
    expect(tw.visibleText).toBe('ab');
    expect(tw.progress).toBeCloseTo(2 / 6, 12);
    expect(tw.advance(100)).toBe(3);
    expect(tw.visibleText).toBe('abc');
    tw.skip();
    expect(tw.visibleChars).toBe(6);
    expect(tw.isComplete).toBe(true);
    tw.reset();
    expect(tw.visibleChars).toBe(2);
    expect(tw.visibleText).toBe('ab');
    expect(tw.isComplete).toBe(false);
    // reset 清空余数：50 + 50 才推进 1
    expect(tw.advance(50)).toBe(2);
    tw.reset();
    expect(tw.advance(50)).toBe(2);
    expect(tw.advance(50)).toBe(3);
  });

  test('startVisibleChars == total 视为完成；超过 total / 非法值抛 INVALID_ARGUMENT', () => {
    const done = new Typewriter('abc', { msPerChar: 100, startVisibleChars: 3 });
    expect(done.isComplete).toBe(true);
    expect(done.progress).toBe(1);
    expect(done.visibleText).toBe('abc');
    expect(done.advance(100)).toBe(3);

    expectEngineError(() => new Typewriter('abc', { startVisibleChars: 4 }));
    expectEngineError(() => new Typewriter('abc', { startVisibleChars: -1 }));
    expectEngineError(() => new Typewriter('abc', { startVisibleChars: 1.5 }));
    expectEngineError(() => new Typewriter('abc', { startVisibleChars: Number.NaN }));
    expectEngineError(() => new Typewriter('abc', { startVisibleChars: Number.POSITIVE_INFINITY }));
    expectEngineError(() => new Typewriter('', { startVisibleChars: 1 }));
  });

  test('空文本：total 0、progress 1、isComplete true、advance/skip/reset 无变化', () => {
    const tw = new Typewriter('', { msPerChar: 100 });
    expect(tw.totalChars).toBe(0);
    expect(tw.visibleChars).toBe(0);
    expect(tw.visibleText).toBe('');
    expect(tw.progress).toBe(1);
    expect(tw.isComplete).toBe(true);
    expect(tw.advance(1000)).toBe(0);
    tw.skip();
    expect(tw.visibleChars).toBe(0);
    tw.reset();
    expect(tw.visibleChars).toBe(0);
    expect(tw.progress).toBe(1);
  });
});

describe('Typewriter — Unicode 码点', () => {
  test('按 Unicode 码点计数与截取，不截断代理对', () => {
    const tw = new Typewriter('a😀b', { msPerChar: 10 });
    expect(tw.totalChars).toBe(3); // UTF-16 length 为 4，但码点数 3
    expect(tw.text.length).toBe(4);

    tw.advance(10);
    expect(tw.visibleText).toBe('a');
    expect(tw.visibleChars).toBe(1);
    tw.advance(10);
    expect(tw.visibleChars).toBe(2);
    expect(tw.visibleText).toBe('a😀');
    expect(tw.visibleText.length).toBe(3); // 'a' + 😀 的两个 UTF-16 code unit
    expect(tw.visibleText).not.toContain('\uFFFD');
    tw.advance(10);
    expect(tw.visibleText).toBe('a😀b');
    expect(tw.isComplete).toBe(true);
    expect(tw.progress).toBe(1);
  });

  test('换行与空格计入速度；组合字符 / ZWJ 按码点逐个计数（不做 grapheme 合并）', () => {
    const lines = new Typewriter('a\n b', { msPerChar: 10 });
    expect(lines.totalChars).toBe(4);
    lines.advance(20);
    expect(lines.visibleText).toBe('a\n');
    lines.advance(10);
    expect(lines.visibleText).toBe('a\n ');
    lines.advance(10);
    expect(lines.visibleText).toBe('a\n b');

    const combining = new Typewriter('e\u0301', { msPerChar: 10 });
    expect(combining.totalChars).toBe(2);
    combining.advance(10);
    expect(combining.visibleText).toBe('e');
    combining.advance(10);
    expect(combining.visibleText).toBe('e\u0301');

    const family = '👨‍👩‍👧'; // 3 emoji + 2 ZWJ = 5 码点
    const zwj = new Typewriter(family, { msPerChar: 10 });
    expect(zwj.totalChars).toBe(5);
    zwj.advance(20);
    expect(zwj.visibleChars).toBe(2);
    expect(zwj.visibleText).toBe('👨\u200D');
  });
});

describe('Typewriter — 非法参数不部分修改状态', () => {
  test('负 / NaN / Infinity / 非数字 deltaMs 抛 INVALID_ARGUMENT 且状态不变', () => {
    const tw = new Typewriter('abcdef', { msPerChar: 100 });
    expect(tw.advance(50)).toBe(0); // 余 50ms
    for (const bad of [-1, -0.001, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expectEngineError(() => tw.advance(bad));
      expect(tw.visibleChars).toBe(0);
    }
    expectEngineError(() => tw.advance('100' as never));
    expectEngineError(() => tw.advance(null as never));
    // 之前 50ms 余数保留：再 50ms 推进 1 个字符
    expect(tw.advance(50)).toBe(1);
    expect(tw.visibleText).toBe('a');

    tw.skip();
    expectEngineError(() => tw.advance(-5));
    expect(tw.visibleChars).toBe(6);
  });

  test('非法构造参数（text / options / 速度互斥或非法）抛 INVALID_ARGUMENT', () => {
    expectEngineError(() => new Typewriter(123 as never));
    expectEngineError(() => new Typewriter(null as never));
    expectEngineError(() => new Typewriter('abc', null as never));
    expectEngineError(() => new Typewriter('abc', [] as never));
    expectEngineError(() =>
      new Typewriter('abc', { charsPerSecond: 10, msPerChar: 100 }),
    );
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expectEngineError(() => new Typewriter('abc', { charsPerSecond: bad }));
      expectEngineError(() => new Typewriter('abc', { msPerChar: bad }));
    }
  });
});

describe('Typewriter — 与排版集成', () => {
  test('layoutVisible 随可见文本变化（空 / 部分 / 完整 / 含换行）', () => {
    const tw = new Typewriter('AB', { msPerChar: 100 });
    const emptyLayout = tw.layoutVisible({ atlas: ATLAS });
    expect(emptyLayout.lineCount).toBe(0);
    expect(emptyLayout.width).toBe(0);
    expect(emptyLayout.height).toBe(0);
    expect(emptyLayout.glyphs).toEqual([]);

    tw.advance(100);
    const one = tw.layoutVisible({ atlas: ATLAS });
    expect(one.lineCount).toBe(1);
    expect(one.width).toBe(6);
    expect(one.glyphs.map((glyph) => glyph.char)).toEqual(['A']);

    tw.advance(100);
    const two = tw.layoutVisible({ atlas: ATLAS });
    expect(two.width).toBe(12);
    expect(two.glyphs.map((glyph) => glyph.char)).toEqual(['A', 'B']);

    const nl = new Typewriter('A\nB', { msPerChar: 100 });
    nl.advance(200); // 'A\n'
    expect(nl.visibleText).toBe('A\n');
    const partial = nl.layoutVisible({ atlas: ATLAS });
    expect(partial.lineCount).toBe(2);
    expect(partial.lines.map((line) => line.text)).toEqual(['A', '']);
    expect(partial.height).toBe(18);
    expect(partial.glyphs.map((glyph) => glyph.char)).toEqual(['A']);
  });

  test('确定性：相同调用序列产生相同状态', () => {
    const a = new Typewriter('Determinism', { msPerChar: 17 });
    const b = new Typewriter('Determinism', { msPerChar: 17 });
    for (let i = 0; i < 8; i += 1) {
      expect(a.advance(23.5)).toBe(b.advance(23.5));
      expect(a.visibleText).toBe(b.visibleText);
      expect(a.progress).toBe(b.progress);
    }
    // 8 × 23.5ms = 188ms，17ms/字符 → 11 个码点（余 1ms）
    expect(a.visibleChars).toBe(11);
    expect(a.visibleText).toBe('Determinism');
    expect(a.isComplete).toBe(true);
  });
});
