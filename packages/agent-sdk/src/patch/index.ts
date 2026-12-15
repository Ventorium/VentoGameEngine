/**
 * JSON Patch（RFC 6902 子集）子导出。
 *
 * 依赖方向：`patch/` → `schema/`（复用 `pointer.ts` 与 `equals.ts`）；**不依赖任何 Runtime 包**。
 *
 * 调度方在本波结束后统一接线到 `packages/agent-sdk/src/index.ts`。
 */

export { applyPatch } from './apply';
export { JSON_PATCH_OPS } from './types';
export type { ApplyPatchResult, JsonPatch, JsonPatchOp, PatchIssue, PatchIssueCode } from './types';
