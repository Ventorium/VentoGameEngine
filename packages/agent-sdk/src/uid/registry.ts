/**
 * UID 注册表（`.vento/uids.json`，`docs/architecture/09-project-structure.md` §4）。
 *
 * 决策（ADR-0014 §3）：
 * - UID 是 **8 位小写十六进制**，由 `crypto.getRandomValues` 生成；
 *   **绝不从 path 派生** —— UID 必须与路径解耦，路径改动不能改变 UID。
 * - 生成时与现有映射冲突则重试。
 * - 文件形态是 `entries` 数组（而非 uid→path 对象），使「同一 uid 指向两个 path」
 *   「同一 path 被两个 uid 占用」在文件层面可表达、可检测。
 * - 所有失败返回结构化错误（code + path + hint），不抛裸异常。
 */

import { readFile, writeFile } from 'node:fs/promises';

import { canonicalStringify, type CanonicalOptions } from '../json/canonical';
import { parseJsonStrict } from '../json/parse';
import type { JsonSchemaNode } from '../schema/types';

export interface UidEntry {
  readonly uid: string;
  readonly path: string;
}

/** `.vento/uids.json` 的文档形态。 */
export interface UidTableDocument {
  readonly version: number;
  readonly entries: readonly UidEntry[];
}

export type UidErrorCode =
  /** uid 未登记 */
  | 'UID_NOT_FOUND'
  /** path 未登记 */
  | 'PATH_NOT_REGISTERED'
  /** 同一 uid 指向两个 path */
  | 'UID_CONFLICT'
  /** 同一 path 被两个 uid 占用 */
  | 'PATH_CONFLICT'
  /** uid 不是 8 位小写十六进制 */
  | 'UID_INVALID'
  /** path 不是合法的项目内相对路径 */
  | 'PATH_INVALID'
  /** 文件内容不是合法的 UID 映射表 */
  | 'FORMAT_INVALID'
  /** 随机生成无法在重试上限内得到未占用的 uid */
  | 'UID_GENERATION_FAILED'
  /** 读写文件失败 */
  | 'IO_ERROR';

export interface UidError {
  readonly code: UidErrorCode;
  /** 相关路径；与 uid 相关的问题填该 uid 登记的 path（未知时为空串）。 */
  readonly path: string;
  readonly message: string;
  readonly hint?: string;
}

export type UidResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly errors: readonly UidError[] };

export interface OrphanReport {
  /** 磁盘上存在但未登记的路径。 */
  readonly unregistered: readonly string[];
  /** 已登记但文件不存在的路径。 */
  readonly missing: readonly string[];
}

const UID_PATTERN = /^[0-9a-f]{8}$/;
const MAX_GENERATION_ATTEMPTS = 64;
const UID_TABLE_VERSION = 1;

function error(code: UidErrorCode, path: string, message: string, hint?: string): UidError {
  return { code, path, message, ...(hint === undefined ? {} : { hint }) };
}

/** 校验项目内相对路径：POSIX 分隔符、无前导 `/`、无 `.` / `..` / 空段。 */
export function isValidUidPath(path: string): boolean {
  if (path.length === 0 || path.includes('\\') || path.startsWith('/')) {
    return false;
  }
  return path.split('/').every((segment) => segment.length > 0 && segment !== '.' && segment !== '..');
}

/** 生成 8 位小写十六进制 UID（与路径无关）。 */
export function generateUid(): string {
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  let result = '';
  for (const byte of bytes) {
    result += byte.toString(16).padStart(2, '0');
  }
  return result;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * UID ↔ path 映射表的内存模型。
 *
 * 内部维护 uid→path 与 path→uid 两张表，保证 O(1) 双向查询。
 */
export class UidRegistry {
  private readonly byUid = new Map<string, string>();
  private readonly byPath = new Map<string, string>();

  private constructor() {}

  /** 空注册表。 */
  static empty(): UidRegistry {
    return new UidRegistry();
  }

  /**
   * 由条目列表构建，**同时做冲突检测**。
   *
   * 冲突（同一 uid 两个 path、同一 path 两个 uid）全部收集后一次性返回，不抛异常。
   */
  static fromEntries(entries: readonly UidEntry[]): UidResult<UidRegistry> {
    const registry = new UidRegistry();
    const errors: UidError[] = [];
    for (const entry of entries) {
      if (!UID_PATTERN.test(entry.uid)) {
        errors.push(
          error('UID_INVALID', entry.path, `非法 uid "${entry.uid}"`, 'uid 必须是 8 位小写十六进制'),
        );
        continue;
      }
      if (!isValidUidPath(entry.path)) {
        errors.push(
          error(
            'PATH_INVALID',
            entry.path,
            `非法 path "${entry.path}"`,
            'path 必须是项目内 POSIX 相对路径（无前导 /、无 .. 段）',
          ),
        );
        continue;
      }
      const existingPath = registry.byUid.get(entry.uid);
      if (existingPath !== undefined && existingPath !== entry.path) {
        errors.push(
          error(
            'UID_CONFLICT',
            entry.path,
            `uid "${entry.uid}" 同时指向 "${existingPath}" 与 "${entry.path}"`,
            'uid 是权威引用，必须唯一指向一个 path；请用 move() 或删除重复条目',
          ),
        );
        continue;
      }
      const existingUid = registry.byPath.get(entry.path);
      if (existingUid !== undefined && existingUid !== entry.uid) {
        errors.push(
          error(
            'PATH_CONFLICT',
            entry.path,
            `path "${entry.path}" 同时被 uid "${existingUid}" 与 "${entry.uid}" 占用`,
            '一个 path 只能有一个 uid；请删除重复条目',
          ),
        );
        continue;
      }
      registry.byUid.set(entry.uid, entry.path);
      registry.byPath.set(entry.path, entry.uid);
    }
    if (errors.length > 0) {
      return { ok: false, errors };
    }
    return { ok: true, value: registry };
  }

  /** 由 `.vento/uids.json` 文本构建（严格解析：重复 key 也会报错）。 */
  static fromJson(text: string): UidResult<UidRegistry> {
    const parsed = parseJsonStrict(text);
    if (!parsed.ok) {
      return {
        ok: false,
        errors: parsed.errors.map((issue) =>
          error('FORMAT_INVALID', issue.path, `${issue.line}:${issue.column} ${issue.message}`, issue.hint),
        ),
      };
    }
    const document = parsed.value;
    if (!isPlainObject(document) || !Array.isArray(document['entries'])) {
      return {
        ok: false,
        errors: [error('FORMAT_INVALID', '', 'uids.json 缺少 entries 数组', '期望形态：{ "version": 1, "entries": [{ "uid", "path" }] }')],
      };
    }
    const entries: UidEntry[] = [];
    const errors: UidError[] = [];
    document['entries'].forEach((raw, index) => {
      if (!isPlainObject(raw) || typeof raw['uid'] !== 'string' || typeof raw['path'] !== 'string') {
        errors.push(
          error('FORMAT_INVALID', `/entries/${index}`, `entries[${index}] 必须是 { uid: string, path: string }`),
        );
        return;
      }
      entries.push({ uid: raw['uid'], path: raw['path'] });
    });
    if (errors.length > 0) {
      return { ok: false, errors };
    }
    return UidRegistry.fromEntries(entries);
  }

  /** 读取 `.vento/uids.json`；文件不存在时返回 IO_ERROR，由调用方决定是否初始化。 */
  static async load(filePath: string): Promise<UidResult<UidRegistry>> {
    let text: string;
    try {
      text = await readFile(filePath, 'utf8');
    } catch (cause) {
      return {
        ok: false,
        errors: [
          error(
            'IO_ERROR',
            filePath,
            `读取 UID 映射表失败：${cause instanceof Error ? cause.message : String(cause)}`,
            '首次创建项目时由 Project API 生成 .vento/uids.json',
          ),
        ],
      };
    }
    return UidRegistry.fromJson(text);
  }

  get size(): number {
    return this.byUid.size;
  }

  /** 全部条目，按 uid 升序（保证写盘确定性、diff 稳定）。 */
  list(): UidEntry[] {
    return [...this.byUid.entries()]
      .map(([uid, path]) => ({ uid, path }))
      .sort((a, b) => (a.uid < b.uid ? -1 : a.uid > b.uid ? 1 : 0));
  }

  /** uid → path。 */
  resolveUid(uid: string): UidResult<string> {
    const path = this.byUid.get(uid);
    if (path === undefined) {
      return {
        ok: false,
        errors: [error('UID_NOT_FOUND', '', `未登记的 uid "${uid}"`, '用 register(path) 登记，或运行 vento validate 检查引用')],
      };
    }
    return { ok: true, value: path };
  }

  /** path → uid。 */
  resolvePath(path: string): UidResult<string> {
    const uid = this.byPath.get(path);
    if (uid === undefined) {
      return {
        ok: false,
        errors: [error('PATH_NOT_REGISTERED', path, `未登记的 path "${path}"`, '用 register(path) 登记该路径')],
      };
    }
    return { ok: true, value: uid };
  }

  /**
   * 登记一个路径。
   *
   * - 路径已登记：幂等，返回已有 uid（不重新生成，UID 必须稳定）。
   * - 路径未登记：生成新 UID，与现有映射冲突则重试。
   */
  register(path: string, uid?: string): UidResult<string> {
    if (!isValidUidPath(path)) {
      return {
        ok: false,
        errors: [
          error('PATH_INVALID', path, `非法 path "${path}"`, 'path 必须是项目内 POSIX 相对路径（无前导 /、无 .. 段）'),
        ],
      };
    }
    const existing = this.byPath.get(path);
    if (existing !== undefined) {
      return { ok: true, value: existing };
    }
    if (uid !== undefined) {
      if (!UID_PATTERN.test(uid)) {
        return { ok: false, errors: [error('UID_INVALID', path, `非法 uid "${uid}"`, 'uid 必须是 8 位小写十六进制')] };
      }
      if (this.byUid.has(uid)) {
        return {
          ok: false,
          errors: [error('UID_CONFLICT', path, `uid "${uid}" 已被占用`, 'UID 必须唯一，请不要复用')],
        };
      }
      this.byUid.set(uid, path);
      this.byPath.set(path, uid);
      return { ok: true, value: uid };
    }
    for (let attempt = 0; attempt < MAX_GENERATION_ATTEMPTS; attempt += 1) {
      const candidate = generateUid();
      if (!this.byUid.has(candidate)) {
        this.byUid.set(candidate, path);
        this.byPath.set(path, candidate);
        return { ok: true, value: candidate };
      }
    }
    return {
      ok: false,
      errors: [
        error(
          'UID_GENERATION_FAILED',
          path,
          `连续 ${MAX_GENERATION_ATTEMPTS} 次生成的 uid 均已被占用`,
          '8 位十六进制空间约 43 亿，正常不会发生；若发生请检查是否有外部工具在批量写 uids.json',
        ),
      ],
    };
  }

  /** 移动：uid 不变，只改 path（引用不会断）。 */
  move(uid: string, newPath: string): UidResult<UidEntry> {
    const oldPath = this.byUid.get(uid);
    if (oldPath === undefined) {
      return { ok: false, errors: [error('UID_NOT_FOUND', '', `未登记的 uid "${uid}"`)] };
    }
    if (!isValidUidPath(newPath)) {
      return {
        ok: false,
        errors: [error('PATH_INVALID', newPath, `非法 path "${newPath}"`, 'path 必须是项目内 POSIX 相对路径')],
      };
    }
    const occupant = this.byPath.get(newPath);
    if (occupant !== undefined && occupant !== uid) {
      return {
        ok: false,
        errors: [
          error('PATH_CONFLICT', newPath, `path "${newPath}" 已被 uid "${occupant}" 占用`, '目标路径必须先释放'),
        ],
      };
    }
    this.byUid.set(uid, newPath);
    this.byPath.delete(oldPath);
    this.byPath.set(newPath, uid);
    return { ok: true, value: { uid, path: newPath } };
  }

  /** 删除一条映射。 */
  remove(uid: string): UidResult<UidEntry> {
    const path = this.byUid.get(uid);
    if (path === undefined) {
      return { ok: false, errors: [error('UID_NOT_FOUND', '', `未登记的 uid "${uid}"`)] };
    }
    this.byUid.delete(uid);
    this.byPath.delete(path);
    return { ok: true, value: { uid, path } };
  }

  /**
   * 孤儿检测。
   *
   * @param existingPaths 磁盘上实际存在的项目文件路径（由调用方遍历得到）。
   * @returns `unregistered`（磁盘有但未登记）与 `missing`（登记了但文件不存在）。
   */
  detectOrphans(existingPaths: readonly string[]): OrphanReport {
    const existing = new Set(existingPaths);
    const registered = new Set(this.byPath.keys());
    return {
      unregistered: [...existing].filter((path) => !registered.has(path)).sort(),
      missing: [...registered].filter((path) => !existing.has(path)).sort(),
    };
  }

  /** 导出为文档形态（entries 按 uid 升序）。 */
  toDocument(): UidTableDocument {
    return { version: UID_TABLE_VERSION, entries: this.list() };
  }

  /**
   * 序列化为规范化 JSON。
   *
   * @param schema 应传 `uids.schema.json`（保证 key 顺序来自 Schema 声明顺序）；
   *               省略时退化为字典序 key 顺序，仍然是确定性的。
   */
  toJson(schema?: JsonSchemaNode, options: CanonicalOptions = {}): string {
    return canonicalStringify(this.toDocument(), schema, options);
  }

  /** 写盘（`.vento/uids.json`）。失败返回 `IO_ERROR`，不抛异常。 */
  async save(filePath: string, schema?: JsonSchemaNode, options: CanonicalOptions = {}): Promise<UidResult<void>> {
    try {
      await writeFile(filePath, this.toJson(schema, options), 'utf8');
      return { ok: true, value: undefined };
    } catch (cause) {
      return {
        ok: false,
        errors: [
          error('IO_ERROR', filePath, `写入 UID 映射表失败：${cause instanceof Error ? cause.message : String(cause)}`),
        ],
      };
    }
  }
}
