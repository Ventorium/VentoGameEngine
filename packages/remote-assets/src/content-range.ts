/**
 * Content-Range 头解析（RFC 9110：`bytes <start>-<end>/<total|*>`）。
 */

/** 解析后的 Content-Range。 */
export interface ParsedContentRange {
  readonly start: number;
  readonly end: number;
  /** `*` 表示总数未知，映射为 `undefined`。 */
  readonly total: number | undefined;
}

/** 解析 `Content-Range`；格式非法返回 `null`。 */
export function parseContentRangeHeader(value: string | undefined): ParsedContentRange | null {
  if (typeof value !== 'string') return null;
  const match = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(value.trim());
  if (match === null) return null;
  const startText = match[1];
  const endText = match[2];
  const totalText = match[3];
  if (startText === undefined || endText === undefined || totalText === undefined) return null;
  const start = Number(startText);
  const end = Number(endText);
  const total = totalText === '*' ? undefined : Number(totalText);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return null;
  if (total !== undefined && !Number.isSafeInteger(total)) return null;
  if (end < start) return null;
  return { start, end, total };
}
