/**
 * WeChat 网络实现（NetworkPlatform）。
 *
 * 映射镜像核实的 `request` 与 `loadSubpackage`：
 * - `request` 为回调风格 + 返回 `RequestTask`（支持 `abort()`）；请求统一使用
 *   `responseType: 'arraybuffer'`，适配器内部用纯 JS UTF-8 编解码提供
 *   `ResponseLike.arrayBuffer()/text()/json()`，不依赖宿主 UTF-8 编解码全局；
 * - HTTP 非 2xx 返回带 `ok: false` 的 `ResponseLike`（不拒绝）；传输失败 / 超时 / 中止
 *   映射为 `INTERNAL`（core 暂无网络错误码），保留 cause、errMsg、errno 与 reason；
 * - `timeoutMs` 直接透传 `request` 的 `timeout`（基础库 ≥ 2.10.0；不使用宿主计时器）；
 * - `loadPackage` 映射 `loadSubpackage`（下载并执行）；镜像 API 页说明普通分包
 *   预下载尚不支持（`preDownloadSubpackage` 仅 workers），因此**不实现**
 *   `preDownloadPackage`（保留为未定义，可选方法语义）。
 */

import { EngineError } from '@ventogame/core';

import type {
  NetworkPlatform,
  Progress,
  RequestOptions,
  ResponseLike,
} from '@ventogame/platform';

import {
  capabilityUnavailable,
  errorMessage,
  invalidArgument,
  isArrayBufferLike,
  isArrayBufferViewLike,
  isPromiseLike,
  isRecord,
  describeValue,
  readFiniteNumber,
  readNonNegativeNumber,
  utf8Decode,
  utf8Encode,
  wrapRuntimeError,
} from './internal';

import type {
  WeChatLoadSubpackageOptionsLike,
  WeChatLoadSubpackageTaskLike,
  WeChatRequestOptionsLike,
  WeChatRuntime,
} from './runtime';

const ALLOWED_METHODS: readonly string[] = ['GET', 'POST', 'PUT', 'DELETE'];

function normalizeHeaders(headers: unknown): Readonly<Record<string, string>> {
  const out: Record<string, string> = {};
  if (headers === undefined || headers === null || !isRecord(headers)) return out;
  const candidate = headers as Record<string, unknown> & {
    forEach?: (cb: (value: unknown, key: unknown) => void) => void;
    entries?: () => Iterable<[unknown, unknown]>;
  };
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

function dataToResponseLike(raw: unknown): ResponseLike {
  if (!isRecord(raw)) {
    throw new EngineError('INTERNAL', 'wechat request success result must be an object', {
      details: { received: describeValue(raw) },
      hint: 'request success 回调应返回 { data, statusCode, header }',
    });
  }
  const status = readFiniteNumber(raw.statusCode) ?? readFiniteNumber(raw.status) ?? 0;
  const ok = typeof raw.ok === 'boolean' ? raw.ok : status >= 200 && status < 300;
  const headers = normalizeHeaders(raw.header ?? raw.headers);

  const existingText = raw.text;
  const existingArrayBuffer = raw.arrayBuffer;
  if (typeof existingText === 'function' && typeof existingArrayBuffer === 'function') {
    const existingJson = raw.json;
    const textFn = existingText as () => Promise<string>;
    const bufferFn = existingArrayBuffer as () => Promise<ArrayBuffer>;
    return {
      status,
      ok,
      headers,
      arrayBuffer: () => Promise.resolve(bufferFn.call(raw)),
      text: () => Promise.resolve(textFn.call(raw)),
      json:
        typeof existingJson === 'function'
          ? () => Promise.resolve((existingJson as () => Promise<unknown>).call(raw))
          : async () => JSON.parse(await textFn.call(raw)) as unknown,
    };
  }

  const data = raw.data;
  if (isArrayBufferLike(data)) {
    const bytes = new Uint8Array(data);
    const decodeText = (): string => utf8Decode(bytes);
    return {
      status,
      ok,
      headers,
      arrayBuffer: () => Promise.resolve(data),
      text: () => Promise.resolve(decodeText()),
      json: async () => JSON.parse(decodeText()) as unknown,
    };
  }
  if (isArrayBufferViewLike(data)) {
    const copy = new Uint8Array(data.byteLength);
    copy.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    const buffer = copy.buffer;
    const bytes = new Uint8Array(buffer);
    const decodeText = (): string => utf8Decode(bytes);
    return {
      status,
      ok,
      headers,
      arrayBuffer: () => Promise.resolve(buffer),
      text: () => Promise.resolve(decodeText()),
      json: async () => JSON.parse(decodeText()) as unknown,
    };
  }
  if (typeof data === 'string') {
    const responseText = data;
    return {
      status,
      ok,
      headers,
      arrayBuffer: () => Promise.resolve(utf8Encode(responseText)),
      text: () => Promise.resolve(responseText),
      json: async () => JSON.parse(responseText) as unknown,
    };
  }
  if (data === undefined || data === null) {
    return {
      status,
      ok,
      headers,
      arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
      text: () => Promise.resolve(''),
      json: async () => JSON.parse('') as unknown,
    };
  }
  // 非预期但可 JSON 化的结构（例如 fake 直接返回对象）：给出确定性的文本 / 字节表示。
  const serialized = JSON.stringify(data);
  const text = serialized === undefined ? '' : serialized;
  return {
    status,
    ok,
    headers,
    arrayBuffer: () => Promise.resolve(utf8Encode(text)),
    text: () => Promise.resolve(text),
    json: () => Promise.resolve(data as unknown),
  };
}

function mapRequestFailure(url: string, err: unknown): EngineError {
  if (err instanceof EngineError) return err;
  const record = isRecord(err) ? err : {};
  const errMsg =
    typeof record.errMsg === 'string' ? record.errMsg : errorMessage(err);
  const rawErrno = record.errno;
  const errno =
    typeof rawErrno === 'number' || typeof rawErrno === 'string' ? rawErrno : undefined;
  const lower = errMsg.toLowerCase();
  const reason = lower.includes('timeout')
    ? 'timeout'
    : lower.includes('abort')
      ? 'aborted'
      : 'request_failed';
  const hint =
    reason === 'timeout'
      ? '检查网络连接，或增大 timeoutMs（透传 request timeout；基础库 ≥ 2.10.0）'
      : reason === 'aborted'
        ? '请求被平台中止（如调用 RequestTask.abort 或页面生命周期中止）'
        : '检查网络连接、URL 与微信后台 request 合法域名配置';
  return new EngineError('INTERNAL', `wechat network request failed: ${errMsg}`, {
    cause: err,
    details: {
      url,
      reason,
      errMsg,
      ...(errno === undefined ? {} : { errno }),
    },
    hint,
  });
}

function mapLoadPackageError(name: string, err: unknown): EngineError {
  if (err instanceof EngineError) return err;
  const record = isRecord(err) ? err : {};
  const errMsg = typeof record.errMsg === 'string' ? record.errMsg : errorMessage(err);
  return new EngineError('INTERNAL', `wechat subpackage load failed (${name}): ${errMsg}`, {
    cause: err,
    details: { name, errMsg },
    hint: '检查 game.json subpackages 配置、分包名与网络状态；基础库需 ≥ 2.1.0',
  });
}

function mapProgress(res: unknown): Progress {
  if (!isRecord(res)) return { loaded: 0, total: 0 };
  const loaded = readNonNegativeNumber(res.totalBytesWritten) ?? 0;
  const total = readNonNegativeNumber(res.totalBytesExpectedToWrite) ?? 0;
  return { loaded, total };
}

export class WeChatNetworkPlatform implements NetworkPlatform {
  constructor(private readonly runtime: WeChatRuntime) {}

  async request(options: RequestOptions): Promise<ResponseLike> {
    const requestFn = this.runtime.request;
    if (typeof requestFn !== 'function') {
      throw capabilityUnavailable(
        'network',
        'wechat runtime does not provide request',
        '注入提供 request 的 WeChatRuntime（真实接入映射 request）',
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
    let header: Record<string, string> | undefined;
    if (options.headers !== undefined) {
      if (!isRecord(options.headers)) {
        throw invalidArgument('request headers must be an object', {
          path: 'options.headers',
          received: describeValue(options.headers),
        });
      }
      header = {};
      for (const [key, value] of Object.entries(options.headers)) {
        if (typeof value !== 'string') {
          throw invalidArgument(`request header "${key}" must be a string`, {
            path: `options.headers.${key}`,
            received: describeValue(value),
          });
        }
        header[key] = value;
      }
    }
    const body = options.body;
    if (
      body !== undefined &&
      typeof body !== 'string' &&
      !isArrayBufferLike(body)
    ) {
      throw invalidArgument('request body must be a string or ArrayBuffer', {
        path: 'options.body',
        received: describeValue(body),
      });
    }

    return await new Promise<ResponseLike>((resolve, reject) => {
      let settled = false;
      const settleSuccess = (res: unknown): void => {
        if (settled) return;
        settled = true;
        try {
          resolve(dataToResponseLike(res));
        } catch (err) {
          reject(wrapRuntimeError('request success mapping', err, { url }));
        }
      };
      const settleFail = (err: unknown): void => {
        if (settled) return;
        settled = true;
        reject(mapRequestFailure(url, err));
      };

      const requestOptions: WeChatRequestOptionsLike = {
        url,
        method,
        responseType: 'arraybuffer',
        success: settleSuccess,
        fail: settleFail,
        ...(header === undefined ? {} : { header }),
        ...(body === undefined ? {} : { data: body }),
        ...(timeoutMs === undefined ? {} : { timeout: timeoutMs }),
      };

      let returned: unknown;
      try {
        returned = requestFn.call(this.runtime, requestOptions);
      } catch (err) {
        settleFail(err);
        return;
      }
      if (isPromiseLike(returned)) {
        Promise.resolve(returned).then(settleSuccess, settleFail);
      }
    });
  }

  /**
   * 分包下载并执行（`loadSubpackage`，基础库 ≥ 2.1.0）。
   *
   * 不在当前切片映射 `preDownloadSubpackage`：镜像 API 页注明该接口目前仅支持
   * `packageType: "workers"` 下载 worker 分包，不能用于普通分包预下载。
   */
  async loadPackage(name: string, onProgress?: (p: Progress) => void): Promise<void> {
    const loadFn = this.runtime.loadSubpackage;
    if (typeof loadFn !== 'function') {
      throw capabilityUnavailable(
        'network.loadPackage',
        'wechat runtime does not provide loadSubpackage',
        '注入提供 loadSubpackage 的 WeChatRuntime（真实接入映射 loadSubpackage）',
        { name },
      );
    }
    if (typeof name !== 'string' || name.length === 0) {
      throw invalidArgument('subpackage name must be a non-empty string', {
        path: 'name',
        received: describeValue(name),
      });
    }
    if (onProgress !== undefined && typeof onProgress !== 'function') {
      throw invalidArgument('onProgress must be a function when provided', {
        path: 'onProgress',
        received: typeof onProgress,
      });
    }

    return await new Promise<void>((resolve, reject) => {
      let settled = false;
      const settleSuccess = (): void => {
        if (settled) return;
        settled = true;
        resolve();
      };
      const settleFail = (err: unknown): void => {
        if (settled) return;
        settled = true;
        reject(mapLoadPackageError(name, err));
      };

      const options: WeChatLoadSubpackageOptionsLike = {
        name,
        success: settleSuccess,
        fail: settleFail,
      };

      let task: unknown;
      try {
        task = loadFn.call(this.runtime, options);
      } catch (err) {
        settleFail(err);
        return;
      }

      if (onProgress !== undefined && isRecord(task)) {
        const loadTask = task as WeChatLoadSubpackageTaskLike;
        if (typeof loadTask.onProgressUpdate === 'function') {
          try {
            loadTask.onProgressUpdate((res) => {
              if (settled) return;
              onProgress(mapProgress(res));
            });
          } catch (err) {
            settleFail(err);
          }
        }
      }
    });
  }
}
