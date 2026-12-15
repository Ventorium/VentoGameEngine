/**
 * 严格 JSON 解析器（**手写递归下降**，不使用 `JSON.parse`）。
 *
 * 为什么不用 `JSON.parse`（ADR-0014 §2）：
 * - `JSON.parse` 遇到**重复 key** 会静默保留最后一个，AI 生成/改写的文件里这是真实风险；
 * - 语法错误只有 `position`，没有行列号，对 AI 与人类都不友好。
 *
 * 本解析器：数字/字符串语义与 JSON 标准一致，语法错误与重复 key 都返回
 * **带行号列号**的结构化 issue，不抛异常。
 */

import { joinPointer } from '../schema/pointer';

export type JsonParseIssueCode =
  /** 语法错误（非法 token、缺分隔符、非法转义、BOM、尾部多余内容……） */
  | 'JSON_SYNTAX_ERROR'
  /** 同一对象内出现重复 key */
  | 'JSON_DUPLICATE_KEY'
  /** 数字字面量超出双精度可表示范围（解析结果为 ±Infinity） */
  | 'JSON_NUMBER_OUT_OF_RANGE';

export interface JsonParseIssue {
  readonly code: JsonParseIssueCode;
  readonly message: string;
  /** 1 起始行号。 */
  readonly line: number;
  /** 1 起始列号，按 Unicode 码点计数。 */
  readonly column: number;
  /** 出错位置在文档中的 JSON Pointer（重复 key 时指向该属性）。 */
  readonly path: string;
  readonly hint?: string;
}

export type JsonParseResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly errors: readonly JsonParseIssue[] };

class SyntaxFailure extends Error {
  readonly issue: JsonParseIssue;

  constructor(issue: JsonParseIssue) {
    super(issue.message);
    this.name = 'SyntaxFailure';
    this.issue = issue;
  }
}

function isDigit(char: string): boolean {
  return char >= '0' && char <= '9';
}

function isWhitespace(char: string): boolean {
  return char === ' ' || char === '\t' || char === '\n' || char === '\r';
}

function hexValue(char: string): number {
  if (isDigit(char)) {
    return char.charCodeAt(0) - 48;
  }
  const lower = char.toLowerCase();
  if (lower >= 'a' && lower <= 'f') {
    return lower.charCodeAt(0) - 87;
  }
  return -1;
}

class Parser {
  private index = 0;
  private line = 1;
  private column = 1;

  readonly issues: JsonParseIssue[] = [];

  constructor(private readonly text: string) {}

  private peek(): string {
    return this.text[this.index] ?? '';
  }

  /** 消费一个 Unicode 码点并维护行列号。 */
  private advance(): string {
    const char = this.text[this.index] ?? '';
    if (char === '') {
      return '';
    }
    if (char === '\n') {
      this.index += 1;
      this.line += 1;
      this.column = 1;
      return char;
    }
    if (char >= '\uD800' && char <= '\uDBFF') {
      const next = this.text[this.index + 1] ?? '';
      if (next >= '\uDC00' && next <= '\uDFFF') {
        this.index += 2;
        this.column += 1;
        return char + next;
      }
    }
    this.index += 1;
    this.column += 1;
    return char;
  }

  private fail(message: string, path: string, hint?: string): never {
    throw new SyntaxFailure({
      code: 'JSON_SYNTAX_ERROR',
      message,
      line: this.line,
      column: this.column,
      path,
      ...(hint === undefined ? {} : { hint }),
    });
  }

  private skipWhitespace(): void {
    for (;;) {
      const char = this.peek();
      if (isWhitespace(char)) {
        this.advance();
        continue;
      }
      return;
    }
  }

  parseDocument(): unknown {
    if (this.text.charCodeAt(0) === 0xfeff) {
      this.fail('文件以 BOM 开头', '', '规范化 JSON 要求 UTF-8 无 BOM');
    }
    this.skipWhitespace();
    if (this.peek() === '') {
      this.fail('unexpected end of input: 缺少 JSON 值', '', '文件内容不能为空');
    }
    const value = this.parseValue('');
    this.skipWhitespace();
    if (this.index < this.text.length) {
      this.fail(
        `unexpected trailing content ${JSON.stringify(this.peek())}`,
        '',
        '一个 JSON 文件只能有一个顶层值',
      );
    }
    return value;
  }

  private parseValue(path: string): unknown {
    const char = this.peek();
    switch (char) {
      case '{':
        return this.parseObject(path);
      case '[':
        return this.parseArray(path);
      case '"':
        return this.parseString(path);
      case 't':
        return this.parseLiteral('true', true, path);
      case 'f':
        return this.parseLiteral('false', false, path);
      case 'n':
        return this.parseLiteral('null', null, path);
      case '':
        return this.fail('unexpected end of input', path);
      default:
        if (char === '-' || isDigit(char)) {
          return this.parseNumber(path);
        }
        return this.fail(`unexpected token ${JSON.stringify(char)}`, path, '期望 JSON 值');
    }
  }

  private parseLiteral(word: string, value: unknown, path: string): unknown {
    if (!this.text.startsWith(word, this.index)) {
      return this.fail(`invalid literal, expected ${word}`, path);
    }
    for (let i = 0; i < word.length; i += 1) {
      this.advance();
    }
    return value;
  }

  private parseObject(path: string): Record<string, unknown> {
    this.advance(); // '{'
    const result: Record<string, unknown> = {};
    const seen = new Set<string>();
    this.skipWhitespace();
    if (this.peek() === '}') {
      this.advance();
      return result;
    }
    for (;;) {
      this.skipWhitespace();
      if (this.peek() === '') {
        this.fail('unexpected end of input: 对象未闭合', path);
      }
      if (this.peek() !== '"') {
        this.fail('expected property name enclosed in double quotes', path, '对象属性名必须是双引号字符串');
      }
      const keyLine = this.line;
      const keyColumn = this.column;
      const key = this.parseString(path);
      const keyPath = joinPointer(path, key);
      if (seen.has(key)) {
        this.issues.push({
          code: 'JSON_DUPLICATE_KEY',
          message: `duplicate object key ${JSON.stringify(key)}`,
          line: keyLine,
          column: keyColumn,
          path: keyPath,
          hint: 'JSON.parse 会静默丢弃重复 key；请删除重复项',
        });
      }
      seen.add(key);
      this.skipWhitespace();
      if (this.peek() !== ':') {
        this.fail('expected ":" after property name', keyPath);
      }
      this.advance();
      this.skipWhitespace();
      const value = this.parseValue(keyPath);
      // 用 defineProperty 赋值，避免 "__proto__" 这类 key 改写原型。
      Object.defineProperty(result, key, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
      this.skipWhitespace();
      const next = this.peek();
      if (next === ',') {
        this.advance();
        continue;
      }
      if (next === '}') {
        this.advance();
        return result;
      }
      this.fail(
        next === '' ? 'unexpected end of input: 对象未闭合' : `expected "," or "}", got ${JSON.stringify(next)}`,
        path,
      );
    }
  }

  private parseArray(path: string): unknown[] {
    this.advance(); // '['
    const result: unknown[] = [];
    this.skipWhitespace();
    if (this.peek() === ']') {
      this.advance();
      return result;
    }
    for (;;) {
      this.skipWhitespace();
      result.push(this.parseValue(joinPointer(path, String(result.length))));
      this.skipWhitespace();
      const next = this.peek();
      if (next === ',') {
        this.advance();
        continue;
      }
      if (next === ']') {
        this.advance();
        return result;
      }
      this.fail(
        next === '' ? 'unexpected end of input: 数组未闭合' : `expected "," or "]", got ${JSON.stringify(next)}`,
        path,
      );
    }
  }

  private parseString(path: string): string {
    this.advance(); // 开头的 '"'
    let result = '';
    for (;;) {
      const char = this.peek();
      if (char === '') {
        this.fail('unterminated string', path);
      }
      if (char === '"') {
        this.advance();
        return result;
      }
      if (char === '\\') {
        this.advance();
        result += this.parseEscape(path);
        continue;
      }
      if (char < ' ') {
        this.fail(
          `unescaped control character U+${char.charCodeAt(0).toString(16).padStart(4, '0').toUpperCase()} in string`,
          path,
          '控制字符必须转义（\\n / \\t / \\uXXXX）',
        );
      }
      result += this.advance();
    }
  }

  private parseEscape(path: string): string {
    const char = this.peek();
    switch (char) {
      case '"':
        this.advance();
        return '"';
      case '\\':
        this.advance();
        return '\\';
      case '/':
        this.advance();
        return '/';
      case 'b':
        this.advance();
        return '\b';
      case 'f':
        this.advance();
        return '\f';
      case 'n':
        this.advance();
        return '\n';
      case 'r':
        this.advance();
        return '\r';
      case 't':
        this.advance();
        return '\t';
      case 'u': {
        this.advance();
        let code = 0;
        for (let i = 0; i < 4; i += 1) {
          const digit = this.peek();
          const value = hexValue(digit);
          if (value < 0) {
            this.fail(`invalid \\u escape: expected 4 hex digits`, path);
          }
          code = code * 16 + value;
          this.advance();
        }
        return String.fromCharCode(code);
      }
      default:
        return this.fail(`invalid escape sequence "\\${char}"`, path, '合法转义：\\" \\\\ \\/ \\b \\f \\n \\r \\t \\uXXXX');
    }
  }

  private parseNumber(path: string): number {
    const start = this.index;
    if (this.peek() === '-') {
      this.advance();
    }
    if (this.peek() === '0') {
      this.advance();
      if (isDigit(this.peek())) {
        this.fail('invalid number: leading zeros are not allowed', path);
      }
    } else if (isDigit(this.peek())) {
      while (isDigit(this.peek())) {
        this.advance();
      }
    } else {
      this.fail('invalid number: expected digit', path);
    }
    if (this.peek() === '.') {
      this.advance();
      if (!isDigit(this.peek())) {
        this.fail('invalid number: expected digit after "."', path);
      }
      while (isDigit(this.peek())) {
        this.advance();
      }
    }
    if (this.peek() === 'e' || this.peek() === 'E') {
      this.advance();
      if (this.peek() === '+' || this.peek() === '-') {
        this.advance();
      }
      if (!isDigit(this.peek())) {
        this.fail('invalid number: expected digit in exponent', path);
      }
      while (isDigit(this.peek())) {
        this.advance();
      }
    }
    const slice = this.text.slice(start, this.index);
    const value = Number(slice);
    if (!Number.isFinite(value)) {
      this.issues.push({
        code: 'JSON_NUMBER_OUT_OF_RANGE',
        message: `number ${slice} is out of range for double precision`,
        line: this.line,
        column: this.column,
        path,
        hint: '数值超出双精度范围，规范化 JSON 不允许 ±Infinity',
      });
    }
    return value;
  }
}

/**
 * 严格解析 JSON 文本。
 *
 * @returns `{ ok: true, value }` 或 `{ ok: false, errors }`（语法错误 / 重复 key / 数值越界）。
 *          **不抛异常**，调用方按 `ok` 分支。
 */
export function parseJsonStrict(text: string): JsonParseResult {
  const parser = new Parser(text);
  try {
    const value = parser.parseDocument();
    if (parser.issues.length > 0) {
      return { ok: false, errors: parser.issues };
    }
    return { ok: true, value };
  } catch (error) {
    if (error instanceof SyntaxFailure) {
      return { ok: false, errors: [...parser.issues, error.issue] };
    }
    throw error;
  }
}
