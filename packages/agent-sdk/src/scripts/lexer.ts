/**
 * 轻量词法扫描器：把 TypeScript/JavaScript 源码切成「代码」与「非代码」（注释 / 字符串 / 模板字面量 / 正则字面量）。
 *
 * 为什么需要它（09-project-structure.md §7.3、AGENTS.md 红线 1）：
 * 脚本静态检查要报 `wx.` / `document.` / `eval(` 这类违规，但**注释与字符串字面量里的同名片段不算违规**。
 * 没有真实解析器时，唯一可靠的做法是先把非代码区域「挖空」，再在挖空后的文本上跑规则。
 *
 * 硬性约束：**不引入第三方解析库**（无 typescript / acorn / esbuild）。
 *
 * 输出 `masked` 与 `source` **等长**（非代码字符替换为空格，换行保留），
 * 因此规则在 `masked` 上匹配到的偏移可以直接换算成原文的行列号。
 * 字符串 / 模板 / 正则的**定界符保留**（`'...'` → `'   '`），以便规则识别
 * `setTimeout("字符串")` 这类「第一个实参是字符串字面量」的形态；
 * 模板字面量的 `${` / `}` 及其内部表达式保留为代码。
 *
 * ## 已知局限
 * - **除号 / 正则字面量的区分是启发式**：按「上一个有效 token」判断
 *   （`(` `,` `=` `:` `[` `!` `&` `|` `?` `{` `}` `;` `+` `-` `*` `%` `^` `~` `<` `>` 之后，
 *   或 `return` / `typeof` / `case` / `in` / `of` / `new` / `delete` / `void` / `instanceof` / `do` / `else` / `yield` / `await`
 *   之后视为正则；其余视为除号）。极端写法（如 `}` 之后紧跟除号）会误判。
 * - 未做完整语法分析：不识别 `a / b / c` 与 `/x/.test()` 的所有边界，也不解析类型语法。
 * - 未终止的字符串 / 模板 / 块注释按「到行尾 / 文件尾」处理，不报错。
 */

export type StringTokenKind = 'single' | 'double' | 'template';

export interface StringToken {
  /** 起始偏移（含定界符）。 */
  readonly start: number;
  /** 结束偏移（不含，闭合则含闭合定界符）。 */
  readonly end: number;
  readonly kind: StringTokenKind;
  /** 去掉定界符后的原文（未解码转义）。 */
  readonly content: string;
}

export interface CommentToken {
  readonly start: number;
  readonly end: number;
  readonly kind: 'line' | 'block';
  readonly content: string;
}

export interface LexResult {
  /** 与 `source` 等长、非代码区域被挖空后的文本。 */
  readonly masked: string;
  readonly strings: readonly StringToken[];
  readonly comments: readonly CommentToken[];
  /** 每行起始偏移（`lineStarts[0] === 0`）。 */
  readonly lineStarts: readonly number[];
}

const REGEX_PRECEDING_CHARS: ReadonlySet<string> = new Set([
  '(',
  ',',
  '=',
  ':',
  '[',
  '!',
  '&',
  '|',
  '?',
  '{',
  '}',
  ';',
  '+',
  '-',
  '*',
  '%',
  '^',
  '~',
  '<',
  '>',
]);

const REGEX_PRECEDING_KEYWORDS: ReadonlySet<string> = new Set([
  'return',
  'typeof',
  'instanceof',
  'in',
  'of',
  'new',
  'delete',
  'void',
  'case',
  'do',
  'else',
  'yield',
  'await',
]);

/** 字符串 / 模板 / 正则字面量之后视为「值」，其后的 `/` 是除号。 */
const VALUE_SENTINEL = ')';

function isWordStart(char: string): boolean {
  return /[A-Za-z_$]/.test(char);
}

function isWordPart(char: string): boolean {
  return /[A-Za-z0-9_$]/.test(char);
}

function isDigit(char: string): boolean {
  return char >= '0' && char <= '9';
}

function regexAllowed(prevSig: string, prevWord: string): boolean {
  if (prevSig === '') {
    return true;
  }
  if (REGEX_PRECEDING_CHARS.has(prevSig)) {
    return true;
  }
  return isWordPart(prevSig) && REGEX_PRECEDING_KEYWORDS.has(prevWord);
}

/** 挖空一段文本：换行保留，其余字符替换为空格。 */
function blankRegion(source: string, from: number, to: number): string {
  return source.slice(from, to).replace(/[^\n]/g, ' ');
}

function computeLineStarts(source: string): number[] {
  const starts = [0];
  for (let index = source.indexOf('\n'); index !== -1; index = source.indexOf('\n', index + 1)) {
    starts.push(index + 1);
  }
  return starts;
}

/**
 * 扫描源码，返回挖空后的文本与字符串 / 注释 token。
 *
 * 时间复杂度 O(n)：单趟扫描 + 一次 `join`，不做 O(n²) 字符串拼接。
 */
export function lexSource(source: string): LexResult {
  const length = source.length;
  const out: string[] = [];
  const strings: StringToken[] = [];
  const comments: CommentToken[] = [];

  const templateStartStack: number[] = [];
  const savedDepthStack: number[] = [];
  let inTemplateBody = false;
  let braceDepth = 0;
  let prevSig = '';
  let prevWord = '';
  let index = 0;

  const pushBlank = (from: number, to: number): void => {
    if (to > from) {
      out.push(blankRegion(source, from, to));
    }
  };

  while (index < length) {
    const char = source[index] ?? '';

    if (inTemplateBody) {
      if (char === '\\') {
        const end = Math.min(index + 2, length);
        pushBlank(index, end);
        index = end;
        continue;
      }
      if (char === '`') {
        const start = templateStartStack.pop();
        out.push('`');
        index += 1;
        if (start !== undefined) {
          strings.push({
            start,
            end: index,
            kind: 'template',
            content: source.slice(start + 1, index - 1),
          });
        }
        inTemplateBody = false;
        prevSig = VALUE_SENTINEL;
        prevWord = '';
        continue;
      }
      if (char === '$' && source[index + 1] === '{') {
        out.push('${');
        index += 2;
        savedDepthStack.push(braceDepth);
        braceDepth = 0;
        inTemplateBody = false;
        prevSig = '{';
        prevWord = '';
        continue;
      }
      out.push(blankRegion(source, index, index + 1));
      index += 1;
      continue;
    }

    // ── 代码模式 ──
    if (char === '/' && source[index + 1] === '/') {
      const lineEnd = source.indexOf('\n', index);
      const end = lineEnd === -1 ? length : lineEnd;
      comments.push({ start: index, end, kind: 'line', content: source.slice(index + 2, end) });
      pushBlank(index, end);
      index = end;
      continue;
    }

    if (char === '/' && source[index + 1] === '*') {
      const close = source.indexOf('*/', index + 2);
      const end = close === -1 ? length : close + 2;
      comments.push({ start: index, end, kind: 'block', content: source.slice(index + 2, close === -1 ? length : close) });
      pushBlank(index, end);
      index = end;
      continue;
    }

    if (char === '\'' || char === '"') {
      const quote = char;
      let cursor = index + 1;
      let terminated = false;
      while (cursor < length) {
        const current = source[cursor] ?? '';
        if (current === '\\') {
          cursor += 2;
          continue;
        }
        if (current === '\n') {
          break;
        }
        if (current === quote) {
          terminated = true;
          break;
        }
        cursor += 1;
      }
      const innerEnd = terminated ? cursor : Math.min(cursor, length);
      const end = terminated ? cursor + 1 : innerEnd;
      out.push(quote);
      pushBlank(index + 1, innerEnd);
      if (terminated) {
        out.push(quote);
      }
      strings.push({
        start: index,
        end,
        kind: quote === '\'' ? 'single' : 'double',
        content: source.slice(index + 1, innerEnd),
      });
      index = end;
      prevSig = VALUE_SENTINEL;
      prevWord = '';
      continue;
    }

    if (char === '`') {
      out.push('`');
      templateStartStack.push(index);
      inTemplateBody = true;
      index += 1;
      continue;
    }

    if (char === '/' && regexAllowed(prevSig, prevWord)) {
      let cursor = index + 1;
      let inClass = false;
      let terminated = false;
      while (cursor < length) {
        const current = source[cursor] ?? '';
        if (current === '\\') {
          cursor += 2;
          continue;
        }
        if (current === '\n') {
          break;
        }
        if (current === '[') {
          inClass = true;
          cursor += 1;
          continue;
        }
        if (current === ']') {
          inClass = false;
          cursor += 1;
          continue;
        }
        if (current === '/' && !inClass) {
          terminated = true;
          break;
        }
        cursor += 1;
      }
      const innerEnd = terminated ? cursor : Math.min(cursor, length);
      const end = terminated ? cursor + 1 : innerEnd;
      out.push('/');
      pushBlank(index + 1, innerEnd);
      if (terminated) {
        out.push('/');
      }
      index = end;
      prevSig = VALUE_SENTINEL;
      prevWord = '';
      continue;
    }

    if (char === '{') {
      out.push(char);
      braceDepth += 1;
      index += 1;
      prevSig = char;
      prevWord = '';
      continue;
    }

    if (char === '}') {
      if (braceDepth === 0 && savedDepthStack.length > 0) {
        const saved = savedDepthStack.pop();
        out.push('}');
        index += 1;
        if (saved !== undefined) {
          braceDepth = saved;
        }
        inTemplateBody = true;
        prevSig = VALUE_SENTINEL;
        prevWord = '';
        continue;
      }
      out.push(char);
      if (braceDepth > 0) {
        braceDepth -= 1;
      }
      index += 1;
      prevSig = char;
      prevWord = '';
      continue;
    }

    if (isWordStart(char)) {
      let cursor = index + 1;
      while (cursor < length && isWordPart(source[cursor] ?? '')) {
        cursor += 1;
      }
      out.push(source.slice(index, cursor));
      prevWord = source.slice(index, cursor);
      prevSig = source[cursor - 1] ?? char;
      index = cursor;
      continue;
    }

    if (isDigit(char)) {
      let cursor = index + 1;
      while (cursor < length && /[0-9a-zA-Z_.]/.test(source[cursor] ?? '')) {
        cursor += 1;
      }
      out.push(source.slice(index, cursor));
      prevSig = source[cursor - 1] ?? char;
      prevWord = '';
      index = cursor;
      continue;
    }

    out.push(char);
    if (!/\s/.test(char)) {
      prevSig = char;
      prevWord = '';
    }
    index += 1;
  }

  return {
    masked: out.join(''),
    strings,
    comments,
    lineStarts: computeLineStarts(source),
  };
}

/** 偏移 → 1 起始行列号（列按 Unicode 码点计数，与 `parseJsonStrict` 一致）。 */
export function positionAt(
  source: string,
  lineStarts: readonly number[],
  offset: number,
): { readonly line: number; readonly column: number } {
  let low = 0;
  let high = lineStarts.length - 1;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if ((lineStarts[mid] ?? 0) <= offset) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  const lineStart = lineStarts[low] ?? 0;
  return { line: low + 1, column: [...source.slice(lineStart, offset)].length + 1 };
}
