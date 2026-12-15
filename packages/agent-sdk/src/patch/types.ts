/**
 * JSON Patch（RFC 6902 子集）的类型与错误模型。
 *
 * 本层是 **零依赖手写实现**，指针解析复用 `src/schema/pointer.ts`（`parsePointer` / `joinPointer` /
 * `resolvePointer`），深比较复用 `src/schema/equals.ts`（`jsonEquals`）。
 *
 * 支持的 op：`add` / `remove` / `replace` / `move` / `copy` / `test`。
 * 不支持的操作一律报 `INVALID_PATCH`，**绝不静默忽略**。
 */

/** 单个 JSON Patch 操作。 */
export type JsonPatchOp =
  | { readonly op: 'add'; readonly path: string; readonly value: unknown }
  | { readonly op: 'remove'; readonly path: string }
  | { readonly op: 'replace'; readonly path: string; readonly value: unknown }
  | { readonly op: 'move'; readonly from: string; readonly path: string }
  | { readonly op: 'copy'; readonly from: string; readonly path: string }
  | { readonly op: 'test'; readonly path: string; readonly value: unknown };

/** 一份 JSON Patch（操作按顺序执行，整体原子：任一 op 失败即整体失败）。 */
export type JsonPatch = readonly JsonPatchOp[];

/** 支持的 op 名（升序），供 CLI / MCP 枚举与报错提示。 */
export const JSON_PATCH_OPS: readonly string[] = ['add', 'copy', 'move', 'remove', 'replace', 'test'];

/** Patch 失败原因分类。 */
export type PatchIssueCode =
  /** op 形状不合法（未知 op / 缺 path / 缺 value / 缺 from / 对文档根做 remove） */
  | 'INVALID_PATCH'
  /** 指针不是合法的 RFC 6901 JSON Pointer */
  | 'INVALID_POINTER'
  /** 目标位置（或其父节点）不存在 */
  | 'TARGET_NOT_FOUND'
  /** 数组下标非法或越界 */
  | 'INDEX_OUT_OF_RANGE'
  /** `test` 不成立（值不相等） */
  | 'TEST_FAILED'
  /** `move` 的 from 是 path 的真前缀（会移动到自己的子树里） */
  | 'INVALID_MOVE';

/** 结构化失败（对 AI 友好：op 序号 + JSON Pointer + 原因 + 可操作 hint）。 */
export interface PatchIssue {
  readonly code: PatchIssueCode;
  /** 出错的 op 在 patch 数组里的下标（patch 本身不是数组时为 `-1`）。 */
  readonly opIndex: number;
  /** 出错的 op 名（无法识别时为空串）。 */
  readonly op: string;
  /** 相关位置，RFC 6901 JSON Pointer。 */
  readonly pointer: string;
  readonly message: string;
  readonly hint?: string;
}

/**
 * `applyPatch` 的返回值。
 *
 * - `ok: true` → `value` 是**新文档**（入参不被修改）；
 * - `ok: false` → `errors` 是失败原因，**不抛异常**。
 */
export type ApplyPatchResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly errors: readonly PatchIssue[] };
