/**
 * `@ventogame/packager` 错误辅助。
 *
 * 统一复用 `@ventogame/core` 的 `EngineError`（不另发明错误码）；
 * 上下文统一放进 `details.path` / `details.pointer` / `details.*`，CLI 据此渲染友好诊断。
 */

import { EngineError, type EngineErrorCode } from '@ventogame/core';

export interface PackagerErrorContext {
  /** 项目内相对路径或逻辑位置（例如 `bundles/chapter1.bundle.json`、`targets.web`、`budget/main`）。 */
  readonly path?: string;
  /** 数据内位置（可选，例如 `/preloadWith/path`）。 */
  readonly pointer?: string;
  readonly hint?: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

/** 构造带稳定上下文的 packager 错误。 */
export function packagerError(
  code: EngineErrorCode,
  message: string,
  context: PackagerErrorContext = {},
): EngineError {
  const details: Record<string, unknown> = { ...(context.details ?? {}) };
  if (context.path !== undefined) {
    details['path'] = context.path;
  }
  if (context.pointer !== undefined) {
    details['pointer'] = context.pointer;
  }
  return new EngineError(code, message, {
    ...(context.hint === undefined ? {} : { hint: context.hint }),
    ...(Object.keys(details).length === 0 ? {} : { details }),
  });
}
