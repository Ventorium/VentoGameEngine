/**
 * 规范化 JSON 层（`docs/architecture/09-project-structure.md` §5、ADR-0014 §2）。
 *
 * 职责：严格解析（重复 key / 行列号）+ 规范化序列化。写盘唯一出口。
 */

export { canonicalStringify, CanonicalError, formatJson, isCanonical } from './canonical';
export type { CanonicalErrorCode, CanonicalErrorOptions, CanonicalOptions, FormatJsonResult } from './canonical';

export { cloneJsonValue } from './clone';

export { parseJsonStrict } from './parse';
export type { JsonParseIssue, JsonParseIssueCode, JsonParseResult } from './parse';
