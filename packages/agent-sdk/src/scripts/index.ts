/**
 * 脚本静态检查层（P0 切片 C2）。
 *
 * 职责：扫描项目 `scripts/` 下的 TypeScript 源码，报出平台专有 API、动态代码、CommonJS、
 * 直接读写项目文件等违规（09-project-structure.md §7.3、AGENTS.md 红线 1 / 15）。
 *
 * 依赖方向：只依赖 Node/Bun 标准库，**零第三方依赖**（无 typescript / acorn / esbuild）。
 * 误报免疫由 `lexer`（轻量词法扫描器）保证：注释 / 字符串 / 模板字面量 / 正则字面量里的片段不算违规。
 */

export { scanScript, scanScriptTree } from './scan';
export type { ScanScriptOptions, ScanScriptTreeOptions, ScanScriptTreeResult } from './types';

export { lexSource, positionAt } from './lexer';
export type { CommentToken, LexResult, StringToken, StringTokenKind } from './lexer';

export { detectFindings, detectWarnings } from './rules';
export type { RawFinding } from './rules';

export type { ScriptIssue, ScriptIssueCode, ScriptIssueSeverity, ScriptRule } from './types';
