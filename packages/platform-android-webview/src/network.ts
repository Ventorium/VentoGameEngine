/**
 * Android WebView 网络实现（NetworkPlatform）。
 *
 * 注入式 HTTP 请求（类 HTTP 请求约定；适配器不访问任何宿主全局 HTTP 方法）：
 * - 优先 `page.httpRequest(url, init)`（真实容器由页面胶水层包装 WebView 页面的
 *   HTTP 能力或原生异步 HTTP）；
 * - 回退 `bridge.request(url, init)`（原生桥 HTTP，与前者同一约定）；
 * - 两者都缺失：能力如实为 `false`，`request` 抛 `CAPABILITY_UNAVAILABLE`。
 *
 * 语义：
 * - HTTP 非 2xx 仍 resolve 为 `ResponseLike`（`ok: false`）；
 * - 传输失败 / 超时 / 中止统一 reject `INTERNAL`（core 暂无网络错误码），
 *   `details.reason` 区分 `timeout` / `aborted` / `request_failed`，保留 `cause`；
 * - `timeoutMs` 原样透传给注入实现（适配器不使用宿主计时器）；
 * - Android WebView 不支持小游戏分包，可选方法 `loadPackage` / `preDownloadPackage`
 *   保持未定义，不伪造能力。
 */

import { EngineError } from '@ventogame/core';

import type { NetworkPlatform, RequestOptions, ResponseLike } from '@ventogame/platform';

import {
  capabilityUnavailable,
  describeValue,
  errorMessage,
  invalidArgument,
  isArrayBufferLike,
  isArrayBufferViewLike,
  isRecord,
  readFiniteNumber,
  utf8Decode,
  utf8Encode,
  wrapRuntimeError,
} from './internal';

import type {
  AndroidWebViewBridgeLike,
  AndroidWebViewHttpHeadersLike,
  AndroidWebViewHttpInitLike,
  AndroidWebViewHttpRequestLike,
  AndroidWebViewHttpResponseLike,
  AndroidWebViewPageLike,
  AndroidWebViewRuntime,
} from './runtime';

const ALLOWED_METHODS: readonly string[] = ['GET', 'POST', 'PUT', 'DELETE'];

interface HttpSource {
  readonly name: string;
  readonly owner: AndroidWebViewPageLike | AndroidWebViewBridgeLike;
  readonly fn: AndroidWebViewHttpRequestLike;
}

function normalizeHeaders(headers: unknown): Readonly<Record<string, string>> {
  const out: Record<string, string> = {};
  if (headers === undefined || headers === null || !isRecord(headers)) return out;
  const candidate = headers as Record<string, unknown> & AndroidWebViewHttpHeadersLike;
  if (typeof candidate.forEach === 'function') {
    candidate.forEach((value, key) => {
      out[String(key).toLowerCase()] = String(value);
    });
    return out;
  }
  if (typeof candidate.entries === 'function') {
    for (const [key, value] of candidate.entries()) {
      out[String(key).toLowerCase()] = String(value);
    }
    return out;
  }
  for (const [key, value] of Object.entries(candidate)) {
    if (typeof value === 'string') out[key.toLowerCase()] = value;
  }
  return out;
}

function responseError(operation: string, url: string, err: unknown): EngineError {
  if (err instanceof EngineError) return err;
  return new EngineError('INTERNAL', `android webview network response ${operation} failed: ${errorMessage(err)}`, {
    cause: err,
    details: { url, operation },
    hint: '响应正文读取失败；检查注入 HTTP 实现返回的 text / arrayBuffer / json 方法',
  });
}

function normalizeResponse(raw: unknown, url: string): ResponseLike {
  if (!isRecord(raw)) {
    throw new EngineError('INTERNAL', 'android webview http request did not return a response object', {
      details: { url, received: describeValue(raw) },
      hint: '注入的 HTTP 方法应返回 { status, ok?, headers?, text(), arrayBuffer(), json?() } 对象',
    });
  }
  const response = raw as AndroidWebViewHttpResponseLike & Record<string, unknown>;
  const status = readFiniteNumber(response.status) ?? 0;
  const ok = typeof response.ok === 'boolean' ? response.ok : status >= 200 && status < 300;
  const headers = normalizeHeaders(response.headers);

  const arrayBufferFn = typeof response.arrayBuffer === 'function' ? response.arrayBuffer : null;
  const textFn = typeof response.text === 'function' ? response.text : null;
  const jsonFn = typeof response.json === 'function' ? response.json : null;
  if (arrayBufferFn === null && textFn === null) {
    throw new EngineError('INTERNAL', 'android webview http response provides neither text() nor arrayBuffer()', {
      details: { url },
      hint: '响应对象至少需要提供 text() 或 arrayBuffer() 之一',
    });
  }

  const readArrayBuffer = async (): Promise<ArrayBuffer> => {
    if (arrayBufferFn === null) return utf8Encode(await readText());
    let value: unknown;
    try {
      value = await arrayBufferFn.call(response);
    } catch (err) {
      throw responseError('arrayBuffer()', url, err);
    }
    if (isArrayBufferLike(value)) return value;
    if (isArrayBufferViewLike(value)) {
      const copy = new Uint8Array(value.byteLength);
      copy.set(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
      return copy.buffer;
    }
    throw new EngineError('INTERNAL', 'android webview http response.arrayBuffer() did not return an ArrayBuffer', {
      details: { url, received: describeValue(value) },
      hint: 'arrayBuffer() 必须返回 ArrayBuffer 或 ArrayBufferView',
    });
  };

  const readText = async (): Promise<string> => {
    if (textFn === null) {
      const buffer = await readArrayBuffer();
      return utf8Decode(new Uint8Array(buffer));
    }
    let value: unknown;
    try {
      value = await textFn.call(response);
    } catch (err) {
      throw responseError('text()', url, err);
    }
    if (typeof value !== 'string') {
      throw new EngineError('INTERNAL', 'android webview http response.text() did not return a string', {
        details: { url, received: describeValue(value) },
        hint: 'text() 必须返回字符串',
      });
    }
    return value;
  };

  return {
    status,
    ok,
    headers,
    arrayBuffer: readArrayBuffer,
    text: readText,
    json: async () => {
      if (jsonFn !== null) {
        try {
          return await jsonFn.call(response);
        } catch (err) {
          throw responseError('json()', url, err);
        }
      }
      try {
        return JSON.parse(await readText()) as unknown;
      } catch (err) {
        throw responseError('json()', url, err);
      }
    },
  };
}

function classifyNetworkError(err: unknown): 'timeout' | 'aborted' | 'request_failed' {
  const name = err instanceof Error ? err.name : isRecord(err) && typeof err.name === 'string' ? err.name : '';
  const lower = `${name} ${errorMessage(err)}`.toLowerCase();
  if (name === 'TimeoutError' || lower.includes('timeout') || lower.includes('timed out')) return 'timeout';
  if (name === 'AbortError' || lower.includes('abort')) return 'aborted';
  return 'request_failed';
}

function mapRequestError(
  url: string,
  err: unknown,
  sourceName: string,
  timeoutMs: number | undefined,
): EngineError {
  if (err instanceof EngineError) return err;
  const reason = classifyNetworkError(err);
  const hint =
    reason === 'timeout'
      ? '检查网络连接，或增大 timeoutMs；注入的 HTTP 实现必须按 init.timeoutMs 中止请求（适配器不使用宿主计时器）'
      : reason === 'aborted'
        ? '请求被注入 HTTP 实现中止（例如页面生命周期切换或调用方取消）'
        : '检查网络连接、URL 与目标服务端配置（含 CORS / 证书策略）';
  return new EngineError('INTERNAL', `android webview network request failed: ${errorMessage(err)}`, {
    cause: err,
    details: {
      url,
      reason,
      source: sourceName,
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    },
    hint,
  });
}

export class AndroidWebViewNetworkPlatform implements NetworkPlatform {
  private readonly source: HttpSource | null;

  constructor(runtime: AndroidWebViewRuntime) {
    const page = runtime.page ?? null;
    const bridge = runtime.bridge ?? null;
    if (page !== null && typeof page.httpRequest === 'function') {
      this.source = { name: 'page.httpRequest', owner: page, fn: page.httpRequest };
    } else if (bridge !== null && typeof bridge.request === 'function') {
      this.source = { name: 'bridge.request', owner: bridge, fn: bridge.request };
    } else {
      this.source = null;
    }
  }

  /** 是否存在可用的注入 HTTP 方法。 */
  get available(): boolean {
    return this.source !== null;
  }

  async request(options: RequestOptions): Promise<ResponseLike> {
    const source = this.source;
    if (source === null) {
      throw capabilityUnavailable(
        'network',
        'android webview runtime does not provide page.httpRequest or bridge.request',
        '注入提供 page.httpRequest（页面 HTTP 胶水）或 bridge.request（原生 HTTP 桥）的 AndroidWebViewRuntime',
      );
    }
    if (!isRecord(options)) {
      throw invalidArgument('network request options must be an object', {
        path: 'options',
        received: describeValue(options),
      });
    }
    const url = options.url;
    if (typeof url !== 'string' || url.length === 0) {
      throw invalidArgument('request url must be a non-empty string', {
        path: 'options.url',
        received: describeValue(url),
      });
    }
    const method = options.method ?? 'GET';
    if (typeof method !== 'string' || !ALLOWED_METHODS.includes(method)) {
      throw invalidArgument(`request method must be one of ${ALLOWED_METHODS.join(' / ')}`, {
        path: 'options.method',
        received: describeValue(method),
      });
    }
    const timeoutMs = options.timeoutMs;
    if (
      timeoutMs !== undefined &&
      (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0)
    ) {
      throw invalidArgument('timeoutMs must be a positive finite number', {
        path: 'options.timeoutMs',
        received: describeValue(timeoutMs),
      });
    }
    const headers: Record<string, string> = {};
    if (options.headers !== undefined) {
      if (!isRecord(options.headers)) {
        throw invalidArgument('request headers must be an object', {
          path: 'options.headers',
          received: describeValue(options.headers),
        });
      }
      for (const [key, value] of Object.entries(options.headers)) {
        if (typeof value !== 'string') {
          throw invalidArgument(`request header "${key}" must be a string`, {
            path: `options.headers.${key}`,
            received: describeValue(value),
          });
        }
        headers[key] = value;
      }
    }
    const body = options.body;
    if (body !== undefined && typeof body !== 'string' && !isArrayBufferLike(body)) {
      throw invalidArgument('request body must be a string or ArrayBuffer', {
        path: 'options.body',
        received: describeValue(body),
      });
    }

    const init: AndroidWebViewHttpInitLike = {
      method,
      headers,
      ...(body === undefined ? {} : { body }),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    };

    let raw: unknown;
    try {
      raw = await source.fn.call(source.owner, url, init);
    } catch (err) {
      throw mapRequestError(url, err, source.name, timeoutMs);
    }
    try {
      return normalizeResponse(raw, url);
    } catch (err) {
      if (err instanceof EngineError) throw err;
      throw wrapRuntimeError('http response mapping', err, { url, source: source.name });
    }
  }
}
