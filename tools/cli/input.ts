/**
 * CLI 的 JSON 输入解析（`--spec` / `--props` / `--patch`）。
 *
 * 输入来源三选一：
 * - `-`：从 stdin 读（便于管道 / heredoc，无交互）；
 * - 以 `{` 或 `[` 开头：内联 JSON 字面量；
 * - 其他：当作文件路径读（`--project` 相对项目根解析，否则相对 cwd）。
 *
 * 硬约束：一律走 `parseJsonStrict`（拒绝重复 key、报行列号），禁止裸 `JSON.parse`。
 * 解析失败是**用法错误**（退出码 2），用 `UsageError` 承载。
 */

import { readFile } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';

import { parseJsonStrict, type JsonPatchOp } from '../../packages/agent-sdk/src/index';

import { UsageError } from './errors';

/** 读取 JSON 输入的来源描述（用于错误信息）。 */
export interface JsonInputSource {
  readonly flag: string;
  /** 项目根（用于把相对文件路径解析到项目内）；缺省用 cwd。 */
  readonly projectRoot?: string;
}

/** 读取并严格解析一个 JSON 值。 */
export async function readJsonInput(raw: string, source: JsonInputSource): Promise<unknown> {
  const text = await readInputText(raw, source);
  const parsed = parseJsonStrict(text);
  if (!parsed.ok) {
    const detail = parsed.errors[0];
    const where = detail === undefined ? '' : `（${detail.line}:${detail.column} ${detail.message}）`;
    throw new UsageError(
      `${source.flag} 不是合法 JSON${where}`,
      `用 - 从 stdin 读、直接内联 JSON，或指向一个 UTF-8 JSON 文件；重复 key 也会被拒绝`,
    );
  }
  return parsed.value;
}

/** 读取并严格解析一个必须是普通对象的 JSON 值。 */
export async function readJsonObject(raw: string, source: JsonInputSource): Promise<Record<string, unknown>> {
  const value = await readJsonInput(raw, source);
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new UsageError(`${source.flag} 必须是 JSON 对象`, `收到的是 ${Array.isArray(value) ? '数组' : value === null ? 'null' : typeof value}`);
  }
  return value as Record<string, unknown>;
}

/** 读取并严格解析一个必须是 JSON Patch 数组的值。 */
export async function readJsonPatch(raw: string, source: JsonInputSource): Promise<readonly JsonPatchOp[]> {
  const value = await readJsonInput(raw, source);
  if (!Array.isArray(value)) {
    throw new UsageError(`${source.flag} 必须是 JSON Patch 操作数组`, `例如 [{"op":"replace","path":"/name","value":"新名字"}]`);
  }
  const ops: JsonPatchOp[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const item = value[index];
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      throw new UsageError(`${source.flag}[${index}] 必须是对象`, 'JSON Patch 的每个 op 都是对象');
    }
    if (typeof item['op'] !== 'string') {
      throw new UsageError(`${source.flag}[${index}] 缺少字符串字段 "op"`, 'op 取 add / remove / replace / move / copy / test');
    }
    if (typeof item['path'] !== 'string') {
      throw new UsageError(`${source.flag}[${index}] 缺少字符串字段 "path"`, 'path 是 RFC 6901 JSON Pointer');
    }
    ops.push(item as unknown as JsonPatchOp);
  }
  return ops;
}

async function readInputText(raw: string, source: JsonInputSource): Promise<string> {
  if (raw === '-') {
    return readStdin();
  }
  const trimmed = raw.trimStart();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    return raw;
  }
  const file = isAbsolute(raw) ? raw : resolve(source.projectRoot ?? process.cwd(), raw);
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new UsageError(
      `读取 ${source.flag} 文件失败：${raw}`,
      `确认路径存在且可读（按 ${source.projectRoot === undefined ? '当前目录' : '项目根'} 解析）；原始错误：${reason}`,
    );
  }
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}
