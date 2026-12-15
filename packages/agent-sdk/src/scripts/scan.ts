/**
 * 脚本静态检查入口：单文件 `scanScript` 与目录递归 `scanScriptTree`。
 *
 * 职责：扫描项目 `scripts/` 下的 TypeScript 源码，报出平台专有 API、动态代码、CommonJS、
 * 直接读写项目文件等违规（09-project-structure.md §7.3、AGENTS.md 红线 1 / 15）。
 *
 * 依赖方向：只依赖本目录的 `lexer` / `rules` 与 Node/Bun 标准库，**零第三方依赖**。
 */

import { readdir, readFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

import { lexSource } from './lexer';
import { detectFindings, detectWarnings, toIssues } from './rules';
import type { ScanScriptOptions, ScanScriptTreeOptions, ScanScriptTreeResult, ScriptIssue } from './types';

const SCRIPT_SUFFIX = '.ts';
const DECLARATION_SUFFIX = '.d.ts';
const IGNORED_DIRECTORIES: ReadonlySet<string> = new Set(['node_modules']);

/**
 * 扫描单个脚本源码。
 *
 * @returns issue 列表（带行号、列号、违规片段、hint）；无违规时为空数组。
 *          四类违规全部是 **error**；`includeWarnings` 打开时额外附带 TODO 密度 / 文件过大警告。
 */
export function scanScript(source: string, options: ScanScriptOptions): readonly ScriptIssue[] {
  const lex = lexSource(source);
  const findings = [...detectFindings(source, lex)];
  if (options.includeWarnings === true) {
    findings.push(...detectWarnings(lex));
  }
  return toIssues(source, lex, findings, options.path);
}

function toPosix(path: string): string {
  return path.split(sep).join('/');
}

function isMissing(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  const code: unknown = (error as Record<string, unknown>)['code'];
  return code === 'ENOENT' || code === 'ENOTDIR';
}

async function collectFiles(root: string, current: string, out: string[]): Promise<void> {
  const entries = await readdir(current, { withFileTypes: true });
  for (const entry of [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    const full = join(current, entry.name);
    if (entry.isDirectory()) {
      if (IGNORED_DIRECTORIES.has(entry.name)) {
        continue;
      }
      await collectFiles(root, full, out);
      continue;
    }
    if (!entry.isFile()) {
      continue;
    }
    if (!entry.name.endsWith(SCRIPT_SUFFIX) || entry.name.endsWith(DECLARATION_SUFFIX)) {
      continue;
    }
    out.push(toPosix(relative(root, full)));
  }
}

/**
 * 递归扫描 `root`（通常是项目 `scripts/`）下的 `.ts` 文件。
 *
 * - 忽略 `node_modules` 目录与 `.d.ts` 声明文件；
 * - `root` 不存在 → 返回空结果（是否报错由 Validator 决定，本层不臆断）；
 * - 单个文件读取失败 → 产出 `IO_ERROR` issue，继续扫描其余文件。
 */
export async function scanScriptTree(
  root: string,
  options: ScanScriptTreeOptions = {},
): Promise<ScanScriptTreeResult> {
  const files: string[] = [];
  try {
    await collectFiles(root, root, files);
  } catch (error) {
    if (isMissing(error)) {
      return { files: [], issues: [] };
    }
    return {
      files: [],
      issues: [
        {
          code: 'IO_ERROR',
          severity: 'error',
          rule: 'io',
          path: toPosix(root),
          line: 1,
          column: 1,
          snippet: '',
          message: `读取脚本目录失败：${toPosix(root)}（${error instanceof Error ? error.message : String(error)}）`,
          hint: '确认 scripts 目录可读',
        },
      ],
    };
  }

  files.sort();
  const issues: ScriptIssue[] = [];
  for (const file of files) {
    const full = join(root, ...file.split('/'));
    let source: string;
    try {
      source = await readFile(full, 'utf8');
    } catch (error) {
      issues.push({
        code: 'IO_ERROR',
        severity: 'error',
        rule: 'io',
        path: file,
        line: 1,
        column: 1,
        snippet: '',
        message: `读取脚本失败：${file}（${error instanceof Error ? error.message : String(error)}）`,
        hint: '确认脚本文件可读',
      });
      continue;
    }
    issues.push(
      ...scanScript(source, {
        path: file,
        ...(options.includeWarnings === true ? { includeWarnings: true } : {}),
      }),
    );
  }

  return { files, issues };
}
