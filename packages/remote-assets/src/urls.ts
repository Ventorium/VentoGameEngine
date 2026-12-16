/**
 * 资源包 URL 约定与默认构造。
 *
 * 与 `asset-compiler` 输出布局对齐：
 * - manifest：`${baseUrl}/packs/${encodeURIComponent(packId)}/manifest.json`
 * - 文件：`${baseUrl}/packs/${encodeURIComponent(packId)}/<逐段 encodeURIComponent(path)>`
 *
 * 例如 `baseUrl = "https://cdn.example/game"`、`packId = "chapter-1"`、
 * `path = "files/player 1.png"` →
 * `https://cdn.example/game/packs/chapter-1/files/player%201.png`。
 */

import { encodePackFilePath, isValidPackId } from './path';

/** 默认 Storage Budget 配额：200 MiB（仅默认配置值，不代表任何平台实测配额；平台适配器应按真实配额覆盖）。 */
export const DEFAULT_STORAGE_BUDGET_BYTES = 200 * 1024 * 1024;

/** 默认 Range 分块大小：64 KiB。 */
export const DEFAULT_RANGE_CHUNK_BYTES = 64 * 1024;

/** 已安装包路径前缀（存储内）。 */
export const PACKS_STORAGE_PREFIX = 'packs/';

/** 已安装前导校验名。 */
const MANIFEST_FILE_NAME = 'manifest.json';

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '');
}

function assertPackIdForUrl(packId: string): void {
  if (!isValidPackId(packId)) {
    throw new RangeError(`Invalid packId: ${String(packId)}`);
  }
}

/** 默认 manifest URL。 */
export function defaultPackManifestUrl(baseUrl: string, packId: string): string {
  assertPackIdForUrl(packId);
  return `${normalizeBaseUrl(baseUrl)}/packs/${encodeURIComponent(packId)}/${MANIFEST_FILE_NAME}`;
}

/** 默认包文件 URL（逐段编码，保留 `/`）。 */
export function defaultPackFileUrl(baseUrl: string, packId: string, path: string): string {
  assertPackIdForUrl(packId);
  return `${normalizeBaseUrl(baseUrl)}/packs/${encodeURIComponent(packId)}/${encodePackFilePath(path)}`;
}

/** 存储内已安装包前缀：`packs/<packId>/`。 */
export function packInstalledPrefix(packId: string): string {
  return `${PACKS_STORAGE_PREFIX}${packId}/`;
}

/** 存储内 staging 前缀：`packs/<packId>/.incoming/`。 */
export function packIncomingPrefix(packId: string): string {
  return `${packInstalledPrefix(packId)}.incoming/`;
}
