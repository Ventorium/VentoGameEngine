/**
 * 基于宿主全局 `fetch` 的 `PackTransport`（结构类型访问，不引用任何 DOM 类型/标识符）。
 *
 * 不直接写裸 `fetch` 标识符，而是通过 `globalThis` 的结构化视图访问；
 * 这样源码保持 ES2022 纯逻辑，不依赖 `lib.dom`，同时浏览器 / Bun / 支持 fetch 的小游戏宿主可用。
 */

import type {
  PackTransport,
  PackTransportRequestOptions,
  PackTransportResponse,
  PackTransportResponseHeaders,
} from './transport';

/** 结构化响应头视图（仅需 `get`）。 */
export interface FetchHeadersLike {
  get(name: string): string | null;
}

/** 结构化响应视图。 */
export interface FetchResponseLike {
  readonly status: number;
  readonly headers?: FetchHeadersLike;
  arrayBuffer(): Promise<ArrayBuffer>;
}

/** 结构化请求 init。 */
export interface FetchInitLike {
  readonly headers?: Readonly<Record<string, string>>;
}

/** 结构化 fetch 函数。 */
export type FetchLike = (input: string, init?: FetchInitLike) => Promise<FetchResponseLike>;

/** `HttpPackTransport` 构造选项。 */
export interface HttpPackTransportOptions {
  /** 注入 fetch 实现（测试用 fake；缺省使用宿主全局 fetch）。 */
  readonly fetchImpl?: FetchLike;
}

function resolveGlobalFetch(): FetchLike {
  const host = globalThis as unknown as { readonly fetch?: FetchLike };
  const fn = host.fetch;
  if (typeof fn !== 'function') {
    throw new Error('Global fetch is not available in this environment');
  }
  return (input, init) => fn.call(host, input, init);
}

function parseContentLength(value: string | null): number | undefined {
  if (value === null) return undefined;
  if (!/^\d+$/.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function assertValidRange(range: PackTransportRequestOptions['range']): void {
  if (range === undefined) return;
  if (!Number.isSafeInteger(range.start) || range.start < 0) {
    throw new RangeError('Range start must be a non-negative safe integer');
  }
  if (range.end !== undefined) {
    if (!Number.isSafeInteger(range.end) || range.end < range.start) {
      throw new RangeError('Range end must be a safe integer >= start');
    }
  }
}

/**
 * HTTP 传输实现：
 * - `supportsRange = true`；
 * - 有 `range` 时发送 `Range: bytes=start-` 或 `Range: bytes=start-end`；
 * - 返回 status / body 字节 / `content-range` 与 `content-length` 头；
 * - 网络异常原样抛出，由服务层包装为 `NETWORK_FAILED`。
 */
export class HttpPackTransport implements PackTransport {
  readonly supportsRange = true;
  private readonly fetchImpl: FetchLike | undefined;

  constructor(options: HttpPackTransportOptions = {}) {
    this.fetchImpl = options.fetchImpl;
  }

  async fetch(url: string, options?: PackTransportRequestOptions): Promise<PackTransportResponse> {
    const range = options?.range;
    assertValidRange(range);

    const init: FetchInitLike | undefined =
      range === undefined
        ? undefined
        : {
            headers: {
              Range: `bytes=${range.start}-${range.end === undefined ? '' : String(range.end)}`,
            },
          };

    const fetchImpl = this.fetchImpl ?? resolveGlobalFetch();
    const response = await fetchImpl(url, init);
    if (
      typeof response !== 'object' ||
      response === null ||
      typeof response.status !== 'number' ||
      typeof response.arrayBuffer !== 'function'
    ) {
      throw new Error('Invalid HTTP response from fetch implementation');
    }

    const buffer = await response.arrayBuffer();
    const body = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);

    const contentRangeRaw = response.headers?.get('content-range') ?? null;
    const contentLengthRaw = response.headers?.get('content-length') ?? null;
    const headers: PackTransportResponseHeaders = {
      contentRange: contentRangeRaw === null ? undefined : contentRangeRaw,
      contentLength: parseContentLength(contentLengthRaw),
    };

    return { status: response.status, body, headers };
  }
}
