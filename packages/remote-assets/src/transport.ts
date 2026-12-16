/**
 * 资源包传输抽象（无 DOM / 无平台依赖）。
 */

/** 字节区间（含首尾，`end` 缺省表示到资源末尾）。 */
export interface PackTransportRange {
  readonly start: number;
  readonly end?: number;
}

/** 单次传输请求选项。 */
export interface PackTransportRequestOptions {
  readonly range?: PackTransportRange;
}

/** 响应头（结构化的常见字段 + 允许额外小写头）。 */
export interface PackTransportResponseHeaders {
  /** 形如 `bytes 0-3/10` 的 Content-Range。 */
  readonly contentRange?: string;
  /** Content-Length（字节）。 */
  readonly contentLength?: number;
  readonly [key: string]: string | number | undefined;
}

/** 传输响应。 */
export interface PackTransportResponse {
  readonly status: number;
  readonly body: Uint8Array;
  readonly headers?: PackTransportResponseHeaders;
}

/**
 * 资源包传输接口。
 *
 * `supportsRange` 为 `true` 时客户端会对文件发起带 `Range` 的分块请求，
 * 并在响应 206 时续传；为 `false` 时只能整文件请求（能力如实反映到 `caps.resume`）。
 */
export interface PackTransport {
  readonly supportsRange: boolean;
  fetch(url: string, options?: PackTransportRequestOptions): Promise<PackTransportResponse>;
}
