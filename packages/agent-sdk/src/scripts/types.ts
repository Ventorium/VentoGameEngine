/**
 * 脚本静态检查的类型与错误模型。
 *
 * 错误码取自 `docs/architecture/06-agent-api.md` §2.2 统一错误码表：
 * 脚本违规属于「语义校验失败」，统一用 `VALIDATION_FAILED`，
 * 具体违规类别由 `rule` 区分（与 ADR-0005 的 `code` + `path` + `message` + `hint` 结构一致）。
 *
 * `path` 在本层是**文件路径**（不是 JSON Pointer），配合 `line` / `column` 定位。
 */

/** 违规类别。 */
export type ScriptRule =
  /** 平台专有 API：`wx.` / `tt.` / `document.` / `window.`（含 `globalThis.*` 形式） */
  | 'platform-api'
  /** 动态代码：`eval(` / `new Function(` / `setTimeout("字符串")` */
  | 'dynamic-code'
  /** CommonJS：`require(` / `module.exports` */
  | 'commonjs'
  /** 直接读写项目文件：`fs` / `node:fs` 导入 */
  | 'fs-access'
  /** 警告：TODO / FIXME 密度过高 */
  | 'todo-density'
  /** 警告：单文件过大 */
  | 'file-too-large'
  /** 读取脚本 / 目录失败（`IO_ERROR`） */
  | 'io';

export type ScriptIssueSeverity = 'error' | 'warning';

export type ScriptIssueCode = 'VALIDATION_FAILED' | 'IO_ERROR';

export interface ScriptIssue {
  readonly code: ScriptIssueCode;
  /** 违规级别：以上四类规则全部是 **error**；警告只有 `todo-density` / `file-too-large`。 */
  readonly severity: ScriptIssueSeverity;
  readonly rule: ScriptRule;
  /** 文件路径（调用方传入的 `path`，目录扫描时为相对 POSIX 路径）。 */
  readonly path: string;
  /** 1 起始行号。 */
  readonly line: number;
  /** 1 起始列号（按 Unicode 码点计数）。 */
  readonly column: number;
  /** 违规片段原文。 */
  readonly snippet: string;
  readonly message: string;
  readonly hint?: string;
}

export interface ScanScriptOptions {
  /** 文件路径（写进 issue 的 `path`）。 */
  readonly path: string;
  /**
   * 是否附带警告（TODO 密度 / 文件过大）。
   * **缺省 false** —— 警告默认不产生噪声，需要时显式打开。
   */
  readonly includeWarnings?: boolean;
}

export interface ScanScriptTreeOptions {
  readonly includeWarnings?: boolean;
}

export interface ScanScriptTreeResult {
  /** 实际扫描的文件（相对 `root` 的 POSIX 路径，升序）。 */
  readonly files: readonly string[];
  readonly issues: readonly ScriptIssue[];
}
