/**
 * 资源包 manifest 的校验、规范化、序列化与比较。
 *
 * 校验是纯函数、无副作用：任何非法字段都会拒绝整个 manifest（不会"跳过校验"或尽力加载）。
 */

import type { PackFileEntry, PackManifest } from '@ventogame/platform-services';

import { packFilePathIssue, isValidPackId } from './path';
import { parseChecksum } from './sha256';

/** manifest 校验失败原因。 */
export type PackManifestIssueCode =
  | 'invalid-json'
  | 'not-object'
  | 'pack-id-invalid'
  | 'pack-id-mismatch'
  | 'engine-version-invalid'
  | 'asset-version-invalid'
  | 'files-invalid'
  | 'file-entry-invalid'
  | 'file-path-invalid'
  | 'file-path-duplicate'
  | 'file-size-invalid'
  | 'file-checksum-invalid'
  | 'total-size-overflow';

/** manifest 校验问题详情。 */
export interface PackManifestIssue {
  readonly code: PackManifestIssueCode;
  readonly message: string;
  readonly path?: string;
  readonly index?: number;
}

/** manifest 校验结果（判别联合）。 */
export type PackManifestValidation =
  | { readonly ok: true; readonly manifest: PackManifest }
  | { readonly ok: false; readonly issue: PackManifestIssue };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function fail(issue: PackManifestIssue): PackManifestValidation {
  return { ok: false, issue };
}

/**
 * 校验未知输入是否符合 `PackManifest` 结构。
 *
 * - 只读取已知字段并复制规范化结果（忽略额外字段）；
 * - `expectedPackId` 提供时要求 `manifest.packId` 完全一致；
 * - 文件路径必须合法且不重复，`sizeBytes` 必须为非负安全整数，
 *   `checksum` 必须为规范 `sha256:<64 位小写 hex>`；
 * - 总大小不得溢出安全整数。
 */
export function validatePackManifest(
  input: unknown,
  expectedPackId?: string,
): PackManifestValidation {
  if (!isRecord(input)) {
    return fail({ code: 'not-object', message: 'Pack manifest must be a JSON object' });
  }

  const packId = input['packId'];
  if (typeof packId !== 'string' || !isValidPackId(packId)) {
    return fail({
      code: 'pack-id-invalid',
      message: 'Pack manifest packId must be a non-empty safe path segment',
    });
  }
  if (expectedPackId !== undefined && packId !== expectedPackId) {
    return fail({
      code: 'pack-id-mismatch',
      message: `Pack manifest packId "${packId}" does not match requested pack "${expectedPackId}"`,
    });
  }

  const engineVersion = input['engineVersion'];
  if (!isNonEmptyString(engineVersion)) {
    return fail({
      code: 'engine-version-invalid',
      message: 'Pack manifest engineVersion must be a non-empty string',
    });
  }

  const assetVersion = input['assetVersion'];
  if (!isNonEmptyString(assetVersion)) {
    return fail({
      code: 'asset-version-invalid',
      message: 'Pack manifest assetVersion must be a non-empty string',
    });
  }

  const rawFiles = input['files'];
  if (!Array.isArray(rawFiles)) {
    return fail({
      code: 'files-invalid',
      message: 'Pack manifest files must be an array',
    });
  }

  const files: PackFileEntry[] = [];
  const seenPaths = new Set<string>();
  let totalSize = 0;

  for (let index = 0; index < rawFiles.length; index += 1) {
    const rawEntry: unknown = rawFiles[index];
    if (!isRecord(rawEntry)) {
      return fail({
        code: 'file-entry-invalid',
        index,
        message: 'Pack manifest file entry must be an object',
      });
    }

    const path = rawEntry['path'];
    if (typeof path !== 'string') {
      return fail({
        code: 'file-path-invalid',
        index,
        message: 'Pack manifest file path must be a string',
      });
    }
    const pathIssue = packFilePathIssue(path);
    if (pathIssue !== null) {
      return fail({
        code: 'file-path-invalid',
        index,
        path,
        message: `Pack manifest file path is invalid (${pathIssue})`,
      });
    }
    if (seenPaths.has(path)) {
      return fail({
        code: 'file-path-duplicate',
        index,
        path,
        message: `Pack manifest contains duplicate file path: ${path}`,
      });
    }
    seenPaths.add(path);

    const sizeBytes = rawEntry['sizeBytes'];
    if (typeof sizeBytes !== 'number' || !Number.isSafeInteger(sizeBytes) || sizeBytes < 0) {
      return fail({
        code: 'file-size-invalid',
        index,
        path,
        message: 'Pack manifest file sizeBytes must be a non-negative safe integer',
      });
    }

    const checksum = rawEntry['checksum'];
    if (typeof checksum !== 'string' || parseChecksum(checksum) === null) {
      return fail({
        code: 'file-checksum-invalid',
        index,
        path,
        message: 'Pack manifest file checksum must match "sha256:<64 lowercase hex>"',
      });
    }

    if (!Number.isSafeInteger(totalSize + sizeBytes)) {
      return fail({
        code: 'total-size-overflow',
        index,
        path,
        message: 'Pack manifest total size exceeds safe integer range',
      });
    }
    totalSize += sizeBytes;

    files.push({ path, sizeBytes, checksum });
  }

  return {
    ok: true,
    manifest: {
      packId,
      engineVersion,
      assetVersion,
      files,
    },
  };
}

/** 解析 manifest JSON 文本并校验。 */
export function parsePackManifest(
  jsonText: string,
  expectedPackId?: string,
): PackManifestValidation {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText) as unknown;
  } catch (error) {
    return fail({
      code: 'invalid-json',
      message: `Pack manifest is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    });
  }
  return validatePackManifest(parsed, expectedPackId);
}

/** 规范化序列化 manifest（固定字段顺序与换行，便于落盘与比较）。 */
export function serializePackManifest(manifest: PackManifest): string {
  return JSON.stringify({
    packId: manifest.packId,
    engineVersion: manifest.engineVersion,
    assetVersion: manifest.assetVersion,
    files: manifest.files.map((file) => ({
      path: file.path,
      sizeBytes: file.sizeBytes,
      checksum: file.checksum,
    })),
  });
}

/** 资源包文件载荷总字节数（manifest 声明的 `sizeBytes` 之和；调用方应传入已校验 manifest）。 */
export function packPayloadBytes(manifest: PackManifest): number {
  let total = 0;
  for (const file of manifest.files) total += file.sizeBytes;
  return total;
}

/**
 * 比较两个 manifest 是否语义一致（`packId` / 版本 / 文件集合的 path、size、checksum）。
 *
 * 忽略文件数组顺序（按 path 排序后逐项比较）。
 */
export function packManifestsEqual(left: PackManifest, right: PackManifest): boolean {
  if (
    left.packId !== right.packId ||
    left.engineVersion !== right.engineVersion ||
    left.assetVersion !== right.assetVersion ||
    left.files.length !== right.files.length
  ) {
    return false;
  }
  const leftSorted = [...left.files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const rightSorted = [...right.files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  for (let i = 0; i < leftSorted.length; i += 1) {
    const a = leftSorted[i];
    const b = rightSorted[i];
    if (a === undefined || b === undefined) return false;
    if (a.path !== b.path || a.sizeBytes !== b.sizeBytes || a.checksum !== b.checksum) return false;
  }
  return true;
}
