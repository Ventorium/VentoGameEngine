/**
 * Android WebView 存储实现（StoragePlatform）。
 *
 * 核心存储不依赖页面 DOM 存储能力，而是经注入原生桥的字符串键值方法
 * （真实容器由 SharedPreferences 实现）：
 * - `storageGet` / `storageSet` / `storageRemove` / `storageKeys`
 *
 * 语义与 Headless `MemoryStorage` / 浏览器存储对齐：
 * - 适配器把值 `JSON.stringify` 后写入（字符串命名空间），读取时 `JSON.parse`；
 * - `undefined` 等同删除；不可序列化值抛 `INVALID_ARGUMENT`；
 * - 桥返回 `null` / `undefined` 表示 key 不存在，映射为 `undefined`；
 * - 桥返回非字符串或损坏 JSON 映射为 `INTERNAL`（保留 `cause` / `key`）。
 */

import { EngineError } from '@ventogame/core';

import type { StoragePlatform } from '@ventogame/platform';

import {
  capabilityUnavailable,
  describeValue,
  errorMessage,
  invalidArgument,
  wrapRuntimeError,
} from './internal';

import type { AndroidWebViewBridgeLike, AndroidWebViewRuntime } from './runtime';

const STORAGE_HINT =
  '注入提供 bridge.storageGet / storageSet / storageRemove 的 AndroidWebViewRuntime（真实接入由容器用 SharedPreferences 实现）';

export class AndroidWebViewStoragePlatform implements StoragePlatform {
  private readonly bridge: AndroidWebViewBridgeLike | null;

  constructor(runtime: AndroidWebViewRuntime) {
    this.bridge = runtime.bridge ?? null;
  }

  /** 是否具备持久化存储能力（get / set / remove 三方法齐全）。 */
  get available(): boolean {
    const bridge = this.bridge;
    return (
      bridge !== null &&
      typeof bridge.storageGet === 'function' &&
      typeof bridge.storageSet === 'function' &&
      typeof bridge.storageRemove === 'function'
    );
  }

  async get(key: string): Promise<unknown> {
    const bridge = this.requireStorage('get');
    this.validateKey(key);
    if (typeof bridge.storageGet !== 'function') throw this.unavailable('get');

    let raw: unknown;
    try {
      raw = await bridge.storageGet.call(bridge, key);
    } catch (err) {
      throw wrapRuntimeError('storageGet', err, { key });
    }

    if (raw === undefined || raw === null) return undefined;
    if (typeof raw !== 'string') {
      throw new EngineError('INTERNAL', 'android webview bridge.storageGet() did not return a string or null', {
        details: { key, received: describeValue(raw) },
        hint: 'storageGet 应以 JSON 字符串返回已保存值，缺失时返回 null / undefined',
      });
    }
    try {
      return JSON.parse(raw) as unknown;
    } catch (err) {
      throw new EngineError('INTERNAL', `stored value for key "${key}" is not valid JSON`, {
        cause: err,
        details: { key },
        hint: '原生存储中的该 key 可能由非本适配器写入；检查存储命名空间或清理该 key 后重试',
      });
    }
  }

  async set(key: string, value: unknown): Promise<void> {
    const bridge = this.requireStorage('set');
    this.validateKey(key);
    if (typeof bridge.storageSet !== 'function' || typeof bridge.storageRemove !== 'function') {
      throw this.unavailable('set');
    }

    let raw: string | undefined;
    try {
      raw = JSON.stringify(value);
    } catch (err) {
      throw new EngineError(
        'INVALID_ARGUMENT',
        `storage value for key "${key}" is not JSON-serializable: ${errorMessage(err)}`,
        {
          cause: err,
          details: { key },
          hint: '仅支持 JSON 可序列化值（与 MemoryStorage 语义一致）',
        },
      );
    }

    try {
      if (raw === undefined) {
        await bridge.storageRemove.call(bridge, key);
        return;
      }
      await bridge.storageSet.call(bridge, key, raw);
    } catch (err) {
      throw wrapRuntimeError(raw === undefined ? 'storageRemove' : 'storageSet', err, { key });
    }
  }

  async remove(key: string): Promise<void> {
    const bridge = this.requireStorage('remove');
    this.validateKey(key);
    if (typeof bridge.storageRemove !== 'function') throw this.unavailable('remove');
    try {
      await bridge.storageRemove.call(bridge, key);
    } catch (err) {
      throw wrapRuntimeError('storageRemove', err, { key });
    }
  }

  async keys(): Promise<string[]> {
    const bridge = this.requireStorage('keys');
    if (typeof bridge.storageKeys !== 'function') {
      throw capabilityUnavailable(
        'storage.keys',
        'android webview runtime.bridge does not provide storageKeys',
        '注入提供 bridge.storageKeys 的 AndroidWebViewRuntime（真实接入映射 SharedPreferences 的全部 key）',
      );
    }
    let info: unknown;
    try {
      info = await bridge.storageKeys.call(bridge);
    } catch (err) {
      throw wrapRuntimeError('storageKeys', err);
    }
    if (!Array.isArray(info)) {
      throw new EngineError('INTERNAL', 'android webview bridge.storageKeys() did not return an array', {
        details: { received: describeValue(info) },
        hint: 'storageKeys 应返回字符串数组',
      });
    }
    const result: string[] = [];
    for (const key of info) {
      if (typeof key === 'string') result.push(key);
    }
    return result;
  }

  private requireStorage(operation: string): AndroidWebViewBridgeLike {
    if (!this.available || this.bridge === null) {
      throw this.unavailable(operation);
    }
    return this.bridge;
  }

  private unavailable(operation: string): EngineError {
    return capabilityUnavailable(
      'storage',
      `android webview runtime.bridge does not provide storage capability for ${operation}`,
      STORAGE_HINT,
    );
  }

  private validateKey(key: unknown): asserts key is string {
    if (typeof key !== 'string' || key.length === 0) {
      throw invalidArgument('storage key must be a non-empty string', {
        path: 'key',
        received: typeof key,
      });
    }
  }
}
