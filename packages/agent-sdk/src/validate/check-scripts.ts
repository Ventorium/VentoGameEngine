/**
 * 检查项 6：脚本无平台专有 API（`docs/architecture/09-project-structure.md` §7.3）。
 *
 * 复用 C2 的 `scanScript` / `scanScriptTree`：
 * - 注入 `options.scanScripts` 时直接调用它（默认形态就是 `scanScriptTree(<root>/scripts)`）；
 * - 未注入时用 `ProjectFs` + `scanScript` 做**等价**扫描（同一套规则、同一套 issue 形状），
 *   这样 MemoryProjectFs / MCP 沙箱也能跑，且仍然零写入。
 *
 * `ScriptIssue` 映射进统一结果时**保留行号列号**（`line` / `column` 字段 + message 里的 `行:列`）。
 */

import { walkFiles } from '../project/walk';
import type { ProjectFs } from '../project/fs';
import { scanScript } from '../scripts/scan';
import type { ScanScriptTreeResult, ScriptIssue } from '../scripts/types';

import type { ValidationContext } from './context';

export const SCRIPT_DIRECTORY = 'scripts';

const SCRIPT_SUFFIX = '.ts';
const DECLARATION_SUFFIX = '.d.ts';

/** 项目内脚本路径（把相对 `scripts/` 的路径还原成项目内相对路径）。 */
function toProjectPath(relative: string): string {
  const normalized = relative.split('\\').join('/').replace(/^\.\//, '');
  if (normalized === SCRIPT_DIRECTORY || normalized.startsWith(`${SCRIPT_DIRECTORY}/`)) {
    return normalized;
  }
  return `${SCRIPT_DIRECTORY}/${normalized}`;
}

function isScriptFile(path: string): boolean {
  if (!path.endsWith(SCRIPT_SUFFIX) || path.endsWith(DECLARATION_SUFFIX)) {
    return false;
  }
  return !path.split('/').includes('node_modules');
}

/** 基于 `ProjectFs` 的扫描器（`scanScriptTree` 的内存等价实现）。 */
async function scanFromProjectFs(
  fs: ProjectFs,
  directory: string,
  includeWarnings: boolean,
): Promise<ScanScriptTreeResult> {
  const walked = await walkFiles(fs, directory);
  if (!walked.ok) {
    return {
      files: [],
      issues: [
        {
          code: 'IO_ERROR',
          severity: 'error',
          rule: 'io',
          path: walked.path,
          line: 1,
          column: 1,
          snippet: '',
          message: `读取脚本目录失败：${walked.path}（${walked.message}）`,
          hint: '确认 scripts 目录可读',
        },
      ],
    };
  }

  const prefix = `${directory}/`;
  const files = walked.files.filter(isScriptFile);
  const issues: ScriptIssue[] = [];
  for (const path of files) {
    const relative = path.startsWith(prefix) ? path.slice(prefix.length) : path;
    const read = await fs.readText(path);
    if (!read.ok) {
      issues.push({
        code: 'IO_ERROR',
        severity: 'error',
        rule: 'io',
        path: relative,
        line: 1,
        column: 1,
        snippet: '',
        message: `读取脚本失败：${path}（${read.message}）`,
        hint: '确认脚本文件可读',
      });
      continue;
    }
    issues.push(...scanScript(read.text, { path: relative, ...(includeWarnings ? { includeWarnings: true } : {}) }));
  }

  return { files: files.map((path) => (path.startsWith(prefix) ? path.slice(prefix.length) : path)), issues };
}

export async function checkScripts(context: ValidationContext): Promise<void> {
  const { options, issues, stats } = context;
  const includeWarnings = options.includeScriptWarnings === true;

  const result =
    options.scanScripts === undefined
      ? await scanFromProjectFs(context.fs, SCRIPT_DIRECTORY, includeWarnings)
      : await options.scanScripts({
          fs: context.fs,
          directory: SCRIPT_DIRECTORY,
          includeWarnings,
        });

  stats.scripts = result.files.length;

  for (const issue of result.issues) {
    const path = toProjectPath(issue.path);
    issues.add({
      code: issue.code,
      check: 'script-platform-api',
      severity: issue.severity,
      path,
      pointer: '',
      message: `${issue.message}（${issue.line}:${issue.column}）`,
      ...(issue.hint === undefined ? {} : { hint: issue.hint }),
      line: issue.line,
      column: issue.column,
    });
  }
}
