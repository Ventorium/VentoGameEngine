/**
 * RFC 6901 JSON Pointer 工具。
 *
 * 数据校验 issue 的 `path` 必须是 JSON Pointer（ADR-0005「校验错误格式约定」），
 * 所有拼接/解析都集中在这里，避免各处手写转义导致路径不可比。
 */

import { SchemaError } from './types';

/** 转义单个 token：`~` → `~0`，`/` → `~1`（顺序不能反）。 */
export function encodePointerToken(token: string): string {
  return token.replace(/~/g, '~0').replace(/\//g, '~1');
}

/** 反转义单个 token：`~1` → `/`，`~0` → `~`（顺序不能反）。 */
export function decodePointerToken(token: string): string {
  return token.replace(/~1/g, '/').replace(/~0/g, '~');
}

/** 在已有 Pointer 末尾追加 token；根 Pointer 为 `""`。 */
export function joinPointer(base: string, ...tokens: readonly string[]): string {
  let result = base;
  for (const token of tokens) {
    result += `/${encodePointerToken(token)}`;
  }
  return result;
}

/** 解析 Pointer 为 token 数组；`""` 解析为空数组。 */
export function parsePointer(pointer: string): string[] {
  if (pointer === '') {
    return [];
  }
  if (!pointer.startsWith('/')) {
    throw new SchemaError('SCHEMA_INVALID', `invalid JSON Pointer: ${pointer}`, {
      hint: 'JSON Pointer 必须为空串或以 "/" 开头',
    });
  }
  return pointer.slice(1).split('/').map(decodePointerToken);
}

/**
 * 在文档中解析 Pointer。
 *
 * @returns 命中时返回 `{ found: true, value }`，未命中返回 `{ found: false }`。
 */
export function resolvePointer(
  document: unknown,
  pointer: string,
): { readonly found: true; readonly value: unknown } | { readonly found: false } {
  let current: unknown = document;
  for (const token of parsePointer(pointer)) {
    if (Array.isArray(current)) {
      const index = Number(token);
      if (!Number.isInteger(index) || index < 0 || index >= current.length) {
        return { found: false };
      }
      current = current[index];
      continue;
    }
    if (typeof current === 'object' && current !== null && token in current) {
      current = (current as Record<string, unknown>)[token];
      continue;
    }
    return { found: false };
  }
  return { found: true, value: current };
}
