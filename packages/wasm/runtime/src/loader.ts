/**
 * WASM 加载器：按平台分派。
 *
 * 关键约束（详见 `docs/platform/wechat-minigame.md`）：
 *
 * - 微信小游戏的 `WXWebAssembly.instantiate(path, imports)` **只接受代码包内路径字符串**，
 *   且**不支持 `compile` / `validate`**。因此禁止任何"运行时从字节码编译"的路径。
 * - 本模块**不得**依赖 DOM 类型库与任何 Bun / Node 专有 API，
 *   必须能在小游戏 JS 引擎中运行。因此所有外部能力都用自包含的结构化类型描述。
 */

/** 线性内存的最小形状。 */
export interface WasmMemoryLike {
  readonly buffer: ArrayBuffer;
}

/** 实例化结果。标准环境返回 `{ module, instance }`，部分环境直接返回 instance。 */
export type WasmInstantiateResult =
  | { readonly instance: WasmInstanceLike }
  | WasmInstanceLike;

export interface WasmInstanceLike {
  readonly exports: Record<string, unknown>;
}

/**
 * 导入对象。
 *
 * 当前 VentoGame 的 WASM 模块**不声明任何 import**（手写 C ABI，零依赖），
 * 保留此类型以备后续扩展。
 */
export type WasmImports = Record<string, Record<string, unknown>>;

/** 全局 `WebAssembly` 的最小形状。 */
export interface WebAssemblyLike {
  instantiate(bytes: ArrayBuffer, imports: WasmImports): Promise<WasmInstantiateResult>;
  instantiateStreaming?(
    source: Promise<unknown>,
    imports: WasmImports,
  ): Promise<WasmInstantiateResult>;
  Memory: unknown;
}

/** 最小化的 fetch 形状，避免依赖 DOM 的 `Response` 类型。 */
export type FetchLike = (url: string) => Promise<{ arrayBuffer(): Promise<ArrayBuffer> }>;

/** 已实例化的 WASM 模块。 */
export interface WasmInstance<TExports> {
  readonly exports: TExports;
  readonly memory: WasmMemoryLike;
  /**
   * 获取线性内存缓冲区。
   *
   * **每次调用都会重新读取**：`memory.grow()` 之后旧的 `ArrayBuffer` 会被 detach，
   * 任何缓存的 TypedArray 视图都会失效。
   */
  buffer(): ArrayBuffer;
}

/** 加载器接口。`path` 为不含扩展名的包内路径。 */
export interface WasmLoader {
  readonly kind: WasmLoaderKind;
  load<TExports>(path: string): Promise<WasmInstance<TExports>>;
}

export type WasmLoaderKind = 'browser' | 'wechat' | 'bytes';

/** 加载失败。 */
export class WasmLoadError extends Error {
  constructor(
    readonly path: string,
    readonly kind: WasmLoaderKind,
    override readonly cause: unknown,
  ) {
    super(`failed to load wasm module '${path}' via ${kind} loader: ${describe(cause)}`);
    this.name = 'WasmLoadError';
  }
}

/** 微信小游戏的 `WXWebAssembly` 形状（仅声明用到的部分）。 */
interface WXWebAssemblyLike {
  instantiate(path: string, imports: WasmImports): Promise<WasmInstantiateResult>;
}

function describe(cause: unknown): string {
  if (cause instanceof Error) return cause.message;
  return String(cause);
}

function getWebAssembly(): WebAssemblyLike {
  const candidate = (globalThis as { WebAssembly?: WebAssemblyLike }).WebAssembly;
  if (!candidate) {
    throw new Error('WebAssembly is not available in this environment');
  }
  return candidate;
}

function isMemoryLike(value: unknown): value is WasmMemoryLike {
  return (
    typeof value === 'object' &&
    value !== null &&
    'buffer' in value &&
    (value as { buffer: unknown }).buffer instanceof ArrayBuffer
  );
}

function toInstance<TExports>(result: WasmInstantiateResult): WasmInstance<TExports> {
  const instance: WasmInstanceLike = 'instance' in result ? result.instance : result;
  const exports = instance.exports as unknown as TExports;

  const memory = instance.exports['memory'];
  if (!isMemoryLike(memory)) {
    throw new TypeError('wasm module must export its linear memory as "memory"');
  }

  return {
    exports,
    memory,
    buffer: () => memory.buffer,
  };
}

/**
 * 浏览器加载器：`instantiateStreaming` 优先，失败时回退到 `arrayBuffer + instantiate`。
 *
 * `fetchImpl` 可注入，便于测试与平台适配。
 */
export function createBrowserLoader(baseUrl = '', fetchImpl?: FetchLike): WasmLoader {
  return {
    kind: 'browser',
    async load<TExports>(path: string): Promise<WasmInstance<TExports>> {
      const url = joinUrl(baseUrl, `${path}.wasm`);
      const wasm = getWebAssembly();
      const doFetch: FetchLike =
        fetchImpl ?? ((globalThis as { fetch?: FetchLike }).fetch as FetchLike);

      if (!doFetch) {
        throw new WasmLoadError(path, 'browser', new Error('fetch is not available'));
      }

      try {
        if (typeof wasm.instantiateStreaming === 'function') {
          const source = await wasm.instantiateStreaming(doFetch(url), {});
          return toInstance<TExports>(source);
        }
        const bytes = await doFetch(url).then((response) => response.arrayBuffer());
        const source = await wasm.instantiate(bytes, {});
        return toInstance<TExports>(source);
      } catch (cause) {
        throw new WasmLoadError(path, 'browser', cause);
      }
    },
  };
}

/**
 * 微信小游戏加载器。
 *
 * 只支持包内路径实例化，不支持 `compile` / `validate`。
 */
export function createWechatLoader(): WasmLoader {
  const wxWasm = (globalThis as { WXWebAssembly?: WXWebAssemblyLike }).WXWebAssembly;
  if (!wxWasm) {
    throw new Error('WXWebAssembly is not available (requires base library >= 2.13.0)');
  }
  return {
    kind: 'wechat',
    async load<TExports>(path: string): Promise<WasmInstance<TExports>> {
      try {
        const result = await wxWasm.instantiate(`${path}.wasm`, {});
        return toInstance<TExports>(result);
      } catch (cause) {
        throw new WasmLoadError(path, 'wechat', cause);
      }
    },
  };
}

/**
 * 字节加载器：从自定义来源读取字节后实例化。
 *
 * 仅用于工具链 / Headless 环境。**小游戏环境不得使用**（小游戏不支持 `compile`）。
 */
export function createBytesLoader(read: (path: string) => Promise<ArrayBuffer>): WasmLoader {
  return {
    kind: 'bytes',
    async load<TExports>(path: string): Promise<WasmInstance<TExports>> {
      try {
        const wasm = getWebAssembly();
        const bytes = await read(`${path}.wasm`);
        const source = await wasm.instantiate(bytes, {});
        return toInstance<TExports>(source);
      } catch (cause) {
        throw new WasmLoadError(path, 'bytes', cause);
      }
    },
  };
}

/** 按当前环境自动选择加载器。 */
export function createAutoLoader(baseUrl = ''): WasmLoader {
  if ((globalThis as { WXWebAssembly?: WXWebAssemblyLike }).WXWebAssembly) {
    return createWechatLoader();
  }
  return createBrowserLoader(baseUrl);
}

function joinUrl(base: string, path: string): string {
  if (base === '') return path;
  return base.endsWith('/') ? `${base}${path}` : `${base}/${path}`;
}
