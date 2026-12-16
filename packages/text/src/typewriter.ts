/**
 * 打字机（通用文字模块，不依赖 RPG 对话 / 定时器 / wall clock / 随机数）。
 *
 * 语义：
 * - 文本按 **Unicode 码点**（`Array.from`）计数与截取，避免截断 UTF-16 代理对
 *   （emoji 等算 1 个字符）；组合字符 / ZWJ 序列不按 grapheme cluster 合并。
 * - 换行符 `\n`、空格等所有码点都计入速度（1 个码点 = 1 步）。
 * - 速度：`charsPerSecond`（> 0 有限数字，缺省 30）或 `msPerChar`（> 0 有限数字）；
 *   两者互斥，同时提供抛 `INVALID_ARGUMENT`；缺省 `charsPerSecond = 30`。
 * - `advance(deltaMs)`：`deltaMs` 必须是非负有限数字（负数 / NaN / Infinity 抛
 *   `INVALID_ARGUMENT`，且不修改状态）。内部按毫秒累加器推进：
 *   `pendingMs += deltaMs`；`steps = floor(pendingMs / msPerChar)`；每步显示 1 个码点，
 *   余数保留到下次。一次超长 `deltaMs` 可直接完成并清零累加器；`deltaMs = 0` 不变。
 *   返回推进后的**可见字符总数**（不是新增数），不超过 `totalChars`。
 * - `skip()` 立即显示全部；`reset()` 恢复到初始 `startVisibleChars`（缺省 0）并清零累加器。
 * - `progress = visibleChars / totalChars`；空文本（0 字符）视为已完成，`progress = 1`。
 * - `visibleText` 返回前 `visibleChars` 个码点拼成的字符串。
 * - `layoutVisible(options)` 等价于 `layoutText(visibleText, options)`，方便直接排版可见文本。
 * - 确定性：只依赖构造参数与 `advance` 调用序列，无 timers / Date / performance / 随机。
 */

import {
  layoutText,
  type TextLayout,
  type TextLayoutOptions,
} from './layout';
import {
  assertNonNegativeFinite,
  assertPositiveFinite,
  invalidArgument,
  isRecord,
} from './validation';

export interface TypewriterOptions {
  /** 每秒显示字符（码点）数，> 0 有限数字；缺省 30。与 `msPerChar` 互斥。 */
  readonly charsPerSecond?: number;
  /** 每个字符耗时（毫秒），> 0 有限数字。与 `charsPerSecond` 互斥。 */
  readonly msPerChar?: number;
  /** 初始可见字符数（非负安全整数，<= 文本总码点数）；缺省 0；`reset()` 回到该值。 */
  readonly startVisibleChars?: number;
}

interface ResolvedTypewriterOptions {
  readonly msPerChar: number;
  readonly startVisibleChars: number;
}

const DEFAULT_CHARS_PER_SECOND = 30;
const OPTIONS_HINT =
  '传入 { charsPerSecond?: number>0, msPerChar?: number>0, startVisibleChars?: integer>=0 }；charsPerSecond 与 msPerChar 只能提供一个';
const DELTA_HINT = 'deltaMs 必须是非负有限数字（毫秒）；负数 / NaN / Infinity 会被拒绝且不修改状态';

function resolveOptions(
  rawOptions: unknown,
  totalChars: number,
): ResolvedTypewriterOptions {
  if (!isRecord(rawOptions)) {
    invalidArgument('Typewriter 的 options 必须是对象', OPTIONS_HINT);
  }
  const raw = rawOptions as Readonly<Record<string, unknown>>;
  const rawCps = raw['charsPerSecond'];
  const rawMs = raw['msPerChar'];
  if (rawCps !== undefined && rawMs !== undefined) {
    invalidArgument(
      'Typewriter 不能同时提供 charsPerSecond 与 msPerChar',
      '只提供其中一个速度参数；缺省 charsPerSecond = 30',
    );
  }
  let msPerChar: number;
  if (rawMs !== undefined) {
    msPerChar = assertPositiveFinite(rawMs, 'msPerChar', OPTIONS_HINT);
  } else {
    const cps =
      rawCps === undefined
        ? DEFAULT_CHARS_PER_SECOND
        : assertPositiveFinite(rawCps, 'charsPerSecond', OPTIONS_HINT);
    msPerChar = 1000 / cps;
  }
  const rawStart = raw['startVisibleChars'];
  let startVisibleChars = 0;
  if (rawStart !== undefined) {
    if (typeof rawStart !== 'number' || !Number.isSafeInteger(rawStart) || rawStart < 0) {
      invalidArgument(
        `startVisibleChars 必须是非负安全整数，收到 ${String(rawStart)}`,
        OPTIONS_HINT,
      );
    }
    if (rawStart > totalChars) {
      invalidArgument(
        `startVisibleChars=${rawStart} 超过文本总码点数 ${totalChars}`,
        `startVisibleChars 取值范围 0..${totalChars}`,
      );
    }
    startVisibleChars = rawStart;
  }
  return { msPerChar, startVisibleChars };
}

export class Typewriter {
  private readonly textValue: string;
  private readonly codePoints: readonly string[];
  private readonly intervalMs: number;
  private readonly startVisible: number;
  private visible: number;
  private pendingMs = 0;

  constructor(text: string, options: TypewriterOptions = {}) {
    if (typeof text !== 'string') {
      invalidArgument('Typewriter 的 text 必须是字符串', '传入要逐字显示的字符串');
    }
    const codePoints = Array.from(text);
    const resolved = resolveOptions(options, codePoints.length);
    this.textValue = text;
    this.codePoints = codePoints;
    this.intervalMs = resolved.msPerChar;
    this.startVisible = resolved.startVisibleChars;
    this.visible = resolved.startVisibleChars;
  }

  /** 原始完整文本。 */
  get text(): string {
    return this.textValue;
  }

  /** 文本总码点数（按 `Array.from` 计数）。 */
  get totalChars(): number {
    return this.codePoints.length;
  }

  /** 当前可见码点数。 */
  get visibleChars(): number {
    return this.visible;
  }

  /** 每个码点的毫秒间隔（由 `msPerChar` 或 `1000 / charsPerSecond` 得到）。 */
  get msPerChar(): number {
    return this.intervalMs;
  }

  /** 初始可见码点数（`reset()` 恢复到此值）。 */
  get startVisibleChars(): number {
    return this.startVisible;
  }

  /** 当前可见文本（按码点截取，不会截断代理对）。 */
  get visibleText(): string {
    if (this.visible <= 0) return '';
    if (this.visible >= this.codePoints.length) return this.textValue;
    return this.codePoints.slice(0, this.visible).join('');
  }

  /** 进度 0..1；空文本视为已完成（1）。 */
  get progress(): number {
    if (this.codePoints.length === 0) return 1;
    return this.visible / this.codePoints.length;
  }

  /** 是否已显示全部码点（空文本为 true）。 */
  get isComplete(): boolean {
    return this.visible >= this.codePoints.length;
  }

  /**
   * 推进 `deltaMs` 毫秒，返回推进后的可见码点总数。
   * 非法 `deltaMs` 抛 `INVALID_ARGUMENT` 且不修改状态。
   */
  advance(deltaMs: number): number {
    assertNonNegativeFinite(deltaMs, 'deltaMs', DELTA_HINT);
    if (this.visible >= this.codePoints.length) return this.visible;
    this.pendingMs += deltaMs;
    if (!Number.isFinite(this.pendingMs)) {
      this.visible = this.codePoints.length;
      this.pendingMs = 0;
      return this.visible;
    }
    const steps = Math.floor(this.pendingMs / this.intervalMs);
    if (steps <= 0) return this.visible;
    const remaining = this.codePoints.length - this.visible;
    if (steps >= remaining) {
      this.visible = this.codePoints.length;
      this.pendingMs = 0;
      return this.visible;
    }
    this.visible += steps;
    this.pendingMs -= steps * this.intervalMs;
    return this.visible;
  }

  /** 立即显示全部文本并清空累加器。 */
  skip(): void {
    this.visible = this.codePoints.length;
    this.pendingMs = 0;
  }

  /** 恢复到初始 `startVisibleChars` 并清空累加器。 */
  reset(): void {
    this.visible = this.startVisible;
    this.pendingMs = 0;
  }

  /** 用当前 `visibleText` 做排版（等同于 `layoutText(this.visibleText, options)`）。 */
  layoutVisible(options: TextLayoutOptions): TextLayout {
    return layoutText(this.visibleText, options);
  }
}
