/**
 * UID + path 双轨引用的扫描与修复（`docs/architecture/09-project-structure.md` §4）。
 *
 * 判定规则（避免误伤）：
 * - 只有**自身 key 集合 ⊆ { uid, path } 且 `path` 是字符串**的对象才被视为引用
 *   （与 `specs/asset-ref.schema.json` 的 `additionalProperties: false` 一致）；
 * - 有 `uid` → 正常引用；有 `path` 无 `uid` → **必须报 `VALIDATION_FAILED`**（09 §12 禁止只写 path）。
 *
 * 修复原则：**`uid` 是权威引用**，`path` 以 UID 表为准修正；
 * uid 未登记或目标文件不存在时**不猜**，直接报错并列出清单。
 */

import { joinPointer, parsePointer } from '../schema/pointer';

export interface ReferenceSite {
  /** 引用所在文件（项目内相对路径）。 */
  readonly file: string;
  /** 引用对象在文件内的 JSON Pointer。 */
  readonly pointer: string;
  readonly uid: string | undefined;
  readonly path: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 判断对象是否是引用形状（key ⊆ {uid, path} 且含字符串 path）。 */
function referenceShape(value: Record<string, unknown>): { uid: string | undefined; path: string } | undefined {
  const keys = Object.keys(value);
  if (keys.length === 0 || keys.length > 2) {
    return undefined;
  }
  for (const key of keys) {
    if (key !== 'uid' && key !== 'path') {
      return undefined;
    }
  }
  const path = value['path'];
  if (typeof path !== 'string') {
    return undefined;
  }
  const uid = value['uid'];
  return { uid: typeof uid === 'string' ? uid : undefined, path };
}

/** 递归收集一个文件里的全部引用点。 */
export function collectReferences(file: string, data: unknown): ReferenceSite[] {
  const sites: ReferenceSite[] = [];
  const visit = (value: unknown, pointer: string): void => {
    if (Array.isArray(value)) {
      value.forEach((item, index) => {
        visit(item, joinPointer(pointer, String(index)));
      });
      return;
    }
    if (!isPlainObject(value)) {
      return;
    }
    const shape = referenceShape(value);
    if (shape !== undefined) {
      sites.push({ file, pointer, uid: shape.uid, path: shape.path });
      return;
    }
    for (const key of Object.keys(value)) {
      visit(value[key], joinPointer(pointer, key));
    }
  };
  visit(data, '');
  return sites;
}

/** 就地改写引用对象的 `path`（`uid` 永远不改）；定位失败返回 `false`。 */
export function setReferencePath(data: unknown, pointer: string, newPath: string): boolean {
  const tokens = parsePointer(pointer);
  if (tokens.length === 0) {
    return false;
  }
  let current: unknown = data;
  for (let index = 0; index < tokens.length - 1; index += 1) {
    const token = tokens[index];
    if (token === undefined) {
      return false;
    }
    if (Array.isArray(current)) {
      const position = Number(token);
      if (!Number.isInteger(position) || position < 0 || position >= current.length) {
        return false;
      }
      current = current[position];
      continue;
    }
    if (!isPlainObject(current)) {
      return false;
    }
    current = current[token];
  }

  const last = tokens[tokens.length - 1];
  if (last === undefined) {
    return false;
  }
  let target: unknown;
  if (Array.isArray(current)) {
    const position = Number(last);
    if (!Number.isInteger(position) || position < 0 || position >= current.length) {
      return false;
    }
    target = current[position];
  } else if (isPlainObject(current)) {
    target = current[last];
  } else {
    return false;
  }

  if (!isPlainObject(target) || typeof target['uid'] !== 'string') {
    return false;
  }
  target['path'] = newPath;
  return true;
}
