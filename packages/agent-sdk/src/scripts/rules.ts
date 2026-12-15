/**
 * 脚本静态检查规则（09-project-structure.md §7.3、AGENTS.md 红线 1 / 15）。
 *
 * 所有规则都在词法扫描器产出的 `masked` 文本上匹配，
 * 因此**注释、字符串字面量、模板字面量文本、正则字面量里的同名片段不会误报**。
 *
 * 规则集（全部是 error，不是 warning）：
 * - `platform-api`：`wx.` / `tt.` / `document.` / `window.`（含 `globalThis.*` 形式）；
 * - `dynamic-code`：`eval(` / `new Function(` / `setTimeout("字符串")` / `setInterval("字符串")`；
 * - `commonjs`：`require(` / `module.exports`；
 * - `fs-access`：`fs` / `node:fs` / `fs/promises` 的 import / require / 动态 import。
 *
 * 另有两条**默认关闭**的警告：`todo-density`、`file-too-large`。
 */

import { positionAt, type LexResult } from './lexer';
import type { ScriptIssue, ScriptRule, ScriptIssueSeverity } from './types';

/** 规则命中（尚未换算行列号）。 */
export interface RawFinding {
  readonly rule: ScriptRule;
  readonly severity: ScriptIssueSeverity;
  readonly start: number;
  readonly end: number;
  readonly message: string;
  readonly hint: string;
}

const PLATFORM_NAMES = ['wx', 'tt', 'document', 'window'] as const;

const PLATFORM_HINT =
  '游戏业务代码不得直接依赖浏览器 / 微信 / 抖音专有 API（AGENTS.md 红线 1）；请经由 Platform Adapter / Platform Services 接口访问';

const DYNAMIC_CODE_HINT =
  '禁止运行时 eval / 动态拼接代码（09-project-structure.md §7.3）；把逻辑写成显式函数，定时器请传函数引用而不是字符串';

const COMMONJS_HINT = '脚本必须是 ESM 模块（09-project-structure.md §7.3）；用 import / export 代替 require / module.exports';

const FS_HINT =
  '脚本不得直接读写项目文件（09-project-structure.md §7.3、AGENTS.md 红线 15）；项目文件只能通过 Project API 读写';

const FS_MODULE_PATTERN = /^(?:node:)?fs(?:\/.*)?$/;

function bareMemberPattern(name: string): RegExp {
  return new RegExp(`(?<![\\w$.])${name}\\s*(?:\\.\\s*[A-Za-z_$][\\w$]*|\\[)`, 'g');
}

function globalThisMemberPattern(): RegExp {
  return new RegExp(
    `(?<![\\w$.])globalThis\\s*\\.\\s*(?:${PLATFORM_NAMES.join('|')})\\s*(?:\\.\\s*[A-Za-z_$][\\w$]*|\\[)?`,
    'g',
  );
}

const DYNAMIC_CODE_PATTERNS: readonly { readonly pattern: RegExp; readonly describe: (snippet: string) => string }[] = [
  {
    pattern: /(?<![\w$.])eval\s*\(/g,
    describe: () => '禁止使用 eval 执行动态代码',
  },
  {
    pattern: /(?<![\w$.])globalThis\s*\.\s*eval\s*\(/g,
    describe: () => '禁止使用 globalThis.eval 执行动态代码',
  },
  {
    pattern: /(?<![\w$.])new\s+Function\s*\(/g,
    describe: () => '禁止使用 new Function 动态拼接代码',
  },
  {
    pattern: /(?<![\w$.])(?:globalThis\s*\.\s*)?(?:setTimeout|setInterval)\s*\(\s*['"`]/g,
    describe: (snippet) => `禁止把字符串交给定时器执行：${snippet}`,
  },
];

/** 需要取「字符串实参内容」的导入形态：正则的最后一个捕获组是字符串定界符。 */
const IMPORT_SPECIFIER_PATTERNS: readonly RegExp[] = [
  /(?<![\w$.])(?:import|export)\b[^;'"()]*?\bfrom\s*(['"`])/g,
  /(?<![\w$.])import\s*(['"`])/g,
  /(?<![\w$.])import\s*\(\s*(['"`])/g,
  /(?<![\w$.])require\s*\(\s*(['"`])/g,
];

/**
 * 在 `masked` 上跑全部规则。
 *
 * @param lex `lexSource(source)` 的结果。
 */
export function detectFindings(source: string, lex: LexResult): readonly RawFinding[] {
  const { masked, strings } = lex;
  const findings: RawFinding[] = [];
  const seen = new Set<string>();

  const push = (finding: RawFinding): void => {
    const key = `${finding.rule}:${finding.start}`;
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    findings.push(finding);
  };

  for (const name of PLATFORM_NAMES) {
    for (const match of masked.matchAll(bareMemberPattern(name))) {
      const start = match.index;
      const end = start + match[0].length;
      push({
        rule: 'platform-api',
        severity: 'error',
        start,
        end,
        message: `脚本出现平台专有 API：${source.slice(start, end)}`,
        hint: PLATFORM_HINT,
      });
    }
  }

  for (const match of masked.matchAll(globalThisMemberPattern())) {
    const start = match.index;
    const end = start + match[0].length;
    push({
      rule: 'platform-api',
      severity: 'error',
      start,
      end,
      message: `脚本出现平台专有 API：${source.slice(start, end)}`,
      hint: PLATFORM_HINT,
    });
  }

  for (const { pattern, describe } of DYNAMIC_CODE_PATTERNS) {
    for (const match of masked.matchAll(pattern)) {
      const start = match.index;
      const end = start + match[0].length;
      const snippet = source.slice(start, end);
      push({
        rule: 'dynamic-code',
        severity: 'error',
        start,
        end,
        message: describe(snippet),
        hint: DYNAMIC_CODE_HINT,
      });
    }
  }

  for (const match of masked.matchAll(/(?<![\w$.])require\s*\(/g)) {
    const start = match.index;
    const end = start + match[0].length;
    push({
      rule: 'commonjs',
      severity: 'error',
      start,
      end,
      message: `脚本使用 CommonJS require：${source.slice(start, end)}`,
      hint: COMMONJS_HINT,
    });
  }

  for (const match of masked.matchAll(/(?<![\w$.])module\s*\.\s*exports\b/g)) {
    const start = match.index;
    const end = start + match[0].length;
    push({
      rule: 'commonjs',
      severity: 'error',
      start,
      end,
      message: `脚本使用 CommonJS module.exports：${source.slice(start, end)}`,
      hint: COMMONJS_HINT,
    });
  }

  const stringByStart = new Map<number, (typeof strings)[number]>();
  for (const token of strings) {
    stringByStart.set(token.start, token);
  }

  for (const pattern of IMPORT_SPECIFIER_PATTERNS) {
    for (const match of masked.matchAll(pattern)) {
      const quoteOffset = match.index + match[0].length - 1;
      const token = stringByStart.get(quoteOffset);
      if (token === undefined) {
        continue;
      }
      const specifier = token.content.trim();
      if (!FS_MODULE_PATTERN.test(specifier)) {
        continue;
      }
      push({
        rule: 'fs-access',
        severity: 'error',
        start: match.index,
        end: token.end,
        message: `脚本直接导入文件模块 "${specifier}"`,
        hint: FS_HINT,
      });
    }
  }

  // 按源码位置排序：issue 顺序与阅读顺序一致，便于 AI / 人类逐条修复。
  return findings.sort((a, b) => a.start - b.start);
}

const TODO_PATTERN = /\b(?:TODO|FIXME|XXX)\b/;
const TODO_LIMIT = 5;
const LINE_LIMIT = 800;

/** 警告规则（默认不启用，避免噪声）。 */
export function detectWarnings(lex: LexResult): readonly RawFinding[] {
  const findings: RawFinding[] = [];

  if (lex.lineStarts.length > LINE_LIMIT) {
    findings.push({
      rule: 'file-too-large',
      severity: 'warning',
      start: 0,
      end: 0,
      message: `脚本共 ${lex.lineStarts.length} 行，超过建议上限 ${LINE_LIMIT} 行`,
      hint: '按职责拆分到 scripts/systems/ 下的多个文件',
    });
  }

  let todoCount = 0;
  let firstTodo: { readonly start: number; readonly end: number } | undefined;
  for (const comment of lex.comments) {
    const hit = TODO_PATTERN.exec(comment.content);
    if (hit === null) {
      continue;
    }
    todoCount += 1;
    if (firstTodo === undefined) {
      const start = comment.start + 2 + hit.index;
      firstTodo = { start, end: start + hit[0].length };
    }
  }
  if (todoCount > TODO_LIMIT && firstTodo !== undefined) {
    findings.push({
      rule: 'todo-density',
      severity: 'warning',
      start: firstTodo.start,
      end: firstTodo.end,
      message: `脚本里有 ${todoCount} 处 TODO/FIXME，超过建议上限 ${TODO_LIMIT} 处`,
      hint: '把待办转成 issue 或直接实现，避免脚本里长期堆积 TODO',
    });
  }

  return findings;
}

/** 把规则命中换算成带行列号与片段的 issue。 */
export function toIssues(
  source: string,
  lex: LexResult,
  findings: readonly RawFinding[],
  path: string,
): readonly ScriptIssue[] {
  return findings.map((finding) => {
    const { line, column } = positionAt(source, lex.lineStarts, finding.start);
    return {
      code: 'VALIDATION_FAILED' as const,
      severity: finding.severity,
      rule: finding.rule,
      path,
      line,
      column,
      snippet: source.slice(finding.start, finding.end),
      message: finding.message,
      hint: finding.hint,
    };
  });
}
