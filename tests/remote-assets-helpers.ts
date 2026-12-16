/**
 * remote-assets 测试共享工具：FakePackTransport、测试包 fixture。
 *
 * 证据等级：fake transport / fake storage 的纯核心单测（等级 1），不涉及真实网络、文件系统、DOM 或定时器。
 */

import type { PackFileEntry, PackManifest } from '../packages/platform-services/src/index';
import {
  defaultPackFileUrl,
  defaultPackManifestUrl,
  formatSha256Checksum,
  serializePackManifest,
  utf8Encode,
} from '../packages/remote-assets/src/index';
import type {
  PackTransport,
  PackTransportRange,
  PackTransportRequestOptions,
  PackTransportResponse,
  PackTransportResponseHeaders,
} from '../packages/remote-assets/src/index';

export const TEST_BASE_URL = 'https://cdn.example/game';
export const TEST_ENGINE_VERSION = 'engine-1.0.0';
export const TEST_ASSET_VERSION = 'asset-1.0.0';

export function bytesOf(text: string): Uint8Array {
  return utf8Encode(text);
}

export function concatBytes(...parts: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) total += part.length;
  const result = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

export interface FixtureFile {
  readonly path: string;
  readonly data: Uint8Array;
}

export interface PackFixture {
  readonly manifest: PackManifest;
  readonly manifestJson: string;
  readonly files: ReadonlyMap<string, Uint8Array>;
}

export interface PackFixtureOptions {
  readonly engineVersion?: string;
  readonly assetVersion?: string;
}

export function createPackFixture(
  packId: string,
  files: readonly FixtureFile[],
  options: PackFixtureOptions = {},
): PackFixture {
  const entries: PackFileEntry[] = files.map((file) => ({
    path: file.path,
    sizeBytes: file.data.length,
    checksum: formatSha256Checksum(file.data),
  }));
  const manifest: PackManifest = {
    packId,
    engineVersion: options.engineVersion ?? TEST_ENGINE_VERSION,
    assetVersion: options.assetVersion ?? TEST_ASSET_VERSION,
    files: entries,
  };
  const map = new Map<string, Uint8Array>();
  for (const file of files) map.set(file.path, file.data.slice());
  return {
    manifest,
    manifestJson: serializePackManifest(manifest),
    files: map,
  };
}

export interface FakeResource {
  readonly body: Uint8Array;
  /** 显式状态码；缺省：带 Range 的请求返回 206，否则 200。 */
  readonly status?: number;
  readonly headers?: PackTransportResponseHeaders;
  /** 模拟服务端忽略 Range，直接返回 200 完整 body。 */
  readonly ignoreRange?: boolean;
}

export interface FakeTransportFailure {
  readonly url?: string;
  readonly urlPrefix?: string;
  /** 仅在该 URL 的第 N 次请求失败（1-based）；缺省每次匹配都失败。 */
  readonly call?: number;
  readonly error: unknown;
}

export interface FakeTransportRequest {
  readonly url: string;
  readonly range?: PackTransportRange;
  readonly rangeHeader?: string;
  readonly call: number;
}

export interface FakePackTransportOptions {
  readonly supportsRange?: boolean;
}

/**
 * 可编程 fake transport：按 URL 映射响应，支持 Range / 忽略 Range / 错误状态 / 网络异常注入 / 请求记录。
 */
export class FakePackTransport implements PackTransport {
  supportsRange: boolean;
  readonly requests: FakeTransportRequest[] = [];
  /** 可选的按调用覆盖响应（优先于注册的资源；返回 undefined 则走默认逻辑）。 */
  responseOverride:
    | ((
        url: string,
        options: PackTransportRequestOptions | undefined,
        call: number,
      ) => PackTransportResponse | undefined)
    | undefined;
  private readonly resources = new Map<string, FakeResource>();
  private readonly failures: FakeTransportFailure[] = [];
  private readonly callCounts = new Map<string, number>();

  constructor(options: FakePackTransportOptions = {}) {
    this.supportsRange = options.supportsRange ?? true;
  }

  setResource(url: string, resource: FakeResource): void {
    this.resources.set(url, resource);
  }

  setBody(url: string, body: Uint8Array, options: Omit<FakeResource, 'body'> = {}): void {
    this.resources.set(url, { body, ...options });
  }

  removeResource(url: string): void {
    this.resources.delete(url);
  }

  injectFailure(failure: FakeTransportFailure): void {
    this.failures.push(failure);
  }

  clearFailures(): void {
    this.failures.length = 0;
  }

  clearRequests(): void {
    this.requests.length = 0;
  }

  resetCallCounts(): void {
    this.callCounts.clear();
  }

  countRequests(url: string): number {
    let count = 0;
    for (const request of this.requests) if (request.url === url) count += 1;
    return count;
  }

  async fetch(url: string, options?: PackTransportRequestOptions): Promise<PackTransportResponse> {
    const call = (this.callCounts.get(url) ?? 0) + 1;
    this.callCounts.set(url, call);
    const range = options?.range;
    const rangeHeader =
      range === undefined
        ? undefined
        : `bytes=${range.start}-${range.end === undefined ? '' : String(range.end)}`;
    this.requests.push({ url, ...(range !== undefined ? { range } : {}), ...(rangeHeader !== undefined ? { rangeHeader } : {}), call });

    for (const failure of this.failures) {
      if (failure.url !== undefined && failure.url !== url) continue;
      if (failure.urlPrefix !== undefined && !url.startsWith(failure.urlPrefix)) continue;
      if (failure.call !== undefined && failure.call !== call) continue;
      throw failure.error;
    }

    if (this.responseOverride !== undefined) {
      const overridden = this.responseOverride(url, options, call);
      if (overridden !== undefined) return overridden;
    }

    const resource = this.resources.get(url);
    if (resource === undefined) {
      return { status: 404, body: new Uint8Array(0) };
    }

    if (range !== undefined && this.supportsRange && resource.ignoreRange !== true) {
      const total = resource.body.length;
      if (range.start >= total) {
        return {
          status: 416,
          body: new Uint8Array(0),
          headers: { contentRange: `bytes */${total}` },
        };
      }
      const end = Math.min(range.end ?? total - 1, total - 1);
      if (end < range.start) {
        return {
          status: 416,
          body: new Uint8Array(0),
          headers: { contentRange: `bytes */${total}` },
        };
      }
      const body = resource.body.slice(range.start, end + 1);
      const headers: PackTransportResponseHeaders = {
        ...resource.headers,
        contentRange: resource.headers?.contentRange ?? `bytes ${range.start}-${end}/${total}`,
        contentLength: resource.headers?.contentLength ?? body.length,
      };
      return { status: resource.status ?? 206, body, headers };
    }

    const body = resource.body.slice();
    const headers: PackTransportResponseHeaders = {
      ...resource.headers,
      contentLength: resource.headers?.contentLength ?? body.length,
    };
    return { status: resource.status ?? 200, body, headers };
  }
}

/** 将 fixture 的 manifest 与文件按默认 URL 约定注册到 fake transport。 */
export function registerPack(
  transport: FakePackTransport,
  fixture: PackFixture,
  options: { readonly baseUrl?: string; readonly manifestJson?: string } = {},
): void {
  const baseUrl = options.baseUrl ?? TEST_BASE_URL;
  const packId = fixture.manifest.packId;
  transport.setBody(
    defaultPackManifestUrl(baseUrl, packId),
    bytesOf(options.manifestJson ?? fixture.manifestJson),
  );
  for (const [path, data] of fixture.files) {
    transport.setBody(defaultPackFileUrl(baseUrl, packId, path), data);
  }
}
