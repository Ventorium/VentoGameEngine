/**
 * Local "CDN" file server for the remote-assets HTTP + real-filesystem spike.
 *
 * Serves a compiled asset output directory (manifest.json + packs/<packId>/...) over
 * real HTTP on 127.0.0.1:<random port> via Bun.serve. Implements single-range
 * `Range: bytes=...` -> 206 with `Content-Range` / `Content-Length`, full 200,
 * 416 with `Content-Range: bytes * /<total>`, 404 and simple fault injection for
 * deterministic network-failure / ignore-range tests. Every request is logged.
 *
 * Evidence level: local loopback HTTP only. This is NOT a remote CDN, not TLS,
 * not WeChat / Douyin MiniGame hosting and not a real device.
 */

import { readFile, stat } from 'node:fs/promises';
import { resolve, sep } from 'node:path';

export type CdnFaultMode = 'status' | 'ignore-range';

export interface CdnFault {
  /** Decoded relative path, e.g. `packs/chapter-1/maps/level-1.bin`. */
  readonly path: string;
  readonly mode: CdnFaultMode;
  /** HTTP status for `mode: 'status'` (default 500). */
  readonly status?: number;
  /** Number of matching requests to let pass before the fault triggers (default 0). */
  readonly after?: number;
  /** How many matching requests fail / are overridden (default 1). */
  readonly times?: number;
}

export interface CdnRequestLogEntry {
  readonly seq: number;
  readonly method: string;
  /** Decoded relative path (or raw pathname when decoding failed). */
  readonly path: string;
  /** Raw URL pathname (percent-encoded, as seen on the wire). */
  readonly urlPath: string;
  readonly rangeHeader: string | null;
  readonly status: number;
  readonly bytesSent: number;
  readonly contentLength: number | null;
  readonly contentRange: string | null;
  readonly fault: string | null;
}

export type ParsedHttpRange =
  | { readonly kind: 'none' }
  | { readonly kind: 'valid'; readonly start: number; readonly end: number }
  | { readonly kind: 'invalid' }
  | { readonly kind: 'unsatisfiable' };

/**
 * Parse a single HTTP byte-range header against a resource of `totalBytes` bytes.
 * Multiple ranges and malformed syntax are rejected (server maps both invalid and
 * unsatisfiable to 416, as the spike contract requires).
 */
export function parseRangeHeader(header: string | null, totalBytes: number): ParsedHttpRange {
  if (header === null) return { kind: 'none' };
  if (!Number.isSafeInteger(totalBytes) || totalBytes < 0) return { kind: 'invalid' };
  const trimmed = header.trim();
  if (trimmed.length === 0) return { kind: 'invalid' };
  if (!trimmed.toLowerCase().startsWith('bytes=')) return { kind: 'invalid' };
  const spec = trimmed.slice('bytes='.length).trim();
  if (spec.length === 0 || spec.includes(',')) return { kind: 'invalid' };
  const match = /^(\d*)-(\d*)$/.exec(spec);
  if (match === null) return { kind: 'invalid' };
  const startText = match[1] ?? '';
  const endText = match[2] ?? '';
  if (startText.length === 0 && endText.length === 0) return { kind: 'invalid' };

  if (startText.length === 0) {
    // Suffix range: `bytes=-N` (last N bytes).
    const suffix = Number(endText);
    if (!Number.isSafeInteger(suffix)) return { kind: 'invalid' };
    if (suffix <= 0) return { kind: 'invalid' };
    if (totalBytes === 0) return { kind: 'unsatisfiable' };
    const start = Math.max(0, totalBytes - suffix);
    return { kind: 'valid', start, end: totalBytes - 1 };
  }

  const start = Number(startText);
  if (!Number.isSafeInteger(start)) return { kind: 'invalid' };
  if (totalBytes === 0 || start >= totalBytes) return { kind: 'unsatisfiable' };

  let end: number;
  if (endText.length === 0) {
    end = totalBytes - 1;
  } else {
    const parsedEnd = Number(endText);
    if (!Number.isSafeInteger(parsedEnd)) return { kind: 'invalid' };
    if (parsedEnd < start) return { kind: 'invalid' };
    end = Math.min(parsedEnd, totalBytes - 1);
  }
  return { kind: 'valid', start, end };
}

interface FaultState {
  readonly fault: CdnFault;
  skipLeft: number;
  remaining: number;
}

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

type DecodedPath =
  | { readonly ok: true; readonly rel: string }
  | { readonly ok: false; readonly status: number; readonly reason: string };

function decodePackPath(pathname: string): DecodedPath {
  if (!pathname.startsWith('/')) return { ok: false, status: 400, reason: 'bad-path' };
  const rawSegments = pathname.split('/').slice(1);
  if (rawSegments.length === 0) return { ok: false, status: 400, reason: 'empty-path' };
  const segments: string[] = [];
  for (const raw of rawSegments) {
    if (raw.length === 0) return { ok: false, status: 400, reason: 'empty-segment' };
    let decoded: string;
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      return { ok: false, status: 400, reason: 'invalid-encoding' };
    }
    if (
      decoded.length === 0 ||
      decoded === '.' ||
      decoded === '..' ||
      decoded.includes('/') ||
      decoded.includes('\\') ||
      hasControlCharacter(decoded)
    ) {
      return { ok: false, status: 400, reason: 'unsafe-segment' };
    }
    segments.push(decoded);
  }
  if (segments.length < 3 || segments[0] !== 'packs') {
    return { ok: false, status: 404, reason: 'not-a-pack-path' };
  }
  return { ok: true, rel: segments.join('/') };
}

function contentTypeFor(relPath: string): string {
  return relPath.endsWith('manifest.json') || relPath.endsWith('.json')
    ? 'application/json; charset=utf-8'
    : 'application/octet-stream';
}

export class LocalCdnServer {
  private readonly rootDir: string;
  private server: ReturnType<typeof Bun.serve> | null = null;
  private portValue = 0;
  private readonly log: CdnRequestLogEntry[] = [];
  private readonly faultStates: FaultState[] = [];
  private totalRequestsValue = 0;
  private totalBytesSentValue = 0;
  private seq = 0;

  constructor(rootDir: string) {
    this.rootDir = resolve(rootDir);
  }

  attach(server: ReturnType<typeof Bun.serve>, port: number): void {
    this.server = server;
    this.portValue = port;
  }

  get hostname(): string {
    return '127.0.0.1';
  }

  get port(): number {
    return this.portValue;
  }

  get url(): string {
    return `http://127.0.0.1:${this.portValue}`;
  }

  get totalRequests(): number {
    return this.totalRequestsValue;
  }

  get totalBytesSent(): number {
    return this.totalBytesSentValue;
  }

  get requests(): readonly CdnRequestLogEntry[] {
    return this.log.slice();
  }

  injectFault(fault: CdnFault): void {
    this.faultStates.push({
      fault,
      skipLeft: Math.max(0, fault.after ?? 0),
      remaining: Math.max(1, fault.times ?? 1),
    });
  }

  clearFaults(): void {
    this.faultStates.length = 0;
  }

  stop(): void {
    if (this.server !== null) {
      try {
        this.server.stop(true);
      } finally {
        this.server = null;
      }
    }
  }

  private consumeFault(relPath: string): CdnFault | null {
    for (const state of this.faultStates) {
      if (state.remaining <= 0) continue;
      if (state.fault.path !== relPath) continue;
      if (state.skipLeft > 0) {
        state.skipLeft -= 1;
        return null;
      }
      state.remaining -= 1;
      return state.fault;
    }
    return null;
  }

  async handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const method = request.method.toUpperCase();
    const rangeHeader = request.headers.get('range') ?? null;
    const logPathDefault = url.pathname;

    const respond = (
      status: number,
      pathForLog: string,
      bodyForGet: Uint8Array | null,
      headers: Record<string, string>,
      meta: {
        readonly contentRange?: string;
        readonly contentLength?: number;
        readonly fault?: string;
      } = {},
    ): Response => {
      this.seq += 1;
      const bodyBytes = method === 'HEAD' ? 0 : (bodyForGet?.length ?? 0);
      const responseBody = method === 'HEAD' ? null : bodyForGet;
      this.totalRequestsValue += 1;
      this.totalBytesSentValue += bodyBytes;
      this.log.push({
        seq: this.seq,
        method,
        path: pathForLog,
        urlPath: url.pathname,
        rangeHeader,
        status,
        bytesSent: bodyBytes,
        contentLength: meta.contentLength ?? null,
        contentRange: meta.contentRange ?? null,
        fault: meta.fault ?? null,
      });
      return new Response(responseBody, { status, headers });
    };

    if (method !== 'GET' && method !== 'HEAD') {
      return respond(405, logPathDefault, null, { 'content-length': '0' }, { contentLength: 0 });
    }

    const decoded = decodePackPath(url.pathname);
    if (!decoded.ok) {
      const headers: Record<string, string> = { 'content-length': '0' };
      return respond(decoded.status, logPathDefault, null, headers, {
        contentLength: 0,
        fault: decoded.reason,
      });
    }
    const rel = decoded.rel;
    const absolute = resolve(this.rootDir, ...rel.split('/'));
    if (absolute !== this.rootDir && !absolute.startsWith(this.rootDir + sep)) {
      return respond(400, rel, null, { 'content-length': '0' }, {
        contentLength: 0,
        fault: 'path-escape',
      });
    }

    let fileInfo;
    try {
      fileInfo = await stat(absolute);
    } catch {
      return respond(404, rel, null, { 'content-length': '0' }, {
        contentLength: 0,
        fault: 'not-found',
      });
    }
    if (!fileInfo.isFile()) {
      return respond(404, rel, null, { 'content-length': '0' }, {
        contentLength: 0,
        fault: 'not-a-file',
      });
    }

    const fault = this.consumeFault(rel);
    if (fault !== null && fault.mode === 'status') {
      const status = fault.status ?? 500;
      return respond(status, rel, null, { 'content-length': '0' }, {
        contentLength: 0,
        fault: `status-${status}`,
      });
    }

    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await readFile(absolute));
    } catch {
      return respond(500, rel, null, { 'content-length': '0' }, {
        contentLength: 0,
        fault: 'read-error',
      });
    }
    const total = bytes.length;
    const contentType = contentTypeFor(rel);

    if (fault !== null && fault.mode === 'ignore-range') {
      const headers: Record<string, string> = {
        'content-type': contentType,
        'content-length': String(total),
        'accept-ranges': 'bytes',
        'cache-control': 'no-store',
      };
      return respond(200, rel, bytes, headers, {
        contentLength: total,
        fault: 'ignore-range',
      });
    }

    const parsedRange = parseRangeHeader(rangeHeader, total);
    if (parsedRange.kind === 'valid') {
      const body = bytes.subarray(parsedRange.start, parsedRange.end + 1);
      const contentRange = `bytes ${parsedRange.start}-${parsedRange.end}/${total}`;
      const headers: Record<string, string> = {
        'content-type': contentType,
        'content-length': String(body.length),
        'content-range': contentRange,
        'accept-ranges': 'bytes',
        'cache-control': 'no-store',
      };
      return respond(206, rel, body, headers, {
        contentLength: body.length,
        contentRange,
      });
    }

    if (parsedRange.kind === 'invalid' || parsedRange.kind === 'unsatisfiable') {
      const contentRange = `bytes */${total}`;
      const headers: Record<string, string> = {
        'content-length': '0',
        'content-range': contentRange,
        'accept-ranges': 'bytes',
        'cache-control': 'no-store',
      };
      return respond(416, rel, new Uint8Array(0), headers, {
        contentLength: 0,
        contentRange,
      });
    }

    const headers: Record<string, string> = {
      'content-type': contentType,
      'content-length': String(total),
      'accept-ranges': 'bytes',
      'cache-control': 'no-store',
    };
    return respond(200, rel, bytes, headers, { contentLength: total });
  }
}

export async function startLocalCdnServer(rootDir: string): Promise<LocalCdnServer> {
  const absoluteRoot = resolve(rootDir);
  const info = await stat(absoluteRoot);
  if (!info.isDirectory()) {
    throw new Error(`CDN root is not a directory: ${absoluteRoot}`);
  }
  const instance = new LocalCdnServer(absoluteRoot);
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: (request: Request) => instance.handle(request),
  });
  const port = server.port ?? 0;
  if (!Number.isInteger(port) || port <= 0) {
    server.stop(true);
    throw new Error('Bun.serve did not assign a local port');
  }
  instance.attach(server, port);
  return instance;
}
